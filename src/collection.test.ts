import { expect, test, vi } from 'vite-plus/test';
import * as npmModule from './evidence/npm.js';
import * as uvModule from './evidence/uv.js';
import * as npmGraphModule from './evidence/npm-graph.js';
import * as uvGraphModule from './evidence/uv-graph.js';
import * as readModule from './github-read.js';
import { npmScenario } from '../tests/parity/npm-inventory.js';
import { leaves } from '../tests/parity/shares.js';
import { collectionRegistryRequests } from './budget.js';
import { uvMetadataScenario } from '../tests/parity/uv-metadata.js';
import { createEvidenceCollectors, openEvidenceSession, w2EvidenceLimits } from './collection.js';
import type { DependabotRootsOutcome } from './dependabot-roots.js';
import type { GithubReadSession } from './github-read.js';
import { readWorkflow } from './evidence/actions-yaml.js';
import { readToml } from './evidence/uv-toml.js';
import { REGISTER, limit } from './limits.js';
import { assembleReviewPacket } from './packet.js';
import { parseRuntime } from './runtime.js';
import { incompleteRunMessage, measureAssembled } from './measurement/demand.js';
import { actionsScenario } from '../tests/parity/actions-inventory.js';
import { atSettings } from '../tests/support/settings.js';

vi.mock('./evidence/npm.js', async (original) => {
  const actual = await original<typeof import('./evidence/npm.js')>();
  return { ...actual, collectNpmInventory: vi.fn(actual.collectNpmInventory) };
});
vi.mock('./evidence/uv.js', async (original) => {
  const actual = await original<typeof import('./evidence/uv.js')>();
  return { ...actual, collectUvMetadata: vi.fn(actual.collectUvMetadata) };
});

vi.mock('./evidence/npm-graph.js', async (original) => {
  const actual = await original<typeof import('./evidence/npm-graph.js')>();
  return { ...actual, enrichNpmEvidence: vi.fn(actual.enrichNpmEvidence) };
});
vi.mock('./evidence/uv-graph.js', async (original) => {
  const actual = await original<typeof import('./evidence/uv-graph.js')>();
  return { ...actual, reconcileUvGraph: vi.fn(actual.reconcileUvGraph) };
});
vi.mock('./github-read.js', async (original) => {
  const actual = await original<typeof import('./github-read.js')>();
  return { ...actual, createGithubReadSession: vi.fn(actual.createGithubReadSession) };
});

const context = { ok: true, status: 'disabled', dependencies: [], reasons: [] };

function configured(
  revision: { repository: unknown; sha: string },
  npm: string[] = ['.'],
  uv: string[] = ['.'],
): DependabotRootsOutcome {
  return {
    kind: 'roots',
    revision: revision as never,
    npm: { kind: 'roots', roots: npm },
    uv: { kind: 'roots', roots: uv },
  };
}

async function uvPipeline(
  dependabot?: (revision: { repository: unknown; sha: string }) => DependabotRootsOutcome,
  repository?: unknown,
) {
  const fixture = uvMetadataScenario('empty');
  const { binding } = fixture.input;
  // The snapshot's revision carries the runtime's repository, as `withTrustedSnapshot` copies it.
  const configRevision = repository
    ? { ...fixture.input.configRevision, repository }
    : fixture.input.configRevision;
  const registryFetch = vi.fn(async () => {
    throw new Error('unexpected registry request');
  });
  const collectors = createEvidenceCollectors({
    binding,
    dependabot: (dependabot ?? configured)(configRevision),
    registryFetch,
    now: () => 0,
    deadline: w2EvidenceLimits().totalTimeoutMs,
  });
  const trusted = { binding, baseSha: binding.baseSha, contextRevision: configRevision, context };
  const result = await assembleReviewPacket({
    trusted,
    isCurrent: () => true,
    openSession: async () => {
      const opened = await openEvidenceSession({
        binding,
        fetch: fixture.fetch,
        now: () => 0,
        deadline: w2EvidenceLimits().totalTimeoutMs,
      });
      if (opened.kind !== 'ready') throw new Error('expected a D1 session');
      return opened.session;
    },
    collectors,
    inventorySource: null,
  });
  return { result, requests: fixture.requests, registryFetch };
}

test('runs the real collectors through one owner-bound session into a validated packet', async () => {
  const { result, registryFetch } = await uvPipeline();
  expect(result.kind, JSON.stringify(result)).toBe('ready');
  if (result.kind !== 'ready') return;
  expect(result.packet.coverage.uv.status).not.toBe('unavailable');
  expect(result.packet.coverage.npm.status).toBe('not_applicable');
  expect(registryFetch).not.toHaveBeenCalled();
});
test('keeps the npm and uv collector results for a mixed-case GITHUB_REPOSITORY', async () => {
  // The fixture binds `example/consumer`, lowercased as every parsed binding is; the runner may
  // report the same repository in any case.
  const runtime = parseRuntime({
    INPUT_GITHUB_TOKEN: 'read-token',
    INPUT_APP_TOKEN: 'app-token',
    INPUT_CI_WORKFLOW: '.github/workflows/ci.yml',
    INPUT_JOB_TIMEOUT_MINUTES: '18',
    GITHUB_REPOSITORY: 'Example/Consumer',
    GITHUB_REPOSITORY_ID: '101',
  });
  if (!runtime) throw new Error('expected runtime');
  const { result } = await uvPipeline(undefined, runtime.repository);
  // Before the runtime lowercased it, both collectors refused the revision as malformed.
  expect(result.kind, JSON.stringify(result)).toBe('ready');
  if (result.kind !== 'ready') return;
  expect(result.packet.coverage.npm.status).toBe('not_applicable');
  expect(result.packet.coverage.uv.status).not.toBe('unavailable');
  expect(result.packet.sources.some((source) => source.id.startsWith('uv:source:'))).toBe(true);
});
test("carries each collector's own not-applicable proof, with no shared source", async () => {
  const { result } = await uvPipeline();
  if (result.kind !== 'ready') throw new Error('expected a packet');
  expect(result.packet.coverage.npm).toMatchObject({ status: 'not_applicable' });
  expect(result.packet.coverage.actions).toMatchObject({ status: 'not_applicable' });
  expect(result.packet.sources.some((source) => source.id.startsWith('uv:source:'))).toBe(true);
});

test('gives the collectors the snapshot revision, exact roots, and the configured limits', async () => {
  vi.mocked(npmModule.collectNpmInventory).mockClear();
  vi.mocked(uvModule.collectUvMetadata).mockClear();
  const fixture = uvMetadataScenario('empty');
  const revision = fixture.input.configRevision;
  await uvPipeline((rev) => configured(rev, ['web'], ['py', '.']));
  expect(npmModule.collectNpmInventory).toHaveBeenCalledWith(
    expect.objectContaining({
      roots: ['web'],
      configRevision: revision,
      limits: w2EvidenceLimits().npm,
    }),
    expect.anything(),
  );
  expect(uvModule.collectUvMetadata).toHaveBeenCalledWith(
    expect.objectContaining({
      roots: ['py', '.'],
      configRevision: revision,
      limits: w2EvidenceLimits().uv,
    }),
    expect.anything(),
  );
});

test('passes no configured roots when the Dependabot file is absent', async () => {
  vi.mocked(npmModule.collectNpmInventory).mockClear();
  vi.mocked(uvModule.collectUvMetadata).mockClear();
  const { result } = await uvPipeline((revision) => ({
    kind: 'absent',
    revision: revision as never,
  }));
  expect(result.kind).toBe('ready');
  expect(npmModule.collectNpmInventory).toHaveBeenCalledWith(
    expect.objectContaining({ roots: [] }),
    expect.anything(),
  );
  expect(uvModule.collectUvMetadata).toHaveBeenCalledWith(
    expect.objectContaining({ roots: [] }),
    expect.anything(),
  );
});

test.each([
  ['an unreadable file', { kind: 'unavailable', reason: 'rate_limit' } as DependabotRootsOutcome],
  [
    'an unsupported ecosystem entry',
    {
      kind: 'roots',
      revision: {
        repository: { id: 101, owner: 'example', name: 'consumer' },
        sha: 'b'.repeat(40),
      },
      npm: { kind: 'unavailable', reason: 'rate_limit' },
      uv: { kind: 'unavailable', reason: 'rate_limit' },
    } as DependabotRootsOutcome,
  ],
])('reports %s as unavailable coverage without invoking the collector', async (_label, outcome) => {
  vi.mocked(npmModule.collectNpmInventory).mockClear();
  vi.mocked(uvModule.collectUvMetadata).mockClear();
  const { result } = await uvPipeline(() => outcome);
  if (result.kind !== 'ready') throw new Error(`expected a packet: ${JSON.stringify(result)}`);
  expect(result.packet.coverage.npm).toEqual({
    status: 'unavailable',
    reasons: ['rate_limit'],
    sourceIds: ['npm-roots-gap'],
  });
  expect(result.packet.coverage.uv).toEqual({
    status: 'unavailable',
    reasons: ['rate_limit'],
    sourceIds: ['uv-roots-gap'],
  });
  expect(npmModule.collectNpmInventory).not.toHaveBeenCalled();
  expect(uvModule.collectUvMetadata).not.toHaveBeenCalled();
});

test('never turns a collector without an inventory into an empty fragment', async () => {
  const fixture = uvMetadataScenario('empty');
  const { binding, configRevision } = fixture.input;
  const collectors = createEvidenceCollectors({
    binding,
    dependabot: configured(configRevision),
    registryFetch: async () => new Response(null, { status: 500 }),
    now: () => 0,
    deadline: w2EvidenceLimits().totalTimeoutMs,
  });
  const obsolete = {
    discoverFiles: async () => ({ kind: 'obsolete' }),
    readFile: async () => ({ kind: 'invalid' }),
    readComparison: async () => ({ kind: 'unavailable' }),
    close: () => undefined,
  } as unknown as GithubReadSession;
  // An obsolete read means the attempt's evidence moved underneath it, which is a conflict.
  for (const ecosystem of ['npm', 'actions', 'uv'] as const)
    await expect(collectors[ecosystem](obsolete)).resolves.toEqual({
      kind: 'unavailable',
      reason: 'conflict',
    });
  await expect(
    assembleReviewPacket({
      trusted: {
        binding,
        baseSha: binding.baseSha,
        contextRevision: configRevision,
        context,
      },
      isCurrent: () => true,
      openSession: async () => obsolete,
      collectors,
      inventorySource: null,
    }),
  ).resolves.toEqual({ kind: 'incomplete', gaps: [{ source: 'npm', reason: 'conflict' }] });
});

test('keeps the registry capability separate from the GitHub fetch', async () => {
  const fixture = npmScenario(2, false, 'empty', true);
  const githubUrls: string[] = [];
  const registryUrls: string[] = [];
  const registryFetch = async (url: string) => {
    registryUrls.push(url);
    const [name, version] = new URL(url).pathname.slice(1).split('/').map(decodeURIComponent);
    return new Response(
      JSON.stringify({
        _id: `${name}@${version}`,
        name,
        version,
        dist: { integrity: `sha512-${Buffer.alloc(64, 7).toString('base64')}` },
        scripts: { install: version === '1.0.0' ? 'node old.js' : 'node new.js' },
      }),
      { headers: { 'content-type': 'application/json' } },
    );
  };
  const { binding } = fixture;
  const configRevision = fixture.expected.contextRevision;
  const collectors = createEvidenceCollectors({
    binding,
    dependabot: configured(configRevision),
    registryFetch,
    now: () => 0,
    deadline: w2EvidenceLimits().totalTimeoutMs,
  });
  const notApplicable = (ecosystem: 'actions' | 'uv') => async () => ({
    kind: 'complete' as const,
    ecosystem,
    coverage: { status: 'not_applicable', reasons: [], sourceIds: ['other'] },
    changes: [],
    sources: [],
    findings: [],
    relationships: [],
    reachability: [],
  });
  const result = await assembleReviewPacket({
    trusted: fixture.expected,
    isCurrent: () => true,
    openSession: async () => {
      const opened = await openEvidenceSession({
        binding,
        fetch: async (url, init) => {
          githubUrls.push(url);
          return fixture.fetch(url, init);
        },
        now: () => 0,
        deadline: w2EvidenceLimits().totalTimeoutMs,
      });
      if (opened.kind !== 'ready') throw new Error('expected a D1 session');
      return opened.session;
    },
    collectors: { ...collectors, actions: notApplicable('actions'), uv: notApplicable('uv') },
    inventorySource: fixture.absent,
  });
  expect(result.kind, JSON.stringify(result)).toBe('ready');
  if (result.kind !== 'ready') return;
  expect(registryUrls.length).toBeGreaterThan(0);
  expect(registryUrls.every((url) => url.startsWith('https://registry.npmjs.org/'))).toBe(true);
  expect(githubUrls.every((url) => url.startsWith('https://api.github.com/'))).toBe(true);
  expect(result.packet.findings.length).toBeGreaterThan(0);
  expect(result.packet.relationships.length).toBeGreaterThan(0);
});

test('maps a failed or exhausted session to unavailable instead of throwing', async () => {
  const fixture = uvMetadataScenario('empty');
  await expect(
    openEvidenceSession({
      binding: fixture.input.binding,
      fetch: async () => new Response(null, { status: 500 }),
      now: () => 0,
      deadline: w2EvidenceLimits().totalTimeoutMs,
    }),
  ).resolves.toEqual({ kind: 'unavailable' });
});

async function readySession() {
  const fixture = uvMetadataScenario('empty');
  const opened = await openEvidenceSession({
    binding: fixture.input.binding,
    fetch: fixture.fetch,
    now: () => 0,
    deadline: w2EvidenceLimits().totalTimeoutMs,
  });
  if (opened.kind !== 'ready') throw new Error('expected a D1 session');
  const { binding, configRevision } = fixture.input;
  return {
    session: opened.session,
    collectors: createEvidenceCollectors({
      binding,
      dependabot: configured(configRevision),
      registryFetch: async () => new Response('{}'),
      now: () => 0,
      deadline: w2EvidenceLimits().totalTimeoutMs,
    }),
  };
}

test("forwards the uv graph's coverage, findings, relationships, and optional reachability unchanged", async () => {
  const { session, collectors } = await readySession();
  const graph = {
    kind: 'inventory',
    coverage: { status: 'available', reasons: [], sourceIds: ['s'] },
    changes: [{ id: 'c' }],
    sources: [{ id: 's' }],
    findings: [{ id: 'f' }],
    relationships: [{ id: 'r' }],
    optionalRelationships: [{ id: 'second' }],
    reachability: [{ id: 'verdict' }],
  };
  vi.mocked(uvGraphModule.reconcileUvGraph).mockReturnValueOnce(graph as never);
  await expect(collectors.uv(session)).resolves.toEqual({
    kind: 'complete',
    ecosystem: 'uv',
    coverage: graph.coverage,
    changes: graph.changes,
    sources: graph.sources,
    findings: graph.findings,
    relationships: graph.relationships,
    optionalRelationships: graph.optionalRelationships,
    reachability: graph.reachability,
  });
});

test("forwards the npm graph's optional reachability evidence to the assembler", async () => {
  const { session, collectors } = await readySession();
  const graph = {
    kind: 'inventory',
    coverage: { status: 'available', reasons: [], sourceIds: ['s'] },
    changes: [{ id: 'c' }],
    sources: [{ id: 's' }],
    findings: [{ id: 'f' }],
    relationships: [{ id: 'r' }],
    optionalRelationships: [{ id: 'second' }],
    reachability: [{ id: 'verdict' }],
  };
  vi.mocked(npmGraphModule.enrichNpmEvidence).mockResolvedValueOnce(graph as never);
  await expect(collectors.npm(session)).resolves.toEqual({
    kind: 'complete',
    ecosystem: 'npm',
    coverage: graph.coverage,
    changes: graph.changes,
    sources: graph.sources,
    findings: graph.findings,
    relationships: graph.relationships,
    optionalRelationships: graph.optionalRelationships,
    reachability: graph.reachability,
  });
});

test.each([
  ['uv', { kind: 'unavailable', reason: 'budget' }],
  ['uv', { kind: 'invalid' }],
])('reports a %s graph result of %j as unavailable, not empty', async (_label, graph) => {
  const { session, collectors } = await readySession();
  vi.mocked(uvGraphModule.reconcileUvGraph).mockReturnValueOnce(graph as never);
  await expect(collectors.uv(session)).resolves.toEqual({
    kind: 'unavailable',
    reason: (graph as { reason?: string }).reason ?? 'malformed',
  });
});

test('keeps the cap that stopped uv metadata or its graph, with the count it measured', async () => {
  const { session, collectors } = await readySession();
  const graphCap = {
    kind: 'unavailable',
    reason: 'budget',
    limit: 'w2.graph.maxGraphWork',
    count: limit('w2.graph.maxGraphWork') + 1,
  };
  vi.mocked(uvGraphModule.reconcileUvGraph).mockReturnValueOnce(graphCap as never);
  await expect(collectors.uv(session)).resolves.toEqual(graphCap);
  const metadataCap = {
    kind: 'unavailable',
    reason: 'budget',
    limit: 'w2.uv.maxRetainedBytes',
    count: limit('w2.uv.maxRetainedBytes') + 1,
  };
  vi.mocked(uvModule.collectUvMetadata).mockResolvedValueOnce(metadataCap as never);
  await expect(collectors.uv(session)).resolves.toEqual(metadataCap);
});

test('keeps the cap that stopped N1, and drops a cap beside any reason but budget', async () => {
  const { session, collectors } = await readySession();
  const capped = {
    kind: 'unavailable',
    reason: 'budget',
    limit: 'w2.npm.maxRetainedBytes',
    count: limit('w2.npm.maxRetainedBytes') + 1,
  };
  vi.mocked(npmModule.collectNpmInventory).mockResolvedValueOnce(capped as never);
  await expect(collectors.npm(session)).resolves.toEqual(capped);
  vi.mocked(uvModule.collectUvMetadata).mockResolvedValueOnce({
    ...capped,
    reason: 'permission',
  } as never);
  await expect(collectors.uv(session)).resolves.toEqual({
    kind: 'unavailable',
    reason: 'permission',
  });
});

// End to end (#469): a real collector stopped at its retained cap, through packet assembly and the
// measured run, names that cap in the incomplete-run message.
test.each([
  ['npm', 'limits.evidenceBytes.npmRetained', 'w2.npm.maxRetainedBytes'],
  ['actions', 'limits.evidenceBytes.actionsRetained', 'w2.actions.maxRetainedBytes'],
] as const)(
  'an incomplete run names the cap that stopped the real %s collector',
  async (ecosystem, setting, id) => {
    const fixture = ecosystem === 'npm' ? npmScenario(2) : actionsScenario();
    const { binding } = fixture;
    const configRevision = { repository: binding.repository, sha: 'c'.repeat(40) };
    const research = vi.fn();
    await atSettings({ [setting]: 1 }, async () => {
      const collectors = createEvidenceCollectors({
        binding,
        dependabot: configured(configRevision, ecosystem === 'npm' ? ['.'] : [], []),
        registryFetch: async () => {
          throw new Error('unexpected registry request');
        },
        now: () => 0,
        deadline: w2EvidenceLimits().totalTimeoutMs,
      });
      const assembled = await assembleReviewPacket({
        trusted: { binding, baseSha: binding.baseSha, contextRevision: configRevision, context },
        isCurrent: () => true,
        openSession: async () => {
          const opened = await openEvidenceSession({
            binding,
            fetch: fixture.fetch,
            now: () => 0,
            deadline: w2EvidenceLimits().totalTimeoutMs,
          });
          if (opened.kind !== 'ready') throw new Error('expected a D1 session');
          return opened.session;
        },
        collectors,
        inventorySource: null,
      });
      expect(assembled).toEqual({
        kind: 'incomplete',
        gaps: [{ source: ecosystem, reason: 'budget', limit: id, count: expect.any(Number) }],
      });
      if (assembled.kind !== 'incomplete') throw new Error('expected an incomplete packet');
      const { count } = assembled.gaps[0];
      expect(count).toBeGreaterThan(1);
      const measured = await measureAssembled(assembled, research, () => 'ready');
      expect(research).not.toHaveBeenCalled();
      expect(incompleteRunMessage(measured.result)).toBe(
        `${ecosystem} collection stopped at ${id}: measured ${count}, over the cap of 1 (bytes)`,
      );
    });
  },
);

test('reports an unusable N2 result as unavailable, not as the unenriched inventory', async () => {
  const fixture = npmScenario(2, false, 'empty', true);
  const opened = await openEvidenceSession({
    binding: fixture.binding,
    fetch: fixture.fetch,
    now: () => 0,
    deadline: w2EvidenceLimits().totalTimeoutMs,
  });
  if (opened.kind !== 'ready') throw new Error('expected a D1 session');
  const configRevision = fixture.expected.contextRevision;
  const collectors = createEvidenceCollectors({
    binding: fixture.binding,
    dependabot: configured(configRevision),
    registryFetch: async () => new Response('{}'),
    now: () => 0,
    deadline: w2EvidenceLimits().totalTimeoutMs,
  });
  vi.mocked(npmGraphModule.enrichNpmEvidence).mockResolvedValueOnce({
    kind: 'unavailable',
    reason: 'budget',
  } as never);
  await expect(collectors.npm(opened.session)).resolves.toEqual({
    kind: 'unavailable',
    reason: 'budget',
  });
  // A packet cap that stopped N2 stays named beside the reason, with the count it measured.
  const capped = { kind: 'unavailable', reason: 'budget', limit: 'packet.changes', count: 143 };
  vi.mocked(npmGraphModule.enrichNpmEvidence).mockResolvedValueOnce(capped as never);
  await expect(collectors.npm(opened.session)).resolves.toEqual(capped);
});

test.each([
  ['the time left before the deadline', 100_000, 40_000, 60_000],
  ['the full 240,000 ms when more than that remains', 900_000, 0, 240_000],
])('limits the session to %s', async (_label, deadline, now, expected) => {
  vi.mocked(readModule.createGithubReadSession).mockClear();
  const fixture = uvMetadataScenario('empty');
  await openEvidenceSession({
    binding: fixture.input.binding,
    fetch: fixture.fetch,
    now: () => now,
    deadline,
  });
  expect(readModule.createGithubReadSession).toHaveBeenCalledWith(
    expect.objectContaining({
      limits: expect.objectContaining({
        totalTimeoutMs: expected,
        maxRequests: 160,
        maxTotalBytes: 12 * 1024 * 1024,
      }),
    }),
    expect.anything(),
  );
});

test.each([
  ['the time left before the deadline', 100_000, 40_000, 60_000],
  ['the full 240,000 ms when more than that remains', 900_000, 0, 240_000],
])(
  'limits registry enrichment to %s and the registry share scaled from npm members',
  async (_label, deadline, now, expected) => {
    const fixture = npmScenario(2, false, 'empty', true);
    const opened = await openEvidenceSession({
      binding: fixture.binding,
      fetch: fixture.fetch,
      now: () => 0,
      deadline: w2EvidenceLimits().totalTimeoutMs,
    });
    if (opened.kind !== 'ready') throw new Error('expected a D1 session');
    const configRevision = fixture.expected.contextRevision;
    const seen: { changes: { ecosystem: string; basis?: unknown }[] }[] = [];
    const collectors = createEvidenceCollectors({
      binding: fixture.binding,
      dependabot: configured(configRevision),
      registryFetch: async () => new Response('{}'),
      onNpmInventory: (inventory) => seen.push(inventory as never),
      now: () => now,
      deadline,
    });
    vi.mocked(npmGraphModule.enrichNpmEvidence).mockClear();
    await collectors.npm(opened.session);
    // The share counts the trusted inventory's npm members; declaration records are not members.
    const members = seen[0]?.changes.filter((c) => c.ecosystem === 'npm' && !('basis' in c));
    expect(members?.length).toBeGreaterThan(0);
    const share = collectionRegistryRequests(members?.length ?? 0);
    expect(share).toBeLessThan(w2EvidenceLimits().registry.maxRequests);
    expect(npmGraphModule.enrichNpmEvidence).toHaveBeenCalledWith(
      expect.objectContaining({
        limits: expect.objectContaining({
          totalTimeoutMs: expected,
          maxRequests: share,
          maxTotalBytes: 4 * 1024 * 1024,
        }),
      }),
      expect.anything(),
    );
  },
);

test('counts only npm members of the inventory for the registry share, not declarations or other ecosystems', async () => {
  const { session, collectors } = await readySession();
  const change = (id: string, ecosystem: string, role: string, kind: string, extra = {}) => ({
    id,
    ecosystem,
    role,
    kind,
    ...extra,
  });
  // Two npm members, one npm declaration record, and an Actions and a uv member: 5 records.
  vi.mocked(npmModule.collectNpmInventory).mockResolvedValueOnce({
    kind: 'inventory',
    changes: [
      change('a', 'npm', 'direct', 'update'),
      change('b', 'npm', 'transitive', 'addition'),
      change('decl', 'npm', 'direct', 'update', { basis: 'declaration' }),
      change('c', 'actions', 'direct', 'update'),
      change('d', 'uv', 'direct', 'update'),
    ],
  } as never);
  vi.mocked(npmGraphModule.enrichNpmEvidence).mockClear();
  vi.mocked(npmGraphModule.enrichNpmEvidence).mockResolvedValueOnce({ kind: 'invalid' } as never);
  await collectors.npm(session);
  // 5 + 2.5 × 2 = 10. Counting all 5 records would give 18, and all 4 members (malware's
  // eligible count) 15.
  expect(npmGraphModule.enrichNpmEvidence).toHaveBeenCalledWith(
    expect.objectContaining({ limits: expect.objectContaining({ maxRequests: 10 }) }),
    expect.anything(),
  );
});

test('hands the authentic npm inventory to the caller for upstream research', async () => {
  const fixture = npmScenario(2, false, 'empty', true);
  const opened = await openEvidenceSession({
    binding: fixture.binding,
    fetch: fixture.fetch,
    now: () => 0,
    deadline: w2EvidenceLimits().totalTimeoutMs,
  });
  if (opened.kind !== 'ready') throw new Error('expected a D1 session');
  const configRevision = fixture.expected.contextRevision;
  const seen: unknown[] = [];
  const collectors = createEvidenceCollectors({
    binding: fixture.binding,
    dependabot: configured(configRevision),
    registryFetch: async () => new Response('{}'),
    onNpmInventory: (inventory) => seen.push(inventory),
    now: () => 0,
    deadline: w2EvidenceLimits().totalTimeoutMs,
  });
  await collectors.npm(opened.session);
  expect(seen).toHaveLength(1);
  expect(seen[0]).toMatchObject({ kind: 'inventory', binding: fixture.binding });
});

test('opens the evidence session with a request timeout no longer than the time left', async () => {
  vi.mocked(readModule.createGithubReadSession).mockClear();
  const fixture = uvMetadataScenario('empty');
  const opened = await openEvidenceSession({
    binding: fixture.input.binding,
    fetch: fixture.fetch,
    now: () => 0,
    deadline: 5_000,
  });
  expect(opened.kind).toBe('ready');
  expect(readModule.createGithubReadSession).toHaveBeenCalledWith(
    expect.objectContaining({
      limits: expect.objectContaining({ totalTimeoutMs: 5_000, requestTimeoutMs: 5_000 }),
    }),
    expect.anything(),
  );
});

test('wires every W2 reader limit to its own register entry', () => {
  // Each value's path under w2EvidenceLimits() names its register id: session.maxPages is
  // w2.session.maxPages. The values are read from the register, never from a production constant.
  const wired = leaves(w2EvidenceLimits(), 'w2');
  for (const [id, value] of wired) expect(value, id).toBe(REGISTER.get(id)?.value);
  // Every w2 register entry is wired, so none is left to a hard-coded value. A setting's hard
  // maximum is not a reader limit: check:limits checks the setting's default against it.
  const maxima = new Set(
    [...REGISTER.values()].flatMap((entry) =>
      entry.configurable?.maximum ? [entry.configurable.maximum] : [],
    ),
  );
  expect(wired.map(([id]) => id).sort()).toEqual(
    [...REGISTER.keys()].filter((id) => id.startsWith('w2.') && !maxima.has(id)).sort(),
  );
  expect(maxima.has('w2.actions.maxWorkflowsMax')).toBe(true);
});

test('the npm, uv and Actions readers inherit or override the session file cap', () => {
  const session = w2EvidenceLimits().session.maxFileBytes;
  expect(session).toBe(limit('w2.session.maxFileBytes'));
  // Every reader takes its bytes from the session, so a file over the session cap never reaches
  // it; each reader's own cap can only lower the bound.
  const padded = (prefix: string, size: number) =>
    new TextEncoder().encode(`${prefix}#${'x'.repeat(size - prefix.length - 2)}\n`);
  // uv and npm inherit: each cap is a copy of the session cap, so they refuse at the same byte
  // (src/evidence/npm.test.ts pins the npm reader's boundary at its registered cap).
  for (const id of ['w2.uv.maxFileBytes', 'w2.npm.maxFileBytes'] as const) {
    expect(REGISTER.get(id)?.basis, id).toMatchObject({
      kind: 'derived',
      inputs: ['w2.session.maxFileBytes'],
    });
    expect(limit(id), id).toBe(session);
  }
  expect(w2EvidenceLimits().uv.maxFileBytes).toBe(session);
  expect(w2EvidenceLimits().npm.maxFileBytes).toBe(session);
  expect(readToml(padded('a = 1\n', session), w2EvidenceLimits().uv)).toMatchObject({
    kind: 'parsed',
  });
  expect(readToml(padded('a = 1\n', session + 1), w2EvidenceLimits().uv)).toEqual({
    kind: 'unavailable',
    reason: 'budget',
  });
  // Actions overrides with GitHub's own, lower workflow file limit, so a workflow the session
  // returns whole can still be refused by the reader.
  expect(REGISTER.get('w2.actions.maxFileBytes')?.basis.kind).not.toBe('derived');
  expect(limit('w2.actions.maxFileBytes')).toBeLessThan(session);
  const actions = w2EvidenceLimits().actions.maxFileBytes;
  expect(readWorkflow(padded('jobs: {}\n', actions), w2EvidenceLimits().actions)).toMatchObject({
    kind: 'parsed',
  });
  expect(readWorkflow(padded('jobs: {}\n', actions + 1), w2EvidenceLimits().actions)).toEqual({
    kind: 'unavailable',
    reason: 'budget',
  });
});
