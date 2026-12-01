import { expect, test } from 'vite-plus/test';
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
  probeRead,
  publishTimeBody,
  publishTimePoints,
  publishTimeSizes,
} from '../../scripts/probe-parse-cost/publish-times.js';
import { limit } from '../../src/limits.js';

const SMALL = 20_000;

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
  expect(sizes).toEqual(doublingSizes(4 * limit('signals.publishTimes.maxTotalBytesMax'), 4, 0));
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

test('the token count is what the reader spends: it reads at that work cap and not one below', async () => {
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
    const at = await probeRead(body, chunkBytes, { maxWork: tokens });
    expect(at.kind, `${shape} ${chunkBytes}`).toBe('times');
    const below = await probeRead(body, chunkBytes, { maxWork: tokens - 1 });
    expect(below, `${shape} ${chunkBytes}`).toEqual({ kind: 'unavailable', reason: 'budget' });
  }
  // A long string yields a token for each slice, so the chunking changes the count.
  const strings = new TextEncoder().encode(publishTimeBody('plain strings', SMALL));
  expect(await countTokens(strings, 1024)).toBeGreaterThan(await countTokens(strings, CHUNK_BYTES));
});
