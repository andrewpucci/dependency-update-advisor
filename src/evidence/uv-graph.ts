import type { ReviewBinding } from '../event.js';
import type { Finding } from '../policy.js';
import type {
  PacketChange,
  PacketSource,
  ReachabilityVerdict,
  RelationshipProof,
  InventoryCoverage,
  PacketRevision,
} from '../schema.js';
import { freeze } from './common.js';
import type { UvMetadata, UvGap, UvRootSnapshot } from './uv.js';
import { uvRootInventory } from './uv-inventory.js';
import { prepareUvOutput, finishUvOutput } from './uv-output.js';
import { startUvRelationships, proveUvRelationships } from './uv-paths.js';
import { startUvCorroboration, corroborateUv } from './uv-corroboration.js';
import { parseGraphInput, UvGraphFailure, type GraphWork, type UvCapStop } from './uv-input.js';

export type UvChange = Extract<PacketChange, { ecosystem: 'uv' }>;
export type UvObservation = {
  kind: 'package' | 'declaration' | 'metadata' | 'relationship' | 'corroboration';
  root: string | null;
  side: 'base' | 'head' | null;
  path: string | null;
  entry: string | null;
  reason: string;
  sourceIds: string[];
  memberIds: string[];
  value: unknown;
  nextAction: string;
};
export type UvGraphGap = UvGap & { nextAction: string };
export type UvInventory = {
  kind: 'inventory';
  binding: ReviewBinding;
  configRevision: PacketRevision;
  changes: UvChange[];
  sources: PacketSource[];
  fileIdentities: UvMetadata['sources'];
  relationships: RelationshipProof[];
  /** Proofs beyond the one a group needs; optional evidence the assembler may drop. */
  optionalRelationships: RelationshipProof[];
  /** Per-pair absence evidence and scope limits; optional evidence the assembler may drop. */
  reachability: ReachabilityVerdict[];
  findings: Finding[];
  gaps: UvGraphGap[];
  observations: UvObservation[];
  coverage: InventoryCoverage;
  comparison: UvMetadata['comparison'];
  corroboration: {
    status: 'unattempted' | 'available' | 'unavailable' | 'partial';
    reasons: string[];
  };
};
type DeepReadonly<T> = T extends object ? { readonly [K in keyof T]: DeepReadonly<T[K]> } : T;
/** A `budget` stop also names the register cap it exceeded and the count it measured. */
export type UvGraphResult =
  | DeepReadonly<UvInventory>
  | { readonly kind: 'invalid' | 'obsolete' }
  | ({ readonly kind: 'unavailable'; readonly reason: UvGap['reason'] } & Partial<UvCapStop>);
export function addGap(result: UvInventory, gap: UvGap) {
  if (
    !result.gaps.some(
      (g) =>
        JSON.stringify([g.root, g.side, g.path, g.entry, g.reason]) ===
        JSON.stringify([gap.root, gap.side, gap.path, gap.entry, gap.reason]),
    )
  )
    result.gaps.push({
      ...gap,
      nextAction: 'Inspect the cited immutable uv metadata and resolve the incomplete scope.',
    });
}
function fileSources(metadata: UvMetadata): PacketSource[] {
  return metadata.sources
    .filter((s) => s.kind !== 'absence')
    .map((s) => ({
      id: s.id,
      kind: 'file',
      ecosystems: ['uv'],
      memberIds: [],
      status: s.status,
      reasons: s.reasons,
      provenance: {
        kind: 'file',
        revision: s.side,
        repository: s.repository,
        sha: s.commitSha,
        path: s.path,
      },
    }));
}
function initial(metadata: UvMetadata, work: GraphWork): UvInventory {
  const b = metadata.binding;
  const discovery: PacketSource = {
    id: work.id('inventory', [b.identity, b.baseSha, metadata.discovery]),
    kind: 'file-list',
    ecosystems: ['uv'],
    memberIds: [],
    status: metadata.discovery.complete
      ? 'available'
      : metadata.discovery.status === 'available'
        ? 'partial'
        : metadata.discovery.status,
    reasons: metadata.discovery.complete
      ? []
      : metadata.discovery.reasons.length
        ? metadata.discovery.reasons
        : ['unknown'],
    provenance: {
      kind: 'inventory',
      repository: b.repository,
      baseSha: b.baseSha,
      headSha: b.headSha,
      absentEcosystems: metadata.discovery.complete && !metadata.discovery.applicable ? ['uv'] : [],
    },
  };
  const result: UvInventory = {
    kind: 'inventory',
    binding: b,
    configRevision: metadata.configRevision,
    changes: [],
    sources: [discovery, ...fileSources(metadata)],
    fileIdentities: metadata.sources,
    relationships: [],
    optionalRelationships: [],
    reachability: [],
    findings: [],
    gaps: [],
    observations: [],
    coverage: { status: 'partial', reasons: ['unknown'], sourceIds: [discovery.id] },
    comparison: metadata.comparison,
    corroboration: { status: 'unattempted', reasons: [] },
  };
  for (const gap of metadata.gaps) addGap(result, gap);
  if (!metadata.discovery.complete && !metadata.gaps.length)
    addGap(result, { root: null, side: null, path: null, entry: null, reason: 'unknown' });
  return result;
}
function attachFileMember(
  result: UvInventory,
  side: NonNullable<UvChange['from']>,
  memberId: string,
  work: GraphWork,
) {
  const source = result.sources.find((s) => s.id === side.sourceId)!;
  if (source.status === 'available') source.memberIds.push(memberId);
  else {
    if (source.status !== 'partial' || source.provenance.kind !== 'file')
      throw new UvGraphFailure('conflict');
    const id = work.id('validated-file', [source.id, memberId]);
    result.sources.push({
      ...source,
      id,
      status: 'available',
      reasons: [],
      memberIds: [memberId],
    });
    side.sourceId = id;
  }
}
function rootChanges(
  result: UvInventory,
  metadata: UvMetadata,
  root: UvRootSnapshot,
  work: GraphWork,
) {
  const inventory = uvRootInventory(metadata, root, work);
  result.changes.push(...inventory.changes);
  for (const gap of inventory.gaps) addGap(result, gap);
  result.observations.push(...inventory.observations);
  for (const change of inventory.changes)
    for (const side of [change.from, change.to])
      if (side) {
        attachFileMember(result, side, change.id, work);
      }
  return { root, base: inventory.baseRoles, head: inventory.headRoles };
}
/** Pure reconciliation of authentic U1 snapshots; coverage, not kind, reports completeness. */
export function reconcileUvGraph(input: unknown): UvGraphResult {
  try {
    const { metadata, work, limits, corroboration } = parseGraphInput(input);
    if (metadata.kind !== 'metadata') return freeze(metadata);
    const m = metadata as UvMetadata,
      result = initial(m, work);
    const contexts = m.roots.map((root) => rootChanges(result, m, root, work));
    const relationships = startUvRelationships(result);
    const descriptionSource = startUvCorroboration(result, work);
    prepareUvOutput(result, m, work, limits.maxRetainedBytes);
    corroborateUv(result, m, corroboration, descriptionSource, work, limits.maxRetainedBytes);
    proveUvRelationships(result, contexts, work, limits.maxRetainedBytes, relationships);
    return finishUvOutput(result, limits.maxRetainedBytes);
  } catch (error) {
    if (!(error instanceof UvGraphFailure)) return { kind: 'invalid' };
    return error.cap
      ? {
          kind: 'unavailable',
          reason: error.reason,
          limit: error.cap.limit,
          count: error.cap.count,
        }
      : { kind: 'unavailable', reason: error.reason };
  }
}
