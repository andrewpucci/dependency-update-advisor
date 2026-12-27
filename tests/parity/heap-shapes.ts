/**
 * Packet shapes for the heap probe (scripts/measure-heap/packet.ts), applied to a written dump of
 * `{ packet, expected, ... }`. They keep the packet valid under T4 and push one cost to its
 * structural limit:
 *
 * - `expansionShape`: the largest decision-unit expansion. Some npm transitive updates become
 *   direct anchors and the rest each prove a path from one of them, so every other anchor must be
 *   excluded by reachability. Each anchor's scope verdict has failed for every reason, which turns
 *   each exclusion into a relationship limit naming both ids and all ten reasons. Every evidence
 *   entry is partial for every reason, and every change id is padded to `idCodeUnits` with a
 *   three-byte character. With n eligible changes and k anchors the limits number (n − k)(k − 1) × 2, so k is the
 *   middle of n.
 * - `structuralShape`: `expansionShape` on an all-npm packet. The changes that are not npm
 *   transitive updates rooted on both sides (the scenario's npm additions, its actions change and
 *   its uv change) are dropped first, with every record that names them, so all n changes are
 *   eligible, the anchors number ⌈(n − 1) / 2⌉ + 1, and the limits reach the structural maximum,
 *   maxRelationshipLimits(n) in src/limits.ts (L11 exit D1(b) review, S1).
 * - `denseShape`: the most values per packet byte. Every 64-hex id becomes the shortest distinct
 *   hex string, so ids no longer outweigh the values that reference them.
 */
const REASONS = [
  'permission',
  'rate_limit',
  'timeout',
  'missing',
  'malformed',
  'unsupported',
  'truncated',
  'budget',
  'conflict',
  'unknown',
];
const PAD = 'あ';

type Side = { root: string; sourceId: string };
type Change = {
  id: string;
  ecosystem: string;
  role: string;
  kind: string;
  from: Side | null;
  to: Side | null;
  evidence: Record<string, { status: string; reasons: string[]; disposition?: string }>;
};
type Source = {
  id: string;
  kind: string;
  ecosystems: string[];
  memberIds?: string[];
  provenance: { revision?: string; path?: string };
};
type Packet = {
  changes: Change[];
  sources: Source[];
  relationships: unknown[];
  reachability: unknown[];
};

const isEligible = (c: Change) =>
  c.ecosystem === 'npm' &&
  c.role === 'transitive' &&
  c.kind === 'update' &&
  c.to?.root === '.' &&
  c.from?.root === '.';

type Dump = {
  packet: unknown;
  signalAttempts?: { memberId?: string }[];
};

export function structuralShape(dump: Dump, idCodeUnits: number) {
  const packet = dump.packet as Packet & {
    findings: { memberId?: string }[];
    coverage: Record<string, { sourceIds: string[] }>;
  };
  const dropped = new Set(packet.changes.filter((c) => !isEligible(c)).map((c) => c.id));
  const kept = (id: string | undefined) => id === undefined || !dropped.has(id);
  packet.changes = packet.changes.filter((c) => !dropped.has(c.id));
  packet.findings = packet.findings.filter((finding) => kept(finding.memberId));
  if (dump.signalAttempts)
    dump.signalAttempts = dump.signalAttempts.filter((attempt) => kept(attempt.memberId));
  type Subject = { memberId?: string };
  const used = new Set([
    ...packet.changes.flatMap((c) => [c.from?.sourceId, c.to?.sourceId]),
    ...Object.values(packet.coverage).flatMap((entry) => entry.sourceIds),
  ]);
  packet.sources = packet.sources.flatMap((source) => {
    const provenance = source.provenance as { subjects?: Subject[] };
    const named = [
      ...(source.memberIds ?? []),
      ...(provenance.subjects ?? []).flatMap((subject) => subject.memberId ?? []),
    ];
    // A source that named only dropped changes goes with them, unless a kept record cites it.
    if (named.length > 0 && named.every((id) => dropped.has(id)) && !used.has(source.id)) return [];
    if (source.memberIds) source.memberIds = source.memberIds.filter(kept);
    if (provenance.subjects)
      provenance.subjects = provenance.subjects.filter((subject) => kept(subject.memberId));
    return [source];
  });
  return expansionShape(dump, idCodeUnits);
}

export function expansionShape(dump: { packet: unknown }, idCodeUnits: number) {
  const packet = dump.packet as Packet;
  const eligible = packet.changes.filter(isEligible);
  // (n − k)(k − 1) is largest at k = ⌈(n + 1) / 2⌉ for n eligible changes.
  const anchors = Math.ceil((eligible.length + 1) / 2);
  const bySource = new Map<string, Change[]>();
  for (const change of eligible)
    bySource.set(change.to!.sourceId, [...(bySource.get(change.to!.sourceId) ?? []), change]);
  const groups = [...bySource.values()];
  // Round robin over the lockfile groups, so every group that holds a transitive update also
  // holds an anchor its relationship can start from, however many copies the packet has.
  const chosen: Change[] = [];
  for (let i = 0; chosen.length < anchors; i++)
    for (const group of groups) if (group[i] && chosen.length < anchors) chosen.push(group[i]);
  const transitive = eligible.filter((change) => !chosen.includes(change));
  for (const anchor of chosen) anchor.role = 'direct';
  const lockfiles = (revision: string) =>
    packet.sources.filter(
      (s) =>
        s.kind === 'file' &&
        s.provenance.revision === revision &&
        s.provenance.path === 'package-lock.json' &&
        s.ecosystems.includes('npm'),
    );
  packet.relationships = transitive.map((change) => {
    const anchor = chosen.find((a) => a.to!.sourceId === change.to!.sourceId)!;
    return {
      fromId: anchor.id,
      toId: change.id,
      ecosystem: 'npm',
      side: 'head',
      sourceId: anchor.to!.sourceId,
      path: [anchor.to, change.to],
    };
  });
  packet.reachability = chosen.flatMap((anchor) =>
    (['base', 'head'] as const).map((side) => {
      const files = lockfiles(side);
      const file = files.find((s) => s.memberIds?.includes(anchor.id)) ?? files[0]!;
      return {
        ecosystem: 'npm',
        side,
        sourceId: file.id,
        anchorId: anchor.id,
        memberId: null,
        outcome: 'failed',
        reasons: [...REASONS],
      };
    }),
  );
  for (const change of packet.changes)
    for (const entry of Object.values(change.evidence)) {
      entry.status = 'partial';
      // Partial evidence cannot be `reviewed`; its notes were read, so they were shortened.
      if (entry.disposition === 'reviewed') entry.disposition = 'clipped';
      entry.reasons = [...REASONS];
    }
  let text = JSON.stringify(dump);
  for (const { id } of packet.changes)
    text = text.replaceAll(`"${id}"`, `"${id}${PAD.repeat(idCodeUnits - id.length)}"`);
  return {
    text,
    anchors: chosen.length,
    transitive: transitive.length,
    limits: transitive.length * (chosen.length - 1) * 2,
  };
}

export function denseShape(text: string): string {
  const short = new Map<string, string>();
  return text.replace(/[0-9a-f]{64}/g, (hex) => {
    if (!short.has(hex)) short.set(hex, short.size.toString(16));
    return short.get(hex)!;
  });
}
