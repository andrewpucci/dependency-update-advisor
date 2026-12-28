import { AsyncLocalStorage } from 'node:async_hooks';
import { isDependabot, record } from '../event.js';
import { researchShareUnits } from '../budget.js';
import { isGithubApi, quotaReading, type QuotaReading } from '../evidence/github-quota.js';
import { limit, runLimits, type RunLimits } from '../limits.js';
import type { PacketAssemblyResult } from '../packet.js';
import type { ResearchObservation, ResearchResult, ResearchStage } from '../research.js';
import type { DeepReadonly, InventoryCoverage, PacketChange } from '../schema.js';

export type DemandPhase = ResearchStage | 'pre-research' | 'post-research';

type RunActor = Parameters<typeof isDependabot>[0];

/**
 * The newest workflow run Dependabot started, from GitHub's newest-first run list, or null. A head
 * can also have runs a person started by pushing or re-running; the reviewer binds only
 * Dependabot's. A run with no actor (a deleted account) is skipped.
 */
export function newestDependabotRun<T extends { actor?: unknown }>(runs: readonly T[]): T | null {
  const byDependabot = (actor: unknown) =>
    !!actor && typeof actor === 'object' && isDependabot(actor as RunActor);
  return runs.find((run) => byDependabot(run.actor)) ?? null;
}
/**
 * Why a measured run's research did not complete. When a collector, or the assembled packet,
 * stopped at a register cap, this names the cap, the count it measured, and the cap's value in
 * `limits`, settings included; otherwise it reports the run's result. It takes the run's result, or
 * the report's, which wraps it in the trusted snapshot's outcome. A caller building the message
 * after the run has ended passes the limits that run held. A stop always measures over its run's
 * cap, so a count within the cap given means those limits are not the stopped run's, whose own
 * settings lowered it; the message then says so rather than claim the count is over.
 */
export function incompleteRunMessage(result: unknown, limits: RunLimits = runLimits()): string {
  const run = record(result, ['kind', 'value']) && result.kind === 'ready' ? result.value : result;
  const gaps: unknown[] = record(run, ['gaps']) && Array.isArray(run.gaps) ? run.gaps : [];
  for (const gap of gaps) {
    if (!record(gap, ['source', 'limit', 'count']) || typeof gap.limit !== 'string') continue;
    const cap = limits.register.get(gap.limit);
    if (!cap) continue;
    const stage = gap.source === 'packet' ? 'packet assembly' : `${String(gap.source)} collection`;
    const at = `${stage} stopped at ${gap.limit}: measured ${String(gap.count)}`;
    return typeof gap.count === 'number' && gap.count <= cap.value
      ? `${at} (${cap.unit}), within this register's cap of ${cap.value}, so the run's settings lowered it`
      : `${at}, over the cap of ${cap.value} (${cap.unit})`;
  }
  return `research did not complete: ${JSON.stringify(run)}`;
}
export type DemandUnits = Readonly<Record<string, number>>;
/**
 * The units research shares scale with (coverage §3.1; scaled-share amendment A1 item 2), counted
 * from the trusted packet's changes before research. Research never changes them, so re-measuring
 * a PR at the same revision gives the same counts whatever upstream data it finds (measurement
 * tooling item 3). Eligible members are keyed `eligible.<reader>`.
 */
export function measuredUnits(changes: Parameters<typeof researchShareUnits>[0]): DemandUnits {
  const { eligible, ...members } = researchShareUnits(changes);
  return {
    ...members,
    ...Object.fromEntries(Object.entries(eligible).map(([reader, n]) => [`eligible.${reader}`, n])),
  };
}
/**
 * Counts read off the researched packet, reported apart from the units. `records` is the packet's
 * record count, declarations included, and research never changes it; the others follow upstream
 * data and the evaluation time, so two measurements at one revision can differ.
 */
export function researchedCounts(packet: {
  readonly changes: readonly unknown[];
  readonly sources: readonly { kind: string; provenance?: { kind?: string; url?: unknown } }[];
  readonly findings: readonly unknown[];
}): DemandUnits {
  return {
    records: packet.changes.length,
    releaseSources: new Set(
      packet.sources
        .filter((s) => s.kind === 'release' && s.provenance?.kind === 'upstream')
        .map((s) => s.provenance?.url),
    ).size,
    sources: packet.sources.length,
    findings: packet.findings.length,
    packetBytes: Buffer.byteLength(JSON.stringify(packet)),
  };
}
/** Per ecosystem, whether its inventory is complete, and why not. */
export type DemandInventory = Readonly<
  Record<string, Pick<InventoryCoverage, 'status' | 'reasons'>>
>;
export function inventoryCoverage(
  coverage: Readonly<Record<string, DeepReadonly<InventoryCoverage>>>,
): DemandInventory {
  return Object.fromEntries(
    Object.entries(coverage).map(([ecosystem, { status, reasons }]) => [
      ecosystem,
      { status, reasons: [...reasons] },
    ]),
  );
}
/** What one measured run records about its packet and its research, before timing and settings. */
export type MeasuredAssembly = {
  /** The run's outcome as the report's `result` gives it, and as `incompleteRunMessage` reads it. */
  result: Readonly<Record<string, unknown>>;
  units: DemandUnits;
  /** From the packet before research; empty when no packet was ready. */
  inventory: DemandInventory;
  researched: DemandUnits;
  coverage: DemandCoverage;
  /** True only when research returned ready, whatever units the packet gave. */
  completed: boolean;
};
/**
 * Measures an assembled packet: its units from the packet before research, then research's own
 * counts. Research runs only on a ready packet; `session` names the evidence session's outcome
 * for a packet that is neither ready, incomplete, nor a context failure.
 */
export async function measureAssembled(
  assembled: PacketAssemblyResult,
  research: (
    packet: Extract<PacketAssemblyResult, { kind: 'ready' }>['packet'],
  ) => Promise<ResearchResult>,
  session: () => string,
): Promise<MeasuredAssembly> {
  const none = { units: {}, inventory: {}, researched: {}, coverage: {}, completed: false };
  if (assembled.kind === 'incomplete')
    return { ...none, result: { packet: assembled.kind, gaps: assembled.gaps } };
  if (assembled.kind === 'context-failure')
    return { ...none, result: { packet: assembled.kind, category: assembled.category } };
  if (assembled.kind !== 'ready')
    return { ...none, result: { packet: assembled.kind, session: session() } };
  const units = measuredUnits(assembled.packet.changes);
  const inventory = inventoryCoverage(assembled.packet.coverage);
  const researched = await research(assembled.packet);
  if (researched.kind !== 'ready')
    return { ...none, units, inventory, result: { research: researched.kind } };
  return {
    result: { unavailable: researched.unavailable },
    units,
    inventory,
    researched: researchedCounts(researched.packet),
    coverage: coverageCounts(researched.packet.changes),
    completed: true,
  };
}
export type DemandRow = {
  requests: number;
  bytes: number;
  maxMs: number;
  statuses: Record<string, number>;
};
/** A stage stop that left demand unserved, so the stage's counts are a floor, not its demand. */
export type Censored = { stage: ResearchStage; reason: string };
/** Per evidence category: members by status, and how often each reason appears among them. */
export type CategoryCoverage = {
  available: number;
  partial: number;
  unavailable: number;
  reasons: Record<string, number>;
  /**
   * Upstream only: npm and uv members by disposition, `missing` counting those with none, which a
   * review treats as `failed`.
   */
  dispositions?: Record<string, number>;
};
export type DemandCoverage = Record<string, CategoryCoverage>;
export type DemandReport = {
  totalRequests: number;
  /** Requests whose full URL (including query string) was already requested earlier in this run. */
  repeatedUrlRequests: number;
  /** Key: `${phase} ${host}`. */
  byPhaseHost: Record<string, DemandRow>;
  /** Key: the share a request counts against (see `labelShare`), or `unattributed`. */
  byShare: Record<string, DemandRow>;
  stages: {
    stage: ResearchStage;
    outcome: 'enriched' | 'unavailable';
    reason: string | null;
    /** The reader limit that stopped the stage, when research names one. */
    limit?: string;
    ms: number;
  }[];
  censored: Censored[];
  units: DemandUnits;
  /**
   * Members' evidence states after research, per category. A share that stops single members
   * leaves every stage `enriched`; their `budget` reasons show here instead of in `censored`.
   */
  coverage: DemandCoverage;
  /**
   * Research's GitHub use against its approved ceiling, the quota guard's refusals, and the quota
   * GitHub reported, read by the guard's rules over all of the run's GitHub API responses.
   */
  github: {
    /** Every GitHub API request the run made, in every phase: REST plus GraphQL. */
    totalRequests: number;
    /** GitHub API requests other than GraphQL. */
    restRequests: number;
    /** GitHub API requests to `/graphql`, each counted once whatever its point cost. */
    graphqlRequests: number;
    /**
     * GraphQL point cost, summed from each response's `data.rateLimit.cost`. `known` sums the
     * responses that carried a valid cost (a non-negative whole number); `unknown` counts GraphQL
     * requests whose cost is missing or invalid, or that failed with no response. An unknown cost
     * is never counted as 0, so `known` is exact only when `unknown` is 0.
     */
    graphqlPoints: GraphqlPoints;
    researchRequests: number;
    ceiling: number;
    refusals: number;
    /**
     * The lowest valid core `x-ratelimit-remaining` among the quota counters whose reset is still
     * in the future at the end of the run, by the guard's validity rules (`quotaReading`) and its
     * one estimate per counter (Q1), applied to every live GitHub API response the run made:
     * snapshot, session, and research alike. It is not the guard's estimate, which sees only
     * research responses and subtracts requests started since. Null with no live counter.
     */
    lastRemaining: number | null;
    /** That counter's reset as an ISO time, or null with no live counter. */
    lastReset: string | null;
    /**
     * Each quota counter seen this run, by reset, with its lowest reading, in order of reset. Two
     * counters whose resets differ by more than a few seconds, interleaving in the trace and
     * differing in `used`, are separate GitHub counters; resets a second apart are jitter.
     */
    counters: QuotaCounterReport[];
    /** Valid readings above an earlier reading with the same reset: non-monotonic steps. */
    risesWithinCounter: number;
    /**
     * GitHub API responses carrying `x-ratelimit-remaining` whose reading is not used: another
     * resource, an invalid remaining or reset, or a reset that is past or beyond the quota window.
     * A response without the header is not counted.
     */
    ignoredReadings: number;
    /** Present only when the recorder was built with `trace`; see `QuotaTraceEntry`. */
    trace?: QuotaTraceEntry[];
  };
};

export type GraphqlPoints = { known: number; unknown: number };

/** One quota counter the run saw: its reset as an ISO time and the lowest remaining it reported. */
export type QuotaCounterReport = { reset: string; lowestRemaining: number };

/**
 * One GitHub API response's rate-limit headers, in the order responses completed. No URL, token,
 * or body: `started` is the request's start order among GitHub API requests, so a response that
 * started earlier but completed later shows as out of order, and `phase` is the phase when the
 * request started. A header value that is not a short lowercase token or digit string is reported
 * as `invalid`.
 */
export type QuotaTraceEntry = {
  started: number;
  phase: DemandPhase;
  status: string;
  resource: string | null;
  limit: string | null;
  remaining: string | null;
  used: string | null;
  reset: string | null;
};

export type DemandRecorderOptions = Readonly<{
  /** Wall time in Unix milliseconds, for judging reset headers; `Date.now` by default. */
  wallNow?: () => number;
  /** Adds `github.trace` to the report. */
  trace?: boolean;
}>;

type Sample = {
  phase: DemandPhase;
  share: string;
  host: string;
  url: string;
  status: string;
  bytes: number;
  ms: number;
  /**
   * For a GitHub GraphQL request only: the point cost its response reported, or null when it is
   * missing or invalid.
   */
  graphqlCost?: number | null;
};

const shareStore = new AsyncLocalStorage<string>();
const UNATTRIBUTED = 'unattributed';
const CENSORING_REASONS: readonly (string | null)[] = ['budget', 'timeout', 'rate_limit'];
const RESEARCH_PHASES: readonly DemandPhase[] = ['upstream', 'advisories', 'signals'];
const TRACE_VALUE = /^[a-z0-9_]+$/;

function isGithubGraphql(url: string): boolean {
  return isGithubApi(url) && new URL(url).pathname === '/graphql';
}

/**
 * The `data.rateLimit.cost` a GraphQL response body reports, or null when the body is not JSON or
 * the cost is absent or not a non-negative whole number. The production reader selects
 * `rateLimit { cost }` but never reads it; the recorder parses its own copy of the body.
 */
export function graphqlCost(body: ArrayBuffer): number | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(body));
  } catch {
    return null;
  }
  const cost = (parsed as { data?: { rateLimit?: { cost?: unknown } } } | null)?.data?.rateLimit
    ?.cost;
  return typeof cost === 'number' && Number.isSafeInteger(cost) && cost >= 0 ? cost : null;
}

/**
 * The response with its body replaced by one that hands `onChunk` each chunk the consumer reads,
 * and no other: `countedResponse` counts them into a sample, and the publish-time recorder keeps
 * them (`publish-times.ts`). A reader that cancels part way (a share that stops a stream) is charged what it
 * read, as its share was, not the whole body: a copy read in full beside it over-counted. A body
 * the consumer never reads counts 0. A response whose body cannot be wrapped is returned as it is,
 * with no chunk seen.
 */
export function observedResponse(
  response: Response,
  onChunk: (chunk: Uint8Array) => void,
): Response {
  const source = response.body;
  if (!source) return response;
  // Taken on the consumer's first read, so a response that cannot be wrapped keeps its body.
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        reader ??= source.getReader();
        const part = await reader.read();
        if (part.done) {
          controller.close();
          return;
        }
        onChunk(part.value);
        controller.enqueue(part.value);
      },
      cancel(reason) {
        return (reader ?? source).cancel(reason);
      },
    },
    // No read ahead: a byte is counted only once the consumer asks for it.
    { highWaterMark: 0 },
  );
  let counted: Response;
  try {
    counted = new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  } catch {
    return response;
  }
  // The copy keeps what production checks of the original: where it came from and how.
  for (const key of ['url', 'redirected', 'type'] as const)
    Object.defineProperty(counted, key, { value: response[key], enumerable: true });
  return counted;
}

function countedResponse(response: Response, sample: Sample): Response {
  return observedResponse(response, (chunk) => {
    sample.bytes += chunk.byteLength;
  });
}

function githubCounts(samples: readonly Sample[]) {
  const github = samples.filter((sample) => isGithubApi(sample.url));
  const graphql = github.filter((sample) => sample.graphqlCost !== undefined);
  const points: GraphqlPoints = { known: 0, unknown: 0 };
  for (const { graphqlCost: cost } of graphql)
    if (typeof cost === 'number') points.known += cost;
    else points.unknown += 1;
  return {
    totalRequests: github.length,
    restRequests: github.length - graphql.length,
    graphqlRequests: graphql.length,
    graphqlPoints: points,
    researchRequests: github.filter((sample) => RESEARCH_PHASES.includes(sample.phase)).length,
  };
}

function traceValue(value: string | null): string | null {
  if (value === null) return null;
  return value.length <= limit('measureDemand.quotaTraceValueUnits') && TRACE_VALUE.test(value)
    ? value
    : 'invalid';
}

/**
 * Counts every request made through `fetch` against `share`. When labels nest, the outermost one
 * wins: a reader that builds another reader spends its own share.
 */
export function labelShare<F extends (url: string, init: RequestInit) => Promise<Response>>(
  share: string,
  fetch: F,
): F {
  const labeled = (url: string, init: RequestInit) =>
    shareStore.getStore() === undefined
      ? shareStore.run(share, () => fetch(url, init))
      : fetch(url, init);
  return labeled as F;
}

export type ResearchReader =
  | 'upstream'
  | 'advisory'
  | 'malware'
  | 'publishTimes'
  | 'metadata'
  | 'npmRegistry';

/**
 * The evidence allocation share a research reader, created during `phase`, reads against, or null
 * when the reader adds no label: outside signals, the npm registry reader belongs to collection's
 * registry share or to the upstream reader that built it.
 */
export function readerShare(reader: ResearchReader, phase: DemandPhase): string | null {
  switch (reader) {
    case 'upstream':
      return phase === 'signals' ? 'signals.upstream' : 'upstream';
    case 'advisory':
      return 'advisory';
    case 'npmRegistry':
      return phase === 'signals' ? 'signals.registry' : null;
    default:
      return `signals.${reader}`;
  }
}

type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

/**
 * Wraps a research reader factory so the reader it builds reads against `readerShare(reader, phase)`,
 * with the phase taken when the reader is built.
 */
export function labelReader<L, D extends { fetch: FetchLike }, R>(
  reader: ResearchReader,
  factory: (limits: L, deps: D) => R,
  phase: () => DemandPhase,
): (limits: L, deps: D) => R {
  return (limits, deps) => {
    const share = readerShare(reader, phase());
    return factory(
      limits,
      share === null ? deps : { ...deps, fetch: labelShare(share, deps.fetch) },
    );
  };
}

const STATUSES = ['available', 'partial', 'unavailable'] as const;

/**
 * Counts members' evidence states by category. Declaration (`basis`) records are not members and
 * are skipped. A member with several reasons in one category counts once under each.
 */
export function coverageCounts(changes: readonly DeepReadonly<PacketChange>[]): DemandCoverage {
  const coverage: DemandCoverage = {};
  for (const change of changes) {
    if ('basis' in change) continue;
    for (const [category, evidence] of Object.entries(change.evidence)) {
      const row = (coverage[category] ??= {
        available: 0,
        partial: 0,
        unavailable: 0,
        reasons: {},
      });
      const status = STATUSES.find((candidate) => candidate === evidence.status);
      if (status) row[status] += 1;
      for (const reason of new Set(evidence.reasons))
        row.reasons[reason] = (row.reasons[reason] ?? 0) + 1;
      if (category !== 'upstream' || change.ecosystem === 'actions') continue;
      const disposition = evidence.disposition ?? 'missing';
      row.dispositions ??= {};
      row.dispositions[disposition] = (row.dispositions[disposition] ?? 0) + 1;
    }
  }
  return coverage;
}

function addSample(table: Record<string, DemandRow>, key: string, sample: Sample): void {
  const row = (table[key] ??= { requests: 0, bytes: 0, maxMs: 0, statuses: {} });
  row.requests += 1;
  row.bytes += sample.bytes;
  row.maxMs = Math.max(row.maxMs, sample.ms);
  row.statuses[sample.status] = (row.statuses[sample.status] ?? 0) + 1;
}

export function createDemandRecorder(
  now: () => number,
  options: DemandRecorderOptions = {},
): {
  phase(): DemandPhase;
  observe(observation: ResearchObservation): void;
  wrap(
    fetch: (url: string, init: RequestInit) => Promise<Response>,
  ): (url: string, init: RequestInit) => Promise<Response>;
  report(
    units: DemandUnits,
    quota?: Readonly<{ refusals(): number }>,
    coverage?: DemandCoverage,
  ): DemandReport;
} {
  let phase: DemandPhase = 'pre-research';
  let stageStartedAt = 0;
  const samples: Sample[] = [];
  const stages: DemandReport['stages'] = [];
  const quotaOptions = {
    wallNow: options.wallNow ?? Date.now,
    windowMs: limit('research.githubQuota.windowMs'),
  };
  /** Lowest reading per counter, keyed by reset; counters are kept after they reset. */
  const quotaCounters = new Map<number, number>();
  let risesWithinCounter = 0;
  let ignoredReadings = 0;
  let githubStarted = 0;
  const trace: QuotaTraceEntry[] = [];

  // The guard's counter rule, without its count of requests started, since the recorder only
  // observes: each reset is its own counter, and within a counter only a lower remaining is kept.
  const readQuota = (
    url: string,
    response: Response,
    request: Readonly<{ started: number; phase: DemandPhase }>,
  ) => {
    if (options.trace) {
      const header = (name: string) => traceValue(response.headers.get(name));
      trace.push({
        ...request,
        status: String(response.status),
        resource: header('x-ratelimit-resource'),
        limit: header('x-ratelimit-limit'),
        remaining: header('x-ratelimit-remaining'),
        used: header('x-ratelimit-used'),
        reset: header('x-ratelimit-reset'),
      });
    }
    const reading = quotaReading(url, response, quotaOptions);
    if (!reading) {
      if (response.headers.has('x-ratelimit-remaining')) ignoredReadings += 1;
      return;
    }
    const lowest = quotaCounters.get(reading.reset);
    if (lowest !== undefined && reading.remaining > lowest) risesWithinCounter += 1;
    else quotaCounters.set(reading.reset, reading.remaining);
  };

  /** The lowest reading among counters whose reset is still in the future, with its reset. */
  const lowestLive = (): QuotaReading | null => {
    const now = quotaOptions.wallNow();
    let lowest: QuotaReading | null = null;
    for (const [reset, remaining] of quotaCounters) {
      if (reset <= now) continue;
      // A tie keeps the earlier reset, so the report doesn't depend on arrival order.
      if (
        !lowest ||
        remaining < lowest.remaining ||
        (remaining === lowest.remaining && reset < lowest.reset)
      )
        lowest = { remaining, reset };
    }
    return lowest;
  };

  const observe = (observation: ResearchObservation) => {
    if (observation.kind === 'stage-start') {
      phase = observation.stage;
      stageStartedAt = now();
      return;
    }
    stages.push({
      stage: observation.stage,
      outcome: observation.outcome,
      reason: observation.reason,
      ...(observation.limit ? { limit: observation.limit } : {}),
      ms: Math.round(now() - stageStartedAt),
    });
    phase = 'post-research';
  };

  const wrap = (fetch: (url: string, init: RequestInit) => Promise<Response>) => {
    return async (url: string, init: RequestInit): Promise<Response> => {
      const share = shareStore.getStore() ?? UNATTRIBUTED;
      const sampleBase = {
        phase,
        share,
        host: new URL(url).host,
        url,
        ...(isGithubGraphql(url) ? { graphqlCost: null } : {}),
      };
      const startedAt = now();
      const githubOrder = isGithubApi(url) ? ++githubStarted : 0;
      let response: Response;
      try {
        response = await fetch(url, init);
      } catch (error) {
        samples.push({ ...sampleBase, status: 'error', bytes: 0, ms: now() - startedAt });
        throw error;
      }
      const ms = now() - startedAt;
      // The recorder only observes: a failure here records what it can and never reaches the
      // production path, which still gets the response.
      try {
        if (githubOrder > 0)
          readQuota(url, response, { started: githubOrder, phase: sampleBase.phase });
      } catch {
        ignoredReadings += 1;
      }
      const status = String(response.status);
      const sample: Sample = { ...sampleBase, status, bytes: 0, ms };
      samples.push(sample);
      // GitHub charges a GraphQL request's points whatever the consumer reads, so the cost comes
      // from a full copy of the body. Its bytes still count only as the consumer reads them.
      if (sample.graphqlCost !== undefined)
        try {
          sample.graphqlCost = graphqlCost(await response.clone().arrayBuffer());
        } catch {
          // An unreadable copy of the body leaves the request's cost unknown (null).
        }
      return countedResponse(response, sample);
    };
  };

  const report = (
    units: DemandUnits,
    quota?: Readonly<{ refusals(): number }>,
    coverage: DemandCoverage = {},
  ): DemandReport => {
    const byPhaseHost: Record<string, DemandRow> = {};
    const byShare: Record<string, DemandRow> = {};
    const seenUrls = new Set<string>();
    let repeatedUrlRequests = 0;

    for (const sample of samples) {
      if (seenUrls.has(sample.url)) repeatedUrlRequests += 1;
      seenUrls.add(sample.url);
      addSample(byPhaseHost, `${sample.phase} ${sample.host}`, sample);
      addSample(byShare, sample.share, sample);
    }

    for (const row of [...Object.values(byPhaseHost), ...Object.values(byShare)])
      row.maxMs = Math.round(row.maxMs);
    const live = lowestLive();

    return {
      totalRequests: samples.length,
      repeatedUrlRequests,
      byPhaseHost,
      byShare,
      stages: stages.map((stage) => ({ ...stage })),
      censored: stages
        .filter((stage) => CENSORING_REASONS.includes(stage.reason))
        .map(({ stage, reason }) => ({ stage, reason: reason ?? '' })),
      units,
      coverage,
      github: {
        ...githubCounts(samples),
        ceiling: limit('research.githubQuota.researchCeiling'),
        refusals: quota?.refusals() ?? 0,
        lastRemaining: live?.remaining ?? null,
        lastReset: live ? new Date(live.reset).toISOString() : null,
        counters: [...quotaCounters]
          .sort(([a], [b]) => a - b)
          .map(([reset, lowestRemaining]) => ({
            reset: new Date(reset).toISOString(),
            lowestRemaining,
          })),
        risesWithinCounter,
        ignoredReadings,
        ...(options.trace ? { trace: trace.map((entry) => ({ ...entry })) } : {}),
      },
    };
  };

  return { phase: () => phase, observe, wrap, report };
}
