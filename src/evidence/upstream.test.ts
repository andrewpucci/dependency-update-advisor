import { createHash } from 'node:crypto';
import { describe, expect, test, vi } from 'vite-plus/test';
// A package whose tag candidates throw an unexpected error, to test that the pre-pass skips only it.
const prepass = vi.hoisted(() => ({ failFor: null as string | null }));
vi.mock('./upstream-github.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('./upstream-github.js')>();
  return {
    ...original,
    packageTagCandidates: (...args: Parameters<typeof original.packageTagCandidates>) => {
      if (args[0].name === prepass.failFor) throw new RangeError('a bug');
      return original.packageTagCandidates(...args);
    },
  };
});
import { collectAdvisoryNpm, collectAdvisoryUv } from '../../tests/parity/advisories.js';
import { graphqlTagAnswer } from '../../tests/parity/upstream.js';
import { enrichUpstream, attachUpstreamResearch, upstreamBounds } from './upstream.js';
import { limit, UPSTREAM_FIXED_ATTEMPTS } from '../limits.js';
import { createUpstreamReader, GITHUB_GRAPHQL_URL, type TagExistenceMap } from './upstream-read.js';
import { collectExactComparison } from './upstream-github.js';

/** Whether a recorded call went to the GitHub REST API host. */
const isGitHubApi = (url: string) => new URL(url).host === 'api.github.com';

const integrity = 'sha512-' + Buffer.alloc(64, 7).toString('base64');
const limits = {
  maxRequests: 30,
  maxPages: 10,
  maxTagCandidates: 20,
  maxTagDepth: 5,
  maxResponseBytes: 50_000,
  maxTotalBytes: 500_000,
  maxJsonEntries: 100_000,
  maxJsonDepth: 64,
  maxWork: 200_000,
  maxRetainedBytes: 1_000_000,
  maxAttempts: 100,
  requestTimeoutMs: 1000,
  totalTimeoutMs: 10_000,
};
async function fixture(additions = 1, overrides: Partial<typeof limits> = {}) {
  const f = await collectAdvisoryNpm('empty', additions);
  const inventory = structuredClone(f.inventory);
  for (const root of inventory.roots)
    for (const side of [root.base, root.head])
      for (const node of Object.values(side.packages))
        if (node.instance) (node as { integrity: string | null }).integrity = integrity;
  return {
    binding: inventory.binding,
    changes: inventory.changes,
    sources: inventory.sources,
    findings: [],
    npmInventory: inventory,
    limits: { ...limits, ...overrides },
  };
}
function reader() {
  const calls: string[] = [];
  const r = createUpstreamReader(limits, {
    now: () => 0,
    fetch: async (url) => {
      calls.push(url);
      const parts = new URL(url).pathname.split('/').map(decodeURIComponent);
      return Response.json({
        _id: parts[1] + '@' + parts[2],
        name: parts[1],
        version: parts[2],
        dist: { integrity },
        description: 'Exact version description.',
      });
    },
  });
  if (r.kind !== 'ready') throw new Error('reader');
  return { ...r, calls };
}
test('actual N1 roots produce both-side S1 proofs while metadata stays partial', async () => {
  const input = await fixture(),
    r = reader();
  const result = await enrichUpstream(input, { reader: r.reader });
  expect(result.kind).toBe('enriched');
  if (result.kind !== 'enriched') throw new Error('enrichment');
  expect(result.changes.map((c) => c.id)).toEqual(input.changes.map((c) => c.id));
  expect(result.publicIdentities.length).toBeGreaterThan(0);
  expect(result.publicIdentities.some((p) => p.side === 'base')).toBe(true);
  expect(result.publicIdentities.some((p) => p.side === 'head')).toBe(true);
  expect(result.changes.every((c) => c.evidence.upstream.status === 'partial')).toBe(true);
  expect(
    result.publicIdentities.every((p) =>
      p.sourceIds.every((id) =>
        result.sources.some((s) => s.id === id && s.status === 'available'),
      ),
    ),
  ).toBe(true);
  expect(Object.isFrozen(result)).toBe(true);
  expect(input.changes[0].evidence.upstream.status).toBe('unavailable');
  r.reader.close();
});
test('bad bindings or detached npm nodes cannot authorize requests', async () => {
  const input = await fixture(),
    r = reader();
  expect(await enrichUpstream({ ...input, binding: {} }, { reader: r.reader })).toEqual({
    kind: 'invalid',
  });
  const bad = {
    ...input,
    npmInventory: { ...input.npmInventory, binding: { ...input.binding, headSha: 'e'.repeat(40) } },
  };
  expect(await enrichUpstream(bad, { reader: r.reader })).toEqual({ kind: 'invalid' });
  expect(r.calls).toHaveLength(0);
  r.reader.close();
});

test('real U1/U2 supplies PyPI proofs without losing uv side identity', async () => {
  const f = await collectAdvisoryUv();
  const opened = createUpstreamReader(limits, {
    now: () => 0,
    fetch: async (url) => {
      const parts = new URL(url).pathname.split('/').map(decodeURIComponent);
      return Response.json({
        info: { name: parts[2], version: parts[3], description: 'Version metadata.' },
      });
    },
  });
  if (opened.kind !== 'ready') throw new Error('reader');
  const result = await enrichUpstream(
    { ...f.input, sources: f.input.sources.filter((s) => !s.id.startsWith('proof:')), limits },
    opened,
  );
  expect(result.kind).toBe('enriched');
  if (result.kind !== 'enriched') throw new Error('enrichment');
  expect(result.publicIdentities).toHaveLength(2);
  expect(result.publicIdentities.every((p) => p.ecosystem === 'uv')).toBe(true);
  expect(result.changes.map((c) => [c.from, c.to])).toEqual(
    f.input.changes.map((c) => [c.from, c.to]),
  );
  opened.reader.close();
});

test('enrichment is stable and detached when repeated with identical evidence', async () => {
  const input = await fixture(),
    a = reader();
  const first = await enrichUpstream(input, a);
  if (first.kind !== 'enriched') throw new Error('enrichment');
  const b = reader();
  const second = await enrichUpstream(
    { ...input, changes: first.changes, sources: first.sources, findings: first.findings },
    b,
  );
  expect(second).toEqual(first);
  a.reader.close();
  b.reader.close();
});
test('insufficient input retention is an explicit budget outcome', async () => {
  const input = await fixture();
  const constrained = { ...limits, maxRetainedBytes: 1 };
  const r = createUpstreamReader(constrained, {
    now: () => 0,
    fetch: async () => {
      throw new Error('unexpected request');
    },
  });
  if (r.kind !== 'ready') throw new Error('reader');
  expect(await enrichUpstream({ ...input, limits: constrained }, r)).toEqual({
    kind: 'unavailable',
    reason: 'budget',
  });
  r.reader.close();
});

test('independent partial fallbacks retain all earlier category citations', async () => {
  const input = await fixture(),
    r = reader();
  const result = await enrichUpstream(input, r);
  if (result.kind !== 'enriched') throw new Error('enrichment');
  const output = structuredClone(result),
    change = output.changes[0];
  const original = [...change.evidence.upstream.sourceIds];
  for (const suffix of ['range', 'changelog'])
    attachUpstreamResearch(input, output, change, {
      status: 'partial',
      reasons: ['unsupported'],
      attempts: [],
      sources: [
        {
          kind: 'metadata',
          url: 'https://github.com/fixture/orbit/' + suffix,
          title: suffix,
          text: 'Partial context.',
          range: null,
        },
      ],
    });
  expect(change.evidence.upstream.sourceIds).toHaveLength(original.length + 2);
  expect(original.every((id) => change.evidence.upstream.sourceIds.includes(id))).toBe(true);
  r.reader.close();
});
test('a comparison whose file list was dropped keeps its notes in the excerpt and is partial (#472)', async () => {
  const input = await fixture(),
    r = reader();
  const result = await enrichUpstream(input, r);
  if (result.kind !== 'enriched') throw new Error('enrichment');
  const output = structuredClone(result),
    change = output.changes[0];
  // Two commits whose messages together pass limit:packet.textBytes, behind a file list that
  // alone overflows the 50,000-byte response cap.
  const base = 'c'.repeat(40),
    first = 'd'.repeat(40),
    head = 'a'.repeat(40);
  const message = (marker: string) => marker.padEnd(limit('packet.textBytes'), '.');
  const compare = createUpstreamReader(limits, {
    now: () => 0,
    fetch: async (url) => {
      const { pathname, searchParams } = new URL(url);
      if (pathname.endsWith('/git/commits/' + first))
        return Response.json({ sha: first, message: message('first commit') });
      const page = Number(searchParams.get('page'));
      return Response.json({
        base_commit: { sha: base },
        merge_base_commit: { sha: base },
        status: 'ahead',
        ahead_by: 2,
        behind_by: 0,
        total_commits: 2,
        commits:
          page === 1
            ? [
                {
                  sha: first,
                  commit: { message: message('first commit') },
                  parents: [{ sha: base }],
                },
              ]
            : [
                {
                  sha: head,
                  commit: { message: message('head commit') },
                  parents: [{ sha: first }],
                },
              ],
        ...(page === 1 ? { files: [{ filename: 'a.js', patch: 'x'.repeat(60_000) }] } : {}),
      });
    },
  });
  if (compare.kind !== 'ready') throw new Error('reader');
  const research = await collectExactComparison(
    'fixture/orbit',
    { sha: base, value: '1.0.0' },
    { sha: head, value: '2.0.0' },
    compare.reader,
  );
  compare.reader.close();
  expect(research).toMatchObject({ status: 'partial', reasons: ['budget'] });
  attachUpstreamResearch(input, output, change, research);
  const source = output.sources.find((s) => s.kind === 'compare');
  if (source?.provenance.kind !== 'upstream') throw new Error('compare source');
  expect(source.status).toBe('partial');
  expect(source.provenance.excerptTruncated).toBe(true);
  // The notes come before the messages, so cutting the excerpt keeps them.
  expect(source.provenance.excerpt).toContain('changed-file list was not read');
  expect(source.provenance.excerpt).toContain('first commit');
  expect(source.provenance.excerpt).not.toContain('head commit');
  expect(change.evidence.upstream.status).toBe('partial');
  expect(change.evidence.upstream.reasons).toContain('budget');
  r.reader.close();
});
test('malformed category records and getters are rejected before any request', async () => {
  const input = await fixture(),
    r = reader();
  const broken = structuredClone(input);
  delete broken.changes[0].evidence.upstream;
  expect(await enrichUpstream(broken, r)).toEqual({ kind: 'invalid' });
  let invoked = false;
  const accessor = { ...input };
  Object.defineProperty(accessor, 'limits', {
    enumerable: true,
    get() {
      invoked = true;
      return limits;
    },
  });
  expect(await enrichUpstream(accessor, r)).toEqual({ kind: 'invalid' });
  expect(invoked).toBe(false);
  expect(r.calls).toHaveLength(0);
  r.reader.close();
});
test('missing metadata explicitly names the research stages that could not run', async () => {
  const input = await fixture();
  const opened = createUpstreamReader(limits, {
    now: () => 0,
    fetch: async () => Response.json({}, { status: 404 }),
  });
  if (opened.kind !== 'ready') throw new Error('reader');
  const result = await enrichUpstream(input, opened);
  if (result.kind !== 'enriched') throw new Error('enrichment');
  for (const stage of ['release', 'compare', 'range', 'changelog']) {
    expect(result.attempts.some((a) => a.stage === stage && a.outcome === 'skipped')).toBe(true);
  }
  opened.reader.close();
});
test('failed repeat lookups preserve prior upstream citations and coverage', async () => {
  const input = await fixture(),
    good = reader();
  const known = await enrichUpstream(input, good);
  if (known.kind !== 'enriched') throw new Error('enrichment');
  const bad = createUpstreamReader(limits, {
    now: () => 0,
    fetch: async () => Response.json({}, { status: 404 }),
  });
  if (bad.kind !== 'ready') throw new Error('reader');
  const result = await enrichUpstream(
    { ...input, changes: known.changes, sources: known.sources },
    bad,
  );
  if (result.kind !== 'enriched') throw new Error('enrichment');
  expect(result.changes[0].evidence.upstream.sourceIds).toEqual(
    known.changes[0].evidence.upstream.sourceIds,
  );
  expect(result.changes[0].evidence.upstream.status).toBe(
    known.changes[0].evidence.upstream.status,
  );
  good.reader.close();
  bad.reader.close();
});
test('an empty registry description still yields a non-empty metadata excerpt', async () => {
  const f = await collectAdvisoryUv();
  const opened = createUpstreamReader(limits, {
    now: () => 0,
    fetch: async (url) => {
      const parts = new URL(url).pathname.split('/').map(decodeURIComponent);
      return Response.json({ info: { name: parts[2], version: parts[3], description: '' } });
    },
  });
  if (opened.kind !== 'ready') throw new Error('reader');
  const result = await enrichUpstream(
    { ...f.input, sources: f.input.sources.filter((s) => !s.id.startsWith('proof:')), limits },
    opened,
  );
  if (result.kind !== 'enriched') throw new Error('enrichment');
  const metadata = result.sources.filter((s) => s.kind === 'metadata' && s.id.startsWith('s2:'));
  expect(metadata.length).toBeGreaterThan(0);
  expect(
    metadata.every((s) => s.provenance.kind === 'upstream' && s.provenance.excerpt.length > 0),
  ).toBe(true);
  opened.reader.close();
});

/** Registry URL the npm reader requests for one side of a change. */
function registryUrl(instance: { name: string; version: string }) {
  return (
    'https://registry.npmjs.org/' +
    encodeURIComponent(instance.name) +
    '/' +
    encodeURIComponent(instance.version)
  );
}
function registryReader(
  overrides: Partial<typeof limits>,
  respond: (url: string) => Response | null = () => null,
) {
  const calls: string[] = [];
  const r = createUpstreamReader(
    { ...limits, ...overrides },
    {
      now: () => 0,
      fetch: async (url) => {
        calls.push(url);
        const custom = respond(url);
        if (custom) return custom;
        const parts = new URL(url).pathname.split('/').map(decodeURIComponent);
        return Response.json({
          _id: parts[1] + '@' + parts[2],
          name: parts[1],
          version: parts[2],
          dist: { integrity },
          description: 'Exact version description.',
        });
      },
    },
  );
  if (r.kind !== 'ready') throw new Error('reader');
  return { ...r, calls };
}
test("one member's oversized response leaves the others intact", async () => {
  const input = await fixture(3);
  const target = input.changes[1].to as { name: string; version: string };
  const r = registryReader({}, (url) =>
    url === registryUrl(target)
      ? Response.json({ description: 'x'.repeat(limits.maxResponseBytes + 1) })
      : null,
  );
  const result = await enrichUpstream(input, { reader: r.reader });
  expect(result.kind).toBe('enriched');
  if (result.kind !== 'enriched') throw new Error('enrichment');
  expect(result).not.toHaveProperty('stopped');
  const [first, second, ...rest] = result.changes;
  expect(first.evidence.upstream.status).toBe('partial');
  expect(second.evidence.upstream.reasons).toContain('budget');
  expect(second.evidence.upstream.reasons).not.toContain('missing');
  for (const change of rest) expect(change.evidence.upstream.status).toBe('partial');
  r.reader.close();
});
test("a repeat run whose member's metadata changed rolls back only that member as a conflict", async () => {
  const input = await fixture(3);
  const first = registryReader({});
  const known = await enrichUpstream(input, { reader: first.reader });
  first.reader.close();
  if (known.kind !== 'enriched') throw new Error('enrichment');
  // The repeat run carries the first run's sources. The registry now describes one member's exact
  // version differently, so its metadata source has the same id and different content.
  const target = input.changes[1].to as { name: string; version: string };
  const r = registryReader({}, (url) =>
    url === registryUrl(target)
      ? Response.json({
          _id: target.name + '@' + target.version,
          name: target.name,
          version: target.version,
          dist: { integrity },
          description: 'A changed exact version description.',
        })
      : null,
  );
  const result = await enrichUpstream(
    { ...input, changes: known.changes, sources: known.sources, findings: known.findings },
    { reader: r.reader },
  );
  r.reader.close();
  if (result.kind !== 'enriched') throw new Error('enrichment');
  expect(result).not.toHaveProperty('stopped');
  // The member keeps its first-run citations and records the conflict, not a budget stop.
  expect(result.changes[1].evidence.upstream).toEqual({
    status: 'partial',
    sourceIds: known.changes[1].evidence.upstream.sourceIds,
    reasons: ['unsupported', 'conflict'],
  });
  for (const index of [0, 2, 3]) expect(result.changes[index]).toEqual(known.changes[index]);
});
test("a member's attempt overflow drops only the stage that overflowed", async () => {
  const input = await fixture(3);
  const probe = registryReader({});
  const normal = await enrichUpstream(input, { reader: probe.reader });
  probe.reader.close();
  if (normal.kind !== 'enriched') throw new Error('enrichment');
  // The last member is the first to cross one attempt fewer than a normal run records.
  const last = input.changes[3];
  const maxAttempts = normal.attempts.length - 1;
  const r = registryReader({ maxAttempts });
  const result = await enrichUpstream(await fixture(3, { maxAttempts }), { reader: r.reader });
  r.reader.close();
  if (result.kind !== 'enriched') throw new Error('enrichment');
  expect(result).not.toHaveProperty('stopped');
  // Its last optional stage overflows, so what the member had by then is kept.
  const upstream = result.changes[3].evidence.upstream;
  expect(upstream.disposition).toBe('unsourced');
  expect(upstream.status).toBe('partial');
  expect(upstream.reasons).toEqual(['unsupported', 'budget']);
  expect(upstream.sourceIds).toEqual(normal.changes[3].evidence.upstream.sourceIds);
  expect(result.publicIdentities.filter((p) => p.memberId === last.id)).toEqual(
    normal.publicIdentities.filter((p) => p.memberId === last.id),
  );
  expect(result.attempts.filter((a) => a.memberId === last.id).map((a) => a.stage)).toEqual([
    'metadata',
    'release',
    'compare',
    'range',
  ]);
  expect(result.attempts.length).toBeLessThanOrEqual(maxAttempts);
  for (const index of [0, 1, 2]) expect(result.changes[index]).toEqual(normal.changes[index]);
});
test('an enrichment whose attempts exactly fill its cap keeps every member research', async () => {
  // The fixture yields a fixed attempt count, not the register's 512, so the cap is the count
  // the normal run records; the one-attempt-short case is pinned by the overflow test above.
  const input = await fixture(3);
  const probe = registryReader({});
  const normal = await enrichUpstream(input, { reader: probe.reader });
  probe.reader.close();
  if (normal.kind !== 'enriched') throw new Error('enrichment');
  const maxAttempts = normal.attempts.length;
  const r = registryReader({ maxAttempts });
  const result = await enrichUpstream(await fixture(3, { maxAttempts }), { reader: r.reader });
  r.reader.close();
  expect(result).toEqual(normal);
});
/** The smallest retained-bytes share that still fits one-addition fixture input. */
async function smallestFittingShare() {
  const fits = async (bytes: number) => {
    const opened = createUpstreamReader(
      { ...limits, maxRetainedBytes: bytes },
      { now: () => 0, fetch: async () => Response.json({}, { status: 404 }) },
    );
    if (opened.kind !== 'ready') throw new Error('reader');
    const result = await enrichUpstream(await fixture(1, { maxRetainedBytes: bytes }), opened);
    opened.reader.close();
    return result.kind === 'enriched';
  };
  let maxRetainedBytes = 1;
  while (!(await fits(maxRetainedBytes))) maxRetainedBytes *= 2;
  for (let low = maxRetainedBytes / 2; low + 1 < maxRetainedBytes;) {
    const mid = Math.floor((low + maxRetainedBytes) / 2);
    if (await fits(mid)) maxRetainedBytes = mid;
    else low = mid;
  }
  return maxRetainedBytes;
}
type Instance = { name: string; version: string };
/** A registry reader at `maxRetainedBytes` whose metadata for `large` has a long description. */
function largeMetadataReader(maxRetainedBytes: number, large: Instance, description: string) {
  return registryReader({ maxRetainedBytes }, (url) =>
    url === registryUrl(large)
      ? Response.json({
          _id: large.name + '@' + large.version,
          name: large.name,
          version: large.version,
          dist: { integrity },
          description,
        })
      : null,
  );
}
test('a member over its bounds while reading ahead is rolled back, so later members still read', async () => {
  const maxRetainedBytes = await smallestFittingShare();
  const input = await fixture(1, { maxRetainedBytes });
  const update = input.changes[0] as { from: Instance; to: Instance };
  const added = input.changes[1] as { to: Instance };
  // The proposed side's metadata is large, so retaining both sides overflows the first member.
  const r = largeMetadataReader(maxRetainedBytes, update.to, 'x'.repeat(5000));
  const result = await enrichUpstream(input, { reader: r.reader });
  r.reader.close();
  if (result.kind !== 'enriched') throw new Error('enrichment');
  // As in the member loop: the first member overflows and is rolled back, and the next still reads.
  expect(r.calls).toEqual([
    registryUrl(update.from),
    registryUrl(update.to),
    registryUrl(added.to),
  ]);
  expect(result.changes[0].evidence.upstream).toEqual({
    status: 'unavailable',
    reasons: ['budget'],
    sourceIds: [],
  });
  expect(result.attempts.map((a) => a.memberId)).not.toContain(input.changes[0].id);
  expect(result.attempts.map((a) => a.memberId)).toContain(input.changes[1].id);
});
test('a member over its bounds after its base side does not read its proposed side', async () => {
  const maxRetainedBytes = await smallestFittingShare();
  const input = await fixture(1, { maxRetainedBytes });
  const update = input.changes[0] as { from: Instance; to: Instance };
  const added = input.changes[1] as { to: Instance };
  // Quotes double when serialized, so the base side's excerpt, a third of the share in quotes,
  // overflows the share with the rest of the member, while the response, about two thirds of it,
  // stays small enough that the reader itself never stops. The count is taken from the share, not
  // from limit:packet.textBytes, which L11 raised past the point where the response alone would
  // overflow it; it stays under that cap, so the excerpt is never clipped.
  const quotes = Math.floor(maxRetainedBytes / 3);
  expect(quotes).toBeLessThanOrEqual(limit('packet.textBytes'));
  const r = largeMetadataReader(maxRetainedBytes, update.from, '"'.repeat(quotes));
  const result = await enrichUpstream(input, { reader: r.reader });
  r.reader.close();
  if (result.kind !== 'enriched') throw new Error('enrichment');
  expect(r.calls).not.toContain(registryUrl(update.to));
  expect(r.calls).toEqual([registryUrl(update.from), registryUrl(added.to)]);
  expect(result.changes[0].evidence.upstream).toEqual({
    status: 'unavailable',
    reasons: ['budget'],
    sourceIds: [],
  });
});
test('share exhaustion keeps completed members and their identities', async () => {
  const input = await fixture(3);
  const probe = registryReader({});
  await enrichUpstream(input, { reader: probe.reader });
  probe.reader.close();
  const second = input.changes[1] as {
    from?: { name: string; version: string } | null;
    to?: { name: string; version: string } | null;
  };
  const secondUrl = registryUrl((second.from ?? second.to)!);
  const firstMemberRequests = probe.calls.indexOf(secondUrl);
  expect(firstMemberRequests).toBeGreaterThan(0);
  const bounded = fixture(3, { maxRequests: firstMemberRequests });
  const r = registryReader({ maxRequests: firstMemberRequests });
  const result = await enrichUpstream(await bounded, { reader: r.reader });
  expect(result.kind).toBe('enriched');
  if (result.kind !== 'enriched') throw new Error('enrichment');
  expect(result).toHaveProperty('stopped', 'budget');
  const firstSides = [input.changes[0].from, input.changes[0].to].filter(Boolean).length;
  const firstIdentities = result.publicIdentities.filter((p) => p.memberId === input.changes[0].id);
  expect(firstIdentities).toHaveLength(firstSides);
  for (const change of result.changes.slice(1))
    expect(change.evidence.upstream).toEqual({
      status: 'unavailable',
      reasons: ['budget'],
      sourceIds: [],
    });
  r.reader.close();
});
test('identities established before a stop in the middle of a member survive', async () => {
  const input = await fixture(3);
  const updated = input.changes[2] as { id: string; from: unknown; to: unknown };
  expect(updated.from && updated.to).toBeTruthy();
  const probe = registryReader({});
  await enrichUpstream(input, { reader: probe.reader });
  probe.reader.close();
  // Only the updated member's base read fits before the share runs out.
  const maxRequests = probe.calls.indexOf(
    registryUrl(updated.to as { name: string; version: string }),
  );
  expect(maxRequests).toBeGreaterThan(0);
  const r = registryReader({ maxRequests });
  const result = await enrichUpstream(await fixture(3, { maxRequests }), { reader: r.reader });
  r.reader.close();
  if (result.kind !== 'enriched') throw new Error('enrichment');
  expect(result.stopped).toBe('budget');
  expect(
    result.publicIdentities.filter((p) => p.memberId === updated.id).map((p) => p.side),
  ).toEqual(['base']);
  expect(result.changes[2].evidence.upstream.reasons).toEqual(['budget']);
  expect(result.changes[3].evidence.upstream).toEqual({
    status: 'unavailable',
    reasons: ['budget'],
    sourceIds: [],
  });
});
/** A registry reader where each package names its own public GitHub repository, which has no tags. */
function ownRepositoryReader(overrides: Partial<typeof limits>) {
  return registryReader(overrides, (url) => {
    const u = new URL(url);
    if (u.hostname === 'registry.npmjs.org') {
      const [, name, version] = u.pathname.split('/').map(decodeURIComponent);
      return Response.json({
        _id: name + '@' + version,
        name,
        version,
        dist: { integrity },
        description: 'Exact version description.',
        repository: { url: 'https://github.com/fixture/' + name },
      });
    }
    const [, , owner, repo, ...rest] = u.pathname.split('/');
    if (rest.length === 0) return Response.json({ private: false, full_name: owner + '/' + repo });
    return Response.json({}, { status: 404 });
  });
}
/** Whether an attempt was made in the optional pass. A stage not needed is recorded before it. */
const isOptional = ({ stage, target }: { stage: string; target: string }) =>
  target.startsWith('Metadata fallback') ||
  // These packages have no folder, so a tag with a package's name is the one tried last.
  (stage === 'release' && target.includes('@')) ||
  (['range', 'changelog'].includes(stage) && !/^No | satisfied /u.test(target));
test('a share that runs out during GitHub research keeps completed members and their identities', async () => {
  // #441: every other stop test runs out while reading metadata ahead. Here every member's
  // metadata is read, and the share runs out on a later member's first GitHub read.
  const overrides = { maxRequests: 500, maxAttempts: 1000 };
  const probe = ownRepositoryReader(overrides);
  const normal = await enrichUpstream(await fixture(3, overrides), { reader: probe.reader });
  probe.reader.close();
  if (normal.kind !== 'enriched') throw new Error('enrichment');
  expect(normal).not.toHaveProperty('stopped');
  const input = await fixture(3, overrides);
  const stopAt = 2;
  const member = input.changes[stopAt] as { id: string; to: Instance };
  // A whole path segment, so `child-1` never matches `child-10`'s repository.
  const repoReads = (name: string) =>
    probe.calls.filter((url) => {
      const { hostname, pathname } = new URL(url);
      return hostname === 'api.github.com' && pathname.split('/')[3] === name;
    });
  // Each member up to the stop reads GitHub, so a stop here discards real work if mishandled.
  for (const change of input.changes.slice(0, stopAt + 1))
    expect(repoReads((change as { to: Instance }).to.name), change.id).not.toEqual([]);
  const maxRequests = probe.calls.indexOf(repoReads(member.to.name)[0]);
  const npmReads = probe.calls.filter((url) => url.startsWith('https://registry.npmjs.org/'));
  expect(maxRequests).toBeGreaterThan(probe.calls.indexOf(npmReads.at(-1)!));

  const bounded = { ...overrides, maxRequests };
  const r = ownRepositoryReader(bounded);
  const result = await enrichUpstream(await fixture(3, bounded), { reader: r.reader });
  r.reader.close();
  expect(result.kind).toBe('enriched');
  if (result.kind !== 'enriched') throw new Error('enrichment');
  expect(result.stopped).toBe('budget');
  const identities = (from: typeof normal, id: string) =>
    from.publicIdentities.filter((p) => p.memberId === id);
  // The stop came before any change's optional lookups, so only the required ones are compared.
  const attempts = (from: typeof normal, id: string) =>
    from.attempts.filter((a) => a.memberId === id && !isOptional(a));
  for (const change of input.changes.slice(0, stopAt)) {
    const index = input.changes.indexOf(change);
    expect(result.changes[index]).toEqual(normal.changes[index]);
    expect(identities(normal, change.id).length).toBeGreaterThan(0);
    expect(identities(result, change.id)).toEqual(identities(normal, change.id));
    // Identity gaps are derived from these attempts, so a stop must keep them too.
    expect(attempts(normal, change.id).length).toBeGreaterThan(0);
    expect(attempts(result, change.id)).toEqual(attempts(normal, change.id));
  }
  // The member whose read was refused keeps the metadata and identity read for it ahead. As in
  // the attempt overflow test, a member with metadata alone carries `unsupported`, then the stop.
  const unbounded = normal.changes[stopAt].evidence.upstream;
  expect(unbounded.sourceIds.length).toBeGreaterThan(0);
  expect(result.changes[stopAt].evidence.upstream).toEqual({
    status: 'partial',
    sourceIds: unbounded.sourceIds,
    reasons: ['unsupported', 'budget'],
    // It was researched, and a refused repository read is a failure.
    disposition: 'failed',
  });
  expect(identities(result, member.id)).toEqual(identities(normal, member.id));
  const later = result.changes.slice(stopAt + 1);
  expect(later.length).toBeGreaterThan(0);
  // Those the stop kept from being researched keep what was read for them too, still undecided.
  for (const change of later) {
    const { sourceIds } = normal.changes.find((c) => c.id === change.id)!.evidence.upstream;
    expect(change.evidence.upstream).toEqual({ status: 'partial', reasons: ['budget'], sourceIds });
    expect(identities(result, change.id).length).toBeGreaterThan(0);
    expect(identities(result, change.id)).toEqual(identities(normal, change.id));
  }
});

test('a member a stop kept from being researched keeps the reasons it came with', async () => {
  const overrides = { maxRequests: 500, maxAttempts: 1000 };
  const probe = ownRepositoryReader(overrides);
  await enrichUpstream(await fixture(3, overrides), { reader: probe.reader });
  probe.reader.close();
  const bounded = { ...overrides, maxRequests: probe.calls.findIndex(isGitHubApi) };
  const input = await fixture(3, bounded);
  const last = input.changes.at(-1)!;
  last.evidence.upstream = { status: 'unavailable', reasons: ['permission'], sourceIds: [] };
  const r = ownRepositoryReader(bounded);
  const result = await enrichUpstream(input, { reader: r.reader });
  r.reader.close();
  if (result.kind !== 'enriched') throw new Error('enrichment');
  expect(result.changes.at(-1)!.evidence.upstream).toMatchObject({
    status: 'partial',
    reasons: ['permission', 'budget'],
  });
});

test('upstream bounds keep exactly research.maxAttempts attempts and refuse one more', async () => {
  const input = await fixture(3);
  const probe = registryReader({});
  const normal = await enrichUpstream(input, { reader: probe.reader });
  probe.reader.close();
  if (normal.kind !== 'enriched') throw new Error('enrichment');
  const cap = limit('research.maxAttempts');
  // Room for the padded attempts, so the attempt count, not retained bytes, is what binds.
  const limits = { ...input.limits, maxAttempts: cap, maxRetainedBytes: limit('packet.bytes') };
  const padded = (count: number) => ({
    ...normal,
    attempts: Array.from({ length: count }, (_, i) => normal.attempts[i % normal.attempts.length]),
  });
  expect(() => upstreamBounds(padded(cap), { limits })).not.toThrow();
  let reason: unknown;
  try {
    upstreamBounds(padded(cap + 1), { limits });
  } catch (error) {
    reason = (error as { reason?: unknown }).reason;
  }
  expect(reason).toBe('budget');
});

test('a package member records at most research.maxTagCandidates + 1 + the fixed attempts', async () => {
  // The worst path: every stage runs and every fixed site records its attempt. Both release tags
  // fail, the comparison drops its file list and is unavailable, its final recheck fails, every release the range scan
  // reads fails and the next one stops the scan, and all three changelog paths are missing.
  const input = await fixture(3);
  const index = input.changes.findIndex((c) => c.from && c.to);
  const member = input.changes[index] as {
    id: string;
    from: { name: string; version: string };
    to: { name: string; version: string };
  };
  const { name } = member.to,
    base = member.from.version,
    head = member.to.version;
  expect([base, head]).toEqual(['1.0.0', '1.1.0']);
  const candidates = 3;
  const repo = '/repos/fixture/orbit';
  const sha = { head: 'a'.repeat(40), base: 'd'.repeat(40), moved: 'e'.repeat(40) };
  const baseReads = { count: 0 };
  const ref = (tag: string, object: string) =>
    Response.json({ ref: 'refs/tags/' + tag, object: { type: 'commit', sha: object } });
  const manifest = (version: string) => {
    const bytes = Buffer.from(JSON.stringify({ name, version }));
    return Response.json({
      type: 'file',
      encoding: 'base64',
      content: bytes.toString('base64'),
      sha: createHash('sha1')
        .update('blob ' + bytes.length + '\0')
        .update(bytes)
        .digest('hex'),
    });
  };
  const releases = Array.from({ length: candidates + 1 }, (_, i) => ({
    id: i + 1,
    tag_name: `v1.0.${i + 1}`,
    draft: false,
    published_at: '2026-10-01T00:00:00Z',
    name: `v1.0.${i + 1}`,
    body: 'Intermediate notes.',
    html_url: `https://github.com/fixture/orbit/releases/tag/v1.0.${i + 1}`,
  }));
  const r = registryReader(
    { maxRequests: 200, maxTagCandidates: candidates, maxAttempts: 1000 },
    (url) => {
      const u = new URL(url);
      if (u.hostname === 'registry.npmjs.org') {
        const parts = u.pathname.split('/').map(decodeURIComponent);
        if (parts[1] !== name) return null;
        return Response.json({
          _id: parts[1] + '@' + parts[2],
          name: parts[1],
          version: parts[2],
          dist: { integrity },
          description: 'Exact version description.',
          repository: { url: 'https://github.com/fixture/orbit' },
        });
      }
      const path = u.pathname.replace(repo, '');
      if (!path) return Response.json({ private: false, full_name: 'fixture/orbit' });
      if (path === '/git/ref/tags/v' + head) return ref('v' + head, sha.head);
      // The base tag holds still for its resolution and check, then moves before the recheck.
      if (path === '/git/ref/tags/v' + base)
        return ref('v' + base, ++baseReads.count <= 2 ? sha.base : sha.moved);
      if (path === '/contents/package.json')
        return manifest(u.searchParams.get('ref') === sha.base ? base : head);
      if (path === '/releases') return Response.json(releases);
      // Page 1 is over the response cap at every size, so the file list is dropped and records an
      // attempt of its own; the files-free pages then fail, so the comparison is unavailable.
      if (path.startsWith('/compare/') && u.searchParams.get('page') === '1')
        return Response.json({ files: 'x'.repeat(limits.maxResponseBytes + 1) });
      return Response.json({}, { status: 404 });
    },
  );
  const result = await enrichUpstream(
    await fixture(3, { maxRequests: 200, maxTagCandidates: candidates, maxAttempts: 1000 }),
    { reader: r.reader },
  );
  r.reader.close();
  if (result.kind !== 'enriched') throw new Error('enrichment');
  const stages = result.attempts.filter((a) => a.memberId === member.id).map((a) => a.stage);
  const count = (stage: string) => stages.filter((s) => s === stage).length;
  expect({
    metadata: count('metadata'),
    release: count('release'),
    compare: count('compare'),
    range: count('range'),
    changelog: count('changelog'),
  }).toEqual({ metadata: 3, release: 2, compare: 3, range: candidates + 1, changelog: 3 });
  expect(stages).toHaveLength(candidates + 1 + UPSTREAM_FIXED_ATTEMPTS);
});

/** A Contents API answer for `value` as a JSON file, or for `value` itself when it is text. */
function contents(value: unknown) {
  const bytes = Buffer.from(typeof value === 'string' ? value : JSON.stringify(value));
  return Response.json({
    type: 'file',
    encoding: 'base64',
    content: bytes.toString('base64'),
    sha: createHash('sha1')
      .update('blob ' + bytes.length + '\0')
      .update(bytes)
      .digest('hex'),
  });
}

/** What one Git tag leads to; `notes` is its release's text. */
type OrbitTag = 'missing' | 'refused' | 'other' | 'no notes' | { notes: string };
type Orbit = {
  /** The proposed version's two tags, `v` form first. */
  head?: [OrbitTag, OrbitTag];
  /** Researches the updated member after every other one. */
  last?: boolean;
  packetBytes?: number;
  /** The old version's `v` tag; its other tag is always missing. */
  base?: 'missing' | 'refused' | 'proven';
  /** Overrides of the comparison page: one commit and one patched file by default. */
  compared?: object;
  repository?: { head?: unknown; base?: unknown };
  /** A side whose registry read is refused. */
  registryRefuses?: 'head' | 'base';
  changelog?: string;
  releases?: () => Response;
  limits?: Partial<typeof limits>;
};
const ORBIT_LIMITS = { maxRequests: 200, maxAttempts: 1000 };
/**
 * Enriches the npm fixture with its updated member's package in the public repository
 * `fixture/orbit`, as `orbit` describes it. No other member names a repository.
 */
async function enrichOrbit(orbit: Orbit) {
  const { head = ['missing', 'missing'], base = 'missing', compared = {} } = orbit;
  const overrides = { ...ORBIT_LIMITS, ...orbit.limits };
  const collected = await fixture(3, overrides);
  const updated = (c: (typeof collected.changes)[number]) => !!(c.from && c.to);
  const changes = orbit.last
    ? [...collected.changes].sort((a, b) => Number(updated(a)) - Number(updated(b)))
    : collected.changes;
  const { packetBytes } = orbit;
  const input = { ...collected, changes, ...(packetBytes ? { packetBytes } : {}) };
  const index = changes.findIndex(updated);
  const { name, version } = input.changes[index].to as Instance;
  const old = (input.changes[index].from as Instance).version;
  const commit = { base: 'd'.repeat(40), tags: ['a'.repeat(40), 'b'.repeat(40)] };
  const tags = ['v' + version, version];
  const missing = () => Response.json({}, { status: 404 });
  const refused = () => Response.json({}, { status: 500 });
  const ref = (tag: string, sha: string) =>
    Response.json({ ref: 'refs/tags/' + tag, object: { type: 'commit', sha } });
  const github = (url: URL) => {
    const path = decodeURIComponent(url.pathname).replace('/repos/fixture/orbit', '');
    if (!path) return Response.json({ private: false, full_name: 'fixture/orbit' });
    if (path === '/git/ref/tags/v' + old && base !== 'missing')
      return base === 'refused' ? refused() : ref('v' + old, commit.base);
    for (const [i, tag] of tags.entries()) {
      const kind = head[i];
      if (path === '/git/ref/tags/' + tag && kind !== 'missing')
        return kind === 'refused' ? refused() : ref(tag, commit.tags[i]);
      if (path === '/releases/tags/' + tag && typeof kind === 'object')
        return Response.json({
          id: i + 1,
          tag_name: tag,
          draft: false,
          published_at: '2026-10-01T00:00:00Z',
          name: tag,
          body: kind.notes,
          html_url: 'https://github.com/fixture/orbit/releases/tag/' + tag,
        });
    }
    if (path === '/contents/package.json') {
      const at = url.searchParams.get('ref')!;
      if (at === commit.base) return contents({ name, version: old });
      const other = head[commit.tags.indexOf(at)] === 'other';
      return contents({ name: other ? 'another-package' : name, version });
    }
    if (path === '/contents/CHANGELOG.md' && orbit.changelog) return contents(orbit.changelog);
    if (path === '/releases') return orbit.releases?.() ?? Response.json([]);
    if (path.startsWith('/compare/' + commit.base)) {
      const target = path.split('...')[1];
      return Response.json({
        base_commit: { sha: commit.base },
        merge_base_commit: { sha: commit.base },
        status: 'ahead',
        ahead_by: 1,
        behind_by: 0,
        total_commits: 1,
        commits: [{ sha: target, commit: { message: 'Change' } }],
        files: [{ filename: 'index.js', patch: '+change' }],
        ...compared,
      });
    }
    return missing();
  };
  const r = registryReader(overrides, (url) => {
    const parsed = new URL(url);
    if (parsed.hostname === 'api.github.com') return github(parsed);
    const [, readName, readVersion] = parsed.pathname.split('/').map(decodeURIComponent);
    if (readName !== name) return null;
    const side = readVersion === version ? 'head' : 'base';
    if (orbit.registryRefuses === side) return refused();
    const link = { url: 'https://github.com/fixture/orbit' };
    return Response.json({
      _id: name + '@' + readVersion,
      name,
      version: readVersion,
      dist: { integrity },
      description: 'Exact version description.',
      repository: orbit.repository && side in orbit.repository ? orbit.repository[side] : link,
    });
  });
  const result = await enrichUpstream(input, { reader: r.reader });
  r.reader.close();
  if (result.kind !== 'enriched') throw new Error('enrichment');
  const change = result.changes[index];
  return {
    result,
    calls: r.calls,
    index,
    upstream: change.evidence.upstream,
    attempts: result.attempts.filter((a) => a.memberId === change.id),
  };
}

describe('evidence a change keeps when a later stage stops or does not fit', () => {
  const noPatch = { files: [{ filename: 'image.png' }] };
  // Every stage runs, each with a source, and the deciding ones end as `limited`.
  const full: Orbit = {
    head: ['no notes', 'missing'],
    base: 'proven',
    compared: noPatch,
    changelog: '# Changes',
    releases: () =>
      Response.json([
        {
          id: 9,
          tag_name: 'v1.0.5',
          draft: false,
          published_at: '2026-10-01T00:00:00Z',
          name: 'v1.0.5',
          body: 'Intermediate notes.',
          html_url: 'https://github.com/fixture/orbit/releases/tag/v1.0.5',
        },
      ]),
    last: true,
  };
  type Run = Awaited<ReturnType<typeof enrichOrbit>>;
  const stages = (run: Run) => new Set(run.attempts.map((a) => a.stage));
  /** Attempts recorded, over every member, before the updated one's first of `stage`. */
  const before = (run: Run, stage: string) => {
    const { attempts, changes } = run.result;
    const first = attempts.findIndex(
      (a) => a.memberId === changes[run.index].id && a.stage === stage,
    );
    const earlier = attempts.slice(0, first);
    // The other members' optional attempts come after every required one.
    const required = ['release', 'compare'].includes(stage);
    return required ? earlier.filter((a) => !isOptional(a)).length : first;
  };
  const read = (run: Run, path: string) =>
    run.calls.findIndex((url) => new URL(url).pathname === '/repos/fixture/orbit' + path);

  test.each(['release', 'compare'])('an overflow in the %s stage fails it', async (stage) => {
    const normal = await enrichOrbit(full);
    expect(normal.upstream.disposition).toBe('limited');
    const maxAttempts = before(normal, stage);
    const run = await enrichOrbit({ ...full, limits: { maxAttempts } });
    expect(run.result.attempts.length).toBeLessThanOrEqual(maxAttempts);
    // Its metadata stays. A missing disposition counts as failed.
    expect(stages(run)).toEqual(new Set(['metadata']));
    expect(run.upstream.status).toBe('partial');
    expect(run.upstream.reasons).toContain('budget');
    expect(run.upstream).not.toHaveProperty('disposition');
    expect(run.result).not.toHaveProperty('stopped');
    // Nothing optional is read for it.
    expect(read(run, '/releases')).toBe(-1);
    expect(read(run, '/contents/CHANGELOG.md')).toBe(-1);
  });

  test('notes that do not fit the packet by one byte are dropped and fail it', async () => {
    const reviewed: Orbit = { head: [{ notes: 'Fixed a bug.' }, 'missing'], last: true };
    const packetBytes = packetPart((await enrichOrbit(reviewed)).result);
    expect((await enrichOrbit({ ...reviewed, packetBytes })).upstream.disposition).toBe('reviewed');
    const run = await enrichOrbit({ ...reviewed, packetBytes: packetBytes - 1 });
    expect(run.upstream).not.toHaveProperty('disposition');
    expect(packetPart(run.result)).toBeLessThan(packetBytes);
  });

  test.each<[string, string[]]>([
    ['range', ['metadata', 'release', 'compare']],
    ['changelog', ['metadata', 'release', 'compare', 'range']],
  ])('an overflow in the %s stage drops only that stage', async (stage, kept) => {
    const normal = await enrichOrbit(full);
    const run = await enrichOrbit({ ...full, limits: { maxAttempts: before(normal, stage) } });
    expect([...stages(run)]).toEqual(kept);
    expect(run.upstream).toMatchObject({ status: 'partial', disposition: 'limited' });
    expect(run.upstream.reasons).toContain('budget');
    // Its sources are the first ones of the full run, in order.
    const { sourceIds } = run.upstream;
    expect(sourceIds.length).toBeLessThan(normal.upstream.sourceIds.length);
    expect(normal.upstream.sourceIds.slice(0, sourceIds.length)).toEqual(sourceIds);
  });

  test('decided evidence that fits exactly is kept without the reason for the drop', async () => {
    const normal = await enrichOrbit(full);
    const cut = await enrichOrbit({ ...full, limits: { maxAttempts: before(normal, 'range') } });
    // One byte short of the decided evidence with `budget` added.
    const packetBytes = packetPart(cut.result) - 1;
    const run = await enrichOrbit({ ...full, packetBytes });
    expect(packetPart(run.result)).toBeLessThanOrEqual(packetBytes);
    const reasons = cut.upstream.reasons.filter((reason) => reason !== 'budget');
    expect(run.upstream).toEqual({ ...cut.upstream, reasons });
  });

  test('metadata that fits exactly goes too when the reason does not fit beside it', async () => {
    const normal = await enrichOrbit(full);
    const cut = await enrichOrbit({ ...full, limits: { maxAttempts: before(normal, 'release') } });
    // The other members as they are then: their optional stages, cut short here, come later.
    const changes = normal.result.changes.map((c, i) =>
      i === cut.index ? cut.result.changes[i] : c,
    );
    const packetBytes = packetPart({ ...cut.result, changes }) - 1;
    const run = await enrichOrbit({ ...full, packetBytes });
    expect(packetPart(run.result)).toBeLessThanOrEqual(packetBytes);
    expect(run.upstream).toEqual({ status: 'unavailable', reasons: ['budget'], sourceIds: [] });
  });

  test.each([
    ['range', '/releases'],
    ['changelog', '/contents/CHANGELOG.md'],
  ])('a stop in the %s stage leaves every change decided', async (_, path) => {
    for (const last of [true, false]) {
      const normal = await enrichOrbit({ ...full, last });
      const maxRequests = read(normal, path);
      expect(maxRequests).toBeGreaterThan(0);
      const run = await enrichOrbit({ ...full, last, limits: { maxRequests } });
      expect(run.result.stopped).toBe('budget');
      expect(run.upstream.disposition).toBe('limited');
      const dispositions = (from: Run) =>
        from.result.changes.map((c) => c.evidence.upstream.disposition);
      expect(dispositions(run)).toEqual(dispositions(normal));
      expect(run.result.everyChangeDecided).toBe(true);
    }
  });

  test('a stop while metadata is read ahead decides only what metadata alone can', async () => {
    const { result, upstream } = await enrichOrbit({ ...full, limits: { maxRequests: 2 } });
    expect(result.stopped).toBe('budget');
    expect(upstream).not.toHaveProperty('disposition');
    // Two added packages' metadata was read, one request each, and names no repository.
    const dispositions = result.changes.map((c) => c.evidence.upstream.disposition);
    expect(dispositions.filter(Boolean)).toEqual(['unsourced', 'unsourced']);
    expect(result).not.toHaveProperty('everyChangeDecided');
  });
});

describe('the disposition of an npm or uv change', () => {
  const notes = { notes: 'Fixed a bug.' };
  const long = { notes: 'n'.repeat(limit('packet.textBytes') + 1) };
  const noPatch = { files: [{ filename: 'image.png' }] };
  const longChange = {
    files: [{ filename: 'index.js', patch: 'p'.repeat(limit('packet.textBytes') + 1) }],
  };
  const empty = {
    status: 'behind',
    ahead_by: 0,
    behind_by: 2,
    total_commits: 0,
    commits: [],
    files: [],
  };
  const disposition = async (orbit: Orbit) => (await enrichOrbit(orbit)).upstream.disposition;

  test.each<[string, string, Orbit]>([
    ['reviewed', 'notes kept whole', { head: [notes, 'missing'] }],
    [
      'reviewed',
      'shortened notes beside a complete comparison',
      { head: [long, 'missing'], base: 'proven' },
    ],
    ['clipped', 'shortened notes without an old tag', { head: [long, 'missing'] }],
    [
      'clipped',
      'shortened notes beside a failed comparison',
      { head: [long, 'missing'], base: 'refused' },
    ],
    [
      'clipped',
      'a complete comparison that is too long',
      { head: ['no notes', 'missing'], base: 'proven', compared: longChange },
    ],
    [
      'limited',
      'a proven old tag, no release, and a file without a patch',
      { head: ['no notes', 'missing'], base: 'proven', compared: noPatch },
    ],
    ['none', 'no tags', {}],
    ['none', 'a tag without notes', { head: ['no notes', 'missing'] }],
    [
      'none',
      'a tag without notes and an empty comparison',
      { head: ['no notes', 'missing'], base: 'proven', compared: empty },
    ],
    [
      'none',
      'a tag without notes, when the old version names another repository',
      {
        head: ['no notes', 'missing'],
        base: 'refused',
        repository: { base: { url: 'https://github.com/fixture/elsewhere' } },
      },
    ],
    [
      'none',
      'a tag without notes, when the old version names no repository',
      { head: ['no notes', 'missing'], base: 'refused', repository: { base: undefined } },
    ],
    ['failed', 'a refused old tag', { head: ['no notes', 'missing'], base: 'refused' }],
  ])('%s: %s', async (expected, _, orbit) => {
    expect(await disposition(orbit)).toBe(expected);
  });

  test('one failed target tag decides unless the other has notes, in either order', async () => {
    for (const other of ['missing', 'other', 'no notes'] as const) {
      expect(await disposition({ head: ['refused', other] }), other).toBe('failed');
      expect(await disposition({ head: [other, 'refused'] }), other).toBe('failed');
    }
    expect(await disposition({ head: ['refused', notes] })).toBe('reviewed');
    expect(await disposition({ head: [notes, 'refused'] })).toBe('reviewed');
  });

  test('two answered target tags give the same result in either order', async () => {
    for (const [pair, expected] of [
      [['other', 'missing'], 'unlinked'],
      [['other', 'no notes'], 'none'],
    ] as const) {
      const [first, second] = pair;
      expect(await disposition({ head: [first, second] }), pair.join()).toBe(expected);
      expect(await disposition({ head: [second, first] }), pair.join()).toBe(expected);
    }
  });

  test('metadata refused for the old version alone fails unless the notes were read', async () => {
    expect(await disposition({ registryRefuses: 'base' })).toBe('failed');
    expect(await disposition({ registryRefuses: 'base', head: [notes, 'missing'] })).toBe(
      'reviewed',
    );
    expect(await disposition({ registryRefuses: 'base', head: [long, 'missing'] })).toBe('clipped');
    expect(await disposition({ registryRefuses: 'head', head: [notes, 'missing'] })).toBe('failed');
  });

  test('only the target needs a readable repository link', async () => {
    const link = { url: 'https://gitlab.com/fixture/orbit' };
    const head: Orbit['head'] = [notes, 'missing'];
    expect(await disposition({ repository: { head: link }, head })).toBe('unsourced');
    expect(await disposition({ repository: { base: link }, head })).toBe('reviewed');
  });

  test('an unreadable link is failed when the old version could not be read', async () => {
    const repository = { head: undefined };
    expect(await disposition({ repository, registryRefuses: 'base' })).toBe('failed');
  });

  test('a PyPI link under a label that is not read is unsourced', async () => {
    const run = async (label: string) => {
      const f = await collectAdvisoryUv();
      const opened = createUpstreamReader(limits, {
        now: () => 0,
        fetch: async (url) => {
          const { hostname, pathname } = new URL(url);
          const parts = pathname.split('/').map(decodeURIComponent);
          if (hostname === 'api.github.com')
            return parts.length === 4
              ? Response.json({ private: false, full_name: 'fixture/orbit' })
              : Response.json({}, { status: 404 });
          const project_urls = { [label]: 'https://github.com/fixture/orbit' };
          return Response.json({ info: { name: parts[2], version: parts[3], project_urls } });
        },
      });
      if (opened.kind !== 'ready') throw new Error('reader');
      const sources = f.input.sources.filter((s) => !s.id.startsWith('proof:'));
      const result = await enrichUpstream({ ...f.input, sources, limits }, opened);
      opened.reader.close();
      if (result.kind !== 'enriched') throw new Error('enrichment');
      return result.changes.map((change) => change.evidence.upstream.disposition);
    };
    expect(await run('Code')).toEqual(['unsourced']);
    expect(await run('Source')).toEqual(['none']);
  });

  test('the in-range and changelog stages leave it as it was', async () => {
    const release = (version: string) => ({
      id: 9,
      tag_name: 'v' + version,
      draft: false,
      published_at: '2026-10-01T00:00:00Z',
      name: 'v' + version,
      body: 'Intermediate notes.',
      html_url: 'https://github.com/fixture/orbit/releases/tag/v' + version,
    });
    const { upstream, attempts } = await enrichOrbit({
      head: ['no notes', 'missing'],
      base: 'proven',
      compared: noPatch,
      changelog: '# Changes',
      releases: () => Response.json([release('1.0.5')]),
    });
    expect(attempts.filter((a) => a.stage === 'range')).not.toEqual([]);
    expect(attempts).toContainEqual(
      expect.objectContaining({ stage: 'changelog', outcome: 'available' }),
    );
    expect(upstream).toMatchObject({ status: 'partial', disposition: 'limited' });
  });
});

describe('the batched tag existence pre-pass', () => {
  const sha = 'b'.repeat(40);
  // Only the anchor's proposed tag exists. Its release is missing, so the comparison probes its base.
  const present = new Set(['fixture-anchor@1.1.0']);
  const absentTags = ['fixture-anchor@1.0.0', 'synthetic-child-0@1.0.0'];
  function blob(value: unknown) {
    const bytes = Buffer.from(JSON.stringify(value));
    return {
      type: 'file',
      encoding: 'base64',
      content: bytes.toString('base64'),
      sha: createHash('sha1')
        .update('blob ' + bytes.length + '\0')
        .update(bytes)
        .digest('hex'),
    };
  }
  function monorepo(
    graphql: (init: RequestInit) => Response = (init) =>
      graphqlTagAnswer(init, (_, tag) => present.has(tag)),
    githubToken = true,
    readerLimits: Partial<typeof limits> = {},
  ) {
    const calls: string[] = [];
    const sent: { variables: Record<string, string> }[] = [];
    const existence: TagExistenceMap = new Map();
    const opened = createUpstreamReader(
      { ...limits, ...readerLimits },
      {
        now: () => 0,
        githubToken,
        existence,
        fetch: async (url, init) => {
          calls.push(url);
          const parsed = new URL(url);
          if (parsed.origin === 'https://registry.npmjs.org') {
            const [, name, version] = parsed.pathname.split('/').map(decodeURIComponent);
            return Response.json({
              _id: name + '@' + version,
              name,
              version,
              dist: { integrity },
              description: 'Exact version description.',
              repository: {
                url: 'https://github.com/fixture/mono.git',
                directory: 'packages/' + name,
              },
            });
          }
          if (url === GITHUB_GRAPHQL_URL) {
            sent.push(JSON.parse(String(init.body)));
            return graphql(init);
          }
          const path = decodeURIComponent(parsed.pathname).replace('/repos/fixture/mono', '');
          const tag = path.slice('/git/ref/tags/'.length);
          if (path === '') return Response.json({ full_name: 'fixture/mono', private: false });
          if (path.startsWith('/git/ref/tags/') && present.has(tag))
            return Response.json({ ref: 'refs/tags/' + tag, object: { type: 'commit', sha } });
          if (path === '/contents/packages/fixture-anchor/package.json')
            return Response.json(blob({ name: 'fixture-anchor', version: '1.1.0' }));
          if (path === '/releases') return Response.json([]);
          return Response.json({}, { status: 404 });
        },
      },
    );
    if (opened.kind !== 'ready') throw new Error('reader');
    return { reader: opened.reader, calls, sent, existence };
  }
  /** The tags one query asked about. */
  const asked = ({ variables }: { variables: Record<string, string> }) =>
    Object.keys(variables)
      .filter((key) => key.startsWith('q'))
      .map((key) => variables[key].replace('refs/tags/', ''))
      .sort();
  const restTagProbes = (calls: string[]) =>
    calls.filter((url) => url.includes('/git/ref/')).map((url) => decodeURIComponent(url));
  async function run(r: ReturnType<typeof monorepo>, additions = 1) {
    const input = await fixture(additions, r.reader.limits);
    const result = await enrichUpstream(input, { reader: r.reader });
    r.reader.close();
    if (result.kind !== 'enriched') throw new Error('enrichment');
    return result;
  }

  test('a share that runs out while reading ahead keeps that metadata and sends no GitHub read', async () => {
    // Three members; the second member's head read is the first one the share refuses.
    const r = monorepo(undefined, true, { maxRequests: 2 });
    const result = await run(r, 2);
    const [first, stopped, later] = result.changes.map((change) => change.id);
    expect(result.stopped).toBe('budget');
    expect(r.calls.filter((url) => isGitHubApi(url))).toEqual([]);
    expect(r.sent).toEqual([]);
    expect(result.attempts.map((a) => [a.memberId, a.side, a.stage, a.outcome, a.reasons])).toEqual(
      [
        [first, 'head', 'metadata', 'available', []],
        [stopped, 'base', 'metadata', 'available', []],
        [stopped, 'head', 'metadata', 'skipped', ['budget']],
      ],
    );
    expect(result.publicIdentities.map((p) => [p.memberId, p.side])).toEqual([
      [first, 'head'],
      [stopped, 'base'],
    ]);
    const [firstUpstream, ...rest] = result.changes.map((change) => change.evidence.upstream);
    expect(firstUpstream).toMatchObject({ status: 'partial', reasons: ['unsupported', 'budget'] });
    expect(firstUpstream.sourceIds).toHaveLength(1);
    for (const upstream of rest)
      expect(upstream).toEqual({ status: 'unavailable', reasons: ['budget'], sourceIds: [] });
    expect(later).toBeDefined();
  });

  test('an absent tag is missing with no REST request, and the result is unchanged', async () => {
    const today = monorepo(undefined, false);
    const expected = await run(today);
    const batched = monorepo();
    expect(await run(batched)).toEqual(expected);
    expect(today.sent).toEqual([]);
    for (const tag of absentTags) {
      expect(restTagProbes(today.calls).some((url) => url.endsWith('/tags/' + tag))).toBe(true);
      expect(restTagProbes(batched.calls).some((url) => url.endsWith('/tags/' + tag))).toBe(false);
    }
    // One GraphQL POST stands in for every absent probe.
    expect(batched.calls.length).toBeLessThan(today.calls.length);
    expect(batched.existence.get(JSON.stringify(['fixture/mono', 'synthetic-child-0@1.0.0']))).toBe(
      'absent',
    );
  });

  test('a member whose candidates throw goes to REST alone; the others are still batched', async () => {
    const today = monorepo(undefined, false);
    const expected = await run(today);
    prepass.failFor = 'fixture-anchor';
    let batched;
    try {
      batched = monorepo();
      expect(await run(batched)).toEqual(expected);
    } finally {
      prepass.failFor = null;
    }
    // Only the other member's tag was asked about, and its absent answer replaced its REST probe.
    expect(asked(batched.sent[0])).toEqual(['synthetic-child-0@1.0.0']);
    expect(batched.existence.get(JSON.stringify(['fixture/mono', 'synthetic-child-0@1.0.0']))).toBe(
      'absent',
    );
    const probes = restTagProbes(batched.calls);
    expect(probes.some((url) => url.endsWith('/tags/synthetic-child-0@1.0.0'))).toBe(false);
    for (const tag of ['fixture-anchor@1.0.0', 'fixture-anchor@1.1.0'])
      expect(probes.some((url) => url.endsWith('/tags/' + tag))).toBe(true);
  });

  test('a present tag is proved over REST exactly as today', async () => {
    const today = monorepo(undefined, false);
    await run(today);
    const batched = monorepo();
    await run(batched);
    const proposed = (calls: string[]) =>
      restTagProbes(calls).filter((url) => url.endsWith('/tags/fixture-anchor@1.1.0'));
    expect(proposed(batched.calls).length).toBeGreaterThan(0);
    expect(proposed(batched.calls)).toEqual(proposed(today.calls));
    expect(batched.calls.filter((url) => url.includes('/contents/'))).toEqual(
      today.calls.filter((url) => url.includes('/contents/')),
    );
  });

  test('sibling packages in one repository, and both sides of a comparison, share one query', async () => {
    const r = monorepo();
    await run(r);
    expect(r.sent.map(asked)).toEqual([
      ['fixture-anchor@1.0.0', 'fixture-anchor@1.1.0', 'synthetic-child-0@1.0.0'],
      // Then every other tag name, once every required lookup has ended.
      [
        'fixture-anchor-v1.1.0',
        'fixture-anchor_v1.1.0',
        'synthetic-child-0-v1.0.0',
        'synthetic-child-0_v1.0.0',
        'v1.0.0',
        'v1.1.0',
      ],
    ]);
  });

  test("a missing candidate's attempt cites the release-tag page link, not a REST URL", async () => {
    const result = await run(monorepo());
    const attempt = result.attempts.find(
      (a) => a.stage === 'release' && a.target === 'synthetic-child-0@1.0.0',
    );
    expect(attempt).toMatchObject({
      url: 'https://github.com/fixture/mono/releases/tag/synthetic-child-0%401.0.0',
      outcome: 'unavailable',
      reasons: ['missing'],
    });
  });

  test.each([
    ['an error naming every alias', (init: RequestInit) => unknownAnswer(init)],
    ['a server error', () => Response.json({}, { status: 502 })],
  ])('an unknown answer (%s) is probed over REST as today', async (_, graphql) => {
    const today = monorepo(undefined, false);
    const expected = await run(today);
    const batched = monorepo(graphql);
    expect(await run(batched)).toEqual(expected);
    // One before the required lookups, and one for the other tags after them.
    expect(batched.sent).toHaveLength(2);
    expect(restTagProbes(batched.calls)).toEqual(restTagProbes(today.calls));
    for (const tag of [...absentTags, ...present])
      expect(restTagProbes(batched.calls).some((url) => url.endsWith('/tags/' + tag))).toBe(true);
  });

  test('after a GraphQL secondary limit, dispatch stops and unsettled candidates get rate_limit', async () => {
    const r = monorepo(() =>
      Response.json(
        { message: 'You have exceeded a secondary rate limit.' },
        { status: 403, headers: { 'retry-after': '3600' } },
      ),
    );
    const result = await run(r);
    const graphqlAt = r.calls.indexOf(GITHUB_GRAPHQL_URL);
    expect(graphqlAt).toBeGreaterThan(-1);
    const github = r.calls.slice(graphqlAt + 1).filter((url) => isGitHubApi(url));
    expect(github).toEqual([]);
    expect(result.changes.length).toBeGreaterThan(0);
    for (const change of result.changes)
      expect(change.evidence.upstream.reasons).toContain('rate_limit');
  });
});
function unknownAnswer(init: RequestInit) {
  const { variables } = JSON.parse(String(init.body)) as { variables: Record<string, string> };
  const aliases = Object.keys(variables)
    .filter((key) => key.startsWith('q'))
    .map((key) => 'c' + key.slice(1));
  return Response.json({
    data: { ...Object.fromEntries(aliases.map((alias) => [alias, null])), rateLimit: { cost: 1 } },
    errors: aliases.map((alias) => ({ type: 'NOT_FOUND', path: [alias], message: 'Not found.' })),
  });
}

const packetPart = ({ changes, sources, findings }: Record<string, unknown>) =>
  Buffer.byteLength(JSON.stringify({ changes, sources, findings }));

test('upstream keeps every member at a research byte bound equal to its packet bytes and cuts one byte under it', async () => {
  const input = await fixture(3);
  const run = async (packetBytes?: number) => {
    const r = registryReader({});
    try {
      return await enrichUpstream(
        { ...input, ...(packetBytes === undefined ? {} : { packetBytes }) },
        { reader: r.reader },
      );
    } finally {
      r.reader.close();
    }
  };
  const full = await run();
  if (full.kind !== 'enriched') throw new Error(JSON.stringify(full));
  const bound = packetPart(full);
  // Attempts, identities, and mappings never enter the packet, so the whole output is larger.
  // Mutation "count them against the bound": the at-bound run would cut a member.
  expect(Buffer.byteLength(JSON.stringify(full))).toBeGreaterThan(bound);
  expect(await run(bound)).toEqual(full);
  const under = await run(bound - 1);
  if (under.kind !== 'enriched') throw new Error(JSON.stringify(under));
  expect(packetPart(under)).toBeLessThanOrEqual(bound - 1);
  expect(under.changes.some((c) => c.evidence.upstream?.reasons.includes('budget'))).toBe(true);
});

test.each([0, -1, 1.5, '1', limit('packet.bytes') + 1])(
  'upstream refuses a research byte bound of %s',
  async (bound) => {
    const input = await fixture(3);
    const r = registryReader({});
    try {
      expect(
        await enrichUpstream({ ...input, packetBytes: bound as number }, { reader: r.reader }),
      ).toEqual({ kind: 'invalid' });
    } finally {
      r.reader.close();
    }
  },
);
