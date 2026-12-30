import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, test, vi } from 'vite-plus/test';
import {
  EVIDENCE_REASONS,
  packetLimits,
  UPSTREAM_DISPOSITIONS,
  validateReviewPacket,
  type DeepReadonly,
  type ChangeEvidence,
} from './schema.js';
import { atSettings } from '../tests/support/settings.js';
import {
  FLOOR_EVIDENCE_REASONS,
  FLOOR_SHAPES,
  SMALLEST_SOURCE,
  SMALLEST_VERDICT,
  floorBytes,
  floorPacket,
  floorShapeBytes,
  limit,
} from './limits.js';

/** The allowance for tests that build or validate a packet near its caps. */
const FILLED = { timeout: limit('tests.largeInventoryRenderTimeoutMs') };
/** The floor packets at the change maximum are about 4.3 times those at the default (L11 exit D1(b)). */
const FLOOR_AT_MAXIMUM = { timeout: 120_000 };

const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const TRUSTED = 'c'.repeat(40);
const repository = { id: 101, owner: 'example', name: 'consumer' };
const ecosystems = ['npm', 'actions', 'uv'] as const;
function sparseArray(length: number) {
  const value: unknown[] = [];
  value.length = length;
  return value;
}

function fixture() {
  const binding = {
    repository: { ...repository },
    workflow: { id: 301, path: '.github/workflows/ci.yml' },
    runId: 401,
    runAttempt: 1,
    pullNumber: 42,
    headRepository: { ...repository },
    headSha: HEAD,
    baseRef: 'main',
    baseSha: BASE,
    mergeBaseSha: BASE,
    actorId: 201,
    conclusion: 'success',
    identity: [101, 301, 401, 1, 42, HEAD],
  };
  const contextRevision = { repository: { ...repository }, sha: TRUSTED };
  const context = { ok: true, status: 'disabled', dependencies: [], reasons: [] };
  const packet = {
    version: 1,
    binding,
    baseSha: BASE,
    contextRevision,
    context,
    coverage: Object.fromEntries(
      ecosystems.map((ecosystem) => [
        ecosystem,
        { status: 'not_applicable', reasons: [] as string[], sourceIds: ['inventory'] },
      ]),
    ),
    changes: [],
    findings: [],
    relationships: [],
    reachability: [],
    retryAfter: null as string | null,
    sources: [
      {
        id: 'inventory',
        kind: 'file-list',
        ecosystems: [...ecosystems],
        memberIds: [] as string[],
        status: 'available',
        reasons: [],
        provenance: {
          kind: 'inventory',
          repository: { ...repository },
          baseSha: BASE,
          headSha: HEAD,
          absentEcosystems: [...ecosystems],
        },
      },
    ],
  };
  const expected = structuredClone({ binding, baseSha: BASE, contextRevision, context });
  return { packet, expected };
}

const serializedBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
function accepted(input: { packet: unknown; expected: unknown } = fixture()) {
  const result = validateReviewPacket(input.packet, input.expected);
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error('expected valid packet');
  // Packet assembly measures its candidate to name `packet.bytes`; that equals T4's measure only
  // while T4 neither trims, coerces, nor repairs a value (#469).
  expect(serializedBytes(result.packet)).toBe(serializedBytes(input.packet));
  return result.packet;
}

test("a validated packet serializes to its candidate's byte size", () => {
  const timed = fixture();
  timed.packet.retryAfter = '2026-11-21T00:01:00Z';
  for (const input of [
    fixture(),
    timed,
    npmFixture(3),
    declarationFixture(),
    ecosystemFixture('actions'),
    ecosystemFixture('uv'),
    findingFixture(),
    relationshipFixture(),
    reachabilityFixture(),
  ])
    accepted(input);
});

test('accepts a self-describing immutable zero-change packet', () => {
  const f = fixture();
  const result = accepted(f);
  expect(result).toEqual(f.packet);
  expect(result).not.toBe(f.packet);
  expect(Object.isFrozen(result)).toBe(true);
  expect(Object.isFrozen(result.binding.repository)).toBe(true);
  f.packet.sources[0].provenance.absentEcosystems.pop();
  expect(result.sources[0].provenance).toMatchObject({ absentEcosystems: ecosystems });
});

test.each(['runAttempt', 'actorId', 'pullNumber', 'runId'] as const)(
  'rejects mismatched binding %s even with an unchanged tuple',
  (field) => {
    const f = fixture();
    f.packet.binding[field] += 1;
    expect(validateReviewPacket(f.packet, f.expected)).toEqual({
      ok: false,
      error: { category: 'identity', field: 'binding' },
    });
  },
);

test('rejects a base or trusted-context mismatch', () => {
  for (const field of ['baseSha', 'contextRevision'] as const) {
    const f = fixture();
    if (field === 'baseSha') f.packet.baseSha = HEAD;
    else f.packet.contextRevision.sha = HEAD;
    expect(validateReviewPacket(f.packet, f.expected)).toMatchObject({ ok: false });
  }
});

test('requires all three evidence-backed coverage slots', () => {
  const f = fixture();
  delete f.packet.coverage.actions;
  expect(validateReviewPacket(f.packet, f.expected)).toMatchObject({ ok: false });
  const g = fixture();
  g.packet.sources[0].provenance.absentEcosystems = ['npm', 'uv'];
  expect(validateReviewPacket(g.packet, g.expected)).toMatchObject({
    ok: false,
    error: { category: 'coverage', field: 'coverage' },
  });
});

test('retains an unavailable zero-member ecosystem without inventing changes', () => {
  const f = fixture();
  f.packet.coverage.actions = { status: 'unavailable', reasons: ['permission'], sourceIds: [] };
  expect(accepted(f).coverage.actions.status).toBe('unavailable');
});

test('rejects a getter without invoking it', () => {
  const f = fixture();
  const getter = vi.fn(() => 1);
  Object.defineProperty(f.packet, 'version', { get: getter, enumerable: true });
  expect(validateReviewPacket(f.packet, f.expected)).toMatchObject({ ok: false });
  expect(getter).not.toHaveBeenCalled();
});

test('rejects unknown fields, hooks, and malformed trusted expectations', () => {
  const f = fixture();
  const hook = vi.fn();
  expect(validateReviewPacket({ ...f.packet, toJSON: hook }, f.expected)).toMatchObject({
    ok: false,
  });
  expect(validateReviewPacket(f.packet, {})).toMatchObject({ ok: false });
  expect(hook).not.toHaveBeenCalled();
});

function npmFixture(count = 1) {
  const f = fixture();
  f.packet.sources[0].provenance.absentEcosystems = ['actions', 'uv'];
  f.packet.coverage.npm.status = 'complete';
  const changes = Array.from({ length: count }, (_, index) => {
    const name = `example-${index}`;
    const memberId = `npm:${index}`;
    const side = (version: string, sourceId: string) => ({
      root: '.',
      name,
      lockPath: `node_modules/${name}`,
      version,
      source: { kind: 'registry', identity: 'https://registry.npmjs.org' },
      sourceId,
    });
    return {
      id: memberId,
      ecosystem: 'npm',
      kind: 'update',
      from: side('1.0.0', index < 32 ? 'base-lock' : `base-lock:${Math.floor(index / 32)}`),
      to: side('2.0.0', index < 32 ? 'head-lock' : `head-lock:${Math.floor(index / 32)}`),
      role: 'direct',
      evidence: Object.fromEntries(
        ['upstream', 'vulnerability', 'malware', 'installScript'].map((category) => [
          category,
          { status: 'unavailable', reasons: ['missing'], sourceIds: [] as string[] },
        ]),
      ),
    };
  });
  const fileSource = (side: 'base' | 'head', start: number) => ({
    id: start === 0 ? `${side}-lock` : `${side}-lock:${start / 32}`,
    kind: 'file',
    ecosystems: ['npm'],
    memberIds: changes.slice(start, start + 32).map((c) => c.id),
    status: 'available',
    reasons: [],
    provenance: {
      kind: 'file',
      revision: side,
      repository: { ...repository },
      sha: side === 'base' ? BASE : HEAD,
      path: 'package-lock.json',
    },
  });
  const sources = [
    ...f.packet.sources,
    ...Array.from({ length: Math.ceil(count / 32) }, (_, i) => [
      fileSource('base', i * 32),
      fileSource('head', i * 32),
    ]).flat(),
  ];
  const packet = { ...f.packet, changes, sources };
  return { ...f, packet, changes, sources };
}

test('preserves npm inventory and explicit required gaps', () => {
  const f = npmFixture();
  const result = accepted(f);
  expect(result.changes).toEqual(f.changes);
  expect(result.changes[0].evidence.malware.status).toBe('unavailable');
});

function declarationFixture() {
  const f = npmFixture();
  const side = (specifier: string, sourceId: string) => ({
    root: '.',
    name: 'package-0',
    specifiers: { dependencies: specifier },
    sourceId,
  });
  const declaration = {
    id: 'declaration:0',
    ecosystem: 'npm',
    basis: 'declaration',
    kind: 'update',
    role: 'direct',
    evidence: {},
    from: side('^1.0.0', 'base-lock'),
    to: side('^1.2.0', 'head-lock'),
  };
  const packet = {
    ...f.packet,
    changes: [declaration],
    sources: f.sources.map((s) =>
      s.kind === 'file'
        ? {
            ...s,
            memberIds: [declaration.id],
            provenance: { ...s.provenance, path: 'package.json' },
          }
        : s,
    ),
  };
  return { ...f, packet, declaration };
}

test('preserves declaration-only inventory without exact versions or research gaps', () => {
  const f = declarationFixture();
  const packet = accepted(f);
  expect(packet.changes[0]).toEqual(f.declaration);
  expect(packet.coverage.npm.status).toBe('complete');
});

test.each([
  '',
  'npm:other@^2',
  'file:packages/local',
  'git+ssh://git@github.com/org/a.git',
  'git+ssh://git@github.com:org/a.git#v1',
])('retains exact declaration specifier %j', (value) => {
  const f = declarationFixture();
  f.declaration.to.specifiers.dependencies = value;
  expect(accepted(f).changes[0].to).toMatchObject({ specifiers: { dependencies: value } });
});

test.each([
  (c: ReturnType<typeof declarationFixture>['declaration']) => {
    c.evidence = { upstream: {} };
  },
  (c: ReturnType<typeof declarationFixture>['declaration']) => {
    Object.assign(c.to, { specifiers: {} });
  },
  (c: ReturnType<typeof declarationFixture>['declaration']) => {
    c.to.name = 'other';
  },
  (c: ReturnType<typeof declarationFixture>['declaration']) => {
    c.to.specifiers.dependencies = 'https://user:pass@example.test/a';
  },
  (c: ReturnType<typeof declarationFixture>['declaration']) => {
    c.to.specifiers.dependencies = 'git+https://synthetic-token@example.test/a.git';
  },
  (c: ReturnType<typeof declarationFixture>['declaration']) => {
    c.to.specifiers.dependencies = 'git+ssh://git@x:synthetic@example.test/a.git';
  },
])('rejects invalid declaration facts', (edit) => {
  const f = declarationFixture();
  edit(f.declaration);
  expect(validateReviewPacket(f.packet, f.expected).ok).toBe(false);
});

test('rejects manifest-backed resolved npm sides', () => {
  const f = npmFixture();
  const candidate = structuredClone(f.packet);
  Object.assign(candidate.changes[0].from, { lockPath: null });
  expect(validateReviewPacket(candidate, f.expected).ok).toBe(false);
});

test('rejects wrong-side, duplicate and unchanged declaration instances', () => {
  const f = declarationFixture();
  f.declaration.to.sourceId = 'base-lock';
  expect(validateReviewPacket(f.packet, f.expected).ok).toBe(false);
  const g = declarationFixture();
  g.declaration.to.specifiers.dependencies = '^1.0.0';
  expect(validateReviewPacket(g.packet, g.expected).ok).toBe(false);
  const h = declarationFixture();
  h.packet.changes.push({ ...h.declaration, id: 'duplicate' });
  expect(validateReviewPacket(h.packet, h.expected).ok).toBe(false);
});

test('retains twenty unpaired additions without fabricating updates', () => {
  const f = npmFixture(20);
  const changes = f.changes.map((c) => ({ ...c, kind: 'addition', from: null }));
  const result = accepted({ ...f, packet: { ...f.packet, changes } });
  expect(result.changes).toHaveLength(20);
  expect(result.changes.every((c) => c.kind === 'addition' && c.from === null)).toBe(true);
});

test('rejects duplicate npm instances even with different change IDs', () => {
  const f = npmFixture();
  const duplicate = { ...f.changes[0], id: 'different-id' };
  expect(
    validateReviewPacket({ ...f.packet, changes: [...f.changes, duplicate] }, f.expected),
  ).toMatchObject({ ok: false, error: { category: 'duplicate', field: 'changes' } });
});

test('accepts identical npm names in different roots and lock locations', () => {
  const f = npmFixture(2);
  f.changes[1].from.name = f.changes[0].from.name;
  f.changes[1].to.name = f.changes[0].to.name;
  expect(accepted(f).changes).toHaveLength(2);
});

test('rejects a wrong-side inventory source', () => {
  const f = npmFixture();
  f.changes[0].to.sourceId = 'base-lock';
  expect(validateReviewPacket(f.packet, f.expected)).toMatchObject({
    ok: false,
    error: { category: 'reference', field: 'changes' },
  });
});

test('rejects omitted evidence categories and inconsistent change sides', () => {
  const f = npmFixture();
  delete f.changes[0].evidence.malware;
  expect(validateReviewPacket(f.packet, f.expected)).toMatchObject({ ok: false });
  const g = npmFixture();
  g.changes[0].kind = 'addition';
  expect(validateReviewPacket(g.packet, g.expected)).toMatchObject({ ok: false });
});

function upstreamSource(memberId = 'npm:0') {
  return {
    id: 'upstream',
    kind: 'release',
    ecosystems: ['npm'],
    memberIds: [memberId],
    status: 'available',
    reasons: [],
    provenance: {
      kind: 'upstream',
      url: 'https://example.com/releases/2.0.0',
      title: 'Version two',
      excerpt: 'Changes.',
      excerptTruncated: false,
      subjects: [{ memberId, side: 'head', value: '2.0.0' }],
      range: { from: null, to: '2.0.0' },
    },
  };
}

describe('the upstream disposition', () => {
  type Entry = { status: string; reasons: string[]; sourceIds: string[]; disposition?: unknown };
  const entries = (f: { packet: { changes: unknown[] } }) =>
    (f.packet.changes[0] as { evidence: Record<string, Entry> }).evidence;
  const valid = (f: { packet: unknown; expected: unknown }) =>
    validateReviewPacket(f.packet, f.expected).ok;
  const available = (disposition?: string) => {
    const f = npmFixture();
    const source = upstreamSource();
    Object.assign(entries(f).upstream, {
      status: 'available',
      reasons: [],
      sourceIds: [source.id],
      ...(disposition ? { disposition } : {}),
    });
    return { ...f, packet: { ...f.packet, sources: [...f.sources, source] } };
  };

  test.each(['npm', 'uv'] as const)('%s keeps each one that fits the status', (ecosystem) => {
    for (const status of ['partial', 'unavailable'])
      for (const disposition of UPSTREAM_DISPOSITIONS) {
        if (disposition === 'unneeded') continue;
        const f = ecosystem === 'npm' ? npmFixture() : ecosystemFixture('uv');
        Object.assign(entries(f).upstream, { status, disposition });
        expect(valid(f), `${status} ${disposition}`).toBe(disposition !== 'reviewed');
        if (disposition !== 'reviewed')
          expect(accepted(f).changes[0].evidence.upstream.disposition).toBe(disposition);
      }
  });

  test('only a removal carries unneeded', () => {
    for (const kind of ['update', 'addition', 'removal']) {
      const f = npmFixture();
      const change = f.packet.changes[0] as unknown as Record<string, unknown>;
      Object.assign(change, { kind });
      if (kind === 'addition') change.from = null;
      if (kind === 'removal') change.to = null;
      expect(valid(f), kind).toBe(true);
      entries(f).upstream.disposition = 'unneeded';
      expect(valid(f), kind).toBe(kind === 'removal');
    }
  });

  test('available evidence is reviewed or carries none', () => {
    expect(valid(available())).toBe(true);
    for (const disposition of UPSTREAM_DISPOSITIONS)
      expect(valid(available(disposition)), disposition).toBe(disposition === 'reviewed');
  });

  test('it is refused anywhere else, and as any other value', () => {
    const actions = ecosystemFixture('actions');
    entries(actions).upstream.disposition = 'none';
    expect(valid(actions)).toBe(false);
    for (const category of ['vulnerability', 'malware', 'installScript']) {
      const f = npmFixture();
      entries(f)[category].disposition = 'none';
      expect(valid(f), category).toBe(false);
    }
    const declared = declarationFixture();
    Object.assign(declared.declaration.evidence, {
      upstream: { status: 'unavailable', reasons: ['missing'], sourceIds: [], disposition: 'none' },
    });
    expect(valid(declared)).toBe(false);
    for (const value of ['', 'None', 'available', null, undefined, 1]) {
      const f = npmFixture();
      entries(f).upstream.disposition = value;
      expect(valid(f), String(value)).toBe(false);
    }
  });
});

test('validates source IDs, upstream range and exact member-version scope', () => {
  const f = npmFixture();
  const source = upstreamSource();
  f.changes[0].evidence.upstream = { status: 'available', reasons: [], sourceIds: ['upstream'] };
  const packet = { ...f.packet, sources: [...f.sources, source] };
  expect(accepted({ ...f, packet }).sources).toHaveLength(4);
  source.provenance.subjects[0].value = '3.0.0';
  expect(validateReviewPacket(packet, f.expected)).toMatchObject({ ok: false });
});

test.each([
  'http://example.com/release',
  'https://user:password@example.com/release',
  'file:///private/release',
  'https://example.com/?token=synthetic',
])('rejects unsafe source URL %s', (url) => {
  const f = npmFixture();
  const source = upstreamSource();
  source.provenance.url = url;
  expect(
    validateReviewPacket({ ...f.packet, sources: [...f.sources, source] }, f.expected),
  ).toMatchObject({ ok: false });
});

function ecosystemFixture(ecosystem: 'actions' | 'uv') {
  const f = fixture();
  f.packet.sources[0].provenance.absentEcosystems = ecosystems.filter((e) => e !== ecosystem);
  f.packet.coverage[ecosystem].status = 'complete';
  const actionSide = (ref: string, sourceId: string) => ({
    workflow: '.github/workflows/ci.yml',
    jobId: 'test',
    stepIndex: 0,
    action: 'example/setup/nested',
    ref,
    refKind: 'tag',
    sourceId,
  });
  const uvSide = (version: string, sourceId: string) => ({
    root: '.',
    name: 'example-package',
    version,
    source: { kind: 'registry', identity: 'https://pypi.org/simple' },
    marker: "python_version >= '3.12'",
    extras: ['test'],
    groups: [],
    sourceId,
  });
  const from =
    ecosystem === 'actions' ? actionSide('v1', 'base-lock') : uvSide('1.0.0', 'base-lock');
  const to = ecosystem === 'actions' ? actionSide('v2', 'head-lock') : uvSide('2.0.0', 'head-lock');
  const c = {
    id: `${ecosystem}:0`,
    ecosystem,
    kind: 'update',
    from,
    to,
    role: 'direct',
    evidence: Object.fromEntries(
      ['upstream', 'vulnerability', 'malware'].map((k) => [
        k,
        { status: 'unavailable', reasons: ['missing'], sourceIds: [] as string[] },
      ]),
    ),
  };
  const sources = ['base', 'head'].map((side) => ({
    id: `${side}-lock`,
    kind: 'file',
    ecosystems: [ecosystem],
    memberIds: [c.id],
    status: 'available',
    reasons: [],
    provenance: {
      kind: 'file',
      revision: side,
      repository: { ...repository },
      sha: side === 'base' ? BASE : HEAD,
      path: ecosystem === 'actions' ? '.github/workflows/ci.yml' : 'uv.lock',
    },
  }));
  return {
    packet: { ...f.packet, changes: [c], sources: [...f.packet.sources, ...sources] },
    expected: f.expected,
    c,
  };
}

test.each(['actions', 'uv'] as const)('preserves distinct %s identities', (ecosystem) => {
  const f = ecosystemFixture(ecosystem);
  expect(accepted(f).changes[0]).toEqual(f.c);
});

test('preserves repeated Actions occurrences without collapsing refs', () => {
  const f = ecosystemFixture('actions');
  const c = {
    ...f.c,
    id: 'actions:1',
    from: { ...f.c.from, stepIndex: 1 },
    to: { ...f.c.to, stepIndex: 1 },
  };
  for (const source of f.packet.sources) source.memberIds.push(c.id);
  f.packet.sources[0].memberIds = [];
  expect(accepted({ ...f, packet: { ...f.packet, changes: [f.c, c] } }).changes).toHaveLength(2);
});

test('accepts job-level reusable workflows and rejects short SHA refs', () => {
  const f = ecosystemFixture('actions');
  const from = { ...f.c.from, stepIndex: null, ref: 'a'.repeat(40), refKind: 'sha' };
  const to = { ...f.c.to, stepIndex: null, ref: 'b'.repeat(40), refKind: 'sha' };
  expect(
    accepted({ ...f, packet: { ...f.packet, changes: [{ ...f.c, from, to }] } }).changes,
  ).toHaveLength(1);
  to.ref = 'short';
  expect(
    validateReviewPacket({ ...f.packet, changes: [{ ...f.c, from, to }] }, f.expected),
  ).toMatchObject({ ok: false });
});

test('preserves uv variants and rejects repeated extras', () => {
  const f = ecosystemFixture('uv');
  const c = {
    ...f.c,
    id: 'uv:1',
    from: { ...f.c.from, marker: "python_version < '3.12'" },
    to: { ...f.c.to, marker: "python_version < '3.12'" },
  };
  for (const source of f.packet.sources) source.memberIds.push(c.id);
  f.packet.sources[0].memberIds = [];
  expect(accepted({ ...f, packet: { ...f.packet, changes: [f.c, c] } }).changes).toHaveLength(2);
  const bad = { ...f.c, to: { ...f.c.to, extras: ['test', 'test'] } };
  expect(validateReviewPacket({ ...f.packet, changes: [bad, c] }, f.expected)).toMatchObject({
    ok: false,
  });
});

test('retains a mixed packet gap even with no retained Actions changes', () => {
  const f = npmFixture();
  f.packet.coverage.actions = { status: 'partial', reasons: ['truncated'], sourceIds: [] };
  expect(accepted(f).coverage.actions).toEqual(f.packet.coverage.actions);
});

function findingFixture() {
  const f = npmFixture();
  const source = {
    ...upstreamSource(),
    id: 'advisory',
    kind: 'advisory',
    provenance: {
      ...upstreamSource().provenance,
      advisoryId: 'GHSA-synthetic',
      affectedRange: '>=2.0.0',
    },
  };
  const finding = {
    id: 'finding',
    memberId: 'npm:0',
    references: ['advisory'],
    rationale: 'Synthetic advisory affects the proposed version.',
    remediation: ['Use a fixed release.'],
    validation: ['Check the resolved version.'],
    kind: 'vulnerability',
    severity: 'high',
    applicability: 'affects_proposed',
    affectedRange: '>=2.0.0',
  };
  f.changes[0].evidence.vulnerability = {
    status: 'available',
    reasons: [],
    sourceIds: ['advisory'],
  };
  return {
    ...f,
    finding,
    source,
    packet: { ...f.packet, sources: [...f.sources, source], findings: [finding] },
  };
}

test('retains a deterministic finding with change-ID and source-ID links', () => {
  const f = findingFixture();
  expect(accepted(f).findings).toEqual([f.finding]);
});

test.each(['https://example.com/advisory', 'head-lock', 'unknown'])(
  'rejects invalid finding reference %s',
  (reference) => {
    const f = findingFixture();
    f.finding.references = [reference];
    expect(validateReviewPacket(f.packet, f.expected)).toMatchObject({
      ok: false,
      error: { category: 'reference', field: 'findings' },
    });
  },
);

test('accepts a clean vulnerability lookup but requires advisory identity for findings', () => {
  const f = findingFixture();
  const { advisoryId, ...withoutId } = f.source.provenance;
  expect(advisoryId).toBe('GHSA-synthetic');
  const source = { ...f.source, provenance: withoutId };
  const clean = { ...f.packet, sources: [...f.sources, source], findings: [] };
  expect(accepted({ ...f, packet: clean }).changes[0].evidence.vulnerability.status).toBe(
    'available',
  );
  expect(validateReviewPacket({ ...clean, findings: [f.finding] }, f.expected)).toEqual({
    ok: false,
    error: { category: 'reference', field: 'findings' },
  });
});

test('reports an unparsable source URL against its section', () => {
  const f = npmFixture();
  const source = upstreamSource();
  source.provenance.url = 'https://exa mple.com/release';
  expect(
    validateReviewPacket({ ...f.packet, sources: [...f.sources, source] }, f.expected),
  ).toEqual({ ok: false, error: { category: 'input', field: 'sources' } });
});

test('normalizes Actions SHA refs so a case-only change is not an update', () => {
  const f = ecosystemFixture('actions');
  const from = { ...f.c.from, ref: 'A'.repeat(40), refKind: 'sha' };
  const to = { ...f.c.to, ref: 'a'.repeat(40), refKind: 'sha' };
  expect(
    validateReviewPacket({ ...f.packet, changes: [{ ...f.c, from, to }] }, f.expected),
  ).toMatchObject({ ok: false, error: { field: 'changes' } });
  const head = { ...to, ref: 'B'.repeat(40) };
  const result = accepted({ ...f, packet: { ...f.packet, changes: [{ ...f.c, from, to: head }] } });
  expect(result.changes[0].to).toMatchObject({ ref: 'b'.repeat(40) });
});

test.each(['medium', 'critical-ish', 'HIGH'])('rejects unsupported severity %s', (severity) => {
  const f = findingFixture();
  f.finding.severity = severity;
  expect(validateReviewPacket(f.packet, f.expected)).toMatchObject({ ok: false });
});

test('accepts an unscored advisory without weakening applicability', () => {
  const f = findingFixture();
  const { severity, ...unscored } = f.finding;
  expect(severity).toBe('high');
  expect(
    accepted({ ...f, packet: { ...f.packet, findings: [unscored] } }).findings[0],
  ).not.toHaveProperty('severity');
});

test('rejects conflicting advisory applicability for the same member and side', () => {
  const f = findingFixture();
  const other = { ...f.finding, id: 'other', applicability: 'unaffected' };
  expect(
    validateReviewPacket({ ...f.packet, findings: [f.finding, other] }, f.expected),
  ).toMatchObject({ ok: false });
});

test('rejects finding/member/range mismatches', () => {
  const f = findingFixture();
  f.finding.memberId = 'another-change';
  expect(validateReviewPacket(f.packet, f.expected)).toMatchObject({ ok: false });
  const g = findingFixture();
  g.finding.affectedRange = '<1.0.0';
  expect(validateReviewPacket(g.packet, g.expected)).toMatchObject({ ok: false });
});

test('requires trusted-context evidence for verified incompatibility', () => {
  const f = contextFixture();
  const upstream = upstreamSource();
  const finding = {
    id: 'migration',
    memberId: 'npm:0',
    kind: 'incompatibleMigration',
    references: ['upstream'],
    rationale: 'Verified conflict.',
    remediation: [],
    validation: [],
  };
  const sources = [...f.sources, upstream];
  expect(
    validateReviewPacket({ ...f.packet, sources, findings: [finding] }, f.expected),
  ).toMatchObject({ ok: false });
  const contextSource = {
    id: 'trusted-file',
    kind: 'file',
    ecosystems: ['npm'],
    memberIds: ['npm:0'],
    status: 'available',
    reasons: [],
    provenance: {
      kind: 'file',
      revision: 'context',
      repository: { ...repository },
      sha: TRUSTED,
      path: 'src/example.ts',
    },
  };
  finding.references.push('trusted-file');
  expect(
    accepted({
      ...f,
      packet: { ...f.packet, sources: [...sources, contextSource], findings: [finding] },
    }).findings,
  ).toHaveLength(1);
});

function relationshipFixture() {
  const f = npmFixture(2);
  const proof = {
    fromId: f.changes[0].id,
    toId: f.changes[1].id,
    ecosystem: 'npm',
    side: 'head',
    sourceId: 'head-lock',
    path: [f.changes[0].to, f.changes[1].to],
  };
  return { ...f, proof, packet: { ...f.packet, relationships: [proof] } };
}

test('retains a structural relationship proof without assigning a group', () => {
  const f = relationshipFixture();
  expect(accepted(f).relationships).toEqual([f.proof]);
});

test('retains a path through an unchanged intermediate instance', () => {
  const f = relationshipFixture();
  f.proof.path.splice(1, 0, {
    ...f.proof.path[0],
    name: 'intermediate',
    lockPath: 'node_modules/intermediate',
  });
  expect(accepted(f).relationships[0].path).toHaveLength(3);
});

test.each(['dangling', 'self', 'wrong-side', 'cycle', 'wrong-source'])(
  'rejects a %s relationship proof',
  (mode) => {
    const f = relationshipFixture();
    if (mode === 'dangling') f.proof.toId = 'missing';
    if (mode === 'self') f.proof.toId = f.proof.fromId;
    if (mode === 'wrong-side') f.proof.side = 'base';
    if (mode === 'cycle') f.proof.path.splice(1, 0, f.proof.path[0]);
    if (mode === 'wrong-source') f.proof.sourceId = 'inventory';
    expect(validateReviewPacket(f.packet, f.expected)).toMatchObject({
      ok: false,
      error: { field: 'relationships' },
    });
  },
);

test('rejects a proof step that contradicts a recorded change instance', () => {
  const f = npmFixture(3);
  const proof = {
    fromId: f.changes[0].id,
    toId: f.changes[1].id,
    ecosystem: 'npm',
    side: 'head',
    sourceId: 'head-lock',
    path: [f.changes[0].to, f.changes[2].to, f.changes[1].to],
  };
  expect(accepted({ ...f, packet: { ...f.packet, relationships: [proof] } }).relationships).toEqual(
    [proof],
  );
  proof.path[1] = { ...f.changes[2].to, version: '0.0.1' };
  expect(validateReviewPacket({ ...f.packet, relationships: [proof] }, f.expected)).toEqual({
    ok: false,
    error: { category: 'reference', field: 'relationships' },
  });
});

test('rejects duplicated proofs and cross-root or cross-ecosystem grouping', () => {
  const f = relationshipFixture();
  expect(
    validateReviewPacket({ ...f.packet, relationships: [f.proof, f.proof] }, f.expected),
  ).toMatchObject({ ok: false, error: { category: 'duplicate', field: 'relationships' } });
  const proof = { ...f.proof, ecosystem: 'actions' };
  expect(validateReviewPacket({ ...f.packet, relationships: [proof] }, f.expected)).toMatchObject({
    ok: false,
  });
});

function reachabilityFixture() {
  const f = npmFixture(3);
  f.changes[2].role = 'transitive';
  const [anchor, candidate, member] = f.changes;
  const proof = {
    fromId: anchor.id,
    toId: member.id,
    ecosystem: 'npm',
    side: 'head',
    sourceId: 'head-lock',
    path: [anchor.to, member.to],
  };
  const verdict = {
    ecosystem: 'npm',
    side: 'head',
    sourceId: 'head-lock',
    anchorId: candidate.id,
    memberId: member.id,
    outcome: 'unreachable',
    reasons: [] as string[],
  };
  const duplicateSource = {
    ...f.sources.find((s) => s.id === 'head-lock')!,
    id: 'head-lock-copy',
  };
  return {
    ...f,
    proof,
    verdict,
    duplicateSource,
    packet: {
      ...f.packet,
      relationships: [proof],
      reachability: [verdict],
      sources: [...f.packet.sources, duplicateSource],
    },
  };
}

test('requires the reachability field and accepts the empty array as no absence evidence', () => {
  const f = fixture();
  const { reachability: _omitted, ...withoutField } = f.packet;
  expect(validateReviewPacket(withoutField, f.expected)).toMatchObject({ ok: false });
  expect(accepted(f).reachability).toEqual([]);
});

test('retains a proven-unreachable verdict beside a positive proof, deeply frozen', () => {
  const f = reachabilityFixture();
  const result = accepted(f);
  expect(result.reachability).toEqual([f.verdict]);
  expect(Object.isFrozen(result.reachability)).toBe(true);
  expect(Object.isFrozen(result.reachability[0])).toBe(true);
});

test.each([
  'dangling-anchor',
  'dangling-member',
  'anchor-not-direct',
  'member-not-transitive',
  'anchor-is-member',
  'wrong-ecosystem',
  'wrong-side-source',
  'non-lock-source',
  'source-not-scoping-member',
  'cross-root',
  'unreachable-with-reasons',
  'unreachable-without-member',
  'unproven-without-reasons',
  'unproven-wrong-reason',
  'declaration-anchor',
])('rejects a %s reachability verdict', (mode) => {
  const f = reachabilityFixture();
  const v = f.verdict as Record<string, unknown>;
  if (mode === 'dangling-anchor') v.anchorId = 'missing';
  if (mode === 'dangling-member') v.memberId = 'missing';
  if (mode === 'anchor-not-direct') f.changes[1].role = 'transitive';
  if (mode === 'member-not-transitive') f.changes[2].role = 'direct';
  if (mode === 'anchor-is-member') v.memberId = v.anchorId;
  if (mode === 'wrong-ecosystem') v.ecosystem = 'uv';
  if (mode === 'wrong-side-source') v.side = 'base';
  if (mode === 'non-lock-source') v.sourceId = 'inventory';
  if (mode === 'source-not-scoping-member')
    f.packet.sources.find((s) => s.id === 'head-lock')!.memberIds = [f.changes[0].id];
  if (mode === 'cross-root') {
    const to = f.changes[1].to as { root: string };
    to.root = 'packages/other';
  }
  if (mode === 'unreachable-with-reasons') v.reasons = ['unknown'];
  if (mode === 'unreachable-without-member') v.memberId = null;
  if (mode === 'unproven-without-reasons') Object.assign(v, { outcome: 'unknown', reasons: [] });
  if (mode === 'unproven-wrong-reason')
    Object.assign(v, { outcome: 'truncated', reasons: ['unknown'] });
  if (mode === 'declaration-anchor') v.anchorId = 'declaration:missing';
  expect(validateReviewPacket(f.packet, f.expected)).toMatchObject({
    ok: false,
    error: { field: expect.stringMatching(/reachability|changes|relationships|sources/) },
  });
});

test.each([
  ['unknown', ['unknown']],
  ['unsupported', ['unsupported']],
  ['truncated', ['truncated']],
  ['truncated', ['budget']],
  ['failed', ['timeout']],
  ['failed', ['malformed', 'conflict']],
])(
  'accepts a %s verdict with reasons %j and a null member as a scope record',
  (outcome, reasons) => {
    const f = reachabilityFixture();
    Object.assign(f.verdict, { outcome, reasons, memberId: null });
    expect(accepted(f).reachability[0]).toMatchObject({ outcome, memberId: null });
  },
);

test('keys duplicate verdicts on side, anchor, and member whatever the source record', () => {
  const f = reachabilityFixture();
  const copy = { ...f.verdict, sourceId: 'head-lock-copy' };
  expect(
    validateReviewPacket({ ...f.packet, reachability: [f.verdict, copy] }, f.expected),
  ).toMatchObject({ ok: false, error: { category: 'duplicate', field: 'reachability' } });
});

test('rejects a scope record beside a pair record for one anchor and side', () => {
  const f = reachabilityFixture();
  const scope = {
    ...f.verdict,
    memberId: null,
    outcome: 'truncated',
    reasons: ['truncated'],
  };
  expect(
    validateReviewPacket({ ...f.packet, reachability: [f.verdict, scope] }, f.expected),
  ).toMatchObject({ ok: false, error: { field: 'reachability' } });
});

test('rejects unreachable when a proof for the same anchor, member, and side exists', () => {
  const f = reachabilityFixture();
  const proof = { ...f.proof, fromId: f.changes[1].id, path: [f.changes[1].to, f.changes[2].to] };
  expect(
    validateReviewPacket({ ...f.packet, relationships: [f.proof, proof] }, f.expected),
  ).toMatchObject({ ok: false, error: { field: 'reachability' } });
});

test('accepts a non-proving verdict beside a proof for the same pair: the proof wins', () => {
  const f = reachabilityFixture();
  const proof = { ...f.proof, fromId: f.changes[1].id, path: [f.changes[1].to, f.changes[2].to] };
  Object.assign(f.verdict, { outcome: 'unknown', reasons: ['unknown'] });
  expect(
    accepted({ ...f, packet: { ...f.packet, relationships: [f.proof, proof] } }).reachability,
  ).toHaveLength(1);
});

test('rejects unreachable contradicted by a proof path through the anchor before the member', () => {
  const f = reachabilityFixture();
  const through = {
    ...f.proof,
    toId: f.changes[2].id,
    path: [f.changes[0].to, f.changes[1].to, f.changes[2].to],
  };
  expect(validateReviewPacket({ ...f.packet, relationships: [through] }, f.expected)).toMatchObject(
    { ok: false, error: { field: 'reachability' } },
  );
});

test('accepts unreachable when the anchor appears after the member on a proof path', () => {
  const f = reachabilityFixture();
  const reverse = {
    ...f.proof,
    toId: f.changes[1].id,
    path: [f.changes[0].to, f.changes[2].to, f.changes[1].to],
  };
  expect(
    accepted({ ...f, packet: { ...f.packet, relationships: [reverse] } }).reachability,
  ).toEqual([f.verdict]);
});

function manyVerdicts() {
  const f = npmFixture(128);
  const verdicts: Record<string, unknown>[] = [];
  f.changes.forEach((c, i) => {
    c.role = i % 32 < 16 ? 'direct' : 'transitive';
  });
  for (let chunk = 0; chunk < 4; chunk += 1)
    for (const side of ['head', 'base'])
      for (let a = 0; a < 16; a += 1)
        for (let m = 16; m < 32; m += 1)
          verdicts.push({
            ecosystem: 'npm',
            side,
            sourceId: chunk === 0 ? `${side}-lock` : `${side}-lock:${chunk}`,
            anchorId: f.changes[chunk * 32 + a].id,
            memberId: f.changes[chunk * 32 + m].id,
            outcome: 'unreachable',
            reasons: [],
          });
  return { ...f, verdicts };
}

test(
  'a verdict list at packet.reachability passes its count check and one more verdict is budget',
  FILLED,
  () => {
    const f = manyVerdicts();
    const cap = packetLimits().reachability;
    // The byte cap over the smallest verdict binds first (L11, area 12).
    expect(cap).toBe(
      Math.max(
        Math.floor(packetLimits().bytes / limit('packet.minVerdictBytes')),
        2 * packetLimits().changes,
      ),
    );
    // A real list of 1,024 verdicts validates and links in full.
    const reachability = f.verdicts.slice(0, 1_024);
    expect(accepted({ ...f, packet: { ...f.packet, reachability } }).reachability).toHaveLength(
      1_024,
    );
    // At the cap the count check passes and the first verdict is read (an empty record, so it
    // fails there); one more is refused before any verdict is read, never trimmed.
    const repeated = (n: number) => Array.from({ length: n }, () => ({}));
    expect(validateReviewPacket({ ...f.packet, reachability: repeated(cap) }, f.expected)).toEqual({
      ok: false,
      error: { category: 'input', field: 'reachability' },
    });
    expect(
      validateReviewPacket({ ...f.packet, reachability: repeated(cap + 1) }, f.expected),
    ).toEqual({ ok: false, error: { category: 'budget', field: 'reachability' } });
  },
);

function contextFixture() {
  const f = npmFixture();
  const context = {
    ok: true,
    status: 'available',
    reasons: [] as string[],
    dependencies: [
      {
        id: f.changes[0].id,
        name: f.changes[0].to.name,
        status: 'available',
        reasons: [] as string[],
        facts: [
          {
            kind: 'package-usage',
            path: 'src/example.ts',
            excerpt: "import 'example-0';",
            excerptTruncated: false,
          },
        ],
      },
    ],
  };
  return {
    ...f,
    context,
    packet: { ...f.packet, context },
    expected: { ...f.expected, context: structuredClone(context) },
  };
}

test('preserves only the separately supplied successful C2 result', () => {
  const f = contextFixture();
  expect(accepted(f).context).toEqual(f.context);
  f.context.dependencies[0].facts[0].excerpt = 'forged context';
  expect(validateReviewPacket(f.packet, f.expected)).toMatchObject({
    ok: false,
    error: { category: 'identity', field: 'context' },
  });
});

test.each(['unavailable', 'partial'])(
  'retains %s context without claiming source coverage',
  (status) => {
    const f = contextFixture();
    f.context.status = status;
    f.context.reasons = ['missing-source'];
    f.context.dependencies[0].status = status;
    f.context.dependencies[0].reasons = ['missing-source'];
    if (status === 'unavailable') f.context.dependencies[0].facts = [];
    f.expected.context = structuredClone(f.context);
    expect(accepted(f).context.status).toBe(status);
  },
);

test('rejects missing or unknown C2 dependencies and unsuccessful C2 results', () => {
  const f = contextFixture();
  f.context.dependencies = [];
  f.expected.context = structuredClone(f.context);
  expect(validateReviewPacket(f.packet, f.expected)).toMatchObject({ ok: false });
  const g = contextFixture();
  g.context.dependencies[0].id = 'another-change';
  g.expected.context = structuredClone(g.context);
  expect(validateReviewPacket(g.packet, g.expected)).toMatchObject({ ok: false });
  const h = contextFixture();
  expect(
    validateReviewPacket(
      { ...h.packet, context: { ok: false, error: { category: 'read' } } },
      h.expected,
    ),
  ).toMatchObject({ ok: false });
});

test('the excerpt hard maximum fits the text byte cap at three bytes a code unit', () => {
  // L11 exit D2(a): an excerpt of the setting's maximum in three-byte characters is accepted, and
  // one code unit more would pass the text byte cap T4 also applies to every excerpt.
  const maximum = limit('packet.excerptCodeUnitsMax');
  expect(maximum).toBe(Math.floor(packetLimits().textBytes / 3));
  expect(Buffer.byteLength('€'.repeat(maximum))).toBeLessThanOrEqual(packetLimits().textBytes);
  expect(Buffer.byteLength('€'.repeat(maximum + 1))).toBeGreaterThan(packetLimits().textBytes);
  expect(limit('packet.excerptCodeUnits')).toBeLessThanOrEqual(maximum);
  expect(limit('packet.changes')).toBeLessThanOrEqual(limit('packet.changesMax'));
});

test('enforces C2 excerpt code-unit bounds without losing immutable facts', () => {
  const f = contextFixture();
  f.context.dependencies[0].facts[0].excerpt = 'é'.repeat(500);
  f.expected.context = structuredClone(f.context);
  const result = accepted(f);
  f.context.dependencies[0].facts[0].excerpt += 'é';
  expect(validateReviewPacket(f.packet, f.expected)).toMatchObject({
    ok: false,
    error: { category: 'budget', field: 'context' },
  });
  expect(result.context.dependencies[0].facts[0].excerpt).toHaveLength(500);
});

// Test 1 (SPEC-limit-register Verification, Amended L12): T4 refuses an excerpt past the setting.
test('limits.coverage.excerptCodeUnits below its default: T4 rejects an excerpt past the setting with budget', () => {
  const setting = 200;
  expect(setting).toBeLessThan(limit('packet.excerptCodeUnits'));
  atSettings({ 'limits.coverage.excerptCodeUnits': setting }, () => {
    expect(packetLimits().excerptCodeUnits).toBe(setting);
    const f = contextFixture();
    f.context.dependencies[0].facts[0].excerpt = 'é'.repeat(setting);
    f.expected.context = structuredClone(f.context);
    expect(accepted(f).context.dependencies[0].facts[0].excerpt).toHaveLength(setting);
    f.context.dependencies[0].facts[0].excerpt += 'é';
    expect(validateReviewPacket(f.packet, f.expected)).toMatchObject({
      ok: false,
      error: { category: 'budget', field: 'context' },
    });
  });
});

test('rejects proposed-version findings and available lookups backed only by base evidence', () => {
  const f = findingFixture();
  f.source.provenance.subjects = [{ memberId: 'npm:0', side: 'base', value: '1.0.0' }];
  const source = {
    ...f.source,
    provenance: { ...f.source.provenance, range: { from: '1.0.0', to: null } },
  };
  const packet = { ...f.packet, sources: [...f.sources, source] };
  expect(validateReviewPacket(packet, f.expected)).toMatchObject({ ok: false });
  expect(validateReviewPacket({ ...packet, findings: [] }, f.expected)).toMatchObject({
    ok: false,
  });
});

test('requires the complete declared comparison range to match the change', () => {
  const f = npmFixture();
  const source = {
    ...upstreamSource(),
    kind: 'compare',
    provenance: { ...upstreamSource().provenance, range: { from: '99.0.0', to: '2.0.0' } },
  };
  expect(
    validateReviewPacket({ ...f.packet, sources: [...f.sources, source] }, f.expected),
  ).toMatchObject({ ok: false });
});

test('requires complete coverage to include a completed scoped inventory', () => {
  const f = fixture();
  f.packet.coverage.npm = { status: 'complete', reasons: [], sourceIds: ['readme'] };
  f.packet.sources[0].provenance.absentEcosystems = ['actions', 'uv'];
  const source = {
    id: 'readme',
    kind: 'file',
    ecosystems: ['npm'],
    memberIds: [],
    status: 'available',
    reasons: [],
    provenance: {
      kind: 'file',
      revision: 'head',
      repository: { ...repository },
      sha: HEAD,
      path: 'README.md',
    },
  };
  expect(
    validateReviewPacket({ ...f.packet, sources: [...f.packet.sources, source] }, f.expected),
  ).toMatchObject({ ok: false });
});

test('rejects an invented context path as proof of incompatibility', () => {
  const f = npmFixture();
  const context = {
    id: 'invented',
    kind: 'file',
    ecosystems: ['npm'],
    memberIds: ['npm:0'],
    status: 'available',
    reasons: [],
    provenance: {
      kind: 'file',
      revision: 'context',
      repository: { ...repository },
      sha: TRUSTED,
      path: 'does-not-exist.ts',
    },
  };
  const finding = {
    id: 'migration',
    kind: 'incompatibleMigration',
    memberId: 'npm:0',
    references: ['upstream', 'invented'],
    rationale: 'Unproven.',
    remediation: [],
    validation: [],
  };
  expect(
    validateReviewPacket(
      { ...f.packet, sources: [...f.sources, upstreamSource(), context], findings: [finding] },
      f.expected,
    ),
  ).toMatchObject({ ok: false });
});

test('preserves C2 excerpts containing legitimate internal tabs', () => {
  const f = contextFixture();
  f.context.dependencies[0].facts[0].excerpt = "import\tthing from 'example-0';";
  f.expected.context = structuredClone(f.context);
  expect(accepted(f).context).toEqual(f.context);
});

test('preserves tabs in upstream excerpts', () => {
  const f = npmFixture();
  const source = upstreamSource();
  source.provenance.excerpt = 'Example:\n\tconst value = 1;';
  const result = accepted({ ...f, packet: { ...f.packet, sources: [...f.sources, source] } });
  expect(result.sources.at(-1)).toEqual(source);
});

test('labels a malformed trusted argument as expected, not as packet data', () => {
  const f = npmFixture();
  for (const expected of [
    null,
    { ...f.expected, context: { ...f.expected.context, ok: false } },
    { ...f.expected, baseSha: 'raw' },
  ])
    expect(validateReviewPacket(f.packet, expected)).toEqual({
      ok: false,
      error: { category: 'input', field: 'expected' },
    });
  expect(validateReviewPacket(null, null)).toEqual({
    ok: false,
    error: { category: 'input', field: 'expected' },
  });
});

test('rejects explicit undefined optional properties rather than dropping them', () => {
  const f = npmFixture();
  const change = { ...f.changes[0], directRoles: undefined };
  expect(validateReviewPacket({ ...f.packet, changes: [change] }, f.expected)).toMatchObject({
    ok: false,
  });
});

test.each([null, 0, 'raw', [], {}, NaN, Infinity, new Date()])(
  'rejects a malformed packet root %#',
  (value) => {
    expect(validateReviewPacket(value, fixture().expected)).toMatchObject({ ok: false });
  },
);

test('rejects proxies before running inspection traps', () => {
  const f = fixture(),
    trap = vi.fn(() => {
      throw new Error('synthetic private detail');
    });
  const proxy = new Proxy(f.packet, { ownKeys: trap, getPrototypeOf: trap, get: trap });
  expect(validateReviewPacket(proxy, f.expected)).toEqual({
    ok: false,
    error: { category: 'input', field: 'packet' },
  });
  expect(trap).not.toHaveBeenCalled();
});

test('rejects symbols, prototype-like keys, cycles, sparse arrays, and nested hooks', () => {
  const f = fixture();
  const hostile = [
    { ...f.packet, [Symbol('hidden')]: true },
    { ...f.packet, constructor: 'synthetic' },
    { ...f.packet, prototype: 'synthetic' },
    { ...f.packet, context: f.packet },
    { ...f.packet, changes: sparseArray(limit('packet.changes')) },
    { ...f.packet, changes: sparseArray(1_000_000) },
  ];
  for (const packet of hostile)
    expect(validateReviewPacket(packet, f.expected)).toMatchObject({ ok: false });
  const hook = vi.fn();
  const source = {
    ...f.packet.sources[0],
    provenance: { ...f.packet.sources[0].provenance, toJSON: hook },
  };
  expect(validateReviewPacket({ ...f.packet, sources: [source] }, f.expected)).toMatchObject({
    ok: false,
  });
  expect(hook).not.toHaveBeenCalled();
});

test.each(['../escape', '/absolute', 'C:/absolute', 'a\\b', 'a//b', 'a/./b', 'a/../b'])(
  'rejects noncanonical evidence path %s',
  (invalidPath) => {
    const f = npmFixture();
    const sources = f.sources.map((source) =>
      source.kind === 'file'
        ? { ...source, provenance: { ...source.provenance, path: invalidPath } }
        : source,
    );
    expect(validateReviewPacket({ ...f.packet, sources }, f.expected)).toMatchObject({ ok: false });
  },
);

test('canonicalizes repository casing and full SHAs without changing exact refs', () => {
  const f = fixture();
  f.packet.binding.repository.owner = 'Example';
  f.packet.binding.headSha = HEAD.toUpperCase();
  f.packet.binding.identity[5] = HEAD.toUpperCase();
  expect(accepted(f).binding.repository.owner).toBe('example');
});

test.each(['permission', 'rate_limit', 'timeout', 'unsupported', 'truncated', 'conflict'])(
  'retains required evidence failure reason %s',
  (reason) => {
    const f = npmFixture();
    f.changes[0].evidence.vulnerability.reasons = [reason];
    expect(accepted(f).changes[0].evidence.vulnerability.reasons).toEqual([reason]);
  },
);

test('retains optional unchecked signals and rejects collector-assigned grouping', () => {
  const f = npmFixture();
  f.changes[0].evidence.publishTime = {
    status: 'unavailable',
    reasons: ['timeout'],
    sourceIds: [],
  };
  expect(accepted(f).changes[0].evidence.publishTime.status).toBe('unavailable');
  f.changes[0].evidence.upstream.status = 'group_backed';
  expect(validateReviewPacket(f.packet, f.expected)).toMatchObject({ ok: false });
});

test.each(['registry', 'git', 'url', 'path', 'workspace'])(
  'preserves npm package source kind %s',
  (kind) => {
    const f = npmFixture();
    f.changes[0].to.source = {
      kind,
      identity:
        kind === 'path' || kind === 'workspace' ? 'packages/local' : 'https://example.com/source',
    };
    expect(accepted(f).changes[0].to).toMatchObject({ source: { kind } });
  },
);

test('accepts removals without inventing a proposed version', () => {
  const f = npmFixture();
  const c = { ...f.changes[0], kind: 'removal', to: null };
  expect(accepted({ ...f, packet: { ...f.packet, changes: [c] } }).changes[0].to).toBeNull();
});

test('keeps unknown Actions refs explicit and rejects uv names that need normalization', () => {
  const f = ecosystemFixture('actions');
  const c = { ...f.c, to: { ...f.c.to, refKind: 'unknown', ref: 'unresolved-expression' } };
  expect(accepted({ ...f, packet: { ...f.packet, changes: [c] } }).changes[0].to).toMatchObject({
    refKind: 'unknown',
  });
  const g = ecosystemFixture('uv');
  expect(
    validateReviewPacket(
      { ...g.packet, changes: [{ ...g.c, to: { ...g.c.to, name: 'Example_Package' } }] },
      g.expected,
    ),
  ).toMatchObject({ ok: false });
});

test('accepts exactly the change limit and rejects one more before resolving references', () => {
  const cap = limit('packet.changes');
  expect(accepted(npmFixture(cap)).changes).toHaveLength(cap);
  const f = npmFixture(cap);
  expect(
    validateReviewPacket({ ...f.packet, changes: [...f.changes, f.changes[0]] }, f.expected),
  ).toEqual({ ok: false, error: { category: 'budget', field: 'changes' } });
});

test(
  'a source list at packet.sources passes its count check and one more record is budget',
  FILLED,
  () => {
    const f = fixture();
    const cap = packetLimits().sources;
    // The byte cap over the smallest source binds first (L11, area 12).
    expect(cap).toBe(Math.floor(packetLimits().bytes / limit('packet.minSourceBytes')));
    const sources = Array.from({ length: 1024 }, (_, i) => ({
      ...f.packet.sources[0],
      id: i === 0 ? 'inventory' : `source:${i}`,
    }));
    expect(accepted({ ...f, packet: { ...f.packet, sources } }).sources).toHaveLength(1024);
    // At the cap the count check passes and the first record is read (an empty record, so it fails
    // there); one more is refused before any record is read.
    const repeated = (n: number) => Array.from({ length: n }, () => ({}));
    expect(validateReviewPacket({ ...f.packet, sources: repeated(cap) }, f.expected)).toEqual({
      ok: false,
      error: { category: 'input', field: 'sources' },
    });
    expect(validateReviewPacket({ ...f.packet, sources: repeated(cap + 1) }, f.expected)).toEqual({
      ok: false,
      error: { category: 'budget', field: 'sources' },
    });
  },
);

test('the smallest source and verdict T4 accepts serialize to their register sizes', () => {
  const f = fixture();
  // Each record passes its own validation and fails only where it is linked to the rest of the
  // packet: the file source on the coverage that does not cite it, the verdict on its changes.
  // The same unavailable record with a longer kind validates in full.
  expect(
    validateReviewPacket(
      { ...f.packet, sources: [...f.packet.sources, SMALLEST_SOURCE] },
      f.expected,
    ),
  ).toEqual({ ok: false, error: { category: 'coverage', field: 'coverage' } });
  const trust = { ...SMALLEST_SOURCE, kind: 'trust' };
  expect(
    accepted({ ...f, packet: { ...f.packet, sources: [...f.packet.sources, trust] } }).sources,
  ).toContainEqual(trust);
  expect(Buffer.byteLength(JSON.stringify(SMALLEST_SOURCE)) + 1).toBe(
    limit('packet.minSourceBytes'),
  );
  expect(
    validateReviewPacket({ ...f.packet, reachability: [SMALLEST_VERDICT] }, f.expected),
  ).toMatchObject({ ok: false, error: { field: 'reachability', category: 'reference' } });
  expect(Buffer.byteLength(JSON.stringify(SMALLEST_VERDICT)) + 1).toBe(
    limit('packet.minVerdictBytes'),
  );
});

test('accepts 512 findings and rejects the overflow record', () => {
  const f = findingFixture();
  const findings = Array.from({ length: 512 }, (_, i) => ({ ...f.finding, id: `finding:${i}` }));
  expect(accepted({ ...f, packet: { ...f.packet, findings } }).findings).toHaveLength(512);
  expect(
    validateReviewPacket({ ...f.packet, findings: [...findings, findings[0]] }, f.expected),
  ).toEqual({ ok: false, error: { category: 'budget', field: 'findings' } });
});

test('accepts distinct proofs up to the cap and rejects the overflow proof', () => {
  const cap = limit('packet.relationships');
  const f = npmFixture(32);
  const relationships = Array.from({ length: cap }, (_, i) => {
    const from = f.changes[Math.floor(i / 31)],
      other = i % 31,
      to = f.changes[other >= Math.floor(i / 31) ? other + 1 : other];
    return {
      fromId: from.id,
      toId: to.id,
      ecosystem: 'npm',
      side: 'head',
      sourceId: 'head-lock',
      path: [from.to, to.to],
    };
  });
  expect(accepted({ ...f, packet: { ...f.packet, relationships } }).relationships).toHaveLength(
    cap,
  );
  expect(
    validateReviewPacket(
      { ...f.packet, relationships: [...relationships, relationships[0]] },
      f.expected,
    ),
  ).toEqual({ ok: false, error: { category: 'budget', field: 'relationships' } });
});

test('enforces the 32-instance path ceiling', () => {
  const f = relationshipFixture();
  f.proof.path.splice(
    1,
    0,
    ...Array.from({ length: 30 }, (_, i) => ({
      ...f.proof.path[0],
      name: `middle-${i}`,
      lockPath: `node_modules/middle-${i}`,
    })),
  );
  expect(accepted(f).relationships[0].path).toHaveLength(32);
  f.proof.path.splice(1, 0, {
    ...f.proof.path[0],
    name: 'overflow',
    lockPath: 'node_modules/overflow',
  });
  expect(validateReviewPacket(f.packet, f.expected)).toEqual({
    ok: false,
    error: { category: 'budget', field: 'relationships' },
  });
});

// Filling the packet cap takes about 2 s locally, like the large-inventory tests, so it shares
// their allowance.
test('enforces the exact serialized packet budget including multibyte text', FILLED, async () => {
  const f = findingFixture();
  // Filled to the cap through every finding's text fields: the rationale and both action lists,
  // each entry at most one byte under the text cap, so one more byte still fits a field.
  const room = packetLimits().textBytes - 1;
  const texts = new Map<number, string>();
  const text = (bytes: number) => {
    let value = texts.get(bytes);
    if (value === undefined) {
      value = 'é'.repeat(Math.floor(bytes / 2)) + (bytes % 2 ? 'a' : '');
      texts.set(bytes, value);
    }
    return value;
  };
  const findings = Array.from({ length: packetLimits().findings }, (_, i) => ({
    ...f.finding,
    id: `finding:${i}`,
    rationale: 'a',
    remediation: [] as string[],
    validation: [] as string[],
  }));
  const packet = { ...f.packet, findings };
  // The findings can carry at most this many bytes: every rationale one byte under the text cap
  // and both lists full. When the field caps keep every packet below the register's byte cap
  // (limit:packet.bytes is sized from runner heap, not from the fields), the exact check is
  // exercised at the largest cap they can fill, on a schema loaded with that cap.
  const listBytes = packetLimits().listEntries * (room + 3) - 1;
  const filled =
    Buffer.byteLength(JSON.stringify(packet)) + findings.length * (room - 1 + 2 * listBytes);
  const cap = Math.min(packetLimits().bytes, filled - 1);
  vi.resetModules();
  vi.doMock('./limits.js', async (importOriginal) => {
    const original = await importOriginal<typeof import('./limits.js')>();
    return {
      ...original,
      limit: (id: Parameters<typeof original.limit>[0]) =>
        id === 'packet.bytes' ? cap : original.limit(id),
    };
  });
  const schema = await import('./schema.js');
  vi.doUnmock('./limits.js');
  expect(schema.packetLimits().bytes).toBe(cap);
  let remaining = cap - Buffer.byteLength(JSON.stringify(packet));
  // A new list entry costs its text plus two quotes and, after the first, a comma.
  const entryCost = (list: string[]) => (list.length ? 3 : 2);
  for (const finding of findings) {
    const extra = Math.min(room - 1, remaining);
    finding.rationale += text(extra);
    remaining -= extra;
    for (const list of [finding.remediation, finding.validation])
      while (list.length < packetLimits().listEntries && remaining > entryCost(list)) {
        const bytes = Math.min(room, remaining - entryCost(list));
        remaining -= bytes + entryCost(list);
        list.push(text(bytes));
      }
  }
  expect(remaining).toBe(0);
  expect(Buffer.byteLength(JSON.stringify(packet))).toBe(cap);
  const result = schema.validateReviewPacket(packet, f.expected);
  expect(result.ok && result.packet.findings).toHaveLength(packetLimits().findings);
  const last = findings.find((f) => Buffer.byteLength(f.rationale) < packetLimits().textBytes);
  if (!last) throw new Error('expected room in a single field');
  last.rationale += 'a';
  expect(schema.validateReviewPacket(packet, f.expected)).toEqual({
    ok: false,
    error: { category: 'budget', field: 'packet' },
  });
});

test('enforces 256-code-unit IDs and 1024-byte identity strings', () => {
  const f = npmFixture();
  f.changes[0].id = 'é'.repeat(256);
  for (const source of f.sources) if (source.memberIds.length) source.memberIds = [f.changes[0].id];
  f.changes[0].to.version = 'é'.repeat(512);
  expect(accepted(f).changes[0].id).toHaveLength(256);
  f.changes[0].id += 'a';
  expect(validateReviewPacket(f.packet, f.expected)).toMatchObject({
    ok: false,
    error: { category: 'budget', field: 'changes' },
  });
  const g = npmFixture();
  g.changes[0].to.version = 'é'.repeat(512) + 'a';
  expect(validateReviewPacket(g.packet, g.expected)).toMatchObject({
    ok: false,
    error: { category: 'budget', field: 'changes' },
  });
});

test('enforces text and reference-list bounds independently of the packet size', () => {
  const f = findingFixture();
  // Two-byte text filled to exactly the text cap.
  const text = packetLimits().textBytes;
  f.finding.rationale = 'é'.repeat(Math.floor(text / 2)) + 'a'.repeat(text % 2);
  expect(accepted(f).findings).toHaveLength(1);
  f.finding.rationale += 'a';
  expect(validateReviewPacket(f.packet, f.expected)).toMatchObject({
    ok: false,
    error: { category: 'budget', field: 'findings' },
  });
  const g = findingFixture();
  const sources = Array.from({ length: 32 }, (_, i) => ({ ...g.source, id: `advisory:${i}` }));
  g.finding.references = sources.map((s) => s.id);
  const packet = { ...g.packet, sources: [...g.packet.sources, ...sources] };
  expect(accepted({ ...g, packet }).findings).toHaveLength(1);
  g.finding.references.push('advisory');
  expect(validateReviewPacket(packet, g.expected)).toMatchObject({
    ok: false,
    error: { category: 'budget', field: 'findings' },
  });
});

test('preserves every deterministic C3 finding variant with appropriate sources', () => {
  const f = contextFixture();
  f.changes[0].to.source = { kind: 'git', identity: 'https://example.com/source.git#revision' };
  const sourceKinds = [
    'release',
    'metadata',
    'malware',
    'install-script',
    'publisher',
    'trust',
    'publishTime',
    'deprecation',
  ];
  const sources = sourceKinds.map((kind) => ({
    ...upstreamSource(),
    id: `source:${kind}`,
    kind,
    provenance: {
      ...upstreamSource().provenance,
      subjects: [
        { memberId: 'npm:0', side: 'base', value: '1.0.0' },
        { memberId: 'npm:0', side: 'head', value: '2.0.0' },
      ],
      range: { from: '1.0.0', to: '2.0.0' },
    },
  }));
  const file = {
    id: 'trusted-file',
    kind: 'file',
    ecosystems: ['npm'],
    memberIds: ['npm:0'],
    status: 'available',
    reasons: [],
    provenance: {
      kind: 'file',
      revision: 'context',
      repository: { ...repository },
      sha: TRUSTED,
      path: 'src/example.ts',
    },
  };
  const base = {
    memberId: 'npm:0',
    rationale: 'Verified normalized evidence.',
    remediation: [],
    validation: [],
  };
  const variants = [
    { kind: 'malware', applicability: 'affects_proposed', references: ['source:malware'] },
    { kind: 'incompatibleMigration', references: ['source:release', 'trusted-file'] },
    { kind: 'applicableCodemod', references: ['source:release'] },
    ...['raised_runtime_floor', 'tightened_peer_range', 'deprecated_workflow_input'].map(
      (change) => ({ kind: 'compatibilityUncertainty', change, references: ['source:release'] }),
    ),
    { kind: 'supplyChainChange', change: 'install_script', references: ['source:install-script'] },
    { kind: 'supplyChainChange', change: 'package_source', references: ['source:metadata'] },
    { kind: 'supplyChainChange', change: 'publisher', references: ['source:publisher'] },
    { kind: 'supplyChainChange', change: 'trust_downgrade', references: ['source:trust'] },
    {
      kind: 'licenseChange',
      currentLicense: 'MIT',
      proposedLicense: 'Apache-2.0',
      references: ['source:metadata'],
    },
    {
      kind: 'releaseMetadata',
      publishedAt: 1_700_000_000_000,
      deprecated: { marker: 'deprecated', reason: 'Use the maintained successor.' },
      references: ['source:publishTime', 'source:deprecation'],
    },
    {
      kind: 'informational',
      detail: 'Bounded retained information.',
      references: ['source:release'],
    },
  ];
  const findings = variants.map((v, i) => ({ ...base, ...v, id: `variant:${i}` }));
  expect(
    accepted({ ...f, packet: { ...f.packet, sources: [...f.sources, ...sources, file], findings } })
      .findings,
  ).toHaveLength(findings.length);
});

test.each(['affects_proposed', 'resolved_by_proposed', 'unaffected', 'withdrawn'])(
  'preserves advisory applicability %s',
  (applicability) => {
    const f = findingFixture();
    f.finding.applicability = applicability;
    if (applicability === 'resolved_by_proposed') {
      const source = {
        ...f.source,
        provenance: {
          ...f.source.provenance,
          subjects: [
            { memberId: 'npm:0', side: 'base', value: '1.0.0' },
            { memberId: 'npm:0', side: 'head', value: '2.0.0' },
          ],
          range: { from: '1.0.0', to: '2.0.0' },
          affectedRange: '<2.0.0',
        },
      };
      f.finding.affectedRange = '<2.0.0';
      expect(
        accepted({ ...f, packet: { ...f.packet, sources: [...f.sources, source] } }).findings[0],
      ).toMatchObject({ applicability });
    } else expect(accepted(f).findings[0]).toMatchObject({ applicability });
  },
);

test('rejects unrecognized finding variants and extra fields on known variants', () => {
  const f = findingFixture();
  for (const finding of [
    { ...f.finding, kind: 'modelAssertion' },
    { ...f.finding, severity: null },
    { ...f.finding, applicability: 'unknown' },
    { ...f.finding, proposedLicense: 'extra' },
  ]) {
    expect(validateReviewPacket({ ...f.packet, findings: [finding] }, f.expected)).toMatchObject({
      ok: false,
    });
  }
});

test('enforces the context fact count independently of excerpt and packet bounds', () => {
  const f = contextFixture();
  const fact = f.context.dependencies[0].facts[0];
  // Every fact at its largest fits the context cap (L11, area 12): 23 at the defaults.
  expect(packetLimits().facts).toBe(23);
  f.context.dependencies[0].facts = Array.from({ length: packetLimits().facts }, (_, i) => ({
    ...fact,
    path: `src/example-${i}.ts`,
  }));
  f.expected.context = structuredClone(f.context);
  expect(accepted(f).context.dependencies[0].facts).toHaveLength(packetLimits().facts);
  f.context.dependencies[0].facts.push({ ...fact, path: 'src/overflow.ts' });
  expect(validateReviewPacket(f.packet, f.expected)).toEqual({
    ok: false,
    error: { category: 'budget', field: 'context' },
  });
});

test('enforces exactly the serialized context byte cap at the most dependencies', () => {
  const count = limit('packet.changes');
  const f = npmFixture(count);
  const excerpt = packetLimits().excerptCodeUnits;
  // Enough facts per dependency that their excerpts can reach the cap.
  const facts = Math.ceil(packetLimits().contextBytes / (count * excerpt)) + 1;
  const context = {
    ok: true,
    status: 'available',
    reasons: [],
    dependencies: f.changes.map((c) => ({
      id: c.id,
      name: c.to.name,
      status: 'available',
      reasons: [],
      facts: Array.from({ length: facts }, (_, i) => ({
        kind: 'package-usage',
        path: `src/example-${i}.ts`,
        excerpt: 'a',
        excerptTruncated: false,
      })),
    })),
  };
  let remaining = packetLimits().contextBytes - Buffer.byteLength(JSON.stringify(context));
  for (const fact of context.dependencies.flatMap((d) => d.facts)) {
    const extra = Math.min(excerpt - 1, remaining);
    fact.excerpt += 'a'.repeat(extra);
    remaining -= extra;
  }
  expect(remaining).toBe(0);
  const packet = { ...f.packet, context },
    expected = { ...f.expected, context: structuredClone(context) };
  expect(accepted({ packet, expected }).context.dependencies).toHaveLength(count);
  const last = context.dependencies
    .flatMap((d) => d.facts)
    .find((fact) => fact.excerpt.length < excerpt);
  if (!last) throw new Error('expected one field with room');
  last.excerpt += 'a';
  expect(validateReviewPacket(packet, expected)).toEqual({
    ok: false,
    error: { category: 'budget', field: 'context' },
  });
});

test('rejects context overflow dependencies, duplicate IDs, unsupported suffixes and bad flags', () => {
  const f = contextFixture();
  for (const dependencies of [
    sparseArray(limit('packet.changes') + 1),
    [...f.context.dependencies, ...f.context.dependencies],
  ]) {
    const context = { ...f.context, dependencies };
    expect(
      validateReviewPacket({ ...f.packet, context }, { ...f.expected, context }),
    ).toMatchObject({ ok: false });
  }
  for (const fact of [
    { ...f.context.dependencies[0].facts[0], path: 'src/example.py' },
    { ...f.context.dependencies[0].facts[0], excerptTruncated: 'true' },
  ]) {
    const context = {
      ...f.context,
      dependencies: [{ ...f.context.dependencies[0], facts: [fact] }],
    };
    expect(
      validateReviewPacket({ ...f.packet, context }, { ...f.expected, context }),
    ).toMatchObject({ ok: false });
  }
});

test('accepts frozen inputs without mutation and returns independent nested snapshots', () => {
  const f = findingFixture();
  const freeze = (value: unknown) => {
    if (value && typeof value === 'object') {
      Object.values(value).forEach(freeze);
      Object.freeze(value);
    }
  };
  freeze(f.packet);
  freeze(f.expected);
  const first = accepted(f),
    second = accepted(f);
  expect(first).toEqual(second);
  expect(first).not.toBe(second);
  expect(first.findings[0].references).not.toBe(second.findings[0].references);
  expect(Object.isFrozen(first.sources[0].provenance)).toBe(true);
});

test('sanitizes sensitive-looking fields and never logs inspection failures', () => {
  const f = fixture(),
    log = vi.spyOn(console, 'error');
  const value = { ...f.packet, privateCredential: 'SYNTHETIC-PRIVATE-VALUE' };
  const result = validateReviewPacket(value, f.expected);
  expect(JSON.stringify(result)).not.toContain('SYNTHETIC');
  expect(result).not.toHaveProperty('packet');
  expect(log).not.toHaveBeenCalled();
  log.mockRestore();
});

test('requires every successful category to resolve to the same member and ecosystem', () => {
  const f = npmFixture();
  const source = upstreamSource();
  source.ecosystems = ['actions'];
  f.changes[0].evidence.upstream = { status: 'available', reasons: [], sourceIds: ['upstream'] };
  expect(
    validateReviewPacket({ ...f.packet, sources: [...f.sources, source] }, f.expected),
  ).toMatchObject({ ok: false });
  const g = npmFixture();
  const bad = { ...upstreamSource(), memberIds: ['other'] };
  expect(
    validateReviewPacket({ ...g.packet, sources: [...g.sources, bad] }, g.expected),
  ).toMatchObject({ ok: false });
});

test('rejects ecosystem-inapplicable or contradicted supply-chain findings', () => {
  const f = npmFixture();
  const base = {
    id: 'supply',
    memberId: 'npm:0',
    references: ['head-lock'],
    rationale: 'Contradiction.',
    remediation: [],
    validation: [],
    kind: 'supplyChainChange',
  };
  for (const change of ['action_identity', 'mutable_action_ref'])
    expect(
      validateReviewPacket({ ...f.packet, findings: [{ ...base, change }] }, f.expected),
    ).toMatchObject({ ok: false });
  const finding = { ...base, references: ['upstream'], change: 'package_source' };
  const source = { ...upstreamSource(), kind: 'metadata' };
  expect(
    validateReviewPacket(
      { ...f.packet, sources: [...f.sources, source], findings: [finding] },
      f.expected,
    ),
  ).toMatchObject({ ok: false });
});

test.each(['action_identity', 'mutable_action_ref'])(
  'preserves a proven Actions %s signal',
  (change) => {
    const f = ecosystemFixture('actions');
    const from = { ...f.c.from, ref: 'a'.repeat(40), refKind: 'sha', action: 'example/old-action' };
    const to = { ...f.c.to, action: 'example/new-action', refKind: 'tag', ref: 'v2' };
    const finding = {
      id: 'supply',
      memberId: 'actions:0',
      kind: 'supplyChainChange',
      change,
      references: ['base-lock', 'head-lock'],
      rationale: 'Verified immutable workflow change.',
      remediation: [],
      validation: [],
    };
    expect(
      accepted({
        ...f,
        packet: { ...f.packet, changes: [{ ...f.c, from, to }], findings: [finding] },
      }).findings,
    ).toHaveLength(1);
  },
);

test('requires baseline attribution before claiming an advisory is resolved', () => {
  const f = findingFixture();
  f.finding.applicability = 'resolved_by_proposed';
  expect(validateReviewPacket(f.packet, f.expected)).toMatchObject({ ok: false });
});

test('rejects proposed release and compatibility claims backed only by old-version evidence', () => {
  for (const [kind, extra, sourceKind] of [
    ['releaseMetadata', { publishedAt: 0 }, 'publishTime'],
    ['compatibilityUncertainty', { change: 'raised_runtime_floor' }, 'release'],
  ] as const) {
    const f = npmFixture();
    const source = {
      ...upstreamSource(),
      kind: sourceKind,
      provenance: {
        ...upstreamSource().provenance,
        subjects: [{ memberId: 'npm:0', side: 'base', value: '1.0.0' }],
        range: { from: '1.0.0', to: null },
      },
    };
    const finding = {
      id: 'finding',
      memberId: 'npm:0',
      references: ['upstream'],
      rationale: 'Unattributed claim.',
      remediation: [],
      validation: [],
      kind,
      ...extra,
    };
    expect(
      validateReviewPacket(
        { ...f.packet, sources: [...f.sources, source], findings: [finding] },
        f.expected,
      ),
    ).toMatchObject({ ok: false });
  }
});

test('rejects unlinked inventory gaps alongside complete or absent coverage', () => {
  const f = fixture();
  const gap = {
    ...f.packet.sources[0],
    id: 'omitted-gap',
    status: 'partial',
    reasons: ['truncated'],
    provenance: { ...f.packet.sources[0].provenance, absentEcosystems: [] },
  };
  expect(
    validateReviewPacket({ ...f.packet, sources: [...f.packet.sources, gap] }, f.expected),
  ).toMatchObject({ ok: false });
});

test('does not invent an Action owner/repository change from a subpath-only update', () => {
  const f = ecosystemFixture('actions');
  const c = {
    ...f.c,
    from: { ...f.c.from, action: 'example/setup/old' },
    to: { ...f.c.to, action: 'example/setup/new' },
  };
  const finding = {
    id: 'supply',
    memberId: c.id,
    references: ['base-lock', 'head-lock'],
    kind: 'supplyChainChange',
    change: 'action_identity',
    rationale: 'Same owner and repository.',
    remediation: [],
    validation: [],
  };
  expect(
    validateReviewPacket({ ...f.packet, changes: [c], findings: [finding] }, f.expected),
  ).toMatchObject({ ok: false });
});

test('requires proposed-side upstream evidence even when head inventory is cited', () => {
  const f = contextFixture();
  const upstream = {
    ...upstreamSource(),
    provenance: {
      ...upstreamSource().provenance,
      subjects: [{ memberId: 'npm:0', side: 'base', value: '1.0.0' }],
      range: { from: '1.0.0', to: null },
    },
  };
  const file = {
    id: 'trusted-file',
    kind: 'file',
    ecosystems: ['npm'],
    memberIds: ['npm:0'],
    status: 'available',
    reasons: [],
    provenance: {
      kind: 'file',
      revision: 'context',
      repository: { ...repository },
      sha: TRUSTED,
      path: 'src/example.ts',
    },
  };
  const finding = {
    id: 'migration',
    kind: 'incompatibleMigration',
    memberId: 'npm:0',
    references: ['upstream', 'trusted-file', 'head-lock'],
    rationale: 'Old-version release cannot prove this.',
    remediation: [],
    validation: [],
  };
  expect(
    validateReviewPacket(
      { ...f.packet, sources: [...f.sources, upstream, file], findings: [finding] },
      f.expected,
    ),
  ).toMatchObject({ ok: false });
});

test('rejects contradictory applicability across vulnerability and malware findings', () => {
  const f = findingFixture(),
    source = { ...f.source, id: 'malware', kind: 'malware' };
  const finding = {
    id: 'malware-finding',
    memberId: 'npm:0',
    kind: 'malware',
    applicability: 'withdrawn',
    references: ['malware'],
    rationale: 'Conflicting applicability.',
    remediation: [],
    validation: [],
  };
  expect(
    validateReviewPacket(
      {
        ...f.packet,
        sources: [...f.packet.sources, source],
        findings: [...f.packet.findings, finding],
      },
      f.expected,
    ),
  ).toMatchObject({ ok: false });
});

test.each(['baseRef', 'baseSha', 'mergeBaseSha'] as const)(
  'rejects conflicting packet binding %s',
  (field) => {
    const f = fixture();
    f.packet.binding[field] = field === 'baseRef' ? 'other' : HEAD;
    expect(validateReviewPacket(f.packet, f.expected)).toMatchObject({
      ok: false,
      error: { category: 'identity' },
    });
  },
);

test('rejects a trusted base that disagrees with its own binding', () => {
  const f = fixture();
  f.packet.baseSha = HEAD;
  f.expected.baseSha = HEAD;
  f.packet.sources[0].provenance.baseSha = HEAD;
  expect(validateReviewPacket(f.packet, f.expected)).toMatchObject({
    ok: false,
    error: { category: 'identity' },
  });
});

test('accepts a null or whole-second UTC retry time and rejects anything else', () => {
  expect(accepted().retryAfter).toBeNull();
  const timed = fixture();
  timed.packet.retryAfter = '2026-11-21T00:01:00Z';
  expect(accepted(timed).retryAfter).toBe('2026-11-21T00:01:00Z');
  for (const value of [
    '2026-11-21T00:01:00.500Z',
    '2026-11-21T00:01:00+00:00',
    '2026-11-21 00:01:00Z',
    '2026-13-01T00:00:00Z',
    '2026-02-30T00:00:00Z',
    '',
    1_763_683_260,
    {},
  ]) {
    const bad = fixture();
    (bad.packet as Record<string, unknown>).retryAfter = value;
    expect(validateReviewPacket(bad.packet, bad.expected), String(value)).toEqual({
      ok: false,
      error: { category: 'input', field: 'retryAfter' },
    });
  }
});

test('rejects a packet without a retry time field', () => {
  const missing = fixture();
  delete (missing.packet as Record<string, unknown>).retryAfter;
  expect(validateReviewPacket(missing.packet, missing.expected).ok).toBe(false);
});

/** `value` with every string equal to `from` in it replaced by `to`, shared objects once. */
function replaceText(value: object, from: string, to: string, seen = new Set<object>()) {
  if (seen.has(value)) return;
  seen.add(value);
  const record = value as Record<string, unknown>;
  for (const [key, child] of Object.entries(record)) {
    if (child === from) record[key] = to;
    else if (child && typeof child === 'object') replaceText(child, from, to, seen);
  }
}

/**
 * Each leaf and non-empty list of `floor`, grown by one character, one unit or one entry. A grown
 * string is grown everywhere it occurs, so an id keeps its references; a list gains an entry just
 * above its last, so a sorted, distinct list stays sorted and distinct.
 */
function grownFloors(floor: ReturnType<typeof floorPacket>) {
  const grown: { where: string; floor: ReturnType<typeof floorPacket> }[] = [];
  const seen = new Set<object>();
  const visit = (value: object, path: (string | number)[]) => {
    if (seen.has(value)) return;
    seen.add(value);
    for (const [key, child] of Object.entries(value)) {
      const at = [...path, Array.isArray(value) ? Number(key) : key];
      const copy = structuredClone(floor);
      if (typeof child === 'string') {
        replaceText(copy, child, child + child.slice(-1));
        grown.push({ where: at.join('.'), floor: copy });
      } else if (typeof child === 'number') {
        let parent: Record<string | number, unknown> = copy;
        for (const step of at.slice(0, -1)) parent = parent[step] as typeof parent;
        parent[key] = child + 1;
        grown.push({ where: at.join('.'), floor: copy });
      } else if (child && typeof child === 'object') {
        if (Array.isArray(child) && child.length > 0) {
          let list: Record<string | number, unknown> = copy;
          for (const step of at) list = list[step] as typeof list;
          const last: unknown = child.at(-1);
          (list as unknown as unknown[]).push(
            typeof last === 'string'
              ? last.slice(0, -1) + String.fromCharCode(last.charCodeAt(last.length - 1) + 1)
              : structuredClone(last),
          );
          grown.push({ where: `${at.join('.')}[+1]`, floor: copy });
        }
        visit(child, at);
      }
    }
  };
  visit(floor, []);
  return grown;
}

// Building and validating the three floor packets takes about 3.4 s locally, so it shares the
// filled-packet allowance.
test('the packet floor is the largest required-only packet T4 accepts', FILLED, () => {
  const changes = limit('packet.changes');
  const caps = {
    listEntries: limit('packet.listEntries'),
    idCodeUnits: limit('packet.idCodeUnits'),
    identityBytes: limit('packet.identityBytes'),
  };
  expect(FLOOR_EVIDENCE_REASONS).toEqual(EVIDENCE_REASONS);
  const bytes = Object.fromEntries(
    FLOOR_SHAPES.map((shape) => {
      const floor = floorPacket(changes, caps, shape);
      const result = validateReviewPacket(floor.packet, floor.expected);
      expect(result.ok, shape).toBe(true);
      if (!result.ok) throw new Error(`${shape} floor packet rejected`);
      expect(result.packet.changes).toHaveLength(changes);
      // T4 keeps the packet as built, so its size is the bytes it accepts.
      return [shape, Buffer.byteLength(JSON.stringify(result.packet))];
    }),
  );
  // No disposition an unavailable entry admits is longer than the floor's.
  const longest = UPSTREAM_DISPOSITIONS.filter((value) => value !== 'reviewed');
  const [first] = floorPacket(1, caps).packet.changes as {
    evidence: Record<string, DeepReadonly<ChangeEvidence>>;
  }[];
  expect(first.evidence.upstream.disposition).toHaveLength(
    Math.max(...longest.map((value) => value.length)),
  );
  // uv binds: its extras and groups at the list cap outweigh npm's fourth evidence category.
  expect(bytes).toEqual({ npm: 5_289_187, actions: 4_189_503, uv: 20_885_668 });
  expect(limit('packet.floorBytes')).toBe(bytes.uv);
  // One more change is past the change cap.
  const more = floorPacket(changes + 1, caps);
  expect(validateReviewPacket(more.packet, more.expected).ok).toBe(false);
  // Every required field is at its cap: one more character, unit or entry anywhere in a floor
  // packet is rejected. A cap that grows without the floor packet following fails here.
  for (const shape of FLOOR_SHAPES) {
    for (const { where, floor } of grownFloors(floorPacket(2, caps, shape)))
      expect(validateReviewPacket(floor.packet, floor.expected).ok, `${shape} ${where}`).toBe(
        false,
      );
  }
  // The floor follows each cap it fills.
  for (const key of Object.keys(caps) as (keyof typeof caps)[])
    expect(floorBytes(changes, { ...caps, [key]: caps[key] + 1 }), key).toBeGreaterThan(bytes.uv);
  expect(floorBytes(changes - 1, caps)).toBeLessThan(bytes.uv);
  // Each shape's floor bytes, counted from one change per run of index digits, are its built
  // packet's serialized size, on both sides of each digit boundary and with grown caps.
  const grown = { ...caps, listEntries: caps.listEntries + 1, idCodeUnits: caps.idCodeUnits + 1 };
  for (const at of [caps, grown])
    for (const shape of FLOOR_SHAPES)
      for (const count of [0, 1, 2, 9, 10, 11, 100, 101, changes + 1])
        expect(floorShapeBytes(count, at, shape), `${shape} ${count} changes`).toBe(
          Buffer.byteLength(JSON.stringify(floorPacket(count, at, shape).packet)),
        );
  expect(floorBytes(changes + 1, caps)).toBe(
    Math.max(...FLOOR_SHAPES.map((shape) => floorShapeBytes(changes + 1, caps, shape))),
  );
});

test(
  'the packet floor at the change maximum is the largest required-only packet T4 accepts there',
  FLOOR_AT_MAXIMUM,
  () => {
    // L11 exit D1(b): T4 at the change setting's hard maximum accepts the floor packets of that many
    // changes, uv binds, and the packet cap there holds it. Run in a child, so T4 and the register
    // are evaluated at that setting.
    const maximum = limit('packet.changesMax');
    const run = (changes: number) => {
      const child = spawnSync(
        process.execPath,
        [
          '--experimental-transform-types',
          '--no-warnings',
          '--import',
          new URL('../scripts/measure-heap/register.mjs', import.meta.url).href,
          fileURLToPath(new URL('../scripts/measure-heap/floor.ts', import.meta.url)),
          String(changes),
        ],
        {
          encoding: 'utf8',
          env: { ...process.env, HEAP_LIMIT_OVERRIDES: `packet.changes=${maximum}` },
          maxBuffer: 1024 * 1024,
        },
      );
      expect(child.status, child.stderr).toBe(0);
      return JSON.parse(child.stdout) as {
        changes: number;
        floorBytes: number;
        packetBytes: number;
        bytes: Record<string, number | null>;
      };
    };
    const top = run(maximum);
    expect(top.changes).toBe(maximum);
    expect(top.bytes.npm).not.toBeNull();
    expect(top.bytes.actions).not.toBeNull();
    expect(top.bytes.uv).toBe(top.floorBytes);
    expect(Math.max(...Object.values(top.bytes).map(Number))).toBe(top.floorBytes);
    expect(top.packetBytes).toBeGreaterThanOrEqual(top.floorBytes);
    // One more change is past the change cap at that setting.
    expect(run(maximum + 1).bytes).toEqual({ npm: null, actions: null, uv: null });
  },
);
