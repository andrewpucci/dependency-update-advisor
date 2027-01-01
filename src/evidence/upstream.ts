import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { parseReviewBinding, type ReviewBinding } from '../event.js';
import {
  packetLimits,
  type PacketChange,
  type PacketSource,
  type EvidenceReason,
  type SourceProvenance,
} from '../schema.js';
import type { Finding } from '../policy.js';
import type { NpmInventoryResult, NpmNode } from './npm.js';
import type { PublicPackageIdentity, ActionVersionMapping } from './advisories.js';
import {
  freeze,
  isPlainObject,
  isEvidencePath,
  packetBytesOf,
  validPacketBytes,
} from './common.js';
import { publicRegistry } from './advisory-evidence.js';
import {
  collectActionResearch,
  type ActionMappingDraft,
  type ActionResearch,
  type OldVersionLookup,
} from './upstream-actions.js';
import {
  everyChangeDecided,
  upstreamDisposition,
  type DecidingLookups,
} from './upstream-disposition.js';
import { collectRangeFallback, collectChangelog } from './upstream-range.js';
import {
  collectOtherTagNotes,
  collectTargetRelease,
  namesNoRepository,
  collectPackageComparison,
  chosenTag,
  otherTags,
  packageTagCandidates,
  releaseAttempt,
  settleTagExistence,
  type UpstreamResearch,
  type UpstreamDocument,
  type OtherTags,
  type PackageResearchTarget,
} from './upstream-github.js';
import {
  requireUpstream,
  upstreamCopy,
  upstreamLimits,
  upstreamText,
  UpstreamFailure,
  upstreamFailureReason,
  type UpstreamLimits,
  type UpstreamLookup,
  type UpstreamReader,
  type UpstreamTarget,
  type MetadataTarget,
  type TagCandidate,
} from './upstream-read.js';
import type { PolicyMetadataReader } from './policy-signals-read.js';

type Inventory = Extract<NpmInventoryResult, { kind: 'inventory' }>;
type ReadonlyData<T> = T extends object ? { readonly [K in keyof T]: ReadonlyData<T[K]> } : T;
export type UpstreamInput = Readonly<{
  binding: ReviewBinding;
  changes: readonly ReadonlyData<PacketChange>[];
  sources: readonly ReadonlyData<PacketSource>[];
  findings: readonly ReadonlyData<Finding>[];
  limits: UpstreamLimits;
  npmInventory?: ReadonlyData<Inventory>;
  /**
   * The bytes changes, sources, and findings may take in the review packet: the packet limit less
   * what the packet carries outside them. Absent, the whole packet limit.
   */
  packetBytes?: number;
}>;
export type UpstreamAttempt = Readonly<{
  memberId: string;
  side: 'base' | 'head';
  stage: 'metadata' | 'release' | 'compare' | 'range' | 'changelog' | 'mapping';
  target: string;
  range: { from: string | null; to: string | null } | null;
  url: string | null;
  outcome: 'available' | 'unavailable' | 'skipped';
  reasons: readonly EvidenceReason[];
  sourceIds: readonly string[];
  truncated: boolean;
}>;
export type UpstreamEnrichment = {
  kind: 'enriched';
  binding: ReviewBinding;
  changes: PacketChange[];
  sources: PacketSource[];
  findings: Finding[];
  attempts: UpstreamAttempt[];
  publicIdentities: PublicPackageIdentity[];
  actionVersions: ActionVersionMapping[];
  /** Set when the reader stopped early; a member it left unresearched carries this reason. */
  stopped?: EvidenceReason;
  /** Set with `stopped` when the stop left no change undecided. */
  everyChangeDecided?: true;
};
export type UpstreamResult =
  | Readonly<UpstreamEnrichment>
  | { kind: 'invalid' }
  | { kind: 'unavailable'; reason: EvidenceReason };

function inventorySource(
  input: UpstreamInput,
  change: ReadonlyData<PacketChange>,
  side: 'base' | 'head',
) {
  const instance = side === 'base' ? change.from : change.to;
  if (!instance) return;
  requireUpstream(upstreamText(instance.sourceId));
  const source = input.sources.find((s) => s.id === instance.sourceId);
  requireUpstream(
    source?.kind === 'file' && source.status === 'available' && source.provenance.kind === 'file',
  );
  const p = source.provenance;
  requireUpstream(
    p.revision === side &&
      p.sha === (side === 'base' ? input.binding.baseSha : input.binding.headSha),
  );
  requireUpstream(isDeepStrictEqual(p.repository, input.binding.repository));
  requireUpstream(
    source.memberIds.includes(change.id) && source.ecosystems.includes(change.ecosystem),
  );
  if ('name' in instance) requireUpstream(upstreamText(instance.name));
  if ('version' in instance) requireUpstream(upstreamText(instance.version));
  if ('workflow' in instance) {
    requireUpstream(
      change.ecosystem === 'actions' &&
        p.path === instance.workflow &&
        upstreamText(instance.jobId),
    );
    requireUpstream(upstreamText(instance.action) && upstreamText(instance.ref));
    requireUpstream(['sha', 'tag', 'branch', 'unknown'].includes(instance.refKind));
    requireUpstream(instance.refKind !== 'sha' || /^[a-f\d]{40}$/u.test(instance.ref));
  } else {
    requireUpstream(instance.root === '.' || isEvidencePath(instance.root));
  }
}
function validateEvidence(input: UpstreamInput, change: ReadonlyData<PacketChange>) {
  if ('basis' in change) {
    requireUpstream(Object.keys(change.evidence).length === 0);
    return;
  }
  const required = ['upstream', 'vulnerability', 'malware'];
  if (change.ecosystem === 'npm') required.push('installScript');
  requireUpstream(required.every((key) => isPlainObject(change.evidence[key])));
  for (const entry of Object.values(change.evidence)) {
    requireUpstream(
      isPlainObject(entry) && ['available', 'partial', 'unavailable'].includes(entry.status),
    );
    requireUpstream(
      Array.isArray(entry.reasons) && entry.reasons.length <= packetLimits().listEntries,
    );
    requireUpstream(
      Array.isArray(entry.sourceIds) && entry.sourceIds.length <= packetLimits().listEntries,
    );
    requireUpstream(entry.status !== 'available' || entry.sourceIds.length > 0);
    requireUpstream(
      entry.sourceIds.every((id) =>
        input.sources.some((s) => s.id === id && s.memberIds.includes(change.id)),
      ),
    );
  }
}
function validateChange(input: UpstreamInput, change: ReadonlyData<PacketChange>) {
  requireUpstream(upstreamText(change.id) && ['npm', 'uv', 'actions'].includes(change.ecosystem));
  requireUpstream(['direct', 'transitive', 'unknown'].includes(change.role));
  requireUpstream(isPlainObject(change.evidence));
  requireUpstream(change.id.length <= packetLimits().idCodeUnits);
  requireUpstream(['update', 'addition', 'removal'].includes(change.kind));
  requireUpstream(
    change.kind === 'update'
      ? !!change.from && !!change.to
      : change.kind === 'addition'
        ? change.from === null && !!change.to
        : !!change.from && change.to === null,
  );
  validateEvidence(input, change);
  for (const side of ['base', 'head'] as const) inventorySource(input, change, side);
}
function prepare(value: unknown, limits: UpstreamLimits): UpstreamInput {
  const cloned = upstreamCopy(value, limits);
  requireUpstream(isPlainObject(cloned));
  const input = cloned as unknown as UpstreamInput;
  requireUpstream(isDeepStrictEqual(parseReviewBinding(input.binding), input.binding));
  requireUpstream(validPacketBytes(input.packetBytes));
  requireUpstream(Array.isArray(input.changes) && input.changes.length <= packetLimits().changes);
  requireUpstream(Array.isArray(input.sources) && input.sources.length <= packetLimits().sources);
  requireUpstream(
    Array.isArray(input.findings) && input.findings.length <= packetLimits().findings,
  );
  requireUpstream(new Set(input.sources.map((s) => s.id)).size === input.sources.length);
  requireUpstream(new Set(input.changes.map((c) => c.id)).size === input.changes.length);
  for (const change of input.changes) validateChange(input, change);
  for (const finding of input.findings) {
    requireUpstream(input.changes.some((c) => c.id === finding.memberId));
    requireUpstream(
      Array.isArray(finding.references) &&
        finding.references.every((id: unknown) =>
          input.sources.some((s) => s.id === id && s.memberIds.includes(finding.memberId)),
        ),
    );
  }
  if (input.npmInventory) {
    requireUpstream(input.npmInventory.kind === 'inventory');
    requireUpstream(isDeepStrictEqual(input.npmInventory.binding, input.binding));
    requireUpstream(
      input.npmInventory.changes.every((c) =>
        input.changes.some(
          (x) =>
            x.id === c.id && isDeepStrictEqual(x.from, c.from) && isDeepStrictEqual(x.to, c.to),
        ),
      ),
    );
  }
  for (const change of input.changes) {
    if (change.ecosystem !== 'npm' || 'basis' in change) continue;
    for (const side of ['base', 'head'] as const) npmNode(input, change, side);
  }
  return input;
}
function npmNode(
  input: Pick<UpstreamInput, 'npmInventory' | 'sources'>,
  change: ReadonlyData<PacketChange>,
  side: 'base' | 'head',
): ReadonlyData<NpmNode> | null {
  const instance = side === 'base' ? change.from : change.to;
  if (!instance || !('lockPath' in instance)) return null;
  const root = input.npmInventory?.roots.find((r) => r.root === instance.root);
  const node = root?.[side].packages[instance.lockPath];
  requireUpstream(
    !node ||
      (node.instance &&
        isDeepStrictEqual({ ...node.instance, sourceId: '' }, { ...instance, sourceId: '' })),
  );
  if (node && root) {
    requireUpstream(
      root[side].state === 'present' && root[side].lockId === node.instance?.sourceId,
    );
    const source = input.sources.find((s) => s.id === instance.sourceId);
    const original = input.npmInventory?.sources.find((s) => s.id === root[side].lockId);
    requireUpstream(
      source?.provenance.kind === 'file' &&
        isDeepStrictEqual(source.provenance, original?.provenance) &&
        source.provenance.path ===
          (instance.root === '.' ? '' : instance.root + '/') + 'package-lock.json',
    );
  }
  return node ?? null;
}
export function metadataTarget(
  input: Pick<UpstreamInput, 'npmInventory' | 'sources'>,
  change: ReadonlyData<PacketChange>,
  side: 'base' | 'head',
): UpstreamTarget | null {
  if (change.ecosystem === 'actions' || 'basis' in change) return null;
  const instance = side === 'base' ? change.from : change.to;
  if (!instance) return null;
  if (change.ecosystem === 'uv')
    return {
      kind: 'pypi',
      name: instance.name,
      version: instance.version,
      source: instance.source,
    };
  const node = npmNode(input, change, side);
  if (!node?.integrity) return null;
  return {
    kind: 'npm',
    name: instance.name,
    version: instance.version,
    source: instance.source,
    integrity: node.integrity,
  };
}
export function upstreamId(parts: unknown[]) {
  return 's2:' + createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}
export function upstreamExcerpt(text: string) {
  const clean = text.replace(/[\p{Cc}\p{Cs}]/gu, (point) =>
    ['\t', '\n', '\r'].includes(point) ? point : ' ',
  );
  let excerpt = '',
    bytes = 0;
  for (const point of clean) {
    const next = Buffer.byteLength(point);
    if (bytes + next > packetLimits().textBytes) break;
    excerpt += point;
    bytes += next;
  }
  return { excerpt, excerptTruncated: excerpt !== clean };
}
function metadataSource(
  input: UpstreamInput,
  change: PacketChange,
  side: 'base' | 'head',
  lookup: UpstreamLookup,
): PacketSource {
  const instance = side === 'base' ? change.from : change.to;
  requireUpstream(instance && 'version' in instance && lookup.url && lookup.data);
  const description =
    typeof lookup.data.description === 'string' && lookup.data.description.trim()
      ? lookup.data.description
      : 'Exact public registry package/version metadata; no release notes were reviewed.';
  const provenance: SourceProvenance = {
    kind: 'upstream',
    url: lookup.url,
    title: `${instance.name} ${instance.version} metadata`,
    ...upstreamExcerpt(description),
    subjects: [{ memberId: change.id, side, value: instance.version }],
    range:
      side === 'base' ? { from: instance.version, to: null } : { from: null, to: instance.version },
  };
  return {
    id: upstreamId([input.binding.identity, change.id, side, 'metadata', lookup.url]),
    kind: 'metadata',
    ecosystems: [change.ecosystem],
    memberIds: [change.id],
    status: 'available',
    reasons: [],
    provenance,
  };
}
function retain(output: UpstreamEnrichment, source: PacketSource) {
  const previous = output.sources.find((s) => s.id === source.id);
  requireUpstream(!previous || isDeepStrictEqual(previous, source), 'conflict');
  if (!previous) output.sources.push(source);
}
// Retained entries are never mutated after they are pushed, except the change being enriched. Its
// size is forgotten when it is measured, so later edits count the next time.
const entryBytes = new WeakMap<object, number>();
function arrayBytes(entries: readonly object[], current?: PacketChange) {
  let total = 2 + Math.max(0, entries.length - 1);
  for (const entry of entries) {
    let size = entry === current ? undefined : entryBytes.get(entry);
    if (size === undefined) {
      size = Buffer.byteLength(JSON.stringify(entry));
      if (entry === current) entryBytes.delete(entry);
      else entryBytes.set(entry, size);
    }
    total += size;
  }
  return total;
}
/** Exactly `Buffer.byteLength(JSON.stringify(output))` without re-serializing settled entries. */
function outputBytes(output: UpstreamEnrichment, current?: PacketChange) {
  const { changes, sources, findings, attempts, publicIdentities, actionVersions } = output;
  const lists = [sources, findings, attempts, publicIdentities, actionVersions];
  const shell = Buffer.byteLength(
    JSON.stringify({
      ...output,
      changes: [],
      sources: [],
      findings: [],
      attempts: [],
      publicIdentities: [],
      actionVersions: [],
    }),
  );
  return (
    shell -
    2 * (lists.length + 1) +
    arrayBytes(changes, current) +
    lists.reduce((total, list) => total + arrayBytes(list), 0)
  );
}
const PACKET_PART_SHELL = Buffer.byteLength(
  JSON.stringify({ changes: [], sources: [], findings: [] }),
);
/** Exactly `Buffer.byteLength(JSON.stringify({ changes, sources, findings }))`, the packet part. */
function packetPartBytes(output: UpstreamEnrichment, current?: PacketChange) {
  const lists = [output.sources, output.findings];
  return (
    PACKET_PART_SHELL -
    2 * (lists.length + 1) +
    arrayBytes(output.changes, current) +
    lists.reduce((total, list) => total + arrayBytes(list), 0)
  );
}
/**
 * The packet part fits the research byte bound, and the whole output, with the attempts,
 * identities, and mappings that never enter the packet, fits the retained-byte limit.
 */
function bounds(
  output: UpstreamEnrichment,
  input: Pick<UpstreamInput, 'limits' | 'packetBytes'>,
  current?: PacketChange,
) {
  const { limits } = input;
  requireUpstream(
    output.sources.length <= packetLimits().sources && output.attempts.length <= limits.maxAttempts,
    'budget',
  );
  requireUpstream(
    packetPartBytes(output, current) <= packetBytesOf(input) &&
      outputBytes(output, current) <= limits.maxRetainedBytes,
    'budget',
  );
}
/**
 * The retained-output bounds, exported for its boundary test: no fixture records 14,336 attempts, so
 * the test builds an output of exactly that many.
 */
export const upstreamBounds = bounds;
function metadataAttempt(
  output: UpstreamEnrichment,
  change: PacketChange,
  side: 'base' | 'head',
  lookup: UpstreamLookup,
  sourceIds: string[],
) {
  const instance = side === 'base' ? change.from : change.to;
  requireUpstream(instance);
  output.attempts.push({
    memberId: change.id,
    side,
    stage: 'metadata',
    target:
      'name' in instance
        ? `${instance.name}@${'version' in instance ? instance.version : ''}`
        : instance.action + '@' + instance.ref,
    range:
      'version' in instance
        ? side === 'base'
          ? { from: instance.version, to: null }
          : { from: null, to: instance.version }
        : null,
    url: lookup.url,
    outcome:
      lookup.status === 'available' ? 'available' : lookup.fetched ? 'unavailable' : 'skipped',
    reasons: lookup.reasons,
    sourceIds,
    truncated: sourceIds.some((id) => {
      const p = output.sources.find((s) => s.id === id)?.provenance;
      return p?.kind === 'upstream' && p.excerptTruncated;
    }),
  });
}
/** The collector's "not researched yet" placeholder is replaced by research reasons, never kept. */
function priorReasons(evidence: PacketChange['evidence']['upstream']): EvidenceReason[] {
  const placeholder =
    evidence.status === 'unavailable' &&
    evidence.sourceIds.length === 0 &&
    evidence.reasons.length === 1 &&
    evidence.reasons[0] === 'missing';
  return placeholder ? [] : [...evidence.reasons];
}
function metadataCoverage(
  change: PacketChange,
  side: 'base' | 'head',
  lookup: UpstreamLookup,
  sourceIds: string[],
) {
  if (change.to ? side === 'head' : side === 'base') {
    const previous = change.evidence.upstream;
    if (previous.status !== 'available') {
      const merged = [...new Set([...previous.sourceIds, ...sourceIds])];
      requireUpstream(merged.length <= packetLimits().listEntries, 'budget');
      change.evidence.upstream = {
        status: sourceIds.length || previous.status === 'partial' ? 'partial' : 'unavailable',
        sourceIds: merged,
        reasons: [
          ...new Set([
            ...priorReasons(previous),
            ...(sourceIds.length ? ['unsupported' as const] : lookup.reasons),
          ]),
        ],
      };
    }
  }
}
async function metadataLookup(
  input: UpstreamInput,
  change: PacketChange,
  side: 'base' | 'head',
  reader: UpstreamReader,
  pypiReader?: PolicyMetadataReader,
): Promise<UpstreamLookup | undefined> {
  const instance = side === 'base' ? change.from : change.to;
  if (!instance) return;
  const target = metadataTarget(input, change, side);
  return target
    ? target.kind === 'pypi' && pypiReader
      ? await sharedPyPILookup(target, pypiReader)
      : await reader.read(target)
    : { status: 'unavailable', fetched: false, url: null, data: null, reasons: ['unsupported'] };
}
function metadata(
  input: UpstreamInput,
  output: UpstreamEnrichment,
  change: PacketChange,
  side: 'base' | 'head',
  lookup: UpstreamLookup | undefined,
) {
  const instance = side === 'base' ? change.from : change.to;
  if (!instance || !lookup) return;
  const sourceIds: string[] = [];
  if (lookup.status === 'available') {
    const source = metadataSource(input, change, side, lookup);
    retain(output, source);
    sourceIds.push(source.id);
    requireUpstream('version' in instance && change.ecosystem !== 'actions');
    output.publicIdentities.push({
      memberId: change.id,
      side,
      ecosystem: change.ecosystem,
      name: instance.name,
      version: instance.version,
      sourceIdentity: instance.source.identity,
      sourceIds,
    });
  }
  metadataAttempt(output, change, side, lookup, sourceIds);
  metadataCoverage(change, side, lookup, sourceIds);
  return lookup;
}
async function sharedPyPILookup(target: MetadataTarget, reader: PolicyMetadataReader) {
  const url = `https://pypi.org/pypi/${encodeURIComponent(target.name)}/${encodeURIComponent(target.version)}/json`;
  const result = await reader.read({
    kind: 'pypi',
    name: target.name,
    version: target.version,
    source: target.source,
  });
  if (result.kind === 'data') {
    requireUpstream(isPlainObject(result.data.info));
    return {
      status: 'available' as const,
      fetched: true,
      url: result.url,
      data: result.data.info,
      reasons: [],
    };
  }
  return {
    status: 'unavailable' as const,
    fetched: result.kind !== 'unavailable' || result.reason !== 'unsupported',
    url,
    data: null,
    reasons: [result.kind === 'unavailable' ? result.reason : 'missing'],
  };
}
function researchSource(
  input: UpstreamInput,
  change: PacketChange,
  doc: UpstreamDocument,
  research: UpstreamResearch,
): PacketSource {
  const side = change.to ? 'head' : 'base',
    instance = change.to ?? change.from;
  requireUpstream(instance);
  const value = 'version' in instance ? instance.version : 'ref' in instance ? instance.ref : null;
  requireUpstream(value);
  const excerpt = upstreamExcerpt(doc.text);
  const range =
    side === 'base' && doc.range?.from === null ? { from: doc.range.to, to: null } : doc.range;
  const subjects = [{ memberId: change.id, side: side as 'base' | 'head', value }];
  if (range?.from && range.to && change.from && side === 'head')
    subjects.unshift({ memberId: change.id, side: 'base', value: range.from });
  return {
    id: upstreamId([input.binding.identity, change.id, doc.kind, doc.url, 'research']),
    kind: doc.kind,
    ecosystems: [change.ecosystem],
    memberIds: [change.id],
    status: research.status === 'available' && !excerpt.excerptTruncated ? 'available' : 'partial',
    reasons:
      research.status === 'available' && !excerpt.excerptTruncated
        ? []
        : excerpt.excerptTruncated
          ? ['truncated']
          : research.reasons,
    provenance: {
      kind: 'upstream',
      url: doc.url,
      title: upstreamExcerpt(doc.title).excerpt,
      ...excerpt,
      subjects,
      range,
    },
  };
}
function researchAttempts(
  output: UpstreamEnrichment,
  change: PacketChange,
  attempts: UpstreamResearch['attempts'],
) {
  for (const a of attempts) {
    const side = a.side ?? (change.to ? 'head' : 'base');
    const linked = output.sources.filter(
      (s) =>
        s.memberIds.includes(change.id) &&
        s.provenance.kind === 'upstream' &&
        s.provenance.url === a.url &&
        s.provenance.subjects.some(
          (subject) => subject.memberId === change.id && subject.side === side,
        ),
    );
    output.attempts.push({
      ...a,
      memberId: change.id,
      side,
      sourceIds: linked.map((s) => s.id),
      truncated: linked.some(
        (s) => s.provenance.kind === 'upstream' && s.provenance.excerptTruncated,
      ),
    });
  }
}
function researchCoverage(change: PacketChange, research: UpstreamResearch, added: PacketSource[]) {
  const previous = change.evidence.upstream;
  if (added.length && added.every((s) => s.status === 'available')) {
    change.evidence.upstream = {
      status: 'available',
      sourceIds: added.map((s) => s.id),
      reasons: [],
    };
    return;
  }
  if (previous.status === 'available') return;
  const sourceIds = [...new Set([...previous.sourceIds, ...added.map((s) => s.id)])];
  requireUpstream(sourceIds.length <= packetLimits().listEntries, 'budget');
  change.evidence.upstream = {
    status: sourceIds.length ? 'partial' : 'unavailable',
    sourceIds,
    reasons: researchReasons(previous, research, added),
    // An optional stage only adds context, so it leaves what the deciding stages found.
    ...(previous.disposition ? { disposition: previous.disposition } : {}),
  };
}
function researchReasons(
  previous: PacketChange['evidence']['upstream'],
  research: UpstreamResearch,
  added: PacketSource[],
): EvidenceReason[] {
  const reasons = new Set([
    ...priorReasons(previous),
    ...research.reasons,
    ...added.flatMap((s) => s.reasons),
  ]);
  return reasons.size ? [...reasons] : [...previous.reasons];
}
export function attachUpstreamResearch(
  input: UpstreamInput,
  output: UpstreamEnrichment,
  change: PacketChange,
  research: UpstreamResearch,
) {
  const added = research.sources.map((doc) => researchSource(input, change, doc, research));
  for (const source of added) retain(output, source);
  researchAttempts(output, change, research.attempts);
  researchCoverage(change, research, added);
}
function upstreamComplete(change: PacketChange) {
  return change.evidence.upstream.status === 'available';
}
/** Records on the change what its deciding stages found, once they are done. */
function decide(
  change: PacketChange,
  lookups: Map<string, UpstreamLookup>,
  stages: Pick<DecidingLookups, 'release' | 'comparison' | 'removed'> = {},
) {
  const metadataRead = (['base', 'head'] as const).every(
    (side) => !(side === 'base' ? change.from : change.to) || !!lookups.get(side)?.data,
  );
  change.evidence.upstream.disposition = upstreamDisposition({
    available: upstreamComplete(change),
    metadataRead,
    ...stages,
  });
}
/** A lookup that decides nothing required, left for the optional pass. */
type OptionalStage = Readonly<{
  name: UpstreamAttempt['stage'];
  /** Resolves to `unfinished` when it must be run again to end: see `otherTagPass`. */
  run: (part: Part) => Promise<void | 'unfinished'>;
  /** Records that a stop prevented it; the change's evidence stays as it is. */
  skip: (part: Part, reason: EvidenceReason) => void;
  /** Puts back what was there before it, and records why its result was dropped. */
  drop: (before: Checkpoint, reason: EvidenceReason) => void;
  /**
   * Set on the stage that reads the notes at one more tag, which runs before package context: the
   * tags to ask about first.
   */
  tags?: readonly TagCandidate[];
  /** Set with `tags`: whether the tag it will read isn't the one read when none is found by name. */
  underNewTag?: () => boolean;
}>;
/** A package's optional stage, which adds partial context. */
function contextStage(
  name: UpstreamAttempt['stage'],
  run: (part: Part, change: PacketChange) => Promise<void>,
): OptionalStage {
  return {
    name,
    run: (part) => run(part, part.changes[0]),
    skip: (part, reason) =>
      skippedStages(part, part.changes[0], [name], [reason], 'Research stopped before this stage'),
    drop: rollback,
  };
}
/**
 * Reads the notes at one more tag, for a package whose usual tags have none. Only notes it finds
 * change the evidence; anything else leaves what the deciding stages found, with an attempt.
 */
function otherTagStage(
  input: UpstreamInput,
  target: PackageResearchTarget,
  other: OtherTags,
  reader: UpstreamReader,
): OptionalStage {
  const record = (part: Part, tag: string, reason: EvidenceReason, skipped = false) => {
    const attempt = releaseAttempt(target, other.repo, tag, [reason]);
    const outcome = skipped ? 'skipped' : 'unavailable';
    researchAttempts(part, part.changes[0], [{ ...attempt, outcome }]);
  };
  let atRoot = false;
  return {
    name: 'release',
    tags: [...other.named, other.fallback].map((tag) => ({
      repository: other.repo.repository,
      tag,
    })),
    underNewTag: () => chosenTag(other, reader) !== other.fallback,
    run: async (part) => {
      const [change] = part.changes;
      const research = await collectOtherTagNotes(target, other, reader, atRoot);
      if (!research) {
        atRoot = true;
        return 'unfinished';
      }
      if (!research.sources.length) return researchAttempts(part, change, research.attempts);
      attachUpstreamResearch(input, part, change, research);
      change.evidence.upstream.disposition = upstreamComplete(change) ? 'reviewed' : 'clipped';
    },
    skip: (part, reason) => record(part, other.fallback, reason, true),
    drop: (before, reason) => {
      restore(before);
      record(before.part, chosenTag(other, reader), reason);
    },
  };
}
/**
 * Runs a package's deciding stages and saves what they found. Returns the optional stages still
 * due, in order, which run once every change's required lookups have ended.
 */
async function packageResearch(
  input: UpstreamInput,
  output: UpstreamEnrichment,
  change: PacketChange,
  lookups: Map<string, UpstreamLookup>,
  reader: UpstreamReader,
  save: () => void,
): Promise<OptionalStage[]> {
  if (change.ecosystem === 'actions' || 'basis' in change) return [];
  const instance = change.to ?? change.from,
    lookup = lookups.get(change.to ? 'head' : 'base');
  if (!instance) return [];
  if (!lookup?.data) {
    decide(change, lookups);
    save();
    skippedStages(
      output,
      change,
      ['release', 'compare', 'range', 'changelog'],
      lookup?.reasons ?? ['missing'],
      'No attributable metadata',
    );
    return [];
  }
  if (!change.to) {
    decide(change, lookups, { removed: true });
    save();
    skippedStages(
      output,
      change,
      ['release', 'compare', 'range', 'changelog'],
      [],
      'A removed version needs no release evidence',
    );
    return [];
  }
  const research = await collectTargetRelease(
    {
      ecosystem: change.ecosystem,
      name: instance.name,
      version: instance.version,
      metadata: lookup.data,
    },
    reader,
  );
  attachUpstreamResearch(input, output, change, research);
  if (upstreamComplete(change)) {
    decide(change, lookups, { release: research });
    save();
    skippedStages(
      output,
      change,
      ['compare', 'range', 'changelog'],
      [],
      'Target notes satisfied upstream research',
    );
    return [];
  }
  const base = lookups.get('base');
  let compared: UpstreamResearch | undefined;
  if (change.from && base?.data) {
    compared = await collectPackageComparison(
      {
        ecosystem: change.ecosystem,
        name: change.from.name,
        version: change.from.version,
        metadata: base.data,
      },
      {
        ecosystem: change.ecosystem,
        name: change.to.name,
        version: change.to.version,
        metadata: lookup.data,
      },
      reader,
    );
    attachUpstreamResearch(input, output, change, compared);
  }
  decide(change, lookups, { release: research, comparison: compared });
  save();
  if (upstreamComplete(change)) {
    skippedStages(
      output,
      change,
      ['range', 'changelog'],
      [],
      'Comparison satisfied upstream research',
    );
    return [];
  }
  const target = {
    ecosystem: change.ecosystem,
    name: instance.name,
    version: instance.version,
    metadata: lookup.data,
  };
  const { disposition } = change.evidence.upstream;
  const other =
    disposition === 'none' || disposition === 'unlinked'
      ? otherTags(target, research, reader)
      : null;
  const first = other ? [otherTagStage(input, target, other, reader)] : [];
  const changelog = contextStage('changelog', async (part, current) => {
    attachUpstreamResearch(input, part, current, await collectChangelog(target, reader));
    metadataFallback(part, current, lookup.url);
  });
  if (!change.from || !base?.data) {
    skippedStages(
      output,
      change,
      ['compare', 'range'],
      base?.reasons ?? ['unsupported'],
      'No proven two-side range',
    );
    return [...first, changelog];
  }
  const before = {
    ecosystem: change.ecosystem,
    name: change.from.name,
    version: change.from.version,
    metadata: base.data,
  };
  const range = contextStage('range', async (part, current) =>
    attachUpstreamResearch(
      input,
      part,
      current,
      await collectRangeFallback(before, target, reader),
    ),
  );
  return [...first, range, changelog];
}
/** Records that the metadata read for the change is its last fallback. */
function metadataFallback(output: UpstreamEnrichment, change: PacketChange, url: string | null) {
  const side = change.to ? 'head' : 'base';
  const sourceIds = output.sources
    .filter(
      (s) =>
        s.kind === 'metadata' &&
        s.provenance.kind === 'upstream' &&
        s.provenance.url === url &&
        s.provenance.subjects.some(
          (subject) => subject.memberId === change.id && subject.side === side,
        ),
    )
    .map((s) => s.id);
  output.attempts.push({
    memberId: change.id,
    side,
    stage: 'metadata',
    target: 'Metadata fallback already fetched for exact identity',
    range: null,
    url,
    outcome: 'available',
    reasons: [],
    sourceIds,
    truncated: false,
  });
}
function skippedStages(
  output: UpstreamEnrichment,
  change: PacketChange,
  stages: UpstreamAttempt['stage'][],
  reasons: readonly EvidenceReason[],
  detail: string,
) {
  for (const stage of stages)
    output.attempts.push({
      memberId: change.id,
      side: change.to ? 'head' : 'base',
      stage,
      target: detail,
      range: null,
      url: null,
      outcome: 'skipped',
      reasons,
      sourceIds: [],
      truncated: false,
    });
}
function attachActionMappings(
  input: UpstreamInput,
  output: UpstreamEnrichment,
  change: PacketChange,
  mappings: readonly ActionMappingDraft[],
) {
  for (const mapping of mappings) {
    const doc = mapping.document,
      excerpt = upstreamExcerpt(doc.text);
    const source: PacketSource = {
      id: upstreamId([input.binding.identity, change.id, mapping.side, 'mapping', doc.url]),
      kind: 'metadata',
      ecosystems: ['actions'],
      memberIds: [change.id],
      status: excerpt.excerptTruncated ? 'partial' : 'available',
      reasons: excerpt.excerptTruncated ? ['truncated'] : [],
      provenance: {
        kind: 'upstream',
        url: doc.url,
        title: upstreamExcerpt(doc.title).excerpt,
        ...excerpt,
        subjects: [{ memberId: change.id, side: mapping.side, value: mapping.ref }],
        range: doc.range,
      },
    };
    retain(output, source);
    if (!excerpt.excerptTruncated)
      output.actionVersions.push({
        memberId: change.id,
        side: mapping.side,
        action: mapping.action,
        ref: mapping.ref,
        name: mapping.name,
        version: mapping.version,
        sourceIds: [source.id],
      });
    if (
      (change.to ? mapping.side === 'head' : mapping.side === 'base') &&
      change.evidence.upstream.status === 'unavailable'
    )
      change.evidence.upstream = {
        status: 'partial',
        reasons: ['unsupported'],
        sourceIds: [source.id],
      };
  }
}
/**
 * One change's own result: the whole result's shape, with that change alone, the input's sources
 * first, and then only what was found for the change. Dropping something from it can't reach
 * another change's evidence, whichever was found first.
 */
type Part = UpstreamEnrichment;
type Research = Readonly<{ output: UpstreamEnrichment; parts: readonly Part[] }>;
function openResearch(output: UpstreamEnrichment): Research {
  const parts = output.changes.map((change) => ({
    ...output,
    changes: [change],
    sources: [...output.sources],
    attempts: [],
    publicIdentities: [],
    actionVersions: [],
  }));
  return { output, parts };
}
/** The whole result, with every list in the order of the changes. */
function assemble({ output, parts }: Research): UpstreamEnrichment {
  const given = output.sources.length;
  return {
    ...output,
    changes: parts.map((part) => part.changes[0]),
    sources: [...output.sources, ...parts.flatMap((part) => part.sources.slice(given))],
    attempts: parts.flatMap((part) => part.attempts),
    publicIdentities: parts.flatMap((part) => part.publicIdentities),
    actionVersions: parts.flatMap((part) => part.actionVersions),
  };
}
/** Whether everything found so far still fits, after `part` was changed. */
function requireFit(input: UpstreamInput, research: Research, part: Part) {
  bounds(assemble(research), input, part.changes[0]);
}
type Checkpoint = Readonly<{
  part: Part;
  change: PacketChange;
  entries: readonly (readonly object[])[];
}>;
function lists(part: Part) {
  return [part.sources, part.attempts, part.publicIdentities, part.actionVersions] as const;
}
function checkpoint(part: Part): Checkpoint {
  return {
    part,
    change: structuredClone(part.changes[0]),
    entries: lists(part).map((list) => [...list]),
  };
}
/** Drops everything the member added after `point`. */
function restore({ part, change, entries }: Checkpoint): PacketChange {
  lists(part).forEach((list: object[], i) => {
    list.length = 0;
    for (const entry of entries[i]) list.push(entry);
  });
  return (part.changes[0] = structuredClone(change));
}
/** Drops everything the member added after `point`, then records why its research stopped. */
function rollback(point: Checkpoint, reason: EvidenceReason) {
  const change = restore(point);
  const previous = change.evidence.upstream;
  const { sourceIds, disposition } = previous;
  // Complete evidence was saved, so only the records of skipped stages were dropped.
  if (disposition === 'reviewed') return;
  const reasons = [...new Set([...priorReasons(previous), reason])];
  change.evidence.upstream = {
    ...(sourceIds.length > 0
      ? { status: 'partial', sourceIds, reasons }
      : { status: 'unavailable', sourceIds: [], reasons: [reason] }),
    ...(disposition ? { disposition } : {}),
  };
}
/**
 * Rolls the member back to its last saved point, with the reason if that still fits. A decided
 * change keeps its evidence without the reason; any other goes back further. Without its deciding
 * stages' evidence a change has no disposition, which counts as `failed`.
 */
function dropToFit(
  input: UpstreamInput,
  research: Research,
  marks: readonly Checkpoint[],
  reason: EvidenceReason,
) {
  for (const point of [...marks].reverse()) {
    rollback(point, reason);
    try {
      return requireFit(input, research, point.part);
    } catch {
      if (point.change.evidence.upstream.disposition) return restore(point);
    }
  }
}
/** A member side's metadata lookup as read ahead, or what it threw. */
type Prefetched = Readonly<{ lookup?: UpstreamLookup; error?: unknown }>;
type MemberLookups = Map<'base' | 'head', Prefetched>;
/**
 * Reads every package member's metadata before any member's tags are probed, so the pre-pass sees
 * every candidate (amendment item 1). A side that throws ends its member, as it does in the member
 * loop. Each side's metadata is also retained in a scratch copy and bounded there, so a member
 * over its bounds stops reading about where it did in the member loop. The scratch is only
 * approximately the real output's size at the same point. It can be smaller, since it holds no
 * research from earlier members; then a side is read that the member loop would not have read,
 * though the loop still refuses it at the same point. It can be larger, where an earlier member's
 * research rewrote its upstream evidence to something shorter than its metadata coverage; then a
 * side the member loop would have read is left unread and its member ends with `budget`. Reading
 * stops at a reader stop, whose reason is `stop`.
 */
async function prefetchMetadata(
  input: UpstreamInput,
  output: UpstreamEnrichment,
  reader: UpstreamReader,
  pypiReader: PolicyMetadataReader | undefined,
) {
  const members = new Map<number, MemberLookups>();
  const scratch = openResearch(structuredClone(output));
  for (const [index, change] of output.changes.entries()) {
    if ('basis' in change || change.ecosystem === 'actions') continue;
    const sides: MemberLookups = new Map();
    members.set(index, sides);
    const part = scratch.parts[index];
    const point = checkpoint(part);
    for (const side of ['base', 'head'] as const) {
      try {
        const lookup = await metadataLookup(input, change, side, reader, pypiReader);
        sides.set(side, { lookup });
        metadata(input, part, part.changes[0], side, lookup);
        requireFit(input, scratch, part);
      } catch (error) {
        // A failed read ends the member here; a failed bound ends it at the next side. Either
        // way the scratch drops the member's metadata, as the member loop's rollback does.
        if (!sides.has(side)) sides.set(side, { error });
        else if (side === 'base') sides.set('head', { error });
        rollback(point, upstreamFailureReason(error));
        break;
      }
    }
    const reason = reader.stopped?.();
    if (reason) return { members, stop: reason };
  }
  return { members, stop: null };
}
/** Retains a member's read-ahead metadata as the member loop does; what it throws ends the member. */
function attachMetadata(
  input: UpstreamInput,
  research: Research,
  part: Part,
  prefetched: MemberLookups | undefined,
) {
  const lookups = new Map<string, UpstreamLookup>();
  for (const side of ['base', 'head'] as const) {
    const read = prefetched?.get(side);
    if (read && 'error' in read) throw read.error;
    const lookup = read?.lookup;
    metadata(input, part, part.changes[0], side, lookup);
    if (lookup) lookups.set(side, lookup);
    requireFit(input, research, part);
  }
  return lookups;
}
/**
 * A reader stop while reading ahead: every member keeps the metadata read for it, with the reasons
 * that metadata alone gives, and no GitHub stage is read.
 */
async function stopAfterPrefetch(
  input: UpstreamInput,
  research: Research,
  members: Map<number, MemberLookups>,
  reader: UpstreamReader,
  reason: EvidenceReason,
) {
  research.output.stopped = reason;
  return finishStopped(input, research, members, reader, 0, reason, (part, sides) => {
    keepMetadata(input, research, part, sides);
  });
}
/** Saves what was read ahead for a member, or nothing of it when that fails or doesn't fit. */
function keepMetadata(
  input: UpstreamInput,
  research: Research,
  part: Part,
  sides: MemberLookups,
): boolean {
  const point = checkpoint(part);
  try {
    attachMetadata(input, research, part, sides);
    return true;
  } catch (error) {
    rollback(point, upstreamFailureReason(error));
    return false;
  }
}
/**
 * Saves the metadata read ahead for a member the required pass didn't reach. No lookup was tried for
 * it, so its evidence keeps the reasons it had, without metadata's own `unsupported`, and the stop's
 * reason is the only one added.
 */
function keepUnreached(input: UpstreamInput, research: Research, part: Part, sides: MemberLookups) {
  const before = priorReasons(part.changes[0].evidence.upstream);
  if (!keepMetadata(input, research, part, sides)) return;
  const { upstream } = part.changes[0].evidence;
  if (upstream.status !== 'available') upstream.reasons = before;
}
/** Whether a package's metadata was read and alone decides it: a removal, or no repository to read. */
function decidedByMetadata(change: PacketChange, sides: MemberLookups | undefined): boolean {
  if (change.ecosystem === 'actions' || 'basis' in change) return false;
  const data = (side: 'base' | 'head') => sides?.get(side)?.lookup?.data;
  if (change.from && !data('base')) return false;
  if (!change.to) return true;
  const target = data('head');
  return !!target && namesNoRepository(target);
}
/**
 * Ends every member from `from` on, which a stop kept from being researched. One its metadata alone
 * decides is still decided, since that asks nothing more of the reader; any other is marked with the
 * stop's reason, after `keep` has saved what was read for it. All go in order, so an earlier one gets
 * the room that is left. Returns those members' optional stages that are still due.
 */
async function finishStopped(
  input: UpstreamInput,
  research: Research,
  members: Map<number, MemberLookups>,
  reader: UpstreamReader,
  from: number,
  reason: EvidenceReason,
  keep?: (part: Part, sides: MemberLookups) => void,
): Promise<OptionalStage[][]> {
  const due: OptionalStage[][] = [];
  for (const [offset, part] of research.parts.slice(from).entries()) {
    const [change] = part.changes;
    const sides = members.get(from + offset);
    const isDecided = decidedByMetadata(change, sides);
    due.push(isDecided ? await researchMember(input, research, part, reader, sides) : []);
    if (isDecided || 'basis' in change) continue;
    if (sides) keep?.(part, sides);
    rollback(checkpoint(part), reason);
  }
  return due;
}
/**
 * The exact tags the upstream stage may probe for one member: its target and comparison base. A
 * removal has neither.
 */
function memberTagCandidates(
  change: PacketChange,
  sides: MemberLookups,
  reader: UpstreamReader,
): TagCandidate[] {
  if (change.ecosystem === 'actions' || 'basis' in change || !change.to) return [];
  const lookup = sides.get('head')?.lookup,
    base = sides.get('base')?.lookup;
  const candidates: TagCandidate[] = [];
  const side = (name: string, version: string, data: Readonly<Record<string, unknown>>) =>
    candidates.push(
      ...packageTagCandidates(
        { ecosystem: change.ecosystem, name, version, metadata: data },
        reader,
      ),
    );
  if (lookup?.data) side(change.to.name, change.to.version, lookup.data);
  if (change.from && base?.data) side(change.from.name, change.from.version, base.data);
  return candidates;
}
/**
 * One existence query pass over every member's candidates. A member whose candidates cannot be
 * listed is left out, so only its tags go to REST; a failed query leaves every candidate to REST.
 */
async function tagPrepass(
  changes: readonly PacketChange[],
  members: Map<number, MemberLookups>,
  reader: UpstreamReader,
) {
  // Candidates in a repository that later fails the public check are still asked about. They cost
  // alias slots and share, but an answer is used only by a probe that check allows, so it can
  // never make a candidate missing that REST would not.
  const candidates = [...members].flatMap(([index, sides]) => {
    try {
      return memberTagCandidates(changes[index], sides, reader);
    } catch {
      // This member's tags are probed over REST as today; the others are still batched.
      return [];
    }
  });
  try {
    await settleTagExistence(reader, candidates);
  } catch {
    // Unanswered candidates are probed over REST as today.
  }
}
/** Records everything found for an Action in place of what its part held since `start`. */
function attachAction(input: UpstreamInput, start: Checkpoint, result: ActionResearch) {
  const change = restore(start);
  attachActionMappings(input, start.part, change, result.mappings);
  attachUpstreamResearch(input, start.part, change, result.research);
}
/**
 * The old version's records come between the proposed side's and the comparison's, so the Action's
 * are all written again with it.
 */
function oldVersionStage(
  input: UpstreamInput,
  start: Checkpoint,
  old: OldVersionLookup,
): OptionalStage {
  return {
    name: 'mapping',
    run: async () => attachAction(input, start, await old.run()),
    skip: (_, reason) => attachAction(input, start, old.without('skipped', reason)),
    drop: (_, reason) => attachAction(input, start, old.without('unavailable', reason)),
  };
}
/** Runs one change's required lookups, and returns its optional ones that are still due. */
async function enrichChange(
  input: UpstreamInput,
  research: Research,
  part: Part,
  reader: UpstreamReader,
  prefetched: MemberLookups | undefined,
  mark: (point: Checkpoint) => unknown,
): Promise<OptionalStage[]> {
  const [change] = part.changes;
  if ('basis' in change) return [];
  const start = checkpoint(part);
  mark(start);
  if (change.ecosystem === 'actions') {
    const { old, ...result } = await collectActionResearch(change, reader);
    attachAction(input, start, result);
    requireFit(input, research, part);
    return old ? [oldVersionStage(input, start, old)] : [];
  }
  const lookups = attachMetadata(input, research, part, prefetched);
  mark(checkpoint(part));
  // What is saved stays when a later record does not fit.
  const due = await packageResearch(input, part, change, lookups, reader, () => {
    requireFit(input, research, part);
    mark(checkpoint(part));
  });
  requireFit(input, research, part);
  return due;
}
/** Runs one member's required lookups; what fails or doesn't fit goes back to its last saved point. */
async function researchMember(
  input: UpstreamInput,
  research: Research,
  part: Part,
  reader: UpstreamReader,
  prefetched: MemberLookups | undefined,
): Promise<OptionalStage[]> {
  const marks: Checkpoint[] = [];
  try {
    return await enrichChange(input, research, part, reader, prefetched, (p) => marks.push(p));
  } catch (error) {
    dropToFit(input, research, marks, upstreamFailureReason(error));
    return [];
  }
}
/**
 * Runs the required lookups of each member in order, from its read-ahead metadata, until the reader
 * stops. Returns each member's optional stages that are still due.
 */
async function requiredPass(
  input: UpstreamInput,
  research: Research,
  members: Map<number, MemberLookups>,
  reader: UpstreamReader,
): Promise<OptionalStage[][]> {
  const { output, parts } = research;
  const due: OptionalStage[][] = [];
  for (const [index, part] of parts.entries()) {
    due.push(await researchMember(input, research, part, reader, members.get(index)));
    // A stopped reader refuses every later read, so the rest are unresearched, not failed.
    const stopped = reader.stopped?.() ?? null;
    if (stopped) {
      output.stopped = stopped;
      due.push(
        ...(await finishStopped(
          input,
          research,
          members,
          reader,
          index + 1,
          stopped,
          (rest, sides) => keepUnreached(input, research, rest, sides),
        )),
      );
      const changes = parts.map((p) => p.changes[0]);
      if (everyChangeDecided(changes, index)) output.everyChangeDecided = true;
      break;
    }
  }
  return due;
}
/** Makes a record about a change, or leaves the change as it was `before` when it doesn't fit. */
function recordIfFits(
  input: UpstreamInput,
  research: Research,
  before: Checkpoint,
  record: () => void,
) {
  try {
    record();
    requireFit(input, research, before.part);
  } catch {
    restore(before);
  }
}
/**
 * Runs the stage that reads a package's notes at one more tag, and takes it off `due` unless it must
 * run again. A package whose notes are kept whole needs no other context; a result that doesn't fit
 * is dropped alone.
 */
async function readOtherTag(
  input: UpstreamInput,
  research: Research,
  part: Part,
  due: OptionalStage[],
): Promise<void | 'unfinished'> {
  const [stage] = due;
  const before = checkpoint(part);
  try {
    if (await stage.run(part)) return 'unfinished';
    requireFit(input, research, part);
  } catch (error) {
    const reason = upstreamFailureReason(error);
    recordIfFits(input, research, before, () => stage.drop(before, reason));
  }
  due.shift();
  if (!upstreamComplete(part.changes[0])) return;
  const rest = due.splice(0).map(({ name }) => name);
  recordIfFits(input, research, checkpoint(part), () =>
    skippedStages(part, part.changes[0], rest, [], 'Target notes satisfied upstream research'),
  );
}
/**
 * Reads each package's notes at one more tag, where that is due, until the reader stops. The tags
 * are asked about together first, so one that doesn't exist costs no request of its own. What is
 * found only by the package's name, or at the root, waits for every other read, so a large group
 * found that way can't use up the requests the others need.
 */
async function otherTagPass(
  input: UpstreamInput,
  research: Research,
  due: readonly OptionalStage[][],
  reader: UpstreamReader,
) {
  const waiting = [...research.parts.entries()].filter(([index]) => due[index][0]?.tags);
  await settleTagExistence(
    reader,
    waiting.flatMap(([index]) => due[index][0].tags!),
  ).catch(() => {
    // Unanswered tags are probed over REST.
  });
  const later = new Set(waiting.filter(([index]) => due[index][0].underNewTag!()));
  for (const entry of waiting.filter((one) => !later.has(one))) {
    if (reader.stopped?.()) return;
    const [index, part] = entry;
    if (await readOtherTag(input, research, part, due[index])) later.add(entry);
  }
  for (const [index, part] of waiting.filter((one) => later.has(one))) {
    if (reader.stopped?.()) return;
    // Under a new tag nothing was read yet, so its folder comes first and then the root.
    if (await readOtherTag(input, research, part, due[index]))
      await readOtherTag(input, research, part, due[index]);
  }
}
/**
 * Runs one change's optional stages until the reader stops, taking each off `due` as it begins. One
 * that doesn't fit is dropped, and the change's later ones with it.
 */
async function runOptional(
  input: UpstreamInput,
  research: Research,
  part: Part,
  due: OptionalStage[],
  reader: UpstreamReader,
) {
  while (due.length && !reader.stopped?.()) {
    const stage = due.shift()!;
    const before = checkpoint(part);
    try {
      await stage.run(part);
      requireFit(input, research, part);
    } catch (error) {
      due.length = 0;
      const reason = upstreamFailureReason(error);
      recordIfFits(input, research, before, () => stage.drop(before, reason));
    }
  }
}
/**
 * Runs the optional lookups once every required one has ended, so whatever they use up, a change
 * keeps what decides it. Actions come first: an old version costs few requests and can decide a
 * policy rule. Then come packages' notes at other tags, for every package before any package's
 * partial context, which can use up the requests. A stop here comes after every change was decided.
 * The reader's smaller share for optional lookups applies from here, and only when one is due, so a
 * review with nothing left to read isn't reported as stopped.
 */
async function optionalPass(
  input: UpstreamInput,
  research: Research,
  due: readonly OptionalStage[][],
  reader: UpstreamReader,
) {
  if (due.some((stages) => stages.length)) reader.beginOptional?.();
  const parts = [...research.parts.entries()];
  const isAction = ([, part]: (typeof parts)[number]) => part.changes[0].ecosystem === 'actions';
  for (const [index, part] of parts.filter(isAction))
    await runOptional(input, research, part, due[index], reader);
  await otherTagPass(input, research, due, reader);
  for (const [index, part] of parts.filter((p) => !isAction(p)))
    await runOptional(input, research, part, due[index], reader);
  const stopped = reader.stopped?.();
  if (stopped) Object.assign(research.output, { stopped, everyChangeDecided: true });
}
/**
 * Records each optional stage a stop prevented. The change's evidence stays as it is: the stop says
 * nothing about it. A record that doesn't fit is left out.
 */
function recordPrevented(
  input: UpstreamInput,
  research: Research,
  due: readonly OptionalStage[][],
  reason: EvidenceReason,
) {
  for (const [index, part] of research.parts.entries())
    for (const stage of due[index])
      recordIfFits(input, research, checkpoint(part), () => stage.skip(part, reason));
}
/** Enrich exact inventory identities; caller retains inventory coverage and relationships separately. */
export async function enrichUpstream(
  value: unknown,
  dependencies: { reader: UpstreamReader; pypiReader?: PolicyMetadataReader },
): Promise<UpstreamResult> {
  let input: UpstreamInput;
  try {
    const raw = value as { limits?: unknown };
    requireUpstream(isPlainObject(raw));
    const limits = upstreamLimits(raw.limits);
    requireUpstream(isDeepStrictEqual(limits, dependencies.reader.limits));
    input = prepare(value, limits);
    dependencies.reader.spend(Buffer.byteLength(JSON.stringify(input)));
  } catch (error) {
    return upstreamFailureReason(error) === 'budget'
      ? { kind: 'unavailable', reason: 'budget' }
      : { kind: 'invalid' };
  }
  const output: UpstreamEnrichment = {
    kind: 'enriched',
    binding: input.binding,
    changes: structuredClone(input.changes) as PacketChange[],
    sources: structuredClone(input.sources) as PacketSource[],
    findings: structuredClone(input.findings) as Finding[],
    attempts: [],
    publicIdentities: [],
    actionVersions: [],
  };
  // Only this run's lookups decide.
  for (const change of output.changes)
    if (!('basis' in change)) delete change.evidence.upstream.disposition;
  try {
    bounds(output, input);
    const { reader, pypiReader } = dependencies;
    const { members, stop } = await prefetchMetadata(input, output, reader, pypiReader);
    const research = openResearch(output);
    let due: OptionalStage[][];
    if (stop) due = await stopAfterPrefetch(input, research, members, reader, stop);
    else {
      await tagPrepass(output.changes, members, reader);
      due = await requiredPass(input, research, members, reader);
      if (!output.stopped) await optionalPass(input, research, due, reader);
    }
    if (output.stopped) recordPrevented(input, research, due, output.stopped);
    return freeze(assemble(research));
  } catch (error) {
    return {
      kind: 'unavailable',
      reason: error instanceof UpstreamFailure ? error.reason : 'unknown',
    };
  }
}
/**
 * The reasons a lost identity proof carries onto the lookups that needed it: the limit, time, rate
 * and access stops that SPEC-evidence-coverage §1.2 says a member keeps, each with its own next
 * action in §4. Any other upstream reason leaves those lookups `unsupported`.
 */
export const IDENTITY_LOSS_REASONS: readonly EvidenceReason[] = Object.freeze([
  'budget',
  'timeout',
  'rate_limit',
  'permission',
]);
/** A side upstream tried to prove an identity for but did not, with why. */
export type IdentityGap = Readonly<{
  memberId: string;
  side: 'base' | 'head';
  reasons: readonly EvidenceReason[];
}>;
export type IdentityGapInput = Pick<UpstreamInput, 'npmInventory' | 'sources'> & {
  changes: readonly ReadonlyData<PacketChange>[];
  publicIdentities: readonly PublicPackageIdentity[];
  actionVersions: readonly ActionVersionMapping[];
  attempts: readonly UpstreamAttempt[];
};
/** Whether upstream tries an identity for this side: an Action, or a public registry package it can read. */
function identityTried(
  input: IdentityGapInput,
  change: ReadonlyData<PacketChange>,
  side: 'base' | 'head',
): boolean {
  const instance = side === 'base' ? change.from : change.to;
  if (!instance) return false;
  if ('action' in instance) return true;
  if (
    !('source' in instance) ||
    instance.source.kind !== 'registry' ||
    !URL.canParse(instance.source.identity) ||
    !publicRegistry(change.ecosystem, new URL(instance.source.identity))
  )
    return false;
  try {
    // An npm side without lock integrity has no metadata target, so upstream never tries it.
    return metadataTarget(input, change, side) !== null;
  } catch {
    // The lock node check throws when the node or its lockfile source disagrees with the change,
    // which upstream treats as invalid input and never researches.
    return false;
  }
}
/**
 * The side's own identity attempt reasons. When a rollback removed them, the member's upstream
 * evidence stands in, but only if upstream retained nothing for the member.
 */
function lostReasons(
  input: IdentityGapInput,
  change: ReadonlyData<PacketChange>,
  side: 'base' | 'head',
): EvidenceReason[] {
  const attempts = input.attempts.filter(
    (a) =>
      a.memberId === change.id &&
      a.side === side &&
      (a.stage === 'metadata' || a.stage === 'mapping'),
  );
  const upstream = change.evidence.upstream;
  const reasons = attempts.length
    ? attempts.flatMap((a) => a.reasons)
    : upstream.status === 'unavailable' && !upstream.sourceIds.length
      ? upstream.reasons
      : [];
  return [...new Set(reasons.filter((reason) => IDENTITY_LOSS_REASONS.includes(reason)))];
}
/** Every side whose identity proof upstream tried and lost to an allowlisted reason. */
export function identityGaps(input: IdentityGapInput): IdentityGap[] {
  const proven = new Set(
    [...input.publicIdentities, ...input.actionVersions].map((p) => p.memberId + ':' + p.side),
  );
  return input.changes.flatMap((change) =>
    'basis' in change
      ? []
      : (['base', 'head'] as const).flatMap((side) => {
          if (proven.has(change.id + ':' + side) || !identityTried(input, change, side)) return [];
          const reasons = lostReasons(input, change, side);
          return reasons.length ? [{ memberId: change.id, side, reasons }] : [];
        }),
  );
}
