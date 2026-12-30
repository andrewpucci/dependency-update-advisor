/**
 * Removed Package Script Amendment (SPEC-npm-relationships): an unsettled install script on a
 * removed npm package stays visible and doesn't block success.
 */
import { expect, test } from 'vite-plus/test';
import type { LargeInventoryOptions } from '../tests/parity/large-inventory.js';
import { limit } from './limits.js';
import type { analyzeMistralBatch } from './analysis/mistral.js';
import { reviewPacket } from './assessment.js';
import { parseReviewConfig, type Verdict } from './config.js';
import { answeredCase } from './required-evidence.js';
import type { UnavailableStage } from './research.js';
import type { ChangeEvidence, ReviewPacket } from './schema.js';

type Evidence = NonNullable<LargeInventoryOptions['evidence']>;
type ReviewOptions = {
  evidence?: Evidence;
  /** Which of the fixture's non-child packages `evidence` also gets, with index -1. */
  also?: string[];
  verdict?: Verdict;
  edit?: (packet: ReviewPacket) => void;
  /** Descriptions of the follow-ups the model gives a unit; none unless given. */
  followups?: (names: string[]) => string[];
  failFor?: string;
  stages?: UnavailableStage[];
};

const unsettled = (current?: ChangeEvidence): ChangeEvidence => ({
  status: 'partial',
  reasons: ['conflict'],
  sourceIds: current?.sourceIds ?? [],
});
const onRemoved: Evidence = (index, category, current) =>
  index < 0 && category === 'installScript' ? unsettled(current) : null;

/** A whole review of the fixture, whose one removal is the package `removed`. */
async function review({
  evidence = onRemoved,
  also = ['removed'],
  verdict,
  edit,
  followups = () => [],
  failFor,
  stages = [],
}: ReviewOptions = {}) {
  const { largeInventoryScenario } = await import('../tests/parity/large-inventory.js');
  const { analysisDocument } = await import('../tests/parity/analysis.js');
  const { preparedSnapshot } = await import('./analysis/contract.js');
  const mistral = await import('./analysis/mistral.js');
  const scenario = await largeInventoryScenario({
    members: 3,
    duplicateNames: 0,
    inventory: { extras: true, extrasCarrier: true },
    evidenceAlso: also,
    evidence,
  });
  const packet = structuredClone(scenario.packet) as ReviewPacket;
  edit?.(packet);
  const analyze: typeof analyzeMistralBatch = (batch, options) =>
    mistral.analyzeMistralBatch(batch, options, {
      now: () => 0,
      fetch: async () => {
        const snapshot = preparedSnapshot(batch)!;
        const document = analysisDocument(batch);
        const namesOf = (alias: string) =>
          snapshot.units
            .find((unit) => unit.alias === alias)!
            .value.members.map((member) => member.name);
        // As the large inventory's stub does: split a batch until the failing unit is alone in it.
        const failing = snapshot.units.filter(
          (unit) => failFor !== undefined && namesOf(unit.alias).includes(failFor),
        );
        if (failing.length === snapshot.units.length) return Response.json({}, { status: 500 });
        if (failing.length)
          return Response.json({
            choices: [
              { index: 0, finish_reason: 'length', message: { role: 'assistant', content: '' } },
            ],
          });
        for (const row of document.assessments)
          row.followups = followups(namesOf(row.unitId)).map((description) => ({
            description,
            blocking: false,
            references: [],
          }));
        return Response.json({
          choices: [
            {
              index: 0,
              finish_reason: 'stop',
              message: { role: 'assistant', content: JSON.stringify(document) },
            },
          ],
        });
      },
    });
  const result = await reviewPacket({
    packet: packet as never,
    config: verdict
      ? parseReviewConfig(
          JSON.stringify({
            version: 1,
            analysis: { provider: 'mistral', model: 'synthetic-model' },
            policy: { verdicts: { incompleteEvidence: verdict } },
          }),
        )
      : scenario.input.config,
    apiKey: 'test',
    evaluatedAt: scenario.input.evaluatedAt,
    unavailableStages: stages,
    deadlineMs: 700_000,
    signalAttempts: scenario.render.signalAttempts,
    model: { now: () => 0, analyze },
  });
  if (!result.body) throw new Error(JSON.stringify(result));
  const header = (body: string, start: string) =>
    body
      .split('\n')
      .find((line) => line.includes(start))
      ?.replace(/^> /u, '');
  const { body } = result;
  return {
    kind: result.kind,
    body,
    recommendation: header(body, '**Recommendation:** '),
    next: header(body, '**Next action:** '),
    evidence: header(body, 'Required evidence: '),
    gaps: body.split('\n').filter((line) => /^- .* evidence is /u.test(line)),
  };
}

const TEXT =
  "The lockfile and npm's record don't settle whether this version had an install script. This PR removes this copy, so no script will run from it after the merge.";
const NOTE = '1 removed package has a note under Non-blocking follow-ups.';
const COUNT = '1 package has a removed copy with unconfirmed install script details';
const MANUAL = 'review its install scripts';

test('a removed package with an unsettled install script succeeds and stays visible', async () => {
  const found = await review();
  expect(found).toMatchObject({
    kind: 'complete',
    recommendation: '**Recommendation:** Merge with follow-ups.',
    next: `**Next action:** You can merge. ${NOTE}`,
    evidence: `Required evidence: Lookups finished, but ${COUNT}.`,
  });
  expect(found.gaps).toEqual([
    `- 1 transitive update: install script evidence is partial (details don't match). ${TEXT}`,
  ]);
  expect(found.body).not.toContain(MANUAL);
  expect(found.body).not.toContain('own notes');
});

test('the incomplete evidence verdict still applies to the gap', async () => {
  const held = await review({ verdict: 'do_not_merge' });
  expect(held.kind).toBe('complete');
  expect(held.recommendation).toContain('Hold; verified blockers require action.');
  expect(held.next).not.toContain('You can merge');
  expect(held.next).not.toContain(NOTE);
  expect(await review({ verdict: 'merge' })).toMatchObject({
    kind: 'complete',
    recommendation: expect.stringMatching(/^\*\*Recommendation:\*\* Merge\b(?! with)/u),
    next: `**Next action:** You can merge. ${NOTE}`,
  });
});

test.each<[string, Evidence]>([
  ...(['timeout', 'missing', 'rate_limit', 'budget', 'conflict'] as const).map(
    (reason): [string, Evidence] => [
      `a lookup that ended as ${reason}`,
      (index, category) =>
        index < 0 && category === 'installScript'
          ? { status: 'unavailable', reasons: [reason], sourceIds: [] }
          : null,
    ],
  ),
  [
    'a second reason',
    (index, category, current) =>
      index < 0 && category === 'installScript'
        ? { ...unsettled(current), reasons: ['conflict', 'truncated'] }
        : null,
  ],
  [
    'another single reason',
    (index, category, current) =>
      index < 0 && category === 'installScript'
        ? { ...unsettled(current), reasons: ['truncated'] }
        : null,
  ],
  ...(['vulnerability', 'malware', 'upstream'] as const).map((other): [string, Evidence] => [
    `the same evidence for ${other}`,
    (index, category, current) =>
      index < 0 && category === other ? unsettled(current) : onRemoved(index, category, current),
  ]),
])('a removed package still blocks success with %s', async (_case, evidence) => {
  const found = await review({ evidence });
  expect(found.kind).toBe('incomplete-evidence');
  expect(found.evidence).toBe('Required evidence: Incomplete.');
  expect(found.next).not.toContain(NOTE);
});

test.each(['added', 'carrier'])(
  'the same gap on %s, which the PR installs, blocks',
  async (name) => {
    const found = await review({ also: ['removed', name] });
    expect(found.kind).toBe('incomplete-evidence');
    expect(found.evidence).toBe('Required evidence: Incomplete.');
    // The next action is the blocking gap, never the removed package's.
    expect(found.next).toContain('install scripts');
    expect(found.next).not.toContain(NOTE);
    // The status and reasons are the same, so only the case keeps the two lines apart.
    expect(found.gaps).toHaveLength(2);
    expect(found.gaps.filter((line) => line.endsWith(TEXT))).toHaveLength(1);
    expect(found.gaps.filter((line) => line.includes('check manually'))).toHaveLength(1);
  },
);

test('answered notes and follow-ups come before the removed package', async () => {
  const notes: Evidence = (index, category, current) =>
    index === 0 && category === 'upstream'
      ? { ...unsettled(current), disposition: 'none' }
      : onRemoved(index, category, current);
  const beside = await review({ evidence: notes });
  expect(beside).toMatchObject({
    kind: 'complete',
    next: '**Next action:** You can merge. Then read the release notes for 1 transitive update: this review matched none to the version it checked. See Non-blocking follow-ups.',
    evidence: `Required evidence: Lookups finished, but 1 package has no reviewed notes and ${COUNT}.`,
  });
  const asked = await review({
    followups: (names) => (names.includes('removed') ? ['Check the build.'] : []),
  });
  expect(asked.kind).toBe('complete');
  expect(asked.next).toContain('Check the build.');
  expect(asked.next).not.toContain(NOTE);
});

test('a removed package can count for its notes and for its script', async () => {
  const found = await review({
    evidence: (index, category, current) =>
      index < 0 && category === 'upstream'
        ? { ...unsettled(current), disposition: 'none' }
        : onRemoved(index, category, current),
  });
  expect(found.evidence).toBe(
    `Required evidence: Lookups finished, but 1 package has no reviewed notes and ${COUNT}.`,
  );
});

test('a stopped stage still blocks, and is the next action', async () => {
  const found = await review({ stages: [{ stage: 'signals', reason: 'timeout' }] });
  expect(found.kind).toBe('incomplete-evidence');
  expect(found.next).toContain('Package signal research did not finish');
});

test('two removed packages are counted by name and share one line in the plural', async () => {
  const remove = (packet: ReviewPacket) => {
    const removed = packet.changes.find(
      (change) => change.kind === 'removal' && change.ecosystem === 'npm',
    )!;
    const copy = structuredClone(removed) as typeof removed & { from: { name: string } };
    Object.assign(copy, { id: `${removed.id}:second` });
    Object.assign(copy.from, {
      name: 'removed-too',
      lockPath: 'node_modules/removed-too',
    });
    const entries = packet.changes as unknown[];
    entries.push(copy);
    for (const source of packet.sources)
      if (source.memberIds.includes(removed.id)) (source.memberIds as string[]).push(copy.id);
    for (const source of packet.sources)
      if (source.provenance.kind === 'upstream')
        (source.provenance.subjects as unknown[]).push(
          ...source.provenance.subjects
            .filter((subject) => subject.memberId === removed.id)
            .map((subject) => ({ ...subject, memberId: copy.id })),
        );
  };
  const found = await review({ edit: remove });
  expect(found.kind).toBe('complete');
  expect(found.next).toBe(
    '**Next action:** You can merge. 2 removed packages have a note under Non-blocking follow-ups.',
  );
  expect(found.evidence).toBe(
    'Required evidence: Lookups finished, but 2 packages have a removed copy with unconfirmed install script details.',
  );
  expect(found.gaps).toEqual([
    "- 2 transitive updates: install script evidence is partial (details don't match). The lockfile and npm's record don't settle whether these versions had an install script. This PR removes these copies, so no script will run from them after the merge.",
  ]);
});

test('the decision queue gives an unresolved removed package the same text', async () => {
  const found = await review({ failFor: 'removed' });
  expect(found.kind).not.toBe('complete');
  const queue = found.body.split('## Decision queue')[1]?.split('\n## ')[0] ?? '';
  expect(queue).toContain(TEXT);
  expect(queue).not.toContain(MANUAL);
});

test('the digest points to the step summary', async () => {
  // Long names, not long follow-ups, which would become the next action.
  const { renderDecisionBrief } = await import('./reporting.js');
  const { largeInventoryScenario } = await import('../tests/parity/large-inventory.js');
  const { render } = await largeInventoryScenario({
    members: 3,
    duplicateNames: 0,
    inventory: { extras: true, extrasCarrier: true },
    evidenceAlso: ['removed'],
    evidence: onRemoved,
  });
  const long = JSON.parse(
    JSON.stringify(render).replaceAll('child-', 'c'.repeat(limit('comment.maxBodyCodeUnits') / 4)),
  ) as typeof render;
  for (const record of long.records)
    if (record.assessment) Object.assign(record.assessment, { followups: [] });
  const result = renderDecisionBrief(long);
  if (!result.ok) throw new Error(result.category);
  expect(result.body).toContain('## Decision digest');
  expect(result.body).toContain(
    '**Next action:** You can merge. 1 removed package has a note in the step summary.',
  );
  expect(result.summary).toContain(`**Next action:** You can merge. ${NOTE}`);
});

test('a finding that limits the verdict keeps "You can merge" out', async () => {
  const { renderDecisionBrief } = await import('./reporting.js');
  const { largeInventoryScenario } = await import('../tests/parity/large-inventory.js');
  const { render } = await largeInventoryScenario({
    members: 3,
    duplicateNames: 0,
    inventory: { extras: true, extrasCarrier: true },
    evidenceAlso: ['removed'],
    evidence: onRemoved,
  });
  const edited = structuredClone(render);
  for (const record of edited.records)
    if (record.assessment) Object.assign(record.assessment, { followups: [] });
  const unit = edited.coverage.policyProvenance.assessments.units.find(
    ({ findings }) => findings.length,
  )!;
  Object.assign(unit, {
    rules: [
      ...unit.rules,
      {
        rule: 'supplyChainChange',
        findingId: unit.findings[0].id,
        effectiveVerdict: 'merge_with_followups',
      },
    ],
  });
  const result = renderDecisionBrief(edited);
  if (!result.ok) throw new Error(result.category);
  expect(result.body).toContain(`**Next action:** ${NOTE}`);
});

test('only an npm removal has the case', () => {
  const link = { memberId: 'm', category: 'installScript' };
  const caseOf = (change: object) =>
    answeredCase(
      { changes: [{ id: 'm', evidence: { installScript: unsettled() }, ...change }] } as never,
      link,
    );
  expect(caseOf({ ecosystem: 'npm', kind: 'removal' })).toBe('removedScript');
  expect(caseOf({ ecosystem: 'npm', kind: 'update' })).toBeNull();
  expect(caseOf({ ecosystem: 'npm', kind: 'addition' })).toBeNull();
  expect(caseOf({ ecosystem: 'uv', kind: 'removal' })).toBeNull();
  expect(caseOf({ ecosystem: 'actions', kind: 'removal' })).toBeNull();
  expect(caseOf({ ecosystem: 'npm', kind: 'removal', basis: 'declaration' })).toBeNull();
});
