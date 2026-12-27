import { createHash } from 'node:crypto';
import { expect, test } from 'vite-plus/test';
import { createRehearsalSink, createReviewHandoff, type RehearsalTrace } from './handoff.js';
import type { DiagnosticDetail } from './diagnostics.js';
import { createTestClaimStore, type CallOutcome } from './review.js';
import { limit } from './limits.js';
import { bindingOf } from '../tests/support/claims.js';

test('keeps a fresh failure status-only and refuses a usable app token', async () => {
  const claims = createTestClaimStore();
  const claimed = await claims.claim(bindingOf([101, 301, 401, 1, 42, 'a'.repeat(40)]), undefined);
  if (claimed.kind !== 'owned') throw new Error('fixture must own');
  await expect(createReviewHandoff(claims, claimed, 'invalid-config')).resolves.toMatchObject({
    kind: 'ready',
    handoff: { status: 'failure', comment: 'none' },
  });
  expect(createRehearsalSink('sentinel-app-token')).toBeNull();
});

test('keeps a fixed internal-failure stage in the bounded rehearsal trace', async () => {
  const claims = createTestClaimStore();
  const claimed = await claims.claim(bindingOf([101, 301, 401, 1, 42, 'a'.repeat(40)]), undefined);
  if (claimed.kind !== 'owned') throw new Error('fixture must own');
  const result = await createReviewHandoff(claims, claimed, 'internal-failure', {
    body: false,
    gaps: [],
    stage: 'handoff',
  });
  if (result.kind !== 'ready') throw new Error('expected handoff');
  const sink = createRehearsalSink(null);
  if (!sink) throw new Error('expected sink');
  expect(sink.record(result.handoff)).toBe(true);
  expect(sink.traces()[0]).toMatchObject({
    kind: 'internal-failure',
    stage: 'handoff',
  });
});

test('maps an invalid internal-failure stage to the fixed catch-all', async () => {
  const claims = createTestClaimStore();
  const claimed = await claims.claim(bindingOf([101, 301, 401, 1, 42, 'a'.repeat(40)]), undefined);
  if (claimed.kind !== 'owned') throw new Error('fixture must own');
  const result = await createReviewHandoff(claims, claimed, 'internal-failure', {
    body: false,
    gaps: [],
    stage: 'sentinel-invalid-stage' as never,
  });
  if (result.kind !== 'ready') throw new Error('expected handoff');
  expect(result.handoff).toMatchObject({
    kind: 'internal-failure',
    stage: 'unclassified',
  });
});

test('records only bounded redacted intent and rejects a lost claim', async () => {
  const claims = createTestClaimStore();
  const first = await claims.claim(bindingOf([101, 301, 401, 1, 42, 'a'.repeat(40)]), undefined);
  const replacement = await claims.claim(
    bindingOf([101, 301, 402, 1, 42, 'b'.repeat(40)]),
    undefined,
  );
  if (first.kind !== 'owned' || replacement.kind !== 'owned') throw new Error('fixture must own');
  await expect(createReviewHandoff(claims, first, 'complete')).resolves.toEqual({ kind: 'stale' });
  const result = await createReviewHandoff(claims, replacement, 'complete');
  if (result.kind !== 'ready') throw new Error('expected handoff');
  const sink = createRehearsalSink(null);
  if (!sink) throw new Error('expected sink');
  expect(sink.record(result.handoff)).toBe(true);
  expect(sink.traces()).toEqual([
    {
      kind: 'complete',
      identity: [101, 301, 402, 1, 42, 'b'.repeat(40)],
      generation: 2,
      status: 'success',
      comment: 'eligible',
      body: 'absent',
      gaps: [],
      droppedOptional: { reachability: 0, proof: 0 },
    },
  ]);
});

test('bounds the rehearsal trace at 32 records and refuses the next', async () => {
  const claims = createTestClaimStore();
  const sink = createRehearsalSink(null);
  if (!sink) throw new Error('expected sink');
  const claimed = await claims.claim(bindingOf([101, 301, 401, 1, 42, 'a'.repeat(40)]), undefined);
  if (claimed.kind !== 'owned') throw new Error('fixture must own');
  const result = await createReviewHandoff(claims, claimed, 'complete');
  if (result.kind !== 'ready') throw new Error('expected handoff');
  for (let index = 0; index < 32; index += 1) expect(sink.record(result.handoff)).toBe(true);
  expect(sink.record(result.handoff)).toBe(false);
  expect(sink.traces()).toHaveLength(32);
});

test('records whether a body exists and which sources gave no usable evidence', async () => {
  const claims = createTestClaimStore();
  const claimed = await claims.claim(bindingOf([101, 301, 401, 1, 42, 'a'.repeat(40)]), undefined);
  if (claimed.kind !== 'owned') throw new Error('fixture must own');
  const gaps = [{ source: 'npm', reason: 'budget' }] as const;
  const result = await createReviewHandoff(claims, claimed, 'incomplete-evidence', {
    body: true,
    gaps,
  });
  if (result.kind !== 'ready') throw new Error('expected handoff');
  expect(result.handoff).toMatchObject({
    kind: 'incomplete-evidence',
    status: 'failure',
    // What an outcome may eventually do stays the spec's table; the body is reported separately.
    comment: 'eligible',
    body: 'present',
    gaps: [{ source: 'npm', reason: 'budget' }],
  });
  const sink = createRehearsalSink(null);
  if (!sink) throw new Error('expected sink');
  sink.record(result.handoff);
  expect(sink.traces()[0]).toMatchObject({
    body: 'present',
    gaps: [{ source: 'npm', reason: 'budget' }],
  });
  expect(Object.isFrozen(result.handoff.gaps)).toBe(true);
  expect(Object.isFrozen(sink.traces()[0].gaps)).toBe(true);
});

test('records a step summary by its size and digest only, and no record without one', async () => {
  const claims = createTestClaimStore();
  const claimed = await claims.claim(bindingOf([101, 301, 401, 1, 42, 'a'.repeat(40)]), undefined);
  if (claimed.kind !== 'owned') throw new Error('fixture must own');
  const summary = '## Non-blocking follow-ups\n\n- Recheck é before merging.';
  const result = await createReviewHandoff(claims, claimed, 'complete', {
    body: true,
    gaps: [],
    summary,
  });
  if (result.kind !== 'ready') throw new Error('expected handoff');
  const stepSummary = {
    bytes: Buffer.byteLength(summary),
    sha256: createHash('sha256').update(summary).digest('hex'),
  };
  expect(stepSummary.bytes).toBe(summary.length + 1);
  expect(result.handoff.stepSummary).toEqual(stepSummary);
  expect(Object.isFrozen(result.handoff.stepSummary)).toBe(true);
  const sink = createRehearsalSink(null);
  if (!sink) throw new Error('expected sink');
  sink.record(result.handoff);
  expect(sink.traces()[0].stepSummary).toEqual(stepSummary);
  expect(JSON.stringify(sink.traces())).not.toContain('Recheck');
  const plain = await createReviewHandoff(claims, claimed, 'complete', { body: true, gaps: [] });
  if (plain.kind !== 'ready') throw new Error('expected handoff');
  expect(plain.handoff).not.toHaveProperty('stepSummary');
});

test('keeps a named packet cap out of the handoff and the rehearsal trace', async () => {
  const claims = createTestClaimStore();
  const claimed = await claims.claim(bindingOf([101, 301, 401, 1, 42, 'b'.repeat(40)]), undefined);
  if (claimed.kind !== 'owned') throw new Error('fixture must own');
  const gaps = [
    {
      source: 'npm',
      reason: 'budget',
      limit: 'packet.changes',
      count: limit('packet.changes') + 1,
    },
    {
      source: 'uv',
      reason: 'budget',
      limit: 'w2.graph.maxGraphWork',
      count: limit('w2.graph.maxGraphWork') + 1,
    },
    { source: 'packet', reason: 'budget', limit: 'packet.bytes', count: limit('packet.bytes') + 1 },
  ] as const;
  const result = await createReviewHandoff(claims, claimed, 'incomplete-evidence', {
    body: false,
    gaps,
  });
  if (result.kind !== 'ready') throw new Error('expected handoff');
  const bare = [
    { source: 'npm', reason: 'budget' },
    { source: 'uv', reason: 'budget' },
    { source: 'packet', reason: 'budget' },
  ];
  expect(result.handoff.gaps).toStrictEqual(bare);
  const sink = createRehearsalSink(null);
  if (!sink) throw new Error('expected sink');
  sink.record(result.handoff);
  expect(sink.traces()[0].gaps).toStrictEqual(bare);
});

test('records bounded counts when packet fitting drops optional evidence', async () => {
  const claims = createTestClaimStore();
  const claimed = await claims.claim(bindingOf([101, 301, 401, 1, 42, 'a'.repeat(40)]), undefined);
  if (claimed.kind !== 'owned') throw new Error('fixture must own');
  const result = await createReviewHandoff(claims, claimed, 'complete', {
    body: true,
    gaps: [],
    droppedOptional: [
      { kind: 'reachability', ecosystem: 'npm', key: 'one' },
      { kind: 'proof', ecosystem: 'uv', key: 'two' },
      { kind: 'reachability', ecosystem: 'npm', key: 'three' },
    ],
  });
  if (result.kind !== 'ready') throw new Error('expected handoff');
  expect(result.handoff.droppedOptional).toEqual({ reachability: 2, proof: 1 });
  const sink = createRehearsalSink(null);
  if (!sink) throw new Error('expected sink');
  sink.record(result.handoff);
  expect(sink.traces()[0].droppedOptional).toEqual({
    reachability: 2,
    proof: 1,
  });
});

test('defaults to no body and no gaps, and keeps every gap it is given', async () => {
  const claims = createTestClaimStore();
  const claimed = await claims.claim(bindingOf([101, 301, 401, 1, 42, 'a'.repeat(40)]), undefined);
  if (claimed.kind !== 'owned') throw new Error('fixture must own');
  const plain = await createReviewHandoff(claims, claimed, 'stale');
  if (plain.kind !== 'ready') throw new Error('expected handoff');
  expect(plain.handoff).toMatchObject({
    body: 'absent',
    gaps: [],
    droppedOptional: { reachability: 0, proof: 0 },
  });
  const many = await createReviewHandoff(claims, claimed, 'incomplete-evidence', {
    body: false,
    gaps: Array.from({ length: 9 }, () => ({
      source: 'uv' as const,
      reason: 'unknown' as const,
    })),
  });
  if (many.kind !== 'ready') throw new Error('expected handoff');
  // Gaps come from five sources (each ecosystem, the packet, the brief); none may be hidden.
  expect(many.handoff.gaps).toHaveLength(9);
});

async function internalFailureHandoff(stage: 'assessment' | 'freshness' | 'snapshot') {
  const claims = createTestClaimStore();
  const claimed = await claims.claim(bindingOf([101, 301, 401, 1, 42, 'a'.repeat(40)]), undefined);
  if (claimed.kind !== 'owned') throw new Error('fixture must own');
  const result = await createReviewHandoff(claims, claimed, 'internal-failure', {
    body: false,
    gaps: [],
    stage,
  });
  if (result.kind !== 'ready') throw new Error('expected handoff');
  return result.handoff;
}

test('keeps the fixed freshness detail in the trace, frozen, and off the handoff', async () => {
  const handoff = await internalFailureHandoff('freshness');
  const sink = createRehearsalSink(null);
  if (!sink) throw new Error('expected sink');
  const detail = { owner: 'freshness', field: 'run', reason: 'budget' } as const;
  expect(sink.record(handoff, { detail })).toBe(true);
  expect(sink.traces()[0]).toMatchObject({
    kind: 'internal-failure',
    stage: 'freshness',
    diagnostics: { detail: { owner: 'freshness', field: 'run', reason: 'budget' } },
  });
  expect(Object.isFrozen(sink.traces()[0]?.diagnostics?.detail)).toBe(true);
  expect(sink.traces()[0]?.diagnostics?.detail).not.toBe(detail);
  expect(handoff).not.toHaveProperty('diagnostics');
  expect(handoff).not.toHaveProperty('detail');
  expect(handoff).not.toHaveProperty('field');
});

test('records the detail only for a freshness internal failure', async () => {
  const sink = createRehearsalSink(null);
  if (!sink) throw new Error('expected sink');
  const detail = { owner: 'freshness', field: 'run', reason: 'budget' } as const;
  sink.record(await internalFailureHandoff('snapshot'), { detail });
  const claims = createTestClaimStore();
  const claimed = await claims.claim(bindingOf([101, 301, 401, 1, 43, 'b'.repeat(40)]), undefined);
  if (claimed.kind !== 'owned') throw new Error('fixture must own');
  const complete = await createReviewHandoff(claims, claimed, 'complete', {
    body: true,
    gaps: [],
  });
  if (complete.kind !== 'ready') throw new Error('expected handoff');
  sink.record(complete.handoff, { detail });
  expect(sink.traces()).toHaveLength(2);
  for (const trace of sink.traces()) expect(trace).not.toHaveProperty('diagnostics');
});

test('copies only the fixed field and reason into the trace', async () => {
  const handoff = await internalFailureHandoff('freshness');
  const sink = createRehearsalSink(null);
  if (!sink) throw new Error('expected sink');
  const detail = {
    owner: 'freshness',
    field: 'run',
    reason: 'budget',
    extra: 'sentinel-extra',
  } as const;
  sink.record(handoff, { detail, extra: 'sentinel-extra' } as never);
  expect(sink.traces()[0]?.diagnostics).toEqual({
    detail: { owner: 'freshness', field: 'run', reason: 'budget' },
  });
});

test('records only a closed assessment failure reason in the trace', async () => {
  const handoff = await internalFailureHandoff('assessment');
  const sink = createRehearsalSink(null);
  if (!sink) throw new Error('expected sink');
  expect(sink.record(handoff, { detail: { owner: 'assessment', reason: 'render-rejected' } })).toBe(
    true,
  );
  expect(sink.traces()[0]).toMatchObject({
    kind: 'internal-failure',
    stage: 'assessment',
    diagnostics: { detail: { owner: 'assessment', reason: 'render-rejected' } },
  });
  expect(handoff).not.toHaveProperty('diagnostics');
  expect(
    sink.record(handoff, {
      detail: { owner: 'assessment', reason: 'RAW_PROVIDER_TEXT' },
    } as never),
  ).toBe(false);
  expect(sink.traces()).toHaveLength(1);
});

test('refuses an assessment reason on any other stage or outcome', async () => {
  const sink = createRehearsalSink(null);
  if (!sink) throw new Error('expected sink');
  expect(
    sink.record(await internalFailureHandoff('snapshot'), {
      detail: { owner: 'assessment', reason: 'config' },
    }),
  ).toBe(false);
  expect(
    sink.record(await handoffOf('complete', 'g'), {
      detail: { owner: 'assessment', reason: 'config' },
    }),
  ).toBe(false);
  expect(sink.traces()).toEqual([]);
});

async function handoffOf(kind: 'model-unavailable' | 'complete', head: string) {
  const claims = createTestClaimStore();
  const claimed = await claims.claim(bindingOf([101, 301, 401, 1, 44, head.repeat(40)]), undefined);
  if (claimed.kind !== 'owned') throw new Error('fixture must own');
  const result = await createReviewHandoff(claims, claimed, kind, {
    body: false,
    gaps: [],
  });
  if (result.kind !== 'ready') throw new Error('expected handoff');
  return result.handoff;
}

test('keeps the fixed model-unavailable reason in the trace, frozen, and off the handoff', async () => {
  const handoff = await handoffOf('model-unavailable', 'c');
  const sink = createRehearsalSink(null);
  if (!sink) throw new Error('expected sink');
  expect(
    sink.record(handoff, { detail: { owner: 'model-unavailable', reason: 'http-auth' } }),
  ).toBe(true);
  expect(sink.traces()[0]).toMatchObject({
    kind: 'model-unavailable',
    diagnostics: { detail: { owner: 'model-unavailable', reason: 'http-auth' } },
  });
  expect(Object.isFrozen(sink.traces()[0]?.diagnostics?.detail)).toBe(true);
  expect(handoff).not.toHaveProperty('diagnostics');
  expect(handoff).not.toHaveProperty('reason');
  expect(sink.traces()[0]?.diagnostics?.detail).not.toHaveProperty('field');
});

test('narrows a stray model-unavailable reason to unknown and copies no other field', async () => {
  const sink = createRehearsalSink(null);
  if (!sink) throw new Error('expected sink');
  sink.record(await handoffOf('model-unavailable', 'd'), {
    detail: {
      owner: 'model-unavailable',
      reason: 'RAW_PROVIDER_TEXT',
      extra: 'sentinel-extra',
    },
    extra: 'sentinel-extra',
  } as never);
  const trace = sink.traces()[0];
  expect(trace).toMatchObject({
    diagnostics: { detail: { owner: 'model-unavailable', reason: 'unknown' } },
  });
  expect(JSON.stringify(trace)).not.toContain('RAW_PROVIDER_TEXT');
  expect(JSON.stringify(trace)).not.toContain('sentinel-extra');
});

test('copies valid analysis timing into the rehearsal trace but never the handoff', async () => {
  const handoff = await handoffOf('complete', 'h');
  const sink = createRehearsalSink(null);
  if (!sink) throw new Error('expected sink');
  const timing = {
    callsDispatched: 2,
    callDurationsMs: [12, 34],
    callOutcomes: ['reference', 'RAW_PROVIDER_TEXT'] as CallOutcome[],
    retryCalls: 1,
    maxSplitDepth: 1,
  };
  expect(sink.record(handoff, { analysisTiming: timing })).toBe(true);
  timing.callDurationsMs[0] = 99;
  timing.callOutcomes[0] = 'policy';
  expect(sink.traces()[0]).toMatchObject({
    diagnostics: {
      analysisTiming: {
        callsDispatched: 2,
        callDurationsMs: [12, 34],
        callOutcomes: ['reference', 'unknown'],
        retryCalls: 1,
        maxSplitDepth: 1,
      },
    },
  });
  expect(Object.isFrozen(sink.traces()[0]?.diagnostics?.analysisTiming)).toBe(true);
  expect(Object.isFrozen(sink.traces()[0]?.diagnostics?.analysisTiming?.callDurationsMs)).toBe(
    true,
  );
  expect(Object.isFrozen(sink.traces()[0]?.diagnostics?.analysisTiming?.callOutcomes)).toBe(true);
  expect(handoff).not.toHaveProperty('diagnostics');
});

test.each([
  ['a negative duration', { callDurationsMs: [-1] }],
  ['more retries than calls', { retryCalls: 2 }],
  ['a negative retry count', { retryCalls: -1 }],
  ['a fractional retry count', { retryCalls: 0.5 }],
  ['a retry count that is not a number', { retryCalls: 'RAW_PROVIDER_TEXT' }],
  ['fewer outcomes than calls', { callOutcomes: [] }],
  ['more outcomes than calls', { callOutcomes: ['validated', 'validated'] }],
])('omits malformed analysis timing from the rehearsal trace: %s', async (_name, malformed) => {
  const sink = createRehearsalSink(null);
  if (!sink) throw new Error('expected sink');
  expect(
    sink.record(await handoffOf('complete', 'i'), {
      analysisTiming: {
        callsDispatched: 1,
        callDurationsMs: [1],
        callOutcomes: ['validated'],
        retryCalls: 0,
        maxSplitDepth: 0,
        ...malformed,
      },
    } as never),
  ).toBe(true);
  expect(sink.traces()[0]).not.toHaveProperty('diagnostics');
});

test('records the model-unavailable reason only for a model-unavailable outcome', async () => {
  const sink = createRehearsalSink(null);
  if (!sink) throw new Error('expected sink');
  sink.record(await handoffOf('complete', 'e'), {
    detail: { owner: 'model-unavailable', reason: 'transport' },
  });
  sink.record(await internalFailureHandoff('freshness'), {
    detail: { owner: 'model-unavailable', reason: 'transport' },
  });
  // A freshness detail is not a reason, so a model-unavailable result with only it is refused.
  expect(
    sink.record(await handoffOf('model-unavailable', 'f'), {
      detail: { owner: 'freshness', field: 'run', reason: 'budget' },
    }),
  ).toBe(false);
  expect(sink.traces()).toHaveLength(2);
  for (const trace of sink.traces()) {
    expect(trace).not.toHaveProperty('diagnostics');
  }
});

test('refuses to record a model-unavailable result that states no reason', async () => {
  const sink = createRehearsalSink(null);
  if (!sink) throw new Error('expected sink');
  expect(sink.record(await handoffOf('model-unavailable', 'a'))).toBe(false);
  expect(sink.traces()).toEqual([]);
});

test.each<[string, DiagnosticDetail | undefined]>([
  ['no detail', undefined],
  ['a model reason', { owner: 'model-unavailable', reason: 'transport' }],
  ['a freshness detail', { owner: 'freshness', field: 'run', reason: 'budget' }],
])('refuses to record an assessment failure given %s', async (_name, detail) => {
  const sink = createRehearsalSink(null);
  if (!sink) throw new Error('expected sink');
  expect(sink.record(await internalFailureHandoff('assessment'), detail && { detail })).toBe(false);
  expect(sink.traces()).toEqual([]);
});

test.each([
  ['a model-unavailable result', () => handoffOf('model-unavailable', 'a')],
  ['a freshness failure', () => internalFailureHandoff('freshness')],
])('refuses an assessment reason on %s', async (_name, handoff) => {
  const sink = createRehearsalSink(null);
  if (!sink) throw new Error('expected sink');
  expect(sink.record(await handoff(), { detail: { owner: 'assessment', reason: 'config' } })).toBe(
    false,
  );
  expect(sink.traces()).toEqual([]);
});

test('records a freshness failure given no detail, without one', async () => {
  const sink = createRehearsalSink(null);
  if (!sink) throw new Error('expected sink');
  expect(sink.record(await internalFailureHandoff('freshness'))).toBe(true);
  expect(sink.traces()[0]).toMatchObject({ kind: 'internal-failure', stage: 'freshness' });
  expect(sink.traces()[0]).not.toHaveProperty('diagnostics');
});

test.each([
  ['field', { owner: 'freshness', field: 'unlisted-field', reason: 'budget' }],
  ['reason', { owner: 'freshness', field: 'run', reason: 'unlisted-reason' }],
])('records a freshness detail with an unlisted %s as given', async (_name, detail) => {
  // Only the pipeline builds this detail, from closed lists, so the sink does not narrow it.
  const sink = createRehearsalSink(null);
  if (!sink) throw new Error('expected sink');
  expect(sink.record(await internalFailureHandoff('freshness'), { detail } as never)).toBe(true);
  expect(sink.traces()[0]?.diagnostics).toEqual({ detail });
});

test('requires the detail a trace always has, at compile time', () => {
  const typed = (
    trace: RehearsalTrace extends infer T
      ? T extends unknown
        ? Pick<T & RehearsalTrace, 'kind' | 'stage' | 'diagnostics'>
        : never
      : never,
  ) => trace;
  const model = { owner: 'model-unavailable', reason: 'json' } as const;
  const assessment = { owner: 'assessment', reason: 'config' } as const;
  const freshness = { owner: 'freshness', field: 'run', reason: 'budget' } as const;
  typed({ kind: 'model-unavailable', diagnostics: { detail: model } });
  // @ts-expect-error -- its reason is required
  typed({ kind: 'model-unavailable', diagnostics: {} });
  // @ts-expect-error -- so is the record that holds it
  typed({ kind: 'model-unavailable' });
  // @ts-expect-error -- another owner's detail
  typed({ kind: 'model-unavailable', diagnostics: { detail: freshness } });
  typed({ kind: 'internal-failure', stage: 'assessment', diagnostics: { detail: assessment } });
  // @ts-expect-error -- its reason is required
  typed({ kind: 'internal-failure', stage: 'assessment', diagnostics: {} });
  // @ts-expect-error -- so is the record that holds it
  typed({ kind: 'internal-failure', stage: 'assessment' });
  typed({ kind: 'internal-failure', stage: 'freshness' });
  typed({ kind: 'internal-failure', stage: 'freshness', diagnostics: { detail: freshness } });
  typed({ kind: 'internal-failure', stage: 'snapshot' });
  // @ts-expect-error -- no detail belongs to this stage
  typed({ kind: 'internal-failure', stage: 'snapshot', diagnostics: { detail: freshness } });
  typed({ kind: 'complete' });
  // @ts-expect-error -- no detail belongs to this outcome
  typed({ kind: 'complete', diagnostics: { detail: model } });
});
