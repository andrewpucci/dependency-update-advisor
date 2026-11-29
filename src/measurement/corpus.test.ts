import { expect, test } from 'vite-plus/test';
import { corpusRow, corpusTable, parseCorpus, summarizeCorpus, type CorpusRow } from './corpus.js';
import { createDemandRecorder } from './demand.js';

const GRAPHQL = 'https://api.github.com/graphql';

/** Runs a fake PR through the recorder: `rest` REST reads in research and GraphQL `costs`. */
async function fakePr(rest: number, costs: readonly unknown[], pre = 1) {
  const recorder = createDemandRecorder(() => 0);
  const queue = [...costs];
  const fetch = recorder.wrap(async (url) =>
    url === GRAPHQL
      ? new Response(JSON.stringify({ data: { rateLimit: { cost: queue.shift() } } }))
      : new Response('[]'),
  );
  for (let sent = 0; sent < pre; sent += 1) await fetch('https://api.github.com/repos/o/r', {});
  recorder.observe({ kind: 'stage-start', stage: 'advisories' });
  for (let sent = 0; sent < rest; sent += 1)
    await fetch(`https://api.github.com/advisories?n=${sent}`, {});
  for (let sent = 0; sent < costs.length; sent += 1)
    await fetch(GRAPHQL, { method: 'POST', body: '{}' });
  recorder.observe({ kind: 'stage-end', stage: 'advisories', outcome: 'enriched', reason: null });
  return recorder.report({}).github;
}

test('a corpus row splits REST and GraphQL and names the PR by its corpus position', async () => {
  const row = corpusRow(3, 10, true, await fakePr(4, [2, 5]));
  expect(row).toEqual({
    pr: 3,
    scale: 10,
    completed: true,
    githubRequests: 7,
    researchGithubRequests: 6,
    restRequests: 5,
    graphqlRequests: 2,
    graphqlPoints: 7,
    graphqlUnknownCost: 0,
    settings: {},
  });
});

test('a row with an unknown GraphQL cost keeps its known points and counts the unknown', async () => {
  const row = corpusRow(1, 10, true, await fakePr(0, [2, undefined, 10]));
  expect(row.graphqlPoints).toBe(12);
  expect(row.graphqlUnknownCost).toBe(1);
  const table = corpusTable(summarizeCorpus([row], 1, 556)).split('\n');
  expect(table[2]).toBe('| PR 1 | ×10 | 4 | 3 | 1 | 3 | 12 (+1 unknown) |');
});

const row = (
  pr: number,
  githubRequests: number,
  graphqlPoints: number,
  unknown = 0,
): CorpusRow => ({
  pr,
  scale: 10,
  completed: true,
  githubRequests,
  researchGithubRequests: githubRequests - 1,
  restRequests: githubRequests - 2,
  graphqlRequests: 2,
  graphqlPoints,
  graphqlUnknownCost: unknown,
  settings: {},
});

test('summarizes rows in corpus order with max, median, sum, and the baseline comparison', () => {
  const summary = summarizeCorpus([row(2, 600, 4), row(1, 100, 2), row(3, 50, 3)], 4, 556);
  expect(summary.prs).toBe('PR 1..4');
  expect(summary.rows.map((entry) => entry.pr)).toEqual([1, 2, 3]);
  expect(summary.missing).toEqual([4]);
  expect(summary.incomplete).toEqual([]);
  expect(summary.aggregates).toEqual({
    githubRequests: { max: 600, median: 100, sum: 750 },
    researchGithubRequests: { max: 599, median: 99, sum: 747 },
    restRequests: { max: 598, median: 98, sum: 744 },
    graphqlRequests: { max: 2, median: 2, sum: 6 },
    graphqlPoints: { max: 4, median: 3, sum: 9 },
    graphqlUnknownCost: 0,
  });
  expect(summary.baseline).toEqual({
    unit: 'total GitHub requests per PR',
    value: 556,
    compared: 3,
    max: 600,
    median: 100,
    maxRatio: 1.08,
    medianRatio: 0.18,
    above: 1,
  });
});

test('an even row count takes the mean of the middle two as its median', () => {
  const summary = summarizeCorpus([row(1, 10, 1), row(2, 20, 1)], 2, 556);
  expect(summary.aggregates.githubRequests.median).toBe(15);
});

test('unknown points leave max and median unknown and the sum as known plus the unknown count', () => {
  const summary = summarizeCorpus([row(1, 10, 4), row(2, 20, 8, 1)], 2, 556);
  expect(summary.aggregates.graphqlPoints).toEqual({ max: null, median: null, sum: 12 });
  expect(summary.aggregates.graphqlUnknownCost).toBe(1);
  const table = corpusTable(summary).split('\n');
  expect(table[3]).toBe('| PR 2 | ×10 | 20 | 19 | 18 | 2 | 8 (+1 unknown) |');
  expect(table[4]).toBe('| max |  | 20 | 19 | 18 | 2 | unknown |');
  expect(table[6]).toBe('| sum |  | 30 | 28 | 26 | 4 | 12 (+1 unknown) |');
});

test('rows whose research did not complete stay in the table but not in the statistics', () => {
  const floor = (entry: CorpusRow): CorpusRow => ({ ...entry, completed: false });
  const summary = summarizeCorpus(
    [row(1, 100, 2), floor(row(2, 900, 5, 1)), row(3, 300, 4), floor(row(4, 50, 1))],
    4,
    200,
  );
  expect(summary.rows.map((entry) => entry.pr)).toEqual([1, 2, 3, 4]);
  expect(summary.incomplete).toEqual([2, 4]);
  expect(summary.aggregates).toEqual({
    githubRequests: { max: 300, median: 200, sum: 400 },
    researchGithubRequests: { max: 299, median: 199, sum: 398 },
    restRequests: { max: 298, median: 198, sum: 396 },
    graphqlRequests: { max: 2, median: 2, sum: 4 },
    graphqlPoints: { max: 4, median: 3, sum: 6 },
    graphqlUnknownCost: 0,
  });
  expect(summary.baseline).toMatchObject({ compared: 2, max: 300, median: 200, above: 1 });
  const table = corpusTable(summary).split('\n');
  expect(table[3]).toBe('| PR 2 (floor) | ×10 | 900 | 899 | 898 | 2 | 5 (+1 unknown) |');
  expect(table[5]).toBe('| PR 4 (floor) | ×10 | 50 | 49 | 48 | 2 | 1 |');
  expect(table[6]).toBe('| max |  | 300 | 299 | 298 | 2 | 4 |');
  expect(table.slice(10)).toEqual([
    'Baseline: 200 total GitHub requests per PR; max 300 (1.5×), median 200 (1×), 1 of 2 completed PRs above.',
    'Settings: defaults.',
    '2 of 4 PRs did not complete research and are excluded from the statistics and baseline: PR 2, PR 4.',
  ]);
});

test('the table names PRs by position only, with the statistics and baseline after the rows', () => {
  const summary = summarizeCorpus([row(1, 100, 2), row(2, 600, 3, 1)], 3, 556);
  const table = corpusTable(summary).split('\n');
  expect(table[0]).toBe(
    '| PR | scale | GitHub | research GitHub | REST | GraphQL | GraphQL points |',
  );
  expect(table[2]).toBe('| PR 1 | ×10 | 100 | 99 | 98 | 2 | 2 |');
  expect(table[3]).toBe('| PR 2 | ×10 | 600 | 599 | 598 | 2 | 3 (+1 unknown) |');
  expect(table[4]).toBe('| max |  | 600 | 599 | 598 | 2 | unknown |');
  expect(table[5]).toBe('| median |  | 350 | 349 | 348 | 2 | unknown |');
  expect(table[6]).toBe('| sum |  | 700 | 698 | 696 | 4 | 5 (+1 unknown) |');
  expect(table.slice(8)).toEqual([
    'Baseline: 556 total GitHub requests per PR; max 600 (1.08×), median 350 (0.63×), 1 of 2 completed PRs above.',
    'Settings: defaults.',
    'No report: PR 3.',
    'GraphQL requests with unknown cost: 1.',
  ]);
});

test('the corpus file is a JSON array of distinct positive PR numbers', () => {
  expect(parseCorpus('[276, 123, 172]')).toEqual([276, 123, 172]);
  for (const bad of ['[]', '{"a":1}', '[1, 1]', '[0]', '[1.5]', '["7"]'])
    expect(() => parseCorpus(bad)).toThrow('MEASURE_CORPUS');
});

test('the summary and table name the adopter settings the run measured at', () => {
  const settings = {
    'limits.analysis.maxConcurrentCalls': 1,
    'limits.coverage.packetChanges': 160,
  };
  const summary = summarizeCorpus([row(1, 100, 2)], 1, 556, settings);
  expect(summary.settings).toEqual(settings);
  expect(corpusTable(summary).split('\n')).toContain(
    'Settings: limits.analysis.maxConcurrentCalls = 1, limits.coverage.packetChanges = 160.',
  );
  expect(summarizeCorpus([row(1, 100, 2)], 1, 556).settings).toEqual({});
});

test('the table names the settings each run used, once when every PR used the same', () => {
  const at = (entry: CorpusRow, settings: Record<string, number>): CorpusRow => ({
    ...entry,
    settings,
  });
  const requested = { 'limits.coverage.packetChanges': 160 };
  const same = summarizeCorpus(
    [at(row(1, 100, 2), requested), at(row(2, 200, 2), requested)],
    2,
    556,
    requested,
  );
  expect(corpusTable(same).split('\n')).toContain(
    'Effective settings: limits.coverage.packetChanges = 160.',
  );
  // A config setting in place of a requested one, or a scaled read-budget setting, shows per PR.
  const varied = summarizeCorpus(
    [at(row(1, 100, 2), requested), at(row(2, 200, 2), { 'limits.coverage.packetChanges': 140 })],
    2,
    556,
    requested,
  );
  expect(corpusTable(varied).split('\n')).toContain(
    'Effective settings: PR 1: limits.coverage.packetChanges = 160; PR 2: limits.coverage.packetChanges = 140.',
  );
  expect(corpusTable(summarizeCorpus([row(1, 100, 2)], 1, 556)).split('\n')).not.toContainEqual(
    expect.stringMatching(/^Effective/u),
  );
});
