import { createHash } from 'node:crypto';
import { expect, test, vi } from 'vite-plus/test';
import {
  analysisDocument,
  analysisScenario,
  analysisWithContext,
  capabilityDocument,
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
  // A swapped side is the one mistake here with a single right answer, so it is corrected.
  assessment.reason.references = [{ ...example.ref, side: 'base' }];
  const corrected = validateAnalysisReply(
    batch,
    await receiveAnalysisReply(batch, async () => document),
  );
  if (corrected.kind !== 'validated') throw new Error('validation');
  expect(
    corrected.assessments.find((row) => row.unitId === example.unit.id)!.reason.references,
  ).toMatchObject([{ sourceId: example.source.id, side: 'head', sideCorrected: true }]);
  const otherMember = preparedSnapshot(batch)!.members.find(
    (member) =>
      example.unit.value.memberIds.includes(member.id) &&
      !example.source.value.memberIds.includes(member.id),
  )!;
  expect(otherMember).toBeDefined();
  for (const ref of [
    { ...example.ref, memberId: otherMember.alias },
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

type AnalysisDocument = ReturnType<typeof analysisDocument>;
async function assessed(batch: PreparedAnalysisBatch, document: AnalysisDocument) {
  const result = validateAnalysisReply(
    batch,
    await receiveAnalysisReply(batch, async () => document),
  );
  if (result.kind !== 'validated') throw new Error(`rejected: ${JSON.stringify(result)}`);
  return result.assessments;
}
/** The reason of the unit at `index` after validation, for a reply that gives it as `text`. */
async function resolvedReason(batch: PreparedAnalysisBatch, text: string, index = 0) {
  const document = analysisDocument(batch);
  document.assessments[index].reason.text = text;
  return (await assessed(batch, document))[index].reason.text;
}
/** A batch of the synthetic inventory after `edit` changes its packet. */
async function editedBatch(edit: (sides: Record<string, unknown>[], index: number) => void) {
  const { input } = await analysisScenario();
  const packet = structuredClone(input.inventory.packet);
  const order = input.inventory.units.flatMap((unit) => unit.memberIds);
  for (const [index, id] of order.entries()) {
    const { from, to } = packet.changes.find((change) => change.id === id)!;
    edit([from, to] as unknown as Record<string, unknown>[], index);
  }
  const ready = prepareAnalysisBatch({
    ...input,
    inventory: formDecisionUnits(packet),
    limits: analysisLimits(),
  });
  if (ready.kind !== 'prepared') throw new Error(`preparation: ${ready.category}`);
  return ready.batch;
}

const NPM_ORBIT = 'orbit (npm, root ., 2.0.0)';
const UV_ORBIT = 'orbit (uv, root ., 2.0.0)';

test.each([
  ['a member', 'm0 is supplied', 'fixture/action is supplied'],
  ['a single-update unit', '(`u0`), **u0**.', '(`fixture/action`), **fixture/action**.'],
  ['a direct-update group', 'Merge u1.', `Merge the group for ${NPM_ORBIT}.`],
  ['names shared in the batch', 'm2, m3', `${NPM_ORBIT}, ${UV_ORBIT}`],
  ['a possessive', "m1's notes", "child-0's notes"],
])('replaces a leaked alias of %s with its package name', async (_label, text, expected) => {
  const { batch } = await preparedAnalysis();
  expect(await resolvedReason(batch, text)).toBe(expected);
});

test('replaces aliases in every prose field and leaves references unchanged', async () => {
  const { batch } = await preparedAnalysis({ mode: 'malware' });
  const plain = analysisDocument(batch);
  const before = await assessed(batch, plain);
  const document = structuredClone(plain);
  const blocked = document.assessments.findIndex((entry) => entry.blockers.length > 0);
  expect(blocked).toBeGreaterThanOrEqual(0);
  const [hold] = document.assessments[blocked].blockers as {
    reason: string;
    impact: string;
    evidence: { text: string }[];
    remediation: string[];
    validation: string[];
  }[];
  hold.reason = hold.impact = hold.evidence[0].text = 'see m0';
  hold.remediation = ['fix m0'];
  hold.validation = ['check m0'];
  const after = await assessed(batch, document);
  const [result] = after[blocked].blockers;
  expect([result.reason, result.impact, result.evidence[0].text]).toEqual(
    Array.from({ length: 3 }, () => 'see fixture/action'),
  );
  expect(result.remediation).toEqual(['fix fixture/action']);
  expect(result.validation).toEqual(['check fixture/action']);
  expect(result.holdId).toBe(before[blocked].blockers[0].holdId);
  expect(result.evidence[0].references).toEqual(before[blocked].blockers[0].evidence[0].references);

  const recent = await preparedAnalysis({ mode: 'recent' });
  const asking = analysisDocument(recent.batch);
  const followed = asking.assessments.findIndex((entry) => entry.followups.length > 0);
  expect(followed).toBeGreaterThanOrEqual(0);
  asking.assessments[followed].followups[0].description = 'ask m0';
  const asked = await assessed(recent.batch, asking);
  expect(asked[followed].followups[0].description).toBe('ask fixture/action');

  const context = await analysisWithContext();
  const capable = capabilityDocument(context.batch);
  Object.assign(capable.feature, { feature: 'new m0', action: 'use m0', rationale: 'since m0' });
  const [capability] = (await assessed(context.batch, capable.document)).flatMap(
    (entry) => entry.newFunctionality,
  );
  expect(capability).toMatchObject({
    feature: 'new fixture/action',
    action: 'use fixture/action',
    rationale: 'since fixture/action',
    memberId: capable.member.id,
    sourceId: capable.source.id,
  });
});

test('leaves ordinary tokens, longer names and versions, and unknown aliases as written', async () => {
  // Without lookups and their sources, one request holds enough members for a real `ms`.
  const { input } = await analysisScenario({ inventory: { uvChildren: 30, uvOnly: true } });
  const { packet } = input.inventory;
  const lookups = packet.changes.flatMap((change) =>
    Object.values(change.evidence).flatMap((entry) => entry.sourceIds),
  );
  const inventory = formDecisionUnits({
    ...packet,
    changes: packet.changes.map((change) => ({ ...change, evidence: {} })),
    findings: [],
    sources: packet.sources.filter(
      ({ id, provenance }) => provenance.kind === 'file' || !lookups.includes(id),
    ),
  });
  const unitIds = inventory.units.map((unit) => unit.id);
  const ready = prepareAnalysisBatch({ ...input, inventory, unitIds, limits: analysisLimits() });
  if (ready.kind !== 'prepared') throw new Error(`preparation: ${ready.category}`);
  const { batch } = ready;
  const aliases = preparedSnapshot(batch)!.members.map(({ alias }) => alias);
  expect(aliases).toEqual(expect.arrayContaining(['m0', 'm1', 'ms']));
  expect(aliases).not.toContain('m9z');
  const text =
    'Store in s3 for 20 ms, sign up, M0, m9z, f0, h0, c0, xm0, m0x, m0_a, lib-m0, m0-lib, @m0/x, x/m0, m0/x, m0.1.0, 1.0.0-m1, 1.0.0+m1, m0@2.0.0, x.m0, x@m0, m0–m3, m0—m3, m0-m3, ém0.';
  expect(await resolvedReason(batch, text)).toBe(text);
});

test('an alias resolves only through its own batch', async () => {
  const { input } = await analysisScenario();
  const last = prepareAnalysisBatch({
    ...input,
    unitIds: input.unitIds.slice(-1),
    limits: analysisLimits(),
  });
  if (last.kind !== 'prepared') throw new Error('preparation');
  // The other orbit is outside this batch, so the name alone is enough.
  expect(await resolvedReason(last.batch, 'u0 and m0, not m1')).toBe('orbit and orbit, not m1');
});

test('an inserted name is not scanned again', async () => {
  const batch = await editedBatch((sides, index) => {
    if (index === 0)
      for (const side of sides) Object.assign(side, { action: 'orbit', jobId: 'u1' });
  });
  const resolved = await resolvedReason(batch, 'm0');
  expect(resolved).toMatch(/^orbit \(actions, \.github\/workflows\/ci\.yml, u1, step 0, 2{40}\)$/u);
});

test('an alias of a declared range says so when its package also has an install', async () => {
  const { largeInventoryScenario } = await import('../../tests/parity/large-inventory.js');
  const { input } = await largeInventoryScenario({
    members: 2,
    duplicateNames: 0,
    inventory: { declaration: true },
  });
  const packet = structuredClone(input.inventory.packet);
  const declaration = packet.changes.find((change) => 'basis' in change)!;
  for (const side of [declaration.from, declaration.to]) Object.assign(side!, { name: 'child-0' });
  const inventory = formDecisionUnits(packet);
  const ready = prepareAnalysisBatch({
    ...input,
    inventory,
    unitIds: inventory.units.map(({ id }) => id),
    limits: analysisLimits(),
  });
  if (ready.kind !== 'prepared') throw new Error(`preparation: ${ready.category}`);
  const { members } = preparedSnapshot(ready.batch)!;
  const aliasOf = (id: string) => members.find((member) => member.id === id)!.alias;
  const install = packet.changes.find(
    (change) =>
      !('basis' in change) && change.to && 'name' in change.to && change.to.name === 'child-0',
  )!;
  expect(
    await resolvedReason(ready.batch, `${aliasOf(declaration.id)}, ${aliasOf(install.id)}`),
  ).toBe('child-0 (npm, root ., declared range), child-0 (npm, root ., 2.0.0)');
});

test('a package named like an alias keeps its name', async () => {
  const batch = await editedBatch((sides, index) => {
    if (index === 1) for (const side of sides) side.name = 'm3';
  });
  expect(await resolvedReason(batch, 'm1, m3')).toBe('m3, m3');

  const own = await editedBatch((sides, index) => {
    if (index === 0) for (const side of sides) side.action = 'm0';
  });
  const full = 'm0, m1 '.padEnd(analysisLimits().textBytes, 'x');
  expect(await resolvedReason(own, full)).toBe(full);
});

test('a name that would pass the field limit becomes "it" only for a single update of its own', async () => {
  const { batch } = await preparedAnalysis();
  const { textBytes } = analysisLimits();
  const fill = (prefix: string, bytes: number) => prefix + 'x'.repeat(bytes - prefix.length);
  const grown = 'fixture/action'.length - 'm0'.length;
  const exact = fill('m0 ', textBytes - grown);
  expect(await resolvedReason(batch, exact)).toBe(exact.replace('m0', 'fixture/action'));
  expect(await resolvedReason(batch, `${exact}x`)).toBe(`${exact}x`.replace('m0', 'it'));

  // The limit is in bytes, and an alias the batch doesn't have stays as written.
  const wide = `m0 m9 ${'é'.repeat((textBytes - 'm0 m9 '.length) / 2)}`;
  expect(await resolvedReason(batch, wide)).toBe(wide.replace('m0', 'it'));

  const own = fill('u0, m0, u1, m1 ', textBytes);
  expect(await resolvedReason(batch, own)).toBe(own.replace('u0, m0', 'it, it'));
  const group = fill('u1, m1, m2, m0 ', textBytes);
  expect(await resolvedReason(batch, group, 1)).toBe(group);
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
      '469ac3a4866f8eb3d21638954424604039ec1910b6f94aa15689d50f416f0c47',
      53_640,
      'e2460a4af59c52f84b60ffa8b2574f56b8d2c45ba10682e1dc842a420d64f375',
    ],
    [
      [a],
      'db7e7c9499b321ab8bc52bca4041c15e73569dfc9e575e6b44e9e3fa316ed866',
      15_639,
      'f63500f0454e14b6b2b83d9a4b061c2efcf0826cb2f910a85bb7111d409e7700',
    ],
    [
      [b],
      '03a3f83e3bfd4f6b309f0a780ff15dd7883e9b1907604d1ece0a60cfe91df003',
      35_491,
      'b4cdb0d4f388b8ca985b1017a86389084c4da9eec3adca14caef6c956e1a3012',
    ],
    [
      [c],
      '3a3439be4332f41e2d93ed8c958818a29237ea78d14862d48ffbccc3dcb72346',
      15_574,
      'ba90012a0cf15b23ad31688b326d25f5d548c852fdb9c38acfb5fb3fb384cd94',
    ],
    [
      [a, c],
      '583aae1dd53a2eafe37142a9a037ec2dabcbef44aff44a39a6bea8c9dd3d3d0c',
      24_652,
      'f08d8043613fd1001f67613ea04189405a18baf6560966c43354de05e287f08c',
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
