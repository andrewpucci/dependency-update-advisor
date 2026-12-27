import { analyzeDecisionUnits, type UnitRecord } from './analysis/batches.js';
import { analyzeMistralBatch } from './analysis/mistral.js';
import type { ConfigResult } from './config.js';
import type { DiagnosticsAt } from './diagnostics.js';
import type { SignalAttempt } from './evidence/policy-signals.js';
import type { PacketGap } from './packet.js';
import {
  modelUnavailableReason,
  type AnalysisTiming,
  type AssessmentFailureReason,
} from './review.js';
import { renderDecisionBrief } from './reporting.js';
import { requiredEvidence } from './required-evidence.js';
import type { UnavailableStage } from './research.js';
import type { PacketResult } from './schema.js';
import { formDecisionUnits, type DecisionCoverage } from './units.js';

type Packet = Extract<PacketResult, { ok: true }>['packet'];
type AssessedKind = 'complete' | 'incomplete-evidence';
export type AssessmentResult =
  | (Readonly<{
      records: readonly UnitRecord[];
      coverage: DecisionCoverage;
      diagnostics: Readonly<{ analysisTiming: AnalysisTiming }>;
    }> &
      { [K in AssessedKind]: Readonly<{ kind: K }> & DiagnosticsAt<K> }[AssessedKind])
  | (Readonly<{ kind: 'model-unavailable' }> & DiagnosticsAt<'model-unavailable'>)
  | (Readonly<{ kind: 'internal-failure' }> & DiagnosticsAt<'assessment'>);
export type AssessmentInput = Readonly<{
  packet: Packet;
  config: ConfigResult;
  apiKey: string | null;
  evaluatedAt: number;
  /** Research stages that stopped or returned nothing; they can make success impossible. */
  unavailableStages: readonly UnavailableStage[];
  deadlineMs: number;
  signal?: AbortSignal;
  /** Replaces the model transport and clock; defaults to the platform fetch and monotonic clock. */
  model?: Readonly<{ now: () => number; analyze: typeof analyzeMistralBatch }>;
}>;

/** An assessment that failed for `reason`. Only a render failure has M2's timing to pass on. */
const failed = (reason: AssessmentFailureReason, analysisTiming?: AnalysisTiming) => ({
  kind: 'internal-failure' as const,
  diagnostics: {
    detail: { owner: 'assessment' as const, reason },
    ...(analysisTiming ? { analysisTiming } : {}),
  },
});

/** Uses the established M2 batching contract; no raw model data crosses this boundary. */
export async function assessReviewPacket(input: AssessmentInput): Promise<AssessmentResult> {
  if (!input.config.ok) return failed('config');
  if (!input.apiKey)
    return {
      kind: 'model-unavailable',
      diagnostics: { detail: { owner: 'model-unavailable', reason: 'no-key' } },
    };
  try {
    const model = input.model;
    const result = await analyzeDecisionUnits(
      {
        inventory: formDecisionUnits(input.packet),
        config: input.config,
        evaluatedAt: input.evaluatedAt,
      },
      { apiKey: input.apiKey, deadlineMs: input.deadlineMs, signal: input.signal },
      model ? { now: model.now, analyze: model.analyze } : {},
    );
    if (!result.ok)
      return failed(result.category === 'input' ? 'analysis-input' : 'analysis-configuration');
    const analysisTiming: AnalysisTiming = {
      callsDispatched: result.diagnostics.callsDispatched,
      callDurationsMs: result.diagnostics.callDurationsMs,
      callOutcomes: result.diagnostics.callOutcomes,
      retryCalls: result.diagnostics.retryCalls,
      maxSplitDepth: result.diagnostics.maxSplitDepth,
    };
    if (result.analysisUnavailable) {
      // Analysis is unavailable only when no unit was assessed, so every record is unresolved and
      // carries a category. Records are in inventory order; the first unit names the reason.
      return {
        kind: 'model-unavailable',
        diagnostics: {
          detail: {
            owner: 'model-unavailable',
            reason: modelUnavailableReason(result.records[0]?.category),
          },
          analysisTiming,
        },
      };
    }
    const { complete } = requiredEvidence(result.coverage, input.unavailableStages);
    const kind = complete ? 'complete' : 'incomplete-evidence';
    return {
      kind,
      records: result.records,
      coverage: result.coverage,
      diagnostics: { analysisTiming },
    };
  } catch {
    return failed('analysis-exception');
  }
}

export type ReviewResult = Readonly<{
  /** A comment-ready body, present only when the renderer accepted a valid assessment. */
  body: string | null;
  /**
   * The full review for the run's step summary, set only when the body is the decision digest
   * because the required content did not fit the comment.
   */
  summary?: string;
  /** Set when the brief was too large to render, which is a limit, not a defect. */
  gaps?: readonly PacketGap[];
}> &
  /** `diagnostics` carry M2's timing only after M2 returned an `ok` result. */
  (
    | (Readonly<{ kind: 'complete' | 'incomplete-evidence' }> &
        DiagnosticsAt<'complete' | 'incomplete-evidence'>)
    | (Readonly<{ kind: 'internal-failure' }> & DiagnosticsAt<'assessment'>)
    | (Readonly<{ kind: 'model-unavailable' }> & DiagnosticsAt<'model-unavailable'>)
  );
export type ReviewInput = AssessmentInput &
  Readonly<{
    signalAttempts: readonly SignalAttempt[];
  }>;

/**
 * Assesses the packet and renders its review body. The renderer runs only for a valid assessment;
 * a renderer failure becomes an internal failure with no body, so the prior comment is preserved.
 */
export async function reviewPacket(input: ReviewInput): Promise<ReviewResult> {
  const assessed = await assessReviewPacket(input);
  if (!('coverage' in assessed)) return { ...assessed, body: null };
  const { diagnostics } = assessed;
  try {
    const rendered = renderDecisionBrief({
      binding: input.packet.binding,
      signalBinding: input.packet.binding,
      generatedAt: new Date(input.evaluatedAt).toISOString(),
      coverage: assessed.coverage,
      records: assessed.records,
      analysisUnavailable: false,
      signalAttempts: input.signalAttempts,
      unavailableStages: input.unavailableStages,
      retryAfter: input.packet.retryAfter,
    } as never);
    if (!rendered.ok)
      return rendered.category === 'size'
        ? {
            ...failed('render-size', diagnostics.analysisTiming),
            body: null,
            gaps: [{ source: 'brief', reason: 'budget' }],
          }
        : { ...failed('render-rejected', diagnostics.analysisTiming), body: null };
    return {
      kind: assessed.kind,
      body: rendered.body,
      ...(rendered.summary === undefined ? {} : { summary: rendered.summary }),
      diagnostics,
    };
  } catch {
    return { ...failed('render-exception', diagnostics.analysisTiming), body: null };
  }
}
