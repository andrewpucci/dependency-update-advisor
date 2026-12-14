/**
 * The pure part of the parse-cost probe, which measures the harm points of the parse-count and
 * work caps (L11 Q8(a), #383): the documents it times, each built to fill a byte budget with the
 * densest form of one counted unit, the count of entries in a parsed value as the readers count
 * it, and the summaries it prints. The runner in run.ts and the timed child in measure.ts do the
 * I/O; everything here takes values.
 */
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type * as Format from '../../src/format.js';
import type * as Limits from '../../src/limits.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
// Loaded by path, not by a static import, so Node can run this file directly (see check.ts).
const { ALIAS_RADIX, DECIMAL_RADIX, FORMAT_VERSION } = (await import(
  pathToFileURL(join(ROOT, 'src/format.ts')).href
)) as typeof Format;
const { harmPoint } = (await import(
  pathToFileURL(join(ROOT, 'src/limits.ts')).href
)) as typeof Limits;

/**
 * The counters `npm run probe:parse-cost -- harm` runs, in order; a register entry may cite only
 * these (src/limits.test.ts checks it).
 */
export const COUNTERS = Object.freeze([
  'session',
  'registry',
  'npm',
  'research',
  'research-bytes',
  'toml',
  'workflow-nodes',
  'workflow-aliases',
  'workflow-occurrences',
  'dependabot-nodes',
  'dependabot-updates',
  'dependabot-roots',
  'graph-npm',
  'graph-uv',
  'claims',
] as const);
export type Counter = (typeof COUNTERS)[number];

/**
 * The byte sizes a counter measures at: `cap` halved `below` times, then doubled up to `cap`
 * doubled `above` times, so successive sizes double and the timings show how the cost grows.
 */
export function doublingSizes(cap: number, below: number, above: number): number[] {
  return Array.from({ length: below + above + 1 }, (_, index) =>
    Math.floor(cap * 2 ** (index - below)),
  );
}

/**
 * The id the npm graph stage gives the finding that records a member's search running out of work
 * (`note` in src/evidence/npm-graph.ts), the one place that stage reports it without a reason field.
 */
export function npmBudgetFindingId(memberId: string): string {
  const digest = createHash('sha256')
    .update(JSON.stringify([memberId, 'budget']))
    .digest('hex');
  return `npm:relationship:${digest}`;
}

/**
 * Whether a graph stage result reports running out of work: an unavailable result with reason
 * `budget`, or an inventory any of whose gaps, observations, verdicts or coverage gives `budget`
 * as a reason, or which holds an npm budget finding. Any other result kind is not a completed
 * stage either, so it throws.
 */
export function reportsBudget(result: unknown): boolean {
  const record = result as { kind?: unknown; reason?: unknown };
  if (record.kind === 'unavailable') {
    if (record.reason === 'budget') return true;
    throw new Error(`graph result unavailable: ${String(record.reason)}`);
  }
  if (record.kind !== 'inventory') throw new Error(`graph result ${String(record.kind)}`);
  const pending: unknown[] = [result];
  for (let item = pending.pop(); item !== undefined; item = pending.pop()) {
    if (typeof item !== 'object' || item === null) continue;
    if (namesBudget(item)) return true;
    for (const child of Object.values(item)) pending.push(child);
  }
  return false;
}

/** Whether one object of a graph result gives `budget` as its reason, or is an npm budget finding. */
function namesBudget(item: object): boolean {
  const fields = item as { reason?: unknown; reasons?: unknown; id?: unknown; memberId?: unknown };
  return (
    fields.reason === 'budget' ||
    (typeof fields.memberId === 'string' && fields.id === npmBudgetFindingId(fields.memberId)) ||
    (Array.isArray(fields.reasons) && fields.reasons.includes('budget'))
  );
}

/** Entries as the JSON readers count them: the properties or elements of each object or array. */
export function entryCount(value: unknown): number {
  let entries = 0;
  const pending = [value];
  for (let item = pending.pop(); item !== undefined; item = pending.pop()) {
    if (typeof item !== 'object' || item === null) continue;
    const children: unknown[] = Object.values(item);
    entries += children.length;
    for (const child of children) pending.push(child);
  }
  return entries;
}

/** `head`, then `unit` as many times as fits in `bytes` with `tail`, then `tail`; ASCII only. */
export function filled(head: string, unit: string, tail: string, bytes: number): string {
  const count = Math.floor((bytes - head.length - tail.length) / unit.length);
  if (count < 1) throw new Error('the byte budget holds no unit');
  return head + unit.repeat(count) + tail;
}

/**
 * JSON shapes: elements that are numbers (`0,`, the most entries a byte can hold), empty arrays or
 * empty objects. A container costs the walk more per entry than a number, so the containers give
 * fewer entries but cost more each; the harm point takes whichever shape costs most per entry,
 * since a form that costs less per entry would understate the harm.
 */
export const JSON_UNITS = Object.freeze({ numbers: '0,', flat: '[],', objects: '{},' });
export type JsonShape = keyof typeof JSON_UNITS;

/** A JSON array of one shape filling `bytes`; the last unit's comma is closed by a final `0`. */
export function jsonDocument(shape: JsonShape, bytes: number): string {
  return filled('[', JSON_UNITS[shape], '0]', bytes);
}

/** TOML shapes: array elements that are integers, or empty inline tables. */
export const TOML_UNITS = Object.freeze({ integers: '1,', tables: '{},' });
export type TomlShape = keyof typeof TOML_UNITS;

export function tomlDocument(shape: TomlShape, bytes: number): string {
  return filled('a=[', TOML_UNITS[shape], ']\n', bytes);
}

/**
 * Workflow documents for the actions reader, each with the `jobs` map it requires:
 * `nodes` is a flow sequence of one-character scalars, `aliases` a flow sequence of aliases to one
 * anchored scalar, and `occurrences` one job whose steps are each a `uses:` reference.
 */
export const WORKFLOW_SHAPES = Object.freeze({
  nodes: { head: 'jobs: {}\nx: [', unit: 'a,', tail: 'a]\n' },
  aliases: { head: 'jobs: {}\nx: &a a\ny: [', unit: '*a,', tail: '*a]\n' },
  occurrences: { head: 'jobs: {j: {steps: [', unit: '{uses: a/b@c},', tail: '{uses: a/b@c}]}}\n' },
});
export type WorkflowShape = keyof typeof WORKFLOW_SHAPES;

export function workflowDocument(shape: WorkflowShape, bytes: number): string {
  const { head, unit, tail } = WORKFLOW_SHAPES[shape];
  return filled(head, unit, tail, bytes);
}

/** Flow sequences of empty maps or empty sequences, for the composed-heap probe only. */
export const WORKFLOW_CONTAINERS = Object.freeze({
  maps: { head: 'jobs: {}\nx: [', unit: '{},', tail: '{}]\n' },
  sequences: { head: 'jobs: {}\nx: [', unit: '[],', tail: '[]]\n' },
});

export function containerWorkflowDocument(
  shape: keyof typeof WORKFLOW_CONTAINERS,
  bytes: number,
): string {
  const { head, unit, tail } = WORKFLOW_CONTAINERS[shape];
  return filled(head, unit, tail, bytes);
}

/**
 * The workflows the parse-peak probe reads at limit:w2.actions.maxFileBytes (L11, workflow parse
 * heap), each a `jobs` map and one dense form repeated: `head`, then `unit` as many times as fits,
 * then `tail`; a shape with `close` nests `unit` that many levels deep and closes each level. Flow
 * forms build the most token tree per byte, nested collections and deep nesting the most of all;
 * `brackets` and `commas` are malformed, a parse error and a composer error a byte, and so is
 * `doc-ends`, a document end a line, which the readers refuse at the second document.
 */
export const WORKFLOW_PARSE_SHAPES = Object.freeze({
  scalars: { head: 'jobs: {}\nx: [', unit: 'a,', tail: 'a]' },
  maps: { head: 'jobs: {}\nx: [', unit: '{},', tail: '{}]' },
  sequences: { head: 'jobs: {}\nx: [', unit: '[],', tail: '[]]' },
  'nested-scalars': { head: 'jobs: {}\nx: [', unit: '[a],', tail: '[a]]' },
  'nested-pairs': { head: 'jobs: {}\nx: [', unit: '[a,a],', tail: '[a]]' },
  'nested-maps': { head: 'jobs: {}\nx: [', unit: '{a},', tail: '{a}]' },
  'nested-entries': { head: 'jobs: {}\nx: [', unit: '[a:a],', tail: '[a]]' },
  'deep-sequences': { head: 'jobs: {}\nx: ', unit: '[', close: ']' },
  'deep-maps': { head: 'jobs: {}\nx: ', unit: '{', close: '}' },
  quoted: { head: 'jobs: {}\nx: [', unit: "'',", tail: "'']" },
  aliases: { head: 'jobs: {}\nx: &a a\ny: [', unit: '*a,', tail: '*a]' },
  'ambiguous-aliases': { head: 'jobs: {}\nx: &a a\ny: [', unit: '*a:,', tail: '*a]' },
  occurrences: { head: 'jobs: {j: {steps: [', unit: '{uses: a/b@c},', tail: '{uses: a/b@c}]}}' },
  'block-scalars': { head: 'jobs: {}\nx:\n', unit: '- a\n', tail: '- a' },
  'block-maps': { head: 'jobs: {}\nx:\n', unit: '- {}\n', tail: '- {}' },
  'block-nested': { head: 'jobs: {}\nx:\n', unit: '- [a]\n', tail: '- a' },
  comments: { head: 'jobs: {}\n', unit: '#\n', tail: '' },
  brackets: { head: 'jobs: {}\nx: [a]\n', unit: ']', tail: '' },
  commas: { head: 'jobs: {}\nx: [a', unit: ',', tail: 'a]' },
  'doc-ends': { head: 'jobs: {}\n', unit: '...\n', tail: '' },
});
export type WorkflowParseShape = keyof typeof WORKFLOW_PARSE_SHAPES;

/** A parse-probe workflow of exactly `bytes` ASCII bytes, padded with spaces before its newline. */
export function workflowParseDocument(shape: WorkflowParseShape, bytes: number): string {
  const form: { head: string; unit: string; tail?: string; close?: string } =
    WORKFLOW_PARSE_SHAPES[shape];
  const tail = form.tail ?? '';
  const room = bytes - 1 - form.head.length;
  const count =
    form.close === undefined ? Math.floor((room - tail.length) / form.unit.length) : room >> 1;
  if (count < 1) throw new Error('the byte budget holds no unit');
  const text =
    form.head +
    form.unit.repeat(count) +
    (form.close === undefined ? tail : form.close.repeat(count));
  return `${text}${' '.repeat(bytes - 1 - text.length)}\n`;
}

/**
 * A workflow that anchors a flow map of `keys` one-character values and aliases it `aliases` times
 * in a flow sequence (L11 exit D7(a)): every alias composes the anchored map again as new plain
 * values, so the composed node count grows with keys × aliases while the bytes read stay small.
 * Keys are distinct base-36 names.
 */
export function anchoredWorkflowDocument(keys: number, aliases: number): string {
  if (keys === 0)
    return `jobs: {}\nx: &a {}\ny: [${Array.from({ length: aliases }, () => '*a').join(', ')}]\n`;
  const entries = Array.from({ length: keys }, (_, index) => `${index.toString(ALIAS_RADIX)}: a`);
  return `jobs: {}\nx: &a {${entries.join(', ')}}\ny: [${Array.from({ length: aliases }, () => '*a').join(', ')}]\n`;
}

/**
 * Dependabot documents for the roots reader: `nodes` is a flow sequence of scalars under a key the
 * reader ignores, `updates` repeats one npm entry, and `roots` lists distinct npm directories.
 */
export const DEPENDABOT_SHAPES = ['nodes', 'updates', 'roots'] as const;
export type DependabotShape = (typeof DEPENDABOT_SHAPES)[number];

const DEPENDABOT_HEAD = `version: ${FORMAT_VERSION.dependabotConfig}\n`;
const NPM_ENTRY = '{package-ecosystem: npm, directory: /},';

export function dependabotDocument(shape: DependabotShape, bytes: number): string {
  if (shape === 'nodes') return filled(`${DEPENDABOT_HEAD}updates: []\nx: [`, 'a,', 'a]\n', bytes);
  if (shape === 'updates') return filled(`${DEPENDABOT_HEAD}updates: [`, NPM_ENTRY, ']\n', bytes);
  const head = `${DEPENDABOT_HEAD}updates: [{package-ecosystem: npm, directories: [`;
  const tail = ']}]\n';
  // Base-36 names keep each directory short and distinct.
  const names: string[] = [];
  let size = head.length + tail.length;
  for (let index = 0; ; index++) {
    const name = `/${index.toString(ALIAS_RADIX)},`;
    if (size + name.length > bytes) break;
    names.push(name);
    size += name.length;
  }
  return head + names.join('') + tail;
}

/** uv graph shapes: each package depends on the next (`chain`), or the project on all (`star`). */
export const GRAPH_SHAPES = ['chain', 'star'] as const;
export type GraphShape = (typeof GRAPH_SHAPES)[number];

const UV_HEAD = `version=1\nrevision=${FORMAT_VERSION.uvLockRevisions[0]}\nrequires-python=">=3.11"\n`;
const uvName = (index: number) => `p${index.toString(ALIAS_RADIX)}`;
const uvDependency = (index: number) => `{name="${uvName(index)}"}`;

/**
 * A uv project manifest and lock whose packages fill `bytes`, in one graph shape. The last
 * package's version is `lastVersion`, so a base and a head differ in exactly one member.
 */
export function uvProject(shape: GraphShape, bytes: number, lastVersion: string) {
  const entry = (index: number, next: boolean, version: string) =>
    `[[package]]\nname="${uvName(index)}"\nversion="${version}"\nsource={registry="https://pypi.org/simple"}\n` +
    (next ? `dependencies=[${uvDependency(index + 1)}]\n` : '');
  // Sized with the longest form of each entry, so the lock never passes `bytes`.
  let count = 0;
  let size = UV_HEAD.length;
  for (;;) {
    const packageSize = entry(count, true, lastVersion).length;
    const rootSize = (uvDependency(count).length + 1) * (shape === 'star' ? 2 : 0);
    if (size + packageSize + rootSize + entry(0, true, lastVersion).length * 2 > bytes) break;
    size += packageSize + rootSize;
    count++;
  }
  const direct = shape === 'star' ? Array.from({ length: count }, (_, i) => i) : [0];
  const root =
    `[[package]]\nname="project"\nsource={editable="."}\ndependencies=[${direct.map(uvDependency).join(',')}]\n` +
    `[package.metadata]\nrequires-dist=[${direct.map((i) => `{name="${uvName(i)}",specifier=">=1"}`).join(',')}]\n`;
  const packages = Array.from({ length: count }, (_, i) =>
    entry(i, shape === 'chain' && i < count - 1, i === count - 1 ? lastVersion : '1'),
  );
  const manifest = `[project]\nname="project"\nrequires-python=">=3.11"\ndependencies=[${direct.map((i) => `"${uvName(i)}>=1"`).join(',')}]\n`;
  return { manifest, lock: UV_HEAD + root + packages.join(''), packages: count };
}

/**
 * An npm manifest and lockfile (version 3) whose packages fill `bytes`, in one graph shape; as in
 * `uvProject`, the last package's version is `lastVersion`. `integrity` is the SRI string each
 * package carries.
 */
export function npmProject(
  shape: GraphShape,
  bytes: number,
  lastVersion: string,
  integrity: string,
) {
  const entry = (index: number, next: boolean, version: string) => ({
    version,
    integrity,
    resolved: `https://registry.npmjs.org/${uvName(index)}/-/${uvName(index)}-${version}.tgz`,
    ...(next ? { dependencies: { [uvName(index + 1)]: '^1' } } : {}),
  });
  const sized = (count: number) => {
    const direct = shape === 'star' ? Array.from({ length: count }, (_, i) => i) : [0];
    const manifest = { dependencies: Object.fromEntries(direct.map((i) => [uvName(i), '^1'])) };
    const packages: Record<string, unknown> = { '': manifest };
    for (let i = 0; i < count; i++)
      packages[`node_modules/${uvName(i)}`] = entry(
        i,
        shape === 'chain' && i < count - 1,
        i === count - 1 ? lastVersion : '1.0.0',
      );
    return {
      manifest: JSON.stringify(manifest),
      lock: JSON.stringify({ lockfileVersion: FORMAT_VERSION.npmLockfile, packages }),
    };
  };
  // The largest count that fits, by bisection on the serialized size.
  let low = 1;
  let high = 1;
  while (sized(high).lock.length <= bytes) high *= 2;
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if (sized(middle).lock.length <= bytes) low = middle;
    else high = middle;
  }
  return { ...sized(low), packages: low };
}

/**
 * The smallest value at which `passes` holds, by doubling from 1 and then bisecting; `passes`
 * must be monotone. Null when it fails at `limit`.
 */
export async function smallestPassing(
  passes: (value: number) => boolean | Promise<boolean>,
  limit: number,
): Promise<number | null> {
  if (!(await passes(limit))) return null;
  let high = 1;
  while (high < limit && !(await passes(high))) high = Math.min(limit, high * 2);
  let low = Math.floor(high / 2);
  if (high === 1) return 1;
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if (await passes(middle)) high = middle;
    else low = middle;
  }
  return high;
}

/** Runs at one old space that must all complete before the parse-peak probe keeps it. */
// oxlint-disable-next-line no-magic-numbers, limits/no-literal-limit -- probe policy, not a limit (approved by the maintainer on 2026-12-13)
export const CONFIRMING_RUNS = 20;

/**
 * The smallest value from `start` up to `limit` at which `runs` runs of `completes` all succeed,
 * with the values passed over. Near its threshold a heap-limited read completes only sometimes, so
 * a bisection lands where one run happened to pass; this steps up from there until none fails.
 * Runs go `concurrency` at a time, and a value is passed over at its first failure. Null when no
 * value up to `limit` passes them all.
 */
export async function confirmedMinimum(
  completes: (value: number) => Promise<boolean>,
  start: number,
  limit: number,
  runs: number,
  concurrency: number,
): Promise<{ value: number; passedOver: number[] } | null> {
  const passedOver: number[] = [];
  for (let value = start; value <= limit; value++) {
    let completed = 0;
    while (completed < runs) {
      const batch = Math.min(concurrency, runs - completed);
      const outcomes = await Promise.all(Array.from({ length: batch }, () => completes(value)));
      if (outcomes.includes(false)) break;
      completed += batch;
    }
    if (completed === runs) return { value, passedOver };
    passedOver.push(value);
  }
  return null;
}

/**
 * Lines for the corroboration claim regexes, each exactly `length` code units, that make a
 * backtracking matcher do the most work: `link` opens a Markdown link whose URL never closes,
 * repeated, so each opening restarts a scan of up to 1,024 URL characters; `bumps` is a claim
 * whose last version runs to the end of the line; `plain` is text no regex matches.
 */
export const CLAIM_SHAPES = ['link', 'bumps', 'plain'] as const;
export type ClaimShape = (typeof CLAIM_SHAPES)[number];

export function claimLine(shape: ClaimShape, length: number): string {
  const unit = { link: '[a](https://', bumps: '', plain: 'a' }[shape];
  const text = shape === 'bumps' ? `Bumps a from 1 to 1${'1'.repeat(length)}` : unit.repeat(length);
  return text.slice(0, length);
}

/** The ratios of successive timings, which stay near 2 per doubling when the cost is linear. */
export function doublingRatios(timings: readonly number[]): number[] {
  return timings.slice(1).map((ms, index) => ms / (timings[index] as number));
}

/** Aggregate figures only: a summary never names a document. */
export type CountSummary = { documents: number; largest: number };

export function summarizeCounts(counts: readonly number[]): CountSummary {
  return { documents: counts.length, largest: Math.max(0, ...counts) };
}

/** The slowest and the median of a set of timings, in milliseconds. */
export function timingSummary(timings: readonly number[]): { slowestMs: number; medianMs: number } {
  const sorted = [...timings].sort((a, b) => a - b);
  if (sorted.length === 0) throw new Error('no timings');
  return {
    slowestMs: sorted[sorted.length - 1] as number,
    medianMs: sorted[Math.floor(sorted.length / 2)] as number,
  };
}

/** Separate processes a harm fit's timings come from (HARM_FIT_RULE in src/limits.ts). */
// oxlint-disable-next-line no-magic-numbers, limits/no-literal-limit -- probe policy, not a limit (approved 2026-11-28, #383)
export const LEAST_INVOCATIONS = 3;

/** One timed size as measure.ts prints it. */
export type TimedPoint = {
  counter: string;
  shape: string;
  bytes: number;
  units: number;
  slowestMs: number;
  medianMs: number;
};

/** A size combined over invocations: the slowest run of any, and how far the invocations differ. */
export type CombinedPoint = TimedPoint & { invocations: number; spread: number };

/**
 * Each size's slowest run across separate invocations of measure.ts, which a harm point uses, and
 * the spread: the slowest invocation's slowest run over the fastest invocation's. The median is
 * the largest of the invocations' medians. Every invocation must time the same sizes.
 */
export function combineInvocations(
  invocations: readonly (readonly TimedPoint[])[],
): CombinedPoint[] {
  const [first] = invocations;
  if (first === undefined) throw new Error('no invocations');
  return first.map((point, index) => {
    const same = invocations.map((points) => points[index]);
    if (
      same.some(
        (p) => p?.shape !== point.shape || p.bytes !== point.bytes || p.units !== point.units,
      )
    )
      throw new Error('the invocations timed different sizes');
    const slowest = same.map((p) => (p as TimedPoint).slowestMs);
    return {
      ...point,
      slowestMs: Math.max(...slowest),
      medianMs: Math.max(...same.map((p) => (p as TimedPoint).medianMs)),
      invocations: invocations.length,
      spread: Math.max(...slowest) / Math.min(...slowest),
    };
  });
}

/* oxlint-disable no-magic-numbers, limits/no-literal-limit -- measurement rounding, not a limit */
/** The digits a rounding first trims to, so binary noise cannot add a step. */
const NOISE_DIGITS = 6;

/** `value` rounded down to `figures` significant figures. */
export function roundDownSignificant(value: number, figures: number): number {
  if (!(value > 0)) throw new Error('only a positive value rounds');
  const scale = DECIMAL_RADIX ** (Math.floor(Math.log10(value)) - figures + 1);
  // Rounded to a few more digits first, so binary noise cannot drop a step.
  return Number(
    (Math.floor(Number((value / scale).toFixed(NOISE_DIGITS))) * scale).toPrecision(figures),
  );
}

/** `value` rounded up to `figures` significant figures. */
export function roundUpSignificant(value: number, figures: number): number {
  if (!(value > 0)) throw new Error('only a positive value rounds');
  const scale = DECIMAL_RADIX ** (Math.floor(Math.log10(value)) - figures + 1);
  // Rounded to a few more digits first, so binary noise cannot add a step.
  return Number(
    (Math.ceil(Number((value / scale).toFixed(NOISE_DIGITS))) * scale).toPrecision(figures),
  );
}

/** The least-squares slope of log time on log count: the exponent the cost grows by. */
export function fitExponent(units: readonly number[], slowestMs: readonly number[]): number {
  const xs = units.map(Math.log);
  const ys = slowestMs.map(Math.log);
  const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
  const mx = mean(xs);
  const my = mean(ys);
  const covariance = xs.reduce((sum, x, index) => sum + (x - mx) * ((ys[index] as number) - my), 0);
  const variance = xs.reduce((sum, x) => sum + (x - mx) ** 2, 0);
  return covariance / variance;
}

/**
 * The rounding rule of a harm fit, the one the register's figures follow: the per-unit cost is
 * rounded up to COST_FIGURES significant figures, and the exponent up to EXPONENT_DECIMALS
 * decimals and to at least 1, since a fit below linear would extrapolate a later harm point.
 */
const COST_FIGURES = 4;
const EXPONENT_DECIMALS = 2;
/* oxlint-enable no-magic-numbers, limits/no-literal-limit */
export const HARM_FIT_ROUNDING = Object.freeze({
  costFigures: COST_FIGURES,
  exponentDecimals: EXPONENT_DECIMALS,
});

export type HarmFit = {
  /** The largest count timed, the curve's anchor. */
  count: number;
  /** The slowest run at that count, over the count, rounded up. */
  msPerUnit: number;
  /** The fitted exponent, rounded up, at least 1. */
  exponent: number;
  /** The fitted exponent before rounding. */
  fitted: number;
  /** The harm point at `deadlineMs` (harmPoint in src/limits.ts). */
  harm: number;
  /** How far beyond the largest count timed the harm point lies: harm ÷ count. */
  extrapolation: number;
};

/** The harm point of one shape's series of timings, at the evidence deadline `deadlineMs`. */
export function harmFit(
  units: readonly number[],
  slowestMs: readonly number[],
  deadlineMs: number,
): HarmFit {
  const count = units.at(-1) as number;
  const fitted = fitExponent(units, slowestMs);
  const decimals = DECIMAL_RADIX ** HARM_FIT_ROUNDING.exponentDecimals;
  const exponent = Math.max(
    1,
    Math.ceil(Number((fitted * decimals).toFixed(NOISE_DIGITS))) / decimals,
  );
  const msPerUnit = roundUpSignificant(
    (slowestMs.at(-1) as number) / count,
    HARM_FIT_ROUNDING.costFigures,
  );
  const harm = harmPoint(deadlineMs, msPerUnit, count, exponent);
  return { count, msPerUnit, exponent, fitted, harm, extrapolation: harm / count };
}

/** One packument as `npm run probe:parse-cost -- packument` read it: decoded bytes and tokens. */
export type PackumentPoint = { bytes: number; tokens: number };

/** Significant figures the packument rate is rounded to, as the harm fits' per-unit cost is. */
export const PACKUMENT_RATE_FIGURES = HARM_FIT_ROUNDING.costFigures;

/**
 * The rate limit:npm.packumentMinTokensPerByte records: the lowest tokens per decoded byte of any
 * packument read, rounded down, since a lower rate gives a larger byte share. The share it sets
 * lets the work cap bind first on every packument at or above that rate, to within one network
 * chunk plus parser lag: the reader charges each chunk's bytes before it parses that chunk's
 * tokens (debitBytes, src/evidence/npm-publish-times.ts), so at the boundary the byte cap can trip
 * up to one chunk early (#480, approved by the maintainer on 2026-11-30 at 01:06Z).
 */
export function packumentMinTokensPerByte(points: readonly PackumentPoint[]): number {
  if (points.length === 0 || points.some((point) => point.bytes <= 0))
    throw new Error('packument points need decoded bytes');
  return roundDownSignificant(
    Math.min(...points.map((point) => point.tokens / point.bytes)),
    PACKUMENT_RATE_FIGURES,
  );
}

/*
 * The publish-time token weight probe (`npm run probe:parse-cost -- publish-times`, the
 * Publish-Time Token Weight Amendment in docs/specs/SPEC-limit-register.md, #514). Every cost is
 * in milliseconds, computed from unrounded inputs; only printed values are rounded (roundUpCost).
 */

/** One timed read of the publish-time reader: its tokens, decoded bytes and slowest run. */
export type CostPoint = { tokens: number; bytes: number; slowestMs: number };

/**
 * The work unit's cost a unit at `count` units (P1 item 3): on the harm curve through the largest
 * count timed, N, at the unrounded slowest run there over N, c, growing as the count to the power
 * of the fitted exponent k (fitExponent, unrounded, at least 1), so c × (count ÷ N)^(k − 1).
 */
export function workUnitCostAt(
  units: readonly number[],
  slowestMs: readonly number[],
  count: number,
): number {
  const largest = units.at(-1) as number;
  const exponent = Math.max(1, fitExponent(units, slowestMs));
  return ((slowestMs.at(-1) as number) / largest) * (count / largest) ** (exponent - 1);
}

/**
 * The least-squares line of time on tokens across the live packuments (P1 item 6). The intercept
 * is a fit parameter, not the cost a read: that is timed on its own (liveEnvelope's `readMs`).
 */
export function leastSquares(points: readonly Pick<CostPoint, 'tokens' | 'slowestMs'>[]): {
  slopeMs: number;
  interceptMs: number;
} {
  if (points.length < 2) throw new Error('a line needs two points');
  const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
  const mx = mean(points.map((point) => point.tokens));
  const my = mean(points.map((point) => point.slowestMs));
  const covariance = points.reduce(
    (sum, point) => sum + (point.tokens - mx) * (point.slowestMs - my),
    0,
  );
  const variance = points.reduce((sum, point) => sum + (point.tokens - mx) ** 2, 0);
  if (variance === 0) throw new Error('a slope needs live packuments with different token counts');
  const slopeMs = covariance / variance;
  return { slopeMs, interceptMs: my - slopeMs * mx };
}

/**
 * The live upper-envelope cost a token e (P1 item 6): the largest (time − r) ÷ tokens over the
 * packuments, against the measured cost a read r, so r + e × tokens is at least every packument's
 * time.
 */
export function liveEnvelope(
  points: readonly Pick<CostPoint, 'tokens' | 'slowestMs'>[],
  readMs: number,
): number {
  if (points.length === 0 || points.some((point) => point.tokens <= 0))
    throw new Error('the envelope needs points with tokens');
  const envelope = Math.max(...points.map((point) => (point.slowestMs - readMs) / point.tokens));
  // Only timing noise can make every packument read faster than the empty one; say so here, not
  // as roundUpCost's bare refusal of a negative cost.
  if (envelope < 0) throw new Error('every live packument read faster than the cost a read, r');
  return envelope;
}

/**
 * The crafted envelope (P1 item 7): the token cost A, the largest cost a token over the
 * token-dense points, and the byte cost B, the largest (time − A × tokens) ÷ bytes over every
 * crafted point, floored at 0, so A × tokens + B × bytes is at least every point's time.
 */
export function craftedEnvelope(
  tokenDense: readonly CostPoint[],
  all: readonly CostPoint[],
): { tokenMs: number; byteMs: number } {
  if (tokenDense.length === 0 || [...tokenDense, ...all].some((p) => p.tokens <= 0 || p.bytes <= 0))
    throw new Error('the envelope needs points with tokens and bytes');
  const tokenMs = Math.max(...tokenDense.map((point) => point.slowestMs / point.tokens));
  const byteMs = Math.max(
    0,
    ...all.map((point) => (point.slowestMs - tokenMs * point.tokens) / point.bytes),
  );
  return { tokenMs, byteMs };
}

/** A printed cost: rounded up to the harm fits' significant figures, with 0 kept as 0. */
export function roundUpCost(value: number): number {
  if (value < 0 || !Number.isFinite(value)) throw new Error('a cost is finite and not negative');
  return value === 0 ? 0 : roundUpSignificant(value, HARM_FIT_ROUNDING.costFigures);
}

/** A cost over the work unit's cost a unit (P1 item 8), both unrounded, then rounded up. */
export function costRatio(costMs: number, unitMs: number): number {
  if (!(unitMs > 0)) throw new Error('the work unit must cost something');
  return roundUpCost(costMs / unitMs);
}

/**
 * One line of `measure.ts publish-times`: a timed point, with the chunk size a publish-time read
 * was fed in. The work unit's points have none: each is parsed whole.
 */
export type ProbeTimedPoint = TimedPoint & { chunkBytes?: number };

/**
 * What the probe needs besides the timings: its crafted shapes, the token-dense ones among them,
 * the work cap and the deadline.
 */
export type PublishTimeOptions = {
  shapes: readonly string[];
  tokenDense: readonly string[];
  maxWork: number;
  deadlineMs: number;
};

/** The three counts a work-unit cost is taken at, for each ratio (P1 item 8). */
export type AtCounts = { largest: number; smallest: number; maxWork: number };

/** Every value `npm run probe:parse-cost -- publish-times` prints (P1 items 1 to 8). */
export type PublishTimeResults = {
  /** Each invocation's points, with only the known fields, from which the rest recomputes. */
  invocations: ProbeTimedPoint[][];
  points: {
    counter: string;
    shape: string;
    bytes: number;
    units: number;
    chunkBytes?: number;
    slowestMs: number;
    medianMs: number;
    spread: number;
  }[];
  shapes: {
    shape: string;
    chunkBytes: number;
    bytes: number;
    msPerToken: number;
    msPerByte: number;
  }[];
  workUnit: {
    units: number[];
    slowestMs: number[];
    fit: HarmFit;
    atLargestMs: number;
    atSmallestMs: number;
    atMaxWorkMs: number;
    maxWork: number;
  };
  readMs: number;
  live: { position: number; bytes: number; tokens: number; slowestMs: number }[];
  liveCosts: { slopeMs: number; envelopeMs: number };
  crafted: { tokenMs: number; byteMs: number };
  ratios: Record<'tokenCost' | 'byteCost' | 'liveEnvelope' | 'liveSlope', AtCounts>;
};

const LIVE_SHAPE = /^packument (\d+)$/u;
const EMPTY_SHAPE = 'empty packument';
const WORK_UNIT = { counter: 'research', shape: 'objects' };

/**
 * A point with only the fields the probe prints, after checking its shape is one the probe makes: a
 * crafted shape in `shapes`, the empty packument, a live packument by position, or the work unit.
 * So no package name a point might carry, in a field or as its shape, is printed.
 */
function probePoint(point: ProbeTimedPoint, shapes: readonly string[]): ProbeTimedPoint {
  const known =
    point.counter === WORK_UNIT.counter
      ? point.shape === WORK_UNIT.shape
      : point.counter === 'publish-times' &&
        (point.shape === EMPTY_SHAPE ||
          LIVE_SHAPE.test(point.shape) ||
          shapes.includes(point.shape));
  if (!known) throw new Error('unknown shape in the probe output');
  const chunked = point.counter !== WORK_UNIT.counter;
  if (chunked !== (typeof point.chunkBytes === 'number'))
    throw new Error('a publish-time point has a chunk size and a work-unit point has none');
  return {
    counter: point.counter,
    shape: point.shape,
    bytes: point.bytes,
    units: point.units,
    ...(chunked ? { chunkBytes: point.chunkBytes } : {}),
    slowestMs: point.slowestMs,
    medianMs: point.medianMs,
  };
}

/**
 * One invocation's line, printed as soon as it finishes so a later failure keeps its timings:
 * every point with only the printed fields (probePoint). The results recompute from these lines.
 */
export function publishTimeInvocationLine(
  points: readonly ProbeTimedPoint[],
  shapes: readonly string[],
): string {
  return JSON.stringify({ invocation: points.map((point) => probePoint(point, shapes)) });
}

/**
 * The probe's results from its invocations (HARM_FIT_RULE: at least 3, each point's slowest run
 * across them): every point, each crafted point's cost a token and a byte, the work unit's fit and
 * its cost a unit at the largest and smallest counts timed and at `maxWork`, the cost a read r, the
 * live packuments by position, the live slope and envelope e, the crafted envelope A and B, and
 * each of A, B, e and the slope over the work unit's cost at each count. Costs are rounded up
 * (roundUpCost) from unrounded inputs, and only known fields and shapes are kept, so no package
 * name a point might carry is printed. A falling live slope, which only timing noise can produce
 * (a larger packument cannot cost less to read), prints as 0, as does its ratio; the points it
 * came from are printed as measured.
 */
export function publishTimeResults(
  invocations: readonly (readonly ProbeTimedPoint[])[],
  options: PublishTimeOptions,
): PublishTimeResults {
  if (invocations.length < LEAST_INVOCATIONS) throw new Error('the probe needs 3 invocations');
  const checked = invocations.map((points) =>
    points.map((point) => probePoint(point, options.shapes)),
  );
  const chunks = (checked[0] as readonly ProbeTimedPoint[]).map((point) => point.chunkBytes);
  // combineInvocations follows the first invocation, so a later one's extra points would be lost.
  if (checked.some((points) => points.length !== chunks.length))
    throw new Error('the invocations timed different points');
  if (checked.some((points) => points.some((point, index) => point.chunkBytes !== chunks[index])))
    throw new Error('the invocations timed different chunk sizes');
  const combined = combineInvocations(checked).map((point, index) => ({
    counter: point.counter,
    shape: point.shape,
    bytes: point.bytes,
    units: point.units,
    ...(chunks[index] === undefined ? {} : { chunkBytes: chunks[index] }),
    slowestMs: point.slowestMs,
    medianMs: point.medianMs,
    spread: point.spread,
  }));
  const work = combined.filter(
    (point) => point.counter === WORK_UNIT.counter && point.shape === WORK_UNIT.shape,
  );
  const probe = combined.filter((point) => point.counter === 'publish-times');
  const empty = probe.filter((point) => point.shape === EMPTY_SHAPE);
  const live = probe.filter((point) => LIVE_SHAPE.test(point.shape));
  const crafted = probe.filter(
    (point) => point.shape !== EMPTY_SHAPE && !LIVE_SHAPE.test(point.shape),
  );
  const unknown = combined.filter((point) => !work.includes(point) && !probe.includes(point));
  if (unknown.length > 0 || crafted.some((point) => !options.shapes.includes(point.shape)))
    throw new Error('unknown shape in the probe output');
  if (empty.length !== 1 || work.length < 2 || live.length < 2 || crafted.length === 0)
    throw new Error(
      'the probe output lacks the cost a read, the work unit, or live or crafted points',
    );
  const cost = (point: { units: number; bytes: number; slowestMs: number }) => ({
    tokens: point.units,
    bytes: point.bytes,
    slowestMs: point.slowestMs,
  });
  const units = work.map((point) => point.units);
  const slowestMs = work.map((point) => point.slowestMs);
  const at = (count: number) => workUnitCostAt(units, slowestMs, count);
  const unit = {
    largest: at(units.at(-1) as number),
    smallest: at(units[0] as number),
    maxWork: at(options.maxWork),
  };
  const readMs = (empty[0] as { slowestMs: number }).slowestMs;
  const { slopeMs } = leastSquares(live.map(cost));
  const envelopeMs = liveEnvelope(live.map(cost), readMs);
  const { tokenMs, byteMs } = craftedEnvelope(
    crafted.filter((point) => options.tokenDense.includes(point.shape)).map(cost),
    crafted.map(cost),
  );
  const ratio = (value: number): AtCounts => ({
    largest: costRatio(value, unit.largest),
    smallest: costRatio(value, unit.smallest),
    maxWork: costRatio(value, unit.maxWork),
  });
  return {
    invocations: checked,
    points: combined,
    shapes: crafted.map((point) => ({
      shape: point.shape,
      // A publish-time point always has a chunk size (probePoint).
      chunkBytes: point.chunkBytes as number,
      bytes: point.bytes,
      msPerToken: roundUpCost(point.slowestMs / point.units),
      msPerByte: roundUpCost(point.slowestMs / point.bytes),
    })),
    workUnit: {
      units,
      slowestMs,
      fit: harmFit(units, slowestMs, options.deadlineMs),
      atLargestMs: roundUpCost(unit.largest),
      atSmallestMs: roundUpCost(unit.smallest),
      atMaxWorkMs: roundUpCost(unit.maxWork),
      maxWork: options.maxWork,
    },
    readMs: roundUpCost(readMs),
    live: live.map((point) => ({
      position: Number((LIVE_SHAPE.exec(point.shape) as RegExpExecArray)[1]),
      bytes: point.bytes,
      tokens: point.units,
      slowestMs: point.slowestMs,
    })),
    liveCosts: { slopeMs: roundUpCost(Math.max(0, slopeMs)), envelopeMs: roundUpCost(envelopeMs) },
    crafted: { tokenMs: roundUpCost(tokenMs), byteMs: roundUpCost(byteMs) },
    ratios: {
      tokenCost: ratio(tokenMs),
      byteCost: ratio(byteMs),
      liveEnvelope: ratio(envelopeMs),
      liveSlope: ratio(Math.max(0, slopeMs)),
    },
  };
}

/*
 * The publish-time charge (the Publish-Time Token Charge Amendment in
 * docs/specs/SPEC-limit-register.md, #523): what a read, a parser token and a decoded byte cost in
 * research work units, priced at the work unit's cost a unit at the largest count timed, and the
 * reader's CPU where it stops on a probed shape. The register records the charge; src/limits.test.ts
 * recomputes it here from the fixture.
 */

/** A charge in whole sub-units, `scale` of them to a research work unit (WORK_SUB_UNITS). */
export type WorkCharge = { scale: number; read: number; token: number; byte: number };

/** The work unit's cost a unit at the largest count timed, c, unrounded (P1 item 3). */
export function workUnitCost(
  workUnit: Pick<PublishTimeResults['workUnit'], 'units' | 'slowestMs'>,
) {
  return (workUnit.slowestMs.at(-1) as number) / (workUnit.units.at(-1) as number);
}

/**
 * The charge from the probe's results (#523, H1 and H5), in sub-units at `scale`: a token and a
 * byte at A and B over c, as the probe printed them at the largest count (rounded up from unrounded
 * costs), and a read at ρ, the largest over every recorded publish-time read of its slowest run ÷
 * c − the token and byte charge of its tokens and bytes, from unrounded c, rounded up to the harm
 * fits' significant figures. So c × the charge of every recorded read is at least its slowest run.
 */
export function publishTimeCharge(
  results: Pick<PublishTimeResults, 'points' | 'workUnit' | 'ratios'>,
  scale: number,
): WorkCharge {
  const token = Math.round(results.ratios.tokenCost.largest * scale);
  const byte = Math.round(results.ratios.byteCost.largest * scale);
  const unitMs = workUnitCost(results.workUnit);
  const reads = results.points.filter((point) => point.counter === 'publish-times');
  if (reads.length === 0) throw new Error('the charge needs recorded publish-time reads');
  const leftover = Math.max(
    ...reads.map(
      (point) => point.slowestMs / unitMs - (token * point.units + byte * point.bytes) / scale,
    ),
  );
  return { scale, token, byte, read: Math.round(roundUpCost(leftover) * scale) };
}

/** One shape's timed reads, by size from the empty packument up: bytes, tokens and slowest run. */
export type ShapeSeries = readonly CostPoint[];

/** Where the publish-time reader stops on a shape, and the CPU it spent (#523, H6). */
export type PublishTimeStop = {
  stop: 'work' | 'share';
  bytes: number;
  tokens: number;
  /** The shape's interpolated time at the stop. */
  readMs: number;
  /** That time plus `readMs` for each other read. */
  cpuMs: number;
};

/**
 * The reader's CPU on `series` (#523, H6): `reads` − 1 empty reads first, each charged the read
 * charge alone and costing `emptyMs`, then one read of the shape with what is left of the work cap
 * of `capUnits` work units, until whichever comes first: the work cap (the read charge, then its
 * tokens and bytes at the charge) or the byte share of `shareBytes`. A shape's tokens and time at a
 * size are interpolated linearly between its timed points, from the first. A stop past the largest
 * size timed throws rather than extrapolate (#523, H7).
 */
export function publishTimeStop(
  series: ShapeSeries,
  charge: WorkCharge,
  capUnits: number,
  shareBytes: number,
  reads: number,
  emptyMs: number,
): PublishTimeStop {
  if (series.length < 2) throw new Error('a shape needs two timed points');
  const left = capUnits * charge.scale - (reads - 1) * charge.read;

  const spent = (point: CostPoint) =>
    charge.read + charge.token * point.tokens + charge.byte * point.bytes;
  if (left < spent(series[0] as CostPoint))
    throw new Error('the earlier reads leave too little work for the first point');
  const at = (from: CostPoint, to: CostPoint, fraction: number): CostPoint => ({
    bytes: from.bytes + fraction * (to.bytes - from.bytes),
    tokens: from.tokens + fraction * (to.tokens - from.tokens),
    slowestMs: from.slowestMs + fraction * (to.slowestMs - from.slowestMs),
  });
  const stopped = (stop: 'work' | 'share', point: CostPoint): PublishTimeStop => ({
    stop,
    bytes: point.bytes,
    tokens: point.tokens,
    readMs: point.slowestMs,
    cpuMs: point.slowestMs + (reads - 1) * emptyMs,
  });
  for (let index = 1; index < series.length; index += 1) {
    const from = series[index - 1] as CostPoint;
    const to = series[index] as CostPoint;
    const end = Math.min(shareBytes, to.bytes);
    const atEnd = at(from, to, (end - from.bytes) / (to.bytes - from.bytes));
    if (spent(atEnd) > left)
      return stopped('work', at(from, to, (left - spent(from)) / (spent(to) - spent(from))));
    if (shareBytes <= to.bytes) return stopped('share', atEnd);
  }
  throw new Error('the stop lies past the largest size timed');
}

/** The probe's result lines, one a section, after its header and invocation lines (run.ts). */
export function publishTimeLines(results: PublishTimeResults): string[] {
  return [
    ...results.points.map((point) => ({ point })),
    ...results.shapes.map((shape) => ({ shape })),
    { workUnit: results.workUnit },
    { readMs: results.readMs },
    ...results.live.map((packument) => ({ packument })),
    { liveCosts: results.liveCosts },
    { crafted: results.crafted },
    { ratios: results.ratios },
  ].map((line) => JSON.stringify(line));
}
