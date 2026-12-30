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
import { researchCacheLimits } from '../budget.js';
import { limit, UPSTREAM_TAG_CANDIDATES } from '../limits.js';
import {
  collectTargetRelease,
  resolveUpstreamRef,
  collectExactComparison,
  collectPackageComparison,
  packageVersionTags,
  resolvePackageVersion,
  namesNoRepository,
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
test('a refused recheck of a package tag still discards its notes', async () => {
  // Only Actions rechecks fall back to the run's earlier answer.
  let reads = 0;
  const f = setup({
    '/git/ref/tags/v2.0.0': () =>
      ++reads > 1
        ? Response.json({}, { status: 429 })
        : Response.json({ ref: 'refs/tags/v2.0.0', object: { type: 'commit', sha } }),
  });
  const result = await collectTargetRelease(target, f.reader);
  expect(reads).toBe(2);
  expect(result.status).toBe('unavailable');
  expect(result.reasons).toContain('conflict');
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

describe('what each checked tag proved', () => {
  const tagRef = (object: object) => ({ ref: 'refs/tags/v2.0.0', object });
  const release = (override: object) => ({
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
  /** The tag's second read, after the release, leads somewhere else or is refused. */
  const recheck = (second: () => Response) => {
    let reads = 0;
    return {
      '/git/ref/tags/v2.0.0': () =>
        ++reads > 1 ? second() : Response.json(tagRef({ type: 'commit', sha })),
    };
  };
  const moved = () => Response.json(tagRef({ type: 'commit', sha: 'b'.repeat(40) }));
  const refused = (status: number, headers = {}) => Response.json({}, { status, headers });
  const manifest = '/contents/package.json';
  const missing = () => refused(404);
  const outcomes = async (
    overrides: Record<string, unknown>,
    readerLimits: Record<string, unknown> = {},
    deps: Partial<UpstreamDependencies> = {},
    wanted: Parameters<typeof collectTargetRelease>[0] = target,
  ) => {
    const f = setup(overrides, readerLimits, deps);
    const { tags } = await collectTargetRelease(wanted, f.reader);
    f.reader.close();
    return tags?.map(({ tag, outcome }) => [tag, outcome]);
  };

  test('notes, and no tag for a tag GitHub answers 404 for', async () => {
    expect(await outcomes({})).toEqual([['v2.0.0', 'notes']]);
    expect(await outcomes({ '/git/ref/tags/v2.0.0': missing })).toEqual([
      ['v2.0.0', 'no_tag'],
      ['2.0.0', 'no_tag'],
    ]);
  });

  test.each([
    ['a manifest GitHub answers 404 for', { [manifest]: missing }],
    ['a manifest without a name', { [manifest]: file({ version: '2.0.0' }) }],
    ['a manifest without a version', { [manifest]: file({ name: 'orbit' }) }],
    ['another name', { [manifest]: file({ name: 'comet', version: '2.0.0' }) }],
    ['another version', { [manifest]: file({ name: 'orbit', version: '1.9.0' }) }],
  ])('%s is another package', async (_, overrides) => {
    expect((await outcomes(overrides))?.[0]).toEqual(['v2.0.0', 'other_package']);
  });

  test('a Python project without a fixed version is another package', async () => {
    const text = Buffer.from('[project]\nname = "orbit"\ndynamic = ["version"]\n');
    const pyproject = {
      type: 'file',
      encoding: 'base64',
      content: text.toString('base64'),
      sha: createHash('sha1')
        .update('blob ' + text.length + '\0')
        .update(text)
        .digest('hex'),
    };
    const uv = {
      ...target,
      ecosystem: 'uv' as const,
      metadata: { project_urls: { Source: 'https://github.com/fixture/orbit' } },
    };
    expect((await outcomes({ '/contents/pyproject.toml': pyproject }, {}, {}, uv))?.[0]).toEqual([
      'v2.0.0',
      'other_package',
    ]);
  });

  test.each([
    ['a release GitHub answers 404 for', { '/releases/tags/v2.0.0': missing }],
    ['a draft', release({ draft: true })],
    ['a release with an empty body', release({ body: '' })],
    ['a release with a blank body', release({ body: ' \n' })],
    ['a release with a null body', release({ body: null })],
  ])('%s has no notes, after the tag is read again', async (_, overrides) => {
    expect((await outcomes(overrides))?.[0]).toEqual(['v2.0.0', 'no_notes']);
    for (const second of [moved, () => refused(500), missing])
      expect((await outcomes({ ...overrides, ...recheck(second) }))?.[0]).toEqual([
        'v2.0.0',
        'failed',
      ]);
  });

  test('the reasons of a missing release stay the same when its tag moved', async () => {
    const f = setup({ '/releases/tags/v2.0.0': missing, ...recheck(moved) });
    const result = await collectTargetRelease(target, f.reader);
    expect(result).toMatchObject({ status: 'unavailable', reasons: ['missing'], sources: [] });
    f.reader.close();
  });

  const reads: [string, string][] = [
    ['tag', '/git/ref/tags/v2.0.0'],
    ['manifest', manifest],
    ['release', '/releases/tags/v2.0.0'],
  ];
  const refusals: [string, () => unknown][] = [
    ['a server error', () => refused(500)],
    ['a rate limit', () => refused(429)],
    ['a refused permission', () => refused(401)],
    ['a redirect', () => refused(301)],
    ['a body that is not JSON', () => new Response('<html>')],
    ['unexpected JSON', () => ({ surprise: true })],
    [
      'a response too large to read',
      () => ({ ...release({ body: 'x'.repeat(limits.maxResponseBytes) }) }),
    ],
  ];
  test.each(
    reads.flatMap(([read, path]) =>
      refusals.map(([what, answer]): [string, string, string, () => unknown] => [
        what,
        read,
        path,
        answer,
      ]),
    ),
  )('%s for the %s read is failed', async (_, __, path, answer) => {
    expect((await outcomes({ [path]: answer }))?.[0]).toEqual(['v2.0.0', 'failed']);
  });

  test.each(reads)('a timeout of the %s read is failed', async (_, path) => {
    const timedOut = () => {
      throw new DOMException('timed out', 'TimeoutError');
    };
    expect((await outcomes({ [path]: timedOut }))?.[0]).toEqual(['v2.0.0', 'failed']);
  });

  test.each([
    ['tag', 1],
    ['manifest', 2],
    ['release', 3],
    ['tag again', 4],
  ])('a spent budget at the %s read is failed', async (_, maxRequests) => {
    expect((await outcomes({}, { maxRequests }))?.[0]).toEqual(['v2.0.0', 'failed']);
  });

  test.each([
    [
      'a 404 for the object behind an annotated tag',
      { '/git/ref/tags/v2.0.0': tagRef({ type: 'tag', sha }) },
    ],
    ['a manifest that does not match its hash', { [manifest]: { ...file({}), sha } }],
    [
      'a manifest that is not JSON',
      {
        [manifest]: {
          type: 'file',
          encoding: 'base64',
          content: Buffer.from('{').toString('base64'),
          sha: createHash('sha1').update('blob 1\0{').digest('hex'),
        },
      },
    ],
    [
      'a manifest too large for GitHub to return',
      { [manifest]: { type: 'file', encoding: 'none' } },
    ],
    ['a release for another tag', release({ tag_name: 'v9.0.0' })],
    [
      'a release at another address',
      release({ html_url: 'https://github.com/a/b/releases/tag/x' }),
    ],
    ['a published release without a date', release({ published_at: null })],
    ['a release whose body is not text', release({ body: 7 })],
    ['a moved tag', recheck(moved)],
  ])('%s is failed', async (_, overrides) => {
    expect((await outcomes(overrides))?.[0]).toEqual(['v2.0.0', 'failed']);
  });

  test('a tag past the candidate cap is failed, not absent', async () => {
    expect(await outcomes({ '/git/ref/tags/v2.0.0': missing }, { maxTagCandidates: 1 })).toEqual([
      ['v2.0.0', 'no_tag'],
      ['2.0.0', 'failed'],
    ]);
  });

  test('a batched absent answer is no tag only in a repository just read as public', async () => {
    const existence = (): TagExistenceMap =>
      new Map(['v2.0.0', '2.0.0'].map((tag) => [JSON.stringify(['fixture/orbit', tag]), 'absent']));
    expect(await outcomes({}, {}, { existence: existence() })).toEqual([
      ['v2.0.0', 'no_tag'],
      ['2.0.0', 'no_tag'],
    ]);
    for (const repository of [missing, { full_name: 'fixture/orbit', private: true }])
      expect(await outcomes({ '': repository }, {}, { existence: existence() })).toEqual([]);
  });

  test('every tag keeps its own outcome', async () => {
    const bare = 'b'.repeat(40);
    const both = {
      '/git/ref/tags/2.0.0': { ref: 'refs/tags/2.0.0', object: { type: 'commit', sha: bare } },
    };
    expect(await outcomes({ ...both, '/git/ref/tags/v2.0.0': () => refused(500) })).toEqual([
      ['v2.0.0', 'failed'],
      ['2.0.0', 'no_notes'],
    ]);
  });

  test('a version is resolved with the outcome of every tag it read', async () => {
    const repo = { repository: 'fixture/orbit', directory: '' };
    const read = async (overrides: Record<string, unknown>) => {
      const f = setup(overrides);
      const { proven, tags } = await packageVersionTags(target, repo, f.reader);
      f.reader.close();
      return [proven?.ref ?? null, tags.map((t) => t.outcome)];
    };
    expect(await read({})).toEqual(['v2.0.0', ['proven']]);
    expect(await read({ '/git/ref/tags/v2.0.0': missing })).toEqual([null, ['no_tag', 'no_tag']]);
    expect(await read({ [manifest]: missing })).toEqual([null, ['other_package', 'no_tag']]);
    expect(await read(recheck(moved))).toEqual([null, ['failed', 'no_tag']]);
    expect(await read({ '/git/ref/tags/v2.0.0': () => refused(500) })).toEqual([
      null,
      ['failed', 'no_tag'],
    ]);
  });
});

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
test('a package comparison longer than a page is read in full through id-based next links', async () => {
  const base = 'c'.repeat(40),
    path = '/compare/' + base + '...' + sha,
    total = 101;
  const f = setup({
    '': { id: 101, full_name: 'fixture/orbit', private: false },
    '/git/ref/tags/v1.0.0': { ref: 'refs/tags/v1.0.0', object: { type: 'commit', sha: base } },
    '/contents/package.json': (url: string) =>
      file({
        name: 'orbit',
        version: new URL(url).searchParams.get('ref') === base ? '1.0.0' : '2.0.0',
      }),
    [path]: (url: string) => {
      const first = new URL(url).searchParams.get('page') === '1';
      const shas = Array.from({ length: total }, (_, i) =>
        i === total - 1 ? sha : String(i).padStart(40, 'd'),
      );
      return Response.json(
        {
          base_commit: { sha: base },
          merge_base_commit: { sha: base },
          status: 'ahead',
          ahead_by: total,
          behind_by: 0,
          total_commits: total,
          commits: (first ? shas.slice(0, 100) : shas.slice(100)).map((id) => ({
            sha: id,
            commit: { message: 'Change' },
          })),
          ...(first ? { files: [{ filename: 'index.js', patch: '+change' }] } : {}),
        },
        first
          ? {
              headers: {
                link: `<https://api.github.com/repositories/101${path}?per_page=100&page=2>; rel="next"`,
              },
            }
          : {},
      );
    },
  });
  const result = await collectPackageComparison({ ...target, version: '1.0.0' }, target, f.reader);
  expect(result).toMatchObject({ status: 'available', reasons: [] });
  expect(f.calls.filter((url) => url.includes(path))).toHaveLength(2);
  f.reader.close();
});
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
    { cache: createResearchCache(researchCacheLimits()) },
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
  /** Each commit's parents, by its index; linear history (the base, then the commit before). */
  parents?: (index: number, shas: readonly string[]) => string[];
  /**
   * Overrides the comparison's status fields, for comparisons that are not forward, on every page
   * or by the offset a page starts at.
   */
  identity?: Record<string, unknown> | ((start: number) => Record<string, unknown>);
  /** More routes, such as the candidate checks a merge needs. */
  routes?: Record<string, unknown>;
  /** A page starting at this commit fails with a server error. */
  failAt?: number;
};

const compareBase = 'c'.repeat(40);
const comparePath = '/compare/' + compareBase + '...' + sha;
/** The SHA of commit `index` in a `total`-commit paged comparison; the last is the head. */
const commitSha = (index: number, total: number) =>
  index === total - 1 ? sha : String(index).padStart(40, 'd');
/** The message of commit `index`, `bytes` long, marked so its order can be read back. */
const commitMessage = (index: number, bytes: number) => ('#' + index + '#').padEnd(bytes, '.');

/**
 * A comparison served in whatever page size the reader asks for, with a next link while commits
 * remain, each commit's Git commit object, and the candidate checks `routes` adds. Forward unless
 * `identity` says otherwise.
 */
function pagedComparison({
  total,
  messageBytes,
  patchBytes = 10,
  short = false,
  readerLimits = {},
  parents = (i, shas) => [i === 0 ? compareBase : shas[i - 1]],
  identity = {},
  routes = {},
  failAt,
}: PagedComparison) {
  const base = compareBase,
    path = comparePath;
  const shas = Array.from({ length: total }, (_, i) => commitSha(i, total));
  const length = (i: number) => (typeof messageBytes === 'number' ? messageBytes : messageBytes(i));
  const objects = Object.fromEntries(
    shas.map((id, i) => [
      '/git/commits/' + id,
      { sha: id, message: commitMessage(i, length(i)), parents: parents(i, shas) },
    ]),
  );
  const f = setup(
    {
      ...objects,
      ...routes,
      [path]: (url: string) => {
        const params = new URL(url).searchParams;
        const perPage = Number(params.get('per_page'));
        const page = Number(params.get('page'));
        const start = (page - 1) * perPage;
        if (start === failAt) return Response.json({}, { status: 500 });
        const served = short && start === 0 ? perPage - 1 : perPage;
        const commits = shas.slice(start, start + served).map((id, i) => ({
          sha: id,
          commit: { message: commitMessage(start + i, length(start + i)) },
          parents: parents(start + i, shas).map((parent) => ({ sha: parent })),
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
            ...(typeof identity === 'function' ? identity(start) : identity),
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
  const route = (url: string) => new URL(url).pathname.replace('/repos/fixture/orbit', '');
  /** The page sizes the comparison itself was read at, in order. */
  const sizes = () =>
    f.calls
      .filter((url) => route(url) === path)
      .map((url) => Number(new URL(url).searchParams.get('per_page')));
  /** The candidate checks: comparisons other than the one collected. */
  const checks = () =>
    f.calls.filter((url) => route(url).startsWith('/compare/') && route(url) !== path).map(route);
  /** The Git commit objects read. */
  const objectReads = () =>
    f.calls.filter((url) => route(url).startsWith('/git/commits/')).map(route);
  return { ...f, compare, sizes, checks, objectReads, shas };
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
/** A file patch that alone overflows the 50,000-byte response cap. */
const OVERFLOWING_PATCH = 60_000;
/** The pages that read commits 1 to 299 of 300 after a first page of one commit. */
const CLIMB_FROM_ONE = [1, 1, 1, 1, 5, 5, 5, 5, 25, 50, 100, 100];

test('a compare page over the response cap is retried at one commit and climbs back', async () => {
  // 100 commits of 1,000-byte messages overflow the 50,000-byte cap at 100 and at 50 per page.
  // When commits share the overflow, page 1 at one commit costs more small pages than halving did
  // (open question 1), so the page count needs room.
  const f = pagedComparison({ total: 100, messageBytes: 1_000, readerLimits: ROOMY });
  const result = await f.compare();
  expect(result).toMatchObject({ status: 'available', reasons: [] });
  expectEveryCommit(result.sources[0].text, 100);
  expect(result.sources[0].text).toContain('+change');
  // Page 1 goes from the start size straight to one commit, never the sizes between. Each page that
  // fits is then followed at the largest size its offset allows: 50 is tried at offset 50 and
  // refused, so the rest of the list is read at 25.
  expect(f.sizes()).toEqual([100, 1, 1, 1, 1, 1, 5, 5, 5, 5, 25, 50, 25, 25]);
  f.reader.close();
});

test('a compare page of one commit over the response cap drops the file list and gives no source when its message alone is over the cap', async () => {
  const f = pagedComparison({ total: 1, messageBytes: 60_000 });
  const result = await f.compare();
  expect(result.status).toBe('unavailable');
  expect(result.reasons).toContain('budget');
  expect(result.sources).toEqual([]);
  // Page 1 at the start size and at one commit, one files-free page past the end, and the head's
  // commit object, which is over the cap too.
  expect(f.sizes()).toEqual([100, 1, 1]);
  expect(f.calls.map((url) => new URL(url).search)).toEqual([
    '?per_page=100&page=1',
    '?per_page=1&page=1',
    '?per_page=1&page=2',
    '',
  ]);
  expect(f.objectReads()).toEqual(['/git/commits/' + sha]);
  f.reader.close();
});

test('a first page whose file list alone overflows the cap keeps every commit message and drops only the file list', async () => {
  const f = pagedComparison({
    total: 300,
    messageBytes: 300,
    patchBytes: OVERFLOWING_PATCH,
    readerLimits: ROOMY,
  });
  const result = await f.compare();
  // Never complete, and `budget` for our cap rather than `truncated` for GitHub's.
  expect(result).toMatchObject({ status: 'partial', reasons: ['budget'] });
  const text = result.sources[0].text;
  expectEveryCommit(text, 300);
  expect(text).not.toContain('+change');
  expect(text).not.toContain('Complete bounded comparison');
  expect(text).toContain('changed-file list was not read');
  // Page 1 at the start size and at one commit, then the pages today's ladder reads after a first
  // page of one commit, and the first commit's object.
  expect(f.sizes()).toEqual([100, 1, ...CLIMB_FROM_ONE]);
  expect(f.objectReads()).toEqual(['/git/commits/' + f.shas[0]]);
  expect(f.checks()).toEqual([]);
  expect(f.calls).toHaveLength(2 + CLIMB_FROM_ONE.length + 1);
  // The file list has an attempt of its own.
  expect(result.attempts).toEqual([
    expect.objectContaining({ target: '1.0.0...2.0.0', outcome: 'available', reasons: ['budget'] }),
    {
      stage: 'compare',
      target: '1.0.0...2.0.0 changed files',
      url: 'https://github.com/fixture/orbit/compare/' + compareBase + '...' + sha,
      outcome: 'unavailable',
      reasons: ['budget'],
      range: { from: '1.0.0', to: '2.0.0' },
    },
  ]);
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

test('a comparison whose first page fits only one commit keeps its file list and climbs back to full pages', async () => {
  const f = pagedComparison({
    total: 300,
    messageBytes: 300,
    patchBytes: HEAVY_PATCH,
    readerLimits: ROOMY,
  });
  const result = await f.compare();
  expect(result).toMatchObject({ status: 'available', reasons: [] });
  expectEveryCommit(result.sources[0].text, 300);
  expect(result.sources[0].text).toContain('+change');
  expect(result.attempts).toHaveLength(1);
  // One refusal, then 1 until offset 5, 5 until 25, one page each of 25 and 50, then 100s.
  expect(f.sizes()).toEqual([100, 1, ...CLIMB_FROM_ONE]);
  expect(f.calls).toHaveLength(14);
  f.reader.close();
});

test.each([1, 99, 300, 1_000])(
  'a %i-commit comparison with a heavy first page costs one refused page 1, one climb, then full pages',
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
    // Page 1 read twice, at the start size (refused) and at one commit, which starts the climb from
    // 1 back to the top size (each step takes at most its ratio in pages), then full pages.
    const refused = 1;
    const climb = COMPARE_PAGE_SIZES.slice(1).reduce(
      (pages, size, i) => pages + COMPARE_PAGE_SIZES[i] / size,
      0,
    );
    const full = Math.ceil(total / COMPARE_PAGE_SIZES[0]);
    expect(f.calls.length).toBeLessThanOrEqual(refused + climb + full);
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

describe('a comparison whose first page does not fit at one commit (#472)', () => {
  /** A merge commit outside the range, reachable from the base. */
  const outside = 'f'.repeat(40);
  /** A check's answer: the comparison of the merge base with a candidate, page 2 of one commit. */
  const check = (status: unknown, base = compareBase) => ({
    base_commit: { sha: base },
    merge_base_commit: { sha: base },
    status,
    ahead_by: 0,
    behind_by: 0,
    total_commits: 0,
    commits: [],
  });
  const checkRoute = (candidate: string) => '/compare/' + compareBase + '...' + candidate;
  /**
   * Three commits whose second merges `outside` (first parent) with the first commit: two
   * candidates, the reachable one first.
   */
  const merged = (routes: Record<string, unknown>, identity: Record<string, unknown> = {}) =>
    pagedComparison({
      total: 3,
      messageBytes: 300,
      patchBytes: OVERFLOWING_PATCH,
      parents: (i, shas) => (i === 0 ? [compareBase] : i === 1 ? [outside, shas[0]] : [shas[1]]),
      routes,
      identity,
    });

  test('the first commit in linear history is read from its Git commit object, first, with no check', async () => {
    const f = pagedComparison({ total: 3, messageBytes: 300, patchBytes: OVERFLOWING_PATCH });
    const result = await f.compare();
    expect(result).toMatchObject({ status: 'partial', reasons: ['budget'] });
    expectEveryCommit(result.sources[0].text, 3);
    expect(f.checks()).toEqual([]);
    // The Git commit object, never the commit route, which carries its files.
    expect(f.objectReads()).toEqual(['/git/commits/' + f.shas[0]]);
    expect(
      f.calls.some((url) => url.includes('/commits/' + f.shas[0]) && !url.includes('/git/')),
    ).toBe(false);
    f.reader.close();
  });

  test('several candidates are checked in order against the merge base until one is in the range', async () => {
    const f = merged({
      [checkRoute(outside)]: check('behind'),
      [checkRoute('0'.padStart(40, 'd'))]: check('ahead'),
    });
    const result = await f.compare();
    expect(result).toMatchObject({ status: 'partial', reasons: ['budget'] });
    expectEveryCommit(result.sources[0].text, 3);
    expect(f.checks()).toEqual([checkRoute(outside), checkRoute(f.shas[0])]);
    expect(f.calls.filter((url) => url.includes(checkRoute(outside)))).toEqual([
      'https://api.github.com/repos/fixture/orbit' + checkRoute(outside) + '?per_page=1&page=2',
    ]);
    // Only the candidate in the range has its commit object read.
    expect(f.objectReads()).toEqual(['/git/commits/' + f.shas[0]]);
    f.reader.close();
  });

  test('a candidate that forked before the base answers diverged and is in the range', async () => {
    const f = merged({
      [checkRoute(outside)]: check('identical'),
      [checkRoute('0'.padStart(40, 'd'))]: check('diverged'),
    });
    const result = await f.compare();
    expect(result).toMatchObject({ status: 'partial', reasons: ['budget'] });
    expectEveryCommit(result.sources[0].text, 3);
    expect(f.objectReads()).toEqual(['/git/commits/' + f.shas[0]]);
    f.reader.close();
  });

  test.each([
    ['malformed', check('unknown-status')],
    ['conflict', check('ahead', 'e'.repeat(40))],
    ['conflict', check('behind')],
  ])(
    'a check that cannot place the first commit leaves it unread with %s and keeps the others',
    async (reason, answer) => {
      const f = merged({
        [checkRoute(outside)]: answer,
        [checkRoute('0'.padStart(40, 'd'))]: answer,
      });
      const result = await f.compare();
      expect(result.status).toBe('partial');
      expect(result.reasons).toEqual(expect.arrayContaining(['budget', 'truncated', reason]));
      const text = result.sources[0].text;
      expect([...text.matchAll(/#(\d+)#/gu)].map((match) => match[1])).toEqual(['1', '2']);
      expect(text).toContain("One commit's message is missing");
      expect(f.objectReads()).toEqual([]);
      f.reader.close();
    },
  );

  test('a comparison that is not forward skips the checks and records the first commit missing', async () => {
    // GitHub documents the commit list as git log BASE..HEAD: with several merge bases, a check
    // against the one merge base it reports could place the wrong commit (open question 6).
    const mergeBase = 'e'.repeat(40);
    const f = merged(
      { [checkRoute(outside)]: check('behind'), [checkRoute(mergeBase)]: check('ahead') },
      {
        status: 'diverged',
        behind_by: 2,
        merge_base_commit: { sha: mergeBase },
      },
    );
    const result = await f.compare();
    expect(result.status).toBe('partial');
    expect(result.reasons).toEqual(expect.arrayContaining(['budget', 'truncated', 'unsupported']));
    expect(f.checks()).toEqual([]);
    expect(f.objectReads()).toEqual([]);
    expect(result.sources[0].text).toContain('#1#');
    f.reader.close();
  });

  test('a comparison that is not forward still reads its one candidate', async () => {
    const f = pagedComparison({
      total: 3,
      messageBytes: 300,
      patchBytes: OVERFLOWING_PATCH,
      identity: { status: 'diverged', behind_by: 1 },
    });
    const result = await f.compare();
    expect(result.status).toBe('partial');
    expect(result.reasons).not.toContain('truncated');
    expectEveryCommit(result.sources[0].text, 3);
    expect(f.objectReads()).toEqual(['/git/commits/' + f.shas[0]]);
    f.reader.close();
  });

  test('pages that disagree on the merge base are a conflict, and no first commit is looked for', async () => {
    const f = pagedComparison({
      total: 3,
      messageBytes: 300,
      patchBytes: OVERFLOWING_PATCH,
      identity: (start) => (start === 2 ? { merge_base_commit: { sha: 'e'.repeat(40) } } : {}),
    });
    const result = await f.compare();
    expect(result.status).toBe('partial');
    expect(result.reasons).toEqual(expect.arrayContaining(['budget', 'conflict', 'truncated']));
    expect(f.objectReads()).toEqual([]);
    f.reader.close();
  });

  test.each([
    // Two refused page-1 reads and four files-free pages; the fifth is refused unsent.
    ['a spent share', { readerLimits: { ...ROOMY, maxRequests: 6 } }, ['budget', 'truncated']],
    // The fifth files-free page fails; the reader can still read, but nothing is looked for.
    ['a failed page', { readerLimits: ROOMY, failAt: 5 }, ['budget', 'truncated', 'unknown']],
  ])(
    '%s during the files-free pages keeps the commits read and looks for no first commit',
    async (_, options, reasons) => {
      const f = pagedComparison({
        total: 300,
        messageBytes: 300,
        patchBytes: OVERFLOWING_PATCH,
        ...options,
      });
      const result = await f.compare();
      expect(result.status).toBe('partial');
      expect([...result.reasons].sort()).toEqual(reasons);
      expect([...result.sources[0].text.matchAll(/#(\d+)#/gu)].map((match) => match[1])).toEqual([
        '1',
        '2',
        '3',
        '4',
      ]);
      // The note counts every missing message, not only the first commit's, ahead of the messages.
      const text = result.sources[0].text;
      expect(text).not.toContain("One commit's message is missing");
      expect(text.indexOf('296 of 300 commit messages are missing')).toBeGreaterThan(-1);
      expect(text.indexOf('296 of 300 commit messages are missing')).toBeLessThan(
        text.indexOf('#1#'),
      );
      expect(f.objectReads()).toEqual([]);
      expect(f.checks()).toEqual([]);
      f.reader.close();
    },
  );

  test('a share spent before the commit object read keeps every other commit and reports the stop', async () => {
    const f = pagedComparison({
      total: 3,
      messageBytes: 300,
      patchBytes: OVERFLOWING_PATCH,
      // Two refused page-1 reads and two files-free pages; the commit object is refused unsent.
      readerLimits: { maxRequests: 4 },
    });
    const result = await f.compare();
    expect(result.status).toBe('partial');
    expect([...result.reasons].sort()).toEqual(['budget', 'truncated']);
    const text = result.sources[0].text;
    expect([...text.matchAll(/#(\d+)#/gu)].map((match) => match[1])).toEqual(['1', '2']);
    expect(text.indexOf("One commit's message is missing")).toBeLessThan(text.indexOf('#1#'));
    expect(f.objectReads()).toEqual([]);
    expect(f.reader.stopLimit?.()).toBe('maxRequests');
    f.reader.close();
  });

  test('a downgrade with no commits reads no commit object and, with nothing attributable, is unavailable', async () => {
    const f = pagedComparison({
      total: 0,
      messageBytes: 300,
      patchBytes: OVERFLOWING_PATCH,
      identity: { status: 'behind', ahead_by: 0, behind_by: 2 },
    });
    const result = await f.compare();
    expect(result.status).toBe('unavailable');
    expect(result.reasons).toContain('budget');
    expect(result.sources).toEqual([]);
    expect(f.sizes()).toEqual([100, 1, 1]);
    expect(f.objectReads()).toEqual([]);
    f.reader.close();
  });

  test('a page 1 refused by the page count, not its size, is not retried and records no file-list attempt', async () => {
    const f = pagedComparison({
      total: 300,
      messageBytes: 300,
      patchBytes: OVERFLOWING_PATCH,
      readerLimits: { ...ROOMY, maxPages: 3 },
    });
    // Three earlier paged reads spend the reader's page count.
    for (const page of [1, 2, 3])
      await f.reader.read({
        kind: 'github',
        repository: 'fixture/orbit',
        resource: 'releases',
        page,
        perPage: 100,
      });
    const result = await f.compare();
    expect(result).toMatchObject({ status: 'unavailable', reasons: ['budget'] });
    expect(result.attempts).toHaveLength(1);
    expect(f.sizes()).toEqual([]);
    f.reader.close();
  });

  test('a first files-free page of one commit over the cap ends the comparison unavailable', async () => {
    const f = pagedComparison({
      total: 3,
      messageBytes: (i) => (i === 1 ? 60_000 : 300),
      patchBytes: OVERFLOWING_PATCH,
    });
    const result = await f.compare();
    expect(result).toMatchObject({ status: 'unavailable', reasons: ['budget'], sources: [] });
    expect(f.sizes()).toEqual([100, 1, 1]);
    expect(f.objectReads()).toEqual([]);
    f.reader.close();
  });
});

describe('how a comparison ended', () => {
  const end = async (paged: PagedComparison) => {
    const f = pagedComparison({ readerLimits: ROOMY, ...paged });
    const { comparison, status } = await f.compare();
    f.reader.close();
    return [comparison, status];
  };
  const three = { total: 3, messageBytes: 300 };
  const diverged = {
    status: 'diverged',
    behind_by: 2,
    merge_base_commit: { sha: 'e'.repeat(40) },
  };
  const files = (list: unknown[]) => ({
    ...three,
    identity: (start: number) => (start === 0 ? { files: list } : {}),
  });
  const patched = { filename: 'index.js', patch: '+change' };

  test('complete when nothing is missing', async () => {
    expect(await end(three)).toEqual(['complete', 'available']);
  });

  test.each<[string, PagedComparison]>([
    ['a file without a patch', files([{ filename: 'image.png' }, patched])],
    [
      'a file list at the cap',
      files(Array.from({ length: limit('github.compareMaxFiles') }, () => patched)),
    ],
    ['a head that does not descend from the base', { ...three, identity: diverged }],
    ['a file list too large to read', { ...three, patchBytes: OVERFLOWING_PATCH }],
  ])('%s alone is limited, and failed once anything is missing', async (_, paged) => {
    // The large file list needs room for this many files.
    const room = { ...ROOMY, maxResponseBytes: 50_000 };
    expect(await end({ ...paged, readerLimits: room })).toEqual(['limited', 'partial']);
    // The same cause beside a failed second page of a longer comparison.
    const longer = { ...paged, total: 150, readerLimits: room };
    const failAt = paged.patchBytes === OVERFLOWING_PATCH ? 1 : 100;
    expect((await end({ ...longer, failAt }))[0]).toBe('failed');
  });

  test.each<[string, PagedComparison]>([
    ['a missing page', { ...three, total: 150, failAt: 100 }],
    [
      'a later page refused by the page budget',
      { ...three, total: 150, readerLimits: { ...ROOMY, maxPages: 1 } },
    ],
    ['a missing commit message', { ...three, identity: { total_commits: 4, ahead_by: 4 } }],
    [
      'an unread first commit',
      {
        ...three,
        patchBytes: OVERFLOWING_PATCH,
        routes: { ['/git/commits/' + commitSha(0, 3)]: () => Response.json({}, { status: 500 }) },
      },
    ],
    ['another base', { ...three, identity: { base_commit: { sha } } }],
    ['a status that contradicts its counts', { ...three, identity: { behind_by: 1 } }],
    ['an unknown status', { ...three, identity: { status: 'sideways' } }],
    ['a diverged status without missing commits', { ...three, identity: { status: 'diverged' } }],
    [
      'pages that disagree on the status',
      {
        ...three,
        total: 150,
        identity: (start) => (start === 0 ? { status: 'diverged', behind_by: 2 } : {}),
      },
    ],
    ['a corrupt file entry', files([{ patch: '+change' }])],
    ['a patch that is not text', files([{ filename: 'index.js', patch: 7 }])],
    ['a list shorter than its count', { ...three, identity: { commits: [] } }],
    [
      'a list of the right length that does not end at the head',
      {
        ...three,
        identity: {
          commits: ['c', 'd', 'e'].map((letter) => ({
            sha: letter.repeat(40),
            commit: { message: 'Change' },
          })),
        },
      },
    ],
  ])('%s is failed', async (_, paged) => {
    expect((await end(paged))[0]).toBe('failed');
  });

  test('empty when every page was read and nothing is in it', async () => {
    const downgrade = { status: 'behind', ahead_by: 0, behind_by: 2, files: [] };
    expect((await end({ total: 0, messageBytes: 0, identity: downgrade }))[0]).toBe('empty');
    // With its file list unread, not every page was.
    expect(
      (
        await end({
          total: 0,
          messageBytes: 0,
          patchBytes: OVERFLOWING_PATCH,
          identity: { status: 'behind', ahead_by: 0, behind_by: 2 },
        })
      )[0],
    ).toBe('limited');
  });

  const base = 'c'.repeat(40);
  const compared = '/compare/' + base + '...' + sha;
  const comparison = (override: object = {}) => ({
    base_commit: { sha: base },
    merge_base_commit: { sha: base },
    status: 'ahead',
    ahead_by: 1,
    behind_by: 0,
    total_commits: 1,
    commits: [{ sha, commit: { message: 'Change' } }],
    files: [patched],
    ...override,
  });
  const noPatch = { files: [{ filename: 'image.png' }] };
  const oldTag = (object = base) => ({
    ref: 'refs/tags/v1.0.0',
    object: { type: 'commit', sha: object },
  });
  const manifest = (url: string) =>
    file({
      name: 'orbit',
      version: new URL(url).searchParams.get('ref') === base ? '1.0.0' : '2.0.0',
    });
  const refused = () => Response.json({}, { status: 500 });
  type Target = Parameters<typeof collectPackageComparison>[0];
  const old: Target = { ...target, version: '1.0.0' };
  const compare = async (overrides: Record<string, unknown>, from = old, to: Target = target) => {
    const f = setup({
      '/git/ref/tags/v1.0.0': oldTag(),
      '/contents/package.json': manifest,
      [compared]: comparison(),
      ...overrides,
    });
    const result = await collectPackageComparison(from, to, f.reader);
    f.reader.close();
    return { ...result, calls: f.calls };
  };
  const ended = async (...args: Parameters<typeof compare>) => (await compare(...args)).comparison;

  test('a package comparison keeps its comparison’s end', async () => {
    expect(await ended({})).toBe('complete');
    expect(await ended({ [compared]: comparison(noPatch) })).toBe('limited');
    expect(await ended({ [compared]: refused })).toBe('failed');
  });

  test('a tag that moves before the end makes even a limited comparison failed', async () => {
    for (const override of [{}, noPatch]) {
      let read = false;
      const result = await compare({
        '/git/ref/tags/v1.0.0': () => oldTag(read ? 'e'.repeat(40) : base),
        [compared]: () => {
          read = true;
          return comparison(override);
        },
      });
      expect(result.comparison).toBe('failed');
    }
  });

  const elsewhere = (repository: unknown): Target => ({ ...old, metadata: { repository } });
  test.each<[string, Target]>([
    ['an unchanged version', { ...old, version: '2.0.0' }],
    ['another repository', elsewhere('https://github.com/fixture/elsewhere')],
    [
      'another directory',
      elsewhere({ url: 'https://github.com/fixture/orbit', directory: 'packages/orbit' }),
    ],
    ['no repository', elsewhere(undefined)],
    ['a repository on another host', elsewhere('https://gitlab.com/fixture/orbit')],
    ['a repository that is not a URL', elsewhere('fixture')],
  ])('%s on the old side needs no comparison and reads nothing', async (_, from) => {
    const result = await compare({}, from);
    expect(result.comparison).toBe('unneeded');
    expect(result.calls).toEqual([]);
  });

  test('a target whose own repository is unusable is failed, not unneeded', async () => {
    expect(await ended({}, old, { ...target, metadata: {} })).toBe('failed');
  });

  test('another package in the same repository is failed, not unneeded', async () => {
    expect(await ended({}, { ...old, name: 'comet' })).toBe('failed');
  });

  test('an unproven target needs no comparison, unless a read of its tags failed', async () => {
    const missing = () => Response.json({}, { status: 404 });
    const unproven = await compare({ '/git/ref/tags/v2.0.0': missing });
    expect(unproven).toMatchObject({ comparison: 'unneeded', status: 'unavailable' });
    expect(unproven.tags?.map((t) => t.outcome)).toEqual(['no_tag', 'no_tag']);
    expect(unproven.calls.some((url) => url.includes('1.0.0'))).toBe(false);
    expect(await ended({ '/git/ref/tags/v2.0.0': refused })).toBe('failed');
  });

  test('an old version without a proven tag needs no comparison, unless a read failed', async () => {
    const missing = () => Response.json({}, { status: 404 });
    expect(await ended({ '/git/ref/tags/v1.0.0': missing })).toBe('unneeded');
    const other = file({ name: 'orbit', version: '2.0.0' });
    expect(await ended({ '/contents/package.json': other })).toBe('unneeded');
    expect(await ended({ '/git/ref/tags/v1.0.0': refused })).toBe('failed');
  });

  test('a failed old tag beside a proven one fails all but a complete comparison', async () => {
    const tags = {
      '/git/ref/tags/v1.0.0': refused,
      '/git/ref/tags/1.0.0': { ...oldTag(), ref: 'refs/tags/1.0.0' },
    };
    expect(await ended(tags)).toBe('complete');
    expect(await ended({ ...tags, [compared]: comparison(noPatch) })).toBe('failed');
  });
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
      absent: true,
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

  // npm documents both short forms, and tinybench 6.2.6 published the first one inside `url`.
  test.each<[string, unknown]>([
    ['owner/repo', 'fixture/orbit'],
    ['owner/repo inside url', { type: 'git', url: 'fixture/orbit' }],
    ['github:owner/repo', 'github:fixture/orbit'],
    ['github:owner/repo inside url', { url: 'github:Fixture/Orbit' }],
    ['owner/repo with a branch', 'fixture/orbit#main'],
    ['github:owner/repo with a tag range', 'github:fixture/orbit#semver:^2'],
  ])('npm short form %s names a GitHub repository', (_name, repository) => {
    const { reader } = setup();
    expect(packageTagCandidates({ ...target, metadata: { repository } }, reader)).toEqual([
      { repository: 'fixture/orbit', tag: 'v2.0.0' },
      { repository: 'fixture/orbit', tag: '2.0.0' },
    ]);
    reader.close();
  });

  test('a short form keeps the punctuation GitHub allows in names', () => {
    const { reader } = setup();
    const metadata = { repository: 'fix-ture/orbit_core.js' };
    expect(packageTagCandidates({ ...target, metadata }, reader)[0]).toEqual({
      repository: 'fix-ture/orbit_core.js',
      tag: 'v2.0.0',
    });
    reader.close();
  });

  // Each form is one a package published before 2026-12-29.
  test.each<[string, string]>([
    ['git://', 'git://github.com/fixture/orbit.git'],
    ['ssh://', 'ssh://git@github.com/fixture/orbit.git'],
    ['git+ssh://', 'git+ssh://git@github.com/fixture/orbit'],
    ['git@', 'git@github.com:fixture/orbit.git'],
    ['a branch', 'git+https://github.com/fixture/orbit.git#main'],
    ['a branch after a Git link', 'git@github.com:Fixture/Orbit.git#feat/x'],
    ['git+https:// with the user git', 'git+https://git@github.com/fixture/orbit.git'],
    ['https:// with the user git', 'https://git@github.com/fixture/orbit'],
    ['git+ssh:// with a colon', 'git+ssh://git@github.com:fixture/orbit.git'],
    ['ssh:// with a colon', 'ssh://git@github.com:fixture/orbit'],
    ['http://', 'http://github.com/fixture/orbit'],
    ['git+http://', 'git+http://github.com/fixture/orbit.git'],
  ])('npm link form %s reads what the plain link does', async (_name, link) => {
    const read = async (repository: unknown) => {
      const { calls, reader } = setup();
      const result = await collectTargetRelease({ ...target, metadata: { repository } }, reader);
      reader.close();
      return { calls, result };
    };
    const plain = await read({ url: 'https://github.com/fixture/orbit.git' });
    expect(plain.result.status).toBe('available');
    expect(await read({ url: link })).toEqual(plain);
    expect(await read(link)).toEqual(plain);
    // PyPI documents no such forms, so there they stay unread.
    const { reader } = setup();
    const metadata = { project_urls: { Source: link } };
    expect(packageTagCandidates({ ...target, ecosystem: 'uv', metadata }, reader)).toEqual([]);
    reader.close();
  });

  const candidates = (metadata: Record<string, unknown>) => {
    const { reader } = setup();
    const found = packageTagCandidates({ ...target, metadata }, reader);
    reader.close();
    return found;
  };
  test.each([
    'git+ssh://git:secret@github.com/fixture/orbit',
    'git+ssh://root@github.com/fixture/orbit',
    'root@github.com:fixture/orbit',
    'ssh://git@github.com:22/fixture/orbit',
    'ssh://git@github.com:22/orbit',
    'git+https://git:secret@github.com/fixture/orbit',
    'git+https://root@github.com/fixture/orbit',
    'https://git@github.com:443/fixture/orbit',
    'https://git@github.com:fixture/orbit',
    'https://git@github.com@example.com/fixture/orbit',
    'http://git@github.com/fixture/orbit',
    'http://github.com:80/fixture/orbit',
    'http://github.com.example/fixture/orbit',
    'http://github.com/evil/../fixture/orbit',
    'git+ssh://git@github.com:evil/../fixture/orbit',
    'fixture/..#main',
    '#fixture/orbit',
    'git://github.com:9418/fixture/orbit',
    'git://user@github.com/fixture/orbit',
    'git://github.com/fixture/orbit?ref=main',
    'git@github.com.example:fixture/orbit',
    'git://github.com.example/fixture/orbit',
    'git@example.com:github.com/fixture/orbit',
    'git@github.com:fixture/orbit/extra',
    'git@github.com:/fixture/orbit',
    'git@github.com:fixture/..',
    'https://github.com/\u212Aelvin/orbit',
    'git@github.com:fixture/\u212Ait',
    'github:o\u212A/orbit',
    'http\u017F://github.com/fixture/orbit',
    'git://github.com/../fixture',
    'git://github.com/evil/../fixture/orbit',
    'git@github.com:evil/../fixture/orbit',
    'https://github.com/evil/../fixture/orbit',
    'https://github.com/evil/%2e%2e/fixture/orbit',
    'https://github.com/evil\\..\\fixture/orbit',
    'https://github.com/fixture/..git',
    'https://github.com/fixture/.git',
    'https://github.com:443/fixture/orbit',
    'https://@github.com/fixture/orbit',
    'https://github.com/fixture/orbit?',
    'https://github.com/fixture/or\nbit',
    'https://github.com#@github.com/fixture/orbit',
    'https://user@github.com/fixture/orbit#main',
  ])('%j names no repository', (url) => {
    expect(candidates({ repository: { url } })).toEqual([]);
    expect(candidates({ repository: url })).toEqual([]);
  });

  test.each(['./packages/orbit/', './packages/orbit', 'packages/orbit/', 'packages/orbit'])(
    'the folder %j is packages/orbit',
    async (directory) => {
      const { calls, reader } = setup();
      const repository = { url: 'https://github.com/fixture/orbit', directory };
      const { repository: read } = await collectTargetRelease(
        { ...target, metadata: { repository } },
        reader,
      );
      reader.close();
      expect(read).toEqual({ repository: 'fixture/orbit', directory: 'packages/orbit' });
      expect(calls.length).toBeGreaterThan(0);
    },
  );
  test.each([
    '../orbit',
    './../orbit',
    '././packages/orbit',
    'packages/../orbit',
    '/packages/orbit',
    '/',
    '//',
    null,
    7,
  ])('the folder %j is refused, which is an answer', async (directory) => {
    const repository = { url: 'https://github.com/fixture/orbit', directory };
    expect(candidates({ repository })).toEqual([]);
    const { calls, reader } = setup();
    const result = await collectTargetRelease({ ...target, metadata: { repository } }, reader);
    reader.close();
    expect(result.unsourced).toBe(true);
    expect(calls).toEqual([]);
  });

  test.each([
    { repository: ' https://github.com/fixture/orbit\n' },
    { project_urls: { Source: ' https://github.com/fixture/orbit\n' } },
  ])('space around a web link is ignored: %j', (metadata) => {
    expect(candidates(metadata)).toHaveLength(2);
  });

  test('metadata alone names no repository only when its one link is unreadable', () => {
    const [github, gitlab] = ['https://github.com/fixture/a', 'https://gitlab.com/fixture/a'];
    expect(namesNoRepository({})).toBe(true);
    expect(namesNoRepository({ repository: gitlab })).toBe(true);
    expect(namesNoRepository({ repository: github })).toBe(false);
    // Two links that disagree are a failure, not an answer.
    expect(namesNoRepository({ repository: github, project_urls: { Source: gitlab } })).toBe(false);
  });

  test('one unreadable link is an answer, but not beside a different link', async () => {
    const unsourced = async (repository: unknown, Source?: string) => {
      const { calls, reader } = setup();
      const metadata = { repository, project_urls: { Source } };
      const result = await collectTargetRelease({ ...target, metadata }, reader);
      reader.close();
      expect(calls).toEqual([]);
      return result.unsourced ?? false;
    };
    const [github, gitlab] = ['https://github.com/fixture/a', 'https://gitlab.com/fixture/a'];
    expect(await unsourced(undefined)).toBe(true);
    expect(await unsourced(gitlab)).toBe(true);
    expect(await unsourced(gitlab, gitlab)).toBe(true);
    expect(await unsourced(gitlab, github)).toBe(false);
    expect(await unsourced(gitlab, 'https://gitlab.com/fixture/b')).toBe(false);
    expect(await unsourced(github, 'https://github.com/fixture/b')).toBe(false);
  });

  test.each([
    'gitlab:fixture/orbit',
    'gist:11081aaa281',
    'fixture',
    'fixture/orbit/extra',
    'fixture/..',
    '../fixture/orbit',
    './fixture',
    'fixture/orbit?x=1',
    'user@fixture/orbit',
    ' fixture/orbit',
    'fixture/orbit\n',
    '//fixture/orbit',
  ])('%j is not a short form of a GitHub repository', (repository) => {
    const { reader } = setup();
    for (const value of [repository, { url: repository }])
      expect(packageTagCandidates({ ...target, metadata: { repository: value } }, reader)).toEqual(
        [],
      );
    reader.close();
  });

  test('a short form is read only from the npm repository field', () => {
    const { reader } = setup();
    const metadata = { project_urls: { Source: 'fixture/orbit' } };
    expect(packageTagCandidates({ ...target, metadata }, reader)).toEqual([]);
    reader.close();
  });

  test('a short form and a full URL for the same repository do not conflict', () => {
    const { reader } = setup();
    const metadata = {
      repository: 'fixture/orbit',
      project_urls: { Source: 'https://github.com/fixture/orbit' },
    };
    expect(packageTagCandidates({ ...target, metadata }, reader)).toHaveLength(2);
    reader.close();
  });

  test('a short form still needs the full release proof', async () => {
    const short = { ...target, metadata: { repository: { type: 'git', url: 'fixture/orbit' } } };
    const { reader } = setup();
    expect(await collectTargetRelease(short, reader)).toMatchObject({
      status: 'available',
      repository: { repository: 'fixture/orbit' },
    });
    reader.close();
    const other = setup({ '/contents/package.json': file({ name: 'comet', version: '2.0.0' }) });
    expect(await collectTargetRelease(short, other.reader)).toMatchObject({
      status: 'unavailable',
      tags: [{ outcome: 'other_package' }, {}],
    });
    other.reader.close();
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
