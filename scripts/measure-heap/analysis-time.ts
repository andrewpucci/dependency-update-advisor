/**
 * Times the deterministic analysis CPU against the change count (L11, D1(b) time maximum):
 *
 *   npm run measure:analysis-time
 *
 * Each point is one invented packet through validation, revalidation, analysis with a stub model
 * and render (measure.ts), timed over its `assessAndRender` stage after a warm-up, with the change
 * cap at the packet's count, the finding cap above its findings and the call cap high enough that
 * every unit is analysed. Each point runs RUNS times, one process at a time so the runs do not
 * share cores, and the slowest is kept. Two shapes (tests/parity/heap-shapes.ts): `structural`,
 * the all-npm packet whose relationship limits reach the structural maximum, and `expansion`, the
 * largest-expansion shape with the scenario's four other changes. Each shape is fitted as the
 * parse-cost harm fits are (harmFit in
 * scripts/probe-parse-cost/core.ts: the per-change cost at the largest count rounded up to 4
 * significant figures, the exponent rounded up to 2 decimals and to at least 1), and the shape whose
 * time maximum (analysisTimeMaximum in src/limits.ts at limit:analysis.maxAnalysisMs) is the
 * smaller is kept.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type * as Core from '../probe-parse-cost/core.js';
import type * as Limits from '../../src/limits.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const load = async <T>(file: string): Promise<T> =>
  (await import(pathToFileURL(join(ROOT, file)).href)) as T;
const { analysisTimeCurve, analysisTimeMaximum, limit } =
  await load<typeof Limits>('src/limits.ts');
const { harmFit } = await load<typeof Core>('scripts/probe-parse-cost/core.ts');

const HERE = join(ROOT, 'scripts/measure-heap');
const FLAGS = [
  '--max-semi-space-size=1',
  '--expose-gc',
  '--experimental-transform-types',
  '--no-warnings',
  '--import',
  pathToFileURL(join(HERE, 'register.mjs')).href,
];
const RUNS = Number('3');
/**
 * Members per copy and copies, as `<members>x<copies>`: the structural shape has no other changes,
 * the expansion shape the scenario's four.
 */
const SERIES = {
  structural: ['128x1', '196x1', '128x2', '192x2', '192x3'],
  expansion: ['124x1', '188x1', '124x2', '177x3', '188x3'],
};
/** Room for the scenario's other changes when one copy is collected. */
const COLLECT_ROOM = Number('8');

const node = (args: string[], env: NodeJS.ProcessEnv = {}) =>
  execFileSync(process.execPath, [...FLAGS, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });

/** The slowest of RUNS timed runs of one packet, in ms, with its change count. */
function timed(dir: string, shape: string, members: number, copies: number) {
  const file = join(dir, `${shape}-${members}-${copies}.json`);
  const room = { HEAP_LIMIT_OVERRIDES: `packet.changes=${members + COLLECT_ROOM}` };
  const built = JSON.parse(
    node([join(HERE, 'packet.ts'), file, String(members), String(copies), shape], room),
  ) as { changes: number; findings: number; expansion: { limits: number } };
  const env = {
    HEAP_LIMIT_OVERRIDES: [
      `packet.changes=${built.changes}`,
      `packet.findings=${Math.max(built.findings, limit('packet.findings'))}`,
      `analysis.maxCalls=${Math.max(2 * built.changes, limit('analysis.maxCalls'))}`,
    ].join(','),
  };
  const ms = Array.from({ length: RUNS }, () => {
    const out = JSON.parse(
      node([join(HERE, 'measure.ts'), file], env)
        .trim()
        .split('\n')
        .at(-1)!,
    );
    if (out.calls === null) throw new Error(`${file} stopped before analysis: ${out.kind}`);
    return Math.round(out.ms.assessAndRender as number);
  });
  const row = { shape, changes: built.changes, limits: built.expansion.limits, ms };
  console.error(JSON.stringify(row));
  return { ...row, slowestMs: Math.max(...ms) };
}

const dir = mkdtempSync(join(tmpdir(), 'analysis-time-'));
try {
  const fits = Object.entries(SERIES).map(([shape, points]) => {
    const rows = points.map((point) => {
      const [members = 0, copies = 1] = point.split('x').map(Number);
      return timed(dir, shape, members, copies);
    });
    const fit = harmFit(
      rows.map((row) => row.changes),
      rows.map((row) => row.slowestMs),
      limit('evidence.envelope.totalTimeoutMs'),
    );
    const time = [limit('analysis.maxAnalysisMs'), fit.msPerUnit, fit.count, fit.exponent] as const;
    const maximum = analysisTimeMaximum(...time);
    const curve = analysisTimeCurve(...time);
    return {
      shape,
      rows,
      msPerChange: fit.msPerUnit,
      count: fit.count,
      exponent: fit.exponent,
      fitted: fit.fitted,
      maximum,
      curve,
    };
  });
  // The shape whose time maximum is the smaller binds; at a tie (both capped at the largest
  // count timed), the one whose uncapped curve is the smaller.
  const binding = fits.reduce((a, b) =>
    b.maximum < a.maximum || (b.maximum === a.maximum && b.curve < a.curve) ? b : a,
  );
  console.log(JSON.stringify({ node: process.version, fits, binding: binding.shape }, null, 2));
} finally {
  rmSync(dir, { recursive: true, force: true });
}
