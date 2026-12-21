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
import { runLiveReview } from './live.js';
import { holdEvent, type HeldEvent } from './pipeline.js';
import { parseLiveRuntime, type LiveRuntime } from './runtime.js';
import { limit, withRunLimits } from './limits.js';
import { JOB_TIMEOUT_ID, runAtJobTimeout } from './budget.js';

/** Distinct from 1, which Node uses when the bundle itself fails to load. */
export const SETUP_FAILURE_EXIT_CODE = EXIT_CODE.setupFailure;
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
  /** The platform fetch; each reader wraps it with its own credential and origin rules. */
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  /** Reads the trusted event file; at most `MAX_EVENT_BYTES`. */
  readEvent: (path: string) => Promise<string>;
  /** Monotonic milliseconds. */
  now: () => number;
  /** Epoch milliseconds, read live. */
  evaluationTime: () => number;
  /**
   * Registers the handler for the cancellation signals the entry process forwards to this
   * relaunched child (G1 requirement 9); unset, it listens on this process.
   */
  onSignal?: (handler: () => void) => void;
  /** Appends to the job's step summary; unset, it appends to `GITHUB_STEP_SUMMARY`. */
  writeStepSummary?: (text: string) => Promise<void>;
  /** Waits before a `confirm` lag re-read; unset, a timer. */
  delay?: (ms: number) => Promise<void>;
}>;

/** The signals the entry process forwards (src/relaunch.ts); only the first starts anything. */
const CANCELLATION_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;

function listenForCancellation(handler: () => void): void {
  for (const signal of CANCELLATION_SIGNALS) process.on(signal, handler);
}

/** Appends to the step summary file; with none named, the write fails and the run records it. */
function stepSummaryWriter(
  environment: Readonly<Record<string, string | undefined>>,
): (text: string) => Promise<void> {
  return async (text) => {
    const path = environment.GITHUB_STEP_SUMMARY;
    if (!path) throw new Error('no step summary');
    await fs.appendFile(path, text, 'utf8');
  };
}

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

/**
 * Starts one live review (G1 Task 15): it checks the bundle, parses the live runtime, and reads the
 * event, then hands everything to the live runner, which claims, reviews, publishes, and maps the
 * result to requirement 14's exit code and line. Every message is a fixed string; no input, error
 * text, or stack is echoed.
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
  const runtime = parseLiveRuntime(environment);
  if (!runtime) {
    // When every other input is valid, the job timeout input is the cause: name it, never its
    // value (code review of #494).
    const onlyJobTimeout =
      parseLiveRuntime({
        ...environment,
        'INPUT_JOB-TIMEOUT-MINUTES': undefined,
        INPUT_JOB_TIMEOUT_MINUTES: String(limit(JOB_TIMEOUT_ID)),
      }) !== null;
    writeError(onlyJobTimeout ? RUNTIME_INVALID_LINES.jobTimeout : RUNTIME_INVALID_LINES.runtime);
    return SETUP_FAILURE_EXIT_CODE;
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
  runtime: LiveRuntime,
  jobStartedAt: number,
): Promise<number> {
  const eventPath = environment.GITHUB_EVENT_PATH;
  const eventName = environment.GITHUB_EVENT_NAME;
  // The parsed event is held for verification alone, never in a local of this frame (L11, item 11).
  let event: HeldEvent;
  try {
    if (!eventPath || !eventName) throw new Error('no event');
    event = holdEvent(JSON.parse(await dependencies.readEvent(eventPath)));
  } catch {
    writeError('dependabot-review: event unavailable; no review ran.');
    return SETUP_FAILURE_EXIT_CODE;
  }
  return runLiveReview({
    runtime,
    event: { name: eventName, payload: event },
    fetch: dependencies.fetch,
    now: dependencies.now,
    jobStartedAt,
    wallNow: dependencies.evaluationTime,
    onSignal: dependencies.onSignal ?? listenForCancellation,
    writeError,
    writeStepSummary: dependencies.writeStepSummary ?? stepSummaryWriter(environment),
    ...(dependencies.delay ? { delay: dependencies.delay } : {}),
  });
}
