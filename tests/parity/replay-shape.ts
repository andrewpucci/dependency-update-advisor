import type { PacketExpected, PacketSource } from '../../src/schema.js';
import type { UnitInventory } from '../../src/units.js';
import type { preparedSnapshot } from '../../src/analysis/contract.js';

type Packet = UnitInventory['packet'];
type Change = Packet['changes'][number];
type Finding = Packet['findings'][number];
type Source = Packet['sources'][number];
type Snapshot = NonNullable<ReturnType<typeof preparedSnapshot>>;

/**
 * Which child carries each case the #412 link and finding checks need (spec item 3): the updated
 * `child-N`, so N stays below the fixture's member count. Shape them only when every child is a
 * follow-up child, or the context and upstream citations have no follow-up to carry them.
 */
export const REPLAY_CASES = Object.freeze({
  /** Its release document spans base to head, so a follow-up can cite the base side. */
  rangeRelease: 3,
  /** Its release document is a compare document instead. */
  compare: 4,
  /** It has one repository-context fact, which a follow-up cites. */
  context: 5,
  /** Vulnerability, unaffected, no severity: the reference finding for the three pairs below. */
  vulnerability: 6,
  /** As `vulnerability`, with severity moderate: differs in severity only. */
  severity: 7,
  /** As `vulnerability`, resolved by the proposed version: differs in applicability only. */
  applicability: 8,
  /** Malware, unaffected: differs from `vulnerability` in kind only. */
  kind: 9,
  /** Its release-metadata finding has its own rationale: differs from the others in rationale. */
  rationale: 10,
  /** It has two release-metadata findings with one rationale and different citations. */
  twoFindings: 11,
  /** With `sharedRight`, an informational group whose members both cite one proposed lockfile. */
  sharedLeft: 12,
  /** As `sharedLeft`, and it also cites its own base lockfile. */
  sharedRight: 13,
});

/** Shared by the vulnerability and malware findings, so only kind, severity, or applicability differs. */
export const REPLAY_RISK_RATIONALE =
  'The cited advisory record does not affect the exact proposed target.';
export const REPLAY_RATIONALE_VARIANT =
  'The public registry records this exact proposed version publication time for this child.';
export const REPLAY_CONTEXT_PATH = 'src/uses-child.ts';
export const REPLAY_SHARED_RATIONALE = 'Both members resolve from the same proposed lockfile.';
/** An informational finding on the `rangeRelease` child that cites its ranged release. */
export const REPLAY_RANGED_RATIONALE = 'The cited release notes cover both locked versions.';

function nameOf(change: Change) {
  const side = change.to ?? change.from;
  return side && 'name' in side ? side.name : undefined;
}

function versionOf(side: Change['from']) {
  return side && 'version' in side ? side.version : undefined;
}

/** The children that update a version, one per name (the nested copies are added). */
function children(packet: Packet) {
  return packet.changes.filter(
    (change) =>
      change.ecosystem === 'npm' &&
      nameOf(change)?.startsWith('child-') &&
      change.from &&
      change.to,
  );
}

function sourceOf(
  packet: Packet,
  change: Change,
  kind: PacketSource['kind'],
  side: 'base' | 'head',
) {
  const value = side === 'head' ? versionOf(change.to) : versionOf(change.from);
  const source = packet.sources.find(
    (item) =>
      item.kind === kind &&
      item.memberIds.includes(change.id) &&
      item.provenance.kind === 'upstream' &&
      item.provenance.subjects.some(
        (subject) =>
          subject.memberId === change.id && subject.side === side && subject.value === value,
      ) &&
      // Registry metadata (src/evidence/upstream.ts), not a license observation.
      (kind !== 'metadata' || item.provenance.title.endsWith(' metadata')),
  );
  if (!source) throw new Error(`replay shape: ${nameOf(change)} has no ${side} ${kind} source`);
  return source;
}

function withProvenance(
  source: Source,
  edit: Partial<Extract<Source['provenance'], { kind: 'upstream' }>>,
  kind: Source['kind'] = source.kind,
): Source {
  if (source.provenance.kind !== 'upstream') throw new Error('replay shape: not upstream');
  return { ...source, kind, provenance: { ...source.provenance, ...edit } };
}

/**
 * Reshapes an R1-shaped packet so it holds every case the #412 link and finding checks need, in
 * the forms the real collectors emit (the maintainer chose this on 2026-12-14). It edits existing
 * sources and findings; the result is validated by the caller.
 */
export function shapeForReplay(packet: Packet, expected: PacketExpected) {
  const kids = children(packet);
  const child = (index: number) => {
    const change = kids.find((item) => nameOf(item) === `child-${index}`);
    if (!change) throw new Error(`replay shape: no updated child-${index}`);
    return change;
  };
  const replaced = new Map<string, Source>();
  const replace = (source: Source) => replaced.set(source.id, source);

  // A release document with a version range names both sides (researchSource in upstream.ts).
  const ranged = child(REPLAY_CASES.rangeRelease);
  const rangedFrom = versionOf(ranged.from)!;
  const rangedTo = versionOf(ranged.to)!;
  const rangedRelease = sourceOf(packet, ranged, 'release', 'head');
  replace(
    withProvenance(rangedRelease, {
      range: { from: rangedFrom, to: rangedTo },
      subjects: [
        { memberId: ranged.id, side: 'base', value: rangedFrom },
        { memberId: ranged.id, side: 'head', value: rangedTo },
      ],
    }),
  );

  // A compare document between the two tags (upstream-github.ts).
  const compared = child(REPLAY_CASES.compare);
  const compareFrom = versionOf(compared.from)!;
  const compareTo = versionOf(compared.to)!;
  const release = sourceOf(packet, compared, 'release', 'head');
  if (release.provenance.kind !== 'upstream') throw new Error('replay shape: release provenance');
  replace(
    withProvenance(
      release,
      {
        url: release.provenance.url.replace(
          /\/releases\/tag\/.*$/u,
          `/compare/v${compareFrom}...v${compareTo}`,
        ),
        title: `${compareFrom} to ${compareTo} upstream comparison`,
        range: { from: compareFrom, to: compareTo },
        subjects: [
          { memberId: compared.id, side: 'base', value: compareFrom },
          { memberId: compared.id, side: 'head', value: compareTo },
        ],
      },
      'compare',
    ),
  );

  // Advisory records (advisory-evidence.ts): the record's summary is the title, with an ID.
  const advisoryRecord = (change: Change, side: 'base' | 'head', id: string) =>
    replace(
      withProvenance(sourceOf(packet, change, 'advisory', side), {
        advisoryId: id,
        title: `Fixture advisory ${id} for ${nameOf(change)}`,
      }),
    );
  for (const index of [REPLAY_CASES.vulnerability, REPLAY_CASES.severity])
    advisoryRecord(child(index), 'head', `GHSA-fx${index}-0000-0000`);
  const resolved = child(REPLAY_CASES.applicability);
  for (const side of ['base', 'head'] as const)
    advisoryRecord(resolved, side, `GHSA-fx${REPLAY_CASES.applicability}-0000-0000`);

  const sources = packet.sources.map((source) => replaced.get(source.id) ?? source);
  const after = { ...packet, sources };

  // Upstream evidence lists the registry metadata for both sides, so follow-ups can cite it.
  const metadataIds = new Map(
    kids.map((change) => [
      change.id,
      (['base', 'head'] as const).map((side) => sourceOf(after, change, 'metadata', side).id),
    ]),
  );
  const changes = packet.changes.map((change) => {
    const extra = metadataIds.get(change.id);
    const upstream = change.evidence.upstream;
    if (!extra || !upstream || upstream.status === 'unavailable') return change;
    return {
      ...change,
      evidence: {
        ...change.evidence,
        upstream: { ...upstream, sourceIds: [...upstream.sourceIds, ...extra] },
      },
    };
  });

  const risk = (
    index: number,
    edit: Partial<Finding> & Pick<Finding, 'kind'>,
    kind: PacketSource['kind'],
    sides: readonly ('base' | 'head')[],
  ): Finding => {
    const change = child(index);
    return {
      id: `replay:${index}:${edit.kind}`,
      memberId: change.id,
      references: sides.map((side) => sourceOf(after, change, kind, side).id),
      rationale: REPLAY_RISK_RATIONALE,
      remediation: ['Confirm the advisory record against the exact proposed version.'],
      validation: ['Recheck the cited advisory record.'],
      applicability: 'unaffected',
      ...edit,
    } as Finding;
  };
  const twoFindings = child(REPLAY_CASES.twoFindings);
  const releaseFinding = packet.findings.find(
    (finding) => finding.memberId === twoFindings.id && finding.kind === 'releaseMetadata',
  );
  if (!releaseFinding) throw new Error('replay shape: no release-metadata finding to repeat');
  const rationaleChild = child(REPLAY_CASES.rationale);
  const lockfile = (change: Change, side: 'from' | 'to') => {
    const instance = change[side];
    if (!instance || !('sourceId' in instance)) throw new Error('replay shape: no lockfile side');
    return instance.sourceId;
  };
  const [left, right] = [child(REPLAY_CASES.sharedLeft), child(REPLAY_CASES.sharedRight)];
  if (lockfile(left, 'to') !== lockfile(right, 'to'))
    throw new Error('replay shape: the shared children use different proposed lockfiles');
  const shared = (change: Change, references: string[]): Finding => ({
    id: `replay:shared:${nameOf(change)}`,
    kind: 'informational',
    memberId: change.id,
    references,
    rationale: REPLAY_SHARED_RATIONALE,
    detail: 'The proposed lockfile records both members.',
    remediation: [],
    validation: [],
  });
  const findings = [
    ...packet.findings.map((finding) =>
      finding.memberId === rationaleChild.id && finding.kind === 'releaseMetadata'
        ? { ...finding, rationale: REPLAY_RATIONALE_VARIANT }
        : finding,
    ),
    risk(REPLAY_CASES.vulnerability, { kind: 'vulnerability' }, 'advisory', ['head']),
    risk(REPLAY_CASES.severity, { kind: 'vulnerability', severity: 'moderate' }, 'advisory', [
      'head',
    ]),
    risk(
      REPLAY_CASES.applicability,
      { kind: 'vulnerability', applicability: 'resolved_by_proposed' },
      'advisory',
      ['base', 'head'],
    ),
    risk(REPLAY_CASES.kind, { kind: 'malware' }, 'malware', ['head']),
    {
      id: `replay:${REPLAY_CASES.rangeRelease}:ranged`,
      kind: 'informational',
      memberId: ranged.id,
      references: [rangedRelease.id],
      rationale: REPLAY_RANGED_RATIONALE,
      detail: 'One release document spans both versions.',
      remediation: [],
      validation: [],
    } as Finding,
    shared(left, [lockfile(left, 'to')]),
    shared(right, [lockfile(right, 'to'), lockfile(right, 'from')]),
    {
      ...releaseFinding,
      id: `${releaseFinding.id}:second`,
      references: [
        sourceOf(after, twoFindings, 'publishTime', 'head').id,
        sourceOf(after, twoFindings, 'deprecation', 'head').id,
      ],
    },
  ];

  // One repository-context fact (the adopter's excerpt choice). An enabled context lists every
  // change (linkContext in schema.ts); the others match nothing, as finishContext in context.ts
  // records them. Expected carries the same value.
  const contextChild = child(REPLAY_CASES.context);
  const context = {
    ok: true as const,
    status: 'partial' as const,
    reasons: [],
    dependencies: packet.changes.map((change) => {
      const side = change.to ?? change.from!;
      const found = change.id === contextChild.id;
      return {
        id: change.id,
        name: 'name' in side ? side.name : side.action,
        status: found ? ('available' as const) : ('unavailable' as const),
        reasons: found ? [] : ['no-match'],
        facts:
          change.id === contextChild.id
            ? [
                {
                  kind: 'package-usage' as const,
                  path: REPLAY_CONTEXT_PATH,
                  excerpt: `import '${nameOf(change)}';`,
                  excerptTruncated: false,
                },
              ]
            : [],
      };
    }),
  } as unknown as Packet['context'];
  return {
    packet: { ...after, changes, findings, context } as Packet,
    expected: { ...expected, context: structuredClone(context) },
  };
}

type Reference =
  | { kind: 'source'; sourceId: string; memberId: string; side: 'base' | 'head'; category: string }
  | { kind: 'context'; contextId: string; memberId: string };

const CATEGORY: Partial<Record<PacketSource['kind'], string>> = {
  release: 'upstream',
  compare: 'upstream',
  metadata: 'upstream',
  advisory: 'vulnerability',
  malware: 'malware',
  'install-script': 'installScript',
  publishTime: 'publishTime',
  deprecation: 'deprecation',
  trust: 'trust',
  publisher: 'publisher',
};

/**
 * Every citation a replay-shaped follow-up of this unit can make, in model aliases: each source
 * its change evidence lists or that is its own lockfile side, on each side the source names, and
 * each context fact of its member.
 */
export function replayReferences(snapshot: Snapshot, unit: { members: readonly { id: string }[] }) {
  const member = snapshot.members.find((entry) => entry.id === unit.members[0].id)!;
  const change = member.value;
  const references: Reference[] = [];
  for (const source of snapshot.sources) {
    const value = source.value;
    if (!value.memberIds.includes(change.id) || value.status === 'unavailable') continue;
    if (value.provenance.kind === 'file') {
      for (const side of ['base', 'head'] as const) {
        const instance = side === 'head' ? change.to : change.from;
        if (instance && 'sourceId' in instance && instance.sourceId === value.id)
          references.push({
            kind: 'source',
            sourceId: source.alias,
            memberId: member.alias,
            side,
            category: value.kind,
          });
      }
      continue;
    }
    const category = CATEGORY[value.kind];
    if (value.provenance.kind !== 'upstream' || !category) continue;
    if (!change.evidence[category as keyof typeof change.evidence]?.sourceIds.includes(value.id))
      continue;
    for (const side of ['base', 'head'] as const) {
      const version = versionOf(side === 'head' ? change.to : change.from);
      if (
        value.provenance.subjects.some(
          (subject) =>
            subject.memberId === change.id && subject.side === side && subject.value === version,
        )
      )
        references.push({
          kind: 'source',
          sourceId: source.alias,
          memberId: member.alias,
          side,
          category,
        });
    }
  }
  for (const fact of snapshot.contexts)
    if (fact.value.memberId === change.id)
      references.push({ kind: 'context', contextId: fact.alias, memberId: member.alias });
  return references;
}

/** Children whose first follow-up cites every reference it can, so each shaped case is cited. */
const CITE_ALL: readonly string[] = [
  REPLAY_CASES.rangeRelease,
  REPLAY_CASES.compare,
  REPLAY_CASES.context,
].map((index) => `child-${index}`);

/**
 * A replay-shaped follow-up's citations: one reference, rotating through the unit's references
 * as the live replay's one link per follow-up did, except on the case children's first follow-up.
 */
export function replayFollowupReferences(
  snapshot: Snapshot,
  unit: { members: readonly { id: string }[] },
  childIndex: number | undefined,
  followupIndex: number,
) {
  const all = replayReferences(snapshot, unit);
  if (all.length === 0) return [];
  const change = snapshot.members.find((entry) => entry.id === unit.members[0].id)!.value;
  if (followupIndex === 0 && change.from && CITE_ALL.includes(nameOf(change) ?? '')) return all;
  return [all[((childIndex ?? 0) + followupIndex) % all.length]];
}

/** The adopter's opt-in that lets an enabled context reach the model (runPolicy in projection.ts). */
export function replayConfig<T extends { ok: boolean }>(result: T): T {
  if (!result.ok || !('config' in result)) throw new Error('replay shape: config result');
  const config = result.config as { context: Record<string, unknown> };
  return {
    ...result,
    config: {
      ...config,
      context: {
        ...config.context,
        sendSourceExcerptsToModel: true,
        excerptFiles: [REPLAY_CONTEXT_PATH],
      },
    },
  };
}
