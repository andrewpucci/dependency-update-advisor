import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vite-plus/test';
import { BINARY_BYTES } from '../format.js';
import { limit } from '../limits.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const FLAGS = [
  '--expose-gc',
  '--experimental-transform-types',
  '--no-warnings',
  '--max-semi-space-size=1',
  '--import',
  new URL('../../scripts/measure-heap/register.mjs', import.meta.url).href,
];
const SCRIPT = fileURLToPath(
  new URL('../../scripts/probe-parse-cost/workflow-read.ts', import.meta.url),
);

/** Runs `workflow-read.ts <mode>` (its words split on spaces) under an old generation of `oldSpaceBytes` (rounded up to whole MiB). */
function run(mode: string, oldSpaceBytes?: number) {
  const space =
    oldSpaceBytes === undefined
      ? []
      : [`--max-old-space-size=${Math.ceil(oldSpaceBytes / BINARY_BYTES.MiB)}`];
  const child = spawnSync(process.execPath, [...space, ...FLAGS, SCRIPT, ...mode.split(' ')], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  return {
    ok: child.status === 0,
    value:
      child.status === 0 ? (JSON.parse(child.stdout) as Record<string, number | string>) : null,
  };
}

const TIMEOUT = { timeout: limit('tests.largeInventoryRenderTimeoutMs') };
const BYTES = limit('w2.actions.maxFileBytes');

/**
 * The heap a workflow read may use (workflow parse heap, approved by the maintainer on
 * 2026-11-29): the evidence phase holds the larger of the response in flight and one workflow
 * parse at the file cap, and the composed values beside it. Each case is its own test, since each
 * spawns a child that builds a full token tree.
 */
function grant() {
  const modules = Number(run('baseline').value?.heapUsed);
  expect(modules).toBeGreaterThan(0);
  const parse =
    limit('runner.actionsParseHeapBytes') +
    limit('evidence.readsInFlight') *
      limit('evidence.envelope.maxResponseBytes') *
      limit('runner.heapBytesPerEvidenceByte');
  return { modules, parse };
}

test('the parse reserve covers the measured rate at the file cap', () => {
  expect(grant().parse).toBeGreaterThanOrEqual(BYTES * limit('runner.heapBytesPerWorkflowByte'));
});

// With the production limits the depth or node cap refuses the densest files, but only after
// their token tree is built; the malformed ones are refused at their first error.
test.each([
  ['deep-sequences', 'budget'],
  ['nested-scalars', 'budget'],
  ['scalars', 'budget'],
  ['brackets', 'malformed'],
  ['commas', 'malformed'],
  ['doc-ends', 'malformed'],
] as const)(
  'a worst-case %s workflow at the file cap is read inside the parse reserve',
  (shape, reason) => {
    const { modules, parse } = grant();
    expect(run(`register ${shape}`, modules + parse)).toEqual({
      ok: true,
      value: { kind: 'unavailable', reason, bytes: BYTES },
    });
  },
  TIMEOUT.timeout,
);

test(
  'the most scalars the node cap admits are composed inside the composed allowance',
  TIMEOUT,
  () => {
    const { modules, parse } = grant();
    expect(run('composed', modules + parse + limit('runner.actionsComposedHeapBytes'))).toEqual({
      ok: true,
      value: { kind: 'parsed', reason: null, bytes: BYTES },
    });
  },
);

test('the response term alone, without the parse term, is too little', TIMEOUT, () => {
  const { modules, parse } = grant();
  expect(
    run('register deep-sequences', modules + parse - limit('runner.actionsParseHeapBytes')).ok,
  ).toBe(false);
});
