import { afterEach, describe, expect, test, vi } from 'vite-plus/test';
import { upstreamScenario } from '../tests/parity/upstream.js';
import * as advisoryModule from './evidence/advisories.js';
import * as npmRegistryModule from './evidence/npm-registry.js';
import * as publishTimesModule from './evidence/npm-publish-times.js';
import { createResearchCache } from './evidence/research-cache.js';
import * as signalReadModule from './evidence/policy-signals-read.js';
import * as advisoryReadModule from './evidence/advisory-read.js';
import * as upstreamModule from './evidence/upstream.js';
import * as upstreamReadModule from './evidence/upstream-read.js';
import * as policySignalsModule from './evidence/policy-signals.js';
import {
  evidenceReadAllocation,
  evidenceReadEnvelope,
  researchShareParameters,
  researchShareUnits,
  researchShares,
} from './budget.js';
import { registered, registerShareParameters } from '../tests/parity/shares.js';
import { researchOrder, runResearch, type ResearchObservation } from './research.js';
import { limit, WORK_SUB_UNITS } from './limits.js';
import type { PacketChange } from './schema.js';
import * as schemaModule from './schema.js';
import { validateReviewPacket } from './schema.js';
import { researchPacketBytes } from './revalidation.js';

vi.mock('./evidence/advisories.js', async (original) => {
  const actual = await original<typeof import('./evidence/advisories.js')>();
  return { ...actual, enrichAdvisories: vi.fn(actual.enrichAdvisories) };
});
vi.mock('./evidence/upstream.js', async (original) => {
  const actual = await original<typeof import('./evidence/upstream.js')>();
  return { ...actual, enrichUpstream: vi.fn(actual.enrichUpstream) };
});
vi.mock('./evidence/policy-signals.js', async (original) => {
  const actual = await original<typeof import('./evidence/policy-signals.js')>();
  return { ...actual, enrichPolicySignals: vi.fn(actual.enrichPolicySignals) };
});
vi.mock('./evidence/npm-registry.js', async (original) => {
  const actual = await original<typeof import('./evidence/npm-registry.js')>();
  return { ...actual, createNpmRegistryReader: vi.fn(actual.createNpmRegistryReader) };
});
vi.mock('./evidence/npm-publish-times.js', async (original) => {
  const actual = await original<typeof import('./evidence/npm-publish-times.js')>();
  return { ...actual, createNpmPublishTimeReader: vi.fn(actual.createNpmPublishTimeReader) };
});
vi.mock('./evidence/policy-signals-read.js', async (original) => {
  const actual = await original<typeof import('./evidence/policy-signals-read.js')>();
  return { ...actual, createPolicySignalReader: vi.fn(actual.createPolicySignalReader) };
});
const closed: string[] = [];
const actualSchema = await vi.importActual<typeof import('./schema.js')>('./schema.js');
vi.mock('./evidence/advisory-read.js', async (original) => {
  const actual = await original<typeof import('./evidence/advisory-read.js')>();
  const track = (name: string, create: typeof actual.createAdvisoryReader) =>
    vi.fn((...args: Parameters<typeof actual.createAdvisoryReader>) => {
      const reader = create(...args);
      if (reader.kind !== 'ready') return reader;
      return { ...reader, close: () => (reader.close(), closed.push(name)) };
    });
  return {
    ...actual,
    createAdvisoryReader: track('advisory', actual.createAdvisoryReader),
    createMalwareReader: track('malware', actual.createMalwareReader),
  };
});
vi.mock('./evidence/upstream-read.js', async (original) => {
  const actual = await original<typeof import('./evidence/upstream-read.js')>();
  return {
    ...actual,
    createUpstreamReader: vi.fn((...args: Parameters<typeof actual.createUpstreamReader>) => {
      const opened = actual.createUpstreamReader(...args);
      if (opened.kind !== 'ready') return opened;
      return {
        ...opened,
        reader: {
          ...opened.reader,
          close: () => (opened.reader.close(), closed.push('upstream')),
        },
      };
    }),
  };
});
vi.mock('./schema.js', async (original) => {
  const actual = await original<typeof import('./schema.js')>();
  return { ...actual, validateReviewPacket: vi.fn(actual.validateReviewPacket) };
});

const evaluationTime = Date.parse('2026-11-07T00:00:00Z');
type Packet = Awaited<ReturnType<typeof scenario>>['packet'];
const RESEARCH_CATEGORIES = ['upstream', 'installScript', 'vulnerability', 'malware'] as const;
const MALFORMED = { status: 'unavailable', reasons: ['malformed'], sourceIds: [] };

/**
 * Counts members that carry enrichment: a non-basis change that differs from its collected version and
 * has a research category beyond unavailable. Reverted members are unavailable, so they do not count.
 */
function enrichedMembers(candidate: unknown, collected: Packet): number {
  const { changes } = candidate as {
    changes: { id: string; basis?: unknown; evidence: Record<string, { status: string }> }[];
  };
  const before = new Map(collected.changes.map((change) => [change.id, change]));
  // A member is enriched when research gave one of its categories evidence it did not have.
  return changes.filter((change) => {
    const collectedEvidence = before.get(change.id)?.evidence as
      | Record<string, unknown>
      | undefined;
    return (
      !('basis' in change) &&
      RESEARCH_CATEGORIES.some(
        (key) =>
          ['available', 'partial'].includes(change.evidence[key]?.status ?? '') &&
          JSON.stringify(change.evidence[key]) !== JSON.stringify(collectedEvidence?.[key]),
      )
    );
  }).length;
}

afterEach(() => {
  vi.mocked(schemaModule.validateReviewPacket).mockImplementation(
    actualSchema.validateReviewPacket,
  );
});

async function scenario(options: Parameters<typeof upstreamScenario>[0] = {}) {
  const fixture = await upstreamScenario(options);
  const candidate = {
    version: 1,
    ...fixture.expected,
    changes: fixture.input.changes,
    sources: fixture.input.sources,
    findings: fixture.input.findings,
    coverage: fixture.coverage,
    relationships: fixture.relationships,
    reachability: [],
    retryAfter: null,
  };
  const validated = validateReviewPacket(candidate, fixture.expected);
  if (!validated.ok) throw new Error(`fixture packet: ${JSON.stringify(validated)}`);
  return { fixture, packet: validated.packet };
}

/** The optional share each upstream reader opened with, in order; the signals one has none. */
const optionalRequests = () =>
  vi
    .mocked(upstreamReadModule.createUpstreamReader)
    .mock.calls.map(([, dependencies]) => dependencies.optionalRequests);

function base(
  fixture: Awaited<ReturnType<typeof upstreamScenario>>,
  packet: Awaited<ReturnType<typeof scenario>>['packet'],
) {
  return {
    packet,
    trusted: fixture.expected,
    npmInventory: fixture.npm,
    comparison: null,
    fetch: fixture.fetch as (url: string, init: RequestInit) => Promise<Response>,
    now: () => 0,
    deadline: 240_000,
    evaluationTime,
  };
}

test('feeds upstream proofs to advisory lookup and signals, and returns a revalidated packet', async () => {
  const { fixture, packet } = await scenario({ vulnerableNpm: true });
  const result = await runResearch(base(fixture, packet));
  expect(result.kind).toBe('ready');
  if (result.kind !== 'ready') return;
  expect(result.unavailable).toEqual([]);
  const reviewed = fixture.requests
    .filter((url) => url.includes('/advisories') && url.includes('type=reviewed'))
    .map((url) => decodeURIComponent(new URL(url).search));
  // The npm target needs a public-identity proof and the Actions target an Actions mapping.
  expect(reviewed.some((query) => query.includes('ecosystem=npm&affects=orbit@2.0.0'))).toBe(true);
  expect(
    reviewed.some((query) => query.includes('ecosystem=actions&affects=fixture/action@2.0.0')),
  ).toBe(true);
  const malware = fixture.requests
    .filter((url) => url.includes('/advisories') && url.includes('type=malware'))
    .map((url) => decodeURIComponent(new URL(url).search));
  expect(malware.some((query) => query.includes('ecosystem=npm&affects=orbit@2.0.0'))).toBe(true);
  expect(result.packet.findings.some((finding) => finding.kind === 'vulnerability')).toBe(true);
  const kinds = new Set(result.packet.sources.map((source) => source.kind));
  for (const kind of ['release', 'advisory', 'malware', 'publishTime'])
    expect(kinds.has(kind as never)).toBe(true);
  expect(result.upstreamAttempts.length).toBeGreaterThan(0);
  expect(result.signalAttempts.length).toBeGreaterThan(0);
});

test('reads npm publishing and license metadata for both versions, and reports a changed license', async () => {
  const { fixture, packet } = await scenario();
  const licenses: Record<string, string> = { '1.0.0': 'MIT', '2.0.0': 'Apache-2.0' };
  const result = await runResearch({
    ...base(fixture, packet),
    fetch: async (url: string, init: RequestInit) => {
      const response = await fixture.fetch(url, init);
      const version = /^https:\/\/registry\.npmjs\.org\/orbit\/([^/]+)$/u.exec(url)?.[1];
      if (!version) return response;
      const metadata = (await response.json()) as Record<string, unknown>;
      return Response.json({ ...metadata, license: licenses[version] });
    },
  });
  expect(result.kind).toBe('ready');
  if (result.kind !== 'ready') return;
  expect(result.unavailable).toEqual([]);
  const member = packet.changes.find(
    (change) => change.ecosystem === 'npm' && !('basis' in change) && change.to?.name === 'orbit',
  )!;
  const license = result.signalAttempts.filter(
    (attempt) => attempt.memberId === member.id && attempt.category === 'license',
  );
  expect(license.map(({ side, outcome }) => [side, outcome])).toEqual([
    ['base', 'available'],
    ['head', 'available'],
  ]);
  expect(result.packet.findings).toContainEqual(
    expect.objectContaining({
      memberId: member.id,
      kind: 'licenseChange',
      currentLicense: 'MIT',
      proposedLicense: 'Apache-2.0',
    }),
  );
  const enriched = result.packet.changes.find((change) => change.id === member.id)!;
  if ('basis' in enriched) throw new Error('expected a resolved npm change');
  expect(enriched.evidence.deprecation.status).toBe('available');
});

test('hands every stage the research byte bound of the collected packet', async () => {
  const { fixture, packet } = await scenario();
  const stages = [
    upstreamModule.enrichUpstream,
    advisoryModule.enrichAdvisories,
    policySignalsModule.enrichPolicySignals,
  ].map((stage) => vi.mocked(stage));
  for (const stage of stages) stage.mockClear();
  const result = await runResearch(base(fixture, packet));
  expect(result.kind).toBe('ready');
  const bound = researchPacketBytes(packet);
  expect(bound).toBeLessThan(limit('packet.bytes'));
  for (const stage of stages) {
    expect(stage).toHaveBeenCalledTimes(1);
    expect(stage.mock.calls[0][0]).toMatchObject({ packetBytes: bound });
  }
});

test('shares exact PyPI release reads between upstream evidence and policy signals', async () => {
  const { fixture, packet } = await scenario();
  const result = await runResearch(base(fixture, packet));
  expect(result.kind).toBe('ready');
  const releases = fixture.requests.filter((url) => {
    const target = new URL(url);
    return (
      target.origin === 'https://pypi.org' && /^\/pypi\/[^/]+\/[^/]+\/json$/u.test(target.pathname)
    );
  });
  expect(releases.length).toBeGreaterThan(0);
  for (const url of new Set(releases))
    expect(releases.filter((value) => value === url)).toHaveLength(1);
});

test('closes every reader it opened', async () => {
  const { fixture, packet } = await scenario();
  closed.length = 0;
  await runResearch(base(fixture, packet));
  expect(closed.sort()).toEqual(['advisory', 'malware', 'upstream', 'upstream']);
});

test('never reports research evidence as available when every public source fails', async () => {
  const { fixture, packet } = await scenario();
  const result = await runResearch({
    ...base(fixture, packet),
    fetch: async () => new Response(null, { status: 500 }),
  });
  expect(result.kind).toBe('ready');
  if (result.kind !== 'ready') return;
  expect(result.packet.coverage).toEqual(packet.coverage);
  expect(result.packet.findings).toEqual(packet.findings);
  expect(JSON.stringify(result.packet.changes)).not.toContain(
    '"vulnerability":{"status":"available"',
  );
});

test('records an unavailable stage with its reason and continues with the evidence it has', async () => {
  const { fixture, packet } = await scenario();
  vi.mocked(advisoryModule.enrichAdvisories).mockResolvedValueOnce({
    kind: 'unavailable',
    reason: 'budget',
  });
  const result = await runResearch(base(fixture, packet));
  expect(result.kind).toBe('ready');
  if (result.kind !== 'ready') return;
  expect(result.unavailable).toEqual([{ stage: 'advisories', reason: 'budget' }]);
  expect(result.upstreamAttempts.length).toBeGreaterThan(0);
});

test('records a stage whose reader stopped early as unavailable with the stop reason', async () => {
  const { fixture, packet } = await scenario();
  const actualUpstream = await vi.importActual<typeof import('./evidence/upstream-read.js')>(
    './evidence/upstream-read.js',
  );
  vi.mocked(upstreamReadModule.createUpstreamReader).mockImplementationOnce((...args) => {
    const opened = actualUpstream.createUpstreamReader(...args);
    if (opened.kind !== 'ready') return opened;
    return { ...opened, reader: { ...opened.reader, stopped: () => 'timeout' as const } };
  });
  await stopStageOnce('advisories', 'rate_limit');
  const result = await runResearch(base(fixture, packet));
  if (result.kind !== 'ready') throw new Error('research');
  expect(result.unavailable).toEqual([
    { stage: 'upstream', reason: 'timeout' },
    { stage: 'advisories', reason: 'rate_limit' },
  ]);
});

test('names the reader limit that stopped a stage to the observer', async () => {
  const { fixture, packet } = await scenario();
  const actualUpstream = await vi.importActual<typeof import('./evidence/upstream-read.js')>(
    './evidence/upstream-read.js',
  );
  vi.mocked(upstreamReadModule.createUpstreamReader).mockImplementationOnce((...args) => {
    const opened = actualUpstream.createUpstreamReader(...args);
    if (opened.kind !== 'ready') return opened;
    const reader = {
      ...opened.reader,
      stopped: () => 'budget' as const,
      stopLimit: () => 'maxRetainedBytes',
    };
    return { ...opened, reader };
  });
  const events: ResearchObservation[] = [];
  await runResearch({ ...base(fixture, packet), observe: (o) => events.push(o) });
  expect(events).toContainEqual({
    kind: 'stage-end',
    stage: 'upstream',
    outcome: 'unavailable',
    reason: 'budget',
    limit: 'maxRetainedBytes',
  });
});

test('reports each stage start and end to an observer, with the stop reason', async () => {
  const { fixture, packet } = await scenario();
  vi.mocked(advisoryModule.enrichAdvisories).mockResolvedValueOnce({
    kind: 'unavailable',
    reason: 'budget',
  });
  const events: ResearchObservation[] = [];
  await runResearch({
    ...base(fixture, packet),
    observe: (observation) => events.push(observation),
  });
  expect(events).toEqual([
    { kind: 'stage-start', stage: 'upstream' },
    { kind: 'stage-end', stage: 'upstream', outcome: 'enriched', reason: null },
    { kind: 'stage-start', stage: 'advisories' },
    { kind: 'stage-end', stage: 'advisories', outcome: 'unavailable', reason: 'budget' },
    { kind: 'stage-start', stage: 'signals' },
    { kind: 'stage-end', stage: 'signals', outcome: 'enriched', reason: null },
    { kind: 'stage-start', stage: 'revalidation' },
    { kind: 'stage-end', stage: 'revalidation', outcome: 'enriched', reason: null },
  ]);
});

test('ignores observer errors', async () => {
  const { fixture, packet } = await scenario();
  const result = await runResearch({
    ...base(fixture, packet),
    observe: () => {
      throw new Error('observer');
    },
  });
  expect(result.kind).toBe('ready');
  if (result.kind !== 'ready') return;
  expect(result.unavailable).toEqual([]);
});

/** Makes candidates that carry enrichment for two or more members fail validation, as an unattributable failure would. */
function failWhenTwoMembersEnriched(collected: Packet) {
  vi.mocked(schemaModule.validateReviewPacket).mockImplementation((candidate, trusted) =>
    enrichedMembers(candidate, collected) >= 2
      ? { ok: false, error: { category: 'reference', field: 'sources' } }
      : actualSchema.validateReviewPacket(candidate, trusted),
  );
}

/** Asserts the collected packet is the fallback: every non-basis change marked malformed. */
function expectMalformedFallback(packet: Packet, changes: Packet['changes']) {
  for (const change of changes) {
    if ('basis' in change) continue;
    const before = packet.changes.find((item) => item.id === change.id);
    for (const category of RESEARCH_CATEGORIES.filter((key) => key in change.evidence)) {
      const collected = before?.evidence[category];
      // Collected facts survive the fallback; only research placeholders become malformed.
      const placeholder =
        JSON.stringify(collected) ===
        JSON.stringify({ status: 'unavailable', reasons: ['missing'], sourceIds: [] });
      expect(change.evidence[category], `${change.id} ${category}`).toEqual(
        placeholder ? MALFORMED : collected,
      );
    }
  }
  expect(changes.map((change) => change.id)).toEqual(packet.changes.map((change) => change.id));
}

test('reports a failed revalidation to the observer', async () => {
  const { fixture, packet } = await scenario();
  failWhenTwoMembersEnriched(packet);
  const events: ResearchObservation[] = [];
  const result = await runResearch({
    ...base(fixture, packet),
    observe: (observation) => events.push(observation),
  });
  expect(events.at(-1)).toEqual({
    kind: 'stage-end',
    stage: 'revalidation',
    outcome: 'unavailable',
    reason: 'malformed',
  });
  if (result.kind !== 'ready') throw new Error('research');
  expectMalformedFallback(packet, result.packet.changes);
});

test('falls back to the collected packet when the enriched one fails validation', async () => {
  const { fixture, packet } = await scenario();
  failWhenTwoMembersEnriched(packet);
  const result = await runResearch(base(fixture, packet));
  if (result.kind !== 'ready') throw new Error('research');
  expect(result).toMatchObject({
    kind: 'ready',
    unavailable: expect.arrayContaining([{ stage: 'revalidation', reason: 'malformed' }]),
    upstreamAttempts: [],
    signalAttempts: [],
  });
  expect(result.packet.coverage).toEqual(packet.coverage);
  expect(result.packet.findings).toEqual(packet.findings);
  expect(result.packet.sources).toEqual(packet.sources);
  expectMalformedFallback(packet, result.packet.changes);
});

test('sends no credentials to any public source', async () => {
  const { fixture, packet } = await scenario();
  const headers: Record<string, string>[] = [];
  await runResearch({
    ...base(fixture, packet),
    fetch: async (url, init) => {
      headers.push(Object.fromEntries(new Headers(init.headers)));
      return fixture.fetch(url, init);
    },
  });
  expect(headers.length).toBeGreaterThan(0);
  for (const sent of headers) expect(sent).not.toHaveProperty('authorization');
});

const GRAPHQL = 'https://api.github.com/graphql';
/** The upstream readers' dependencies from the calls since `from`: the stage's, then signals'. */
function upstreamReaderDeps(from: number) {
  return vi
    .mocked(upstreamReadModule.createUpstreamReader)
    .mock.calls.slice(from)
    .map(([, deps]) => deps);
}
async function monorepoRun(githubToken: boolean | undefined) {
  const { fixture, packet } = await scenario({ monorepo: true });
  const from = vi.mocked(upstreamReadModule.createUpstreamReader).mock.calls.length;
  const result = await runResearch({
    ...base(fixture, packet),
    ...(githubToken === undefined ? {} : { githubToken }),
  });
  const github = fixture.requests.filter((url) => url.startsWith('https://api.github.com/'));
  return {
    result,
    graphql: github.filter((url) => url === GRAPHQL).length,
    rest: github.filter((url) => url !== GRAPHQL).length,
    deps: upstreamReaderDeps(from),
  };
}

test.each([undefined, false])(
  'without a research token (%s), no tag existence query is sent',
  async (githubToken) => {
    const run = await monorepoRun(githubToken);
    expect(run.graphql).toBe(0);
    expect(run.deps).toHaveLength(2);
    for (const deps of run.deps) expect(deps.githubToken).toBe(false);
  },
);

test('with a research token, a fixture packet is unchanged with fewer REST requests', async () => {
  const today = await monorepoRun(false);
  const batched = await monorepoRun(true);
  expect(today.result.kind).toBe('ready');
  expect(batched.result).toEqual(today.result);
  // Every npm package shares one repository, so one query answers all of its absent tags, and
  // another the tags tried once the usual ones have no notes.
  expect(batched.graphql).toBe(2);
  expect(batched.rest).toBeLessThan(today.rest);
  // The upstream stage and the signals upstream reader share the run's one existence map.
  expect(batched.deps).toHaveLength(2);
  for (const deps of batched.deps) expect(deps.githubToken).toBe(true);
  expect(batched.deps[0].existence).toBeInstanceOf(Map);
  expect(batched.deps[1].existence).toBe(batched.deps[0].existence);
});

test('another run does not reuse the existence map: its query reaches the network again', async () => {
  const first = await monorepoRun(true);
  const second = await monorepoRun(true);
  expect(first.graphql).toBe(2);
  expect(second.graphql).toBe(2);
  expect(second.rest).toBe(first.rest);
  expect(second.deps[0].existence).not.toBe(first.deps[0].existence);
});

test('caps every reader at its share, so the readers together stay inside the envelope', async () => {
  const { fixture, packet } = await scenario();
  for (const mock of [
    upstreamReadModule.createUpstreamReader,
    advisoryReadModule.createAdvisoryReader,
    advisoryReadModule.createMalwareReader,
    npmRegistryModule.createNpmRegistryReader,
    publishTimesModule.createNpmPublishTimeReader,
    signalReadModule.createPolicySignalReader,
  ])
    vi.mocked(mock).mockClear();
  await runResearch(base(fixture, packet));
  const MiB = 1024 * 1024;
  type Limits = { maxRequests: number; maxTotalBytes: number; maxResponseBytes: number };
  const calls = (mock: unknown) =>
    vi.mocked(mock as (value: unknown) => unknown).mock.calls.map(([value]) => value as Limits);
  const upstream = calls(upstreamReadModule.createUpstreamReader);
  const advisory = calls(advisoryReadModule.createAdvisoryReader);
  // Each S2 reader builds an inner registry reader through its own bounded fetch, so the registry
  // calls are [S2 inner, S3 registry, S3 upstream inner]; only the middle one is ours.
  const registry = calls(npmRegistryModule.createNpmRegistryReader);
  expect(upstream).toHaveLength(2);
  expect(advisory).toHaveLength(1);
  const { readers } = evidenceReadAllocation().signals;
  // Each reader opens with the register's share for this packet, under its allocation ceiling.
  const shares = researchShares(researchShareUnits(packet.changes));
  const computed = shares.signals.readers;
  // The upstream stage opens at its request ceiling, for required lookups; its request share holds
  // the optional ones.
  const { maxRequests } = evidenceReadAllocation().upstream;
  expect(optionalRequests()).toEqual([shares.upstream.maxRequests, undefined]);
  const expected = [
    [
      'S2 upstream',
      upstream[0],
      { ...shares.upstream, maxRequests },
      evidenceReadAllocation().upstream,
    ],
    ['advisory', advisory[0], shares.advisory, evidenceReadAllocation().advisory],
    [
      'malware',
      calls(advisoryReadModule.createMalwareReader)[0],
      computed.malware,
      readers.malware,
    ],
    ['npm registry', registry[1], computed.registry, readers.registry],
    [
      'publish times',
      calls(publishTimesModule.createNpmPublishTimeReader)[0],
      computed.publishTimes,
      readers.publishTimes,
    ],
    [
      'metadata',
      calls(signalReadModule.createPolicySignalReader)[0],
      computed.metadata,
      readers.metadata,
    ],
    ['S3 upstream', upstream[1], computed.upstream, readers.upstream],
  ] as const;
  for (const [name, actual, share, ceiling] of expected) {
    expect(actual, name).toMatchObject({
      maxRequests: share.maxRequests,
      maxTotalBytes: share.maxTotalBytes,
      // The publish-time reader's per-response cap is its share (#480).
      maxResponseBytes:
        name === 'publish times' ? share.maxTotalBytes : Math.min(MiB, share.maxTotalBytes),
    });
    expect(share.maxRequests, name).toBeLessThanOrEqual(ceiling.maxRequests);
    expect(share.maxTotalBytes, name).toBeLessThanOrEqual(ceiling.maxTotalBytes);
  }
  // The upstream byte share and the PyPI metadata share scale with members (#467): upstream
  // bytes are the 29-response base plus 750,000 × 4 members, and the metadata share for its one uv member is 2 + 2.5
  // requests, rounded up, and 2 × 1 MiB + 70,000 bytes: its base is that member's two PyPI reads
  // (L11, #383). Every other byte share stays at its ceiling.
  expect(shares.upstream.maxTotalBytes).toBe(33_408_704);
  expect(computed.metadata).toEqual({ maxRequests: 5, maxTotalBytes: 2 * MiB + 70_000 });
  for (const [name, , share, ceiling] of expected)
    if (!['S2 upstream', 'metadata'].includes(name))
      expect(share.maxTotalBytes, name).toBe(ceiling.maxTotalBytes);
  // Three direct members (npm, Action, uv) and one transitive npm member: upstream
  // 9 + 5.9 × 4 = 32.6, advisory 3 + 3 × 3 + 2 = 14, malware 2 + 2 × 3 + 1 × 4 = 12, and
  // publish times 2 + 1.25 × 2 = 4.5, each rounded up and under its ceiling.
  expect(researchShareUnits(packet.changes)).toMatchObject({ direct: 3, transitive: 1 });
  expect([
    shares.upstream.maxRequests,
    shares.advisory.maxRequests,
    computed.malware.maxRequests,
    computed.publishTimes.maxRequests,
  ]).toEqual([33, 14, 12, 5]);
  expect(shares.upstream.maxRequests).toBeLessThan(evidenceReadAllocation().upstream.maxRequests);
  const used = expected.reduce((sum, [, actual]) => sum + actual.maxRequests, 0);
  const ceilings = expected.reduce((sum, [, , , ceiling]) => sum + ceiling.maxRequests, 0);
  const bytes = expected.reduce((sum, [, actual]) => sum + actual.maxTotalBytes, 0);
  // The transport, evidence session, and registry shares hold the rest of the envelope.
  const others = [
    evidenceReadAllocation().transport,
    evidenceReadAllocation().session,
    evidenceReadAllocation().registry,
  ];
  const otherRequests = others.reduce((sum, share) => sum + share.maxRequests, 0);
  expect(ceilings + otherRequests).toBe(evidenceReadEnvelope().maxRequests);
  expect(used + otherRequests).toBeLessThan(evidenceReadEnvelope().maxRequests);
  const ceilingBytes = expected.reduce((sum, [, , , ceiling]) => sum + ceiling.maxTotalBytes, 0);
  const otherBytes = others.reduce((sum, share) => sum + share.maxTotalBytes, 0);
  expect(ceilingBytes + otherBytes).toBe(evidenceReadEnvelope().maxTotalBytes);
  expect(bytes + otherBytes).toBeLessThan(evidenceReadEnvelope().maxTotalBytes);
});

test('opens each reader with the share scaled from the packet members', async () => {
  const { fixture, packet } = await scenario();
  for (const mock of [
    upstreamReadModule.createUpstreamReader,
    advisoryReadModule.createAdvisoryReader,
    advisoryReadModule.createMalwareReader,
    publishTimesModule.createNpmPublishTimeReader,
    signalReadModule.createPolicySignalReader,
    npmRegistryModule.createNpmRegistryReader,
    policySignalsModule.enrichPolicySignals,
  ])
    vi.mocked(mock).mockClear();
  // Distinct bases and a direct-member rate, so each reader's share differs from its ceiling.
  const dimension = (base: number, ceiling: number) => ({
    base,
    ceiling,
    rates: { direct: 3, transitive: 0, added: 0, removed: 0, eligible: 1 },
  });
  const shareFor = (base: number) => ({
    requests: dimension(base, 1_000),
    bytes: dimension(base * 1024 * 1024, 64 * 1024 * 1024),
  });
  const shareParameters = {
    upstream: shareFor(11),
    advisory: shareFor(12),
    signals: {
      malware: shareFor(13),
      publishTimes: shareFor(14),
      registry: shareFor(15),
      metadata: shareFor(16),
      upstream: shareFor(17),
    },
  };
  await runResearch({ ...base(fixture, packet), shareParameters });
  const expected = researchShares(researchShareUnits(packet.changes), shareParameters);
  expect(expected.upstream.maxRequests).not.toBe(evidenceReadAllocation().upstream.maxRequests);
  type Limits = { maxRequests: number; maxTotalBytes: number };
  const first = (mock: unknown, index = 0) =>
    vi.mocked(mock as (value: unknown) => unknown).mock.calls[index]?.[0] as Limits;
  const pick = ({ maxRequests, maxTotalBytes }: Limits) => ({ maxRequests, maxTotalBytes });
  expect(pick(first(upstreamReadModule.createUpstreamReader))).toEqual({
    ...expected.upstream,
    maxRequests: shareParameters.upstream.requests.ceiling,
  });
  expect(optionalRequests()).toEqual([expected.upstream.maxRequests, undefined]);
  expect(pick(first(advisoryReadModule.createAdvisoryReader))).toEqual(expected.advisory);
  expect(pick(first(advisoryReadModule.createMalwareReader))).toEqual(
    expected.signals.readers.malware,
  );
  expect(pick(first(publishTimesModule.createNpmPublishTimeReader))).toEqual(
    expected.signals.readers.publishTimes,
  );
  expect(pick(first(signalReadModule.createPolicySignalReader))).toEqual(
    expected.signals.readers.metadata,
  );
  expect(pick(first(upstreamReadModule.createUpstreamReader, 1))).toEqual(
    expected.signals.readers.upstream,
  );
  // Registry calls are [S2 inner, S3 registry, S3 upstream inner]; only the middle one is research's.
  expect(pick(first(npmRegistryModule.createNpmRegistryReader, 1))).toEqual(
    expected.signals.readers.registry,
  );
  // The signals stage limit is the sum of its readers' scaled shares.
  const stage = vi.mocked(policySignalsModule.enrichPolicySignals).mock.calls[0]?.[0] as {
    limits: Limits;
  };
  expect(pick(stage.limits)).toEqual({
    maxRequests: expected.signals.maxRequests,
    maxTotalBytes: expected.signals.maxTotalBytes,
  });
});

test('opens every research reader with its register limits and the share the register computes', async () => {
  const { fixture, packet } = await scenario();
  const readerMocks = [
    upstreamReadModule.createUpstreamReader,
    advisoryReadModule.createAdvisoryReader,
    advisoryReadModule.createMalwareReader,
    npmRegistryModule.createNpmRegistryReader,
    publishTimesModule.createNpmPublishTimeReader,
    signalReadModule.createPolicySignalReader,
    policySignalsModule.enrichPolicySignals,
  ];
  for (const mock of readerMocks) vi.mocked(mock).mockClear();
  // A deadline past the envelope's total time, so both timeouts are the envelope's own.
  await runResearch({ ...base(fixture, packet), deadline: Number.MAX_SAFE_INTEGER });
  const calls = (mock: unknown) =>
    vi.mocked(mock as (value: unknown) => unknown).mock.calls.map(([value]) => value);
  // Every value is read from the register here, and each share from the register's parameters.
  const shares = researchShares(researchShareUnits(packet.changes), registerShareParameters());
  const { readers } = shares.signals;
  const upstream = calls(upstreamReadModule.createUpstreamReader);
  // Registry calls are [S2 inner, S3 registry, S3 upstream inner]; only the middle one is research's.
  const opened = [
    [
      'S2 upstream',
      upstream[0],
      {
        ...shares.upstream,
        maxRequests: registered('evidence.allocation.upstream.maxRequests'),
      },
    ],
    ['advisory', calls(advisoryReadModule.createAdvisoryReader)[0], shares.advisory],
    ['malware', calls(advisoryReadModule.createMalwareReader)[0], readers.malware],
    ['npm registry', calls(npmRegistryModule.createNpmRegistryReader)[1], readers.registry],
    [
      'publish times',
      calls(publishTimesModule.createNpmPublishTimeReader)[0],
      readers.publishTimes,
    ],
    ['metadata', calls(signalReadModule.createPolicySignalReader)[0], readers.metadata],
    ['S3 upstream', upstream[1], readers.upstream],
  ] as const;
  for (const [name, actual, share] of opened)
    expect(actual, name).toEqual({
      maxRequests: share.maxRequests,
      maxPages: share.maxRequests,
      maxTagCandidates: registered('research.maxTagCandidates'),
      maxTagDepth: registered('research.maxTagDepth'),
      // The publish-time reader streams and keeps no body, so its cap is its share (#480).
      maxResponseBytes:
        name === 'publish times'
          ? share.maxTotalBytes
          : Math.min(registered('evidence.envelope.maxResponseBytes'), share.maxTotalBytes),
      maxTotalBytes: share.maxTotalBytes,
      maxJsonEntries: registered('research.maxJsonEntries'),
      maxJsonDepth: registered('research.maxJsonDepth'),
      maxWork: registered('research.maxWork'),
      maxRetainedBytes: registered('research.maxRetainedBytes'),
      maxAttempts: registered('research.maxAttempts'),
      maxFindings: registered('research.maxFindings'),
      requestTimeoutMs: registered('evidence.envelope.requestTimeoutMs'),
      totalTimeoutMs: registered('evidence.envelope.totalTimeoutMs'),
      // The publish-time reader also carries the register's charge against the work cap (#523).
      ...(name === 'publish times'
        ? {
            workScale: WORK_SUB_UNITS,
            readWork: registered('npm.publishTimeReadWork'),
            tokenWork: registered('npm.publishTimeTokenWork'),
            byteWork: registered('npm.publishTimeByteWork'),
          }
        : {}),
    });
  const stage = calls(policySignalsModule.enrichPolicySignals)[0] as {
    limits: { maxRequests: number; maxTotalBytes: number };
  };
  expect(stage.limits).toMatchObject({
    maxRequests: shares.signals.maxRequests,
    maxTotalBytes: shares.signals.maxTotalBytes,
  });
});

test('the publish-time reader is opened without the research cache; the other signal readers share it', async () => {
  const { fixture, packet } = await scenario();
  const cache = createResearchCache({ maxEntryBytes: 1 << 20, maxTotalBytes: 1 << 24 });
  for (const mock of [
    publishTimesModule.createNpmPublishTimeReader,
    npmRegistryModule.createNpmRegistryReader,
    advisoryReadModule.createMalwareReader,
  ])
    vi.mocked(mock).mockClear();
  await runResearch({ ...base(fixture, packet), cache });
  const dependencies = (mock: unknown, index = 0) =>
    vi.mocked(mock as (limits: unknown, deps: { cache?: unknown }) => unknown).mock.calls[
      index
    ]?.[1];
  // A packument is read once per member and by no other reader, so storing it would only buffer
  // the whole body ahead of the reader's byte share (#480).
  const times = dependencies(publishTimesModule.createNpmPublishTimeReader);
  expect(times).toBeDefined();
  expect(times).not.toHaveProperty('cache');
  expect(dependencies(npmRegistryModule.createNpmRegistryReader, 1)?.cache).toBe(cache);
  expect(dependencies(advisoryReadModule.createMalwareReader)?.cache).toBe(cache);
});

test('a packument over the envelope response cap but within the share is read in full; the envelope cap refuses it', async () => {
  const { fixture, packet } = await scenario();
  const opened = [
    publishTimesModule.createNpmPublishTimeReader,
    npmRegistryModule.createNpmRegistryReader,
    advisoryReadModule.createMalwareReader,
    upstreamReadModule.createUpstreamReader,
    signalReadModule.createPolicySignalReader,
    advisoryReadModule.createAdvisoryReader,
  ];
  for (const mock of opened) vi.mocked(mock).mockClear();
  await runResearch(base(fixture, packet));
  type Opened = { maxResponseBytes: number; maxTotalBytes: number };
  const limitsOf = (mock: unknown) =>
    vi.mocked(mock as (limits: Opened) => unknown).mock.calls.map(([value]) => value);
  const envelope = registered('evidence.envelope.maxResponseBytes');
  const [times] = limitsOf(publishTimesModule.createNpmPublishTimeReader);
  if (!times) throw new Error('publish-time reader');
  expect(times.maxResponseBytes).toBe(times.maxTotalBytes);
  expect(times.maxResponseBytes).toBeGreaterThan(2 * envelope);
  // Every other reader keeps the envelope's response cap.
  for (const mock of opened.slice(1))
    for (const other of limitsOf(mock))
      expect(other.maxResponseBytes).toBeLessThanOrEqual(envelope);
  // A two-response packument: the publish-time reader, at the limits research gave it, reads it
  // to the end; at the envelope cap the other readers get, the same body is refused with budget.
  const name = 'fixture-large';
  const body = JSON.stringify({
    name,
    versions: { pad: 'x'.repeat(2 * envelope) },
    time: { '1.0.0': '2026-01-01T00:00:00.000Z' },
  });
  expect(Buffer.byteLength(body)).toBeGreaterThan(2 * envelope);
  const read = async (limits: Opened) => {
    const reader = publishTimesModule.createNpmPublishTimeReader(limits, {
      now: () => 0,
      fetch: async () => new Response(body, { headers: { 'content-type': 'application/json' } }),
    });
    if (reader.kind !== 'ready') throw new Error('reader');
    const result = await reader.read({
      name,
      versions: ['1.0.0'],
      source: { kind: 'registry', identity: 'https://registry.npmjs.org' },
      evaluationTime,
    });
    reader.close();
    return result;
  };
  expect(await read(times)).toMatchObject({
    kind: 'times',
    times: { '1.0.0': Date.parse('2026-01-01T00:00:00.000Z') },
  });
  expect(await read({ ...times, maxResponseBytes: envelope })).toEqual({
    kind: 'unavailable',
    reason: 'budget',
  });
  // The share total and the work cap still bind: a share one byte short of the body refuses it,
  // and so does a work cap below its charge.
  const short = Buffer.byteLength(body) - 1;
  expect(await read({ ...times, maxResponseBytes: short, maxTotalBytes: short })).toEqual({
    kind: 'unavailable',
    reason: 'budget',
  });
  expect(await read({ ...times, maxWork: 10 } as Opened)).toEqual({
    kind: 'unavailable',
    reason: 'budget',
  });
});

test('stops research GitHub requests at the quota reserve, keeping other hosts and completed members', async () => {
  const { fixture, packet } = await scenario();
  const wall = Date.parse('2026-11-21T00:00:00Z');
  // The reset is 30 minutes away: inside the quota window, beyond research's 240-second deadline,
  // so no reader waits for it.
  const reset = String(Math.floor(wall / 1000) + 30 * 60);
  let stage = 'none';
  let reported = 0;
  // GitHub starts 14 requests above the reserve, fewer than upstream's 18, so the reserve binds.
  const reserve = limit('research.githubQuota.reserve');
  const start = reserve + 14;
  const calls: { stage: string; host: string }[] = [];
  const fetch = async (url: string, init: RequestInit) => {
    const host = new URL(url).host;
    calls.push({ stage, host });
    const response = await (fixture.fetch as (u: string, i: RequestInit) => Promise<Response>)(
      url,
      init,
    );
    if (host !== 'api.github.com') return response;
    // GitHub reports a falling quota, as it would for a busy repository.
    const headers = new Headers(response.headers);
    headers.set('x-ratelimit-remaining', String(start - reported++));
    headers.set('x-ratelimit-reset', reset);
    return new Response(response.body, { status: response.status, headers });
  };
  const result = await runResearch({
    ...base(fixture, packet),
    fetch,
    wallNow: () => wall,
    observe: (observation) => {
      if (observation.kind === 'stage-start') stage = observation.stage;
    },
  });
  if (result.kind !== 'ready') throw new Error(result.kind);
  const count = (where: string, host: string) =>
    calls.filter((call) => call.stage === where && call.host === host).length;
  // Upstream needs 18 GitHub requests unguarded; the reserve stops it partway.
  expect(count('upstream', 'api.github.com')).toBeGreaterThan(0);
  expect(count('upstream', 'api.github.com')).toBeLessThan(18);
  // GitHub reports start, start - 1, ...; research stops once the next request would leave less than
  // the reserve, so it sends exactly start - reserve + 1 and the last reported quota is the reserve.
  expect(count('upstream', 'api.github.com')).toBe(start - reserve + 1);
  expect(start - (reported - 1)).toBe(reserve);
  // Later stages send no GitHub request while the estimate is at the reserve...
  expect(count('advisories', 'api.github.com')).toBe(0);
  expect(count('signals', 'api.github.com')).toBe(0);
  // ...but still reach other hosts.
  expect(count('advisories', 'api.osv.dev')).toBe(2);
  expect(count('signals', 'registry.npmjs.org')).toBe(2);
  // The upstream reader blocks only GitHub, so the stage itself keeps running; a refusal is never
  // reported as our own budget or a fault.
  for (const { reason } of result.unavailable)
    expect(['budget', 'unknown', 'malformed']).not.toContain(reason);
  // Members researched before the stop keep their evidence; GitHub-backed checks after it carry
  // the stop's reason, and the uv member's OSV lookup still completes.
  type Evidence = Record<string, { status: string; reasons?: readonly string[] }>;
  const members = result.packet.changes.filter((change) => !('basis' in change));
  const evidence = (category: string) =>
    members.map((change) => ({
      ecosystem: change.ecosystem,
      ...(change.evidence as Evidence)[category],
    }));
  expect(evidence('upstream').some((item) => item.status === 'available')).toBe(true);
  expect(evidence('upstream').some((item) => item.reasons?.includes('rate_limit'))).toBe(true);
  // The guard's stops could not wait for the reset, so it becomes the packet's retry time.
  expect(result.packet.retryAfter).toBe('2026-11-21T00:30:00Z');
  for (const item of evidence('vulnerability'))
    expect(item).toMatchObject(
      item.ecosystem === 'uv'
        ? { status: 'available' }
        : { status: 'unavailable', reasons: ['rate_limit'] },
    );
});

test('a refusal by two quota counters records the later reset as the packet retry time (#447)', async () => {
  const { fixture, packet } = await scenario();
  const wall = Date.parse('2026-11-21T00:00:00Z');
  const reserve = limit('research.githubQuota.reserve');
  // One token, two core counters, both past research's deadline. The first response names the
  // later reset with one request to spare; the second names the earlier reset, already below the
  // reserve. Both counters then refuse, and the lower one does not set the retry time.
  const early = Math.floor(wall / 1000) + 20 * 60;
  const late = early + 20 * 60;
  const readings = [
    { remaining: reserve + 1, reset: late },
    { remaining: reserve - 1, reset: early },
  ];
  let github = 0;
  const fetch = async (url: string, init: RequestInit) => {
    const response = await (fixture.fetch as (u: string, i: RequestInit) => Promise<Response>)(
      url,
      init,
    );
    if (new URL(url).host !== 'api.github.com') return response;
    const reading = readings[github++];
    if (!reading) throw new Error('the guard sent a request both counters refuse');
    const headers = new Headers(response.headers);
    headers.set('x-ratelimit-remaining', String(reading.remaining));
    headers.set('x-ratelimit-reset', String(reading.reset));
    return new Response(response.body, { status: response.status, headers });
  };
  const result = await runResearch({ ...base(fixture, packet), fetch, wallNow: () => wall });
  if (result.kind !== 'ready') throw new Error(result.kind);
  expect(github).toBe(2);
  expect(result.packet.retryAfter).toBe('2026-11-21T00:40:00Z');
});

test('uses an injected quota guard for every research GitHub request', async () => {
  const { fixture, packet } = await scenario();
  const hosts: string[] = [];
  const fetch = async (url: string, init: RequestInit) => {
    hosts.push(new URL(url).host);
    return (fixture.fetch as (u: string, i: RequestInit) => Promise<Response>)(url, init);
  };
  const admitted: string[] = [];
  const quota = {
    admit: (url: string) =>
      new URL(url).host === 'api.github.com'
        ? (admitted.push(url),
          { allowed: false as const, retryAt: null, response: new Response(null, { status: 429 }) })
        : { allowed: true as const },
    observe: () => {},
    refusals: () => admitted.length,
    started: () => {},
    retryAt: () => null,
    msUntil: () => 0,
    recordStop: () => {},
    latestRetryAt: () => null,
  };
  const result = await runResearch({ ...base(fixture, packet), fetch, quota });
  expect(result.kind).toBe('ready');
  expect(admitted.length).toBeGreaterThan(0);
  expect(hosts).not.toContain('api.github.com');
  expect(hosts).toContain('registry.npmjs.org');
});

test('a run with no GitHub rate-limit stop has no retry time, even when OSV is rate-limited', async () => {
  const { fixture, packet } = await scenario();
  const plain = await runResearch(base(fixture, packet));
  if (plain.kind !== 'ready') throw new Error(plain.kind);
  // The direct-member rates cover the fixture's Actions and pip lookups under the fitted shares.
  expect(JSON.stringify(plain.packet)).not.toContain('budget');
  expect(plain.packet.retryAfter).toBeNull();
  const osvLimited = await runResearch({
    ...base(fixture, packet),
    fetch: async (url: string, init: RequestInit) =>
      new URL(url).host === 'api.osv.dev'
        ? new Response(null, { status: 429, headers: { 'retry-after': '1' } })
        : (fixture.fetch as (u: string, i: RequestInit) => Promise<Response>)(url, init),
  });
  if (osvLimited.kind !== 'ready') throw new Error(osvLimited.kind);
  expect(JSON.stringify(osvLimited.packet)).toContain('rate_limit');
  expect(osvLimited.packet.retryAfter).toBeNull();
});

test('rounds the retry time up to the whole second', async () => {
  const { fixture, packet } = await scenario();
  const wall = Date.parse('2026-11-21T00:00:00Z') + 500;
  const result = await runResearch({
    ...base(fixture, packet),
    wallNow: () => wall,
    // GitHub asks for 10 minutes, which research's deadline cannot wait out.
    fetch: async (url: string, init: RequestInit) =>
      new URL(url).host === 'api.github.com'
        ? new Response(null, { status: 429, headers: { 'retry-after': '600' } })
        : (fixture.fetch as (u: string, i: RequestInit) => Promise<Response>)(url, init),
  });
  if (result.kind !== 'ready') throw new Error(result.kind);
  expect(result.packet.retryAfter).toBe('2026-11-21T00:10:01Z');
});

test('reports an internal failure rather than a research result when a reader throws', async () => {
  const { fixture, packet } = await scenario();
  const result = await runResearch({
    ...base(fixture, packet),
    packet: undefined as never,
  });
  expect(result).toEqual({ kind: 'internal-failure' });
});

test('does not raise unhandled errors when closing readers fails', async () => {
  const { fixture, packet } = await scenario();
  const spy = vi.spyOn(globalThis, 'clearTimeout');
  const result = await runResearch(base(fixture, packet));
  spy.mockRestore();
  expect(result.kind).toBe('ready');
});

test('still runs, with request timeouts no longer than the time left, near the deadline', async () => {
  const { fixture, packet } = await scenario();
  vi.mocked(upstreamReadModule.createUpstreamReader).mockClear();
  vi.mocked(advisoryReadModule.createAdvisoryReader).mockClear();
  const result = await runResearch({ ...base(fixture, packet), now: () => 0, deadline: 5_000 });
  expect(result.kind).toBe('ready');
  if (result.kind !== 'ready') return;
  expect(result.unavailable).toEqual([]);
  const all = [
    ...vi.mocked(upstreamReadModule.createUpstreamReader).mock.calls,
    ...vi.mocked(advisoryReadModule.createAdvisoryReader).mock.calls,
  ].map(([limits]) => limits as { requestTimeoutMs: number; totalTimeoutMs: number });
  expect(all.length).toBeGreaterThan(0);
  for (const limits of all) {
    expect(limits.totalTimeoutMs).toBe(5_000);
    expect(limits.requestTimeoutMs).toBeLessThanOrEqual(limits.totalTimeoutMs);
  }
});

test.each([true, false])(
  'researches a group of 32 changed packages without exhausting any reader; batched=%s',
  async (batched) => {
    // One npm anchor, one Action, one uv package, and 29 npm children.
    const { fixture, packet } = await scenario({ children: 29 } as never);
    expect(packet.changes.length).toBe(32);
    if (!batched) await dropAdvisoryPrePass();
    const counts: Record<string, number> = {};
    const bump = (key: string) => (counts[key] = (counts[key] ?? 0) + 1);
    // The register's shares cover the group batched and unbatched: 3 direct and 29 transitive
    // members give advisory 3 + 3 × 3 + 2 × 29 = 70 and malware 2 + 2 × 3 + 1 × 32 = 40.
    expect(researchShares(researchShareUnits(packet.changes))).toMatchObject({
      advisory: { maxRequests: 70 },
      signals: { readers: { malware: { maxRequests: 40 } } },
    });
    const result = await runResearch({
      ...base(fixture, packet),
      fetch: async (url, init) => {
        const target = new URL(url);
        if (target.pathname.startsWith('/advisories'))
          bump(target.searchParams.get('type') === 'malware' ? 'malware' : 'advisory');
        return fixture.fetch(url, init);
      },
    });
    expect(result.kind).toBe('ready');
    if (result.kind !== 'ready') return;
    expect(result.unavailable).toEqual([]);
    // Every package was looked up, and none was cut short by a share running out. Malware is
    // settled in batches: one npm batch for all 30 npm packages, one pip discovery batch and the
    // hit's versioned query, and the Action's own discovery and versioned query.
    const { readers } = evidenceReadAllocation().signals;
    expect(counts.malware).toBe(5);
    expect(
      result.packet.changes.every((c) => 'basis' in c || c.evidence.malware.status === 'available'),
    ).toBe(true);
    expect(counts.malware).toBeLessThanOrEqual(readers.malware.maxRequests);
    // Reviewed advisories take one npm batch per side, and the Action's discovery batch, whose
    // hit sends both versioned queries. Read alone, they still fit the cost-sized share.
    if (batched) expect(counts.advisory).toBe(5);
    else expect(counts.advisory).toBeGreaterThan(50);
    expect(counts.advisory).toBeLessThanOrEqual(evidenceReadAllocation().advisory.maxRequests);
    for (const change of result.packet.changes)
      if (!('basis' in change)) expect(change.evidence.vulnerability.status).toBe('available');
    // No stage of research ran out of any share, in the packet or in its own attempt records.
    expect(JSON.stringify(result.packet)).not.toContain('budget');
    expect(JSON.stringify(result.upstreamAttempts)).not.toContain('budget');
    expect(JSON.stringify(result.signalAttempts)).not.toContain('budget');
    expect(result.signalAttempts.length).toBeGreaterThan(0);
    expect(result.upstreamAttempts.length).toBeGreaterThan(0);
  },
);

test('a uv change of one direct and seven transitive pip packages keeps every vulnerability check', async () => {
  const CHILDREN = 7;
  const { fixture, packet } = await scenario({ uvChildren: CHILDREN });
  const uv = packet.changes.filter((c) => c.ecosystem === 'uv' && !('basis' in c));
  expect(uv.map((c) => c.role).sort()).toEqual([
    'direct',
    ...Array.from({ length: CHILDREN }, () => 'transitive'),
  ]);
  // pip reviewed lookups go to OSV one target at a time, two per member (base and head); the
  // transitive rate is sized for that: the advisory share is 3 + 3 × 3 + 2 × 8 = 28 for these
  // 16 OSV lookups and the npm batches and Action. At a transitive rate of 0.2 it would be
  // 3 + 3 × 3 + 0.2 × 8, rounded up to 14, and pip members would end with `budget`.
  let osv = 0;
  const result = await runResearch({
    ...base(fixture, packet),
    fetch: async (url, init) => {
      if (new URL(url).host === 'api.osv.dev') osv++;
      return fixture.fetch(url, init);
    },
  });
  if (result.kind !== 'ready') throw new Error(result.kind);
  expect(osv).toBe(2 * (CHILDREN + 1));
  for (const change of result.packet.changes)
    if (change.ecosystem === 'uv' && !('basis' in change))
      expect(change.evidence.vulnerability, change.id).toMatchObject({ status: 'available' });
  expect(JSON.stringify(result.packet)).not.toContain('budget');
});

test('a uv change of 30 pip members keeps upstream, vulnerability and malware for every member (#467)', async () => {
  // About half direct and half transitive, as on the #462 PRs: orbit and 14 more direct pip
  // packages, and 15 transitive ones under orbit. Each PyPI version response carries a README-sized
  // description, near the 25–28 KB per read those PRs averaged. Each member's GitHub release
  // carries wheel assets shaped as the REST API returns them, about the 0.6 MB of upstream reads
  // per member #462 measured. Asset records are denser in JSON entries than those PRs' reads
  // (about 7,400 per member), so this change uses more entries than they did. Together they pass
  // each former cap: the 200,000-entry cap, the flat 15 MiB upstream byte share, and the
  // 2,000,000-byte retained cap; the reader keeps each release it parses.
  const DIRECT = 14;
  const CHILDREN = 15;
  const { fixture, packet } = await scenario({
    uvDirect: DIRECT,
    uvChildren: CHILDREN,
    pypiDescriptionBytes: 24_000,
    pipReleaseAssets: 360,
  });
  const uv = packet.changes.filter((c) => c.ecosystem === 'uv' && !('basis' in c));
  expect(uv).toHaveLength(30);
  expect(uv.filter((c) => c.role === 'direct')).toHaveLength(DIRECT + 1);
  // Two PyPI reads per member, which the former flat metadata share of 16 cut after 8 members.
  const units = researchShareUnits(packet.changes);
  expect(units.eligible.metadata).toBe(30);
  expect(researchShares(units).signals.readers.metadata.maxRequests).toBe(
    Math.ceil(
      limit('research.share.signals.metadata.requests.base') +
        30 * limit('research.share.signals.metadata.requests.rate.eligible'),
    ),
  );
  const countEntries = (value: unknown): number =>
    typeof value === 'object' && value !== null
      ? Object.values(value).reduce<number>((total, child) => total + 1 + countEntries(child), 0)
      : 0;
  let pypi = 0;
  const releases = { reads: 0, bytes: 0, entries: 0 };
  const result = await runResearch({
    ...base(fixture, packet),
    fetch: async (url, init) => {
      const target = new URL(url);
      if (target.host === 'pypi.org') pypi++;
      const response = await fixture.fetch(url, init);
      if (/^\/repos\/fixture\/py-[^/]+\/releases\/tags\//u.test(target.pathname)) {
        const text = await response.clone().text();
        releases.reads++;
        releases.bytes += Buffer.byteLength(text);
        releases.entries += countEntries(JSON.parse(text));
      }
      return response;
    },
  });
  if (result.kind !== 'ready') throw new Error(result.kind);
  expect(pypi).toBe(2 * 30);
  // One release read per member, each about 0.6 MB, all kept by the reader.
  expect(releases.reads).toBe(30);
  expect(releases.bytes / 30).toBeGreaterThan(550_000);
  expect(releases.bytes / 30).toBeLessThan(650_000);
  expect(releases.entries).toBeGreaterThan(200_000);
  expect(releases.bytes).toBeGreaterThan(15 * 1024 * 1024);
  expect(releases.bytes).toBeLessThan(limit('research.maxRetainedBytes'));
  expect(releases.entries).toBeLessThan(limit('research.maxJsonEntries'));
  expect(releases.bytes).toBeLessThan(researchShares(units).upstream.maxTotalBytes);
  expect(result.unavailable).toEqual([]);
  for (const change of result.packet.changes) {
    if (change.ecosystem !== 'uv' || 'basis' in change) continue;
    for (const category of ['upstream', 'vulnerability', 'malware'] as const)
      expect(change.evidence[category], `${change.id} ${category}`).toMatchObject({
        status: 'available',
      });
  }
  expect(JSON.stringify(result.packet)).not.toContain('budget');
  expect(JSON.stringify(result.upstreamAttempts)).not.toContain('budget');
  expect(JSON.stringify(result.signalAttempts)).not.toContain('budget');
});

test('a uv change whose advisory and malware lookups pass the former ceilings completes them (#467)', async () => {
  // 40 uv members, 20 direct and 20 transitive: pip reviewed lookups go to OSV one target at a
  // time, two per member, so advisory needs 80 OSV queries plus the npm batches and the Action's
  // lookups. That is above the former ceiling of 80 and under the ceiling of 221 the evidence
  // deadline derives. Malware takes a pip discovery batch and a versioned query per member, past
  // the former malware ceiling of 40 and under its ceiling of two requests per change (#467).
  const { fixture, packet } = await scenario({ uvDirect: 19, uvChildren: 20 });
  const uv = packet.changes.filter((c) => c.ecosystem === 'uv' && !('basis' in c));
  expect(uv).toHaveLength(40);
  const share = researchShares(researchShareUnits(packet.changes)).advisory.maxRequests;
  const ceiling = evidenceReadAllocation().advisory.maxRequests;
  expect(ceiling).toBe(221);
  expect(evidenceReadAllocation().signals.readers.malware.maxRequests).toBe(320);
  let stage = 'none';
  let advisory = 0;
  let malware = 0;
  const result = await runResearch({
    ...base(fixture, packet),
    fetch: async (url, init) => {
      const target = new URL(url);
      const reviewed =
        target.host === 'api.osv.dev' ||
        (target.pathname === '/advisories' && target.searchParams.get('type') === 'reviewed');
      if (stage === 'advisories' && reviewed) advisory++;
      if (target.searchParams.get('type') === 'malware') malware++;
      return fixture.fetch(url, init);
    },
    observe: (observation) => {
      if (observation.kind === 'stage-start') stage = observation.stage;
    },
  });
  if (result.kind !== 'ready') throw new Error(result.kind);
  expect(advisory).toBeGreaterThan(80);
  expect(advisory).toBeLessThanOrEqual(share);
  expect(share).toBeLessThanOrEqual(ceiling);
  expect(malware).toBeGreaterThan(40);
  expect(result.unavailable).toEqual([]);
  // Every member keeps its vulnerability and malware checks; none ends `budget`.
  for (const change of result.packet.changes)
    if (!('basis' in change))
      for (const category of ['vulnerability', 'malware'] as const)
        expect(change.evidence[category], `${change.id} ${category}`).toMatchObject({
          status: 'available',
          reasons: [],
        });
  expect(JSON.stringify(result.packet)).not.toContain('budget');
  expect(JSON.stringify(result.signalAttempts)).not.toContain('budget');
});

test.each([
  ['one uv member', {}],
  ['a direct member and seven transitive ones', { uvChildren: 7 }],
  ['30 members, half direct', { uvDirect: 14, uvChildren: 15 }],
  ['a member with two resolution variants', { uvVariants: true }],
  ['a member with sdist and wheel artifacts', { uvArtifacts: true }],
] as const)(
  'the PyPI metadata reads stay within two per uv change, the reads its ceiling allows: %s',
  async (_name, options) => {
    // The ceiling is two reads per change, base and head, over the packet's change limit.
    expect(evidenceReadAllocation().signals.readers.metadata.maxRequests).toBe(
      2 * limit('packet.changes'),
    );
    const { fixture, packet } = await scenario(options);
    const uvChanges = packet.changes.filter((c) => c.ecosystem === 'uv' && !('basis' in c));
    expect(uvChanges.length).toBeGreaterThan(0);
    const reads: string[] = [];
    const result = await runResearch({
      ...base(fixture, packet),
      fetch: async (url, init) => {
        if (new URL(url).host === 'pypi.org') reads.push(url);
        return fixture.fetch(url, init);
      },
    });
    if (result.kind !== 'ready') throw new Error(result.kind);
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.length).toBeLessThanOrEqual(2 * uvChanges.length);
    // Each exact release is read once, shared by upstream and signals.
    expect(new Set(reads).size).toBe(reads.length);
  },
);

test('a one-member uv change whose upstream reads pass one response completes upstream (#467)', async () => {
  // Only the uv member changes. Its repository and release responses together pass the
  // one-response floor and the single member rate, so it needs the upstream byte base: the most
  // reads one member's release stage can make, each a full response.
  const { fixture, packet } = await scenario({
    uvOnly: true,
    pipReleaseAssets: 540,
    pipRepositoryBytes: 300_000,
  });
  const members = packet.changes.filter((c) => !('basis' in c));
  expect(members.map((c) => c.ecosystem)).toEqual(['uv']);
  const share = researchShares(researchShareUnits(packet.changes)).upstream.maxTotalBytes;
  expect(share).toBe(
    limit('research.share.upstream.bytes.base') +
      limit('research.share.upstream.bytes.rate.direct'),
  );
  let github = 0;
  const result = await runResearch({
    ...base(fixture, packet),
    fetch: async (url, init) => {
      const response = await fixture.fetch(url, init);
      if (new URL(url).host === 'api.github.com' && !url.includes('/advisories'))
        github += Buffer.byteLength(await response.clone().text());
      return response;
    },
  });
  if (result.kind !== 'ready') throw new Error(result.kind);
  const response = limit('evidence.envelope.maxResponseBytes');
  expect(github).toBeGreaterThan(response);
  expect(github).toBeGreaterThan(limit('research.share.upstream.bytes.rate.direct'));
  expect(github).toBeLessThan(limit('research.share.upstream.bytes.base'));
  expect(result.unavailable).toEqual([]);
  expect(members).toHaveLength(1);
  const [member] = result.packet.changes.filter((c) => !('basis' in c));
  expect(member?.evidence.upstream).toMatchObject({ status: 'available', reasons: [] });
  expect(JSON.stringify(result.upstreamAttempts)).not.toContain('budget');
});

test('a one-member uv change makes exactly the metadata request base of PyPI reads', async () => {
  // Its base and head metadata reads (src/evidence/upstream.ts), shared by upstream and signals
  // through the run cache: the structural count the metadata request base is (L11, #383). Each
  // read carries a description near the response cap, so together they pass one response, the
  // share the former flat base got through the floor, and need the two-response byte base.
  const { fixture, packet } = await scenario({ uvOnly: true, pypiDescriptionBytes: 900_000 });
  const members = packet.changes.filter((c) => !('basis' in c));
  expect(members.map((c) => c.ecosystem)).toEqual(['uv']);
  const reads: number[] = [];
  const result = await runResearch({
    ...base(fixture, packet),
    fetch: async (url, init) => {
      const response = await fixture.fetch(url, init);
      if (new URL(url).host === 'pypi.org')
        reads.push(Buffer.byteLength(await response.clone().text()));
      return response;
    },
  });
  if (result.kind !== 'ready') throw new Error(result.kind);
  expect(reads).toHaveLength(limit('research.share.signals.metadata.requests.base'));
  expect(reads).toHaveLength(2);
  const response = limit('evidence.envelope.maxResponseBytes');
  const bytes = reads.reduce((total, read) => total + read, 0);
  for (const read of reads) expect(read).toBeLessThanOrEqual(response);
  expect(bytes).toBeGreaterThan(response);
  expect(bytes).toBeLessThanOrEqual(limit('research.share.signals.metadata.bytes.base'));
  expect(result.unavailable).toEqual([]);
  expect(JSON.stringify(result.signalAttempts)).not.toContain('budget');
});

const PLACEHOLDER = { status: 'unavailable', reasons: ['missing'], sourceIds: [] };
const BUDGET = { status: 'unavailable', reasons: ['budget'], sourceIds: [] };

function evidenceOf(
  packet: { readonly changes: readonly { readonly id: string; readonly evidence: object }[] },
  category: string,
): [string, unknown][] {
  return packet.changes.map((change) => [
    change.id,
    (change.evidence as Readonly<Record<string, unknown>>)[category],
  ]);
}

/**
 * Makes the next run of `stage` return its real result marked stopped with `reason`, as a reader
 * that stopped on the last member's last read would: every member completed, none left unresearched.
 */
async function stopStageOnce(stage: 'upstream' | 'advisories', reason: 'timeout' | 'rate_limit') {
  if (stage === 'upstream') {
    const actual =
      await vi.importActual<typeof import('./evidence/upstream.js')>('./evidence/upstream.js');
    vi.mocked(upstreamModule.enrichUpstream).mockImplementationOnce(async (...args) => {
      const result = await actual.enrichUpstream(...args);
      return result.kind === 'enriched' ? { ...result, stopped: reason } : result;
    });
    return;
  }
  const actual = await vi.importActual<typeof import('./evidence/advisories.js')>(
    './evidence/advisories.js',
  );
  vi.mocked(advisoryModule.enrichAdvisories).mockImplementationOnce(async (...args) => {
    const result = await actual.enrichAdvisories(...args);
    return result.kind === 'enriched' ? { ...result, stopped: reason } : result;
  });
}

test("applies a stopped stage's retained members and records the stop", async () => {
  const { fixture, packet } = await scenario();
  const complete = await runResearch(base(fixture, packet));
  await stopStageOnce('upstream', 'timeout');
  const result = await runResearch(base(fixture, packet));
  if (result.kind !== 'ready' || complete.kind !== 'ready') throw new Error('research');
  expect(result.unavailable).toEqual([{ stage: 'upstream', reason: 'timeout' }]);
  expect(evidenceOf(result.packet, 'upstream')).toEqual(evidenceOf(complete.packet, 'upstream'));
});

test('records that an upstream stop left every change decided, only when the stage says so', async () => {
  const { fixture, packet } = await scenario();
  const stage = async (returns: (result: object) => object) => {
    const actual =
      await vi.importActual<typeof import('./evidence/upstream.js')>('./evidence/upstream.js');
    vi.mocked(upstreamModule.enrichUpstream).mockImplementationOnce(
      async (...args) => returns(await actual.enrichUpstream(...args)) as never,
    );
    const result = await runResearch(base(fixture, packet));
    if (result.kind !== 'ready') throw new Error('research');
    return result.unavailable;
  };
  const stopped = { stage: 'upstream', reason: 'timeout' };
  const decided = { stopped: 'timeout', everyChangeDecided: true };
  expect(await stage((result) => ({ ...result, ...decided }))).toEqual([
    { ...stopped, everyChangeDecided: true },
  ]);
  expect(await stage((result) => ({ ...result, stopped: 'timeout' }))).toEqual([stopped]);
  // A stage that returned nothing decided nothing.
  expect(await stage(() => ({ kind: 'unavailable', reason: 'timeout' }))).toEqual([stopped]);
});

test('a stop after every change was decided leaves a missing package as the stage returned it', async () => {
  const { fixture, packet } = await scenario({ missingPyPI: true });
  const complete = await runResearch(base(fixture, packet));
  const actual =
    await vi.importActual<typeof import('./evidence/upstream.js')>('./evidence/upstream.js');
  vi.mocked(upstreamModule.enrichUpstream).mockImplementationOnce(
    async (...args) =>
      ({
        ...(await actual.enrichUpstream(...args)),
        stopped: 'timeout',
        everyChangeDecided: true,
      }) as never,
  );
  const result = await runResearch(base(fixture, packet));
  if (result.kind !== 'ready' || complete.kind !== 'ready') throw new Error('research');
  const evidence = evidenceOf(result.packet, 'upstream');
  expect(evidence).toEqual(evidenceOf(complete.packet, 'upstream'));
  expect(evidence.map(([, entry]) => entry)).toContainEqual({
    ...PLACEHOLDER,
    disposition: 'failed',
  });
});

test('runs advisory lookups for members with retained identities after an upstream stop', async () => {
  const { fixture, packet } = await scenario({ vulnerableNpm: true });
  await stopStageOnce('upstream', 'timeout');
  const result = await runResearch(base(fixture, packet));
  expect(result.kind).toBe('ready');
  const reviewed = fixture.requests
    .filter((url) => url.includes('/advisories') && url.includes('type=reviewed'))
    .map((url) => decodeURIComponent(new URL(url).search));
  expect(reviewed.some((query) => query.includes('ecosystem=npm&affects=orbit@2.0.0'))).toBe(true);
});

test("applies a stopped advisory stage's members exactly as the stage returned them (#441)", async () => {
  const { fixture, packet } = await scenario({ vulnerableNpm: true });
  const complete = await runResearch(base(fixture, packet));
  // A real reader stop after the first member: the stage itself marks every later member, and
  // nothing is settled ahead, so none of them is researched after the stop.
  const actualRead = await vi.importActual<typeof import('./evidence/advisory-read.js')>(
    './evidence/advisory-read.js',
  );
  vi.mocked(advisoryReadModule.createAdvisoryReader).mockImplementationOnce((...args) => {
    const opened = actualRead.createAdvisoryReader(...args);
    if (opened.kind !== 'ready') return opened;
    let reads = 0;
    return {
      ...opened,
      read: (value: unknown) => (reads++, opened.read(value)),
      stopped: () => (reads > 0 ? ('rate_limit' as const) : null),
      isSettled: () => false,
    };
  });
  const actual = await vi.importActual<typeof import('./evidence/advisories.js')>(
    './evidence/advisories.js',
  );
  let returned: Awaited<ReturnType<typeof actual.enrichAdvisories>> | undefined;
  vi.mocked(advisoryModule.enrichAdvisories).mockImplementationOnce(async (...args) => {
    returned = await actual.enrichAdvisories(...args);
    return returned;
  });
  const result = await runResearch(base(fixture, packet));
  if (result.kind !== 'ready' || complete.kind !== 'ready') throw new Error('research');
  if (returned?.kind !== 'enriched') throw new Error('advisories');
  expect(returned.stopped).toBe('rate_limit');
  expect(result.unavailable).toEqual([{ stage: 'advisories', reason: 'rate_limit' }]);
  // The stage returned both completed and unresearched members, so either being lost shows here.
  // Keyed by member: the stage returns research order, and research restores packet order.
  const byMember = (from: Parameters<typeof evidenceOf>[0]) =>
    Object.fromEntries(evidenceOf(from, 'vulnerability'));
  const stage = byMember(returned);
  const unresearched = Object.keys(stage).filter(
    (id) => JSON.stringify((stage[id] as { reasons: string[] }).reasons) === '["rate_limit"]',
  );
  expect(unresearched.length).toBeGreaterThan(0);
  expect(unresearched.length).toBeLessThan(Object.keys(stage).length);
  const applied = byMember(result.packet);
  expect(applied).toEqual(stage);
  // Members completed before the stop match a run that never stopped.
  const finished = complete.packet.changes.filter((change) => !unresearched.includes(change.id));
  const unstopped = byMember(complete.packet);
  for (const { id } of finished) expect(applied[id], id).toEqual(unstopped[id]);
  // Later stages add their own findings; every advisory finding the stage returned is kept.
  expect(returned.findings.length).toBeGreaterThan(0);
  expect(result.packet.findings).toEqual(expect.arrayContaining(returned.findings));
});

type ReadyResearch = Extract<Awaited<ReturnType<typeof runResearch>>, { kind: 'ready' }>;
type ResearchedChange = ReadyResearch['packet']['changes'][number];

/** The members upstream left with nothing retained, with the reasons it recorded for them. */
function cutMembers(packet: ReadyResearch['packet'], reason: string) {
  return packet.changes.filter(
    (change) =>
      !('basis' in change) &&
      change.evidence.upstream.status === 'unavailable' &&
      change.evidence.upstream.sourceIds.length === 0 &&
      change.evidence.upstream.reasons.includes(reason as never),
  );
}

/** Each cut member reports the upstream stop's reason, never `unsupported`, in every lookup category. */
function expectStopReason(
  result: ReadyResearch,
  cut: readonly ResearchedChange[],
  reason: string,
  registryCategories: Readonly<Partial<Record<'npm' | 'uv', readonly string[]>>> = {},
) {
  for (const change of cut) {
    const categories = ['vulnerability', 'malware'];
    if (change.ecosystem === 'npm') categories.push('publishTime');
    if (change.ecosystem !== 'actions')
      categories.push(...(registryCategories[change.ecosystem] ?? []));
    for (const category of categories) {
      const evidence = (
        change.evidence as Readonly<Record<string, ResearchedChange['evidence']['upstream']>>
      )[category];
      expect(evidence, `${change.id} ${category}`).toMatchObject({
        status: 'unavailable',
        reasons: [reason],
      });
      expect(evidence?.sourceIds.length, `${change.id} ${category} sources`).toBeGreaterThan(0);
      for (const id of evidence?.sourceIds ?? []) {
        const reasons = result.packet.sources.find((s) => s.id === id)?.reasons;
        expect(reasons, `${change.id} ${category} source ${id}`).toEqual([reason]);
      }
    }
  }
}

// The #439 reproduction cuts the upstream share, the stage that establishes identity proofs.
test('a member whose identity proof an exhausted upstream share cut reports budget, not unsupported (#439)', async () => {
  const { fixture, packet } = await scenario({ children: 4 });
  // A two-request upstream share runs out after the first npm and PyPI identity proofs, between
  // members, so no member keeps one side's proof and loses the other's.
  const shareParameters = {
    ...researchShareParameters(),
    upstream: {
      ...researchShareParameters().upstream,
      requests: { base: 2, ceiling: 2, rates: {} },
    },
  };
  const result = await runResearch({ ...base(fixture, packet), shareParameters });
  if (result.kind !== 'ready') throw new Error('research');
  expect(result.unavailable).toContainEqual({ stage: 'upstream', reason: 'budget' });
  const cut = cutMembers(result.packet, 'budget');
  // The Action lost its ref mapping to the same stop. Metadata is read ahead for every member, so
  // the PyPI member and one npm member keep their proofs.
  expect(cut.map((change) => change.ecosystem).sort()).toEqual([
    'actions',
    'npm',
    'npm',
    'npm',
    'npm',
  ]);
  // The npm metadata categories share the vulnerability rule.
  expectStopReason(result, cut, 'budget', { npm: ['trust', 'publisher', 'deprecation'] });
  // The members that kept their proofs were looked up.
  const kept = result.packet.changes.filter(
    (change) => change.evidence.vulnerability.status === 'available',
  );
  expect(kept.map((change) => change.ecosystem).sort()).toEqual(['npm', 'uv']);
});

test('a PyPI member whose identity proof an exhausted upstream share cut reports budget, not unsupported (#439)', async () => {
  const { fixture, packet } = await scenario({ children: 4 });
  // A one-request upstream share runs out before any identity proof, the PyPI member's included.
  const shareParameters = {
    ...researchShareParameters(),
    upstream: {
      ...researchShareParameters().upstream,
      requests: { base: 1, ceiling: 1, rates: {} },
    },
  };
  const result = await runResearch({ ...base(fixture, packet), shareParameters });
  if (result.kind !== 'ready') throw new Error('research');
  expect(result.unavailable).toContainEqual({ stage: 'upstream', reason: 'budget' });
  const cut = cutMembers(result.packet, 'budget');
  const uv = cut.filter((change) => change.ecosystem === 'uv');
  expect(uv).toHaveLength(1);
  // The PyPI metadata categories share the vulnerability rule.
  expectStopReason(result, uv, 'budget', { uv: ['publishTime', 'deprecation'] });
});

test('a stop in the required upstream pass leaves the packages after it their security checks', async () => {
  const { fixture, packet } = await scenario({ children: 4 });
  // Enough for every package's metadata, and for part of the first change's GitHub reads.
  const metadata = fixture.requests.length;
  await runResearch(base(fixture, packet));
  const upstream = fixture.requests.slice(metadata);
  const maxRequests = upstream.findIndex((url) => url.startsWith('https://api.github.com/')) + 1;
  expect(maxRequests).toBeGreaterThan(1);
  const parameters = researchShareParameters();
  const shareParameters = {
    ...parameters,
    upstream: {
      ...parameters.upstream,
      requests: { base: maxRequests, ceiling: maxRequests, rates: {} },
    },
  };
  const result = await runResearch({ ...base(fixture, packet), shareParameters });
  if (result.kind !== 'ready') throw new Error('research');
  // It blocks: nothing says every change was decided.
  expect(result.unavailable).toEqual([{ stage: 'upstream', reason: 'budget' }]);
  const packages = result.packet.changes.filter(
    (change) => !('basis' in change) && change.ecosystem !== 'actions',
  );
  expect(packages.length).toBeGreaterThan(4);
  for (const { id, evidence } of packages) {
    expect(evidence.vulnerability.status, id).toBe('available');
    expect(evidence.malware.status, id).toBe('available');
    expect(evidence.upstream.reasons, id).toContain('budget');
  }
  // An Action's version comes from GitHub, so it gets neither check.
  const actions = result.packet.changes.filter((change) => change.ecosystem === 'actions');
  expect(actions.length).toBeGreaterThan(0);
  for (const { id, evidence } of actions)
    for (const { status, reasons } of [evidence.vulnerability, evidence.malware])
      expect([status, ...reasons], id).toEqual(['unavailable', 'budget']);
  // The same review at a higher setting has enough, though its share is unchanged.
  const raised = { base: maxRequests, ceiling: 1000, rates: {} };
  const longer = await runResearch({
    ...base(fixture, packet),
    shareParameters: { ...parameters, upstream: { ...parameters.upstream, requests: raised } },
  });
  if (longer.kind !== 'ready') throw new Error('research');
  expect(longer.unavailable.every((stop) => stop.everyChangeDecided)).toBe(true);
});

test('a timeout in the required upstream pass still advises rerunning CI', async () => {
  const { fixture, packet } = await scenario({ children: 4 });
  let time = 0;
  const input = base(fixture, packet);
  const result = await runResearch({
    ...input,
    now: () => time,
    fetch: (url, init) => {
      // The first change's first GitHub read uses up the research time.
      if (url.startsWith('https://api.github.com/repos/')) time = input.deadline + 1;
      return input.fetch(url, init);
    },
  });
  if (result.kind !== 'ready') throw new Error('research');
  expect(result.unavailable).toContainEqual({ stage: 'upstream', reason: 'timeout' });
  const later = result.packet.changes.filter(
    (change) => change.ecosystem === 'npm' && change.evidence.upstream.status === 'partial',
  );
  expect(later.length).toBeGreaterThan(1);
  const rendered = await renderResearched(result);
  if (!rendered.ok) throw new Error('render');
  const { body } = rendered as unknown as { body: string };
  // The last package was never reached, and nothing else limits its upstream evidence.
  expect(body).toContain('`child-2`: upstream evidence is partial (timed out). Rerun CI later.');
});

test('publish-time reads run in research order, and members past the share keep budget coverage, not a gap', async () => {
  // The direct anchor ranks first, the last child's install script second, the other children
  // last, so research order differs from the packet's.
  const { fixture, packet } = await scenario({ children: 4, installScriptChildren: 1 });
  // Every packument is padded to 300,000 bytes over its own, and the share holds two of them, so
  // the reader reaches its cap part way through the npm members (#480: partial publish-time
  // coverage on a large npm change is accepted at the cap).
  const pad = 300_000;
  const share = 2 * pad + 50_000;
  const packuments: string[] = [];
  const isPackument = (url: URL) =>
    url.origin === 'https://registry.npmjs.org' && url.pathname.split('/').length === 2;
  const fetch = async (url: string, init: RequestInit) => {
    const response = await fixture.fetch(url, init);
    if (!isPackument(new URL(url)) || response.status !== 200) return response;
    packuments.push(decodeURIComponent(new URL(url).pathname.slice(1)));
    const body = { ...((await response.json()) as object), pad: 'x'.repeat(pad) };
    return Response.json(body);
  };
  const parameters = researchShareParameters();
  const shareParameters = {
    ...parameters,
    signals: {
      ...parameters.signals,
      publishTimes: {
        ...parameters.signals.publishTimes,
        bytes: { base: share, ceiling: share, rates: {} },
      },
    },
  };
  const result = await runResearch({ ...base(fixture, packet), fetch, shareParameters });
  if (result.kind !== 'ready') throw new Error('research');
  const npmMembers = result.packet.changes.filter(
    (change) => change.ecosystem === 'npm' && !('basis' in change),
  );
  const ordered = researchOrder(npmMembers, fixture.npm);
  const name = (change: (typeof ordered)[number]) =>
    (change.to as { name?: string } | null)?.name ?? (change.from as { name?: string }).name;
  // The fixture mixes all three ranks, and research order moves members out of packet order.
  expect(ordered.map(name)).toEqual(['orbit', 'child-3', 'child-0', 'child-1', 'child-2']);
  expect(npmMembers.map(name)).not.toEqual(ordered.map(name));
  const publishTime = (change: (typeof ordered)[number]) =>
    (change.evidence as Readonly<Record<string, { status: string; reasons: readonly string[] }>>)
      .publishTime;
  const cut = ordered.filter((change) => publishTime(change)?.reasons.includes('budget'));
  const kept = ordered.filter((change) => !publishTime(change)?.reasons.includes('budget'));
  expect(kept.length).toBeGreaterThan(0);
  expect(cut.length).toBeGreaterThan(0);
  // The cut is by priority: every member that kept its publish time comes before every one cut.
  expect(ordered.slice(0, kept.length)).toEqual(kept);
  // Each member past the cap carries budget coverage with sources, never a silent gap.
  for (const change of cut) {
    expect(publishTime(change), change.id).toMatchObject({
      status: 'unavailable',
      reasons: ['budget'],
    });
    expect(
      (change.evidence as Record<string, { sourceIds: readonly string[] }>).publishTime?.sourceIds
        .length,
    ).toBeGreaterThan(0);
  }
  // The two members the share holds were read: the fixture's packuments carry no times, so their
  // reason is the registry's answer (missing), not budget.
  expect(kept).toHaveLength(2);
  for (const change of kept)
    expect(publishTime(change), change.id).toMatchObject({ reasons: ['missing'] });
  // The packuments were requested in research order: the direct anchor's, then the install-script
  // child's, which are the two kept members'.
  expect(kept.map(name)).toEqual(['orbit', 'child-3']);
  expect(packuments.slice(0, 2)).toEqual(['orbit', 'child-3']);
});

test('a member whose identity proof a rate-limited upstream read cut reports rate_limit (#439)', async () => {
  const { fixture, packet } = await scenario({ children: 4 });
  // The registry and GitHub repository reads are throttled, so upstream blocks both origins: the
  // npm members and the Action lose their identity reads, while uv metadata still arrives.
  const throttled = (url: URL) =>
    url.origin === 'https://registry.npmjs.org' ||
    (url.origin === 'https://api.github.com' && url.pathname.startsWith('/repos/'));
  const result = await runResearch({
    ...base(fixture, packet),
    fetch: async (url, init) =>
      throttled(new URL(url))
        ? new Response('{}', { status: 429, headers: { 'content-type': 'application/json' } })
        : fixture.fetch(url, init),
  });
  if (result.kind !== 'ready') throw new Error('research');
  const cut = cutMembers(result.packet, 'rate_limit');
  expect(cut.filter((change) => change.ecosystem === 'npm')).toHaveLength(5);
  expect(cut.filter((change) => change.ecosystem === 'actions')).toHaveLength(1);
  expectStopReason(result, cut, 'rate_limit');
});

test('a public registry member whose identity is missing upstream stays unsupported', async () => {
  const { fixture, packet } = await scenario({ missingPyPI: true });
  const result = await runResearch(base(fixture, packet));
  if (result.kind !== 'ready') throw new Error('research');
  const uv = result.packet.changes.find((change) => change.ecosystem === 'uv');
  expect(uv?.evidence.upstream.reasons).not.toContain('budget');
  expect(uv?.evidence.vulnerability.reasons).toEqual(['unsupported']);
  expect(uv?.evidence.malware.reasons).toEqual(['unsupported']);
});

test('a side whose own identity read failed carries its reason while the other side keeps its proof (#439)', async () => {
  const { fixture, packet } = await scenario();
  // Only orbit's base registry read is refused, so its head proof stands.
  const result = await runResearch({
    ...base(fixture, packet),
    fetch: async (url, init) =>
      url === 'https://registry.npmjs.org/orbit/1.0.0'
        ? new Response('{}', { status: 401, headers: { 'content-type': 'application/json' } })
        : fixture.fetch(url, init),
  });
  if (result.kind !== 'ready') throw new Error('research');
  const orbit = result.packet.changes.find(
    (change) =>
      change.ecosystem === 'npm' && change.to && 'name' in change.to && change.to.name === 'orbit',
  );
  if (!orbit) throw new Error('orbit');
  expect(orbit.evidence.vulnerability.status).toBe('available');
  // Malware reads only the reviewed side; the base advisory lookup is the one the base read cut.
  const failed = result.packet.sources.filter(
    (s) => s.kind === 'advisory' && s.memberIds.includes(orbit.id) && s.status === 'unavailable',
  );
  expect(failed.map((s) => s.reasons)).toEqual([['permission']]);
});

/** Collected changes as upstream would leave them after a budget stop, with no proof or attempt. */
async function budgetCut() {
  const { fixture, packet } = await scenario();
  const changes = structuredClone(packet.changes) as PacketChange[];
  for (const change of changes)
    change.evidence.upstream = { status: 'unavailable', reasons: ['budget'], sourceIds: [] };
  const orbit = changes.find(
    (c) => c.ecosystem === 'npm' && c.to && 'name' in c.to && c.to.name === 'orbit',
  )!;
  const input = {
    changes,
    sources: packet.sources as never,
    npmInventory: structuredClone(fixture.npm) as never,
    publicIdentities: [],
    actionVersions: [],
    attempts: [],
  };
  const gapsFor = (id: string) =>
    upstreamModule
      .identityGaps(input)
      .filter((g) => g.memberId === id)
      .map((g) => [g.side, g.reasons]);
  return { input, orbit, gapsFor };
}

test('a budget stop gives a public npm member with lock integrity a gap on both sides', async () => {
  const { orbit, gapsFor } = await budgetCut();
  expect(gapsFor(orbit.id)).toEqual([
    ['base', ['budget']],
    ['head', ['budget']],
  ]);
});

test('a private-registry npm member cut by a budget stop stays unsupported', async () => {
  const { input, orbit, gapsFor } = await budgetCut();
  // The lockfile node agrees with the change, so only the registry origin rules the member out.
  const identity = 'https://npm.example.com/';
  for (const side of ['from', 'to'] as const) {
    const instance = orbit[side] as {
      source: { identity: string };
      root: string;
      lockPath: string;
    };
    instance.source.identity = identity;
    const root = (
      input.npmInventory as { roots: { root: string; base: never; head: never }[] }
    ).roots.find((r) => r.root === instance.root)!;
    const node = (
      root[side === 'from' ? 'base' : 'head'] as {
        packages: Record<string, { instance: { source: { identity: string } } }>;
      }
    ).packages[instance.lockPath]!;
    node.instance.source.identity = identity;
  }
  expect(gapsFor(orbit.id)).toEqual([]);
});

test('an npm member without lock integrity cut by a budget stop stays unsupported', async () => {
  const { input, orbit, gapsFor } = await budgetCut();
  const instance = orbit.to as { root: string; lockPath: string };
  const root = (
    input.npmInventory as {
      roots: { root: string; head: { packages: Record<string, { integrity: string | null }> } }[];
    }
  ).roots.find((r) => r.root === instance.root)!;
  root.head.packages[instance.lockPath]!.integrity = null;
  // Upstream never tries the head identity without integrity; the base side still has a gap.
  expect(gapsFor(orbit.id)).toEqual([['base', ['budget']]]);
});

test.each([
  ['partial with retained sources', 'partial', true],
  ['unavailable with retained sources', 'unavailable', true],
  ['partial with nothing retained', 'partial', false],
] as const)(
  'a budget-cut member whose upstream is %s and has no proof stays unsupported',
  async (_name, status, retained) => {
    const { orbit, gapsFor } = await budgetCut();
    orbit.evidence.upstream = {
      status,
      reasons: ['budget'],
      sourceIds: retained ? [orbit.to!.sourceId] : [],
    };
    expect(gapsFor(orbit.id)).toEqual([]);
  },
);

test('only budget, timeout, rate_limit and permission pass from upstream to lookups', async () => {
  const { orbit, gapsFor } = await budgetCut();
  orbit.evidence.upstream = {
    status: 'unavailable',
    reasons: ['malformed', 'conflict', 'missing', 'unknown', 'timeout'],
    sourceIds: [],
  };
  expect(gapsFor(orbit.id)).toEqual([
    ['base', ['timeout']],
    ['head', ['timeout']],
  ]);
  orbit.evidence.upstream = {
    status: 'unavailable',
    reasons: ['malformed', 'conflict'],
    sourceIds: [],
  };
  expect(gapsFor(orbit.id)).toEqual([]);
});

/** The advisory and signals stage inputs research built, with members to aim identity gaps at. */
async function stageInputs() {
  const { fixture, packet } = await scenario({ declaration: true, extras: true });
  vi.mocked(advisoryModule.enrichAdvisories).mockClear();
  vi.mocked(policySignalsModule.enrichPolicySignals).mockClear();
  await runResearch(base(fixture, packet));
  const [advisory, advisoryDeps] = vi.mocked(advisoryModule.enrichAdvisories).mock.calls[0]!;
  const [signals, signalDeps] = vi.mocked(policySignalsModule.enrichPolicySignals).mock.calls[0]!;
  const find = (match: (change: ResearchedChange) => boolean) => {
    const change = packet.changes.find(match);
    if (!change) throw new Error('fixture member');
    return change.id;
  };
  return {
    advisory: (gaps: unknown) =>
      advisoryModule.enrichAdvisories(
        { ...(advisory as object), identityGaps: gaps } as never,
        advisoryDeps,
      ),
    signals: (gaps: unknown) =>
      policySignalsModule.enrichPolicySignals(
        { ...(signals as object), identityGaps: gaps } as never,
        signalDeps,
      ),
    updated: find((c) => !('basis' in c) && c.ecosystem === 'npm' && !!c.from && !!c.to),
    added: find((c) => !('basis' in c) && !c.from && !!c.to),
    declaration: find((c) => 'basis' in c),
  };
}
type Members = Awaited<ReturnType<typeof stageInputs>>;

test.each([
  [
    'an unknown member',
    (_m: Members) => [{ memberId: 'npm:none', side: 'head', reasons: ['budget'] }],
  ],
  ['side x', (m: Members) => [{ memberId: m.updated, side: 'x', reasons: ['budget'] }]],
  ['empty reasons', (m: Members) => [{ memberId: m.updated, side: 'head', reasons: [] }]],
  [
    'a reason outside the allowlist',
    (m: Members) => [{ memberId: m.updated, side: 'head', reasons: ['malformed'] }],
  ],
  [
    'a non-array input',
    (m: Members) => ({ memberId: m.updated, side: 'head', reasons: ['budget'] }),
  ],
  [
    'more entries than the length bound',
    (m: Members) =>
      Array.from({ length: 2 * schemaModule.packetLimits().changes + 1 }, () => ({
        memberId: m.updated,
        side: 'head',
        reasons: ['budget'],
      })),
  ],
  [
    'a duplicate member and side',
    (m: Members) => [
      { memberId: m.updated, side: 'head', reasons: ['budget'] },
      { memberId: m.updated, side: 'head', reasons: ['timeout'] },
    ],
  ],
  [
    'a side with no instance',
    (m: Members) => [{ memberId: m.added, side: 'base', reasons: ['budget'] }],
  ],
  [
    'a declaration-basis change',
    (m: Members) => [{ memberId: m.declaration, side: 'head', reasons: ['budget'] }],
  ],
] as const)('advisory and signals inputs reject identity gaps with %s', async (_name, gaps) => {
  const inputs = await stageInputs();
  expect((await inputs.advisory(gaps(inputs))).kind).toBe('invalid');
  expect((await inputs.signals(gaps(inputs))).kind).toBe('invalid');
});

test('advisory and signals inputs accept a well-formed identity gap', async () => {
  const inputs = await stageInputs();
  const gaps = [
    { memberId: inputs.updated, side: 'base', reasons: ['budget'] },
    { memberId: inputs.updated, side: 'head', reasons: ['rate_limit', 'permission'] },
  ];
  expect((await inputs.advisory(gaps)).kind).toBe('enriched');
  expect((await inputs.signals(gaps)).kind).toBe('enriched');
});

test('a whole-stage upstream failure gives every identity lookup the stage reason (#439)', async () => {
  const { fixture, packet } = await scenario();
  vi.mocked(upstreamModule.enrichUpstream).mockResolvedValueOnce({
    kind: 'unavailable',
    reason: 'budget',
  });
  const result = await runResearch(base(fixture, packet));
  if (result.kind !== 'ready') throw new Error('research');
  expect(result.unavailable).toContainEqual({ stage: 'upstream', reason: 'budget' });
  const lookups = result.packet.changes.filter((change) => !('basis' in change));
  expect(lookups.map((change) => change.ecosystem).sort()).toEqual(['actions', 'npm', 'npm', 'uv']);
  for (const change of lookups)
    for (const category of ['vulnerability', 'malware'] as const)
      expect(change.evidence[category].reasons, `${change.id} ${category}`).toEqual(['budget']);
});

test('a lock node that disagrees with its change gives no identity gap', async () => {
  const { input, orbit, gapsFor } = await budgetCut();
  const instance = orbit.to as { root: string; lockPath: string };
  const root = (
    input.npmInventory as {
      roots: {
        root: string;
        head: { packages: Record<string, { instance: { version: string } }> };
      }[];
    }
  ).roots.find((r) => r.root === instance.root)!;
  // The node check throws on the disagreement; upstream never researches such a side.
  root.head.packages[instance.lockPath]!.instance.version = '9.9.9';
  expect(gapsFor(orbit.id)).toEqual([['base', ['budget']]]);
});

const BATCHED_EXCERPT = 'A complete batched query checked reviewed advisories for this target.';
const SINGLETON_EXCERPT =
  'The complete exact-version query checked reviewed advisories for this target.';

/** Makes the next advisory reader one without `settle`, so its stage reads every target alone. */
async function dropAdvisoryPrePass() {
  const actual = await vi.importActual<typeof import('./evidence/advisory-read.js')>(
    './evidence/advisory-read.js',
  );
  vi.mocked(advisoryReadModule.createAdvisoryReader).mockImplementationOnce((...args) => {
    const reader = actual.createAdvisoryReader(...args);
    return reader.kind === 'ready' ? { ...reader, settle: undefined } : reader;
  });
}

/** Runs research once, with or without the advisory pre-pass, counting reviewed GitHub queries. */
async function advisoryRun(batched: boolean) {
  const { fixture, packet } = await scenario({ vulnerableNpm: true, children: 3 } as never);
  if (!batched) await dropAdvisoryPrePass();
  const sent: string[] = [];
  const result = await runResearch({
    ...base(fixture, packet),
    fetch: async (url, init) => {
      const target = new URL(url);
      if (target.pathname === '/advisories' && target.searchParams.get('type') === 'reviewed')
        sent.push(url);
      return fixture.fetch(url, init);
    },
  });
  if (result.kind !== 'ready') throw new Error(result.kind);
  return { packet: result.packet, sent };
}

test('the advisory pre-pass changes only cleared source text and sends fewer requests', async () => {
  const unbatched = await advisoryRun(false);
  const batched = await advisoryRun(true);
  expect(batched.sent.length).toBeLessThan(unbatched.sent.length);
  const settled = batched.packet.sources.filter(
    (s) => s.provenance.kind === 'upstream' && s.provenance.excerpt === BATCHED_EXCERPT,
  );
  // Every npm lookup of both sides was settled, the vulnerable head among them. The fixture
  // stores the Action under its own name, so its discovery batch is a hit and it sends its
  // versioned query as before.
  const npm = batched.packet.sources.filter(
    (s) =>
      s.kind === 'advisory' &&
      s.ecosystems.includes('npm') &&
      s.provenance.kind === 'upstream' &&
      !s.provenance.advisoryId,
  );
  expect(settled).toEqual(npm);
  const sides = settled.flatMap((s) =>
    s.provenance.kind === 'upstream' ? s.provenance.subjects.map((subject) => subject.side) : [],
  );
  expect(new Set(sides)).toEqual(new Set(['base', 'head']));
  expect(new Set(settled.flatMap((s) => s.ecosystems))).toEqual(new Set(['npm']));
  for (const source of settled) {
    if (source.provenance.kind !== 'upstream') continue;
    // Each cites the exact-version query the unbatched run fetched, which the batched run did not.
    const cited = new URL(source.provenance.url);
    expect(cited.searchParams.get('affects')).toMatch(/^[^,]+@[^,]+$/u);
    expect(cited.searchParams.get('per_page')).toBe('100');
    expect(unbatched.sent).toContain(source.provenance.url);
    expect(batched.sent).not.toContain(source.provenance.url);
  }
  expect(batched.packet.findings.some((f) => f.kind === 'vulnerability')).toBe(true);
  const restored = structuredClone(batched.packet) as unknown as {
    sources: { provenance: { excerpt?: string } }[];
  };
  for (const source of restored.sources)
    if (source.provenance.excerpt === BATCHED_EXCERPT)
      source.provenance.excerpt = SINGLETON_EXCERPT;
  expect(restored).toEqual(unbatched.packet);
});

test('a discovery batch that names nothing clears the Action without its versioned query', async () => {
  const { fixture, packet } = await scenario({ stored: () => [] });
  const sent: string[] = [];
  const result = await runResearch({
    ...base(fixture, packet),
    fetch: async (url, init) => (sent.push(url), fixture.fetch(url, init)),
  });
  if (result.kind !== 'ready') throw new Error(result.kind);
  const actions = sent
    .map((url) => new URL(url))
    .filter(
      (u) =>
        u.pathname === '/advisories' &&
        u.searchParams.get('type') === 'reviewed' &&
        u.searchParams.get('ecosystem') === 'actions',
    );
  // Only the package-only discovery query was sent for the Action.
  expect(actions.length).toBeGreaterThan(0);
  expect(actions.every((u) => u.searchParams.get('affects') === 'fixture/action')).toBe(true);
  const cited = result.packet.sources.filter(
    (s) =>
      s.kind === 'advisory' &&
      s.ecosystems.includes('actions') &&
      s.provenance.kind === 'upstream' &&
      !s.provenance.advisoryId,
  );
  expect(cited.map((s) => (s.provenance.kind === 'upstream' ? s.provenance.excerpt : ''))).toEqual(
    cited.map(() => BATCHED_EXCERPT),
  );
  const urls = cited.map((s) =>
    s.provenance.kind === 'upstream' ? decodeURIComponent(s.provenance.url) : '',
  );
  for (const version of ['1.0.0', '2.0.0'])
    expect(
      urls.some((u) => u.includes(`ecosystem=actions&affects=fixture/action@${version}&`)),
    ).toBe(true);
  for (const url of urls) expect(sent.map(decodeURIComponent)).not.toContain(url);
});

const ownedByStage = {
  upstream: ['upstream', 'installScript'],
  advisories: ['vulnerability'],
  signals: ['malware'],
} as const;

const failOnce: Record<keyof typeof ownedByStage, () => void> = {
  upstream: () =>
    vi.mocked(upstreamModule.enrichUpstream).mockResolvedValueOnce({
      kind: 'unavailable',
      reason: 'budget',
    }),
  advisories: () =>
    vi.mocked(advisoryModule.enrichAdvisories).mockResolvedValueOnce({
      kind: 'unavailable',
      reason: 'budget',
    }),
  signals: () =>
    vi.mocked(policySignalsModule.enrichPolicySignals).mockResolvedValueOnce({
      kind: 'unavailable',
      reason: 'budget',
    }),
};

test.each(['upstream', 'advisories', 'signals'] as const)(
  'a failed %s stage marks its placeholders with its reason, not missing',
  async (stage) => {
    const { fixture, packet } = await scenario({ vulnerableNpm: true });
    failOnce[stage]();
    const result = await runResearch(base(fixture, packet));
    if (result.kind !== 'ready') throw new Error('research');
    expect(result.unavailable).toEqual([{ stage, reason: 'budget' }]);
    const owned: readonly string[] = ownedByStage[stage];
    let marked = 0;
    for (const change of packet.changes) {
      if ('basis' in change) continue;
      const after = result.packet.changes.find((candidate) => candidate.id === change.id);
      if (!after) throw new Error(`missing change ${change.id}`);
      for (const category of owned) {
        if (JSON.stringify(change.evidence[category]) !== JSON.stringify(PLACEHOLDER)) continue;
        marked += 1;
        expect(after.evidence[category], `${change.id} ${category}`).toEqual(BUDGET);
      }
      // Categories the failed stage does not own are never marked with its reason.
      for (const [category, evidence] of Object.entries(after.evidence))
        if (!owned.includes(category))
          expect(evidence, `${change.id} ${category}`).not.toEqual(BUDGET);
    }
    expect(marked).toBeGreaterThan(0);
  },
);

test('orders research by priority, handing advisory lookup that order and returning the original order', async () => {
  const change = (id: string, overrides: Record<string, unknown>) =>
    ({
      id,
      ecosystem: 'npm',
      kind: 'update',
      role: 'transitive',
      evidence: {},
      from: null,
      to: null,
      ...overrides,
    }) as unknown as PacketChange;
  const side = (lockPath: string) => ({ root: '.', lockPath, name: lockPath, version: '1.0.0' });
  const inventory = {
    roots: [
      {
        root: '.',
        // An install script only on the base side, here a removal, still ranks with install scripts.
        base: { packages: { 'node_modules/base-scripts': { hasInstallScript: true } } },
        head: { packages: { 'node_modules/scripts': { hasInstallScript: true } } },
      },
    ],
  } as never;
  const synthetic = [
    change('plain-a', { from: side('node_modules/plain-a'), to: side('node_modules/plain-a') }),
    change('base-scripts', { kind: 'removal', from: side('node_modules/base-scripts'), to: null }),
    change('direct', {
      role: 'direct',
      from: side('node_modules/direct'),
      to: side('node_modules/direct'),
    }),
    change('added', { kind: 'addition', to: side('node_modules/added') }),
    change('scripts', { from: side('node_modules/scripts'), to: side('node_modules/scripts') }),
    change('plain-b', { from: side('node_modules/plain-b'), to: side('node_modules/plain-b') }),
  ];
  expect(researchOrder(synthetic, inventory).map((entry) => entry.id)).toEqual([
    'direct',
    'added',
    'base-scripts',
    'scripts',
    'plain-a',
    'plain-b',
  ]);

  const { fixture, packet } = await scenario({ children: 29 } as never);
  vi.mocked(advisoryModule.enrichAdvisories).mockClear();
  const result = await runResearch(base(fixture, packet));
  if (result.kind !== 'ready') throw new Error('research');
  const handed = vi.mocked(advisoryModule.enrichAdvisories).mock.calls[0]?.[0] as unknown as {
    changes: readonly PacketChange[];
  };
  const expected = researchOrder(packet.changes, fixture.npm).map((entry) => entry.id);
  expect(handed.changes.map((entry) => entry.id)).toEqual(expected);
  expect(result.packet.changes.map((entry) => entry.id)).toEqual(
    packet.changes.map((entry) => entry.id),
  );
});

const REGISTRY_NAME = 'example-package';
const REGISTRY_VERSION = '1.0.0';
const REGISTRY_INTEGRITY = 'sha512-' + Buffer.alloc(64).toString('base64');
const REGISTRY_URL = `https://registry.npmjs.org/${REGISTRY_NAME}/${REGISTRY_VERSION}`;

/** A registry reader whose only limits are the research register values under test. */
function registryReader(
  limits: {
    maxJsonEntries: number;
    maxRetainedBytes: number;
    maxResponseBytes?: number;
    maxTotalBytes?: number;
  },
  body: unknown,
) {
  const MiB8 = 8 * 1024 * 1024;
  const opened = npmRegistryModule.createNpmRegistryReader(
    {
      maxRequests: 4,
      maxResponseBytes: MiB8,
      maxTotalBytes: MiB8,
      maxJsonDepth: 32,
      // A real timer bounds each request while the reader streams about 104 MB at the retained
      // cap, so the request timeout sits far above that stream's time on a loaded runner; the
      // total runs on the fixed clock below.
      requestTimeoutMs: 120_000,
      totalTimeoutMs: 120_000,
      ...limits,
    },
    {
      fetch: async () =>
        new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } }),
      now: () => 0,
    },
  );
  if (opened.kind !== 'ready') throw new Error('expected a ready registry reader');
  return opened;
}
const registryRequest = {
  name: REGISTRY_NAME,
  version: REGISTRY_VERSION,
  integrity: REGISTRY_INTEGRITY,
  source: { kind: 'registry', identity: 'https://registry.npmjs.org/' },
};
function registryDocument(extra: unknown) {
  return {
    name: REGISTRY_NAME,
    version: REGISTRY_VERSION,
    _id: `${REGISTRY_NAME}@${REGISTRY_VERSION}`,
    dist: { integrity: REGISTRY_INTEGRITY },
    ...(extra as Record<string, unknown>),
  };
}

test('the npm registry reader counts exactly research.maxJsonEntries entries and refuses one more', async () => {
  const maxJsonEntries = limit('research.maxJsonEntries');
  // Counted entries: the root's five values, dist's integrity, and each element of extra.
  const fixedEntries = 6;
  const entriesFor = (elements: number) =>
    registryDocument({ extra: Array.from({ length: elements }, () => 0) });
  // The document of a million entries is retained whole, so the retained-byte cap is lifted to
  // the response cap here: this test pins the entry cap alone.
  const maxRetainedBytes = 8 * 1024 * 1024;
  const atLimit = registryReader(
    { maxJsonEntries, maxRetainedBytes },
    entriesFor(maxJsonEntries - fixedEntries),
  );
  expect(await atLimit.read(registryRequest)).toMatchObject({ kind: 'metadata' });

  const pastLimit = registryReader(
    { maxJsonEntries, maxRetainedBytes },
    entriesFor(maxJsonEntries - fixedEntries + 1),
  );
  expect(await pastLimit.read(registryRequest)).toEqual({ kind: 'unavailable', reason: 'budget' });
  expect(pastLimit.stopped()).toBe('budget');
  expect(atLimit.stopLimit()).toBeNull();
  expect(pastLimit.stopLimit()).toBe('maxJsonEntries');
});

test('the npm registry reader retains exactly research.maxRetainedBytes and refuses one byte more', async () => {
  const maxRetainedBytes = limit('research.maxRetainedBytes');
  // The retained record is { name, version, url, data }, so its size is set by the padding in data.
  const retainedWith = (padding: number) =>
    Buffer.byteLength(
      JSON.stringify({
        name: REGISTRY_NAME,
        version: REGISTRY_VERSION,
        url: REGISTRY_URL,
        data: registryDocument({ pad: 'x'.repeat(padding) }),
      }),
    );
  const padding = maxRetainedBytes - retainedWith(0);
  expect(retainedWith(padding)).toBe(maxRetainedBytes);
  // The cap is the research cache total, above any one response, so the response caps are lifted
  // here: this test pins the retained-byte cap alone.
  const responseCaps = {
    maxResponseBytes: 2 * maxRetainedBytes,
    maxTotalBytes: 2 * maxRetainedBytes,
  };
  const atLimit = registryReader(
    { maxJsonEntries: limit('research.maxJsonEntries'), maxRetainedBytes, ...responseCaps },
    registryDocument({ pad: 'x'.repeat(padding) }),
  );
  expect(await atLimit.read(registryRequest)).toMatchObject({ kind: 'metadata' });

  const pastLimit = registryReader(
    { maxJsonEntries: limit('research.maxJsonEntries'), maxRetainedBytes, ...responseCaps },
    registryDocument({ pad: 'x'.repeat(padding + 1) }),
  );
  expect(await pastLimit.read(registryRequest)).toEqual({ kind: 'unavailable', reason: 'budget' });
  // The measurement report names the limit that stopped the reader (#431).
  expect(atLimit.stopLimit()).toBeNull();
  expect(pastLimit.stopLimit()).toBe('maxRetainedBytes');
});

test('the upstream reader spends exactly research.maxWork units and refuses the next one', () => {
  const maxWork = limit('research.maxWork');
  const share = evidenceReadAllocation().upstream;
  const opened = upstreamReadModule.createUpstreamReader(
    {
      maxRequests: share.maxRequests,
      maxPages: share.maxRequests,
      maxTagCandidates: limit('research.maxTagCandidates'),
      maxTagDepth: limit('research.maxTagDepth'),
      maxResponseBytes: Math.min(evidenceReadEnvelope().maxResponseBytes, share.maxTotalBytes),
      maxTotalBytes: share.maxTotalBytes,
      maxJsonEntries: limit('research.maxJsonEntries'),
      maxJsonDepth: limit('research.maxJsonDepth'),
      maxWork,
      maxRetainedBytes: limit('research.maxRetainedBytes'),
      maxAttempts: limit('research.maxAttempts'),
      requestTimeoutMs: evidenceReadEnvelope().requestTimeoutMs,
      totalTimeoutMs: evidenceReadEnvelope().totalTimeoutMs,
    },
    { fetch: async () => new Response('{}'), now: () => 0 },
  );
  if (opened.kind !== 'ready') throw new Error('expected a ready upstream reader');
  const { reader } = opened;
  reader.spend(maxWork);
  expect(reader.stopped?.()).toBeNull();
  expect(reader.stopLimit?.()).toBeNull();
  expect(() => reader.spend(1)).toThrow();
  expect(reader.stopped?.()).toBe('budget');
  expect(reader.stopLimit?.()).toBe('maxWork');
});

/** Members that still carry optional signal sources (signal records other than malware). */
function optionalMembers(candidate: unknown): number {
  const { sources } = candidate as { sources: { id: string; kind: string; memberIds: string[] }[] };
  return new Set(
    sources
      .filter((source) => source.id.startsWith('signal:') && source.kind !== 'malware')
      .flatMap((source) => source.memberIds),
  ).size;
}

/** Every source an attempt cites is in the packet and belongs to the attempt's member. */
function expectAttemptsCited(
  result: Extract<Awaited<ReturnType<typeof runResearch>>, { kind: 'ready' }>,
) {
  for (const attempt of result.signalAttempts)
    for (const id of attempt.sourceIds)
      expect(
        result.packet.sources.some(
          (source) => source.id === id && source.memberIds.includes(attempt.memberId),
        ),
        `${attempt.memberId} ${attempt.category} ${id}`,
      ).toBe(true);
}

/** Renders the research packet as the pipeline does, with analysis unavailable. */
async function renderResearched(
  result: Extract<Awaited<ReturnType<typeof runResearch>>, { kind: 'ready' }>,
) {
  const { parseReviewConfig } = await import('./config.js');
  const { formDecisionUnits } = await import('./units.js');
  const { analyzeDecisionUnits } = await import('./analysis/batches.js');
  const { renderDecisionBrief } = await import('./reporting.js');
  const inventory = formDecisionUnits(result.packet);
  const config = parseReviewConfig(
    JSON.stringify({ version: 1, analysis: { provider: 'mistral', model: 'synthetic-model' } }),
  );
  const analysis = await analyzeDecisionUnits(
    { inventory, config, evaluatedAt: evaluationTime },
    { deadlineMs: 700_000 },
    { now: () => 0 },
  );
  if (!analysis.ok) throw new Error('analysis');
  return renderDecisionBrief({
    binding: result.packet.binding,
    generatedAt: '2026-11-08T00:00:00.000Z',
    coverage: analysis.coverage,
    records: analysis.records,
    analysisUnavailable: analysis.analysisUnavailable,
    signalAttempts: result.signalAttempts,
    unavailableStages: result.unavailable,
    signalBinding: result.packet.binding,
  });
}

test('an advisory on both versions still holds the update, and nowhere offers the current version', async () => {
  const { fixture, packet } = await scenario({ vulnerableNpm: true });
  const input = base(fixture, packet);
  // The fixture answers orbit@2.0.0; the version it updates from gets the same answer.
  const fetch: typeof input.fetch = (url, init) =>
    input.fetch(
      url.includes('/advisories?') && url.includes('ecosystem=npm')
        ? url.replace(/orbit(%40|@)1\.0\.0/u, 'orbit$12.0.0')
        : url,
      init,
    );
  const result = await runResearch({ ...input, fetch });
  if (result.kind !== 'ready') throw new Error('research');
  const { formDecisionUnits, evaluateUnitPolicy } = await import('./units.js');
  const { parseReviewConfig } = await import('./config.js');
  const policy = evaluateUnitPolicy(
    formDecisionUnits(result.packet),
    parseReviewConfig(
      JSON.stringify({ version: 1, analysis: { provider: 'mistral', model: 'synthetic-model' } }),
    ),
    evaluationTime,
  );
  if (!policy.ok) throw new Error('policy');
  expect(policy.units.map((unit) => unit.effectiveCeiling)).toContain('do_not_merge');
  const rendered = await renderResearched(result);
  if (!rendered.ok) throw new Error('render');
  const { body } = rendered as unknown as { body: string };
  // Once as the next action, and once under the reasons not to merge.
  expect(body.split("Keeping the current version doesn't avoid this advisory.")).toHaveLength(3);
  expect(body).toContain('The current version has this advisory too');
  expect(body).not.toContain('or keep the current version');
});

/** The checks a comment says found nothing for a package, from its line or the list under it. */
function checkedNoneFound(body: string, name: string) {
  const coverage = body.split('## Decision coverage')[1].split('\n## ')[0];
  const lines =
    /^- (?:upstream: release evidence read; )?(.*): checked, none found for .*(?:\n\n<details>[^]*?<\/details>)?/gmu;
  return [...coverage.matchAll(lines)].flatMap(([entry, checks]) =>
    entry.includes(name) ? [checks] : [],
  );
}

test.each([
  ['current', 'resolved_by_proposed'],
  ['proposed', 'affects_proposed'],
  ['proposed, but withdrawn,', 'withdrawn'],
] as const)(
  'an advisory on the %s version is not reported as none found',
  async (_, applicability) => {
    const { fixture, packet } = await scenario({ vulnerableNpm: true });
    const input = base(fixture, packet);
    // The fixture answers orbit@2.0.0, the proposed version, with the advisory, and 1.0.0 with none.
    const swapped: Record<string, string> = { '1.0.0': '2.0.0', '2.0.0': '1.0.0' };
    const fetch: typeof input.fetch = async (url, init) => {
      if (!url.includes('/advisories?') || !url.includes('ecosystem=npm'))
        return input.fetch(url, init);
      if (applicability === 'resolved_by_proposed')
        return input.fetch(
          url.replace(/(?<=orbit(?:%40|@))[12]\.0\.0/u, (version) => swapped[version]),
          init,
        );
      const response = await input.fetch(url, init);
      if (applicability !== 'withdrawn') return response;
      const found = (await response.json()) as object[];
      return Response.json(found.map((a) => ({ ...a, withdrawn_at: '2026-01-01T00:00:00Z' })));
    };
    const result = await runResearch({ ...input, fetch });
    if (result.kind !== 'ready') throw new Error('research');
    const found = result.packet.findings.filter(({ kind }) => kind === 'vulnerability');
    expect(found).toMatchObject([{ applicability }]);
    // Only a removed package gets a note of its own.
    expect(JSON.stringify(result.packet.findings)).not.toContain('The removed version');
    const rendered = await renderResearched(result);
    if (!rendered.ok) throw new Error('render');
    const { body } = rendered as unknown as { body: string };
    // Its other checks found nothing, so it keeps a line for them.
    expect(checkedNoneFound(body, '`orbit` (npm)')).toEqual([
      expect.stringContaining('install script'),
    ]);
    expect(checkedNoneFound(body, '`orbit` (npm)')[0]).not.toContain('vulnerability');
    // A package with no advisory still says so.
    expect(checkedNoneFound(body, '`child-0`')).toEqual([
      'vulnerability, malware, and install script',
    ]);
  },
);

describe('what a comment says of a removed package', () => {
  const NOTES = {
    reviewed: 'The removed version had a known vulnerability.',
    malware: 'The removed version was reported as malware.',
  };
  type Answer = { ids?: string[]; withdrawn?: string[]; failNext?: boolean };

  /** Reviews a PR that removes `removed` 1.0.0, whose `type` check gives `answer`. */
  async function review(type: keyof typeof NOTES, answer: Answer) {
    const { ids = [], withdrawn = [], failNext = false } = answer;
    const { fixture, packet } = await scenario({ vulnerableNpm: true, extras: true });
    const input = base(fixture, packet);
    const fetch: typeof input.fetch = async (url, init) => {
      if (!url.includes('/advisories?') || !url.includes('ecosystem=npm'))
        return input.fetch(url, init);
      if (!/removed(?:%40|@)1\.0\.0/u.test(url) || !url.includes(`type=${type}`))
        return Response.json([]);
      if (url.includes('after=')) return Response.json({}, { status: 500 });
      const orbit = url.replace(/affects=[^&]*/u, 'affects=orbit%402.0.0');
      const text = await (await input.fetch(orbit, init)).text();
      const [advisory] = JSON.parse(
        text.replaceAll('"orbit"', '"removed"').replaceAll('>=2.0.0', '<2.0.0'),
      );
      const found = ids.map((ghsa_id) => ({
        ...advisory,
        type,
        ghsa_id,
        html_url: `https://github.com/advisories/${ghsa_id}`,
        withdrawn_at: withdrawn.includes(ghsa_id) ? '2026-01-01T00:00:00Z' : null,
      }));
      return Response.json(found, {
        headers: failNext ? { link: `<${url}&after=next>; rel="next"` } : {},
      });
    };
    const result = await runResearch({ ...input, fetch });
    if (result.kind !== 'ready') throw new Error('research');
    const rendered = await renderResearched(result);
    if (!rendered.ok) throw new Error('render');
    const { body } = rendered as unknown as { body: string };
    const change = result.packet.changes.find(({ kind }) => kind === 'removal')!;
    const notes = result.packet.findings.filter(({ rationale }) =>
      Object.values(NOTES).includes(rationale),
    );
    return { result, body, change, notes };
  }
  const first = 'GHSA-aaaa-bbbb-cccc';
  const second = 'GHSA-dddd-eeee-ffff';
  const others = {
    reviewed: 'malware and install script',
    malware: 'vulnerability and install script',
  };

  /** The ids of a note's advisories, and whether it cites the check that found them. */
  function cited({ result, notes }: Awaited<ReturnType<typeof review>>) {
    const sources = notes
      .flatMap(({ references }) => references)
      .map((ref) => result.packet.sources.find(({ id }) => id === ref)!.provenance);
    const advisories = sources.map((p) => p.kind === 'upstream' && p.advisoryId);
    return { ids: advisories.filter(Boolean), checks: advisories.filter((id) => !id).length };
  }

  test.each(['reviewed', 'malware'] as const)(
    'names what its %s check found, and not as none found',
    async (type) => {
      const reviewed = await review(type, { ids: [first, second] });
      const { body, change, notes } = reviewed;
      expect(notes).toMatchObject([
        {
          kind: 'informational',
          memberId: change.id,
          rationale: NOTES[type],
          detail: 'This is about the removed copy only. Another copy of the package can remain.',
        },
      ]);
      expect(cited(reviewed)).toEqual({ ids: [first, second], checks: 1 });
      // An indirect package with an advisory is named, not only counted.
      const line = body.split('\n').find((text) => text.includes(NOTES[type]))!;
      expect(line).toMatch(/^- `removed` /u);
      for (const id of [first, second])
        expect(line).toContain(`(<https://github.com/advisories/${id}>)`);
      expect(checkedNoneFound(body, '`removed`')).toEqual([others[type]]);
      // A packet limit drops optional signals first; the wrong line would come back without it.
      const { isOptionalSignalRecord } = await import('./evidence/policy-signals-evidence.js');
      expect(isOptionalSignalRecord(notes[0])).toBe(false);
    },
  );

  test.each([-1, 0, 1])(
    'lists every advisory of an old version with the reference limit %i, and costs no other check',
    async (over) => {
      const count = limit('packet.listEntries') + over;
      const ids = Array.from({ length: count }, (_, i) => `GHSA-aaaa-bbbb-${1000 + i}`);
      const reviewed = await review('reviewed', { ids });
      const { result, body } = reviewed;
      expect(result.unavailable).toEqual([]);
      for (const { id, evidence } of result.packet.changes)
        expect([evidence.vulnerability.status, evidence.malware.status], id).toEqual([
          'available',
          'available',
        ]);
      expect(cited(reviewed)).toEqual({ ids, checks: 1 });
      const lines = body.split('\n').filter((text) => text.includes(NOTES.reviewed));
      expect(lines).toHaveLength(1);
      for (const id of ids) expect(lines[0]).toContain(`/${id}>)`);
    },
  );

  test.each([
    ['reviewed', { [first]: 'withdrawn' }],
    ['malware', { [first]: 'withdrawn' }],
    ['reviewed', {}],
  ] as const)('says nothing of a %s check with no active record: %j', async (type, records) => {
    const withdrawn = Object.keys(records);
    const { body, notes } = await review(type, { ids: withdrawn, withdrawn });
    expect(notes).toEqual([]);
    expect(checkedNoneFound(body, '`removed`')).toEqual([
      'vulnerability, malware, and install script',
    ]);
  });

  test.each(['reviewed', 'malware'] as const)(
    'leaves a withdrawn record out of its %s note',
    async (type) => {
      const reviewed = await review(type, { ids: [first, second], withdrawn: [first] });
      expect(cited(reviewed)).toEqual({ ids: [second], checks: 1 });
    },
  );

  test.each(['reviewed', 'malware'] as const)(
    'keeps the gap of a %s check that found a record and then failed',
    async (type) => {
      const reviewed = await review(type, { ids: [first], failNext: true });
      const category = type === 'reviewed' ? 'vulnerability' : 'malware';
      expect(reviewed.change.evidence[category].status).toBe('partial');
      expect(reviewed.notes).toMatchObject([{ rationale: NOTES[type] }]);
      // The failed check has no source to cite.
      expect(cited(reviewed)).toEqual({ ids: [first], checks: 0 });
      expect(checkedNoneFound(reviewed.body, '`removed`')).toEqual([others[type]]);
    },
  );

  test.each([
    ['reviewed', false],
    ['reviewed', true],
    ['malware', false],
    ['malware', true],
  ] as const)(
    'does not change the policy result of a %s check, failed after a record: %s',
    async (type, failNext) => {
      const { formDecisionUnits, evaluateUnitPolicy } = await import('./units.js');
      const { parseReviewConfig } = await import('./config.js');
      const config = parseReviewConfig(
        JSON.stringify({ version: 1, analysis: { provider: 'mistral', model: 'synthetic-model' } }),
      );
      const { result, notes } = await review(type, { ids: [first], failNext });
      expect(notes).toHaveLength(1);
      const resultOf = (packet: typeof result.packet) => {
        const policy = evaluateUnitPolicy(formDecisionUnits(packet), config, evaluationTime);
        if (!policy.ok) throw new Error('policy');
        return policy.units.map(({ rules, gaps, effectiveCeiling }) => ({
          rules,
          gaps,
          effectiveCeiling,
        }));
      };
      const findings = result.packet.findings.filter((finding) => !notes.includes(finding));
      expect(resultOf(result.packet)).toEqual(resultOf({ ...result.packet, findings }));
    },
  );
});

test('a package that adds an install script is not reported as having none', async () => {
  const { fixture, packet } = await scenario({ addedInstallScript: true });
  const result = await runResearch(base(fixture, packet));
  if (result.kind !== 'ready') throw new Error('research');
  expect(result.packet.findings).toContainEqual(
    expect.objectContaining({ kind: 'supplyChainChange', change: 'install_script' }),
  );
  const rendered = await renderResearched(result);
  if (!rendered.ok) throw new Error('render');
  const { body } = rendered as unknown as { body: string };
  expect(checkedNoneFound(body, '`orbit` (npm)')).toEqual(['vulnerability and malware']);
});

test.each(['strip', 'revert'] as const)(
  'after revalidation must %s members over a packet limit, their attempts cite only kept sources and the brief renders',
  async (mode) => {
    const { fixture, packet } = await scenario({ vulnerableNpm: true });
    // Room for one member's optional signals (strip), or one member's research (revert).
    vi.mocked(schemaModule.validateReviewPacket).mockImplementation((candidate, trusted) =>
      (mode === 'strip' ? optionalMembers(candidate) : enrichedMembers(candidate, packet)) > 1
        ? { ok: false, error: { category: 'budget', field: 'packet' } }
        : actualSchema.validateReviewPacket(candidate, trusted),
    );
    const result = await runResearch(base(fixture, packet));
    vi.mocked(schemaModule.validateReviewPacket).mockImplementation(
      actualSchema.validateReviewPacket,
    );
    if (result.kind !== 'ready') throw new Error('research');
    expect(result.unavailable).toContainEqual({ stage: 'revalidation', reason: 'budget' });
    if (mode === 'strip') {
      // Every member keeps its required research; only one keeps optional signals.
      expect(enrichedMembers(result.packet, packet)).toBe(
        packet.changes.filter((c) => !('basis' in c)).length,
      );
      expect(optionalMembers(result.packet)).toBe(1);
    } else expect(enrichedMembers(result.packet, packet)).toBe(1);
    // Mutation "keep the attempts research recorded": an attempt cites a source that left.
    expectAttemptsCited(result);
    // The brief checks the same references; it rendered nothing before attempts were rewritten.
    const rendered = await renderResearched(result);
    expect(rendered.ok, JSON.stringify(rendered)).toBe(true);
    const rewritten = result.signalAttempts.filter(
      (a) => a.outcome === 'skipped' && a.reasons.join() === 'budget',
    );
    expect(rewritten.length).toBeGreaterThan(0);
    if (mode === 'revert') expect(rewritten.some((a) => a.category === 'malware')).toBe(true);
    else expect(rewritten.every((a) => a.category !== 'malware')).toBe(true);
  },
);

test('a member revalidation reverts as invalid has its signal attempts skipped as malformed, not budget', async () => {
  const { fixture, packet } = await scenario({ vulnerableNpm: true });
  const members = packet.changes.filter((c) => !('basis' in c)).map((c) => c.id);
  const invalid = members[0]!;
  const enriched = (candidate: unknown) =>
    enrichedMembers(
      { changes: (candidate as Packet).changes.filter((c) => c.id === invalid) },
      packet,
    ) > 0;
  // Any candidate that keeps this member's research fails for a reason other than a packet limit.
  vi.mocked(schemaModule.validateReviewPacket).mockImplementation((candidate, trusted) =>
    enriched(candidate)
      ? { ok: false, error: { category: 'reference', field: 'sources' } }
      : actualSchema.validateReviewPacket(candidate, trusted),
  );
  const result = await runResearch(base(fixture, packet));
  vi.mocked(schemaModule.validateReviewPacket).mockImplementation(
    actualSchema.validateReviewPacket,
  );
  if (result.kind !== 'ready') throw new Error('research');
  expect(result.unavailable).toContainEqual({ stage: 'revalidation', reason: 'malformed' });
  expect(enrichedMembers(result.packet, packet)).toBe(members.length - 1);
  const attempts = result.signalAttempts.filter((a) => a.memberId === invalid);
  expect(attempts.length).toBeGreaterThan(0);
  // Mutation "every reverted member's attempts say budget": the invalid member's say budget.
  for (const attempt of attempts)
    expect(attempt, `${attempt.category} ${attempt.side}`).toMatchObject({
      outcome: 'skipped',
      reasons: ['malformed'],
      sourceIds: [],
    });
  expectAttemptsCited(result);
});
