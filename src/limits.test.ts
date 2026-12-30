import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vite-plus/test';
import { packetLimits } from './schema.js';
import { COMPARE_PAGE_SIZES, RELEASE_PAGE_SIZES, byteWork } from './evidence/upstream-read.js';
import { DISCOVERY_PAGE_SIZES } from './evidence/advisory-read.js';
import {
  PENDING_AUDIT,
  REGISTER,
  buildRegister,
  checkRegister,
  checkSettings,
  perRun,
  runLimits,
  withRunLimits,
  dependents,
  limit,
  limitEntry,
  settingProblems,
  replyBytesFor,
  hardMaximum,
  heapBytesFor,
  maxRelationshipLimits,
  EXPANSION_HEAP_SERIES,
  ANALYSIS_TIME_SERIES,
  HARM_SLOWER_RUNNER,
  WORK_SUB_UNITS,
  analysisTimeCurve,
  analysisTimeMaximum,
  expansionHeapBytesFor,
  expansionHeapFit,
  unitDerivedBytes,
  UNIT_TEXT,
  Q10_RETAINED_INPUTS,
  type LimitDefinition,
  type LimitId,
} from './limits.js';
import { runAtJobTimeout } from './budget.js';
import {
  COUNTERS,
  harmFit,
  packumentMinTokensPerByte,
  publishTimeCharge,
  publishTimeStop,
  workUnitCost,
  type AtCounts,
  type PublishTimeResults,
  type WorkCharge,
} from '../scripts/probe-parse-cost/core.js';
import { configRegister, parseReviewConfig } from './config.js';
import { settingsDocument } from '../tests/support/settings.js';

/** V8's maximum string length on 64-bit platforms, (1 << 29) - 24 code units. */
const V8_MAX_STRING_LENGTH = 536_870_888;

const unjustified = (id: string, value: number): LimitDefinition => ({
  id,
  value,
  unit: 'count',
  protects: PENDING_AUDIT,
  effect: PENDING_AUDIT,
  basis: { kind: 'unjustified', note: PENDING_AUDIT },
  test: PENDING_AUDIT,
});

const derived = (
  id: string,
  inputs: string[],
  formula: (...values: number[]) => number,
): LimitDefinition => ({
  id,
  unit: 'count',
  protects: PENDING_AUDIT,
  effect: PENDING_AUDIT,
  basis: { kind: 'derived', inputs, formula, description: 'test formula' },
  test: PENDING_AUDIT,
});

test('packetLimits() is a frozen view of the register with the same values and keys', () => {
  const keys = Object.keys(packetLimits()) as (keyof ReturnType<typeof packetLimits>)[];
  for (const key of keys) {
    expect(packetLimits()[key]).toBe(limit(`packet.${key}`));
  }
  expect(Object.isFrozen(packetLimits())).toBe(true);
  const packetIds = [...REGISTER.keys()].filter((id) => id.startsWith('packet.')).sort();
  expect(packetIds).toEqual(keys.map((key) => `packet.${key}`).sort());
  expect(packetIds).toHaveLength(20);
});

test('checkRegister names an entry whose basis kind is not one of the six', () => {
  const guessed = { ...unjustified('guessed', 1), basis: { kind: 'guess', note: 'x' } };
  expect(checkRegister([guessed])).toEqual([expect.stringMatching(/guessed/)]);
  expect(checkRegister([{ ...guessed, basis: { kind: 'safety', reason: 'x' } }])).toEqual([]);
});

const setting = (
  id: string,
  value: number,
  maximum: string,
  extra: Partial<NonNullable<LimitDefinition['configurable']>> = {},
): LimitDefinition => ({
  ...unjustified(id, value),
  basis: { kind: 'config', bears: 'the adopter', approved: 'test' },
  configurable: { setting: `limits.${id}`, default: value, maximum, ...extra },
});

test('a config entry needs its setting, a default equal to its value and defined bounds', () => {
  const max = unjustified('max', 10);
  expect(checkRegister([setting('a', 4, 'max'), max])).toEqual([]);
  expect(checkRegister([{ ...setting('a', 4, 'max'), configurable: undefined }, max])).toEqual([
    expect.stringMatching(/a: a config entry needs configurable/),
  ]);
  expect(checkRegister([{ ...setting('a', 4, 'max'), value: 5 }, max])).toEqual([
    expect.stringMatching(/a: the setting default must equal value/),
  ]);
  expect(checkRegister([setting('a', 4, 'missing')])).toEqual([
    expect.stringMatching(/a: setting bound "missing" is not defined/),
  ]);
  expect(
    checkRegister([
      { ...unjustified('b', 1), configurable: setting('a', 1, 'max').configurable },
      max,
    ]),
  ).toEqual([expect.stringMatching(/b: only a config entry may set configurable/)]);
});

test('a setting that follows its maximum lists that maximum at the defaults, and a cycle through it is reported', () => {
  const follows = (value: number) => setting('a', value, 'max', { followsMaximum: true });
  const definitions = [follows(10), unjustified('max', 10)];
  expect(buildRegister(definitions).get('a')?.value).toBe(10);
  expect(() => buildRegister([follows(9), unjustified('max', 10)])).toThrow(
    /a: a setting that follows its maximum must list it at the defaults \(10\)/u,
  );
  // An explicit setting is kept, and the listed default is not checked against it.
  expect(
    buildRegister([follows(9), unjustified('max', 10)], new Map([['a', 3]])).get('a')?.value,
  ).toBe(3);
  // A maximum derived from its own following setting is a cycle, refused before it resolves.
  expect(checkRegister([follows(10), derived('max', ['a'], (a) => a)])).toEqual([
    'derived cycle: a -> max',
  ]);
  // Every following setting in the register lists its maximum at the defaults.
  const following = [...REGISTER.values()].filter((entry) => entry.configurable?.followsMaximum);
  expect(following.length).toBeGreaterThan(0);
  for (const entry of following) {
    const maximum = limit(entry.configurable!.maximum as LimitId);
    expect(entry.value, entry.id).toBe(maximum);
    expect(entry.configurable!.default, entry.id).toBe(maximum);
  }
});

test('a register built at a setting moves the entries derived from it, and only settings move', () => {
  const definitions = [
    setting('a', 4, 'max'),
    unjustified('max', 10),
    derived('b', ['a'], (a) => a * 3),
  ];
  expect(buildRegister(definitions).get('b')?.value).toBe(12);
  expect(buildRegister(definitions, new Map([['a', 7]])).get('b')?.value).toBe(21);
  expect(() => buildRegister(definitions, new Map([['max', 7]]))).toThrow(
    /max: not an adopter setting/,
  );
});

test('settingProblems checks every setting at the defaults and at its hard maximum', () => {
  const within = buildRegister([setting('a', 4, 'max'), unjustified('max', 10)]);
  expect(settingProblems(within)).toEqual([]);
  const above = buildRegister([setting('a', 12, 'max'), unjustified('max', 10)]);
  expect(settingProblems(above)).toContain('a: above its hard maximum at the defaults');
  const below = buildRegister([
    setting('a', 4, 'max', { minimum: 'min' }),
    unjustified('max', 10),
    unjustified('min', 5),
  ]);
  expect(settingProblems(below)).toContain('a: below its hard minimum at the defaults');
  const joint = buildRegister([
    setting('a', 6, 'max', { joint: true }),
    setting('b', 6, 'max', { joint: true }),
    unjustified('max', 10),
  ]);
  expect(settingProblems(joint)).toContain(
    'max: the settings it bounds sum past it at the defaults',
  );
  // The maximum of one setting may derive from another; raising that one can push it out.
  const coupled = buildRegister([
    setting('a', 4, 'room'),
    setting('b', 4, 'limit'),
    unjustified('limit', 10),
    derived('room', ['b'], (b) => 12 - b),
  ]);
  expect(settingProblems(coupled)).toEqual([
    'a: above its hard maximum with b at its hard maximum',
  ]);
});

test('checkSettings reports each broken bound with the settings that share it, never clamping', () => {
  const definitions = [
    setting('a', 4, 'max', { joint: true }),
    setting('b', 4, 'max', { joint: true }),
    setting('c', 2, 'room', { minimum: 'least' }),
    unjustified('max', 10),
    unjustified('least', 2),
    derived('room', ['a'], (a) => a - 1),
    derived('left', ['b'], (b) => b - 3),
  ];
  expect(checkSettings(definitions, new Map()).problems).toEqual([]);
  const { register, problems } = checkSettings(
    definitions,
    new Map([
      ['a', 2],
      ['b', 9],
      ['c', 1],
    ]),
  );
  // The register keeps every setting as given.
  expect(['a', 'b', 'c'].map((id) => register.get(id)?.value)).toEqual([2, 9, 1]);
  expect(problems).toEqual([
    { kind: 'below-minimum', bound: 'least', setting: 'c', shares: ['c'] },
    { kind: 'joint-maximum', bound: 'max', shares: ['a', 'b'] },
  ]);
  // A lowered setting can push an unset default past a maximum that derives from it, and a
  // derived value positive at the defaults must stay positive.
  expect(checkSettings(definitions, new Map([['a', 2]])).problems).toEqual([
    { kind: 'above-maximum', bound: 'room', setting: 'c', shares: ['a', 'c'] },
  ]);
  expect(checkSettings(definitions, new Map([['b', 3]])).problems).toEqual([
    { kind: 'non-positive', bound: 'left', shares: ['b'] },
  ]);
});

test('a run reads the register it runs with, and perRun builds once per register', async () => {
  const definitions = [setting('a', 4, 'max'), unjustified('max', 10)];
  const run = { definitions, register: buildRegister(definitions, new Map([['a', 7]])) };
  let builds = 0;
  const view = perRun(() => {
    builds++;
    return { maxCalls: limit('analysis.maxCalls') };
  });
  expect(runLimits().register).toBe(REGISTER);
  const lowered = buildRegister(
    [...REGISTER.values()].map(({ value, ...entry }): LimitDefinition =>
      entry.basis.kind === 'derived' ? entry : { ...entry, value },
    ),
    new Map([['analysis.maxCalls', 3]]),
  );
  await withRunLimits({ definitions, register: lowered }, async () => {
    await Promise.resolve();
    expect(limit('analysis.maxCalls')).toBe(3);
    expect(view()).toBe(view());
    expect(view().maxCalls).toBe(3);
  });
  expect(withRunLimits(run, () => runLimits().register.get('a')?.value)).toBe(7);
  expect(view().maxCalls).toBe(REGISTER.get('analysis.maxCalls')?.value);
  expect(limit('analysis.maxCalls')).toBe(REGISTER.get('analysis.maxCalls')?.value);
  expect(builds).toBe(2);
});

test('a derived input that names no entry is reported with both ids and blocks the build', () => {
  const orphan = derived('orphan', ['missing'], (m) => m);
  const problems = checkRegister([orphan]);
  expect(problems).toHaveLength(1);
  expect(problems[0]).toMatch(/orphan/);
  expect(problems[0]).toMatch(/missing/);
  expect(() => buildRegister([orphan])).toThrow(/orphan[\s\S]*missing/);
});

test('derived values resolve in any definition order and dependents follow transitive reads', () => {
  const register = buildRegister([derived('b', ['a'], (a) => a * 3), unjustified('a', 4)]);
  expect(register.get('b')?.value).toBe(12);
  expect(dependents(register, 'a')).toEqual(['b']);

  const chain = buildRegister([
    derived('c', ['b'], (b) => b + 1),
    derived('b', ['a'], (a) => a * 3),
    unjustified('a', 4),
  ]);
  expect(chain.get('c')?.value).toBe(13);
  expect(dependents(chain, 'a')).toEqual(['b', 'c']);
});

test('checkRegister reports duplicate ids, missing values, stray values, and cycles', () => {
  expect(checkRegister([unjustified('a', 1), unjustified('a', 2)])).toEqual([
    expect.stringMatching(/a: duplicate id/),
  ]);
  expect(checkRegister([{ ...unjustified('a', 1), value: undefined }])).toEqual([
    expect.stringMatching(/a: value/),
  ]);
  expect(
    checkRegister([{ ...derived('b', ['a'], (a) => a), value: 3 }, unjustified('a', 1)]),
  ).toEqual([expect.stringMatching(/b: .*value/)]);
  expect(checkRegister([derived('x', ['y'], (y) => y), derived('y', ['x'], (x) => x)])).toEqual([
    expect.stringMatching(/cycle/),
  ]);
});

test('derived limits are wired to the entries they sum or copy', () => {
  expect(dependents(REGISTER, 'evidence.allocation.signals.readers.malware.maxRequests')).toEqual(
    expect.arrayContaining([
      'evidence.allocation.signals.maxRequests',
      'evidence.envelope.maxRequests',
    ]),
  );
  expect(dependents(REGISTER, 'evidence.allocation.registry.maxTotalBytes')).toEqual(
    expect.arrayContaining(['evidence.envelope.maxTotalBytes', 'research.cache.maxTotalBytes']),
  );
  expect(dependents(REGISTER, 'job.budget')).toEqual([
    'analysis.maxAnalysisMs',
    'job.maxAnalysisTimeMs',
    'job.maxEvidenceDeadlineMs',
    'job.window',
    'measureDemand.testTimeoutMs',
    'packet.changesMax',
    'packet.changesTimeMax',
    'startup.maxReportedDurationMs',
  ]);
});

test('the job budget is derived from the job timeout less the app-token step', () => {
  // SPEC-limit-register, Job Timeout Input Amendment J2 (#385): the job timeout input sets the
  // job's timeout; the review step's copies it, and the review gets the job less the app-token step.
  expect(dependents(REGISTER, 'workflow.dependabotReview.review.timeoutMinutes')).toEqual(
    expect.arrayContaining([
      'job.budget',
      'job.window',
      'workflow.dependabotReview.review.steps.1.timeoutMinutes',
    ]),
  );
  expect(dependents(REGISTER, 'workflow.dependabotReview.review.steps.0.timeoutMinutes')).toEqual(
    expect.arrayContaining(['job.budget', 'job.timeoutMinMinutes', 'job.timeoutFloorMinutes']),
  );
  expect(REGISTER.has('job.reviewStepMaxMinutes')).toBe(false);
  // G1 choice 10 raised the default from 18 to 21 minutes (#282).
  expect(limit('job.budget')).toBe(1_080_000);
  expect(limit('workflow.dependabotReview.review.timeoutMinutes')).toBe(21);
  expect(limit('workflow.dependabotReview.review.steps.1.timeoutMinutes')).toBe(21);
});

const MINUTE_MS = 60_000;

test('the job timeout floor holds every read before the config and the time before startup', () => {
  // SPEC-limit-register, Job Timeout Input Amendment J3: the freshness reads at startup and entry,
  // the entry recheck and the snapshot reads up to the config blob, each at the request timeout.
  // G1 planning duty 1 adds the 13 pre-config publication requests and the lag re-read's delay.
  const reads =
    limit('freshness.startupReads') +
    limit('freshness.entryReads') +
    limit('freshness.readsPerCheck') +
    limit('snapshot.preConfigReads') +
    limit('publication.preConfigRequests');
  const milliseconds =
    reads * limit('github.requestTimeoutMs') +
    limit('publication.confirmLagMs') +
    limit('job.preStartupAllowance');
  expect(limit('job.timeoutFloorMinutes')).toBe(
    Math.ceil(milliseconds / MINUTE_MS) +
      limit('workflow.dependabotReview.review.steps.0.timeoutMinutes'),
  );
  // Hand-computed from the approved values: ⌈(26 × 11,639 + 2,000 + 3,870) ÷ 60,000⌉ + 3.
  expect(limit('publication.preConfigRequests')).toBe(13);
  expect(limit('job.timeoutFloorMinutes')).toBe(9);
});

test('the publication reserve holds the comment and terminal paths after analysis', () => {
  // G1 requirement 13: 11 requests for T3 and 9 for T2, each read at one page.
  expect(limit('analysis.publicationReserveMs')).toBe(20 * limit('github.requestTimeoutMs'));
  expect(limit('analysis.publicationReserveMs')).toBe(232_780);
});

/** Evaluates a derived entry's formula at the given inputs, by input id. */
function formulaAt(id: string, inputs: Readonly<Record<string, number>>): number {
  const definition = runLimits().definitions.find((entry) => entry.id === id);
  if (definition?.basis.kind !== 'derived') throw new Error(id);
  return definition.basis.formula(...definition.basis.inputs.map((input) => inputs[input]));
}

test('the job timeout maximum is the token lifetime less the cancel grace, under the hosted-job limit', () => {
  // G1 requirement 16 (#282): ⌊(3,600,000 − 10,000) ÷ 60,000⌋ = 59, by hand from the approved values.
  expect(limit('github.appTokenLifetimeMs')).toBe(3_600_000);
  expect(limit('runner.cancelGraceMs')).toBe(10_000);
  expect(limit('job.timeoutMaxMinutes')).toBe(59);
  expect(limitEntry('workflow.dependabotReview.review.timeoutMinutes').configurable).toMatchObject({
    maximum: 'job.timeoutMaxMinutes',
  });
  const at = (inputs: Record<string, number>) => formulaAt('job.timeoutMaxMinutes', inputs);
  const base = {
    'github.hostedJobMaxMinutes': 360,
    'github.appTokenLifetimeMs': 3_600_000,
    'runner.cancelGraceMs': 10_000,
  };
  // The grace is subtracted before rounding down: a grace of zero gives the full hour.
  expect(at({ ...base, 'runner.cancelGraceMs': 0 })).toBe(60);
  // One millisecond short of a whole minute rounds down.
  expect(at({ ...base, 'runner.cancelGraceMs': 1 })).toBe(59);
  // The hosted-job limit binds when it is the smaller.
  expect(at({ ...base, 'github.hostedJobMaxMinutes': 30 })).toBe(30);
  expect(limit('job.timeoutMaxMinutes')).toBeLessThan(limit('github.hostedJobMaxMinutes'));
  expect(limit('job.timeoutMaxMinutes')).toBeGreaterThanOrEqual(limit('job.timeoutMinMinutes'));
});

test('the job timeout floor counts every term once, each on its own digit', () => {
  // At the defaults the rounding can hide a dropped term, so each term is a whole number of
  // minutes on its own decimal digit.
  expect(
    formulaAt('job.timeoutFloorMinutes', {
      'freshness.startupReads': 1,
      'freshness.entryReads': 10,
      'freshness.readsPerCheck': 100,
      'snapshot.preConfigReads': 1_000,
      'publication.preConfigRequests': 10_000,
      'github.requestTimeoutMs': MINUTE_MS,
      'publication.confirmLagMs': 100_000 * MINUTE_MS,
      'job.preStartupAllowance': 1_000_000 * MINUTE_MS,
      'workflow.dependabotReview.review.steps.0.timeoutMinutes': 10_000_000,
    }),
  ).toBe(11_111_111);
  // The count's own terms, with limit:freshness.readsPerCheck on a digit of its own: the two
  // check points carry it, and the fixed requests sum to 7.
  expect(formulaAt('publication.preConfigRequests', { 'freshness.readsPerCheck': 100 })).toBe(207);
});

test('the job timeout minimum counts every term once, each on its own digit', () => {
  expect(
    formulaAt('job.timeoutMinMinutes', {
      'evidence.envelope.totalTimeoutMs': MINUTE_MS,
      'freshness.readsPerCheck': 10,
      'github.requestTimeoutMs': MINUTE_MS,
      'analysis.requestTimeoutMs': 100 * MINUTE_MS,
      'analysis.publicationReserveMs': 1_000 * MINUTE_MS,
      'job.freshnessAllowance': 10_000 * MINUTE_MS,
      'job.preStartupAllowance': 100_000 * MINUTE_MS,
      'workflow.dependabotReview.review.steps.0.timeoutMinutes': 1_000_000,
    }),
  ).toBe(1_111_111);
});

test('the job timeout minimum holds the evidence deadline, one model call and what follows', () => {
  // J2: summed in milliseconds and rounded up once, plus the app-token step's minutes.
  const milliseconds =
    limit('evidence.envelope.totalTimeoutMs') +
    limit('freshness.readsPerCheck') * limit('github.requestTimeoutMs') +
    limit('analysis.requestTimeoutMs') +
    limit('analysis.publicationReserveMs') +
    limit('job.freshnessAllowance') +
    limit('job.preStartupAllowance');
  expect(limit('job.timeoutMinMinutes')).toBe(
    Math.ceil(milliseconds / MINUTE_MS) +
      limit('workflow.dependabotReview.review.steps.0.timeoutMinutes'),
  );
  expect(limit('job.timeoutFloorMinutes')).toBeLessThanOrEqual(limit('job.timeoutMinMinutes'));
});

test('the job timeout minimum rounds once, so the evidence deadline maximum fits the default job', () => {
  // With the deadline at its hard maximum the terms fill the job window exactly; rounding each
  // term up on its own would put the minimum above the default job timeout.
  // Other bounds (the packet heap) fail at this deadline; only the minimum's value is checked here.
  const register = buildRegister(
    runLimits().definitions,
    new Map([['evidence.envelope.totalTimeoutMs', limit('job.maxEvidenceDeadlineMs')]]),
  );
  expect(register.get('job.timeoutMinMinutes')?.value).toBe(
    limit('workflow.dependabotReview.review.timeoutMinutes'),
  );
});

test('the job timeout minimum follows the evidence deadline and model timeout settings', () => {
  const lower = checkSettings(
    runLimits().definitions,
    new Map([
      ['evidence.envelope.totalTimeoutMs', limit('evidence.envelope.totalTimeoutMs') / 4],
      ['analysis.requestTimeoutMs', limit('analysis.requestTimeoutMs') / 4],
    ]),
  ).register;
  expect(lower.get('job.timeoutMinMinutes')?.value).toBeLessThan(limit('job.timeoutMinMinutes'));
  expect(lower.get('job.timeoutFloorMinutes')?.value).toBe(limit('job.timeoutFloorMinutes'));
});

/** Each copy of a packet limit, paired with the packet entry whose value it mirrors. */
const PACKET_COPIES: readonly [LimitId, LimitId][] = [
  ['context.maxDependencies', 'packet.changes'],
  ['context.maxIdCodeUnits', 'packet.idCodeUnits'],
  ['context.maxPathBytes', 'packet.identityBytes'],
  ['context.maxSourceContextBytes', 'packet.contextBytes'],
  ['context.maxSourceExcerptCodeUnits', 'packet.excerptCodeUnits'],
  ['context.maxSourceFactsPerDependency', 'packet.facts'],
  ['dependabot.maxPathBytes', 'packet.identityBytes'],
];

test('copies wired: a packet copy is a derived mirror of its packet entry', () => {
  for (const [copy, source] of PACKET_COPIES) {
    expect(limitEntry(copy).basis, copy).toMatchObject({ kind: 'derived', inputs: [source] });
    expect(dependents(REGISTER, source), copy).toContain(copy);
    expect(limit(copy), copy).toBe(limit(source));
  }
});

test('copies wired: the candidate bound is one entry read by config and context, and roots have none', () => {
  // The source-root count is deleted (L11, item 9): a root only filters paths already listed.
  expect(REGISTER.has('context.maxSourceRoots' as LimitId)).toBe(false);
  expect(limit('context.maxSourceCandidates')).toBe(193);
  expect(dependents(REGISTER, 'context.maxSourceCandidates')).toEqual([]);
  // The parser reads the bound from the register at the file's settings (L12), context at the run's.
  for (const [file, read] of [
    ['src/config.ts', "'context.maxSourceCandidates'"],
    ['src/context.ts', "limit('context.maxSourceCandidates')"],
  ]) {
    const source = readFileSync(fileURLToPath(new URL(`../${file}`, import.meta.url)), 'utf8');
    expect(source, file).not.toContain('context.maxSourceRoots');
    expect(source, file).toContain(read);
  }
});

test('moved limits that mirror a packet bound are derived from it', () => {
  expect(dependents(REGISTER, 'packet.changes')).toContain('advisories.maxLookups');
  expect(dependents(REGISTER, 'packet.findings')).toContain('research.maxFindings');
  expect(limit('advisories.maxLookups')).toBe(2 * packetLimits().changes);
  expect(limit('research.maxFindings')).toBe(packetLimits().findings);
});

test('the prompt rules move the fixed request and the limits derived from it', () => {
  // SPEC-mistral-transport, Reference Category Revision (#413), decision 3, added 262 bytes to the
  // system prompt, and SPEC-comment-disclosure, section 5, item 1 (#663) added 620. These are every
  // register value that moves with it.
  expect({
    fixedRequestBytes: limit('analysis.fixedRequestBytes'),
    unitBytes: limit('analysis.unitBytes'),
    contextBytes: limit('packet.contextBytes'),
    maxSourceContextBytes: limit('context.maxSourceContextBytes'),
    textBytes: limit('packet.textBytes'),
    sourceBytes: limit('analysis.sourceBytes'),
    excerptCodeUnitsMax: limit('packet.excerptCodeUnitsMax'),
  }).toEqual({
    fixedRequestBytes: 4_584,
    unitBytes: 120_585,
    contextBytes: 120_585,
    maxSourceContextBytes: 120_585,
    textBytes: 3_768,
    sourceBytes: 3_768,
    excerptCodeUnitsMax: 1_256,
  });
});

test('derived packet bounds keep their formulas and the values the analysis caps give', () => {
  const cases: [LimitId, LimitId[], number, number][] = [
    ['packet.relationships', ['packet.changes'], 2 * limit('packet.changes'), 320],
    [
      'packet.textBytes',
      ['analysis.unitBytes', 'packet.listEntries'],
      Math.floor(limit('analysis.unitBytes') / limit('packet.listEntries')),
      3_768,
    ],
    ['packet.contextBytes', ['analysis.unitBytes'], limit('analysis.unitBytes'), 120_585],
  ];
  for (const [id, inputs, expected, previous] of cases) {
    const { basis } = limitEntry(id);
    expect(basis, id).toMatchObject({ kind: 'derived', inputs });
    if (basis.kind !== 'derived') continue;
    expect(basis.formula(...inputs.map((input) => limit(input))), id).toBe(expected);
    expect(limit(id), id).toBe(expected);
    expect(limit(id), id).toBe(previous);
    for (const input of inputs) expect(dependents(REGISTER, input), id).toContain(id);
  }
  // The formulas, not the current inputs, are pinned: a moved input moves the bound.
  const relationships = limitEntry('packet.relationships').basis;
  const textBytes = limitEntry('packet.textBytes').basis;
  if (relationships.kind !== 'derived' || textBytes.kind !== 'derived') throw new Error('derived');
  expect(relationships.formula(100)).toBe(200);
  expect(textBytes.formula(65_536, 30)).toBe(2_184);
});

test('the heap inputs of packet.bytes keep their sources and formula', () => {
  expect(limitEntry('runner.heapBytes').basis).toMatchObject({ kind: 'derived' });
  for (const id of ['runner.heapBytesPerPacketByte', 'runner.heapBytesPerReplyByte'] as const)
    expect(limitEntry(id).basis, id).toMatchObject({
      kind: 'measured',
      command: 'npm run measure:heap',
    });
  const inputs: LimitId[] = [
    'analysis.maxConcurrentCalls',
    'analysis.responseBytes',
    'runner.heapBytesPerReplyByte',
  ];
  const { basis } = limitEntry('analysis.replyHeapBytes');
  expect(basis).toMatchObject({ kind: 'derived', inputs });
  if (basis.kind !== 'derived') throw new Error('derived');
  const [calls, bytes, perByte] = inputs.map((id) => limit(id));
  expect(limit('analysis.replyHeapBytes')).toBe(Math.ceil(calls * bytes * perByte));
  // The formula, not the current inputs, is pinned: a reply cap or concurrency change moves it.
  expect(basis.formula(2, 10, 1.25)).toBe(25);
  expect(basis.formula(2, 10, 1.26)).toBe(26);
  for (const input of inputs)
    expect(dependents(REGISTER, input)).toContain('analysis.replyHeapBytes');
});

test('the evidence-phase heap inputs keep their sources and formula', () => {
  for (const id of [
    'runner.heapBytesPerEvidenceByte',
    'runner.evidenceHeapBytesPerPacketByte',
  ] as const)
    expect(limitEntry(id).basis, id).toMatchObject({
      kind: 'measured',
      command: 'npm run measure:heap',
    });
  const heap = limitEntry('runner.evidenceHeapBytes').basis;
  expect(heap).toMatchObject({
    kind: 'derived',
    inputs: [
      'runner.heapBytes',
      'packet.bytes',
      'runner.evidenceHeapBytesPerPacketByte',
      'runner.evidenceRetainedHeapBytes',
    ],
  });
  if (heap.kind !== 'derived') throw new Error('derived');
  // H − packet × rate − the retained evidence: the heap left for responses in flight.
  expect(heap.formula(1000, 10, 2, 30)).toBe(1000 - 20 - 30);
  const cap = limitEntry('runner.maxEvidenceResponseBytes').basis;
  expect(cap).toMatchObject({
    kind: 'derived',
    inputs: [
      'runner.evidenceHeapBytes',
      'evidence.readsInFlight',
      'runner.heapBytesPerEvidenceByte',
    ],
  });
  if (cap.kind !== 'derived') throw new Error('derived');
  expect(cap.formula(1000, 2, 3)).toBe(166);
  expect(limitEntry('evidence.envelope.maxResponseBytes').configurable).toMatchObject({
    maximum: 'runner.maxEvidenceResponseBytes',
  });
  expect(limit('evidence.envelope.maxResponseBytes')).toBeLessThanOrEqual(
    limit('runner.maxEvidenceResponseBytes'),
  );
  // The packet cap takes the evidence-phase heap the defaults leave, so the response cap's hard
  // maximum is its default: a larger cap would lower limit:packet.bytes, not fit beside it.
  expect(limit('runner.maxEvidenceResponseBytes')).toBe(
    limit('evidence.envelope.maxResponseBytes'),
  );
  expect(hardMaximum(REGISTER, 'evidence.envelope.maxResponseBytes')).toBe(
    limit('evidence.envelope.maxResponseBytes'),
  );
});

test('the Q10 byte shares and retained caps are settings under one joint heap maximum', () => {
  const members = Q10_RETAINED_INPUTS.filter(
    (id) => id !== 'research.maxRetainedBytes' && id !== 'config.maxBytes',
  );
  expect(members).toHaveLength(12);
  for (const id of members)
    expect(limitEntry(id).configurable, id).toMatchObject({
      maximum: 'runner.maxEvidenceRetainedBytes',
      joint: true,
    });
  for (const id of [
    'evidence.allocation.registry.maxTotalBytes',
    'evidence.allocation.signals.readers.upstream.maxTotalBytes',
  ] as const)
    expect(limitEntry(id).configurable, id).toMatchObject({
      minimum: 'evidence.envelope.maxResponseBytes',
    });
  // Q11(a): the upstream share's default rises to one response at the cap.
  expect(limit('evidence.allocation.signals.readers.upstream.maxTotalBytes')).toBe(
    limit('evidence.envelope.maxResponseBytes'),
  );
  const { basis } = limitEntry('runner.maxEvidenceRetainedBytes');
  if (basis.kind !== 'derived') throw new Error('derived');
  // (H − packet × rate − reads × response × parse rate) ÷ retained rate − research − config.
  expect(basis.formula(1000, 10, 2, 1, 4, 5, 2, 100, 50, 60, 40)).toBe(
    Math.floor((1000 - 20 - 20 - 60 - 40) / 2) - 150,
  );
  // The defaults fit under it, with the packet at its value.
  const total = members.reduce((sum, id) => sum + limit(id), 0);
  expect(total).toBeLessThanOrEqual(limit('runner.maxEvidenceRetainedBytes'));
  expect(settingProblems(REGISTER)).toEqual([]);
});

test('the evidence retained state is sized at the retained rate', () => {
  expect(limitEntry('runner.heapBytesPerRetainedByte').basis).toMatchObject({
    kind: 'measured',
    command: 'npm run measure:heap',
  });
  // What a reader keeps costs less per byte than the parse that produced it.
  expect(limit('runner.heapBytesPerRetainedByte')).toBeLessThan(
    limit('runner.heapBytesPerEvidenceByte'),
  );
  const { basis } = limitEntry('runner.evidenceRetainedHeapBytes');
  expect(basis).toMatchObject({
    kind: 'derived',
    inputs: [
      ...Q10_RETAINED_INPUTS,
      'runner.heapBytesPerRetainedByte',
      'runner.actionsComposedHeapBytes',
      'runner.actionsParseHeapBytes',
    ],
  });
  if (basis.kind !== 'derived') throw new Error('derived');
  expect(basis.formula(1, 2, 3, 2.5, 7, 11)).toBe(33);
  expect(Q10_RETAINED_INPUTS).toHaveLength(14);
  const retained = Q10_RETAINED_INPUTS.reduce((sum, id) => sum + limit(id), 0);
  expect(limit('runner.evidenceRetainedHeapBytes')).toBe(
    Math.ceil(retained * limit('runner.heapBytesPerRetainedByte')) +
      limit('runner.actionsComposedHeapBytes') +
      limit('runner.actionsParseHeapBytes'),
  );
  // One workflow parse and the response in flight are alternative peaks: the term is the parse
  // beyond the response term, so the larger is held once (workflow parse heap, 2026-11-29).
  const parse = limitEntry('runner.actionsParseHeapBytes').basis;
  if (parse.kind !== 'derived') throw new Error('derived');
  expect(parse.formula(10, 3, 1, 4, 5)).toBe(10);
  expect(parse.formula(2, 3, 1, 4, 5)).toBe(0);
  // 205,379,016 before G1 counted the supersession watch response in evidence.readsInFlight (#282),
  // which raised the response term the parse is measured beyond.
  expect(limit('runner.actionsParseHeapBytes')).toBe(143_513_032);
});

test('the composed workflow heap fits its allowance and the node cap stays under its harm point', () => {
  // L11 exit D7, option (b), approved by the maintainer on 2026-11-29: the node cap follows the
  // approved 36.5 MB at the densest measured shape, never above the CPU harm point.
  expect(limitEntry('runner.heapBytesPerYamlNode').basis).toMatchObject({
    kind: 'measured',
    command: 'npm run probe:parse-cost -- workflow-heap',
  });
  const allowance = limit('runner.actionsComposedHeapAllowanceBytes');
  const perNode = limit('runner.heapBytesPerYamlNode');
  const cap = limit('w2.actions.maxYamlNodes');
  expect(allowance).toBe(36_500_000);
  expect(perNode).toBe(192.43);
  expect(cap).toBe(Math.floor(allowance / perNode));
  expect(cap).toBe(189_679);
  expect(limit('runner.actionsComposedHeapBytes')).toBe(Math.ceil(cap * perNode));
  expect(limit('runner.actionsComposedHeapBytes')).toBeLessThanOrEqual(allowance);
  expect((cap + 1) * perNode).toBeGreaterThan(allowance);
  // The harm point, recomputed from the recorded timings, lies above the heap-sized cap.
  const [nodes] = HARM_FIXTURE.counters['workflow-nodes'] ?? [];
  if (!nodes) throw new Error('workflow-nodes timings');
  const fit = harmFit(nodes.units, nodes.slowestMs, HARM_FIXTURE.deadlineMs);
  expect([
    limit('runner.parseMsPerYamlNode'),
    limit('runner.parseCountYamlNode'),
    limit('runner.parseExponentYamlNode'),
  ]).toEqual([fit.msPerUnit, fit.count, fit.exponent]);
  expect(fit.harm).toBe(1_272_118);
  expect(cap).toBeLessThan(fit.harm);
  // The derivation takes the smaller of the two, so a cheaper heap rate cannot pass the harm point.
  const { basis } = limitEntry('w2.actions.maxYamlNodes');
  if (basis.kind !== 'derived') throw new Error('derived');
  expect(
    basis.formula(allowance, 1, HARM_FIXTURE.deadlineMs, fit.msPerUnit, fit.count, fit.exponent),
  ).toBe(fit.harm);
});

test('the runner heap derives from runner memory less what is not old generation', () => {
  const inputs: LimitId[] = [
    'runner.memoryBytes',
    'runner.youngGenerationBytes',
    'runner.offHeapBytes',
    'runner.baselineBytes',
    'runner.systemReservedBytes',
  ];
  const { basis } = limitEntry('runner.relaunchHeapBytes');
  expect(basis).toMatchObject({ kind: 'derived', inputs });
  if (basis.kind !== 'derived') throw new Error('derived');
  // In whole MiB, since --max-old-space-size takes whole MiB.
  const MiB = 1024 * 1024;
  expect(basis.formula(100 * MiB, 10 * MiB, 20 * MiB, 5 * MiB, 15 * MiB)).toBe(50 * MiB);
  expect(basis.formula(100 * MiB + 7, 10, 20, 5, 15)).toBe(99 * MiB);
  expect(limit('runner.relaunchHeapBytes')).toBe(
    heapBytesFor(...(inputs.map((id) => limit(id)) as [number, number, number, number, number])),
  );
  // The run heap is the same formula at the run's settings, never above the relaunch heap.
  const run = limitEntry('runner.heapBytes').basis;
  expect(run).toMatchObject({ kind: 'derived', inputs: [...inputs, 'runner.relaunchHeapBytes'] });
  if (run.kind !== 'derived') throw new Error('derived');
  expect(run.formula(100 * MiB, 10 * MiB, 20 * MiB, 5 * MiB, 15 * MiB, 60 * MiB)).toBe(50 * MiB);
  expect(run.formula(100 * MiB, 10 * MiB, 20 * MiB, 5 * MiB, 15 * MiB, 40 * MiB)).toBe(40 * MiB);
  expect(limit('runner.heapBytes')).toBe(limit('runner.relaunchHeapBytes'));
  expect(limitEntry('runner.memoryBytes').basis).toMatchObject({ kind: 'external' });
  expect(limitEntry('runner.youngGenerationBytes').basis).toMatchObject({
    kind: 'external',
    platformValue: 3 * 64 * 1024 * 1024,
  });
  expect(limitEntry('runner.baselineBytes').basis).toMatchObject({
    kind: 'measured',
    command: 'npm run probe:runtime-baseline',
  });
  // The off-heap buffers: the research cache, two copies of each read in flight and its largest
  // decoded file, two copies of each model reply in flight, the event read buffer (L11, 11) and
  // the event's decoded text, which V8 keeps as an external string (its review follow-up).
  expect(limit('runner.offHeapBytes')).toBe(
    limit('research.cache.maxTotalBytes') +
      limit('evidence.readsInFlight') *
        2 *
        (limit('evidence.envelope.maxResponseBytes') +
          Math.max(
            limit('snapshot.maxBlobBytes'),
            limit('w2.session.maxFileBytes'),
            limit('context.maxSourceFileBytes'),
          )) +
      limit('analysis.maxConcurrentCalls') * 2 * limit('analysis.responseBytes') +
      2 * limit('startup.maxEventBytes') +
      1 +
      // One publication comment-list response's chunks and their concatenation (G1, #282).
      2 * limit('publication.commentList.maxResponseBytes'),
  );
  // The OS and agent reserve is MemTotal − MemAvailable recorded on a GitHub-hosted runner.
  expect(limitEntry('runner.systemReservedBytes').basis).toMatchObject({
    kind: 'measured',
    command: 'npm run probe:runner-memory',
  });
  // The reviewer plans for more old generation than the 2 GiB V8 would give the smallest runner.
  expect(limit('runner.heapBytes')).toBeGreaterThan(2 * 1024 ** 3);
});

test('packet.bytes is the packet that fits the runner heap beside the model replies', () => {
  const inputs: LimitId[] = [
    'runner.heapBytes',
    'analysis.replyHeapBytes',
    'runner.unitExpansionHeapBytes',
    'runner.heapBytesPerPacketByte',
    'runner.evidenceRetainedHeapBytes',
    'evidence.readsInFlight',
    'evidence.envelope.maxResponseBytes',
    'runner.heapBytesPerEvidenceByte',
    'runner.evidenceHeapBytesPerPacketByte',
  ];
  const { basis } = limitEntry('packet.bytes');
  expect(basis).toMatchObject({ kind: 'derived', inputs });
  if (basis.kind !== 'derived') throw new Error('derived');
  const [heap, replies, expansion, perByte, retained, reads, response, perResponse, evidenceRate] =
    inputs.map((id) => limit(id)) as [
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
    ];
  const responses = reads * response * perResponse;
  expect(limit('packet.bytes')).toBe(
    Math.min(
      Math.floor((heap - replies - expansion) / perByte),
      Math.floor((heap - retained - responses) / evidenceRate),
    ),
  );
  // In each phase the packet's own heap and what is held beside it stay inside the heap.
  expect(limit('packet.bytes') * perByte + replies + expansion).toBeLessThanOrEqual(heap);
  expect(limit('packet.bytes') * evidenceRate + retained + responses).toBeLessThanOrEqual(heap);
  // One byte more passes the binding phase.
  expect(
    (limit('packet.bytes') + 1) * perByte + replies + expansion > heap ||
      (limit('packet.bytes') + 1) * evidenceRate + retained + responses > heap,
  ).toBe(true);
  // Each phase can bind.
  expect(basis.formula(1_000, 100, 300, 3, 0, 0, 0, 0, 1)).toBe(200);
  expect(basis.formula(1_000, 0, 0, 1, 400, 1, 10, 10, 2)).toBe(250);
  expect(limitEntry('runner.unitExpansionHeapBytes').basis).toMatchObject({
    kind: 'derived',
    inputs: [
      'packet.changes',
      'runner.unitExpansionHeapBytesPerLimit',
      'runner.unitExpansionHeapBytesPerChange',
    ],
  });
  for (const input of ['analysis.responseBytes', 'analysis.maxConcurrentCalls'] as const)
    expect(dependents(REGISTER, input)).toContain('packet.bytes');
  // The snapshot budgets follow the packet cap and the unit expansion's structural bound.
  expect(limit('analysis.projectionBytes')).toBe(
    3 * limit('packet.bytes') +
      limit('analysis.unitDerivedBytes') +
      limit('config.maxBytes') +
      UNIT_TEXT.configDefaultBytes,
  );
  expect(limit('analysis.projectionEntries')).toBe(
    limit('packet.bytes') +
      limit('analysis.unitDerivedEntries') +
      Math.ceil(limit('config.maxBytes') / 2) +
      UNIT_TEXT.configDefaultEntries,
  );
  expect(limit('analysis.unitDerivedBytes')).toBe(
    unitDerivedBytes(
      limit('packet.changes'),
      limit('packet.relationships'),
      limit('packet.idCodeUnits'),
      limit('packet.identityBytes'),
    ),
  );
  expect(maxRelationshipLimits(128)).toBe(8_064);
  expect(limit('analysis.projectionBytes')).toBeLessThanOrEqual(V8_MAX_STRING_LENGTH);
});

test('the reply cap is the token budget in escaped bytes plus the envelope, with no escape multiplier', () => {
  const inputs: LimitId[] = [
    'analysis.completionTokens',
    'analysis.maxTokenEscapedBytes',
    'analysis.responseEnvelopeBytes',
  ];
  expect(limitEntry('analysis.responseBytes').basis).toMatchObject({ kind: 'derived', inputs });
  expect(limit('analysis.responseBytes')).toBe(
    replyBytesFor(...(inputs.map((id) => limit(id)) as [number, number, number])),
  );
  expect(limit('analysis.responseBytes')).toBe(16_384 * 1_024 + 65_536);
  expect(limitEntry('analysis.maxTokenEscapedBytes').basis).toMatchObject({
    kind: 'external',
    platformValue: 1_024,
    probe: { command: 'npm run probe:token-length' },
  });
});

test('safety packet bounds keep their values and state a reason', () => {
  const values: [LimitId, number][] = [
    ['packet.findings', 512],
    ['packet.pathInstances', 32],
    ['packet.idCodeUnits', 256],
    ['packet.identityBytes', 1_024],
    ['packet.listEntries', 32],
  ];
  for (const [id, value] of values) {
    const { basis } = limitEntry(id);
    expect(basis, id).toMatchObject({ kind: 'safety', reason: expect.any(String) });
    expect(limit(id), id).toBe(value);
  }
});

test('RELEASE_PAGE_SIZES is a divisor chain from the register value down to 1 and is frozen', () => {
  expect(RELEASE_PAGE_SIZES).toEqual([100, 50, 25, 5, 1]);
  for (const [i, size] of RELEASE_PAGE_SIZES.slice(1).entries())
    expect(RELEASE_PAGE_SIZES[i] % size).toBe(0);
  expect(RELEASE_PAGE_SIZES[0]).toBe(limit('upstream.releasePageSize'));
  expect(Object.isFrozen(RELEASE_PAGE_SIZES)).toBe(true);
});

test('COMPARE_PAGE_SIZES is a divisor chain from the register value down to 1 and is frozen', () => {
  expect(COMPARE_PAGE_SIZES).toEqual([100, 50, 25, 5, 1]);
  for (const [i, size] of COMPARE_PAGE_SIZES.slice(1).entries())
    expect(COMPARE_PAGE_SIZES[i] % size).toBe(0);
  expect(COMPARE_PAGE_SIZES[0]).toBe(limit('upstream.comparePageSize'));
  expect(Object.isFrozen(COMPARE_PAGE_SIZES)).toBe(true);
});

test('checkRegister rejects a value that is not a finite number', () => {
  for (const value of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])
    expect(checkRegister([unjustified('a', value)]), String(value)).toEqual([
      expect.stringMatching(/a: value/),
    ]);
});

const PACKAGE_SCRIPTS = Object.keys(
  (
    JSON.parse(
      readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8'),
    ) as {
      scripts: Record<string, string>;
    }
  ).scripts,
);

/** Today's date in UTC, so the check does not depend on the runner's time zone. */
const utcToday = (): string => new Date().toISOString().slice(0, 10);

function isRealDate(text: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!match) return false;
  const [, year, month, day] = match.map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.toISOString().slice(0, 10) === text;
}

/**
 * Spec A1: an external entry's citation is checkable. This runs only here, never when the
 * register loads, because the date check reads the clock.
 */
function externalProblems(
  entries: readonly LimitDefinition[],
  today: string,
  scripts: readonly string[],
): string[] {
  return entries.flatMap(({ id, basis }) => {
    if (basis.kind !== 'external') return [];
    const problems: string[] = [];
    if (!basis.url.startsWith('https://')) problems.push(`${id}: url is not https`);
    if (!isRealDate(basis.checked)) problems.push(`${id}: checked is not a YYYY-MM-DD date`);
    else if (basis.checked > today) problems.push(`${id}: checked is after today (UTC)`);
    if (basis.probe) {
      const script = /^npm run ([\w:-]+)$/.exec(basis.probe.command)?.[1];
      if (script === undefined || !scripts.includes(script))
        problems.push(
          `${id}: probe command is not npm run <package.json script> without arguments`,
        );
      if (basis.probe.repositoryType.trim() === '')
        problems.push(`${id}: probe repositoryType is empty`);
    }
    return problems;
  });
}

const external = (
  basis: Partial<Extract<LimitDefinition['basis'], { kind: 'external' }>>,
): LimitDefinition => ({
  ...unjustified('cited', 1),
  basis: {
    kind: 'external',
    url: 'https://docs.github.com/en/rest',
    checked: '2026-11-22',
    platformValue: 1,
    margin: 'none: test',
    ...basis,
  },
});

test('every external entry in the register cites an https page and a real past UTC date', () => {
  expect(externalProblems([...REGISTER.values()], utcToday(), PACKAGE_SCRIPTS)).toEqual([]);
});

test('an external entry needs an https url and a real checked date', () => {
  const today = '2026-11-22';
  expect(externalProblems([external({})], today, PACKAGE_SCRIPTS)).toEqual([]);
  expect(externalProblems([external({ url: 'http://docs.github.com' })], today, [])).toEqual([
    expect.stringMatching(/cited: url/),
  ]);
  for (const checked of ['2026-02-30', '2026-11-2', '22/11/2026', ''])
    expect(externalProblems([external({ checked })], today, []), checked).toEqual([
      expect.stringMatching(/cited: checked is not/),
    ]);
});

test('an external checked date one day past UTC today is rejected', () => {
  expect(externalProblems([external({ checked: '2026-11-23' })], '2026-11-22', [])).toEqual([
    expect.stringMatching(/cited: checked is after today/),
  ]);
  expect(externalProblems([external({ checked: '2026-11-22' })], '2026-11-22', [])).toEqual([]);
});

test('every measured command that runs an npm script names a package.json script', () => {
  // A measured value is reproducible only if its command exists; a measured command that names no
  // npm script (a gh call or a test run) is checked by review instead.
  const missing = [...REGISTER.values()].flatMap(({ id, basis }) => {
    if (basis.kind !== 'measured') return [];
    const script = /^npm run ([\w:-]+)/.exec(basis.command)?.[1];
    return script === undefined || PACKAGE_SCRIPTS.includes(script) ? [] : [`${id}: ${script}`];
  });
  expect(missing).toEqual([]);
});

test('a probe command must be npm run of a package.json script with no arguments', () => {
  const probe = (command: string) =>
    external({ probe: { command, repositoryType: 'private, user-owned, github.com' } });
  expect(externalProblems([probe('npm run check:limits')], '2026-11-22', PACKAGE_SCRIPTS)).toEqual(
    [],
  );
  for (const command of [
    'npm run check:limits -- --repo x',
    'npm run no-such-script',
    'node scripts/limits/check.ts',
  ])
    expect(externalProblems([probe(command)], '2026-11-22', PACKAGE_SCRIPTS), command).toEqual([
      expect.stringMatching(/cited: probe command/),
    ]);
  expect(
    externalProblems(
      [external({ probe: { command: 'npm run check:limits', repositoryType: ' ' } })],
      '2026-11-22',
      PACKAGE_SCRIPTS,
    ),
  ).toEqual([expect.stringMatching(/repositoryType/)]);
});

test('checkRegister reports a self-loop and a cycle through three entries', () => {
  expect(checkRegister([derived('x', ['x'], (x) => x)])).toEqual([expect.stringMatching(/cycle/)]);
  expect(
    checkRegister([
      derived('x', ['y'], (y) => y),
      derived('y', ['z'], (z) => z),
      derived('z', ['x'], (x) => x),
    ]),
  ).toEqual([expect.stringMatching(/cycle/)]);
});

test("the comment cap is derived from GitHub's byte limit so any body within it fits", () => {
  const bytes = limit('github.comment.maxBodyBytes');
  const cap = limit('comment.maxBodyCodeUnits');
  expect(limitEntry('comment.maxBodyCodeUnits').basis).toMatchObject({
    kind: 'derived',
    inputs: ['github.comment.maxBodyBytes'],
  });
  expect(dependents(REGISTER, 'github.comment.maxBodyBytes')).toContain('comment.maxBodyCodeUnits');
  expect(cap).toBe(Math.floor(bytes / 3));
  // One UTF-16 code unit is at most three UTF-8 bytes; a cap one unit larger could overflow.
  for (const unit of ['a', 'é', 'あ', '\u{1F600}']) {
    const body = unit.repeat(Math.floor(cap / unit.length));
    expect(Buffer.byteLength(body, 'utf8'), unit).toBeLessThanOrEqual(bytes);
  }
  expect(Buffer.byteLength('あ'.repeat(cap + 1), 'utf8')).toBeGreaterThan(bytes);
  expect(limitEntry('github.comment.maxBodyBytes').basis).toMatchObject({
    kind: 'external',
    platformValue: bytes,
    url: expect.stringMatching(
      /^https:\/\/github\.com\/andrewpucci\/dependency-update-advisor\/issues\/381#issuecomment-\d+$/,
    ),
    probe: {
      command: 'npm run probe:comment-limit',
      repositoryType: 'private, user-owned, github.com',
    },
  });
});

test('the evidence timeouts derive from the GitHub processing timeout, the cap and the probes', () => {
  expect(limitEntry('github.processingTimeoutMs').basis).toMatchObject({
    kind: 'external',
    platformValue: 10_000,
  });
  for (const [id, command] of [
    ['upstream.throughputBytesPerSecond', 'npm run probe:upstream-throughput'],
    ['osv.slowestResponseMs', 'npm run probe:osv-latency'],
  ] as const)
    expect(limitEntry(id).basis).toMatchObject({ kind: 'external', probe: { command } });
  expect(limit('evidence.envelope.requestTimeoutMs')).toBe(
    limit('github.processingTimeoutMs') +
      Math.ceil(
        (limit('evidence.envelope.maxResponseBytes') * 1000) /
          limit('upstream.throughputBytesPerSecond'),
      ),
  );
  expect(limit('evidence.envelope.requestTimeoutMs')).toBe(11_639);
  expect(limit('github.requestTimeoutMs')).toBe(limit('evidence.envelope.requestTimeoutMs'));
  expect(limit('evidence.allocation.advisory.maxRequests')).toBe(221);
  expect(limit('evidence.allocation.upstream.maxTotalBytes')).toBe(76_800_000);
});

test('the evidence deadline is an adopter setting whose hard maximum leaves one model call', () => {
  const deadline = limitEntry('evidence.envelope.totalTimeoutMs');
  expect(deadline.basis.kind).toBe('config');
  expect(deadline.configurable).toMatchObject({
    default: 240_000,
    maximum: 'job.maxEvidenceDeadlineMs',
  });
  expect(limit('job.maxEvidenceDeadlineMs')).toBe(
    limit('job.window') -
      limit('freshness.readsPerCheck') * limit('github.requestTimeoutMs') -
      limit('analysis.requestTimeoutMs') -
      limit('analysis.publicationReserveMs') -
      limit('job.freshnessAllowance'),
  );
  expect(limit('evidence.envelope.totalTimeoutMs')).toBeLessThanOrEqual(
    limit('job.maxEvidenceDeadlineMs'),
  );
  // The freshness allowance and the publication reserve are sequential GitHub requests at the
  // request timeout, so the hard maximum follows that timeout (L11, #383).
  expect(limit('job.freshnessAllowance')).toBe(
    limit('freshness.readsPerCheck') * limit('github.requestTimeoutMs'),
  );
  expect(limit('analysis.publicationReserveMs')).toBe(20 * limit('github.requestTimeoutMs'));
  // 471,971 at the earlier 60,000 ms pre-startup allowance (L11 exit D3(a)), 524,569 before
  // limit:runner.startupMs was re-measured (2026-11-30), and 528,101 before G1's 21-minute default
  // and 232,780 ms publication reserve (#282).
  expect(limit('job.maxEvidenceDeadlineMs')).toBe(533_516);
  // The window-derived research ceilings follow the setting (L11, Q1(a)).
  const definitions = [...REGISTER.values()].map(({ value, ...entry }): LimitDefinition =>
    entry.basis.kind === 'derived' ? entry : { ...entry, value },
  );
  const longer = buildRegister(
    definitions,
    new Map([['evidence.envelope.totalTimeoutMs', 2 * limit('evidence.envelope.totalTimeoutMs')]]),
  );
  expect(longer.get('evidence.allocation.advisory.maxRequests')?.value).toBe(443);
  expect(longer.get('evidence.allocation.upstream.maxTotalBytes')?.value).toBe(153_600_000);
  expect(settingProblems(REGISTER)).toEqual([]);
});

test('the GitHub read shares keep their sources and formulas', () => {
  expect(limit('evidence.allocation.transport.freshness.maxRequests')).toBe(
    limit('freshness.startupReads') +
      limit('freshness.entryReads') +
      limit('freshness.checksPerRun') * limit('freshness.readsPerCheck'),
  );
  expect(limit('evidence.allocation.transport.freshness.maxRequests')).toBe(17);
  expect(limit('evidence.allocation.transport.freshness.maxTotalBytes')).toBe(
    17 * limit('github.maxResponseBytes'),
  );
  // G1 (#282) also keeps publication's github-token reads (the bot-user read and 8 check points)
  // and the supersession watch's reads out of the settings' quota.
  expect(limit('github.token.requestCapMax')).toBe(
    limit('github.token.restRequestsPerHour') -
      limit('evidence.allocation.transport.freshness.maxRequests') -
      1 -
      8 * limit('freshness.readsPerCheck') -
      limit('freshness.watch.maxRequests'),
  );
  expect(limit('github.token.requestCapMax')).toBe(904);
  for (const id of [
    'evidence.allocation.transport.snapshot.maxRequests',
    'evidence.allocation.upstream.maxRequests',
    'evidence.allocation.signals.readers.upstream.maxRequests',
  ] as const)
    expect(limitEntry(id).configurable, id).toMatchObject({
      maximum: 'github.token.requestCapMax',
      joint: true,
    });
  expect(limitEntry('github.compareMaxFiles').basis).toMatchObject({
    kind: 'external',
    platformValue: 300,
  });
  expect(limit('upstream.releasePageSize')).toBe(limit('github.pageSize'));
  expect(limit('snapshot.maxTreeEntries')).toBe(
    Math.floor(
      limit('evidence.allocation.transport.snapshot.maxTotalBytes') /
        limit('snapshot.minTreeEntryBytes'),
    ),
  );
  expect(limit('snapshot.minTreeEntryBytes')).toBe(92);
  expect(limit('snapshot.maxTreeEntries')).toBe(102_578);
});

test('the session reads follow GitHub file-list limits, and workflow files stay within them', () => {
  expect(limit('w2.session.maxPages')).toBe(
    Math.ceil(limit('github.treeMaxFiles') / limit('github.pageSize')),
  );
  expect(limit('w2.session.maxPages')).toBe(30);
  expect(limit('w2.session.maxFiles')).toBe(limit('github.treeMaxFiles'));
  expect(limitEntry('w2.actions.maxFileBytes').basis).toMatchObject({
    kind: 'external',
    platformValue: 500_000,
  });
  // A workflow file is read by the session reader, so its cap may not exceed the session's.
  expect(limit('w2.actions.maxFileBytes')).toBeLessThanOrEqual(limit('w2.session.maxFileBytes'));
  expect(limitEntry('evidence.allocation.session.maxRequests').configurable).toMatchObject({
    maximum: 'github.token.requestCapMax',
    joint: true,
  });
  // The session share must still hold every file-list page.
  expect(limit('evidence.allocation.session.maxRequests')).toBeGreaterThan(
    limit('w2.session.maxPages'),
  );
  expect(limitEntry('w2.actions.maxYamlDepth').basis.kind).toBe('safety');
});

test('the uv and npm collection bounds keep their sources and formulas', () => {
  const lockBytes = 2 * limit('w2.uv.maxRoots') * limit('w2.uv.maxFileBytes');
  expect(limit('w2.uv.maxPackages')).toBe(Math.floor(lockBytes / limit('uv.minRecordBytes')));
  expect(limit('w2.uv.maxEdges')).toBe(Math.floor(lockBytes / limit('uv.minRecordBytes')));
  expect(limit('w2.uv.maxDeclarations')).toBe(
    Math.floor((2 * lockBytes) / limit('uv.minRecordBytes')),
  );
  // 10,000,000 at a 500,000-byte file cap; the cap derived from one blob response (#467) gives
  // 760,689 bytes, so the count follows it.
  expect(limit('w2.uv.maxPackages')).toBe(15_213_780);
  expect(limit('w2.npm.maxFileBytes')).toBe(limit('w2.session.maxFileBytes'));
  for (const id of ['w2.npm.maxRoots', 'w2.uv.maxRoots'] as const) {
    expect(limitEntry(id).configurable, id).toMatchObject({ maximum: 'dependabot.maxRoots' });
    expect(limit(id), id).toBeLessThanOrEqual(limit('dependabot.maxRoots'));
  }
  for (const id of [
    'w2.npm.maxJsonDepth',
    'w2.registry.maxJsonDepth',
    'w2.uv.maxTomlDepth',
    'w2.uv.maxMarkerDepth',
    'w2.uv.maxStringBytes',
    'w2.uv.maxRequirementTokens',
    'npm.maxIntegrityCodeUnits',
  ] as const)
    expect(limitEntry(id).basis.kind, id).toBe('safety');
});

test('the Q8(a) parse-count bounds whose check passed are safety and cite the parse-cost probe', () => {
  // L11 Q8(a), #383: each cites its largest legitimate use and its harm from npm run probe:parse-cost.
  for (const [id, counter] of [
    ['dependabot.maxYamlNodes', 'dependabot-nodes'],
    ['dependabot.maxUpdates', 'dependabot-updates'],
    ['dependabot.maxRoots', 'dependabot-roots'],
    ['uv.maxCorroborationCodeUnits', 'claims'],
  ] as const) {
    const { basis } = limitEntry(id);
    expect(basis.kind, id).toBe('safety');
    expect(basis.kind === 'safety' && basis.reason, id).toContain(
      `npm run probe:parse-cost -- harm ${counter}`,
    );
    expect(basis.kind === 'safety' && basis.reason, id).toContain(
      'npm run probe:parse-cost -- use',
    );
  }
});

test('every parse-cost counter the register cites is one the probe runs', () => {
  // Reasons and stop notes alike: a cited counter the probe does not have cannot be re-run.
  const counters: readonly string[] = COUNTERS;
  const cited = [...REGISTER.values()].flatMap((entry) =>
    [...JSON.stringify(entry).matchAll(/probe:parse-cost -- harm ([a-z-]+)/gu)].map(
      ([, counter]) => [entry.id, counter] as const,
    ),
  );
  expect(cited.length).toBeGreaterThan(0);
  for (const [id, counter] of cited) expect(counters, `${id} cites ${counter}`).toContain(counter);
});

/** The combined harm timings of npm run probe:parse-cost -- harm, aggregates only (see the file). */
type HarmFixture = {
  deadlineMs: number;
  counters: Record<string, { shape: string; units: number[]; slowestMs: number[] }[]>;
};
const HARM_FIXTURE = JSON.parse(
  readFileSync(
    fileURLToPath(new URL('../tests/probe-parse-cost/fixtures/harm.json', import.meta.url)),
    'utf8',
  ),
) as HarmFixture;

/** The cap, the probe counter and the three fit entries of each CPU harm cap. */
const HARM_CAPS = [
  ['research.maxWork', 'research', 'ResearchWorkUnit'],
  ['w2.npm.maxJsonEntries', 'npm', 'NpmJsonEntry'],
  ['w2.registry.maxJsonEntries', 'registry', 'RegistryJsonEntry'],
  ['w2.uv.maxTomlEntries', 'toml', 'UvTomlEntry'],
  ['w2.actions.maxAliasExpansions', 'workflow-aliases', 'AliasExpansion'],
  ['w2.actions.maxOccurrences', 'workflow-occurrences', 'WorkflowOccurrence'],
  ['w2.graph.maxGraphWork', 'graph-npm', 'GraphWorkUnit'],
] as const;

test('the harm fits recompute from the recorded probe timings', () => {
  // L11, follow-up to Q8(a), approved 2026-11-28: each fit entry is what harmFit gives on the
  // timings the probe printed, for the shape whose harm point comes first, and the cap is that
  // harm point at the default evidence deadline.
  expect(HARM_FIXTURE.deadlineMs).toBe(limit('evidence.envelope.totalTimeoutMs'));
  for (const [cap, counter, unit] of HARM_CAPS) {
    const shapes = HARM_FIXTURE.counters[counter] ?? [];
    const fits = shapes.map(({ units, slowestMs }) =>
      harmFit(units, slowestMs, HARM_FIXTURE.deadlineMs),
    );
    const first = fits.reduce((a, b) => (b.harm < a.harm ? b : a));
    const ids = {
      cost: `runner.parseMsPer${unit}`,
      count: `runner.parseCount${unit}`,
      exponent: `runner.parseExponent${unit}`,
    } as Record<string, LimitId>;
    expect(limit(ids.cost as LimitId), cap).toBe(first.msPerUnit);
    expect(limit(ids.count as LimitId), cap).toBe(first.count);
    expect(limit(ids.exponent as LimitId), cap).toBe(first.exponent);
    expect(limit(cap), cap).toBe(first.harm);
    for (const id of Object.values(ids))
      expect(limitEntry(id).basis, id).toMatchObject({
        kind: 'measured',
        command: `npm run probe:parse-cost -- harm ${counter}`,
      });
  }
});

test('the analysis time maximum recomputes from the recorded timings', () => {
  // L11, D1(b) time maximum, approved by the maintainer on 2026-11-29: the fit entries are harmFit
  // of the shape whose time maximum is the smaller, and the time maximum is the largest count,
  // never above the largest count timed, whose fitted CPU on a runner 10 times slower fits the
  // whole guaranteed analysis time.
  const fits = Object.entries(ANALYSIS_TIME_SERIES).map(([shape, rows]) => {
    const fit = harmFit(
      rows.map((row) => row.changes),
      rows.map((row) => Math.max(...row.ms)),
      limit('evidence.envelope.totalTimeoutMs'),
    );
    const time = [limit('analysis.maxAnalysisMs'), fit.msPerUnit, fit.count, fit.exponent] as const;
    return {
      shape,
      ...fit,
      maximum: analysisTimeMaximum(...time),
      curve: analysisTimeCurve(...time),
    };
  });
  const binding = fits.reduce((a, b) =>
    b.maximum < a.maximum || (b.maximum === a.maximum && b.curve < a.curve) ? b : a,
  );
  expect(binding.shape).toBe('structural');
  expect(limit('runner.analysisMsPerChange')).toBe(binding.msPerUnit);
  expect(limit('runner.analysisCountChanges')).toBe(binding.count);
  expect(limit('runner.analysisExponentChanges')).toBe(binding.exponent);
  const maximum = limit('packet.changesTimeMax');
  expect(maximum).toBe(binding.maximum);
  // The curve reaches past the largest count timed, so the cap binds: nothing is extrapolated.
  // 774 before limit:runner.startupMs was re-measured on 2026-11-30, and 777 before G1's 21-minute
  // default and publication reserve (#282).
  expect(binding.curve).toBe(782);
  expect(maximum).toBe(limit('runner.analysisCountChanges'));
  // Every shape's fitted time at the maximum fits the analysis time on the slower runner.
  const at = (fit: (typeof fits)[number], n: number) =>
    HARM_SLOWER_RUNNER * fit.msPerUnit * fit.count * (n / fit.count) ** fit.exponent;
  for (const fit of fits)
    expect(at(fit, maximum), fit.shape).toBeLessThanOrEqual(limit('analysis.maxAnalysisMs'));
  // At the setting maximum the fitted CPU takes about 54% of the analysis time (no share is
  // reserved for model calls, as approved); 55% before G1's 21-minute default and publication
  // reserve (#282), 56% before the runtime baseline was re-measured (2026-11-30) and lowered the
  // change maximum, and 52% before the publish-time share left the retained state (#480) and
  // raised it.
  expect(
    Math.round((100 * at(binding, limit('packet.changesMax'))) / limit('analysis.maxAnalysisMs')),
  ).toBe(54);
  expect(limit('packet.changesMax')).toBeLessThanOrEqual(maximum);
  for (const id of ['runner.analysisMsPerChange', 'runner.analysisCountChanges'] as const)
    expect(limitEntry(id).basis).toMatchObject({
      kind: 'measured',
      command: 'npm run measure:analysis-time',
    });
  expect(dependents(REGISTER, 'packet.changesTimeMax')).toContain('packet.changesMax');
});

test('research byte work is charged at its measured weight and the upstream share fits the work cap', () => {
  const bytes = HARM_FIXTURE.counters['research-bytes'] ?? [];
  const [manifest] = bytes.map(({ units, slowestMs }) =>
    harmFit(units, slowestMs, HARM_FIXTURE.deadlineMs),
  );
  expect(limit('runner.parseMsPerResearchByte')).toBe(manifest?.msPerUnit);
  expect(limit('research.byteWorkWeight')).toBe(
    limit('runner.parseMsPerResearchByte') / limit('runner.parseMsPerResearchWorkUnit'),
  );
  expect(byteWork(0)).toBe(0);
  expect(byteWork(1)).toBe(1);
  expect(byteWork(1_000_000)).toBe(Math.ceil(1_000_000 * limit('research.byteWorkWeight')));
  // Decoding the whole upstream byte share as manifests stays well inside the work cap.
  const share = limit('evidence.allocation.upstream.maxTotalBytes');
  expect(byteWork(share)).toBeLessThan(limit('research.maxWork') / 4);
});

test('each CPU harm cap is its harm point at every evidence deadline', () => {
  const definitions = [...REGISTER.values()].map(({ value, ...entry }): LimitDefinition =>
    entry.basis.kind === 'derived' ? entry : { ...entry, value },
  );
  const latest = buildRegister(
    definitions,
    new Map([['evidence.envelope.totalTimeoutMs', limit('job.maxEvidenceDeadlineMs')]]),
  );
  for (const [cap, , unit] of HARM_CAPS) {
    const cost = limit(`runner.parseMsPer${unit}` as LimitId);
    const count = limit(`runner.parseCount${unit}` as LimitId);
    const exponent = limit(`runner.parseExponent${unit}` as LimitId);
    expect(limitEntry(cap).basis).toMatchObject({
      kind: 'derived',
      inputs: [
        'evidence.envelope.totalTimeoutMs',
        `runner.parseMsPer${unit}`,
        `runner.parseCount${unit}`,
        `runner.parseExponent${unit}`,
      ],
    });
    // The slowest run on a runner 10 times slower takes a quarter of the deadline at the cap.
    const time = (units: number) => cost * count * (units / count) ** exponent;
    for (const register of [REGISTER, latest]) {
      const share = (register.get('evidence.envelope.totalTimeoutMs')?.value ?? 0) / 4 / 10;
      const value = register.get(cap)?.value ?? 0;
      expect(time(value), cap).toBeLessThanOrEqual(share * (1 + 1e-12));
      expect(time(value + 1), cap).toBeGreaterThan(share);
    }
  }
  // The Dependabot alias cap copies the workflow one.
  expect(limit('dependabot.maxAliasExpansions')).toBe(limit('w2.actions.maxAliasExpansions'));
});

test('the research and signal bounds keep their sources and formulas', () => {
  // The coverage setting's hard maximum is the upstream request ceiling (Q9(a)); a listed release
  // outside the range costs no request beyond its page, so it is not a per-candidate bound.
  expect(limitEntry('research.maxTagCandidates').configurable).toMatchObject({
    maximum: 'evidence.allocation.upstream.maxRequests',
  });
  expect(limit('research.maxTagCandidates')).toBeLessThanOrEqual(
    limit('evidence.allocation.upstream.maxRequests'),
  );
  // One npm read per side of a change; the stage and research sums follow.
  for (const id of [
    'evidence.allocation.signals.readers.publishTimes.maxRequests',
    'evidence.allocation.signals.readers.registry.maxRequests',
  ] as const)
    expect(limit(id), id).toBe(2 * limit('packet.changes'));
  const readers = ['malware', 'publishTimes', 'registry', 'metadata', 'upstream'] as const;
  const signals = readers.reduce(
    (total, reader) => total + limit(`evidence.allocation.signals.readers.${reader}.maxRequests`),
    0,
  );
  expect(limit('evidence.allocation.signals.maxRequests')).toBe(signals);
  expect(limit('research.githubQuota.researchCeiling')).toBe(
    limit('evidence.allocation.upstream.maxRequests') +
      limit('evidence.allocation.advisory.maxRequests') +
      signals,
  );
  for (const id of ['research.maxJsonDepth', 'research.maxTagDepth'] as const)
    expect(limitEntry(id).basis.kind, id).toBe('safety');
});

test('the analysis request and unit caps derive from the context window', () => {
  for (const id of ['analysis.model.contextTokens', 'analysis.model.templateTokens'] as const)
    expect(limitEntry(id).basis.kind, id).toBe('external');
  expect(limit('analysis.requestBytes')).toBe(
    limit('analysis.model.contextTokens') -
      limit('analysis.completionTokens') -
      limit('analysis.model.templateTokens'),
  );
  expect(limit('analysis.requestBytes')).toBe(245_755);
  // A lone unit at the cap, every byte JSON-escaped to two, fits beside the fixed request. The
  // run-wide projection fields are not counted; see the analysis.unitBytes description.
  expect(limit('analysis.fixedRequestBytes') + 2 * limit('analysis.unitBytes')).toBeLessThanOrEqual(
    limit('analysis.requestBytes'),
  );
  expect(limit('analysis.unitBytes')).toBe(
    Math.floor((limit('analysis.requestBytes') - limit('analysis.fixedRequestBytes')) / 2),
  );
  expect(limit('analysis.sourceBytes')).toBe(limit('packet.textBytes'));
  expect(limit('analysis.references')).toBe(limit('packet.listEntries'));
  // The request follows the completion setting it shares the window with (L11, Q1(a)).
  for (const id of ['analysis.requestBytes', 'analysis.unitBytes', 'packet.textBytes'] as const)
    expect(dependents(REGISTER, 'analysis.completionTokens'), id).toContain(id);
});

test('the analysis settings are bounded by the change limit, the calls it needs and the job', () => {
  expect(limitEntry('analysis.maxUnits').configurable).toMatchObject({
    maximum: 'packet.changes',
  });
  expect(limitEntry('analysis.maxCalls').configurable).toMatchObject({
    maximum: 'analysis.maxCallsMax',
  });
  expect(limit('analysis.maxCallsMax')).toBe(300);
  expect(limitEntry('analysis.requestTimeoutMs').configurable).toMatchObject({
    maximum: 'job.maxAnalysisTimeMs',
  });
  expect(limit('job.maxAnalysisTimeMs')).toBe(
    limit('job.window') -
      limit('evidence.envelope.totalTimeoutMs') -
      limit('freshness.readsPerCheck') * limit('github.requestTimeoutMs') -
      limit('analysis.publicationReserveMs') -
      limit('job.freshnessAllowance'),
  );
  // 471,971 at the earlier 60,000 ms pre-startup allowance (L11 exit D3(a)), 524,569 before
  // limit:runner.startupMs was re-measured (2026-11-30), and 528,101 before G1's 21-minute default
  // and publication reserve (#282).
  expect(limit('job.maxAnalysisTimeMs')).toBe(533_516);
  // The analysis time cap copies it (L11, 2026-11-28), so it follows the evidence deadline down to
  // the one model call that limit:job.maxEvidenceDeadlineMs leaves.
  expect(limit('analysis.maxAnalysisMs')).toBe(limit('job.maxAnalysisTimeMs'));
  const latest = buildRegister(
    [...REGISTER.values()].map(({ value, ...entry }): LimitDefinition =>
      entry.basis.kind === 'derived' ? entry : { ...entry, value },
    ),
    new Map([['evidence.envelope.totalTimeoutMs', limit('job.maxEvidenceDeadlineMs')]]),
  );
  expect(latest.get('analysis.maxAnalysisMs')?.value).toBe(limit('analysis.requestTimeoutMs'));
  for (const id of [
    'analysis.textBytes',
    'analysis.featureBytes',
    'analysis.maxContentChunks',
    'analysis.maxProjectionDepth',
  ] as const)
    expect(limitEntry(id).basis.kind, id).toBe('safety');
  expect(settingProblems(REGISTER)).toEqual([]);
});

test('the advisory discovery bounds keep their sources and formulas', () => {
  expect(limitEntry('advisory.discovery.urlBytes').basis).toMatchObject({
    kind: 'external',
    platformValue: 5_694,
    probe: { command: 'npm run probe:batching' },
  });
  expect(limit('advisory.discovery.pageSize')).toBe(limit('github.pageSize'));
  expect(limit('advisory.batch.pageSize')).toBe(limit('advisory.discovery.pageSize'));
  expect(limit('advisory.batch.urlBytes')).toBe(limit('advisory.discovery.urlBytes'));
  expect(DISCOVERY_PAGE_SIZES).toEqual([100, 50, 25, 5, 1]);
  expect(Object.isFrozen(DISCOVERY_PAGE_SIZES)).toBe(true);
});

test('the unit expansion heap is the measured series bound at the change setting', () => {
  // L11 exit D1(b), approved by the maintainer on 2026-11-29: the expansion heap was measured
  // against the change count and follows the setting through its two measured rates.
  for (const id of [
    'runner.unitExpansionHeapBytesPerLimit',
    'runner.unitExpansionHeapBytesPerChange',
    'runner.unitExpansionMaxChanges',
  ] as const)
    expect(limitEntry(id).basis, id).toMatchObject({
      kind: 'measured',
      command: 'npm run measure:heap -- expansion',
    });
  const perLimit = limit('runner.unitExpansionHeapBytesPerLimit');
  const perChange = limit('runner.unitExpansionHeapBytesPerChange');
  // The rates recompute from the recorded series.
  expect(expansionHeapFit(EXPANSION_HEAP_SERIES)).toEqual({ perLimit, perChange });
  expect(limit('runner.unitExpansionMaxChanges')).toBe(
    Math.max(...EXPANSION_HEAP_SERIES.map((point) => point.changes)),
  );
  // The bound is at or above every measured point, at the limits it reached and at the
  // structural maximum the register charges.
  for (const point of EXPANSION_HEAP_SERIES) {
    expect(point.limits).toBeLessThanOrEqual(maxRelationshipLimits(point.changes));
    expect(perLimit * point.limits + perChange * point.changes).toBeGreaterThanOrEqual(
      point.heapBytes,
    );
    expect(expansionHeapBytesFor(point.changes, perLimit, perChange)).toBeGreaterThanOrEqual(
      point.heapBytes,
    );
  }
  expect(limit('runner.unitExpansionHeapBytes')).toBe(
    expansionHeapBytesFor(limit('packet.changes'), perLimit, perChange),
  );
  const { basis } = limitEntry('runner.unitExpansionHeapBytes');
  if (basis.kind !== 'derived') throw new Error('derived');
  // The formula, not the current inputs, is pinned: the limits term grows with the square.
  expect(basis.formula(128, 10, 3)).toBe(10 * 8_064 + 3 * 128);
  expect(basis.formula(129, 10, 3)).toBe(10 * 2 * 64 * 64 + 3 * 129);
  expect(dependents(REGISTER, 'packet.changes')).toContain('runner.unitExpansionHeapBytes');
});

/** L11 exit D1(b): the five refused PRs have 143 to 157 npm changes, so the largest plus one. */
const REFUSED_PR_MAX_CHANGES = 157;
const LEAST_CHANGE_MAXIMUM = REFUSED_PR_MAX_CHANGES + 1;

test('the change maximum is the largest setting at which packet.bytes holds its floor', () => {
  const maximum = limit('packet.changesMax');
  expect(maximum).toBeGreaterThanOrEqual(LEAST_CHANGE_MAXIMUM);
  expect(maximum).toBeLessThanOrEqual(limit('runner.unitExpansionMaxChanges'));
  // Raising the default from 128 left it where it was (Change Default Amendment, #583).
  expect(maximum).toBe(558);
  expect(limit('packet.changes')).toBe(160);
  expect(limitEntry('packet.changes').configurable).toMatchObject({
    maximum: 'packet.changesMax',
  });
  expect(hardMaximum(REGISTER, 'packet.changes')).toBe(maximum);
  const definitions = [...REGISTER.values()].map(({ value, ...entry }): LimitDefinition =>
    entry.basis.kind === 'derived' ? entry : { ...entry, value },
  );
  const at = (changes: number) =>
    buildRegister(definitions, new Map([['packet.changes', changes]]));
  const value = (register: ReturnType<typeof at>, id: LimitId) => register.get(id)?.value ?? NaN;
  // At the maximum the packet cap holds the floor, and the maximum does not move with the setting.
  const top = at(maximum);
  expect(value(top, 'packet.bytes')).toBeGreaterThanOrEqual(value(top, 'packet.floorBytes'));
  expect(value(top, 'packet.changesMax')).toBe(maximum);
  // One more change takes the packet cap below the floor, or past the largest measured count.
  const over = at(maximum + 1);
  expect(
    value(over, 'packet.bytes') < value(over, 'packet.floorBytes') ||
      maximum + 1 > limit('runner.unitExpansionMaxChanges'),
  ).toBe(true);
  // check:limits, which L12's parser follows, accepts the setting at the maximum as a default and
  // refuses one more with a limits problem.
  const withDefault = (changes: number) =>
    buildRegister(
      definitions.map((entry) =>
        entry.id === 'packet.changes' && entry.configurable
          ? {
              ...entry,
              value: changes,
              configurable: { ...entry.configurable, default: changes },
            }
          : entry,
      ),
    );
  // At the job timeout input's minimum (SPEC-limit-register, Job Timeout Input Amendment J4) the
  // minutes round up: at G1's 17-minute minimum (#282) the analysis time is 293,516 ms, and the
  // fitted CPU of a change default at the maximum (287,559 ms on the slower runner) fits it, so no
  // problem is expected. At the 14-minute minimum before G1 the analysis time was 288,101 ms, under
  // that CPU, and this setting was refused there.
  expect(settingProblems(withDefault(maximum))).toEqual([]);
  expect(settingProblems(withDefault(maximum + 1))).toEqual(
    expect.arrayContaining([
      expect.stringMatching(/^packet\.(changes|bytes): .* at the defaults$/),
    ]),
  );
});

test('no heap setting at its hard maximum takes packet.bytes below its floor', () => {
  const definitions = [...REGISTER.values()].map(({ value, ...entry }): LimitDefinition =>
    entry.basis.kind === 'derived' ? entry : { ...entry, value },
  );
  const at = (id: LimitId, value: number) => buildRegister(definitions, new Map([[id, value]]));
  const floor = limit('packet.floorBytes');
  expect(limitEntry('packet.floorBytes').basis).toMatchObject({
    kind: 'derived',
    inputs: ['packet.changes', 'packet.listEntries', 'packet.idCodeUnits', 'packet.identityBytes'],
  });
  expect(floor).toBeLessThanOrEqual(limit('packet.bytes'));
  // Each heap maximum is the largest value at which the packet cap holds the floor, and one more
  // takes it below the floor.
  const cases: [LimitId, LimitId, number][] = [
    ['analysis.maxConcurrentCalls', 'analysis.maxConcurrentCallsMax', 7],
    // 71,091 before the 25,000,001-byte event buffer was counted off heap (L11, item 11), 70,807
    // before its decoded text was (the item 11 review follow-up), and 70,535 beside the smallest
    // valid packet (27,052 bytes) rather than the largest required-only one (the A1 follow-up),
    // 66,974 before the expansion was measured against the change count (L11 exit D1(b)), and
    // 66,965 before the structural series joined the expansion fit (the D1(b) review, S1), and
    // 66,951 before the publish-time share left the retained state (#480), and 66,975 before the
    // runtime baseline was re-measured (2026-11-30), and 66,765 before G1 counted the watch response
    // and a comment-list response in the heap (#282), and 66,679 at a change default of 128 (#583).
    ['analysis.completionTokens', 'analysis.completionTokensMax', 65_237],
  ];
  for (const [id, maximum, value] of cases) {
    expect(limitEntry(id).configurable, id).toMatchObject({ maximum });
    expect(limit(maximum), maximum).toBe(value);
    expect(hardMaximum(REGISTER, id), id).toBe(value);
    expect(at(id, value).get('packet.bytes')?.value, id).toBeGreaterThanOrEqual(floor);
    expect(at(id, value + 1).get('packet.bytes')?.value, id).toBeLessThan(floor);
  }
  // At 8 calls the packet cap is 18,583,296 bytes, under the floor. At a change default of 128 (#583)
  // it was 21,123,202, over that floor (21,564,707 before G1 counted the supersession
  // watch response and a comment-list response in the heap, #282, 22,496,261 while the snapshot blob cap was
  // 1 MiB, L11 area 2, 22,551,449 before the expansion was measured against the change count,
  // L11 exit D1(b), 22,510,742 before the structural series joined the fit, 22,447,719 before
  // the publish-time share left the retained state, #480, and 22,502,907 before the runtime
  // baseline was re-measured, 2026-11-30).
  expect(at('analysis.maxConcurrentCalls', 8).get('packet.bytes')?.value).toBe(18_583_296);
  // The concurrency maximum never passes the calls a run may make.
  expect(limit('analysis.maxConcurrentCallsMax')).toBeLessThanOrEqual(limit('analysis.maxCalls'));
  // The token maximum never passes the Q14(a) bound, the context less the smallest request.
  expect(limit('analysis.completionTokensMax')).toBeLessThanOrEqual(
    limit('analysis.model.contextTokens') -
      limit('analysis.fixedRequestBytes') -
      limit('analysis.model.templateTokens'),
  );
  // The Q10 joint maximum is sized beside a packet at the floor, not at today's packet cap, so it
  // leaves headroom above the sum of the defaults; one share raised to it leaves the floor.
  const members = Q10_RETAINED_INPUTS.filter(
    (id) => id !== 'research.maxRetainedBytes' && id !== 'config.maxBytes',
  );
  const defaults = members.reduce((total, id) => total + limit(id), 0);
  // 126,100,507 at the 16 KiB config cap; the 1 MiB cap (L11, item 9) took 1,032,192 more and
  // the event buffer counted off heap (L11, item 11) 916,121 more, and the config cap at one blob
  // response's decoded bytes (760,689, the item 9 review follow-up) gave 287,887 back, and the
  // event's decoded text counted off heap (the item 11 review follow-up) takes 916,120.
  // The floor at the largest required-only packet rather than the smallest valid one (the A1
  // follow-up) takes 8,926,825. The snapshot blob and session file caps at one blob response's
  // decoded bytes (L11, areas 2 and 3) give 38,172 back. The composed workflow heap (L11 exit D7)
  // takes 1,328,720, and the workflow parse peak beyond the response in flight 7,428,249. The
  // publish-time share leaving the research cache total (#480) gives 1,611,035 back. The runtime
  // baseline re-measured on 2026-11-30 takes 648,918 (from 107,489,374). The workflow parse peak
  // confirmed by 20 runs on the CI runner (2026-12-13) takes 48,235 (from 106,840,456). G1's
  // supersession watch response and comment-list response (#282) take 305,373 (from 106,792,221).
  // The change default of 160 (#583) takes 4,549,348 (from 106,486,848). The upstream disposition
  // in the floor packet (#607) takes 2,140 (from 101,937,500), and the longer `unsourced` one takes
  // 86 (from 101,935,360).
  expect(limit('runner.maxEvidenceRetainedBytes')).toBe(101_935_274);
  expect(limit('runner.maxEvidenceRetainedBytes')).toBeGreaterThan(defaults);
  const share = 'evidence.allocation.session.maxTotalBytes';
  const raised = hardMaximum(REGISTER, share);
  expect(raised).toBe(limit('runner.maxEvidenceRetainedBytes') - defaults + limit(share));
  expect(at(share, raised).get('packet.bytes')?.value).toBeGreaterThanOrEqual(floor);
  expect(at(share, raised + 1).get('packet.bytes')?.value).toBeLessThan(floor);
  // check:limits reports a register whose packet cap falls below the floor.
  const below = buildRegister(
    definitions.map((entry) =>
      entry.id === 'runner.unitExpansionHeapBytesPerChange'
        ? { ...entry, value: limit('runner.heapBytes') }
        : entry,
    ),
  );
  expect(settingProblems(below)).toContain(
    'packet.bytes: below limit:packet.floorBytes at the defaults',
  );
  expect(settingProblems(REGISTER)).toEqual([]);
});

/** The run register a config with these settings gets, as the parser and the snapshot build it. */
function registerAt(settings: Readonly<Record<string, number>>) {
  const parsed = parseReviewConfig(JSON.stringify(settingsDocument(settings)));
  if (!parsed.ok) throw new Error(`invalid settings: ${JSON.stringify(parsed.error)}`);
  return configRegister(parsed.config);
}

const HEAP_SIZED = [
  'runner.heapBytes',
  'packet.bytes',
  'runner.maxEvidenceRetainedBytes',
  'runner.maxEvidenceResponseBytes',
] as const;

// The relaunch sizes the old generation before the config is read, at the defaults, so a run
// register holds limit:runner.relaunchHeapBytes there, and limit:runner.heapBytes never exceeds
// it (SPEC-limit-register, Amended L12, heap held at the relaunch, #384). Lowering the model
// settings frees only off-heap memory, which the run cannot spend as heap.
test.each([
  ['limits.analysis.maxConcurrentCalls', 1],
  ['limits.analysis.completionTokens', 1],
])(
  'a lowered setting never raises the run heap or the caps sized from it above the default run: %s=%i',
  (field, value) => {
    const run = registerAt({ [field]: value });
    // It does free off-heap memory, which the unheld formula would have counted as heap.
    expect(run.get('runner.offHeapBytes')!.value).toBeLessThan(limit('runner.offHeapBytes'));
    expect(run.get('runner.relaunchHeapBytes')!.value).toBe(limit('runner.relaunchHeapBytes'));
    for (const id of HEAP_SIZED) expect(run.get(id)!.value).toBe(limit(id));
  },
);

// A lower deadline also shrinks what the evidence phase holds: limit:research.maxRetainedBytes,
// and the composed workflow heap (limit:runner.actionsComposedHeapBytes, L11 exit D7), whose node
// cap follows the deadline. The retained maximum rises by exactly what they free at the held heap,
// and no more.
test('a lowered deadline holds the run heap at the relaunch heap: limits.evidence.deadlineMs=3000', () => {
  const run = registerAt({ 'limits.evidence.deadlineMs': 3000 });
  expect(run.get('runner.offHeapBytes')!.value).toBeLessThan(limit('runner.offHeapBytes'));
  expect(run.get('runner.relaunchHeapBytes')!.value).toBe(limit('runner.relaunchHeapBytes'));
  expect(run.get('runner.heapBytes')!.value).toBe(limit('runner.relaunchHeapBytes'));
  const freed = (id: LimitId) => limit(id) - run.get(id)!.value;
  expect(freed('research.maxRetainedBytes')).toBeGreaterThan(0);
  expect(freed('runner.actionsComposedHeapBytes')).toBeGreaterThan(0);
  const rise =
    freed('research.maxRetainedBytes') +
    freed('runner.actionsComposedHeapBytes') / limit('runner.heapBytesPerRetainedByte');
  // The maximum is rounded down once, at each register.
  expect(
    Math.abs(
      run.get('runner.maxEvidenceRetainedBytes')!.value -
        (limit('runner.maxEvidenceRetainedBytes') + rise),
    ),
  ).toBeLessThan(1);
  expect(run.get('runner.evidenceRetainedHeapBytes')!.value).toBeLessThan(
    limit('runner.evidenceRetainedHeapBytes'),
  );
});

test('no setting below its default raises the run heap above the relaunch heap', () => {
  const definitions = runLimits().definitions;
  for (const entry of REGISTER.values()) {
    if (entry.configurable === undefined) continue;
    for (const value of [1, Math.floor(entry.value / 2)]) {
      const { register } = checkSettings(definitions, new Map([[entry.id, Math.max(1, value)]]));
      expect(register.get('runner.relaunchHeapBytes')!.value).toBe(
        limit('runner.relaunchHeapBytes'),
      );
      expect(register.get('runner.heapBytes')!.value).toBeLessThanOrEqual(
        limit('runner.relaunchHeapBytes'),
      );
    }
  }
});

/** The output of npm run probe:parse-cost -- packument, aggregates only (see the file). */
const PACKUMENT_FIXTURE = JSON.parse(
  readFileSync(
    fileURLToPath(new URL('../tests/probe-parse-cost/fixtures/packument.json', import.meta.url)),
    'utf8',
  ),
) as { measured: string; minTokensPerByte: number; points: { bytes: number; tokens: number }[] };

/** The output of npm run probe:parse-cost -- publish-times, aggregates only (see the file). */
const PUBLISH_TIMES_FIXTURE = JSON.parse(
  readFileSync(
    fileURLToPath(
      new URL('../tests/probe-parse-cost/fixtures/publish-times.json', import.meta.url),
    ),
    'utf8',
  ),
) as {
  measured: string;
  header: { topBytes: number };
  results: Omit<PublishTimeResults, 'invocations'>;
};

/** The register's publish-time charge, in sub-units (#523, H1). */
const registerCharge = (): WorkCharge => ({
  scale: WORK_SUB_UNITS,
  read: limit('npm.publishTimeReadWork'),
  token: limit('npm.publishTimeTokenWork'),
  byte: limit('npm.publishTimeByteWork'),
});

/** The work unit's cost a unit at the largest count timed, c, unrounded (#523, H4). */
const PUBLISH_TIME_UNIT_MS = workUnitCost(PUBLISH_TIMES_FIXTURE.results.workUnit);

/** Every publish-time read the probe recorded: the empty packument, crafted and live points. */
const PUBLISH_TIME_READS = PUBLISH_TIMES_FIXTURE.results.points.filter(
  (point) => point.counter === 'publish-times',
);

/** c × the charge of a read of `tokens` and `bytes`, in milliseconds. */
const chargedMs = (charge: WorkCharge, tokens: number, bytes: number) =>
  (PUBLISH_TIME_UNIT_MS * (charge.read + charge.token * tokens + charge.byte * bytes)) /
  charge.scale;

test('the publish-time charge and probed size recompute from the recorded probe timings', () => {
  // #523, H1, H5 and H12, decisions 1, 2 and 5 of 2026-12-12: each weight is the probe's ratio at
  // the largest count timed, in whole sub-units, and the read charge covers the slowest recorded
  // read; the size probed is the largest every crafted shape was timed at.
  const results = PUBLISH_TIMES_FIXTURE.results;
  expect(WORK_SUB_UNITS).toBe(1_000_000);
  expect(registerCharge()).toEqual(publishTimeCharge(results, WORK_SUB_UNITS));
  // Every shape was timed up to it: the least of the shapes' largest bodies, not the target size.
  expect(limit('npm.publishTimeProbedBytes')).toBe(
    Math.min(...probedShapes().map(({ series }) => series.at(-1)!.bytes)),
  );
  // By hand: A ÷ c and B ÷ c rounded up, 0.3016 and 0.03346 (results.ratios.*.largest); ρ from
  // packument 26, 8,853.30 − 1,317.39 − 755.29 = 6,780.62, rounded up to 6,781 units.
  expect(results.ratios.tokenCost.largest).toBe(0.3016);
  expect(results.ratios.byteCost.largest).toBe(0.03346);
  expect(registerCharge()).toEqual({
    scale: 1_000_000,
    read: 6_781_000_000,
    token: 301_600,
    byte: 33_460,
  });
  expect(limit('npm.publishTimeProbedBytes')).toBe(97_240_162);
  expect(PUBLISH_TIMES_FIXTURE.header.topBytes).toBe(97_241_128);
  // Mutations: the weights at the cap's count (0.2651 and 0.02941), or ρ from the read alone
  // (r ÷ c, 1,371 units), are not these.
  const atCap = (cost: AtCounts) => ({
    ...cost,
    largest: cost.maxWork,
  });
  const capWeights = publishTimeCharge(
    {
      ...results,
      ratios: {
        ...results.ratios,
        tokenCost: atCap(results.ratios.tokenCost),
        byteCost: atCap(results.ratios.byteCost),
      },
    },
    WORK_SUB_UNITS,
  );
  expect(capWeights).toMatchObject({ token: 265_100, byte: 29_410 });
  expect(capWeights).not.toEqual(registerCharge());
  expect(Math.ceil(results.readMs / PUBLISH_TIME_UNIT_MS)).toBe(1371);
  for (const id of [
    'npm.publishTimeReadWork',
    'npm.publishTimeTokenWork',
    'npm.publishTimeByteWork',
    'npm.publishTimeProbedBytes',
  ] as const)
    expect(limitEntry(id).basis, id).toMatchObject({
      kind: 'measured',
      command: 'npm run probe:parse-cost -- publish-times',
      measured: PUBLISH_TIMES_FIXTURE.measured,
    });
});

test('every recorded publish-time read costs at most its charge at the work unit cost', () => {
  // #523, criterion 3: the empty packument, every crafted point and every live packument.
  const charge = registerCharge();
  expect(PUBLISH_TIME_READS).toHaveLength(1 + 23 * 5 + 30);
  for (const point of PUBLISH_TIME_READS)
    expect(chargedMs(charge, point.units, point.bytes), point.shape).toBeGreaterThanOrEqual(
      point.slowestMs,
    );
  // Live packument 26 sets the read charge, a ratio of charge to time of 1.00004.
  const tightest = PUBLISH_TIME_READS.reduce((a, b) =>
    chargedMs(charge, b.units, b.bytes) / b.slowestMs <
    chargedMs(charge, a.units, a.bytes) / a.slowestMs
      ? b
      : a,
  );
  expect(tightest.shape).toBe('packument 26');
  expect(chargedMs(charge, tightest.units, tightest.bytes) / tightest.slowestMs).toBeCloseTo(
    1.00004,
    5,
  );
  // Mutation: the read charged at r alone, 1,371 units, leaves packument 26 uncovered.
  const fromRead = { ...charge, read: 1371 * WORK_SUB_UNITS };
  const packument26 = PUBLISH_TIME_READS.find((point) => point.shape === 'packument 26')!;
  expect(chargedMs(fromRead, packument26.units, packument26.bytes)).toBeLessThan(
    packument26.slowestMs,
  );
});

/** Each probed shape's timed series, from the empty packument up, by shape and chunk size. */
function probedShapes() {
  const empty = PUBLISH_TIME_READS.find((point) => point.shape === 'empty packument')!;
  const crafted = PUBLISH_TIME_READS.filter(
    (point) => point.shape !== 'empty packument' && !/^packument \d+$/u.test(point.shape),
  );
  const keys = [...new Set(crafted.map((point) => `${point.shape}|${point.chunkBytes}`))];
  const cost = (point: (typeof crafted)[number]) => ({
    bytes: point.bytes,
    tokens: point.units,
    slowestMs: point.slowestMs,
  });
  return keys.map((key) => ({
    key,
    series: [
      cost(empty),
      ...crafted.filter((point) => `${point.shape}|${point.chunkBytes}` === key).map(cost),
    ],
  }));
}

/**
 * The reader's CPU on every probed shape at a register's work cap and byte share (#523, H6): one
 * read alone, and after every other read of its request share was an empty read costing r.
 */
function publishTimeCpu(register: ReadonlyMap<string, { value: number }>) {
  const cap = register.get('research.maxWork')!.value;
  const share = register.get(
    'evidence.allocation.signals.readers.publishTimes.maxTotalBytes',
  )!.value;
  const reads = register.get('evidence.allocation.signals.readers.publishTimes.maxRequests')!.value;
  const readMs = PUBLISH_TIMES_FIXTURE.results.readMs;
  return probedShapes().map(({ key, series }) => ({
    key,
    one: publishTimeStop(series, registerCharge(), cap, share, 1, readMs),
    most: publishTimeStop(series, registerCharge(), cap, share, reads, readMs),
  }));
}

/** The register at the longest evidence deadline, every other setting at its default (H9). */
function longestDeadline() {
  const definitions = [...REGISTER.values()].map(({ value, ...entry }): LimitDefinition =>
    entry.basis.kind === 'derived' ? entry : { ...entry, value },
  );
  return buildRegister(
    definitions,
    new Map([['evidence.envelope.totalTimeoutMs', limit('job.maxEvidenceDeadlineMs')]]),
  );
}

test('the publish-time reader stays within the work cap CPU on every probed shape at both deadlines', () => {
  // #523, H6 and H7: at the defaults and at the longest evidence deadline, each of the 22 crafted
  // shapes in large chunks and surrogate pairs in small chunks stops inside the sizes timed
  // (publishTimeStop throws past them), and its CPU, plus r for each other read, is at most the
  // work cap's count of work units at c.
  const longest = longestDeadline();
  // 6,831,994 before G1's 21-minute default and publication reserve (#282).
  expect(longest.get('research.maxWork')!.value).toBe(6_895_073);
  for (const register of [REGISTER, longest]) {
    const bound = register.get('research.maxWork')!.value * PUBLISH_TIME_UNIT_MS;
    const shapes = publishTimeCpu(register);
    expect(shapes).toHaveLength(23);
    for (const { key, one, most } of shapes) {
      expect(one.cpuMs, key).toBeLessThanOrEqual(bound);
      expect(most.cpuMs, key).toBeLessThanOrEqual(bound);
      expect(Math.max(one.bytes, most.bytes), key).toBeLessThanOrEqual(
        limit('npm.publishTimeProbedBytes'),
      );
    }
  }
  // By hand (H6): the bound is 2,280.4 ms at the defaults and 4,683.5 ms at the longest deadline
  // (4,640.6 before G1's 21-minute default and publication reserve, #282); the costliest shape is
  // surrogate pairs in small chunks, on one read: 1,748.8 ms at the defaults and 3,580.9 ms at the
  // longest deadline. On the most reads there it is 3,451.1 ms (3,638.0 before G1, and 3,679.9 at a change default of 128,
  // #583, whose fewer reads left more of the work cap for their bodies).
  expect(limit('research.maxWork') * PUBLISH_TIME_UNIT_MS).toBeCloseTo(2280.4, 1);
  expect(6_895_073 * PUBLISH_TIME_UNIT_MS).toBeCloseTo(4683.5, 1);
  const small = (register: ReadonlyMap<string, { value: number }>) =>
    publishTimeCpu(register).find(({ key }) => key === 'surrogate pairs|1024')!;
  expect(small(REGISTER).one).toMatchObject({ stop: 'share', bytes: 44_697_205 });
  expect(small(REGISTER).one.cpuMs).toBeCloseTo(1748.8, 1);
  expect(small(longest).one.cpuMs).toBeCloseTo(3580.9, 0);
  expect(small(longest).most.stop).toBe('work');
  expect(small(longest).most.cpuMs).toBeCloseTo(3451.1, 0);
});

test('a byte share at the size probed stops inside every timed series', () => {
  // #523, H7: a lower packument rate or smaller weights could make the size probed cap the share.
  for (const { key, series } of probedShapes())
    expect(
      publishTimeStop(
        series,
        registerCharge(),
        Number.MAX_SAFE_INTEGER / WORK_SUB_UNITS,
        limit('npm.publishTimeProbedBytes'),
        1,
        0,
      ),
      key,
    ).toMatchObject({ stop: 'share', bytes: limit('npm.publishTimeProbedBytes') });
});

test('the publish-time reader stays within the work cap CPU after the costliest live reads', () => {
  // #523, H6: every other read of the request share is live packument 26, whose slowest run costs
  // all but 0.004% of its charge, and the shape reads with what is left of the cap and the share.
  const charge = registerCharge();
  const live = PUBLISH_TIME_READS.find((point) => point.shape === 'packument 26')!;
  const units = (charge.read + charge.token * live.units + charge.byte * live.bytes) / charge.scale;
  const costliest = [REGISTER, longestDeadline()].map((register) => {
    const cap = register.get('research.maxWork')!.value;
    const value = (name: string) =>
      register.get(`evidence.allocation.signals.readers.publishTimes.${name}`)!.value;
    const others = value('maxRequests') - 1;
    const cpu = probedShapes().map(
      ({ series }) =>
        others * live.slowestMs +
        publishTimeStop(
          series,
          charge,
          cap - others * units,
          value('maxTotalBytes') - others * live.bytes,
          1,
          0,
        ).cpuMs,
    );
    const most = Math.max(...cpu);
    expect(most).toBeLessThanOrEqual(cap * PUBLISH_TIME_UNIT_MS);
    return most;
  });
  // By hand: 319 × 6.0136 ms and a last read of 355.6 ms are 99.7% of the 2,280.4 ms bound.
  expect(costliest[0]).toBeCloseTo(2273.9, 1);
  expect(costliest[1]).toBeCloseTo(4633.1, 1);
});

test('the publish-time reader at the work cap takes at most a quarter of the evidence deadline on a slower runner', () => {
  // #523, H8 and criterion 10: c × the work cap, the costliest probed shape, and the register's
  // own cost a work unit × the work cap, each on a runner HARM_SLOWER_RUNNER times slower.
  for (const register of [REGISTER, longestDeadline()]) {
    const quarter = register.get('evidence.envelope.totalTimeoutMs')!.value / 4;
    const cap = register.get('research.maxWork')!.value;
    const costliest = Math.max(
      ...publishTimeCpu(register).flatMap(({ one, most }) => [one.cpuMs, most.cpuMs]),
    );
    expect(HARM_SLOWER_RUNNER * PUBLISH_TIME_UNIT_MS * cap).toBeLessThanOrEqual(quarter);
    expect(HARM_SLOWER_RUNNER * costliest).toBeLessThanOrEqual(quarter);
    expect(
      HARM_SLOWER_RUNNER * limit('runner.parseMsPerResearchWorkUnit') * cap,
    ).toBeLessThanOrEqual(quarter);
  }
  // The work cap in sub-units stays a safe integer at the latest evidence deadline (H2).
  expect(
    Number.isSafeInteger(longestDeadline().get('research.maxWork')!.value * WORK_SUB_UNITS),
  ).toBe(true);
});

test('the publish-time byte share is what the work cap lets the reader charge at the lowest measured packument rate', () => {
  // D1, approved by the maintainer on 2026-11-29 (#480), with the rate decided on 2026-11-30 at
  // 01:06Z (#480) and the charge of #523 (H10): the share is the work cap over the token weight
  // times the lowest measured tokens per decoded byte plus the byte weight, rounded down, and never
  // above the largest size the probe timed. Its setting follows that maximum when unset.
  const id = 'evidence.allocation.signals.readers.publishTimes.maxTotalBytes';
  const rate = limitEntry('npm.packumentMinTokensPerByte');
  expect(rate.basis).toMatchObject({
    kind: 'measured',
    command: 'npm run probe:parse-cost -- packument',
    measured: PACKUMENT_FIXTURE.measured,
  });
  expect(PACKUMENT_FIXTURE.points.length).toBeGreaterThanOrEqual(20);
  expect(packumentMinTokensPerByte(PACKUMENT_FIXTURE.points)).toBe(rate.value);
  expect(PACKUMENT_FIXTURE.minTokensPerByte).toBe(rate.value);
  for (const point of PACKUMENT_FIXTURE.points)
    expect(point.tokens / point.bytes).toBeGreaterThanOrEqual(rate.value);
  const charge = registerCharge();
  const perByte = (tokensPerByte: number) =>
    (charge.token * tokensPerByte + charge.byte) / WORK_SUB_UNITS;
  const maximum = limit('signals.publishTimes.maxTotalBytesMax');
  expect(maximum).toBe(
    Math.min(
      Math.floor(limit('research.maxWork') / perByte(rate.value)),
      limit('npm.publishTimeProbedBytes'),
    ),
  );
  // By hand: 0.3016 × 0.1381 + 0.03346 = 0.07511096 units a byte, and 3,357,250 ÷ 0.07511096 =
  // 44,697,205.3, rounded down; 1.84 times the 24,310,282 that a whole unit for each token gave.
  expect(perByte(rate.value)).toBeCloseTo(0.07511096, 12);
  expect(maximum).toBe(44_697_205);
  expect(Math.floor(limit('research.maxWork') / rate.value)).toBe(24_310_282);
  // On stubs (a work cap of 2,000 units, weights of 0.3 and 0.03, a rate of 0.15 and a largest
  // size timed of 18,000 bytes), min(⌊2,000 ÷ 0.075⌋, 18,000) = 18,000. A whole unit for each
  // token would give ⌊2,000 ÷ 0.15⌋ = 13,333, and leaving out the largest size timed 26,666.
  const basis = limitEntry('signals.publishTimes.maxTotalBytesMax').basis;
  if (basis.kind !== 'derived') throw new Error('the maximum is derived');
  expect(basis.inputs).toEqual([
    'research.maxWork',
    'npm.packumentMinTokensPerByte',
    'npm.publishTimeTokenWork',
    'npm.publishTimeByteWork',
    'npm.publishTimeProbedBytes',
  ]);
  expect(basis.formula(2000, 0.15, 300_000, 30_000, 18_000)).toBe(18_000);
  expect(basis.formula(2000, 0.15, 300_000, 30_000, 1_000_000)).toBe(26_666);
  expect(basis.formula(2000, 0.15, 1_000_000, 0, 1_000_000)).toBe(13_333);
  expect(REGISTER.has('npm.packumentTokensPerByte')).toBe(false);
  // The default is the maximum at the defaults, and the setting follows it.
  expect(limitEntry(id).configurable).toMatchObject({
    setting: 'limits.evidenceBytes.publishTimeSignal',
    maximum: 'signals.publishTimes.maxTotalBytesMax',
    followsMaximum: true,
    default: maximum,
  });
  expect(limit(id)).toBe(maximum);
  expect(hardMaximum(REGISTER, id)).toBe(maximum);
  // The work cap binds first on every packument probed, while the read charge covers the tokens
  // of bytes charged before they are parsed: at its rate, the bytes the work cap lets the reader
  // charge are within the share.
  for (const point of PACKUMENT_FIXTURE.points)
    expect(limit('research.maxWork') / perByte(point.tokens / point.bytes)).toBeLessThanOrEqual(
      maximum,
    );
  // The document that showed the largest rate's cap binding first at a whole unit for each token: over
  // 15,851,038 bytes and under the work cap then, it fits the share.
  expect(PACKUMENT_FIXTURE.points).toContainEqual({ bytes: 15_993_077, tokens: 3_011_092 });
  expect(15_993_077).toBeLessThanOrEqual(maximum);
  // At the longest evidence deadline the share is 91,798,493 bytes (90,958,682 before G1's 21-minute
  // default and publication reserve, #282), inside the largest size timed (H9), so the cap there
  // does not bind.
  const longest = longestDeadline();
  expect(longest.get('signals.publishTimes.maxTotalBytesMax')!.value).toBe(91_798_493);
  expect(longest.get(id)!.value).toBe(91_798_493);
  // The reader keeps no packument, so the share is neither retained state nor cache.
  expect(Q10_RETAINED_INPUTS).not.toContain(id);
  const cache = limitEntry('research.cache.maxTotalBytes').basis;
  expect(cache.kind === 'derived' && cache.inputs).not.toContain(id);
  expect(cache.kind === 'derived' && cache.inputs).not.toContain(
    'evidence.allocation.signals.maxTotalBytes',
  );
  expect(limit('research.cache.maxTotalBytes')).toBe(
    limit('evidence.allocation.registry.maxTotalBytes') +
      limit('evidence.allocation.upstream.maxTotalBytes') +
      limit('evidence.allocation.advisory.maxTotalBytes') +
      limit('evidence.allocation.signals.maxTotalBytes') -
      limit(id),
  );
});

test('the publish-time share, unset, follows its maximum when a shorter deadline lowers the work cap', () => {
  // Approved by the maintainer on 2026-11-30 at 01:06Z (#480, "Follow the maximum when unset").
  const id = 'evidence.allocation.signals.readers.publishTimes.maxTotalBytes';
  const run = registerAt({ 'limits.evidence.deadlineMs': 60_000 });
  const maximum = run.get('signals.publishTimes.maxTotalBytesMax')!.value;
  expect(maximum).toBeLessThan(limit('signals.publishTimes.maxTotalBytesMax'));
  expect(maximum).toBe(
    Math.floor(
      (run.get('research.maxWork')!.value * WORK_SUB_UNITS) /
        (limit('npm.publishTimeTokenWork') * limit('npm.packumentMinTokensPerByte') +
          limit('npm.publishTimeByteWork')),
    ),
  );
  expect(run.get(id)!.value).toBe(maximum);
  // An explicit setting is kept, and one above the maximum is refused with category limits.
  expect(registerAt({ 'limits.evidenceBytes.publishTimeSignal': 1_000_000 }).get(id)!.value).toBe(
    1_000_000,
  );
  const above = parseReviewConfig(
    JSON.stringify(settingsDocument({ 'limits.evidenceBytes.publishTimeSignal': limit(id) + 1 })),
  );
  expect(above).toMatchObject({ ok: false, error: { category: 'limits' } });
});

test('the watch covers pending work at the default timeout and keeps its quota at every timeout', () => {
  // G1 requirement 15 and Task 3's values (#564): the check count covers the window less the final
  // check's allowance at the 21-minute default, and is fixed there, so the quota entries that count
  // watch reads do not move with the adopter's timeout.
  expect(limit('freshness.watchChecks')).toBe(
    Math.ceil(
      (limit('job.window') - limit('job.freshnessAllowance')) / limit('freshness.watchIntervalMs'),
    ),
  );
  expect(limit('freshness.watch.maxRequests')).toBe(54);
  expect(limit('freshness.watch.maxTotalBytes')).toBe(28_311_552);
  expect(limit('research.githubQuota.reserve')).toBe(78);
  for (const minutes of [17, 59])
    withRunLimits(runAtJobTimeout(minutes), () => {
      expect(limit('freshness.watchChecks'), String(minutes)).toBe(18);
      expect(limit('github.token.requestCapMax'), String(minutes)).toBe(904);
      expect(limit('research.githubQuota.reserve'), String(minutes)).toBe(78);
    });
});

test("publication's comment collection fits the analysis-phase slack, and the stale-comment discovery fits the heap", () => {
  // G1 planning duty 4 (#282): after analysis and beside the packet, publication holds T3's whole
  // comment collection, which T3 copies, at the evidence parse rate, with the step summary and the
  // comment body as UTF-16. No register term is added while that fits the slack the packet leaves.
  const heap = limit('runner.heapBytes');
  const collection =
    limit('publication.commentListPages') *
    limit('publication.commentList.maxResponseBytes') *
    limit('runner.heapBytesPerEvidenceByte');
  const publication =
    collection + 2 * limit('github.stepSummary.maxBytes') + 2 * limit('comment.maxBodyCodeUnits');
  const slack =
    heap -
    limit('analysis.replyHeapBytes') -
    limit('runner.unitExpansionHeapBytes') -
    limit('packet.bytes') * limit('runner.heapBytesPerPacketByte');
  expect(publication).toBeLessThan(slack);
  // The discovery runs before the evidence phase and keeps only T2's indicator, so its collection
  // is released before any evidence read starts and has the whole heap. The slack is always below
  // the heap, so the check above fails first; this states the spec's claim rather than adding a
  // separate guard. What keeps the collection released is the pipeline keeping only the indicator
  // (src/pipeline.test.ts > hands off only the pre-config step's indicator, never the rest of its
  // result).
  expect(collection).toBeLessThan(heap);
});

test('the upstream JSON entry cap holds the largest legitimate use at the default change limit', () => {
  // The highest cumulative upstream entries per member measured on the #462 uv PRs.
  const entriesPerMember = 7777;
  expect(limit('packet.changes') * entriesPerMember).toBeLessThanOrEqual(
    limit('research.maxJsonEntries'),
  );
});
