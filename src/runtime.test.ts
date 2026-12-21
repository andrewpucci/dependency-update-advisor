import { describe, expect, test, vi } from 'vite-plus/test';
import { jobWindowMs } from './budget.js';
import {
  createGithubTransport,
  parseLiveRuntime,
  parseRuntime,
  resolveWorkflow,
  w2GithubLimits,
  type GithubRead,
  type GithubTransport,
} from './runtime.js';
import { parseReviewBinding } from './event.js';
import { limit } from './limits.js';
import { createPublicationTransport } from './publication-transport.js';
import { atSettings } from '../tests/support/settings.js';

const env = {
  INPUT_GITHUB_TOKEN: 'read-token',
  INPUT_APP_TOKEN: 'app-token',
  INPUT_LLM_API_KEY: '',
  INPUT_CI_WORKFLOW: '.github/workflows/ci.yml',
  INPUT_JOB_TIMEOUT_MINUTES: '18',
  GITHUB_REPOSITORY: 'example/consumer',
  GITHUB_REPOSITORY_ID: '101',
};

test('accepts trusted caller context and preserves an empty LLM key for failure handoff', () => {
  expect(parseRuntime(env)).toEqual({
    githubToken: 'read-token',
    appToken: 'app-token',
    llmApiKey: null,
    repository: { id: 101, owner: 'example', name: 'consumer' },
    workflowFile: 'ci.yml',
    workflowPath: '.github/workflows/ci.yml',
    jobTimeoutMinutes: 18,
  });
});

test('lowercases a mixed-case repository so it matches the bound repository identity', () => {
  const runtime = parseRuntime({
    ...env,
    GITHUB_REPOSITORY: 'Example-Org/Consumer.App',
  });
  if (!runtime) throw new Error('expected runtime');
  const binding = parseReviewBinding({
    repository: { id: 101, owner: 'Example-Org', name: 'Consumer.App' },
    workflow: { id: 7, path: '.github/workflows/ci.yml' },
    runId: 9,
    runAttempt: 1,
    pullNumber: 3,
    headRepository: { id: 101, owner: 'Example-Org', name: 'Consumer.App' },
    headSha: 'a'.repeat(40),
    baseRef: 'main',
    baseSha: 'b'.repeat(40),
    mergeBaseSha: 'c'.repeat(40),
    actorId: 49699333,
    conclusion: 'success',
    identity: [101, 7, 9, 1, 3, 'a'.repeat(40)],
  });
  if (!binding) throw new Error('expected binding');
  // Collectors deep-compare the snapshot's repository, taken from the runtime, with the binding's.
  expect(runtime.repository).toStrictEqual(binding.repository);
  expect(runtime.repository).toStrictEqual({
    id: 101,
    owner: 'example-org',
    name: 'consumer.app',
  });
});

test('accepts the hyphenated input names the GitHub runner supplies', () => {
  const runnerEnvironment = {
    'INPUT_GITHUB-TOKEN': 'read-token',
    'INPUT_APP-TOKEN': 'app-token',
    'INPUT_LLM-API-KEY': '',
    'INPUT_CI-WORKFLOW': '.github/workflows/ci.yml',
    'INPUT_JOB-TIMEOUT-MINUTES': '18',
    GITHUB_REPOSITORY: 'example/consumer',
    GITHUB_REPOSITORY_ID: '101',
  };

  expect(parseRuntime(runnerEnvironment)).toMatchObject({
    githubToken: 'read-token',
    appToken: 'app-token',
    llmApiKey: null,
    workflowPath: '.github/workflows/ci.yml',
    jobTimeoutMinutes: 18,
  });
});

// SPEC-limit-register, Job Timeout Input Amendment J3 (#385): a malformed value, one above the
// hard maximum, or one below the floor fails closed before any read; nothing is clamped.
const JOB_TIMEOUT_INPUT = 'INPUT_JOB_TIMEOUT_MINUTES';

// G1 requirement 16 (#282): the hard maximum is the App token's one-hour lifetime less the runner's
// 10-second cancel grace, in whole minutes: ⌊(3,600,000 − 10,000) ÷ 60,000⌋ = 59, hand-computed
// from the approved values so a rounding or grace bug in the derivation fails here.
const JOB_TIMEOUT_MAX_MINUTES = 59;

test.each([
  ['one minute above the hard maximum', String(JOB_TIMEOUT_MAX_MINUTES + 1)],
  ['above the token lifetime', '61'],
  ['at the hosted-job limit, past the token lifetime', '360'],
  ['zero', '0'],
  ['negative', '-18'],
  ['a fraction', '18.5'],
  ['empty', ''],
  ['missing', undefined],
  ['padded with spaces', ' 18'],
  ['written with a leading zero', '018'],
  ['written with a sign', '+18'],
  ['below the floor', String(limit('job.timeoutFloorMinutes') - 1)],
])('rejects a job timeout input %s', (_name, value) => {
  expect(parseRuntime({ ...env, [JOB_TIMEOUT_INPUT]: value })).toBeNull();
});

test.each([
  ['the floor', limit('job.timeoutFloorMinutes')],
  ['the hard maximum', JOB_TIMEOUT_MAX_MINUTES],
])('accepts a job timeout input at %s', (_name, minutes) => {
  expect(parseRuntime({ ...env, [JOB_TIMEOUT_INPUT]: String(minutes) })).toMatchObject({
    jobTimeoutMinutes: minutes,
  });
});

// G1 Task 8: the live path also needs this reviewer run's ID and attempt, for T2's target URL, and
// the app-token step's app-slug output, for G1 requirement 3's App identity reads.
const live = {
  ...env,
  GITHUB_RUN_ID: '501',
  GITHUB_RUN_ATTEMPT: '2',
  INPUT_APP_SLUG: 'example-reviewer',
};

test('the live runtime adds the reviewer run and the App slug to the runtime', () => {
  expect(parseLiveRuntime(live)).toEqual({
    ...parseRuntime(env),
    reviewerRunId: 501,
    reviewerRunAttempt: 2,
    appSlug: 'example-reviewer',
  });
  // GitHub passes an input with hyphens as written.
  const { INPUT_APP_SLUG: _slug, ...rest } = live;
  expect(parseLiveRuntime({ ...rest, 'INPUT_APP-SLUG': 'example-reviewer' })).toMatchObject({
    appSlug: 'example-reviewer',
  });
});

test("today's runtime ignores the live inputs and does not need them", () => {
  expect(parseRuntime(live)).toEqual(parseRuntime(env));
  expect(parseRuntime(env)).not.toBeNull();
  expect(parseLiveRuntime(env)).toBeNull();
});

test.each([
  ['GITHUB_RUN_ID', undefined],
  ['GITHUB_RUN_ID', '0'],
  ['GITHUB_RUN_ID', '0501'],
  ['GITHUB_RUN_ID', '5.1'],
  ['GITHUB_RUN_ID', '9007199254740992'],
  ['GITHUB_RUN_ATTEMPT', undefined],
  ['GITHUB_RUN_ATTEMPT', '0'],
  ['GITHUB_RUN_ATTEMPT', '+2'],
  ['INPUT_APP_SLUG', undefined],
  ['INPUT_APP_SLUG', ''],
  ['INPUT_APP_SLUG', 'Upgrade-Advisor'],
  ['INPUT_APP_SLUG', 'upgrade/advisor'],
  ['INPUT_APP_SLUG', '-advisor'],
  ['INPUT_APP_SLUG', 'advisor\n'],
  ['INPUT_JOB_TIMEOUT_MINUTES', '60'],
])('the live runtime rejects %s set to %j', (key, value) => {
  expect(parseLiveRuntime({ ...live, [key]: value })).toBeNull();
});

test.each([
  ['INPUT_GITHUB_TOKEN', ''],
  ['INPUT_APP_TOKEN', ''],
  ['GITHUB_REPOSITORY', 'example/consumer/extra'],
  ['GITHUB_REPOSITORY_ID', '0'],
  ['INPUT_CI_WORKFLOW', '../ci.yml'],
  ['INPUT_CI_WORKFLOW', '.github/workflows/nested/ci.yml'],
])('rejects invalid runtime field %s', (key, value) => {
  expect(parseRuntime({ ...env, [key]: value })).toBeNull();
});

test('uses one fixed-origin, encoded workflow request with the read token', async () => {
  const fetch = vi.fn(
    async () => new Response(JSON.stringify({ id: 301, path: '.github/workflows/ci.yml' })),
  );
  const transport = createGithubTransport({
    token: 'read-token',
    now: () => 0,
    fetch,
  });

  await expect(
    transport.readWorkflow({ id: 101, owner: 'space name', name: 'consumer/name' }, 'ci.yml'),
  ).resolves.toEqual({
    kind: 'available',
    value: { id: 301, path: '.github/workflows/ci.yml' },
  });
  expect(fetch).toHaveBeenCalledExactlyOnceWith(
    'https://api.github.com/repos/space%20name/consumer%2Fname/actions/workflows/ci.yml',
    expect.objectContaining({
      method: 'GET',
      redirect: 'manual',
      credentials: 'omit',
      headers: expect.objectContaining({ authorization: 'Bearer read-token' }),
    }),
  );
});

test('startup resolves its workflow with exactly freshness.startupReads freshness reads', async () => {
  const runtime = parseRuntime(env);
  if (!runtime) throw new Error('fixture must parse');
  let reads = 0;
  const transport: Pick<GithubTransport, 'readWorkflow'> = {
    readWorkflow: async () => {
      reads += 1;
      return { kind: 'available', value: { id: 301, path: '.github/workflows/ci.yml' } };
    },
  };
  await expect(resolveWorkflow(runtime, transport)).resolves.not.toBeNull();
  expect(reads).toBe(limit('freshness.startupReads'));
});

test('validates the returned workflow ID and exact path', async () => {
  const runtime = parseRuntime(env);
  if (!runtime) throw new Error('fixture must parse');
  let response: GithubRead = {
    kind: 'available',
    value: { id: 301, path: '.github/workflows/ci.yml' },
  };
  const transport: Pick<GithubTransport, 'readWorkflow'> = {
    readWorkflow: async () => response,
  };
  await expect(resolveWorkflow(runtime, transport)).resolves.toEqual({
    id: 301,
    path: '.github/workflows/ci.yml',
  });

  response = {
    kind: 'available',
    value: { id: 301, path: '.github/workflows/other.yml' },
  };
  await expect(resolveWorkflow(runtime, transport)).resolves.toBeNull();
});

test('fails closed on a rate limit, redirect, or aggregate request budget', async () => {
  const rateLimited = createGithubTransport({
    token: 'read-token',
    now: () => 0,
    fetch: async () =>
      new Response(null, {
        status: 403,
        headers: { 'x-ratelimit-remaining': '0' },
      }),
  });
  await expect(
    rateLimited.readWorkflow({ id: 101, owner: 'example', name: 'consumer' }, 'ci.yml'),
  ).resolves.toEqual({
    kind: 'unavailable',
    reason: 'rate_limit',
  });

  const redirect = createGithubTransport({
    token: 'read-token',
    now: () => 0,
    fetch: async () => new Response(null, { status: 302 }),
  });
  await expect(
    redirect.readWorkflow({ id: 101, owner: 'example', name: 'consumer' }, 'ci.yml'),
  ).resolves.toEqual({
    kind: 'unavailable',
    reason: 'unknown',
  });

  expect(w2GithubLimits()).toEqual({
    snapshot: { maxRequests: 200, maxTotalBytes: 9 * 1024 * 1024 },
    freshness: { maxRequests: 17, maxTotalBytes: 17 * 1024 * 1024 },
    watch: { maxRequests: 54, maxTotalBytes: 54 * 512 * 1024, maxResponseBytes: 512 * 1024 },
    maxResponseBytes: 1024 * 1024,
    requestTimeoutMs: 11_639,
    totalTimeoutMs: 240_000,
  });
});

const repo = { id: 101, owner: 'example', name: 'consumer' };

test.each([
  [401, {}, { message: 'Bad credentials' }, 'permission'],
  [403, {}, { message: 'Resource not accessible by integration' }, 'permission'],
  [403, {}, { message: 'Resource not accessible by personal access token' }, 'permission'],
  [403, { 'retry-after': '60' }, { message: 'secondary rate limit' }, 'rate_limit'],
  [403, { 'x-ratelimit-remaining': '0' }, { message: 'API rate limit exceeded' }, 'rate_limit'],
  [403, {}, { message: 'Repository access blocked' }, 'unknown'],
  [404, {}, { message: 'Not Found' }, 'missing'],
  [429, {}, { message: 'Too Many Requests' }, 'rate_limit'],
  [500, {}, { message: 'Server Error' }, 'unknown'],
])('preserves the github-read reason for HTTP %i %j', async (status, headers, body, reason) => {
  const response = new Response(JSON.stringify(body), { status, headers });
  const transport = createGithubTransport({
    token: 'read-token',
    now: () => 0,
    fetch: async () => response,
  });
  await expect(transport.readRepository(repo)).resolves.toEqual({
    kind: 'unavailable',
    reason,
  });
  expect(response.bodyUsed).toBe(true);
});

test.each([
  ['invalid JSON', new TextEncoder().encode('{"private":')],
  ['invalid UTF-8', new Uint8Array([0x22, 0xff, 0x22])],
])('reports a 200 response with %s as malformed', async (_label, body) => {
  const transport = createGithubTransport({
    token: 'read-token',
    now: () => 0,
    fetch: async () => new Response(body),
  });
  await expect(transport.readRepository(repo)).resolves.toEqual({
    kind: 'unavailable',
    reason: 'malformed',
  });
});

test.each([200, 403])(
  'stops reading an HTTP %i body once it exceeds the per-response bound',
  async (status) => {
    let pulled = 0;
    let cancelled = false;
    const chunk = new Uint8Array(256 * 1024).fill(32);
    const transport = createGithubTransport({
      token: 'read-token',
      now: () => 0,
      fetch: async () =>
        new Response(
          new ReadableStream({
            pull: (controller) => {
              pulled += 1;
              controller.enqueue(chunk);
            },
            cancel: () => void (cancelled = true),
          }),
          { status },
        ),
    });
    await expect(transport.readRepository(repo)).resolves.toEqual({
      kind: 'unavailable',
      reason: 'budget',
    });
    expect(cancelled).toBe(true);
    expect(pulled).toBeLessThanOrEqual(w2GithubLimits().maxResponseBytes / chunk.byteLength + 2);
  },
);

test('times out and cancels an error body that never finishes', async () => {
  vi.useFakeTimers();
  try {
    let cancelled = false;
    const transport = createGithubTransport({
      token: 'read-token',
      now: () => 0,
      fetch: async () =>
        new Response(new ReadableStream({ cancel: () => void (cancelled = true) }), {
          status: 403,
        }),
    });
    const pending = transport.readRepository(repo);
    await vi.advanceTimersByTimeAsync(w2GithubLimits().requestTimeoutMs);
    await expect(pending).resolves.toEqual({ kind: 'unavailable', reason: 'timeout' });
    expect(cancelled).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

test('limits a late request to the time left in the total deadline', async () => {
  vi.useFakeTimers();
  try {
    let clock = 0;
    const transport = createGithubTransport({
      token: 'read-token',
      now: () => clock,
      fetch: (_url, init) =>
        new Promise((_resolve, reject) =>
          init.signal?.addEventListener('abort', () => reject(new Error('aborted'))),
        ),
    });
    clock = w2GithubLimits().totalTimeoutMs - 1_000;
    const pending = transport.readRepository(repo);
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(pending).resolves.toEqual({
      kind: 'unavailable',
      reason: 'timeout',
    });
  } finally {
    vi.useRealTimers();
  }
});

describe('freshness reads and the shared evidence deadline', () => {
  const pastEvidenceDeadline = w2GithubLimits().totalTimeoutMs + 10_000;

  test('serves a freshness read after the shared deadline but still refuses a snapshot read', async () => {
    let clock = 0;
    const urls: string[] = [];
    const transport = createGithubTransport({
      token: 'read-token',
      now: () => clock,
      fetch: async (url) => {
        urls.push(url);
        return new Response('{}');
      },
    });
    clock = pastEvidenceDeadline;
    await expect(transport.readRun(repo, 401)).resolves.toMatchObject({
      kind: 'available',
    });
    expect(urls).toHaveLength(1);
    await expect(transport.readBlob(repo, 'a'.repeat(40))).resolves.toEqual({
      kind: 'unavailable',
      reason: 'budget',
    });
    expect(urls).toHaveLength(1);
  });

  test('refuses a freshness read after the job window without a request', async () => {
    let clock = 0;
    let requests = 0;
    const transport = createGithubTransport({
      token: 'read-token',
      now: () => clock,
      fetch: async () => {
        requests += 1;
        return new Response('{}');
      },
    });
    clock = jobWindowMs();
    await expect(transport.readRun(repo, 401)).resolves.toEqual({
      kind: 'unavailable',
      reason: 'budget',
    });
    expect(requests).toBe(0);
    // G1 requirement 9's exception: the always-run attempt's freshness reads, from publication's
    // reader, are sent at the same clock (src/publication-transport.test.ts pins their bound).
    const attempt = createPublicationTransport({
      appToken: 'app-token',
      githubToken: 'read-token',
      now: () => clock,
      startedAt: 0,
      fetch: async () => {
        requests += 1;
        return Response.json({ id: 401 });
      },
    });
    attempt.beginAttempt(() => undefined);
    await expect(attempt.freshnessReads.readRun(repo, 401)).resolves.toEqual({ id: 401 });
    expect(requests).toBe(1);
  });

  test('measures its windows from the supplied job start, not from when it was created', async () => {
    let clock = 100_000;
    let requests = 0;
    const transport = createGithubTransport({
      token: 'read-token',
      now: () => clock,
      startedAt: 0,
      fetch: async () => {
        requests += 1;
        return new Response('{}');
      },
    });
    // 240 s after the job start, but only 140 s after the transport existed.
    clock = w2GithubLimits().totalTimeoutMs;
    await expect(transport.readBlob(repo, 'a'.repeat(40))).resolves.toEqual({
      kind: 'unavailable',
      reason: 'budget',
    });
    clock = jobWindowMs();
    await expect(transport.readRun(repo, 401)).resolves.toEqual({
      kind: 'unavailable',
      reason: 'budget',
    });
    expect(requests).toBe(0);
  });

  test('serves reads right up to each window when the job started after time zero', async () => {
    const started = 20_000;
    let clock = 50_000;
    const transport = createGithubTransport({
      token: 'read-token',
      now: () => clock,
      startedAt: started,
      fetch: async () => new Response('{}'),
    });
    clock = started + w2GithubLimits().totalTimeoutMs - 1_000;
    await expect(transport.readBlob(repo, 'a'.repeat(40))).resolves.toMatchObject({
      kind: 'available',
    });
    clock = started + jobWindowMs() - 1_000;
    await expect(transport.readRun(repo, 401)).resolves.toMatchObject({
      kind: 'available',
    });
  });

  test.each([
    ['after the shared deadline', pastEvidenceDeadline, w2GithubLimits().requestTimeoutMs],
    ['near the job end', jobWindowMs() - 1_000, 1_000],
  ])(
    'times a freshness read made %s out at the smaller of the request timeout and the time left',
    async (_name, at, timeout) => {
      vi.useFakeTimers();
      try {
        const started = 20_000;
        let clock = 50_000;
        const transport = createGithubTransport({
          token: 'read-token',
          now: () => clock,
          startedAt: started,
          fetch: (_url, init) =>
            new Promise((_resolve, reject) =>
              init.signal?.addEventListener('abort', () => reject(new Error('aborted'))),
            ),
        });
        clock = started + at;
        let settled = false;
        const pending = transport.readRun(repo, 401).then((result) => {
          settled = true;
          return result;
        });
        await vi.advanceTimersByTimeAsync(timeout - 1);
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        await expect(pending).resolves.toEqual({
          kind: 'unavailable',
          reason: 'timeout',
        });
      } finally {
        vi.useRealTimers();
      }
    },
  );
});

type Transport = ReturnType<typeof createGithubTransport>;
const snapshotRead = (transport: Transport) => transport.readBlob(repo, 'a'.repeat(40));
const freshnessRead = (transport: Transport) => transport.readRun(repo, 401);
const budget = { kind: 'unavailable', reason: 'budget' } as const;

test.each([
  ['snapshot', snapshotRead, 'snapshot', 200],
  ['freshness', freshnessRead, 'freshness', 17],
] as const)(
  'refuses a %s read after its own request share',
  async (_name, read, share, requests) => {
    expect(w2GithubLimits()[share].maxRequests).toBe(requests);
    const transport = createGithubTransport({
      token: 'read-token',
      now: () => 0,
      fetch: async () => new Response('{}'),
    });
    for (let index = 0; index < requests; index += 1)
      await expect(read(transport)).resolves.toMatchObject({
        kind: 'available',
      });
    await expect(read(transport)).resolves.toEqual(budget);
  },
);

test('an exhausted snapshot share cannot starve freshness reads, and the reverse', async () => {
  const transport = createGithubTransport({
    token: 'read-token',
    now: () => 0,
    fetch: async () => new Response('{}'),
  });
  for (let index = 0; index < w2GithubLimits().snapshot.maxRequests; index += 1)
    await snapshotRead(transport);
  await expect(snapshotRead(transport)).resolves.toEqual(budget);
  for (let index = 0; index < w2GithubLimits().freshness.maxRequests; index += 1)
    await expect(freshnessRead(transport)).resolves.toMatchObject({ kind: 'available' });
  await expect(freshnessRead(transport)).resolves.toEqual(budget);
  await expect(snapshotRead(transport)).resolves.toEqual(budget);
});

test('puts every freshness endpoint on the reserve and every snapshot endpoint on the snapshot share', async () => {
  const sha = 'a'.repeat(40);
  const reads = {
    freshness: [
      (t: Transport) => t.readWorkflow(repo, 'ci.yml'),
      (t: Transport) => t.readWorkflowById(repo, 301),
      (t: Transport) => t.readRun(repo, 401),
      (t: Transport) => t.readPullRequest(repo, 42),
      (t: Transport) => t.readComparison(repo, sha, sha),
    ],
    snapshot: [
      (t: Transport) => t.readRepository(repo),
      (t: Transport) => t.readCommit(repo, 'main'),
      (t: Transport) => t.readTree(repo, sha),
      (t: Transport) => t.readBlob(repo, sha),
    ],
  };
  for (const [share, other] of [
    ['freshness', 'snapshot'],
    ['snapshot', 'freshness'],
  ] as const) {
    for (const read of reads[share]) {
      const transport = createGithubTransport({
        token: 'read-token',
        now: () => 0,
        fetch: async () => new Response('{}'),
      });
      // Spend this share to zero through a different endpoint of the same class, then read.
      for (let index = 0; index < w2GithubLimits()[share].maxRequests; index += 1)
        await (share === 'snapshot' ? snapshotRead : freshnessRead)(transport);
      await expect(read(transport)).resolves.toEqual(budget);
      // The other share is untouched.
      await expect(
        (other === 'snapshot' ? snapshotRead : freshnessRead)(transport),
      ).resolves.toMatchObject({ kind: 'available' });
    }
  }
});

test.each([
  ['snapshot', snapshotRead],
  ['freshness', freshnessRead],
] as const)(
  "stops a %s read at that share's byte limit and leaves the other share alone",
  async (share, read) => {
    const chunk = JSON.stringify({ pad: 'x'.repeat(w2GithubLimits().maxResponseBytes - 32) });
    const transport = createGithubTransport({
      token: 'read-token',
      now: () => 0,
      fetch: async () => new Response(chunk),
    });
    let reads = 0;
    for (;;) {
      const result = await read(transport);
      if (result.kind === 'unavailable') {
        expect(result).toEqual(budget);
        break;
      }
      reads += 1;
      expect(reads).toBeLessThan(20);
    }
    expect(reads).toBeLessThanOrEqual(
      Math.ceil(w2GithubLimits()[share].maxTotalBytes / w2GithubLimits().maxResponseBytes),
    );
    const other = share === 'snapshot' ? freshnessRead : snapshotRead;
    await expect(other(transport)).resolves.toMatchObject({
      kind: 'available',
    });
  },
);

test('reads runs, pull requests, comparisons, and workflows by ID from the fixed origin', async () => {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => new Response('{"ok":true}'));
  const transport = createGithubTransport({
    token: 'read-token',
    now: () => 0,
    fetch,
  });
  const odd = { id: 101, owner: 'space name', name: 'consumer/name' };
  await transport.readRun(odd, 401);
  await transport.readPullRequest(odd, 42);
  await transport.readComparison(odd, 'a'.repeat(40), 'b'.repeat(40));
  await transport.readWorkflowById(odd, 301);
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([
    'https://api.github.com/repos/space%20name/consumer%2Fname/actions/runs/401',
    'https://api.github.com/repos/space%20name/consumer%2Fname/pulls/42',
    `https://api.github.com/repos/space%20name/consumer%2Fname/compare/${'a'.repeat(40)}...${'b'.repeat(40)}`,
    'https://api.github.com/repos/space%20name/consumer%2Fname/actions/workflows/301',
  ]);
});

test.each([
  ['a refspec', 'main', 'b'.repeat(40)],
  ['a path escape', '../x', 'b'.repeat(40)],
  ['an uppercase SHA', 'A'.repeat(40), 'b'.repeat(40)],
])('rejects a comparison with %s before any request', async (_label, base, head) => {
  const fetch = vi.fn(async () => new Response('{}'));
  const transport = createGithubTransport({
    token: 'read-token',
    now: () => 0,
    fetch,
  });
  await expect(transport.readComparison(repo, base, head)).resolves.toEqual({
    kind: 'unavailable',
    reason: 'malformed',
  });
  expect(fetch).not.toHaveBeenCalled();
});

test.each([
  ['a run ID of zero', (t: ReturnType<typeof createGithubTransport>) => t.readRun(repo, 0)],
  [
    'a fractional pull number',
    (t: ReturnType<typeof createGithubTransport>) => t.readPullRequest(repo, 1.5),
  ],
  [
    'a negative workflow ID',
    (t: ReturnType<typeof createGithubTransport>) => t.readWorkflowById(repo, -1),
  ],
])('rejects %s before any request', async (_label, read) => {
  const fetch = vi.fn(async () => new Response('{}'));
  const transport = createGithubTransport({
    token: 'read-token',
    now: () => 0,
    fetch,
  });
  await expect(read(transport)).resolves.toEqual({
    kind: 'unavailable',
    reason: 'malformed',
  });
  expect(fetch).not.toHaveBeenCalled();
});

// Test 1 for the configurable limits the GitHub transport reads (SPEC-limit-register Verification,
// Amended L12): a run whose config sets the limit below its default stops at the setting.
test('limits.evidence.deadlineMs below its default: a snapshot read stops at the setting, freshness reads go on', async () => {
  const deadline = 120_000;
  expect(deadline).toBeLessThan(limit('evidence.envelope.totalTimeoutMs'));
  await atSettings({ 'limits.evidence.deadlineMs': deadline }, async () => {
    let clock = 0;
    const transport = createGithubTransport({
      token: 'read-token',
      now: () => clock,
      fetch: async () => new Response('{}'),
    });
    expect(w2GithubLimits().totalTimeoutMs).toBe(deadline);
    clock = deadline - 1;
    await expect(snapshotRead(transport)).resolves.toMatchObject({ kind: 'available' });
    clock = deadline;
    await expect(snapshotRead(transport)).resolves.toEqual(budget);
    await expect(freshnessRead(transport)).resolves.toMatchObject({ kind: 'available' });
  });
});

test('limits.githubRequests.snapshot below its default: the snapshot share stops at the setting with budget', async () => {
  const share = 20;
  await atSettings({ 'limits.githubRequests.snapshot': share }, async () => {
    const transport = createGithubTransport({
      token: 'read-token',
      now: () => 0,
      fetch: async () => new Response('{}'),
    });
    for (let index = 0; index < share; index += 1)
      await expect(snapshotRead(transport)).resolves.toMatchObject({ kind: 'available' });
    await expect(snapshotRead(transport)).resolves.toEqual(budget);
    await expect(freshnessRead(transport)).resolves.toMatchObject({ kind: 'available' });
  });
});

test('limits.evidenceBytes.snapshot below its default: the snapshot bytes stop at the setting with budget', async () => {
  const share = 4 * 1024 * 1024;
  await atSettings({ 'limits.evidenceBytes.snapshot': share }, async () => {
    const chunk = JSON.stringify({ pad: 'x'.repeat(w2GithubLimits().maxResponseBytes - 32) });
    const size = Buffer.byteLength(chunk);
    const transport = createGithubTransport({
      token: 'read-token',
      now: () => 0,
      fetch: async () => new Response(chunk),
    });
    let reads = 0;
    while ((await snapshotRead(transport)).kind === 'available') reads += 1;
    // Every whole read that fits the setting is served, and none past it.
    expect(reads).toBe(Math.floor(share / size));
    await expect(snapshotRead(transport)).resolves.toEqual(budget);
    await expect(freshnessRead(transport)).resolves.toMatchObject({ kind: 'available' });
  });
});

const WATCH_REPOSITORY = Object.freeze({ id: 101, owner: 'example', name: 'consumer' });

test("the watch share runs to the job window, past the snapshot's own time bound", async () => {
  // The watch runs while evidence and the model work, long after the snapshot's bound has passed.
  let clock = limit('github.totalTimeoutMs');
  const transport = createGithubTransport({
    token: 'read-token',
    now: () => clock,
    startedAt: 0,
    fetch: async () => new Response('{}'),
  });
  expect(limit('github.totalTimeoutMs')).toBeLessThan(jobWindowMs());
  await expect(transport.watch.readRun(repo, 401)).resolves.toMatchObject({ kind: 'available' });
  clock = jobWindowMs();
  await expect(transport.watch.readRun(repo, 401)).resolves.toEqual({
    kind: 'unavailable',
    reason: 'budget',
  });
});

test("the watch share is its own: refused past its size, apart from the checkpoints' share", async () => {
  // G1 requirement 15: the watch's reads never spend the checkpoints' freshness share, and its own
  // share refuses a read past freshness.watch.maxRequests without sending it.
  const sent: string[] = [];
  const transport = createGithubTransport({
    token: 'read-token',
    now: () => 0,
    fetch: async (url) => {
      sent.push(url);
      return Response.json({ id: 401 });
    },
  });
  const watchReads = limit('freshness.watch.maxRequests');
  for (let index = 0; index < watchReads; index += 1)
    await expect(transport.watch.readRun(WATCH_REPOSITORY, 401)).resolves.toMatchObject({
      kind: 'available',
    });
  await expect(transport.watch.readPullRequest(WATCH_REPOSITORY, 42)).resolves.toEqual({
    kind: 'unavailable',
    reason: 'budget',
  });
  expect(sent).toHaveLength(watchReads);
  expect(transport.spent().freshness).toEqual({ requests: 0, bytes: 0 });
  await expect(transport.readRun(WATCH_REPOSITORY, 401)).resolves.toMatchObject({
    kind: 'available',
  });
  expect(transport.spent().freshness.requests).toBe(1);
  expect(transport.spent().watch.bytes).toBeLessThanOrEqual(limit('freshness.watch.maxTotalBytes'));
});

test('refuses a watch response over its own cap, below the GitHub response cap', async () => {
  // A moved head padded between the watch cap and the GitHub cap: the checkpoints read it, the
  // watch refuses it, and the watch stops reading at its cap.
  const chunk = 64 * 1024;
  const size = (limit('freshness.watch.maxResponseBytes') + limit('github.maxResponseBytes')) / 2;
  expect(size).toBeGreaterThan(limit('freshness.watch.maxResponseBytes'));
  expect(size).toBeLessThan(limit('github.maxResponseBytes'));
  const body = JSON.stringify({ number: 42, head: { sha: 'c'.repeat(40) }, pad: '' });
  const padded = body.replace('"pad":""', `"pad":"${'x'.repeat(size - body.length)}"`);
  let consumed = 0;
  const transport = createGithubTransport({
    token: 'read-token',
    now: () => 0,
    fetch: async () => {
      const bytes = new TextEncoder().encode(padded);
      let offset = 0;
      return new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            if (offset >= bytes.length) return controller.close();
            const next = bytes.subarray(offset, offset + chunk);
            offset += next.length;
            consumed += next.length;
            controller.enqueue(next);
          },
        }),
        { status: 200 },
      );
    },
  });
  await expect(transport.watch.readPullRequest(WATCH_REPOSITORY, 42)).resolves.toEqual({
    kind: 'unavailable',
    reason: 'budget',
  });
  // The read stops at the cap: the chunk that crossed it, plus the one the stream pulls ahead.
  expect(consumed).toBeLessThanOrEqual(limit('freshness.watch.maxResponseBytes') + 2 * chunk);
  expect(consumed).toBeLessThan(size);
  consumed = 0;
  await expect(transport.readPullRequest(WATCH_REPOSITORY, 42)).resolves.toMatchObject({
    kind: 'available',
    value: { head: { sha: 'c'.repeat(40) } },
  });
  expect(consumed).toBe(size);
});
