import { expect, test } from 'vite-plus/test';
import { collectNpmInventory } from './npm.js';
import type { GithubReadSession, GithubDiscovery } from '../github-read.js';
import type { ReviewBinding } from '../event.js';
import { validateReviewPacket } from '../schema.js';
import { limit } from '../limits.js';
import { w2EvidenceLimits } from '../collection.js';
import { atSettings } from '../../tests/support/settings.js';

const repository = { id: 101, owner: 'example', name: 'consumer' };
const BASE = 'b'.repeat(40),
  HEAD = 'a'.repeat(40);
const binding: ReviewBinding = {
  repository,
  workflow: { id: 301, path: '.github/workflows/ci.yml' },
  runId: 401,
  runAttempt: 1,
  pullNumber: 42,
  headRepository: repository,
  headSha: HEAD,
  baseRef: 'main',
  baseSha: BASE,
  mergeBaseSha: BASE,
  actorId: 201,
  conclusion: 'success',
  identity: [101, 301, 401, 1, 42, HEAD],
};
function pkg(version: string, name = 'widget') {
  return { version, resolved: `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz` };
}
function fixture() {
  const input = {
    binding: structuredClone(binding),
    roots: ['.'],
    configRevision: { repository, sha: 'c'.repeat(40) },
    limits: {
      maxFileBytes: 100_000,
      maxJsonEntries: 10_000,
      maxJsonDepth: 32,
      maxRoots: 10,
      maxRetainedBytes: 1_000_000,
    },
  };
  const manifest = { dependencies: { widget: '^1' } };
  const files: Record<string, unknown> = {};
  for (const side of ['base', 'head']) {
    files[`${side}:package.json`] = structuredClone(manifest);
    files[`${side}:package-lock.json`] = {
      lockfileVersion: 3,
      packages: {
        '': structuredClone(manifest),
        'node_modules/widget': pkg(side === 'base' ? '1.0.0' : '1.5.0'),
      },
    };
  }
  const discovery: { -readonly [K in keyof GithubDiscovery]: GithubDiscovery[K] } = {
    kind: 'available',
    binding,
    complete: true,
    reasons: [],
    files: [{ path: 'package-lock.json', previousPath: null, status: 'modified', blobSha: null }],
  };
  const calls: string[] = [];
  const session: GithubReadSession = {
    discoverFiles: async () => {
      calls.push('discover');
      return discovery;
    },
    readFile: async (request) => {
      const { side, path } = request as { side: 'base' | 'head'; path: string };
      calls.push(`${side}:${path}`);
      const provenance = { side, repository, commitSha: side === 'base' ? BASE : HEAD, path };
      const value = files[`${side}:${path}`];
      if (value === undefined) return { ...provenance, kind: 'absent', treeSha: 'd'.repeat(40) };
      if (value instanceof Uint8Array)
        return { ...provenance, kind: 'available', blobSha: 'e'.repeat(40), bytes: value };
      return {
        ...provenance,
        kind: 'available',
        blobSha: 'e'.repeat(40),
        bytes: new TextEncoder().encode(JSON.stringify(value)),
      };
    },
    readComparison: async () => {
      calls.push('comparison');
      return {
        kind: 'available',
        repository,
        baseSha: BASE,
        headRepository: repository,
        headSha: HEAD,
        mergeBaseSha: BASE,
        records: [],
        reasons: [],
      };
    },
    close: () => {},
  };
  return { input, session, files, discovery, calls };
}
type Inventory = Extract<Awaited<ReturnType<typeof collectNpmInventory>>, { kind: 'inventory' }>;
function inventory(result: Awaited<ReturnType<typeof collectNpmInventory>>): Inventory {
  expect(result.kind).toBe('inventory');
  if (result.kind !== 'inventory') throw new Error('expected inventory');
  return result;
}
function accepted(result: Inventory) {
  const context = { ok: true, status: 'disabled', dependencies: [], reasons: [] };
  const expected = {
    binding,
    baseSha: BASE,
    contextRevision: { repository, sha: 'c'.repeat(40) },
    context,
  };
  const absent = {
    id: 'other',
    kind: 'file-list',
    ecosystems: ['actions', 'uv'],
    memberIds: [],
    status: 'available',
    reasons: [],
    provenance: {
      kind: 'inventory',
      repository,
      baseSha: BASE,
      headSha: HEAD,
      absentEcosystems: ['actions', 'uv'],
    },
  };
  const candidate = {
    version: 1,
    ...expected,
    changes: result.changes,
    sources: [...result.sources, absent],
    coverage: {
      npm: result.coverage,
      actions: { status: 'not_applicable', reasons: [], sourceIds: ['other'] },
      uv: { status: 'not_applicable', reasons: [], sourceIds: ['other'] },
    },
    findings: [],
    relationships: [],
    reachability: [],
    retryAfter: null,
  };
  const validated = validateReviewPacket(candidate, expected);
  expect(validated.ok, JSON.stringify(validated)).toBe(true);
  return validated;
}

test('inventories one immutable v3 root and produces a valid npm packet contribution', async () => {
  const f = fixture();
  const result = inventory(await collectNpmInventory(f.input, { session: f.session }));
  expect(result.coverage.status).toBe('complete');
  expect(result.changes).toHaveLength(1);
  expect(result.changes[0]).toMatchObject({
    kind: 'update',
    role: 'direct',
    directRoles: ['production'],
    from: { version: '1.0.0', lockPath: 'node_modules/widget' },
    to: { version: '1.5.0' },
  });
  accepted(result);
  expect(Object.isFrozen(result.changes[0].to)).toBe(true);
});

test('retains known data with explicit unsupported or malformed root gaps', async () => {
  for (const value of [{ lockfileVersion: 2, packages: {} }, new TextEncoder().encode('{')]) {
    const f = fixture();
    f.files['head:package-lock.json'] = value;
    const result = inventory(await collectNpmInventory(f.input, { session: f.session }));
    expect(result.coverage.status).not.toBe('complete');
    expect(result.changes).toEqual([]);
    expect(result.gaps.length).toBeGreaterThan(0);
    accepted(result);
  }
});

test('invalid bounds and bindings dispatch no reads', async () => {
  const f = fixture();
  f.input.limits.maxRoots = 0;
  expect(await collectNpmInventory(f.input, { session: f.session })).toEqual({ kind: 'invalid' });
  expect(f.calls).toEqual([]);
});

function lock(f: ReturnType<typeof fixture>, side: 'base' | 'head') {
  return f.files[`${side}:package-lock.json`] as {
    lockfileVersion: number;
    packages: Record<string, unknown>;
  };
}
test('retains additions and removals without pairing names or inventing failed sides', async () => {
  const f = fixture();
  lock(f, 'base').packages['node_modules/old'] = pkg('1.0.0', 'old');
  lock(f, 'head').packages['node_modules/child'] = pkg('1.0.0', 'child');
  const result = inventory(await collectNpmInventory(f.input, { session: f.session }));
  expect(result.changes.map((c) => c.kind).sort()).toEqual(['addition', 'removal', 'update']);
  expect(result.changes.find((c) => c.kind === 'addition')?.from).toBeNull();
  accepted(result);
  const g = fixture();
  lock(g, 'base').packages['node_modules/widget'] = { version: 123 };
  const partial = inventory(await collectNpmInventory(g.input, { session: g.session }));
  expect(partial.changes).toEqual([]);
  expect(partial.coverage.status).toBe('partial');
});

test.each(['maxFileBytes', 'maxJsonEntries', 'maxJsonDepth'] as const)(
  'enforces %s before claiming inventory completeness',
  async (field) => {
    const f = fixture();
    // Each limit admits the input envelope but not the parsed files.
    f.input.limits[field] = { maxFileBytes: 10, maxJsonEntries: 50, maxJsonDepth: 3 }[field];
    for (let i = 0; i < 30; i++) lock(f, 'head').packages[`node_modules/p${i}`] = pkg('1.0.0');
    const result = await collectNpmInventory(f.input, { session: f.session });
    expect(result).not.toMatchObject({ kind: 'invalid' });
    expect(result).not.toMatchObject({ coverage: { status: 'complete' } });
    expect(result).toMatchObject({ coverage: { reasons: expect.arrayContaining(['budget']) } });
  },
);

test('does not execute getters in the unknown binding', async () => {
  const f = fixture();
  let invoked = false;
  Object.defineProperty(f.input.binding, 'repository', {
    get() {
      invoked = true;
      throw new Error('sensitive');
    },
  });
  expect(await collectNpmInventory(f.input, { session: f.session })).toEqual({ kind: 'invalid' });
  expect(invoked).toBe(false);
});

test.each(['^1.2.0', ''])(
  'retains a declaration-only edit %j with complete inventory',
  async (specifier) => {
    const f = fixture();
    lock(f, 'head').packages['node_modules/widget'] = pkg('1.0.0');
    const manifest = { dependencies: { widget: specifier } };
    f.files['head:package.json'] = manifest;
    lock(f, 'head').packages[''] = manifest;
    const result = inventory(await collectNpmInventory(f.input, { session: f.session }));
    expect(result.coverage.status).toBe('complete');
    expect(result.changes).toHaveLength(1);
    expect(result.changes[0]).toMatchObject({
      basis: 'declaration',
      evidence: {},
      from: { specifiers: { dependencies: '^1' } },
      to: { specifiers: { dependencies: specifier } },
    });
    accepted(result);
  },
);

test('preserves role changes independently from a resolved version update', async () => {
  const f = fixture();
  const manifest = { devDependencies: { widget: '^1.2' } };
  f.files['head:package.json'] = manifest;
  lock(f, 'head').packages[''] = manifest;
  const result = inventory(await collectNpmInventory(f.input, { session: f.session }));
  expect(result.changes).toHaveLength(2);
  expect(result.changes.find((c) => !('basis' in c))).toMatchObject({
    role: 'direct',
    directRoles: ['development'],
  });
  expect(result.changes.find((c) => 'basis' in c)).toMatchObject({
    from: { specifiers: { dependencies: '^1' } },
    to: { specifiers: { devDependencies: '^1.2' } },
  });
  expect(
    result.sources
      .filter(
        (s) =>
          s.kind === 'file' && s.provenance.kind === 'file' && s.provenance.path === 'package.json',
      )
      .every((s) => s.memberIds.length === 2),
  ).toBe(true);
  accepted(result);
});

test.each([
  ['direct on base but only installed transitively on head', {}, undefined],
  ['transitive on base but direct on head', undefined, {}],
] as const)(
  'an update that is %s has an unknown role and a conflict gap',
  async (_label, head, base) => {
    const f = fixture();
    const dropped = { dependencies: {} };
    const declared = { dependencies: { widget: '^1' } };
    for (const [side, manifest] of [
      ['base', base === undefined ? declared : dropped],
      ['head', head === undefined ? declared : dropped],
    ] as const) {
      f.files[`${side}:package.json`] = structuredClone(manifest);
      lock(f, side).packages[''] = structuredClone(manifest);
    }
    const result = inventory(await collectNpmInventory(f.input, { session: f.session }));
    const update = result.changes.find((c) => !('basis' in c));
    expect(update).toMatchObject({ kind: 'update', role: 'unknown' });
    expect(result.gaps.map((g) => g.reason)).toContain('conflict');
    accepted(result);
  },
);

test('an update that stays direct or stays transitive keeps its established role', async () => {
  const direct = fixture();
  expect(
    inventory(await collectNpmInventory(direct.input, { session: direct.session })).changes[0],
  ).toMatchObject({ role: 'direct' });
  const transitive = fixture();
  for (const side of ['base', 'head'] as const) {
    transitive.files[`${side}:package.json`] = { dependencies: {} };
    lock(transitive, side).packages[''] = { dependencies: {} };
  }
  const result = inventory(
    await collectNpmInventory(transitive.input, { session: transitive.session }),
  );
  expect(result.changes[0]).toMatchObject({ role: 'transitive' });
  expect(result.gaps.map((g) => g.reason)).not.toContain('conflict');
});

test('retains declaration additions despite an unavailable lock and flags stale lock declarations', async () => {
  const f = fixture();
  f.files['head:package.json'] = { dependencies: { widget: '^2', added: '^1' } };
  const result = inventory(await collectNpmInventory(f.input, { session: f.session }));
  expect(result.coverage).toMatchObject({ status: 'partial', reasons: ['conflict'] });
  expect(result.changes.filter((c) => 'basis' in c)).toHaveLength(2);
  accepted(result);
});

test('keeps equal names in independent nested roots distinct and deterministic', async () => {
  const f = fixture();
  f.input.roots = ['.', 'packages/api'];
  for (const [key, value] of Object.entries({ ...f.files })) {
    const [side, file] = key.split(':');
    f.files[`${side}:packages/api/${file}`] = structuredClone(value);
  }
  f.discovery.files = [
    ...f.discovery.files,
    {
      path: 'packages/api/package-lock.json',
      previousPath: null,
      status: 'modified',
      blobSha: null,
    },
  ];
  const result = inventory(await collectNpmInventory(f.input, { session: f.session }));
  expect(result.coverage.status).toBe('complete');
  expect(result.changes).toHaveLength(2);
  expect(result.changes.map((c) => (c.to && 'root' in c.to ? c.to.root : null)).sort()).toEqual([
    '.',
    'packages/api',
  ]);
  accepted(result);
  f.discovery.files = [...f.discovery.files].reverse();
  f.input.roots.reverse();
  expect(await collectNpmInventory(f.input, { session: f.session })).toEqual(result);
});

test('directory moves remain proven removals and additions at distinct roots', async () => {
  const f = fixture();
  f.input.roots = ['old', 'new'];
  for (const [key, value] of Object.entries({ ...f.files })) {
    const [side, file] = key.split(':');
    delete f.files[key];
    f.files[`${side}:${side === 'base' ? 'old' : 'new'}/${file}`] = value;
  }
  f.discovery.files = [
    {
      path: 'new/package-lock.json',
      previousPath: 'old/package-lock.json',
      status: 'renamed',
      blobSha: null,
    },
  ];
  const result = inventory(await collectNpmInventory(f.input, { session: f.session }));
  expect(result.coverage.status).toBe('complete');
  expect(
    result.changes
      .filter((c) => !('basis' in c))
      .map((c) => c.kind)
      .sort(),
  ).toEqual(['addition', 'removal']);
  expect(result.changes.filter((c) => 'basis' in c)).toHaveLength(2);
  accepted(result);
});

test('configuration cannot hide a changed root and partial discovery cannot prove npm absent', async () => {
  const f = fixture();
  f.input.roots = [];
  const result = inventory(await collectNpmInventory(f.input, { session: f.session }));
  expect(result.changes).toHaveLength(1);
  expect(result.coverage.reasons).toContain('conflict');
  accepted(result);
  const g = fixture();
  g.discovery.files = [];
  expect(
    inventory(await collectNpmInventory(g.input, { session: g.session })).coverage.status,
  ).toBe('not_applicable');
  Object.assign(g.discovery, { complete: false, kind: 'partial', reasons: ['budget'] });
  expect(
    inventory(await collectNpmInventory(g.input, { session: g.session })).coverage,
  ).toMatchObject({ status: 'partial', reasons: ['budget'] });
});

test('uses installed alias slots for direct attribution without collapsing actual package identities', async () => {
  const f = fixture();
  for (const side of ['base', 'head'] as const) {
    const manifest = { dependencies: { alias: 'npm:actual@^1' } };
    f.files[`${side}:package.json`] = manifest;
    lock(f, side).packages = {
      '': manifest,
      'node_modules/alias': {
        ...pkg(side === 'base' ? '1.0.0' : '1.5.0', 'actual'),
        name: 'actual',
      },
    };
  }
  const result = inventory(await collectNpmInventory(f.input, { session: f.session }));
  expect(result.coverage.status).toBe('complete');
  expect(result.changes[0]).toMatchObject({
    role: 'direct',
    directRoles: ['production'],
    to: { name: 'actual', lockPath: 'node_modules/alias' },
  });
  accepted(result);
});

test('different packages occupying a slot are removal/addition records', async () => {
  const f = fixture();
  Object.assign(lock(f, 'head').packages['node_modules/widget'] as object, { name: 'replacement' });
  const result = inventory(await collectNpmInventory(f.input, { session: f.session }));
  expect(result.changes.map((c) => c.kind).sort()).toEqual(['addition', 'removal']);
  expect(result.coverage.reasons).toContain('conflict');
  accepted(result);
});

test.each([
  ['git+https://example.test/repo.git#' + 'd'.repeat(40), 'git'],
  ['file:packages/local', 'path'],
  ['https://example.test/archive.tgz', 'url'],
])('preserves package source %s', async (resolved, kind) => {
  const f = fixture();
  Object.assign(lock(f, 'head').packages['node_modules/widget'] as object, { resolved });
  const result = inventory(await collectNpmInventory(f.input, { session: f.session }));
  expect(result.changes[0].to).toMatchObject({ source: { kind } });
  accepted(result);
});

test('retains N2 metadata and reports unsupported same-version metadata changes', async () => {
  const f = fixture();
  lock(f, 'head').packages['node_modules/widget'] = {
    ...pkg('1.0.0'),
    integrity: 'sha512-new',
    hasInstallScript: true,
    optionalDependencies: { extra: '^1' },
  };
  const result = inventory(await collectNpmInventory(f.input, { session: f.session }));
  expect(result.changes).toEqual([]);
  expect(result.coverage.reasons).toContain('unsupported');
  expect(result.roots[0].head.packages['node_modules/widget']).toMatchObject({
    integrity: 'sha512-new',
    hasInstallScript: true,
    optionalDependencies: { extra: '^1' },
  });
  accepted(result);
});

test('retention overflow preserves a bounded known prefix with explicit budget coverage', async () => {
  const f = fixture();
  for (let i = 0; i < 25; i++)
    lock(f, 'head').packages[`node_modules/child-${i}`] = pkg('1.0.0', `child-${i}`);
  f.input.limits.maxRetainedBytes = 12_000;
  const result = inventory(await collectNpmInventory(f.input, { session: f.session }));
  expect(result.changes.length).toBeGreaterThan(0);
  expect(result.changes.length).toBeLessThan(26);
  expect(result.coverage.reasons).toContain('budget');
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(12_000);
  accepted(result);
});

test('an inventory no change prefix fits names the retained cap with the full inventory size', async () => {
  const f = fixture();
  const full = inventory(await collectNpmInventory(f.input, { session: f.session }));
  const size = Buffer.byteLength(JSON.stringify(full));
  f.input.limits.maxRetainedBytes = 1;
  expect(await collectNpmInventory(f.input, { session: f.session })).toEqual({
    kind: 'unavailable',
    reason: 'budget',
    limit: 'w2.npm.maxRetainedBytes',
    count: size,
  });
});

test('unsupported workspace links and ranged locked versions stay explicit without inventing instances', async () => {
  const f = fixture();
  lock(f, 'head').packages['node_modules/widget'] = { link: true, resolved: 'packages/widget' };
  lock(f, 'head').packages['node_modules/ranged'] = { ...pkg('^1.0.0', 'ranged') };
  const result = inventory(await collectNpmInventory(f.input, { session: f.session }));
  expect(result.changes).toEqual([]);
  expect(result.coverage.reasons).toContain('unsupported');
  expect(result.roots[0].head.packages['node_modules/widget']).toMatchObject({
    instance: null,
    link: 'packages/widget',
  });
  accepted(result);
});

test.each(['permission', 'rate_limit', 'unknown', 'timeout', 'budget'] as const)(
  'comparison failure %s preserves complete file inventory',
  async (why) => {
    const f = fixture();
    const read = f.session.readComparison;
    Object.assign(f.session, {
      readComparison: async () => ({ ...(await read()), kind: 'unavailable', reasons: [why] }),
    });
    const result = inventory(await collectNpmInventory(f.input, { session: f.session }));
    expect(result.coverage.status).toBe('complete');
    expect(result.changes).toHaveLength(1);
    expect(result).toMatchObject({ comparison: { status: 'unavailable', reasons: [why] } });
    expect(
      result.sources.some(
        (s) => s.kind === 'comparison' && s.status === 'unavailable' && s.reasons.includes(why),
      ),
    ).toBe(true);
    expect(f.calls.at(-1)).toBe('comparison');
    accepted(result);
  },
);

test('a comparison discrepancy stays a gap without fabricating an unbacked version', async () => {
  const f = fixture();
  const read = f.session.readComparison;
  Object.assign(f.session, {
    readComparison: async () => ({
      ...(await read()),
      records: [
        {
          change_type: 'added',
          manifest: 'package-lock.json',
          ecosystem: 'npm',
          name: 'omitted',
          version: '2.0.0',
          package_url: 'pkg:npm/omitted@2.0.0',
        },
      ],
    }),
  });
  const result = inventory(await collectNpmInventory(f.input, { session: f.session }));
  expect(result.changes).toHaveLength(1);
  expect(result.coverage.reasons).toContain('conflict');
  expect(result).toMatchObject({ comparison: { status: 'partial', reasons: ['conflict'] } });
  accepted(result);
});

test('known empty and exactly attributable comparison records are independent corroboration', async () => {
  const f = fixture();
  const read = f.session.readComparison;
  Object.assign(f.session, {
    readComparison: async () => ({
      ...(await read()),
      records: [
        {
          change_type: 'added',
          manifest: 'package-lock.json',
          ecosystem: 'npm',
          name: 'widget',
          version: '1.5.0',
          package_url: 'pkg:npm/widget@1.5.0',
        },
      ],
    }),
  });
  const result = inventory(await collectNpmInventory(f.input, { session: f.session }));
  expect(result.coverage.status).toBe('complete');
  expect(result).toMatchObject({ comparison: { status: 'available', recordCount: 1 } });
  expect(result.changes).toHaveLength(1);
  accepted(result);
});

test('rejects sparse arrays with overridden methods without executing them', async () => {
  const f = fixture();
  let invoked = false;
  const roots: string[] = [];
  roots.length = 1;
  Object.defineProperty(roots, 'map', {
    value: () => {
      invoked = true;
      return [];
    },
  });
  f.input.roots = roots;
  expect(await collectNpmInventory(f.input, { session: f.session })).toEqual({ kind: 'invalid' });
  expect(invoked).toBe(false);
  expect(f.calls).toEqual([]);
});

test('does not retain invalid lockfile keys as diagnostic values', async () => {
  const f = fixture();
  lock(f, 'head').packages['https://user:should-not-escape@example.test/path'] = pkg('1.0.0');
  const result = inventory(await collectNpmInventory(f.input, { session: f.session }));
  expect(result.coverage.status).toBe('partial');
  expect(JSON.stringify(result)).not.toContain('should-not-escape');
  accepted(result);
});

test('manifest and lock-root project identity mismatches retain readable changes with a conflict', async () => {
  const f = fixture();
  f.files['head:package.json'] = { name: 'expected', dependencies: { widget: '^1' } };
  lock(f, 'head').packages[''] = { name: 'other', dependencies: { widget: '^1' } };
  const result = inventory(await collectNpmInventory(f.input, { session: f.session }));
  expect(result.changes).toHaveLength(1);
  expect(result.coverage.reasons).toContain('conflict');
  accepted(result);
});

test('inherited object member names are ordinary declarations and installed slots', async () => {
  const f = fixture();
  const base = { dependencies: { widget: '^1', valueOf: '1.0.0' } };
  const head = { dependencies: { widget: '^1', valueOf: '2.0.0', toString: '1.0.0' } };
  f.files['base:package.json'] = base;
  f.files['head:package.json'] = head;
  lock(f, 'base').packages[''] = structuredClone(base);
  lock(f, 'head').packages[''] = structuredClone(head);
  lock(f, 'head').packages['node_modules/hasOwnProperty'] = pkg('1.0.0', 'hasOwnProperty');
  const result = inventory(await collectNpmInventory(f.input, { session: f.session }));
  const declarations = result.changes.filter((c) => 'basis' in c);
  expect(declarations.map((c) => [c.kind, c.to && 'name' in c.to ? c.to.name : null])).toEqual(
    expect.arrayContaining([
      ['addition', 'toString'],
      ['update', 'valueOf'],
    ]),
  );
  expect(declarations).toHaveLength(2);
  expect(declarations.find((c) => c.kind === 'addition')?.from).toBeNull();
  expect(
    result.changes.find((c) => c.to && 'lockPath' in c.to && c.to.name === 'hasOwnProperty'),
  ).toMatchObject({ role: 'transitive' });
  for (const member of [Object.prototype.toString, Object.prototype.valueOf])
    expect(Object.hasOwn(member, 'dependencies')).toBe(false);
  accepted(result);
});

test('reordered comparison records keep sources and gaps identical', async () => {
  const records = [
    ['added', 'alpha', '1.0.0'],
    ['added', 'beta', '1.0.0'],
    ['added', 'omitted', '1.0.0'],
  ].map(([change_type, name, version]) => ({
    change_type,
    manifest: 'package-lock.json',
    ecosystem: 'npm',
    name,
    version,
  }));
  const results = [];
  for (const rows of [records, [...records].reverse()]) {
    const f = fixture();
    lock(f, 'head').packages['node_modules/alpha'] = pkg('1.0.0', 'alpha');
    lock(f, 'head').packages['node_modules/beta'] = pkg('1.0.0', 'beta');
    const read = f.session.readComparison;
    Object.assign(f.session, {
      readComparison: async () => ({ ...(await read()), records: rows }),
    });
    results.push(inventory(await collectNpmInventory(f.input, { session: f.session })));
  }
  expect(results[0].comparison.sourceIds).toHaveLength(2);
  expect(results[1]).toEqual(results[0]);
});

test('comparison discrepancies are scoped to their manifest root', async () => {
  const f = fixture();
  const read = f.session.readComparison;
  Object.assign(f.session, {
    readComparison: async () => ({
      ...(await read()),
      records: [
        {
          change_type: 'added',
          manifest: 'packages/api/package-lock.json',
          ecosystem: 'npm',
          name: 'omitted',
          version: '2.0.0',
        },
      ],
    }),
  });
  const result = inventory(await collectNpmInventory(f.input, { session: f.session }));
  expect(result.gaps).toEqual([
    { root: 'packages/api', side: null, path: null, reason: 'conflict' },
  ]);
});

test('look-alike npm file names do not create candidate roots', async () => {
  const f = fixture();
  f.discovery.files = [
    ...f.discovery.files,
    { path: 'docs/package_json', previousPath: null, status: 'added', blobSha: null },
    { path: 'tools/package-lockXjson', previousPath: null, status: 'added', blobSha: null },
  ];
  const result = inventory(await collectNpmInventory(f.input, { session: f.session }));
  expect(result.roots.map((r) => r.root)).toEqual(['.']);
  expect(result.coverage.status).toBe('complete');
});

test.each([
  ['git+ssh://git@github.com/org/other.git', 'direct'],
  ['git+ssh://git@github.com:org/other.git#v1', 'direct'],
  ['git+https://synthetic-token@example.test/other.git', 'unknown'],
  ['git+ssh://git@x:synthetic@example.test/other.git', 'unknown'],
])('manifest specifier %s leaves the widget role %s', async (other, role) => {
  const f = fixture();
  const manifest = { dependencies: { widget: '^1', other } };
  for (const side of ['base', 'head'] as const) {
    f.files[`${side}:package.json`] = structuredClone(manifest);
    lock(f, side).packages[''] = structuredClone(manifest);
  }
  const result = inventory(await collectNpmInventory(f.input, { session: f.session }));
  expect(result.changes.find((c) => !('basis' in c))).toMatchObject({ role });
  expect(JSON.stringify(result)).not.toContain('synthetic');
  if (role === 'direct') expect(result.coverage.status).toBe('complete');
  else expect(result.gaps.map((g) => g.reason)).toContain('malformed');
  accepted(result);
});

test('counts the input envelope as depth 1 like parsed files', async () => {
  const f = fixture();
  f.input.limits.maxJsonDepth = 2;
  expect(await collectNpmInventory(f.input, { session: f.session })).toEqual({ kind: 'invalid' });
  expect(f.calls).toEqual([]);
  const g = fixture();
  g.input.limits.maxJsonDepth = 3;
  expect(await collectNpmInventory(g.input, { session: g.session })).not.toEqual({
    kind: 'invalid',
  });
});

test('ambiguous comparison rows stay unattributed without an inventory gap', async () => {
  const f = fixture();
  for (const parent of ['a', 'b'])
    lock(f, 'head').packages[`node_modules/${parent}/node_modules/x`] = pkg('1.0.0', 'x');
  const read = f.session.readComparison;
  Object.assign(f.session, {
    readComparison: async () => ({
      ...(await read()),
      records: [
        {
          change_type: 'added',
          manifest: 'package-lock.json',
          ecosystem: 'npm',
          name: 'x',
          version: '1.0.0',
        },
      ],
    }),
  });
  const result = inventory(await collectNpmInventory(f.input, { session: f.session }));
  expect(result.coverage.status).toBe('complete');
  expect(result.gaps).toEqual([]);
  expect(result.comparison).toMatchObject({
    status: 'partial',
    reasons: ['conflict'],
    sourceIds: [],
  });
  expect(result.sources.filter((s) => s.kind === 'comparison')).toEqual([]);
  accepted(result);
});

/** A row as GitHub's dependency comparison writes it; a removed row's link has no version. */
function comparisonRow(change: 'added' | 'removed', name: string, version: string, link?: string) {
  const purl = `pkg:npm/${name.replaceAll('@', '%40')}`;
  return {
    change_type: change,
    manifest: 'package-lock.json',
    ecosystem: 'npm',
    name,
    version,
    package_url: link ?? (change === 'added' ? `${purl}@${version}` : purl),
  };
}
async function withRows(f: ReturnType<typeof fixture>, records: Record<string, unknown>[]) {
  const read = f.session.readComparison;
  Object.assign(f.session, { readComparison: async () => ({ ...(await read()), records }) });
  return inventory(await collectNpmInventory(f.input, { session: f.session }));
}

test("GitHub's removed rows, whose links have no version, corroborate the base side", async () => {
  const f = fixture();
  for (const side of ['base', 'head'] as const)
    lock(f, side).packages['node_modules/@scope/tool'] = pkg(
      side === 'base' ? '2.0.0' : '2.1.0',
      '@scope/tool',
    );
  const result = await withRows(f, [
    comparisonRow('removed', 'widget', '1.0.0'),
    comparisonRow('added', 'widget', '1.5.0'),
    comparisonRow('removed', '@scope/tool', '2.0.0'),
    comparisonRow('added', '@scope/tool', '2.1.0'),
  ]);
  expect(result.coverage).toMatchObject({ status: 'complete', reasons: [] });
  expect(result.gaps).toEqual([]);
  expect(result.comparison).toMatchObject({ status: 'available', reasons: [], recordCount: 4 });
  expect(result.comparison.sourceIds).toHaveLength(4);
  accepted(result);
});

test.each([
  ['a removed row linking another package', 'removed', '1.0.0', 'pkg:npm/other'],
  ['a removed row linking another version', 'removed', '1.0.0', 'pkg:npm/widget@9.9.9'],
  ['a removed row with an empty version', 'removed', '1.0.0', 'pkg:npm/widget@'],
  ['an added row whose link has no version', 'added', '1.5.0', 'pkg:npm/widget'],
  ['a removed row for a version not in the lockfile', 'removed', '1.0.1', 'pkg:npm/widget'],
] as const)('%s is still a conflict', async (_name, change, version, link) => {
  const result = await withRows(fixture(), [comparisonRow(change, 'widget', version, link)]);
  expect(result.gaps).toEqual([{ root: '.', side: null, path: null, reason: 'conflict' }]);
  expect(result.coverage.reasons).toContain('conflict');
  expect(result.comparison.sourceIds).toEqual([]);
});

/** Installs `real` in the slot of `widget`, as npm writes an alias in the lockfile. */
function aliased() {
  const f = fixture();
  for (const side of ['base', 'head'] as const) {
    const manifest = { dependencies: { widget: 'npm:real@^1' } };
    f.files[`${side}:package.json`] = structuredClone(manifest);
    lock(f, side).packages[''] = structuredClone(manifest);
    lock(f, side).packages['node_modules/widget'] = {
      ...pkg(side === 'base' ? '1.0.0' : '1.5.0', 'real'),
      name: 'real',
    };
  }
  return f;
}

test('rows that name an aliased package by its alias stay unattributed without a gap', async () => {
  const result = await withRows(aliased(), [
    comparisonRow('removed', 'widget', '1.0.0'),
    comparisonRow('added', 'widget', '1.5.0'),
  ]);
  expect(result.coverage).toMatchObject({ status: 'complete', reasons: [] });
  expect(result.gaps).toEqual([]);
  // The rows link a different package, `widget`, so they corroborate nothing about `real`.
  expect(result.comparison).toMatchObject({
    status: 'partial',
    reasons: ['conflict'],
    sourceIds: [],
  });
  expect(result.sources.filter((s) => s.kind === 'comparison')).toEqual([]);
  accepted(result);
});

test.each([
  ['version', { version: '1.6.0' }],
  ['name', { name: 'gadget', package_url: 'pkg:npm/gadget@1.5.0' }],
  ['name, cut short', { name: 'idget', package_url: 'pkg:npm/idget@1.5.0' }],
  ['linked package', { package_url: 'pkg:npm/real@1.5.0' }],
  ['linked version', { package_url: 'pkg:npm/widget@9.9.9' }],
  ['manifest root', { manifest: 'nested/package-lock.json' }],
  ['side', { change_type: 'removed' }],
])("an alias row with another %s than the lockfile's is a conflict", async (_name, changed) => {
  const row = { ...comparisonRow('added', 'widget', '1.5.0'), ...changed };
  const result = await withRows(aliased(), [row]);
  expect(result.gaps).toMatchObject([{ reason: 'conflict' }]);
  expect(result.comparison.sourceIds).toEqual([]);
});

test('an alias row is unsupported when any install of the alias is not from the registry', async () => {
  const f = aliased();
  for (const parent of ['a', 'z'])
    lock(f, 'head').packages[`node_modules/${parent}/node_modules/widget`] = {
      ...pkg('1.5.0', 'real'),
      name: 'real',
      ...(parent === 'a'
        ? { resolved: 'git+https://example.test/real.git#' + 'a'.repeat(40) }
        : {}),
    };
  const row = comparisonRow('added', 'widget', '1.5.0');
  const plain = await withRows(f, []);
  const result = await withRows(f, [row]);
  expect(result.comparison).toMatchObject({ reasons: ['unsupported'], sourceIds: [] });
  expect(result.gaps).toHaveLength(plain.gaps.length + 1);
});

const fromGit = `git+https://example.test/x.git#${'a'.repeat(40)}`;
/** Installs each named package at 1.5.0 in its head slot, from the registry unless told otherwise. */
async function rowFor(name: string, slots: Record<string, { name: string; resolved?: string }>) {
  const f = fixture();
  for (const [slot, install] of Object.entries(slots))
    lock(f, 'head').packages[`node_modules/${slot}`] = {
      ...pkg('1.5.0', install.name),
      ...install,
    };
  const before = await withRows(f, []);
  const result = await withRows(f, [comparisonRow('added', name, '1.5.0')]);
  const source = result.sources.find((s) => s.kind === 'comparison');
  const change = result.changes.find((c) => c.id === source?.memberIds[0]);
  return {
    gaps: result.gaps.length - before.gaps.length,
    reasons: result.comparison.reasons,
    supports: (change?.to as { lockPath?: string } | undefined)?.lockPath ?? null,
  };
}
test.each([
  [
    'a genuine install beside an alias of the same slot name',
    'tool',
    { tool: { name: 'real' }, 'a/node_modules/tool': { name: 'tool' } },
    { gaps: 0, reasons: [], supports: 'node_modules/a/node_modules/tool' },
  ],
  [
    'a genuine install beside a git alias of the same slot name',
    'tool',
    { tool: { name: 'real', resolved: fromGit }, 'a/node_modules/tool': { name: 'tool' } },
    { gaps: 0, reasons: [], supports: 'node_modules/a/node_modules/tool' },
  ],
  [
    'a package also installed under an alias',
    'tool',
    { tool: { name: 'tool' }, 'tool-cjs': { name: 'tool' } },
    { gaps: 0, reasons: [], supports: 'node_modules/tool' },
  ],
  [
    'an alias, with the named package only in another slot',
    'tool',
    { tool: { name: 'real' }, other: { name: 'tool' } },
    { gaps: 0, reasons: ['conflict'], supports: null },
  ],
  [
    'a package installed only under an alias',
    'tool',
    { other: { name: 'tool' } },
    { gaps: 0, reasons: [], supports: 'node_modules/other' },
  ],
  [
    'a scoped alias',
    '@s/tool',
    { '@s/tool': { name: 'real' } },
    { gaps: 0, reasons: ['conflict'], supports: null },
  ],
  [
    "a scoped alias's bare name",
    'tool',
    { '@s/tool': { name: 'real' } },
    { gaps: 1, reasons: ['conflict'], supports: null },
  ],
  [
    'an install from another registry host',
    'tool',
    { tool: { name: 'tool', resolved: 'https://registry.yarnpkg.com/tool/-/tool-1.5.0.tgz' } },
    { gaps: 1, reasons: ['unsupported'], supports: null },
  ],
  [
    'duplicate installs, one from git',
    'tool',
    {
      'a/node_modules/tool': { name: 'tool' },
      'b/node_modules/tool': { name: 'tool', resolved: fromGit },
    },
    { gaps: 1, reasons: ['unsupported'], supports: null },
  ],
] as const)('a comparison row for %s', async (_name, name, slots, expected) => {
  expect(await rowFor(name, slots)).toEqual(expected);
});

test('a row for a package that is not from the registry is unsupported', async () => {
  const f = fixture();
  Object.assign(lock(f, 'head').packages['node_modules/widget'] as object, {
    resolved: 'git+https://example.test/widget.git#' + 'a'.repeat(40),
  });
  const result = await withRows(f, [comparisonRow('added', 'widget', '1.5.0')]);
  expect(result.comparison).toMatchObject({ reasons: ['unsupported'], sourceIds: [] });
});

test('a row for duplicate installs that links another package is a conflict', async () => {
  const f = fixture();
  for (const parent of ['a', 'b'])
    lock(f, 'head').packages[`node_modules/${parent}/node_modules/x`] = pkg('1.0.0', 'x');
  const result = await withRows(f, [comparisonRow('added', 'x', '1.0.0', 'pkg:npm/y@1.0.0')]);
  expect(result.gaps).toMatchObject([{ reason: 'conflict' }]);
});

function jsonEntries(value: unknown): number {
  if (!value || typeof value !== 'object') return 0;
  const children = Object.values(value);
  return children.length + children.reduce<number>((n, child) => n + jsonEntries(child), 0);
}
function withBudget(maxFileBytes: number) {
  const f = fixture();
  f.input.limits.maxFileBytes = maxFileBytes;
  return f;
}
test('the file byte cap admits a lockfile of exactly the registered size and refuses one byte more', async () => {
  const cap = limit('w2.npm.maxFileBytes');
  const sized = (bytes: number) => {
    const f = withBudget(cap);
    const text = JSON.stringify(lock(f, 'head'));
    f.files['head:package-lock.json'] = new TextEncoder().encode(
      text + ' '.repeat(bytes - text.length),
    );
    return f;
  };
  const atLimit = sized(cap);
  const kept = inventory(await collectNpmInventory(atLimit.input, { session: atLimit.session }));
  expect(kept.coverage.status).toBe('complete');
  const over = sized(cap + 1);
  const refused = await collectNpmInventory(over.input, { session: over.session });
  expect(refused).toMatchObject({ coverage: { reasons: expect.arrayContaining(['budget']) } });
  expect(refused).not.toMatchObject({ coverage: { status: 'complete' } });
});

test('the cumulative JSON entry cap admits exactly the registered count and refuses one more', async () => {
  const cap = limit('w2.npm.maxJsonEntries');
  const padded = (extra: number) => {
    const f = fixture();
    // The cap is the CPU harm point (L11, 2026-11-28), above what one file at the byte cap can
    // hold, so the file cap is lifted to reach it: each padding entry takes 2 bytes.
    f.input.limits.maxFileBytes = 4 * cap;
    f.input.limits.maxJsonEntries = cap;
    const others = ['base:package.json', 'head:package.json', 'base:package-lock.json'].reduce(
      (n, key) => n + jsonEntries(f.files[key]),
      0,
    );
    const head = lock(f, 'head');
    // The padding key adds one entry to the root object, then each array element adds one.
    const used = others + jsonEntries(head) + 1;
    (head as Record<string, unknown>).padding = Array.from({ length: cap - used + extra }, () => 0);
    return f;
  };
  const atLimit = padded(0);
  const kept = inventory(await collectNpmInventory(atLimit.input, { session: atLimit.session }));
  expect(kept.coverage.status).toBe('complete');
  const over = padded(1);
  const refused = inventory(await collectNpmInventory(over.input, { session: over.session }));
  expect(refused.coverage.status).not.toBe('complete');
  expect(refused.coverage.reasons).toContain('budget');
}, 60_000);

test('the changed npm root cap reads exactly the registered number of roots and records a budget gap for the rest', async () => {
  const cap = limit('w2.npm.maxRoots');
  const withRoots = (count: number) => {
    const f = fixture();
    const roots = Array.from({ length: count }, (_, i) => `r${String(i).padStart(2, '0')}`);
    f.discovery.files = roots.map((root) => ({
      path: `${root}/package-lock.json`,
      previousPath: null,
      status: 'modified',
      blobSha: null,
    }));
    return { f, roots };
  };
  const atLimit = withRoots(cap);
  const kept = inventory(
    await collectNpmInventory(atLimit.f.input, { session: atLimit.f.session }),
  );
  expect(atLimit.f.calls).toContain(`head:${atLimit.roots[cap - 1]}/package-lock.json`);
  expect(kept.gaps.some((g) => g.root === '.' && g.reason === 'budget')).toBe(false);
  const over = withRoots(cap + 1);
  const trimmed = inventory(await collectNpmInventory(over.f.input, { session: over.f.session }));
  expect(over.f.calls).toContain(`head:${over.roots[cap - 1]}/package-lock.json`);
  expect(over.f.calls).not.toContain(`head:${over.roots[cap]}/package-lock.json`);
  expect(trimmed.gaps).toContainEqual({ root: '.', side: null, path: null, reason: 'budget' });
});

test('the retained inventory cap keeps a whole inventory at its exact serialized size and trims one byte under it', async () => {
  const withChildren = () => {
    const f = fixture();
    for (let i = 0; i < 25; i++)
      lock(f, 'head').packages[`node_modules/child-${i}`] = pkg('1.0.0', `child-${i}`);
    return f;
  };
  const whole = withChildren();
  const full = inventory(await collectNpmInventory(whole.input, { session: whole.session }));
  const size = Buffer.byteLength(JSON.stringify(full));
  expect(size).toBeLessThanOrEqual(limit('w2.npm.maxRetainedBytes'));
  const exact = withChildren();
  exact.input.limits.maxRetainedBytes = size;
  const kept = inventory(await collectNpmInventory(exact.input, { session: exact.session }));
  expect(kept.changes).toHaveLength(full.changes.length);
  expect(kept.coverage.reasons).not.toContain('budget');
  const tight = withChildren();
  tight.input.limits.maxRetainedBytes = size - 1;
  const trimmed = inventory(await collectNpmInventory(tight.input, { session: tight.session }));
  expect(trimmed.changes.length).toBeLessThanOrEqual(full.changes.length);
  expect(trimmed.coverage.status).not.toBe('complete');
  expect(trimmed.coverage.reasons).toContain('budget');
  expect(Buffer.byteLength(JSON.stringify(trimmed))).toBeLessThanOrEqual(size - 1);
});

// Test 1 (SPEC-limit-register Verification, Amended L12): the collector hands the reader the run's
// npm limits (src/collection.ts), so a setting below the default stops it there with budget.
test('limits.coverage.npmRoots below its default: roots past the setting are not read and a budget gap is recorded', async () => {
  const cap = 5;
  expect(cap).toBeLessThan(limit('w2.npm.maxRoots'));
  await atSettings({ 'limits.coverage.npmRoots': cap }, async () => {
    const f = fixture();
    f.input.limits = { ...f.input.limits, maxRoots: w2EvidenceLimits().npm.maxRoots };
    const roots = Array.from({ length: cap + 1 }, (_, i) => `r${String(i).padStart(2, '0')}`);
    f.discovery.files = roots.map((root) => ({
      path: `${root}/package-lock.json`,
      previousPath: null,
      status: 'modified',
      blobSha: null,
    }));
    const trimmed = inventory(await collectNpmInventory(f.input, { session: f.session }));
    expect(f.calls).toContain(`head:${roots[cap - 1]}/package-lock.json`);
    expect(f.calls).not.toContain(`head:${roots[cap]}/package-lock.json`);
    expect(trimmed.gaps).toContainEqual({ root: '.', side: null, path: null, reason: 'budget' });
  });
});

test('limits.evidenceBytes.npmRetained below its default: the inventory is trimmed to the setting with budget', async () => {
  const withChildren = () => {
    const f = fixture();
    for (let i = 0; i < 25; i++)
      lock(f, 'head').packages[`node_modules/child-${i}`] = pkg('1.0.0', `child-${i}`);
    return f;
  };
  const whole = withChildren();
  const size = Buffer.byteLength(
    JSON.stringify(inventory(await collectNpmInventory(whole.input, { session: whole.session }))),
  );
  expect(size - 1).toBeLessThan(limit('w2.npm.maxRetainedBytes'));
  await atSettings({ 'limits.evidenceBytes.npmRetained': size - 1 }, async () => {
    const tight = withChildren();
    tight.input.limits.maxRetainedBytes = w2EvidenceLimits().npm.maxRetainedBytes;
    const trimmed = inventory(await collectNpmInventory(tight.input, { session: tight.session }));
    expect(trimmed.coverage.reasons).toContain('budget');
    expect(Buffer.byteLength(JSON.stringify(trimmed))).toBeLessThanOrEqual(size - 1);
  });
});

test('each root names every package its overrides mention, on either side and at any depth', async () => {
  const f = fixture();
  Object.assign(f.files['base:package.json'] as object, {
    overrides: { removed: '1.0.0', '@scope/pkg@^2': '2.1.0', nick: 'npm:real@1.0.0' },
  });
  Object.assign(f.files['head:package.json'] as object, {
    overrides: { parent: { '.': '3.0.0', 'nested@<4': { deep: '1.0.0' } }, './path': '1.0.0' },
  });
  const [root] = inventory(await collectNpmInventory(f.input, { session: f.session })).roots;
  expect(root.overridden).toEqual(['@scope/pkg', 'deep', 'nested', 'nick', 'parent', 'removed']);
});

test('a root without overrides names no overridden package', async () => {
  const f = fixture();
  const [root] = inventory(await collectNpmInventory(f.input, { session: f.session })).roots;
  expect(root.overridden).toEqual([]);
});

/** The inventory of one root whose manifests have these extra fields. */
async function withManifests(base: object, head: object) {
  const f = fixture();
  Object.assign(f.files['base:package.json'] as object, base);
  Object.assign(f.files['head:package.json'] as object, head);
  // The lockfile's root entry repeats the declarations, and never `overrides`.
  for (const side of ['base', 'head'] as const) {
    const declared = { ...(f.files[`${side}:package.json`] as Record<string, unknown>) };
    delete declared.overrides;
    lock(f, side).packages[''] = declared;
  }
  return inventory(await collectNpmInventory(f.input, { session: f.session }));
}
const manifestGap = (side: 'base' | 'head') => ({
  root: '.',
  side,
  path: 'package.json',
  reason: 'unsupported',
});
const nestedOverrides = {
  'parent@^1': { '.': '1.2.0', a: '1.0.0', b: { c: 'npm:d@1.0.0' } },
  e: '',
};

test.each([
  ['nested', nestedOverrides],
  ['empty', {}],
])('unchanged %s overrides leave npm coverage complete', async (_, overrides) => {
  const result = await withManifests({ overrides }, { overrides: structuredClone(overrides) });
  expect(result.gaps).toEqual([]);
  expect(result.coverage).toMatchObject({ status: 'complete', reasons: [] });
  accepted(result);
});

test.each<[string, unknown, unknown]>([
  ['a changed value', { a: '1.0.0' }, { a: '2.0.0' }],
  ['a changed key order', { a: '1.0.0', b: '1.0.0' }, { b: '1.0.0', a: '1.0.0' }],
  [
    'a changed nested key order',
    { p: { a: '1.0.0', b: '1.0.0' } },
    { p: { b: '1.0.0', a: '1.0.0' } },
  ],
  ['an added field', undefined, { a: '1.0.0' }],
  ['a removed field', { a: '1.0.0' }, undefined],
  ['a string value', '1.0.0', '1.0.0'],
  ['a null value', null, null],
  ['a list value', [], []],
  ['a key without a package name', { './path': '1.0.0' }, { './path': '1.0.0' }],
  ['a nested key without a package name', { a: { '': '1.0.0' } }, { a: { '': '1.0.0' } }],
  ['a nested null', { a: { b: null } }, { a: { b: null } }],
  ['a nested number', { a: 1 }, { a: 1 }],
])('overrides with %s keep the gap', async (_, base, head) => {
  const side = (overrides: unknown) => (overrides === undefined ? {} : { overrides });
  const result = await withManifests(side(base), side(head));
  expect(result.gaps).toEqual([
    ...(base === undefined ? [] : [manifestGap('base')]),
    ...(head === undefined ? [] : [manifestGap('head')]),
  ]);
  expect(result.coverage.status).toBe('partial');
});

test.each<[string, object, object, boolean]>([
  ['an unchanged entry', {}, {}, true],
  ['a changed entry', { dependencies: { widget: '^1.1' } }, {}, false],
  ['an entry added in another section', { devDependencies: { widget: '^1' } }, {}, false],
  ['an entry neither side declares', { dependencies: {} }, { dependencies: {} }, false],
])('a $name override with %s', async (_, base, head, complete) => {
  for (const overrides of [{ a: '$widget' }, { a: { '.': '1.0.0', b: '$widget' } }]) {
    const result = await withManifests({ overrides, ...base }, { overrides, ...head });
    expect(result.gaps).toEqual(complete ? [] : [manifestGap('base'), manifestGap('head')]);
  }
});

test.each(['toString', 'constructor', '__proto__'])(
  'a $name override naming the undeclared %s keeps the gap',
  async (name) => {
    const manifest = { overrides: { a: '$' + name } };
    const result = await withManifests(manifest, manifest);
    expect(result.gaps).toEqual([manifestGap('base'), manifestGap('head')]);
  },
);

test.each(['base', 'head'] as const)(
  'overrides keep their own gap when the %s manifest cannot be read',
  async (unreadable) => {
    const f = fixture();
    const readable = unreadable === 'base' ? 'head' : 'base';
    f.files[`${unreadable}:package.json`] = new TextEncoder().encode('{');
    Object.assign(f.files[`${readable}:package.json`] as object, { overrides: { a: '1.0.0' } });
    const result = inventory(await collectNpmInventory(f.input, { session: f.session }));
    expect(result.gaps).toContainEqual(manifestGap(readable));
    expect(result.gaps).toContainEqual({ ...manifestGap(unreadable), reason: 'malformed' });
  },
);

test('an added root with overrides keeps the gap', async () => {
  const f = fixture();
  delete f.files['base:package.json'];
  delete f.files['base:package-lock.json'];
  Object.assign(f.files['head:package.json'] as object, { overrides: { a: '1.0.0' } });
  const result = inventory(await collectNpmInventory(f.input, { session: f.session }));
  expect(result.gaps).toEqual([manifestGap('head')]);
});

test.each(['workspaces', 'peerDependenciesMeta', 'bundleDependencies', 'bundledDependencies'])(
  '%s keeps its gap beside unchanged overrides',
  async (field) => {
    const manifest = {
      overrides: { a: '1.0.0' },
      [field]: field === 'peerDependenciesMeta' ? {} : [],
    };
    const result = await withManifests(manifest, manifest);
    expect(result.gaps).toEqual([manifestGap('base'), manifestGap('head')]);
  },
);
