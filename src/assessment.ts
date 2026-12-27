import { analyzeDecisionUnits, type UnitRecord } from './analysis/batches.js';
import { analyzeMistralBatch } from './analysis/mistral.js';
import type { ConfigResult } from './config.js';
import type { SignalAttempt } from './evidence/policy-signals.js';
import type { PacketGap } from './packet.js';
import {
  modelUnavailableReason,
  type AnalysisTiming,
  type AssessmentFailureReason,
  type ModelUnavailableReason,
} from './review.js';
import { renderDecisionBrief } from './reporting.js';
import { requiredEvidence } from './required-evidence.js';
import type { UnavailableStage } from './research.js';
import type { PacketResult } from './schema.js';
import { formDecisionUnits, type DecisionCoverage } from './units.js';

type Packet = Extract<PacketResult, { ok: true }>['packet'];
export type AssessmentResult =
  | Readonly<{
      kind: 'complete' | 'incomplete-evidence';
      records: readonly UnitRecord[];
      coverage: DecisionCoverage;
      analysisTiming: AnalysisTiming;
    }>
  | Readonly<{
      kind: 'model-unavailable';
      reason: ModelUnavailableReason;
      analysisTiming?: AnalysisTiming;
    }>
  | Readonly<{ kind: 'internal-failure'; reason: AssessmentFailureReason }>;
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

/** Uses the established M2 batching contract; no raw model data crosses this boundary. */
export async function assessReviewPacket(input: AssessmentInput): Promise<AssessmentResult> {
  if (!input.config.ok) return { kind: 'internal-failure', reason: 'config' };
  if (!input.apiKey) return { kind: 'model-unavailable', reason: 'no-key' };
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
      return {
        kind: 'internal-failure',
        reason: result.category === 'input' ? 'analysis-input' : 'analysis-configuration',
      };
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
        reason: modelUnavailableReason(result.records[0]?.category),
        analysisTiming,
      };
    }
    const { complete } = requiredEvidence(result.coverage, input.unavailableStages);
    const kind = complete ? 'complete' : 'incomplete-evidence';
    return { kind, records: result.records, coverage: result.coverage, analysisTiming };
  } catch {
    return { kind: 'internal-failure', reason: 'analysis-exception' };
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
  /** M2's call diagnostics, integers and closed literals only, present only after M2 returned an `ok` result. */
  analysisTiming?: AnalysisTiming;
}> &
  (
    | Readonly<{ kind: 'complete' | 'incomplete-evidence'; reason?: never }>
    | Readonly<{ kind: 'internal-failure'; reason: AssessmentFailureReason }>
    /** Why no model verdict exists; every `model-unavailable` result states one. */
    | Readonly<{ kind: 'model-unavailable'; reason: ModelUnavailableReason }>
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
  if (assessed.kind === 'model-unavailable')
    return {
      kind: 'model-unavailable',
      reason: assessed.reason,
      body: null,
      ...(assessed.analysisTiming ? { analysisTiming: assessed.analysisTiming } : {}),
    };
  if (!('coverage' in assessed))
    return { kind: 'internal-failure', reason: assessed.reason, body: null };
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
            kind: 'internal-failure',
            reason: 'render-size',
            body: null,
            gaps: [{ source: 'brief', reason: 'budget' }],
            analysisTiming: assessed.analysisTiming,
          }
        : {
            kind: 'internal-failure',
            reason: 'render-rejected',
            body: null,
            analysisTiming: assessed.analysisTiming,
          };
    return {
      kind: assessed.kind,
      body: rendered.body,
      ...(rendered.summary === undefined ? {} : { summary: rendered.summary }),
      analysisTiming: assessed.analysisTiming,
    };
  } catch {
    return {
      kind: 'internal-failure',
      reason: 'render-exception',
      body: null,
      analysisTiming: assessed.analysisTiming,
    };
  }
}
