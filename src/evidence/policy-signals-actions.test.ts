import { expect, test } from 'vite-plus/test';
import { enrichPolicySignals } from './policy-signals.js';
import { attachActionInventoryFindings } from './policy-signals-actions.js';
import { createResearchCache } from './research-cache.js';
import { createMalwareReader } from './advisory-read.js';
import { createUpstreamReader } from './upstream-read.js';
import { enrichUpstream } from './upstream.js';
import { upstreamScenario, upstreamTestLimits } from '../../tests/parity/upstream.js';
import { validateReviewPacket } from '../schema.js';
import type { PacketChange } from '../schema.js';
import type { SignalEnrichment, PolicySignalInput } from './policy-signals.js';

type Served = {
  /** The version tags on the proposed commit, in the order the tag list gives them. */
  tags?: string[];
  /** When each tag's release was published; a tag without one has no release. */
  published?: Record<string, string>;
  mapped?: boolean;
  /** Whether the signals stage shares the run's cache, as in a review; true unless given. */
  shared?: boolean;
  /** Answers a path of the Action's repository in place of GitHub. */
  answer?: (path: string, stage: 'upstream' | 'signals') => Response | undefined;
  /** A tag the update moves to, in place of its commit. */
  ref?: string;
};
const proposedSha = '2'.repeat(40);
/** The publish time the signals stage gives one Action update, with every request it sent. */
async function publishTime({
  tags = ['v2.0.0'],
  published = {},
  mapped = true,
  shared = true,
  answer,
  ref,
}: Served) {
  const f = await upstreamScenario();
  const cache = createResearchCache({ maxEntryBytes: 1 << 20, maxTotalBytes: 1 << 26 });
  const action = f.input.changes.find((c) => c.ecosystem === 'actions')!;
  if (!action.to || !('action' in action.to)) throw new Error('action');
  const moved = ref ? { ...action, to: { ...action.to, ref, refKind: 'tag' } } : action;
  const input = {
    ...f.input,
    changes: f.input.changes.map((c) => (c === action ? moved : c)),
  } as typeof f.input;
  const prefix = `/repos/${action.to.action}`;
  let stage: 'upstream' | 'signals' = 'upstream';
  const calls = { upstream: [] as string[], signals: [] as string[] };
  const fetch = async (value: string, init: RequestInit) => {
    const url = new URL(value);
    if (!url.pathname.startsWith(prefix)) return f.fetch(value, init);
    const path = url.pathname.slice(prefix.length);
    calls[stage].push(path);
    const given = answer?.(path, stage);
    if (given) return given;
    if (path === '/tags')
      return Response.json([
        { name: 'v1.0.0', commit: { sha: '1'.repeat(40) } },
        ...tags.map((name) => ({ name, commit: { sha: proposedSha } })),
      ]);
    const [, tag] = /^\/(?:git\/ref|releases)\/tags\/(.+)$/u.exec(path) ?? [];
    if (!tags.includes(tag)) return f.fetch(value, init);
    if (path.startsWith('/git/'))
      return Response.json({
        ref: 'refs/tags/' + tag,
        object: { type: 'commit', sha: proposedSha },
      });
    if (!published[tag]) return Response.json({}, { status: 404 });
    return Response.json({
      id: tags.indexOf(tag) + 1,
      tag_name: tag,
      draft: false,
      published_at: published[tag],
      body: 'Release notes.',
      html_url: `https://github.com${prefix.slice('/repos'.length)}/releases/tag/${tag}`,
    });
  };
  const open = () => {
    const opened = createUpstreamReader(upstreamTestLimits, {
      now: () => 0,
      fetch,
      ...(stage === 'upstream' || shared ? { cache } : {}),
    });
    if (opened.kind !== 'ready') throw new Error('reader');
    return opened;
  };
  const first = open();
  const upstream = await enrichUpstream(input, first);
  first.reader.close();
  if (upstream.kind !== 'enriched') throw new Error('upstream');
  stage = 'signals';
  const second = open();
  const malware = createMalwareReader(f.advisoryLimits, {
    now: () => 0,
    fetch: async () => Response.json([]),
  });
  if (malware.kind !== 'ready') throw new Error('reader');
  const out = await enrichPolicySignals(
    {
      ...upstream,
      actionVersions: mapped ? upstream.actionVersions : [],
      evaluationTime: Date.parse('2026-11-07T00:00:00Z'),
      limits: { ...f.advisoryLimits, maxAttempts: 1000 },
    },
    { malwareReader: malware, upstreamReader: second.reader },
  );
  malware.close();
  second.reader.close();
  if (out.kind !== 'enriched') throw new Error(JSON.stringify(out));
  const packet = validateReviewPacket(
    {
      version: 1,
      ...f.expected,
      changes: out.changes,
      sources: out.sources,
      findings: out.findings,
      coverage: f.coverage,
      relationships: f.relationships,
      reachability: [],
      retryAfter: null,
    },
    f.expected,
  );
  expect(packet.ok, JSON.stringify(packet)).toBe(true);
  const before = upstream.changes.find((c) => c.id === action.id)!,
    after = out.changes.find((c) => c.id === action.id)!;
  expect([after.from, after.to]).toEqual([before.from, before.to]);
  const source = out.sources.find((s) => s.id === after.evidence.publishTime.sourceIds[0]);
  const finding = out.findings.find(
    (x) => x.memberId === action.id && x.kind === 'releaseMetadata',
  );
  return {
    calls,
    evidence: after.evidence.publishTime,
    publishedAt: finding?.kind === 'releaseMetadata' ? finding.publishedAt : null,
    excerpt: source?.provenance?.kind === 'upstream' ? source.provenance.excerpt : '',
    versions: upstream.actionVersions
      .filter((v) => v.memberId === action.id)
      .map((v) => [v.side, v.version]),
    notes: out.sources
      .filter((s) => s.kind === 'release' && s.memberIds.includes(action.id))
      .map((s) => s.status),
  };
}
const twoReleases = {
  tags: ['v2.0.0', '2.0.0'],
  published: { 'v2.0.0': '2026-11-01T00:00:00Z', '2.0.0': '2026-10-01T00:00:00Z' },
};

test('the earliest release of the version gives the publish time, whichever tag was chosen', async () => {
  const { publishedAt, excerpt, versions } = await publishTime(twoReleases);
  expect(versions).toContainEqual(['head', '2.0.0']);
  expect(publishedAt).toBe(Date.parse('2026-10-01T00:00:00Z'));
  expect(excerpt).toContain('"selectedTag":"2.0.0"');
});

test('releases published together select the code-unit-first tag', async () => {
  const at = '2026-10-01T00:00:00Z';
  const { excerpt } = await publishTime({
    ...twoReleases,
    published: { 'v2.0.0': at, '2.0.0': at },
  });
  expect(excerpt).toContain('"selectedTag":"2.0.0"');
});

test('only releases of the chosen version count', async () => {
  // v1.9.0 shares the commit. Its older release appears only after the version was chosen, and the
  // signals stage reads it afresh.
  let asked = 0;
  const { publishedAt, calls } = await publishTime({
    tags: ['v1.9.0', 'v2.0.0'],
    published: { 'v1.9.0': '2026-10-01T00:00:00Z', 'v2.0.0': '2026-11-01T00:00:00Z' },
    shared: false,
    answer: (path) =>
      path === '/releases/tags/v1.9.0' && ++asked === 1
        ? Response.json({}, { status: 404 })
        : undefined,
  });
  expect(calls.upstream).toContain('/releases/tags/v1.9.0');
  expect(publishedAt).toBe(Date.parse('2026-11-01T00:00:00Z'));
});

const refused =
  (failed: string, body: object, status = 200) =>
  (path: string) =>
    path === failed ? Response.json(body, { status }) : undefined;
test.each<[string, string, Served]>([
  [
    'the earliest tag leads to another commit',
    'conflict',
    {
      ...twoReleases,
      answer: refused('/git/ref/tags/2.0.0', {
        ref: 'refs/tags/2.0.0',
        object: { type: 'commit', sha: '3'.repeat(40) },
      }),
    },
  ],
  [
    'a release is dated after the review',
    'conflict',
    { ...twoReleases, published: { ...twoReleases.published, '2.0.0': '2099-01-01T00:00:00Z' } },
  ],
  [
    "only the other tag's release can't be read",
    'rate_limit',
    { ...twoReleases, answer: refused('/releases/tags/2.0.0', {}, 429) },
  ],
  ['no tag of the version has a release', 'missing', { tags: ['v2.0.0'] }],
  ['the version is unknown', 'unsupported', { ...twoReleases, mapped: false }],
])('the publish time is unchecked when %s', async (_, reason, served) => {
  const { evidence, publishedAt } = await publishTime(served);
  expect(evidence).toMatchObject({ status: 'unavailable', reasons: [reason] });
  expect(publishedAt).toBeNull();
});

test("another tag's unreadable release leaves the version and the notes standing", async () => {
  const { versions, notes, evidence } = await publishTime({
    ...twoReleases,
    answer: refused('/releases/tags/2.0.0', {}, 500),
  });
  expect(versions).toContainEqual(['head', '2.0.0']);
  expect(notes).toEqual(['available']);
  expect(evidence).toMatchObject({ status: 'unavailable', reasons: ['unknown'] });
});

test('one tag whose release cannot be read gives the publish time that reason', async () => {
  const { versions, evidence } = await publishTime({
    answer: refused('/releases/tags/v2.0.0', {}, 500),
  });
  expect(versions).toContainEqual(['head', '2.0.0']);
  expect(evidence).toMatchObject({ status: 'unavailable', reasons: ['unknown'] });
});

test('a proposed tag that moves while its release is read leaves the publish time unchecked', async () => {
  let reads = 0;
  const { evidence } = await publishTime({
    published: { 'v2.0.0': '2026-11-01T00:00:00Z' },
    shared: false,
    ref: 'v2',
    answer: (path, stage) => {
      if (path === '/git/ref/heads/v2') return Response.json({}, { status: 404 });
      if (path !== '/git/ref/tags/v2') return undefined;
      const moved = stage === 'signals' && ++reads > 1;
      return Response.json({
        ref: 'refs/tags/v2',
        object: { type: 'commit', sha: moved ? '3'.repeat(40) : proposedSha },
      });
    },
  });
  expect(reads).toBe(2);
  expect(evidence).toMatchObject({ status: 'unavailable', reasons: ['conflict'] });
});

test('the signals stage reuses what the upstream stage already read', async () => {
  const { calls, publishedAt } = await publishTime({
    published: { 'v2.0.0': '2026-11-01T00:00:00Z' },
  });
  expect(publishedAt).toBe(Date.parse('2026-11-01T00:00:00Z'));
  expect(calls.upstream.filter((path) => path === '/tags')).toHaveLength(1);
  expect(calls.signals).toEqual([]);
});
test.each(['owner', 'mutable', 'sha', 'subpath', 'addition'])(
  'immutable %s Actions occurrences produce only contracted inventory findings',
  async (mode) => {
    const f = await upstreamScenario();
    const c = structuredClone(
      f.input.changes.find((c) => c.ecosystem === 'actions')!,
    ) as PacketChange;
    if (c.ecosystem !== 'actions' || !c.from || !c.to) throw new Error('action');
    if (mode === 'owner') c.to.action = 'new-owner/new-repo';
    if (mode === 'mutable') {
      c.to.ref = 'v2';
      c.to.refKind = 'tag';
    }
    if (mode === 'subpath') c.to.action += '/component';
    if (mode === 'addition') {
      c.from = null;
      c.kind = 'addition';
    }
    const input = {
      ...f.input,
      evaluationTime: 0,
      limits: { ...f.advisoryLimits, maxAttempts: 100 },
    } as PolicySignalInput;
    const out: SignalEnrichment = {
      kind: 'enriched',
      binding: input.binding,
      changes: [c],
      sources: structuredClone(input.sources) as SignalEnrichment['sources'],
      findings: [],
      attempts: [],
    };
    attachActionInventoryFindings(input, out, c);
    expect(out.findings.map((f) => (f.kind === 'supplyChainChange' ? f.change : f.kind))).toEqual(
      mode === 'owner' ? ['action_identity'] : mode === 'mutable' ? ['mutable_action_ref'] : [],
    );
  },
);
