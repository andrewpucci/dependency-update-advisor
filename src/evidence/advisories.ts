import {
  source,
  publicRegistry,
  unresolvedReasons,
  attachFindings,
  type ComparedAdvisories,
  reconcileRecords,
  addSource,
  type SideResult,
} from './advisory-evidence.js';
import { isDeepStrictEqual } from 'node:util';
import type { GithubComparison } from '../github-read.js';
import { parseReviewBinding, type ReviewBinding } from '../event.js';
import {
  packetLimits,
  type PacketChange,
  type PacketSource,
  type EvidenceReason,
} from '../schema.js';
import type { Finding } from '../policy.js';
import {
  comparisonUrlMatches,
  enrichmentBytes,
  freeze,
  isPlainObject,
  isEvidencePath,
  packetBytesOf,
  validPacketBytes,
} from './common.js';
import { limit } from '../limits.js';
import {
  advisoryCheck,
  advisoryLimits,
  advisoryText,
  copyAdvisoryData,
  AdvisoryFailure,
  comparisonAdvisory,
  type AdvisoryLimits,
  type AdvisoryReader,
  type AdvisoryTarget,
  type AdvisoryLookup,
  type AdvisoryRecord,
} from './advisory-read.js';
import { IDENTITY_LOSS_REASONS, type IdentityGap } from './upstream.js';

export type PublicPackageIdentity = Readonly<{
  memberId: string;
  side: 'base' | 'head';
  ecosystem: 'npm' | 'uv';
  name: string;
  version: string;
  sourceIdentity: string;
  sourceIds: readonly string[];
}>;
export type ActionVersionMapping = Readonly<{
  memberId: string;
  side: 'base' | 'head';
  action: string;
  ref: string;
  name: string;
  version: string;
  sourceIds: readonly string[];
}>;
type ReadonlyData<T> = T extends object ? { readonly [K in keyof T]: ReadonlyData<T[K]> } : T;
export type AdvisoryInput = Readonly<{
  binding: ReviewBinding;
  changes: readonly ReadonlyData<PacketChange>[];
  sources: readonly ReadonlyData<PacketSource>[];
  findings: readonly Finding[];
  publicIdentities: readonly PublicPackageIdentity[];
  limits: AdvisoryLimits;
  comparisons?: readonly GithubComparison[];
  actionVersions?: readonly ActionVersionMapping[];
  /** Sides whose identity proof upstream tried and lost, with the stop reason their lookups carry. */
  identityGaps?: readonly IdentityGap[];
  /**
   * The bytes changes, sources, and findings may take in the review packet: the packet limit less
   * what the packet carries outside them. Absent, the whole packet limit.
   */
  packetBytes?: number;
}>;
export type MemberAdvisoryLookup = Readonly<{
  memberId: string;
  side: 'base' | 'head';
  lookup: AdvisoryLookup | null;
  reasons: readonly EvidenceReason[];
}>;
export type AdvisoryEnrichment = {
  kind: 'enriched';
  binding: ReviewBinding;
  changes: PacketChange[];
  sources: PacketSource[];
  findings: Finding[];
  lookups: MemberAdvisoryLookup[];
  /** Set when the reader stopped early; members after the stop carry this reason. */
  stopped?: EvidenceReason;
};
export type AdvisoryResult =
  | Readonly<AdvisoryEnrichment>
  | { kind: 'invalid' }
  | { kind: 'unavailable'; reason: EvidenceReason };
function actionTarget(
  input: AdvisoryInput,
  change: PacketChange,
  side: 'head' | 'base',
): AdvisoryTarget | null {
  const instance = side === 'head' ? change.to : change.from;
  if (!instance || !('action' in instance)) return null;
  const proof = input.actionVersions?.find((p) => p.memberId === change.id && p.side === side);
  if (
    !proof ||
    proof.action !== instance.action ||
    proof.ref !== instance.ref ||
    !advisoryText(proof.name) ||
    !advisoryText(proof.version) ||
    !proof.sourceIds.length
  )
    return null;
  const repository = instance.action.split('/').slice(0, 2).join('/');
  if (proof.name.toLowerCase() !== repository.toLowerCase()) return null;
  const valid = proof.sourceIds.every((ref) => {
    const source = input.sources.find((s) => s.id === ref),
      p = source?.provenance;
    if (
      source?.status !== 'available' ||
      !['release', 'compare', 'metadata'].includes(source.kind) ||
      !source.memberIds.includes(change.id) ||
      !source.ecosystems.includes('actions') ||
      p?.kind !== 'upstream'
    )
      return false;
    const url = new URL(p.url);
    return (
      url.origin === 'https://github.com' &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      url.pathname.toLowerCase().startsWith('/' + repository.toLowerCase() + '/') &&
      p.subjects.some(
        (s) => s.memberId === change.id && s.side === side && s.value === instance.ref,
      )
    );
  });
  return valid ? { ecosystem: 'actions', name: proof.name, version: proof.version } : null;
}
export function resolveAdvisoryTarget(
  input: AdvisoryInput,
  change: PacketChange,
  side: 'head' | 'base',
): AdvisoryTarget | null {
  if (change.ecosystem === 'actions') return actionTarget(input, change, side);
  const instance = side === 'head' ? change.to : change.from;
  if (!instance || !('source' in instance) || instance.source.kind !== 'registry') return null;
  const origin = new URL(instance.source.identity);
  if (!publicRegistry(change.ecosystem, origin)) return null;
  const proof = input.publicIdentities.find((p) => p.memberId === change.id && p.side === side);
  if (
    !proof ||
    proof.ecosystem !== change.ecosystem ||
    proof.name !== instance.name ||
    proof.version !== instance.version ||
    proof.sourceIdentity !== instance.source.identity ||
    !proof.sourceIds.length
  )
    return null;
  const valid = proof.sourceIds.every((ref) => {
    const source = input.sources.find((s) => s.id === ref),
      p = source?.provenance;
    if (
      source?.status !== 'available' ||
      !['metadata', 'install-script'].includes(source.kind) ||
      !source.memberIds.includes(change.id) ||
      !source.ecosystems.includes(change.ecosystem) ||
      p?.kind !== 'upstream'
    )
      return false;
    const url = new URL(p.url);
    return (
      url.origin === origin.origin &&
      !url.username &&
      !url.password &&
      !url.hash &&
      !url.search &&
      p.subjects.some(
        (s) => s.memberId === change.id && s.side === side && s.value === instance.version,
      )
    );
  });
  return valid && advisoryText(proof.name) && advisoryText(proof.version)
    ? {
        ecosystem: change.ecosystem === 'uv' ? 'pip' : 'npm',
        name: proof.name,
        version: proof.version,
      }
    : null;
}
function comparisonManifest(
  change: ReadonlyData<PacketChange>,
  side: 'head' | 'base',
  path: unknown,
) {
  const instance = side === 'head' ? change.to : change.from;
  if (!instance || !advisoryText(path)) return false;
  if ('workflow' in instance) return path === instance.workflow;
  const root = instance.root === '.' ? '' : instance.root + '/';
  return (
    change.ecosystem === 'npm'
      ? ['package.json', 'package-lock.json']
      : ['pyproject.toml', 'uv.lock']
  ).some((p) => path === root + p);
}
function rowApplies(
  row: GithubComparison['records'][number],
  change: PacketChange,
  side: 'head' | 'base',
  target: AdvisoryTarget,
) {
  return (
    row.name === target.name &&
    row.version === target.version &&
    row.ecosystem === target.ecosystem &&
    row.change_type === (side === 'head' ? 'added' : 'removed') &&
    comparisonManifest(change, side, row.manifest)
  );
}
function matchingChanges(
  input: AdvisoryInput,
  change: PacketChange,
  side: 'head' | 'base',
  target: AdvisoryTarget,
  manifest: unknown,
) {
  return input.changes.filter((c) => {
    const s = side === 'head' ? c.to : c.from;
    return (
      c.ecosystem === change.ecosystem &&
      s &&
      ('name' in s ? s.name : s.action) === target.name &&
      ('version' in s ? s.version : 'ref' in s ? s.ref : '') === target.version &&
      comparisonManifest(c, side, manifest)
    );
  });
}
/** The advisories a comparison row lists for a target, with why the rest of it couldn't be read. */
function rowAdvisories(row: GithubComparison['records'][number], target: AdvisoryTarget) {
  const records: AdvisoryRecord[] = [];
  try {
    appendComparisonRecords(row, target, records);
    return { records, unread: [] };
  } catch (error) {
    const unread: EvidenceReason = error instanceof AdvisoryFailure ? error.reason : 'malformed';
    return { records, unread: [unread] };
  }
}
function appendComparisonRecords(
  row: GithubComparison['records'][number],
  target: AdvisoryTarget,
  records: AdvisoryRecord[],
) {
  if (row.package_url !== undefined) {
    advisoryCheck(advisoryText(row.package_url), 'conflict');
    const removed = row.change_type === 'removed';
    advisoryCheck(comparisonUrlMatches(row.package_url, target, removed), 'conflict');
  }
  advisoryCheck(Array.isArray(row.vulnerabilities));
  for (const value of row.vulnerabilities) records.push(comparisonAdvisory(value));
}
function comparisonRecords(
  input: AdvisoryInput,
  change: PacketChange,
  side: 'head' | 'base',
  target: AdvisoryTarget,
) {
  const records: AdvisoryRecord[] = [],
    reasons: EvidenceReason[] = [];
  const ids = new Set<string>();
  let readable = true;
  const rows = (input.comparisons ?? []).flatMap((c) => c.records);
  for (const row of rows) {
    if (!rowApplies(row, change, side, target)) continue;
    const found = rowAdvisories(row, target);
    for (const { id } of found.records) ids.add(id);
    if (found.unread.length) readable = false;
    // A row that may be about another change lists the advisory, but is no evidence for this one.
    if (matchingChanges(input, change, side, target, row.manifest).length !== 1) {
      reasons.push('conflict');
      continue;
    }
    records.push(...found.records);
    reasons.push(...found.unread);
  }
  return { records, reasons, compared: { ids, readable } };
}
function withComparison(
  input: AdvisoryInput,
  change: PacketChange,
  side: 'head' | 'base',
  target: AdvisoryTarget,
  lookup: AdvisoryLookup,
): { lookup: AdvisoryLookup; compared: ComparedAdvisories } {
  const compared = comparisonRecords(input, change, side, target);
  if (
    lookup.complete &&
    compared.records.some(
      (r) => !r.withdrawn && !lookup.records.some((other) => other.id === r.id && !other.withdrawn),
    )
  )
    compared.reasons.push('conflict');
  const reconciled = reconcileRecords([...lookup.records, ...compared.records]);
  const records = reconciled.records;
  const reasons = [...new Set([...lookup.reasons, ...compared.reasons, ...reconciled.reasons])];
  const merged: AdvisoryLookup = {
    ...lookup,
    records,
    reasons,
    complete: lookup.complete && compared.reasons.length === 0 && reconciled.reasons.length === 0,
    status: reasons.length ? (records.length ? 'partial' : 'unavailable') : lookup.status,
  };
  return { lookup: merged, compared: compared.compared };
}
async function collectSide(
  input: AdvisoryInput,
  change: PacketChange,
  side: 'head' | 'base',
  output: AdvisoryEnrichment,
  reader: AdvisoryReader,
  cache: Map<string, AdvisoryLookup>,
): Promise<SideResult> {
  const target = resolveAdvisoryTarget(input, change, side);
  let own: AdvisoryLookup | null = null;
  let lookup: AdvisoryLookup | null = null;
  let compared: ComparedAdvisories = { ids: new Set(), readable: true };
  if (target) {
    const key = JSON.stringify(target);
    let checked = cache.get(key);
    if (!checked) {
      checked = await reader.read(target);
      cache.set(key, checked);
    }
    own = checked;
    ({ lookup, compared } = withComparison(input, change, side, target, checked));
  }
  const missing = unresolvedReasons(input, change, side);
  const evidence = source(change, side, lookup, undefined, missing);
  addSource(output, evidence);
  if (side === 'head' || !change.to)
    change.evidence.vulnerability = {
      status: lookup?.complete ? 'available' : lookup?.records.length ? 'partial' : 'unavailable',
      reasons: lookup?.complete ? [] : [...(lookup?.reasons ?? missing)],
      sourceIds: [evidence.id],
    };
  output.lookups.push({
    memberId: change.id,
    side,
    lookup,
    reasons: lookup?.reasons ?? missing,
  });
  const records = new Map<string, PacketSource>();
  for (const record of lookup?.records ?? []) {
    const positive = source(change, side, lookup, record);
    addSource(output, positive);
    records.set(record.id, positive);
  }
  return { target, own, lookup, compared, records };
}
function instanceKey(instance: NonNullable<ReadonlyData<PacketChange>['from']>) {
  if ('action' in instance)
    return JSON.stringify([
      instance.workflow,
      instance.jobId,
      instance.stepIndex,
      instance.action,
      instance.ref,
      instance.refKind,
    ]);
  if ('specifiers' in instance)
    return JSON.stringify([
      instance.root,
      instance.name,
      Object.entries(instance.specifiers).sort(),
    ]);
  if ('lockPath' in instance)
    return JSON.stringify([
      instance.root,
      instance.lockPath,
      instance.name,
      instance.version,
      instance.source.kind,
      instance.source.identity,
    ]);
  return JSON.stringify([
    instance.root,
    instance.name,
    instance.version,
    instance.source.kind,
    instance.source.identity,
    instance.marker,
    instance.extras,
    instance.groups,
  ]);
}
function validateChangeShape(c: ReadonlyData<PacketChange>) {
  advisoryCheck(
    advisoryText(c.id) &&
      c.id.length <= packetLimits().idCodeUnits &&
      ['npm', 'uv', 'actions'].includes(c.ecosystem),
  );
  advisoryCheck(['direct', 'transitive', 'unknown'].includes(c.role) && isPlainObject(c.evidence));
  advisoryCheck(
    (c.from === null || isPlainObject(c.from)) && (c.to === null || isPlainObject(c.to)),
  );
  advisoryCheck(
    c.kind === 'update'
      ? c.from && c.to
      : c.kind === 'addition'
        ? c.from === null && c.to
        : c.kind === 'removal' && c.from && c.to === null,
  );
}
function validateInstance(
  input: AdvisoryInput,
  c: ReadonlyData<PacketChange>,
  side: 'base' | 'head',
  instance: NonNullable<ReadonlyData<PacketChange>['from']>,
) {
  const source = input.sources.find((s) => s.id === instance.sourceId),
    p = source?.provenance;
  advisoryCheck(
    source?.kind === 'file' &&
      source.status === 'available' &&
      source.memberIds.includes(c.id) &&
      source.ecosystems.includes(c.ecosystem),
  );
  advisoryCheck(
    p?.kind === 'file' &&
      p.revision === side &&
      p.sha === (side === 'base' ? input.binding.baseSha : input.binding.headSha) &&
      isEvidencePath(p.path),
  );
  advisoryCheck(
    isDeepStrictEqual(
      p.repository,
      side === 'base' ? input.binding.repository : input.binding.headRepository,
    ),
  );
}
function validateChanges(input: AdvisoryInput) {
  const instances = new Set<string>();
  for (const c of input.changes) {
    validateChangeShape(c);
    for (const [side, instance] of [
      ['base', c.from],
      ['head', c.to],
    ] as const) {
      if (!instance) continue;
      validateInstance(input, c, side, instance);
      const key = JSON.stringify([c.ecosystem, side, instanceKey(instance)]);
      advisoryCheck(!instances.has(key));
      instances.add(key);
    }
  }
}
function validateSources(input: AdvisoryInput) {
  for (const s of input.sources) {
    advisoryCheck(advisoryText(s.id) && s.id.length <= packetLimits().idCodeUnits);
    advisoryCheck(
      Array.isArray(s.ecosystems) &&
        Array.isArray(s.memberIds) &&
        s.memberIds.length <= packetLimits().listEntries,
    );
    advisoryCheck(s.memberIds.every((id) => input.changes.some((c) => c.id === id)));
    const p = s.provenance;
    advisoryCheck(isPlainObject(p));
    if (p.kind !== 'upstream') continue;
    const url = new URL(p.url);
    advisoryCheck(
      url.protocol === 'https:' &&
        url.hostname &&
        !url.username &&
        !url.password &&
        !/[\p{Cc}\p{Cs}]/u.test(p.url),
    );
    advisoryCheck(Array.isArray(p.subjects) && p.subjects.length <= packetLimits().listEntries);
  }
  for (const f of input.findings) {
    advisoryCheck(input.changes.some((c) => c.id === f.memberId));
    advisoryCheck(
      Array.isArray(f.references) &&
        f.references.length > 0 &&
        f.references.length <= packetLimits().listEntries,
    );
    advisoryCheck(
      f.references.every((id) =>
        input.sources.some((s) => s.id === id && s.memberIds.includes(f.memberId)),
      ),
    );
  }
}
function validateProofs(input: AdvisoryInput) {
  const proofs = [...input.publicIdentities, ...(input.actionVersions ?? [])];
  advisoryCheck(
    new Set(proofs.map((p) => JSON.stringify([p.memberId, p.side]))).size === proofs.length,
  );
  for (const p of proofs) {
    const change = input.changes.find((c) => c.id === p.memberId);
    advisoryCheck(change && (p.side === 'base' || p.side === 'head'));
    advisoryCheck(p.side === 'base' ? change.from : change.to);
    advisoryCheck(advisoryText(p.name) && advisoryText(p.version));
    advisoryCheck(
      Array.isArray(p.sourceIds) &&
        p.sourceIds.length > 0 &&
        p.sourceIds.length <= packetLimits().listEntries,
    );
    advisoryCheck(
      new Set(p.sourceIds).size === p.sourceIds.length &&
        p.sourceIds.every((id) => input.sources.some((s) => s.id === id)),
    );
  }
}
function validateGaps(input: AdvisoryInput) {
  if (input.identityGaps === undefined) return;
  advisoryCheck(
    Array.isArray(input.identityGaps) && input.identityGaps.length <= 2 * packetLimits().changes,
  );
  const sides = new Set<string>();
  for (const g of input.identityGaps) {
    const change = input.changes.find((c) => c.id === g.memberId);
    // A gap names one side of a researched member that has an instance there, once.
    advisoryCheck(
      change &&
        !('basis' in change) &&
        (g.side === 'base' || g.side === 'head') &&
        (g.side === 'base' ? change.from : change.to) &&
        !sides.has(g.memberId + ':' + g.side) &&
        Array.isArray(g.reasons) &&
        g.reasons.length > 0 &&
        g.reasons.every((r: EvidenceReason) => IDENTITY_LOSS_REASONS.includes(r)),
    );
    sides.add(g.memberId + ':' + g.side);
  }
}
function validate(input: AdvisoryInput) {
  advisoryCheck(parseReviewBinding(input.binding));
  advisoryCheck(validPacketBytes(input.packetBytes));
  advisoryCheck(Array.isArray(input.changes) && input.changes.length <= packetLimits().changes);
  advisoryCheck(Array.isArray(input.sources) && input.sources.length <= packetLimits().sources);
  advisoryCheck(Array.isArray(input.findings) && input.findings.length <= packetLimits().findings);
  advisoryCheck(
    Array.isArray(input.publicIdentities) &&
      input.publicIdentities.length <= limit('advisories.maxLookups'),
  );
  advisoryCheck(new Set(input.changes.map((c) => c.id)).size === input.changes.length);
  advisoryCheck(new Set(input.sources.map((s) => s.id)).size === input.sources.length);
  advisoryCheck(
    input.actionVersions === undefined ||
      (Array.isArray(input.actionVersions) &&
        input.actionVersions.length <= limit('advisories.maxLookups')),
  );
  advisoryCheck(
    input.comparisons === undefined ||
      (Array.isArray(input.comparisons) && input.comparisons.length <= packetLimits().listEntries),
  );
  for (const c of input.comparisons ?? []) {
    const b = input.binding;
    advisoryCheck(
      isDeepStrictEqual(c.repository, b.repository) &&
        isDeepStrictEqual(c.headRepository, b.headRepository) &&
        c.baseSha === b.baseSha &&
        c.headSha === b.headSha &&
        c.mergeBaseSha === b.mergeBaseSha,
    );
    advisoryCheck(Array.isArray(c.records) && c.records.every(isPlainObject));
  }
  validateSources(input);
  validateChanges(input);
  validateProofs(input);
  validateGaps(input);
}
export function prepareAdvisoryInput(
  value: AdvisoryInput,
): { ok: true; input: AdvisoryInput } | { ok: false; result: AdvisoryResult } {
  let input: AdvisoryInput;
  try {
    advisoryCheck(isPlainObject(value));
    const limits = advisoryLimits(value.limits);
    input = copyAdvisoryData(value, limits);
    validate(input);
    return { ok: true, input };
  } catch (error) {
    return {
      ok: false,
      result:
        error instanceof AdvisoryFailure && error.reason === 'budget'
          ? { kind: 'unavailable', reason: 'budget' }
          : { kind: 'invalid' },
    };
  }
}
function failureGap(output: AdvisoryEnrichment, change: PacketChange, reason: EvidenceReason) {
  const side = change.to ? 'head' : 'base',
    gap = source(change, side, null);
  gap.id += ':' + reason;
  gap.reasons = [reason];
  addSource(output, gap);
  change.evidence.vulnerability = {
    status: 'unavailable',
    reasons: [reason],
    sourceIds: [gap.id],
  };
  output.lookups.push({ memberId: change.id, side, lookup: null, reasons: [reason] });
  if (change.to && change.from)
    output.lookups.push({ memberId: change.id, side: 'base', lookup: null, reasons: [reason] });
}
async function enrichMember(
  input: AdvisoryInput,
  output: AdvisoryEnrichment,
  change: PacketChange,
  reader: AdvisoryReader,
  cache: Map<string, AdvisoryLookup>,
) {
  const original = structuredClone(change);
  const checkpoint = {
    sources: output.sources.length,
    findings: output.findings.length,
    lookups: output.lookups.length,
  };
  try {
    const head = change.to ? await collectSide(input, change, 'head', output, reader, cache) : null;
    const base = change.from
      ? await collectSide(input, change, 'base', output, reader, cache)
      : null;
    attachFindings(change, output, base, head);
  } catch (error) {
    output.sources.length = checkpoint.sources;
    output.findings.length = checkpoint.findings;
    output.lookups.length = checkpoint.lookups;
    Object.assign(change, structuredClone(original));
    failureGap(output, change, error instanceof AdvisoryFailure ? error.reason : 'unknown');
    advisoryCheck(fits(output, input), 'budget');
    return;
  }
  if (fits(output, input)) return;
  output.sources.length = checkpoint.sources;
  output.findings.length = checkpoint.findings;
  output.lookups.length = checkpoint.lookups;
  failureGap(output, change, 'budget');
  advisoryCheck(fits(output, input), 'budget');
}
/** The side's target, or null when it has none; a resolver fault is left to the member's read. */
function prePassTarget(input: AdvisoryInput, change: PacketChange, side: 'head' | 'base') {
  if (!(side === 'head' ? change.to : change.from)) return null;
  try {
    return resolveAdvisoryTarget(input, change, side);
  } catch {
    // The member's own read reports this target's failure, inside its rollback.
    return null;
  }
}
/**
 * The pre-pass (S1 Batched Lookup item 1): settles every eligible target of both sides in batches
 * before the per-member loop, so its requests and bytes count against the stage's reader share
 * rather than any member. `pip` reviewed targets are left to their per-member OSV reads (D1), and
 * a target no batch settles is read alone as before.
 */
async function settleTargets(
  input: AdvisoryInput,
  output: AdvisoryEnrichment,
  reader: AdvisoryReader,
) {
  if (!reader.settle) return;
  const targets = output.changes
    .filter((change) => !('basis' in change))
    .flatMap((change) =>
      (['head', 'base'] as const).map((side) => prePassTarget(input, change, side)),
    )
    .filter((target) => target !== null && target.ecosystem !== 'pip');
  try {
    if (targets.length) await reader.settle(targets);
  } catch {
    // A failed pre-pass settles nothing; every target is then read alone, as before.
  }
}
/** Whether the pre-pass settled any of the member's targets, which `read` answers unsent. */
function settledMember(input: AdvisoryInput, change: PacketChange, reader: AdvisoryReader) {
  return (['head', 'base'] as const).some((side) => {
    const target = prePassTarget(input, change, side);
    return target !== null && reader.isSettled?.(target) === true;
  });
}
/**
 * A stopped reader refuses every later request (S1 Batched Lookup item 3, per target). A member
 * after `last` with a settled target is still researched: its settled sides take their lookups,
 * and the stopped reader answers each unsettled side with the stop reason without a request. A
 * member with no settled target is unresearched with the stop reason.
 */
async function finishStopped(
  input: AdvisoryInput,
  output: AdvisoryEnrichment,
  last: PacketChange,
  stopped: EvidenceReason,
  reader: AdvisoryReader,
  cache: Map<string, AdvisoryLookup>,
) {
  output.stopped = stopped;
  for (const rest of output.changes.slice(output.changes.indexOf(last) + 1)) {
    if ('basis' in rest) continue;
    if (settledMember(input, rest, reader)) await enrichMember(input, output, rest, reader, cache);
    else failureGap(output, rest, stopped);
  }
  advisoryCheck(fits(output, input), 'budget');
}
export async function enrichAdvisories(
  value: AdvisoryInput,
  dependencies: { reader: AdvisoryReader },
): Promise<AdvisoryResult> {
  const prepared = prepareAdvisoryInput(value);
  if (!prepared.ok) return prepared.result;
  const input = prepared.input;
  const output: AdvisoryEnrichment = {
    kind: 'enriched',
    binding: input.binding,
    changes: structuredClone(input.changes) as PacketChange[],
    sources: structuredClone(input.sources) as PacketSource[],
    findings: [...input.findings],
    lookups: [],
  };
  const cache = new Map<string, AdvisoryLookup>();
  try {
    advisoryCheck(fits(output, input), 'budget');
    await settleTargets(input, output, dependencies.reader);
    for (const change of output.changes) {
      if ('basis' in change) continue;
      await enrichMember(input, output, change, dependencies.reader, cache);
      const stopped = dependencies.reader.stopped?.() ?? null;
      if (stopped) {
        await finishStopped(input, output, change, stopped, dependencies.reader, cache);
        break;
      }
    }
    return freeze(output);
  } catch (error) {
    return {
      kind: 'unavailable',
      reason: error instanceof AdvisoryFailure ? error.reason : 'unknown',
    };
  }
}
/**
 * The packet part (changes, sources, findings) fits the research byte bound, and the whole output,
 * with the lookups that never enter the packet, fits the retained-byte limit.
 */
function fits(output: AdvisoryEnrichment, input: AdvisoryInput) {
  if (
    output.sources.length > packetLimits().sources ||
    output.findings.length >
      Math.min(packetLimits().findings, input.findings.length + input.limits.maxFindings)
  )
    return false;
  const bytes = enrichmentBytes(output);
  return bytes.packet <= packetBytesOf(input) && bytes.retained <= input.limits.maxRetainedBytes;
}
