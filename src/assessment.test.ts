import { expect, test, vi } from 'vite-plus/test';
import { analyzeMistralBatch } from './analysis/mistral.js';
import {
  assessReviewPacket,
  reviewPacket,
  type AssessmentResult,
  type ReviewResult,
} from './assessment.js';
import type { MistralCategory } from './analysis/mistral.js';
import { MODEL_FAILURE_CATEGORIES, modelUnavailableReason, type CallOutcome } from './review.js';
import * as batchesModule from './analysis/batches.js';
import * as reportingModule from './reporting.js';

test('refuses an absent model credential before analysis input is constructed', async () => {
  const result = await assessReviewPacket({
    packet: {} as never,
    config: {
      ok: true,
      config: {} as never,
      origin: 'missing',
      overrides: {},
      minimumReleaseAgeDaysExplicit: false,
    },
    apiKey: null,
    unavailableStages: [],
    evaluatedAt: 0,
    deadlineMs: 1,
  });
  expect(result).toEqual({
    kind: 'model-unavailable',
    diagnostics: { detail: { owner: 'model-unavailable', reason: 'no-key' } },
  });
});

test('invalid config stays status-only without invoking model analysis', async () => {
  const result = await assessReviewPacket({
    packet: {} as never,
    config: {
      ok: false,
      error: { file: '.github/dependabot-review.json', category: 'json', field: '$' },
    },
    apiKey: 'sentinel-model-key',
    unavailableStages: [],
    evaluatedAt: 0,
    deadlineMs: 1,
  });
  expect(result).toEqual({
    kind: 'internal-failure',
    diagnostics: { detail: { owner: 'assessment', reason: 'config' } },
  });
  expect(JSON.stringify(result)).not.toContain('sentinel-model-key');
});

test.each([
  ['input', 'analysis-input'],
  ['configuration', 'analysis-configuration'],
] as const)('names M2 %s as %s without exposing its detail', async (category, reason) => {
  const { review, complete } = await fixture();
  vi.mocked(batchesModule.analyzeDecisionUnits).mockResolvedValueOnce({
    ok: false,
    category,
    detail: sentinel,
  } as never);
  await expect(assessReviewPacket({ ...review, model: complete })).resolves.toEqual({
    kind: 'internal-failure',
    diagnostics: { detail: { owner: 'assessment', reason } },
  });
});

test('names an exception inside assessment without exposing its message', async () => {
  const { review, complete } = await fixture();
  vi.mocked(batchesModule.analyzeDecisionUnits).mockRejectedValueOnce(new Error(sentinel));
  const result = await assessReviewPacket({ ...review, model: complete });
  expect(result).toEqual({
    kind: 'internal-failure',
    diagnostics: { detail: { owner: 'assessment', reason: 'analysis-exception' } },
  });
  expect(JSON.stringify(result)).not.toContain(sentinel);
});

vi.mock('./analysis/batches.js', async (original) => {
  const actual = await original<typeof import('./analysis/batches.js')>();
  return { ...actual, analyzeDecisionUnits: vi.fn(actual.analyzeDecisionUnits) };
});

const sentinel = 'sentinel-model-key';
const timingOf = (...callOutcomes: CallOutcome[]) => ({
  callsDispatched: callOutcomes.length,
  callDurationsMs: callOutcomes.map(() => 0),
  callOutcomes,
  retryCalls: 0,
  maxSplitDepth: 0,
});
/** A single batch's calls when each ends in `category`: a rejected reply is retried once. */
const failedTiming = (category: CallOutcome) =>
  ['json', 'schema', 'reference', 'policy'].includes(category)
    ? { ...timingOf(category, category), retryCalls: 1 }
    : timingOf(category);

async function fixture() {
  const { analysisDocument, analysisScenario } = await import('../tests/parity/analysis.js');
  const { scenario, input } = await analysisScenario();
  if (!scenario.packet.ok) throw new Error('fixture packet');
  type Batch = Parameters<typeof analyzeMistralBatch>[0];
  const respond = (content: (batch: Batch) => string) => ({
    now: () => 0,
    analyze: ((batch: Batch, options: Parameters<typeof analyzeMistralBatch>[1]) =>
      analyzeMistralBatch(batch, options, {
        now: () => 0,
        fetch: async () =>
          Response.json({
            choices: [
              {
                index: 0,
                finish_reason: 'stop',
                message: { role: 'assistant', content: content(batch) },
              },
            ],
          }),
      })) as typeof analyzeMistralBatch,
  });
  return {
    review: {
      packet: scenario.packet.packet,
      config: input.config,
      apiKey: sentinel,
      unavailableStages: [],
      evaluatedAt: input.evaluatedAt,
      deadlineMs: 700_000,
      signalAttempts: scenario.result.attempts,
    },
    complete: respond((batch) => JSON.stringify(analysisDocument(batch as never))),
    garbage: respond(() => 'not json'),
  };
}

test('renders a comment body for a complete assessment without leaking the model key', async () => {
  const { review, complete } = await fixture();
  const result = await reviewPacket({ ...review, model: complete });
  expect(result.kind).toBe('complete');
  expect(result.body).toEqual(expect.stringContaining(review.packet.binding.headSha));
  expect(JSON.stringify(result)).not.toContain(sentinel);
});

test('hands the renderer the packet retry time', async () => {
  const { review, complete } = await fixture();
  const render = vi.spyOn(reportingModule, 'renderDecisionBrief');
  const packet = { ...review.packet, retryAfter: '2026-11-21T00:10:01Z' };
  await reviewPacket({ ...review, packet, model: complete } as never);
  expect(render).toHaveBeenCalledWith(
    expect.objectContaining({ retryAfter: '2026-11-21T00:10:01Z' }),
  );
  render.mockRestore();
});

test('gives no body when the model result is unusable', async () => {
  const { review, garbage } = await fixture();
  const render = vi.spyOn(reportingModule, 'renderDecisionBrief');
  const result = await reviewPacket({ ...review, model: garbage });
  expect(result).toEqual({
    kind: 'model-unavailable',
    diagnostics: {
      detail: { owner: 'model-unavailable', reason: 'json' },
      analysisTiming: failedTiming('json'),
    },
    body: null,
  });
  expect(render).not.toHaveBeenCalled();
  render.mockRestore();
});

test('does not invoke the model or renderer without a key or with invalid config', async () => {
  const { review } = await fixture();
  const render = vi.spyOn(reportingModule, 'renderDecisionBrief');
  await expect(reviewPacket({ ...review, apiKey: null })).resolves.toEqual({
    kind: 'model-unavailable',
    diagnostics: { detail: { owner: 'model-unavailable', reason: 'no-key' } },
    body: null,
  });
  await expect(
    reviewPacket({
      ...review,
      config: { ok: false, error: { file: 'x', category: 'json', field: '$' } },
    }),
  ).resolves.toEqual({
    kind: 'internal-failure',
    diagnostics: { detail: { owner: 'assessment', reason: 'config' } },
    body: null,
  });
  expect(render).not.toHaveBeenCalled();
  render.mockRestore();
});

test('turns a renderer failure into a status-only failure with no body', async () => {
  const { review, complete } = await fixture();
  const render = vi
    .spyOn(reportingModule, 'renderDecisionBrief')
    .mockReturnValueOnce({ ok: false, category: 'content' });
  const result = await reviewPacket({ ...review, model: complete });
  expect(result).toEqual({
    kind: 'internal-failure',
    diagnostics: {
      detail: { owner: 'assessment', reason: 'render-rejected' },
      analysisTiming: timingOf('validated'),
    },
    body: null,
  });
  render.mockRestore();
});

test('turns a renderer exception into a status-only failure with no body', async () => {
  const { review, complete } = await fixture();
  const render = vi.spyOn(reportingModule, 'renderDecisionBrief').mockImplementationOnce(() => {
    throw new Error(sentinel);
  });
  const result = await reviewPacket({ ...review, model: complete });
  expect(result).toEqual({
    kind: 'internal-failure',
    diagnostics: {
      detail: { owner: 'assessment', reason: 'render-exception' },
      analysisTiming: timingOf('validated'),
    },
    body: null,
  });
  expect(JSON.stringify(result)).not.toContain(sentinel);
  render.mockRestore();
});

test('hands the renderer the packet binding, the signal attempts, and a UTC timestamp', async () => {
  const { review, complete } = await fixture();
  const render = vi.spyOn(reportingModule, 'renderDecisionBrief');
  await reviewPacket({ ...review, model: complete });
  expect(render).toHaveBeenCalledOnce();
  expect(render.mock.calls[0][0]).toMatchObject({
    binding: review.packet.binding,
    signalBinding: review.packet.binding,
    signalAttempts: review.signalAttempts,
    generatedAt: new Date(review.evaluatedAt).toISOString(),
    analysisUnavailable: false,
  });
  expect(review.signalAttempts.length).toBeGreaterThan(0);
  render.mockRestore();
});

test('invalid config never reaches model analysis', async () => {
  const { review, complete } = await fixture();
  const analyze = vi.fn(complete.analyze);
  await expect(
    reviewPacket({
      ...review,
      config: { ok: false, error: { file: 'x', category: 'json', field: '$' } },
      model: { now: complete.now, analyze },
    }),
  ).resolves.toEqual({
    kind: 'internal-failure',
    diagnostics: { detail: { owner: 'assessment', reason: 'config' } },
    body: null,
  });
  expect(analyze).not.toHaveBeenCalled();
});

test('a stopped research stage makes the status and the comment incomplete, with no unit gap', async () => {
  const { review, complete } = await fixture();
  const whole = await reviewPacket({ ...review, model: complete });
  expect(whole.kind).toBe('complete');
  expect(whole.body).toContain('Required evidence: Complete.');
  const unavailableStages = [{ stage: 'advisories', reason: 'timeout' }] as const;
  const result = await reviewPacket({ ...review, unavailableStages, model: complete });
  expect(result.kind).toBe('incomplete-evidence');
  expect(result.body).toContain('Required evidence: Incomplete.');
  // The stop is the next action, before any follow-up and never "merge".
  expect(result.body).toContain(
    '**Next action:** Advisory research did not finish (timed out). Rerun CI later.\n',
  );
});

test('names an oversized brief as a budget gap, and no other renderer failure', async () => {
  const { review, complete } = await fixture();
  const render = vi.spyOn(reportingModule, 'renderDecisionBrief');
  render.mockReturnValueOnce({ ok: false, category: 'size' });
  await expect(reviewPacket({ ...review, model: complete })).resolves.toEqual({
    kind: 'internal-failure',
    diagnostics: {
      detail: { owner: 'assessment', reason: 'render-size' },
      analysisTiming: timingOf('validated'),
    },
    body: null,
    gaps: [{ source: 'brief', reason: 'budget' }],
  });
  for (const category of ['input', 'reference', 'content'] as const) {
    render.mockReturnValueOnce({ ok: false, category });
    await expect(reviewPacket({ ...review, model: complete })).resolves.toEqual({
      kind: 'internal-failure',
      diagnostics: {
        detail: { owner: 'assessment', reason: 'render-rejected' },
        analysisTiming: timingOf('validated'),
      },
      body: null,
    });
  }
  render.mockRestore();
});

test.each([
  ['an unresolved unit', { counts: { unresolvedUnits: 1 } }],
  ['an inventory gap', { inventoryGaps: [{ ecosystem: 'npm' }] }],
])('is not complete with a do-not-merge verdict and %s', async (_label, change) => {
  const { review, complete } = await fixture();
  const actual =
    await vi.importActual<typeof import('./analysis/batches.js')>('./analysis/batches.js');
  vi.mocked(batchesModule.analyzeDecisionUnits).mockImplementationOnce(async (...args) => {
    const real = await actual.analyzeDecisionUnits(...args);
    if (!real.ok) return real;
    return {
      ...real,
      coverage: {
        ...real.coverage,
        // The verdict alone says "advice", which used to be read as a finished review.
        outcome: { kind: 'advice', verdict: 'do_not_merge' },
        inventoryGaps:
          'inventoryGaps' in change ? change.inventoryGaps : real.coverage.inventoryGaps,
        counts: {
          ...real.coverage.counts,
          ...('counts' in change ? change.counts : {}),
        },
      },
    } as never;
  });
  const result = await assessReviewPacket({ ...review, model: complete });
  expect(result.kind).toBe('incomplete-evidence');
});

test('is complete with a do-not-merge verdict when nothing is unresolved and nothing is missing', async () => {
  const { review, complete } = await fixture();
  const actual =
    await vi.importActual<typeof import('./analysis/batches.js')>('./analysis/batches.js');
  vi.mocked(batchesModule.analyzeDecisionUnits).mockImplementationOnce(async (...args) => {
    const real = await actual.analyzeDecisionUnits(...args);
    if (!real.ok) return real;
    return {
      ...real,
      coverage: {
        ...real.coverage,
        outcome: { kind: 'advice', verdict: 'do_not_merge' },
        inventoryGaps: [],
        counts: { ...real.coverage.counts, unresolvedUnits: 0 },
      },
    } as never;
  });
  const result = await assessReviewPacket({ ...review, model: complete });
  expect(result.kind).toBe('complete');
});

test('is not complete with a do-not-merge verdict and a gap in one unit', async () => {
  const { review, complete } = await fixture();
  const actual =
    await vi.importActual<typeof import('./analysis/batches.js')>('./analysis/batches.js');
  vi.mocked(batchesModule.analyzeDecisionUnits).mockImplementationOnce(async (...args) => {
    const real = await actual.analyzeDecisionUnits(...args);
    if (!real.ok) return real;
    const assessments = real.coverage.policyProvenance.assessments;
    return {
      ...real,
      coverage: {
        ...real.coverage,
        outcome: { kind: 'advice', verdict: 'do_not_merge' },
        inventoryGaps: [],
        counts: { ...real.coverage.counts, unresolvedUnits: 0 },
        policyProvenance: {
          ...real.coverage.policyProvenance,
          assessments: {
            ...assessments,
            units: assessments.units.map((unit, index) =>
              index === 0 ? { ...unit, gaps: [{ category: 'vulnerability' }] } : unit,
            ),
          },
        },
      },
    } as never;
  });
  const result = await assessReviewPacket({ ...review, model: complete });
  expect(result.kind).toBe('incomplete-evidence');
});

type FailedModel = NonNullable<Parameters<typeof reviewPacket>[0]['model']>;
/** A model seam whose every batch fails with the category the caller picks for that call. */
function failingModel(category: (call: number) => string): FailedModel {
  let call = 0;
  return {
    now: () => 0,
    analyze: (async (batch: { batchId: string; unitIds: readonly string[] }) => {
      const picked = category(call++);
      return {
        kind: 'failed',
        category: picked,
        attempted: true,
        batchId: batch.batchId,
        unitIds: batch.unitIds,
        diagnostics: { provider: 'mistral' },
      };
    }) as never,
  };
}

test.each([...MODEL_FAILURE_CATEGORIES])(
  'names the %s category as the fixed reason for an unavailable analysis',
  async (category) => {
    const { review } = await fixture();
    const result = await reviewPacket({ ...review, model: failingModel(() => category) });
    expect(result).toEqual({
      kind: 'model-unavailable',
      diagnostics: {
        detail: { owner: 'model-unavailable', reason: category },
        analysisTiming: failedTiming(category),
      },
      body: null,
    });
    const assessed = await assessReviewPacket({ ...review, model: failingModel(() => category) });
    expect(assessed).toEqual({
      kind: 'model-unavailable',
      diagnostics: {
        detail: { owner: 'model-unavailable', reason: category },
        analysisTiming: failedTiming(category),
      },
    });
  },
);

test('reports a category outside the closed list as unknown, never as the raw text', async () => {
  const { review } = await fixture();
  const raw = 'RAW_PROVIDER_TEXT sentinel-model-key';
  const result = await reviewPacket({ ...review, model: failingModel(() => raw) });
  expect(result).toEqual({
    kind: 'model-unavailable',
    diagnostics: {
      detail: { owner: 'model-unavailable', reason: 'unknown' },
      analysisTiming: failedTiming('unknown'),
    },
    body: null,
  });
  expect(JSON.stringify(result)).not.toContain('RAW_PROVIDER_TEXT');
  expect(JSON.stringify(result)).not.toContain(sentinel);
});

test('reports the first unit in inventory order, not the alphabetically first category', async () => {
  const { analysisScenario } = await import('../tests/parity/analysis.js');
  const { scenario, input } = await analysisScenario({ inventory: { children: 20 } });
  if (!scenario.packet.ok) throw new Error('fixture packet');
  const calls: string[] = [];
  const picked = (call: number) => {
    const category = call === 0 ? 'transport' : 'deadline';
    calls.push(category);
    return category;
  };
  const result = await assessReviewPacket({
    packet: scenario.packet.packet,
    config: input.config,
    apiKey: sentinel,
    unavailableStages: [],
    evaluatedAt: input.evaluatedAt,
    deadlineMs: 700_000,
    model: failingModel(picked),
  });
  // At least two batches ran with different categories; the first batch holds the first unit.
  expect(new Set(calls).size).toBeGreaterThan(1);
  expect(result).toEqual({
    kind: 'model-unavailable',
    diagnostics: {
      detail: { owner: 'model-unavailable', reason: 'transport' },
      analysisTiming: {
        callsDispatched: 2,
        callDurationsMs: [0, 0],
        callOutcomes: ['transport', 'deadline'],
        retryCalls: 0,
        maxSplitDepth: 0,
      },
    },
  });
});

test('copies unequal M2 durations in wave order after reordered completion', async () => {
  const { analysisDocument, analysisScenario } = await import('../tests/parity/analysis.js');
  // Together the units are over the request cap, so they take two calls.
  const { scenario, input } = await analysisScenario({ inventory: { children: 15 } });
  if (!scenario.packet.ok) throw new Error('fixture packet');
  type Batch = Parameters<typeof analyzeMistralBatch>[0];
  let time = 0.4;
  const gates: Array<() => void> = [];
  const result = reviewPacket({
    packet: scenario.packet.packet,
    config: input.config,
    apiKey: sentinel,
    unavailableStages: [],
    evaluatedAt: input.evaluatedAt,
    deadlineMs: 700_000,
    signalAttempts: scenario.result.attempts,
    model: {
      now: () => time,
      analyze: (async (batch: Batch, options: Parameters<typeof analyzeMistralBatch>[1]) => {
        await new Promise<void>((resolve) => gates.push(resolve));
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
      }) as typeof analyzeMistralBatch,
    },
  });
  while (gates.length < 2) await new Promise((resolve) => setTimeout(resolve, 0));
  // The second call settles first, but M2 diagnostics remain in wave order.
  time = 13.3;
  gates[1]!();
  await new Promise((resolve) => setTimeout(resolve, 0));
  time = 50;
  gates[0]!();
  await expect(result).resolves.toMatchObject({
    diagnostics: {
      analysisTiming: {
        callsDispatched: 2,
        callDurationsMs: [49, 12],
        callOutcomes: ['validated', 'validated'],
        retryCalls: 0,
        maxSplitDepth: 0,
      },
    },
  });
});

test('carries an assessment reason only on an internal failure', async () => {
  const { review, complete } = await fixture();
  const done = await reviewPacket({ ...review, model: complete });
  expect(done).toHaveProperty('diagnostics.analysisTiming');
  expect(done).not.toHaveProperty('diagnostics.detail');
  const invalid = await reviewPacket({
    ...review,
    config: { ok: false, error: { file: 'x', category: 'json', field: '$' } },
  });
  expect(invalid).toMatchObject({
    kind: 'internal-failure',
    diagnostics: { detail: { owner: 'assessment', reason: 'config' } },
  });
});

test('the closed reason list covers every category M1 can report', () => {
  // A compile-time check: a new MistralCategory missing from the list fails `npm run check`.
  const covered: [Exclude<MistralCategory, (typeof MODEL_FAILURE_CATEGORIES)[number]>] extends [
    never,
  ]
    ? true
    : false = true;
  expect(covered).toBe(true);
});

test('the closed reason list is exactly the vocabulary the spec names', () => {
  // A literal copy of spec item 1, so removing or adding a reason is a deliberate, reviewed edit.
  expect([...MODEL_FAILURE_CATEGORIES]).toEqual([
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
  ]);
  expect(modelUnavailableReason('call_budget')).toBe('call_budget');
  expect(modelUnavailableReason('http')).toBe('unknown');
});

// Rejected-reply retry (#622), end to end through the real M1 validator and T5 coverage.
type Batch = Parameters<typeof analyzeMistralBatch>[0];
type Document = ReturnType<typeof import('../tests/parity/analysis.js').analysisDocument>;
type Analysis = Extract<
  Awaited<ReturnType<typeof batchesModule.analyzeDecisionUnits>>,
  { ok: true }
>;
type Reply =
  | 'valid'
  | 'repairable'
  | 'json'
  | 'schema'
  | 'reference'
  | 'policy'
  | 'envelope'
  | 'http-server';

/**
 * Cites one upstream source in the first row that has one. A `repairable` reply names the other
 * side; a `reference` reply also cites it under a category it does not have, which nothing repairs.
 */
async function citing(batch: Batch, document: Document, reply: Reply) {
  const { preparedSnapshot } = await import('./analysis/contract.js');
  const snapshot = preparedSnapshot(batch)!;
  for (const unit of snapshot.units)
    for (const member of snapshot.members.filter(({ id }) => unit.value.memberIds.includes(id)))
      for (const source of snapshot.sources) {
        const { provenance } = source.value;
        if (provenance.kind !== 'upstream') continue;
        if (!member.value.evidence.upstream.sourceIds.includes(source.id)) continue;
        const sides = provenance.subjects.filter((subject) => subject.memberId === member.id);
        if (sides.length !== 1) continue;
        const other = sides[0].side === 'head' ? 'base' : 'head';
        const right = {
          kind: 'source',
          sourceId: source.alias,
          memberId: member.alias,
          side: sides[0].side,
          category: 'upstream',
        };
        const { references } = document.assessments.find(
          (row) => row.unitId === unit.alias,
        )!.reason;
        if (reply === 'repairable' || reply === 'reference')
          references.push({ ...right, side: other });
        else references.push(right);
        if (reply === 'reference') references.push({ ...right, category: 'malware' });
        return document;
      }
  throw new Error('fixture has no one-sided upstream source');
}

/** Builds the reply M1 settles as `reply`; every one but the HTTP failure is a complete reply. */
async function replyFor(reply: Reply, batch: Batch): Promise<Response> {
  const { analysisDocument } = await import('../tests/parity/analysis.js');
  if (reply === 'http-server') return new Response('{}', { status: 503 });
  const document = await citing(batch, analysisDocument(batch), reply);
  if (reply === 'schema') delete (document.assessments[0] as { reason?: unknown }).reason;
  // Follow-ups that do not match the verdict.
  if (reply === 'policy') {
    const row = document.assessments[0];
    row.followups = row.followups.length
      ? []
      : [{ description: 'An unexpected follow-up.', blocking: false, references: [] }];
  }
  return Response.json({
    choices: [
      {
        index: 0,
        finish_reason: reply === 'envelope' ? 'model_length' : 'stop',
        message: {
          role: 'assistant',
          content: reply === 'json' ? 'not json' : JSON.stringify(document),
        },
      },
    ],
  });
}

/** Two batches of a PR that can be `complete`; the first gets `replies` in turn, the other is valid. */
async function assessReplies(replies: readonly Reply[], settings?: Record<string, number>) {
  const { analysisScenario } = await import('../tests/parity/analysis.js');
  const { atSettings } = await import('../tests/support/settings.js');
  const { scenario, input } = await analysisScenario({
    inventory: { children: 12, anchorUnchanged: true },
    ...(settings ? { settings } : {}),
  });
  if (!scenario.packet.ok) throw new Error('fixture packet');
  const packet = scenario.packet.packet;
  const calls: number[] = [];
  const run = () =>
    reviewPacket({
      packet,
      config: input.config,
      apiKey: sentinel,
      unavailableStages: [],
      evaluatedAt: input.evaluatedAt,
      deadlineMs: 700_000,
      signalAttempts: scenario.result.attempts,
      model: {
        now: () => 0,
        analyze: ((batch: Batch, options: Parameters<typeof analyzeMistralBatch>[1]) => {
          const first = input.unitIds.indexOf(batch.unitIds[0]);
          const attempt = calls.filter((call) => call === first).length;
          calls.push(first);
          return analyzeMistralBatch(batch, options, {
            now: () => 0,
            fetch: () => replyFor(first === 0 ? (replies[attempt] ?? 'valid') : 'valid', batch),
          });
        }) as typeof analyzeMistralBatch,
      },
    });
  vi.mocked(batchesModule.analyzeDecisionUnits).mockClear();
  const result = await (settings
    ? atSettings(settings, run, { analysis: { provider: 'mistral', model: 'synthetic-model' } })
    : run());
  const analysis = await vi.mocked(batchesModule.analyzeDecisionUnits).mock.results[0].value;
  if (!analysis.ok) throw new Error('fixture failed');
  // Batch ids cover the run's settings, so runs at different settings compare without them.
  const records = (analysis as Analysis).records.map(({ batchId, ...record }) => {
    expect(batchId).not.toBeNull();
    return record;
  });
  expect(records.map((record) => record.unitId)).toEqual(input.unitIds);
  return { result, calls, records, unitIds: input.unitIds };
}

test('a reply whose only mistake is a swapped side is used without a retry', async () => {
  const { result, calls, records } = await assessReplies(['repairable']);
  expect(calls).toEqual([0, 8]);
  expect(records.every((record) => record.state.state === 'assessed')).toBe(true);
  expect(result.kind).toBe('complete');
  expect(result.body).toContain('(new version)');
});

test('a reply rejected for one wrong-category citation recovers, and the review is complete', async () => {
  const { result, calls, records, unitIds } = await assessReplies(['reference', 'valid']);
  expect(calls).toEqual([0, 8, 0]);
  expect(unitIds.length).toBeGreaterThan(8);
  expect(records.every((record) => record.state.state === 'assessed')).toBe(true);
  expect(result.kind).toBe('complete');
  expect(result.body).toContain('Required evidence: Complete.');
  expect(result.diagnostics?.analysisTiming).toEqual({
    ...timingOf('reference', 'validated', 'validated'),
    retryCalls: 1,
  });
});

const RETRIED = ['json', 'schema', 'reference', 'policy'];
const REPLIES = [...RETRIED, 'envelope', 'http-server'] as Reply[];
test.each(REPLIES)(
  'after a first reply that ended as %s, only a validated second reply assesses its units',
  async (first) => {
    // A cap of two calls leaves none for a retry, so these are the records without this feature.
    const without = await assessReplies([first], { 'limits.analysis.maxCalls': 2 });
    expect(without.calls).toEqual([0, 8]);
    for (const second of ['valid', ...REPLIES] as Reply[]) {
      const { result, calls, records } = await assessReplies([first, second]);
      const recovered = RETRIED.includes(first) && second === 'valid';
      expect(calls).toEqual(RETRIED.includes(first) ? [0, 8, 0] : [0, 8]);
      expect(result.kind).toBe(recovered ? 'complete' : 'incomplete-evidence');
      expect(records.slice(8)).toEqual(without.records.slice(8));
      if (recovered)
        expect(records.every((record) => record.state.state === 'assessed')).toBe(true);
      else expect(records.slice(0, 8)).toEqual(without.records.slice(0, 8));
    }
    expect(without.records.slice(0, 8).every((record) => record.category === first)).toBe(true);
  },
);

test('a valid retry that explains one of two holds leaves the other visible', async () => {
  const { analysisDocument, analysisScenario } = await import('../tests/parity/analysis.js');
  const { scenario, input } = await analysisScenario({ mode: 'malware-twice' });
  if (!scenario.packet.ok) throw new Error('fixture packet');
  let calls = 0;
  const result = await reviewPacket({
    packet: scenario.packet.packet,
    config: input.config,
    apiKey: sentinel,
    unavailableStages: [],
    evaluatedAt: input.evaluatedAt,
    deadlineMs: 700_000,
    signalAttempts: scenario.result.attempts,
    model: {
      now: () => 0,
      analyze: ((batch: Batch, options: Parameters<typeof analyzeMistralBatch>[1]) =>
        analyzeMistralBatch(batch, options, {
          now: () => 0,
          fetch: async () => {
            const document = analysisDocument(batch);
            const blockers = document.assessments.flatMap((row) => row.blockers);
            expect(blockers).toHaveLength(1);
            return Response.json({
              choices: [
                {
                  index: 0,
                  finish_reason: 'stop',
                  message: {
                    role: 'assistant',
                    content: calls++ ? JSON.stringify(document) : 'not json',
                  },
                },
              ],
            });
          },
        })) as typeof analyzeMistralBatch,
    },
  });
  expect(calls).toBe(2);
  expect(result.diagnostics?.analysisTiming?.callOutcomes).toEqual(['json', 'validated']);
  // Both holds are listed as reasons not to merge; the model explained only one of them.
  const reasons = result.body!.split('## Reasons not to merge')[1].split('\n## ')[0];
  expect(reasons).toContain('GHSA-mmmm-nnnn-pppp');
  expect(reasons).toContain('GHSA-qqqq-rrrr-vvvv');
  expect(reasons.match(/Impact: this finding requires a hold\./g)).toHaveLength(1);
  expect(reasons.match(/Impact: The proposed change needs remediation\./g)).toHaveLength(1);
});

test('ties the record on an assessment and review result to its kind, at compile time', () => {
  type Part<T, All = T> = T extends unknown
    ? Pick<T & All, keyof All & ('kind' | 'diagnostics')>
    : never;
  const assessed = (result: Part<AssessmentResult>) => result;
  const reviewed = (result: Part<ReviewResult>) => result;
  const model = { owner: 'model-unavailable', reason: 'json' } as const;
  const failure = { owner: 'assessment', reason: 'config' } as const;
  const analysisTiming = timingOf('validated');
  for (const kind of ['complete', 'incomplete-evidence'] as const) {
    assessed({ kind, diagnostics: { analysisTiming } });
    // @ts-expect-error -- its timing is required
    assessed({ kind, diagnostics: {} });
    // @ts-expect-error -- so is the record that holds it
    assessed({ kind });
    // @ts-expect-error -- no detail belongs to this kind
    assessed({ kind, diagnostics: { analysisTiming, detail: failure } });
    reviewed({ kind });
    // @ts-expect-error -- no detail belongs to this kind
    reviewed({ kind, diagnostics: { detail: failure } });
  }
  assessed({ kind: 'model-unavailable', diagnostics: { detail: model } });
  reviewed({ kind: 'model-unavailable', diagnostics: { detail: model } });
  // @ts-expect-error -- its reason is required
  assessed({ kind: 'model-unavailable', diagnostics: {} });
  // @ts-expect-error -- its reason is required
  reviewed({ kind: 'model-unavailable', diagnostics: {} });
  // @ts-expect-error -- another owner's detail
  assessed({ kind: 'model-unavailable', diagnostics: { detail: failure } });
  // @ts-expect-error -- another owner's detail
  reviewed({ kind: 'model-unavailable', diagnostics: { detail: failure } });
  assessed({ kind: 'internal-failure', diagnostics: { detail: failure } });
  reviewed({ kind: 'internal-failure', diagnostics: { detail: failure } });
  // @ts-expect-error -- its reason is required
  assessed({ kind: 'internal-failure', diagnostics: {} });
  // @ts-expect-error -- its reason is required
  reviewed({ kind: 'internal-failure', diagnostics: {} });
  // @ts-expect-error -- another owner's detail
  assessed({ kind: 'internal-failure', diagnostics: { detail: model } });
  // @ts-expect-error -- another owner's detail
  reviewed({ kind: 'internal-failure', diagnostics: { detail: model } });
});
