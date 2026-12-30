import { expect, test, vi } from 'vite-plus/test';
import { limit } from '../../src/limits.js';
import { renderDecisionBrief } from '../../src/reporting.js';
import { largeInventoryScenario, PR_579_SHAPE, PR_590_SHAPE, TWICE_R1 } from './large-inventory.js';

// These tests build a 93-member inventory, some of them twice; that is about 2 s locally and
// several times that on a busy CI runner, so they share the reporting tests' fixed allowance.
vi.setConfig({ testTimeout: limit('tests.largeInventoryRenderTimeoutMs') });

const unavailableVulnerability = () => ({
  status: 'unavailable' as const,
  reasons: ['budget' as const],
  sourceIds: [],
});

function nameOf(change: { to?: unknown; from?: unknown }) {
  const side = (change.to ?? change.from) as { name?: string; action?: string };
  return side.name ?? side.action ?? '';
}

test('builds 93 members plus two same-named nested copies as standalone npm units', async () => {
  const { input, render, packet } = await largeInventoryScenario({
    members: 93,
    duplicateNames: 2,
  });
  // Batched source text is the packet's tightest margin; a wording change that eats it fails here.
  expect(Buffer.byteLength(JSON.stringify(packet))).toBeLessThanOrEqual(
    limit('packet.bytes') - limit('tests.largeInventoryPacketHeadroomBytes'),
  );
  const units = input.inventory.units.filter((unit) => unit.ecosystem === 'npm');
  expect(units).toHaveLength(95);
  expect(units.every((unit) => unit.kind === 'standalone')).toBe(true);
  const counts = new Map<string, number>();
  for (const unit of units) {
    const name = unit.members[0].name;
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  expect([...counts.values()].filter((count) => count === 2)).toHaveLength(2);
  expect(Math.max(...counts.values())).toBe(2);
  // Same-named members differ by version, so the renderer can tell them apart.
  for (const [name, count] of counts) {
    if (count < 2) continue;
    const versions = units
      .filter((unit) => unit.members[0].name === name)
      .map((unit) => unit.members[0].proposedVersion);
    expect(new Set(versions).size, name).toBe(2);
  }
  const result = renderDecisionBrief(render);
  expect(result.ok).toBe(true);
});

test('applies the vulnerability evidence option to every child in the packet', async () => {
  const { packet } = await largeInventoryScenario({
    members: 93,
    duplicateNames: 2,
    evidence: (_index, category) =>
      category === 'vulnerability' ? unavailableVulnerability() : null,
  });
  const children = packet.changes.filter((change) => nameOf(change).startsWith('child-'));
  expect(children).toHaveLength(95);
  for (const change of children)
    expect(change.evidence.vulnerability).toEqual(unavailableVulnerability());
});

// Rendering this shape within the comment limit is the capacity work (A3–A7); here only its inputs.
test('leaves 21 units unresolved', async () => {
  const { render } = await largeInventoryScenario({
    members: 93,
    duplicateNames: 2,
    unresolved: 21,
    followups: 71,
  });
  expect(render.coverage.counts.unresolvedUnits).toBe(21);
  expect(render.records.filter((record) => record.state.state !== 'assessed')).toHaveLength(21);
});

test('gives every member the shared informational findings R1 had', async () => {
  const { packet } = await largeInventoryScenario({ members: 93, duplicateNames: 2 });
  const sources = new Map(packet.sources.map((source) => [source.id, source]));
  const children = packet.changes.filter((change) => nameOf(change).startsWith('child-'));
  for (const change of children) {
    const findings = packet.findings.filter(
      (finding) => finding.memberId === change.id && finding.kind === 'informational',
    );
    expect(findings.length, change.id).toBeGreaterThanOrEqual(1);
    // Shared: each citation is a file source that names many members, as in R1.
    for (const finding of findings)
      for (const id of finding.references)
        expect(sources.get(id)?.memberIds.length ?? 0).toBeGreaterThan(1);
  }
});

test('gives 71 distinct follow-ups of about 150 characters', async () => {
  const { analysis } = await largeInventoryScenario({
    members: 93,
    duplicateNames: 2,
    unresolved: 21,
    followups: 71,
  });
  const texts = analysis.records.flatMap(
    (record) => record.assessment?.followups.map((followup) => followup.description) ?? [],
  );
  expect(texts).toHaveLength(71);
  for (const text of texts) expect(text.length).toBeGreaterThanOrEqual(130);
  for (const text of texts) expect(text.length).toBeLessThanOrEqual(170);
  expect(new Set(texts).size).toBe(71);
});

test('two runs with the same options build identical render inputs', async () => {
  const options = {
    members: 93,
    duplicateNames: 2,
    unresolved: 21,
    followups: 71,
  };
  const first = (await largeInventoryScenario(options)).render;
  const second = (await largeInventoryScenario(options)).render;
  expect(JSON.stringify(second)).toBe(JSON.stringify(first));
});

test('builds twice R1 under raised settings: 210 npm units and 212 changes', async () => {
  // #412: twice the 2026-11-21 R1 recording's 105 units. The packet holds 208 children, two
  // nested same-named copies, and the builder's two other updates; it only fits the change
  // setting raised to its change count and the signal scenario's retained-bytes budget raised.
  const { input, packet } = await largeInventoryScenario({
    members: TWICE_R1.members,
    duplicateNames: 2,
    retainedBytes: TWICE_R1.retainedBytes,
    settings: TWICE_R1.settings,
  });
  expect(packet.changes).toHaveLength(212);
  const units = input.inventory.units.filter((unit) => unit.ecosystem === 'npm');
  expect(units).toHaveLength(210);
  expect(units.every((unit) => unit.kind === 'standalone')).toBe(true);
});

test('a function followupsPerUnit gives the children it picks two follow-ups', async () => {
  // Children 90 to 94 are past the 21 unresolved and inside the 71 with a gap, so each is a
  // merge_with_followups unit: 71 follow-ups plus one more for each of those five.
  const { analysis } = await largeInventoryScenario({
    members: 93,
    duplicateNames: 2,
    unresolved: 21,
    followups: 71,
    followupsPerUnit: (memberIndex) => (memberIndex >= 90 ? 2 : 1),
  });
  const counts = analysis.records.map((record) => record.assessment?.followups.length ?? 0);
  expect(counts.filter((count) => count === 2)).toHaveLength(5);
  expect(counts.reduce((sum, count) => sum + count, 0)).toBe(76);
});

test('the PR #579 shape has direct, transitive, added and removed updates that repeat one gap', async () => {
  const { packet, render } = await largeInventoryScenario(PR_579_SHAPE);
  const roles = packet.changes.map((change) => change.role);
  expect(roles.filter((role) => role === 'direct')).toHaveLength(6);
  expect(roles.filter((role) => role === 'transitive').length).toBeGreaterThan(100);
  expect(packet.changes.filter((change) => !change.from).map(nameOf)).toContain('added');
  expect(packet.changes.filter((change) => !change.to).map(nameOf)).toEqual(['removed']);
  const gaps = packet.changes.filter(
    ({ kind, evidence }) => kind !== 'removal' && evidence.upstream?.status === 'partial',
  );
  expect(gaps.length).toBeGreaterThan(100);
  expect(new Set(gaps.map((change) => String(change.evidence.upstream.reasons))).size).toBe(1);
  const followups = render.records.flatMap((record) => record.assessment?.followups ?? []);
  expect(followups.length).toBeGreaterThan(70);
  expect(render.records.every((record) => record.assessment)).toBe(true);
  expect(render.coverage.inventoryGaps).toEqual([]);
  expect(gaps.filter((change) => change.role === 'direct').map(nameOf)).toEqual(['carrier']);
  const result = renderDecisionBrief(render);
  if (!result.ok) throw new Error(result.category);
  expect(result.body).toContain('**Recommendation:** Merge with follow-ups.');
  expect(result.body).toMatch(/^Required evidence: Lookups finished, but \d+ packages /mu);
  expect(result.body).toMatch(
    /^- `carrier` and \d{3} transitive updates: upstream evidence is partial \(not found, no supported source, details don't match\)/mu,
  );
  expect(result.body).toMatch(
    /^\*\*Next action:\*\* You can merge\. Then read the release notes for `carrier`: this review matched none to the version it checked, or to those of \d{3} transitive updates\. See Non-blocking follow-ups\.$/mu,
  );
});

test('the PR #590 shape is one Action that policy would merge and the model would not', async () => {
  const { packet, render } = await largeInventoryScenario(PR_590_SHAPE);
  expect(packet.changes.map((change) => change.ecosystem)).toEqual(['actions']);
  const [unit] = render.coverage.policyProvenance.assessments.units;
  expect(unit).toMatchObject({ effectiveCeiling: 'merge', gaps: [] });
  expect(unit.releaseAges.map((age) => age.result)).toEqual(['passed']);
  expect(render.records[0].assessment).toMatchObject({ verdict: 'merge_with_followups' });
  const result = renderDecisionBrief(render);
  if (!result.ok) throw new Error(result.category);
  expect(result.body).toContain('Required evidence: Complete.');
});
