import { CHAR_CODE, HTTP_STATUS } from './format.js';
import { jobWindowMs } from './budget.js';
import { positiveId, record, type RepositoryIdentity, type WorkflowIdentity } from './event.js';
import { httpReason } from './github-read.js';
import { limit, perRun } from './limits.js';
import type { EvidenceReason } from './schema.js';

/**
 * Snapshot reads (repository, commit, trees, blobs) and freshness reads (workflow, run, pull
 * request, comparison) draw on separate shares, so a heavy snapshot cannot starve the checks that
 * keep a finished review valid. Snapshot reads share one evidence deadline; freshness reads are
 * exempt from it and end only with the job window, so the checks that follow a slow model can run.
 */
export const w2GithubLimits = perRun(() =>
  Object.freeze({
    snapshot: Object.freeze({
      maxRequests: limit('github.snapshot.maxRequests'),
      maxTotalBytes: limit('github.snapshot.maxTotalBytes'),
    }),
    freshness: Object.freeze({
      maxRequests: limit('github.freshness.maxRequests'),
      maxTotalBytes: limit('github.freshness.maxTotalBytes'),
    }),
    /** The supersession watch's own share and response cap (G1 requirement 15). */
    watch: Object.freeze({
      maxRequests: limit('freshness.watch.maxRequests'),
      maxTotalBytes: limit('freshness.watch.maxTotalBytes'),
      maxResponseBytes: limit('freshness.watch.maxResponseBytes'),
    }),
    maxResponseBytes: limit('github.maxResponseBytes'),
    requestTimeoutMs: limit('github.requestTimeoutMs'),
    totalTimeoutMs: limit('github.totalTimeoutMs'),
  }),
);
type Share = 'snapshot' | 'freshness' | 'watch';
type FreshnessRoutes = Readonly<{
  readRun: (repository: RepositoryIdentity, runId: number) => Promise<GithubRead>;
  readPullRequest: (repository: RepositoryIdentity, pullNumber: number) => Promise<GithubRead>;
  readComparison: (
    repository: RepositoryIdentity,
    base: string,
    head: string,
  ) => Promise<GithubRead>;
}>;

export type Runtime = Readonly<{
  githubToken: string;
  appToken: string;
  llmApiKey: string | null;
  repository: RepositoryIdentity;
  workflowPath: string;
  workflowFile: string;
  /** The job's timeout-minutes, from the job-timeout-minutes input (L13, #385). */
  jobTimeoutMinutes: number;
}>;
/**
 * The live path's runtime (G1 Task 8): this reviewer run's ID and attempt, for T2's target URL, and
 * the app-token step's `app-slug` output, for G1 requirement 3's App identity reads.
 */
export type LiveRuntime = Runtime &
  Readonly<{ reviewerRunId: number; reviewerRunAttempt: number; appSlug: string }>;
export type GithubRead =
  | Readonly<{ kind: 'available'; value: unknown }>
  | Readonly<{ kind: 'unavailable'; reason: EvidenceReason }>;
export type GithubTransport = Readonly<{
  /**
   * The supersession watch's run, PR and comparison reads (G1 requirement 15), from a share of
   * their own with their own response cap, so they never spend the checkpoints' freshness share.
   */
  watch: FreshnessRoutes;
  /** The requests attempted and response bytes read from each share so far. */
  spent: () => Readonly<Record<Share, Readonly<{ requests: number; bytes: number }>>>;
  readWorkflow: (repository: RepositoryIdentity, file: string) => Promise<GithubRead>;
  readWorkflowById: (repository: RepositoryIdentity, workflowId: number) => Promise<GithubRead>;
  readRun: (repository: RepositoryIdentity, runId: number) => Promise<GithubRead>;
  readPullRequest: (repository: RepositoryIdentity, pullNumber: number) => Promise<GithubRead>;
  readComparison: (
    repository: RepositoryIdentity,
    base: string,
    head: string,
  ) => Promise<GithubRead>;
  readRepository: (repository: RepositoryIdentity, signal?: AbortSignal) => Promise<GithubRead>;
  readCommit: (
    repository: RepositoryIdentity,
    ref: string,
    signal?: AbortSignal,
  ) => Promise<GithubRead>;
  readTree: (
    repository: RepositoryIdentity,
    sha: string,
    signal?: AbortSignal,
  ) => Promise<GithubRead>;
  readBlob: (
    repository: RepositoryIdentity,
    sha: string,
    signal?: AbortSignal,
  ) => Promise<GithubRead>;
}>;
type RuntimeEnvironment = Readonly<Record<string, string | undefined>>;
type TransportDependencies = Readonly<{
  token: string;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  now: () => number;
  /** The job's start on the `now` clock; defaults to when the transport is created. */
  startedAt?: number;
}>;

function plainText(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    !Array.from(value).some((character) => {
      const code = character.charCodeAt(0);
      return code < CHAR_CODE.firstPrintable || code === CHAR_CODE.delete;
    })
  );
}

function repository(value: string | undefined, id: string | undefined): RepositoryIdentity | null {
  if (!plainText(value) || !plainText(id)) return null;
  const pieces = value.split('/');
  const numericId = Number(id);
  if (
    pieces.length !== 2 ||
    !pieces.every((piece) => plainText(piece) && !/[\s/]/u.test(piece)) ||
    !positiveId(numericId) ||
    !/^\d+$/u.test(id)
  )
    return null;
  // GitHub names are case-insensitive; every identity is compared lowercased, as the binding is.
  return Object.freeze({
    id: numericId,
    owner: pieces[0].toLowerCase(),
    name: pieces[1].toLowerCase(),
  });
}

function workflow(value: string | undefined): Readonly<{ path: string; file: string }> | null {
  if (!plainText(value)) return null;
  const match = /^\.github\/workflows\/([^/]+\.(?:ya?ml))$/u.exec(value);
  if (!match || !plainText(match[1])) return null;
  return Object.freeze({ path: value, file: match[1] });
}

/**
 * The job-timeout-minutes input as a whole number of minutes, or null when it is not a plain
 * decimal one or lies outside its config-independent bounds: above limit:job.timeoutMaxMinutes (G1
 * requirement 16, #282) or below limit:job.timeoutFloorMinutes (SPEC-limit-register, Job Timeout
 * Input Amendment J3, #385). The bound that depends on the config, limit:job.timeoutMinMinutes, is checked once the
 * run's settings are known. Nothing is clamped.
 */
function jobTimeoutMinutes(value: string | undefined): number | null {
  if (value === undefined || !/^[1-9]\d*$/u.test(value)) return null;
  const minutes = Number(value);
  if (minutes > limit('job.timeoutMaxMinutes') || minutes < limit('job.timeoutFloorMinutes'))
    return null;
  return minutes;
}

export function parseRuntime(value: RuntimeEnvironment): Runtime | null {
  const githubToken = value['INPUT_GITHUB-TOKEN'] ?? value.INPUT_GITHUB_TOKEN;
  const appToken = value['INPUT_APP-TOKEN'] ?? value.INPUT_APP_TOKEN;
  const repo = repository(value.GITHUB_REPOSITORY, value.GITHUB_REPOSITORY_ID);
  const selectedWorkflow = workflow(value['INPUT_CI-WORKFLOW'] ?? value.INPUT_CI_WORKFLOW);
  const jobTimeout = jobTimeoutMinutes(
    value['INPUT_JOB-TIMEOUT-MINUTES'] ?? value.INPUT_JOB_TIMEOUT_MINUTES,
  );
  if (
    !plainText(githubToken) ||
    !plainText(appToken) ||
    !repo ||
    !selectedWorkflow ||
    jobTimeout === null
  )
    return null;
  const candidateLlmApiKey = value['INPUT_LLM-API-KEY'] ?? value.INPUT_LLM_API_KEY;
  const llmApiKey = plainText(candidateLlmApiKey) ? candidateLlmApiKey : null;
  return Object.freeze({
    githubToken,
    appToken,
    llmApiKey,
    repository: repo,
    workflowPath: selectedWorkflow.path,
    workflowFile: selectedWorkflow.file,
    jobTimeoutMinutes: jobTimeout,
  });
}

/** A GitHub App slug: lowercase letters, digits, and inner hyphens. */
export function appSlug(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z\d](?:[a-z\d-]*[a-z\d])?$/u.test(value);
}

/** A positive safe integer written as plain decimal digits, or null. */
function decimalId(value: string | undefined): number | null {
  if (value === undefined || !/^[1-9]\d*$/u.test(value)) return null;
  const id = Number(value);
  return positiveId(id) ? id : null;
}

/** `parseRuntime` plus the live inputs; only the live path calls it, so today's runs are unchanged. */
export function parseLiveRuntime(value: RuntimeEnvironment): LiveRuntime | null {
  const runtime = parseRuntime(value);
  const reviewerRunId = decimalId(value.GITHUB_RUN_ID);
  const reviewerRunAttempt = decimalId(value.GITHUB_RUN_ATTEMPT);
  const slug = value['INPUT_APP-SLUG'] ?? value.INPUT_APP_SLUG;
  if (!runtime || reviewerRunId === null || reviewerRunAttempt === null || !appSlug(slug))
    return null;
  return Object.freeze({ ...runtime, reviewerRunId, reviewerRunAttempt, appSlug: slug });
}

export function route(...segments: string[]): string {
  return (
    'https://api.github.com/' + segments.map((segment) => encodeURIComponent(segment)).join('/')
  );
}

class BodyAborted extends Error {}

/** Reads at most `limit` bytes; `body` is null as soon as the response would exceed it. */
export async function boundedBody(
  response: Response,
  limit: number,
  signal: AbortSignal,
): Promise<{ body: Uint8Array | null; size: number }> {
  if (!response.body) return { body: new Uint8Array(), size: 0 };
  const reader = response.body.getReader();
  let stop = () => {};
  const aborted = new Promise<never>((_resolve, reject) => {
    stop = () => reject(new BodyAborted());
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
  });
  aborted.catch(() => {});
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), aborted]);
      if (done) return { body: Buffer.concat(chunks), size };
      size += value.byteLength;
      if (size > limit) return { body: null, size };
      chunks.push(value);
    }
  } finally {
    signal.removeEventListener('abort', stop);
    void reader.cancel().catch(() => {});
  }
}

export function json(body: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
  } catch {
    return undefined;
  }
}

export function createGithubTransport(dependencies: TransportDependencies): GithubTransport {
  const used = {
    snapshot: { requests: 0, bytes: 0 },
    freshness: { requests: 0, bytes: 0 },
    watch: { requests: 0, bytes: 0 },
  };
  const started = dependencies.startedAt ?? dependencies.now();

  const read = async (share: Share, url: string, signal?: AbortSignal): Promise<GithubRead> => {
    const limits = w2GithubLimits()[share];
    const spent = used[share];
    const window = share === 'snapshot' ? w2GithubLimits().totalTimeoutMs : jobWindowMs();
    const responseCap =
      share === 'watch'
        ? w2GithubLimits().watch.maxResponseBytes
        : w2GithubLimits().maxResponseBytes;
    if (
      signal?.aborted ||
      ++spent.requests > limits.maxRequests ||
      dependencies.now() - started >= window
    )
      return { kind: 'unavailable', reason: 'budget' };
    const controller = new AbortController();
    const cancel = () => controller.abort();
    signal?.addEventListener('abort', cancel, { once: true });
    const remaining = window - (dependencies.now() - started);
    const timer = setTimeout(
      () => controller.abort(),
      Math.min(w2GithubLimits().requestTimeoutMs, remaining),
    );
    try {
      const response = await dependencies.fetch(url, {
        method: 'GET',
        redirect: 'manual',
        credentials: 'omit',
        headers: {
          accept: 'application/vnd.github+json',
          authorization: 'Bearer ' + dependencies.token,
        },
        signal: controller.signal,
      });
      const { body, size } = await boundedBody(
        response,
        Math.min(responseCap, limits.maxTotalBytes - spent.bytes),
        controller.signal,
      );
      spent.bytes += size;
      if (!body) return { kind: 'unavailable', reason: 'budget' };
      const value = json(body);
      // Error bodies feed github-read's classifier so permission, missing, and rate limits stay distinct.
      if (response.status !== HTTP_STATUS.ok)
        return {
          kind: 'unavailable',
          reason: httpReason(response, value ?? null),
        };
      return value === undefined
        ? { kind: 'unavailable', reason: 'malformed' }
        : { kind: 'available', value };
    } catch {
      return {
        kind: 'unavailable',
        reason: controller.signal.aborted ? 'timeout' : 'unknown',
      };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
    }
  };

  const malformed = (): Promise<GithubRead> =>
    Promise.resolve({ kind: 'unavailable', reason: 'malformed' });
  const sha = (value: string) => /^[a-f\d]{40}$/u.test(value);
  const freshnessRoutes = (share: 'freshness' | 'watch'): FreshnessRoutes =>
    Object.freeze({
      readRun: (repository, runId) =>
        positiveId(runId)
          ? read(
              share,
              route('repos', repository.owner, repository.name, 'actions', 'runs', String(runId)),
            )
          : malformed(),
      readPullRequest: (repository, pullNumber) =>
        positiveId(pullNumber)
          ? read(
              share,
              route('repos', repository.owner, repository.name, 'pulls', String(pullNumber)),
            )
          : malformed(),
      readComparison: (repository, base, head) =>
        sha(base) && sha(head)
          ? read(
              share,
              route('repos', repository.owner, repository.name, 'compare', `${base}...${head}`),
            )
          : malformed(),
    });

  return Object.freeze({
    readWorkflowById: (repository, workflowId) =>
      positiveId(workflowId)
        ? read(
            'freshness',
            route(
              'repos',
              repository.owner,
              repository.name,
              'actions',
              'workflows',
              String(workflowId),
            ),
          )
        : malformed(),
    ...freshnessRoutes('freshness'),
    watch: freshnessRoutes('watch'),
    spent: () =>
      Object.freeze({
        snapshot: Object.freeze({ ...used.snapshot }),
        freshness: Object.freeze({ ...used.freshness }),
        watch: Object.freeze({ ...used.watch }),
      }),
    readWorkflow: (repository, file) =>
      read(
        'freshness',
        route('repos', repository.owner, repository.name, 'actions', 'workflows', file),
      ),
    readRepository: (repository, signal) =>
      read('snapshot', route('repos', repository.owner, repository.name), signal),
    readCommit: (repository, ref, signal) =>
      read('snapshot', route('repos', repository.owner, repository.name, 'commits', ref), signal),
    readTree: (repository, sha, signal) =>
      read(
        'snapshot',
        route('repos', repository.owner, repository.name, 'git', 'trees', sha),
        signal,
      ),
    readBlob: (repository, sha, signal) =>
      read(
        'snapshot',
        route('repos', repository.owner, repository.name, 'git', 'blobs', sha),
        signal,
      ),
  });
}

export async function resolveWorkflow(
  runtime: Runtime,
  transport: Pick<GithubTransport, 'readWorkflow'>,
): Promise<WorkflowIdentity | null> {
  const result = await transport.readWorkflow(runtime.repository, runtime.workflowFile);
  if (
    result.kind !== 'available' ||
    !record(result.value, ['id', 'path']) ||
    !positiveId(result.value.id) ||
    result.value.path !== runtime.workflowPath
  )
    return null;
  return Object.freeze({ id: result.value.id, path: result.value.path });
}
