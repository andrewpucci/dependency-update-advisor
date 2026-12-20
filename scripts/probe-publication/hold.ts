/**
 * The hold probe (docs/specs/SPEC-review-publication.md, Success Criterion 4). It runs as the
 * hold action (hold/action.yml) in a sandbox job with the concurrency group the spec requires,
 * and holds that job the way the reviewer will: a node24 action whose entry relaunches itself
 * through src/relaunch.ts, so the parent forwards SIGINT, SIGTERM, and SIGHUP to the relaunched
 * child exactly as the reviewer's does.
 *
 * Every line it writes is `g1-hold {json}` with the role (`parent`, `child`, or `sentinel`), the
 * event, and the wall-clock time in milliseconds, so the logs of several jobs can be compared:
 *
 * - the child holds for `hold-ms`, writing a heartbeat every `beat-ms`, then ends its sentinel and
 *   exits 0;
 * - on its first signal it keeps running for `handler-ms`, as requirement 9's in-process attempt
 *   will, then exits 0, leaving the sentinel running;
 * - the sentinel is a second process the child starts without forwarding anything to it. It logs
 *   each signal it receives and otherwise ignores them, so a signal there means the runner
 *   signalled the whole process group, and a sentinel still running at the end of the job shows up
 *   in the runner's orphan-process cleanup.
 *
 * Whether the runner kills the relaunched child with the tree shows in the child's heartbeats
 * stopping before `handler-ms` ends, and in the child not being among the orphans the runner
 * cleans up.
 */
import { spawn } from 'node:child_process';
import { exitAs, relaunch, RELAUNCHED_ENV, runnerMemory } from '../../src/relaunch.js';

type Settings = { holdMs: number; handlerMs: number; beatMs: number };
type Env = Readonly<Record<string, string | undefined>>;

const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;

/** The action's inputs, as the runner passes them: `INPUT_` and the input name in capitals. */
export function parseSettings(env: Env): Settings | { error: string } {
  const read = (name: string) => {
    const value = Number(env[`INPUT_${name}`]);
    return Number.isSafeInteger(value) && value > 0 ? value : undefined;
  };
  const holdMs = read('HOLD-MS');
  const handlerMs = read('HANDLER-MS');
  const beatMs = read('BEAT-MS');
  if (holdMs === undefined || handlerMs === undefined || beatMs === undefined)
    return { error: 'needs hold-ms, handler-ms, and beat-ms, each a positive whole number' };
  return { holdMs, handlerMs, beatMs };
}

export const line = (role: string, event: string, extra: Record<string, unknown> = {}): string =>
  `g1-hold ${JSON.stringify({ role, event, t: Date.now(), ...extra })}`;

const write = (text: string) => process.stdout.write(`${text}\n`);

/**
 * The sentinel's source. It gets its settings through the environment, logs each signal and
 * ignores it, beats until it has outlived any hold, and then exits by itself.
 */
const SENTINEL = `
const beat = Number(process.env.G1_HOLD_BEAT_MS);
const life = Number(process.env.G1_HOLD_SENTINEL_MS);
const log = (event, extra = {}) =>
  process.stdout.write('g1-hold ' + JSON.stringify({ role: 'sentinel', event, t: Date.now(), ...extra }) + '\\n');
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => log('signal', { signal }));
log('start', { pid: process.pid, ppid: process.ppid });
const timer = setInterval(() => log('beat'), beat);
setTimeout(() => { clearInterval(timer); log('end'); process.exit(0); }, life);
`;

function runChild(settings: Settings, env: Env): void {
  write(line('child', 'start', { pid: process.pid, ppid: process.ppid }));
  const sentinel = spawn(process.execPath, ['-e', SENTINEL], {
    stdio: 'inherit',
    env: {
      ...env,
      G1_HOLD_BEAT_MS: String(settings.beatMs),
      // Twice the longest the child can run, so the sentinel outlives the job unless killed.
      G1_HOLD_SENTINEL_MS: String((settings.holdMs + settings.handlerMs) * 2),
    },
  });
  const beat = setInterval(() => write(line('child', 'beat')), settings.beatMs);
  const finish = (event: string) => {
    clearInterval(beat);
    clearTimeout(hold);
    write(line('child', event));
    process.exitCode = 0;
  };
  const hold = setTimeout(() => {
    sentinel.kill('SIGKILL');
    finish('done');
  }, settings.holdMs);
  let handling = false;
  for (const signal of SIGNALS)
    process.on(signal, () => {
      write(line('child', 'signal', { signal }));
      if (handling) return;
      handling = true;
      clearTimeout(hold);
      write(line('child', 'handler-start'));
      setTimeout(() => {
        sentinel.unref();
        finish('handler-end');
      }, settings.handlerMs);
    });
}

/**
 * The action's entry: the parent logs the signals it receives and relaunches through the
 * reviewer's own relaunch; the relaunched child holds. G1_HOLD_REQUIRED_BYTES lowers the heap the
 * relaunch requires, for tests on machines smaller than a hosted runner; the sandbox never sets it.
 */
export async function main(env: Env): Promise<void> {
  const settings = parseSettings(env);
  if ('error' in settings) {
    write(line('parent', 'error', { message: settings.error }));
    process.exitCode = 1;
    return;
  }
  if (env[RELAUNCHED_ENV] === undefined) {
    write(line('parent', 'start', { pid: process.pid, ppid: process.ppid }));
    for (const signal of SIGNALS)
      process.on(signal, () => write(line('parent', 'signal', { signal })));
  }
  const required = Number(env.G1_HOLD_REQUIRED_BYTES);
  const launched = await relaunch({
    execPath: process.execPath,
    execArgv: process.execArgv,
    argv: process.argv,
    env: { ...env },
    memory: runnerMemory(),
    ...(Number.isSafeInteger(required) && required > 0 ? { requiredHeapBytes: required } : {}),
  });
  if (launched.kind === 'run') {
    runChild(settings, env);
    return;
  }
  write(
    line('parent', 'exit', launched.kind === 'exited' ? launched : { failed: launched.message }),
  );
  exitAs(launched);
}
