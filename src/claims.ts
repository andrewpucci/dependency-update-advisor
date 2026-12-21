import { createOwnershipReader } from './adapters.js';
import {
  positiveId,
  ReadFailure,
  sameIdentity,
  utcTimestamp,
  type RepositoryIdentity,
  type ReviewBinding,
  type ReviewIdentity,
} from './event.js';
import { limit } from './limits.js';
import type { PublicationTransport } from './publication-transport.js';
import type {
  ClaimResult,
  ClaimState,
  ClaimStore,
  ConfirmResult,
  OwnedClaim,
  ReplayState,
  ReviewerRun,
} from './review.js';
import type { EvidenceReason } from './schema.js';
import {
  parseClaimDescription,
  publishExecutionStatus,
  reviewerTargetUrl,
  type ExecutionState,
  type StatusReceipt,
} from './status.js';

/** T3's `publisher.appId` and `publisher.botUserId`, from G1 requirement 3's App identity reads. */
export type PublisherIdentity = Readonly<{ appId: number; botUserId: number }>;
export type GithubClaimStore = ClaimStore &
  Readonly<{
    publisher: () => PublisherIdentity | null;
    /** The receipt of this run's confirmed pending write, which T3's input names; null before it. */
    pending: () => StatusReceipt | null;
    /**
     * The last replay read's answer, keeping a completed record's state apart, which requirement
     * 14's exit mapping reads; null before a replay read. T1's result type is unchanged.
     */
    replayed: () => ReplayAnswer | null;
  }>;
/**
 * The claim a pending write for this binding and reviewer run makes. The store compares claims by
 * value, so the live runner can name the claim before `claim` returns (G1 requirement 9).
 */
export function ownedClaimFor(
  binding: Pick<ReviewBinding, 'identity' | 'runAttempt'>,
  reviewer: ReviewerRun | undefined,
): OwnedClaim {
  return Object.freeze({
    kind: 'owned',
    identity: Object.freeze([...binding.identity]) as ReviewIdentity,
    owner: reviewer ? `${reviewer.runId}/${reviewer.runAttempt}` : '',
    generation: binding.runAttempt,
  });
}
/** What a replay read found for this exact attempt: no record, its `pending`, or a terminal state. */
export type ReplayAnswer = 'unseen' | 'claimed' | 'success' | 'failure';
type GithubClaimStoreDependencies = Readonly<{
  transport: Pick<
    PublicationTransport,
    'readApp' | 'readBotUser' | 'listStatuses' | 'createStatus' | 'freshnessReads'
  >;
  /** The consumer repository, whose ID the replayed identity must carry. */
  repository: RepositoryIdentity;
  /** The app-token step's `app-slug` output. */
  appSlug: string;
  /**
   * Waits before `confirm`'s one lag re-read. `cut` means a cancellation signal ended the wait: that
   * read ends as an error and does not count as a completed check, so the always-run attempt's
   * deciding read keeps its own re-read (G1 requirement 9).
   */
  delay: (ms: number) => Promise<void | 'cut'>;
}>;

/** One commit status as the claim store reads it (G1 requirement 4). */
type StatusRecord = Readonly<{
  createdAtMs: number;
  /** A `dependabot-review` record created by the App's bot user. */
  app: boolean;
  /** The claim its description carries, when an App record's description and state parse. */
  claim: Readonly<{ state: ExecutionState; runId: number; runAttempt: number }> | null;
  targetUrl: unknown;
}>;
type Scan<T> =
  | Readonly<{ kind: 'found'; value: T }>
  | Readonly<{ kind: 'ended' }>
  | Readonly<{ kind: 'error'; reason: EvidenceReason }>;
type ConfirmRead =
  | Readonly<{ kind: 'owned'; state: ExecutionState }>
  | Readonly<{ kind: 'lost' | 'unparsed' | 'not-found' | 'error' }>;

const STATES: readonly unknown[] = ['pending', 'success', 'failure'];
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function statusRecord(value: unknown, botUserId: number): StatusRecord | null {
  if (!record(value)) return null;
  const createdAtMs = utcTimestamp(value.created_at);
  if (createdAtMs === null) return null;
  const app =
    value.context === 'dependabot-review' &&
    record(value.creator) &&
    value.creator.id === botUserId;
  const parsed = app ? parseClaimDescription(value.description) : null;
  // The record's state must be the one its description names, or it carries no claim.
  const claim =
    parsed && STATES.includes(value.state) && value.state === parsed.state
      ? Object.freeze({ state: parsed.state, runId: parsed.runId, runAttempt: parsed.runAttempt })
      : null;
  return Object.freeze({ createdAtMs, app, claim, targetUrl: value.target_url });
}

const sameRun = (claim: NonNullable<StatusRecord['claim']>, identity: ReviewIdentity): boolean =>
  claim.runId === identity[2] && claim.runAttempt === identity[3];

/**
 * The production claim store (G1 requirements 3, 4 and 6): the head's `dependabot-review` commit
 * statuses are the claim records. It makes no request until T1's replay read asks for one.
 */
export function createGithubClaimStore(
  dependencies: GithubClaimStoreDependencies,
): GithubClaimStore {
  const { transport, repository } = dependencies;
  let publisher: PublisherIdentity | null = null;
  let pendingReceipt: StatusReceipt | null = null;
  let replayAnswer: ReplayAnswer | null = null;
  /** The source attempt's start, kept from the replay read for `confirm`. */
  let cutoffMs: number | null = null;
  let current: {
    claim: OwnedClaim;
    targetUrl: string;
    state: 'owned' | 'lost' | 'completed';
  } | null = null;
  /** Whether a `confirm` read, with any lag re-read, has completed since the pending write. */
  let confirmedSincePending = false;

  const resolvePublisher = async (): Promise<PublisherIdentity> => {
    if (publisher) return publisher;
    const app = await transport.readApp(dependencies.appSlug);
    if (app.kind !== 'available') throw new ReadFailure(app.reason);
    const bot = await transport.readBotUser(dependencies.appSlug);
    if (bot.kind !== 'available') throw new ReadFailure(bot.reason);
    const appValue = app.value;
    const botValue = bot.value;
    if (
      !record(appValue) ||
      !positiveId(appValue.id) ||
      appValue.slug !== dependencies.appSlug ||
      !record(botValue) ||
      !positiveId(botValue.id) ||
      botValue.type !== 'Bot' ||
      botValue.login !== `${dependencies.appSlug}[bot]`
    )
      throw new ReadFailure('malformed');
    publisher = Object.freeze({ appId: appValue.id, botUserId: botValue.id });
    return publisher;
  };

  /**
   * Reads the head's statuses newest first until `visit` decides, the list ends, or it reaches a
   * record created before the source attempt started. Reaching the page bound first is an error.
   */
  const scan = async <T>(
    head: string,
    botUserId: number,
    cutoff: number,
    visit: (status: StatusRecord) => T | undefined,
  ): Promise<Scan<T>> => {
    const pages = limit('publication.claimReadPages');
    for (let page = 1; page <= pages; page += 1) {
      const read = await transport.listStatuses(repository, head, page);
      if (read.kind !== 'available') return { kind: 'error', reason: read.reason };
      if (!Array.isArray(read.value)) return { kind: 'error', reason: 'malformed' };
      for (const item of read.value) {
        const status = statusRecord(item, botUserId);
        if (!status) return { kind: 'error', reason: 'malformed' };
        // Newest first: every record after this one is older than the source attempt too.
        if (status.createdAtMs < cutoff) return { kind: 'ended' };
        const value = visit(status);
        if (value !== undefined) return { kind: 'found', value };
      }
      if (!read.next) return { kind: 'ended' };
    }
    return { kind: 'error', reason: 'budget' };
  };

  const replay: ClaimStore['replay'] = async (value, sourceAttemptStartedAtMs) => {
    if (
      !Array.isArray(value) ||
      value[0] !== repository.id ||
      typeof value[5] !== 'string' ||
      !positiveId(sourceAttemptStartedAtMs)
    )
      throw new ReadFailure('malformed');
    const identity = Object.freeze([...value]) as ReviewIdentity;
    cutoffMs = sourceAttemptStartedAtMs;
    const { botUserId } = await resolvePublisher();
    const found = await scan(identity[5], botUserId, cutoffMs, (status) =>
      status.claim && sameRun(status.claim, identity) ? status.claim.state : undefined,
    );
    if (found.kind === 'error') throw new ReadFailure(found.reason);
    replayAnswer =
      found.kind === 'ended' ? 'unseen' : found.value === 'pending' ? 'claimed' : found.value;
    const state: ReplayState['state'] =
      replayAnswer === 'unseen' || replayAnswer === 'claimed' ? replayAnswer : 'completed';
    return Object.freeze({ identity, state });
  };

  const confirmOnce = async (claim: OwnedClaim, targetUrl: string): Promise<ConfirmRead> => {
    if (!publisher || cutoffMs === null) return { kind: 'error' };
    let newest = true;
    const found = await scan<ConfirmRead>(
      claim.identity[5],
      publisher.botUserId,
      cutoffMs,
      (status) => {
        if (!status.app) return undefined;
        const mine =
          status.claim !== null &&
          sameRun(status.claim, claim.identity) &&
          status.targetUrl === targetUrl;
        if (newest) {
          newest = false;
          // A newest App record with no identity fails this run only; the next attempt supersedes it.
          if (!status.claim) return { kind: 'unparsed' };
          return mine ? { kind: 'owned', state: status.claim.state } : undefined;
        }
        // The newest App record was not this run's, so finding this run's own record means lost.
        return mine ? { kind: 'lost' } : undefined;
      },
    );
    if (found.kind === 'found') return found.value;
    return { kind: found.kind === 'ended' ? 'not-found' : 'error' };
  };

  const isCurrent = (claim: OwnedClaim): boolean =>
    current !== null &&
    current.claim.owner === claim.owner &&
    current.claim.generation === claim.generation &&
    sameIdentity(claim.identity, current.claim.identity);

  const read = async (claim: OwnedClaim): Promise<ClaimState> => {
    const identity = Object.freeze([...claim.identity]) as ReviewIdentity;
    if (!current || !isCurrent(claim) || current.state === 'lost')
      return { kind: 'lost', identity, generation: claim.generation };
    if (current.state === 'completed')
      return { kind: 'completed', identity, generation: claim.generation };
    return {
      kind: 'owned',
      identity,
      owner: current.claim.owner,
      generation: current.claim.generation,
    };
  };

  const confirm = async (claim: OwnedClaim): Promise<ConfirmResult> => {
    const identity = Object.freeze([...claim.identity]) as ReviewIdentity;
    if (!current || !isCurrent(claim)) return { kind: 'error', identity };
    const targetUrl = current.targetUrl;
    let result = await confirmOnce(claim, targetUrl);
    // Only the first read after a pending write that may have landed waits out one list lag.
    if (result.kind === 'not-found' && !confirmedSincePending) {
      if ((await dependencies.delay(limit('publication.confirmLagMs'))) === 'cut')
        return { kind: 'error', identity };
      result = await confirmOnce(claim, targetUrl);
    }
    if (result.kind !== 'error') confirmedSincePending = true;
    if (result.kind === 'owned') return { kind: 'owned', identity, state: result.state };
    if (result.kind === 'lost') return { kind: 'lost', identity };
    return { kind: 'error', identity };
  };

  const claim = async (
    binding: Parameters<ClaimStore['claim']>[0],
    reviewer: ReviewerRun | undefined,
  ): Promise<ClaimResult> => {
    const owned = ownedClaimFor(binding, reviewer);
    const identity = owned.identity;
    const targetUrl = reviewer
      ? reviewerTargetUrl(repository, reviewer.runId, reviewer.runAttempt)
      : '';
    current = { claim: owned, targetUrl, state: 'owned' };
    pendingReceipt = null;
    let dispatched = false;
    const status = await publishExecutionStatus(
      { binding, reviewer, outcome: { kind: 'running', identity } },
      {
        reads: transport.freshnessReads,
        readOwnership: createOwnershipReader({ read, confirm }, owned, () => dispatched),
        createStatus: (request) => {
          dispatched = true;
          confirmedSincePending = false;
          return transport.createStatus(request);
        },
      },
    );
    if (status.kind === 'published') {
      pendingReceipt = status.receipt;
      return owned;
    }
    current.state = 'lost';
    if (status.kind === 'obsolete')
      return {
        kind: 'obsolete',
        identity,
        cause: status.cause,
        publication: status.publication,
      };
    return { kind: 'status-error', identity, error: status };
  };

  const settle = (state: 'lost' | 'completed') => async (value: OwnedClaim) => {
    if (current && isCurrent(value)) current.state = state;
  };

  return Object.freeze({
    replay,
    claim,
    read,
    confirm,
    complete: settle('completed'),
    abandon: settle('lost'),
    publisher: () => publisher,
    pending: () => pendingReceipt,
    replayed: () => replayAnswer,
  });
}
