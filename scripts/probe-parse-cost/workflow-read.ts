/**
 * One readWorkflow on the densest workflow at limit:w2.actions.maxFileBytes (flow scalars, the
 * shape limit:runner.heapBytesPerWorkflowByte is measured on), for the heap check in
 * src/evidence/actions-yaml.heap.test.ts, which runs it under a --max-old-space-size taken from
 * the register. Usage: workflow-read.ts <baseline|register|composed>. `baseline` loads the modules
 * and prints the heap they hold; `register` reads the densest file with the production limits, so
 * the node cap refuses it after its whole token tree is built; `composed` reads, with the same
 * limits, the most scalars the node cap lets through, its preflight and composition together,
 * padded to the file cap with a comment, so the document is composed and expanded too. Prints the
 * outcome as JSON.
 */
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type * as Collection from '../../src/collection.js';
import type * as ActionsYaml from '../../src/evidence/actions-yaml.js';
import type * as Core from './core.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
// Loaded by path, not by a static import, so Node can run this file directly (see check.ts).
const load = async <T>(file: string): Promise<T> =>
  (await import(pathToFileURL(join(ROOT, file)).href)) as T;
const { W2_EVIDENCE_LIMITS } = await load<typeof Collection>('src/collection.ts');
const { readWorkflow } = await load<typeof ActionsYaml>('src/evidence/actions-yaml.ts');
const core = await load<typeof Core>('scripts/probe-parse-cost/core.ts');

const mode = process.argv[2];
const limits = W2_EVIDENCE_LIMITS.actions;
/** The scalars the node cap admits: each charges a preflight token and a composed node. */
const sequence = (scalars: string[]) => `jobs: {}\nx: [${scalars.join(',')}]\n`;
const overhead = { nodes: 0, aliases: 0, occurrences: 0 };
readWorkflow(new TextEncoder().encode(sequence([])), limits, overhead);
const admitted = Math.floor((limits.maxYamlNodes - overhead.nodes) / 2);
const composedText = sequence(Array<string>(admitted).fill('a'));
const text =
  mode === 'composed'
    ? composedText + '#'.repeat(limits.maxFileBytes - composedText.length - 1) + '\n'
    : core.workflowDocument('nodes', limits.maxFileBytes);
const bytes = new TextEncoder().encode(text);
if (mode === 'baseline') {
  globalThis.gc?.();
  globalThis.gc?.();
  console.log(
    JSON.stringify({ heapUsed: process.memoryUsage().heapUsed, bytes: bytes.byteLength }),
  );
} else if (mode === 'register' || mode === 'composed') {
  const read = readWorkflow(bytes, limits);
  console.log(JSON.stringify({ kind: read.kind, bytes: bytes.byteLength }));
} else {
  throw new Error('usage: workflow-read.ts <baseline|register|composed>');
}
