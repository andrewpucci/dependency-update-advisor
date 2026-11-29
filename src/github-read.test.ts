import { expect, test, vi } from 'vite-plus/test';
import { createGithubReadSession, type GithubReadLimits } from './github-read.js';
import { blobContentBytes, limit, WORKFLOW_SESSION_READS } from './limits.js';
import { openEvidenceSession } from './collection.js';
import { atSettings } from '../tests/support/settings.js';

const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const repository = { id: 101, owner: 'example', name: 'consumer' };
const repo = { id: 101, full_name: 'example/consumer' };
const binding = {
  repository,
  workflow: { id: 301, path: '.github/workflows/ci.yml' },
  runId: 401,
  runAttempt: 1,
  pullNumber: 42,
  headRepository: repository,
  headSha: HEAD,
  baseRef: 'main',
  baseSha: BASE,
  mergeBaseSha: BASE,
  actorId: 201,
  conclusion: 'success',
  identity: [101, 301, 401, 1, 42, HEAD],
};
const limits: GithubReadLimits = {
  maxRequests: 1000,
  maxPages: 40,
  maxFiles: 4000,
  maxJsonEntries: 100000,
  maxResponseBytes: 1000000,
  maxFileBytes: 100000,
  maxTotalBytes: 10000000,
  maxRetainedBytes: 1000000,
  requestTimeoutMs: 1000,
  totalTimeoutMs: 10000,
};
function pr(changed_files = 0) {
  return {
    number: 42,
    state: 'open',
    merged: false,
    user: { id: 201, login: 'dependabot[bot]', type: 'Bot' },
    base: { ref: 'main', sha: BASE, repo },
    head: { sha: HEAD, repo },
    changed_files,
  };
}
function json(value: unknown, status = 200, headers: HeadersInit = {}) {
  return new Response(JSON.stringify(value), { status, headers });
}
function fixture(responses: Response[] = [json(pr())], overrides: Partial<GithubReadLimits> = {}) {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => {
    const response = responses.shift();
    if (!response) throw new Error('unexpected request');
    return response;
  });
  return {
    input: { binding: structuredClone(binding), limits: { ...limits, ...overrides } },
    fetch,
    dependencies: { fetch, now: () => 0 },
  };
}
async function ready(f: ReturnType<typeof fixture>) {
  const result = await createGithubReadSession(f.input, f.dependencies);
  expect(result.kind).toBe('ready');
  if (result.kind !== 'ready') throw new Error('expected ready session');
  return result.session;
}

test('creates a detached bound snapshot with fixed-origin GET and manual redirects', async () => {
  const f = fixture();
  const result = await createGithubReadSession(f.input, f.dependencies);
  expect(result).toMatchObject({ kind: 'ready', binding });
  expect(f.fetch).toHaveBeenCalledExactlyOnceWith(
    'https://api.github.com/repos/example/consumer/pulls/42',
    expect.objectContaining({ method: 'GET', redirect: 'manual', signal: expect.any(AbortSignal) }),
  );
  f.input.binding.repository.owner = 'attacker';
  if (result.kind !== 'ready') throw new Error('expected session');
  expect(result.binding.repository.owner).toBe('example');
  result.session.close();
});

test.each(Object.keys(limits))('requires valid caller limit %s before dispatch', async (key) => {
  for (const value of [undefined, 0, -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    const f = fixture();
    Object.assign(f.input.limits, { [key]: value });
    expect(await createGithubReadSession(f.input, f.dependencies)).toEqual({ kind: 'invalid' });
    expect(f.fetch).not.toHaveBeenCalled();
  }
});

test.each([302, 404, 403, 429, 500])('maps status %s to safe fixed provenance', async (status) => {
  const f = fixture([json({ message: 'synthetic-private' }, status)]);
  const result = await createGithubReadSession(f.input, f.dependencies);
  expect(result).toEqual({
    kind: 'unavailable',
    reason: status === 429 ? 'rate_limit' : status === 404 ? 'missing' : 'unknown',
  });
});

test.each([
  [404, {}, 'missing'],
  [403, { 'x-ratelimit-remaining': '0' }, 'rate_limit'],
  [200, {}, 'malformed'],
])('classifies a bodiless %s response by its status', async (status, headers, reason) => {
  const f = fixture([new Response(null, { status, headers })]);
  expect(await createGithubReadSession(f.input, f.dependencies)).toEqual({
    kind: 'unavailable',
    reason,
  });
});

test('enforces streamed bytes even with a false Content-Length and cancels the stream', async () => {
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(new Uint8Array(101));
    },
    cancel() {
      cancelled = true;
    },
  });
  const f = fixture([new Response(stream, { headers: { 'content-length': '1' } })], {
    maxResponseBytes: 100,
  });
  expect(await createGithubReadSession(f.input, f.dependencies)).toEqual({
    kind: 'unavailable',
    reason: 'budget',
  });
  expect(cancelled).toBe(true);
});

test('aborts an in-flight request at its deadline and rejects late success', async () => {
  vi.useFakeTimers();
  try {
    let signal: AbortSignal | undefined;
    let resolve: (response: Response) => void = () => {};
    const fetch = vi.fn(async (_url: string, init: RequestInit) => {
      signal = init.signal!;
      return new Promise<Response>((done) => {
        resolve = done;
      });
    });
    const pending = createGithubReadSession({ binding, limits }, { fetch, now: () => 0 });
    await vi.advanceTimersByTimeAsync(limits.requestTimeoutMs);
    expect(await pending).toEqual({ kind: 'unavailable', reason: 'timeout' });
    expect(signal?.aborted).toBe(true);
    let cancelled = false;
    resolve(
      new Response(
        new ReadableStream({
          cancel() {
            cancelled = true;
          },
        }),
      ),
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(cancelled).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

test('requires a comparison only for observed base movement', async () => {
  const current = pr();
  current.base.sha = 'c'.repeat(40);
  const f = fixture([
    json(current),
    json({ base_commit: { sha: current.base.sha }, merge_base_commit: { sha: BASE } }),
  ]);
  const session = await ready(f);
  expect(f.fetch.mock.calls.map(([url]) => url)).toEqual([
    'https://api.github.com/repos/example/consumer/pulls/42',
    `https://api.github.com/repos/example/consumer/compare/${current.base.sha}...${HEAD}?per_page=1&page=2`,
  ]);
  session.close();
});

test('reads the merge base from the comparison page without file patches', async () => {
  const current = pr();
  current.base.sha = 'c'.repeat(40);
  const shas = { base_commit: { sha: current.base.sha }, merge_base_commit: { sha: BASE } };
  // GitHub lists changed files, with patches, only on the first comparison page.
  const files = Array.from({ length: 50 }, (_, i) => ({
    filename: `f${i}`,
    patch: 'x'.repeat(200),
  }));
  const f = fixture([], { maxResponseBytes: 2000 });
  f.fetch.mockImplementation(async (url: string) =>
    url.includes('/compare/')
      ? json(url.endsWith('?per_page=1&page=2') ? shas : { ...shas, files })
      : json(current),
  );
  const result = await createGithubReadSession(f.input, f.dependencies);
  expect(result.kind).toBe('ready');
});

test.each(['head', 'closed', 'merged', 'retarget', 'repo', 'author', 'count'])(
  'rejects conflicting or malformed metadata: %s',
  async (change) => {
    const value = pr();
    if (change === 'head') value.head.sha = 'c'.repeat(40);
    if (change === 'closed') value.state = 'closed';
    if (change === 'merged') value.merged = true;
    if (change === 'retarget') value.base.ref = 'other';
    if (change === 'repo') value.base.repo = { ...repo, id: 999 };
    if (change === 'author') value.user.id = 999;
    if (change === 'count') value.changed_files = -1;
    const f = fixture([json(value)]);
    expect(await createGithubReadSession(f.input, f.dependencies)).toEqual(
      ['head', 'closed', 'merged', 'retarget'].includes(change)
        ? { kind: 'obsolete' }
        : { kind: 'unavailable', reason: change === 'count' ? 'malformed' : 'conflict' },
    );
  },
);

test('a streaming deadline cancels the body and request', async () => {
  vi.useFakeTimers();
  try {
    let cancelled = false;
    const f = fixture([
      new Response(
        new ReadableStream({
          cancel() {
            cancelled = true;
          },
        }),
      ),
    ]);
    const pending = createGithubReadSession(f.input, f.dependencies);
    await vi.advanceTimersByTimeAsync(limits.requestTimeoutMs);
    expect(await pending).toEqual({ kind: 'unavailable', reason: 'timeout' });
    expect(cancelled).toBe(true);
    expect(f.fetch.mock.calls[0][1].signal?.aborted).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

test('validates cross-field limits and binding before dispatch', async () => {
  for (const patch of [
    { maxResponseBytes: limits.maxTotalBytes + 1 },
    { maxFileBytes: limits.maxTotalBytes + 1 },
    { requestTimeoutMs: limits.totalTimeoutMs + 1 },
  ]) {
    const f = fixture([], patch);
    expect(await createGithubReadSession(f.input, f.dependencies)).toEqual({ kind: 'invalid' });
    expect(f.fetch).not.toHaveBeenCalled();
  }
  const f = fixture();
  f.input.binding.identity = [];
  expect(await createGithubReadSession(f.input, f.dependencies)).toEqual({ kind: 'invalid' });
  expect(f.fetch).not.toHaveBeenCalled();
});

function row(index: number, status = 'modified', filename = `file-${index}.json`) {
  return { filename, status, sha: 'd'.repeat(40) };
}

test.each([0, 1, 100, 101])(
  'discovers %s files with terminal confirmation and bracketing',
  async (count) => {
    const rows = Array.from({ length: count }, (_, i) => row(i));
    const pages = [];
    for (let start = 0; start <= count; start += 100)
      pages.push(json(rows.slice(start, start + 100)));
    const f = fixture([json(pr(count)), json(pr(count)), ...pages, json(pr(count))]);
    const session = await ready(f);
    expect(await session.discoverFiles()).toMatchObject({
      kind: 'available',
      complete: true,
      files: rows.map((r) => ({
        path: r.filename,
        status: 'modified',
        previousPath: null,
        blobSha: r.sha,
      })),
      reasons: [],
    });
    const urls = f.fetch.mock.calls.map(([url]) => url);
    expect(urls[1]).toBe(urls[0]);
    expect(urls.at(-1)).toBe(urls[0]);
    expect(urls.filter((url) => url.includes('/files?'))).toHaveLength(Math.floor(count / 100) + 1);
    session.close();
  },
);

test('keeps rename paths across roots and ignores hostile content URLs and patches', async () => {
  const change = {
    ...row(1, 'renamed', '.github/workflows/build.yml'),
    previous_filename: 'nested/uv.lock',
    raw_url: 'https://attacker.invalid/private',
    patch: 'private',
  };
  const f = fixture([json(pr(1)), json(pr(1)), json([change]), json(pr(1))]);
  const result = await (await ready(f)).discoverFiles();
  expect(result).toMatchObject({
    kind: 'available',
    files: [{ path: '.github/workflows/build.yml', previousPath: 'nested/uv.lock' }],
  });
  expect(JSON.stringify(result)).not.toContain('private');
  expect(
    f.fetch.mock.calls.every(([url]) =>
      url.startsWith('https://api.github.com/repos/example/consumer/'),
    ),
  ).toBe(true);
});

test.each(['duplicate', 'malformed', 'count', 'link', 'missing'])(
  'retains known rows after %s discovery failure',
  async (problem) => {
    const first = row(1);
    const page =
      problem === 'duplicate'
        ? [first, first]
        : problem === 'malformed'
          ? [first, { filename: '../bad', status: 'modified' }]
          : [first];
    const headers: HeadersInit =
      problem === 'link' ? { link: '<https://attacker.invalid/files?page=2>; rel="next"' } : {};
    const f = fixture([
      json(pr(2)),
      json(pr(2)),
      problem === 'missing' ? json({}, 404) : json(page, 200, headers),
      json(pr(2)),
    ]);
    const result = await (await ready(f)).discoverFiles();
    expect(result.kind).not.toBe('available');
    expect(result.complete).toBe(false);
    expect(result.files).toHaveLength(problem === 'missing' ? 0 : 1);
    expect(result.reasons.length).toBeGreaterThan(0);
  },
);

test('exactly 3000 files remains partial at the endpoint cap', async () => {
  const responses = [json(pr(3000)), json(pr(3000))];
  for (let page = 0; page < 30; page++)
    responses.push(json(Array.from({ length: 100 }, (_, i) => row(page * 100 + i))));
  responses.push(json(pr(3000)));
  const result = await (await ready(fixture(responses))).discoverFiles();
  expect(result).toMatchObject({ kind: 'partial', complete: false, reasons: ['truncated'] });
  expect(result.files).toHaveLength(3000);
});

test('base and merge-base divergence limits discovery without an ancestry request', async () => {
  const f = fixture([json(pr(1)), json(pr(1)), json([row(1)]), json(pr(1))]);
  f.input.binding.mergeBaseSha = 'c'.repeat(40);
  const result = await (await ready(f)).discoverFiles();
  expect(result).toMatchObject({ kind: 'partial', reasons: ['conflict'], complete: false });
  expect(f.fetch).toHaveBeenCalledTimes(4);
});

test('observed head movement discards usable discovery', async () => {
  const moved = pr(1);
  moved.head.sha = 'c'.repeat(40);
  const f = fixture([json(pr(1)), json(pr(1)), json([row(1)]), json(moved)]);
  expect(await (await ready(f)).discoverFiles()).toMatchObject({
    kind: 'obsolete',
    files: [],
    complete: false,
  });
});

test.each(['same', 'changed', 'failed'])(
  'classifies a base move after pagination: %s',
  async (change) => {
    const moved = pr(1);
    moved.base.sha = 'c'.repeat(40);
    const comparison =
      change === 'failed'
        ? json({}, 403)
        : json({
            base_commit: { sha: moved.base.sha },
            merge_base_commit: { sha: change === 'same' ? BASE : HEAD },
          });
    const f = fixture([json(pr(1)), json(pr(1)), json([row(1)]), json(moved), comparison]);
    const result = await (await ready(f)).discoverFiles();
    expect(result.kind).toBe(
      change === 'same' ? 'available' : change === 'changed' ? 'obsolete' : 'partial',
    );
    expect(result.files).toHaveLength(change === 'changed' ? 0 : 1);
    expect(result.binding.baseSha).toBe(BASE);
  },
);

test.each([false, true])('D1 parses each snapshot once with moved base %s', async (moved) => {
  const value = pr();
  if (moved) value.base.sha = 'c'.repeat(40);
  const metadata = () => [
    json(value),
    ...(moved
      ? [json({ base_commit: { sha: value.base.sha }, merge_base_commit: { sha: BASE } })]
      : []),
  ];
  const f = fixture([...metadata(), ...metadata(), json([]), ...metadata()]);
  const parse = JSON.parse;
  const userReads: ReturnType<typeof vi.fn>[] = [];
  const parseSpy = vi.spyOn(JSON, 'parse').mockImplementation((...args) => {
    const decoded: unknown = parse(...args);
    if (typeof decoded === 'object' && decoded !== null && 'user' in decoded) {
      const user = decoded.user;
      const userRead = vi.fn(() => user);
      Object.defineProperty(decoded, 'user', { get: userRead });
      userReads.push(userRead);
    }
    return decoded;
  });
  const clone = vi.spyOn(globalThis, 'structuredClone');
  try {
    const session = await ready(f);
    expect(await session.discoverFiles()).toMatchObject({ kind: 'available', complete: true });
    expect({
      bindingParses: clone.mock.calls.length,
      // Each budget traversal also reads the user once.
      prReads: userReads.map((read) => read.mock.calls.length),
    }).toEqual({ bindingParses: 1, prReads: [2, 2, 2] });
    const comparisons = f.fetch.mock.calls.filter(([url]) => url.includes('/compare/'));
    expect(comparisons).toHaveLength(moved ? 3 : 0);
    for (const [url] of comparisons)
      expect(url).toBe(
        `https://api.github.com/repos/example/consumer/compare/${value.base.sha}...${HEAD}?per_page=1&page=2`,
      );
    expect(f.fetch).toHaveBeenCalledTimes(moved ? 7 : 4);
  } finally {
    clone.mockRestore();
    parseSpy.mockRestore();
  }
});

test.each(['changed', 'malformed', 'echo', 'failed'])(
  'D1 preserves creation-time moved-base failure %s',
  async (change) => {
    const value = pr();
    value.base.sha = 'c'.repeat(40);
    const comparison = {
      base_commit: { sha: change === 'echo' ? BASE : value.base.sha },
      merge_base_commit: { sha: change === 'changed' ? HEAD : BASE },
    };
    if (change === 'malformed') comparison.merge_base_commit.sha = 'short';
    const f = fixture([json(value), json(comparison, change === 'failed' ? 403 : 200)]);
    expect(await createGithubReadSession(f.input, f.dependencies)).toEqual(
      change === 'changed'
        ? { kind: 'obsolete' }
        : { kind: 'unavailable', reason: change === 'failed' ? 'unknown' : 'malformed' },
    );
    expect(f.fetch).toHaveBeenCalledTimes(2);
  },
);

test.each(['maxPages', 'maxFiles', 'maxRequests'] as const)(
  'retains evidence on shared %s exhaustion',
  async (key) => {
    const rows = Array.from({ length: 100 }, (_, i) => row(i));
    const f = fixture([json(pr(101)), json(pr(101)), json(rows), json([row(101)]), json(pr(101))], {
      [key]: key === 'maxRequests' ? 3 : 1,
    });
    const result = await (await ready(f)).discoverFiles();
    expect(result).toMatchObject({ kind: 'partial', complete: false });
    expect(result.reasons).toContain('budget');
    expect(result.files.length).toBe(key === 'maxFiles' ? 1 : 100);
  },
);

test('accepts a same-endpoint next-page hint but rejects a loop without following it', async () => {
  const path = 'https://api.github.com/repos/example/consumer/pulls/42/files';
  const rows = Array.from({ length: 100 }, (_, i) => row(i));
  for (const next of [2, 1]) {
    const f = fixture([
      json(pr(100)),
      json(pr(100)),
      json(rows, 200, { link: `<${path}?per_page=100&page=${next}>; rel="next"` }),
      ...(next === 2 ? [json([])] : []),
      json(pr(100)),
    ]);
    expect((await (await ready(f)).discoverFiles()).kind).toBe(
      next === 2 ? 'available' : 'partial',
    );
    expect(f.fetch.mock.calls.some(([url]) => url.endsWith('page=2'))).toBe(next === 2);
  }
});

test('accepts GitHub repository-ID pagination links only for the bound repository', async () => {
  const rows = Array.from({ length: 100 }, (_, i) => row(i));
  for (const id of [101, 999]) {
    const path = `https://api.github.com/repositories/${id}/pulls/42/files`;
    const f = fixture([
      json(pr(100)),
      json(pr(100)),
      json(rows, 200, { link: `<${path}?per_page=100&page=2>; rel="next"` }),
      ...(id === 101 ? [json([])] : []),
      json(pr(100)),
    ]);
    expect(await (await ready(f)).discoverFiles()).toMatchObject(
      id === 101
        ? { kind: 'available', complete: true }
        : { kind: 'partial', reasons: ['conflict'] },
    );
    expect(f.fetch.mock.calls.some(([url]) => url.includes('/repositories/'))).toBe(false);
  }
});

const TREE = 'd'.repeat(40);
const BLOB = 'e'.repeat(40);
function commit(sha = BASE, tree = TREE) {
  return { sha, tree: { sha: tree } };
}
function tree(entries: unknown[], sha = TREE, truncated = false) {
  return { sha, truncated, tree: entries };
}
function entry(path = 'uv.lock', mode = '100644', type = 'blob', sha = BLOB) {
  return { path, mode, type, sha };
}
function blob(bytes: Uint8Array = new TextEncoder().encode('complete lockfile'), sha = BLOB) {
  return {
    sha,
    encoding: 'base64',
    size: bytes.length,
    content: Buffer.from(bytes).toString('base64'),
  };
}

test.each(['base', 'head'] as const)(
  'reads a complete immutable %s blob with full provenance',
  async (side) => {
    const sha = side === 'base' ? BASE : HEAD;
    const f = fixture([json(pr()), json(commit(sha)), json(tree([entry()])), json(blob())]);
    const result = await (await ready(f)).readFile({ side, path: 'uv.lock' });
    expect(result).toMatchObject({
      kind: 'available',
      side,
      repository,
      commitSha: sha,
      path: 'uv.lock',
      blobSha: BLOB,
    });
    if (result.kind !== 'available') throw new Error('expected bytes');
    expect(new TextDecoder().decode(result.bytes)).toBe('complete lockfile');
    expect(f.fetch.mock.calls.slice(1).map(([url]) => url)).toEqual([
      `https://api.github.com/repos/example/consumer/git/commits/${sha}`,
      `https://api.github.com/repos/example/consumer/git/trees/${TREE}`,
      `https://api.github.com/repos/example/consumer/git/blobs/${BLOB}`,
    ]);
  },
);

test('resolves nested hidden companions and literal percent names through nonrecursive trees', async () => {
  const subtree = 'f'.repeat(40);
  const f = fixture([
    json(pr()),
    json(commit()),
    json(tree([entry('.github', '040000', 'tree', subtree)])),
    json(tree([entry('100%20.yml')], subtree)),
    json(blob()),
  ]);
  expect(
    await (await ready(f)).readFile({ side: 'base', path: '.github/100%20.yml' }),
  ).toMatchObject({ kind: 'available', path: '.github/100%20.yml' });
  expect(
    f.fetch.mock.calls.every(([url]) => !url.includes('recursive') && !url.includes('100%')),
  ).toBe(true);
});

test('a later workflow on the same side costs one blob read, reusing the commit and trees', async () => {
  // Distinct trees on each side, so nothing carries across sides.
  const side = (sha: string, root: string, c: string) => {
    const [github, workflows, first, second] = [1, 2, 3, 4].map((n) => `${c}${n}`.repeat(20));
    return [
      json(commit(sha, root)),
      json(tree([entry('.github', '040000', 'tree', github)], root)),
      json(tree([entry('workflows', '040000', 'tree', workflows)], github)),
      json(
        tree(
          [entry('a.yml', '100644', 'blob', first), entry('b.yml', '100644', 'blob', second)],
          workflows,
        ),
      ),
      json(blob(new TextEncoder().encode('a'), first)),
      json(blob(new TextEncoder().encode('b'), second)),
    ];
  };
  const f = fixture([json(pr()), ...side(BASE, TREE, '1'), ...side(HEAD, '5'.repeat(40), '2')]);
  const session = await ready(f);
  const reads = { base: [] as number[], head: [] as number[] };
  for (const s of ['base', 'head'] as const) {
    for (const name of ['a.yml', 'b.yml']) {
      const before = f.fetch.mock.calls.length;
      expect(await session.readFile({ side: s, path: `.github/workflows/${name}` })).toMatchObject({
        kind: 'available',
      });
      reads[s].push(f.fetch.mock.calls.length - before);
    }
  }
  const { firstPerSide, laterPerSide } = WORKFLOW_SESSION_READS;
  expect(reads).toEqual({
    base: [firstPerSide, laterPerSide],
    head: [firstPerSide, laterPerSide],
  });
  expect([firstPerSide, laterPerSide]).toEqual([5, 1]);
});

test('keeps zero bytes, proven absence, and failed tree lookup distinct', async () => {
  const empty = fixture([
    json(pr()),
    json(commit()),
    json(tree([entry()])),
    json(blob(new Uint8Array())),
  ]);
  const result = await (await ready(empty)).readFile({ side: 'base', path: 'uv.lock' });
  expect(result).toMatchObject({ kind: 'available', bytes: new Uint8Array() });
  const absent = fixture([json(pr()), json(commit()), json(tree([]))]);
  expect(await (await ready(absent)).readFile({ side: 'base', path: 'uv.lock' })).toMatchObject({
    kind: 'absent',
    treeSha: TREE,
  });
  const failed = fixture([json(pr()), json(commit()), json({}, 404)]);
  expect(await (await ready(failed)).readFile({ side: 'base', path: 'uv.lock' })).toMatchObject({
    kind: 'unavailable',
    reason: 'missing',
  });
});

test.each([
  '/absolute',
  '../up',
  'a/../up',
  'a//b',
  'a\\b',
  'a/./b',
  'https://attacker.invalid',
  'bad\nname',
  'a'.repeat(1025),
  '',
])('rejects unsafe file path %j without a file request', async (path) => {
  const f = fixture();
  const session = await ready(f);
  expect(await session.readFile({ side: 'base', path })).toEqual({ kind: 'invalid' });
  expect(f.fetch).toHaveBeenCalledTimes(1);
});

test.each([
  ['120000', 'blob'],
  ['160000', 'commit'],
  ['040000', 'tree'],
  ['100600', 'blob'],
])('refuses a nonregular file %s %s', async (mode, type) => {
  const f = fixture([json(pr()), json(commit()), json(tree([entry('uv.lock', mode, type)]))]);
  expect(await (await ready(f)).readFile({ side: 'base', path: 'uv.lock' })).toMatchObject({
    kind: 'unavailable',
    reason: 'unsupported',
  });
  expect(f.fetch).toHaveBeenCalledTimes(3);
});

test.each([
  ['backslash name', entry('foo\\bar')],
  ['unlisted mode', entry('legacy.txt', '100664')],
  ['duplicate sibling', entry('other.txt')],
])('resolves a requested path beside an unusual sibling: %s', async (_name, sibling) => {
  const siblings = [sibling, sibling];
  const f = fixture([json(pr()), json(commit()), json(tree([...siblings, entry()])), json(blob())]);
  expect(await (await ready(f)).readFile({ side: 'base', path: 'uv.lock' })).toMatchObject({
    kind: 'available',
    blobSha: BLOB,
  });
});

test.each([
  ['missing sha', { path: 'other.txt', mode: '100644', type: 'blob' }],
  ['non-record', 'other.txt'],
  ['multi-segment name', entry('a/uv.lock')],
  ['empty name', entry('')],
])('still requires a well-formed sibling listing: %s', async (_name, sibling) => {
  const f = fixture([json(pr()), json(commit()), json(tree([sibling, entry()]))]);
  expect(await (await ready(f)).readFile({ side: 'base', path: 'uv.lock' })).toMatchObject({
    kind: 'unavailable',
    reason: 'malformed',
  });
});

test.each([
  'truncated',
  'wrongTree',
  'wrongCommit',
  'duplicate',
  'wrongBlob',
  'wrongSize',
  'encoding',
  'base64',
  'padBits',
])('rejects contradictory or incomplete immutable input: %s', async (problem) => {
  const c = commit();
  const t = tree([entry()]);
  const b = blob();
  if (problem === 'truncated') t.truncated = true;
  if (problem === 'wrongTree') t.sha = HEAD;
  if (problem === 'wrongCommit') c.sha = HEAD;
  if (problem === 'duplicate') t.tree.push(entry());
  if (problem === 'wrongBlob') b.sha = HEAD;
  if (problem === 'wrongSize') b.size++;
  if (problem === 'encoding') b.encoding = 'utf-8';
  if (problem === 'base64') b.content = '@@@@';
  if (problem === 'padBits') {
    b.size = 1;
    b.content = 'Zh==';
  }
  const f = fixture([json(pr()), json(c), json(t), json(b)]);
  const result = await (await ready(f)).readFile({ side: 'base', path: 'uv.lock' });
  expect(result.kind).toBe('unavailable');
  expect(result).not.toHaveProperty('bytes');
});

test('uses fork head identity and never reuses base bytes or buffers for a head read', async () => {
  const fork = { id: 102, owner: 'example', name: 'fork' };
  const current = pr();
  current.head.repo = { id: 102, full_name: 'example/fork' };
  const first = new TextEncoder().encode('base');
  const second = new TextEncoder().encode('head');
  const f = fixture([
    json(current),
    json(commit()),
    json(tree([entry()])),
    json(blob(first)),
    json(commit(HEAD)),
    json(tree([entry()])),
    json(blob(second)),
  ]);
  f.input.binding.headRepository = fork;
  const session = await ready(f);
  const base = await session.readFile({ side: 'base', path: 'uv.lock' });
  const head = await session.readFile({ side: 'head', path: 'uv.lock' });
  expect(head).toMatchObject({ kind: 'available', repository: fork, commitSha: HEAD });
  if (base.kind !== 'available' || head.kind !== 'available')
    throw new Error('expected file bytes');
  base.bytes.fill(0);
  expect(new TextDecoder().decode(head.bytes)).toBe('head');
  expect(f.fetch.mock.calls[4][0]).toBe(
    `https://api.github.com/repos/example/fork/git/commits/${HEAD}`,
  );
});

test.each([3, 4])(
  'accepts exact decoded file budget and rejects overflow at %s bytes',
  async (maxFileBytes) => {
    const f = fixture(
      [
        json(pr()),
        json(commit()),
        json(tree([entry()])),
        json(blob(new TextEncoder().encode('four'))),
      ],
      { maxFileBytes },
    );
    const result = await (await ready(f)).readFile({ side: 'base', path: 'uv.lock' });
    expect(result.kind).toBe(maxFileBytes === 4 ? 'available' : 'unavailable');
    if (maxFileBytes === 3) expect(result).toMatchObject({ reason: 'budget' });
  },
);

/** A Get a blob response in GitHub's shape: base64 wrapped at 60 characters, an envelope of exactly
 * github.blobEnvelopeBytes. */
function githubBlobResponse(bytes: Uint8Array): Response {
  const content = (
    Buffer.from(bytes)
      .toString('base64')
      .match(/.{1,60}/gu) ?? []
  )
    .map((line) => `${line}\n`)
    .join('');
  const body = (nodeId: string) =>
    JSON.stringify({
      sha: BLOB,
      node_id: nodeId,
      size: bytes.byteLength,
      url: `https://api.github.com/repos/example/consumer/git/blobs/${BLOB}`,
      content,
      encoding: 'base64',
    });
  const envelope = Buffer.byteLength(body('')) - Buffer.byteLength(JSON.stringify(content)) + 2;
  return new Response(body('B'.repeat(limit('github.blobEnvelopeBytes') - envelope)));
}

test('a blob at w2.session.maxFileBytes fits one session response and one byte more is refused before decoding', async () => {
  const cap = limit('w2.session.maxFileBytes');
  // About (1 MiB − 512) × 45 ÷ 62: what one base64 blob response carries inside the response cap.
  expect(cap).toBe(760_689);
  // The npm and uv readers inherit the session's cap; the Actions reader keeps GitHub's lower
  // workflow limit.
  expect(limit('w2.npm.maxFileBytes')).toBe(cap);
  expect(limit('w2.uv.maxFileBytes')).toBe(cap);
  expect(limit('w2.actions.maxFileBytes')).toBe(500_000);
  const session = {
    maxResponseBytes: limit('w2.session.maxResponseBytes'),
    maxFileBytes: cap,
    maxTotalBytes: limit('w2.session.maxTotalBytes'),
  };
  const read = async (size: number, overrides: Partial<GithubReadLimits> = {}) => {
    const bytes = new Uint8Array(size).fill(120);
    const f = fixture(
      [json(pr()), json(commit()), json(tree([entry()])), githubBlobResponse(bytes)],
      { ...session, ...overrides },
    );
    return (await ready(f)).readFile({ side: 'base', path: 'uv.lock' });
  };
  const atCap = await read(cap);
  expect(atCap.kind === 'available' && atCap.bytes.byteLength).toBe(cap);
  // One byte more: its response crosses the response cap first.
  expect(await read(cap + 1)).toMatchObject({ kind: 'unavailable', reason: 'budget' });
  // With the response cap lifted, the file cap itself refuses it.
  expect(await read(cap + 1, { maxResponseBytes: 2 * session.maxResponseBytes })).toMatchObject({
    kind: 'unavailable',
    reason: 'budget',
  });
});

test('the registered file cap fits one GitHub blob response and one byte more is refused', async () => {
  const cap = limit('w2.session.maxFileBytes');
  const response = limit('w2.session.maxResponseBytes');
  const envelope = limit('github.blobEnvelopeBytes');
  // 45 decoded bytes take one 60-character base64 line and its escaped line break.
  expect(cap).toBe(760_689);
  expect(envelope + blobContentBytes(cap)).toBeLessThanOrEqual(response);
  expect(envelope + blobContentBytes(cap + 1)).toBeGreaterThan(response);
  // GitHub's shape: base64 wrapped at 60 characters, each line ending in a line break.
  const github = (size: number) => {
    const value = blob(new Uint8Array(size).fill(120));
    value.content = value.content.replace(/.{1,60}/gu, '$&\n');
    return value;
  };
  for (const size of [cap, cap + 1]) {
    const body = JSON.stringify(github(size));
    expect(blobContentBytes(size)).toBe(JSON.stringify(github(size).content).length - 2);
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(response);
  }
  const read = async (size: number) =>
    (
      await ready(
        fixture([json(pr()), json(commit()), json(tree([entry()])), json(github(size))], {
          maxResponseBytes: response,
          maxFileBytes: cap,
          maxTotalBytes: limit('w2.session.maxTotalBytes'),
          maxRetainedBytes: limit('w2.session.maxRetainedBytes'),
        }),
      )
    ).readFile({ side: 'base', path: 'uv.lock' });
  const at = await read(cap);
  expect(at.kind === 'available' && at.bytes.byteLength).toBe(cap);
  // The fixture's envelope is smaller than the register's, so one byte more still arrives whole
  // and is refused by the file cap itself.
  expect(await read(cap + 1)).toMatchObject({ kind: 'unavailable', reason: 'budget' });
});

test('accepts GitHub newline-wrapped base64 without trimming arbitrary characters', async () => {
  const value = blob(new TextEncoder().encode('four'));
  value.content = `Zm91\ncg==\n`;
  const f = fixture([json(pr()), json(commit()), json(tree([entry()])), json(value)]);
  expect(await (await ready(f)).readFile({ side: 'base', path: 'uv.lock' })).toMatchObject({
    kind: 'available',
  });
});

function dependency(name = 'example-package') {
  return {
    change_type: 'added',
    manifest: 'package-lock.json',
    ecosystem: 'npm',
    name,
    version: '1.0.0',
    vulnerabilities: [],
  };
}

test.each([{ records: [] }, { records: [dependency()] }])(
  'preserves bounded comparison records without an inventory claim: %j',
  async ({ records }) => {
    const f = fixture([json(pr()), json(records)]);
    const result = await (await ready(f)).readComparison();
    expect(result).toEqual({
      kind: 'available',
      repository,
      baseSha: BASE,
      headRepository: repository,
      headSha: HEAD,
      mergeBaseSha: BASE,
      records,
      reasons: [],
    });
    expect(f.fetch.mock.calls[1][0]).toBe(
      `https://api.github.com/repos/example/consumer/dependency-graph/compare/${BASE}...${HEAD}`,
    );
    expect(result).not.toHaveProperty('complete');
  },
);

test.each(['malformed', 'entries'])(
  'retains validated comparison prefix on %s',
  async (problem) => {
    const f = fixture([
      json(pr()),
      json([dependency(), problem === 'malformed' ? null : dependency('second')]),
    ]);
    if (problem === 'entries') f.input.limits.maxJsonEntries = 30;
    const result = await (await ready(f)).readComparison();
    expect(result).toMatchObject({
      kind: 'partial',
      records: [dependency()],
      reasons: [problem === 'malformed' ? 'malformed' : 'budget'],
    });
  },
);

test('broken JSON and omitted comparison stay unavailable without records', async () => {
  for (const response of [new Response('[{"name":"valid"},'), json({}), json(null)]) {
    const result = await (await ready(fixture([json(pr()), response]))).readComparison();
    expect(result).toMatchObject({ kind: 'unavailable', records: [], reasons: ['malformed'] });
  }
});

test.each([
  [403, {}, 'unknown'],
  [403, { 'x-ratelimit-remaining': '0' }, 'rate_limit'],
  [403, { 'retry-after': '60' }, 'rate_limit'],
  [403, { 'retry-after': 'nonsense', 'x-ratelimit-remaining': '-1' }, 'unknown'],
  [429, {}, 'rate_limit'],
  [401, {}, 'permission'],
  [404, {}, 'missing'],
] as const)(
  'classifies comparison HTTP %s with validated context %j',
  async (status, headers, reason) => {
    const f = fixture([json(pr()), json({ message: 'untrusted-private-text' }, status, headers)]);
    const result = await (await ready(f)).readComparison();
    expect(result).toMatchObject({ kind: 'unavailable', records: [], reasons: [reason] });
    expect(JSON.stringify(result)).not.toContain('untrusted-private-text');
    expect(f.fetch).toHaveBeenCalledTimes(2);
  },
);

test('recognizes documented permission context without copying its message into results', async () => {
  const f = fixture([json(pr()), json({ message: 'Resource not accessible by integration' }, 403)]);
  expect(await (await ready(f)).readComparison()).toMatchObject({
    kind: 'unavailable',
    reasons: ['permission'],
  });
});

test('comparison failure does not downgrade complete immutable discovery or erase file bytes', async () => {
  const f = fixture([
    json(pr(1)),
    json(pr(1)),
    json([row(1)]),
    json(pr(1)),
    json(commit()),
    json(tree([entry()])),
    json(blob()),
    json({}, 403),
  ]);
  const session = await ready(f);
  const discovery = await session.discoverFiles();
  const file = await session.readFile({ side: 'base', path: 'uv.lock' });
  const comparison = await session.readComparison();
  expect(discovery).toMatchObject({ kind: 'available', complete: true });
  expect(file.kind).toBe('available');
  expect(comparison).toMatchObject({ kind: 'unavailable', reasons: ['unknown'] });
  expect(discovery.complete).toBe(true);
});

test('a broken streamed transfer is truncated evidence, never a successful empty comparison', async () => {
  let step = 0;
  const f = fixture([
    json(pr()),
    new Response(
      new ReadableStream({
        pull(controller) {
          if (step++ === 0) controller.enqueue(new TextEncoder().encode('[{"name":"prefix"}'));
          else controller.error(new Error('synthetic-private-transfer'));
        },
      }),
    ),
  ]);
  const result = await (await ready(f)).readComparison();
  expect(result).toMatchObject({ kind: 'unavailable', records: [], reasons: ['truncated'] });
});

test('page exhaustion stops the entire session without resetting for file reads', async () => {
  const f = fixture(
    [json(pr(101)), json(pr(101)), json(Array.from({ length: 100 }, (_, i) => row(i)))],
    { maxPages: 1 },
  );
  const session = await ready(f);
  expect(await session.discoverFiles()).toMatchObject({ kind: 'partial', reasons: ['budget'] });
  const dispatches = f.fetch.mock.calls.length;
  expect(await session.readFile({ side: 'base', path: 'uv.lock' })).toMatchObject({
    kind: 'unavailable',
    reason: 'budget',
  });
  expect(f.fetch).toHaveBeenCalledTimes(dispatches);
});

test('session deadline rejects idle expiry and a backwards clock without dispatch', async () => {
  for (const now of [limits.totalTimeoutMs, -1]) {
    let time = 0;
    const f = fixture();
    const session = await ready({ ...f, dependencies: { ...f.dependencies, now: () => time } });
    time = now;
    expect(await session.readComparison()).toMatchObject({
      kind: 'unavailable',
      reasons: [now === -1 ? 'unknown' : 'timeout'],
    });
    expect(f.fetch).toHaveBeenCalledTimes(1);
  }
});

test.each(['maxResponseBytes', 'maxTotalBytes'] as const)(
  'counts UTF-8 streamed bytes at exact %s boundary',
  async (key) => {
    const value = { ...pr(), ignored: 'é😀' };
    const bytes = Buffer.byteLength(JSON.stringify(value), 'utf8');
    for (const delta of [0, -1]) {
      const patch = {
        [key]: bytes + delta,
        ...(key === 'maxTotalBytes' ? { maxResponseBytes: bytes + delta, maxFileBytes: 1 } : {}),
      };
      const f = fixture([json(value)], patch);
      const result = await createGithubReadSession(f.input, f.dependencies);
      expect(result.kind).toBe(delta === 0 ? 'ready' : 'unavailable');
      if (result.kind === 'ready') result.session.close();
      else expect(result).toEqual({ kind: 'unavailable', reason: 'budget' });
    }
  },
);

test.each([3, 4])(
  'requires final metadata to complete discovery within %s requests',
  async (maxRequests) => {
    const f = fixture([json(pr(1)), json(pr(1)), json([row(1)]), json(pr(1))], { maxRequests });
    const result = await (await ready(f)).discoverFiles();
    expect(result.kind).toBe(maxRequests === 4 ? 'available' : 'partial');
    expect(f.fetch).toHaveBeenCalledTimes(maxRequests);
  },
);

test.each([1, 2])('accepts exact file entry count and rejects one beyond %s', async (maxFiles) => {
  const f = fixture([json(pr(2)), json(pr(2)), json([row(1), row(2)]), json(pr(2))], { maxFiles });
  const result = await (await ready(f)).discoverFiles();
  expect(result.kind).toBe(maxFiles === 2 ? 'available' : 'partial');
  expect(result.files).toHaveLength(maxFiles);
});

test('retained results share a cumulative byte budget with exact UTF-8 accounting', async () => {
  const sample = fixture([json(pr()), json([dependency('é😀')])]);
  const output = await (await ready(sample)).readComparison();
  const exact =
    Buffer.byteLength(JSON.stringify({ binding }), 'utf8') +
    Buffer.byteLength(JSON.stringify(output), 'utf8');
  for (const delta of [0, -1]) {
    const f = fixture([json(pr()), json([dependency('é😀')]), json([])], {
      maxRetainedBytes: exact + delta,
    });
    const session = await ready(f);
    const first = await session.readComparison();
    expect(first.kind).toBe(delta === 0 ? 'available' : 'unavailable');
    const second = await session.readComparison();
    expect(second).toMatchObject({ kind: 'unavailable', reasons: ['budget'] });
    expect(first.records).toHaveLength(delta === 0 ? 1 : 0);
  }
});

test('HTTP error-body bytes consume the same total budget as later file reads', async () => {
  const metadataBytes = Buffer.byteLength(JSON.stringify(pr()), 'utf8');
  const errorBytes = 500;
  const f = fixture(
    [json(pr()), new Response('x'.repeat(errorBytes), { status: 403 }), json(commit())],
    { maxResponseBytes: 500, maxFileBytes: 1, maxTotalBytes: metadataBytes + errorBytes },
  );
  const session = await ready(f);
  expect(await session.readComparison()).toMatchObject({ reasons: ['unknown'] });
  expect(await session.readFile({ side: 'base', path: 'uv.lock' })).toMatchObject({
    kind: 'unavailable',
    reason: 'budget',
  });
  expect(await session.readComparison()).toMatchObject({ reasons: ['budget'] });
  expect(f.fetch).toHaveBeenCalledTimes(3);
});

test('overlapping operations fail promptly and close aborts an active body', async () => {
  let cancelled = false;
  const f = fixture([
    json(pr()),
    new Response(
      new ReadableStream({
        cancel() {
          cancelled = true;
        },
      }),
    ),
  ]);
  const session = await ready(f);
  const pending = session.readComparison();
  await Promise.resolve();
  await Promise.resolve();
  expect(await session.readFile({ side: 'base', path: 'uv.lock' })).toMatchObject({
    kind: 'unavailable',
    reason: 'conflict',
  });
  session.close();
  expect(await pending).toMatchObject({ kind: 'unavailable', reasons: ['budget'] });
  expect(cancelled).toBe(true);
  expect(await session.discoverFiles()).toMatchObject({ kind: 'unavailable', reasons: ['budget'] });
  expect(f.fetch).toHaveBeenCalledTimes(2);
});

test('partial file inventory retains mixed ecosystem paths without authorizing absence', async () => {
  const paths = ['package-lock.json', '.github/workflows/ci.yml', 'nested/uv.lock'];
  const f = fixture([
    json(pr(4)),
    json(pr(4)),
    json([...paths.map((p, i) => row(i, 'modified', p)), null]),
    json(pr(4)),
  ]);
  const result = await (await ready(f)).discoverFiles();
  expect(result).toMatchObject({ kind: 'partial', complete: false, reasons: ['malformed'] });
  expect(result.files.map((file) => file.path)).toEqual(paths);
  expect(result).not.toHaveProperty('absentEcosystems');
});

test.each([25, 26])(
  'accepts exact cumulative JSON-entry boundary at %s',
  async (maxJsonEntries) => {
    const f = fixture([json(pr()), json([dependency()])], { maxJsonEntries });
    const result = await (await ready(f)).readComparison();
    expect(result.kind).toBe(maxJsonEntries === 26 ? 'available' : 'unavailable');
    if (maxJsonEntries === 25) expect(result.reasons).toEqual(['budget']);
  },
);

test('retention overflow preserves only the prefix that fits and stops later dispatch', async () => {
  const first = { path: 'file-1.json', previousPath: null, status: 'modified', blobSha: TREE };
  const expected = {
    kind: 'partial',
    binding,
    files: [first],
    complete: false,
    reasons: ['budget'],
  };
  const maxRetainedBytes =
    Buffer.byteLength(JSON.stringify({ binding }), 'utf8') +
    Buffer.byteLength(JSON.stringify(expected), 'utf8');
  const f = fixture([json(pr(2)), json(pr(2)), json([row(1), row(2)]), json(pr(2))], {
    maxRetainedBytes,
  });
  const session = await ready(f);
  expect(await session.discoverFiles()).toEqual(expected);
  expect(await session.readComparison()).toMatchObject({
    kind: 'unavailable',
    reasons: ['budget'],
  });
  expect(f.fetch).toHaveBeenCalledTimes(4);
});

test('a later retention overflow keeps the earlier timeout as the stop reason', async () => {
  const rows = Array.from({ length: 100 }, (_, i) => row(i));
  const link = '<https://api.github.com/repos/example/consumer/pulls/42/files?per_page=100&page=2>';
  const pages = [json(rows, 200, { link: `${link}; rel="next"` }), json([])];
  const f = fixture([json(pr(101)), json(pr(101)), ...pages], {
    maxRetainedBytes: Buffer.byteLength(JSON.stringify({ binding }), 'utf8') + 2000,
  });
  // The deadline passes during page 2, after page 1 is held for retention.
  const now = () => (f.fetch.mock.calls.length > 3 ? limits.totalTimeoutMs : 0);
  const session = await ready({ ...f, dependencies: { ...f.dependencies, now } });
  expect(await session.discoverFiles()).toMatchObject({ reasons: ['timeout', 'budget'] });
  expect(await session.readFile({ side: 'base', path: 'uv.lock' })).toMatchObject({
    kind: 'unavailable',
    reason: 'timeout',
  });
});

test('decoded bytes and metadata both count against cumulative retention', async () => {
  const sample = fixture([json(pr()), json(commit()), json(tree([entry()])), json(blob())]);
  const result = await (await ready(sample)).readFile({ side: 'base', path: 'uv.lock' });
  if (result.kind !== 'available') throw new Error('expected bytes');
  const { bytes, ...metadata } = result;
  const exact =
    Buffer.byteLength(JSON.stringify({ binding }), 'utf8') +
    Buffer.byteLength(JSON.stringify(metadata), 'utf8') +
    bytes.byteLength;
  for (const delta of [0, -1]) {
    const f = fixture([json(pr()), json(commit()), json(tree([entry()])), json(blob())], {
      maxRetainedBytes: exact + delta,
    });
    const output = await (await ready(f)).readFile({ side: 'base', path: 'uv.lock' });
    expect(output.kind).toBe(delta === 0 ? 'available' : 'unavailable');
    if (delta === -1) expect(output).toMatchObject({ reason: 'budget' });
  }
});

test('total deadline shortens the last request and does not wait for its full timeout', async () => {
  vi.useFakeTimers();
  try {
    let time = 0;
    const f = fixture([json(pr()), new Response(new ReadableStream())]);
    const session = await ready({ ...f, dependencies: { ...f.dependencies, now: () => time } });
    time = limits.totalTimeoutMs - 100;
    const pending = session.readComparison();
    await vi.advanceTimersByTimeAsync(99);
    expect(f.fetch.mock.calls[1][1].signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toMatchObject({ kind: 'unavailable', reasons: ['timeout'] });
    expect(f.fetch.mock.calls[1][1].signal?.aborted).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

test('rejects contradictory last/next pagination hints in either header order', async () => {
  const path = 'https://api.github.com/repos/example/consumer/pulls/42/files?per_page=100&page=';
  const hints = [`<${path}1>; rel="last"`, `<${path}2>; rel="next"`];
  for (const values of [hints, [...hints].reverse()]) {
    const f = fixture([
      json(pr(100)),
      json(pr(100)),
      json(
        Array.from({ length: 100 }, (_, i) => row(i)),
        200,
        { link: values.join(', ') },
      ),
      json(pr(100)),
    ]);
    expect(await (await ready(f)).discoverFiles()).toMatchObject({
      kind: 'partial',
      reasons: ['conflict'],
    });
    expect(f.fetch).toHaveBeenCalledTimes(4);
  }
});

test('large valid caller durations use bounded platform timer intervals', async () => {
  vi.useFakeTimers();
  const timeout = vi.spyOn(globalThis, 'setTimeout');
  try {
    const f = fixture([json(pr())], {
      requestTimeoutMs: 2 ** 31 + 10,
      totalTimeoutMs: 2 ** 31 + 20,
    });
    const session = await ready(f);
    expect(
      timeout.mock.calls.every((call) => typeof call[1] === 'number' && call[1] <= 2 ** 31 - 1),
    ).toBe(true);
    session.close();
  } finally {
    timeout.mockRestore();
    vi.useRealTimers();
  }
});

test('rejects a full-length-looking object SHA with a trailing newline before dependent reads', async () => {
  const f = fixture([json(pr()), json(commit(BASE, `${TREE}\n`))]);
  expect(await (await ready(f)).readFile({ side: 'base', path: 'uv.lock' })).toMatchObject({
    kind: 'unavailable',
    reason: 'malformed',
  });
  expect(f.fetch).toHaveBeenCalledTimes(2);
});

test('decoded error responses also consume the cumulative JSON-entry budget', async () => {
  const f = fixture(
    [json(pr()), json({ message: 'Resource not accessible by integration', ignored: [1] }, 403)],
    { maxJsonEntries: 20 },
  );
  expect(await (await ready(f)).readComparison()).toMatchObject({
    kind: 'unavailable',
    reasons: ['budget'],
  });
});

test('cancels an unexpected redirected response body without reading or following it', async () => {
  let cancelled = false;
  const response = new Response(
    new ReadableStream({
      cancel() {
        cancelled = true;
      },
    }),
  );
  Object.defineProperty(response, 'redirected', { value: true });
  const f = fixture([response]);
  expect(await createGithubReadSession(f.input, f.dependencies)).toEqual({
    kind: 'unavailable',
    reason: 'unknown',
  });
  expect(cancelled).toBe(true);
});

test('an observed clock deadline aborts the transport before its scheduled timer fires', async () => {
  let time = 0;
  const f = fixture([json(pr()), json([])]);
  const session = await ready({ ...f, dependencies: { ...f.dependencies, now: () => time } });
  const original = f.fetch.getMockImplementation()!;
  f.fetch.mockImplementation(async (url, init) => {
    time = limits.totalTimeoutMs;
    return original(url, init);
  });
  expect(await session.readComparison()).toMatchObject({
    kind: 'unavailable',
    reasons: ['timeout'],
  });
  expect(f.fetch.mock.calls[1][1].signal?.aborted).toBe(true);
});

test('deep JSON that cannot be serialized stays an explicit comparison limit', async () => {
  const text = `[${JSON.stringify(dependency())},{"nested":${'['.repeat(12000)}0${']'.repeat(12000)}}]`;
  const f = fixture([json(pr()), new Response(text)]);
  expect(await (await ready(f)).readComparison()).toMatchObject({
    kind: 'partial',
    records: [dependency()],
    reasons: ['unsupported'],
  });
});

test('the session stops at exactly evidence.allocation.session.maxRequests requests', async () => {
  const maxRequests = limit('evidence.allocation.session.maxRequests');
  const f = fixture([json(pr()), ...Array.from({ length: maxRequests }, () => json([]))], {
    maxRequests,
  });
  const session = await ready(f);
  for (let attempt = 1; attempt < maxRequests; attempt++)
    expect(await session.readComparison()).toMatchObject({ kind: 'available' });
  expect(f.fetch).toHaveBeenCalledTimes(maxRequests);
  expect(await session.readComparison()).toMatchObject({
    kind: 'unavailable',
    reasons: ['budget'],
  });
  expect(f.fetch).toHaveBeenCalledTimes(maxRequests);
  session.close();
});

test('the session refuses the read that passes evidence.allocation.session.maxTotalBytes', async () => {
  const total = limit('evidence.allocation.session.maxTotalBytes');
  const initial = Buffer.byteLength(JSON.stringify(pr()));
  const empty = Buffer.byteLength(JSON.stringify([{ pad: '' }]));
  const atLimit = JSON.stringify([{ pad: 'x'.repeat(total - initial - empty) }]);
  // The next read's body is a single byte, so it passes the total by exactly one.
  const onePast = '0';
  expect(Buffer.byteLength(onePast)).toBe(1);
  const f = fixture([json(pr()), new Response(atLimit), new Response(onePast)], {
    maxResponseBytes: total,
    maxTotalBytes: total,
    maxRetainedBytes: 2 * total,
  });
  const session = await ready(f);
  expect(Buffer.byteLength(atLimit)).toBe(total - initial);
  expect(await session.readComparison()).toMatchObject({ kind: 'available' });
  expect(await session.readComparison()).toMatchObject({
    kind: 'unavailable',
    reasons: ['budget'],
  });
  session.close();
});

test('discovery reads exactly w2.session.maxPages pages and keeps the rows it read', async () => {
  const maxPages = limit('w2.session.maxPages');
  const pageSize = limit('github.pageSize');
  const page = (start: number, count: number) =>
    json(Array.from({ length: count }, (_, i) => row(start + i)));
  const shortPages = (maxPages - 1) * pageSize + Math.floor(pageSize / 2);
  const atLimit = fixture(
    [
      json(pr(shortPages)),
      json(pr(shortPages)),
      ...Array.from({ length: maxPages }, (_, p) =>
        page(p * pageSize, p === maxPages - 1 ? Math.floor(pageSize / 2) : pageSize),
      ),
      json(pr(shortPages)),
    ],
    { maxPages },
  );
  const complete = await (await ready(atLimit)).discoverFiles();
  expect(complete).toMatchObject({ kind: 'available', complete: true, reasons: [] });
  expect(complete.files).toHaveLength(shortPages);
  expect(atLimit.fetch.mock.calls.filter(([url]) => url.includes('/files?'))).toHaveLength(
    maxPages,
  );

  // At the register cap the pages hold every row GitHub lists, so a full list ends truncated by
  // GitHub, never cut by the cap.
  const fullTotal = maxPages * pageSize;
  expect(fullTotal).toBe(limit('github.treeMaxFiles'));
  const fullList = fixture(
    [
      json(pr(fullTotal + 1)),
      json(pr(fullTotal + 1)),
      ...Array.from({ length: maxPages }, (_, p) => page(p * pageSize, pageSize)),
      json(pr(fullTotal + 1)),
    ],
    { maxPages },
  );
  const truncated = await (await ready(fullList)).discoverFiles();
  expect(truncated).toMatchObject({ kind: 'partial', complete: false });
  expect(truncated.reasons).toEqual(['truncated']);
  expect(truncated.files).toHaveLength(fullTotal);

  // A cap below GitHub's list stops with budget after exactly its pages and keeps their rows.
  const fewer = maxPages - 1;
  const pastLimit = fixture(
    [
      json(pr(fullTotal)),
      json(pr(fullTotal)),
      ...Array.from({ length: fewer }, (_, p) => page(p * pageSize, pageSize)),
      json(pr(fullTotal)),
    ],
    { maxPages: fewer },
  );
  const partial = await (await ready(pastLimit)).discoverFiles();
  expect(partial).toMatchObject({ kind: 'partial', complete: false });
  expect(partial.reasons).toContain('budget');
  expect(partial.files).toHaveLength(fewer * pageSize);
  expect(pastLimit.fetch.mock.calls.filter(([url]) => url.includes('/files?'))).toHaveLength(fewer);
});

test('a page of exactly github.pageSize rows is accepted and a longer page is malformed', async () => {
  const pageSize = limit('github.pageSize');
  const rows = (count: number) => json(Array.from({ length: count }, (_, i) => row(i)));
  const atLimit = fixture([
    json(pr(pageSize)),
    json(pr(pageSize)),
    rows(pageSize),
    json([]),
    json(pr(pageSize)),
  ]);
  expect(await (await ready(atLimit)).discoverFiles()).toMatchObject({
    kind: 'available',
    complete: true,
    files: expect.arrayContaining([expect.objectContaining({ path: 'file-0.json' })]),
  });
  expect(atLimit.fetch.mock.calls[2]![0]).toContain(`per_page=${pageSize}`);

  const pastLimit = fixture([
    json(pr(pageSize + 1)),
    json(pr(pageSize + 1)),
    rows(pageSize + 1),
    json(pr(pageSize + 1)),
  ]);
  const result = await (await ready(pastLimit)).discoverFiles();
  expect(result).toMatchObject({ kind: 'unavailable', complete: false, files: [] });
  expect(result.reasons).toEqual(['malformed']);
});

// Test 1 for the session settings (SPEC-limit-register Verification, Amended L12): the run opens
// its session with the limits the config sets, and the session stops there with budget.
async function runSession(responses: Response[]) {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => {
    const response = responses.shift();
    if (!response) throw new Error('unexpected request');
    return response;
  });
  const opened = await openEvidenceSession({
    binding: structuredClone(binding) as never,
    fetch,
    now: () => 0,
    deadline: 10 ** 6,
  });
  if (opened.kind !== 'ready') throw new Error('expected ready session');
  return { session: opened.session, fetch };
}

test('limits.githubRequests.session below its default: the session stops at the setting with budget', async () => {
  const share = 100;
  expect(share).toBeLessThan(limit('evidence.allocation.session.maxRequests'));
  await atSettings({ 'limits.githubRequests.session': share }, async () => {
    const { session, fetch } = await runSession([
      json(pr()),
      ...Array.from({ length: share }, () => json([])),
    ]);
    for (let attempt = 1; attempt < share; attempt++)
      expect(await session.readComparison()).toMatchObject({ kind: 'available' });
    expect(await session.readComparison()).toMatchObject({
      kind: 'unavailable',
      reasons: ['budget'],
    });
    expect(fetch).toHaveBeenCalledTimes(share);
    session.close();
  });
});

test('limits.evidenceBytes.session below its default: the session refuses the read past the setting', async () => {
  // At least the session's response cap: below it the session refuses its own limits (reported).
  const total = 1_500_000;
  expect(total).toBeGreaterThanOrEqual(limit('w2.session.maxResponseBytes'));
  expect(total).toBeLessThan(limit('evidence.allocation.session.maxTotalBytes'));
  await atSettings({ 'limits.evidenceBytes.session': total }, async () => {
    const initial = Buffer.byteLength(JSON.stringify(pr()));
    const empty = Buffer.byteLength(JSON.stringify([{ pad: '' }]));
    const half = Math.floor((total - initial) / 2);
    const body = (bytes: number) => JSON.stringify([{ pad: 'x'.repeat(bytes - empty) }]);
    const { session } = await runSession([
      json(pr()),
      new Response(body(half)),
      new Response(body(total - initial - half)),
      new Response('0'),
    ]);
    expect(await session.readComparison()).toMatchObject({ kind: 'available' });
    expect(await session.readComparison()).toMatchObject({ kind: 'available' });
    expect(await session.readComparison()).toMatchObject({
      kind: 'unavailable',
      reasons: ['budget'],
    });
    session.close();
  });
});

test('limits.evidenceBytes.sessionRetained below its default: a result past the setting is refused with budget', async () => {
  const sample = fixture([json(pr()), json([dependency('é😀')])]);
  const output = await (await ready(sample)).readComparison();
  const exact =
    Buffer.byteLength(JSON.stringify({ binding }), 'utf8') +
    Buffer.byteLength(JSON.stringify(output), 'utf8');
  expect(exact).toBeLessThan(limit('w2.session.maxRetainedBytes'));
  for (const delta of [0, -1])
    await atSettings({ 'limits.evidenceBytes.sessionRetained': exact + delta }, async () => {
      const { session } = await runSession([json(pr()), json([dependency('é😀')])]);
      const first = await session.readComparison();
      expect(first.kind).toBe(delta === 0 ? 'available' : 'unavailable');
      if (delta < 0) expect(first).toMatchObject({ reasons: ['budget'] });
      session.close();
    });
});
