import { expect, test } from 'vite-plus/test';
import { collectActionResearch, matchingReleases } from './upstream-actions.js';
import { createUpstreamReader } from './upstream-read.js';
import { researchShares } from '../budget.js';
import { limit } from '../limits.js';
import { forEachRelease } from './upstream-releases.js';
import { createResearchCache } from './research-cache.js';
import type { PacketChange, ActionsSide } from '../schema.js';
import { collectAdvisoryActions } from '../../tests/parity/advisories.js';
import { enrichUpstream } from './upstream.js';
import { enrichAdvisories } from './advisories.js';
import { createAdvisoryReader } from './advisory-read.js';

const sha = 'a'.repeat(40);
const limits = {
  maxRequests: 100,
  maxPages: 20,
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
function fixture(
  action = 'fixture/action',
  ref = sha,
  moved = false,
  versions = ['v1.2.3'],
  body = 'Release notes.',
) {
  let observed = 0;
  const calls: string[] = [];
  const r = createUpstreamReader(limits, {
    now: () => 0,
    fetch: async (url) => {
      calls.push(url);
      const path = new URL(url).pathname.replace('/repos/fixture/action', '');
      if (!path) return Response.json({ private: false, full_name: 'fixture/action' });
      if (path === '/commits/' + sha) return Response.json({ sha });
      if (path === '/git/ref/heads/main')
        return Response.json({
          ref: 'refs/heads/main',
          object: { type: 'commit', sha: moved && ++observed > 1 ? 'b'.repeat(40) : sha },
        });
      if (path === '/releases')
        return Response.json(
          versions.map((tag_name, i) => ({
            id: i + 1,
            tag_name,
            draft: false,
            published_at: '2026-10-01T00:00:00Z',
            name: tag_name,
            body,
            html_url: 'https://github.com/fixture/action/releases/tag/' + tag_name,
          })),
        );
      const tag = path.split('/git/ref/tags/')[1];
      if (versions.includes(tag))
        return Response.json({ ref: 'refs/tags/' + tag, object: { type: 'commit', sha } });
      return Response.json({}, { status: 404 });
    },
  });
  if (r.kind !== 'ready') throw new Error('reader');
  const to = {
    workflow: '.github/workflows/ci.yml',
    jobId: 'test',
    stepIndex: 0,
    action,
    ref,
    refKind: ref === sha ? 'sha' : 'branch',
    sourceId: 'file',
  };
  const change = {
    id: 'action',
    ecosystem: 'actions',
    kind: 'addition',
    role: 'direct',
    from: null,
    to,
    evidence: { upstream: { status: 'unavailable', reasons: ['missing'], sourceIds: [] } },
  } as PacketChange;
  return { ...r, change, calls };
}
test('a full SHA gains a version only from an exact release-tag commit match', async () => {
  const f = fixture();
  const result = await collectActionResearch(f.change, f.reader);
  expect(result.mappings).toHaveLength(1);
  expect(result.mappings[0]).toMatchObject({
    side: 'head',
    action: 'fixture/action',
    ref: sha,
    version: '1.2.3',
  });
  expect(f.change.to && 'ref' in f.change.to && f.change.to.ref).toBe(sha);
  f.reader.close();
});
test('a mapped release without notes records the notes failure once, not as a failed mapping', async () => {
  const f = fixture('fixture/action', sha, false, ['v1.2.3'], '');
  const result = await collectActionResearch(f.change, f.reader);
  expect(result.mappings).toHaveLength(1);
  expect(result.research.attempts.filter((a) => a.stage === 'mapping')).toEqual([
    expect.objectContaining({ side: 'head', outcome: 'available' }),
  ]);
  expect(result.research.attempts).toContainEqual(
    expect.objectContaining({ side: 'head', stage: 'release', outcome: 'unavailable' }),
  );
  expect(result.research.status).toBe('unavailable');
  expect(result.research.reasons).toContain('missing');
  f.reader.close();
});
test.each(['fixture/action/subdir', 'fixture/action/.github/workflows/reuse.yml'])(
  'root releases cannot establish component mapping for %s',
  async (action) => {
    const f = fixture(action);
    expect((await collectActionResearch(f.change, f.reader)).mappings).toHaveLength(0);
    f.reader.close();
  },
);
test('several concrete versions at one commit remain ambiguous', async () => {
  const f = fixture('fixture/action', sha, false, ['v1.2.3', 'v1.2.4']);
  expect((await collectActionResearch(f.change, f.reader)).mappings).toHaveLength(0);
  f.reader.close();
});
test('a branch moving during mapping invalidates the proof', async () => {
  const f = fixture('fixture/action', 'main', true);
  expect((await collectActionResearch(f.change, f.reader)).mappings).toHaveLength(0);
  f.reader.close();
});

test('tag/branch collisions cannot establish a mapping', async () => {
  const f = fixture('fixture/action', 'main', false, ['main', 'v1.2.3']);
  expect((await collectActionResearch(f.change, f.reader)).mappings).toHaveLength(0);
  f.reader.close();
});
test.each(['Notes.', ''])(
  'actual X1 -> S2 mappings satisfy the existing S1 handoff (body %j)',
  async (body) => {
    const f = await collectAdvisoryActions(false);
    const selected = f.input.changes.find(
      (c) => c.to && 'action' in c.to && c.to.action === 'voidzero-dev/setup-vp',
    );
    if (!selected) throw new Error('inventory');
    const input = {
      ...f.input,
      changes: [selected],
      sources: f.input.sources.map((s) => ({
        ...s,
        memberIds: s.memberIds.filter((id) => id === selected.id),
      })),
    };
    const action = selected.to;
    if (!action || !('action' in action)) throw new Error('Actions');
    const repository = action.action;
    const opened = createUpstreamReader(limits, {
      now: () => 0,
      fetch: async (url) => {
        const path = new URL(url).pathname.replace('/repos/' + repository, '');
        if (!path) return Response.json({ private: false, full_name: repository });
        if (path.startsWith('/commits/')) return Response.json({ sha: path.split('/').at(-1) });
        if (path === '/releases')
          return Response.json(
            ['v1.0.0', 'v2.0.0'].map((tag_name, i) => ({
              id: i + 1,
              tag_name,
              draft: false,
              published_at: '2026-10-01T00:00:00Z',
              body,
              name: tag_name,
              html_url: 'https://github.com/' + repository + '/releases/tag/' + tag_name,
            })),
          );
        const tag = path.split('/git/ref/tags/')[1];
        if (tag === 'v1.0.0' || tag === 'v2.0.0')
          return Response.json({
            ref: 'refs/tags/' + tag,
            object: { type: 'commit', sha: (tag === 'v1.0.0' ? '1' : '2').repeat(40) },
          });
        return Response.json({}, { status: 404 });
      },
    });
    if (opened.kind !== 'ready') throw new Error('reader');
    const upstream = await enrichUpstream({ ...input, limits }, opened);
    if (upstream.kind !== 'enriched') throw new Error('upstream');
    expect(upstream.actionVersions).toHaveLength(2);
    if (!body)
      expect(upstream.attempts).toContainEqual(
        expect.objectContaining({ side: 'head', stage: 'release', reasons: ['missing'] }),
      );
    const baseRef = selected.from && 'ref' in selected.from ? selected.from.ref : '';
    const baseAttempt = upstream.attempts.find(
      (a) => a.stage === 'mapping' && a.target.endsWith('@' + baseRef),
    );
    expect(baseAttempt?.side).toBe('base');
    expect(baseAttempt?.sourceIds.length).toBeGreaterThan(0);
    const queries: string[] = [];
    const advisory = createAdvisoryReader(f.input.limits, {
      now: () => 0,
      fetch: async (url) => {
        queries.push(url);
        return Response.json([]);
      },
    });
    if (advisory.kind !== 'ready') throw new Error('reader');
    const result = await enrichAdvisories(
      {
        ...input,
        changes: upstream.changes,
        sources: upstream.sources,
        actionVersions: upstream.actionVersions,
      },
      { reader: advisory },
    );
    expect(result.kind, JSON.stringify(result)).toBe('enriched');
    // A discovery batch checks both mapped versions; each lookup cites its versioned query.
    expect(queries.length).toBeGreaterThan(0);
    // Both versions were cleared from the batch, so neither versioned query was sent.
    for (const version of ['@1.0.0', '@2.0.0'])
      expect(queries.some((q) => new URL(q).searchParams.get('affects')?.includes(version))).toBe(
        false,
      );
    const cited =
      result.kind === 'enriched' ? result.lookups.flatMap((l) => l.lookup?.url || []) : [];
    expect(cited.some((q) => new URL(q).searchParams.get('affects')?.endsWith('@2.0.0'))).toBe(
      true,
    );
    expect(cited.some((q) => new URL(q).searchParams.get('affects')?.endsWith('@1.0.0'))).toBe(
      true,
    );
    if (result.kind === 'enriched')
      expect(result.changes[0].evidence.vulnerability.status).toBe('available');
    advisory.close();
    opened.reader.close();
  },
);
test('a selected release tag moving during another side invalidates the earlier mapping', async () => {
  const base = 'c'.repeat(40),
    head = 'd'.repeat(40);
  let moved = false;
  const opened = createUpstreamReader(limits, {
    now: () => 0,
    fetch: async (url) => {
      const path = new URL(url).pathname.replace('/repos/fixture/action', '');
      if (!path) return Response.json({ private: false, full_name: 'fixture/action' });
      if (path.startsWith('/commits/')) {
        const commit = path.split('/').at(-1);
        if (commit === head) moved = true;
        return Response.json({ sha: commit });
      }
      if (path === '/releases')
        return Response.json(
          ['v1.0.0', 'v2.0.0'].map((tag_name, i) => ({
            id: i + 1,
            tag_name,
            draft: false,
            published_at: '2026-10-01T00:00:00Z',
            body: 'Notes',
            html_url: 'https://github.com/fixture/action/releases/tag/' + tag_name,
          })),
        );
      const tag = path.split('/git/ref/tags/')[1];
      if (tag)
        return Response.json({
          ref: 'refs/tags/' + tag,
          object: {
            type: 'commit',
            sha: tag === 'v1.0.0' ? (moved ? 'e'.repeat(40) : base) : head,
          },
        });
      return Response.json({}, { status: 404 });
    },
  });
  if (opened.kind !== 'ready') throw new Error('reader');
  const side = (ref: string): ActionsSide => ({
    workflow: '.github/workflows/ci.yml',
    jobId: 'job',
    stepIndex: 0,
    sourceId: 'file',
    action: 'fixture/action',
    ref,
    refKind: 'sha',
  });
  const change: PacketChange = {
    id: 'action',
    ecosystem: 'actions',
    kind: 'update',
    role: 'direct',
    from: side(base),
    to: side(head),
    evidence: {},
  };
  const result = await collectActionResearch(change, opened.reader);
  expect(result.mappings.some((m) => m.side === 'base')).toBe(false);
  expect(result.mappings.some((m) => m.side === 'head')).toBe(true);
  opened.reader.close();
});
test('both sides of one update share release-enumeration tag reads', async () => {
  const base = 'c'.repeat(40),
    head = 'd'.repeat(40),
    tags = ['v1.0.0', 'v1.1.0', 'v1.2.0', 'v2.0.0'];
  const calls: string[] = [];
  const opened = createUpstreamReader(limits, {
    now: () => 0,
    fetch: async (url) => {
      calls.push(url);
      const path = new URL(url).pathname.replace('/repos/fixture/action', '');
      if (!path) return Response.json({ private: false, full_name: 'fixture/action' });
      if (path.startsWith('/commits/')) return Response.json({ sha: path.split('/').at(-1) });
      if (path === '/releases')
        return Response.json(
          tags.map((tag_name, i) => ({
            id: i + 1,
            tag_name,
            draft: false,
            published_at: '2026-10-01T00:00:00Z',
            body: 'Notes',
            html_url: 'https://github.com/fixture/action/releases/tag/' + tag_name,
          })),
        );
      const tag = path.split('/git/ref/tags/')[1];
      if (tag)
        return Response.json({
          ref: 'refs/tags/' + tag,
          object: {
            type: 'commit',
            sha: tag === 'v1.0.0' ? base : tag === 'v2.0.0' ? head : 'e'.repeat(40),
          },
        });
      return Response.json({}, { status: 404 });
    },
  });
  if (opened.kind !== 'ready') throw new Error('reader');
  const side = (ref: string): ActionsSide => ({
    workflow: '.github/workflows/ci.yml',
    jobId: 'job',
    stepIndex: 0,
    sourceId: 'file',
    action: 'fixture/action',
    ref,
    refKind: 'sha',
  });
  const result = await collectActionResearch(
    {
      id: 'action',
      ecosystem: 'actions',
      kind: 'update',
      role: 'direct',
      from: side(base),
      to: side(head),
      evidence: {},
    },
    opened.reader,
  );
  expect(result.mappings.map((m) => [m.side, m.version])).toEqual([
    ['base', '1.0.0'],
    ['head', '2.0.0'],
  ]);
  const reads = (tag: string) => calls.filter((c) => c.endsWith('/git/ref/tags/' + tag)).length;
  // Unselected tags are enumerated once for both sides; selected tags still get fresh rechecks.
  expect(reads('v1.1.0')).toBe(1);
  expect(reads('v1.2.0')).toBe(1);
  opened.reader.close();
});
test('base branch movement during comparison invalidates its applicable ref range', async () => {
  const base = 'a'.repeat(40),
    head = 'b'.repeat(40);
  let moved = false;
  const opened = createUpstreamReader(limits, {
    now: () => 0,
    fetch: async (url) => {
      const path = new URL(url).pathname.replace('/repos/fixture/action', '');
      if (!path) return Response.json({ private: false, full_name: 'fixture/action' });
      if (path === '/git/ref/heads/main')
        return Response.json({
          ref: 'refs/heads/main',
          object: { type: 'commit', sha: moved ? 'c'.repeat(40) : base },
        });
      if (path === '/commits/' + head) return Response.json({ sha: head });
      if (path === '/releases') return Response.json([]);
      if (path.startsWith('/compare/')) {
        moved = true;
        return Response.json({
          base_commit: { sha: base },
          merge_base_commit: { sha: base },
          status: 'ahead',
          ahead_by: 1,
          behind_by: 0,
          total_commits: 1,
          commits: [{ sha: head, commit: { message: 'Change' } }],
          files: [{ filename: 'index.js', patch: '@@\n+change' }],
        });
      }
      return Response.json({}, { status: 404 });
    },
  });
  if (opened.kind !== 'ready') throw new Error('reader');
  const side = (ref: string, refKind: ActionsSide['refKind']): ActionsSide => ({
    action: 'fixture/action',
    ref,
    refKind,
    workflow: '.github/workflows/ci.yml',
    jobId: 'job',
    stepIndex: 0,
    sourceId: 'file',
  });
  const result = await collectActionResearch(
    {
      id: 'action',
      ecosystem: 'actions',
      kind: 'update',
      role: 'direct',
      from: side('main', 'branch'),
      to: side(head, 'sha'),
      evidence: {},
    },
    opened.reader,
  );
  expect(result.research.status).toBe('partial');
  expect(result.research.sources[0].range).toBeNull();
  opened.reader.close();
});

test('moving a selected version tag preserves an independent exact-SHA comparison', async () => {
  const base = 'a'.repeat(40),
    head = 'b'.repeat(40);
  let moved = false;
  const opened = createUpstreamReader(limits, {
    now: () => 0,
    fetch: async (url) => {
      const path = new URL(url).pathname.replace('/repos/fixture/action', '');
      if (!path) return Response.json({ private: false, full_name: 'fixture/action' });
      if (path.startsWith('/commits/')) return Response.json({ sha: path.split('/').at(-1) });
      if (path === '/releases')
        return Response.json(
          ['v1.0.0', 'v2.0.0'].map((tag_name, i) => ({
            id: i + 1,
            tag_name,
            draft: false,
            published_at: '2026-10-01T00:00:00Z',
            body: '',
            html_url: 'https://github.com/fixture/action/releases/tag/' + tag_name,
          })),
        );
      const tag = path.split('/git/ref/tags/')[1];
      if (tag)
        return Response.json({
          ref: 'refs/tags/' + tag,
          object: {
            type: 'commit',
            sha: tag === 'v1.0.0' ? base : moved ? 'c'.repeat(40) : head,
          },
        });
      if (path.startsWith('/compare/')) {
        moved = true;
        return Response.json({
          base_commit: { sha: base },
          merge_base_commit: { sha: base },
          status: 'ahead',
          ahead_by: 1,
          behind_by: 0,
          total_commits: 1,
          commits: [{ sha: head, commit: { message: 'Change' } }],
          files: [{ filename: 'index.js', patch: '@@\n+change' }],
        });
      }
      return Response.json({}, { status: 404 });
    },
  });
  if (opened.kind !== 'ready') throw new Error('reader');
  const side = (ref: string): ActionsSide => ({
    action: 'fixture/action',
    ref,
    refKind: 'sha',
    workflow: '.github/workflows/ci.yml',
    jobId: 'job',
    stepIndex: 0,
    sourceId: 'file',
  });
  const result = await collectActionResearch(
    {
      id: 'action',
      ecosystem: 'actions',
      kind: 'update',
      role: 'direct',
      from: side(base),
      to: side(head),
      evidence: {},
    },
    opened.reader,
  );
  expect(result.mappings.map((m) => m.side)).toEqual(['base']);
  expect(result.research.status).toBe('available');
  expect(result.research.sources).toHaveLength(1);
  expect(result.research.sources[0]).toMatchObject({
    kind: 'compare',
    range: { from: base, to: head },
  });
  expect(result.research.attempts).toContainEqual(
    expect.objectContaining({
      side: 'head',
      outcome: 'unavailable',
      reasons: ['conflict'],
    }),
  );
  opened.reader.close();
});

// A pinned Action whose tags the request share can't cover can't be mapped to a version, but its
// comparison is still exact evidence, so the refused list must not use up the shared requests.
const releaseCap = limit('research.maxTagCandidates');
const pinnedBase = 'b'.repeat(40);
type PinnedOptions = {
  releases: number;
  /** Bytes in each release's notes. */
  body?: number;
  /** The commit of each release tag that isn't unrelated to the update. */
  tagged?: Record<string, string>;
  /** Refs the update moves between, in place of two commits. */
  refs?: { kind: 'tag' | 'branch'; shas: Record<string, string> };
  annotated?: boolean;
  /** How many direct Actions updates the review has, which sets the request share. */
  direct?: number;
};
const upstreamShare = (direct: number) =>
  researchShares({
    direct,
    transitive: 0,
    added: 0,
    removed: 0,
    eligible: { malware: 0, publishTimes: 0, registry: 0, metadata: 0, upstream: direct },
  }).upstream.maxRequests;
/** One update of an Action, read as a review does: with its request share and the run's cache. */
function pinnedReview(options: PinnedOptions) {
  const { releases, body = 10, tagged = {}, refs, annotated = false, direct = 1 } = options;
  const calls: string[] = [];
  const cache = createResearchCache({ maxEntryBytes: 1 << 20, maxTotalBytes: 1 << 26 });
  const commitOf = (tag: string) => tagged[tag] ?? 'd'.repeat(40);
  const reader = (maxRequests: number) => {
    const opened = createUpstreamReader(
      {
        ...limits,
        maxTagCandidates: releaseCap,
        maxResponseBytes: 1 << 20,
        maxTotalBytes: 10_000_000,
        maxRetainedBytes: 10_000_000,
        maxWork: 10_000_000,
        maxRequests,
      },
      {
        now: () => 0,
        cache,
        fetch: async (url) => {
          calls.push(url);
          const u = new URL(url),
            repository = u.pathname.split('/').slice(2, 4).join('/'),
            id = repository === 'fixture/action' ? 101 : 202,
            path = u.pathname.replace('/repos/' + repository, '');
          if (!path) return Response.json({ id, private: false, full_name: repository });
          if (path.startsWith('/commits/')) return Response.json({ sha: path.split('/')[2] });
          if (path === `/compare/${pinnedBase}...${sha}`)
            return Response.json({
              base_commit: { sha: pinnedBase },
              merge_base_commit: { sha: pinnedBase },
              status: 'ahead',
              ahead_by: 1,
              behind_by: 0,
              total_commits: 1,
              commits: [{ sha, commit: { message: 'Change' } }],
              files: [{ filename: 'index.js', patch: '+change' }],
            });
          if (path.startsWith('/git/tags/')) {
            const object = path.split('/')[3];
            const tag = `v1.0.${Number(object.slice(0, 8))}`;
            return Response.json({ sha: object, object: { type: 'commit', sha: commitOf(tag) } });
          }
          const [, namespace, name] = /^\/git\/ref\/(heads|tags)\/(.+)$/u.exec(path) ?? [];
          if (refs?.shas[name] && namespace === (refs.kind === 'tag' ? 'tags' : 'heads'))
            return Response.json({
              ref: `refs/${namespace}/${name}`,
              object: { type: 'commit', sha: refs.shas[name] },
            });
          if (namespace === 'tags' && name.startsWith('v1.0.'))
            return Response.json({
              ref: 'refs/tags/' + name,
              object: annotated
                ? { type: 'tag', sha: name.split('.')[2].padStart(8, '0') + 'e'.repeat(32) }
                : { type: 'commit', sha: commitOf(name) },
            });
          if (path !== '/releases') return Response.json({}, { status: 404 });
          const perPage = Number(u.searchParams.get('per_page')),
            page = Number(u.searchParams.get('page')),
            start = (page - 1) * perPage;
          const items = Array.from(
            { length: Math.min(perPage, Math.max(0, releases - start)) },
            (_, i) => ({
              id: start + i + 1,
              tag_name: `v1.0.${start + i}`,
              draft: false,
              published_at: '2026-10-01T00:00:00Z',
              name: `v1.0.${start + i}`,
              body: 'x'.repeat(body),
              html_url: `https://github.com/${repository}/releases/tag/v1.0.${start + i}`,
            }),
          );
          const next = `https://api.github.com/repositories/${id}/releases?per_page=${perPage}&page=${page + 1}`;
          return Response.json(
            items,
            start + perPage >= releases ? {} : { headers: { link: `<${next}>; rel="next"` } },
          );
        },
      },
    );
    if (opened.kind !== 'ready') throw new Error('reader');
    return opened.reader;
  };
  const { change } = fixture();
  const to = change.to as ActionsSide;
  const [from, head] = refs
    ? Object.keys(refs.shas).map((ref) => ({ ...to, ref, refKind: refs.kind }))
    : [{ ...to, ref: pinnedBase }, to];
  return {
    change: { ...change, kind: 'update', from, to: head } as PacketChange,
    reader,
    upstream: reader(upstreamShare(direct)),
    calls,
    releaseTagReads: () => calls.filter((url) => url.includes('/git/ref/tags/v1.0.')),
  };
}
async function pinnedUpdate(options: PinnedOptions) {
  const review = pinnedReview(options);
  const result = await collectActionResearch(review.change, review.upstream);
  review.upstream.close();
  return { ...result, tagReads: review.releaseTagReads() };
}
const bothTagged = { 'v1.0.0': pinnedBase, 'v1.0.1': sha };
test.each([
  { releases: 11, body: 10 },
  { releases: 60, body: 10 },
  { releases: 60, body: 20_000 },
  { releases: releaseCap, body: 10 },
  { releases: releaseCap + 1, body: 10 },
])(
  'an Action with $releases releases of $body bytes still gets its comparison',
  async ({ releases, body }) => {
    const { research, tagReads } = await pinnedUpdate({ releases, body });
    expect(research).toMatchObject({ status: 'available', reasons: [] });
    expect(research.attempts.filter((a) => a.stage === 'mapping').map((a) => a.reasons)).toEqual([
      ['budget'],
      ['budget'],
    ]);
    expect(tagReads).toEqual([]);
  },
);

// Rereading a tag costs nothing in a review, so only the first read of each counts. These are the
// longest lists that fit: refusing one would lose a version mapping.
const longestLists: (PinnedOptions & { from: string })[] = [
  { from: 'commits', releases: 10 },
  { from: 'tags', releases: 8, refs: { kind: 'tag', shas: { v4: pinnedBase, v5: sha } } },
  { from: 'branches', releases: 8, refs: { kind: 'branch', shas: { one: pinnedBase, two: sha } } },
];
test.each(longestLists)('an update between $from maps both sides', async ({ releases, refs }) => {
  const result = await pinnedUpdate({ releases, refs, tagged: bothTagged });
  expect(result.mappings.map((m) => m.side)).toEqual(['base', 'head']);
  expect(result.research).toMatchObject({ status: 'available', sources: [{ kind: 'release' }] });
  const longer = await pinnedUpdate({ releases: releases + 1, refs, tagged: bothTagged });
  expect(longer.mappings).toEqual([]);
  expect(longer.research).toMatchObject({ status: 'available', sources: [{ kind: 'compare' }] });
  expect(longer.tagReads).toEqual([]);
});

// An annotated tag takes a second read, which isn't known until the first one answers.
test('annotated tags that use up the share still leave the comparison', async () => {
  const { research, mappings, tagReads } = await pinnedUpdate({
    releases: 30,
    annotated: true,
    direct: 6,
    tagged: bothTagged,
  });
  expect(tagReads.length).toBeGreaterThan(0);
  expect(mappings).toEqual([]);
  expect(research).toMatchObject({ status: 'available', sources: [{ kind: 'compare' }] });
});

test('tags already read in this run cost a later change and a later stage nothing', async () => {
  const review = pinnedReview({ releases: 30, direct: 5, tagged: bothTagged });
  await collectActionResearch(review.change, review.upstream);
  const live = review.calls.length;
  const second = await collectActionResearch(review.change, review.upstream);
  expect(second.mappings.map((m) => m.side)).toEqual(['base', 'head']);
  // Publish times are read by a reader with a share of its own, smaller than this list.
  const signals = review.reader(16);
  const matches = await matchingReleases('fixture/action', sha, new Map(), signals);
  expect(matches.map((m) => m.tag)).toEqual(['v1.0.1']);
  expect(review.calls).toHaveLength(live);
  review.upstream.close();
  signals.close();
});

// The first change reads every tag, and the second's two commits are the last requests of the share.
test('a cached list is still read when no request is left', async () => {
  const review = pinnedReview({
    releases: 15,
    direct: 2,
    tagged: bothTagged,
    refs: { kind: 'tag', shas: { v4: pinnedBase, v5: sha } },
  });
  const addition = { ...review.change, kind: 'addition', from: null } as PacketChange;
  await collectActionResearch(addition, review.upstream);
  const update = pinnedReview({ releases: 0 }).change;
  const result = await collectActionResearch(update, review.upstream);
  expect(review.calls).toHaveLength(upstreamShare(2));
  expect(result.mappings.map((m) => m.side)).toEqual(['base', 'head']);
  expect(result.research).toMatchObject({ status: 'available', sources: [{ kind: 'release' }] });
  review.upstream.close();
});

test('an addition has no comparison, so its tags may use the whole share', async () => {
  const review = pinnedReview({ releases: 12, tagged: bothTagged });
  const addition = { ...review.change, kind: 'addition', from: null } as PacketChange;
  const result = await collectActionResearch(addition, review.upstream);
  expect(review.calls).toHaveLength(upstreamShare(1));
  expect(result.mappings.map((m) => m.side)).toEqual(['head']);
  review.upstream.close();
});

test('an update to another repository is never compared across the two', async () => {
  const review = pinnedReview({ releases: 2 });
  const from = { ...(review.change.from as ActionsSide), action: 'fixture/other' };
  const moved = { ...review.change, from } as PacketChange;
  const { research } = await collectActionResearch(moved, review.upstream);
  expect(research.status).toBe('unavailable');
  expect(research.attempts.map((a) => a.reasons)).toEqual([['missing'], ['missing']]);
  expect(review.calls.filter((url) => url.includes('/compare/'))).toEqual([]);
  review.upstream.close();
});

test('each side reports why its own ref could not be read', async () => {
  const { change, reader } = fixture();
  const to = change.to as ActionsSide;
  const update = {
    ...change,
    kind: 'update',
    from: { ...to, ref: pinnedBase },
    to: { ...to, ref: 'abc' },
  } as PacketChange;
  const { research } = await collectActionResearch(update, reader);
  expect(research.attempts.map((a) => [a.side, a.reasons])).toEqual([
    ['base', ['missing']],
    ['head', ['unsupported']],
  ]);
  reader.close();
});

test('a release list refused for the held request is not retried in smaller pages', async () => {
  const { change, reader, calls } = fixture();
  reader.hold?.(limits.maxRequests);
  let reads = 0;
  const counted = {
    ...reader,
    read: (target: unknown) => {
      reads++;
      return reader.read(target);
    },
  };
  await expect(forEachRelease(counted, 'fixture/action', async () => {})).rejects.toMatchObject({
    reason: 'budget',
  });
  expect(reads).toBe(1);
  expect(calls).toEqual([]);
  reader.hold?.(0);
  expect((await collectActionResearch(change, reader)).mappings).toHaveLength(1);
  reader.close();
});

test('a release list that names one tag twice is a conflict', async () => {
  const { change, reader, calls } = fixture('fixture/action', sha, false, ['v1.2.3', 'v1.2.3']);
  const result = await collectActionResearch(change, reader);
  expect(result.mappings).toEqual([]);
  expect(result.research.reasons).toContain('conflict');
  expect(calls.filter((url) => url.includes('/git/ref/tags/'))).toEqual([]);
  reader.close();
});

test('exactly as many releases as the candidate cap are read when the share covers them', async () => {
  const listed = Array.from({ length: limits.maxTagCandidates }, (_, i) => `v1.2.${i}`);
  const { change, reader } = fixture('fixture/action', sha, false, listed);
  const result = await collectActionResearch(change, reader);
  expect(result.research.attempts.map((a) => a.reasons)).not.toContainEqual(['budget']);
  reader.close();
});
