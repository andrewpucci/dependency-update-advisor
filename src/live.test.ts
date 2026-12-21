import { expect, test } from 'vite-plus/test';
import { BASE, HEAD, NEXT, eventFile, mockGithub } from '../tests/parity/startup-github.js';
import { upstreamScenario } from '../tests/parity/upstream.js';
import { EXIT_CODE } from './format.js';
import { runLiveReview, type LiveDependencies } from './live.js';
import { holdEvent } from './pipeline.js';
import type { LiveRuntime } from './runtime.js';

const SLUG = 'example-reviewer';
const APP_ID = 7;
const BOT_ID = 9001;
const APP_TOKEN = 'Bearer app-token';
const READ_TOKEN = 'Bearer read-token';
const ORIGIN = 'https://api.github.com';
const REPO = '/repos/example/consumer';
const RUNTIME: LiveRuntime = Object.freeze({
  githubToken: 'read-token',
  appToken: 'app-token',
  llmApiKey: 'model-key',
  repository: { id: 101, owner: 'example', name: 'consumer' },
  workflowPath: '.github/workflows/ci.yml',
  workflowFile: 'ci.yml',
  jobTimeoutMinutes: 18,
  reviewerRunId: 501,
  reviewerRunAttempt: 1,
  appSlug: SLUG,
});

type Sent = Readonly<{ origin: string; method: string; path: string; token: string | null }>;
type Status = Record<string, unknown> & { id: number; state: string; description: string };
type Comment = Record<string, unknown> & { id: number; body: string };
/** Answers a request before the fake does, or returns undefined to let it answer. */
type Intercept = (request: Sent, body: unknown) => Response | Promise<Response> | undefined;

/**
 * T1's and the snapshot's fake GitHub (the startup fixture), plus the App identity reads, the head's
 * statuses, and the PR's comments, which it keeps as GitHub does. It records the origin, method,
 * path, and token of every request, model and public reads included.
 */
function liveGithub(
  options: {
    intercept?: Intercept;
    statuses?: Status[];
    comments?: Comment[];
    github?: Parameters<typeof mockGithub>[0];
  } = {},
) {
  const base = mockGithub(options.github);
  const sent: Sent[] = [];
  const statuses: Status[] = [...(options.statuses ?? [])];
  const comments: Comment[] = [...(options.comments ?? [])];
  let created = 0;
  const createdAt = () =>
    new Date(Date.parse('2026-12-20T10:30:00Z') + 1000 * created++).toISOString();
  const bot = { id: BOT_ID, login: `${SLUG}[bot]`, type: 'Bot' };
  const issueUrl = `${ORIGIN}${REPO}/issues/42`;
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const parsed = new URL(url);
    const request: Sent = {
      origin: parsed.origin,
      method: init.method ?? 'GET',
      path: decodeURIComponent(parsed.pathname),
      token: new Headers(init.headers).get('authorization'),
    };
    sent.push(request);
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    const intercepted = options.intercept?.(request, body);
    if (intercepted) return intercepted;
    const app = request.token === APP_TOKEN;
    const key = `${request.method} ${request.path}`;
    if (parsed.origin === ORIGIN) {
      // GitHub answers a private App's read only to an App token (Task 2).
      if (key === `GET /apps/${SLUG}`)
        return app
          ? Response.json({ id: APP_ID, slug: SLUG })
          : new Response(null, { status: 403 });
      if (key === `GET /users/${SLUG}[bot]`) return Response.json(bot);
      const appRoute =
        request.path === `${REPO}/commits/${HEAD}/statuses` ||
        request.path === `${REPO}/statuses/${HEAD}` ||
        request.path.startsWith(`${REPO}/issues/`);
      if (appRoute && !app) return new Response(null, { status: 403 });
      if (key === `GET ${REPO}/commits/${HEAD}/statuses`) return Response.json(statuses);
      if (key === `POST ${REPO}/statuses/${HEAD}`) {
        const record: Status = {
          id: 600 + statuses.length + 1,
          ...body,
          creator: bot,
          created_at: createdAt(),
        };
        statuses.unshift(record);
        return Response.json(record, { status: 201 });
      }
      if (key === `GET ${REPO}/issues/42/comments`) return Response.json(comments);
      if (key === `POST ${REPO}/issues/42/comments`) {
        const comment: Comment = {
          id: 800 + comments.length + 1,
          body: body.body,
          user: bot,
          performed_via_github_app: { id: APP_ID },
          issue_url: issueUrl,
        };
        comments.push(comment);
        return Response.json(comment, { status: 201 });
      }
      const commentId = /^\/repos\/example\/consumer\/issues\/comments\/(\d+)$/u.exec(
        request.path,
      )?.[1];
      const comment = comments.find(({ id }) => String(id) === commentId);
      if (comment && request.method === 'GET') return Response.json(comment);
      if (comment && request.method === 'PATCH') {
        comment.body = body.body;
        return Response.json(comment);
      }
    }
    return base.fetch(url, init);
  };
  return { fetch, sent, statuses, comments };
}

async function live(
  github: ReturnType<typeof liveGithub>,
  overrides: Partial<LiveDependencies> & { signal?: (send: () => void) => void } = {},
) {
  const stderr: string[] = [];
  const summaries: string[] = [];
  let handler: () => void = () => undefined;
  const code = await runLiveReview({
    runtime: RUNTIME,
    event: { name: 'workflow_run', payload: holdEvent(JSON.parse(eventFile)) },
    fetch: github.fetch,
    now: () => 0,
    jobStartedAt: 0,
    wallNow: () => Date.parse('2026-12-20T11:00:00Z'),
    onSignal: (registered) => {
      handler = registered;
      overrides.signal?.(() => handler());
    },
    writeError: (line) => stderr.push(line),
    writeStepSummary: async (text) => {
      summaries.push(text);
    },
    delay: async () => undefined,
    ...overrides,
  });
  return { code, stderr, summaries };
}

const states = (github: ReturnType<typeof liveGithub>) =>
  github.statuses.map(({ state }) => state).reverse();

test('publishes a complete review: pending, the comment, then success, and exits 0', async () => {
  const github = liveGithub();
  const { code, stderr } = await live(github);
  expect(stderr).toEqual([
    'dependabot-review: published complete; analysis 0 calls, max split depth 0; status success.',
  ]);
  expect(code).toBe(0);
  expect(states(github)).toEqual(['pending', 'success']);
  expect(github.comments).toHaveLength(1);
});

test('sends the App token on exactly the allowed requests at GitHub, and nowhere else', async () => {
  const github = liveGithub();
  await live(github);
  const withApp = github.sent.filter(({ token }) => token === APP_TOKEN);
  expect(withApp.length).toBeGreaterThan(0);
  for (const { origin, method, path } of withApp) {
    expect(origin).toBe(ORIGIN);
    const allowed =
      (method === 'GET' && path === `/apps/${SLUG}`) ||
      (method === 'GET' && path === `${REPO}/commits/${HEAD}/statuses`) ||
      (method === 'POST' && path === `${REPO}/statuses/${HEAD}`) ||
      (method === 'GET' && path === `${REPO}/issues/42/comments`) ||
      (['GET', 'PATCH'].includes(method) &&
        /^\/repos\/example\/consumer\/issues\/comments\/\d+$/u.test(path)) ||
      (method === 'POST' && path === `${REPO}/issues/42/comments`);
    expect(allowed, `${method} ${path}`).toBe(true);
  }
});

test('reads the App with the App token and the bot user with github-token', async () => {
  const github = liveGithub();
  await live(github);
  const tokenOf = (path: string) =>
    github.sent.filter((request) => request.path === path).map(({ token }) => token);
  expect(tokenOf(`/apps/${SLUG}`)).toEqual([APP_TOKEN]);
  expect(tokenOf(`/users/${SLUG}[bot]`)).toEqual([READ_TOKEN]);
});

test('writes nothing and exits 0 for an ineligible run, making no App identity read', async () => {
  const github = liveGithub();
  const { code, stderr } = await live(github, {
    event: {
      name: 'workflow_run',
      payload: holdEvent({ ...JSON.parse(eventFile), action: 'requested' }),
    },
  });
  expect(code).toBe(0);
  expect(stderr).toEqual(['dependabot-review: event skipped (ineligible); nothing was published.']);
  expect(github.statuses).toHaveLength(0);
  expect(
    github.sent.some(({ path }) => path.startsWith('/apps/') || path.startsWith('/users/')),
  ).toBe(false);
});

test('signal during T1 verification: no pending write, no attempt, the job fails as cancelled', async () => {
  let send: () => void = () => undefined;
  const github = liveGithub({
    intercept: ({ path }) => {
      if (path === `${REPO}/actions/runs/401`) send();
      return undefined;
    },
  });
  const { code, stderr } = await live(github, { signal: (fire) => (send = fire) });
  expect(code).toBe(EXIT_CODE.cancelled);
  expect(stderr).toEqual([
    'dependabot-review: job cancelled at verification; status not recorded.',
  ]);
  expect(github.statuses).toHaveLength(0);
});

test('signal after pending: one always-run failure attempt, and the job fails as cancelled', async () => {
  let send: () => void = () => undefined;
  const github = liveGithub({
    intercept: ({ method, path }) => {
      // The comment listing starts the comment stage; the signal arrives as the comment is written.
      if (method === 'POST' && path === `${REPO}/issues/42/comments`) send();
      return undefined;
    },
  });
  const { code, stderr } = await live(github, { signal: (fire) => (send = fire) });
  expect(code).toBe(EXIT_CODE.cancelled);
  expect(stderr).toEqual(['dependabot-review: job cancelled at comment; status failure.']);
  expect(states(github)).toEqual(['pending', 'failure']);
});

test('a second signal starts no second attempt', async () => {
  let send: () => void = () => undefined;
  const github = liveGithub({
    intercept: ({ method, path }) => {
      if (method === 'POST' && path === `${REPO}/issues/42/comments`) {
        send();
        send();
      }
      if (method === 'POST' && path === `${REPO}/statuses/${HEAD}` && github.statuses.length > 0)
        send();
      return undefined;
    },
  });
  const { code } = await live(github, { signal: (fire) => (send = fire) });
  expect(code).toBe(EXIT_CODE.cancelled);
  expect(states(github)).toEqual(['pending', 'failure']);
});

test('no failure after a confirmed success, even when a signal follows', async () => {
  let send: () => void = () => undefined;
  let successes = 0;
  const github = liveGithub({
    intercept: ({ method, path }, body) => {
      if (
        method === 'POST' &&
        path === `${REPO}/statuses/${HEAD}` &&
        (body as { state: string }).state === 'success'
      )
        successes += 1;
      return undefined;
    },
  });
  const run = live(github, { signal: (fire) => (send = fire) });
  const { code } = await run;
  send();
  expect(code).toBe(0);
  expect(successes).toBe(1);
  expect(states(github)).toEqual(['pending', 'success']);
});

test('a rerun after a completed failure writes nothing and fails with the new-CI-attempt line', async () => {
  const github = liveGithub();
  await live(github);
  const terminal = github.statuses[0]!;
  terminal.state = 'failure';
  terminal.description = String(terminal.description).replace(
    'Review completed',
    'Review unavailable or incomplete',
  );
  const before = github.statuses.length;
  const { code, stderr } = await live(github);
  expect(code).toBe(EXIT_CODE.duplicateFailure);
  expect(stderr).toEqual([
    'dependabot-review: review already recorded failure; start a new CI attempt.',
  ]);
  expect(github.statuses).toHaveLength(before);
});

test('a rerun after a completed success writes nothing and exits 0', async () => {
  const github = liveGithub();
  await live(github);
  const before = github.statuses.length;
  const { code, stderr } = await live(github);
  expect(code).toBe(0);
  expect(stderr).toEqual(['dependabot-review: event skipped (duplicate); nothing was published.']);
  expect(github.statuses).toHaveLength(before);
});

test('a rerun of a still-pending attempt writes nothing and fails with the new-CI-attempt line', async () => {
  const github = liveGithub();
  await live(github);
  // Keep only the pending record, as a run cut off after its claim leaves it.
  github.statuses.shift();
  const { code, stderr } = await live(github);
  expect(code).toBe(EXIT_CODE.duplicateClaimed);
  expect(stderr).toEqual([
    'dependabot-review: review claimed by an earlier attempt; start a new CI attempt.',
  ]);
});

test('the App read with github-token fails: no write, the job fails before pending', async () => {
  const github = liveGithub({
    intercept: ({ path }) =>
      path === `/apps/${SLUG}` ? new Response(null, { status: 403 }) : undefined,
  });
  const { code, stderr } = await live(github);
  expect(code).toBe(EXIT_CODE.errorBeforePending);
  expect(stderr).toEqual([
    'dependabot-review: no publishable handoff (verification); nothing was published.',
  ]);
  expect(github.statuses).toHaveLength(0);
});

test('another writer takes the review after pending: no further write, the exclusion line', async () => {
  const github = liveGithub({
    intercept: ({ method, path }) => {
      if (method === 'GET' && path === `${REPO}/issues/42/comments` && github.statuses.length === 1)
        // A newer App record with a different identity, before the comment write.
        github.statuses.unshift({
          ...github.statuses[0]!,
          id: 699,
          description: 'Review in progress (CI run 401, attempt 2)',
          created_at: '2026-12-20T10:59:00Z',
        });
      return undefined;
    },
  });
  const { code, stderr } = await live(github);
  expect(code).toBe(EXIT_CODE.lost);
  expect(stderr).toEqual([
    "dependabot-review: another writer changed this review's status; nothing more was published.",
  ]);
  expect(github.comments).toHaveLength(0);
});

const FULL = { id: 101, full_name: 'example/consumer' };
const DEPENDABOT = { id: 201, login: 'dependabot[bot]', type: 'Bot' };
/** The PR as GitHub would show it with `change` applied. */
const pullRequest = (change: Record<string, unknown>) =>
  Response.json({
    number: 42,
    state: 'open',
    merged: false,
    user: DEPENDABOT,
    base: { ref: 'main', sha: BASE, repo: FULL },
    head: { sha: HEAD, repo: FULL },
    changed_files: 0,
    ...change,
  });
const isPr = (request: Sent) => request.method === 'GET' && request.path === `${REPO}/pulls/42`;
const lastState = (github: ReturnType<typeof liveGithub>) => github.statuses[0]?.state;
const listedComments = (github: ReturnType<typeof liveGithub>) =>
  github.sent.some(({ path }) => path === `${REPO}/issues/42/comments`);

test.each([
  [
    'head moved',
    { head: { sha: NEXT, repo: FULL } },
    0,
    'run obsolete (head-moved); nothing more was published.',
  ],
  [
    'closed or merged',
    { state: 'closed', merged: true },
    0,
    'run obsolete (closed); nothing more was published.',
  ],
  [
    'retargeted',
    { base: { ref: 'develop', sha: BASE, repo: FULL } },
    EXIT_CODE.obsoleteNeedsAttempt,
    'run obsolete (retargeted); start a new CI attempt.',
  ],
] as const)(
  'obsolete after pending, %s: no further write, and its exit',
  async (_name, change, code, line) => {
    // From the stale-comment discovery on, after the pending write.
    const github: ReturnType<typeof liveGithub> = liveGithub({
      intercept: (request) =>
        isPr(request) && listedComments(github) ? pullRequest(change) : undefined,
    });
    const result = await live(github);
    expect(result.stderr).toEqual([`dependabot-review: ${line}`]);
    expect(result.code).toBe(code);
    expect(states(github)).toEqual(['pending']);
    expect(github.comments).toHaveLength(0);
  },
);

test('PR merged between the comment write and the terminal status: no status write, the job succeeds', async () => {
  const github: ReturnType<typeof liveGithub> = liveGithub({
    intercept: (request) =>
      isPr(request) && github.comments.length > 0
        ? pullRequest({ state: 'closed', merged: true })
        : undefined,
  });
  const { code, stderr } = await live(github);
  expect(stderr).toEqual(['dependabot-review: run obsolete (closed); nothing more was published.']);
  expect(code).toBe(0);
  expect(github.comments).toHaveLength(1);
  expect(states(github)).toEqual(['pending']);
});

test('a rejected comment write records failure, and the line names the comment stage', async () => {
  const github = liveGithub({
    intercept: ({ method, path }) =>
      method === 'POST' && path === `${REPO}/issues/42/comments`
        ? new Response(null, { status: 500 })
        : undefined,
  });
  const { code, stderr } = await live(github);
  expect(stderr).toEqual([
    'dependabot-review: published complete at comment; analysis 0 calls, max split depth 0; status failure.',
  ]);
  expect(code).toBe(EXIT_CODE.recordedFailure);
  expect(states(github)).toEqual(['pending', 'failure']);
});

test("comment write fails, then T2's gate before failure finds the PR merged: the after-pending row", async () => {
  let failed = false;
  const github = liveGithub({
    intercept: (request) => {
      if (request.method === 'POST' && request.path === `${REPO}/issues/42/comments`) {
        failed = true;
        return new Response(null, { status: 500 });
      }
      return failed && isPr(request) ? pullRequest({ state: 'closed', merged: true }) : undefined;
    },
  });
  const { code, stderr } = await live(github);
  expect(stderr).toEqual([
    'dependabot-review: publication failed at comment; failure status not recorded.',
  ]);
  expect(code).toBe(EXIT_CODE.errorAfterPending);
  expect(states(github)).toEqual(['pending']);
});

test("T2's check after a confirmed success fails: the success stands and the job fails", async () => {
  const github: ReturnType<typeof liveGithub> = liveGithub({
    intercept: (request) =>
      isPr(request) && lastState(github) === 'success'
        ? new Response(null, { status: 500 })
        : undefined,
  });
  const { code, stderr } = await live(github);
  expect(stderr).toEqual([
    'dependabot-review: published complete; analysis 0 calls, max split depth 0; status success; recheck failed at terminal.',
  ]);
  expect(code).toBe(EXIT_CODE.recheckFailed);
  expect(states(github)).toEqual(['pending', 'success']);
  // A confirmed terminal status means no always-run attempt, not even its deciding read; T2's
  // post-write check stops at its failed freshness read before any ownership read.
  const writes = github.sent.flatMap((request, index) =>
    request.method === 'POST' && request.path === `${REPO}/statuses/${HEAD}` ? [index] : [],
  );
  expect(writes).toHaveLength(2);
  const after = github.sent.slice(writes[1]! + 1);
  expect(after.filter(({ path }) => path === `${REPO}/commits/${HEAD}/statuses`)).toEqual([]);
});

test("obsolete with a T1 cause at T2's check after a confirmed success: the job succeeds", async () => {
  const github: ReturnType<typeof liveGithub> = liveGithub({
    intercept: (request) =>
      isPr(request) && lastState(github) === 'success'
        ? pullRequest({ head: { sha: NEXT, repo: FULL } })
        : undefined,
  });
  const { code, stderr } = await live(github);
  expect(stderr).toEqual([
    'dependabot-review: published complete; analysis 0 calls, max split depth 0; status success; run obsolete (head-moved) afterward.',
  ]);
  expect(code).toBe(0);
});

test("lost at T2's check after a confirmed success: the success stands and the exclusion line fails the job", async () => {
  let added = false;
  const github: ReturnType<typeof liveGithub> = liveGithub({
    intercept: (request) => {
      if (
        !added &&
        request.method === 'GET' &&
        request.path === `${REPO}/commits/${HEAD}/statuses` &&
        lastState(github) === 'success'
      ) {
        added = true;
        github.statuses.unshift({
          ...github.statuses[0]!,
          id: 699,
          state: 'pending',
          description: 'Review in progress (CI run 401, attempt 2)',
          created_at: '2026-12-20T10:59:00Z',
        });
      }
      return undefined;
    },
  });
  const { code, stderr } = await live(github);
  expect(stderr).toEqual([
    "dependabot-review: another writer changed this review's status; nothing more was published.",
  ]);
  expect(code).toBe(EXIT_CODE.lost);
  expect(github.statuses.map(({ state }) => state)).toContain('success');
  expect(github.statuses.filter(({ state }) => state === 'failure')).toHaveLength(0);
});

test('signal while pending is in flight and it lands: the attempt waits, finds it, and writes one failure', async () => {
  let send: () => void = () => undefined;
  const github = liveGithub({
    intercept: ({ method, path }, body) => {
      if (
        method === 'POST' &&
        path === `${REPO}/statuses/${HEAD}` &&
        (body as { state: string }).state === 'pending'
      )
        send();
      return undefined;
    },
  });
  const { code, stderr } = await live(github, { signal: (fire) => (send = fire) });
  expect(stderr).toEqual(['dependabot-review: job cancelled at pending; status failure.']);
  expect(code).toBe(EXIT_CODE.cancelled);
  expect(states(github)).toEqual(['pending', 'failure']);
});

test('sends the App token only on the allowed set while research and the model also run', async () => {
  const github = liveGithub({ github: { changes: await upstreamScenario() } });
  await live(github);
  const elsewhere = github.sent.filter(({ origin }) => origin !== ORIGIN);
  // The run really reached public registries and the model.
  expect(elsewhere.length).toBeGreaterThan(0);
  expect(github.sent.some(({ origin }) => origin === 'https://api.mistral.ai')).toBe(true);
  expect(elsewhere.filter(({ token }) => token === APP_TOKEN)).toEqual([]);
  for (const { path } of github.sent.filter(({ token }) => token === APP_TOKEN))
    expect(
      path === `/apps/${SLUG}` ||
        path === `${REPO}/commits/${HEAD}/statuses` ||
        path === `${REPO}/statuses/${HEAD}` ||
        path.startsWith(`${REPO}/issues/`),
      path,
    ).toBe(true);
});

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** A managed comment this App left for an earlier head. */
const previousComment = (head: string): Comment => ({
  id: 790,
  body: `<!-- dependabot-intelligent-review -->\n<!-- reviewed-head: ${head} -->\nOlder review`,
  user: { id: BOT_ID, login: `${SLUG}[bot]`, type: 'Bot' },
  performed_via_github_app: { id: APP_ID },
  issue_url: `${ORIGIN}${REPO}/issues/42`,
});
/** Rejects the comment write, whether T3 creates a comment or updates the previous one. */
const rejectComment: Intercept = ({ method, path }) =>
  (method === 'POST' && path === `${REPO}/issues/42/comments`) ||
  (method === 'PATCH' && path.startsWith(`${REPO}/issues/comments/`))
    ? new Response(null, { status: 500 })
    : undefined;

test('a previous comment for an older head puts the stale suffix on the failure description', async () => {
  const github = liveGithub({ comments: [previousComment(NEXT)], intercept: rejectComment });
  await live(github);
  expect(github.statuses[0]).toMatchObject({
    state: 'failure',
    description:
      'Review unavailable or incomplete. Previous comment is stale (CI run 401, attempt 1)',
  });
  // The pending write carries no suffix: discovery runs after it.
  expect(github.statuses[1]?.description).toBe('Review in progress (CI run 401, attempt 1)');
});

test('a previous comment for this head adds no stale suffix', async () => {
  const github = liveGithub({ comments: [previousComment(HEAD)], intercept: rejectComment });
  await live(github);
  expect(github.statuses[0]?.description).toBe(
    'Review unavailable or incomplete (CI run 401, attempt 1)',
  );
});

test('signal before the comment write: no comment is written, and one failure attempt', async () => {
  let send: () => void = () => undefined;
  let lists = 0;
  const github = liveGithub({
    intercept: ({ method, path }) => {
      // The second listing is T3's own, at the comment's gate; the first was the discovery.
      if (method === 'GET' && path === `${REPO}/issues/42/comments` && ++lists === 2) send();
      return undefined;
    },
  });
  const { code, stderr } = await live(github, { signal: (fire) => (send = fire) });
  expect(stderr).toEqual(['dependabot-review: job cancelled at comment; status failure.']);
  expect(code).toBe(EXIT_CODE.cancelled);
  expect(github.comments).toHaveLength(0);
  expect(states(github)).toEqual(['pending', 'failure']);
});

test('a pending write that landed but was not acknowledged: the attempt finds it and writes failure', async () => {
  let github: ReturnType<typeof liveGithub>;
  let answered = false;
  github = liveGithub({
    intercept: ({ method, path }, body) => {
      if (answered || method !== 'POST' || path !== `${REPO}/statuses/${HEAD}`) return undefined;
      answered = true;
      github.statuses.unshift({
        id: 601,
        ...(body as object),
        creator: { id: BOT_ID, login: `${SLUG}[bot]`, type: 'Bot' },
        created_at: '2026-12-20T10:40:00Z',
      } as unknown as Status);
      return new Response(null, { status: 502 });
    },
  });
  const { code, stderr } = await live(github);
  expect(stderr).toEqual([
    'dependabot-review: publication failed at pending; failure status recorded.',
  ]);
  expect(code).toBe(EXIT_CODE.errorAfterPending);
  expect(states(github)).toEqual(['pending', 'failure']);
});

test("retargeted at T2's check right after the pending write: no further write, the new-CI-attempt line", async () => {
  const github: ReturnType<typeof liveGithub> = liveGithub({
    intercept: (request) =>
      isPr(request) && github.statuses.length > 0 && !listedComments(github)
        ? pullRequest({ base: { ref: 'develop', sha: BASE, repo: FULL } })
        : undefined,
  });
  const { code, stderr } = await live(github);
  expect(stderr).toEqual(['dependabot-review: run obsolete (retargeted); start a new CI attempt.']);
  expect(code).toBe(EXIT_CODE.obsoleteNeedsAttempt);
  expect(states(github)).toEqual(['pending']);
});

test('the attempt decides only once an in-flight pending write settles, listed only then', async () => {
  // The record joins the list only when the write's response arrives, after the signal; a deciding
  // read made before that, and its lag re-read, would both miss it and write nothing.
  let send: () => void = () => undefined;
  let github: ReturnType<typeof liveGithub>;
  let held = false;
  github = liveGithub({
    intercept: ({ method, path }, body) => {
      if (held || method !== 'POST' || path !== `${REPO}/statuses/${HEAD}`) return undefined;
      held = true;
      send();
      return (async () => {
        await pause(50);
        const record = {
          id: 601,
          ...(body as object),
          creator: { id: BOT_ID, login: `${SLUG}[bot]`, type: 'Bot' },
          created_at: '2026-12-20T10:40:00Z',
        } as unknown as Status;
        github.statuses.unshift(record);
        return Response.json(record, { status: 201 });
      })();
    },
  });
  const { code, stderr } = await live(github, { signal: (fire) => (send = fire) });
  expect(stderr).toEqual(['dependabot-review: job cancelled at pending; status failure.']);
  expect(code).toBe(EXIT_CODE.cancelled);
  expect(states(github)).toEqual(['pending', 'failure']);
});
