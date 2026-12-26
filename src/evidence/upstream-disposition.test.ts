import { expect, test } from 'vite-plus/test';
import type { PacketChange } from '../schema.js';
import {
  everyChangeDecided,
  upstreamDisposition,
  type DecidingLookups,
} from './upstream-disposition.js';
import type { ComparisonEnd, TagOutcome, UpstreamResearch } from './upstream-github.js';

const SHA = 'a'.repeat(40);
/** A stage's result that read `outcomes` in order, as `v1`, `1`, and so on. */
function stage(outcomes: TagOutcome[], comparison?: ComparisonEnd): UpstreamResearch {
  return {
    status: 'partial',
    reasons: ['conflict'],
    sources: [],
    attempts: [],
    tags: outcomes.map((outcome, index) => ({
      tag: `tag-${index}`,
      outcome,
      sha: outcome === 'no_tag' || outcome === 'failed' ? null : SHA,
    })),
    ...(comparison ? { comparison } : {}),
  };
}
const decide = (lookups: Partial<DecidingLookups>) =>
  upstreamDisposition({ available: false, metadataRead: true, ...lookups });

test('evidence kept whole is reviewed whatever else failed', () => {
  expect(decide({ available: true, metadataRead: false, release: stage(['failed']) })).toBe(
    'reviewed',
  );
});

test('notes or a complete comparison read in full are clipped before any failure counts', () => {
  const failed = { metadataRead: false, comparison: stage(['failed'], 'failed') };
  expect(decide({ ...failed, release: stage(['failed', 'notes']) })).toBe('clipped');
  expect(
    decide({ metadataRead: false, release: stage(['failed']), comparison: stage([], 'complete') }),
  ).toBe('clipped');
});

test.each<[string, Partial<DecidingLookups>]>([
  ['missing metadata', { metadataRead: false, release: stage(['no_tag']) }],
  ['no release stage', {}],
  ['a repository that was not read', { release: stage([]) }],
  ['a failed tag', { release: stage(['no_tag', 'failed']) }],
  ['a failed tag before an answered one', { release: stage(['failed', 'other_package']) }],
  ['a failed comparison', { release: stage(['no_notes']), comparison: stage([], 'failed') }],
  [
    'a target tag that failed only in the comparison stage',
    { release: stage(['no_notes']), comparison: stage(['failed'], 'limited') },
  ],
  [
    'a tag that is gone by the comparison stage',
    { release: stage(['no_notes']), comparison: stage(['no_tag'], 'unneeded') },
  ],
  [
    'a tag that appears by the comparison stage',
    { release: stage(['no_tag']), comparison: stage(['proven'], 'limited') },
  ],
])('%s is failed', (_, lookups) => {
  expect(decide(lookups)).toBe('failed');
});

test('a tag at another commit in the comparison stage is failed', () => {
  const later: UpstreamResearch = {
    ...stage([], 'limited'),
    tags: [{ tag: 'tag-0', outcome: 'proven', sha: 'b'.repeat(40) }],
  };
  expect(decide({ release: stage(['no_notes']), comparison: later })).toBe('failed');
});

test('a limited comparison is limited whatever the target tags said', () => {
  const comparison = stage(['proven'], 'limited');
  expect(decide({ release: stage(['no_notes']), comparison })).toBe('limited');
  expect(
    decide({
      release: stage(['other_package', 'no_notes']),
      comparison: stage(['other_package', 'proven'], 'limited'),
    }),
  ).toBe('limited');
});

test.each<[TagOutcome[], string]>([
  [['no_tag', 'no_tag'], 'none'],
  [['no_notes'], 'none'],
  [['other_package', 'no_tag'], 'unlinked'],
  [['no_tag', 'other_package'], 'unlinked'],
  [['other_package', 'no_notes'], 'none'],
  [['no_notes', 'other_package'], 'none'],
])('target tags %j give %s when no comparison says more', (outcomes, expected) => {
  const release = stage(outcomes);
  expect(decide({ release })).toBe(expected);
  for (const end of ['unneeded', 'empty'] as const)
    expect(decide({ release, comparison: stage([], end) }), end).toBe(expected);
});

test('a stop leaves every change decided only when none lacks a result', () => {
  const change = (ecosystem: string, upstream: object, extra: object = {}) =>
    ({ ecosystem, evidence: { upstream }, ...extra }) as unknown as PacketChange;
  const npm = change('npm', { status: 'partial', disposition: 'none' });
  const failed = change('uv', { status: 'partial', disposition: 'failed' });
  const undecided = change('uv', { status: 'unavailable' });
  const declaration = change('npm', {}, { basis: 'declaration', evidence: {} });
  const action = (status: string) => change('actions', { status });
  expect(everyChangeDecided([npm, failed, declaration], 1)).toBe(true);
  expect(everyChangeDecided([npm, undecided], 0)).toBe(false);
  // An Actions gap found before the stop is a result; one at or after it may not be.
  expect(everyChangeDecided([action('partial'), npm], 1)).toBe(true);
  expect(everyChangeDecided([npm, action('partial')], 1)).toBe(false);
  expect(everyChangeDecided([npm, action('unavailable')], 0)).toBe(false);
  expect(everyChangeDecided([npm, action('available')], 1)).toBe(true);
});
