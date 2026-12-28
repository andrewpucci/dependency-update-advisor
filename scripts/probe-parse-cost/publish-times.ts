/**
 * The reader side of `npm run probe:parse-cost -- publish-times` (the Publish-Time Token Weight
 * Amendment in docs/specs/SPEC-limit-register.md, #514): the crafted shapes and sizes it times, the
 * packument each crafted body is wrapped in, the parser tokens a read spends, and one read of the
 * production publish-time reader (src/evidence/npm-publish-times.ts) with its caps lifted. The
 * formulas over the timings are in core.ts; measure.ts times the reads and run.ts combines them.
 */
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type * as Core from './core.js';
import type * as Format from '../../src/format.js';
import type * as Limits from '../../src/limits.js';
import type * as Reader from '../../src/evidence/npm-publish-times.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
// Loaded by path, not by a static import, so Node can run this file directly (see check.ts).
const core = (await import(
  pathToFileURL(join(ROOT, 'scripts/probe-parse-cost/core.ts')).href
)) as typeof Core;
const { HTTP_STATUS } = (await import(
  pathToFileURL(join(ROOT, 'src/format.ts')).href
)) as typeof Format;
const { limit, WORK_SUB_UNITS } = (await import(
  pathToFileURL(join(ROOT, 'src/limits.ts')).href
)) as typeof Limits;
/**
 * The production reader, loaded on first use: its module needs Node's TypeScript transform, which
 * measure.ts runs with and run.ts, which imports this file only for its constants, does not.
 */
const readerModule = () =>
  import(pathToFileURL(join(ROOT, 'src/evidence/npm-publish-times.ts')).href) as Promise<
    typeof Reader
  >;
const { default: parser } = (await import('stream-json/parser.js')) as {
  default: { asStream: (options: Record<string, boolean>) => NodeJS.ReadWriteStream };
};

/* oxlint-disable no-magic-numbers, limits/no-literal-limit -- probe parameters (#514), not limits */
/** The chunk size every body is fed to the reader in. */
export const CHUNK_BYTES = 65_536;
/**
 * The one shape also timed in 1 KiB chunks, below limit:packet.textBytes, where the reader's
 * decode slices change: surrogate-pair escapes, the costliest a byte in the scratch rows.
 */
export const SMALL_CHUNK = Object.freeze({ shape: 'surrogate pairs', chunkBytes: 1024 });
/**
 * The top size: four times limit:signals.publishTimes.maxTotalBytesMax at the defaults when the
 * probe first ran (24,310,282 bytes, charging a whole work unit for each parser token, #514). It is
 * kept, so a re-run times the same sizes. Bodies are built from whole repeats, so most fall a little
 * short of it: limit:npm.publishTimeProbedBytes records the largest size every shape reached, and
 * since #523 the share's maximum is capped there. Timing larger sizes is Ask first (#523, H7).
 */
const TOP_BYTES = 97_241_128;
/** Sizes below the top, each half the next: five sizes from a sixteenth of the top. */
const DOUBLINGS_BELOW = 4;
/** About the bytes of one long string's content, key or whitespace run. */
const LONG = 1000;
/** The digits of a long number. */
const LONG_DIGITS = 200;
/* oxlint-enable no-magic-numbers, limits/no-literal-limit */

/** The name and the one version every crafted packument carries, and that version's time. */
export const PROBE_NAME = 'probe';
export const PROBE_VERSION = '1.0.0';
const PROBE_TIME = '2020-01-01T00:00:00.000Z';
const HEAD = `{"name":"${PROBE_NAME}","pad":`;
const TAIL = `,"time":{"${PROBE_VERSION}":"${PROBE_TIME}"}}`;
/** The smallest packument the reader returns a time for: its read is the cost a read, r. */
export const EMPTY_PACKUMENT = `${HEAD}0${TAIL}`;

/** `piece` repeated to about LONG bytes: one long string's content. */
const long = (piece: string) => piece.repeat(Math.floor(LONG / Buffer.byteLength(piece)));

/** The nested arrays' depth, so the deepest frame, counting the outer object and `pad`, is the limit. */
const nesting = () => limit('research.maxJsonDepth') - 2;

/**
 * Each shape's repeated element of the `pad` array (or member of the `pad` object, for keys),
 * written with a trailing comma, and the final element that closes it.
 */
const UNITS: Readonly<Record<string, { unit: () => string; last: string; open?: string }>> = {
  numbers: { unit: () => '0,', last: '0' },
  'long numbers': { unit: () => `${'1'.repeat(LONG_DIGITS)},`, last: '0' },
  null: { unit: () => 'null,', last: 'null' },
  true: { unit: () => 'true,', last: 'true' },
  false: { unit: () => 'false,', last: 'false' },
  'empty strings': { unit: () => '"",', last: '""' },
  'empty arrays': { unit: () => '[],', last: '[]' },
  'empty objects': { unit: () => '{},', last: '{}' },
  'short keys': { unit: () => '"k":0,', last: '"k":0', open: '{' },
  'short strings': { unit: () => '"ab",', last: '""' },
  'short escapes': { unit: () => '"\\n",', last: '""' },
  'nested arrays': {
    unit: () => `${'['.repeat(nesting())}${']'.repeat(nesting())},`,
    last: '0',
  },
  'plain strings': { unit: () => `"${long('a')}",`, last: '""' },
  'long keys': { unit: () => `"${long('k')}":0,`, last: '"k":0', open: '{' },
  whitespace: { unit: () => `0${long(' ')},`, last: '0' },
  '2-byte strings': { unit: () => `"${long('é')}",`, last: '""' },
  '3-byte strings': { unit: () => `"${long('€')}",`, last: '""' },
  '4-byte strings': { unit: () => `"${long('😀')}",`, last: '""' },
  'newline escapes': { unit: () => `"${long('\\n')}",`, last: '""' },
  'unicode escapes': { unit: () => `"${long('\\u00e9')}",`, last: '""' },
  'surrogate pairs': {
    unit: () => `"${long('\\ud83d\\ude00')}",`,
    last: '""',
  },
  'lone surrogates': { unit: () => `"${long('\\ud800')}",`, last: '""' },
};

/** Shapes whose cost is mostly per token: A, the token cost, is the largest over these. */
export const TOKEN_DENSE_SHAPES = Object.freeze([
  'numbers',
  'long numbers',
  'null',
  'true',
  'false',
  'empty strings',
  'empty arrays',
  'empty objects',
  'short keys',
  'short strings',
  'short escapes',
  'nested arrays',
]);
/** Shapes whose cost is mostly per byte. */
export const BYTE_HEAVY_SHAPES = Object.freeze([
  'plain strings',
  'long keys',
  'whitespace',
  '2-byte strings',
  '3-byte strings',
  '4-byte strings',
  'newline escapes',
  'unicode escapes',
  'surrogate pairs',
  'lone surrogates',
]);

/**
 * The top size: TOP_BYTES, or PUBLISH_TIMES_TOP_BYTES for a smoke run of the plumbing, which
 * records no result.
 */
export function publishTimeTop(): number {
  const override = process.env.PUBLISH_TIMES_TOP_BYTES;
  if (override === undefined) return TOP_BYTES;
  const top = Number(override);
  if (!Number.isSafeInteger(top) || top <= 0)
    throw new Error('PUBLISH_TIMES_TOP_BYTES must be a size');
  return top;
}

/** The five sizes every crafted shape is timed at, from a sixteenth of the top size to the top. */
export function publishTimeSizes(): number[] {
  return core.doublingSizes(publishTimeTop(), DOUBLINGS_BELOW, 0);
}

/** One crafted point: a shape, its size in bytes, and the chunk size it is fed in. */
export type CraftedPoint = { shape: string; bytes: number; chunkBytes: number };

/** Every crafted point in a fixed order, so each invocation times the same points. */
export function publishTimePoints(): CraftedPoint[] {
  const sizes = publishTimeSizes();
  return [
    ...[...TOKEN_DENSE_SHAPES, ...BYTE_HEAVY_SHAPES].flatMap((shape) =>
      sizes.map((bytes) => ({ shape, bytes, chunkBytes: CHUNK_BYTES })),
    ),
    ...sizes.map((bytes) => ({
      shape: SMALL_CHUNK.shape,
      bytes,
      chunkBytes: SMALL_CHUNK.chunkBytes,
    })),
  ];
}

/**
 * A crafted packument of `shape` within `bytes` UTF-8 bytes: the shape's units fill `pad` as far
 * as they fit, so the body is at most one unit short of the size.
 */
export function publishTimeBody(shape: string, bytes: number): string {
  const spec = UNITS[shape];
  if (!spec) throw new Error(`unknown shape ${shape}`);
  const unit = spec.unit();
  const open = spec.open ?? '[';
  const close = open === '{' ? '}' : ']';
  const fixed = Buffer.byteLength(HEAD + open + spec.last + close + TAIL);
  const count = Math.floor((bytes - fixed) / Buffer.byteLength(unit));
  if (count < 1) throw new Error('the byte budget holds no unit');
  return HEAD + open + unit.repeat(count) + spec.last + close + TAIL;
}

/** The decoded slices the reader parses: each chunk of `chunkBytes`, split at limit:packet.textBytes. */
async function* slices(body: Uint8Array, chunkBytes: number) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const slice = limit('packet.textBytes');
  for (let offset = 0; offset < body.length; offset += chunkBytes) {
    const chunk = body.subarray(offset, offset + chunkBytes);
    for (let i = 0; i < chunk.length; i += slice)
      yield decoder.decode(chunk.subarray(i, i + slice), { stream: true });
  }
  yield decoder.decode();
}

/** The parser tokens the reader accepts from `body` fed in `chunkBytes` chunks, each charged once. */
export async function countTokens(body: Uint8Array, chunkBytes: number): Promise<number> {
  let tokens = 0;
  await pipeline(
    Readable.from(slices(body, chunkBytes)),
    parser.asStream({ packValues: false, streamValues: true, jsonStreaming: false }),
    async (stream: AsyncIterable<unknown>) => {
      for await (const _token of stream) tokens += 1;
    },
  );
  return tokens;
}

/** A response streaming `body` in `chunkBytes` chunks, as the registry's would. */
function chunkedResponse(body: Uint8Array, chunkBytes: number): Response {
  let offset = 0;
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset >= body.length) return controller.close();
        controller.enqueue(body.slice(offset, offset + chunkBytes));
        offset += chunkBytes;
      },
    }),
    { status: HTTP_STATUS.ok, headers: { 'content-type': 'application/json' } },
  );
}

const LIFTED = Number.MAX_SAFE_INTEGER;

/**
 * The reader's limits for a timed read: the response, total-byte, JSON-entry and work caps lifted
 * (the work cap as far as the reader's total in sub-units stays a safe integer), the timeouts
 * lifted to the whole job window (no read here can outlast the job), the depth and retained-byte
 * caps at the register's defaults, and the register's charge, so a timed read runs the charge
 * production runs (#523).
 */
export function probeLimits(): Reader.PublishTimeLimits {
  return {
    maxRequests: 1,
    maxResponseBytes: LIFTED,
    maxTotalBytes: LIFTED,
    maxJsonEntries: LIFTED,
    maxJsonDepth: limit('research.maxJsonDepth'),
    maxWork: Math.floor(LIFTED / WORK_SUB_UNITS),
    maxRetainedBytes: limit('research.maxRetainedBytes'),
    requestTimeoutMs: limit('job.window'),
    totalTimeoutMs: limit('job.window'),
    workScale: WORK_SUB_UNITS,
    readWork: limit('npm.publishTimeReadWork'),
    tokenWork: limit('npm.publishTimeTokenWork'),
    byteWork: limit('npm.publishTimeByteWork'),
  };
}

/**
 * The reader's dependencies for a timed read: production's clock (the `now` src/startup.ts
 * passes), which the reader reads on every token, and a fetch answering with `body`.
 */
export function probeDependencies(body: Uint8Array, chunkBytes: number) {
  return {
    now: () => performance.now(),
    fetch: async () => chunkedResponse(body, chunkBytes),
  };
}

/**
 * One read of `body` by a new production reader (a reader caches what it has read), asking for
 * `version` of `name`, with `overrides` on the probe's limits.
 */
export async function probeRead(
  body: Uint8Array,
  chunkBytes: number,
  overrides: Partial<Reader.PublishTimeLimits> = {},
  name = PROBE_NAME,
  version = PROBE_VERSION,
): Promise<Reader.NpmTimesResult> {
  const { createNpmPublishTimeReader } = await readerModule();
  const reader = createNpmPublishTimeReader(
    { ...probeLimits(), ...overrides },
    probeDependencies(body, chunkBytes),
  );
  if (reader.kind !== 'ready') throw new Error('the reader refused the probe limits');
  try {
    return await reader.read({
      name,
      versions: [version],
      source: { kind: 'registry', identity: 'https://registry.npmjs.org' },
      evaluationTime: Date.now(),
    });
  } finally {
    reader.close();
  }
}

/** The target a live packument is read for: its own `name`, since the reader checks it. */
export type LiveTarget = { name: string; version: string };

/**
 * The name and version a live packument is read for: its `name`, and the version its
 * `dist-tags.latest` names, or else its last `versions` key.
 */
export function liveTarget(body: Uint8Array): LiveTarget {
  const value = JSON.parse(new TextDecoder().decode(body)) as {
    name?: unknown;
    'dist-tags'?: { latest?: unknown };
    versions?: Record<string, unknown>;
  };
  const latest = value['dist-tags']?.latest;
  const version = typeof latest === 'string' ? latest : Object.keys(value.versions ?? {}).at(-1);
  if (typeof value.name !== 'string' || version === undefined)
    throw new Error('a live packument needs a name and a version');
  return { name: value.name, version };
}

/**
 * One timed read: a new reader reads `body` for `target` (the crafted packument's name and version
 * by default) and must return its time, or the run would time less work than the probe means to.
 */
export async function timedRead(
  body: Uint8Array,
  chunkBytes: number,
  target: LiveTarget = { name: PROBE_NAME, version: PROBE_VERSION },
  overrides: Partial<Reader.PublishTimeLimits> = {},
): Promise<void> {
  const result = await probeRead(body, chunkBytes, overrides, target.name, target.version);
  if (result.kind !== 'times' || result.times[target.version] === undefined)
    throw new Error(
      `the read returned no time: ${JSON.stringify(result.kind === 'times' ? result.reasons : result)}`,
    );
}

/**
 * Runs `run` with a new directory under the OS temporary directory, outside the repository, for
 * the live packuments run.ts fetches, and removes it afterwards, whether or not `run` succeeds: the
 * fetched documents are never kept or committed.
 */
export async function withTemporaryDirectory<T>(
  run: (directory: string) => Promise<T>,
): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), 'publish-times-'));
  try {
    return await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** One read the probe times: its line's fields, and the read itself. */
export type ProbeRead = {
  shape: string;
  bytes: number;
  units: number;
  chunkBytes: number;
  /** The timed read; `overrides` on the probe's limits are for tests only. */
  run: (overrides?: Partial<Reader.PublishTimeLimits>) => Promise<void>;
};

/** A live packument's file in the directory run.ts fills: `<position>.json`. */
const LIVE_FILE = /^(\d+)\.json$/u;

/**
 * Every publish-time read `measure.ts publish-times` times, in a fixed order: the empty packument
 * (the cost a read), every crafted point (publishTimePoints), then each live packument in
 * `directory` by position, read under its own name for liveTarget's version. Each carries its
 * decoded bytes and its parser tokens counted in its own chunks. Bodies are built one at a time,
 * as each read is reached, so only one is held at once.
 */
export async function* probeReads(directory: string): AsyncGenerator<ProbeRead> {
  const files = (await readdir(directory))
    .map((file) => LIVE_FILE.exec(file))
    .filter((match): match is RegExpExecArray => match !== null)
    .map((match) => ({ file: match[0], position: Number(match[1]) }))
    .sort((a, b) => a.position - b.position);
  if (files.length === 0) throw new Error('no packuments to read');
  const read = async (
    shape: string,
    body: Uint8Array,
    chunkBytes: number,
    target?: LiveTarget,
  ) => ({
    shape,
    bytes: body.length,
    units: await countTokens(body, chunkBytes),
    chunkBytes,
    run: (overrides?: Partial<Reader.PublishTimeLimits>) =>
      timedRead(body, chunkBytes, target, overrides),
  });
  yield await read('empty packument', new TextEncoder().encode(EMPTY_PACKUMENT), CHUNK_BYTES);
  for (const { shape, bytes, chunkBytes } of publishTimePoints())
    yield await read(shape, new TextEncoder().encode(publishTimeBody(shape, bytes)), chunkBytes);
  for (const { file, position } of files) {
    const body = new Uint8Array(await readFile(join(directory, file)));
    yield await read(`packument ${position}`, body, CHUNK_BYTES, liveTarget(body));
  }
}

/** The header the probe prints first: versions, chunk sizes, clock, top size and invocations. */
export function publishTimeHeader(invocations: number) {
  return {
    node: process.version,
    v8: process.versions.v8,
    chunkBytes: [CHUNK_BYTES, SMALL_CHUNK.chunkBytes],
    clock: 'performance.now()',
    topBytes: publishTimeTop(),
    invocations,
  };
}
