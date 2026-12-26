import {
  Composer,
  Parser,
  isAlias,
  isMap,
  isNode,
  isScalar,
  isSeq,
  type Node,
  type Pair,
} from 'yaml';
import type { EvidenceReason } from '../schema.js';
import { limit } from '../limits.js';

export type YamlLimits = {
  maxFileBytes: number;
  maxYamlNodes: number;
  maxYamlDepth: number;
  maxAliasExpansions: number;
  maxOccurrences: number;
  /**
   * When set, the cumulative UTF-8 JSON bytes of the jobs, steps and gaps extraction holds, across
   * every workflow sharing the budget (L11 exit D8(a)): the in-flight state is charged as it
   * grows, not only once the inventory is assembled.
   */
  maxHeldBytes?: number;
};
export type YamlBudget = { nodes: number; aliases: number; occurrences: number; held?: number };
export type WorkflowUse =
  | { kind: 'external'; action: string; ref: string; refKind: 'sha' | 'unknown' }
  /** `./path` or `$/path`, as written: both name this path in the workflow's own repository. */
  | { kind: 'local'; path: string }
  | { kind: 'unsupported' };
export type WorkflowStep = { id: string | null; use: WorkflowUse | null };
export type WorkflowJob = {
  jobId: string;
  steps: WorkflowStep[] | null;
  use: WorkflowUse | null;
};
export type YamlGap = { jobId: string | null; stepIndex: number | null; reason: EvidenceReason };
export type WorkflowRead =
  | { kind: 'unavailable'; reason: EvidenceReason }
  | { kind: 'parsed'; jobs: WorkflowJob[]; gaps: YamlGap[] };

export class YamlFailure extends Error {
  constructor(readonly reason: EvidenceReason) {
    super(reason);
  }
}
function need(value: unknown, reason: EvidenceReason = 'malformed'): asserts value {
  if (!value) throw new YamlFailure(reason);
}
export function safeIdentity(value: unknown, units = limit('packet.idCodeUnits')): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= units &&
    Buffer.byteLength(value) <= limit('packet.identityBytes') &&
    !/[\p{Cc}\p{Cs}]/u.test(value)
  );
}
function debit(budget: YamlBudget, key: 'nodes' | 'aliases' | 'occurrences', limit: number) {
  need(budget[key] < limit, 'budget');
  budget[key]++;
}

const COLLECTION_TOKENS = new Set(['block-map', 'block-seq', 'flow-collection']);
// Only structure is charged; whitespace, comments, indicators and other punctuation are free.
const STRUCTURAL_TOKENS = new Set([
  ...COLLECTION_TOKENS,
  'scalar',
  'single-quoted-scalar',
  'double-quoted-scalar',
  'block-scalar',
  'alias',
]);

// CST inspection precedes the library's recursive composition; aliases are still unexpanded.
export function preflight(value: unknown, limits: YamlLimits, budget: YamlBudget) {
  const stack = [{ value, depth: 0 }];
  while (stack.length) {
    const { value: item, depth } = stack.pop()!;
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const collection = COLLECTION_TOKENS.has(r.type as string);
    const next = depth + Number(collection);
    need(next <= limits.maxYamlDepth, 'budget');
    if (STRUCTURAL_TOKENS.has(r.type as string)) debit(budget, 'nodes', limits.maxYamlNodes);
    if (r.type === 'tag')
      need(
        ['!!str', '!!int', '!!float', '!!bool', '!!null', '!!map', '!!seq'].includes(
          r.source as string,
        ),
        'unsupported',
      );
    if (r.type === 'directive') need(r.source === '%YAML 1.2', 'unsupported');
    const children = Object.values(r).flatMap((child) =>
      Array.isArray(child) ? child.toReversed() : [child],
    );
    for (const child of children) stack.push({ value: child, depth: next });
  }
}

function children(node: Node): Node[] {
  if (isSeq(node)) return node.items.filter((n): n is Node => n !== null);
  if (!isMap(node)) return [];
  return node.items.flatMap((p) => [p.key, p.value].filter((n): n is Node => n !== null));
}
function aliases(root: Node) {
  const anchors = new Map<string, Node>();
  const targets = new Map<Node, Node>();
  const pending = [root];
  while (pending.length) {
    const node = pending.pop()!;
    if (isAlias(node)) {
      const target = anchors.get(node.source);
      need(target);
      targets.set(node, target);
    } else {
      if (node.anchor) anchors.set(node.anchor, node);
      const list = children(node);
      for (let i = list.length - 1; i >= 0; i--) pending.push(list[i]);
    }
  }
  return targets;
}

type Value = string | number | boolean | null | Map<string, Value> | Value[];
type Entry = { node: Node | null; depth: number; assign: (v: Value) => void };
type Frame = Entry | { leave: Node };
/**
 * How strictly `expand` reads map keys. Workflow files refuse a key that is not a string and any
 * merge key. A lenient reader, which looks up only the keys it knows, skips a non-string key and a
 * literal `<<` key as plain data, as YAML's own toJS did, and still refuses a merge through an
 * alias as unsupported.
 */
export type ExpandOptions = Readonly<{ lenientKeys?: boolean }>;

function keyOf(pair: Pair, options: ExpandOptions): string | undefined {
  const key = isScalar(pair.key) ? pair.key.value : undefined;
  if (options.lenientKeys === true) {
    if (typeof key !== 'string') return undefined;
    if (key !== '<<') return key;
    need(!isAlias(pair.value), 'unsupported');
    return undefined;
  }
  need(typeof key === 'string');
  need(key !== '<<', 'unsupported');
  return key;
}

function queueCollection(node: Node, frame: Entry, stack: Frame[], options: ExpandOptions) {
  const depth = frame.depth + 1;
  if (isSeq(node)) {
    const out: Value[] = [];
    frame.assign(out);
    for (let i = node.items.length - 1; i >= 0; i--) {
      const child = node.items[i];
      need(child === null || isNode(child));
      stack.push({
        node: child,
        depth,
        assign: (v) => {
          out[i] = v;
        },
      });
    }
  } else {
    need(isMap(node));
    const out = new Map<string, Value>();
    frame.assign(out);
    for (let i = node.items.length - 1; i >= 0; i--) {
      const pair = node.items[i];
      const key = keyOf(pair, options);
      if (key === undefined) continue;
      need(pair.value === null || isNode(pair.value));
      stack.push({
        node: pair.value,
        depth,
        assign: (v) => {
          out.set(key, v);
        },
      });
    }
  }
}
/**
 * Composes a parsed document into plain values, expanding each alias against
 * `limits.maxAliasExpansions` and charging every composed node to the node budget; map keys are
 * read as `options` says.
 */
export function expand(
  root: Node,
  limits: YamlLimits,
  budget: YamlBudget,
  options: ExpandOptions = {},
): Value {
  const targets = aliases(root),
    active = new Set<Node>();
  let result: Value = null;
  const stack: Frame[] = [
    {
      node: root,
      depth: 0,
      assign: (v) => {
        result = v;
      },
    },
  ];
  while (stack.length) {
    const frame = stack.pop()!;
    if ('leave' in frame) {
      active.delete(frame.leave);
      continue;
    }
    const { node, depth, assign } = frame;
    if (!node) {
      assign(null);
      continue;
    }
    debit(budget, 'nodes', limits.maxYamlNodes);
    need(!active.has(node), 'unsupported');
    if (isAlias(node)) {
      debit(budget, 'aliases', limits.maxAliasExpansions);
      stack.push({ node: targets.get(node)!, depth, assign });
    } else if (isScalar(node)) {
      need(node.value === null || ['string', 'number', 'boolean'].includes(typeof node.value));
      assign(node.value as Value);
    } else {
      need(depth < limits.maxYamlDepth, 'budget');
      active.add(node);
      stack.push({ leave: node });
      queueCollection(node, frame, stack, options);
    }
  }
  return result;
}

function use(value: Value, budget: YamlBudget, limits: YamlLimits): WorkflowUse {
  debit(budget, 'occurrences', limits.maxOccurrences);
  need(typeof value === 'string');
  // The byte bound inside safeIdentity binds first (a string never has more UTF-16 units than
  // UTF-8 bytes), so it is also the code-unit bound; the default would be the 256-unit id cap.
  need(safeIdentity(value, limit('packet.identityBytes')));
  need(!value.includes('${{') && !value.startsWith('docker:'), 'unsupported');
  if (value.startsWith('./') || value.startsWith('$/')) {
    // GitHub says a `$/` reference must not carry a ref; `./` keeps allowing an `@` in its path.
    need(value.startsWith('./') || !value.includes('@'));
    need(
      value
        .slice(2)
        .split('/')
        .every((s) => s && s !== '.' && s !== '..' && !/[\\:]/u.test(s)),
    );
    return { kind: 'local', path: value };
  }
  const at = value.indexOf('@');
  need(at > 0 && at < value.length - 1);
  const action = value.slice(0, at),
    ref = value.slice(at + 1);
  need(safeIdentity(action) && safeIdentity(ref, limit('packet.identityBytes')));
  need(/^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/u.test(action));
  need(action.split('/').every((s) => s !== '.' && s !== '..'));
  need(!/[\s\\]|[?&](?:token|key|password|secret|auth)=/iu.test(ref));
  return {
    kind: 'external',
    action,
    ref,
    refKind: /^[a-f\d]{40}$/iu.test(ref) ? 'sha' : 'unknown',
  };
}
type Extraction = { budget: YamlBudget; limits: YamlLimits; gaps: YamlGap[] };
/**
 * Charges one value extraction keeps to the held-bytes budget: its JSON bytes and one separator,
 * so the sum bounds the JSON of the arrays that hold it. Throws budget past the cap.
 */
function hold(state: Extraction, value: unknown) {
  const max = state.limits.maxHeldBytes;
  if (max === undefined) return;
  const held = (state.budget.held ?? 0) + Buffer.byteLength(JSON.stringify(value)) + 1;
  need(held <= max, 'budget');
  state.budget.held = held;
}
function addGap(state: Extraction, gap: YamlGap) {
  hold(state, gap);
  state.gaps.push(gap);
}
function readUse(
  raw: Value,
  jobId: string,
  stepIndex: number | null,
  state: Extraction,
): WorkflowUse {
  try {
    return use(raw, state.budget, state.limits);
  } catch (e) {
    if (e instanceof YamlFailure && e.reason === 'budget') throw e;
    addGap(state, {
      jobId,
      stepIndex,
      reason: e instanceof YamlFailure ? e.reason : 'malformed',
    });
    return { kind: 'unsupported' };
  }
}
function held<T>(state: Extraction, value: T): T {
  hold(state, value);
  return value;
}
function readStep(step: Value, jobId: string, stepIndex: number, state: Extraction): WorkflowStep {
  if (!(step instanceof Map)) {
    addGap(state, { jobId, stepIndex, reason: 'malformed' });
    return held(state, { id: null, use: { kind: 'unsupported' } });
  }
  const id = step.get('id');
  if (id !== undefined && !safeIdentity(id))
    addGap(state, { jobId, stepIndex, reason: 'malformed' });
  return held(state, {
    id: safeIdentity(id) ? id : null,
    use: step.has('uses') ? readUse(step.get('uses')!, jobId, stepIndex, state) : null,
  });
}
function readJob(jobId: string, raw: Value, state: Extraction): WorkflowJob | null {
  if (!safeIdentity(jobId) || !(raw instanceof Map)) {
    addGap(state, {
      jobId: safeIdentity(jobId) ? jobId : null,
      stepIndex: null,
      reason: 'malformed',
    });
    return null;
  }
  const job: WorkflowJob = { jobId, steps: null, use: null };
  if (raw.has('uses')) job.use = readUse(raw.get('uses')!, jobId, null, state);
  if (raw.has('steps')) {
    const steps = raw.get('steps');
    if (!Array.isArray(steps) || job.use)
      addGap(state, { jobId, stepIndex: null, reason: 'malformed' });
    else job.steps = steps.map((step, i) => readStep(step, jobId, i, state));
  } else if (!job.use) addGap(state, { jobId, stepIndex: null, reason: 'malformed' });
  // The job is charged without its steps, which were charged one by one.
  hold(state, { ...job, steps: job.steps ? [] : null });
  return job;
}
function extract(
  value: Value,
  budget: YamlBudget,
  limits: YamlLimits,
): Extract<WorkflowRead, { kind: 'parsed' }> {
  need(value instanceof Map);
  const rawJobs = value.get('jobs');
  need(rawJobs instanceof Map);
  const jobs: WorkflowJob[] = [],
    gaps: YamlGap[] = [];
  for (const [jobId, raw] of [...rawJobs].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const job = readJob(jobId, raw, { budget, limits, gaps });
    if (job) jobs.push(job);
  }
  return { kind: 'parsed', jobs, gaps };
}

/**
 * Makes `composer` throw malformed at the first error it reports, and only record that it warned.
 * Its own handler builds an error object per problem, and malformed text whose tokens preflight
 * does not charge (a run of commas in a flow sequence) can hold one a byte; the first error already
 * makes the read malformed, and a warning unsupported unless an error follows, so neither outcome
 * changes. The handler is the composer's own instance field (yaml 2.9), which is private in its
 * types; src/evidence/actions-yaml.test.ts checks that it is still called.
 *
 * Three composer paths in yaml 2.9.1 push an error directly, without the handler: a top-level
 * `error` token, a `doc-end` with no document before it, and a token type the composer does not
 * know. Each would make one error object per top-level token. Both readers refuse the first two
 * before composing. yaml 2.9.1's parser emits a `document` before every `doc-end` and no other
 * token type, so neither the orphan nor the unknown type reaches the composer today, and the read
 * would still end malformed through the composer's errors. A yaml upgrade must re-check these
 * paths (dist/compose/composer.js, `next`) and any new ones.
 */
export function stopAtFirstError(composer: Composer): { value: boolean } {
  const warned = { value: false };
  const handler = (_source: unknown, _code: string, _message: string, warning?: boolean) => {
    need(warning === true);
    warned.value = true;
  };
  // Fails closed if a yaml release drops the field: every read would be malformed, not unbounded.
  need('onError' in composer);
  Object.assign(composer, { onError: handler });
  return warned;
}

/** Parses bounded immutable bytes only; caller owns cumulative budget across revisions/files. */
export function readWorkflow(
  bytes: Uint8Array,
  limits: YamlLimits,
  budget: YamlBudget = { nodes: 0, aliases: 0, occurrences: 0 },
): WorkflowRead {
  // A refused read keeps nothing, so what it held is released; the counts stay charged.
  const held = budget.held;
  try {
    need(bytes.byteLength <= limits.maxFileBytes, 'budget');
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const tokens = [];
    let documentTokens = 0;
    for (const token of new Parser().parse(text)) {
      // Only one document is accepted, so stop before inspecting or composing a second. A parse
      // error is malformed, as the composer would report it; refusing it here keeps a run of error
      // tokens, which preflight does not charge, from reaching the composer one error object each.
      need(token.type !== 'error');
      // A document end with no document before it is malformed too: the composer would push an
      // error object for it without the handler (see stopAtFirstError).
      need(token.type !== 'doc-end' || documentTokens === 1);
      if (token.type === 'document') need(++documentTokens === 1);
      preflight(token, limits, budget);
      tokens.push(token);
    }
    const composer = new Composer({
      version: '1.2',
      schema: 'core',
      strict: true,
      stringKeys: true,
      uniqueKeys: true,
      merge: false,
      resolveKnownTags: false,
      prettyErrors: false,
      logLevel: 'silent',
    });
    const warned = stopAtFirstError(composer);
    const docs = [...composer.compose(tokens)];
    need(docs.length === 1 && docs[0].errors.length === 0);
    need(!warned.value && docs[0].warnings.length === 0, 'unsupported');
    need(docs[0].contents);
    return extract(expand(docs[0].contents, limits, budget), budget, limits);
  } catch (e) {
    if (held === undefined) delete budget.held;
    else budget.held = held;
    return { kind: 'unavailable', reason: e instanceof YamlFailure ? e.reason : 'malformed' };
  }
}
