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

test(
  'a worst-case workflow at the file cap parses inside the heap the register sets aside',
  { timeout: limit('tests.largeInventoryRenderTimeoutMs') },
  () => {
    // Workflow parse heap, approved by the maintainer on 2026-11-29: the evidence phase holds the
    // larger of the response in flight and one workflow parse at the file cap, and the composed
    // values beside it.
    const baseline = run('baseline').value;
    const modules = Number(baseline?.heapUsed);
    expect(modules).toBeGreaterThan(0);
    const parse =
      limit('runner.actionsParseHeapBytes') +
      limit('evidence.readsInFlight') *
        limit('evidence.envelope.maxResponseBytes') *
        limit('runner.heapBytesPerEvidenceByte');
    expect(parse).toBeGreaterThanOrEqual(
      limit('w2.actions.maxFileBytes') * limit('runner.heapBytesPerWorkflowByte'),
    );
    const bytes = limit('w2.actions.maxFileBytes');
    // With the production limits the depth or node cap refuses the densest files, but only after
    // their token tree is built; the malformed ones are refused at their first error.
    for (const [shape, reason] of [
      ['deep-sequences', 'budget'],
      ['nested-scalars', 'budget'],
      ['scalars', 'budget'],
      ['brackets', 'malformed'],
      ['commas', 'malformed'],
      ['doc-ends', 'malformed'],
    ] as const)
      expect(run(`register ${shape}`, modules + parse), shape).toEqual({
        ok: true,
        value: { kind: 'unavailable', reason, bytes },
      });
    // The most scalars the node cap lets through, padded to the file cap, are composed and
    // expanded too, within the composed allowance beside the parse.
    expect(run('composed', modules + parse + limit('runner.actionsComposedHeapBytes'))).toEqual({
      ok: true,
      value: { kind: 'parsed', reason: null, bytes },
    });
    // The bound is not slack: the response term alone, without the parse term, is too little.
    expect(
      run('register deep-sequences', modules + parse - limit('runner.actionsParseHeapBytes')).ok,
    ).toBe(false);
  },
);
