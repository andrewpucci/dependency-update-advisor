import { expect, test } from 'vite-plus/test';
import {
  analysisDocument,
  analysisScenario,
  preparedAnalysis,
} from '../../tests/parity/analysis.js';
import { validateReviewPacket } from '../schema.js';
import { formDecisionUnits } from '../units.js';
import {
  analysisLimits,
  prepareAnalysisBatch,
  receiveAnalysisReply,
  validateAnalysisReply,
  type PreparedAnalysisBatch,
} from './contract.js';

/*
 * The prompt tells the model how to pick a source reference's category (SPEC-mistral-transport,
 * Reference Category Revision (#413), decision 1). This check holds that rule to the validator:
 * for every member, source, and side, the category the rule picks from the wire projection alone
 * is one the real validator accepts, and the rule picks none only where the validator accepts none.
 * In reverse, every category the validator accepts is one of the rule's picks, or the source's own
 * kind where a finding or the cited side links it, so a validator that widens what it accepts
 * fails here as well as one that narrows it. A triple is out of scope only when a member, source,
 * or side check fails, read from the wire the same way; the validator must accept nothing there.
 * The validator must also reject an upper-cased form of every category it accepts.
 */

type Evidence = Readonly<{ sourceIds: readonly string[] }>;
type Side = Readonly<{ sourceId?: string; ref?: string; version?: string }> | null;
type WireMember = Readonly<{
  id: string;
  evidence: Readonly<Record<string, Evidence>>;
  from: Side;
  to: Side;
}>;
type WireUnit = Readonly<{
  id: string;
  members: readonly WireMember[];
  findingIds: readonly string[];
}>;
type Subject = Readonly<{ memberId: string; side: string; value: string }>;
type Provenance = Readonly<
  { kind: 'upstream'; subjects: readonly Subject[] } | { kind: string; revision?: string }
>;
type WireSource = Readonly<{
  id: string;
  kind: string;
  status: string;
  memberIds: readonly string[];
  provenance: Provenance;
}>;
type WireFinding = Readonly<{
  id: string;
  memberId: string;
  kind: string;
  references: readonly string[];
}>;
type Wire = Readonly<{
  units: readonly WireUnit[];
  sources: readonly WireSource[];
  findings: readonly WireFinding[];
}>;
type SideName = 'base' | 'head';

const sideOf = (member: WireMember, side: SideName): Side =>
  side === 'base' ? member.from : member.to;

/** Decision 1's link: a unit finding for that member cites the source, or the cited side is it. */
function linked(
  wire: Wire,
  unit: WireUnit,
  member: WireMember,
  source: WireSource,
  side: SideName,
): boolean {
  const cited = wire.findings.some(
    (finding) =>
      unit.findingIds.includes(finding.id) &&
      finding.memberId === member.id &&
      finding.references.includes(source.id),
  );
  return cited || sideOf(member, side)?.sourceId === source.id;
}

/** Decision 1, read from the wire projection the model sees; every category it allows. */
function ruleCategories(
  wire: Wire,
  unit: WireUnit,
  member: WireMember,
  source: WireSource,
  side: SideName,
): string[] {
  const keys = Object.entries(member.evidence)
    .filter(([, entry]) => entry.sourceIds.includes(source.id))
    .map(([key]) => key);
  if (keys.length > 0) return keys;
  return linked(wire, unit, member, source, side) ? [source.kind] : [];
}

/**
 * The member, source, and side checks of item 2 of Identity, references, and policy, read from the
 * wire: the source belongs to the member and is not unavailable, the side exists, and the source
 * is a file of that revision or upstream evidence for that member, side, and version.
 */
function citable(member: WireMember, source: WireSource, side: SideName): boolean {
  const record = sideOf(member, side);
  if (!source.memberIds.includes(member.id) || source.status === 'unavailable' || !record)
    return false;
  const { provenance } = source;
  if ('subjects' in provenance)
    return provenance.subjects.some(
      (subject) =>
        subject.memberId === member.id &&
        subject.side === side &&
        subject.value === (record.ref ?? record.version),
    );
  return provenance.kind === 'file' && provenance.revision === side;
}

/** The side the validated reference has, with `!` when the validator corrected it, or null. */
async function resolvedSide(
  batch: PreparedAnalysisBatch,
  unitId: string,
  reference: Readonly<Record<string, string>>,
): Promise<string | null> {
  const document = analysisDocument(batch);
  document.assessments.find((row) => row.unitId === unitId)!.reason.references = [reference];
  const reply = await receiveAnalysisReply(batch, async () => document);
  const result = validateAnalysisReply(batch, reply);
  if (result.kind !== 'validated') return null;
  const [resolved] = result.assessments.flatMap((row) => row.reason.references);
  if (resolved.kind !== 'source') throw new Error('expected a source reference');
  return resolved.side + ('sideCorrected' in resolved ? '!' : '');
}

/** Every category a reply could name: evidence keys, source kinds, and finding kinds. */
function candidates(wire: Wire): string[] {
  const keys = wire.units.flatMap((unit) =>
    unit.members.flatMap((member) => Object.keys(member.evidence)),
  );
  return [
    ...new Set([
      ...keys,
      ...wire.sources.map((source) => source.kind),
      ...wire.findings.map((finding) => finding.kind),
    ]),
  ].sort();
}

/**
 * security-fix, with two of one member's upstream sources also attached to the other member of its
 * unit: one an evidence key of the first member lists, and one only that member's finding cites.
 * Neither is linked to the second member, so a rule or validator that ignores "for that member"
 * names a category there. The real packet schema must accept the result.
 */
async function crossMemberBatch(): Promise<PreparedAnalysisBatch> {
  const { input, scenario } = await analysisScenario({ mode: 'security-fix' });
  const original = input.inventory.packet;
  const unit = input.inventory.units.find((entry) => entry.memberIds.length === 2)!;
  const [other, owner] = unit.memberIds;
  const change = original.changes.find((entry) => entry.id === owner)!;
  const listed = new Set(Object.values(change.evidence).flatMap((entry) => entry.sourceIds));
  const owned = original.sources.filter(
    (source) =>
      source.provenance.kind === 'upstream' &&
      source.memberIds.length === 1 &&
      source.memberIds[0] === owner,
  );
  const keyed = owned.find((source) => listed.has(source.id));
  const cited = owned.find(
    (source) =>
      !listed.has(source.id) &&
      original.findings.some(
        (finding) => finding.memberId === owner && finding.references.includes(source.id),
      ),
  );
  if (!keyed || !cited) throw new Error('fixture lacks a source to share');
  const shared = new Set([keyed.id, cited.id]);
  const packet = {
    ...original,
    sources: original.sources.map((source) => {
      if (!shared.has(source.id) || source.provenance.kind !== 'upstream') return source;
      const { subjects } = source.provenance;
      return {
        ...source,
        memberIds: [...source.memberIds, other],
        provenance: {
          ...source.provenance,
          subjects: [
            ...subjects,
            ...subjects
              .filter((subject) => subject.memberId === owner)
              .map((subject) => ({ ...subject, memberId: other })),
          ],
        },
      };
    }),
  };
  const accepted = validateReviewPacket(packet, scenario.fixture.expected);
  if (!accepted.ok) throw new Error('cross-member packet rejected');
  const result = prepareAnalysisBatch({
    ...input,
    inventory: formDecisionUnits(accepted.packet),
    limits: analysisLimits(),
  });
  if (result.kind !== 'prepared') throw new Error('cross-member preparation');
  return result.batch;
}

const MODES = [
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
] as const;

/** Holds the validator to the wire rule for every member, source, side, and category. */
async function sweep(batches: readonly (readonly [string, PreparedAnalysisBatch])[]) {
  const disagreements: string[] = [];
  const misrepaired: string[] = [];
  const counts = {
    outOfScope: 0,
    noCategory: 0,
    crossMember: 0,
    byKey: 0,
    byCitedSide: 0,
    byFinding: 0,
  };
  // Category by category: the sides accepted as named, and what the validator made of each side.
  const sides = { corrected: 0, both: 0, neither: 0 };
  for (const [mode, batch] of batches) {
    const wire = JSON.parse(batch.request.messages[1].content) as Wire;
    const names = candidates(wire);
    for (const unit of wire.units)
      for (const member of unit.members)
        for (const source of wire.sources) {
          const outcomes = new Map<string, Record<SideName, string | null>>();
          for (const side of ['base', 'head'] as const) {
            const reference = { kind: 'source', sourceId: source.id, memberId: member.id, side };
            const passing: string[] = [];
            for (const category of names) {
              const outcome = await resolvedSide(batch, unit.id, { ...reference, category });
              if (outcome === side) passing.push(category);
              const row = outcomes.get(category) ?? { base: null, head: null };
              outcomes.set(category, { ...row, [side]: outcome });
            }
            const label = `${mode} ${unit.id}/${member.id}/${source.id}/${side}`;
            if (!citable(member, source, side)) {
              counts.outOfScope++;
              // Keeps the wire-side checks from drifting stricter than the validator.
              if (passing.length > 0)
                disagreements.push(`${label}: out of scope, validator accepts ${passing}`);
              continue;
            }
            const picks = ruleCategories(wire, unit, member, source, side);
            if (passing.length === 0) {
              // Decision 1: "Do not cite a source no category fits."
              counts.noCategory++;
              if (picks.length > 0) disagreements.push(`${label}: rule picks ${picks}, none fit`);
              // Linked only through another member of the unit, by a key or a finding.
              if (
                unit.members.some(
                  (peer) =>
                    peer.id !== member.id &&
                    ruleCategories(wire, unit, peer, source, side).length > 0,
                )
              )
                counts.crossMember++;
              continue;
            }
            if (picks.length === 0) disagreements.push(`${label}: rule picks none of ${passing}`);
            for (const pick of picks)
              if (!passing.includes(pick))
                disagreements.push(`${label}: rule picks ${pick}, validator accepts ${passing}`);
            // The other way round: the validator accepts nothing beyond the rule's picks and the
            // source's own kind where decision 1 links it, so a widened validator fails here too.
            const link = linked(wire, unit, member, source, side);
            for (const category of passing)
              if (!picks.includes(category) && !(category === source.kind && link))
                disagreements.push(`${label}: validator also accepts ${category}`);
            // Categories are exact names: a validator that ignored case would accept these.
            for (const category of passing)
              if (
                await resolvedSide(batch, unit.id, {
                  ...reference,
                  category: category.toUpperCase(),
                })
              )
                disagreements.push(`${label}: validator accepts ${category.toUpperCase()}`);
            const listed = Object.values(member.evidence).some((entry) =>
              entry.sourceIds.includes(source.id),
            );
            if (listed) counts.byKey++;
            else if (sideOf(member, side)?.sourceId === source.id) counts.byCitedSide++;
            else counts.byFinding++;
          }
          // Citation Repair Amendment, decision 2, from the sides that pass as named, which the
          // checks above hold to the wire: keep a side that passes, else take the other if it does.
          for (const [category, { base, head }] of outcomes) {
            const passes = { base: base === 'base', head: head === 'head' };
            const expected = {
              base: passes.base ? 'base' : passes.head ? 'head!' : null,
              head: passes.head ? 'head' : passes.base ? 'base!' : null,
            };
            if (base !== expected.base || head !== expected.head)
              misrepaired.push(
                `${mode} ${member.id}/${source.id}/${category}: base became ${base}, head ${head}`,
              );
            if (passes.base && passes.head) sides.both++;
            else if (passes.base || passes.head) sides.corrected++;
            else sides.neither++;
          }
        }
  }
  return { disagreements, misrepaired, counts, sides };
}

test('the prompt category rule picks only categories the validator accepts', async () => {
  const batches: [string, PreparedAnalysisBatch][] = [];
  for (const mode of MODES) batches.push([mode, (await preparedAnalysis({ mode })).batch]);
  batches.push(['cross-member', await crossMemberBatch()]);
  const { disagreements, misrepaired, counts, sides } = await sweep(batches);
  expect(misrepaired).toEqual([]);
  expect(sides.corrected).toBeGreaterThan(0);
  expect(sides.both).toBeGreaterThan(0);
  expect(disagreements).toEqual([]);
  // Pinned so the check can't pass by emptying its scope: a validator that rejects every category
  // for a citable triple moves it to noCategory, where the rule must pick none. Each clause of the
  // rule is reached (an evidence key, the cited side's file, and a unit finding), and so is a source
  // linked only through another member. A fixture change that moves them needs a look at which
  // triples moved before re-pinning.
  expect(counts).toEqual({
    outOfScope: 6_801,
    noCategory: 311,
    crossMember: 2,
    byKey: 482,
    byCitedSide: 112,
    byFinding: 14,
  });
}, 60_000);

test('a side is corrected by the same rule for added and removed packages', async () => {
  const { batch } = await preparedAnalysis({ inventory: { extras: true } });
  const wire = JSON.parse(batch.request.messages[1].content) as Wire;
  const members = wire.units.flatMap((unit) => unit.members);
  expect(members.some((member) => !member.from)).toBe(true);
  expect(members.some((member) => !member.to)).toBe(true);
  // Not held to the prompt rule here: a removed package's unneeded upstream lookup is left out of
  // the wire, but the validator still accepts a citation of its source.
  const { misrepaired, sides } = await sweep([['extras', batch]]);
  expect(misrepaired).toEqual([]);
  expect(sides.corrected).toBeGreaterThan(0);
}, 60_000);
