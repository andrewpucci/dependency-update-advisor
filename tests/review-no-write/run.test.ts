import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vite-plus/test';
import { MODEL_URL } from '../../scripts/review-no-write/guard.js';
import { EXIT, main } from '../../scripts/review-no-write/run.js';
import { preparedSnapshot, type PreparedAnalysisBatch } from '../../src/analysis/contract.js';
import { analysisDocument } from '../parity/analysis.js';
import { eventFile, HEAD, mockGithub } from '../parity/startup-github.js';
import { upstreamScenario } from '../parity/upstream.js';

// The real adapter runs; this only keeps each batch, so the fake model can answer its request.
const batches = vi.hoisted(() => [] as unknown[]);
vi.mock('../../src/analysis/mistral.js', async (original) => {
  const actual = await original<typeof import('../../src/analysis/mistral.js')>();
  return {
    ...actual,
    analyzeMistralBatch: ((batch, options, deps) => {
      batches.push(batch);
      return actual.analyzeMistralBatch(batch, options, deps);
    }) as typeof actual.analyzeMistralBatch,
  };
});

// The real pipeline runs; a test can read its input or add to its result.
const pipeline = vi.hoisted(() => ({
  input: undefined as Record<string, unknown> | undefined,
  add: {} as Record<string, unknown>,
}));
vi.mock('../../src/pipeline.js', async (original) => {
  const actual = await original<typeof import('../../src/pipeline.js')>();
  return {
    ...actual,
    runReview: async (input: Parameters<typeof actual.runReview>[0]) => {
      pipeline.input = input;
      return { ...(await actual.runReview(input)), ...pipeline.add };
    },
  };
});

const API = 'https://api.github.com';
const REVISION = 'd'.repeat(40);
const KEY = 'model-key-sentinel';
// The fixture answers only this token, so a request without it fails.
const ENV = { GITHUB_TOKEN: 'read-token', MISTRAL_API_KEY: KEY };
const RAW = 'RAW_REPLY_SENTINEL';
const run = JSON.parse(eventFile).workflow_run;

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'review-no-write-'));
  batches.length = 0;
  pipeline.add = {};
  vi.stubGlobal('fetch', () => {
    throw new Error('a request bypassed the injected fetch');
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(root, { recursive: true, force: true });
});

const reply = (content: unknown) =>
  Response.json({
    id: RAW,
    object: 'chat.completion',
    model: 'synthetic-model',
    choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }],
  });
/** A valid reply to `body`, with a reasoning chunk that must never be kept. */
function accepted(body: string): Response {
  const batch = (batches as PreparedAnalysisBatch[]).find(
    (entry) => JSON.stringify(preparedSnapshot(entry)!.request) === body,
  )!;
  return reply([
    { type: 'thinking', thinking: [{ type: 'text', text: RAW }] },
    { type: 'text', text: JSON.stringify(analysisDocument(batch)) },
  ]);
}

type Options = {
  changes?: boolean;
  config?: string;
  model?: (body: string) => Response;
  /** Answers a request before the fixture does. */
  intercept?: (url: string, init: RequestInit) => Response | undefined;
  runs?: unknown[];
  pull?: Record<string, unknown>;
  argv?: string[];
  env?: Record<string, string>;
  git?: (...args: string[]) => string;
  wallNow?: () => number;
};
async function start(options: Options = {}) {
  const github = mockGithub({
    ...(options.changes === false ? {} : { changes: await upstreamScenario() }),
    ...(options.config === undefined ? {} : { config: options.config }),
  });
  const sent: string[] = [];
  const lines: string[] = [];
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    sent.push(`${init.method ?? 'GET'} ${url}`);
    const intercepted = options.intercept?.(url, init);
    if (intercepted) return intercepted;
    if (url === MODEL_URL) return (options.model ?? accepted)(String(init.body));
    const { pathname } = new URL(url);
    if (pathname === '/repos/example/consumer/actions/workflows/301/runs') {
      // As GitHub does, an unfiltered list puts other runs first.
      const { searchParams } = new URL(url);
      if (searchParams.get('head_sha') !== HEAD || searchParams.get('event') !== 'pull_request')
        return Response.json({ workflow_runs: [{ ...run, id: 999 }, run] });
      return Response.json({ workflow_runs: options.runs ?? [run] });
    }
    const response = await github.fetch(url, init);
    // The fixture serves only the fields the snapshot reads.
    if (pathname === '/repos/example/consumer')
      return Response.json({
        ...((await response.json()) as object),
        id: 101,
        full_name: 'example/consumer',
      });
    if (pathname === '/repos/example/consumer/pulls/42' && options.pull)
      return Response.json({ ...((await response.json()) as object), ...options.pull });
    return response;
  };
  const code = await main(options.argv ?? ['--pr', '42'], options.env ?? ENV, {
    repository: { owner: 'example', name: 'consumer' },
    fetch,
    now: () => performance.now(),
    wallNow: options.wallNow ?? (() => Date.parse('2026-12-26T12:00:00Z')),
    git: options.git ?? ((command) => (command === 'rev-parse' ? `${REVISION}\n` : '')),
    root,
    say: (line) => lines.push(line),
  });
  return { code, sent, output: lines.join('\n') };
}

const runsDirectory = () => join(root, '.context/no-write-review');
const saved = (): Record<string, string> => {
  const [directory] = readdirSync(runsDirectory());
  const path = join(runsDirectory(), directory);
  return Object.fromEntries(
    readdirSync(path).map((name) => [name, readFileSync(join(path, name), 'utf8')]),
  );
};
const report = () => JSON.parse(saved()['report.json']);
const modelCalls = (sent: string[]) => sent.filter((entry) => entry === `POST ${MODEL_URL}`);

test('passes a complete review with an accepted reply, and saves the comment', async () => {
  const { code, output, sent } = await start();
  expect(output).toContain('PASSED: complete');
  expect(output).not.toContain('NOT PASSED');
  expect(code).toBe(EXIT.passed);
  expect(modelCalls(sent).length).toBeGreaterThan(0);
  expect(report()).toMatchObject({
    passed: true,
    outcome: 'complete',
    reasons: [],
    revision: REVISION,
    pullNumber: 42,
    headSha: HEAD,
    refusals: [],
    reviewed: { configRevision: HEAD, configLimits: null },
  });
  expect(report().reviewed.changes).toBeGreaterThan(0);
  expect(report().analysis.callOutcomes).toContain('validated');
  expect(saved()['comment.md']).toContain('Recommendation');
  // The model calls went through the guard too.
  expect(report().requests[new URL(MODEL_URL).origin]).toBe(modelCalls(sent).length);
  // Nothing was written: every request but the three read-only POSTs was a GET.
  expect(
    sent.filter(
      (entry) =>
        !entry.startsWith('GET ') &&
        ![MODEL_URL, `${API}/graphql`, 'https://api.osv.dev/v1/query'].includes(entry.slice(5)),
    ),
  ).toEqual([]);
});

test('records where the config came from, and every request', async () => {
  const configRevision = '7'.repeat(40);
  const limits = { analysis: { maxCalls: 4 } };
  const { sent } = await start({
    config: JSON.stringify({
      version: 1,
      analysis: { provider: 'mistral', model: 'synthetic-model' },
      limits,
    }),
    // A default-branch commit apart from the PR head; the fixture's own uses one SHA for both.
    intercept: (url) =>
      url.endsWith('/commits/main')
        ? Response.json({ sha: configRevision, commit: { tree: { sha: '9'.repeat(40) } } })
        : undefined,
  });
  expect(report().reviewed).toMatchObject({ configRevision, configLimits: limits });
  // Every reader sends through the guard, or its count would fall short.
  const counted = Object.values(report().requests as Record<string, number>);
  expect(counted.reduce((sum, count) => sum + count, 0)).toBe(sent.length);
});

test('reviews the PR it is given', async () => {
  const { sent } = await start({ argv: ['--pr', '7'] });
  expect(sent).toContain(`GET ${API}/repos/example/consumer/pulls/7`);
  expect(report().pullNumber).toBe(7);
});

test('leaves a record from before the first request, in case the run is interrupted', async () => {
  const outcomes: string[] = [];
  await start({
    intercept: () => {
      outcomes.push(report().outcome);
      return undefined;
    },
  });
  expect(outcomes[0]).toBe('unfinished');
});

test('watches the PR as production does, and saves the step summary when there is one', async () => {
  pipeline.add = { summary: 'the full review' };
  await start();
  expect(pipeline.input?.watchReads).toBeDefined();
  expect(saved()['summary.md']).toBe('the full review');
});

test('does not pass a complete review that made no model call', async () => {
  const { code, output, sent } = await start({ changes: false });
  expect(modelCalls(sent)).toEqual([]);
  expect(output).toContain('NOT PASSED: complete (no model reply was accepted)');
  expect(code).toBe(EXIT.notPassed);
  expect(report()).toMatchObject({ passed: false, outcome: 'complete', reviewed: null });
});

test('does not pass a complete review in which the guard refused a request', async () => {
  // Research absorbs a refusal, so the outcome alone cannot show it. This query is made refusable
  // by changing its text on the way to the guard.
  const stringify = JSON.stringify;
  const spy = vi
    .spyOn(JSON, 'stringify')
    .mockImplementation(((value: any, ...rest: [any, any]) =>
      stringify(
        value && typeof value === 'object' && typeof value.query === 'string'
          ? { ...value, query: value.query + ' mutation { x }' }
          : value,
        ...rest,
      )) as typeof JSON.stringify);
  let result: Awaited<ReturnType<typeof start>>;
  try {
    result = await start();
  } finally {
    spy.mockRestore();
  }
  expect(result.sent.some((entry) => entry.endsWith('/graphql'))).toBe(false);
  expect(result.output).toContain('NOT PASSED: complete (the no-write guard refused a request)');
  expect(result.code).toBe(EXIT.notPassed);
  expect(report().refusals).toContain(`POST ${API}`);
});

test('names an outcome other than complete, and keeps no rejected reply', async () => {
  const { code, output } = await start({ model: () => reply(`${RAW} is not JSON`) });
  expect(output).toContain('NOT PASSED: model-unavailable (json)');
  expect(code).toBe(EXIT.notPassed);
  expect(report()).toMatchObject({ passed: false, outcome: 'model-unavailable' });
  expect(output + Object.values(saved()).join('')).not.toContain(RAW);
});

test('does not pass an outcome that gives no reason', async () => {
  const { code, output } = await start({ config: '{' });
  expect(output).toContain('NOT PASSED: invalid-config');
  expect(code).toBe(EXIT.notPassed);
  expect(report()).toMatchObject({ passed: false, outcome: 'invalid-config', reasons: [] });
});

test.each<[string, Record<string, unknown>, string, string[]]>([
  [
    'a freshness failure',
    {
      outcome: 'internal-failure',
      handoff: { stage: 'freshness', gaps: [] },
      diagnostics: { detail: { owner: 'freshness', field: 'run', reason: 'budget' } },
    },
    'internal-failure (freshness; run budget)',
    ['freshness', 'run budget'],
  ],
  [
    'an assessment failure',
    {
      outcome: 'internal-failure',
      handoff: { stage: 'assessment', gaps: [] },
      diagnostics: { detail: { owner: 'assessment', reason: 'render-rejected' } },
    },
    'internal-failure (assessment; render-rejected)',
    ['assessment', 'render-rejected'],
  ],
  [
    'a model failure',
    {
      outcome: 'model-unavailable',
      handoff: { gaps: [] },
      diagnostics: { detail: { owner: 'model-unavailable', reason: 'http-auth' } },
    },
    'model-unavailable (http-auth)',
    ['http-auth'],
  ],
  [
    'a stale run',
    { outcome: 'stale', handoff: { gaps: [] }, cause: 'head-moved' },
    'stale (head-moved)',
    ['head-moved'],
  ],
])('reports the fixed reasons for %s, in order', async (_name, add, printed, reasons) => {
  const analysisTiming = {
    callsDispatched: 1,
    callDurationsMs: [12],
    callOutcomes: ['reference'],
    retryCalls: 0,
    maxSplitDepth: 0,
  };
  pipeline.add = { ...add, diagnostics: { ...(add.diagnostics as object), analysisTiming } };
  const { code, output } = await start();
  expect(code).toBe(EXIT.notPassed);
  expect(output).toContain(`NOT PASSED: ${printed}`);
  expect(report()).toMatchObject({ passed: false, outcome: add.outcome });
  expect(report().reasons).toEqual(reasons);
  expect(report().analysis).toEqual(analysisTiming);
});

test('never prints or saves a credential, reasoning text, or the reply envelope', async () => {
  const { output } = await start();
  const everything = output + Object.values(saved()).join('');
  for (const secret of [ENV.GITHUB_TOKEN, KEY, RAW]) expect(everything).not.toContain(secret);
});

test('an unexpected error is recorded with fixed text only', async () => {
  let readings = 0;
  const { code, output } = await start({
    // The first reading names the run; the second is taken once the review is being set up.
    wallNow: () => {
      if (readings++ > 0) throw new Error(`failed with ${KEY}`);
      return Date.parse('2026-12-26T12:00:00Z');
    },
  });
  expect(code).toBe(EXIT.notPassed);
  expect(output).toContain('NOT PASSED: the run stopped on an unexpected error');
  expect(report()).toMatchObject({ passed: false, outcome: 'error' });
  expect(output + Object.values(saved()).join('')).not.toContain(KEY);
});

test('keeps an earlier run instead of overwriting it', async () => {
  await start();
  const before = saved();
  const second = await start();
  expect(second.code).toBe(EXIT.notStarted);
  expect(second.sent).toEqual([]);
  expect(readdirSync(runsDirectory())).toHaveLength(1);
  expect(saved()).toEqual(before);
});

test('warns when the run used more REST requests than a workflow token allows', async () => {
  const quiet = await start();
  expect(quiet.output).not.toContain('warning');
  rmSync(runsDirectory(), { recursive: true });
  // The fixture makes far fewer requests, so the quota is lowered instead.
  const limits = await import('../../src/limits.js');
  const spy = vi
    .spyOn(limits, 'limit')
    .mockImplementation((id) =>
      id === 'github.token.restRequestsPerHour' ? 1 : limits.limitEntry(id).value,
    );
  try {
    expect((await start()).output).toContain('warning: a workflow token may send only 1 an hour');
  } finally {
    spy.mockRestore();
  }
});

test.each<[string, Options, string]>([
  ['no PR number', { argv: [] }, 'usage'],
  ['a PR number that is not one', { argv: ['--pr', '4x'] }, 'usage'],
  ['PR 0', { argv: ['--pr', '0'] }, 'usage'],
  ['an extra argument', { argv: ['--pr', '42', '--live'] }, 'usage'],
  ['no read token', { env: { MISTRAL_API_KEY: KEY } }, 'GITHUB_TOKEN is missing or malformed'],
  ['no model key', { env: { GITHUB_TOKEN: 'read-token' } }, 'MISTRAL_API_KEY is missing'],
  [
    'a key with a line break',
    { env: { ...ENV, MISTRAL_API_KEY: `${KEY}\nmore` } },
    'MISTRAL_API_KEY is missing or malformed',
  ],
  [
    'a changed checkout',
    {
      git: (...args) =>
        args[0] === 'rev-parse'
          ? REVISION
          : args.includes('--untracked-files=all')
            ? '?? new-file.ts\n'
            : '',
    },
    'the checkout has uncommitted or untracked files',
  ],
  [
    'no git',
    {
      git: () => {
        throw new Error('git failed');
      },
    },
    'git could not read this checkout',
  ],
])('stops before any request with %s', async (_name, options, message) => {
  const { code, sent, output } = await start(options);
  expect(code).toBe(EXIT.notStarted);
  expect(output).toContain(`NOT STARTED: ${message}`);
  expect(output).not.toContain(KEY);
  expect(sent).toEqual([]);
  expect(existsSync(runsDirectory())).toBe(false);
});

test.each<[string, Options, string]>([
  ['a closed PR', { pull: { state: 'closed' } }, 'the pull request is not open'],
  [
    'a network failure',
    {
      intercept: () => {
        throw new Error(`failed with ${KEY}`);
      },
    },
    'GitHub could not be read',
  ],
  [
    'another workflow at that name',
    {
      intercept: (url) =>
        url.endsWith('/workflows/ci.yml')
          ? Response.json({ id: 301, path: '.github/workflows/other.yml' })
          : undefined,
    },
    'the CI workflow was not found',
  ],
  ['no CI run', { runs: [] }, 'no completed Dependabot CI run'],
  [
    'only a running CI run',
    { runs: [{ ...run, status: 'in_progress' }] },
    'no completed Dependabot CI run',
  ],
  [
    'only a run a person started',
    { runs: [{ ...run, actor: { id: 9, login: 'someone', type: 'User' } }] },
    'no completed Dependabot CI run',
  ],
  [
    'a failed GitHub read',
    { intercept: () => new Response(null, { status: 403 }) },
    'a GitHub read failed with HTTP 403',
  ],
])('stops before the model with %s, and records it', async (_name, options, message) => {
  const { code, sent, output } = await start(options);
  expect(code).toBe(EXIT.notStarted);
  expect(output).toContain(`NOT STARTED: ${message}`);
  expect(modelCalls(sent)).toEqual([]);
  expect(report()).toMatchObject({ passed: false, outcome: 'not-started' });
  expect(output + Object.values(saved()).join('')).not.toContain(KEY);
});

test('the npm command starts the runner from source', () => {
  const { scripts } = JSON.parse(readFileSync('package.json', 'utf8'));
  const [command, ...args] = scripts['review:no-write'].split(' ');
  expect(command).toBe('node');
  const result = spawnSync(process.execPath, [...args, '--pr', 'x'], { encoding: 'utf8' });
  expect(result.stdout).toBe('NOT STARTED: usage: npm run review:no-write -- --pr <number>\n');
  expect(result.stderr).toBe('');
  expect(result.status).toBe(EXIT.notStarted);
});
