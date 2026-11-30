import { expect, test } from 'vite-plus/test';
import {
  corpusRow,
  corpusTable,
  FIT_SHARES,
  parseCorpus,
  summarizeCorpus,
  type CorpusReport,
  type CorpusRow,
} from './corpus.js';
import { createDemandRecorder, labelShare } from './demand.js';

const GRAPHQL = 'https://api.github.com/graphql';
/** The fake GraphQL body's length at a one-digit cost. */
const GRAPHQL_BODY = JSON.stringify({ data: { rateLimit: { cost: 2 } } }).length;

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
  const advisory = labelShare('advisory', fetch);
  // The reader consumes each body: the recorder counts only the bytes read.
  for (let sent = 0; sent < rest; sent += 1)
    await (await advisory(`https://api.github.com/advisories?n=${sent}`, {})).arrayBuffer();
  for (let sent = 0; sent < costs.length; sent += 1)
    await (await advisory(GRAPHQL, { method: 'POST', body: '{}' })).arrayBuffer();
  recorder.observe({ kind: 'stage-end', stage: 'advisories', outcome: 'enriched', reason: null });
  return recorder.report({});
}

const noShares = () =>
  Object.fromEntries(
    FIT_SHARES.map((share) => [share, { requests: 0, bytes: 0 }]),
  ) as CorpusRow['shares'];

test('a corpus row splits REST and GraphQL and names the PR by its corpus position', async () => {
  const row = corpusRow(3, 10, true, await fakePr(4, [2, 5]));
  expect(row).toEqual({
    pr: 3,
    scale: 10,
    completed: true,
    status: 'uncensored',
    censoring: [],
    censoredShares: [],
    shares: { ...noShares(), advisory: { requests: 6, bytes: 2 * 4 + 2 * GRAPHQL_BODY } },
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
  status: 'uncensored',
  censoring: [],
  censoredShares: [],
  shares: noShares(),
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
  expect(table.slice(10, table.indexOf('', 10))).toEqual([
    'Baseline: 200 total GitHub requests per PR; max 300 (1.5×), median 200 (1×), 1 of 2 completed PRs above (0 censored).',
    'Censored: none of 2 completed PRs.',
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
  expect(table.slice(8, table.indexOf('', 8))).toEqual([
    'Baseline: 556 total GitHub requests per PR; max 600 (1.08×), median 350 (0.63×), 1 of 2 completed PRs above (0 censored).',
    'Censored: none of 2 completed PRs.',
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

/** A completed report with `byShare` demand and the censoring fields set by `extra`. */
function censorable(
  byShare: Readonly<Record<string, number>>,
  extra: Partial<CorpusReport> = {},
  refusals = 0,
): CorpusReport {
  const github = {
    totalRequests: 10,
    restRequests: 10,
    graphqlRequests: 0,
    graphqlPoints: { known: 0, unknown: 0 },
    researchRequests: 9,
    ceiling: 100,
    refusals,
    lastRemaining: null,
    lastReset: null,
    counters: [],
    risesWithinCounter: 0,
    ignoredReadings: 0,
  };
  const shares = Object.fromEntries(
    Object.entries(byShare).map(([share, requests]) => [
      share,
      { requests, bytes: requests * 100, maxMs: 1, statuses: { '200': requests } },
    ]),
  );
  return { github, byShare: shares, stages: [], censored: [], coverage: {}, ...extra };
}

const coverage = (reasons: Record<string, number>) => ({
  available: 1,
  partial: 0,
  unavailable: 1,
  reasons,
});

test('an upstream budget stop censors the upstream share and leaves the row in the baseline', () => {
  // The reviewer's reproduction: research completed, but the upstream stage stopped at its share.
  const row = corpusRow(
    1,
    10,
    true,
    censorable(
      { upstream: 40, advisory: 5 },
      {
        stages: [
          { stage: 'upstream', outcome: 'unavailable', reason: 'budget', ms: 1 },
          { stage: 'advisories', outcome: 'enriched', reason: null, ms: 1 },
        ],
        censored: [{ stage: 'upstream', reason: 'budget' }],
      },
    ),
  );
  expect(row.status).toBe('censored');
  expect(row.censoring).toEqual([
    { source: 'stage', name: 'upstream', detail: 'budget', shares: ['upstream'] },
  ]);
  expect(row.censoredShares).toEqual(['upstream']);
  const summary = summarizeCorpus([row], 1, 556);
  expect(summary.censored).toEqual([1]);
  expect(summary.baseline).toMatchObject({ compared: 1, max: 10 });
  expect(summary.fit.upstream).toEqual({
    uncensored: [],
    max: null,
    lowerBounds: [{ pr: 1, requests: 40, bytes: 4000 }],
  });
  expect(summary.fit.advisory).toEqual({
    uncensored: [1],
    max: { requests: 5, bytes: 500 },
    lowerBounds: [],
  });
  expect(corpusTable(summary).split('\n')[2]).toBe(
    '| PR 1 (lower bound: upstream) | ×10 | 10 | 9 | 10 | 0 | 0 |',
  );
});

test('any non-null stage reason censors the stage, and a censored entry alone does too', () => {
  const stopped = corpusRow(
    1,
    10,
    true,
    censorable(
      {},
      { stages: [{ stage: 'advisories', outcome: 'unavailable', reason: 'malformed', ms: 1 }] },
    ),
  );
  expect(stopped.censoring).toEqual([
    { source: 'stage', name: 'advisories', detail: 'malformed', shares: ['advisory'] },
  ]);
  const listed = corpusRow(
    2,
    10,
    true,
    censorable({}, { censored: [{ stage: 'signals', reason: 'timeout' }] }),
  );
  expect(listed.censoredShares).toEqual(FIT_SHARES.filter((share) => share.startsWith('signals.')));
  // A stage both stopped and listed in `censored` is one censoring, not two.
  const both = corpusRow(
    3,
    10,
    true,
    censorable(
      {},
      {
        stages: [{ stage: 'signals', outcome: 'unavailable', reason: 'rate_limit', ms: 1 }],
        censored: [{ stage: 'signals', reason: 'rate_limit' }],
      },
    ),
  );
  expect(both.censoring).toHaveLength(1);
  // Revalidation reads against no share of its own, so its stop cuts every share.
  const revalidation = corpusRow(
    4,
    10,
    true,
    censorable(
      {},
      { stages: [{ stage: 'revalidation', outcome: 'unavailable', reason: 'budget', ms: 1 }] },
    ),
  );
  expect(revalidation.censoredShares).toEqual([...FIT_SHARES]);
  expect(corpusTable(summarizeCorpus([revalidation], 4, 556)).split('\n')[2]).toBe(
    '| PR 4 (lower bound: all shares) | ×10 | 10 | 9 | 10 | 0 | 0 |',
  );
});

test('a member that lost a category to a share censors the shares that feed the category', () => {
  const row = corpusRow(
    1,
    10,
    true,
    censorable(
      {},
      {
        coverage: {
          upstream: coverage({ rate_limit: 1 }),
          publishTime: coverage({ budget: 2 }),
          vulnerability: coverage({ budget: 0 }),
          trust: coverage({ budget: 1, missing: 1 }),
        },
      },
    ),
  );
  expect(row.status).toBe('censored');
  expect(row.censoring).toEqual([
    { source: 'coverage', name: 'upstream', detail: 'rate_limit', shares: ['upstream'] },
    { source: 'coverage', name: 'publishTime', detail: 'budget', shares: ['signals.publishTimes'] },
    {
      source: 'coverage',
      name: 'trust',
      detail: 'budget',
      shares: ['signals.registry', 'signals.metadata'],
    },
  ]);
  expect(row.censoredShares).toEqual([
    'upstream',
    'signals.publishTimes',
    'signals.registry',
    'signals.metadata',
  ]);
  // A category the map does not name cuts every share rather than none.
  const unknown = corpusRow(
    2,
    10,
    true,
    censorable({}, { coverage: { other: coverage({ budget: 1 }) } }),
  );
  expect(unknown.censoredShares).toEqual([...FIT_SHARES]);
  // Reasons that are not a cut read, `truncated` among them, leave the row uncensored.
  const other = corpusRow(
    3,
    10,
    true,
    censorable(
      {},
      {
        coverage: {
          upstream: coverage({ 'not-found': 3, truncated: 2, unsupported: 1, conflict: 1 }),
        },
      },
    ),
  );
  expect(other.status).toBe('uncensored');
});

test('a timeout or rate_limit coverage reason censors its shares even when every stage enriched', () => {
  const enriched = [
    { stage: 'upstream' as const, outcome: 'enriched' as const, reason: null, ms: 1 },
    { stage: 'signals' as const, outcome: 'enriched' as const, reason: null, ms: 1 },
  ];
  const row = corpusRow(
    1,
    10,
    true,
    censorable(
      {},
      {
        stages: enriched,
        coverage: {
          upstream: coverage({ timeout: 1, truncated: 4 }),
          publishTime: coverage({ budget: 1, timeout: 2, rate_limit: 1 }),
        },
      },
    ),
  );
  expect(row.status).toBe('censored');
  expect(row.censoring).toEqual([
    { source: 'coverage', name: 'upstream', detail: 'timeout', shares: ['upstream'] },
    {
      source: 'coverage',
      name: 'publishTime',
      detail: 'budget, timeout, rate_limit',
      shares: ['signals.publishTimes'],
    },
  ]);
  expect(row.censoredShares).toEqual(['upstream', 'signals.publishTimes']);
  const lines = corpusTable(summarizeCorpus([row], 1, 556)).split('\n');
  expect(lines).toContain(
    '| PR 1 (lower bound: upstream, signals.publishTimes) | ×10 | 10 | 9 | 10 | 0 | 0 |',
  );
  expect(lines.find((line) => line.startsWith('Censored:'))).toContain(
    'PR 1 (upstream coverage: timeout; publishTime coverage: budget, timeout, rate_limit)',
  );
});

test('quota guard refusals censor every share, and an incomplete row is never censored', () => {
  const refused = corpusRow(1, 10, true, censorable({}, {}, 2));
  expect(refused.censoring).toEqual([
    { source: 'quota', name: 'github', detail: '2', shares: [...FIT_SHARES] },
  ]);
  const floor = corpusRow(2, 10, false, censorable({}, {}, 2));
  expect(floor).toMatchObject({ status: 'incomplete', censoring: [], censoredShares: [] });
  const summary = summarizeCorpus([refused, floor], 2, 556);
  expect(summary.censored).toEqual([1]);
  expect(summary.incomplete).toEqual([2]);
  expect(corpusTable(summary).split('\n')).toContain(
    'Censored: 1 of 1 completed PRs are lower bounds on some share; they count in the statistics ' +
      'and baseline, since their requests were made: PR 1 (GitHub quota: 2 refused).',
  );
});

test('each share fits on the rows uncensored on it, with the others as lower bounds', () => {
  const publishTimes = censorable(
    { upstream: 70, 'signals.publishTimes': 30 },
    { coverage: { publishTime: coverage({ budget: 1 }) } },
  );
  const upstream = censorable(
    { upstream: 90, 'signals.publishTimes': 8 },
    { stages: [{ stage: 'upstream', outcome: 'unavailable', reason: 'budget', ms: 1 }] },
  );
  const clean = censorable({ upstream: 50, 'signals.publishTimes': 12 });
  const rows = [
    corpusRow(1, 10, true, publishTimes),
    corpusRow(2, 10, true, upstream),
    corpusRow(3, 10, true, clean),
    corpusRow(4, 10, false, censorable({ upstream: 999 })),
  ];
  const summary = summarizeCorpus(rows, 4, 556);
  expect(summary.censored).toEqual([1, 2]);
  expect(summary.baseline.compared).toBe(3);
  // PR 1 is censored only on publish times, so it is an uncensored upstream row.
  expect(summary.fit.upstream).toEqual({
    uncensored: [1, 3],
    max: { requests: 70, bytes: 7000 },
    lowerBounds: [{ pr: 2, requests: 90, bytes: 9000 }],
  });
  expect(summary.fit['signals.publishTimes']).toEqual({
    uncensored: [2, 3],
    max: { requests: 12, bytes: 1200 },
    lowerBounds: [{ pr: 1, requests: 30, bytes: 3000 }],
  });
  const table = corpusTable(summary).split('\n');
  expect(table.slice(2, 6)).toEqual([
    '| PR 1 (lower bound: signals.publishTimes) | ×10 | 10 | 9 | 10 | 0 | 0 |',
    '| PR 2 (lower bound: upstream) | ×10 | 10 | 9 | 10 | 0 | 0 |',
    '| PR 3 | ×10 | 10 | 9 | 10 | 0 | 0 |',
    '| PR 4 (floor) | ×10 | 10 | 9 | 10 | 0 | 0 |',
  ]);
  expect(table).toContain(
    'Baseline: 556 total GitHub requests per PR; max 10 (0.02×), median 10 (0.02×), 0 of 3 completed PRs above (2 censored).',
  );
  const fit = table.slice(
    table.indexOf('| share | uncensored PRs | max requests | max bytes | lower bounds |'),
  );
  expect(fit.slice(2, 5)).toEqual([
    '| upstream | PR 1, PR 3 | 70 | 7000 | PR 2 ≥ 90 requests |',
    '| advisory | PR 1, PR 2, PR 3 | 0 | 0 | none |',
    '| signals.malware | PR 1, PR 2, PR 3 | 0 | 0 | none |',
  ]);
  expect(fit[5]).toBe('| signals.publishTimes | PR 2, PR 3 | 12 | 1200 | PR 1 ≥ 30 requests |');
  // The JSON summary carries the same split.
  expect(JSON.parse(JSON.stringify(summary)).fit).toEqual(summary.fit);
});
