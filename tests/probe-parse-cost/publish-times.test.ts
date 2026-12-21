import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vite-plus/test';
import { doublingSizes } from '../../scripts/probe-parse-cost/core.js';
import {
  BYTE_HEAVY_SHAPES,
  CHUNK_BYTES,
  EMPTY_PACKUMENT,
  PROBE_NAME,
  PROBE_VERSION,
  SMALL_CHUNK,
  TOKEN_DENSE_SHAPES,
  countTokens,
  liveTarget,
  probeDependencies,
  probeLimits,
  probeReads,
  publishTimeHeader,
  timedRead,
  withTemporaryDirectory,
  probeRead,
  publishTimeBody,
  publishTimePoints,
  publishTimeSizes,
} from '../../scripts/probe-parse-cost/publish-times.js';
import { limit, WORK_SUB_UNITS } from '../../src/limits.js';

const SMALL = 20_000;
/**
 * A charge of one work unit for the read, each token and each byte, so a read of `tokens` tokens and
 * `bytes` bytes spends exactly 1 + tokens + bytes units and a cap one below stops it.
 */
const UNIT_CHARGE = { workScale: 1, readWork: 1, tokenWork: 1, byteWork: 1 };
const unitCap = (tokens: number, bytes: number) => ({
  ...UNIT_CHARGE,
  maxWork: 1 + tokens + bytes,
});

test('the probe times the shapes, sizes and small-chunk points the amendment lists', () => {
  expect(TOKEN_DENSE_SHAPES).toEqual([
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
  expect(BYTE_HEAVY_SHAPES).toEqual([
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
  expect(CHUNK_BYTES).toBe(65_536);
  expect(SMALL_CHUNK).toEqual({ shape: 'surrogate pairs', chunkBytes: 1024 });
  const sizes = publishTimeSizes();
  // Four times the share's maximum at the defaults when the probe ran, charging a whole unit for
  // each parser token (#514); kept since #523 caps that maximum at the size timed.
  expect(sizes).toEqual(doublingSizes(limit('npm.publishTimeProbedBytes'), 4, 0));
  expect(limit('npm.publishTimeProbedBytes')).toBe(4 * 24_310_282);
  expect(sizes).toHaveLength(5);
  const points = publishTimePoints();
  const shapes = [...TOKEN_DENSE_SHAPES, ...BYTE_HEAVY_SHAPES];
  expect(points).toEqual([
    ...shapes.flatMap((shape) => sizes.map((bytes) => ({ shape, bytes, chunkBytes: CHUNK_BYTES }))),
    ...sizes.map((bytes) => ({ shape: SMALL_CHUNK.shape, bytes, chunkBytes: 1024 })),
  ]);
});

test('every body is a valid packument within its size, naming one version with a time', () => {
  for (const shape of [...TOKEN_DENSE_SHAPES, ...BYTE_HEAVY_SHAPES]) {
    const body = publishTimeBody(shape, SMALL);
    const bytes = Buffer.byteLength(body);
    expect(bytes, shape).toBeLessThanOrEqual(SMALL);
    // At most one unit (a string of about a thousand bytes, or a nested unit) short of the size.
    expect(bytes, shape).toBeGreaterThan(SMALL - 1100);
    const value = JSON.parse(body) as { name: string; pad: unknown[]; time: object };
    expect(value.name, shape).toBe(PROBE_NAME);
    expect(Object.keys(value.time), shape).toEqual([PROBE_VERSION]);
    expect(Array.isArray(value.pad) || typeof value.pad === 'object', shape).toBe(true);
  }
  expect(JSON.parse(EMPTY_PACKUMENT)).toEqual({
    name: PROBE_NAME,
    pad: 0,
    time: { [PROBE_VERSION]: expect.any(String) },
  });
  expect(() => publishTimeBody('numbers', 10)).toThrow();
});

test('the nested shape reaches the depth limit, counting the outer object, and no further', () => {
  const depth = (value: unknown): number =>
    Array.isArray(value) || (typeof value === 'object' && value !== null)
      ? 1 + Math.max(0, ...Object.values(value).map(depth))
      : 0;
  expect(depth(JSON.parse(publishTimeBody('nested arrays', SMALL)))).toBe(
    limit('research.maxJsonDepth'),
  );
});

test('the token count is what the reader charges: at a unit charge it reads at that cap and not one below', async () => {
  for (const [shape, chunkBytes] of [
    ['short strings', CHUNK_BYTES],
    ['plain strings', CHUNK_BYTES],
    ['plain strings', 1024],
    ['surrogate pairs', 1024],
    ['long keys', 1024],
  ] as const) {
    const body = new TextEncoder().encode(publishTimeBody(shape, SMALL));
    const tokens = await countTokens(body, chunkBytes);
    expect(tokens, shape).toBeGreaterThan(0);
    const cap = unitCap(tokens, body.length);
    const at = await probeRead(body, chunkBytes, cap);
    expect(at.kind, `${shape} ${chunkBytes}`).toBe('times');
    const below = await probeRead(body, chunkBytes, { ...cap, maxWork: cap.maxWork - 1 });
    expect(below, `${shape} ${chunkBytes}`).toEqual({ kind: 'unavailable', reason: 'budget' });
  }
  // A long string yields a token for each slice, so the chunking changes the count.
  const strings = new TextEncoder().encode(publishTimeBody('plain strings', SMALL));
  expect(await countTokens(strings, 1024)).toBeGreaterThan(await countTokens(strings, CHUNK_BYTES));
});

test('the reader runs on a clock that advances, as production passes it', async () => {
  const { now } = probeDependencies(new Uint8Array(), CHUNK_BYTES);
  const first = now();
  await new Promise((resolve) => setTimeout(resolve, 5));
  expect(now()).toBeGreaterThan(first);
  // The reader itself reads that clock on every token: a read of about a million tokens outlasts a
  // 1 ms total timeout, which a reader on a constant clock would never reach.
  const body = new TextEncoder().encode(publishTimeBody('numbers', 2_000_000));
  await expect(
    probeRead(body, CHUNK_BYTES, { totalTimeoutMs: 1, requestTimeoutMs: 1 }),
  ).resolves.toEqual({ kind: 'unavailable', reason: 'timeout' });
});

test('a live packument is read under its own name, for its latest version or else its last', () => {
  const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
  // The last `time` key, `modified`, is not a version: the version comes from `versions`.
  const time = {
    created: '2020-01-01T00:00:00.000Z',
    '1.0.0': '2020-01-02T00:00:00.000Z',
    modified: '2020-01-03T00:00:00.000Z',
  };
  expect(
    liveTarget(
      encode({
        name: '@scope/pkg',
        'dist-tags': { latest: '1.0.0' },
        versions: { '1.0.0': {}, '2.0.0-beta': {} },
        time,
      }),
    ),
  ).toEqual({ name: '@scope/pkg', version: '1.0.0' });
  expect(liveTarget(encode({ name: 'pkg', versions: { '0.1.0': {}, '1.0.0': {} }, time }))).toEqual(
    { name: 'pkg', version: '1.0.0' },
  );
  expect(() => liveTarget(encode({ versions: {} }))).toThrow();
});

test('a timed read must return a time, crafted or live, or the probe stops', async () => {
  const crafted = new TextEncoder().encode(publishTimeBody('numbers', SMALL));
  await expect(timedRead(crafted, CHUNK_BYTES)).resolves.toBeUndefined();
  const live = new TextEncoder().encode(
    JSON.stringify({
      _id: 'pkg',
      name: 'pkg',
      'dist-tags': { latest: '1.0.0' },
      versions: { '1.0.0': { name: 'pkg', version: '1.0.0' } },
      time: { created: '2020-01-01T00:00:00.000Z', '1.0.0': '2020-01-02T00:00:00.000Z' },
    }),
  );
  await expect(timedRead(live, CHUNK_BYTES, liveTarget(live))).resolves.toBeUndefined();
  // A read that returns no time would time less work than the probe means to.
  await expect(timedRead(live, CHUNK_BYTES, { name: 'pkg', version: '9.9.9' })).rejects.toThrow(
    /no time/,
  );
  await expect(timedRead(live, CHUNK_BYTES, { name: 'other', version: '1.0.0' })).rejects.toThrow(
    /no time/,
  );
});

test('the directory of fetched packuments is removed whether the run succeeds or fails', async () => {
  let kept = '';
  await expect(
    withTemporaryDirectory(async (directory) => {
      kept = directory;
      writeFileSync(join(directory, '1.json'), '{}');
      return 'done';
    }),
  ).resolves.toBe('done');
  expect(existsSync(kept)).toBe(false);
  await expect(
    withTemporaryDirectory(async (directory) => {
      kept = directory;
      writeFileSync(join(directory, '1.json'), '{}');
      throw new Error('an invocation failed');
    }),
  ).rejects.toThrow('an invocation failed');
  expect(kept).not.toBe('');
  expect(existsSync(kept)).toBe(false);
});

afterEach(() => {
  delete process.env.PUBLISH_TIMES_TOP_BYTES;
});

test('the reads: the empty packument, every crafted point, then each live packument by position', async () => {
  process.env.PUBLISH_TIMES_TOP_BYTES = '40000';
  await withTemporaryDirectory(async (directory) => {
    const packument = (name: string) =>
      JSON.stringify({
        name,
        'dist-tags': { latest: '1.0.0' },
        versions: { '1.0.0': {} },
        time: { '1.0.0': '2020-01-02T00:00:00.000Z' },
      });
    // Positions past 9 sort as numbers, not as text.
    for (const position of [1, 2, 10])
      writeFileSync(join(directory, `${position}.json`), packument(`p${position}`));
    writeFileSync(join(directory, 'notes.txt'), 'not a packument');
    const reads = [];
    for await (const read of probeReads(directory)) reads.push(read);
    const crafted = publishTimePoints();
    expect(reads.map((read) => [read.shape, read.chunkBytes])).toEqual([
      ['empty packument', CHUNK_BYTES],
      ...crafted.map((point) => [point.shape, point.chunkBytes]),
      ['packument 1', CHUNK_BYTES],
      ['packument 2', CHUNK_BYTES],
      ['packument 10', CHUNK_BYTES],
    ]);
    for (const [index, point] of crafted.entries()) {
      const read = reads[index + 1]!;
      const body = new TextEncoder().encode(publishTimeBody(point.shape, point.bytes));
      // Each point's bytes and tokens are its body's, counted in its own chunks.
      expect(read.bytes, point.shape).toBe(body.length);
      expect(read.units, `${point.shape} ${point.chunkBytes}`).toBe(
        await countTokens(body, point.chunkBytes),
      );
    }
    // Every read returns a time, charging exactly the tokens counted for it in its own chunks: at
    // a unit charge it reads at that work cap and stops one below, so it is read in the chunks it
    // was counted in.
    for (const read of reads) {
      const label = `${read.shape} ${read.bytes} ${read.chunkBytes}`;
      const cap = unitCap(read.units, read.bytes);
      await expect(read.run(), label).resolves.toBeUndefined();
      await expect(read.run(cap), label).resolves.toBeUndefined();
      await expect(read.run({ ...cap, maxWork: cap.maxWork - 1 }), label).rejects.toThrow(
        /no time/,
      );
    }
  });
  await expect(async () => {
    for await (const _read of probeReads('/nonexistent-probe-directory')) void _read;
  }).rejects.toThrow();
  // It counts and reads every crafted point, about 1 s alone and 2.6 s in CI: the default 5 s
  // timed out under a loaded runner.
}, 30_000);

test('the reader returns a time for every crafted shape, in both chunk sizes', async () => {
  for (const shape of [...TOKEN_DENSE_SHAPES, ...BYTE_HEAVY_SHAPES])
    for (const chunkBytes of [CHUNK_BYTES, SMALL_CHUNK.chunkBytes]) {
      const body = new TextEncoder().encode(publishTimeBody(shape, 100_000));
      await expect(timedRead(body, chunkBytes), `${shape} ${chunkBytes}`).resolves.toBeUndefined();
    }
});

test('the header records the versions, chunk sizes, clock, top size and invocations', () => {
  expect(publishTimeHeader(3)).toEqual({
    node: process.version,
    v8: process.versions.v8,
    chunkBytes: [CHUNK_BYTES, 1024],
    clock: 'performance.now()',
    // The size the recorded run timed, kept so a re-run times the same sizes (#523).
    topBytes: limit('npm.publishTimeProbedBytes'),
    invocations: 3,
  });
  process.env.PUBLISH_TIMES_TOP_BYTES = '40000';
  expect(publishTimeHeader(3).topBytes).toBe(40_000);
});

test('the probe lifts the reader size, entry and work caps, keeps its depth and retained bytes, and charges as production', () => {
  expect(probeLimits()).toEqual({
    maxRequests: 1,
    maxResponseBytes: Number.MAX_SAFE_INTEGER,
    maxTotalBytes: Number.MAX_SAFE_INTEGER,
    maxJsonEntries: Number.MAX_SAFE_INTEGER,
    maxJsonDepth: limit('research.maxJsonDepth'),
    maxWork: Math.floor(Number.MAX_SAFE_INTEGER / WORK_SUB_UNITS),
    maxRetainedBytes: limit('research.maxRetainedBytes'),
    requestTimeoutMs: limit('job.window'),
    totalTimeoutMs: limit('job.window'),
    workScale: WORK_SUB_UNITS,
    readWork: limit('npm.publishTimeReadWork'),
    tokenWork: limit('npm.publishTimeTokenWork'),
    byteWork: limit('npm.publishTimeByteWork'),
  });
});
