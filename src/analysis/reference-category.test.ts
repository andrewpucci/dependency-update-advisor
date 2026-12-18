import { expect, test } from 'vite-plus/test';
import { analysisDocument, preparedAnalysis } from '../../tests/parity/analysis.js';
import {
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

async function accepted(
  batch: PreparedAnalysisBatch,
  unitId: string,
  reference: Readonly<Record<string, string>>,
): Promise<boolean> {
  const document = analysisDocument(batch);
  document.assessments.find((row) => row.unitId === unitId)!.reason.references = [reference];
  const reply = await receiveAnalysisReply(batch, async () => document);
  return validateAnalysisReply(batch, reply).kind === 'validated';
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

test('the prompt category rule picks only categories the validator accepts', async () => {
  const disagreements: string[] = [];
  const counts = { outOfScope: 0, noCategory: 0, byKey: 0, byCitedSide: 0, byFinding: 0 };
  for (const mode of MODES) {
    const { batch } = await preparedAnalysis({ mode });
    const wire = JSON.parse(batch.request.messages[1].content) as Wire;
    const names = candidates(wire);
    for (const unit of wire.units)
      for (const member of unit.members)
        for (const source of wire.sources)
          for (const side of ['base', 'head'] as const) {
            const reference = { kind: 'source', sourceId: source.id, memberId: member.id, side };
            const passing: string[] = [];
            for (const category of names)
              if (await accepted(batch, unit.id, { ...reference, category }))
                passing.push(category);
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
            const listed = Object.values(member.evidence).some((entry) =>
              entry.sourceIds.includes(source.id),
            );
            if (listed) counts.byKey++;
            else if (sideOf(member, side)?.sourceId === source.id) counts.byCitedSide++;
            else counts.byFinding++;
          }
  }
  expect(disagreements).toEqual([]);
  // Pinned so the check can't pass by emptying its scope: a validator that rejects every category
  // for a citable triple moves it to noCategory, where the rule must pick none. Each clause of the
  // rule is reached: an evidence key, the cited side's file, and a unit finding. A fixture change
  // that moves them needs a look at which triples moved before re-pinning.
  expect(counts).toEqual({
    outOfScope: 7_367,
    noCategory: 286,
    byKey: 447,
    byCitedSide: 104,
    byFinding: 12,
  });
}, 60_000);
