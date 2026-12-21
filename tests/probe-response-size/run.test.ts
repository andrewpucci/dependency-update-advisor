import { expect, test } from 'vite-plus/test';
import {
  CHARACTER_CLASSES,
  commentBody,
  commitMessage,
  fieldText,
} from '../../scripts/probe-response-size/core.js';
import {
  parseArgs,
  probe,
  type Http,
  type ProbeDeps,
} from '../../scripts/probe-response-size/run.js';
import { limit } from '../../src/limits.js';

const REPO = 'tester/scratch';
const ENV = { GITHUB_TOKEN: 'ghs_jobtokenvalue', APP_TOKEN: 'ghs_apptokenvalue' };
const HEAD = 'b'.repeat(40);
const BASE = 'c'.repeat(40);
const LIMITS: ProbeDeps['limits'] = {
  fieldChars: limit('probe.responseSize.fieldChars'),
  commentMaxBytes: limit('github.comment.maxBodyBytes'),
  writeIntervalMs: limit('probe.responseSize.writeIntervalMs'),
};

const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

type Call = { token: 'job' | 'app'; method: string; path: string; body?: Record<string, string> };

/**
 * A fake GitHub. PR, run, and compare bodies carry multi-byte text, so a byte count taken as UTF-16
 * code units comes out short. Comments live on one issue.
 */
function fakeGithub(
  options: {
    fullName?: string;
    existingComments?: number;
    /** The answer to the comment list read while the given class's comment is on the issue. */
    listFails?: (name: string) => boolean;
  } = {},
) {
  const calls: Call[] = [];
  const log: string[] = [];
  const comments = new Map<number, string>();
  let nextId = 1;
  const pullBody = encode({
    number: 1,
    head: { sha: HEAD },
    base: { sha: BASE },
    body: '😀\u2028',
  });
  const runBody = encode({ id: 99, head_commit: { message: '\u2028'.repeat(10) } });
  const compareBody = encode({ commits: [{ commit: { message: '😀'.repeat(10) } }] });
  const answer = (status: number, body: Uint8Array = new Uint8Array()) => ({ status, body });
  const http =
    (token: Call['token']): Http =>
    async (method, path, body) => {
      calls.push({ token, method, path, ...(body ? { body } : {}) });
      log.push(`${method} ${path}`);
      if (path === `/repos/${REPO}`)
        return answer(200, encode({ full_name: options.fullName ?? REPO }));
      if (/\/pulls\/\d+$/.test(path)) return answer(200, pullBody);
      if (path.includes('/actions/runs?'))
        return answer(200, encode({ workflow_runs: [{ id: 99 }] }));
      if (path.endsWith('/actions/runs/99')) return answer(200, runBody);
      if (path.endsWith(`/compare/${BASE}...${HEAD}`)) return answer(200, compareBody);
      if (path.includes('/issues/7/comments?') && method === 'GET') {
        const [only] = [...comments.values()];
        const name = CHARACTER_CLASSES.find((entry) => entry.unit === only?.[0])?.name;
        if (name !== undefined && options.listFails?.(name)) throw new Error('reset');
        const listed =
          options.existingComments === undefined
            ? [...comments.values()].map((text) => ({ body: text }))
            : Array.from({ length: options.existingComments }, () => ({ body: 'x' }));
        return answer(200, encode(listed.slice(0, 1)));
      }
      if (path.endsWith('/issues/7/comments') && method === 'POST') {
        const id = nextId++;
        comments.set(id, body!.body);
        return answer(201, encode({ id, body: body!.body }));
      }
      const removed = /\/issues\/comments\/(\d+)$/.exec(path);
      if (removed && method === 'DELETE') {
        comments.delete(Number(removed[1]));
        return answer(204);
      }
      return answer(404);
    };
  const sleeps: number[] = [];
  const deps: ProbeDeps = {
    jobHttp: http('job'),
    appHttp: http('app'),
    sleep: async (ms) => {
      sleeps.push(ms);
      log.push(`sleep ${ms}`);
    },
    limits: LIMITS,
  };
  return { deps, calls, log, sleeps, comments, sizes: { pullBody, runBody, compareBody } };
}

const MEASURE = ['measure', '--repo', REPO, '--pull', '5', '--pull', '6'];

test('parses corpus and measure, and names what is missing', () => {
  expect(parseArgs(['corpus', '--class', 'astral', '--field', 'body'])).toMatchObject({
    command: 'corpus',
    entry: { name: 'astral' },
    field: 'body',
  });
  expect(parseArgs([...MEASURE, '--issue', '7'])).toEqual({
    command: 'measure',
    repo: REPO,
    pulls: [5, 6],
    issue: 7,
  });
  expect(parseArgs(['corpus', '--class', 'emoji', '--field', 'body'])).toMatchObject({
    error: expect.stringContaining('needs --class'),
  });
  expect(parseArgs(['corpus', '--class', 'ascii', '--field', 'title'])).toEqual({
    error: 'needs --field body|message',
  });
  expect(parseArgs(['measure', '--repo', REPO])).toEqual({
    error: 'needs --pull <number> for each PR',
  });
  expect(parseArgs(['measure', '--repo', REPO, '--pull', '0'])).toEqual({
    error: 'needs --pull <number> for each PR',
  });
  expect(parseArgs([...MEASURE, '--issue', 'x'])).toEqual({ error: 'needs --issue <number>' });
  expect(parseArgs(['probe'])).toEqual({ error: 'needs corpus or measure' });
});

test('the corpus command prints each field exactly and makes no request', async () => {
  const fake = fakeGithub();
  for (const entry of CHARACTER_CLASSES) {
    await expect(
      probe(['corpus', '--class', entry.name, '--field', 'body'], {}, fake.deps),
    ).resolves.toEqual({ exitCode: 0, output: fieldText(entry, LIMITS.fieldChars) });
    await expect(
      probe(['corpus', '--class', entry.name, '--field', 'message'], {}, fake.deps),
    ).resolves.toEqual({ exitCode: 0, output: commitMessage(entry, LIMITS.fieldChars) });
  }
  expect(fake.calls).toEqual([]);
});

test('measures each PR, its newest run, and its compare in decoded UTF-8 bytes with the job token', async () => {
  const fake = fakeGithub();
  const { exitCode, output } = await probe(MEASURE, ENV, fake.deps);
  expect(exitCode).toBe(0);
  const result = JSON.parse(output) as {
    reads: unknown[];
    comments: unknown;
    largestRead: unknown;
  };
  const { pullBody, runBody, compareBody } = fake.sizes;
  expect(result.reads).toEqual(
    ['pull 1', 'pull 2'].flatMap((label) => [
      { read: 'pull', label, bytes: pullBody.byteLength },
      { read: 'run', label, bytes: runBody.byteLength },
      { read: 'compare', label, bytes: compareBody.byteLength },
    ]),
  );
  expect(result.largestRead).toMatchObject({
    bytes: Math.max(pullBody.byteLength, runBody.byteLength, compareBody.byteLength),
  });
  expect(result.comments).toBeNull();
  expect(fake.calls.every((call) => call.token === 'job' && call.method === 'GET')).toBe(true);
  expect(fake.calls.map((call) => call.path)).toContain(
    `/repos/${REPO}/actions/runs?head_sha=${HEAD}&per_page=1`,
  );
  // Nothing in the output names the repository, a PR, or an ID.
  expect(output).not.toContain(REPO);
  expect(output).not.toContain(HEAD);
});

test('creates, lists, and deletes one maximum comment per class with the App token', async () => {
  const fake = fakeGithub();
  const { exitCode, output } = await probe([...MEASURE, '--issue', '7'], ENV, fake.deps);
  expect(exitCode).toBe(0);
  const result = JSON.parse(output) as {
    comments: { class: string; bytes: number; deleted: boolean }[];
    largestCommentPage: { label: string };
  };
  expect(result.comments.map((entry) => [entry.class, entry.deleted])).toEqual(
    CHARACTER_CLASSES.map(({ name }) => [name, true]),
  );
  const writes = fake.calls.filter((call) => call.method !== 'GET');
  expect(writes.every((call) => call.token === 'app')).toBe(true);
  expect(writes.filter((call) => call.method === 'POST').map((call) => call.body?.body)).toEqual(
    CHARACTER_CLASSES.map((entry) => commentBody(entry, LIMITS.commentMaxBytes)),
  );
  expect(
    fake.calls
      .filter((call) => call.path.includes('/comments'))
      .every((call) => call.token === 'app'),
  ).toBe(true);
  expect(fake.comments.size).toBe(0);
  expect(result.largestCommentPage.label).toBe('control');
});

test('comment writes wait for the full pause between them', async () => {
  const fake = fakeGithub();
  await probe([...MEASURE, '--issue', '7'], ENV, fake.deps);
  const writes = fake.log.filter((line) => /^(POST|DELETE) /.test(line));
  expect(writes).toHaveLength(2 * CHARACTER_CLASSES.length);
  expect(fake.sleeps).toEqual(Array(writes.length - 1).fill(LIMITS.writeIntervalMs));
  // Every write after the first follows a pause, with no write between the two.
  fake.log.forEach((line, index) => {
    if (/^(POST|DELETE) /.test(line) && line !== writes[0])
      expect(fake.log[index - 1]).toBe(`sleep ${LIMITS.writeIntervalMs}`);
  });
});

test('deletes a comment even when its list read fails', async () => {
  const fake = fakeGithub({ listFails: (name) => name === 'quote' });
  const { exitCode, output } = await probe([...MEASURE, '--issue', '7'], ENV, fake.deps);
  expect(exitCode).toBe(0);
  const result = JSON.parse(output) as { comments: { class: string; bytes: number | null }[] };
  expect(result.comments.find((entry) => entry.class === 'quote')).toEqual({
    class: 'quote',
    bytes: null,
    deleted: true,
  });
  expect(fake.comments.size).toBe(0);
});

test('refuses to write comments to this repository and sends no write', async () => {
  const fake = fakeGithub({ fullName: 'AndrewPucci/dependency-update-advisor' });
  await expect(probe([...MEASURE, '--issue', '7'], ENV, fake.deps)).resolves.toEqual({
    exitCode: 1,
    output: 'probe:response-size refuses to write to this repository',
  });
  expect(fake.calls.filter((call) => call.method !== 'GET')).toEqual([]);
});

test('refuses the comment phase on an issue that already has comments', async () => {
  const fake = fakeGithub({ existingComments: 1 });
  await expect(probe([...MEASURE, '--issue', '7'], ENV, fake.deps)).resolves.toEqual({
    exitCode: 1,
    output: 'probe:response-size needs an issue with no comments',
  });
  expect(fake.calls.filter((call) => call.method !== 'GET')).toEqual([]);
});

test('needs the job token, and the App token only with an issue', async () => {
  const fake = fakeGithub();
  await expect(probe(MEASURE, {}, fake.deps)).resolves.toMatchObject({ exitCode: 1 });
  await expect(
    probe([...MEASURE, '--issue', '7'], { GITHUB_TOKEN: ENV.GITHUB_TOKEN }, fake.deps),
  ).resolves.toMatchObject({ exitCode: 1 });
  expect(fake.calls).toEqual([]);
  await expect(
    probe(MEASURE, { GITHUB_TOKEN: ENV.GITHUB_TOKEN }, fake.deps),
  ).resolves.toMatchObject({ exitCode: 0 });
});
