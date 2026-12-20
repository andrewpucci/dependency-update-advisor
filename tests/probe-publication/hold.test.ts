import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vite-plus/test';
import { parseSettings } from '../../scripts/probe-publication/hold.js';

const MAIN = fileURLToPath(
  new URL('../../scripts/probe-publication/hold/main.mjs', import.meta.url),
);

type Event = { role: string; event: string; t: number; signal?: string; pid?: number };

/**
 * Runs the hold action's entry as the runner would, through its own relaunch, and collects its
 * lines. `onLine` can signal the parent once a given line appears.
 */
function hold(inputs: Record<string, string>, onLine?: (event: Event, pid: number) => void) {
  const child = spawn(process.execPath, [MAIN], {
    env: {
      PATH: process.env.PATH ?? '',
      ...inputs,
      // A small required heap, so the relaunch runs on any test machine.
      G1_HOLD_REQUIRED_BYTES: String(1_048_576),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const events: Event[] = [];
  let buffer = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    buffer += chunk;
    for (let end = buffer.indexOf('\n'); end !== -1; end = buffer.indexOf('\n')) {
      const text = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      if (!text.startsWith('g1-hold ')) continue;
      const event = JSON.parse(text.slice('g1-hold '.length)) as Event;
      events.push(event);
      onLine?.(event, child.pid!);
    }
  });
  return new Promise<{ code: number | null; events: Event[] }>((resolve) =>
    child.once('exit', (code) =>
      setTimeout(() => {
        // A sentinel left running on purpose is ended here, so no test leaves a process behind.
        const sentinel = events.find((event) => event.role === 'sentinel' && event.pid);
        try {
          if (sentinel?.pid) process.kill(sentinel.pid, 'SIGKILL');
        } catch {
          /* already gone */
        }
        resolve({ code, events });
      }, 50),
    ),
  );
}

test('settings come from the action inputs and must all be positive whole numbers', () => {
  expect(
    parseSettings({
      'INPUT_HOLD-MS': '60000',
      'INPUT_HANDLER-MS': '5000',
      'INPUT_BEAT-MS': '1000',
    }),
  ).toEqual({ holdMs: 60_000, handlerMs: 5_000, beatMs: 1_000 });
  expect(parseSettings({ 'INPUT_HOLD-MS': '60000', 'INPUT_HANDLER-MS': '5000' })).toHaveProperty(
    'error',
  );
  expect(
    parseSettings({ 'INPUT_HOLD-MS': '0', 'INPUT_HANDLER-MS': '5000', 'INPUT_BEAT-MS': '1000' }),
  ).toHaveProperty('error');
});

test('with no signal the relaunched child holds, ends its sentinel, and exits 0', async () => {
  const { code, events } = await hold({
    'INPUT_HOLD-MS': '300',
    'INPUT_HANDLER-MS': '100',
    'INPUT_BEAT-MS': '50',
  });
  expect(code).toBe(0);
  const seen = events.map(({ role, event }) => `${role}:${event}`);
  expect(seen).toContain('parent:start');
  expect(seen).toContain('child:start');
  expect(seen).toContain('sentinel:start');
  expect(seen).toContain('child:done');
  expect(seen).not.toContain('sentinel:end');
  expect(events.some((event) => event.event === 'signal')).toBe(false);
}, 60_000);

test('a signal to the parent alone reaches the child by forwarding and never the sentinel', async () => {
  let signalled = false;
  const { code, events } = await hold(
    { 'INPUT_HOLD-MS': '30000', 'INPUT_HANDLER-MS': '200', 'INPUT_BEAT-MS': '50' },
    (event, pid) => {
      if (!signalled && event.role === 'sentinel' && event.event === 'start') {
        signalled = true;
        process.kill(pid, 'SIGTERM');
      }
    },
  );
  expect(code).toBe(0);
  const signals = events.filter((event) => event.event === 'signal');
  expect(signals.map(({ role, signal }) => `${role}:${signal}`).sort()).toEqual([
    'child:SIGTERM',
    'parent:SIGTERM',
  ]);
  const seen = events.map(({ role, event }) => `${role}:${event}`);
  expect(seen).toContain('child:handler-start');
  expect(seen).toContain('child:handler-end');
  expect(seen).not.toContain('child:done');
  // The handler ran for its full time before the child exited. Node's timers can fire up to 1 ms
  // early against the millisecond `Date.now()` stamps, so a 200 ms handler can read as 199 ms.
  const start = events.find((event) => event.event === 'handler-start')!;
  const end = events.find((event) => event.event === 'handler-end')!;
  expect(end.t - start.t).toBeGreaterThanOrEqual(200 - 1);
}, 60_000);
