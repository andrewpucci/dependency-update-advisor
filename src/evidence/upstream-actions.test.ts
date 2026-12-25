import { expect, test } from 'vite-plus/test';
import { collectActionResearch } from './upstream-actions.js';
import { createUpstreamReader } from './upstream-read.js';
import { researchShares } from '../budget.js';
import { limit } from '../limits.js';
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
function branchSides(side: ActionsSide, branches: Record<string, string>) {
  const [from, to] = Object.keys(branches).map((ref) => ({ ...side, ref, refKind: 'branch' }));
  return { from, to };
}
/** An update between two pinned commits, at the request share of a review with only this change. */
async function pinnedUpdate(
  releases: number,
  body = 10,
  tagged: Record<string, string> = {},
  branches: Record<string, string> = {},
) {
  const calls: string[] = [];
  const opened = createUpstreamReader(
    {
      ...limits,
      maxTagCandidates: releaseCap,
      maxResponseBytes: 1 << 20,
      maxTotalBytes: 10_000_000,
      maxRetainedBytes: 10_000_000,
      maxWork: 10_000_000,
      maxRequests: researchShares({
        direct: 1,
        transitive: 0,
        added: 0,
        removed: 0,
        eligible: { malware: 0, publishTimes: 0, registry: 0, metadata: 0, upstream: 1 },
      }).upstream.maxRequests,
    },
    {
      now: () => 0,
      fetch: async (url) => {
        calls.push(url);
        const u = new URL(url),
          path = u.pathname.replace('/repos/fixture/action', '');
        if (!path) return Response.json({ id: 101, private: false, full_name: 'fixture/action' });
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
        const branch = path.split('/git/ref/heads/')[1];
        if (branches[branch])
          return Response.json({
            ref: 'refs/heads/' + branch,
            object: { type: 'commit', sha: branches[branch] },
          });
        const tag = path.split('/git/ref/tags/')[1];
        if (tag && !branches[tag])
          return Response.json({
            ref: 'refs/tags/' + tag,
            object: { type: 'commit', sha: tagged[tag] ?? 'd'.repeat(40) },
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
            html_url: `https://github.com/fixture/action/releases/tag/v1.0.${start + i}`,
          }),
        );
        const next = `https://api.github.com/repositories/101/releases?per_page=${perPage}&page=${page + 1}`;
        return Response.json(
          items,
          start + perPage >= releases ? {} : { headers: { link: `<${next}>; rel="next"` } },
        );
      },
    },
  );
  if (opened.kind !== 'ready') throw new Error('reader');
  const { change } = fixture();
  const update = {
    ...change,
    kind: 'update',
    from: { ...(change.to as ActionsSide), ref: pinnedBase },
    ...(Object.keys(branches).length && branchSides(change.to as ActionsSide, branches)),
  } as PacketChange;
  const result = await collectActionResearch(update, opened.reader);
  const left = opened.reader.requestsLeft?.();
  opened.reader.close();
  return { ...result, left, tagReads: calls.filter((url) => url.includes('/git/ref/tags/')) };
}
test.each([
  { releases: 9, body: 10 },
  { releases: 60, body: 10 },
  { releases: 60, body: 20_000 },
  { releases: releaseCap, body: 10 },
  { releases: releaseCap + 1, body: 10 },
])(
  'an Action with $releases releases of $body bytes still gets its comparison',
  async ({ releases, body }) => {
    const { research, tagReads } = await pinnedUpdate(releases, body);
    expect(research).toMatchObject({ status: 'available', reasons: [] });
    expect(research.attempts.filter((a) => a.stage === 'mapping').map((a) => a.reasons)).toEqual([
      ['budget'],
      ['budget'],
    ]);
    expect(tagReads).toEqual([]);
  },
);

// A branch is read again after its tags and at the end, so its update leaves room for fewer tags.
test('an update between branches keeps the requests its rechecks and comparison need', async () => {
  const { research, tagReads } = await pinnedUpdate(4, 10, {}, { one: pinnedBase, two: sha });
  expect(research).toMatchObject({ status: 'available', sources: [{ kind: 'compare' }] });
  expect(tagReads.filter((url) => url.includes('/v1.0.'))).toEqual([]);
});

// The largest lists the share can cover: refusing one of these would lose a version mapping.
test.each([
  { releases: 7, sides: ['base', 'head'], left: 0 },
  { releases: 8, sides: ['head'], left: 1 },
])('an Action with $releases releases maps $sides', async ({ releases, sides, left }) => {
  const result = await pinnedUpdate(releases, 10, { 'v1.0.0': pinnedBase, 'v1.0.1': sha });
  expect(result.mappings.map((m) => m.side)).toEqual(sides);
  expect(result.research).toMatchObject({ status: 'available', sources: [{ kind: 'release' }] });
  expect(result.left).toBe(left);
});

test('exactly as many releases as the candidate cap are read when the share covers them', async () => {
  const listed = Array.from({ length: limits.maxTagCandidates }, (_, i) => `v1.2.${i}`);
  const { change, reader } = fixture('fixture/action', sha, false, listed);
  const result = await collectActionResearch(change, reader);
  expect(result.research.attempts.map((a) => a.reasons)).not.toContainEqual(['budget']);
  reader.close();
});
