import { createOwnershipReader } from './adapters.js';
import { publicationLimits } from './budget.js';
import type { PublisherIdentity } from './claims.js';
import { publishManagedComment, type CommentResult } from './comments.js';
import type { ReviewBinding } from './event.js';
import { limit } from './limits.js';
import type { PipelineHandoff } from './pipeline.js';
import type { PublicationTransport } from './publication-transport.js';
import type { ClaimStore, OwnedClaim, ReviewerRun } from './review.js';
import { publishExecutionStatus, type StatusReceipt, type StatusResult } from './status.js';

export type PublisherDependencies = Readonly<{
  transport: Pick<
    PublicationTransport,
    | 'createStatus'
    | 'listComments'
    | 'readComment'
    | 'createComment'
    | 'updateComment'
    | 'freshnessReads'
    | 'spent'
  >;
  claims: Pick<ClaimStore, 'read' | 'confirm' | 'complete' | 'abandon'>;
  /** Writes the job's step summary; a throw is a failed write. */
  writeStepSummary: (text: string) => Promise<void>;
  /** Told as each publication stage starts, so a cancellation can name it (G1 requirement 14). */
  onStage?: (stage: PublicationStage) => void;
}>;
/** The publication stages of requirement 14's cancelled line, in the order they run. */
export type PublicationStage = 'comment' | 'summary' | 'terminal';

export type PublicationRequest = Readonly<{
  binding: ReviewBinding;
  reviewer: ReviewerRun;
  claim: OwnedClaim;
  publisher: PublisherIdentity;
  /** The confirmed pending write's receipt, which T3's input names. */
  pending: StatusReceipt;
  handoff: PipelineHandoff;
}>;

export type PublicationResult = Readonly<{
  /** T3's result, or null when the hand-off has no comment to write. */
  comment: CommentResult | null;
  /** The step summary for a digest body, written only after T3 recorded the comment. */
  summary: 'written' | 'failed' | null;
  /** T2's terminal result, or null when no terminal write was attempted. */
  status: StatusResult | null;
  /** A write was due after publication's share was spent; it was never sent (G1 requirement 13). */
  shareExhausted: boolean;
}>;

/** Thrown in place of a write the share no longer covers, so the request is never sent. */
class ShareExhausted extends Error {}

/**
 * G1 requirement 8's order after the pending write: at most one comment create or update through
 * T3, the step summary for a digest body (requirement 11), then T2's terminal status, `success`
 * only after the comment is confirmed current. Every check point reads ownership with `confirm`,
 * since the pending write has been made. A hand-off with status `none` writes nothing.
 */
export async function publishReview(
  request: PublicationRequest,
  deps: PublisherDependencies,
): Promise<PublicationResult> {
  const { binding, reviewer, claim, handoff } = request;
  let shareExhausted = false;
  const spent = (): boolean => {
    const used = deps.transport.spent();
    const limits = publicationLimits();
    return used.requests >= limits.maxRequests || used.bytes >= limits.maxTotalBytes;
  };
  /** Refuses a write the share no longer covers before it reaches the transport. */
  const guarded =
    <A, R>(write: (value: A) => Promise<R>) =>
    async (value: A): Promise<R> => {
      if (spent()) {
        shareExhausted = true;
        throw new ShareExhausted();
      }
      return write(value);
    };
  const readOwnership = createOwnershipReader(deps.claims, claim, () => true);
  const reads = deps.transport.freshnessReads;
  const done = (
    comment: CommentResult | null,
    summary: PublicationResult['summary'],
    status: StatusResult | null,
  ): PublicationResult => Object.freeze({ comment, summary, status, shareExhausted });

  if (handoff.handoff.status === 'none') return done(null, null, null);

  let comment: CommentResult | null = null;
  let summary: PublicationResult['summary'] = null;
  if (handoff.handoff.comment === 'eligible' && handoff.body !== null) {
    deps.onStage?.('comment');
    comment = await publishManagedComment(
      {
        binding,
        publisher: request.publisher,
        result: {
          identity: binding.identity,
          kind: handoff.outcome === 'complete' ? 'complete' : 'incomplete',
          body: handoff.body,
        },
        pending: request.pending,
      },
      {
        reads,
        readOwnership,
        listComments: deps.transport.listComments,
        readComment: deps.transport.readComment,
        createComment: guarded(deps.transport.createComment),
        updateComment: guarded(deps.transport.updateComment),
      },
    );
    // T3 found the binding obsolete or the claim lost: no later write may follow.
    if (comment.kind === 'obsolete') {
      await deps.claims.abandon(claim);
      return done(comment, null, null);
    }
    if (comment.kind === 'recorded' && handoff.summary !== undefined) {
      deps.onStage?.('summary');
      summary = await writeSummary(handoff.summary, deps.writeStepSummary);
    }
  }

  // A failed summary write is a comment-publication failure: `failure`, never `success`.
  const commentRecorded = comment?.kind === 'recorded' && summary !== 'failed';
  const complete = handoff.handoff.status === 'success' && commentRecorded;
  if (spent()) {
    shareExhausted = true;
    return done(comment, summary, null);
  }
  deps.onStage?.('terminal');
  const status = await publishExecutionStatus(
    {
      binding,
      reviewer,
      outcome: complete
        ? { kind: 'complete', identity: binding.identity, commentRecorded: true }
        : { kind: 'incomplete', identity: binding.identity },
      ...(handoff.preConfig?.previousCommentIsStale === undefined
        ? {}
        : { previousCommentIsStale: handoff.preConfig.previousCommentIsStale }),
    },
    { reads, readOwnership, createStatus: guarded(deps.transport.createStatus) },
  );
  if (status.kind === 'published') await deps.claims.complete(claim);
  else if (status.kind === 'obsolete') await deps.claims.abandon(claim);
  return done(comment, summary, status);
}

async function writeSummary(
  text: string,
  write: PublisherDependencies['writeStepSummary'],
): Promise<'written' | 'failed'> {
  if (Buffer.byteLength(text) > limit('github.stepSummary.maxBytes')) return 'failed';
  try {
    await write(text);
    return 'written';
  } catch {
    return 'failed';
  }
}

export type AttemptDependencies = Readonly<{
  transport: Pick<PublicationTransport, 'createStatus' | 'freshnessReads' | 'beginAttempt'>;
  claims: Pick<ClaimStore, 'read' | 'confirm' | 'complete'>;
  /** The end of the cancel grace on the transport's clock, or undefined before any signal. */
  graceEndsAt: () => number | undefined;
}>;

export type AttemptRequest = Readonly<{
  binding: ReviewBinding;
  reviewer: ReviewerRun;
  claim: OwnedClaim;
  /** The stale-comment indicator the pre-config step found, when it found one. */
  previousCommentIsStale?: boolean;
}>;

export type AttemptResult =
  /** The deciding read found nothing to fail: a terminal status landed, the claim is lost, or the read failed. */
  | Readonly<{ kind: 'not-needed'; reason: 'terminal' | 'lost' | 'error' }>
  | Readonly<{ kind: 'attempted'; status: StatusResult }>;

/**
 * G1 requirement 9's always-run `failure` attempt. Its deciding `confirm` is not a check point and
 * runs no freshness read: a terminal record of this run means that write landed, and `lost` or a
 * failed read writes nothing, as T2's gate would refuse. Only `pending` calls T2's `failure` write,
 * whose gate runs freshness and `confirm` before and after it. Its requests are exempt from the job
 * window and bounded by the cancel grace instead.
 */
export async function attemptFailure(
  request: AttemptRequest,
  deps: AttemptDependencies,
): Promise<AttemptResult> {
  const { binding, reviewer, claim } = request;
  deps.transport.beginAttempt(deps.graceEndsAt);
  const decided = await deps.claims.confirm(claim);
  if (decided.kind !== 'owned') return Object.freeze({ kind: 'not-needed', reason: decided.kind });
  if (decided.state !== 'pending') return Object.freeze({ kind: 'not-needed', reason: 'terminal' });
  const status = await publishExecutionStatus(
    {
      binding,
      reviewer,
      outcome: { kind: 'incomplete', identity: binding.identity },
      ...(request.previousCommentIsStale === undefined
        ? {}
        : { previousCommentIsStale: request.previousCommentIsStale }),
    },
    {
      reads: deps.transport.freshnessReads,
      readOwnership: createOwnershipReader(deps.claims, claim, () => true),
      createStatus: deps.transport.createStatus,
    },
  );
  if (status.kind === 'published') await deps.claims.complete(claim);
  return Object.freeze({ kind: 'attempted', status });
}
