import { expect, test } from 'vite-plus/test';
import { upstreamDisposition, type DecidingLookups } from './upstream-disposition.js';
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
