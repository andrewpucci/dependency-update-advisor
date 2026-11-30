import { readdirSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isAlias, isMap, isScalar, isSeq, parseDocument } from 'yaml';
import type * as Format from '../../src/format.js';
import type * as Limits from '../../src/limits.js';
import type * as Guide from './budget-guide.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
// Loaded by path, not by a static import: tsc rejects a literal `.ts` specifier, and Node runs
// the register source directly, as scripts/complexity/report.mjs does.
const {
  PENDING_AUDIT,
  REGISTER,
  WORKFLOW_INPUT_SETTING_PREFIX,
  buildRegister,
  definitionsOf,
  hardMaximum,
  settingProblems,
} = (await import(pathToFileURL(join(ROOT, 'src/limits.ts')).href)) as typeof Limits;
const { BINARY_BYTES, DURATION_MS } = (await import(
  pathToFileURL(join(ROOT, 'src/format.ts')).href
)) as typeof Format;
const { budgetGuide, guideProblems, readGuide } = (await import(
  pathToFileURL(join(ROOT, 'scripts/limits/budget-guide.ts')).href
)) as typeof Guide;
type Limit = Limits.Limit;

export type SourceFile = { file: string; text: string };
export type AllowedSpecLine = { file: string; line: string; values: number[]; reason: string };
/**
 * An approved spec line that cites a limit an amendment later deleted. The approved wording stays
 * as it was; the amendment below it records the change (SPEC-limit-register section 4,
 * the citations amendment).
 */
export type SupersededCitation = { file: string; line: string; id: string; amendment: string };

/**
 * False since migration closed (L11 exit, #383): every unjustified entry is a problem, so a new
 * limit without a basis fails check:limits.
 */
export const MIGRATION_OPEN = false;

const WORKFLOW_PREFIX = 'workflow.';

/**
 * Repository tooling policy outside the register (SPEC-limit-register section 4, register scope,
 * L11 Q25(a), approved 2026-11-27, #383): no adopter bears these values and no outside constraint
 * bounds them. This repository's own CI job timeouts are checked against the workflow files here,
 * as register entries are, so they cannot drift unseen.
 */
/* oxlint-disable no-magic-numbers, limits/no-literal-limit -- repository tooling policy outside the register (see above) */
export const TOOLING_TIMEOUT_MINUTES: Readonly<Record<string, number>> = Object.freeze({
  'workflow.ci.quality.timeoutMinutes': 10,
  'workflow.complexity.report.timeoutMinutes': 10,
  'workflow.complexity.comment.timeoutMinutes': 5,
});
/* oxlint-enable no-magic-numbers, limits/no-literal-limit */

/**
 * Spec lines are checked only for register values above this floor: smaller values match hundreds
 * of unrelated spec lines, so checking them would make the allowlist unreviewable. Repository
 * tooling policy outside the register (section 4, register scope, L11 Q25(a), #383).
 */
// oxlint-disable-next-line limits/no-literal-limit -- repository tooling policy outside the register (see above)
export const SPEC_VALUE_FLOOR = 64;
const TEST_SEPARATOR = ' > ';
const NUMBER_RUN = /[\w.,]+/g;
const WHOLE_NUMBER = /^(?:\d+|\d{1,3}(?:[,_]\d{3})+)$/;
/** A `limit:<id>` citation, backticked or bare; an id is dotted (`packet.bytes`). */
const CITATION = /(?<![\w-])limit:([A-Za-z][\w]*(?:\.[\w]+)+)/g;
const NONE = 'none:';
/** Markers that make a test file skip or narrow its tests, so a named test might never run. */
const SKIPPING = /\b(?:test|it|describe)\.(?:skip|skipIf|only|todo)\b/;
/** Issue and PR references (`#350`) and URLs name things, never limits. */
const NOT_A_VALUE = /https?:\/\/\S+|#\d+/g;
/** Allowlist reasons that only hold during migration. */
export const PENDING_AMENDMENT = 'pending amendment';

function lineOf(text: string, offset: number): number {
  return text.slice(0, offset).split('\n').length;
}

function camelCase(stem: string): string {
  return stem.replace(/-([a-z0-9])/g, (_, next: string) => next.toUpperCase());
}

function timeoutId(file: string, jobId: string, step?: number): string {
  const stem = basename(file).replace(/\.ya?ml$/, '');
  const where = step === undefined ? jobId : `${jobId}.steps.${step}`;
  return `${WORKFLOW_PREFIX}${camelCase(stem)}.${where}.timeoutMinutes`;
}

type Timeout = { id: string; node: unknown; label: string };

/** A `timeout-minutes` set by a workflow input (SPEC-limit-register, Job Timeout Input J4). */
const INPUT_EXPRESSION = /^\$\{\{\s*inputs\.([A-Za-z_][\w-]*)\s*\}\}$/;
/** The `setting` of a register entry that a reusable-workflow input sets. */
const INPUT_SETTING_PREFIX = WORKFLOW_INPUT_SETTING_PREFIX;

/** Every `timeout-minutes` in a job: the job's own, then each step's (by position). */
function jobTimeouts(file: string, jobId: string, job: unknown): Timeout[] {
  if (!isMap(job)) return [];
  const timeouts: Timeout[] = [];
  const own = job.get('timeout-minutes', true);
  if (own !== undefined)
    timeouts.push({ id: timeoutId(file, jobId), node: own, label: `job ${jobId}` });
  const steps = job.get('steps', true);
  if (isSeq(steps))
    steps.items.forEach((step, index) => {
      const value = isMap(step) ? step.get('timeout-minutes', true) : undefined;
      if (value !== undefined)
        timeouts.push({
          id: timeoutId(file, jobId, index),
          node: value,
          label: `job ${jobId} step ${index}`,
        });
    });
  return timeouts;
}

type WorkflowTimeout = {
  file: string;
  where: string;
  timeout: Timeout;
  inputs: ReadonlyMap<string, unknown>;
};

/** The `default` of each `on.workflow_call` input, by input name. */
function inputDefaults(document: ReturnType<typeof parseDocument>): Map<string, unknown> {
  const inputs = document.getIn(['on', 'workflow_call', 'inputs'], true);
  const defaults = new Map<string, unknown>();
  if (isMap(inputs))
    for (const pair of inputs.items) {
      const name = String(isScalar(pair.key) ? pair.key.value : pair.key);
      defaults.set(name, isMap(pair.value) ? pair.value.get('default') : undefined);
    }
  return defaults;
}

/** Every `timeout-minutes` in one workflow file, with the file and line it is on. */
function workflowTimeouts({ file, text }: SourceFile): WorkflowTimeout[] {
  const document = parseDocument(text);
  const jobs = document.get('jobs', true);
  if (!isMap(jobs)) return [];
  const inputs = inputDefaults(document);
  return jobs.items.flatMap((pair) => {
    const jobId = String(isScalar(pair.key) ? pair.key.value : pair.key);
    return jobTimeouts(file, jobId, pair.value).map((timeout) => {
      const range = (timeout.node as { range?: [number] }).range;
      return { file, where: `${file}:${lineOf(text, range?.[0] ?? 0)}`, timeout, inputs };
    });
  });
}

/**
 * The configured entry an input sets for `id`: the entry itself, or the one a derived copy follows.
 * A copy has that entry as its only input and equals it at the default, the minimum and the
 * maximum, so a formula that only matches at the default is not taken for one.
 */
function inputSource(
  register: ReadonlyMap<string, Limit>,
  id: string,
  input: string,
): Limit | undefined {
  const sets = (entry: Limit | undefined) =>
    entry?.configurable?.setting === `${INPUT_SETTING_PREFIX}${input}`;
  const entry = register.get(id);
  if (sets(entry)) return entry;
  if (entry?.basis.kind !== 'derived' || entry.basis.inputs.length !== 1) return undefined;
  const source = register.get(entry.basis.inputs[0]);
  if (source?.configurable === undefined || !sets(source)) return undefined;
  const { minimum, maximum } = source.configurable;
  const definitions = definitionsOf(register);
  const values = [source.configurable.default, register.get(maximum)?.value];
  if (minimum !== undefined) values.push(register.get(minimum)?.value);
  const copies = values.every(
    (value) =>
      value !== undefined &&
      buildRegister(definitions, new Map([[source.id, value]])).get(id)?.value === value,
  );
  return copies ? source : undefined;
}

/** The problem with a `timeout-minutes` written as an input expression, if any. */
function inputTimeoutProblem(
  register: ReadonlyMap<string, Limit>,
  { where, timeout: { id, label }, inputs }: WorkflowTimeout,
  input: string,
): string | undefined {
  const source = inputSource(register, id, input);
  if (source?.configurable === undefined)
    return `${where}: ${label} timeout-minutes reads inputs.${input}, which sets no register entry ${id} or a copy of one`;
  const declared = inputs.get(input);
  if (declared !== source.configurable.default)
    return `${where}: ${label} reads inputs.${input}, whose ${input} default ${String(declared)} differs from ${source.id} (${source.configurable.default})`;
  return undefined;
}

/**
 * The problem with one `timeout-minutes`, if any: it must be a literal matching its entry, or
 * read the workflow input that sets its entry.
 */
function timeoutProblem(
  register: ReadonlyMap<string, Limit>,
  found: WorkflowTimeout,
): string | undefined {
  const { where, timeout } = found;
  const { id, node, label } = timeout;
  const input =
    isScalar(node) && typeof node.value === 'string' ? INPUT_EXPRESSION.exec(node.value) : null;
  if (!isAlias(node) && input !== null) return inputTimeoutProblem(register, found, input[1]);
  // An alias or other expression hides the number from this check, so the value must be literal.
  if (isAlias(node) || !isScalar(node) || typeof node.value !== 'number')
    return `${where}: ${label} timeout-minutes must be a literal number`;
  const expected = register.get(id)?.value ?? TOOLING_TIMEOUT_MINUTES[id];
  if (expected === undefined)
    return `${where}: ${label} has timeout-minutes but no register entry ${id}`;
  if (expected !== node.value)
    return `${where}: ${label} timeout-minutes ${String(node.value)} differs from ${id} (${expected})`;
  return undefined;
}

/**
 * A workflow whose timeout reads an input must pass that same input on to the action under the
 * input's hyphenated name, since the action derives its job budget from the value it receives
 * (SPEC-limit-register, Job Timeout Input Amendment J4; code review of #494).
 */
function inputPassProblems({ file, text }: SourceFile, input: string): string[] {
  const key = input.replaceAll('_', '-');
  const expected = `\${{ inputs.${input} }}`;
  const jobs = parseDocument(text).get('jobs', true);
  const problems: string[] = [];
  let passed = false;
  if (isMap(jobs))
    for (const pair of jobs.items) {
      const jobId = String(isScalar(pair.key) ? pair.key.value : pair.key);
      const steps = isMap(pair.value) ? pair.value.get('steps', true) : undefined;
      if (!isSeq(steps)) continue;
      steps.items.forEach((step, index) => {
        const values = isMap(step) ? step.get('with', true) : undefined;
        const node = isMap(values) ? values.get(key, true) : undefined;
        if (node === undefined) return;
        passed = true;
        const value = isScalar(node) ? node.value : undefined;
        if (value === expected) return;
        const range = (node as { range?: [number] }).range;
        problems.push(
          `${file}:${lineOf(text, range?.[0] ?? 0)}: job ${jobId} step ${index} passes ${key} ${String(value)}, not ${expected}`,
        );
      });
    }
  if (!passed) problems.push(`${file}: no step passes inputs.${input} as ${key}`);
  return problems;
}

/** Each job's `timeout-minutes` must match its register entry, and each entry must have a job. */
export function workflowProblems(
  register: ReadonlyMap<string, Limit>,
  workflows: readonly SourceFile[],
): string[] {
  const timeouts = workflows.flatMap(workflowTimeouts);
  const found = new Set(timeouts.map(({ timeout }) => timeout.id));
  const problems = timeouts.flatMap((found) => {
    const problem = timeoutProblem(register, found);
    return problem ? [problem] : [];
  });
  for (const workflow of workflows) {
    const read = new Set(
      timeouts.flatMap(({ file, timeout: { node } }) => {
        const match =
          file === workflow.file && isScalar(node) && typeof node.value === 'string'
            ? INPUT_EXPRESSION.exec(node.value)
            : null;
        return match ? [match[1]] : [];
      }),
    );
    for (const input of read) problems.push(...inputPassProblems(workflow, input));
  }
  for (const id of [...register.keys(), ...Object.keys(TOOLING_TIMEOUT_MINUTES)]) {
    if (id.startsWith(WORKFLOW_PREFIX) && !found.has(id)) {
      problems.push(`${id}: no job with timeout-minutes in the workflow files`);
    }
  }
  return problems;
}

/**
 * A workflow literal that repeats a register value: YAML and inline scripts cannot import the
 * register, so check:limits compares them, as it does `timeout-minutes`.
 */
export type WorkflowLiteral = Readonly<{ file: string; pattern: RegExp; id: string }>;

export const WORKFLOW_LITERALS: readonly WorkflowLiteral[] = Object.freeze([
  {
    file: '.github/workflows/complexity.yml',
    pattern: /\bbody\.length > (\d+)\b/g,
    id: 'complexity.maxCommentCodeUnits',
  },
]);

/** Each listed workflow literal must exist and equal its register entry. */
export function workflowLiteralProblems(
  register: ReadonlyMap<string, Limit>,
  workflows: readonly SourceFile[],
  literals: readonly WorkflowLiteral[] = WORKFLOW_LITERALS,
): string[] {
  return literals.flatMap(({ file, pattern, id }): string[] => {
    const entry = register.get(id);
    if (entry === undefined)
      return [`${file}: maps a literal to ${id}, which is not in the register`];
    const workflow = workflows.find((candidate) => candidate.file === file);
    const matches = workflow ? [...workflow.text.matchAll(pattern)] : [];
    if (matches.length === 0) return [`${file}: no literal for ${id} matches ${String(pattern)}`];
    return matches.flatMap((match) =>
      Number(match[1]) === entry.value
        ? []
        : [
            `${file}:${lineOf(workflow?.text ?? '', match.index ?? 0)}: literal ${match[1]} differs from ${id} (${entry.value})`,
          ],
    );
  });
}

/** A number followed by a size or duration unit (`16 KiB`, `1.5 MiB`, `240 seconds`). */
const UNIT_VALUE = /(?<![\w.,])(\d+(?:\.\d+)?)\s*(KiB|MiB|GiB|seconds?|minutes?|min|hours?)\b/g;

/** The register unit a spec unit converts to, and its size in that unit. */
function unitScale(unit: string): { unit: string; scale: number } {
  if (unit in BINARY_BYTES)
    return { unit: 'bytes', scale: BINARY_BYTES[unit as keyof typeof BINARY_BYTES] };
  const duration = unit.startsWith('hour') ? 'hour' : unit.startsWith('min') ? 'minute' : 'second';
  return { unit: 'milliseconds', scale: DURATION_MS[duration] };
}

export type StatedEntry = { value: number; unit: string };

/**
 * The register values a line states: a whole number (plain, comma-, or underscore-grouped)
 * equal to any value, or a number with a size or duration unit that converts to the value of an
 * entry in that unit.
 */
export function statedValues(line: string, entries: readonly StatedEntry[]): number[] {
  const text = line.replace(NOT_A_VALUE, ' ');
  const values = entries.map((entry) => entry.value);
  const stated = new Set<number>();
  // A number with a unit is compared only after conversion: 128 KiB is not 128 changes.
  for (const [run] of text.replace(UNIT_VALUE, ' ').matchAll(NUMBER_RUN)) {
    const token = run.replace(/[.,]+$/, '');
    if (!WHOLE_NUMBER.test(token)) continue;
    const value = Number(token.replace(/[,_]/g, ''));
    if (values.includes(value)) stated.add(value);
  }
  for (const [, amount, unit] of text.matchAll(UNIT_VALUE)) {
    const { unit: target, scale } = unitScale(unit ?? '');
    const value = Number(amount) * scale;
    if (entries.some((entry) => entry.unit === target && entry.value === value)) stated.add(value);
  }
  return [...stated];
}

const specKey = (file: string, line: string): string => `${file}\n${line}`;

function sameValues(listed: readonly number[], stated: readonly number[]): boolean {
  const sorted = (values: readonly number[]) => [...values].sort((a, b) => a - b).join(',');
  return sorted(listed) === sorted(stated);
}

/**
 * A spec line stating a register value above the floor must be allowlisted by its trimmed text.
 * An allowlist entry is stale when no spec line with a stated value has that text.
 */
export function specProblems(
  register: ReadonlyMap<string, Limit>,
  floor: number,
  specs: readonly SourceFile[],
  allowlist: readonly AllowedSpecLine[],
): string[] {
  const values = [...register.values()].filter((entry) => entry.value > floor);
  const allowed = new Map(allowlist.map((entry) => [specKey(entry.file, entry.line), entry]));
  const stating = new Set<string>();
  const problems: string[] = [];
  for (const { file, text } of specs) {
    text.split('\n').forEach((raw, index) => {
      const line = raw.trim();
      const stated = statedValues(line, values);
      if (stated.length === 0) return;
      stating.add(specKey(file, line));
      const entry = allowed.get(specKey(file, line));
      if (entry === undefined) {
        problems.push(
          `${file}:${index + 1}: states register value ${stated.join(', ')} and is not allowlisted`,
        );
      } else if (!sameValues(entry.values, stated)) {
        // The reason covers the values it lists; a value the line gains needs its own review.
        problems.push(
          `${file}:${index + 1}: allowlist lists ${entry.values.join(', ')} but the line states ${stated.join(', ')}`,
        );
      }
    });
  }
  for (const entry of allowlist) {
    if (!stating.has(specKey(entry.file, entry.line))) {
      problems.push(`${entry.file}: allowlist entry matches no spec line: "${entry.line}"`);
    }
  }
  return problems;
}

/**
 * Where a published JSON schema repeats a register value. Ajv's strict mode rejects unknown
 * keywords, so the schema cannot cite the register itself; this map ties each bound to its entry.
 */
export const SCHEMA_BOUNDS: Readonly<Record<string, string>> = Object.freeze({
  'schemas/review-config-v1.json#/properties/analysis/properties/model/maxLength':
    'config.maxModelCodeUnits',
  'schemas/review-config-v1.json#/properties/policy/properties/minimumReleaseAgeDays/maximum':
    'config.maxReleaseAgeDays',
});

const BOUND_KEYWORDS = new Set([
  'maximum',
  'exclusiveMaximum',
  'minimum',
  'exclusiveMinimum',
  'maxLength',
  'minLength',
  'maxItems',
  'minItems',
  'maxProperties',
  'minProperties',
]);

/** Every numeric bound keyword in a JSON document, keyed `file#/json/pointer`. */
function schemaBounds(file: string, node: unknown, path = ''): [string, number][] {
  if (typeof node !== 'object' || node === null) return [];
  return Object.entries(node).flatMap(([key, value]): [string, number][] => {
    const pointer = `${path}/${key}`;
    if (BOUND_KEYWORDS.has(key) && typeof value === 'number')
      return [[`${file}#${pointer}`, value]];
    return schemaBounds(file, value, pointer);
  });
}

/**
 * A schema bound above 1 must map to a register entry with the same value, and every mapping must
 * point at a bound that exists. Bounds of 0 and 1 are positivity checks, not limits.
 */
export function schemaProblems(
  register: ReadonlyMap<string, Limit>,
  schemas: readonly SourceFile[],
  bounds: Readonly<Record<string, string>> = SCHEMA_BOUNDS,
): string[] {
  const found = schemas.flatMap(({ file, text }) => schemaBounds(file, JSON.parse(text)));
  const problems = found.flatMap(([pointer, value]): string[] => {
    if (value <= 1) return [];
    const id = bounds[pointer];
    if (id === undefined)
      return [`${pointer}: schema bound ${value} has no register entry in SCHEMA_BOUNDS`];
    const entry = register.get(id);
    if (entry === undefined) return [`${pointer}: maps to ${id}, which is not in the register`];
    return entry.value === value
      ? []
      : [`${pointer}: schema bound ${value} differs from ${id} (${entry.value})`];
  });
  const present = new Set(found.map(([pointer]) => pointer));
  for (const pointer of Object.keys(bounds))
    if (!present.has(pointer))
      problems.push(`${pointer}: SCHEMA_BOUNDS names a bound the schema lacks`);
  return problems;
}

/**
 * Every `limit:<id>` citation in the docs must name an id in the register, unless the line is an
 * approved line listed as superseded for that id. A superseded entry is stale when its id is back
 * in the register or no doc line has its text and citation.
 */
export function citationProblems(
  register: ReadonlyMap<string, Limit>,
  docs: readonly SourceFile[],
  superseded: readonly SupersededCitation[] = [],
): string[] {
  const listed = new Set(
    superseded.map((entry) => specKey(entry.file, `${entry.id} ${entry.line}`)),
  );
  const seen = new Set<string>();
  const problems = docs.flatMap(({ file, text }) => {
    const lines = text.split('\n');
    return [...text.matchAll(CITATION)].flatMap((match) => {
      const id = match[1] ?? '';
      if (register.has(id)) return [];
      const at = lineOf(text, match.index ?? 0);
      const key = specKey(file, `${id} ${(lines[at - 1] ?? '').trim()}`);
      if (listed.has(key)) {
        seen.add(key);
        return [];
      }
      return [`${file}:${at}: limit:${id} is not in the register`];
    });
  });
  for (const entry of superseded) {
    if (register.has(entry.id))
      problems.push(`${entry.file}: superseded citation limit:${entry.id} is in the register`);
    else if (!seen.has(specKey(entry.file, `${entry.id} ${entry.line}`)))
      problems.push(`${entry.file}: superseded citation matches no doc line: "${entry.line}"`);
  }
  return problems;
}

/**
 * An adopter setting: a register entry whose `setting` an adopter can set, a `limits.*` config
 * field or an `inputs.*` reusable-workflow input. The check selects them itself, not through the
 * generator's `settingsOf` (SPEC-limit-register Budget Guide Amendment G4, L14, #386).
 */
export function adopterSettings(register: ReadonlyMap<string, Limit>): Limit[] {
  return [...register.values()].filter((entry) => {
    const setting = entry.configurable?.setting ?? '';
    return setting.startsWith('limits.') || setting.startsWith(WORKFLOW_INPUT_SETTING_PREFIX);
  });
}

/**
 * A source path under `src/`, `scripts/` or `tests/`, with or without a leading `./` or `../`, but
 * not part of a longer path such as a URL.
 */
const SOURCE_PATH = /(?<![\w./-])(?:\.{1,2}\/)?(?:src|scripts|tests)\//;

/**
 * An adopter setting's register text must not state a value or source path by hand: a digit or a
 * path outside a `limit:<id>` citation is a problem. The citation names the value instead
 * (SPEC-limit-register Budget Guide Amendment G4, L14, #386). The `tradeoff` is checked the same way.
 */
export function valueProblems(register: ReadonlyMap<string, Limit>): string[] {
  return adopterSettings(register).flatMap((entry) => {
    const pairs: [string, string | undefined][] = [
      ['effect', entry.effect],
      ['tradeoff', entry.configurable?.tradeoff],
    ];
    return pairs.flatMap(([label, text]) => {
      if (text === undefined) return [];
      const bare = text.replace(CITATION, '');
      return /\d/.test(bare) || SOURCE_PATH.test(bare)
        ? [`limit:${entry.id}: ${label} states a value or source path by hand: "${text}"`]
        : [];
    });
  });
}

/**
 * Snake-case words adopter text may use that are not settings, each with its reason. Any other
 * snake-case word must be a workflow input an adopter can set.
 */
export const NOT_SETTING_NAMES: Readonly<Record<string, string>> = Object.freeze({
  call_budget: 'the category a review records for units left unattempted at the call cap',
  finish_reason: 'the field of a model reply that reports why it stopped',
});

/**
 * Setting names in an adopter setting's `effect` or `tradeoff` must exist, so advice never points at
 * a renamed or removed field: each `limits.<group>.<name>` is an adopter setting, each
 * `limits.<group>` a group that has one, and each snake-case word a workflow input or a listed
 * non-setting term (code review of #506).
 */
export function settingNameProblems(register: ReadonlyMap<string, Limit>): string[] {
  const settings = adopterSettings(register).map((entry) => entry.configurable!.setting);
  const fields = new Set(settings.filter((setting) => setting.startsWith('limits.')));
  const groups = new Set([...fields].map((field) => field.split('.').slice(0, 2).join('.')));
  const inputs = new Set(
    settings
      .filter((setting) => setting.startsWith(WORKFLOW_INPUT_SETTING_PREFIX))
      .map((setting) => setting.slice(WORKFLOW_INPUT_SETTING_PREFIX.length)),
  );
  return adopterSettings(register).flatMap((entry) =>
    (
      [
        ['effect', entry.effect],
        ['tradeoff', entry.configurable?.tradeoff ?? ''],
      ] as const
    ).flatMap(([label, text]) => {
      const bare = text.replace(CITATION, '');
      const unknown = [
        ...[...bare.matchAll(/(?<![\w.])limits\.\w+(?:\.\w+)*/g)]
          .map((match) => match[0])
          .filter((name) => !fields.has(name) && !groups.has(name)),
        ...[...bare.matchAll(/(?<![\w.-])[a-z]+(?:_[a-z]+)+(?![\w-])/g)]
          .map((match) => match[0])
          .filter((name) => !inputs.has(name) && !Object.hasOwn(NOT_SETTING_NAMES, name)),
      ];
      return unknown.map(
        (name) => `limit:${entry.id}: ${label} names ${name}, which is not an adopter setting`,
      );
    }),
  );
}

/**
 * An adopter setting needs a `tradeoff` saying why to lower or raise it; any other setting must
 * not carry one, since nothing prints it (SPEC-limit-register Budget Guide Amendment G1, L14, #386).
 * This rule sits beside `settingProblems`, not in `checkRegister`: a missing tradeoff never fails
 * the shipped action, and test fixtures that build settings need none.
 */
export function tradeoffProblems(register: ReadonlyMap<string, Limit>): string[] {
  const adopter = new Set(adopterSettings(register).map((entry) => entry.id));
  return [...register.values()].flatMap((entry) => {
    if (entry.configurable === undefined) return [];
    const { tradeoff } = entry.configurable;
    if (adopter.has(entry.id)) {
      return tradeoff === undefined || tradeoff.trim() === ''
        ? [`limit:${entry.id}: an adopter setting needs a tradeoff saying why to lower or raise it`]
        : [];
    }
    return tradeoff === undefined
      ? []
      : [`limit:${entry.id}: only an adopter setting may carry a tradeoff; nothing prints it`];
  });
}

function testReferences(entry: Limit): string[] {
  const structural = entry.basis.kind === 'derived' ? entry.basis.structuralTest : undefined;
  return [entry.test, structural].filter(
    (reference): reference is string =>
      reference !== undefined && reference !== PENDING_AUDIT && !reference.startsWith(NONE),
  );
}

/** A `none:` reference must say why there is no test. */
function noneProblems(entry: Limit): string[] {
  return entry.test.startsWith(NONE) && entry.test.slice(NONE.length).trim() === ''
    ? [`${entry.id}: test "none:" gives no reason`]
    : [];
}

const QUOTES = ["'", '"', '`'];

/**
 * Whether a source line opens the named test. A live call at the start of a line counts; a title
 * that only appears in a comment does not. A `test.each` title is named by its template (it holds a
 * `%` or `$` placeholder), which sits as the first argument of the returned function, often on its own
 * line.
 */
function namesTest(line: string, title: string): boolean {
  return QUOTES.some(
    (quote) =>
      line.startsWith(`test(${quote}${title}${quote}`) ||
      (/[%$]/.test(title) &&
        (line.startsWith(`${quote}${title}${quote}`) ||
          line.includes(`)(${quote}${title}${quote}`))),
  );
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Whether the source opens the named test with its title on a later line than the call: a formatter
 * wraps `test(` and the quoted title apart when the call takes options, as does `test.each(...)(`.
 */
function namesWrappedTest(source: string, title: string): boolean {
  return QUOTES.some((quote) => {
    const quoted = `${quote}${escapeRegExp(title)}${quote}`;
    return (
      new RegExp(`(?:^|\\n)[ \\t]*test\\(\\s*${quoted}`).test(source) ||
      (/[%$]/.test(title) && new RegExp(`\\)\\(\\s*${quoted}`).test(source))
    );
  });
}

function referenceProblems(
  id: string,
  reference: string,
  readFile: (path: string) => string | null,
): string[] {
  const at = reference.indexOf(TEST_SEPARATOR);
  if (at < 0) return [`${id}: test reference "${reference}" is not "<file> > <title>"`];
  const file = reference.slice(0, at);
  const title = reference.slice(at + TEST_SEPARATOR.length);
  const source = readFile(file);
  if (source === null) return [`${id}: test file ${file} does not exist`];
  if (SKIPPING.test(source))
    return [`${id}: ${file} skips or narrows tests, so the named test might not run`];
  const live =
    source.split('\n').some((line) => namesTest(line.trimStart(), title)) ||
    namesWrappedTest(source, title);
  return live ? [] : [`${id}: no test('${title}' in ${file}`];
}

/** Each test reference must name an existing file and a test title in it. */
export function testProblems(
  register: ReadonlyMap<string, Limit>,
  readFile: (path: string) => string | null,
): string[] {
  return [...register.values()].flatMap((entry) => [
    ...noneProblems(entry),
    ...testReferences(entry).flatMap((reference) =>
      referenceProblems(entry.id, reference, readFile),
    ),
  ]);
}

function pendingFields(entry: Limit): string[] {
  const structural = entry.basis.kind === 'derived' ? entry.basis.structuralTest : undefined;
  const fields: [string, string | undefined][] = [
    ['protects', entry.protects],
    ['effect', entry.effect],
    ['test', entry.test],
    ['structuralTest', structural],
  ];
  return fields.filter(([, value]) => value === PENDING_AUDIT).map(([name]) => name);
}

/**
 * Once migration closes, nothing may still wait on it: no unjustified entry, no field left at
 * PENDING_AUDIT, and no allowlisted spec line kept only as a pending amendment.
 */
export function migrationProblems(
  register: ReadonlyMap<string, Limit>,
  migrationOpen: boolean,
  allowlist: readonly AllowedSpecLine[] = [],
): string[] {
  if (migrationOpen) return [];
  const entries = [...register.values()].flatMap((entry) => [
    ...(entry.basis.kind === 'unjustified'
      ? [`${entry.id}: unjustified entry while migration is closed`]
      : []),
    ...pendingFields(entry).map(
      (field) => `${entry.id}: ${field} is still ${PENDING_AUDIT} while migration is closed`,
    ),
  ]);
  const lines = allowlist
    .filter((entry) => entry.reason.startsWith(PENDING_AMENDMENT))
    .map((entry) => `${entry.file}: pending amendment still allowlisted: "${entry.line}"`);
  return [...entries, ...lines];
}

function repoFile(path: string): SourceFile {
  return { file: path, text: readFileSync(join(ROOT, path), 'utf8') };
}

function readRepoFile(path: string): string | null {
  try {
    return readFileSync(join(ROOT, path), 'utf8');
  } catch {
    return null;
  }
}

/** The prefix of a guide section heading, which the generator writes for every setting. */
const GUIDE_HEADING = '### ';

/**
 * Every adopter setting has a section in the budget guide, and the guide has no other section
 * (SPEC-limit-register Budget Guide Amendment G4, L14, #386). The drift check only compares the
 * guide with the generator's own output, so a generator that drops a setting writes a matching
 * guide without it. This reads the guide text, not the generator, and compares its `###` headings
 * with the register. A heading must be one code span naming the setting as the adopter writes it.
 */
export function coverageProblems(
  register: ReadonlyMap<string, Limit>,
  guide: string | null,
): string[] {
  if (guide === null) return [];
  const expected = new Set(adopterSettings(register).map((entry) => entry.configurable!.setting));
  const problems: string[] = [];
  const found = new Set<string>();
  for (const line of guide.split('\n')) {
    if (!line.startsWith(GUIDE_HEADING)) continue;
    const span = /^### `([^`]+)`$/.exec(line);
    if (span === null) {
      const text = line.slice(GUIDE_HEADING.length);
      problems.push(`docs/budget-guide.md: heading "${text}" is not one code span`);
      continue;
    }
    const name = span[1]!;
    const setting = name.startsWith('limits.') ? name : `inputs.${name}`;
    if (found.has(setting))
      problems.push(`docs/budget-guide.md: section ${name} appears more than once`);
    found.add(setting);
    if (!expected.has(setting))
      problems.push(`docs/budget-guide.md: section ${name} is not an adopter setting`);
  }
  for (const setting of expected)
    if (!found.has(setting)) problems.push(`docs/budget-guide.md: no section for ${setting}`);
  return problems;
}

/**
 * The budget guide's rules as check:limits runs them: no hand-written value in an adopter setting's
 * text, a tradeoff on exactly the adopter settings, setting names that exist, the guide on disk as
 * generated, and a section
 * for every adopter setting. One function, so a test can see that each rule is wired in
 * (SPEC-limit-register Budget Guide Amendment G1 and G4, L14, #386). A register the generator
 * cannot render, such as one missing a tradeoff, is a problem beside the others, not a crash that
 * hides them (code review of #506).
 */
export function budgetGuideProblems(
  register: ReadonlyMap<string, Limit>,
  generate: () => string,
  guide: string | null,
): string[] {
  let generated: string;
  try {
    generated = generate();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return [
      ...valueProblems(register),
      ...tradeoffProblems(register),
      ...settingNameProblems(register),
      `docs/budget-guide.md: the register cannot be generated into a guide: ${reason}`,
      ...coverageProblems(register, guide),
    ];
  }
  return [
    ...valueProblems(register),
    ...tradeoffProblems(register),
    ...settingNameProblems(register),
    ...guideProblems(generated, guide),
    ...coverageProblems(register, guide),
  ];
}

async function main(): Promise<void> {
  const floor = SPEC_VALUE_FLOOR;
  const specs = readdirSync(join(ROOT, 'docs/specs'))
    .filter((name) => name.endsWith('.md'))
    .map((name) => repoFile(`docs/specs/${name}`));
  const docs = readdirSync(join(ROOT, 'docs'), { encoding: 'utf8', recursive: true })
    .filter((name) => name.endsWith('.md'))
    .map((name) => repoFile(`docs/${name}`));
  const workflows = readdirSync(join(ROOT, '.github/workflows'))
    .filter((name) => /\.ya?ml$/.test(name))
    .map((name) => repoFile(`.github/workflows/${name}`));
  const schemas = readdirSync(join(ROOT, 'schemas'))
    .filter((name) => name.endsWith('.json'))
    .map((name) => repoFile(`schemas/${name}`));
  const allowlist = JSON.parse(
    readFileSync(join(ROOT, 'scripts/limits/spec-allowlist.json'), 'utf8'),
  ) as AllowedSpecLine[];
  const superseded = JSON.parse(
    readFileSync(join(ROOT, 'scripts/limits/superseded-citations.json'), 'utf8'),
  ) as SupersededCitation[];
  const problems = [
    ...workflowProblems(REGISTER, workflows),
    ...workflowLiteralProblems(REGISTER, workflows),
    ...specProblems(REGISTER, floor, specs, allowlist),
    ...citationProblems(REGISTER, docs, superseded),
    ...schemaProblems(REGISTER, schemas),
    ...testProblems(REGISTER, readRepoFile),
    ...migrationProblems(REGISTER, MIGRATION_OPEN, allowlist),
    ...settingProblems(REGISTER),
    ...budgetGuideProblems(
      REGISTER,
      () => budgetGuide(REGISTER, (id) => hardMaximum(REGISTER, id)),
      readGuide(),
    ),
  ];
  if (problems.length > 0) {
    for (const problem of problems) console.error(problem);
    console.error(`check:limits failed: ${problems.length} problem(s)`);
    process.exitCode = 1;
    return;
  }
  console.log(
    `check:limits passed: ${REGISTER.size} limits, ${specs.length} spec files, ${docs.length} docs, ${workflows.length} workflows, ${schemas.length} schemas, ${allowlist.length} allowlisted spec lines, ${superseded.length} superseded citations`,
  );
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  await main();
}
