import { expect, test, vi } from 'vite-plus/test';
import { BASE, HEAD, NEXT, eventFile, mockGithub } from '../tests/parity/startup-github.js';
import { upstreamScenario } from '../tests/parity/upstream.js';
import { EXIT_CODE } from './format.js';
import {
  buildRegister as buildRegisterAt,
  definitionsOf,
  limit,
  REGISTER,
  withRunLimits,
  type LimitDefinition,
} from './limits.js';
import { runLiveReview, type LiveDependencies, type SpentShares } from './live.js';
import * as pipelineModule from './pipeline.js';
import { holdEvent } from './pipeline.js';
import * as publicationModule from './publication.js';
import type { LiveRuntime } from './runtime.js';

vi.mock('./pipeline.js', async (original) => {
  const actual = await original<typeof import('./pipeline.js')>();
  return { ...actual, runReview: vi.fn(actual.runReview) };
});

vi.mock('./publication.js', async (original) => {
  const actual = await original<typeof import('./publication.js')>();
  return { ...actual, publishReview: vi.fn(actual.publishReview) };
});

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
type Intercept = (
  request: Sent,
  body: unknown,
  init: RequestInit,
) => Response | Promise<Response> | undefined;

/**
 * T1's and the snapshot's fake GitHub (the startup fixture), plus the App identity reads, the head's
 * statuses, and the PR's comments, which it keeps as GitHub does. It records the origin, method,
 * path, and token of every request, model and public reads included.
 */
function liveGithub(
  options: {
    intercept?: Intercept;
    /** Awaited before the fake answers a request it does not intercept, to hold it open. */
    hold?: (request: Sent) => Promise<void> | undefined;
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
    const intercepted = options.intercept?.(request, body, init);
    if (intercepted) return intercepted;
    await options.hold?.(request);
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
      if (key === `GET ${REPO}/commits/${HEAD}/statuses`) {
        // Newest first, paged as GitHub does, with a Link header naming the next page.
        const size = Number(parsed.searchParams.get('per_page') ?? 30);
        const page = Number(parsed.searchParams.get('page') ?? 1);
        const next =
          page * size < statuses.length
            ? `<${ORIGIN}/repositories/101/commits/${HEAD}/statuses?per_page=${size}&page=${page + 1}>; rel="next"`
            : null;
        return Response.json(statuses.slice((page - 1) * size, page * size), {
          headers: next ? { link: next } : {},
        });
      }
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
      if (key === `GET ${REPO}/issues/42/comments`) {
        // Pages as GitHub does, with a Link header naming the next page.
        const size = Number(parsed.searchParams.get('per_page') ?? 30);
        const page = Number(parsed.searchParams.get('page') ?? 1);
        const link = (rel: string, target: number) =>
          `<${ORIGIN}/repositories/101/issues/42/comments?per_page=${size}&page=${target}>; rel="${rel}"`;
        const relations = [link('first', 1)];
        if (page * size < comments.length) relations.push(link('next', page + 1));
        return Response.json(comments.slice((page - 1) * size, page * size), {
          headers: { link: relations.join(', ') },
        });
      }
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
  const { code, stderr } = await live(github, { signal: (fire) => (send = fire) });
  expect(code).toBe(EXIT_CODE.cancelled);
  expect(stderr).toEqual(['dependabot-review: job cancelled at comment; status failure.']);
  expect(states(github)).toEqual(['pending', 'failure']);
  // One deciding read sequence and one failure write. After the comment write the status list is
  // read five times: T3's post-write ownership check and T2's gate before the main path's refused
  // terminal write, then the attempt's deciding read and T2's gate before and after its one POST.
  // A second attempt adds a deciding read even though it writes nothing.
  const commentAt = github.sent.findIndex(
    ({ method, path }) => method === 'POST' && path === `${REPO}/issues/42/comments`,
  );
  const after = github.sent.slice(commentAt + 1).map(({ method, path }) => `${method} ${path}`);
  expect(after.filter((entry) => entry === `POST ${REPO}/statuses/${HEAD}`)).toHaveLength(1);
  expect(after.filter((entry) => entry === `GET ${REPO}/commits/${HEAD}/statuses`)).toHaveLength(5);
});

test('signal during the check after a confirmed success: no attempt, no failure, the job fails as cancelled', async () => {
  // The success write was acknowledged, so the attempt must not run: no failure write and no
  // deciding read (one would find success and write nothing, so only the request log shows it).
  let send: () => void = () => undefined;
  const github: ReturnType<typeof liveGithub> = liveGithub({
    intercept: (request) => {
      if (isPr(request) && states(github).at(-1) === 'success') send();
      return undefined;
    },
  });
  const { code, stderr } = await live(github, { signal: (fire) => (send = fire) });
  expect(stderr).toEqual(['dependabot-review: job cancelled at terminal; status success.']);
  expect(code).toBe(EXIT_CODE.cancelled);
  expect(states(github)).toEqual(['pending', 'success']);
  const successAt = github.sent.findLastIndex(
    ({ method, path }) => method === 'POST' && path === `${REPO}/statuses/${HEAD}`,
  );
  // The signal lands at T2's PR read; the ownership read after it, and any deciding read, are
  // never sent.
  expect(github.sent.slice(successAt + 1).map(({ path }) => path)).toEqual([
    `${REPO}/actions/runs/401`,
    `${REPO}/pulls/42`,
  ]);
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
  // The main path's failure landed: after it only T2's own check follows, no deciding read.
  const failureAt = github.sent.findLastIndex(
    ({ method, path }) => method === 'POST' && path === `${REPO}/statuses/${HEAD}`,
  );
  expect(github.sent.slice(failureAt + 1).map(({ path }) => path)).toEqual([
    `${REPO}/actions/runs/401`,
    `${REPO}/pulls/42`,
    `${REPO}/commits/${HEAD}/statuses`,
  ]);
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

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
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

test('discovery walks the page ladder past maximum-length comments to an older-head comment', async () => {
  // Two maximum-length comments of control characters put any page holding both over the response
  // bound, so only the ladder reaches the managed comment behind them (G1 requirement 13).
  const heavy = (id: number): Comment => ({
    id,
    body: '\u0001'.repeat(limit('github.comment.maxBodyBytes')),
    user: { id: 9, login: 'someone', type: 'User' },
    issue_url: `${ORIGIN}${REPO}/issues/42`,
  });
  const github = liveGithub({
    comments: [heavy(701), heavy(702), previousComment(NEXT)],
    intercept: rejectComment,
  });
  await live(github);
  expect(github.statuses[0]?.description).toBe(
    'Review unavailable or incomplete. Previous comment is stale (CI run 401, attempt 1)',
  );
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

const realRunReview = (await vi.importActual<typeof import('./pipeline.js')>('./pipeline.js'))
  .runReview;
const realPublishReview = (
  await vi.importActual<typeof import('./publication.js')>('./publication.js')
).publishReview;

test('D1 obsolete with a fresh or failing final check: the after-pending line at freshness, after one attempt', async () => {
  // The pipeline marks both cases finalCheckError (its own rows build them); the runner must route
  // the mark to the error row instead of publishing the hand-off as a recorded failure.
  vi.mocked(pipelineModule.runReview).mockImplementationOnce(async (input) => {
    const result = await realRunReview(input);
    return { ...result, finalCheckError: true } as typeof result;
  });
  const github = liveGithub();
  const { code, stderr } = await live(github);
  expect(stderr).toEqual([
    'dependabot-review: publication failed at freshness; failure status recorded.',
  ]);
  expect(code).toBe(EXIT_CODE.errorAfterPending);
  expect(states(github)).toEqual(['pending', 'failure']);
  expect(github.comments).toHaveLength(0);
});

test('a throw escaping the pipeline after the pending write: unclassified, after one attempt', async () => {
  vi.mocked(pipelineModule.runReview).mockImplementationOnce(async (input) => {
    await realRunReview(input);
    throw new Error('private detail');
  });
  const github = liveGithub();
  const { code, stderr } = await live(github);
  expect(stderr).toEqual([
    'dependabot-review: publication failed at unclassified; failure status recorded.',
  ]);
  expect(code).toBe(EXIT_CODE.errorAfterPending);
  expect(states(github)).toEqual(['pending', 'failure']);
});

test('a throw escaping the pipeline before the pending write: the before-pending row, no write', async () => {
  vi.mocked(pipelineModule.runReview).mockImplementationOnce(async () => {
    throw new Error('private detail');
  });
  const github = liveGithub();
  const { code, stderr } = await live(github);
  expect(stderr).toEqual([
    'dependabot-review: no publishable handoff (unclassified); nothing was published.',
  ]);
  expect(code).toBe(EXIT_CODE.errorBeforePending);
  expect(github.statuses).toHaveLength(0);
});

test('a throw escaping the publisher after a confirmed success: the success stands, no attempt', async () => {
  vi.mocked(publicationModule.publishReview).mockImplementationOnce(async (...args) => {
    await realPublishReview(...args);
    throw new Error('private detail');
  });
  const github = liveGithub();
  const { code, stderr } = await live(github);
  expect(stderr).toEqual([
    'dependabot-review: published complete; analysis 0 calls, max split depth 0; status success; recheck failed at terminal.',
  ]);
  expect(code).toBe(EXIT_CODE.recheckFailed);
  expect(states(github)).toEqual(['pending', 'success']);
});

test('each read draws on its own share, at exact counts on a full run and an obsolete one', async () => {
  // The GitHub freshness share: workflow resolution (2), T1's run, PR, and comparison (3), the check
  // after the claim (2), and the checks before research, before the model, and the final one
  // (3 x 2). Publication's share: the App and bot-user reads (2), the replay read (1), the pending
  // gate (2), the pending write (1), the post-pending check (3), the discovery (1), T3's list (1),
  // T3's gates (6), the comment write (1), T2's gates (6), and the terminal write (1). A stray read,
  // such as a check point or the bot-user read on the freshness share, moves both counts.
  const spent: SpentShares[] = [];
  await live(liveGithub(), { observe: (value) => spent.push(value) });
  expect(spent[0]?.github.freshness.requests).toBe(13);
  expect(spent[0]?.github.watch.requests).toBe(0);
  expect(spent[0]?.publication.requests).toBe(25);
  // Head moved from the discovery on: the check after the claim finds it, and nothing follows.
  const moved: ReturnType<typeof liveGithub> = liveGithub({
    intercept: (request) =>
      isPr(request) && listedComments(moved)
        ? pullRequest({ head: { sha: NEXT, repo: FULL } })
        : undefined,
  });
  await live(moved, { observe: (value) => spent.push(value) });
  expect(spent[1]?.github.freshness.requests).toBe(7);
  expect(spent[1]?.github.snapshot.requests).toBe(0);
  expect(spent[1]?.publication.requests).toBe(10);
});

test("publication's share runs out before the comment: no further write, its exit row, freshness untouched", async () => {
  // Register sizes over-reserve every legal path, so the share is injected smaller: 14 requests
  // end inside T3's gate before the comment write. The attempt draws on the same share and is
  // refused, so the failure status is not recorded.
  const github = liveGithub();
  const spent: SpentShares[] = [];
  const { code, stderr } = await live(github, {
    publicationRequests: 14,
    observe: (value) => spent.push(value),
  });
  expect(stderr).toEqual([
    'dependabot-review: publication failed at comment; failure status not recorded.',
  ]);
  expect(code).toBe(EXIT_CODE.errorAfterPending);
  expect(states(github)).toEqual(['pending']);
  expect(github.sent.filter(({ method }) => method !== 'GET')).toHaveLength(1);
  expect(spent[0]?.publication.requests).toBe(14);
  // The pipeline's freshness share spends what it spends on a full run.
  expect(spent[0]?.github.freshness.requests).toBe(13);
});

test("each of requirement 7's check points makes its reads in order, ownership included", async () => {
  // Before pending the ownership read is in-process (no request); after it, a status-list read.
  // Evidence reads are left out; D1's session PR reads stay, between the pipeline's checks. Gate
  // reads come from publication's share, the pipeline's checks from its freshness share.
  const github = liveGithub();
  await live(github);
  const evidence = /\/git\/|\/files$|dependency-graph|\/commits\/main$|consumer$/u;
  const run = 'GET /runs';
  const pr = 'GET /pr';
  const list = 'app GET /statuses';
  const log = github.sent
    .filter(({ path }) => !evidence.test(path))
    .map(({ method, path, token }) => {
      const short = path
        .replace(`${REPO}/actions/runs/401`, '/runs')
        .replace(`${REPO}/pulls/42`, '/pr')
        .replace(`${REPO}/commits/${HEAD}/statuses`, '/statuses')
        .replace(`${REPO}/statuses/${HEAD}`, '/status')
        .replace(`${REPO}/issues/42/comments`, '/comments')
        .replace(REPO, '');
      return `${token === APP_TOKEN ? 'app ' : ''}${method} ${short}`;
    });
  expect(log).toEqual([
    // Workflow resolution and T1's verification.
    'GET /actions/workflows/ci.yml',
    'GET /actions/workflows/301',
    run,
    pr,
    // The App identity reads, the replay read, then T1's comparison.
    'app GET /apps/example-reviewer',
    'GET /users/example-reviewer[bot]',
    list,
    `GET /compare/${BASE}...${HEAD}`,
    // T2's gate before pending: freshness, and the in-process ownership read.
    run,
    pr,
    'app POST /status',
    // The check right after pending.
    run,
    pr,
    list,
    // Discovery, then the pipeline's check after the claim.
    'app GET /comments',
    run,
    pr,
    // The snapshot (left out), then D1's session.
    pr,
    pr,
    pr,
    pr,
    pr,
    pr,
    pr,
    // The checks before research and before the model, and the final check.
    run,
    pr,
    run,
    pr,
    run,
    pr,
    // T3: the listing, its gate, the comment write, and the check after it.
    'app GET /comments',
    run,
    pr,
    list,
    'app POST /comments',
    run,
    pr,
    list,
    // T2's gate, the success write, and the check after it.
    run,
    pr,
    list,
    'app POST /status',
    run,
    pr,
    list,
  ]);
});

test("head moved after the pipeline's final check: T3's gate stops the comment, and the final check spent the pipeline's share", async () => {
  // The move shows from T3's listing on, after the final check and before T3's gate. A final
  // check folded into T3's gate would leave the pipeline's freshness share short of 13.
  const listings = (github: ReturnType<typeof liveGithub>) =>
    github.sent.filter(({ path }) => path === `${REPO}/issues/42/comments`).length;
  const github: ReturnType<typeof liveGithub> = liveGithub({
    intercept: (request) =>
      isPr(request) && listings(github) >= 2
        ? pullRequest({ head: { sha: NEXT, repo: FULL } })
        : undefined,
  });
  const spent: SpentShares[] = [];
  const { code, stderr } = await live(github, { observe: (value) => spent.push(value) });
  expect(stderr).toEqual([
    'dependabot-review: run obsolete (head-moved); nothing more was published.',
  ]);
  expect(code).toBe(0);
  expect(states(github)).toEqual(['pending']);
  expect(
    github.sent.some(
      ({ method, path }) => method === 'POST' && path === `${REPO}/issues/42/comments`,
    ),
  ).toBe(false);
  expect(spent[0]?.github.freshness.requests).toBe(13);
});

const BOT = { id: BOT_ID, login: `${SLUG}[bot]`, type: 'Bot' };
const isStatusWrite = (request: Sent, body: unknown, state: string) =>
  request.method === 'POST' &&
  request.path === `${REPO}/statuses/${HEAD}` &&
  (body as { state: string }).state === state;
const isStatusList = (request: Sent) =>
  request.method === 'GET' && request.path === `${REPO}/commits/${HEAD}/statuses`;
const writes = (github: ReturnType<typeof liveGithub>) =>
  github.sent
    .filter(({ method }) => method !== 'GET')
    .map(({ method, path }) => `${method} ${path}`);
/** The record GitHub keeps for a status write, as the fake stores one. */
const landed = (id: number, body: unknown, at: string) =>
  ({ id, ...(body as object), creator: BOT, created_at: at }) as unknown as Status;

test.each([
  ['the App read fails', `/apps/${SLUG}`, () => new Response(null, { status: 500 })],
  ['the App slug differs', `/apps/${SLUG}`, () => Response.json({ id: APP_ID, slug: 'other-app' })],
  ['the bot-user read fails', `/users/${SLUG}[bot]`, () => new Response(null, { status: 500 })],
  [
    'the bot login differs',
    `/users/${SLUG}[bot]`,
    () => Response.json({ ...BOT, login: 'other[bot]' }),
  ],
  ['the bot type differs', `/users/${SLUG}[bot]`, () => Response.json({ ...BOT, type: 'User' })],
] as const)('%s: no write, and the job fails before pending', async (_name, path, answer) => {
  const github = liveGithub({
    intercept: (request) => (request.path === path ? answer() : undefined),
  });
  const { code, stderr } = await live(github);
  expect(stderr).toEqual([
    'dependabot-review: no publishable handoff (verification); nothing was published.',
  ]);
  expect(code).toBe(EXIT_CODE.errorBeforePending);
  expect(writes(github)).toEqual([]);
});

test.each([
  ['rejected', () => new Response(null, { status: 422 })],
  ['uncertain, and it did not land', () => Promise.reject(new TypeError('fetch failed'))],
] as const)(
  'pending write %s: the attempt finds no record, and nothing more is written',
  async (_name, answer) => {
    const github = liveGithub({
      intercept: (request, body) =>
        isStatusWrite(request, body, 'pending') ? answer() : undefined,
    });
    const { code, stderr } = await live(github);
    expect(stderr).toEqual([
      'dependabot-review: publication failed at pending; failure status not recorded.',
    ]);
    expect(code).toBe(EXIT_CODE.errorAfterPending);
    expect(writes(github)).toEqual([`POST ${REPO}/statuses/${HEAD}`]);
    expect(github.statuses).toHaveLength(0);
  },
);

test('pending write uncertain but it landed: the attempt finds it and writes failure', async () => {
  const github: ReturnType<typeof liveGithub> = liveGithub({
    intercept: (request, body) => {
      if (!isStatusWrite(request, body, 'pending')) return undefined;
      github.statuses.unshift(landed(601, body, '2026-12-20T10:40:00Z'));
      return Promise.reject(new TypeError('fetch failed'));
    },
  });
  const { code, stderr } = await live(github);
  expect(stderr).toEqual([
    'dependabot-review: publication failed at pending; failure status recorded.',
  ]);
  expect(code).toBe(EXIT_CODE.errorAfterPending);
  expect(states(github)).toEqual(['pending', 'failure']);
});

test.each([
  ['fails', () => new Response(null, { status: 500 })],
  ['is malformed', () => Response.json({})],
  ['does not list the record, before or after the lag', () => Response.json([])],
] as const)(
  'the status-list read right after pending %s: an ownership error, never lost, and no failure write',
  async (_name, answer) => {
    // Every later list read answers the same, so the attempt's deciding read cannot confirm either.
    const github: ReturnType<typeof liveGithub> = liveGithub({
      intercept: (request) =>
        isStatusList(request) && github.statuses.length > 0 ? answer() : undefined,
    });
    const { code, stderr } = await live(github);
    expect(stderr).toEqual([
      'dependabot-review: publication failed at pending; failure status not recorded.',
    ]);
    expect(code).toBe(EXIT_CODE.errorAfterPending);
    expect(states(github)).toEqual(['pending']);
  },
);

test.each([
  [
    'a newer record of another identity',
    { description: 'Review in progress (CI run 401, attempt 2)' },
  ],
  [
    'a newer record of this identity with another target URL',
    { target_url: 'https://github.com/example/consumer/actions/runs/999/attempts/1' },
  ],
] as const)(
  'lost at the check right after pending, to %s: no further write, the exclusion line',
  async (_name, change) => {
    let inserted = false;
    const github: ReturnType<typeof liveGithub> = liveGithub({
      intercept: (request) => {
        if (!inserted && isStatusList(request) && github.statuses.length === 1) {
          inserted = true;
          github.statuses.unshift({
            ...github.statuses[0]!,
            id: 699,
            ...change,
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
    expect(writes(github)).toEqual([`POST ${REPO}/statuses/${HEAD}`]);
  },
);

test.each([
  [
    'head moved at the check right after pending',
    (github: ReturnType<typeof liveGithub>, request: Sent) =>
      isPr(request) && github.statuses.length > 0
        ? pullRequest({ head: { sha: NEXT, repo: FULL } })
        : undefined,
    0,
    'run obsolete (head-moved); nothing more was published.',
  ],
  [
    'a newer CI attempt during the run',
    (github: ReturnType<typeof liveGithub>, request: Sent) =>
      request.path === `${REPO}/actions/runs/401` && github.statuses.length > 0
        ? Response.json({ ...JSON.parse(eventFile).workflow_run, run_attempt: 2 })
        : undefined,
    0,
    'run obsolete (newer-attempt); nothing more was published.',
  ],
  [
    'retargeted and head moved at once',
    (github: ReturnType<typeof liveGithub>, request: Sent) =>
      isPr(request) && listedComments(github)
        ? pullRequest({
            head: { sha: NEXT, repo: FULL },
            base: { ref: 'develop', sha: BASE, repo: FULL },
          })
        : undefined,
    0,
    'run obsolete (head-moved); nothing more was published.',
  ],
  [
    "head moved from D1's session on",
    (github: ReturnType<typeof liveGithub>, request: Sent) =>
      isPr(request) && github.sent.some(({ path }) => path.includes('/git/trees/'))
        ? pullRequest({ head: { sha: NEXT, repo: FULL } })
        : undefined,
    0,
    'run obsolete (head-moved); nothing more was published.',
  ],
  [
    "retargeted from D1's session on",
    (github: ReturnType<typeof liveGithub>, request: Sent) =>
      isPr(request) && github.sent.some(({ path }) => path.includes('/git/trees/'))
        ? pullRequest({ base: { ref: 'develop', sha: BASE, repo: FULL } })
        : undefined,
    EXIT_CODE.obsoleteNeedsAttempt,
    'run obsolete (retargeted); start a new CI attempt.',
  ],
] as const)('%s: no further write, and its exit', async (_name, answer, code, line) => {
  // A passing cause wins over retargeted when both hold (G1 requirement 14).
  const github: ReturnType<typeof liveGithub> = liveGithub({
    intercept: (request) => answer(github, request),
  });
  const result = await live(github);
  expect(result.stderr).toEqual([`dependabot-review: ${line}`]);
  expect(result.code).toBe(code);
  expect(writes(github)).toEqual([`POST ${REPO}/statuses/${HEAD}`]);
});

test('success write fails: the failure status follows, and the after-pending row at terminal', async () => {
  const github = liveGithub({
    intercept: (request, body) =>
      isStatusWrite(request, body, 'success') ? new Response(null, { status: 500 }) : undefined,
  });
  const { code, stderr } = await live(github);
  expect(stderr).toEqual([
    'dependabot-review: publication failed at terminal; failure status recorded.',
  ]);
  expect(code).toBe(EXIT_CODE.errorAfterPending);
  expect(states(github)).toEqual(['pending', 'failure']);
});

test('past the job window with no signal, the attempt still records the failure', async () => {
  // The comment write fails as the clock passes the window: the main path's failure write is
  // refused by the window, so only the exempt attempt can record it.
  let clock = 0;
  const github = liveGithub({
    intercept: ({ method, path }) => {
      if (method !== 'POST' || path !== `${REPO}/issues/42/comments`) return undefined;
      clock = limit('job.window') + 1;
      return new Response(null, { status: 500 });
    },
  });
  const { code, stderr } = await live(github, { now: () => clock });
  expect(stderr).toEqual([
    'dependabot-review: publication failed at comment; failure status recorded.',
  ]);
  expect(code).toBe(EXIT_CODE.errorAfterPending);
  expect(states(github)).toEqual(['pending', 'failure']);
});

test('a signal past the job window still gets its attempt', async () => {
  let clock = 0;
  let send: () => void = () => undefined;
  const github = liveGithub({
    intercept: ({ method, path }) => {
      if (method === 'POST' && path === `${REPO}/issues/42/comments`) {
        clock = limit('job.window') + 1;
        send();
      }
      return undefined;
    },
  });
  const { code, stderr } = await live(github, {
    now: () => clock,
    signal: (fire) => (send = fire),
  });
  expect(stderr).toEqual(['dependabot-review: job cancelled at comment; status failure.']);
  expect(code).toBe(EXIT_CODE.cancelled);
  expect(states(github)).toEqual(['pending', 'failure']);
});

test.each([
  ['in flight, listed only once it settles', true],
  ['landed but not acknowledged', false],
] as const)(
  'signal while the success write is %s: the attempt finds success and writes no failure',
  async (_name, held) => {
    let send: () => void = () => undefined;
    const github: ReturnType<typeof liveGithub> = liveGithub({
      intercept: (request, body) => {
        if (!isStatusWrite(request, body, 'success')) return undefined;
        send();
        if (!held) {
          github.statuses.unshift(landed(650, body, '2026-12-20T10:41:00Z'));
          return new Response(null, { status: 502 });
        }
        return (async () => {
          await pause(50);
          const record = landed(650, body, '2026-12-20T10:41:00Z');
          github.statuses.unshift(record);
          return Response.json(record, { status: 201 });
        })();
      },
    });
    const { code, stderr } = await live(github, { signal: (fire) => (send = fire) });
    expect(stderr).toEqual(['dependabot-review: job cancelled at terminal; status success.']);
    expect(code).toBe(EXIT_CODE.cancelled);
    expect(states(github)).toEqual(['pending', 'success']);
  },
);

/** Task 9's cutoff layout: 100 records of another identity in the span fill page 1. */
const cutoffLayout = (): Status[] => {
  const record = (id: number, attempt: number, at: string): Status => ({
    id,
    state: 'pending',
    context: 'dependabot-review',
    description: `Review in progress (CI run 401, attempt ${attempt})`,
    target_url: 'https://github.com/example/consumer/actions/runs/500/attempts/1',
    creator: BOT,
    created_at: at,
  });
  const minute = (index: number) => String(59 - Math.floor(index / 3)).padStart(2, '0');
  return [
    ...Array.from({ length: 100 }, (_, index) =>
      record(700 + index, 2, `2026-12-20T10:${minute(index)}:00Z`),
    ),
    // This identity's earlier pending: after the source attempt started, before this run.
    record(690, 1, '2026-12-20T10:20:00Z'),
    record(680, 1, '2026-12-20T09:00:00Z'),
  ];
};

test('a rerun finds an earlier pending on page 2, dated before this run started: claimed, no write', async () => {
  const definitions = definitionsOf(REGISTER).map((definition): LimitDefinition =>
    definition.id === 'publication.claimReadPages' ? { ...definition, value: 2 } : definition,
  );
  const github = liveGithub({ statuses: cutoffLayout() });
  const { code, stderr } = await withRunLimits(
    { definitions, register: buildRegisterAt(definitions) },
    () => live(github),
  );
  expect(stderr).toEqual([
    'dependabot-review: review claimed by an earlier attempt; start a new CI attempt.',
  ]);
  expect(code).toBe(EXIT_CODE.duplicateClaimed);
  expect(writes(github)).toEqual([]);
  expect(github.sent.filter(isStatusList)).toHaveLength(2);
});

test('the replay read reaches its page bound first: an error before pending, never unseen', async () => {
  const github = liveGithub({ statuses: cutoffLayout() });
  const { code, stderr } = await live(github);
  expect(stderr).toEqual([
    'dependabot-review: no publishable handoff (verification); nothing was published.',
  ]);
  expect(code).toBe(EXIT_CODE.errorBeforePending);
  expect(writes(github)).toEqual([]);
});

test('the record shows only after a second lag delay: both the check and the deciding read stay errors', async () => {
  // The check after pending waits out one lag and still misses the record; the attempt's deciding
  // read, not the first since pending, must not wait again. An extra re-read in either finds it.
  let delays = 0;
  const github: ReturnType<typeof liveGithub> = liveGithub({
    intercept: (request) =>
      isStatusList(request) && github.statuses.length > 0 && delays < 2
        ? Response.json([])
        : undefined,
  });
  const { code, stderr } = await live(github, {
    delay: async () => {
      delays += 1;
    },
  });
  expect(stderr).toEqual([
    'dependabot-review: publication failed at pending; failure status not recorded.',
  ]);
  expect(code).toBe(EXIT_CODE.errorAfterPending);
  expect(delays).toBe(1);
  expect(states(github)).toEqual(['pending']);
});

test('signal during the lag re-read: the cut wait leaves the deciding read its own re-read', async () => {
  // The record is listed only once the deciding read's lag delay has begun; a once-per-process
  // re-read flag, set by the cut wait, would skip that re-read and write nothing.
  let send: () => void = () => undefined;
  let delays = 0;
  const github: ReturnType<typeof liveGithub> = liveGithub({
    intercept: (request) =>
      isStatusList(request) && github.statuses.length > 0 && delays < 2
        ? Response.json([])
        : undefined,
  });
  const { code, stderr } = await live(github, {
    signal: (fire) => (send = fire),
    // The first lag wait ends by itself 30 ms after the signal; cut, it sends no re-read.
    delay: async () => {
      delays += 1;
      if (delays !== 1) return;
      send();
      await pause(30);
    },
  });
  await pause(60);
  // After pending: the check's first read (its wait then cut), the deciding read and its lag
  // re-read, and T2's gate reads before and after the failure write. A re-read once the cut
  // wait ends would add one.
  const pendingAt = github.sent.findIndex(
    ({ method, path }) => method === 'POST' && path === `${REPO}/statuses/${HEAD}`,
  );
  expect(github.sent.slice(pendingAt + 1).filter(isStatusList)).toHaveLength(5);
  expect(stderr).toEqual(['dependabot-review: job cancelled at pending; status failure.']);
  expect(code).toBe(EXIT_CODE.cancelled);
  expect(states(github)).toEqual(['pending', 'failure']);
});

test('signal while pending is in flight, with a lagged first read: the attempt re-reads and writes failure', async () => {
  let send: () => void = () => undefined;
  let delays = 0;
  let held = false;
  const github: ReturnType<typeof liveGithub> = liveGithub({
    intercept: (request, body) => {
      if (isStatusList(request) && github.statuses.length > 0 && delays < 1)
        return Response.json([]);
      if (held || !isStatusWrite(request, body, 'pending')) return undefined;
      held = true;
      send();
      return (async () => {
        await pause(50);
        const record = landed(601, body, '2026-12-20T10:40:00Z');
        github.statuses.unshift(record);
        return Response.json(record, { status: 201 });
      })();
    },
  });
  const { code, stderr } = await live(github, {
    signal: (fire) => (send = fire),
    delay: async () => {
      delays += 1;
    },
  });
  expect(stderr).toEqual(['dependabot-review: job cancelled at pending; status failure.']);
  expect(code).toBe(EXIT_CODE.cancelled);
  expect(delays).toBe(1);
  expect(states(github)).toEqual(['pending', 'failure']);
});

test("signal while T3's gate read is held open: released fresh and owned, still no comment, one failure", async () => {
  // Without the main path's latch the released gate would let the comment through.
  let send: () => void = () => undefined;
  const github: ReturnType<typeof liveGithub> = liveGithub({
    hold: (request) => {
      const listings = github.sent.filter(
        ({ path }) => path === `${REPO}/issues/42/comments`,
      ).length;
      if (listings !== 2 || request.path !== `${REPO}/actions/runs/401`) return undefined;
      send();
      return pause(20);
    },
  });
  const { code, stderr } = await live(github, { signal: (fire) => (send = fire) });
  expect(stderr).toEqual(['dependabot-review: job cancelled at comment; status failure.']);
  expect(code).toBe(EXIT_CODE.cancelled);
  expect(writes(github).filter((entry) => entry.endsWith('/comments'))).toEqual([]);
  expect(states(github)).toEqual(['pending', 'failure']);
});

test("SIGINT, then SIGTERM while the attempt's failure write is held, then that write fails: one attempt", async () => {
  // The run's promise settles only after the attempt does; the log is read once all work drains.
  let send: () => void = () => undefined;
  let failures = 0;
  const github: ReturnType<typeof liveGithub> = liveGithub({
    intercept: (request, body) => {
      if (request.method === 'POST' && request.path === `${REPO}/issues/42/comments`) send();
      if (!isStatusWrite(request, body, 'failure')) return undefined;
      failures += 1;
      return (async () => {
        await pause(20);
        send();
        await pause(20);
        return new Response(null, { status: 500 });
      })();
    },
  });
  const { code, stderr } = await live(github, { signal: (fire) => (send = fire) });
  const settled = github.sent.length;
  await pause(60);
  expect(github.sent).toHaveLength(settled);
  expect(stderr).toEqual(['dependabot-review: job cancelled at comment; status not recorded.']);
  expect(code).toBe(EXIT_CODE.cancelled);
  expect(failures).toBe(1);
  expect(states(github)).toEqual(['pending']);
});

test('signal during analysis: the evidence work stops, and the cancelled line names analysis', async () => {
  // The signal lands at the snapshot's first tree read. The aborted pipeline sends no evidence
  // read after it, even once the attempt and the drain are over.
  let send: () => void = () => undefined;
  let signalledAt = -1;
  const github: ReturnType<typeof liveGithub> = liveGithub({
    intercept: (request) => {
      if (signalledAt < 0 && request.path.includes('/git/trees/')) {
        signalledAt = github.sent.length;
        send();
      }
      return undefined;
    },
  });
  const { code, stderr } = await live(github, { signal: (fire) => (send = fire) });
  await pause(60);
  expect(stderr).toEqual(['dependabot-review: job cancelled at analysis; status failure.']);
  expect(code).toBe(EXIT_CODE.cancelled);
  expect(states(github)).toEqual(['pending', 'failure']);
  const evidence = /\/git\/|\/files$|dependency-graph/u;
  expect(github.sent.slice(signalledAt).filter(({ path }) => evidence.test(path))).toEqual([]);
});

test('signal while the step summary is written: the cancelled line names summary', async () => {
  // The fixture's review has no summary; the real hand-off gains one, as a model review has.
  vi.mocked(pipelineModule.runReview).mockImplementationOnce(async (input) => ({
    ...(await realRunReview(input)),
    summary: 'Review summary',
  }));
  let send: () => void = () => undefined;
  const github = liveGithub();
  const { code, stderr } = await live(github, {
    signal: (fire) => (send = fire),
    writeStepSummary: async () => {
      send();
      await pause(10);
    },
  });
  expect(stderr).toEqual(['dependabot-review: job cancelled at summary; status failure.']);
  expect(code).toBe(EXIT_CODE.cancelled);
});

test("the attempt's deciding read finds another writer: the exclusion line, and no failure write", async () => {
  let send: () => void = () => undefined;
  const github: ReturnType<typeof liveGithub> = liveGithub({
    intercept: ({ method, path }) => {
      if (method === 'POST' && path === `${REPO}/issues/42/comments`) {
        github.statuses.unshift({
          ...github.statuses[0]!,
          id: 699,
          description: 'Review in progress (CI run 401, attempt 2)',
          created_at: '2026-12-20T10:59:00Z',
        });
        send();
      }
      return undefined;
    },
  });
  const { code, stderr } = await live(github, { signal: (fire) => (send = fire) });
  expect(stderr).toEqual([
    "dependabot-review: another writer changed this review's status; nothing more was published.",
  ]);
  expect(code).toBe(EXIT_CODE.lost);
  expect(writes(github).filter((entry) => entry.endsWith(`/statuses/${HEAD}`))).toHaveLength(1);
});

test("the attempt's requests end with the cancel grace, not the request timeout", async () => {
  // The failure write hangs until its request is cut. The clock stands 20 ms before the grace
  // ends, so the transport cuts it then; at the full request timeout the test would time out.
  let clock = 1_000;
  let send: () => void = () => undefined;
  const github = liveGithub({
    intercept: (request, body, init) => {
      if (request.method === 'POST' && request.path === `${REPO}/issues/42/comments`) {
        send();
        clock += limit('runner.cancelGraceMs') - 20;
      }
      if (!isStatusWrite(request, body, 'failure')) return undefined;
      return new Promise<Response>((_resolve, reject) =>
        init.signal?.addEventListener('abort', () => reject(new DOMException('cut', 'AbortError'))),
      );
    },
  });
  const started = Date.now();
  const { code, stderr } = await live(github, {
    now: () => clock,
    signal: (fire) => (send = fire),
  });
  expect(Date.now() - started).toBeLessThan(2_000);
  expect(stderr).toEqual(['dependabot-review: job cancelled at comment; status not recorded.']);
  expect(code).toBe(EXIT_CODE.cancelled);
  expect(states(github)).toEqual(['pending']);
}, 4_000);

test("the attempt's failure carries the stale suffix when the previous comment is for an older head", async () => {
  let send: () => void = () => undefined;
  const github = liveGithub({
    comments: [previousComment(NEXT)],
    intercept: ({ method, path }) => {
      if (['POST', 'PATCH'].includes(method) && path.includes('/comments')) send();
      return undefined;
    },
  });
  const { code } = await live(github, { signal: (fire) => (send = fire) });
  expect(code).toBe(EXIT_CODE.cancelled);
  expect(github.statuses[0]).toMatchObject({
    state: 'failure',
    description:
      'Review unavailable or incomplete. Previous comment is stale (CI run 401, attempt 1)',
  });
});

test('two managed comments: the duplicate IDs line follows the after-pending line', async () => {
  const github = liveGithub({
    comments: [previousComment(NEXT), { ...previousComment(NEXT), id: 791 }],
  });
  const { code, stderr } = await live(github);
  expect(stderr).toEqual([
    'dependabot-review: published complete at comment; analysis 0 calls, max split depth 0; status failure.',
    'dependabot-review: duplicate managed comments 790, 791.',
  ]);
  expect(code).toBe(EXIT_CODE.recordedFailure);
});

test.each([
  ['ownership', { kind: 'not-eligible', reason: 'ownership' }],
  ['handoff', { kind: 'failed', reason: 'handoff' }],
] as const)(
  'the pipeline ends unpublished at %s after pending: that stage on the after-pending line, after one attempt',
  async (stage, ending) => {
    vi.mocked(pipelineModule.runReview).mockImplementationOnce(async (input) => {
      await realRunReview(input);
      return ending as unknown as Awaited<ReturnType<typeof realRunReview>>;
    });
    const github = liveGithub();
    const { code, stderr } = await live(github);
    expect(stderr).toEqual([
      `dependabot-review: publication failed at ${stage}; failure status recorded.`,
    ]);
    expect(code).toBe(EXIT_CODE.errorAfterPending);
    expect(states(github)).toEqual(['pending', 'failure']);
  },
);

test("publication's share runs out in T2's gate after the comment: the after-pending line at terminal", async () => {
  // 18 requests end with T3's check after the comment write, so the publisher writes no terminal
  // status; the attempt draws on the same share and is refused too.
  const github = liveGithub();
  const { code, stderr } = await live(github, { publicationRequests: 18 });
  expect(stderr).toEqual([
    'dependabot-review: publication failed at terminal; failure status not recorded.',
  ]);
  expect(code).toBe(EXIT_CODE.errorAfterPending);
  expect(github.comments).toHaveLength(1);
  expect(states(github)).toEqual(['pending']);
});

test('the step summary write fails: the recorded line names the summary stage', async () => {
  vi.mocked(pipelineModule.runReview).mockImplementationOnce(async (input) => ({
    ...(await realRunReview(input)),
    summary: 'Review summary',
  }));
  const github = liveGithub();
  const { code, stderr } = await live(github, {
    writeStepSummary: async () => {
      throw new Error('disk full');
    },
  });
  expect(stderr).toEqual([
    'dependabot-review: published complete at summary; analysis 0 calls, max split depth 0; status failure.',
  ]);
  expect(code).toBe(EXIT_CODE.recordedFailure);
  expect(states(github)).toEqual(['pending', 'failure']);
});
