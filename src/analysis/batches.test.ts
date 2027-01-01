import { expect, test, vi } from 'vite-plus/test';
import { analysisDocument, analysisScenario } from '../../tests/parity/analysis.js';
import { analyzeMistralBatch, type MistralResult } from './mistral.js';
import { analyzeDecisionUnits } from './batches.js';
import { limit, runLimits, withRunLimits } from '../limits.js';
import { configRegister, parseReviewConfig, type ReviewConfig } from '../config.js';
import { MODEL_FAILURE_CATEGORIES } from '../review.js';
import { atSettings } from '../../tests/support/settings.js';

test('retains assessments from an owned M1 batch in inventory order', async () => {
  const { input } = await analysisScenario();
  const result = await analyzeDecisionUnits(
    input,
    { apiKey: 'test-key', deadlineMs: 700_000 },
    {
      now: () => 0,
      analyze: (batch, options) =>
        analyzeMistralBatch(batch, options, {
          now: () => 0,
          fetch: async () =>
            Response.json({
              choices: [
                {
                  index: 0,
                  finish_reason: 'stop',
                  message: { role: 'assistant', content: JSON.stringify(analysisDocument(batch)) },
                },
              ],
            }),
        }),
    },
  );
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error('fixture failed');
  expect(result.records.map((record) => record.unitId)).toEqual(input.unitIds);
  expect(result.records.every((record) => record.state.state === 'assessed')).toBe(true);
  expect(result.records.every((record) => record.assessment?.unitId === record.unitId)).toBe(true);
  expect(result.coverage.counts.assessedUnits).toBe(input.unitIds.length);
});

test('missing credentials yield unavailable records without discarding policy coverage', async () => {
  const { input } = await analysisScenario();
  const result = await analyzeDecisionUnits(input, { deadlineMs: 700_000 }, { now: () => 0 });
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error('fixture failed');
  expect(
    result.records.every((record) => record.state.state === 'unavailable' && !record.attempted),
  ).toBe(true);
  expect(result.analysisUnavailable).toBe(true);
  expect(result.coverage.counts.unresolvedUnits).toBe(input.unitIds.length);
});

test('malformed provider content is rejected without exposing it', async () => {
  const { input } = await analysisScenario();
  const result = await analyzeDecisionUnits(
    input,
    { apiKey: 'test-key', deadlineMs: 700_000 },
    {
      now: () => 0,
      analyze: (batch, options) =>
        analyzeMistralBatch(batch, options, {
          now: () => 0,
          fetch: async () =>
            Response.json({
              choices: [
                {
                  index: 0,
                  finish_reason: 'stop',
                  message: { role: 'assistant', content: 'SECRET-SENTINEL' },
                },
              ],
            }),
        }),
    },
  );
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error('fixture failed');
  expect(
    result.records.every((record) => record.state.state === 'rejected' && record.attempted),
  ).toBe(true);
  expect(JSON.stringify(result)).not.toContain('SECRET-SENTINEL');
});

test('packs a large inventory into bounded batches without losing units', async () => {
  const { input } = await analysisScenario({ inventory: { children: 12 } });
  const packet = { ...input.inventory.packet, relationships: [] };
  const { formDecisionUnits } = await import('../units.js');
  const inventory = formDecisionUnits(packet);
  expect(inventory.units.length).toBeGreaterThan(8);
  const batches: number[] = [];
  const result = await analyzeDecisionUnits(
    { ...input, inventory },
    { apiKey: 'test-key', deadlineMs: 700_000 },
    {
      now: () => 0,
      analyze: (batch, options) => {
        batches.push(batch.unitIds.length);
        return analyzeMistralBatch(batch, options, {
          now: () => 0,
          fetch: async () =>
            Response.json({
              choices: [
                {
                  index: 0,
                  finish_reason: 'stop',
                  message: { role: 'assistant', content: JSON.stringify(analysisDocument(batch)) },
                },
              ],
            }),
        });
      },
    },
  );
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error('fixture failed');
  expect(batches.every((length) => length <= 8)).toBe(true);
  expect(result.records.map((record) => record.unitId)).toEqual(
    inventory.units.map((unit) => unit.id),
  );
  expect(result.records.every((record) => record.state.state === 'assessed')).toBe(true);
});

test('completion order does not change dispatched batches, concurrency, or final states', async () => {
  const { input } = await analysisScenario({ inventory: { children: 20 } });
  const { formDecisionUnits } = await import('../units.js');
  const inventory = formDecisionUnits({ ...input.inventory.packet, relationships: [] });
  expect(inventory.units.length).toBeGreaterThan(16);
  const run = async (order: 'forward' | 'reverse') => {
    const dispatched: string[] = [];
    const pending: Array<() => void> = [];
    let maxInFlight = 0;
    let done = false;
    const running = analyzeDecisionUnits(
      { ...input, inventory },
      { apiKey: 'test-key', deadlineMs: 700_000 },
      {
        now: () => 0,
        analyze: async (batch, options) => {
          dispatched.push(batch.batchId);
          await new Promise<void>((resolve) => pending.push(resolve));
          return analyzeMistralBatch(batch, options, {
            now: () => 0,
            fetch: async () =>
              Response.json({
                choices: [
                  {
                    index: 0,
                    finish_reason: 'stop',
                    message: {
                      role: 'assistant',
                      content: JSON.stringify(analysisDocument(batch)),
                    },
                  },
                ],
              }),
          });
        },
      },
    ).finally(() => {
      done = true;
    });
    while (!done) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      maxInFlight = Math.max(maxInFlight, pending.length);
      const wave = pending.splice(0);
      (order === 'forward' ? wave : wave.reverse()).forEach((release) => release());
    }
    const result = await running;
    if (!result.ok) throw new Error('fixture failed');
    return { dispatched, maxInFlight, records: result.records };
  };
  const forward = await run('forward');
  const reverse = await run('reverse');
  expect(forward.dispatched.length).toBeGreaterThan(2);
  expect(forward.maxInFlight).toBe(2);
  expect(reverse.maxInFlight).toBe(2);
  expect(reverse.dispatched).toEqual(forward.dispatched);
  expect(reverse.records).toEqual(forward.records);
  expect(forward.records.map((record) => record.unitId)).toEqual(
    inventory.units.map((unit) => unit.id),
  );
  expect(forward.records.every((record) => record.state.state === 'assessed')).toBe(true);
});

test('analysis refuses a config whose settings the run does not evaluate, and runs with one it does', async () => {
  const { input } = await analysisScenario();
  const config = parseReviewConfig(
    JSON.stringify({
      version: 1,
      analysis: { provider: 'mistral', model: 'synthetic-model' },
      limits: { analysis: { maxCalls: 3, maxConcurrentCalls: 1 } },
    }),
  );
  if (!config.ok) throw new Error('expected valid config');
  const analyze = vi.fn(async () => ({ kind: 'unavailable', category: 'http-server' }) as never);
  const options = { apiKey: 'test-key', deadlineMs: 10 ** 9 };
  // Outside the run that config's register belongs to, nothing is dispatched.
  await expect(
    analyzeDecisionUnits({ ...input, config }, options, { now: () => 0, analyze }),
  ).resolves.toMatchObject({ ok: false, category: 'configuration' });
  expect(analyze).not.toHaveBeenCalled();
  const run = { definitions: runLimits().definitions, register: configRegister(config.config) };
  const result = await withRunLimits(run, () =>
    analyzeDecisionUnits({ ...input, config }, options, { now: () => 0, analyze }),
  );
  expect(result.ok).toBe(true);
  expect(analyze.mock.calls.length).toBeGreaterThan(0);
  expect(analyze.mock.calls.length).toBeLessThanOrEqual(3);
});

test('options that are not an object are rejected before dispatch', async () => {
  const { input } = await analysisScenario();
  const analyze = vi.fn();
  const result = await analyzeDecisionUnits(input, undefined as never, { now: () => 0, analyze });
  expect(result).toMatchObject({ ok: false, category: 'configuration' });
  expect(analyze).not.toHaveBeenCalled();
});

test('an unsent request that settles after the deadline stays unattempted by the provider', async () => {
  const { input } = await analysisScenario();
  let time = 0;
  const result = await analyzeDecisionUnits(
    input,
    { deadlineMs: 700_000 },
    {
      now: () => time,
      analyze: async (batch, options) => {
        const outcome = await analyzeMistralBatch(batch, options, {
          now: () => 0,
          fetch: vi.fn(),
        });
        time = 1_000_000;
        return outcome;
      },
    },
  );
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error('fixture failed');
  expect(
    result.records.every(
      (record) =>
        record.state.state === 'unavailable' &&
        !record.attempted &&
        record.category === 'configuration',
    ),
  ).toBe(true);
  expect(result.diagnostics.callsDispatched).toBe(0);
});

test('splits only recognized length truncations down to successful single units', async () => {
  const { input } = await analysisScenario();
  const sizes: number[] = [];
  const result = await analyzeDecisionUnits(
    input,
    { apiKey: 'test-key', deadlineMs: 700_000 },
    {
      now: () => 0,
      analyze: (batch, options) => {
        sizes.push(batch.unitIds.length);
        return analyzeMistralBatch(batch, options, {
          now: () => 0,
          fetch: async () =>
            Response.json({
              choices: [
                {
                  index: 0,
                  finish_reason: batch.unitIds.length > 1 ? 'length' : 'stop',
                  message: { role: 'assistant', content: JSON.stringify(analysisDocument(batch)) },
                },
              ],
            }),
        });
      },
    },
  );
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error('fixture failed');
  expect(sizes[0]).toBeGreaterThan(1);
  expect(sizes.filter((size) => size === 1)).toHaveLength(input.unitIds.length);
  expect(result.records.every((record) => record.state.state === 'assessed')).toBe(true);
});

test('cancellation settles even if transport ignores the signal', async () => {
  const { input } = await analysisScenario();
  const controller = new AbortController();
  const running = analyzeDecisionUnits(
    input,
    { apiKey: 'test-key', deadlineMs: 700_000, signal: controller.signal },
    {
      now: () => 0,
      analyze: () => new Promise(() => {}),
    },
  );
  controller.abort();
  const result = await running;
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error('fixture failed');
  expect(
    result.records.every((record) => record.state.state === 'unavailable' && record.attempted),
  ).toBe(true);
});

test('rejects a mismatched inventory before any request', async () => {
  const { input } = await analysisScenario();
  const analyze = vi.fn();
  const result = await analyzeDecisionUnits(
    { ...input, inventory: { ...input.inventory, units: [] } },
    { apiKey: 'test-key', deadlineMs: 700_000 },
    { now: () => 0, analyze },
  );
  expect(result).toMatchObject({ ok: false, category: 'input' });
  expect(analyze).not.toHaveBeenCalled();
});

test('a thrown transport exception is classified without exposing the error', async () => {
  const { input } = await analysisScenario();
  const result = await analyzeDecisionUnits(
    input,
    { apiKey: 'test-key', deadlineMs: 700_000 },
    {
      now: () => 0,
      analyze: async () => {
        throw new Error('PRIVATE-SENTINEL');
      },
    },
  );
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error('fixture failed');
  expect(result.records.every((record) => record.state.state === 'unavailable')).toBe(true);
  expect(JSON.stringify(result)).not.toContain('PRIVATE-SENTINEL');
});

test('a verified malware hold survives all unavailable model batches', async () => {
  const { input } = await analysisScenario({ mode: 'malware' });
  const result = await analyzeDecisionUnits(input, { deadlineMs: 700_000 }, { now: () => 0 });
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error('fixture failed');
  expect(result.analysisUnavailable).toBe(true);
  expect(result.coverage.outcome).toEqual({ kind: 'advice', verdict: 'do_not_merge' });
  expect(result.coverage.counts.unresolvedUnits).toBe(input.unitIds.length);
});

test('non-finite deadlines are rejected before dispatch', async () => {
  const { input } = await analysisScenario();
  const analyze = vi.fn();
  const result = await analyzeDecisionUnits(
    input,
    { apiKey: 'test-key', deadlineMs: NaN },
    { now: () => 0, analyze },
  );
  expect(result).toMatchObject({ ok: false, category: 'configuration' });
  expect(analyze).not.toHaveBeenCalled();
});

test('request cap leaves split children explicit and retains earlier work', async () => {
  const { input } = await analysisScenario({ inventory: { children: 20 } });
  const { formDecisionUnits } = await import('../units.js');
  const inventory = formDecisionUnits({ ...input.inventory.packet, relationships: [] });
  let calls = 0;
  const result = await analyzeDecisionUnits(
    { ...input, inventory },
    { apiKey: 'test-key', deadlineMs: 700_000 },
    {
      now: () => 0,
      analyze: (batch, options) => {
        calls++;
        return analyzeMistralBatch(batch, options, {
          now: () => 0,
          fetch: async () =>
            Response.json({
              choices: [
                {
                  index: 0,
                  finish_reason: batch.unitIds.length > 1 ? 'length' : 'stop',
                  message: { role: 'assistant', content: JSON.stringify(analysisDocument(batch)) },
                },
              ],
            }),
        });
      },
    },
  );
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error('fixture failed');
  expect(calls).toBe(32);
  expect(result.diagnostics.callsDispatched).toBe(32);
  expect(result.records.some((record) => record.state.state === 'assessed')).toBe(true);
  const unattempted = result.records.filter((record) => record.state.state === 'unattempted');
  expect(unattempted.length).toBeGreaterThan(0);
  expect(
    unattempted.every((record) => !record.attempted && record.category === 'call_budget'),
  ).toBe(true);
  expect(result.diagnostics.failureCategories).toContain('call_budget');
  expect(result.diagnostics.failureCategories).not.toContain('budget');
  expect(result.records.map((record) => record.unitId)).toEqual(
    inventory.units.map((unit) => unit.id),
  );
});

test('expired budget does not dispatch and reports unattempted work', async () => {
  const { input } = await analysisScenario();
  const analyze = vi.fn();
  const result = await analyzeDecisionUnits(
    input,
    // The caller deadline leaves nothing past the publication reserve.
    { apiKey: 'test-key', deadlineMs: limit('analysis.publicationReserveMs') },
    { now: () => 0, analyze },
  );
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error('fixture failed');
  expect(analyze).not.toHaveBeenCalled();
  expect(
    result.records.every(
      (record) => record.state.state === 'unattempted' && record.category === 'deadline',
    ),
  ).toBe(true);
  expect(result.diagnostics.callsDispatched).toBe(0);
});

test('HTTP failure never splits a batch', async () => {
  const { input } = await analysisScenario();
  let calls = 0;
  const result = await analyzeDecisionUnits(
    input,
    { apiKey: 'test-key', deadlineMs: 700_000 },
    {
      now: () => 0,
      analyze: (batch, options) =>
        analyzeMistralBatch(batch, options, {
          now: () => 0,
          fetch: async () => {
            calls++;
            return Response.json({ error: 'model_length' }, { status: 400 });
          },
        }),
    },
  );
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error('fixture failed');
  expect(calls).toBe(1);
  expect(
    result.records.every(
      (record) => record.state.state === 'unavailable' && record.category === 'http-other',
    ),
  ).toBe(true);
  expect(result.diagnostics.truncationSplits).toBe(0);
});

test('preparation budget re-packs locally without spending a model call', async () => {
  const { input } = await analysisScenario();
  const contract = await import('./contract.js');
  const prepare = contract.prepareRunBatch;
  const spy = vi.spyOn(contract, 'prepareRunBatch').mockImplementation((run, value) => {
    const ids = value as string[];
    return ids.length > 1
      ? { kind: 'invalid', category: 'budget', attempted: false }
      : prepare(run, value);
  });
  let calls = 0;
  try {
    const result = await analyzeDecisionUnits(
      input,
      { apiKey: 'test-key', deadlineMs: 700_000 },
      {
        now: () => 0,
        analyze: (batch, options) => {
          calls++;
          return analyzeMistralBatch(batch, options, {
            now: () => 0,
            fetch: async () =>
              Response.json({
                choices: [
                  {
                    index: 0,
                    finish_reason: 'stop',
                    message: {
                      role: 'assistant',
                      content: JSON.stringify(analysisDocument(batch)),
                    },
                  },
                ],
              }),
          });
        },
      },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('fixture failed');
    expect(spy.mock.calls.length).toBeGreaterThan(calls);
    expect(calls).toBe(input.unitIds.length);
    expect(result.records.every((record) => record.state.state === 'assessed')).toBe(true);
  } finally {
    spy.mockRestore();
  }
});

test('a unit too large to prepare alone reports budget without a call', async () => {
  const { input } = await analysisScenario();
  const contract = await import('./contract.js');
  const spy = vi
    .spyOn(contract, 'prepareRunBatch')
    .mockReturnValue({ kind: 'invalid', category: 'budget', attempted: false });
  const analyze = vi.fn();
  try {
    const result = await analyzeDecisionUnits(
      input,
      { apiKey: 'test-key', deadlineMs: 700_000 },
      { now: () => 0, analyze },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('fixture failed');
    expect(analyze).not.toHaveBeenCalled();
    expect(
      result.records.every(
        (record) =>
          record.state.state === 'unavailable' && !record.attempted && record.category === 'budget',
      ),
    ).toBe(true);
    expect(result.diagnostics.failureCategories).toEqual(['budget']);
  } finally {
    spy.mockRestore();
  }
});

/** Runs a real inventory of one large npm group and smaller units, answering every request. */
async function runWithLargeGroup(children: number) {
  const { input } = await analysisScenario({ inventory: { children } });
  const group = input.inventory.units.find((unit) => unit.memberCount > children)!;
  const sent: { unitIds: readonly string[]; bytes: number }[] = [];
  const result = await analyzeDecisionUnits(
    input,
    { apiKey: 'test-key', deadlineMs: 700_000 },
    {
      now: () => 0,
      analyze: (batch, options) =>
        analyzeMistralBatch(batch, options, {
          now: () => 0,
          fetch: async (_url, init) => {
            sent.push({ unitIds: batch.unitIds, bytes: Buffer.byteLength(String(init!.body)) });
            return Response.json({
              choices: [
                {
                  index: 0,
                  finish_reason: 'stop',
                  message: { role: 'assistant', content: JSON.stringify(analysisDocument(batch)) },
                },
              ],
            });
          },
        }),
    },
  );
  if (!result.ok) throw new Error('fixture failed');
  return { input, group, sent, result };
}

test('a large group whose request fits alone is split from its batch and assessed', async () => {
  const { input, sent, result } = await runWithLargeGroup(15);
  expect(result.records.every((record) => record.state.state === 'assessed')).toBe(true);
  // One call would hold every unit, so the second shows the batch was over the request cap.
  expect(input.unitIds.length).toBeLessThanOrEqual(limit('analysis.maxUnits'));
  expect(sent).toHaveLength(2);
  expect(sent.flatMap(({ unitIds }) => unitIds).sort()).toEqual([...input.unitIds].sort());
  for (const { bytes } of sent) expect(bytes).toBeLessThanOrEqual(limit('analysis.requestBytes'));
  expect(result.diagnostics.truncationSplits).toBe(0);
});

test('a group whose own request is over the cap is never sent, and the other units are', async () => {
  const { input, group, sent, result } = await runWithLargeGroup(20);
  const others = input.unitIds.filter((id) => id !== group.id);
  expect(others.length).toBeGreaterThan(0);
  expect(sent.flatMap(({ unitIds }) => unitIds).sort()).toEqual([...others].sort());
  const record = (id: string) => result.records.find(({ unitId }) => unitId === id)!;
  expect(record(group.id)).toMatchObject({
    state: { state: 'unavailable' },
    attempted: false,
    category: 'budget',
  });
  for (const id of others) expect(record(id).state.state).toBe('assessed');
});

test('a stale response cannot attach an assessment to the current batch', async () => {
  const { input } = await analysisScenario();
  const result = await analyzeDecisionUnits(
    input,
    { apiKey: 'test-key', deadlineMs: 700_000 },
    {
      now: () => 0,
      analyze: async (batch, options) => {
        const result = await analyzeMistralBatch(batch, options, {
          now: () => 0,
          fetch: async () =>
            Response.json({
              choices: [
                {
                  index: 0,
                  finish_reason: 'stop',
                  message: { role: 'assistant', content: JSON.stringify(analysisDocument(batch)) },
                },
              ],
            }),
        });
        if (result.kind !== 'validated') throw new Error('fixture failed');
        return { ...result, batchId: 'other-batch' };
      },
    },
  );
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error('fixture failed');
  expect(
    result.records.every(
      (record) => record.state.state === 'rejected' && record.assessment === null,
    ),
  ).toBe(true);
});

test('an unbound result keeps its reported attempted flag', async () => {
  const { input } = await analysisScenario();
  const result = await analyzeDecisionUnits(
    input,
    { apiKey: 'test-key', deadlineMs: 700_000 },
    {
      now: () => 0,
      analyze: async (batch) => {
        const result = await analyzeMistralBatch(batch, { deadlineMs: 700_000 });
        if (result.kind !== 'unavailable' || result.attempted) throw new Error('fixture failed');
        return { ...result, batchId: 'other-batch' };
      },
    },
  );
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error('fixture failed');
  expect(result.diagnostics.callsDispatched).toBe(0);
  expect(
    result.records.every(
      (record) =>
        record.state.state === 'rejected' && !record.attempted && record.category === 'reference',
    ),
  ).toBe(true);
});

test('a proven empty inventory makes no call and is not analysis unavailable', async () => {
  const { input } = await analysisScenario();
  const { formDecisionUnits } = await import('../units.js');
  const packet = { ...input.inventory.packet, changes: [], relationships: [], findings: [] };
  const inventory = formDecisionUnits(packet);
  const analyze = vi.fn();
  const result = await analyzeDecisionUnits(
    { ...input, inventory },
    { deadlineMs: 700_000 },
    { now: () => 0, analyze },
  );
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error('fixture failed');
  expect(analyze).not.toHaveBeenCalled();
  expect(result.records).toEqual([]);
  expect(result.coverage.outcome).toEqual({ kind: 'empty_inventory' });
  expect(result.analysisUnavailable).toBe(false);
});

test.each([
  ['envelope', true, 'rejected'],
  ['json', true, 'rejected'],
  ['schema', true, 'rejected'],
  ['reference', true, 'rejected'],
  ['policy', true, 'rejected'],
  ['transport', true, 'unavailable'],
  ['http-auth', true, 'unavailable'],
  ['http-rate-limit', true, 'unavailable'],
  ['http-server', true, 'unavailable'],
  ['http-other', true, 'unavailable'],
  ['media-type', true, 'unavailable'],
  ['response-size', true, 'unavailable'],
  ['encoding', true, 'unavailable'],
  ['deadline', true, 'unavailable'],
  ['cancelled', true, 'unavailable'],
  ['configuration', false, 'unavailable'],
  ['deadline', false, 'unattempted'],
  ['cancelled', false, 'unattempted'],
] as const)('maps %s attempted=%s to %s', async (category, attempted, expected) => {
  const { input } = await analysisScenario();
  const result = await analyzeDecisionUnits(
    input,
    { apiKey: 'test-key', deadlineMs: 700_000 },
    {
      now: () => 0,
      analyze: async (batch) =>
        ({
          kind: attempted ? 'failed' : 'unavailable',
          category,
          attempted,
          batchId: batch.batchId,
          unitIds: batch.unitIds,
          diagnostics: {
            provider: 'mistral',
            model: 'synthetic-model',
            headSha: input.inventory.packet.binding.headSha,
            unitCount: batch.unitIds.length,
            memberCount: input.inventory.packet.changes.length,
            attempted,
            category,
          },
        }) as import('./mistral.js').MistralResult,
    },
  );
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error('fixture failed');
  expect(
    result.records.every(
      (record) =>
        record.state.state === expected &&
        record.attempted === attempted &&
        record.category === category,
    ),
  ).toBe(true);
});

test('single-unit length failures remain unavailable without another retry', async () => {
  const { input } = await analysisScenario();
  let calls = 0;
  const result = await analyzeDecisionUnits(
    input,
    { apiKey: 'test-key', deadlineMs: 700_000 },
    {
      now: () => 0,
      analyze: (batch, options) =>
        analyzeMistralBatch(batch, options, {
          now: () => 0,
          fetch: async () => {
            calls++;
            return Response.json({
              choices: [
                {
                  index: 0,
                  finish_reason: 'length',
                  message: { role: 'assistant', content: '{}' },
                },
              ],
            });
          },
        }),
    },
  );
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error('fixture failed');
  expect(calls).toBe(2 * input.unitIds.length - 1);
  expect(
    result.records.every(
      (record) => record.state.state === 'unavailable' && record.category === 'length',
    ),
  ).toBe(true);
  expect(result.analysisUnavailable).toBe(true);
});

test('run-wide preparation checks happen once regardless of batch count', async () => {
  const { input } = await analysisScenario({ inventory: { children: 20 } });
  const units = await import('../units.js');
  const inventory = units.formDecisionUnits({ ...input.inventory.packet, relationships: [] });
  const spy = vi.spyOn(units, 'evaluateUnitPolicy');
  const analyze = vi.fn(async () => ({ kind: 'unavailable', category: 'http-server' }) as never);
  try {
    const result = await analyzeDecisionUnits(
      { ...input, inventory },
      { apiKey: 'test-key', deadlineMs: 700_000 },
      { now: () => 0, analyze },
    );
    expect(result.ok).toBe(true);
    expect(analyze.mock.calls.length).toBeGreaterThan(2);
    expect(spy).toHaveBeenCalledTimes(1);
  } finally {
    spy.mockRestore();
  }
});

test('a run-wide budget failure prepares once and leaves every unit unavailable without a call', async () => {
  const { input } = await analysisScenario({ inventory: { children: 20 } });
  const units = await import('../units.js');
  const inventory = units.formDecisionUnits({ ...input.inventory.packet, relationships: [] });
  const contract = await import('./contract.js');
  const run = vi
    .spyOn(contract, 'prepareAnalysisRun')
    .mockReturnValue({ kind: 'invalid', category: 'budget', attempted: false });
  const batch = vi.spyOn(contract, 'prepareRunBatch');
  const analyze = vi.fn();
  try {
    const result = await analyzeDecisionUnits(
      { ...input, inventory },
      { apiKey: 'test-key', deadlineMs: 700_000 },
      { now: () => 0, analyze },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('fixture failed');
    expect(run).toHaveBeenCalledTimes(1);
    expect(batch).not.toHaveBeenCalled();
    expect(analyze).not.toHaveBeenCalled();
    expect(result.records).toHaveLength(inventory.units.length);
    expect(
      result.records.every(
        (record) =>
          record.state.state === 'unavailable' && !record.attempted && record.category === 'budget',
      ),
    ).toBe(true);
  } finally {
    run.mockRestore();
    batch.mockRestore();
  }
});

// Per-call timing diagnostics (#331): durations come from the injected monotonic clock.
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

async function twoBatchInventory() {
  const { input } = await analysisScenario({ inventory: { children: 12 } });
  const { formDecisionUnits } = await import('../units.js');
  const inventory = formDecisionUnits({ ...input.inventory.packet, relationships: [] });
  expect(inventory.units.length).toBeGreaterThan(8);
  expect(inventory.units.length).toBeLessThanOrEqual(16);
  return { ...input, inventory };
}

const validatedReply = (batch: Parameters<typeof analyzeMistralBatch>[0]) =>
  Response.json({
    choices: [
      {
        index: 0,
        finish_reason: 'stop',
        message: { role: 'assistant', content: JSON.stringify(analysisDocument(batch)) },
      },
    ],
  });

test.each([
  ['forward', [0, 1]],
  ['reverse', [1, 0]],
])(
  'reports per-call durations in wave order when calls complete in %s order',
  async (_name, order) => {
    const input = await twoBatchInventory();
    let time = 0.4;
    const gates: Array<() => void> = [];
    const running = analyzeDecisionUnits(
      input,
      { apiKey: 'test-key', deadlineMs: 700_000 },
      {
        now: () => time,
        analyze: async (batch, options) => {
          await new Promise<void>((resolve) => gates.push(resolve));
          return analyzeMistralBatch(batch, options, {
            now: () => 0,
            fetch: async () => validatedReply(batch),
          });
        },
      },
    );
    while (gates.length < 2) await settle();
    // The call released first finishes after 12.9 ms (13.3 - 0.4); the other after 49.6 ms.
    time = 13.3;
    gates[order[0]]();
    await settle();
    time = 50;
    gates[order[1]]();
    const result = await running;
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('fixture failed');
    const byIndex = order[0] === 0 ? [12, 49] : [49, 12];
    expect(result.diagnostics.callDurationsMs).toEqual(byIndex);
    expect(result.diagnostics.callDurationsMs).toHaveLength(result.diagnostics.callsDispatched);
  },
);

type Batch = Parameters<typeof analyzeMistralBatch>[0];
type Analyze = typeof analyzeMistralBatch;
/** A bound result M1 could return for a dispatched call, with the category the caller picks. */
const failed = (batch: Batch, category: string) =>
  ({
    kind: 'failed',
    category,
    attempted: true,
    batchId: batch.batchId,
    unitIds: batch.unitIds,
  }) as unknown as MistralResult;
/** The real M1 on an injected reply. */
const answered = (
  batch: Batch,
  options: Parameters<Analyze>[1],
  response = validatedReply(batch),
) => analyzeMistralBatch(batch, options, { now: () => 0, fetch: async () => response });
const truncatedReply = () =>
  Response.json({
    choices: [{ index: 0, finish_reason: 'length', message: { role: 'assistant', content: '{}' } }],
  });

test.each([['forward'], ['reverse']])(
  'names how each dispatched call ended, in wave order, when calls complete in %s order',
  async (order) => {
    const input = await inventoryOf(56);
    const first = input.inventory.units.map((unit) => unit.id);
    // One reply per first-level batch of 8; the first batch is truncated and its halves succeed.
    const replies: Record<string, Analyze> = {
      [first[0]]: (batch, options) =>
        answered(batch, options, batch.unitIds.length === 8 ? truncatedReply() : undefined),
      [first[8]]: async (batch) => failed(batch, 'http-server'),
      [first[16]]: async (batch) => failed(batch, 'RAW_PROVIDER_TEXT'),
      [first[24]]: async (batch, options) => ({
        ...(await answered(batch, options)),
        batchId: 'other-batch',
      }),
      [first[32]]: async (batch, options) => {
        const result = await answered(batch, options);
        if (result.kind !== 'validated') throw new Error('fixture failed');
        return { ...result, assessments: [...result.assessments].reverse() };
      },
      // No key, so M1 sends nothing: the call has no entry in any per-call field.
      [first[40]]: (batch) => analyzeMistralBatch(batch, { deadlineMs: 700_000 }),
      [first[48]]: async () => {
        throw new Error('transport');
      },
    };
    let waiting: Array<() => void> = [];
    let done = false;
    const running = analyzeDecisionUnits(
      input,
      { apiKey: 'test-key', deadlineMs: 700_000 },
      {
        now: () => 0,
        analyze: async (batch, options) => {
          await new Promise<void>((resolve) => waiting.push(resolve));
          return (replies[batch.unitIds[0]] ?? answered)(batch, options);
        },
      },
    ).finally(() => {
      done = true;
    });
    while (!done) {
      await settle();
      const wave = waiting;
      waiting = [];
      for (const release of order === 'forward' ? wave : wave.reverse()) {
        release();
        await settle();
      }
    }
    const result = await running;
    if (!result.ok) throw new Error('fixture failed');
    expect(result.diagnostics.callOutcomes).toEqual([
      'length',
      'http-server',
      'validated',
      'validated',
      'unknown',
      'reference',
      'reference',
      'transport',
    ]);
    expect(result.diagnostics.callDurationsMs).toHaveLength(8);
    expect(result.diagnostics.callsDispatched).toBe(8);
    expect(JSON.stringify(result.diagnostics.callOutcomes)).not.toContain('RAW_PROVIDER_TEXT');
  },
);

test('has one duration entry per dispatched call, none for a call that sent no request', async () => {
  const input = await twoBatchInventory();
  let time = 0;
  let calls = 0;
  const result = await analyzeDecisionUnits(
    input,
    { apiKey: 'test-key', deadlineMs: 700_000 },
    {
      now: () => time,
      analyze: async (batch, options) => {
        const index = calls++;
        if (index === 0) return analyzeMistralBatch(batch, { deadlineMs: 700_000 });
        await settle();
        time = 40;
        return analyzeMistralBatch(batch, options, {
          now: () => 0,
          fetch: async () => validatedReply(batch),
        });
      },
    },
  );
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error('fixture failed');
  expect(calls).toBe(2);
  expect(result.diagnostics.callsDispatched).toBe(1);
  expect(result.diagnostics.callDurationsMs).toEqual([40]);
});

test('a call ended by cancellation records the elapsed time at the cutoff', async () => {
  const { input } = await analysisScenario();
  const controller = new AbortController();
  let time = 3;
  const running = analyzeDecisionUnits(
    input,
    { apiKey: 'test-key', deadlineMs: 700_000, signal: controller.signal },
    { now: () => time, analyze: () => new Promise(() => {}) },
  );
  time = 10;
  controller.abort();
  const result = await running;
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error('fixture failed');
  expect(result.diagnostics.callDurationsMs.length).toBeGreaterThan(0);
  expect(result.diagnostics.callDurationsMs.every((ms) => ms === 7)).toBe(true);
  expect(result.diagnostics.callDurationsMs).toHaveLength(result.diagnostics.callsDispatched);
});

test('a call ended by the deadline timer records the elapsed time at the cutoff', async () => {
  const { input } = await analysisScenario();
  let time = 0;
  // The effective deadline is the caller deadline less the publication reserve: 5 ms on the
  // injected clock.
  const result = await analyzeDecisionUnits(
    input,
    { apiKey: 'test-key', deadlineMs: limit('analysis.publicationReserveMs') + 5 },
    {
      now: () => time,
      analyze: () => {
        time = 5;
        return new Promise(() => {});
      },
    },
  );
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error('fixture failed');
  expect(result.records.every((record) => record.category === 'deadline')).toBe(true);
  expect(result.diagnostics.callDurationsMs.length).toBeGreaterThan(0);
  expect(result.diagnostics.callDurationsMs.every((ms) => ms === 5)).toBe(true);
  expect(result.diagnostics.callDurationsMs).toHaveLength(result.diagnostics.callsDispatched);
});

test.each([
  [
    'a rejected',
    (advance: () => void) => async () => {
      advance();
      throw new Error('transport');
    },
  ],
  [
    'a synchronously thrown',
    (advance: () => void) => () => {
      advance();
      throw new Error('transport');
    },
  ],
])('%s transport call records the elapsed time at the cutoff', async (_name, failing) => {
  const { input } = await analysisScenario();
  let time = 2;
  const result = await analyzeDecisionUnits(
    input,
    { apiKey: 'test-key', deadlineMs: 700_000 },
    { now: () => time, analyze: failing(() => (time += 9)) },
  );
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error('fixture failed');
  expect(result.records.every((record) => record.category === 'transport')).toBe(true);
  expect(result.diagnostics.callDurationsMs.length).toBeGreaterThan(0);
  expect(result.diagnostics.callDurationsMs.every((ms) => ms === 9)).toBe(true);
  expect(result.diagnostics.callDurationsMs).toHaveLength(result.diagnostics.callsDispatched);
});

test.each([NaN, Infinity])(
  'a clock that turns %s after dispatch still records a non-negative integer',
  async (late) => {
    const { input } = await analysisScenario();
    let time = 0;
    const result = await analyzeDecisionUnits(
      input,
      { apiKey: 'test-key', deadlineMs: 700_000 },
      {
        now: () => time,
        analyze: async (batch, options) => {
          const outcome = await analyzeMistralBatch(batch, options, {
            now: () => 0,
            fetch: async () => validatedReply(batch),
          });
          time = late;
          return outcome;
        },
      },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('fixture failed');
    expect(result.diagnostics.callDurationsMs.length).toBeGreaterThan(0);
    expect(result.diagnostics.callDurationsMs).toEqual(
      result.diagnostics.callDurationsMs.map(() => 0),
    );
  },
);

test('an ignored late result records the time it actually settled', async () => {
  const { input } = await analysisScenario();
  let time = 0;
  const result = await analyzeDecisionUnits(
    input,
    { apiKey: 'test-key', deadlineMs: 700_000 },
    {
      now: () => time,
      analyze: async (batch, options) => {
        const outcome = await analyzeMistralBatch(batch, options, {
          now: () => 0,
          fetch: async () => validatedReply(batch),
        });
        time = 1_000_000;
        return outcome;
      },
    },
  );
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error('fixture failed');
  expect(result.diagnostics.callsDispatched).toBeGreaterThan(0);
  expect(result.diagnostics.callDurationsMs[0]).toBe(1_000_000);
});

test('records no durations when no call is dispatched', async () => {
  const { input } = await analysisScenario();
  const result = await analyzeDecisionUnits(input, { deadlineMs: 700_000 }, { now: () => 0 });
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error('fixture failed');
  expect(result.diagnostics.callDurationsMs).toEqual([]);
});

// Split-depth diagnostics (#332): depth counts truncation splits down one lineage, not totals.
async function inventoryOf(units: number) {
  const { input } = await analysisScenario({ inventory: { children: units - 3 } });
  const { formDecisionUnits } = await import('../units.js');
  const inventory = formDecisionUnits({ ...input.inventory.packet, relationships: [] });
  expect(inventory.units).toHaveLength(units);
  return { ...input, inventory };
}

function runWithTruncation(
  input: Awaited<ReturnType<typeof inventoryOf>>,
  truncates: (unitIds: readonly string[]) => boolean,
) {
  return analyzeDecisionUnits(
    input,
    { apiKey: 'test-key', deadlineMs: 700_000 },
    {
      now: () => 0,
      analyze: (batch, options) =>
        analyzeMistralBatch(batch, options, {
          now: () => 0,
          fetch: async () =>
            Response.json({
              choices: [
                {
                  index: 0,
                  finish_reason: truncates(batch.unitIds) ? 'length' : 'stop',
                  message: { role: 'assistant', content: JSON.stringify(analysisDocument(batch)) },
                },
              ],
            }),
        }),
    },
  );
}

test.each([
  ['a halved half that truncates again', (ids: readonly string[]) => ids.length > 2, 3, 2],
  ['one first-level truncation', (ids: readonly string[]) => ids.length === 8, 1, 1],
  ['no truncation', () => false, 0, 0],
])('reports split depth for %s', async (_name, truncates, splits, depth) => {
  const result = await runWithTruncation(await inventoryOf(8), truncates);
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error('fixture failed');
  expect(result.diagnostics.truncationSplits).toBe(splits);
  expect(result.diagnostics.maxSplitDepth).toBe(depth);
});

test('splitting every batch down to single units makes 2 × units − batches calls', async () => {
  // Two first-level batches (8 and 4 units), each split by truncation down to single units: a
  // batch of s units makes 2s − 1 calls, the structure limit:analysis.maxCallsMax counts.
  const units = limit('analysis.maxUnits') + limit('analysis.maxUnits') / 2;
  const batches = Math.ceil(units / limit('analysis.maxUnits'));
  expect(2 * units - batches).toBeLessThanOrEqual(limit('analysis.maxCalls'));
  const result = await runWithTruncation(await inventoryOf(units), (ids) => ids.length > 1);
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error('fixture failed');
  expect(result.diagnostics.callsDispatched).toBe(2 * units - batches);
  expect(result.records.every((record) => record.state.state === 'assessed')).toBe(true);
  expect(limit('analysis.maxCallsMax')).toBe(
    2 * limit('packet.changes') - Math.ceil(limit('packet.changes') / limit('analysis.maxUnits')),
  );
});

test('independent first-level splits in different waves stay at depth 1', async () => {
  const input = await inventoryOf(24);
  const first = input.inventory.units.map((unit) => unit.id);
  // Batches of 8 start at units 0, 8, and 16: the first and third truncate. Waves hold two
  // calls, so the third batch dispatches only after the first batch's children.
  const truncating = new Set([first[0], first[16]]);
  const result = await runWithTruncation(
    input,
    (ids) => ids.length === 8 && truncating.has(ids[0]),
  );
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error('fixture failed');
  expect(result.diagnostics.truncationSplits).toBe(2);
  expect(result.diagnostics.maxSplitDepth).toBe(1);
});

test('a preparation-budget re-pack does not add split depth', async () => {
  const input = await inventoryOf(8);
  const contract = await import('./contract.js');
  const prepare = contract.prepareRunBatch;
  const spy = vi.spyOn(contract, 'prepareRunBatch').mockImplementation((run, value) => {
    const ids = value as string[];
    return ids.length > 4
      ? { kind: 'invalid', category: 'budget', attempted: false }
      : prepare(run, value);
  });
  try {
    const result = await runWithTruncation(input, (ids) => ids.length === 4);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('fixture failed');
    // The 8-unit batch re-packs into two 4-unit batches at depth 0; both then truncate once.
    expect(result.diagnostics.truncationSplits).toBe(2);
    expect(result.diagnostics.maxSplitDepth).toBe(1);
  } finally {
    spy.mockRestore();
  }
});

test('a preparation-budget re-pack below the first level keeps its parent depth', async () => {
  const input = await inventoryOf(8);
  const contract = await import('./contract.js');
  const prepare = contract.prepareRunBatch;
  const spy = vi.spyOn(contract, 'prepareRunBatch').mockImplementation((run, value) => {
    const ids = value as string[];
    return ids.length === 4
      ? { kind: 'invalid', category: 'budget', attempted: false }
      : prepare(run, value);
  });
  try {
    const result = await runWithTruncation(input, (ids) => ids.length === 8 || ids.length === 2);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('fixture failed');
    // 8 truncates (depth 1); each 4-unit half re-packs into 2-unit batches still at depth 1;
    // each of those four truncates once more, reaching depth 2.
    expect(result.diagnostics.truncationSplits).toBe(5);
    expect(result.diagnostics.maxSplitDepth).toBe(2);
  } finally {
    spy.mockRestore();
  }
});

test('the diagnostics hold only allowlisted fields, and the timing and split-depth fields only integers', async () => {
  const result = await runWithTruncation(await inventoryOf(8), (ids) => ids.length === 8);
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error('fixture failed');
  expect(Object.keys(result.diagnostics)).toEqual([
    'provider',
    'model',
    'headSha',
    'unitCount',
    'memberCount',
    'callsDispatched',
    'truncationSplits',
    'maxSplitDepth',
    'callDurationsMs',
    'callOutcomes',
    'retryCalls',
    'stateCounts',
    'failureCategories',
  ]);
  expect(Number.isInteger(result.diagnostics.maxSplitDepth)).toBe(true);
  expect(result.diagnostics.callDurationsMs.length).toBeGreaterThan(0);
  expect(result.diagnostics.callDurationsMs.every(Number.isInteger)).toBe(true);
});

test('a batch packs exactly the registered unit count and the next unit starts a new batch', async () => {
  const cap = limit('analysis.maxUnits');
  const batchSizes = async (units: number) => {
    const input = await inventoryOf(units);
    const batches: number[] = [];
    const result = await analyzeDecisionUnits(
      input,
      { apiKey: 'test-key', deadlineMs: 700_000 },
      {
        now: () => 0,
        analyze: (batch, options) => {
          batches.push(batch.unitIds.length);
          return analyzeMistralBatch(batch, options, {
            now: () => 0,
            fetch: async () => validatedReply(batch),
          });
        },
      },
    );
    expect(result.ok).toBe(true);
    return batches;
  };
  expect(await batchSizes(cap)).toEqual([cap]);
  expect(await batchSizes(cap + 1)).toEqual([cap, 1]);
});

test('analysis runs past the guaranteed analysis time to the caller deadline less the reserve', async () => {
  // limit:analysis.maxAnalysisMs is the least analysis gets when evidence uses its whole deadline,
  // not a cap from its own start (L11, 2026-11-28): with time left on the caller deadline, a call
  // still dispatches after it, and none dispatches once the deadline less the reserve is reached.
  const least = limit('analysis.maxAnalysisMs');
  const deadlineMs = least + 300_000;
  const cutoff = deadlineMs - limit('analysis.publicationReserveMs');
  const input = await inventoryOf(41);
  let time = 0;
  let dispatched = 0;
  const result = await analyzeDecisionUnits(
    input,
    { apiKey: 'test-key', deadlineMs },
    {
      now: () => time,
      analyze: (batch, options) => {
        dispatched++;
        expect(options.deadlineMs).toBe(cutoff);
        if (dispatched === 2) time = least + 1;
        if (dispatched === 3) time = cutoff;
        return analyzeMistralBatch(batch, options, {
          now: () => time,
          fetch: async () => validatedReply(batch),
        });
      },
    },
  );
  expect(result.ok).toBe(true);
  expect(dispatched).toBe(3);
});

// Test 1 (SPEC-limit-register Verification, Amended L12): analysis runs with the register built
// from the config it is given, so a setting below the default holds. maxCalls stops work with
// call_budget; maxUnits and maxConcurrentCalls stop none, and the run honours them.
const ANALYSIS = { analysis: { provider: 'mistral', model: 'synthetic-model' } };
const withConfig = <T extends { config: unknown }>(input: T, config: ReviewConfig) => ({
  ...input,
  config: parseReviewConfig(JSON.stringify(config)),
});

test('limits.analysis.maxUnits below its default: batches pack at most the setting', async () => {
  const cap = 4;
  expect(cap).toBeLessThan(limit('analysis.maxUnits'));
  const input = await inventoryOf(cap + 1);
  const batches: number[] = [];
  const result = await atSettings(
    { 'limits.analysis.maxUnits': cap },
    (config) =>
      analyzeDecisionUnits(
        withConfig(input, config),
        { apiKey: 'test-key', deadlineMs: 700_000 },
        {
          now: () => 0,
          analyze: (batch, options) => {
            batches.push(batch.unitIds.length);
            return analyzeMistralBatch(batch, options, {
              now: () => 0,
              fetch: async () => validatedReply(batch),
            });
          },
        },
      ),
    ANALYSIS,
  );
  expect(result.ok).toBe(true);
  expect(batches).toEqual([cap, 1]);
});

test('limits.analysis.maxCalls below its default: dispatch stops at the setting with call_budget', async () => {
  const cap = 4;
  expect(cap).toBeLessThan(limit('analysis.maxCalls'));
  const { input } = await analysisScenario({ inventory: { children: 20 } });
  const { formDecisionUnits } = await import('../units.js');
  const inventory = formDecisionUnits({ ...input.inventory.packet, relationships: [] });
  let calls = 0;
  const result = await atSettings(
    { 'limits.analysis.maxCalls': cap, 'limits.analysis.maxConcurrentCalls': 1 },
    (config) =>
      analyzeDecisionUnits(
        withConfig({ ...input, inventory }, config),
        { apiKey: 'test-key', deadlineMs: 700_000 },
        {
          now: () => 0,
          analyze: (batch, options) => {
            calls++;
            return analyzeMistralBatch(batch, options, {
              now: () => 0,
              fetch: async () =>
                Response.json({
                  choices: [
                    {
                      index: 0,
                      finish_reason: batch.unitIds.length > 1 ? 'length' : 'stop',
                      message: {
                        role: 'assistant',
                        content: JSON.stringify(analysisDocument(batch)),
                      },
                    },
                  ],
                }),
            });
          },
        },
      ),
    ANALYSIS,
  );
  if (!result.ok) throw new Error('fixture failed');
  expect(calls).toBe(cap);
  expect(result.diagnostics.callsDispatched).toBe(cap);
  const unattempted = result.records.filter((record) => record.state.state === 'unattempted');
  expect(unattempted.length).toBeGreaterThan(0);
  expect(unattempted.every((record) => record.category === 'call_budget')).toBe(true);
});

test('limits.analysis.maxConcurrentCalls below its default: no more calls are in flight than the setting', async () => {
  const input = await inventoryOf(20);
  const flight = async (settings: Record<string, number>) => {
    let inFlight = 0;
    let most = 0;
    const result = await atSettings(
      settings,
      (config) =>
        analyzeDecisionUnits(
          withConfig(input, config),
          { apiKey: 'test-key', deadlineMs: 700_000 },
          {
            now: () => 0,
            analyze: async (batch, options) => {
              most = Math.max(most, ++inFlight);
              await new Promise((resolve) => setTimeout(resolve, 0));
              inFlight--;
              return analyzeMistralBatch(batch, options, {
                now: () => 0,
                fetch: async () => validatedReply(batch),
              });
            },
          },
        ),
      ANALYSIS,
    );
    expect(result.ok).toBe(true);
    return most;
  };
  expect(await flight({})).toBe(limit('analysis.maxConcurrentCalls'));
  expect(await flight({ 'limits.analysis.maxConcurrentCalls': 1 })).toBe(1);
});

// Rejected-reply retry (#621): a rejected batch is sent once more after all other work.
type RetryInput = Awaited<ReturnType<typeof inventoryOf>>;
type Call = { first: number; size: number; attempt: number };
/** `ok`, `length`, `unbound`, `unbound-schema`, `mismatched`, `unsent`, `throw`, or a category M1 failed with. */
type Script = (call: Call) => string;
const REJECTED = ['json', 'schema', 'reference', 'policy'];

async function scriptedReply(step: string, batch: Batch, options: Parameters<Analyze>[1]) {
  if (step === 'throw') throw new Error('transport');
  if (step === 'length') return answered(batch, options, truncatedReply());
  if (step === 'unsent') return analyzeMistralBatch(batch, { deadlineMs: 700_000 });
  // A category worth a retry, on a result that belongs to another batch.
  if (step === 'unbound-schema') return { ...failed(batch, 'schema'), batchId: 'other-batch' };
  if (!['ok', 'unbound', 'mismatched'].includes(step)) return failed(batch, step);
  const result = await answered(batch, options);
  if (result.kind !== 'validated') throw new Error('fixture failed');
  if (step === 'unbound') return { ...result, batchId: 'other-batch' };
  if (step === 'mismatched')
    return { ...result, assessments: [...result.assessments].reverse() } as MistralResult;
  return result;
}

/** Runs a script, releasing one wave at a time. A call reads `<first unit index>+<unit count>`. */
async function runScript(
  input: RetryInput,
  script: Script,
  {
    order = 'forward',
    now = () => 0,
    signal,
  }: { order?: 'forward' | 'reverse'; now?: () => number; signal?: AbortSignal } = {},
) {
  const position = new Map(input.inventory.units.map((unit, index) => [unit.id, index]));
  const attempts = new Map<string, number>();
  const waves: string[][] = [];
  let waiting: Array<{ call: string; release: () => void }> = [];
  let done = false;
  const running = analyzeDecisionUnits(
    input,
    { apiKey: 'test-key', deadlineMs: 700_000, ...(signal ? { signal } : {}) },
    {
      now,
      analyze: async (batch, options) => {
        const first = position.get(batch.unitIds[0])!;
        const size = batch.unitIds.length;
        const attempt = (attempts.get(batch.batchId) ?? 0) + 1;
        attempts.set(batch.batchId, attempt);
        await new Promise<void>((release) => waiting.push({ call: `${first}+${size}`, release }));
        return scriptedReply(script({ first, size, attempt }), batch, options);
      },
    },
  ).finally(() => {
    done = true;
  });
  while (!done) {
    await settle();
    const wave = waiting;
    waiting = [];
    if (wave.length) waves.push(wave.map(({ call }) => call));
    const releases = order === 'forward' ? wave : wave.reverse();
    for (const [index, { release }] of releases.entries()) {
      release();
      await settle();
      // No call, a retry included, starts while another call of this wave is still in flight.
      if (index < releases.length - 1) expect(waiting).toEqual([]);
    }
  }
  const result = await running;
  if (!result.ok) throw new Error('fixture failed');
  const { diagnostics, records } = result;
  expect(records.map((record) => record.unitId)).toEqual([...position.keys()]);
  expect(diagnostics.callOutcomes).toHaveLength(diagnostics.callsDispatched);
  expect(diagnostics.callDurationsMs).toHaveLength(diagnostics.callsDispatched);
  return { waves, records, diagnostics };
}

/** Each unit's final category, run-length encoded: `[['schema', 8], [null, 8]]`. */
function categories(records: ReadonlyArray<{ category: string | null }>) {
  const runs: Array<[string | null, number]> = [];
  for (const { category } of records) {
    const last = runs.at(-1);
    if (last?.[0] === category) last[1]++;
    else runs.push([category, 1]);
  }
  return runs;
}

/** The record a first rejection leaves, which only a validated retry may replace. */
function expectFirstRejection(
  records: Awaited<ReturnType<typeof runScript>>['records'],
  category: string,
) {
  for (const record of records)
    expect(record).toMatchObject({
      state: { state: 'rejected' },
      attempted: true,
      category,
      assessment: null,
    });
  expect(new Set(records.map((record) => record.batchId)).size).toBe(1);
  expect(records[0].batchId).not.toBeNull();
}

test('sends the identical request again and keeps the rejected reply out of everything', async () => {
  const input = await inventoryOf(8);
  const bodies: string[] = [];
  const result = await analyzeDecisionUnits(
    input,
    { apiKey: 'test-key', deadlineMs: 700_000 },
    {
      now: () => 0,
      analyze: (batch, options) =>
        analyzeMistralBatch(batch, options, {
          now: () => 0,
          fetch: async (_url, init) => {
            bodies.push(String(init?.body));
            if (bodies.length > 1) return validatedReply(batch);
            const document = JSON.stringify(analysisDocument(batch));
            return Response.json({
              choices: [
                {
                  index: 0,
                  finish_reason: 'stop',
                  message: { role: 'assistant', content: `REJECTED-SENTINEL ${document}` },
                },
              ],
            });
          },
        }),
    },
  );
  if (!result.ok) throw new Error('fixture failed');
  expect(bodies).toHaveLength(2);
  expect(bodies[1]).toBe(bodies[0]);
  expect(bodies[0].length).toBeGreaterThan(100);
  expect(JSON.stringify([bodies, result])).not.toContain('REJECTED-SENTINEL');
  expect(result.records.every((record) => record.state.state === 'assessed')).toBe(true);
  expect(result.diagnostics).toMatchObject({
    callsDispatched: 2,
    callOutcomes: ['json', 'validated'],
    retryCalls: 1,
    failureCategories: [],
  });
});

test.each([
  ...MODEL_FAILURE_CATEGORIES.filter((category) => category !== 'length'),
  'unlisted',
  'throw',
  'unbound',
  'unbound-schema',
  'mismatched',
  'unsent',
])('retries a first call that ended as %s only when its content was rejected', async (step) => {
  const { waves, records, diagnostics } = await runScript(await inventoryOf(8), ({ attempt }) =>
    attempt === 1 ? step : 'ok',
  );
  const retried = REJECTED.includes(step);
  expect(waves).toEqual(retried ? [['0+8'], ['0+8']] : [['0+8']]);
  expect(diagnostics.retryCalls).toBe(retried ? 1 : 0);
  expect(records.every((record) => record.state.state === 'assessed')).toBe(retried);
});

test('retries a batch once, and keeps its first category when the second differs', async () => {
  const { waves, records, diagnostics } = await runScript(await inventoryOf(8), ({ attempt }) =>
    attempt === 1 ? 'schema' : 'policy',
  );
  expect(waves).toEqual([['0+8'], ['0+8']]);
  expectFirstRejection(records, 'schema');
  expect(diagnostics.callOutcomes).toEqual(['schema', 'policy']);
  expect(diagnostics.retryCalls).toBe(1);
});

test('retries a rejected child of a truncation split once, as its own batch', async () => {
  const { waves, records, diagnostics } = await runScript(
    await inventoryOf(8),
    ({ first, size, attempt }) => {
      if (size === 8) return 'length';
      return first === 4 && attempt === 1 ? 'reference' : 'ok';
    },
  );
  expect(waves).toEqual([['0+8'], ['0+4', '4+4'], ['4+4']]);
  expect(categories(records)).toEqual([[null, 8]]);
  expect(diagnostics).toMatchObject({ truncationSplits: 1, maxSplitDepth: 1, retryCalls: 1 });
});

test.each([
  ['a transport failure', 'throw', 'transport'],
  ['an HTTP failure', 'http-server', 'http-server'],
  ['an envelope failure', 'envelope', 'envelope'],
  ['a truncated reply', 'length', 'length'],
  ['an unbound result', 'unbound', 'reference'],
  ['mismatched units', 'mismatched', 'reference'],
  ['a deadline', 'late', 'deadline'],
  ['a cancellation', 'cancel', 'cancelled'],
  ['a call that sent no request', 'unsent', null],
])('leaves the first record when the retry ends in %s', async (_name, step, outcome) => {
  const controller = new AbortController();
  let time = 0;
  const { waves, records, diagnostics } = await runScript(
    await inventoryOf(8),
    ({ attempt }) => {
      if (attempt === 1) return 'schema';
      if (step === 'late') time = 700_000;
      if (step === 'cancel') controller.abort();
      return ['late', 'cancel'].includes(step) ? 'ok' : step;
    },
    { now: () => time, signal: controller.signal },
  );
  expect(waves).toEqual([['0+8'], ['0+8']]);
  expectFirstRejection(records, 'schema');
  expect(diagnostics).toMatchObject({
    callOutcomes: outcome === null ? ['schema'] : ['schema', outcome],
    retryCalls: outcome === null ? 0 : 1,
    truncationSplits: 0,
    maxSplitDepth: 0,
    failureCategories: ['schema'],
  });
});

test.each(['forward', 'reverse'] as const)(
  'sends the first pass unchanged, then retries in inventory order, when calls complete in %s order',
  async (order) => {
    const input = await inventoryOf(32);
    // Batch 0 truncates beside batch 8, which is rejected; so are half of batch 0 and batch 16.
    const script =
      (rejection: string): Script =>
      ({ first, size, attempt }) => {
        if (first === 0 && size === 8) return 'length';
        return attempt === 1 && [4, 8, 16].includes(first) ? rejection : 'ok';
      };
    const plain = await runScript(input, script('envelope'), { order });
    const retried = await runScript(input, script('schema'), { order });
    expect(plain.waves).toEqual([
      ['0+8', '8+8'],
      ['0+4', '4+4'],
      ['16+8', '24+8'],
    ]);
    expect(retried.waves).toEqual([...plain.waves, ['4+4', '8+8'], ['16+8']]);
    expect(categories(retried.records)).toEqual([[null, 32]]);
    expect(retried.diagnostics.retryCalls).toBe(3);
    // The first pass's six calls, then the three retries.
    const { callOutcomes } = retried.diagnostics;
    expect(callOutcomes.slice(0, 6).join(' ')).toBe(
      'length schema validated schema schema validated',
    );
    expect(callOutcomes.slice(6).join(' ')).toBe('validated validated validated');
  },
);

const capped = <T>(maxCalls: number, input: RetryInput, run: (input: RetryInput) => Promise<T>) =>
  atSettings(
    { 'limits.analysis.maxCalls': maxCalls },
    (config) => run(withConfig(input, config)),
    ANALYSIS,
  );

test('sends no retry when the first pass used every call, and keeps the first category', async () => {
  const { waves, records, diagnostics } = await capped(2, await inventoryOf(16), (input) =>
    runScript(input, ({ first }) => (first === 0 ? 'policy' : 'ok')),
  );
  expect(waves).toEqual([['0+8', '8+8']]);
  expect(categories(records)).toEqual([
    ['policy', 8],
    [null, 8],
  ]);
  expectFirstRejection(records.slice(0, 8), 'policy');
  expect(diagnostics.retryCalls).toBe(0);
});

test.each(['forward', 'reverse'] as const)(
  'gives the one call left to the first rejected batch in inventory order (%s)',
  async (order) => {
    const { waves, records } = await capped(3, await inventoryOf(16), (input) =>
      runScript(input, ({ attempt }) => (attempt === 1 ? 'json' : 'ok'), { order }),
    );
    expect(waves).toEqual([['0+8', '8+8'], ['0+8']]);
    expect(categories(records)).toEqual([
      [null, 8],
      ['json', 8],
    ]);
  },
);

test('orders retries by inventory, not by which batch was rejected first', async () => {
  // Batch 8 is rejected a wave before the first child of batch 0, which comes first in inventory.
  const { waves, records } = await capped(5, await inventoryOf(16), (input) =>
    runScript(input, ({ first, size, attempt }) => {
      if (first === 0 && size === 8) return 'length';
      return attempt === 1 && [0, 8].includes(first) ? 'reference' : 'ok';
    }),
  );
  expect(waves).toEqual([['0+8', '8+8'], ['0+4', '4+4'], ['0+4']]);
  expect(categories(records)).toEqual([
    [null, 8],
    ['reference', 8],
  ]);
});

test.each([
  ['the deadline passed', 'deadline'],
  ['the run was cancelled', 'cancelled'],
])('sends no retry once %s', async (_name, ending) => {
  const controller = new AbortController();
  let time = 0;
  const { waves, records, diagnostics } = await runScript(
    await inventoryOf(24),
    ({ first }) => {
      if (first !== 16) return first === 0 ? 'schema' : 'ok';
      if (ending === 'deadline') time = 700_000;
      else controller.abort();
      return 'ok';
    },
    { now: () => time, signal: controller.signal },
  );
  expect(waves).toEqual([['0+8', '8+8'], ['16+8']]);
  expect(categories(records)).toEqual([
    ['schema', 8],
    [null, 8],
    [ending, 8],
  ]);
  expectFirstRejection(records.slice(0, 8), 'schema');
  expect(diagnostics.retryCalls).toBe(0);
});

async function withUnpreparable<T>(
  input: RetryInput,
  from: number,
  category: string,
  run: () => T,
) {
  const contract = await import('./contract.js');
  const prepare = contract.prepareRunBatch;
  const refused = new Set(input.inventory.units.slice(from).map((unit) => unit.id));
  const spy = vi
    .spyOn(contract, 'prepareRunBatch')
    .mockImplementation((analysis, value) =>
      (value as string[]).some((id) => refused.has(id))
        ? ({ kind: 'invalid', category, attempted: false } as never)
        : prepare(analysis, value),
    );
  try {
    return await run();
  } finally {
    spy.mockRestore();
  }
}

test('sends no retry after a preparation failure that stops the run', async () => {
  // The first batch is still in flight when the last one cannot be prepared.
  const input = await inventoryOf(16);
  const { waves, records } = await withUnpreparable(input, 8, 'projection', () =>
    runScript(input, () => 'schema'),
  );
  expect(waves).toEqual([['0+8']]);
  expect(categories(records)).toEqual([
    ['schema', 8],
    ['projection', 8],
  ]);
});

test('still retries when the last queued unit is too large to prepare', async () => {
  // Two batches fill the first wave, so the oversized unit leaves the last wave empty.
  const input = await inventoryOf(17);
  const { waves, records } = await withUnpreparable(input, 16, 'budget', () =>
    runScript(input, ({ first, attempt }) => (first === 8 && attempt === 1 ? 'schema' : 'ok')),
  );
  expect(waves).toEqual([['0+8', '8+8'], ['8+8']]);
  expect(categories(records)).toEqual([
    [null, 16],
    ['budget', 1],
  ]);
});

test.each(['forward', 'reverse'] as const)(
  'settles each retry on its own, in inventory order, when calls complete in %s order',
  async (order) => {
    const { waves, records, diagnostics } = await runScript(
      await inventoryOf(24),
      ({ first, attempt }) => {
        if (attempt === 1) return 'schema';
        return first === 0 ? 'policy' : 'ok';
      },
      { order },
    );
    // The failed retry neither stops the third one nor changes its own batch's first record.
    expect(waves).toEqual([['0+8', '8+8'], ['16+8'], ['0+8', '8+8'], ['16+8']]);
    expect(categories(records)).toEqual([
      ['schema', 8],
      [null, 16],
    ]);
    expect(diagnostics.callOutcomes.join(' ')).toBe(
      'schema schema schema policy validated validated',
    );
    expect(diagnostics.retryCalls).toBe(3);
  },
);

/** When analysis stops: the caller's deadline less the time kept for publication. */
const analysisCutoff = () => 700_000 - limit('analysis.publicationReserveMs');

test.each([['deadline'], ['cancelled']])(
  'sends no further retry once the current ones end as %s, and keeps what they recovered',
  async (ending) => {
    const controller = new AbortController();
    let time = 0;
    const { waves, records, diagnostics } = await runScript(
      await inventoryOf(24),
      ({ first, attempt }) => {
        if (attempt === 1) return 'schema';
        if (first === 8 && ending === 'deadline') time = analysisCutoff();
        if (first === 8 && ending === 'cancelled') controller.abort();
        return 'ok';
      },
      { now: () => time, signal: controller.signal },
    );
    expect(waves).toEqual([['0+8', '8+8'], ['16+8'], ['0+8', '8+8']]);
    expect(categories(records)).toEqual([
      [null, 8],
      ['schema', 16],
    ]);
    expect(diagnostics.callOutcomes.slice(3)).toEqual(['validated', ending]);
  },
);

test('sends no retry when preparing it uses up the analysis time', async () => {
  const input = await inventoryOf(8);
  const contract = await import('./contract.js');
  const prepare = contract.prepareRunBatch;
  let time = 0;
  let prepared = 0;
  const spy = vi.spyOn(contract, 'prepareRunBatch').mockImplementation((run, value) => {
    if (++prepared === 2) time = analysisCutoff();
    return prepare(run, value);
  });
  try {
    const { waves, records } = await runScript(input, () => 'schema', { now: () => time });
    expect(prepared).toBe(2);
    expect(waves).toEqual([['0+8']]);
    expectFirstRejection(records, 'schema');
  } finally {
    spy.mockRestore();
  }
});

test('retries a rejected batch even when another batch already failed the review', async () => {
  const { waves, records } = await runScript(await inventoryOf(16), ({ first, attempt }) => {
    if (first === 0) return 'http-server';
    return attempt === 1 ? 'schema' : 'ok';
  });
  expect(waves).toEqual([['0+8', '8+8'], ['8+8']]);
  expect(categories(records)).toEqual([
    ['http-server', 8],
    [null, 8],
  ]);
});

test('records how long a retry took, after the call it repeats', async () => {
  let time = 0;
  const { diagnostics } = await runScript(
    await inventoryOf(8),
    ({ attempt }) => {
      time += attempt === 1 ? 5 : 40;
      return attempt === 1 ? 'schema' : 'ok';
    },
    { now: () => time },
  );
  expect(diagnostics.callDurationsMs).toEqual([5, 40]);
});
