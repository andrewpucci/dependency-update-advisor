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
  /** Summed GraphQL point cost, or null when any GraphQL request's cost is unknown. */
  graphqlPoints: number | null;
  /** GraphQL requests whose cost was missing or invalid. */
  graphqlUnknownCost: number;
};

export type Aggregate = { max: number; median: number; sum: number };
/** As `Aggregate`, but null throughout when any row's value is unknown. */
export type PartialAggregate = { max: number | null; median: number | null; sum: number | null };

export type CorpusSummary = {
  /** `PR 1..n`, the corpus positions the rows cover. */
  prs: string;
  rows: CorpusRow[];
  /** Corpus positions that produced no report, such as a failed binding read. */
  missing: number[];
  aggregates: {
    githubRequests: Aggregate;
    researchGithubRequests: Aggregate;
    restRequests: Aggregate;
    graphqlRequests: Aggregate;
    graphqlPoints: PartialAggregate;
    graphqlUnknownCost: number;
  };
  /**
   * The rows' total GitHub requests per PR against the baseline, in the same unit. A ratio is
   * rounded to two decimals; `above` counts rows over the baseline.
   */
  baseline: {
    unit: 'total GitHub requests per PR';
    value: number;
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
): CorpusRow {
  return {
    pr,
    scale,
    completed,
    githubRequests: github.totalRequests,
    researchGithubRequests: github.researchRequests,
    restRequests: github.restRequests,
    graphqlRequests: github.graphqlRequests,
    graphqlPoints: github.graphqlPoints.unknown === 0 ? github.graphqlPoints.known : null,
    graphqlUnknownCost: github.graphqlPoints.unknown,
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

function partialAggregate(values: readonly (number | null)[]): PartialAggregate {
  const known = values.filter((value): value is number => value !== null);
  return known.length === values.length ? aggregate(known) : { max: null, median: null, sum: null };
}

function ratio(value: number, baseline: number): number | null {
  return baseline > 0 ? Number((value / baseline).toFixed(2)) : null;
}

/**
 * Summarizes a corpus run: `rows` in corpus order, `size` the corpus length, and `baseline` the
 * total GitHub requests per PR the run is compared with.
 */
export function summarizeCorpus(
  rows: readonly CorpusRow[],
  size: number,
  baseline: number,
): CorpusSummary {
  const ordered = [...rows].sort((a, b) => a.pr - b.pr);
  const present = new Set(ordered.map((row) => row.pr));
  const column = (key: keyof CorpusRow) => ordered.map((row) => Number(row[key]));
  const totals = aggregate(column('githubRequests'));
  return {
    prs: `PR 1..${size}`,
    rows: ordered.map((row) => ({ ...row })),
    missing: Array.from({ length: size }, (_, index) => index + 1).filter((pr) => !present.has(pr)),
    aggregates: {
      githubRequests: totals,
      researchGithubRequests: aggregate(column('researchGithubRequests')),
      restRequests: aggregate(column('restRequests')),
      graphqlRequests: aggregate(column('graphqlRequests')),
      graphqlPoints: partialAggregate(ordered.map((row) => row.graphqlPoints)),
      graphqlUnknownCost: aggregate(column('graphqlUnknownCost')).sum,
    },
    baseline: {
      unit: 'total GitHub requests per PR',
      value: baseline,
      max: totals.max,
      median: totals.median,
      maxRatio: ratio(totals.max, baseline),
      medianRatio: ratio(totals.median, baseline),
      above: ordered.filter((row) => row.githubRequests > baseline).length,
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

/** The summary as a Markdown table, rows then max, median, and sum, for pasting into an issue. */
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
      cell(totals.graphqlPoints[name]),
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
        cell(row.graphqlPoints),
      ]),
    ),
    statistic('max'),
    statistic('median'),
    statistic('sum'),
    '',
    `Baseline: ${summary.baseline.value} ${summary.baseline.unit}; max ${summary.baseline.max} ` +
      `(${cell(summary.baseline.maxRatio)}×), median ${summary.baseline.median} ` +
      `(${cell(summary.baseline.medianRatio)}×), ${summary.baseline.above} of ${summary.prs} above.`,
    ...(summary.missing.length > 0
      ? [`No report: ${summary.missing.map((pr) => `PR ${pr}`).join(', ')}.`]
      : []),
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
