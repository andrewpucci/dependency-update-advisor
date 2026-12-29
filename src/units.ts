import {
  EVIDENCE_REASONS,
  type Ecosystem,
  type EvidenceReason,
  type PacketResult,
} from './schema.js';
import {
  evaluatePolicy,
  isOptionalSignal,
  summarizePolicy,
  type PolicyUnit,
  type PolicySummary,
  type AssessmentState,
} from './policy.js';
import type { Verdict } from './config.js';

type Packet = Extract<PacketResult, { ok: true }>['packet'];
type Change = Packet['changes'][number];
export type GroupingReason =
  | 'independent_change'
  | 'actions_occurrence'
  | 'unknown_role'
  | 'inventory_incomplete'
  | 'multiple_direct_changes'
  | 'no_direct_change'
  | 'missing_relationship'
  | 'multiple_roots'
  | 'ambiguous_anchors'
  | 'reachability_unproven'
  | 'proven_relationship';
export type EvidenceLink = Readonly<{
  id: string;
  memberId: string;
  category: string;
  status: string;
  sourceIds: readonly string[];
  reasons: readonly EvidenceReason[];
}>;
export type DecisionUnit = PolicyUnit &
  Readonly<{
    id: string;
    ecosystem: Ecosystem;
    kind: 'standalone' | 'direct_group';
    anchorId: string | null;
    memberIds: readonly string[];
    memberCount: number;
    proofKeys: readonly string[];
    /** Canonical keys of the `unreachable` verdicts a group relied on. */
    verdictKeys: readonly string[];
    /** Informational relationship limits; never C3 sources, coverage limits, or evidence gaps. */
    relationshipLimits: readonly string[];
    relationship: Readonly<{ reason: GroupingReason; nextAction: string }>;
    evidenceLinks: readonly EvidenceLink[];
  }>;
export type UnitInventory = Readonly<{
  packet: Packet;
  units: readonly DecisionUnit[];
}>;
export type DecisionOutcome =
  | Readonly<{ kind: 'advice'; verdict: Verdict }>
  | Readonly<{ kind: 'decision_incomplete' | 'empty_inventory' }>;
export type InventoryGap = Readonly<{
  ecosystem: Ecosystem;
  status: 'partial' | 'unavailable';
  reasons: readonly EvidenceReason[];
  sourceIds: readonly string[];
  nextActions: readonly string[];
}>;
export type DecisionCoverage = Readonly<{
  ok: true;
  outcome: DecisionOutcome;
  inventory: UnitInventory;
  inventoryGaps: readonly InventoryGap[];
  counts: Readonly<{
    changedMembers: number;
    units: number;
    assessedUnits: number;
    unresolvedUnits: number;
    groupedUnits: number;
    standaloneUnits: number;
  }>;
  policyProvenance: Readonly<{ assessments: PolicySummary; withoutAssessments?: PolicySummary }>;
}>;

/** UTF-16 code-unit order, independent of locale. */
function byCodeUnit(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}
function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}
function unitId(
  packet: Packet,
  ecosystem: Ecosystem,
  kind: DecisionUnit['kind'],
  anchorId: string | null,
  memberIds: readonly string[],
) {
  const { repository, pullNumber, headSha } = packet.binding;
  return JSON.stringify([
    repository.id,
    repository.owner.toLowerCase(),
    repository.name.toLowerCase(),
    pullNumber,
    packet.baseSha,
    headSha,
    ecosystem,
    kind,
    anchorId,
    memberIds,
  ]);
}

function roots(change: Change): readonly string[] {
  return [
    ...new Set(
      [change.from, change.to].flatMap((side) => (side && 'root' in side ? [side.root] : [])),
    ),
  ];
}
/**
 * Where a change is made: its dependency root, or its workflow, job and step. A job that calls a
 * reusable workflow has no step.
 */
export function changeLocation(side: NonNullable<Change['from'] | Change['to']>): string {
  return 'root' in side
    ? `root ${side.root}`
    : `${side.workflow}, ${side.jobId}${side.stepIndex === null ? '' : `, step ${side.stepIndex}`}`;
}
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => byCodeUnit(a, b))
        .map(([key, child]) => [key, canonical(child)]),
    );
  return value;
}
/** Each grouping reason's next action; UNIT_TEXT in src/limits.ts is pinned to these texts. */
export const GROUPING_ACTIONS: Readonly<Record<GroupingReason, string>> = {
  independent_change: 'Assess this change using its own evidence.',
  actions_occurrence: 'Assess this exact workflow occurrence using its own evidence.',
  unknown_role: 'Establish the dependency role or assess this change independently.',
  inventory_incomplete: 'Complete the ecosystem inventory; assess known changes independently.',
  multiple_direct_changes:
    'Assess this change independently; current proofs cannot establish a unique changed anchor.',
  no_direct_change: 'Assess this change independently; no changed direct anchor is established.',
  missing_relationship:
    'Obtain an applicable immutable lockfile path or assess this change independently.',
  multiple_roots:
    'Assess this root-moving change and related members independently; groups must stay within one root.',
  ambiguous_anchors:
    'Assess this change independently; several changed direct anchors can reach it.',
  reachability_unproven:
    'Assess this change independently; reachability from every other changed direct candidate is not proven absent.',
  proven_relationship:
    'Assess the group without substituting anchor evidence for any member lookup.',
};
function projectMembers(
  packet: Packet,
  memberIds: readonly string[],
): Omit<PolicyUnit, 'id'> & { evidenceLinks: EvidenceLink[] } {
  const changes = memberIds.map((id) => packet.changes.find((c) => c.id === id)!);
  const evidenceLinks = changes.flatMap((c) =>
    Object.keys(c.evidence)
      // A removed version needs no release evidence, so its absence isn't a gap.
      .filter((category) => c.evidence[category].disposition !== 'unneeded')
      .sort()
      .map((category) => {
        const entry = c.evidence[category];
        return {
          id: JSON.stringify([c.id, category]),
          memberId: c.id,
          category,
          status: entry.status,
          sourceIds: [...entry.sourceIds].sort(),
          reasons: [...entry.reasons].sort(
            (a, b) => EVIDENCE_REASONS.indexOf(a) - EVIDENCE_REASONS.indexOf(b),
          ),
        };
      }),
  );
  const sources = evidenceLinks.map((link) => ({
    id: link.id,
    status: link.status,
    reason: link.reasons[0] ?? '',
    coverageLimits: link.reasons.map((reason) =>
      JSON.stringify([link.memberId, link.category, link.status, reason]),
    ),
    ...(isOptionalSignal(link.category) ? { signal: link.category } : {}),
  }));
  return {
    evidenceLinks,
    sources,
    members: changes.map((c) => {
      const side = c.to ?? c.from!;
      return {
        id: c.id,
        ecosystem: c.ecosystem,
        name: 'action' in side ? side.action : side.name,
        ...(c.from && !('basis' in c)
          ? {
              currentVersion:
                'ref' in c.from ? c.from.ref : 'version' in c.from ? c.from.version : undefined,
            }
          : {}),
        ...(c.to && !('basis' in c)
          ? {
              proposedVersion:
                'ref' in c.to ? c.to.ref : 'version' in c.to ? c.to.version : undefined,
            }
          : {}),
      };
    }),
    findings: packet.findings
      .filter((f) => memberIds.includes(f.memberId))
      .sort((a, b) => byCodeUnit(a.id, b.id)),
    coverageLimits: sources.flatMap((source) => source.coverageLimits),
  };
}
type ReachVerdict = Packet['reachability'][number];
type ReachabilityIndex = Readonly<{
  pairs: ReadonlyMap<string, ReachVerdict>;
  scopes: ReadonlyMap<string, ReachVerdict>;
  anchors: ReadonlySet<string>;
}>;
function indexReachability(packet: Packet): ReachabilityIndex {
  const pairs = new Map<string, ReachVerdict>(),
    scopes = new Map<string, ReachVerdict>();
  for (const v of packet.reachability)
    if (v.memberId === null) scopes.set(JSON.stringify([v.side, v.anchorId]), v);
    else pairs.set(JSON.stringify([v.side, v.anchorId, v.memberId]), v);
  return { pairs, scopes, anchors: new Set(packet.reachability.map((v) => v.anchorId)) };
}
type Assignment = {
  anchorId: string | null;
  reason: GroupingReason;
  proofKeys: string[];
  verdictKeys: string[];
  limits: string[];
};
type Side = 'base' | 'head';
type Eligible = Readonly<{ side: Side; root: string }>;
type Relation = Readonly<{
  packet: Packet;
  change: Change;
  side: Side;
  root: string;
  reachability: ReachabilityIndex;
}>;
const standalone = (reason: GroupingReason, limits: string[] = []): Assignment => ({
  anchorId: null,
  reason,
  proofKeys: [],
  verdictKeys: [],
  limits: limits.sort(byCodeUnit),
});
/** Standalone reason, or the side and instance root the change is grouped by. */
function eligibility(packet: Packet, change: Change): GroupingReason | Eligible {
  if (change.ecosystem === 'actions') return 'actions_occurrence';
  if ('basis' in change) return 'independent_change';
  if (change.role === 'unknown') return 'unknown_role';
  if (change.role === 'direct') return 'independent_change';
  if (packet.coverage[change.ecosystem].status !== 'complete') return 'inventory_incomplete';
  const side = change.kind === 'removal' ? 'base' : 'head';
  const instance = side === 'base' ? change.from : change.to;
  if (!instance) return 'missing_relationship';
  if (roots(change).length !== 1) return 'multiple_roots';
  return { side, root: instance.root };
}
function directAnchors(packet: Packet, change: Change, root: string): Change[] | GroupingReason {
  const candidates = packet.changes.filter(
    (c) => !('basis' in c) && c.ecosystem === change.ecosystem && roots(c).includes(root),
  );
  if (candidates.some((c) => c.role === 'unknown')) return 'unknown_role';
  const anchors = candidates.filter((c) => c.role === 'direct');
  return anchors.length ? anchors : 'no_direct_change';
}
const proven = ({ packet, change, side }: Relation, anchor: Change): string[] =>
  packet.relationships
    .filter((p) => p.fromId === anchor.id && p.toId === change.id && p.side === side)
    .map((p) => JSON.stringify(canonical(p)))
    .sort();
function singleAnchor(rel: Relation, anchor: Change): Assignment {
  if (roots(anchor).length !== 1) return standalone('multiple_roots');
  const proofKeys = proven(rel, anchor);
  if (!proofKeys.length) return standalone('missing_relationship');
  return {
    anchorId: anchor.id,
    reason: 'proven_relationship',
    proofKeys,
    verdictKeys: [],
    limits: [],
  };
}
/** Evidence that `other` cannot reach the change, or the limits explaining why not. */
function excludeAnchor(rel: Relation, other: Change): { verdictKeys: string[]; limits: string[] } {
  const { change, side, root, reachability } = rel;
  const used = change.kind === 'update' ? (['base', 'head'] as const) : ([side] as const);
  const counted = used.filter((s) => {
    const step = s === 'base' ? other.from : other.to;
    return step !== null && 'root' in step && step.root === root;
  });
  const verdictKeys: string[] = [],
    limits: string[] = [];
  if (!counted.length) limits.push(JSON.stringify(['blocked', change.id, other.id]));
  for (const s of counted) {
    const v = reachability.pairs.get(JSON.stringify([s, other.id, change.id]));
    if (v?.outcome === 'unreachable') {
      verdictKeys.push(JSON.stringify(canonical(v)));
      continue;
    }
    const known = v ?? reachability.scopes.get(JSON.stringify([s, other.id]));
    limits.push(
      JSON.stringify([
        'reachability',
        change.id,
        other.id,
        s,
        known?.outcome ?? 'missing',
        known?.reasons ?? [],
      ]),
    );
  }
  return { verdictKeys, limits };
}
function multiAnchor(rel: Relation, anchors: Change[]): Assignment {
  // Legacy: no record names any candidate, so absence was never evidenced for this root.
  if (!anchors.some((c) => rel.reachability.anchors.has(c.id)))
    return standalone('multiple_direct_changes');
  const proofs = new Map(anchors.map((c) => [c, proven(rel, c)] as const));
  const reaching = anchors.filter((c) => proofs.get(c)!.length);
  if (reaching.length > 1)
    return standalone(
      'ambiguous_anchors',
      reaching.flatMap((c) =>
        proofs
          .get(c)!
          .map((key) => JSON.stringify(['ambiguous_anchors', rel.change.id, c.id, key])),
      ),
    );
  if (!reaching.length) return standalone('missing_relationship');
  const anchor = reaching[0];
  if (roots(anchor).length !== 1) return standalone('multiple_roots');
  const excluded = anchors.filter((c) => c !== anchor).map((c) => excludeAnchor(rel, c));
  const limits = excluded.flatMap((e) => e.limits);
  if (limits.length) return standalone('reachability_unproven', limits);
  return {
    anchorId: anchor.id,
    reason: 'proven_relationship',
    proofKeys: proofs.get(anchor)!,
    verdictKeys: excluded.flatMap((e) => e.verdictKeys).sort(),
    limits: [],
  };
}
function grouping(packet: Packet, change: Change, reachability: ReachabilityIndex): Assignment {
  // ponytail: scans stay bounded by limit:packet.changesMax changes and twice as many proofs;
  // at 256 they took under 3% of a largest-expansion run (L11 exit D1(b)). Index if that grows.
  const eligible = eligibility(packet, change);
  if (typeof eligible === 'string') return standalone(eligible);
  const anchors = directAnchors(packet, change, eligible.root);
  if (typeof anchors === 'string') return standalone(anchors);
  const rel: Relation = { packet, change, ...eligible, reachability };
  return anchors.length === 1 ? singleAnchor(rel, anchors[0]) : multiAnchor(rel, anchors);
}

/** Accepts only T4-validated packets from trusted orchestration; no validation or I/O occurs here.
 * IDs and ordering use canonical tuples and UTF-16 code-unit order. Returns a detached frozen snapshot.
 */
export function formDecisionUnits(input: Packet): UnitInventory {
  const packet = structuredClone(input);
  const reachability = indexReachability(packet);
  const assignments = new Map(packet.changes.map((c) => [c.id, grouping(packet, c, reachability)]));
  const groups = new Map<string, { members: string[]; proofs: string[]; verdicts: string[] }>();
  for (const c of packet.changes) {
    const assignment = assignments.get(c.id)!;
    if (assignment.anchorId === null) continue;
    const group = groups.get(assignment.anchorId) ?? {
      members: [assignment.anchorId],
      proofs: [],
      verdicts: [],
    };
    group.members.push(c.id);
    group.proofs.push(...assignment.proofKeys);
    group.verdicts.push(...assignment.verdictKeys);
    groups.set(assignment.anchorId, group);
  }
  const units: DecisionUnit[] = packet.changes.flatMap((c) => {
    const assignment = assignments.get(c.id)!;
    if (assignment.anchorId !== null) return [];
    const group = groups.get(c.id),
      kind = group ? 'direct_group' : 'standalone';
    const memberIds = group ? group.members.sort() : [c.id];
    const anchorId = group ? c.id : null,
      reason = group ? 'proven_relationship' : assignment.reason;
    return [
      {
        ...projectMembers(packet, memberIds),
        id: unitId(packet, c.ecosystem, kind, anchorId, memberIds),
        ecosystem: c.ecosystem,
        kind,
        anchorId,
        memberIds,
        memberCount: memberIds.length,
        proofKeys: group ? group.proofs.sort() : [],
        verdictKeys: group ? group.verdicts.sort() : [],
        relationshipLimits: group ? [] : assignment.limits,
        relationship: { reason, nextAction: GROUPING_ACTIONS[reason] },
      },
    ];
  });
  units.sort((a, b) => byCodeUnit(a.id, b.id));
  return freeze({ packet, units });
}

/** Applies existing C3 rules using trusted config and caller-supplied epoch milliseconds.
 * Failed configuration returns C3's failure without an evaluation or fallback policy.
 */
export function evaluateUnitPolicy(
  inventory: UnitInventory,
  config: Parameters<typeof evaluatePolicy>[0],
  evaluatedAt: number,
) {
  return freeze(evaluatePolicy(config, inventory.units, evaluatedAt));
}

const recovery: Record<EvidenceReason, string> = {
  permission: 'Restore inventory read permission and re-run CI.',
  rate_limit: 'Re-run CI after the inventory request limit resets.',
  timeout: 'Re-run CI to retry the timed-out inventory read.',
  missing: 'Supply the missing immutable inventory input and re-run CI.',
  malformed: 'Correct the malformed inventory input or collector and re-run CI.',
  unsupported: 'Add reviewed support for the inventory format before re-running CI.',
  truncated: 'Collect all inventory pages and bounded inputs before re-running CI.',
  budget: 'Split the dependency PR or review the inventory budget before re-running CI.',
  conflict: 'Reconcile conflicting inventory sources and re-run CI.',
  unknown: 'Investigate the inventory failure and re-run CI.',
};

/** Accepts only M2/caller-validated states for this inventory and the same config/time used for analysis.
 * Omitted states argument means pre-analysis; an explicit empty map means missing post-analysis results.
 * The sole authoritative outcome is separate from nested C3 provenance and grants no execution success.
 */
export function summarizeDecisionCoverage(
  inventory: UnitInventory,
  config: Parameters<typeof evaluatePolicy>[0],
  evaluatedAt: number,
  states?: Readonly<Partial<Record<string, AssessmentState>>>,
): DecisionCoverage | Extract<ReturnType<typeof evaluatePolicy>, { ok: false }> {
  const evaluation = evaluateUnitPolicy(inventory, config, evaluatedAt);
  if (!evaluation.ok) return evaluation;
  const assessments = summarizePolicy(
    evaluation,
    states ??
      Object.fromEntries(
        inventory.units.map((unit) => [
          unit.id,
          {
            state: 'unattempted',
            reason: 'Analysis has not been attempted.',
            nextAction: 'Run analysis for this decision unit.',
            coverageLimits: [],
          },
        ]),
      ),
  );
  const inventoryGaps: InventoryGap[] = (['npm', 'actions', 'uv'] as const).flatMap((ecosystem) => {
    const coverage = inventory.packet.coverage[ecosystem];
    if (coverage.status !== 'partial' && coverage.status !== 'unavailable') return [];
    const reasons = [...coverage.reasons].sort(
      (a, b) => EVIDENCE_REASONS.indexOf(a) - EVIDENCE_REASONS.indexOf(b),
    );
    return [
      {
        ecosystem,
        status: coverage.status,
        reasons,
        sourceIds: [...coverage.sourceIds].sort(),
        nextActions: reasons.map((reason) => `${ecosystem}: ${recovery[reason]}`),
      },
    ];
  });
  const withoutAssessments = inventoryGaps.length ? summarizePolicy(evaluation, {}) : undefined;
  const decision = withoutAssessments?.decision ?? assessments.decision;
  let outcome: DecisionOutcome;
  if (inventoryGaps.length)
    outcome =
      decision === 'do_not_merge'
        ? { kind: 'advice', verdict: decision }
        : { kind: 'decision_incomplete' };
  else if (!inventory.units.length) outcome = { kind: 'empty_inventory' };
  else
    outcome =
      decision === 'decision_incomplete'
        ? { kind: 'decision_incomplete' }
        : { kind: 'advice', verdict: decision };
  return freeze({
    ok: true,
    outcome,
    inventory: structuredClone(inventory),
    inventoryGaps,
    counts: {
      changedMembers: inventory.packet.changes.length,
      units: inventory.units.length,
      assessedUnits: inventory.units.length - assessments.unresolvedUnits.length,
      unresolvedUnits: assessments.unresolvedUnits.length,
      groupedUnits: inventory.units.filter((unit) => unit.kind === 'direct_group').length,
      standaloneUnits: inventory.units.filter((unit) => unit.kind === 'standalone').length,
    },
    policyProvenance: { assessments, ...(withoutAssessments ? { withoutAssessments } : {}) },
  });
}
