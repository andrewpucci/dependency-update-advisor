import { expect, test } from 'vite-plus/test';
import {
  classifyDescription,
  COMMENT_BODIES,
  sameBytes,
  searchDescription,
  summarizeLag,
  type DescriptionTrial,
} from '../../scripts/probe-publication/core.js';

/** A writer for a GitHub that stores descriptions up to `max` and handles longer ones by `over`. */
function writerFor(max: number, over: 'rejected' | 'truncated' = 'rejected') {
  const lengths: number[] = [];
  const write = async (length: number): Promise<DescriptionTrial> => {
    lengths.push(length);
    const sent = 'a'.repeat(length);
    if (length <= max)
      return classifyDescription(sent, { status: 201, data: { description: sent } });
    return over === 'rejected'
      ? classifyDescription(sent, { status: 422, data: { message: 'Validation Failed' } })
      : classifyDescription(sent, { status: 201, data: { description: sent.slice(0, max) } });
  };
  return { write, lengths };
}

test('the search finds the longest stored length with one more rejected', async () => {
  for (const max of [1, 2, 139, 140, 511, 1_023]) {
    const { write, lengths } = writerFor(max);
    const result = await searchDescription(1_024, write);
    expect(result.maxChars).toBe(max);
    expect(result.overLimit).toBe('rejected');
    // The ceiling first, then a halving search: never more than 11 writes from 1,024.
    expect(lengths[0]).toBe(1_024);
    expect(lengths.length).toBeLessThanOrEqual(11);
    expect(lengths).toContain(max);
    expect(lengths).toContain(max + 1);
  }
});

test('a truncating limit is found and reported as truncated', async () => {
  const { write } = writerFor(140, 'truncated');
  const result = await searchDescription(1_024, write);
  expect(result.maxChars).toBe(140);
  expect(result.overLimit).toBe('truncated');
  expect(result.trials[0]).toMatchObject({
    length: 1_024,
    outcome: 'truncated',
    storedLength: 140,
  });
});

test('a ceiling stored whole makes the search inconclusive', async () => {
  const { write, lengths } = writerFor(5_000);
  const result = await searchDescription(1_024, write);
  expect(result).toMatchObject({
    maxChars: 'inconclusive',
    reason: 'the ceiling was stored whole',
  });
  expect(lengths).toEqual([1_024]);
});

test('an inconclusive write stops the search, and a stop from the writer ends it', async () => {
  const errored = await searchDescription(1_024, async (length) =>
    classifyDescription('a'.repeat(length), { error: 'TypeError' }),
  );
  expect(errored).toMatchObject({ maxChars: 'inconclusive', trials: [{ status: null }] });

  let calls = 0;
  const capped = await searchDescription(1_024, async (length) =>
    ++calls > 3 ? { stop: 'write cap reached' } : writerFor(100).write(length),
  );
  expect(capped).toMatchObject({ maxChars: 'inconclusive', reason: 'write cap reached' });
  expect(capped.trials).toHaveLength(3);
});

test('no stored length at all is inconclusive, not a limit of zero', async () => {
  const result = await searchDescription(1_024, async (length) =>
    classifyDescription('a'.repeat(length), { status: 422, data: {} }),
  );
  expect(result).toMatchObject({
    maxChars: 'inconclusive',
    reason: 'no description length was stored',
  });
});

test('a description write is classified by its stored text, not only its status', () => {
  expect(classifyDescription('abc', { status: 201, data: { description: 'abc' } }).outcome).toBe(
    'stored',
  );
  expect(classifyDescription('abc', { status: 201, data: { description: 'ab' } })).toMatchObject({
    outcome: 'truncated',
    storedLength: 2,
  });
  expect(classifyDescription('abc', { status: 201, data: {} }).outcome).toBe('inconclusive');
  expect(classifyDescription('abc', { status: 500, data: {} }).outcome).toBe('inconclusive');
  expect(classifyDescription('abc', { status: 422, data: {} }).outcome).toBe('rejected');
});

test('bodies compare as UTF-8 bytes, so normalized line breaks or composition differ', () => {
  const body = COMMENT_BODIES.create;
  expect(sameBytes(body, body)).toBe(true);
  expect(sameBytes(body, body.replaceAll('\r\n', '\n'))).toBe(false);
  expect(sameBytes(body, body.normalize('NFC'))).toBe(false);
  expect(sameBytes(body, body.trimEnd())).toBe(false);
  expect(sameBytes(body, undefined)).toBe(false);
});

test('the lag summary keeps every seen sample, counts the unseen, and takes the largest', () => {
  expect(summarizeLag([0, 500, 1_500, null])).toEqual({
    samples: 4,
    seenMs: [0, 500, 1_500],
    unseen: 1,
    maxMs: 1_500,
  });
  expect(summarizeLag([null])).toEqual({ samples: 1, seenMs: [], unseen: 1, maxMs: null });
});
