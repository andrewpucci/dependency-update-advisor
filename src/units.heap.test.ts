import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vite-plus/test';
import { BINARY_BYTES } from './format.js';
import {
  buildRegister,
  limit,
  maxRelationshipLimits,
  REGISTER,
  type LimitDefinition,
} from './limits.js';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const HEAP = join(ROOT, 'scripts/measure-heap');
const FLAGS = [
  '--expose-gc',
  '--experimental-transform-types',
  '--no-warnings',
  '--max-semi-space-size=1',
  '--import',
  new URL('../scripts/measure-heap/register.mjs', import.meta.url).href,
];
/** The most scenario members per copy the parity builders reach. */
const MAX_MEMBERS = 196;

function node(args: string[], env: NodeJS.ProcessEnv = {}) {
  const child = spawnSync(process.execPath, [...FLAGS, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, ...env },
    maxBuffer: 16 * BINARY_BYTES.MiB,
  });
  return { ok: child.status === 0, stdout: child.stdout, stderr: child.stderr };
}

test(
  'the largest-expansion packet at the change maximum completes inside the derived expansion reserve',
  { timeout: 600_000 },
  () => {
    // L11 exit D1(b), approved by the maintainer on 2026-11-29: at limit:packet.changesMax the
    // register sets aside limit:runner.unitExpansionHeapBytes beside the packet at
    // limit:runner.heapBytesPerPacketByte. The largest-expansion shape at that count, through
    // validation, revalidation, analysis with a stub model and render, completes in that heap
    // plus the process's own settled heap, and not without the expansion term. The packet is the
    // structural shape: every change npm, its relationship limits at the structural maximum.
    const changes = limit('packet.changesMax');
    const copies = [...Array(changes).keys()]
      .map((i) => i + 1)
      .find((k) => changes % k === 0 && changes / k <= MAX_MEMBERS);
    if (copies === undefined)
      throw new Error(`no expansion packet shape builds ${changes} changes`);
    const members = changes / copies;
    const dir = mkdtempSync(join(tmpdir(), 'expansion-heap-'));
    try {
      const file = join(dir, 'expansion.json');
      const built = node(
        [
          join(HEAP, 'packet.ts'),
          file,
          String(members),
          String(copies),
          'structural',
          // One copy above the default count needs the change cap at its size to collect.
        ],
        {
          HEAP_LIMIT_OVERRIDES: `packet.changes=${Math.max(members + 8, limit('packet.changes'))}`,
        },
      );
      expect(built.ok, built.stderr).toBe(true);
      const shape = JSON.parse(built.stdout) as {
        bytes: number;
        changes: number;
        findings: number;
        expansion: { limits: number };
      };
      expect(shape.changes).toBe(changes);
      expect(shape.expansion.limits).toBe(maxRelationshipLimits(changes));
      // The register at that setting, every other setting at its default.
      const definitions = [...REGISTER.values()].map(({ value, ...entry }): LimitDefinition =>
        entry.basis.kind === 'derived' ? entry : { ...entry, value },
      );
      const at = buildRegister(definitions, new Map([['packet.changes', changes]]));
      const value = (id: string) => at.get(id)?.value ?? Number.NaN;
      const reserve = value('runner.unitExpansionHeapBytes');
      const packet = shape.bytes * value('runner.heapBytesPerPacketByte');
      expect(shape.bytes).toBeLessThanOrEqual(value('packet.bytes'));
      // The finding cap is lifted to the copies' findings, and one wave of calls is made: at 555 changes the sampled peak of one wave was within 0.5% of 32 calls (2026-11-29), and a
      // whole run takes minutes. The warm-up is skipped: this checks completion, not a figure.
      const env = {
        WARMUP: '0',
        HEAP_LIMIT_OVERRIDES: [
          `packet.changes=${changes}`,
          `packet.findings=${Math.max(shape.findings, limit('packet.findings'))}`,
          `analysis.maxCalls=${limit('analysis.maxConcurrentCalls')}`,
        ].join(','),
      };
      const measure = (bytes?: number) =>
        node(
          [
            ...(bytes === undefined
              ? []
              : [`--max-old-space-size=${Math.ceil(bytes / BINARY_BYTES.MiB)}`]),
            join(HEAP, 'measure.ts'),
            file,
          ],
          bytes === undefined ? { ...env, PHASE: 'baseline' } : env,
        );
      const baseline = measure();
      expect(baseline.ok, baseline.stderr).toBe(true);
      const modules = (JSON.parse(baseline.stdout) as { baseHeap: number }).baseHeap;
      const run = measure(modules + packet + reserve);
      expect(run.ok, run.stderr).toBe(true);
      const result = JSON.parse(run.stdout) as {
        calls: number | null;
        kind: string;
        reason: string | null;
      };
      expect(result.calls).toBe(limit('analysis.maxConcurrentCalls'));
      // Above about 400 changes the expansion shape's brief passes the comment and step-summary
      // caps, which the renderer reports as a size gap after building it; this shape's did not at
      // 576 changes (2026-11-29). Either way that render's heap is in the run.
      expect(result.kind === 'incomplete-evidence' || result.reason === 'render-size').toBe(true);
      // The reserve is not slack: without the expansion term the same run runs out of heap.
      expect(measure(modules + packet).ok).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
