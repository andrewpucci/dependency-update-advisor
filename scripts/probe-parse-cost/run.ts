/**
 * The parse-cost probe's runner, which measures the harm points of the parse-count and work caps
 * (L11 Q8(a), #383) and the largest legitimate use of them in a recorded corpus:
 *
 *   npm run probe:parse-cost -- harm [counter ...]
 *   npm run probe:parse-cost -- use <corpus directory>
 *   npm run probe:parse-cost -- heap
 *   npm run probe:parse-cost -- workflow-heap
 *   npm run probe:parse-cost -- workflow-parse
 *   npm run probe:parse-cost -- dependabot-parse
 *   npm run probe:parse-cost -- event
 *   npm run probe:parse-cost -- packument
 *
 * `harm` runs each counter (all by default) in HARM_INVOCATIONS (default and least 3) separate
 * Node processes, measure.ts with the flags it needs: the reader on an input that fills the
 * reader's byte cap with the densest form of the counted unit, its count caps lifted, timing RUNS
 * (default 5) runs after a warm-up. Per size it prints the units counted and the slowest run of any
 * invocation, with the spread between invocations; per shape, the harm fit (harmFit in core.ts) at
 * the register's evidence deadline; and per counter, the shape whose harm point comes first. The Dependabot caps are lifted through
 * HEAP_LIMIT_OVERRIDES (scripts/measure-heap/hooks.mjs), the only reader whose caps are read from
 * the register rather than passed in. `use` prints, per top-level subdirectory of a corpus of
 * legitimate files the caller downloaded (numbered, never named), the file count, the largest and
 * total value of each count the readers charge, and the files a reader refused, by reason (see
 * measure.ts). Both print aggregates only, never a file name, package name or URL, and the corpus is
 * never committed. The timings depend on the machine, so the probe is not
 * part of the test suite; run it on Node 24, the action's runtime.
 *
 * `heap` (L11, item 12) runs the Dependabot roots reader with the register's own caps on each
 * crafted shape at limit:dependabot.maxFileBytes and prints, per shape, its outcome, the heap the
 * parse allocates (an upper bound on its peak: the young generation is sized so no collection runs
 * during one parse) and the heap still held after a full collection with the result kept, which
 * shows whether the parse is transient.
 *
 * `workflow-heap` (L11 exit D7(a)) composes each workflow shape with the actions composer, its
 * count caps lifted, and prints the heap the composed value holds after a full collection per
 * composed node: the rate limit:runner.heapBytesPerYamlNode records (see measure.ts).
 *
 * `workflow-parse` (L11, workflow parse heap) reads each parse-probe shape (WORKFLOW_PARSE_SHAPES
 * in core.ts) at limit:w2.actions.maxFileBytes on the production path, `workflow-read.ts register`
 * with the production limits, and bisects the smallest --max-old-space-size at which the read
 * completes, with a 1 MiB semi space, three times side by side, keeping the largest. Near that size
 * the read completes only sometimes, so it then steps up a MiB at a time until 20 runs in a row
 * complete (core.confirmedMinimum). It prints, per shape, the outcome and that confirmed minimum
 * less the heap the loaded modules hold (`workflow-read.ts
 * baseline`), in bytes and per input byte, and then the worst shape: the rate
 * limit:runner.heapBytesPerWorkflowByte records.
 *
 * `dependabot-parse` bisects the same shapes the same way through the production Dependabot path,
 * `workflow-read.ts dependabot`: each behind a `version: 2` line at limit:dependabot.maxFileBytes,
 * read by parseDependabotRoots with the register's caps.
 *
 * `event` (L11, item 11 review follow-up) parses a webhook-shaped event of exactly
 * limit:startup.maxEventBytes in each dense shape and prints, per shape, the heap its decoded text
 * takes, the heap JSON.parse allocates on top of it (sized as for `heap`), their sum, the heap still
 * held after a full collection with the result kept, and the parse time.
 *
 * `packument` (#480) reads a fixed list of public npm packuments the way the publish-time reader
 * does and prints, per packument by position, its decoded bytes and parser tokens, then the lowest
 * tokens per byte, rounded down: the rate limit:npm.packumentMinTokensPerByte records (see
 * packument.ts).
 *
 *   npm run probe:parse-cost -- publish-times
 *
 * `publish-times` (the Publish-Time Token Weight Amendment, #514) fetches the same packument list
 * once into a temporary directory outside the repository, which it removes when the run ends, then
 * runs HARM_INVOCATIONS invocations of `measure.ts publish-times` on it: the production publish-time
 * reader, on production's clock, timed on crafted shapes, the empty packument and each live
 * packument by position, with the research work unit timed in the same invocations (see
 * publish-times.ts). It prints the header (Node and V8 versions, chunk sizes, clock, top size),
 * each invocation's points, and every value core.publishTimeResults computes from them.
 * PUBLISH_TIMES_TOP_BYTES shrinks the sizes for a smoke run, whose output is not a result.
 * `packument` and `publish-times` are the modes that read the network.
 */
import { execFile, execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type * as Core from './core.js';
import type * as Packument from './packument.js';
import type * as PublishTimes from './publish-times.js';
import type * as Format from '../../src/format.js';
import type * as Limits from '../../src/limits.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const FLAGS = [
  '--expose-gc',
  '--experimental-transform-types',
  '--no-warnings',
  '--import',
  pathToFileURL(join(ROOT, 'scripts/measure-heap/register.mjs')).href,
];
const MEASURE = join(ROOT, 'scripts/probe-parse-cost/measure.ts');
const execFileAsync = promisify(execFile);
// Loaded by path, not by a static import, so Node can run this file directly (see check.ts).
const core = (await import(
  pathToFileURL(join(ROOT, 'scripts/probe-parse-cost/core.ts')).href
)) as typeof Core;
const { COUNTERS } = core;
const counters: readonly string[] = COUNTERS;
const { limit } = (await import(pathToFileURL(join(ROOT, 'src/limits.ts')).href)) as typeof Limits;
const {
  BINARY_BYTES: { MiB: MIB },
} = (await import(pathToFileURL(join(ROOT, 'src/format.ts')).href)) as typeof Format;
/** The register-read caps the Dependabot counters and corpus need lifted. */
const LIFTED_DEPENDABOT = ['maxFileBytes', 'maxYamlNodes', 'maxUpdates', 'maxRoots']
  .map((key) => `dependabot.${key}=${Number.MAX_SAFE_INTEGER}`)
  .join(',');

const USAGE =
  'usage: npm run probe:parse-cost -- harm [counter ...]\n       npm run probe:parse-cost -- use <corpus directory>\n       npm run probe:parse-cost -- heap\n       npm run probe:parse-cost -- workflow-heap\n       npm run probe:parse-cost -- workflow-parse\n       npm run probe:parse-cost -- dependabot-parse\n       npm run probe:parse-cost -- event\n       npm run probe:parse-cost -- packument\n       npm run probe:parse-cost -- publish-times';
/** A young generation no single parse fills, so the heap after it counts all it allocated. */
const HEAP_FLAGS = ['--min-semi-space-size=1024', '--max-semi-space-size=1024'];

/** Separate processes per harm counter, so one process's luck does not set the figure. */
const { LEAST_INVOCATIONS } = core;
const INVOCATIONS = Number(process.env.HARM_INVOCATIONS ?? String(LEAST_INVOCATIONS));
if (!Number.isSafeInteger(INVOCATIONS) || INVOCATIONS < LEAST_INVOCATIONS)
  throw new Error('HARM_INVOCATIONS must be an integer of at least 3');
/** Bisections per parse-probe shape, run side by side; the largest minimum is kept. */
const PEAK_INVOCATIONS = LEAST_INVOCATIONS;

function measure(args: string[], lifted = true): void {
  process.stdout.write(output(args, lifted));
}

/** One counter, timed in INVOCATIONS processes and combined (see core.combineInvocations). */
function harm(counter: string): void {
  const invocations = Array.from({ length: INVOCATIONS }, () =>
    output([counter])
      .split('\n')
      .filter((line) => line.startsWith('{'))
      .map((line) => JSON.parse(line) as Partial<Core.TimedPoint>)
      .filter((line): line is Core.TimedPoint => typeof line.slowestMs === 'number'),
  );
  const combined = core.combineInvocations(invocations);
  const deadlineMs = limit('evidence.envelope.totalTimeoutMs');
  const fits: { shape: string; harm: number }[] = [];
  for (const shape of new Set(combined.map((point) => point.shape))) {
    const points = combined.filter((point) => point.shape === shape);
    for (const point of points) console.log(JSON.stringify({ node: process.version, ...point }));
    const units = points.map((point) => point.units);
    const slowest = points.map((point) => point.slowestMs);
    const fit = core.harmFit(units, slowest, deadlineMs);
    const each = invocations.map(
      (points) =>
        core.harmFit(
          units,
          points.filter((point) => point.shape === shape).map((point) => point.slowestMs),
          deadlineMs,
        ).harm,
    );
    fits.push({ shape, harm: fit.harm });
    console.log(
      JSON.stringify({
        counter,
        shape,
        invocations: INVOCATIONS,
        deadlineMs,
        units,
        slowestMs: slowest,
        spread: Math.max(...points.map((point) => point.spread)),
        ...fit,
        harmPerInvocation: { least: Math.min(...each), most: Math.max(...each) },
      }),
    );
  }
  const first = fits.reduce((a, b) => (b.harm < a.harm ? b : a));
  console.log(JSON.stringify({ counter, harmShape: first.shape, harm: first.harm }));
}

function output(args: string[], lifted = true): string {
  const flags = lifted ? FLAGS : [...FLAGS, ...HEAP_FLAGS];
  return execFileSync(process.execPath, [...flags, MEASURE, ...args], {
    cwd: ROOT,
    env: {
      ...process.env,
      HEAP_LIMIT_OVERRIDES: lifted ? LIFTED_DEPENDABOT : '',
      // The register's own byte cap, which the overrides hide from the child.
      DEPENDABOT_MAX_FILE_BYTES: String(limit('dependabot.maxFileBytes')),
    },
    encoding: 'utf8',
  });
}

/** The semi space the parse-peak runs bisect with, as in src/evidence/actions-yaml.heap.test.ts. */
const PEAK_SEMI_SPACE = ['--max-semi-space-size=1'];
const WORKFLOW_READ = join(ROOT, 'scripts/probe-parse-cost/workflow-read.ts');

/** `workflow-read.ts <args>` in an old space of `mib` MiB, or the default; its stdout, or null. */
async function workflowRead(args: string[], mib?: number): Promise<string | null> {
  const space = mib === undefined ? [] : [`--max-old-space-size=${mib}`];
  try {
    const { stdout } = await execFileAsync(
      process.execPath,
      [...space, ...PEAK_SEMI_SPACE, ...FLAGS, WORKFLOW_READ, ...args],
      { cwd: ROOT, encoding: 'utf8' },
    );
    return stdout;
  } catch {
    return null;
  }
}

/** The smallest --max-old-space-size, in MiB, at which the production read of `shape` completes. */
async function readMinimum(reader: string, shape: string): Promise<number> {
  let low = 0;
  let high = Math.floor(limit('runner.heapBytes') / MIB);
  if ((await workflowRead([reader, shape], high)) === null)
    throw new Error(`${shape} fails at the heap limit`);
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if ((await workflowRead([reader, shape], middle)) === null) low = middle;
    else high = middle;
  }
  return high;
}

/**
 * Per parse-probe shape at its reader's file cap, the heap the production read takes: the smallest
 * old space at which `workflow-read.ts <reader> <shape>` completes (`register` for the workflow
 * reader, `dependabot` for the Dependabot one), from the most of PEAK_INVOCATIONS bisections run
 * side by side, stepped up until core.CONFIRMING_RUNS runs all complete, less the heap the loaded
 * modules hold (the baseline the heap test adds the parse term to), in bytes and per input byte,
 * with the outcome.
 */
async function workflowParsePeaks(reader: 'register' | 'dependabot') {
  const baseline = await workflowRead(['baseline']);
  if (baseline === null) throw new Error('the baseline run failed');
  const modules = (JSON.parse(baseline) as { heapUsed: number }).heapUsed;
  const lines = [];
  for (const shape of Object.keys(core.WORKFLOW_PARSE_SHAPES)) {
    const outcome = await workflowRead([reader, shape]);
    if (outcome === null) throw new Error(`${shape} fails`);
    const read = JSON.parse(outcome) as { kind: string; reason: string | null; bytes: number };
    const minima = await Promise.all(
      Array.from({ length: PEAK_INVOCATIONS }, async () => readMinimum(reader, shape)),
    );
    const confirmed = await core.confirmedMinimum(
      async (mib) => (await workflowRead([reader, shape], mib)) !== null,
      Math.max(...minima),
      Math.floor(limit('runner.heapBytes') / MIB),
      core.CONFIRMING_RUNS,
      PEAK_INVOCATIONS,
    );
    if (confirmed === null)
      throw new Error(`${shape} never completes ${core.CONFIRMING_RUNS} runs`);
    const peakBytes = confirmed.value * MIB - modules;
    lines.push({
      node: process.version,
      reader: reader === 'register' ? 'actions' : 'dependabot',
      shape,
      ...read,
      modulesHeapUsed: modules,
      minimumMib: minima,
      confirmedMib: confirmed.value,
      passedOverMib: confirmed.passedOver,
      peakBytes,
      peakPerByte: peakBytes / read.bytes,
    });
  }
  const worst = lines.reduce((a, b) => (b.peakPerByte > a.peakPerByte ? b : a));
  return [...lines, { worstShape: worst.shape, peakPerByte: worst.peakPerByte }];
}

const [mode, ...rest] = process.argv.slice(2);
if (mode === 'harm') {
  const unknown = rest.filter((counter) => !counters.includes(counter));
  if (unknown.length > 0) {
    console.error(`unknown counter ${unknown.join(', ')}; one of ${COUNTERS.join(', ')}`);
    process.exit(1);
  }
  for (const counter of rest.length > 0 ? rest : COUNTERS) harm(counter);
} else if (mode === 'use' && rest.length === 1) {
  measure(['use', rest[0] as string]);
} else if (mode === 'heap' && rest.length === 0) {
  measure(['heap'], false);
} else if (mode === 'workflow-parse' && rest.length === 0) {
  for (const line of await workflowParsePeaks('register')) console.log(JSON.stringify(line));
} else if (mode === 'dependabot-parse' && rest.length === 0) {
  for (const line of await workflowParsePeaks('dependabot')) console.log(JSON.stringify(line));
} else if (mode === 'workflow-heap' && rest.length === 0) {
  // One process per shape, so no shape's garbage is counted in the next.
  for (const shape of ['scalars', 'maps', 'sequences', 'anchored'])
    measure(['workflow-heap', shape], false);
} else if (mode === 'event' && rest.length === 0) {
  // One process per shape, so no shape's garbage is counted in the next.
  for (const shape of ['numbers', 'objects', 'arrays', 'strings', 'keyed'])
    measure(['event', shape], false);
} else if (mode === 'packument' && rest.length === 0) {
  // Reads the public npm registry (#480); see packument.ts.
  const { packumentProbe } = (await import(
    pathToFileURL(join(ROOT, 'scripts/probe-parse-cost/packument.ts')).href
  )) as typeof Packument;
  await packumentProbe();
} else if (mode === 'publish-times' && rest.length === 0) {
  // Reads the public npm registry (#514); see publish-times.ts.
  const { PACKUMENTS, packumentBytes } = (await import(
    pathToFileURL(join(ROOT, 'scripts/probe-parse-cost/packument.ts')).href
  )) as typeof Packument;
  const publishTimes = (await import(
    pathToFileURL(join(ROOT, 'scripts/probe-parse-cost/publish-times.ts')).href
  )) as typeof PublishTimes;
  const shapes = [...publishTimes.TOKEN_DENSE_SHAPES, ...publishTimes.BYTE_HEAVY_SHAPES];
  await publishTimes.withTemporaryDirectory(async (directory) => {
    for (const [index, name] of PACKUMENTS.entries())
      writeFileSync(join(directory, `${index + 1}.json`), await packumentBytes(name));
    console.log(JSON.stringify({ header: publishTimes.publishTimeHeader(INVOCATIONS) }));
    // Each invocation is printed as it finishes, so a later failure keeps the timings so far.
    const invocations: Core.ProbeTimedPoint[][] = [];
    for (let index = 0; index < INVOCATIONS; index++) {
      const points = output(['publish-times', directory])
        .split('\n')
        .filter((line) => line.startsWith('{'))
        .map((line) => JSON.parse(line) as Partial<Core.ProbeTimedPoint>)
        .filter((line): line is Core.ProbeTimedPoint => typeof line.slowestMs === 'number');
      console.log(core.publishTimeInvocationLine(points, shapes));
      invocations.push(points);
    }
    const results = core.publishTimeResults(invocations, {
      shapes,
      tokenDense: publishTimes.TOKEN_DENSE_SHAPES,
      maxWork: limit('research.maxWork'),
      deadlineMs: limit('evidence.envelope.totalTimeoutMs'),
    });
    for (const line of core.publishTimeLines(results)) console.log(line);
  });
} else {
  console.error(USAGE);
  process.exit(1);
}
