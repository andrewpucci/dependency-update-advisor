/**
 * Whether research.maxWork stopped the npm publish-time reader where its charge says (the
 * Publish-Time Token Charge Amendment, #523, H11 and H13), from what a demand measurement saw the
 * reader take. Tokens are counted again from the chunks the reader was given, never from its own
 * total, which would make the check circular. The report holds positions and counts only.
 */
import parser from 'stream-json/parser.js';
import type {
  createNpmPublishTimeReader,
  NpmTimesResult,
  PublishTimeLimits,
} from '../evidence/npm-publish-times.js';
import { packetLimits, type EvidenceReason } from '../schema.js';
import { observedResponse } from './demand.js';

/** One distinct read the publish-time reader was asked for, in the order it was asked. */
export type RecordedLookup = Readonly<{
  sent: boolean;
  outcome: 'times' | EvidenceReason;
  /** The body chunks the reader took, as they arrived; a stopped read's hold only a prefix. */
  chunks: readonly Uint8Array[];
}>;
type ChargedLimits = Pick<
  PublishTimeLimits,
  'maxWork' | 'maxTotalBytes' | 'workScale' | 'readWork' | 'tokenWork' | 'byteWork'
>;
export type PublishTimeRecording = Readonly<{
  limits: ChargedLimits;
  /** The run's decode slice, limit:packet.textBytes at its settings, which a string's tokens follow. */
  slice: number;
  lookups: readonly RecordedLookup[];
}>;
type Factory = typeof createNpmPublishTimeReader;

/** Records the one publish-time reader a run opens; production's results pass through unchanged. */
export function createPublishTimeRecorder(): {
  record(factory: Factory): Factory;
  recording(): PublishTimeRecording | null;
} {
  let recording: { limits: ChargedLimits; slice: number; lookups: RecordedLookup[] } | null = null;
  const record =
    (factory: Factory): Factory =>
    (value, dependencies) => {
      // The reader makes one read at a time, so the current read owns every fetch and chunk.
      let current = { sent: false, chunks: [] as Uint8Array[] };
      const opened = factory(value, {
        ...dependencies,
        fetch: async (url, init) => {
          const { chunks } = current;
          current.sent = true;
          return observedResponse(await dependencies.fetch(url, init), (chunk) => {
            chunks.push(chunk);
          });
        },
      });
      if (opened.kind !== 'ready') return opened;
      const lookups: RecordedLookup[] = [];
      // The report is made after the run, where the run's settings no longer apply.
      recording = { limits: opened.limits, slice: packetLimits().textBytes, lookups };
      const seen = new Set<string>();
      const read = async (target: unknown): Promise<NpmTimesResult> => {
        const lookup = (current = { sent: false, chunks: [] });
        const result = await opened.read(target);
        const key = JSON.stringify(target);
        // The reader answers a repeat from its own results, unsent and uncharged.
        if (lookup.sent || !seen.has(key))
          lookups.push({
            ...lookup,
            outcome: result.kind === 'times' ? 'times' : result.reason,
          });
        seen.add(key);
        return result;
      };
      return Object.freeze({ ...opened, read });
    };
  return { record, recording: () => recording };
}

/**
 * The parser tokens in `chunks`, decoded in slices of `slice` bytes and parsed as the reader does.
 * The parser is called without its stream, whose teardown drops buffered tokens, so a body cut short
 * or malformed still counts every token before that point.
 */
export async function countTokens(chunks: readonly Uint8Array[], slice: number): Promise<number> {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  // Called directly, the parser gives an async generator of tokens; its types describe the value a
  // stream-chain stage passes on instead.
  const parse = parser({
    packValues: false,
    streamValues: true,
    jsonStreaming: false,
  }) as unknown as (text: string) => AsyncIterable<unknown>;
  let tokens = 0;
  try {
    for (const chunk of chunks)
      for (let i = 0; i < chunk.length; i += slice) {
        const text = decoder.decode(chunk.subarray(i, i + slice), { stream: true });
        for await (const _token of parse(text)) tokens += 1;
      }
  } catch {
    // Malformed from here on: the reader took no token past this point either.
  }
  return tokens;
}

/** R1, whose recorded publish-time coverage is the floor (H11, rule 3). */
const R1_REPOSITORY = 'andrewpucci/dependency-update-advisor';
// oxlint-disable-next-line limits/no-literal-limit -- a pull request number, not a limit
const R1_PULL = 276;
/** The members that had a publish time in R1's run of 2026-11-30. */
// oxlint-disable-next-line limits/no-literal-limit -- a recorded result the report compares with, not a limit
const R1_PUBLISH_TIME_FLOOR = 61;

/** The least members that must have a publish time, or null for a run the floor was not recorded for. */
export function publishTimeFloor(run: {
  repository: string;
  pr: number;
  scale: number;
  settings: Readonly<Record<string, number>>;
}): number | null {
  const isR1 = run.repository === R1_REPOSITORY && run.pr === R1_PULL;
  const atRegister = run.scale === 1 && Object.keys(run.settings).length === 0;
  return isR1 && atRegister ? R1_PUBLISH_TIME_FLOOR : null;
}

/**
 * `no verdict` is a run that measured nothing: research did not complete, or no lookup gave times,
 * ended in budget or had any of its body delivered.
 */
export type RuleResult = 'met' | 'not met' | 'for the maintainer' | 'no verdict';
export type PublishTimeLookupRow = {
  position: number;
  sent: boolean;
  outcome: RecordedLookup['outcome'];
  bytes: number;
  tokens: number;
  chunks: number;
  largestChunk: number;
  /** In sub-units, as `total`, the running total after this lookup. */
  charge: number;
  total: number;
  /** The read failed partway for a reason other than budget, so its charge may be overstated. */
  upperBound: boolean;
};
export type PublishTimeReport = {
  /** The work cap, the charge and the least a read can spend, in sub-units. */
  cap: number;
  charge: { scale: number; read: number; token: number; byte: number; least: number };
  /** The largest refused chunk that always leaves less than the least a read can spend (H3). */
  largestRefusable: number;
  share: number;
  delivered: number;
  /** The position of the lookup the work cap stopped, or null when none reached it. */
  stop: number | null;
  /**
   * How far past the cap a sent stop's total went, in sub-units. Rule 1 can't see an undercharge
   * that stays inside the stop, but this shows it: much more than the charge of its last chunks.
   */
  pastCap: number | null;
  /** Lookups that gave no times, by reason. */
  reasons: Record<string, number>;
  covered: number;
  floor: number | null;
  rules: { workCap: RuleResult; nothingElse: RuleResult; floor: RuleResult | null };
  /** What rule 1 found wrong, by position; kept even when the run gives no verdict. */
  problems: string[];
  lookups: PublishTimeLookupRow[];
};

async function lookupRows({
  limits,
  slice,
  lookups,
}: PublishTimeRecording): Promise<PublishTimeLookupRow[]> {
  let total = 0;
  const rows: PublishTimeLookupRow[] = [];
  for (const [index, { sent, outcome, chunks }] of lookups.entries()) {
    const sizes = chunks.map((chunk) => chunk.byteLength);
    const bytes = sizes.reduce((sum, size) => sum + size, 0);
    const tokens = await countTokens(chunks, slice);
    const charge = sent ? limits.readWork + limits.tokenWork * tokens + limits.byteWork * bytes : 0;
    total += charge;
    rows.push({
      position: index + 1,
      sent,
      outcome,
      bytes,
      tokens,
      chunks: chunks.length,
      largestChunk: Math.max(0, ...sizes),
      charge,
      total,
      upperBound: bytes > 0 && outcome !== 'times' && outcome !== 'budget',
    });
  }
  return rows;
}

/** Rule 1 before the stop: the problem with a lookup that did not reach the cap, if any. */
function earlyProblem({ sent, outcome }: PublishTimeLookupRow): string | null {
  if (outcome !== 'budget') return null;
  return sent ? 'budget within the work cap' : 'refused unsent with enough work left';
}

/** Rule 1 at the stop: `enoughLeft` is false when too little was left to send the lookup at all. */
function stopProblem({ sent, outcome }: PublishTimeLookupRow, enoughLeft: boolean): string | null {
  if (sent && !enoughLeft) return 'sent with too little work left';
  return outcome === 'budget' ? null : `passed the work cap but ended in ${outcome}`;
}

type WorkLimits = { cap: number; least: number; largestRefusable: number };

/** Whether too little was left before the lookup to send it. */
const tooLittleLeft = ({ total, charge }: PublishTimeLookupRow, { cap, least }: WorkLimits) =>
  cap - (total - charge) < least;

/** Rule 1's problem with one lookup, given the one the work cap stopped, if any. */
function lookupProblem(
  row: PublishTimeLookupRow,
  stop: PublishTimeLookupRow | undefined,
  limits: WorkLimits,
): string | null {
  // The reader rejected the target, or its deadline had passed, before any charge. Only a repeat
  // gives times unsent, and repeats are not recorded, so any charge for one here went unseen.
  if (!row.sent && row.outcome !== 'budget')
    return row.outcome === 'times' ? 'gave times unsent' : null;
  if (!stop || row.position < stop.position) return earlyProblem(row);
  if (row === stop) return stopProblem(row, !tooLittleLeft(row, limits));
  return row.sent && stop.largestChunk <= limits.largestRefusable ? 'sent after the stop' : null;
}

/** H11, rule 1: the work cap stops the reader where the charge says, and nothing is sent after. */
function workCapRule(rows: readonly PublishTimeLookupRow[], limits: WorkLimits) {
  const { cap } = limits;
  const stop = rows.find(
    (row) =>
      (row.sent || row.outcome === 'budget') && (tooLittleLeft(row, limits) || row.total > cap),
  );
  const problems = rows.flatMap((row) => {
    const problem = lookupProblem(row, stop, limits);
    return problem ? [`lookup ${row.position}: ${problem}`] : [];
  });
  const sentAfter = stop && rows.some((row) => row.sent && row.position > stop.position);
  const result: RuleResult = problems.length ? 'not met' : sentAfter ? 'for the maintainer' : 'met';
  const pastCap = stop && stop.total > cap ? stop.total - cap : null;
  return { result, problems, stop: stop?.position ?? null, pastCap };
}

/** Whether the run gives a verdict (H11): it completed, and some lookup measured something. */
function measuredAnything(completed: boolean, rows: readonly PublishTimeLookupRow[]): boolean {
  const measured = ({ outcome, bytes }: PublishTimeLookupRow) =>
    outcome === 'times' || outcome === 'budget' || bytes > 0;
  return completed && rows.some(measured);
}

/**
 * The report on H11's target. `completed` is whether research did, `covered` the members with a
 * publish time, and `floor` the least that must have one, from `publishTimeFloor`.
 */
export async function publishTimeReport(
  recording: PublishTimeRecording,
  { completed, covered, floor }: { completed: boolean; covered: number; floor: number | null },
): Promise<PublishTimeReport> {
  const { limits } = recording;
  const cap = limits.maxWork * limits.workScale;
  const least = limits.readWork + limits.tokenWork + limits.byteWork;
  const largestRefusable = Math.floor(least / limits.byteWork);
  const lookups = await lookupRows(recording);
  const delivered = lookups.reduce((sum, row) => sum + row.bytes, 0);
  const reasons: Record<string, number> = {};
  for (const { outcome } of lookups)
    if (outcome !== 'times') reasons[outcome] = (reasons[outcome] ?? 0) + 1;
  const workCap = workCapRule(lookups, { cap, least, largestRefusable });
  const measured = measuredAnything(completed, lookups);
  const nothingElse: RuleResult =
    delivered <= limits.maxTotalBytes && !reasons.timeout ? 'met' : 'not met';
  const floorRule = (): RuleResult | null => {
    if (floor === null) return null;
    if (covered >= floor) return 'met';
    return workCap.result === 'met' && nothingElse === 'met' ? 'for the maintainer' : 'not met';
  };
  return {
    cap,
    charge: {
      scale: limits.workScale,
      read: limits.readWork,
      token: limits.tokenWork,
      byte: limits.byteWork,
      least,
    },
    largestRefusable,
    share: limits.maxTotalBytes,
    delivered,
    stop: workCap.stop,
    pastCap: workCap.pastCap,
    reasons,
    covered,
    floor,
    rules: measured
      ? { workCap: workCap.result, nothingElse, floor: floorRule() }
      : {
          workCap: 'no verdict',
          nothingElse: 'no verdict',
          floor: floor === null ? null : 'no verdict',
        },
    problems: workCap.problems,
    lookups,
  };
}
