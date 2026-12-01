import { readFileSync } from 'node:fs';
import { expect, test } from 'vite-plus/test';
import {
  publishTimeResults,
  type ProbeTimedPoint,
  type PublishTimeResults,
} from '../../scripts/probe-parse-cost/core.js';
import { PACKUMENTS } from '../../scripts/probe-parse-cost/packument.js';
import {
  BYTE_HEAVY_SHAPES,
  CHUNK_BYTES,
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

test('the fixture is a full run: production clock, both chunk sizes, the top size, 3 invocations', () => {
  expect(FIXTURE.header).toMatchObject({
    chunkBytes: [CHUNK_BYTES, SMALL_CHUNK.chunkBytes],
    clock: 'performance.now()',
    // Four times the publish-time share's maximum: a smoke run's smaller top size is not a result.
    topBytes: 4 * limit('signals.publishTimes.maxTotalBytesMax'),
    invocations: 3,
  });
  expect(FIXTURE.header.node).toMatch(/^v24\./u);
  expect(FIXTURE.invocations).toHaveLength(3);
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
  for (const text of strings) {
    expect(names.has(text), text).toBe(false);
    expect(text).not.toMatch(/registry\.npmjs\.org|https?:\/\//u);
  }
});
