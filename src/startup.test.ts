import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { beforeEach, describe, expect, test, vi } from 'vite-plus/test';
import { analysisDocument } from '../tests/parity/analysis.js';
import { HEAD, NEXT, eventFile } from '../tests/parity/startup-github.js';
import { APP_TOKEN, ORIGIN, READ_TOKEN, SLUG, liveGithub } from '../tests/support/live-github.js';
import { upstreamScenario } from '../tests/parity/upstream.js';
import * as mistralModule from './analysis/mistral.js';
import { analyzeMistralBatch } from './analysis/mistral.js';
import * as assessmentModule from './assessment.js';
import * as tomlModule from './evidence/uv-toml.js';
import * as pipelineModule from './pipeline.js';
import * as runtimeModule from './runtime.js';
import { EXIT_CODE, RUNTIME_INVALID_LINES } from './format.js';
import { ASSESSMENT_FAILURE_REASONS, MODEL_FAILURE_CATEGORIES } from './review.js';
import { limit } from './limits.js';
import type { StartupDependencies } from './startup.js';
import {
  MAX_EVENT_BYTES,
  SETUP_FAILURE_EXIT_CODE,
  SELF_CHECK_EXIT_CODE,
  readBoundedEvent,
  runStartup,
  selfCheck,
} from './startup.js';

vi.mock('./assessment.js', async (original) => {
  const actual = await original<typeof import('./assessment.js')>();
  return { ...actual, reviewPacket: vi.fn(actual.reviewPacket) };
});

vi.mock('./pipeline.js', async (original) => {
  const actual = await original<typeof import('./pipeline.js')>();
  return { ...actual, runReview: vi.fn(actual.runReview) };
});

vi.mock('./analysis/mistral.js', async (original) => {
  const actual = await original<typeof import('./analysis/mistral.js')>();
  return { ...actual, analyzeMistralBatch: vi.fn(actual.analyzeMistralBatch) };
});

vi.mock('./evidence/uv-toml.js', async (original) => {
  const actual = await original<typeof import('./evidence/uv-toml.js')>();
  return { ...actual, readToml: vi.fn(actual.readToml) };
});

vi.mock('./runtime.js', async (original) => {
  const actual = await original<typeof import('./runtime.js')>();
  return { ...actual, createGithubTransport: vi.fn(actual.createGithubTransport) };
});

const environment = {
  INPUT_GITHUB_TOKEN: 'read-token',
  INPUT_APP_TOKEN: 'app-token',
  INPUT_APP_SLUG: SLUG,
  INPUT_LLM_API_KEY: '',
  INPUT_CI_WORKFLOW: '.github/workflows/ci.yml',
  INPUT_JOB_TIMEOUT_MINUTES: '18',
  GITHUB_REPOSITORY: 'example/consumer',
  GITHUB_REPOSITORY_ID: '101',
  GITHUB_RUN_ID: '501',
  GITHUB_RUN_ATTEMPT: '1',
};

test('self-check exercises every bundled production dependency', async () => {
  expect(await selfCheck()).toEqual({
    semver: true,
    pep440: true,
    spdx: true,
    toml: true,
    yaml: true,
    streamJson: true,
  });
});

test('startup fails closed without a valid action runtime', async () => {
  const stderr: string[] = [];
  const code = await runStartup((line) => stderr.push(line));
  expect(code).toBe(SETUP_FAILURE_EXIT_CODE);
  expect(stderr).toEqual(['dependabot-review: runtime configuration invalid; no review ran.']);
});

test('rejects malformed action configuration without echoing input values', async () => {
  const stderr: string[] = [];
  await expect(
    runStartup((line) => stderr.push(line), {
      ...environment,
      INPUT_GITHUB_TOKEN: 'sentinel-token\n',
    }),
  ).resolves.toBe(SETUP_FAILURE_EXIT_CODE);
  expect(stderr).toEqual(['dependabot-review: runtime configuration invalid; no review ran.']);
  expect(stderr.join('\n')).not.toContain('sentinel-token');
});

test.each([
  ['malformed', '20.5'],
  ['above the hard maximum', String(limit('job.timeoutMaxMinutes') + 1)],
  ['below the floor', String(limit('job.timeoutFloorMinutes') - 1)],
])('names a job-timeout-minutes input that is %s, without echoing it', async (_name, value) => {
  // Code review of #494: the generic message did not point at the new input.
  const stderr: string[] = [];
  await expect(
    runStartup((line) => stderr.push(line), { ...environment, INPUT_JOB_TIMEOUT_MINUTES: value }),
  ).resolves.toBe(SETUP_FAILURE_EXIT_CODE);
  expect(stderr).toEqual(['dependabot-review: job-timeout-minutes input invalid; no review ran.']);
  expect(stderr.join('\n')).not.toContain(value);
});

test.each([
  ['no app-slug', { INPUT_APP_SLUG: undefined }],
  ['a malformed app-slug', { INPUT_APP_SLUG: 'Example Reviewer' }],
  ['no reviewer run ID', { GITHUB_RUN_ID: undefined }],
  ['no reviewer run attempt', { GITHUB_RUN_ATTEMPT: '0' }],
])(
  'names the runtime, not the job timeout, with %s and every other input valid',
  async (_name, change) => {
    // The job-timeout line is printed only when that input alone is invalid; a live input missing
    // with every other one valid is the runtime's fault.
    const stderr: string[] = [];
    await expect(
      runStartup((line) => stderr.push(line), { ...environment, ...change }),
    ).resolves.toBe(SETUP_FAILURE_EXIT_CODE);
    expect(stderr).toEqual([RUNTIME_INVALID_LINES.runtime]);
  },
);

test('a failed self-check stops before any request, with its fixed line and exit code', async () => {
  vi.mocked(tomlModule.readToml).mockReturnValueOnce({ kind: 'rejected' } as never);
  const github = liveGithub();
  const { code, stderr } = await start(github);
  expect(stderr).toEqual(['dependabot-review: startup self-check failed; no review ran.']);
  expect(code).toBe(SELF_CHECK_EXIT_CODE);
  expect(github.sent).toEqual([]);
});

test('uses exit codes that differ from a Node load failure', () => {
  expect([SETUP_FAILURE_EXIT_CODE, SELF_CHECK_EXIT_CODE]).not.toContain(1);
  expect(SETUP_FAILURE_EXIT_CODE).not.toBe(SELF_CHECK_EXIT_CODE);
});

const sentinel = 'sentinel-secret-value';

function environmentFor(overrides: Record<string, string> = {}) {
  return {
    ...environment,
    INPUT_LLM_API_KEY: sentinel,
    GITHUB_EVENT_NAME: 'workflow_run',
    GITHUB_EVENT_PATH: '/event.json',
    ...overrides,
  };
}

const realRunReview = (await vi.importActual<typeof import('./pipeline.js')>('./pipeline.js'))
  .runReview;
const realAnalyze = (
  await vi.importActual<typeof import('./analysis/mistral.js')>('./analysis/mistral.js')
).analyzeMistralBatch;

/** The model's answer for a batch: a valid analysis of every unit, as a provider would send. */
const answering = ((
  batch: Parameters<typeof analyzeMistralBatch>[0],
  options: Parameters<typeof analyzeMistralBatch>[1],
  dependencies: Parameters<typeof analyzeMistralBatch>[2],
) =>
  realAnalyze(batch, options, {
    now: dependencies?.now ?? (() => 0),
    fetch: async () =>
      Response.json({
        choices: [
          {
            index: 0,
            finish_reason: 'stop',
            message: {
              role: 'assistant',
              content: JSON.stringify(analysisDocument(batch as never)),
            },
          },
        ],
      }),
  })) as typeof analyzeMistralBatch;

beforeEach(() => {
  vi.mocked(mistralModule.analyzeMistralBatch).mockImplementation(answering);
});

/** The model call answered from `fetch` in place of the provider, with the run's own clock. */
function modelAnswers(fetch: () => Promise<Response>) {
  vi.mocked(mistralModule.analyzeMistralBatch).mockImplementationOnce(
    (batch, options, dependencies) =>
      realAnalyze(batch, options, { now: dependencies?.now ?? (() => 0), fetch }),
  );
}

function dependenciesFor(
  github: ReturnType<typeof liveGithub>,
  overrides: Partial<StartupDependencies> = {},
): StartupDependencies {
  return {
    fetch: github.fetch,
    readEvent: async () => eventFile,
    now: () => 0,
    evaluationTime: () => Date.parse('2026-12-20T11:00:00Z'),
    onSignal: () => undefined,
    writeStepSummary: async () => undefined,
    delay: async () => undefined,
    ...overrides,
  };
}

async function start(
  github: ReturnType<typeof liveGithub>,
  env: Record<string, string> = {},
  overrides: Partial<StartupDependencies> = {},
) {
  const stderr: string[] = [];
  const code = await runStartup(
    (line) => stderr.push(line),
    environmentFor(env),
    dependenciesFor(github, overrides),
  );
  return { code, stderr };
}

test('publishes a current success: pending, the comment, then success, and exits 0', async () => {
  const github = liveGithub();
  const { code, stderr } = await start(github);
  expect(stderr).toEqual([
    'dependabot-review: published complete; analysis 0 calls, max split depth 0; status success.',
  ]);
  expect(code).toBe(0);
  expect(github.statuses.map(({ state }) => state).reverse()).toEqual(['pending', 'success']);
  expect(github.comments).toHaveLength(1);
  expect(github.sent.every(({ origin }) => origin === ORIGIN)).toBe(true);
  expect(stderr.join('')).not.toContain(sentinel);
  expect(stderr.join('')).not.toContain('app-token');
});

test('accepts the hyphenated input environment names supplied by GitHub Actions', async () => {
  const github = liveGithub();
  const environment = environmentFor();
  const {
    INPUT_GITHUB_TOKEN: _githubToken,
    INPUT_APP_TOKEN: _appToken,
    INPUT_APP_SLUG: _appSlug,
    INPUT_LLM_API_KEY: _llmApiKey,
    INPUT_CI_WORKFLOW: _workflow,
    INPUT_JOB_TIMEOUT_MINUTES: _jobTimeout,
    ...runnerEnvironment
  } = environment;
  const stderr: string[] = [];

  const code = await runStartup(
    (line) => stderr.push(line),
    {
      ...runnerEnvironment,
      'INPUT_GITHUB-TOKEN': 'read-token',
      'INPUT_APP-TOKEN': 'app-token',
      'INPUT_APP-SLUG': SLUG,
      'INPUT_LLM-API-KEY': sentinel,
      'INPUT_CI-WORKFLOW': '.github/workflows/ci.yml',
      'INPUT_JOB-TIMEOUT-MINUTES': '18',
    },
    dependenciesFor(github),
  );

  expect(code).toBe(0);
  expect(stderr).toEqual([
    'dependabot-review: published complete; analysis 0 calls, max split depth 0; status success.',
  ]);
});

test('reads with the read token and writes only with the App token, never the model key', async () => {
  const github = liveGithub();
  await start(github);
  expect(github.sent.length).toBeGreaterThan(0);
  for (const { origin, method, path, token } of github.sent) {
    expect(origin, path).toBe(ORIGIN);
    if (method !== 'GET') expect(token, `${method} ${path}`).toBe(APP_TOKEN);
    else expect([READ_TOKEN, APP_TOKEN], path).toContain(token);
  }
  expect(JSON.stringify(github.sent)).not.toContain(sentinel);
});

test('reports an invalid trusted config as a recorded status-only failure', async () => {
  const { stderr, code } = await start(liveGithub({ github: { config: '{"version":2}' } }));
  expect(stderr).toEqual(['dependabot-review: published invalid-config; status failure.']);
  expect(code).toBe(EXIT_CODE.recordedFailure);
});

test('reports a failed file listing as recorded incomplete evidence', async () => {
  const { stderr, code } = await start(liveGithub({ github: { filesFail: true } }));
  expect(stderr).toEqual([
    'dependabot-review: published incomplete-evidence; analysis 0 calls, max split depth 0; status failure.',
  ]);
  expect(code).toBe(EXIT_CODE.recordedFailure);
});

test('records a moved PR head as stale', async () => {
  const { stderr, code } = await start(liveGithub({ github: { heads: [HEAD, NEXT] } }));
  expect(stderr).toEqual([
    'dependabot-review: run obsolete (head-moved); nothing more was published.',
  ]);
  // A moved head leaves the job green: the newer head's run reviews it.
  expect(code).toBe(0);
});

test('records no model key as model-unavailable without evidence requests', async () => {
  const github = liveGithub();
  const { stderr, code } = await start(github, { INPUT_LLM_API_KEY: '' });
  expect(stderr).toEqual([
    'dependabot-review: published model-unavailable (no-key); status failure.',
  ]);
  expect(code).toBe(EXIT_CODE.recordedFailure);
  expect(github.sent.some(({ path }) => path.includes('/git/'))).toBe(false);
});

test.each([
  [401, 'http-auth'],
  [429, 'http-rate-limit'],
  [503, 'http-server'],
  [400, 'http-other'],
] as const)('names the %s model response as %s', async (status, reason) => {
  modelAnswers(async () => new Response('RAW_PROVIDER_BODY', { status }));
  const { stderr, code } = await start(
    liveGithub({ github: { changes: await upstreamScenario() } }),
  );
  expect(stderr).toEqual([
    `dependabot-review: published model-unavailable (${reason}); analysis 1 call (0 ms), max split depth 0, not accepted: ${reason} 1; status failure.`,
  ]);
  expect(code).toBe(EXIT_CODE.recordedFailure);
  expect(stderr.join('')).not.toContain('RAW_PROVIDER_BODY');
});

test.each([...MODEL_FAILURE_CATEGORIES])(
  'prints the %s category as the fixed stderr reason',
  async (category) => {
    vi.mocked(mistralModule.analyzeMistralBatch).mockImplementation((async (batch: {
      batchId: string;
      unitIds: readonly string[];
    }) => ({
      kind: 'failed',
      category,
      attempted: true,
      batchId: batch.batchId,
      unitIds: batch.unitIds,
      diagnostics: { provider: 'mistral' },
    })) as never);
    // Every call ends the same way; only a rejected reply is asked for again.
    const timing = ['json', 'schema', 'reference', 'policy'].includes(category)
      ? `analysis 2 calls (0, 0 ms), max split depth 0, 1 retry, not accepted: ${category} 2`
      : `analysis 1 call (0 ms), max split depth 0, not accepted: ${category} 1`;
    const { stderr, code } = await start(
      liveGithub({ github: { changes: await upstreamScenario() } }),
    );
    expect(stderr).toEqual([
      `dependabot-review: published model-unavailable (${category}); ${timing}; status failure.`,
    ]);
    expect(code).toBe(EXIT_CODE.recordedFailure);
  },
);

test('a review that a retry recovers succeeds and names the rejected reply', async () => {
  modelAnswers(async () =>
    Response.json({
      choices: [
        { index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'not json' } },
      ],
    }),
  );
  const { stderr, code } = await start(
    liveGithub({ github: { changes: await upstreamScenario() } }),
  );
  expect(stderr).toEqual([
    'dependabot-review: published complete; analysis 2 calls (0, 0 ms), max split depth 0, 1 retry, not accepted: json 1; status success.',
  ]);
  expect(code).toBe(0);
});

test('prints a category outside the closed list as unknown, never as the raw text', async () => {
  vi.mocked(mistralModule.analyzeMistralBatch).mockImplementationOnce((async (batch: {
    batchId: string;
    unitIds: readonly string[];
  }) => ({
    kind: 'failed',
    category: 'RAW_PROVIDER_TEXT',
    attempted: true,
    batchId: batch.batchId,
    unitIds: batch.unitIds,
  })) as never);
  const { stderr } = await start(liveGithub({ github: { changes: await upstreamScenario() } }));
  expect(stderr).toEqual([
    'dependabot-review: published model-unavailable (unknown); analysis 1 call (0 ms), max split depth 0, not accepted: unknown 1; status failure.',
  ]);
});

test('names a throwing model as transport without echoing the exception text', async () => {
  vi.mocked(mistralModule.analyzeMistralBatch).mockImplementationOnce(async () => {
    throw new Error(`${sentinel} sentinel-model-key`);
  });
  const { stderr, code } = await start(
    liveGithub({ github: { changes: await upstreamScenario() } }),
  );
  expect(stderr).toEqual([
    'dependabot-review: published model-unavailable (transport); analysis 1 call (0 ms), max split depth 0, not accepted: transport 1; status failure.',
  ]);
  expect(code).toBe(EXIT_CODE.recordedFailure);
  expect(stderr.join('')).not.toContain(sentinel);
});

test('reports a recorded internal failure with its fixed snapshot stage', async () => {
  const github = liveGithub();
  const base = github.fetch;
  const { stderr, code } = await start(
    github,
    {},
    {
      fetch: async (url, init) =>
        new URL(url).pathname === '/repos/example/consumer'
          ? new Response(sentinel, { status: 500 })
          : base(url, init),
    },
  );
  expect(stderr).toEqual([
    'dependabot-review: published internal-failure at snapshot; status failure.',
  ]);
  expect(code).toBe(EXIT_CODE.recordedFailure);
  expect(stderr.join('')).not.toContain(sentinel);
});

test.each(ASSESSMENT_FAILURE_REASONS)(
  'prints returned assessment reason %s without an exception message',
  async (reason) => {
    vi.mocked(assessmentModule.reviewPacket).mockResolvedValueOnce({
      kind: 'internal-failure',
      diagnostics: { detail: { owner: 'assessment', reason } },
      body: null,
    });
    const { stderr, code } = await start(
      liveGithub({ github: { changes: await upstreamScenario() } }),
    );
    expect(stderr).toEqual([
      `dependabot-review: published internal-failure at assessment (${reason}); status failure.`,
    ]);
    expect(code).toBe(EXIT_CODE.recordedFailure);
    expect(stderr.join('')).not.toContain(sentinel);
  },
);

/** A shared monotonic clock that the model call advances, as a slow call would. */
function slowModelDependencies(github: ReturnType<typeof liveGithub>, clock: { now: number }) {
  vi.mocked(mistralModule.analyzeMistralBatch).mockImplementationOnce((batch, options, deps) => {
    clock.now = 300_000;
    return answering(batch, options, deps);
  });
  return dependenciesFor(github, { now: () => clock.now });
}

test('records the normal outcome when the model step ends after the 240 s evidence window', async () => {
  const control = await start(liveGithub({ github: { changes: await upstreamScenario() } }));
  expect(control.stderr).toEqual([
    'dependabot-review: published complete; analysis 1 call (0 ms), max split depth 0; status success.',
  ]);
  const github = liveGithub({ github: { changes: await upstreamScenario() } });
  const clock = { now: 0 };
  const late: string[] = [];
  const base = slowModelDependencies(github, clock);
  const stderr: string[] = [];
  const code = await runStartup((line) => stderr.push(line), environmentFor(), {
    ...base,
    fetch: async (url, init) => {
      if (clock.now >= 300_000) late.push(new URL(url).pathname);
      return base.fetch(url, init);
    },
  });
  expect(clock.now).toBe(300_000);
  // The final re-verification ran, and made its reads, after the evidence window.
  expect(late.some((path) => path.endsWith('/actions/runs/401'))).toBe(true);
  expect(late.some((path) => path.endsWith('/pulls/42'))).toBe(true);
  // The late run records the control's outcome, not `incomplete-evidence` (W2 Amendment 3, Never).
  expect(stderr).toEqual([
    'dependabot-review: published complete; analysis 1 call (300000 ms), max split depth 0; status success.',
  ]);
  expect(code).toBe(0);
});

test('records a head that moved during a late model step as stale, not as a failure', async () => {
  const github = liveGithub({ github: { changes: await upstreamScenario() } });
  const clock = { now: 0 };
  const dependencies = slowModelDependencies(github, clock);
  const moved = async (url: string, init: RequestInit) => {
    const response = await github.fetch(url, init);
    if (clock.now < 250_000 || !new URL(url).pathname.endsWith('/pulls/42')) return response;
    const body = (await response.json()) as { head: { sha: string } };
    return Response.json({ ...body, head: { ...body.head, sha: NEXT } });
  };
  const stderr: string[] = [];
  const code = await runStartup((line) => stderr.push(line), environmentFor(), {
    ...dependencies,
    fetch: moved,
  });
  expect(stderr).toEqual([
    'dependabot-review: run obsolete (head-moved); nothing more was published.',
  ]);
  expect(code).toBe(0);
});

/** When the PR file list is read: 230,000 ms into the job, inside the evidence deadline. */
const FILES_READ_AT = limit('job.preStartupAllowance') + 230_000;

/**
 * A job that spent the whole pre-startup allowance (limit:job.preStartupAllowance on the runner clock) before
 * `runStartup` took its job start. Evidence time passes first, so the publication reserve, not
 * the analysis cap, sets the model's deadline; the model then runs to just before it.
 */
async function runWithPreStartupTime(modelRunsToDeadline: boolean) {
  const github = liveGithub({ github: { changes: await upstreamScenario() } });
  const clock = { now: limit('job.preStartupAllowance') };
  const base = dependenciesFor(github, { now: () => clock.now });
  let modelEnded = false;
  let publishing = false;
  const finalReadEnds: number[] = [];
  const stderr: string[] = [];
  vi.mocked(mistralModule.analyzeMistralBatch).mockImplementationOnce((batch, options, deps) => {
    if (modelRunsToDeadline) clock.now = (options as { deadlineMs: number }).deadlineMs - 1;
    modelEnded = true;
    return answering(batch, options, deps);
  });
  await runStartup((line) => stderr.push(line), environmentFor(), {
    ...base,
    fetch: async (url, init) => {
      const path = new URL(url).pathname;
      if (path.includes('/pulls/42/files')) clock.now = Math.max(clock.now, FILES_READ_AT);
      const response = await github.fetch(url, init);
      if (modelEnded) {
        // Each read after the call takes the full request timeout, as a slow GitHub would make it.
        clock.now += 15_000;
        // The final freshness check's reads come before publication's first App-token request.
        if (new Headers(init.headers).get('authorization') === APP_TOKEN) publishing = true;
        if (!publishing) finalReadEnds.push(clock.now);
      }
      return response;
    },
  });
  return { stderr, finalReadEnds };
}

test('leaves the publication reserve intact when the whole pre-startup allowance was spent', async () => {
  const control = await runWithPreStartupTime(false);
  // The control's evidence is complete, so a late run that ends any other way is the late call's
  // doing, not the fixture's (#320).
  expect(control.stderr).toEqual([
    'dependabot-review: published complete; analysis 1 call (0 ms), max split depth 0; status success.',
  ]);
  const late = await runWithPreStartupTime(true);
  // The reads of the final freshness check ran.
  expect(late.finalReadEnds.length).toBeGreaterThan(0);
  // The call runs from the files read at FILES_READ_AT to the analysis deadline (job start at the
  // pre-startup allowance + window − freshness allowance) less the publication reserve, ending 1 ms
  // before it. The window is the fixture's explicit job timeout's, not the register default's.
  const fixtureWindowMs =
    (Number(environment.INPUT_JOB_TIMEOUT_MINUTES) -
      limit('workflow.dependabotReview.review.steps.0.timeoutMinutes')) *
      60_000 -
    limit('job.preStartupAllowance');
  const callMs =
    limit('job.preStartupAllowance') +
    fixtureWindowMs -
    limit('job.freshnessAllowance') -
    limit('analysis.publicationReserveMs') -
    FILES_READ_AT -
    1;
  // The late run records the control's outcome. A late or unverified result never ends as
  // `incomplete-evidence` (W2 Amendment 3, Never).
  expect(late.stderr).toEqual([
    `dependabot-review: published complete; analysis 1 call (${callMs} ms), max split depth 0; status success.`,
  ]);
  // The fixture's 900,000 ms runner budget (18 minutes less the app-token step) less the
  // 232,780 ms publication reserve, as a literal.
  expect(Math.max(...late.finalReadEnds)).toBeLessThanOrEqual(667_220);
});

test('hands analysis a deadline inside the job window, not the full job budget', async () => {
  vi.mocked(assessmentModule.reviewPacket).mockClear();
  await runWithPreStartupTime(false);
  // Job start at the pre-startup allowance + job window - freshness allowance.
  expect(assessmentModule.reviewPacket).toHaveBeenCalledWith(
    expect.objectContaining({
      // 3,870 + 896,130 − 34,917, as a literal.
      deadlineMs: 865_083,
    }),
  );
});

test('takes one job start before the first GitHub read and hands it to the pipeline', async () => {
  vi.mocked(pipelineModule.runReview).mockClear();
  const github = liveGithub();
  const clock = { now: 7_000 };
  const base = dependenciesFor(github, { now: () => clock.now });
  await runStartup((line) => void line, environmentFor(), {
    ...base,
    // Workflow resolution is the first GitHub read; time passes while it runs.
    fetch: async (url, init) => {
      clock.now += 100_000;
      return github.fetch(url, init);
    },
  });
  expect(pipelineModule.runReview).toHaveBeenCalledWith(
    expect.objectContaining({ jobStartedAt: 7_000 }),
  );
});

test('tells the pipeline its research fetch carries the read token', async () => {
  vi.mocked(pipelineModule.runReview).mockClear();
  const github = liveGithub();
  await runStartup((line) => void line, environmentFor(), dependenciesFor(github));
  const input = vi.mocked(pipelineModule.runReview).mock.calls[0]?.[0];
  expect(input?.publicFetch.githubToken).toBe(true);
});

test('hands the pipeline the live wall clock for quota resets', async () => {
  vi.mocked(pipelineModule.runReview).mockClear();
  const github = liveGithub();
  const wall = { now: Date.parse('2026-11-21T00:00:00Z') };
  const base = dependenciesFor(github);
  await runStartup((line) => void line, environmentFor(), {
    ...base,
    evaluationTime: () => wall.now,
  });
  const input = vi.mocked(pipelineModule.runReview).mock.calls[0]?.[0] as
    | { wallNow?: () => number }
    | undefined;
  const wallNow = input?.wallNow;
  wall.now += 60_000;
  // The clock is read live, not captured once as the evaluation time is.
  expect(wallNow?.()).toBe(Date.parse('2026-11-21T00:01:00Z'));
});

test('gives the transport and the pipeline the same job start, even if the event read is slow', async () => {
  vi.mocked(pipelineModule.runReview).mockClear();
  vi.mocked(runtimeModule.createGithubTransport).mockClear();
  const github = liveGithub();
  const clock = { now: 7_000 };
  const base = dependenciesFor(github, { now: () => clock.now });
  await runStartup((line) => void line, environmentFor(), {
    ...base,
    readEvent: async (path) => {
      clock.now += 50_000;
      return base.readEvent(path);
    },
  });
  const jobStartedAt = vi.mocked(pipelineModule.runReview).mock.calls[0]?.[0].jobStartedAt;
  expect(jobStartedAt).toBe(7_000);
  expect(vi.mocked(runtimeModule.createGithubTransport)).toHaveBeenCalledWith(
    expect.objectContaining({ startedAt: jobStartedAt }),
  );
});

test.each([
  [404, 'pullRequest missing'],
  [401, 'pullRequest permission'],
] as const)(
  'reports a failed re-verification read (%i) with its fixed field and reason',
  async (status, detail) => {
    // Only the pipeline's first check after the claim fails its PR read: the stale-comment
    // discovery has listed the comments by then. T2's gate then reads it again, and records failure.
    const github = liveGithub();
    let failed = false;
    const { stderr, code } = await start(
      github,
      {},
      {
        fetch: async (url, init) => {
          if (
            !failed &&
            new URL(url).pathname.endsWith('/pulls/42') &&
            github.sent.some(({ path }) => path.endsWith('/issues/42/comments'))
          ) {
            failed = true;
            return new Response(sentinel, { status });
          }
          return github.fetch(url, init);
        },
      },
    );
    expect(stderr).toEqual([
      `dependabot-review: published internal-failure at freshness (${detail}); status failure.`,
    ]);
    expect(code).toBe(EXIT_CODE.recordedFailure);
    expect(stderr.join('')).not.toContain(sentinel);
  },
);

test('skips an ineligible event and a duplicate delivery', async () => {
  const skipped = await start(liveGithub(), { GITHUB_EVENT_NAME: 'push' });
  expect(skipped.stderr).toEqual([
    'dependabot-review: event skipped (ineligible); nothing was published.',
  ]);
  expect(skipped.code).toBe(0);
  // The second delivery reads the first one's completed record on the same head.
  const github = liveGithub();
  await start(github);
  const duplicate = await start(github);
  expect(duplicate.stderr).toEqual([
    'dependabot-review: event skipped (duplicate); nothing was published.',
  ]);
  expect(duplicate.code).toBe(0);
});

test('offers no handoff when identity cannot be verified', async () => {
  const github = liveGithub();
  const base = github.fetch;
  const { stderr, code } = await start(
    github,
    {},
    {
      fetch: async (url, init) =>
        url.includes('/actions/runs/') ? new Response(null, { status: 500 }) : base(url, init),
    },
  );
  expect(stderr).toEqual([
    'dependabot-review: no publishable handoff (verification); nothing was published.',
  ]);
  expect(code).toBe(EXIT_CODE.errorBeforePending);
});

test.each([
  ['no event path', { GITHUB_EVENT_PATH: '' }, 'event unavailable; no review ran.'],
  ['no event name', { GITHUB_EVENT_NAME: '' }, 'event unavailable; no review ran.'],
])('fails closed with %s', async (_label, env, message) => {
  const github = liveGithub();
  const { stderr, code } = await start(github, env);
  expect(stderr).toEqual([`dependabot-review: ${message}`]);
  expect(code).toBe(SETUP_FAILURE_EXIT_CODE);
  expect(github.sent).toEqual([]);
});

test('fails closed on an unreadable or malformed event without echoing it', async () => {
  for (const readEvent of [
    async () => {
      throw new Error(sentinel);
    },
    async () => `{ ${sentinel}`,
  ]) {
    const { stderr } = await start(liveGithub(), {}, { readEvent });
    expect(stderr).toEqual(['dependabot-review: event unavailable; no review ran.']);
    expect(stderr.join('')).not.toContain(sentinel);
  }
});

test('fails closed when the workflow cannot be verified', async () => {
  const github = liveGithub();
  const base = github.fetch;
  const { stderr, code } = await start(
    github,
    {},
    {
      fetch: async (url, init) =>
        url.includes('/actions/workflows/')
          ? Response.json({ id: 999, path: '.github/workflows/other.yml' })
          : base(url, init),
    },
  );
  expect(stderr).toEqual(['dependabot-review: workflow could not be verified; no review ran.']);
  // The job fails, and nothing was written: no claim is made for an unverified workflow.
  expect(code).toBe(SETUP_FAILURE_EXIT_CODE);
  expect(github.sent.filter(({ method }) => method !== 'GET')).toEqual([]);
});

test('reports an unexpected failure as an unclassified fixed stage with no error text', async () => {
  const { stderr, code } = await start(
    liveGithub(),
    {},
    {
      evaluationTime: () => {
        throw new Error(sentinel);
      },
    },
  );
  expect(stderr).toEqual([
    'dependabot-review: no publishable handoff (unclassified); nothing was published.',
  ]);
  expect(code).toBe(EXIT_CODE.errorBeforePending);
  expect(stderr.join('')).not.toContain(sentinel);
});

test('sends the read token only to api.github.com, never to a registry or any other host', async () => {
  const github = liveGithub({ github: { changes: await upstreamScenario() } });
  const { stderr } = await start(github);
  expect(stderr).toHaveLength(1);
  // Public research really ran against registries, and GitHub-hosted advisory sources.
  expect(github.sent.some(({ origin }) => origin === 'https://registry.npmjs.org')).toBe(true);
  expect(github.sent.some(({ path }) => path.startsWith('/advisories'))).toBe(true);
  for (const { origin, path, token } of github.sent) {
    if (origin === ORIGIN) expect([READ_TOKEN, APP_TOKEN], path).toContain(token);
    else if (origin === 'https://api.mistral.ai') expect(token, path).toBe(`Bearer ${sentinel}`);
    else expect(token, `${origin}${path}`).toBeNull();
  }
});

// The clamp is limit:startup.maxReportedDurationMs at the fixture's explicit job timeout, not the
// register default's (G1 choice 10, #282): the largest number with as many digits as that run's job
// budget.
const FIXTURE_JOB_BUDGET_MS =
  (Number(environment.INPUT_JOB_TIMEOUT_MINUTES) -
    limit('workflow.dependabotReview.review.steps.0.timeoutMinutes')) *
  60_000;
const FIXTURE_DURATION_CAP_MS = 10 ** String(FIXTURE_JOB_BUDGET_MS).length - 1;

test.each([
  [
    'two calls',
    {
      callsDispatched: 2,
      callDurationsMs: [12, 34],
      callOutcomes: ['validated', 'validated'],
      retryCalls: 0,
      maxSplitDepth: 1,
    },
    'analysis 2 calls (12, 34 ms), max split depth 1',
  ],
  [
    '32 calls with a clamped duration',
    {
      callsDispatched: 32,
      callDurationsMs: [
        FIXTURE_DURATION_CAP_MS,
        FIXTURE_DURATION_CAP_MS + 1,
        ...Array.from({ length: 30 }, () => 7),
      ],
      callOutcomes: Array.from({ length: 32 }, () => 'validated'),
      retryCalls: 0,
      maxSplitDepth: 3,
    },
    `analysis 32 calls (${FIXTURE_DURATION_CAP_MS}, ${FIXTURE_DURATION_CAP_MS}${', 7'.repeat(30)} ms), max split depth 3`,
  ],
] as const)('prints bounded timing for %s', async (_name, analysisTiming, timing) => {
  vi.mocked(pipelineModule.runReview).mockImplementationOnce(
    async (input) =>
      ({
        ...(await realRunReview(input)),
        diagnostics: { analysisTiming },
      }) as never,
  );
  const { stderr, code } = await start(liveGithub());
  expect(stderr).toEqual([`dependabot-review: published complete; ${timing}; status success.`]);
  expect(code).toBe(0);
});

test.each([
  ['exactly the limit', Buffer.alloc(MAX_EVENT_BYTES, 'a'), true],
  ['one byte over the limit', Buffer.alloc(MAX_EVENT_BYTES + 1, 'a'), false],
  ['invalid UTF-8', Buffer.from([0x7b, 0xff, 0x7d]), false],
])('reads an event file of %s as bounded text only when it is valid', async (_label, bytes, ok) => {
  const directory = await fs.mkdtemp(join(tmpdir(), 'startup-event-'));
  try {
    const path = join(directory, 'event.json');
    await fs.writeFile(path, bytes);
    if (ok) await expect(readBoundedEvent(path)).resolves.toHaveLength(bytes.byteLength);
    else await expect(readBoundedEvent(path)).rejects.toThrow();
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('sizes the event read buffer from the file, not the cap', async () => {
  const directory = await fs.mkdtemp(join(tmpdir(), 'startup-event-'));
  const alloc = vi.spyOn(Buffer, 'alloc');
  try {
    const path = join(directory, 'event.json');
    await fs.writeFile(path, eventFile);
    await expect(readBoundedEvent(path)).resolves.toBe(eventFile);
    // The file's own length and one probe byte, never the 25,000,001 bytes of the cap.
    expect(alloc).toHaveBeenCalledWith(Buffer.byteLength(eventFile) + 1);
    expect(alloc).not.toHaveBeenCalledWith(MAX_EVENT_BYTES + 1);
  } finally {
    alloc.mockRestore();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('fails closed on an event file that grows past its stated size while read', async () => {
  const content = Buffer.from('{"action":"completed"}');
  const open = vi.spyOn(fs, 'open').mockResolvedValue({
    stat: async () => ({ size: 4 }),
    read: async (buffer: Buffer, offset: number, length: number, position: number) => ({
      bytesRead: content.copy(buffer, offset, position, position + length),
      buffer,
    }),
    close: async () => undefined,
  } as never);
  try {
    await expect(readBoundedEvent('/event.json')).rejects.toThrow('event changed while read');
  } finally {
    open.mockRestore();
  }
});

describe('an event at the webhook payload cap', { timeout: 60_000 }, () => {
  test('an event near startup.maxEventBytes is read, parsed and verified end to end', async () => {
    const directory = await fs.mkdtemp(join(tmpdir(), 'startup-event-'));
    try {
      // The fixture's event with dense padding the verifier ignores, to one byte under the cap.
      const head = eventFile.slice(0, -1) + ',"padding":[';
      const room = MAX_EVENT_BYTES - 1 - head.length - ']}'.length;
      const padding = Array.from({ length: Math.floor((room + 1) / 2) }, () => '0').join(',');
      const text = head + padding + ']}';
      const file = text + ' '.repeat(MAX_EVENT_BYTES - 1 - text.length);
      expect(Buffer.byteLength(file)).toBe(MAX_EVENT_BYTES - 1);
      const path = join(directory, 'event.json');
      await fs.writeFile(path, file);
      const github = liveGithub();
      const { code, stderr } = await start(
        github,
        { GITHUB_EVENT_PATH: path },
        { readEvent: readBoundedEvent },
      );
      expect(stderr).toEqual([
        'dependabot-review: published complete; analysis 0 calls, max split depth 0; status success.',
      ]);
      expect(code).toBe(0);
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });
});

test('rejects a missing event file', async () => {
  await expect(
    readBoundedEvent(join(tmpdir(), 'startup-event-missing', 'event.json')),
  ).rejects.toThrow();
});

test('the raw event is unreachable once verification is done, before the first tree read', async () => {
  setFlagsFromString('--expose_gc');
  const gc = runInNewContext('gc') as () => void;
  const github = liveGithub();
  // A plain wrapper, not a spy: a spy would keep every parsed value in its call record.
  const parse = JSON.parse;
  let parsed: WeakRef<object> | undefined;
  JSON.parse = function (text: string, reviver?: Parameters<typeof parse>[1]) {
    const value: unknown = parse(text, reviver);
    if (text === eventFile && value && typeof value === 'object') parsed = new WeakRef(value);
    return value;
  } as typeof JSON.parse;
  let reachable: boolean | undefined;
  try {
    const { code } = await start(
      github,
      {},
      {
        fetch: async (url, init) => {
          if (reachable === undefined && url.includes('/git/trees/')) {
            // A new task, so the WeakRef's creation no longer keeps its target alive.
            await new Promise((resolve) => setTimeout(resolve, 0));
            gc();
            reachable = parsed?.deref() !== undefined;
          }
          return github.fetch(url, init);
        },
      },
    );
    expect(code).toBe(0);
  } finally {
    JSON.parse = parse;
  }
  expect(parsed).toBeDefined();
  expect(reachable).toBe(false);
});

// SPEC-limit-register, Job Timeout Input Amendment J3 (#385): from startup on the run uses the
// register at the job timeout input, so a lowered input moves every deadline.
const LOWERED_JOB_TIMEOUT = limit('job.timeoutMinMinutes');
const loweredWindow =
  (LOWERED_JOB_TIMEOUT - limit('workflow.dependabotReview.review.steps.0.timeoutMinutes')) *
    60_000 -
  limit('job.preStartupAllowance');

test('the review runs with the job window of a lowered job timeout input', async () => {
  vi.mocked(pipelineModule.runReview).mockClear();
  const seen: number[] = [];
  vi.mocked(pipelineModule.runReview).mockImplementationOnce(async () => {
    seen.push(limit('job.window'), limit('job.budget'));
    throw new Error('stop after reading the run register');
  });
  await start(liveGithub(), { INPUT_JOB_TIMEOUT_MINUTES: String(LOWERED_JOB_TIMEOUT) });
  expect(seen).toEqual([loweredWindow, loweredWindow + limit('job.preStartupAllowance')]);
  expect(loweredWindow).toBeLessThan(limit('job.window'));
});

test('startup refuses its workflow read past the window of a lowered job timeout input', async () => {
  // The event read takes longer than the lowered window but less than the default one.
  const late = (loweredWindow + limit('job.window')) / 2;
  const at = async (minutes: string) => {
    const clock = { now: 0 };
    const github = liveGithub();
    const result = await start(
      github,
      { INPUT_JOB_TIMEOUT_MINUTES: minutes },
      {
        now: () => clock.now,
        readEvent: async () => {
          clock.now = late;
          return eventFile;
        },
      },
    );
    return { ...result, writes: github.sent.filter(({ method }) => method !== 'GET') };
  };
  const lowered = await at(String(LOWERED_JOB_TIMEOUT));
  expect(lowered.stderr).toEqual([
    'dependabot-review: workflow could not be verified; no review ran.',
  ]);
  expect(lowered.code).toBe(SETUP_FAILURE_EXIT_CODE);
  expect(lowered.writes).toEqual([]);
  const unchanged = await at(String(limit('workflow.dependabotReview.review.timeoutMinutes')));
  expect(unchanged.stderr).not.toContain(
    'dependabot-review: workflow could not be verified; no review ran.',
  );
});

test('writes the full review to the file GITHUB_STEP_SUMMARY names, then success', async () => {
  vi.mocked(pipelineModule.runReview).mockImplementationOnce(async (input) => ({
    ...(await realRunReview(input)),
    summary: 'Review summary',
  }));
  const directory = await fs.mkdtemp(join(tmpdir(), 'startup-summary-'));
  try {
    const path = join(directory, 'summary.md');
    // An earlier step's summary already in the file stays: the review is appended after it.
    await fs.writeFile(path, 'Earlier step\n');
    const { code, stderr } = await start(
      liveGithub(),
      { GITHUB_STEP_SUMMARY: path },
      { writeStepSummary: undefined },
    );
    expect(stderr).toEqual([
      'dependabot-review: published complete; analysis 0 calls, max split depth 0; status success.',
    ]);
    expect(code).toBe(0);
    await expect(fs.readFile(path, 'utf8')).resolves.toBe('Earlier step\nReview summary');
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('with no GITHUB_STEP_SUMMARY, the summary write fails and the status is failure', async () => {
  vi.mocked(pipelineModule.runReview).mockImplementationOnce(async (input) => ({
    ...(await realRunReview(input)),
    summary: 'Review summary',
  }));
  const github = liveGithub();
  const { code, stderr } = await start(github, {}, { writeStepSummary: undefined });
  expect(stderr).toEqual([
    'dependabot-review: published complete at summary; analysis 0 calls, max split depth 0; status failure.',
  ]);
  expect(code).toBe(EXIT_CODE.recordedFailure);
  expect(github.statuses.map(({ state }) => state).reverse()).toEqual(['pending', 'failure']);
});
