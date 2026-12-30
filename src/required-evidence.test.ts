import { expect, test } from 'vite-plus/test';
import { answeredCase, requiredEvidence } from './required-evidence.js';
import type { UnavailableStage } from './research.js';
import type { UpstreamDisposition } from './schema.js';
import type { DecisionCoverage } from './units.js';

type Gap = {
  category?: string;
  ecosystem?: string;
  basis?: 'declaration';
  disposition?: UpstreamDisposition;
};
/** Coverage of one assessed unit per gap, and nothing else missing. */
function coverageOf(gaps: Gap[], extra: object = {}): DecisionCoverage {
  return {
    outcome: { kind: 'advice', verdict: 'merge_with_followups' },
    counts: { unresolvedUnits: 0 },
    inventoryGaps: [],
    inventory: {
      packet: {
        changes: gaps.map(({ ecosystem = 'npm', basis, disposition }, i) => ({
          id: `m${i}`,
          ecosystem,
          ...(basis ? { basis } : {}),
          evidence: { upstream: { status: 'partial', ...(disposition ? { disposition } : {}) } },
        })),
      },
      units: gaps.map(({ category = 'upstream' }, i) => ({
        evidenceLinks: [{ id: `s${i}`, memberId: `m${i}`, category }],
      })),
    },
    policyProvenance: {
      assessments: { units: gaps.map((_, i) => ({ gaps: [{ sourceId: `s${i}` }] })) },
    },
    ...extra,
  } as unknown as DecisionCoverage;
}
const complete = (gaps: Gap[], extra?: object, stages: UnavailableStage[] = []) =>
  requiredEvidence(coverageOf(gaps, extra), stages).complete;

test.each(['npm', 'uv'])('only answered %s upstream lookups do not block success', (ecosystem) => {
  for (const disposition of ['clipped', 'limited', 'unlinked', 'none', 'unsourced'] as const) {
    expect(complete([{ ecosystem, disposition }]), disposition).toBe(true);
    const { answeredGaps, blockingGaps } = requiredEvidence(
      coverageOf([{ ecosystem, disposition }]),
      [],
    );
    expect(blockingGaps).toEqual([]);
    expect(answeredGaps).toEqual([
      { unitIndex: 0, gap: { sourceId: 's0' }, memberId: 'm0', answered: disposition },
    ]);
  }
  expect(complete([{ ecosystem, disposition: 'failed' }])).toBe(false);
  expect(complete([{ ecosystem }])).toBe(false);
  // No gap ever has these; one it could not explain would still block.
  expect(complete([{ ecosystem, disposition: 'reviewed' }])).toBe(false);
  expect(complete([{ ecosystem, disposition: 'unneeded' }])).toBe(false);
});

test.each<[string, Gap]>([
  ['a vulnerability', { category: 'vulnerability' }],
  ['a malware', { category: 'malware' }],
  ['an install-script', { category: 'installScript' }],
  ['an Actions upstream', { ecosystem: 'actions' }],
  ['a declaration-only upstream', { basis: 'declaration' }],
])('%s gap blocks success whatever the disposition', (_label, gap) => {
  expect(complete([gap])).toBe(false);
  expect(complete([{ ...gap, disposition: 'none' }])).toBe(false);
  expect(complete([{ disposition: 'none' }, { ...gap, disposition: 'none' }])).toBe(false);
});

test('an unresolved unit, an inventory gap, no decision, and an unknown gap each block', () => {
  const answered: Gap[] = [{ disposition: 'none' }];
  expect(complete(answered)).toBe(true);
  expect(complete(answered, { counts: { unresolvedUnits: 1 } })).toBe(false);
  expect(complete(answered, { inventoryGaps: [{ ecosystem: 'npm' }] })).toBe(false);
  expect(complete(answered, { outcome: { kind: 'decision_incomplete' } })).toBe(false);
  const unknown = { assessments: { units: [{ gaps: [{ sourceId: 'elsewhere' }] }] } };
  expect(complete(answered, { policyProvenance: unknown })).toBe(false);
  expect(answeredCase(coverageOf(answered).inventory.packet, undefined)).toBeNull();
});

test('a stage blocks unless it is an upstream stop that left every change decided', () => {
  const reason = 'timeout' as const;
  const decided: UnavailableStage = { stage: 'upstream', reason, everyChangeDecided: true };
  expect(complete([], {}, [decided])).toBe(true);
  // The changes it left undecided, or decided as failed, still block by themselves.
  expect(complete([{ disposition: 'failed' }], {}, [decided])).toBe(false);
  expect(complete([{ ecosystem: 'actions' }], {}, [decided])).toBe(false);
  for (const stage of ['upstream', 'advisories', 'signals', 'revalidation'] as const) {
    const { blockingStages } = requiredEvidence(coverageOf([]), [decided, { stage, reason }]);
    expect(blockingStages, stage).toEqual([{ stage, reason }]);
  }
});
