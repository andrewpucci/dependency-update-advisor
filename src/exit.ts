import type { ReplayAnswer } from './claims.js';
import type { ObsoleteCause } from './event.js';
import { EXIT_CODE } from './format.js';
import { limit } from './limits.js';
import type { PipelineHandoff } from './pipeline.js';
import type { AnalysisTiming, InternalFailureStage } from './review.js';
import type { PublicationObsoleteCause } from './status.js';

/** Where a cancellation or timeout signal found the run (G1 requirement 14's cancelled row). */
export type CancelStage =
  | 'verification'
  | 'pending'
  | 'analysis'
  | 'comment'
  | 'summary'
  | 'terminal';
/** Where an error after the pending write stopped publication: a publication or W2 stage. */
export type ErrorStage =
  | 'pending'
  | 'ownership'
  | 'freshness'
  | 'unclassified'
  | 'comment'
  | 'summary'
  | 'terminal'
  | InternalFailureStage;
/** Why nothing was publishable before the pending write was attempted. */
export type BeforePendingReason =
  | 'verification'
  | 'identity'
  | 'ownership'
  | 'freshness'
  | 'unclassified';

/** The terminal status the main path recorded, and what T2's check after that write found. */
export type RecordedFacts = Readonly<{
  state: 'success' | 'failure';
  /** The published review, whose outcome, reason, stage, detail, and timing the line prints. */
  review: PipelineHandoff;
  /** The comment or summary stage whose failure made the status `failure`, if one did. */
  failedAt?: 'comment' | 'summary';
  /** An error, or an obsolete cause, from T2's check after the write or a later escaping throw. */
  after?:
    | Readonly<{ kind: 'error' }>
    | Readonly<{ kind: 'obsolete'; cause: PublicationObsoleteCause }>;
}>;

/** How the run stopped when no recorded status, error after pending, signal, or `lost` decides it. */
export type RunEnd =
  | Readonly<{ kind: 'skipped'; reason: 'ineligible' | 'obsolete' }>
  /** T1's duplicate result, with the claim store's in-process replay answer. */
  | Readonly<{ kind: 'duplicate'; replay: Exclude<ReplayAnswer, 'unseen'> }>
  | Readonly<{ kind: 'obsolete'; cause: PublicationObsoleteCause; afterPending: boolean }>
  | Readonly<{ kind: 'error-before-pending'; reason: BeforePendingReason }>
  /** Past the pending write with nothing recorded and no error named: fails closed. */
  | Readonly<{ kind: 'after-pending' }>;

/**
 * What the live runner saw, gathered as the run proceeds. Several facts can hold at once, so the
 * mapping applies requirement 14's match order rather than the order they happened in.
 */
export type ExitFacts = Readonly<{
  /** `lost` seen anywhere: a `confirm` read, or the cause on T2's or T3's obsolete result. */
  lost?: boolean;
  /** A cancellation or timeout signal arrived at this stage. */
  signal?: CancelStage;
  recorded?: RecordedFacts;
  /** Whether the always-run attempt recorded `failure`. */
  attemptRecorded?: boolean;
  /** The first error result after the pending write. */
  errorAfterPending?: ErrorStage;
  end: RunEnd;
}>;

export type Exit = Readonly<{ code: number; line: string }>;

const PREFIX = 'dependabot-review:';
const SUCCEEDED = 0;
/** T1 causes that leave the job green when the run turns obsolete after its pending write (choice 9). */
const PASSING_CAUSES: readonly ObsoleteCause[] = ['closed', 'head-moved', 'newer-attempt'];

/** R1's analysis timing, as W2's rehearsal lines print it. */
export function analysisTimingLine(timing: AnalysisTiming): string {
  const durations = timing.callDurationsMs.map((duration) =>
    Math.min(duration, limit('startup.maxReportedDurationMs')),
  );
  if (timing.callsDispatched === 0)
    return `analysis 0 calls, max split depth ${timing.maxSplitDepth}`;
  const label = timing.callsDispatched === 1 ? 'call' : 'calls';
  const { retryCalls } = timing;
  const retries = retryCalls ? `, ${retryCalls} ${retryCalls === 1 ? 'retry' : 'retries'}` : '';
  return `analysis ${timing.callsDispatched} ${label} (${durations.join(', ')} ms), max split depth ${timing.maxSplitDepth}${retries}${notAccepted(timing.callOutcomes)}`;
}

/** Names each category that kept a reply from being accepted, or nothing when all were. */
function notAccepted(outcomes: AnalysisTiming['callOutcomes']): string {
  const counts = new Map<string, number>();
  for (const outcome of outcomes)
    if (outcome !== 'validated') counts.set(outcome, (counts.get(outcome) ?? 0) + 1);
  if (!counts.size) return '';
  const parts = [...counts.keys()].sort().map((category) => `${category} ${counts.get(category)}`);
  return `, not accepted: ${parts.join(', ')}`;
}

/**
 * `<outcome>[ (<reason>)][ at <stage>[ (<detail>)]]` for a hand-off, as W2's rehearsal lines print
 * it. Only fixed literals chosen in trusted code reach it. `failedAt` names a publication stage for
 * an outcome that has none of its own, as only an internal failure does.
 */
export function outcomeText(review: PipelineHandoff, failedAt?: 'comment' | 'summary'): string {
  if (review.handoff.kind !== 'internal-failure') {
    const reason =
      review.outcome === 'model-unavailable' ? ` (${review.modelUnavailableReason})` : '';
    return `${review.outcome}${reason}${failedAt ? ` at ${failedAt}` : ''}`;
  }
  const detail =
    review.handoff.stage === 'assessment' && review.assessmentFailureReason
      ? ` (${review.assessmentFailureReason})`
      : review.detail
        ? ` (${review.detail.field} ${review.detail.reason})`
        : '';
  return `internal-failure at ${review.handoff.stage}${detail}`;
}

/** The `; <analysis timing>` part of a line, or nothing when the hand-off carries no timing. */
export function timingText(review: PipelineHandoff): string {
  return review.analysisTiming ? `; ${analysisTimingLine(review.analysisTiming)}` : '';
}

function recordedLine(recorded: RecordedFacts): string {
  return `${PREFIX} published ${outcomeText(recorded.review, recorded.failedAt)}${timingText(recorded.review)}; status ${recorded.state}`;
}

/** The one extra line T3 requires: the numeric IDs of duplicate managed comments, nothing else. */
export function duplicateCommentsLine(ids: readonly number[]): string {
  return `${PREFIX} duplicate managed comments ${ids.join(', ')}.`;
}

const lostExit = (): Exit => ({
  code: EXIT_CODE.lost,
  line: `${PREFIX} another writer changed this review's status; nothing more was published.`,
});

const isLost = (facts: ExitFacts) =>
  facts.lost === true ||
  (facts.recorded?.after?.kind === 'obsolete' && facts.recorded.after.cause === 'lost') ||
  (facts.end.kind === 'obsolete' && facts.end.cause === 'lost');

/** The status a cancelled job reports: what the main path or the always-run attempt recorded. */
function cancelledStatus(facts: ExitFacts): string {
  if (facts.recorded) return facts.recorded.state;
  return facts.attemptRecorded ? 'failure' : 'not recorded';
}

function endExit(end: RunEnd): Exit {
  switch (end.kind) {
    case 'skipped':
      return {
        code: SUCCEEDED,
        line: `${PREFIX} event skipped (${end.reason}); nothing was published.`,
      };
    case 'duplicate':
      if (end.replay === 'success')
        return {
          code: SUCCEEDED,
          line: `${PREFIX} event skipped (duplicate); nothing was published.`,
        };
      return end.replay === 'claimed'
        ? {
            code: EXIT_CODE.duplicateClaimed,
            line: `${PREFIX} review claimed by an earlier attempt; start a new CI attempt.`,
          }
        : {
            code: EXIT_CODE.duplicateFailure,
            line: `${PREFIX} review already recorded failure; start a new CI attempt.`,
          };
    case 'obsolete': {
      // `lost` is matched before any end, so the cause here is one of T1's.
      const cause = end.cause as ObsoleteCause;
      if (!end.afterPending || PASSING_CAUSES.includes(cause))
        return {
          code: SUCCEEDED,
          line: `${PREFIX} run obsolete (${cause}); nothing more was published.`,
        };
      return {
        code: EXIT_CODE.obsoleteNeedsAttempt,
        line: `${PREFIX} run obsolete (${cause}); start a new CI attempt.`,
      };
    }
    case 'error-before-pending':
      return {
        code: EXIT_CODE.errorBeforePending,
        line: `${PREFIX} no publishable handoff (${end.reason}); nothing was published.`,
      };
    case 'after-pending':
      return afterPendingError('unclassified', false);
  }
}

function afterPendingError(stage: ErrorStage, failureRecorded: boolean): Exit {
  return {
    code: EXIT_CODE.errorAfterPending,
    line: `${PREFIX} publication failed at ${stage}; failure status ${failureRecorded ? 'recorded' : 'not recorded'}.`,
  };
}

/**
 * G1 requirement 14: the job's exit code and its one live stderr line. Rows are matched in the
 * requirement's order: `lost` always wins, so a breach never hides behind a recorded `success`; then
 * a cancellation; then a status the main path recorded; then an error after the pending write, which
 * a later passing obsolete cause cannot clear; then how the run ended.
 */
export function exitFor(facts: ExitFacts): Exit {
  if (isLost(facts)) return lostExit();
  if (facts.signal)
    return {
      code: EXIT_CODE.cancelled,
      line: `${PREFIX} job cancelled at ${facts.signal}; status ${cancelledStatus(facts)}.`,
    };
  const recorded = facts.recorded;
  if (recorded) {
    const statusCode = recorded.state === 'success' ? SUCCEEDED : EXIT_CODE.recordedFailure;
    if (recorded.after?.kind === 'error')
      return {
        code: EXIT_CODE.recheckFailed,
        line: `${recordedLine(recorded)}; recheck failed at terminal.`,
      };
    if (recorded.after?.kind === 'obsolete')
      return {
        code: statusCode,
        line: `${recordedLine(recorded)}; run obsolete (${recorded.after.cause}) afterward.`,
      };
    return { code: statusCode, line: `${recordedLine(recorded)}.` };
  }
  if (facts.errorAfterPending)
    return afterPendingError(facts.errorAfterPending, facts.attemptRecorded === true);
  return endExit(facts.end);
}
