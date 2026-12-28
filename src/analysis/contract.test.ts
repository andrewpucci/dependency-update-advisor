import { createHash } from 'node:crypto';
import { expect, test, vi } from 'vite-plus/test';
import {
  analysisDocument,
  analysisScenario,
  preparedAnalysis,
} from '../../tests/parity/analysis.js';
import { parseReviewConfig } from '../config.js';
import { validateReviewPacket } from '../schema.js';
import { formDecisionUnits } from '../units.js';
import {
  receiveAnalysisReply,
  validateAnalysisReply,
  preparedSnapshot,
  prepareAnalysisBatch,
  prepareAnalysisRun,
  prepareRunBatch,
  analysisLimits,
  type PreparedAnalysisBatch,
} from './contract.js';

function attributedSource(batch: PreparedAnalysisBatch) {
  const snapshot = preparedSnapshot(batch)!;
  for (const unit of snapshot.units.filter((entry) => entry.value.memberCount > 1)) {
    for (const member of snapshot.members.filter((entry) =>
      unit.value.memberIds.includes(entry.id),
    )) {
      const source = snapshot.sources.find(
        (entry) =>
          member.value.evidence.upstream?.sourceIds.includes(entry.id) &&
          entry.value.status === 'available' &&
          entry.value.provenance.kind === 'upstream' &&
          entry.value.provenance.subjects.some(
            (subject) => subject.memberId === member.id && subject.side === 'head',
          ),
      );
      if (source)
        return {
          unit,
          source,
          member,
          ref: {
            kind: 'source',
            sourceId: source.alias,
            memberId: member.alias,
            side: 'head',
            category: 'upstream',
          },
        };
    }
  }
  throw new Error('fixture needs attributable grouped upstream evidence');
}

test('accepts complete aliased assessments and restores exact T5 ordering and identities', async () => {
  const { batch } = await preparedAnalysis();
  const document = analysisDocument(batch);
  document.assessments.reverse();
  const reply = await receiveAnalysisReply(batch, async () => document);
  const result = validateAnalysisReply(batch, reply);
  expect(result.kind).toBe('validated');
  if (result.kind !== 'validated') throw new Error('validation');
  expect(result.batchId).toBe(batch.batchId);
  expect(result.assessments.map((assessment) => assessment.unitId)).toEqual(batch.unitIds);
  expect(Object.isFrozen(result.assessments)).toBe(true);
});

test('rejects a reply bound to another genuine snapshot even when aliases have equal counts', async () => {
  const first = await preparedAnalysis(),
    second = await preparedAnalysis({ mode: 'recent' });
  expect(first.batch.unitIds.length).toBe(second.batch.unitIds.length);
  const reply = await receiveAnalysisReply(first.batch, async () => analysisDocument(first.batch));
  expect(validateAnalysisReply(second.batch, reply)).toMatchObject({
    kind: 'failed',
    category: 'reference',
    batchId: second.batch.batchId,
    unitIds: second.batch.unitIds,
  });
  expect(validateAnalysisReply(first.batch, { ...reply })).toMatchObject({
    kind: 'failed',
    category: 'reference',
  });
});

test('an unowned batch cannot invoke a receive callback or claim a request attempt', async () => {
  const { batch } = await preparedAnalysis();
  const fake = { ...batch };
  const receive = vi.fn(async () => analysisDocument(batch));
  const reply = await receiveAnalysisReply(fake, receive);
  expect(receive).not.toHaveBeenCalled();
  expect(validateAnalysisReply(fake, reply)).toMatchObject({ kind: 'invalid', attempted: false });
});

test('rejects missing, duplicate, unknown and extra fields without retaining partial results', async () => {
  const { batch } = await preparedAnalysis();
  const source = analysisDocument(batch);
  const candidates = [
    { assessments: source.assessments.slice(1) },
    { assessments: [source.assessments[0], ...source.assessments] },
    {
      assessments: source.assessments.map((entry, i) =>
        i ? entry : { ...entry, unitId: 'unknown' },
      ),
    },
    { ...source, verdict: 'merge' },
    {
      assessments: source.assessments.map((entry, i) =>
        i ? entry : { ...entry, surprise: 'SENTINEL' },
      ),
    },
  ];
  for (const value of candidates) {
    const result = validateAnalysisReply(
      batch,
      await receiveAnalysisReply(batch, async () => value),
    );
    expect(result.kind).toBe('failed');
    expect(result).not.toHaveProperty('assessments');
    expect(JSON.stringify(result)).not.toContain('SENTINEL');
  }
});

test('rejects a verdict above the internally evaluated ceiling without clamping it', async () => {
  const { batch } = await preparedAnalysis({ mode: 'recent' });
  const document = analysisDocument(batch);
  const snapshot = preparedSnapshot(batch)!;
  const index = snapshot.units.findIndex(
    (unit) =>
      snapshot.policy.units.find((entry) => entry.id === unit.id)!.effectiveCeiling !== 'merge',
  );
  expect(index).toBeGreaterThanOrEqual(0);
  document.assessments[index].verdict = 'merge';
  document.assessments[index].followups = [];
  document.assessments[index].blockers = [];
  expect(
    validateAnalysisReply(batch, await receiveAnalysisReply(batch, async () => document)),
  ).toMatchObject({ kind: 'failed', category: 'policy' });
});

test('accepts only member-side-category source attribution, even within one group', async () => {
  const { batch } = await preparedAnalysis();
  const example = attributedSource(batch);
  const document = analysisDocument(batch);
  const assessment = document.assessments.find((row) => row.unitId === example.unit.alias)!;
  assessment.reason.references = [example.ref];
  const valid = validateAnalysisReply(
    batch,
    await receiveAnalysisReply(batch, async () => document),
  );
  expect(valid.kind).toBe('validated');
  if (valid.kind !== 'validated') throw new Error('validation');
  expect(
    valid.assessments.find((row) => row.unitId === example.unit.id)!.reason.references[0],
  ).toMatchObject({ sourceId: example.source.id, memberId: example.member.id });
  const otherMember = preparedSnapshot(batch)!.members.find(
    (member) =>
      example.unit.value.memberIds.includes(member.id) &&
      !example.source.value.memberIds.includes(member.id),
  )!;
  expect(otherMember).toBeDefined();
  for (const ref of [
    { ...example.ref, memberId: otherMember.alias },
    { ...example.ref, side: 'base' },
    { ...example.ref, category: 'invented' },
    { ...example.ref, sourceId: 'sunknown' },
    { ...example.ref, url: 'https://example.invalid/invented' },
  ]) {
    assessment.reason.references = [ref];
    expect(
      validateAnalysisReply(batch, await receiveAnalysisReply(batch, async () => document)),
    ).toMatchObject({ kind: 'failed' });
  }
});

test('requires distinct effective holds and their actual finding evidence for do_not_merge', async () => {
  const { batch } = await preparedAnalysis({ mode: 'malware' });
  const document = analysisDocument(batch);
  const index = document.assessments.findIndex((entry) => entry.verdict === 'do_not_merge');
  expect(index).toBeGreaterThanOrEqual(0);
  expect(
    validateAnalysisReply(batch, await receiveAnalysisReply(batch, async () => document)).kind,
  ).toBe('validated');
  for (const blockers of [
    [],
    [...document.assessments[index].blockers, ...document.assessments[index].blockers],
    [{ ...document.assessments[index].blockers[0], holdId: 'hunknown' }],
    [{ ...document.assessments[index].blockers[0], evidence: [] }],
  ]) {
    const candidate = structuredClone(document);
    candidate.assessments[index].blockers = blockers;
    expect(
      validateAnalysisReply(batch, await receiveAnalysisReply(batch, async () => candidate)).kind,
    ).toBe('failed');
  }
});

test('a coverage-rule hold can name its actual gap without inventing an available source', async () => {
  const { input } = await analysisScenario({ mode: 'malware-failed' });
  const config = parseReviewConfig(
    JSON.stringify({
      version: 1,
      analysis: { provider: 'mistral', model: 'synthetic-model' },
      policy: { verdicts: { incompleteEvidence: 'do_not_merge' } },
    }),
  );
  const ready = prepareAnalysisBatch({ ...input, config, limits: analysisLimits() });
  if (ready.kind !== 'prepared') throw new Error('preparation');
  const document = analysisDocument(ready.batch);
  expect(document.assessments.some((entry) => entry.verdict === 'do_not_merge')).toBe(true);
  expect(
    validateAnalysisReply(
      ready.batch,
      await receiveAnalysisReply(ready.batch, async () => document),
    ).kind,
  ).toBe('validated');
});

test('rejects invented findings, unsupported holds and invalid follow-up combinations', async () => {
  const { batch } = await preparedAnalysis();
  const document = analysisDocument(batch);
  const candidates = [
    { ...document.assessments[0], findingIds: ['funknown'] },
    { ...document.assessments[0], verdict: 'do_not_merge', blockers: [] },
    { ...document.assessments[0], verdict: 'merge_with_followups', followups: [] },
    {
      ...document.assessments[0],
      verdict: 'merge_with_followups',
      followups: [{ description: 'Action', blocking: true, references: [] }],
    },
  ];
  for (const entry of candidates) {
    const value = { assessments: [entry, ...document.assessments.slice(1)] };
    expect(
      validateAnalysisReply(batch, await receiveAnalysisReply(batch, async () => value)).kind,
    ).toBe('failed');
  }
});

/**
 * Validates the scenario's document with the follow-ups removed from one unit, chosen by the
 * policy rules that apply to it. child-0's malware lookup fails, so its unit has an evidence gap.
 */
async function withoutFollowups(
  policy: object,
  rules: readonly string[],
  { groupGaps = false, licenseChange = false } = {},
) {
  const { input } = await analysisScenario({
    mode: groupGaps ? 'malware-failed-group' : 'malware-failed',
  });
  const packet = structuredClone(input.inventory.packet);
  const gapMember = packet.changes.find(
    ({ evidence }) => evidence.malware && evidence.malware.status !== 'available',
  )!;
  const license = {
    id: 'license',
    memberId: gapMember.id,
    kind: 'licenseChange' as const,
    currentLicense: 'MIT',
    proposedLicense: 'Apache-2.0',
    references: [],
    rationale: 'Synthetic license change.',
    remediation: [],
    validation: [],
  };
  const inventory = formDecisionUnits({
    ...packet,
    findings: [...packet.findings, ...(licenseChange ? [license] : [])],
  });
  const config = parseReviewConfig(
    JSON.stringify({
      version: 1,
      analysis: { provider: 'mistral', model: 'synthetic-model' },
      policy,
    }),
  );
  const ready = prepareAnalysisBatch({
    ...input,
    inventory,
    config,
    limits: analysisLimits(),
  });
  if (ready.kind !== 'prepared') throw new Error('preparation');
  const snapshot = preparedSnapshot(ready.batch)!;
  const index = snapshot.units.findIndex(({ id }) => {
    const unit = snapshot.policy.units.find((entry) => entry.id === id)!;
    if (groupGaps && unit.gaps.length < 2) return false;
    const applied = [...new Set(unit.rules.map(({ rule }) => rule))].sort();
    return JSON.stringify(applied) === JSON.stringify([...rules].sort());
  });
  if (index < 0) throw new Error(`no unit has exactly the rules ${rules.join(', ')}`);
  const document = analysisDocument(ready.batch);
  document.assessments[index].verdict = 'merge_with_followups';
  document.assessments[index].followups = [];
  return validateAnalysisReply(
    ready.batch,
    await receiveAnalysisReply(ready.batch, async () => document),
  );
}

test.each([
  { name: 'an evidence gap is the only rule', policy: {}, rules: ['incompleteEvidence'] },
  {
    name: 'the other rule that applies is relaxed to merge',
    policy: { minimumReleaseAgeDays: 3_650, verdicts: { recentRelease: 'merge' } },
    rules: ['incompleteEvidence', 'recentRelease'],
  },
  {
    name: 'one unit has several evidence gaps',
    policy: {},
    rules: ['incompleteEvidence'],
    fixture: { groupGaps: true },
  },
])(
  'accepts merge_with_followups without a follow-up when $name',
  async ({ policy, rules, fixture }) => {
    expect((await withoutFollowups(policy, rules, fixture)).kind).toBe('validated');
  },
);

test.each([
  {
    name: 'a recent release also sets the ceiling',
    policy: { minimumReleaseAgeDays: 3_650 },
    rules: ['incompleteEvidence', 'recentRelease'],
  },
  {
    name: 'a recent release is the only rule',
    policy: { minimumReleaseAgeDays: 3_650 },
    rules: ['recentRelease'],
  },
  {
    name: 'a license change also sets the ceiling',
    policy: {},
    rules: ['incompleteEvidence', 'licenseChange'],
    fixture: { licenseChange: true },
  },
  { name: 'no rule applies, so the verdict is stricter than its ceiling', policy: {}, rules: [] },
  {
    name: 'the gap rule is relaxed, so the verdict is stricter than its ceiling',
    policy: { verdicts: { incompleteEvidence: 'merge' } },
    rules: ['incompleteEvidence'],
  },
])(
  'rejects merge_with_followups without a follow-up when $name',
  async ({ policy, rules, fixture }) => {
    expect(await withoutFollowups(policy, rules, fixture)).toMatchObject({
      kind: 'failed',
      category: 'policy',
    });
  },
);

test('a recent release alone can be answered with its window end and a re-run', async () => {
  const { input } = await analysisScenario({ mode: 'recent' });
  const ready = prepareAnalysisBatch({ ...input, limits: analysisLimits() });
  if (ready.kind !== 'prepared') throw new Error('preparation');
  const snapshot = preparedSnapshot(ready.batch)!;
  const index = snapshot.units.findIndex(({ id }) => {
    const { rules } = snapshot.policy.units.find((entry) => entry.id === id)!;
    return rules.length > 0 && rules.every(({ rule }) => rule === 'recentRelease');
  });
  expect(index).toBeGreaterThanOrEqual(0);
  const projection = JSON.parse(ready.batch.request.messages[1].content);
  const { windowEndsAt } = projection.units[index].policy.releaseAges.find(
    ({ result }: { result: string }) => result === 'inside',
  );
  expect(windowEndsAt).toMatch(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/u);
  const document = analysisDocument(ready.batch);
  const description = `Re-run this review after ${windowEndsAt}, when the release-age window ends.`;
  document.assessments[index].followups = [{ description, blocking: false, references: [] }];
  const result = validateAnalysisReply(
    ready.batch,
    await receiveAnalysisReply(ready.batch, async () => document),
  );
  if (result.kind !== 'validated') throw new Error(`rejected: ${JSON.stringify(result)}`);
  expect(result.assessments[index].followups[0].description).toBe(description);
});

test('captures detached reply data and refuses nested accessors without executing them', async () => {
  const { batch } = await preparedAnalysis();
  const document = analysisDocument(batch);
  const reply = await receiveAnalysisReply(batch, async () => document);
  document.assessments[0].unitId = 'changed';
  expect(validateAnalysisReply(batch, reply).kind).toBe('validated');
  const getter = vi.fn(() => 'RAW_MODEL_SENTINEL');
  Object.defineProperty(document.assessments[0].reason, 'text', { get: getter, enumerable: true });
  const rejected = validateAnalysisReply(
    batch,
    await receiveAnalysisReply(batch, async () => document),
  );
  expect(rejected.kind).toBe('failed');
  expect(getter).not.toHaveBeenCalled();
  expect(JSON.stringify(rejected)).not.toContain('RAW_MODEL_SENTINEL');
});

test('permits exact immutable inventory-file references without requiring an upstream finding', async () => {
  const { input, scenario } = await analysisScenario();
  const packet = validateReviewPacket(
    { ...input.inventory.packet, findings: [] },
    scenario.fixture.expected,
  );
  if (!packet.ok) throw new Error('fixture packet');
  const ready = prepareAnalysisBatch({
    ...input,
    inventory: formDecisionUnits(packet.packet),
    limits: analysisLimits(),
  });
  if (ready.kind !== 'prepared') throw new Error('preparation');
  const batch = ready.batch;
  const snapshot = preparedSnapshot(batch)!;
  const member = snapshot.members.find((entry) => entry.value.ecosystem === 'npm')!;
  const unit = snapshot.units.find((entry) => entry.value.memberIds.includes(member.id))!;
  const source = snapshot.sources.find((entry) => entry.id === member.value.to?.sourceId)!;
  const document = analysisDocument(batch);
  document.assessments.find((entry) => entry.unitId === unit.alias)!.reason.references = [
    {
      kind: 'source',
      sourceId: source.alias,
      memberId: member.alias,
      side: 'head',
      category: source.value.kind,
    },
  ];
  expect(
    validateAnalysisReply(batch, await receiveAnalysisReply(batch, async () => document)).kind,
  ).toBe('validated');
});

test('the retry time never reaches the model request', async () => {
  const { input } = await analysisScenario();
  const retried = {
    ...input,
    inventory: {
      ...input.inventory,
      packet: { ...input.inventory.packet, retryAfter: '2026-11-21T00:01:00Z' },
    },
  };
  const plain = prepareAnalysisBatch({ ...input, limits: analysisLimits() });
  const timed = prepareAnalysisBatch({ ...retried, limits: analysisLimits() });
  if (plain.kind !== 'prepared' || timed.kind !== 'prepared') throw new Error('fixture failed');
  expect(JSON.stringify(timed.batch.request)).not.toContain('retryAfter');
  expect(JSON.stringify(timed.batch.request)).not.toContain('2026-11-21T00:01:00Z');
  expect(timed.batch.request).toEqual(plain.batch.request);
});

test('batch identity and request bytes stay pinned for fixed selections', async () => {
  const { input } = await analysisScenario();
  const [a, b, c] = input.unitIds;
  const pinned = [
    [
      [a, b, c],
      'e869e7a6dd996dfb5840bf4dd3f178eda5a3c14d6134f658e47968f3d8761ee5',
      55_506,
      '2fffdb9cada446f8017b9d9221a95778960cd23f16afa4f60745c81a2fe1f13b',
    ],
    [
      [a],
      '6703e9d57308b7018798b33e6e23d5b41b2c1c0901dada85274bd3118c24fa60',
      16_619,
      '5c7dc695225f4614c9fc36d200321350367233ddb11ac41ca0b97953faa924ad',
    ],
    [
      [b],
      '953a0c1548316bba95bfd909c4b98d4c52909704914f040049d6b76964524004',
      35_471,
      '484cdcc56e3a4a6115af7eed19e736a8ba4c56572a10b55848cb1a931b43a2f7',
    ],
    [
      [c],
      'b747c11c2bbb4e1972ebfa0f45b50a1782312ac3bbc65ece05c91faa25af4276',
      16_324,
      '51a07f5ff590a6bec3f32eee1b08dec44e040cb2a88470e30a3375a95978b4c6',
    ],
    [
      [a, c],
      '88027daec66915f9d3020046a69408e97c1aa23fc2dacd79092a2d14a32be8e1',
      26_442,
      '233e5163d501e9fa84bbecad018b24821849130a901b3f541516192148e1f535',
    ],
  ] as const;
  expect(input.unitIds).toHaveLength(3);
  const { inventory, config, evaluatedAt } = input;
  const run = prepareAnalysisRun({ inventory, config, evaluatedAt, limits: analysisLimits() });
  if (run.kind !== 'ready') throw new Error('fixture failed');
  for (const [unitIds, digest, requestBytes, requestHash] of pinned) {
    for (const result of [
      prepareAnalysisBatch({ ...input, unitIds, limits: analysisLimits() }),
      prepareRunBatch(run.run, [...unitIds]),
    ]) {
      if (result.kind !== 'prepared') throw new Error('fixture failed');
      expect(result.batch.batchId).toBe('v2:' + digest);
      expect(result.batch.requestBytes).toBe(requestBytes);
      expect(createHash('sha256').update(JSON.stringify(result.batch.request)).digest('hex')).toBe(
        requestHash,
      );
    }
  }
});

test('a run handle is owned, detached from its caller, and checks each selection', async () => {
  const { input } = await analysisScenario();
  const { config, evaluatedAt } = input;
  const inventory = structuredClone(input.inventory);
  const run = prepareAnalysisRun({ inventory, config, evaluatedAt, limits: analysisLimits() });
  if (run.kind !== 'ready') throw new Error('fixture failed');
  const [first] = input.unitIds;
  expect(prepareRunBatch({}, [first])).toEqual({
    kind: 'invalid',
    category: 'reference',
    attempted: false,
  });
  expect(prepareRunBatch(run.run, []).kind).toBe('invalid');
  expect(prepareRunBatch(run.run, [first, first]).kind).toBe('invalid');
  expect(prepareRunBatch(run.run, ['unknown-unit']).kind).toBe('invalid');
  const before = prepareRunBatch(run.run, [first]);
  (inventory.units as unknown[]).length = 0;
  const after = prepareRunBatch(run.run, [first]);
  if (before.kind !== 'prepared' || after.kind !== 'prepared') throw new Error('fixture failed');
  expect(after.batch.batchId).toBe(before.batch.batchId);
  expect(
    prepareAnalysisRun({
      inventory,
      config,
      evaluatedAt,
      unitIds: [first],
      limits: analysisLimits(),
    }).kind,
  ).toBe('invalid');
});
