/**
 * A review's diagnostics: the fixed reason it ended as it did, and how its model calls went. One
 * record carries both from assessment to the printed line and the rehearsal trace, beside the
 * handoff and never on it (docs/specs/SPEC-review-diagnostics.md).
 *
 * To add a kind of reason, put its closed list in src/review.ts, then add its owner to
 * `DiagnosticDetails`. The type checker names the rest: its sink rule, its copy, and its text.
 */
import {
  assessmentFailureReason,
  modelFailure,
  modelUnavailableReason,
  type AnalysisTiming,
  type AssessmentFailureReason,
  type FreshnessDetail,
  type InternalFailureStage,
  type ModelUnavailableReason,
  type ReviewOutcomeKind,
} from './review.js';

/** Where a review ended: the stage of an internal failure, or the kind of any other outcome. */
export type EndPoint = Exclude<ReviewOutcomeKind, 'internal-failure'> | InternalFailureStage;

/** Each owner's detail. The owner is the end point its detail belongs to, and the only one. */
export type DiagnosticDetails = Readonly<{
  'model-unavailable': Readonly<{ reason: ModelUnavailableReason }>;
  assessment: Readonly<{ reason: AssessmentFailureReason }>;
  freshness: FreshnessDetail;
}>;
export type DetailOwner = keyof DiagnosticDetails;
export type DiagnosticDetail<O extends DetailOwner = DetailOwner> = {
  [K in O]: Readonly<{ owner: K }> & DiagnosticDetails[K];
}[O];

/** What the rehearsal sink does with each owner's detail; the owners differ on purpose. */
const SINK_RULES = {
  'model-unavailable': { required: true, refusedElsewhere: false },
  assessment: { required: true, refusedElsewhere: true },
  freshness: { required: false, refusedElsewhere: false },
} as const satisfies Record<
  DetailOwner,
  Readonly<{
    /** Refuse a handoff that ended here without a usable detail. */
    required: boolean;
    /** Refuse a handoff that ended elsewhere but carries this detail, rather than drop the detail. */
    refusedElsewhere: boolean;
  }>
>;

type Timing = Readonly<{ analysisTiming?: AnalysisTiming }>;
export type Diagnostics = Timing & Readonly<{ detail?: DiagnosticDetail }>;
type WithDetail<O extends DetailOwner> = Readonly<{
  diagnostics: Timing & Readonly<{ detail: DiagnosticDetail<O> }>;
}>;
type MayHaveDetail<O extends DetailOwner> = Readonly<{
  diagnostics?: Timing & Readonly<{ detail?: DiagnosticDetail<O> }>;
}>;

/** The kind, and the stage of an internal failure, that say a review ended at `P`. */
export type EndedAt<P extends EndPoint> = P extends InternalFailureStage
  ? Readonly<{ kind: 'internal-failure'; stage: P }>
  : Readonly<{ kind: P; stage?: never }>;
/** The record of a review that ended at `P`: its owner's detail, or none when `P` has no owner. */
export type DiagnosticsAt<P extends EndPoint> = P extends DetailOwner
  ? WithDetail<P>
  : MayHaveDetail<never>;
/** The record beside an outcome kind; an internal failure's kind alone does not name its stage. */
export type DiagnosticsOf<K extends ReviewOutcomeKind> = K extends EndPoint
  ? DiagnosticsAt<K>
  : MayHaveDetail<DetailOwner & InternalFailureStage>;
/** The record on a trace, where a detail the sink does not require is optional. */
export type TraceDiagnosticsAt<P extends EndPoint> = P extends DetailOwner
  ? (typeof SINK_RULES)[P]['required'] extends true
    ? WithDetail<P>
    : MayHaveDetail<P>
  : MayHaveDetail<never>;

/** A detail as printed after an outcome or stage. Every part is a fixed literal. */
export function detailText(detail: DiagnosticDetail): string {
  switch (detail.owner) {
    case 'model-unavailable':
    case 'assessment':
      return detail.reason;
    case 'freshness':
      return `${detail.field} ${detail.reason}`;
  }
}

/** Copies only a detail's known fields, or gives null for one the sink must not record. */
function copyDetail(detail: DiagnosticDetail): DiagnosticDetail | null {
  const { owner } = detail;
  switch (owner) {
    case 'model-unavailable':
      return Object.freeze({ owner, reason: modelUnavailableReason(detail.reason) });
    case 'assessment': {
      const reason = assessmentFailureReason(detail.reason);
      return reason ? Object.freeze({ owner, reason }) : null;
    }
    case 'freshness':
      return Object.freeze({ owner, field: detail.field, reason: detail.reason });
  }
}

function copyAnalysisTiming(value: AnalysisTiming | undefined): AnalysisTiming | undefined {
  if (
    !value ||
    !Number.isSafeInteger(value.callsDispatched) ||
    value.callsDispatched < 0 ||
    !Number.isSafeInteger(value.maxSplitDepth) ||
    value.maxSplitDepth < 0 ||
    value.callDurationsMs.length !== value.callsDispatched ||
    value.callDurationsMs.some((duration) => !Number.isSafeInteger(duration) || duration < 0) ||
    value.callOutcomes.length !== value.callsDispatched ||
    !Number.isSafeInteger(value.retryCalls) ||
    value.retryCalls < 0 ||
    value.retryCalls > value.callsDispatched
  )
    return undefined;
  return Object.freeze({
    callsDispatched: value.callsDispatched,
    callDurationsMs: Object.freeze([...value.callDurationsMs]),
    callOutcomes: Object.freeze(
      value.callOutcomes.map((outcome) =>
        outcome === 'validated' ? outcome : modelFailure(outcome),
      ),
    ),
    retryCalls: value.retryCalls,
    maxSplitDepth: value.maxSplitDepth,
  });
}

/**
 * The record a sink may keep for a handoff that ended at `end`, as a frozen copy of its known
 * fields that is empty when nothing is kept. Null means the sink must refuse the handoff.
 */
export function sinkDiagnostics(
  end: EndPoint,
  given: Diagnostics | undefined,
): Readonly<{ diagnostics?: Diagnostics }> | null {
  const detail = given?.detail;
  const belongs = detail?.owner === end;
  // Read as a string: the sink is handed the record at run time and drops an owner it doesn't know.
  const rules: Readonly<Record<string, (typeof SINK_RULES)[DetailOwner] | undefined>> = SINK_RULES;
  if (detail && !belongs && rules[detail.owner]?.refusedElsewhere) return null;
  const kept = detail && belongs ? copyDetail(detail) : null;
  if (!kept && rules[end]?.required) return null;
  const analysisTiming = copyAnalysisTiming(given?.analysisTiming);
  if (!kept && !analysisTiming) return {};
  return {
    diagnostics: Object.freeze({
      ...(kept ? { detail: kept } : {}),
      ...(analysisTiming ? { analysisTiming } : {}),
    }),
  };
}
