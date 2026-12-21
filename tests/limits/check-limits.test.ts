import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vite-plus/test';
import {
  type AllowedSpecLine,
  PENDING_AMENDMENT,
  adopterSettings,
  budgetGuideProblems,
  settingNameProblems,
  coverageProblems,
  valueProblems,
  citationProblems,
  MIGRATION_OPEN,
  migrationProblems,
  schemaProblems,
  specProblems,
  testProblems,
  SPEC_VALUE_FLOOR,
  tradeoffProblems,
  workflowLiteralProblems,
  workflowProblems,
} from '../../scripts/limits/check.js';
import {
  PENDING_AUDIT,
  REGISTER,
  WORKFLOW_INPUT_SETTING_PREFIX,
  buildRegister,
  definitionsOf,
  limit,
  settingProblems,
  type Limit,
  type LimitDefinition,
} from '../../src/limits.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const FLOOR = SPEC_VALUE_FLOOR;
const SPEC = 'docs/specs/SPEC-example.md';

function entryOf(id: string): Limit {
  const found = REGISTER.get(id);
  if (found === undefined) throw new Error(`no register entry ${id}`);
  return found;
}

function reading(files: Record<string, string>): (path: string) => string | null {
  return (path) => files[path] ?? null;
}

const CLEAN_WORKFLOWS = [
  {
    file: '.github/workflows/dependabot-review.yml',
    text: 'jobs:\n  review:\n    timeout-minutes: 21\n    steps:\n      - id: app-token\n        timeout-minutes: 3\n      - uses: review\n        timeout-minutes: 21\n',
  },
  { file: '.github/workflows/ci.yml', text: 'jobs:\n  quality:\n    timeout-minutes: 10\n' },
  {
    file: '.github/workflows/complexity.yml',
    text: 'jobs:\n  report:\n    timeout-minutes: 10\n  comment:\n    timeout-minutes: 5\n',
  },
];

test('the workflow timeouts match their register entries', () => {
  expect(workflowProblems(REGISTER, CLEAN_WORKFLOWS)).toEqual([]);
});

test('a workflow job timeout that differs from its register entry is a problem', () => {
  const workflows = [
    {
      file: '.github/workflows/dependabot-review.yml',
      text: 'jobs:\n  review:\n    timeout-minutes: 20\n    steps:\n      - id: app-token\n        timeout-minutes: 3\n      - uses: review\n        timeout-minutes: 21\n',
    },
    CLEAN_WORKFLOWS[1],
    CLEAN_WORKFLOWS[2],
  ];
  const problems = workflowProblems(REGISTER, workflows);
  expect(problems).toHaveLength(1);
  expect(problems[0]).toContain('.github/workflows/dependabot-review.yml:3');
  expect(problems[0]).toContain('review');
});

test('a workflow job with a timeout and no register entry is a problem', () => {
  const workflows = [
    CLEAN_WORKFLOWS[0],
    {
      file: '.github/workflows/ci.yml',
      text: 'jobs:\n  quality:\n    timeout-minutes: 10\n  lint:\n    timeout-minutes: 5\n',
    },
    CLEAN_WORKFLOWS[2],
  ];
  const problems = workflowProblems(REGISTER, workflows);
  expect(problems).toHaveLength(1);
  expect(problems[0]).toContain('workflow.ci.lint.timeoutMinutes');
});

test('a workflow entry with no job in the workflow files is a problem', () => {
  const problems = workflowProblems(REGISTER, CLEAN_WORKFLOWS.slice(0, 2));
  expect(problems).toEqual([
    expect.stringContaining('workflow.complexity.report.timeoutMinutes'),
    expect.stringContaining('workflow.complexity.comment.timeoutMinutes'),
  ]);
});

const COMMENT_CAP = limit('complexity.maxCommentCodeUnits');
const commentJob = (cap: number) => [
  {
    file: '.github/workflows/complexity.yml',
    text: `jobs:\n  comment:\n    steps:\n      - with:\n          script: |\n            if (body.length > ${cap}) throw new Error();\n`,
  },
];

test('the complexity comment cap literal matches its register entry', () => {
  expect(workflowLiteralProblems(REGISTER, commentJob(COMMENT_CAP))).toEqual([]);
});

test('a workflow literal that differs from its register entry, or is missing, is a problem', () => {
  expect(workflowLiteralProblems(REGISTER, commentJob(COMMENT_CAP + 1))).toEqual([
    expect.stringContaining(`differs from complexity.maxCommentCodeUnits (${COMMENT_CAP})`),
  ]);
  expect(workflowLiteralProblems(REGISTER, [])).toEqual([
    expect.stringContaining('no literal for complexity.maxCommentCodeUnits'),
  ]);
});

const SPECS = (text: string) => [{ file: SPEC, text }];

test('a spec line stating a register value above the floor must be allowlisted', () => {
  for (const line of [
    'The cap is at most 3,000 code units.',
    'The cap is at most 3000 code units.',
    'The cap is at most 3_000 code units.',
  ]) {
    expect(specProblems(REGISTER, FLOOR, SPECS(line), [])).toHaveLength(1);
  }
});

test('an allowlisted spec line with a register value passes', () => {
  const line = 'The cap is at most 3,000 code units.';
  const allowlist = [{ file: SPEC, line, values: [3_000], reason: 'test' }];
  expect(specProblems(REGISTER, FLOOR, SPECS(line), allowlist)).toEqual([]);
});

test('a register value at the spec floor, or a non-whole number, is not a problem', () => {
  expect(specProblems(REGISTER, FLOOR, SPECS('The cap is at most 64 items.'), [])).toEqual([]);
  expect(specProblems(REGISTER, FLOOR, SPECS('Read 13,0001 bytes.'), [])).toEqual([]);
  // A malformed grouping whose prefix is a register value is not that value.
  expect(specProblems(REGISTER, FLOOR, SPECS('Read 3,0001 bytes.'), [])).toEqual([]);
  expect(specProblems(REGISTER, FLOOR, SPECS('Use v3000x here.'), [])).toEqual([]);
});

test('an allowlist entry that matches no spec line is a problem', () => {
  const allowlist = [
    { file: SPEC, line: 'The cap is at most 3,000 code units.', values: [3_000], reason: 'test' },
  ];
  const problems = specProblems(REGISTER, FLOOR, SPECS('No numbers on this line.'), allowlist);
  expect(problems).toEqual([expect.stringContaining('matches no spec line')]);
});

test('a limit citation naming an id outside the register is a problem', () => {
  const docs = (text: string) => [{ file: 'docs/adr/example.md', text }];
  expect(citationProblems(REGISTER, docs('See `limit:packet.nope`.'))).toHaveLength(1);
  expect(citationProblems(REGISTER, docs('See `limit:packet.bytes`.'))).toEqual([]);
});

test('a superseded citation is accepted on its listed line only', () => {
  const file = 'docs/specs/SPEC-example.md';
  const line = '4. Allow at most `limit:context.maxSourceRoots` source roots.';
  const superseded = [{ file, line, id: 'context.maxSourceRoots', amendment: 'deleted' }];
  const docs = (text: string) => [{ file, text }];
  expect(citationProblems(REGISTER, docs(`Intro.\n  ${line}\n`), superseded)).toEqual([]);
  // The same id on another line, or the listed line in another file, is still a problem.
  expect(
    citationProblems(
      REGISTER,
      docs(`${line}\nAt most \`limit:context.maxSourceRoots\`.`),
      superseded,
    ),
  ).toHaveLength(1);
  expect(
    citationProblems(REGISTER, [{ file: 'docs/specs/SPEC-other.md', text: line }], superseded),
  ).toHaveLength(2);
  // An entry no line matches is stale, and an id back in the register is no longer superseded.
  expect(citationProblems(REGISTER, docs('Nothing.'), superseded)).toHaveLength(1);
  const restored = [{ ...superseded[0], id: 'packet.bytes', line: 'See `limit:packet.bytes`.' }];
  expect(citationProblems(REGISTER, docs('See `limit:packet.bytes`.'), restored)).toHaveLength(1);
});

test('a test reference naming a missing title is a problem', () => {
  const only = (patch: Partial<Limit>) =>
    new Map([['packet.bytes', { ...entryOf('packet.bytes'), ...patch }]]);
  const files = {
    'src/schema.test.ts': "test('enforces the exact serialized packet budget', () => {});\n",
  };
  expect(
    testProblems(
      only({ test: 'src/schema.test.ts > enforces the exact serialized packet budget' }),
      reading(files),
    ),
  ).toEqual([]);
  expect(
    testProblems(only({ test: 'src/schema.test.ts > no such title' }), reading(files)),
  ).toHaveLength(1);
  expect(
    testProblems(
      only({ test: 'src/missing.test.ts > enforces the exact serialized packet budget' }),
      reading(files),
    ),
  ).toHaveLength(1);
});

test('an unjustified entry is a problem only while migration is closed', () => {
  // A synthetic entry, so the real register's progress cannot make this test vacuous.
  const guessed: Limit = {
    ...entryOf('handoff.maxTraces'),
    id: 'example.guessed',
    basis: { kind: 'unjustified', note: 'a value with no recorded basis' },
  };
  const only = new Map([[guessed.id, guessed]]);
  expect(migrationProblems(only, false)).toEqual([
    'example.guessed: unjustified entry while migration is closed',
  ]);
  expect(migrationProblems(only, true)).toEqual([]);
});

test('with migration closed, a new unjustified entry fails and a justified register passes', () => {
  // The L11 exit criteria (#383): no pending amendment is allowlisted, and once every entry has a
  // basis, closing migration (MIGRATION_OPEN = false) reports nothing, while one new unjustified
  // entry is a problem, so check:limits fails.
  const allowlist = JSON.parse(
    readFileSync(new URL('../../scripts/limits/spec-allowlist.json', import.meta.url), 'utf8'),
  ) as AllowedSpecLine[];
  expect(allowlist.filter((entry) => entry.reason.startsWith(PENDING_AMENDMENT))).toEqual([]);
  // Migration is closed and the real register has no unjustified entry left.
  expect(MIGRATION_OPEN).toBe(false);
  expect([...REGISTER.values()].filter((entry) => entry.basis.kind === 'unjustified')).toEqual([]);
  const justified = new Map(REGISTER);
  expect(migrationProblems(justified, MIGRATION_OPEN, allowlist)).toEqual([]);
  const added: Limit = {
    ...entryOf('handoff.maxTraces'),
    id: 'example.newCap',
    basis: { kind: 'unjustified', note: 'a value with no recorded basis' },
  };
  expect(
    migrationProblems(new Map([...justified, [added.id, added]]), MIGRATION_OPEN, allowlist),
  ).toEqual(['example.newCap: unjustified entry while migration is closed']);
});

test('a step-level timeout is checked like a job timeout', () => {
  const step = {
    file: '.github/workflows/ci.yml',
    text: 'jobs:\n  quality:\n    timeout-minutes: 10\n    steps:\n      - run: npm test\n        timeout-minutes: 600\n',
  };
  const problems = workflowProblems(REGISTER, [
    ...CLEAN_WORKFLOWS.slice(0, 1),
    step,
    CLEAN_WORKFLOWS[2],
  ]);
  expect(problems).toEqual([
    expect.stringContaining('job quality step 0 has timeout-minutes but no register entry'),
  ]);
});

test('a timeout written through an alias or expression is a problem', () => {
  for (const value of ['*t', '${{ inputs.minutes }}']) {
    const aliased = {
      file: '.github/workflows/ci.yml',
      text: `x: &t 10\njobs:\n  quality:\n    timeout-minutes: ${value}\n`,
    };
    expect(
      workflowProblems(REGISTER, [CLEAN_WORKFLOWS[0], aliased, CLEAN_WORKFLOWS[2]]),
      value,
    ).toContainEqual(
      // An input expression is accepted only where an input sets the entry (J4); this one does not.
      expect.stringMatching(/must be a literal number|sets no register entry/),
    );
  }
});

// SPEC-limit-register, Job Timeout Input Amendment J4: a sample register in which a workflow input
// sets the job timeout, and the review step's timeout is a derived copy of it.
const JOB_TIMEOUT = 'workflow.dependabotReview.review.timeoutMinutes';
const REVIEW_STEP = 'workflow.dependabotReview.review.steps.1.timeoutMinutes';

function inputRegister(
  edit: (definition: LimitDefinition) => LimitDefinition = (definition) => definition,
): ReadonlyMap<string, Limit> {
  const value = limit(JOB_TIMEOUT);
  const definitions = definitionsOf(REGISTER).map((definition): LimitDefinition => {
    if (definition.id === JOB_TIMEOUT)
      return edit({
        ...definition,
        value,
        basis: { kind: 'config', bears: 'the adopter', approved: 'a sample approval' },
        configurable: {
          setting: 'inputs.job_timeout_minutes',
          default: value,
          maximum: 'job.timeoutMaxMinutes',
          minimum: 'job.timeoutMinMinutes',
        },
      });
    if (definition.id === REVIEW_STEP) {
      const { configurable: _setting, value: _value, ...rest } = definition;
      return edit({
        ...rest,
        basis: {
          kind: 'derived',
          inputs: [JOB_TIMEOUT],
          formula: (minutes: number) => minutes,
          description: 'a copy',
        },
      });
    }
    if (definition.id === 'job.budget' && definition.basis.kind === 'derived')
      return edit({
        ...definition,
        basis: {
          ...definition.basis,
          inputs: [JOB_TIMEOUT, 'workflow.dependabotReview.review.steps.0.timeoutMinutes'],
          formula: (job: number, appToken: number) => (job - appToken) * 60_000,
        },
      });
    return edit(definition);
  });
  return buildRegister(definitions);
}

const inputWorkflow = (
  options: {
    default?: number;
    job?: string;
    step?: string;
    appToken?: string;
    passes?: string | null;
  } = {},
) => ({
  file: '.github/workflows/dependabot-review.yml',
  text: [
    'on:',
    '  workflow_call:',
    '    inputs:',
    '      job_timeout_minutes:',
    '        type: number',
    `        default: ${options.default ?? limit(JOB_TIMEOUT)}`,
    'jobs:',
    '  review:',
    `    timeout-minutes: ${options.job ?? '${{ inputs.job_timeout_minutes }}'}`,
    '    steps:',
    '      - id: app-token',
    `        timeout-minutes: ${options.appToken ?? '3'}`,
    '      - uses: review',
    `        timeout-minutes: ${options.step ?? '${{ inputs.job_timeout_minutes }}'}`,
    ...(options.passes === null
      ? []
      : [
          '        with:',
          `          job-timeout-minutes: ${options.passes ?? '${{ inputs.job_timeout_minutes }}'}`,
        ]),
    '',
  ].join('\n'),
});

test('a job and review step timeout that read the job timeout input pass', () => {
  expect(
    workflowProblems(inputRegister(), [inputWorkflow(), CLEAN_WORKFLOWS[1], CLEAN_WORKFLOWS[2]]),
  ).toEqual([]);
});

// Code review of #494: the action derives its job budget from the value the review step passes,
// so that value must be the same input the job's timeout reads.
test.each([
  ['a literal', '30', 'passes job-timeout-minutes 30, not ${{ inputs.job_timeout_minutes }}'],
  [
    'another input',
    '${{ inputs.other_minutes }}',
    'passes job-timeout-minutes ${{ inputs.other_minutes }}, not ${{ inputs.job_timeout_minutes }}',
  ],
])('a step that passes %s as job-timeout-minutes is a problem', (_name, passes, message) => {
  const problems = workflowProblems(inputRegister(), [
    inputWorkflow({ passes }),
    CLEAN_WORKFLOWS[1],
    CLEAN_WORKFLOWS[2],
  ]);
  expect(problems).toEqual([expect.stringContaining(message)]);
});

test('a workflow whose timeout reads an input no step passes on is a problem', () => {
  const problems = workflowProblems(inputRegister(), [
    inputWorkflow({ passes: null }),
    CLEAN_WORKFLOWS[1],
    CLEAN_WORKFLOWS[2],
  ]);
  expect(problems).toEqual([
    expect.stringContaining('no step passes inputs.job_timeout_minutes as job-timeout-minutes'),
  ]);
});

test('a job timeout input default that differs from its register entry is a problem', () => {
  const problems = workflowProblems(inputRegister(), [
    inputWorkflow({ default: limit(JOB_TIMEOUT) - 1 }),
    CLEAN_WORKFLOWS[1],
    CLEAN_WORKFLOWS[2],
  ]);
  expect(problems).toEqual([
    expect.stringContaining('job_timeout_minutes default'),
    expect.stringContaining('job_timeout_minutes default'),
  ]);
});

test('a review step that reads another input than the job is a problem', () => {
  // The other input declares the same default, so only the input's name can tell them apart.
  const workflow = inputWorkflow({ step: '${{ inputs.other_minutes }}' });
  const declared = workflow.text.replace(
    'jobs:',
    `      other_minutes:\n        type: number\n        default: ${limit(JOB_TIMEOUT)}\njobs:`,
  );
  const problems = workflowProblems(inputRegister(), [
    { ...workflow, text: declared },
    CLEAN_WORKFLOWS[1],
    CLEAN_WORKFLOWS[2],
  ]);
  // It also passes no such input to the action, which the with check reports.
  expect(problems).toEqual([
    expect.stringMatching(
      /job review step 1 .*inputs\.other_minutes, which sets no register entry/,
    ),
    expect.stringContaining('no step passes inputs.other_minutes as other-minutes'),
  ]);
});

test('an input expression on an entry no input sets is a problem', () => {
  const problems = workflowProblems(inputRegister(), [
    inputWorkflow({ appToken: '${{ inputs.job_timeout_minutes }}' }),
    CLEAN_WORKFLOWS[1],
    CLEAN_WORKFLOWS[2],
  ]);
  expect(problems).toEqual([expect.stringContaining('job review step 0')]);
});

test.each([
  // Equal at the default and the minimum, not at the maximum.
  ['the maximum', (minutes: number) => Math.min(minutes, limit(JOB_TIMEOUT))],
  // Equal at the default and the maximum, not at the minimum.
  ['the minimum', (minutes: number) => Math.max(minutes, limit(JOB_TIMEOUT))],
])(
  'a derived review step timeout that differs from the job timeout at %s is a problem',
  (_where, formula) => {
    // A copy must match at the default, the minimum and the maximum.
    const register = inputRegister((definition) =>
      definition.id === REVIEW_STEP && definition.basis.kind === 'derived'
        ? { ...definition, basis: { ...definition.basis, formula } }
        : definition,
    );
    const problems = workflowProblems(register, [
      inputWorkflow(),
      CLEAN_WORKFLOWS[1],
      CLEAN_WORKFLOWS[2],
    ]);
    expect(problems).toEqual([expect.stringContaining('job review step 1')]);
  },
);

test('the register is evaluated with the job timeout input at its minimum', () => {
  expect(settingProblems(inputRegister())).toEqual([]);
  // A minimum that leaves no time for the evidence deadline breaks bounds there.
  const register = inputRegister((definition) =>
    definition.id === 'job.timeoutMinMinutes' && definition.basis.kind === 'derived'
      ? {
          ...definition,
          basis: { ...definition.basis, formula: () => limit('job.timeoutFloorMinutes') },
        }
      : definition,
  );
  expect(settingProblems(register)).toContainEqual(
    expect.stringContaining(`with ${JOB_TIMEOUT} at its hard minimum`),
  );
});

test('a job timeout floor equal to the minimum at the defaults is not a problem', () => {
  // The two may meet (the minimum is then the floor); only a floor above it rejects a valid input.
  const register = inputRegister((definition) =>
    definition.id === 'job.timeoutFloorMinutes' && definition.basis.kind === 'derived'
      ? {
          ...definition,
          basis: { ...definition.basis, formula: () => limit('job.timeoutMinMinutes') },
        }
      : definition,
  );
  expect(register.get('job.timeoutFloorMinutes')?.value).toBe(limit('job.timeoutMinMinutes'));
  expect(settingProblems(register)).not.toContainEqual(
    expect.stringContaining('job.timeoutFloorMinutes is above job.timeoutMinMinutes'),
  );
});

test('a job timeout floor above the minimum at the defaults is a problem', () => {
  const register = inputRegister((definition) =>
    definition.id === 'job.timeoutFloorMinutes' && definition.basis.kind === 'derived'
      ? {
          ...definition,
          basis: { ...definition.basis, formula: () => limit('job.timeoutMinMinutes') + 1 },
        }
      : definition,
  );
  expect(settingProblems(register)).toContainEqual(
    expect.stringContaining('job.timeoutFloorMinutes is above job.timeoutMinMinutes'),
  );
});

test('only the unlisted line in a file with an allowlisted one is a problem', () => {
  const text = 'Bodies hold at most 3,000 code units.\nPackets hold at most 128 changes.\n';
  const allowlist = [
    { file: SPEC, line: 'Bodies hold at most 3,000 code units.', values: [3_000], reason: 'x' },
  ];
  const problems = specProblems(REGISTER, FLOOR, [{ file: SPEC, text }], allowlist);
  expect(problems).toEqual([expect.stringContaining(`${SPEC}:2:`)]);
});

test.each([
  ['Read responses of at most 1 MiB.', 'github.maxResponseBytes'],
  ['An evidence response holds at most 1 MiB.', 'evidence.envelope.maxResponseBytes'],
  [
    'Each signals reader gets 1.5 MiB.',
    'evidence.allocation.signals.readers.malware.maxTotalBytes',
  ],
  ['Evidence reads end after 240 seconds.', 'evidence.envelope.totalTimeoutMs'],
  ['Evidence reads end after 4 minutes.', 'evidence.envelope.totalTimeoutMs'],
  ['The job has 18 minutes.', 'job.budget'],
])('a value written with a unit is a stated value: %s', (line, id) => {
  const problems = specProblems(REGISTER, FLOOR, [{ file: SPEC, text: `${line}\n` }], []);
  expect(problems).toEqual([expect.stringContaining(String(entryOf(id).value))]);
});

test('a unit only matches entries measured in that unit', () => {
  // 3 seconds is 3,000 ms, and github.treeMaxFiles is 3,000 files: not the same limit.
  expect(entryOf('github.treeMaxFiles').value).toBe(3000);
  const text = 'Retry after 3 seconds.\nTake 10 steps.\nUse 128 KiB of scratch.\n';
  expect(specProblems(REGISTER, FLOOR, [{ file: SPEC, text }], [])).toEqual([]);
});

test('issue references and URLs are not stated values', () => {
  const text = 'Tracked in #3000 and https://example.com/pull/3000 and [x](https://e.com/128).\n';
  expect(specProblems(REGISTER, FLOOR, [{ file: SPEC, text }], [])).toEqual([]);
});

test('a structural test reference is checked like the entry test', () => {
  const entry = entryOf('signals.attemptsPerMember');
  if (entry.basis.kind !== 'derived') throw new Error('expected a derived entry');
  const broken = new Map([
    [
      entry.id,
      {
        ...entry,
        test: 'none: x',
        basis: { ...entry.basis, structuralTest: 'src/a.test.ts > gone' },
      },
    ],
  ]);
  expect(testProblems(broken, reading({ 'src/a.test.ts': "test('here', () => {});\n" }))).toEqual([
    expect.stringContaining("no test('gone'"),
  ]);
});

test('a test call wrapped across lines names its test', () => {
  const only = (title: string) =>
    new Map([['packet.bytes', { ...entryOf('packet.bytes'), test: `src/a.test.ts > ${title}` }]]);
  const files = {
    'src/a.test.ts': [
      'test(',
      "  'the packet floor is the largest required-only packet T4 accepts at the change cap',",
      '  FILLED,',
      '  () => {},',
      ');',
      'test.each(cases)(',
      '',
      "  'rejects window $value in the parser',",
      '  () => {},',
      ');',
      '// test(',
      "//   'a commented-out title',",
      '',
    ].join('\n'),
  };
  for (const title of [
    'the packet floor is the largest required-only packet T4 accepts at the change cap',
    'rejects window $value in the parser',
  ])
    expect(testProblems(only(title), reading(files)), title).toEqual([]);
  // A title wrapped inside a comment is not a test, and a prefix is not the title.
  expect(testProblems(only('a commented-out title'), reading(files))).toHaveLength(1);
  expect(testProblems(only('the packet floor'), reading(files))).toHaveLength(1);
});

test('a test.each template or a double-quoted title names a test', () => {
  const only = (title: string) =>
    new Map([['packet.bytes', { ...entryOf('packet.bytes'), test: `src/a.test.ts > ${title}` }]]);
  const files = {
    'src/a.test.ts': [
      "test.each([1, 2])('accepts %s entries', () => {});",
      'test.each([',
      '  [',
      "    'a table label',",
      '    1,',
      '  ],',
      "])('uses %s', () => {});",
      'test.each(cases)(',
      "  'rejects window $value in the parser',",
      '  () => {},',
      ');',
      'test("handles the share\'s byte limit", () => {});',
      '',
    ].join('\n'),
  };
  for (const title of [
    'accepts %s entries',
    'rejects window $value in the parser',
    "handles the share's byte limit",
  ])
    expect(testProblems(only(title), reading(files)), title).toEqual([]);
  // An expanded title is not the template, and a placeholder-free title must be a test() call.
  expect(testProblems(only('accepts 1 entries'), reading(files))).toHaveLength(1);
  expect(testProblems(only('handles the share'), reading(files))).toHaveLength(1);
  // A table row's label is not a test title.
  expect(testProblems(only('a table label'), reading(files))).toHaveLength(1);
});

test('a test title that appears only in a comment is a problem', () => {
  const only = new Map([
    ['packet.bytes', { ...entryOf('packet.bytes'), test: 'src/a.test.ts > gone' }],
  ]);
  const files = { 'src/a.test.ts': "// test('gone', () => {});\nconst s = \"test('gone'\";\n" };
  expect(testProblems(only, reading(files))).toHaveLength(1);
});

test('closing migration reports pending fields and pending allowlist lines', () => {
  // A derived entry whose test the audit has not filled, built here so the real register's
  // progress cannot make this test vacuous.
  const found = [...REGISTER.values()].find((entry) => entry.basis.kind === 'derived');
  if (!found) throw new Error('expected a derived entry');
  const derived: Limit = { ...found, test: PENDING_AUDIT };
  const only = new Map([[derived.id, derived]]);
  const pending = [{ file: SPEC, line: 'x', values: [128], reason: `${PENDING_AMENDMENT} (L10)` }];
  const settled = [{ file: SPEC, line: 'y', values: [128], reason: 'an example, not a limit' }];
  expect(migrationProblems(only, false, pending)).toEqual(
    expect.arrayContaining([
      expect.stringContaining(`${derived.id}: test is still`),
      expect.stringContaining('pending amendment still allowlisted'),
    ]),
  );
  expect(migrationProblems(only, false, settled).some((p) => p.includes('allowlisted'))).toBe(
    false,
  );
  expect(migrationProblems(only, true, pending)).toEqual([]);
});

const SCHEMA = 'schemas/example.json';
const schemaWith = (maxLength: number, minLength = 1) => ({
  file: SCHEMA,
  text: JSON.stringify({ properties: { model: { minLength, maxLength } } }),
});
const MODEL_BOUND = { [`${SCHEMA}#/properties/model/maxLength`]: 'config.maxModelCodeUnits' };

test('a schema bound matching its mapped register entry passes', () => {
  expect(schemaProblems(REGISTER, [schemaWith(128)], MODEL_BOUND)).toEqual([]);
});

test('a schema bound that differs from its register entry is a problem', () => {
  expect(schemaProblems(REGISTER, [schemaWith(129)], MODEL_BOUND)).toEqual([
    expect.stringContaining('schema bound 129 differs from config.maxModelCodeUnits (128)'),
  ]);
});

test('a schema bound with no mapping, or a mapping to an unknown id, is a problem', () => {
  expect(schemaProblems(REGISTER, [schemaWith(128)], {})).toEqual([
    expect.stringContaining('has no register entry'),
  ]);
  expect(
    schemaProblems(REGISTER, [schemaWith(128)], {
      [`${SCHEMA}#/properties/model/maxLength`]: 'config.nope',
    }),
  ).toEqual([expect.stringContaining('config.nope, which is not in the register')]);
});

test('a mapping to a bound the schema lacks is a problem', () => {
  const extra = {
    ...MODEL_BOUND,
    [`${SCHEMA}#/properties/gone/maxItems`]: 'context.maxSourceCandidates',
  };
  expect(schemaProblems(REGISTER, [schemaWith(128)], extra)).toEqual([
    expect.stringContaining('names a bound the schema lacks'),
  ]);
});

test('schema bounds of 0 and 1 are positivity checks, not limits', () => {
  const text = JSON.stringify({ properties: { a: { minLength: 1, minimum: 0 } } });
  expect(schemaProblems(REGISTER, [{ file: SCHEMA, text }], {})).toEqual([]);
});

test('a bare limit citation is checked like a backticked one', () => {
  const docs = [{ file: SPEC, text: 'See limit:packet.nope and limit:packet.bytes.\n' }];
  expect(citationProblems(REGISTER, docs)).toEqual([expect.stringContaining('limit:packet.nope')]);
  const prose = [{ file: SPEC, text: 'The rate limit: 5 per minute, and no-limit:x.y.\n' }];
  expect(citationProblems(REGISTER, prose)).toEqual([]);
});

test('a none test reference must give a reason', () => {
  const only = (test: string) => new Map([['packet.bytes', { ...entryOf('packet.bytes'), test }]]);
  expect(testProblems(only('none:'), reading({}))).toEqual([
    expect.stringContaining('gives no reason'),
  ]);
  expect(testProblems(only('none:   '), reading({}))).toHaveLength(1);
  expect(testProblems(only('none: checked by the workflow comparison'), reading({}))).toEqual([]);
});

// Built from parts so this file does not itself read as skipping tests.
test.each(
  [
    ['describe', 'skip'],
    ['test', 'only'],
    ['it', 'todo'],
    ['test', 'skipIf'],
  ].map((parts) => `${parts.join('.')}(`),
)('a named test in a file using %s is a problem', (marker) => {
  const only = new Map([
    ['packet.bytes', { ...entryOf('packet.bytes'), test: 'src/a.test.ts > here' }],
  ]);
  const files = { 'src/a.test.ts': `${marker}'group', () => {});\ntest('here', () => {});\n` };
  expect(testProblems(only, reading(files))).toEqual([expect.stringContaining('might not run')]);
});

test('an allowlisted line that states a value its entry does not list is a problem', () => {
  const line = 'Snapshot reads get 200 requests and 9 MiB.';
  const listed = (values: number[]) => [{ file: SPEC, line, values, reason: 'x' }];
  const specs = [{ file: SPEC, text: `${line}\n` }];
  expect(specProblems(REGISTER, FLOOR, specs, listed([200]))).toEqual([
    expect.stringContaining('allowlist lists 200 but the line states'),
  ]);
  expect(specProblems(REGISTER, FLOOR, specs, listed([9 * 1024 * 1024, 200]))).toEqual([]);
});

test('the real tree passes check:limits', () => {
  const output = execFileSync(process.execPath, ['scripts/limits/check.ts'], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  expect(output).toMatch(/^check:limits passed/);
});

test('the budget guide on disk is what the register generates, and drift is a problem', async () => {
  const { GUIDE_COMMAND, GUIDE_FILE, guideProblems, readGuide, registerGuide } =
    await import('../../scripts/limits/budget-guide.js');
  const guide = await registerGuide();
  expect(readGuide()).toBe(guide);
  expect(guideProblems(guide, guide)).toEqual([]);
  expect(guideProblems(guide, guide.replace('240,000', '240,001'))).toEqual([
    `${GUIDE_FILE}: differs from the register; run ${GUIDE_COMMAND}`,
  ]);
  expect(guideProblems(guide, null)).toEqual([`${GUIDE_FILE}: missing; run ${GUIDE_COMMAND}`]);
});

test('the budget guide lists every setting with its register entry, default, bounds and effect', async () => {
  const { budgetGuide } = await import('../../scripts/limits/budget-guide.js');
  const { hardMaximum } = await import('../../src/limits.js');
  const guide = budgetGuide(REGISTER, (id) => hardMaximum(REGISTER, id));
  const settings = adopterSettings(REGISTER);
  expect(settings).toHaveLength(33);
  const flat = guide.replace(/\n\s*/g, ' ');
  for (const entry of settings) {
    const section = sectionOf(guide, `### \`${sectionHeading(entry)}\``).replace(/\n\s*/g, ' ');
    expect(section).toContain(`Register entry: \`limit:${entry.id}\``);
    expect(section).toContain(`Default: ${entry.value.toLocaleString('en-US')}`);
    expect(section).toContain(`Maximum: \`limit:${entry.configurable!.maximum}\``);
    if (entry.configurable!.minimum !== undefined)
      expect(section).toContain(`Minimum: \`limit:${entry.configurable!.minimum}\``);
    expect(section).toContain(hardMaximum(REGISTER, entry.id).toLocaleString('en-US') + ' ');
    // The generator prints names and citations in the effect as code spans.
    expect(section.replaceAll('`', '')).toContain(
      entry.effect.replaceAll('`', '').replace(/\s+/g, ' '),
    );
  }
  // Each joint maximum names every setting it bounds.
  for (const entry of settings.filter((e) => e.configurable!.joint === true))
    expect(flat).toContain(`\`limit:${entry.configurable!.maximum}\``);
});

/** The `###` section of the guide under a heading line, up to the next heading. */
function sectionOf(guide: string, heading: string): string {
  const start = guide.indexOf(heading);
  expect(start).toBeGreaterThan(-1);
  const next = guide.slice(start + heading.length).search(/\n#{2,3} /);
  return guide.slice(start, next === -1 ? guide.length : start + heading.length + next);
}

/** The register entry of the workflow input's timeout. */
const INPUT_ENTRY = 'workflow.dependabotReview.review.timeoutMinutes';

/** Whether entry `id` is `from`, or derives from it through the basis inputs of derived entries. */
function derivesFrom(
  register: ReadonlyMap<string, Limit>,
  id: string,
  from: string,
  seen = new Set<string>(),
): boolean {
  if (id === from) return true;
  if (seen.has(id)) return false;
  seen.add(id);
  const entry = register.get(id);
  if (entry?.basis.kind !== 'derived') return false;
  return entry.basis.inputs.some((input) => derivesFrom(register, input, from, seen));
}

/**
 * The settings the guide links to the workflow input, by a walk the test owns (not the generator's):
 * `bounds` are the fields whose maximum or minimum derives from the input; `minimum` are the fields
 * the input's minimum derives from. Each list is the setting names in register order.
 */
function linkedLists(register: ReadonlyMap<string, Limit>): {
  bounds: string[];
  minimum: string[];
} {
  const input = register.get(INPUT_ENTRY)!;
  const fields = adopterSettings(register).filter(
    (entry) => entry.id !== INPUT_ENTRY && entry.configurable!.setting.startsWith('limits.'),
  );
  const bounds = fields.filter((entry) => {
    const { maximum, minimum } = entry.configurable!;
    return (
      derivesFrom(register, maximum, INPUT_ENTRY) ||
      (minimum !== undefined && derivesFrom(register, minimum, INPUT_ENTRY))
    );
  });
  const minimumId = input.configurable!.minimum!;
  const minimum = fields.filter((entry) => derivesFrom(register, minimumId, entry.id));
  return {
    bounds: bounds.map((entry) => entry.configurable!.setting),
    minimum: minimum.map((entry) => entry.configurable!.setting),
  };
}

/** A setting's name as the guide's heading writes it: the field path, or the input's name. */
function sectionHeading(entry: Limit): string {
  const setting = entry.configurable!.setting;
  return setting.startsWith(WORKFLOW_INPUT_SETTING_PREFIX)
    ? setting.slice(WORKFLOW_INPUT_SETTING_PREFIX.length)
    : setting;
}

/** Each `###` section's bullet labels, in order; a label is the text before a bullet's first colon. */
function sectionLabels(guide: string): Map<string, string[]> {
  const sections = new Map<string, string[]>();
  let labels: string[] | undefined;
  for (const line of guide.split('\n')) {
    if (line.startsWith('### ')) {
      labels = [];
      sections.set(line, labels);
    } else if (line.startsWith('## ')) {
      labels = undefined;
    } else if (labels !== undefined && line.startsWith('- ')) {
      labels.push(line.slice(2).replace(/:.*$/s, ''));
    }
  }
  return sections;
}

type GuideBlock = Readonly<{
  kind: 'heading' | 'bullet' | 'paragraph';
  h2: string;
  /** The `###` heading the block sits under, or '' outside a setting section. */
  h3: string;
  text: string;
}>;

/** The guide as logical blocks: a heading, a bullet with its wrapped lines, or a paragraph. */
function guideBlocks(guide: string): GuideBlock[] {
  type Raw = { kind: GuideBlock['kind']; h2: string; h3: string; lines: string[] };
  const raw: Raw[] = [];
  let h2 = '';
  let h3 = '';
  let open: Raw | undefined;
  for (const line of guide.split('\n')) {
    if (line === '') {
      open = undefined;
    } else if (line.startsWith('#')) {
      if (line.startsWith('## ')) [h2, h3] = [line, ''];
      if (line.startsWith('### ')) h3 = line;
      raw.push({ kind: 'heading', h2, h3, lines: [line] });
      open = undefined;
    } else if (line.startsWith('- ')) {
      open = { kind: 'bullet', h2, h3, lines: [line] };
      raw.push(open);
    } else if (open?.kind === 'bullet' && line.startsWith('  ')) {
      open.lines.push(line);
    } else if (open?.kind === 'paragraph') {
      open.lines.push(line);
    } else {
      open = { kind: 'paragraph', h2, h3, lines: [line] };
      raw.push(open);
    }
  }
  return raw.map(({ kind, h2: group, h3: section, lines }) => ({
    kind,
    h2: group,
    h3: section,
    text: lines.map((line) => line.replace(/^- |^\s+/, '')).join(' '),
  }));
}

/** Intro lines that carry a digit by design; each must still appear in the guide. */
const DIGIT_EXCEPTIONS: readonly Readonly<{ text: string; reason: string }>[] = [
  {
    text: 'Every field is a whole number, at least 1.',
    reason: 'a positivity rule, not a limit (SPEC-limit-register section 5)',
  },
];

/** File names the intro links whose digits are part of the name, not a value; intro only. */
const DIGIT_NAMES: readonly Readonly<{ name: string; reason: string }>[] = [
  {
    name: 'review-config-v1.json',
    reason: "the published schema's file name, which the intro links (G2); its version is no limit",
  },
];

test('each setting section prints its tradeoff as the Why change it line, before what happens', async () => {
  const { budgetGuide } = await import('../../scripts/limits/budget-guide.js');
  const { hardMaximum } = await import('../../src/limits.js');
  const guide = budgetGuide(REGISTER, (id) => hardMaximum(REGISTER, id));
  const settings = adopterSettings(REGISTER);
  expect(settings).toHaveLength(33);
  for (const entry of settings) {
    const section = sectionOf(guide, `### \`${sectionHeading(entry)}\``).replace(/\s+/g, ' ');
    const tradeoff = entry.configurable!.tradeoff!.replaceAll('`', '').replace(/\s+/g, ' ');
    const why = section.replaceAll('`', '').indexOf(`Why change it: ${tradeoff}`);
    expect(why, entry.configurable!.setting).toBeGreaterThan(-1);
    expect(why, entry.configurable!.setting).toBeLessThan(
      section.replaceAll('`', '').indexOf('What happens when the review reaches it:'),
    );
  }
});

test('the guide prints names and citations in register prose as code (code review of #506)', async () => {
  const { readGuide } = await import('../../scripts/limits/budget-guide.js');
  const guide = readGuide()!;
  const packet = sectionOf(guide, '### `limits.coverage.packetChanges`').replace(/\s+/g, ' ');
  expect(packet).toContain('Raise `limits.analysis.maxCalls` with it');
  expect(packet).toContain('at most `limit:analysis.maxUnits` units');
  // No bullet in a setting section leaves a citation, limits path or the input's name bare.
  for (const { kind, h3, text } of guideBlocks(guide)) {
    if (kind !== 'bullet' || h3 === '') continue;
    const outside = text.replace(/`[^`]*`/g, '');
    expect({ h3, outside }).not.toEqual({
      h3,
      outside: expect.stringMatching(
        /(?<![\w-])limit:[A-Za-z]|(?<![\w.])limits\.\w|(?<![\w-])job_timeout_minutes(?![\w-])/,
      ),
    });
  }
});

test('each setting section on disk has exactly the labels the generator writes, in order', async () => {
  const { INPUT_LABELS, LINKED_SETTING_LABELS, SETTING_LABELS, readGuide } =
    await import('../../scripts/limits/budget-guide.js');
  const guide = readGuide() ?? '';
  const labels = sectionLabels(guide);
  expect(labels.size).toBe(adopterSettings(REGISTER).length);
  const { bounds, minimum } = linkedLists(REGISTER);
  const linked = new Set([...bounds, ...minimum]);
  for (const [heading, found] of labels) {
    const name = heading.slice('### `'.length, -'`'.length);
    const expected =
      name === 'job_timeout_minutes'
        ? INPUT_LABELS
        : linked.has(name)
          ? LINKED_SETTING_LABELS
          : SETTING_LABELS;
    expect({ heading, found }).toEqual({ heading, found: [...expected] });
  }
});

test('every digit in the guide is cited, sits in a setting name, or is on a computed line', async () => {
  const { INPUT_LABELS, SETTING_LABELS, readGuide } =
    await import('../../scripts/limits/budget-guide.js');
  const computed: readonly string[] = [
    SETTING_LABELS[1],
    SETTING_LABELS[2],
    SETTING_LABELS[3],
    INPUT_LABELS[2],
  ];
  const { hardMaximum } = await import('../../src/limits.js');
  const value = (id: string) => entryOf(id).value;
  // Each section's entry, by the heading the adopter reads.
  const entries = new Map(
    adopterSettings(REGISTER).map((entry) => {
      const setting = entry.configurable!.setting;
      const name = setting.startsWith('limits.') ? setting : setting.slice('inputs.'.length);
      return [`### \`${name}\``, entry];
    }),
  );
  // The numbers a computed line may print for a section: its default, bounds and floor, each with
  // the whole binary sizes and durations the generator puts beside it (review of L14, N7).
  const allowedIn = (h3: string): number[] => {
    const entry = entries.get(h3)!;
    const bound = entry.configurable!;
    return [
      entry.value,
      bound.minimum === undefined ? 1 : value(bound.minimum),
      value(bound.maximum),
      hardMaximum(REGISTER, entry.id),
      ...(h3 === '### `job_timeout_minutes`' ? [value('job.timeoutFloorMinutes')] : []),
    ];
  };
  const forms = (numbers: readonly number[]) =>
    new Set(
      numbers.flatMap((n) =>
        [1, 1024, 1024 ** 2, 1000, 60_000].map((size) => n / size).filter(Number.isInteger),
      ),
    );
  // A computed line keeps only the computed numbers; any other digit is hand-written.
  const handWritten = (text: string, allowed: ReadonlySet<number>) =>
    text
      .replace(/(?<![\w-])limit:[A-Za-z]\w*(?:\.\w+)+/g, '')
      .replace(/\d[\d,]*/g, (token) => (allowed.has(Number(token.replace(/,/g, ''))) ? '' : token));
  const used = new Set<string>();
  const usedNames = new Set<string>();
  const offending: string[] = [];
  for (const { kind, h2, h3, text } of guideBlocks(readGuide() ?? '')) {
    if (kind === 'heading') {
      if (/\d/.test(text.replace(/`[^`]*`/g, ''))) offending.push(text);
      continue;
    }
    const exception = DIGIT_EXCEPTIONS.find((item) => item.text === text);
    if (exception !== undefined) {
      used.add(exception.text);
      continue;
    }
    if (kind === 'bullet' && computed.includes(text.replace(/:.*$/s, ''))) {
      if (/\d/.test(handWritten(text, forms(allowedIn(h3))))) offending.push(text);
      continue;
    }
    if (kind === 'paragraph' && h2 === '## Joint maximums' && text.endsWith('bounds the sum of:')) {
      const maximum = /`limit:([^`]+)`/.exec(text)![1]!;
      if (/\d/.test(handWritten(text, forms([value(maximum)])))) offending.push(text);
      continue;
    }
    // A citation is `limit:<id>` in backticks or bare, as check.ts's CITATION matches it.
    let bare = text.replace(/(?<![\w-])limit:[A-Za-z]\w*(?:\.\w+)+/g, '');
    // The intro, before the first `## ` heading, may name the listed files.
    if (h2 === '')
      for (const { name } of DIGIT_NAMES)
        if (bare.includes(name)) {
          usedNames.add(name);
          bare = bare.replaceAll(name, '');
        }
    if (/\d/.test(bare)) offending.push(text);
  }
  expect(offending).toEqual([]);
  expect([...used]).toEqual(DIGIT_EXCEPTIONS.map((item) => item.text));
  expect([...usedNames]).toEqual(DIGIT_NAMES.map((item) => item.name));
});

test('the workflow input states its own rules', async () => {
  const { budgetGuide } = await import('../../scripts/limits/budget-guide.js');
  const { hardMaximum } = await import('../../src/limits.js');
  const guide = budgetGuide(REGISTER, (id) => hardMaximum(REGISTER, id));
  // Each `## ` group, from its heading to the next one; `### ` lines do not start a group.
  const groups = guide.split(/\n(?=## )/);
  const inputGroup = groups.find((text) => text.startsWith('## Workflow input\n'));
  expect(inputGroup).toBeDefined();
  const flat = inputGroup!.replace(/\n\s*/g, ' ');
  // G2's rules, written here rather than read from the generator, so a rule the generator drops
  // or gets wrong fails (fresh-context review of L14, B1).
  for (const phrase of [
    'set under `with:`',
    'not in `.github/dependabot-review.json`',
    'with or without a config file',
    'at or above the larger of two lower bounds',
    'GitHub handles a value that is not one',
    'passes it to the action as `job-timeout-minutes`',
    'A fraction, or a number above the maximum or below the floor, stops the job before any read.',
    'fails the review config with category `limits`, naming the input',
    'never on a `limits` field left unset',
    "run within the input's job time",
  ])
    expect(flat, phrase).toContain(phrase);
  // The floor and the minimum print their own values, from the register (review of L14, B2).
  for (const id of ['job.timeoutFloorMinutes', 'job.timeoutMinMinutes']) {
    const bound = entryOf(id);
    expect(flat, id).toContain(
      `\`limit:${id}\`, which is ${bound.value} ${bound.unit} at the defaults`,
    );
  }
  // The input's section appears under its own group only, never under a limits group.
  const inputHeading = '### `job_timeout_minutes`';
  for (const text of groups) {
    if (text.startsWith('## Workflow input\n') || text.startsWith('## Joint maximums\n')) continue;
    expect(text, inputHeading).not.toContain(inputHeading);
  }
  expect(flat).toContain(inputHeading);
  // The response cap is internal: no heading in the guide names it.
  const headings = guide.split('\n').filter((line) => line.startsWith('#'));
  expect(headings.filter((line) => line.includes('maxResponseBytes'))).toEqual([]);
});

test('the workflow input quotes the log lines startup writes, as the action writes them', async () => {
  const { readGuide } = await import('../../scripts/limits/budget-guide.js');
  const { runStartup } = await import('../../src/startup.js');
  // A valid action environment, copied from src/startup.test.ts, live inputs included.
  const valid = {
    INPUT_GITHUB_TOKEN: 'read-token',
    INPUT_APP_TOKEN: 'app-token',
    INPUT_APP_SLUG: 'example-reviewer',
    INPUT_LLM_API_KEY: '',
    INPUT_CI_WORKFLOW: '.github/workflows/ci.yml',
    INPUT_JOB_TIMEOUT_MINUTES: '18',
    GITHUB_REPOSITORY: 'example/consumer',
    GITHUB_REPOSITORY_ID: '101',
    GITHUB_RUN_ID: '501',
    GITHUB_RUN_ATTEMPT: '1',
  };
  const capture = async (environment: Record<string, string>) => {
    const lines: string[] = [];
    await runStartup((line) => lines.push(line), environment);
    return lines;
  };
  // Only the job timeout input is invalid, then every input is invalid.
  const onlyJobTimeout = await capture({ ...valid, INPUT_JOB_TIMEOUT_MINUTES: '20.5' });
  const runtime = await capture({ INPUT_JOB_TIMEOUT_MINUTES: '20.5' });
  expect(onlyJobTimeout).toHaveLength(1);
  expect(runtime).toHaveLength(1);
  expect(onlyJobTimeout[0]).not.toBe(runtime[0]);
  const guide = (readGuide() ?? '').replace(/\s+/g, ' ');
  for (const line of [...onlyJobTimeout, ...runtime])
    expect(guide).toContain(line.replace(/\s+/g, ' '));
  // Each line is quoted beside its own case (fresh-context review of L14, B1).
  expect(guide).toContain(
    `\`${onlyJobTimeout[0]}\` when the input is the only invalid runtime input, and otherwise \`${runtime[0]}\``,
  );
});

test('the guide has a section for every adopter setting and no other', async () => {
  const { readGuide } = await import('../../scripts/limits/budget-guide.js');
  const guide = readGuide()!;
  expect(coverageProblems(REGISTER, guide)).toEqual([]);
  // A missing guide is reported by guideProblems, not here.
  expect(coverageProblems(REGISTER, null)).toEqual([]);
  // A generator that drops the input's section.
  const dropped = guide.replace(/### `job_timeout_minutes`[\s\S]*?(?=\n#{2,3} )/g, '');
  expect(dropped).not.toBe(guide);
  expect(coverageProblems(REGISTER, dropped)).toEqual([
    'docs/budget-guide.md: no section for inputs.job_timeout_minutes',
  ]);
  // A section for a field that is not an adopter setting.
  const extra = guide.replace(
    '## Joint maximums',
    '### `limits.evidence.maxResponseBytes`\n\n## Joint maximums',
  );
  expect(coverageProblems(REGISTER, extra)).toEqual([
    'docs/budget-guide.md: section limits.evidence.maxResponseBytes is not an adopter setting',
  ]);
  // A section the generator writes twice (fresh-context review of L14, N1).
  const maxCalls = sectionOf(guide, '### `limits.analysis.maxCalls`');
  const twice = guide.replace(maxCalls, `${maxCalls}\n${maxCalls}`);
  expect(coverageProblems(REGISTER, twice)).toEqual([
    'docs/budget-guide.md: section limits.analysis.maxCalls appears more than once',
  ]);
  // A heading that is not one code span.
  const notes = guide.replace('## Joint maximums', '### Notes\n\n## Joint maximums');
  expect(coverageProblems(REGISTER, notes)).toEqual([
    'docs/budget-guide.md: heading "Notes" is not one code span',
  ]);
});

test('the settings linked to the workflow input are the ones its bounds and minimum derive from', () => {
  const { bounds, minimum } = linkedLists(REGISTER);
  expect(bounds).toEqual([
    'limits.coverage.packetChanges',
    'limits.evidence.deadlineMs',
    'limits.analysis.requestTimeoutMs',
  ]);
  expect(minimum).toEqual(['limits.evidence.deadlineMs', 'limits.analysis.requestTimeoutMs']);
});

test('the guide names the linked settings in the input section and marks only their sections', async () => {
  const { readGuide } = await import('../../scripts/limits/budget-guide.js');
  const guide = readGuide()!;
  const { bounds, minimum } = linkedLists(REGISTER);
  const flat = (text: string) => text.replace(/\n\s*/g, ' ');
  const inputText = flat(sectionOf(guide, '### `job_timeout_minutes`'));
  // The code spans between a link line's label and the next line.
  const spans = (label: RegExp) =>
    [...(label.exec(inputText)?.[1] ?? '').matchAll(/`([^`]+)`/g)].map((m) => m[1]);
  // Each link is its own bullet, so a `- ` marker follows the first list's period once flattened.
  expect(spans(/Settings whose bounds derive from it: (.*?)\. - Fields its minimum/)).toEqual(
    bounds,
  );
  expect(spans(/Fields its minimum derives from: (.*?)\. - Why change it/)).toEqual(minimum);
  // Every other section that names the input's link is one of the linked settings, and each linked one has the line.
  const linked = new Set([...bounds, ...minimum]);
  for (const [, heading] of guide.matchAll(/^### `([^`]+)`$/gm)) {
    if (heading === 'job_timeout_minutes') continue;
    const setting = heading.startsWith('limits.') ? heading : `inputs.${heading}`;
    const section = flat(sectionOf(guide, `### \`${heading}\``));
    const hasLine = section.includes('Derived from the job timeout: ');
    expect({ heading, hasLine }).toEqual({ heading, hasLine: linked.has(setting) });
    // Each clause appears exactly when its list holds the setting (review of L14, N2).
    const clauses = {
      bounds: section.includes('its bounds derive from `job_timeout_minutes`'),
      minimum: section.includes("`job_timeout_minutes`'s minimum derives from it"),
    };
    expect({ heading, clauses }).toEqual({
      heading,
      clauses: { bounds: bounds.includes(setting), minimum: minimum.includes(setting) },
    });
  }
});

test('the guide intro names both places a setting lives and links the schema and the register', async () => {
  const { readGuide } = await import('../../scripts/limits/budget-guide.js');
  const guide = readGuide()!;
  const intro = guide.slice(0, guide.indexOf('## How the settings are checked'));
  // The checks section says its rules are for the limits fields (G2; review of L14, N6).
  const checks = guide.slice(
    guide.indexOf('## How the settings are checked'),
    guide.indexOf('\n## ', guide.indexOf('## How the settings are checked') + 1),
  );
  expect(checks.replace(/\s+/g, ' ')).toContain(
    'The rules below apply to the fields under `limits`. The workflow input has its own rules, under [Workflow input](#workflow-input).',
  );
  for (const text of [
    '](../schemas/review-config-v1.json)',
    '](../src/limits.ts)',
    '](#workflow-input)',
    '.github/dependabot-review.json',
    'job_timeout_minutes',
  ])
    expect(intro, text).toContain(text);
  // Each relative link resolves from docs/, where the guide is written.
  const targets = [...intro.matchAll(/\]\(([^)]+)\)/g)].map((m) => m[1]!);
  const relative = targets.filter((target) => !target.startsWith('#'));
  expect(relative.sort()).toEqual(['../schemas/review-config-v1.json', '../src/limits.ts']);
  for (const target of relative) expect(existsSync(join(ROOT, 'docs', target)), target).toBe(true);
});

test('the adoption doc links the budget guide', () => {
  const adoption = readFileSync(join(ROOT, 'docs/adoption-setup.md'), 'utf8');
  expect(adoption).toMatch(/\[[^\]]+\]\(budget-guide\.md\)/);
});

function withEffect(id: string, effect: string): Map<string, Limit> {
  return new Map(
    [...REGISTER].map(([key, entry]): [string, Limit] => [
      key,
      key === id ? { ...entry, effect } : entry,
    ]),
  );
}

test('the adopter settings are the 32 limits fields and the job timeout input', () => {
  const settings = adopterSettings(REGISTER);
  expect(settings).toHaveLength(33);
  expect(
    settings.filter((entry) => entry.configurable!.setting.startsWith('limits.')),
  ).toHaveLength(32);
  expect(settings.map((entry) => entry.configurable!.setting)).toContain(
    'inputs.job_timeout_minutes',
  );
  expect(settings.map((entry) => entry.id)).not.toContain('evidence.envelope.maxResponseBytes');
});

test('no adopter setting effect states a value or source path by hand', () => {
  expect(valueProblems(REGISTER)).toEqual([]);
});

test.each([
  [
    'advisory.discovery.spellingCeiling',
    'A name with more spellings than the setting (more than 5 separators at the default) is unsupported before any request.',
  ],
  [
    'context.maxTotalSourceReadBytes',
    'When the 1 MiB budget is spent, later files are not read. Reason total-read-limit is recorded and collection stops; facts already found are kept (partial).',
  ],
  [
    'w2.uv.maxRoots',
    'Configured roots above the cap make the input invalid (src/evidence/uv.ts:173); discovered roots past the cap are not read and each adds a budget gap.',
  ],
  ['analysis.maxCalls', `${entryOf('analysis.maxCalls').effect} See src/analysis.ts.`],
  // Fresh-context review of L14, N3: the rule's reach, pinned.
  ['analysis.maxCalls', `${entryOf('analysis.maxCalls').effect} See ./src/analysis.ts.`],
  ['analysis.maxCalls', `${entryOf('analysis.maxCalls').effect} See ../src/analysis.ts.`],
  ['analysis.maxCalls', `${entryOf('analysis.maxCalls').effect} See scripts/limits/check.ts.`],
  ['analysis.maxCalls', `${entryOf('analysis.maxCalls').effect} See tests/limits/x.test.ts.`],
  ['analysis.maxCalls', `${entryOf('analysis.maxCalls').effect} A \`20\` call cap.`],
  ['analysis.maxCalls', `${entryOf('analysis.maxCalls').effect} Replies stay under 4MiB.`],
  [
    'analysis.maxCalls',
    `${entryOf('analysis.maxCalls').effect} See limit:analysis.maxUnits, about 5 units.`,
  ],
])('an effect that states a value or source path by hand is a problem (%s)', (id, effect) => {
  const problems = valueProblems(withEffect(id, effect));
  expect(problems).toHaveLength(1);
  expect(problems[0]).toContain(`limit:${id}: effect`);
});

test('a limit citation may carry digits in an effect', () => {
  const effect = `Calls above the cap are refused, as limit:w2.uv.maxRoots roots are.`;
  expect(valueProblems(withEffect('analysis.maxCalls', effect))).toEqual([]);
});

test('an internal setting is not checked for hand-written values', () => {
  const effect = 'Responses above 1 MiB are refused.';
  expect(valueProblems(withEffect('evidence.envelope.maxResponseBytes', effect))).toEqual([]);
});

function withTradeoff(id: string, tradeoff: string | undefined): Map<string, Limit> {
  return new Map(
    [...REGISTER].map(([key, entry]): [string, Limit] => {
      if (key !== id) return [key, entry];
      const configurable = { ...entry.configurable! };
      if (tradeoff === undefined) delete configurable.tradeoff;
      else configurable.tradeoff = tradeoff;
      return [key, { ...entry, configurable }];
    }),
  );
}

test('every adopter setting has a tradeoff, and none is hand-written', () => {
  expect(tradeoffProblems(REGISTER)).toEqual([]);
  expect(valueProblems(REGISTER)).toEqual([]);
});

test('an adopter setting without a tradeoff is a problem', () => {
  const problems = tradeoffProblems(withTradeoff('analysis.maxCalls', undefined));
  expect(problems).toEqual([expect.stringContaining('limit:analysis.maxCalls')]);
  expect(problems).toHaveLength(1);
});

test('a blank tradeoff is a problem', () => {
  const problems = tradeoffProblems(withTradeoff('analysis.maxCalls', '   '));
  expect(problems).toHaveLength(1);
  expect(problems[0]).toContain('limit:analysis.maxCalls');
});

test('an internal setting may not carry a tradeoff', () => {
  const problems = tradeoffProblems(
    withTradeoff('evidence.envelope.maxResponseBytes', 'Lower it to save memory.'),
  );
  expect(problems).toHaveLength(1);
  expect(problems[0]).toContain('limit:evidence.envelope.maxResponseBytes');
});

test('a tradeoff that states the default by hand is a problem', () => {
  const original = entryOf('analysis.maxCalls').configurable!.tradeoff!;
  const tradeoff = `${original} The default is ${entryOf('analysis.maxCalls').value}.`;
  const problems = valueProblems(withTradeoff('analysis.maxCalls', tradeoff));
  expect(problems).toHaveLength(1);
  expect(problems[0]).toContain('limit:analysis.maxCalls: tradeoff');
});

test('a tradeoff that names a source path is a problem', () => {
  const original = entryOf('analysis.maxCalls').configurable!.tradeoff!;
  const problems = valueProblems(
    withTradeoff('analysis.maxCalls', `${original} See src/analysis.ts.`),
  );
  expect(problems).toHaveLength(1);
  expect(problems[0]).toContain('tradeoff');
});

test('check:limits runs every budget guide rule', async () => {
  // Fresh-context review of L14, N4: dropping a rule from the list main() runs must fail here.
  const { budgetGuide, readGuide } = await import('../../scripts/limits/budget-guide.js');
  const { hardMaximum } = await import('../../src/limits.js');
  const guide = readGuide()!;
  const as = () => guide;
  expect(budgetGuideProblems(REGISTER, as, guide)).toEqual([]);
  const noTradeoff = withTradeoff('analysis.maxCalls', undefined);
  expect(budgetGuideProblems(noTradeoff, as, guide)).toEqual([
    expect.stringContaining('limit:analysis.maxCalls: an adopter setting needs a tradeoff'),
  ]);
  // Generated for real, the register without a tradeoff is reported, not thrown (code review of
  // #506): check:limits generates the guide before it prints any problem.
  expect(
    budgetGuideProblems(
      noTradeoff,
      () => budgetGuide(noTradeoff, (id) => hardMaximum(REGISTER, id)),
      guide,
    ),
  ).toEqual([
    expect.stringContaining('limit:analysis.maxCalls: an adopter setting needs a tradeoff'),
    expect.stringContaining('docs/budget-guide.md: the register cannot be generated into a guide'),
  ]);
  const handValue = withEffect('analysis.maxCalls', 'At most 32 calls are sent.');
  expect(budgetGuideProblems(handValue, as, guide)).toEqual([
    expect.stringContaining('limit:analysis.maxCalls: effect states a value'),
  ]);
  const renamed = withEffect('analysis.maxCalls', 'Raise limits.analysis.calls too.');
  expect(budgetGuideProblems(renamed, as, guide)).toEqual([
    'limit:analysis.maxCalls: effect names limits.analysis.calls, which is not an adopter setting',
  ]);
  const edited = guide.replace('### `limits.analysis.maxCalls`', '### `limits.analysis.calls`');
  expect(budgetGuideProblems(REGISTER, as, edited)).toEqual([
    'docs/budget-guide.md: differs from the register; run npm run limits:guide',
    'docs/budget-guide.md: section limits.analysis.calls is not an adopter setting',
    'docs/budget-guide.md: no section for limits.analysis.maxCalls',
  ]);
});

test('a setting whose minimum derives from the job timeout is linked to the input', async () => {
  // Fresh-context review of L14, N5: no register entry has a minimum that derives from the input,
  // so this fixture gives one setting such a minimum and checks the guide links it.
  const { budgetGuide } = await import('../../scripts/limits/budget-guide.js');
  const { hardMaximum } = await import('../../src/limits.js');
  expect(derivesFrom(REGISTER, 'job.budget', INPUT_ENTRY)).toBe(true);
  const workflows = entryOf('w2.actions.maxWorkflows');
  const fixture = new Map(REGISTER);
  fixture.set(workflows.id, {
    ...workflows,
    configurable: { ...workflows.configurable!, minimum: 'job.budget' },
  });
  const { bounds } = linkedLists(fixture);
  expect(bounds).toContain('limits.coverage.workflows');
  const guide = budgetGuide(fixture, (id) => hardMaximum(REGISTER, id)).replace(/\n\s*/g, ' ');
  const input = sectionOf(guide, '### `job_timeout_minutes`');
  const listed = /Settings whose bounds derive from it: (.*?)\. - /.exec(input)?.[1] ?? '';
  expect([...listed.matchAll(/`([^`]+)`/g)].map((m) => m[1])).toEqual(bounds);
  expect(sectionOf(guide, '### `limits.coverage.workflows`')).toContain(
    'its bounds derive from `job_timeout_minutes`',
  );
});

test('a workflow input the guide has no rules for is a problem, not a borrowed job timeout section', async () => {
  // Code review of #506: every inputs.* section printed the job timeout's floor, rules and links.
  const { budgetGuide, readGuide } = await import('../../scripts/limits/budget-guide.js');
  const { hardMaximum } = await import('../../src/limits.js');
  const calls = entryOf('analysis.maxCalls');
  const fixture = new Map(REGISTER);
  fixture.set(calls.id, {
    ...calls,
    configurable: { ...calls.configurable!, setting: 'inputs.max_calls' },
  });
  const guide = readGuide()!;
  const problems = budgetGuideProblems(
    fixture,
    () => budgetGuide(fixture, (id) => hardMaximum(REGISTER, id)),
    guide,
  );
  expect(problems).toContain(
    'docs/budget-guide.md: the register cannot be generated into a guide: inputs.max_calls: the guide has rules only for the job timeout input; give it rules for this input first',
  );
});

test('adopter text names only settings that exist (code review of #506)', () => {
  expect(settingNameProblems(REGISTER)).toEqual([]);
  const original = entryOf('packet.changes').configurable!.tradeoff!;
  const named = (tradeoff: string) => settingNameProblems(withTradeoff('packet.changes', tradeoff));
  // A renamed field, a group with no setting, and an input that does not exist.
  expect(named(original.replace('limits.analysis.maxCalls', 'limits.analysis.calls'))).toEqual([
    'limit:packet.changes: tradeoff names limits.analysis.calls, which is not an adopter setting',
  ]);
  expect(named(`${original} See limits.budgets.`)).toEqual([
    'limit:packet.changes: tradeoff names limits.budgets, which is not an adopter setting',
  ]);
  expect(named(`${original} Raise max_reviews too.`)).toEqual([
    'limit:packet.changes: tradeoff names max_reviews, which is not an adopter setting',
  ]);
  // A real group, a real input, a listed term, and a citation are all fine.
  expect(
    named(
      `${original} See limits.githubRequests, job_timeout_minutes, call_budget and limit:w2.session.maxPages.`,
    ),
  ).toEqual([]);
});

test('the request and byte groups state their shared rules once, before their sections', async () => {
  // Better-documents review of the tradeoff strings: rules every setting in a group shares are
  // stated once for the group, not repeated in each tradeoff.
  const { readGuide } = await import('../../scripts/limits/budget-guide.js');
  const guide = readGuide()!;
  const lead = (title: string) => {
    const start = guide.indexOf(`## ${title}\n`);
    expect(start, title).toBeGreaterThan(-1);
    return guide.slice(start, guide.indexOf('\n### ', start)).replace(/\s+/g, ' ');
  };
  expect(lead('GitHub requests')).toContain('They share `limit:github.token.requestCapMax`');
  expect(lead('Evidence bytes')).toContain("raises the review packet's cap, `limit:packet.bytes`");
  // No tradeoff repeats a group's shared maximum.
  for (const entry of adopterSettings(REGISTER))
    expect(entry.configurable!.tradeoff, entry.id).not.toMatch(
      /requestCapMax|maxEvidenceRetainedBytes/,
    );
  // The terms the tradeoffs rely on are defined.
  const terms = guide.slice(
    guide.indexOf('## Terms used below'),
    guide.indexOf('## How the settings'),
  );
  for (const term of [
    'The review packet',
    'A reader',
    'A unit',
    'Quota',
    "Not checked within the review's limits",
  ])
    expect(terms.replace(/\s+/g, ' '), term).toContain(term);
});
