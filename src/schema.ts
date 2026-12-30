import { CHAR_CODE, GIT_SHA_HEX_LENGTH, REVIEW_IDENTITY } from './format.js';
import { isDeepStrictEqual, types } from 'node:util';
import type { Finding } from './policy.js';
import type { SourceContextResult } from './context.js';
import {
  parseReviewBinding,
  positiveId,
  type RepositoryIdentity,
  type ReviewBinding,
} from './event.js';
import { limit, perRun } from './limits.js';

export const packetLimits = perRun(() =>
  Object.freeze({
    bytes: limit('packet.bytes'),
    floorBytes: limit('packet.floorBytes'),
    changes: limit('packet.changes'),
    changesMax: limit('packet.changesMax'),
    changesTimeMax: limit('packet.changesTimeMax'),
    sources: limit('packet.sources'),
    minSourceBytes: limit('packet.minSourceBytes'),
    findings: limit('packet.findings'),
    relationships: limit('packet.relationships'),
    reachability: limit('packet.reachability'),
    minVerdictBytes: limit('packet.minVerdictBytes'),
    pathInstances: limit('packet.pathInstances'),
    idCodeUnits: limit('packet.idCodeUnits'),
    identityBytes: limit('packet.identityBytes'),
    textBytes: limit('packet.textBytes'),
    listEntries: limit('packet.listEntries'),
    contextBytes: limit('packet.contextBytes'),
    excerptCodeUnits: limit('packet.excerptCodeUnits'),
    excerptCodeUnitsMax: limit('packet.excerptCodeUnitsMax'),
    facts: limit('packet.facts'),
  }),
);
const ECOSYSTEMS = ['npm', 'actions', 'uv'] as const;
const DIRECT_ROLES = ['production', 'development', 'peer', 'optional'] as const;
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
] as const;
/** The fixed set of reasons a source of evidence can be unavailable for. */
export const EVIDENCE_REASONS: readonly EvidenceReason[] = REASONS;
export type Ecosystem = (typeof ECOSYSTEMS)[number];
export type EvidenceReason = (typeof REASONS)[number];
/**
 * What the upstream lookups of a change ended as (SPEC-upstream-evidence, Answered Release Lookup
 * Amendment, rule 1, and Repository Links Amendment, rules 2 and 4). Only `failed` blocks a
 * successful review, and `unneeded`, which only a removal has, isn't a gap at all.
 */
export const UPSTREAM_DISPOSITIONS = [
  'reviewed',
  'clipped',
  'limited',
  'unlinked',
  'none',
  'unsourced',
  'unneeded',
  'failed',
] as const;
export type UpstreamDisposition = (typeof UPSTREAM_DISPOSITIONS)[number];
export type EvidenceStatus = 'available' | 'partial' | 'unavailable';
export type DeepReadonly<T> = T extends object
  ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
  : T;
export type PacketRevision = { repository: RepositoryIdentity; sha: string };
export type InventoryCoverage = {
  status: 'complete' | 'partial' | 'unavailable' | 'not_applicable';
  reasons: EvidenceReason[];
  sourceIds: string[];
};
export type PackageSource = {
  kind: 'registry' | 'git' | 'url' | 'path' | 'workspace';
  identity: string;
};
export type NpmSide = {
  root: string;
  name: string;
  lockPath: string;
  version: string;
  source: PackageSource;
  sourceId: string;
};
export type ChangeEvidence = {
  status: EvidenceStatus;
  reasons: EvidenceReason[];
  sourceIds: string[];
  /** Only on the upstream entry of a resolved npm or uv change; absent means `failed`. */
  disposition?: UpstreamDisposition;
};
export type ActionsSide = {
  workflow: string;
  jobId: string;
  stepIndex: number | null;
  action: string;
  ref: string;
  refKind: 'tag' | 'branch' | 'sha' | 'unknown';
  sourceId: string;
};
export type UvSide = {
  root: string;
  name: string;
  version: string;
  source: PackageSource;
  marker: string | null;
  extras: string[];
  groups: string[];
  sourceId: string;
};
export type NpmDeclarationSide = {
  root: string;
  name: string;
  specifiers: Partial<
    Record<'dependencies' | 'devDependencies' | 'peerDependencies' | 'optionalDependencies', string>
  >;
  sourceId: string;
};
export type DependencySide = NpmSide | ActionsSide | UvSide | NpmDeclarationSide;
type ChangeFacts = {
  id: string;
  kind: 'update' | 'addition' | 'removal';
  role: 'direct' | 'transitive' | 'unknown';
  evidence: Record<string, ChangeEvidence>;
};
export type PacketChange = ChangeFacts &
  (
    | {
        ecosystem: 'npm';
        from: NpmSide | null;
        to: NpmSide | null;
        directRoles?: ('production' | 'development' | 'peer' | 'optional')[];
      }
    | {
        ecosystem: 'npm';
        basis: 'declaration';
        role: 'direct';
        from: NpmDeclarationSide | null;
        to: NpmDeclarationSide | null;
      }
    | { ecosystem: 'actions'; from: ActionsSide | null; to: ActionsSide | null }
    | { ecosystem: 'uv'; from: UvSide | null; to: UvSide | null }
  );
export type SourceSubject = { memberId: string; side: 'base' | 'head'; value: string };
export type SourceProvenance =
  | {
      kind: 'inventory';
      repository: RepositoryIdentity;
      baseSha: string;
      headSha: string;
      absentEcosystems: Ecosystem[];
    }
  | {
      kind: 'file';
      revision: 'base' | 'head' | 'context';
      repository: RepositoryIdentity;
      sha: string;
      path: string;
    }
  | { kind: 'unavailable' }
  | {
      kind: 'upstream';
      url: string;
      title: string;
      excerpt: string;
      excerptTruncated: boolean;
      subjects: SourceSubject[];
      range: { from: string | null; to: string | null } | null;
      advisoryId?: string;
      affectedRange?: string;
    };
const SOURCE_KINDS = [
  'file-list',
  'file',
  'comparison',
  'dependabot',
  'release',
  'compare',
  'metadata',
  'advisory',
  'malware',
  'install-script',
  'publishTime',
  'deprecation',
  'trust',
  'publisher',
] as const;
export type PacketSource = {
  id: string;
  kind: (typeof SOURCE_KINDS)[number];
  ecosystems: Ecosystem[];
  memberIds: string[];
  status: EvidenceStatus;
  reasons: EvidenceReason[];
  provenance: SourceProvenance;
};
export type RelationshipProof = {
  fromId: string;
  toId: string;
  side: 'base' | 'head';
  sourceId: string;
} & ({ ecosystem: 'npm'; path: NpmSide[] } | { ecosystem: 'uv'; path: UvSide[] });
export const REACHABILITY_OUTCOMES = [
  'unreachable',
  'unknown',
  'unsupported',
  'failed',
  'truncated',
] as const;
/** A trusted collector's per-pair statement about one anchor and one member on one side. */
export type ReachabilityVerdict = {
  ecosystem: 'npm' | 'uv';
  side: 'base' | 'head';
  sourceId: string;
  anchorId: string;
  memberId: string | null;
  outcome: (typeof REACHABILITY_OUTCOMES)[number];
  reasons: EvidenceReason[];
};
export type PacketContext = Extract<SourceContextResult, { ok: true }>;
export type ReviewPacket = {
  version: 1;
  binding: ReviewBinding;
  baseSha: string;
  contextRevision: PacketRevision;
  coverage: Record<Ecosystem, InventoryCoverage>;
  changes: PacketChange[];
  sources: PacketSource[];
  findings: Finding[];
  relationships: RelationshipProof[];
  reachability: ReachabilityVerdict[];
  /** When a GitHub rate-limit stop can be retried (RFC 3339 UTC, whole seconds), or null. */
  retryAfter: string | null;
  context: PacketContext;
};
export type PacketExpected = {
  binding: ReviewBinding;
  baseSha: string;
  contextRevision: PacketRevision;
  context: PacketContext;
};
type Field =
  | 'packet'
  | 'expected'
  | 'binding'
  | 'baseSha'
  | 'contextRevision'
  | 'coverage'
  | 'changes'
  | 'sources'
  | 'findings'
  | 'relationships'
  | 'reachability'
  | 'retryAfter'
  | 'context';
type Category = 'input' | 'identity' | 'duplicate' | 'reference' | 'coverage' | 'budget';
export type PacketResult =
  | { ok: true; packet: DeepReadonly<ReviewPacket> }
  | { ok: false; error: { category: Category; field: Field } };
type SourceIndex = ReadonlyMap<string, PacketSource>;
type ChangeIndex = ReadonlyMap<string, PacketChange>;
class PacketError extends Error {
  constructor(
    readonly field: Field,
    readonly category: Category = 'input',
  ) {
    super('invalid packet');
  }
}
function requireValue(
  condition: unknown,
  field: Field,
  category: Category = 'input',
): asserts condition {
  if (!condition) throw new PacketError(field, category);
}

// Copy only own data descriptors: no caller getters or serialization hooks run.
function object(
  value: unknown,
  required: readonly string[],
  optional: readonly string[],
  field: Field,
) {
  requireValue(value !== null && typeof value === 'object' && !types.isProxy(value), field);
  const proto = Object.getPrototypeOf(value);
  requireValue(proto === Object.prototype || proto === null, field);
  const keys = Reflect.ownKeys(value);
  requireValue(keys.length <= required.length + optional.length, field);
  const result: Record<string, unknown> = {};
  for (const key of keys) {
    requireValue(
      typeof key === 'string' && (required.includes(key) || optional.includes(key)),
      field,
    );
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    requireValue(
      descriptor &&
        'value' in descriptor &&
        descriptor.enumerable &&
        descriptor.value !== undefined,
      field,
    );
    Object.defineProperty(result, key, { value: descriptor.value, enumerable: true });
  }
  requireValue(
    required.every((key) => Object.hasOwn(result, key)),
    field,
  );
  return result;
}
function array(value: unknown, limit: number, field: Field): unknown[] {
  requireValue(
    value && typeof value === 'object' && !types.isProxy(value) && Array.isArray(value),
    field,
  );
  requireValue(Object.getPrototypeOf(value) === Array.prototype, field);
  const length = Object.getOwnPropertyDescriptor(value, 'length')?.value;
  requireValue(Number.isSafeInteger(length) && length >= 0, field);
  requireValue(length <= limit, field, 'budget');
  requireValue(Reflect.ownKeys(value).length === length + 1, field);
  const result: unknown[] = [];
  for (let i = 0; i < length; i++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(i));
    requireValue(
      descriptor &&
        'value' in descriptor &&
        descriptor.enumerable &&
        descriptor.value !== undefined,
      field,
    );
    result.push(descriptor.value);
  }
  return result;
}
function text(
  value: unknown,
  field: Field,
  bytes: number = packetLimits().identityBytes,
  units: number = bytes,
  multiline = false,
  tabs = false,
): string {
  requireValue(typeof value === 'string' && value.length > 0, field);
  requireValue(value.length <= units && Buffer.byteLength(value) <= bytes, field, 'budget');
  for (const character of value) {
    const code = character.charCodeAt(0);
    requireValue(
      !(
        code >= CHAR_CODE.surrogateFirst &&
        code <= CHAR_CODE.surrogateLast &&
        character.length === 1
      ),
      field,
    );
    const lineBreak =
      (multiline && (code === CHAR_CODE.lineFeed || code === CHAR_CODE.carriageReturn)) ||
      (tabs && code === CHAR_CODE.tab);
    requireValue(
      lineBreak ||
        (code >= CHAR_CODE.firstPrintable &&
          (code < CHAR_CODE.delete || code > CHAR_CODE.lastC1Control)),
      field,
    );
  }
  return value;
}
function id(value: unknown, field: Field) {
  return text(value, field, packetLimits().identityBytes, packetLimits().idCodeUnits);
}
function choice<const T extends readonly string[]>(
  value: unknown,
  choices: T,
  field: Field,
): T[number] {
  requireValue(typeof value === 'string' && choices.includes(value), field);
  return value;
}
function distinct<T>(values: T[], field: Field): T[] {
  requireValue(new Set(values).size === values.length, field, 'duplicate');
  return values;
}
function ids(value: unknown, field: Field) {
  return distinct(
    array(value, packetLimits().listEntries, field).map((v) => id(v, field)),
    field,
  );
}
function reasons(value: unknown, field: Field) {
  return distinct(
    array(value, packetLimits().listEntries, field).map((v) => choice(v, REASONS, field)),
    field,
  );
}
function positive(value: unknown, field: Field): number {
  requireValue(positiveId(value), field, 'identity');
  return value;
}
function sha(value: unknown, field: Field) {
  requireValue(
    typeof value === 'string' &&
      value.length === GIT_SHA_HEX_LENGTH &&
      /^[a-f\d]{40}$/iu.test(value),
    field,
    'identity',
  );
  return value.toLowerCase();
}
function path(value: unknown, field: Field, root = false) {
  const result = text(value, field);
  requireValue(
    !result.includes('\\') &&
      !/^[a-z]:/iu.test(result) &&
      ((root && result === '.') || result.split('/').every((s) => s && s !== '.' && s !== '..')),
    field,
  );
  return result;
}
function repository(value: unknown, field: Field): RepositoryIdentity {
  const r = object(value, ['id', 'owner', 'name'], [], field);
  const owner = text(r.owner, field),
    name = text(r.name, field);
  requireValue(/^[\w.-]+$/u.test(owner) && /^[\w.-]+$/u.test(name), field, 'identity');
  return { id: positive(r.id, field), owner: owner.toLowerCase(), name: name.toLowerCase() };
}
function binding(value: unknown): ReviewBinding {
  const r = object(
    value,
    [
      'repository',
      'workflow',
      'runId',
      'runAttempt',
      'pullNumber',
      'headRepository',
      'headSha',
      'baseRef',
      'baseSha',
      'mergeBaseSha',
      'actorId',
      'conclusion',
      'identity',
    ],
    [],
    'binding',
  );
  const workflow = object(r.workflow, ['id', 'path'], [], 'binding');
  const tuple = array(r.identity, REVIEW_IDENTITY.length, 'binding');
  requireValue(tuple.length === REVIEW_IDENTITY.length, 'binding', 'identity');
  const copy = {
    repository: repository(r.repository, 'binding'),
    workflow: { id: positive(workflow.id, 'binding'), path: path(workflow.path, 'binding') },
    runId: positive(r.runId, 'binding'),
    runAttempt: positive(r.runAttempt, 'binding'),
    pullNumber: positive(r.pullNumber, 'binding'),
    actorId: positive(r.actorId, 'binding'),
    headRepository: repository(r.headRepository, 'binding'),
    headSha: sha(r.headSha, 'binding'),
    baseRef: text(r.baseRef, 'binding'),
    baseSha: sha(r.baseSha, 'binding'),
    mergeBaseSha: sha(r.mergeBaseSha, 'binding'),
    conclusion: text(r.conclusion, 'binding'),
    identity: [
      ...tuple.slice(0, REVIEW_IDENTITY.shaIndex).map((v) => positive(v, 'binding')),
      sha(tuple[REVIEW_IDENTITY.shaIndex], 'binding'),
    ],
  };
  const parsed = parseReviewBinding(copy);
  requireValue(parsed, 'binding', 'identity');
  return parsed;
}
function revision(value: unknown): PacketRevision {
  const r = object(value, ['repository', 'sha'], [], 'contextRevision');
  return {
    repository: repository(r.repository, 'contextRevision'),
    sha: sha(r.sha, 'contextRevision'),
  };
}
const CONTEXT_REASONS = [
  'no-match',
  'missing-source',
  'excluded-source',
  'suspicious-line',
  'unsupported-type',
  'out-of-scope',
  'inventory-limit',
  'candidate-limit',
  'file-byte-limit',
  'total-read-limit',
  'excerpt-limit',
  'fact-limit',
  'context-byte-limit',
  'budget',
] as const;
function context(value: unknown): PacketContext {
  const r = object(value, ['ok', 'status', 'dependencies', 'reasons'], [], 'context');
  requireValue(r.ok === true, 'context');
  const status = choice(r.status, ['available', 'partial', 'unavailable', 'disabled'], 'context');
  const limits = (v: unknown) =>
    distinct(
      array(v, packetLimits().listEntries, 'context').map((x) =>
        choice(x, CONTEXT_REASONS, 'context'),
      ),
      'context',
    );
  const dependencies = array(r.dependencies, packetLimits().changes, 'context').map((v) => {
    const d = object(v, ['id', 'name', 'status', 'reasons', 'facts'], [], 'context');
    const facts = array(d.facts, packetLimits().facts, 'context').map((v) => {
      const f = object(v, ['kind', 'path', 'excerpt', 'excerptTruncated'], [], 'context');
      requireValue(f.kind === 'package-usage', 'context');
      const file = path(f.path, 'context');
      requireValue(
        file.split('/').every((s) => !s.startsWith('.')) &&
          /\.(?:[cm]?[jt]sx?|svelte)$/u.test(file),
        'context',
      );
      return {
        kind: 'package-usage' as const,
        path: file,
        excerpt: text(
          f.excerpt,
          'context',
          packetLimits().textBytes,
          packetLimits().excerptCodeUnits,
          false,
          true,
        ),
        excerptTruncated: bool(f.excerptTruncated, 'context'),
      };
    });
    const entry = {
      id: id(d.id, 'context'),
      name: id(d.name, 'context'),
      status: choice(d.status, ['available', 'partial', 'unavailable'], 'context'),
      reasons: limits(d.reasons),
      facts,
    };
    requireValue(
      entry.status !== 'available' || (entry.facts.length > 0 && entry.reasons.length === 0),
      'context',
      'coverage',
    );
    requireValue(entry.status !== 'unavailable' || entry.facts.length === 0, 'context', 'coverage');
    return entry;
  });
  distinct(
    dependencies.map((d) => d.id),
    'context',
  );
  const result: PacketContext = { ok: true, status, reasons: limits(r.reasons), dependencies };
  requireValue(
    status !== 'disabled' || (dependencies.length === 0 && result.reasons.length === 0),
    'context',
  );
  requireValue(
    Buffer.byteLength(JSON.stringify(result)) <= packetLimits().contextBytes,
    'context',
    'budget',
  );
  return result;
}
function linkContext(ctx: PacketContext, changes: ChangeIndex) {
  if (ctx.status === 'disabled') return;
  requireValue(ctx.dependencies.length === changes.size, 'context', 'reference');
  for (const d of ctx.dependencies) {
    const c = changes.get(d.id),
      side = c?.to ?? c?.from;
    requireValue(
      side && d.name === ('name' in side ? side.name : side.action),
      'context',
      'reference',
    );
  }
}
function expected(value: unknown): PacketExpected {
  // Section helpers label failures for the packet; a bad trusted argument is W2's own bug.
  try {
    const r = object(value, ['binding', 'baseSha', 'contextRevision', 'context'], [], 'expected');
    return {
      binding: binding(r.binding),
      baseSha: sha(r.baseSha, 'baseSha'),
      contextRevision: revision(r.contextRevision),
      context: context(r.context),
    };
  } catch {
    throw new PacketError('expected');
  }
}
function url(value: unknown, field: Field) {
  const result = text(value, field),
    parsed = URL.parse(result);
  requireValue(
    parsed &&
      parsed.protocol === 'https:' &&
      parsed.hostname &&
      !parsed.username &&
      !parsed.password,
    field,
  );
  for (const key of parsed.searchParams.keys())
    requireValue(!/token|secret|password|credential|api.?key|authorization/iu.test(key), field);
  return result;
}
function bool(value: unknown, field: Field): boolean {
  requireValue(typeof value === 'boolean', field);
  return value;
}
function nullableText(value: unknown, field: Field) {
  return value === null ? null : text(value, field);
}
function ecosystemList(value: unknown) {
  const result = distinct(
    array(value, ECOSYSTEMS.length, 'sources').map((v) => choice(v, ECOSYSTEMS, 'sources')),
    'sources',
  );
  requireValue(result.length > 0, 'sources');
  return result;
}
function provenance(value: unknown, e: PacketExpected): SourceProvenance {
  const tag = object(
    value,
    ['kind'],
    [
      'repository',
      'baseSha',
      'headSha',
      'absentEcosystems',
      'revision',
      'sha',
      'path',
      'url',
      'title',
      'excerpt',
      'excerptTruncated',
      'subjects',
      'range',
      'advisoryId',
      'affectedRange',
    ],
    'sources',
  );
  if (tag.kind === 'unavailable') {
    object(value, ['kind'], [], 'sources');
    return { kind: 'unavailable' };
  }
  if (tag.kind === 'inventory') {
    const r = object(
      value,
      ['kind', 'repository', 'baseSha', 'headSha', 'absentEcosystems'],
      [],
      'sources',
    );
    const repo = repository(r.repository, 'sources');
    requireValue(
      isDeepStrictEqual(repo, e.binding.repository) &&
        sha(r.baseSha, 'sources') === e.baseSha &&
        sha(r.headSha, 'sources') === e.binding.headSha,
      'sources',
      'identity',
    );
    const absent = distinct(
      array(r.absentEcosystems, ECOSYSTEMS.length, 'sources').map((v) =>
        choice(v, ECOSYSTEMS, 'sources'),
      ),
      'sources',
    );
    return {
      kind: 'inventory',
      repository: repo,
      baseSha: e.baseSha,
      headSha: e.binding.headSha,
      absentEcosystems: absent,
    };
  }
  if (tag.kind === 'file') {
    const r = object(value, ['kind', 'revision', 'repository', 'sha', 'path'], [], 'sources');
    const side = choice(r.revision, ['base', 'head', 'context'], 'sources');
    const repo = repository(r.repository, 'sources'),
      commit = sha(r.sha, 'sources');
    const expectedRepo =
      side === 'head'
        ? e.binding.headRepository
        : side === 'base'
          ? e.binding.repository
          : e.contextRevision.repository;
    const expectedSha =
      side === 'head' ? e.binding.headSha : side === 'base' ? e.baseSha : e.contextRevision.sha;
    requireValue(
      isDeepStrictEqual(repo, expectedRepo) && commit === expectedSha,
      'sources',
      'identity',
    );
    return {
      kind: 'file',
      revision: side,
      repository: repo,
      sha: commit,
      path: path(r.path, 'sources'),
    };
  }
  requireValue(tag.kind === 'upstream', 'sources');
  return upstreamProvenance(value);
}
function upstreamProvenance(value: unknown): Extract<SourceProvenance, { kind: 'upstream' }> {
  const r = object(
    value,
    ['kind', 'url', 'title', 'excerpt', 'excerptTruncated', 'subjects', 'range'],
    ['advisoryId', 'affectedRange'],
    'sources',
  );
  const subjects = array(r.subjects, packetLimits().listEntries, 'sources').map((v) => {
    const t = object(v, ['memberId', 'side', 'value'], [], 'sources');
    return {
      memberId: id(t.memberId, 'sources'),
      side: choice(t.side, ['base', 'head'], 'sources'),
      value: text(t.value, 'sources'),
    };
  });
  requireValue(subjects.length > 0, 'sources');
  distinct(
    subjects.map((v) => JSON.stringify([v.memberId, v.side])),
    'sources',
  );
  let range = null;
  if (r.range !== null) {
    const t = object(r.range, ['from', 'to'], [], 'sources');
    range = { from: nullableText(t.from, 'sources'), to: nullableText(t.to, 'sources') };
    requireValue(range.from !== null || range.to !== null, 'sources');
  }
  return {
    kind: 'upstream',
    url: url(r.url, 'sources'),
    title: text(r.title, 'sources', packetLimits().textBytes),
    excerpt: text(
      r.excerpt,
      'sources',
      packetLimits().textBytes,
      packetLimits().textBytes,
      true,
      true,
    ),
    excerptTruncated: bool(r.excerptTruncated, 'sources'),
    subjects,
    range,
    ...(r.advisoryId !== undefined ? { advisoryId: id(r.advisoryId, 'sources') } : {}),
    ...(r.affectedRange !== undefined ? { affectedRange: text(r.affectedRange, 'sources') } : {}),
  };
}
function source(value: unknown, e: PacketExpected): PacketSource {
  const r = object(
    value,
    ['id', 'kind', 'ecosystems', 'memberIds', 'status', 'reasons', 'provenance'],
    [],
    'sources',
  );
  const kind = choice(r.kind, SOURCE_KINDS, 'sources');
  const status = choice(r.status, ['available', 'partial', 'unavailable'], 'sources');
  const limits = reasons(r.reasons, 'sources'),
    scopes = ecosystemList(r.ecosystems),
    p = provenance(r.provenance, e);
  requireValue((status === 'available') === (limits.length === 0), 'sources', 'coverage');
  requireValue(p.kind !== 'unavailable' || status === 'unavailable', 'sources', 'coverage');
  requireValue((kind === 'file-list') === (p.kind === 'inventory'), 'sources');
  if (kind === 'file') requireValue(p.kind === 'file' || p.kind === 'unavailable', 'sources');
  else if (kind !== 'file-list')
    requireValue(p.kind === 'upstream' || p.kind === 'unavailable', 'sources');
  if (p.kind === 'inventory')
    requireValue(
      p.absentEcosystems.every((v) => scopes.includes(v)) &&
        (status === 'available' || p.absentEcosystems.length === 0),
      'sources',
      'coverage',
    );
  const members = ids(r.memberIds, 'sources');
  if (p.kind === 'inventory') requireValue(members.length === 0, 'sources', 'reference');
  if (p.kind === 'upstream') {
    requireValue(
      members.length > 0 &&
        p.subjects.every((v) => members.includes(v.memberId)) &&
        members.every((v) => p.subjects.some((t) => t.memberId === v)),
      'sources',
      'reference',
    );
  }
  return {
    id: id(r.id, 'sources'),
    kind,
    ecosystems: scopes,
    memberIds: members,
    status,
    reasons: limits,
    provenance: p,
  };
}
function packageSource(value: unknown, field: Field): PackageSource {
  const r = object(value, ['kind', 'identity'], [], field);
  const kind = choice(r.kind, ['registry', 'git', 'url', 'path', 'workspace'], field);
  const identity =
    kind === 'registry' || kind === 'url' || kind === 'git'
      ? url(r.identity, field)
      : path(r.identity, field, true);
  return { kind, identity };
}
function npmSide(value: unknown, field: Field = 'changes'): NpmSide {
  const r = object(value, ['root', 'name', 'lockPath', 'version', 'source', 'sourceId'], [], field);
  return {
    root: path(r.root, field, true),
    name: id(r.name, field),
    lockPath: path(r.lockPath, field),
    version: text(r.version, field),
    source: packageSource(r.source, field),
    sourceId: id(r.sourceId, field),
  };
}
const REQUIRED_EVIDENCE = ['upstream', 'vulnerability', 'malware'] as const;
const OPTIONAL_SIGNALS = ['publishTime', 'deprecation', 'trust', 'publisher'] as const;
/** Every evidence category a change can carry; UNIT_TEXT in src/limits.ts is pinned to it. */
export const EVIDENCE_CATEGORIES: readonly string[] = [
  ...REQUIRED_EVIDENCE,
  'installScript',
  ...OPTIONAL_SIGNALS,
];
function evidence(value: unknown, ecosystem: Ecosystem): Record<string, ChangeEvidence> {
  const required =
    ecosystem === 'npm' ? [...REQUIRED_EVIDENCE, 'installScript'] : [...REQUIRED_EVIDENCE];
  const r = object(value, required, OPTIONAL_SIGNALS, 'changes');
  return Object.fromEntries(
    Object.entries(r).map(([key, value]) => {
      const decided = key === 'upstream' && ecosystem !== 'actions' ? ['disposition'] : [];
      const v = object(value, ['status', 'reasons', 'sourceIds'], decided, 'changes');
      const status = choice(v.status, ['available', 'partial', 'unavailable'], 'changes');
      const limits = reasons(v.reasons, 'changes'),
        sourceIds = ids(v.sourceIds, 'changes');
      requireValue((status === 'available') === (limits.length === 0), 'changes', 'coverage');
      requireValue(status !== 'available' || sourceIds.length > 0, 'changes', 'coverage');
      if (!Object.hasOwn(v, 'disposition')) return [key, { status, reasons: limits, sourceIds }];
      const disposition = choice(v.disposition, UPSTREAM_DISPOSITIONS, 'changes');
      requireValue(
        (status === 'available') === (disposition === 'reviewed'),
        'changes',
        'coverage',
      );
      return [key, { status, reasons: limits, sourceIds, disposition }];
    }),
  );
}
function actionsSide(value: unknown): ActionsSide {
  const r = object(
    value,
    ['workflow', 'jobId', 'stepIndex', 'action', 'ref', 'refKind', 'sourceId'],
    [],
    'changes',
  );
  const workflow = path(r.workflow, 'changes');
  requireValue(/^\.github\/workflows\/[^/]+\.ya?ml$/u.test(workflow), 'changes');
  const action = path(r.action, 'changes');
  requireValue(action.split('/').length >= 2 && !action.includes('@'), 'changes');
  const stepIndex = r.stepIndex;
  requireValue(
    stepIndex === null ||
      (typeof stepIndex === 'number' && Number.isSafeInteger(stepIndex) && stepIndex >= 0),
    'changes',
  );
  const refKind = choice(r.refKind, ['tag', 'branch', 'sha', 'unknown'], 'changes');
  const ref = refKind === 'sha' ? sha(r.ref, 'changes') : text(r.ref, 'changes');
  return {
    workflow,
    jobId: id(r.jobId, 'changes'),
    stepIndex,
    action: id(action, 'changes'),
    ref,
    refKind,
    sourceId: id(r.sourceId, 'changes'),
  };
}
function sortedIds(value: unknown, field: Field) {
  const result = ids(value, field);
  requireValue(isDeepStrictEqual(result, [...result].sort()), field);
  return result;
}
function uvSide(value: unknown, field: Field = 'changes'): UvSide {
  const r = object(
    value,
    ['root', 'name', 'version', 'source', 'marker', 'extras', 'groups', 'sourceId'],
    [],
    field,
  );
  const name = id(r.name, field);
  requireValue(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(name), field);
  return {
    root: path(r.root, field, true),
    name,
    version: text(r.version, field),
    source: packageSource(r.source, field),
    marker: nullableText(r.marker, field),
    extras: sortedIds(r.extras, field),
    groups: sortedIds(r.groups, field),
    sourceId: id(r.sourceId, field),
  };
}
function changeSides<T extends { sourceId: string }>(
  r: Record<string, unknown>,
  kind: ChangeFacts['kind'],
  parse: (v: unknown) => T,
) {
  const from = r.from === null ? null : parse(r.from),
    to = r.to === null ? null : parse(r.to);
  requireValue(
    (kind === 'addition' && from === null && to !== null) ||
      (kind === 'removal' && from !== null && to === null) ||
      (kind === 'update' && from !== null && to !== null),
    'changes',
  );
  if (from && to) {
    const { sourceId: _oldSource, ...oldIdentity } = from;
    const { sourceId: _newSource, ...newIdentity } = to;
    requireValue(!isDeepStrictEqual(oldIdentity, newIdentity), 'changes');
  }
  return { from, to };
}
const DECLARATION_SECTIONS = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'optionalDependencies',
] as const;
function declarationSide(value: unknown): NpmDeclarationSide {
  const r = object(value, ['root', 'name', 'specifiers', 'sourceId'], [], 'changes');
  const entries = object(r.specifiers, [], DECLARATION_SECTIONS, 'changes');
  requireValue(Object.keys(entries).length > 0, 'changes');
  const specifiers: NpmDeclarationSide['specifiers'] = {};
  for (const section of DECLARATION_SECTIONS) {
    if (!Object.hasOwn(entries, section)) continue;
    const value = entries[section];
    requireValue(typeof value === 'string', 'changes');
    if (value !== '') text(value, 'changes');
    requireValue(
      !/\/\/(?!git@[^/\s@]*(?:[/\s]|$))[^/\s]*@|[?&](?:token|key|password|secret|auth)=/iu.test(
        value,
      ),
      'changes',
    );
    specifiers[section] = value;
  }
  return {
    root: path(r.root, 'changes', true),
    name: id(r.name, 'changes'),
    specifiers,
    sourceId: id(r.sourceId, 'changes'),
  };
}
function declaration(r: Record<string, unknown>): PacketChange {
  requireValue(r.role === 'direct' && !Object.hasOwn(r, 'directRoles'), 'changes');
  object(r.evidence, [], [], 'changes');
  const kind = choice(r.kind, ['update', 'addition', 'removal'], 'changes');
  const sides = changeSides(r, kind, declarationSide);
  if (sides.from && sides.to)
    requireValue(
      sides.from.root === sides.to.root && sides.from.name === sides.to.name,
      'changes',
      'identity',
    );
  return {
    id: id(r.id, 'changes'),
    ecosystem: 'npm',
    basis: 'declaration',
    kind,
    role: 'direct',
    evidence: {},
    ...sides,
  };
}
function change(value: unknown): PacketChange {
  const r = object(
    value,
    ['id', 'ecosystem', 'kind', 'from', 'to', 'role', 'evidence'],
    ['directRoles', 'basis'],
    'changes',
  );
  const ecosystem = choice(r.ecosystem, ECOSYSTEMS, 'changes');
  if (Object.hasOwn(r, 'basis')) {
    requireValue(ecosystem === 'npm' && r.basis === 'declaration', 'changes');
    return declaration(r);
  }
  const facts: ChangeFacts = {
    id: id(r.id, 'changes'),
    kind: choice(r.kind, ['update', 'addition', 'removal'], 'changes'),
    role: choice(r.role, ['direct', 'transitive', 'unknown'], 'changes'),
    evidence: evidence(r.evidence, ecosystem),
  };
  const isUnneeded = facts.evidence.upstream.disposition === 'unneeded';
  requireValue(!isUnneeded || facts.kind === 'removal', 'changes', 'coverage');
  requireValue(ecosystem === 'npm' || !Object.hasOwn(r, 'directRoles'), 'changes');
  if (ecosystem === 'actions')
    return { ...facts, ecosystem, ...changeSides(r, facts.kind, actionsSide) };
  if (ecosystem === 'uv') return { ...facts, ecosystem, ...changeSides(r, facts.kind, uvSide) };
  const result: Extract<PacketChange, { ecosystem: 'npm' }> = {
    ...facts,
    ecosystem,
    ...changeSides(r, facts.kind, npmSide),
  };
  if (r.directRoles !== undefined) {
    requireValue(facts.role === 'direct', 'changes');
    result.directRoles = distinct(
      array(r.directRoles, DIRECT_ROLES.length, 'changes').map((v) =>
        choice(v, DIRECT_ROLES, 'changes'),
      ),
      'changes',
    );
    requireValue(result.directRoles.length > 0, 'changes');
  }
  return result;
}
function sideValue(side: DependencySide) {
  return 'version' in side ? side.version : 'ref' in side ? side.ref : undefined;
}
function instanceKey(c: PacketChange, side: DependencySide) {
  if ('specifiers' in side) return JSON.stringify(['npm', 'declaration', side.root, side.name]);
  if ('workflow' in side)
    return JSON.stringify([c.ecosystem, side.workflow, side.jobId, side.stepIndex]);
  if ('lockPath' in side) return JSON.stringify([c.ecosystem, side.root, side.lockPath]);
  return JSON.stringify([
    c.ecosystem,
    side.root,
    side.name,
    side.version,
    side.source,
    side.marker,
    side.extras,
    side.groups,
  ]);
}
function inventoryPaths(side: DependencySide) {
  if ('workflow' in side) return [side.workflow];
  const prefix = side.root === '.' ? '' : side.root + '/';
  if ('specifiers' in side) return [prefix + 'package.json'];
  if ('lockPath' in side) return [prefix + 'package-lock.json'];
  return [prefix + 'uv.lock', prefix + 'pyproject.toml'];
}
function category(s: PacketSource) {
  const categories: Partial<Record<PacketSource['kind'], string>> = {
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
  return categories[s.kind];
}
function scoped(s: PacketSource, c: PacketChange) {
  requireValue(
    s.ecosystems.includes(c.ecosystem) && s.memberIds.includes(c.id),
    'changes',
    'reference',
  );
}
function linkChangeInventory(c: PacketChange, sources: SourceIndex) {
  for (const key of ['from', 'to'] as const) {
    const side = c[key];
    if (!side) continue;
    const s = sources.get(side.sourceId);
    requireValue(s, 'changes', 'reference');
    scoped(s, c);
    const p = s.provenance;
    requireValue(
      s.kind === 'file' &&
        s.status === 'available' &&
        p.kind === 'file' &&
        p.revision === (key === 'from' ? 'base' : 'head'),
      'changes',
      'reference',
    );
    requireValue(inventoryPaths(side).includes(p.path), 'changes', 'reference');
  }
}
function linkChangeEvidence(c: PacketChange, sources: SourceIndex) {
  for (const [key, entry] of Object.entries(c.evidence)) {
    for (const sourceId of entry.sourceIds) {
      const s = sources.get(sourceId);
      requireValue(s && category(s) === key, 'changes', 'reference');
      scoped(s, c);
      requireValue(entry.status !== 'available' || s.status === 'available', 'changes', 'coverage');
    }
    if (entry.status !== 'available') continue;
    const needed =
      key === 'installScript'
        ? (['from', 'to'] as const).filter((k) => c[k] !== null)
        : [c.to ? 'to' : 'from'];
    for (const side of needed)
      requireValue(
        entry.sourceIds.some((ref) => {
          const s = sources.get(ref);
          return (
            s?.provenance.kind === 'upstream' &&
            supportsSide(s, c.id, side === 'from' ? 'base' : 'head')
          );
        }),
        'changes',
        'coverage',
      );
  }
}
function linkComparisonRange(
  memberIds: string[],
  range: NonNullable<Extract<SourceProvenance, { kind: 'upstream' }>['range']>,
  changes: ChangeIndex,
) {
  for (const memberId of memberIds) {
    const c = changes.get(memberId);
    requireValue(c, 'sources', 'reference');
    requireValue(
      (range.from === null || (c.from && sideValue(c.from) === range.from)) &&
        (range.to === null || (c.to && sideValue(c.to) === range.to)),
      'sources',
      'reference',
    );
  }
}
function linkSourceAttribution(s: PacketSource, changes: ChangeIndex) {
  for (const memberId of s.memberIds) {
    const c = changes.get(memberId);
    requireValue(c, 'sources', 'reference');
    requireValue(s.ecosystems.includes(c.ecosystem), 'sources', 'reference');
  }
  if (s.provenance.kind === 'inventory')
    requireValue(
      ![...changes.values()].some(
        (c) =>
          s.provenance.kind === 'inventory' && s.provenance.absentEcosystems.includes(c.ecosystem),
      ),
      'sources',
      'coverage',
    );
  if (s.provenance.kind !== 'upstream') return;
  if (s.kind === 'compare' && s.provenance.range)
    linkComparisonRange(s.memberIds, s.provenance.range, changes);
  for (const t of s.provenance.subjects) {
    const c = changes.get(t.memberId);
    requireValue(c, 'sources', 'reference');
    const side = t.side === 'base' ? c.from : c.to;
    requireValue(side && sideValue(side) === t.value, 'sources', 'reference');
    const range = s.provenance.range;
    if (range)
      requireValue((t.side === 'base' ? range.from : range.to) === t.value, 'sources', 'reference');
  }
}
function linkChanges(changes: PacketChange[], sources: SourceIndex): ChangeIndex {
  distinct(
    changes.map((c) => c.id),
    'changes',
  );
  const byId = new Map(changes.map((c) => [c.id, c]));
  for (const side of ['from', 'to'] as const)
    distinct(
      changes.flatMap((c) => (c[side] ? [instanceKey(c, c[side])] : [])),
      'changes',
    );
  for (const c of changes) {
    linkChangeInventory(c, sources);
    linkChangeEvidence(c, sources);
  }
  for (const source of sources.values()) linkSourceAttribution(source, byId);
  return byId;
}
const FINDING_FIELDS = ['id', 'memberId', 'references', 'rationale', 'remediation', 'validation'];
function finding(value: unknown): Finding {
  const tag = object(
    value,
    [...FINDING_FIELDS, 'kind'],
    [
      'severity',
      'applicability',
      'affectedRange',
      'change',
      'currentLicense',
      'proposedLicense',
      'publishedAt',
      'deprecated',
      'detail',
    ],
    'findings',
  );
  const kind = choice(
    tag.kind,
    [
      'vulnerability',
      'malware',
      'incompatibleMigration',
      'applicableCodemod',
      'compatibilityUncertainty',
      'supplyChainChange',
      'licenseChange',
      'releaseMetadata',
      'informational',
    ],
    'findings',
  );
  const fields: Record<typeof kind, string[]> = {
    vulnerability: ['severity', 'applicability', 'affectedRange'],
    malware: ['applicability', 'affectedRange'],
    incompatibleMigration: [],
    applicableCodemod: [],
    compatibilityUncertainty: ['change'],
    supplyChainChange: ['change'],
    licenseChange: ['currentLicense', 'proposedLicense'],
    releaseMetadata: ['publishedAt', 'deprecated'],
    informational: ['detail'],
  };
  const r = object(value, [...FINDING_FIELDS, 'kind'], fields[kind], 'findings');
  const refs = ids(r.references, 'findings');
  requireValue(refs.length > 0, 'findings', 'reference');
  const actions = (v: unknown) =>
    array(v, packetLimits().listEntries, 'findings').map((t) =>
      text(t, 'findings', packetLimits().textBytes),
    );
  const base = {
    id: id(r.id, 'findings'),
    memberId: id(r.memberId, 'findings'),
    references: refs,
    rationale: text(r.rationale, 'findings', packetLimits().textBytes),
    remediation: actions(r.remediation),
    validation: actions(r.validation),
  };
  switch (kind) {
    case 'vulnerability':
    case 'malware': {
      const applicability = choice(
        r.applicability,
        ['affects_proposed', 'resolved_by_proposed', 'unaffected', 'withdrawn'],
        'findings',
      );
      const range =
        r.affectedRange !== undefined ? { affectedRange: text(r.affectedRange, 'findings') } : {};
      if (kind === 'malware') return { ...base, kind, applicability, ...range };
      return {
        ...base,
        kind,
        applicability,
        ...range,
        ...(r.severity !== undefined
          ? { severity: choice(r.severity, ['critical', 'high', 'moderate', 'low'], 'findings') }
          : {}),
      };
    }
    case 'incompatibleMigration':
    case 'applicableCodemod':
      return { ...base, kind };
    case 'compatibilityUncertainty':
      return {
        ...base,
        kind,
        change: choice(
          r.change,
          ['raised_runtime_floor', 'tightened_peer_range', 'deprecated_workflow_input'],
          'findings',
        ),
      };
    case 'supplyChainChange':
      return {
        ...base,
        kind,
        change: choice(
          r.change,
          [
            'install_script',
            'package_source',
            'publisher',
            'trust_downgrade',
            'action_identity',
            'mutable_action_ref',
          ],
          'findings',
        ),
      };
    case 'licenseChange':
      return {
        ...base,
        kind,
        currentLicense: text(r.currentLicense, 'findings'),
        proposedLicense: text(r.proposedLicense, 'findings'),
      };
    case 'releaseMetadata':
      return { ...base, ...releaseMetadata(r) };
    case 'informational':
      return { ...base, kind, detail: text(r.detail, 'findings', packetLimits().textBytes) };
  }
}
function releaseMetadata(
  r: Record<string, unknown>,
): Pick<Extract<Finding, { kind: 'releaseMetadata' }>, 'kind' | 'publishedAt' | 'deprecated'> {
  requireValue(Object.hasOwn(r, 'publishedAt') || Object.hasOwn(r, 'deprecated'), 'findings');
  let publishedAt: number | undefined;
  let deprecated: Extract<Finding, { kind: 'releaseMetadata' }>['deprecated'];
  if (r.publishedAt !== undefined) {
    requireValue(
      typeof r.publishedAt === 'number' &&
        Number.isSafeInteger(r.publishedAt) &&
        r.publishedAt >= 0 &&
        Number.isFinite(new Date(r.publishedAt).getTime()),
      'findings',
    );
    publishedAt = r.publishedAt;
  }
  if (r.deprecated !== undefined) {
    const d = object(r.deprecated, ['marker'], ['reason'], 'findings');
    deprecated = {
      marker: choice(d.marker, ['deprecated', 'yanked'], 'findings'),
      ...(d.reason !== undefined
        ? { reason: text(d.reason, 'findings', packetLimits().textBytes) }
        : {}),
    };
  }
  return {
    kind: 'releaseMetadata',
    ...(publishedAt !== undefined ? { publishedAt } : {}),
    ...(deprecated !== undefined ? { deprecated } : {}),
  };
}
function findingSourceKinds(f: Finding): readonly PacketSource['kind'][] {
  switch (f.kind) {
    case 'vulnerability':
      return ['advisory'];
    case 'malware':
      return ['malware'];
    case 'incompatibleMigration':
      return ['release', 'compare', 'metadata', 'file'];
    case 'applicableCodemod':
    case 'compatibilityUncertainty':
      return ['release', 'compare', 'metadata'];
    case 'licenseChange':
      return ['metadata', 'release', 'compare'];
    case 'releaseMetadata':
      return ['publishTime', 'deprecation'];
    case 'supplyChainChange': {
      const kinds: Record<typeof f.change, readonly PacketSource['kind'][]> = {
        install_script: ['install-script'],
        package_source: ['file', 'metadata'],
        publisher: ['publisher'],
        trust_downgrade: ['trust'],
        action_identity: ['file'],
        mutable_action_ref: ['file'],
      };
      return kinds[f.change];
    }
    case 'informational':
      return ['file', 'release', 'compare', 'metadata', 'advisory', 'malware', ...OPTIONAL_SIGNALS];
  }
}
function validateSupplyChainFinding(
  f: Extract<Finding, { kind: 'supplyChainChange' }>,
  c: PacketChange,
) {
  if (f.change === 'install_script') requireValue(c.ecosystem === 'npm', 'findings', 'reference');
  if (f.change === 'action_identity' || f.change === 'mutable_action_ref') {
    requireValue(c.ecosystem === 'actions' && c.from && c.to, 'findings', 'reference');
    if (f.change === 'action_identity')
      requireValue(
        c.from.action.split('/').slice(0, 2).join('/').toLowerCase() !==
          c.to.action.split('/').slice(0, 2).join('/').toLowerCase(),
        'findings',
        'reference',
      );
    else requireValue(c.from.refKind === 'sha' && c.to.refKind !== 'sha', 'findings', 'reference');
  }
  if (f.change === 'package_source')
    requireValue(
      c.ecosystem !== 'actions' &&
        c.from &&
        c.to &&
        'source' in c.from &&
        'source' in c.to &&
        !isDeepStrictEqual(c.from.source, c.to.source),
      'findings',
      'reference',
    );
}
function supportsSide(s: PacketSource, memberId: string, side: 'base' | 'head') {
  return s.provenance.kind === 'file'
    ? s.provenance.revision === side
    : s.provenance.kind === 'upstream' &&
        s.provenance.subjects.some((t) => t.memberId === memberId && t.side === side);
}
function findingSides(f: Finding, c: PacketChange): ('base' | 'head')[] {
  if (f.kind === 'informational') return [];
  if (f.kind === 'vulnerability' || f.kind === 'malware') {
    if (f.applicability === 'resolved_by_proposed') return ['base', 'head'];
    if (f.applicability === 'affects_proposed' || c.to) return ['head'];
    return ['base'];
  }
  if (f.kind === 'licenseChange') return ['base', 'head'];
  if (f.kind === 'supplyChainChange')
    return f.change === 'install_script' && !c.from ? ['head'] : ['base', 'head'];
  return ['head'];
}
function linkFindingReference(
  ref: string,
  f: Finding,
  c: PacketChange,
  sources: SourceIndex,
  claims: Map<string, string>,
): PacketSource {
  const s = sources.get(ref);
  requireValue(
    s &&
      s.ecosystems.includes(c.ecosystem) &&
      s.memberIds.includes(c.id) &&
      findingSourceKinds(f).includes(s.kind) &&
      s.status !== 'unavailable',
    'findings',
    'reference',
  );
  requireValue(
    s.provenance.kind === 'file' ||
      (s.provenance.kind === 'upstream' &&
        s.provenance.range !== null &&
        s.provenance.subjects.some((t) => t.memberId === c.id)),
    'findings',
    'reference',
  );
  if ((f.kind === 'vulnerability' || f.kind === 'malware') && s.provenance.kind === 'upstream') {
    if (f.kind === 'vulnerability') requireValue(s.provenance.advisoryId, 'findings', 'reference');
    if (f.affectedRange !== undefined)
      requireValue(f.affectedRange === s.provenance.affectedRange, 'findings', 'reference');
    for (const t of s.provenance.subjects.filter((t) => t.memberId === c.id)) {
      const claim = JSON.stringify([s.provenance.advisoryId ?? s.provenance.url, c.id, t.side]);
      requireValue(
        !claims.has(claim) || claims.get(claim) === f.applicability,
        'findings',
        'reference',
      );
      claims.set(claim, f.applicability);
    }
  }
  return s;
}
function supportsContextFact(s: PacketSource, memberId: string, ctx: PacketContext) {
  const p = s.provenance;
  return (
    s.kind === 'file' &&
    p.kind === 'file' &&
    p.revision === 'context' &&
    ctx.dependencies.some((d) => d.id === memberId && d.facts.some((fact) => fact.path === p.path))
  );
}
function linkReleaseMetadata(
  f: Extract<Finding, { kind: 'releaseMetadata' }>,
  c: PacketChange,
  linked: PacketSource[],
) {
  if (f.publishedAt !== undefined)
    requireValue(
      linked.some((s) => s.kind === 'publishTime' && supportsSide(s, c.id, 'head')),
      'findings',
      'reference',
    );
  if (f.deprecated !== undefined)
    requireValue(
      linked.some((s) => s.kind === 'deprecation' && supportsSide(s, c.id, 'head')),
      'findings',
      'reference',
    );
}
function linkFindings(
  findings: Finding[],
  changes: ChangeIndex,
  sources: SourceIndex,
  ctx: PacketContext,
) {
  distinct(
    findings.map((f) => f.id),
    'findings',
  );
  const claims = new Map<string, string>();
  for (const f of findings) {
    const c = changes.get(f.memberId);
    requireValue(c, 'findings', 'reference');
    requireValue(!('basis' in c) || f.kind === 'informational', 'findings', 'reference');
    if (f.kind === 'supplyChainChange') validateSupplyChainFinding(f, c);
    const linked = f.references.map((ref) => linkFindingReference(ref, f, c, sources, claims));
    for (const side of findingSides(f, c))
      requireValue(
        linked.some((s) => supportsSide(s, c.id, side)),
        'findings',
        'reference',
      );
    if (f.kind === 'vulnerability' || f.kind === 'malware') {
      const advisoryIds = new Set(
        linked.map((s) =>
          s.provenance.kind === 'upstream' ? (s.provenance.advisoryId ?? s.provenance.url) : '',
        ),
      );
      requireValue(advisoryIds.size === 1, 'findings', 'reference');
    }
    if (f.kind === 'incompatibleMigration')
      requireValue(
        linked.some((s) => supportsContextFact(s, c.id, ctx)) &&
          linked.some((s) => category(s) === 'upstream' && supportsSide(s, c.id, 'head')),
        'findings',
        'reference',
      );
    if (f.kind === 'releaseMetadata') linkReleaseMetadata(f, c, linked);
  }
}
function relationship(value: unknown): RelationshipProof {
  const r = object(
    value,
    ['fromId', 'toId', 'ecosystem', 'side', 'sourceId', 'path'],
    [],
    'relationships',
  );
  const ecosystem = choice(r.ecosystem, ['npm', 'uv'], 'relationships');
  const base = {
    fromId: id(r.fromId, 'relationships'),
    toId: id(r.toId, 'relationships'),
    side: choice(r.side, ['base', 'head'], 'relationships'),
    sourceId: id(r.sourceId, 'relationships'),
  };
  requireValue(base.fromId !== base.toId, 'relationships', 'reference');
  const steps = array(r.path, packetLimits().pathInstances, 'relationships');
  requireValue(steps.length >= 2, 'relationships');
  return ecosystem === 'npm'
    ? { ...base, ecosystem, path: steps.map((v) => npmSide(v, 'relationships')) }
    : { ...base, ecosystem, path: steps.map((v) => uvSide(v, 'relationships')) };
}
function linkRelationships(
  proofs: RelationshipProof[],
  changes: ChangeIndex,
  sources: SourceIndex,
) {
  distinct(
    proofs.map((p) => JSON.stringify(p)),
    'relationships',
  );
  // Source IDs are dropped so a proof may cite a different record of the same lock file.
  const identity = (step: DependencySide) => JSON.stringify({ ...step, sourceId: undefined });
  const instances = new Map<string, string>();
  for (const c of changes.values())
    for (const [side, step] of [
      ['base', c.from],
      ['head', c.to],
    ] as const)
      if (step) instances.set(JSON.stringify([side, instanceKey(c, step)]), identity(step));
  for (const p of proofs) {
    const from = changes.get(p.fromId),
      to = changes.get(p.toId);
    requireValue(
      from &&
        to &&
        !('basis' in from) &&
        !('basis' in to) &&
        from.ecosystem === p.ecosystem &&
        to.ecosystem === p.ecosystem,
      'relationships',
      'reference',
    );
    const start = p.side === 'base' ? from.from : from.to,
      end = p.side === 'base' ? to.from : to.to;
    requireValue(
      start && end && isDeepStrictEqual(p.path[0], start) && isDeepStrictEqual(p.path.at(-1), end),
      'relationships',
      'reference',
    );
    const source = sources.get(p.sourceId);
    requireValue(
      source?.kind === 'file' &&
        source.status === 'available' &&
        source.ecosystems.includes(p.ecosystem) &&
        source.provenance.kind === 'file' &&
        source.provenance.revision === p.side,
      'relationships',
      'reference',
    );
    const root = p.path[0].root,
      prefix = root === '.' ? '' : root + '/';
    requireValue(
      source.provenance.path === prefix + (p.ecosystem === 'npm' ? 'package-lock.json' : 'uv.lock'),
      'relationships',
      'reference',
    );
    const keys = p.path.map((step) => {
      requireValue(
        step.root === root && step.sourceId === p.sourceId,
        'relationships',
        'reference',
      );
      const key = JSON.stringify([p.side, instanceKey(from, step)]),
        known = instances.get(key);
      requireValue(known === undefined || known === identity(step), 'relationships', 'reference');
      instances.set(key, identity(step));
      return key;
    });
    distinct(keys, 'relationships');
  }
}
const PROVING_REASONS: Record<string, readonly EvidenceReason[]> = {
  unknown: ['unknown'],
  unsupported: ['unsupported'],
  truncated: ['truncated', 'budget'],
  failed: ['permission', 'rate_limit', 'timeout', 'missing', 'malformed', 'conflict'],
};
function reachabilityVerdict(value: unknown): ReachabilityVerdict {
  const r = object(
    value,
    ['ecosystem', 'side', 'sourceId', 'anchorId', 'memberId', 'outcome', 'reasons'],
    [],
    'reachability',
  );
  const outcome = choice(r.outcome, REACHABILITY_OUTCOMES, 'reachability');
  const verdict = {
    ecosystem: choice(r.ecosystem, ['npm', 'uv'], 'reachability'),
    side: choice(r.side, ['base', 'head'], 'reachability'),
    sourceId: id(r.sourceId, 'reachability'),
    anchorId: id(r.anchorId, 'reachability'),
    memberId: r.memberId === null ? null : id(r.memberId, 'reachability'),
    outcome,
    reasons: reasons(r.reasons, 'reachability'),
  };
  if (outcome === 'unreachable')
    requireValue(verdict.memberId !== null && verdict.reasons.length === 0, 'reachability');
  else
    requireValue(
      PROVING_REASONS[outcome].some((reason) => verdict.reasons.includes(reason)),
      'reachability',
    );
  return verdict;
}
type LockChange = Exclude<
  Extract<PacketChange, { ecosystem: 'npm' | 'uv' }>,
  { basis: 'declaration' }
>;
/** A resolved npm/uv change of the verdict's ecosystem, or undefined; declarations never qualify. */
function lockChange(c: PacketChange | undefined, ecosystem: 'npm' | 'uv'): LockChange | undefined {
  return c && !('basis' in c) && c.ecosystem !== 'actions' && c.ecosystem === ecosystem
    ? c
    : undefined;
}
type LockStep = NonNullable<LockChange['from']>;
type VerdictEnds = Readonly<{
  anchor: LockChange;
  member: LockChange | null;
  anchorStep: LockStep;
  memberStep: LockStep | null;
}>;
/** Resolves a verdict's anchor and member to same-root lock changes on the verdict's side. */
function verdictEnds(
  v: ReachabilityVerdict,
  changes: ChangeIndex,
  scoped: ReadonlySet<string>,
): VerdictEnds {
  const anchor = lockChange(changes.get(v.anchorId), v.ecosystem),
    member = v.memberId === null ? null : lockChange(changes.get(v.memberId), v.ecosystem);
  requireValue(
    anchor && anchor.role === 'direct' && member !== undefined,
    'reachability',
    'reference',
  );
  requireValue(
    member === null || (member.role === 'transitive' && member.id !== anchor.id),
    'reachability',
    'reference',
  );
  requireValue(
    member === null || !scoped.has(JSON.stringify([v.side, v.anchorId])),
    'reachability',
    'duplicate',
  );
  const anchorStep = v.side === 'base' ? anchor.from : anchor.to,
    memberStep = member ? (v.side === 'base' ? member.from : member.to) : null;
  requireValue(
    anchorStep && (member === null || memberStep?.root === anchorStep.root),
    'reachability',
    'reference',
  );
  return { anchor, member, anchorStep, memberStep };
}
/** The verdict must cite an available lockfile of its side and root that covers both ends. */
function requireVerdictSource(v: ReachabilityVerdict, ends: VerdictEnds, sources: SourceIndex) {
  const { anchor, member, anchorStep } = ends,
    prefix = anchorStep.root === '.' ? '' : anchorStep.root + '/';
  const source = sources.get(v.sourceId);
  requireValue(
    source?.kind === 'file' &&
      source.status === 'available' &&
      source.ecosystems.includes(v.ecosystem) &&
      source.provenance.kind === 'file' &&
      source.provenance.revision === v.side &&
      source.provenance.path ===
        prefix + (v.ecosystem === 'npm' ? 'package-lock.json' : 'uv.lock') &&
      source.memberIds.includes(anchor.id) &&
      (member === null || source.memberIds.includes(member.id)),
    'reachability',
    'reference',
  );
}
/** An unreachable verdict contradicts any proof path that reaches the member through the anchor. */
function requireNoContraryProof(
  v: ReachabilityVerdict,
  { anchor, member, anchorStep, memberStep }: VerdictEnds,
  proofs: RelationshipProof[],
) {
  if (!member || !memberStep) return;
  const anchorKey = instanceKey(anchor, anchorStep),
    memberKey = instanceKey(member, memberStep);
  for (const p of proofs) {
    if (p.ecosystem !== v.ecosystem || p.side !== v.side || p.path[0].root !== anchorStep.root)
      continue;
    const keys = p.path.map((step) => instanceKey(anchor, step));
    const at = keys.indexOf(anchorKey),
      to = keys.indexOf(memberKey);
    requireValue(at === -1 || to === -1 || at > to, 'reachability', 'reference');
  }
}
function linkReachability(
  verdicts: ReachabilityVerdict[],
  proofs: RelationshipProof[],
  changes: ChangeIndex,
  sources: SourceIndex,
) {
  distinct(
    verdicts.map((v) => JSON.stringify([v.side, v.anchorId, v.memberId])),
    'reachability',
  );
  const scoped = new Set(
    verdicts.filter((v) => v.memberId === null).map((v) => JSON.stringify([v.side, v.anchorId])),
  );
  for (const v of verdicts) {
    const ends = verdictEnds(v, changes, scoped);
    requireVerdictSource(v, ends, sources);
    if (v.outcome === 'unreachable') requireNoContraryProof(v, ends, proofs);
  }
}
function coverage(
  value: unknown,
  sources: SourceIndex,
  changes: ChangeIndex,
): Record<Ecosystem, InventoryCoverage> {
  const c = object(value, ECOSYSTEMS, [], 'coverage');
  const entries = ECOSYSTEMS.map((ecosystem) => {
    const r = object(c[ecosystem], ['status', 'reasons', 'sourceIds'], [], 'coverage');
    const status = choice(
      r.status,
      ['complete', 'partial', 'unavailable', 'not_applicable'],
      'coverage',
    );
    const limits = reasons(r.reasons, 'coverage'),
      sourceIds = ids(r.sourceIds, 'coverage');
    const linked = sourceIds.map((sourceId) => {
      const s = sources.get(sourceId);
      requireValue(s && s.ecosystems.includes(ecosystem), 'coverage', 'reference');
      return s;
    });
    if (status === 'complete' || status === 'not_applicable') {
      const inventory = [...sources.values()].filter(
        (s) =>
          s.ecosystems.includes(ecosystem) &&
          (s.kind === 'file-list' ||
            (s.kind === 'file' &&
              !(s.provenance.kind === 'file' && s.provenance.revision === 'context'))),
      );
      requireValue(
        inventory.every((s) => s.status === 'available'),
        'coverage',
        'coverage',
      );

      requireValue(
        limits.length === 0 &&
          linked.some((s) => s.kind === 'file-list') &&
          linked.every((s) => s.status === 'available'),
        'coverage',
        'coverage',
      );
      if (status === 'not_applicable')
        requireValue(
          linked.some(
            (s) =>
              s.provenance.kind === 'inventory' &&
              s.provenance.absentEcosystems.includes(ecosystem),
          ),
          'coverage',
          'coverage',
        );
      requireValue(
        linked.every(
          (s) =>
            s.kind === 'file-list' ||
            (s.kind === 'file' &&
              s.provenance.kind === 'file' &&
              s.provenance.revision !== 'context'),
        ),
        'coverage',
        'coverage',
      );
      if (status === 'not_applicable')
        requireValue(
          ![...changes.values()].some((c) => c.ecosystem === ecosystem),
          'coverage',
          'coverage',
        );
    } else requireValue(limits.length > 0, 'coverage', 'coverage');
    return [ecosystem, { status, reasons: limits, sourceIds }] as const;
  });
  return Object.fromEntries(entries) as Record<Ecosystem, InventoryCoverage>;
}
function freeze<T>(value: T): DeepReadonly<T> {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value as DeepReadonly<T>;
}

const WHOLE_SECOND_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/u;

/** Null, or a real UTC instant written to the whole second; T4 does not check how far ahead it is. */
function retryTime(value: unknown): string | null {
  if (value === null) return null;
  requireValue(typeof value === 'string' && WHOLE_SECOND_UTC.test(value), 'retryAfter');
  const parsed = new Date(value);
  requireValue(
    !Number.isNaN(parsed.getTime()) && parsed.toISOString() === value.replace('Z', '.000Z'),
    'retryAfter',
  );
  return value;
}

/** Pure validation; expected snapshots come from trusted T1/C2 orchestration, never the packet. */
export function validateReviewPacket(candidate: unknown, trusted: unknown): PacketResult {
  try {
    const e = expected(trusted);
    const r = object(
      candidate,
      [
        'version',
        'binding',
        'baseSha',
        'contextRevision',
        'coverage',
        'changes',
        'sources',
        'findings',
        'relationships',
        'reachability',
        'retryAfter',
        'context',
      ],
      [],
      'packet',
    );
    requireValue(r.version === 1, 'packet');
    const b = binding(r.binding),
      baseSha = sha(r.baseSha, 'baseSha'),
      ctxRevision = revision(r.contextRevision);
    requireValue(isDeepStrictEqual(b, e.binding), 'binding', 'identity');
    requireValue(e.baseSha === e.binding.baseSha, 'expected', 'identity');
    requireValue(baseSha === e.baseSha, 'baseSha', 'identity');
    requireValue(isDeepStrictEqual(ctxRevision, e.contextRevision), 'contextRevision', 'identity');
    const ctx = context(r.context);
    requireValue(isDeepStrictEqual(ctx, e.context), 'context', 'identity');
    const changes = array(r.changes, packetLimits().changes, 'changes').map(change);
    const findings = array(r.findings, packetLimits().findings, 'findings').map(finding);
    const relationships = array(r.relationships, packetLimits().relationships, 'relationships').map(
      relationship,
    );
    const reachability = array(r.reachability, packetLimits().reachability, 'reachability').map(
      reachabilityVerdict,
    );
    const sources = array(r.sources, packetLimits().sources, 'sources').map((v) => source(v, e));
    distinct(
      sources.map((s) => s.id),
      'sources',
    );
    const sourceById = new Map(sources.map((s) => [s.id, s]));
    const changeById = linkChanges(changes, sourceById);
    linkContext(ctx, changeById);
    linkFindings(findings, changeById, sourceById, ctx);
    linkRelationships(relationships, changeById, sourceById);
    linkReachability(reachability, relationships, changeById, sourceById);
    const packet: ReviewPacket = {
      version: 1,
      binding: b,
      baseSha,
      contextRevision: ctxRevision,
      coverage: coverage(r.coverage, sourceById, changeById),
      changes,
      sources,
      findings,
      relationships,
      reachability,
      retryAfter: retryTime(r.retryAfter),
      context: ctx,
    };
    requireValue(
      Buffer.byteLength(JSON.stringify(packet)) <= packetLimits().bytes,
      'packet',
      'budget',
    );
    return { ok: true, packet: freeze(packet) };
  } catch (error) {
    return {
      ok: false,
      error:
        error instanceof PacketError
          ? { category: error.category, field: error.field }
          : { category: 'input', field: 'packet' },
    };
  }
}
