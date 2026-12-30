import { createHash } from 'node:crypto';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { expect, test, vi } from 'vite-plus/test';
import * as assessmentModule from './assessment.js';
import * as collectionModule from './collection.js';
import * as npmModule from './evidence/npm.js';
import * as optionalEvidence from './optional-evidence.js';
import * as packetModule from './packet.js';
import * as researchModule from './research.js';
import { analysisDocument } from '../tests/parity/analysis.js';
import { snapshotReads, treeEntry } from '../tests/parity/snapshot-reads.js';
import { upstreamScenario } from '../tests/parity/upstream.js';
import { uvMetadataScenario } from '../tests/parity/uv-metadata.js';
import { analysisLimits } from './analysis/contract.js';
import { analyzeMistralBatch } from './analysis/mistral.js';
import {
  ReadFailure,
  type EventReads,
  type FreshnessReads,
  type RepositoryIdentity,
  type ReviewIdentity,
} from './event.js';
import { createEventReads, createWatchReads } from './adapters.js';
import { createGithubTransport } from './runtime.js';
import { createRehearsalSink } from './handoff.js';
import {
  OWNERSHIP_WATCH_MS,
  runReview,
  type Outcome,
  type PipelineHandoff,
  type PipelineInput,
} from './pipeline.js';
import {
  buildRegister,
  definitionsOf,
  limit,
  REGISTER,
  withRunLimits,
  type LimitDefinition,
} from './limits.js';
import { runAtJobTimeout } from './budget.js';
import {
  ASSESSMENT_FAILURE_REASONS,
  MODEL_FAILURE_CATEGORIES,
  createTestClaimStore,
  type ClaimStore,
  type AnalysisTiming,
} from './review.js';
import { bindingOf } from '../tests/support/claims.js';

/** The allowance for the pipeline tests that render a group near the comment limit. */
const LARGE = { timeout: limit('tests.largeInventoryRenderTimeoutMs') };

vi.mock('./research.js', async (original) => {
  const actual = await original<typeof import('./research.js')>();
  return { ...actual, runResearch: vi.fn(actual.runResearch) };
});
vi.mock('./assessment.js', async (original) => {
  const actual = await original<typeof import('./assessment.js')>();
  return { ...actual, reviewPacket: vi.fn(actual.reviewPacket) };
});
vi.mock('./packet.js', async (original) => {
  const actual = await original<typeof import('./packet.js')>();
  return { ...actual, assembleReviewPacket: vi.fn(actual.assembleReviewPacket) };
});
vi.mock('./collection.js', async (original) => {
  const actual = await original<typeof import('./collection.js')>();
  return {
    ...actual,
    createEvidenceCollectors: vi.fn(actual.createEvidenceCollectors),
    openEvidenceSession: vi.fn(actual.openEvidenceSession),
  };
});
vi.mock('./evidence/npm.js', async (original) => {
  const actual = await original<typeof import('./evidence/npm.js')>();
  return { ...actual, collectNpmInventory: vi.fn(actual.collectNpmInventory) };
});
vi.mock('./optional-evidence.js', async (original) => {
  const actual = await original<typeof import('./optional-evidence.js')>();
  return { ...actual, fitOptionalEvidence: vi.fn(actual.fitOptionalEvidence) };
});

const HEAD = 'a'.repeat(40);
/** A default-branch revision distinct from every PR SHA, so substitution is visible. */
const DEFAULT_BRANCH = 'f'.repeat(40);
const BASE = 'b'.repeat(40);
const NEXT = 'c'.repeat(40);
const sentinel = 'sentinel-model-key';
const repository = { id: 101, owner: 'example', name: 'consumer' };

function t1() {
  const full = { id: 101, full_name: 'example/consumer' };
  const actor = { id: 201, login: 'dependabot[bot]', type: 'Bot' };
  const run = {
    id: 401,
    workflow_id: 301,
    run_attempt: 1,
    event: 'pull_request',
    status: 'completed',
    conclusion: 'success',
    head_sha: HEAD,
    run_started_at: '2026-12-20T10:00:00Z',
    actor,
    repository: full,
    head_repository: full,
    pull_requests: [
      {
        number: 42,
        base: { repo: { id: 101, name: 'consumer' } },
        head: { sha: HEAD, repo: { id: 101, name: 'consumer' } },
      },
    ],
  };
  const event = {
    eventName: 'workflow_run',
    expected: { repository, workflow: { id: 301, path: '.github/workflows/ci.yml' } },
    payload: { action: 'completed', repository: full, workflow_run: run },
  };
  const pullRequest = (head: string) => ({
    number: 42,
    state: 'open',
    merged: false,
    user: actor,
    base: { ref: 'main', sha: BASE, repo: full },
    head: { sha: head, repo: full },
  });
  return { event, run, pullRequest, actor };
}

const dependabotYaml = [
  'version: 2',
  'updates:',
  '  - package-ecosystem: npm',
  '    directory: "/"',
  '  - package-ecosystem: uv',
  '    directory: "/"',
  '',
].join('\n');
const configBlob = 'b'.repeat(40);
const dependabotBlob = '4'.repeat(40);
const githubTree = 'e'.repeat(40);

const providerConfig = JSON.stringify({
  version: 1,
  analysis: { provider: 'mistral', model: 'synthetic-model' },
});

const sourceTree = 'd'.repeat(40);
const sourceBlob = '3'.repeat(40);

function snapshot(
  config = providerConfig,
  visibility: 'public' | 'private' = 'public',
  source?: string,
) {
  return snapshotReads(
    [
      treeEntry('.github', '040000', githubTree, 'tree'),
      treeEntry('.github/dependabot-review.json', '100644', configBlob),
      treeEntry('.github/dependabot.yml', '100644', dependabotBlob),
      ...(source === undefined
        ? []
        : [
            treeEntry('src', '040000', sourceTree, 'tree'),
            treeEntry('src/app.ts', '100644', sourceBlob),
          ]),
    ],
    {
      [configBlob]: config,
      [dependabotBlob]: dependabotYaml,
      ...(source === undefined ? {} : { [sourceBlob]: source }),
    },
    { visibility, revision: DEFAULT_BRANCH },
  );
}

type Overrides = Partial<PipelineInput> & {
  /** `changes` serves npm, Actions, and uv updates; the default repository has nothing changed. */
  evidence?: 'unchanged' | 'changes' | 'vulnerable' | 'uv-unsupported';
  /** Extra npm packages in a `changes` repository, to build a large group. */
  children?: number;
  pullRequestHeads?: string[];
  runFails?: boolean;
  /** Freshness reads for the run fail from this call (0-based) onward. */
  runFailsFrom?: number;
  /** Only this freshness read (0-based) of the run fails. */
  runFailsAt?: number;
  config?: string;
  visibility?: 'public' | 'private';
  /** Contents of src/app.ts in the default branch. */
  source?: string;
  /** Distinct maximum-length model follow-ups on each `merge_with_followups` unit. */
  followupsPerUnit?: number;
};

/** Model text the renderer may never merge or shorten, so it can force a required body over the limit. */
function withFollowups(document: ReturnType<typeof analysisDocument>, perUnit: number) {
  const assessments = document.assessments.map((entry) =>
    entry.verdict === 'merge_with_followups'
      ? {
          ...entry,
          followups: Array.from({ length: perUnit }, (_, index) => ({
            description:
              `Follow-up ${index} for ${entry.unitId}: ${'Confirm the recorded evidence with a fresh lookup. '.repeat(5)}`.slice(
                0,
                analysisLimits().followupBytes,
              ),
            blocking: false,
            references: [] as unknown[],
          })),
        }
      : entry,
  );
  return { ...document, assessments };
}

const unchanged = { 'pyproject.toml': null, 'uv.lock': null };

/** A claim store whose `failAt`-th ownership read (1-based) throws the sentinel. */
function claimsFailingAt(failAt: number | undefined) {
  const store = createTestClaimStore();
  let reads = 0;
  const claims = {
    ...store,
    read: async (claim: Parameters<typeof store.read>[0]) => {
      if (++reads === failAt) throw new Error(sentinel);
      return store.read(claim);
    },
  };
  return { claims, reads: () => reads };
}

async function setup(overrides: Overrides = {}) {
  const {
    pullRequestHeads: _heads,
    runFails: _fails,
    runFailsFrom: _failsFrom,
    runFailsAt: _failsAt,
    config: _config,
    visibility: _visibility,
    source: _source,
    evidence: _evidence,
    children: _children,
    followupsPerUnit: _followupsPerUnit,
    ...rest
  } = overrides;
  const { event, run, pullRequest } = t1();
  const claims = overrides.claims ?? createTestClaimStore();
  const sink = createRehearsalSink(null);
  if (!sink) throw new Error('sink');
  const kind = overrides.evidence ?? 'unchanged';
  const changes =
    kind === 'changes' || kind === 'vulnerable'
      ? await upstreamScenario({
          vulnerableNpm: kind === 'vulnerable',
          ...(overrides.children === undefined ? {} : { children: overrides.children }),
        } as never)
      : null;
  const evidence = uvMetadataScenario('empty', {
    files: kind === 'unchanged' ? { base: unchanged, head: unchanged } : {},
  });
  const githubCalls: string[] = [];
  const publicCalls: string[] = [];
  const modelCalls: unknown[] = [];
  const heads = overrides.pullRequestHeads ?? [HEAD];
  let pullReads = 0;
  let runReads = 0;
  const eventReads: EventReads = {
    readWorkflow: async () => ({ id: 301, path: '.github/workflows/ci.yml' }),
    readRun: async () => {
      const call = runReads++;
      if (
        overrides.runFails ||
        (overrides.runFailsFrom !== undefined && call >= overrides.runFailsFrom) ||
        call === overrides.runFailsAt
      )
        throw new Error(sentinel);
      return run;
    },
    readPullRequest: async () => pullRequest(heads[Math.min(pullReads++, heads.length - 1)]),
    readComparison: async () => ({
      base_commit: { sha: BASE },
      merge_base_commit: { sha: BASE },
    }),
    readReplay: (identity: ReviewIdentity, startedAtMs: number) =>
      claims.replay(identity, startedAtMs),
  };
  const reads =
    overrides.snapshotReads ?? snapshot(overrides.config, overrides.visibility, overrides.source);
  const model = {
    now: () => 0,
    analyze: ((batch: Parameters<typeof analyzeMistralBatch>[0], options: never) => {
      modelCalls.push(batch);
      return analyzeMistralBatch(batch, options, {
        now: () => 0,
        fetch: async () =>
          Response.json({
            choices: [
              {
                index: 0,
                finish_reason: 'stop',
                message: {
                  role: 'assistant',
                  content: JSON.stringify(
                    overrides.followupsPerUnit
                      ? withFollowups(analysisDocument(batch as never), overrides.followupsPerUnit)
                      : analysisDocument(batch as never),
                  ),
                },
              },
            ],
          }),
      });
    }) as typeof analyzeMistralBatch,
  };
  const input: PipelineInput = {
    event,
    repository,
    llmApiKey: sentinel,
    eventReads,
    snapshotReads: reads,
    claims,
    sink,
    githubFetch: async (url, init) => {
      githubCalls.push(url);
      return (changes ? changes.consumerFetch : evidence.fetch)(url, init);
    },
    publicFetch: async (url, init) => {
      publicCalls.push(url);
      return changes ? changes.fetch(url, init) : new Response(null, { status: 404 });
    },
    model,
    now: () => 0,
    evaluationTime: Date.parse('2026-11-07T00:00:00Z'),
    ...rest,
  };
  return { input, claims, sink, githubCalls, publicCalls, modelCalls, reads };
}

test('runs a current review to a complete, exact-bound handoff recorded without a live write', async () => {
  const { input, sink, githubCalls, modelCalls } = await setup();
  const result = await runReview(input);
  expect(result).toMatchObject({
    kind: 'handed-off',
    outcome: 'complete',
    handoff: { status: 'success', comment: 'eligible', generation: 1 },
    recorded: true,
  });
  if (result.kind !== 'handed-off') return;
  expect(result.body).toEqual(expect.stringContaining(HEAD));
  expect(result.handoff).not.toHaveProperty('stage');
  expect(sink.traces()[0]).not.toHaveProperty('stage');
  expect(sink.traces()).toEqual([
    {
      kind: 'complete',
      identity: [101, 301, 401, 1, 42, HEAD],
      generation: 1,
      status: 'success',
      comment: 'eligible',
      body: 'present',
      gaps: [],
      droppedOptional: { reachability: 0, proof: 0 },
      diagnostics: {
        analysisTiming: {
          callsDispatched: 0,
          callDurationsMs: [],
          callOutcomes: [],
          retryCalls: 0,
          maxSplitDepth: 0,
        },
      },
    },
  ]);
  // The result carries the same record as the trace, for the printed line.
  expect(result.diagnostics).toEqual(sink.traces()[0]?.diagnostics);
  expect(githubCalls.length).toBeGreaterThan(0);
  expect(modelCalls.length).toBeGreaterThanOrEqual(0);
  expect(JSON.stringify(result)).not.toContain(sentinel);
});

test('hands an invalid config off as status-only failure before any collector or model starts', async () => {
  const { input, sink, githubCalls, modelCalls } = await setup({ config: '{"version":2}' });
  const result = await runReview(input);
  expect(result).toMatchObject({
    kind: 'handed-off',
    outcome: 'invalid-config',
    body: null,
    handoff: { status: 'failure', comment: 'none' },
  });
  expect(githubCalls).toEqual([]);
  expect(modelCalls).toEqual([]);
  expect(sink.traces()).toHaveLength(1);
});

test('makes no snapshot, collector, or model request without a model key', async () => {
  const { input, githubCalls, modelCalls, reads } = await setup({ llmApiKey: null });
  const result = await runReview(input);
  expect(result).toMatchObject({
    kind: 'handed-off',
    outcome: 'model-unavailable',
    diagnostics: { detail: { owner: 'model-unavailable', reason: 'no-key' } },
    handoff: { status: 'failure', comment: 'none' },
  });
  expect(githubCalls).toEqual([]);
  expect(modelCalls).toEqual([]);
  expect((reads as unknown as { calls: string[] }).calls).toEqual([]);
});

test('offers no handoff when identity cannot be verified, and claims nothing', async () => {
  const { input, sink, claims } = await setup({ runFails: true });
  const result = await runReview(input);
  expect(result).toEqual({ kind: 'not-eligible', reason: 'verification' });
  expect(sink.traces()).toEqual([]);
  await expect(claims.replay([101, 301, 401, 1, 42, HEAD], 0)).resolves.toMatchObject({
    state: 'unseen',
  });
  expect(JSON.stringify(result)).not.toContain(sentinel);
});

test('skips an ineligible event and a duplicate delivery without a handoff', async () => {
  const first = await setup();
  await runReview(first.input);
  const duplicate = await setup({ claims: first.claims });
  await expect(runReview(duplicate.input)).resolves.toEqual({
    kind: 'skipped',
    reason: 'duplicate',
  });
  expect(duplicate.sink.traces()).toEqual([]);

  const other = await setup();
  const ineligible = {
    ...other.input,
    event: { ...(other.input.event as object), eventName: 'push' },
  };
  await expect(runReview(ineligible)).resolves.toEqual({ kind: 'skipped', reason: 'ineligible' });
});

test('hands a moved PR head off as stale, authorizing neither status nor comment', async () => {
  const { input, sink } = await setup({ pullRequestHeads: [HEAD, HEAD, NEXT] });
  const result = await runReview(input);
  expect(result).toMatchObject({
    kind: 'handed-off',
    outcome: 'stale',
    body: null,
    handoff: { status: 'none', comment: 'none' },
  });
  expect(sink.traces().map((trace) => trace.kind)).toEqual(['stale']);
});

test('offers nothing when a later attempt replaces this owner before the handoff', async () => {
  const claims = createTestClaimStore();
  const replacing = await setup({ claims });
  const baseRun = replacing.input.eventReads.readRun;
  let replaced = false;
  const input: PipelineInput = {
    ...replacing.input,
    eventReads: {
      ...replacing.input.eventReads,
      readRun: async (repo, id) => {
        const value = await baseRun(repo, id);
        if (
          !replaced &&
          (await claims.replay([101, 301, 401, 1, 42, HEAD], 0)).state === 'claimed'
        ) {
          replaced = true;
          await claims.claim(bindingOf([101, 301, 402, 1, 42, NEXT]), undefined);
        }
        return value;
      },
    },
  };
  const result = await runReview(input);
  expect(result).toEqual({ kind: 'not-eligible', reason: 'ownership' });
  expect(replacing.sink.traces()).toEqual([]);
});

test('hands off incomplete evidence as a failure with no body when a collector has no inventory', async () => {
  const { input, sink } = await setup({
    githubFetch: async () => new Response(null, { status: 500 }),
  });
  const result = await runReview(input);
  expect(result).toMatchObject({
    kind: 'handed-off',
    handoff: { status: 'failure' },
    body: null,
  });
  if (result.kind !== 'handed-off') return;
  expect(['incomplete-evidence', 'internal-failure']).toContain(result.outcome);
  expect(result.outcome).not.toBe('complete');
  expect(sink.traces()[0].status).toBe('failure');
});

test('runs npm, Actions, and uv changes through research and model analysis to a rendered body', async () => {
  const { input, modelCalls, publicCalls } = await setup({ evidence: 'changes' });
  const result = await runReview(input);
  expect(result.kind).toBe('handed-off');
  if (result.kind !== 'handed-off') return;
  expect(['complete', 'incomplete-evidence']).toContain(result.outcome);
  expect(result.body).toEqual(expect.stringContaining(HEAD));
  expect(modelCalls.length).toBeGreaterThan(0);
  expect(publicCalls.some((url) => url.includes('/advisories'))).toBe(true);
});

test('the analysis phase holds only the packet research built, not the assembled one', async () => {
  // limit:packet.bytes assumes one packet in the analysis phase. The assembled packet is watched
  // through a WeakRef; when the model is called, a full collection must have freed it.
  setFlagsFromString('--expose-gc');
  const gc = runInNewContext('gc') as () => void;
  const actual = await vi.importActual<typeof import('./packet.js')>('./packet.js');
  const actualReview = await vi.importActual<typeof import('./assessment.js')>('./assessment.js');
  let watched: WeakRef<object> | undefined;
  let freed: boolean | undefined;
  vi.mocked(packetModule.assembleReviewPacket).mockImplementationOnce(async (packetInput) => {
    const assembled = await actual.assembleReviewPacket(packetInput);
    if (assembled.kind === 'ready') watched = new WeakRef(assembled.packet);
    return assembled;
  });
  vi.mocked(assessmentModule.reviewPacket).mockImplementationOnce(async (reviewInput) => {
    // The test's own mocks record calls and results; clear them so only the pipeline holds refs.
    vi.clearAllMocks();
    // A WeakRef keeps its target until the job that created it ends; let it end first.
    await new Promise((resolve) => setTimeout(resolve, 0));
    gc();
    freed = watched !== undefined && watched.deref() === undefined;
    return actualReview.reviewPacket(reviewInput);
  });
  const { input } = await setup({ evidence: 'changes' });
  const result = await runReview(input);
  expect(result.kind).toBe('handed-off');
  expect(watched).toBeDefined();
  expect(freed).toBe(true);
});

test('releases the run cache after research and before analysis', async () => {
  // A response research leaves in the run cache must be gone by the time the model is called.
  const actualResearch = await vi.importActual<typeof import('./research.js')>('./research.js');
  const actualReview = await vi.importActual<typeof import('./assessment.js')>('./assessment.js');
  const cachedUrl = 'https://registry.npmjs.org/cache-release-sentinel';
  let held: boolean | undefined;
  let heldAtAnalysis: boolean | undefined;
  vi.mocked(researchModule.runResearch).mockImplementationOnce(async (researchInput) => {
    const researched = await actualResearch.runResearch(researchInput);
    const cache = researchInput.cache!;
    const key = cache.key('GET', cachedUrl);
    await (await cache.store(key, new Response('{}', { status: 200 }))).text();
    held = cache.lookup(key) !== undefined;
    vi.mocked(assessmentModule.reviewPacket).mockImplementationOnce(async (reviewInput) => {
      heldAtAnalysis = cache.lookup(key) !== undefined;
      return actualReview.reviewPacket(reviewInput);
    });
    return researched;
  });
  const { input } = await setup({ evidence: 'changes' });
  const result = await runReview(input);
  expect(result.kind).toBe('handed-off');
  expect(held).toBe(true);
  // Mutation "keep the cache through analysis": the stored response is still there.
  expect(heldAtAnalysis, 'run cache entry when the model is called').toBe(false);
});

test('a full run makes freshness.checksPerRun freshness checks', async () => {
  const { input, modelCalls } = await setup({ evidence: 'changes' });
  let checks = 0;
  const readRun = input.eventReads.readRun;
  const result = await runReview({
    ...input,
    eventReads: {
      ...input.eventReads,
      // Event verification reads the run once, and each recheck reads it first.
      readRun: async (repo, id) => {
        checks += 1;
        return readRun(repo, id);
      },
    },
  });
  expect(result.kind).toBe('handed-off');
  expect(modelCalls.length).toBeGreaterThan(0);
  // Entry, before research, before the model, and the final check before the handoff.
  expect(checks - 1).toBe(limit('freshness.checksPerRun'));
});

test('a full run has at most evidence.readsInFlight evidence responses in flight', async () => {
  const { input, modelCalls, githubCalls, publicCalls } = await setup({ evidence: 'changes' });
  let live = 0;
  let most = 0;
  const begin = () => {
    live += 1;
    most = Math.max(most, live);
  };
  // A response is in flight from its request until its body is read to the end or cancelled.
  const tracked =
    (fetch: PipelineInput['githubFetch']): PipelineInput['githubFetch'] =>
    async (url, init) => {
      begin();
      const response = await fetch(url, init);
      let open = true;
      const end = () => {
        if (open) live -= 1;
        open = false;
      };
      if (!response.body) {
        end();
        return response;
      }
      const reader = response.body.getReader();
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          const chunk = await reader.read();
          if (chunk.done) {
            end();
            controller.close();
          } else controller.enqueue(chunk.value);
        },
        cancel(reason) {
          end();
          return reader.cancel(reason);
        },
      });
      return new Response(body, { status: response.status, headers: response.headers });
    };
  // Snapshot and event reads return parsed values, so each is in flight while it is awaited.
  const awaited = <T extends object>(reads: T): T =>
    Object.fromEntries(
      Object.entries(reads).map(([name, read]) => [
        name,
        typeof read === 'function'
          ? async (...args: unknown[]) => {
              begin();
              try {
                return await (read as (...a: unknown[]) => Promise<unknown>)(...args);
              } finally {
                live -= 1;
              }
            }
          : read,
      ]),
    ) as T;
  const result = await runReview({
    ...input,
    githubFetch: tracked(input.githubFetch),
    publicFetch: tracked(input.publicFetch),
    snapshotReads: awaited(input.snapshotReads),
    eventReads: awaited(input.eventReads),
  });
  expect(result.kind).toBe('handed-off');
  expect(modelCalls.length).toBeGreaterThan(0);
  expect(githubCalls.length + publicCalls.length).toBeGreaterThan(1);
  expect(live).toBe(0);
  // One of the responses evidence.readsInFlight counts is the supersession watch's (G1 requirement
  // 15), which this run does not start; the evidence reads hold the rest.
  expect(most).toBe(limit('evidence.readsInFlight') - 1);
});

test('hands off a model failure as a status-only failure with no body', async () => {
  const { input, sink } = await setup({ evidence: 'changes', model: failingModel('transport') });
  const result = await runReview(input);
  expect(result).toMatchObject({
    kind: 'handed-off',
    outcome: 'model-unavailable',
    diagnostics: { detail: { owner: 'model-unavailable', reason: 'transport' } },
    body: null,
    handoff: { status: 'failure', comment: 'none' },
  });
  expect(sink.traces()[0]).toMatchObject({
    kind: 'model-unavailable',
    status: 'failure',
    diagnostics: { detail: { owner: 'model-unavailable', reason: 'transport' } },
  });
  // The reason stays off the exported handoff.
  if (result.kind !== 'handed-off') throw new Error('expected handoff');
  expect(result.handoff).not.toHaveProperty('diagnostics');
  expect(JSON.stringify(result)).not.toContain(sentinel);
});

test('a model-unavailable result that fails the final freshness check carries no reason', async () => {
  // Run read #4 is the final re-verification after the model step.
  const { input, sink } = await setup({
    evidence: 'changes',
    model: failingModel('transport'),
    runFailsAt: 4,
  });
  const result = await runReview(input);
  expect(result).toMatchObject({
    kind: 'handed-off',
    outcome: 'internal-failure',
    handoff: { stage: 'freshness' },
  });
  // The whole record, on the result and the trace: the freshness check's own detail, no timing.
  expect(result).toHaveProperty('diagnostics', {
    detail: { owner: 'freshness', field: 'run', reason: 'unknown' },
  });
  expect(sink.traces()[0]?.diagnostics).toEqual({
    detail: { owner: 'freshness', field: 'run', reason: 'unknown' },
  });
});

const renderFailureTiming: AnalysisTiming = {
  callsDispatched: 2,
  callDurationsMs: [49, 12],
  callOutcomes: ['validated', 'reference'],
  retryCalls: 1,
  maxSplitDepth: 0,
};

test('an assessment failure that fails the final freshness check carries no assessment reason', async () => {
  const timing = renderFailureTiming;
  vi.mocked(assessmentModule.reviewPacket).mockResolvedValueOnce({
    kind: 'internal-failure',
    diagnostics: {
      detail: { owner: 'assessment', reason: 'render-rejected' },
      analysisTiming: timing,
    },
    body: null,
  });
  const { input, sink } = await setup({ evidence: 'changes', runFailsAt: 4 });
  const result = await runReview(input);
  expect(result).toMatchObject({
    kind: 'handed-off',
    outcome: 'internal-failure',
    handoff: { stage: 'freshness' },
  });
  // The whole record, on the result and the trace: the freshness check's own detail, no timing.
  expect(result).toHaveProperty('diagnostics', {
    detail: { owner: 'freshness', field: 'run', reason: 'unknown' },
  });
  expect(sink.traces()[0]?.diagnostics).toEqual({
    detail: { owner: 'freshness', field: 'run', reason: 'unknown' },
  });
});

test('drops completed assessment timing when the final freshness check finds a moved head', async () => {
  const timing = renderFailureTiming;
  vi.mocked(assessmentModule.reviewPacket).mockResolvedValueOnce({
    kind: 'internal-failure',
    diagnostics: {
      detail: { owner: 'assessment', reason: 'render-rejected' },
      analysisTiming: timing,
    },
    body: null,
  });
  const { input, sink } = await setup({
    evidence: 'changes',
    pullRequestHeads: [HEAD, HEAD, HEAD, HEAD, NEXT],
  });
  const result = await runReview(input);
  expect(result).toMatchObject({ kind: 'handed-off', outcome: 'stale', body: null });
  expect(result).not.toHaveProperty('diagnostics');
  expect(sink.traces()[0]).toMatchObject({ kind: 'stale' });
  expect(sink.traces()[0]).not.toHaveProperty('diagnostics');
});

test('drops completed assessment timing when snapshot active check loses ownership', async () => {
  const claims = createTestClaimStore();
  const timing = renderFailureTiming;
  vi.mocked(assessmentModule.reviewPacket).mockImplementationOnce(async () => {
    await claims.claim(bindingOf([101, 301, 402, 1, 42, NEXT]), undefined);
    await new Promise((resolve) => setTimeout(resolve, 10));
    return {
      kind: 'internal-failure',
      diagnostics: {
        detail: { owner: 'assessment', reason: 'render-rejected' },
        analysisTiming: timing,
      },
      body: null,
    };
  });
  const { input, sink } = await setup({ evidence: 'changes', claims, ownershipWatchMs: 1 });
  const result = await runReview(input);
  expect(result).toEqual({ kind: 'not-eligible', reason: 'ownership' });
  expect(sink.traces()).toEqual([]);
});

test('drops the reason and timing of an assessment that finished after the run was aborted', async () => {
  const caller = new AbortController();
  vi.mocked(assessmentModule.reviewPacket).mockImplementationOnce(async () => {
    caller.abort();
    return {
      kind: 'internal-failure',
      diagnostics: {
        detail: { owner: 'assessment', reason: 'render-rejected' },
        analysisTiming: renderFailureTiming,
      },
      body: null,
    };
  });
  const { input, sink } = await setup({ evidence: 'changes' });
  const result = await runReview({ ...input, abort: caller.signal });
  // The run still owns its claim, so it hands off the snapshot failure that replaced the assessment.
  expect(result).toMatchObject({
    kind: 'handed-off',
    outcome: 'internal-failure',
    handoff: { stage: 'snapshot' },
  });
  expect(sink.traces()).toHaveLength(1);
  expect(sink.traces()[0]).toMatchObject({ kind: 'internal-failure', stage: 'snapshot' });
  // Searched as text, so a reason or timing kept under any name fails.
  expect(JSON.stringify({ result, traces: sink.traces() })).not.toMatch(
    /render-rejected|callsDispatched|callDurationsMs/,
  );
});

test('keeps render-failure timing in the current assessment result and trace', async () => {
  const timing = renderFailureTiming;
  vi.mocked(assessmentModule.reviewPacket).mockResolvedValueOnce({
    kind: 'internal-failure',
    diagnostics: {
      detail: { owner: 'assessment', reason: 'render-rejected' },
      analysisTiming: timing,
    },
    body: null,
  });
  const { input, sink } = await setup({ evidence: 'changes' });
  const result = await runReview(input);
  expect(result).toMatchObject({
    kind: 'handed-off',
    outcome: 'internal-failure',
    diagnostics: {
      detail: { owner: 'assessment', reason: 'render-rejected' },
      analysisTiming: timing,
    },
  });
  if (result.kind !== 'handed-off') throw new Error('expected handoff');
  // The handoff goes to publication; the timing and its categories stay beside it.
  expect(JSON.stringify(result.handoff)).not.toMatch(
    /diagnostics|analysisTiming|callOutcomes|retryCalls|"reference"/,
  );
  expect(sink.traces()[0]).toMatchObject({
    kind: 'internal-failure',
    stage: 'assessment',
    diagnostics: {
      detail: { owner: 'assessment', reason: 'render-rejected' },
      analysisTiming: timing,
    },
  });
});

test.each([...MODEL_FAILURE_CATEGORIES])(
  'hands off the %s category as the result and trace reason',
  async (category) => {
    const { input, sink } = await setup({ evidence: 'changes', model: failingModel(category) });
    const result = await runReview(input);
    expect(result).toMatchObject({
      outcome: 'model-unavailable',
      diagnostics: { detail: { owner: 'model-unavailable', reason: category } },
    });
    expect(sink.traces()[0]).toMatchObject({
      kind: 'model-unavailable',
      diagnostics: { detail: { owner: 'model-unavailable', reason: category } },
    });
  },
);

test('hands off a category outside the closed list as unknown, never as its text', async () => {
  const raw = `https://example.invalid/${sentinel}`;
  const { input, sink } = await setup({ evidence: 'changes', model: failingModel(raw) });
  const result = await runReview(input);
  expect(result).toMatchObject({
    diagnostics: { detail: { owner: 'model-unavailable', reason: 'unknown' } },
  });
  expect(JSON.stringify({ result, traces: sink.traces() })).not.toContain(sentinel);
});

test('a model that throws with a URL and key in its message is reported as transport only', async () => {
  const thrower = {
    now: () => 0,
    analyze: (async () => {
      throw new Error(`https://example.invalid/${sentinel}?key=${sentinel}`);
    }) as never,
  };
  const { input, sink } = await setup({ evidence: 'changes', model: thrower });
  const result = await runReview(input);
  expect(result).toMatchObject({
    diagnostics: { detail: { owner: 'model-unavailable', reason: 'transport' } },
  });
  expect(JSON.stringify({ result, traces: sink.traces() })).not.toContain(sentinel);
});

test('carries no model-unavailable reason on any other outcome', async () => {
  const done = await setup({ evidence: 'changes' });
  const result = await runReview(done.input);
  expect(result).not.toHaveProperty('diagnostics.detail');
  expect(done.sink.traces()[0]).not.toHaveProperty('diagnostics.detail');
  // A failed stage and a moved head are other outcomes; neither states a model reason.
  const failed = await setup({ evidence: 'changes' });
  vi.mocked(researchModule.runResearch).mockImplementationOnce(throwSentinel);
  const research = await runReview(failed.input);
  expect(research).toMatchObject({ outcome: 'internal-failure' });
  expect(research).not.toHaveProperty('diagnostics');
  expect(failed.sink.traces()[0]).not.toHaveProperty('diagnostics');
});

test('renders accurately incomplete evidence as a failure with a comment-eligible body', async () => {
  const { input } = await setup({ evidence: 'uv-unsupported' });
  const result = await runReview(input);
  expect(result).toMatchObject({
    kind: 'handed-off',
    outcome: 'incomplete-evidence',
    handoff: { status: 'failure', comment: 'eligible' },
  });
  if (result.kind !== 'handed-off') return;
  expect(result.body).toEqual(expect.stringContaining('Required evidence: Incomplete'));
});

test('hands off a configuration fault found by source context as invalid config', async () => {
  const config = JSON.stringify({
    version: 1,
    context: { sendSourceExcerptsToModel: true, sourceRoots: ['src'], excerptFiles: [] },
  });
  const { input } = await setup({ config, visibility: 'private' });
  const result = await runReview(input);
  expect(result).toMatchObject({ kind: 'handed-off', outcome: 'invalid-config', body: null });
});

test('never hands the model key to a GitHub or public source fetch', async () => {
  const { input, githubCalls, publicCalls } = await setup();
  const seen: string[] = [];
  const wrap =
    (fetch: PipelineInput['githubFetch']): PipelineInput['githubFetch'] =>
    async (url, init) => {
      seen.push(JSON.stringify([url, init.headers, init.body]));
      return fetch(url, init);
    };
  await runReview({
    ...input,
    githubFetch: wrap(input.githubFetch),
    publicFetch: wrap(input.publicFetch),
  });
  expect(githubCalls.length + publicCalls.length).toBeGreaterThan(0);
  expect(seen.join('')).not.toContain(sentinel);
});

test('skips a concurrent duplicate claim that replay could not see', async () => {
  const first = await setup();
  await runReview(first.input);
  const racing = await setup({ claims: first.claims });
  const input: PipelineInput = {
    ...racing.input,
    eventReads: {
      ...racing.input.eventReads,
      readReplay: async (identity) => ({ identity, state: 'unseen' }),
    },
  };
  await expect(runReview(input)).resolves.toEqual({ kind: 'skipped', reason: 'duplicate' });
  expect(racing.sink.traces()).toEqual([]);
});

test.each([
  [
    'obsolete before its pending write',
    {
      kind: 'obsolete',
      identity: [101, 301, 401, 1, 42, HEAD],
      cause: 'newer-attempt',
      publication: 'not-attempted',
    },
    { kind: 'claim-obsolete', cause: 'newer-attempt', publication: 'not-attempted' },
  ],
  [
    'lost after its pending write landed',
    {
      kind: 'obsolete',
      identity: [101, 301, 401, 1, 42, HEAD],
      cause: 'lost',
      publication: 'confirmed',
    },
    { kind: 'claim-obsolete', cause: 'lost', publication: 'confirmed' },
  ],
  [
    'a status-write error',
    {
      kind: 'status-error',
      identity: [101, 301, 401, 1, 42, HEAD],
      error: {
        kind: 'error',
        category: 'write',
        field: 'status',
        publication: 'unknown',
        diagnostic: 'timeout',
      },
    },
    {
      kind: 'claim-error',
      error: {
        kind: 'error',
        category: 'write',
        field: 'status',
        publication: 'unknown',
        diagnostic: 'timeout',
      },
    },
  ],
] as const)(
  'stops at a claim T2 reports %s, with nothing handed off',
  async (_name, result, expected) => {
    // G1 Task 9: the pipeline carries the claim's cause and T2 error to the exit mapping.
    const store = createTestClaimStore();
    const claim = vi.fn<ClaimStore['claim']>(
      async () => result as Awaited<ReturnType<ClaimStore['claim']>>,
    );
    const { input, sink } = await setup({ claims: { ...store, claim } });
    const reviewer = { runId: 501, runAttempt: 2 };
    await expect(runReview({ ...input, reviewer })).resolves.toEqual(expected);
    expect(claim).toHaveBeenCalledWith(
      expect.objectContaining({ runId: 401, runAttempt: 1 }),
      reviewer,
    );
    expect(sink.traces()).toEqual([]);
  },
);

test('renders a failed file listing as incomplete evidence in the body, never as complete', async () => {
  const healthy = (await setup()).input.githubFetch;
  const unavailableFiles = async (url: string, init: RequestInit) =>
    url.includes('/pulls/42/files') ? new Response(null, { status: 500 }) : healthy(url, init);
  const { input } = await setup({ githubFetch: unavailableFiles });
  const result = await runReview(input);
  expect(result).toMatchObject({
    kind: 'handed-off',
    outcome: 'incomplete-evidence',
    handoff: { status: 'failure', comment: 'eligible' },
  });
  if (result.kind !== 'handed-off') return;
  expect(result.body).toEqual(expect.stringContaining('Required evidence: Incomplete'));
});

test('hands off a collector with no usable inventory as incomplete evidence with no body', async () => {
  vi.mocked(npmModule.collectNpmInventory).mockResolvedValueOnce({ kind: 'invalid' });
  const { input, sink } = await setup();
  const result = await runReview(input);
  expect(result).toMatchObject({
    kind: 'handed-off',
    outcome: 'incomplete-evidence',
    body: null,
    handoff: { status: 'failure', comment: 'eligible' },
  });
  expect(sink.traces()[0].kind).toBe('incomplete-evidence');
});

test('stops before research and the model when ownership ends during evidence collection', async () => {
  const claims = createTestClaimStore();
  const replacement = await setup({ claims, evidence: 'changes' });
  const { input, publicCalls, modelCalls } = replacement;
  const base = input.githubFetch;
  let replaced = false;
  const result = await runReview({
    ...input,
    githubFetch: async (url, init) => {
      if (!replaced) {
        replaced = true;
        await claims.claim(bindingOf([101, 301, 402, 1, 42, NEXT]), undefined);
      }
      return base(url, init);
    },
  });
  expect(result.kind).not.toBe('handed-off');
  // Registry reads during collection are expected; advisory and upstream research must not start.
  expect(publicCalls.filter((url) => !url.startsWith('https://registry.npmjs.org/'))).toEqual([]);
  expect(modelCalls).toEqual([]);
});

test('stops before the model when ownership ends during research', async () => {
  const claims = createTestClaimStore();
  const { input, modelCalls } = await setup({ claims, evidence: 'changes' });
  const base = input.publicFetch;
  let replaced = false;
  const result = await runReview({
    ...input,
    publicFetch: async (url, init) => {
      if (!replaced) {
        replaced = true;
        await claims.claim(bindingOf([101, 301, 402, 1, 42, NEXT]), undefined);
      }
      return base(url, init);
    },
  });
  expect(result.kind).not.toBe('handed-off');
  expect(modelCalls).toEqual([]);
});

test('reads public registries through the public fetch only', async () => {
  const { input, publicCalls, githubCalls } = await setup({ evidence: 'changes' });
  await runReview(input);
  expect(publicCalls.some((url) => url.startsWith('https://registry.npmjs.org/'))).toBe(true);
  expect(githubCalls.every((url) => url.startsWith('https://api.github.com/'))).toBe(true);
});

test('reads each public registry URL once per run, across collection and research', async () => {
  const { input, publicCalls } = await setup({ evidence: 'changes' });
  await runReview(input);
  const registry = publicCalls.filter((url) => url.startsWith('https://registry.npmjs.org/'));
  expect(registry.length).toBeGreaterThan(0);
  expect(registry.filter((url, i) => registry.indexOf(url) !== i)).toEqual([]);
});

test('starts no snapshot or collector read when the head moves right after claiming', async () => {
  const { input, githubCalls, reads } = await setup({ pullRequestHeads: [HEAD, NEXT] });
  const result = await runReview(input);
  expect(result).toMatchObject({ kind: 'handed-off', outcome: 'stale' });
  expect(githubCalls).toEqual([]);
  expect((reads as unknown as { calls: string[] }).calls).toEqual([]);
});

test('does not call the model when the head moves after research', async () => {
  const { input, modelCalls } = await setup({
    evidence: 'changes',
    pullRequestHeads: [HEAD, HEAD, HEAD, NEXT],
  });
  const result = await runReview(input);
  expect(result).toMatchObject({ kind: 'handed-off', outcome: 'stale', body: null });
  expect(modelCalls).toEqual([]);
});

test('never hands off a finished review when the head moves only at the very end', async () => {
  const { input, sink } = await setup({ pullRequestHeads: [HEAD, HEAD, HEAD, HEAD, NEXT] });
  const result = await runReview(input);
  expect(result).toMatchObject({
    kind: 'handed-off',
    outcome: 'stale',
    body: null,
    handoff: { status: 'none', comment: 'none' },
  });
  expect(sink.traces().map((trace) => trace.kind)).toEqual(['stale']);
});

test.each([
  ['a failing status', async () => new Response(null, { status: 500 })],
  [
    'a thrown error',
    async () => {
      throw new Error(sentinel);
    },
  ],
  [
    'a rate limit',
    async () => new Response(null, { status: 403, headers: { 'x-ratelimit-remaining': '0' } }),
  ],
])('never reports success when every public source fails with %s', async (_label, failing) => {
  const { input, sink } = await setup({ evidence: 'changes', publicFetch: failing });
  const result = await runReview(input);
  expect(result).toMatchObject({
    kind: 'handed-off',
    outcome: 'incomplete-evidence',
    handoff: { status: 'failure', comment: 'eligible' },
  });
  if (result.kind !== 'handed-off') return;
  expect(result.body).toEqual(expect.stringContaining('Required evidence: Incomplete'));
  expect(sink.traces()[0]).toMatchObject({ kind: 'incomplete-evidence', status: 'failure' });
  expect(JSON.stringify(result)).not.toContain(sentinel);
});

/** Given what the fixture itself would answer. */
type Answer = (url: URL, usual: () => Promise<Response>) => Response | Promise<Response>;
const respond =
  (status: number, body: unknown = {}): Answer =>
  () =>
    Response.json(body, { status });
/** Runs the `changes` repository with some GitHub answers for the direct npm update replaced. */
async function reviewWith(answers: Readonly<Record<string, Answer>>) {
  const { input } = await setup({ evidence: 'changes' });
  const served = new Set<string>();
  const result = await runReview({
    ...input,
    publicFetch: async (value, init) => {
      const url = new URL(value);
      const path = decodeURIComponent(url.pathname).replace('/repos/fixture/npm-orbit/', '');
      if (!(path in answers)) return input.publicFetch(value, init);
      served.add(path);
      return answers[path](url, () => Promise.resolve(input.publicFetch(value, init)));
    },
  });
  // Every replaced answer was really asked for.
  expect([...served].sort()).toEqual(Object.keys(answers).sort());
  if (result.kind !== 'handed-off') throw new Error('expected a handoff');
  const line = (start: string) => result.body?.split('\n').find((entry) => entry.startsWith(start));
  return {
    outcome: result.outcome,
    status: result.handoff.status,
    evidence: line('Required evidence: '),
    recommendation: line('**Recommendation:** '),
    next: line('**Next action:** '),
    gap: line('- `orbit` (npm): upstream evidence is '),
  };
}
const REGISTRY = '/orbit/2.0.0';
const REPOSITORY = '/repos/fixture/npm-orbit';
/** The registry's own answer with other fields. */
const registered =
  (fields: object): Answer =>
  async (_url, usual) =>
    Response.json({ ...(await (await usual()).json()), ...fields });
const TAG = 'git/ref/tags/v2.0.0';
const RELEASE = 'releases/tags/v2.0.0';
const MANIFEST = 'contents/package.json';
const COMPARE = `compare/${'1'.repeat(40)}...${'2'.repeat(40)}`;
const manifest = (value: object, sha?: string) => {
  const bytes = Buffer.from(JSON.stringify(value));
  const hash = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
  return respond(200, {
    type: 'file',
    encoding: 'base64',
    size: bytes.length,
    content: bytes.toString('base64'),
    sha: sha ?? hash,
  });
};
const comparison = (files: object[]) =>
  respond(200, {
    base_commit: { sha: '1'.repeat(40) },
    merge_base_commit: { sha: '1'.repeat(40) },
    status: 'ahead',
    ahead_by: 1,
    behind_by: 0,
    total_commits: 1,
    commits: [{ sha: '2'.repeat(40), commit: { message: 'Change' } }],
    files,
  });
const longNotes = respond(200, {
  id: 2,
  tag_name: 'v2.0.0',
  draft: false,
  published_at: '2026-10-01T00:00:00Z',
  html_url: 'https://github.com/fixture/npm-orbit/releases/tag/v2.0.0',
  name: 'Long notes',
  body: 'Changed. '.repeat(5_000),
});

/** A tag that leads to `from` the first `reads` times it is asked for, then to another commit. */
function movingTag(version: string, from: string, reads = 1): Answer {
  let asked = 0;
  return () =>
    Response.json({
      ref: `refs/tags/v${version}`,
      object: { type: 'commit', sha: asked++ < reads ? from : '7'.repeat(40) },
    });
}
const OLD_TAG = 'git/ref/tags/v1.0.0';

test('a review whose upstream lookups all found whole notes succeeds as plain complete', async () => {
  expect(await reviewWith({})).toMatchObject({
    outcome: 'complete',
    status: 'success',
    evidence: 'Required evidence: Complete.',
  });
});

test.each<[string, Record<string, Answer>, string, string]>([
  [
    'clipped',
    { [RELEASE]: longNotes },
    '1 package has notes kept or read only in part.',
    'kept only a shortened excerpt of the notes or comparison for it.',
  ],
  [
    'limited',
    { [RELEASE]: respond(404), [COMPARE]: comparison([{ filename: 'image.png' }]) },
    '1 package has notes kept or read only in part.',
    'could read only part of the comparison with the old version for it.',
  ],
  [
    'unlinked',
    { [MANIFEST]: manifest({ name: 'another-package', version: '2.0.0' }) },
    '1 package has no reviewed notes.',
    "couldn't confirm that the matching tag is the right one for it.",
  ],
  [
    'none',
    { [TAG]: respond(404) },
    '1 package has no reviewed notes.',
    'matched none to the version it checked.',
  ],
  [
    'unsourced',
    { [REPOSITORY]: respond(301) },
    '1 package has no reviewed notes.',
    'found no GitHub repository it can read for it.',
  ],
  ...[
    undefined,
    'https://gitlab.com/fixture/npm-orbit',
    'https://github.com/fixture/npm-orbit/tree/main',
  ].map((repository): [string, Record<string, Answer>, string, string] => [
    `unsourced (${repository ?? 'no link'})`,
    { [REGISTRY]: registered({ repository }) },
    '1 package has no reviewed notes.',
    'found no GitHub repository it can read for it.',
  ]),
])('an answered lookup that ends as %s can succeed', async (_case, answers, counted, said) => {
  const review = await reviewWith(answers);
  expect(review).toMatchObject({
    outcome: 'complete',
    status: 'success',
    evidence: `Required evidence: Lookups finished, but ${counted}`,
    // The gap still limits the verdict.
    recommendation: '**Recommendation:** Merge with follow-ups.',
  });
  expect(review.next).toBe(
    `**Next action:** You can merge. Then read the release notes for \`orbit\` (npm): this review ${said} See Non-blocking follow-ups.`,
  );
  expect(review.gap).toMatch(/ Read the project's own notes\.$/u);
});

test.each<[string, Record<string, Answer>]>([
  ['is missing', { [REPOSITORY]: respond(404) }],
  ['is private', { [REPOSITORY]: respond(200, { full_name: 'fixture/npm-orbit', private: true }) }],
  ['is rate limited', { [REPOSITORY]: respond(429) }],
  ['is malformed', { [REPOSITORY]: () => new Response('{') }],
  [
    'is one of two that are named',
    { [REGISTRY]: registered({ project_urls: { Source: 'https://github.com/fixture/other' } }) },
  ],
])('a review fails when the repository %s', async (_case, answers) => {
  expect(await reviewWith(answers)).toMatchObject({
    outcome: 'incomplete-evidence',
    status: 'failure',
  });
});

// A stated limit: this recheck may use the run's own answer (answered release lookups, rule 2).
test('a tag that moves while its notes are being read is not noticed', async () => {
  expect(await reviewWith({ [TAG]: movingTag('2.0.0', '2'.repeat(40)) })).toMatchObject({
    outcome: 'complete',
    status: 'success',
    evidence: 'Required evidence: Complete.',
  });
});

// The same limit: the comparison shows the move, but the notes decide first (rule 3).
test('shortened notes still decide when the comparison shows that their tag moved', async () => {
  const review = await reviewWith({
    [TAG]: movingTag('2.0.0', '2'.repeat(40)),
    [RELEASE]: longNotes,
    [COMPARE]: comparison([{ filename: 'image.png' }]),
  });
  expect(review).toMatchObject({ outcome: 'complete', status: 'success' });
  expect(review.gap).toContain("details don't match");
  expect(review.gap).toContain('only a shortened excerpt was kept.');
});

test.each<[string, Record<string, Answer>]>([
  // The run keeps each answer, so only a recheck that asks GitHub again can see these.
  [
    'a tag without notes that moved',
    {
      [TAG]: movingTag('2.0.0', '2'.repeat(40)),
      [RELEASE]: respond(404),
      [COMPARE]: comparison([{ filename: 'image.png' }]),
    },
  ],
  [
    'a tag without notes that moved, with no old tag to compare',
    {
      [TAG]: movingTag('2.0.0', '2'.repeat(40)),
      [OLD_TAG]: respond(404),
      [RELEASE]: respond(404),
    },
  ],
  [
    'an old tag that moved during the comparison',
    {
      [OLD_TAG]: movingTag('1.0.0', '1'.repeat(40)),
      [RELEASE]: respond(404),
      [COMPARE]: comparison([{ filename: 'image.png' }]),
    },
  ],
  [
    // It still holds when it is asked for again after the missing release.
    'a new tag that moved during the comparison',
    {
      [TAG]: movingTag('2.0.0', '2'.repeat(40), 2),
      [RELEASE]: respond(404),
      [COMPARE]: comparison([{ filename: 'image.png' }]),
    },
  ],
  ['a tag read that failed', { [TAG]: respond(500) }],
  ['a rate-limited tag read', { [TAG]: respond(429) }],
  ['a refused tag read', { [TAG]: respond(403) }],
  ['a manifest read that failed', { [MANIFEST]: respond(500) }],
  [
    'a manifest that does not match its hash',
    { [MANIFEST]: manifest({ name: 'another-package', version: '2.0.0' }, '9'.repeat(40)) },
  ],
  ['a release read that failed', { [RELEASE]: respond(500) }],
  ['a release that contradicts its tag', { [RELEASE]: respond(200, { id: 2, tag_name: 'v9' }) }],
  ['a missing comparison', { [RELEASE]: respond(404), [COMPARE]: respond(404) }],
])('%s still fails the review', async (_case, answers) => {
  const review = await reviewWith(answers);
  expect(review).toMatchObject({
    outcome: 'incomplete-evidence',
    status: 'failure',
    evidence: 'Required evidence: Incomplete.',
  });
});

test('an upstream stop succeeds only when it says every change was already decided', async () => {
  const stopped = async (stage: object) => {
    const actual = await vi.importActual<typeof researchModule>('./research.js');
    vi.mocked(researchModule.runResearch).mockImplementationOnce(async (...args) => {
      const result = await actual.runResearch(...args);
      return { ...result, unavailable: [stage] } as never;
    });
    return reviewWith({});
  };
  const decided = { reason: 'timeout', everyChangeDecided: true };
  expect(await stopped({ stage: 'upstream', ...decided })).toMatchObject({ outcome: 'complete' });
  const failed = { outcome: 'incomplete-evidence', evidence: 'Required evidence: Incomplete.' };
  expect(await stopped({ stage: 'upstream', reason: 'timeout' })).toMatchObject(failed);
  for (const stage of ['advisories', 'signals', 'revalidation'])
    expect(await stopped({ stage, ...decided }), stage).toMatchObject(failed);
});

test('gives every change, including a GitHub Action, one source-context entry when excerpts are opted in', async () => {
  const config = JSON.stringify({
    version: 1,
    analysis: { provider: 'mistral', model: 'synthetic-model' },
    context: { sendSourceExcerptsToModel: true, excerptFiles: ['src/app.ts'] },
  });
  const { input, modelCalls } = await setup({
    evidence: 'changes',
    config,
    source: "import orbit from 'orbit';\n",
  });
  const result = await runReview(input);
  expect(result.kind).toBe('handed-off');
  if (result.kind !== 'handed-off') return;
  expect(result.outcome).not.toBe('internal-failure');
  expect(result.body).not.toBeNull();
  expect(JSON.stringify(modelCalls)).toContain("import orbit from 'orbit'");
});

test.each([
  ['right after claiming', 1],
  ['before research', 2],
  ['before the model', 3],
  ['at the final check', 4],
])(
  'hands off a failed freshness read %s as a failure, not as stale or success',
  async (_label, from) => {
    const { input, sink, modelCalls } = await setup({ evidence: 'changes', runFailsFrom: from });
    const result = await runReview(input);
    expect(result).toMatchObject({
      kind: 'handed-off',
      outcome: 'internal-failure',
      body: null,
      handoff: { status: 'failure', comment: 'none', stage: 'freshness' },
      diagnostics: { detail: { owner: 'freshness', field: 'run', reason: 'unknown' } },
    });
    expect(sink.traces()[0]).toMatchObject({
      kind: 'internal-failure',
      status: 'failure',
      stage: 'freshness',
    });
    if (from < 4) expect(modelCalls).toEqual([]);
  },
);

test.each(ASSESSMENT_FAILURE_REASONS)(
  'carries returned assessment reason %s to the pipeline result and trace',
  async (reason) => {
    vi.mocked(assessmentModule.reviewPacket).mockResolvedValueOnce({
      kind: 'internal-failure',
      diagnostics: { detail: { owner: 'assessment', reason } },
      body: null,
    });
    const { input, sink } = await setup({ evidence: 'changes' });
    const result = await runReview(input);
    expect(result).toMatchObject({
      kind: 'handed-off',
      outcome: 'internal-failure',
      diagnostics: { detail: { owner: 'assessment', reason } },
    });
    expect(sink.traces()[0]).toMatchObject({
      kind: 'internal-failure',
      stage: 'assessment',
      diagnostics: { detail: { owner: 'assessment', reason } },
    });
  },
);

const actualPacket = await vi.importActual<typeof import('./packet.js')>('./packet.js');

/** The detail rides on the result and the trace only; the exported handoff never carries it. */
function expectDetailOffHandoff(result: Awaited<ReturnType<typeof runReview>>) {
  if (result.kind !== 'handed-off') throw new Error('expected a handed-off result');
  for (const key of ['diagnostics', 'detail', 'field', 'reason', 'freshness'])
    expect(result.handoff).not.toHaveProperty(key);
}

/** The next ownership read fails once after `gate.armed` is set, as a transient store fault would. */
function claimsBrokenWhenArmed() {
  const store = createTestClaimStore();
  const gate = { armed: false };
  const claims = {
    ...store,
    read: async (claim: Parameters<typeof store.read>[0]) => {
      if (gate.armed) {
        gate.armed = false;
        throw new Error(sentinel);
      }
      return store.read(claim);
    },
  };
  return { claims, gate };
}

test.each([
  ['at the entry check', (_gate: { armed: boolean }) => _gate],
  [
    'before research',
    (gate: { armed: boolean }) =>
      vi.mocked(packetModule.assembleReviewPacket).mockImplementationOnce(async (packetInput) => {
        const assembled = await actualPacket.assembleReviewPacket(packetInput);
        gate.armed = true;
        return assembled;
      }),
  ],
  [
    'before the model',
    (gate: { armed: boolean }) =>
      vi.mocked(researchModule.runResearch).mockImplementationOnce(async (researchInput) => {
        const researched = await vi
          .importActual<typeof import('./research.js')>('./research.js')
          .then((actual) => actual.runResearch(researchInput));
        gate.armed = true;
        return researched;
      }),
  ],
  [
    'at the final check',
    (gate: { armed: boolean }) =>
      vi.mocked(assessmentModule.reviewPacket).mockImplementationOnce(async (reviewInput) => {
        const reviewed = await vi
          .importActual<typeof import('./assessment.js')>('./assessment.js')
          .then((actual) => actual.reviewPacket(reviewInput));
        gate.armed = true;
        return reviewed;
      }),
  ],
] as const)('reports a throwing ownership read %s as freshness ownership', async (label, arm) => {
  const { claims, gate } = claimsBrokenWhenArmed();
  // The watcher reads ownership on a timer; keep it out of the way of the one-shot fault.
  const { input, sink, modelCalls } = await setup({
    evidence: 'changes',
    claims,
    ownershipWatchMs: 3_600_000,
  });
  if (label === 'at the entry check') gate.armed = true;
  else arm(gate);
  const result = await runReview(input);
  expectDetailOffHandoff(result);
  // Work stopped at the failed check: the model only runs after the last re-verification.
  if (label !== 'at the final check') expect(modelCalls).toEqual([]);
  expect(result).toMatchObject({
    kind: 'handed-off',
    outcome: 'internal-failure',
    handoff: { stage: 'freshness' },
    diagnostics: { detail: { owner: 'freshness', field: 'ownership', reason: 'unknown' } },
  });
  expect(sink.traces()[0]).toMatchObject({
    kind: 'internal-failure',
    stage: 'freshness',
    diagnostics: { detail: { owner: 'freshness', field: 'ownership', reason: 'unknown' } },
  });
  expect(JSON.stringify({ result, traces: sink.traces() })).not.toContain(sentinel);
});

/** Event reads over a transport whose run read fails with a fixed reason from the given call on. */
async function eventReadsFailingRun(from: number, reason: 'budget' | 'rate_limit', once = false) {
  const { input } = await setup({ evidence: 'changes' });
  const base = input.eventReads;
  const available = <T>(value: T) => ({ kind: 'available' as const, value });
  let runs = 0;
  const transport = {
    readWorkflowById: async (repo: RepositoryIdentity, id: number) =>
      available(await base.readWorkflow(repo, id)),
    readRun: async (repo: RepositoryIdentity, id: number) =>
      (once ? runs++ === from : runs++ >= from)
        ? { kind: 'unavailable' as const, reason }
        : available(await base.readRun(repo, id)),
    readPullRequest: async (repo: RepositoryIdentity, n: number) =>
      available(await base.readPullRequest(repo, n)),
    readComparison: async (repo: RepositoryIdentity, a: string, b: string) =>
      available(await base.readComparison(repo, a, b)),
  };
  return {
    input,
    eventReads: createEventReads(transport as never, input.claims),
  };
}

test.each([
  ['budget', 1],
  ['rate_limit', 3],
] as const)(
  'reports the adapter reason %s of a failed run read as the fixed freshness detail',
  async (reason, from) => {
    const { input, eventReads } = await eventReadsFailingRun(from, reason);
    const result = await runReview({ ...input, eventReads });
    expectDetailOffHandoff(result);
    expect(result).toMatchObject({
      kind: 'handed-off',
      outcome: 'internal-failure',
      handoff: { stage: 'freshness' },
      diagnostics: { detail: { owner: 'freshness', field: 'run', reason } },
    });
  },
);

test('reports the reason of a failing final re-verification when no earlier check failed', async () => {
  // Only the final re-verification (run read #4) fails.
  const { input, eventReads } = await eventReadsFailingRun(4, 'rate_limit', true);
  const result = await runReview({ ...input, eventReads });
  expect(result).toMatchObject({
    outcome: 'internal-failure',
    handoff: { stage: 'freshness' },
    diagnostics: { detail: { owner: 'freshness', field: 'run', reason: 'rate_limit' } },
  });
});

test('reports the first failing freshness check, not a later one that also fails', async () => {
  // Run read #2 (before research) fails with `budget`; the final read #3 also fails, differently.
  const { input, eventReads } = await eventReadsFailingRun(2, 'budget', true);
  let runs = 0;
  const reads = {
    ...eventReads,
    readRun: async (repo: RepositoryIdentity, id: number) => {
      if (runs++ === 3) throw new Error(sentinel);
      return eventReads.readRun(repo, id);
    },
  };
  const result = await runReview({ ...input, eventReads: reads });
  expect(result).toMatchObject({
    outcome: 'internal-failure',
    handoff: { stage: 'freshness' },
    diagnostics: { detail: { owner: 'freshness', field: 'run', reason: 'budget' } },
  });
  expect(JSON.stringify(result)).not.toContain(sentinel);
});

test('reports a head that moved by the final check as stale, even after an earlier failed check', async () => {
  // Before research the run read fails to verify; by the final check the PR head has moved.
  const { input } = await setup({
    evidence: 'changes',
    runFailsAt: 2,
    pullRequestHeads: [HEAD, HEAD, NEXT],
  });
  const result = await runReview(input);
  expect(result).toMatchObject({ kind: 'handed-off', outcome: 'stale', body: null });
  expect(result).not.toHaveProperty('diagnostics');
});

test('reports the first failing check even when it had no reason and a later one has one', async () => {
  // Run read #2 (before research) throws with no reason; the final read fails with `rate_limit`.
  const { input, eventReads } = await eventReadsFailingRun(2, 'rate_limit', true);
  let runs = 0;
  const reads = {
    ...eventReads,
    readRun: async (repo: RepositoryIdentity, id: number) => {
      if (runs++ === 2) throw new Error(sentinel);
      return eventReads.readRun(repo, id);
    },
  };
  const result = await runReview({ ...input, eventReads: reads });
  expect(result).toMatchObject({
    outcome: 'internal-failure',
    handoff: { stage: 'freshness' },
    diagnostics: { detail: { owner: 'freshness', field: 'run', reason: 'unknown' } },
  });
  expect(JSON.stringify(result)).not.toContain(sentinel);
});

test('reports a failing final check as freshness after an earlier non-freshness failure', async () => {
  vi.mocked(researchModule.runResearch).mockImplementationOnce(throwSentinel);
  // Research fails; the final run read (#3) then fails to verify.
  const { input } = await setup({ evidence: 'changes', runFailsAt: 3 });
  const result = await runReview(input);
  expect(result).toMatchObject({
    outcome: 'internal-failure',
    handoff: { stage: 'freshness' },
    diagnostics: { detail: { owner: 'freshness', field: 'run', reason: 'unknown' } },
  });
  expect(JSON.stringify(result)).not.toContain(sentinel);
});

test('reports a run that no longer matches its binding as a mismatch, not a read failure', async () => {
  const { input } = await setup({ evidence: 'changes' });
  let runs = 0;
  const eventReads = {
    ...input.eventReads,
    readRun: async (repo: RepositoryIdentity, id: number) => {
      const run = (await input.eventReads.readRun(repo, id)) as { workflow_id: number };
      return runs++ === 0 ? run : { ...run, workflow_id: run.workflow_id + 1 };
    },
  };
  const result = await runReview({ ...input, eventReads });
  expect(result).toMatchObject({
    outcome: 'internal-failure',
    handoff: { stage: 'freshness' },
    diagnostics: { detail: { owner: 'freshness', field: 'run', reason: 'mismatch' } },
  });
});

test('reports a freshness failure whose handoff cannot be recorded as the fixed handoff failure', async () => {
  const real = createRehearsalSink(null);
  if (!real) throw new Error('sink');
  const sink = {
    record: () => {
      throw new Error(sentinel);
    },
    traces: real.traces,
  };
  const { input } = await setup({ evidence: 'changes', runFailsFrom: 1, sink });
  const result = await runReview(input);
  expect(result).toEqual({ kind: 'failed', outcome: 'internal-failure', stage: 'handoff' });
});

test('hands off a head that moved only at the final read as stale, even after an earlier failure', async () => {
  vi.mocked(researchModule.runResearch).mockImplementationOnce(throwSentinel);
  // Reads of the PR: event, entry, before research (which then fails), final.
  const { input } = await setup({
    evidence: 'changes',
    pullRequestHeads: [HEAD, HEAD, HEAD, NEXT],
  });
  const result = await runReview(input);
  expect(result).toMatchObject({ kind: 'handed-off', outcome: 'stale', body: null });
  expect(result).not.toHaveProperty('diagnostics');
});

test('carries no freshness detail on any other outcome or stage', async () => {
  const { input } = await setup({ evidence: 'changes' });
  const result = await runReview(input);
  expect(result).not.toHaveProperty('diagnostics.detail');
  const failed = await setup({ evidence: 'changes' });
  vi.mocked(researchModule.runResearch).mockImplementationOnce(throwSentinel);
  const research = await runReview(failed.input);
  expect(research).toMatchObject({ handoff: { stage: 'research' } });
  expect(research).not.toHaveProperty('diagnostics');
});

test.each([
  ['an unreadable run before evidence starts', { runFailsAt: 1 }, 'run'],
  ['an ownership read that throws', { failClaimRead: 1 }, 'ownership'],
] as const)('labels %s as a freshness failure', async (_label, fault, field) => {
  const failing = 'failClaimRead' in fault ? claimsFailingAt(fault.failClaimRead) : null;
  const { input, sink } = await setup({
    evidence: 'changes',
    ...(failing ? { claims: failing.claims } : fault),
  });
  const result = await runReview(input);
  expect(result).toMatchObject({
    kind: 'handed-off',
    outcome: 'internal-failure',
    handoff: { stage: 'freshness' },
    diagnostics: { detail: { owner: 'freshness', field, reason: 'unknown' } },
  });
  expect(sink.traces()[0]).toMatchObject({ kind: 'internal-failure', stage: 'freshness' });
  expect(JSON.stringify({ result, traces: sink.traces() })).not.toContain(sentinel);
});

test('the research quota reserve covers every GitHub read after research', async () => {
  const MOVED = 'c'.repeat(40);
  const { input, githubCalls } = await setup({ evidence: 'changes' });
  const gate = { researched: false, githubCalls: 0 };
  vi.mocked(researchModule.runResearch).mockImplementationOnce(async (researchInput) => {
    const researched = await vi
      .importActual<typeof import('./research.js')>('./research.js')
      .then((actual) => actual.runResearch(researchInput));
    gate.researched = true;
    gate.githubCalls = githubCalls.length;
    return researched;
  });
  const reads = input.eventReads;
  const after: string[] = [];
  const counted =
    <A extends unknown[], R>(name: string, read: (...args: A) => Promise<R>) =>
    async (...args: A) => {
      if (gate.researched) after.push(name);
      return read(...args);
    };
  // After research the base moves, so each recheck also reads the comparison: its largest cost.
  const result = await runReview({
    ...input,
    eventReads: {
      ...reads,
      readRun: counted('run', reads.readRun),
      readPullRequest: counted('pullRequest', async (repo: RepositoryIdentity, n: number) => {
        const pr = (await reads.readPullRequest(repo, n)) as { base: Record<string, unknown> };
        return gate.researched ? { ...pr, base: { ...pr.base, sha: MOVED } } : pr;
      }),
      readComparison: counted(
        'comparison',
        async (repo: RepositoryIdentity, from: string, to: string) =>
          gate.researched
            ? { base_commit: { sha: MOVED }, merge_base_commit: { sha: BASE } }
            : reads.readComparison(repo, from, to),
      ),
    },
  });
  expect(result).toMatchObject({ kind: 'handed-off' });
  expect(result).not.toMatchObject({ outcome: 'internal-failure' });
  // Two rechecks follow research, before the model and at the end; nothing else reads GitHub.
  expect(after).toEqual(['run', 'pullRequest', 'comparison', 'run', 'pullRequest', 'comparison']);
  expect(githubCalls.length).toBe(gate.githubCalls);
  // Since G1 (#282) the reserve also keeps publication's 6 post-analysis check points and the
  // supersession watch's reads, so the pipeline's own reads after research are an upper bound.
  expect(
    after.length + 6 * limit('freshness.readsPerCheck') + limit('freshness.watch.maxRequests'),
  ).toBe(limit('research.githubQuota.reserve'));
});

test('hands research the injected wall clock', async () => {
  vi.mocked(researchModule.runResearch).mockClear();
  const wallNow = () => Date.parse('2026-11-21T00:00:00Z');
  const { input } = await setup({ evidence: 'changes', wallNow });
  await runReview(input);
  expect(researchModule.runResearch).toHaveBeenCalledWith(expect.objectContaining({ wallNow }));
});

test.each([
  [true, true],
  [false, undefined],
])(
  'tells research the public fetch carries a token only when the fetch says so (%s)',
  async (flagged, githubToken) => {
    vi.mocked(researchModule.runResearch).mockClear();
    const { input } = await setup({ evidence: 'changes' });
    const base = input.publicFetch;
    const publicFetch: typeof base = (url, init) => base(url, init);
    await runReview({
      ...input,
      publicFetch: flagged
        ? Object.assign(publicFetch, { githubToken: true as const })
        : publicFetch,
    });
    const [call] = vi.mocked(researchModule.runResearch).mock.calls;
    expect(call[0].githubToken).toBe(githubToken);
  },
);

test('builds the collectors and context from the default-branch revision, never a PR SHA', async () => {
  vi.mocked(npmModule.collectNpmInventory).mockClear();
  vi.mocked(researchModule.runResearch).mockClear();
  const { input } = await setup();
  await runReview(input);
  const [call] = vi.mocked(npmModule.collectNpmInventory).mock.calls;
  expect((call[0] as { configRevision: { sha: string } }).configRevision.sha).toBe(DEFAULT_BRANCH);
  expect(DEFAULT_BRANCH).not.toBe(HEAD);
  expect(DEFAULT_BRANCH).not.toBe(BASE);
  // The validated packet, which research receives, carries the same revision.
  expect(researchModule.runResearch).toHaveBeenCalledWith(
    expect.objectContaining({
      packet: expect.objectContaining({ contextRevision: { repository, sha: DEFAULT_BRANCH } }),
      trusted: expect.objectContaining({ contextRevision: { repository, sha: DEFAULT_BRANCH } }),
    }),
  );
});

test('measures every deadline from the shared job start, not from its own clock', async () => {
  vi.mocked(researchModule.runResearch).mockClear();
  vi.mocked(assessmentModule.reviewPacket).mockClear();
  vi.mocked(collectionModule.createEvidenceCollectors).mockClear();
  vi.mocked(collectionModule.openEvidenceSession).mockClear();
  const { input } = await setup({ evidence: 'changes', jobStartedAt: -100_000 });
  await runReview(input);
  expect(collectionModule.createEvidenceCollectors).toHaveBeenCalledWith(
    expect.objectContaining({ deadline: 140_000 }),
  );
  expect(collectionModule.openEvidenceSession).toHaveBeenCalledWith(
    expect.objectContaining({ deadline: 140_000 }),
  );
  expect(researchModule.runResearch).toHaveBeenCalledWith(
    expect.objectContaining({ deadline: 140_000 }),
  );
  expect(assessmentModule.reviewPacket).toHaveBeenCalledWith(
    expect.objectContaining({
      deadlineMs: -100_000 + limit('job.window') - limit('job.freshnessAllowance'),
    }),
  );
});

test('ends analysis job.freshnessAllowance before the job window closes', async () => {
  vi.mocked(assessmentModule.reviewPacket).mockClear();
  const { input } = await setup({ evidence: 'changes' });
  await runReview(input);
  const [call] = vi.mocked(assessmentModule.reviewPacket).mock.calls;
  const deadline = limit('job.window') - limit('job.freshnessAllowance');
  expect(call?.[0].deadlineMs).toBe(deadline);
});

test('ends analysis at the lowered job window of a job timeout input', async () => {
  // SPEC-limit-register, Job Timeout Input Amendment criterion 1 (#385): the analysis deadline
  // follows the run's job timeout, so a deadline computed once at load, at the default, fails.
  vi.mocked(assessmentModule.reviewPacket).mockClear();
  const run = runAtJobTimeout(limit('job.timeoutMinMinutes'));
  const { input } = await setup({ evidence: 'changes' });
  await withRunLimits(run, () => runReview(input));
  const [call] = vi.mocked(assessmentModule.reviewPacket).mock.calls;
  const deadline = withRunLimits(run, () => limit('job.window') - limit('job.freshnessAllowance'));
  expect(deadline).toBeLessThan(limit('job.window') - limit('job.freshnessAllowance'));
  expect(call?.[0].deadlineMs).toBe(deadline);
});

test('the ownership watch interval stays below every request timeout', () => {
  expect(OWNERSHIP_WATCH_MS).toBeLessThan(limit('github.requestTimeoutMs'));
  expect(OWNERSHIP_WATCH_MS).toBeLessThan(limit('w2.session.requestTimeoutMs'));
  expect(OWNERSHIP_WATCH_MS).toBeLessThan(limit('w2.registry.requestTimeoutMs'));
});

test('checks ownership every OWNERSHIP_WATCH_MS while a request is pending', async () => {
  const interval = OWNERSHIP_WATCH_MS;
  const claims = createTestClaimStore();
  const { input } = await setup({ claims });
  vi.useFakeTimers();
  try {
    let signal: AbortSignal | undefined;
    let started: () => void = () => undefined;
    const pendingFetch = new Promise<void>((resolve) => (started = resolve));
    const running = runReview({
      ...input,
      githubFetch: (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          signal = init.signal ?? undefined;
          init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
          started();
        }),
    });
    running.catch(() => undefined);
    await pendingFetch;
    // Ownership moves before any check runs, so the first check is the one that aborts. A check
    // at any shorter interval, including one that divides the register interval, aborts too early.
    await claims.claim(bindingOf([101, 301, 402, 1, 42, NEXT]), undefined);
    await vi.advanceTimersByTimeAsync(interval - 1);
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(signal?.aborted).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

test('wires the clock, model key, signal attempts, and npm inventory into research and review', async () => {
  vi.mocked(researchModule.runResearch).mockClear();
  vi.mocked(assessmentModule.reviewPacket).mockClear();
  const { input } = await setup({ evidence: 'changes' });
  const result = await runReview(input);
  const evaluationTime = Date.parse('2026-11-07T00:00:00Z');
  expect(researchModule.runResearch).toHaveBeenCalledWith(
    expect.objectContaining({
      evaluationTime,
      deadline: 240_000,
      npmInventory: expect.objectContaining({ kind: 'inventory' }),
    }),
  );
  expect(assessmentModule.reviewPacket).toHaveBeenCalledWith(
    expect.objectContaining({
      apiKey: sentinel,
      evaluatedAt: evaluationTime,
      deadlineMs: limit('job.window') - limit('job.freshnessAllowance'),
      signalAttempts: expect.arrayContaining([expect.anything()]),
    }),
  );
  if (result.kind === 'handed-off')
    expect(result.body).toEqual(expect.stringContaining('Generated: 2026-11-07 00:00 UTC'));
});

test('renders a verified vulnerability as a reason not to merge instead of failing', async () => {
  const { input } = await setup({ evidence: 'vulnerable' });
  const result = await runReview(input);
  expect(result.kind).toBe('handed-off');
  if (result.kind !== 'handed-off') return;
  expect(result.outcome).not.toBe('internal-failure');
  expect(result.body).toEqual(expect.stringContaining('Reasons not to merge'));
  expect(result.body).toEqual(expect.stringContaining('Remediation:'));
  expect(result.body).toEqual(expect.stringContaining('Validation:'));
});

test('hands a failed snapshot off as a failure and starts no collector', async () => {
  const reads = snapshot();
  reads.readRepository = async () => ({ kind: 'unavailable', reason: 'rate_limit' });
  const { input, githubCalls, modelCalls } = await setup({ snapshotReads: reads });
  const result = await runReview(input);
  expect(result).toMatchObject({
    kind: 'handed-off',
    outcome: 'internal-failure',
    body: null,
    handoff: { status: 'failure', comment: 'none', stage: 'snapshot' },
  });
  expect(githubCalls).toEqual([]);
  expect(modelCalls).toEqual([]);
});

test('reports a handoff-recording failure without fabricating a publishable handoff', async () => {
  const real = createRehearsalSink(null);
  if (!real) throw new Error('sink');
  const sink = {
    record: () => {
      throw new Error(sentinel);
    },
    traces: real.traces,
  };
  const { input } = await setup({ sink });
  const result = await runReview(input);
  expect(result).toEqual({ kind: 'failed', outcome: 'internal-failure', stage: 'handoff' });
  expect(sink.traces()).toEqual([]);
  expect(JSON.stringify(result)).not.toContain(sentinel);
});

const throwSentinel = async (): Promise<never> => {
  throw new Error(sentinel);
};

test('reports a failure building the handoff as the fixed handoff stage', async () => {
  const review = async (failAt?: number) => {
    const failing = claimsFailingAt(failAt);
    const { input } = await setup({ claims: failing.claims });
    return { result: await runReview(input), reads: failing.reads() };
  };
  // The handoff's own ownership read is the last one of an otherwise healthy attempt.
  const healthy = await review();
  const { result } = await review(healthy.reads);
  expect(result).toEqual({ kind: 'failed', outcome: 'internal-failure', stage: 'handoff' });
});

test.each([
  [
    'unclassified',
    // A defect in the snapshot callback is rethrown by the snapshot reader, not absorbed, and
    // cannot be attributed to a stage.
    () =>
      vi.mocked(collectionModule.createEvidenceCollectors).mockImplementationOnce(() => {
        throw new Error(sentinel);
      }),
    undefined,
  ],
  [
    'snapshot',
    // A defect while mapping changes for context collection belongs to the snapshot, not the packet.
    () =>
      vi.mocked(packetModule.assembleReviewPacket).mockImplementationOnce(async (packetInput) => {
        await packetInput.collectContext?.([
          {
            get to(): never {
              throw new Error(sentinel);
            },
          },
        ]);
        throw new Error('unreachable');
      }),
    undefined,
  ],
  [
    'packet',
    () => vi.mocked(packetModule.assembleReviewPacket).mockImplementationOnce(throwSentinel),
    undefined,
  ],
  [
    'packet',
    () =>
      vi
        .mocked(packetModule.assembleReviewPacket)
        .mockResolvedValueOnce({ kind: 'internal-failure', detail: sentinel } as never),
    undefined,
  ],
  [
    'research',
    () => vi.mocked(researchModule.runResearch).mockImplementationOnce(throwSentinel),
    undefined,
  ],
  [
    'research',
    () =>
      vi
        .mocked(researchModule.runResearch)
        .mockResolvedValueOnce({ kind: 'internal-failure', detail: sentinel } as never),
    undefined,
  ],
  [
    'assessment',
    () => vi.mocked(assessmentModule.reviewPacket).mockImplementationOnce(throwSentinel),
    'assessment-exception',
  ],
  [
    'assessment',
    () =>
      vi.mocked(assessmentModule.reviewPacket).mockResolvedValueOnce({
        kind: 'internal-failure',
        diagnostics: { detail: { owner: 'assessment', reason: 'render-rejected' } },
        body: null,
      }),
    'render-rejected',
  ],
] as const)(
  'labels a failed %s boundary (case %#) without exposing its exception',
  async (stage, fail, assessmentFailureReason) => {
    const { input, sink } = await setup({ evidence: 'changes' });
    fail();
    const result = await runReview(input);
    expect(result).toMatchObject({
      kind: 'handed-off',
      outcome: 'internal-failure',
      body: null,
      handoff: { stage, body: 'absent' },
      ...(assessmentFailureReason
        ? { diagnostics: { detail: { owner: 'assessment', reason: assessmentFailureReason } } }
        : {}),
    });
    expect(sink.traces()[0]).toMatchObject({
      kind: 'internal-failure',
      stage,
      body: 'absent',
      ...(assessmentFailureReason
        ? { diagnostics: { detail: { owner: 'assessment', reason: assessmentFailureReason } } }
        : {}),
    });
    expect(JSON.stringify({ result, traces: sink.traces() })).not.toContain(sentinel);
  },
);

test("names the cause of a moved head the evidence session saw with T1's final check", async () => {
  // G1 requirement 14: a stale outcome whose source names no cause, here D1's session, runs the
  // final freshness check, which a stale outcome skipped before G1; T1 confirms the move.
  const healthy = (await setup()).input.githubFetch;
  let sessionSawMove = false;
  const moved = async (url: string, init: RequestInit) => {
    if (new URL(url).pathname.endsWith('/pulls/42')) {
      sessionSawMove = true;
      const response = await healthy(url, init);
      const body = (await response.json()) as { head: { sha: string } };
      return Response.json({ ...body, head: { ...body.head, sha: NEXT } });
    }
    return healthy(url, init);
  };
  const { input } = await setup({ githubFetch: moved });
  const readPullRequest: typeof input.eventReads.readPullRequest = async (repository, number) => {
    const pr = (await input.eventReads.readPullRequest(repository, number)) as {
      head: { sha: string };
    };
    return sessionSawMove ? { ...pr, head: { ...pr.head, sha: NEXT } } : pr;
  };
  const result = await runReview({
    ...input,
    eventReads: { ...input.eventReads, readPullRequest },
  });
  expect(result).toMatchObject({
    kind: 'handed-off',
    outcome: 'stale',
    cause: 'head-moved',
    body: null,
    handoff: { status: 'none', comment: 'none' },
  });
  if (result.kind !== 'handed-off') return;
  expect(result.handoff).not.toHaveProperty('stage');
});

test("fails a moved head only the evidence session saw, when T1's final check finds it current", async () => {
  // G1 requirement 14: D1 and T1 disagree, which is an error rather than a stale hand-off.
  const healthy = (await setup()).input.githubFetch;
  const moved = async (url: string, init: RequestInit) => {
    if (new URL(url).pathname.endsWith('/pulls/42')) {
      const response = await healthy(url, init);
      const body = (await response.json()) as { head: { sha: string } };
      return Response.json({ ...body, head: { ...body.head, sha: NEXT } });
    }
    return healthy(url, init);
  };
  const { input } = await setup({ githubFetch: moved });
  await expect(runReview(input)).resolves.toMatchObject({
    kind: 'handed-off',
    outcome: 'internal-failure',
    diagnostics: { detail: { owner: 'freshness', field: 'binding', reason: 'mismatch' } },
    handoff: { stage: 'freshness' },
    finalCheckError: true,
  });
});

test("fails a moved head only the evidence session saw, when T1's final check errors", async () => {
  // G1 requirement 14: the final check's own error after a causeless stale outcome is an error.
  const healthy = (await setup()).input.githubFetch;
  let sessionSawMove = false;
  const moved = async (url: string, init: RequestInit) => {
    if (new URL(url).pathname.endsWith('/pulls/42')) {
      sessionSawMove = true;
      const response = await healthy(url, init);
      const body = (await response.json()) as { head: { sha: string } };
      return Response.json({ ...body, head: { ...body.head, sha: NEXT } });
    }
    return healthy(url, init);
  };
  const { input } = await setup({ githubFetch: moved });
  const readPullRequest: typeof input.eventReads.readPullRequest = async (repository, number) => {
    if (sessionSawMove) throw new ReadFailure('timeout');
    return input.eventReads.readPullRequest(repository, number);
  };
  await expect(
    runReview({ ...input, eventReads: { ...input.eventReads, readPullRequest } }),
  ).resolves.toMatchObject({
    kind: 'handed-off',
    outcome: 'internal-failure',
    diagnostics: { detail: { owner: 'freshness', field: 'pullRequest', reason: 'timeout' } },
    handoff: { stage: 'freshness' },
    finalCheckError: true,
  });
});

test('marks no final-check error on an ordinary freshness failure', async () => {
  // A freshness read failing before the model is W2's recorded failure, not an error result.
  const { input } = await setup();
  let reads = 0;
  const readRun: typeof input.eventReads.readRun = async (...args) => {
    reads += 1;
    if (reads === 2) throw new ReadFailure('timeout');
    return input.eventReads.readRun(...args);
  };
  const result = await runReview({ ...input, eventReads: { ...input.eventReads, readRun } });
  expect(result).toMatchObject({
    kind: 'handed-off',
    outcome: 'internal-failure',
    handoff: { stage: 'freshness' },
  });
  expect(result).not.toHaveProperty('finalCheckError');
});

test('starts no further request once ownership is lost during collection', async () => {
  const claims = createTestClaimStore();
  const { input, githubCalls, publicCalls, modelCalls } = await setup({
    claims,
    evidence: 'changes',
  });
  const base = input.githubFetch;
  let replaced = false;
  const result = await runReview({
    ...input,
    githubFetch: async (url, init) => {
      if (!replaced) {
        replaced = true;
        await claims.claim(bindingOf([101, 301, 402, 1, 42, NEXT]), undefined);
      }
      return base(url, init);
    },
  });
  expect(result.kind).not.toBe('handed-off');
  // Only the request that was already in progress when ownership ended reached the network.
  expect(githubCalls).toHaveLength(1);
  expect(publicCalls).toEqual([]);
  expect(modelCalls).toEqual([]);
});

test('aborts a request that is still pending when ownership is lost', async () => {
  const claims = createTestClaimStore();
  const { input } = await setup({ claims });
  let signal: AbortSignal | undefined;
  let started: () => void = () => undefined;
  const pendingFetch = new Promise<void>((resolve) => (started = resolve));
  const running = runReview({
    ...input,
    ownershipWatchMs: 10,
    githubFetch: (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        signal = init.signal ?? undefined;
        init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        started();
      }),
  });
  await pendingFetch;
  expect(signal?.aborted).toBe(false);
  await claims.claim(bindingOf([101, 301, 402, 1, 42, NEXT]), undefined);
  await expect(running).resolves.toEqual({ kind: 'not-eligible', reason: 'ownership' });
  expect(signal?.aborted).toBe(true);
});

test('gives every request of a healthy attempt a signal that is not aborted', async () => {
  const { input } = await setup({ evidence: 'changes' });
  const states: boolean[] = [];
  const wrap =
    (fetch: PipelineInput['githubFetch']): PipelineInput['githubFetch'] =>
    async (url, init) => {
      states.push(init.signal?.aborted ?? true);
      return fetch(url, init);
    };
  const result = await runReview({
    ...input,
    githubFetch: wrap(input.githubFetch),
    publicFetch: wrap(input.publicFetch),
  });
  expect(result.kind).toBe('handed-off');
  expect(states.length).toBeGreaterThan(0);
  expect(states.every((aborted) => aborted === false)).toBe(true);
});

test('gives the snapshot, research, and review the attempt signal', async () => {
  vi.mocked(researchModule.runResearch).mockClear();
  vi.mocked(assessmentModule.reviewPacket).mockClear();
  const { input, reads } = await setup({ evidence: 'changes' });
  const signals: (AbortSignal | undefined)[] = [];
  const snapshotRead = reads.readRepository;
  reads.readRepository = async (repo, signal) => {
    signals.push(signal);
    return snapshotRead(repo, signal);
  };
  await runReview(input);
  expect(signals[0]).toBeInstanceOf(AbortSignal);
  expect(signals[0]?.aborted).toBe(false);
  expect(researchModule.runResearch).toHaveBeenCalledWith(
    expect.objectContaining({ signal: expect.any(AbortSignal) }),
  );
  expect(assessmentModule.reviewPacket).toHaveBeenCalledWith(
    expect.objectContaining({ signal: expect.any(AbortSignal) }),
  );
  // One signal for the whole attempt.
  const [research] = vi.mocked(researchModule.runResearch).mock.calls;
  const [review] = vi.mocked(assessmentModule.reviewPacket).mock.calls;
  expect(research[0].signal).toBe(signals[0]);
  expect(review[0].signal).toBe(signals[0]);
});

test('ends the attempt signal when the head moves, and stops the ownership watcher either way', async () => {
  const clear = vi.spyOn(globalThis, 'clearInterval');
  try {
    const { input } = await setup({ pullRequestHeads: [HEAD, HEAD, NEXT] });
    let signal: AbortSignal | undefined;
    const base = input.githubFetch;
    const result = await runReview({
      ...input,
      githubFetch: async (url, init) => {
        signal ??= init.signal ?? undefined;
        return base(url, init);
      },
    });
    expect(result).toMatchObject({ kind: 'handed-off', outcome: 'stale' });
    expect(clear).toHaveBeenCalledTimes(1);
    // The head moved at the pre-research recheck, so the attempt's signal is aborted.
    expect(signal?.aborted).toBe(true);
  } finally {
    clear.mockRestore();
  }
});

test('records which source gave no inventory, with a fixed reason, when there is no body', async () => {
  vi.mocked(npmModule.collectNpmInventory).mockResolvedValueOnce({ kind: 'invalid' });
  const { input, sink } = await setup();
  const result = await runReview(input);
  expect(result).toMatchObject({
    kind: 'handed-off',
    outcome: 'incomplete-evidence',
    body: null,
    handoff: { body: 'absent', gaps: [{ source: 'npm', reason: 'malformed' }] },
  });
  expect(sink.traces()[0]).toMatchObject({
    body: 'absent',
    gaps: [{ source: 'npm', reason: 'malformed' }],
  });
  expect(JSON.stringify(result)).not.toContain(sentinel);
});

test('carries optional-evidence budget drops into the bounded handoff trace', async () => {
  const { input, sink } = await setup();
  vi.mocked(optionalEvidence.fitOptionalEvidence).mockReturnValueOnce({
    dropMore: () => false,
    current: () => ({
      reachability: [],
      relationships: [],
      dropped: [
        { kind: 'reachability', ecosystem: 'npm', key: 'one' },
        { kind: 'proof', ecosystem: 'uv', key: 'two' },
      ],
    }),
  } as never);

  const result = await runReview(input);

  expect(result).toMatchObject({
    kind: 'handed-off',
    handoff: { droppedOptional: { reachability: 1, proof: 1 } },
  });
  expect(sink.traces()[0].droppedOptional).toEqual({ reachability: 1, proof: 1 });
});

test.each<[string, assessmentModule.ReviewResult]>([
  [
    'a brief too large to render',
    {
      kind: 'internal-failure',
      diagnostics: { detail: { owner: 'assessment', reason: 'render-size' } },
      body: null,
      gaps: [{ source: 'brief', reason: 'budget' }],
    },
  ],
  [
    'an unavailable model',
    {
      kind: 'model-unavailable',
      diagnostics: { detail: { owner: 'model-unavailable', reason: 'http-auth' } },
      body: null,
    },
  ],
])('keeps the evidence drops and gaps of %s', async (_name, reviewed) => {
  const { input, sink } = await setup({ evidence: 'changes' });
  vi.mocked(optionalEvidence.fitOptionalEvidence).mockReturnValueOnce({
    dropMore: () => false,
    current: () => ({
      reachability: [],
      relationships: [],
      dropped: [{ kind: 'proof', ecosystem: 'uv', key: 'two' }],
    }),
  } as never);
  vi.mocked(assessmentModule.reviewPacket).mockResolvedValueOnce(reviewed);
  const kept = {
    droppedOptional: { reachability: 0, proof: 1 },
    gaps: reviewed.gaps ?? [],
  };
  expect(await runReview(input)).toMatchObject({ outcome: reviewed.kind, handoff: kept });
  expect(sink.traces()[0]).toMatchObject(kept);
});

test('records a rendered incomplete review as having a body and no source gaps', async () => {
  const { input } = await setup({ evidence: 'uv-unsupported' });
  const result = await runReview(input);
  expect(result).toMatchObject({
    kind: 'handed-off',
    outcome: 'incomplete-evidence',
    handoff: { body: 'present', gaps: [] },
  });
});

test.each([
  ['an invalid config', { config: '{"version":2}' }],
  ['a missing model key', { llmApiKey: null }],
  ['a moved head', { pullRequestHeads: [HEAD, NEXT] }],
])('records no body and no gaps for %s', async (_label, overrides) => {
  const { input } = await setup(overrides);
  const result = await runReview(input);
  expect(result).toMatchObject({ kind: 'handed-off', handoff: { body: 'absent', gaps: [] } });
});

test.each([
  ['a large group', 40],
  ['a group near the largest the brief can render', 60],
])('renders %s, listing every unit, within the body ceiling', async (_label, children) => {
  const { input } = await setup({ evidence: 'changes', children });
  const result = await runReview(input);
  expect(result).toMatchObject({ kind: 'handed-off', handoff: { body: 'present', gaps: [] } });
  if (result.kind !== 'handed-off') return;
  expect(result.outcome).not.toBe('internal-failure');
  expect(result.body?.length).toBeLessThanOrEqual(limit('comment.maxBodyCodeUnits'));
});

test(
  'hands a group too large for the comment off with its digest and the full review',
  LARGE,
  async () => {
    // Model follow-ups are required and never merged, so these push the body over the limit. The
    // collection registry share scales with npm members, so a group this size keeps its
    // install-script evidence and renders fewer gaps: it takes 110 children, not 100, to overflow.
    const { input, sink } = await setup({
      evidence: 'changes',
      children: 110,
      followupsPerUnit: 8,
    });
    const result = await runReview(input);
    // The brief never truncates a required unit: the comment carries the decision digest, and the
    // full review is handed off for the step summary (SPEC-decision-brief, decision digest).
    if (result.kind !== 'handed-off') throw new Error(`expected a handoff, got ${result.kind}`);
    expect(result.handoff).toMatchObject({ comment: 'eligible', body: 'present', gaps: [] });
    expect(result.body).toContain('## Decision digest');
    expect(result.body!.length).toBeLessThanOrEqual(limit('comment.maxBodyCodeUnits'));
    expect(result.summary).toContain('## Non-blocking follow-ups');
    expect(Buffer.byteLength(result.summary!)).toBeLessThanOrEqual(
      limit('github.stepSummary.maxBytes'),
    );
    // Until D4 writes the step summary, the handoff and its trace record that it exists by its
    // size and SHA-256, never its text.
    const stepSummary = {
      bytes: Buffer.byteLength(result.summary!),
      sha256: createHash('sha256').update(result.summary!).digest('hex'),
    };
    expect(result.handoff.stepSummary).toEqual(stepSummary);
    expect(sink.traces()[0]).toMatchObject({ body: 'present', stepSummary });
    expect(JSON.stringify(sink.traces())).not.toContain('## Non-blocking follow-ups');
  },
);

test('starts no further public request once ownership is lost during a registry or research request', async () => {
  const claims = createTestClaimStore();
  const { input, publicCalls, modelCalls } = await setup({ claims, evidence: 'changes' });
  const base = input.publicFetch;
  let replaced = false;
  const result = await runReview({
    ...input,
    publicFetch: async (url, init) => {
      if (!replaced) {
        replaced = true;
        await claims.claim(bindingOf([101, 301, 402, 1, 42, NEXT]), undefined);
      }
      return base(url, init);
    },
  });
  expect(result.kind).not.toBe('handed-off');
  // Only the request in progress when ownership ended reached the network.
  expect(publicCalls).toHaveLength(1);
  expect(modelCalls).toEqual([]);
});

/** A model seam whose every batch fails, bound to its batch, with one fixed category. */
function failingModel(category: string) {
  return {
    now: () => 0,
    analyze: (async (batch: { batchId: string; unitIds: readonly string[] }) => ({
      kind: 'failed',
      category,
      attempted: true,
      batchId: batch.batchId,
      unitIds: batch.unitIds,
      diagnostics: { provider: 'mistral' },
    })) as never,
  };
}

// G1 requirement 15: the supersession watch. These rows run it at test speed, with its interval and
// any share injected, so its checks happen while a gated model call keeps work pending.

/** Runs `work` with `values` in place of the register's, each as a fixed value. */
function withValues<T>(values: Readonly<Record<string, number>>, work: () => T): T {
  const definitions = definitionsOf(REGISTER).map((definition): LimitDefinition =>
    definition.id in values
      ? ({
          id: definition.id,
          value: values[definition.id]!,
          unit: definition.unit,
          protects: definition.protects,
          effect: definition.effect,
          basis: { kind: 'safety', reason: 'a test value' },
          test: definition.test,
        } as LimitDefinition)
      : definition,
  );
  return withRunLimits({ definitions, register: buildRegister(definitions) }, work);
}

// The watch stops for good at its check cap. At a check a millisecond, a slow setup on a busy machine
// reaches the register's cap before the model is called, and a test waiting on the watch then hangs.
// So the cap is out of reach here, and the token limits derived from it keep their usual values.
const FAST_WATCH = {
  'freshness.watchIntervalMs': 1,
  'freshness.watchChecks': 1_000_000,
  'github.token.requestCapMax': limit('github.token.requestCapMax'),
  'research.githubQuota.reserve': limit('research.githubQuota.reserve'),
};
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Resolves once `condition` holds, checking every millisecond. */
async function until(condition: () => boolean) {
  while (!condition()) await pause(1);
}

/** Watch reads over T1's fixtures, counting the checks they start (each starts with the run). */
function watchOver(options: { run?: () => Promise<unknown>; head?: () => string } = {}) {
  const { run, pullRequest } = t1();
  const counts = { checks: 0, reads: 0 };
  const reads: FreshnessReads = {
    readRun: async () => {
      counts.checks += 1;
      counts.reads += 1;
      return options.run ? options.run() : run;
    },
    readPullRequest: async () => {
      counts.reads += 1;
      return pullRequest(options.head?.() ?? HEAD);
    },
    readComparison: async () => {
      counts.reads += 1;
      return { base_commit: { sha: BASE }, merge_base_commit: { sha: BASE } };
    },
  };
  return { reads, counts };
}

/** Gates: each model, once called, records that its gate ran. */
const gates = { ran: 0 };
/** The pipeline's model, held at each call until `release` resolves. */
function gatedModel(input: PipelineInput, release: () => Promise<void>): PipelineInput['model'] {
  const model = input.model!;
  return {
    ...model,
    analyze: (async (...args: Parameters<typeof model.analyze>) => {
      gates.ran += 1;
      await release();
      return model.analyze(...args);
    }) as typeof model.analyze,
  };
}

test.each([
  ['a failed read', () => Promise.reject(new ReadFailure('timeout'))],
  ['a run read that does not parse', () => Promise.resolve({})],
])('the watch changes nothing on %s, and the run completes', async (_name, run) => {
  const watch = watchOver({ run });
  const { input } = await setup({ evidence: 'changes' });
  gates.ran = 0;
  const result = await withValues(FAST_WATCH, () =>
    runReview({
      ...input,
      watchReads: watch.reads,
      model: gatedModel(input, () => until(() => watch.counts.checks >= 2)),
    }),
  );
  expect(gates.ran).toBeGreaterThan(0);
  expect(watch.counts.checks).toBeGreaterThanOrEqual(2);
  expect(result).toMatchObject({ kind: 'handed-off', outcome: 'complete' });
});

test('stops a run whose head moves during the model call, aborting it and handing nothing off', async () => {
  // The model call settles only when aborted, so a watch that never aborts it hangs this test.
  let modelPending = false;
  const watch = watchOver({ head: () => (modelPending ? NEXT : HEAD) });
  const { input, sink } = await setup({ evidence: 'changes' });
  let aborted = false;
  const model = input.model!;
  const hanging = (async (_batch: unknown, options: { signal?: AbortSignal }) =>
    new Promise((_resolve, reject) => {
      modelPending = true;
      options.signal?.addEventListener('abort', () => {
        aborted = true;
        reject(new Error('aborted'));
      });
    })) as unknown as typeof model.analyze;
  const result = await withValues(FAST_WATCH, () =>
    runReview({ ...input, watchReads: watch.reads, model: { ...model, analyze: hanging } }),
  );
  expect(aborted).toBe(true);
  expect(result).toMatchObject({
    kind: 'handed-off',
    outcome: 'stale',
    cause: 'head-moved',
    body: null,
    handoff: { status: 'none', comment: 'none' },
  });
  expect(sink.traces().map((trace) => trace.kind)).toEqual(['stale']);
  // The aborted assessment's reason and timing do not outlive it.
  expect(result).not.toHaveProperty('diagnostics');
  expect(sink.traces()[0]).not.toHaveProperty('diagnostics');
});

test('stops a run when a newer CI attempt queues behind it, and skips the older one that comes later', async () => {
  const { run } = t1();
  const newer = { ...run, run_attempt: 2 };
  let modelPending = false;
  const watch = watchOver({ run: async () => (modelPending ? newer : run) });
  const queued = await setup({ evidence: 'changes' });
  const model = queued.input.model!;
  const hanging = (async (_batch: unknown, options: { signal?: AbortSignal }) =>
    new Promise((_resolve, reject) => {
      modelPending = true;
      options.signal?.addEventListener('abort', () => reject(new Error('aborted')));
    })) as unknown as typeof model.analyze;
  await expect(
    withValues(FAST_WATCH, () =>
      runReview({
        ...queued.input,
        watchReads: watch.reads,
        model: { ...model, analyze: hanging },
      }),
    ),
  ).resolves.toMatchObject({ kind: 'handed-off', outcome: 'stale', cause: 'newer-attempt' });
  // The newer attempt went first: T1 sees it before any claim, so the older run skips.
  const later = await setup({ evidence: 'changes' });
  await expect(
    runReview({
      ...later.input,
      eventReads: { ...later.input.eventReads, readRun: async () => newer },
    }),
  ).resolves.toEqual({ kind: 'skipped', reason: 'obsolete' });
});

test('the watch stops when evaluation ends: no check starts after the run returns', async () => {
  const watch = watchOver();
  const { input } = await setup({ evidence: 'changes' });
  const result = await withValues(FAST_WATCH, () =>
    runReview({
      ...input,
      watchReads: watch.reads,
      model: gatedModel(input, () => until(() => watch.counts.checks >= 1)),
    }),
  );
  expect(result).toMatchObject({ kind: 'handed-off', outcome: 'complete' });
  const atEnd = watch.counts.checks;
  await withValues(FAST_WATCH, () => pause(30));
  expect(watch.counts.checks).toBe(atEnd);
});

test("the checks and the final check read from the freshness share, never the watch's", async () => {
  // With no watch check allowed, a complete run and a causeless stale one leave the watch unread.
  const watch = watchOver();
  const { input } = await setup({ evidence: 'changes' });
  await expect(
    withValues({ ...FAST_WATCH, 'freshness.watchChecks': 0 }, () =>
      runReview({ ...input, watchReads: watch.reads }),
    ),
  ).resolves.toMatchObject({ kind: 'handed-off', outcome: 'complete' });
  expect(watch.counts.reads).toBe(0);
  // D1's session sees the head move and T1's final check names the cause, from its own share.
  const healthy = (await setup()).input.githubFetch;
  let sessionSawMove = false;
  const moved = async (url: string, init: RequestInit) => {
    if (new URL(url).pathname.endsWith('/pulls/42')) {
      sessionSawMove = true;
      const response = await healthy(url, init);
      const body = (await response.json()) as { head: { sha: string } };
      return Response.json({ ...body, head: { ...body.head, sha: NEXT } });
    }
    return healthy(url, init);
  };
  const stale = await setup({ githubFetch: moved });
  const readPullRequest: typeof stale.input.eventReads.readPullRequest = async (repo, number) => {
    const pr = (await stale.input.eventReads.readPullRequest(repo, number)) as {
      head: { sha: string };
    };
    return sessionSawMove ? { ...pr, head: { ...pr.head, sha: NEXT } } : pr;
  };
  const unread = watchOver();
  await expect(
    withValues({ ...FAST_WATCH, 'freshness.watchChecks': 0 }, () =>
      runReview({
        ...stale.input,
        eventReads: { ...stale.input.eventReads, readPullRequest },
        watchReads: unread.reads,
      }),
    ),
  ).resolves.toMatchObject({ kind: 'handed-off', outcome: 'stale', cause: 'head-moved' });
  expect(unread.counts.reads).toBe(0);
});

test('the watch attempts exactly freshness.watchChecks checks while work stays pending', async () => {
  const watch = watchOver();
  const { input } = await setup({ evidence: 'changes' });
  const checks = 3;
  gates.ran = 0;
  const result = await withValues({ ...FAST_WATCH, 'freshness.watchChecks': checks }, () =>
    runReview({
      ...input,
      watchReads: watch.reads,
      model: gatedModel(input, async () => {
        await until(() => watch.counts.checks >= checks);
        // Many more intervals pass with work still pending; no further check starts.
        await pause(30);
      }),
    }),
  );
  expect(gates.ran).toBeGreaterThan(0);
  expect(watch.counts.checks).toBe(checks);
  expect(result).toMatchObject({ kind: 'handed-off', outcome: 'complete' });
});

test('starts no second watch read while the first is unsettled past the interval', async () => {
  let settle: (value: unknown) => void = () => undefined;
  const { run } = t1();
  const watch = watchOver({
    run: () =>
      watch.counts.checks === 1
        ? new Promise((resolve) => (settle = resolve))
        : Promise.resolve(run),
  });
  const { input } = await setup({ evidence: 'changes' });
  let readsWhileUnsettled = -1;
  gates.ran = 0;
  const result = await withValues(FAST_WATCH, () =>
    runReview({
      ...input,
      watchReads: watch.reads,
      model: gatedModel(input, async () => {
        await until(() => watch.counts.checks >= 1);
        await pause(30);
        readsWhileUnsettled = watch.counts.reads;
        settle(run);
      }),
    }),
  );
  expect(gates.ran).toBeGreaterThan(0);
  expect(readsWhileUnsettled).toBe(1);
  expect(result).toMatchObject({ kind: 'handed-off', outcome: 'complete' });
});

/**
 * A run whose T1 reads and watch reads go through the real GitHub transport over T1's fixtures.
 * While the model call is pending only the watch reads, so `watchPullRequest` stages what it sees.
 */
async function realTransportRun(options: {
  values?: Readonly<Record<string, number>>;
  watchPullRequest?: () => Response;
  releaseWhen: (seen: {
    watchPullReads: number;
    spent: ReturnType<typeof createGithubTransport>['spent'];
  }) => boolean;
}) {
  const { run, pullRequest } = t1();
  let modelPending = false;
  let watchPullReads = 0;
  const serve = async (url: string) => {
    const path = new URL(url).pathname;
    if (path.endsWith('/actions/workflows/301'))
      return Response.json({ id: 301, path: '.github/workflows/ci.yml' });
    if (path.endsWith('/actions/runs/401')) return Response.json(run);
    if (path.endsWith('/pulls/42')) {
      if (modelPending) {
        watchPullReads += 1;
        if (options.watchPullRequest) return options.watchPullRequest();
      }
      return Response.json(pullRequest(HEAD));
    }
    if (path.includes('/compare/'))
      return Response.json({ base_commit: { sha: BASE }, merge_base_commit: { sha: BASE } });
    return new Response(null, { status: 404 });
  };
  const transport = createGithubTransport({ token: 'read-token', fetch: serve, now: () => 0 });
  const { input, claims } = await setup({ evidence: 'changes' });
  const own = { reads: 0 };
  gates.ran = 0;
  const counted = createEventReads(transport, claims);
  const eventReads: EventReads = {
    ...counted,
    readWorkflow: (...args) => (own.reads++, counted.readWorkflow(...args)),
    readRun: (...args) => (own.reads++, counted.readRun(...args)),
    readPullRequest: (...args) => (own.reads++, counted.readPullRequest(...args)),
    readComparison: (...args) => (own.reads++, counted.readComparison(...args)),
  };
  const result = await withValues({ ...FAST_WATCH, ...options.values }, () =>
    runReview({
      ...input,
      eventReads,
      watchReads: createWatchReads(transport),
      model: gatedModel(input, async () => {
        modelPending = true;
        await until(() => options.releaseWhen({ watchPullReads, spent: transport.spent }));
        modelPending = false;
      }),
    }),
  );
  expect(gates.ran).toBeGreaterThan(0);
  return { result, transport, own };
}

test("a failed or refused watch read leaves the run going and the checkpoints' share untouched", async () => {
  // The watch share is injected smaller so it runs out; the checkpoints' share stays at register
  // size and spends exactly the pipeline's own reads.
  const { result, transport, own } = await realTransportRun({
    values: { 'freshness.watch.maxRequests': 4 },
    releaseWhen: ({ spent }) => spent().watch.requests >= 6,
  });
  expect(result).toMatchObject({ kind: 'handed-off', outcome: 'complete' });
  expect(transport.spent().watch.requests).toBeGreaterThanOrEqual(6);
  expect(transport.spent().freshness.requests).toBe(own.reads);
});

test('a watch response over its own cap reporting a moved head changes nothing', async () => {
  // Sized between the watch cap and the GitHub cap, so a watch without its own cap reads the moved
  // head and stops the run.
  const { pullRequest } = t1();
  const body = JSON.stringify({ ...pullRequest(NEXT), pad: '' });
  const size = (limit('freshness.watch.maxResponseBytes') + limit('github.maxResponseBytes')) / 2;
  const padded = body.replace('"pad":""', `"pad":"${'x'.repeat(size - body.length)}"`);
  const { result } = await realTransportRun({
    watchPullRequest: () => new Response(padded, { status: 200 }),
    releaseWhen: ({ watchPullReads }) => watchPullReads >= 2,
  });
  expect(result).toMatchObject({ kind: 'handed-off', outcome: 'complete' });
});

// Task 10: the injected pre-config step. The live runner supplies T3's stale-comment discovery
// there; the rehearsal supplies none.

test('runs the pre-config step after the claim and before the config is read, and hands its result off', async () => {
  const { input, claims } = await setup({ evidence: 'changes' });
  const order: string[] = [];
  const claim = claims.claim.bind(claims);
  const readRepository = input.snapshotReads.readRepository;
  const result = await runReview({
    ...input,
    claims: {
      ...claims,
      claim: async (...args: Parameters<typeof claims.claim>) => {
        order.push('claim');
        return claim(...args);
      },
    },
    snapshotReads: {
      ...input.snapshotReads,
      readRepository: async (...args) => {
        order.push('config');
        return readRepository(...args);
      },
    },
    preConfig: async () => {
      order.push('pre-config');
      return { previousCommentIsStale: true };
    },
  });
  expect(order.slice(0, 3)).toEqual(['claim', 'pre-config', 'config']);
  expect(result).toMatchObject({
    kind: 'handed-off',
    outcome: 'complete',
    preConfig: { previousCommentIsStale: true },
  });
});

test.each([
  ['fails', () => Promise.reject(new ReadFailure('timeout'))],
  ['returns an indicator that is not a boolean', async () => ({ previousCommentIsStale: 'yes' })],
])('omits the pre-config result when the step %s, and the run continues', async (_name, step) => {
  const { input } = await setup();
  const result = await runReview({
    ...input,
    preConfig: step as unknown as NonNullable<PipelineInput['preConfig']>,
  });
  expect(result).toMatchObject({ kind: 'handed-off', outcome: 'complete', preConfig: {} });
  if (result.kind !== 'handed-off') return;
  expect(result.preConfig).not.toHaveProperty('previousCommentIsStale');
});

test('runs no pre-config step for a claim that does not succeed, and the rehearsal hands off none', async () => {
  const first = await setup();
  await runReview(first.input);
  const { input } = await setup({ claims: first.claims });
  let called = false;
  await expect(
    runReview({
      ...input,
      preConfig: async () => {
        called = true;
        return {};
      },
    }),
  ).resolves.toEqual({ kind: 'skipped', reason: 'duplicate' });
  expect(called).toBe(false);
  const rehearsal = await runReview((await setup()).input);
  expect(rehearsal).not.toHaveProperty('preConfig');
});

test("hands off only the pre-config step's indicator, never the rest of its result", async () => {
  // G1 planning duty 4: the discovery keeps only what T2's indicator needs, so its comment
  // collection is released before evidence reads start.
  const { input } = await setup();
  const comments = Array.from({ length: 100 }, (_, index) => ({ id: index, body: 'x'.repeat(64) }));
  const result = await runReview({
    ...input,
    preConfig: (async () => ({ previousCommentIsStale: true, comments })) as unknown as NonNullable<
      PipelineInput['preConfig']
    >,
  });
  if (result.kind !== 'handed-off') throw new Error(result.kind);
  expect(result.preConfig).toEqual({ previousCommentIsStale: true });
  expect(Object.isFrozen(result.preConfig)).toBe(true);
});

test.each([
  ['already fired', true],
  ['fired after the claim', false],
])("ends the run's work when the caller's abort signal has %s", async (_name, early) => {
  const { input } = await setup({ evidence: 'changes' });
  const caller = new AbortController();
  if (early) caller.abort();
  let seen: boolean | undefined;
  await runReview({
    ...input,
    abort: caller.signal,
    preConfig: async (signal) => {
      caller.abort();
      seen = signal.aborted;
      return {};
    },
  });
  expect(seen).toBe(true);
});

test('leaves the run going while the abort signal stays unfired', async () => {
  const { input } = await setup({ evidence: 'changes' });
  let seen: boolean | undefined;
  const result = await runReview({
    ...input,
    abort: new AbortController().signal,
    preConfig: async (signal) => {
      seen = signal.aborted;
      return {};
    },
  });
  expect(seen).toBe(false);
  expect(result).toMatchObject({ kind: 'handed-off', outcome: 'complete' });
});

test('ties the detail on a pipeline result to its outcome, at compile time', () => {
  type Ended<T = PipelineHandoff> = T extends unknown
    ? Pick<T & PipelineHandoff, 'outcome' | 'cause' | 'diagnostics'>
    : never;
  const typed = (result: Ended) => result;
  const model = { owner: 'model-unavailable', reason: 'json' } as const;
  const freshness = { owner: 'freshness', field: 'run', reason: 'budget' } as const;
  typed({ outcome: 'model-unavailable', diagnostics: { detail: model } });
  // @ts-expect-error -- its reason is required
  typed({ outcome: 'model-unavailable', diagnostics: {} });
  // @ts-expect-error -- so is the record that holds it
  typed({ outcome: 'model-unavailable' });
  // @ts-expect-error -- another owner's detail
  typed({ outcome: 'model-unavailable', diagnostics: { detail: freshness } });
  // Optional, because the outcome does not name the stage.
  typed({ outcome: 'internal-failure' });
  typed({ outcome: 'internal-failure', diagnostics: { detail: freshness } });
  // @ts-expect-error -- a model reason belongs to no stage
  typed({ outcome: 'internal-failure', diagnostics: { detail: model } });
  typed({ outcome: 'complete' });
  // @ts-expect-error -- no detail belongs to this outcome
  typed({ outcome: 'complete', diagnostics: { detail: freshness } });
  typed({ outcome: 'stale', cause: 'head-moved' });
  // @ts-expect-error -- no detail belongs to this outcome
  typed({ outcome: 'stale', cause: 'head-moved', diagnostics: { detail: freshness } });
});

test('ties the detail on the internal outcome to its end point, at compile time', () => {
  const typed = (outcome: Outcome) => outcome;
  const model = { owner: 'model-unavailable', reason: 'json' } as const;
  const failure = { owner: 'assessment', reason: 'config' } as const;
  const freshness = { owner: 'freshness', field: 'run', reason: 'budget' } as const;
  const failed = { kind: 'internal-failure', body: null } as const;
  typed({ kind: 'model-unavailable', body: null, diagnostics: { detail: model } });
  // @ts-expect-error -- its reason is required
  typed({ kind: 'model-unavailable', body: null, diagnostics: {} });
  // @ts-expect-error -- so is the record that holds it
  typed({ kind: 'model-unavailable', body: null });
  typed({ ...failed, stage: 'assessment', diagnostics: { detail: failure } });
  // @ts-expect-error -- its reason is required
  typed({ ...failed, stage: 'assessment', diagnostics: {} });
  // @ts-expect-error -- so is the record that holds it
  typed({ ...failed, stage: 'assessment' });
  typed({ ...failed, stage: 'freshness', diagnostics: { detail: freshness } });
  // @ts-expect-error -- its detail is required, unlike on the trace
  typed({ ...failed, stage: 'freshness', diagnostics: {} });
  // @ts-expect-error -- so is the record that holds it
  typed({ ...failed, stage: 'freshness' });
  // @ts-expect-error -- another owner's detail
  typed({ ...failed, stage: 'freshness', diagnostics: { detail: failure } });
  typed({ ...failed, stage: 'snapshot' });
  // @ts-expect-error -- no detail belongs to this stage
  typed({ ...failed, stage: 'snapshot', diagnostics: { detail: failure } });
  typed({ kind: 'complete', body: '' });
  // @ts-expect-error -- no detail belongs to this outcome
  typed({ kind: 'complete', body: '', diagnostics: { detail: model } });
});
