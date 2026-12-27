import { reviewPacket, type AssessmentInput } from './assessment.js';
import {
  evidenceReadEnvelope,
  freshnessAllowanceMs,
  jobWindowMs,
  researchCacheLimits,
} from './budget.js';
import { createResearchCache } from './evidence/research-cache.js';
import {
  createEvidenceCollectors,
  openEvidenceSession,
  type EvidenceSessionResult,
} from './collection.js';
import {
  reverifyReviewBinding,
  verifyCiEvent,
  type EventReads,
  type FreshnessReads,
  type RepositoryIdentity,
  type ReviewBinding,
} from './event.js';
import type { DiagnosticDetail } from './diagnostics.js';
import { createReviewHandoff, type RehearsalSink, type ReviewHandoff } from './handoff.js';
import { guardedFetch, withTokenFlag, type TokenFetch } from './adapters.js';
import { limit } from './limits.js';
import { assembleReviewPacket, type PacketGap } from './packet.js';
import type { DroppedOptional } from './optional-evidence.js';
import { runResearch } from './research.js';
import {
  freshnessDetail,
  type AssessmentFailureReason,
  type AnalysisTiming,
  type ClaimStore,
  type FreshnessDetail,
  type InternalFailureStage,
  type ModelUnavailableReason,
  type OwnedClaim,
  type ReviewerRun,
  type ReviewOutcomeKind,
} from './review.js';
import type { PublicationObsoleteCause, StatusResult } from './status.js';
import { withTrustedSnapshot, type SnapshotReads } from './snapshot.js';

/**
 * How often a pending request is checked against ownership. Its only rule is to stay shorter than
 * any request timeout, so lost work stops before a request it started could finish; no adopter
 * bears it and the claim store has no production backend to bound it. It is an internal constant
 * outside the limit register (SPEC-limit-register section 4, register scope, approved 2026-11-27,
 * #383); src/pipeline.test.ts pins it below `limit:github.requestTimeoutMs`. Revisit it when the
 * claim store has a backend.
 */
// oxlint-disable-next-line limits/no-literal-limit -- an internal constant outside the register (see above)
export const OWNERSHIP_WATCH_MS = 2_000;

/** What the pre-config step found; a field it could not read is omitted. */
export type PreConfigResult = Readonly<{ previousCommentIsStale?: boolean }>;

export type PipelineInput = Readonly<{
  /** The trusted workflow_run event with its expected repository and workflow, or a holder of it. */
  event: unknown;
  repository: RepositoryIdentity;
  /** Null means no model is configured; no collector or model request is made. */
  llmApiKey: string | null;
  /** T1's reads; a read that fails with a `ReadFailure` names its fixed reason. */
  eventReads: EventReads;
  snapshotReads: SnapshotReads;
  claims: ClaimStore;
  /** This reviewer run and attempt, for the pending write; the rehearsal's test store ignores it. */
  reviewer?: ReviewerRun;
  /**
   * The supersession watch's freshness reads, from a share of their own (G1 requirement 15). With
   * none, no watch runs.
   */
  watchReads?: FreshnessReads;
  /**
   * Runs after the claim's post-pending check and before the config is parsed. The live runner
   * supplies T3's stale-comment discovery here (G1 requirement 13); the rehearsal supplies none. A
   * step that fails only omits what it would have found.
   */
  preConfig?: (signal: AbortSignal) => Promise<PreConfigResult>;
  /**
   * Ends the run's work once it fires: the live runner's first cancellation signal (G1 requirement
   * 9). Only work after the claim has any to end.
   */
  abort?: AbortSignal;
  sink: RehearsalSink;
  /** Authenticated fetch for the consumer repository; the only holder of the read token. */
  githubFetch: (url: string, init: RequestInit) => Promise<Response>;
  /**
   * Fetch for public registries and advisory sources; only api.github.com carries a credential.
   * Its `githubToken` flag, set by `researchFetchWithToken`, says it adds the read token there.
   */
  publicFetch: TokenFetch;
  model?: AssessmentInput['model'];
  /** Monotonic milliseconds. */
  now: () => number;
  /**
   * The monotonic time the job started, shared with the GitHub transport so every deadline has one
   * origin. Defaults to this attempt's own start.
   */
  jobStartedAt?: number;
  /** Epoch milliseconds used for policy evaluation and the review timestamp. */
  evaluationTime: number;
  /** Wall time in Unix milliseconds, read live for GitHub's quota reset headers; `Date.now` when absent. */
  wallNow?: () => number;
  temporaryRoot?: () => Promise<string>;
  /** How often a pending request is checked against ownership; defaults to two seconds. */
  ownershipWatchMs?: number;
}>;
/**
 * A hand-off as the publisher receives it in-process: the outcome, the comment body and step
 * summary, and what the pre-config step found. None of it leaves the job except through the
 * publisher's writes.
 */
export type PipelineHandoff = Extract<PipelineResult, { kind: 'handed-off' }>;

export type PipelineResult =
  | Readonly<{ kind: 'skipped'; reason: 'ineligible' | 'obsolete' | 'duplicate' }>
  /** T2 stopped the pending write as obsolete or lost (G1 requirement 14 maps it by cause). */
  | Readonly<{
      kind: 'claim-obsolete';
      cause: PublicationObsoleteCause;
      publication: 'not-attempted' | 'confirmed';
    }>
  /** T2's gate, write, or post-write error on the pending write; the job fails. */
  | Readonly<{ kind: 'claim-error'; error: Extract<StatusResult, { kind: 'error' }> }>
  /** Identity could not be verified or ownership was never held or was lost: nothing is publishable. */
  | Readonly<{ kind: 'not-eligible'; reason: 'verification' | 'ownership' }>
  /** The no-write sink failed after a valid handoff was built; it is not publishable. */
  | Readonly<{ kind: 'failed'; outcome: 'internal-failure'; stage: 'handoff' }>
  | (HandedOff &
      Readonly<{
        outcome: Exclude<ReviewOutcomeKind, 'model-unavailable' | 'internal-failure' | 'stale'>;
        cause?: never;
        modelUnavailableReason?: never;
        assessmentFailureReason?: never;
      }>)
  /** Why the run stopped as obsolete (G1 requirement 14 maps it by cause). */
  | (HandedOff &
      Readonly<{
        outcome: 'stale';
        cause: PublicationObsoleteCause;
        modelUnavailableReason?: never;
        assessmentFailureReason?: never;
      }>)
  | (HandedOff &
      Readonly<{
        outcome: 'internal-failure';
        modelUnavailableReason?: never;
        /** Why the assessment stage failed; present only for that fixed stage. */
        assessmentFailureReason?: AssessmentFailureReason;
      }>)
  /** Why no model verdict exists; every `model-unavailable` hand-off states one. */
  | (HandedOff &
      Readonly<{ outcome: 'model-unavailable'; modelUnavailableReason: ModelUnavailableReason }>);
type HandedOff = Readonly<{
  kind: 'handed-off';
  /** What the pre-config step found, present only when one ran. */
  preConfig?: PreConfigResult;
  /**
   * Set when the final check after a causeless stale outcome found the binding fresh or failed: G1
   * requirement 14 counts both as an error result after pending, not a recorded failure.
   */
  finalCheckError?: true;
  handoff: ReviewHandoff;
  /** A comment-ready body, only for a complete or accurately rendered incomplete review. */
  body: string | null;
  /**
   * The full review for the step summary, set only when `body` is the decision digest. Like the
   * body, it is published only when publication is wired (D4).
   */
  summary?: string;
  recorded: boolean;
  /** Which freshness check failed and why; present only for a `freshness` internal failure. */
  detail?: FreshnessDetail;
  /** Why the assessment stage failed; present only for that fixed stage. */
  assessmentFailureReason?: AssessmentFailureReason;
  /** M2's fixed diagnostics, present only after it returned an `ok` result. */
  analysisTiming?: AnalysisTiming;
}>;

type OutcomeDetail = Readonly<{
  body: string | null;
  /** The full review when `body` is the decision digest. */
  summary?: string;
  /** Sources that gave no usable evidence, when no packet could be rendered. */
  gaps?: readonly PacketGap[];
  /** Optional evidence that fit the packet only after a conservative budget drop. */
  droppedOptional?: readonly DroppedOptional[];
  analysisTiming?: AnalysisTiming;
}>;
type NonFreshnessStage = Exclude<InternalFailureStage, 'freshness'>;
type Outcome =
  | (OutcomeDetail &
      Readonly<{
        kind: Exclude<ReviewOutcomeKind, 'internal-failure' | 'model-unavailable'>;
        stage?: never;
        freshness?: never;
        modelUnavailableReason?: never;
        assessmentFailureReason?: never;
      }>)
  /** Why no model verdict exists; every `model-unavailable` outcome states one. */
  | (OutcomeDetail &
      Readonly<{
        kind: 'model-unavailable';
        modelUnavailableReason: ModelUnavailableReason;
        stage?: never;
        freshness?: never;
        assessmentFailureReason?: never;
      }>)
  | (OutcomeDetail &
      Readonly<{
        kind: 'internal-failure';
        stage: Exclude<NonFreshnessStage, 'assessment'>;
        freshness?: never;
        modelUnavailableReason?: never;
        assessmentFailureReason?: never;
      }>)
  | (OutcomeDetail &
      Readonly<{
        kind: 'internal-failure';
        stage: 'assessment';
        assessmentFailureReason: AssessmentFailureReason;
        freshness?: never;
        modelUnavailableReason?: never;
      }>)
  /** Which freshness check failed and why; only the `freshness` stage carries it. */
  | (OutcomeDetail &
      Readonly<{
        kind: 'internal-failure';
        stage: 'freshness';
        freshness: FreshnessDetail;
        modelUnavailableReason?: never;
        assessmentFailureReason?: never;
      }>);

/** A boundary failure whose stage is a literal chosen by this module, never derived from the error. */
class StageFailure extends Error {
  constructor(readonly stage: NonFreshnessStage) {
    super(stage);
  }
}

/** Runs one boundary, reporting any exception from it as that stage's fixed failure. */
async function inStage<T>(stage: NonFreshnessStage, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw error instanceof StageFailure ? error : new StageFailure(stage);
  }
}

/**
 * `stale` proves the head moved or ownership ended; `unverified` only means it could not be
 * verified, and names the check that could not.
 */
type Freshness = 'current' | 'stale' | Readonly<{ kind: 'unverified'; detail: FreshnessDetail }>;
type Halt = Exclude<Freshness, 'current'>;

/** T4 requires exactly one context entry per change, so every change is named, Actions included. */
export function dependencyIdentities(changes: readonly unknown[]): { id: string; name: string }[] {
  const identities: { id: string; name: string }[] = [];
  for (const change of changes) {
    const value = change as {
      id?: unknown;
      to?: { name?: unknown; action?: unknown } | null;
      from?: { name?: unknown; action?: unknown } | null;
    };
    const instance = value.to ?? value.from;
    const name = instance?.name ?? instance?.action;
    if (typeof value.id === 'string' && typeof name === 'string')
      identities.push({ id: value.id, name });
  }
  return identities;
}

/**
 * Drives one review attempt: verify the event, own the attempt, build the trusted snapshot,
 * collect and research evidence, assess, and record a redacted publication handoff. Nothing is
 * published; the App token never enters this function.
 */
const HELD_EVENTS = new WeakSet<object>();
/** A raw event that verification takes once; afterwards the holder keeps nothing. */
export type HeldEvent = Readonly<{ take: () => unknown }>;

/**
 * Holds a raw event for one handoff to verification, so nothing that keeps the pipeline input,
 * such as the startup frame, holds the parsed event through the evidence phase (L11, item 11):
 * only the bounded binding verification returns outlives it.
 */
export function holdEvent(event: unknown): HeldEvent {
  let held: { value: unknown } | null = { value: event };
  const holder = Object.freeze({
    take: () => {
      if (!held) throw new Error('event already taken');
      const { value } = held;
      held = null;
      return value;
    },
  });
  HELD_EVENTS.add(holder);
  return holder;
}

function takeEvent(event: unknown): unknown {
  return typeof event === 'object' && event !== null && HELD_EVENTS.has(event)
    ? (event as HeldEvent).take()
    : event;
}

export async function runReview(input: PipelineInput): Promise<PipelineResult> {
  const started = input.jobStartedAt ?? input.now();
  const verified = await verifyCiEvent(takeEvent(input.event), input.eventReads);
  if (verified.kind === 'skip') return { kind: 'skipped', reason: verified.reason };
  if (verified.kind === 'error') return { kind: 'not-eligible', reason: 'verification' };
  const binding = verified.binding;

  const claimed = await input.claims.claim(binding, input.reviewer);
  if (claimed.kind === 'duplicate') return { kind: 'skipped', reason: 'duplicate' };
  if (claimed.kind === 'obsolete')
    return { kind: 'claim-obsolete', cause: claimed.cause, publication: claimed.publication };
  if (claimed.kind === 'status-error') return { kind: 'claim-error', error: claimed.error };
  const claim: OwnedClaim = claimed;

  let state: Freshness = 'current';
  /** Why the run became stale, once a check or the watch names it. */
  let staleCause: PublicationObsoleteCause | undefined;
  /** Ends every request of this attempt, including ones already in flight. */
  const attempt = new AbortController();
  if (input.abort?.aborted) attempt.abort();
  else input.abort?.addEventListener('abort', () => attempt.abort(), { once: true });
  /** Ownership alone is a cheap read, so it is checked before each request and on a timer. */
  const owns = async (): Promise<boolean> => {
    const owner = await input.claims.read(claim);
    const mine =
      owner.kind === 'owned' &&
      owner.owner === claim.owner &&
      owner.generation === claim.generation;
    if (!mine) {
      staleCause ??= 'lost';
      state = 'stale';
      attempt.abort();
    }
    return mine;
  };
  const unverified = (detail: FreshnessDetail): Freshness => {
    state = { kind: 'unverified', detail };
    attempt.abort();
    return state;
  };
  /** Ownership and the PR head must both still hold before anything may be handed off. */
  const stillCurrent = async (): Promise<Freshness> => {
    let owner: boolean;
    try {
      owner = await owns();
    } catch {
      return unverified({ field: 'ownership', reason: 'unknown' });
    }
    if (!owner) return 'stale';
    const fresh = await reverifyReviewBinding(binding, input.eventReads);
    if (fresh.kind === 'fresh') return (state = 'current');
    if (fresh.kind === 'error') return unverified(freshnessDetail(fresh));
    staleCause ??= fresh.cause;
    state = 'stale';
    attempt.abort();
    return state;
  };
  /** A check that did not return `current`: proof of a moved head, or a failure to verify. */
  const halted = (check: Halt): Outcome =>
    check === 'stale'
      ? { kind: 'stale', body: null }
      : { kind: 'internal-failure', stage: 'freshness', freshness: check.detail, body: null };
  const guard = (fetch: PipelineInput['githubFetch']) => guardedFetch(fetch, attempt, owns);

  const evaluate = async (): Promise<Outcome> => {
    const entry = await stillCurrent();
    if (entry !== 'current') return halted(entry);
    // With no model configured, no snapshot, collector, or model request is made.
    if (!input.llmApiKey)
      return { kind: 'model-unavailable', modelUnavailableReason: 'no-key', body: null };
    return evaluateEvidence(
      {
        ...input,
        githubFetch: guard(input.githubFetch),
        publicFetch: withTokenFlag(guard(input.publicFetch), input.publicFetch),
      },
      binding,
      started,
      attempt.signal,
      () => state,
      stillCurrent,
      halted,
    );
  };

  // G1 requirement 15: while evidence or model work is pending, T1's freshness check runs on its own
  // share. At most one check is in flight; the next is scheduled only after it settles. Anything but
  // an obsolete result changes nothing, since the checkpoints and write gates stay authoritative.
  let watching = input.watchReads !== undefined;
  let watchChecks = 0;
  let watchTimer: ReturnType<typeof setTimeout> | undefined;
  const scheduleWatch = (): void => {
    const reads = input.watchReads;
    if (!watching || !reads || watchChecks >= limit('freshness.watchChecks')) return;
    watchTimer = setTimeout(() => {
      watchChecks += 1;
      void reverifyReviewBinding(binding, reads)
        .then(
          (fresh) => {
            if (fresh.kind !== 'obsolete' || !watching || state !== 'current') return;
            staleCause ??= fresh.cause;
            state = 'stale';
            attempt.abort();
          },
          () => undefined,
        )
        .finally(scheduleWatch);
    }, limit('freshness.watchIntervalMs'));
    watchTimer.unref();
  };

  let preConfig: PreConfigResult | undefined;
  if (input.preConfig) {
    const found: PreConfigResult = await input.preConfig(attempt.signal).catch(() => ({}));
    preConfig = Object.freeze(
      typeof found.previousCommentIsStale === 'boolean'
        ? { previousCommentIsStale: found.previousCommentIsStale }
        : {},
    );
  }

  let outcome: Outcome;
  // Ownership is also watched while a request is pending, so a lost attempt stops its work.
  const watcher = setInterval(
    () => void owns().catch(() => undefined),
    input.ownershipWatchMs ?? OWNERSHIP_WATCH_MS,
  );
  watcher.unref();
  scheduleWatch();
  try {
    outcome = await evaluate();
  } catch {
    outcome = { kind: 'internal-failure', stage: 'unclassified', body: null };
  } finally {
    clearInterval(watcher);
    watching = false;
    clearTimeout(watchTimer);
  }
  // A stale outcome whose source names no cause, such as D1's session open, runs T1's final check
  // to name it: obsolete supplies the cause; fresh means D1 and T1 disagree, an error; an error
  // stays an error (G1 requirement 14).
  let finalCheckError = false;
  if (outcome.kind === 'stale' && staleCause === undefined) {
    const named = await reverifyReviewBinding(binding, input.eventReads).catch(() => null);
    if (named?.kind === 'obsolete') staleCause = named.cause;
    else {
      finalCheckError = true;
      outcome = {
        kind: 'internal-failure',
        stage: 'freshness',
        freshness:
          named?.kind === 'error'
            ? freshnessDetail(named)
            : { field: 'binding', reason: named ? 'mismatch' : 'unknown' },
        body: null,
      };
    }
  }
  // A result is only publishable if the attempt is still the owner's, on the same PR head. A
  // freshness read that fails is a failure to verify, not proof the head moved.
  if (outcome.kind !== 'stale') {
    const final = await stillCurrent().catch(() =>
      unverified({ field: 'binding', reason: 'unknown' }),
    );
    // An earlier failure to verify names the check that stopped the work; only proof that the
    // head moved replaces it.
    const earlierUnverified = outcome.kind === 'internal-failure' && outcome.stage === 'freshness';
    if (final === 'stale' || (final !== 'current' && !earlierUnverified)) outcome = halted(final);
  }

  try {
    const handoff = await createReviewHandoff(input.claims, claim, outcome.kind, {
      body: outcome.body !== null,
      gaps: outcome.gaps ?? [],
      droppedOptional: outcome.droppedOptional ?? [],
      ...(outcome.summary === undefined ? {} : { summary: outcome.summary }),
      ...(outcome.kind === 'internal-failure' ? { stage: outcome.stage } : {}),
    });
    if (handoff.kind !== 'ready') return { kind: 'not-eligible', reason: 'ownership' };
    const result = handedOff(input.sink, outcome, handoff.handoff, staleCause);
    if (result.kind !== 'handed-off') return result;
    return {
      ...result,
      ...(preConfig ? { preConfig } : {}),
      ...(finalCheckError ? { finalCheckError: true } : {}),
    };
  } catch {
    return { kind: 'failed', outcome: 'internal-failure', stage: 'handoff' };
  }
}

/** Records the handoff in the no-write sink and reports it, with the detail only its kind keeps. */
function handedOff(
  sink: PipelineInput['sink'],
  outcome: Outcome,
  handoff: ReviewHandoff,
  staleCause: PublicationObsoleteCause | undefined,
): PipelineResult {
  const freshness = outcome.kind === 'internal-failure' ? outcome.freshness : undefined;
  const recordDetail: DiagnosticDetail | undefined = freshness
    ? { owner: 'freshness', ...freshness }
    : outcome.kind === 'internal-failure' && outcome.stage === 'assessment'
      ? { owner: 'assessment', reason: outcome.assessmentFailureReason }
      : outcome.kind === 'model-unavailable'
        ? { owner: 'model-unavailable', reason: outcome.modelUnavailableReason }
        : undefined;
  const handed = {
    kind: 'handed-off' as const,
    handoff,
    body: outcome.body,
    ...(outcome.summary === undefined ? {} : { summary: outcome.summary }),
    recorded: sink.record(handoff, {
      ...(recordDetail ? { detail: recordDetail } : {}),
      ...(outcome.analysisTiming ? { analysisTiming: outcome.analysisTiming } : {}),
    }),
    ...(freshness ? { detail: freshness } : {}),
    ...(outcome.analysisTiming ? { analysisTiming: outcome.analysisTiming } : {}),
  };
  if (outcome.kind === 'model-unavailable')
    return {
      ...handed,
      outcome: outcome.kind,
      modelUnavailableReason: outcome.modelUnavailableReason,
    };
  if (outcome.kind === 'internal-failure')
    return outcome.stage === 'assessment'
      ? {
          ...handed,
          outcome: outcome.kind,
          assessmentFailureReason: outcome.assessmentFailureReason,
        }
      : { ...handed, outcome: outcome.kind };
  if (outcome.kind === 'stale')
    // A stale outcome has its cause by now: a check named it, or the final check did. Were it ever
    // missing, `lost` fails the job rather than passing it.
    return { ...handed, outcome: outcome.kind, cause: staleCause ?? 'lost' };
  return { ...handed, outcome: outcome.kind };
}

/** Turns the assessment result into the attempt's outcome, keeping the optional-evidence drops. */
function assessedOutcome(
  reviewed: Awaited<ReturnType<typeof reviewPacket>>,
  droppedOptional: OutcomeDetail['droppedOptional'],
): Outcome {
  if (reviewed.kind === 'internal-failure')
    return {
      kind: 'internal-failure',
      stage: 'assessment',
      assessmentFailureReason: reviewed.reason,
      body: reviewed.body,
      ...(reviewed.gaps ? { gaps: reviewed.gaps } : {}),
      droppedOptional,
      ...(reviewed.analysisTiming ? { analysisTiming: reviewed.analysisTiming } : {}),
    };
  if (reviewed.kind === 'model-unavailable')
    return {
      kind: 'model-unavailable',
      modelUnavailableReason: reviewed.reason,
      body: null,
      droppedOptional,
      ...(reviewed.analysisTiming ? { analysisTiming: reviewed.analysisTiming } : {}),
    };
  return {
    kind: reviewed.kind,
    body: reviewed.body,
    ...(reviewed.summary === undefined ? {} : { summary: reviewed.summary }),
    ...(reviewed.gaps ? { gaps: reviewed.gaps } : {}),
    droppedOptional,
    ...(reviewed.analysisTiming ? { analysisTiming: reviewed.analysisTiming } : {}),
  };
}

async function evaluateEvidence(
  input: PipelineInput,
  binding: ReviewBinding,
  started: number,
  signal: AbortSignal,
  state: () => Freshness,
  /** Re-reads ownership and the PR head; anything but `current` means this attempt must stop. */
  recheck: () => Promise<Freshness>,
  /** The outcome for a re-verification that did not return `current`. */
  halted: (check: Halt) => Outcome,
): Promise<Outcome> {
  const isCurrent = () => state() === 'current';
  let evidenceSession: EvidenceSessionResult['kind'] = 'ready';
  let npmInventory: unknown = null;
  let snapshot: Awaited<ReturnType<typeof withTrustedSnapshot<Outcome>>>;
  try {
    snapshot = await withTrustedSnapshot(
      {
        repository: input.repository,
        reads: input.snapshotReads,
        signal,
        isCurrent,
        temporaryRoot: input.temporaryRoot,
      },
      async (trusted): Promise<Outcome> => {
        // The snapshot runs this with the register at the config's settings, so the evidence
        // deadline is the adopter's (SPEC-review-config, Amended L12, #384).
        const evidenceDeadline = started + evidenceReadEnvelope().totalTimeoutMs;
        // Public registry and research reads share one cache for this run; GitHub reads never do.
        const researchCache = createResearchCache(researchCacheLimits());
        const collectors = createEvidenceCollectors({
          binding,
          dependabot: await trusted.dependabotRoots(),
          registryFetch: input.publicFetch,
          researchCache,
          onNpmInventory: (inventory) => (npmInventory = inventory),
          signal,
          now: input.now,
          deadline: evidenceDeadline,
        });
        const base = {
          binding,
          baseSha: binding.baseSha,
          contextRevision: trusted.contextRevision,
        };
        let assembled: Awaited<ReturnType<typeof assembleReviewPacket>> | undefined = await inStage(
          'packet',
          () =>
            assembleReviewPacket({
              trusted: base,
              collectContext: (changes) =>
                inStage('snapshot', () => trusted.collectContext(dependencyIdentities(changes))),
              isCurrent,
              openSession: async () => {
                const opened = await openEvidenceSession({
                  binding,
                  fetch: input.githubFetch,
                  now: input.now,
                  deadline: evidenceDeadline,
                });
                evidenceSession = opened.kind;
                if (opened.kind !== 'ready') throw new Error('no evidence session');
                return opened.session;
              },
              collectors,
              inventorySource: null,
            }),
        );
        if (assembled.kind === 'context-failure')
          // A consumer configuration fault stops the review; a failed or limited read is incomplete.
          return {
            kind:
              assembled.category === 'config' || assembled.category === 'path'
                ? 'invalid-config'
                : 'incomplete-evidence',
            body: null,
          };
        if (assembled.kind === 'stale') return { kind: 'stale', body: null };
        if (assembled.kind === 'incomplete')
          return { kind: 'incomplete-evidence', body: null, gaps: assembled.gaps };
        if (assembled.kind !== 'ready')
          return evidenceSession === 'obsolete'
            ? { kind: 'stale', body: null }
            : { kind: 'internal-failure', stage: 'packet', body: null };

        // Public research is only worth starting while this attempt still owns the current head.
        const beforeResearch = await recheck();
        if (beforeResearch !== 'current') return halted(beforeResearch);
        const { droppedOptional } = assembled;
        // Research builds the packet analysis reads (src/research.ts), so the assembled packet is
        // held only by research's input, and both are dropped once research returns: the analysis
        // phase holds one packet, as limit:packet.bytes assumes (SPEC-limit-register section 5,
        // heap by phase). Each is cleared explicitly, since a suspended async function can keep a
        // local alive past its last use.
        let research: (() => ReturnType<typeof runResearch>) | undefined = runResearch.bind(null, {
          packet: assembled.packet,
          trusted: { ...base, context: assembled.packet.context as never },
          npmInventory: npmInventory as never,
          comparison: null,
          fetch: input.publicFetch,
          ...(input.publicFetch.githubToken ? { githubToken: true } : {}),
          cache: researchCache,
          now: input.now,
          deadline: evidenceDeadline,
          evaluationTime: input.evaluationTime,
          ...(input.wallNow ? { wallNow: input.wallNow } : {}),
          signal,
        });
        assembled = undefined;
        const researched = await inStage('research', research);
        research = undefined;
        if (researched.kind !== 'ready')
          return { kind: 'internal-failure', stage: 'research', body: null };
        // Evidence state analysis never reads is dropped first, so the analysis phase holds only
        // the packet and the model replies (SPEC-limit-register section 5, heap by phase).
        trusted.release();
        researchCache.clear();
        npmInventory = null;
        // The model is only called while the attempt is still the owner's.
        const beforeModel = await recheck();
        if (beforeModel !== 'current') return halted(beforeModel);

        const reviewed = await inStage('assessment', () =>
          reviewPacket({
            packet: researched.packet,
            config: trusted.config,
            apiKey: input.llmApiKey,
            evaluatedAt: input.evaluationTime,
            // The final freshness check needs its allowance inside the job window.
            deadlineMs: started + jobWindowMs() - freshnessAllowanceMs(),
            signalAttempts: researched.signalAttempts,
            unavailableStages: researched.unavailable,
            signal,
            model: input.model,
          }),
        );
        return assessedOutcome(reviewed, droppedOptional);
      },
    );
  } catch (error) {
    if (error instanceof StageFailure) {
      if (error.stage === 'assessment')
        return {
          kind: 'internal-failure',
          stage: 'assessment',
          assessmentFailureReason: 'assessment-exception',
          body: null,
        };
      return { kind: 'internal-failure', stage: error.stage, body: null };
    }
    return {
      kind: 'internal-failure',
      stage: 'unclassified',
      body: null,
    };
  }
  if (snapshot.kind === 'ready') return snapshot.value;
  if (snapshot.kind === 'invalid-config') return { kind: 'invalid-config', body: null };
  // A failed re-verification inside the callback aborts the attempt, which makes the snapshot
  // unavailable; that failure belongs to the freshness check, not to the snapshot.
  const check = state();
  return check === 'current'
    ? { kind: 'internal-failure', stage: 'snapshot', body: null }
    : halted(check);
}
