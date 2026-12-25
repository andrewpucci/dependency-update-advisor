import { expect, test, vi } from 'vite-plus/test';
import { ReadFailure } from './event.js';
import {
  buildRegister as buildRegisterAt,
  definitionsOf,
  limit,
  REGISTER,
  withRunLimits,
  type LimitDefinition,
} from './limits.js';
import { createPublicationTransport } from './publication-transport.js';
import { createGithubTransport } from './runtime.js';

const REPOSITORY = Object.freeze({ id: 101, owner: 'example', name: 'consumer' });
const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const ORIGIN = 'https://api.github.com';

type Sent = { url: URL; method: string; authorization: string | null; body: unknown };

/** A fake GitHub that records every request and answers from `respond`. */
function fakeGithub(respond: (request: Sent) => Response | Promise<Response>) {
  const sent: Sent[] = [];
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    const request = {
      url: new URL(url),
      method: init.method ?? 'GET',
      authorization: headers.get('authorization'),
      body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
    };
    sent.push(request);
    return respond(request);
  });
  return { sent, fetch };
}

function transportFor(fetch: (url: string, init: RequestInit) => Promise<Response>, now = () => 0) {
  return createPublicationTransport({
    appToken: 'app-token',
    githubToken: 'read-token',
    fetch,
    now,
    startedAt: 0,
  });
}

/** A run whose register has `values` in place of the defaults. */
function withValues<T>(values: Readonly<Record<string, number>>, work: () => T): T {
  const definitions = definitionsOf(REGISTER).map((definition): LimitDefinition =>
    definition.id in values ? { ...definition, value: values[definition.id]! } : definition,
  );
  return withRunLimits({ definitions, register: buildRegisterAt(definitions) }, work);
}

/** Comments the fake lists; a heavy one is one maximum-length comment of control characters. */
function comment(id: number, heavy = false) {
  return {
    id,
    body: heavy ? '\u0001'.repeat(limit('github.comment.maxBodyBytes')) : `comment ${id}`,
    user: { id: 9, login: 'someone', type: 'User' },
  };
}

/** Serves `/issues/42/comments?per_page=s&page=p` from `comments`, echoing per_page in Link. */
function commentPages(comments: readonly ReturnType<typeof comment>[]) {
  return (request: Sent): Response => {
    const size = Number(request.url.searchParams.get('per_page'));
    const page = Number(request.url.searchParams.get('page'));
    const items = comments.slice((page - 1) * size, page * size);
    const link = (rel: string, target: number) =>
      `<${ORIGIN}/repositories/101/issues/42/comments?per_page=${size}&page=${target}>; rel="${rel}"`;
    const relations = [link('first', 1)];
    if (page * size < comments.length) relations.push(link('next', page + 1));
    if (page > 1) relations.push(link('prev', page - 1));
    return new Response(JSON.stringify(items), {
      status: 200,
      headers: { link: relations.join(', ') },
    });
  };
}

const pages = (sent: readonly Sent[]) =>
  sent.map(({ url }) => [
    Number(url.searchParams.get('page')),
    Number(url.searchParams.get('per_page')),
  ]);

test('has exactly these calls, so a new App-token route must be added here on purpose', () => {
  // The App token may approve and edit pull requests (#585), and no call here may do either.
  const transport = transportFor(fakeGithub(() => new Response('{}', { status: 200 })).fetch);
  expect(Object.keys(transport).toSorted()).toEqual([
    'beginAttempt',
    'createComment',
    'createStatus',
    'exhausted',
    'freshnessReads',
    'listComments',
    'listStatuses',
    'readApp',
    'readBotUser',
    'readComment',
    'spent',
    'updateComment',
  ]);
  expect(Object.keys(transport.freshnessReads).toSorted()).toEqual([
    'readComparison',
    'readPullRequest',
    'readRun',
  ]);
});

test('sends the App token only for its requests, and only to the fixed origin', async () => {
  const { sent, fetch } = fakeGithub(
    () => new Response(JSON.stringify({ id: 1 }), { status: 200 }),
  );
  const transport = transportFor(fetch);
  await transport.readApp('example-reviewer');
  await transport.listStatuses(REPOSITORY, HEAD, 1);
  await transport.createStatus({
    repository: REPOSITORY,
    sha: HEAD,
    state: 'pending',
    context: 'dependabot-review',
    target_url: 'https://github.com/example/consumer/actions/runs/501/attempts/2',
    description: 'Review in progress (CI run 401, attempt 1)',
  });
  await transport.readComment({ repository: REPOSITORY, commentId: 901 });
  await transport.createComment({ repository: REPOSITORY, pullNumber: 42, body: 'b' });
  await transport.updateComment({ repository: REPOSITORY, commentId: 901, body: 'b' });
  await transport.readBotUser('example-reviewer');
  await transport.freshnessReads.readRun(REPOSITORY, 401);
  await transport.freshnessReads.readPullRequest(REPOSITORY, 42);
  await transport.freshnessReads.readComparison(REPOSITORY, BASE, HEAD);
  expect(sent.map(({ url, method, authorization }) => [method, url.href, authorization])).toEqual([
    ['GET', `${ORIGIN}/apps/example-reviewer`, 'Bearer app-token'],
    [
      'GET',
      `${ORIGIN}/repos/example/consumer/commits/${HEAD}/statuses?per_page=100&page=1`,
      'Bearer app-token',
    ],
    ['POST', `${ORIGIN}/repos/example/consumer/statuses/${HEAD}`, 'Bearer app-token'],
    ['GET', `${ORIGIN}/repos/example/consumer/issues/comments/901`, 'Bearer app-token'],
    ['POST', `${ORIGIN}/repos/example/consumer/issues/42/comments`, 'Bearer app-token'],
    ['PATCH', `${ORIGIN}/repos/example/consumer/issues/comments/901`, 'Bearer app-token'],
    ['GET', `${ORIGIN}/users/example-reviewer%5Bbot%5D`, 'Bearer read-token'],
    ['GET', `${ORIGIN}/repos/example/consumer/actions/runs/401`, 'Bearer read-token'],
    ['GET', `${ORIGIN}/repos/example/consumer/pulls/42`, 'Bearer read-token'],
    ['GET', `${ORIGIN}/repos/example/consumer/compare/${BASE}...${HEAD}`, 'Bearer read-token'],
  ]);
  // The writes send only the fields GitHub needs.
  expect(sent[2]!.body).toEqual({
    state: 'pending',
    target_url: 'https://github.com/example/consumer/actions/runs/501/attempts/2',
    description: 'Review in progress (CI run 401, attempt 1)',
    context: 'dependabot-review',
  });
  expect(sent[4]!.body).toEqual({ body: 'b' });
  expect(sent[5]!.body).toEqual({ body: 'b' });
});

test.each([
  ['an App slug with a slash', () => transportFor(vi.fn()).readApp('a/b')],
  ['an empty App slug', () => transportFor(vi.fn()).readBotUser('')],
  ['a status list at page zero', () => transportFor(vi.fn()).listStatuses(REPOSITORY, HEAD, 0)],
  ['a status list for a short SHA', () => transportFor(vi.fn()).listStatuses(REPOSITORY, 'abc', 1)],
])('sends nothing for %s', async (_name, call) => {
  await expect(call()).resolves.toEqual({ kind: 'unavailable', reason: 'malformed' });
});

test('returns write responses whole and throws a fixed timeout or transport failure', async () => {
  const { fetch } = fakeGithub(
    () => new Response(JSON.stringify({ id: 601, state: 'pending' }), { status: 201 }),
  );
  const ok = transportFor(fetch);
  await expect(
    ok.createComment({ repository: REPOSITORY, pullNumber: 42, body: 'b' }),
  ).resolves.toEqual({ status: 201, data: { id: 601, state: 'pending' } });
  const failing = transportFor(
    vi.fn(async () => {
      throw new Error('private network detail');
    }),
  );
  await expect(
    failing.createComment({ repository: REPOSITORY, pullNumber: 42, body: 'b' }),
  ).rejects.toThrow('transport');
});

test('counts the job window from the job start, not from when the transport is made', async () => {
  const { sent, fetch } = fakeGithub(() => new Response('{}', { status: 200 }));
  const transport = createPublicationTransport({
    appToken: 'app-token',
    githubToken: 'read-token',
    fetch,
    now: () => limit('job.window'),
    startedAt: 0,
  });
  await expect(transport.readApp('example-reviewer')).resolves.toEqual({
    kind: 'unavailable',
    reason: 'budget',
  });
  expect(sent).toHaveLength(0);
});

test('reports a request cut by the end of the job window as a timeout, apart from a transport failure', async () => {
  // A timed-out write may still have landed, so T2 and T3 must tell it from a request that failed.
  // One millisecond of the window is left, so the request's timer is cut to it.
  const hanging = vi.fn(
    (_url: string, init: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      }),
  );
  const transport = transportFor(hanging, () => limit('job.window') - 1);
  await expect(
    transport.createComment({ repository: REPOSITORY, pullNumber: 42, body: 'b' }),
  ).rejects.toMatchObject({ kind: 'timeout' });
  await expect(transport.readApp('example-reviewer')).resolves.toEqual({
    kind: 'unavailable',
    reason: 'timeout',
  });
  await expect(transport.listComments({ repository: REPOSITORY, pullNumber: 42 })).resolves.toEqual(
    { complete: false, reason: 'timeout' },
  );
  await expect(transport.freshnessReads.readRun(REPOSITORY, 401)).rejects.toMatchObject({
    reason: 'timeout',
  });
  expect(hanging).toHaveBeenCalledTimes(4);
});

test('reads a status list page and says whether another follows', async () => {
  const { fetch } = fakeGithub(
    (request) =>
      new Response(JSON.stringify([{ id: 1 }]), {
        status: 200,
        headers: {
          link: `<${ORIGIN}/repositories/101/commits/${HEAD}/statuses?per_page=100&page=${Number(request.url.searchParams.get('page')) + 1}>; rel="next"`,
        },
      }),
  );
  await expect(transportFor(fetch).listStatuses(REPOSITORY, HEAD, 1)).resolves.toEqual({
    kind: 'available',
    value: [{ id: 1 }],
    next: true,
  });
});

test.each([
  ['a Link part that does not parse', 'not a link'],
  [
    'a next page on another origin',
    `<https://example.com/repositories/101/commits/${HEAD}/statuses?per_page=100&page=2>; rel="next"`,
  ],
  [
    'a next page at another size',
    `<${ORIGIN}/repositories/101/commits/${HEAD}/statuses?per_page=30&page=2>; rel="next"`,
  ],
  [
    'a next page that is not the following one',
    `<${ORIGIN}/repositories/101/commits/${HEAD}/statuses?per_page=100&page=5>; rel="next"`,
  ],
])(
  'reads a status page with %s as malformed, never as the end of the list',
  async (_name, link) => {
    // Read as the end, a truncated list could let replay report unseen (G1 requirement 4).
    const { fetch } = fakeGithub(
      () => new Response(JSON.stringify([{ id: 1 }]), { status: 200, headers: { link } }),
    );
    await expect(transportFor(fetch).listStatuses(REPOSITORY, HEAD, 1)).resolves.toEqual({
      kind: 'unavailable',
      reason: 'malformed',
    });
  },
);

test("a comment page cut by the share's bytes ends the listing as budget, never resent smaller", async () => {
  // Only a page over its own response bound walks the ladder; the share running out is final.
  const three = [comment(1), comment(2), comment(3)];
  const { sent, fetch } = fakeGithub(commentPages(three));
  const transport = createPublicationTransport({
    appToken: 'app-token',
    githubToken: 'read-token',
    fetch,
    now: () => 0,
    startedAt: 0,
    maxTotalBytes: 40,
  });
  await expect(transport.listComments({ repository: REPOSITORY, pullNumber: 42 })).resolves.toEqual(
    {
      complete: false,
      reason: 'budget',
    },
  );
  expect(sent).toHaveLength(1);
});

test("a write whose response is cut by the share's bytes is refused, not an unreadable answer", async () => {
  // An answer over its own bound is status 0; one cut because the share ran out is a refusal,
  // which the publisher reads as the share being spent.
  const { fetch } = fakeGithub(
    () => new Response(JSON.stringify({ id: 1, body: 'x'.repeat(100) }), { status: 201 }),
  );
  const transport = createPublicationTransport({
    appToken: 'app-token',
    githubToken: 'read-token',
    fetch,
    now: () => 0,
    startedAt: 0,
    maxTotalBytes: 40,
  });
  await expect(
    transport.createComment({ repository: REPOSITORY, pullNumber: 42, body: 'b' }),
  ).rejects.toThrow('refused');
  expect(transport.exhausted()).toBe(true);
});

test('a comment page with more items than it asked for is malformed', async () => {
  const many = Array.from({ length: 101 }, (_, index) => comment(index + 1));
  const { fetch } = fakeGithub(() => new Response(JSON.stringify(many), { status: 200 }));
  await expect(
    transportFor(fetch).listComments({ repository: REPOSITORY, pullNumber: 42 }),
  ).resolves.toEqual({ complete: false, reason: 'malformed' });
});

test('refuses the publication request past its share without sending it', async () => {
  // G1 requirement 13: publication is a reader of its own. Exhausting its share leaves the
  // pipeline's freshness share, in its own transport, untouched.
  const { sent, fetch } = fakeGithub(() => new Response('{}', { status: 200 }));
  const publication = transportFor(fetch);
  for (let index = 0; index < limit('publication.maxRequests'); index += 1)
    await expect(publication.readApp('example-reviewer')).resolves.toMatchObject({
      kind: 'available',
    });
  expect(sent).toHaveLength(61);
  await expect(publication.readApp('example-reviewer')).resolves.toEqual({
    kind: 'unavailable',
    reason: 'budget',
  });
  await expect(publication.freshnessReads.readRun(REPOSITORY, 401)).rejects.toBeInstanceOf(
    ReadFailure,
  );
  await expect(
    publication.createComment({ repository: REPOSITORY, pullNumber: 42, body: 'b' }),
  ).rejects.toThrow('refused');
  expect(sent).toHaveLength(61);
  expect(publication.spent()).toEqual({ requests: 61, bytes: 61 * 2 });
  const pipeline = createGithubTransport({ token: 'read-token', fetch, now: () => 0 });
  await expect(pipeline.readRun(REPOSITORY, 401)).resolves.toMatchObject({ kind: 'available' });
  expect(sent).toHaveLength(62);
});

test('reads a response over the GitHub response cap as a budget failure, except a comment page', async () => {
  const big = JSON.stringify({ body: 'x'.repeat(limit('github.maxResponseBytes')) });
  const { fetch } = fakeGithub(() => new Response(big, { status: 200 }));
  await expect(
    transportFor(fetch).readComment({ repository: REPOSITORY, commentId: 901 }),
  ).resolves.toMatchObject({ status: 0 });
});

test('lists one maximum-length comment of control characters on one page, over the GitHub response cap', async () => {
  // G1 requirement 13: the comment list has its own bound, so a page holding one maximum-length
  // comment fits even though it is over limit:github.maxResponseBytes.
  const comments = [comment(1), comment(2, true), comment(3), comment(4)];
  const page = JSON.stringify(comments);
  expect(Buffer.byteLength(page)).toBeGreaterThan(limit('github.maxResponseBytes'));
  expect(Buffer.byteLength(page)).toBeLessThan(limit('publication.commentList.maxResponseBytes'));
  const { sent, fetch } = fakeGithub(commentPages(comments));
  const result = await transportFor(fetch).listComments({ repository: REPOSITORY, pullNumber: 42 });
  expect(result).toEqual({ status: 200, complete: true, data: comments });
  expect(pages(sent)).toEqual([[1, 100]]);
  expect(sent[0]!.url.pathname).toBe('/repos/example/consumer/issues/42/comments');
  expect(sent[0]!.authorization).toBe('Bearer app-token');
});

test('lists past heavy comments down the chain and back up, asking for each page by its offset', async () => {
  // G1 requirement 13 and the plan's ladder row: 250 comments, maximum-length ones at offsets 120
  // and 121, with the listing's request bound at 17, the sequence's length.
  const comments = Array.from({ length: 250 }, (_, index) =>
    comment(index + 1, index === 120 || index === 121),
  );
  const { sent, fetch } = fakeGithub(commentPages(comments));
  const result = await withValues({ 'publication.commentListPages': 17 }, () =>
    transportFor(fetch).listComments({ repository: REPOSITORY, pullNumber: 42 }),
  );
  expect(result).toMatchObject({ status: 200, complete: true });
  expect(result).toEqual({ status: 200, complete: true, data: comments });
  expect(pages(sent)).toEqual([
    [1, 100],
    [2, 100],
    [3, 50],
    [5, 25],
    [21, 5],
    [22, 5],
    [23, 5],
    [24, 5],
    [25, 5],
    [121, 1],
    [122, 1],
    [123, 1],
    [124, 1],
    [125, 1],
    [6, 25],
    [4, 50],
    [3, 100],
  ]);
});

test('lists the recorded number of maximum-length comments within the page bound, and one more is an error', async () => {
  // The register entry for publication.commentListPages records that any 6 comments list in 10.
  const six = Array.from({ length: 6 }, (_, index) => comment(index + 1, true));
  const listed = fakeGithub(commentPages(six));
  await expect(
    transportFor(listed.fetch).listComments({ repository: REPOSITORY, pullNumber: 42 }),
  ).resolves.toEqual({ status: 200, complete: true, data: six });
  expect(listed.sent).toHaveLength(limit('publication.commentListPages'));
  expect(pages(listed.sent)).toEqual([
    [1, 100],
    [1, 50],
    [1, 25],
    [1, 5],
    [1, 1],
    [2, 1],
    [3, 1],
    [4, 1],
    [5, 1],
    [2, 5],
  ]);
  const seven = [...six, comment(7, true)];
  const failed = fakeGithub(commentPages(seven));
  await expect(
    transportFor(failed.fetch).listComments({ repository: REPOSITORY, pullNumber: 42 }),
  ).resolves.toEqual({ complete: false, reason: 'budget' });
  expect(failed.sent).toHaveLength(limit('publication.commentListPages'));
});

test.each([
  [
    'a page of size one over the bound',
    () =>
      new Response(
        JSON.stringify([
          { id: 1, body: 'x'.repeat(limit('publication.commentList.maxResponseBytes')) },
        ]),
        { status: 200 },
      ),
    5,
  ],
  [
    'an error body over the bound, which is not resent',
    () =>
      new Response('x'.repeat(limit('publication.commentList.maxResponseBytes') + 1), {
        status: 500,
      }),
    1,
  ],
  [
    'a short page that claims a next page',
    (request: Sent) =>
      new Response(JSON.stringify([comment(1)]), {
        status: 200,
        headers: {
          link: `<${ORIGIN}/repositories/101/issues/42/comments?per_page=${request.url.searchParams.get('per_page')}&page=2>; rel="next"`,
        },
      }),
    1,
  ],
  [
    'a Link relation for another page size',
    () =>
      new Response(JSON.stringify(Array.from({ length: 100 }, (_, index) => comment(index))), {
        status: 200,
        headers: {
          link: `<${ORIGIN}/repositories/101/issues/42/comments?per_page=30&page=2>; rel="next"`,
        },
      }),
    1,
  ],
  ['a page that is not a list', () => new Response(JSON.stringify({ id: 1 }), { status: 200 }), 1],
] as const)('fails a comment listing on %s', async (_name, respond, requests) => {
  const { sent, fetch } = fakeGithub(respond);
  const result = await transportFor(fetch).listComments({ repository: REPOSITORY, pullNumber: 42 });
  expect(result).toMatchObject({ complete: false });
  expect(result).not.toHaveProperty('data');
  expect(sent).toHaveLength(requests);
});

test('fails a comment listing whose resend a publication share refuses, without sending it', async () => {
  const comments = [comment(1, true), comment(2, true)];
  const { sent, fetch } = fakeGithub((request) =>
    request.url.pathname.includes('/apps/')
      ? new Response('{}', { status: 200 })
      : commentPages(comments)(request),
  );
  const transport = transportFor(fetch);
  for (let index = 0; index < limit('publication.maxRequests') - 1; index += 1)
    await transport.readApp('example-reviewer');
  // The first page is the share's last request; its resend would be one past it.
  await expect(transport.listComments({ repository: REPOSITORY, pullNumber: 42 })).resolves.toEqual(
    { complete: false, reason: 'budget' },
  );
  expect(sent).toHaveLength(limit('publication.maxRequests'));
  expect(pages(sent.slice(-1))).toEqual([[1, 100]]);
});

test('charges a refused comment page and its resend to the publication byte share', async () => {
  // The refused body is charged the bytes read up to the cut, including the chunk that crossed
  // the bound; then the resent page is charged whole.
  const MiB = 1024 * 1024;
  const refusedChunks = [MiB, MiB, MiB];
  const resent = JSON.stringify([comment(1)]);
  const { fetch } = fakeGithub((request) => {
    if (request.url.searchParams.get('per_page') === '100')
      return new Response(
        new ReadableStream({
          start(controller) {
            for (const size of refusedChunks) controller.enqueue(new Uint8Array(size).fill(32));
            controller.close();
          },
        }),
        { status: 200 },
      );
    return new Response(resent, { status: 200 });
  });
  const transport = transportFor(fetch);
  await expect(
    transport.listComments({ repository: REPOSITORY, pullNumber: 42 }),
  ).resolves.toMatchObject({ complete: true });
  // 2 MiB fits the bound exactly; the third chunk crosses it and is charged too.
  expect(transport.spent()).toEqual({
    requests: 2,
    bytes: 3 * MiB + Buffer.byteLength(resent),
  });
});

// G1 requirement 9: the always-run attempt's requests are exempt from the job window and bounded
// by the cancel grace instead.

test("the always-run attempt's reads and write are sent past the job window", async () => {
  const { sent, fetch } = fakeGithub(() => new Response('{"id":1}', { status: 201 }));
  const transport = transportFor(fetch, () => limit('job.window') + 60_000);
  transport.beginAttempt(() => undefined);
  await expect(transport.freshnessReads.readRun(REPOSITORY, 401)).rejects.toMatchObject({
    reason: 'unknown',
  });
  await expect(
    transport.createStatus({
      repository: REPOSITORY,
      sha: HEAD,
      state: 'failure',
      context: 'dependabot-review',
      target_url: 'https://github.com/example/consumer/actions/runs/501/attempts/2',
      description: 'Review unavailable or incomplete (CI run 401, attempt 1)',
    }),
  ).resolves.toEqual({ status: 201, data: { id: 1 } });
  expect(sent.map(({ method, url }) => `${method} ${url.pathname}`)).toEqual([
    'GET /repos/example/consumer/actions/runs/401',
    'POST /repos/example/consumer/statuses/' + HEAD,
  ]);
  // The share still applies to the attempt.
  expect(transport.spent().requests).toBe(2);
});

test.each([
  ['the cancel grace left', 5, (): number => 5],
  ['the request timeout', 60_000, (): number => limit('github.requestTimeoutMs')],
  [
    'the request timeout, before any signal',
    undefined,
    (): number => limit('github.requestTimeoutMs'),
  ],
] as const)(
  'bounds each attempt request by the lesser of the request timeout and the cancel grace: %s',
  async (_name, grace, bound) => {
    // The timer is captured, not waited on, so each side can be the smaller in turn.
    expect(limit('github.requestTimeoutMs')).toBeGreaterThan(5);
    expect(limit('github.requestTimeoutMs')).toBeLessThan(60_000);
    const delays: number[] = [];
    const timer = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      callback: () => void,
      delay?: number,
    ) => {
      delays.push(delay ?? 0);
      return setImmediate(callback) as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout);
    try {
      const hanging = vi.fn(
        (_url: string, init: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
          }),
      );
      const now = limit('job.window') + 1_000;
      const transport = transportFor(hanging, () => now);
      transport.beginAttempt(() => (grace === undefined ? undefined : now + grace));
      await expect(transport.freshnessReads.readRun(REPOSITORY, 401)).rejects.toMatchObject({
        reason: 'timeout',
      });
      expect(hanging).toHaveBeenCalledTimes(1);
      expect(delays).toEqual([bound()]);
    } finally {
      timer.mockRestore();
    }
  },
);
