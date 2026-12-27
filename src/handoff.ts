import { createHash } from 'node:crypto';
import { limit } from './limits.js';
import type { PacketGap } from './packet.js';
import type { DroppedOptional } from './optional-evidence.js';
import {
  sinkDiagnostics,
  type Diagnostics,
  type EndedAt,
  type EndPoint,
  type TraceDiagnosticsAt,
} from './diagnostics.js';
import {
  internalFailureStage,
  reviewOutcome,
  type ClaimStore,
  type InternalFailureStage,
  type OwnedClaim,
  type ReviewOutcomeKind,
} from './review.js';

type ReviewHandoffBase = Readonly<{
  identity: OwnedClaim['identity'];
  generation: number;
  status: 'none' | 'failure' | 'success';
  /** What the outcome may eventually do; whether a body exists is reported separately. */
  comment: 'none' | 'eligible';
  body: 'present' | 'absent';
  /** Which sources gave no usable evidence and why; never error text. */
  gaps: readonly PacketGap[];
  /** Bounded, redacted accounting for optional packet evidence removed to meet a budget. */
  droppedOptional: OptionalEvidenceDropCounts;
  /**
   * Set only when the body is the decision digest: the full review the run's step summary holds,
   * by its UTF-8 byte length and SHA-256, until D4 writes it (L11, item 1).
   */
  stepSummary?: StepSummaryRecord;
}>;
/** A step summary named by its size and digest; its text never enters the handoff. */
export type StepSummaryRecord = Readonly<{ bytes: number; sha256: string }>;
export type ReviewHandoff =
  | (ReviewHandoffBase & Readonly<{ kind: 'internal-failure'; stage: InternalFailureStage }>)
  | (ReviewHandoffBase &
      Readonly<{ kind: Exclude<ReviewOutcomeKind, 'internal-failure'>; stage?: never }>);
export type OptionalEvidenceDropCounts = Readonly<{ reachability: number; proof: number }>;
/** What the pipeline knows about the result beyond its outcome kind. */
export type HandoffDetail = Readonly<{
  body: boolean;
  gaps: readonly PacketGap[];
  droppedOptional?: readonly DroppedOptional[];
  /** The full review for the step summary, when the body is the decision digest. */
  summary?: string;
  /** Required for internal failures; defaults to the safe catch-all for direct callers. */
  stage?: InternalFailureStage;
}>;

/** Every gap is kept: a handoff that hid one would report evidence as more complete than it is. */
function copyGaps(gaps: readonly PacketGap[]): readonly PacketGap[] {
  return Object.freeze(gaps.map(({ source, reason }) => Object.freeze({ source, reason })));
}
function countDroppedOptional(dropped: readonly DroppedOptional[]): OptionalEvidenceDropCounts {
  let reachability = 0,
    proof = 0;
  for (const record of dropped)
    if (record.kind === 'reachability') reachability += 1;
    else proof += 1;
  return Object.freeze({ reachability, proof });
}
function stepSummaryRecord(summary: string): StepSummaryRecord {
  return Object.freeze({
    bytes: Buffer.byteLength(summary),
    sha256: createHash('sha256').update(summary).digest('hex'),
  });
}
export type HandoffResult =
  | Readonly<{ kind: 'ready'; handoff: ReviewHandoff }>
  | Readonly<{ kind: 'stale' }>;

/** Maps an owned outcome to publication intent without receiving a write capability. */
export async function createReviewHandoff(
  claims: ClaimStore,
  claim: OwnedClaim,
  kind: ReviewOutcomeKind,
  detail: HandoffDetail = { body: false, gaps: [], droppedOptional: [] },
): Promise<HandoffResult> {
  const state = await claims.read(claim);
  if (
    state.kind !== 'owned' ||
    state.owner !== claim.owner ||
    state.generation !== claim.generation
  )
    return { kind: 'stale' };
  const outcome = reviewOutcome(kind);
  const detailBase = {
    identity: claim.identity,
    generation: claim.generation,
    status: outcome.status,
    comment: outcome.comment,
    body: detail.body ? ('present' as const) : ('absent' as const),
    gaps: copyGaps(detail.gaps),
    droppedOptional: countDroppedOptional(detail.droppedOptional ?? []),
    ...(detail.summary === undefined ? {} : { stepSummary: stepSummaryRecord(detail.summary) }),
  };
  return {
    kind: 'ready',
    handoff: Object.freeze({
      kind,
      ...(kind === 'internal-failure' ? { stage: internalFailureStage(detail.stage) } : {}),
      ...detailBase,
    }) as ReviewHandoff,
  };
}

type RehearsalTraceBase = Readonly<{
  identity: OwnedClaim['identity'];
  generation: number;
  status: ReviewHandoff['status'];
  comment: ReviewHandoff['comment'];
  body: ReviewHandoff['body'];
  gaps: ReviewHandoff['gaps'];
  droppedOptional: ReviewHandoff['droppedOptional'];
  stepSummary?: StepSummaryRecord;
}>;
/** Its `diagnostics` say why the review ended as it did and how its model calls went. */
export type RehearsalTrace = RehearsalTraceBase &
  { [P in EndPoint]: EndedAt<P> & TraceDiagnosticsAt<P> }[EndPoint];
export type RehearsalSink = Readonly<{
  /**
   * Keeps `diagnostics` beside the handoff in the trace, by the rules in src/diagnostics.ts, which
   * can also refuse the record; it never enters the handoff.
   */
  record: (handoff: ReviewHandoff, diagnostics?: Diagnostics) => boolean;
  traces: () => readonly RehearsalTrace[];
}>;

/** A bounded local sink deliberately rejects every usable App token and has no client fallback. */
export function createRehearsalSink(appToken: string | null): RehearsalSink | null {
  if (appToken) return null;
  const traces: RehearsalTrace[] = [];
  return Object.freeze({
    record: (handoff, given) => {
      if (traces.length >= limit('handoff.maxTraces')) return false;
      const kept = sinkDiagnostics(
        handoff.kind === 'internal-failure' ? handoff.stage : handoff.kind,
        given,
      );
      if (!kept) return false;
      const traceBase = {
        identity: Object.freeze([...handoff.identity]) as OwnedClaim['identity'],
        generation: handoff.generation,
        status: handoff.status,
        comment: handoff.comment,
        body: handoff.body,
        gaps: copyGaps(handoff.gaps),
        droppedOptional: handoff.droppedOptional,
        ...(handoff.stepSummary
          ? {
              stepSummary: Object.freeze({
                bytes: handoff.stepSummary.bytes,
                sha256: handoff.stepSummary.sha256,
              }),
            }
          : {}),
      };
      traces.push(
        Object.freeze({
          kind: handoff.kind,
          ...(handoff.kind === 'internal-failure' ? { stage: handoff.stage } : {}),
          ...kept,
          ...traceBase,
        }) as RehearsalTrace,
      );
      return true;
    },
    traces: () => Object.freeze([...traces]),
  });
}
