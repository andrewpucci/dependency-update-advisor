import { expect, test } from 'vite-plus/test';
import {
  collectActionResearch as requiredResearch,
  type ActionsChange,
} from './upstream-actions.js';
import type { UpstreamReader } from './upstream-read.js';
import { createUpstreamReader } from './upstream-read.js';
import { researchShares } from '../budget.js';
import { limit } from '../limits.js';
import { forEachRelease } from './upstream-releases.js';
import { createResearchCache } from './research-cache.js';
import type { PacketChange, ActionsSide } from '../schema.js';
import { collectAdvisoryActions } from '../../tests/parity/advisories.js';
import { enrichUpstream, identityGaps } from './upstream.js';
import { enrichAdvisories } from './advisories.js';
import { createAdvisoryReader } from './advisory-read.js';

/** Everything one Action's lookups find, its old version included. */
async function collectActionResearch(change: PacketChange, reader: UpstreamReader) {
  const { old, ...required } = await requiredResearch(change as ActionsChange, reader);
  return old ? old.run() : required;
}
const sha = 'a'.repeat(40);
/** A release as GitHub's API returns it. */
const releaseBody = (repository: string, tag: string, body = 'Release notes.') => ({
  id: 1,
  tag_name: tag,
  draft: false,
  published_at: '2026-10-01T00:00:00Z',
  name: tag,
  body,
  html_url: `https://github.com/${repository}/releases/tag/${tag}`,
});
/** A tag list page as GitHub's API returns it. */
const tagEntries = (tags: Record<string, string>) =>
  Object.entries(tags).map(([name, commit]) => ({ name, commit: { sha: commit } }));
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
      if (path === '/tags')
        return Response.json(versions.flatMap((name) => tagEntries({ [name]: sha })));
      const released = path.split('/releases/tags/')[1];
      if (versions.includes(released))
        return Response.json(releaseBody('fixture/action', released, body));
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
test.each(['Notes.', '', null])(
  'actual X1 -> S2 mappings satisfy the existing S1 handoff (release body %j, null for no release)',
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
        if (path === '/tags')
          return Response.json(tagEntries({ 'v1.0.0': '1'.repeat(40), 'v2.0.0': '2'.repeat(40) }));
        if (path === '/releases/tags/v2.0.0' && body !== null)
          return Response.json(releaseBody(repository, 'v2.0.0', body));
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
test('a selected release tag moving during the notes read invalidates its mapping', async () => {
  const base = 'c'.repeat(40),
    head = 'd'.repeat(40);
  let moved = false;
  const opened = createUpstreamReader(limits, {
    now: () => 0,
    fetch: async (url) => {
      const path = new URL(url).pathname.replace('/repos/fixture/action', '');
      if (!path) return Response.json({ private: false, full_name: 'fixture/action' });
      if (path.startsWith('/commits/')) {
        return Response.json({ sha: path.split('/').at(-1) });
      }
      if (path === '/tags') return Response.json(tagEntries({ 'v1.0.0': base, 'v2.0.0': head }));
      // The tag is proved before its release is read, so it moves between that and the recheck.
      if (path === '/releases/tags/v2.0.0') {
        moved = true;
        return Response.json(releaseBody('fixture/action', 'v2.0.0'));
      }
      const tag = path.split('/git/ref/tags/')[1];
      if (tag)
        return Response.json({
          ref: 'refs/tags/' + tag,
          object: {
            type: 'commit',
            sha: tag === 'v1.0.0' ? base : moved ? 'e'.repeat(40) : head,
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
  expect(result.mappings.some((m) => m.side === 'base')).toBe(true);
  expect(result.mappings.some((m) => m.side === 'head')).toBe(false);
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
      if (path === '/tags') return Response.json([]);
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
      if (path === '/tags') return Response.json(tagEntries({ 'v1.0.0': base, 'v2.0.0': head }));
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

const pinnedBase = 'b'.repeat(40);
const other = 'd'.repeat(40);
type ReviewOptions = {
  /** Every tag and the commit its exact ref leads to. */
  tags?: Record<string, string>;
  /** Commits the tag list gives in place of the ones the exact refs lead to. */
  listed?: Record<string, string>;
  /** The tags with a published release; all of them unless given. */
  released?: string[];
  /** Refs the update moves between, in place of two commits. */
  refs?: { kind: 'tag' | 'branch'; shas: Record<string, string> };
  annotated?: boolean;
  /** How many direct Actions updates the review has, which sets the request share. */
  direct?: number;
  maxRequests?: number;
  requestTimeoutMs?: number;
  /** Whether the run's cache answers repeated reads, as in a review; true unless given. */
  cached?: boolean;
  /** Answers a path of the repository in place of GitHub. */
  answer?: (path: string) => Response | Promise<Response> | undefined;
};
const upstreamShare = (direct: number) =>
  researchShares({
    direct,
    transitive: 0,
    added: 0,
    removed: 0,
    eligible: { malware: 0, publishTimes: 0, registry: 0, metadata: 0, upstream: direct },
  }).upstream.maxRequests;
const bothTags = { 'v1.0.0': pinnedBase, 'v2.0.0': sha };
/** One page of a list, with the links GitHub gives it. */
function listPage<T>(url: URL, id: number, items: readonly T[]) {
  const perPage = Number(url.searchParams.get('per_page')),
    page = Number(url.searchParams.get('page')),
    last = Math.ceil(items.length / perPage);
  const link = (n: number, rel: string) =>
    `<https://api.github.com/repositories/${id}/${url.pathname.split('/').at(-1)}?per_page=${perPage}&page=${n}>; rel="${rel}"`;
  return Response.json(items.slice((page - 1) * perPage, page * perPage), {
    headers: page < last ? { link: `${link(page + 1, 'next')}, ${link(last, 'last')}` } : {},
  });
}
/**
 * One update of an Action, read with the run's cache, as a review does, and held to its request share
 * throughout. A review holds only optional lookups to it; the tests keep it to show what fits.
 */
function actionReview(options: ReviewOptions = {}) {
  const { listed = {}, refs, annotated = false, direct = 1, answer } = options;
  const tags: Record<string, string> = options.tags ?? bothTags;
  const released = options.released ?? Object.keys(tags);
  const calls: string[] = [];
  const cache = createResearchCache({ maxEntryBytes: 1 << 20, maxTotalBytes: 1 << 26 });
  // An annotated tag's object is addressed by its position in the list.
  const names = Object.keys(tags);
  const object = (name: string) => names.indexOf(name).toString(16).padStart(40, '0');
  function respond(url: URL): Response | Promise<Response> {
    const repository = url.pathname.split('/').slice(2, 4).join('/'),
      id = repository === 'fixture/action' ? 101 : 202,
      path = url.pathname.replace('/repos/' + repository, '');
    const given = answer?.(path);
    if (given) return given;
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
      const tag = names[Number.parseInt(path.split('/')[3], 16)];
      return Response.json({ sha: object(tag), object: { type: 'commit', sha: tags[tag] } });
    }
    const [, namespace, name] = /^\/git\/ref\/(heads|tags)\/(.+)$/u.exec(path) ?? [];
    const listedTag = namespace === 'tags' && tags[name];
    if (
      refs?.shas[name] &&
      namespace === (refs.kind === 'tag' ? 'tags' : 'heads') &&
      !(annotated && listedTag)
    )
      return Response.json({
        ref: `refs/${namespace}/${name}`,
        object: { type: 'commit', sha: refs.shas[name] },
      });
    if (listedTag)
      return Response.json({
        ref: 'refs/tags/' + name,
        object: annotated
          ? { type: 'tag', sha: object(name) }
          : { type: 'commit', sha: tags[name] },
      });
    if (path === '/tags') return listPage(url, id, tagEntries({ ...tags, ...listed }));
    const notes = released.map((tag) => releaseBody(repository, tag));
    if (path === '/releases') return listPage(url, id, notes);
    const release = notes.find((n) => path === '/releases/tags/' + n.tag_name);
    return release ? Response.json(release) : Response.json({}, { status: 404 });
  }
  const maxRequests = options.maxRequests ?? upstreamShare(direct);
  const opened = createUpstreamReader(
    {
      ...limits,
      maxPages: maxRequests,
      maxTagCandidates: limit('research.maxTagCandidates'),
      maxResponseBytes: 1 << 20,
      maxTotalBytes: 10_000_000,
      maxRetainedBytes: 10_000_000,
      maxWork: 10_000_000,
      maxRequests,
      requestTimeoutMs: options.requestTimeoutMs ?? limits.requestTimeoutMs,
    },
    {
      now: () => 0,
      ...(options.cached === false ? {} : { cache }),
      fetch: async (url) => {
        calls.push(url.replace(/^.*\/repos\/[^/]+\/[^/]+/u, ''));
        return respond(new URL(url));
      },
    },
  );
  if (opened.kind !== 'ready') throw new Error('reader');
  const { change } = fixture();
  const to = change.to as ActionsSide;
  const [from, head] = refs
    ? Object.keys(refs.shas).map((ref) => ({ ...to, ref, refKind: refs.kind }))
    : [{ ...to, ref: pinnedBase }, to];
  return {
    change: { ...change, kind: 'update', from, to: head } as PacketChange,
    upstream: opened.reader,
    calls,
  };
}
async function reviewed(options: ReviewOptions = {}, kind: PacketChange['kind'] = 'update') {
  const review = actionReview(options);
  const { from, to } = review.change;
  const sides = { from: kind === 'addition' ? null : from, to: kind === 'removal' ? null : to };
  const change = { ...review.change, kind, ...sides } as PacketChange;
  const result = await collectActionResearch(change, review.upstream);
  review.upstream.close();
  return {
    ...result,
    change,
    calls: review.calls,
    versions: result.mappings.map((m) => [m.side, m.version]),
    /** Why each side has no version. */
    lost: result.research.attempts
      .filter((a) => a.stage === 'mapping' && a.outcome === 'unavailable')
      .map((a) => [a.side, ...a.reasons]),
  };
}
const bothVersions = [
  ['head', '2.0.0'],
  ['base', '1.0.0'],
];
/** `count` version tags at commits the update doesn't touch. */
const history = (count: number) =>
  Object.fromEntries(Array.from({ length: count }, (_, i) => [`v0.${i}.0`, other]));

test.each([
  ['lightweight', false],
  ['annotated', true],
])(
  'an Action with more releases than the request share gets both versions from %s tags',
  async (_, annotated) => {
    const tags = { ...history(80), ...bothTags };
    expect(Object.keys(tags).length).toBeGreaterThan(upstreamShare(1));
    const { versions, research, calls } = await reviewed({ tags, annotated });
    expect(versions).toEqual(bothVersions);
    expect(research).toMatchObject({ status: 'available', sources: [{ kind: 'release' }] });
    expect(calls.length).toBeLessThanOrEqual(upstreamShare(1));
    expect(calls.filter((path) => path.startsWith('/tags'))).toHaveLength(1);
  },
);

test.each([
  ['tag', { v1: pinnedBase, v2: sha }],
  ['branch', { one: pinnedBase, two: sha }],
] as const)('an update between %s refs gets both versions', async (kind, shas) => {
  const tags = { ...history(80), ...bothTags };
  expect((await reviewed({ tags, refs: { kind, shas } })).versions).toEqual(bothVersions);
});

test('a tag the list puts at the recorded commit must lead there by its exact ref', async () => {
  const listed = { 'v1.0.0': pinnedBase, 'v2.0.0': sha };
  const result = await reviewed({ tags: { 'v1.0.0': pinnedBase, 'v2.0.0': other }, listed });
  expect(result.versions).toEqual([['base', '1.0.0']]);
  expect(result.lost).toEqual([['head', 'conflict']]);
  // Nothing is read about a tag before it is proved.
  expect(result.calls).not.toContain('/releases/tags/v2.0.0');
});

const comparePath = `/compare/${pinnedBase}...${sha}`;
const movingTags = { kind: 'tag', shas: { v1: pinnedBase, v2: sha } } as const;
const limited = (refusedPath: string) => ({
  answer: (path: string) => (path === refusedPath ? Response.json({}, { status: 429 }) : undefined),
});
const only = (...names: string[]) => Object.fromEntries(names.map((name) => [name, sha]));
test.each<[string, string[], string[], string | null, string | null]>([
  ['a floating major tag', ['v3', 'v3.5.0'], ['v3.5.0'], '3.5.0', 'v3.5.0'],
  ['a name that is not a full version', ['v3', 'latest'], ['v3', 'latest'], null, 'missing'],
  ['one version twice, no release', ['1.2.3', 'v1.2.3'], [], '1.2.3', 'v1.2.3'],
  ['one version twice, both released', ['1.2.3', 'v1.2.3'], ['1.2.3', 'v1.2.3'], '1.2.3', 'v1.2.3'],
  ['one version twice, one released', ['1.2.3', 'v1.2.3'], ['1.2.3'], '1.2.3', '1.2.3'],
  ['two versions, one released', ['v4.10.2', 'v5.0.0'], ['v4.10.2'], '4.10.2', 'v4.10.2'],
  ['two versions, both released', ['v1.0.0', 'v2.0.0'], ['v1.0.0', 'v2.0.0'], null, 'conflict'],
  ['two versions, no release', ['v1.0.0', 'v2.0.0'], [], null, 'missing'],
  ['a version twice beside another', ['v1.0.0', '2.0.0', 'v2.0.0'], ['2.0.0'], '2.0.0', '2.0.0'],
])(
  'the version is chosen among the tags on one commit: %s',
  async (_, names, released, version, tagOrReason) => {
    for (const kind of ['addition', 'removal'] as const) {
      // A removal's old side reads as the target, so both sides are held to the same rule.
      const tags =
        kind === 'addition'
          ? only(...names)
          : Object.fromEntries(names.map((n) => [n, pinnedBase]));
      const { mappings, lost } = await reviewed({ tags, released }, kind);
      const side = kind === 'addition' ? 'head' : 'base';
      if (version) expect(mappings).toMatchObject([{ side, version, tag: tagOrReason }]);
      else expect([mappings, lost]).toEqual([[], [[side, tagOrReason]]]);
    }
  },
);

test('the old side of an update compares releases only between versions', async () => {
  const tags = { 'v2.0.0': sha, 'v1.0.0': pinnedBase, 'v1.1.0': pinnedBase };
  const { versions, mappings, calls } = await reviewed({ tags, released: ['v2.0.0', 'v1.1.0'] });
  expect(versions).toEqual([
    ['head', '2.0.0'],
    ['base', '1.1.0'],
  ]);
  expect(mappings[1].document.text).toContain('published tag v1.1.0');
  expect(calls).toContain('/releases/tags/v1.0.0');
});

test.each([
  ['a release', ['v1.1.0', 'v2.0.0'], { kind: 'release', title: 'v2.0.0' }],
  ['no release', ['v1.1.0'], { kind: 'compare' }],
])("the old side's release never stands in for a target with %s", async (_, released, source) => {
  // Two versions share the old commit, so the old side's releases are read to choose between them.
  const tags = { 'v2.0.0': sha, 'v1.0.0': pinnedBase, 'v1.1.0': pinnedBase };
  const { versions, research } = await reviewed({ tags, released });
  expect(versions).toEqual([
    ['head', '2.0.0'],
    ['base', '1.1.0'],
  ]);
  expect(research.status).toBe('available');
  expect(research.sources).toHaveLength(1);
  expect(research.sources[0]).toMatchObject(source);
});

test.each([
  ['a timeout', 'timeout', () => new Promise<Response>(() => {})],
  ['a rate limit', 'rate_limit', () => Response.json({}, { status: 429 })],
  ['a refused permission', 'unknown', () => Response.json({}, { status: 403 })],
  [
    'a release that contradicts its tag',
    'conflict',
    () => Response.json(releaseBody('fixture/action', 'v9.9.9')),
  ],
])('%s on either of two versions leaves the version unknown', async (_, reason, refuse) => {
  for (const [failed, released] of [
    ['v1.0.0', 'v2.0.0'],
    ['v2.0.0', 'v1.0.0'],
  ]) {
    const { lost, mappings } = await reviewed(
      {
        tags: only('v1.0.0', 'v2.0.0'),
        released: [released],
        requestTimeoutMs: 20,
        answer: (path) => (path === '/releases/tags/' + failed ? refuse() : undefined),
      },
      'addition',
    );
    expect([mappings, lost]).toEqual([[], [['head', reason]]]);
  }
});

test('two versions are not compared when the requests cover one release', async () => {
  const tags = only('v1.0.0', 'v2.0.0');
  // The repository, the commit and the list, then one release or both and the exact read.
  const short = await reviewed({ tags, released: ['v2.0.0'], maxRequests: 4 }, 'addition');
  expect(short.lost).toEqual([['head', 'budget']]);
  expect(short.calls.filter((path) => path.startsWith('/releases'))).toEqual([]);
  const enough = await reviewed({ tags, released: ['v2.0.0'], maxRequests: 6 }, 'addition');
  expect(enough.versions).toEqual([['head', '2.0.0']]);
});

test('the candidate limit counts the version tags on the commit, not every tag', async () => {
  const cap = limit('research.maxTagCandidates');
  const builds = (count: number) => Array.from({ length: count }, (_, i) => `v1.0.0-rc.${i}`);
  const read = (count: number) =>
    reviewed(
      {
        tags: { ...history(cap), ...only(...builds(count)) },
        released: ['v1.0.0-rc.7'],
        maxRequests: cap * 2,
      },
      'addition',
    );
  expect((await read(cap)).versions).toEqual([['head', '1.0.0-rc.7']]);
  const past = await read(cap + 1);
  expect(past.lost).toEqual([['head', 'budget']]);
  expect(past.calls.filter((path) => path.startsWith('/releases'))).toEqual([]);
});

test.each<[string, string, () => ReturnType<NonNullable<ReviewOptions['answer']>>, ReviewOptions]>([
  ['a rate limit', 'rate_limit', () => Response.json({}, { status: 429 }), {}],
  ['a timeout', 'timeout', () => new Promise<Response>(() => {}), { requestTimeoutMs: 20 }],
  // The repository, the proposed commit and the list.
  ['a spent budget', 'budget', () => undefined, { maxRequests: 3 }],
])(
  '%s on the exact read keeps its reason, on the mapping and on the vulnerability gap',
  async (_, reason, refuse, options) => {
    const { change, lost, research } = await reviewed({
      ...options,
      answer: (path) => (path === '/git/ref/tags/v2.0.0' ? refuse() : undefined),
    });
    expect(lost).toContainEqual(['head', reason]);
    const gaps = identityGaps({
      changes: [change],
      sources: [],
      publicIdentities: [],
      actionVersions: [],
      attempts: research.attempts.map((a) => ({
        ...a,
        memberId: change.id,
        side: a.side ?? 'head',
        sourceIds: [],
        truncated: false,
      })),
    });
    expect(gaps).toContainEqual({ memberId: change.id, side: 'head', reasons: [reason] });
  },
);

test('a failed release read keeps the proposed version and gives the notes its reason', async () => {
  const { versions, research, mappings } = await reviewed({
    answer: (path) =>
      path === '/releases/tags/v2.0.0' ? Response.json({}, { status: 500 }) : undefined,
  });
  expect(versions).toEqual(bothVersions);
  expect(research.attempts).toContainEqual(
    expect.objectContaining({ stage: 'release', outcome: 'unavailable', reasons: ['unknown'] }),
  );
  expect(research.sources.map((s) => s.kind)).toEqual(['compare']);
  expect(mappings[0].document.text).toContain("The version's release could not be confirmed.");
});

test('a tag without a release gives a version, no notes and a comparison', async () => {
  const { versions, research, mappings, calls } = await reviewed({ released: [] });
  expect(versions).toEqual(bothVersions);
  expect(research).toMatchObject({ status: 'available', sources: [{ kind: 'compare' }] });
  expect(research.attempts).toContainEqual(
    expect.objectContaining({ side: 'head', stage: 'release', reasons: ['missing'] }),
  );
  const [head, base] = mappings.map((m) => m.document);
  expect(head).toMatchObject({
    url: 'https://github.com/fixture/action/releases/tag/v2.0.0',
    title: 'v2.0.0',
    text: expect.stringContaining('No published release was found for the tag.'),
  });
  // Only the proposed side's release is used, so the old side's isn't read.
  expect(base.text).toContain('Whether the tag has a published release was not checked.');
  expect(calls.filter((path) => path.startsWith('/releases/'))).toEqual(['/releases/tags/v2.0.0']);
});

test('the proposed version is found first when the requests cover one side', async () => {
  // The repository, the proposed commit, the list and the tag, then the two kept requests.
  const { versions, lost, research } = await reviewed({ maxRequests: 6 });
  expect(versions).toEqual([['head', '2.0.0']]);
  expect(lost).toEqual([['base', 'budget']]);
  expect(research).toMatchObject({ status: 'available', sources: [{ kind: 'compare' }] });
  // The repository and the proposed ref.
  const one = await reviewed({ maxRequests: 2 });
  expect(one.calls).toEqual(['', '/commits/' + sha]);
  const removal = await reviewed({ maxRequests: 5 }, 'removal');
  expect(removal.versions).toEqual([['base', '1.0.0']]);
  expect(removal.research).toMatchObject({ status: 'available', sources: [{ kind: 'release' }] });
});

test('the requests kept for the comparison are freed once the notes make them unneeded', async () => {
  // The repository, the proposed commit, the list, the tag and its release, then the old side.
  const { versions, calls } = await reviewed({ maxRequests: 7 });
  expect(versions).toEqual(bothVersions);
  expect(calls).toHaveLength(7);
});

test('the comparison keeps its request when the release has no usable notes', async () => {
  // The requests that suffice when the notes are usable.
  const { research, lost } = await reviewed({
    maxRequests: 7,
    answer: (path) =>
      path === '/releases/tags/v2.0.0'
        ? Response.json(releaseBody('fixture/action', 'v2.0.0', ''))
        : undefined,
  });
  expect(research).toMatchObject({ status: 'available', sources: [{ kind: 'compare' }] });
  expect(lost).toEqual([['base', 'budget']]);
});

/** Answers `ref` as GitHub does once, and with another commit after that. */
const movesAfterFirstRead = (ref: string) => {
  let reads = 0;
  return (path: string) =>
    path === '/git/ref/' + ref && ++reads > 1
      ? Response.json({ ref: 'refs/' + ref, object: { type: 'commit', sha: other } })
      : undefined;
};
test.each<[string, string, ReviewOptions, string[]]>([
  ['proposed ref', 'tags/v2', { refs: movingTags }, []],
  // The commits are still exact, so they can be compared.
  ['version tag', 'tags/v2.0.0', {}, ['compare']],
])('a %s that moves takes its release notes with it', async (_, ref, options, kinds) => {
  const { versions, research } = await reviewed({
    ...options,
    cached: false,
    maxRequests: 50,
    answer: movesAfterFirstRead(ref),
  });
  expect(versions).toEqual([['base', '1.0.0']]);
  expect(research.sources.map((source) => source.kind)).toEqual(kinds);
  expect(research.status).toBe(kinds.length ? 'available' : 'unavailable');
});

test('running short of requests never looks like a moved ref', async () => {
  for (let maxRequests = 1; maxRequests <= 25; maxRequests++) {
    const { lost, research } = await reviewed({ refs: movingTags, cached: false, maxRequests });
    const reasons = [...lost.flat(), ...research.attempts.flatMap((a) => a.reasons)];
    expect(reasons, `${maxRequests} requests`).not.toContain('conflict');
  }
});

test.each([
  ['a server error', () => Response.json({}, { status: 500 })],
  ['a timeout', () => new Promise<Response>(() => {})],
])('a recheck that fails with %s discards the version', async (_, fail) => {
  let compared = false;
  const { versions } = await reviewed({
    released: [],
    cached: false,
    requestTimeoutMs: 20,
    answer: (path) => {
      if (path === comparePath) compared = true;
      return compared && path === '/git/ref/tags/v2.0.0' ? fail() : undefined;
    },
  });
  expect(versions).toEqual([['base', '1.0.0']]);
});

test.each([
  ['appears', () => Response.json({ ref: 'refs/heads/v2', object: { type: 'commit', sha } })],
  ["can't be read", () => Response.json({}, { status: 500 })],
])('a tag loses its version when a branch of the same name %s later', async (_, branch) => {
  let compared = false;
  const { versions } = await reviewed({
    refs: movingTags,
    released: [],
    cached: false,
    // Enough for every uncached recheck, so none is skipped for lack of requests.
    maxRequests: 50,
    answer: (path) => {
      if (path === comparePath) compared = true;
      return compared && path === '/git/ref/heads/v2' ? branch() : undefined;
    },
  });
  expect(versions).toEqual([['base', '1.0.0']]);
});

test.each<[string, string, ReviewOptions]>([
  ['a rate limit', 'rate_limit', limited('/git/ref/tags/1.2.3')],
  [
    'a server error',
    'unknown',
    {
      answer: (path) =>
        path === '/git/ref/tags/1.2.3' ? Response.json({}, { status: 500 }) : undefined,
    },
  ],
  // The repository, the commit, the list, the first tag and both releases.
  ['a spent budget', 'budget', { maxRequests: 6 }],
])('%s on the released tag keeps the version its other tag proved', async (_, reason, options) => {
  const tags = only('1.2.3', 'v1.2.3');
  const { mappings, lost, research } = await reviewed(
    { tags, released: ['1.2.3'], ...options },
    'addition',
  );
  expect(mappings).toMatchObject([{ tag: 'v1.2.3', version: '1.2.3' }]);
  expect(mappings[0].document.text).toContain('could not be confirmed');
  expect(lost).toEqual([]);
  // The unproved tag's notes are not used.
  expect(research.sources).toEqual([]);
  expect(research.attempts).toContainEqual(
    expect.objectContaining({ stage: 'release', outcome: 'unavailable', reasons: [reason] }),
  );
});

test.each<[string, string, ReviewOptions]>([
  ['a rate limit', 'rate_limit', limited('/releases/tags/1.2.3')],
  [
    'a server error',
    'unknown',
    {
      answer: (path) =>
        path === '/releases/tags/1.2.3' ? Response.json({}, { status: 500 }) : undefined,
    },
  ],
  // The repository, the commit, the list, the first tag and its release.
  ['a spent budget', 'budget', { maxRequests: 5 }],
])("%s on the other tag's release is not reported as no release", async (_, reason, options) => {
  const tags = only('1.2.3', 'v1.2.3');
  const { mappings, research } = await reviewed({ tags, released: [], ...options }, 'addition');
  expect(mappings).toMatchObject([{ tag: 'v1.2.3', version: '1.2.3' }]);
  expect(mappings[0].document.text).toContain('could not be confirmed');
  expect(research.attempts).toContainEqual(
    expect.objectContaining({ stage: 'release', outcome: 'unavailable', reasons: [reason] }),
  );
});

test('a released tag that leads to another commit leaves the version unknown', async () => {
  const { mappings, lost, research } = await reviewed(
    {
      tags: { 'v1.2.3': sha, '1.2.3': other },
      listed: { '1.2.3': sha },
      released: ['1.2.3'],
    },
    'addition',
  );
  expect(mappings).toEqual([]);
  expect(lost).toEqual([['head', 'conflict']]);
  // It is refused when it is read, not accepted and then dropped by the final recheck, which a rate
  // limit would skip.
  expect(research.attempts.map((a) => a.outcome)).toEqual(['unavailable']);
});

test("a second tag's release is used when the first tag's can't be read", async () => {
  const { mappings, research } = await reviewed(
    {
      tags: only('1.2.3', 'v1.2.3'),
      released: ['1.2.3'],
      answer: (path) =>
        path === '/releases/tags/v1.2.3' ? Response.json({}, { status: 500 }) : undefined,
    },
    'addition',
  );
  expect(mappings).toMatchObject([{ tag: '1.2.3', version: '1.2.3' }]);
  expect(research).toMatchObject({ status: 'available', sources: [{ title: '1.2.3' }] });
});

test.each<[string, ReviewOptions['refs']]>([
  ['commits', undefined],
  ['tags', movingTags],
])('a rate-limited release read keeps the version it follows, between %s', async (_, refs) => {
  const { versions, lost, research } = await reviewed({
    refs,
    ...limited('/releases/tags/v2.0.0'),
  });
  expect(versions).toEqual([['head', '2.0.0']]);
  expect(lost).toEqual([['base', 'rate_limit']]);
  expect(research.reasons).toContain('rate_limit');
});

test.each<[string, ReviewOptions['refs']]>([
  ['commits', undefined],
  ['tags', movingTags],
])('a rate-limited comparison keeps the proposed version, between %s', async (_, refs) => {
  const { versions, research } = await reviewed({ refs, released: [], ...limited(comparePath) });
  // The old version is looked up after the comparison, so it runs into the same limit.
  expect(versions).toEqual([['head', '2.0.0']]);
  expect(research).toMatchObject({ status: 'unavailable', reasons: ['rate_limit', 'missing'] });
});

test.each<[string, ReviewOptions['refs']]>([
  ['commits', undefined],
  ['tags', movingTags],
])(
  'a comparison that uses the last request keeps the proposed version, between %s',
  async (_, refs) => {
    // Without the run's cache every recheck needs a request of its own.
    const options = { refs, released: [], cached: false };
    const { calls } = await reviewed({ ...options, maxRequests: 100 });
    const { versions, research } = await reviewed({
      ...options,
      maxRequests: calls.findIndex((path) => path.startsWith(comparePath)) + 1,
    });
    expect(versions).toEqual([['head', '2.0.0']]);
    expect(research).toMatchObject({ status: 'available', sources: [{ kind: 'compare' }] });
  },
);

test.each([
  ['leads to another commit', () => ({ type: 'commit', sha: other })],
  ['is gone', () => null],
])('a version is discarded when the final recheck finds its tag %s', async (_, moved) => {
  let compared = false;
  const { versions } = await reviewed({
    released: [],
    cached: false,
    answer: (path) => {
      if (path === comparePath) compared = true;
      if (!compared || path !== '/git/ref/tags/v2.0.0') return undefined;
      const object = moved();
      return object
        ? Response.json({ ref: 'refs/tags/v2.0.0', object })
        : Response.json({}, { status: 404 });
    },
  });
  expect(versions).toEqual([['base', '1.0.0']]);
});

test('both sides, and two updates in one repository, share one list read', async () => {
  const review = actionReview({ tags: { ...history(150), ...bothTags }, direct: 2 });
  for (const id of ['first', 'second']) {
    const { mappings } = await collectActionResearch({ ...review.change, id }, review.upstream);
    expect(mappings.map((m) => [m.side, m.version])).toEqual(bothVersions);
  }
  const lists = review.calls.filter((path) => path.startsWith('/tags'));
  expect(lists).toEqual(['/tags?per_page=100&page=1', '/tags?per_page=100&page=2']);
  expect(new Set(review.calls).size).toBe(review.calls.length);
  review.upstream.close();
});

test('a tag list too long for the share leaves both versions unknown and still gets its comparison', async () => {
  const { lost, research, calls } = await reviewed({
    tags: { ...history(100 * upstreamShare(1)), ...bothTags },
  });
  expect(lost).toEqual([
    ['head', 'budget'],
    ['base', 'budget'],
  ]);
  expect(research).toMatchObject({ status: 'available', sources: [{ kind: 'compare' }] });
  expect(calls.filter((path) => path.startsWith('/tags'))).toHaveLength(1);
});

test('an update to another repository is never compared across the two', async () => {
  const review = actionReview({ tags: history(2) });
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
    ['head', ['unsupported']],
    ['base', ['missing']],
  ]);
  reader.close();
});

const oldRefs: [string, ReviewOptions][] = [
  ['a commit', {}],
  ['a lightweight tag', { refs: movingTags }],
  ['an annotated tag', { refs: { kind: 'tag', shas: bothTags }, annotated: true }],
];
test.each(oldRefs)(
  'exactly the requests the proposed side needs give its version and notes, from %s',
  async (_, options) => {
    const full = await reviewed(options);
    const maxRequests = full.calls.indexOf('/releases/tags/v2.0.0') + 1;
    const { versions, research, calls } = await reviewed({ ...options, maxRequests });
    expect(calls).toHaveLength(maxRequests);
    expect(versions).toEqual([['head', '2.0.0']]);
    expect(research).toMatchObject({ status: 'available', sources: [{ kind: 'release' }] });
  },
);

test.each(oldRefs)(
  'the notes never use the requests the comparison and its old ref need, from %s',
  async (_, options) => {
    // The proposed version has two tags, so its notes can take several requests.
    const tags = { ...only('2.0.0', 'v2.0.0'), 'v1.0.0': pinnedBase };
    const noNotes = { ...options, tags, released: [] };
    const full = await reviewed(noNotes);
    const proved = full.calls.indexOf('/releases/tags/v2.0.0');
    expect(full.research.sources.map((s) => s.kind)).toEqual(['compare']);
    // What is kept: the comparison, and the old ref's one request or its most, three.
    const kept = 1 + (options.refs ? 3 : 1);
    for (let left = kept; left <= kept + 3; left++) {
      const { versions, research } = await reviewed({ ...noNotes, maxRequests: proved + left });
      expect(versions[0], `${left} left`).toEqual(['head', '2.0.0']);
      expect(research, `${left} left`).toMatchObject({
        status: 'available',
        sources: [{ kind: 'compare' }],
      });
    }
  },
);

/** What comes back when only the requests kept for the comparison are left after the version. */
async function notesSkipped(options: ReviewOptions, extra = 0) {
  const full = await reviewed(options);
  const proved = full.calls.indexOf('/releases/tags/v2.0.0');
  expect(proved).toBeGreaterThan(0);
  const kept = 1 + (options.refs ? 3 : 1);
  return reviewed({ ...options, maxRequests: proved + kept + extra });
}
const missingOldRef = {
  refs: { kind: 'tag', shas: { gone: pinnedBase, v2: sha } },
  answer: (path: string) =>
    path.endsWith('/gone') ? Response.json({}, { status: 404 }) : undefined,
} as const;
const cutComparison = {
  answer: (path: string) =>
    path === comparePath
      ? Response.json({
          base_commit: { sha: pinnedBase },
          merge_base_commit: { sha: pinnedBase },
          status: 'ahead',
          ahead_by: 1,
          behind_by: 0,
          total_commits: 1,
          commits: [{ sha, commit: { message: 'Change' } }],
          files: [{ filename: 'index.js' }],
        })
      : undefined,
};
test.each<[string, ReviewOptions]>([
  ['the old ref is missing', missingOldRef],
  ['the comparison is cut short', { refs: movingTags, ...cutComparison }],
])('notes skipped for a comparison are read when %s', async (_, options) => {
  const { versions, research, calls } = await notesSkipped(options);
  expect(calls).toContain('/releases/tags/v2.0.0');
  expect(versions).toEqual([['head', '2.0.0']]);
  // The sources are the same as when the notes are read at once; the comparison's attempt stays.
  expect(research).toMatchObject({
    status: 'available',
    reasons: [],
    sources: [{ kind: 'release' }],
  });
  expect(research.attempts.filter((a) => a.stage === 'release')).toEqual([]);
});

const twoTags = { ...only('2.0.0', 'v2.0.0'), 'v1.0.0': pinnedBase };
const failing = (path: string, status: number, options: ReviewOptions): ReviewOptions => ({
  ...options,
  answer: (asked) => (asked === path ? Response.json({}, { status }) : options.answer?.(asked)),
});
test.each<[string, ReviewOptions, number]>([
  ['its release is refused', {}, 1],
  ['its ref is refused', {}, 2],
  [
    "the first tag's release can't be read",
    failing('/releases/tags/v2.0.0', 500, missingOldRef),
    1,
  ],
])('skipped notes are found under the other tag of the version when %s', async (_, more, extra) => {
  const options = { ...missingOldRef, ...more, tags: twoTags, released: ['2.0.0'] };
  const { mappings, research } = await notesSkipped(options, extra);
  expect(mappings).toMatchObject([{ side: 'head', tag: '2.0.0', version: '2.0.0' }]);
  expect(research).toMatchObject({ status: 'available', sources: [{ kind: 'release' }] });
});

test('skipped notes that turn out not to exist say so', async () => {
  const { versions, research } = await notesSkipped({ ...missingOldRef, released: [] });
  expect(versions).toEqual([['head', '2.0.0']]);
  expect(research.status).toBe('unavailable');
  expect(research.attempts.filter((a) => a.stage === 'release')).toMatchObject([
    { side: 'head', outcome: 'unavailable', reasons: ['missing'] },
  ]);
  expect(research.reasons).not.toContain('budget');
});

test('skipped notes whose tag leads elsewhere say so, and cost only the notes', async () => {
  const options: ReviewOptions = {
    ...missingOldRef,
    tags: { ...twoTags, '2.0.0': other },
    listed: { '2.0.0': sha },
    released: ['2.0.0'],
  };
  const { versions, research } = await notesSkipped(options, 1);
  expect(versions).toEqual([['head', '2.0.0']]);
  expect(research.attempts.filter((a) => a.stage === 'release')).toMatchObject([
    { side: 'head', outcome: 'unavailable', reasons: ['conflict'] },
  ]);
});

test('skipped notes keep the reason the old ref was unreadable', async () => {
  const options: ReviewOptions = {
    ...missingOldRef,
    released: [],
    answer: (path) => (path.endsWith('/gone') ? Response.json({}, { status: 500 }) : undefined),
  };
  const { research } = await notesSkipped(options);
  expect(research.reasons).toEqual(['unsupported', 'missing', 'unknown']);
});

/** The proposed ref leads to another commit once `path` has been read. */
const movesAfter = (path: string, answer?: ReviewOptions['answer']): ReviewOptions => {
  let moved = false;
  return {
    cached: false,
    answer: (asked) => {
      const given = moved && asked === '/git/ref/tags/v2';
      if (asked === path) moved = true;
      return given
        ? Response.json({ ref: 'refs/tags/v2', object: { type: 'commit', sha: other } })
        : answer?.(asked);
    },
  };
};
test.each<[string, () => ReviewOptions]>([
  [
    'during the comparison',
    () => ({ refs: movingTags, ...movesAfter(comparePath, cutComparison.answer) }),
  ],
  [
    'while they are read',
    () => ({ ...missingOldRef, ...movesAfter('/releases/tags/v2.0.0', missingOldRef.answer) }),
  ],
])("skipped notes don't bring back a proposed ref that moved %s", async (_, options) => {
  const full = await reviewed({ ...options(), answer: options().answer });
  const proved = full.calls.indexOf('/releases/tags/v2.0.0');
  const { versions, research } = await reviewed({ ...options(), maxRequests: proved + 4 });
  expect(versions).toEqual([]);
  expect(research.sources.map((source) => source.kind)).not.toContain('release');
});

test.each<[string, string[], number, boolean]>([
  ["the other tag's release", [], 0, false],
  ["the other tag's ref", ['2.0.0'], 1, false],
  ["the other tag's annotated object", ['2.0.0'], 2, true],
])("skipped notes don't stop the reader at %s", async (_, released, extra, annotated) => {
  const options = { refs: movingTags, tags: twoTags, released, annotated, ...cutComparison };
  const full = await reviewed(options);
  const maxRequests = full.calls.indexOf('/releases/tags/v2.0.0') + 4 + extra;
  const review = actionReview({ ...options, maxRequests });
  const { research } = await requiredResearch(review.change as ActionsChange, review.upstream);
  expect(research.attempts.filter((a) => a.stage === 'release')).toMatchObject([
    { side: 'head', outcome: 'unavailable', reasons: ['budget'] },
  ]);
  // The last request was used, but nothing asked for one more.
  expect(review.calls).toHaveLength(maxRequests);
  expect(review.upstream.stopped?.()).toBeNull();
  review.upstream.close();
});

test("skipped notes aren't read once the comparison gave enough", async () => {
  const enough = await notesSkipped({ refs: movingTags });
  expect(enough.research.sources.map((source) => source.kind)).toEqual(['compare']);
  expect(enough.calls).not.toContain('/releases/tags/v2.0.0');
});

test("skipped notes with no request left don't stop the reader", async () => {
  // An annotated tag object and the branch use every kept request.
  const options = { refs: { kind: 'tag', shas: bothTags }, annotated: true } as const;
  const full = await reviewed({ ...options, ...cutComparison });
  const proved = full.calls.indexOf('/releases/tags/v2.0.0');
  const review = actionReview({ ...options, ...cutComparison, maxRequests: proved + 4 });
  const { research } = await requiredResearch(review.change as ActionsChange, review.upstream);
  expect(review.calls).toHaveLength(proved + 4);
  expect(review.calls.at(-1)).toContain(comparePath);
  expect(research).toMatchObject({ status: 'partial', sources: [{ kind: 'compare' }] });
  expect(review.upstream.stopped?.()).toBeNull();
  review.upstream.close();
});

test('a recheck refused for a kept request keeps the proposed version', async () => {
  const options = { refs: movingTags, released: [], cached: false };
  const full = await reviewed({ ...options, maxRequests: 100 });
  // The notes are the last read before the kept requests, so the recheck would need one of them.
  const notes = full.calls.indexOf('/releases/tags/v2.0.0') + 1;
  const short = await reviewed({ ...options, maxRequests: notes + 4 });
  expect(short.versions).toEqual([['head', '2.0.0']]);
  expect(short.calls.slice(notes, notes + 2)).toEqual(['/git/ref/tags/v1', '/git/ref/heads/v1']);
  expect(short.research.sources.map((source) => source.kind)).toEqual(['compare']);
  expect(short.research.attempts.flatMap((a) => a.reasons)).not.toContain('conflict');
});

test("an old ref with more tag objects than are kept for doesn't take the comparison's request", async () => {
  const [outer, inner] = ['e'.repeat(40), 'f'.repeat(40)];
  const chain: Record<string, unknown> = {
    '/git/ref/tags/v1': { ref: 'refs/tags/v1', object: { type: 'tag', sha: outer } },
    [`/git/tags/${outer}`]: { sha: outer, object: { type: 'tag', sha: inner } },
    [`/git/tags/${inner}`]: { sha: inner, object: { type: 'commit', sha: pinnedBase } },
  };
  const options: ReviewOptions = {
    refs: movingTags,
    released: [],
    answer: (path) => (chain[path] ? Response.json(chain[path]) : undefined),
  };
  const full = await reviewed(options);
  expect(full.research.sources.map((s) => s.kind)).toEqual(['compare']);
  const maxRequests = full.calls.indexOf('/git/ref/tags/v1') + 4;
  const { calls, lost } = await reviewed({ ...options, maxRequests });
  expect(calls.at(-1)).toBe(`/git/tags/${inner}`);
  expect(calls).toHaveLength(maxRequests - 1);
  expect(lost).toEqual([['base', 'budget']]);
});

test('an old ref that moves in the optional pass loses the old version, though its tag stands', async () => {
  const { versions, research } = await reviewed({
    refs: movingTags,
    cached: false,
    maxRequests: 100,
    answer: movesAfterFirstRead('tags/v1'),
  });
  expect(versions).toEqual([['head', '2.0.0']]);
  expect(research).toMatchObject({ status: 'available', sources: [{ kind: 'release' }] });
});

test('an old ref that moved during the comparison gives no old version', async () => {
  let compared = false;
  const { versions } = await reviewed({
    refs: movingTags,
    released: [],
    cached: false,
    maxRequests: 100,
    // The commit it moves to has a version, which isn't the one being replaced.
    tags: { ...bothTags, 'v9.0.0': other },
    answer: (path) => {
      if (path.startsWith('/compare/')) compared = true;
      return compared && path === '/git/ref/tags/v1'
        ? Response.json({ ref: 'refs/tags/v1', object: { type: 'commit', sha: other } })
        : undefined;
    },
  });
  expect(versions).toEqual([['head', '2.0.0']]);
});

test("an old ref that can't be read is a failed mapping and leaves no comparison", async () => {
  const { lost, research, calls } = await reviewed({
    released: [],
    answer: (path) =>
      path === '/commits/' + pinnedBase ? Response.json({}, { status: 500 }) : undefined,
  });
  expect(lost).toEqual([['base', 'unknown']]);
  expect(research.reasons).toEqual(['unsupported', 'missing', 'unknown']);
  expect(research.attempts.map((a) => [a.side, a.stage])).toEqual([
    ['head', 'mapping'],
    ['head', 'release'],
    ['base', 'mapping'],
  ]);
  expect(calls.filter((path) => path.startsWith('/compare/'))).toEqual([]);
});

test('records are in order of side, then comparison, whatever order they are read in', async () => {
  const { research, calls } = await reviewed({ released: [] });
  expect(research.attempts.map((a) => [a.side, a.stage])).toEqual([
    ['head', 'mapping'],
    ['head', 'release'],
    ['base', 'mapping'],
    [undefined, 'compare'],
  ]);
  expect(calls.findIndex((path) => path.startsWith('/compare/'))).toBeLessThan(
    calls.indexOf('/git/ref/tags/v1.0.0'),
  );
});

test('an update to another repository keeps no requests from its notes', async () => {
  const review = actionReview({
    tags: only('2.0.0', 'v2.0.0'),
    released: ['2.0.0'],
    maxRequests: 7,
  });
  const from = { ...(review.change.from as ActionsSide), action: 'fixture/other' };
  const moved = { ...review.change, from } as PacketChange;
  // The repository, the commit, the list, the first tag, both releases and the released tag.
  const { research } = await collectActionResearch(moved, review.upstream);
  expect(research).toMatchObject({ status: 'available', sources: [{ kind: 'release' }] });
  review.upstream.close();
});

test('a release list refused for the held request is not retried in smaller pages', async () => {
  const { reader, calls } = fixture();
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
  reader.close();
});

test('a tag list that names one tag twice is a conflict', async () => {
  const { change, reader, calls } = fixture('fixture/action', sha, false, ['v1.2.3', 'v1.2.3']);
  const result = await collectActionResearch(change, reader);
  expect(result.mappings).toEqual([]);
  expect(result.research.reasons).toContain('conflict');
  expect(calls.filter((url) => url.includes('/git/ref/tags/'))).toEqual([]);
  reader.close();
});
