import { expect, test, vi } from 'vite-plus/test';
import { Composer, Parser } from 'yaml';
import {
  preflight,
  readWorkflow,
  stopAtFirstError,
  YamlFailure,
  type YamlBudget,
  type YamlLimits,
} from './actions-yaml.js';
import { limit } from '../limits.js';

const limits: YamlLimits = {
  maxFileBytes: 100_000,
  maxYamlNodes: 10_000,
  maxYamlDepth: 32,
  maxAliasExpansions: 100,
  maxOccurrences: 100,
};
function read(yaml: string, overrides: Partial<YamlLimits> = {}) {
  return readWorkflow(new TextEncoder().encode(yaml), { ...limits, ...overrides });
}
const ordinary = `on: [push]
jobs:
  build:
    steps:
      - run: echo uses:example/ignored@v1
      - id: setup
        uses: example/action/subpath@v2 # v9 is not the ref
  reuse:
    uses: example/repo/.github/workflows/build.yml@main
`;

test('reads exact step and job occurrences without comments or run bodies', () => {
  const result = read(ordinary);
  expect(result).toMatchObject({
    kind: 'parsed',
    gaps: [],
    jobs: [
      {
        jobId: 'build',
        steps: [
          { id: null, use: null },
          {
            id: 'setup',
            use: {
              kind: 'external',
              action: 'example/action/subpath',
              ref: 'v2',
              refKind: 'unknown',
            },
          },
        ],
      },
      {
        jobId: 'reuse',
        steps: null,
        use: { kind: 'external', action: 'example/repo/.github/workflows/build.yml', ref: 'main' },
      },
    ],
  });
  expect(JSON.stringify(result)).not.toContain('ignored');
  expect(JSON.stringify(result)).not.toContain('v9');
});

test('expands anchored jobs, steps and refs into independent consuming locations', () => {
  const result = read(`jobs:
  a: &job
    steps:
      - &step
        uses: &ref example/action@v1
      - *step
      - uses: *ref
  b: *job
`);
  expect(result.kind).toBe('parsed');
  if (result.kind !== 'parsed') throw new Error('expected parsed');
  expect(result.jobs.map((j) => [j.jobId, j.steps?.length])).toEqual([
    ['a', 3],
    ['b', 3],
  ]);
  expect(result.gaps).toEqual([]);
  expect(read(`jobs: { a: &a { steps: *a } }`)).toEqual({
    kind: 'unavailable',
    reason: 'unsupported',
  });
  expect(read(`jobs: { a: &a { steps: [] }, b: *a }`, { maxAliasExpansions: 1 }).kind).toBe(
    'parsed',
  );
  expect(read(`jobs: { a: &a { steps: [] }, b: *a, c: *a }`, { maxAliasExpansions: 1 })).toEqual({
    kind: 'unavailable',
    reason: 'budget',
  });
});

test.each([
  ['jobs: [', 'malformed'],
  ['jobs: {}\njobs: {}', 'malformed'],
  ['jobs: {}\n---\njobs: {}', 'malformed'],
  ['jobs: !custom {}', 'unsupported'],
  ['%YAML 1.1\n---\njobs: {}', 'unsupported'],
  ['jobs: { a: { <<: { steps: [] } } }', 'unsupported'],
  ['jobs: { [a, b]: {} }', 'malformed'],
] as const)('rejects unsafe or malformed documents with fixed diagnostics: %s', (yaml, reason) => {
  expect(read(yaml)).toEqual({ kind: 'unavailable', reason });
});

// `budget` or `unsupported` would mean the second document was inspected; a compose call means it was composed.
test.each([
  ['an over-budget', `---\nx: [${'1,'.repeat(limits.maxYamlNodes)}]\n`],
  ['an empty', '---\n'],
  ['a tagged', '--- !custom\n'],
])('rejects %s second document before inspecting or composing it', (_label, second) => {
  const compose = vi.spyOn(Composer.prototype, 'compose');
  try {
    expect(read(`jobs: {}\n${second}`)).toEqual({ kind: 'unavailable', reason: 'malformed' });
    expect(compose).not.toHaveBeenCalled();
  } finally {
    compose.mockRestore();
  }
});

test('refuses a parse error as malformed at its first error token, before composing', () => {
  const text = `jobs: {}\nx: [a]\n${']'.repeat(limits.maxFileBytes / 2)}\n`;
  const tokens = [...new Parser().parse(text)];
  // A run of stray brackets is one top-level error token a byte, which preflight does not charge.
  expect(tokens.filter((token) => token.type === 'error').length).toBeGreaterThan(
    limits.maxFileBytes / 4,
  );
  const compose = vi.spyOn(Composer.prototype, 'compose');
  const next = vi.spyOn(Parser.prototype, 'next');
  try {
    expect(read(text)).toEqual({ kind: 'unavailable', reason: 'malformed' });
    expect(compose).not.toHaveBeenCalled();
    // The parse stops at the first error, far short of the bracket run.
    expect(next.mock.calls.length).toBeLessThan(limits.maxFileBytes / 4);
  } finally {
    compose.mockRestore();
    next.mockRestore();
  }
  // The same malformed input, one error token, is refused with the category it had before.
  expect(read('jobs: {}\nx: [a]\n]\n')).toEqual({ kind: 'unavailable', reason: 'malformed' });
});

test('refuses a run of document ends at the file cap as malformed, before composing', () => {
  const text = `jobs: {}\n${'...\n'.repeat((limits.maxFileBytes - 9) / 4)}`;
  expect(text.length).toBeLessThanOrEqual(limits.maxFileBytes);
  const compose = vi.spyOn(Composer.prototype, 'compose');
  const next = vi.spyOn(Parser.prototype, 'next');
  try {
    expect(read(text)).toEqual({ kind: 'unavailable', reason: 'malformed' });
    expect(compose).not.toHaveBeenCalled();
    // The second `...` starts a second document, refused before the run is parsed further.
    expect(next.mock.calls.length).toBeLessThan(limits.maxFileBytes / 4);
  } finally {
    compose.mockRestore();
    next.mockRestore();
  }
});

test('refuses a document end with no document before it, before composing', () => {
  // yaml 2.9.1 never emits one, but the composer would report it without its error handler.
  const orphan = { type: 'doc-end', offset: 0, source: '...' } as const;
  const parse = vi.spyOn(Parser.prototype, 'parse').mockImplementation(function* () {
    yield orphan as never;
  });
  const compose = vi.spyOn(Composer.prototype, 'compose');
  try {
    expect(read('...\n')).toEqual({ kind: 'unavailable', reason: 'malformed' });
    expect(compose).not.toHaveBeenCalled();
  } finally {
    parse.mockRestore();
    compose.mockRestore();
  }
  expect(read('jobs: {}\n...\n')).toMatchObject({ kind: 'parsed' });
});

test('stops composing at the first composer error and keeps no warning objects', () => {
  // Each comma past the first in a flow sequence is a composer error, with no error token and no
  // charged node, so composition must stop at the first one.
  const commas = `jobs: {}\nx: [a${','.repeat(limits.maxFileBytes / 2)}a]\n`;
  expect(read(commas)).toEqual({ kind: 'unavailable', reason: 'malformed' });
  const composer = new Composer();
  const warned = stopAtFirstError(composer);
  expect(() => [...composer.compose(new Parser().parse(commas))]).toThrow(YamlFailure);
  expect(warned.value).toBe(false);
  // Warnings still refuse as unsupported, an error after them as malformed, and none is kept.
  const ambiguous = `jobs: {}\nx: &a a\ny: [${'*a:,'.repeat(1000)}*a:]\n`;
  expect(read(ambiguous)).toEqual({ kind: 'unavailable', reason: 'unsupported' });
  expect(read(`${ambiguous}z: [a,,a]\n`)).toEqual({ kind: 'unavailable', reason: 'malformed' });
  const quiet = new Composer();
  const flag = stopAtFirstError(quiet);
  const [doc] = [...quiet.compose(new Parser().parse(ambiguous))];
  expect(flag.value).toBe(true);
  expect(doc.warnings).toEqual([]);
});

test('keeps independent jobs after an unsupported semantic use without retaining its text', () => {
  const result = read(`jobs:
  good:
    steps:
      - uses: example/action@${'A'.repeat(40)}
      - uses: ./local
  bad:
    steps:
      - uses: docker://secret.example/image:latest
      - uses: 42
      - uses: example/action@
      - uses: example/action@\${{ secrets.TOKEN }}
`);
  expect(result.kind === 'parsed' && result.jobs.filter((j) => j.jobId === 'good')).toMatchObject([
    {
      jobId: 'good',
      steps: [
        { use: { ref: 'A'.repeat(40), refKind: 'sha' } },
        { use: { kind: 'local', path: './local' } },
      ],
    },
  ]);
  expect(result.kind === 'parsed' && result.gaps.length).toBe(4);
  expect(JSON.stringify(result)).not.toContain('secret.example');
  expect(JSON.stringify(result)).not.toContain('TOKEN');
});

test('reads a self repository reference as a local one, with the ./ path rules and no ref', () => {
  const kinds = (uses: string) => {
    const result = read(`jobs:
  step:
    steps:
      - uses: ${uses}
  call:
    uses: ${uses}
`);
    if (result.kind !== 'parsed') throw new Error('expected a parsed workflow');
    const [call, step] = result.jobs;
    return { uses: [step.steps?.[0].use, call.use], gaps: result.gaps.map((g) => g.reason) };
  };
  for (const path of ['$/.github/actions/review', '$/a', './a@b']) {
    const local = { kind: 'local', path };
    expect(kinds(path)).toEqual({ uses: [local, local], gaps: [] });
  }
  const refused = { kind: 'unsupported' };
  for (const [uses, reason] of [
    ['$/', 'malformed'],
    ['$/../x', 'malformed'],
    ['$/./x', 'malformed'],
    ['$/a//b', 'malformed'],
    ['$/a\\b', 'malformed'],
    ['$/a:b', 'malformed'],
    ['$/a@v1', 'malformed'],
    ['$x/a', 'malformed'],
    ['$/${{ inputs.path }}', 'unsupported'],
  ])
    expect(kinds(uses), uses).toEqual({ uses: [refused, refused], gaps: [reason, reason] });
});

test('enforces byte, node, nesting and occurrence limits with fatal UTF-8 decoding', () => {
  const bytes = new TextEncoder().encode(ordinary);
  expect(read(ordinary, { maxFileBytes: bytes.byteLength }).kind).toBe('parsed');
  expect(read(ordinary, { maxFileBytes: bytes.byteLength - 1 })).toEqual({
    kind: 'unavailable',
    reason: 'budget',
  });
  expect(read(ordinary, { maxYamlNodes: 1 })).toEqual({ kind: 'unavailable', reason: 'budget' });
  expect(read(ordinary, { maxYamlDepth: 2 })).toEqual({ kind: 'unavailable', reason: 'budget' });
  expect(read(ordinary, { maxOccurrences: 1 })).toEqual({ kind: 'unavailable', reason: 'budget' });
  expect(readWorkflow(new Uint8Array([0xff]), limits)).toEqual({
    kind: 'unavailable',
    reason: 'malformed',
  });
});

test('counts cumulative nodes and UTF-8 bytes at exact boundaries and bounds deeply nested flow input before composition', () => {
  const bytes = new TextEncoder().encode(ordinary),
    budget = { nodes: 0, aliases: 0, occurrences: 0 };
  expect(readWorkflow(bytes, limits, budget).kind).toBe('parsed');
  const nodes = budget.nodes;
  expect(readWorkflow(bytes, { ...limits, maxYamlNodes: nodes }).kind).toBe('parsed');
  expect(readWorkflow(bytes, { ...limits, maxYamlNodes: nodes - 1 })).toEqual({
    kind: 'unavailable',
    reason: 'budget',
  });
  expect(readWorkflow(bytes, { ...limits, maxYamlNodes: nodes }, budget)).toEqual({
    kind: 'unavailable',
    reason: 'budget',
  });
  const text = 'jobs: { build: { steps: [{ uses: example/action@réf }] } }';
  const size = Buffer.byteLength(text);
  expect(read(text, { maxFileBytes: size, maxYamlDepth: 5 }).kind).toBe('parsed');
  expect(read(text, { maxFileBytes: size - 1 })).toEqual({ kind: 'unavailable', reason: 'budget' });
  expect(read(text, { maxYamlDepth: 4 })).toEqual({ kind: 'unavailable', reason: 'budget' });
  expect(
    read(`extra: ${'['.repeat(4000)}0${']'.repeat(4000)}\njobs: {}`, { maxYamlDepth: 5 }),
  ).toEqual({ kind: 'unavailable', reason: 'budget' });
});

test('expanded scalar alias entries consume node budget before the graph can amplify', () => {
  const yaml = `extras: &list [${Array(100).fill('value').join(',')}]\ncopies: [${Array(100).fill('*list').join(',')}]\njobs: {}`;
  expect(read(yaml, { maxYamlNodes: 1500 })).toEqual({ kind: 'unavailable', reason: 'budget' });
});

function newBudget() {
  return { nodes: 0, aliases: 0, occurrences: 0 };
}
function preflightNodes(yaml: string) {
  const budget = newBudget();
  for (const token of new Parser().parse(yaml)) preflight(token, limits, budget);
  return budget.nodes;
}
function readNodes(yaml: string) {
  const budget = newBudget();
  const result = readWorkflow(new TextEncoder().encode(yaml), limits, budget);
  return { result, nodes: budget.nodes };
}

const commented = `# leading comment

on: [push] # trailing comment
jobs:
  # comment between keys

  build:${' '.repeat(3)}
    steps:
      # comment before an item
      - run: echo uses:example/ignored@v1
      - id: setup
        uses: example/action/subpath@v2 # v9 is not the ref
    # dedented trailing comment inside a nested collection
  reuse:
    uses: example/repo/.github/workflows/build.yml@main

# trailing comment
`;

test('comments, blank lines and trailing spaces do not change the node count', () => {
  const plain = readNodes(ordinary);
  const withComments = readNodes(commented);
  expect(withComments.result).toEqual(plain.result);
  expect(withComments.nodes).toBe(plain.nodes);
  expect(preflightNodes(commented)).toBe(preflightNodes(ordinary));
});

test('the node boundary is the same with and without comments', () => {
  const nodes = readNodes(ordinary).nodes;
  for (const yaml of [ordinary, commented]) {
    expect(read(yaml, { maxYamlNodes: nodes }).kind).toBe('parsed');
    expect(read(yaml, { maxYamlNodes: nodes - 1 })).toEqual({
      kind: 'unavailable',
      reason: 'budget',
    });
  }
});

test('a second read through one budget does not depend on the first read’s comments', () => {
  const nodes = readNodes(ordinary).nodes;
  const encode = (yaml: string) => new TextEncoder().encode(yaml);
  for (const first of [ordinary, commented]) {
    const budget = newBudget();
    const tight = { ...limits, maxYamlNodes: nodes * 2 };
    expect(readWorkflow(encode(first), tight, budget).kind).toBe('parsed');
    expect(readWorkflow(encode(ordinary), tight, budget).kind).toBe('parsed');
    expect(readWorkflow(encode(ordinary), tight, budget)).toEqual({
      kind: 'unavailable',
      reason: 'budget',
    });
  }
});

test('pins the structural count for a minimal workflow at both levels', () => {
  expect(preflightNodes('jobs: {}')).toBe(3);
  expect(readNodes('jobs: {}').nodes).toBe(5);
});

test('charges each structural token kind once and nothing else', () => {
  const kinds = `a: plain # comment
b: 'single'
c: "double"
d: |
  block
e: &anchor [x]
f: *anchor
g:
  - y
`;
  // block-map + 7 keys + plain, single, double, block scalars + flow-collection + x + alias
  // + block-seq + y
  expect(preflightNodes(kinds)).toBe(1 + 7 + 4 + 1 + 1 + 1 + 1 + 1);
  expect(preflightNodes(`${kinds}\n\n# trailing\n`)).toBe(preflightNodes(kinds));
});

/** Anchors `steps` uses: steps in one job and aliases them in `jobs` more jobs. */
function aliasedSteps(steps: number, jobs: number) {
  const list = Array.from({ length: steps }, (_, i) => `{uses: example/action@v${i}}`).join(', ');
  const rest = Array.from({ length: jobs }, (_, i) => `j${i}: {steps: *s}`).join(', ');
  return `jobs: {a: {steps: &s [${list}]}, ${rest}}\n`;
}
const lifted = { maxYamlNodes: 1_000_000, maxAliasExpansions: 1_000, maxOccurrences: 100_000 };

test('the held bytes bound the JSON of the jobs and gaps an extraction keeps, across workflows', () => {
  const budget: YamlBudget = { nodes: 0, aliases: 0, occurrences: 0 };
  const files = [ordinary, aliasedSteps(10, 30), 'jobs: {bad: 1, also: {steps: 2}}\n'];
  let kept = 0;
  for (const yaml of files) {
    const result = readWorkflow(
      new TextEncoder().encode(yaml),
      { ...limits, ...lifted, maxHeldBytes: 10_000_000 },
      budget,
    );
    if (result.kind !== 'parsed') throw new Error('expected a parsed workflow');
    kept +=
      Buffer.byteLength(JSON.stringify(result.jobs)) +
      Buffer.byteLength(JSON.stringify(result.gaps));
  }
  expect(budget.held).toBeGreaterThanOrEqual(kept);
  // Without the setting nothing is charged (the Dependabot reader shares the composer).
  const unheld = { nodes: 0, aliases: 0, occurrences: 0 };
  readWorkflow(new TextEncoder().encode(ordinary), limits, unheld);
  expect(unheld).not.toHaveProperty('held');
});

test('an aliased workflow whose extraction outgrows the held bytes is budget before it is kept', () => {
  // The 300 aliases of 100 anchored steps hold 30,000 occurrences from a small file.
  const yaml = aliasedSteps(100, 300);
  const open = readWorkflow(new TextEncoder().encode(yaml), { ...limits, ...lifted });
  if (open.kind !== 'parsed') throw new Error('expected a parsed workflow');
  const bytes = Buffer.byteLength(JSON.stringify(open.jobs));
  expect(bytes).toBeGreaterThan(100 * new TextEncoder().encode(yaml).byteLength);
  expect(
    readWorkflow(new TextEncoder().encode(yaml), { ...limits, ...lifted, maxHeldBytes: bytes - 1 }),
  ).toEqual({ kind: 'unavailable', reason: 'budget' });
  // A refused read holds nothing, so it releases what it charged.
  const refused: YamlBudget = { nodes: 0, aliases: 0, occurrences: 0, held: 7 };
  readWorkflow(
    new TextEncoder().encode(yaml),
    { ...limits, ...lifted, maxHeldBytes: bytes },
    refused,
  );
  expect(refused.held).toBe(7);
  const budget: YamlBudget = { nodes: 0, aliases: 0, occurrences: 0 };
  readWorkflow(
    new TextEncoder().encode(yaml),
    { ...limits, ...lifted, maxHeldBytes: bytes * 2 },
    budget,
  );
  expect(budget.held).toBeLessThanOrEqual(bytes * 2);
  expect(budget.held).toBeGreaterThanOrEqual(bytes);
});

test('a workflow charging exactly w2.actions.maxYamlNodes is read and one node more is budget', () => {
  // L11 exit D7, approved by the maintainer on 2026-11-29: the cap is the register value.
  const cap = limit('w2.actions.maxYamlNodes');
  const yaml = new TextEncoder().encode(`jobs: {}\nx: [${Array(1_000).fill('{}').join(', ')}]\n`);
  const registered = { ...limits, maxYamlNodes: cap };
  // What the document charges, preflight and composition together.
  const counted: YamlBudget = { nodes: 0, aliases: 0, occurrences: 0 };
  expect(
    readWorkflow(yaml, { ...limits, maxYamlNodes: Number.MAX_SAFE_INTEGER }, counted).kind,
  ).toBe('parsed');
  const charged = counted.nodes;
  // The budget is cumulative, so earlier workflows have spent the rest of it.
  const at = { nodes: cap - charged, aliases: 0, occurrences: 0 };
  expect(readWorkflow(yaml, registered, at).kind).toBe('parsed');
  expect(at.nodes).toBe(cap);
  const over = { nodes: cap - charged + 1, aliases: 0, occurrences: 0 };
  expect(readWorkflow(yaml, registered, over)).toEqual({ kind: 'unavailable', reason: 'budget' });
});
