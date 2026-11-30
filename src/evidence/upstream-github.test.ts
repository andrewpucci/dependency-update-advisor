import { describe, expect, test } from 'vite-plus/test';
import { createHash } from 'node:crypto';
import {
  COMPARE_PAGE_SIZES,
  createUpstreamReader,
  type TagAnswer,
  type TagCandidate,
  type TagExistenceMap,
  type UpstreamDependencies,
} from './upstream-read.js';
import { createResearchCache } from './research-cache.js';
import { RESEARCH_CACHE_LIMITS } from '../budget.js';
import { limit, UPSTREAM_TAG_CANDIDATES } from '../limits.js';
import {
  collectTargetRelease,
  resolveUpstreamRef,
  collectExactComparison,
  collectPackageComparison,
  resolvePackageVersion,
  packageTagCandidates,
  packageTags,
  settleTagExistence,
} from './upstream-github.js';

const sha = 'a'.repeat(40);
const limits = {
  maxRequests: 50,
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
const target = {
  ecosystem: 'npm' as const,
  name: 'orbit',
  version: '2.0.0',
  metadata: { repository: { url: 'https://github.com/fixture/orbit.git' } },
};
function file(value: unknown) {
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
function setup(
  overrides: Record<string, unknown> = {},
  readerLimits: Record<string, unknown> = {},
  deps: Partial<UpstreamDependencies> = {},
) {
  const calls: string[] = [];
  const opened = createUpstreamReader(
    { ...limits, ...readerLimits },
    {
      ...deps,
      now: () => 0,
      fetch: async (url) => {
        calls.push(url);
        const path = new URL(url).pathname.replace('/repos/fixture/orbit', '');
        const data: Record<string, unknown> = {
          '': { full_name: 'fixture/orbit', private: false },
          '/git/ref/tags/v2.0.0': { ref: 'refs/tags/v2.0.0', object: { type: 'commit', sha } },
          '/contents/package.json': file({ name: 'orbit', version: '2.0.0' }),
          '/releases/tags/v2.0.0': {
            id: 1,
            tag_name: 'v2.0.0',
            draft: false,
            published_at: '2026-10-01T00:00:00Z',
            html_url: 'https://github.com/fixture/orbit/releases/tag/v2.0.0',
            name: 'Orbit 2.0.0',
            body: 'Exact target notes.',
          },
          ...overrides,
        };
        const value = typeof data[path] === 'function' ? data[path](url) : data[path];
        if (value instanceof Response) return value;
        return path in data ? Response.json(value) : Response.json({}, { status: 404 });
      },
    },
  );
  if (opened.kind !== 'ready') throw new Error('reader');
  return { ...opened, calls };
}
test('target notes require exact immutable package correspondence', async () => {
  const f = setup();
  const result = await collectTargetRelease(target, f.reader);
  expect(result.status).toBe('available');
  expect(result.sources[0]).toMatchObject({ kind: 'release', range: { from: null, to: '2.0.0' } });
  expect(result.sources[0].text).toContain('Exact target notes.');
  expect(f.calls.filter((url) => url.includes('/git/ref/'))).toHaveLength(2);
  f.reader.close();
});
test('canonical repository case in release URLs is accepted while tag case stays exact', async () => {
  const release = (html_url: string) => ({
    '/releases/tags/v2.0.0': {
      id: 1,
      tag_name: 'v2.0.0',
      draft: false,
      published_at: '2026-10-01T00:00:00Z',
      html_url,
      name: 'Orbit 2.0.0',
      body: 'Exact target notes.',
    },
  });
  const canonical = setup(release('https://github.com/Fixture/Orbit/releases/tag/v2.0.0'));
  expect((await collectTargetRelease(target, canonical.reader)).status).toBe('available');
  canonical.reader.close();
  const retagged = setup(release('https://github.com/fixture/orbit/releases/tag/V2.0.0'));
  expect((await collectTargetRelease(target, retagged.reader)).reasons).toContain('conflict');
  retagged.reader.close();
});
test('a manifest without a static version is unsupported rather than conflicting', async () => {
  const f = setup({ '/contents/package.json': file({ name: 'orbit' }) });
  const result = await collectTargetRelease(target, f.reader);
  expect(result.status).toBe('unavailable');
  expect(result.reasons).toContain('unsupported');
  expect(result.reasons).not.toContain('conflict');
  f.reader.close();
});
test('a v-prefixed tag on an unrelated commit falls through to the bare version tag', async () => {
  const other = 'b'.repeat(40);
  const f = setup({
    '/git/ref/tags/2.0.0': { ref: 'refs/tags/2.0.0', object: { type: 'commit', sha: other } },
    '/contents/package.json': (url: string) =>
      file({ name: 'orbit', version: url.includes(other) ? '2.0.0' : '1.9.0' }),
  });
  const repo = { repository: 'fixture/orbit', directory: '' };
  await expect(resolvePackageVersion(target, repo, f.reader)).resolves.toEqual({
    sha: other,
    value: '2.0.0',
    ref: '2.0.0',
  });
  f.reader.close();
});
test.each([
  ['unsupported', { '/contents/package.json': file({ name: 'orbit' }) }],
  ['conflict', { '/contents/package.json': file({ name: 'orbit', version: '1.9.0' }) }],
])('a missing bare tag does not hide an earlier %s candidate', async (reason, overrides) => {
  const f = setup(overrides);
  const repo = { repository: 'fixture/orbit', directory: '' };
  await expect(resolvePackageVersion(target, repo, f.reader)).rejects.toMatchObject({ reason });
  f.reader.close();
});
test('a generic repository release cannot stand for a directory component release', async () => {
  const f = setup({
    '/contents/packages/orbit/package.json': file({ name: 'orbit', version: '2.0.0' }),
  });
  const result = await collectTargetRelease(
    {
      ...target,
      metadata: {
        repository: {
          url: 'https://github.com/fixture/orbit',
          directory: 'packages/orbit',
        },
      },
    },
    f.reader,
  );
  expect(result.status).toBe('unavailable');
  f.reader.close();
});
test('a matching tag in another monorepo component cannot supply notes', async () => {
  const f = setup({
    '/contents/package.json': file({ name: 'other-component', version: '2.0.0' }),
  });
  expect((await collectTargetRelease(target, f.reader)).status).toBe('unavailable');
  expect(f.calls.some((url) => url.includes('/releases/tags/'))).toBe(false);
  f.reader.close();
});
test('annotated tag cycles are bounded and never become commit proofs', async () => {
  const f = setup({
    '/git/ref/tags/v2.0.0': { ref: 'refs/tags/v2.0.0', object: { type: 'tag', sha } },
    ['/git/tags/' + sha]: { sha, object: { type: 'tag', sha } },
  });
  expect((await resolveUpstreamRef('fixture/orbit', 'tags/v2.0.0', f.reader)).status).toBe(
    'unavailable',
  );
  f.reader.close();
});
test.each([{ body: '' }, { draft: true }, { tag_name: 'v9.0.0' }])(
  'invalid release content cannot become reviewed evidence (%j)',
  async (override) => {
    const f = setup({
      '/releases/tags/v2.0.0': {
        id: 1,
        tag_name: 'v2.0.0',
        draft: false,
        published_at: '2026-10-01T00:00:00Z',
        html_url: 'https://github.com/fixture/orbit/releases/tag/v2.0.0',
        name: 'Orbit 2.0.0',
        body: 'Notes',
        ...override,
      },
    });
    expect((await collectTargetRelease(target, f.reader)).status).toBe('unavailable');
    f.reader.close();
  },
);

test('complete comparison retains exact direction and reviewed commits', async () => {
  const base = 'c'.repeat(40);
  const f = setup({
    ['/compare/' + base + '...' + sha]: {
      base_commit: { sha: base },
      merge_base_commit: { sha: base },
      status: 'ahead',
      ahead_by: 1,
      behind_by: 0,
      total_commits: 1,
      commits: [{ sha, commit: { message: 'Target change' } }],
      files: [{ filename: 'index.js', patch: '@@\n+breaking change' }],
    },
  });
  const result = await collectExactComparison(
    'fixture/orbit',
    { sha: base, value: '1.0.0' },
    { sha, value: '2.0.0' },
    f.reader,
  );
  expect(result.status).toBe('available');
  expect(result.sources[0]).toMatchObject({ range: { from: '1.0.0', to: '2.0.0' } });
  expect(result.sources[0].text).toContain('Target change');
  expect(result.sources[0].text).toContain('breaking change');
  f.reader.close();
});
test('a failed comparison continuation preserves earlier commits as partial', async () => {
  const base = 'c'.repeat(40),
    path = '/compare/' + base + '...' + sha;
  const f = setup({
    [path]: (url: string) =>
      new URL(url).searchParams.get('page') === '1'
        ? Response.json(
            {
              base_commit: { sha: base },
              merge_base_commit: { sha: base },
              status: 'ahead',
              ahead_by: 101,
              behind_by: 0,
              total_commits: 101,
              // A page that claims a next page is full, so continuation starts on its boundary.
              commits: Array.from({ length: 100 }, (_, i) => ({
                sha: String(i).padStart(40, 'd'),
                commit: { message: i === 0 ? 'Earlier retained commit' : 'Earlier ' + i },
              })),
              files: [{ filename: 'index.js', patch: '@@ change' }],
            },
            {
              headers: {
                link:
                  '<https://api.github.com/repos/fixture/orbit' +
                  path +
                  '?per_page=100&page=2>; rel="next"',
              },
            },
          )
        : Response.json({}, { status: 500 }),
  });
  const result = await collectExactComparison(
    'fixture/orbit',
    { sha: base, value: '1.0.0' },
    { sha, value: '2.0.0' },
    f.reader,
  );
  expect(result.status).toBe('partial');
  expect(result.sources[0].text).toContain('Earlier retained commit');
  expect(result.reasons.length).toBeGreaterThan(0);
  f.reader.close();
});

test.each(['diverged', 'missing-patch', 'wrong-base', 'hostile-next'])(
  'comparison %s cannot claim complete range coverage',
  async (mode) => {
    const base = 'c'.repeat(40),
      path = '/compare/' + base + '...' + sha;
    const payload = {
      base_commit: { sha: mode === 'wrong-base' ? sha : base },
      merge_base_commit: { sha: mode === 'diverged' ? 'e'.repeat(40) : base },
      status: mode === 'diverged' ? 'diverged' : 'ahead',
      ahead_by: 1,
      behind_by: mode === 'diverged' ? 1 : 0,
      total_commits: 1,
      commits: [{ sha, commit: { message: 'Retained' } }],
      files:
        mode === 'missing-patch'
          ? [{ filename: 'image.png' }]
          : [{ filename: 'index.js', patch: 'change' }],
    };
    const f = setup({
      [path]:
        mode === 'hostile-next'
          ? Response.json(payload, { headers: { link: '<https://evil.example/page>; rel="next"' } })
          : payload,
    });
    const result = await collectExactComparison(
      'fixture/orbit',
      { sha: base, value: '1.0.0' },
      { sha, value: '2.0.0' },
      f.reader,
    );
    expect(result.status).not.toBe('available');
    expect(f.calls.every((url) => new URL(url).hostname === 'api.github.com')).toBe(true);
    f.reader.close();
  },
);
test('package comparison tags are rechecked after comparison collection', async () => {
  const base = 'c'.repeat(40);
  let moved = false;
  const f = setup({
    '/git/ref/tags/v1.0.0': () => ({
      ref: 'refs/tags/v1.0.0',
      object: { type: 'commit', sha: moved ? 'e'.repeat(40) : base },
    }),
    '/contents/package.json': (url: string) =>
      file({
        name: 'orbit',
        version: new URL(url).searchParams.get('ref') === base ? '1.0.0' : '2.0.0',
      }),
    ['/compare/' + base + '...' + sha]: () => {
      moved = true;
      return {
        base_commit: { sha: base },
        merge_base_commit: { sha: base },
        status: 'ahead',
        ahead_by: 1,
        behind_by: 0,
        total_commits: 1,
        commits: [{ sha, commit: { message: 'Change' } }],
        files: [{ filename: 'index.js', patch: 'patch' }],
      };
    },
  });
  const result = await collectPackageComparison({ ...target, version: '1.0.0' }, target, f.reader);
  expect(result.status).not.toBe('available');
  expect(result.reasons).toContain('conflict');
  f.reader.close();
});
test('a missing proposed tag ends the package comparison before any base tag is probed', async () => {
  // Research shares one run cache, so the target-release stage's 404s answer the comparison.
  const missing = () => Response.json({}, { status: 404 });
  const f = setup(
    {
      '/git/ref/tags/v2.0.0': missing,
      '/git/ref/tags/v1.0.0': { ref: 'refs/tags/v1.0.0', object: { type: 'commit', sha } },
    },
    {},
    { cache: createResearchCache(RESEARCH_CACHE_LIMITS) },
  );
  const release = await collectTargetRelease(target, f.reader);
  expect(release.status).toBe('unavailable');
  const probed = f.calls.length;
  const result = await collectPackageComparison({ ...target, version: '1.0.0' }, target, f.reader);
  expect(result).toMatchObject({ status: 'unavailable', reasons: ['missing'] });
  // Every proposed candidate was already answered; no request reaches the network.
  expect(f.calls.slice(probed)).toEqual([]);
  expect(f.calls.some((url) => url.includes('/git/ref/tags/v1.0.0'))).toBe(false);
  f.reader.close();
});
/** A ref whose annotated-tag chain has `tags` tag objects before the commit `sha`. */
function tagChain(tags: number) {
  const hop = (i: number) => String(i + 1).padStart(40, '0');
  const chain: Record<string, unknown> = {
    '/git/ref/tags/v2.0.0': { ref: 'refs/tags/v2.0.0', object: { type: 'tag', sha: hop(0) } },
  };
  for (let i = 0; i < tags; i++) {
    const next = i + 1 < tags ? { type: 'tag', sha: hop(i + 1) } : { type: 'commit', sha };
    chain['/git/tags/' + hop(i)] = { sha: hop(i), object: next };
  }
  return chain;
}
test('annotated tag chains resolve up to the register depth and fail one tag deeper', async () => {
  const maxTagDepth = limit('research.maxTagDepth');
  const exact = setup(tagChain(maxTagDepth), { maxTagDepth });
  expect(await resolveUpstreamRef('fixture/orbit', 'tags/v2.0.0', exact.reader)).toEqual({
    status: 'available',
    sha,
    ref: 'tags/v2.0.0',
  });
  exact.reader.close();

  const deeper = setup(tagChain(maxTagDepth + 1), { maxTagDepth });
  expect(await resolveUpstreamRef('fixture/orbit', 'tags/v2.0.0', deeper.reader)).toEqual({
    status: 'unavailable',
    reason: 'budget',
  });
  // Only the tags within the depth are fetched; the tag one past the depth is refused unread.
  expect(deeper.calls.filter((url) => url.includes('/git/tags/'))).toHaveLength(maxTagDepth);
  deeper.reader.close();
});
test('a comparison keeps its file list complete below the register file cap and truncates at it', async () => {
  const base = 'c'.repeat(40);
  const cap = limit('github.compareMaxFiles');
  const compareWithFiles = (count: number) =>
    setup({
      ['/compare/' + base + '...' + sha]: {
        base_commit: { sha: base },
        merge_base_commit: { sha: base },
        status: 'ahead',
        ahead_by: 1,
        behind_by: 0,
        total_commits: 1,
        commits: [{ sha, commit: { message: 'Target change' } }],
        files: Array.from({ length: count }, (_, i) => ({
          filename: `file-${i}.js`,
          patch: '@@\n+change',
        })),
      },
    });
  const compare = (f: ReturnType<typeof setup>) =>
    collectExactComparison(
      'fixture/orbit',
      { sha: base, value: '1.0.0' },
      { sha, value: '2.0.0' },
      f.reader,
    );

  const below = compareWithFiles(cap - 1);
  expect(await compare(below)).toMatchObject({ status: 'available', reasons: [] });
  below.reader.close();

  const atCap = compareWithFiles(cap);
  expect(await compare(atCap)).toMatchObject({ reasons: ['truncated'] });
  atCap.reader.close();
});

type PagedComparison = {
  total: number;
  /** Message length of each commit, by its index in the comparison. */
  messageBytes: number | ((index: number) => number);
  /** Length of the one file patch, which GitHub lists on the first page only. */
  patchBytes?: number;
  /** Serves one commit fewer than asked for on the first page, while still claiming another. */
  short?: boolean;
  readerLimits?: Record<string, unknown>;
};

/**
 * A forward comparison served in whatever page size the reader asks for, with a next link while
 * commits remain.
 */
function pagedComparison({
  total,
  messageBytes,
  patchBytes = 10,
  short = false,
  readerLimits = {},
}: PagedComparison) {
  const base = 'c'.repeat(40),
    path = '/compare/' + base + '...' + sha;
  const shas = Array.from({ length: total }, (_, i) =>
    i === total - 1 ? sha : String(i).padStart(40, 'd'),
  );
  const length = (i: number) => (typeof messageBytes === 'number' ? messageBytes : messageBytes(i));
  const f = setup(
    {
      [path]: (url: string) => {
        const params = new URL(url).searchParams;
        const perPage = Number(params.get('per_page'));
        const page = Number(params.get('page'));
        const start = (page - 1) * perPage;
        const served = short && start === 0 ? perPage - 1 : perPage;
        const commits = shas.slice(start, start + served).map((id, i) => ({
          sha: id,
          commit: { message: ('#' + (start + i) + '#').padEnd(length(start + i), '.') },
        }));
        const next = start + perPage < total;
        return Response.json(
          {
            base_commit: { sha: base },
            merge_base_commit: { sha: base },
            status: 'ahead',
            ahead_by: total,
            behind_by: 0,
            total_commits: total,
            commits,
            ...(start === 0
              ? { files: [{ filename: 'index.js', patch: '+change'.padEnd(patchBytes, '.') }] }
              : {}),
          },
          next
            ? {
                headers: {
                  link: `<https://api.github.com/repos/fixture/orbit${path}?per_page=${perPage}&page=${page + 1}>; rel="next"`,
                },
              }
            : {},
        );
      },
    },
    readerLimits,
  );
  const compare = () =>
    collectExactComparison(
      'fixture/orbit',
      { sha: base, value: '1.0.0' },
      { sha, value: '2.0.0' },
      f.reader,
    );
  const sizes = () =>
    f.calls
      .filter((url) => url.includes('/compare/'))
      .map((url) => Number(new URL(url).searchParams.get('per_page')));
  return { ...f, compare, sizes };
}

/** Every commit message of a `total`-commit comparison appears once, in order, in its text. */
function expectEveryCommit(text: string, total: number) {
  const seen = [...text.matchAll(/#(\d+)#/gu)].map((match) => Number(match[1]));
  expect(seen).toEqual(Array.from({ length: total }, (_, i) => i));
}

/** Room for comparisons of many light commits: the reader's other limits stay out of the way. */
const ROOMY = {
  maxRequests: 50,
  maxPages: 50,
  maxTotalBytes: 2_000_000,
  maxRetainedBytes: 2_000_000,
};
/** A file patch that leaves room on the first page for one light commit, but not for five. */
const HEAVY_PATCH = 48_800;

test('a compare page over the response cap is halved until it fits', async () => {
  // 100 commits of 1,000-byte messages overflow the 50,000-byte cap at 100 and 50 per page.
  const f = pagedComparison({ total: 100, messageBytes: 1_000 });
  const result = await f.compare();
  expect(result).toMatchObject({ status: 'available', reasons: [] });
  expectEveryCommit(result.sources[0].text, 100);
  expect(result.sources[0].text).toContain('+change');
  // Each page that fits is followed at the largest size its offset allows: 50 is tried again at
  // offset 50 and refused, so the rest of the list is read at 25.
  expect(f.sizes()).toEqual([100, 50, 25, 25, 50, 25, 25]);
  f.reader.close();
});

test('a compare page of one commit over the response cap still fails with budget', async () => {
  const f = pagedComparison({ total: 1, messageBytes: 60_000 });
  expect(await f.compare()).toMatchObject({ status: 'unavailable', reasons: ['budget'] });
  expect(f.sizes()).toEqual([100, 50, 25, 5, 1]);
  f.reader.close();
});

test('a first page whose file list alone overflows the cap ends in budget after one try per size', async () => {
  const f = pagedComparison({
    total: 300,
    messageBytes: 300,
    patchBytes: 60_000,
    readerLimits: ROOMY,
  });
  expect(await f.compare()).toMatchObject({ status: 'unavailable', reasons: ['budget'] });
  expect(f.sizes()).toEqual([100, 50, 25, 5, 1]);
  f.reader.close();
});

test('a compare retry is refused unsent once the request share is spent', async () => {
  const f = pagedComparison({ total: 100, messageBytes: 1_000, readerLimits: { maxRequests: 1 } });
  expect(await f.compare()).toMatchObject({ status: 'unavailable', reasons: ['budget'] });
  // The oversized first page was the one request the share allowed; the retry never left.
  expect(f.sizes()).toEqual([100]);
  expect(f.reader.stopLimit?.()).toBe('maxRequests');
  f.reader.close();
});

test('a comparison whose first page fits only one commit climbs back to full pages', async () => {
  const f = pagedComparison({
    total: 300,
    messageBytes: 300,
    patchBytes: HEAVY_PATCH,
    readerLimits: ROOMY,
  });
  const result = await f.compare();
  expect(result).toMatchObject({ status: 'available', reasons: [] });
  expectEveryCommit(result.sources[0].text, 300);
  // Four refusals, then 1 until offset 5, 5 until 25, one page each of 25 and 50, then 100s.
  expect(f.sizes()).toEqual([100, 50, 25, 5, 1, 1, 1, 1, 1, 5, 5, 5, 5, 25, 50, 100, 100]);
  expect(f.calls).toHaveLength(17);
  f.reader.close();
});

test.each([1, 99, 300, 1_000])(
  'a %i-commit comparison with a heavy first page costs one ladder, one climb, then full pages',
  async (total) => {
    const f = pagedComparison({
      total,
      messageBytes: 300,
      patchBytes: HEAVY_PATCH,
      readerLimits: ROOMY,
    });
    const result = await f.compare();
    expect(result).toMatchObject({ status: 'available', reasons: [] });
    expectEveryCommit(result.sources[0].text, total);
    // The refusals down the ladder, the pages that climb from 1 back to the top size (each step
    // takes at most its ratio in pages), and then full pages for the rest of the list.
    const ladder = COMPARE_PAGE_SIZES.length - 1;
    const climb = COMPARE_PAGE_SIZES.slice(1).reduce(
      (pages, size, i) => pages + COMPARE_PAGE_SIZES[i] / size,
      0,
    );
    const full = Math.ceil(total / COMPARE_PAGE_SIZES[0]);
    expect(f.calls.length).toBeLessThanOrEqual(ladder + climb + full);
    f.reader.close();
  },
);

test('a heavy page partway through the list is halved there and the list climbs back', async () => {
  // Commit 150 is heavy: the page from 100 at size 100 overflows, 50 fits on both sides of it.
  const f = pagedComparison({
    total: 300,
    messageBytes: (i) => (i === 150 ? 20_000 : 300),
    readerLimits: ROOMY,
  });
  const result = await f.compare();
  expect(result).toMatchObject({ status: 'available', reasons: [] });
  expectEveryCommit(result.sources[0].text, 300);
  expect(f.sizes()).toEqual([100, 100, 50, 50, 100]);
  f.reader.close();
});

test('a compare page short of its size that still claims a next page is a conflict', async () => {
  const f = pagedComparison({ total: 300, messageBytes: 300, short: true, readerLimits: ROOMY });
  const result = await f.compare();
  expect(result.status).toBe('partial');
  expect(result.reasons).toContain('conflict');
  // The commits of the short page are kept, and no further page is requested.
  expect(result.sources[0].text).toContain('#98#');
  expect(f.sizes()).toEqual([100]);
  f.reader.close();
});

test('package tag candidates stay within the count the upstream byte base assumes (#467)', () => {
  const root = packageTags(target, { repository: 'fixture/orbit', directory: '' });
  const component = packageTags(target, {
    repository: 'fixture/orbit',
    directory: 'packages/orbit',
  });
  expect(root).toEqual(['v2.0.0', '2.0.0']);
  expect(component).toEqual(['orbit@2.0.0']);
  expect(root.length).toBeLessThanOrEqual(UPSTREAM_TAG_CANDIDATES);
  expect(component.length).toBeLessThanOrEqual(UPSTREAM_TAG_CANDIDATES);
});

describe('settling tag existence pairs answers by candidate, never by position', () => {
  const v = { repository: 'fixture/orbit', tag: 'v2.0.0' },
    bare = { repository: 'fixture/orbit', tag: '2.0.0' };
  const key = (c: TagCandidate) => JSON.stringify([c.repository.toLowerCase(), c.tag]);
  async function settle(answer: (asked: readonly TagCandidate[]) => TagAnswer[]) {
    const existence: TagExistenceMap = new Map();
    const { reader, calls } = setup({}, {}, { existence });
    const asked: TagCandidate[][] = [];
    const fake = {
      ...reader,
      tagExistence: async (candidates: readonly TagCandidate[]) => {
        asked.push([...candidates]);
        return answer(candidates);
      },
    };
    await settleTagExistence(fake, [v, bare]);
    return { existence, fake, calls, asked };
  }

  test('reordered answers land on the candidates they name', async () => {
    const { existence, fake, calls, asked } = await settle(() => [
      { candidate: bare, answer: 'present' },
      { candidate: v, answer: 'absent' },
    ]);
    expect(asked).toEqual([[v, bare]]);
    expect(existence.get(key(v))).toBe('absent');
    expect(existence.get(key(bare))).toBe('present');
    // The present tag is still proved over REST; only the absent one is settled without a request.
    expect(await resolveUpstreamRef('fixture/orbit', 'tags/2.0.0', fake)).toMatchObject({
      status: 'unavailable',
      reason: 'missing',
    });
    expect(calls).toEqual(['https://api.github.com/repos/fixture/orbit/git/ref/tags/2.0.0']);
    expect(await resolveUpstreamRef('fixture/orbit', 'tags/v2.0.0', fake)).toMatchObject({
      status: 'unavailable',
      reason: 'missing',
    });
    expect(calls).toHaveLength(1);
    fake.close();
  });

  test('a short answer list leaves the unanswered candidate unknown, not another’s absent', async () => {
    const { existence, fake } = await settle(() => [{ candidate: bare, answer: 'absent' }]);
    expect(existence.get(key(v))).toBe('unknown');
    expect(existence.get(key(bare))).toBe('absent');
    fake.close();
  });

  test('answers for candidates not asked about are ignored, and disagreeing answers are unknown', async () => {
    const { existence, fake } = await settle(() => [
      { candidate: { repository: 'fixture/other', tag: 'v2.0.0' }, answer: 'absent' },
      { candidate: v, answer: 'absent' },
      { candidate: v, answer: 'present' },
    ]);
    expect([...existence]).toEqual([
      [key(v), 'unknown'],
      [key(bare), 'unknown'],
    ]);
    fake.close();
  });

  test('a candidate already answered for the run is not asked again', async () => {
    const existence: TagExistenceMap = new Map([[key(v), 'present']]);
    const { reader } = setup({}, {}, { existence });
    const asked: TagCandidate[][] = [];
    await settleTagExistence(
      {
        ...reader,
        tagExistence: async (candidates) => {
          asked.push([...candidates]);
          // An answer for the candidate the run already answered must not overwrite it.
          return [{ candidate: v, answer: 'absent' }];
        },
      },
      [v, bare],
    );
    expect(asked).toEqual([[bare]]);
    expect(existence.get(key(v))).toBe('present');
    expect(existence.get(key(bare))).toBe('unknown');
    reader.close();
  });

  test('repository case is folded through the existence key; tag case is not', async () => {
    const existence: TagExistenceMap = new Map();
    const { reader, calls } = setup({}, {}, { existence });
    const upper = { repository: 'Fixture/Orbit', tag: 'v2.0.0' },
      other = { repository: 'Fixture/Orbit', tag: 'w2.0.0' };
    await settleTagExistence(
      {
        ...reader,
        // The reader names the repository in another case, and one tag in another case.
        tagExistence: async () => [
          { candidate: { repository: 'fixture/orbit', tag: 'v2.0.0' }, answer: 'absent' },
          { candidate: { repository: 'fixture/orbit', tag: 'W2.0.0' }, answer: 'absent' },
        ],
      },
      [upper, other],
    );
    expect([...existence]).toEqual([
      [JSON.stringify(['fixture/orbit', 'v2.0.0']), 'absent'],
      [JSON.stringify(['fixture/orbit', 'w2.0.0']), 'unknown'],
    ]);
    // A probe naming the repository in yet another case is settled with no request.
    expect(await resolveUpstreamRef('FIXTURE/orbit', 'tags/v2.0.0', reader)).toEqual({
      status: 'unavailable',
      reason: 'missing',
    });
    expect(calls).toEqual([]);
    reader.close();
  });
});

describe('package tag candidates', () => {
  test('metadata naming no supported repository has no candidates', () => {
    const { reader } = setup();
    for (const repository of [
      'https://gitlab.com/fixture/orbit',
      'not a url',
      { url: 'https://github.com/fixture/orbit?x=1' },
      undefined,
    ])
      expect(packageTagCandidates({ ...target, metadata: { repository } }, reader)).toEqual([]);
    // Two different GitHub repositories conflict, which the release stage skips as well.
    expect(
      packageTagCandidates(
        {
          ...target,
          metadata: {
            repository: 'https://github.com/fixture/orbit',
            project_urls: { Source: 'https://github.com/fixture/other' },
          },
        },
        reader,
      ),
    ).toEqual([]);
    expect(packageTagCandidates(target, reader)).toEqual([
      { repository: 'fixture/orbit', tag: 'v2.0.0' },
      { repository: 'fixture/orbit', tag: '2.0.0' },
    ]);
    reader.close();
  });

  test('an unexpected error while reading the metadata propagates', () => {
    const { reader } = setup();
    const metadata = Object.defineProperty({}, 'repository', {
      get() {
        throw new RangeError('a bug');
      },
    });
    expect(() => packageTagCandidates({ ...target, metadata }, reader)).toThrow('a bug');
    reader.close();
  });

  test('a TypeError that is not an unparseable URL propagates', () => {
    const { reader } = setup();
    const metadata = Object.defineProperty({}, 'repository', {
      get() {
        throw new TypeError('a bug');
      },
    });
    expect(() => packageTagCandidates({ ...target, metadata }, reader)).toThrow(
      new TypeError('a bug'),
    );
    reader.close();
  });
});
