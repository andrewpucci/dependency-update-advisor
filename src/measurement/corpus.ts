import type { DemandReport } from './demand.js';

/**
 * The research shares a demand fit sizes (`SCALED_SHARES` in src/limits.ts), named as
 * `readerShare` in src/measurement/demand.ts labels them.
 */
export const FIT_SHARES = [
  'upstream',
  'advisory',
  'signals.malware',
  'signals.publishTimes',
  'signals.registry',
  'signals.metadata',
  'signals.upstream',
] as const;
export type FitShare = (typeof FIT_SHARES)[number];
const SIGNALS_SHARES = FIT_SHARES.filter((share) => share.startsWith('signals.'));

/**
 * The shares a research stage reads against, which its stop leaves short. Revalidation reads
 * nothing of its own, so a stop there cannot be placed on one share and cuts them all.
 */
const STAGE_SHARES: Record<DemandReport['stages'][number]['stage'], readonly FitShare[]> = {
  upstream: ['upstream'],
  advisories: ['advisory'],
  signals: SIGNALS_SHARES,
  revalidation: FIT_SHARES,
};

/**
 * The shares whose reads feed an evidence category (src/schema.ts EVIDENCE_CATEGORIES), so a
 * member whose read in the category was cut short (`CUT_REASONS`) leaves those shares' demand a
 * floor. The npm
 * registry reader serves npm's deprecation, trust, and publisher signals, and the metadata reader
 * Actions' and PyPI's. A category not named here cuts every share.
 */
const CATEGORY_SHARES: Readonly<Record<string, readonly FitShare[]>> = {
  upstream: ['upstream'],
  installScript: ['upstream'],
  vulnerability: ['advisory'],
  malware: ['signals.malware'],
  publishTime: ['signals.publishTimes'],
  deprecation: ['signals.registry', 'signals.metadata'],
  trust: ['signals.registry', 'signals.metadata'],
  publisher: ['signals.registry', 'signals.metadata'],
};

/**
 * The coverage reasons that mean a member's read was cut short, so a larger allowance could have
 * read more: its share ran out (`budget`), its time ran out (`timeout`), or the upstream refused
 * it for rate (`rate_limit`). A stage can still return `enriched` when only single members were
 * cut, so these count from the members' coverage, not the stage outcome. `truncated` is left out:
 * in research it marks a source the platform itself cut (GitHub's 300-file compare list, a compare
 * that lists fewer commits than its total, a file without a patch), an excerpt cut at the packet
 * text cap after a full read, or a body that failed mid-stream; none is a read a larger allowance
 * would extend. A limit that stops a read mid-body reports `budget` or `timeout` instead
 * (src/evidence/upstream-read.ts body).
 */
export const CUT_REASONS = ['budget', 'timeout', 'rate_limit'] as const;

/**
 * One reason a completed row's demand is a lower bound: a stage stop (`stage`), a member's
 * category lost to a share (`coverage`), or the quota guard refusing GitHub requests (`quota`),
 * with the shares it leaves short. The guard's refusals are not attributed to a share, so they
 * cut every share.
 */
export type Censoring = {
  source: 'stage' | 'coverage' | 'quota';
  /** The stage, the evidence category, or `github`. */
  name: string;
  /**
   * The stop reason; for coverage, the cut reasons present (`CUT_REASONS` order, comma-separated);
   * for quota, the refusal count.
   */
  detail: string;
  shares: FitShare[];
};

/** A share's measured demand on one row: requests and bytes counted against it. */
export type ShareDemand = { requests: number; bytes: number };

/**
 * The report fields a corpus row reads: the GitHub counts, and what censoring needs. Each field
 * past `github` is optional so a report from before it existed still makes a row.
 */
export type CorpusReport = Pick<DemandReport, 'github'> &
  Partial<Pick<DemandReport, 'stages' | 'censored' | 'coverage' | 'byShare'>>;

/**
 * One corpus PR's GitHub demand, named by its 1-based position in the corpus file, never by its
 * number, so a summary can leave the machine without naming the corpus.
 */
export type CorpusRow = {
  pr: number;
  scale: number;
  /** False when research did not complete; the counts are then a floor. */
  completed: boolean;
  /**
   * `incomplete` when research did not complete; `censored` when it did but a stage stopped, a
   * member lost a category to a share, or the quota guard refused a request, so some shares'
   * demand is a lower bound; else `uncensored`.
   */
  status: 'incomplete' | 'censored' | 'uncensored';
  /** Why the row is censored, empty unless `status` is `censored`. */
  censoring: Censoring[];
  /** The shares `censoring` leaves short, in FIT_SHARES order. */
  censoredShares: FitShare[];
  /** Each fit share's requests and bytes, 0 for a share the run never read against. */
  shares: Record<FitShare, ShareDemand>;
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
  /**
   * Settings the run held at a scaled maximum (a measurement-only clamp, #480), by config field:
   * the scaled value asked for and the value held. Absent when none was clamped.
   */
  clamped?: Record<string, Clamp>;
};

/** A measurement-only clamp: the scaled value a setting asked for and the maximum it was held at. */
export type Clamp = { scaled: number; value: number };

export type Aggregate = { max: number; median: number; sum: number };
export type ShareFit = {
  uncensored: number[];
  max: ShareDemand | null;
  lowerBounds: ({ pr: number } & ShareDemand)[];
};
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
  /** MEASURE_SETTINGS the run held at their scaled maximum, by config field; absent when none. */
  clamped?: Record<string, Clamp>;
  rows: CorpusRow[];
  /** Corpus positions that produced no report, such as a failed binding read. */
  missing: number[];
  /**
   * Corpus positions whose research did not complete. Their rows stay in `rows`, marked as a
   * floor, but they are left out of `aggregates`, `baseline`, and `fit`.
   */
  incomplete: number[];
  /**
   * Completed corpus positions whose demand is a lower bound on some share. They stay in
   * `aggregates` and `baseline`, since their requests were all made, but each share's `fit`
   * counts them only as a lower bound when they cut that share.
   */
  censored: number[];
  /**
   * Per fit share, over the completed rows: the positions uncensored on the share, their highest
   * requests and bytes on it (null with none), and the rows censored on it as lower bounds.
   */
  fit: Record<FitShare, ShareFit>;
  /** Aggregates over the completed rows, censored ones included. */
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

const ALL_SHARES = new Set<FitShare>(FIT_SHARES);

/** The stage stops and `censored` entries, one per stage, with the shares each leaves short. */
function stageCensoring(report: CorpusReport): Censoring[] {
  const stops = new Map<string, Censoring>();
  const stopped = [
    ...(report.stages ?? []).flatMap(({ stage, reason }) =>
      reason === null ? [] : [{ stage, reason }],
    ),
    ...(report.censored ?? []),
  ];
  for (const { stage, reason } of stopped)
    if (!stops.has(stage))
      stops.set(stage, {
        source: 'stage',
        name: stage,
        detail: reason,
        shares: [...(STAGE_SHARES[stage] ?? FIT_SHARES)],
      });
  return [...stops.values()];
}

/** The categories in which some member's read was cut short, with the cut reasons named. */
function coverageCensoring(report: CorpusReport): Censoring[] {
  return Object.entries(report.coverage ?? {}).flatMap(([name, category]) => {
    const cut = CUT_REASONS.filter((reason) => (category.reasons[reason] ?? 0) > 0);
    return cut.length === 0
      ? []
      : [
          {
            source: 'coverage' as const,
            name,
            detail: cut.join(', '),
            shares: [...(CATEGORY_SHARES[name] ?? FIT_SHARES)],
          },
        ];
  });
}

/** Every reason a completed run's demand is a lower bound, in stage, coverage, quota order. */
export function censoringOf(report: CorpusReport): Censoring[] {
  const refusals = report.github.refusals;
  return [
    ...stageCensoring(report),
    ...coverageCensoring(report),
    ...(refusals > 0
      ? [
          {
            source: 'quota' as const,
            name: 'github',
            detail: String(refusals),
            shares: [...FIT_SHARES],
          },
        ]
      : []),
  ];
}

function shareDemand(report: CorpusReport): Record<FitShare, ShareDemand> {
  return Object.fromEntries(
    FIT_SHARES.map((share) => {
      const row = report.byShare?.[share];
      return [share, { requests: row?.requests ?? 0, bytes: row?.bytes ?? 0 }];
    }),
  ) as Record<FitShare, ShareDemand>;
}

export function corpusRow(
  pr: number,
  scale: number,
  completed: boolean,
  report: CorpusReport,
  settings: Readonly<Record<string, number>> = {},
  clamped: Readonly<Record<string, Clamp>> = {},
): CorpusRow {
  const { github } = report;
  const censoring = completed ? censoringOf(report) : [];
  const cut = new Set(censoring.flatMap((entry) => entry.shares));
  return {
    pr,
    scale,
    completed,
    status: !completed ? 'incomplete' : censoring.length > 0 ? 'censored' : 'uncensored',
    censoring,
    censoredShares: FIT_SHARES.filter((share) => cut.has(share)),
    shares: shareDemand(report),
    githubRequests: github.totalRequests,
    researchGithubRequests: github.researchRequests,
    restRequests: github.restRequests,
    graphqlRequests: github.graphqlRequests,
    graphqlPoints: github.graphqlPoints.known,
    graphqlUnknownCost: github.graphqlPoints.unknown,
    settings: { ...settings },
    ...clampField(clamped),
  };
}

/** `{ clamped }` holding copies of the clamps, or nothing when there are none. */
function clampField(clamped: Readonly<Record<string, Clamp>> | undefined): {
  clamped?: Record<string, Clamp>;
} {
  const entries = Object.entries(clamped ?? {});
  return entries.length === 0
    ? {}
    : { clamped: Object.fromEntries(entries.map(([field, clamp]) => [field, { ...clamp }])) };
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

/** One share's fit over the completed rows: uncensored positions and max, and lower bounds. */
function shareFit(completed: readonly CorpusRow[], share: FitShare): ShareFit {
  const uncensored = completed.filter((row) => !row.censoredShares.includes(share));
  const max = (key: keyof ShareDemand) =>
    Math.max(...uncensored.map((row) => row.shares[share][key]));
  return {
    uncensored: uncensored.map((row) => row.pr),
    max: uncensored.length > 0 ? { requests: max('requests'), bytes: max('bytes') } : null,
    lowerBounds: completed
      .filter((row) => row.censoredShares.includes(share))
      .map((row) => ({ pr: row.pr, ...row.shares[share] })),
  };
}

function copyRow(row: CorpusRow): CorpusRow {
  return {
    ...row,
    censoring: row.censoring.map((entry) => ({ ...entry, shares: [...entry.shares] })),
    censoredShares: [...row.censoredShares],
    shares: Object.fromEntries(
      FIT_SHARES.map((share) => [share, { ...row.shares[share] }]),
    ) as CorpusRow['shares'],
    settings: { ...row.settings },
    ...clampField(row.clamped),
  };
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
  clamped: Readonly<Record<string, Clamp>> = {},
): CorpusSummary {
  const ordered = [...rows].sort((a, b) => a.pr - b.pr);
  const present = new Set(ordered.map((row) => row.pr));
  const completed = ordered.filter((row) => row.completed);
  const column = (key: keyof CorpusRow) => completed.map((row) => Number(row[key]));
  const totals = aggregate(column('githubRequests'));
  return {
    prs: `PR 1..${size}`,
    settings: { ...settings },
    ...clampField(clamped),
    rows: ordered.map(copyRow),
    missing: Array.from({ length: size }, (_, index) => index + 1).filter((pr) => !present.has(pr)),
    incomplete: ordered.filter((row) => !row.completed).map((row) => row.pr),
    censored: completed.filter((row) => row.status === 'censored').map((row) => row.pr),
    fit: Object.fromEntries(
      FIT_SHARES.map((share) => [share, shareFit(completed, share)]),
    ) as Record<FitShare, ShareFit>,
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
function settingsText(
  settings: Readonly<Record<string, number>>,
  clamped: Readonly<Record<string, Clamp>> = {},
): string {
  const set = Object.entries(settings);
  const held = (field: string) => {
    const clamp = clamped[field];
    return clamp === undefined
      ? ''
      : ` (held at ${clamp.value}, its scaled maximum, not the scaled ${clamp.scaled})`;
  };
  return set.length === 0
    ? 'defaults'
    : set.map(([field, value]) => `${field} = ${value}${held(field)}`).join(', ');
}

/**
 * The settings the rows' runs used, once when every row used the same, else per PR; nothing when
 * no row has any (a run at the defaults with no config settings).
 */
function effectiveLines(rows: readonly CorpusRow[]): string[] {
  const texts = rows.map((row) => settingsText(row.settings, row.clamped));
  if (rows.every((row) => Object.keys(row.settings).length === 0)) return [];
  if (texts.every((text) => text === texts[0])) return [`Effective settings: ${texts[0]}.`];
  return [
    `Effective settings: ${rows.map((row, index) => `PR ${row.pr}: ${texts[index]}`).join('; ')}.`,
  ];
}

const prList = (prs: readonly number[]) => prs.map((pr) => `PR ${pr}`).join(', ');

/** The shares a censored row cuts, or `all shares` when it cuts every one. */
function cutText(row: CorpusRow): string {
  return row.censoredShares.length === ALL_SHARES.size
    ? 'all shares'
    : row.censoredShares.join(', ');
}

/** What cut one row: `upstream stage: budget`, `publishTime coverage: budget`, `GitHub quota: 2 refusals`. */
function censoringText(entry: Censoring): string {
  if (entry.source === 'quota') return `GitHub quota: ${entry.detail} refused`;
  return `${entry.name} ${entry.source}: ${entry.detail}`;
}

function censoredLines(summary: CorpusSummary): string[] {
  const completed = summary.rows.filter((row) => row.completed).length;
  if (summary.censored.length === 0)
    return completed > 0 ? [`Censored: none of ${completed} completed PRs.`] : [];
  const reasons = summary.rows
    .filter((row) => row.status === 'censored')
    .map((row) => `PR ${row.pr} (${row.censoring.map(censoringText).join('; ')})`);
  return [
    `Censored: ${summary.censored.length} of ${completed} completed PRs are lower bounds on some ` +
      `share; they count in the statistics and baseline, since their requests were made: ` +
      `${reasons.join(', ')}.`,
  ];
}

/** The per-share fit rows: uncensored positions and their max, then the lower bounds. */
function fitLines(summary: CorpusSummary): string[] {
  const line = (cells: readonly string[]) => `| ${cells.join(' | ')} |`;
  const header = ['share', 'uncensored PRs', 'max requests', 'max bytes', 'lower bounds'];
  return [
    'Fit rows (completed PRs; a PR censored on one share is uncensored on the others):',
    '',
    line(header),
    line(header.map(() => '---')),
    ...FIT_SHARES.map((share) => {
      const fit = summary.fit[share];
      return line([
        share,
        fit.uncensored.length > 0 ? prList(fit.uncensored) : 'none',
        fit.max ? String(fit.max.requests) : 'none',
        fit.max ? String(fit.max.bytes) : 'none',
        fit.lowerBounds.length > 0
          ? fit.lowerBounds.map((bound) => `PR ${bound.pr} ≥ ${bound.requests} requests`).join(', ')
          : 'none',
      ]);
    }),
  ];
}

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
  const flagged = (row: CorpusRow) => {
    if (!row.completed) return `PR ${row.pr} (floor)`;
    return row.status === 'censored'
      ? `PR ${row.pr} (lower bound: ${cutText(row)})`
      : `PR ${row.pr}`;
  };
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
      `${summary.baseline.compared} completed PRs above (${summary.censored.length} censored).`,
    ...censoredLines(summary),
    `Settings: ${settingsText(summary.settings, summary.clamped)}.`,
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
    '',
    ...fitLines(summary),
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
