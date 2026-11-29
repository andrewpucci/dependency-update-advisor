import type { DemandReport } from './demand.js';

/**
 * One corpus PR's GitHub demand, named by its 1-based position in the corpus file, never by its
 * number, so a summary can leave the machine without naming the corpus.
 */
export type CorpusRow = {
  pr: number;
  scale: number;
  /** False when research did not complete; the counts are then a floor. */
  completed: boolean;
  githubRequests: number;
  researchGithubRequests: number;
  restRequests: number;
  graphqlRequests: number;
  /** Summed GraphQL point cost of the requests whose cost is known. */
  graphqlPoints: number;
  /** GraphQL requests whose cost was missing or invalid, left out of `graphqlPoints`. */
  graphqlUnknownCost: number;
  /** The run register's value of each requested or config setting, by config field. */
  settings: Record<string, number>;
};

export type Aggregate = { max: number; median: number; sum: number };
/**
 * As `Aggregate` over the rows' known GraphQL points: `sum` is the known sum, and max and median are
 * null when any row has a request of unknown cost, since that row's points are then only a floor.
 */
export type PartialAggregate = { max: number | null; median: number | null; sum: number };

export type CorpusSummary = {
  /** `PR 1..n`, the corpus positions the rows cover. */
  prs: string;
  /** The adopter settings the run measured at, by config field (MEASURE_SETTINGS); empty at the defaults. */
  settings: Record<string, number>;
  rows: CorpusRow[];
  /** Corpus positions that produced no report, such as a failed binding read. */
  missing: number[];
  /**
   * Corpus positions whose research did not complete. Their rows stay in `rows`, marked as a
   * floor, but they are left out of `aggregates` and `baseline`.
   */
  incomplete: number[];
  /** Aggregates over the completed rows only. */
  aggregates: {
    githubRequests: Aggregate;
    researchGithubRequests: Aggregate;
    restRequests: Aggregate;
    graphqlRequests: Aggregate;
    graphqlPoints: PartialAggregate;
    graphqlUnknownCost: number;
  };
  /**
   * The completed rows' total GitHub requests per PR against the baseline, in the same unit. A
   * ratio is rounded to two decimals; `above` counts completed rows over the baseline, of
   * `compared`.
   */
  baseline: {
    unit: 'total GitHub requests per PR';
    value: number;
    compared: number;
    max: number;
    median: number;
    maxRatio: number | null;
    medianRatio: number | null;
    above: number;
  };
};

export function corpusRow(
  pr: number,
  scale: number,
  completed: boolean,
  github: DemandReport['github'],
  settings: Readonly<Record<string, number>> = {},
): CorpusRow {
  return {
    pr,
    scale,
    completed,
    githubRequests: github.totalRequests,
    researchGithubRequests: github.researchRequests,
    restRequests: github.restRequests,
    graphqlRequests: github.graphqlRequests,
    graphqlPoints: github.graphqlPoints.known,
    graphqlUnknownCost: github.graphqlPoints.unknown,
    settings: { ...settings },
  };
}

function median(sorted: readonly number[]): number {
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[middle] ?? 0;
  return ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

export function aggregate(values: readonly number[]): Aggregate {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    max: sorted.at(-1) ?? 0,
    median: median(sorted),
    sum: sorted.reduce((total, value) => total + value, 0),
  };
}

function pointsAggregate(rows: readonly CorpusRow[]): PartialAggregate {
  const points = aggregate(rows.map((row) => row.graphqlPoints));
  return rows.some((row) => row.graphqlUnknownCost > 0)
    ? { max: null, median: null, sum: points.sum }
    : points;
}

function ratio(value: number, baseline: number): number | null {
  return baseline > 0 ? Number((value / baseline).toFixed(2)) : null;
}

/**
 * Summarizes a corpus run: `rows` in corpus order, `size` the corpus length, `baseline` the total
 * GitHub requests per PR the run is compared with, and `settings` the adopter settings it used.
 */
export function summarizeCorpus(
  rows: readonly CorpusRow[],
  size: number,
  baseline: number,
  settings: Readonly<Record<string, number>> = {},
): CorpusSummary {
  const ordered = [...rows].sort((a, b) => a.pr - b.pr);
  const present = new Set(ordered.map((row) => row.pr));
  const completed = ordered.filter((row) => row.completed);
  const column = (key: keyof CorpusRow) => completed.map((row) => Number(row[key]));
  const totals = aggregate(column('githubRequests'));
  return {
    prs: `PR 1..${size}`,
    settings: { ...settings },
    rows: ordered.map((row) => ({ ...row, settings: { ...row.settings } })),
    missing: Array.from({ length: size }, (_, index) => index + 1).filter((pr) => !present.has(pr)),
    incomplete: ordered.filter((row) => !row.completed).map((row) => row.pr),
    aggregates: {
      githubRequests: totals,
      researchGithubRequests: aggregate(column('researchGithubRequests')),
      restRequests: aggregate(column('restRequests')),
      graphqlRequests: aggregate(column('graphqlRequests')),
      graphqlPoints: pointsAggregate(completed),
      graphqlUnknownCost: aggregate(column('graphqlUnknownCost')).sum,
    },
    baseline: {
      unit: 'total GitHub requests per PR',
      value: baseline,
      compared: completed.length,
      max: totals.max,
      median: totals.median,
      maxRatio: ratio(totals.max, baseline),
      medianRatio: ratio(totals.median, baseline),
      above: completed.filter((row) => row.githubRequests > baseline).length,
    },
  };
}

const COLUMNS = [
  'PR',
  'scale',
  'GitHub',
  'research GitHub',
  'REST',
  'GraphQL',
  'GraphQL points',
] as const;

function cell(value: number | null): string {
  return value === null ? 'unknown' : String(value);
}

/** Known GraphQL points, with the count of requests of unknown cost when there are any. */
function points(known: number | null, unknown: number): string {
  return unknown > 0 && known !== null ? `${known} (+${unknown} unknown)` : cell(known);
}

/** The settings a run used, or `defaults` when it set none. */
function settingsText(settings: Readonly<Record<string, number>>): string {
  const set = Object.entries(settings);
  return set.length === 0
    ? 'defaults'
    : set.map(([field, value]) => `${field} = ${value}`).join(', ');
}

/**
 * The settings the rows' runs used, once when every row used the same, else per PR; nothing when
 * no row has any (a run at the defaults with no config settings).
 */
function effectiveLines(rows: readonly CorpusRow[]): string[] {
  const texts = rows.map((row) => settingsText(row.settings));
  if (rows.every((row) => Object.keys(row.settings).length === 0)) return [];
  if (texts.every((text) => text === texts[0])) return [`Effective settings: ${texts[0]}.`];
  return [
    `Effective settings: ${rows.map((row, index) => `PR ${row.pr}: ${texts[index]}`).join('; ')}.`,
  ];
}

const prList = (prs: readonly number[]) => prs.map((pr) => `PR ${pr}`).join(', ');

/**
 * The summary as a Markdown table, rows then max, median, and sum over the completed rows, for
 * pasting into an issue.
 */
export function corpusTable(summary: CorpusSummary): string {
  const line = (cells: readonly string[]) => `| ${cells.join(' | ')} |`;
  const { aggregates: totals } = summary;
  const statistic = (name: keyof Aggregate) =>
    line([
      name,
      '',
      cell(totals.githubRequests[name]),
      cell(totals.researchGithubRequests[name]),
      cell(totals.restRequests[name]),
      cell(totals.graphqlRequests[name]),
      name === 'sum'
        ? points(totals.graphqlPoints.sum, totals.graphqlUnknownCost)
        : cell(totals.graphqlPoints[name]),
    ]);
  const flagged = (row: CorpusRow) => (row.completed ? `PR ${row.pr}` : `PR ${row.pr} (floor)`);
  return [
    line([...COLUMNS]),
    line(COLUMNS.map(() => '---')),
    ...summary.rows.map((row) =>
      line([
        flagged(row),
        `×${row.scale}`,
        cell(row.githubRequests),
        cell(row.researchGithubRequests),
        cell(row.restRequests),
        cell(row.graphqlRequests),
        points(row.graphqlPoints, row.graphqlUnknownCost),
      ]),
    ),
    statistic('max'),
    statistic('median'),
    statistic('sum'),
    '',
    `Baseline: ${summary.baseline.value} ${summary.baseline.unit}; max ${summary.baseline.max} ` +
      `(${cell(summary.baseline.maxRatio)}×), median ${summary.baseline.median} ` +
      `(${cell(summary.baseline.medianRatio)}×), ${summary.baseline.above} of ` +
      `${summary.baseline.compared} completed PRs above.`,
    `Settings: ${settingsText(summary.settings)}.`,
    ...effectiveLines(summary.rows),
    ...(summary.incomplete.length > 0
      ? [
          `${summary.incomplete.length} of ${summary.rows.length + summary.missing.length} PRs ` +
            `did not complete research and are excluded from the statistics and baseline: ` +
            `${prList(summary.incomplete)}.`,
        ]
      : []),
    ...(summary.missing.length > 0 ? [`No report: ${prList(summary.missing)}.`] : []),
    ...(totals.graphqlUnknownCost > 0
      ? [`GraphQL requests with unknown cost: ${totals.graphqlUnknownCost}.`]
      : []),
  ].join('\n');
}

/** The corpus file: a JSON array of distinct positive PR numbers, in index order. */
export function parseCorpus(text: string): number[] {
  const parsed: unknown = JSON.parse(text);
  if (
    !Array.isArray(parsed) ||
    parsed.length === 0 ||
    !parsed.every((pr) => Number.isSafeInteger(pr) && pr > 0) ||
    new Set(parsed).size !== parsed.length
  )
    throw new Error('MEASURE_CORPUS must hold a JSON array of distinct positive PR numbers');
  return parsed as number[];
}
