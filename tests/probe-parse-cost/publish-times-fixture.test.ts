import { readFileSync } from 'node:fs';
import { expect, test } from 'vite-plus/test';
import {
  doublingSizes,
  publishTimeResults,
  type ProbeTimedPoint,
  type PublishTimeResults,
} from '../../scripts/probe-parse-cost/core.js';
import { PACKUMENTS } from '../../scripts/probe-parse-cost/packument.js';
import {
  BYTE_HEAVY_SHAPES,
  CHUNK_BYTES,
  publishTimePoints,
  SMALL_CHUNK,
  TOKEN_DENSE_SHAPES,
} from '../../scripts/probe-parse-cost/publish-times.js';
import { limit } from '../../src/limits.js';

/**
 * The recorded output of npm run probe:parse-cost -- publish-times (#514): its header, the options
 * it ran with, each invocation's points, and every value it printed (see the file's `about`).
 */
type Fixture = {
  header: {
    node: string;
    v8: string;
    chunkBytes: number[];
    clock: string;
    topBytes: number;
    invocations: number;
  };
  options: { maxWork: number; deadlineMs: number };
  invocations: ProbeTimedPoint[][];
  results: Omit<PublishTimeResults, 'invocations'>;
};

const FIXTURE = JSON.parse(
  readFileSync(new URL('fixtures/publish-times.json', import.meta.url), 'utf8'),
) as Fixture;

/** The results recomputed from a fixture's invocations, as run.ts computes them. */
function recompute(fixture: Fixture): Omit<PublishTimeResults, 'invocations'> {
  const { invocations: _invocations, ...results } = publishTimeResults(fixture.invocations, {
    shapes: [...TOKEN_DENSE_SHAPES, ...BYTE_HEAVY_SHAPES],
    tokenDense: TOKEN_DENSE_SHAPES,
    ...fixture.options,
  });
  return results;
}

test('every value the probe printed recomputes from its recorded timings', () => {
  expect(recompute(FIXTURE)).toEqual(FIXTURE.results);
});

test('the fixture is a full run: the register, every point, both chunk sizes, the top size', () => {
  expect(FIXTURE.header).toMatchObject({
    chunkBytes: [CHUNK_BYTES, SMALL_CHUNK.chunkBytes],
    clock: 'performance.now()',
    // Four times the publish-time share's maximum: a smoke run's smaller top size is not a result.
    topBytes: 4 * limit('signals.publishTimes.maxTotalBytesMax'),
    invocations: 3,
  });
  expect(FIXTURE.header.node).toMatch(/^v24\./u);
  expect(FIXTURE.invocations).toHaveLength(3);
  // The recompute uses the fixture's own options, so they must be the register's, as run.ts passes.
  expect(FIXTURE.options).toEqual({
    maxWork: limit('research.maxWork'),
    deadlineMs: limit('evidence.envelope.totalTimeoutMs'),
  });
  // Every crafted point, in order and chunk size, each body within its size.
  const points = publishTimePoints();
  const crafted = (FIXTURE.invocations[0] as ProbeTimedPoint[]).filter((point) =>
    points.some((expected) => expected.shape === point.shape),
  );
  expect(crafted.map(({ shape, chunkBytes }) => ({ shape, chunkBytes }))).toEqual(
    points.map(({ shape, chunkBytes }) => ({ shape, chunkBytes })),
  );
  // A body is at most one shape unit short of its size (publishTimeBody), so it is at its size, and
  // a smoke run's smaller bodies under a full run's header fail.
  crafted.forEach((point, index) => {
    const size = (points[index] as { bytes: number }).bytes;
    expect(point.bytes).toBeLessThanOrEqual(size);
    expect(point.bytes).toBeGreaterThan(size / 2);
  });
  // And the work unit's whole series, which sets its fit and each ratio at the largest count:
  // measure.ts's research sizes at its default doublings, 2 below the response cap and 2 above.
  for (const invocation of FIXTURE.invocations)
    expect(
      invocation.filter((point) => point.counter === 'research').map((point) => point.bytes),
    ).toEqual(doublingSizes(limit('evidence.envelope.maxResponseBytes'), 2, 2));
  expect(FIXTURE.results.live.map((packument) => packument.position)).toEqual(
    PACKUMENTS.map((_, index) => index + 1),
  );
});

test('the fixture names no package and no URL', () => {
  const names = new Set<string>(PACKUMENTS);
  const strings: string[] = [];
  const walk = (value: unknown): void => {
    if (typeof value === 'string') strings.push(value);
    else if (value && typeof value === 'object')
      for (const [key, entry] of Object.entries(value)) {
        strings.push(key);
        walk(entry);
      }
  };
  walk(FIXTURE);
  // Each name anywhere in a string, unless it is part of a longer name: so `name@version`, a path
  // such as `node_modules/name` and a scoped name are caught too.
  const patterns = [...names].map(
    (name) =>
      new RegExp(
        `(?<![a-z0-9_-])${name.replace(/[.*+?^${}()|[\]\\/]/gu, '\\$&')}(?![a-z0-9_-])`,
        'u',
      ),
  );
  for (const text of strings) {
    const lower = text.toLowerCase();
    for (const pattern of patterns) expect(lower, text).not.toMatch(pattern);
    expect(text).not.toMatch(/registry\.npmjs\.org|npmjs\.com|https?:\/\//u);
  }
});
