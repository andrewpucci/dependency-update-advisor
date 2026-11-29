/**
 * One readWorkflow, with the production limits, on a workflow at limit:w2.actions.maxFileBytes,
 * for the parse-peak probe (`npm run probe:parse-cost -- workflow-parse`), which bisects the
 * smallest --max-old-space-size at which it completes, and for the heap check in
 * src/evidence/actions-yaml.heap.test.ts, which runs it under the old space the register implies.
 * Usage: workflow-read.ts <baseline|register <shape>|composed>. `baseline` loads the modules and
 * prints the heap they hold after a full collection, the baseline both subtract; `register` reads
 * the parse-probe shape (WORKFLOW_PARSE_SHAPES in core.ts) as production does, so the node or depth
 * cap refuses a dense file only after its whole token tree is built, and a malformed one is refused
 * at its first error; `dependabot` reads the same shape, behind a `version: 2` line and at
 * limit:dependabot.maxFileBytes, through parseDependabotRoots as the snapshot does; `composed` reads the most scalars the node cap lets through, padded to the
 * file cap with a comment, so the document is composed and expanded too. Prints the outcome as
 * JSON.
 */
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type * as Collection from '../../src/collection.js';
import type * as ActionsYaml from '../../src/evidence/actions-yaml.js';
import type * as DependabotRoots from '../../src/dependabot-roots.js';
import type * as Core from './core.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
// Loaded by path, not by a static import, so Node can run this file directly (see check.ts).
const load = async <T>(file: string): Promise<T> =>
  (await import(pathToFileURL(join(ROOT, file)).href)) as T;
const { W2_EVIDENCE_LIMITS } = await load<typeof Collection>('src/collection.ts');
const { readWorkflow } = await load<typeof ActionsYaml>('src/evidence/actions-yaml.ts');
const { parseDependabotRoots, DEPENDABOT_ROOT_LIMITS } =
  await load<typeof DependabotRoots>('src/dependabot-roots.ts');
const core = await load<typeof Core>('scripts/probe-parse-cost/core.ts');

const [mode, shape] = process.argv.slice(2);
const limits = W2_EVIDENCE_LIMITS.actions;
const USAGE = `usage: workflow-read.ts <baseline|register <shape>|dependabot <shape>|composed>, shape one of ${Object.keys(core.WORKFLOW_PARSE_SHAPES).join('|')}`;
/** The line that makes a parse-probe shape a Dependabot config; its `jobs` key is ignored. */
const VERSION_LINE = 'version: 2\n';

/** The scalars the node cap admits: each charges a preflight token and a composed node. */
function composedText(): string {
  const sequence = (scalars: string[]) => `jobs: {}\nx: [${scalars.join(',')}]\n`;
  const overhead = { nodes: 0, aliases: 0, occurrences: 0 };
  readWorkflow(new TextEncoder().encode(sequence([])), limits, overhead);
  const admitted = Math.floor((limits.maxYamlNodes - overhead.nodes) / 2);
  const text = sequence(Array<string>(admitted).fill('a'));
  return text + '#'.repeat(limits.maxFileBytes - text.length - 1) + '\n';
}

function textFor(): string {
  if (mode === 'composed') return composedText();
  if (shape === undefined || !(shape in core.WORKFLOW_PARSE_SHAPES)) throw new Error(USAGE);
  const form = shape as Core.WorkflowParseShape;
  if (mode === 'register') return core.workflowParseDocument(form, limits.maxFileBytes);
  if (mode === 'dependabot')
    return (
      VERSION_LINE +
      core.workflowParseDocument(form, DEPENDABOT_ROOT_LIMITS.maxFileBytes - VERSION_LINE.length)
    );
  throw new Error(USAGE);
}

if (mode === 'baseline') {
  globalThis.gc?.();
  globalThis.gc?.();
  console.log(JSON.stringify({ heapUsed: process.memoryUsage().heapUsed }));
} else {
  const bytes = new TextEncoder().encode(textFor());
  const read = mode === 'dependabot' ? parseDependabotRoots(bytes) : readWorkflow(bytes, limits);
  console.log(
    JSON.stringify({
      kind: read.kind,
      reason: 'reason' in read ? read.reason : null,
      bytes: bytes.byteLength,
    }),
  );
}
