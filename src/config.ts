import { CHAR_CODE } from './format.js';
import fs from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import {
  WORKFLOW_INPUT_SETTING_PREFIX,
  buildRegister,
  checkSettings,
  limit,
  runLimits,
  sharedSettings,
  type BoundProblem,
  type Limit,
  type LimitDefinition,
} from './limits.js';

const CONFIG_FILE = '.github/dependabot-review.json';
/**
 * Read once at import, at the default register: a file cannot set its own read cap, so the read and
 * size check never follow its settings (SPEC-config-parser, Amended L12, #384).
 */
export const MAX_CONFIG_BYTES = limit('config.maxBytes');
/** Settings are fields of this object: `limits.<group>.<name>` (SPEC-review-config, Amended L12). */
const LIMITS_FIELD = 'limits';
export const VERDICTS = ['merge', 'merge_with_followups', 'do_not_merge'] as const;

export type Verdict = (typeof VERDICTS)[number];

export const DEFAULT_VERDICTS = Object.freeze({
  incompleteEvidence: 'merge_with_followups',
  highOrCriticalVulnerability: 'do_not_merge',
  moderateOrLowVulnerability: 'merge_with_followups',
  incompatibleMigration: 'do_not_merge',
  applicableCodemod: 'merge_with_followups',
  compatibilityUncertainty: 'merge_with_followups',
  supplyChainChange: 'merge_with_followups',
  licenseChange: 'merge_with_followups',
  recentRelease: 'merge_with_followups',
  deprecatedRelease: 'merge_with_followups',
} as const satisfies Record<string, Verdict>);

export type PolicyRule = keyof typeof DEFAULT_VERDICTS;
export type PolicyOverrides = Partial<Record<PolicyRule, Verdict>>;

/** The adopter settings a file sets explicitly, by group and name; never a default. */
export type LimitSettings = Readonly<Record<string, Readonly<Record<string, number>>>>;

export type ReviewConfig = {
  version: 1;
  limits?: LimitSettings;
  analysis?: { provider: 'mistral'; model: string };
  context: {
    sourceRoots: string[];
    sendSourceExcerptsToModel: boolean;
    excerptFiles: string[];
  };
  policy: { verdicts: Record<PolicyRule, Verdict>; minimumReleaseAgeDays: number };
};

type ErrorCategory =
  | 'read'
  | 'path'
  | 'size'
  | 'encoding'
  | 'json'
  | 'version'
  | 'validation'
  | 'limits';
/**
 * A config error. A `limits` error also names the broken register id and the other settings that
 * share it, a setting left unset marked `(default)`; no error carries a value.
 */
export type ConfigError = {
  file: string;
  category: ErrorCategory;
  field: string;
  bound?: string;
  with?: string[];
};
export type ConfigResult =
  | {
      ok: true;
      config: ReviewConfig;
      origin: 'file' | 'missing';
      overrides: PolicyOverrides;
      minimumReleaseAgeDaysExplicit: boolean;
    }
  | { ok: false; error: ConfigError };

function failure(category: ErrorCategory, field = '$'): Extract<ConfigResult, { ok: false }> {
  return { ok: false, error: { file: CONFIG_FILE, category, field } };
}

function objectWithKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value).every((key) => keys.includes(key))
  );
}

function validPath(value: unknown, exactFile: boolean): value is string {
  if (
    typeof value !== 'string' ||
    /^[A-Za-z]:/.test(value) ||
    value.includes('\\') ||
    Array.from(value).some((character) => {
      const code = character.charCodeAt(0);
      return (
        code < CHAR_CODE.firstPrintable ||
        (code >= CHAR_CODE.delete && code <= CHAR_CODE.lastC1Control)
      );
    }) ||
    (exactFile && /[*?[\]{}]/u.test(value))
  )
    return false;
  return value.split('/').every((segment) => segment.length > 0 && !segment.startsWith('.'));
}

/**
 * Paths valid for their field; a list longer than `limit` is invalid. Neither list has a count in
 * the document contract: roots have none (L11), and the excerpt count is checked against the
 * register at the file's settings (L12).
 */
function validPaths(value: unknown, limit: number, exactFile: boolean): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= limit &&
    value.every((path) => validPath(path, exactFile)) &&
    (!exactFile || new Set(value).size === value.length)
  );
}

function invalidAnalysis(analysis: unknown): string | undefined {
  if (!objectWithKeys(analysis, ['provider', 'model'])) return 'analysis';
  if (analysis.provider !== 'mistral') return 'analysis.provider';
  if (
    typeof analysis.model !== 'string' ||
    analysis.model.length < 1 ||
    analysis.model.length > limit('config.maxModelCodeUnits') ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]*(?![\s\S])/u.test(analysis.model)
  )
    return 'analysis.model';
  return undefined;
}

function invalidContext(context: unknown): string | undefined {
  if (!objectWithKeys(context, ['sourceRoots', 'sendSourceExcerptsToModel', 'excerptFiles']))
    return 'context';
  if (
    Object.hasOwn(context, 'sourceRoots') &&
    !validPaths(context.sourceRoots, Number.POSITIVE_INFINITY, false)
  )
    return 'context.sourceRoots';
  if (
    Object.hasOwn(context, 'sendSourceExcerptsToModel') &&
    typeof context.sendSourceExcerptsToModel !== 'boolean'
  )
    return 'context.sendSourceExcerptsToModel';
  if (
    Object.hasOwn(context, 'excerptFiles') &&
    !validPaths(context.excerptFiles, Number.POSITIVE_INFINITY, true)
  )
    return 'context.excerptFiles';
  return undefined;
}

function invalidPolicy(policy: unknown): string | undefined {
  if (!objectWithKeys(policy, ['verdicts', 'minimumReleaseAgeDays'])) return 'policy';
  if (
    Object.hasOwn(policy, 'minimumReleaseAgeDays') &&
    (typeof policy.minimumReleaseAgeDays !== 'number' ||
      // No policy maximum (SPEC-limit-register section 5, L11 Q24(b)); the window must still end
      // at a time a Date can represent, which also keeps its milliseconds a safe integer.
      !Number.isSafeInteger(policy.minimumReleaseAgeDays) ||
      policy.minimumReleaseAgeDays < 1 ||
      policy.minimumReleaseAgeDays > limit('config.maxReleaseAgeDays'))
  )
    return 'policy.minimumReleaseAgeDays';
  if (Object.hasOwn(policy, 'verdicts')) {
    if (!objectWithKeys(policy.verdicts, Object.keys(DEFAULT_VERDICTS))) return 'policy.verdicts';
    for (const [rule, value] of Object.entries(policy.verdicts)) {
      if (!VERDICTS.some((verdict) => verdict === value)) return `policy.verdicts.${rule}`;
    }
  }
  return undefined;
}

/** The config field of each adopter setting the file may set, keyed by register id. */
function settingFields(definitions: readonly LimitDefinition[]): Map<string, string> {
  return new Map(
    definitions.flatMap((entry): [string, string][] =>
      entry.configurable?.setting.startsWith(`${LIMITS_FIELD}.`) === true
        ? [[entry.id, entry.configurable.setting]]
        : [],
    ),
  );
}

/** The groups and names under `limits`, from the register's setting fields. */
function settingGroups(fields: ReadonlyMap<string, string>): Map<string, string[]> {
  const groups = new Map<string, string[]>();
  for (const field of fields.values()) {
    const [, group, name] = field.split('.');
    groups.set(group, [...(groups.get(group) ?? []), name]);
  }
  return groups;
}

/** The document contract for `limits`: known groups and names, each a safe integer of at least 1. */
function invalidLimits(limits: unknown, fields: ReadonlyMap<string, string>): string | undefined {
  const groups = settingGroups(fields);
  if (!objectWithKeys(limits, [...groups.keys()])) return LIMITS_FIELD;
  for (const [group, values] of Object.entries(limits)) {
    const where = `${LIMITS_FIELD}.${group}`;
    if (!objectWithKeys(values, groups.get(group) ?? [])) return where;
    for (const [name, value] of Object.entries(values))
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1)
        return `${where}.${name}`;
  }
  return undefined;
}

function invalidField(
  document: Record<string, unknown>,
  fields: ReadonlyMap<string, string>,
): string | undefined {
  for (const [section, validate] of [
    ['analysis', invalidAnalysis],
    ['context', invalidContext],
    ['policy', invalidPolicy],
    [LIMITS_FIELD, (limits: unknown) => invalidLimits(limits, fields)],
  ] as const) {
    if (!Object.hasOwn(document, section)) continue;
    const field = validate(document[section]);
    if (field) return field;
  }
  return undefined;
}

function defaultConfig(): ReviewConfig {
  return {
    version: 1,
    context: { sourceRoots: ['src'], sendSourceExcerptsToModel: false, excerptFiles: [] },
    policy: { verdicts: { ...DEFAULT_VERDICTS }, minimumReleaseAgeDays: 1 },
  };
}

/** The explicit settings, as register ids to values. */
function explicitSettings(
  limits: LimitSettings | undefined,
  fields: ReadonlyMap<string, string>,
): Map<string, number> {
  const settings = new Map<string, number>();
  for (const [id, field] of fields) {
    const [, group, name] = field.split('.');
    const value = limits?.[group]?.[name];
    if (value !== undefined) settings.set(id, value);
  }
  return settings;
}

/**
 * The settings a reusable-workflow input sets, at the current run's values: startup builds the
 * run register at the job timeout input, and the config joins it there (SPEC-limit-register, Job
 * Timeout Input Amendment J3, #385). GitHub fills in an input's default, so the action always
 * receives an explicit value and an input at its default is set like any other.
 */
function inputSettings(definitions: readonly LimitDefinition[]): Map<string, number> {
  const { register } = runLimits();
  const settings = new Map<string, number>();
  for (const entry of definitions) {
    const setting = entry.configurable;
    if (setting?.setting.startsWith(WORKFLOW_INPUT_SETTING_PREFIX) !== true) continue;
    const value = register.get(entry.id)?.value;
    if (value !== undefined) settings.set(entry.id, value);
  }
  return settings;
}

/** Where a workflow input is set, which a `limits` error naming one reports as its file. */
const INPUT_SOURCE = 'the calling workflow';

/** One settings map: the run's workflow inputs and the file's explicit settings. */
function runSettings(
  explicit: ReadonlyMap<string, number>,
  definitions: readonly LimitDefinition[],
): Map<string, number> {
  return new Map([...inputSettings(definitions), ...explicit]);
}

/** The name an error gives each setting: its config field, or the workflow input that sets it. */
function settingNames(
  definitions: readonly LimitDefinition[],
  settings: ReadonlyMap<string, number>,
): Map<string, string> {
  const names = settingFields(definitions);
  for (const entry of definitions)
    if (settings.has(entry.id) && entry.configurable && !names.has(entry.id))
      names.set(entry.id, entry.configurable.setting);
  return names;
}

/**
 * The `limits` error for a broken bound. The field is the setting whose own bound broke when the
 * file sets it, otherwise the first explicit setting that shares the bound; `with` names the other
 * explicit settings that share it, an unset default the explicit ones pushed out of bounds, and
 * for a joint maximum each unset member, marked `(default)`.
 */
function limitsFailure(
  problem: BoundProblem,
  register: ReadonlyMap<string, Limit>,
  explicit: ReadonlyMap<string, number>,
  fields: ReadonlyMap<string, string>,
  inputs: ReadonlyMap<string, number> = new Map(),
): Extract<ConfigResult, { ok: false }> {
  const named = (ids: readonly string[]) => ids.filter((id) => fields.has(id));
  const set = named(problem.shares).filter((id) => explicit.has(id));
  const own = problem.setting !== undefined && explicit.has(problem.setting);
  const first = own ? problem.setting! : set[0];
  // A joint maximum is shared by every member, so the unset members are named as defaults too
  // (proposal section 2, L12 review, #384).
  const members =
    problem.kind === 'joint-maximum'
      ? named(problem.shares).filter(
          (id) => !explicit.has(id) && register.get(id)?.configurable?.maximum === problem.bound,
        )
      : [];
  const defaults = named([
    ...(problem.setting !== undefined && !own ? [problem.setting] : []),
    ...members,
  ]);
  return {
    ok: false,
    error: {
      // A workflow input is set in the caller's workflow, not the config file, which may not
      // exist (code review of #494).
      file: first !== undefined && inputs.has(first) ? INPUT_SOURCE : CONFIG_FILE,
      category: 'limits',
      field: first === undefined ? LIMITS_FIELD : fields.get(first)!,
      bound: problem.bound,
      with: [
        ...set.filter((id) => id !== first).map((id) => fields.get(id)!),
        ...defaults.map((id) => `${fields.get(id)!} (default)`),
      ],
    },
  };
}

/**
 * Which broken bound the error names first: a setting's own bound, then a joint maximum or the
 * packet floor, then an unset default an explicit setting moved, then a derived value that follows
 * from those.
 */
const PROBLEM_ORDER = ['input', 'own', 'shared', 'moved default', 'derived'] as const;

function problemRank(
  problem: BoundProblem,
  explicit: ReadonlyMap<string, number>,
  inputs: ReadonlyMap<string, number>,
): number {
  const rank =
    problem.setting !== undefined
      ? inputs.has(problem.setting)
        ? 'input'
        : explicit.has(problem.setting)
          ? 'own'
          : 'moved default'
      : problem.kind === 'joint-maximum' || problem.kind === 'packet-floor'
        ? 'shared'
        : 'derived';
  return PROBLEM_ORDER.indexOf(rank);
}

/**
 * The second pass (SPEC-config-parser, Amended L12): the register built at the explicit settings
 * must hold every bound, and the excerpt files must fit the snapshot request share there.
 */
function invalidSettings(
  fileSettings: ReadonlyMap<string, number>,
  excerptFiles: number,
  definitions: readonly LimitDefinition[],
): Extract<ConfigResult, { ok: false }> | undefined {
  // The job timeout input joins the file's settings, and its own bounds rank first (J3).
  const inputs = inputSettings(definitions);
  const explicit = runSettings(fileSettings, definitions);
  const fields = settingNames(definitions, explicit);
  const { register, problems } = checkSettings(definitions, explicit);
  const rank = (problem: BoundProblem) => problemRank(problem, explicit, inputs);
  const [first] = [...problems].sort((a, b) => rank(a) - rank(b));
  if (first) return limitsFailure(first, register, explicit, fields, inputs);
  const bound = 'context.maxSourceCandidates';
  if (excerptFiles <= (register.get(bound)?.value ?? 0)) return undefined;
  const shares = sharedSettings(register, bound).filter((id) => fields.has(id));
  return {
    ok: false,
    error: {
      file: CONFIG_FILE,
      category: 'limits',
      field: 'context.excerptFiles',
      bound,
      with: shares.map((id) => fields.get(id)! + (explicit.has(id) ? '' : ' (default)')),
    },
  };
}

function copyLimits(limits: LimitSettings): LimitSettings {
  return Object.fromEntries(
    Object.entries(limits).map(([group, values]) => [group, { ...values }]),
  );
}

/**
 * The register a run with this config uses: the register definitions at the file's explicit
 * settings and the run's workflow inputs, every other setting at its default (SPEC-limit-register
 * section 5; Job Timeout Input Amendment J3, #385).
 */
export function configRegister(
  config: ReviewConfig,
  definitions: readonly LimitDefinition[] = runLimits().definitions,
): ReadonlyMap<string, Limit> {
  return buildRegister(
    definitions,
    runSettings(explicitSettings(config.limits, settingFields(definitions)), definitions),
  );
}

/**
 * Whether the current run evaluates the register built from this config. A reparse in analysis
 * must reach the run's register, so a config whose settings the run does not use is refused.
 */
export function runsWith(config: ReviewConfig): boolean {
  const { definitions, register } = runLimits();
  const built = configRegister(config, definitions);
  return [...register.values()].every((entry) =>
    Object.is(built.get(entry.id)?.value, entry.value),
  );
}

/**
 * Validates present JSON; failure never substitutes missing-file defaults. Settings are checked
 * against the given register definitions, the current run's by default.
 */
export function parseReviewConfig(
  text: string,
  definitions: readonly LimitDefinition[] = runLimits().definitions,
): ConfigResult {
  if (Buffer.byteLength(text, 'utf8') > MAX_CONFIG_BYTES) return failure('size');
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch {
    return failure('json');
  }
  if (!objectWithKeys(document, ['version', 'analysis', 'context', 'policy', LIMITS_FIELD]))
    return failure('validation');
  if (document.version !== 1) return failure('version', 'version');
  const fields = settingFields(definitions);
  const field = invalidField(document, fields);
  if (field) return failure('validation', field);

  // These sections have all passed the runtime boundary above.
  const analysis = document.analysis as ReviewConfig['analysis'];
  const context = document.context as Partial<ReviewConfig['context']> | undefined;
  const policy = document.policy as
    | { verdicts?: PolicyOverrides; minimumReleaseAgeDays?: number }
    | undefined;
  const limits = document[LIMITS_FIELD] as LimitSettings | undefined;
  const invalid = invalidSettings(
    explicitSettings(limits, fields),
    context?.excerptFiles?.length ?? 0,
    definitions,
  );
  if (invalid) return invalid;
  const overrides = { ...policy?.verdicts };
  const config = defaultConfig();
  if (limits) config.limits = copyLimits(limits);
  if (analysis) config.analysis = { ...analysis };
  if (context?.sourceRoots) config.context.sourceRoots = [...context.sourceRoots];
  if (context?.sendSourceExcerptsToModel !== undefined)
    config.context.sendSourceExcerptsToModel = context.sendSourceExcerptsToModel;
  if (context?.excerptFiles) config.context.excerptFiles = [...context.excerptFiles];
  config.policy.verdicts = { ...config.policy.verdicts, ...overrides };
  const minimumReleaseAgeDaysExplicit = policy?.minimumReleaseAgeDays !== undefined;
  if (policy?.minimumReleaseAgeDays !== undefined)
    config.policy.minimumReleaseAgeDays = policy.minimumReleaseAgeDays;
  return { ok: true, config, origin: 'file', overrides, minimumReleaseAgeDaysExplicit };
}
function contained(root: string, path: string): boolean {
  const difference = relative(root, path);
  return difference !== '..' && !difference.startsWith(`..${sep}`) && !isAbsolute(difference);
}

async function resolveConfigEntry(
  root: string,
  path: string,
  directory: boolean,
): Promise<Extract<ConfigResult, { ok: false }> | { ok: true; path: string | null }> {
  let entry;
  try {
    entry = await fs.lstat(path);
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') {
      return { ok: true, path: null };
    }
    throw error;
  }
  try {
    path = await fs.realpath(path);
  } catch (error) {
    if (entry.isSymbolicLink()) return failure('path');
    throw error;
  }
  if (!contained(root, path)) return failure('path');
  const stat = await fs.stat(path);
  if (directory ? !stat.isDirectory() : !stat.isFile()) return failure('path');
  return { ok: true, path };
}

/** The caller owns checkout trust and must keep it unchanged throughout loading. */
export async function loadTrustedReviewConfig(checkoutRoot: string): Promise<ConfigResult> {
  try {
    const root = await fs.realpath(checkoutRoot);
    if (!(await fs.stat(root)).isDirectory()) return failure('path');
    let path = root;
    for (const [index, component] of ['.github', 'dependabot-review.json'].entries()) {
      path = join(path, component);
      const resolved = await resolveConfigEntry(root, path, index === 0);
      if (!resolved.ok) return resolved;
      if (resolved.path === null) {
        // A run with no config file still checks the job timeout input's bounds (J3).
        const invalid = invalidSettings(new Map(), 0, runLimits().definitions);
        if (invalid) return invalid;
        return {
          ok: true,
          config: defaultConfig(),
          origin: 'missing',
          overrides: {},
          minimumReleaseAgeDaysExplicit: false,
        };
      }
      path = resolved.path;
    }

    return await readConfigFile(path);
  } catch {
    return failure('read');
  }
}

async function readConfigFile(path: string): Promise<ConfigResult> {
  const handle = await fs.open(path, 'r');
  try {
    if (!(await handle.stat()).isFile()) return failure('path');
    const bytes = Buffer.alloc(MAX_CONFIG_BYTES + 1);
    let count = 0;
    while (count < bytes.length) {
      const { bytesRead } = await handle.read({
        buffer: bytes,
        offset: count,
        length: bytes.length - count,
        position: null,
      });
      if (bytesRead === 0) break;
      count += bytesRead;
    }
    if (count > MAX_CONFIG_BYTES) return failure('size');
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
        bytes.subarray(0, count),
      );
    } catch {
      return failure('encoding');
    }
    return parseReviewConfig(text);
  } finally {
    await handle.close();
  }
}
