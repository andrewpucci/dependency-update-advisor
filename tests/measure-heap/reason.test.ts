import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect, test } from 'vite-plus/test';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const FLAGS = [
  '--expose-gc',
  '--experimental-transform-types',
  '--no-warnings',
  '--import',
  new URL('../../scripts/measure-heap/register.mjs', import.meta.url).href,
];
/** Each script takes about a second; this allows for a loaded machine. */
const SLOW = 60_000;

function script(name: string, args: string[], env: NodeJS.ProcessEnv = {}) {
  const child = spawnSync(
    process.execPath,
    [...FLAGS, join(ROOT, 'scripts/measure-heap', name), ...args],
    { cwd: ROOT, encoding: 'utf8', env: { ...process.env, ...env } },
  );
  expect(child.status, child.stderr).toBe(0);
  return JSON.parse(child.stdout);
}

let directory: string;
let packet: string;
beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), 'heap-reason-'));
  packet = join(directory, 'packet.json');
  script('packet.ts', [packet, '2', '1', 'structural']);
}, SLOW);
afterAll(() => rmSync(directory, { recursive: true, force: true }));

// Printing null is valid for a result with no reason, so the type checker cannot catch a script that
// always prints it.
test('prints why a measured review has no model verdict', { timeout: SLOW }, () => {
  // Every reply is an unusable body of exactly this many bytes, kept small so the run is quick.
  const measured = script('measure.ts', [packet], {
    WARMUP: '0',
    RESP: 'flat',
    HEAP_LIMIT_OVERRIDES: 'analysis.responseBytes=65536',
  });
  expect(measured).toMatchObject({ kind: 'model-unavailable', reason: 'budget', calls: 0 });
});

test('prints no reason for a measured review that has none', { timeout: SLOW }, () => {
  const measured = script('measure.ts', [packet], { WARMUP: '0' });
  expect(measured).toMatchObject({ kind: 'incomplete-evidence', reason: null });
  expect(measured.calls).toBeGreaterThan(0);
});
