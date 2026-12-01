import { expect, test } from 'vite-plus/test';
import { parse } from 'smol-toml';
import { parse as parseYaml } from 'yaml';
import {
  craftedEnvelope,
  costRatio,
  leastSquares,
  liveEnvelope,
  packumentMinTokensPerByte,
  roundUpCost,
  workUnitCostAt,
  CLAIM_SHAPES,
  COUNTERS,
  claimLine,
  combineInvocations,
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
