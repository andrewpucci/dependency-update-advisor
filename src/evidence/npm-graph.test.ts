import { expect, test } from 'vite-plus/test';
import { collectNpmInventory } from './npm.js';
import { validateReviewPacket } from '../schema.js';
import { formDecisionUnits } from '../units.js';
import type { GithubReadSession } from '../github-read.js';
import { npmScenario } from '../../tests/parity/npm-inventory.js';
import { proveNpmRelationships, enrichNpmEvidence } from './npm-graph.js';
import { limit as registerLimit } from '../limits.js';
import { answeredCase } from '../required-evidence.js';
import { w2EvidenceLimits } from '../collection.js';
import { atSettings } from '../../tests/support/settings.js';

const limits = { maxGraphWork: 100_000, maxRetainedBytes: 2_000_000 };
const pkg = (version: string, extra = {}) => ({
  version,
  integrity: 'sha512-' + Buffer.alloc(64, 7).toString('base64'),
  resolved: `https://registry.npmjs.org/fixture/-/fixture-${version}.tgz`,
  ...extra,
});
async function graphFixture(
  head: Record<string, unknown> = {},
  base: Record<string, unknown> = {},
  dependencies: Record<string, string> = { anchor: '^1' },
  baseDependencies = dependencies,
  root = '.',
) {
  const { binding } = npmScenario();
  const packages = (side: 'base' | 'head') => ({
    '': { dependencies: side === 'base' ? baseDependencies : dependencies },
    'node_modules/anchor': pkg(side === 'base' ? '1.0.0' : '1.1.0', {
      dependencies: { child: '^1' },
    }),
    'node_modules/child': pkg(side === 'base' ? '1.0.0' : '1.1.0'),
    ...(side === 'head' ? head : base),
  });
  const session: GithubReadSession = {
    discoverFiles: async () => ({
      kind: 'available',
      binding,
      complete: true,
      reasons: [],
      files: [
        {
          path: (root === '.' ? '' : root + '/') + 'package-lock.json',
          previousPath: null,
          status: 'modified',
          blobSha: null,
        },
      ],
    }),
    readFile: async (value) => {
      const { side, path } = value as { side: 'base' | 'head'; path: string };
      return {
        kind: 'available',
        side,
        path,
        repository: binding.repository,
        commitSha: side === 'base' ? binding.baseSha : binding.headSha,
        blobSha: 'e'.repeat(40),
        bytes: Buffer.from(
          JSON.stringify(
            path.endsWith('package.json')
              ? { dependencies: side === 'base' ? baseDependencies : dependencies }
              : {
                  lockfileVersion: 3,
                  packages: packages(side),
                },
          ),
        ),
      };
    },
    readComparison: async () => ({
      kind: 'available',
      repository: binding.repository,
      headRepository: binding.headRepository,
      baseSha: binding.baseSha,
      headSha: binding.headSha,
      mergeBaseSha: binding.mergeBaseSha,
      reasons: [],
      records: [],
    }),
    close: () => {},
  };
  const inventory = await collectNpmInventory(
    {
      binding,
      roots: [root],
      configRevision: { repository: binding.repository, sha: 'c'.repeat(40) },
      limits: {
        maxFileBytes: 500_000,
        maxJsonEntries: 100_000,
        maxJsonDepth: 32,
        maxRoots: 10,
        maxRetainedBytes: 2_000_000,
      },
    },
    { session },
  );
  if (inventory.kind !== 'inventory') throw new Error('expected inventory');
  return { inventory, binding, limits };
}

test('proves the exact changed head instance without mutating N1 inventory', async () => {
  const input = await graphFixture();
  const before = structuredClone(input.inventory);
  const result = proveNpmRelationships(input);
  expect(result.kind).toBe('inventory');
  if (result.kind !== 'inventory') throw new Error('expected graph');
  const anchor = input.inventory.changes.find((c) => c.role === 'direct')!;
  const child = input.inventory.changes.find((c) => c.role === 'transitive')!;
  expect(result.relationships).toEqual([
    {
      fromId: anchor.id,
      toId: child.id,
      ecosystem: 'npm',
      side: 'head',
      sourceId: anchor.to!.sourceId,
      path: [anchor.to, child.to],
    },
  ]);
  expect(result.changes).toEqual(input.inventory.changes);
  expect(input.inventory).toEqual(before);
  expect(Object.isFrozen(result.relationships[0].path)).toBe(true);
});

test.each(['invalid', 'obsolete'] as const)('preserves the N1 %s outcome', (kind) => {
  const { binding } = npmScenario();
  expect(proveNpmRelationships({ binding, inventory: { kind }, limits })).toEqual({ kind });
});

test('rejects revision disagreement and invalid limits without useful evidence', async () => {
  const input = await graphFixture();
  expect(
    proveNpmRelationships({ ...input, binding: { ...input.binding, baseSha: 'd'.repeat(40) } }),
  ).toEqual({ kind: 'invalid' });
  expect(proveNpmRelationships({ ...input, limits: { ...limits, maxGraphWork: 0 } })).toEqual({
    kind: 'invalid',
  });
});

test('includes unchanged intermediate packages in a head proof', async () => {
  const shared = { 'node_modules/middle': pkg('1.0.0', { dependencies: { child: '^1' } }) };
  const input = await graphFixture(
    {
      ...shared,
      'node_modules/anchor': pkg('1.1.0', { dependencies: { middle: '^1' } }),
    },
    {
      ...shared,
      'node_modules/anchor': pkg('1.0.0', { dependencies: { middle: '^1' } }),
    },
  );
  const result = proveNpmRelationships(input);
  expect(result.kind).toBe('inventory');
  if (result.kind !== 'inventory') throw new Error('expected graph');
  expect(result.relationships[0].path.map((p) => p.lockPath)).toEqual([
    'node_modules/anchor',
    'node_modules/middle',
    'node_modules/child',
  ]);
});

test('uses only the base lockfile to prove a removed transitive instance', async () => {
  const input = await graphFixture({ 'node_modules/child': undefined });
  const result = proveNpmRelationships(input);
  expect(result.kind).toBe('inventory');
  if (result.kind !== 'inventory') throw new Error('expected graph');
  expect(result.relationships).toMatchObject([
    {
      side: 'base',
      path: [
        { name: 'anchor', version: '1.0.0' },
        { name: 'child', version: '1.0.0' },
      ],
    },
  ]);
});

test('partial inventory and missing snapshots never prove an absent relationship', async () => {
  const input = await graphFixture();
  for (const inventory of [
    { ...input.inventory, coverage: { ...input.inventory.coverage, status: 'partial' } },
    { ...input.inventory, roots: [] },
  ]) {
    const result = proveNpmRelationships({ ...input, inventory });
    expect(result.kind).toBe('inventory');
    if (result.kind === 'inventory') {
      expect(result.relationships).toEqual([]);
      expect(result.changes).toEqual(inventory.changes);
    }
  }
  expect(
    proveNpmRelationships({ ...input, inventory: { kind: 'unavailable', reason: 'permission' } }),
  ).toEqual({ kind: 'unavailable', reason: 'permission' });
  // A work stop names the graph's work cap with the work it spent, one unit past the cap (#469).
  expect(proveNpmRelationships({ ...input, limits: { ...limits, maxGraphWork: 1 } })).toEqual({
    kind: 'unavailable',
    reason: 'budget',
    limit: 'w2.graph.maxGraphWork',
    count: 2,
  });
});

test('proves installed optional edges with optional-map precedence', async () => {
  const input = await graphFixture({
    'node_modules/anchor': pkg('1.1.0', {
      dependencies: { child: 'git+https://example.com/unsupported' },
      optionalDependencies: { child: '^1', absent: '^1' },
    }),
  });
  const result = proveNpmRelationships(input);
  expect(result.kind).toBe('inventory');
  if (result.kind !== 'inventory') throw new Error('expected graph');
  expect(result.relationships).toHaveLength(1);
  const optionalOnly = await graphFixture({
    'node_modules/anchor': pkg('1.1.0', {
      optionalDependencies: { child: '^1' },
    }),
  });
  const graph = proveNpmRelationships(optionalOnly);
  expect(graph.kind === 'inventory' && graph.relationships).toHaveLength(1);
});

test('never accepts unsupported edge specifiers merely because a same-name slot exists', async () => {
  for (const spec of [
    'git+https://example.com/child',
    'file:../child',
    'workspace:*',
    'https://example.com/child.tgz',
  ]) {
    const input = await graphFixture({
      'node_modules/anchor': pkg('1.1.0', { dependencies: { child: spec } }),
    });
    const result = proveNpmRelationships(input);
    expect(result.kind === 'inventory' && result.relationships).toEqual([]);
  }
});

test('nearest nested duplicate shadows a farther changed package', async () => {
  const nested = { 'node_modules/anchor/node_modules/child': pkg('1.0.0') };
  const input = await graphFixture(nested, nested);
  const result = proveNpmRelationships(input);
  expect(result.kind === 'inventory' && result.relationships).toEqual([]);
});

test('scoped enclosing slots look up hoisted packages without treating scope as a parent', async () => {
  const extra = {
    'node_modules/anchor/node_modules/@s/middle': pkg('1.0.0', { dependencies: { child: '^1' } }),
  };
  const input = await graphFixture(
    { ...extra, 'node_modules/anchor': pkg('1.1.0', { dependencies: { '@s/middle': '^1' } }) },
    { ...extra, 'node_modules/anchor': pkg('1.0.0', { dependencies: { '@s/middle': '^1' } }) },
  );
  const result = proveNpmRelationships(input);
  expect(result.kind).toBe('inventory');
  if (result.kind !== 'inventory') throw new Error('expected graph');
  expect(result.relationships[0].path.map((p) => p.lockPath)).toEqual([
    'node_modules/anchor',
    'node_modules/anchor/node_modules/@s/middle',
    'node_modules/child',
  ]);
});

test('alias edges require the exact established target identity', async () => {
  for (const targetName of ['real-child', 'wrong-child']) {
    const input = await graphFixture(
      {
        'node_modules/anchor': pkg('1.1.0', { dependencies: { child: 'npm:real-child@^1' } }),
        'node_modules/child': pkg('1.1.0', { name: targetName }),
      },
      { 'node_modules/child': pkg('1.0.0', { name: targetName }) },
    );
    const result = proveNpmRelationships(input);
    expect(result.kind === 'inventory' && result.relationships.length).toBe(
      targetName === 'real-child' ? 1 : 0,
    );
  }
});

test('cycles and diamonds choose one shortest canonical path under input permutations', async () => {
  const extra = {
    'node_modules/left': pkg('1.0.0', { dependencies: { child: '^1', anchor: '^1' } }),
    'node_modules/right': pkg('1.0.0', { dependencies: { child: '^1' } }),
  };
  const input = await graphFixture(
    {
      ...extra,
      'node_modules/anchor': pkg('1.1.0', { dependencies: { right: '^1', left: '^1' } }),
    },
    {
      ...extra,
      'node_modules/anchor': pkg('1.0.0', { dependencies: { right: '^1', left: '^1' } }),
    },
  );
  const result = proveNpmRelationships(input);
  expect(result.kind).toBe('inventory');
  if (result.kind !== 'inventory') throw new Error('expected graph');
  expect(result.relationships[0].path.map((p) => p.name)).toEqual(['anchor', 'left', 'child']);
  const reordered = {
    ...input,
    inventory: {
      ...input.inventory,
      roots: input.inventory.roots.map((root) => ({
        ...root,
        base: {
          ...root.base,
          packages: Object.fromEntries(Object.entries(root.base.packages).reverse()),
        },
        head: {
          ...root.head,
          packages: Object.fromEntries(Object.entries(root.head.packages).reverse()),
        },
      })),
    },
  };
  const reversed = proveNpmRelationships(reordered);
  expect(reversed.kind === 'inventory' && reversed.relationships).toEqual(result.relationships);
});

test('an unresolved nearer lookup position blocks a farther proven slot', async () => {
  const input = await graphFixture();
  const roots = input.inventory.roots.map((root) => ({
    ...root,
    head: {
      ...root.head,
      unresolvedPaths: ['node_modules/anchor/node_modules/child'],
    },
  }));
  const result = proveNpmRelationships({ ...input, inventory: { ...input.inventory, roots } });
  expect(result.kind === 'inventory' && result.relationships).toEqual([]);
});

test('sharing with an unchanged direct parent stays attributable without blocking the single changed anchor', async () => {
  const other = { 'node_modules/other': pkg('1.0.0', { dependencies: { child: '^1' } }) };
  const input = await graphFixture(other, other, { anchor: '^1', other: '^1' });
  const graph = proveNpmRelationships(input);
  expect(graph.kind).toBe('inventory');
  if (graph.kind !== 'inventory') throw new Error('expected graph');
  expect(graph.relationships).toHaveLength(1);
  expect(graph.findings).toContainEqual(
    expect.objectContaining({
      kind: 'informational',
      detail: expect.stringContaining('unchanged direct'),
      rationale: 'Not shown to come from only one direct dependency.',
    }),
  );
});

test('multiple changed anchors keep the one proof and evidence absence instead of a blanket diagnostic', async () => {
  const input = await graphFixture(
    { 'node_modules/other': pkg('1.1.0') },
    { 'node_modules/other': pkg('1.0.0') },
    { anchor: '^1', other: '^1' },
  );
  const graph = proveNpmRelationships(input);
  expect(graph.kind).toBe('inventory');
  if (graph.kind !== 'inventory') throw new Error('expected graph');
  expect(graph.relationships).toHaveLength(1);
  expect(graph.reachability.map((v) => v.outcome)).toEqual(['unreachable', 'unreachable']);
  expect(
    graph.findings.some((f) => 'detail' in f && f.detail.includes('multiple changed direct')),
  ).toBe(false);
});

test('orphaned members keep a visible unproven path rather than an absence claim', async () => {
  const input = await graphFixture({ 'node_modules/anchor': pkg('1.1.0') });
  const graph = proveNpmRelationships(input);
  expect(graph.kind).toBe('inventory');
  if (graph.kind !== 'inventory') throw new Error('expected graph');
  expect(graph.relationships).toEqual([]);
  const member = input.inventory.changes.find((c) => c.role === 'transitive')!;
  expect(graph.findings).toContainEqual(
    expect.objectContaining({
      memberId: member.id,
      detail: expect.stringContaining('unproven'),
      references: [member.to!.sourceId],
    }),
  );
  expect(graph.coverage).toEqual(input.inventory.coverage);
});

test('a direct removal beside a head-side direct update needs and gets its base-side absence proof', async () => {
  const input = await graphFixture(
    { 'node_modules/other': undefined },
    { 'node_modules/other': pkg('1.0.0') },
    { anchor: '^1' },
    { anchor: '^1', other: '^1' },
  );
  const graph = proveNpmRelationships(input);
  expect(input.inventory.coverage.status).toBe('complete');
  expect(graph.kind).toBe('inventory');
  if (graph.kind !== 'inventory') throw new Error('expected graph');
  expect(graph.relationships).toHaveLength(1);
  expect(graph.reachability.map((v) => v.side)).toEqual(['base']);
  expect(graph.reachability[0].outcome).toBe('unreachable');
});

const registryLimits = {
  maxRequests: 20,
  maxResponseBytes: 50_000,
  maxTotalBytes: 500_000,
  maxJsonEntries: 100_000,
  maxJsonDepth: 32,
  requestTimeoutMs: 1000,
  totalTimeoutMs: 10_000,
};
function registryFetch(calls: string[], scripts = {}) {
  return async (url: string) => {
    calls.push(url);
    const [name, version] = new URL(url).pathname.slice(1).split('/').map(decodeURIComponent);
    return new Response(
      JSON.stringify({
        _id: name + '@' + version,
        name,
        version,
        dist: { integrity: 'sha512-' + Buffer.alloc(64, 7).toString('base64') },
        scripts,
      }),
      { headers: { 'content-type': 'application/json' } },
    );
  };
}

test('one immutable N2 handoff composes proven paths and lifecycle evidence without changing other coverage', async () => {
  const input = await graphFixture();
  const calls: string[] = [];
  const result = await enrichNpmEvidence(
    { ...input, limits: { ...input.limits, ...registryLimits } },
    { now: () => 0, fetch: registryFetch(calls) },
  );
  expect(result.kind).toBe('inventory');
  if (result.kind !== 'inventory') throw new Error('expected enriched result');
  expect(result.relationships).toHaveLength(1);
  expect(result.changes.every((c) => c.evidence.installScript.status === 'available')).toBe(true);
  expect(result.changes.every((c) => c.evidence.upstream.status === 'unavailable')).toBe(true);
  expect(result.coverage).toEqual(input.inventory.coverage);
  expect(result.comparison).toEqual(input.inventory.comparison);
  expect(result.changes.map((c) => [c.id, c.from, c.to])).toEqual(
    input.inventory.changes.map((c) => [c.id, c.from, c.to]),
  );
  expect(Object.isFrozen(result.changes[0].evidence)).toBe(true);
  expect(calls).toHaveLength(4);
});

/**
 * Removed Package Script Amendment: which real lockfile and registry answers on the package `gone`
 * end as the case that doesn't block. `document` changes the registry's answer for `gone` only.
 */
async function goneCases(
  packages: { base?: Record<string, unknown>; head?: Record<string, unknown> },
  document: Record<string, unknown> | Response | (() => Response),
  limitChanges: Partial<typeof registryLimits> = {},
  now = () => 0,
) {
  const input = await graphFixture(packages.head, packages.base);
  const respond = registryFetch([]);
  const result = await enrichNpmEvidence(
    { ...input, limits: { ...input.limits, ...registryLimits, ...limitChanges } },
    {
      now,
      fetch: async (url: string) => {
        const response = await respond(url);
        if (!url.includes('/gone/')) return response;
        if (typeof document === 'function') return document();
        if (document instanceof Response) return document.clone();
        return Response.json({ ...((await response.json()) as object), ...document });
      },
    },
  );
  if (result.kind !== 'inventory') throw new Error('expected enriched result');
  return Object.fromEntries(
    result.changes
      .filter((change) => JSON.stringify([change.from, change.to]).includes('"gone"'))
      .map((change) => [
        change.kind,
        {
          answered: answeredCase({ changes: result.changes } as never, {
            memberId: change.id,
            category: 'installScript',
          }),
          status: change.evidence.installScript.status,
        },
      ]),
  );
}
const GONE = 'node_modules/gone';
const unsettledAnswers = [
  ['no flag, but a command', {}, { scripts: { install: 'node-gyp rebuild' } }],
  ['no flag or command, but gypfile', {}, { gypfile: true }],
  ['a true flag, but no command', { hasInstallScript: true }, {}],
  ['a true flag and gypfile, but no command', { hasInstallScript: true }, { gypfile: true }],
] as const;

test.each(unsettledAnswers)(
  '%s: a removal has the non-blocking case, an update and an addition do not',
  async (_label, flag, document) => {
    const old = { [GONE]: pkg('1.0.0', flag) };
    const next = { [GONE]: pkg('1.1.0', flag) };
    const unsettled = { status: 'partial', answered: null };
    expect(await goneCases({ base: old }, document)).toEqual({
      removal: { status: 'partial', answered: 'removedScript' },
    });
    expect(await goneCases({ base: old, head: next }, document)).toEqual({ update: unsettled });
    expect(await goneCases({ head: next }, document)).toEqual({ addition: unsettled });
  },
);

test.each<[string, Record<string, unknown> | Response | (() => Response)]>([
  ['another name', { name: 'other' }],
  ['another version', { version: '9.9.9' }],
  [
    'another integrity',
    { dist: { integrity: 'sha512-' + Buffer.alloc(64, 8).toString('base64') } },
  ],
  ['a 404', new Response('{}', { status: 404 })],
  ['a rate limit', new Response('{}', { status: 429 })],
  ['a refusal', new Response('{}', { status: 403 })],
  ['text that is not JSON', new Response('{', { headers: { 'content-type': 'application/json' } })],
  [
    'a failed request',
    () => {
      throw new Error('network');
    },
  ],
])('a removal whose registry answer is %s keeps blocking', async (_label, document) => {
  // Without a flag, a command would be the mismatch: only the failed lookup keeps this blocking.
  const answer =
    typeof document === 'function' || document instanceof Response
      ? document
      : { scripts: { install: 'node-gyp rebuild' }, ...document };
  expect(await goneCases({ base: { [GONE]: pkg('1.0.0') } }, answer)).toEqual({
    removal: { status: 'unavailable', answered: null },
  });
});

test('a removal whose lookup times out or never starts keeps blocking', async () => {
  const removal = { base: { [GONE]: pkg('1.0.0') } };
  const command = { scripts: { install: 'node-gyp rebuild' } };
  const blocked = { removal: { status: 'unavailable', answered: null } };
  // The request limit is spent before `gone`; without it, the same answer has the case.
  expect(await goneCases(removal, command, { maxRequests: 1 })).toEqual(blocked);
  let time = 0;
  const late = () => {
    time += registryLimits.totalTimeoutMs + 1;
    return Response.json({});
  };
  expect(await goneCases(removal, late, {}, () => time)).toEqual(blocked);
});

test('a package that moves has the case for the old path only', async () => {
  const moved = {
    base: { [GONE]: pkg('1.0.0') },
    head: { 'node_modules/anchor/node_modules/gone': pkg('1.0.0') },
  };
  expect(await goneCases(moved, { scripts: { install: 'node-gyp rebuild' } })).toEqual({
    removal: { status: 'partial', answered: 'removedScript' },
    addition: { status: 'partial', answered: null },
  });
  const flagged = {
    base: moved.base,
    head: {
      'node_modules/anchor/node_modules/gone': pkg('1.0.0', { hasInstallScript: true }),
    },
  };
  expect(await goneCases(flagged, { scripts: { install: 'node-gyp rebuild' } })).toEqual({
    removal: { status: 'partial', answered: 'removedScript' },
    addition: { status: 'available', answered: null },
  });
});

test('a shared request budget leaves explicit lifecycle gaps without losing inventory', async () => {
  const input = await graphFixture();
  const calls: string[] = [];
  const result = await enrichNpmEvidence(
    { ...input, limits: { ...input.limits, ...registryLimits, maxRequests: 1 } },
    { now: () => 0, fetch: registryFetch(calls) },
  );
  expect(result.kind).toBe('inventory');
  if (result.kind !== 'inventory') throw new Error('expected enriched result');
  expect(result.changes).toHaveLength(input.inventory.changes.length);
  expect(result.changes.some((c) => c.evidence.installScript.reasons.includes('budget'))).toBe(
    true,
  );
  expect(result.coverage).toEqual(input.inventory.coverage);
  expect(calls).toHaveLength(1);
});

test('snapshot/instance disagreement cannot send a registry request', async () => {
  const input = await graphFixture();
  const calls: string[] = [];
  const changes = input.inventory.changes.map((c) => ({
    ...c,
    to: c.to && { ...c.to, name: 'wrong-package' },
  }));
  const result = await enrichNpmEvidence(
    {
      ...input,
      inventory: { ...input.inventory, changes },
      limits: { ...input.limits, ...registryLimits },
    },
    { now: () => 0, fetch: registryFetch(calls) },
  );
  expect(result).toEqual({ kind: 'invalid' });
  expect(calls).toHaveLength(0);
});

test('split-source limits preserve exact endpoint identities and every input record', async () => {
  const extra = Object.fromEntries(
    Array.from({ length: 40 }, (_, i) => ['node_modules/extra-' + i, pkg('1.0.0')]),
  );
  const dependencies = Object.fromEntries(
    Array.from({ length: 40 }, (_, i) => ['extra-' + i, '^1']),
  );
  const input = await graphFixture({
    ...extra,
    'node_modules/anchor': pkg('1.1.0', { dependencies: { child: '^1', ...dependencies } }),
  });
  const result = proveNpmRelationships(input);
  expect(result.kind).toBe('inventory');
  if (result.kind !== 'inventory') throw new Error('expected graph');
  expect(result.changes).toEqual(input.inventory.changes);
  expect(result.findings).toContainEqual(
    expect.objectContaining({ detail: expect.stringContaining('lock-source membership') }),
  );
  expect(
    result.relationships.every((proof) => proof.path[0].sourceId === proof.path.at(-1)!.sourceId),
  ).toBe(true);
});

test('an overlong path is never truncated into a packet proof', async () => {
  const extra: Record<string, unknown> = {};
  for (let i = 0; i < 32; i++)
    extra['node_modules/mid-' + i] = pkg('1.0.0', {
      dependencies: { [i === 31 ? 'child' : 'mid-' + (i + 1)]: '^1' },
    });
  const input = await graphFixture(
    { ...extra, 'node_modules/anchor': pkg('1.1.0', { dependencies: { 'mid-0': '^1' } }) },
    { ...extra, 'node_modules/anchor': pkg('1.0.0', { dependencies: { 'mid-0': '^1' } }) },
  );
  const graph = proveNpmRelationships(input);
  expect(graph.kind).toBe('inventory');
  if (graph.kind !== 'inventory') throw new Error('expected graph');
  expect(graph.relationships).toEqual([]);
  expect(graph.findings).toContainEqual(
    expect.objectContaining({ detail: expect.stringContaining('full path exceeds') }),
  );
});

/** An npm inventory of exactly `changes` changes: the anchor, its child, and unpaired additions. */
async function inventoryOf(changes: number) {
  const base = (await graphFixture()).inventory.changes.length;
  const extra = Object.fromEntries(
    Array.from({ length: changes - base }, (_, i) => ['node_modules/extra-' + i, pkg('1.0.0')]),
  );
  const input = await graphFixture(extra);
  expect(input.inventory.changes).toHaveLength(changes);
  return input;
}

test('an inventory over packet.changes names the cap and its count, with no registry read', async () => {
  const cap = registerLimit('packet.changes');
  const input = await inventoryOf(cap + 3);
  const calls: string[] = [];
  const result = await enrichNpmEvidence(
    { ...input, limits: { ...input.limits, ...registryLimits } },
    { now: () => 0, fetch: registryFetch(calls) },
  );
  // The reason stays `budget`; the cap is named beside it, never by trimming the inventory.
  expect(result).toEqual({
    kind: 'unavailable',
    reason: 'budget',
    limit: 'packet.changes',
    count: cap + 3,
  });
  expect(calls).toHaveLength(0);
});

test('exactly packet.changes npm changes are enriched; one more is rejected at the cap', async () => {
  const cap = registerLimit('packet.changes');
  const enrich = async (changes: number, calls: string[]) => {
    const input = await inventoryOf(changes);
    return enrichNpmEvidence(
      { ...input, limits: { ...input.limits, ...registryLimits } },
      { now: () => 0, fetch: registryFetch(calls) },
    );
  };
  const atCap: string[] = [];
  const accepted = await enrich(cap, atCap);
  expect(accepted.kind).toBe('inventory');
  if (accepted.kind !== 'inventory') throw new Error('expected inventory');
  expect(accepted.changes).toHaveLength(cap);
  expect(atCap.length).toBeGreaterThan(0);
  const overCap: string[] = [];
  expect(await enrich(cap + 1, overCap)).toEqual({
    kind: 'unavailable',
    reason: 'budget',
    limit: 'packet.changes',
    count: cap + 1,
  });
  expect(overCap).toHaveLength(0);
});

test('late retention overflow returns no partial enriched result', async () => {
  const input = await graphFixture();
  const graph = proveNpmRelationships(input);
  const minimum =
    Math.max(Buffer.byteLength(JSON.stringify(input)), Buffer.byteLength(JSON.stringify(graph))) +
    32;
  const enrich = (maxRetainedBytes: number, calls: string[]) =>
    enrichNpmEvidence(
      { ...input, limits: { ...input.limits, ...registryLimits, maxRetainedBytes } },
      { now: () => 0, fetch: registryFetch(calls) },
    );
  const whole = await enrich(input.limits.maxRetainedBytes, []);
  if (whole.kind !== 'inventory') throw new Error('expected enriched graph');
  // The stop names the graph's retained cap with the size of the enriched required content (#469).
  const required = bytes({ ...whole, reachability: [], optionalRelationships: [] });
  expect(required).toBeGreaterThan(minimum);
  const calls: string[] = [];
  expect(await enrich(minimum, calls)).toEqual({
    kind: 'unavailable',
    reason: 'budget',
    limit: 'w2.graph.maxRetainedBytes',
    count: required,
  });
  expect(calls.length).toBeGreaterThan(0);
});

test('an input over the graph retained cap names that cap with the input size', async () => {
  const input = await graphFixture();
  // The input carries its own limits, so the cap is written at the input's width before measuring.
  const capped = { ...input, limits: { ...input.limits, maxRetainedBytes: bytes(input) } };
  const size = bytes(capped);
  capped.limits.maxRetainedBytes = size - 1;
  expect(bytes(capped)).toBe(size);
  expect(proveNpmRelationships(capped)).toEqual({
    kind: 'unavailable',
    reason: 'budget',
    limit: 'w2.graph.maxRetainedBytes',
    count: size,
  });
});

test('an inventory N1 stopped at its retained cap keeps that cap through the graph', async () => {
  const input = await graphFixture();
  const stopped = {
    kind: 'unavailable',
    reason: 'budget',
    limit: 'w2.npm.maxRetainedBytes',
    count: 9,
  } as const;
  expect(proveNpmRelationships({ ...input, inventory: stopped })).toEqual(stopped);
});

test("keeps N1's named cap and rejects a malformed one", async () => {
  const input = await graphFixture();
  const run = async (inventory: unknown) => {
    const calls: string[] = [];
    const enriched = await enrichNpmEvidence(
      { ...input, limits: { ...input.limits, ...registryLimits }, inventory },
      { now: () => 0, fetch: registryFetch(calls) },
    );
    expect(calls).toHaveLength(0);
    return [proveNpmRelationships({ ...input, inventory }), enriched];
  };
  const capped = {
    kind: 'unavailable',
    reason: 'budget',
    limit: 'w2.npm.maxRetainedBytes',
    count: 9,
  };
  for (const kept of [
    capped,
    { kind: 'unavailable', reason: 'budget' },
    { kind: 'unavailable', reason: 'permission' },
    { kind: 'invalid' },
    { kind: 'obsolete' },
  ])
    expect(await run(kept)).toEqual([kept, kept]);
  for (const inventory of [
    { ...capped, limit: 'secret-text' },
    { ...capped, limit: 'w2.graph.maxRetainedBytes' },
    { ...capped, count: -1 },
    { ...capped, count: 1.5 },
    { ...capped, reason: 'permission' },
    { kind: 'unavailable', reason: 'budget', limit: 'w2.npm.maxRetainedBytes' },
    { kind: 'unavailable', reason: 'budget', count: 9 },
    { ...capped, extra: true },
    { kind: 'unavailable', reason: 'not-a-reason' },
    { kind: 'invalid', reason: 'permission' },
  ])
    expect(await run(inventory)).toEqual([{ kind: 'invalid' }, { kind: 'invalid' }]);
});

function validatedGraphUnits(
  input: Awaited<ReturnType<typeof graphFixture>>,
  graph: Extract<ReturnType<typeof proveNpmRelationships>, { kind: 'inventory' }>,
) {
  const fixture = npmScenario();
  const packet = validateReviewPacket(
    {
      version: 1,
      ...fixture.expected,
      changes: graph.changes,
      sources: [...graph.sources, fixture.absent],
      findings: graph.findings,
      relationships: graph.relationships,
      reachability: [],
      retryAfter: null,
      coverage: {
        npm: graph.coverage,
        actions: { status: 'not_applicable', reasons: [], sourceIds: ['other'] },
        uv: { status: 'not_applicable', reasons: [], sourceIds: ['other'] },
      },
    },
    fixture.expected,
  );
  expect(input.binding).toEqual(fixture.binding);
  expect(packet.ok, JSON.stringify(packet)).toBe(true);
  if (!packet.ok) throw new Error('expected packet');
  return formDecisionUnits(packet.packet);
}

test.each(['orphan', 'multi-anchor', 'unknown'] as const)(
  'the real unit boundary retains %s standalone relationships and exact member accounting',
  async (mode) => {
    const input =
      mode === 'multi-anchor'
        ? await graphFixture(
            { 'node_modules/other': pkg('1.1.0') },
            { 'node_modules/other': pkg('1.0.0') },
            { anchor: '^1', other: '^1' },
          )
        : await graphFixture(mode === 'orphan' ? { 'node_modules/anchor': pkg('1.1.0') } : {});
    const inventory =
      mode === 'unknown'
        ? {
            ...input.inventory,
            changes: input.inventory.changes.map((c) =>
              c.role === 'transitive' ? { ...c, role: 'unknown' as const } : c,
            ),
          }
        : input.inventory;
    const graph = proveNpmRelationships({ ...input, inventory });
    expect(graph.kind).toBe('inventory');
    if (graph.kind !== 'inventory') throw new Error('expected graph');
    const units = validatedGraphUnits(input, graph);
    expect(units.units.every((u) => u.kind === 'standalone')).toBe(true);
    expect(units.units.flatMap((u) => u.memberIds).sort()).toEqual(
      inventory.changes.map((c) => c.id).sort(),
    );
    expect(graph.changes.map((c) => c.evidence)).toEqual(inventory.changes.map((c) => c.evidence));
  },
);

type Graph = Extract<ReturnType<typeof proveNpmRelationships>, { kind: 'inventory' }>;
function inventoryGraph(input: Awaited<ReturnType<typeof graphFixture>>): Graph {
  const graph = proveNpmRelationships(input);
  expect(graph.kind).toBe('inventory');
  if (graph.kind !== 'inventory') throw new Error('expected graph');
  return graph;
}
function multiUnits(graph: Graph) {
  const fixture = npmScenario();
  const packet = validateReviewPacket(
    {
      version: 1,
      ...fixture.expected,
      changes: graph.changes,
      sources: [...graph.sources, fixture.absent],
      findings: graph.findings,
      relationships: [...graph.relationships, ...graph.optionalRelationships],
      reachability: graph.reachability,
      retryAfter: null,
      coverage: {
        npm: graph.coverage,
        actions: { status: 'not_applicable', reasons: [], sourceIds: ['other'] },
        uv: { status: 'not_applicable', reasons: [], sourceIds: ['other'] },
      },
    },
    fixture.expected,
  );
  expect(packet.ok, JSON.stringify(packet)).toBe(true);
  if (!packet.ok) throw new Error('expected packet');
  return formDecisionUnits(packet.packet).units;
}
const twoAnchors = (otherHead = pkg('1.1.0'), otherBase = pkg('1.0.0')) =>
  graphFixture(
    { 'node_modules/other': otherHead },
    { 'node_modules/other': otherBase },
    { anchor: '^1', other: '^1' },
  );
const idOf = (graph: Graph, name: string) =>
  graph.changes.find((c) => {
    const side = c.to ?? c.from;
    return !('basis' in c) && side !== null && 'name' in side && side.name === name;
  })!.id;
const verdictKey = (v: Graph['reachability'][number]) =>
  [v.side, v.anchorId, v.memberId, v.outcome].join('|');

/** `child` is reachable from both anchors; `solo` only from `anchor`, so the root leaves the legacy state. */
const ambiguousAnchors = () =>
  graphFixture(
    {
      'node_modules/anchor': pkg('1.1.0', { dependencies: { child: '^1', solo: '^1' } }),
      'node_modules/solo': pkg('1.1.0'),
      'node_modules/other': pkg('1.1.0', { dependencies: { child: '^1' } }),
    },
    {
      'node_modules/anchor': pkg('1.0.0', { dependencies: { child: '^1', solo: '^1' } }),
      'node_modules/solo': pkg('1.0.0'),
      'node_modules/other': pkg('1.0.0', { dependencies: { child: '^1' } }),
    },
    { anchor: '^1', other: '^1' },
  );

test('proves one reachable anchor and absence for every other candidate on each side', async () => {
  const graph = inventoryGraph(await twoAnchors());
  const [anchor, other, child] = ['anchor', 'other', 'child'].map((n) => idOf(graph, n));
  expect(graph.relationships.map((p) => [p.fromId, p.toId, p.side])).toEqual([
    [anchor, child, 'head'],
  ]);
  expect(graph.optionalRelationships).toEqual([]);
  expect(graph.reachability.map(verdictKey).sort()).toEqual(
    [`base|${other}|${child}|unreachable`, `head|${other}|${child}|unreachable`].sort(),
  );
  const units = multiUnits(graph);
  expect(units.find((u) => u.kind === 'direct_group')).toMatchObject({
    anchorId: anchor,
    memberIds: [anchor, child].sort(),
  });
  expect(units.find((u) => u.memberIds.includes(other))).toMatchObject({ kind: 'standalone' });
});

test('sharing with an unchanged direct dependency still groups and is noted', async () => {
  const unchanged = { 'node_modules/keeper': pkg('1.0.0', { dependencies: { child: '^1' } }) };
  const input = await graphFixture(
    { ...unchanged, 'node_modules/other': pkg('1.1.0') },
    { ...unchanged, 'node_modules/other': pkg('1.0.0') },
    { anchor: '^1', other: '^1', keeper: '^1' },
  );
  const graph = inventoryGraph(input);
  const group = multiUnits(graph).find((u) => u.kind === 'direct_group')!;
  expect(group.memberIds).toContain(idOf(graph, 'child'));
  expect(
    group.findings.some((f) => f.kind === 'informational' && f.detail.includes('unchanged direct')),
  ).toBe(true);
});

test('a member reachable from two changed anchors is ambiguous and cites both paths', async () => {
  const graph = inventoryGraph(await ambiguousAnchors());
  const child = idOf(graph, 'child');
  expect(graph.relationships.filter((p) => p.toId === child)).toHaveLength(1);
  expect(graph.optionalRelationships.map((p) => p.toId)).toEqual([child]);
  expect(new Set([graph.relationships[0].fromId, graph.optionalRelationships[0].fromId]).size).toBe(
    2,
  );
  expect(graph.reachability.filter((v) => v.memberId === child)).toEqual([]);
  expect(
    graph.findings.some(
      (f) =>
        f.memberId === child &&
        'detail' in f &&
        f.detail.includes('several changed direct dependencies'),
    ),
  ).toBe(true);
  const unit = multiUnits(graph).find((u) => u.memberIds.includes(child))!;
  expect(unit.kind).toBe('standalone');
  expect(unit.relationship.reason).toBe('ambiguous_anchors');
});

test('dropping the optional second proof degrades the member to unproven, never a group', async () => {
  const graph = inventoryGraph(await ambiguousAnchors());
  const child = idOf(graph, 'child');
  const units = multiUnits({ ...graph, optionalRelationships: [] });
  const unit = units.find((u) => u.memberIds.includes(child))!;
  expect(unit.kind).toBe('standalone');
  expect(unit.relationship.reason).toBe('reachability_unproven');
});

test.each([
  ['a peer-only edge', { peerDependencies: { ghost: '^1' } }, 'unsupported'],
  ['a dependency on an unresolved slot', { dependencies: { ghost: '^1' } }, 'unknown'],
] as const)(
  '%s makes the anchor non-proving, never unreachable',
  async (_label, extra, outcome) => {
    const input = await twoAnchors(pkg('1.1.0', extra), pkg('1.0.0', extra));
    input.inventory = structuredClone(input.inventory);
    for (const root of input.inventory.roots)
      for (const side of [root.base, root.head])
        (side.unresolvedPaths as string[]).push('node_modules/ghost');
    const graph = inventoryGraph(input);
    const [other, child] = ['other', 'child'].map((n) => idOf(graph, n));
    expect(graph.reachability.some((v) => v.outcome === 'unreachable')).toBe(false);
    const scopes = graph.reachability.filter((v) => v.anchorId === other);
    expect(scopes.map((v) => [v.side, v.memberId, v.outcome, v.reasons])).toEqual(
      expect.arrayContaining([
        ['base', null, outcome, [outcome]],
        ['head', null, outcome, [outcome]],
      ]),
    );
    expect(scopes.every((v) => v.memberId === null)).toBe(true);
    const unit = multiUnits(graph).find((u) => u.memberIds.includes(child))!;
    expect(unit.kind).toBe('standalone');
    expect(unit.relationship.reason).toBe('reachability_unproven');
  },
);

test('an installed entry without a usable instance is unsupported, not absent', async () => {
  const input = await twoAnchors(
    pkg('1.1.0', { dependencies: { linked: '^1' } }),
    pkg('1.0.0', { dependencies: { linked: '^1' } }),
  );
  input.inventory = structuredClone(input.inventory);
  for (const root of input.inventory.roots)
    for (const side of [root.base, root.head])
      side.packages['node_modules/linked'] = {
        instance: null,
        dependencies: {},
        optionalDependencies: {},
        peerDependencies: {},
        integrity: null,
        hasInstallScript: null,
        link: 'packages/linked',
      };
  const graph = inventoryGraph(input);
  expect(graph.reachability.some((v) => v.outcome === 'unreachable')).toBe(false);
  expect(graph.reachability.some((v) => v.outcome === 'unsupported')).toBe(true);
});

test('absence on one side only is not enough when the other side can reach the member', async () => {
  const graph = inventoryGraph(
    await twoAnchors(pkg('1.1.0'), pkg('1.0.0', { dependencies: { child: '^1' } })),
  );
  const [other, child] = ['other', 'child'].map((n) => idOf(graph, n));
  expect(graph.reachability.map(verdictKey)).toEqual([`head|${other}|${child}|unreachable`]);
  const unit = multiUnits(graph).find((u) => u.memberIds.includes(child))!;
  expect(unit.kind).toBe('standalone');
  expect(unit.relationship.reason).toBe('reachability_unproven');
});

test('a missing optional slot is affirmative absence under the lookup-chain rule', async () => {
  const optional = { optionalDependencies: { 'missing-platform': '^1' } };
  const graph = inventoryGraph(await twoAnchors(pkg('1.1.0', optional), pkg('1.0.0', optional)));
  expect(graph.reachability.filter((v) => v.outcome === 'unreachable')).toHaveLength(2);
});

test('a direct removal beside an update groups only with its base-side absence proof', async () => {
  const input = await graphFixture(
    {},
    { 'node_modules/other': pkg('1.0.0') },
    { anchor: '^1' },
    { anchor: '^1', other: '^1' },
  );
  const graph = inventoryGraph(input);
  const [other, child] = ['other', 'child'].map((n) => idOf(graph, n));
  expect(graph.reachability.map(verdictKey)).toEqual([`base|${other}|${child}|unreachable`]);
  expect(multiUnits(graph).find((u) => u.kind === 'direct_group')).toBeDefined();
});

test('truncating graph work never invents absence and reports the cut as a limit', async () => {
  const input = await twoAnchors();
  const full = inventoryGraph(input);
  const fullAbsent = new Set(
    full.reachability.filter((v) => v.outcome === 'unreachable').map(verdictKey),
  );
  const at = (maxGraphWork: number) =>
    proveNpmRelationships({ ...input, limits: { ...input.limits, maxGraphWork } });
  let low = 1,
    high = 200_000;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (at(mid).kind === 'inventory') high = mid;
    else low = mid + 1;
  }
  let sawTruncation = false;
  for (let work = low; work < low + 400; work += 1) {
    const result = at(work);
    if (result.kind !== 'inventory') continue;
    for (const v of result.reachability) {
      if (v.outcome === 'unreachable') expect(fullAbsent.has(verdictKey(v))).toBe(true);
      if (v.outcome === 'truncated') {
        sawTruncation = true;
        expect(v.reasons).toContain('budget');
        expect(v.memberId).toBeNull();
      }
    }
  }
  expect(sawTruncation).toBe(true);
});

test('a member left unproven by a truncated search is explained by the budget, not by a missing path', async () => {
  const input = await twoAnchors();
  const at = (maxGraphWork: number) =>
    proveNpmRelationships({ ...input, limits: { ...input.limits, maxGraphWork } });
  let low = 1,
    high = 200_000;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (at(mid).kind === 'inventory') high = mid;
    else low = mid + 1;
  }
  let sawCutSearch = false;
  for (let work = low; work < low + 400; work += 1) {
    const result = at(work);
    if (result.kind !== 'inventory') continue;
    const child = idOf(result, 'child');
    const cut = result.reachability.some((v) => v.outcome === 'truncated');
    if (!cut || result.relationships.some((p) => p.toId === child)) continue;
    sawCutSearch = true;
    const details = result.findings
      .filter((f) => f.memberId === child && 'detail' in f)
      .map((f) => ('detail' in f ? f.detail : ''));
    expect(details.join(' ')).not.toContain('No supported immutable path');
  }
  expect(sawCutSearch).toBe(true);
});

test('a member whose root snapshot is unavailable says so instead of reporting a missing path', async () => {
  const input = await twoAnchors();
  const gone = {
    state: 'unavailable' as const,
    manifestId: null,
    lockId: null,
    packages: {},
    unresolvedPaths: [],
    declarations: null,
  };
  const graph = inventoryGraph({
    ...input,
    inventory: {
      ...input.inventory,
      roots: input.inventory.roots.map((r) => ({ ...r, head: gone })),
    },
  });
  const child = idOf(graph, 'child');
  const details = graph.findings
    .filter((f) => f.memberId === child && 'detail' in f)
    .map((f) => ('detail' in f ? f.detail : ''));
  expect(details.join(' ')).toContain('immutable graph snapshot is unavailable');
});

test('an anchor whose side snapshot is unavailable gets its own scope record', async () => {
  const input = await twoAnchors();
  const gone = {
    state: 'unavailable' as const,
    manifestId: null,
    lockId: null,
    packages: {},
    unresolvedPaths: [],
    declarations: null,
  };
  const graph = inventoryGraph({
    ...input,
    inventory: {
      ...input.inventory,
      roots: input.inventory.roots.map((r) => ({ ...r, head: gone })),
    },
  });
  const [anchor, other] = ['anchor', 'other'].map((n) => idOf(graph, n));
  const scopes = graph.reachability
    .filter((v) => v.memberId === null && v.side === 'head')
    .map((v) => [v.anchorId, v.outcome, ...v.reasons]);
  expect(scopes.sort()).toEqual(
    [
      [anchor, 'failed', 'missing'],
      [other, 'failed', 'missing'],
    ].sort(),
  );
  expect(multiUnits(graph).length).toBeGreaterThan(0);
});

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
function scoped(verdicts: Graph['reachability']): Graph['reachability'] {
  const groups = new Map<string, Graph['reachability'][number]>();
  for (const v of verdicts) groups.set(JSON.stringify([v.side, v.anchorId]), v);
  return [...groups.values()].map((v) => ({
    ecosystem: v.ecosystem,
    side: v.side,
    sourceId: v.sourceId,
    anchorId: v.anchorId,
    memberId: null,
    outcome: 'truncated' as const,
    reasons: ['budget' as const],
  }));
}
async function manyMembers() {
  const members = Array.from({ length: 28 }, (_, i) => `m${i}`);
  const deps = Object.fromEntries(members.map((m) => [m, '^1']));
  const installed = (version: string) =>
    Object.fromEntries(members.map((m) => [`node_modules/${m}`, pkg(version)]));
  return graphFixture(
    {
      ...installed('1.1.0'),
      'node_modules/anchor': pkg('1.1.0', { dependencies: deps }),
      'node_modules/other': pkg('1.1.0'),
    },
    {
      ...installed('1.0.0'),
      'node_modules/anchor': pkg('1.0.0', { dependencies: deps }),
      'node_modules/other': pkg('1.0.0'),
    },
    { anchor: '^1', other: '^1' },
  );
}

test('optional-evidence overflow degrades pair verdicts to scope records instead of failing', async () => {
  const input = await manyMembers();
  const full = inventoryGraph(input);
  expect(full.reachability.length).toBeGreaterThan(40); // 28 members on two sides
  const core = bytes({ ...full, reachability: [], optionalRelationships: [] });
  const limit = core + 1_500;
  expect(bytes(full)).toBeGreaterThan(limit);
  const result = proveNpmRelationships({
    ...input,
    limits: { ...input.limits, maxRetainedBytes: limit },
  });
  expect(result.kind).toBe('inventory');
  if (result.kind !== 'inventory') throw new Error('expected graph');
  expect(result.reachability).toEqual(scoped(full.reachability));
  expect(result.relationships).toEqual(full.relationships);
  expect(bytes(result)).toBeLessThanOrEqual(limit);
});

test('second proofs are dropped after pair verdicts, and core overflow still fails the result', async () => {
  const input = await ambiguousAnchors();
  const full = inventoryGraph(input);
  expect(full.optionalRelationships).toHaveLength(1);
  const fitted = { ...full, reachability: scoped(full.reachability), optionalRelationships: [] };
  const limit = bytes(fitted) + 10;
  expect(bytes({ ...full, reachability: scoped(full.reachability) })).toBeGreaterThan(limit);
  const result = proveNpmRelationships({
    ...input,
    limits: { ...input.limits, maxRetainedBytes: limit },
  });
  expect(result.kind).toBe('inventory');
  if (result.kind !== 'inventory') throw new Error('expected graph');
  expect(result.optionalRelationships).toEqual([]);
  expect(result.reachability).toEqual(scoped(full.reachability));
  const core = bytes({ ...full, reachability: [], optionalRelationships: [] });
  expect(
    proveNpmRelationships({ ...input, limits: { ...input.limits, maxRetainedBytes: core - 1 } }),
  ).toEqual({
    kind: 'unavailable',
    reason: 'budget',
    limit: 'w2.graph.maxRetainedBytes',
    count: core,
  });
});

test('known unchanged-parent sharing is accepted by T4 and preserved within a T5 group', async () => {
  const other = { 'node_modules/other': pkg('1.0.0', { dependencies: { child: '^1' } }) };
  const input = await graphFixture(other, other, { anchor: '^1', other: '^1' });
  const graph = proveNpmRelationships(input);
  expect(graph.kind).toBe('inventory');
  if (graph.kind !== 'inventory') throw new Error('expected graph');
  const units = validatedGraphUnits(input, graph);
  expect(units.units).toHaveLength(1);
  expect(
    units.units[0].findings.some(
      (f) => f.kind === 'informational' && f.detail.includes('unchanged direct'),
    ),
  ).toBe(true);
});

test('independent nested roots can never produce a cross-root proof', async () => {
  const first = await graphFixture(),
    nested = await graphFixture({}, {}, { anchor: '^1' }, { anchor: '^1' }, 'nested');
  const inventory = {
    ...first.inventory,
    changes: [...first.inventory.changes, ...nested.inventory.changes],
    roots: [...first.inventory.roots, ...nested.inventory.roots],
    sources: [
      ...first.inventory.sources,
      ...nested.inventory.sources.filter((s) => s.id !== 'npm:inventory'),
    ],
  };
  const graph = proveNpmRelationships({ ...first, inventory });
  expect(graph.kind).toBe('inventory');
  if (graph.kind !== 'inventory') throw new Error('expected graph');
  expect(graph.relationships).toHaveLength(2);
  expect(graph.relationships.every((p) => new Set(p.path.map((s) => s.root)).size === 1)).toBe(
    true,
  );
  const units = validatedGraphUnits(first, graph);
  expect(units.units).toHaveLength(2);
});

async function sharedNestedRoots() {
  const unchanged = { 'node_modules/anchor': pkg('1.0.0', { dependencies: { child: '^1' } }) };
  const nested = await graphFixture(
    { ...unchanged, 'node_modules/a2': pkg('1.1.0', { dependencies: { child: '^1' } }) },
    { ...unchanged, 'node_modules/a2': pkg('1.0.0', { dependencies: { child: '^1' } }) },
    { anchor: '^1', a2: '^1' },
    { anchor: '^1', a2: '^1' },
    'nested',
  );
  const first = await graphFixture();
  const inventory = {
    ...first.inventory,
    changes: [...first.inventory.changes, ...nested.inventory.changes],
    roots: [...first.inventory.roots, ...nested.inventory.roots],
    sources: [
      ...first.inventory.sources,
      ...nested.inventory.sources.filter((s) => s.id !== 'npm:inventory'),
    ],
  };
  return { input: { ...first, inventory }, nested };
}

test('a changed slot in another root never hides unchanged-direct sharing', async () => {
  const { input, nested } = await sharedNestedRoots();
  const graph = proveNpmRelationships(input);
  expect(graph.kind).toBe('inventory');
  if (graph.kind !== 'inventory') throw new Error('expected graph');
  const child = nested.inventory.changes.find((c) => c.role === 'transitive')!;
  expect(graph.relationships).toHaveLength(2);
  expect(graph.findings).toEqual([
    expect.objectContaining({
      memberId: child.id,
      detail: expect.stringContaining('unchanged direct'),
    }),
  ]);
});

test('relationship output survives root, source, and change order changes', async () => {
  const { input } = await sharedNestedRoots();
  const reversed = {
    ...input,
    inventory: {
      ...input.inventory,
      changes: [...input.inventory.changes].reverse(),
      sources: [...input.inventory.sources].reverse(),
      roots: [...input.inventory.roots].reverse(),
    },
  };
  const first = proveNpmRelationships(input);
  expect(first.kind).toBe('inventory');
  expect(proveNpmRelationships(reversed)).toEqual(first);
});

test('handoff identities and attempted requests survive input order changes and later input mutation', async () => {
  const input = await graphFixture();
  const reversed = {
    ...input,
    inventory: {
      ...input.inventory,
      changes: [...input.inventory.changes].reverse(),
      sources: [...input.inventory.sources].reverse(),
      roots: [...input.inventory.roots].reverse(),
    },
    limits: { ...input.limits, ...registryLimits },
  };
  const firstCalls: string[] = [],
    secondCalls: string[] = [];
  const first = await enrichNpmEvidence(
    { ...input, limits: reversed.limits },
    { now: () => 0, fetch: registryFetch(firstCalls) },
  );
  const second = await enrichNpmEvidence(reversed, {
    now: () => 0,
    fetch: registryFetch(secondCalls),
  });
  expect(second).toEqual(first);
  expect(secondCalls).toEqual(firstCalls);
  const mutable = structuredClone({ ...input, limits: reversed.limits });
  const promise = enrichNpmEvidence(mutable, { now: () => 0, fetch: registryFetch([]) });
  const node = mutable.inventory.roots[0].head.packages['node_modules/anchor'].instance!;
  node.version = '9.9.9';
  const result = await promise;
  expect(result).toEqual(first);
});

test.each(['^1.1.0-beta.1', 'next'])(
  'registry prerelease and tag specifiers retain a proven installed relationship (%s)',
  async (specifier) => {
    const input = await graphFixture({
      'node_modules/anchor': pkg('1.1.0', { dependencies: { child: specifier } }),
    });
    const graph = proveNpmRelationships(input);
    expect(graph.kind === 'inventory' && graph.relationships).toHaveLength(1);
  },
);

test('same-instance metadata-only changes preserve N1 gaps without invented resolved updates', async () => {
  const input = await graphFixture(
    { 'node_modules/child': pkg('1.0.0', { hasInstallScript: true }) },
    { 'node_modules/child': pkg('1.0.0') },
  );
  expect(input.inventory.coverage.status).toBe('partial');
  expect(input.inventory.gaps).toContainEqual(expect.objectContaining({ reason: 'unsupported' }));
  expect(input.inventory.changes).toHaveLength(1);
  const result = await enrichNpmEvidence(
    { ...input, limits: { ...input.limits, ...registryLimits } },
    { now: () => 0, fetch: registryFetch([]) },
  );
  expect(result.kind).toBe('inventory');
  if (result.kind !== 'inventory') throw new Error('expected graph');
  expect(result.gaps).toEqual(input.inventory.gaps);
  expect(result.changes.map((c) => c.id)).toEqual(input.inventory.changes.map((c) => c.id));
  expect(result.relationships).toEqual([]);
  validatedGraphUnits(input, result);
});

// Test 1 (SPEC-limit-register Verification, Amended L12): the collector hands the graph the run's
// limits (src/collection.ts), so a setting below the default stops it there with budget.
test('limits.evidenceBytes.graphRetained below its default: optional proofs drop first, then the graph is unavailable with budget', async () => {
  const input = await ambiguousAnchors();
  const full = inventoryGraph(input);
  const fitted = bytes({
    ...full,
    reachability: scoped(full.reachability),
    optionalRelationships: [],
  });
  const core = bytes({ ...full, reachability: [], optionalRelationships: [] });
  expect(fitted + 10).toBeLessThan(registerLimit('w2.graph.maxRetainedBytes'));
  await atSettings({ 'limits.evidenceBytes.graphRetained': fitted + 10 }, async () => {
    const result = proveNpmRelationships({
      ...input,
      limits: { ...input.limits, maxRetainedBytes: w2EvidenceLimits().graph.maxRetainedBytes },
    });
    expect(result).toMatchObject({ kind: 'inventory', optionalRelationships: [] });
  });
  await atSettings({ 'limits.evidenceBytes.graphRetained': core - 1 }, async () => {
    expect(
      proveNpmRelationships({
        ...input,
        limits: { ...input.limits, maxRetainedBytes: w2EvidenceLimits().graph.maxRetainedBytes },
      }),
    ).toEqual({
      kind: 'unavailable',
      reason: 'budget',
      limit: 'w2.graph.maxRetainedBytes',
      count: core,
    });
  });
});

/** The input with `names` as each root's overridden names, as N1 gives them for equal overrides. */
function overriding(input: Awaited<ReturnType<typeof graphFixture>>, ...names: string[]) {
  const roots = input.inventory.roots.map((root) => ({ ...root, overridden: names }));
  return { ...input, inventory: { ...input.inventory, roots } };
}
const detailsFor = (graph: Graph, name: string) =>
  graph.findings
    .filter((f) => f.memberId === idOf(graph, name))
    .map((f) => ('detail' in f ? f.detail : ''))
    .join(' ');
/** The same installed packages on both sides, beside each side's `anchor` and `child`. */
const onBothSides = (
  packages: Record<string, unknown>,
  dependencies: Record<string, string>,
  changed: Record<string, object> = {},
) => {
  const side = (version: string) => ({
    ...packages,
    ...Object.fromEntries(
      Object.entries(changed).map(([name, extra]) => ['node_modules/' + name, pkg(version, extra)]),
    ),
  });
  return graphFixture(side('1.1.0'), side('1.0.0'), dependencies);
};

test('an edge into an overridden package proves no relationship and keeps the exact version', async () => {
  const input = await graphFixture();
  expect(inventoryGraph(input).relationships).toHaveLength(1);
  const graph = inventoryGraph(overriding(input, 'child'));
  expect(graph.relationships).toEqual([]);
  expect(graph.changes).toEqual(input.inventory.changes);
  expect(graph.changes.find((c) => c.id === idOf(graph, 'child'))).toMatchObject({
    from: { version: '1.0.0' },
    to: { version: '1.1.0' },
  });
});

test('an override matches an alias by its slot, not by the package behind it', async () => {
  const slots = (version: string) => ({
    'node_modules/anchor': pkg(version, { dependencies: { nick: 'npm:real@^1' } }),
    'node_modules/nick': pkg(version, { name: 'real' }),
    'node_modules/child': undefined,
  });
  const input = await graphFixture(slots('1.1.0'), slots('1.0.0'));
  expect(inventoryGraph(overriding(input, 'nick')).relationships).toEqual([]);
  expect(inventoryGraph(overriding(input, 'real')).relationships).toHaveLength(1);
});

test('an anchor whose closure has an overridden edge proves no absence, so nothing is grouped', async () => {
  const input = await onBothSides(
    { 'node_modules/mid': pkg('1.0.0', { dependencies: { child: '^1' } }) },
    { anchor: '^1', other: '^1' },
    { anchor: { dependencies: { child: '^1' } }, other: { dependencies: { mid: '^1' } } },
  );
  const graph = inventoryGraph(overriding(input, 'mid'));
  const [other, child] = [idOf(graph, 'other'), idOf(graph, 'child')];
  expect(graph.reachability.filter((v) => v.outcome === 'unreachable')).toEqual([]);
  expect(graph.reachability.filter((v) => v.anchorId === other)).toMatchObject([
    { side: 'base', memberId: null, outcome: 'unsupported', reasons: ['unsupported'] },
    { side: 'head', memberId: null, outcome: 'unsupported', reasons: ['unsupported'] },
  ]);
  const units = multiUnits(graph);
  expect(units.every((u) => u.kind === 'standalone')).toBe(true);
  expect(units.flatMap((u) => u.memberIds)).toContain(child);
});

test.each([
  ['one changed direct dependency', false],
  ['two changed direct dependencies', true],
])('sharing through an overridden edge is unknown with %s', async (_, two) => {
  const input = await onBothSides(
    {
      'node_modules/keeper': pkg('1.0.0', { dependencies: { mid: '^1' } }),
      'node_modules/mid': pkg('1.0.0', { dependencies: { child: '^1' } }),
    },
    { anchor: '^1', keeper: '^1', ...(two ? { other: '^1' } : {}) },
    two ? { other: {} } : {},
  );
  const known = inventoryGraph(input);
  expect(detailsFor(known, 'child')).toContain('also reachable from an unchanged direct');
  const graph = inventoryGraph(overriding(input, 'mid'));
  const group = multiUnits(graph).find((u) => u.kind === 'direct_group')!;
  expect(group.memberIds).toContain(idOf(graph, 'child'));
  expect(detailsFor(graph, 'child')).toContain('unknown whether an unchanged direct dependency');
  // The package was traced to a changed one, so the comment can't say it wasn't.
  expect(new Set(graph.findings.map(({ rationale }) => rationale))).toEqual(
    new Set(['Not shown to come from only one direct dependency.']),
  );
  expect(detailsFor(graph, 'child')).not.toContain('also reachable');
});

test('an overridden edge may lead to its slot whatever its own specifier asks for', async () => {
  const input = await onBothSides(
    {
      'node_modules/keeper': pkg('1.0.0', { dependencies: { mid: 'github:example/mid' } }),
      'node_modules/mid': pkg('1.0.0', { dependencies: { child: '^1' } }),
    },
    { anchor: '^1', keeper: '^1' },
  );
  const graph = inventoryGraph(overriding(input, 'mid'));
  expect(detailsFor(graph, 'child')).toContain('unknown whether an unchanged direct dependency');
});

test('an inventory that does not say what its overrides name is rejected', async () => {
  const input = await graphFixture();
  const roots = input.inventory.roots.map(({ root, base, head }) => ({ root, base, head }));
  expect(proveNpmRelationships({ ...input, inventory: { ...input.inventory, roots } })).toEqual({
    kind: 'invalid',
  });
});

test('sharing stays unmentioned when no overridden edge can lead to the member', async () => {
  const input = await onBothSides(
    {
      'node_modules/keeper': pkg('1.0.0', { dependencies: { mid: '^1' } }),
      'node_modules/mid': pkg('1.0.0'),
    },
    { anchor: '^1', keeper: '^1' },
  );
  const graph = inventoryGraph(overriding(input, 'mid'));
  expect(graph.relationships).toHaveLength(1);
  expect(detailsFor(graph, 'child')).toBe('');
});

test('sharing is still known when a supported path reaches the member too', async () => {
  const input = await onBothSides(
    {
      'node_modules/keeper': pkg('1.0.0', { dependencies: { mid: '^1', child: '^1' } }),
      'node_modules/mid': pkg('1.0.0', { dependencies: { child: '^1' } }),
    },
    { anchor: '^1', keeper: '^1' },
  );
  const graph = inventoryGraph(overriding(input, 'mid'));
  expect(detailsFor(graph, 'child')).toContain('also reachable from an unchanged direct');
});

test.each([
  ['the only limit', {}],
  // The first limit a search meets is the one its scope record names.
  ['met after another limit', { peerDependencies: { absent: '^1' } }],
])('a member an overridden edge leaves standalone is not a spent budget: %s', async (_, extra) => {
  const input = await onBothSides(
    {},
    { anchor: '^1', other: '^1' },
    { anchor: { dependencies: { child: '^1' }, ...extra }, other: {} },
  );
  const graph = inventoryGraph(overriding(input, 'child'));
  expect(multiUnits(graph).every((u) => u.kind === 'standalone')).toBe(true);
  expect(detailsFor(graph, 'child')).toContain('an npm override applies');
  expect(detailsFor(graph, 'child')).not.toContain('budget');
});

test('with one changed direct dependency, a member behind an overridden edge says so', async () => {
  const input = await graphFixture();
  const detail = (...names: string[]) =>
    detailsFor(inventoryGraph(overriding(input, ...names)), 'child');
  expect(detail('child')).toContain('an npm override applies');
  expect(detail('child')).not.toContain('No supported immutable path');
});

test('an override the search never meets does not explain a missing path', async () => {
  const input = await onBothSides({}, { anchor: '^1' }, { anchor: {} });
  const detail = detailsFor(inventoryGraph(overriding(input, 'child')), 'child');
  expect(detail).toContain('No supported immutable path');
  expect(detail).not.toContain('an npm override applies');
});

test('a path found past an overridden edge still groups the member', async () => {
  const input = await onBothSides(
    {
      'node_modules/aaa': pkg('1.0.0'),
      'node_modules/mid': pkg('1.0.0', { dependencies: { child: '^1' } }),
    },
    { anchor: '^1' },
    { anchor: { dependencies: { aaa: '^1', mid: '^1' } } },
  );
  const graph = inventoryGraph(overriding(input, 'aaa'));
  expect(graph.relationships).toHaveLength(1);
  expect(detailsFor(graph, 'child')).toBe('');
});

test('an overridden edge deep in the only search is still named', async () => {
  const input = await onBothSides(
    {
      'node_modules/mid': pkg('1.0.0', { dependencies: { child: '^1' } }),
      'node_modules/zed': pkg('1.0.0'),
    },
    { anchor: '^1' },
    { anchor: { dependencies: { mid: '^1', zed: '^1' } } },
  );
  expect(detailsFor(inventoryGraph(overriding(input, 'child')), 'child')).toContain(
    'an npm override applies',
  );
});

test.each([
  ['a peer edge', { peerDependencies: { child: '^1' } }],
  ['an unsupported specifier', { dependencies: { child: 'github:a/b' } }],
])('%s is blamed on neither an override nor a spent budget', async (_, edge) => {
  for (const [dependencies, changed] of [
    [{ anchor: '^1' }, { anchor: edge }],
    [
      { anchor: '^1', other: '^1' },
      { anchor: edge, other: {} },
    ],
  ] as [Record<string, string>, Record<string, object>][]) {
    const input = await onBothSides({}, dependencies, changed);
    const detail = detailsFor(inventoryGraph(overriding(input, 'unrelated')), 'child');
    expect(detail).toContain('No supported immutable path');
    expect(detail).not.toMatch(/npm override applies|budget/u);
  }
});

test('the only search says it spent its budget, even past an overridden edge', async () => {
  const chain = Object.fromEntries(
    Array.from({ length: 8 }, (_, i) => [
      `node_modules/m${i}`,
      pkg('1.0.0', i < 7 ? { dependencies: { [`m${i + 1}`]: '^1' } } : {}),
    ]),
  );
  const input = overriding(
    await onBothSides(
      chain,
      { anchor: '^1' },
      { anchor: { dependencies: { child: '^1', m0: '^1' } } },
    ),
    'child',
  );
  const seen = new Set<string>();
  for (let maxGraphWork = 1; maxGraphWork < 3000; maxGraphWork++) {
    const graph = proveNpmRelationships({ ...input, limits: { ...limits, maxGraphWork } });
    if (graph.kind === 'inventory') seen.add(detailsFor(graph, 'child'));
  }
  // Cut short, the search names its budget; finished, the override. Nothing in between.
  expect([...seen]).toEqual([
    expect.stringContaining('budget was exhausted'),
    expect.stringContaining('an npm override applies'),
  ]);
});

test('a search that spends its budget says so, even past an overridden edge', async () => {
  const input = overriding(
    await onBothSides(
      {},
      { anchor: '^1', other: '^1' },
      { other: { dependencies: { far: '^1' } } },
    ),
    'child',
  );
  let cut = 0;
  for (let maxGraphWork = 1; maxGraphWork < 2000; maxGraphWork++) {
    const graph = proveNpmRelationships({ ...input, limits: { ...limits, maxGraphWork } });
    if (graph.kind !== 'inventory') continue;
    if (!graph.reachability.some((v) => v.side === 'head' && v.outcome === 'truncated')) continue;
    cut++;
    expect(detailsFor(graph, 'child')).toContain('budget was exhausted');
  }
  expect(cut).toBeGreaterThan(0);
});
