import { HTTP_STATUS } from './format.js';
import {
  dispatchFailure,
  positiveId,
  record,
  rejectedStatus,
  reverifyReviewBinding,
  sameIdentity,
  type FreshnessReads,
  type ObsoleteCause,
  type RepositoryIdentity,
  type ReviewBinding,
  type ReviewIdentity,
  type VerificationError,
} from './event.js';

export type ExecutionState = 'pending' | 'success' | 'failure';
/** Why publication stopped: T1's cause, or `lost` for a claim confirmed lost (G1 requirement 14). */
export type PublicationObsoleteCause = ObsoleteCause | 'lost';
export type StatusRequest = Readonly<{
  repository: RepositoryIdentity;
  sha: string;
  state: ExecutionState;
  context: 'dependabot-review';
  target_url: string;
  description: string;
}>;
export type StatusReceipt = Readonly<{
  headSha: string;
  state: ExecutionState;
  context: 'dependabot-review';
  statusId: number;
}>;
type Confirmed = { publication: 'confirmed'; receipt: StatusReceipt };
type Unwritten = { publication: 'not-attempted' };
type ErrorField =
  | VerificationError['field']
  | 'input'
  | 'reviewer'
  | 'outcome'
  | 'ownership'
  | 'status';
type GateError = {
  kind: 'error';
  category: 'input' | 'verification' | 'ownership';
  field: ErrorField;
};
export type StatusResult =
  | ({ kind: 'published' } & Confirmed)
  | ({ kind: 'obsolete'; cause: PublicationObsoleteCause } & (Confirmed | Unwritten))
  | (GateError & Unwritten)
  | {
      kind: 'error';
      category: 'write';
      field: 'status';
      publication: 'unknown';
      diagnostic: 'rejection' | 'transport' | 'timeout' | 'acknowledgement';
    }
  | ({ kind: 'error'; category: 'post-write'; field: ErrorField } & Confirmed);
type WriteFailure = Extract<StatusResult, { category: 'write' }>;
export type StatusDependencies = {
  reads: FreshnessReads;
  readOwnership: (identity: ReviewIdentity) => Promise<unknown>;
  createStatus: (request: StatusRequest) => Promise<unknown>;
};
type Input = {
  binding: unknown;
  reviewer: { runId: number; runAttempt: number };
  identity: unknown;
  stale: boolean;
  state: ExecutionState;
};
type Gate =
  | { kind: 'fresh'; binding: ReviewBinding }
  | { kind: 'obsolete'; cause: PublicationObsoleteCause }
  | GateError;

const BASE_TEXT: Readonly<Record<ExecutionState, string>> = Object.freeze({
  pending: 'Review in progress',
  success: 'Review completed',
  failure: 'Review unavailable or incomplete',
});
const STALE_SUFFIX = '. Previous comment is stale';
const CLAIM_DESCRIPTION =
  /^(Review in progress|Review completed|Review unavailable or incomplete)((?:\. Previous comment is stale)?) \(CI run ([1-9]\d*), attempt ([1-9]\d*)\)$/u;

/**
 * T2's exact description: the state's base text, the stale-comment suffix when the previous comment
 * is stale and the state is not `success`, then G1 requirement 2's claim suffix naming the source
 * CI run and attempt from the T1 binding. Nothing else is interpolated.
 */
export function claimDescription(
  state: ExecutionState,
  stale: boolean,
  runId: number,
  runAttempt: number,
): string {
  return (
    BASE_TEXT[state] +
    (stale && state !== 'success' ? STALE_SUFFIX : '') +
    ` (CI run ${runId}, attempt ${runAttempt})`
  );
}

/** The state, staleness, and source run and attempt of a description T2 writes; null otherwise. */
export function parseClaimDescription(value: unknown): Readonly<{
  state: ExecutionState;
  stale: boolean;
  runId: number;
  runAttempt: number;
}> | null {
  if (typeof value !== 'string') return null;
  const match = CLAIM_DESCRIPTION.exec(value);
  if (!match) return null;
  const state = (Object.keys(BASE_TEXT) as ExecutionState[]).find(
    (key) => BASE_TEXT[key] === match[1],
  )!;
  const stale = match[2] !== '';
  const runId = Number(match[3]),
    runAttempt = Number(match[4]);
  if (!positiveId(runId) || !positiveId(runAttempt)) return null;
  // Only what claimDescription writes parses: no stale suffix on success.
  if (claimDescription(state, stale, runId, runAttempt) !== value) return null;

  return Object.freeze({ state, stale, runId, runAttempt });
}

function parseInput(value: unknown): Input | null {
  if (!record(value)) return null;
  const snapshot = structuredClone({
    binding: value.binding,
    reviewer: value.reviewer,
    outcome: value.outcome,
    previousCommentIsStale: value.previousCommentIsStale,
  });
  const { reviewer, outcome } = snapshot;
  if (
    !record(reviewer) ||
    !positiveId(reviewer.runId) ||
    !positiveId(reviewer.runAttempt) ||
    !record(outcome) ||
    (outcome.kind !== 'running' && outcome.kind !== 'complete' && outcome.kind !== 'incomplete') ||
    (outcome.kind === 'complete' && outcome.commentRecorded !== true) ||
    (snapshot.previousCommentIsStale !== undefined &&
      typeof snapshot.previousCommentIsStale !== 'boolean')
  )
    return null;
  return {
    binding: snapshot.binding,
    reviewer: { runId: reviewer.runId, runAttempt: reviewer.runAttempt },
    identity: outcome.identity,
    stale: snapshot.previousCommentIsStale === true,
    state:
      outcome.kind === 'complete'
        ? 'success'
        : outcome.kind === 'incomplete'
          ? 'failure'
          : 'pending',
  };
}

async function checkGate(value: unknown, deps: StatusDependencies): Promise<Gate> {
  const freshness = await reverifyReviewBinding(value, deps.reads);
  if (freshness.kind === 'obsolete') return { kind: 'obsolete', cause: freshness.cause };
  if (freshness.kind === 'error')
    return {
      kind: 'error',
      category: freshness.field === 'binding' ? 'input' : 'verification',
      field: freshness.field,
    };
  // T1 validated this private snapshot; its normalization must not authorize a replacement head.
  const binding = value as ReviewBinding;
  const identity = Object.freeze([...binding.identity]) as ReviewIdentity;
  try {
    const ownership = await deps.readOwnership(identity);
    if (record(ownership) && sameIdentity(ownership.identity, identity)) {
      if (ownership.state === 'owned') return { kind: 'fresh', binding };
      if (ownership.state === 'lost') return { kind: 'obsolete', cause: 'lost' };
    }
  } catch {
    /* Raw claim failures never enter diagnostics. */
  }
  return { kind: 'error', category: 'ownership', field: 'ownership' };
}

/** T2's target URL: this reviewer run's attempt, which G1's `confirm` matches its own record by. */
export function reviewerTargetUrl(
  repository: Readonly<{ owner: string; name: string }>,
  runId: number,
  runAttempt: number,
): string {
  return `https://github.com/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.name)}/actions/runs/${runId}/attempts/${runAttempt}`;
}

function requestFor(input: Input, binding: ReviewBinding): StatusRequest {
  const repository = Object.freeze({
    id: binding.repository.id,
    owner: binding.repository.owner,
    name: binding.repository.name,
  });
  return Object.freeze({
    repository,
    // T1 compares SHAs case-insensitively; dispatch and attribute the canonical form.
    sha: binding.headSha.toLowerCase(),
    state: input.state,
    context: 'dependabot-review',
    target_url: reviewerTargetUrl(repository, input.reviewer.runId, input.reviewer.runAttempt),
    description: claimDescription(input.state, input.stale, binding.runId, binding.runAttempt),
  });
}

/** The receipt for a write GitHub acknowledged as this request, or null. */
export function acknowledged(value: unknown, request: StatusRequest): StatusReceipt | null {
  if (!record(value) || value.status !== HTTP_STATUS.created || !record(value.data)) return null;
  const data = value.data;
  if (
    !positiveId(data.id) ||
    data.state !== request.state ||
    data.context !== request.context ||
    data.target_url !== request.target_url ||
    data.description !== request.description
  )
    return null;
  return Object.freeze({
    headSha: request.sha,
    state: request.state,
    context: request.context,
    statusId: data.id,
  });
}

function writeError(
  diagnostic: 'rejection' | 'transport' | 'timeout' | 'acknowledgement',
): WriteFailure {
  return { kind: 'error', category: 'write', field: 'status', publication: 'unknown', diagnostic };
}

async function writeStatus(
  request: StatusRequest,
  createStatus: StatusDependencies['createStatus'],
): Promise<StatusReceipt | WriteFailure> {
  try {
    const response = await createStatus(request);
    if (record(response) && rejectedStatus(response.status)) return writeError('rejection');
    const receipt = acknowledged(response, request);
    if (!receipt) return writeError('acknowledgement');
    return receipt;
  } catch (error) {
    return writeError(dispatchFailure(error));
  }
}

/** One status attempt; W2 owns job failure, comment ordering, and any guarded recovery. */
export async function publishExecutionStatus(
  value: unknown,
  deps: StatusDependencies,
): Promise<StatusResult> {
  let input: Input | null;
  try {
    input = parseInput(value);
  } catch {
    input = null;
  }
  if (!input)
    return { kind: 'error', category: 'input', field: 'input', publication: 'not-attempted' };
  // Reject inconsistent W2 input before reads so an obsolete or unowned binding cannot mask it.
  if (record(input.binding)) {
    const expected = input.binding.identity;
    if (!Array.isArray(expected) || !sameIdentity(input.identity, expected))
      return { kind: 'error', category: 'input', field: 'outcome', publication: 'not-attempted' };
    if (input.reviewer.runId === input.binding.runId)
      return { kind: 'error', category: 'input', field: 'reviewer', publication: 'not-attempted' };
  }
  const gate = await checkGate(input.binding, deps);
  if (gate.kind !== 'fresh') return { ...gate, publication: 'not-attempted' };
  const request = requestFor(input, gate.binding);
  const receipt = await writeStatus(request, deps.createStatus);
  if ('kind' in receipt) return receipt;
  const after = await checkGate(input.binding, deps);
  if (after.kind === 'error')
    return {
      kind: 'error',
      category: 'post-write',
      field: after.field,
      publication: 'confirmed',
      receipt,
    };
  if (after.kind === 'obsolete')
    return { kind: 'obsolete', cause: after.cause, publication: 'confirmed', receipt };
  return { kind: 'published', publication: 'confirmed', receipt };
}
