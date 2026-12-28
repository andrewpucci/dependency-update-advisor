import { expect, test } from 'vite-plus/test';
import { parse } from 'smol-toml';
import { parse as parseYaml } from 'yaml';
import {
  craftedEnvelope,
  costRatio,
  leastSquares,
  liveEnvelope,
  packumentMinTokensPerByte,
  publishTimeInvocationLine,
  publishTimeCharge,
  publishTimeLines,
  publishTimeResults,
  publishTimeStop,
  roundUpCost,
  workUnitCost,
  workUnitCostAt,
  CLAIM_SHAPES,
  COUNTERS,
  claimLine,
  combineInvocations,
  confirmedMinimum,
  CONFIRMING_RUNS,
  dependabotDocument,
  doublingRatios,
  doublingSizes,
  entryCount,
  filled,
  fitExponent,
  harmFit,
  jsonDocument,
  npmBudgetFindingId,
  npmProject,
  reportsBudget,
  roundUpSignificant,
  smallestPassing,
  summarizeCounts,
  timingSummary,
  tomlDocument,
  uvProject,
  workflowDocument,
  WORKFLOW_PARSE_SHAPES,
  workflowParseDocument,
} from '../../scripts/probe-parse-cost/core.js';

test('entries are counted as the JSON readers count them: each property or element', () => {
  expect(entryCount('x')).toBe(0);
  expect(entryCount([])).toBe(0);
  expect(entryCount({ a: [1, 2], b: {} })).toBe(4);
});

test('a filled document repeats its unit as many times as fits, and never passes the budget', () => {
  expect(filled('[', 'a,', ']', 8)).toBe('[a,a,a,]');
  expect(() => filled('[', 'a,', ']', 3)).toThrow();
  const numbers = jsonDocument('numbers', 1000);
  expect(entryCount(JSON.parse(numbers))).toBe(Math.floor((1000 - 3) / 2) + 1);
  for (const shape of ['flat', 'objects'] as const) {
    const text = jsonDocument(shape, 1000);
    expect(text.length).toBeLessThanOrEqual(1000);
    expect(text.length).toBeGreaterThan(1000 - 3);
    expect(entryCount(JSON.parse(text))).toBe(Math.floor((1000 - 3) / 3) + 1);
  }
  for (const shape of ['integers', 'tables'] as const) {
    const text = tomlDocument(shape, 1000);
    expect(text.length).toBeLessThanOrEqual(1000);
    expect(Array.isArray(parse(text).a)).toBe(true);
  }
});

test('the YAML documents parse, and each fills its budget with one kind of unit', () => {
  const nodes = parseYaml(workflowDocument('nodes', 1000)) as { jobs: object; x: string[] };
  expect(nodes.jobs).toEqual({});
  expect(nodes.x.length).toBeGreaterThan(400);
  const aliases = parseYaml(workflowDocument('aliases', 1000), { maxAliasCount: -1 }) as {
    y: string[];
  };
  expect(aliases.y.every((value) => value === 'a')).toBe(true);
  const uses = parseYaml(workflowDocument('occurrences', 1000)) as {
    jobs: { j: { steps: { uses: string }[] } };
  };
  expect(uses.jobs.j.steps.every((step) => step.uses === 'a/b@c')).toBe(true);
  for (const shape of ['nodes', 'updates', 'roots'] as const) {
    const text = dependabotDocument(shape, 1000);
    expect(text.length).toBeLessThanOrEqual(1000);
    expect((parseYaml(text) as { version: number }).version).toBe(2);
  }
  const roots = parseYaml(dependabotDocument('roots', 1000)) as {
    updates: { directories: string[] }[];
  };
  const directories = roots.updates[0]?.directories ?? [];
  expect(new Set(directories).size).toBe(directories.length);
});

test('a graph project differs between sides only in its last version and fits its budget', () => {
  for (const shape of ['chain', 'star'] as const) {
    const base = uvProject(shape, 4000, '1');
    const head = uvProject(shape, 4000, '2');
    expect(base.lock.length).toBeLessThanOrEqual(4000);
    expect(base.packages).toBe(head.packages);
    expect(base.lock).not.toBe(head.lock);
    expect(base.manifest).toBe(head.manifest);
    expect((parse(base.lock).package as unknown[]).length).toBe(base.packages + 1);
    const npm = npmProject(shape, 4000, '1.0.0', 'sha512-x');
    expect(npm.lock.length).toBeLessThanOrEqual(4000);
    expect(Object.keys(JSON.parse(npm.lock).packages)).toHaveLength(npm.packages + 1);
  }
});

test('the smallest passing value is found by doubling and bisection', async () => {
  expect(await smallestPassing((value) => value >= 37, 1000)).toBe(37);
  expect(await smallestPassing((value) => value >= 1, 1000)).toBe(1);
  expect(await smallestPassing((value) => value >= 1000, 1000)).toBe(1000);
  expect(await smallestPassing(() => false, 1000)).toBeNull();
});

test('the parse-peak minimum steps up from a lucky bisection until every run completes', async () => {
  // 39 completes every other run, as a heap-limited read does near its threshold; 40 always does.
  let calls = 0;
  const runsAt = new Map<number, number>();
  const completes = async (value: number) => {
    calls += 1;
    runsAt.set(value, (runsAt.get(value) ?? 0) + 1);
    return value >= 40 || (value === 39 && calls % 2 === 1);
  };
  expect(await confirmedMinimum(completes, 39, 100, CONFIRMING_RUNS, 3)).toEqual({
    value: 40,
    passedOver: [39],
  });
  expect(runsAt.get(40)).toBe(CONFIRMING_RUNS);
  expect(await confirmedMinimum(async (value) => value >= 40, 41, 100, 20, 3)).toEqual({
    value: 41,
    passedOver: [],
  });
  expect(await confirmedMinimum(async () => false, 98, 100, 20, 3)).toBeNull();
  // The limit itself is tried.
  expect(await confirmedMinimum(async (value) => value >= 100, 98, 100, 20, 3)).toEqual({
    value: 100,
    passedOver: [98, 99],
  });
});

test('claim lines have exactly the asked length', () => {
  for (const shape of CLAIM_SHAPES) expect(claimLine(shape, 100)).toHaveLength(100);
  expect(claimLine('bumps', 30).startsWith('Bumps a from 1 to 1')).toBe(true);
});

test('summaries give aggregates only', () => {
  expect(summarizeCounts([])).toEqual({ documents: 0, largest: 0 });
  expect(summarizeCounts([3, 9, 4])).toEqual({ documents: 3, largest: 9 });
  expect(timingSummary([3, 1, 2])).toEqual({ slowestMs: 3, medianMs: 2 });
  expect(() => timingSummary([])).toThrow();
  expect(doublingRatios([1, 2, 6])).toEqual([2, 3]);
});

test('doubling sizes halve below the cap and double above it', () => {
  expect(doublingSizes(1000, 2, 3)).toEqual([250, 500, 1000, 2000, 4000, 8000]);
  expect(doublingSizes(1001, 1, 0)).toEqual([500, 1001]);
});

test('a graph result reports budget only through a reason, a reason list or a budget finding', () => {
  expect(reportsBudget({ kind: 'unavailable', reason: 'budget' })).toBe(true);
  expect(() => reportsBudget({ kind: 'unavailable', reason: 'malformed' })).toThrow();
  expect(() => reportsBudget({ kind: 'roots' })).toThrow();
  expect(reportsBudget({ kind: 'inventory', changes: [] })).toBe(false);
  expect(reportsBudget({ kind: 'inventory', gaps: [{ reason: 'budget' }] })).toBe(true);
  expect(reportsBudget({ kind: 'inventory', coverage: { reasons: ['budget'] } })).toBe(true);
  expect(reportsBudget({ kind: 'inventory', notes: ['ran out of budget'] })).toBe(false);
  const finding = { memberId: 'm', id: npmBudgetFindingId('m') };
  expect(reportsBudget({ kind: 'inventory', findings: [finding] })).toBe(true);
  expect(npmBudgetFindingId('m')).not.toBe(npmBudgetFindingId('n'));
});

test('the counters are distinct', () => {
  expect(new Set(COUNTERS).size).toBe(COUNTERS.length);
});

test('invocations combine to the slowest run at each size, with their spread', () => {
  const point = (units: number, slowestMs: number, medianMs = 1) => ({
    counter: 'toml',
    shape: 'tables',
    bytes: units * 3,
    units,
    slowestMs,
    medianMs,
  });
  expect(
    combineInvocations([
      [point(10, 4), point(20, 8)],
      [point(10, 5, 2), point(20, 6)],
    ]),
  ).toEqual([
    { ...point(10, 5, 2), invocations: 2, spread: 1.25 },
    { ...point(20, 8), invocations: 2, spread: 8 / 6 },
  ]);
  expect(() => combineInvocations([[point(10, 4)], [point(11, 4)]])).toThrow(/different sizes/);
});

test('a harm fit rounds the cost up to 4 figures and the exponent up to 2 decimals, at least 1', () => {
  expect(roundUpSignificant(0.00191614, 4)).toBe(0.001917);
  expect(roundUpSignificant(0.001917, 4)).toBe(0.001917);
  // Doubling count, time times 2^1.3 each step: the fit recovers the exponent.
  const units = [1_000, 2_000, 4_000, 8_000];
  const slowest = units.map((count) => (count / 1_000) ** 1.3);
  expect(fitExponent(units, slowest)).toBeCloseTo(1.3, 10);
  const fit = harmFit(units, slowest, 240_000);
  expect(fit).toMatchObject({ count: 8_000, exponent: 1.3, msPerUnit: 0.001867 });
  // 6,000 ms is a quarter of the deadline on a runner 10 times slower.
  expect(fit.msPerUnit * 8_000 * (fit.harm / 8_000) ** 1.3).toBeLessThanOrEqual(6_000);
  expect(fit.msPerUnit * 8_000 * ((fit.harm + 1) / 8_000) ** 1.3).toBeGreaterThan(6_000);
  expect(fit.extrapolation).toBe(fit.harm / 8_000);
  // A fit below linear is taken as linear.
  expect(harmFit([1, 2, 4], [1, 1.5, 2.2], 240_000).exponent).toBe(1);
});

test('the parse-probe workflows fill their budget exactly, and only the refused forms fail', () => {
  for (const shape of Object.keys(
    WORKFLOW_PARSE_SHAPES,
  ) as (keyof typeof WORKFLOW_PARSE_SHAPES)[]) {
    // Maps nested as keys compose in time exponential in the depth, which the reader's depth cap
    // refuses before composition, so the deep shapes are parsed small here.
    const bytes = shape.startsWith('deep-') ? 40 : 1000;
    const text = workflowParseDocument(shape, bytes);
    expect(text.length, shape).toBe(bytes);
    expect(text.endsWith('\n'), shape).toBe(true);
    // `error` keeps every throw, but logs none of the warnings the ambiguous aliases and a
    // collection key raise on a green run (`silent` would drop the throws too).
    const parsed = () =>
      parseYaml(text, { maxAliasCount: -1, uniqueKeys: false, logLevel: 'error' });
    // The malformed shapes, and the aliases ending in a colon, which name no anchor.
    if (['brackets', 'commas', 'doc-ends', 'ambiguous-aliases'].includes(shape))
      expect(parsed, shape).toThrow();
    else expect((parsed() as { jobs: object }).jobs, shape).toBeDefined();
  }
  expect(workflowParseDocument('deep-sequences', 20)).toBe('jobs: {}\nx: [[[]]] \n');
  expect(() => workflowParseDocument('occurrences', 30)).toThrow('the byte budget holds no unit');
});

test('the packument rate is the lowest tokens per byte, rounded down to 4 significant figures', () => {
  expect(
    packumentMinTokensPerByte([
      { bytes: 1000, tokens: 150 },
      { bytes: 3, tokens: 1 },
      { bytes: 1_264_676, tokens: 174_767 },
    ]),
  ).toBe(0.1381);
  expect(packumentMinTokensPerByte([{ bytes: 823_570, tokens: 174_424 }])).toBe(0.2117);
  // An exact rate stays as it is, not one step down.
  expect(packumentMinTokensPerByte([{ bytes: 1000, tokens: 150 }])).toBe(0.15);
  expect(() => packumentMinTokensPerByte([])).toThrow();
  expect(() => packumentMinTokensPerByte([{ bytes: 0, tokens: 1 }])).toThrow();
});

test('the work unit costs c × (n ÷ N)^(k − 1) a unit at n, from its unrounded fit', () => {
  // 0.5 µs a unit at 10 units, the time growing as the count to the power 1.5.
  const units = [2.5, 5, 10];
  const slowest = units.map((count) => 0.0005 * 10 * (count / 10) ** 1.5);
  expect(workUnitCostAt(units, slowest, 40)).toBeCloseTo(0.001, 12);
  expect(workUnitCostAt(units, slowest, 10)).toBeCloseTo(0.0005, 12);
  expect(workUnitCostAt(units, slowest, 2.5)).toBeCloseTo(0.00025, 12);
  // Unrounded: a cost a unit of 0.00050001 ms stays as it is, not 0.0005001.
  expect(workUnitCostAt([1, 2], [0.00050001, 0.00100002], 2)).toBeCloseTo(0.00050001, 14);
  // A fit below linear is taken as linear, so the cost a unit does not fall with the count.
  expect(workUnitCostAt([1, 2, 4], [1, 1.5, 2.2], 40)).toBeCloseTo(0.55, 12);
});

test('the live costs: a least-squares slope, and an envelope over the measured cost a read', () => {
  const points = [
    { tokens: 1000, slowestMs: 2 },
    { tokens: 2000, slowestMs: 3 },
    { tokens: 4000, slowestMs: 6 },
  ];
  // The intercept, 0.5 ms, is neither 0 nor the measured cost a read, 1.5 ms.
  const fit = leastSquares(points);
  expect(fit.slopeMs).toBeCloseTo(19 / 14_000, 12);
  expect(fit.interceptMs).toBeCloseTo(0.5, 12);
  // The largest (time − r) ÷ tokens: (6 − 1.5) ÷ 4000.
  expect(liveEnvelope(points, 1.5)).toBeCloseTo(0.001125, 12);
  for (const point of points)
    expect(1.5 + liveEnvelope(points, 1.5) * point.tokens).toBeGreaterThanOrEqual(point.slowestMs);
  expect(() => liveEnvelope([], 1)).toThrow();
  expect(() => leastSquares([{ tokens: 1, slowestMs: 1 }])).toThrow();
});

test('degenerate live packuments are refused with a reason, not a bare negative or NaN cost', () => {
  // One token count has no slope: the fit would divide by a variance of 0.
  const same = [
    { tokens: 100, slowestMs: 2 },
    { tokens: 100, slowestMs: 3 },
  ];
  expect(() => leastSquares(same)).toThrow(/different token counts/);
  // But a repeated count among others, or equal times, is a valid flat fit.
  expect(
    leastSquares([
      { tokens: 100, slowestMs: 2 },
      { tokens: 100, slowestMs: 2 },
      { tokens: 200, slowestMs: 2 },
    ]).slopeMs,
  ).toBe(0);
  // A cost a read above every packument's time would make e negative.
  expect(() => liveEnvelope(same, 5)).toThrow(/faster than the cost a read/);
  // But one packument below r, from noise, is not refused, and one exactly at r gives e = 0.
  expect(
    liveEnvelope(
      [
        { tokens: 100, slowestMs: 1 },
        { tokens: 100, slowestMs: 6 },
      ],
      5,
    ),
  ).toBeCloseTo(0.01, 12);
  expect(liveEnvelope([{ tokens: 100, slowestMs: 5 }], 5)).toBe(0);
});

test('the crafted envelope: A from the token-dense points, B from every point, floored at 0', () => {
  const tokenDense = [
    { tokens: 100, bytes: 200, slowestMs: 0.02 },
    { tokens: 100, bytes: 100, slowestMs: 0.03 },
  ];
  const byteHeavy = [
    { tokens: 10, bytes: 1000, slowestMs: 0.103 },
    { tokens: 1, bytes: 1000, slowestMs: 0.0503 },
  ];
  const all = [...tokenDense, ...byteHeavy];
  const { tokenMs, byteMs } = craftedEnvelope(tokenDense, all);
  expect(tokenMs).toBeCloseTo(0.0003, 15);
  expect(byteMs).toBeCloseTo(0.0001, 15);
  for (const point of all)
    expect(tokenMs * point.tokens + byteMs * point.bytes).toBeGreaterThanOrEqual(
      point.slowestMs - 1e-15,
    );
  // Every byte paid for by A: B is 0, not negative.
  expect(craftedEnvelope(tokenDense, [{ tokens: 100, bytes: 200, slowestMs: 0.02 }]).byteMs).toBe(
    0,
  );
  expect(() => craftedEnvelope([], all)).toThrow();
});

test('costs round up to 4 figures with 0 kept, and a ratio comes from unrounded costs', () => {
  expect(roundUpCost(0)).toBe(0);
  expect(roundUpCost(0.00012341)).toBe(0.0001235);
  expect(() => roundUpCost(-1)).toThrow();
  // 0.16 ÷ 0.74800001 is 0.213903…, so 0.2140; over the cost rounded up first, 0.7481, it is 0.2139.
  expect(costRatio(0.16, 0.74800001)).toBe(0.214);
  expect(costRatio(0, 0.5)).toBe(0);
  expect(() => costRatio(1, 0)).toThrow();
});

/** One stub invocation of `measure.ts publish-times`: a value per point, at the given slowest runs. */
function probeInvocation(slowest: { r: number; dense: number; heavy: number; live: number }) {
  const point = (
    counter: string,
    shape: string,
    bytes: number,
    units: number,
    slowestMs: number,
  ) => ({
    node: 'v24',
    counter,
    shape,
    bytes,
    units,
    // As measure.ts prints them: the work unit's points are parsed whole, with no chunk size.
    ...(counter === 'research' ? {} : { chunkBytes: 65_536 }),
    slowestMs,
    medianMs: slowestMs / 2,
  });
  return [
    point('publish-times', 'empty packument', 60, 25, slowest.r),
    point('publish-times', 'numbers', 2000, 1000, slowest.dense),
    { ...point('publish-times', 'plain strings', 10_000, 40, slowest.heavy), chunkBytes: 1024 },
    point('publish-times', 'packument 1', 5000, 1000, slowest.live),
    point('publish-times', 'packument 2', 20_000, 4000, 4 * slowest.live + 0.5),
    // Superlinear and not exact to 4 figures, so each count's cost a unit differs.
    point('research', 'objects', 300, 100, 0.05),
    point('research', 'objects', 600, 200, 0.11),
    point('research', 'objects', 1200, 400, 0.2501),
  ];
}

const PROBE_OPTIONS = {
  shapes: ['numbers', 'plain strings'],
  tokenDense: ['numbers'],
  maxWork: 800,
  deadlineMs: 240_000,
};

test('the probe keeps every point at its slowest run across at least 3 invocations, not their median', () => {
  // The slowest runs are 4, 9 and 5: their median, 5, is not the slowest.
  const results = publishTimeResults(
    [
      probeInvocation({ r: 0.5, dense: 4, heavy: 1, live: 1 }),
      probeInvocation({ r: 0.5, dense: 9, heavy: 1, live: 1 }),
      probeInvocation({ r: 0.5, dense: 5, heavy: 1, live: 1 }),
    ],
    PROBE_OPTIONS,
  );
  expect(results.points.find((point) => point.shape === 'numbers')?.slowestMs).toBe(9);
  expect(results.crafted.tokenMs).toBe(0.009);
  expect(() =>
    publishTimeResults([probeInvocation({ r: 1, dense: 1, heavy: 1, live: 1 })], PROBE_OPTIONS),
  ).toThrow(/3 invocations/);
});

test('the probe results: r, the live and crafted envelopes, the work unit and every ratio', () => {
  const invocation = probeInvocation({ r: 0.5, dense: 4, heavy: 0.2, live: 1.5 });
  const results = publishTimeResults([invocation, invocation, invocation], PROBE_OPTIONS);
  expect(results.readMs).toBe(0.5);
  expect(results.live).toEqual([
    { position: 1, bytes: 5000, tokens: 1000, slowestMs: 1.5 },
    { position: 2, bytes: 20_000, tokens: 4000, slowestMs: 6.5 },
  ]);
  // The slope is (6.5 − 1.5) ÷ 3000, with an intercept of −1/6, neither 0 nor r. e is the larger
  // of (1.5 − 0.5) ÷ 1000 and (6.5 − 0.5) ÷ 4000.
  expect(results.liveCosts).toEqual({ slopeMs: 0.001667, envelopeMs: 0.0015 });
  // A from numbers, 4 ÷ 1000; B from the 1 KiB strings, (0.2 − 0.004 × 40) ÷ 10,000.
  expect(results.crafted).toEqual({ tokenMs: 0.004, byteMs: 0.000004 });
  // c = 0.2501 ÷ 400 = 0.00062525 at N = 400, with the fitted k = 1.16125 (unrounded), so
  // c × (n ÷ 400)^(k − 1) at 100 and 800 units.
  expect(results.workUnit).toMatchObject({
    units: [100, 200, 400],
    atLargestMs: 0.0006253,
    atSmallestMs: 0.0005,
    atMaxWorkMs: 0.0006992,
    maxWork: 800,
  });
  // Each ratio from unrounded costs, then rounded up.
  expect(results.ratios.tokenCost).toEqual({ largest: 6.398, smallest: 8, maxWork: 5.721 });
  expect(results.ratios.byteCost).toEqual({
    largest: 0.006398,
    smallest: 0.008,
    maxWork: 0.005721,
  });
  expect(results.ratios.liveEnvelope).toEqual({ largest: 2.4, smallest: 3, maxWork: 2.146 });
  expect(results.ratios.liveSlope).toEqual({ largest: 2.666, smallest: 3.334, maxWork: 2.384 });
  expect(results.shapes).toContainEqual({
    shape: 'plain strings',
    chunkBytes: 1024,
    bytes: 10_000,
    msPerToken: 0.005,
    msPerByte: 0.00002,
  });
});

test('the printer prints aggregates only: no field or shape a stub point could carry a name in', () => {
  const leaky = probeInvocation({ r: 0.5, dense: 4, heavy: 0.2, live: 1.5 }).map((point) => ({
    ...point,
    name: 'left-pad',
    url: 'https://registry.npmjs.org/left-pad',
  }));
  const lines = [
    publishTimeInvocationLine(leaky, PROBE_OPTIONS.shapes),
    ...publishTimeLines(publishTimeResults([leaky, leaky, leaky], PROBE_OPTIONS)),
  ];
  for (const line of lines) {
    expect(line).not.toMatch(/left-pad|registry\.npmjs/u);
    expect(() => JSON.parse(line)).not.toThrow();
  }
  const named = probeInvocation({ r: 0.5, dense: 4, heavy: 0.2, live: 1.5 }).map((point) =>
    point.shape === 'packument 1' ? { ...point, shape: 'left-pad' } : point,
  );
  expect(() => publishTimeResults([named, named, named], PROBE_OPTIONS)).toThrow(/unknown shape/);
  expect(() => publishTimeInvocationLine(named, PROBE_OPTIONS.shapes)).toThrow(/unknown shape/);
});

test('an invocation line keeps the timings of every point, from which its results recompute', () => {
  const invocation = probeInvocation({ r: 0.5, dense: 4, heavy: 0.2, live: 1.5 });
  const line = JSON.parse(publishTimeInvocationLine(invocation, PROBE_OPTIONS.shapes)) as {
    invocation: typeof invocation;
  };
  const { node: _node, ...first } = invocation[0]!;
  expect(line.invocation[0]).toEqual(first);
  expect(
    publishTimeResults([line.invocation, line.invocation, line.invocation], PROBE_OPTIONS),
  ).toEqual(publishTimeResults([invocation, invocation, invocation], PROBE_OPTIONS));
});

test('the printer prints every section of the results, a line each, in order', () => {
  const invocation = probeInvocation({ r: 0.5, dense: 4, heavy: 0.2, live: 1.5 });
  const results = publishTimeResults([invocation, invocation, invocation], PROBE_OPTIONS);
  const lines = publishTimeLines(results).map(
    (line) => JSON.parse(line) as Record<string, unknown>,
  );
  expect(lines.map((line) => Object.keys(line))).toEqual([
    ...results.points.map(() => ['point']),
    ...results.shapes.map(() => ['shape']),
    ['workUnit'],
    ['readMs'],
    ...results.live.map(() => ['packument']),
    ['liveCosts'],
    ['crafted'],
    ['ratios'],
  ]);
  expect(lines).toContainEqual({ ratios: results.ratios });
  expect(lines).toContainEqual({ workUnit: results.workUnit });
  expect(lines).toContainEqual({ crafted: results.crafted });
  expect(lines).toContainEqual({ liveCosts: results.liveCosts });
  expect(lines).toContainEqual({ readMs: results.readMs });
});

test('the probe refuses invocations that fed a point in different chunk sizes', () => {
  const invocation = probeInvocation({ r: 0.5, dense: 4, heavy: 0.2, live: 1.5 });
  const other = invocation.map((point) =>
    point.shape === 'plain strings' ? { ...point, chunkBytes: 65_536 } : point,
  );
  expect(() => publishTimeResults([invocation, invocation, other], PROBE_OPTIONS)).toThrow(
    /different chunk sizes/,
  );
});

test('the probe refuses a later invocation with more points than the first', () => {
  const invocation = probeInvocation({ r: 0.5, dense: 4, heavy: 0.2, live: 1.5 });
  const longer = [...invocation, { ...(invocation.at(-1) as (typeof invocation)[number]) }];
  for (const invocations of [
    [invocation, longer, invocation],
    [invocation, invocation, longer],
  ])
    expect(() => publishTimeResults(invocations, PROBE_OPTIONS)).toThrow(/different points/);
});

test('a publish-time point carries its chunk size and a work-unit point carries none', () => {
  const invocation = probeInvocation({ r: 0.5, dense: 4, heavy: 0.2, live: 1.5 });
  const results = publishTimeResults([invocation, invocation, invocation], PROBE_OPTIONS);
  expect(results.points.filter((point) => point.counter === 'research')).not.toContainEqual(
    expect.objectContaining({ chunkBytes: expect.anything() }),
  );
  const unchunked = invocation.map(({ chunkBytes: _chunkBytes, ...point }) => point);
  const chunked = invocation.map((point) => ({ ...point, chunkBytes: 65_536 }));
  for (const wrong of [unchunked, chunked])
    expect(() => publishTimeResults([wrong, wrong, wrong], PROBE_OPTIONS)).toThrow(/chunk size/);
});

test('live packuments keep their positions past 9, and a falling slope prints as 0', () => {
  // The larger packument reads faster: only noise can do that, and its slope prints as 0.
  const invocation = probeInvocation({ r: 0.5, dense: 4, heavy: 0.2, live: 1.5 }).map((point) =>
    point.shape === 'packument 2' ? { ...point, shape: 'packument 12', slowestMs: 1 } : point,
  );
  const results = publishTimeResults([invocation, invocation, invocation], PROBE_OPTIONS);
  expect(results.live.map((point) => point.position)).toEqual([1, 12]);
  expect(results.liveCosts.slopeMs).toBe(0);
  expect(results.ratios.liveSlope).toEqual({ largest: 0, smallest: 0, maxWork: 0 });
});

test('the publish-time charge: a token and a byte at A and B over c, a read at the slowest leftover', () => {
  // c = 0.4 ÷ 400 = 0.001 ms a unit, at a scale of 1,000 sub-units a unit.
  const results = {
    workUnit: { units: [100, 200, 400], slowestMs: [0.09, 0.19, 0.4] },
    ratios: { tokenCost: { largest: 0.3 }, byteCost: { largest: 0.02 } },
    points: [
      { counter: 'publish-times', shape: 'empty packument', bytes: 10, units: 5, slowestMs: 0.5 },
      { counter: 'publish-times', shape: 'packument 1', bytes: 100, units: 40, slowestMs: 1.2341 },
      // The work unit's own points are not publish-time reads.
      { counter: 'research', shape: 'objects', bytes: 999, units: 400, slowestMs: 0.4 },
    ],
  } as unknown as Parameters<typeof publishTimeCharge>[0];
  expect(workUnitCost(results.workUnit)).toBe(0.001);
  // ρ: the empty read leaves 500 − 1.5 − 0.2 = 498.3 units, the packument 1,234.1 − 12 − 2 =
  // 1,220.1, rounded up to 4 figures: 1,221 units (to nearest, 1,220). Taking ρ from the empty read alone, or counting
  // the work unit's points as reads, gives another value.
  const charge = publishTimeCharge(results, 1000);
  expect(charge).toEqual({ scale: 1000, token: 300, byte: 20, read: 1_221_000 });
  for (const point of results.points.filter((p) => p.counter === 'publish-times'))
    expect(
      (0.001 * (charge.read + charge.token * point.units + charge.byte * point.bytes)) /
        charge.scale,
    ).toBeGreaterThanOrEqual(point.slowestMs);
});

test('the reader stops where the work cap or the share comes first, and never past the probe', () => {
  // #523, criterion 9: a shape timed at three points, a charge at a scale of 1 (a read 2, a token 1,
  // a byte 0), and a share above the largest size.
  const series = [
    { bytes: 0, tokens: 0, slowestMs: 1 },
    { bytes: 270, tokens: 90, slowestMs: 10 },
    { bytes: 540, tokens: 180, slowestMs: 19 },
  ];
  const charge = { scale: 1, read: 2, token: 1, byte: 0 };
  // One read stops on the work cap of 137 at 135 tokens: 405 bytes and 1 + 135 × 0.1 = 14.5 ms.
  const one = publishTimeStop(series, charge, 137, 1000, 1, 1);
  expect(one.stop).toBe('work');
  expect(one.tokens).toBeCloseTo(135, 9);
  expect(one.bytes).toBeCloseTo(405, 9);
  expect(one.cpuMs).toBeCloseTo(14.5, 9);
  // With 3 reads, two empty ones (1 ms, charged 2 each) leave the third 131 tokens, 393 bytes and
  // 14.1 ms, so 16.1 ms in all: leaving out r for the other reads would give 14.1.
  const three = publishTimeStop(series, charge, 137, 1000, 3, 1);
  expect(three.tokens).toBeCloseTo(131, 9);
  expect(three.bytes).toBeCloseTo(393, 9);
  expect(three.readMs).toBeCloseTo(14.1, 9);
  expect(three.cpuMs).toBeCloseTo(16.1, 9);
  // A share inside the series stops the read there.
  expect(publishTimeStop(series, charge, 137, 300, 1, 1)).toMatchObject({
    stop: 'share',
    bytes: 300,
    tokens: 100,
    readMs: 11,
  });
  // With a cap of 185 the stop lies past 540 bytes, at 183 tokens: reported, not extrapolated.
  expect(() => publishTimeStop(series, charge, 185, 1000, 1, 1)).toThrow(/past the largest size/u);
  expect(() => publishTimeStop(series, charge, 1, 1000, 1, 1)).toThrow(/too little work/u);
});
