import type {
  ReviewBinding,
  ReviewIdentity as EventReviewIdentity,
  VerificationError,
} from './event.js';
import type { ExecutionState, PublicationObsoleteCause, StatusResult } from './status.js';
import type { MistralCategory } from './analysis/mistral.js';
import { EVIDENCE_REASONS, type EvidenceReason } from './schema.js';

export type ReviewIdentity = EventReviewIdentity;
/** Trusted internal labels for the only redacted diagnostic detail a rehearsal may expose. */
export const INTERNAL_FAILURE_STAGES = [
  'snapshot',
  'packet',
  'research',
  'assessment',
  'handoff',
  'freshness',
  'unclassified',
] as const;
export type InternalFailureStage = (typeof INTERNAL_FAILURE_STAGES)[number];
export function internalFailureStage(value: unknown): InternalFailureStage {
  return INTERNAL_FAILURE_STAGES.includes(value as InternalFailureStage)
    ? (value as InternalFailureStage)
    : 'unclassified';
}
/**
 * Which check failed and why, for a `freshness` internal failure only. Both are fixed literals
 * chosen from trusted state; none is derived from an error, response, or other external text.
 */
export type FreshnessDetail = Readonly<{
  field: 'ownership' | 'run' | 'pullRequest' | 'comparison' | 'binding';
  reason: EvidenceReason | 'mismatch' | 'input';
}>;
const FRESHNESS_FIELDS: readonly string[] = ['run', 'pullRequest', 'comparison'];
/** Maps T1's fixed freshness error, with the reason its read adapter gave, to the detail. */
export function freshnessDetail(error: VerificationError): FreshnessDetail {
  const field = FRESHNESS_FIELDS.includes(error.field)
    ? (error.field as 'run' | 'pullRequest' | 'comparison')
    : 'binding';
  if (error.category === 'mismatch' || error.category === 'input')
    return { field, reason: error.category };
  const reason =
    error.category === 'read' && error.reason && EVIDENCE_REASONS.includes(error.reason)
      ? error.reason
      : 'unknown';
  return { field, reason };
}
/**
 * Every category analysis can report for a unit that no model assessment covered: M1's, plus
 * `call_budget`, the one M2 adds. A fixed literal; it is never built from provider output.
 */
export const MODEL_FAILURE_CATEGORIES = [
  'input',
  'configuration',
  'projection',
  'budget',
  'reference',
  'policy',
  'schema',
  'call_budget',
  'cancelled',
  'deadline',
  'transport',
  'http-auth',
  'http-rate-limit',
  'http-server',
  'http-other',
  'media-type',
  'response-size',
  'encoding',
  'envelope',
  'json',
  'length',
] as const satisfies readonly (MistralCategory | 'call_budget')[];
type ModelFailure = (typeof MODEL_FAILURE_CATEGORIES)[number] | 'unknown';
/** Narrows an analysis record's `string` category to the closed list; anything else is `unknown`. */
export function modelFailure(category: unknown): ModelFailure {
  return MODEL_FAILURE_CATEGORIES.includes(category as never)
    ? (category as ModelFailure)
    : 'unknown';
}
/** How one dispatched model call ended: an accepted reply, or the category it failed with. */
export type CallOutcome = 'validated' | ModelFailure;
/** Why a review ended `model-unavailable`: no usable key, one analysis category, or `unknown`. */
export type ModelUnavailableReason = 'no-key' | ModelFailure;
export const modelUnavailableReason: (category: unknown) => ModelUnavailableReason = modelFailure;

/** Trusted labels for the assessment paths a no-write rehearsal may distinguish. */
export const ASSESSMENT_FAILURE_REASONS = [
  'config',
  'analysis-input',
  'analysis-configuration',
  'analysis-exception',
  'render-size',
  'render-rejected',
  'render-exception',
  'assessment-exception',
] as const;
export type AssessmentFailureReason = (typeof ASSESSMENT_FAILURE_REASONS)[number];
/** Narrows an internal assessment label to the closed rehearsal vocabulary. */
export function assessmentFailureReason(value: unknown): AssessmentFailureReason | undefined {
  return ASSESSMENT_FAILURE_REASONS.includes(value as AssessmentFailureReason)
    ? (value as AssessmentFailureReason)
    : undefined;
}

/** The integers and closed literals M2 returns after it completes its scheduling work. */
export type AnalysisTiming = Readonly<{
  callsDispatched: number;
  callDurationsMs: readonly number[];
  callOutcomes: readonly CallOutcome[];
  /** How many of the calls were retries of a rejected reply; they are always the last ones. */
  retryCalls: number;
  maxSplitDepth: number;
}>;
export type ReviewOutcomeKind =
  | 'skipped'
  | 'stale'
  | 'invalid-config'
  | 'incomplete-evidence'
  | 'model-unavailable'
  | 'complete'
  | 'internal-failure';
export type ReviewOutcome = Readonly<{
  kind: ReviewOutcomeKind;
  status: 'none' | 'failure' | 'success';
  comment: 'none' | 'eligible';
}>;
export type OwnedClaim = Readonly<{
  kind: 'owned';
  identity: ReviewIdentity;
  owner: string;
  generation: number;
}>;
/** This reviewer run and attempt: the claim's owner and its status's target URL (G1 requirement 6). */
export type ReviewerRun = Readonly<{ runId: number; runAttempt: number }>;
export type ClaimResult =
  | OwnedClaim
  | Readonly<{ kind: 'duplicate'; identity: ReviewIdentity }>
  /** T2 found the binding obsolete or the claim lost, before the pending write or after it landed. */
  | Readonly<{
      kind: 'obsolete';
      identity: ReviewIdentity;
      cause: PublicationObsoleteCause;
      publication: 'not-attempted' | 'confirmed';
    }>
  /** T2's gate, write, or post-write error on the pending write; the job fails. */
  | Readonly<{
      kind: 'status-error';
      identity: ReviewIdentity;
      error: Extract<StatusResult, { kind: 'error' }>;
    }>;
/** G1 requirement 6's remote ownership read; every case it cannot decide is an error. */
export type ConfirmResult =
  | Readonly<{ kind: 'owned'; identity: ReviewIdentity; state: ExecutionState }>
  | Readonly<{ kind: 'lost' | 'error'; identity: ReviewIdentity }>;
export type ClaimState =
  | OwnedClaim
  | Readonly<{
      kind: 'lost' | 'completed';
      identity: ReviewIdentity;
      generation: number;
    }>;
export type ReplayState = Readonly<{
  identity: ReviewIdentity;
  state: 'unseen' | 'claimed' | 'completed';
}>;
export type ClaimStore = Readonly<{
  /**
   * Reports whether this exact attempt was already seen, without claiming it. The source attempt's
   * start is the cutoff of G1 requirement 4's status scan, which the store keeps for `confirm`.
   */
  replay: (identity: ReviewIdentity, sourceAttemptStartedAtMs: number) => Promise<ReplayState>;
  /**
   * Claims the binding's identity. The production store makes it T2's pending write; a missing
   * reviewer run is T2's input error, so nothing is written.
   */
  claim: (binding: ReviewBinding, reviewer: ReviewerRun | undefined) => Promise<ClaimResult>;
  /** In-process: no request. `owned` until this process completes or abandons the claim. */
  read: (claim: OwnedClaim) => Promise<ClaimState>;
  /** The remote ownership read of T2's and T3's check points after the pending write. */
  confirm: (claim: OwnedClaim) => Promise<ConfirmResult>;
  abandon: (claim: OwnedClaim) => Promise<void>;
  complete: (claim: OwnedClaim) => Promise<void>;
}>;

const outcomeEligibility: Readonly<Record<ReviewOutcomeKind, ReviewOutcome>> = Object.freeze({
  skipped: { kind: 'skipped', status: 'none', comment: 'none' },
  stale: { kind: 'stale', status: 'none', comment: 'none' },
  'invalid-config': { kind: 'invalid-config', status: 'failure', comment: 'none' },
  'incomplete-evidence': { kind: 'incomplete-evidence', status: 'failure', comment: 'eligible' },
  'model-unavailable': { kind: 'model-unavailable', status: 'failure', comment: 'none' },
  complete: { kind: 'complete', status: 'success', comment: 'eligible' },
  'internal-failure': { kind: 'internal-failure', status: 'failure', comment: 'none' },
});

function copyIdentity(identity: ReviewIdentity): ReviewIdentity {
  return Object.freeze([...identity]) as ReviewIdentity;
}

function identityKey(identity: ReviewIdentity): string {
  return JSON.stringify(identity);
}

function ownerKey(identity: ReviewIdentity): string {
  return JSON.stringify([identity[0], identity[1], identity[4]]);
}

type StoredClaim = {
  identity: ReviewIdentity;
  owner: string;
  generation: number;
  state: 'owned' | 'lost' | 'completed';
};

export function reviewOutcome(kind: ReviewOutcomeKind): ReviewOutcome {
  return outcomeEligibility[kind];
}

export function createTestClaimStore(): ClaimStore {
  const records = new Map<string, StoredClaim>();
  const current = new Map<string, string>();
  const generations = new Map<string, number>();
  let nextOwner = 0;

  const read = async (claim: OwnedClaim): Promise<ClaimState> => {
    const record = records.get(identityKey(claim.identity));
    if (!record || record.owner !== claim.owner || record.generation !== claim.generation)
      return { kind: 'lost', identity: copyIdentity(claim.identity), generation: claim.generation };
    if (record.state === 'owned')
      return {
        kind: 'owned',
        identity: copyIdentity(record.identity),
        owner: record.owner,
        generation: record.generation,
      };
    return {
      kind: record.state,
      identity: copyIdentity(record.identity),
      generation: record.generation,
    };
  };

  return Object.freeze({
    // The in-memory store keeps every record, so it needs no scan cutoff.
    replay: async (value, _sourceAttemptStartedAtMs) => {
      const identity = copyIdentity(value);
      const record = records.get(identityKey(identity));
      return {
        identity,
        state: !record ? 'unseen' : record.state === 'completed' ? 'completed' : 'claimed',
      };
    },
    claim: async (binding, _reviewer) => {
      const identity = copyIdentity(binding.identity);
      const key = identityKey(identity);
      if (records.has(key)) return { kind: 'duplicate', identity };
      const group = ownerKey(identity);
      const previous = current.get(group);
      if (previous) {
        const record = records.get(previous);
        if (record?.state === 'owned') record.state = 'lost';
      }
      const generation = (generations.get(group) ?? 0) + 1;
      const owner = 'test-owner-' + ++nextOwner;
      records.set(key, { identity, owner, generation, state: 'owned' });
      current.set(group, key);
      generations.set(group, generation);
      return { kind: 'owned', identity, owner, generation };
    },
    read,
    confirm: async (claim) => {
      const state = await read(claim);
      const identity = copyIdentity(claim.identity);
      if (state.kind === 'lost') return { kind: 'lost', identity };
      return { kind: 'owned', identity, state: state.kind === 'owned' ? 'pending' : 'success' };
    },
    abandon: async (claim) => {
      const record = records.get(identityKey(claim.identity));
      if (record?.owner === claim.owner && record.generation === claim.generation)
        record.state = 'lost';
    },
    complete: async (claim) => {
      const record = records.get(identityKey(claim.identity));
      if (record?.owner === claim.owner && record.generation === claim.generation)
        record.state = 'completed';
    },
  });
}
