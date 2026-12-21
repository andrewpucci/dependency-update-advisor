import { expect, test } from 'vite-plus/test';
import {
  CHARACTER_CLASSES,
  commentBody,
  commitMessage,
  fieldText,
  largest,
  utf8Length,
} from '../../scripts/probe-response-size/core.js';
import { limit, limitEntry } from '../../src/limits.js';

test('the corpus fields are fieldChars characters in every class', () => {
  const chars = limit('probe.responseSize.fieldChars');
  expect(CHARACTER_CLASSES.map(({ name }) => name)).toEqual([
    'ascii',
    'lt',
    'quote',
    'backslash',
    'control',
    'linesep',
    'astral',
  ]);
  for (const entry of CHARACTER_CLASSES) {
    expect([...fieldText(entry, chars)], entry.name).toHaveLength(chars);
    const message = commitMessage(entry, chars);
    expect(message.startsWith(`probe size ${entry.name}\n\n`), entry.name).toBe(true);
    expect(message.endsWith(`${fieldText(entry, chars)}\n`), entry.name).toBe(true);
  }
});

test('comment bodies fill the comment byte limit in every class without passing it', () => {
  const max = limit('github.comment.maxBodyBytes');
  for (const entry of CHARACTER_CLASSES) {
    const bytes = utf8Length(commentBody(entry, max));
    expect(bytes, entry.name).toBeLessThanOrEqual(max);
    expect(bytes, entry.name).toBeGreaterThan(max - utf8Length(entry.unit));
  }
});

test('counts UTF-8 bytes, not UTF-16 code units', () => {
  expect(utf8Length('\u0001')).toBe(1);
  expect(utf8Length('\u2028')).toBe(3);
  expect(utf8Length('\u{1F600}')).toBe(4);
  expect('\u{1F600}'.length).toBe(2);
});

test('the largest response skips unread ones and keeps the first of equals', () => {
  expect(largest([])).toBeNull();
  expect(largest([{ read: 'pull', label: 'pull 1', bytes: null }])).toBeNull();
  expect(
    largest([
      { read: 'pull', label: 'pull 1', bytes: 10 },
      { read: 'run', label: 'pull 1', bytes: null },
      { read: 'compare', label: 'pull 1', bytes: 30 },
      { read: 'pull', label: 'pull 2', bytes: 30 },
    ]),
  ).toEqual({ read: 'compare', label: 'pull 1', bytes: 30 });
});

test.each([
  ['freshness.watch.maxResponseBytes', 409_185],
  ['publication.commentList.maxResponseBytes', 1_576_149],
] as const)('%s covers the statistic it records with the register margin', (id, statistic) => {
  // Ties the probe's output to the register: the entry names this probe and the largest response
  // Task 3 measured with it, and its value covers 1.25 times that (G1 Task 3, #564).
  const { basis, value } = limitEntry(id);
  if (basis.kind !== 'measured') throw new Error(basis.kind);
  expect(basis.command.startsWith('npm run probe:response-size')).toBe(true);
  expect(basis.statistic.endsWith(`${statistic.toLocaleString('en-US')} bytes`)).toBe(true);
  expect(value).toBeGreaterThanOrEqual(Math.ceil(statistic * 1.25));
});
