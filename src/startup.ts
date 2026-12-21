import {
  SELF_CHECK_LICENSE_LIMITS,
  SELF_CHECK_TOML_LIMITS,
  SELF_CHECK_WORKFLOW_LIMITS,
} from './self-check-fixtures.js';
import { EXIT_CODE, RUNTIME_INVALID_LINES } from './format.js';
import parser from 'stream-json/parser.js';
import { readWorkflow } from './evidence/actions-yaml.js';
import { createNpmPublishTimeReader } from './evidence/npm-publish-times.js';
import { canonicalLicense } from './evidence/policy-signals-licenses.js';
import { readToml } from './evidence/uv-toml.js';
import { compareUpstreamVersions } from './evidence/upstream-version.js';
import fs from 'node:fs/promises';
import {
  authenticatedFetch,
  createEventReads,
  createWatchReads,
  researchFetchWithToken,
} from './adapters.js';
import { createRehearsalSink, type RehearsalSink } from './handoff.js';
import {
  holdEvent,
  runReview,
  type HeldEvent,
  type PipelineInput,
  type PipelineResult,
} from './pipeline.js';
import { createTestClaimStore, type AnalysisTiming, type ClaimStore } from './review.js';
import { createGithubTransport, parseRuntime, resolveWorkflow, type Runtime } from './runtime.js';
import { limit, withRunLimits } from './limits.js';
import { JOB_TIMEOUT_ID, runAtJobTimeout } from './budget.js';
import { createGithubSnapshotReads } from './snapshot.js';

/** Distinct from 1, which Node uses when the bundle itself fails to load. */
export const NOT_WIRED_EXIT_CODE = EXIT_CODE.notWired;
export const SELF_CHECK_EXIT_CODE = EXIT_CODE.selfCheck;

// Referenced so the bundler keeps the module that owns the stream-json parse path.
const bundledModules = { createNpmPublishTimeReader };

const bytes = (text: string) => new TextEncoder().encode(text);

async function streamJsonParses(): Promise<boolean> {
  const names: string[] = [];
  const stream = parser.asStream({ packValues: false, streamValues: true, jsonStreaming: false });
  stream.on('data', (token: { name: string }) => names.push(token.name));
  await new Promise<void>((resolve, reject) => {
    stream.on('end', resolve);
    stream.on('error', reject);
    stream.end('{"a":1}');
  });
  return (
    names.includes('startObject') && typeof bundledModules.createNpmPublishTimeReader === 'function'
  );
}

/** Runs each production dependency once, with no network, secret, or filesystem access. */
export async function selfCheck() {
  const toml = readToml(bytes('a = 1'), SELF_CHECK_TOML_LIMITS);
  const workflow = readWorkflow(
    bytes('jobs:\n  a:\n    steps:\n      - uses: ./local\n'),
    SELF_CHECK_WORKFLOW_LIMITS,
  );
  const license = canonicalLicense('MIT', SELF_CHECK_LICENSE_LIMITS);
  return {
    semver: compareUpstreamVersions('npm', '1.0.0', '1.0.1') === -1,
    pep440: compareUpstreamVersions('uv', '1.0', '1.1') === -1,
    spdx: license.kind === 'known' && license.value === 'MIT',
    toml: toml.kind === 'parsed',
    yaml: workflow.kind === 'parsed',
    streamJson: await streamJsonParses(),
  };
}

export const MAX_EVENT_BYTES = limit('startup.maxEventBytes');

export type StartupDependencies = Readonly<{
  /** The platform fetch; wrapped so only GitHub reads carry the read token. */
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  /** Reads the trusted event file; at most `MAX_EVENT_BYTES`. */
  readEvent: (path: string) => Promise<string>;
  /** Monotonic milliseconds. */
  now: () => number;
  /** Epoch milliseconds. */
  evaluationTime: () => number;
  /** Replaces the model transport; unset uses the platform fetch. */
  model?: PipelineInput['model'];
  /**
   * No production claim backend exists, so the default is a single-attempt in-memory store: a
   * rehearsal cannot own an attempt across runs.
   */
  claims?: ClaimStore;
  /** Replaces the rehearsal sink; it must still be unable to write. */
  sink?: RehearsalSink;
}>;

/**
 * Reads the event file whole into a buffer sized from its own length, one probe byte past it and
 * never past the cap plus that byte, so an ordinary event allocates only its own size. A file over
 * the cap, or one that grew past its stated length while read, fails closed.
 */
export async function readBoundedEvent(path: string): Promise<string> {
  const handle = await fs.open(path, 'r');
  try {
    const { size } = await handle.stat();
    const buffer = Buffer.alloc(Math.min(size, MAX_EVENT_BYTES) + 1);
    let length = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
      if (length > MAX_EVENT_BYTES) throw new Error('event too large');
      if (length === buffer.length) throw new Error('event changed while read');
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, length));
  } finally {
    await handle.close();
  }
}

function platformDependencies(): StartupDependencies {
  return {
    fetch: (url, init) => fetch(url, init),
    readEvent: readBoundedEvent,
    now: () => performance.now(),
    evaluationTime: () => Date.now(),
  };
}

/** The one fixed line for a rehearsal result; no input, error text, or stack is ever echoed. */
function analysisTimingLine(timing: AnalysisTiming): string {
  const durations = timing.callDurationsMs.map((duration) =>
    Math.min(duration, limit('startup.maxReportedDurationMs')),
  );
  if (timing.callsDispatched === 0)
    return `analysis 0 calls, max split depth ${timing.maxSplitDepth}`;
  const label = timing.callsDispatched === 1 ? 'call' : 'calls';
  return `analysis ${timing.callsDispatched} ${label} (${durations.join(', ')} ms), max split depth ${timing.maxSplitDepth}`;
}

function handedOffRehearsalLine(result: Extract<PipelineResult, { kind: 'handed-off' }>): string {
  const recorded = 'dependabot-review: no-write rehearsal recorded';
  if (!result.recorded)
    return 'dependabot-review: no-write rehearsal could not record the handoff; nothing was published.';
  const timing = result.analysisTiming ? `; ${analysisTimingLine(result.analysisTiming)}` : '';
  if (result.handoff.kind !== 'internal-failure') {
    // Only a model-unavailable result states a reason, a fixed literal chosen in trusted code.
    const reason =
      result.outcome === 'model-unavailable' ? ` (${result.modelUnavailableReason})` : '';
    return `${recorded} ${result.outcome}${reason}${timing}; nothing was published.`;
  }
  const detail =
    result.handoff.stage === 'assessment' && result.assessmentFailureReason
      ? ` (${result.assessmentFailureReason})`
      : result.detail
        ? ` (${result.detail.field} ${result.detail.reason})`
        : '';
  return `${recorded} internal-failure at ${result.handoff.stage}${detail}${timing}; nothing was published.`;
}

function rehearsalLine(result: PipelineResult): string {
  const recorded = 'dependabot-review: no-write rehearsal recorded';
  switch (result.kind) {
    case 'failed':
      return `${recorded} internal-failure at ${result.stage}; nothing was published.`;
    case 'handed-off':
      return handedOffRehearsalLine(result);
    case 'skipped':
      return `dependabot-review: event skipped (${result.reason}); nothing was published.`;
    // The rehearsal's test store never writes, so it never returns these; they stay fixed text.
    case 'claim-obsolete':
      return `dependabot-review: claim stopped (obsolete: ${result.cause}); nothing was published.`;
    case 'claim-error':
      return `dependabot-review: claim stopped (${result.error.category} error); nothing was published.`;
    default:
      return `dependabot-review: no publishable handoff (${result.reason}); nothing was published.`;
  }
}

/**
 * Runs one no-write rehearsal of the review pipeline. It reads GitHub and public sources and records
 * the intended publication in a sink that cannot write, so the exit code stays non-zero: no status
 * or comment is ever published, and the run must not be mistaken for a live review. Every message
 * is a fixed string; no input, error text, or stack is echoed.
 */
export async function runStartup(
  writeError: (line: string) => void,
  environment: Readonly<Record<string, string | undefined>> = process.env,
  dependencies: StartupDependencies = platformDependencies(),
): Promise<number> {
  const passed = await selfCheck().then(
    (checks) => Object.values(checks).every(Boolean),
    () => false,
  );
  if (!passed) {
    writeError('dependabot-review: startup self-check failed; no review ran.');
    return SELF_CHECK_EXIT_CODE;
  }
  // One origin for every deadline: the transport and the pipeline both measure from here.
  const jobStartedAt = dependencies.now();
  const runtime = parseRuntime(environment);
  if (!runtime) {
    // When every other input is valid, the job timeout input is the cause: name it, never its
    // value (code review of #494).
    const onlyJobTimeout =
      parseRuntime({
        ...environment,
        'INPUT_JOB-TIMEOUT-MINUTES': undefined,
        INPUT_JOB_TIMEOUT_MINUTES: String(limit(JOB_TIMEOUT_ID)),
      }) !== null;
    writeError(onlyJobTimeout ? RUNTIME_INVALID_LINES.jobTimeout : RUNTIME_INVALID_LINES.runtime);
    return NOT_WIRED_EXIT_CODE;
  }
  // From here on every deadline follows the job timeout input (SPEC-limit-register, Job Timeout
  // Input Amendment J3, #385).
  return withRunLimits(runAtJobTimeout(runtime.jobTimeoutMinutes), () =>
    review(writeError, environment, dependencies, runtime, jobStartedAt),
  );
}

/** The review after startup has parsed its runtime, inside the run register at its job timeout. */
async function review(
  writeError: (line: string) => void,
  environment: Readonly<Record<string, string | undefined>>,
  dependencies: StartupDependencies,
  runtime: Runtime,
  jobStartedAt: number,
): Promise<number> {
  try {
    const eventPath = environment.GITHUB_EVENT_PATH;
    const eventName = environment.GITHUB_EVENT_NAME;
    // The parsed event is held for verification alone, never in a local of this frame (L11, item 11).
    let event: HeldEvent;
    try {
      if (!eventPath || !eventName) throw new Error('no event');
      event = holdEvent(JSON.parse(await dependencies.readEvent(eventPath)));
    } catch {
      writeError('dependabot-review: event unavailable; no review ran.');
      return NOT_WIRED_EXIT_CODE;
    }
    const transport = createGithubTransport({
      token: runtime.githubToken,
      fetch: dependencies.fetch,
      now: dependencies.now,
      startedAt: jobStartedAt,
    });
    const workflow = await resolveWorkflow(runtime, transport);
    if (!workflow) {
      writeError('dependabot-review: workflow could not be verified; no review ran.');
      return NOT_WIRED_EXIT_CODE;
    }
    // The sink is built without the App token, so nothing here can publish.
    const sink = dependencies.sink ?? createRehearsalSink(null);
    if (!sink) throw new Error('sink');
    const claims = dependencies.claims ?? createTestClaimStore();
    const result = await runReview({
      event: holdEvent({
        eventName,
        payload: event.take(),
        expected: { repository: runtime.repository, workflow },
      }),
      repository: runtime.repository,
      llmApiKey: runtime.llmApiKey,
      eventReads: createEventReads(transport, claims),
      watchReads: createWatchReads(transport),
      snapshotReads: createGithubSnapshotReads(transport),
      claims,
      sink,
      githubFetch: authenticatedFetch(runtime.githubToken, dependencies.fetch),
      publicFetch: researchFetchWithToken(runtime.githubToken, dependencies.fetch),
      model: dependencies.model,
      now: dependencies.now,
      jobStartedAt,
      evaluationTime: dependencies.evaluationTime(),
      wallNow: dependencies.evaluationTime,
    });
    writeError(rehearsalLine(result));
  } catch {
    writeError(
      'dependabot-review: no-write rehearsal recorded internal-failure at unclassified; nothing was published.',
    );
  }
  return NOT_WIRED_EXIT_CODE;
}
