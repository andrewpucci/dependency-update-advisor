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
  });
});

test('a row with an unknown GraphQL cost reports its points as unknown', async () => {
  const row = corpusRow(1, 10, true, await fakePr(0, [2, undefined]));
  expect(row.graphqlPoints).toBeNull();
  expect(row.graphqlUnknownCost).toBe(1);
});

const row = (pr: number, githubRequests: number, graphqlPoints: number | null): CorpusRow => ({
  pr,
  scale: 10,
  completed: true,
  githubRequests,
  researchGithubRequests: githubRequests - 1,
  restRequests: githubRequests - 2,
  graphqlRequests: 2,
  graphqlPoints,
  graphqlUnknownCost: graphqlPoints === null ? 1 : 0,
});

test('summarizes rows in corpus order with max, median, sum, and the baseline comparison', () => {
  const summary = summarizeCorpus([row(2, 600, 4), row(1, 100, 2), row(3, 50, 3)], 4, 556);
  expect(summary.prs).toBe('PR 1..4');
  expect(summary.rows.map((entry) => entry.pr)).toEqual([1, 2, 3]);
  expect(summary.missing).toEqual([4]);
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

test('any row with unknown points leaves the points aggregate unknown, not a partial sum', () => {
  const summary = summarizeCorpus([row(1, 10, 4), row(2, 20, null)], 2, 556);
  expect(summary.aggregates.graphqlPoints).toEqual({ max: null, median: null, sum: null });
  expect(summary.aggregates.graphqlUnknownCost).toBe(1);
});

test('the table names PRs by position only, with the statistics and baseline after the rows', () => {
  const summary = summarizeCorpus(
    [row(1, 100, 2), { ...row(2, 600, null), completed: false }],
    3,
    556,
  );
  const table = corpusTable(summary).split('\n');
  expect(table[0]).toBe(
    '| PR | scale | GitHub | research GitHub | REST | GraphQL | GraphQL points |',
  );
  expect(table[2]).toBe('| PR 1 | ×10 | 100 | 99 | 98 | 2 | 2 |');
  expect(table[3]).toBe('| PR 2 (floor) | ×10 | 600 | 599 | 598 | 2 | unknown |');
  expect(table[4]).toBe('| max |  | 600 | 599 | 598 | 2 | unknown |');
  expect(table[5]).toBe('| median |  | 350 | 349 | 348 | 2 | unknown |');
  expect(table[6]).toBe('| sum |  | 700 | 698 | 696 | 4 | unknown |');
  expect(table.slice(8)).toEqual([
    'Baseline: 556 total GitHub requests per PR; max 600 (1.08×), median 350 (0.63×), 1 of PR 1..3 above.',
    'No report: PR 3.',
    'GraphQL requests with unknown cost: 1.',
  ]);
});

test('the corpus file is a JSON array of distinct positive PR numbers', () => {
  expect(parseCorpus('[276, 123, 172]')).toEqual([276, 123, 172]);
  for (const bad of ['[]', '{"a":1}', '[1, 1]', '[0]', '[1.5]', '["7"]'])
    expect(() => parseCorpus(bad)).toThrow('MEASURE_CORPUS');
});
