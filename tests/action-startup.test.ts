import { fork, spawnSync, type ChildProcess } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect, test } from 'vite-plus/test';
import { HEAD, eventFile } from './parity/startup-github.js';
import { SLUG, liveGithub } from './support/live-github.js';
import { upstreamScenario } from './parity/upstream.js';
import { BINARY_BYTES } from '../src/format.js';
import { limit } from '../src/limits.js';
import { HEAP_EXIT_CODE } from '../src/relaunch.js';
import { GITHUB_GRAPHQL_URL, tagExistenceQuery } from '../src/evidence/upstream-read.js';

const repo = fileURLToPath(new URL('..', import.meta.url));
const entry = '.github/actions/dependabot-review/dist/index.js';
const sentinel = 'startup-test-sentinel-secret';
/** The App token the bundle receives; it must never reach stdout or stderr. */
const appTokenSentinel = 'startup-test-app-token-sentinel';
const APP_AUTHORIZATION = `Bearer ${appTokenSentinel}`;
let shipped = '';

/** Copies the files a consumer runner would check out: tracked or new, never ignored. */
beforeAll(() => {
  // Node's permission model checks real paths, so resolve symlinked temp roots.
  shipped = realpathSync(mkdtempSync(join(tmpdir(), 'action-startup-')));
  const listed = spawnSync(
    'git',
    ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
    {
      cwd: repo,
      encoding: 'utf8',
    },
  );
  expect(listed.status).toBe(0);
  // A tracked file deleted in the working tree is simply absent from the shipped layout.
  for (const file of listed.stdout
    .split('\0')
    .filter((name) => name && existsSync(join(repo, name)))) {
    mkdirSync(join(shipped, dirname(file)), { recursive: true });
    cpSync(join(repo, file), join(shipped, file));
  }
});
afterAll(() => rmSync(shipped, { recursive: true, force: true }));

function start(args: string[] = []) {
  const { NODE_OPTIONS: _ignored, ...env } = process.env;
  return spawnSync(
    process.execPath,
    ['--no-experimental-strip-types', ...args, join(shipped, entry)],
    {
      cwd: shipped,
      encoding: 'utf8',
      env: { ...env, REVIEW_SENTINEL: sentinel },
    },
  );
}

function liveEnvironment(eventPath: string, llmApiKey = sentinel) {
  return {
    INPUT_GITHUB_TOKEN: 'read-token',
    INPUT_APP_TOKEN: appTokenSentinel,
    INPUT_APP_SLUG: SLUG,
    INPUT_LLM_API_KEY: llmApiKey,
    INPUT_CI_WORKFLOW: '.github/workflows/ci.yml',
    INPUT_JOB_TIMEOUT_MINUTES: '18',
    GITHUB_REPOSITORY: 'example/consumer',
    GITHUB_REPOSITORY_ID: '101',
    GITHUB_RUN_ID: '501',
    GITHUB_RUN_ATTEMPT: '1',
    GITHUB_EVENT_NAME: 'workflow_run',
    GITHUB_EVENT_PATH: eventPath,
    GITHUB_STEP_SUMMARY: join(shipped, 'step-summary.md'),
  };
}

test('shipped layout has no installed dependencies', () => {
  const bundle = join(shipped, entry);
  const original = readFileSync(bundle, 'utf8');
  writeFileSync(bundle, `import 'yaml';\n${original}`);
  try {
    const result = start();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('ERR_MODULE_NOT_FOUND');
  } finally {
    writeFileSync(bundle, original);
  }
});

test('starts on Node.js 24 without a TypeScript loader or installed dependencies', () => {
  const result = start();
  expect(result.stderr).toBe('dependabot-review: runtime configuration invalid; no review ran.\n');
  expect(result.stdout).toBe('');
  expect(result.status).toBe(78);
});

test('starts with filesystem reads limited to the checkout and never prints environment secrets', () => {
  // The permission model forbids the relaunch's child process, so the old-generation size is
  // given directly; the action checks its heap limit and runs without relaunching.
  const oldSpace = Math.ceil(limit('runner.heapBytes') / BINARY_BYTES.MiB);
  const result = start([
    '--permission',
    `--allow-fs-read=${shipped}`,
    `--max-old-space-size=${oldSpace}`,
  ]);
  expect(result.stderr).toBe('dependabot-review: runtime configuration invalid; no review ran.\n');
  expect(result.status).toBe(78);
  expect(result.stdout + result.stderr).not.toContain(sentinel);
});

test('shipped action stops with a clear error when it cannot relaunch with the runner heap', () => {
  // Without permission to start a child process the relaunch cannot spawn, and the action must
  // not fall back to V8's default heap.
  const result = start(['--permission', `--allow-fs-read=${shipped}`]);
  expect(result.stderr).toBe(
    'dependabot-review: Node could not be relaunched with the runner heap; no review ran.\n',
  );
  expect(result.status).toBe(HEAP_EXIT_CODE);
  expect(result.stdout + result.stderr).not.toContain(sentinel);
});

const MODEL_ENDPOINT = 'https://api.mistral.ai/v1/chat/completions';
type Request = { method: string; url: string; authorization: string | null; body?: unknown };

const OSV_QUERY = 'https://api.osv.dev/v1/query';
/** Whether a body is exactly the fixed tag existence query for its own candidate count. */
function isTagExistenceQuery(body: unknown): boolean {
  try {
    const sent = JSON.parse(String(body)) as { query?: unknown; variables?: object };
    const count = Object.keys(sent.variables ?? {}).filter((key) => /^q\d+$/.test(key)).length;
    return count > 0 && sent.query === tagExistenceQuery(count);
  } catch {
    return false;
  }
}
type RequestKind =
  | 'read'
  | 'model'
  | 'osv'
  | 'tag-existence'
  | 'app-read'
  | 'status-list'
  | 'status-write'
  | 'comment-list'
  | 'comment-create'
  | 'comment-read'
  | 'comment-update';

const REPO_PATH = '/repos/example/consumer';
const APP_ROUTES: ReadonlyArray<readonly [kind: RequestKind, method: string, path: RegExp]> = [
  ['app-read', 'GET', new RegExp(`^/apps/${SLUG}$`)],
  ['status-list', 'GET', new RegExp(`^${REPO_PATH}/commits/[0-9a-f]{40}/statuses$`)],
  ['status-write', 'POST', new RegExp(`^${REPO_PATH}/statuses/[0-9a-f]{40}$`)],
  ['comment-list', 'GET', new RegExp(`^${REPO_PATH}/issues/\\d+/comments$`)],
  ['comment-create', 'POST', new RegExp(`^${REPO_PATH}/issues/\\d+/comments$`)],
  ['comment-read', 'GET', new RegExp(`^${REPO_PATH}/issues/comments/\\d+$`)],
  ['comment-update', 'PATCH', new RegExp(`^${REPO_PATH}/issues/comments/\\d+$`)],
];

/**
 * The shipped bundle's write set (G1's W2 amendment to requirement 8): what each request is, or
 * null for one outside it. The only writes are the App-token status and comment writes, and the
 * only App-token reads are the App read, the head's status list, and T3's comment list and read,
 * all at GitHub's API origin. Three POSTs stay exempt: the one model call with the model key; the
 * credential-free OSV query (W2 Amendment 6); and the fixed tag existence query with the read token
 * (S2 Batched Tag Existence Amendment item 8). Every other request is a read: a GET with the read
 * token at GitHub's API origin, or a GET with no credential.
 */
function classify(
  { method, url, authorization, body }: Request,
  modelKey: string,
): RequestKind | null {
  const parsed = new URL(url);
  if (method === 'POST' && url === MODEL_ENDPOINT && authorization === `Bearer ${modelKey}`)
    return 'model';
  if (method === 'POST' && url === OSV_QUERY && authorization === null) return 'osv';
  if (
    method === 'POST' &&
    url === GITHUB_GRAPHQL_URL &&
    authorization === 'Bearer read-token' &&
    isTagExistenceQuery(body)
  )
    return 'tag-existence';
  if (authorization === APP_AUTHORIZATION) {
    if (parsed.origin !== 'https://api.github.com') return null;
    const route = APP_ROUTES.find(
      ([, allowed, path]) => method === allowed && path.test(parsed.pathname),
    );
    return route?.[0] ?? null;
  }
  if (method !== 'GET') return null;
  if (authorization === null) return 'read';
  return authorization === 'Bearer read-token' && parsed.origin === 'https://api.github.com'
    ? 'read'
    : null;
}

test('the write set exempts the credential-free OSV query and nothing else at OSV', () => {
  const key = 'model-key';
  const query = { method: 'POST', url: OSV_QUERY, authorization: null };
  expect(classify(query, key)).toBe('osv');
  expect(classify({ ...query, authorization: 'Bearer read-token' }, key)).toBeNull();
  expect(classify({ ...query, authorization: `Bearer ${key}` }, key)).toBeNull();
  expect(classify({ ...query, method: 'PUT' }, key)).toBeNull();
  expect(classify({ ...query, url: 'https://api.osv.dev/v1/querybatch' }, key)).toBeNull();
  expect(classify({ ...query, url: 'https://api.osv.dev/v1/vulns/GHSA-x' }, key)).toBeNull();
});

test('the write set exempts the read-token tag existence query and no other GraphQL', () => {
  const key = 'model-key';
  const body = JSON.stringify({
    query: tagExistenceQuery(1),
    variables: { o0: 'o', n0: 'r', q0: 'refs/tags/v1.0.0' },
  });
  const query = {
    method: 'POST',
    url: GITHUB_GRAPHQL_URL,
    authorization: 'Bearer read-token',
    body,
  };
  expect(classify(query, key)).toBe('tag-existence');
  expect(classify({ ...query, authorization: null }, key)).toBeNull();
  expect(classify({ ...query, authorization: `Bearer ${key}` }, key)).toBeNull();
  expect(classify({ ...query, authorization: APP_AUTHORIZATION }, key)).toBeNull();
  expect(classify({ ...query, method: 'PUT' }, key)).toBeNull();
  expect(classify({ ...query, body: undefined }, key)).toBeNull();
  expect(
    classify({ ...query, body: JSON.stringify({ query: 'mutation { x }', variables: {} }) }, key),
  ).toBeNull();
  expect(
    classify(
      { ...query, body: JSON.stringify({ query: tagExistenceQuery(2), variables: { q0: 'x' } }) },
      key,
    ),
  ).toBeNull();
});

test('the write set exempts exactly the one model call', () => {
  const key = 'model-key';
  const call = { method: 'POST', url: MODEL_ENDPOINT, authorization: `Bearer ${key}` };
  expect(classify(call, key)).toBe('model');
  expect(classify({ ...call, authorization: 'Bearer other' }, key)).toBeNull();
  expect(classify({ ...call, authorization: APP_AUTHORIZATION }, key)).toBeNull();
  expect(classify({ ...call, method: 'PUT' }, key)).toBeNull();
  expect(classify({ ...call, url: `${MODEL_ENDPOINT}/other` }, key)).toBeNull();
  expect(classify({ ...call, method: 'GET' }, key)).toBeNull();
});

test('the write set allows the App token only on its status and comment routes at GitHub', () => {
  const key = 'model-key';
  const repo = `https://api.github.com${REPO_PATH}`;
  const app = (method: string, url: string) =>
    classify({ method, url, authorization: APP_AUTHORIZATION }, key);
  expect(app('GET', `https://api.github.com/apps/${SLUG}`)).toBe('app-read');
  expect(app('GET', `${repo}/commits/${HEAD}/statuses`)).toBe('status-list');
  expect(app('POST', `${repo}/statuses/${HEAD}`)).toBe('status-write');
  expect(app('GET', `${repo}/issues/42/comments`)).toBe('comment-list');
  expect(app('POST', `${repo}/issues/42/comments`)).toBe('comment-create');
  expect(app('GET', `${repo}/issues/comments/7`)).toBe('comment-read');
  expect(app('PATCH', `${repo}/issues/comments/7`)).toBe('comment-update');
  // Any other App-token request is outside the set: another route, method, App, or origin.
  expect(app('GET', repo)).toBeNull();
  expect(app('GET', `https://api.github.com/users/${SLUG}[bot]`)).toBeNull();
  expect(app('GET', 'https://api.github.com/apps/other-app')).toBeNull();
  expect(app('DELETE', `${repo}/issues/comments/7`)).toBeNull();
  expect(app('PATCH', `${repo}/statuses/${HEAD}`)).toBeNull();
  expect(app('POST', `${repo}/issues/42/labels`)).toBeNull();
  expect(app('GET', `https://example.com${REPO_PATH}/commits/${HEAD}/statuses`)).toBeNull();
  // The read token reads, and only at GitHub; it never writes.
  const read = (method: string, url: string) =>
    classify({ method, url, authorization: 'Bearer read-token' }, key);
  expect(read('GET', repo)).toBe('read');
  expect(read('GET', 'https://registry.npmjs.org/x')).toBeNull();
  expect(read('POST', `${repo}/statuses/${HEAD}`)).toBeNull();
  const anonymous = { method: 'GET', url: 'https://registry.npmjs.org/x', authorization: null };
  expect(classify(anonymous, key)).toBe('read');
  expect(classify({ ...anonymous, method: 'POST' }, key)).toBeNull();
});

/**
 * Plain ESM for the child: forwards every fetch to the test over IPC and awaits the reply. It
 * accepts a Request or a URL, rejects when the caller's signal aborts, and rejects like a network
 * failure when the test answers with an error.
 */
const bridge = `
const pending = new Map();
let next = 0;
process.channel.unref();
function settle(id, finish) {
  const entry = pending.get(id);
  if (!entry) return;
  pending.delete(id);
  if (pending.size === 0) process.channel.unref();
  finish(entry);
}
process.on('message', (reply) => {
  settle(reply.id, (entry) => {
    if (reply.error) entry.reject(new TypeError('fetch failed'));
    else entry.resolve(new Response(reply.body, { status: reply.status, headers: reply.headers }));
  });
});
globalThis.fetch = (input, init) => new Promise((resolve, reject) => {
  const request = typeof input === 'object' && 'url' in input ? input : null;
  const signal = init?.signal ?? request?.signal;
  if (signal?.aborted) return reject(signal.reason);
  const id = ++next;
  pending.set(id, { resolve, reject });
  process.channel.ref();
  signal?.addEventListener('abort', () => settle(id, (entry) => entry.reject(signal.reason)), {
    once: true,
  });
  process.send({
    id,
    pid: process.pid,
    url: request ? request.url : String(input),
    method: init?.method ?? request?.method ?? 'GET',
    redirect: init?.redirect ?? request?.redirect,
    credentials: init?.credentials ?? request?.credentials,
    authorization: new Headers(init?.headers ?? request?.headers ?? {}).get('authorization'),
    body: typeof init?.body === 'string' ? init.body : null,
  });
});
`;

/**
 * What the test answers the one model call with: an HTTP status, a network failure, or a 200 reply
 * carrying the given assistant `content` and finish reason.
 */
type ModelReply = number | 'network-error' | { content: unknown; finish: 'stop' | 'length' };

function modelAnswer(id: number, modelReply: ModelReply) {
  if (modelReply === 'network-error') return { id, error: true };
  if (typeof modelReply === 'number')
    return { id, status: modelReply, body: 'RAW_PROVIDER_BODY', headers: {} };
  return {
    id,
    status: 200,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      choices: [
        {
          index: 0,
          finish_reason: modelReply.finish,
          message: {
            role: 'assistant',
            content: modelReply.content,
            tool_calls: [],
            refusal: null,
          },
        },
      ],
    }),
  };
}

type Reply = { status: number; body: string; headers: Record<string, string> };
type BridgedRequest = Request & {
  id: number;
  pid: number;
  redirect?: RequestRedirect;
  credentials?: RequestCredentials;
  body?: string | null;
};

/**
 * Runs the shipped bundle against the shared live GitHub fake over the IPC bridge. Every request is
 * classified against the write set; `respond` may answer one first, and `hold` may delay a reply
 * while the test signals the process.
 */
async function startLive(
  options: {
    modelReply?: ModelReply;
    llmApiKey?: string;
    github?: NonNullable<Parameters<typeof liveGithub>[0]>['github'];
    respond?: (url: string, request: BridgedRequest) => Reply | undefined;
    hold?: (request: BridgedRequest, entry: ChildProcess) => Promise<void> | undefined;
  } = {},
) {
  const eventPath = join(shipped, 'event.json');
  const bridgePath = join(shipped, 'bridge.mjs');
  writeFileSync(eventPath, eventFile);
  writeFileSync(bridgePath, bridge);
  const github = liveGithub({ appToken: APP_AUTHORIZATION, github: options.github });
  const requests: Request[] = [];
  const kinds: RequestKind[] = [];
  const unclassified: string[] = [];
  const writes: string[] = [];
  const modelCalls: string[] = [];
  let graphqlPosts = 0;
  const { NODE_OPTIONS: _ignored, ...env } = process.env;
  const child = fork(join(shipped, entry), [], {
    cwd: shipped,
    execArgv: ['--no-experimental-strip-types', '--import', bridgePath],
    silent: true,
    env: { ...env, ...liveEnvironment(eventPath, options.llmApiKey ?? sentinel) },
  });
  let stderr = '';
  let stdout = '';
  child.stderr?.on('data', (chunk) => (stderr += chunk));
  child.stdout?.on('data', (chunk) => (stdout += chunk));
  const reply = (message: object) => {
    // A child that already exited cannot be answered, and must not fail the test with an error.
    if (child.connected) child.send(message);
  };
  child.on('message', async (message: BridgedRequest) => {
    try {
      const request = {
        method: message.method,
        url: message.url,
        authorization: message.authorization,
        body: message.body,
      };
      requests.push(request);
      const kind = classify(request, sentinel);
      if (kind === null) unclassified.push(`${message.method} ${message.url}`);
      else kinds.push(kind);
      if (kind === 'status-write')
        writes.push(`status ${(JSON.parse(String(message.body)) as { state: string }).state}`);
      if (kind === 'comment-create' || kind === 'comment-update') writes.push(kind);
      if (message.method === 'POST' && message.url === GITHUB_GRAPHQL_URL) graphqlPosts += 1;
      await options.hold?.(message, child);
      if (message.url === MODEL_ENDPOINT) {
        modelCalls.push(message.method);
        reply(modelAnswer(message.id, options.modelReply ?? 503));
        return;
      }
      const answered = options.respond?.(message.url, message);
      if (answered) {
        reply({ id: message.id, ...answered });
        return;
      }
      const headers: Record<string, string> = {};
      if (message.authorization) headers.authorization = message.authorization;
      const response = await github.fetch(message.url, {
        method: message.method,
        redirect: message.redirect,
        credentials: message.credentials,
        headers,
        ...(typeof message.body === 'string' ? { body: message.body } : {}),
      });
      reply({
        id: message.id,
        status: response.status,
        body: await response.text(),
        headers: Object.fromEntries(response.headers),
      });
    } catch {
      // A request the fake cannot handle must not leave the child waiting.
      unclassified.push(`unhandled ${String(message?.url)}`);
      reply({ id: message.id, status: 500, body: '', headers: {} });
    }
  });
  // A hung child is killed so it never outlives the test.
  const killer = setTimeout(() => child.kill('SIGKILL'), 20_000);
  const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve) => {
      child.on('error', () => resolve({ code: null, signal: null }));
      child.on('close', (code, signal) => resolve({ code, signal }));
    },
  );
  clearTimeout(killer);
  return {
    stderr,
    stdout,
    code: exit.code,
    signal: exit.signal,
    requests,
    kinds,
    unclassified,
    writes,
    modelCalls,
    graphqlPosts,
    statuses: github.statuses,
  };
}

test('shipped action publishes a complete review: pending, the comment, then success', async () => {
  const result = await startLive();
  expect(result.stderr).toBe(
    'dependabot-review: published complete; analysis 0 calls, max split depth 0; status success.\n',
  );
  expect(result.code).toBe(0);
  expect(result.unclassified).toEqual([]);
  expect(result.writes).toEqual(['status pending', 'comment-create', 'status success']);
  // The allowed App-token reads all ran: the App, the head's statuses, and the PR's comments.
  for (const kind of ['app-read', 'status-list', 'comment-list'] as const)
    expect(result.kinds, kind).toContain(kind);
  expect(result.stdout + result.stderr).not.toContain(sentinel);
  expect(result.stdout + result.stderr).not.toContain(appTokenSentinel);
}, 30_000);

test('shipped action records a fixed snapshot stage as failure, within the write set', async () => {
  const result = await startLive({
    respond: (url) =>
      new URL(url).pathname === REPO_PATH
        ? { status: 500, body: 'sentinel-body', headers: {} }
        : undefined,
  });
  expect(result.stderr).toBe(
    'dependabot-review: published internal-failure at snapshot; status failure.\n',
  );
  expect(result.code).toBe(81);
  expect(result.unclassified).toEqual([]);
  expect(result.writes).toEqual(['status pending', 'status failure']);
  expect(result.stdout + result.stderr).not.toContain(sentinel);
  expect(result.stdout + result.stderr).not.toContain(appTokenSentinel);
  expect(result.stdout + result.stderr).not.toContain('sentinel-body');
}, 30_000);

test('shipped action records a fixed freshness field and reason without secrets', async () => {
  // Only the pipeline's first check after the claim fails its PR read; T2's gate reads it again.
  let listed = false;
  let failed = false;
  const result = await startLive({
    respond: (url) => {
      const path = new URL(url).pathname;
      if (path.endsWith('/issues/42/comments')) listed = true;
      if (!listed || failed || !path.endsWith('/pulls/42')) return undefined;
      failed = true;
      return { status: 404, body: 'sentinel-body', headers: {} };
    },
  });
  expect(result.stderr).toBe(
    'dependabot-review: published internal-failure at freshness (pullRequest missing); status failure.\n',
  );
  expect(result.code).toBe(81);
  expect(result.unclassified).toEqual([]);
  expect(result.writes).toEqual(['status pending', 'status failure']);
  expect(result.stdout + result.stderr).not.toContain(sentinel);
  expect(result.stdout + result.stderr).not.toContain(appTokenSentinel);
  expect(result.stdout + result.stderr).not.toContain('sentinel-body');
}, 30_000);

test('shipped action records the no-key reason without any evidence request', async () => {
  const result = await startLive({ llmApiKey: '' });
  expect(result.stderr).toBe(
    'dependabot-review: published model-unavailable (no-key); status failure.\n',
  );
  expect(result.code).toBe(81);
  expect(result.unclassified).toEqual([]);
  expect(result.requests.some(({ url }) => url.includes('/git/'))).toBe(false);
  expect(result.stdout + result.stderr).not.toContain(sentinel);
  expect(result.stdout + result.stderr).not.toContain(appTokenSentinel);
}, 30_000);

test.each([
  [401, 'http-auth'],
  [503, 'http-server'],
  ['network-error', 'transport'],
] as const)(
  'shipped action records a %s model reply as %s within the write set',
  async (modelReply, reason) => {
    const result = await startLive({ modelReply, github: { changes: await upstreamScenario() } });
    expect(result.stderr).toMatch(
      new RegExp(
        `^dependabot-review: published model-unavailable \\(${reason}\\); analysis 1 call \\(\\d{1,6} ms\\), max split depth 0, not accepted: ${reason} 1; status failure\\.\\n$`,
      ),
    );
    expect(result.modelCalls).toEqual(['POST']);
    expect(result.unclassified).toEqual([]);
    expect(result.writes).toEqual(['status pending', 'status failure']);
    // The shipped run sends the tag existence query, so its guard exemption is exercised.
    expect(result.graphqlPosts).toBeGreaterThan(0);
    expect(result.code).toBe(81);
    expect(result.stderr).not.toContain(sentinel);
    expect(result.stderr).not.toContain(appTokenSentinel);
    expect(result.stderr).not.toContain('RAW_PROVIDER_BODY');
  },
  30_000,
);

const thinking = [{ type: 'text', text: 'RAW_THINKING_SENTINEL' }];
test.each([
  [
    'a thinking chunk and a non-JSON text chunk',
    {
      content: [
        { type: 'thinking', thinking },
        { type: 'text', text: 'not json' },
      ],
      finish: 'stop',
    },
    'json',
    2,
  ],
  [
    'a thinking-only reply that stopped',
    { content: [{ type: 'thinking', thinking }], finish: 'stop' },
    'envelope',
    1,
  ],
  [
    'a thinking-only reply cut off for length',
    { content: [{ type: 'thinking', thinking }], finish: 'length' },
    'length',
    'splits',
  ],
  [
    'an unknown chunk type',
    { content: [{ type: 'image_url', url: 'x' }], finish: 'stop' },
    'envelope',
    1,
  ],
] as const)(
  'shipped action parses reasoning chunks: %s',
  async (_name, modelReply, reason, expected) => {
    const splits = expected === 'splits';
    const result = await startLive({ modelReply, github: { changes: await upstreamScenario() } });
    const calls = result.modelCalls.length;
    const label = calls === 1 ? 'call' : 'calls';
    const durations = `\\d{1,6}(?:, \\d{1,6}){${Math.max(calls - 1, 0)}}`;
    expect(result.stderr).toMatch(
      new RegExp(
        `^dependabot-review: published model-unavailable \\(${reason}\\); analysis ${calls} ${label} \\(${durations} ms\\), max split depth ${splits ? 2 : 0}${expected === 2 ? ', 1 retry' : ''}, not accepted: ${reason} ${calls}; status failure\\.\\n$`,
      ),
    );
    // A truncated multi-unit batch is split and retried by M2, so it makes more than one call.
    if (splits) {
      expect(result.modelCalls.length).toBeGreaterThan(1);
      expect(new Set(result.modelCalls)).toEqual(new Set(['POST']));
      // A complete reply with wrong content is asked for once more; an envelope failure is not.
    } else expect(result.modelCalls).toEqual(Array.from({ length: expected }, () => 'POST'));
    expect(result.unclassified).toEqual([]);
    expect(result.writes).toEqual(['status pending', 'status failure']);
    expect(result.code).toBe(81);
    expect(result.stderr).not.toContain('RAW_THINKING_SENTINEL');
  },
  30_000,
);

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

test.each([
  ['through the entry process, which only forwards', false],
  ['to the entry process and the relaunched child alike, as a process-group signal is', true],
] as const)(
  'SIGINT then SIGTERM %s: the child makes exactly one attempt',
  async (_name, toChildToo) => {
    // The comment write is held open while both signals arrive, so the attempt must wait for it:
    // its failure write may arrive only after the held write is answered.
    let childPid: number | undefined;
    const order: string[] = [];
    const result = await startLive({
      respond: (url, request) => {
        if (request.method === 'POST' && new URL(url).pathname.includes('/statuses/'))
          order.push(`status ${(JSON.parse(String(request.body)) as { state: string }).state}`);
        return undefined;
      },
      hold: async (request, entryProcess) => {
        const path = new URL(request.url).pathname;
        if (request.method !== 'POST' || !path.endsWith('/issues/42/comments')) return;
        childPid = request.pid;
        expect(childPid).not.toBe(entryProcess.pid);
        const signal = (name: NodeJS.Signals) => {
          entryProcess.kill(name);
          if (toChildToo) process.kill(request.pid, name);
        };
        signal('SIGINT');
        await pause(300);
        signal('SIGTERM');
        await pause(300);
        order.push('comment answered');
      },
    });
    expect(order).toEqual(['status pending', 'comment answered', 'status failure']);
    expect(childPid).toBeDefined();
    expect(result.stderr).toBe('dependabot-review: job cancelled at comment; status failure.\n');
    // The entry process exits with the child's code; neither signal ended it.
    expect(result.signal).toBeNull();
    expect(result.code).toBe(85);
    expect(result.unclassified).toEqual([]);
    expect(result.writes).toEqual(['status pending', 'comment-create', 'status failure']);
    expect(result.stdout + result.stderr).not.toContain(appTokenSentinel);
  },
  30_000,
);
