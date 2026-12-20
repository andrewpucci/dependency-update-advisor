import { expect, test } from 'vite-plus/test';
import { COMMENT_BODIES } from '../../scripts/probe-publication/core.js';
import {
  parseArgs,
  probe,
  type Http,
  type ProbeDeps,
} from '../../scripts/probe-publication/run.js';
import { limit } from '../../src/limits.js';

const JOB_TOKEN = 'ghs_jobtokenvalue';
const APP_TOKEN = 'ghs_apptokenvalue';
const SLUG = 'probe-test-app';
const TARGET = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const ARGV = ['--repo', 'tester/scratch', '--sha', TARGET, '--issue', '7'];
const ENV = { GITHUB_TOKEN: JOB_TOKEN, APP_TOKEN, APP_SLUG: SLUG };
const BOT_ID = 9_000_001;
const APP_ID = 424_242;

const LIMITS: ProbeDeps['limits'] = {
  writeIntervalMs: limit('probe.publication.writeIntervalMs'),
  maxWrites: limit('probe.publication.maxWrites'),
  descriptionCeiling: limit('probe.publication.descriptionCeilingChars'),
  lagSamples: limit('probe.publication.lagSamples'),
  lagPollIntervalMs: limit('probe.publication.lagPollIntervalMs'),
  lagMaxWaitMs: limit('probe.publication.lagMaxWaitMs'),
  pageSize: limit('github.pageSize'),
};

type FakeOptions = {
  fullName?: string;
  headSha?: string;
  descriptionMax?: number;
  /** Milliseconds after its create before each new status is listed; null never lists it. */
  lag?: (index: number) => number | null;
  appStatus?: number;
  creatorId?: number;
  /** Rewrites each stored comment body, as a normalizing GitHub would. */
  normalize?: (body: string) => string;
  deleteStatus?: number;
};

type Call = { client: 'job' | 'app'; method: string; path: string; at: number };

/** A fake GitHub on a fake clock: sleeping advances the clock, and every request is recorded. */
function fakeGitHub(options: FakeOptions = {}) {
  let clock = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  let nextId = 5_000;
  const calls: Call[] = [];
  const sleeps: number[] = [];
  const statuses: { id: number; visibleAt: number }[] = [];
  const comments = new Map<number, string>();
  let lagIndex = 0;

  const answer = async (
    client: Call['client'],
    method: string,
    path: string,
    body?: Record<string, string>,
  ): Promise<{ status: number; data: unknown }> => {
    if (path === '/repos/tester/scratch')
      return {
        status: 200,
        data: {
          full_name: options.fullName ?? 'tester/scratch',
          private: true,
          owner: { type: 'User' },
          default_branch: 'main',
        },
      };
    if (path === '/repos/tester/scratch/commits/main')
      return { status: 200, data: { sha: options.headSha ?? HEAD } };
    // A private App, as Task 2 found on GitHub: the job token gets 403, its own token reads it.
    if (path === `/apps/${SLUG}`) {
      if (client === 'job')
        return { status: 403, data: { message: 'Resource not accessible by integration' } };
      return options.appStatus === undefined
        ? { status: 200, data: { id: APP_ID, slug: SLUG } }
        : { status: options.appStatus, data: { message: 'Not Found' } };
    }
    if (path === `/users/${encodeURIComponent(`${SLUG}[bot]`)}`)
      return { status: 200, data: { id: BOT_ID, login: `${SLUG}[bot]`, type: 'Bot' } };
    if (method === 'POST' && path === `/repos/tester/scratch/statuses/${TARGET}`) {
      const description = String(body?.description);
      if (
        body?.context === 'g1-probe/description' &&
        description.length > (options.descriptionMax ?? 140)
      )
        return { status: 422, data: { message: 'Validation Failed' } };
      const id = nextId++;
      const lag =
        body?.context === 'g1-probe/lag' && options.lag !== undefined ? options.lag(lagIndex++) : 0;
      statuses.push({ id, visibleAt: lag === null ? Infinity : clock + lag });
      return {
        status: 201,
        data: { id, description, creator: { id: options.creatorId ?? BOT_ID } },
      };
    }
    if (path.startsWith(`/repos/tester/scratch/commits/${TARGET}/statuses?`))
      return {
        status: 200,
        data: statuses
          .filter((status) => status.visibleAt <= clock)
          .reverse()
          .map(({ id }) => ({ id })),
      };
    if (method === 'POST' && path === '/repos/tester/scratch/issues/7/comments') {
      const id = nextId++;
      const stored = (options.normalize ?? ((text) => text))(String(body?.body));
      comments.set(id, stored);
      return { status: 201, data: { id, body: stored } };
    }
    const comment = /^\/repos\/tester\/scratch\/issues\/comments\/(\d+)$/.exec(path);
    if (comment) {
      const id = Number(comment[1]);
      if (method === 'PATCH') {
        const stored = (options.normalize ?? ((text) => text))(String(body?.body));
        comments.set(id, stored);
        return { status: 200, data: { id, body: stored } };
      }
      if (method === 'GET') return { status: 200, data: { id, body: comments.get(id) } };
      if (method === 'DELETE') {
        if (options.deleteStatus !== undefined) return { status: options.deleteStatus, data: null };
        comments.delete(id);
        return { status: 204, data: null };
      }
    }
    return { status: 404, data: { message: 'Not Found' } };
  };

  const client =
    (name: Call['client']): Http =>
    async (method, path, body) => {
      calls.push({ client: name, method, path, at: clock });
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      // Yield once, so overlapping requests would be seen in flight together.
      await Promise.resolve();
      try {
        return await answer(name, method, path, body);
      } finally {
        inFlight--;
      }
    };

  const deps: ProbeDeps = {
    jobHttp: client('job'),
    appHttp: client('app'),
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
    now: () => clock,
    today: () => '2026-12-19',
    limits: LIMITS,
  };
  return { deps, calls, sleeps, comments, maxInFlight: () => maxInFlight };
}

type Output = {
  appRead: { status: number | null; slugMatches: boolean | null };
  botRead: { status: number | null; isBot: boolean | null };
  creatorMatchesBot: boolean | null;
  creatorsChecked: number;
  description: { maxChars: number | 'inconclusive'; overLimit: string; trials: unknown[] };
  lag: {
    samples: number;
    seenMs: number[];
    unseen: number;
    maxMs: number | null;
    failedWrites: unknown[];
  };
  comment: {
    created: boolean | null;
    updated: boolean | null;
    reread: boolean | null;
    deleted: boolean;
  };
  writes: number;
};

async function run(options: FakeOptions = {}, argv = ARGV, env: Record<string, string> = ENV) {
  const fake = fakeGitHub(options);
  const { exitCode, output } = await probe(argv, env, fake.deps);
  return { ...fake, exitCode, output };
}

const parsed = (output: string) => JSON.parse(output) as Output;
const writesOf = (calls: Call[]) => calls.filter((call) => call.method !== 'GET');

test('arguments are checked before any request', async () => {
  expect(parseArgs(['--repo', 'tester/scratch', '--sha', 'abc', '--issue', '7'])).toEqual({
    error: 'needs --sha <full commit SHA>',
  });
  expect(parseArgs(['--sha', TARGET, '--issue', '7'])).toEqual({
    error: 'needs --repo <owner/name>',
  });
  const missing = await run({}, ARGV, { GITHUB_TOKEN: JOB_TOKEN, APP_TOKEN });
  expect(missing).toMatchObject({ exitCode: 1 });
  expect(missing.calls).toEqual([]);
});

test('refuses to write to this repository or to the default branch head', async () => {
  const self = await run({ fullName: 'andrewpucci/dependency-update-advisor' });
  expect(self.exitCode).toBe(1);
  expect(self.output).toMatch(/refuses to write to this repository/);
  expect(writesOf(self.calls)).toEqual([]);

  const head = await run({ headSha: TARGET.toUpperCase() });
  expect(head.exitCode).toBe(1);
  expect(head.output).toMatch(/refuses to write statuses to the default branch head/);
  expect(writesOf(head.calls)).toEqual([]);
});

test('a full run reports each check; the App read uses the App token, the bot-user read the job token', async () => {
  const { exitCode, output, calls, comments } = await run({ lag: (i) => i * 700 });
  expect(exitCode).toBe(0);
  const result = parsed(output);
  expect(result.appRead).toEqual({ status: 200, slugMatches: true });
  expect(result.botRead).toEqual({ status: 200, isBot: true });
  expect(result.creatorMatchesBot).toBe(true);
  expect(result.description).toMatchObject({ maxChars: 140, overLimit: 'rejected' });
  expect(result.comment).toEqual({ created: true, updated: true, reread: true, deleted: true });
  expect(comments.size).toBe(0);
  // Requirement 3's App read goes out with the App token and its bot-user read with the job
  // token; every status and comment request with the App token.
  const appPaths = calls.filter((call) => call.client === 'app').map((call) => call.path);
  expect(
    calls.filter((call) => call.client === 'job').map((call) => call.path.split('/')[1]),
  ).toEqual(['repos', 'repos', 'users']);
  expect(appPaths[0]).toBe(`/apps/${SLUG}`);
  expect(appPaths.slice(1).every((path) => /\/(statuses|issues)/.test(path))).toBe(true);
});

test('the output names no repository, slug, ID, or token', async () => {
  const { output } = await run({ lag: () => 0 });
  for (const secret of [
    JOB_TOKEN,
    APP_TOKEN,
    SLUG,
    'tester',
    'scratch',
    TARGET,
    String(BOT_ID),
    String(APP_ID),
    '5000',
  ])
    expect(output).not.toContain(secret);
});

test('an App read the App token cannot make is reported as its status, and the run goes on', async () => {
  const result = parsed((await run({ appStatus: 404 })).output);
  expect(result.appRead).toEqual({ status: 404, slugMatches: null });
  expect(result.description.maxChars).toBe(140);
});

test('a status created by another user is reported as not matching the bot', async () => {
  const result = parsed((await run({ creatorId: BOT_ID + 1 })).output);
  expect(result.creatorMatchesBot).toBe(false);
  expect(result.creatorsChecked).toBeGreaterThan(0);
});

test('writes wait for the full pause and never overlap', async () => {
  const { calls, maxInFlight } = await run({ lag: () => 0 });
  const writes = writesOf(calls);
  expect(writes.length).toBeGreaterThan(2);
  for (let i = 1; i < writes.length; i++)
    expect(writes[i]!.at - writes[i - 1]!.at).toBeGreaterThanOrEqual(LIMITS.writeIntervalMs);
  expect(maxInFlight()).toBe(1);
});

test('the lag phase takes every sample and reports the largest', async () => {
  const lags = [0, 300, 4_100, 900, 0, 2_000, 0, 0, 1_200, 50];
  const result = parsed((await run({ lag: (i) => lags[i] ?? 0 })).output);
  expect(result.lag.samples).toBe(LIMITS.lagSamples);
  expect(result.lag.unseen).toBe(0);
  // Each sample is the time of the first read that showed it, so it rounds up to the interval.
  for (const [i, seen] of result.lag.seenMs.entries()) {
    expect(seen).toBeGreaterThanOrEqual(lags[i]!);
    expect(seen).toBeLessThan(lags[i]! + LIMITS.lagPollIntervalMs);
  }
  expect(result.lag.maxMs).toBe(Math.max(...result.lag.seenMs));
  expect(result.lag.maxMs).toBeGreaterThanOrEqual(4_100);
});

test('the lag phase reads at once, then waits the poll interval between reads', async () => {
  const { calls, sleeps } = await run({ lag: (i) => (i === 0 ? 1_200 : 0) });
  const isRead = (call: Call) => call.path.includes('/statuses?');
  const first = calls.findIndex(isRead);
  const create = calls[first - 1]!;
  expect(create).toMatchObject({ method: 'POST' });
  // A 1,200 ms lag needs reads at 0, 500, 1,000, and 1,500 ms after the create, then stops.
  const sampleReads = [];
  for (let i = first; i < calls.length && isRead(calls[i]!); i++) sampleReads.push(calls[i]!);
  expect(sampleReads.map((read) => read.at - create.at)).toEqual([
    0,
    LIMITS.lagPollIntervalMs,
    LIMITS.lagPollIntervalMs * 2,
    LIMITS.lagPollIntervalMs * 3,
  ]);
  expect(sleeps).toContain(LIMITS.lagPollIntervalMs);
});

test('a status never listed is reported unseen after the wait bound', async () => {
  const { output, calls } = await run({ lag: (i) => (i === 2 ? null : 0) });
  const result = parsed(output);
  expect(result.lag).toMatchObject({ samples: LIMITS.lagSamples, unseen: 1 });
  const reads = calls.filter((call) => call.path.includes('statuses?'));
  // The unseen sample stopped once the bound passed: about lagMaxWaitMs / lagPollIntervalMs reads.
  expect(reads.length).toBeLessThanOrEqual(
    LIMITS.lagSamples + LIMITS.lagMaxWaitMs / LIMITS.lagPollIntervalMs + 1,
  );
});

test('the register write cap covers the longest run', async () => {
  // A limit of one needs the longest search: the ceiling, then halving to one code unit.
  const { output } = await run({ descriptionMax: 1, lag: () => 0 });
  const result = parsed(output);
  expect(result.description.maxChars).toBe(1);
  expect(result.lag.samples).toBe(LIMITS.lagSamples);
  expect(result.comment.deleted).toBe(true);
  expect(result.writes).toBeLessThanOrEqual(LIMITS.maxWrites);
});

test('at the write cap the next write is not sent, and the comment is still deleted', async () => {
  const fake = fakeGitHub({ descriptionMax: 1, lag: () => 0 });
  const capped = { ...fake.deps, limits: { ...LIMITS, maxWrites: 22 } };
  const result = parsed((await probe(ARGV, ENV, capped)).output);
  expect(result.writes).toBe(22);
  expect(result.comment.deleted).toBe(true);
  expect(fake.comments.size).toBe(0);
});

test('a normalized comment body is reported as different bytes, and the comment is deleted', async () => {
  const { output, comments, exitCode } = await run({
    normalize: (body) => body.replaceAll('\r\n', '\n'),
  });
  expect(COMMENT_BODIES.create).toContain('\r\n');
  expect(parsed(output).comment).toEqual({
    created: false,
    updated: false,
    reread: false,
    deleted: true,
  });
  expect(comments.size).toBe(0);
  expect(exitCode).toBe(0);
});

test('a comment that cannot be deleted fails the run', async () => {
  const { exitCode, output } = await run({ deleteStatus: 403 });
  expect(parsed(output).comment.deleted).toBe(false);
  expect(exitCode).toBe(1);
});
