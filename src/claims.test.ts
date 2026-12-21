import { expect, test } from 'vite-plus/test';
import { createGithubClaimStore, ownedClaimFor } from './claims.js';
import { ReadFailure, type ReviewBinding, type ReviewIdentity } from './event.js';
import {
  buildRegister,
  definitionsOf,
  limit,
  REGISTER,
  withRunLimits,
  type LimitDefinition,
} from './limits.js';
import type { StatusListRead } from './publication-transport.js';
import type { GithubRead } from './runtime.js';
import { claimDescription, type ExecutionState, type StatusRequest } from './status.js';

const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const REPOSITORY = Object.freeze({ id: 101, owner: 'example', name: 'consumer' });
const SLUG = 'example-reviewer';
const APP_ID = 77;
const BOT_ID = 9001;
/** The source attempt's start: T1 passes it with the replay read. */
const SOURCE_STARTED = '2026-12-20T10:00:00Z';
const SOURCE_STARTED_MS = Date.parse(SOURCE_STARTED);
const REVIEWER = Object.freeze({ runId: 501, runAttempt: 2 });
const TARGET = 'https://github.com/example/consumer/actions/runs/501/attempts/2';
const IDENTITY: ReviewIdentity = Object.freeze([101, 301, 401, 1, 42, HEAD]) as ReviewIdentity;

/** A whole-second timestamp this many seconds after the source attempt started. */
const at = (seconds: number) =>
  new Date(SOURCE_STARTED_MS + seconds * 1000).toISOString().replace('.000Z', 'Z');

/** A `dependabot-review` status as GitHub lists it; by default this run's own pending record. */
function status(
  options: {
    state?: ExecutionState;
    runId?: number;
    runAttempt?: number;
    target?: string;
    seconds?: number;
    creator?: unknown;
    context?: string;
    description?: string;
  } = {},
) {
  const state = options.state ?? 'pending';
  return {
    id: 600,
    state,
    description:
      options.description ??
      claimDescription(state, false, options.runId ?? 401, options.runAttempt ?? 1),
    target_url: options.target ?? TARGET,
    context: options.context ?? 'dependabot-review',
    creator:
      options.creator === undefined
        ? { id: BOT_ID, login: `${SLUG}[bot]`, type: 'Bot' }
        : options.creator,
    created_at: at(options.seconds ?? 60),
  };
}

function binding(identity: ReviewIdentity = IDENTITY): ReviewBinding {
  return {
    repository: REPOSITORY,
    workflow: { id: 301, path: '.github/workflows/ci.yml' },
    runId: identity[2],
    runAttempt: identity[3],
    pullNumber: 42,
    headRepository: REPOSITORY,
    headSha: HEAD,
    baseRef: 'main',
    baseSha: BASE,
    mergeBaseSha: BASE,
    actorId: 201,
    conclusion: 'success',
    identity,
  };
}

type Listed = Readonly<{ value: unknown; visibleAt: number }>;
type Landing = 'listed' | 'lagged' | 'lagged-twice' | 'unlisted';

/**
 * A fake GitHub holding the head's statuses newest first. Its clock moves only through `delay`, so
 * a record created with a lag is listed once the clock reaches it.
 */
function fakeGithub(
  options: {
    statuses?: unknown[];
    pageSize?: number;
    landing?: Landing;
    attempt?: number;
    app?: GithubRead;
    bot?: GithubRead;
    list?: (page: number) => StatusListRead | undefined;
    /** How many lag waits a cancellation signal cuts, from the first; a cut wait moves no clock. */
    cutDelays?: number;
  } = {},
) {
  let cuts = options.cutDelays ?? 0;
  const log: string[] = [];
  const listedAt: number[] = [];
  const created: StatusRequest[] = [];
  let clock = 0;
  const pageSize = options.pageSize ?? 100;
  const listed: Listed[] = (options.statuses ?? []).map((value) => ({ value, visibleAt: 0 }));
  const lag = () => limit('publication.confirmLagMs');
  const landingDelay: Record<Landing, () => number> = {
    listed: () => 0,
    lagged: lag,
    'lagged-twice': () => 2 * lag(),
    unlisted: () => Number.POSITIVE_INFINITY,
  };
  const repo = { id: 101, full_name: 'example/consumer' };
  const actor = { id: 201, login: 'dependabot[bot]', type: 'Bot' };
  const attempt = options.attempt ?? 1;
  const run = {
    id: 401,
    workflow_id: 301,
    run_attempt: attempt,
    event: 'pull_request',
    status: 'completed',
    conclusion: 'success',
    head_sha: HEAD,
    run_started_at: SOURCE_STARTED,
    actor,
    repository: repo,
    head_repository: repo,
    pull_requests: [
      {
        number: 42,
        base: { repo: { id: 101, name: 'consumer' } },
        head: { sha: HEAD, repo: { id: 101, name: 'consumer' } },
      },
    ],
  };
  const transport = {
    readApp: async (slug: string): Promise<GithubRead> => {
      log.push('app');
      return options.app ?? { kind: 'available', value: { id: APP_ID, slug } };
    },
    readBotUser: async (slug: string): Promise<GithubRead> => {
      log.push('bot');
      return (
        options.bot ?? {
          kind: 'available',
          value: { id: BOT_ID, login: `${slug}[bot]`, type: 'Bot' },
        }
      );
    },
    listStatuses: async (
      repository: Readonly<{ id: number; owner: string; name: string }>,
      sha: string,
      page: number,
    ): Promise<StatusListRead> => {
      log.push(`list ${page}`);
      listedAt.push(clock);
      expect(repository).toEqual(REPOSITORY);
      expect(sha).toBe(HEAD);
      const override = options.list?.(page);
      if (override) return override;
      const visible = listed.filter((item) => item.visibleAt <= clock).map((item) => item.value);
      return {
        kind: 'available',
        value: visible.slice((page - 1) * pageSize, page * pageSize),
        next: page * pageSize < visible.length,
      };
    },
    createStatus: async (request: StatusRequest) => {
      log.push(`create ${request.state}`);
      created.push(request);
      listed.unshift({
        value: {
          id: 601,
          state: request.state,
          description: request.description,
          target_url: request.target_url,
          context: request.context,
          creator: { id: BOT_ID, login: `${SLUG}[bot]`, type: 'Bot' },
          created_at: at(120),
        },
        visibleAt: clock + landingDelay[options.landing ?? 'listed'](),
      });
      return {
        status: 201,
        data: {
          id: 601,
          state: request.state,
          context: request.context,
          target_url: request.target_url,
          description: request.description,
        },
      };
    },
    freshnessReads: {
      readRun: async () => {
        log.push('run');
        return run;
      },
      readPullRequest: async () => {
        log.push('pr');
        return {
          number: 42,
          state: 'open',
          merged: false,
          user: actor,
          base: { ref: 'main', sha: BASE, repo },
          head: { sha: HEAD, repo },
        };
      },
      readComparison: async () => {
        log.push('compare');
        return { base_commit: { sha: BASE }, merge_base_commit: { sha: BASE } };
      },
    },
  };
  const store = createGithubClaimStore({
    transport,
    repository: REPOSITORY,
    appSlug: SLUG,
    delay: async (ms) => {
      if (cuts > 0) {
        cuts -= 1;
        log.push(`cut ${ms}`);
        return 'cut';
      }
      log.push(`delay ${ms}`);
      clock += ms;
    },
  });
  /** Puts a record at the top of the list, newest, as another writer would. */
  const prepend = (value: unknown) => listed.unshift({ value, visibleAt: 0 });
  /** Hides this run's own records until the clock passes `afterMs`. */
  const hideOwn = (afterMs: number) => {
    for (const item of listed)
      if ((item.value as { id?: number }).id === 601)
        (item as { visibleAt: number }).visibleAt = clock + afterMs;
  };
  return { store, log, listedAt, created, prepend, hideOwn };
}

/** A run whose register has `values` in place of the defaults. */
function withValues<T>(values: Readonly<Record<string, number>>, work: () => T): T {
  const definitions = definitionsOf(REGISTER).map((definition): LimitDefinition =>
    definition.id in values ? { ...definition, value: values[definition.id]! } : definition,
  );
  return withRunLimits({ definitions, register: buildRegister(definitions) }, work);
}

/** Replays and claims this run's identity on `github`, returning the owned claim. */
async function claimed(github: ReturnType<typeof fakeGithub>) {
  await expect(github.store.replay(IDENTITY, SOURCE_STARTED_MS)).resolves.toMatchObject({
    state: 'unseen',
  });
  const result = await github.store.claim(binding(), REVIEWER);
  if (result.kind !== 'owned') throw new Error(`claim returned ${result.kind}`);
  return result;
}

test('makes no request until the replay read asks for one', async () => {
  // Ineligible run: T1 stops before the replay read, so the store reads nothing.
  const github = fakeGithub();
  expect(github.log).toEqual([]);
  expect(github.store.publisher()).toBeNull();
  await github.store.replay(IDENTITY, SOURCE_STARTED_MS);
  expect(github.log).toEqual(['app', 'bot', 'list 1']);
  expect(github.store.publisher()).toEqual({ appId: APP_ID, botUserId: BOT_ID });
});

test.each([
  ['a failed App read', { app: { kind: 'unavailable', reason: 'not-found' } }],
  ['an App read for another slug', { app: { kind: 'available', value: { id: 77, slug: 'x' } } }],
  ['an App read with no numeric ID', { app: { kind: 'available', value: { slug: SLUG } } }],
  ['a failed bot-user read', { bot: { kind: 'unavailable', reason: 'timeout' } }],
  [
    'a bot user that is not a Bot',
    { bot: { kind: 'available', value: { id: 9, login: `${SLUG}[bot]`, type: 'User' } } },
  ],
  [
    'a bot user with another login',
    { bot: { kind: 'available', value: { id: 9, login: SLUG, type: 'Bot' } } },
  ],
] as const)('fails the replay read on %s, before any status read', async (_name, reads) => {
  const github = fakeGithub(reads as Parameters<typeof fakeGithub>[0]);
  await expect(github.store.replay(IDENTITY, SOURCE_STARTED_MS)).rejects.toBeInstanceOf(
    ReadFailure,
  );
  expect(github.log.some((entry) => entry.startsWith('list'))).toBe(false);
  expect(github.store.publisher()).toBeNull();
});

test.each([
  ['pending', 'claimed', 'claimed'],
  ['success', 'completed', 'success'],
  ['failure', 'completed', 'failure'],
] as const)(
  "replays this identity's %s record past a newer record of another identity as %s",
  async (state, expected, kept) => {
    // Older record past the newest: replay reads past a newer attempt's record.
    const github = fakeGithub({
      statuses: [status({ runAttempt: 2, seconds: 90 }), status({ state, seconds: 60 })],
    });
    expect(github.store.replayed()).toBeNull();
    await expect(github.store.replay(IDENTITY, SOURCE_STARTED_MS)).resolves.toEqual({
      identity: IDENTITY,
      state: expected,
    });
    // Requirement 14's exit mapping tells a completed success from a completed failure.
    expect(github.store.replayed()).toBe(kept);
  },
);

test("replays as unseen when the newest record is a different identity's pending", async () => {
  const github = fakeGithub({ statuses: [status({ runAttempt: 2 })] });
  await expect(github.store.replay(IDENTITY, SOURCE_STARTED_MS)).resolves.toMatchObject({
    state: 'unseen',
  });
  expect(github.store.replayed()).toBe('unseen');
});

test.each([
  ['another creator', { creator: { id: 4242, login: 'ci', type: 'Bot' } }],
  ['a null creator', { creator: null }],
  ['another context, with a parseable description', { context: 'ci/build' }],
])('replay ignores a record of this identity from %s', async (_name, options) => {
  const github = fakeGithub({ statuses: [status(options)] });
  await expect(github.store.replay(IDENTITY, SOURCE_STARTED_MS)).resolves.toMatchObject({
    state: 'unseen',
  });
});

test('replay reads past a newest App record that does not parse', async () => {
  const github = fakeGithub({
    statuses: [status({ description: 'Forged text', seconds: 90 }), status({ seconds: 60 })],
  });
  await expect(github.store.replay(IDENTITY, SOURCE_STARTED_MS)).resolves.toMatchObject({
    state: 'claimed',
  });
});

test('replay stops at the first record created before the source attempt started', async () => {
  // Busy head: a matching record lies beyond the cutoff record, on a page the scan must not read.
  const github = fakeGithub({
    pageSize: 2,
    statuses: [
      status({ runAttempt: 3, seconds: 90 }),
      status({ runAttempt: 2, seconds: 80 }),
      status({ runAttempt: 2, seconds: -1 }),
      status({ runAttempt: 2, seconds: -2 }),
      status({ seconds: -3 }),
    ],
  });
  await withValues({ 'publication.claimReadPages': 3 }, async () => {
    await expect(github.store.replay(IDENTITY, SOURCE_STARTED_MS)).resolves.toMatchObject({
      state: 'unseen',
    });
  });
  expect(github.log).toEqual(['app', 'bot', 'list 1', 'list 2']);
});

test('replay reaches a record dated after the source attempt started but before the reviewer run', async () => {
  // A record not of this identity, dated in that span, ends page 1; this identity's record, in the
  // same span, is on page 2. A late cutoff, or stopping the paging at that record, misses it.
  const github = fakeGithub({
    pageSize: 1,
    statuses: [status({ runAttempt: 2, seconds: 20 }), status({ seconds: 10 })],
  });
  await withValues({ 'publication.claimReadPages': 2 }, async () => {
    await expect(github.store.replay(IDENTITY, SOURCE_STARTED_MS)).resolves.toMatchObject({
      state: 'claimed',
    });
  });
  expect(github.log).toEqual(['app', 'bot', 'list 1', 'list 2']);
});

test.each([
  ['a failed read', { list: () => ({ kind: 'unavailable', reason: 'timeout' }) }],
  ['a read that is not a list', { list: () => ({ kind: 'available', value: {}, next: false }) }],
  [
    'a record with no creation time',
    {
      list: () => ({
        kind: 'available',
        value: [{ ...status({ runAttempt: 2 }), created_at: 'yesterday' }],
        next: false,
      }),
    },
  ],
  ['an oversized read', { list: () => ({ kind: 'unavailable', reason: 'budget' }) }],
  [
    'the page bound reached first',
    { statuses: [status({ runAttempt: 2, seconds: 90 }), status({ seconds: 60 })], pageSize: 1 },
  ],
] as const)('fails the replay read on %s, never unseen', async (_name, options) => {
  const github = fakeGithub(options as Parameters<typeof fakeGithub>[0]);
  await expect(github.store.replay(IDENTITY, SOURCE_STARTED_MS)).rejects.toBeInstanceOf(
    ReadFailure,
  );
});

test("claims with T2's pending write, read in-process before it and confirmed after it", async () => {
  const github = fakeGithub();
  const claim = await claimed(github);
  expect(claim).toEqual({ kind: 'owned', identity: IDENTITY, owner: '501/2', generation: 1 });
  // Before the write there is no record to read, so the pre-write gate adds no list read.
  expect(github.log).toEqual([
    'app',
    'bot',
    'list 1',
    'run',
    'pr',
    'create pending',
    'run',
    'pr',
    'list 1',
  ]);
  await expect(github.store.read(claim)).resolves.toMatchObject({ kind: 'owned' });
  await expect(github.store.confirm(claim)).resolves.toEqual({
    kind: 'owned',
    identity: IDENTITY,
    state: 'pending',
  });
  // T3's input names the confirmed pending write's receipt.
  expect(github.store.pending()).toEqual({
    headSha: HEAD,
    state: 'pending',
    context: 'dependabot-review',
    statusId: expect.any(Number),
  });
});

test('writes the pending claim record with the source run in its description and this run as its target', async () => {
  const github = fakeGithub();
  await claimed(github);
  expect(github.created).toEqual([
    {
      repository: REPOSITORY,
      sha: HEAD,
      state: 'pending',
      context: 'dependabot-review',
      target_url: TARGET,
      description: 'Review in progress (CI run 401, attempt 1)',
    },
  ]);
});

test('confirms a pending record the list shows only after one lag delay, re-reading no earlier', async () => {
  const github = fakeGithub({ landing: 'lagged' });
  const claim = await claimed(github);
  const lag = limit('publication.confirmLagMs');
  expect(github.log.slice(-3)).toEqual(['list 1', `delay ${lag}`, 'list 1']);
  expect(github.listedAt.at(-1)).toBeGreaterThanOrEqual(lag);
  await expect(github.store.confirm(claim)).resolves.toMatchObject({ state: 'pending' });
});

test('fails the claim when the record is still missing after the one lag re-read', async () => {
  // The fake lists the record after a second lag delay, so a second re-read would find it.
  const github = fakeGithub({ landing: 'lagged-twice' });
  await github.store.replay(IDENTITY, SOURCE_STARTED_MS);
  await expect(github.store.claim(binding(), REVIEWER)).resolves.toMatchObject({
    kind: 'status-error',
    error: { category: 'post-write', field: 'ownership', publication: 'confirmed' },
  });
  expect(github.log.filter((entry) => entry.startsWith('delay'))).toHaveLength(1);
});

test('a cut lag wait ends that read and leaves the next confirm its own re-read', async () => {
  // A signal during the post-pending check's lag wait (G1 requirement 9): the check stops without
  // its re-read, and the always-run attempt's deciding read still waits out the lag once.
  const github = fakeGithub({ landing: 'lagged', cutDelays: 1 });
  await github.store.replay(IDENTITY, SOURCE_STARTED_MS);
  await expect(github.store.claim(binding(), REVIEWER)).resolves.toMatchObject({
    kind: 'status-error',
    error: { category: 'post-write', field: 'ownership' },
  });
  const lag = limit('publication.confirmLagMs');
  expect(github.log.slice(-2)).toEqual(['list 1', `cut ${lag}`]);
  const claim = ownedClaimFor(binding(), REVIEWER);
  await expect(github.store.confirm(claim)).resolves.toEqual({
    kind: 'owned',
    identity: IDENTITY,
    state: 'pending',
  });
  expect(github.log.slice(-3)).toEqual(['list 1', `delay ${lag}`, 'list 1']);
});

test('does not re-read a later confirm that finds no record of this run', async () => {
  // Missing after the comment: the fake shows the record again after one lag delay, so a re-read
  // would turn the ownership error into owned.
  const github = fakeGithub();
  const claim = await claimed(github);
  github.hideOwn(limit('publication.confirmLagMs'));
  await expect(github.store.confirm(claim)).resolves.toEqual({ kind: 'error', identity: IDENTITY });
  expect(github.log.some((entry) => entry.startsWith('delay'))).toBe(false);
});

test.each([
  ['another creator', { creator: { id: 4242, login: 'ci', type: 'Bot' } }],
  ['a null creator', { creator: null }],
  ['another context, with a parseable description', { context: 'ci/build' }],
])("confirm ignores a record above this run's own from %s", async (_name, options) => {
  // The ignored record carries a different identity, so accepting it would report lost.
  const github = fakeGithub();
  const claim = await claimed(github);
  github.prepend(status({ ...options, runAttempt: 2, seconds: 200 }));
  await expect(github.store.confirm(claim)).resolves.toEqual({
    kind: 'owned',
    identity: IDENTITY,
    state: 'pending',
  });
});

test('confirm reports an ownership error when the newest App record does not parse', async () => {
  // This run's own record sits beneath it, so skipping it as replay does would report owned, and
  // treating it as another identity would report lost.
  const github = fakeGithub();
  const claim = await claimed(github);
  github.prepend(status({ description: 'Forged text', seconds: 200 }));
  await expect(github.store.confirm(claim)).resolves.toEqual({ kind: 'error', identity: IDENTITY });
});

test.each([
  ['a newer record of another identity', { runAttempt: 2 }],
  ['this identity under another target URL', { target: `${TARGET}0` }],
])('confirm reports lost under %s', async (_name, options) => {
  const github = fakeGithub();
  const claim = await claimed(github);
  github.prepend(status({ ...options, seconds: 200 }));
  await expect(github.store.confirm(claim)).resolves.toEqual({ kind: 'lost', identity: IDENTITY });
});

test("confirm reports owned with the state of this run's newest record", async () => {
  const github = fakeGithub();
  const claim = await claimed(github);
  github.prepend(status({ state: 'success', seconds: 200 }));
  await expect(github.store.confirm(claim)).resolves.toEqual({
    kind: 'owned',
    identity: IDENTITY,
    state: 'success',
  });
});

test("confirm with this run's record not listed and another identity newest is an ownership error", async () => {
  const github = fakeGithub();
  const claim = await claimed(github);
  github.hideOwn(Number.POSITIVE_INFINITY);
  // Two App records of other identities: the older one is reached after the newest, where only
  // this run's own record may report lost.
  github.prepend(status({ runAttempt: 3, seconds: 150 }));
  github.prepend(status({ runAttempt: 2, seconds: 200 }));
  await expect(github.store.confirm(claim)).resolves.toEqual({ kind: 'error', identity: IDENTITY });
});

test.each([
  ['a failed read', () => ({ kind: 'unavailable', reason: 'timeout' }) as const],
  ['a malformed read', () => ({ kind: 'available', value: [{ id: 1 }], next: false }) as const],
  ['an oversized read', () => ({ kind: 'unavailable', reason: 'budget' }) as const],
  [
    'the page bound reached first',
    () =>
      ({
        kind: 'available',
        value: [status({ runAttempt: 2, seconds: 200 })],
        next: true,
      }) as const,
  ],
])('confirm reports %s as an ownership error, never lost', async (_name, read) => {
  let failing = false;
  const github = fakeGithub({ list: () => (failing ? read() : undefined) });
  const claim = await claimed(github);
  failing = true;
  await expect(github.store.confirm(claim)).resolves.toEqual({ kind: 'error', identity: IDENTITY });
});

test('a crash after pending leaves the identity claimed, and a new attempt claims its own', async () => {
  // Design 4: recovery is a new CI attempt, never a rerun of the reviewer job.
  const first = fakeGithub();
  await claimed(first);
  const statuses = [status({ seconds: 120 })];
  const rerun = fakeGithub({ statuses });
  await expect(rerun.store.replay(IDENTITY, SOURCE_STARTED_MS)).resolves.toMatchObject({
    state: 'claimed',
  });
  const next: ReviewIdentity = Object.freeze([101, 301, 401, 2, 42, HEAD]) as ReviewIdentity;
  const attempt = fakeGithub({ statuses, attempt: 2 });
  await expect(attempt.store.replay(next, SOURCE_STARTED_MS)).resolves.toMatchObject({
    state: 'unseen',
  });
  await expect(attempt.store.claim(binding(next), REVIEWER)).resolves.toMatchObject({
    kind: 'owned',
    identity: next,
    generation: 2,
  });
});

test('reports a claim stopped by T2 as obsolete or a status error, and holds nothing in-process', async () => {
  const github = fakeGithub({ attempt: 2 });
  await github.store.replay(IDENTITY, SOURCE_STARTED_MS);
  await expect(github.store.claim(binding(), REVIEWER)).resolves.toEqual({
    kind: 'obsolete',
    identity: IDENTITY,
    cause: 'newer-attempt',
    publication: 'not-attempted',
  });
  expect(github.log).not.toContain('create pending');
  expect(github.store.pending()).toBeNull();
  const missing = fakeGithub();
  await missing.store.replay(IDENTITY, SOURCE_STARTED_MS);
  const result = await missing.store.claim(binding(), undefined);
  expect(result).toMatchObject({ kind: 'status-error', error: { category: 'input' } });
  expect(missing.log).not.toContain('create pending');
});

test('complete and abandon settle the in-process claim without a request', async () => {
  const github = fakeGithub();
  const claim = await claimed(github);
  const requests = github.log.length;
  await github.store.complete(claim);
  await expect(github.store.read(claim)).resolves.toMatchObject({ kind: 'completed' });
  await github.store.abandon(claim);
  await expect(github.store.read(claim)).resolves.toMatchObject({ kind: 'lost' });
  expect(github.log).toHaveLength(requests);
});

test('replay reaches a record created exactly when the source attempt started', async () => {
  // The scan ends only at a record created before the cutoff, never at one created at it.
  const github = fakeGithub({
    statuses: [status({ seconds: 0 }), status({ seconds: -1, runAttempt: 2 })],
  });
  await expect(github.store.replay(IDENTITY, SOURCE_STARTED_MS)).resolves.toMatchObject({
    state: 'claimed',
  });
});

test('a record whose state is not the one its description names carries no claim', async () => {
  // A success record with a pending description is no claim of this run, so replay sees none.
  const github = fakeGithub({ statuses: [{ ...status(), state: 'success' }] });
  await expect(github.store.replay(IDENTITY, SOURCE_STARTED_MS)).resolves.toMatchObject({
    state: 'unseen',
  });
});

test('a failed read after pending leaves the next confirm its lag re-read', async () => {
  // The claim's post-pending read fails; the record is listed only after one lag. Only a read that
  // completed counts as the first since pending, so the next confirm still waits and finds it.
  let failNext = false;
  const github = fakeGithub({
    landing: 'lagged',
    list: () => {
      if (!failNext) return undefined;
      failNext = false;
      return { kind: 'unavailable', reason: 'timeout' };
    },
  });
  await expect(github.store.replay(IDENTITY, SOURCE_STARTED_MS)).resolves.toMatchObject({
    state: 'unseen',
  });
  // Before pending the claim's ownership read is in-process, so the first list read it makes is
  // the one after the pending write.
  failNext = true;
  await expect(github.store.claim(binding(), REVIEWER)).resolves.toMatchObject({
    kind: 'status-error',
  });
  await expect(github.store.confirm(ownedClaimFor(binding(), REVIEWER))).resolves.toEqual({
    kind: 'owned',
    identity: IDENTITY,
    state: 'pending',
  });
  expect(github.log.filter((entry) => entry.startsWith('delay'))).toHaveLength(1);
});

test('replay refuses an identity for another repository', async () => {
  const github = fakeGithub({ statuses: [status()] });
  const other = Object.freeze([102, ...IDENTITY.slice(1)]) as ReviewIdentity;
  await expect(github.store.replay(other, SOURCE_STARTED_MS)).rejects.toBeInstanceOf(ReadFailure);
});
