import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ajv } from 'ajv';
import { expect, test } from 'vite-plus/test';
import { runAtJobTimeout } from './budget.js';
import {
  configRegister,
  loadTrustedReviewConfig,
  parseReviewConfig,
  runsWith,
  type ReviewConfig,
} from './config.js';
import {
  DEFINITIONS,
  REGISTER,
  buildRegister,
  checkSettings,
  hardMaximum,
  limit,
  settingProblems,
  withRunLimits,
  type Limit,
  type LimitDefinition,
  type LimitId,
} from './limits.js';

// SPEC-limit-register section 5 and its Verification section, Amended L12 (#384): each adopter
// setting under `limits` is validated against the register built at the file's settings, never
// clamped, and an explicit setting survives a change to its default.

const FILE = '.github/dependabot-review.json';
const schema = JSON.parse(
  readFileSync(new URL('../schemas/review-config-v1.json', import.meta.url), 'utf8'),
);
const validateSchema = new Ajv({ strict: true, ownProperties: true }).compile(schema);

/** The settings the file may set: every config entry whose setting is a `limits.` field. */
const SETTINGS = [...REGISTER.values()].filter((entry) =>
  entry.configurable?.setting.startsWith('limits.'),
);
const field = (entry: Limit) => entry.configurable!.setting;

function document(settings: Readonly<Record<string, number>>, extra: object = {}): string {
  const limits: Record<string, Record<string, number>> = {};
  for (const [path, value] of Object.entries(settings)) {
    const [, group, name] = path.split('.');
    (limits[group] ??= {})[name] = value;
  }
  return JSON.stringify({ version: 1, ...extra, limits });
}

function parsed(text: string, definitions?: readonly LimitDefinition[]) {
  const result = parseReviewConfig(text, definitions);
  if (!result.ok) throw new Error(`expected valid config: ${JSON.stringify(result.error)}`);
  return result;
}

const limitsError = (fieldName: string, bound: string, shares: string[] = []) => ({
  ok: false,
  error: { file: FILE, category: 'limits', field: fieldName, bound, with: shares },
});

/** The members of a joint maximum a file leaves unset, as `with` names them. */
const unsetMembers = (bound: string, ...set: string[]) =>
  SETTINGS.filter(
    (entry) =>
      entry.configurable!.joint === true &&
      entry.configurable!.maximum === bound &&
      !set.includes(field(entry)),
  ).map((entry) => `${field(entry)} (default)`);

test('the schema lists exactly the register settings, each an integer of at least 1 with its default', () => {
  expect(SETTINGS).toHaveLength(32);
  const listed = Object.entries(schema.properties.limits.properties).flatMap(([group, node]) =>
    Object.entries((node as { properties: Record<string, object> }).properties).map(
      ([name, property]) => [`limits.${group}.${name}`, property] as const,
    ),
  );
  expect(listed.map(([path]) => path).sort()).toEqual(SETTINGS.map(field).sort());
  for (const [path, property] of listed) {
    const entry = SETTINGS.find((setting) => field(setting) === path)!;
    expect(property).toEqual({
      type: 'integer',
      minimum: 1,
      default: entry.value,
      description: expect.stringContaining(`Register entry ${entry.id} `),
    });
    expect(property).not.toHaveProperty('maximum');
    // A setting that follows its maximum (#480) says so, and that writing the default pins it.
    const follows = entry.configurable?.followsMaximum === true;
    expect(
      (property as { description: string }).description.includes('it follows its hard maximum'),
      path,
    ).toBe(follows);
    if (follows)
      expect((property as { description: string }).description).toContain(
        'writing it explicitly pins the value',
      );
  }
  // The response cap and the job timeout are configurable entries but never fields: the job
  // timeout is a reusable-workflow input (SPEC-limit-register, Job Timeout Input Amendment J2).
  for (const id of [
    'evidence.envelope.maxResponseBytes',
    'workflow.dependabotReview.review.timeoutMinutes',
  ]) {
    expect(REGISTER.get(id)?.configurable, id).toBeDefined();
    expect(SETTINGS.map((entry) => entry.id)).not.toContain(id);
  }
  expect(schema.properties.context.properties.excerptFiles).not.toHaveProperty('maxItems');
});

const contract: { name: string; value: unknown; valid: boolean }[] = [
  { name: 'empty limits', value: { version: 1, limits: {} }, valid: true },
  { name: 'empty group', value: { version: 1, limits: { analysis: {} } }, valid: true },
  {
    name: 'one setting',
    value: { version: 1, limits: { analysis: { maxCalls: 4 } } },
    valid: true,
  },
  { name: 'limits null', value: { version: 1, limits: null }, valid: false },
  { name: 'limits array', value: { version: 1, limits: [] }, valid: false },
  { name: 'unknown group', value: { version: 1, limits: { synthetic: {} } }, valid: false },
  { name: 'group null', value: { version: 1, limits: { analysis: null } }, valid: false },
  {
    name: 'unknown setting',
    value: { version: 1, limits: { analysis: { 'synthetic-private-key': 1 } } },
    valid: false,
  },
  {
    name: 'response cap is not a field',
    value: { version: 1, limits: { evidence: { responseBytes: 1 } } },
    valid: false,
  },
  ...[null, '4', 0, -1, 1.5, true, [], {}].map((value) => ({
    name: `setting ${JSON.stringify(value)}`,
    value: { version: 1, limits: { analysis: { maxCalls: value } } },
    valid: false,
  })),
];

test.each(contract)(
  'the limits document contract agrees with the schema: $name',
  ({ value, valid }) => {
    const result = parseReviewConfig(JSON.stringify(value));
    expect(result.ok).toBe(valid);
    expect(validateSchema(value)).toBe(valid);
    if (!valid) {
      expect(result).toMatchObject({ ok: false, error: { category: 'validation' } });
      expect(JSON.stringify(result)).not.toContain('synthetic');
    }
  },
);

test('a setting past the safe integers is invalid in the parser, which the schema cannot say', () => {
  expect(
    parseReviewConfig(document({ 'limits.analysis.maxCalls': Number.MAX_SAFE_INTEGER + 1 })),
  ).toEqual({
    ok: false,
    error: { file: FILE, category: 'validation', field: 'limits.analysis.maxCalls' },
  });
});

test('a success keeps only the explicit settings and builds the register from them', () => {
  const none = parsed('{"version":1}');
  expect(none.config).not.toHaveProperty('limits');
  expect(configRegister(none.config).get('analysis.maxCalls')?.value).toBe(
    limit('analysis.maxCalls'),
  );
  const some = parsed(document({ 'limits.analysis.maxCalls': 4 }));
  // Defaults are never written into the result.
  expect(some.config.limits).toEqual({ analysis: { maxCalls: 4 } });
  const register = configRegister(some.config);
  expect(register.get('analysis.maxCalls')?.value).toBe(4);
  expect(register.get('analysis.maxConcurrentCalls')?.value).toBe(
    limit('analysis.maxConcurrentCalls'),
  );
  // Values derived from the setting follow it.
  expect(register.get('analysis.maxConcurrentCallsMax')?.value).toBeLessThanOrEqual(4);
  // A reparse in analysis must reach the run's register, and only that one.
  expect(runsWith(none.config)).toBe(true);
  expect(runsWith(some.config)).toBe(false);
  expect(withRunLimits({ definitions: DEFINITIONS, register }, () => runsWith(some.config))).toBe(
    true,
  );
});

// Test 2: a value above the hard maximum fails validation. The maximum is read from the register
// at the test's settings, the others at their defaults; for a joint maximum it is what the joint
// bound leaves after the other settings' defaults (hardMaximum), so this tests the sum.
test.each(SETTINGS.map((entry) => ({ entry, name: field(entry) })))(
  '$name above its hard maximum at the defaults fails with category limits, and the maximum passes',
  ({ entry, name }) => {
    const maximum = hardMaximum(REGISTER, entry.id);
    expect(Number.isSafeInteger(maximum)).toBe(true);
    const at = parseReviewConfig(document({ [name]: maximum }));
    expect(at.ok).toBe(true);
    expect(validateSchema(JSON.parse(document({ [name]: maximum + 1 })))).toBe(true);
    const above = parseReviewConfig(document({ [name]: maximum + 1 }));
    // The model timeout's maximum is the analysis time the default job leaves, so one more
    // millisecond also raises the job timeout's minimum past the default input, whose bound is
    // checked first and names the input (Job Timeout Input Amendment J3, #385).
    if (entry.id === 'analysis.requestTimeoutMs') {
      expect(above).toEqual({
        ok: false,
        error: {
          file: 'the calling workflow',
          category: 'limits',
          field: 'inputs.job_timeout_minutes',
          bound: 'job.timeoutMinMinutes',
          with: [name],
        },
      });
      return;
    }
    expect(above).toMatchObject({ ok: false, error: { category: 'limits', field: name } });
    if (above.ok) return;
    // The bound is the setting's own maximum, or the joint maximum it shares; the evidence
    // deadline reaches the retained-bytes joint maximum first (tested below).
    expect(above.error.bound).toBe(
      entry.id === 'evidence.envelope.totalTimeoutMs'
        ? 'runner.maxEvidenceRetainedBytes'
        : entry.configurable!.maximum,
    );
    // No error echoes a value.
    expect(JSON.stringify(above)).not.toContain(String(maximum + 1));
  },
);

// The evidence deadline's own maximum moves with it, and the retained bytes it scales reach their
// joint maximum first: one more millisecond breaks the joint bound, not its own.
test('one millisecond past the evidence deadline maximum breaks the retained-bytes joint maximum', () => {
  const maximum = hardMaximum(REGISTER, 'evidence.envelope.totalTimeoutMs');
  // Every retained share and cap is unset, and each shares the joint maximum.
  const members = unsetMembers('runner.maxEvidenceRetainedBytes');
  expect(members).toHaveLength(12);
  expect(members[0]).toBe('limits.evidenceBytes.snapshot (default)');
  expect(parseReviewConfig(document({ 'limits.evidence.deadlineMs': maximum + 1 }))).toEqual(
    limitsError('limits.evidence.deadlineMs', 'runner.maxEvidenceRetainedBytes', members),
  );
});

test.each([
  {
    group: 'GitHub request shares',
    first: 'evidence.allocation.transport.snapshot.maxRequests',
    second: 'evidence.allocation.session.maxRequests',
    bound: 'github.token.requestCapMax',
  },
  {
    group: 'heap byte shares',
    first: 'evidence.allocation.transport.snapshot.maxTotalBytes',
    second: 'evidence.allocation.session.maxTotalBytes',
    bound: 'runner.maxEvidenceRetainedBytes',
  },
])(
  'two $group, each within its own maximum, fail together on their joint maximum',
  ({ first, second, bound }) => {
    const [a, b] = [first, second].map((id) => REGISTER.get(id)!);
    const room = hardMaximum(REGISTER, a.id) - a.value;
    const raised = (entry: Limit) => entry.value + Math.ceil(room / 2) + 1;
    for (const entry of [a, b])
      expect(raised(entry)).toBeLessThanOrEqual(hardMaximum(REGISTER, entry.id));
    expect(parseReviewConfig(document({ [field(a)]: raised(a), [field(b)]: raised(b) }))).toEqual(
      limitsError(field(a), bound, [field(b), ...unsetMembers(bound, field(a), field(b))]),
    );
  },
);

test('concurrency and completion tokens each at their maximum break the packet floor together', () => {
  const settings = new Map([
    ['analysis.maxConcurrentCalls', hardMaximum(REGISTER, 'analysis.maxConcurrentCalls')],
    ['analysis.completionTokens', hardMaximum(REGISTER, 'analysis.completionTokens')],
  ]);
  const { problems } = checkSettings(DEFINITIONS, settings);
  expect(problems.map((problem) => problem.kind)).toContain('packet-floor');
  // The token maximum that keeps the floor falls as concurrency rises, so the tokens name it.
  expect(
    parseReviewConfig(
      document({
        'limits.analysis.maxConcurrentCalls': settings.get('analysis.maxConcurrentCalls')!,
        'limits.analysis.completionTokens': settings.get('analysis.completionTokens')!,
      }),
    ),
  ).toEqual(
    limitsError('limits.analysis.completionTokens', 'analysis.completionTokensMax', [
      'limits.analysis.maxConcurrentCalls',
    ]),
  );
});

test('a lowered call cap that leaves the unset concurrency default above its maximum is rejected, naming both', () => {
  expect(parseReviewConfig(document({ 'limits.analysis.maxCalls': 1 }))).toEqual(
    limitsError('limits.analysis.maxCalls', 'analysis.maxConcurrentCallsMax', [
      'limits.analysis.maxConcurrentCalls (default)',
    ]),
  );
  // Setting both is valid: the parser never lets a default follow.
  expect(
    parseReviewConfig(
      document({ 'limits.analysis.maxCalls': 1, 'limits.analysis.maxConcurrentCalls': 1 }),
    ).ok,
  ).toBe(true);
});

test('the snapshot request share keeps its fixed reads and room for one excerpt file', () => {
  const share = 'limits.githubRequests.snapshot';
  const fixed = limit('snapshot.fixedReads');
  expect(parseReviewConfig(document({ [share]: fixed - 1 }))).toEqual(
    limitsError(share, 'snapshot.fixedReads'),
  );
  // At the fixed reads alone no excerpt file fits: a derived value positive at the defaults is not.
  expect(parseReviewConfig(document({ [share]: fixed }))).toEqual(
    limitsError(share, 'context.maxSourceCandidates'),
  );
  expect(parseReviewConfig(document({ [share]: fixed + 1 })).ok).toBe(true);
  // The excerpt count is checked against the share the file sets.
  const files = (count: number) => Array.from({ length: count }, (_, i) => `src/file-${i}.ts`);
  const context = (count: number) => ({ context: { excerptFiles: files(count) } });
  expect(parseReviewConfig(document({ [share]: fixed + 2 }, context(2))).ok).toBe(true);
  expect(parseReviewConfig(document({ [share]: fixed + 2 }, context(3)))).toEqual(
    limitsError('context.excerptFiles', 'context.maxSourceCandidates', [share]),
  );
});

test('each setting at 1 is valid or names the bound it breaks, never a value', () => {
  const broken: Record<string, string> = {};
  for (const entry of SETTINGS) {
    const result = parseReviewConfig(document({ [field(entry)]: 1 }));
    if (result.ok) continue;
    expect(result.error).toMatchObject({ category: 'limits', field: field(entry) });
    broken[field(entry)] = result.error.bound!;
  }
  expect(broken).toEqual({
    'limits.evidence.deadlineMs': 'advisory.discovery.spellingCeilingMax',
    'limits.githubRequests.snapshot': 'snapshot.fixedReads',
    'limits.evidenceBytes.snapshot': 'evidence.allocation.transport.snapshot.maxTotalBytes',
    'limits.coverage.packetChanges': 'packet.changes',
    'limits.coverage.excerptCodeUnits': 'signals.reasonCodeUnits',
    // The unset workflow setting's default needs session reads (limit:w2.actions.maxWorkflowsMax).
    'limits.githubRequests.session': 'w2.actions.maxWorkflowsMax',
    'limits.evidenceBytes.session': 'w2.session.maxResponseBytes',
    'limits.evidenceBytes.registry': 'evidence.envelope.maxResponseBytes',
    'limits.githubRequests.upstream': 'evidence.allocation.upstream.maxRequests',
    'limits.evidenceBytes.upstreamSignal': 'evidence.envelope.maxResponseBytes',
    'limits.analysis.maxCalls': 'analysis.maxConcurrentCallsMax',
  });
});

/**
 * The definitions with each setting that follows its maximum (#480) listing that maximum at the
 * defaults, as the register requires, after another default it depends on moved.
 */
function relisted(definitions: LimitDefinition[]): LimitDefinition[] {
  const following = definitions.filter((entry) => entry.configurable?.followsMaximum === true);
  if (following.length === 0) return definitions;
  // An explicit setting skips the listing check, so the maximums resolve at the moved defaults.
  const register = buildRegister(definitions, new Map(following.map((entry) => [entry.id, 1])));
  return definitions.map((entry): LimitDefinition => {
    if (entry.configurable?.followsMaximum !== true) return entry;
    const value = register.get(entry.configurable.maximum)!.value;
    return { ...entry, value, configurable: { ...entry.configurable, default: value } };
  });
}

/** A copy of the definitions with one setting's default moved, still passing check:limits. */
function withDefault(id: string): { definitions: LimitDefinition[]; old: number; next: number } {
  const old = REGISTER.get(id)!.value;
  const setting = REGISTER.get(id)!.configurable!;
  // A setting that follows its maximum (#480) has the maximum's value as its default, so its
  // default moves when a measured input of the maximum does: a lower rate raises it.
  if (setting.followsMaximum === true) {
    const maximum = REGISTER.get(setting.maximum)!;
    if (maximum.basis.kind !== 'derived') throw new Error(`${setting.maximum}: derived`);
    const measured = maximum.basis.inputs.find(
      (input) => REGISTER.get(input)?.basis.kind === 'measured',
    )!;
    const moved = (DEFINITIONS as readonly LimitDefinition[]).map((entry): LimitDefinition =>
      entry.id === measured ? { ...entry, value: entry.value! * 0.999 } : entry,
    );
    // The listed default must be the new maximum at the defaults, as the register requires.
    const next = buildRegister(moved, new Map([[id, 1]])).get(setting.maximum)!.value;
    const definitions = moved.map((entry): LimitDefinition =>
      entry.id === id
        ? { ...entry, value: next, configurable: { ...entry.configurable!, default: next } }
        : entry,
    );
    expect(() => buildRegister(moved)).toThrow(/must list it at the defaults/u);
    expect(next).toBeGreaterThan(old);
    expect(checkSettings(definitions, new Map()).problems).toEqual([]);
    expect(settingProblems(buildRegister(definitions))).toEqual([]);
    return { definitions, old, next };
  }
  for (const next of [old - 1, old + 1]) {
    const definitions = relisted(
      (DEFINITIONS as readonly LimitDefinition[]).map((entry): LimitDefinition =>
        entry.id === id
          ? { ...entry, value: next, configurable: { ...entry.configurable!, default: next } }
          : entry,
      ),
    );
    const register = buildRegister(definitions);
    if (checkSettings(definitions, new Map()).problems.length === 0) {
      expect(settingProblems(register)).toEqual([]);
      return { definitions, old, next };
    }
  }
  throw new Error(`no valid default change for ${id}`);
}

// Test 3: an explicit setting equal to the old default survives a default change. The run reads
// the register the parse builds, so the run gets the same values.
test.each(SETTINGS.map((entry) => ({ entry, name: field(entry) })))(
  '$name set to the old default keeps it across a default change; unset follows the new default',
  ({ entry, name }) => {
    const { definitions, old, next } = withDefault(entry.id);
    const run = (config: ReviewConfig) => {
      const register = configRegister(config, definitions);
      return withRunLimits({ definitions, register }, () => limit(entry.id as LimitId));
    };
    const unset = parsed('{"version":1}', definitions);
    const kept = parsed(document({ [name]: old }), definitions);
    expect(run(unset.config)).toBe(next);
    expect(run(kept.config)).toBe(old);
    expect(kept.config.limits).toEqual(JSON.parse(document({ [name]: old })).limits);
  },
);

/** Twice the register's large-test allowance: the listing collects every test file once. */
const LIST_TIMEOUT = 2 * limit('tests.largeInventoryRenderTimeoutMs');

// Runtime collection expands table-driven cases and excludes skipped tests.

test(
  'every setting has an enabled below-default or at-minimum run test',
  () => {
    const settingTest = /(?:^| > )(limits\.\S+ (?:below|at) its default):/u;
    const vp = fileURLToPath(new URL('../node_modules/vite-plus/bin/vp', import.meta.url));
    const listed = execFileSync(
      process.execPath,
      [
        vp,
        'test',
        'list',
        'src/',
        '--no-staticParse',
        '--json',
        '--maxWorkers=2',
        '-t',
        settingTest.source,
      ],
      // Listing every test file takes about 17 s alone on a 4-core runner, and more under suite load.
      { cwd: new URL('..', import.meta.url), encoding: 'utf8', timeout: LIST_TIMEOUT },
    );
    const tests = JSON.parse(listed) as { name: string }[];
    const enabled = new Set(tests.map(({ name }) => settingTest.exec(name)?.[1]));
    const required = SETTINGS.map((entry) => {
      const minimum = REGISTER.get(entry.configurable!.minimum ?? '')?.value;
      return `${field(entry)} ${minimum === entry.value ? 'at' : 'below'} its default`;
    });
    expect(required.filter((name) => !enabled.has(name))).toEqual([]);
  },
  LIST_TIMEOUT + limit('tests.largeInventoryRenderTimeoutMs'),
);

// The session cannot open with a byte share below one response, so the share's minimum is the
// session's response cap (L12 review, #384).
test('limits.evidenceBytes.session below the session response cap fails with category limits', () => {
  const cap = REGISTER.get('w2.session.maxResponseBytes')!.value;
  const below = parseReviewConfig(document({ 'limits.evidenceBytes.session': cap - 1 }));
  expect(below).toEqual({
    ok: false,
    error: {
      file: expect.any(String),
      category: 'limits',
      field: 'limits.evidenceBytes.session',
      bound: 'w2.session.maxResponseBytes',
      with: [],
    },
  });
  expect(JSON.stringify(below)).not.toContain(String(cap - 1));
  expect(parseReviewConfig(document({ 'limits.evidenceBytes.session': cap })).ok).toBe(true);
});

// The session request share bounds the workflow setting (L11 D6): a lowered share fails only when
// the workflow setting it then implies is above the new maximum, and names it.
test('a lowered session share fails only when the workflow setting is above the maximum it leaves', () => {
  const at = (session: number) =>
    buildRegister(DEFINITIONS, new Map([['evidence.allocation.session.maxRequests', session]])).get(
      'w2.actions.maxWorkflowsMax',
    )!.value;
  const workflows = limit('w2.actions.maxWorkflows');
  let lowest = limit('evidence.allocation.session.maxRequests');
  while (at(lowest - 1) >= workflows) lowest -= 1;
  expect(parseReviewConfig(document({ 'limits.githubRequests.session': lowest })).ok).toBe(true);
  expect(parseReviewConfig(document({ 'limits.githubRequests.session': lowest - 1 }))).toEqual(
    limitsError('limits.githubRequests.session', 'w2.actions.maxWorkflowsMax', [
      'limits.coverage.workflows (default)',
    ]),
  );
  // Setting the workflows to what the lower share leaves makes it valid.
  expect(
    parseReviewConfig(
      document({
        'limits.githubRequests.session': lowest - 1,
        'limits.coverage.workflows': at(lowest - 1),
      }),
    ).ok,
  ).toBe(true);
});

// L11 exit D1(b), approved by the maintainer on 2026-11-29: the change setting's hard maximum is
// the largest count at which the packet cap holds its floor, within the measured expansion.
test('limits.coverage.packetChanges at its maximum parses, and one more fails with category limits', () => {
  const name = 'limits.coverage.packetChanges';
  const maximum = limit('packet.changesMax');
  expect(maximum).toBeGreaterThanOrEqual(158);
  expect(hardMaximum(REGISTER, 'packet.changes')).toBe(maximum);
  const at = parsed(document({ [name]: maximum }));
  expect(at.config.limits).toEqual({ coverage: { packetChanges: maximum } });
  const register = configRegister(at.config);
  expect(register.get('packet.changes')?.value).toBe(maximum);
  expect(register.get('packet.bytes')!.value).toBeGreaterThanOrEqual(
    register.get('packet.floorBytes')!.value,
  );
  // The change maximum follows the job timeout through the analysis time, so the input shares it.
  expect(parseReviewConfig(document({ [name]: maximum + 1 }))).toEqual(
    limitsError(name, 'packet.changesMax', ['inputs.job_timeout_minutes']),
  );
  // More changes lower what the other heap settings may take, as checkSettings evaluates them:
  // the retained-bytes joint maximum, the concurrency and token maxima, and the packet cap.
  const heapBounds = [
    'runner.maxEvidenceRetainedBytes',
    'analysis.maxConcurrentCallsMax',
    'analysis.completionTokensMax',
    'packet.bytes',
  ] as const;
  const atChanges = (changes: number) => {
    const { register: built, problems } = checkSettings(
      DEFINITIONS,
      new Map([['packet.changes', changes]]),
    );
    expect(problems, String(changes)).toEqual([]);
    return heapBounds.map((id) => built.get(id)!.value);
  };
  // Above the default by enough to lower the concurrency maximum.
  const example = 320;
  const [base, raised, top] = [limit('packet.changes'), example, maximum].map(atChanges);
  for (const [i, id] of heapBounds.entries()) {
    expect(raised[i], id).toBeLessThanOrEqual(base[i]);
    expect(top[i], id).toBeLessThanOrEqual(raised[i]);
  }
  expect(raised[0]).toBeLessThan(base[0]);
  expect(top[0]).toBeLessThan(raised[0]);
  expect(raised[1]).toBeLessThan(base[1]);
  // At the change maximum the other heap settings are held at their defaults: one more call in
  // flight breaks its own maximum, and the change setting at the example with the concurrency maximum of
  // the defaults is refused on the change maximum it lowers, naming both.
  expect(top[1]).toBe(limit('analysis.maxConcurrentCalls'));
  expect(
    parseReviewConfig(document({ [name]: example, 'limits.analysis.maxConcurrentCalls': base[1] })),
  ).toEqual(
    limitsError(name, 'packet.changesMax', [
      'inputs.job_timeout_minutes',
      'limits.analysis.maxConcurrentCalls',
    ]),
  );
});

// SPEC-limit-register, Change Default Amendment K4 (#583): the relaunch heap is sized at the defaults,
// so raising the change default lowers the joint evidence maximum even where the config sets 128.
test('a byte share at the joint maximum of the earlier change default fails with packetChanges at 128, and one at the current maximum passes', () => {
  const changes = 'limits.coverage.packetChanges';
  const share = 'limits.evidenceBytes.session';
  const joint = 'runner.maxEvidenceRetainedBytes';
  const register = configRegister(parsed(document({ [changes]: 128 })).config);
  // What the other settings under the joint maximum leave for this share.
  const others = [...register.values()]
    .filter((entry) => entry.configurable?.joint && entry.configurable.maximum === joint)
    .filter((entry) => entry.configurable?.setting !== share)
    .reduce((sum, entry) => sum + entry.value, 0);
  const current = register.get(joint)!.value - others;
  // The joint maximum while the default was 128, as src/limits.test.ts pinned it.
  const fall = 106_486_848 - register.get(joint)!.value;
  expect(fall).toBeGreaterThan(0);
  expect(parseReviewConfig(document({ [changes]: 128, [share]: current })).ok).toBe(true);
  // At the old maximum the packet falls below its floor at 128 changes, which is reported first
  // since the upstream disposition joined the floor (#607).
  for (const [over, bound] of [
    [1, joint],
    [fall, 'packet.changesMax'],
  ] as const) {
    const failed = parseReviewConfig(document({ [changes]: 128, [share]: current + over }));
    expect(failed, String(over)).toMatchObject({
      ok: false,
      error: { category: 'limits', bound },
    });
    expect(JSON.stringify(failed)).toContain(share);
  }
});

// SPEC-limit-register, Job Timeout Input Amendment J3 (#385): the job timeout input and the file's
// settings form one settings map, and the input's minimum is checked before any other bound, on
// every run, with or without a config file.
const JOB_TIMEOUT = 'workflow.dependabotReview.review.timeoutMinutes';
const INPUT = 'inputs.job_timeout_minutes';
/** Where a workflow input is set: the caller's workflow, not the config file (code review of #494). */
const INPUT_SOURCE = 'the calling workflow';
const minimum = limit('job.timeoutMinMinutes');

test('a job timeout input below its minimum fails the config with limits, naming the input', () => {
  const below = withRunLimits(runAtJobTimeout(minimum - 1), () =>
    parseReviewConfig(document({ 'limits.analysis.maxCalls': 5 })),
  );
  expect(below).toMatchObject({
    ok: false,
    error: { file: INPUT_SOURCE, category: 'limits', field: INPUT, bound: 'job.timeoutMinMinutes' },
  });
  const at = withRunLimits(runAtJobTimeout(minimum), () =>
    parseReviewConfig(document({ 'limits.analysis.maxCalls': 5 })),
  );
  expect(at.ok).toBe(true);
});

test('a job timeout input below its minimum is named before a file setting past its own maximum', () => {
  // J3: the input's bound ranks before any other, including a file setting's own maximum, which
  // the file sets explicitly and would otherwise be named first.
  const over = { 'limits.coverage.excerptCodeUnits': limit('packet.excerptCodeUnitsMax') + 1 };
  expect(parseReviewConfig(document(over))).toMatchObject({
    ok: false,
    error: { field: 'limits.coverage.excerptCodeUnits' },
  });
  const both = withRunLimits(runAtJobTimeout(minimum - 1), () => parseReviewConfig(document(over)));
  expect(both).toMatchObject({
    ok: false,
    error: { category: 'limits', field: INPUT, bound: 'job.timeoutMinMinutes' },
  });
});

test('a job timeout input at its default is named when file settings raise its minimum', () => {
  // GitHub fills in the workflow default, so an input of the default value is still the job's
  // timeout and is checked first (code review of #494).
  const raised = {
    'limits.evidence.deadlineMs': 468_101,
    'limits.analysis.requestTimeoutMs': 330_000,
  };
  const result = withRunLimits(runAtJobTimeout(limit(JOB_TIMEOUT)), () =>
    parseReviewConfig(document(raised)),
  );
  expect(result).toMatchObject({
    ok: false,
    error: { category: 'limits', field: INPUT, bound: 'job.timeoutMinMinutes' },
  });
});

test('a job timeout input below its minimum fails a run with no config file', async () => {
  const root = await fs.mkdtemp(join(tmpdir(), 'no-config-'));
  try {
    const below = await withRunLimits(runAtJobTimeout(minimum - 1), () =>
      loadTrustedReviewConfig(root),
    );
    // No config file exists, so the error names the calling workflow, never the missing file.
    expect(below).toMatchObject({
      ok: false,
      error: {
        file: INPUT_SOURCE,
        category: 'limits',
        field: INPUT,
        bound: 'job.timeoutMinMinutes',
      },
    });
    const at = await withRunLimits(runAtJobTimeout(minimum), () => loadTrustedReviewConfig(root));
    expect(at).toMatchObject({ ok: true, origin: 'missing' });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('a lower evidence deadline lowers the job timeout minimum, so the input then passes', () => {
  const lower = { 'limits.evidence.deadlineMs': limit('evidence.envelope.totalTimeoutMs') / 2 };
  const result = withRunLimits(runAtJobTimeout(minimum - 1), () =>
    parseReviewConfig(document(lower)),
  );
  expect(result.ok).toBe(true);
});

test('a job timeout input at the floor passes with the settings low enough to meet it', () => {
  // With a short evidence deadline and model timeout the minimum falls to the floor, the larger
  // bound there (J2), and an input at it passes. The register's reserves keep the minimum at or
  // above the floor, which check:limits also asserts at the defaults.
  const low = { 'limits.evidence.deadlineMs': 20_000, 'limits.analysis.requestTimeoutMs': 1_000 };
  const floor = limit('job.timeoutFloorMinutes');
  const register = checkSettings(
    DEFINITIONS,
    new Map([
      ['evidence.envelope.totalTimeoutMs', low['limits.evidence.deadlineMs']],
      ['analysis.requestTimeoutMs', low['limits.analysis.requestTimeoutMs']],
    ]),
  ).register;
  expect(register.get('job.timeoutMinMinutes')?.value).toBe(floor);
  const result = withRunLimits(runAtJobTimeout(floor), () => parseReviewConfig(document(low)));
  expect(result.ok, JSON.stringify(result)).toBe(true);
});

test.each([
  ['lowered', minimum],
  ['raised', limit(JOB_TIMEOUT) + 12],
])(
  'the run register at a %s job timeout input survives the config register and a reparse',
  (_name, minutes) => {
    const config = parsed(document({ 'limits.analysis.maxCalls': 5 })).config;
    const run = runAtJobTimeout(minutes);
    const register = withRunLimits(run, () => configRegister(config));
    expect(register.get(JOB_TIMEOUT)?.value).toBe(minutes);
    expect(register.get('job.window')?.value).toBe(run.register.get('job.window')?.value);
    expect(register.get('job.window')?.value).not.toBe(limit('job.window'));
    expect(register.get('analysis.maxCalls')?.value).toBe(5);
    // A reparse in analysis runs at the config register, which holds the input and the file.
    expect(withRunLimits({ definitions: run.definitions, register }, () => runsWith(config))).toBe(
      true,
    );
  },
);
