import { describe, expect, test } from 'vite-plus/test';
import { analysisDocument, analysisScenario } from '../../tests/parity/analysis.js';
import type { SignalScenarioOptions } from '../../tests/parity/policy-signals.js';
import { validateReviewPacket } from '../schema.js';
import { formDecisionUnits } from '../units.js';
import {
  analysisLimits,
  prepareAnalysisBatch,
  preparedSnapshot,
  receiveAnalysisReply,
  validateAnalysisReply,
  type PreparedAnalysisBatch,
} from './contract.js';
import { parseAssessments } from './validation.js';

/*
 * SPEC-mistral-transport.md, Uncitable Sources Amendment: the request leaves out a failed lookup
 * that an evidence entry already reports, so the model has nothing to cite that validation rejects.
 */

type Entry = { status: string; reasons: string[]; sourceIds: string[] };
type Link = Entry & { memberId: string; category: string };
type Wire = {
  coverage: Record<string, Entry>;
  sources: { id: string; status: string; reasons: string[] }[];
  units: {
    id: string;
    members: { id: string; evidence: Record<string, Entry> }[];
    evidence: Link[];
    policy: {
      rules: { rule: string; evidence?: Link }[];
      gaps: Link[];
      uncheckedSignals: Link[];
    };
  }[];
};
type Scenario = Awaited<ReturnType<typeof analysisScenario>>;
type Packet = Scenario['input']['inventory']['packet'];
type Source = Packet['sources'][number];
type DeepWritable<T> = T extends object ? { -readonly [K in keyof T]: DeepWritable<T[K]> } : T;

const wireOf = (batch: PreparedAnalysisBatch): Wire =>
  JSON.parse(batch.request.messages[1].content);
const facts = ({ status, reasons }: { status: string; reasons: readonly string[] }) => ({
  status,
  reasons: [...reasons],
});

function prepare({ input }: Scenario, packet: Packet = input.inventory.packet, unitIds?: string[]) {
  const inventory = formDecisionUnits(packet);
  return prepareAnalysisBatch({
    ...input,
    inventory,
    unitIds: unitIds ?? inventory.units.map((unit) => unit.id),
    limits: analysisLimits(),
  });
}

function prepared(...args: Parameters<typeof prepare>): PreparedAnalysisBatch {
  const result = prepare(...args);
  if (result.kind !== 'prepared') throw new Error(`preparation: ${JSON.stringify(result)}`);
  return result.batch;
}

/** An edited copy of the scenario's packet that the packet schema accepts. */
function edited(scenario: Scenario, edit: (packet: DeepWritable<Packet>) => void): Packet {
  const packet = structuredClone(scenario.input.inventory.packet) as DeepWritable<Packet>;
  edit(packet);
  const accepted = validateReviewPacket(packet, scenario.scenario.fixture.expected);
  if (!accepted.ok) throw new Error(`fixture packet: ${JSON.stringify(accepted)}`);
  return accepted.packet;
}

/** Turns a source into a failed lookup, as a collector records one. */
function fail(source: DeepWritable<Source>, reason: Source['reasons'][number] = 'timeout') {
  Object.assign(source, {
    status: 'unavailable',
    reasons: [reason],
    provenance: { kind: 'unavailable' },
  });
}

const listing = (packet: Packet, id: string) =>
  packet.changes.filter((change) =>
    Object.values(change.evidence).some((entry) => entry.sourceIds.includes(id)),
  );

const aliasOf = (entries: readonly { id: string; alias: string }[], id: string) =>
  entries.find((entry) => entry.id === id)?.alias;

const VARIANTS: SignalScenarioOptions[] = [
  ...(
    [
      'clean',
      'malware',
      'malware-failed',
      'malware-failed-group',
      'optional-failed',
      'recent',
      'boundary',
      'security-fix',
      'supply',
      'license',
      'deprecated',
      'pypi-provenance',
      'trust-downgrade',
      'artifact-mixed',
      'yanked',
    ] as const
  ).map((mode) => ({ mode })),
  { inventory: { extras: true } },
  { inventory: { missingPyPI: true } },
  { inventory: { declaration: true } },
  { inventory: { failedAdvisoryChild: true } },
];

describe.each(VARIANTS)('the request for %j', (options) => {
  test('lists only sources that the validator accepts', async () => {
    const scenario = await analysisScenario(options);
    const batch = prepared(scenario);
    const wire = wireOf(batch);
    const { packet } = scenario.input.inventory;
    expect(packet.sources.some((source) => source.status === 'unavailable')).toBe(true);

    const entries = [
      ...Object.values(wire.coverage),
      ...wire.units.flatMap((unit) => [
        ...unit.members.flatMap((member) => Object.values(member.evidence)),
        ...unit.evidence,
        ...unit.policy.rules.flatMap((rule) => rule.evidence ?? []),
        ...unit.policy.gaps,
        ...unit.policy.uncheckedSignals,
      ]),
    ];
    const status = new Map(wire.sources.map((source) => [source.id, source.status]));
    for (const id of entries.flatMap((entry) => entry.sourceIds))
      expect(['available', 'partial']).toContain(status.get(id));

    const kept = preparedSnapshot(batch)!.sources.filter(
      ({ value }) => value.status === 'unavailable',
    );
    expect(kept.filter(({ id }) => listing(packet, id).length > 0)).toEqual([]);

    // The side is always given as head: a source of the other version is repaired, not rejected.
    let cited = 0;
    for (const unit of wire.units) {
      const references = unit.members.flatMap((member) =>
        Object.entries(member.evidence).flatMap(([category, entry]) =>
          entry.sourceIds.map((sourceId) => ({
            kind: 'source',
            sourceId,
            memberId: member.id,
            side: 'head',
            category,
          })),
        ),
      );
      for (let i = 0; i < references.length; i += 16) {
        const document = analysisDocument(batch);
        document.assessments.find((row) => row.unitId === unit.id)!.reason.references =
          references.slice(i, i + 16);
        const reply = await receiveAnalysisReply(batch, async () => document);
        expect(validateAnalysisReply(batch, reply).kind).toBe('validated');
      }
      cited += references.length;
    }
    expect(cited).toBeGreaterThan(0);
  });

  test('keeps the status and reasons of every gap', async () => {
    const scenario = await analysisScenario(options);
    const { packet } = scenario.input.inventory;
    const batch = prepared(scenario);
    const snapshot = preparedSnapshot(batch)!;
    const wire = wireOf(batch);

    expect(Object.entries(wire.coverage).map(([name, entry]) => [name, facts(entry)])).toEqual(
      Object.entries(packet.coverage).map(([name, entry]) => [name, facts(entry)]),
    );
    for (const { value: unit, alias } of snapshot.units) {
      const shown = wire.units.find(({ id }) => id === alias)!;
      for (const id of unit.memberIds) {
        const { evidence } = packet.changes.find((change) => change.id === id)!;
        const member = shown.members.find((m) => m.id === aliasOf(snapshot.members, id))!;
        expect(
          Object.entries(member.evidence).map(([name, entry]) => [name, facts(entry)]),
        ).toEqual(
          Object.entries(evidence)
            .filter(([, entry]) => entry.disposition !== 'unneeded')
            .map(([name, entry]) => [name, facts(entry)]),
        );
      }
      const link = (linkId: string) => {
        const { memberId, category, ...entry } = unit.evidenceLinks.find((l) => l.id === linkId)!;
        return { memberId: aliasOf(snapshot.members, memberId), category, ...facts(entry) };
      };
      const seen = ({ memberId, category, ...entry }: Link) => ({
        memberId,
        category,
        ...facts(entry),
      });
      const policy = snapshot.policy.units.find(({ id }) => id === unit.id)!;
      expect(shown.evidence.map(seen)).toEqual(unit.evidenceLinks.map(({ id }) => link(id)));
      expect(shown.policy.gaps.map(seen)).toEqual(policy.gaps.map((gap) => link(gap.sourceId)));
      expect(shown.policy.uncheckedSignals.map(seen)).toEqual(
        policy.uncheckedSignals.map((gap) => link(gap.sourceId)),
      );
      expect(
        shown.policy.rules.map((rule) => [rule.rule, rule.evidence && seen(rule.evidence)]),
      ).toEqual(
        policy.rules.map((rule) => [rule.rule, rule.sourceId ? link(rule.sourceId) : undefined]),
      );
    }
  });

  test('reports the reasons of every failed lookup', async () => {
    const scenario = await analysisScenario(options);
    const { packet } = scenario.input.inventory;
    const batch = prepared(scenario);
    const { sources, members } = preparedSnapshot(batch)!;
    const wire = wireOf(batch);
    for (const source of packet.sources.filter(({ status }) => status === 'unavailable')) {
      const alias = aliasOf(sources, source.id);
      const listedBy = packet.changes.flatMap((change) =>
        Object.entries(change.evidence)
          .filter(
            ([, entry]) => entry.disposition !== 'unneeded' && entry.sourceIds.includes(source.id),
          )
          .map(([category]) => ({ member: aliasOf(members, change.id), category })),
      );
      if (source.memberIds.length > 0)
        expect(alias !== undefined || listedBy.length > 0).toBe(true);
      if (alias !== undefined)
        expect(wire.sources.find(({ id }) => id === alias)).toMatchObject(facts(source));
      for (const { member, category } of listedBy) {
        const entry = wire.units.flatMap((unit) => unit.members).find(({ id }) => id === member)!
          .evidence[category];
        expect(entry.reasons).toEqual(expect.arrayContaining([...source.reasons]));
      }
    }
  });
});

test('a failed license read, which no evidence entry reports, stays in the request', async () => {
  const scenario = await analysisScenario({ mode: 'optional-failed' });
  const { packet } = scenario.input.inventory;
  const failed = packet.sources.find(
    (source) =>
      source.kind === 'metadata' &&
      source.status === 'unavailable' &&
      source.reasons.includes('permission') &&
      listing(packet, source.id).length === 0,
  )!;
  const batch = prepared(scenario);
  const alias = aliasOf(preparedSnapshot(batch)!.sources, failed.id);
  expect(wireOf(batch).sources.find(({ id }) => id === alias)).toMatchObject({
    status: 'unavailable',
    reasons: failed.reasons,
  });
});

test('a failed advisory lookup for the old version stays in the request', async () => {
  const scenario = await analysisScenario();
  const { packet: original } = scenario.input.inventory;
  const lookup = original.sources.find(
    (source) =>
      source.kind === 'advisory' &&
      source.status === 'available' &&
      listing(original, source.id).length === 0 &&
      !original.findings.some((finding) => finding.references.includes(source.id)),
  )!;
  const packet = edited(scenario, ({ sources }) =>
    fail(sources.find(({ id }) => id === lookup.id)!),
  );
  const batch = prepared(scenario, packet);
  const wire = wireOf(batch);
  const alias = aliasOf(preparedSnapshot(batch)!.sources, lookup.id);
  expect(wire.sources.find(({ id }) => id === alias)).toMatchObject({
    status: 'unavailable',
    reasons: ['timeout'],
  });
  // Nothing else in the request says that this lookup failed.
  expect(JSON.stringify({ ...wire, sources: [] })).not.toContain('timeout');
});

/** A failed lookup that one member lists, that member's unit, and another unit that could share it. */
function sharedLookup(scenario: Scenario) {
  const { packet, units } = scenario.input.inventory;
  return packet.sources.flatMap((source) => {
    const [owner, ...others] = listing(packet, source.id);
    if (source.status !== 'unavailable' || !owner || others.length > 0) return [];
    const unit = units.find(({ memberIds }) => memberIds.includes(owner.id))!;
    const outside = units.find(({ id }) => id !== unit.id);
    return outside ? [{ source, unit, outside }] : [];
  })[0];
}

test('a listing by a member outside the batch does not hide a failed lookup', async () => {
  const scenario = await analysisScenario();
  const { source, unit, outside } = sharedLookup(scenario);
  const packet = edited(scenario, ({ sources }) => {
    const shared = sources.find(({ id }) => id === source.id)!;
    shared.memberIds.push(outside.memberIds[0]);
    if (!shared.ecosystems.includes(outside.ecosystem)) shared.ecosystems.push(outside.ecosystem);
  });
  const batch = prepared(scenario, packet, [outside.id]);
  const alias = aliasOf(preparedSnapshot(batch)!.sources, source.id);
  expect(wireOf(batch).sources.find(({ id }) => id === alias)).toMatchObject({
    status: 'unavailable',
  });
  // In a batch with the member that lists it, that one listing is enough.
  const both = scenario.input.unitIds.filter((id) => [unit.id, outside.id].includes(id));
  for (const unitIds of [[unit.id], both]) {
    const { sources } = preparedSnapshot(prepared(scenario, packet, unitIds))!;
    expect(aliasOf(sources, source.id)).toBeUndefined();
  }
});

test('a listing in evidence the request does not show does not hide a failed lookup', async () => {
  const scenario = await analysisScenario({ inventory: { extras: true } });
  const { packet: original } = scenario.input.inventory;
  const removal = original.changes.find((change) => change.kind === 'removal')!;
  const lookup: DeepWritable<Source> = {
    id: 'removed-release',
    kind: 'release',
    ecosystems: [removal.ecosystem],
    memberIds: [removal.id],
    status: 'unavailable',
    reasons: ['timeout'],
    provenance: { kind: 'unavailable' },
  };
  const packet = edited(scenario, ({ changes, sources }) => {
    sources.push(lookup);
    changes.find(({ id }) => id === removal.id)!.evidence.upstream = {
      status: 'partial',
      reasons: ['unsupported'],
      sourceIds: [lookup.id],
      disposition: 'unneeded',
    };
  });
  const batch = prepared(scenario, packet);
  const alias = aliasOf(preparedSnapshot(batch)!.sources, lookup.id);
  expect(wireOf(batch).sources.find(({ id }) => id === alias)).toMatchObject(facts(lookup));
});

test('a failed lookup that ecosystem coverage lists is left out, and the gap is kept', async () => {
  const scenario = await analysisScenario();
  const { packet: original } = scenario.input.inventory;
  // As collection.ts records configured roots that it could not read.
  const { repository, baseSha, headSha } = original.binding;
  const lookup: DeepWritable<Source> = {
    id: 'npm-roots-gap',
    kind: 'file-list',
    ecosystems: ['npm'],
    memberIds: [],
    status: 'unavailable',
    reasons: ['permission'],
    provenance: {
      kind: 'inventory',
      repository: { ...repository },
      baseSha,
      headSha,
      absentEcosystems: [],
    },
  };
  const packet = edited(scenario, ({ coverage, sources }) => {
    sources.push(lookup);
    coverage.npm = { status: 'partial', reasons: [...lookup.reasons], sourceIds: [lookup.id] };
  });
  const batch = prepared(scenario, packet);
  expect(aliasOf(preparedSnapshot(batch)!.sources, lookup.id)).toBeUndefined();
  expect(wireOf(batch).coverage.npm).toEqual({
    status: 'partial',
    reasons: lookup.reasons,
    sourceIds: [],
  });
});

/** The batch, and a reference to an available source that its member lists under `category`. */
async function citation(edit?: (source: DeepWritable<Source>, entry: Entry) => void) {
  const scenario = await analysisScenario();
  const { packet: original } = scenario.input.inventory;
  const [change, category, sourceId] = original.changes.flatMap((entry) =>
    Object.entries(entry.evidence).flatMap(([name, { sourceIds, disposition }]) =>
      (disposition ? [] : sourceIds).flatMap((id) => {
        const source = original.sources.find((s) => s.id === id)!;
        const cited = original.findings.some((finding) => finding.references.includes(id));
        return source.status === 'available' && source.provenance.kind === 'upstream' && !cited
          ? [[entry, name, id] as const]
          : [];
      }),
    ),
  )[0];
  const packet = edited(scenario, ({ sources, changes }) =>
    edit?.(
      sources.find(({ id }) => id === sourceId)!,
      changes.find(({ id }) => id === change.id)!.evidence[category],
    ),
  );
  const batch = prepared(scenario, packet);
  const snapshot = preparedSnapshot(batch)!;
  const memberId = aliasOf(snapshot.members, change.id)!;
  const alias = aliasOf(snapshot.sources, sourceId)!;
  const document = analysisDocument(batch);
  const unit = snapshot.units.find(({ value }) => value.memberIds.includes(change.id))!;
  document.assessments.find((row) => row.unitId === unit.alias)!.reason.references = [
    { kind: 'source', sourceId: alias, memberId, side: 'head', category },
  ];
  const member = wireOf(batch)
    .units.flatMap((entry) => entry.members)
    .find(({ id }) => id === memberId)!;
  return { alias, snapshot, document, change, listed: member.evidence[category].sourceIds };
}

test('a partial source is still listed and can be cited', async () => {
  const { alias, snapshot, document, listed } = await citation((source, entry) => {
    for (const part of [source, entry])
      Object.assign(part, { status: 'partial', reasons: ['truncated'] });
  });
  expect(alias).toBeDefined();
  expect(listed).toContain(alias);
  expect(parseAssessments(document, snapshot).kind).toBe('validated');
});

test('the validator still rejects a source whose only fault is its status', async () => {
  const { alias, snapshot, document, change } = await citation();
  // The source covers both versions, so neither side is wrong and no repair can hide the status.
  const subjects = [change.from, change.to].map((record, i) => ({
    memberId: change.id,
    side: (['base', 'head'] as const)[i],
    value: record && 'version' in record ? record.version : '',
  }));
  const withStatus = (status: 'available' | 'unavailable') => ({
    ...snapshot,
    sources: snapshot.sources.map((entry) =>
      entry.alias === alias && entry.value.provenance.kind === 'upstream'
        ? {
            ...entry,
            value: { ...entry.value, status, provenance: { ...entry.value.provenance, subjects } },
          }
        : entry,
    ),
  });
  const [reference] = document.assessments.flatMap((row) => row.reason.references) as object[];
  for (const side of ['base', 'head'])
    for (const kind of ['source', 'invented']) {
      Object.assign(reference, { side, kind });
      expect(parseAssessments(document, withStatus('available')).kind).toBe('validated');
      expect(parseAssessments(document, withStatus('unavailable'))).toMatchObject({
        kind: 'failed',
        category: 'reference',
      });
    }
});

test('an evidence entry that names any other unsent source still fails projection', async () => {
  const scenario = await analysisScenario();
  const { packet, units } = scenario.input.inventory;
  const [unit, outside] = units;
  const foreign = packet.sources.find(
    (source) =>
      source.status === 'available' &&
      source.memberIds.every((id) => outside.memberIds.includes(id)) &&
      source.memberIds.length > 0,
  )!;
  const naming = (id: string) => {
    const copy = structuredClone(packet) as DeepWritable<Packet>;
    const change = copy.changes.find((entry) => entry.id === unit.memberIds[0])!;
    change.evidence.trust.sourceIds.push(id);
    return prepare(scenario, copy as Packet, [unit.id]);
  };
  for (const id of ['source-that-is-not-in-the-packet', foreign.id])
    expect(naming(id)).toEqual({ kind: 'invalid', category: 'projection', attempted: false });
});
