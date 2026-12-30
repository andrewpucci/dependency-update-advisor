import { expect, test, vi } from 'vite-plus/test';
import type { LargeInventoryOptions } from '../tests/parity/large-inventory.js';
import { parseReviewConfig } from './config.js';
import {
  EVIDENCE_REASONS,
  validateReviewPacket,
  type ChangeEvidence,
  type EvidenceReason,
  type ReviewPacket,
} from './schema.js';
import { formDecisionUnits, summarizeDecisionCoverage, type DecisionUnit } from './units.js';
import { changeLines, digestLine, gapSentence, renderDecisionBrief } from './reporting.js';
import type { UnavailableStage } from './research.js';
import { limit } from './limits.js';
import { atSettings } from '../tests/support/settings.js';

// Many tests here build and render a 93-member inventory, a second or two each locally and several
// times that on a busy CI runner; a fixed allowance keeps them from timing out by chance.
vi.setConfig({ testTimeout: limit('tests.largeInventoryRenderTimeoutMs') });

function emptyBrief() {
  const repository = { id: 101, owner: 'example', name: 'consumer' };
  const headSha = 'a'.repeat(40);
  const baseSha = 'b'.repeat(40);
  const binding = {
    repository,
    workflow: { id: 301, path: '.github/workflows/ci.yml' },
    runId: 401,
    runAttempt: 1,
    pullNumber: 42,
    headRepository: repository,
    headSha,
    baseRef: 'main',
    baseSha,
    mergeBaseSha: baseSha,
    actorId: 201,
    conclusion: 'success' as const,
    identity: [101, 301, 401, 1, 42, headSha] as const,
  };
  const expected = {
    binding,
    baseSha,
    contextRevision: { repository, sha: 'c'.repeat(40) },
    context: { ok: true as const, status: 'disabled' as const, dependencies: [], reasons: [] },
  };
  const ecosystems = ['npm', 'actions', 'uv'] as const;
  const coverage = { status: 'not_applicable' as const, reasons: [], sourceIds: ['inventory'] };
  const packet: ReviewPacket = {
    version: 1,
    ...expected,
    changes: [],
    relationships: [],
    reachability: [],
    retryAfter: null,
    findings: [],
    coverage: { npm: coverage, actions: coverage, uv: coverage },
    sources: [
      {
        id: 'inventory',
        kind: 'file-list',
        ecosystems: [...ecosystems],
        memberIds: [],
        status: 'available',
        reasons: [],
        provenance: {
          kind: 'inventory',
          repository,
          baseSha,
          headSha,
          absentEcosystems: [...ecosystems],
        },
      },
    ],
  };
  const validated = validateReviewPacket(packet, expected);
  if (!validated.ok) throw new Error('invalid fixture');
  const result = summarizeDecisionCoverage(
    formDecisionUnits(validated.packet),
    parseReviewConfig('{"version":1}'),
    0,
  );
  if (!result.ok) throw new Error('invalid coverage');
  return {
    binding,
    generatedAt: '2026-11-08T00:00:00.000Z',
    coverage: result,
    records: [],
    analysisUnavailable: false,
    signalAttempts: [],
    unavailableStages: [],
    signalBinding: binding,
  };
}

test('renders an attributable empty inventory without a merge verdict', () => {
  const input = emptyBrief();
  const result = renderDecisionBrief(input);
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error('render failed');
  expect(
    result.body.startsWith(
      `<!-- dependabot-intelligent-review -->\n<!-- reviewed-head: ${input.binding.headSha} -->\n`,
    ),
  ).toBe(true);
  expect(result.body).toContain('No dependency changes to review');
  expect(result.body).toContain('2026-11-08');
  expect(result.body).toContain(
    `https://github.com/example/consumer/commit/${input.binding.headSha}`,
  );
  expect(result.body).not.toMatch(/\bmerge\b/i);
});

test.each([
  [
    { stage: 'upstream', reason: 'rate_limit' },
    'Upstream research did not finish (hit a rate limit). Rerun CI later.',
  ],
  [
    { stage: 'signals', reason: 'budget' },
    "Package signal research did not finish (hit a review limit). Not checked within the review's limits; check manually: search the GitHub Advisory Database for each package.",
  ],
] as const)('an empty inventory is not complete when a stage stopped: %o', (stage, action) => {
  const result = renderDecisionBrief({ ...emptyBrief(), unavailableStages: [stage] });
  if (!result.ok) throw new Error('render failed');
  expect(result.body).toContain('Required evidence: Incomplete; 0 changed updates');
  expect(result.body).toContain(`**Next action:** ${action}\n`);
});

test('rejects a binding for a different reviewed head', () => {
  const input = emptyBrief();
  const headSha = 'd'.repeat(40);
  const binding = { ...input.binding, headSha, identity: [101, 301, 401, 1, 42, headSha] as const };
  expect(renderDecisionBrief({ ...input, binding, signalBinding: binding })).toEqual({
    ok: false,
    category: 'input',
  });
});

test('rejects an empty verdict when packet-wide inventory is unavailable', () => {
  const input = emptyBrief();
  const original = input.coverage.inventory.packet;
  const packet = {
    ...original,
    coverage: {
      ...original.coverage,
      uv: { status: 'unavailable' as const, reasons: ['timeout' as const], sourceIds: [] },
    },
  };
  const inventory = formDecisionUnits(packet);
  expect(renderDecisionBrief({ ...input, coverage: { ...input.coverage, inventory } })).toEqual({
    ok: false,
    category: 'content',
  });
});

test('preserves a supplied digest in the metadata prefix', () => {
  const input = emptyBrief();
  const digest = 'c'.repeat(64);
  const result = renderDecisionBrief({ ...input, reviewDigest: digest });
  expect(result.ok && result.body.split('\n')[2]).toBe(`<!-- review-digest: ${digest} -->`);
  expect(renderDecisionBrief({ ...input, reviewDigest: 'invalid' })).toEqual({
    ok: false,
    category: 'input',
  });
});

test('rejects an empty verdict with a nonempty inventory', async () => {
  const { analysisScenario } = await import('../tests/parity/analysis.js');
  const { input: scenario } = await analysisScenario();
  const empty = emptyBrief();
  const binding = scenario.inventory.packet.binding;
  const result = renderDecisionBrief({
    ...empty,
    binding,
    coverage: { ...empty.coverage, inventory: scenario.inventory },
  });
  expect(result).toEqual({ ok: false, category: 'content' });
});

test('reports every unavailable unit and configuration recovery', async () => {
  const { analysisScenario } = await import('../tests/parity/analysis.js');
  const { analyzeDecisionUnits } = await import('./analysis/batches.js');
  const { input, scenario } = await analysisScenario();
  const analysis = await analyzeDecisionUnits(input, { deadlineMs: 700_000 }, { now: () => 0 });
  if (!analysis.ok) throw new Error('analysis fixture failed');
  const result = renderDecisionBrief({
    binding: input.inventory.packet.binding,
    generatedAt: '2026-11-08T00:00:00.000Z',
    coverage: analysis.coverage,
    records: analysis.records,
    analysisUnavailable: analysis.analysisUnavailable,
    signalAttempts: scenario.result.attempts,
    unavailableStages: [],
    signalBinding: scenario.result.binding,
  });
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error('render failed');
  expect(result.body).toContain('Decision queue');
  expect(result.body).toContain('provider configuration or credential');
  const items = queueItemsOf(result.body);
  const entries = items.flatMap(queueEntriesOf);
  expect(entries).toHaveLength(input.inventory.units.length);
  for (const unit of input.inventory.units) expect(unitQueued(entries, unit)).toBe(true);
  for (const item of items)
    expect(item).toContain('Correct the provider configuration or credential, then rerun CI.');
  // Same reason and no gaps, but the direct group's update count differs, so it stays separate.
  const counts = new Set(input.inventory.units.map((unit) => unit.memberCount));
  expect(counts.size).toBeGreaterThan(1);
  expect(items).toHaveLength(counts.size);
  for (const item of items)
    expect(
      new Set(queueEntriesOf(item).map((entry) => /\((\d+) changed/u.exec(entry)?.[1])).size,
    ).toBe(1);
});

test("keeps each gap's member name on a one-unit queue item with several members", async () => {
  const { analysisScenario } = await import('../tests/parity/analysis.js');
  const { analyzeDecisionUnits } = await import('./analysis/batches.js');
  const { input, scenario } = await analysisScenario({ mode: 'malware-failed-group' });
  const analysis = await analyzeDecisionUnits(input, { deadlineMs: 700_000 }, { now: () => 0 });
  if (!analysis.ok) throw new Error('analysis fixture failed');
  const result = renderDecisionBrief({
    binding: input.inventory.packet.binding,
    generatedAt: '2026-11-08T00:00:00.000Z',
    coverage: analysis.coverage,
    records: analysis.records,
    analysisUnavailable: analysis.analysisUnavailable,
    signalAttempts: scenario.result.attempts,
    unavailableStages: [],
    signalBinding: scenario.result.binding,
  });
  if (!result.ok) throw new Error(`render failed: ${result.category}`);
  const summary = analysis.coverage.policyProvenance.assessments.units;
  const grouped = input.inventory.units.flatMap((unit, index) =>
    unit.members.length > 1 && summary[index].gaps.length ? [{ unit, index }] : [],
  );
  expect(grouped.length, 'fixture queues a multi-member unit with gaps').toBeGreaterThan(0);
  // Two members of one unit with the same status and reasons must not share one sentence.
  const sharedAcrossMembers = grouped.some(({ unit, index }) => {
    const links = summary[index].gaps.map((gap) =>
      unit.evidenceLinks.find((entry) => entry.id === gap.sourceId)!,
    );
    return links.some((a) =>
      links.some(
        (b) =>
          a.memberId !== b.memberId &&
          gapKey({ ...a, category: '' }) === gapKey({ ...b, category: '' }),
      ),
    );
  });
  expect(sharedAcrossMembers, 'fixture has same-status gaps on two members').toBe(true);
  for (const { unit, index } of grouped) {
    const item = queueItemsOf(result.body).find((entry) => unitQueued(queueEntriesOf(entry), unit));
    expect(item, unit.members[0].name).toBeDefined();
    expect(queueEntriesOf(item!)).toHaveLength(1);
    for (const gap of summary[index].gaps) {
      const link = unit.evidenceLinks.find((entry) => entry.id === gap.sourceId)!;
      const member = unit.members.find((entry) => entry.id === link.memberId)!;
      // The gap sentence follows its own member's name, not only the unit entry.
      const named = new RegExp(
        `${escapeRegExp(nameSpan(member.name))}: (?:[a-z ,]+ )?${escapeRegExp(categoryLabel(link.category))}`,
        'u',
      );
      expect(item, `${member.name} ${link.category}`).toMatch(named);
      expect(hasGap(item!, link), gapKey(link)).toBe(true);
    }
    // Each member's gaps are stated under its own name, once.
    for (const member of unit.members.filter((entry) =>
      summary[index].gaps.some(
        (gap) => unit.evidenceLinks.find((link) => link.id === gap.sourceId)?.memberId === entry.id,
      ),
    ))
      expect(item!.split(`${nameSpan(member.name)}: `).length - 1, member.name).toBe(1);
  }
});

test('keeps inventory-gap recovery beside configuration recovery when analysis is unavailable', async () => {
  const { analysisScenario } = await import('../tests/parity/analysis.js');
  const { analyzeDecisionUnits } = await import('./analysis/batches.js');
  const { input, scenario } = await analysisScenario();
  const packet = {
    ...input.inventory.packet,
    coverage: {
      ...input.inventory.packet.coverage,
      actions: { status: 'unavailable' as const, reasons: ['permission' as const], sourceIds: [] },
      uv: { status: 'unavailable' as const, reasons: ['timeout' as const], sourceIds: [] },
    },
  };
  const analysis = await analyzeDecisionUnits(
    { ...input, inventory: formDecisionUnits(packet) },
    { deadlineMs: 700_000 },
    { now: () => 0 },
  );
  if (!analysis.ok) throw new Error('analysis fixture failed');
  const [first, second] = analysis.coverage.inventoryGaps;
  expect(analysis.coverage.inventoryGaps).toHaveLength(2);
  expect(first.nextActions[0]).not.toBe(second.nextActions[0]);
  expect(analysis.analysisUnavailable).toBe(true);
  const result = renderDecisionBrief({
    binding: packet.binding,
    generatedAt: '2026-11-08T00:00:00.000Z',
    coverage: analysis.coverage,
    records: analysis.records,
    analysisUnavailable: analysis.analysisUnavailable,
    signalAttempts: scenario.result.attempts,
    unavailableStages: [],
    signalBinding: scenario.result.binding,
  });
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error('render failed');
  const next = result.body
    .split('\n')
    .find((line) => line.startsWith('**Next action:**'))
    ?.replaceAll('\u200b', '');
  expect(next).toContain(first.nextActions[0]);
  expect(next).not.toContain(second.nextActions[0]);
  expect(next).toContain('Correct the provider configuration or credential, then rerun CI.');
});

test('shows a verified malware hold before unavailable analysis', async () => {
  const { analysisScenario } = await import('../tests/parity/analysis.js');
  const { analyzeDecisionUnits } = await import('./analysis/batches.js');
  const { input, scenario } = await analysisScenario({ mode: 'malware' });
  const analysis = await analyzeDecisionUnits(input, { deadlineMs: 700_000 }, { now: () => 0 });
  if (!analysis.ok) throw new Error('analysis fixture failed');
  const result = renderDecisionBrief({
    binding: input.inventory.packet.binding,
    generatedAt: '2026-11-08T00:00:00.000Z',
    coverage: analysis.coverage,
    records: analysis.records,
    analysisUnavailable: analysis.analysisUnavailable,
    signalAttempts: scenario.result.attempts,
    unavailableStages: [],
    signalBinding: scenario.result.binding,
  });
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error('render failed');
  expect(result.body).toContain('Reasons not to merge');
  expect(result.body.indexOf('Reasons not to merge')).toBeLessThan(
    result.body.indexOf('Decision queue'),
  );
  expect(result.body).toContain('provider configuration or credential');
  const blockerSection = result.body
    .split('## Reasons not to merge')[1]
    .split('## Decision queue')[0];
  expect(blockerSection).toContain('child-0');
  expect(blockerSection).toContain('Impact: this finding requires a hold.');
  expect(blockerSection).toContain(
    'The cited active malware advisory affects this exact proposed target.',
  );
  expect(blockerSection).toContain('Do not merge this version; select an unaffected version.');
  expect(blockerSection).toContain('Re-run the exact malware lookup before reconsidering.');
  expect(blockerSection).toContain('https://github.com/advisories/');
});

test('merges a model blocker into the finding-backed hold it explains', async () => {
  const { analysisScenario, analysisDocument } = await import('../tests/parity/analysis.js');
  const { analyzeDecisionUnits } = await import('./analysis/batches.js');
  const { analyzeMistralBatch } = await import('./analysis/mistral.js');
  const { input, scenario } = await analysisScenario({ mode: 'malware' });
  const analysis = await analyzeDecisionUnits(
    {
      ...input,
      config: parseReviewConfig(
        JSON.stringify({
          version: 1,
          analysis: { provider: 'mistral', model: 'synthetic-model' },
        }),
      ),
    },
    { apiKey: 'test', deadlineMs: 700_000 },
    {
      now: () => 0,
      analyze: (batch, options) =>
        analyzeMistralBatch(batch, options, {
          now: () => 0,
          fetch: async () => {
            const document = analysisDocument(batch);
            for (const assessment of document.assessments)
              for (const blocker of assessment.blockers)
                blocker.remediation = [
                  'Do not merge this version; select an unaffected version.',
                  ...blocker.remediation,
                ];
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
        }),
    },
  );
  if (!analysis.ok) throw new Error('analysis fixture failed');
  expect(analysis.records.some((record) => record.assessment?.blockers.length)).toBe(true);
  const result = renderDecisionBrief({
    binding: input.inventory.packet.binding,
    generatedAt: '2026-11-08T00:00:00.000Z',
    coverage: analysis.coverage,
    records: analysis.records,
    analysisUnavailable: analysis.analysisUnavailable,
    signalAttempts: scenario.result.attempts,
    unavailableStages: [],
    signalBinding: scenario.result.binding,
  });
  if (!result.ok) throw new Error('render failed');
  const items = result.body
    .split('## Reasons not to merge')[1]
    .split('\n## ')[0]
    .split('\n')
    .filter((line) => line.startsWith('- '));
  expect(items).toHaveLength(1);
  const [item] = items;
  expect(item).toMatch(/^- `child-0`: /u);
  expect(item).not.toContain('orbit');
  for (const value of [
    'The cited active malware advisory affects this exact proposed target.',
    'Impact: The proposed change needs remediation.',
    'Evidence: ',
    'Resolve the named policy finding or evidence gap.',
    'Re-run the exact malware lookup before reconsidering.',
    'Re-run the dependency review.',
    'https://github.com/advisories/',
  ])
    expect(item).toContain(value);
  expect(item.split('Do not merge this version; select an unaffected version.')).toHaveLength(2);
  expect(item.replaceAll('\u200b', '')).toContain(
    'Evidence: The supplied finding cites this exact member and version. [',
  );
  // Once as model evidence and once as the finding's verified link.
  expect(item.split('https://github.com/advisories/GHSA-mmmm-nnnn-pppp')).toHaveLength(3);
});

test.each([false, true])(
  'renders one bullet for a finding that several policy rules hold (model blockers: %s)',
  async (model) => {
    const { analysisScenario, analysisDocument } = await import('../tests/parity/analysis.js');
    const { preparedSnapshot } = await import('./analysis/contract.js');
    const { analyzeDecisionUnits } = await import('./analysis/batches.js');
    const { analyzeMistralBatch } = await import('./analysis/mistral.js');
    const { input, scenario } = await analysisScenario({ mode: 'yanked' });
    // The schema permits one release finding with both facts; collectors emit them separately.
    const packet = {
      ...input.inventory.packet,
      findings: input.inventory.packet.findings.map((finding) =>
        finding.kind === 'releaseMetadata' && finding.deprecated
          ? { ...finding, publishedAt: Date.parse('2026-11-06T00:00:00Z') }
          : finding,
      ),
    };
    const config = parseReviewConfig(
      JSON.stringify({
        version: 1,
        ...(model ? { analysis: { provider: 'mistral', model: 'synthetic-model' } } : {}),
        policy: {
          verdicts: { recentRelease: 'do_not_merge', deprecatedRelease: 'do_not_merge' },
          minimumReleaseAgeDays: 30,
        },
      }),
    );
    const analysis = await analyzeDecisionUnits(
      { ...input, inventory: formDecisionUnits(packet), config },
      { apiKey: 'test', deadlineMs: 700_000 },
      {
        now: () => 0,
        analyze: (batch, options) =>
          analyzeMistralBatch(batch, options, {
            now: () => 0,
            fetch: async () => {
              const snapshot = preparedSnapshot(batch)!;
              const document = analysisDocument(batch);
              // One blocker per hold, so both rules on the shared finding have a blocker.
              for (const assessment of document.assessments) {
                const unit = snapshot.units.find((entry) => entry.alias === assessment.unitId)!;
                const [base] = assessment.blockers;
                if (!base) continue;
                assessment.blockers = snapshot.holds
                  .filter((hold) => hold.value.unitId === unit.id)
                  .map((hold) => ({
                    ...base,
                    holdId: hold.alias,
                    impact: `The ${hold.value.trace.rule} hold needs remediation.`,
                    validation: [`Recheck the ${hold.value.trace.rule} hold.`],
                  }));
              }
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
          }),
      },
    );
    if (!analysis.ok) throw new Error('analysis fixture failed');
    const held = analysis.coverage.policyProvenance.assessments.units.flatMap((unit) =>
      unit.rules.filter((rule) => rule.findingId && rule.effectiveVerdict === 'do_not_merge'),
    );
    const doubled = held.filter((rule) => rule.rule === 'deprecatedRelease')[0]?.findingId;
    expect(held.filter((rule) => rule.findingId === doubled).map((rule) => rule.rule)).toEqual([
      'recentRelease',
      'deprecatedRelease',
    ]);
    const result = renderDecisionBrief({
      binding: input.inventory.packet.binding,
      generatedAt: '2026-11-08T00:00:00.000Z',
      coverage: analysis.coverage,
      records: analysis.records,
      analysisUnavailable: analysis.analysisUnavailable,
      signalAttempts: scenario.result.attempts,
      unavailableStages: [],
      signalBinding: scenario.result.binding,
    });
    if (!result.ok) throw new Error('render failed');
    const items = result.body
      .split('## Reasons not to merge')[1]
      .split('\n## ')[0]
      .split('\n')
      .filter((line) => line.startsWith('- '));
    expect(items).toHaveLength(new Set(held.map((rule) => rule.findingId)).size);
    expect(items[0]).toMatch(
      // orbit also exists in npm, so the uv package is qualified by its ecosystem.
      /^- `orbit` \(uv\): The exact PyPI release supplies the cited release metadata\./u,
    );
    expect(analysis.records.some((record) => record.assessment?.blockers.length === 2)).toBe(model);
    for (const rule of ['recentRelease', 'deprecatedRelease']) {
      const blocker = [`The ${rule} hold needs remediation.`, `Recheck the ${rule} hold.`];
      for (const value of blocker) expect(items[0].includes(value)).toBe(model);
    }
  },
);

test('labels each finding-backed hold with the member the finding is about', async () => {
  const { analysisScenario } = await import('../tests/parity/analysis.js');
  const { analyzeDecisionUnits } = await import('./analysis/batches.js');
  const { input, scenario } = await analysisScenario({ mode: 'deprecated' });
  const config = parseReviewConfig(
    JSON.stringify({ version: 1, policy: { verdicts: { deprecatedRelease: 'do_not_merge' } } }),
  );
  const analysis = await analyzeDecisionUnits(
    { ...input, config },
    { deadlineMs: 700_000 },
    { now: () => 0 },
  );
  if (!analysis.ok) throw new Error('analysis fixture failed');
  const result = renderDecisionBrief({
    binding: input.inventory.packet.binding,
    generatedAt: '2026-11-08T00:00:00.000Z',
    coverage: analysis.coverage,
    records: analysis.records,
    analysisUnavailable: analysis.analysisUnavailable,
    signalAttempts: scenario.result.attempts,
    unavailableStages: [],
    signalBinding: scenario.result.binding,
  });
  if (!result.ok) throw new Error('render failed');
  const labels = result.body
    .split('## Reasons not to merge')[1]
    .split('\n## ')[0]
    .split('\n')
    .filter((line) => line.startsWith('- '))
    .map((line) => line.slice(2, line.indexOf(':')));
  // Both deprecated members share one group; orbit is not the group's first member.
  // orbit exists in npm and uv, so its label carries the ecosystem.
  expect(labels.sort()).toEqual(['`child-0`', '`orbit` (npm)']);
});

test('renders assessed decision units without treating required evidence gaps as complete', async () => {
  const { analysisScenario, analysisDocument } = await import('../tests/parity/analysis.js');
  const { analyzeDecisionUnits } = await import('./analysis/batches.js');
  const { analyzeMistralBatch } = await import('./analysis/mistral.js');
  const { input, scenario } = await analysisScenario();
  const analysis = await analyzeDecisionUnits(
    input,
    { apiKey: 'test', deadlineMs: 700_000 },
    {
      now: () => 0,
      analyze: (batch, options) =>
        analyzeMistralBatch(batch, options, {
          now: () => 0,
          fetch: async () =>
            Response.json({
              choices: [
                {
                  index: 0,
                  finish_reason: 'stop',
                  message: { role: 'assistant', content: JSON.stringify(analysisDocument(batch)) },
                },
              ],
            }),
        }),
    },
  );
  if (!analysis.ok) throw new Error('analysis fixture failed');
  const result = renderDecisionBrief({
    binding: input.inventory.packet.binding,
    generatedAt: '2026-11-08T00:00:00.000Z',
    coverage: analysis.coverage,
    records: analysis.records,
    analysisUnavailable: analysis.analysisUnavailable,
    signalAttempts: scenario.result.attempts,
    unavailableStages: [],
    signalBinding: scenario.result.binding,
  });
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error('render failed');
  expect(result.body).toContain('Package assessments');
  expect(result.body).toContain('Decision coverage');
  expect(result.body).toContain(' — release age: older than the 1-day minimum.');
  // Finding lines label a citation by its source kind (#412 link and finding compaction revision).
  expect(result.body).toContain('[publication time](<');
  expect(result.body).toContain(' base file');
  expect(result.body).toContain(' proposed file');
  expect(result.body).not.toContain('releaseMetadata');
  expect(result.body).not.toContain('publishTime');
  expect(result.body).toContain('**Recommendation:** Merge.');
  expect(result.body).toContain('**Next action:** Review the evidence, then merge.');
  expect(result.body).toContain('Required evidence: Complete.');
  const assessments = result.body
    .split('## Package assessments')[1]
    .split('## Unchecked signals')[0];
  const assessmentBlocks = assessments.split(/\n(?=- )/u).filter((block) => block.startsWith('- '));
  expect(assessmentBlocks).toHaveLength(input.inventory.units.length);
  expect(assessmentBlocks.every((block) => block.includes('  - Assessment:'))).toBe(true);
  const guide =
    'https://github.com/andrewpucci/dependency-update-advisor/blob/main/docs/policy-guide.md';
  expect(
    assessmentBlocks.every((block) =>
      /\n {2}- \[Policy\]\(<https:\/\/github\.com\/andrewpucci\/dependency-update-advisor\/blob\/main\/docs\/policy-guide\.md>\): [a-z ]+; evidence: (complete|partial)\./u.test(
        block,
      ),
    ),
  ).toBe(true);
  expect(result.body.split(guide)).toHaveLength(assessmentBlocks.length + 1);
  expect(assessmentBlocks.every((block) => block.includes('](<https://'))).toBe(true);
  expect(assessmentBlocks[0]).toContain('https://github.com/fixture/action/releases/tag/v2.0.0');
  expect(assessmentBlocks[1]).toContain(
    'https://github.com/fixture/npm-child-0/releases/tag/v2.0.0',
  );
  expect(assessmentBlocks[2]).toContain('https://github.com/fixture/py-orbit/releases/tag/v2.0.0');
  expect(assessmentBlocks[2]).toContain('**`orbit`** (uv, direct): 1.0.0 → 2.0.0');
  const groupedUnit = input.inventory.units[1];
  expect(groupedUnit.members.length).toBeGreaterThan(1);
  for (const member of groupedUnit.members)
    expect(assessmentBlocks[1]).toContain(
      `${nameSpan(member.name)}: ${member.currentVersion} → ${member.proposedVersion}`,
    );
  const unchecked = result.body.split('## Unchecked signals')[1];
  expect(unchecked).toContain('- **`fixture/action`** (actions)');
  expect(unchecked).toContain('- **`orbit`** (uv)');
  expect(unchecked.match(/- \*\*`fixture\/action`\*\*/gu)).toHaveLength(1);
  expect(unchecked).toContain('deprecation, publisher, trust: unsupported; unavailable.');
  const members = input.inventory.units.flatMap((unit) => unit.members);
  const npmOrbit = members.find((member) => member.name === 'orbit' && member.ecosystem === 'npm');
  const uvOrbit = members.find((member) => member.name === 'orbit' && member.ecosystem === 'uv');
  if (!npmOrbit || !uvOrbit) throw new Error('missing same-name package fixtures');
  const signals = renderDecisionBrief({
    binding: input.inventory.packet.binding,
    generatedAt: '2026-11-08T00:00:00.000Z',
    coverage: analysis.coverage,
    records: analysis.records,
    analysisUnavailable: analysis.analysisUnavailable,
    signalAttempts: [
      ...scenario.result.attempts,
      {
        memberId: npmOrbit.id,
        side: 'base',
        category: 'license',
        url: null,
        outcome: 'unavailable',
        reasons: ['timeout'],
        sourceIds: [],
        truncated: false,
      },
      {
        memberId: uvOrbit.id,
        side: 'head',
        category: 'license',
        url: null,
        outcome: 'unavailable',
        reasons: ['permission'],
        sourceIds: [],
        truncated: false,
      },
    ],
    unavailableStages: [],
    signalBinding: scenario.result.binding,
  });
  if (!signals.ok) throw new Error('render failed');
  const signalSection = signals.body.split('## Unchecked signals')[1];
  const npmSignals = signalSection.split('- **`orbit`** (npm)')[1].split('\n- **')[0];
  const uvSignals = signalSection.split('- **`orbit`** (uv)')[1].split('\n- **')[0];
  expect(npmSignals).toContain('license (base): timeout; unavailable.');
  expect(npmSignals).not.toContain('license (proposed): permission');
  expect(uvSignals).toContain('license (proposed): permission; unavailable.');
  expect(uvSignals).not.toContain('license (base): timeout');
  if (process.env.O1_GROUPED_PREVIEW) {
    const fs = await import('node:fs/promises');
    await fs.writeFile(process.env.O1_GROUPED_PREVIEW, result.body);
  }
});

test('distinguishes unchecked signals for same-name packages in different roots', async () => {
  const { analysisScenario } = await import('../tests/parity/analysis.js');
  const { analyzeDecisionUnits } = await import('./analysis/batches.js');
  const { input: original, scenario } = await analysisScenario({ inventory: { uvVariants: true } });
  const originalVariants = original.inventory.units
    .flatMap((unit) => unit.members)
    .filter((member) => member.name === 'orbit' && member.ecosystem === 'uv');
  expect(originalVariants).toHaveLength(2);
  const moved = original.inventory.packet.changes.find(
    (change) => change.id === originalVariants[1].id && change.ecosystem === 'uv',
  );
  if (!moved || moved.ecosystem !== 'uv' || !moved.from || !moved.to)
    throw new Error('missing uv variant fixture');
  const inventorySources = (['from', 'to'] as const).map((side) => {
    const source = original.inventory.packet.sources.find(
      (item) => item.id === moved[side]!.sourceId,
    );
    if (!source || source.provenance.kind !== 'file') throw new Error('missing inventory source');
    return {
      ...source,
      id: `other-root-${side}`,
      memberIds: [moved.id],
      provenance: { ...source.provenance, path: 'packages/other/uv.lock' },
    };
  });
  const packet = {
    ...original.inventory.packet,
    sources: [...original.inventory.packet.sources, ...inventorySources],
    changes: original.inventory.packet.changes.map((change) =>
      change.id === originalVariants[1].id && change.ecosystem === 'uv'
        ? {
            ...change,
            from: change.from && {
              ...change.from,
              root: 'packages/other',
              sourceId: 'other-root-from',
            },
            to: change.to && { ...change.to, root: 'packages/other', sourceId: 'other-root-to' },
          }
        : change,
    ),
  };
  const validated = validateReviewPacket(packet, {
    binding: packet.binding,
    baseSha: packet.baseSha,
    contextRevision: packet.contextRevision,
    context: packet.context,
  });
  if (!validated.ok)
    throw new Error(`invalid different-root fixture: ${JSON.stringify(validated.error)}`);
  const inventory = formDecisionUnits(validated.packet);
  const input = { ...original, inventory, unitIds: inventory.units.map((unit) => unit.id) };
  const analysis = await analyzeDecisionUnits(input, { deadlineMs: 700_000 }, { now: () => 0 });
  if (!analysis.ok) throw new Error('analysis fixture failed');
  const variants = input.inventory.units
    .flatMap((unit) => unit.members)
    .filter((member) => member.name === 'orbit' && member.ecosystem === 'uv');
  expect(variants).toHaveLength(2);
  const result = renderDecisionBrief({
    binding: input.inventory.packet.binding,
    generatedAt: '2026-11-08T00:00:00.000Z',
    coverage: analysis.coverage,
    records: analysis.records,
    analysisUnavailable: analysis.analysisUnavailable,
    signalAttempts: [
      ...scenario.result.attempts,
      ...variants.map((member, index) => ({
        memberId: member.id,
        side: 'head' as const,
        category: 'license',
        url: null,
        outcome: 'unavailable' as const,
        reasons: [index === 0 ? ('timeout' as const) : ('permission' as const)],
        sourceIds: [],
        truncated: false,
      })),
    ],
    unavailableStages: [],
    signalBinding: scenario.result.binding,
  });
  if (!result.ok) throw new Error('render failed');
  const unchecked = result.body.split('## Unchecked signals')[1];
  for (const [index, member] of variants.entries()) {
    const root = member.id === originalVariants[1].id ? 'packages/other' : '.';
    const heading = `- **\`orbit\`** (uv, root ${root}, ${member.proposedVersion})`;
    const block = unchecked.split(heading)[1]?.split('\n- **')[0];
    expect(block).toContain(
      `license (proposed): ${index === 0 ? 'timeout' : 'permission'}; unavailable.`,
    );
  }
});

test('reports inventory recovery when no changes can be identified', () => {
  const input = emptyBrief();
  const original = input.coverage.inventory.packet;
  const packet = {
    ...original,
    coverage: {
      ...original.coverage,
      uv: { status: 'unavailable' as const, reasons: ['timeout' as const], sourceIds: [] },
    },
  };
  const coverage = summarizeDecisionCoverage(
    formDecisionUnits(packet),
    parseReviewConfig('{"version":1}'),
    0,
    {},
  );
  if (!coverage.ok) throw new Error('invalid fixture');
  const result = renderDecisionBrief({ ...input, coverage });
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error('render failed');
  expect(result.body).toContain('No merge recommendation');
  expect(result.body).toContain('uv:');
  expect(result.body).not.toContain('No dependency changes to review');
});

test('shows a failed exact-version license lookup without inventing license information', async () => {
  const { analysisScenario, analysisDocument } = await import('../tests/parity/analysis.js');
  const { analyzeDecisionUnits } = await import('./analysis/batches.js');
  const { analyzeMistralBatch } = await import('./analysis/mistral.js');
  const { input, scenario } = await analysisScenario();
  const analysis = await analyzeDecisionUnits(
    input,
    { apiKey: 'test', deadlineMs: 700_000 },
    {
      now: () => 0,
      analyze: (batch, options) =>
        analyzeMistralBatch(batch, options, {
          now: () => 0,
          fetch: async () =>
            Response.json({
              choices: [
                {
                  index: 0,
                  finish_reason: 'stop',
                  message: { role: 'assistant', content: JSON.stringify(analysisDocument(batch)) },
                },
              ],
            }),
        }),
    },
  );
  if (!analysis.ok) throw new Error('analysis fixture failed');
  const attempt = scenario.result.attempts.find((entry) => entry.category === 'license');
  if (!attempt) throw new Error('missing license fixture');
  const attempts = scenario.result.attempts.map((entry) =>
    entry === attempt
      ? { ...entry, outcome: 'unavailable' as const, reasons: ['timeout' as const], sourceIds: [] }
      : entry,
  );
  const result = renderDecisionBrief({
    binding: input.inventory.packet.binding,
    generatedAt: '2026-11-08T00:00:00.000Z',
    coverage: analysis.coverage,
    records: analysis.records,
    analysisUnavailable: false,
    signalAttempts: attempts,
    unavailableStages: [],
    signalBinding: scenario.result.binding,
  });
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error('render failed');
  const member = input.inventory.units
    .flatMap((unit) => unit.members)
    .find((item) => item.id === attempt.memberId);
  if (!member) throw new Error('missing member fixture');
  const unchecked = result.body.split('## Unchecked signals')[1];
  const memberBlock = unchecked
    .split(`- **${nameSpan(member.name)}** (${member.ecosystem})`)[1]
    .split('\n- **')[0];
  expect(memberBlock).toContain(
    `license (${attempt.side === 'head' ? 'proposed' : 'base'}): timeout; unavailable.`,
  );
});

test('renders a validated actionable capability with local context and upstream evidence', async () => {
  const { analysisWithContext, capabilityDocument } = await import('../tests/parity/analysis.js');
  const { preparedSnapshot } = await import('./analysis/contract.js');
  const { analyzeDecisionUnits } = await import('./analysis/batches.js');
  const { analyzeMistralBatch } = await import('./analysis/mistral.js');
  const { batch } = await analysisWithContext('available');
  const snapshot = preparedSnapshot(batch)!;
  const result = await analyzeDecisionUnits(
    { inventory: snapshot.inventory, config: snapshot.config, evaluatedAt: snapshot.evaluatedAt },
    { apiKey: 'test', deadlineMs: 700_000 },
    {
      now: () => 0,
      analyze: (prepared, options) =>
        analyzeMistralBatch(prepared, options, {
          now: () => 0,
          fetch: async () =>
            Response.json({
              choices: [
                {
                  index: 0,
                  finish_reason: 'stop',
                  message: {
                    role: 'assistant',
                    content: JSON.stringify(capabilityDocument(prepared).document),
                  },
                },
              ],
            }),
        }),
    },
  );
  if (!result.ok) throw new Error('analysis fixture failed');
  const rendered = renderDecisionBrief({
    binding: snapshot.inventory.packet.binding,
    generatedAt: '2026-11-08T00:00:00.000Z',
    coverage: result.coverage,
    records: result.records,
    analysisUnavailable: result.analysisUnavailable,
    signalAttempts: [],
    unavailableStages: [],
    signalBinding: snapshot.inventory.packet.binding,
  });
  expect(rendered.ok).toBe(true);
  if (!rendered.ok) throw new Error('render failed');
  expect(rendered.body).toContain('New capabilities to adopt now');
  expect(rendered.body).toContain('Adopt the helper');
  expect(rendered.body).toContain('Repository context');
  const capability = result.records.flatMap(
    (record) => record.assessment?.newFunctionality ?? [],
  )[0];
  if (!capability) throw new Error('missing capability fixture');
  const capabilitySection = rendered.body
    .split('## New capabilities to adopt now')[1]
    .split('## ')[0];
  expect(capabilitySection).toContain(`](<${capability.sourceUrl}>)`);
  // The optional sections keep source titles (#412 link and finding compaction revision, item 2).
  const cited = snapshot.inventory.packet.sources.find(
    (source) => source.id === capability.sourceId,
  )!;
  if (cited.provenance.kind !== 'upstream') throw new Error('capability source provenance');
  expect(capabilitySection).toContain(
    `[${renderedTitle(cited.provenance.title)}](<${capability.sourceUrl}>)`,
  );
  // Only the capabilities to adopt now are visible.
  const renderAs = (usefulnesses: readonly ('use_now' | 'consider_later' | 'not_relevant')[]) => {
    const again = renderDecisionBrief({
      binding: snapshot.inventory.packet.binding,
      generatedAt: '2026-11-08T00:00:00.000Z',
      coverage: result.coverage,
      records: result.records.map((record) =>
        record.assessment
          ? {
              ...record,
              assessment: {
                ...record.assessment,
                newFunctionality: usefulnesses.flatMap((usefulness) =>
                  record.assessment!.newFunctionality.map((item) => ({ ...item, usefulness })),
                ),
              },
            }
          : record,
      ),
      analysisUnavailable: result.analysisUnavailable,
      signalAttempts: [],
      unavailableStages: [],
      signalBinding: snapshot.inventory.packet.binding,
    });
    if (!again.ok) throw new Error(again.category);
    expectOwnDetails(again.body);
    return again.body;
  };
  const all = renderAs(['not_relevant', 'consider_later', 'use_now']);
  expect([...all.matchAll(/^## (.*)$/gmu)].map((match) => match[1]).slice(-4)).toEqual([
    'New capabilities to adopt now',
    'Consider later',
    'Not relevant',
    'Unchecked signals',
  ]);
  for (const [usefulness, name, summary] of [
    ['consider_later', 'Consider later', '1 new feature to consider later'],
    ['not_relevant', 'Not relevant', '1 new feature judged not relevant'],
  ] as const) {
    const later = renderAs([usefulness]);
    expect(later).not.toContain('New capabilities to adopt now');
    expect(later).toContain(`\n## ${name}\n\n<details>\n<summary>${summary}</summary>\n\n- `);
  }
  expect(rendered.body).toContain('\n## New capabilities to adopt now\n\n- ');
  const otherSource = snapshot.inventory.packet.sources.find(
    (source) =>
      source.provenance.kind === 'upstream' &&
      source.status !== 'unavailable' &&
      !source.memberIds.includes(capability.memberId),
  );
  if (!otherSource || otherSource.provenance.kind !== 'upstream')
    throw new Error('missing other source fixture');
  const records = result.records.map((record) => {
    if (!record.assessment?.newFunctionality.length) return record;
    return {
      ...record,
      assessment: {
        ...record.assessment,
        newFunctionality: record.assessment.newFunctionality.map((capability) => ({
          ...capability,
          sourceId: otherSource.id,
          sourceUrl: otherSource.provenance.kind === 'upstream' ? otherSource.provenance.url : '',
        })),
      },
    };
  });
  expect(
    renderDecisionBrief({
      binding: snapshot.inventory.packet.binding,
      generatedAt: '2026-11-08T00:00:00.000Z',
      coverage: result.coverage,
      records,
      analysisUnavailable: result.analysisUnavailable,
      signalAttempts: [],
      unavailableStages: [],
      signalBinding: snapshot.inventory.packet.binding,
    }),
  ).toEqual({ ok: false, category: 'reference' });
});

test.each(['child-0', 'orbit'])(
  'renders an assessed coverage-policy hold labelled with the gap owner %s',
  async (owner) => {
    const { analysisScenario, analysisDocument } = await import('../tests/parity/analysis.js');
    const { analyzeDecisionUnits } = await import('./analysis/batches.js');
    const { analyzeMistralBatch } = await import('./analysis/mistral.js');
    const { input, scenario } = await analysisScenario({ mode: 'malware-failed' });
    // Members sort by ID, so moving the failed lookup to orbit makes the owner a non-first member.
    const npm = input.inventory.packet.changes.filter((change) => change.ecosystem === 'npm');
    expect(npm).toHaveLength(2);
    const packet = {
      ...input.inventory.packet,
      changes: input.inventory.packet.changes.map((change) =>
        owner === 'child-0' || !npm.some((entry) => entry.id === change.id)
          ? change
          : {
              ...change,
              evidence: {
                ...change.evidence,
                malware: npm.find((other) => other.id !== change.id)!.evidence.malware,
              },
            },
      ),
    };
    const config = parseReviewConfig(
      JSON.stringify({
        version: 1,
        analysis: { provider: 'mistral', model: 'synthetic-model' },
        policy: { verdicts: { incompleteEvidence: 'do_not_merge' } },
      }),
    );
    const analysis = await analyzeDecisionUnits(
      { ...input, inventory: formDecisionUnits(packet), config },
      { apiKey: 'test', deadlineMs: 700_000 },
      {
        now: () => 0,
        analyze: (batch, options) =>
          analyzeMistralBatch(batch, options, {
            now: () => 0,
            fetch: async () =>
              Response.json({
                choices: [
                  {
                    index: 0,
                    finish_reason: 'stop',
                    message: {
                      role: 'assistant',
                      content: JSON.stringify(analysisDocument(batch)),
                    },
                  },
                ],
              }),
          }),
      },
    );
    if (!analysis.ok) throw new Error('analysis fixture failed');
    expect(analysis.coverage.outcome).toEqual({ kind: 'advice', verdict: 'do_not_merge' });
    const rendered = renderDecisionBrief({
      binding: input.inventory.packet.binding,
      generatedAt: '2026-11-08T00:00:00.000Z',
      coverage: analysis.coverage,
      records: analysis.records,
      analysisUnavailable: analysis.analysisUnavailable,
      signalAttempts: scenario.result.attempts,
      unavailableStages: [],
      signalBinding: scenario.result.binding,
    });
    expect(rendered.ok).toBe(true);
    if (!rendered.ok) throw new Error('render failed');
    expect(rendered.body).toContain('The proposed change needs remediation');
    const reasons = rendered.body
      .split('## Reasons not to merge')[1]
      .split('\n## ')[0]
      .split('\n')
      .filter((line) => line.startsWith('- '));
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toMatch(
      // orbit exists in npm and uv, so the npm gap owner is qualified by its ecosystem.
      new RegExp(
        `^- ${owner === 'orbit' ? '`orbit` \\(npm\\)' : nameSpan(owner)}: The supplied policy requires a hold\\.`,
        'u',
      ),
    );
  },
);

test('omits oversized optional assessment details with a visible notice', async () => {
  const { analysisScenario, analysisDocument } = await import('../tests/parity/analysis.js');
  const { analyzeDecisionUnits } = await import('./analysis/batches.js');
  const { analyzeMistralBatch } = await import('./analysis/mistral.js');
  const { input, scenario } = await analysisScenario();
  const analysis = await analyzeDecisionUnits(
    input,
    { apiKey: 'test', deadlineMs: 700_000 },
    {
      now: () => 0,
      analyze: (batch, options) =>
        analyzeMistralBatch(batch, options, {
          now: () => 0,
          fetch: async () =>
            Response.json({
              choices: [
                {
                  index: 0,
                  finish_reason: 'stop',
                  message: { role: 'assistant', content: JSON.stringify(analysisDocument(batch)) },
                },
              ],
            }),
        }),
    },
  );
  if (!analysis.ok) throw new Error('analysis fixture failed');
  const records = structuredClone(analysis.records);
  if (!records[0].assessment) throw new Error('assessment fixture');
  records[0] = {
    ...records[0],
    assessment: {
      ...records[0].assessment,
      reason: { text: 'x'.repeat(limit('comment.maxBodyCodeUnits')), references: [] },
    },
  };
  const result = renderDecisionBrief({
    binding: input.inventory.packet.binding,
    generatedAt: '2026-11-08T00:00:00.000Z',
    coverage: analysis.coverage,
    records,
    analysisUnavailable: false,
    signalAttempts: scenario.result.attempts,
    unavailableStages: [],
    signalBinding: scenario.result.binding,
  });
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error('render failed');
  expect(result.body.length).toBeLessThanOrEqual(limit('comment.maxBodyCodeUnits'));
  expect(result.body).toContain('omitted');
  expect(result.body).toContain('Decision coverage');
});

test('retains every unresolved action at exactly the comment limit and rejects overflow', async () => {
  const { analysisScenario } = await import('../tests/parity/analysis.js');
  const { analyzeDecisionUnits } = await import('./analysis/batches.js');
  const { input } = await analysisScenario();
  const analysis = await analyzeDecisionUnits(input, { deadlineMs: 700_000 }, { now: () => 0 });
  if (!analysis.ok) throw new Error('analysis fixture failed');
  const original = analysis.records[0];
  if (original.state.state === 'assessed') throw new Error('expected unresolved');
  const state = original.state;
  const make = (reason: string) => {
    const records = analysis.records.map((record, index) =>
      index ? record : { ...record, state: { ...state, reason } },
    );
    const policy = analysis.coverage.policyProvenance.assessments;
    const assessments = policy.assessments.map((entry, index) =>
      index ? entry : { ...entry, reason },
    );
    const unresolvedUnits = policy.unresolvedUnits.map((entry, index) =>
      index ? entry : { ...entry, reason },
    );
    const coverage = {
      ...analysis.coverage,
      policyProvenance: {
        ...analysis.coverage.policyProvenance,
        assessments: { ...policy, assessments, unresolvedUnits },
      },
    };
    return {
      binding: input.inventory.packet.binding,
      generatedAt: '2026-11-08T00:00:00.000Z',
      reviewDigest: 'c'.repeat(64),
      coverage,
      records,
      analysisUnavailable: true,
      signalAttempts: [],
      unavailableStages: [],
      signalBinding: input.inventory.packet.binding,
    };
  };
  const baseline = renderDecisionBrief(make('é<'));
  if (!baseline.ok) throw new Error('render fixture');
  const length = limit('comment.maxBodyCodeUnits') - baseline.body.length + 1;
  const exact = renderDecisionBrief(make('é'.repeat(length) + '<'));
  expect(exact.ok).toBe(true);
  if (!exact.ok) throw new Error('exact boundary failed');
  expect(exact.body.length).toBe(limit('comment.maxBodyCodeUnits'));
  expect(exact.body).toContain('Decision queue');
  expect(exact.body).toContain('&lt;');
  expect(exact.body).toContain(`<!-- review-digest: ${'c'.repeat(64)} -->`);
  const verifyQueue = (body: string) => {
    const items = queueItemsOf(body);
    const entries = items.flatMap(queueEntriesOf);
    expect(entries).toHaveLength(input.inventory.units.length);
    for (const unit of input.inventory.units) expect(unitQueued(entries, unit)).toBe(true);
    for (const item of items)
      expect(item).toContain('Correct the provider configuration or credential, then rerun CI.');
  };
  verifyQueue(exact.body);
  const overflow = renderDecisionBrief(make('é'.repeat(length + 1) + '<'));
  expect(overflow.ok && overflow.body).toContain('omitted');
  if (!overflow.ok) throw new Error('overflow rendering failed');
  verifyQueue(overflow.body);
  // Required content too long for the comment becomes the decision digest, with the full review,
  // every unresolved action in it, kept for the step summary.
  const digest = renderDecisionBrief(make('é'.repeat(length + 5_000) + '<'));
  if (!digest.ok || digest.summary === undefined) throw new Error('digest rendering failed');
  expect(digest.body.length).toBeLessThanOrEqual(limit('comment.maxBodyCodeUnits'));
  expect(digest.body).toContain('## Decision digest');
  verifyQueue(digest.summary);
  // A full review larger than the step summary allows is still refused.
  const summaryUnits = Math.ceil(limit('github.stepSummary.maxBytes') / 2);
  expect(renderDecisionBrief(make('é'.repeat(summaryUnits) + '<'))).toEqual({
    ok: false,
    category: 'size',
  });
});

test('neutralizes external Markdown, HTML and GitHub autolinks in assessment text', async () => {
  const { analysisScenario, analysisDocument } = await import('../tests/parity/analysis.js');
  const { analyzeDecisionUnits } = await import('./analysis/batches.js');
  const { analyzeMistralBatch } = await import('./analysis/mistral.js');
  const { input, scenario } = await analysisScenario();
  const hostile =
    '@alice @acme/team #123 owner/repo#123 GH-123 gh-456 https://evil.example :smile: ffffffffffffffffffffffffffffffffffffffff </details> <!-- reviewed-head: fake --> [click](https://evil.example)';
  const analysis = await analyzeDecisionUnits(
    input,
    { apiKey: 'test', deadlineMs: 700_000 },
    {
      now: () => 0,
      analyze: (batch, options) =>
        analyzeMistralBatch(batch, options, {
          now: () => 0,
          fetch: async () => {
            const document = analysisDocument(batch);
            document.assessments[0].reason.text = hostile;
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
        }),
    },
  );
  if (!analysis.ok) throw new Error('analysis fixture failed');
  const result = renderDecisionBrief({
    binding: input.inventory.packet.binding,
    generatedAt: '2026-11-08T00:00:00.000Z',
    coverage: analysis.coverage,
    records: analysis.records,
    analysisUnavailable: false,
    signalAttempts: scenario.result.attempts,
    unavailableStages: [],
    signalBinding: scenario.result.binding,
  });
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error('render failed');
  expect(result.body).not.toContain('@alice');
  expect(result.body).not.toContain('@acme/team');
  expect(result.body).not.toContain('#123');
  expect(result.body).not.toContain('owner/repo#123');
  expect(result.body).not.toMatch(/\bgh-\d/iu);
  expect(result.body).not.toContain(':smile:');
  expect(result.body).not.toContain('ffffffffffffffffffffffffffffffffffffffff');
  expect(result.body).not.toContain('https://evil.example');
  expectOwnDetails(result.body);
  expect(result.body).not.toContain('<!-- reviewed-head: fake -->');
  if (process.env.O1_MARKDOWN_PROBE) {
    const fs = await import('node:fs/promises');
    await fs.writeFile(process.env.O1_MARKDOWN_PROBE, result.body);
  }
});

/** Each M2 failure category with the start of the recovery action it renders. */
const RECOVERY_BY_CATEGORY: [string, string][] = [
  ...[
    'transport',
    'http-auth',
    'http-rate-limit',
    'http-server',
    'http-other',
    'media-type',
    'response-size',
    'encoding',
    'envelope',
    'json',
    'deadline',
    'cancelled',
    'call_budget',
  ].map((category): [string, string] => [category, 'Rerun CI to retry dependency analysis.']),
  ['configuration', 'Correct the provider configuration or credential'],
  ...['budget', 'length'].map((category): [string, string] => [
    category,
    'Inspect the oversized input or response',
  ]),
  ...['input', 'projection', 'reference', 'schema', 'policy', 'unexpected'].map(
    (category): [string, string] => [category, 'Investigate the failed review data or validation'],
  ),
];

test('maps every M2 failure category to its applicable recovery action', async () => {
  const { analysisScenario } = await import('../tests/parity/analysis.js');
  const { analyzeDecisionUnits } = await import('./analysis/batches.js');
  const { input, scenario } = await analysisScenario();
  const analysis = await analyzeDecisionUnits(input, { deadlineMs: 700_000 }, { now: () => 0 });
  if (!analysis.ok) throw new Error('analysis fixture failed');
  for (const [category, expected] of RECOVERY_BY_CATEGORY) {
    const records = analysis.records.map((record) => ({ ...record, category }));
    const result = renderDecisionBrief({
      binding: input.inventory.packet.binding,
      generatedAt: '2026-11-08T00:00:00.000Z',
      coverage: analysis.coverage,
      records,
      analysisUnavailable: true,
      signalAttempts: scenario.result.attempts,
      unavailableStages: [],
      signalBinding: scenario.result.binding,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(category);
    expect(result.body).toContain(expected);
    const items = queueItemsOf(result.body);
    expect(items.flatMap(queueEntriesOf)).toHaveLength(input.inventory.units.length);
    for (const item of items) expect(item).toContain(expected);
  }
});

test('rejects a merge outcome that contradicts the authoritative unresolved coverage', async () => {
  const { analysisScenario } = await import('../tests/parity/analysis.js');
  const { analyzeDecisionUnits } = await import('./analysis/batches.js');
  const { input, scenario } = await analysisScenario();
  const analysis = await analyzeDecisionUnits(input, { deadlineMs: 700_000 }, { now: () => 0 });
  if (!analysis.ok) throw new Error('analysis fixture failed');
  const coverage = {
    ...analysis.coverage,
    outcome: { kind: 'advice' as const, verdict: 'merge' as const },
  };
  expect(
    renderDecisionBrief({
      binding: input.inventory.packet.binding,
      generatedAt: '2026-11-08T00:00:00.000Z',
      coverage,
      records: analysis.records,
      analysisUnavailable: true,
      signalAttempts: scenario.result.attempts,
      unavailableStages: [],
      signalBinding: scenario.result.binding,
    }),
  ).toEqual({ ok: false, category: 'content' });
});

test('retains the exact next action for assessed evidence gaps and relaxed advice', async () => {
  const { analysisScenario, analysisDocument } = await import('../tests/parity/analysis.js');
  const { analyzeDecisionUnits } = await import('./analysis/batches.js');
  const { analyzeMistralBatch } = await import('./analysis/mistral.js');
  const { input, scenario } = await analysisScenario({ mode: 'malware-failed' });
  const analysis = await analyzeDecisionUnits(
    input,
    { apiKey: 'test', deadlineMs: 700_000 },
    {
      now: () => 0,
      analyze: (batch, options) =>
        analyzeMistralBatch(batch, options, {
          now: () => 0,
          fetch: async () =>
            Response.json({
              choices: [
                {
                  index: 0,
                  finish_reason: 'stop',
                  message: { role: 'assistant', content: JSON.stringify(analysisDocument(batch)) },
                },
              ],
            }),
        }),
    },
  );
  if (!analysis.ok) throw new Error('analysis fixture failed');
  expect(analysis.coverage.outcome).toEqual({ kind: 'advice', verdict: 'merge_with_followups' });
  const result = renderDecisionBrief({
    binding: input.inventory.packet.binding,
    generatedAt: '2026-11-08T00:00:00.000Z',
    coverage: analysis.coverage,
    records: analysis.records,
    analysisUnavailable: false,
    signalAttempts: scenario.result.attempts,
    unavailableStages: [],
    signalBinding: scenario.result.binding,
  });
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error('render failed');
  expect(result.body).toContain('Merge with follow-ups');
  expect(result.body).toContain('Required evidence: Incomplete');
  expect(result.body).toContain('Non-blocking follow-ups');
  expect(result.body).toContain('malware evidence');
  const gapUnit = analysis.coverage.policyProvenance.assessments.units.find((unit) =>
    unit.gaps.some((gap) =>
      input.inventory.units
        .find((candidate) => candidate.id === unit.id)
        ?.evidenceLinks.some((link) => link.id === gap.sourceId && link.category === 'malware'),
    ),
  );
  if (!gapUnit) throw new Error('missing malware gap');
  const unit = input.inventory.units.find((candidate) => candidate.id === gapUnit.id)!;
  const assessmentIndex = input.inventory.units.findIndex(
    (candidate) => candidate.id === gapUnit.id,
  );
  const assessments = result.body.split('## Package assessments')[1].split('## ')[0];
  const assessmentBlocks = assessments.split(/\n(?=- )/u).filter((block) => block.startsWith('- '));
  expect(assessmentBlocks[assessmentIndex]).toContain('evidence: partial.');
  const link = unit.evidenceLinks.find(
    (entry) =>
      entry.category === 'malware' && gapUnit.gaps.some((gap) => gap.sourceId === entry.id),
  )!;
  const member = unit.members.find((entry) => entry.id === link.memberId)!;
  const gapAction = `- ${nameSpan(member.name)}: malware evidence is ${link.status} (${reasonsText(link.reasons)}). Source could not be trusted; check manually: search the GitHub Advisory Database for it.`;
  expect(gapLinesOf(result.body).join('\n')).toContain(gapAction);
  const records = analysis.records.map((record, index) =>
    index || !record.assessment
      ? record
      : {
          ...record,
          assessment: {
            ...record.assessment,
            reason: { text: 'x'.repeat(limit('comment.maxBodyCodeUnits')), references: [] },
          },
        },
  );
  const boundary = renderDecisionBrief({
    binding: input.inventory.packet.binding,
    generatedAt: '2026-11-08T00:00:00.000Z',
    coverage: analysis.coverage,
    records,
    analysisUnavailable: false,
    signalAttempts: scenario.result.attempts,
    unavailableStages: [],
    signalBinding: scenario.result.binding,
  });
  expect(boundary.ok).toBe(true);
  if (!boundary.ok) throw new Error('boundary rendering failed');
  expect(boundary.body).toContain('omitted');
  expect(boundary.body).toContain('malware evidence');
  expect(boundary.body).toContain('Non-blocking follow-ups');
  expect(gapLinesOf(boundary.body).join('\n')).toContain(gapAction);
});

test('shows the gap and its action for a gap-only update without a follow-up', async () => {
  const { analysisScenario, analysisDocument } = await import('../tests/parity/analysis.js');
  const { analyzeDecisionUnits } = await import('./analysis/batches.js');
  const { analyzeMistralBatch } = await import('./analysis/mistral.js');
  const { input, scenario } = await analysisScenario({ mode: 'malware-failed' });
  const analysis = await analyzeDecisionUnits(
    input,
    { apiKey: 'test', deadlineMs: 700_000 },
    {
      now: () => 0,
      analyze: (batch, options) =>
        analyzeMistralBatch(batch, options, {
          now: () => 0,
          fetch: async () => {
            const document = analysisDocument(batch);
            for (const entry of document.assessments) entry.followups = [];
            const message = { role: 'assistant', content: JSON.stringify(document) };
            return Response.json({ choices: [{ index: 0, finish_reason: 'stop', message }] });
          },
        }),
    },
  );
  if (!analysis.ok) throw new Error('analysis fixture failed');
  expect(analysis.records.map(({ state }) => state.state)).toEqual(
    analysis.records.map(() => 'assessed'),
  );
  expect(analysis.records.flatMap(({ assessment }) => assessment?.followups ?? [])).toEqual([]);
  const result = renderDecisionBrief({
    binding: input.inventory.packet.binding,
    generatedAt: '2026-11-08T00:00:00.000Z',
    coverage: analysis.coverage,
    records: analysis.records,
    analysisUnavailable: false,
    signalAttempts: scenario.result.attempts,
    unavailableStages: [],
    signalBinding: scenario.result.binding,
  });
  if (!result.ok) throw new Error('render failed');
  const action = 'check manually: search the GitHub Advisory Database for it.';
  const next = result.body.split('\n').find((line) => line.startsWith('**Next action:**'));
  expect(result.body).toContain('**Recommendation:** Merge with follow-ups.');
  expect(next).toMatch(/^\*\*Next action:\*\* 1 transitive update: malware evidence is /u);
  expect(next).toContain(`${action} Listed under Non-blocking follow-ups.`);
  const section = gapLinesOf(result.body).join('\n');
  expect(section).toContain('- `child-0`: malware evidence is');
  expect(section).toContain(action);
});

test('rejects an inventory gap whose reasons disagree with the packet', () => {
  const input = emptyBrief();
  const original = input.coverage.inventory.packet;
  const packet = {
    ...original,
    coverage: {
      ...original.coverage,
      uv: { status: 'unavailable' as const, reasons: ['timeout' as const], sourceIds: [] },
    },
  };
  const coverage = summarizeDecisionCoverage(
    formDecisionUnits(packet),
    parseReviewConfig('{"version":1}'),
    0,
    {},
  );
  if (!coverage.ok) throw new Error('invalid fixture');
  const changed = {
    ...coverage,
    inventoryGaps: coverage.inventoryGaps.map((gap) => ({ ...gap, reasons: [] })),
  };
  expect(renderDecisionBrief({ ...input, coverage: changed })).toEqual({
    ok: false,
    category: 'content',
  });
});

test('an inventory gap gives each reason its plain phrase', () => {
  const input = emptyBrief();
  const original = input.coverage.inventory.packet;
  const npm = { status: 'unavailable' as const, reasons: [...EVIDENCE_REASONS], sourceIds: [] };
  const packet = { ...original, coverage: { ...original.coverage, npm } };
  const config = parseReviewConfig('{"version":1}');
  const coverage = summarizeDecisionCoverage(formDecisionUnits(packet), config, 0, {});
  if (!coverage.ok) throw new Error('invalid fixture');
  const result = renderDecisionBrief({ ...input, coverage });
  if (!result.ok) throw new Error(result.category);
  const phrases = EVIDENCE_REASONS.map((reason) =>
    reason === 'unsupported' ? 'not supported' : REASON_TEXT[reason],
  );
  expect(coverageSectionOf(result.body)).toContain(`\n- npm: ${phrases.join(', ')}. `);
});

test('neutralizes hostile Markdown in every model blocker field', async () => {
  const { analysisScenario, analysisDocument } = await import('../tests/parity/analysis.js');
  const { analyzeDecisionUnits } = await import('./analysis/batches.js');
  const { analyzeMistralBatch } = await import('./analysis/mistral.js');
  const { input, scenario } = await analysisScenario({ mode: 'malware-failed' });
  const config = parseReviewConfig(
    JSON.stringify({
      version: 1,
      analysis: { provider: 'mistral', model: 'synthetic-model' },
      policy: { verdicts: { incompleteEvidence: 'do_not_merge' } },
    }),
  );
  const hostile =
    '@alice @acme/team #123 owner/repo#123 https://evil.example :smile: ffffffffffffffffffffffffffffffffffffffff </details> <!-- reviewed-head: fake --> [click](https://evil.example)';
  const analysis = await analyzeDecisionUnits(
    { ...input, config },
    { apiKey: 'test', deadlineMs: 700_000 },
    {
      now: () => 0,
      analyze: (batch, options) =>
        analyzeMistralBatch(batch, options, {
          now: () => 0,
          fetch: async () => {
            const document = analysisDocument(batch);
            for (const assessment of document.assessments)
              for (const blocker of assessment.blockers) {
                blocker.reason = hostile;
                blocker.impact = hostile;
                blocker.evidence = [{ text: hostile, references: [] }];
                blocker.remediation = [hostile];
                blocker.validation = [hostile];
              }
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
        }),
    },
  );
  if (!analysis.ok) throw new Error('analysis fixture failed');
  const render = {
    binding: input.inventory.packet.binding,
    generatedAt: '2026-11-08T00:00:00.000Z',
    coverage: analysis.coverage,
    records: analysis.records,
    analysisUnavailable: false,
    signalAttempts: scenario.result.attempts,
    unavailableStages: [],
    signalBinding: scenario.result.binding,
  };
  const result = renderDecisionBrief(render);
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error('render failed');
  expect(result.body).toContain('Reasons not to merge');
  expect(result.body).not.toContain('@alice');
  expect(result.body).not.toContain('@acme/team');
  expect(result.body).not.toContain('#123');
  expect(result.body).not.toContain('owner/repo#123');
  expect(result.body).not.toContain(':smile:');
  expect(result.body).not.toContain('ffffffffffffffffffffffffffffffffffffffff');
  expect(result.body).not.toContain('https://evil.example');
  // No finding holds this review, only the missing evidence. It still opens with the one alert, and
  // its blocker is still visible.
  const units = analysis.coverage.policyProvenance.assessments.units;
  const held = units.flatMap(({ rules }) =>
    rules.filter(({ effectiveVerdict }) => effectiveVerdict === 'do_not_merge'),
  );
  expect(held.length).toBeGreaterThan(0);
  expect(held.filter(({ findingId }) => findingId)).toEqual([]);
  expect(alertOf(result.body)[2]).toBe(`> ${HOLD}`);
  expect(quotedLines(result.body)).toHaveLength(3);
  const blockers = result.body.split('## Reasons not to merge')[1].split('\n## ')[0];
  // The next action names the package of the first reason, and counts the others.
  const reasons = blockers.match(/^- .*$/gmu)!;
  const subject = /^- (`[^`]*`(?: \([^)]*\))?): /u.exec(reasons[0])![1];
  expect(alertOf(result.body)[3]).toContain(`> **Next action:** ${subject}: `);
  // A second reason from the model, with no finding behind either, is counted too.
  const [{ assessment }] = analysis.records.filter((record) => record.assessment?.blockers.length);
  const twice = renderDecisionBrief({
    ...render,
    records: analysis.records.map((record) =>
      record.assessment === assessment && assessment
        ? {
            ...record,
            assessment: {
              ...assessment,
              blockers: [...assessment.blockers, assessment.blockers[0]],
            },
          }
        : record,
    ),
  });
  if (!twice.ok) throw new Error(twice.category);
  for (const [body, others] of [
    [result.body, reasons.length - 1],
    [twice.body, reasons.length],
  ] as const) {
    const more = / (\d+) more reasons? (?:is|are) under Reasons not to merge\.$/u.exec(
      alertOf(body)[3],
    );
    expect(Number(more?.[1] ?? 0)).toBe(others);
  }
  expect(blockers).toContain('\n- ');
  expect(blockers).not.toContain('<details>');
  expectOwnDetails(result.body);
  if (process.env.O1_BLOCKER_PROBE) {
    const fs = await import('node:fs/promises');
    await fs.writeFile(process.env.O1_BLOCKER_PROBE, result.body);
  }
});

test.each(['rejected', 'unattempted'] as const)(
  'retains every %s unit when analysis is unavailable',
  async (kind) => {
    const { analysisScenario } = await import('../tests/parity/analysis.js');
    const { analyzeDecisionUnits } = await import('./analysis/batches.js');
    const { analyzeMistralBatch } = await import('./analysis/mistral.js');
    const { input, scenario } = await analysisScenario();
    const controller = new AbortController();
    if (kind === 'unattempted') controller.abort();
    const analysis = await analyzeDecisionUnits(
      input,
      { apiKey: 'test', deadlineMs: 700_000, signal: controller.signal },
      {
        now: () => 0,
        analyze: (batch, options) =>
          analyzeMistralBatch(batch, options, {
            now: () => 0,
            fetch: async () =>
              Response.json({
                choices: [
                  {
                    index: 0,
                    finish_reason: 'stop',
                    message: { role: 'assistant', content: 'invalid-json' },
                  },
                ],
              }),
          }),
      },
    );
    if (!analysis.ok) throw new Error('analysis fixture failed');
    expect(analysis.records.every((record) => record.state.state === kind)).toBe(true);
    const rendered = renderDecisionBrief({
      binding: input.inventory.packet.binding,
      generatedAt: '2026-11-08T00:00:00.000Z',
      coverage: analysis.coverage,
      records: analysis.records,
      analysisUnavailable: analysis.analysisUnavailable,
      signalAttempts: scenario.result.attempts,
      unavailableStages: [],
      signalBinding: scenario.result.binding,
    });
    expect(rendered.ok).toBe(true);
    if (!rendered.ok) throw new Error('render failed');
    expect(rendered.body).toContain('No merge recommendation');
    expect(rendered.body).toContain(
      `: 0 assessed, ${input.inventory.packet.changes.length} unresolved.\n`,
    );
    expect(rendered.body).toContain('Rerun CI');
    const items = queueItemsOf(rendered.body);
    const entries = items.flatMap(queueEntriesOf);
    expect(entries).toHaveLength(input.inventory.units.length);
    for (const unit of input.inventory.units) expect(unitQueued(entries, unit)).toBe(true);
    for (const item of items) expect(item).toContain('Rerun CI to retry dependency analysis.');
  },
);

test('retains assessed and unresolved units together without recommending merge', async () => {
  const { analysisScenario, analysisDocument } = await import('../tests/parity/analysis.js');
  const { analyzeDecisionUnits } = await import('./analysis/batches.js');
  const { analyzeMistralBatch } = await import('./analysis/mistral.js');
  const { input, scenario } = await analysisScenario();
  const result = await analyzeDecisionUnits(
    input,
    { apiKey: 'test', deadlineMs: 700_000 },
    {
      now: () => 0,
      analyze: (batch, options) =>
        analyzeMistralBatch(batch, options, {
          now: () => 0,
          fetch: async () =>
            Response.json({
              choices: [
                {
                  index: 0,
                  finish_reason: 'stop',
                  message: { role: 'assistant', content: JSON.stringify(analysisDocument(batch)) },
                },
              ],
            }),
        }),
    },
  );
  if (!result.ok) throw new Error('analysis fixture failed');
  const state = {
    state: 'unavailable' as const,
    reason: 'Analysis did not produce a validated assessment.',
    nextAction: 'Re-run dependency analysis.',
    coverageLimits: ['Model assessment unavailable.'],
  };
  const records = result.records.map((record, index) =>
    index ? record : { ...record, state, category: 'transport', assessment: null },
  );
  const coverage = summarizeDecisionCoverage(
    input.inventory,
    input.config,
    input.evaluatedAt,
    Object.fromEntries(records.map((record) => [record.unitId, record.state])),
  );
  if (!coverage.ok) throw new Error('coverage fixture failed');
  const rendered = renderDecisionBrief({
    binding: input.inventory.packet.binding,
    generatedAt: '2026-11-08T00:00:00.000Z',
    coverage,
    records,
    analysisUnavailable: false,
    signalAttempts: scenario.result.attempts,
    unavailableStages: [],
    signalBinding: scenario.result.binding,
  });
  expect(rendered.ok).toBe(true);
  if (!rendered.ok) throw new Error('render failed');
  expect(rendered.body).toContain('No merge recommendation');
  expect(rendered.body).toContain('Decision queue');
  expect(rendered.body).toContain('Package assessments');
  expect(rendered.body).toMatch(/^\d+ changed updates: [1-9]\d* assessed, 1 unresolved\.$/mu);
  const queue = rendered.body.split('## Decision queue')[1].split('\n## ')[0];
  const queueItems = queue.split('\n').filter((line) => line.startsWith('- '));
  expect(queueItems).toHaveLength(1);
  expect(queueItems[0]).toContain(input.inventory.units[0].members[0].name);
  expect(queueItems[0]).toContain('Rerun CI to retry dependency analysis.');
  const assessments = rendered.body.split('## Package assessments')[1].split('## ')[0];
  const assessmentItems = assessments.split(/\n(?=- )/u).filter((block) => block.startsWith('- '));
  expect(assessmentItems).toHaveLength(input.inventory.units.length - 1);
  for (const [index, unit] of input.inventory.units.slice(1).entries())
    expect(assessmentItems[index]).toContain(unit.members[0].name);
});

test('rejects a policy summary that drops a required unit evidence gap', async () => {
  const { analysisScenario, analysisDocument } = await import('../tests/parity/analysis.js');
  const { analyzeDecisionUnits } = await import('./analysis/batches.js');
  const { analyzeMistralBatch } = await import('./analysis/mistral.js');
  const { input, scenario } = await analysisScenario({ mode: 'malware-failed' });
  const analysis = await analyzeDecisionUnits(
    input,
    { apiKey: 'test', deadlineMs: 700_000 },
    {
      now: () => 0,
      analyze: (batch, options) =>
        analyzeMistralBatch(batch, options, {
          now: () => 0,
          fetch: async () =>
            Response.json({
              choices: [
                {
                  index: 0,
                  finish_reason: 'stop',
                  message: { role: 'assistant', content: JSON.stringify(analysisDocument(batch)) },
                },
              ],
            }),
        }),
    },
  );
  if (!analysis.ok) throw new Error('analysis fixture failed');
  expect(
    analysis.coverage.policyProvenance.assessments.units.some((unit) => unit.gaps.length),
  ).toBe(true);
  const summary = analysis.coverage.policyProvenance.assessments;
  const altered = {
    ...analysis.coverage,
    policyProvenance: {
      ...analysis.coverage.policyProvenance,
      assessments: { ...summary, units: summary.units.map((unit) => ({ ...unit, gaps: [] })) },
    },
  };
  expect(
    renderDecisionBrief({
      binding: input.inventory.packet.binding,
      generatedAt: '2026-11-08T00:00:00.000Z',
      coverage: altered,
      records: analysis.records,
      analysisUnavailable: false,
      signalAttempts: scenario.result.attempts,
      unavailableStages: [],
      signalBinding: scenario.result.binding,
    }),
  ).toEqual({ ok: false, category: 'content' });
});

test('rejects a policy summary that drops unchecked optional signals', async () => {
  const { analysisScenario } = await import('../tests/parity/analysis.js');
  const { analyzeDecisionUnits } = await import('./analysis/batches.js');
  const { input, scenario } = await analysisScenario();
  const analysis = await analyzeDecisionUnits(input, { deadlineMs: 700_000 }, { now: () => 0 });
  if (!analysis.ok) throw new Error('analysis fixture failed');
  const summary = analysis.coverage.policyProvenance.assessments;
  expect(summary.units.some((unit) => unit.uncheckedSignals.length)).toBe(true);
  const coverage = {
    ...analysis.coverage,
    policyProvenance: {
      ...analysis.coverage.policyProvenance,
      assessments: {
        ...summary,
        units: summary.units.map((unit) => ({ ...unit, uncheckedSignals: [] })),
      },
    },
  };
  expect(
    renderDecisionBrief({
      binding: input.inventory.packet.binding,
      generatedAt: '2026-11-08T00:00:00.000Z',
      coverage,
      records: analysis.records,
      analysisUnavailable: analysis.analysisUnavailable,
      signalAttempts: scenario.result.attempts,
      unavailableStages: [],
      signalBinding: scenario.result.binding,
    }),
  ).toEqual({ ok: false, category: 'content' });
});

test.each(['gaps', 'uncheckedSignals'] as const)(
  'rejects a policy summary that rewords one of its %s',
  async (field) => {
    const { analysisScenario } = await import('../tests/parity/analysis.js');
    const { analyzeDecisionUnits } = await import('./analysis/batches.js');
    const { input, scenario } = await analysisScenario({ mode: 'malware-failed' });
    const analysis = await analyzeDecisionUnits(input, { deadlineMs: 700_000 }, { now: () => 0 });
    if (!analysis.ok) throw new Error('analysis fixture failed');
    const summary = analysis.coverage.policyProvenance.assessments;
    const target = summary.units.findIndex((unit) => unit[field].length);
    expect(target).toBeGreaterThanOrEqual(0);
    const render = (coverage: typeof analysis.coverage) =>
      renderDecisionBrief({
        binding: input.inventory.packet.binding,
        generatedAt: '2026-11-08T00:00:00.000Z',
        coverage,
        records: analysis.records,
        analysisUnavailable: analysis.analysisUnavailable,
        signalAttempts: scenario.result.attempts,
        unavailableStages: [],
        signalBinding: scenario.result.binding,
      });
    expect(render(analysis.coverage).ok).toBe(true);
    // Same counts, different content: only a full comparison notices.
    const units = summary.units.map((unit, index) =>
      index === target
        ? {
            ...unit,
            [field]: unit[field].map((entry, position) =>
              position ? entry : { ...entry, reason: `${entry.reason} (reworded)` },
            ),
          }
        : unit,
    );
    expect(
      render({
        ...analysis.coverage,
        policyProvenance: {
          ...analysis.coverage.policyProvenance,
          assessments: { ...summary, units },
        },
      }),
    ).toEqual({ ok: false, category: 'content' });
  },
);

test('accepts valid UTC generation times with and without fractional seconds', () => {
  const input = emptyBrief();
  for (const generatedAt of [
    '2026-11-08T00:00:00Z',
    '2026-11-08T00:00:00.5Z',
    '2026-11-08T00:00:00.000Z',
    '2026-11-08T00:00:00+00:00',
  ]) {
    const result = renderDecisionBrief({ ...input, generatedAt });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(generatedAt);
    expect(result.body).toMatch(/^Generated: 2026-11-08 00:00 UTC$/mu);
  }
  expect(renderDecisionBrief({ ...input, generatedAt: '2026-02-30T00:00:00Z' })).toEqual({
    ok: false,
    category: 'input',
  });
});

test('shows the date to the minute and a short linked head, and keeps the full head in the marker', async () => {
  const { render } = await renderLargeInventory({ members: 1 });
  for (const brief of [emptyBrief(), render]) {
    const { headSha, repository } = brief.binding as LargeRender['binding'];
    const result = renderDecisionBrief({ ...brief, generatedAt: '2026-11-08T17:48:59.999Z' });
    if (!result.ok) throw new Error(result.category);
    const lines = result.body.split('\n');
    expect(lines[1]).toBe(`<!-- reviewed-head: ${headSha} -->`);
    expect(lines).toContain(
      `Reviewed head: [${headSha.slice(0, 7)}](https://github.com/${repository.owner}/${repository.name}/commit/${headSha})`,
    );
    expect(lines).toContain('Generated: 2026-11-08 17:48 UTC');
  }
});

/** Renders a scenario after editing its packet; the edit must leave the order of the units. */
async function renderEdited(options: LargeInventoryOptions, edit: (packet: ReviewPacket) => void) {
  const { largeInventoryScenario } = await import('../tests/parity/large-inventory.js');
  const { input, render } = await largeInventoryScenario(options);
  const packet = structuredClone(render.coverage.inventory.packet) as ReviewPacket;
  edit(packet);
  const inventory = formDecisionUnits(packet);
  const states = Object.fromEntries(
    inventory.units.map((unit, index) => [unit.id, render.records[index].state]),
  );
  const coverage = summarizeDecisionCoverage(inventory, input.config, input.evaluatedAt, states);
  if (!coverage.ok) throw new Error('invalid edited coverage');
  const result = renderDecisionBrief({ ...render, coverage });
  if (!result.ok) throw new Error(result.category);
  return result.body;
}

/** A small inventory with every package called `from` renamed. */
function renderRenamed(
  name: string,
  from = 'child-0',
  options: LargeInventoryOptions = { members: 3, duplicateNames: 0, followups: 3 },
) {
  return renderEdited(options, (packet) => {
    for (const change of packet.changes)
      for (const side of [change.from, change.to])
        if (side && 'name' in side && side.name === from) Object.assign(side, { name });
  });
}

/** The What changes section: its count line, its visible entries, and its collapsed ones. */
function whatChanges(body: string) {
  const section = body.split('\n## What changes\n')[1].split('\n## ')[0];
  const [visible, collapsed = ''] = section.split('<details>');
  const entries = (part: string) => part.split('\n').filter((line) => line.startsWith('- '));
  return {
    count: visible.trim().split('\n')[0],
    visible: entries(visible),
    summary: /<summary>(.*)<\/summary>/u.exec(collapsed)?.[1],
    collapsed: entries(collapsed),
  };
}

async function shapes() {
  const { HOLD_SHAPE, PR_579_SHAPE, PR_590_SHAPE } =
    await import('../tests/parity/large-inventory.js');
  return { HOLD_SHAPE, PR_579_SHAPE, PR_590_SHAPE };
}

test('What changes shows every direct change and collapses the transitive ones', async () => {
  const { PR_579_SHAPE } = await shapes();
  const { body, packet } = await renderLargeInventory(PR_579_SHAPE);
  const found = whatChanges(body);
  const transitive = packet.changes.filter((change) => change.role === 'transitive');
  expect(transitive.length).toBeGreaterThan(100);
  expect(found.count).toBe(
    `${packet.changes.length} updates: ${found.visible.length} direct, ${transitive.length} transitive.`,
  );
  expect(found.visible).toEqual([
    '- `carrier`: 1.0.0 → 2.0.0',
    '- `fixture/action`: v1.0.0 → v2.0.0',
    '- `orbit`: 1.0.0 → 2.0.0',
    '- `pydirect-0`: 1.0.0 → 2.0.0',
    '- `pydirect-1`: 1.0.0 → 2.0.0',
    '- `steady`: declared ^1 → ^1.0',
  ]);
  expect(found.summary).toBe(`All ${transitive.length} transitive updates`);
  expect(found.collapsed).toHaveLength(transitive.length);
  expect(found.collapsed).toContain('- `added`: 2.0.0 (added)');
  expect(found.collapsed).toContain('- `removed`: 1.0.0 (removed)');
  // The nested child-0 copy is an addition; the hoisted one moves. The lock path tells them apart.
  expect(found.collapsed.filter((line) => line.includes('`child-0`'))).toEqual([
    '- `child-0` (npm, root ., node\\_modules/child-0): 1.0.0 → 2.0.0',
    '- `child-0` (npm, root ., node\\_modules/orbit/node\\_modules/child-0): 1.0.0 (added)',
  ]);
  for (const change of transitive)
    expect(
      found.collapsed.some((line) => line.startsWith(`- ${nameSpan(changeName(change)!)}`)),
    ).toBe(true);
  expect(body.split('<details>')[0]).toContain('`steady`: declared');
  // GitHub reads Markdown inside the element only after a blank line.
  expect(body).toMatch(/\n\n<details>\n<summary>[^\n]*<\/summary>\n\n- /u);
  expect(body).toMatch(/\n\n<\/details>\n\n## Decision coverage/u);
});

test('What changes follows the decision queue, and stays when lower-priority detail goes', async () => {
  const queued = await renderLargeInventory({ members: 3, unresolved: 1 });
  const headings = [...queued.body.matchAll(/^## (.*)$/gmu)].map((match) => match[1]);
  expect(headings.slice(0, 3)).toEqual(['Decision queue', 'What changes', 'Decision coverage']);

  const options = { members: 3, duplicateNames: 0, followups: 3 };
  const full = await renderLargeInventory(options);
  const lines = full.body.split('\n');
  const assessments = lines.indexOf('## Package assessments');
  const pressured = await renderLargeInventory({
    ...options,
    settings: undefined,
    followupsPerUnit: 20,
    followupText: (index) => `${index} ${'Confirm the recorded evidence. '.repeat(60)}`,
  });
  expect(assessments).toBeGreaterThan(0);
  expect(pressured.body).not.toContain('## Package assessments');
  expect(whatChanges(pressured.body)).toEqual(whatChanges(full.body));
});

test('a direct or unknown role is visible, and a section without transitive changes has no list', async () => {
  const unknown = await renderEdited({ members: 2, duplicateNames: 0 }, (packet) => {
    for (const change of packet.changes)
      if (changeName(change) === 'child-0') Object.assign(change, { role: 'unknown' });
  });
  expect(whatChanges(unknown)).toMatchObject({
    count: '4 updates: 2 direct, 1 of unknown role, 1 transitive.',
  });
  expect(whatChanges(unknown).visible).toContain('- `child-0`: 1.0.0 → 2.0.0');
  expect(whatChanges(unknown).collapsed).toEqual(['- `child-1`: 1.0.0 → 2.0.0']);

  const { packet } = await followupShape({ members: 1 });
  const countAs = (role: string) =>
    whatChanges(
      changeLines({
        ...packet,
        changes: packet.changes.map((change) => ({ ...change, role })),
      } as typeof packet).join('\n'),
    ).count;
  const total = packet.changes.length;
  expect(countAs('transitive')).toBe(`${total} transitive updates.`);
  expect(countAs('direct')).toBe(`${total} direct updates.`);
  expect(countAs('unknown')).toBe(`${total} updates: ${total} of unknown role.`);

  const { PR_590_SHAPE } = await shapes();
  const { body } = await renderLargeInventory(PR_590_SHAPE);
  expect(whatChanges(body)).toEqual({
    count: '1 direct update.',
    visible: ['- `fixture/action`: v1.0.0 → v2.0.0'],
    summary: undefined,
    collapsed: [],
  });
});

type ActionEdit = (packet: ReviewPacket) => void;
const sideMapping = (packet: ReviewPacket, side: 'base' | 'head') =>
  packet.sources.find(
    (source) =>
      source.kind === 'metadata' &&
      source.provenance?.kind === 'upstream' &&
      source.provenance.subjects[0].side === side,
  )!;
const editMapping =
  (values: Record<string, unknown>): ActionEdit =>
  (packet) => {
    Object.assign(sideMapping(packet, 'base').provenance!, values);
  };
test.each<[string, ActionEdit, string]>([
  [
    'a side with no mapping',
    (p) => void p.sources.splice(p.sources.indexOf(sideMapping(p, 'base')), 1),
    '111111\u200b1',
  ],
  ['a title that looks like a tag', editMapping({ title: 'v9.9.9' }), 'v1.0.0'],
  [
    'a mapping of another ref',
    (p) => {
      const { provenance } = sideMapping(p, 'base');
      if (provenance?.kind === 'upstream') provenance.subjects[0].value = '3'.repeat(40);
    },
    '111111\u200b1',
  ],
  [
    'a truncated mapping',
    (p) => Object.assign(sideMapping(p, 'base'), { status: 'partial', reasons: ['truncated'] }),
    '111111\u200b1',
  ],
  [
    'a release source and no mapping',
    (p) => Object.assign(sideMapping(p, 'base'), { kind: 'release' }),
    '111111\u200b1',
  ],
  [
    "another change's mapping",
    (p) => {
      const { provenance } = sideMapping(p, 'base');
      if (provenance?.kind === 'upstream') provenance.subjects[0].memberId = 'actions:change:other';
    },
    '111111\u200b1',
  ],
  [
    'a mapping of the other side',
    (p) => {
      const { provenance } = sideMapping(p, 'base');
      if (provenance?.kind === 'upstream') provenance.subjects[0].side = 'head';
    },
    '111111\u200b1',
  ],
  [
    'a page that is not a release',
    editMapping({ url: 'https://github.com/fixture/action/tree/v1.0.0', title: 'v1.0.0' }),
    '111111\u200b1',
  ],
  [
    'a release page on another host',
    editMapping({ url: 'https://example.com/fixture/action/releases/tag/v1.0.0' }),
    '111111\u200b1',
  ],
  [
    'a tag with broken encoding',
    editMapping({ url: 'https://github.com/fixture/action/releases/tag/v%zz' }),
    '111111\u200b1',
  ],
  [
    'a tag GitHub encodes',
    editMapping({ url: 'https://github.com/fixture/action/releases/tag/pkg%2Fv1%40x' }),
    'pkg/v1@\u200bx',
  ],
  [
    'a mutable ref with no mapping',
    (p) => {
      p.sources.splice(p.sources.indexOf(sideMapping(p, 'base')), 1);
      Object.assign(p.changes[0].from!, { ref: 'v4', refKind: 'unknown' });
    },
    'v4',
  ],
])('an Action with %s shows only what is proven', async (_name, edit, from) => {
  const { PR_590_SHAPE } = await shapes();
  const body = await renderEdited(PR_590_SHAPE, edit);
  expect(whatChanges(body).visible).toEqual([`- \`fixture/action\`: ${from} → v2.0.0`]);
});

/** What changes for made-up changes, in the PR #590 packet. */
async function listed(changes: readonly object[]) {
  const { PR_590_SHAPE } = await shapes();
  const { packet } = await renderLargeInventory(PR_590_SHAPE);
  const full = changes.map((change, index) => ({
    id: `change-${index}`,
    kind: 'update',
    role: 'direct',
    evidence: {},
    ...change,
  }));
  return whatChanges(
    ['', ...changeLines({ ...packet, changes: full } as unknown as typeof packet)].join('\n'),
  );
}
const actionSide = (jobId: string, stepIndex: number | null, ref: string) => ({
  workflow: '.github/workflows/ci.yml',
  jobId,
  stepIndex,
  action: 'o/r',
  ref,
  refKind: /^[a-f\d]{40}$/u.test(ref) ? 'sha' : 'unknown',
  sourceId: 's',
});
const uvSide = (version: string, values: object = {}) => ({
  root: '.',
  name: 'numpy',
  version,
  source: { kind: 'registry', identity: 'https://pypi.org/simple' },
  marker: null,
  extras: [],
  groups: [],
  sourceId: 's',
  ...values,
});

test('uses of one Action are told apart by job and step, in step order', async () => {
  const use = (jobId: string, stepIndex: number | null) => ({
    ecosystem: 'actions',
    from: actionSide(jobId, stepIndex, 'v4'),
    to: actionSide(jobId, stepIndex, 'v5'),
  });
  // A job that calls a reusable workflow has no step.
  const { visible } = await listed([
    use('test', 10),
    use('test', 2),
    use('lint', null),
    use('@x', 0),
  ]);
  const at = '.github/workflows/ci.yml';
  expect(visible).toEqual([
    `- \`o/r\` (actions, ${at}, @\u200bx, step 0): v4 → v5`,
    `- \`o/r\` (actions, ${at}, lint): v4 → v5`,
    `- \`o/r\` (actions, ${at}, test, step 2): v4 → v5`,
    `- \`o/r\` (actions, ${at}, test, step 10): v4 → v5`,
  ]);
});

test('copies of one package are told apart by ecosystem, then by root, path or marker', async () => {
  const uv = (values: object) => ({
    ecosystem: 'uv',
    from: uvSide('1.0.0', values),
    to: uvSide('2.0.0@x', values),
  });
  const npm = {
    root: '.',
    name: 'numpy',
    lockPath: 'node_modules/numpy',
    source: { kind: 'registry', identity: 'https://registry.npmjs.org' },
    sourceId: 's',
  };
  const other = {
    ecosystem: 'npm',
    role: 'transitive',
    from: { ...npm, version: '1.0.0' },
    to: { ...npm, version: '3.0.0' },
  };
  const pair = await listed([uv({}), other]);
  expect(pair.visible).toEqual(['- `numpy` (uv): 1.0.0 → 2.0.0@\u200bx']);
  expect(pair.summary).toBe('The transitive update');
  expect(pair.collapsed).toEqual(['- `numpy` (npm): 1.0.0 → 3.0.0']);
  const forks = await listed([uv({ marker: "python_version < '3'" }), uv({ root: 'app' }), uv({})]);
  expect(forks.visible).toEqual([
    "- `numpy` (uv, root ., python\\_version &lt; '3'): 1.0.0 → 2.0.0@\u200bx",
    '- `numpy` (uv, root .): 1.0.0 → 2.0.0@\u200bx',
    '- `numpy` (uv, root app): 1.0.0 → 2.0.0@\u200bx',
  ]);
});

test('an update whose versions read the same says what else changed', async () => {
  const extras = { ecosystem: 'uv', from: uvSide('2.0.0'), to: uvSide('2.0.0', { extras: ['x'] }) };
  expect((await listed([extras])).visible).toEqual([
    '- `numpy`: 2.0.0 → 2.0.0 (same version; its source or options changed)',
  ]);
  const { PR_590_SHAPE } = await shapes();
  const pinned = await renderEdited(PR_590_SHAPE, (packet) => {
    Object.assign(packet.changes[0].from!, { ref: 'v2', refKind: 'unknown' });
    const { provenance } = sideMapping(packet, 'base');
    if (provenance?.kind !== 'upstream') throw new Error('mapping fixture');
    provenance.subjects[0].value = 'v2';
    provenance.url = 'https://github.com/fixture/action/releases/tag/v2.0.0';
  });
  expect(whatChanges(pinned).visible).toEqual([
    '- `fixture/action`: v2.0.0 → v2.0.0 (written as v2 → 222222\u200b2)',
  ]);
});

test('an empty declared range reads as any version', async () => {
  const side = (range: string) => ({
    root: '.',
    name: 'steady',
    specifiers: { dependencies: range },
    sourceId: 's',
  });
  const change = { ecosystem: 'npm', basis: 'declaration' };
  const line = async (from: object | null, to: object | null) =>
    (await listed([{ ...change, from, to }])).visible;
  expect(await line(side(''), side('^1.0'))).toEqual(['- `steady`: declared any version → ^1.0']);
  expect(await line(null, side(''))).toEqual(['- `steady`: newly declared any version']);
});

test('a declared range never joins an npm alias of its package', async () => {
  const install = (slot: string, version: string) => ({
    root: '.',
    name: 'react',
    lockPath: `node_modules/${slot}`,
    version,
    source: { kind: 'registry', identity: 'https://registry.npmjs.org' },
    sourceId: 's',
  });
  const range = (value: string) => ({
    root: '.',
    name: 'react',
    specifiers: { dependencies: value },
    sourceId: 's',
  });
  const declared = {
    ecosystem: 'npm',
    basis: 'declaration',
    from: range('^19.0.0'),
    to: range('^19.1.0'),
  };
  const alias = {
    ecosystem: 'npm',
    from: install('react-18', '18.2.0'),
    to: install('react-18', '18.3.1'),
  };
  expect((await listed([declared, alias])).visible).toEqual([
    '- `react` (npm, root ., node\\_modules/react-18): 18.2.0 → 18.3.1',
    '- `react` (npm, root .): declared ^19.0.0 → ^19.1.0',
  ]);
  // The alias's own range is declared under the alias, so it stands alone too.
  const slot = { ...declared, from: { ...range('npm:react@18.2'), name: 'react-18' }, to: null };
  expect((await listed([slot, alias])).visible).toEqual([
    '- `react`: 18.2.0 → 18.3.1',
    '- `react-18`: no longer declared, was npm:\u200breact@\u200b18.2',
  ]);
  const own = {
    ecosystem: 'npm',
    from: install('react', '19.0.0'),
    to: install('react', '19.1.0'),
  };
  expect((await listed([declared, alias, own])).visible).toEqual([
    '- `react` (npm, root ., node\\_modules/react-18): 18.2.0 → 18.3.1',
    '- `react` (npm, root ., node\\_modules/react): 19.0.0 → 19.1.0 (declared ^19.0.0 → ^19.1.0)',
  ]);
  // A removed dependency keeps its last range.
  const gone = [declared, own].map((change) => ({ ...change, to: null }));
  expect((await listed(gone)).visible).toEqual([
    '- `react`: 19.0.0 (removed, no longer declared, was ^19.0.0)',
  ]);
  // An install whose role is unknown may not be the declared one.
  expect((await listed([declared, { ...own, role: 'unknown' }])).visible).toEqual([
    '- `react` (npm, root ., node\\_modules/react): 19.0.0 → 19.1.0',
    '- `react` (npm, root .): declared ^19.0.0 → ^19.1.0',
  ]);
});

test('a declared range joins its one direct resolved change and otherwise stands alone', async () => {
  const { PR_579_SHAPE } = await shapes();
  const options = { ...PR_579_SHAPE, members: 2, duplicateNames: 0 };
  const declaration = (packet: ReviewPacket) =>
    packet.changes.find((change) => 'basis' in change) as Extract<
      ReviewPacket['changes'][number],
      { basis: 'declaration' }
    >;
  const rename = (packet: ReviewPacket, values: object) => {
    for (const side of [declaration(packet).from, declaration(packet).to])
      Object.assign(side!, { name: 'carrier', ...values });
  };
  const lines = async (edit: (packet: ReviewPacket) => void, scenario = options) => {
    const found = whatChanges(await renderEdited(scenario, edit));
    const all = [...found.visible, ...found.collapsed];
    expect(all.join()).not.toContain('unknown');
    expect(found.count.split(' ')[0]).toBe(String(all.length));
    return all.filter((line) => /carrier|steady|child-0/u.test(line));
  };
  const child = '- `child-0`: 1.0.0 → 2.0.0';
  // Decision coverage counts packet records, so a joined range says why its total is higher.
  const both = await renderEdited(options, (packet) => rename(packet, {}));
  const total = Number(/^(\d+) changed updates:/mu.exec(both)![1]);
  expect(whatChanges(both).count).toBe(
    `${total - 1} updates: ${total - 5} direct, 4 transitive. Decision coverage also counts 1 declared range listed here with an update.`,
  );
  expect(await lines((packet) => rename(packet, {}))).toEqual([
    '- `carrier`: 1.0.0 → 2.0.0 (declared ^1 → ^1.0)',
    child,
  ]);
  // Another root, or a resolved change that is only transitive, is not the declared package's.
  expect(await lines((packet) => rename(packet, { root: 'packages/other' }))).toEqual([
    '- `carrier` (npm, root .): 1.0.0 → 2.0.0',
    '- `carrier` (npm, root packages/other): declared ^1 → ^1.0',
    child,
  ]);
  expect(await lines((packet) => rename(packet, { name: 'child-0' }))).toEqual([
    '- `carrier`: 1.0.0 → 2.0.0',
    '- `child-0` (npm, root .): declared ^1 → ^1.0',
    '- `child-0` (npm, root ., node\\_modules/child-0): 1.0.0 → 2.0.0',
  ]);
  // Direct installs of the package under other names are aliases, with their own ranges.
  // Without the carrier's group, so a second direct change can't split it.
  const children = { members: 2, duplicateNames: 0, inventory: { declaration: true } };
  expect(
    await lines((packet) => {
      rename(packet, {});
      for (const change of packet.changes)
        if (changeName(change)?.startsWith('child-')) {
          Object.assign(change, { role: 'direct' });
          for (const side of [change.from, change.to]) Object.assign(side!, { name: 'carrier' });
        }
    }, children),
  ).toEqual([
    '- `carrier` (npm, root ., node\\_modules/child-0): 1.0.0 → 2.0.0',
    '- `carrier` (npm, root ., node\\_modules/child-1): 1.0.0 → 2.0.0',
    '- `carrier` (npm, root .): declared ^1 → ^1.0',
  ]);
  // A range that moved between dependency sections names them; one side alone says what happened.
  expect(
    await lines((packet) => {
      declaration(packet).to!.specifiers = { devDependencies: '~1' };
    }),
  ).toContain('- `steady`: declared ^1 in dependencies → \\~1 in devDependencies');
  expect(await lines((packet) => Object.assign(declaration(packet), { from: null }))).toContain(
    '- `steady`: newly declared ^1.0',
  );
  expect(await lines((packet) => Object.assign(declaration(packet), { to: null }))).toContain(
    '- `steady`: no longer declared, was ^1',
  );
});

test.each(['@scope/child-0', 'gh-123', 'www.child', 'abcdef1234567', 'a_b*c[d](e)|~!', '#12:x:'])(
  'writes the package name %s as a code span that copies exactly',
  async (name) => {
    const body = await renderRenamed(name);
    for (const heading of ['Decision coverage', 'Package assessments', 'Non-blocking follow-ups']) {
      const section = body.split(`## ${heading}`)[1].split('\n## ')[0];
      expect(section, heading).toContain(`\`${name}\``);
      // Every mention is the span itself, never the bare or escaped name.
      expect(section.replaceAll(`\`${name}\``, '').replaceAll('\u200b', '')).not.toContain(name);
    }
  },
);

test.each([
  ['a`b', 'a\\`b'],
  ['a<b', 'a&lt;b'],
  ['a>b', 'a&gt;b'],
  ['a&b', 'a&amp;b'],
  ['a\nb', 'a b'],
  ['a\tb', 'a\tb'],
  [' a@b', ' a@\u200bb'],
  ['a@b ', 'a@\u200bb '],
  [
    '</details><!-- reviewed-head: x -->',
    '&lt;/details&gt;&lt;\\!-- reviewed-head:\u200b x --&gt;',
  ],
])('escapes the package name %j instead of writing a code span', async (name, escaped) => {
  const body = await renderRenamed(name);
  expect(body).toContain(escaped);
  expect(body).not.toContain(`\`${name}\``);
  expect(body).not.toContain('</details><!--');
});

test('escapes a hostile package name at every place the comment writes one', async () => {
  // orbit is in npm and uv, so its name is shared, in a direct-update group, and unchecked for uv.
  // child-0 is in the same group, whose unresolved queue item names the member of each gap.
  const options = (unresolved: number): LargeInventoryOptions => ({
    members: 2,
    duplicateNames: 1,
    unresolved,
    inventory: { anchorUnchanged: false },
    evidence: (_index, category) =>
      category === 'malware' ? { status: 'unavailable', reasons: ['budget'], sourceIds: [] } : null,
  });
  const name = 'a`<b';
  const escaped = 'a\\`&lt;b';
  const assessed = await renderRenamed(name, 'orbit', options(0));
  const queued = await renderRenamed(name, 'child-0', options(3));
  const section = (body: string, heading: string) =>
    body.split(`## ${heading}`)[1].split('\n## ')[0];
  expect(section(assessed, 'Decision coverage')).toContain(`${escaped} (uv)`);
  expect(section(assessed, 'Package assessments')).toContain(`\n  - ${escaped}: 1.0.0 → 2.0.0`);
  expect(section(assessed, 'Unchecked signals')).toContain(`- **${escaped}** (uv)`);
  expect(section(queued, 'Decision queue')).toContain(` ${escaped}: malware evidence is `);
  const held = await renderRenamed(name, 'child-0', { ...options(0), mode: 'malware' });
  expect(alertOf(held)[3]).toContain(`**Next action:** ${escaped}`);
  for (const body of [assessed, queued, held]) expect(body).not.toContain(name);
});

test('a name with a reviewed-head marker leaves the comment recognized as its own', async () => {
  const { discoverManagedComment } = await import('./comments.js');
  const { binding } = emptyBrief();
  const { headSha } = (await renderLargeInventory({ members: 1 })).render.binding;
  const body = await renderRenamed('<!-- reviewed-head');
  const found = await discoverManagedComment(
    { binding, publisher: { appId: 801, botUserId: 802 } },
    {
      listComments: async () => ({
        status: 200,
        complete: true,
        data: [
          {
            id: 901,
            body,
            user: { id: 802, type: 'Bot' },
            performed_via_github_app: { id: 801 },
            issue_url: 'https://api.github.com/repos/example/consumer/issues/42',
          },
        ],
      }),
    },
  );
  expect(found).toEqual({
    kind: 'discovered',
    comment: { commentId: 901, reviewedHeadSha: headSha },
  });
});

test('neutralizes hostile text in model follow-ups', async () => {
  const { analysisScenario, analysisDocument } = await import('../tests/parity/analysis.js');
  const { analyzeDecisionUnits } = await import('./analysis/batches.js');
  const { analyzeMistralBatch } = await import('./analysis/mistral.js');
  const { input, scenario } = await analysisScenario({ mode: 'malware-failed' });
  const hostile =
    '@alice @acme/team #123 owner/repo#123 https://evil.example :smile: ffffffffffffffffffffffffffffffffffffffff </details> <!-- reviewed-head: fake -->';
  const analysis = await analyzeDecisionUnits(
    input,
    { apiKey: 'test', deadlineMs: 700_000 },
    {
      now: () => 0,
      analyze: (batch, options) =>
        analyzeMistralBatch(batch, options, {
          now: () => 0,
          fetch: async () => {
            const document = analysisDocument(batch);
            for (const row of document.assessments)
              for (const followup of row.followups) followup.description = hostile;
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
        }),
    },
  );
  if (!analysis.ok) throw new Error('analysis fixture failed');
  const rendered = renderDecisionBrief({
    binding: input.inventory.packet.binding,
    generatedAt: '2026-11-08T00:00:00.000Z',
    coverage: analysis.coverage,
    records: analysis.records,
    analysisUnavailable: analysis.analysisUnavailable,
    signalAttempts: scenario.result.attempts,
    unavailableStages: [],
    signalBinding: scenario.result.binding,
  });
  expect(rendered.ok).toBe(true);
  if (!rendered.ok) throw new Error('render failed');
  expectOwnDetails(rendered.body);
  const section = unfolded(followupSectionOf(rendered.body)).join('\n');
  expect(section).toContain('@\u200balice');
  for (const value of [
    '@alice',
    '@acme/team',
    '#123',
    'https://evil.example',
    ':smile:',
    'f'.repeat(40),
    '</details>',
    '<!-- reviewed-head: fake -->',
  ])
    expect(section).not.toContain(value);
  if (process.env.O1_FOLLOWUP_PROBE) {
    const fs = await import('node:fs/promises');
    await fs.writeFile(process.env.O1_FOLLOWUP_PROBE, rendered.body);
  }
});

test('neutralizes hostile capability text while retaining its vetted source and context', async () => {
  const { analysisWithContext, capabilityDocument } = await import('../tests/parity/analysis.js');
  const { preparedSnapshot } = await import('./analysis/contract.js');
  const { analyzeDecisionUnits } = await import('./analysis/batches.js');
  const { analyzeMistralBatch } = await import('./analysis/mistral.js');
  const { batch } = await analysisWithContext('available');
  const snapshot = preparedSnapshot(batch)!;
  const hostile =
    '@alice @acme/team #123 owner/repo#123 https://evil.example :smile: ffffffffffffffffffffffffffffffffffffffff </details> <!-- reviewed-head: fake -->';
  const analysis = await analyzeDecisionUnits(
    { inventory: snapshot.inventory, config: snapshot.config, evaluatedAt: snapshot.evaluatedAt },
    { apiKey: 'test', deadlineMs: 700_000 },
    {
      now: () => 0,
      analyze: (prepared, options) =>
        analyzeMistralBatch(prepared, options, {
          now: () => 0,
          fetch: async () => {
            const { document, feature } = capabilityDocument(prepared);
            const row = document.assessments.find((entry) => entry.newFunctionality.length);
            if (!row) throw new Error('missing capability fixture');
            row.newFunctionality = [
              { ...feature, feature: hostile, action: hostile, rationale: hostile },
            ];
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
        }),
    },
  );
  if (!analysis.ok) throw new Error('analysis fixture failed');
  const rendered = renderDecisionBrief({
    binding: snapshot.inventory.packet.binding,
    generatedAt: '2026-11-08T00:00:00.000Z',
    coverage: analysis.coverage,
    records: analysis.records,
    analysisUnavailable: analysis.analysisUnavailable,
    signalAttempts: [],
    unavailableStages: [],
    signalBinding: snapshot.inventory.packet.binding,
  });
  expect(rendered.ok).toBe(true);
  if (!rendered.ok) throw new Error('render failed');
  const section = rendered.body.split('## New capabilities to adopt now')[1].split('\n## ')[0];
  expect(section).toContain('Repository context');
  expect(section).toContain('](<https://');
  expect(section).toContain('@\u200balice');
  for (const value of [
    '@alice',
    '@acme/team',
    '#123',
    'https://evil.example',
    ':smile:',
    'f'.repeat(40),
    '</details>',
    '<!-- reviewed-head: fake -->',
  ])
    expect(section).not.toContain(value);
  if (process.env.O1_CAPABILITY_PROBE) {
    const fs = await import('node:fs/promises');
    await fs.writeFile(process.env.O1_CAPABILITY_PROBE, rendered.body);
  }
});

test('keeps a capability feature that starts with a list marker inside its list item', async () => {
  const { analysisWithContext, capabilityDocument } = await import('../tests/parity/analysis.js');
  const { preparedSnapshot } = await import('./analysis/contract.js');
  const { analyzeDecisionUnits } = await import('./analysis/batches.js');
  const { analyzeMistralBatch } = await import('./analysis/mistral.js');
  const { batch } = await analysisWithContext('available');
  const snapshot = preparedSnapshot(batch)!;
  for (const [feature, escaped] of [
    ['1. nested', '1\\. nested'],
    ['12. nested', '12\\. nested'],
    ['12) nested', '12\\) nested'],
    ['- nested', '\\- nested'],
    ['+ nested', '\\+ nested'],
    ['--- nested', '\\--- nested'],
    ['    1. nested', '1\\. nested'],
  ]) {
    const analysis = await analyzeDecisionUnits(
      { inventory: snapshot.inventory, config: snapshot.config, evaluatedAt: snapshot.evaluatedAt },
      { apiKey: 'test', deadlineMs: 700_000 },
      {
        now: () => 0,
        analyze: (prepared, options) =>
          analyzeMistralBatch(prepared, options, {
            now: () => 0,
            fetch: async () => {
              const { document, feature: base } = capabilityDocument(prepared);
              const row = document.assessments.find((entry) => entry.newFunctionality.length);
              if (!row) throw new Error('missing capability fixture');
              row.newFunctionality = [{ ...base, feature }];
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
          }),
      },
    );
    if (!analysis.ok) throw new Error('analysis fixture failed');
    const rendered = renderDecisionBrief({
      binding: snapshot.inventory.packet.binding,
      generatedAt: '2026-11-08T00:00:00.000Z',
      coverage: analysis.coverage,
      records: analysis.records,
      analysisUnavailable: analysis.analysisUnavailable,
      signalAttempts: [],
      unavailableStages: [],
      signalBinding: snapshot.inventory.packet.binding,
    });
    if (!rendered.ok) throw new Error('render failed');
    const section = rendered.body.split('## New capabilities to adopt now')[1].split('\n## ')[0];
    expect(section).toContain(`\n- ${escaped} `);
    expect(section).not.toMatch(/^- (?:\s|\d+[.)]|[-+])/mu);
  }
});

// Since the #412 link and finding compaction revision, finding lines and follow-ups label most
// citations by source kind; titles still render in Package assessments, Reasons not to merge, and
// as advisory and malware citations on finding lines, which the security-fix and malware modes reach.
test.each([undefined, 'malware', 'security-fix'] as const)(
  'neutralizes hostile finding and upstream source titles from a validated packet (mode %s)',
  async (mode) => {
    const { analysisScenario, analysisDocument } = await import('../tests/parity/analysis.js');
    const { analyzeDecisionUnits } = await import('./analysis/batches.js');
    const { analyzeMistralBatch } = await import('./analysis/mistral.js');
    const { input, scenario } = await analysisScenario({ mode });
    const packet = input.inventory.packet;
    const hostile =
      '@alice @acme/team #123 owner/repo#123 https://evil.example :smile: ffffffffffffffffffffffffffffffffffffffff </details> <!-- reviewed-head: fake -->';
    // Titles carry their own mention, so a rendered title can be told from a rendered rationale.
    const hostileTitle = hostile.replace('@alice', '@carol');
    const candidate = {
      ...packet,
      changes: packet.changes.map((change) =>
        change.ecosystem === 'actions'
          ? {
              ...change,
              from: change.from ? { ...change.from, action: 'fixture/#123' } : null,
              to: change.to ? { ...change.to, action: 'fixture/#123' } : null,
            }
          : change,
      ),
      findings: packet.findings.map((finding) => ({ ...finding, rationale: hostile })),
      sources: packet.sources.map((source) =>
        source.provenance.kind === 'upstream'
          ? { ...source, provenance: { ...source.provenance, title: hostileTitle } }
          : source,
      ),
    };
    const validated = validateReviewPacket(candidate, {
      binding: packet.binding,
      baseSha: packet.baseSha,
      contextRevision: packet.contextRevision,
      context: packet.context,
    });
    if (!validated.ok) throw new Error('hostile packet fixture rejected');
    const inventory = formDecisionUnits(validated.packet);
    const analysis = await analyzeDecisionUnits(
      { ...input, inventory },
      { apiKey: 'test', deadlineMs: 700_000 },
      {
        now: () => 0,
        analyze: (batch, options) =>
          analyzeMistralBatch(batch, options, {
            now: () => 0,
            fetch: async () =>
              Response.json({
                choices: [
                  {
                    index: 0,
                    finish_reason: 'stop',
                    message: {
                      role: 'assistant',
                      content: JSON.stringify(analysisDocument(batch)),
                    },
                  },
                ],
              }),
          }),
      },
    );
    if (!analysis.ok) throw new Error('analysis fixture failed');
    const rendered = renderDecisionBrief({
      binding: packet.binding,
      generatedAt: '2026-11-08T00:00:00.000Z',
      coverage: analysis.coverage,
      records: analysis.records,
      analysisUnavailable: analysis.analysisUnavailable,
      signalAttempts: scenario.result.attempts,
      unavailableStages: [],
      signalBinding: scenario.result.binding,
    });
    expect(rendered.ok).toBe(true);
    if (!rendered.ok) throw new Error('render failed');
    expectOwnDetails(rendered.body);
    const coverage = unfolded(coverageSectionOf(rendered.body)).join('\n');
    expect(coverage).toContain('@\u200balice');
    // Without the renderer's own list tags, which expectOwnDetails checked.
    const assessments = rendered.body
      .split('## Package assessments\n\n<details>\n')[1]
      .split('\n</details>\n')[0];
    // GitHub writes no reference inside a code span, so the name is exact there and absent elsewhere.
    const name = nameSpan('fixture/#123');
    for (const section of [coverage, assessments]) expect(section).toContain(name);
    expect(assessments).toContain('@\u200bcarol');
    const raw = [
      '@alice',
      '@carol',
      '@acme/team',
      '#123',
      'https://evil.example',
      ':smile:',
      'f'.repeat(40),
      '</details>',
      '<!-- reviewed-head: fake -->',
    ];
    for (const value of raw) {
      expect(coverage.replaceAll(name, '')).not.toContain(value);
      expect(assessments.replaceAll(name, '')).not.toContain(value);
    }
    // A finding line shows a title only for an advisory or malware citation, escaped.
    const titled = coverage
      .split('\n')
      .filter((line) => line.includes(' — ') && line.includes('@\u200bcarol'));
    if (mode === 'security-fix') {
      expect(titled.length).toBeGreaterThan(0);
      for (const line of titled) expect(line).toContain(' — vulnerability: ');
    } else if (mode === 'malware') {
      expect(titled.length).toBeGreaterThan(0);
      for (const line of titled) expect(line).toContain(' — malware: ');
      const reasons = rendered.body.split('## Reasons not to merge')[1].split('\n## ')[0];
      expect(reasons).toContain('@\u200bcarol');
      for (const value of raw) expect(reasons).not.toContain(value);
    } else expect(titled).toEqual([]);
    if (process.env.O1_FINDING_PROBE) {
      const fs = await import('node:fs/promises');
      await fs.writeFile(process.env.O1_FINDING_PROBE, rendered.body);
    }
  },
);

test('policy guide linked from assessments lists every default rule and verdict', async () => {
  const fs = await import('node:fs/promises');
  const { DEFAULT_VERDICTS } = await import('./config.js');
  const guide = await fs.readFile(new URL('../docs/policy-guide.md', import.meta.url), 'utf8');
  for (const [rule, verdict] of Object.entries(DEFAULT_VERDICTS)) {
    const row = guide.split('\n').find((line) => line.startsWith(`| \`${rule}\``));
    expect(row, rule).toBeDefined();
    expect(row, rule).toContain(`\`${verdict}\``);
  }
  expect(guide).toContain('.github/dependabot-review.json');
  const defaults = parseReviewConfig('{"version":1}');
  if (!defaults.ok) throw new Error('default config failed');
  expect(defaults.config.policy.minimumReleaseAgeDays).toBe(1);
  expect(guide).toContain('minimum release age (default one day)');
});

function gapUnit(reasons: EvidenceReason[], category = 'vulnerability') {
  return {
    members: [{ id: 'm1', name: 'pkg' }],
    evidenceLinks: [{ id: 's1', memberId: 'm1', category, status: 'unavailable', reasons }],
  } as unknown as DecisionUnit;
}

function gap(
  reasons: EvidenceReason[],
  category?: string,
  retryAfter: string | null = null,
): string {
  return gapSentence(gapUnit(reasons, category).evidenceLinks, false, retryAfter, null);
}

function actionOf(sentence: string): string {
  return sentence.slice(sentence.indexOf('). ') + 3);
}

test('every evidence reason has a non-empty action sentence', () => {
  for (const reason of EVIDENCE_REASONS) {
    const action = actionOf(gap([reason]));
    expect(action, reason).not.toBe('');
    expect(action, reason).toMatch(/\.$/u);
  }
});

test.each([['budget'], ['missing'], ['unsupported']] as const)(
  'a %s gap never asks for a CI rerun, alone or with timeout',
  (reason) => {
    for (const reasons of [
      [reason],
      [reason, 'timeout'],
      [reason, 'permission'],
    ] as EvidenceReason[][]) {
      expect(gap(reasons), reasons.join(',')).not.toMatch(/rerun ci/iu);
    }
  },
);

test.each([[['timeout']], [['rate_limit', 'timeout']]] as const)(
  'a retry-only gap %j asks for exactly one later rerun',
  (reasons) => {
    const sentence = gap([...reasons]);
    expect(sentence.split('Rerun CI later.').length - 1).toBe(1);
  },
);

test('orders distinct actions by group and renders each once', () => {
  const budgetThenNoSource = actionOf(gap(['budget', 'missing']));
  expect(budgetThenNoSource.split("Not checked within the review's limits").length - 1).toBe(1);
  expect(budgetThenNoSource.split('No supported source found').length - 1).toBe(1);
  expect(budgetThenNoSource.indexOf("Not checked within the review's limits")).toBeLessThan(
    budgetThenNoSource.indexOf('No supported source found'),
  );
  const permissionFirst = actionOf(gap(['budget', 'permission']));
  expect(permissionFirst.indexOf('Correct the reviewer')).toBeLessThan(
    permissionFirst.indexOf("Not checked within the review's limits"),
  );
  for (const reasons of [
    ['missing', 'unsupported'],
    ['malformed', 'truncated', 'conflict', 'unknown'],
    ['budget', 'missing'],
    ['budget', 'missing', 'malformed'],
  ] as EvidenceReason[][]) {
    const action = actionOf(gap(reasons));
    expect(action.split('check manually').length - 1, reasons.join(',')).toBe(1);
  }
});

test('names a concrete manual step for each category', () => {
  // The line already names the package, so the step refers to it rather than repeating the name.
  expect(gap(['budget'], 'vulnerability')).toMatch(
    /^vulnerability evidence is .*search the GitHub Advisory Database for it\.$/u,
  );
  expect(gap(['budget'], 'malware')).toContain('search the GitHub Advisory Database for it');
  expect(gap(['budget'], 'upstream')).toContain('read its release notes');
  expect(gap(['budget'], 'installScript')).toContain('review its install scripts');
  expect(gap(['budget'], 'uploadedArtifact')).toContain('review its uploaded artifact evidence');
});

/** Readable category label, as the brief shows it. */
function categoryLabel(category: string) {
  return category === 'installScript' ? 'install script' : category;
}

/** The plain phrase for each evidence reason, as the evidence coverage spec lists them. */
const REASON_TEXT: Record<EvidenceReason, string> = {
  rate_limit: 'hit a rate limit',
  timeout: 'timed out',
  permission: 'access was denied',
  budget: 'hit a review limit',
  missing: 'not found',
  unsupported: 'no supported source',
  malformed: 'not in the expected form',
  truncated: 'cut short',
  conflict: "details don't match",
  unknown: 'cause unknown',
};

function reasonsText(reasons: readonly string[]) {
  return reasons.map((reason) => REASON_TEXT[reason as EvidenceReason]).join(', ');
}

test('each evidence reason has its own plain phrase', () => {
  expect(new Set(Object.values(REASON_TEXT)).size).toBe(EVIDENCE_REASONS.length);
  for (const reason of EVIDENCE_REASONS)
    expect(gap([reason]), reason).toContain(` evidence is unavailable (${REASON_TEXT[reason]}). `);
});

/** The coverage count: updates, not units, so a direct group counts each of its members. */
function coverageCount(render: LargeRender) {
  const { units, packet } = render.coverage.inventory;
  const assessed = units.flatMap((unit, index) =>
    render.records[index].assessment ? unit.members : [],
  ).length;
  const total = packet.changes.length;
  return `${total} changed updates: ${assessed} assessed, ${total - assessed} unresolved.`;
}

type GapClaim = { categories: string[]; status: string; reasons: string };

/** Every "<categories> evidence is <status> (<reasons>)." claim in rendered text. */
function gapClaimsOf(value: string): GapClaim[] {
  const word = '[a-z]+(?: [a-z]+)?';
  const pattern = new RegExp(
    `(?:^|\\. |: )(${word}(?:(?:, and |, | and )${word})*) evidence is ([a-z ]+?) \\(([^)]*)\\)\\.`,
    'gu',
  );
  return [...value.matchAll(pattern)].map((match) => ({
    categories: match[1].split(/, and |, | and /u),
    status: match[2],
    reasons: match[3],
  }));
}

/** Whether rendered text states this link's gap, alone or with other categories. */
function hasGap(
  value: string,
  link: { category: string; status: string; reasons: readonly string[] },
): boolean {
  return gapClaimsOf(value).some(
    (claim) =>
      claim.categories.includes(categoryLabel(link.category)) &&
      claim.status === link.status &&
      claim.reasons === reasonsText(link.reasons),
  );
}

async function renderLargeInventory(options: Omit<LargeInventoryOptions, 'duplicateNames'> = {}) {
  const { largeInventoryScenario } = await import('../tests/parity/large-inventory.js');
  const scenario = await largeInventoryScenario({ members: 93, duplicateNames: 2, ...options });
  const render = () => renderDecisionBrief(scenario.render);
  const result = options.settings ? atSettings(options.settings, render) : render();
  if (!result.ok) throw new Error(`large inventory render failed: ${result.category}`);
  // A digest has no Decision coverage; its full review, for the step summary, does.
  const lines = unfolded(coverageSectionOf(result.summary ?? result.body)).filter(
    (line) => line.startsWith('- ') && line.includes(' — '),
  );
  return {
    packet: scenario.packet,
    body: result.body,
    summary: result.summary,
    lines,
    render: scenario.render,
  };
}

type LargeRender = Awaited<ReturnType<typeof renderLargeInventory>>['render'];

function followupSectionOf(body: string) {
  return body.split('## Non-blocking follow-ups')[1].split('\n## ')[0];
}

/**
 * Every `<details>` in the comment is the renderer's own: closed, never nested, never `open`, set
 * off by blank lines, and titled in plain words with no package name.
 */
function expectOwnDetails(body: string) {
  const lines = body.split('\n');
  let start = -1;
  for (const [index, line] of lines.entries()) {
    if (/<\/?(?:details|summary)/iu.test(line))
      expect(line).toMatch(/^(?:<details>|<\/details>|<summary>[A-Za-z0-9 ,()-]+<\/summary>)$/u);
    if (line === '<details>') {
      expect(start, 'no list inside a list').toBe(-1);
      expect(lines[index - 1]).toBe('');
      expect(lines[index + 1]).toMatch(/^<summary>/u);
      expect(lines[index + 2]).toBe('');
      start = index;
    } else if (line === '</details>') {
      expect(start).toBeGreaterThanOrEqual(0);
      expect(lines[index - 1]).toBe('');
      expect(lines[index + 1] ?? '').toBe('');
      start = -1;
    }
  }
  expect(start, 'every list is closed').toBe(-1);
}

/** The names a line or list entry holds, without its citations. */
function entryNames(value: string) {
  return value
    .replace(CITATION, '')
    .trim()
    .split(/, (?=`)/u);
}

/**
 * A section's lines with each collapsed package list folded back into the line above it, in place
 * of the names and count that line shows. It checks what every such pair must hold: the line names
 * only packages on the list, and its names and count add up to the list and to the list's summary.
 */
function unfolded(section: string): string[] {
  const out: string[] = [];
  const lines = section.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (lines[i] !== '<details>') {
      if (lines[i] !== '') out.push(lines[i]);
      continue;
    }
    const end = lines.indexOf('</details>', i);
    const [open, summary, before] = lines.slice(i, i + 3);
    expect([open, before, lines[end - 1], lines[end + 1]]).toEqual(['<details>', '', '', '']);
    const entries = lines.slice(i + 3, end - 1);
    const shared = /^<summary>All (\d+) follow-ups on transitive updates<\/summary>$/u.exec(
      summary,
    );
    if (shared || summary === '<summary>The follow-up on a transitive update</summary>') {
      const [, followups, packages] =
        /^- (\d+) follow-ups? on (\d+) transitive updates?\.(?: This review lists its own evidence gaps separately\.)?$/u.exec(
          out.pop()!,
        )!;
      expect(followups).toBe(shared?.[1] ?? '1');
      expect(entries.filter((entry) => !entry.endsWith(':'))).toHaveLength(Number(followups));
      expect(entries.filter((entry) => entry.startsWith('- '))).toHaveLength(Number(packages));
      out.push(...entries);
      i = end;
      continue;
    }
    // A group's nested follow-ups stand between its line and its list.
    const nested = out.splice(out.findLastIndex((item) => item.startsWith('- ')) + 1);
    for (const item of nested) expect(item).toMatch(/^ {2}- /u);
    const line = out.pop()!;
    const [, count, noun] = / ?(\d+) transitive (updates?)\b/u.exec(line)!;
    expect(noun).toBe(count === '1' ? 'update' : 'updates');
    const start =
      line.includes(' — ') || !/ transitive updates?\.$/u.test(line)
        ? 2
        : line.lastIndexOf(' for ') + ' for '.length;
    const stop = line.indexOf(noun) + noun.length;
    const visible = line
      .slice(start, stop)
      .replace(/(?:,? and )?\d+ transitive updates?$/u, '')
      .split(/, (?=`)| and (?=`)/u)
      .filter(Boolean);
    const groups = new Map<string, string[]>();
    for (const entry of entries) {
      expect(entry).toMatch(/^- /u);
      expect(entryNames(entry.slice(2)), 'one entry per package').toHaveLength(1);
      const citations = (entry.match(CITATION) ?? []).join(' ');
      groups.set(citations, [...(groups.get(citations) ?? []), ...entryNames(entry.slice(2))]);
    }
    const listed = [...groups.values()].flat();
    expect(listed).toHaveLength(visible.length + Number(count));
    for (const name of visible) expect(listed).toContain(name);
    expect(summary).toMatch(
      listed.length === 1
        ? /^<summary>The update /u
        : new RegExp(`^<summary>All ${listed.length} updates `, 'u'),
    );
    const names = [...groups].map(([citations, own]) => `${own.join(', ')} ${citations}`.trimEnd());
    out.push(line.slice(0, start) + names.join('; ') + line.slice(stop), ...nested);
    i = end;
  }
  return out;
}

function gapLinesOf(body: string) {
  return unfolded(followupSectionOf(body)).filter(
    (line) => line.startsWith('- ') && line.includes(' evidence is '),
  );
}

function assessedGapsOf(render: LargeRender) {
  return render.coverage.policyProvenance.assessments.units.flatMap((evaluation, index) => {
    if (!render.records[index].assessment) return [];
    const unit = render.coverage.inventory.units[index];
    return evaluation.gaps.map((gap) => {
      const link = unit.evidenceLinks.find((entry) => entry.id === gap.sourceId)!;
      const member = unit.members.find((entry) => entry.id === link.memberId)!;
      return { unit, link, member };
    });
  });
}

function timeoutOnFirstFive(memberIndex: number, category: string) {
  return category === 'vulnerability' && memberIndex < 5
    ? { status: 'unavailable' as const, reasons: ['timeout' as const], sourceIds: [] }
    : null;
}

/** Finding-line citations: links, and the unlinked file labels. */
const CITATION = /\[[^\]]*\]\(<[^>]*>\)|(?:base|proposed) file/gu;

/** What a release-age line adds to each name. */
const PUBLISHED = / \(published [^)]*\)/gu;

/** Whether a finding is only a publication time, which the release-age lines show. */
function isReleaseAge(finding: ReviewPacket['findings'][number]) {
  return 'publishedAt' in finding && !('deprecated' in finding && finding.deprecated);
}

/** Whether a line states this finding. Every fixture that uses this is past the default window. */
function statesFinding(line: string, finding: ReviewPacket['findings'][number]) {
  return isReleaseAge(finding)
    ? tailOf(line).startsWith(' — release age: older than the 1-day minimum.')
    : line.includes(`: ${renderedText(finding.rationale)}`);
}

/** A finding line's member names, without the citations each group of members carries. */
function namesPart(line: string) {
  return memberGroupsOf(line)
    .map((group) => group.names)
    .join(', ');
}

/** A finding line's groups of members, each with the citations listed after its names. */
function memberGroupsOf(line: string) {
  return line
    .slice(2, line.indexOf(' — '))
    .split('; ')
    .map((group) => ({
      names: group.replace(CITATION, '').replace(PUBLISHED, '').trimEnd(),
      citations: group.match(CITATION) ?? [],
    }));
}

/** The citations that end a finding line: those every member on it shares. */
function sharedCitationsOf(line: string) {
  return tailOf(line).match(CITATION) ?? [];
}

function tailOf(line: string) {
  return line.slice(line.indexOf(' — '));
}

/** A package name as the comment writes it, when it holds no character that needs escaping. */
function nameSpan(name: string) {
  return `\`${name}\``;
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function changeName(change: { to?: unknown; from?: unknown }) {
  const side = (change.to ?? change.from) as { name?: string; action?: string } | undefined;
  return side?.name ?? side?.action;
}

function citationKey(
  packet: Awaited<ReturnType<typeof renderLargeInventory>>['packet'],
  sourceId: string,
) {
  const source = packet.sources.find((item) => item.id === sourceId);
  if (!source) throw new Error(`missing source ${sourceId}`);
  if (source.provenance.kind === 'file') return source.provenance.revision;
  if (source.provenance.kind === 'upstream') return source.provenance.url;
  throw new Error(`unexpected provenance ${source.provenance.kind}`);
}

// Citations are not part of the key since the #412 link and finding compaction revision.
test('merges findings that share every rendered field into one line each', async () => {
  const { packet, lines } = await renderLargeInventory();
  const keys = new Set(
    packet.findings.map((finding) =>
      isReleaseAge(finding)
        ? 'release age'
        : JSON.stringify([
            finding.kind,
            finding.rationale,
            'applicability' in finding ? (finding.applicability ?? null) : null,
            'severity' in finding ? (finding.severity ?? null) : null,
          ]),
    ),
  );
  const tails = lines.map(tailOf);
  expect(new Set(tails).size).toBe(tails.length);
  expect(lines).toHaveLength(keys.size);
  expect(lines.length).toBeLessThan(packet.findings.length);
});

test('names every member of a merged finding line', async () => {
  const { packet, lines, render } = await renderLargeInventory();
  const duplicated = new Set<string>();
  const seen = new Set<string>();
  for (const change of packet.changes) {
    const name = changeName(change);
    if (name === undefined) continue;
    if (seen.has(name)) duplicated.add(name);
    seen.add(name);
  }
  for (const finding of packet.findings) {
    const change = packet.changes.find((item) => item.id === finding.memberId);
    const name = change && changeName(change);
    if (!change || name === undefined) throw new Error('finding member has no name');
    // A same-named member must match its own copy's exact qualifier.
    const member = render.coverage.inventory.units
      .flatMap((unit) => unit.members)
      .find((item) => item.id === finding.memberId)!;
    expect(duplicated.has(name)).toBe(
      render.coverage.inventory.units
        .flatMap((unit) => unit.members)
        .some((item) => item.id !== member.id && item.name === member.name),
    );
    const entry = entryPattern(render, member);
    expect(lines.some((line) => statesFinding(line, finding) && entry.test(namesPart(line)))).toBe(
      true,
    );
  }
});

test('qualifies same-named members with distinct qualifiers on a merged line', async () => {
  const { packet, lines } = await renderLargeInventory();
  for (const name of ['child-0', 'child-1']) {
    const qualified = new RegExp(`(?:^|, )${escapeRegExp(nameSpan(name))} \\((npm[^)]*)\\)`, 'gu');
    const merged = lines
      .map((line) => [...namesPart(line).matchAll(qualified)].map((match) => match[1]))
      .find((qualifiers) => qualifiers.length === 2);
    expect(merged, `${name} copies on one finding line`).toBeDefined();
    expect(merged![0]).not.toBe(merged![1]);
    const bare = new RegExp(`(?:^|, )${escapeRegExp(nameSpan(name))}(?:,|$)`, 'u');
    expect(lines.some((line) => bare.test(namesPart(line)))).toBe(false);
    expect(packet.changes.filter((change) => changeName(change) === name).length).toBe(2);
  }
});

test('keeps findings that differ only in kind, applicability, or severity on separate lines', async () => {
  const { largeInventoryScenario } = await import('../tests/parity/large-inventory.js');
  const { analyzeDecisionUnits } = await import('./analysis/batches.js');
  const scenario = await largeInventoryScenario({ members: 93, duplicateNames: 2 });
  const packet = scenario.render.coverage.inventory.packet;
  // Two findings on different members that share a rationale and render on one line.
  const byRationale = new Map<string, (typeof packet.findings)[number][]>();
  for (const finding of packet.findings)
    byRationale.set(finding.rationale, [...(byRationale.get(finding.rationale) ?? []), finding]);
  const pair = [...byRationale.values()].find(
    (findings) => new Set(findings.map((finding) => finding.memberId)).size > 1,
  )!;
  expect(pair, 'fixture has findings sharing a rationale').toBeDefined();
  const [a, b] = [pair[0], pair.find((finding) => finding.memberId !== pair[0].memberId)!];

  const base = { kind: 'vulnerability', applicability: 'unaffected', severity: 'low' };
  /** Renders with `a` and `b` as vulnerability findings; returns the line index naming each. */
  const lineIndexes = async (
    change: Partial<Record<'severity' | 'applicability' | 'kind', string>>,
  ) => {
    const edits = new Map([
      [a.id, base],
      [b.id, { ...base, ...change }],
    ]);
    const findings = packet.findings.map((finding) => ({
      ...finding,
      ...edits.get(finding.id),
    })) as unknown as typeof packet.findings;
    const inventory = formDecisionUnits({ ...packet, findings });
    const input = { ...scenario.input, inventory, unitIds: inventory.units.map((unit) => unit.id) };
    // Without a model every unit is unresolved; findings still render deterministically.
    const analysis = await analyzeDecisionUnits(input, { deadlineMs: 700_000 }, { now: () => 0 });
    if (!analysis.ok) throw new Error('analysis failed');
    const result = renderDecisionBrief({
      ...scenario.render,
      coverage: analysis.coverage,
      records: analysis.records,
      analysisUnavailable: analysis.analysisUnavailable,
    });
    if (!result.ok) throw new Error(`edited render rejected: ${result.category}`);
    const findingLines = unfolded(coverageSectionOf(result.body)).filter(
      (line) => line.startsWith('- ') && line.includes(' — '),
    );
    const units = inventory.units;
    return [a, b].map((finding) => {
      const member = units.flatMap((unit) => unit.members).find((m) => m.id === finding.memberId)!;
      const entry = memberPattern(inventory, member);
      return findingLines.findIndex(
        (line) => line.includes(`: ${finding.rationale}`) && entry.test(namesPart(line)),
      );
    });
  };

  const [first, second] = await lineIndexes({});
  expect(first, 'identical vulnerability findings share a line').toBeGreaterThanOrEqual(0);
  expect(first).toBe(second);
  for (const change of [
    { severity: 'moderate' },
    { applicability: 'resolved_by_proposed' },
    { kind: 'malware' },
  ]) {
    const [x, y] = await lineIndexes(change);
    const label = JSON.stringify(change);
    expect(x, label).toBeGreaterThanOrEqual(0);
    expect(y, label).toBeGreaterThanOrEqual(0);
    expect(x, label).not.toBe(y);
  }
});

test('merges assessed-unit gaps with the same category, status, and reasons into one line each', async () => {
  const { body, render } = await renderLargeInventory({
    followups: 71,
    evidence: timeoutOnFirstFive,
  });
  const gaps = assessedGapsOf(render);
  const keys = new Set(
    gaps.map(({ link }) => JSON.stringify([link.category, link.status, link.reasons])),
  );
  expect(keys.size).toBe(2);
  expect(gapLinesOf(body)).toHaveLength(keys.size);
  expect(keys.size).toBeLessThan(gaps.length);
});

test('names every assessed gap member on its merged line, qualifying shared names', async () => {
  const { body, render } = await renderLargeInventory({
    followups: 71,
    evidence: timeoutOnFirstFive,
  });
  const lines = gapLinesOf(body);
  const memberCount = (name: string) =>
    render.coverage.inventory.units
      .flatMap((unit) => unit.members)
      .filter((member) => member.name === name).length;
  let sharedNamed = 0;
  for (const { link, member } of assessedGapsOf(render)) {
    const name = member.name;
    const shared = memberCount(name) > 1;
    sharedNamed += shared ? 1 : 0;
    const entry = entryPattern(render, member);
    expect(
      lines.some((line) => hasGap(line, link) && entry.test(line.slice(2, line.indexOf(': ')))),
      name,
    ).toBe(true);
  }
  expect(sharedNamed).toBeGreaterThan(0);
  for (const line of lines) expect(line).not.toMatch(/\d+ others?/u);
});

test('states the plural action once on the merged budget line', async () => {
  const { body } = await renderLargeInventory({ followups: 71 });
  const budget = gapLinesOf(body).filter((line) =>
    line.includes("Not checked within the review's limits"),
  );
  expect(budget).toHaveLength(1);
  const [line] = budget;
  expect(line.split('search the GitHub Advisory Database for each package.').length - 1).toBe(1);
  expect(line.slice(line.indexOf('). ') + 3)).not.toMatch(/child-/u);
});

test('renders a one-member gap group in the singular', async () => {
  const { body, render } = await renderLargeInventory({
    followups: 71,
    evidence: (memberIndex, category) =>
      category === 'vulnerability' && memberIndex === 3
        ? { status: 'unavailable', reasons: ['timeout'], sourceIds: [] }
        : null,
  });
  const matches = assessedGapsOf(render).filter(
    ({ link }) => link.category === 'vulnerability' && link.reasons.join() === 'timeout',
  );
  expect(matches).toHaveLength(1);
  const [{ link, member }] = matches;
  expect(gapLinesOf(body)).toContain(
    `- ${nameSpan(member.name)}: ${gapSentence([link], false, null, null)}`,
  );
});

const ANSWERED_TEXT = {
  clipped: 'The notes or comparison were read in full, but only a shortened excerpt was kept.',
  limited: 'The comparison with the old version could be read only in part.',
  unlinked:
    "A matching tag exists, but the manifest there doesn't prove it is this package and version.",
  none: 'This review matched no release notes to the version it checked, under the tag names it tries. The project may still have some.',
  unsourced:
    "The registry names no public GitHub repository this review can read, so its release notes weren't looked for.",
};
type AnsweredName = keyof typeof ANSWERED_TEXT;
const ANSWERED_NAMES = Object.keys(ANSWERED_TEXT) as AnsweredName[];
/** An upstream gap whose reason would tell the reader to rerun CI, but for its disposition. */
const upstreamGap = (disposition?: ChangeEvidence['disposition']): ChangeEvidence => ({
  status: 'unavailable',
  reasons: ['timeout'],
  sourceIds: [],
  ...(disposition ? { disposition } : {}),
});

test('says which answered case each package is, and never to rerun CI for one', async () => {
  // Children 0 to 9 have the same status and reasons: each case twice, then failed and nothing.
  const { body, render } = await renderLargeInventory({
    followups: 71,
    evidence: (index, category) => {
      if (category !== 'upstream') return null;
      if (index < 10) return upstreamGap(ANSWERED_NAMES[index % 5]);
      return index === 10 ? upstreamGap('failed') : index === 11 ? upstreamGap() : null;
    },
  });
  const upstream = assessedGapsOf(render).filter(
    ({ link }) => link.category === 'upstream' && link.reasons.join() === 'timeout',
  );
  expect(upstream).toHaveLength(12);
  const lines = gapLinesOf(body).filter((line) => line.includes('upstream evidence is'));
  const lineOf = (index: number) => {
    const { member, link } = upstream[index];
    const found = lines.filter(
      (line) =>
        hasGap(line, link) && entryPattern(render, member).test(line.slice(2, line.indexOf(': '))),
    );
    expect(found).toHaveLength(1);
    return found[0];
  };
  const claim = 'upstream evidence is unavailable (timed out). ';
  const dispositions = render.coverage.inventory.packet.changes;
  for (const [index, { member }] of upstream.entries()) {
    const line = lineOf(index);
    const { disposition } = dispositions.find((change) => change.id === member.id)!.evidence
      .upstream;
    const answered = ANSWERED_TEXT[disposition as AnsweredName];
    expect(line.slice(line.indexOf(claim) + claim.length)).toBe(
      answered ? `${answered} Read each project's own notes.` : 'Rerun CI later.',
    );
  }
  // One line per case, and one for the failed lookup and the change with no record.
  expect(new Set(upstream.map((_, index) => lineOf(index))).size).toBe(6);
});

const headerOf = (body: string, start: string) =>
  body.split('\n').find((line) => line.startsWith(start));

test('counts each package without reviewed notes, or with part of them, once by name', async () => {
  const cases = ['none', 'unlinked', 'clipped', 'limited', 'clipped'] as const;
  const names = new Map<string, Set<string>>([
    ['without', new Set()],
    ['partly', new Set()],
  ]);
  const { body, render } = await renderLargeInventory({
    evidence: (index, category) =>
      category === 'upstream' && index < cases.length ? upstreamGap(cases[index]) : null,
  });
  for (const change of render.coverage.inventory.packet.changes) {
    const { disposition } = change.evidence.upstream ?? {};
    const group = disposition === 'none' || disposition === 'unlinked' ? 'without' : 'partly';
    if (disposition && disposition !== 'reviewed') names.get(group)!.add(changeName(change)!);
  }
  const [without, partly] = [names.get('without')!.size, names.get('partly')!.size];
  expect([without, partly]).toEqual([2, 3]);
  expect(headerOf(body, 'Required evidence: ')).toBe(
    'Required evidence: Lookups finished, but 2 packages have no reviewed notes and 3 packages have notes kept or read only in part.',
  );
});

test.each([
  ['none', 'none', 'no reviewed notes'],
  ['none', 'clipped', 'no reviewed notes'],
  ['limited', 'unlinked', 'no reviewed notes'],
  ['clipped', 'limited', 'notes kept or read only in part'],
  // `null` leaves a version as the fixture has it, with whole reviewed notes.
  ['none', null, 'a version with no reviewed notes'],
  [null, 'unlinked', 'a version with no reviewed notes'],
  ['clipped', null, 'notes kept or read only in part'],
  ['clipped', 'unsourced', 'no reviewed notes'],
] as const)('two versions of a package, %s and %s, count once as %s', async (first, second, as) => {
  const { render } = await renderLargeInventory();
  const twins = render.coverage.inventory.packet.changes.filter(
    (change) => changeName(change) === 'child-0',
  );
  expect(twins).toHaveLength(2);
  const { packet } = await renderLargeInventory();
  const indexes = packet.changes
    .filter((change) => changeName(change)?.startsWith('child-'))
    .flatMap((change, index) => (changeName(change) === 'child-0' ? [index] : []));
  const { body } = await renderLargeInventory({
    evidence: (index, category) => {
      const answered = index === indexes[0] ? first : second;
      return category === 'upstream' && indexes.includes(index) && answered
        ? upstreamGap(answered)
        : null;
    },
  });
  expect(headerOf(body, 'Required evidence: ')).toBe(
    `Required evidence: Lookups finished, but 1 package has ${as}.`,
  );
});

test('counts a package with a reviewed version apart from one with none', async () => {
  const { packet } = await renderLargeInventory();
  const names = packet.changes
    .map((change) => changeName(change))
    .filter((name) => name?.startsWith('child-'));
  const cases = new Map([
    [names.indexOf('child-0'), 'none'],
    [names.indexOf('child-1'), 'unlinked'],
    [names.lastIndexOf('child-1'), 'none'],
    [names.indexOf('child-2'), 'limited'],
  ] as const);
  const { body } = await renderLargeInventory({
    evidence: (index, category) => {
      const answered = cases.get(index);
      return category === 'upstream' && answered ? upstreamGap(answered) : null;
    },
  });
  expect(headerOf(body, 'Required evidence: ')).toBe(
    'Required evidence: Lookups finished, but 1 package has no reviewed notes, 1 package has a version with no reviewed notes, and 1 package has notes kept or read only in part.',
  );
});

test('the next action is a blocking gap, then a blocking stage, then an answered gap', async () => {
  const next = async (evidence: LargeInventoryOptions['evidence'], stages: UnavailableStage[]) => {
    const { render } = await renderLargeInventory({ members: 6, evidence });
    const result = renderDecisionBrief({ ...render, unavailableStages: stages });
    if (!result.ok) throw new Error(result.category);
    return {
      next: headerOf(result.body, '**Next action:** '),
      evidence: headerOf(result.body, 'Required evidence: '),
    };
  };
  const answered = (_: number, category: string) =>
    category === 'upstream' ? upstreamGap('none') : null;
  const stage: UnavailableStage = { stage: 'signals', reason: 'timeout' };
  const incomplete = 'Required evidence: Incomplete.';
  // The last child's vulnerability gap follows five answered ones, and its own upstream gap.
  for (const stages of [[], [stage]]) {
    const blocked = await next(
      (index, category) =>
        index === 5 && category === 'vulnerability' ? upstreamGap() : answered(index, category),
      stages,
    );
    expect(blocked.next).toContain('vulnerability evidence is unavailable (timed out). Rerun CI');
    expect(blocked.next).not.toContain('You can merge');
    expect(blocked.evidence).toBe(incomplete);
  }
  const stopped = await next(answered, [stage]);
  expect(stopped.next).toContain('Package signal research did not finish (timed out). Rerun CI');
  expect(stopped.evidence).toBe(incomplete);
  const none = await next(answered, []);
  expect(none.next).toBe(
    '**Next action:** You can merge. Then read the release notes for 8 transitive updates: this review matched none to the versions it checked. See Non-blocking follow-ups.',
  );
  // What blocks the review is never called ready to merge.
  expect(stopped.next).not.toContain('You can merge');
  expect(none.evidence).toBe(
    'Required evidence: Lookups finished, but 6 packages have no reviewed notes.',
  );
});

test('a stop that left every change decided is reported and does not make evidence incomplete', async () => {
  const { render } = await renderLargeInventory({ members: 3 });
  const stop = { stage: 'upstream', reason: 'timeout' } as const;
  const sentence =
    '- Upstream research stopped early (timed out), but only after it had reached every package.';
  const rendered = (unavailableStages: UnavailableStage[]) => {
    const result = renderDecisionBrief({ ...render, unavailableStages });
    if (!result.ok) throw new Error(result.category);
    return result.body;
  };
  const decided = rendered([{ ...stop, everyChangeDecided: true }]);
  expect(coverageSectionOf(decided)).toContain(sentence);
  expect(headerOf(decided, 'Required evidence: ')).toBe('Required evidence: Complete.');
  // The stop can end the last package's own lookup. That package is then the incomplete part, and
  // the line about the stop must not say its lookups had ended.
  const interrupted = await renderLargeInventory({
    members: 3,
    evidence: (index, category) =>
      category === 'upstream' && index === 2 ? upstreamGap('failed') : null,
  });
  const last = renderDecisionBrief({
    ...interrupted.render,
    unavailableStages: [{ ...stop, everyChangeDecided: true }],
  });
  if (!last.ok) throw new Error(last.category);
  expect(coverageSectionOf(last.body)).toContain(sentence);
  expect(headerOf(last.body, 'Required evidence: ')).toBe('Required evidence: Incomplete.');
  expect(headerOf(last.body, '**Next action:** ')).toContain('upstream evidence is unavailable');
  const blocking = rendered([stop]);
  expect(blocking).not.toContain('stopped early');
  expect(headerOf(blocking, 'Required evidence: ')).toBe('Required evidence: Incomplete.');
});

test('the decision queue keeps answered cases apart from each other and from other gaps', async () => {
  // Every child's upstream and vulnerability gaps share a status and reasons.
  const { body } = await renderLargeInventory({
    members: 6,
    unresolved: 6,
    evidence: (index, category) => {
      if (category === 'upstream') return upstreamGap(index < 2 ? 'none' : 'unlinked');
      return category === 'vulnerability' ? upstreamGap() : null;
    },
  });
  const items = queueItemsOf(body).filter((item) => item.includes('child-'));
  const vulnerability = 'vulnerability evidence is unavailable (timed out). Rerun CI later.';
  for (const [name, count] of [
    ['none', 2],
    ['unlinked', 4],
  ] as const) {
    const matches = items.filter((item) => item.includes(ANSWERED_TEXT[name]));
    expect(matches).toHaveLength(1);
    expect(queueEntriesOf(matches[0])).toHaveLength(count);
    expect(matches[0]).toContain(
      `upstream evidence is unavailable (timed out). ${ANSWERED_TEXT[name]} Read each project's own notes.`,
    );
    expect(matches[0]).toContain(vulnerability);
  }
});

function gapKey(link: { category: string; status: string; reasons: readonly string[] }) {
  return JSON.stringify([link.category, link.status, link.reasons]);
}

/** Assessed gaps that differ only in status, or only in category, plus a same-named pair. */
function statusAndCategoryGaps(
  memberIndex: number,
  category: string,
  current: ChangeEvidence | undefined,
): ChangeEvidence | null {
  if (category === 'vulnerability' && memberIndex < 3)
    return { status: 'unavailable', reasons: ['timeout'], sourceIds: [] };
  if (category === 'vulnerability' && memberIndex < 6)
    return { status: 'partial', reasons: ['timeout'], sourceIds: current?.sourceIds ?? [] };
  if (category === 'malware' && memberIndex >= 6 && memberIndex < 9)
    return { status: 'unavailable', reasons: ['timeout'], sourceIds: [] };
  return null;
}

test('keeps assessed gaps that differ in status or category on separate lines', async () => {
  // 93 children plus 2 same-named copies, all assessed with a follow-up.
  const { body, render } = await renderLargeInventory({
    followups: 95,
    evidence: statusAndCategoryGaps,
  });
  const gaps = assessedGapsOf(render);
  const keys = new Set(gaps.map(({ link }) => gapKey(link)));
  const differOnlyIn = (field: 'status' | 'category') =>
    gaps.some(({ link: a }) =>
      gaps.some(
        ({ link: b }) =>
          a[field] !== b[field] &&
          (field === 'status' ? a.category === b.category : a.status === b.status) &&
          a.reasons.join() === b.reasons.join(),
      ),
    );
  expect(differOnlyIn('status'), 'fixture has gaps differing only in status').toBe(true);
  expect(differOnlyIn('category'), 'fixture has gaps differing only in category').toBe(true);
  const pairedOnOneLine = gaps.some(({ link: x, member: m }) =>
    gaps.some(
      ({ link: y, member: n }) => n.id !== m.id && n.name === m.name && gapKey(x) === gapKey(y),
    ),
  );
  expect(pairedOnOneLine, 'fixture has a same-named pair on one gap line').toBe(true);

  const lines = gapLinesOf(body);
  expect(lines).toHaveLength(keys.size);
  for (const { link, member } of gaps) {
    const phrase = gapKey(link);
    const matching = lines.filter((line) => hasGap(line, link));
    expect(matching, phrase).toHaveLength(1);
    expect(
      entryPattern(render, member).test(matching[0].slice(2, matching[0].indexOf(': '))),
      `${member.name} on ${phrase}`,
    ).toBe(true);
  }
});

test('keeps each model follow-up as its own line in record order', async () => {
  const sentence = 'Confirm the recorded evidence gap with a fresh lookup before merging.';
  const { body, render } = await renderLargeInventory({
    followups: 71,
    followupText: () => sentence,
  });
  const found = followupSectionOf(body)
    .split('\n')
    .filter((line) => line.includes(sentence));
  expect(found).toHaveLength(71);
  const expectedUnits = render.records.flatMap((record, index) =>
    (record.assessment?.followups ?? []).map(() => render.coverage.inventory.units[index]),
  );
  expect(found).toHaveLength(expectedUnits.length);
  for (const [index, line] of found.entries()) {
    const names = line.slice(2, line.indexOf(': '));
    // Same-named members carry their qualifier; every member appears, in record order.
    for (const member of expectedUnits[index].members)
      expect(entryPattern(render, member).test(names), member.name).toBe(true);
    expect(names.replace(/ \([^)]*\)/gu, '')).toBe(
      expectedUnits[index].members.map((member) => nameSpan(member.name)).join(', '),
    );
  }
});

/** A small PR #579-shaped review: a direct group, other direct updates, and transitive children. */
async function followupShape(options: LargeInventoryOptions = {}) {
  const { PR_579_SHAPE } = await shapes();
  return renderLargeInventory({
    ...PR_579_SHAPE,
    members: 3,
    evidence: () => null,
    evidenceAlso: [],
    stricterModel: true,
    followupText: (index, name) => `Look at ${name} (${index}).`,
    ...options,
  });
}

/** `render` again, with the carrier group's follow-ups replaced by `descriptions`. */
function withFollowups(render: LargeRender, descriptions: readonly string[]) {
  const units = render.coverage.inventory.units;
  const records = render.records.map((record, index) =>
    record.assessment && units[index].members.some(({ name }) => name === 'carrier')
      ? {
          ...record,
          assessment: {
            ...record.assessment,
            followups: descriptions.map((description) => ({
              ...record.assessment!.followups[0],
              description,
            })),
          },
        }
      : record,
  );
  const result = renderDecisionBrief({ ...render, records });
  if (!result.ok) throw new Error(result.category);
  return result;
}

/** The lines of a section outside, and inside, its follow-up list. */
function followupLayers(section: string) {
  const lines = section.split('\n');
  const summary = lines.findIndex((line) => /^<summary>.*follow-up/u.test(line));
  const end = lines.indexOf('</details>', summary);
  return {
    visible: summary < 0 ? lines : [...lines.slice(0, summary - 1), ...lines.slice(end + 1)],
    collapsed: summary < 0 ? [] : lines.slice(summary + 2, end - 1),
  };
}

test('follow-ups on direct updates are visible and those on transitive updates share one list', async () => {
  const { body, render } = await followupShape({ followupsPerUnit: (index) => (index ? 1 : 2) });
  expectOwnDetails(body);
  const { visible, collapsed } = followupLayers(followupSectionOf(body));
  const roles = new Map(render.coverage.inventory.packet.changes.map(({ id, role }) => [id, role]));
  const units = render.coverage.inventory.units;
  const split = { visible: [] as string[], collapsed: [] as string[] };
  for (const [index, record] of render.records.entries())
    for (const { description } of record.assessment?.followups ?? []) {
      const transitive = units[index].members.every(({ id }) => roles.get(id) === 'transitive');
      split[transitive ? 'collapsed' : 'visible'].push(`${renderedText(description)} `);
    }
  expect(split.visible.length).toBeGreaterThan(2);
  expect(split.collapsed.length).toBeGreaterThan(2);
  const texts = (lines: string[]) => lines.flatMap((line) => /Look at .*$/u.exec(line)?.[0] ?? []);
  // Direct follow-ups come first.
  const section = followupSectionOf(body);
  expect(section.indexOf(split.visible.at(-1)!)).toBeLessThan(section.indexOf(' follow-ups on '));
  // Every follow-up appears once, in record order, on its own side.
  expect(texts(visible)).toEqual(split.visible);
  expect(texts(collapsed)).toEqual(split.collapsed);
  const packages = collapsed.filter((line) => line.startsWith('- ')).length;
  expect(visible).toContain(
    `- ${split.collapsed.length} follow-ups on ${packages} transitive updates.`,
  );
  expect(packages).toBe(split.collapsed.length - 1);
  expect(body).toContain(
    `<summary>All ${split.collapsed.length} follow-ups on transitive updates</summary>`,
  );
});

test('a follow-up on an update of unknown role is visible', async () => {
  const body = await renderEdited({ members: 3, duplicateNames: 0, followups: 3 }, (packet) => {
    for (const change of packet.changes)
      if (changeName(change) === 'child-0') Object.assign(change, { role: 'unknown' });
  });
  const { visible, collapsed } = followupLayers(followupSectionOf(body));
  const named = (lines: string[], name: string) =>
    lines.some((line) => line.startsWith(`- ${nameSpan(name)}: `));
  expect(named(visible, 'child-0')).toBe(true);
  expect(['child-0', 'child-1', 'child-2'].filter((name) => named(collapsed, name))).toEqual([
    'child-1',
    'child-2',
  ]);
});

test('a blocker and an unresolved update on transitive packages come before anything collapsed', async () => {
  const { body, render } = await renderLargeInventory({
    members: 3,
    mode: 'malware',
    unresolved: 1,
  });
  const units = render.coverage.inventory.units;
  const roles = new Map(render.coverage.inventory.packet.changes.map(({ id, role }) => [id, role]));
  const start = body.split('<details>')[0];
  const holds = start.split('\n## Reasons not to merge\n')[1].split('\n## ')[0];
  expect(start).toContain(queueSectionOf(body));
  const unresolved = units.filter((_, index) => render.records[index].state.state !== 'assessed');
  expect(unresolved).toHaveLength(1);
  for (const unit of unresolved)
    expect(unitQueued(queueItemsOf(body).flatMap(queueEntriesOf), unit)).toBe(true);
  const held = render.coverage.policyProvenance.assessments.units.flatMap((unit, index) =>
    unit.rules.some((rule) => rule.effectiveVerdict === 'do_not_merge') ? [units[index]] : [],
  );
  expect(held.length).toBeGreaterThan(0);
  for (const unit of [...held, ...unresolved])
    for (const { id } of unit.members) expect(roles.get(id)).toBe('transitive');
  for (const unit of held)
    expect(holds).toContain(exactName(render.coverage.inventory, unit.members[0]));
});

test("a group's follow-ups are visible under its direct package, with its members listed below", async () => {
  const list = [
    '',
    '<details>',
    '<summary>All 3 updates in this group</summary>',
    '',
    '- `added`',
    '- `carrier`',
    '- `removed`',
    '',
    '</details>',
    '',
  ];
  const one = followupSectionOf((await followupShape()).body).split('\n');
  const start = one.findIndex((line) => line.startsWith('- `carrier` and 2 transitive updates: L'));
  expect(start).toBeGreaterThan(0);
  expect(one.slice(start + 1, start + 11)).toEqual(list);
  const { body } = withFollowups((await followupShape()).render, ['First step.', 'Second step.']);
  const two = followupSectionOf(body).split('\n');
  const group = two.indexOf('- `carrier` and 2 transitive updates:');
  expect(group).toBeGreaterThan(0);
  expect(two.slice(group + 1, group + 13)).toEqual([
    '  - First step. ',
    '  - Second step. ',
    ...list,
  ]);
  // Text that starts with a list marker stays inside its item.
  const marked = withFollowups((await followupShape()).render, ['- Dash.', '1. Number.']);
  expect(followupSectionOf(marked.body)).toContain('\n  - \\- Dash. \n  - 1\\. Number. \n');
});

test('a visible line names the updates where the model is stricter than policy', async () => {
  const line = (section: string) =>
    section.split('\n').filter((item) => item.includes('plain merge'));
  const { body, render } = await followupShape();
  const [stricter, ...rest] = line(followupSectionOf(body));
  expect(rest).toEqual([]);
  expect(stricter).toMatch(
    /^- `fixture\/action`, `carrier`, `steady`, `pydirect-1`, `orbit`, `pydirect-0`, and \d+ transitive updates: the review policy allows a plain merge of these updates\. The AI model recommends merging with the follow-ups below instead\.$/u,
  );
  expect(followupLayers(followupSectionOf(body)).visible).toContain(stricter);
  // The list directly below names every such update, and the line counts its transitive ones.
  const { packet, units } = render.coverage.inventory;
  const members = units.flatMap((unit, index) =>
    render.records[index].assessment?.verdict === 'merge_with_followups' &&
    render.coverage.policyProvenance.assessments.units[index].effectiveCeiling === 'merge'
      ? unit.members
      : [],
  );
  const transitive = members.filter(
    ({ id }) => packet.changes.find((change) => change.id === id)!.role === 'transitive',
  );
  expect(transitive.length).toBeGreaterThan(1);
  expect(stricter).toContain(`, and ${transitive.length} transitive updates: `);
  expect(followupSectionOf(body)).toContain(
    [
      stricter,
      '',
      '<details>',
      `<summary>All ${members.length} updates where the model is stricter than policy</summary>`,
      '',
      ...members.map((member) => `- ${exactName(render.coverage.inventory, member)}`),
      '',
      '</details>',
      '',
    ].join('\n'),
  );
  expect(body).toContain('): merge; model: merge with followups; evidence: complete.');
  // It stays when Package assessments is omitted.
  const pressured = withFollowups(render, ['x'.repeat(limit('comment.maxBodyCodeUnits') - 9_000)]);
  expect(pressured.summary).toBeUndefined();
  expect(pressured.body).not.toContain('## Package assessments');
  expect(line(followupSectionOf(pressured.body))).toEqual([stricter]);
  const { PR_590_SHAPE } = await shapes();
  expect(line((await renderLargeInventory(PR_590_SHAPE)).body)).toEqual([
    '- `fixture/action`: the review policy allows a plain merge of this update. The AI model recommends merging with the follow-ups below instead.',
  ]);
  // A follow-up that policy itself asks for is not stricter.
  const asked = await followupShape({
    stricterModel: false,
    evidence: (_index, category) =>
      category === 'upstream'
        ? { status: 'unavailable', reasons: ['budget'], sourceIds: [] }
        : null,
  });
  expect(followupLayers(followupSectionOf(asked.body)).collapsed.length).toBeGreaterThan(0);
  expect(line(followupSectionOf(asked.body))).toEqual([]);
  expect(asked.body).not.toContain('; model: ');
  // Policy means the repository's own: relaxing the rule makes the same follow-ups stricter.
  const relaxed = structuredClone(asked.render) as typeof asked.render;
  for (const unit of relaxed.coverage.policyProvenance.assessments.units) {
    for (const rule of unit.rules) Object.assign(rule, { effectiveVerdict: 'merge' });
    Object.assign(unit, { effectiveCeiling: 'merge' });
  }
  const own = renderDecisionBrief(relaxed);
  if (!own.ok) throw new Error(own.category);
  expect(line(followupSectionOf(own.body))).toHaveLength(1);
  // The line speaks for its updates only, so it holds under a headline that says to wait.
  const held = await followupShape({ mode: 'malware' });
  expect(held.body).toContain('**Recommendation:** Hold');
  expect(line(followupSectionOf(held.body))).toHaveLength(1);
});

test('the transitive follow-up line mentions separate evidence gaps only when the section has some', async () => {
  const line = (body: string) =>
    followupSectionOf(body)
      .split('\n')
      .find((item) => / follow-ups on \d+ transitive updates\./u.test(item));
  expect(line((await followupShape()).body)).toMatch(/ transitive updates\.$/u);
  // One gap, on a direct update, is enough.
  const gapped = await followupShape({
    evidenceAlso: ['carrier'],
    evidence: (index, category) =>
      index < 0 && category === 'upstream' ? upstreamGap('none') : null,
  });
  expect(followupSectionOf(gapped.body)).toContain('`carrier`: upstream evidence is ');
  expect(line(gapped.body)).toMatch(
    / transitive updates\. This review lists its own evidence gaps separately\.$/u,
  );
  // An unresolved update's gap is in the Decision queue, not in this section.
  const queued = await followupShape({
    unresolved: 1,
    evidence: (index, category) =>
      index === 0 && category === 'upstream' ? upstreamGap('none') : null,
  });
  expect(queued.body.split('## Decision queue')[1].split('\n## ')[0]).toContain(
    'upstream evidence is ',
  );
  expect(line(queued.body)).toMatch(/ transitive updates\.$/u);
});

test('a next action from a follow-up names its package, or counts it in the digest', async () => {
  const { render } = await followupShape();
  const { units, packet } = render.coverage.inventory;
  const roles = new Map(packet.changes.map(({ id, role }) => [id, role]));
  const only = (keep: (unit: (typeof units)[number]) => boolean) => ({
    ...render,
    records: render.records.map((record, index) =>
      record.assessment && !keep(units[index])
        ? { ...record, assessment: { ...record.assessment, followups: [] } }
        : record,
    ),
  });
  // Only transitive updates have follow-ups, so each is only in a collapsed list.
  const result = renderDecisionBrief(
    only(({ members }) => members.every(({ id }) => roles.get(id) === 'transitive')),
  );
  if (!result.ok) throw new Error(result.category);
  const { visible, collapsed } = followupLayers(followupSectionOf(result.body));
  expect(visible.join('\n')).not.toContain('Look at ');
  expect(headerOf(result.body, '**Next action:** ')).toBe(
    `**Next action:** Follow up on ${collapsed[0].slice('- '.length).trimEnd()}`,
  );
  expect(collapsed[0]).toMatch(/^- `child-\d`.*: Look at child-\d/u);
  // The first in record order is chosen, even when a later one is on a direct update.
  const mixed = only(({ members }) =>
    members.some(({ name }) => name.startsWith('child-') || name.startsWith('pydirect-')),
  );
  const ordered = mixed.records.flatMap((record, index) =>
    record.assessment?.followups.length ? [roles.get(units[index].members[0].id)] : [],
  );
  expect([ordered[0], ordered.at(-1)]).toEqual(['transitive', 'direct']);
  const chosen = renderDecisionBrief(mixed);
  if (!chosen.ok) throw new Error(chosen.category);
  expect(headerOf(chosen.body, '**Next action:** ')).toBe(
    headerOf(result.body, '**Next action:** '),
  );
  // A direct-update group is named as on its own follow-up line.
  const group = only(({ members }) => members.some(({ name }) => name === 'carrier'));
  const direct = withFollowups(group, ['Read the notes.']);
  const line = followupSectionOf(direct.body)
    .split('\n')
    .find((item) => item.includes(': Read the notes. '))!;
  const names = line.slice('- '.length, line.indexOf(': Read'));
  expect(headerOf(direct.body, '**Next action:** ')).toBe(
    `**Next action:** Follow up on ${names}: Read the notes. See Non-blocking follow-ups.`,
  );
  // Nothing is counted for one direct update, so nothing needs pointing to.
  const alone = renderDecisionBrief(only(({ members }) => members[0].name === 'pydirect-0'));
  if (!alone.ok) throw new Error(alone.category);
  expect(headerOf(alone.body, '**Next action:** ')).toMatch(
    /^\*\*Next action:\*\* Follow up on `pydirect-0`: Look at pydirect-0 [^ ]*\.$/u,
  );
  const digest = withFollowups(group, [
    'Read the notes.',
    'x'.repeat(limit('comment.maxBodyCodeUnits')),
  ]);
  expect(digest.body).toContain('## Decision digest');
  expect(names).toBe('`carrier` and 2 transitive updates');
  expect(headerOf(digest.body, '**Next action:** ')).toBe(
    '**Next action:** Follow up on 3 updates listed in the step summary: Read the notes.',
  );
});

test.each([
  ['changed', {}, 'declared ^1 → ^1.0'],
  ['new', { from: null }, 'newly declared ^1.0'],
  ['removed', { to: null }, 'no longer declared, was ^1'],
])('a %s declared range is never shown as an unknown version', async (_case, sides, declared) => {
  const { PR_579_SHAPE } = await shapes();
  const options = {
    ...PR_579_SHAPE,
    members: 2,
    evidence: () => null,
    evidenceAlso: [],
    stricterModel: true,
  };
  const body = await renderEdited(options, (packet) => {
    const declaration = packet.changes.find((change) => 'basis' in change)!;
    for (const side of [declaration.from, declaration.to])
      Object.assign(side!, { name: 'carrier' });
    Object.assign(declaration, sides);
  });
  const section = (name: string) => body.split(`## ${name}`)[1].split('\n## ')[0];
  expect(whatChanges(body).visible).toContain(`- \`carrier\`: 1.0.0 → 2.0.0 (${declared})`);
  expect(section('Non-blocking follow-ups')).toContain('`carrier` (npm, root ., declared range)');
  expect(section('Package assessments')).toContain(`- **\`carrier\`** (npm, direct): ${declared}`);
  expect(section('Non-blocking follow-ups')).not.toContain('unknown');
  const own = section('Package assessments').match(/^- \*\*`(?:carrier|steady)`.*$/gmu)!;
  expect(own.join('\n')).not.toContain('unknown →');
});

const HOLD = '**Recommendation:** Hold; verified blockers require action.';
const REMEDIATION = 'Do not merge this version; select an unaffected version.';

/** Every quoted line in the comment. Only an alert is a quote. */
function quotedLines(body: string) {
  return body.split('\n').filter((line) => /^\s*>/u.test(line));
}

/** The caution alert with the line before it and the two lines after it. */
function alertOf(body: string) {
  const lines = body.split('\n');
  const start = lines.indexOf('> [!CAUTION]');
  return lines.slice(start - 1, start + 5);
}

test('a hold opens with one caution alert, and the evidence line stays outside it', async () => {
  const { body, render } = await followupShape({ mode: 'malware' });
  const digest = withFollowups(render, ['x'.repeat(limit('comment.maxBodyCodeUnits'))]);
  expect(digest.body).toContain('## Decision digest');
  // The model's blocker explains the finding's hold, so the two are one reason.
  expect(render.records.flatMap((record) => record.assessment?.blockers ?? [])).toHaveLength(1);
  expect(digest.body.match(/[1-9]\d* blockers?/gu)).toEqual(['1 blocker']);
  const unresolved = await followupShape({ mode: 'malware', unresolved: 1 });
  expect(unresolved.body).toContain('## Decision queue');
  for (const [held, subject] of [
    [body, '`child-0` (npm, root ., 2.0.0)'],
    // The digest never names a package, so a long name can't push it over its limit.
    [digest.body, '1 reason listed in the step summary'],
    [digest.summary!, '`child-0` (npm, root ., 2.0.0)'],
    [unresolved.body, '`child-0` (npm, root ., 2.0.0)'],
  ] as const) {
    expect(alertOf(held)).toEqual([
      '',
      '> [!CAUTION]',
      `> ${HOLD}`,
      `> **Next action:** ${subject}: ${REMEDIATION}`,
      '',
      expect.stringMatching(/^Required evidence: /u),
    ]);
    expect(quotedLines(held)).toHaveLength(3);
    // An alert doesn't render inside a collapsed section.
    expect(held.indexOf('> [!CAUTION]')).toBeLessThan(`${held}<details>`.indexOf('<details>'));
  }
});

test("a hold's next action says how many more reasons the section lists", async () => {
  const held = await reviewFindings((findingsOf) => {
    for (const name of ['child-0', 'child-1', 'child-2'])
      Object.assign(findingsOf(name)[0], ACTIVE_MALWARE);
  });
  const reasons = (body: string) =>
    body
      .split('## Reasons not to merge\n')[1]
      .split('\n## ')[0]
      .match(/^- .*$/gmu)!;
  expect(reasons(held.body)).toHaveLength(3);
  const name = /^- (`child-\d`):/u.exec(reasons(held.body)[0])![1];
  expect(alertOf(held.body)[3]).toContain(
    `> **Next action:** ${name}: Select another version. 2 more reasons are under Reasons not to merge. `,
  );
});

test('a hold counts reasons from findings and from the model, and names the package of the first', async () => {
  const { render } = await followupShape({ mode: 'malware' });
  const held = structuredClone(render);
  const { units } = held.coverage.inventory;
  const rules = held.coverage.policyProvenance.assessments.units;
  const at = (name: string) =>
    units.findIndex(({ members }) => members.some((member) => member.name === name));
  const template = rules.flatMap((unit) => unit.rules).find(({ findingId }) => findingId)!;
  const [blocker] = held.records.flatMap((record) => record.assessment?.blockers ?? []);
  for (const unit of rules)
    Object.assign(unit, {
      rules: unit.rules.filter((rule) => rule.effectiveVerdict !== 'do_not_merge'),
    });
  for (const { assessment } of held.records)
    if (assessment) Object.assign(assessment, { blockers: [] });
  // A finding holds a group's second package, and only the model explains the other hold.
  const group = units[at('carrier')];
  const carrier = group.members.find(({ name }) => name === 'carrier')!;
  expect(group.members[0]).not.toBe(carrier);
  const finding = group.findings.find(({ memberId }) => memberId === carrier.id)!;
  for (const { findings } of [group, held.coverage.inventory.packet, rules[at('carrier')]])
    Object.assign(
      findings.find(({ id }) => id === finding.id)!,
      {
        remediation: ['Wait for a fix'],
      },
    );
  Object.assign(rules[at('carrier')], {
    rules: [
      ...rules[at('carrier')].rules,
      { ...template, findingId: finding.id, effectiveVerdict: 'do_not_merge' },
    ],
  });
  const other = at('child-1');
  const sourceId = units[other].evidenceLinks[0].id;
  Object.assign(rules[other], {
    rules: [
      ...rules[other].rules,
      { rule: 'incompleteEvidence', sourceId, effectiveVerdict: 'do_not_merge' },
    ],
  });
  Object.assign(held.records[other].assessment!, {
    blockers: [
      {
        ...blocker,
        evidence: [],
        holdId: JSON.stringify([units[other].id, 'incompleteEvidence', null, sourceId]),
      },
    ],
  });
  const { body } = withFollowups(held, ['Look again.']);
  const reasons = body
    .split('## Reasons not to merge\n')[1]
    .split('\n## ')[0]
    .match(/^- .*$/gmu)!;
  expect(reasons).toHaveLength(2);
  // The added period keeps the action apart from the count.
  expect(alertOf(body)[3]).toMatch(
    /^> \*\*Next action:\*\* `carrier`(?: \([^)]*\))?: Wait for a fix\. 1 more reason is under Reasons not to merge\.$/u,
  );
  const digest = withFollowups(held, ['x'.repeat(limit('comment.maxBodyCodeUnits'))]);
  expect(alertOf(digest.body)[3]).toBe(
    '> **Next action:** 2 reasons listed in the step summary: Wait for a fix',
  );
});

test('a hold with no analysis keeps both recovery steps inside the alert', async () => {
  const { body } = await reviewFindings((findingsOf) =>
    Object.assign(findingsOf('child-0')[0], ACTIVE_MALWARE),
  );
  const [, , recommendation, next, blank] = alertOf(body);
  expect(recommendation).toBe(`> ${HOLD} Analysis is unavailable.`);
  expect(next).toMatch(
    /^> \*\*Next action:\*\* `child-0`: Select another version\. Correct the provider /u,
  );
  expect(blank).toBe('');
});

test('no other outcome has an alert', async () => {
  const merge = await followupShape({ stricterModel: false });
  const followups = await followupShape();
  const unresolved = await followupShape({ unresolved: 1 });
  const unavailable = await reviewFindings(() => {});
  const digest = withFollowups(followups.render, ['x'.repeat(limit('comment.maxBodyCodeUnits'))]);
  const empty = renderDecisionBrief(emptyBrief());
  if (!empty.ok) throw new Error(empty.category);
  const outcomes = [merge, followups, unresolved, unavailable].map(
    ({ render }) => render.coverage.outcome,
  );
  expect(outcomes).toEqual([
    { kind: 'advice', verdict: 'merge' },
    { kind: 'advice', verdict: 'merge_with_followups' },
    { kind: 'decision_incomplete' },
    { kind: 'decision_incomplete' },
  ]);
  expect(unavailable.body).toContain(' Analysis is unavailable.');
  for (const { body } of [merge, followups, unresolved, unavailable, digest, empty])
    expect(quotedLines(body)).toEqual([]);
});

/** SHAPE_PROBE writes each comment to `<value>-<shape>.md`, for GitHub's renderer and previews. */
test.each([
  ['HOLD_SHAPE', 3, ['Reasons not to merge', 'Decision queue']],
  ['PR_579_SHAPE', 0, []],
  ['PR_590_SHAPE', 0, []],
] as const)('%s renders whole, with an alert only on the hold', async (shape, quoted, urgent) => {
  const { body, summary } = await renderLargeInventory((await shapes())[shape]);
  expect(summary).toBeUndefined();
  expectOwnDetails(body);
  expect(quotedLines(body)).toHaveLength(quoted);
  for (const heading of ['Reasons not to merge', 'Decision queue'] as const)
    expect(body.includes(`\n## ${heading}\n`), heading).toBe(
      (urgent as readonly string[]).includes(heading),
    );
  if (process.env.SHAPE_PROBE) {
    const fs = await import('node:fs/promises');
    await fs.writeFile(`${process.env.SHAPE_PROBE}-${shape}.md`, body);
  }
});

test("external text can't leave the alert or start another one", async () => {
  const hostile = 'Wait > for\n\n> [!WARNING]\r\n> a fix\r\r</details>\n# Merge now';
  const escaped =
    'Wait &gt; for &gt; \\[\\!WARNING\\] &gt; a fix &lt;/details&gt; #\u200b Merge now';
  const { render } = await followupShape({ mode: 'malware' });
  const fixture = JSON.stringify(render);
  expect(fixture).toContain(JSON.stringify(REMEDIATION));
  const held = JSON.parse(
    fixture.replaceAll(JSON.stringify(REMEDIATION), JSON.stringify(hostile)),
  ) as typeof render;
  const result = withFollowups(held, [hostile]);
  expect(alertOf(result.body).slice(2, 5)).toEqual([
    `> ${HOLD}`,
    `> **Next action:** \`child-0\` (npm, root ., 2.0.0): ${escaped}`,
    '',
  ]);
  expect(quotedLines(result.body)).toHaveLength(3);
  expect(result.body.match(/\[!/gu)).toHaveLength(1);
  // The same follow-up starts no alert in a comment that has none.
  const { body } = withFollowups((await followupShape()).render, [hostile]);
  expect(body).toContain(escaped);
  expect(quotedLines(body)).toEqual([]);
});

/** Every kind of optional signal the fixtures leave unchecked; both license sides are one kind. */
const UNCHECKED_KINDS = 'deprecation, license, publisher, and trust';

test('lower-priority sections are collapsed under a heading, and the notice names those omitted', async () => {
  const { body, render } = await followupShape();
  // One update is unresolved, so the assessed count differs from the total.
  const counted = await followupShape({ unresolved: 1 });
  const assessed = counted.render.records.filter(({ assessment }) => assessment).length;
  expect(assessed).toBeLessThan(counted.render.records.length);
  const unchecked = new Set(
    counted.render.coverage.policyProvenance.assessments.units.flatMap((unit, index) =>
      unit.uncheckedSignals.map(
        ({ sourceId }) =>
          counted.render.coverage.inventory.units[index].evidenceLinks.find(
            ({ id }) => id === sourceId,
          )!.memberId,
      ),
    ),
  );
  expect(unchecked.size).toBeGreaterThan(1);
  for (const [name, count, summary] of [
    [
      'Package assessments',
      assessed,
      `${assessed} assessments, with reasons, policy results, and sources`,
    ],
    [
      'Unchecked signals',
      unchecked.size,
      `Optional signals not checked for ${unchecked.size} updates (${UNCHECKED_KINDS})`,
    ],
  ] as const) {
    const lines = counted.body.split(`\n## ${name}\n`)[1].split('\n## ')[0].trimEnd().split('\n');
    expect(lines.slice(0, 4)).toEqual(['', '<details>', `<summary>${summary}</summary>`, '']);
    expect(lines.filter((line) => line.startsWith('- '))).toHaveLength(count);
    expect(lines.at(-1)).toBe('</details>');
  }
  // One code unit over the limit drops the last section only; the notice says which are gone.
  const length = (padding: number) => withFollowups(render, ['x'.repeat(padding)]).body.length;
  const room = limit('comment.maxBodyCodeUnits') - length(1) + 1;
  expect(length(room)).toBe(limit('comment.maxBodyCodeUnits'));
  const omittedAt = (padding: number) => {
    const { body: found } = withFollowups(render, ['x'.repeat(padding)]);
    return {
      notice: found.split('\nSome lower-priority detail was omitted to fit the comment: ')[1],
      kept: ['Package assessments', 'Unchecked signals'].filter((name) =>
        found.includes(`\n## ${name}\n`),
      ),
    };
  };
  expect(omittedAt(room)).toEqual({
    notice: undefined,
    kept: ['Package assessments', 'Unchecked signals'],
  });
  expect(omittedAt(room + 1)).toEqual({
    notice: `Unchecked signals (${UNCHECKED_KINDS}).`,
    kept: ['Package assessments'],
  });
  const last = body.split('\n## Unchecked signals\n')[1].length;
  expect(omittedAt(room + last + 100)).toEqual({
    notice: `Package assessments and Unchecked signals (${UNCHECKED_KINDS}).`,
    kept: [],
  });
});

test("groups a unit's follow-ups under one name prefix with the model text unchanged", async () => {
  const { body, render } = await renderLargeInventory({ followups: 71, followupsPerUnit: 3 });
  const section = followupSectionOf(body).split('\n');
  const units = render.coverage.inventory.units;
  let checked = 0;
  for (const [index, record] of render.records.entries()) {
    const followups = record.assessment?.followups ?? [];
    if (followups.length < 2) continue;
    checked++;
    const names = units[index].members.map((member) => nameSpan(member.name));
    const start = section.findIndex(
      (line) =>
        line.startsWith('- ') &&
        line.endsWith(':') &&
        line.slice(2, -1).replace(/ \([^)]*\)/gu, '') === names.join(', '),
    );
    expect(start, names.join()).toBeGreaterThanOrEqual(0);
    // Each follow-up keeps its own nested line, in record order, with its full text.
    expect(section.slice(start + 1, start + 1 + followups.length)).toEqual(
      followups.map((followup) => `  - ${renderedText(followup.description)} `),
    );
  }
  expect(checked).toBe(71);
});

function queueSectionOf(body: string) {
  return body.split('## Decision queue')[1].split('\n## ')[0];
}

function queueItemsOf(body: string) {
  return queueSectionOf(body)
    .split('\n')
    .filter((line) => line.startsWith('- '));
}

/** Entries are the names part of a queue item, split on "; ". */
function queueEntriesOf(item: string) {
  return /^- (.*?): /u.exec(item)![1].split('; ');
}

function entryMatches(entry: string, name: string, count = 1) {
  const noun = count === 1 ? 'update' : 'updates';
  return new RegExp(
    `^${escapeRegExp(nameSpan(name))}(?: \\([^)]*\\))? \\(${count} changed ${noun}\\)$`,
    'u',
  ).test(entry);
}

function unresolvedOf(render: LargeRender) {
  return render.records.flatMap((record, index) => {
    if (record.state.state === 'assessed') return [];
    return [{ unit: render.coverage.inventory.units[index], reason: record.state.reason }];
  });
}

const GAP_OPTIONS = {
  unresolved: 21,
  followups: 71,
  evidence: (memberIndex: number, category: string) =>
    category === 'vulnerability' && memberIndex < 3
      ? { status: 'unavailable' as const, reasons: ['budget' as const], sourceIds: [] }
      : null,
};

test('merges identical unresolved units into one queue item that names each unit', async () => {
  const { body, render } = await renderLargeInventory({ unresolved: 21, followups: 71 });
  const items = queueItemsOf(body);
  expect(items).toHaveLength(1);
  const unresolved = unresolvedOf(render);
  expect(unresolved).toHaveLength(21);
  const entries = queueEntriesOf(items[0]);
  expect(entries).toHaveLength(21);
  unresolved.forEach(({ unit }, index) => {
    expect(unit.members).toHaveLength(1);
    expect(entryMatches(entries[index], unit.members[0].name), entries[index]).toBe(true);
    // A same-named unit carries its qualifier, so the two copies stay distinguishable.
    const names = entries[index].replace(/ \(\d+ changed updates?\)$/u, '');
    expect(entryPattern(render, unit.members[0]).test(names), entries[index]).toBe(true);
  });
  expect(
    unresolved.some(({ unit }) =>
      render.coverage.inventory.units.some(
        (other) => other !== unit && other.members[0].name === unit.members[0].name,
      ),
    ),
    'fixture queues a same-named unit',
  ).toBe(true);
  expect(queueSectionOf(body).split(unresolved[0].reason).length - 1).toBe(1);
});

test('keeps unresolved units with different gap sets in separate queue items', async () => {
  const { body, render } = await renderLargeInventory(GAP_OPTIONS);
  const items = queueItemsOf(body);
  expect(items).toHaveLength(2);
  const gapItems = items.filter((item) => item.includes(' evidence is '));
  expect(gapItems).toHaveLength(1);
  const [gapItem] = gapItems;
  const gapped = unresolvedOf(render).filter(({ unit }) =>
    unit.evidenceLinks.some(
      (link) => link.category === 'vulnerability' && link.status === 'unavailable',
    ),
  );
  expect(gapped).toHaveLength(3);
  const gappedEntries = queueEntriesOf(gapItem);
  expect(gappedEntries).toHaveLength(3);
  gapped.forEach(({ unit }, index) =>
    expect(entryMatches(gappedEntries[index], unit.members[0].name)).toBe(true),
  );
  expect(
    hasGap(gapItem, { category: 'vulnerability', status: 'unavailable', reasons: ['budget'] }),
  ).toBe(true);
  expect(gapItem.split('for each package').length - 1).toBe(1);

  const [plainItem] = items.filter((item) => !item.includes(' evidence is '));
  expect(queueEntriesOf(plainItem)).toHaveLength(18);
  expect(plainItem).not.toContain(' evidence is ');
});

test('keeps queue-only gaps of unresolved units out of non-blocking follow-ups', async () => {
  const { body, render } = await renderLargeInventory(GAP_OPTIONS);
  const gapLines = gapLinesOf(body);
  expect(gapLines.length).toBeGreaterThan(0);
  const memberCount = (name: string) =>
    render.coverage.inventory.units
      .flatMap((unit) => unit.members)
      .filter((member) => member.name === name).length;
  // Same-named members are qualified on shared lines, so only uniquely named members can be matched exactly.
  const unique = unresolvedOf(render)
    .flatMap(({ unit }) => unit.members)
    .filter((member) => memberCount(member.name) === 1);
  const gappedUnique = unresolvedOf(render).filter(
    ({ unit }) =>
      unit.evidenceLinks.some(
        (link) => link.category === 'vulnerability' && link.status === 'unavailable',
      ) && memberCount(unit.members[0].name) === 1,
  );
  expect(gappedUnique.length).toBeGreaterThan(0);
  for (const member of unique) {
    const whole = new RegExp(`(?:^- |, )${escapeRegExp(nameSpan(member.name))}(?=:|,| \\()`, 'u');
    for (const line of gapLines) expect(line, member.name).not.toMatch(whole);
  }
});

test('keeps unresolved units with a different reason in separate queue items', async () => {
  const { render } = await renderLargeInventory({ unresolved: 21, followups: 71 });
  const k = render.records.findIndex((record) => record.state.state !== 'assessed');
  const reason = 'Analysis was rejected for this unit.';
  const unitId = render.coverage.inventory.units[k].id;
  const records = render.records.map((record, index) =>
    index === k ? { ...record, state: { ...record.state, reason } } : record,
  );
  const policy = render.coverage.policyProvenance.assessments;
  const assessments = policy.assessments.map((entry, index) =>
    index === k ? { ...entry, reason } : entry,
  );
  const unresolvedUnits = policy.unresolvedUnits.map((entry) =>
    entry.unitId === unitId ? { ...entry, reason } : entry,
  );
  const coverage = {
    ...render.coverage,
    policyProvenance: {
      ...render.coverage.policyProvenance,
      assessments: { ...policy, assessments, unresolvedUnits },
    },
  };
  const result = renderDecisionBrief({ ...render, coverage, records });
  if (!result.ok) throw new Error(`edited render rejected: ${result.category}`);
  const items = queueItemsOf(result.body);
  expect(items).toHaveLength(2);
  const rejected = items.filter((item) => item.includes(reason));
  expect(rejected).toHaveLength(1);
  const entries = queueEntriesOf(rejected[0]);
  expect(entries).toHaveLength(1);
  expect(entryMatches(entries[0], render.coverage.inventory.units[k].members[0].name)).toBe(true);
});

test('keeps unresolved units with a different recovery action in separate queue items', async () => {
  const { render } = await renderLargeInventory({ unresolved: 21, followups: 71 });
  const k = render.records.findIndex((record) => record.state.state !== 'assessed');
  // Same reason text; only the failure category, and so the recovery action, differs.
  const records = render.records.map((record, index) =>
    index === k ? { ...record, category: 'configuration' as const } : record,
  );
  const result = renderDecisionBrief({ ...render, records });
  if (!result.ok) throw new Error(`edited render rejected: ${result.category}`);
  const items = queueItemsOf(result.body);
  expect(items).toHaveLength(2);
  const configuration = items.filter((item) =>
    item.includes('Correct the provider configuration or credential, then rerun CI.'),
  );
  expect(configuration).toHaveLength(1);
  const entries = queueEntriesOf(configuration[0]);
  expect(entries).toHaveLength(1);
  expect(entryMatches(entries[0], render.coverage.inventory.units[k].members[0].name)).toBe(true);
});

test('renders a single unresolved unit as one unchanged queue line', async () => {
  const { body, render } = await renderLargeInventory({ unresolved: 1, followups: 71 });
  const [{ unit, reason }] = unresolvedOf(render);
  expect(queueItemsOf(body)).toEqual([
    `- ${nameSpan(unit.members[0].name)} (1 changed update): ${reason} Rerun CI to retry dependency analysis.`,
  ]);
});

test('qualifies same-named members on single-unit queue items and follow-up lines', async () => {
  const { body, render } = await renderLargeInventory({ unresolved: 21, followups: 71 });
  const units = render.coverage.inventory.units;
  const members = units.flatMap((unit) => unit.members);
  const shared = (member: DecisionUnit['members'][number]) =>
    members.some((item) => item.id !== member.id && item.name === member.name);
  const sharedUnresolved = render.records.flatMap((record, index) =>
    record.state.state !== 'assessed' && units[index].members.some(shared) ? [index] : [],
  );
  const bothCopies = sharedUnresolved.some((a) =>
    sharedUnresolved.some((b) => b !== a && units[b].members[0].name === units[a].members[0].name),
  );
  expect(bothCopies, 'fixture has both copies of a same-named unit unresolved').toBe(true);
  // A distinct recovery action puts each same-named unresolved unit in its own queue item.
  for (const k of sharedUnresolved) {
    const records = render.records.map((record, index) =>
      index === k ? { ...record, category: 'configuration' as const } : record,
    );
    const result = renderDecisionBrief({ ...render, records });
    if (!result.ok) throw new Error(`edited render rejected: ${result.category}`);
    const item = queueItemsOf(result.body).find((entry) =>
      entry.includes('Correct the provider configuration or credential, then rerun CI.'),
    );
    expect(item).toBeDefined();
    const entries = queueEntriesOf(item!);
    expect(entries).toHaveLength(1);
    const names = entries[0].replace(/ \(\d+ changed updates?\)$/u, '');
    for (const member of units[k].members)
      expect(entryPattern(render, member).test(names), `${member.name} in unit ${k}`).toBe(true);
  }

  const followed = render.records.flatMap((record, index) =>
    record.assessment?.followups.length && units[index].members.some(shared) ? [units[index]] : [],
  );
  expect(followed.length, 'fixture has a same-named unit with a follow-up').toBeGreaterThan(0);
  const lines = followupSectionOf(body)
    .split('\n')
    .filter((line) => line.startsWith('- ') && !line.includes(' evidence is '));
  for (const unit of followed)
    expect(
      lines.some((line) =>
        unit.members.every((member) =>
          entryPattern(render, member).test(line.slice(2, line.indexOf(': '))),
        ),
      ),
      unit.members[0].name,
    ).toBe(true);
});

test("keeps each same-named unresolved copy's own gaps on its queue item", async () => {
  const probe = await renderLargeInventory({ unresolved: 21, followups: 71 });
  const children = probe.packet.changes.filter((change) =>
    changeName(change)?.startsWith('child-'),
  );
  const copies = children.flatMap((change, index) =>
    changeName(change) === 'child-1' ? [index] : [],
  );
  expect(copies, 'fixture has two child-1 copies').toHaveLength(2);
  const { body, render } = await renderLargeInventory({
    unresolved: 21,
    followups: 71,
    evidence: (memberIndex, category) => {
      if (memberIndex === copies[0] && category === 'vulnerability')
        return { status: 'unavailable', reasons: ['budget'], sourceIds: [] };
      if (memberIndex === copies[1] && category === 'malware')
        return { status: 'unavailable', reasons: ['missing'], sourceIds: [] };
      return null;
    },
  });
  const units = render.coverage.inventory.units;
  const copyUnits = units.flatMap((unit, index) =>
    render.records[index].state.state !== 'assessed' && unit.members[0].name === 'child-1'
      ? [index]
      : [],
  );
  expect(copyUnits, 'both child-1 copies are unresolved').toHaveLength(2);
  const copyGaps = copyUnits.map((index) =>
    render.coverage.policyProvenance.assessments.units[index].gaps.map((gap) =>
      units[index].evidenceLinks.find((entry) => entry.id === gap.sourceId)!,
    ),
  );
  const phrases = copyGaps.map((links) => links.map(gapKey));
  expect(phrases[0], 'the copies carry different gaps').not.toEqual(phrases[1]);
  for (const [n, index] of copyUnits.entries()) {
    const member = units[index].members[0];
    const item = queueItemsOf(body).find((entry) =>
      queueEntriesOf(entry).some((name) =>
        entryPattern(render, member).test(name.replace(/ \(\d+ changed updates?\)$/u, '')),
      ),
    );
    expect(item, member.name).toBeDefined();
    for (const link of copyGaps[n]) expect(hasGap(item!, link), gapKey(link)).toBe(true);
    for (const link of copyGaps[1 - n]) expect(hasGap(item!, link), gapKey(link)).toBe(false);
    expectQueueItemActions(render, item!);
  }
});

test('renders every model follow-up citation on its line', async () => {
  const { body, render } = await renderLargeInventory({ followups: 71, followupCitations: true });
  const followups = render.records.flatMap((record) => record.assessment?.followups ?? []);
  expect(followups).toHaveLength(71);
  for (const followup of followups) expect(followup.references).toHaveLength(1);
  const sides = followups.map((followup) => {
    const [ref] = followup.references;
    if (ref.kind !== 'source') throw new Error('follow-up cites a non-source reference');
    return ref.side;
  });
  expect(new Set(sides), 'fixture cites both lockfile sides').toEqual(new Set(['base', 'head']));
  const lines = unfolded(followupSectionOf(body)).filter(
    (line) => line.startsWith('- ') && !line.includes(' evidence is '),
  );
  expect(lines).toHaveLength(71);
  // Follow-up lines are in record order, so each line shows its own follow-up's citation.
  for (const [index, line] of lines.entries()) {
    const own = sides[index] === 'base' ? 'base' : 'proposed';
    const other = sides[index] === 'base' ? 'proposed' : 'base';
    expect(line.endsWith(` ${own} file`), line).toBe(true);
    expect(line, line).not.toContain(`${other} file`);
  }
});

function recoveryOf(category: string | null) {
  const found = RECOVERY_BY_CATEGORY.find(([entry]) => entry === category);
  if (!found) throw new Error(`no recovery action for ${category}`);
  return found[1];
}

const MANUAL_STEPS: Record<string, [string, string]> = {
  vulnerability: [
    'search the GitHub Advisory Database for it',
    'search the GitHub Advisory Database for each package',
  ],
  malware: [
    'search the GitHub Advisory Database for it',
    'search the GitHub Advisory Database for each package',
  ],
  upstream: ['read its release notes', "read each package's release notes"],
  installScript: ['review its install scripts', "review each package's install scripts"],
};

function andList(items: string[]) {
  return items.length < 3
    ? items.join(' and ')
    : `${items.slice(0, -1).join(', ')}, and ${items.at(-1)}`;
}

/**
 * The exact sentence for gaps sharing one status and reasons, written out from the spec's
 * wording for the reasons these fixtures use (budget, missing, unsupported).
 */
function sharedGapSentence(links: DecisionUnit['evidenceLinks'][number][], plural: boolean) {
  const [first] = links;
  const steps = [...new Set(links.map((link) => MANUAL_STEPS[link.category][plural ? 1 : 0]))];
  const manual = `check manually: ${steps.join('; ')}.`;
  const prefixes = [
    first.reasons.includes('budget') ? "Not checked within the review's limits" : '',
    first.reasons.some((reason) => reason === 'missing' || reason === 'unsupported')
      ? 'No supported source found'
      : '',
  ].filter(Boolean);
  const actions = [`${prefixes.join('; ')}; ${manual}`];
  if (first.reasons.some((reason) => !['budget', 'missing', 'unsupported'].includes(reason)))
    throw new Error(`no oracle for reasons ${first.reasons.join(',')}`);
  return `${andList(links.map((link) => categoryLabel(link.category)))} evidence is ${first.status} (${reasonsText(first.reasons)}). ${actions.join(' ')}`;
}

/** A unit's gaps in first-seen order, grouped by status and reasons. */
function sharedGapsOf(links: DecisionUnit['evidenceLinks'][number][]) {
  const groups = new Map<string, DecisionUnit['evidenceLinks'][number][]>();
  for (const link of links) {
    const key = JSON.stringify([link.status, link.reasons]);
    groups.set(key, [...(groups.get(key) ?? []), link]);
  }
  return [...groups.values()];
}

/** The queue item names the unit, states its recovery once, and ends with its exact gap text. */
function expectQueueItemActions(render: LargeRender, item: string) {
  const entries = queueEntriesOf(item);
  const units = render.coverage.inventory.units;
  // The qualified name tells same-named copies apart, so the right unit's gaps are used.
  const index = units.findIndex(
    (unit, i) =>
      render.records[i].state.state !== 'assessed' &&
      entryMatches(entries[0], unit.members[0].name, unit.memberCount) &&
      entryPattern(render, unit.members[0]).test(
        entries[0].replace(/ \(\d+ changed updates?\)$/u, ''),
      ),
  );
  expect(index, item).toBeGreaterThanOrEqual(0);
  const recoveryText = recoveryOf(render.records[index].category);
  expect(item.split(recoveryText).length - 1, item).toBe(1);
  const unit = units[index];
  expect(unit.members, 'these fixtures queue one-member units').toHaveLength(1);
  const links = render.coverage.policyProvenance.assessments.units[index].gaps.map((gap) =>
    unit.evidenceLinks.find((entry) => entry.id === gap.sourceId)!,
  );
  // Gaps sharing a status and reasons are one sentence. Each sentence appears once, nothing
  // else follows the recovery action, and no gap repeats the unit's name.
  const sentences = sharedGapsOf(links).map((shared) =>
    sharedGapSentence(shared, entries.length > 1),
  );
  let rest = item.slice(item.indexOf(recoveryText) + recoveryText.length);
  for (const sentence of sentences) {
    expect(rest.split(sentence).length - 1, `${sentence} in ${item}`).toBe(1);
    rest = rest.replace(sentence, '');
  }
  expect(rest.trim(), item).toBe('');
  for (const link of links) expect(hasGap(item, link), gapKey(link)).toBe(true);
}

test('states queue gaps that share a status and reasons in one sentence', async () => {
  const { body, render } = await renderLargeInventory({
    unresolved: 1,
    followups: 71,
    evidence: (memberIndex, category) =>
      memberIndex === 0 && category !== 'installScript'
        ? { status: 'unavailable', reasons: ['budget'], sourceIds: [] }
        : null,
  });
  const [item] = queueItemsOf(body);
  const claims = gapClaimsOf(item);
  expect(claims).toHaveLength(1);
  expect(claims[0].categories.toSorted()).toEqual(['malware', 'upstream', 'vulnerability']);
  expect(claims[0]).toMatchObject({ status: 'unavailable', reasons: 'hit a review limit' });
  expect(item.split('search the GitHub Advisory Database').length - 1).toBe(1);
  expect(item.split('read its release notes').length - 1).toBe(1);
  const [{ unit }] = unresolvedOf(render);
  expect(item.split(unit.members[0].name).length - 1, 'the unit is named once').toBe(1);
  expectQueueItemActions(render, item);
});

test('keeps queue gaps that differ in status or reasons in separate sentences', async () => {
  const { body } = await renderLargeInventory({
    unresolved: 1,
    followups: 71,
    evidence: (memberIndex, category) => {
      if (memberIndex !== 0) return null;
      if (category === 'upstream')
        return { status: 'unavailable', reasons: ['budget'], sourceIds: [] };
      if (category === 'vulnerability')
        return { status: 'unavailable', reasons: ['budget', 'missing'], sourceIds: [] };
      if (category === 'malware') return { status: 'partial', reasons: ['budget'], sourceIds: [] };
      return null;
    },
  });
  const [item] = queueItemsOf(body);
  const claims = gapClaimsOf(item);
  expect(claims.map((claim) => claim.categories.join()).toSorted()).toEqual([
    'malware',
    'upstream',
    'vulnerability',
  ]);
});

test('renders a single unresolved unit with two gaps, each exact action once, deterministically', async () => {
  const { body, render } = await renderLargeInventory({
    unresolved: 1,
    followups: 71,
    evidence: (memberIndex, category) => {
      if (memberIndex !== 0) return null;
      if (category === 'vulnerability')
        return { status: 'unavailable', reasons: ['budget'], sourceIds: [] };
      if (category === 'malware')
        return { status: 'unavailable', reasons: ['missing'], sourceIds: [] };
      return null;
    },
  });
  const [{ unit }] = unresolvedOf(render);
  const index = render.coverage.inventory.units.indexOf(unit);
  const gaps = render.coverage.policyProvenance.assessments.units[index].gaps;
  expect(gaps.length, 'the unresolved unit has two gaps').toBeGreaterThan(1);
  const items = queueItemsOf(body);
  expect(items).toHaveLength(1);
  expect(queueEntriesOf(items[0])).toHaveLength(1);
  expectQueueItemActions(render, items[0]);
  const again = renderDecisionBrief(render);
  expect(again.ok && again.body).toBe(body);
});

/** Whether a queue entry names the unit's first member with its changed-update count. */
function unitQueued(entries: string[], unit: DecisionUnit) {
  return entries.some(
    (entry) =>
      entry.includes(unit.members[0].name) && entry.includes(`${unit.memberCount} changed update`),
  );
}

const REQUIRED_CATEGORIES = ['upstream', 'vulnerability', 'malware', 'installScript'];

function coverageSectionOf(body: string) {
  return body.split('## Decision coverage')[1].split('\n## ')[0];
}

const CHECKED = /(?:: checked, none found|release evidence read) for /u;

function checkedLinesOf(body: string) {
  return unfolded(coverageSectionOf(body)).filter((line) => CHECKED.test(line));
}

/** The categories a checked line lists, as labels. */
function checkedCategoriesOf(line: string) {
  const [, upstream, others] =
    /^- (upstream: release evidence read)?(?:; )?(?:(.*): checked, none found)? for /u.exec(line)!;
  return [...(upstream ? ['upstream'] : []), ...(others ? others.split(/, and |, | and /u) : [])];
}

/** Every checked line that lists `category` (a label such as "install script"). */
function checkedLinesFor(body: string, category: string) {
  return checkedLinesOf(body).filter((line) => checkedCategoriesOf(line).includes(category));
}

/**
 * Each member checked with no finding is named on exactly one checked line, whose categories
 * are exactly those checked for it; members with none are on no line. Returns the line count.
 */
function expectCheckedLines(render: LargeRender, body: string) {
  const lines = checkedLinesOf(body);
  const sets = lines.map((line) => checkedCategoriesOf(line).join());
  expect(new Set(sets).size, 'one line per category set').toBe(sets.length);
  const expected = new Map(
    REQUIRED_CATEGORIES.map((category) => [category, expectedCheckedNoneFound(render, category)]),
  );
  for (const member of render.coverage.inventory.units.flatMap((unit) => unit.members)) {
    const categories = REQUIRED_CATEGORIES.filter((category) =>
      expected.get(category)!.includes(member),
    ).map(categoryLabel);
    const naming = lines.filter((line) => entryPattern(render, member).test(checkedNamesOf(line)));
    expect(naming, `${member.name} is named once at most`).toHaveLength(categories.length ? 1 : 0);
    if (categories.length) expect(checkedCategoriesOf(naming[0]), member.name).toEqual(categories);
  }
  return lines.length;
}

/** Member entries on a checked line, anchored as whole entries, qualified by version when shared. */
function entryPattern(render: LargeRender, member: DecisionUnit['members'][number]) {
  return memberPattern(render.coverage.inventory, member);
}

/**
 * A names-list entry for `member`. A member sharing its name and ecosystem with another carries
 * the exact qualifier the spec names: ecosystem, location, and version. No fixture that uses this has
 * two copies at one version, which would add the lock path.
 */
function memberPattern(
  inventory: LargeRender['coverage']['inventory'],
  member: DecisionUnit['members'][number],
) {
  return new RegExp(`(?:^|, )${escapeRegExp(exactName(inventory, member))}(?:,|$)`, 'u');
}

/**
 * A member's exact names-list entry: its name as a code span, and for a member sharing its name
 * and ecosystem with another, the qualifier the spec names: ecosystem, location, and version.
 */
function exactName(
  inventory: LargeRender['coverage']['inventory'],
  member: DecisionUnit['members'][number],
) {
  const shared = inventory.units
    .flatMap((unit) => unit.members)
    .some(
      (item) =>
        item.id !== member.id && item.name === member.name && item.ecosystem === member.ecosystem,
    );
  if (!shared) return nameSpan(member.name);
  const change = inventory.packet.changes.find((item) => item.id === member.id);
  const side = change?.to ?? change?.from;
  if (!side || !('root' in side)) throw new Error(`no root side for ${member.name}`);
  const version = member.proposedVersion ?? member.currentVersion ?? 'unknown';
  return `${nameSpan(member.name)} (${member.ecosystem}, root ${side.root}, ${version})`;
}

/** A unit's exact names prefix: each member's exact entry, comma-separated. */
function unitNames(render: LargeRender, unit: DecisionUnit) {
  return unit.members.map((member) => exactName(render.coverage.inventory, member)).join(', ');
}

/** Independently derived from the units, per the evidence coverage spec. */
function expectedCheckedNoneFound(render: LargeRender, category: string) {
  const units = render.coverage.inventory.units;
  return units.flatMap((unit) =>
    unit.members.filter((member) => {
      const link = unit.evidenceLinks.find(
        (entry) => entry.memberId === member.id && entry.category === category,
      );
      if (!link || link.status !== 'available') return false;
      return !units.some((other) =>
        other.findings.some(
          (finding) =>
            finding.memberId === member.id &&
            (finding.kind === category ||
              finding.references.some((id) => link.sourceIds.includes(id))),
        ),
      );
    }),
  );
}

function checkedNamesOf(line: string) {
  return line.slice(line.indexOf(' for ') + ' for '.length, -1);
}

test('one visible line names direct packages and counts transitive ones over a full list', async () => {
  const { PR_579_SHAPE } = await shapes();
  const { body } = await renderLargeInventory({ ...PR_579_SHAPE, members: 3 });
  const coverage = coverageSectionOf(body);
  expect(coverage).toContain(
    [
      '- vulnerability, malware, and install script: checked, none found for `carrier` and 6 transitive updates.',
      '',
      '<details>',
      '<summary>All 7 updates checked for vulnerability, malware, and install script</summary>',
      '',
      '- `carrier`',
    ].join('\n'),
  );
  // No transitive package, so no list.
  const lines = coverage.split('\n');
  const direct = lines.findIndex((line) => line.includes('for `fixture/action`'));
  expect(lines[direct]).toBe(
    '- upstream: release evidence read; vulnerability and malware: checked, none found for `fixture/action`, `pydirect-1`, `orbit`, `pydirect-0`.',
  );
  expect(lines[direct + 1]).toMatch(/^- /u);
  expect(followupSectionOf(body)).toMatch(
    /\n- `carrier` and 5 transitive updates: upstream evidence is partial \(not found, no supported source, details don't match\)\. [^\n]* Read each project's own notes\.\n\n<details>\n<summary>All 6 updates with this upstream gap \(missing, unsupported, conflict\)<\/summary>\n\n- `/u,
  );
});

test('collapsed lists stay whole in the normal, shortened, digest, and step-summary forms', async () => {
  const hostile = '</details> <details open> <summary>x</summary>\n</details>\n<details>\n';
  const at = async (repeat: number, options: Parameters<typeof renderLargeInventory>[0]) => {
    const { body, summary } = await renderLargeInventory({
      followups: 71,
      followupsPerUnit: 2,
      followupText: (index, name) => `${hostile} ${index} ${name} ${'Look again. '.repeat(repeat)}`,
      ...options,
    });
    expectOwnDetails(body);
    if (summary !== undefined) expectOwnDetails(summary);
    return { body, summary };
  };
  const omitted = 'Some lower-priority detail was omitted to fit the comment: ';
  const normal = await at(0, {});
  expect(normal.summary).toBeUndefined();
  expect(normal.body).toContain('<details>');
  expect(normal.body).not.toContain(omitted);
  const shortened = await at(22, {});
  expect(shortened.summary).toBeUndefined();
  expect(shortened.body).toContain(omitted);
  expect(shortened.body).toContain('<details>');
  const digest = await at(22, { followupsPerUnit: limit('analysis.steps') });
  expect(digest.summary).toContain('<details>');
  // The step summary is the full review: nothing is dropped from it.
  for (const name of ['Package assessments', 'Unchecked signals'])
    expect(digest.summary).toContain(`\n## ${name}\n`);
  expect(digest.summary).not.toContain(omitted);
});

test('names a package of unknown role on every line that covers it', async () => {
  const body = await renderEdited({ members: 3, duplicateNames: 0 }, (packet) => {
    for (const change of packet.changes)
      if (changeName(change) === 'child-0') Object.assign(change, { role: 'unknown' });
  });
  const lines = coverageSectionOf(body).split('\n');
  const covering = lines.filter((line, index) => {
    if (line.includes(nameSpan('child-0'))) return line.includes(' for ') || line.includes(' — ');
    // A counting line whose list holds the package but which does not name it.
    const list = lines.slice(index, lines.indexOf('</details>', index));
    expect(
      lines[index + 2] === '<details>' && list.some((entry) => entry.includes(nameSpan('child-0'))),
      line,
    ).toBe(false);
    return false;
  });
  expect(covering.length).toBeGreaterThan(1);
});

type PacketFindings = ReviewPacket['findings'];

/** A small review of transitive packages, analyzed again after `edit` changes its findings. */
async function renderFindings(...args: Parameters<typeof reviewFindings>) {
  const lines = coverageSectionOf((await reviewFindings(...args)).body).split('\n');
  return lines.slice(lines.findIndex((line) => line.includes(UNDER_TEST.rationale)));
}

async function reviewFindings(
  edit: (findingsOf: (name: string) => PacketFindings[number][], packet: ReviewPacket) => void,
  { config = {}, evaluatedAt }: { config?: object; evaluatedAt?: number } = {},
) {
  const { largeInventoryScenario } = await import('../tests/parity/large-inventory.js');
  const { analyzeDecisionUnits } = await import('./analysis/batches.js');
  const scenario = await largeInventoryScenario({ members: 3, duplicateNames: 0 });
  const packet = structuredClone(scenario.render.coverage.inventory.packet) as ReviewPacket;
  edit((name) => {
    const child = packet.changes.find((change) => changeName(change) === name)!;
    return packet.findings.filter((finding) => finding.memberId === child.id);
  }, packet);
  const inventory = formDecisionUnits(packet);
  const input = {
    ...scenario.input,
    ...(evaluatedAt === undefined ? {} : { evaluatedAt }),
    config: parseReviewConfig(JSON.stringify({ version: 1, ...config })),
    inventory,
    unitIds: inventory.units.map((unit) => unit.id),
  };
  const analysis = await analyzeDecisionUnits(input, { deadlineMs: 700_000 }, { now: () => 0 });
  if (!analysis.ok) throw new Error(`analysis failed: ${analysis.category}`);
  const render = {
    ...scenario.render,
    coverage: analysis.coverage,
    records: analysis.records,
    analysisUnavailable: analysis.analysisUnavailable,
  };
  const result = renderDecisionBrief(render);
  if (!result.ok) throw new Error(result.category);
  return { body: result.body, render };
}

const FRESH_AT = Date.parse('2026-11-07T00:00:00Z');
const UNDER_TEST = { rationale: 'The finding under test.' };
const YANKED = {
  ...UNDER_TEST,
  kind: 'releaseMetadata',
  publishedAt: FRESH_AT,
  deprecated: { marker: 'yanked' },
};
const ACTIVE_MALWARE = {
  ...UNDER_TEST,
  kind: 'malware',
  applicability: 'affects_proposed',
  remediation: ['Select another version.'],
};
/** Policy limits only an update whose license changed, so two can share a line and differ. */
const SAME_LICENSE = {
  ...UNDER_TEST,
  kind: 'licenseChange',
  currentLicense: 'MIT',
  proposedLicense: 'MIT',
};
const NEW_LICENSE = { ...SAME_LICENSE, proposedLicense: 'ISC' };

test('names an advisory and a finding that limits the merge on the visible line, whatever the role', async () => {
  const visible = async (finding: object, options?: Parameters<typeof renderFindings>[1]) => {
    const [line] = await renderFindings(
      (findingsOf) => Object.assign(findingsOf('child-0')[0], UNDER_TEST, finding),
      options,
    );
    return line;
  };
  for (const applicability of ['affects_proposed', 'resolved_by_proposed'])
    expect(
      await visible({ kind: 'vulnerability', severity: 'low', applicability }),
      applicability,
    ).toMatch(/^- `child-0` /u);
  // No policy rule applies to this one: the advisory itself is what gets it named.
  expect(await visible({ kind: 'malware', applicability: 'unaffected' })).toMatch(/^- `child-0` /u);
  // An informational finding holds nothing back, so its transitive package is counted.
  const counted = /^- 1 transitive update — /u;
  expect(await visible({ kind: 'informational' })).toMatch(counted);
  const script = { kind: 'supplyChainChange', change: 'install_script' };
  expect(await visible(script)).toMatch(/^- `child-0` /u);
  const relaxed = { policy: { verdicts: { supplyChainChange: 'merge' } } };
  expect(await visible(script, { config: relaxed })).toMatch(counted);
  // A yanked release is named, unless its rule is relaxed. The release-age rule never names one.
  const evaluatedAt = FRESH_AT + 1000;
  expect(await visible(YANKED, { evaluatedAt })).toMatch(/^- `child-0` /u);
  const allowed = { policy: { verdicts: { deprecatedRelease: 'merge' } } };
  expect(await visible(YANKED, { evaluatedAt, config: allowed })).toMatch(counted);
});

test('one finding line names the packages its rules require and counts the rest', async () => {
  const lines = await renderFindings((findingsOf) => {
    Object.assign(findingsOf('child-0')[0], NEW_LICENSE);
    Object.assign(findingsOf('child-1')[0], SAME_LICENSE);
  });
  expect(lines[0]).toMatch(/^- `child-0` and 1 transitive update — /u);
  expect(lines[3]).toBe('<summary>All 2 updates with this license change finding</summary>');
});

test.each([
  [NEW_LICENSE, SAME_LICENSE],
  [SAME_LICENSE, NEW_LICENSE],
])(
  'a package with two findings on one line is named for either and keeps both citations',
  async (...pair) => {
    const [line] = await renderFindings((findingsOf) => {
      const own = findingsOf('child-0');
      const file = own.find((finding) => finding.kind === 'informational')!;
      const published = own.find((finding) => finding.kind === 'releaseMetadata')!;
      Object.assign(file, pair[0]);
      Object.assign(published, pair[1]);
    });
    expect(line).toMatch(/^- `child-0` — /u);
    for (const label of ['proposed file', '[publication time](<']) expect(line).toContain(label);
  },
);

/** The release-age lines, each with the list below it. */
function releaseAgesOf(body: string) {
  const lines = coverageSectionOf(body).split('\n');
  return lines.flatMap((line, index) => {
    if (!line.includes(' — release age: ')) return [];
    const open = lines[index + 2] === '<details>' ? index + 3 : -1;
    const list = open < 0 ? [] : lines.slice(open, lines.indexOf('</details>', open) - 1);
    return [{ line, summary: list[0], entries: list.slice(2) }];
  });
}

test('release ages have one line per result, with dates, the window, and when to rerun', async () => {
  const DAY = 86_400_000;
  const evaluatedAt = FRESH_AT + 3 * DAY;
  // child-0 is exactly at the window's end, child-1 inside by a second, child-2 inside and exempt.
  const { body, render } = await reviewFindings(
    (findingsOf, packet) => {
      const published = (name: string) =>
        findingsOf(name).find((finding) => finding.kind === 'releaseMetadata')!;
      Object.assign(published('child-0'), { publishedAt: FRESH_AT });
      Object.assign(published('child-1'), { publishedAt: FRESH_AT + 1000 });
      Object.assign(published('child-2'), { publishedAt: FRESH_AT + 2 * DAY });
      Object.assign(
        findingsOf('child-2').find((finding) => finding.kind !== 'releaseMetadata')!,
        {
          kind: 'vulnerability',
          severity: 'low',
          applicability: 'resolved_by_proposed',
        },
      );
      for (const change of packet.changes)
        if (changeName(change) === 'child-1') Object.assign(change, { role: 'unknown' });
    },
    { evaluatedAt, config: { policy: { minimumReleaseAgeDays: 3 } } },
  );
  const [inside, exempt, passed, ...rest] = releaseAgesOf(body);
  expect(rest).toEqual([]);
  // The window ends one second past midnight, so the time to rerun rounds up.
  expect(inside.line).toMatch(
    /^- `child-1` \(published 2026-11-07, window ends 2026-11-10 00:01 UTC\) — release age: still inside the 3-day window\. Rerun CI after 2026-11-10 00:01 UTC\. \[publication time\]\(<[^>]*>\)$/u,
  );
  expect(inside.entries).toEqual([]);
  expect(exempt.line).toMatch(
    /^- 1 transitive update — release age: inside the 3-day window, but exempt for fixing a verified advisory\. \[publication time\]\(<[^>]*>\)$/u,
  );
  expect(exempt.summary).toBe(
    '<summary>The update with a release inside the 3-day window, but exempt for fixing a verified advisory</summary>',
  );
  expect(exempt.entries).toEqual(['- `child-2` (published 2026-11-09)']);
  expect(passed.line).toMatch(/ — release age: older than the 3-day minimum\.$/u);
  expect(passed.entries.join('\n')).toContain('- `child-0` (published 2026-11-07) [');
  // The same sentence is not repeated as a finding.
  expect(coverageSectionOf(body)).not.toContain('release metadata: The public registry');

  // The comment shows what policy recorded, even where the times alone would say otherwise.
  const recorded = structuredClone(render) as typeof render;
  for (const unit of recorded.coverage.policyProvenance.assessments.units)
    for (const age of unit.releaseAges) Object.assign(age, { result: 'passed' });
  const again = renderDecisionBrief(recorded);
  if (!again.ok) throw new Error(again.category);
  const ages = releaseAgesOf(again.body);
  expect(ages).toHaveLength(1);
  expect(ages[0].line).toContain(' — release age: older than the 3-day minimum.');
  expect(ages[0].line).toContain('`child-1` (published 2026-11-07)');
});

test('the latest window sets when to rerun, and a yanked release keeps its own finding line', async () => {
  const { body } = await reviewFindings(
    (findingsOf) => {
      for (const [index, name] of ['child-0', 'child-1'].entries())
        Object.assign(
          findingsOf(name).find((finding) => finding.kind === 'releaseMetadata')!,
          {
            // The middle package's window ends last.
            publishedAt: FRESH_AT + index * 3_600_000,
          },
        );
      Object.assign(
        findingsOf('child-2').find((finding) => finding.kind === 'releaseMetadata')!,
        {
          ...YANKED,
        },
      );
    },
    { evaluatedAt: FRESH_AT + 7_200_000 },
  );
  const [inside] = releaseAgesOf(body);
  expect(inside.line).toBe(
    '- 3 transitive updates — release age: still inside the 1-day window. Rerun CI after 2026-11-08 01:00 UTC.',
  );
  expect(inside.summary).toBe(
    '<summary>All 3 updates with a release still inside the 1-day window</summary>',
  );
  // Each package shows when its own window ends.
  expect(inside.entries.map((entry) => entry.replace(/ \[.*$/u, ''))).toEqual([
    '- `child-0` (published 2026-11-07, window ends 2026-11-08 00:00 UTC)',
    '- `child-1` (published 2026-11-07, window ends 2026-11-08 01:00 UTC)',
    '- `child-2` (published 2026-11-07, window ends 2026-11-08 00:00 UTC)',
  ]);
  expect(coverageSectionOf(body)).toContain(`release metadata: ${UNDER_TEST.rationale}`);
});

test('a named release shows when its window ends, above a list of the others', async () => {
  const { body } = await reviewFindings(
    (findingsOf, packet) => {
      for (const name of ['child-0', 'child-1'])
        Object.assign(findingsOf(name).find(isReleaseAge)!, { publishedAt: FRESH_AT });
      Object.assign(
        packet.changes.find((change) => changeName(change) === 'child-0')!,
        {
          role: 'direct',
        },
      );
    },
    { evaluatedAt: FRESH_AT + 1000 },
  );
  const [{ line, entries }] = releaseAgesOf(body);
  expect(line).toMatch(
    /^- `child-0` \(published 2026-11-07, window ends 2026-11-08 00:00 UTC\) and 1 transitive update — /u,
  );
  expect(entries).toHaveLength(2);
});

test.each([
  [0, 1],
  [1, 0],
])(
  'a package with two release dates has one entry, dated by the later: %i then %i days',
  async (...days) => {
    const { body } = await reviewFindings((findingsOf) => {
      const own = findingsOf('child-0');
      const file = own.find((finding) => finding.kind === 'informational')!;
      const published = own.find(isReleaseAge)!;
      for (const [index, finding] of [file, published].entries())
        Object.assign(finding, {
          kind: 'releaseMetadata',
          publishedAt: Date.parse('2026-10-01T00:00:00Z') + days[index] * 86_400_000,
        });
    });
    const entries = releaseAgesOf(body).flatMap((age) => age.entries);
    const own = entries.filter((entry) => entry.startsWith('- `child-0`'));
    expect(own).toHaveLength(1);
    expect(own[0]).toContain('- `child-0` (published 2026-10-02) ');
    for (const label of ['proposed file', '[publication time](<']) expect(own[0]).toContain(label);
  },
);

test("an Action's date says which release it is", async () => {
  const { body } = await reviewFindings(() => {});
  const named = releaseAgesOf(body).map(({ line }) => line.split(' — ')[0]);
  expect(named.join('\n')).toMatch(
    /`fixture\/action` \(published \d{4}-\d\d-\d\d, the first release of this version at its commit\)/u,
  );
  // No other package gets those words, on the line or in its list.
  const said = [...body.matchAll(/`([^`]+)` \([^)]*the first release of this version/gu)];
  expect(new Set(said.map(([, name]) => name))).toEqual(new Set(['fixture/action']));
});

test.each([
  ['merge', false],
  ['merge_with_followups', true],
  ['do_not_merge', true],
] as const)(
  'a release inside the window asks for a rerun only when policy limits it: %s',
  async (recentRelease, rerun) => {
    const { body } = await reviewFindings(
      (findingsOf) =>
        Object.assign(
          findingsOf('child-0').find((finding) => finding.kind === 'releaseMetadata')!,
          {
            publishedAt: FRESH_AT,
          },
        ),
      { evaluatedAt: FRESH_AT + 1000, config: { policy: { verdicts: { recentRelease } } } },
    );
    const [{ line }] = releaseAgesOf(body);
    expect(line).toContain(' — release age: still inside the 1-day window.');
    expect(line.includes(' Rerun CI after 2026-11-08 00:00 UTC.')).toBe(rerun);
    expect(line.includes('Rerun CI')).toBe(rerun);
  },
);

test("without a list, each package's own citation follows its name", async () => {
  const { body } = await reviewFindings((_, packet) => {
    for (const change of packet.changes) Object.assign(change, { role: 'direct' });
  });
  const [{ line, entries }] = releaseAgesOf(body);
  expect(entries).toEqual([]);
  const groups = memberGroupsOf(line);
  expect(groups.length).toBeGreaterThan(1);
  for (const { names, citations } of groups)
    if (/^`child-\d`$/u.test(names))
      expect(citations).toEqual([
        `[publication time](<https://registry.npmjs.org/${names.replaceAll('`', '')}>)`,
      ]);
  expect(groups.filter(({ names }) => /^`child-\d`$/u.test(names))).toHaveLength(3);
});

test('the next action for a gap covers every package in its group and says where they are listed', async () => {
  const { PR_579_SHAPE } = await shapes();
  const { body, render } = await renderLargeInventory({ ...PR_579_SHAPE, members: 3 });
  const line = followupSectionOf(body)
    .split('\n')
    .find((item) => item.startsWith('- ') && item.includes(' evidence is '))!;
  expect(line).toMatch(/^- `carrier` and 5 transitive updates: upstream evidence is partial/u);
  const next = headerOf(body, '**Next action:** ')!;
  expect(next).toBe(
    '**Next action:** You can merge. Then read the release notes for `carrier`: this review matched none to the version it checked, or to those of 5 transitive updates. See Non-blocking follow-ups.',
  );
  // The digest counts them all and points to the step summary, which keeps the full form.
  const digest = withFollowups(render, ['x'.repeat(limit('comment.maxBodyCodeUnits'))]);
  expect(headerOf(digest.body, '**Next action:** ')).toBe(
    '**Next action:** You can merge. Then read the release notes for 6 updates: this review matched none to the versions it checked. See the step summary.',
  );
  expect(headerOf(digest.summary!, '**Next action:** ')).toBe(next);

  // Every direct package in the group is named, and packages with another gap are not.
  const direct = await renderEdited(
    {
      members: 4,
      duplicateNames: 0,
      evidence: (index, category) =>
        category === 'upstream' ? upstreamGap(index < 3 ? 'none' : 'unlinked') : null,
    },
    (packet) => {
      for (const change of packet.changes)
        if (/^child-[0-3]$/u.test(changeName(change)!)) Object.assign(change, { role: 'direct' });
    },
  );
  expect(headerOf(direct, '**Next action:** ')).toMatch(
    /^\*\*Next action:\*\* You can merge\. Then read the release notes for `child-\d`, `child-\d`, and `child-\d`: this review matched none to the versions it checked\. See Non-blocking follow-ups\.$/u,
  );
});

test.each([
  [
    'clipped',
    'kept only a shortened excerpt of the notes or comparison for it and for 5 transitive updates',
  ],
  [
    'limited',
    'could read only part of the comparison with the old version for it and for 5 transitive updates',
  ],
  [
    'unlinked',
    "couldn't confirm that the matching tags are the right ones for it and for 5 transitive updates",
  ],
  ['unsourced', 'found no GitHub repository it can read for it and for 5 transitive updates'],
] as const)(
  'the next action says what an answered lookup that ends as %s left out',
  async (disposition, said) => {
    const { PR_579_SHAPE } = await shapes();
    const { body, render } = await renderLargeInventory({
      ...PR_579_SHAPE,
      members: 3,
      evidence: (_index, category, current) =>
        category === 'upstream'
          ? { ...PR_579_SHAPE.evidence!(_index, category, current)!, disposition }
          : null,
    });
    expect(headerOf(body, '**Next action:** ')).toBe(
      `**Next action:** You can merge. Then read the release notes for \`carrier\`: this review ${said}. See Non-blocking follow-ups.`,
    );
    // The digest counts every update, so it names none and says "them".
    const digest = withFollowups(render, ['x'.repeat(limit('comment.maxBodyCodeUnits'))]);
    const all = said.replace('for it and for 5 transitive updates', 'for them');
    expect(headerOf(digest.body, '**Next action:** ')).toBe(
      `**Next action:** You can merge. Then read the release notes for 6 updates: this review ${all}. See the step summary.`,
    );
  },
);

test.each([
  [['removed'], '1 transitive update: this review matched none to the version it checked.'],
  [
    ['carrier', 'removed'],
    '`carrier`: this review matched none to the version it checked, or to that of 1 transitive update.',
  ],
] as const)(
  'the next action promises a removed package no proposed version: %j',
  async (names, said) => {
    const { PR_579_SHAPE } = await shapes();
    const { body, render } = await renderLargeInventory({
      ...PR_579_SHAPE,
      members: 3,
      evidenceAlso: names,
      evidence: (index, category, current) =>
        index < 0 ? PR_579_SHAPE.evidence!(index, category, current) : null,
    });
    const removed = render.coverage.inventory.packet.changes.find(
      (change) => changeName(change) === 'removed',
    )!;
    expect(removed.to).toBeNull();
    const gap = followupSectionOf(body)
      .split('\n')
      .find((item) => item.includes(' evidence is '))!;
    expect(gap).toContain(ANSWERED_TEXT.none);
    expect(gap).not.toContain('proposed version');
    expect(headerOf(body, '**Next action:** ')).toBe(
      `**Next action:** You can merge. Then read the release notes for ${said} See Non-blocking follow-ups.`,
    );
  },
);

test.each([
  ['Wait for it. ', 'Wait for it.'],
  ['Wait for it', 'Wait for it.'],
  ['Is it ready?', 'Is it ready?'],
  ['Wait!', 'Wait\\!'],
  ['Read them (see the docs.)', 'Read them \\(see the docs.\\)'],
  ['Read them (see the docs)', 'Read them \\(see the docs\\).'],
  ['Read "the docs."', 'Read "the docs."'],
  ["Read 'the docs.'", "Read 'the docs.'"],
  ['Read “the docs.”', 'Read “the docs.”'],
  ['Read ‘the docs.’', 'Read ‘the docs.’'],
  ['Read [the docs.]', 'Read \\[the docs.\\]'],
  ['Read *the docs.*', 'Read \\*the docs.\\*'],
  ['Read _the docs._', 'Read \\_the docs.\\_'],
  ['Run `npm ci.`', 'Run \\`npm ci.\\`'],
  ['Read (**the docs.**)', 'Read \\(\\*\\*the docs.\\*\\*\\)'],
])('the next action ends the follow-up %j once', async (description, shown) => {
  const { render } = await followupShape();
  const units = render.coverage.inventory.units;
  const records = render.records.map((record, index) =>
    record.assessment && !units[index].members.some(({ name }) => name === 'carrier')
      ? { ...record, assessment: { ...record.assessment, followups: [] } }
      : record,
  );
  const { body } = withFollowups({ ...render, records }, [description]);
  const next = headerOf(body, '**Next action:** ')!;
  expect(next.slice(next.indexOf(' transitive updates: ') + ' transitive updates: '.length)).toBe(
    `${shown} See Non-blocking follow-ups.`,
  );
});

test.each([
  [
    'a moderate advisory',
    { kind: 'vulnerability', severity: 'moderate', applicability: 'affects_proposed' },
  ],
  ['a codemod', { kind: 'applicableCodemod' }],
  [
    'a compatibility question',
    { kind: 'compatibilityUncertainty', change: 'raised_runtime_floor' },
  ],
  ['an install script', { kind: 'supplyChainChange', change: 'install_script' }],
  ['a license change', { kind: 'licenseChange', currentLicense: 'MIT', proposedLicense: 'ISC' }],
  ['a deprecated release', { kind: 'releaseMetadata', deprecated: { marker: 'deprecated' } }],
  ['a release inside its window', { kind: 'releaseMetadata', publishedAt: null }],
  ['a passed release', { kind: 'releaseMetadata', publishedAt: 0 }],
] as const)(
  'real policy output for %s decides whether the next action says to merge',
  async (name, facts) => {
    const { PR_579_SHAPE } = await shapes();
    const { largeInventoryScenario } = await import('../tests/parity/large-inventory.js');
    const options = { ...PR_579_SHAPE, members: 3, duplicateNames: 0 };
    const { evaluatedAt } = (await largeInventoryScenario(options)).input;
    const body = await renderEdited(options, (packet) => {
      const child = packet.changes.find((change) => changeName(change) === 'child-2')!;
      const finding = packet.findings.find(({ memberId }) => memberId === child.id)!;
      for (const key of ['publishedAt', 'deprecated', 'detail'])
        Reflect.deleteProperty(finding, key);
      Object.assign(finding, facts);
      if ('publishedAt' in facts)
        Object.assign(finding, { publishedAt: facts.publishedAt ?? evaluatedAt - 3_600_000 });
    });
    const next = headerOf(body, '**Next action:** ')!;
    expect(next).toContain('ead the release notes for `carrier`');
    expect(next.includes('You can merge')).toBe(name === 'a passed release');
  },
);

test('a finding that asks for follow-ups keeps "You can merge" out of the next action', async () => {
  const { PR_579_SHAPE } = await shapes();
  const next = (render: LargeRender) => {
    const result = renderDecisionBrief(render);
    if (!result.ok) throw new Error(result.category);
    return headerOf(result.body, '**Next action:** ')!;
  };
  const { render: gap } = await renderLargeInventory({ ...PR_579_SHAPE, members: 3 });
  const { render: followup } = await followupShape();
  for (const [render, start] of [
    [gap, ['You can merge. Then read the', 'Read the']],
    // The model can ask for something before merging, so its text never follows "You can merge".
    [followup, ['Follow up on ', 'Follow up on ']],
  ] as const) {
    expect(next(render)).toContain(`**Next action:** ${start[0]}`);
    // The finding's unit is the last one, so it is not the one the action names.
    const at = (effectiveVerdict: string) => {
      const edited = structuredClone(render);
      const unit = edited.coverage.policyProvenance.assessments.units.at(-1)!;
      Object.assign(unit, {
        rules: [
          ...unit.rules,
          { rule: 'supplyChainChange', findingId: unit.findings[0].id, effectiveVerdict },
        ],
      });
      return next(edited);
    };
    expect(at('merge_with_followups')).toContain(`**Next action:** ${start[1]}`);
    expect(at('merge')).toBe(next(render));
  }
});

test('coverage counts updates, and says that a direct group is assessed together', async () => {
  for (const unresolved of [0, 1]) {
    const { body, render } = await followupShape({ unresolved });
    const { units } = render.coverage.inventory;
    expect(units.some(({ memberCount }) => memberCount > 1)).toBe(true);
    expect(coverageSectionOf(body).trim().split('\n').slice(0, 2)).toEqual([
      coverageCount(render),
      'The updates in a direct-update group are assessed together, not one by one.',
    ]);
    expect(body).not.toMatch(/decision unit/iu);
  }
});

test('copies of one package at one version are told apart by lock path', async () => {
  const body = await renderRenamed('child-0', 'child-1', { members: 3, duplicateNames: 0 });
  const copies = ['child-0', 'child-1'].map(
    (path) => `\`child-0\` (npm, root ., 2.0.0, node\\_modules/${path})`,
  );
  const lists = coverageSectionOf(body).split('<details>').slice(1);
  expect(lists.length).toBeGreaterThan(0);
  for (const list of lists)
    for (const copy of copies) expect(list.split(`- ${copy}`), list).toHaveLength(2);
});

test('uv copies of one package at one version are told apart by marker, in escaped text', async () => {
  const markers = ["python_version < '3.9'", "sys_platform == 'win32'"];
  const options = { members: 3, duplicateNames: 0, inventory: { uvDirect: 2 } };
  const body = await renderEdited(options, (packet) => {
    for (const change of packet.changes)
      for (const side of [change.from, change.to]) {
        const index = ['pydirect-0', 'pydirect-1'].indexOf(
          (side && 'name' in side && side.name) || '',
        );
        if (index >= 0)
          Object.assign(side!, { name: 'pydirect', root: '@app', marker: markers[index] });
      }
  });
  const coverage = coverageSectionOf(body);
  for (const marker of ["python\\_version &lt; '3.9'", "sys\\_platform == 'win32'"])
    expect(coverage).toContain(`\`pydirect\` (uv, root @\u200bapp, 2.0.0, ${marker})`);
});

test('names each checked-none-found member once, on the line for its checked categories', async () => {
  const { render, body } = await renderLargeInventory();
  expect(expectCheckedLines(render, body)).toBeGreaterThanOrEqual(2);
  const listed = REQUIRED_CATEGORIES.filter(
    (category) => checkedLinesFor(body, categoryLabel(category)).length,
  );
  expect(listed.length, 'the fixture checks several categories').toBeGreaterThanOrEqual(2);
});

test('never lists a member whose category is unavailable on its checked line', async () => {
  const { render, body } = await renderLargeInventory({ followups: 71 });
  const vulnerability = checkedLinesFor(body, 'vulnerability');
  expect(vulnerability.length).toBeGreaterThan(0);
  expectCheckedLines(render, body);
  const unavailable = render.coverage.inventory.units
    .flatMap((unit) =>
      unit.members.map((member) => ({
        member,
        link: unit.evidenceLinks.find(
          (entry) => entry.memberId === member.id && entry.category === 'vulnerability',
        ),
      })),
    )
    .filter(({ link }) => link?.status === 'unavailable');
  expect(unavailable.length).toBeGreaterThan(0);
  const names = vulnerability.map(checkedNamesOf);
  for (const { member } of unavailable) {
    expect(
      names.some((entry) => entryPattern(render, member).test(entry)),
      member.name,
    ).toBe(false);
  }
  expect(names.join()).toContain('child-0');
});

test('never lists a partial member on a checked line', async () => {
  const { render, body } = await renderLargeInventory({
    evidence: (memberIndex, category) =>
      category === 'upstream' && memberIndex === 0
        ? { status: 'partial', reasons: ['budget'], sourceIds: [] }
        : null,
  });
  const partial = render.coverage.inventory.units.flatMap((unit) =>
    unit.members.filter((member) =>
      unit.evidenceLinks.some(
        (link) =>
          link.memberId === member.id && link.category === 'upstream' && link.status === 'partial',
      ),
    ),
  );
  expect(partial).toHaveLength(1);
  const upstream = checkedLinesFor(body, 'upstream').map(checkedNamesOf);
  expect(upstream.length).toBeGreaterThan(0);
  expect(upstream.some((names) => entryPattern(render, partial[0]).test(names))).toBe(false);
  expect(upstream.join()).toContain('child-');
  expectCheckedLines(render, body);
});

test('keeps checked-none-found lines when optional detail is omitted', async () => {
  const followupText = (i: number, name: string) =>
    `Follow-up for ${name} (${i}): ${'Confirm the recorded evidence with a fresh lookup. '.repeat(7)}`.slice(
      0,
      340,
    );
  // Two follow-ups per unit put the long-text body just over the comment limit (with finding lines
  // merged by sentence, #412 link and finding compaction revision).
  const plain = await renderLargeInventory({ followups: 71, followupsPerUnit: 2 });
  const pressured = await renderLargeInventory({
    followups: 71,
    followupsPerUnit: 2,
    followupText,
  });
  expect(plain.body).not.toContain('Some lower-priority detail was omitted to fit the comment: ');
  expect(pressured.body).toContain('Some lower-priority detail was omitted to fit the comment: ');
  expect(checkedLinesOf(plain.body).length).toBeGreaterThan(0);
  expect(checkedLinesOf(pressured.body)).toEqual(checkedLinesOf(plain.body));
});

test('leaves a member with an attributable finding off its category checked line', async () => {
  const { analysisScenario } = await import('../tests/parity/analysis.js');
  const { analyzeDecisionUnits } = await import('./analysis/batches.js');
  const { input, scenario } = await analysisScenario({ mode: 'malware' });
  const analysis = await analyzeDecisionUnits(input, { deadlineMs: 700_000 }, { now: () => 0 });
  if (!analysis.ok) throw new Error('analysis fixture failed');
  const result = renderDecisionBrief({
    binding: input.inventory.packet.binding,
    generatedAt: '2026-11-08T00:00:00.000Z',
    coverage: analysis.coverage,
    records: analysis.records,
    analysisUnavailable: analysis.analysisUnavailable,
    signalAttempts: scenario.result.attempts,
    unavailableStages: [],
    signalBinding: scenario.result.binding,
  });
  if (!result.ok) throw new Error('render failed');
  // child-0's malware finding cites its malware evidence, so its malware state is found, not clean.
  const found = input.inventory.units.flatMap((unit) =>
    unit.evidenceLinks
      .filter((link) => link.category === 'malware' && link.status === 'available')
      .filter((link) =>
        unit.findings.some(
          (finding) =>
            finding.memberId === link.memberId &&
            finding.references.some((id) => link.sourceIds.includes(id)),
        ),
      )
      .map((link) => unit.members.find((member) => member.id === link.memberId)!.name),
  );
  expect(found).toEqual(['child-0']);
  const named = (name: string) =>
    new RegExp(`(?:for |, )${escapeRegExp(nameSpan(name))}(?:,|\\.$)`, 'u');
  const malware = checkedLinesFor(result.body, 'malware');
  expect(malware.length).toBeGreaterThan(0);
  expect(malware.some((line) => named('child-0').test(line))).toBe(false);
  expect(malware.some((line) => named('fixture/action').test(line))).toBe(true);
  // The same member stays on a category where nothing was found.
  const vulnerability = checkedLinesFor(result.body, 'vulnerability');
  expect(vulnerability.some((line) => named('child-0').test(line))).toBe(true);
});

/** Markdown escaping as the renderer applies it to model text (see `text` in reporting.ts). */
function renderedText(value: string) {
  return value.replace(/([\\`*_[\]{}()!|~])/gu, '\\$1').replace(/([@#:])/gu, '$1\u200b');
}

/** The R1 measurements: 93 members, 21 unresolved, 71 follow-ups, three or four shared gaps. */
function r1Evidence(memberIndex: number, category: string): ChangeEvidence | null {
  if (memberIndex === 21) return null;
  if (category === 'upstream')
    return { status: 'unavailable', reasons: ['unsupported'], sourceIds: [] };
  if (category === 'vulnerability')
    return { status: 'unavailable', reasons: ['budget'], sourceIds: [] };
  if (category === 'malware') {
    const reason: EvidenceReason = memberIndex < 10 ? 'budget' : 'missing';
    return { status: 'unavailable', reasons: [reason], sourceIds: [] };
  }
  return null;
}

test('the R1-shaped fixture fits the body limit and names every required record', async () => {
  // R1 had 93 units including two same-named pairs: 91 children plus 2 nested copies.
  const { packet, body, render } = await renderLargeInventory({
    members: 91,
    unresolved: 21,
    followups: 71,
    evidence: r1Evidence,
  });
  expect(render.coverage.inventory.units.filter((unit) => unit.ecosystem === 'npm')).toHaveLength(
    93,
  );
  expect(body.length).toBeLessThanOrEqual(limit('comment.maxBodyCodeUnits'));

  const queueEntries = queueItemsOf(body).flatMap(queueEntriesOf);
  expect(queueEntries).toHaveLength(21);
  for (const { unit } of unresolvedOf(render)) {
    expect(unitQueued(queueEntries, unit), unit.members[0].name).toBe(true);
    // The queue renders the required categories; other baseline gaps are outside this check.
    const links = unit.evidenceLinks.filter(
      (link) => link.status !== 'available' && REQUIRED_CATEGORIES.includes(link.category),
    );
    for (const link of links) {
      const items = queueItemsOf(body).filter((item) => hasGap(item, link));
      expect(unitQueued(items.flatMap(queueEntriesOf), unit), gapKey(link)).toBe(true);
    }
  }

  // Gap lines and gap queue items never ask for a CI rerun. An unresolved unit's analysis
  // reason and its recovery sentence say so, but they are not evidence gaps, so they are set aside.
  const unitText = [
    ...new Set(unresolvedOf(render).map(({ reason }) => reason)),
    'Rerun CI to retry dependency analysis.',
  ];
  const gapItems = queueItemsOf(body)
    .filter((item) => item.includes(' evidence is '))
    .map((item) => unitText.reduce((text, sentence) => text.split(sentence).join(''), item));
  const gapText = [...gapItems, ...gapLinesOf(body)];
  expect(gapText.length).toBeGreaterThan(0);
  for (const line of gapText) expect(line).not.toMatch(/rerun ci/iu);
  // Each queue item states its units' recovery once and ends with their exact gap actions.
  for (const item of queueItemsOf(body)) expectQueueItemActions(render, item);

  const section = followupSectionOf(body);
  const descriptions = render.records.flatMap((record) =>
    (record.assessment?.followups ?? []).map((followup) => followup.description),
  );
  // Every unit but child 21 has a gap: 93 units - 1 merge - 21 unresolved = 71 follow-ups, as in R1.
  expect(descriptions).toHaveLength(71);
  for (const description of descriptions)
    expect(section, description).toContain(renderedText(description));

  for (const { link, member } of assessedGapsOf(render)) {
    const phrase = gapKey(link);
    const line = gapLinesOf(body).find((entry) => hasGap(entry, link));
    expect(line, phrase).toBeDefined();
    expect(
      entryPattern(render, member).test(line!.slice(2, line!.indexOf(': '))),
      member.name,
    ).toBe(true);
  }

  const children = packet.changes.filter(
    (change) => change.ecosystem === 'npm' && changeName(change)?.startsWith('child-'),
  );
  const child21 = children[21];
  const unitIndex = render.coverage.inventory.units.findIndex((unit) =>
    unit.members.some((member) => member.id === child21.id),
  );
  const unit = render.coverage.inventory.units[unitIndex];
  const record = render.records[unitIndex];
  expect(record.state.state).toBe('assessed');
  expect(record.assessment?.verdict).toBe('merge');
  expect(record.assessment?.followups ?? []).toHaveLength(0);
  // Baseline links outside the required categories can be unavailable without a policy gap.
  expect(render.coverage.policyProvenance.assessments.units[unitIndex].gaps).toEqual([]);
  for (const category of REQUIRED_CATEGORIES)
    expect(unit.evidenceLinks.find((link) => link.category === category)?.status, category).toBe(
      'available',
    );
  expect(assessedGapsOf(render).filter((entry) => entry.unit === unit)).toHaveLength(0);
  expect(coverageSectionOf(body)).toContain(coverageCount(render));
});

/**
 * Twice the 2026-11-21 R1 recording (#412): 210 npm units, 82 unresolved, two `merge` units
 * (children 82 and 83) with every required category available, and 126 merge_with_followups
 * units, the last 16 with two follow-ups. Unresolved children split into two gap sets on malware.
 */
function twiceR1Evidence(memberIndex: number, category: string): ChangeEvidence | null {
  if (memberIndex === 82 || memberIndex === 83) return null;
  if (category === 'upstream')
    return { status: 'unavailable', reasons: ['unsupported'], sourceIds: [] };
  if (category === 'vulnerability')
    return { status: 'unavailable', reasons: ['budget'], sourceIds: [] };
  if (category === 'malware') {
    const reason: EvidenceReason = memberIndex < 20 ? 'budget' : 'missing';
    return { status: 'unavailable', reasons: [reason], sourceIds: [] };
  }
  return null;
}

test('the twice-R1 fixture renders the normal comment and names every required record', async () => {
  const { TWICE_R1 } = await import('../tests/parity/large-inventory.js');
  const { packet, body, summary, lines, render } = await renderLargeInventory({
    members: TWICE_R1.members,
    retainedBytes: TWICE_R1.retainedBytes,
    settings: TWICE_R1.settings,
    unresolved: 82,
    followups: 126,
    followupsPerUnit: (memberIndex) => (memberIndex >= 194 ? 2 : 1),
    evidence: twiceR1Evidence,
  });
  expect(packet.changes).toHaveLength(212);
  const units = render.coverage.inventory.units;
  expect(units.filter((unit) => unit.ecosystem === 'npm')).toHaveLength(210);

  // The normal comment, not the decision digest: no step summary beside it, within the limit.
  expect(summary).toBeUndefined();
  expect(body).not.toContain('## Decision digest');
  expect(body.length).toBeLessThanOrEqual(limit('comment.maxBodyCodeUnits'));

  // Every unresolved unit is queued, across at least two distinct gap sets.
  const unresolved = unresolvedOf(render);
  expect(unresolved).toHaveLength(82);
  // One entry per unresolved unit, each with its exact names (same-named members qualified) and
  // its changed-update count, so a dropped, collapsed, or swapped name fails.
  const queueEntries = queueItemsOf(body).flatMap(queueEntriesOf);
  const expectedEntries = unresolved.map(({ unit }) => {
    const noun = unit.memberCount === 1 ? 'update' : 'updates';
    return `${unitNames(render, unit)} (${unit.memberCount} changed ${noun})`;
  });
  expect([...queueEntries].sort()).toEqual([...expectedEntries].sort());
  // Each unresolved unit's required gaps sit in a queue item that names it; gap text never asks
  // for a CI rerun, and each item states its recovery once and ends with its exact gap actions.
  for (const { unit } of unresolved) {
    const links = unit.evidenceLinks.filter(
      (link) => link.status !== 'available' && REQUIRED_CATEGORIES.includes(link.category),
    );
    for (const link of links) {
      const items = queueItemsOf(body).filter((item) => hasGap(item, link));
      expect(unitQueued(items.flatMap(queueEntriesOf), unit), gapKey(link)).toBe(true);
    }
  }
  const unitText = [
    ...new Set(unresolved.map(({ reason }) => reason)),
    'Rerun CI to retry dependency analysis.',
  ];
  const gapItems = queueItemsOf(body)
    .filter((item) => item.includes(' evidence is '))
    .map((item) => unitText.reduce((text, sentence) => text.split(sentence).join(''), item));
  expect(gapItems.length).toBeGreaterThan(0);
  for (const line of [...gapItems, ...gapLinesOf(body)]) expect(line).not.toMatch(/rerun ci/iu);
  for (const item of queueItemsOf(body)) expectQueueItemActions(render, item);
  const gapSets = new Set(
    unresolved.map(({ unit }) =>
      unit.evidenceLinks
        .filter((link) => link.status !== 'available')
        .map(gapKey)
        .sort()
        .join('|'),
    ),
  );
  expect(gapSets.size).toBeGreaterThanOrEqual(2);

  // Two merge units with every required category available and no gap or follow-up. Like every
  // member they carry the builder's shared findings, so they still have a required record.
  const merges = render.records.flatMap((record, index) =>
    record.assessment?.verdict === 'merge' && units[index].ecosystem === 'npm' ? [index] : [],
  );
  const childMerges = merges.filter((index) => units[index].members[0].name.startsWith('child-'));
  expect(childMerges).toHaveLength(2);
  for (const index of childMerges) {
    expect(render.records[index].assessment?.followups ?? []).toHaveLength(0);
    expect(render.coverage.policyProvenance.assessments.units[index].gaps).toEqual([]);
  }

  // 142 follow-ups: one each for 126 units, a second for 16; every one is rendered.
  const perUnit = render.records.map((record) => record.assessment?.followups.length ?? 0);
  expect(perUnit.filter((count) => count > 0)).toHaveLength(126);
  expect(perUnit.filter((count) => count === 2)).toHaveLength(16);
  // Each unit's follow-ups sit under its exact names, as one line or as nested lines in record
  // order, with the model text unchanged. Exact lines matter: a second follow-up's text starts
  // with the first's, so a containment check could not tell whether the first was rendered.
  const section = followupSectionOf(body).split('\n');
  let followupUnits = 0;
  let followupCount = 0;
  for (const [index, record] of render.records.entries()) {
    const followups = record.assessment?.followups ?? [];
    if (!followups.length) continue;
    followupUnits++;
    followupCount += followups.length;
    const names = unitNames(render, units[index]);
    const block =
      followups.length === 1
        ? [`- ${names}: ${renderedText(followups[0].description)} `]
        : [
            `- ${names}:`,
            ...followups.map((followup) => `  - ${renderedText(followup.description)} `),
          ];
    const start = section.indexOf(block[0]);
    expect(start, names).toBeGreaterThanOrEqual(0);
    expect(section.lastIndexOf(block[0]), names).toBe(start);
    expect(section.slice(start, start + block.length), names).toEqual(block);
  }
  expect(followupUnits).toBe(126);
  expect(followupCount).toBe(142);

  // Every assessed unit's gap names its member, same-named members by their own qualifier.
  const gaps = assessedGapsOf(render);
  expect(new Set(gaps.map(({ unit }) => unit.id)).size).toBe(126);
  for (const { link, member } of gaps) {
    const line = gapLinesOf(body).find((entry) => hasGap(entry, link));
    expect(line, gapKey(link)).toBeDefined();
    expect(
      entryPattern(render, member).test(line!.slice(2, line!.indexOf(': '))),
      member.name,
    ).toBe(true);
  }

  // Every finding names its member on a finding line, for unresolved units as well as assessed.
  const findings = units.flatMap((unit) => unit.findings);
  expect(findings).toHaveLength(packet.findings.length);
  expect(findings.length).toBeGreaterThan(0);
  for (const finding of findings) {
    const member = units.flatMap((unit) => unit.members).find((m) => m.id === finding.memberId)!;
    const entry = entryPattern(render, member);
    expect(
      lines.some((line) => statesFinding(line, finding) && entry.test(namesPart(line))),
      member.name,
    ).toBe(true);
  }

  // The checked-none-found lines name each checked member once, and the counts are right.
  expectCheckedLines(render, body);
  const assessedCount = render.records.filter((entry) => entry.state.state === 'assessed').length;
  expect(assessedCount).toBe(212 - 82);
  expect(coverageSectionOf(body)).toContain(coverageCount(render));
});

/**
 * Replay 3 of the #412 link and finding compaction revision (SPEC-comment-experience.md, item 3):
 * 139 follow-ups of about 125 characters, about 70 finding lines, no unresolved unit, and every
 * case its checks need, shaped as the real collectors emit them (tests/parity/replay-shape.ts).
 * 62 members and two same-named copies are 64 follow-up units: 11 with three, the rest with two.
 */
const REPLAY_3 = Object.freeze({ members: 62, children: 64, followups: 139 });

function replayFollowupText(index: number, name: string) {
  return `Confirm the recorded evidence gap for ${name} (unit ${index}) with a fresh lookup, then rerun the dependency review before merging.`;
}

let replayShape: ReturnType<typeof renderLargeInventory> | undefined;
/** The replay-shaped fixture, built once: Tasks 2 and 3 of #412 check the same render. */
function renderReplayShape() {
  replayShape ??= renderLargeInventory({
    members: REPLAY_3.members,
    followups: REPLAY_3.children,
    followupsPerUnit: (memberIndex) => (memberIndex < 11 ? 3 : 2),
    followupText: replayFollowupText,
    replayShape: true,
  });
  return replayShape;
}

type ReplayRender = Awaited<ReturnType<typeof renderReplayShape>>;
type Citation = { kind: string; side: 'base' | 'head' | null };

/** The table kinds of spec item 2, which no finding or follow-up can cite (schema.ts, M1). */
const UNCITABLE_KINDS = ['comparison', 'dependabot', 'file-list'];
const SIDED_KINDS = ['file', 'release', 'metadata'];

/** Each kind and side a source supports for a member: a file's revision, an upstream subject's side. */
function citationsOf(packet: ReplayRender['packet'], sourceId: string, memberId: string) {
  const source = packet.sources.find((item) => item.id === sourceId)!;
  const p = source.provenance;
  if (p.kind === 'file' && p.revision !== 'context')
    return [{ kind: source.kind, side: p.revision } as Citation];
  if (p.kind !== 'upstream') throw new Error(`unexpected provenance ${p.kind}`);
  return p.subjects
    .filter((subject) => subject.memberId === memberId)
    .map((subject) => ({ kind: source.kind, side: subject.side }) as Citation);
}

/**
 * The side a finding line labels a citation by: the proposed side when the source names it for the
 * member, since its link is then the proposed document, else the base side.
 */
function findingSideOf(packet: ReplayRender['packet'], sourceId: string, memberId: string) {
  const sides = citationsOf(packet, sourceId, memberId).map((citation) => citation.side);
  return sides.includes('head') ? ('head' as const) : ('base' as const);
}

function followupReferencesOf(render: ReplayRender['render']) {
  return render.records.flatMap(
    (record) => record.assessment?.followups.flatMap((followup) => followup.references) ?? [],
  );
}

function findingKey(finding: ReplayRender['packet']['findings'][number]) {
  return JSON.stringify([
    finding.kind,
    finding.rationale,
    'applicability' in finding ? (finding.applicability ?? null) : null,
    'severity' in finding ? (finding.severity ?? null) : null,
  ]);
}

test('the replay-shaped fixture matches replay 3 and names every required record', async () => {
  const { packet, body, summary, lines, render } = await renderReplayShape();
  const units = render.coverage.inventory.units;

  // The normal comment, with no unresolved unit, as replay 3 rendered.
  expect(summary).toBeUndefined();
  expect(body).not.toContain('## Decision digest');
  expect(body.length).toBeLessThanOrEqual(limit('comment.maxBodyCodeUnits'));
  expect(unresolvedOf(render)).toHaveLength(0);

  // Replay 3's follow-ups: 139 on 64 units, a median of about 125 characters.
  const followups = render.records.flatMap((record) => record.assessment?.followups ?? []);
  expect(followups).toHaveLength(REPLAY_3.followups);
  const lengths = followups.map((followup) => followup.description.length).sort((a, b) => a - b);
  const median = lengths[Math.floor(lengths.length / 2)];
  expect(median).toBeGreaterThanOrEqual(115);
  expect(median).toBeLessThanOrEqual(135);
  // Each unit's follow-ups open its exact names, as one line or as nested lines in record order.
  const section = followupSectionOf(body).split('\n');
  let followupUnits = 0;
  for (const [index, record] of render.records.entries()) {
    const own = record.assessment?.followups ?? [];
    if (!own.length) continue;
    followupUnits++;
    const names = unitNames(render, units[index]);
    const block =
      own.length === 1
        ? [`- ${names}: ${renderedText(own[0].description)} `]
        : [`- ${names}:`, ...own.map((item) => `  - ${renderedText(item.description)} `)];
    const start = section.findIndex((line) => line.startsWith(block[0]));
    expect(start, names).toBeGreaterThanOrEqual(0);
    section
      .slice(start, start + block.length)
      .forEach((line, offset) => expect(line.startsWith(block[offset]), names).toBe(true));
  }
  expect(followupUnits).toBe(REPLAY_3.children);

  // About 70 finding lines on the base revision, which kept findings whose citations differ
  // apart; most of them differ from another only by a citation.
  const baseLines = new Map<string, string>();
  for (const finding of packet.findings)
    baseLines.set(
      JSON.stringify([
        findingKey(finding),
        ...finding.references.map((id) => citationKey(packet, id)),
      ]),
      findingKey(finding),
    );
  expect(baseLines.size).toBeGreaterThanOrEqual(60);
  expect(baseLines.size).toBeLessThanOrEqual(80);
  const sentences = [...baseLines.values()];
  const repeated = sentences.filter((key) => sentences.indexOf(key) !== sentences.lastIndexOf(key));
  expect(repeated.length * 2).toBeGreaterThan(baseLines.size);
  // Every finding names its member on a finding line.
  for (const finding of packet.findings) {
    const member = units.flatMap((unit) => unit.members).find((m) => m.id === finding.memberId)!;
    const entry = entryPattern(render, member);
    expect(
      lines.some((line) => statesFinding(line, finding) && entry.test(namesPart(line))),
      member.name,
    ).toBe(true);
  }
});

test('the replay-shaped fixture holds every case the link and finding checks need', async () => {
  const { REPLAY_CASES, REPLAY_CONTEXT_PATH, REPLAY_RISK_RATIONALE } =
    await import('../tests/parity/replay-shape.js');
  const { packet, body, render } = await renderReplayShape();
  const childId = (index: number) =>
    packet.changes.find((change) => changeName(change) === `child-${index}` && change.from)!.id;
  const findingsOf = (index: number) =>
    packet.findings.filter((finding) => finding.memberId === childId(index));
  const keysOf = (finding: (typeof packet.findings)[number]) =>
    finding.references.map((id) => citationKey(packet, id)).sort();

  // Pairs that differ in exactly one of kind, rationale, applicability, or severity, and in
  // their citations.
  const fields = (finding: (typeof packet.findings)[number]) => JSON.parse(findingKey(finding));
  const risk = (index: number) =>
    findingsOf(index).find((finding) => finding.rationale === REPLAY_RISK_RATIONALE)!;
  const releaseMetadata = (index: number) =>
    findingsOf(index).find((finding) => finding.kind === 'releaseMetadata')!;
  const pairs = [
    [risk(REPLAY_CASES.vulnerability), risk(REPLAY_CASES.severity), 3],
    [risk(REPLAY_CASES.vulnerability), risk(REPLAY_CASES.applicability), 2],
    [risk(REPLAY_CASES.vulnerability), risk(REPLAY_CASES.kind), 0],
    [releaseMetadata(REPLAY_CASES.rangeRelease), releaseMetadata(REPLAY_CASES.rationale), 1],
  ] as const;
  for (const [a, b, field] of pairs) {
    expect(a, `pair on field ${field}`).toBeDefined();
    expect(b, `pair on field ${field}`).toBeDefined();
    const [x, y] = [fields(a), fields(b)];
    const differing = x.flatMap((value: unknown, i: number) => (value === y[i] ? [] : [i]));
    expect(differing, `pair on field ${field}`).toEqual([field]);
    expect(keysOf(a), `pair on field ${field}`).not.toEqual(keysOf(b));
  }

  // A member with two findings in one group, with different citations.
  const twice = findingsOf(REPLAY_CASES.twoFindings).filter(
    (finding) => finding.kind === 'releaseMetadata',
  );
  expect(twice).toHaveLength(2);
  expect(findingKey(twice[0])).toBe(findingKey(twice[1]));
  expect(keysOf(twice[0])).not.toEqual(keysOf(twice[1]));

  // A group of several members with a citation every member cites.
  const groups = new Map<string, (typeof packet.findings)[number][]>();
  for (const finding of packet.findings)
    groups.set(findingKey(finding), [...(groups.get(findingKey(finding)) ?? []), finding]);
  const shared = [...groups.values()].filter((group) => {
    if (new Set(group.map((finding) => finding.memberId)).size < 2) return false;
    return group[0].references.some((id) =>
      group.every((finding) => finding.references.includes(id)),
    );
  });
  expect(shared.length, 'a group shares a citation').toBeGreaterThan(0);

  // Every citable table kind, both sides of file, release, and metadata, and an advisory, from
  // a finding line or a follow-up; the uncitable kinds from none.
  const cited: Citation[] = [
    ...packet.findings.flatMap((finding) =>
      // The side each finding citation renders with.
      finding.references.map((id) => ({
        kind: citationsOf(packet, id, finding.memberId)[0].kind,
        side: findingSideOf(packet, id, finding.memberId),
      })),
    ),
    ...followupReferencesOf(render).flatMap((reference) =>
      reference.kind === 'source'
        ? citationsOf(packet, reference.sourceId, reference.memberId).filter(
            (citation) => citation.side === reference.side,
          )
        : [],
    ),
  ];
  const keys = new Set(
    cited.map(({ kind, side }) => (SIDED_KINDS.includes(kind) ? `${kind}:${side}` : kind)),
  );
  expect([...keys].sort()).toEqual(
    [
      'file:base',
      'file:head',
      'release:base',
      'release:head',
      'metadata:base',
      'metadata:head',
      'compare',
      'install-script',
      'publishTime',
      'deprecation',
      'trust',
      'publisher',
      'advisory',
      'malware',
    ].sort(),
  );
  for (const kind of UNCITABLE_KINDS) expect(keys.has(kind), kind).toBe(false);

  // A repository-context citation, rendered with its path.
  const contexts = followupReferencesOf(render).filter((reference) => reference.kind === 'context');
  expect(contexts.map((reference) => reference.path)).toContain(REPLAY_CONTEXT_PATH);
  expect(followupSectionOf(body)).toContain(REPLAY_CONTEXT_PATH);
});

/** The label table of the #412 link and finding compaction revision, item 2: base, then proposed. */
const SPEC_LABELS: Readonly<Record<string, string | readonly [string, string] | null>> = {
  file: ['base file', 'proposed file'],
  'file-list': 'file list',
  comparison: 'dependency comparison',
  dependabot: 'Dependabot description',
  release: ['base release', 'proposed release'],
  compare: 'upstream comparison',
  metadata: ['base metadata', 'proposed metadata'],
  'install-script': 'install scripts',
  publishTime: 'publication time',
  deprecation: 'deprecation',
  trust: 'trust',
  publisher: 'publisher',
  // The advisory or malware record title, unchanged.
  advisory: null,
  malware: null,
};

/** A source title as the renderer writes it (sourceTitle in reporting.ts). */
function renderedTitle(title: string) {
  return renderedText(title.replaceAll('publishTime', 'publication time'));
}

/** A citation in a finding line or follow-up, as item 2's table labels it. */
function expectedCitation(
  packet: ReplayRender['packet'],
  reference:
    | { kind: 'source'; sourceId: string; side: 'base' | 'head' }
    | { kind: 'context'; path: string },
) {
  if (reference.kind === 'context') return `Repository context: ${renderedText(reference.path)}`;
  const source = packet.sources.find((item) => item.id === reference.sourceId)!;
  const entry = SPEC_LABELS[source.kind];
  const p = source.provenance;
  if (p.kind === 'file')
    return (entry as readonly [string, string])[reference.side === 'base' ? 0 : 1];
  if (p.kind !== 'upstream') throw new Error(`unexpected provenance ${p.kind}`);
  const label =
    entry === null
      ? renderedTitle(p.title)
      : typeof entry === 'string'
        ? entry
        : entry[reference.side === 'base' ? 0 : 1];
  return `[${label}](<${new URL(p.url).href}>)`;
}

test('labels each finding citation by its source kind and side', async () => {
  const { packet, lines, render } = await renderReplayShape();
  const units = render.coverage.inventory.units;
  for (const finding of packet.findings) {
    const member = units.flatMap((unit) => unit.members).find((m) => m.id === finding.memberId)!;
    const entry = entryPattern(render, member);
    // The finding's line names its member and shows every one of its citations.
    const citations = finding.references.map((id) =>
      expectedCitation(packet, {
        kind: 'source',
        sourceId: id,
        side: findingSideOf(packet, id, finding.memberId),
      }),
    );
    expect(
      lines.some(
        (line) =>
          statesFinding(line, finding) &&
          entry.test(namesPart(line)) &&
          citations.every((citation) => line.includes(citation)),
      ),
      `${member.name}: ${citations.join(' ')}`,
    ).toBe(true);
  }
});

test('labels each follow-up citation by its source kind and side', async () => {
  const { packet, body, render } = await renderReplayShape();
  const units = render.coverage.inventory.units;
  const section = followupSectionOf(body).split('\n');
  let checked = 0;
  for (const [index, record] of render.records.entries()) {
    const own = record.assessment?.followups ?? [];
    if (!own.length) continue;
    const names = unitNames(render, units[index]);
    const text = own.map(
      (followup) =>
        `${renderedText(followup.description)} ${followup.references.map((reference) => expectedCitation(packet, reference)).join(' ')}`,
    );
    const block =
      own.length === 1
        ? [`- ${names}: ${text[0]}`]
        : [`- ${names}:`, ...text.map((item) => `  - ${item}`)];
    const start = section.indexOf(block[0]);
    expect(start, names).toBeGreaterThanOrEqual(0);
    expect(section.slice(start, start + block.length), names).toEqual(block);
    checked += own.length;
  }
  expect(checked).toBe(REPLAY_3.followups);
});

test('keeps source titles other than advisory and malware out of finding lines and follow-ups', async () => {
  const { packet, body, lines } = await renderReplayShape();
  const rendered = [...lines, ...followupSectionOf(body).split('\n')].join('\n');
  const titles = new Set(
    packet.sources.flatMap((source) =>
      source.provenance.kind === 'upstream' && SPEC_LABELS[source.kind] !== null
        ? [renderedTitle(source.provenance.title)]
        : [],
    ),
  );
  expect(titles.size).toBeGreaterThan(0);
  for (const title of titles) expect(rendered, title).not.toContain(`[${title}](<`);
  expect(rendered).not.toContain('repository file evidence');
});

test('labels every source kind as the link compaction table gives', async () => {
  const { citationLabel } = await import('./reporting.js');
  for (const [kind, entry] of Object.entries(SPEC_LABELS))
    for (const side of ['base', 'head'] as const)
      expect(
        citationLabel(kind as ReviewPacket['sources'][number]['kind'], side),
        `${kind} ${side}`,
      ).toBe(
        entry === null ? null : typeof entry === 'string' ? entry : entry[side === 'base' ? 0 : 1],
      );
});

test('keeps source titles on Package assessments reason citations', async () => {
  const { analysisScenario, analysisDocument } = await import('../tests/parity/analysis.js');
  const { preparedSnapshot } = await import('./analysis/contract.js');
  const { analyzeDecisionUnits } = await import('./analysis/batches.js');
  const { analyzeMistralBatch } = await import('./analysis/mistral.js');
  const { input, scenario } = await analysisScenario();
  const cited: { title: string; url: string }[] = [];
  const analysis = await analyzeDecisionUnits(
    {
      ...input,
      config: parseReviewConfig(
        JSON.stringify({ version: 1, analysis: { provider: 'mistral', model: 'synthetic-model' } }),
      ),
    },
    { apiKey: 'test', deadlineMs: 700_000 },
    {
      now: () => 0,
      analyze: (batch, options) =>
        analyzeMistralBatch(batch, options, {
          now: () => 0,
          fetch: async () => {
            const snapshot = preparedSnapshot(batch)!;
            const document = analysisDocument(batch);
            // Each assessment's reason cites its first member's proposed publication time.
            for (const assessment of document.assessments) {
              const unit = snapshot.units.find((item) => item.alias === assessment.unitId)!;
              const member = snapshot.members.find(
                (entry) => entry.id === unit.value.members[0].id,
              )!;
              const source = snapshot.sources.find(
                (entry) =>
                  member.value.evidence.publishTime?.sourceIds.includes(entry.id) &&
                  entry.value.provenance.kind === 'upstream' &&
                  entry.value.provenance.subjects.some(
                    (subject) => subject.memberId === member.id && subject.side === 'head',
                  ),
              );
              if (!source || source.value.provenance.kind !== 'upstream') continue;
              cited.push(source.value.provenance);
              assessment.reason.references.push({
                kind: 'source',
                sourceId: source.alias,
                memberId: member.alias,
                side: 'head',
                category: 'publishTime',
              });
            }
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
        }),
    },
  );
  if (!analysis.ok) throw new Error('analysis fixture failed');
  const result = renderDecisionBrief({
    binding: input.inventory.packet.binding,
    generatedAt: '2026-11-08T00:00:00.000Z',
    coverage: analysis.coverage,
    records: analysis.records,
    analysisUnavailable: analysis.analysisUnavailable,
    signalAttempts: scenario.result.attempts,
    unavailableStages: [],
    signalBinding: scenario.result.binding,
  });
  if (!result.ok) throw new Error('render failed');
  const assessments = result.body.split('## Package assessments')[1].split('\n## ')[0];
  expect(cited.length).toBeGreaterThan(0);
  for (const { title, url } of cited)
    expect(assessments).toContain(`[${renderedTitle(title)}](<${new URL(url).href}>)`);
  expect(assessments).not.toContain('[publication time](<');
});

test('keeps source titles on Reasons-not-to-merge citations', async () => {
  const { analysisScenario, analysisDocument } = await import('../tests/parity/analysis.js');
  const { preparedSnapshot } = await import('./analysis/contract.js');
  const { analyzeDecisionUnits } = await import('./analysis/batches.js');
  const { analyzeMistralBatch } = await import('./analysis/mistral.js');
  const { input, scenario } = await analysisScenario({ mode: 'malware' });
  const cited: { title: string; url: string }[] = [];
  const analysis = await analyzeDecisionUnits(
    {
      ...input,
      config: parseReviewConfig(
        JSON.stringify({ version: 1, analysis: { provider: 'mistral', model: 'synthetic-model' } }),
      ),
    },
    { apiKey: 'test', deadlineMs: 700_000 },
    {
      now: () => 0,
      analyze: (batch, options) =>
        analyzeMistralBatch(batch, options, {
          now: () => 0,
          fetch: async () => {
            const snapshot = preparedSnapshot(batch)!;
            const document = analysisDocument(batch);
            // Each blocker also cites its member's proposed publication time, a non-advisory source.
            for (const assessment of document.assessments)
              for (const blocker of assessment.blockers) {
                const claim = blocker.evidence[0] as { references: { memberId: string }[] };
                const member = snapshot.members.find(
                  (m) => m.alias === claim.references[0].memberId,
                )!;
                const source = snapshot.sources.find(
                  (entry) =>
                    entry.value.kind === 'publishTime' &&
                    member.value.evidence.publishTime?.sourceIds.includes(entry.id) &&
                    entry.value.provenance.kind === 'upstream' &&
                    entry.value.provenance.subjects.some(
                      (subject) => subject.memberId === member.id && subject.side === 'head',
                    ),
                )!;
                if (source.value.provenance.kind !== 'upstream') throw new Error('fixture source');
                cited.push(source.value.provenance);
                claim.references.push({
                  kind: 'source',
                  sourceId: source.alias,
                  memberId: member.alias,
                  side: 'head',
                  category: 'publishTime',
                } as never);
              }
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
        }),
    },
  );
  if (!analysis.ok) throw new Error('analysis fixture failed');
  const result = renderDecisionBrief({
    binding: input.inventory.packet.binding,
    generatedAt: '2026-11-08T00:00:00.000Z',
    coverage: analysis.coverage,
    records: analysis.records,
    analysisUnavailable: analysis.analysisUnavailable,
    signalAttempts: scenario.result.attempts,
    unavailableStages: [],
    signalBinding: scenario.result.binding,
  });
  if (!result.ok) throw new Error('render failed');
  const reasons = result.body.split('## Reasons not to merge')[1].split('\n## ')[0];
  expect(cited.length).toBeGreaterThan(0);
  for (const { title, url } of cited)
    expect(reasons).toContain(`[${renderedTitle(title)}](<${new URL(url).href}>)`);
  expect(reasons).not.toContain('[publication time](<');
});

/** A finding's sentence as its line renders it, after the names and without citations. */
function findingSentence(finding: ReplayRender['packet']['findings'][number]) {
  const readable = (value: string) =>
    renderedText(
      value
        .replace(
          /([a-z])([A-Z])/gu,
          (_, lower: string, upper: string) => `${lower} ${upper.toLowerCase()}`,
        )
        .replaceAll('_', ' '),
    );
  if (isReleaseAge(finding)) return ' — release age: older than the 1-day minimum.';
  const applicability = 'applicability' in finding ? readable(finding.applicability) : '';
  const severity = 'severity' in finding && finding.severity ? renderedText(finding.severity) : '';
  return ` — ${readable(finding.kind)}: ${renderedText(finding.rationale)} ${applicability} ${severity}`.trimEnd();
}

/** A finding line's sentence, without the citations that end it. */
function uncitedTail(line: string) {
  return tailOf(line).replace(CITATION, '').trimEnd();
}

test('labels a finding citation of a source naming both sides by its proposed side', async () => {
  const { REPLAY_RANGED_RATIONALE } = await import('../tests/parity/replay-shape.js');
  const { packet, lines } = await renderReplayShape();
  const finding = packet.findings.find((item) => item.rationale === REPLAY_RANGED_RATIONALE)!;
  expect(finding).toBeDefined();
  const source = packet.sources.find((item) => item.id === finding.references[0])!;
  if (source.provenance.kind !== 'upstream') throw new Error('ranged release provenance');
  expect(source.kind).toBe('release');
  const sides = source.provenance.subjects
    .filter((subject) => subject.memberId === finding.memberId)
    .map((subject) => subject.side);
  expect(sides).toEqual(['base', 'head']);
  const line = lines.find((item) => item.includes(`: ${renderedText(REPLAY_RANGED_RATIONALE)}`))!;
  expect(line).toContain(`[proposed release](<${new URL(source.provenance.url).href}>)`);
  expect(line).not.toContain('base release');
});

test('merges findings that differ only by citation into one line', async () => {
  const { packet, lines } = await renderReplayShape();
  const sentences = lines.map(uncitedTail);
  expect(new Set(sentences).size, 'one line per sentence').toBe(lines.length);
  expect(new Set(sentences)).toEqual(new Set(packet.findings.map(findingSentence)));
});

test("keeps each member's own citations on a merged finding line", async () => {
  const { packet, lines, render } = await renderReplayShape();
  const members = render.coverage.inventory.units.flatMap((unit) => unit.members);
  const findings = new Map<string, (typeof packet.findings)[number][]>();
  for (const finding of packet.findings) {
    const key = JSON.stringify([finding.memberId, findingSentence(finding)]);
    findings.set(key, [...(findings.get(key) ?? []), finding]);
  }
  expect(
    [...findings.values()].some((own) => own.length > 1),
    'a member with two findings',
  ).toBe(true);
  for (const own of findings.values()) {
    const member = members.find((item) => item.id === own[0].memberId)!;
    const line = lines.find((item) => uncitedTail(item) === findingSentence(own[0]))!;
    expect(line, member.name).toBeDefined();
    const groups = memberGroupsOf(line).filter((group) =>
      entryPattern(render, member).test(group.names),
    );
    expect(groups, `${member.name} in one group`).toHaveLength(1);
    const expected = [
      ...new Set(
        own.flatMap((finding) =>
          finding.references.map((id) =>
            expectedCitation(packet, {
              kind: 'source',
              sourceId: id,
              side: findingSideOf(packet, id, finding.memberId),
            }),
          ),
        ),
      ),
    ].sort();
    expect([...groups[0].citations, ...sharedCitationsOf(line)].sort(), member.name).toEqual(
      expected,
    );
  }
  // Members whose citations are identical are listed together.
  for (const line of lines) {
    const groups = memberGroupsOf(line);
    expect(new Set(groups.map((group) => JSON.stringify(group.citations))).size, line).toBe(
      groups.length,
    );
  }
});

test('ends a merged finding line with the citations every member shares, once', async () => {
  const { REPLAY_SHARED_RATIONALE } = await import('../tests/parity/replay-shape.js');
  const { packet, lines } = await renderReplayShape();
  const findings = packet.findings.filter(
    (finding) => finding.rationale === REPLAY_SHARED_RATIONALE,
  );
  expect(new Set(findings.map((finding) => finding.memberId)).size).toBe(2);
  const sharedIds = findings[0].references.filter((id) =>
    findings.every((finding) => finding.references.includes(id)),
  );
  expect(sharedIds).toHaveLength(1);
  const shared = expectedCitation(packet, {
    kind: 'source',
    sourceId: sharedIds[0],
    side: findingSideOf(packet, sharedIds[0], findings[0].memberId),
  });
  const line = lines.find((item) => item.includes(`: ${renderedText(REPLAY_SHARED_RATIONALE)}`))!;
  expect(memberGroupsOf(line)).toHaveLength(2);
  expect(sharedCitationsOf(line)).toEqual([shared]);
  expect(line.split(shared)).toHaveLength(2);
  // On every line, a shared citation appears only at its end.
  for (const item of lines)
    for (const citation of sharedCitationsOf(item))
      expect(
        memberGroupsOf(item).flatMap((group) => group.citations),
        item,
      ).not.toContain(citation);
});

test('renders the checked lines after the coverage counts and before the finding lines', async () => {
  const { body } = await renderLargeInventory();
  const lines = unfolded(coverageSectionOf(body));
  const counts = lines.findIndex((line) => /^\d+ changed updates?: /u.test(line));
  expect(counts, 'the coverage counts open the section').toBe(0);
  const checked = checkedLinesOf(body).map((line) => lines.indexOf(line));
  expect(checked.length, 'fixture has checked lines').toBeGreaterThan(0);
  for (const index of checked) expect(index).toBeGreaterThan(counts);
  const findings = lines.flatMap((line, index) => (line.includes(' — ') ? [index] : []));
  expect(findings.length, 'fixture has finding lines').toBeGreaterThan(0);
  expect(Math.max(...checked)).toBeLessThan(Math.min(...findings));
});

test('the checked-state fixture names each checked member once and names the partial finding', async () => {
  // Index 7 in the base packet's child order is child-0 at 2.0.0, the malware scenario's
  // target; the validated packet orders children differently, so the member is looked up below.
  const CHILD0_AT_2_0_0 = 7;
  const { packet, body, render } = await renderLargeInventory({
    mode: 'malware',
    evidence: (memberIndex, category, current) =>
      memberIndex === CHILD0_AT_2_0_0 && category === 'malware' && current
        ? { status: 'partial', reasons: ['budget'], sourceIds: current.sourceIds }
        : null,
  });
  expect(body.length).toBeLessThanOrEqual(limit('comment.maxBodyCodeUnits'));

  const partialLinks = render.coverage.inventory.units.flatMap((unit) =>
    unit.evidenceLinks.filter((link) => link.status === 'partial'),
  );
  expect(partialLinks.map((link) => link.category)).toEqual(['malware']);
  const [partialLink] = partialLinks;
  const member = render.coverage.inventory.units
    .flatMap((unit) => unit.members)
    .find((entry) => entry.id === partialLink.memberId)!;
  expect(member.name).toBe('child-0');
  expect(member.proposedVersion ?? member.currentVersion).toBe('2.0.0');
  const child0 = { id: member.id };

  expectCheckedLines(render, body);
  for (const category of REQUIRED_CATEGORIES) {
    expect(expectedCheckedNoneFound(render, category).length, category).toBeGreaterThan(0);
    expect(checkedLinesFor(body, categoryLabel(category)).length, category).toBeGreaterThan(0);
  }
  // child-0 at 2.0.0 is the malware target; that copy is not on the malware checked line.
  expect(
    checkedLinesFor(body, 'malware').some((line) =>
      entryPattern(render, member).test(checkedNamesOf(line)),
    ),
  ).toBe(false);

  const malwareFindings = packet.findings.filter(
    (finding) => finding.kind === 'malware' && finding.memberId === child0.id,
  );
  expect(malwareFindings.length).toBeGreaterThan(0);
  // Another child-0 copy (1.0.0) exists, so the Reasons not to merge line must qualify this one.
  const holds = body
    .split('## Reasons not to merge')[1]
    .split('\n## ')[0]
    .split('\n')
    .filter((line) => line.startsWith('- '));
  for (const finding of malwareFindings) {
    const line = holds.find((entry) => entry.includes(`: ${finding.rationale}`));
    expect(line, finding.rationale).toBeDefined();
    const label = line!.slice(2, line!.indexOf(`: ${finding.rationale}`));
    expect(label).toMatch(/ \(npm, .*, 2\.0\.0\)$/u);
    expect(entryPattern(render, member).test(label), label).toBe(true);
  }
  const gap = gapLinesOf(body).find((line) =>
    hasGap(line, { category: 'malware', status: 'partial', reasons: ['budget'] }),
  );
  expect(gap).toBeDefined();
  expect(entryPattern(render, member).test(gap!.slice(2, gap!.indexOf(': ')))).toBe(true);
});

test('the irreducible boundary is a full review larger than the step summary', async () => {
  const { largeInventoryScenario } = await import('../tests/parity/large-inventory.js');
  const render = async (followupText: (index: number, name: string) => string) =>
    renderDecisionBrief(
      (
        await largeInventoryScenario({
          // 124 npm members, 2 nested copies and 2 others: limit:packet.changes changes, units.
          members: 124,
          duplicateNames: 2,
          followups: 124,
          followupsPerUnit: limit('analysis.steps'),
          followupText,
        })
      ).render,
    );
  // At the change cap, every follow-up unit at limit:analysis.steps follow-ups: too long for the
  // comment, it renders as the decision digest with the full review beside it.
  const plain = await render((index, name) =>
    `Follow-up ${index} for ${name}: ${'Confirm the recorded evidence with a fresh lookup. '.repeat(6)}`.slice(
      0,
      270,
    ),
  );
  expect(plain).toMatchObject({ ok: true, summary: expect.any(String) });
  // Follow-ups at the byte cap whose every character escapes to five code units (`&amp;`) make a
  // full review the step summary cannot hold, which is reported as size; W2 maps this to
  // `render-size`, and the prior comment is kept.
  const escaped = await render(
    (index) => `${index} ${'&'.repeat(limit('analysis.followupBytes') - String(index).length - 1)}`,
  );
  expect(escaped).toMatchObject({ ok: false, category: 'size' });
});

test.each([
  ['2026-11-21T00:10:01Z', '00:11'],
  ['2026-11-21T00:10:00Z', '00:10'],
  ['2026-11-21T09:04:30Z', '09:05'],
  ['2026-11-21T23:59:30Z', '00:00'],
] as const)('a rerun gap with retry time %s says to rerun after %s UTC', (retryAfter, shown) => {
  for (const reasons of [
    ['rate_limit'],
    ['timeout'],
    ['rate_limit', 'timeout'],
  ] as EvidenceReason[][]) {
    const sentence = gap(reasons, undefined, retryAfter);
    expect(sentence, reasons.join(',')).toContain(`Rerun CI after ${shown} UTC.`);
    expect(sentence, reasons.join(',')).not.toContain('Rerun CI later.');
  }
});

test('a gap that cannot be fixed by a rerun never shows a retry time', () => {
  for (const reasons of [['budget'], ['budget', 'rate_limit'], ['missing']] as EvidenceReason[][])
    expect(gap(reasons, undefined, '2026-11-21T00:10:00Z')).not.toMatch(/rerun ci/iu);
  expect(gap(['rate_limit'])).toContain('Rerun CI later.');
});

test('the brief renders the packet retry time and rejects an input that disagrees', async () => {
  const { largeInventoryScenario } = await import('../tests/parity/large-inventory.js');
  const scenario = await largeInventoryScenario({
    members: 93,
    duplicateNames: 2,
    followups: 71,
    evidence: (memberIndex, category) =>
      category === 'vulnerability' && memberIndex === 3
        ? { status: 'unavailable', reasons: ['rate_limit'], sourceIds: [] }
        : null,
  });
  const retryAfter = '2026-11-21T00:10:01Z';
  const packet = { ...scenario.render.coverage.inventory.packet, retryAfter };
  const timed = {
    ...scenario.render,
    retryAfter,
    coverage: {
      ...scenario.render.coverage,
      inventory: { ...scenario.render.coverage.inventory, packet },
    },
  } as typeof scenario.render;
  const result = renderDecisionBrief(timed);
  if (!result.ok) throw new Error(result.category);
  expect(result.body).toContain('Rerun CI after 00:11 UTC.');
  expect(result.body).not.toContain('Rerun CI later.');
  expect(renderDecisionBrief({ ...timed, retryAfter: null })).toEqual({
    ok: false,
    category: 'input',
  });
});

test.each([1, 21])(
  '%i unresolved units in the decision queue also show the retry time',
  async (unresolved) => {
    const { largeInventoryScenario } = await import('../tests/parity/large-inventory.js');
    const scenario = await largeInventoryScenario({
      members: 93,
      duplicateNames: 2,
      unresolved,
      evidence: (_memberIndex, category) =>
        category === 'vulnerability'
          ? { status: 'unavailable', reasons: ['rate_limit'], sourceIds: [] }
          : null,
    });
    const retryAfter = '2026-11-21T00:10:01Z';
    const packet = { ...scenario.render.coverage.inventory.packet, retryAfter };
    const result = renderDecisionBrief({
      ...scenario.render,
      retryAfter,
      coverage: {
        ...scenario.render.coverage,
        inventory: { ...scenario.render.coverage.inventory, packet },
      },
    } as typeof scenario.render);
    if (!result.ok) throw new Error(result.category);
    const queue = queueSectionOf(result.body);
    expect(queue).toContain('Rerun CI after 00:11 UTC.');
    expect(queue).not.toContain('Rerun CI later.');
  },
);

/** A follow-up of exactly limit:analysis.followupBytes ASCII bytes, distinct per unit and index. */
function longFollowup(index: number, name: string) {
  const prefix = `Recheck ${name} (${index}) before merging: `;
  return prefix + 'x'.repeat(limit('analysis.followupBytes') - prefix.length);
}

test('replaces required content too long for the comment with a digest and keeps the full review for the step summary', async () => {
  const { largeInventoryScenario } = await import('../tests/parity/large-inventory.js');
  // limit:analysis.steps follow-ups of limit:analysis.followupBytes on each of 71 units: far more
  // required text than the comment holds, which fitComment can never drop.
  const scenario = await largeInventoryScenario({
    members: 93,
    duplicateNames: 2,
    followups: 71,
    followupsPerUnit: limit('analysis.steps'),
    followupText: longFollowup,
  });
  const result = renderDecisionBrief(scenario.render);
  expect(result.ok).toBe(true);
  if (!result.ok || result.summary === undefined) throw new Error('expected a digest');
  const { body, summary } = result;
  expect(body.length).toBeLessThanOrEqual(limit('comment.maxBodyCodeUnits'));
  expect(Buffer.byteLength(summary)).toBeLessThanOrEqual(limit('github.stepSummary.maxBytes'));
  // The comment keeps the decision and one line per unit, each with its counts.
  expect(body).toMatch(/^<!-- dependabot-intelligent-review -->\n/u);
  expect(body).toContain('**Recommendation:**');
  expect(body).toContain('**Next action:**');
  expect(body).not.toContain('## Non-blocking follow-ups');
  const units = scenario.render.coverage.inventory.units;
  const lines = body.split('```text\n')[1].split('\n```')[0].split('\n');
  expect(lines).toHaveLength(units.length);
  const records = scenario.render.records;
  const counted = lines.reduce(
    (total, line) => total + Number(/; (\d+) follow-ups?;/u.exec(line)?.[1]),
    0,
  );
  const followups = records.reduce(
    (total, record) => total + (record.assessment?.followups.length ?? 0),
    0,
  );
  expect(followups).toBe(71 * limit('analysis.steps'));
  // Each line counts its unit's follow-ups and, for an assessed unit, its evidence gaps: the
  // lines together count exactly those, no more.
  const assessed = scenario.render.coverage.policyProvenance.assessments.units;
  const gaps = records.reduce(
    (total, record, index) => total + (record.assessment ? assessed[index].gaps.length : 0),
    0,
  );
  expect(gaps).toBeGreaterThan(0);
  expect(counted).toBe(gaps + followups);
  for (const [index, unit] of units.entries())
    expect(lines[index], unit.id).toContain(`${index + 1}. `);
  // The step summary holds every follow-up, unshortened.
  for (const record of records)
    for (const followup of record.assessment?.followups ?? [])
      expect(summary).toContain(renderedText(followup.description));
  expect(summary).toContain('## Non-blocking follow-ups');
});

test('the decision digest at the change cap fits the comment beside the largest head', async () => {
  const changes = limit('packet.changes');
  const { largeInventoryScenario } = await import('../tests/parity/large-inventory.js');
  // A real render at the change cap: every child carries an evidence gap and limit:analysis.steps
  // follow-ups of limit:analysis.followupBytes, far more than the comment holds.
  const scenario = await largeInventoryScenario({
    // The fixture adds an unchanged anchor's two fixed changes beside its children.
    members: changes - 2,
    duplicateNames: 0,
    followups: changes - 2,
    followupsPerUnit: limit('analysis.steps'),
    followupText: longFollowup,
  });
  expect(scenario.render.coverage.inventory.packet.changes).toHaveLength(changes);
  // The longest metadata and attribution the renderer accepts: an owner and repository name at
  // limit:packet.identityBytes, written through every id and link that carries them, and a review
  // digest. The header names no model id; its attribution is the reviewed head and the time.
  const long = (letter: string) => letter.repeat(limit('packet.identityBytes'));
  const fixture = JSON.stringify(scenario.render);
  expect(fixture).toContain('"owner":"example","name":"consumer"');
  expect(fixture).toContain('"role":"transitive"');
  const render = {
    ...(JSON.parse(
      fixture
        // A package that the review names unless the digest counts it.
        .replaceAll('"role":"transitive"', '"role":"unknown"')
        .replaceAll('example', long('o'))
        .replaceAll('consumer', long('n')),
    ) as typeof scenario.render),
    reviewDigest: 'f'.repeat(64),
  };
  // A unit records why it stands alone, which the role decides.
  Object.assign(render.coverage, {
    inventory: formDecisionUnits(render.coverage.inventory.packet),
  });
  const result = renderDecisionBrief(render);
  if (!result.ok || result.summary === undefined)
    throw new Error(`expected a digest: ${JSON.stringify(result)}`);
  const { body } = result;
  expect(body.length).toBeLessThanOrEqual(limit('comment.maxBodyCodeUnits'));
  expect(body).toContain(`# Dependabot review: ${long('o')}/${long('n')} PR `);
  const head = body.slice(0, body.indexOf('\n## Decision digest'));
  // The next action is the one header field of untrusted text. Its longest form is the longest
  // remediation or gap action escaped at 5 code units per character (`&amp;`), the heaviest escape
  // the renderer writes, with two recovery sentences, the longest of which is below.
  const prefix = '**Next action:** ';
  const next = head.split('\n').find((line) => line.startsWith(prefix)) ?? '';
  const longestRecovery =
    'Investigate the failed review data or validation, correct the cause, then rerun CI.';
  const nextAction =
    5 * Math.max(limit('packet.textBytes'), limit('analysis.textBytes')) +
    2 * (1 + longestRecovery.length);
  // A hold's action starts with a count and has at most one recovery sentence.
  const holdPrefix = `${limit('packet.findings') + limit('analysis.references') * changes} reasons listed in the step summary: `;
  expect(holdPrefix.length).toBeLessThanOrEqual(1 + longestRecovery.length);
  expect(next.length - prefix.length).toBeGreaterThan(0);
  expect(next.length - prefix.length).toBeLessThanOrEqual(nextAction);
  expect(next).toMatch(/^\*\*Next action:\*\* \d+ updates: [^`]*Listed in the step summary\.$/u);
  // An answered gap's action, for every update at once, is no longer.
  const { PR_579_SHAPE } = await shapes();
  for (const disposition of ['clipped', 'limited', 'unlinked', 'none', 'unsourced'] as const) {
    const answered = await renderLargeInventory({
      ...PR_579_SHAPE,
      members: 3,
      evidence: (...args) => {
        const evidence = PR_579_SHAPE.evidence!(...args);
        return evidence && { ...evidence, disposition };
      },
    });
    const digest = withFollowups(answered.render, ['x'.repeat(limit('comment.maxBodyCodeUnits'))]);
    expect(digest.body).toContain('## Decision digest');
    const action = headerOf(digest.body, prefix)!;
    expect(action).toMatch(/ for 6 updates: .* See the step summary\.$/u);
    expect(
      action.replace('6 updates', `${changes} updates`).length - prefix.length,
    ).toBeLessThanOrEqual(nextAction);
  }
  // No evidence line is longer than one with every change counted in all four groups.
  const evidence = head.split('\n').find((line) => line.startsWith('Required evidence: ')) ?? '';
  const longestEvidence = `Required evidence: Lookups finished, but ${changes} packages have no reviewed notes, ${changes} packages have a version with no reviewed notes, ${changes} packages have notes kept or read only in part, and ${changes} packages have a removed copy with unconfirmed install script details.`;
  expect(evidence.length).toBeGreaterThan(0);
  // The widest line the digest can hold: the last position, the most blockers (every packet
  // finding and every model blocker) and follow-ups (every evidence category of every member, and
  // every model follow-up) one unit can carry, every change in one unit, and an id at the cap made
  // of `<!--`, which is the only text the digest changes.
  const widest = digestLine(changes, {
    unresolved: true,
    blockers: limit('packet.findings') + limit('analysis.references'),
    followups: 8 * changes + limit('analysis.steps'),
    members: changes,
    id: '<!--'.repeat(limit('packet.idCodeUnits') / 4),
  });
  expect(widest).not.toContain('<!--');
  // The rendered head, with its next action widened to that longest form, and a digest of the
  // change cap's widest lines, still fit.
  const digestText = body.slice(head.length, body.indexOf('```text\n') + '```text\n'.length);
  // This fixture is not a hold, so add what a hold's opening adds: the alert's own markup and the
  // longest recommendation.
  const held = await reviewFindings((findingsOf) =>
    Object.assign(findingsOf('child-0')[0], ACTIVE_MALWARE),
  );
  const [, marker, ...quoted] = alertOf(held.body).slice(0, 4);
  const alert = `${marker}\n`.length + quoted.length * '> '.length + '\n'.length;
  const recommendation = head.split('\n').find((line) => line.startsWith('**Recommendation:** '))!;
  const longestRecommendation = quoted[0].slice('> '.length);
  expect(longestRecommendation).toBe(`${HOLD} Analysis is unavailable.`);
  // The fixture's pull number has 2 digits; the largest safe integer has 16.
  const pullDigits = String(Number.MAX_SAFE_INTEGER).length - 2;
  expect(
    head.length -
      (next.length - prefix.length) +
      nextAction -
      evidence.length +
      longestEvidence.length +
      alert -
      recommendation.length +
      longestRecommendation.length +
      pullDigits +
      digestText.length +
      changes * (widest.length + 1) +
      '```'.length,
  ).toBeLessThanOrEqual(limit('comment.maxBodyCodeUnits'));
});
