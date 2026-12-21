import {
  authenticatedFetch,
  createEventReads,
  createWatchReads,
  researchFetchWithToken,
} from './adapters.js';
import { analyzeMistralBatch } from './analysis/mistral.js';
import { createGithubClaimStore, ownedClaimFor } from './claims.js';
import { discoverManagedComment, type CommentResult } from './comments.js';
import type { ReviewBinding } from './event.js';
import {
  duplicateCommentsLine,
  exitFor,
  type BeforePendingReason,
  type CancelStage,
  type ErrorStage,
  type ExitFacts,
} from './exit.js';
import { EXIT_CODE } from './format.js';
import { createRehearsalSink } from './handoff.js';
import { limit } from './limits.js';
import {
  holdEvent,
  runReview,
  type HeldEvent,
  type PipelineHandoff,
  type PipelineResult,
  type PreConfigResult,
} from './pipeline.js';
import { attemptFailure, publishReview, type PublicationResult } from './publication.js';
import { createPublicationTransport, type PublicationTransport } from './publication-transport.js';
import type { ClaimStore, OwnedClaim, ReviewerRun } from './review.js';
import { createGithubTransport, resolveWorkflow, type LiveRuntime } from './runtime.js';
import { createGithubSnapshotReads } from './snapshot.js';
import { acknowledged, type ExecutionState, type StatusResult } from './status.js';

export type LiveDependencies = Readonly<{
  runtime: LiveRuntime;
  /** The event's name and its parsed payload, held so no frame keeps a reference to it. */
  event: Readonly<{ name: string; payload: HeldEvent }>;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  /** Monotonic milliseconds. */
  now: () => number;
  /** The monotonic time the job started: every deadline's origin. */
  jobStartedAt: number;
  /** Epoch milliseconds, read live. */
  wallNow: () => number;
  /**
   * Registers the handler for the runner's cancellation signals, which the relaunched child
   * forwards. Only the first starts anything (G1 requirement 9).
   */
  onSignal: (handler: () => void) => void;
  writeError: (line: string) => void;
  /** Appends to the job's step summary; a throw is a failed write. */
  writeStepSummary: (text: string) => Promise<void>;
  /** Waits before a `confirm` lag re-read; defaults to a timer. */
  delay?: (ms: number) => Promise<void>;
  /** Publication's share in requests in place of the register's, which over-reserves every path. */
  publicationRequests?: number;
  /** Told each share's spend once the run ends, so a test can pin it; production passes none. */
  observe?: (spent: SpentShares) => void;
}>;
export type SpentShares = Readonly<{
  github: ReturnType<ReturnType<typeof createGithubTransport>['spent']>;
  publication: ReturnType<PublicationTransport['spent']>;
}>;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const AFTER_PENDING = Object.freeze({ kind: 'after-pending' as const });
const SUCCEEDED = 0;

/** The fixed stage a gate or write error from T2 or T3 names on the live line. */
function gateStage(error: { category: string }, write: 'comment' | 'terminal'): ErrorStage {
  if (error.category === 'verification') return 'freshness';
  if (error.category === 'ownership') return 'ownership';
  return write;
}

/**
 * G1 Task 14: one live review. It builds every reader from the raw inputs, claims the run, runs the
 * pipeline with T3's stale-comment discovery as its pre-config step, publishes, makes requirement
 * 9's always-run attempt when the job is failing without a confirmed terminal status, and maps the
 * facts to requirement 14's exit code and line. It returns the code; nothing here exits.
 */
export async function runLiveReview(dependencies: LiveDependencies): Promise<number> {
  const { runtime, fetch, now, jobStartedAt } = dependencies;
  const reviewer: ReviewerRun = Object.freeze({
    runId: runtime.reviewerRunId,
    runAttempt: runtime.reviewerRunAttempt,
  });
  const github = createGithubTransport({
    token: runtime.githubToken,
    fetch,
    now,
    startedAt: jobStartedAt,
  });
  const publication = createPublicationTransport({
    appToken: runtime.appToken,
    githubToken: runtime.githubToken,
    fetch,
    now,
    startedAt: jobStartedAt,
    ...(dependencies.publicationRequests === undefined
      ? {}
      : { maxRequests: dependencies.publicationRequests }),
  });

  // What the run has seen, gathered as it goes.
  let stopping = false;
  let signalStage: CancelStage | undefined;
  let signalAt: number | undefined;
  let stage: CancelStage = 'verification';
  let pendingSent = false;
  let lost = false;
  let binding: ReviewBinding | undefined;
  let handoff: PipelineHandoff | undefined;
  let terminalSent: ExecutionState | undefined;
  let terminalConfirmed = false;
  const inFlight = new Set<Promise<unknown>>();
  const abort = new AbortController();
  let firstSignal: () => void = () => undefined;
  const signalled = new Promise<void>((resolve) => (firstSignal = resolve));

  dependencies.onSignal(() => {
    // Only the first signal counts, even one that arrives after the attempt has begun.
    if (signalAt !== undefined) return;
    signalAt = now();
    signalStage = stage;
    stopping = true;
    abort.abort();
    firstSignal();
  });

  /** A main-path write: none starts once the attempt may have begun; each is awaited by it. */
  const mainWrite =
    <A extends unknown[], R>(send: (...args: A) => Promise<R>) =>
    (...args: A): Promise<R> => {
      if (stopping) return Promise.reject(new Error('stopped'));
      const sent = send(...args);
      inFlight.add(sent);
      void sent.then(
        () => inFlight.delete(sent),
        () => inFlight.delete(sent),
      );
      return sent;
    };
  const mainTransport: PublicationTransport = Object.freeze({
    ...publication,
    createStatus: (request: Parameters<PublicationTransport['createStatus']>[0]) => {
      // Marked before it is sent: a signal that arrives while it is dispatched must see it.
      if (stopping) return mainWrite(publication.createStatus)(request);
      if (request.state === 'pending') {
        pendingSent = true;
        stage = 'pending';
      } else terminalSent = request.state;
      const sent = mainWrite(publication.createStatus)(request);
      if (request.state === 'pending') return sent;
      // Acknowledged as written: no always-run attempt follows, even before T2's check returns.
      return sent.then((response) => {
        if (acknowledged(response, request)) terminalConfirmed = true;
        return response;
      });
    },
    createComment: mainWrite(publication.createComment),
    updateComment: mainWrite(publication.updateComment),
  });
  const delay = dependencies.delay ?? sleep;
  const store = createGithubClaimStore({
    transport: mainTransport,
    repository: runtime.repository,
    appSlug: runtime.appSlug,
    // The first signal cuts a lag wait already under way; the attempt's own wait runs in full.
    delay: (ms) =>
      stopping ? delay(ms) : Promise.race([delay(ms), signalled.then(() => 'cut' as const)]),
  });
  const claims: ClaimStore = Object.freeze({
    ...store,
    claim: async (value: ReviewBinding, run: ReviewerRun | undefined) => {
      binding = value;
      if (stopping) throw new Error('stopped');
      const result = await store.claim(value, run);
      if (result.kind === 'owned' && stage === 'pending') stage = 'analysis';
      return result;
    },
    confirm: async (claim: OwnedClaim) => {
      const result = await store.confirm(claim);
      if (result.kind === 'lost') lost = true;
      return result;
    },
    complete: async (claim: OwnedClaim) => {
      terminalConfirmed = true;
      await store.complete(claim);
    },
  });

  /** T3's discovery, kept to the one indicator T2 needs; a failed read omits it. */
  const preConfig = async (): Promise<PreConfigResult> => {
    const publisher = store.publisher();
    if (!binding || !publisher) return {};
    const found = await discoverManagedComment(
      { binding, publisher },
      { listComments: publication.listComments },
    );
    const reviewed = found.kind === 'discovered' ? found.comment?.reviewedHeadSha : undefined;
    return reviewed === undefined ? {} : { previousCommentIsStale: reviewed !== binding.headSha };
  };

  const resolved = await resolveWorkflow(runtime, github);
  if (!resolved) {
    dependencies.writeError('dependabot-review: workflow could not be verified; no review ran.');
    return EXIT_CODE.setupFailure;
  }
  // The pipeline records its hand-off in-process; the sink holds no token, so it cannot publish.
  const sink = createRehearsalSink(null);
  if (!sink) {
    dependencies.writeError(
      'dependabot-review: no publishable handoff (unclassified); nothing was published.',
    );
    return EXIT_CODE.errorBeforePending;
  }
  const extraLines: string[] = [];

  const publish = async (result: PipelineHandoff): Promise<ExitFacts> => {
    const pending = store.pending();
    const publisher = store.publisher();
    if (!binding || !pending || !publisher)
      return { errorAfterPending: 'unclassified', end: AFTER_PENDING };
    let published: PublicationResult;
    try {
      published = await publishReview(
        {
          binding,
          reviewer,
          claim: ownedClaimFor(binding, reviewer),
          publisher,
          pending,
          handoff: result,
        },
        {
          transport: mainTransport,
          claims,
          writeStepSummary: dependencies.writeStepSummary,
          onStage: (next) => (stage = next),
        },
      );
    } catch {
      return terminalConfirmed && terminalSent && terminalSent !== 'pending'
        ? {
            recorded: { state: terminalSent, review: result, after: { kind: 'error' } },
            end: AFTER_PENDING,
          }
        : { errorAfterPending: 'unclassified', end: AFTER_PENDING };
    }
    return publishedFacts(result, published);
  };

  const publishedFacts = (result: PipelineHandoff, published: PublicationResult): ExitFacts => {
    const { comment, summary, status } = published;
    // T2 acknowledged the terminal write: no always-run attempt follows, whatever its check found.
    if (status && 'publication' in status && status.publication === 'confirmed')
      terminalConfirmed = true;
    if (comment?.kind === 'error' && 'commentIds' in comment && comment.commentIds)
      extraLines.push(duplicateCommentsLine(comment.commentIds));
    let errorAfterPending: ErrorStage | undefined = commentError(comment);
    const failedAt =
      comment?.kind === 'error' ? 'comment' : summary === 'failed' ? 'summary' : undefined;
    if (comment?.kind === 'obsolete')
      return {
        lost: comment.cause === 'lost',
        end: { kind: 'obsolete', cause: comment.cause, afterPending: true },
      };
    if (status === null) {
      errorAfterPending ??= published.shareExhausted ? 'terminal' : 'unclassified';
      return { errorAfterPending, end: AFTER_PENDING };
    }
    return statusFacts(status, result, failedAt, errorAfterPending);
  };

  const run = async (): Promise<ExitFacts> => {
    let result: PipelineResult;
    try {
      result = await runReview({
        event: holdEvent({
          eventName: dependencies.event.name,
          payload: dependencies.event.payload.take(),
          expected: { repository: runtime.repository, workflow: resolved },
        }),
        repository: runtime.repository,
        llmApiKey: runtime.llmApiKey,
        eventReads: createEventReads(github, claims),
        watchReads: createWatchReads(github),
        snapshotReads: createGithubSnapshotReads(github),
        claims,
        reviewer,
        preConfig,
        abort: abort.signal,
        sink,
        githubFetch: authenticatedFetch(runtime.githubToken, fetch),
        publicFetch: researchFetchWithToken(runtime.githubToken, fetch),
        model: {
          now,
          analyze: ((batch, options) =>
            analyzeMistralBatch(batch, options, { fetch, now })) as typeof analyzeMistralBatch,
        },
        now,
        jobStartedAt,
        evaluationTime: dependencies.wallNow(),
        wallNow: dependencies.wallNow,
      });
    } catch {
      return pendingSent
        ? { errorAfterPending: 'unclassified', end: AFTER_PENDING }
        : { end: { kind: 'error-before-pending', reason: 'unclassified' } };
    }
    if (result.kind === 'handed-off') handoff = result;
    // D1 and the final check disagreed, or the final check failed: an error, not a recorded failure.
    if (result.kind === 'handed-off' && result.finalCheckError)
      return { errorAfterPending: 'freshness', end: AFTER_PENDING };
    if (result.kind === 'handed-off' && result.outcome !== 'stale') return publish(result);
    return pipelineFacts(result, store.replayed());
  };

  const main = run();
  const first = await Promise.race([
    main.then((facts) => ({ facts })),
    signalled.then(() => ({ facts: undefined })),
  ]);
  // The main path may still be unwinding after a signal; its result no longer decides anything.
  void main.catch(() => undefined);

  // After a signal the cancelled row decides; the end is only a placeholder.
  let facts: ExitFacts = first.facts ?? { end: AFTER_PENDING };
  const failing = first.facts === undefined || exitFor(first.facts).code !== SUCCEEDED;
  let attemptRecorded = false;
  if (failing && pendingSent && !terminalConfirmed && binding) {
    // A write in flight settles before the attempt decides (requirement 9).
    await Promise.allSettled(inFlight);
    stopping = true;
    const attempted = await attemptFailure(
      {
        binding,
        reviewer,
        claim: ownedClaimFor(binding, reviewer),
        ...(handoff?.preConfig?.previousCommentIsStale === undefined
          ? {}
          : { previousCommentIsStale: handoff.preConfig.previousCommentIsStale }),
      },
      {
        transport: publication,
        claims: store,
        graceEndsAt: () =>
          signalAt === undefined ? undefined : signalAt + limit('runner.cancelGraceMs'),
      },
    );
    if (attempted.kind === 'attempted') attemptRecorded = attempted.status.kind === 'published';
    if (attempted.kind === 'not-needed' && attempted.reason === 'lost') lost = true;
    // The deciding read found the main path's terminal write landed.
    if (attempted.kind === 'not-needed' && attempted.reason === 'terminal')
      terminalConfirmed = true;
  } else if (first.facts === undefined) {
    await Promise.allSettled(inFlight);
  }
  // A cancelled line names a terminal status that landed even if the main path never returned.
  if (!facts.recorded && terminalConfirmed && handoff && terminalSent && terminalSent !== 'pending')
    facts = { ...facts, recorded: { state: terminalSent, review: handoff } };
  facts = {
    ...facts,
    ...(lost ? { lost: true } : {}),
    ...(signalStage ? { signal: signalStage } : {}),
    ...(attemptRecorded ? { attemptRecorded: true } : {}),
  };
  const exit = exitFor(facts);
  dependencies.observe?.({ github: github.spent(), publication: publication.spent() });
  dependencies.writeError(exit.line);
  for (const line of extraLines) dependencies.writeError(line);
  return exit.code;
}

/** T3's error, as the stage the after-pending line names; nothing for any other result. */
function commentError(comment: CommentResult | null): ErrorStage | undefined {
  if (comment?.kind !== 'error') return undefined;
  return gateStage(comment, 'comment');
}

function statusFacts(
  status: StatusResult,
  review: PipelineHandoff,
  failedAt: 'comment' | 'summary' | undefined,
  errorAfterPending: ErrorStage | undefined,
): ExitFacts {
  const withFailedAt = failedAt ? { failedAt } : {};
  const recordedState = (state: ExecutionState) => (state === 'success' ? 'success' : 'failure');
  switch (status.kind) {
    case 'published':
      return {
        recorded: { state: recordedState(status.receipt.state), review, ...withFailedAt },
        end: AFTER_PENDING,
      };
    case 'obsolete':
      if (status.publication === 'confirmed')
        return {
          recorded: {
            state: recordedState(status.receipt.state),
            review,
            ...withFailedAt,
            after: { kind: 'obsolete', cause: status.cause },
          },
          end: AFTER_PENDING,
        };
      return {
        lost: status.cause === 'lost',
        ...(errorAfterPending ? { errorAfterPending } : {}),
        end: { kind: 'obsolete', cause: status.cause, afterPending: true },
      };
    case 'error':
      if (status.category === 'post-write')
        return {
          recorded: {
            state: recordedState(status.receipt.state),
            review,
            ...withFailedAt,
            after: { kind: 'error' },
          },
          end: AFTER_PENDING,
        };
      return {
        errorAfterPending: errorAfterPending ?? gateStage(status, 'terminal'),
        end: AFTER_PENDING,
      };
  }
}

/** The facts of a pipeline result that published nothing past the claim. */
function pipelineFacts(
  result: PipelineResult,
  replayed: ReturnType<ReturnType<typeof createGithubClaimStore>['replayed']>,
): ExitFacts {
  switch (result.kind) {
    case 'skipped':
      if (result.reason !== 'duplicate') return { end: { kind: 'skipped', reason: result.reason } };
      return replayed === 'claimed' || replayed === 'success' || replayed === 'failure'
        ? { end: { kind: 'duplicate', replay: replayed } }
        : { end: { kind: 'error-before-pending', reason: 'unclassified' } };
    case 'claim-obsolete':
      return {
        lost: result.cause === 'lost',
        end: {
          kind: 'obsolete',
          cause: result.cause,
          afterPending: result.publication === 'confirmed',
        },
      };
    case 'claim-error': {
      const error = result.error;
      if (error.category === 'write' || error.category === 'post-write')
        return { errorAfterPending: 'pending', end: AFTER_PENDING };
      const reason: BeforePendingReason =
        error.category === 'verification'
          ? 'freshness'
          : error.category === 'ownership'
            ? 'ownership'
            : 'unclassified';
      return { end: { kind: 'error-before-pending', reason } };
    }
    case 'not-eligible':
      return result.reason === 'verification'
        ? { end: { kind: 'error-before-pending', reason: 'verification' } }
        : { errorAfterPending: 'ownership', end: AFTER_PENDING };
    case 'failed':
      return { errorAfterPending: 'handoff', end: AFTER_PENDING };
    case 'handed-off':
      // Only a stale hand-off reaches here: it records no status and maps by its cause.
      return {
        lost: result.outcome === 'stale' && result.cause === 'lost',
        end:
          result.outcome === 'stale'
            ? { kind: 'obsolete', cause: result.cause, afterPending: true }
            : AFTER_PENDING,
      };
  }
}
