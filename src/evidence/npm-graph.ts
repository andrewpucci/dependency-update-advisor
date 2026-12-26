import { isDeepStrictEqual, types } from 'node:util';
import { createHash } from 'node:crypto';
import { parseReviewBinding } from '../event.js';
import {
  EVIDENCE_REASONS,
  packetLimits,
  type PacketChange,
  type ReachabilityVerdict,
  type RelationshipProof,
  type NpmSide,
} from '../schema.js';
import type { Finding } from '../policy.js';
import type { NpmInventoryResult, NpmRootSide } from './npm.js';
import { fitRetained } from './optional-retained.js';
import {
  byCodeUnit,
  capStopResult,
  CollectorFailure,
  failureResult,
  type CapStopResult,
} from './common.js';
import { resolveMultiAnchor } from './multi-anchor.js';
import {
  closureFrom,
  closurePath,
  sideGraph,
  supportedTargets,
  type Closure,
  type SideGraph,
} from './npm-reach.js';
import {
  createNpmRegistryReader,
  interpretNpmLifecycle,
  type NpmRegistryDependencies,
  type NpmMetadataResult,
  type NpmLifecycleSide,
} from './npm-registry.js';

type Inventory = Extract<NpmInventoryResult, { kind: 'inventory' }>;
type NpmProof = Extract<RelationshipProof, { ecosystem: 'npm' }>;
type Resolved = Exclude<Extract<PacketChange, { ecosystem: 'npm' }>, { basis: 'declaration' }>;
export type NpmGraphLimits = Readonly<{ maxGraphWork: number; maxRetainedBytes: number }>;
/** A packet cap the npm contribution alone exceeds: the register id and the measured count. */
type PacketCapStop = CapStopResult<
  'packet.changes' | 'packet.sources' | 'packet.relationships' | 'packet.findings' | 'packet.bytes'
>;
/**
 * A `budget` stop names the register cap it exceeded and the count it measured: a packet cap, the
 * graph's `w2.graph.maxGraphWork` or `w2.graph.maxRetainedBytes`, or N1's retained-bytes cap.
 */
export type NpmGraphResult =
  | Exclude<NpmInventoryResult, Inventory>
  | CapStopResult
  | (Inventory & {
      readonly relationships: readonly NpmProof[];
      /** Proofs beyond the one a group needs; the packet assembler may drop them to fit budgets. */
      readonly optionalRelationships: readonly NpmProof[];
      /** Per-pair absence evidence and scope limits; optional, and the assembler owns dropping it. */
      readonly reachability: readonly ReachabilityVerdict[];
      readonly findings: readonly Finding[];
    });
/** An npm graph failure; a `budget` failure always names the register cap that stopped it. */
class GraphFailure extends CollectorFailure {}
function need(value: unknown): asserts value {
  if (!value) throw new Error('invalid graph');
}
function own<T>(map: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(map, key) ? map[key] : undefined;
}
function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}
/** `maximum` is the graph's work cap, `limit:w2.graph.maxGraphWork`; a stop counts the work spent. */
function budget(maximum: number) {
  let remaining = maximum;
  return () => {
    if (--remaining < 0)
      throw new GraphFailure('budget', {
        limit: 'w2.graph.maxGraphWork',
        count: maximum - remaining,
      });
  };
}
/** Rejects accessors and proxies before cloning or serialization can execute caller code. */
function plain(value: unknown, spend: () => void) {
  const queue = [value];
  const seen = new Set<object>();
  while (queue.length) {
    spend();
    const item = queue.pop();
    if (!item || typeof item !== 'object') {
      need(item === null || ['string', 'number', 'boolean'].includes(typeof item));
      continue;
    }
    need(!types.isProxy(item));
    if (seen.has(item)) continue;
    seen.add(item);
    const array = Array.isArray(item);
    need(Object.getPrototypeOf(item) === (array ? Array.prototype : Object.prototype));
    for (const key of Reflect.ownKeys(item)) {
      if (array && key === 'length') continue;
      const d = Object.getOwnPropertyDescriptor(item, key)!;
      need(typeof key === 'string' && 'value' in d && d.enumerable);
      queue.push(d.value);
    }
  }
}
function validLimits(limits: NpmGraphLimits) {
  need(
    limits &&
      [limits.maxGraphWork, limits.maxRetainedBytes].every((n) => Number.isSafeInteger(n) && n > 0),
  );
}
function checkSide(
  root: string,
  side: NpmRootSide,
  revision: 'base' | 'head',
  inventory: Inventory,
) {
  if (side.state !== 'present') return;
  const source = inventory.sources.find((s) => s.id === side.lockId);
  need(
    source?.kind === 'file' && source.status === 'available' && source.provenance.kind === 'file',
  );
  const p = source.provenance;
  need(
    p.revision === revision &&
      p.sha === (revision === 'base' ? inventory.binding.baseSha : inventory.binding.headSha),
  );
  need(isDeepStrictEqual(p.repository, inventory.binding.repository));
  need(p.path === (root === '.' ? '' : root + '/') + 'package-lock.json');
  for (const [path, node] of Object.entries(side.packages)) {
    if (node.instance)
      need(
        node.instance.root === root &&
          node.instance.lockPath === path &&
          node.instance.sourceId === side.lockId,
      );
  }
}
function checkChanges(inventory: Inventory) {
  const ids = new Map(inventory.sources.map((source) => [source.id, source]));
  need(ids.size === inventory.sources.length);
  for (const change of inventory.changes) {
    need(change.ecosystem === 'npm');
    if (!resolved(change)) continue;
    for (const [revision, side] of [
      ['base', change.from],
      ['head', change.to],
    ] as const) {
      if (!side) continue;
      const source = ids.get(side.sourceId);
      need(
        source?.kind === 'file' &&
          source.status === 'available' &&
          source.provenance.kind === 'file' &&
          source.memberIds.includes(change.id),
      );
      need(source.provenance.revision === revision);
      const snapshot = inventory.roots.find((root) => root.root === side.root)?.[revision];
      if (!snapshot || snapshot.state !== 'present') continue;
      const node = own(snapshot.packages, side.lockPath)?.instance;
      need(node && isDeepStrictEqual({ ...node, sourceId: '' }, { ...side, sourceId: '' }));
      const lock = ids.get(snapshot.lockId!);
      need(lock && isDeepStrictEqual(lock.provenance, source.provenance));
    }
  }
}
/**
 * N1's result when it has no inventory: `kind` alone, or `unavailable` with a fixed reason and, for
 * a stop at N1's retained-bytes cap, that cap and its count. Anything else is not authentic N1 data.
 */
function checkStopped(inventory: Exclude<NpmInventoryResult, { kind: 'inventory' }>) {
  const has = (fields: string[]) =>
    isDeepStrictEqual(Object.keys(inventory).sort(byCodeUnit), fields.sort(byCodeUnit));
  if (inventory.kind !== 'unavailable') {
    need(has(['kind']));
    return;
  }
  const capped = Object.hasOwn(inventory, 'limit') || Object.hasOwn(inventory, 'count');
  need(
    has(capped ? ['kind', 'reason', 'limit', 'count'] : ['kind', 'reason']) &&
      EVIDENCE_REASONS.includes(inventory.reason),
  );
  if (!capped) return;
  const { limit, count } = inventory as CapStopResult;
  need(
    inventory.reason === 'budget' &&
      limit === 'w2.npm.maxRetainedBytes' &&
      Number.isSafeInteger(count) &&
      count >= 0,
  );
}
function parse(value: unknown) {
  need(value && typeof value === 'object' && !types.isProxy(value));
  const descriptors = Object.getOwnPropertyDescriptors(value);
  for (const key of ['inventory', 'binding', 'limits'])
    need(descriptors[key] && 'value' in descriptors[key]);
  const limits = descriptors.limits.value as NpmGraphLimits;
  // Inspect the limits envelope before reading numeric members.
  need(limits && !types.isProxy(limits));
  for (const key of ['maxGraphWork', 'maxRetainedBytes'])
    need('value' in (Object.getOwnPropertyDescriptor(limits, key) ?? {}));
  validLimits(limits);
  const spend = budget(limits.maxGraphWork);
  plain(value, spend);
  // `maxRetainedBytes` is `limit:w2.graph.maxRetainedBytes`, which every caller passes.
  const size = Buffer.byteLength(JSON.stringify(value));
  if (size > limits.maxRetainedBytes) failBudget(size);
  const binding = parseReviewBinding(descriptors.binding.value);
  need(binding);
  const inventory = descriptors.inventory.value as NpmInventoryResult;
  need(['inventory', 'invalid', 'obsolete', 'unavailable'].includes(inventory.kind));
  if (inventory.kind === 'inventory') {
    need(isDeepStrictEqual(binding, inventory.binding));
    need(new Set(inventory.changes.map((c) => c.id)).size === inventory.changes.length);
    checkChanges(inventory);
    for (const root of inventory.roots) {
      need(Array.isArray(root.overridden));
      checkSide(root.root, root.base, 'base', inventory);
      checkSide(root.root, root.head, 'head', inventory);
    }
  } else checkStopped(inventory);
  return { inventory, binding, limits, spend };
}
function resolved(change: PacketChange): change is Resolved {
  return change.ecosystem === 'npm' && !('basis' in change);
}
function roots(change: Resolved) {
  return [...new Set([change.from?.root, change.to?.root].filter((r) => r !== undefined))];
}
const explanations = {
  inventory_incomplete: 'Relationship unproven because npm inventory is incomplete.',
  multiple_roots: 'Relationship unproven across multiple roots.',
  unknown_role: 'Relationship unproven because a package role is unknown.',
  multiple_direct_changes: 'Relationship unproven with multiple changed direct dependencies.',
  no_direct_change: 'Relationship unproven without a changed direct anchor.',
  missing_relationship:
    'No supported immutable path proved this relationship; it remains unproven.',
  wrong_side: 'Relationship unproven because the anchor does not exist on the required side.',
  source_split: 'Relationship unproven within the original lock-source membership limits.',
  snapshot_missing: 'Relationship unproven because an immutable graph snapshot is unavailable.',
  path_limit: 'Relationship unproven because the full path exceeds the packet limit.',
  ambiguous_anchors:
    'Relationship unproven because several changed direct dependencies can reach this member.',
  shared:
    'This member is also reachable from an unchanged direct dependency; grouping does not establish exclusive ownership or causation.',
  sharing_unknown:
    'It is unknown whether an unchanged direct dependency also reaches this member, because an npm override applies on the way; grouping does not establish exclusive ownership or causation.',
  overridden_edge:
    'Relationship unproven because an npm override applies to an edge the search could not follow.',
  budget: 'Relationship search is incomplete because its graph-work budget was exhausted.',
} as const;
type Observation = keyof typeof explanations;
function note(member: Resolved, reason: Observation): Finding {
  const side = member.kind === 'removal' ? member.from : member.to;
  need(side);
  const id = createHash('sha256')
    .update(JSON.stringify([member.id, reason]))
    .digest('hex');
  return {
    id: 'npm:relationship:' + id,
    memberId: member.id,
    kind: 'informational',
    detail: explanations[reason],
    rationale: 'Grouping preserves each installed instance and its own research requirements.',
    references: [side.sourceId],
    remediation: ['Assess this member and any concrete unanswered evidence questions.'],
    validation: ['Inspect the cited immutable lockfile and the exact member instance.'],
  };
}
function eligible(inventory: Inventory, member: Resolved): Resolved | Observation {
  const root = roots(member);
  if (member.role === 'unknown') return 'unknown_role';
  if (root.length !== 1) return 'multiple_roots';
  if (inventory.coverage.status !== 'complete') return 'inventory_incomplete';
  const candidates = inventory.changes.filter(resolved).filter((c) => roots(c).includes(root[0]));
  if (candidates.some((c) => c.role === 'unknown')) return 'unknown_role';
  const anchors = candidates.filter((c) => c.role === 'direct');
  if (anchors.length !== 1) return anchors.length ? 'multiple_direct_changes' : 'no_direct_change';
  return roots(anchors[0]).length === 1 ? anchors[0] : 'multiple_roots';
}
/** The shortest canonical path, or why there is none. */
function pathTo(
  graph: SideGraph,
  start: NpmSide,
  end: NpmSide,
  spend: () => void,
): NpmSide[] | Observation {
  // First discovery keeps the shortest canonical parent; paths are rebuilt only on success.
  const queue = [start],
    parents = new Map<string, NpmSide | null>([[start.lockPath, null]]);
  let overridden = false;
  const onOverridden = () => {
    overridden = true;
  };
  for (let i = 0; i < queue.length; i++) {
    spend();
    const step = queue[i],
      node = own(graph.snapshot.packages, step.lockPath);
    if (step.lockPath === end.lockPath) {
      const path: NpmSide[] = [];
      for (let at: NpmSide | null = step; at; at = parents.get(at.lockPath)!) path.unshift(at);
      return path;
    }
    if (!node) continue;
    for (const target of supportedTargets(graph, step.lockPath, node, spend, { onOverridden })) {
      if (!parents.has(target.lockPath)) {
        parents.set(target.lockPath, step);
        queue.push(target);
      }
    }
  }
  return overridden ? 'overridden_edge' : 'missing_relationship';
}
function proofFor(
  inventory: Inventory,
  member: Resolved,
  spend: () => void,
): NpmProof | Observation {
  const anchor = eligible(inventory, member);
  if (typeof anchor === 'string') return anchor;
  const side = member.kind === 'removal' ? 'base' : 'head';
  const start = side === 'head' ? anchor.to : anchor.from;
  const end = side === 'head' ? member.to : member.from;
  if (!start || !end) return 'wrong_side';
  if (start.sourceId !== end.sourceId) return 'source_split';
  const root = inventory.roots.find((r) => r.root === end.root);
  if (root?.[side].state !== 'present') return 'snapshot_missing';
  const path = pathTo(sideGraph(root, side), start, end, spend);
  if (typeof path === 'string') return path;
  if (path.length > packetLimits().pathInstances) return 'path_limit';
  return {
    fromId: anchor.id,
    toId: member.id,
    ecosystem: 'npm',
    side,
    sourceId: start.sourceId,
    // N1 snapshots cite the original file record; endpoints may cite an equivalent member-scoped copy.
    path: path.map((step) => ({ ...step, sourceId: start.sourceId })),
  };
}
/** The instances reachable from `starts`; `follow` also takes overridden edges. */
function reachFrom(
  graph: SideGraph,
  starts: readonly NpmSide[],
  spend: () => void,
  follow = false,
) {
  const queue = [...starts],
    seen = new Set(queue.map((s) => s.lockPath));
  for (let i = 0; i < queue.length; i++) {
    spend();
    const node = own(graph.snapshot.packages, queue[i].lockPath);
    if (!node) continue;
    for (const target of supportedTargets(graph, queue[i].lockPath, node, spend, { follow })) {
      if (!seen.has(target.lockPath)) {
        seen.add(target.lockPath);
        queue.push(target);
      }
    }
  }
  return seen;
}
/**
 * Instances the unchanged direct slots of one root/side reach, and those they might reach through
 * overridden edges. Computed once per attempt.
 */
function unchangedReach(
  inventory: Inventory,
  root: string,
  side: 'base' | 'head',
  spend: () => void,
) {
  const graph = sideGraph(
      inventory.roots.find((r) => r.root === root)!,
      side,
    ),
    { snapshot } = graph;
  const changedSlots = new Set(
    inventory.changes
      .filter(resolved)
      .map((c) => (side === 'head' ? c.to : c.from))
      .filter((s) => s?.root === root)
      .map((s) => s!.lockPath),
  );
  const starts: NpmSide[] = [];
  for (const key of Object.keys(snapshot.declarations ?? {}).sort()) {
    spend();
    const slot = 'node_modules/' + key;
    const start = changedSlots.has(slot) ? undefined : own(snapshot.packages, slot)?.instance;
    if (start) starts.push(start);
  }
  const known = reachFrom(graph, starts, spend);
  return { known, possible: graph.overridden.size ? reachFrom(graph, starts, spend, true) : known };
}
/** A retained-bytes stop at `limit:w2.graph.maxRetainedBytes`, with the size it measured. */
function failBudget(bytes: number): never {
  throw new GraphFailure('budget', { limit: 'w2.graph.maxRetainedBytes', count: bytes });
}
const isBudget = (error: unknown) => error instanceof GraphFailure && error.reason === 'budget';
type Candidate = Readonly<{
  change: Resolved;
  closures: Partial<Record<'base' | 'head', Closure>>;
}>;
/** One closure per changed direct anchor per side in this root; an incomplete one becomes a scope record. */
function candidatesFor(
  inventory: Inventory,
  root: string,
  spend: () => void,
  reachability: ReachabilityVerdict[],
): Candidate[] {
  const anchors = inventory.changes
    .filter(resolved)
    .filter((c) => c.role === 'direct' && roots(c).includes(root))
    .sort(byId);
  return anchors.map((change) => {
    const closures: Candidate['closures'] = {};
    for (const side of ['base', 'head'] as const) {
      const step = side === 'head' ? change.to : change.from,
        snapshots = inventory.roots.find((r) => r.root === root);
      if (!step || step.root !== root) continue;
      // An anchor whose traversal never started is still unfinished and keeps its own scope record.
      const closure =
        snapshots?.[side].state === 'present'
          ? closureFrom(sideGraph(snapshots, side), step, spend, isBudget)
          : undefined;
      if (closure) closures[side] = closure;
      const limit = closure
        ? closure.limit
        : ({ outcome: 'failed', reasons: ['missing'] } as const);
      if (limit)
        reachability.push({
          ecosystem: 'npm',
          side,
          sourceId: step.sourceId,
          anchorId: change.id,
          memberId: null,
          outcome: limit.outcome,
          reasons: [...limit.reasons],
        });
    }
    return { change, closures };
  });
}
/** Sides T5 counts for a member: both for an update, the one existing side otherwise. */
const sidesUsed = (member: Resolved) =>
  member.kind === 'update'
    ? (['base', 'head'] as const)
    : ([member.kind === 'removal' ? 'base' : 'head'] as const);
type Claim = 'base' | 'head';
/** Proofs from up to two reaching anchors; `blocked` records why one could not be proven. */
function reachingProofs(
  member: Resolved,
  claim: Claim,
  end: NonNullable<Resolved['to']>,
  reaching: readonly Candidate[],
) {
  const proofs: NpmProof[] = [];
  let blocked: Observation | null = null;
  for (const candidate of reaching.slice(0, 2)) {
    const start = claim === 'head' ? candidate.change.to : candidate.change.from;
    const path = closurePath(candidate.closures[claim]!, end.lockPath)!;
    if (!start || start.sourceId !== end.sourceId) blocked = 'source_split';
    else if (path.length > packetLimits().pathInstances) blocked = 'path_limit';
    else
      proofs.push({
        fromId: candidate.change.id,
        toId: member.id,
        ecosystem: 'npm',
        side: claim,
        sourceId: start.sourceId,
        path: path.map((step) => ({ ...step, sourceId: start.sourceId })),
      });
  }
  return { proofs, blocked };
}
/** Unreachable verdicts for `other`; a pair with no record is unknown, so any doubt (limit, reach, source split) omits it. */
function unreachableVerdicts(member: Resolved, other: Candidate): ReachabilityVerdict[] {
  const verdicts: ReachabilityVerdict[] = [];
  for (const side of sidesUsed(member)) {
    const closure = other.closures[side],
      mine = side === 'head' ? member.to : member.from,
      theirs = side === 'head' ? other.change.to : other.change.from;
    if (!closure || closure.limit || !mine || !theirs) continue;
    if (closure.steps.has(mine.lockPath) || theirs.sourceId !== mine.sourceId) continue;
    verdicts.push({
      ecosystem: 'npm',
      side,
      sourceId: theirs.sourceId,
      anchorId: other.change.id,
      memberId: member.id,
      outcome: 'unreachable',
      reasons: [],
    });
  }
  return verdicts;
}
/** Why no candidate reaches the member: an unavailable snapshot or a cut-short search is not a missing path. */
function noReach(candidates: readonly Candidate[], claim: Claim, present: boolean): Observation {
  if (!present) return 'snapshot_missing';
  const closures = candidates.flatMap((c) => c.closures[claim] ?? []);
  if (closures.some((c) => c.exhausted)) return 'budget';
  if (closures.some((c) => c.overridden)) return 'overridden_edge';
  if (closures.some((c) => c.limit)) return 'budget';
  return 'missing_relationship';
}
function multiAnchor(member: Resolved, candidates: readonly Candidate[], present: boolean) {
  const claim = member.kind === 'removal' ? 'base' : 'head',
    end = claim === 'base' ? member.from : member.to;
  if (!end) return { proofs: [], verdicts: [], observation: 'wrong_side' as Observation };
  return resolveMultiAnchor<Candidate, NpmProof, ReachabilityVerdict, Observation>({
    candidates,
    reaches: (candidate) => candidate.closures[claim]?.steps.has(end.lockPath) ?? false,
    noReach: () => noReach(candidates, claim, present),
    ambiguityProofs: (reaching) => reachingProofs(member, claim, end, reaching).proofs,
    soleProof: (candidate): NpmProof | Observation => {
      const found = reachingProofs(member, claim, end, [candidate]);
      return found.proofs[0] ?? found.blocked ?? 'missing_relationship';
    },
    isProof: (value): value is NpmProof => typeof value !== 'string',
    ambiguous: 'ambiguous_anchors',
    unreachable: (candidate) => unreachableVerdicts(member, candidate),
  });
}
type ProofState = Readonly<{
  optionalRelationships: NpmProof[];
  reachability: ReachabilityVerdict[];
  findings: Finding[];
  candidatesByRoot: Map<string, Candidate[]>;
}>;
/** Resolves a member whose root has several direct anchors; null when no proof survives. */
function resolveMulti(
  inventory: Inventory,
  member: Resolved,
  spend: () => void,
  state: ProofState,
): NpmProof | null {
  const root = roots(member)[0];
  const candidates =
    state.candidatesByRoot.get(root) ?? candidatesFor(inventory, root, spend, state.reachability);
  state.candidatesByRoot.set(root, candidates);
  const claim = member.kind === 'removal' ? 'base' : 'head';
  const present = inventory.roots.find((r) => r.root === root)?.[claim].state === 'present';
  const multi = multiAnchor(member, candidates, present);
  state.reachability.push(...multi.verdicts);
  state.optionalRelationships.push(...multi.proofs.slice(1));
  if (multi.observation) state.findings.push(note(member, multi.observation));
  return multi.proofs[0] ?? null;
}
/** Records the member's proof or finding; a budget failure becomes a finding. */
function recordMember(
  inventory: Inventory,
  member: Resolved,
  spend: () => void,
  state: ProofState,
  relationships: NpmProof[],
  sharing: (proof: NpmProof) => Observation | null,
) {
  try {
    let result: NpmProof | Observation | null = proofFor(inventory, member, spend);
    if (result === 'multiple_direct_changes')
      result = resolveMulti(inventory, member, spend, state);
    if (!result) return;
    if (typeof result === 'string') state.findings.push(note(member, result));
    else {
      relationships.push(result);
      const observed = sharing(result);
      if (observed) state.findings.push(note(member, observed));
    }
  } catch (error) {
    if (!(error instanceof GraphFailure)) throw error;
    state.findings.push(note(member, 'budget'));
  }
}
function collectProofs(inventory: Inventory, spend: () => void) {
  const relationships: NpmProof[] = [],
    reach = new Map<string, ReturnType<typeof unchangedReach>>(),
    state: ProofState = {
      optionalRelationships: [],
      reachability: [],
      findings: [],
      candidatesByRoot: new Map(),
    };
  const sharing = (proof: NpmProof): Observation | null => {
    const end = proof.path.at(-1)!,
      key = JSON.stringify([end.root, proof.side]);
    if (!reach.has(key)) reach.set(key, unchangedReach(inventory, end.root, proof.side, spend));
    const { known, possible } = reach.get(key)!;
    if (known.has(end.lockPath)) return 'shared';
    return possible.has(end.lockPath) ? 'sharing_unknown' : null;
  };
  for (const member of [...inventory.changes].sort(byId)) {
    if (resolved(member) && member.role !== 'direct')
      recordMember(inventory, member, spend, state, relationships, sharing);
  }
  state.reachability.sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
  const { optionalRelationships, reachability, findings } = state;
  return { relationships, optionalRelationships, reachability, findings };
}
function graphResult({ inventory, limits, spend }: ReturnType<typeof parse>): NpmGraphResult {
  if (inventory.kind !== 'inventory') return freeze(structuredClone(inventory));
  const { relationships, optionalRelationships, reachability, findings } = collectProofs(
    inventory,
    spend,
  );
  const result = {
    ...inventory,
    changes: [...inventory.changes].sort(byId),
    roots: [...inventory.roots].sort((a, b) => (a.root < b.root ? -1 : 1)),
    sources: [...inventory.sources].sort(byId),
    relationships,
    optionalRelationships,
    reachability,
    findings: findings.sort(byId),
  };
  return freeze(structuredClone(fitRetained(result, limits.maxRetainedBytes, failBudget)));
}
function byId(a: { id: string }, b: { id: string }) {
  return a.id < b.id ? -1 : 1;
}
function failure(error: unknown): NpmGraphResult {
  return error instanceof GraphFailure ? failureResult(error) : { kind: 'invalid' };
}
/** Uses authentic N1 snapshots and an independently verified binding; no I/O occurs.
 * Limits count cumulative graph/validation work and UTF-8 retained bytes. Output is detached and frozen.
 */
export function proveNpmRelationships(value: unknown): NpmGraphResult {
  try {
    return graphResult(parse(value));
  } catch (error) {
    return failure(error);
  }
}
async function lifecycleInput(
  graph: Inventory,
  change: Resolved,
  reader: { read: (value: unknown) => Promise<NpmMetadataResult> },
) {
  const result: { base?: NpmLifecycleSide; head?: NpmLifecycleSide } = {};
  for (const [side, instance] of [
    ['base', change.from],
    ['head', change.to],
  ] as const) {
    if (!instance) continue;
    const snapshot = graph.roots.find((root) => root.root === instance.root)?.[side];
    const node =
      snapshot?.state === 'present' ? own(snapshot.packages, instance.lockPath) : undefined;
    if (!node?.instance) continue;
    const metadata = await reader.read({
      name: instance.name,
      version: instance.version,
      source: instance.source,
      integrity: node.integrity,
    });
    result[side] = { node, metadata };
  }
  return result;
}
/** The first packet cap the npm contribution exceeds, or null when it fits every cap. */
function packetBounds(graph: Extract<NpmGraphResult, { kind: 'inventory' }>): PacketCapStop | null {
  const counted = [
    ['packet.changes', graph.changes.length, packetLimits().changes],
    ['packet.sources', graph.sources.length, packetLimits().sources],
    ['packet.relationships', graph.relationships.length, packetLimits().relationships],
    ['packet.findings', graph.findings.length, packetLimits().findings],
  ] as const;
  const over = counted.find(([, count, cap]) => count > cap);
  if (over) return capStopResult(over[0], over[1]);
  const { changes, sources, relationships, findings } = graph;
  // Serialized only once every count fits, so an oversized inventory is never stringified.
  const bytes = Buffer.byteLength(JSON.stringify({ changes, sources, relationships, findings }));
  return bytes > packetLimits().bytes ? capStopResult('packet.bytes', bytes) : null;
}
/** Enriches authentic N1 evidence through one bounded attempt, retaining exact inventory/source identities.
 * Dependencies are trusted transport/clock injection. Invalid or overflowing results expose no partial packet.
 * Total registry duration starts after bounded input validation and includes graph traversal and metadata reads.
 */
export async function enrichNpmEvidence(
  value: unknown,
  deps: NpmRegistryDependencies,
): Promise<NpmGraphResult> {
  try {
    const parsed = parse(value);
    if (parsed.inventory.kind !== 'inventory') return graphResult(parsed);
    const reader = createNpmRegistryReader((value as { limits: unknown }).limits, deps);
    if (reader.kind !== 'ready') return { kind: 'invalid' };
    const graph = graphResult(parsed);
    if (graph.kind !== 'inventory') return graph;
    const overCap = packetBounds(graph);
    if (overCap) return overCap;
    const changes: PacketChange[] = [],
      sources = [...graph.sources],
      findings = [...graph.findings];
    for (const change of graph.changes) {
      if (!resolved(change)) {
        changes.push(change);
        continue;
      }
      const input = await lifecycleInput(graph, change, reader);
      const interpreted = interpretNpmLifecycle(change, input);
      changes.push(interpreted.change);
      sources.push(...interpreted.sources);
      findings.push(...interpreted.findings);
    }
    const result = {
      ...graph,
      changes,
      sources: sources.sort(byId),
      findings: findings.sort(byId),
    };
    need(
      new Set(sources.map((s) => s.id)).size === sources.length &&
        new Set(findings.map((f) => f.id)).size === findings.length,
    );
    const enrichedOverCap = packetBounds(result);
    if (enrichedOverCap) return enrichedOverCap;
    return freeze(structuredClone(fitRetained(result, parsed.limits.maxRetainedBytes, failBudget)));
  } catch (error) {
    return failure(error);
  }
}
