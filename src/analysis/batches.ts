import { isDeepStrictEqual } from 'node:util';
import { parseReviewConfig, runsWith, type ConfigResult } from '../config.js';
import { limit } from '../limits.js';
import type { AssessmentState } from '../policy.js';
import { modelFailure, type CallOutcome } from '../review.js';
import { formDecisionUnits, summarizeDecisionCoverage, type UnitInventory } from '../units.js';
import {
  analysisLimits,
  prepareAnalysisRun,
  prepareRunBatch,
  type PreparationResult,
  type ValidatedAssessment,
} from './contract.js';
import { analyzeMistralBatch, type MistralOptions, type MistralResult } from './mistral.js';
import { snapshotData } from './projection.js';

export type BatchInput = Readonly<{
  inventory: UnitInventory;
  config: ConfigResult;
  evaluatedAt: number;
}>;
export type UnitRecord = Readonly<{
  unitId: string;
  state: AssessmentState;
  attempted: boolean;
  category: string | null;
  batchId: string | null;
  assessment: ValidatedAssessment | null;
}>;
type Dependencies = Readonly<{
  now: () => number;
  analyze: typeof analyzeMistralBatch;
}>;

/** Analyze an immutable inventory; deadlineMs is in the monotonic clock domain. */
export async function analyzeDecisionUnits(
  input: BatchInput,
  options: MistralOptions,
  dependencies: Partial<Dependencies> = {},
) {
  const now = dependencies.now ?? (() => performance.now());
  const analyze = dependencies.analyze ?? analyzeMistralBatch;
  const start = now();
  if (
    typeof options !== 'object' ||
    options === null ||
    !Number.isFinite(start) ||
    !Number.isFinite(options.deadlineMs) ||
    (options.signal !== undefined && !(options.signal instanceof AbortSignal))
  )
    return { ok: false as const, category: 'configuration' as const };
  const selectedOptions = {
    apiKey: options.apiKey,
    deadlineMs: options.deadlineMs,
    signal: options.signal,
  };
  let snapshot: BatchInput;
  try {
    snapshot = snapshotData(input) as BatchInput;
    if (
      !Number.isSafeInteger(snapshot.evaluatedAt) ||
      !isDeepStrictEqual(formDecisionUnits(snapshot.inventory.packet), snapshot.inventory)
    )
      return { ok: false as const, category: 'input' as const };
  } catch {
    return { ok: false as const, category: 'input' as const };
  }
  const parsedConfig = snapshot.config.ok
    ? parseReviewConfig(JSON.stringify(snapshot.config.config))
    : snapshot.config;
  // The reparse uses the run's register definitions, and the run must evaluate the register built
  // from this config's settings, so analysis never runs past an adopter setting (L12, #384).
  if (parsedConfig.ok && !runsWith(parsedConfig.config))
    return { ok: false as const, category: 'configuration' as const };
  const model =
    parsedConfig.ok &&
    snapshot.config.ok &&
    isDeepStrictEqual(parsedConfig.config, snapshot.config.config)
      ? (parsedConfig.config.analysis?.model ?? null)
      : null;
  const unitIds = snapshot.inventory.units.map((unit) => unit.id);
  // Analysis gets the job time that remains: the caller's deadline, which already leaves the final
  // freshness allowance, less the publication reserve. No cap from its own start shortens it, so
  // time evidence left unspent goes to analysis; limit:analysis.maxAnalysisMs is the least it gets.
  const deadlineMs = selectedOptions.deadlineMs - limit('analysis.publicationReserveMs');
  const schedule = await scheduleBatches(
    snapshot,
    { ...selectedOptions, deadlineMs },
    analyze,
    now,
    unitIds,
  );
  const { records } = schedule;
  const order = new Map(unitIds.map((id, index) => [id, index]));
  records.sort((a, b) => order.get(a.unitId)! - order.get(b.unitId)!);
  const stateCounts = { assessed: 0, unavailable: 0, rejected: 0, unattempted: 0 };
  for (const record of records) stateCounts[record.state.state]++;
  const states = Object.fromEntries(records.map((record) => [record.unitId, record.state]));
  const coverage = summarizeDecisionCoverage(
    snapshot.inventory,
    snapshot.config,
    snapshot.evaluatedAt,
    states,
  );
  if (!coverage.ok) return { ok: false as const, category: 'configuration' as const };
  return {
    ok: true as const,
    records,
    coverage,
    diagnostics: {
      provider: 'mistral' as const,
      model,
      headSha: snapshot.inventory.packet.binding.headSha,
      unitCount: unitIds.length,
      memberCount: snapshot.inventory.packet.changes.length,
      callsDispatched: schedule.dispatched,
      truncationSplits: schedule.splits,
      maxSplitDepth: schedule.maxSplitDepth,
      callDurationsMs: schedule.durations,
      callOutcomes: schedule.outcomes,
      retryCalls: schedule.retries,
      stateCounts,
      failureCategories: [
        ...new Set(records.flatMap((record) => (record.category ? [record.category] : []))),
      ].sort(),
    },
    analysisUnavailable: records.length > 0 && stateCounts.assessed === 0,
  };
}

type BatchOutcome = MistralResult | 'cancelled' | 'deadline' | 'transport';
type TimedOutcome = Readonly<{ outcome: BatchOutcome; durationMs: number }>;
/** A queued batch and the truncation splits above it; first-level batches are depth 0. */
type QueueEntry = Readonly<{ ids: string[]; depth: number }>;
type WaveEntry = QueueEntry & Readonly<{ batchId: string; pending: Promise<TimedOutcome> }>;
/** The categories of a complete reply with wrong content, the only failures worth asking again. */
const RETRYABLE: readonly string[] = ['json', 'schema', 'reference', 'policy'];
type ScheduleState = {
  queue: QueueEntry[];
  records: UnitRecord[];
  calls: number;
  dispatched: number;
  splits: number;
  maxSplitDepth: number;
  durations: number[];
  outcomes: CallOutcome[];
  rejected: string[][];
  retries: number;
  run?: ReturnType<typeof prepareAnalysisRun>;
};

async function scheduleBatches(
  snapshot: BatchInput,
  options: MistralOptions,
  analyze: typeof analyzeMistralBatch,
  now: () => number,
  unitIds: string[],
) {
  const state: ScheduleState = {
    queue: [],
    records: [],
    calls: 0,
    dispatched: 0,
    splits: 0,
    maxSplitDepth: 0,
    durations: [],
    outcomes: [],
    rejected: [],
    retries: 0,
  };
  for (let index = 0; index < unitIds.length; index += analysisLimits().maxUnits)
    state.queue.push({ ids: unitIds.slice(index, index + analysisLimits().maxUnits), depth: 0 });
  while (state.queue.length) {
    const { wave, preparationFailure } = prepareWave(state, snapshot, options, analyze, now);
    await collectWave(state, wave);
    if (preparationFailure || !wave.length) {
      finishQueue(state, preparationFailure, options, now);
      if (preparationFailure) return state;
      break;
    }
  }
  await retryRejected(state, snapshot, options, analyze, now);
  return state;
}

/** Whether another call may start now, within the concurrency, call, deadline and cancel limits. */
function mayDispatch(
  state: ScheduleState,
  wave: readonly WaveEntry[],
  options: MistralOptions,
  now: () => number,
) {
  return (
    wave.length < limit('analysis.maxConcurrentCalls') &&
    state.calls < limit('analysis.maxCalls') &&
    now() < options.deadlineMs &&
    !options.signal?.aborted
  );
}

/**
 * Sends each batch whose reply was rejected once more, after all other work, so a retry never takes
 * a call or time from a unit that has had none. Only a validated retry replaces a unit's record;
 * any other ending, or no retry at all, leaves the first rejection.
 */
async function retryRejected(
  state: ScheduleState,
  snapshot: BatchInput,
  options: MistralOptions,
  analyze: typeof analyzeMistralBatch,
  now: () => number,
) {
  const position = new Map(snapshot.inventory.units.map((unit, index) => [unit.id, index]));
  const waiting = state.rejected.sort((a, b) => position.get(a[0])! - position.get(b[0])!);
  while (waiting.length) {
    const wave: WaveEntry[] = [];
    while (waiting.length && mayDispatch(state, wave, options, now)) {
      const ids = waiting.shift()!;
      const prepared = prepareBatch(state, snapshot, ids);
      // These units were prepared before, so only time spent preparing can stop the call here.
      if (prepared.kind !== 'prepared' || !mayDispatch(state, wave, options, now)) break;
      state.calls++;
      const { batchId } = prepared.batch;
      const pending = timedCall(prepared.batch, options, analyze, now);
      wave.push({ ids, depth: 0, batchId, pending });
    }
    if (!wave.length) return;
    const timed = await Promise.all(wave.map((item) => item.pending));
    wave.forEach(({ ids, batchId }, index) => {
      const records = settle(ids, batchId, timed[index].outcome);
      recordCall(state, records[0], timed[index].durationMs);
      if (records[0].attempted) state.retries++;
      if (records[0].category !== null) return;
      const assessed = new Set(ids);
      state.records = [...state.records.filter(({ unitId }) => !assessed.has(unitId)), ...records];
    });
  }
}

function prepareWave(
  state: ScheduleState,
  snapshot: BatchInput,
  options: MistralOptions,
  analyze: typeof analyzeMistralBatch,
  now: () => number,
) {
  const wave: WaveEntry[] = [];
  while (state.queue.length && mayDispatch(state, wave, options, now)) {
    const entry = state.queue.shift()!;
    const { ids, depth } = entry;
    const prepared = prepareBatch(state, snapshot, ids);
    if (prepared.kind !== 'prepared') {
      if (prepared.category === 'budget' && ids.length > 1 && !prepared.runWide) {
        state.queue.unshift(...splitAt(ids, depth));
      } else {
        state.records.push(...unresolved(ids, 'unavailable', false, prepared.category, null));
        if (prepared.category !== 'budget') return { wave, preparationFailure: prepared.category };
      }
      continue;
    }
    if (now() >= options.deadlineMs || options.signal?.aborted) {
      state.queue.unshift(entry);
      break;
    }
    state.calls++;
    wave.push({
      ids,
      depth,
      batchId: prepared.batch.batchId,
      pending: timedCall(prepared.batch, options, analyze, now),
    });
  }
  return { wave, preparationFailure: undefined };
}

// Run-wide checks happen on first use, so expired or empty work never reports a preparation failure.
function prepareBatch(
  state: ScheduleState,
  snapshot: BatchInput,
  ids: string[],
): PreparationResult & { runWide?: true } {
  const { inventory, config, evaluatedAt } = snapshot;
  state.run ??= prepareAnalysisRun({ inventory, config, evaluatedAt, limits: analysisLimits() });
  return state.run.kind === 'ready'
    ? prepareRunBatch(state.run.run, ids)
    : { ...state.run, runWide: true };
}

async function collectWave(state: ScheduleState, wave: WaveEntry[]) {
  const timed = await Promise.all(wave.map((item) => item.pending));
  const children: QueueEntry[] = [];
  for (let index = 0; index < wave.length; index++) {
    const { ids, depth, batchId } = wave[index];
    const { outcome: result, durationMs } = timed[index];
    const records = settle(ids, batchId, result);
    recordCall(state, records[0], durationMs);
    if (isSplittable(result, ids, batchId)) {
      state.splits++;
      state.maxSplitDepth = Math.max(state.maxSplitDepth, depth + 1);
      children.push(...splitAt(ids, depth + 1));
      continue;
    }
    state.records.push(...records);
    if (isRetryable(result, ids, batchId)) state.rejected.push(ids);
  }
  state.queue.unshift(...children);
}

/** The records a call's result gives its units, which all share one category and attempted flag. */
function settle(ids: readonly string[], batchId: string, result: BatchOutcome): UnitRecord[] {
  return typeof result === 'string'
    ? unresolved(ids, 'unavailable', true, result, batchId)
    : mapResult(ids, batchId, result);
}

/**
 * Counts a dispatched call. Durations and outcomes follow wave order, never completion order, and
 * leave out a call that sent no request.
 */
function recordCall(state: ScheduleState, { attempted, category }: UnitRecord, durationMs: number) {
  if (!attempted) return;
  state.dispatched++;
  state.durations.push(durationMs);
  state.outcomes.push(category === null ? 'validated' : modelFailure(category));
}

function isBound(result: MistralResult, ids: readonly string[], batchId: string) {
  return (
    'batchId' in result &&
    result.batchId === batchId &&
    'unitIds' in result &&
    isDeepStrictEqual(result.unitIds, ids)
  );
}

function isRetryable(result: BatchOutcome, ids: string[], batchId: string) {
  return (
    typeof result !== 'string' &&
    result.kind === 'failed' &&
    result.attempted &&
    RETRYABLE.includes(result.category) &&
    isBound(result, ids, batchId)
  );
}

function isSplittable(result: BatchOutcome, ids: string[], batchId: string) {
  return (
    typeof result !== 'string' &&
    result.kind === 'truncated' &&
    result.category === 'length' &&
    ids.length > 1 &&
    isBound(result, ids, batchId)
  );
}

function splitUnits(ids: string[]): [string[], string[]] {
  const midpoint = Math.floor(ids.length / 2);
  return [ids.slice(0, midpoint), ids.slice(midpoint)];
}

/** Splits a batch at the children's depth: a re-pack keeps its depth, a truncation adds one. */
function splitAt(ids: string[], depth: number): QueueEntry[] {
  return splitUnits(ids).map((child) => ({ ids: child, depth }));
}

function finishQueue(
  state: ScheduleState,
  preparationFailure: string | undefined,
  options: MistralOptions,
  now: () => number,
) {
  const category =
    preparationFailure ??
    (options.signal?.aborted
      ? 'cancelled'
      : now() >= options.deadlineMs
        ? 'deadline'
        : 'call_budget');
  const status = preparationFailure ? 'unavailable' : 'unattempted';
  for (const { ids } of state.queue)
    state.records.push(...unresolved(ids, status, false, category, null));
}

function unresolved(
  unitIds: readonly string[],
  state: 'unavailable' | 'unattempted' | 'rejected',
  attempted: boolean,
  category: string,
  batchId: string | null,
): UnitRecord[] {
  return unitIds.map((unitId) => ({
    unitId,
    state: {
      state,
      reason: 'Analysis did not produce a validated assessment.',
      nextAction: 'Re-run dependency analysis.',
      coverageLimits: ['Model assessment unavailable.'],
    },
    attempted,
    category,
    batchId,
    assessment: null,
  }));
}

function mapResult(ids: readonly string[], batchId: string, result: MistralResult): UnitRecord[] {
  const attempted = result.kind === 'validated' || result.attempted;
  if (!isBound(result, ids, batchId))
    return unresolved(ids, 'rejected', attempted, 'reference', batchId);
  if (
    result.kind === 'validated' &&
    result.assessments.length === ids.length &&
    result.assessments.every((assessment, index) => assessment.unitId === ids[index])
  )
    return result.assessments.map((assessment) => ({
      unitId: assessment.unitId,
      state: { state: 'assessed', verdict: assessment.verdict },
      attempted: true,
      category: null,
      batchId,
      assessment,
    }));
  const category = result.kind === 'validated' ? 'reference' : result.category;
  const state =
    attempted && ['envelope', 'json', 'schema', 'reference', 'policy'].includes(category)
      ? 'rejected'
      : !attempted && ['cancelled', 'deadline'].includes(category)
        ? 'unattempted'
        : 'unavailable';
  return unresolved(ids, state, attempted, category, batchId);
}

/** Times one call on the injected monotonic clock, from just before M1 is invoked to settlement. */
async function timedCall(
  batch: Parameters<typeof analyzeMistralBatch>[0],
  options: MistralOptions,
  analyze: typeof analyzeMistralBatch,
  now: () => number,
): Promise<TimedOutcome> {
  const startedAt = now();
  const outcome = await boundedCall(batch, options, analyze, now);
  // Only an injected clock can turn non-finite mid-run; the field stays a non-negative integer.
  const elapsed = Math.trunc(now() - startedAt);
  return { outcome, durationMs: Number.isFinite(elapsed) ? Math.max(0, elapsed) : 0 };
}

async function boundedCall(
  batch: Parameters<typeof analyzeMistralBatch>[0],
  options: MistralOptions,
  analyze: typeof analyzeMistralBatch,
  now: () => number,
): Promise<BatchOutcome> {
  const controller = new AbortController();
  let stop: (reason: 'cancelled' | 'deadline') => void = () => {};
  const stopped = new Promise<'cancelled' | 'deadline'>((resolve) => {
    stop = (reason) => {
      resolve(reason);
      controller.abort();
    };
  });
  const cancel = () => stop('cancelled');
  options.signal?.addEventListener('abort', cancel, { once: true });
  const timer = setTimeout(() => stop('deadline'), Math.max(0, options.deadlineMs - now()));
  try {
    if (options.signal?.aborted) return 'cancelled';
    let pending: Promise<MistralResult | 'transport'>;
    try {
      pending = Promise.resolve(analyze(batch, { ...options, signal: controller.signal })).catch(
        () => 'transport' as const,
      );
    } catch {
      return 'transport';
    }
    const result = await Promise.race([pending, stopped]);
    // A late result is ignored unless it reports that no request was sent.
    if (
      typeof result !== 'string' &&
      (result.kind === 'validated' || result.attempted) &&
      now() >= options.deadlineMs
    )
      return 'deadline';
    return result;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', cancel);
    controller.abort();
  }
}
