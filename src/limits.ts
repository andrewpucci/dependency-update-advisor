import { AsyncLocalStorage } from 'node:async_hooks';

export type LimitUnit = 'bytes' | 'code units' | 'milliseconds' | 'minutes' | 'count' | 'tokens';

/** Marks a field the migration has not filled yet; none may remain after phase 2. */
export const PENDING_AUDIT = 'pending: L7 audit';

/** How a probed platform figure is reproduced; it never names the probed repository. */
export type ExternalProbe = {
  /** `npm run <script>` alone: the arguments name the test repository. */
  command: string;
  /** Visibility and owner type, such as "private, user-owned, github.com". */
  repositoryType: string;
};

export type LimitBasis =
  | {
      kind: 'external';
      /** The page that states the figure, or the public probe record for a probed one. */
      url: string;
      /** `YYYY-MM-DD` (UTC) on which the page was read or the probe was run. */
      checked: string;
      platformValue: number;
      margin: string;
      probe?: ExternalProbe;
    }
  | {
      kind: 'derived';
      inputs: readonly string[];
      formula: (...values: number[]) => number;
      description: string;
      /** Set when the code's shape bounds the value; names the test that pins it. */
      structuralTest?: string;
    }
  | {
      kind: 'measured';
      command: string;
      corpus: string;
      statistic: string;
      headroom: string;
      measured: string;
    }
  | { kind: 'safety'; reason: string }
  | {
      /**
       * An adopter setting (SPEC-limit-register section 5): `value` is its default, today's value,
       * and `configurable` names the setting and the register entries that bound it.
       */
      kind: 'config';
      /** Who bears the trade-off, the first condition of section 5. */
      bears: string;
      /** The approval that admitted the setting, with its date and issue. */
      approved: string;
    }
  | { kind: 'unjustified'; note: string };

/**
 * The adopter setting a `config` entry stands for. The bounds are register ids, so a bound derived
 * from other entries moves with them; `limit()` gives the run's value: the adopter's setting when
 * the config file sets it, otherwise the default (L12, #384).
 */
export type LimitSetting = {
  /**
   * The config field, `limits.<group>.<name>` in `.github/dependabot-review.json` (L12, #384). A
   * setting that is not a field says where it is set instead, and the parser never reads it.
   */
  setting: string;
  default: number;
  /** The entry whose value is the hard maximum; the parser rejects a larger setting. */
  maximum: string;
  /** The entry whose value is the hard minimum, when one exists; otherwise the minimum is 1. */
  minimum?: string;
  /**
   * Set when the hard maximum bounds the sum of every setting that names it, as the GitHub request
   * cap bounds its shares together.
   */
  joint?: boolean;
  /**
   * Set when the setting, left unset, takes its hard maximum at the run's settings rather than a
   * fixed default: the default is a derived value, and `default` is that value at the defaults
   * (#480; approved by the maintainer on 2026-11-30 at 01:06Z, choosing "Follow the maximum when unset"). A setting that lowers the maximum then lowers the unset
   * value with it instead of leaving it above the bound. An explicit setting is kept, and one above
   * the maximum is refused with category limits.
   */
  followsMaximum?: true;
  /**
   * Why an adopter would lower or raise the setting, in terms of what they bear: cost, quota, run
   * time, coverage or disclosure. The budget guide prints it. It cites other entries as
   * `limit:<id>` and states no value by hand; check:limits requires it on every adopter setting and
   * refuses it on an internal one, and the register's load-time check does not read it
   * (SPEC-limit-register Budget Guide Amendment G1, L14, #386).
   */
  tradeoff?: string;
};

export type LimitDefinition = {
  id: string;
  /** Required unless the basis is derived; a derived value is computed, never written. */
  value?: number;
  unit: LimitUnit;
  protects: string;
  basis: LimitBasis;
  effect: string;
  /** `<test file> > <test title>`, or `none: <reason>`, or PENDING_AUDIT. */
  test: string;
  /** Set exactly when the basis is `config`. */
  configurable?: LimitSetting;
};

export type Limit = LimitDefinition & { value: number };

const BASIS_KINDS: readonly string[] = [
  'external',
  'derived',
  'measured',
  'safety',
  'config',
  'unjustified',
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function entryProblems(entry: unknown, index: number): string[] {
  if (!isRecord(entry) || typeof entry.id !== 'string') {
    return [`entry #${index}: id missing or not a string`];
  }
  return basisProblems(entry, entry.id);
}

function basisProblems(entry: Record<string, unknown>, id: string): string[] {
  const kind = isRecord(entry.basis) ? entry.basis.kind : undefined;
  if (typeof kind !== 'string' || !BASIS_KINDS.includes(kind)) {
    return [`${id}: unknown basis kind ${JSON.stringify(kind)}`];
  }
  if (kind === 'derived') {
    return entry.value === undefined ? [] : [`${id}: derived entries must not set value`];
  }
  const hasValue = typeof entry.value === 'number' && Number.isFinite(entry.value);
  return [
    ...(hasValue ? [] : [`${id}: value must be a finite number`]),
    ...settingShapeProblems(entry, id, kind),
  ];
}

/** A `config` entry carries its setting, its default is its value, and no other entry has one. */
function settingShapeProblems(entry: Record<string, unknown>, id: string, kind: string): string[] {
  const setting = entry.configurable;
  if (kind !== 'config') {
    return setting === undefined ? [] : [`${id}: only a config entry may set configurable`];
  }
  if (!isRecord(setting) || typeof setting.setting !== 'string') {
    return [`${id}: a config entry needs configurable with its setting`];
  }
  return [
    ...(setting.default === entry.value ? [] : [`${id}: the setting default must equal value`]),
    ...(typeof setting.maximum === 'string' ? [] : [`${id}: the setting needs a hard maximum`]),
    ...(setting.followsMaximum === undefined ||
    (setting.followsMaximum === true && setting.joint !== true)
      ? []
      : [`${id}: only a setting with its own maximum may follow it`]),
  ];
}

function settingBounds(entry: unknown): unknown[] {
  if (!isRecord(entry) || !isRecord(entry.configurable)) return [];
  const { maximum, minimum } = entry.configurable;
  return minimum === undefined ? [maximum] : [maximum, minimum];
}

function boundProblems(definitions: readonly unknown[], known: ReadonlySet<string>): string[] {
  return definitions.flatMap((entry) =>
    settingBounds(entry)
      .filter((bound) => typeof bound !== 'string' || !known.has(bound))
      .map(
        (bound) =>
          `${isRecord(entry) ? String(entry.id) : '?'}: setting bound ${JSON.stringify(bound)} is not defined`,
      ),
  );
}

function duplicateProblems(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const problems: string[] = [];
  for (const id of ids) {
    if (seen.has(id)) problems.push(`${id}: duplicate id`);
    seen.add(id);
  }
  return problems;
}

function derivedInputs(entry: Record<string, unknown>): unknown[] {
  const basis = isRecord(entry.basis) ? entry.basis : {};
  return Array.isArray(basis.inputs) ? basis.inputs : [];
}

function isDerived(entry: unknown): entry is Record<string, unknown> & { id: string } {
  return (
    isRecord(entry) &&
    typeof entry.id === 'string' &&
    isRecord(entry.basis) &&
    entry.basis.kind === 'derived'
  );
}

function inputProblems(definitions: readonly unknown[], known: ReadonlySet<string>): string[] {
  return definitions.filter(isDerived).flatMap((entry) =>
    derivedInputs(entry)
      .filter((input) => typeof input !== 'string' || !known.has(input))
      .map((input) => `${entry.id}: derived input ${JSON.stringify(input)} is not defined`),
  );
}

function derivedGraph(definitions: readonly unknown[]): Map<string, string[]> {
  const graph = new Map<string, string[]>();
  for (const entry of definitions.filter(isDerived)) {
    const inputs = derivedInputs(entry).filter(
      (input): input is string => typeof input === 'string',
    );
    graph.set(entry.id, inputs);
  }
  // An unset setting that follows its maximum (#480) resolves from that entry, so it is an edge
  // too: a maximum that depends on its own following setting is a cycle, reported here rather
  // than overflowing the stack when the register resolves.
  for (const entry of definitions) {
    if (!isRecord(entry) || typeof entry.id !== 'string' || !isRecord(entry.configurable)) continue;
    const { followsMaximum, maximum } = entry.configurable;
    if (followsMaximum === true && typeof maximum === 'string') graph.set(entry.id, [maximum]);
  }
  return graph;
}

/** Every id reachable from `start` by following one or more derived-input edges. */
function reachable(graph: ReadonlyMap<string, readonly string[]>, start: string): Set<string> {
  const seen = new Set<string>();
  const pending = [...(graph.get(start) ?? [])];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    if (seen.has(next)) continue;
    seen.add(next);
    pending.push(...(graph.get(next) ?? []));
  }
  return seen;
}

function cycleProblems(graph: ReadonlyMap<string, readonly string[]>): string[] {
  const reported = new Set<string>();
  const problems: string[] = [];
  for (const id of graph.keys()) {
    if (reported.has(id) || !reachable(graph, id).has(id)) continue;
    const members = [...reachable(graph, id)]
      .filter((other) => reachable(graph, other).has(id))
      .sort();
    for (const member of members) reported.add(member);
    problems.push(`derived cycle: ${members.join(' -> ')}`);
  }
  return problems;
}

export function checkRegister(definitions: readonly unknown[]): string[] {
  const ids = definitions.flatMap((entry) =>
    isRecord(entry) && typeof entry.id === 'string' ? [entry.id] : [],
  );
  const known = new Set(ids);
  return [
    ...definitions.flatMap((entry, index) => entryProblems(entry, index)),
    ...duplicateProblems(ids),
    ...inputProblems(definitions, known),
    ...boundProblems(definitions, known),
    ...cycleProblems(derivedGraph(definitions)),
  ];
}

/**
 * Derived entries a run register holds at their default-register value, whatever the adopter
 * sets: the relaunch sizes the old generation before the config is read (src/relaunch.ts), so
 * the heap the process has is the default run's (SPEC-limit-register, Amended L12, #384).
 */
const HELD_AT_DEFAULTS: ReadonlySet<string> = new Set(['runner.relaunchHeapBytes']);

function resolveValues(
  definitions: readonly LimitDefinition[],
  settings: ReadonlyMap<string, number> = new Map(),
): Map<string, number> {
  const byId = new Map(definitions.map((definition) => [definition.id, definition]));
  const values = new Map<string, number>();
  let defaults: Map<string, number> | undefined;
  const heldValue = (id: string): number | undefined => {
    if (settings.size === 0 || !HELD_AT_DEFAULTS.has(id)) return undefined;
    defaults ??= resolveValues(definitions);
    return defaults.get(id);
  };
  const valueOfId = (id: string): number => {
    const known = values.get(id);
    if (known !== undefined) return known;
    const definition = byId.get(id);
    if (definition === undefined) throw new Error(`unknown limit id: ${id}`);
    const { basis } = definition;
    const value =
      basis.kind === 'derived'
        ? (heldValue(id) ?? basis.formula(...basis.inputs.map(valueOfId)))
        : (settings.get(id) ??
          (definition.configurable?.followsMaximum === true
            ? valueOfId(definition.configurable.maximum)
            : definition.value));
    if (value === undefined) throw new Error(`limit ${id} has no value`);
    values.set(id, value);
    return value;
  };
  for (const definition of definitions) valueOfId(definition.id);
  return values;
}

/**
 * The register with each named adopter setting in place of its default. Derived entries follow
 * the settings they derive from (SPEC-limit-register section 5, approved 2026-11-27, #383), so
 * this is the value set a run with those settings uses. Only `config` entries may be set.
 */
export function buildRegister(
  definitions: readonly LimitDefinition[],
  settings: ReadonlyMap<string, number> = new Map(),
): ReadonlyMap<string, Limit> {
  const problems = checkRegister(definitions);
  for (const id of settings.keys()) {
    const definition = definitions.find((entry) => entry.id === id);
    if (definition?.basis.kind !== 'config') problems.push(`${id}: not an adopter setting`);
  }
  if (problems.length > 0) {
    throw new Error(`invalid limit register:\n${problems.join('\n')}`);
  }
  const values = resolveValues(definitions, settings);
  if (settings.size === 0) {
    const unfollowed = followProblems(definitions, values);
    if (unfollowed.length > 0) throw new Error(`invalid limit register:\n${unfollowed.join('\n')}`);
  }
  return new Map(
    definitions.map((definition): [string, Limit] => [
      definition.id,
      Object.freeze({ ...definition, value: values.get(definition.id) ?? Number.NaN }),
    ]),
  );
}

/**
 * A setting that follows its maximum (#480) must list that maximum at the defaults as its value
 * and default, so the schema, the guide and an explicit copy of the default name what an unset
 * run gets. Checked whenever a register is built at its defaults.
 */
function followProblems(
  definitions: readonly LimitDefinition[],
  values: ReadonlyMap<string, number>,
): string[] {
  return definitions.flatMap((definition) => {
    const setting = definition.configurable;
    if (setting?.followsMaximum !== true) return [];
    const maximum = values.get(setting.maximum);
    return definition.value === maximum && setting.default === maximum
      ? []
      : [
          `${definition.id}: a setting that follows its maximum must list it at the defaults (${String(maximum)})`,
        ];
  });
}

/** The definitions a built register came from, with each setting at the value it holds there. */
export function definitionsOf(register: ReadonlyMap<string, Limit>): LimitDefinition[] {
  // A built register carries each derived entry's resolved value; a definition must not. A setting
  // that follows its maximum keeps following it while it holds the maximum there, which is what it
  // resolves to; a setting below the maximum is fixed at its value, as every other setting is.
  return [...register.values()].map(({ value, ...entry }): LimitDefinition => {
    if (entry.basis.kind === 'derived') return entry;
    const setting = entry.configurable;
    if (setting?.followsMaximum !== true) return { ...entry, value };
    const { followsMaximum: _follows, ...fixed } = setting;
    return value === register.get(setting.maximum)?.value
      ? { ...entry, value, configurable: { ...setting, default: value } }
      : { ...entry, value, configurable: { ...fixed, default: value } };
  });
}

function inputsOf(definition: Limit): readonly string[] {
  return definition.basis.kind === 'derived' ? definition.basis.inputs : [];
}

export function dependents(register: ReadonlyMap<string, Limit>, id: string): string[] {
  const found = new Set<string>();
  const pending = [id];
  for (let current = pending.pop(); current !== undefined; current = pending.pop()) {
    for (const entry of register.values()) {
      if (inputsOf(entry).includes(current) && !found.has(entry.id)) {
        found.add(entry.id);
        pending.push(entry.id);
      }
    }
  }
  return [...found].sort();
}

/** Which check a register evaluated at some settings fails. */
export type BoundKind =
  | 'not-finite'
  | 'non-positive'
  | 'below-minimum'
  | 'above-maximum'
  | 'joint-maximum'
  | 'packet-floor';

/** One bound a register evaluated at some settings breaks. */
export type BoundProblem = Readonly<{
  kind: BoundKind;
  /** The register id whose bound breaks: a minimum, a maximum, the floor or a derived value. */
  bound: string;
  /** The setting whose own minimum or maximum breaks; only those two kinds have one. */
  setting?: string;
  /**
   * Every adopter setting the check reads, in register order: the setting, the members of a joint
   * maximum, and each setting the bound derives from.
   */
  shares: readonly string[];
}>;

/** The adopter settings the ids are, or derive from, in register order. */
export function sharedSettings(
  register: ReadonlyMap<string, Limit>,
  ...ids: readonly string[]
): string[] {
  const seen = new Set<string>();
  const pending = [...ids];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    if (seen.has(next)) continue;
    seen.add(next);
    const entry = register.get(next);
    if (entry !== undefined) pending.push(...inputsOf(entry));
  }
  return [...register.values()]
    .filter((entry) => entry.configurable !== undefined && seen.has(entry.id))
    .map((entry) => entry.id);
}

/**
 * The bounds a register breaks (SPEC-limit-register section 5): each setting's minimum and
 * maximum, each joint maximum over the sum of its settings, the packet floor, and every value
 * finite. Given the default register, a derived value that is positive there but not here breaks
 * too (L12, decision 6(a), approved 2026-11-28, #384).
 */
type LimitValueOf = (id: string | undefined) => number;

/** A register value that is not finite, or not positive where its default is. */
function valueProblem(
  register: ReadonlyMap<string, Limit>,
  entry: Limit,
  defaults?: ReadonlyMap<string, Limit>,
): BoundProblem | undefined {
  const shares = () => sharedSettings(register, entry.id);
  if (!Number.isFinite(entry.value))
    return { kind: 'not-finite', bound: entry.id, shares: shares() };
  if (entry.value <= 0 && (defaults?.get(entry.id)?.value ?? 0) > 0)
    return { kind: 'non-positive', bound: entry.id, shares: shares() };
  return undefined;
}

/** A setting below its own minimum or above its own (not joint) maximum. */
function ownBoundProblems(
  register: ReadonlyMap<string, Limit>,
  entry: Limit,
  setting: NonNullable<Limit['configurable']>,
  valueOf: LimitValueOf,
): BoundProblem[] {
  const problems: BoundProblem[] = [];
  if (entry.value < valueOf(setting.minimum)) {
    const bound = setting.minimum ?? entry.id;
    problems.push({
      kind: 'below-minimum',
      bound,
      setting: entry.id,
      shares: sharedSettings(register, entry.id, bound),
    });
  }
  if (setting.joint !== true && entry.value > valueOf(setting.maximum))
    problems.push({
      kind: 'above-maximum',
      bound: setting.maximum,
      setting: entry.id,
      shares: sharedSettings(register, entry.id, setting.maximum),
    });
  return problems;
}

/** Each joint maximum whose members sum past it. */
function jointProblems(
  register: ReadonlyMap<string, Limit>,
  valueOf: LimitValueOf,
): BoundProblem[] {
  const joint = new Map<string, Limit[]>();
  for (const entry of register.values()) {
    const setting = entry.configurable;
    if (setting?.joint === true)
      joint.set(setting.maximum, [...(joint.get(setting.maximum) ?? []), entry]);
  }
  return [...joint]
    .filter(([maximum, members]) => members.reduce((sum, m) => sum + m.value, 0) > valueOf(maximum))
    .map(([maximum, members]) => ({
      kind: 'joint-maximum' as const,
      bound: maximum,
      shares: sharedSettings(register, maximum, ...members.map((member) => member.id)),
    }));
}

function boundProblemsAt(
  register: ReadonlyMap<string, Limit>,
  defaults?: ReadonlyMap<string, Limit>,
): BoundProblem[] {
  const valueOf: LimitValueOf = (id) =>
    id === undefined ? 1 : (register.get(id)?.value ?? Number.NaN);
  const problems: BoundProblem[] = [];
  for (const entry of register.values()) {
    const value = valueProblem(register, entry, defaults);
    if (value !== undefined) problems.push(value);
    if (entry.configurable !== undefined)
      problems.push(...ownBoundProblems(register, entry, entry.configurable, valueOf));
  }
  problems.push(...jointProblems(register, valueOf));
  if (!aboveFloor(register))
    problems.push({
      kind: 'packet-floor',
      bound: 'packet.floorBytes',
      shares: sharedSettings(register, 'packet.bytes', 'packet.floorBytes'),
    });
  return problems;
}

const BOUND_MESSAGES: Readonly<Record<BoundKind, (problem: BoundProblem) => string>> = {
  'not-finite': (problem) => `${problem.bound}: not finite`,
  'non-positive': (problem) => `${problem.bound}: not positive`,
  'below-minimum': (problem) => `${problem.setting ?? problem.bound}: below its hard minimum`,
  'above-maximum': (problem) => `${problem.setting ?? problem.bound}: above its hard maximum`,
  'joint-maximum': (problem) => `${problem.bound}: the settings it bounds sum past it`,
  'packet-floor': () => 'packet.bytes: below limit:packet.floorBytes',
};

function settingProblemsAt(register: ReadonlyMap<string, Limit>, where: string): string[] {
  return boundProblemsAt(register).map(
    (problem) => `${BOUND_MESSAGES[problem.kind](problem)} ${where}`,
  );
}

/**
 * The register a run with these adopter settings uses, and every bound it breaks there
 * (SPEC-config-parser, Amended L12, approved 2026-11-28, #384). The settings map register ids to
 * values; an id it leaves out keeps its default. Nothing is clamped: a broken bound is reported.
 */
export function checkSettings(
  definitions: readonly LimitDefinition[],
  settings: ReadonlyMap<string, number>,
): Readonly<{ register: ReadonlyMap<string, Limit>; problems: readonly BoundProblem[] }> {
  const register = buildRegister(definitions, settings);
  return { register, problems: boundProblemsAt(register, buildRegister(definitions)) };
}

/**
 * Whether the packet cap holds its structural floor (SPEC-limit-register section 5, the floor
 * rule, approved 2026-11-28, L11 A1, #383): a register without the two entries has no floor.
 */
function aboveFloor(register: ReadonlyMap<string, Limit>): boolean {
  const packet = register.get('packet.bytes')?.value;
  const floor = register.get('packet.floorBytes')?.value;
  return packet === undefined || floor === undefined || packet >= floor;
}

/**
 * Whether a setting's own bound holds in a register evaluated at the settings, and the packet cap
 * still holds its floor there: a setting that spends heap may rise only while limit:packet.bytes
 * stays at or above limit:packet.floorBytes (the floor rule, L11 A1, #383).
 */
function withinMaximum(register: ReadonlyMap<string, Limit>, id: string): boolean {
  const setting = register.get(id)?.configurable;
  if (setting === undefined) return true;
  if (!aboveFloor(register)) return false;
  const maximum = register.get(setting.maximum)?.value ?? Number.NaN;
  const value =
    setting.joint === true
      ? [...register.values()]
          .filter((other) => other.configurable?.maximum === setting.maximum)
          .reduce((sum, other) => sum + other.value, 0)
      : (register.get(id)?.value ?? Number.NaN);
  return value <= maximum;
}

/** The `setting` of an entry that a reusable-workflow input sets, not the config file. */
export const WORKFLOW_INPUT_SETTING_PREFIX = 'inputs.';

/**
 * Checks every adopter setting at its default and at its hard maximum (SPEC-limit-register
 * section 5, approved 2026-11-27, #383): each setting stays within its bounds, a joint maximum
 * holds over the sum of its settings, and every derived value stays finite. A setting is raised
 * alone, with the others at their defaults; a joint setting is raised to what its maximum leaves
 * after the others' defaults. A maximum is read from the register evaluated at the settings, so
 * when it falls as its own setting rises (the response cap's heap maximum does, through the
 * off-heap buffers), the hard maximum is the largest setting that still holds, found by
 * bisection (approved 2026-11-28, #383). Every evaluation also needs limit:packet.bytes at or
 * above limit:packet.floorBytes, so no setting can take the packet cap below its floor (L11 A1,
 * approved 2026-11-28, #383).
 */
export function settingProblems(register: ReadonlyMap<string, Limit>): string[] {
  const definitions = definitionsOf(register);
  const defaults = buildRegister(definitions);
  const problems = settingProblemsAt(defaults, 'at the defaults');
  for (const entry of defaults.values()) {
    if (entry.configurable === undefined) continue;
    const highest = hardMaximum(defaults, entry.id);
    if (!Number.isFinite(highest)) {
      problems.push(`${entry.id}: no setting holds its hard maximum at the defaults`);
      continue;
    }
    const raised = buildRegister(definitions, new Map([[entry.id, highest]]));
    problems.push(...settingProblemsAt(raised, `with ${entry.id} at its hard maximum`));
    // A workflow input's minimum is derived at the run's settings, so the register is also
    // evaluated there (SPEC-limit-register, Job Timeout Input Amendment J4, #385).
    const { minimum, setting } = entry.configurable;
    if (minimum === undefined || !setting.startsWith(WORKFLOW_INPUT_SETTING_PREFIX)) continue;
    const lowest = defaults.get(minimum)?.value ?? Number.NaN;
    const lowered = buildRegister(definitions, new Map([[entry.id, lowest]]));
    problems.push(...settingProblemsAt(lowered, `with ${entry.id} at its hard minimum`));
  }
  const floor = defaults.get('job.timeoutFloorMinutes')?.value;
  const least = defaults.get('job.timeoutMinMinutes')?.value;
  if (floor !== undefined && least !== undefined && floor > least)
    problems.push(
      `job.timeoutFloorMinutes is above job.timeoutMinMinutes at the defaults (${floor} > ${least})`,
    );
  return problems;
}

/** The largest value a setting may take, other settings at their defaults; see settingProblems. */
export function hardMaximum(register: ReadonlyMap<string, Limit>, id: string): number {
  const definitions = definitionsOf(register);
  const entry = register.get(id);
  const setting = entry?.configurable;
  if (entry === undefined || setting === undefined) return Number.NaN;
  const at = (value: number) => buildRegister(definitions, new Map([[id, value]]));
  const others = [...register.values()]
    .filter(
      (other) =>
        setting.joint === true &&
        other.id !== id &&
        other.configurable?.maximum === setting.maximum,
    )
    .reduce((sum, other) => sum + other.value, 0);
  let highest = Math.floor((register.get(setting.maximum)?.value ?? Number.NaN) - others);
  if (withinMaximum(at(highest), id)) return highest;
  let low = entry.value;
  if (!withinMaximum(at(low), id)) return Number.NaN;
  while (highest - low > 1) {
    const middle = Math.floor((low + highest) / 2);
    if (withinMaximum(at(middle), id)) low = middle;
    else highest = middle;
  }
  return low;
}

const MiB = 1024 * 1024;
/**
 * Tags a package's target-release stage tries: `v<version>` and `<version>`, or one
 * `<name>@<version>` in a monorepo (`packageTags`, src/evidence/upstream-github.ts:508).
 */
export const UPSTREAM_TAG_CANDIDATES = 2;

/**
 * The serialized bytes of the analysis request outside the user message and the model id: the
 * request skeleton and the system prompt (src/analysis/projection.ts), JSON-escaped as sent, with
 * max_tokens counted at the 16 digits of Number.MAX_SAFE_INTEGER so any token setting fits.
 * src/analysis/projection.test.ts pins it against the request the projection builds, so a prompt
 * or field change fails that test until this changes with it.
 */
export const ANALYSIS_REQUEST_TEXT = Object.freeze({ fixedBytes: 4_456 });

/**
 * Structural maxima of the fixed strings T5 writes into decision units (src/units.ts) and of
 * the defaults a parsed config adds (src/config.ts). src/units.test.ts pins each one against the
 * code it comes from, so a new category, reason or action text fails that test until this
 * changes with it.
 */
/**
 * The fixed visits corroborateUv (src/evidence/uv-corroboration.ts) makes to each entry beyond the
 * claims × changes comparison term, per kind of entry. candidate() runs twice (the capacity check
 * and the result). In one build a claim is visited 4 times (its text mapped, the lines joined, the
 * lines hashed for the assertion id, and the assertion list sliced), a changed member 4 times
 * (sourceChunks, its subjects copied into the chunk, the chunk ids hashed for the source id, and
 * the observation's member ids), and a source 2 times (the source filter and, on a conflict, the
 * file-list status map). compare() visits each claim once more, and each matched member once more
 * when it spreads them for the sort. The sort's comparisons and the SHA-256 hashing proportional
 * to the claim text's bytes are not visits and are not counted. src/evidence/uv-corroboration.test.ts
 * pins the reservation to this count.
 */
export const CORROBORATION_VISITS = Object.freeze({
  claim: 2 * 4 + 1,
  member: 2 * 4 + 1,
  source: 2 * 2,
});
export const UNIT_TEXT = Object.freeze({
  /** Evidence categories one change may carry: 3 required, installScript, 4 optional signals. */
  categories: 8,
  categoryBytes: 13,
  /** Evidence reasons (EVIDENCE_REASONS) and the longest of them. */
  reasons: 10,
  reasonBytes: 11,
  /** JSON.stringify of all ten reasons, the longest reason list a limit can carry. */
  reasonsJsonBytes: 115,
  statusBytes: 11,
  ecosystemBytes: 7,
  kindBytes: 12,
  groupingReasonBytes: 23,
  nextActionBytes: 110,
  /** The longest reachability outcome, or `missing` when none is recorded. */
  outcomeBytes: 11,
  sideBytes: 4,
  /** A UTF-16 code unit is at most 3 UTF-8 bytes; a JSON escape of `"` or `\\` is 2. */
  utf8BytesPerCodeUnit: 3,
  /** Number.MAX_SAFE_INTEGER has 16 digits. */
  safeIntegerDigits: 16,
  shaHexDigits: 40,
  /** String bytes and values a parsed config adds as defaults beyond its own text. */
  configDefaultBytes: 199,
  configDefaultEntries: 28,
});

/**
 * The most relationship limits T5 can write: a change not grouped with one of k changed direct
 * anchors gets one limit per other anchor and side (src/units.ts, excludeAnchor), at most
 * 2 (n − k)(k − 1) over n changes, which is largest with k in the middle of n.
 */
export const maxRelationshipLimits = (changes: number): number =>
  2 * Math.floor((changes - 1) / 2) * Math.ceil((changes - 1) / 2);

/** One point of the expansion series (npm run measure:heap -- expansion, L11 exit D1(b)). */
export type ExpansionHeapPoint = Readonly<{
  /** The packet's change count. */
  changes: number;
  /** The relationship limits the packet reached, at most maxRelationshipLimits(changes). */
  limits: number;
  /** The heap it needs beyond the large plain packet and its own bytes at the plain rate. */
  heapBytes: number;
}>;

/**
 * The expansion heap bound fitted to a measured series: a rate per relationship limit and a rate
 * per change, in the structure of the expansion (src/units.ts writes one limit per excluded
 * anchor and side, and a fixed set of member, coverage and unit strings per change). The rate per
 * limit is the least-squares fit of heap on limits and changes, through the origin, rounded up;
 * the rate per change is then the largest per-change remainder over the points, rounded up, so the
 * bound is at or above every measured point, and above it again where the structural maximum of
 * limits passes the limits the packet reached.
 */
export function expansionHeapFit(points: readonly ExpansionHeapPoint[]): {
  perLimit: number;
  perChange: number;
} {
  const sum = (f: (p: ExpansionHeapPoint) => number) =>
    points.reduce((total, point) => total + f(point), 0);
  const ll = sum((p) => p.limits * p.limits);
  const ln = sum((p) => p.limits * p.changes);
  const nn = sum((p) => p.changes * p.changes);
  const le = sum((p) => p.limits * p.heapBytes);
  const ne = sum((p) => p.changes * p.heapBytes);
  const perLimit = Math.ceil((le * nn - ne * ln) / (ll * nn - ln * ln));
  const perChange = Math.ceil(
    Math.max(...points.map((p) => (p.heapBytes - perLimit * p.limits) / p.changes)),
  );
  return { perLimit, perChange };
}

/**
 * The expansion heap at `changes` changes (`limit:runner.unitExpansionHeapBytes`): the measured
 * rate per relationship limit at the structural maximum of limits, and the rate per change.
 */
export const expansionHeapBytesFor = (
  changes: number,
  perLimit: number,
  perChange: number,
): number => Math.ceil(perLimit * maxRelationshipLimits(changes) + perChange * changes);

/**
 * String bytes T5 derives beyond copies of packet strings (src/units.ts): per member and
 * evidence category, the link and source ids, the member id, category, second status, reason
 * and signal, and the coverage limits written twice; per member, its id in members, memberIds
 * and the unit id; per unit, the unit id's fixed fields, ecosystem, kind, anchor and its
 * grouping text; every relationship limit; and the frame of every ambiguous-anchor limit.
 */
export function unitDerivedBytes(
  changes: number,
  relationships: number,
  idCodeUnits: number,
  identityBytes: number,
): number {
  const t = UNIT_TEXT;
  const id = Math.min(identityBytes, t.utf8BytesPerCodeUnit * idCodeUnits);
  const coverageLimit = id + t.categoryBytes + t.statusBytes + t.reasonBytes + 13;
  const perCategory =
    2 * (id + t.categoryBytes + 7) +
    id +
    2 * t.categoryBytes +
    t.statusBytes +
    t.reasonBytes +
    2 * t.reasons * coverageLimit;
  const perMember = 3 * id + t.ecosystemBytes + 3;
  const perUnit =
    2 * identityBytes +
    2 * id +
    2 * t.ecosystemBytes +
    2 * t.kindBytes +
    t.groupingReasonBytes +
    t.nextActionBytes +
    2 * t.safeIntegerDigits +
    2 * t.shaHexDigits +
    27;
  const relationshipLimit = 2 * id + t.sideBytes + t.outcomeBytes + t.reasonsJsonBytes + 29;
  const ambiguousFrame = 2 * id + 30;
  return (
    changes * (t.categories * perCategory + perMember + perUnit) +
    maxRelationshipLimits(changes) * relationshipLimit +
    relationships * ambiguousFrame
  );
}

/**
 * Values T5 derives beyond copies of packet values: per member and category, the link and
 * source records with their scalars and both coverage-limit lists; per member, its members
 * record and memberIds entry; per unit, the unit record and its fields; every proof and verdict
 * key; and every relationship and ambiguous-anchor limit.
 */
export function unitDerivedEntries(
  changes: number,
  relationships: number,
  reachability: number,
): number {
  const t = UNIT_TEXT;
  const perCategory = 13 + 2 * t.reasons;
  const perMember = 7;
  const perUnit = 18;
  return (
    changes * (t.categories * perCategory + perMember + perUnit) +
    relationships +
    reachability +
    maxRelationshipLimits(changes) +
    relationships
  );
}
/**
 * The fixed text of the complexity report (scripts/complexity/report.mjs `render`), in UTF-16
 * code units, with every number at its widest: 16 digits, the length of Number.MAX_SAFE_INTEGER,
 * and the mean at 16 digits and two decimals, and each SHA at 64 hex digits (SHA-256 git).
 * `rowFixedCodeUnits` is one regression row and its line break beside its two cells (line, score
 * and base score included); `reportFixedCodeUnits` is the rest of a truncated report with
 * regressions. scripts/complexity/report.test.mjs pins both to the renderer.
 */
export const COMPLEXITY_REPORT_TEXT = Object.freeze({
  rowFixedCodeUnits: 89,
  reportFixedCodeUnits: 785,
});
const sum = (...values: number[]): number => values.reduce((total, value) => total + value, 0);

/**
 * The largest reply body a completion budget allows: each completion token at most
 * `limit:analysis.maxTokenEscapedBytes` of JSON-escaped content, plus the envelope allowance.
 * `limit:analysis.responseBytes` derives from it, and preparation checks caller limits against
 * it (src/analysis/projection.ts), so the formula is written once.
 */
export const replyBytesFor = (
  completionTokens: number,
  maxTokenEscapedBytes: number,
  responseEnvelopeBytes: number,
): number => completionTokens * maxTokenEscapedBytes + responseEnvelopeBytes;

/**
 * The old-generation heap a runner with `memory` bytes leaves the reviewer: its memory less the
 * young generation, the off-heap buffers, the runtime baseline and what the runner OS and agent
 * keep, rounded down to whole MiB, since --max-old-space-size takes whole MiB.
 * `limit:runner.heapBytes` applies it to the smallest runner; the action's relaunch
 * (src/relaunch.ts) applies it to the runner it is on, so the formula is written once and the
 * relaunch sets exactly the heap the caps are sized for.
 */
export const heapBytesFor = (
  memory: number,
  youngGeneration: number,
  offHeap: number,
  baseline: number,
  reserved: number,
): number => Math.floor((memory - youngGeneration - offHeap - baseline - reserved) / MiB) * MiB;

/**
 * The largest packet whose heap fits in both phases (`limit:packet.bytes`): in analysis beside
 * the model replies and the unit expansion, and in evidence beside the retained evidence and the
 * responses in flight at their parse peak. Each phase is rounded down and the smaller is kept.
 */
export const packetBytesFor = (
  heap: number,
  replies: number,
  expansion: number,
  perPacketByte: number,
  retained: number,
  readsInFlight: number,
  responseBytes: number,
  perResponseByte: number,
  evidencePerPacketByte: number,
): number =>
  Math.min(
    Math.floor((heap - replies - expansion) / perPacketByte),
    Math.floor(
      (heap - retained - readsInFlight * responseBytes * perResponseByte) / evidencePerPacketByte,
    ),
  );

/** The heap the model replies hold at peak: `calls` replies of `bytes` at `perByte`, rounded up. */
export const replyHeapBytesFor = (calls: number, bytes: number, perByte: number): number =>
  Math.ceil(calls * bytes * perByte);

/** The register values limit:packet.bytes and limit:runner.heapBytes read, at the defaults. */
type PacketHeapInputs = Readonly<{
  memory: number;
  youngGeneration: number;
  /** limit:runner.offHeapBytes, which counts the replies in flight at `calls` × `reply`. */
  offHeap: number;
  baseline: number;
  reserved: number;
  calls: number;
  reply: number;
  perReplyByte: number;
  expansion: number;
  perPacketByte: number;
  retained: number;
  readsInFlight: number;
  response: number;
  perResponseByte: number;
  evidencePerPacketByte: number;
  /** limit:runner.relaunchHeapBytes, which limit:runner.heapBytes never exceeds. */
  relaunchHeap: number;
}>;

/**
 * limit:packet.bytes with `calls` model replies of `reply` bytes in flight in place of the
 * register's: the replies' off-heap copies (2 each, as limit:runner.offHeapBytes counts them) move
 * limit:runner.heapBytes, and their parse peak moves limit:analysis.replyHeapBytes. Every other
 * input keeps its register value, so this is the packet cap a run at that setting gets.
 */
function packetBytesWithReplies(h: PacketHeapInputs, calls: number, reply: number): number {
  const offHeap = h.offHeap - h.calls * 2 * h.reply + calls * 2 * reply;
  const heap = Math.min(
    heapBytesFor(h.memory, h.youngGeneration, offHeap, h.baseline, h.reserved),
    h.relaunchHeap,
  );
  return packetBytesFor(
    heap,
    replyHeapBytesFor(calls, reply, h.perReplyByte),
    h.expansion,
    h.perPacketByte,
    h.retained,
    h.readsInFlight,
    h.response,
    h.perResponseByte,
    h.evidencePerPacketByte,
  );
}

/** The register ids PacketHeapInputs reads, in its field order. */
const PACKET_HEAP_INPUTS = [
  'runner.memoryBytes',
  'runner.youngGenerationBytes',
  'runner.offHeapBytes',
  'runner.baselineBytes',
  'runner.systemReservedBytes',
  'analysis.maxConcurrentCalls',
  'analysis.responseBytes',
  'runner.heapBytesPerReplyByte',
  'runner.unitExpansionHeapBytes',
  'runner.heapBytesPerPacketByte',
  'runner.evidenceRetainedHeapBytes',
  'evidence.readsInFlight',
  'evidence.envelope.maxResponseBytes',
  'runner.heapBytesPerEvidenceByte',
  'runner.evidenceHeapBytesPerPacketByte',
  'runner.relaunchHeapBytes',
] as const;

const packetHeapInputs = (values: readonly number[]): PacketHeapInputs => {
  const [
    memory = 0,
    youngGeneration = 0,
    offHeap = 0,
    baseline = 0,
    reserved = 0,
    calls = 0,
    reply = 0,
    perReplyByte = 0,
    expansion = 0,
    perPacketByte = 0,
    retained = 0,
    readsInFlight = 0,
    response = 0,
    perResponseByte = 0,
    evidencePerPacketByte = 0,
    relaunchHeap = 0,
  ] = values;
  return {
    memory,
    youngGeneration,
    offHeap,
    baseline,
    reserved,
    calls,
    reply,
    perReplyByte,
    expansion,
    perPacketByte,
    retained,
    readsInFlight,
    response,
    perResponseByte,
    evidencePerPacketByte,
    relaunchHeap,
  };
};

/**
 * The largest whole value in [1, `ceiling`] at which `packet` (decreasing in it) is at least
 * `floor`, or 0 when none is (SPEC-limit-register section 5, the floor rule, L11 A1, #383).
 */
function largestAtFloor(ceiling: number, floor: number, packet: (value: number) => number): number {
  if (ceiling < 1 || packet(1) < floor) return 0;
  let low = 1;
  let high = Math.floor(ceiling);
  if (packet(high) >= floor) return high;
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if (packet(middle) >= floor) low = middle;
    else high = middle;
  }
  return low;
}

/** The register values limit:packet.changesMax reads beside PacketHeapInputs. */
type ChangeInputs = Readonly<{
  /** limit:packet.changes, the setting the register was evaluated at. */
  current: number;
  caps: FloorCaps;
  /** The metadata byte share's eligible rate per change. */
  metadataRate: number;
  perRetained: number;
  perLimit: number;
  perChange: number;
}>;

/**
 * limit:packet.bytes less limit:packet.floorBytes with `changes` changes in place of the
 * register's (L11 exit D1(b)). The change setting reaches the packet cap three ways: the metadata
 * byte share grows by its eligible rate per change, and with it the research cache, which is off
 * heap (limit:runner.offHeapBytes, so limit:runner.heapBytes falls), and
 * limit:research.maxRetainedBytes, held at the retained rate
 * (limit:runner.evidenceRetainedHeapBytes, rounded up again, so never below the register's); and
 * the unit expansion follows expansionHeapBytesFor. The floor grows by the floor bytes of the
 * change after the setting for each change more: a change's floor bytes never grow with its index
 * (only the digits of the index, padded away, vary), so this bounds floorBytes from above, and it
 * is exact while the indices keep their digit count, below 1,000 changes from the default.
 */
function packetMarginAtChanges(h: PacketHeapInputs, c: ChangeInputs, changes: number): number {
  const cache = c.metadataRate * (changes - c.current);
  const heap = heapBytesFor(h.memory, h.youngGeneration, h.offHeap + cache, h.baseline, h.reserved);
  const packet = packetBytesFor(
    heap,
    replyHeapBytesFor(h.calls, h.reply, h.perReplyByte),
    expansionHeapBytesFor(changes, c.perLimit, c.perChange),
    h.perPacketByte,
    h.retained + Math.ceil(cache * c.perRetained),
    h.readsInFlight,
    h.response,
    h.perResponseByte,
    h.evidencePerPacketByte,
  );
  const floor = floorBytes(c.current, c.caps);
  const perChange = floorBytes(c.current + 1, c.caps) - floor;
  return packet - (floor + (changes - c.current) * perChange);
}

/**
 * The reasons T4 admits for an unavailable evidence category (EVIDENCE_REASONS in src/schema.ts,
 * which imports this module; src/schema.test.ts checks the two match).
 */
export const FLOOR_EVIDENCE_REASONS = Object.freeze([
  'permission',
  'rate_limit',
  'timeout',
  'missing',
  'malformed',
  'unsupported',
  'truncated',
  'budget',
  'conflict',
  'unknown',
] as const);

/** The ecosystems a floor packet can take; limit:packet.floorBytes is the largest of them. */
export const FLOOR_SHAPES = Object.freeze(['npm', 'actions', 'uv'] as const);
export type FloorShape = (typeof FLOOR_SHAPES)[number];
/** The required-field caps a floor packet fills (limit:packet.floorBytes's inputs). */
export type FloorCaps = Readonly<{
  listEntries: number;
  idCodeUnits: number;
  identityBytes: number;
}>;

const FLOOR_SHA = '0'.repeat(40);
/** The largest number a packet id field admits (positiveId in src/event.ts). */
const FLOOR_NUMBER = Number.MAX_SAFE_INTEGER;
/** The longest CI conclusion the binding admits (CONCLUSIONS in src/event.ts). */
const FLOOR_CONCLUSION = 'startup_failure';
/** The first of the 20,000 three-byte CJK characters floorId writes. */
const FLOOR_CJK_FIRST = 0x4e00;
const FLOOR_CJK_COUNT = 20_000;
/** The uv ids floorId draws per change: the change, its two file sources and two name lists. */
const FLOOR_ID_STRIDE = 8;
/** The registry identity's fixed prefix. */
const FLOOR_REGISTRY = 'https://a/';
const FLOOR_LIST_STRIDE = 100;

/**
 * `units` code units of three-byte text, the most bytes an id serializes to under the code-unit
 * cap; its first two characters keep it distinct for each `index` below 20,000 squared.
 */
function floorId(index: number, units: number): string {
  const tag = String.fromCharCode(
    FLOOR_CJK_FIRST + (index % FLOOR_CJK_COUNT),
    FLOOR_CJK_FIRST + Math.floor(index / FLOOR_CJK_COUNT),
  );
  return `${tag}${'中'.repeat(units)}`.slice(0, units);
}

/** `"` written `bytes` times: one byte the cap counts, two serialized, the most T4 admits. */
function quoted(bytes: number): string {
  return '"'.repeat(Math.max(0, bytes));
}

/** `prefix` padded with `"` to `bytes`. */
function padded(prefix: string, bytes: number): string {
  return `${prefix}${quoted(bytes - prefix.length)}`;
}

/**
 * The largest review packet T4 accepts with `changes` changes of one `shape` and no optional
 * evidence (limit:packet.floorBytes), and the trusted snapshot it validates against. Every
 * required field sits at its cap: each change an update with both sides, its required evidence
 * categories unavailable for every reason, its upstream disposition where it has one, its own base and head file source, and every id, path
 * and identity at limit:packet.idCodeUnits or limit:packet.identityBytes in the characters that
 * serialize longest; uv carries its extras and groups at limit:packet.listEntries; the binding's
 * strings at their caps and its numbers at the largest safe integer; context disabled; no
 * finding, relationship or reachability verdict. src/schema.test.ts validates it and pins its
 * bytes.
 */
function floorParts(changes: number, caps: FloorCaps, shape: FloorShape) {
  const { listEntries, idCodeUnits, identityBytes } = caps;
  const repository = {
    id: FLOOR_NUMBER,
    owner: 'a'.repeat(identityBytes),
    name: 'a'.repeat(identityBytes),
  };
  const binding = {
    repository,
    workflow: { id: FLOOR_NUMBER, path: quoted(identityBytes) },
    runId: FLOOR_NUMBER,
    runAttempt: FLOOR_NUMBER,
    pullNumber: FLOOR_NUMBER,
    headRepository: repository,
    headSha: FLOOR_SHA,
    baseRef: quoted(identityBytes),
    baseSha: FLOOR_SHA,
    mergeBaseSha: FLOOR_SHA,
    actorId: FLOOR_NUMBER,
    conclusion: FLOOR_CONCLUSION,
    identity: [FLOOR_NUMBER, FLOOR_NUMBER, FLOOR_NUMBER, FLOOR_NUMBER, FLOOR_NUMBER, FLOOR_SHA],
  };
  const id = (index: number) => floorId(index, idCodeUnits);
  const inventoryId = id(changes * FLOOR_ID_STRIDE);
  const categories =
    shape === 'npm'
      ? ['upstream', 'vulnerability', 'malware', 'installScript']
      : ['upstream', 'vulnerability', 'malware'];
  const evidence = Object.fromEntries(
    categories.map((key) => [
      key,
      {
        status: 'unavailable',
        reasons: [...FLOOR_EVIDENCE_REASONS],
        sourceIds: [],
        // The longest disposition an unavailable entry admits; Actions has none.
        ...(key === 'upstream' && shape !== 'actions' ? { disposition: 'unsourced' } : {}),
      },
    ]),
  );
  const registry = { kind: 'registry', identity: padded(FLOOR_REGISTRY, identityBytes) };
  const side = (
    files: Record<string, unknown>[],
    index: number,
    salt: number,
    changeId: string,
  ) => {
    const sourceId = id(index * FLOOR_ID_STRIDE + 1 + salt);
    const version = `${quoted(identityBytes - 1)}${salt}`;
    let path: string;
    let fields: Record<string, unknown>;
    if (shape === 'actions') {
      const prefix = `.github/workflows/w${index}-${salt}`;
      path = `${padded(prefix, identityBytes - '.yml'.length)}.yml`;
      fields = {
        workflow: path,
        jobId: id(index * FLOOR_ID_STRIDE + 3),
        stepIndex: FLOOR_NUMBER,
        action: `a/${'中'.repeat(idCodeUnits - 2)}`,
        ref: version,
        refKind: 'tag',
      };
    } else if (shape === 'npm') {
      const root = padded(`r${index}-${salt}/`, identityBytes - '/package-lock.json'.length);
      path = `${root}/package-lock.json`;
      fields = {
        root,
        name: id(index * FLOOR_ID_STRIDE + 3),
        lockPath: version,
        version,
        source: registry,
      };
    } else {
      const root = padded(`r${index}-${salt}/`, identityBytes - '/pyproject.toml'.length);
      path = `${root}/pyproject.toml`;
      const list = (kind: number) =>
        Array.from({ length: listEntries }, (_, entry) =>
          id((index * FLOOR_LIST_STRIDE + entry) * FLOOR_ID_STRIDE + kind),
        ).sort();
      fields = {
        root,
        name: `a${index}-${'b'.repeat(idCodeUnits - String(index).length - 2)}`,
        version,
        source: registry,
        marker: quoted(identityBytes),
        extras: list(6),
        groups: list(7),
      };
    }
    files.push({
      id: sourceId,
      kind: 'file',
      ecosystems: [shape],
      memberIds: [changeId],
      status: 'available',
      reasons: [],
      provenance: {
        kind: 'file',
        revision: salt === 0 ? 'base' : 'head',
        repository,
        sha: FLOOR_SHA,
        path,
      },
    });
    return { ...fields, sourceId };
  };
  /** Change `index` and its base and head file sources. */
  const change = (index: number) => {
    const changeId = id(index * FLOOR_ID_STRIDE);
    const files: Record<string, unknown>[] = [];
    const value = {
      id: changeId,
      ecosystem: shape,
      kind: 'update',
      role: 'direct',
      ...(shape === 'npm'
        ? { directRoles: ['production', 'development', 'peer', 'optional'] }
        : {}),
      evidence,
      from: side(files, index, 0, changeId),
      to: side(files, index, 1, changeId),
    };
    return { change: value, files };
  };
  const coverage = Object.fromEntries(
    FLOOR_SHAPES.map((ecosystem) => [
      ecosystem,
      {
        status: ecosystem === shape ? 'complete' : 'not_applicable',
        reasons: [],
        sourceIds: [inventoryId],
      },
    ]),
  );
  const contextRevision = { repository, sha: FLOOR_SHA };
  const context = { ok: true, status: 'disabled', dependencies: [], reasons: [] };
  const packet = {
    version: 1,
    binding,
    baseSha: FLOOR_SHA,
    contextRevision,
    coverage,
    changes: [] as unknown[],
    sources: [
      {
        id: inventoryId,
        kind: 'file-list',
        ecosystems: [...FLOOR_SHAPES],
        memberIds: [],
        status: 'available',
        reasons: [],
        provenance: {
          kind: 'inventory',
          repository,
          baseSha: FLOOR_SHA,
          headSha: FLOOR_SHA,
          absentEcosystems: FLOOR_SHAPES.filter((ecosystem) => ecosystem !== shape),
        },
      },
    ] as unknown[],
    findings: [],
    relationships: [],
    reachability: [],
    retryAfter: null,
    context,
  };
  return {
    packet,
    expected: { binding, baseSha: FLOOR_SHA, contextRevision, context },
    change,
  };
}

/**
 * The largest review packet T4 accepts with `changes` changes of one `shape` and no optional
 * evidence, and the trusted snapshot it validates against (see floorParts).
 */
export function floorPacket(changes: number, caps: FloorCaps, shape: FloorShape = 'uv') {
  const { packet, expected, change } = floorParts(changes, caps, shape);
  for (let index = 0; index < changes; index += 1) {
    const part = change(index);
    packet.changes.push(part.change);
    packet.sources.push(...part.files);
  }
  return { packet, expected };
}

/**
 * The serialized bytes of floorPacket without building or serializing every change: the packet
 * with no changes, plus each change and its two file sources, plus the comma before each array
 * entry after the first (JSON.stringify writes no whitespace). A change's index reaches its bytes
 * only through its decimal digits, which the padded paths pad away (or append to, when the padding
 * is already empty) and the uv name trades for its `b` fill, so changes whose indices have the
 * same number of digits serialize to the same bytes. Each such run is counted from its first and last change, which must agree.
 * Building the whole packet at the change cap and its successor at load kept about 100 MB more
 * resident in every process that loads the register, and summing every change still about
 * 20 MB, which limit:runner.baselineBytes counted as the runtime's.
 */
export function floorShapeBytes(changes: number, caps: FloorCaps, shape: FloorShape): number {
  const { packet, change } = floorParts(changes, caps, shape);
  // sources holds the inventory source, so every file source adds a comma.
  const changeBytes = (index: number) => {
    const part = change(index);
    return part.files.reduce(
      (total, file) => total + Buffer.byteLength(JSON.stringify(file)) + 1,
      Buffer.byteLength(JSON.stringify(part.change)),
    );
  };
  // The changes array starts empty, so every change after the first adds a comma.
  let bytes = Buffer.byteLength(JSON.stringify(packet)) + Math.max(0, changes - 1);
  for (let first = 0, width = 10; first < changes; first = width, width *= 10) {
    const last = Math.min(width, changes) - 1;
    const each = changeBytes(first);
    if (changeBytes(last) !== each)
      throw new Error(`floor changes ${first} and ${last} serialize to different bytes`);
    bytes += (last - first + 1) * each;
  }
  return bytes;
}

const floorCache = new Map<string, number>();

/** The serialized bytes of the largest floor packet over FLOOR_SHAPES (limit:packet.floorBytes). */
export function floorBytes(changes: number, caps: FloorCaps): number {
  const key = JSON.stringify([changes, caps.listEntries, caps.idCodeUnits, caps.identityBytes]);
  let bytes = floorCache.get(key);
  if (bytes === undefined) {
    bytes = Math.max(...FLOOR_SHAPES.map((shape) => floorShapeBytes(changes, caps, shape)));
    floorCache.set(key, bytes);
  }
  return bytes;
}

/**
 * Fixed text of a stored-name discovery URL (githubUrl in src/evidence/advisory-read.ts) for pip
 * with no spelling, at the longer query kind (`type=reviewed`) and the register page size; each
 * further spelling after the first adds its `,`, which URLSearchParams writes as `%2C`.
 * src/evidence/advisory-read.name-forms.test.ts pins both against githubUrl.
 */
export const DISCOVERY_URL_TEXT = Object.freeze({ fixedBytes: 83, separatorBytes: 3 });
/** PEP 503 separators (`-`, `_`, `.`) and the two discovery query kinds (reviewed, malware). */
const PIP_SEPARATOR_COUNT = 3;
const DISCOVERY_QUERY_KINDS = 2;

/**
 * Discovery requests for every spelling of the shortest PyPI name with `separators` separators
 * (one character per part, 2n + 1 characters), for both query kinds, under a first-URL room of
 * `room` bytes past the fixed text.
 */
export const spellingRequests = (separators: number, room: number): number => {
  const perUrl = Math.floor(
    (room + DISCOVERY_URL_TEXT.separatorBytes) /
      (2 * separators + 1 + DISCOVERY_URL_TEXT.separatorBytes),
  );
  return DISCOVERY_QUERY_KINDS * Math.ceil(PIP_SEPARATOR_COUNT ** separators / perUrl);
};

/**
 * Sequential publication requests the publication reserve allows (src/comments.ts:329-365): the
 * comment selection, its re-read, the publication gate, the write and the gate after it.
 */
/** G1 requirement 13's post-analysis publication requests: a check point is the freshness reads
 * and one status-list read; the comment path adds T3's list, reread and write, the terminal path
 * T2's write. */
function publicationReserveRequests(recheck: number): number {
  const checkPoint = recheck + 1;
  return 2 * checkPoint + 3 + (2 * checkPoint + 1);
}

const copy = (value: number): number => value;

/** The share of the evidence deadline at which a parse or work count does harm (L11, Q8(a)). */
export const HARM_DEADLINE_SHARE = 4;
/** The allowance of #467 for a hosted runner slower than the machine that measured the cost. */
export const HARM_SLOWER_RUNNER = 10;
/**
 * Sub-units in one research work unit (#523, H2): the npm publish-time reader keeps its work total
 * and its charge in whole millionths of a unit, so a fractional charge is exact and no
 * floating-point product is formed while it reads. A scale, not a register entry: it bounds nothing.
 */
export const WORK_SUB_UNITS = 1_000_000;

/**
 * The CPU harm point of a parse or work counter (L11, follow-up to Q8(a), approved 2026-11-28,
 * #383): the count at which the slowest run, on a runner HARM_SLOWER_RUNNER times slower, takes
 * 1 / HARM_DEADLINE_SHARE of the evidence deadline, on the measured cost curve
 * time = msPerUnit × count × (units ÷ count)^exponent through the probe's largest count, rounded
 * down. npm run probe:parse-cost -- harm prints the same figure from its own timings.
 */
export const harmPoint = (
  deadlineMs: number,
  msPerUnit: number,
  count: number,
  exponent: number,
): number =>
  Math.floor(
    count *
      (deadlineMs / HARM_DEADLINE_SHARE / HARM_SLOWER_RUNNER / (msPerUnit * count)) **
        (1 / exponent),
  );

/**
 * The time maximum of the change count (L11, D1(b) time maximum; approved by the maintainer on
 * 2026-11-29, #383): the largest count whose deterministic analysis CPU, on the measured cost
 * curve time = msPerChange × count × (n ÷ count)^exponent through the largest count timed, takes
 * at most the guaranteed analysis time on a runner HARM_SLOWER_RUNNER times slower, with no share
 * of it reserved, rounded down, and never above `count`: the curve is not extrapolated beyond the
 * largest count timed (its local slope steepens there), as the expansion heap is not
 * (analysisTimeCurve gives the uncapped figure).
 */
export const analysisTimeMaximum = (
  analysisMs: number,
  msPerChange: number,
  count: number,
  exponent: number,
): number => Math.min(count, analysisTimeCurve(analysisMs, msPerChange, count, exponent));

/** analysisTimeMaximum before its cap at the largest count timed: harmPoint at the whole time. */
export const analysisTimeCurve = (
  analysisMs: number,
  msPerChange: number,
  count: number,
  exponent: number,
): number =>
  Math.floor(count * (analysisMs / HARM_SLOWER_RUNNER / (msPerChange * count)) ** (1 / exponent));

/** GitHub wraps blob content at 60 base64 characters (the Get a blob response, docs.github.com). */
const BLOB_BASE64_LINE = 60;
/**
 * The JSON bytes GitHub's Get a blob response spends on `n` decoded bytes beyond its envelope: the
 * base64 text, 4 characters per 3 bytes, and an escaped line break (`\n`, 2 bytes) per line of
 * BLOB_BASE64_LINE characters, the last line counted whole.
 */
export const blobContentBytes = (decoded: number): number => {
  const text = 4 * Math.ceil(decoded / 3);
  return text + 2 * Math.ceil(text / BLOB_BASE64_LINE);
};
/**
 * The most decoded bytes one Get a blob response of at most `responseBytes`, with an envelope of
 * `envelopeBytes`, can carry: the largest n with envelope + blobContentBytes(n) <= response. About
 * (response - envelope) × 45 / 62, since 45 bytes take one 60-character line and its `\n`.
 */
export const blobDecodedCapacity = (responseBytes: number, envelopeBytes: number): number => {
  const room = responseBytes - envelopeBytes;
  let decoded = Math.max(0, Math.floor((room * 45) / 62) - 64);
  while (blobContentBytes(decoded + 1) <= room) decoded += 1;
  return decoded;
};

/** What the audit (L7) found for an entry; a field it has not filled stays PENDING_AUDIT. */
type Audit = Readonly<{ protects?: string; effect?: string; test?: string; note?: string }>;

/** A value computed from other entries; `description` states the relation in words. */
function derived<const Id extends string>(
  id: Id,
  unit: LimitUnit,
  inputs: readonly string[],
  formula: (...values: number[]) => number,
  description: string,
  audit: Audit = {},
) {
  return {
    id,
    unit,
    protects: audit.protects ?? PENDING_AUDIT,
    effect: audit.effect ?? PENDING_AUDIT,
    basis: { kind: 'derived', inputs, formula, description },
    test: audit.test ?? PENDING_AUDIT,
  } as const;
}

/** The 2026-11-27 approval of the L11 recommendations (#383), which admitted these settings. */
const L11_APPROVAL = 'approved by the maintainer on 2026-11-27 (L11, #383)';
/** The 2026-11-28 approval of the decisions for the stopped L11 entries (#383). */
const L11_STOPS_APPROVAL =
  'approved by the maintainer on 2026-11-28 (L11, decisions for the stopped entries, #383)';
/** The 2026-11-28 approval of the L11 exit decisions D1 to D11 (#383), option (a) for each. */
const L11_EXIT_APPROVAL = 'Approved by the maintainer on 2026-11-28 (L11 exit decisions, #383)';
/** The workflow parse heap decision: charge the measured parse peak. */
const L11_PARSE_HEAP_APPROVAL =
  'Approved by the maintainer on 2026-11-29 (L11, workflow parse heap: charge the measured parse peak, #383)';
/** The 2026-11-28 approval that set five parse and work caps at their measured CPU harm points. */
const L11_HARM_APPROVAL =
  'Approved by the maintainer on 2026-11-28 (L11, follow-up to Q8(a), #383): the basis is a measured platform property, which E4 admits when the measuring command is recorded';

/** How npm run probe:parse-cost -- harm measured one counter, and the fit it printed. */
type ParseFit = {
  /** The probe counter. */
  counter: string;
  /** The inputs it timed, without the shared part every counter has. */
  corpus: string;
  /** The costliest shape, whose harm point comes first, and its doubling series. */
  shape: string;
  series: string;
  /** The largest count timed on that shape, the slowest run there of any invocation, and the cost. */
  count: number;
  slowestMs: string;
  msPerUnit: number;
  /** The fitted exponent before and after the rounding rule. */
  fitted: string;
  exponent: number;
  /** The run-to-run spread, and how far beyond `count` the harm point lies at the default deadline. */
  spread: string;
  extrapolation: string;
};

/** The shared part of every harm fit's measured basis. */
const HARM_FIT_BASIS = {
  headroom:
    'none: a platform property, not a demand; the cap that derives from it applies the allowance of #467 for a runner 10 times slower',
  measured: '2026-11-28',
} as const;
/** The rounding rule every harm fit follows (HARM_FIT_ROUNDING in scripts/probe-parse-cost/core.ts). */
const HARM_FIT_RULE =
  'the slowest run of 3 separate invocations of 5 timed runs each, after a warm-up; the per-unit cost is rounded up to 4 significant figures and the exponent, the least-squares slope of log time on log count over the series, rounded up to 2 decimals and to at least 1';

/**
 * The three measured entries of one counter's harm fit: its per-unit cost at the largest count
 * timed, that count, and the exponent its cost grows by. A cap derives from them with harmPoint.
 */
function parseFit<
  const Cost extends string,
  const Count extends string,
  const Exponent extends string,
>(ids: { cost: Cost; count: Count; exponent: Exponent }, cap: string, fit: ParseFit) {
  const command = `npm run probe:parse-cost -- harm ${fit.counter}`;
  const corpus = `${fit.corpus}; crafted inputs, never a recorded file, on Node 24.22.3 (V8 13.6). Fixture: tests/probe-parse-cost/fixtures/harm.json holds the combined timings`;
  const derives = `Not enforced. limit:${cap} derives from it with limit:${ids.cost}, limit:${ids.count} and limit:${ids.exponent}.`;
  const test = 'src/limits.test.ts > the harm fits recompute from the recorded probe timings';
  return [
    {
      id: ids.cost,
      value: fit.msPerUnit,
      unit: 'milliseconds',
      protects: `Records the CPU time one unit costs the reader at the largest count the probe timed, on the costliest shape, so limit:${cap} can be set at a share of the evidence deadline.`,
      basis: {
        kind: 'measured',
        command,
        corpus,
        statistic: `Per unit, at the largest size of the costliest shape, ${fit.shape}: ${fit.slowestMs} ms for ${fit.count.toLocaleString('en-US')} units, ${HARM_FIT_RULE}. Over the doubling series, ${fit.series}. The slowest run at one size differed by up to ${fit.spread} between the invocations, and at the default deadline the harm point lies ${fit.extrapolation} times beyond the largest count timed`,
        ...HARM_FIT_BASIS,
      },
      effect: `${derives} A larger cost lowers the cap.`,
      test,
    },
    {
      id: ids.count,
      value: fit.count,
      unit: 'count',
      protects: `Records the largest count the probe timed for limit:${cap}, where the cost curve is anchored.`,
      basis: {
        kind: 'measured',
        command,
        corpus,
        statistic: `the units the reader counted at the largest size of the costliest shape, ${fit.shape}`,
        ...HARM_FIT_BASIS,
      },
      effect: `${derives} The curve runs through the cost at this count.`,
      test,
    },
    {
      id: ids.exponent,
      value: fit.exponent,
      // The register has no ratio unit: the value is the power the cost grows by with the count.
      unit: 'count',
      protects: `Records how the reader's cost grows with the count, so limit:${cap} extrapolates the measured cost along the curve, not linearly.`,
      basis: {
        kind: 'measured',
        command,
        corpus,
        statistic: `the least-squares slope of log slowest time on log count over the series of the costliest shape, ${fit.shape}: ${fit.fitted}, under the rule of ${HARM_FIT_RULE}`,
        ...HARM_FIT_BASIS,
      },
      effect: `${derives} A larger exponent lowers the cap when the harm point lies beyond the largest count timed.`,
      test,
    },
  ] as const;
}

/** How npm run probe:parse-cost -- publish-times measured the publish-time charge (#514, #523). */
const PUBLISH_TIME_PROBE = {
  command: 'npm run probe:parse-cost -- publish-times',
  corpus:
    "the publish-time probe's 3 invocations on Node v24.18.0 (V8 13.6): the empty packument; 22 crafted shapes in 64 KiB chunks and surrogate pairs in 1 KiB chunks, each at five doubling sizes up to limit:npm.publishTimeProbedBytes, read by the production reader (src/evidence/npm-publish-times.ts) with its caps lifted on production's clock; the 30 public packuments of PACKUMENTS (scripts/probe-parse-cost/packument.ts), 12,925 to 31,635,244 decoded bytes, by position only; and the research work unit's doubling series, timed in the same invocations so each weight is a ratio of two costs from one machine, Node version and load. Fixture: tests/probe-parse-cost/fixtures/publish-times.json holds every point and the values the probe printed, aggregates only",
  headroom:
    'none: a platform property, not a demand; the reader at the work cap, on a runner HARM_SLOWER_RUNNER times slower, still takes at most a quarter of the evidence deadline (#523, H8)',
  measured: '2026-12-01',
} as const;
/** The work unit's cost the charge is priced against (#523, decision 1 of 2026-12-12). */
const PUBLISH_TIME_UNIT_COST =
  "c, the research work unit's cost a unit at the largest count timed (the slowest run at 1,398,102 units over that count, 0.00067925 ms unrounded, results.workUnit.atLargestMs): measured, not extrapolated, and conservative, since the work unit costs more a unit at larger counts while a parser token's cost is flat across the sizes timed (decided 2026-12-12, #523, decision 1, as recommended; the cost at the work cap would carry the fit 2.40 times past what was timed)";
const PUBLISH_TIME_TEST =
  'src/limits.test.ts > the publish-time charge and probed size recompute from the recorded probe timings';

/**
 * The npm publish-time reader's charge (the Publish-Time Token Charge Amendment, #523): what a read,
 * a parser token and a decoded byte cost in research work units, each in whole sub-units
 * (WORK_SUB_UNITS), and the largest size the probe timed, above which no cost is extrapolated.
 */
function publishTimeCharge() {
  const enforced =
    'The reader keeps one running total of work in sub-units against limit:research.maxWork times WORK_SUB_UNITS; a charge that would pass the cap stops the read with budget and is not added (src/evidence/npm-publish-times.ts).';
  return [
    {
      id: 'npm.publishTimeReadWork',
      value: 6_781_000_000,
      // The register has no sub-unit: the value is millionths of a research work unit.
      unit: 'count',
      protects:
        "Charges each npm publish-time read the slowest recorded read's cost beyond its tokens and bytes, so limit:research.maxWork bounds the reader's CPU on many small packuments as well as on large ones.",
      basis: {
        kind: 'measured',
        ...PUBLISH_TIME_PROBE,
        statistic: `ρ, the cost a read in work units: the largest, over every recorded read (the empty packument, every crafted point and every live packument), of its slowest run ÷ c − limit:npm.publishTimeTokenWork × tokens − limit:npm.publishTimeByteWork × bytes (the weights in units), rounded up to 4 significant figures, where c is ${PUBLISH_TIME_UNIT_COST}. Live packument 26 (22,573 bytes, 4,368 tokens, slowest 6.0136 ms) sets it: 8,853.30 − 1,317.39 − 755.29 = 6,780.62, so 6,781 units, 6,781,000,000 sub-units, 4.606 ms at c. Every recorded read is then covered at its slowest run, as the harm rule takes the slowest. The live envelope e (results.liveCosts.envelopeMs) is set by the four packuments with the fewest tokens, whose slow runs recur in every invocation, while every packument above 1 MB costs close to the crafted token cost a token, so its excess is charged once a read rather than on every token. Decided 2026-12-12 (#523, decision 2, as recommended): ρ from the read alone, r ÷ c = 1,371 units, left those four reads uncovered by up to 3.674 ms each. A probe extended to time small reads many times could lower it; each probe run is Ask first, so that is a follow-up`,
      },
      effect: `Charged when a lookup's request is sent, whatever the response, and when a research-cache hit is parsed. A lookup is refused unsent, with budget and without counting against its request share, unless this charge, one token and one byte still fit what is left of the work cap. ${enforced}`,
      test: PUBLISH_TIME_TEST,
    },
    {
      id: 'npm.publishTimeTokenWork',
      value: 301_600,
      // The register has no sub-unit: the value is millionths of a research work unit.
      unit: 'count',
      protects:
        "Charges each parser token the publish-time reader accepts at its measured CPU cost in research work units, so limit:research.maxWork bounds the reader's CPU without charging a token a whole copied entry.",
      basis: {
        kind: 'measured',
        ...PUBLISH_TIME_PROBE,
        statistic: `A over c: the crafted token cost A, the largest slowest run ÷ tokens of any token-dense crafted point (0.00020482 ms unrounded, results.crafted.tokenMs, set by true literals), over ${PUBLISH_TIME_UNIT_COST}, from unrounded costs: 0.30153, rounded up to 4 significant figures, 0.3016 (results.ratios.tokenCost.largest), so 301,600 sub-units. Before #523 the reader charged a whole unit for each token, about 3.3 times this. Taken at the cost a unit at limit:research.maxWork it would be 0.2651, and at the smallest count timed 0.4536`,
      },
      effect: `Charged for each parser token when the reader accepts it. ${enforced}`,
      test: PUBLISH_TIME_TEST,
    },
    {
      id: 'npm.publishTimeByteWork',
      value: 33_460,
      // The register has no sub-unit: the value is millionths of a research work unit.
      unit: 'count',
      protects:
        "Charges each decoded packument byte at its measured CPU cost beyond its tokens, so a body of costly bytes (escapes, multibyte text) is bounded by limit:research.maxWork as well as by the byte share, and any mix of token-heavy and byte-heavy shapes stays within the cap's CPU.",
      basis: {
        kind: 'measured',
        ...PUBLISH_TIME_PROBE,
        statistic: `B over c: the crafted byte cost B, the largest (slowest run − A × tokens) ÷ bytes over every crafted point, floored at 0 (0.000022725 ms unrounded, results.crafted.byteMs, set by surrogate-pair escapes in 1 KiB chunks), over ${PUBLISH_TIME_UNIT_COST}, from unrounded costs: 0.033457, rounded up to 4 significant figures, 0.03346 (results.ratios.byteCost.largest), so 33,460 sub-units. With the token weight it is a linear envelope of every crafted point, so it bounds a mix of shapes, which a byte share alone would not. Most of it comes from escapes: without the escape shapes the largest cost a byte would be 5.76 times less; an escape-aware charge needs the probe extended, a follow-up (#523, decision 6)`,
      },
      effect: `Charged for each decoded byte when its chunk arrives, before any of the chunk's tokens is parsed, to the work as well as to the byte share. ${enforced}`,
      test: PUBLISH_TIME_TEST,
    },
    {
      id: 'npm.publishTimeProbedBytes',
      value: 97_240_162,
      unit: 'bytes',
      protects:
        "Records the largest packument size up to which the probe timed the publish-time reader on every crafted shape, so the reader's byte share never lets it read where its cost a token and a byte was not measured.",
      basis: {
        kind: 'measured',
        ...PUBLISH_TIME_PROBE,
        statistic:
          "min over the crafted shapes of the largest body each was timed at: 97,240,162 bytes, whitespace. The probe builds each body from whole repeats up to its target size, so most bodies fall short of the top target, 97,241,128 bytes (header.topBytes), by up to 966 bytes. The target is four times the publish-time share's maximum at the defaults when the probe ran, 24,310,282 bytes when the reader charged a whole work unit for each parser token; the probe keeps it (TOP_BYTES in scripts/probe-parse-cost/publish-times.ts) so a re-run times the same sizes. No cost is extrapolated past the smallest shape's body (#523, H7)",
      },
      effect:
        'Not enforced. limit:signals.publishTimes.maxTotalBytesMax is never above it, so the byte share stays inside the sizes the probe timed; extending the probe past it is Ask first.',
      test: PUBLISH_TIME_TEST,
    },
  ] as const;
}

/**
 * An adopter setting (SPEC-limit-register section 5): `value` is its default, today's value, and
 * the bounds name register entries. The config parser reads the setting from its `limits` field
 * and checks it against the register built at the adopter's settings (L12, #384).
 */
function configured<const Id extends string>(
  id: Id,
  value: number,
  unit: LimitUnit,
  setting: Omit<LimitSetting, 'default'>,
  bears: string,
  audit: Required<Omit<Audit, 'note'>>,
  approved: string = L11_APPROVAL,
) {
  return {
    id,
    value,
    unit,
    protects: audit.protects,
    effect: audit.effect,
    basis: { kind: 'config', bears, approved },
    configurable: { ...setting, default: value },
    test: audit.test,
  } as const;
}

/**
 * A Q10 byte share or retained cap (L11, Q10(a), #383): an adopter setting whose default is
 * today's value, under the joint hard maximum `limit:runner.maxEvidenceRetainedBytes`.
 */
function retainedSetting<const Id extends string>(
  id: Id,
  setting: string,
  value: number,
  unit: LimitUnit,
  audit: Audit & { tradeoff: string },
  minimum?: string,
) {
  return configured(
    id,
    value,
    unit,
    {
      setting,
      tradeoff: audit.tradeoff,
      maximum: 'runner.maxEvidenceRetainedBytes',
      joint: true,
      ...(minimum === undefined ? {} : { minimum }),
    },
    "The adopter: a larger value reads or keeps more of that reader's evidence and spends more evidence-phase heap, which lowers limit:packet.bytes. Section 5 admitted the byte shares and retained caps as configuration on 2026-11-27 (L11, Q10(a), #383).",
    {
      protects: audit.protects ?? PENDING_AUDIT,
      effect: audit.effect ?? PENDING_AUDIT,
      test: audit.test ?? PENDING_AUDIT,
    },
  );
}

/** Research shares that scale with the change; each maps to the allocation entry that caps it. */
const SCALED_SHARES = {
  upstream: 'evidence.allocation.upstream',
  advisory: 'evidence.allocation.advisory',
  'signals.malware': 'evidence.allocation.signals.readers.malware',
  'signals.publishTimes': 'evidence.allocation.signals.readers.publishTimes',
  'signals.registry': 'evidence.allocation.signals.readers.registry',
  'signals.metadata': 'evidence.allocation.signals.readers.metadata',
  'signals.upstream': 'evidence.allocation.signals.readers.upstream',
} as const;
type ScaledShare = keyof typeof SCALED_SHARES;
const SHARE_DIMENSIONS = { requests: 'maxRequests', bytes: 'maxTotalBytes' } as const;
type ShareDimension = keyof typeof SHARE_DIMENSIONS;
/** Member-role units every scaled share takes a rate for; signals readers also rate `eligible`. */
const ROLE_UNITS = ['direct', 'transitive', 'added', 'removed'] as const;
type ShareUnit = (typeof ROLE_UNITS)[number] | 'eligible';

const SHARE_FORMULA_TEST =
  'src/budget.test.ts > a share is its base plus each rate times its count, rounded up, under its ceiling';
const SHARE_CEILING_TEST =
  'src/budget.test.ts > shares the fit keeps at their ceilings stay there for any change';
const SHARE_FIT_TEST =
  'src/budget.test.ts > the fitted values give a one-member change a smaller share than R1 #276';
const SHARE_SIZED_TEST =
  'src/budget.test.ts > the upstream byte and PyPI metadata shares grow with uv members up to their ceilings';

/** The B12 demand fit, approved by the user on 2026-11-26 (#370 comment 7197038235). */
const B12_FIT = {
  command: 'npm run measure:demand (MEASURE_SCALE=10)',
  corpus: "this repository's Dependabot PRs at 66a21f8, C10 remeasure (#397)",
  headroom: '1.25× measured demand on every uncensored PR',
  measured: '2026-11-26',
} as const;
const FIT_BASE_STATISTIC =
  '1.25 × the highest measured demand among the one-to-three-member PRs (#123 and #172), rounded up';
const FIT_RATE_STATISTIC =
  'the smallest rate giving every uncensored PR 1.25 × its measured demand, rounded up to the next 0.1; upstream gives direct and transitive the same rate';
const FIT_ZERO_STATISTIC = {
  role: 'the fit sets this rate to 0: every member is direct or transitive, so those rates carry the scaling and added and removed add nothing',
  signals:
    'the fit sets this rate to 0: a signals reader scales with its own eligible members, and malware also with its direct members',
} as const;

type FittedShare = Readonly<{ base: number; rates: Readonly<Partial<Record<ShareUnit, number>>> }>;

/**
 * The B12 fit's request bases and non-zero rates. A fitted share's other rates are 0. Every share
 * and dimension not listed keeps its base at its ceiling with every rate at 0. The advisory and
 * malware rates are sized from request costs instead (`COST_SIZED`).
 */
const FITTED_REQUESTS: Readonly<Partial<Record<ScaledShare, FittedShare>>> = {
  upstream: { base: 9, rates: { direct: 5.9, transitive: 5.9 } },
  advisory: { base: 3, rates: { direct: 3, transitive: 2 } },
  'signals.malware': { base: 2, rates: { direct: 2, eligible: 1 } },
  'signals.publishTimes': { base: 2, rates: { eligible: 1.25 } },
};

type MeasuredBasis = Readonly<{
  command: string;
  corpus: string;
  statistic: string;
  headroom: string;
  measured: string;
}>;

const COSTS_TEST = 'npx vp test run src/evidence/advisory-read.costs.test.ts';
const PER_TARGET =
  'per-target lookup in src/evidence/advisory-read.ts (`query`: OSV for pip reviewed, else `discover` for non-npm targets, then `versioned`)';

/**
 * Advisory and malware rates sized from the unbatched per-target request cost rather than fitted
 * from the corpus, so a change whose batches fail, or are not used, still fits its share. Approved
 * by the user on 2026-11-26 in the B12 thread (#370). An incomplete batch settles nothing, so its
 * targets fall back to these per-target lookups (`settle`, `discoveryBatch`); pip reviewed lookups
 * always go to OSV one target at a time. Actions and pip members are direct.
 */
const COST_SIZED: Readonly<
  Partial<Record<ScaledShare, Partial<Record<ShareUnit, Omit<MeasuredBasis, 'measured'>>>>>
> = {
  advisory: {
    direct: {
      command: COSTS_TEST,
      corpus: `one Actions update (base and head) in the costs test, read through the ${PER_TARGET}, whose discovery reads base and head share; S1's Group capacity statement`,
      statistic:
        'an Actions reviewed lookup takes 3 requests per update: one stored-name discovery, then a versioned query for each of base and head',
      headroom: 'none beyond the per-update cost',
    },
    transitive: {
      command: COSTS_TEST,
      corpus: `one npm and one pip update (base and head) in the costs test, read through the ${PER_TARGET}`,
      statistic:
        'an unbatched npm or pip reviewed lookup takes 2 requests per member: one versioned GitHub query or one OSV query for each of base and head',
      headroom: 'none beyond the per-member cost; a paged response takes more',
    },
  },
  'signals.malware': {
    direct: {
      command: COSTS_TEST,
      corpus: `one Actions update in the costs test, read through the ${PER_TARGET}, which reads the proposed side only; Actions malware is never batched`,
      statistic:
        'an Actions or pip malware lookup takes 2 requests: one stored-name discovery, then the versioned query',
      headroom: 'none beyond the per-member cost; the eligible rate adds to it',
    },
    eligible: {
      command: COSTS_TEST,
      corpus: `one npm update in the costs test, read through the ${PER_TARGET}, which reads the proposed side only`,
      statistic:
        'an unbatched npm malware lookup takes 1 request per member: the versioned query for the proposed side; the direct rate covers the second request of an Actions or pip lookup',
      headroom: 'none beyond the per-member cost; a paged response takes more',
    },
  },
};

/** The #462 measurement of four real uv changes, which sized the #467 values. */
const UV_MEASURE = {
  command: 'npm run measure:demand (MEASURE_SCALE=10, with research.maxJsonEntries scaled)',
  corpus:
    "four uv Dependabot PRs with 29–34 uv members each, from one of the maintainer's own projects (#462 measurement comment); approved by the maintainer on 2026-11-27, #467",
  measured: '2026-11-27',
} as const;
/** PyPI metadata reads one uv member makes, base and head (src/evidence/upstream.ts:839-842). */
const METADATA_READS_PER_MEMBER = 2;
const METADATA_READS_TEST =
  'src/research.test.ts > a one-member uv change makes exactly the metadata request base of PyPI reads';
const UV_ZERO = {
  role: {
    statistic: FIT_ZERO_STATISTIC.role,
    headroom: 'none: this rate adds nothing',
  },
  signals: {
    statistic:
      'the rate is 0: the PyPI metadata reader scales with its eligible (uv) members alone',
    headroom: 'none: this rate adds nothing',
  },
} as const;

type SizedValue = Readonly<{ value: number; basis: Omit<MeasuredBasis, keyof typeof UV_MEASURE> }>;
/** A sized base is derived from other entries, or structural with no inputs. */
type SizedBase = Readonly<{
  inputs: readonly string[];
  formula: (...values: number[]) => number;
  description: string;
  structuralTest?: string;
}>;
type SizedShare = Readonly<{
  base: SizedBase;
  rates: Readonly<Partial<Record<ShareUnit, SizedValue>>>;
  zero: Omit<MeasuredBasis, keyof typeof UV_MEASURE>;
}>;

/**
 * Share dimensions sized for uv changes from the #462 measurement, approved by the maintainer on
 * 2026-11-27 (#467). A sized dimension's other rates are 0. Its ceiling is the allocation entry.
 */
const UV_SIZED: Readonly<Partial<Record<`${ScaledShare}.${ShareDimension}`, SizedShare>>> = {
  'upstream.bytes': {
    base: {
      inputs: ['research.maxTagDepth', 'evidence.envelope.maxResponseBytes'],
      formula: (depth, response) => (1 + UPSTREAM_TAG_CANDIDATES * (depth + 4)) * response,
      description:
        "The most GitHub reads one member's target-release stage can make, each a full response: 1 repository read, then for each of the 2 candidate tags (src/evidence/upstream-github.ts:508) 1 ref, up to limit:research.maxTagDepth annotated-tag reads, 1 contents, 1 release, and 1 recheck ref (src/evidence/upstream-github.ts:252-296). With the register's tag depth that is 29 reads × limit:evidence.envelope.maxResponseBytes, about 29 MiB, so a one-member change can always finish its release stage. It covers those GitHub reads only. A member's base and head metadata reads (src/evidence/upstream.ts:839-842) are charged to the shared PyPI metadata reader for uv, but to this share for npm on a collection-cache miss, or for uv when the metadata reader failed to open. Approved by the maintainer on 2026-11-27, #467.",
    },
    rates: Object.fromEntries(
      (['direct', 'transitive'] as const).map((unit) => [
        unit,
        {
          value: 750_000,
          basis: {
            statistic:
              'about 0.6 MB of upstream reads per uv member: 17.9–19.9 MB over 29–34 members; 1.25 × 600,000 = 750,000. Direct and transitive take the same rate, the members the upstream request share rates',
            headroom: '1.25× the measured per-member demand, the margin the fitted shares carry',
          },
        },
      ]),
    ),
    zero: UV_ZERO.role,
  },
  'signals.metadata.requests': {
    base: {
      inputs: [],
      formula: () => METADATA_READS_PER_MEMBER,
      description:
        "The PyPI reads one uv member makes: its base and head metadata reads (src/evidence/upstream.ts:839-842), which the signals stage shares through the run's cache, so a one-member change can always finish its metadata reads, the rule the upstream byte base uses (#467). A change with no uv members makes none. Approved by the maintainer on 2026-11-27 (L11, #383).",
      structuralTest: METADATA_READS_TEST,
    },
    rates: {
      eligible: {
        value: 2.5,
        basis: {
          statistic:
            'about 1.94 PyPI requests per uv member: 56–66 requests over 29–34 members; 1.25 × 1.94 = 2.425, rounded up to the next 0.1',
          headroom: '1.25× the measured per-member demand',
        },
      },
    },
    zero: UV_ZERO.signals,
  },
  'signals.metadata.bytes': {
    base: {
      inputs: ['evidence.envelope.maxResponseBytes'],
      formula: (response) => METADATA_READS_PER_MEMBER * response,
      description:
        "The bytes of one uv member's PyPI reads, its base and head metadata reads (src/evidence/upstream.ts:839-842), each a full response at limit:evidence.envelope.maxResponseBytes: 2 × 1,048,576 = 2,097,152, so a one-member change can always finish its metadata reads, the rule the upstream byte base uses (#467). Approved by the maintainer on 2026-11-27 (L11, #383).",
    },
    rates: {
      eligible: {
        value: 70_000,
        basis: {
          statistic:
            'about 54 KB of PyPI metadata per uv member: 1.43–1.84 MB over 29–34 members; 1.25 × 54,000 = 67,500, rounded up to 70,000',
          headroom: '1.25× the measured per-member demand',
        },
      },
    },
    zero: UV_ZERO.signals,
  },
};

type FittedAudit = Readonly<{ protects: string; effect: string; test: string }>;

/** A value fitted to the B12 demand corpus, or sized with it; `basis` says how this one was. */
function fitted<const Id extends string>(
  id: Id,
  value: number,
  unit: LimitUnit,
  basis: string | MeasuredBasis,
  audit: FittedAudit,
) {
  return {
    id,
    value,
    unit,
    protects: audit.protects,
    effect: audit.effect,
    basis:
      typeof basis === 'string'
        ? ({ kind: 'measured', ...B12_FIT, statistic: basis } as const)
        : ({ kind: 'measured', ...basis } as const),
    test: audit.test,
  } as const;
}

/**
 * The publish-time eligible rate's refit, approved by the maintainer on 2026-11-30 (#480). It
 * replaces the B12 fit's 1.2 for this one rate; the share's base and ceiling keep their B12 basis.
 */
const PUBLISH_TIMES_ELIGIBLE_FIT: MeasuredBasis = {
  command: 'npm run measure:demand (MEASURE_SCALE=10)',
  corpus:
    "this repository's Dependabot PRs, the #397 sixth demand run at candidate d6ec7866879346328a76968ddc0a2a0af4672cc8, 14 uncensored PRs",
  statistic:
    'the smallest rate giving every uncensored PR 1.25 × its measured demand: demand was about one publish-time request per eligible member, at most 152 requests; the B12 rate of 1.2 gave 9 of the 14 PRs only 1.22 to 1.24 × their demand, and 1.25 gives all 14 at least 1.25 ×. Approved by the maintainer on 2026-11-30 (#480)',
  headroom: B12_FIT.headroom,
  measured: '2026-11-30',
};

/** Why a fitted share's rate has its value: its request cost, the measured rate, or why it is 0. */
function rateBasis(share: ScaledShare, unit: ShareUnit, rate: number): string | MeasuredBasis {
  const cost = COST_SIZED[share]?.[unit];
  if (cost) return { ...cost, measured: B12_FIT.measured };
  if (share === 'signals.publishTimes' && unit === 'eligible') return PUBLISH_TIMES_ELIGIBLE_FIT;
  if (rate > 0) return FIT_RATE_STATISTIC;
  return share.startsWith('signals.') ? FIT_ZERO_STATISTIC.signals : FIT_ZERO_STATISTIC.role;
}

const rateAudit = (share: ScaledShare, dimension: ShareDimension, unit: ShareUnit) => ({
  protects:
    share === 'upstream' && dimension === 'requests'
      ? `Grows the upstream requests share, which holds optional lookups, with each ${unit} member, so a larger change gets more optional context and a small one spends less quota on it.`
      : `Grows the ${share} ${dimension} share with each ${unit} member, so a larger change gets more and a small one fails faster.`,
  effect:
    'Adds rate times the count to the share, rounded up and capped at the ceiling; zero leaves the share at its base.',
});

/** A sized base as its register entry: always derived. */
function sizedBase<const Id extends string>(
  id: Id,
  base: SizedBase,
  unit: LimitUnit,
  audit: FittedAudit,
): LimitDefinition & { id: Id } {
  const entry = derived(id, unit, base.inputs, base.formula, base.description, audit);
  return base.structuralTest === undefined
    ? entry
    : { ...entry, basis: { ...entry.basis, structuralTest: base.structuralTest } };
}

/** A scaled share's base or rate entry for one dimension. */
type ShareEntry<S extends ScaledShare, D extends ShareDimension> = LimitDefinition & {
  id: `research.share.${S}.${D}.base` | `research.share.${S}.${D}.rate.${ShareUnit}`;
};

/** A #467 sized dimension's base and rate entries: a derived base and `measured` rates citing #462. */
function sizedShareEntries<const S extends ScaledShare, const D extends ShareDimension>(
  share: S,
  dimension: D,
  sized: SizedShare,
  unit: LimitUnit,
  units: readonly ShareUnit[],
): ShareEntry<S, D>[] {
  const baseId = `research.share.${share}.${dimension}.base` as `research.share.${S}.${D}.base`;
  const baseAudit = {
    protects:
      'Sets the share a change of no counted members gets, before any per-member rate is added.',
    effect:
      'The computed share starts here; each rate adds to it, rounded up and capped at the ceiling.',
    test: SHARE_SIZED_TEST,
  };
  const base: ShareEntry<S, D> = sizedBase(baseId, sized.base, unit, baseAudit);
  const rates = units.map((rateUnit) => {
    const id =
      `research.share.${share}.${dimension}.rate.${rateUnit}` as `research.share.${S}.${D}.rate.${ShareUnit}`;
    const rate = sized.rates[rateUnit];
    return fitted(
      id,
      rate?.value ?? 0,
      unit,
      { ...UV_MEASURE, ...(rate?.basis ?? sized.zero) },
      {
        ...rateAudit(share, dimension, rateUnit),
        test: rate ? SHARE_SIZED_TEST : SHARE_FORMULA_TEST,
      },
    );
  });
  return [base, ...rates];
}

/** One scaled share's base and rate entries for one dimension; its ceiling is the allocation entry. */
function scaledShareEntries<const S extends ScaledShare, const D extends ShareDimension>(
  share: S,
  dimension: D,
): ShareEntry<S, D>[] {
  const ceiling = `${SCALED_SHARES[share]}.${SHARE_DIMENSIONS[dimension]}`;
  const unit: LimitUnit = dimension === 'bytes' ? 'bytes' : 'count';
  const units: readonly ShareUnit[] = share.startsWith('signals.')
    ? [...ROLE_UNITS, 'eligible']
    : ROLE_UNITS;
  const baseId = `research.share.${share}.${dimension}.base` as `research.share.${S}.${D}.base`;
  const sized = UV_SIZED[`${share}.${dimension}`];
  if (sized) return sizedShareEntries(share, dimension, sized, unit, units);
  const fit = dimension === 'requests' ? FITTED_REQUESTS[share] : undefined;
  const baseAudit = {
    protects:
      'Sets the share a change of no counted members gets, before any per-member rate is added.',
    effect: fit
      ? 'The computed share starts here; each rate adds to it, rounded up and capped at the ceiling.'
      : 'The computed share starts here; the dimension has no rates, so it equals the ceiling.',
    test: fit ? SHARE_FIT_TEST : SHARE_CEILING_TEST,
  };
  const base = fit
    ? fitted(baseId, fit.base, unit, FIT_BASE_STATISTIC, baseAudit)
    : derived(
        baseId,
        unit,
        [ceiling],
        copy,
        `The B12 fit (approved 2026-11-26, #370) keeps the ${share} ${dimension} share at its ceiling.`,
        baseAudit,
      );
  // A dimension the fit keeps at its ceiling has no rate entries: its base already equals the
  // ceiling, so every rate would be 0 (L11, approved by the maintainer on 2026-11-27, #383).
  if (!fit) return [base];
  const rates = units.map((rateUnit) => {
    const id =
      `research.share.${share}.${dimension}.rate.${rateUnit}` as `research.share.${S}.${D}.rate.${ShareUnit}`;
    const rate = fit.rates[rateUnit] ?? 0;
    const audit = {
      ...rateAudit(share, dimension, rateUnit),
      test: rate > 0 ? SHARE_FIT_TEST : SHARE_FORMULA_TEST,
    };
    return fitted(id, rate, unit, rateBasis(share, rateUnit, rate), audit);
  });
  return [base, ...rates];
}

/** Base and rate entries for every scaled research share and dimension. */
function allScaledShareEntries() {
  return (Object.keys(SCALED_SHARES) as ScaledShare[]).flatMap((share) =>
    (Object.keys(SHARE_DIMENSIONS) as ShareDimension[]).flatMap((dimension) =>
      scaledShareEntries(share, dimension),
    ),
  );
}

/**
 * The evidence the readers keep in the evidence phase (Q10, #383): the twelve byte shares and
 * retained caps Q10 makes configuration, the research readers' retained cap, and the trusted
 * config. The publish-time byte share left the list on 2026-11-29 (#480): its reader keeps only
 * the times it asked for and bypasses the research cache, so it holds none of the bytes it reads.
 */
export const Q10_RETAINED_INPUTS = [
  'evidence.allocation.transport.snapshot.maxTotalBytes',
  'evidence.allocation.session.maxTotalBytes',
  'evidence.allocation.registry.maxTotalBytes',
  'evidence.allocation.advisory.maxTotalBytes',
  'evidence.allocation.signals.readers.malware.maxTotalBytes',
  'evidence.allocation.signals.readers.registry.maxTotalBytes',
  'evidence.allocation.signals.readers.upstream.maxTotalBytes',
  'w2.session.maxRetainedBytes',
  'w2.npm.maxRetainedBytes',
  'w2.actions.maxRetainedBytes',
  'w2.uv.maxRetainedBytes',
  'w2.graph.maxRetainedBytes',
  'research.maxRetainedBytes',
  'config.maxBytes',
] as const;

/**
 * The attempts one upstream member records outside the range scan, at most: 2 metadata reads and
 * the metadata fallback record, 2 release tags, the comparison, its dropped file list
 * (#472) and its final recheck, and 3 changelog paths. Pinned by the structural test named on
 * research.maxAttempts.
 */
export const UPSTREAM_FIXED_ATTEMPTS = 11;

/**
 * The parts of a signal excerpt around untrusted registry text, in UTF-16 code units, pinned by
 * the structural tests named on the entries that use them. A deprecation excerpt is
 * JSON.stringify of {deprecated: {marker: 'deprecated', reason}}: 50 units around the reason (the
 * PyPI yank marker is shorter), and a cut reason ends with the 19-unit marker. A publisher excerpt
 * is JSON.stringify of {level: 'registry_reported', maintainers: {kind: 'known', value: names}}:
 * 71 units around the names, and each name takes at least 4 (a one-character name, its quotes and
 * its comma), the last one 3.
 */
export const SIGNAL_EXCERPT = Object.freeze({
  reasonWrapperCodeUnits: 50,
  reasonMarker: ' [reason truncated]',
  maintainersWrapperCodeUnits: 71,
  maintainerCodeUnits: 4,
});

/**
 * The snapshot reads made before any excerpt blob in the shallowest layout: repository, commit,
 * root listing, .github listing, config blob, Dependabot blob, and one source-root listing.
 * Pinned by the structural test named on context.maxSourceCandidates.
 */
export const SNAPSHOT_FIXED_READS = 7;
/**
 * The GitHub reads the session spends on workflows (src/github-read.ts). Every session makes
 * `fixed` reads whatever it collects: the pull request, the compare page that completes it, and
 * the dependency graph comparison, besides the file-list pages. The first workflow on a side reads
 * the commit, the root, .github and workflows trees and the blob; the session keeps commits and
 * trees by sha (L11 exit D6(a)), so each later workflow on that side reads only its blob. Pinned by
 * the structural test named on limit:w2.actions.maxWorkflowsMax.
 */
export const WORKFLOW_SESSION_READS = Object.freeze({ fixed: 3, firstPerSide: 5, laterPerSide: 1 });
/**
 * The expansion series npm run measure:heap -- expansion measured on 2026-11-29 (L11 exit D1(b)):
 * the largest-expansion shape at 64 to 576 changes, with each packet's change count, the
 * relationship limits it reached and its expansion heap. limit:runner.unitExpansionHeapBytesPerLimit
 * and limit:runner.unitExpansionHeapBytesPerChange are expansionHeapFit of it, and
 * limit:runner.unitExpansionMaxChanges its largest change count; src/limits.test.ts recomputes them.
 */
export const EXPANSION_HEAP_SERIES: readonly ExpansionHeapPoint[] = Object.freeze([
  { changes: 64, limits: 1740, heapBytes: 34_896_245 },
  { changes: 128, limits: 7080, heapBytes: 93_576_959 },
  { changes: 128, limits: 7564, heapBytes: 105_722_762 },
  { changes: 192, limits: 16_020, heapBytes: 177_423_497 },
  { changes: 256, limits: 28_560, heapBytes: 284_338_707 },
  { changes: 320, limits: 44_700, heapBytes: 418_516_893 },
  { changes: 448, limits: 87_780, heapBytes: 755_030_704 },
  { changes: 576, limits: 145_260, heapBytes: 1_197_450_692 },
  { changes: 256, limits: 32_512, heapBytes: 330_171_836 },
  { changes: 384, limits: 73_344, heapBytes: 687_711_975 },
  { changes: 576, limits: 165_312, heapBytes: 1_412_008_718 },
]);

/**
 * The analysis time series npm run measure:analysis-time measured on 2026-11-29 (L11, D1(b) time
 * maximum): per shape and change count, the three timed `assessAndRender` runs in ms. The
 * structural shape costs more at the largest count, so limit:runner.analysisMsPerChange,
 * limit:runner.analysisCountChanges and limit:runner.analysisExponentChanges are harmFit of it;
 * src/limits.test.ts recomputes them.
 */
export const ANALYSIS_TIME_SERIES = Object.freeze({
  structural: [
    { changes: 128, ms: [1709, 1642, 1897] },
    { changes: 196, ms: [3286, 2813, 3025] },
    { changes: 256, ms: [5502, 5571, 6607] },
    { changes: 384, ms: [10_877, 10_883, 10_681] },
    { changes: 576, ms: [25_615, 28_043, 30_476] },
  ],
  expansion: [
    { changes: 128, ms: [1653, 1653, 1816] },
    { changes: 192, ms: [2739, 2908, 3061] },
    { changes: 256, ms: [5587, 6117, 5435] },
    { changes: 543, ms: [22_873, 25_649, 25_608] },
    { changes: 576, ms: [28_542, 25_476, 26_073] },
  ],
} as const);

/**
 * The smallest source and reachability verdict records T4 accepts (src/schema.ts source and
 * reachabilityVerdict): one-character ids, the shortest kind, ecosystem, status, outcome and
 * reason that validate together. src/schema.test.ts pins that a packet carrying each validates.
 */
export const SMALLEST_SOURCE = Object.freeze({
  id: 'a',
  kind: 'file',
  ecosystems: ['uv'],
  memberIds: [],
  status: 'unavailable',
  reasons: ['budget'],
  provenance: { kind: 'unavailable' },
});
export const SMALLEST_VERDICT = Object.freeze({
  ecosystem: 'uv',
  side: 'base',
  sourceId: 'a',
  anchorId: 'a',
  memberId: 'a',
  outcome: 'unreachable',
  reasons: [],
});
/** A context fact (src/schema.ts context) with its path and excerpt empty, as T4 serializes it. */
export const FACT_SKELETON = Object.freeze({
  kind: 'package-usage',
  path: '',
  excerpt: '',
  excerptTruncated: false,
});
/**
 * The most bytes JSON can write for one UTF-16 code unit, a \uXXXX escape: an upper bound on the
 * serialized size of any excerpt character, whatever the encoder escapes.
 */
export const JSON_ESCAPE_BYTES = 6;

/** The corpus of the three entries npm run measure:heap -- expansion measured (L11 exit D1(b)). */
const EXPANSION_SERIES_CORPUS =
  "the largest-expansion shape (tests/parity/heap-shapes.ts) on the large-inventory scenario at 60 npm members and the scenario's 4 other changes, its records repeated 1, 2, 3, 4, 5, 7 and 9 times under fresh ids, so 64, 128, 192, 256, 320, 448 and 576 changes, and the single largest-expansion packet of tests/parity/expansion-packet.ts (124 npm members and 4 others, 128 changes, 4,208,307 bytes), bisected by the same measure.ts in a separate invocation on the same day, which npm run measure:heap -- expansion now runs with the series; and the all-npm structural shape (structuralShape in tests/parity/heap-shapes.ts: the scenario's npm additions, actions change and uv change dropped with the records that name them, so every change is eligible and the relationship limits reach maxRelationshipLimits) at 128 members twice, 192 twice and 192 three times (256, 384 and 576 changes), each bisected 3 times from a bracket around its guess with the batch identity hashed once per run, the largest kept (L11 exit D1(b) review, S1): in each, about half the npm transitive updates of each packet made direct anchors and the rest each proving a path from one in its own lockfile, every anchor scope verdict failed for all ten reasons, every evidence entry partial for all ten reasons and every change id padded to limit:packet.idCodeUnits with a three-byte character, through validation, revalidation, analysis with a stub model (one call per limit:analysis.maxUnits units) and render, with the change cap at the packet's count, the finding cap at its findings and the call cap at two a change; and the large plain packet (93 members, 1,627,550 bytes) and the same repeated 4 times (6,520,373 bytes) for the plain rate; on Node 24.22.3 (V8 13.6) with a 1 MiB semi space. The largest-expansion packets of 448 and 576 changes end with a render-size gap: the brief, built in full, passes the comment and step-summary caps, as it would in a run; the structural packets do not";
/** Each series packet's figures, which the three entries share. */
const EXPANSION_SERIES_POINTS =
  'Per packet, the smallest --max-old-space-size at which it completes, less that of the large plain packet (38 MiB), plus the bisection resolution (1 MiB up to 256 changes; above, 1/256 of the guess as a power of two MiB), less the growth in packet bytes at the plain rate measured in the same run (13.07): 64 changes: 1,740 limits, 2,728,062 bytes, 84 MiB, 34,896,245 heap bytes; 128 changes: 7,080 limits, 5,458,234 bytes, 174 MiB, 93,576,959 heap bytes; 128 changes: 7,564 limits, 4,208,307 bytes, 170 MiB, 105,722,762 heap bytes; 192 changes: 16,020 limits, 8,188,406 bytes, 288 MiB, 177,423,497 heap bytes; 256 changes: 28,560 limits, 10,918,578 bytes, 424 MiB, 284,338,707 heap bytes; 320 changes: 44,700 limits, 13,648,750 bytes, 585 MiB to 2 MiB, 418,516,893 heap bytes; 448 changes: 87,780 limits, 19,109,094 bytes, 974 MiB to 2 MiB, 755,030,704 heap bytes; 576 changes: 145,260 limits, 24,569,438 bytes, 1,462 MiB to 4 MiB, 1,197,450,692 heap bytes; structural 256 changes: 32,512 limits, 8,296,365 bytes, 435 MiB (435, 435 and 435), 330,171,836 heap bytes; structural 384 changes: 73,344 limits, 8,699,361 bytes, 780 MiB to 2 MiB (780, 780 and 780), 687,711,975 heap bytes; structural 576 changes: 165,312 limits, 13,052,259 bytes, 1,523 MiB to 4 MiB (1,523, 1,519 and 1,519), 1,412,008,718 heap bytes';
const EXPANSION_SERIES_HEADROOM =
  'none: a platform property, not a demand. limit:runner.unitExpansionHeapBytes charges the structural maximum of relationship limits, above what each measured packet reached, and the bisection resolution is added, so the bound is above every measured packet';
/** The three measured entries of the analysis time fit share their command and corpus. */
const ANALYSIS_TIME_BASIS = {
  kind: 'measured',
  command: 'npm run measure:analysis-time',
  corpus:
    "two packet shapes (tests/parity/heap-shapes.ts) on the large-inventory scenario: the structural shape, every change an npm transitive update rooted on both sides, the scenario's npm additions, actions change and uv change dropped with the records that name them, ⌈(n − 1) ÷ 2⌉ + 1 of them made direct anchors and the rest each proving a path from one, so the relationship limits reach the structural maximum, at 128, 196, 256, 384 and 576 changes (128 and 196 members once, 128 twice, 192 twice and three times); and the largest-expansion shape with the scenario's four other changes at 128, 192, 256, 543 and 576 (124 and 188 members once, 124 twice, 177 and 188 three times); every anchor scope verdict failed and every evidence entry partial for all ten reasons, every change id padded to limit:packet.idCodeUnits; each through validation, revalidation, analysis with a stub model, every unit analysed, and render (scripts/measure-heap/measure.ts), after a warm-up, with the batch identity hashed once per run; on Node 24.22.3 (V8 13.6) with a 1 MiB semi space, 4 cores, one process at a time. The expansion packets of 543 and 576 changes end with a render-size gap; the structural ones do not",
  headroom:
    'none: a platform property, not a demand; limit:packet.changesTimeMax applies the allowance of #467 for a runner 10 times slower',
  measured: '2026-11-29',
} as const;
/** The per-shape slowest runs, which the three entries state. */
const ANALYSIS_TIME_POINTS =
  'the slowest of 3 runs of the assessAndRender stage: structural 1,897 ms at 128 changes, 3,286 at 196, 6,607 at 256, 10,883 at 384 and 30,476 at 576; expansion 1,816 at 128, 3,061 at 192, 6,117 at 256, 25,649 at 543 and 28,542 at 576. Each shape is fitted under the rule of the harm fits (harmFit in scripts/probe-parse-cost/core.ts): the per-change cost at the largest count rounded up to 4 significant figures and the exponent, the least-squares slope of log time on log count over the series, rounded up to 2 decimals and to at least 1, and the shape whose time maximum is the smaller is kept: the structural shape, 52.91 ms and 1.83, whose uncapped curve reaches 774, against the expansion shape, 49.56 ms and 1.89, 794. Before the batch identity was hashed once per run the largest-expansion shape took about 6 times as long (14,332 ms at 160 changes, 43,300 at 256)';
/** The 2026-11-29 decision on the analysis time of the change count. */
const L11_D1B_TIME_APPROVAL =
  'Approved by the maintainer on 2026-11-29 (L11, D1(b): speed up batches, then the full analysis time on a runner 10 times slower, #383)';
/** The L11 exit decision D1(b), approved on 2026-11-29. */
const L11_D1B_APPROVAL = 'Approved by the maintainer on 2026-11-29 (L11 exit D1(b), #383)';

export const DEFINITIONS = [
  {
    id: 'packet.bytes',
    unit: 'bytes',
    protects:
      'An untrusted review packet of unbounded size would make validation and the analysis projection unbounded in memory and CPU; the serialized size is measured and rejected above the cap.',
    effect:
      'The whole packet is rejected with category budget on field packet, and no partial packet is returned. Optional evidence is dropped first so the assembled packet can fit.',
    basis: {
      kind: 'derived',
      inputs: [
        'runner.heapBytes',
        'analysis.replyHeapBytes',
        'runner.unitExpansionHeapBytes',
        'runner.heapBytesPerPacketByte',
        'runner.evidenceRetainedHeapBytes',
        'evidence.readsInFlight',
        'evidence.envelope.maxResponseBytes',
        'runner.heapBytesPerEvidenceByte',
        'runner.evidenceHeapBytesPerPacketByte',
      ],
      formula: packetBytesFor,
      description:
        'The largest packet whose heap fits in both phases, the smaller of two values. Analysis: (limit:runner.heapBytes − limit:analysis.replyHeapBytes − limit:runner.unitExpansionHeapBytes) ÷ limit:runner.heapBytesPerPacketByte; the concurrent model replies and the decision-unit expansion at its structural maximum come off first, and the snapshot tree, research cache and npm inventory are released before analysis (src/pipeline.ts), so no evidence state is held beside them. Evidence: (limit:runner.heapBytes − limit:runner.evidenceRetainedHeapBytes − limit:evidence.readsInFlight × limit:evidence.envelope.maxResponseBytes × limit:runner.heapBytesPerEvidenceByte) ÷ limit:runner.evidenceHeapBytesPerPacketByte; the evidence the readers keep at the Q10 settings and the responses in flight at their parse peak come off first. Each is rounded down. The packet is never sent to the model whole, so runner heap is its only real limit. Approved by the maintainer on 2026-11-27 (L11, #383); the expansion, the released state and the evidence-phase bound on 2026-11-28.',
    },
    test: 'src/schema.test.ts > enforces the exact serialized packet budget including multibyte text',
  },
  {
    id: 'packet.floorBytes',
    unit: 'bytes',
    protects:
      'States the largest packet a valid change set at limit:packet.changes changes needs with no optional evidence, so an adopter setting that spends heap can never take limit:packet.bytes below what any review at the change cap needs.',
    effect:
      "Not enforced at run time. check:limits rejects a register whose limit:packet.bytes falls below it at the defaults or with any setting at its hard maximum, and each heap-spending setting's hard maximum is the largest value at which limit:packet.bytes stays at or above it; the config parser applies the same check at the adopter's settings and rejects a file that breaks it with category limits (src/config.ts, L12, #384).",
    basis: {
      kind: 'derived',
      inputs: [
        'packet.changes',
        'packet.listEntries',
        'packet.idCodeUnits',
        'packet.identityBytes',
      ],
      formula: (changes, listEntries, idCodeUnits, identityBytes) =>
        floorBytes(changes, { listEntries, idCodeUnits, identityBytes }),
      description:
        "The serialized bytes of the largest required-only packet T4 accepts with limit:packet.changes changes (floorPacket and floorBytes in src/limits.ts), so any valid PR at the change cap fits. Each change is an update with both sides and only its required evidence categories, each unavailable for all ten reasons, and an npm or uv change carries its upstream disposition; each side has its own base or head file source; every id, name, path, version, marker and identity sits at limit:packet.idCodeUnits or limit:packet.identityBytes in the characters that serialize longest (three-byte text under the code-unit cap, an escaped quote elsewhere); the binding's strings sit at their caps and its numbers at the largest safe integer; context is disabled; there is no finding, relationship or reachability verdict. The floor is the largest of the three ecosystem shapes, and uv binds: its extras and groups at limit:packet.listEntries each make it about 20.9 MB at the change cap, against about 5.3 MB for npm and 4.2 MB for Actions. The proposal's estimate of 1 to 10 MB was not part of the definition. Below the floor some valid change at the change cap cannot produce its packet, so it is a structural floor, not demand. A heap-spending setting's hard maximum is the largest value at which limit:packet.bytes stays at or above it (SPEC-limit-register section 5). Approved by the maintainer on 2026-11-28 (L11, A1, #383).",
      structuralTest:
        'src/schema.test.ts > the packet floor is the largest required-only packet T4 accepts',
    },
    test: 'src/limits.test.ts > no heap setting at its hard maximum takes packet.bytes below its floor',
  },
  {
    id: 'runner.heapBytesPerPacketByte',
    value: 19,
    unit: 'bytes',
    protects:
      'States how much heap a serialized packet byte costs at peak, through validation, revalidation, the analysis projection and render, on the densest valid packet shape, so limit:packet.bytes can be sized from runner heap.',
    basis: {
      kind: 'measured',
      command: 'npm run measure:heap',
      corpus:
        'the invented large-inventory npm packet (93 members plus 2 same-named nested copies) in its value-dense shape, every 64-hex id shortened to the shortest distinct hex string (731,507 bytes), and the same packet with its member records repeated 4 times (2,939,271 bytes), on Node 24.22.3 (V8 13.6) with a 1 MiB semi space. The plain shape, with 64-hex ids, gives 15.71 in the same run (1,043,616 to 4,179,981 bytes, 31 to 78 MiB)',
      statistic:
        'the growth in the smallest --max-old-space-size at which validation, revalidation, analysis with a stub model and render complete (29 MiB to 68 MiB), plus 1 MiB of bisection resolution, divided by the growth in serialized packet bytes (2,207,764): 18.998, rounded up to 19.00. The larger of the two shapes is kept. The sampled peak heapUsed is not used: it moves with garbage-collection timing',
      headroom:
        'none: a platform property, not a demand; the added 1 MiB makes it an upper bound, and the margin lies in limit:analysis.replyHeapBytes, which assumes every reply in flight is a hostile body of the full reply cap',
      measured: '2026-11-28',
    },
    effect:
      'Not enforced. limit:packet.bytes divides the heap left beside the model replies and the unit expansion by it; a larger value lowers the packet cap.',
    test: 'src/limits.test.ts > the heap inputs of packet.bytes keep their sources and formula',
  },
  {
    id: 'runner.unitExpansionHeapBytesPerLimit',
    value: 7258,
    unit: 'bytes',
    protects:
      'States the heap one relationship limit of the decision-unit expansion costs (src/units.ts excludeAnchor writes one per excluded anchor and side, and the analysis projection, batches and render carry it), so limit:runner.unitExpansionHeapBytes can follow the change setting.',
    basis: {
      kind: 'measured',
      command: 'npm run measure:heap -- expansion',
      corpus: EXPANSION_SERIES_CORPUS,
      statistic: `${EXPANSION_SERIES_POINTS}. The rate is the least-squares fit of the heap on the relationship limits and the change count, through the origin, over the 11 packets of both shapes, rounded up to a whole byte (expansionHeapFit in src/limits.ts); over the 8 largest-expansion packets alone it was 6,804 (2026-11-29)`,
      headroom: EXPANSION_SERIES_HEADROOM,
      measured: '2026-11-29',
    },
    effect:
      'Not enforced. limit:runner.unitExpansionHeapBytes multiplies the structural maximum of relationship limits by it; a larger value lowers limit:packet.bytes and limit:packet.changesMax.',
    test: 'src/limits.test.ts > the unit expansion heap is the measured series bound at the change setting',
  },
  {
    id: 'runner.unitExpansionHeapBytesPerChange',
    value: 404_639,
    unit: 'bytes',
    protects:
      "States the heap the decision-unit expansion costs per change beside its relationship limits (each change's members, coverage limits and unit strings), so limit:runner.unitExpansionHeapBytes bounds every measured packet.",
    basis: {
      kind: 'measured',
      command: 'npm run measure:heap -- expansion',
      corpus: EXPANSION_SERIES_CORPUS,
      statistic: `${EXPANSION_SERIES_POINTS}. With limit:runner.unitExpansionHeapBytesPerLimit fixed, the rate is the largest per-change remainder over the 11 packets of both shapes, (heap − rate per limit × limits) ÷ changes, rounded up (expansionHeapFit in src/limits.ts), so the bound is at or above every packet; the tightest is the structural packet of 384 changes, which sets the rate and which the bound passes by 153 bytes; the other structural packets sit 1.5% and 2.8% below it, the single largest-expansion packet 0.9% and the largest-expansion series 7% to 9.4%. Over the 8 largest-expansion packets alone it was 423,886 (2026-11-29)`,
      headroom: EXPANSION_SERIES_HEADROOM,
      measured: '2026-11-29',
    },
    effect:
      'Not enforced. limit:runner.unitExpansionHeapBytes adds it per change; a larger value lowers limit:packet.bytes and limit:packet.changesMax.',
    test: 'src/limits.test.ts > the unit expansion heap is the measured series bound at the change setting',
  },
  {
    id: 'runner.unitExpansionMaxChanges',
    value: 576,
    unit: 'count',
    protects:
      'Records the largest change count the expansion series measured, so limit:packet.changesMax never extrapolates the measured expansion heap beyond it.',
    basis: {
      kind: 'measured',
      command: 'npm run measure:heap -- expansion',
      corpus: EXPANSION_SERIES_CORPUS,
      statistic:
        'the change count of the largest packets in the series, 60 members and 4 other changes repeated 9 times, and the structural shape at 192 members repeated 3 times',
      headroom: EXPANSION_SERIES_HEADROOM,
      measured: '2026-11-29',
    },
    effect:
      'Not enforced. limit:packet.changesMax is at most this count; measuring further out would raise it where the floor allows.',
    test: 'src/limits.test.ts > the change maximum is the largest setting at which packet.bytes holds its floor',
  },
  {
    id: 'runner.analysisMsPerChange',
    value: 52.91,
    unit: 'milliseconds',
    protects:
      'Records the deterministic analysis CPU one change costs at the largest count timed, on the costlier shape, so limit:packet.changesTimeMax can hold the change setting to the analysis time.',
    basis: {
      ...ANALYSIS_TIME_BASIS,
      statistic: `Per change at the largest count of the structural shape: 30,476 ms for 576 changes, 52.909, rounded up to 52.91. Over the series, ${ANALYSIS_TIME_POINTS}`,
    },
    effect:
      'Not enforced. limit:packet.changesTimeMax derives from it with limit:runner.analysisCountChanges and limit:runner.analysisExponentChanges; a larger cost lowers it.',
    test: 'src/limits.test.ts > the analysis time maximum recomputes from the recorded timings',
  },
  {
    id: 'runner.analysisCountChanges',
    value: 576,
    unit: 'count',
    protects:
      'Records the largest change count the analysis time was measured at, the point limit:packet.changesTimeMax extrapolates the cost curve from.',
    basis: {
      ...ANALYSIS_TIME_BASIS,
      statistic: `The largest count of the structural series, 192 members repeated 3 times. ${ANALYSIS_TIME_POINTS}`,
    },
    effect: 'Not enforced. limit:packet.changesTimeMax derives from it.',
    test: 'src/limits.test.ts > the analysis time maximum recomputes from the recorded timings',
  },
  {
    id: 'runner.analysisExponentChanges',
    value: 1.83,
    // The register has no ratio unit: the value is the power the cost grows by with the count.
    unit: 'count',
    protects:
      'Records how the analysis CPU grows with the change count, so limit:packet.changesTimeMax extrapolates along the curve, not linearly.',
    basis: {
      ...ANALYSIS_TIME_BASIS,
      statistic: `The least-squares slope of log slowest time on log count over the structural series, 1.8296, rounded up to 1.83. ${ANALYSIS_TIME_POINTS}`,
    },
    effect:
      'Not enforced. limit:packet.changesTimeMax derives from it; a larger exponent lowers it, since the maximum lies beyond the largest count timed.',
    test: 'src/limits.test.ts > the analysis time maximum recomputes from the recorded timings',
  },
  derived(
    'packet.changesTimeMax',
    'count',
    [
      'analysis.maxAnalysisMs',
      'runner.analysisMsPerChange',
      'runner.analysisCountChanges',
      'runner.analysisExponentChanges',
    ],
    analysisTimeMaximum,
    `The time maximum of the change setting (analysisTimeMaximum in src/limits.ts): the largest change count whose deterministic analysis CPU (unit forming, batch preparation, validation of stub replies and render, which no model latency shortens), on the cost curve through limit:runner.analysisCountChanges changes at limit:runner.analysisMsPerChange each, growing as the count to the power limit:runner.analysisExponentChanges, takes at most limit:analysis.maxAnalysisMs on a runner HARM_SLOWER_RUNNER (10) times slower, the allowance of #467, with no share of the analysis time reserved: count × (analysis time ÷ 10 ÷ (cost × count))^(1/exponent), rounded down, and never above limit:runner.analysisCountChanges, so the curve is never extrapolated beyond the largest count timed: its local slope steepens there (2.54 from 384 to 576 changes against the fitted 1.83). At the defaults the curve gives 576 × (533,516 ÷ 10 ÷ 30,476.16)^(1/1.83) = 782, so the cap binds at 576 (777 before G1's 21-minute default and publication reserve, #282). No share is reserved, so the CPU takes time from the model calls: at the setting maximum, 558 changes, the fitted CPU on the slower runner is 10 × 30,476.16 × (558 ÷ 576)^1.83 = 287,559 ms, about 54% of limit:analysis.maxAnalysisMs (533,516 ms at the defaults), which leaves about 246 s for model calls (560 changes, 289,448 ms and 244 s before G1 counted the supersession watch's response and a comment-list response in the heap, #282; 55% and 239 s at 528,101 ms, before G1's 21-minute default and publication reserve, #282; 565 changes, 56% and 230 s before limit:runner.baselineBytes was re-measured on 2026-11-30; 543 changes, 52% and 251 s before the publish-time share left the retained state, #480). Units the analysis deadline stops before are recorded unattempted with category deadline, and the review fails closed on them rather than assessing them. It follows the evidence deadline setting through the analysis time. ${L11_D1B_TIME_APPROVAL}.`,
    {
      protects:
        'Keeps an adopter setting of the change cap from admitting a PR whose analysis CPU alone, on a slower runner, would spend the analysis time the job guarantees.',
      effect: 'Not enforced. limit:packet.changesMax is at most this count.',
      test: 'src/limits.test.ts > the analysis time maximum recomputes from the recorded timings',
    },
  ),
  derived(
    'runner.unitExpansionHeapBytes',
    'bytes',
    [
      'packet.changes',
      'runner.unitExpansionHeapBytesPerLimit',
      'runner.unitExpansionHeapBytesPerChange',
    ],
    expansionHeapBytesFor,
    `The heap the decision-unit expansion takes at limit:packet.changes changes, beyond what the packet costs per byte: limit:runner.unitExpansionHeapBytesPerLimit × the most relationship limits the setting allows, maxRelationshipLimits = 2 ⌊(n − 1) ÷ 2⌋ ⌈(n − 1) ÷ 2⌉ (src/units.ts excludeAnchor; 12,640 at 160), plus limit:runner.unitExpansionHeapBytesPerChange × n, rounded up. The largest-expansion packets reach fewer limits than that structural maximum (their non-npm changes cannot be anchors); the structural packets of the series reach it. maxRelationshipLimits does not count ambiguous_anchors limits: each names one relationship record, so there is at most one per relationship, and their bytes are charged with the relationship's by limit:runner.heapBytesPerPacketByte. Measured at 128 changes only it was 108,351,425 bytes (2026-11-28), which pinned limit:packet.changesMax at 128 (D1(a)). ${L11_D1B_APPROVAL}.`,
    {
      protects:
        'States the heap the decision-unit expansion (src/units.ts) takes at its structural maximum for the change setting, beyond what the packet costs per byte, so limit:packet.bytes can set it aside.',
      effect:
        'Not enforced. limit:packet.bytes subtracts it from the analysis-phase heap; a larger value lowers the packet cap.',
      test: 'src/limits.test.ts > the unit expansion heap is the measured series bound at the change setting',
    },
  ),
  {
    id: 'runner.heapBytesPerEvidenceByte',
    value: 59,
    unit: 'bytes',
    protects:
      'States how much heap one evidence response byte costs at peak while a reader decodes, parses and copies it, so the evidence-phase heap can bound the response cap.',
    basis: {
      kind: 'measured',
      command: 'npm run measure:heap',
      corpus:
        'one invented response body of exactly limit:evidence.envelope.maxResponseBytes (1,048,576 bytes), opening with a CJK string so the decoded text is two-byte, in three shapes (empty arrays, empty objects, arrays nested to limit:research.maxJsonDepth), through the real read path of six readers with a stub fetch: the GitHub transport (src/runtime.ts), the W2 GitHub read session (src/github-read.ts), the GitHub advisory and OSV queries (src/evidence/advisory-read.ts), PyPI JSON metadata (src/evidence/policy-signals-read.ts) and npm registry documents (src/evidence/npm-registry.ts); on Node 24.22.3 (V8 13.6) with a 1 MiB semi space',
      statistic:
        'per reader, the smallest --max-old-space-size at which the read completes for the worst shape less that for a two-element body, plus 1 MiB of bisection resolution, divided by the body bytes; the largest reader is kept: OSV, nested arrays, 71 − 13 + 1 = 59 MiB per MiB (transport 32, session 33, GitHub advisories 57, PyPI 58, npm 41). The advisory and signal readers copy the parsed value (copyAdvisoryData), which roughly doubles the parse heap',
      headroom:
        'none: a platform property, not a demand; the added 1 MiB makes it an upper bound of the bisection, not a midpoint',
      measured: '2026-11-28',
    },
    effect:
      'Not enforced. limit:runner.maxEvidenceResponseBytes and the evidence-phase heap divide by it; a larger value lowers the response cap maximum.',
    test: 'src/limits.test.ts > the evidence-phase heap inputs keep their sources and formula',
  },
  {
    id: 'runner.evidenceHeapBytesPerPacketByte',
    value: 14.7,
    unit: 'bytes',
    protects:
      "States how much heap a serialized packet byte costs at peak in the evidence phase, through assembly's serialization, T4 validation and research's revalidation, with no analysis.",
    basis: {
      kind: 'measured',
      command: 'npm run measure:heap',
      corpus:
        'the invented large-inventory npm packet (93 members plus 2 same-named nested copies, 1,043,616 bytes) and the same packet with its member records repeated 16 times (16,737,105 bytes), run by measure.ts with PHASE=evidence, on Node 24.22.3 (V8 13.6) with a 1 MiB semi space',
      statistic:
        'the growth in the smallest --max-old-space-size at which the evidence-phase path completes (30 MiB to 249 MiB), plus 1 MiB of bisection resolution, divided by the growth in serialized packet bytes (15,693,489): 14.6995, rounded up to 14.70. Revalidation builds a second packet beside the validated one, so the evidence phase holds two packets, not the 2.62 an earlier trace estimated',
      headroom: 'none: a platform property, not a demand; the added 1 MiB makes it an upper bound',
      measured: '2026-11-28',
    },
    effect:
      'Not enforced. limit:runner.evidenceHeapBytes subtracts the packet at this rate; a larger value lowers the evidence-phase heap.',
    test: 'src/limits.test.ts > the evidence-phase heap inputs keep their sources and formula',
  },
  {
    id: 'runner.evidenceHeapBytes',
    unit: 'bytes',
    protects:
      'Bounds the heap the evidence phase may give to responses in flight and retained evidence, after the packet and the state that stays reachable into analysis.',
    effect:
      'Not enforced: limit:runner.maxEvidenceResponseBytes divides it; it is the heap left for responses in flight beside the packet and the retained evidence.',
    basis: {
      kind: 'derived',
      inputs: [
        'runner.heapBytes',
        'packet.bytes',
        'runner.evidenceHeapBytesPerPacketByte',
        'runner.evidenceRetainedHeapBytes',
      ],
      formula: (heap, packet, perPacketByte, retained) =>
        Math.floor(heap - packet * perPacketByte - retained),
      description:
        "The evidence phase's share of the heap. Evidence and research run before analysis, and research readers are locals of runResearch, closed in its finally (src/research.ts:452-459), so the heap is shared by phase. The packet is held at its evidence-phase rate (limit:runner.evidenceHeapBytesPerPacketByte × limit:packet.bytes). The evidence the readers keep, the trusted config among it, is held through the whole phase at limit:runner.evidenceRetainedHeapBytes; what is left is the heap for responses in flight. Approved by the maintainer on 2026-11-27 (L11, Q3(a), #383); the retained rate on 2026-11-28.",
    },
    test: 'src/limits.test.ts > the evidence-phase heap inputs keep their sources and formula',
  },
  {
    id: 'runner.maxEvidenceResponseBytes',
    unit: 'bytes',
    protects:
      'Keeps an adopter setting of the response cap from letting the responses in flight exhaust the evidence-phase heap.',
    effect:
      'Not enforced: the response cap stays internal and is not a config field (L12, decision 2(b), #384; kept so by the compare file-list overflow amendment, #472, decided question 5). check:limits evaluates the register at this value.',
    basis: {
      kind: 'derived',
      inputs: [
        'runner.evidenceHeapBytes',
        'evidence.readsInFlight',
        'runner.heapBytesPerEvidenceByte',
      ],
      formula: (heap, inFlight, perByte) => Math.floor(heap / (inFlight * perByte)),
      description:
        'The hard maximum of limit:evidence.envelope.maxResponseBytes: limit:runner.evidenceHeapBytes ÷ (limit:evidence.readsInFlight × limit:runner.heapBytesPerEvidenceByte), rounded down. The evidence the readers keep is already set aside in limit:runner.evidenceHeapBytes. Approved by the maintainer on 2026-11-27 (L11, Q3(a), #383).',
    },
    test: 'none: the hard maximum of a setting that is not a config field (L12, decision 2(b), #384); src/limits.test.ts pins its formula',
  },
  {
    id: 'runner.heapBytesPerRetainedByte',
    value: 27.47,
    unit: 'bytes',
    protects:
      'States how much heap one retained evidence byte holds after its parse, as readers charge it (the UTF-8 length of its JSON), so the evidence the readers keep can be sized from runner heap apart from the transient parse peak of the response in flight.',
    basis: {
      kind: 'measured',
      command: 'npm run measure:heap',
      corpus:
        'values of exactly 1 MiB of retained JSON bytes each (Buffer.byteLength(JSON.stringify(value)), as src/evidence/npm.ts and src/evidence/policy-signals-read.ts charge them), each parsed from its own text, structured-cloned and deeply frozen as src/evidence/npm-graph.ts keeps its result, with the text and the parsed original dropped (scripts/measure-heap/retained.ts), in three shapes (empty arrays, empty objects, arrays nested to limit:research.maxJsonDepth); on Node 24.22.3 (V8 13.6) with a 1 MiB semi space',
      statistic:
        'per shape, the growth in the smallest --max-old-space-size from one value held to 16 held at once, plus 1 MiB of bisection resolution, divided by the 15 MiB of added retained bytes; the largest shape is kept: nested arrays, (476 − 65 + 1) ÷ 15 = 27.467, rounded up to 27.47 (empty arrays 13.4, empty objects 21.4). The difference leaves out the parse peak of the last value, which limit:runner.heapBytesPerEvidenceByte covers',
      headroom:
        'none: a platform property, not a demand; the added 1 MiB makes it an upper bound. A reader keeps a typed result, not arbitrary JSON, so a structural bound per reader could be lower',
      measured: '2026-11-28',
    },
    effect:
      'Not enforced. limit:runner.evidenceRetainedHeapBytes multiplies the retained state by it; a larger value leaves less evidence-phase heap.',
    test: 'src/limits.test.ts > the evidence retained state is sized at the retained rate',
  },
  {
    id: 'runner.evidenceRetainedHeapBytes',
    unit: 'bytes',
    protects:
      'States the heap the evidence the readers keep may hold at once in the evidence phase, at the Q10 defaults, so the joint maximum of those caps can be checked against runner heap.',
    effect:
      'Not enforced. limit:packet.bytes and limit:runner.evidenceHeapBytes subtract it from the evidence-phase heap; a larger retained state lowers the packet cap.',
    basis: {
      kind: 'derived',
      inputs: [
        ...Q10_RETAINED_INPUTS,
        'runner.heapBytesPerRetainedByte',
        'runner.actionsComposedHeapBytes',
        'runner.actionsParseHeapBytes',
      ],
      formula: (...values) => {
        const parse = values.at(-1) ?? 0;
        const composed = values.at(-2) ?? 0;
        const rate = values.at(-3) ?? 0;
        return (
          Math.ceil(values.slice(0, -3).reduce((sum, value) => sum + value, 0) * rate) +
          composed +
          parse
        );
      },
      description:
        'The retained state at limit:runner.heapBytesPerRetainedByte: the twelve Q10 byte shares and retained caps (the snapshot, session, registry and advisory byte shares, the malware, registry and upstream signal-reader shares, and the session, npm, actions, uv and graph retained caps), limit:research.maxRetainedBytes, and the trusted config (limit:config.maxBytes), held through the whole phase, plus the composed workflow values at the node cap, limit:runner.actionsComposedHeapBytes (L11 exit D7, approved by the maintainer on 2026-11-29), and the workflow parse peak beyond the response in flight, limit:runner.actionsParseHeapBytes (approved by the maintainer on 2026-11-29). The byte shares stand for what their readers keep from the bytes they read; the research shares are also inside limit:research.maxRetainedBytes, so the sum is an upper bound. Q10(a) approved by the maintainer on 2026-11-27, #383. The publish-time share left the list on 2026-11-29 (approved by the maintainer, #480): its reader keeps only the times it asked for, inside limit:research.maxRetainedBytes, and bypasses the research cache.',
    },
    test: 'src/limits.test.ts > the evidence retained state is sized at the retained rate',
  },
  {
    id: 'runner.maxEvidenceRetainedBytes',
    unit: 'bytes',
    protects:
      'Keeps adopter settings of the byte shares and retained caps from letting the evidence the readers keep exhaust the evidence-phase heap.',
    effect:
      "The config parser rejects a file whose settings sum past it, evaluated at the file's settings, with category limits (src/config.ts, L12, #384); check:limits evaluates the register at it.",
    basis: {
      kind: 'derived',
      inputs: [
        'runner.heapBytes',
        'packet.floorBytes',
        'runner.evidenceHeapBytesPerPacketByte',
        'evidence.readsInFlight',
        'evidence.envelope.maxResponseBytes',
        'runner.heapBytesPerEvidenceByte',
        'runner.heapBytesPerRetainedByte',
        'research.maxRetainedBytes',
        'config.maxBytes',
        'runner.actionsComposedHeapBytes',
        'runner.actionsParseHeapBytes',
      ],
      formula: (
        heap,
        floor,
        perPacketByte,
        inFlight,
        response,
        perResponseByte,
        perRetained,
        research,
        config,
        composed,
        parse,
      ) =>
        Math.floor(
          (heap -
            floor * perPacketByte -
            inFlight * response * perResponseByte -
            composed -
            parse) /
            perRetained,
        ) -
        research -
        config,
      description:
        "The joint hard maximum of the twelve Q10 byte shares (the publish-time share left them on 2026-11-29, #480) and retained caps: the evidence-phase heap left beside a packet at its structural floor (limit:packet.floorBytes) at its evidence-phase rate and the responses in flight at their parse peak, less the composed workflow values (limit:runner.actionsComposedHeapBytes, L11 exit D7, approved by the maintainer on 2026-11-29) and the workflow parse peak beyond the response in flight (limit:runner.actionsParseHeapBytes, approved by the maintainer on 2026-11-29), at limit:runner.heapBytesPerRetainedByte, less limit:research.maxRetainedBytes and limit:config.maxBytes, which are held beside them, rounded down. limit:packet.bytes takes the evidence-phase heap the settings leave, so a setting raised above its default lowers the packet cap, and at this maximum the packet cap is the floor (the floor rule, SPEC-limit-register section 5). Q10(a) approved by the maintainer on 2026-11-27, #383; the floor in place of today's packet cap, which left the maximum equal to the sum of the defaults, on 2026-11-28 (L11, A1).",
    },
    test: 'src/config.limits.test.ts > $name above its hard maximum at the defaults fails with category limits, and the maximum passes',
  },
  {
    id: 'runner.memoryBytes',
    value: 8_000_000_000,
    unit: 'bytes',
    protects:
      'Records the memory of the smallest runner the reviewer supports: the standard GitHub-hosted Linux runner for private repositories (ubuntu-latest, 2 CPUs and 8 GB).',
    basis: {
      kind: 'external',
      url: 'https://docs.github.com/en/actions/reference/runners/github-hosted-runners',
      checked: '2026-11-27',
      platformValue: 8_000_000_000,
      margin:
        'none, and 8 GB is read as decimal gigabytes, the smaller of its two readings. The action sizes its heap from the memory of the runner it is on (src/relaunch.ts); this entry fixes the caps every runner must honour',
    },
    effect:
      'Not enforced: limit:runner.heapBytes is derived from it, and through it every cap sized from runner heap.',
    test: 'src/limits.test.ts > the runner heap derives from runner memory less what is not old generation',
  },
  {
    id: 'runner.youngGenerationBytes',
    value: 201_326_592,
    unit: 'bytes',
    protects:
      "Records the young generation V8 reserves beside the old generation, which the runner's memory must also hold.",
    basis: {
      kind: 'external',
      url: 'https://github.com/nodejs/node/blob/v24.22.3/deps/v8/src/heap/heap.cc#L317-L320',
      checked: '2026-11-28',
      platformValue: 201_326_592,
      margin:
        'none. The young generation is (2 semispaces + 1 new large-object space) × the semispace (heap.cc#L314-L320, kNewLargeObjectSpaceToSemiSpaceRatio = 1 at heap.h#L317). With only --max-old-space-size given, the semispace is DefaultMaxSemiSpaceSize (heap.cc#L4949-L4951): scavenger_max_new_space_capacity_mb (32, flag-definitions.h#L923) × MB × kPointerMultiplier, which is kTaggedSize / 4 = 2 without pointer compression (heap.h#L303), so 64 MiB, and 3 × 64 MiB = 201,326,592 bytes',
    },
    effect: 'Not enforced: limit:runner.heapBytes subtracts it.',
    test: 'src/limits.test.ts > the runner heap derives from runner memory less what is not old generation',
  },
  {
    id: 'runner.offHeapBytes',
    unit: 'bytes',
    protects:
      'Counts the buffers the reviewer keeps outside the V8 heap, which take runner memory but not old generation.',
    effect: 'Not enforced: limit:runner.heapBytes subtracts it.',
    basis: {
      kind: 'derived',
      inputs: [
        'research.cache.maxTotalBytes',
        'evidence.readsInFlight',
        'evidence.envelope.maxResponseBytes',
        'snapshot.maxBlobBytes',
        'w2.session.maxFileBytes',
        'context.maxSourceFileBytes',
        'analysis.maxConcurrentCalls',
        'analysis.responseBytes',
        'startup.maxEventBytes',
        'publication.commentList.maxResponseBytes',
      ],
      formula: (cache, inFlight, response, blob, file, source, calls, reply, event, comments) =>
        cache +
        inFlight * 2 * (response + Math.max(blob, file, source)) +
        calls * 2 * reply +
        2 * event +
        1 +
        2 * comments,
      description:
        "Every off-heap buffer the register bounds, summed over both phases because an ArrayBuffer is freed only by a later collection: the research cache bodies (limit:research.cache.maxTotalBytes, Uint8Array, src/evidence/research-cache.ts:106); for each evidence read in flight (limit:evidence.readsInFlight), its body chunks and their concatenation (2 × limit:evidence.envelope.maxResponseBytes, for example src/github-read.ts:412) and the largest decoded file with its copy (2 × the largest of limit:snapshot.maxBlobBytes, src/snapshot.ts:119; limit:w2.session.maxFileBytes; limit:context.maxSourceFileBytes, src/context.ts:494); and for each model call in flight, its reply chunks and their concatenation (2 × limit:analysis.responseBytes, src/analysis/mistral.ts:199-211); and the event read buffer, at most limit:startup.maxEventBytes plus one probe byte (src/startup.ts readBoundedEvent, sized from the file since the item 11 review follow-up), added by L11 item 11(b) on 2026-11-28, and its decoded text, limit:startup.maxEventBytes more, which V8 keeps outside its heap as an external string when the event is ASCII (npm run probe:parse-cost -- event, textExternalBytes 25,000,000 on 2026-11-28 under Node 24.22.3), added by the item 11 review follow-up. Approved by the maintainer on 2026-11-27 (L11, #383). G1 (#282) adds one publication comment-list response's chunks and their concatenation (2 × limit:publication.commentList.maxResponseBytes, src/runtime.ts boundedBody), since publication reads one at a time (G1 planning duty 4). Approved by the maintainer on 2026-12-20 (G1 Task 3, #564, posted on #282).",
    },
    test: 'src/limits.test.ts > the runner heap derives from runner memory less what is not old generation',
  },
  {
    id: 'runner.baselineBytes',
    value: 196_509_696,
    unit: 'bytes',
    protects:
      "Records the memory the reviewer's two Node processes take beyond their heaps: the relaunching parent and the action's code, isolate and native runtime.",
    basis: {
      kind: 'measured',
      command: 'npm run probe:runtime-baseline',
      corpus:
        'after npm run build, 3 invocations of 5 runs each of the built action bundle with no workflow environment, so it relaunches, runs its startup self-check and fetch, and exits 78 at the missing runtime inputs; Node 24.22.3 on Linux x64, 4 CPUs, a development container',
      statistic:
        'the largest parent plus child peak resident set (process.resourceUsage().maxRSS) over the runs: 97,644,544 + 98,865,152 = 196,509,696 bytes (the 15 runs span 194.6 to 196.5 MB). Each process counts its whole resident set, including the few MB of heap the self-check uses. Re-measured on 2026-11-30 after the register stopped serializing every change of the floor packet at load (floorShapeBytes counts one change per run of index digits): before that change each process peaked near 187 MB and the probe gave 377,466,880. The 2026-11-28 value, 178,040,832, predates the floor packet and the code since added to the bundle',
      headroom:
        'none: a platform property, not a demand; counting each whole resident set overstates what lies outside the heap',
      measured: '2026-11-30',
    },
    effect: 'Not enforced: limit:runner.heapBytes subtracts it.',
    test: 'tests/probe-runtime-baseline/core.test.ts > the baseline is the largest parent plus child peak resident set',
  },
  {
    id: 'runner.systemReservedBytes',
    value: 1_072_902_144,
    unit: 'bytes',
    protects:
      "Reserves the runner memory the runner's OS, services and runner agent keep, which the reviewer cannot use.",
    basis: {
      kind: 'measured',
      command: 'npm run probe:runner-memory',
      corpus:
        'one run on a GitHub-hosted ubuntu-latest runner on 2026-11-28: Actions run 46102933198, job 140849238342, runner image 20261122.9.1, Node v24.22.3, no cgroup memory limit (process.constrainedMemory() unconstrained). The repository is public, so the job ran on the public 4-CPU, 16 GB runner (MemTotal 16,759,431,168), not the private-repository 8 GB runner limit:runner.memoryBytes describes',
      statistic:
        'MemTotal − MemAvailable at job start, from /proc/meminfo: 16,759,431,168 − 15,686,529,024 = 1,072,902,144 bytes. It includes the runner agent (Runner.Listener 99,885,056 and Runner.Worker 131,256,320 bytes resident) and the OS, services and page cache the kernel does not count as available. It is applied as an absolute reserve to the 8 GB runner: OS and agent memory does not scale with the memory size, and a run in a private repository would confirm it',
      headroom:
        'none: a platform property, not a demand; MemAvailable excludes reclaimable cache the kernel could free, so the reserve overstates what the reviewer cannot use',
      measured: '2026-11-28',
    },
    effect: 'Not enforced: limit:runner.heapBytes subtracts it.',
    test: 'src/limits.test.ts > the runner heap derives from runner memory less what is not old generation',
  },
  {
    id: 'runner.relaunchHeapBytes',
    unit: 'bytes',
    protects:
      'Records the old generation the relaunch sets, which is sized before the review config is read and so never sees its settings.',
    effect:
      'The action relaunches itself with --max-old-space-size from the same formula and the memory of the runner it is on (src/relaunch.ts), so on the smallest runner the heap is this value, and the relaunched process verifies its heap limit against it. limit:runner.heapBytes never exceeds it.',
    basis: {
      kind: 'derived',
      inputs: [
        'runner.memoryBytes',
        'runner.youngGenerationBytes',
        'runner.offHeapBytes',
        'runner.baselineBytes',
        'runner.systemReservedBytes',
      ],
      formula: heapBytesFor,
      description:
        'The smallest runner\'s memory (limit:runner.memoryBytes) less what is not old generation: the young generation (limit:runner.youngGenerationBytes), the off-heap buffers (limit:runner.offHeapBytes), the runtime baseline (limit:runner.baselineBytes) and what the runner OS and agent keep (limit:runner.systemReservedBytes), all at the defaults. Approved by the maintainer on 2026-11-28 ("Raise heap to runner memory", L11, #383). The relaunch runs before the config is read, so a run register holds this entry at its default-register value whatever the adopter sets (HELD_AT_DEFAULTS; SPEC-limit-register, Amended L12, heap held at the relaunch, #384).',
    },
    test: 'src/relaunch.test.ts > sizes the heap with the register formula and the runner memory',
  },
  {
    id: 'runner.heapBytes',
    unit: 'bytes',
    protects:
      'Bounds the old-generation heap the reviewer may plan for on the smallest runner; past it the process aborts out of memory and the job fails with no comment update.',
    effect:
      'Every cap sized from runner heap is derived from it, by phase. It is the relaunch heap (limit:runner.relaunchHeapBytes) or less, so a setting that frees off-heap memory never plans for heap the process does not have.',
    basis: {
      kind: 'derived',
      inputs: [
        'runner.memoryBytes',
        'runner.youngGenerationBytes',
        'runner.offHeapBytes',
        'runner.baselineBytes',
        'runner.systemReservedBytes',
        'runner.relaunchHeapBytes',
      ],
      formula: (memory, youngGeneration, offHeap, baseline, reserved, relaunch) =>
        Math.min(heapBytesFor(memory, youngGeneration, offHeap, baseline, reserved), relaunch),
      description:
        'The smallest runner\'s memory (limit:runner.memoryBytes) less what is not old generation: the young generation (limit:runner.youngGenerationBytes), the off-heap buffers (limit:runner.offHeapBytes), the runtime baseline (limit:runner.baselineBytes) and what the runner OS and agent keep (limit:runner.systemReservedBytes), at the run\'s settings. Approved by the maintainer on 2026-11-28 ("Raise heap to runner memory", L11, #383). Never more than limit:runner.relaunchHeapBytes, the old generation the relaunch set before the config was read: a setting that lowers the off-heap buffers leaves that memory unused rather than raising the heap (SPEC-limit-register, Amended L12, heap held at the relaunch, #384), and one that raises them lowers this value. At the defaults the two are equal.',
    },
    test: 'src/limits.test.ts > no setting below its default raises the run heap above the relaunch heap',
  },
  configured(
    'packet.changes',
    160,
    'count',
    {
      setting: 'limits.coverage.packetChanges',
      tradeoff:
        'Raise it when PRs you want reviewed are rejected for having too many changes, at the cost of run time and model calls. Raise limits.analysis.maxCalls with it: each call carries at most limit:analysis.maxUnits units, and units past the last call go unassessed (call_budget). Lower it to stop spending run time and model calls on very large PRs; a PR over it is rejected whole, never reviewed in part.',
      maximum: 'packet.changesMax',
    },
    `The adopter: a smaller setting rejects larger PRs with budget, never trimming them, so the adopter bears which PR sizes get a review. Section 5 admitted it as configuration (L11, Q27(a)); its dependents follow the setting (Q1(a)). ${L11_EXIT_APPROVAL}: D1(a), with the hard maximum at the default for now; the hard maximum derived from the expansion measured against the change count, D1(b), approved by the maintainer on 2026-11-29. The default was 128 until the maintainer approved 160 on 2026-12-25 (SPEC-limit-register, Change Default Amendment, #583): the largest round value at which the worst-case decision digest, the job timeout floor and the publish-time work cap all still hold.`,
    {
      protects:
        'A PR with more changes than the reviewer can inventory would be reviewed partly; trimming would present a partial inventory as complete, so the packet is rejected instead.',
      effect:
        'The packet is rejected with budget on changes, counted before reference resolution, and no usable packet is returned.',
      test: 'src/units.test.ts > keeps the entire accepted inventory at the change setting; T4 overflow has no usable packet',
    },
    L11_EXIT_APPROVAL,
  ),
  derived(
    'packet.changesMax',
    'count',
    [
      ...PACKET_HEAP_INPUTS,
      'packet.changes',
      'packet.listEntries',
      'packet.idCodeUnits',
      'packet.identityBytes',
      'research.share.signals.metadata.bytes.rate.eligible',
      'runner.heapBytesPerRetainedByte',
      'runner.unitExpansionHeapBytesPerLimit',
      'runner.unitExpansionHeapBytesPerChange',
      'runner.unitExpansionMaxChanges',
      'packet.changesTimeMax',
    ],
    (...values) => {
      const heap = packetHeapInputs(values);
      const [
        current = 0,
        listEntries = 0,
        idCodeUnits = 0,
        identityBytes = 0,
        metadataRate = 0,
        perRetained = 0,
        perLimit = 0,
        perChange = 0,
        measured = 0,
        timeMax = 0,
      ] = values.slice(PACKET_HEAP_INPUTS.length);
      const inputs = {
        current,
        caps: { listEntries, idCodeUnits, identityBytes },
        metadataRate,
        perRetained,
        perLimit,
        perChange,
      };
      return largestAtFloor(Math.min(measured, timeMax), 0, (changes) =>
        packetMarginAtChanges(heap, inputs, changes),
      );
    },
    `The hard maximum of the change setting: the largest change count at which limit:packet.bytes stays at or above limit:packet.floorBytes, with every other setting at its default (the floor rule, SPEC-limit-register section 5), and never above limit:runner.unitExpansionMaxChanges, the largest count the expansion heap was measured at, so the measured bound is never extrapolated. More changes raise the floor by about 130 KB each, raise limit:runner.unitExpansionHeapBytes with the square of the count, and raise the metadata byte share by its eligible rate, which takes off-heap memory and retained evidence heap (packetMarginAtChanges in src/limits.ts). It is also never above limit:packet.changesTimeMax, the time maximum, so the analysis CPU of the costliest measured shape fits the guaranteed analysis time on a runner 10 times slower. At the defaults it is 558, the smallest of the three terms: the floor rule gives 558, limit:runner.unitExpansionMaxChanges 576 and limit:packet.changesTimeMax 576 (its curve, capped at the largest count timed). The evidence phase binds: at 559 changes the floor (72,911,507 bytes) passes the packet cap (72,833,432 bytes). The floor rule gave 560 before G1 counted the supersession watch's response in limit:evidence.readsInFlight and one publication comment-list response in limit:runner.offHeapBytes (#282). The floor rule gave 565 before limit:runner.baselineBytes was re-measured (2026-11-30): at 566 changes the floor (73,824,314 bytes) passed the packet cap (73,791,194 bytes). The floor rule gave 543 before the npm publish-time byte share left the retained evidence state and the research cache total (#480, 2026-11-29): at 544 changes the floor (70,955,492 bytes) passed the packet cap (70,790,558), while the analysis phase still left 189,868,360. It is above the change count at which the largest-expansion brief passes the comment and step-summary caps, about 400 (the series packets of 448, 543 and 576 changes end with a render-size gap, the one of 320 does not), so a PR of that shape near the maximum publishes its size gap rather than the brief; the structural shape had no such gap at 576. ${L11_D1B_APPROVAL}; the time maximum: ${L11_D1B_TIME_APPROVAL}. D1(a), approved on 2026-11-28, had held it at 128 until the expansion was measured against the change count.`,
    {
      protects:
        'Keeps an adopter setting of the change cap from taking the packet cap below its structural floor, and within the change counts the unit expansion heap was measured at.',
      effect:
        'Not enforced by the reviewer yet: L12 makes the config parser reject a larger setting. check:limits evaluates the register at this value.',
      test: 'src/limits.test.ts > the change maximum is the largest setting at which packet.bytes holds its floor',
    },
  ),
  derived(
    'packet.sources',
    'count',
    ['packet.bytes', 'packet.minSourceBytes'],
    (bytes, record) => Math.floor(bytes / record),
    'As many source records as limit:packet.bytes can hold at the smallest source T4 accepts, limit:packet.minSourceBytes, rounded down. The bytes bind first: the count never refuses a packet the byte cap admits, and it rejects an over-long list before any record is validated or linked. #276 recorded 812 sources for 105 members, which the earlier 1,024 left about 1.2 times above. It follows limit:packet.bytes, and through it the heap settings (L11, Q1(a)). Approved by the maintainer on 2026-11-27 (L11, area 12, #383).',
    {
      protects:
        'Source record count comes from untrusted input; an unbounded list would let validation and linking work grow without limit.',
      effect:
        'Overflow rejects the whole packet with budget on sources before any record is validated; counts include duplicates and nothing is sliced to fit.',
      test: 'src/schema.test.ts > a source list at packet.sources passes its count check and one more record is budget',
    },
  ),
  derived(
    'packet.minSourceBytes',
    'bytes',
    [],
    () => Buffer.byteLength(JSON.stringify(SMALLEST_SOURCE)) + 1,
    'The serialized size of the smallest source record T4 accepts (SMALLEST_SOURCE in src/limits.ts): a one-character id, the kind file, the ecosystem uv, no members, status unavailable for the reason budget and unavailable provenance, plus the comma that separates it from the next record. Approved by the maintainer on 2026-11-27 (L11, area 12, #383).',
    {
      protects:
        'Sizes limit:packet.sources from the packet byte cap, so the count bound never sits below what the bytes admit.',
      effect: 'Not enforced: it is the divisor of limit:packet.sources.',
      test: 'src/schema.test.ts > the smallest source and verdict T4 accepts serialize to their register sizes',
    },
  ),
  {
    id: 'packet.findings',
    value: 512,
    unit: 'count',
    protects:
      'Finding count comes from untrusted input; an unbounded list would let validation and linking work grow without limit.',
    effect:
      'Overflow rejects the whole packet with budget on findings; findings are never deleted to fit.',
    basis: {
      kind: 'safety',
      reason:
        'The largest legitimate use measured is 192 findings for the 105 members of #276 (https://github.com/andrewpucci/dependency-update-advisor/issues/350#issuecomment-6940522903); scaled to limit:packet.changes members that is about 293, so 512 leaves about 1.75× headroom. Above the cap, schema validation and finding-to-change linking work grow with the count of untrusted records, and limit:research.maxFindings copies this value, so a larger cap also lets one advisory reader retain and return more findings before it stops with budget. Approved by the maintainer on 2026-11-27, #383.',
    },
    test: 'src/schema.test.ts > accepts 512 findings and rejects the overflow record',
  },
  {
    id: 'packet.relationships',
    unit: 'count',
    protects:
      'Relationship proofs come from collector output and their linking work grows with their count; an unbounded set would grow the proof graph without limit.',
    effect:
      'Overflow rejects the packet with budget on relationships. The assembler drops optional proofs before this check runs.',
    basis: {
      kind: 'derived',
      inputs: ['packet.changes'],
      formula: (changes) => 2 * changes,
      description:
        'At most two proofs per member, the claimed anchor and one more to evidence ambiguity (docs/specs/SPEC-reachability-evidence.md, Bounds), over at most limit:packet.changes members, so twice the change cap holds every proof the collectors emit. Approved by the maintainer on 2026-11-27, #383.',
    },
    test: 'src/schema.test.ts > accepts distinct proofs up to the cap and rejects the overflow proof',
  },
  derived(
    'packet.reachability',
    'count',
    ['packet.bytes', 'packet.minVerdictBytes', 'packet.changes'],
    (bytes, record, changes) => Math.max(Math.floor(bytes / record), 2 * changes),
    'As many verdicts as limit:packet.bytes can hold at the smallest verdict T4 accepts, limit:packet.minVerdictBytes, rounded down, and never fewer than one scope record per side of each change, 2 × limit:packet.changes (docs/specs/SPEC-reachability-evidence.md, Bounds). The bytes bind first: the count never refuses a packet the byte cap admits, and the assembler still drops optional verdicts first to fit the bytes. It follows limit:packet.bytes and limit:packet.changes (L11, Q1(a)). Approved by the maintainer on 2026-11-27 (L11, area 12, #383).',
    {
      protects:
        'Reachability verdicts come from collector output and an unbounded set would grow the verdict list without limit; overflow must reject rather than trim, so no record is silently lost.',
      effect:
        'Overflow rejects the packet with budget on reachability; the list is never trimmed. The assembler drops optional verdicts first.',
      test: 'src/schema.test.ts > a verdict list at packet.reachability passes its count check and one more verdict is budget',
    },
  ),
  derived(
    'packet.minVerdictBytes',
    'bytes',
    [],
    () => Buffer.byteLength(JSON.stringify(SMALLEST_VERDICT)) + 1,
    'The serialized size of the smallest reachability verdict T4 accepts (SMALLEST_VERDICT in src/limits.ts): the ecosystem uv, one-character source, anchor and member ids, the outcome unreachable with no reasons, plus the comma that separates it from the next verdict. Approved by the maintainer on 2026-11-27 (L11, area 12, #383).',
    {
      protects:
        'Sizes limit:packet.reachability from the packet byte cap, so the count bound never sits below what the bytes admit.',
      effect: 'Not enforced: it is the divisor of limit:packet.reachability.',
      test: 'src/schema.test.ts > the smallest source and verdict T4 accepts serialize to their register sizes',
    },
  ),
  {
    id: 'packet.pathInstances',
    value: 32,
    unit: 'count',
    protects:
      "A relationship path's instance count comes from untrusted input; an unbounded path would make path walks grow without limit.",
    effect:
      'A path over 32 instances rejects the packet with budget on relationships. The graph collectors separately stop with path_limit and do not expand the path.',
    basis: {
      kind: 'safety',
      reason:
        "The largest legitimate path observed is 7 instances: the shortest path from a direct dependency to each installed package, counting both ends, over every package in each of the 6 committed versions of this repository's package-lock.json (346 to 360 packages, resolved by nearest node_modules lookup, 2026-11-27). That is npm only and one repository; no uv lock is committed and the demand corpus records no path lengths. 32 is more than 4× that. Above the cap, schema validation and the unit-forming path walk grow with each proof's length, and every instance record counts against limit:packet.bytes: limit:packet.relationships proofs of 32 instances are already 8,192 instance records. A longer path is not lost silently: the npm and uv collectors stop with path_limit and leave the member standalone with that reason. Approved by the maintainer on 2026-11-27, #383.",
    },
    test: 'src/schema.test.ts > enforces the 32-instance path ceiling',
  },
  {
    id: 'packet.idCodeUnits',
    value: 256,
    unit: 'code units',
    protects:
      'IDs and package names come from untrusted registry and repository input; an oversized ID would inflate every record that repeats it and the packet bytes budget.',
    effect:
      'An over-long ID rejects the packet with budget on the field; the code-unit count is checked inside text().',
    basis: {
      kind: 'safety',
      reason:
        'npm documents a package name maximum of 214 characters, including the scope (https://docs.npmjs.com/cli/v11/configuring-npm/package-json, checked 2026-11-27), and synthetic ids are a short kind prefix plus a 64-character SHA-256 hex digest, under 100 code units (for example src/evidence/npm.ts and src/evidence/actions.ts). 256 sits above both. Above it, one oversized id is repeated in every record that cites it, inflating the packet against limit:packet.bytes; limit:context.maxIdCodeUnits copies this value. Approved by the maintainer on 2026-11-27, #383.',
    },
    test: 'src/schema.test.ts > enforces 256-code-unit IDs and 1024-byte identity strings',
  },
  {
    id: 'packet.identityBytes',
    value: 1_024,
    unit: 'bytes',
    protects:
      'Other identity strings such as versions, refs and paths come from untrusted input; an oversized byte length would inflate records and the packet bytes budget.',
    effect: 'An identity string over the byte cap rejects the packet with budget on the field.',
    basis: {
      kind: 'safety',
      reason:
        'node-semver rejects a version string longer than MAX_LENGTH, 256 (https://raw.githubusercontent.com/npm/node-semver/main/internal/constants.js, checked 2026-11-27), so 1,024 bytes is 4× the longest version npm accepts. Git refs and lockfile and repository paths have no documented maximum below Linux PATH_MAX (4,096 bytes), so for them the cap is a sanity bound, not a platform figure. Above it, one identity string repeated in records inflates the packet against limit:packet.bytes; limit:context.maxPathBytes and limit:dependabot.maxPathBytes copy this value. The same cap also bounds versioned advisory URLs (src/evidence/advisory-read.ts), where a long URL can reach it and the target is reported unsupported; for URLs it can bind, and moving that use to its own entry is left to a separate change. Approved by the maintainer on 2026-11-27, #383.',
    },
    test: 'src/schema.test.ts > enforces 256-code-unit IDs and 1024-byte identity strings',
  },
  {
    id: 'packet.textBytes',
    unit: 'bytes',
    protects:
      'Rationale, title and upstream excerpt text come from untrusted advisory and registry input; unbounded text would dominate the packet bytes budget and the comment.',
    effect:
      'Over-long text rejects the packet with budget on the field. Upstream and policy readers stop adding text at the cap before the packet check.',
    basis: {
      kind: 'derived',
      inputs: ['analysis.unitBytes', 'packet.listEntries'],
      formula: (unitBytes, listEntries) => Math.floor(unitBytes / listEntries),
      description:
        "A list of limit:packet.listEntries text fields, each at this cap, fits limit:analysis.unitBytes, so one unit's longest list of excerpts always fits one request. Approved by the maintainer on 2026-11-27, #383.",
    },
    test: 'src/schema.test.ts > enforces text and reference-list bounds independently of the packet size',
  },
  {
    id: 'packet.listEntries',
    value: 32,
    unit: 'count',
    protects:
      'Reference, reason and member lists come from untrusted input; an unbounded list multiplies per-entry checks and the packet bytes budget.',
    effect:
      'A list over 32 entries rejects the packet with budget on that field. The npm and Actions readers split larger member lists into several sources instead.',
    basis: {
      kind: 'safety',
      reason:
        'Splitting means no legitimate member is dropped at any value: the npm, Actions and uv readers split a longer member list into several sources (src/evidence/npm.ts, src/evidence/actions.ts, src/evidence/uv-output.ts). Other lists stop at the cap visibly, with budget or a truncated flag, and never silently. Above it, every list multiplies per-entry checks and its entries count against limit:packet.bytes. Approved by the maintainer on 2026-11-27, #383.',
    },
    test: 'src/schema.test.ts > enforces text and reference-list bounds independently of the packet size',
  },
  {
    id: 'packet.contextBytes',
    unit: 'bytes',
    protects:
      'Source context is serialized into every packet and read from repository files; an unbounded context would grow the packet and the analysis input without limit.',
    effect:
      'A context over the byte cap rejects the packet with budget on context; no partial context is kept.',
    basis: {
      kind: 'derived',
      inputs: ['analysis.unitBytes'],
      formula: copy,
      description:
        'The whole source context is sent with the analysis input, so it must fit limit:analysis.unitBytes, the unit size that always fits one request. Approved by the maintainer on 2026-11-27, #383.',
    },
    test: 'src/schema.test.ts > enforces exactly the serialized context byte cap at the most dependencies',
  },
  configured(
    'packet.excerptCodeUnits',
    500,
    'code units',
    {
      setting: 'limits.coverage.excerptCodeUnits',
      tradeoff:
        'Raise it when the model needs to see more of how your code uses a dependency to judge a change, at the cost of sending more of your source to the model provider and more model input per call. Lower it to disclose less of your source.',
      maximum: 'packet.excerptCodeUnitsMax',
    },
    `The adopter: a longer excerpt shows the model more of each usage and discloses more source, at more model input; the excerpt files remain the adopter's choice. Section 5 admitted it as configuration (L11, Q27(a)); limit:packet.facts, limit:signals.reasonCodeUnits and limit:signals.npmMaxMaintainers follow the setting (Q1(a)). ${L11_EXIT_APPROVAL}: D2(a).`,
    {
      protects:
        'Repository excerpts are untrusted text that is passed to the analysis model; an unbounded excerpt would grow the model input and the packet.',
      effect:
        'An over-long excerpt rejects the context with budget on context. Policy signals mark an over-long known value as truncated and drop it.',
      test: 'src/schema.test.ts > enforces C2 excerpt code-unit bounds without losing immutable facts',
    },
    L11_EXIT_APPROVAL,
  ),
  derived(
    'packet.excerptCodeUnitsMax',
    'code units',
    ['packet.textBytes'],
    (bytes) => Math.floor(bytes / 3),
    `The hard maximum of the excerpt setting: the most code units an excerpt can hold and still fit limit:packet.textBytes, which T4 also applies to it (src/schema.ts context), when every code unit is a three-byte character: ⌊3,768 ÷ 3⌋ = 1,256. A longer setting would let the collector cut excerpts T4 then refuses. At it, limit:signals.reasonCodeUnits is ⌊(1,256 − 69) ÷ 2⌋ = 593 and the cut reason's finding rationale at most 658 code units and about 1,844 bytes, inside limit:packet.textBytes. The approved formula, (limit:packet.contextBytes − the per-fact overhead) ÷ 6 = 19,744, exceeded limit:packet.textBytes. ${L11_EXIT_APPROVAL}: D2(a).`,
    {
      protects:
        'Keeps the excerpt setting within the text byte cap T4 applies to every excerpt, so a configured excerpt is never refused for its bytes.',
      effect:
        'Not enforced by the reviewer yet: L12 makes the config parser reject a larger setting. check:limits checks the default against it.',
      test: 'src/schema.test.ts > the excerpt hard maximum fits the text byte cap at three bytes a code unit',
    },
  ),
  derived(
    'packet.facts',
    'count',
    ['packet.contextBytes', 'packet.excerptCodeUnits', 'packet.identityBytes'],
    (context, excerpt, identity) =>
      Math.floor(
        context /
          (JSON_ESCAPE_BYTES * excerpt +
            2 * identity +
            Buffer.byteLength(JSON.stringify(FACT_SKELETON)) +
            1),
      ),
    "As many of the largest facts as limit:packet.contextBytes can hold, so one dependency's full facts always fit the context cap: the cap over the largest serialized fact, rounded down. A fact is FACT_SKELETON in src/limits.ts (72 bytes with its path and excerpt empty) plus the comma after it, an excerpt of limit:packet.excerptCodeUnits code units at JSON_ESCAPE_BYTES (6, the \\uXXXX escape, the most JSON can write for a code unit), and a path of at most limit:packet.identityBytes bytes, each at most 2 escaped (a quote). So ⌊120,585 ÷ (6 × 500 + 2 × 1,024 + 73)⌋ = 23. It follows the excerpt cap and the context cap (L11, Q1(a)). Approved by the maintainer on 2026-11-27 (L11, area 12, #383).",
    {
      protects:
        'Facts per dependency come from repository scanning; an unbounded count multiplies the context bytes and the excerpt checks.',
      effect:
        'More than limit:packet.facts facts for one dependency rejects the context with budget on context.',
      test: 'src/schema.test.ts > enforces the context fact count independently of excerpt and packet bounds',
    },
  ),
  // Workflow timeouts, copied from the YAML `timeout-minutes` of each job and step.
  configured(
    'workflow.dependabotReview.review.timeoutMinutes',
    21,
    'minutes',
    {
      setting: 'inputs.job_timeout_minutes',
      tradeoff:
        'Raise it when reviews hit the job timeout before evidence or analysis finish, at the cost of more Actions minutes and a longer wait for a slow review. Lower it to cap the Actions minutes a slow review can spend; evidence and analysis then get less time. Raising limits.evidence.deadlineMs or limits.analysis.requestTimeoutMs can raise its minimum.',
      maximum: 'job.timeoutMaxMinutes',
      minimum: 'job.timeoutMinMinutes',
    },
    "The adopter: a longer job spends more of their Actions minutes and leaves a PR waiting longer for its review, and a shorter one leaves less time for evidence and analysis. The reusable workflow's job_timeout_minutes input sets the job's timeout-minutes, and the review step's copies it; workflow expressions have no arithmetic, so the review's budget is this less the app-token step's timeout (limit:job.budget). The job setup (the action download) and the app-token post step's one revocation request are bounded by no register value; they run in the app-token step's minutes that step does not spend, and if they pass them the job timeout ends the review early, which fails closed. The runner still runs the post step after a job timeout, inside its cancel deadline (#487).",
    {
      protects:
        "The runner kills the job at its timeout-minutes, timed from the job's start, so the pipeline's deadlines must finish inside that wall-clock limit less the time before the review step.",
      effect:
        'The runner cancels the job when the timeout passes; the pipeline derives its job budget from this value less the app-token step, so its deadlines are set to end before it.',
      test: 'tests/reusable-workflow.test.ts > R10 bounds execution, serializes each PR in one waiting queue, and ignores no failure',
    },
    "approved by the user on 2026-11-30 (SPEC-limit-register, Job Timeout Input Amendment J2, #385), which made the reusable-workflow input the user admitted as configuration on 2026-11-17 (section 5, Resolved) the job's timeout; the default rose from 18 to 21 on 2026-12-19, the smallest whole number of minutes at which the publication reserve leaves the slowest case one model call of analysis time (G1 choice 10, #282)",
  ),
  derived(
    'workflow.dependabotReview.review.steps.1.timeoutMinutes',
    'minutes',
    ['workflow.dependabotReview.review.timeoutMinutes'],
    (job) => job,
    "The review step's timeout-minutes reads the same job_timeout_minutes input as the job's, so it is a copy of limit:workflow.dependabotReview.review.timeoutMinutes and never ends the review before the job timeout does; the review's own budget is limit:job.budget. Approved by the user on 2026-11-30 (SPEC-limit-register, Job Timeout Input Amendment J2, #385), in place of L11 item 10(b)'s step timeout, from which the job timeout was derived.",
    {
      protects:
        "Keeps the review step's timeout from cutting the review short of the job timeout the adopter set.",
      effect:
        'The runner cancels the step when the timeout passes; the job timeout, timed from an earlier start, passes first.',
      test: 'tests/reusable-workflow.test.ts > R10 bounds execution, serializes each PR in one waiting queue, and ignores no failure',
    },
  ),
  {
    id: 'appToken.maxRequests',
    value: 12,
    unit: 'count',
    protects:
      'Records how many GitHub requests the app-token action can make in its main step, so that step can carry a timeout derived from the request timeout.',
    basis: {
      kind: 'external',
      url: 'https://github.com/actions/create-github-app-token/blob/acaece7d8da19e4b5d04e168913c70a76932682e/lib/main.js',
      checked: '2026-12-28',
      platformValue: 12,
      margin:
        "none. In v3.5.0, main.js retries the token request with p-retry (retries: 3, so 4 attempts, only on a 5xx or network error); each attempt is GET /repos/{owner}/{repo}/installation through the @octokit/auth-app 8.3.1 hook (dist-src/hook.js), which repeats a JWT request once after a clock-skew 401, and POST /app/installations/{installation_id}/access_tokens on the plain request (dist-src/get-installation-authentication.js), which has no retry: 4 × (2 + 1) = 12. The post step's one DELETE /installation/token (lib/post.js) runs after the review step and is not counted here",
    },
    effect:
      'Not enforced: limit:workflow.dependabotReview.review.steps.0.timeoutMinutes is derived from it.',
    test: 'tests/reusable-workflow.test.ts > R10 bounds execution, serializes each PR in one waiting queue, and ignores no failure',
  },
  {
    id: 'appToken.retryWaitMs',
    value: 7_000,
    unit: 'milliseconds',
    protects:
      "Records the waits between the app-token action's token attempts, so that step's timeout covers them.",
    basis: {
      kind: 'external',
      url: 'https://github.com/actions/create-github-app-token/blob/acaece7d8da19e4b5d04e168913c70a76932682e/lib/main.js',
      checked: '2026-12-28',
      platformValue: 7_000,
      margin:
        'none. In v3.5.0, main.js sets only retries: 3, so p-retry 9.0.0 (the version its package-lock.json resolves) waits minTimeout × factor^(n − 1) before retry n with its defaults minTimeout 1,000, factor 2 and randomize false: 1,000 + 2,000 + 4,000 = 7,000 ms',
    },
    effect:
      'Not enforced: limit:workflow.dependabotReview.review.steps.0.timeoutMinutes is derived from it.',
    test: 'tests/reusable-workflow.test.ts > R10 bounds execution, serializes each PR in one waiting queue, and ignores no failure',
  },
  derived(
    'workflow.dependabotReview.review.steps.0.timeoutMinutes',
    'minutes',
    ['appToken.maxRequests', 'github.requestTimeoutMs', 'appToken.retryWaitMs'],
    (requests, requestMs, waitMs) => Math.ceil((requests * requestMs + waitMs) / 60_000),
    "The app-token step's timeout: its requests (limit:appToken.maxRequests), each allowed the reviewer's own GitHub request timeout (limit:github.requestTimeoutMs), and the waits between its attempts (limit:appToken.retryWaitMs), rounded up to whole minutes: ⌈(12 × 11,639 + 7,000) ÷ 60,000⌉ = 3. The action sets no request timeout of its own, so the step timeout is what bounds it. Added by the L11 item 10 review follow-up (2026-11-28, #383) in place of job.preStepAllowance, the user's 2026-11-11 allowance, which is deleted.",
    {
      protects:
        'The runner kills the app-token step at its timeout-minutes, so a stalled token request cannot spend the job timeout the review step needs.',
      effect:
        'The runner cancels the step when the timeout passes; the job fails before the review starts, which fails closed.',
      test: 'tests/reusable-workflow.test.ts > R10 bounds execution, serializes each PR in one waiting queue, and ignores no failure',
    },
  ),
  // Job timing, from budget.ts.
  derived(
    'job.budget',
    'milliseconds',
    [
      'workflow.dependabotReview.review.timeoutMinutes',
      'workflow.dependabotReview.review.steps.0.timeoutMinutes',
    ],
    (job, appToken) => (job - appToken) * 60_000,
    "The review's wall-clock budget: the job timeout (limit:workflow.dependabotReview.review.timeoutMinutes) less the app-token step's (limit:workflow.dependabotReview.review.steps.0.timeoutMinutes), in milliseconds, timed from the review step's start. Approved by the user on 2026-11-30 (SPEC-limit-register, Job Timeout Input Amendment J2, #385), in place of L11 item 10(b)'s review step timeout.",
    {
      protects:
        "The time the review step has before the job timeout, assuming the job setup and the app-token step fit the app-token step's timeout; every pipeline deadline is measured against it.",
      effect:
        "Not reached directly; it is the input to job.window, which sets the pipeline's deadlines.",
      test: 'src/budget.test.ts > reads the job budget and window per run, at the job timeout input',
    },
  ),
  {
    id: 'runner.startupMs',
    value: 386.95,
    unit: 'milliseconds',
    protects:
      'Records the in-step time before runStartup takes the job start: Node load, the relaunch and the startup self-check, so limit:job.preStartupAllowance can keep the job window inside the review step.',
    basis: {
      kind: 'measured',
      command: 'npm run probe:runtime-baseline',
      corpus:
        'after npm run build, 2 invocations of 5 runs each of the built action bundle with no workflow environment, so it relaunches, runs its startup self-check and exits 78 at the missing runtime inputs; Node 24.22.3 on Linux x64, 4 CPUs, a development container, not a hosted runner',
      statistic:
        'startupMs, the slowest run from the parent process start to the relaunched child exit, which follows right after runStartup takes the job start: 386.940 ms in the first of 3 invocations (its runs 297.4 to 386.9 ms), 329.583 and 315.153 ms in the others, so 386.940, rounded up to 2 decimals. Re-measured on 2026-11-30 with limit:runner.baselineBytes, after the register stopped serializing every change of the floor packet at load; the 2026-11-28 value was 740.17',
      headroom:
        'none: a platform property, not a demand; limit:job.preStartupAllowance applies the allowance of #467 for a runner 10 times slower',
      measured: '2026-11-30',
    },
    effect: 'Not enforced: limit:job.preStartupAllowance derives from it.',
    test: 'tests/probe-runtime-baseline/core.test.ts > the in-step startup runs from the parent start to the child exit, the slowest run kept',
  },
  derived(
    'job.preStartupAllowance',
    'milliseconds',
    ['runner.startupMs'],
    (startup) => Math.ceil(HARM_SLOWER_RUNNER * startup),
    `The in-step time before runStartup takes the job start, limit:runner.startupMs, on a runner HARM_SLOWER_RUNNER (10) times slower, the allowance of #467, rounded up: ⌈10 × 386.95⌉ = 3,870 ms. The review's timeout is on its step (limit:workflow.dependabotReview.review.steps.1.timeoutMinutes), which the runner times from the step's own start, so the action download and the app-token step count against the job timeout (limit:workflow.dependabotReview.review.timeoutMinutes), not this window (L11, item 10(b), approved 2026-11-28). The earlier 60,000 was the user's 2026-11-11 choice. ${L11_EXIT_APPROVAL}: D3(a), measured locally rather than on a hosted runner.`,
    {
      protects:
        "The pipeline clock starts at runStartup, after the review step has spent time on Node load, the relaunch and the self-check; this allowance keeps the window inside the step's timeout.",
      effect:
        'Shortens the job window by the allowance, so the analysis and freshness deadlines move earlier; it converts no outcome to success.',
      test: 'none: subtracted only inside job.window (src/budget.ts:9 and :15); the window is enforced by src/runtime.ts:187, covered by the existing test in src/runtime.test.ts:267, and the analysis deadline at src/pipeline.ts:500 is pinned by the existing deadline tests',
    },
  ),
  derived(
    'job.window',
    'milliseconds',
    ['job.budget', 'job.preStartupAllowance'],
    (budget, preStartup) => budget - preStartup,
    'The job window is the runner budget less the time spent before startup.',
    {
      protects:
        "Marks the end of the time the pipeline may use for reads and analysis, measured from job start and kept before the runner's timeout.",
      effect:
        "A freshness read started at or after the window is refused with budget and no request is sent; one still in flight is cut off with timeout. The always-run failure attempt's reads and write are the exception: they are sent after the window and bounded by the cancel grace instead (G1 requirement 9, #282; src/publication-transport.ts).",
      test: 'src/runtime.test.ts > refuses a freshness read after the job window without a request',
    },
  ),
  {
    id: 'publication.claimReadPages',
    value: 1,
    unit: 'count',
    protects:
      "Bounds how many pages of a head's commit statuses the claim store reads for one replay or confirm read, so a head crowded with other statuses ends in an error, never an unbounded scan.",
    basis: {
      kind: 'measured',
      command: 'gh api repos/<owner>/<repo>/commits/<sha>/statuses, run by hand on each head',
      corpus:
        'the heads of 9 Dependabot PRs of this repository (#554, #527, #526, #525, #524, #437, #427, #387, #172) and the last head of #577, on 2026-12-20 (#554, #527 and #526 first on 2026-12-19)',
      statistic:
        'no commit statuses on any head: CI and the newer check apps report through check runs, which the status list does not return',
      headroom:
        "one page of limit:github.pageSize (100) holds the reviewer's own records, at most 3 an attempt (pending, terminal, always-run), for 33 attempts after the source attempt. Approved by the maintainer on 2026-12-20 (G1 Task 3, #564, posted on #282)",
      measured: '2026-12-20',
    },
    effect:
      'The claim store reads at most this many status-list pages for one replay or confirm read; reaching it is a replay or ownership error (G1 requirement 4). It sizes limit:publication.maxRequests.',
    test: 'src/claims.test.ts > fails the replay read on %s, never unseen',
  },
  {
    id: 'publication.commentPageSize',
    value: 100,
    unit: 'count',
    protects:
      'Sets where the comment page-size ladder starts, so ordinary comments list a full page at a time and a heavy comment is resent at smaller sizes instead of failing the list (response size and memory).',
    basis: {
      kind: 'safety',
      reason:
        'The ladder\'s start: limit:github.pageSize, GitHub\'s per_page maximum for listing issue comments (https://docs.github.com/en/rest/issues/comments#list-issue-comments, "max 100"), as the compare ladder starts. Its divisor chain is 100, 50, 25, 5, 1, each size the one above divided by its smallest prime factor, so every size divides every larger one. Approved by the maintainer on 2026-12-20 (G1 Task 3, #564, posted on #282)',
    },
    effect:
      'The first comment page asks for this many; a page over limit:publication.commentList.maxResponseBytes is resent at the same offset at the next smaller size of the chain, and after each page that claims a next page the listing asks for the largest chain size dividing the comments read (G1 requirement 13).',
    test: 'src/publication-transport.test.ts > lists past heavy comments down the chain and back up, asking for each page by its offset',
  },
  {
    id: 'publication.commentListPages',
    value: 10,
    unit: 'count',
    protects:
      "Bounds the requests one comment listing makes, resends included, so comments too large to share a page fail the list closed instead of spending publication's requests, bytes and time without end.",
    basis: {
      kind: 'safety',
      reason:
        "A trade-off of comments of any size against requests, time and heap. At 10, any 6 comments list completely whatever their size or author, and up to 1,000 ordinary comments do. The worst case is every comment at maximum length (limit:github.comment.maxBodyBytes of control characters): the first page walks the chain to size 1 (5 requests), offsets 1 to 4 read one each, and offset 5 grows back to 5 and holds the sixth alone, so 10 requests; 7 comments can need 12. A check of every mix of maximum-length, quote-heavy and ordinary comments up to 8 comments found none costlier than all maximum-length. This repository's Dependabot PRs have at most 4 comments. Approved by the maintainer on 2026-12-20 (G1 Task 3, #564, posted on #282)",
    },
    effect:
      'A listing that needs more requests is a discovery error, never a truncated list (G1 requirement 13). It sizes limit:publication.maxRequests and limit:publication.maxTotalBytes.',
    test: 'src/publication-transport.test.ts > lists the recorded number of maximum-length comments within the page bound, and one more is an error',
  },
  {
    id: 'publication.commentList.maxResponseBytes',
    value: 2_097_152,
    unit: 'bytes',
    protects:
      'Bounds one comment-list response, so a page holding one comment at limit:github.comment.maxBodyBytes from any author fits, and a larger page is resent smaller instead of being read whole (response size and memory).',
    basis: {
      kind: 'measured',
      command:
        'npm run probe:response-size, run by hand in a test repository (committed with G1 Task 10, #571)',
      corpus:
        'one comment a page (per_page=1) listed with an App token, after one comment of limit:github.comment.maxBodyBytes (262,144 bytes) was created in each of 7 character classes (ASCII, <, a double quote, a backslash, a control character, U+2028, an astral emoji), in a private test repository on github.com, on 2026-12-20; the comments were then deleted, and the repository and run links stay out of this repository',
      statistic: 'the largest page: one comment of control characters, 1,576,149 bytes',
      headroom:
        '1.25 × 1,576,149 = 1,970,187, rounded up to 2 MiB. Approved by the maintainer on 2026-12-20 (G1 Task 3, #564, posted on #282)',
      measured: '2026-12-20',
    },
    effect:
      'A comment page over it is resent at the next smaller size; a page of size one over it, or an error body over it, is a discovery error (G1 requirement 13).',
    test: 'src/publication-transport.test.ts > lists one maximum-length comment of control characters on one page, over the GitHub response cap',
  },
  derived(
    'publication.maxRequests',
    'count',
    ['publication.claimReadPages', 'publication.commentListPages', 'freshness.readsPerCheck'],
    (claimPages, listPages, readsPerCheck) =>
      2 + claimPages * 10 + listPages * 2 + 1 + readsPerCheck * 8 + 4,
    "Every publication request at its page bound (G1 requirement 13): 2 App identity reads; limit:publication.claimReadPages × 10 status-list reads (the replay read, the post-pending lag re-read and 8 confirm reads); limit:publication.commentListPages × 2 (the stale-comment discovery and T3's list); 1 comment reread; limit:freshness.readsPerCheck × 8 check-point reads; and 4 writes (pending, comment, terminal and always-run). 2 + 10 + 20 + 1 + 24 + 4 = 61 at the defaults. The check after the terminal status and the always-run attempt cannot both run, so it over-reserves one check point, which is safe. Approved by the maintainer on 2026-12-20 (G1 Task 3, #564, posted on #282)",
    {
      protects:
        "Bounds the requests publication makes from a share no other reader borrows, so a looping or slow publisher cannot spend the pipeline's freshness reads.",
      effect:
        'The publication transport refuses a request past it without sending it (src/publication-transport.ts).',
      test: 'src/publication-transport.test.ts > refuses the publication request past its share without sending it',
    },
  ),
  derived(
    'publication.maxTotalBytes',
    'bytes',
    [
      'publication.maxRequests',
      'publication.commentListPages',
      'github.maxResponseBytes',
      'publication.commentList.maxResponseBytes',
    ],
    (requests, listPages, responseBytes, listBytes) =>
      (requests - 2 * listPages) * responseBytes + 2 * listPages * 2 * listBytes,
    "The response bytes of every publication request at its own response bound (G1 requirement 13): (61 − 20) × limit:github.maxResponseBytes for the responses that bound covers, plus 2 × 20 × limit:publication.commentList.maxResponseBytes for the comment-list requests, each counted at twice its bound, since a refused body is charged the bytes read up to the cut and can pass the bound by the chunk that crossed it, and with grow-back any of a listing's requests can be refused: 42,991,616 + 83,886,080 = 126,877,696 at the defaults. It is a byte counter, not a heap term. Approved by the maintainer on 2026-12-20 (G1 Task 3, #564, posted on #282)",
    {
      protects:
        'Bounds the response bytes publication reads, so large comments cannot spend the bytes later publication reads need.',
      effect:
        'The publication transport reads a response only within the bytes left; a body past them is refused, and the bytes read up to the cut stay charged.',
      test: 'src/publication-transport.test.ts > charges a refused comment page and its resend to the publication byte share',
    },
  ),
  {
    id: 'github.status.descriptionMaxChars',
    value: 140,
    unit: 'code units',
    protects:
      'Records the longest commit status description GitHub stores, so every description T2 writes, with its stale-comment and claim suffixes, is accepted whole.',
    basis: {
      kind: 'measured',
      command: 'npm run probe:publication',
      corpus:
        'commit statuses of 140 and 141 characters created by a private test App in a private test repository on github.com, on 2026-12-19 (G1 Task 2, #563); the repository and run links stay out of this repository',
      statistic: 'a 140-character description was stored whole; a 141-character one got 422',
      headroom:
        "none: GitHub rejects a longer description, and T2's longest is 111 characters. Approved by the maintainer on 2026-12-20 (G1 Task 3, #564, posted on #282)",
      measured: '2026-12-19',
    },
    effect:
      "Not enforced at run time: T2 writes only fixed ASCII texts and two safe integers, so a description's code units are its characters and none can pass it; the test pins the longest within it (G1 requirement 2).",
    test: 'src/status.test.ts > the longest description fits the measured description limit',
  },
  {
    id: 'publication.confirmLagMs',
    value: 2_000,
    unit: 'milliseconds',
    protects:
      'Gives a status record that GitHub has stored but not yet listed time to appear before the claim store reads the list again, so a lagging list does not end an owned run with an ownership error.',
    basis: {
      kind: 'measured',
      command: 'npm run probe:publication',
      corpus:
        'limit:probe.publication.lagSamples (10) commit statuses created by a private test App in a private test repository on github.com and listed until each appeared, on 2026-12-19 (G1 Task 2, #563); the repository and run links stay out of this repository',
      statistic:
        'the largest create-to-list lag of the samples, 280 ms (183 to 280 ms, every sample seen)',
      headroom:
        'about 7 times the largest sample, rounded to 2,000 ms: the delay is paid only when the first read misses the record, so a larger value costs nothing on a healthy run, and limit:job.timeoutFloorMinutes stays 9 up to 53,516 ms. It stays small because the always-run attempt can pay it inside limit:runner.cancelGraceMs. Approved by the maintainer on 2026-12-20 (G1 Task 3, #564, posted on #282)',
      measured: '2026-12-19',
    },
    effect:
      'The claim store waits this long before its one lag re-read of the status list (G1 requirement 6); it also sizes limit:job.timeoutFloorMinutes.',
    test: 'none: the claim store that waits it is wired in a later G1 task (#570), whose test pins the delay; until then it sizes limit:job.timeoutFloorMinutes, pinned by src/limits.test.ts > the job timeout floor holds every read before the config and the time before startup',
  },
  derived(
    'publication.preConfigRequests',
    'count',
    ['freshness.readsPerCheck'],
    (recheck) => 2 + 1 + recheck + 1 + (recheck + 1) + 1 + 1,
    'The publication requests G1 requirement 13 makes before the config is parsed, each read counted at one page: 2 App identity reads, the replay read, the pre-pending check point (limit:freshness.readsPerCheck reads), the pending write, the post-pending check point (limit:freshness.readsPerCheck reads and one status-list read), the post-pending lag re-read, and the stale-comment discovery: 2 + 1 + 3 + 1 + 4 + 1 + 1 = 13. Approved by the maintainer on 2026-12-19 (G1 planning duty 1, #282).',
    {
      protects:
        'Counts the publication requests made before the config is parsed, so the job timeout floor holds them before any adopter setting is known.',
      effect: 'Not enforced: it sizes limit:job.timeoutFloorMinutes.',
      test: 'src/limits.test.ts > the job timeout floor counts every term once, each on its own digit',
    },
  ),
  derived(
    'job.timeoutFloorMinutes',
    'minutes',
    [
      'freshness.startupReads',
      'freshness.entryReads',
      'freshness.readsPerCheck',
      'snapshot.preConfigReads',
      'publication.preConfigRequests',
      'github.requestTimeoutMs',
      'publication.confirmLagMs',
      'job.preStartupAllowance',
      'workflow.dependabotReview.review.steps.0.timeoutMinutes',
    ],
    (startup, entry, recheck, snapshot, publication, requestMs, lagMs, preStartup, appToken) =>
      Math.ceil(
        ((startup + entry + recheck + snapshot + publication) * requestMs + lagMs + preStartup) /
          60_000,
      ) + appToken,
    "The least job timeout that holds every GitHub request before the config is parsed, which no adopter setting can shorten: startup's workflow resolve (limit:freshness.startupReads), event verification (limit:freshness.entryReads), the entry recheck (limit:freshness.readsPerCheck), the snapshot reads up to the config blob (limit:snapshot.preConfigReads) and G1's pre-config publication requests (limit:publication.preConfigRequests), each at limit:github.requestTimeoutMs, with the lag re-read's delay (limit:publication.confirmLagMs) and limit:job.preStartupAllowance, summed in milliseconds and rounded up to whole minutes once, plus the app-token step's timeout: ⌈(26 × 11,639 + 2,000 + 3,870) ÷ 60,000⌉ + 3 = 9. Approved by the user on 2026-11-30 (SPEC-limit-register, Job Timeout Input Amendment J3, #385); the publication terms by the maintainer on 2026-12-19 (G1 planning duty 1, #282).",
    {
      protects:
        'Keeps a job timeout input from ending the job, or refusing its freshness reads, before the config is read, so a run with too small a value is rejected at the input instead of failing verification.',
      effect:
        'parseRuntime rejects a job-timeout-minutes input below it and the run fails closed before any read (L13, #385).',
      test: 'src/limits.test.ts > the job timeout floor holds every read before the config and the time before startup',
    },
  ),
  derived(
    'job.timeoutMinMinutes',
    'minutes',
    [
      'evidence.envelope.totalTimeoutMs',
      'freshness.readsPerCheck',
      'github.requestTimeoutMs',
      'analysis.requestTimeoutMs',
      'analysis.publicationReserveMs',
      'job.freshnessAllowance',
      'job.preStartupAllowance',
      'workflow.dependabotReview.review.steps.0.timeoutMinutes',
    ],
    (
      evidenceMs,
      recheckReads,
      requestMs,
      modelCallMs,
      publicationMs,
      freshnessMs,
      preStartup,
      appToken,
    ) =>
      Math.ceil(
        (evidenceMs +
          recheckReads * requestMs +
          modelCallMs +
          publicationMs +
          freshnessMs +
          preStartup) /
          60_000,
      ) + appToken,
    "The least job timeout at the run's settings that holds the evidence deadline (limit:evidence.envelope.totalTimeoutMs), the before-model recheck (limit:freshness.readsPerCheck reads of limit:github.requestTimeoutMs), one model call (limit:analysis.requestTimeoutMs), the publication reserve (limit:analysis.publicationReserveMs), the final freshness allowance (limit:job.freshnessAllowance) and limit:job.preStartupAllowance, summed in milliseconds and rounded up to whole minutes once, plus the app-token step's timeout. It mirrors limit:job.maxEvidenceDeadlineMs: at it, the evidence deadline is at or below its maximum and limit:job.maxAnalysisTimeMs holds one model call. Approved by the user on 2026-11-30 (SPEC-limit-register, Job Timeout Input Amendment J2, #385).",
    {
      protects:
        'Keeps a job timeout input from leaving less than one model call after the evidence deadline, so a run whose adopter left the deadline and the model timeout unset fails on the input it set instead of on them.',
      effect:
        'A job-timeout-minutes input below it, at the run settings, fails the review config with category limits naming the input (L13, #385).',
      test: 'src/limits.test.ts > the job timeout minimum holds the evidence deadline, one model call and what follows',
    },
  ),
  derived(
    'job.freshnessAllowance',
    'milliseconds',
    ['freshness.readsPerCheck', 'github.requestTimeoutMs'],
    (reads, requestMs) => reads * requestMs,
    "The final freshness check's sequential reads, each allowed the GitHub request timeout: limit:freshness.readsPerCheck × limit:github.requestTimeoutMs. Approved by the maintainer on 2026-11-27 (L11, #383).",
    {
      protects:
        "Reserves time at the end of the job window for the three sequential freshness reads, so the final re-verification finishes before the runner's timeout.",
      effect:
        'Analysis must end this long before the window end, since the analysis deadline is started + jobWindowMs() - freshnessAllowanceMs() (src/pipeline.ts).',
      test: 'src/pipeline.test.ts > ends analysis job.freshnessAllowance before the job window closes',
    },
  ),
  derived(
    'freshness.readsPerCheck',
    'count',
    [],
    () => 3,
    'A freshness recheck reads the workflow run, the pull request and the base-to-head comparison, one after another, from fixed call sites (reverifyReviewBinding, src/event.ts). Approved by the maintainer on 2026-11-27 (L11, #383).',
    {
      protects:
        "Counts the GitHub reads of one freshness recheck, so the freshness share and the evidence deadline's hard maximum reserve them.",
      effect:
        'Not enforced: it sizes limit:evidence.allocation.transport.freshness.maxRequests and limit:job.maxEvidenceDeadlineMs.',
      test: 'src/event.test.ts > a freshness recheck makes exactly freshness.readsPerCheck GitHub reads',
    },
  ),
  {
    id: 'freshness.watchIntervalMs',
    value: 60_000,
    unit: 'milliseconds',
    protects:
      "Sets how often the supersession watch runs T1's freshness check while evidence or model work is pending, so an obsolete run stops and frees the PR's concurrency group without spending the GITHUB_TOKEN quota other reviews share.",
    basis: {
      kind: 'safety',
      reason:
        "A judgment of quota against how long an obsolete run holds the group (G1 requirement 15). At 60 s a run makes at most 18 checks (54 reads) and an obsolete run holds the group 61 s typically, 130 s at worst (the interval plus 6 × limit:github.requestTimeoutMs); 30 s would cost 105 reads and lower limit:github.token.requestCapMax to 853, and 120 s would hold the group up to 190 s. Typical is one interval plus a check's three reads at about 300 ms each. Approved by the maintainer on 2026-12-20 (G1 Task 3, #564, posted on #282)",
    },
    effect:
      'The watch starts its next check this long after the previous one settles (src/pipeline.ts).',
    test: 'src/pipeline.test.ts > the watch attempts exactly freshness.watchChecks checks while work stays pending',
  },
  {
    id: 'freshness.watchChecks',
    value: 18,
    unit: 'count',
    protects:
      "Bounds the supersession watch's checks per run, so its reads have a fixed share and a fixed place in the GITHUB_TOKEN quota.",
    basis: {
      kind: 'safety',
      reason:
        "The checks that cover all pending work at the 21-minute default: ⌈(limit:job.window − limit:job.freshnessAllowance) ÷ limit:freshness.watchIntervalMs⌉ = ⌈(1,076,130 − 34,917) ÷ 60,000⌉ = ⌈17.35⌉ = 18 (src/limits.test.ts checks the arithmetic). It is fixed at that default, not recomputed for a run's timeout, so limit:github.token.requestCapMax and limit:research.githubQuota.reserve do not move with the adopter's setting; at the 59-minute maximum it covers the first 18 of 55.4 minutes and the checkpoints cover the rest. The plan listed it as derived; a derived entry would follow the run's timeout. Approved by the maintainer on 2026-12-20 (G1 Task 3, #564, posted on #282)",
    },
    effect: 'The watch stops after this many checks (src/pipeline.ts).',
    test: 'src/pipeline.test.ts > the watch attempts exactly freshness.watchChecks checks while work stays pending',
  },
  derived(
    'freshness.watch.maxRequests',
    'count',
    ['freshness.watchChecks', 'freshness.readsPerCheck'],
    (checks, reads) => checks * reads,
    "Every watch check's reads: limit:freshness.watchChecks × limit:freshness.readsPerCheck, 18 × 3 = 54 at the defaults (G1 requirement 15). Approved by the maintainer on 2026-12-20 (G1 Task 3, #564, posted on #282)",
    {
      protects:
        "Bounds the supersession watch's reads from a share of their own, so the watch can never starve the checkpoints' freshness share.",
      effect:
        'The GitHub transport refuses a watch read past it; a refused watch read changes nothing (src/runtime.ts).',
      test: "src/runtime.test.ts > the watch share is its own: refused past its size, apart from the checkpoints' share",
    },
  ),
  {
    id: 'freshness.watch.maxResponseBytes',
    value: 524_288,
    unit: 'bytes',
    protects:
      'Bounds one watch response, so a watch read that overlaps evidence reads and model calls adds only a bounded response to the heap (G1 requirement 15).',
    basis: {
      kind: 'measured',
      command:
        'npm run probe:response-size, run by hand in a test repository (committed with G1 Task 10, #571)',
      corpus:
        "the three freshness reads with the job token: the PR read with a maximum-length body and the run read with a maximum-length head_commit message, the two fields requirement 15 names, each in 7 character classes (ASCII, <, a double quote, a backslash, a control character, U+2028, an astral emoji), plus the three reads on 9 of this repository's Dependabot PRs (#554, #527, #526, #525, #524, #437, #427, #387, #172); other fields stayed ordinary; in a private test repository on github.com, on 2026-12-20, whose repository and run links stay out of this repository",
      statistic:
        'the largest response: the PR read with a 65,536-character body of control characters, 409,185 bytes',
      headroom:
        '1.25 × 409,185 = 511,482, rounded up to 512 KiB. Approved by the maintainer on 2026-12-20 (G1 Task 3, #564, posted on #282)',
      measured: '2026-12-20',
    },
    effect:
      'A watch response over it is refused, a failed watch read that changes nothing (src/runtime.ts). limit:evidence.readsInFlight reserves heap for one watch response at the larger limit:evidence.envelope.maxResponseBytes.',
    test: 'src/runtime.test.ts > refuses a watch response over its own cap, below the GitHub response cap',
  },
  derived(
    'freshness.watch.maxTotalBytes',
    'bytes',
    ['freshness.watch.maxRequests', 'freshness.watch.maxResponseBytes'],
    (requests, response) => requests * response,
    'Every watch read at its response cap: limit:freshness.watch.maxRequests × limit:freshness.watch.maxResponseBytes, 54 × 524,288 = 28,311,552 at the defaults. Approved by the maintainer on 2026-12-20 (G1 Task 3, #564, posted on #282)',
    {
      protects: 'Bounds the response bytes the supersession watch reads, from a share of its own.',
      effect:
        'The GitHub transport reads a watch response only within the bytes left (src/runtime.ts).',
      test: "src/runtime.test.ts > the watch share is its own: refused past its size, apart from the checkpoints' share",
    },
  ),
  derived(
    'freshness.startupReads',
    'count',
    [],
    () => 1,
    'Startup reads the workflow file once to resolve the workflow identity (resolveWorkflow, src/runtime.ts), a fixed call site. Approved by the maintainer on 2026-11-27 (L11, #383).',
    {
      protects: 'Counts the freshness reads startup makes, so the freshness share reserves them.',
      effect: 'Not enforced: it sizes limit:evidence.allocation.transport.freshness.maxRequests.',
      test: 'src/runtime.test.ts > startup resolves its workflow with exactly freshness.startupReads freshness reads',
    },
  ),
  derived(
    'freshness.entryReads',
    'count',
    [],
    () => 4,
    "Event verification reads the workflow, the run, the pull request and the base-to-head comparison once each with github-token (verifyCiEvent, src/event.ts). Its replay read goes to the claim store, which lists the head's commit statuses on GitHub with the App token (G1 requirement 4, #282); that read is publication's, counted in limit:publication.preConfigRequests, not the freshness share's. Approved by the maintainer on 2026-11-27 (L11, #383).",
    {
      protects:
        'Counts the GitHub reads of event verification, so the freshness share reserves them.',
      effect: 'Not enforced: it sizes limit:evidence.allocation.transport.freshness.maxRequests.',
      test: 'src/event.test.ts > entry verification makes exactly freshness.entryReads GitHub reads',
    },
  ),
  derived(
    'freshness.checksPerRun',
    'count',
    [],
    () => 4,
    'The pipeline rechecks freshness at entry, before research, before the model and before the handoff (src/pipeline.ts), fixed call sites with no loop. Approved by the maintainer on 2026-11-27 (L11, #383).',
    {
      protects:
        'Counts the freshness rechecks one run makes, so the freshness share reserves their reads.',
      effect: 'Not enforced: it sizes limit:evidence.allocation.transport.freshness.maxRequests.',
      test: 'src/pipeline.test.ts > a full run makes freshness.checksPerRun freshness checks',
    },
  ),
  derived(
    'evidence.readsInFlight',
    'count',
    [],
    () => 2,
    'Responses one run holds in flight at once: one evidence read and one supersession watch read. Every evidence read is awaited before the next starts: the collectors run in turn (src/packet.ts:97-99), the research stages in turn (src/research.ts:395-421), each reader refuses a second read while one is pending (for example src/github-read.ts:534-538 and src/evidence/advisory-read.ts:783-792), and no evidence code calls Promise.all; only analysis batches run concurrently (src/analysis/batches.ts). Approved by the maintainer on 2026-11-27 (L11, #383). G1 requirement 15 (#282) adds the watch read, which overlaps evidence reads and model calls with at most one in flight; counting it as a whole evidence response reserves more than limit:freshness.watch.maxResponseBytes needs (planning duty 4 of the G1 plan). Approved by the maintainer on 2026-12-20 (G1 Task 3, #564, posted on #282)',
    {
      protects:
        'Counts the response bodies the evidence phase parses at once, so the per-response heap bound multiplies by it.',
      effect:
        'Not enforced: it divides the evidence-phase heap for limit:runner.maxEvidenceResponseBytes.',
      test: 'src/pipeline.test.ts > a full run has at most evidence.readsInFlight evidence responses in flight',
    },
  ),
  // Evidence read envelope and its reader shares, from budget.ts.
  derived(
    'evidence.envelope.maxRequests',
    'count',
    [
      'evidence.allocation.transport.maxRequests',
      'evidence.allocation.session.maxRequests',
      'evidence.allocation.registry.maxRequests',
      'evidence.allocation.upstream.maxRequests',
      'evidence.allocation.advisory.maxRequests',
      'evidence.allocation.signals.maxRequests',
    ],
    sum,
    "The envelope's request cap is the sum of the six reader shares.",
    {
      protects:
        'Caps total GitHub and registry requests across all pre-analysis evidence reads, since GitHub requests share one rate limit and the evidence time is bounded.',
      effect:
        'No single check enforces this total; each reader is capped by its share, so the total is reached only when every share is spent and each then returns budget.',
      test: 'none: sum of the six reader shares (src/budget.ts:24, built from src/budget.ts:39-90); each reader stops at its own share (for example src/github-read.ts:396), and only budget.test.ts:53-54 and research.test.ts:414 read the total',
    },
  ),
  configured(
    'evidence.envelope.maxResponseBytes',
    MiB,
    'bytes',
    {
      setting:
        'internal: not a config field (L12, #384, decision 2(b)); kept internal by the compare file-list overflow amendment (#472, decided question 5)',
      maximum: 'runner.maxEvidenceResponseBytes',
    },
    'The adopter: a larger cap reads larger legitimate responses and spends more runner heap per read and a longer request timeout. Section 5 admitted the response cap as configuration on 2026-11-27 (L11, Q3(a), #383). The compare page of #472 no longer needs it: a comparison whose first page does not fit at one commit keeps its commits and loses only its file list, which evidence coverage §1 item 6 rules out raising the cap for (compare file-list overflow amendment, decided question 5).',
    {
      protects:
        'A response body is buffered before its size is checked, so one oversized response could exhaust runner memory; the cap bounds each response.',
      effect:
        'A response over the cap fails only its own read with budget and its body is cancelled; other reads continue.',
      test: 'src/evidence/npm-registry.test.ts > a response exactly at the envelope per-response cap reads; one byte more fails only that read',
    },
  ),
  derived(
    'evidence.envelope.maxTotalBytes',
    'bytes',
    [
      'evidence.allocation.transport.maxTotalBytes',
      'evidence.allocation.session.maxTotalBytes',
      'evidence.allocation.registry.maxTotalBytes',
      'evidence.allocation.upstream.maxTotalBytes',
      'evidence.allocation.advisory.maxTotalBytes',
      'evidence.allocation.signals.maxTotalBytes',
    ],
    sum,
    "The envelope's byte cap is the sum of the six reader shares' byte caps.",
    {
      protects:
        'Caps total response bytes across all pre-analysis evidence reads, so buffered responses cannot exhaust runner memory in aggregate.',
      effect:
        "Reached only when every share's byte cap is spent; each reader then returns budget, and no reader borrows from another.",
      test: "none: derived sum of the six share byte caps (src/budget.ts:23-29); no code compares against the envelope's maxTotalBytes itself (src/budget.ts:26 defines it, src/research.ts:99 uses each share's maxTotalBytes, and each share is enforced by its reader, e.g. src/evidence/npm-registry.ts:247).",
    },
  ),
  derived(
    'evidence.envelope.requestTimeoutMs',
    'milliseconds',
    [
      'github.processingTimeoutMs',
      'evidence.envelope.maxResponseBytes',
      'upstream.throughputBytesPerSecond',
    ],
    (processingMs, responseBytes, throughput) =>
      processingMs + Math.ceil((responseBytes * 1000) / throughput),
    "GitHub's processing timeout, limit:github.processingTimeoutMs, plus the time to read a body at the response cap, limit:evidence.envelope.maxResponseBytes, at the measured upstream throughput, limit:upstream.throughputBytesPerSecond, rounded up to the millisecond. A request that GitHub still processes is never cut off, and its largest admissible body has time to arrive. npm, OSV and PyPI document no server timeout, so their reads share GitHub's figure. The cap is the input, so the timeout follows it (L11, Q3(a)). Approved by the maintainer on 2026-11-27 (L11, #383).",
    {
      protects:
        'One stalled request must not hold the job until the runner kills it; the timeout frees the time for the reads that follow, including freshness reads.',
      effect:
        'The request is aborted with the fixed timeout reason and its reader stops with that reason, keeping the evidence it already collected.',
      test: 'src/runtime.test.ts > times a freshness read made %s out at the smaller of the request timeout and the time left',
    },
  ),
  configured(
    'evidence.envelope.totalTimeoutMs',
    240_000,
    'milliseconds',
    {
      setting: 'limits.evidence.deadlineMs',
      tradeoff:
        "Raise it when evidence is not checked within the review's limits because research ran out of time, at the cost of run time; a longer deadline can need a larger job_timeout_minutes. Lower it to end research sooner and shorten reviews, with more evidence left unchecked.",
      maximum: 'job.maxEvidenceDeadlineMs',
    },
    'The adopter: a longer deadline buys research coverage with run time, and a shorter one fails research sooner. Section 5 admitted the evidence deadline as configuration on 2026-11-17, with the job budget.',
    {
      protects:
        "The shared evidence deadline keeps every pre-analysis read inside the job window, so analysis and the final freshness check keep their time before the runner's timeout.",
      effect:
        "Once the time is spent, a reader's next request is refused with budget or cut off with timeout, and the evidence already collected is kept.",
      test: 'src/runtime.test.ts > limits a late request to the time left in the total deadline',
    },
  ),
  derived(
    'job.maxEvidenceDeadlineMs',
    'milliseconds',
    [
      'job.window',
      'freshness.readsPerCheck',
      'github.requestTimeoutMs',
      'analysis.requestTimeoutMs',
      'analysis.publicationReserveMs',
      'job.freshnessAllowance',
    ],
    (window, recheckReads, requestMs, modelCallMs, publicationMs, freshnessMs) =>
      window - recheckReads * requestMs - modelCallMs - publicationMs - freshnessMs,
    'The latest the evidence deadline may fall so one full model call still fits: limit:job.window less what must follow evidence, which is the before-model recheck (limit:freshness.readsPerCheck sequential reads of limit:github.requestTimeoutMs, exempt from the evidence deadline), one model call (limit:analysis.requestTimeoutMs), the publication reserve (limit:analysis.publicationReserveMs) and the final freshness allowance (limit:job.freshnessAllowance). Approved by the maintainer on 2026-11-27 (L11, Q4(a), #383).',
    {
      protects:
        'Keeps an adopter setting of the evidence deadline from taking the time analysis needs for one model call, the recheck before it, publication, and the final freshness check.',
      effect:
        "The config parser rejects a larger evidence deadline, evaluated at the file's settings, with category limits (src/config.ts, L12, #384); check:limits evaluates the register at this value.",
      test: 'src/config.limits.test.ts > $name above its hard maximum at the defaults fails with category limits, and the maximum passes',
    },
  ),
  derived(
    'evidence.allocation.transport.maxRequests',
    'count',
    [
      'evidence.allocation.transport.snapshot.maxRequests',
      'evidence.allocation.transport.freshness.maxRequests',
    ],
    sum,
    'The transport share is the snapshot requests plus the reserved freshness requests.',
    {
      protects:
        'Caps GitHub snapshot and freshness requests together against the shared GitHub rate limit.',
      effect:
        'Each part is capped separately; the transport total is reached only when both are spent, and then each read returns budget.',
      test: 'none: sum of the snapshot and freshness shares; runtime.ts compares each share separately (src/runtime.ts:186 ++spent.requests > limits.maxRequests, with limits = w2GithubLimits().snapshot or .freshness, runtime.ts:16-21), and budget.test.ts:62-64 only asserts the sum',
    },
  ),
  derived(
    'evidence.allocation.transport.maxTotalBytes',
    'bytes',
    [
      'evidence.allocation.transport.snapshot.maxTotalBytes',
      'evidence.allocation.transport.freshness.maxTotalBytes',
    ],
    sum,
    'The transport byte share is the snapshot bytes plus the reserved freshness bytes.',
    {
      protects:
        'Caps GitHub snapshot and freshness response bytes together against runner memory and transfer.',
      effect:
        'Each part is capped separately; the transport byte total is reached only when both are spent, and then the next read returns budget.',
      test: 'none: sum of the snapshot and freshness byte shares; runtime.ts caps each share separately (src/runtime.ts:211 uses limits.maxTotalBytes of the share), and budget.test.ts:65-67 only asserts the sum',
    },
  ),
  configured(
    'evidence.allocation.transport.snapshot.maxRequests',
    200,
    'count',
    {
      setting: 'limits.githubRequests.snapshot',
      tradeoff:
        "Raise it when the review can't read all the repository files it needs, as happens with deep paths, at the cost of quota. Lower it to spend less quota reading your repository.",
      maximum: 'github.token.requestCapMax',
      minimum: 'snapshot.fixedReads',
      joint: true,
    },
    "The adopter: snapshot reads spend the adopter's GITHUB_TOKEN quota, and tree reads grow with path depth (src/snapshot.ts), so no structural bound exists. It extends section 5's GitHub request cap (L11, Q6(a)).",
    {
      protects:
        'Caps snapshot reads (repository, commit, trees, blobs) so a heavy snapshot cannot use the freshness share or the GitHub rate limit.',
      effect: 'The read past the share is refused with budget before any request is sent.',
      test: 'src/runtime.test.ts > an exhausted snapshot share cannot starve freshness reads, and the reverse',
    },
  ),
  retainedSetting(
    'evidence.allocation.transport.snapshot.maxTotalBytes',
    'limits.evidenceBytes.snapshot',
    9 * MiB,
    'bytes',
    {
      tradeoff:
        "Raise it when the review can't read all the repository files it needs on a large repository. Lower it to leave more memory for the review packet.",
      protects:
        'Caps snapshot response bytes so a heavy snapshot cannot use the freshness bytes or runner memory.',
      effect:
        "A read that would pass the share's remaining bytes returns budget and is not returned as available; the freshness share is unaffected.",
      test: "src/runtime.test.ts > stops a %s read at that share's byte limit and leaves the other share alone",
    },
  ),
  derived(
    'evidence.allocation.transport.freshness.maxRequests',
    'count',
    [
      'freshness.startupReads',
      'freshness.entryReads',
      'freshness.checksPerRun',
      'freshness.readsPerCheck',
    ],
    (startup, entry, checks, perCheck) => startup + entry + checks * perCheck,
    'Every freshness read one run makes: limit:freshness.startupReads at startup, limit:freshness.entryReads to verify the event, and limit:freshness.checksPerRun rechecks of limit:freshness.readsPerCheck reads each. A failed freshness read is an internal failure, never a stale head, so the share lets every one of them run. Each count comes from fixed call sites and is pinned by a test. Approved by the maintainer on 2026-11-27 (L11, #383).',
    {
      protects:
        'Reserves requests for freshness checks (workflow, run, PR, comparison) so a heavy snapshot cannot prevent the checks that keep a finished review valid.',
      effect:
        'The request past the share is refused with budget and no request is sent; a failed freshness read is an internal failure, never a stale head.',
      test: 'src/runtime.test.ts > an exhausted snapshot share cannot starve freshness reads, and the reverse',
    },
  ),
  derived(
    'evidence.allocation.transport.freshness.maxTotalBytes',
    'bytes',
    ['evidence.allocation.transport.freshness.maxRequests', 'github.maxResponseBytes'],
    (requests, responseBytes) => requests * responseBytes,
    'Every freshness read may return a response at the cap, limit:github.maxResponseBytes, and a freshness read that runs out fails the job closed, so the share holds limit:evidence.allocation.transport.freshness.maxRequests full responses. Approved by the maintainer on 2026-11-27 (L11, #383).',
    {
      protects:
        'Reserves response bytes for freshness checks so a heavy snapshot cannot starve the checks that keep a finished review valid.',
      effect:
        "A read that would pass the share's remaining bytes returns budget; the snapshot share is unaffected.",
      test: "src/runtime.test.ts > stops a %s read at that share's byte limit and leaves the other share alone",
    },
  ),
  configured(
    'evidence.allocation.session.maxRequests',
    160,
    'count',
    {
      setting: 'limits.githubRequests.session',
      tradeoff:
        "Raise it when the review can't read all of a PR's lockfiles and workflow files, at the cost of quota; it must leave room for limit:w2.session.maxPages file-list pages. Lower it to spend less quota on them, with fewer of the PR's package changes found.",
      maximum: 'github.token.requestCapMax',
      joint: true,
    },
    "The adopter: session reads spend the adopter's GITHUB_TOKEN quota, and each file read costs a commit, one tree per path segment and a blob (src/github-read.ts), so no structural bound exists. It extends section 5's GitHub request cap (L11, Q6(a)) and must leave room for limit:w2.session.maxPages file-list pages.",
    {
      protects:
        'Caps requests of the GitHub evidence session reader so one review cannot exceed the GitHub rate limit or the evidence time.',
      effect:
        'The request past the cap returns budget and no request is sent; other readers are not borrowed from.',
      test: 'src/github-read.test.ts > the session stops at exactly evidence.allocation.session.maxRequests requests',
    },
  ),
  retainedSetting(
    'evidence.allocation.session.maxTotalBytes',
    'limits.evidenceBytes.session',
    12 * MiB,
    'bytes',
    {
      tradeoff:
        "Raise it when the review stops reading a PR's lockfiles or workflow files because they are large. Lower it to leave more memory for the review packet.",
      protects: 'Caps response bytes of the GitHub evidence session reader against runner memory.',
      effect:
        "A response past the share's remaining bytes returns budget and the reader stops; other shares are unaffected.",
      test: 'src/github-read.test.ts > the session refuses the read that passes evidence.allocation.session.maxTotalBytes',
    },
    // The session cannot open with a share below one response (createGithubReadSession), so the
    // share's minimum is the session's response cap (L12 review, #384; pending maintainer approval).
    'w2.session.maxResponseBytes',
  ),
  {
    id: 'evidence.allocation.registry.maxRequests',
    value: 640,
    unit: 'count',
    protects:
      'Caps npm registry detail requests for one review so a large dependency set cannot spend the shared evidence time on registry reads. These go to registry.npmjs.org, never to the GitHub quota.',
    basis: {
      kind: 'measured',
      ...B12_FIT,
      statistic:
        'the ×10 value of the former fixed share, under which every collected corpus PR completed; the largest used 216 reads',
      headroom: 'about 3× the largest measured demand',
    },
    effect:
      'The ceiling of the scaled collection registry share; the request past the computed share returns budget and no request is sent.',
    test: 'src/evidence/npm-registry.test.ts > the registry request share allows exactly its count and refuses the next read unsent',
  },
  fitted(
    'collection.share.registry.requests.base',
    5,
    'count',
    '1.25 × the highest demand among the one-to-three-member PRs (4 reads on #172), rounded up',
    {
      protects:
        'Sets the collection registry share a change with no npm members gets, before the per-member rate is added.',
      effect:
        'The share starts here; the npm member rate adds to it, rounded up and capped at limit:evidence.allocation.registry.maxRequests.',
      test: 'src/budget.test.ts > the collection registry share scales with npm members and stops at its ceiling',
    },
  ),
  fitted(
    'collection.share.registry.requests.rate.npm',
    2.5,
    'count',
    '1.25 × the highest measured demand per npm member: 1.6 to 2.0 reads per member across the corpus',
    {
      protects:
        'Grows the collection registry share with each npm member, so a large lockfile change keeps its install-script and vulnerability coverage and a small one fails faster.',
      effect:
        'Adds rate times the npm member count to the share, rounded up and capped at the ceiling.',
      test: 'src/budget.test.ts > the collection registry share scales with npm members and stops at its ceiling',
    },
  ),
  retainedSetting(
    'evidence.allocation.registry.maxTotalBytes',
    'limits.evidenceBytes.registry',
    4 * MiB,
    'bytes',
    {
      tradeoff:
        "Raise it when npm package details are not checked within the review's limits. Lower it to leave more memory for the review packet.",
      protects:
        'Caps response bytes of npm registry detail reads so they cannot exhaust runner memory or the envelope.',
      effect:
        "A response past the share's remaining bytes returns budget and the reader stops; other shares are unaffected.",
      test: 'src/evidence/npm-registry.test.ts > the registry byte share allows exactly its total and refuses the read that exceeds it',
    },
    // The reader refuses a share below one response (src/evidence/npm-registry.ts:76).
    'evidence.envelope.maxResponseBytes',
  ),
  configured(
    'evidence.allocation.upstream.maxRequests',
    240,
    'count',
    {
      setting: 'limits.githubRequests.upstream',
      tradeoff:
        'Raise it when a review ends incomplete because upstream lookups ran out of requests, on a PR of any size, at the cost of quota and time. Lower it to spend less quota on release notes. It is also the maximum of limits.coverage.tagCandidates.',
      maximum: 'github.token.requestCapMax',
      joint: true,
    },
    "The adopter: upstream research reads are mostly GitHub reads on the adopter's GITHUB_TOKEN quota, and no GitHub latency is recorded, so no time derivation exists. It is section 5's GitHub request cap, which covers research requests (approved 2026-11-17; joint hard maximum L11, Q6(a), #383).",
    {
      protects:
        'Caps upstream research requests (GitHub and registry lookups) that scale with the changed group, so a large group cannot take the shared evidence time or the GitHub rate limit.',
      effect:
        'What the lookups a review requires can use, whatever the size of the change; optional ones stop at the scaled upstream request share, whose ceiling this is. The upstream reader stops with budget at whichever applies, and the stage keeps the evidence already gathered.',
      test: 'src/evidence/upstream-read.test.ts > upstream reader spends exactly its request share and refuses the request past it',
    },
  ),
  derived(
    'evidence.allocation.upstream.maxTotalBytes',
    'bytes',
    ['evidence.envelope.totalTimeoutMs', 'upstream.throughputBytesPerSecond'],
    (totalMs, throughput) => Math.floor(((totalMs / 1000) * throughput) / 2),
    'Half of what the upstream reader can read in the evidence window at the measured upstream throughput (limit:upstream.throughputBytesPerSecond, 640,000 bytes/s on the #462 uv PRs, reproduced by npm run probe:upstream-throughput): limit:evidence.envelope.totalTimeoutMs ÷ 1,000 × 640,000 ÷ 2 = 240 × 640,000 ÷ 2 = 76,800,000 bytes, rounded down, about 120 s of upstream reads; the halving leaves a margin for slower responses. Research runs upstream, then advisories, then signals, one after another, on the one limit:evidence.envelope.totalTimeoutMs deadline: this ceiling and the advisory ceiling (limit:evidence.allocation.advisory.maxRequests) each take half the window at the measured throughput and latency, so together they use the whole window at worst, and signals relies on neither reaching its ceiling. Signals has no time share of its own: its npm publish-time and registry ceilings (2 × limit:packet.changes each, L11 #383) are counts, not sized to the time left, and its reads run one at a time, so on a large npm change the signals readers can stop at the evidence deadline, refused with budget, before they reach their shares. With the derived base of about 29 MiB, the per-member rate reaches it at 62 members ((76,800,000 − 30,408,704) ÷ 750,000 ≈ 61.9). Approved by the maintainer on 2026-11-27, #467; derived rather than written as a value on review of #468; the throughput became a register input with its probe command on 2026-11-27 (L11, #383). It follows the evidence deadline setting (L11, Q1).',
    {
      protects:
        'Caps response bytes of upstream research reads, the ceiling of the per-member upstream byte share, so they cannot take more of the evidence time or runner memory than the evidence window can read.',
      effect:
        "The ceiling of the scaled upstream byte share; a response past the share's remaining bytes is refused with budget and the upstream reader stops.",
      test: 'src/evidence/upstream-read.test.ts > upstream reader accepts a byte share exactly and refuses the byte past it',
    },
  ),
  derived(
    'evidence.allocation.advisory.maxRequests',
    'count',
    ['evidence.envelope.totalTimeoutMs', 'osv.slowestResponseMs'],
    (totalMs, slowest) => Math.floor(totalMs / slowest / 2),
    'The evidence window, limit:evidence.envelope.totalTimeoutMs, divided by the slowest measured OSV response (limit:osv.slowestResponseMs, 541 ms, reproduced by npm run probe:osv-latency), halved for margin and rounded down: 240,000 ÷ 541 = 443.6, halved 221.8, so 221 sequential lookups fit in half the window, about 120 s of OSV. Research runs upstream, then advisories, then signals, one after another, on the one limit:evidence.envelope.totalTimeoutMs deadline: this ceiling and the upstream byte ceiling (limit:evidence.allocation.upstream.maxTotalBytes) each take half the window at the measured throughput and latency, so together they use the whole window at worst, and signals relies on neither reaching its ceiling. Signals has no time share of its own: its npm publish-time and registry ceilings (2 × limit:packet.changes each, L11 #383) are counts, not sized to the time left, and its reads run one at a time, so on a large npm change the signals readers can stop at the evidence deadline, refused with budget, before they reach their shares. Approved by the maintainer on 2026-11-27, #467; the latency became a register input with its probe command on 2026-11-27 (L11, #383). It follows the evidence deadline setting (L11, Q1).',
    {
      protects:
        'Caps advisory lookups, the ceiling of the per-member advisory share, so a large group cannot take more of the shared evidence time than its lookups can use.',
      effect:
        'The ceiling of the scaled advisory request share; requests past the share return budget, and the stage keeps the advisory evidence already read.',
      test: 'src/evidence/advisory-read.test.ts > advisory reader spends exactly its request share and refuses the lookup past it',
    },
  ),
  retainedSetting(
    'evidence.allocation.advisory.maxTotalBytes',
    'limits.evidenceBytes.advisory',
    5 * MiB,
    'bytes',
    {
      tradeoff:
        "Raise it when security advisories are not checked within the review's limits. Lower it to leave more memory for the review packet.",
      protects: 'Caps response bytes of advisory reads so they cannot exhaust runner memory.',
      effect:
        "A response past the share's remaining bytes is refused with budget and the advisory reader stops.",
      test: 'src/evidence/advisory-read.test.ts > advisory reader accepts a byte share exactly and refuses the byte past it',
    },
  ),
  derived(
    'evidence.allocation.signals.maxRequests',
    'count',
    [
      'evidence.allocation.signals.readers.malware.maxRequests',
      'evidence.allocation.signals.readers.publishTimes.maxRequests',
      'evidence.allocation.signals.readers.registry.maxRequests',
      'evidence.allocation.signals.readers.metadata.maxRequests',
      'evidence.allocation.signals.readers.upstream.maxRequests',
    ],
    sum,
    "The signals share is the sum of its five readers' request caps.",
    {
      protects:
        "Caps the signals stage's total requests across its five readers so the stage stays inside the envelope.",
      effect: 'Reached only when all five readers are spent; each then returns budget.',
      test: 'none: sum of the five signal reader shares (src/budget.ts:70); the signals stage passes it to enrichPolicySignals (src/research.ts:275), which reads only maxAttempts (src/evidence/policy-signals.ts:171-172), and each reader stops at its own share (for example src/evidence/policy-signals-read.ts:228)',
    },
  ),
  derived(
    'evidence.allocation.signals.maxTotalBytes',
    'bytes',
    [
      'evidence.allocation.signals.readers.malware.maxTotalBytes',
      'evidence.allocation.signals.readers.publishTimes.maxTotalBytes',
      'evidence.allocation.signals.readers.registry.maxTotalBytes',
      'evidence.allocation.signals.readers.metadata.maxTotalBytes',
      'evidence.allocation.signals.readers.upstream.maxTotalBytes',
    ],
    sum,
    "The signals byte share is the sum of its five readers' byte caps.",
    {
      protects:
        "Caps the signals stage's total response bytes across its five readers against runner memory.",
      effect: "Reached only when all five readers' byte caps are spent; each then returns budget.",
      test: 'none: sum of the five signal reader byte shares (src/budget.ts:71); the signals stage passes it to enrichPolicySignals (src/research.ts:275), which reads only maxFindings and maxRetainedBytes (src/evidence/policy-signals-evidence.ts:192-194), and each reader stops at its own byte share',
    },
  ),
  derived(
    'evidence.allocation.signals.readers.malware.maxRequests',
    'count',
    ['packet.changes'],
    (changes) => 2 * changes,
    'An unpaginated, single-URL malware lookup takes 2 requests per change (an Actions or pip stored-name discovery, then the versioned query; npm takes 1), for at most limit:packet.changes changes: 2 × 160 = 320. A long pip spelling set that overflows the discovery URL cap, or a lookup that paginates, can take more; the fitted malware share binds long before this ceiling. Approved by the maintainer on 2026-11-27, #467.',
    {
      protects:
        'Caps malware-signal lookups, the ceiling of the per-member malware share, so the signals stage cannot exhaust the envelope.',
      effect:
        'The ceiling of the scaled malware request share; the lookup past the share returns budget and the malware reader stops, keeping results already read.',
      test: 'src/evidence/advisory-read.test.ts > malware reader spends exactly its request share and refuses the lookup past it',
    },
  ),
  retainedSetting(
    'evidence.allocation.signals.readers.malware.maxTotalBytes',
    'limits.evidenceBytes.malwareSignal',
    1.5 * MiB,
    'bytes',
    {
      tradeoff:
        "Raise it when the malware check is not completed within the review's limits. Lower it to leave more memory for the review packet.",
      protects: 'Caps malware-signal response bytes so they cannot exhaust runner memory.',
      effect: "A response past the share's remaining bytes returns budget and the reader stops.",
      test: 'src/evidence/advisory-read.test.ts > malware reader accepts a byte share exactly and refuses the byte past it',
    },
  ),
  derived(
    'advisory.discovery.pageSize',
    'count',
    ['github.pageSize'],
    copy,
    'Discovery starts at the per_page maximum GitHub documents for the global advisories list, limit:github.pageSize (https://docs.github.com/en/rest/security-advisories/global-advisories#list-global-security-advisories, "max 100"), so record sets that fit read in the fewest pages. A page that does not fit limit:evidence.envelope.maxResponseBytes, as the 100-record pillow discovery page of 1,009,662 bytes nearly did, is retried at the same cursor down the page-size ladder (DISCOVERY_PAGE_SIZES, src/evidence/advisory-read.ts) instead of failing the read, as the compare and release ladders do (#471). Approved by the maintainer on 2026-11-27 (L11, E6, #383).',
    {
      protects:
        'The start size of the discovery page-size ladder is bounded, so a discovery page of heavily advised packages that does not fit the per-response cap is retried smaller instead of failing the read (response size and memory).',
      effect:
        'Discovery asks for this many records per page and follows every page under the cursor rules. A page over the per-response cap is resent at the same cursor at the next smaller size of the ladder, and the rest of the query keeps that size; only a 200 page is resent, and an error body over the cap fails as budget. Each resend is a charged request, and the oversized body it replaces stays charged to limit:evidence.allocation.advisory.maxTotalBytes, up to limit:evidence.envelope.maxResponseBytes plus the chunk that crossed it, so at the defaults the 5 MiB share holds at most 4 such bodies. A page over the cap at size 1 fails the read with budget.',
      test: 'src/evidence/advisory-read.name-forms.test.ts > a discovery page over the response cap is retried at the same cursor at the next smaller page size',
    },
  ),
  {
    id: 'advisory.discovery.urlBytes',
    value: 5_694,
    unit: 'bytes',
    protects:
      'Discovery URLs stay within the longest URL GitHub accepted on the global advisories endpoint. Batch URLs reuse it through limit:advisory.batch.urlBytes.',
    basis: {
      kind: 'external',
      url: 'https://github.com/andrewpucci/dependency-update-advisor/issues/390',
      checked: '2026-11-26',
      platformValue: 5_694,
      margin:
        'none: GitHub documents no URL limit, so the cap is the longest URL its global advisories endpoint answered 200 in the C3 batching probe (npm run probe:batching over the L8 corpus targets, 2026-11-26): npm batch URLs up to 5,694 bytes were answered and 414 came from 8,893 bytes. The limit belongs to the host, not the query: the earlier discovery points (200 at 4,371, 414 at 8,259) agree with it. Approved by the maintainer on 2026-11-27 (L11, Q12(a), #383). A first URL is filled to the cap with no room reserved for a cursor, and a query whose continuation URL overflows it is resplit (L11 exit D4(a), approved by the maintainer on 2026-11-28, #383).',
      probe: {
        command: 'npm run probe:batching',
        repositoryType:
          "GitHub's public global advisory database (api.github.com/advisories); the targets file names the corpus targets, and the report holds lengths and counts only",
      },
    },
    effect:
      'Spellings split across as many discovery requests as the cap requires, each first URL filled to the cap. A continuation URL over it is never sent: the query is split in half and each half read again from its first page (L11 exit D4(a)); a query of one value cannot overflow, since its value and cursor are each at most limit:packet.identityBytes, and would be budget.',
    test: 'src/evidence/advisory-read.name-forms.test.ts > a continuation URL of exactly the cap is followed; one byte longer is resplit, never sent',
  },
  configured(
    'advisory.discovery.spellingCeiling',
    243,
    'count',
    {
      setting: 'limits.coverage.pipSpellings',
      tradeoff:
        'Raise it when Python packages with many separators in their names, such as dashes, dots and underscores, are reported unsupported, at the cost of advisory requests (limit:evidence.allocation.advisory.maxRequests) and time. Each extra separator needs about three times the setting, so a raise covers fewer names than it suggests. Lower it to spend fewer advisory requests on such names.',
      maximum: 'advisory.discovery.spellingCeilingMax',
    },
    'The adopter: a PyPI name with n separators has 3^n spellings, every one a discovery query, so a larger setting covers names with more separators at the cost of the shared advisory request share (limit:evidence.allocation.advisory.maxRequests) and the time it takes; names past it stay unsupported. npm run probe:name-separators over the PyPI simple index (951,539 names, 2026-11-28) found 6,089 (0.64%) with more than 5 separators, up to 28, so the default of 243 (3^5) leaves them unsupported. Coverage bound category (L11, Q9(a)); approved as configuration on 2026-11-28 (L11, item 4(a), #383).',
    {
      protects:
        'A pip name with many separators cannot fan out into an unbounded number of discovery requests.',
      effect:
        'A name whose separators give more spellings than the setting allows is unsupported before any request.',
      test: 'src/evidence/advisory-read.name-forms.test.ts > a name over the spelling ceiling sends no request',
    },
    L11_STOPS_APPROVAL,
  ),
  derived(
    'advisory.discovery.spellingCeilingMax',
    'count',
    ['advisory.discovery.urlBytes', 'evidence.allocation.advisory.maxRequests'],
    (urlBytes, requests) => {
      const room = urlBytes - DISCOVERY_URL_TEXT.fixedBytes;
      let separators = 0;
      while (spellingRequests(separators + 1, room) <= requests) separators += 1;
      return PIP_SEPARATOR_COUNT ** separators;
    },
    'The hard maximum of limit:advisory.discovery.spellingCeiling: the largest 3^n for which every spelling of the shortest name with n separators (one character per part), for both query kinds, fits the advisory request share, limit:evidence.allocation.advisory.maxRequests. Each first URL has limit:advisory.discovery.urlBytes less the fixed URL text (DISCOVERY_URL_TEXT, 83 bytes) of room, 5,611 bytes at the defaults, with no cursor headroom since L11 exit D4(a), and each spelling takes 2n + 1 bytes and its 3-byte encoded comma (spellingRequests). At the defaults n = 9 needs 156 requests and n = 10 needs 508, against 221, so the maximum is 3^9 = 19,683. Longer names need more requests, so the maximum covers only the shortest names in full; a setting at it can spend the whole advisory share on one target. It follows the request share and URL settings. Approved by the maintainer on 2026-11-28 (L11, item 4(a), #383).',
    {
      protects:
        'Keeps an adopter setting of the spelling ceiling from fanning one name out past the advisory request share.',
      effect:
        "The config parser rejects a larger ceiling, evaluated at the file's settings, with category limits (src/config.ts, L12, #384); check:limits evaluates the register at this value.",
      test: 'src/evidence/advisory-read.name-forms.test.ts > the spelling ceiling maximum is the largest power of three whose shortest spellings fit the advisory share',
    },
  ),
  // Request batching values, approved by the user on 2026-11-26 from the C3 probe run (#390).
  {
    id: 'advisory.batch.maxTargets',
    value: 1_000,
    unit: 'count',
    protects:
      'A versioned advisory batch never lists more targets than GitHub documents for one `affects` filter.',
    basis: {
      kind: 'external',
      url: 'https://docs.github.com/en/rest/security-advisories/global-advisories',
      checked: '2026-11-26',
      platformValue: 1_000,
      margin:
        'none: the documented maximum is the ceiling; on real targets the URL cap (limit:advisory.batch.urlBytes) binds long before this count',
    },
    effect:
      'A batch holds at most this many targets; the next target starts another batch, and a batch is never refused for its count.',
    test: 'src/evidence/batches.test.ts > a batch holds exactly the register maximum of targets, and one more starts another batch',
  },
  derived(
    'advisory.batch.urlBytes',
    'bytes',
    ['advisory.discovery.urlBytes'],
    copy,
    'Batch URLs reuse the discovery URL cap (user-approved 2026-11-26), which is the longest accepted URL of the same probe (L11, Q12(a), 2026-11-27, #383). The C3 probe (`npm run probe:batching`, L8 corpus targets) saw npm batch URLs answered 200 up to 5,694 bytes and 414 from 8,893 bytes; the discovery probe saw 200 at 4,371 and 414 at 8,259.',
    {
      protects:
        'Batch URLs stay within the longest URL GitHub accepted on the advisory endpoint, below the shortest it rejected as too long (8,259 bytes, on discovery; npm batches from 8,893).',
      effect:
        "A batch's first URL is filled to at most this cap, with no room reserved for a cursor, and the next target starts another batch; a batch whose continuation URL overflows the cap is split in half and each half is read again (L11 exit D4(a)); a target that cannot fit alone is left to its singleton query. In the batching probe, which fits URLs at the longer per_page=100 form and so can measure one target fewer than production fits, a sweep batch's first URL and the batch at the proposed maximum stay within the same bound, and only a 414 to a batch size whose URL is over this cap leaves the verdict unaffected (tests/measure-batching/probe.test.ts > a URL of exactly the cap is inside it and one byte longer is over it; > the sweep fits each first URL at the longest page size, leaving the probe cursor room; > sizes GitHub rejects as too long are reported as rejected and do not block complete).",
      test: 'src/evidence/batches.test.ts > a batch first URL of exactly the cap fits; one byte longer does not',
    },
  ),
  derived(
    'advisory.batch.pageSize',
    'count',
    ['advisory.discovery.pageSize'],
    copy,
    "Batches reuse discovery's page size and its page-size ladder (user-approved 2026-11-26; the ladder L11, E6, 2026-11-27, #383). The C3 probe's largest npm batch page was 121,579 bytes at per_page=100; discovery's 100-record pillow page (1,009,662 bytes) shows how heavily advised record sets approach limit:evidence.envelope.maxResponseBytes, which the ladder handles by retrying smaller.",
    {
      protects:
        'The start size of the batch page-size ladder is bounded, so a batch page of heavily advised packages that does not fit the per-response cap is retried smaller.',
      effect:
        'A batch asks for this many records per page and follows every page. A page over the per-response cap is resent at the same cursor at the next smaller size (BATCH_PAGE_SIZES, src/evidence/batches.ts), charged as for limit:advisory.discovery.pageSize.',
      test: 'src/evidence/batches.test.ts > a batch URL asks for the register page size',
    },
  ),
  {
    id: 'upstream.tagExistence.maxCandidatesPerQuery',
    value: 100,
    unit: 'count',
    protects:
      'One GraphQL tag existence query stays far below GraphQL node and size limits and costs one point.',
    basis: {
      kind: 'measured',
      command: 'npm run probe:batching',
      corpus: 'the 241 tag candidates recorded from the L8 corpus by `npm run measure:demand`',
      statistic:
        'max: every query size up to 100 candidates answered 200 at cost 1; the 100-candidate response was 7,139 bytes',
      headroom:
        'none at the measured top size; GitHub documents 500,000 nodes per call, and 100 candidates request a few hundred',
      measured: '2026-11-26',
    },
    effect:
      'Candidates are split into queries of at most this many; the next candidate starts another query.',
    test: 'src/evidence/batches.test.ts > a tag query holds exactly the register maximum of candidates, and one more starts another',
  },
  derived(
    'evidence.allocation.signals.readers.publishTimes.maxRequests',
    'count',
    ['packet.changes'],
    (changes) => 2 * changes,
    'At most one publish-time read per side of a change (src/evidence/policy-signals.ts:140-169 reads head, then base, and reuses the result for an equal name and version set), for at most limit:packet.changes changes: 2 × 160 = 320, the rule the malware and metadata ceilings use (#467). These are npm registry reads, not GitHub reads. The fitted publish-time share binds long before this ceiling. The ceiling is a count with no time accounting: reads run one at a time on the shared limit:evidence.envelope.totalTimeoutMs, after upstream and advisories, so on a large npm change the reader can stop at the evidence deadline, refused with budget, before it reaches its share. Approved by the maintainer on 2026-11-27 (L11, #383).',
    {
      protects:
        'Caps npm publish-time lookups, the ceiling of the per-member publish-time share, so the signals stage stays inside the envelope.',
      effect:
        'The ceiling of the scaled publish-time request share; the lookup past the share is refused with budget and no request is sent.',
      test: 'src/evidence/npm-publish-times.test.ts > the publish-time request share allows exactly its count and refuses the next lookup unsent',
    },
  ),
  configured(
    'evidence.allocation.signals.readers.publishTimes.maxTotalBytes',
    // The hard maximum at the defaults, floor(3,357,250 / 0.07511096); src/limits.test.ts pins it.
    44_697_205,
    'bytes',
    {
      setting: 'limits.evidenceBytes.publishTimeSignal',
      tradeoff:
        'This setting caps time, not memory. To give the npm release-age check more time, raise limits.evidence.deadlineMs: left unset, this setting follows its maximum, which the evidence deadline sets. Lower it to cap the time that check spends on large npm packages; fewer packages then get a verified release age.',
      maximum: 'signals.publishTimes.maxTotalBytesMax',
      followsMaximum: true,
    },
    "The adopter: a smaller share stops the publish-time reader sooner, so fewer npm members get a verified release age. At the default the work cap, limit:research.maxWork, binds first on any packument at or above the lowest probed rate, limit:npm.packumentMinTokensPerByte, while limit:npm.publishTimeReadWork covers the tokens of bytes charged but not yet parsed: the reader charges each chunk's bytes to the work and to this share together before it parses that chunk's tokens (debitBytes, src/evidence/npm-publish-times.ts), so a larger network chunk plus parser lag can still trip this byte cap first; a packument below that rate can still stop on this byte cap. The share is time, not memory: the reader keeps only the times it asked for and bypasses the research cache (#480), so a larger share holds no more heap. Its per-response cap is the share itself, not limit:evidence.envelope.maxResponseBytes (approved by the maintainer on 2026-11-29, #480): the envelope cap guards bodies buffered before their size is checked, and this reader buffers none, charges every chunk to the share as it arrives, and charges limit:research.maxWork for each read, parser token and decoded byte at its measured cost (limit:npm.publishTimeReadWork, limit:npm.publishTimeTokenWork and limit:npm.publishTimeByteWork, #523). Left unset it follows its hard maximum at the run settings (followsMaximum; approved by the maintainer on 2026-11-30 at 01:06Z, choosing 'Follow the maximum when unset', #480), so a shorter evidence deadline, which lowers the work cap, lowers the unset share with it; an explicit setting is kept, and one above the maximum is refused. The value here is that maximum at the defaults. Charging tokens and bytes at their measured cost raised the unset share 1.84 times at the defaults, so a large npm change reads that many more packument bytes inside the evidence deadline; accepted on 2026-12-12 (#523, decision 7), since the work cap and the deadline still bound the reader and an adopter can lower the share. Partial publish-time coverage on large npm changes at limit:research.maxWork is accepted, with no value change (approved by the maintainer on 2026-11-30 at 00:44Z, #480); that acceptance covers work-cap stops: in the #397 sixth demand run (candidate d6ec7866879346328a76968ddc0a2a0af4672cc8, MEASURE_SCALE=10), 10 of the 14 uncensored PRs needed 3.8 to 5.9 × the work cap at a whole unit for each parser token, reading 59 to 93 MB of packuments. The reader reads members in research priority order (researchOrder, src/research.ts), so direct and added members come first, then install-script members, and members past the cap get publish-time coverage unavailable with reason budget.",
    {
      protects:
        'Caps the decoded packument bytes the npm publish-time reader parses, so it spends no more of the evidence window than the work cap allows (CPU and time).',
      effect: "A response past the share's remaining bytes returns budget and the reader stops.",
      test: 'src/evidence/npm-publish-times.test.ts > the publish-time byte share allows exactly its total and refuses the read that exceeds it',
    },
    'Approved by the maintainer on 2026-11-29 (#480, D1): derived from the work cap and the measured packument token rate, with the derived value as the hard maximum; the rate is the lowest probed one since 2026-11-30, approved by the maintainer on 2026-11-30 at 01:06Z (#480, so the work cap binds first, to within one network chunk plus parser lag; the unset setting follows that maximum, approved by the maintainer on 2026-11-30 at 01:06Z (#480, "Follow the maximum when unset")',
  ),
  derived(
    'signals.publishTimes.maxTotalBytesMax',
    'bytes',
    [
      'research.maxWork',
      'npm.packumentMinTokensPerByte',
      'npm.publishTimeTokenWork',
      'npm.publishTimeByteWork',
      'npm.publishTimeProbedBytes',
    ],
    (work, tokensPerByte, tokenWork, byteWork, probedBytes) =>
      Math.min(
        Math.floor((work * WORK_SUB_UNITS) / (tokenWork * tokensPerByte + byteWork)),
        probedBytes,
      ),
    "The decoded packument bytes at which the work cap stops the publish-time reader on the cheapest packument probed, never above the largest size the probe timed: limit:research.maxWork, which is derived from the evidence deadline as a CPU harm point, divided by the work the reader charges a decoded byte at the lowest measured parser tokens per decoded packument byte, limit:npm.packumentMinTokensPerByte, which is limit:npm.publishTimeTokenWork times that rate plus limit:npm.publishTimeByteWork (both in sub-units, millionths of a work unit, WORK_SUB_UNITS in src/limits.ts), rounded down, and at most limit:npm.publishTimeProbedBytes: 3,357,250 ÷ (0.3016 × 0.1381 + 0.03346) = 3,357,250 ÷ 0.07511096 = 44,697,205 bytes at the defaults, 46% of the largest size timed, and 91,798,493 at limit:job.maxEvidenceDeadlineMs, 94.4% of it (#523, H10; 90,958,682 and 93.5% before G1's 21-minute default and publication reserve, #282). The reader charges each read limit:npm.publishTimeReadWork and each parser token and decoded byte at those weights (src/evidence/npm-publish-times.ts), so at a share of this value the work cap binds first on any packument whose every prefix is at or above the lowest probed rate; one with a sparse start and a dense end can meet the rate as a whole and still stop on the byte cap, with the same budget reason. Bytes are charged to the work and to the share together before their tokens are parsed (debitBytes), so the work cap binds first only while the read charge covers the tokens of bytes not yet parsed: up to limit:npm.publishTimeReadWork ÷ (limit:npm.publishTimeTokenWork × limit:npm.packumentMinTokensPerByte) = 6,781 ÷ 0.04165096 = 162,805 unparsed bytes at the defaults, so a larger network chunk plus parser lag can still trip the byte cap first; a packument below that rate can still stop on the byte cap. The read charge is left out of the formula because it only makes the work cap bind sooner. The cap at the largest size timed keeps the share inside the sizes at which the probe measured the reader (#523, H7): a lower rate after a re-run, or smaller weights, could make it bind. Charging a whole work unit for each parser token, as before #523, the formula was the work cap over the rate alone, 24,310,282 bytes at the defaults; decided by the maintainer on 2026-11-30 at 01:06Z (#480): the cap from the lowest probe rate, not the 15,851,038 bytes the largest rate (0.2118) gave then, because a probed packument of 15,993,077 bytes and 3,011,092 tokens was over that cap and under the work cap. The partial-coverage acceptance of 2026-11-30 at 00:44Z (#480) covers the work-cap stops this leaves. The share is not memory: the reader streams each packument through its token parser, keeps only the times it asked for (inside limit:research.maxRetainedBytes), and bypasses the research cache, so it is neither a Q10 retained input nor part of limit:research.cache.maxTotalBytes. It follows the evidence deadline setting through the work cap. Approved by the maintainer on 2026-11-29 (#480, D1); the token and byte charge and the cap at the largest size timed are the Publish-Time Token Charge Amendment (#523), whose open questions were settled by recommendation on 2026-12-12.",
    {
      protects:
        'Keeps an adopter setting of the publish-time byte share within the bytes the work cap lets the reader parse on the cheapest packument probed, and within the sizes the probe timed, so a larger share, which the work cap would stop first on every probed packument, cannot be set.',
      effect:
        "The config parser rejects a larger setting, evaluated at the file's settings, with category limits (src/config.ts, L12, #384); check:limits evaluates the register at this value.",
      test: 'src/limits.test.ts > the publish-time byte share is what the work cap lets the reader charge at the lowest measured packument rate',
    },
  ),
  {
    id: 'npm.packumentMinTokensPerByte',
    value: 0.1381,
    // The register has no ratio unit: the value is parser tokens per decoded byte.
    unit: 'count',
    protects:
      "Records the fewest parser tokens per decoded packument byte, so the publish-time byte share can be sized from the work cap at the reader's charge (a token at limit:npm.publishTimeTokenWork and a byte at limit:npm.publishTimeByteWork) on the cheapest packument probed.",
    basis: {
      kind: 'measured',
      command: 'npm run probe:parse-cost -- packument',
      corpus:
        "the 30 public npm packuments listed in PACKUMENTS (scripts/probe-parse-cost/packument.ts): widely used packages, packages with long release histories and small ones, 12,925 to 31,623,399 decoded bytes, read from registry.npmjs.org as the publish-time reader reads them (accept: application/json, the body sliced at limit:packet.textBytes, the stream-json parser with the reader's options), on Node 24.22.3. Fixture: tests/probe-parse-cost/fixtures/packument.json holds the bytes and tokens per packument, by position",
      statistic:
        'min: the lowest tokens per decoded byte of any packument, 0.13819, rounded down to 4 significant figures (0.1381); the others ran up to 0.21179. A lower rate gives a larger share, so rounding down keeps the work cap binding first on a packument whose every prefix holds the lowest rate, while limit:npm.publishTimeReadWork covers the tokens of bytes not yet parsed (162,805 bytes at the defaults, #523, H10). Chosen by the maintainer on 2026-11-30 at 01:06Z (#480) in place of the largest rate (0.2118, recorded as npm.packumentTokensPerByte until then, now retired), which set a byte cap below what the work cap lets the reader parse. The probe reads live registry documents, which grow with every release and which nothing pins, so the rate is re-measured, not reproduced: a re-run reads other bytes and may give another rate. The probe measures whole documents, as the reader parses them since its per-response cap became the share (approved by the maintainer on 2026-11-29, #480)',
      headroom:
        'none: a platform property of npm registry documents, not a demand; the rounding down makes it a lower bound for the packuments read',
      measured: '2026-11-29',
    },
    effect:
      'Not enforced. limit:signals.publishTimes.maxTotalBytesMax divides the work cap by the token weight times this rate plus the byte weight; a lower rate raises the share, up to limit:npm.publishTimeProbedBytes.',
    test: 'src/limits.test.ts > the publish-time byte share is what the work cap lets the reader charge at the lowest measured packument rate',
  },
  ...publishTimeCharge(),
  derived(
    'evidence.allocation.signals.readers.registry.maxRequests',
    'count',
    ['packet.changes'],
    (changes) => 2 * changes,
    'One npm registry policy read per side of a change (npmSide, src/evidence/policy-signals-npm.ts:214-230), for at most limit:packet.changes changes: 2 × 160 = 320, the rule the malware and metadata ceilings use (#467). These are npm registry reads, not GitHub reads. The ceiling is a count with no time accounting: reads run one at a time on the shared limit:evidence.envelope.totalTimeoutMs, after upstream and advisories, so on a large npm change the reader can stop at the evidence deadline, refused with budget, before it reaches its share. Approved by the maintainer on 2026-11-27 (L11, #383).',
    {
      protects:
        'Caps npm registry policy requests in the signals stage, separate from the W2 registry share, so the stage stays inside the envelope.',
      effect: 'The request past the cap returns budget and no request is sent.',
      test: 'src/evidence/npm-registry.test.ts > the signals registry request share allows exactly its count and refuses the next read unsent',
    },
  ),
  retainedSetting(
    'evidence.allocation.signals.readers.registry.maxTotalBytes',
    'limits.evidenceBytes.registrySignal',
    2 * MiB,
    'bytes',
    {
      tradeoff:
        "Raise it when npm registry policy checks are not completed within the review's limits. Lower it to leave more memory for the review packet.",
      protects: 'Caps npm registry policy response bytes so they cannot exhaust runner memory.',
      effect: "A response past the share's remaining bytes returns budget and the reader stops.",
      test: 'src/evidence/npm-registry.test.ts > the signals registry byte share allows exactly its total and refuses the read that exceeds it',
    },
  ),
  derived(
    'evidence.allocation.signals.readers.metadata.maxRequests',
    'count',
    ['packet.changes'],
    (changes) => 2 * changes,
    'Two PyPI reads (base and head) per change, for at most limit:packet.changes changes: 2 × 160 = 320. Approved by the maintainer on 2026-11-27, #467.',
    {
      protects:
        'Caps PyPI metadata requests in the signals stage, the ceiling of the per-member metadata share, so the stage stays inside the envelope.',
      effect:
        'The ceiling of the scaled metadata request share; the request past the share returns budget and the metadata reader stops.',
      test: 'src/evidence/policy-signals-read.test.ts > metadata reader spends exactly its request share and refuses the request past it',
    },
  ),
  derived(
    'evidence.allocation.signals.readers.metadata.maxTotalBytes',
    'bytes',
    [
      'research.share.signals.metadata.bytes.base',
      'research.share.signals.metadata.bytes.rate.eligible',
      'packet.changes',
    ],
    (base, rate, changes) => base + rate * changes,
    'The largest share the metadata byte formula gives: its base plus its eligible rate for limit:packet.changes uv members, 2,097,152 + 70,000 × 160 = 13,297,152 bytes. Approved by the maintainer on 2026-11-27, #467; the base derived from the response cap on 2026-11-27 (L11, #383).',
    {
      protects:
        'Caps PyPI metadata response bytes, the ceiling of the per-member metadata byte share, so they cannot exhaust runner memory.',
      effect:
        "The ceiling of the scaled metadata byte share; a response past the share's remaining bytes returns budget and the reader stops.",
      test: 'src/evidence/policy-signals-read.test.ts > metadata reader accepts a byte share exactly and refuses the byte past it',
    },
  ),
  configured(
    'evidence.allocation.signals.readers.upstream.maxRequests',
    16,
    'count',
    {
      setting: 'limits.githubRequests.signalsUpstream',
      tradeoff:
        'Raise it when GitHub Actions upstream checks go unchecked on PRs that update many actions, at the cost of quota. Lower it to spend less quota on them.',
      maximum: 'github.token.requestCapMax',
      joint: true,
    },
    "The adopter: the signals stage's Actions upstream reads spend the adopter's GITHUB_TOKEN quota, and no per-change count bounds them. It extends section 5's GitHub request cap (L11, Q6(a), #383).",
    {
      protects:
        'Caps GitHub Actions upstream requests in the signals stage so the stage stays inside the envelope.',
      effect: 'The request past the cap returns budget and the upstream reader stops.',
      test: 'src/evidence/upstream-read.test.ts > signals upstream reader spends exactly its request share and refuses the request past it',
    },
  ),
  retainedSetting(
    'evidence.allocation.signals.readers.upstream.maxTotalBytes',
    'limits.evidenceBytes.upstreamSignal',
    // One response at the cap must fit the share (the #467 floor rule, src/budget.ts:265), so the
    // default is the response cap, not the 0.5 MiB it was (L11, Q11(a), #383).
    MiB,
    'bytes',
    {
      tradeoff:
        'Raise it when GitHub Actions upstream checks stop on large responses. Lower it to leave more memory for the review packet.',
      protects: 'Caps GitHub Actions upstream response bytes so they cannot exhaust runner memory.',
      effect:
        "A response past the share's remaining bytes is refused with budget and the upstream reader stops.",
      test: 'src/evidence/upstream-read.test.ts > signals upstream reader accepts a byte share exactly and refuses the byte past it',
    },
    'evidence.envelope.maxResponseBytes',
  ),
  // Research cache, from budget.ts.
  derived(
    'research.cache.maxEntryBytes',
    'bytes',
    ['evidence.envelope.maxResponseBytes'],
    copy,
    "A cached entry is at most one response, so it is capped at the envelope's response cap.",
    {
      protects:
        "One cached response cannot exceed the envelope's response cap, so a single body cannot fill the run's research cache (memory).",
      effect:
        'A response over the cap is not stored, but the caller still receives all of its bytes.',
      test: 'src/evidence/research-cache.test.ts > stores an entry of exactly the register entry cap and passes one byte more through',
    },
  ),
  derived(
    'research.cache.maxTotalBytes',
    'bytes',
    [
      'evidence.allocation.registry.maxTotalBytes',
      'evidence.allocation.upstream.maxTotalBytes',
      'evidence.allocation.advisory.maxTotalBytes',
      'evidence.allocation.signals.readers.malware.maxTotalBytes',
      'evidence.allocation.signals.readers.registry.maxTotalBytes',
      'evidence.allocation.signals.readers.metadata.maxTotalBytes',
      'evidence.allocation.signals.readers.upstream.maxTotalBytes',
    ],
    sum,
    'The cache holds at most the byte shares of the readers that store in it: the registry, upstream and advisory shares and the signals readers but the publish-time reader, which bypasses the cache (approved by the maintainer on 2026-11-29, #480). Before #480 the sum took the whole signals share.',
    {
      protects:
        "Total cache bytes are bounded by the byte shares that fill the cache, so repeated fetches cannot grow the run's memory without limit (memory).",
      effect:
        'An entry that would push the cache past its total is not stored, but the response is still returned.',
      test: 'src/evidence/research-cache.test.ts > stores entries up to exactly the register total and passes the next byte through',
    },
  ),
  // W2 evidence readers, from collection.ts.
  derived(
    'w2.session.maxRequests',
    'count',
    ['evidence.allocation.session.maxRequests'],
    copy,
    "The session reader's request cap is its allocation share's request cap.",
    {
      protects:
        "Bounds the GitHub API requests one review session may dispatch, so PR-driven reads cannot run past the session's share of the evidence envelope; the spec requires explicit request budgets.",
      effect:
        'At the cap the next dispatch throws a budget failure before any fetch, the session stops for later operations, and results already read are kept.',
      test: 'src/github-read.test.ts > requires final metadata to complete discovery within %s requests',
    },
  ),
  derived(
    'w2.session.maxPages',
    'count',
    ['github.treeMaxFiles', 'github.pageSize'],
    (files, pageSize) => Math.ceil(files / pageSize),
    'Enough pages for every row GitHub lists: limit:github.treeMaxFiles files at limit:github.pageSize per page, rounded up. GitHub stops the list there, so a further page can never hold a row. Approved by the maintainer on 2026-11-27 (L11, #383).',
    {
      protects:
        "Bounds PR-file listing requests to the pages GitHub's file list can fill, so a PR's file list cannot drive unbounded paging.",
      effect:
        'Requesting a page beyond the cap throws budget before dispatch, discovery is partial with reason budget, and rows already read are kept.',
      test: 'src/github-read.test.ts > discovery reads exactly w2.session.maxPages pages and keeps the rows it read',
    },
  ),
  derived(
    'w2.session.maxFiles',
    'count',
    ['github.treeMaxFiles'],
    copy,
    'The rows GitHub lists for a pull request, limit:github.treeMaxFiles; a longer list is already truncated by GitHub, and the reader marks it so. Approved by the maintainer on 2026-11-27 (L11, #383).',
    {
      protects:
        'Caps PR-file rows examined per session, so an oversized file list cannot make the reader parse and retain unbounded rows.',
      effect:
        'Examining one row beyond the cap throws budget, discovery is partial with reason budget, and the earlier rows are retained.',
      test: 'src/github-read.test.ts > accepts exact file entry count and rejects one beyond %s',
    },
  ),
  derived(
    'w2.session.maxJsonEntries',
    'count',
    ['w2.session.maxTotalBytes'],
    (bytes) => Math.floor(bytes / 2),
    `Half the session byte cap, limit:w2.session.maxTotalBytes, rounded down: every JSON property or array element takes at least 2 bytes with its separator, and the count is cumulative across the session's responses, which that cap also bounds, so the count never binds before the bytes and refuses no response the share admits. 12,582,912 ÷ 2 = 6,291,456 at the defaults. It stays under the measured CPU harm point: as the session reads, parses and walks a response of empty arrays, the costliest shape, doubling around limit:w2.session.maxResponseBytes from 87,381 to 1,398,101 entries, the slowest of 5 runs takes 19.6 to 475.5 ms, growing as the count to the power 1.21, so with the allowance of #467 for a runner 10 times slower harm begins near 11.3 million entries, a quarter of limit:evidence.envelope.totalTimeoutMs (npm run probe:parse-cost -- harm session, on 2026-11-28 under Node 24.22.3). It follows the session byte setting (L11, Q1(a)). ${L11_EXIT_APPROVAL}: D5(a).`,
    {
      protects:
        'Caps JSON properties and array elements across examined GitHub responses, so a hostile or very large response cannot make the reader walk unbounded structure (memory and CPU).',
      effect:
        'Crossing the cumulative count throws budget and marks the session stopped, so the current read fails and later reads are refused.',
      test: 'src/github-read.test.ts > accepts exact cumulative JSON-entry boundary at %s',
    },
  ),
  derived(
    'w2.session.maxResponseBytes',
    'bytes',
    ['evidence.envelope.maxResponseBytes'],
    copy,
    "The session reader's response cap is the envelope's response cap.",
    {
      protects:
        'Caps the streamed bytes of one GitHub response, error bodies included, so one PR-driven response cannot exhaust memory.',
      effect:
        'The body stream is aborted and the read throws budget on the first chunk that crosses the cap, with the session marked stopped.',
      test: 'src/github-read.test.ts > counts UTF-8 streamed bytes at exact %s boundary',
    },
  ),
  derived(
    'w2.session.maxFileBytes',
    'bytes',
    ['w2.session.maxResponseBytes', 'github.blobEnvelopeBytes'],
    blobDecodedCapacity,
    "The most decoded bytes one Get a blob response can carry inside the session reader's response cap, limit:w2.session.maxResponseBytes, with an envelope of limit:github.blobEnvelopeBytes: the session reads every file through git/blobs (blobBytes in src/github-read.ts), which GitHub returns base64, wrapped at 60 characters, each line break written as an escaped \\n, so 45 decoded bytes cost 62 response bytes (blobDecodedCapacity in src/limits.ts), about (1,048,576 − 512) × 45 ÷ 62. A larger file could never arrive: its response would cross the response cap first and stop the session with budget instead of getting its own file size failure. It follows the evidence response cap. Approved by the maintainer on 2026-11-27 (L11, area 3, #383); the envelope it waited on became a register entry in the L11 item 9 and 12 review follow-up (2026-11-28). The derivation is also the #467 reviewer's calculation of the decoded bytes the response budget fits (2026-11-28). limit:w2.uv.maxFileBytes and limit:w2.npm.maxFileBytes copy it; limit:w2.actions.maxFileBytes keeps GitHub's own, lower workflow file limit. The recorded blob response that pins the base64 rule is still owed (L11 stops proposal, live runs).",
    {
      protects:
        "Caps the decoded bytes of one immutable file the session returns, so a PR's lockfile or workflow blob cannot make the reader decode and retain unbounded content.",
      effect:
        'A blob whose decoded size exceeds the cap throws budget before the content is decoded, and the session is marked stopped.',
      test: 'src/github-read.test.ts > a blob at w2.session.maxFileBytes fits one session response and one byte more is refused before decoding',
    },
  ),
  derived(
    'w2.session.maxTotalBytes',
    'bytes',
    ['evidence.allocation.session.maxTotalBytes'],
    copy,
    "The session reader's byte cap is its allocation share's byte cap.",
    {
      protects:
        "Caps streamed response bytes plus decoded file bytes for the session, so PR-driven reads cannot exceed the session's share of the evidence envelope.",
      effect:
        'The read that crosses the cap throws budget in readBody or blobBytes, the session is marked stopped, and later reads fail with budget.',
      test: 'src/github-read.test.ts > counts UTF-8 streamed bytes at exact %s boundary',
    },
  ),
  retainedSetting(
    'w2.session.maxRetainedBytes',
    'limits.evidenceBytes.sessionRetained',
    2_000_000,
    'bytes',
    {
      tradeoff:
        "Raise it when the review stops reading a PR's files because it has kept as much as this allows. Lower it to leave more memory for the review packet.",
      protects:
        'Caps cumulative UTF-8 bytes of results the session keeps in memory, so repeated or large results cannot grow retained memory without bound.',
      effect:
        'A single retained result that does not fit throws budget and marks the session stopped; a collection that overflows keeps the prefix that fits and reports budget.',
      test: 'src/github-read.test.ts > retained results share a cumulative byte budget with exact UTF-8 accounting',
    },
  ),
  derived(
    'w2.session.requestTimeoutMs',
    'milliseconds',
    ['evidence.envelope.requestTimeoutMs'],
    copy,
    "The session reader's request timeout is the envelope's request timeout.",
    {
      protects:
        "Bounds one GitHub request and its body to the envelope's request timeout, so a stalled PR-driven read cannot hold the job past its time.",
      effect:
        'The request is aborted at the smaller of this value and the time left; the result is unavailable with reason timeout, and a late success is rejected.',
      test: 'src/github-read.test.ts > aborts an in-flight request at its deadline and rejects late success',
    },
  ),
  derived(
    'w2.npm.maxFileBytes',
    'bytes',
    ['w2.session.maxFileBytes'],
    copy,
    'A package-lock.json may be as large as any file the session reader returns, as a uv.lock may (#462). Approved by the maintainer on 2026-11-27 (L11, #383).',
    {
      protects:
        'Caps the decoded bytes of one PR-controlled package-lock.json before JSON parsing, so a huge lockfile cannot make the npm reader parse unbounded data (memory and CPU).',
      effect:
        'A file over the cap is refused with budget before parsing, so the inventory is not claimed complete.',
      test: 'src/evidence/npm.test.ts > the file byte cap admits a lockfile of exactly the registered size and refuses one byte more',
    },
  ),
  {
    id: 'w2.npm.maxJsonDepth',
    value: 32,
    unit: 'count',
    protects:
      'Caps nesting depth of PR-controlled package-lock.json input, so deeply nested JSON cannot exhaust the stack or CPU in the depth walk and parser.',
    basis: {
      kind: 'safety',
      reason:
        'Largest legitimate use: package-lock.json v3 nests five levels (packages, a package path, a field such as dependencies, and its entries); the npm/cli lockfile read on 2026-11-27 nests five. Harm: the reader walks the parsed value and serializes what it keeps, and JSON.stringify overflows the call stack at about 4,166 levels of nested arrays (measured on 2026-11-27 under Node 22). The cap sits far between the two. Approved by the maintainer on 2026-11-27 (L11, #383).',
    },
    effect:
      'Depth over the cap throws budget: the input envelope is reported invalid with no reads, and a parsed file yields a budget gap.',
    test: 'src/evidence/npm.test.ts > counts the input envelope as depth 1 like parsed files',
  },
  derived(
    'w2.npm.maxJsonEntries',
    'count',
    [
      'evidence.envelope.totalTimeoutMs',
      'runner.parseMsPerNpmJsonEntry',
      'runner.parseCountNpmJsonEntry',
      'runner.parseExponentNpmJsonEntry',
    ],
    harmPoint,
    `The CPU harm point of the cumulative npm JSON entry count (harmPoint in src/limits.ts): the count at which the slowest run, with the allowance of #467 for a runner 10 times slower, takes a quarter of limit:evidence.envelope.totalTimeoutMs, on the cost curve through the largest count the probe timed, limit:runner.parseCountNpmJsonEntry entries at limit:runner.parseMsPerNpmJsonEntry each, growing as the count to the power limit:runner.parseExponentNpmJsonEntry: count × (deadline ÷ 4 ÷ 10 ÷ (cost × count))^(1/exponent), rounded down, so 1,333,332 × (6,000 ÷ 862.5)^(1/1.27) = 6,140,819 at the defaults, 4.61 times the largest count timed. It follows the evidence deadline setting. Legitimate use is far below it: the larger of the 2 recorded package-lock.json files within limit:w2.npm.maxFileBytes has 11,970 entries (npm run probe:parse-cost -- use, on 2026-11-28), so limit:w2.npm.maxRoots (10) such roots count 239,400; the earlier 100,000 refused 9. A higher count enlarges no parsed structure beyond what the bytes read allow: the parsed files are held inside the session byte share, which the evidence-phase heap holds at limit:runner.heapBytesPerRetainedByte. The bytes do not always bind first: a JSON entry takes at least 2 bytes, so limit:w2.session.maxTotalBytes (12,582,912, decoded files included) holds up to 6,291,456 entries, 150,637 more than this cap, so on files of the densest entries the count cap can bind before the bytes run out. limit:packet.bytes does not depend on it. ${L11_HARM_APPROVAL}.`,
    {
      protects:
        'Caps cumulative JSON entries across PR-controlled lockfiles, so many or wide objects cannot drive unbounded parse and walk work.',
      effect:
        'Crossing the cumulative count throws budget, and the file yields a budget gap so inventory is not claimed complete.',
      test: 'src/evidence/npm.test.ts > the cumulative JSON entry cap admits exactly the registered count and refuses one more',
    },
  ),
  ...parseFit(
    {
      cost: 'runner.parseMsPerNpmJsonEntry',
      count: 'runner.parseCountNpmJsonEntry',
      exponent: 'runner.parseExponentNpmJsonEntry',
    },
    'w2.npm.maxJsonEntries',
    {
      counter: 'npm',
      corpus:
        'a base and a head package-lock.json of numbers, empty arrays and empty objects filling doubling sizes around limit:w2.npm.maxFileBytes, parsed and counted by the npm collector (src/evidence/npm.ts) with its count caps lifted',
      shape: 'empty objects',
      series:
        '83,332 to 1,333,332 entries, the slowest run takes 27.8, 54.3, 129.8, 350.1 and 862.5 ms',
      count: 1_333_332,
      slowestMs: '862.5',
      msPerUnit: 0.0006469,
      fitted: '1.2606',
      exponent: 1.27,
      spread: '1.93 times',
      extrapolation: '4.61',
    },
  ),
  configured(
    'w2.npm.maxRoots',
    10,
    'count',
    {
      setting: 'limits.coverage.npmRoots',
      tradeoff:
        'Raise it when PRs change more npm package directories than it reads, at the cost of quota and time from limits.githubRequests.session. Lower it to spend less on PRs that touch many directories; directories past it are not read, and the review says so.',
      maximum: 'dependabot.maxRoots',
    },
    "The adopter: each changed npm root costs lockfile reads on both sides from the session's GitHub requests, so a larger setting buys coverage of more package directories with quota and time. Coverage bound category (L11, Q9(a)); its hard maximum is the roots dependabot.yml may name.",
    {
      protects:
        'Caps the number of changed npm roots read in one run, so a PR touching many package directories cannot multiply lockfile reads beyond the session budget.',
      effect:
        'Roots past the cap are not read; a budget gap is recorded for the whole inventory and the first sorted roots are kept.',
      test: 'src/evidence/npm.test.ts > the changed npm root cap reads exactly the registered number of roots and records a budget gap for the rest',
    },
  ),
  retainedSetting(
    'w2.npm.maxRetainedBytes',
    'limits.evidenceBytes.npmRetained',
    2_000_000,
    'bytes',
    {
      tradeoff:
        "Raise it when the list of a PR's npm package changes is cut short. Lower it to leave more memory for the review packet.",
      protects:
        'Caps the serialized npm inventory bytes kept in memory and handed to the graph stage.',
      effect:
        'The inventory is trimmed to the longest prefix that fits with a budget gap; if no prefix fits the result is unavailable with reason budget.',
      test: 'src/evidence/npm.test.ts > the retained inventory cap keeps a whole inventory at its exact serialized size and trims one byte under it',
    },
  ),
  {
    id: 'w2.actions.maxFileBytes',
    value: 500_000,
    unit: 'bytes',
    protects:
      'Caps the bytes of one PR-controlled workflow file before YAML parsing, so a huge workflow cannot make the YAML parser run unbounded (memory and CPU).',
    basis: {
      kind: 'external',
      url: 'https://docs.github.com/en/actions/reference/limits',
      checked: '2026-11-27',
      platformValue: 500_000,
      margin:
        'none: "Workflow file size: 500 KB per file; larger files won\'t start runs." GitHub writes KB, so this reads it as the smaller 500,000 bytes, the safe reading; a workflow larger than GitHub runs is not a legitimate input. It must stay at most limit:w2.session.maxFileBytes, which src/limits.test.ts checks. Approved by the maintainer on 2026-11-27 (L11, #383).',
    },
    effect:
      'The workflow read returns unavailable with reason budget before decoding, so no jobs from that file are parsed.',
    test: 'src/evidence/actions-yaml.test.ts > enforces byte, node, nesting and occurrence limits with fatal UTF-8 decoding',
  },
  configured(
    'w2.actions.maxWorkflows',
    20,
    'count',
    {
      setting: 'limits.coverage.workflows',
      tradeoff:
        'Raise it when PRs change more workflow files than it reads; a large raise can need limits.githubRequests.session raised too, since its maximum derives from that. Lower it to read fewer workflow files per PR, saving quota and time; files past it are skipped, and the review says so.',
      maximum: 'w2.actions.maxWorkflowsMax',
    },
    `The adopter: a smaller setting reads fewer workflow files and records the rest as skipped with a budget gap, so the adopter bears how much of a PR's Actions changes is inventoried. Q9(a) admitted it as configuration with a hard maximum of the session request share over the reads per workflow. ${L11_EXIT_APPROVAL}: D6(a), with the session keeping commits and trees by sha so a later workflow costs its blob reads only.`,
    {
      protects:
        'Caps workflow files read per run, so a PR touching many workflows cannot multiply session reads beyond the request and time budgets.',
      effect:
        'Files past the cap are not read, are recorded as skipped, and add a budget gap; changes from files already read are kept.',
      test: 'src/evidence/actions.test.ts > workflow limits and later read failures retain earlier changes',
    },
    L11_EXIT_APPROVAL,
  ),
  derived(
    'w2.actions.maxWorkflowsMax',
    'count',
    ['evidence.allocation.session.maxRequests', 'w2.session.maxPages'],
    (requests, pages) =>
      1 +
      Math.floor(
        (requests -
          WORKFLOW_SESSION_READS.fixed -
          pages -
          2 * WORKFLOW_SESSION_READS.firstPerSide) /
          (2 * WORKFLOW_SESSION_READS.laterPerSide),
      ),
    `The hard maximum of the workflow setting: the workflows, each read on base and head, that limit:evidence.allocation.session.maxRequests can pay for after the reads every session makes. The session makes ${WORKFLOW_SESSION_READS.fixed} fixed reads (the pull request, the compare page that completes it and the dependency graph comparison) and up to limit:w2.session.maxPages file-list pages; the first workflow costs ${WORKFLOW_SESSION_READS.firstPerSide} reads a side (commit, the root, .github and workflows trees, and the blob), and since the session keeps commits and trees by sha (src/github-read.ts, L11 exit D6(a)) each later workflow costs ${WORKFLOW_SESSION_READS.laterPerSide} a side (WORKFLOW_SESSION_READS in src/limits.ts). So 1 + ⌊(160 − 3 − 30 − 10) ÷ 2⌋ = 59 at the defaults, against 16 before the reuse. npm and uv reads share the session, so a run that also reads lockfiles reaches the request cap sooner and reports budget for the workflows it could not read; the maximum bounds what workflows alone can be set to spend. It follows the session request share and the page cap. ${L11_EXIT_APPROVAL}: D6(a).`,
    {
      protects:
        'Keeps the workflow setting at or below what the session request share can read, so a larger setting cannot promise coverage the session cannot pay for.',
      effect:
        'Not enforced by the reviewer yet: L12 makes the config parser reject a larger setting. check:limits checks the default against it.',
      test: 'src/github-read.test.ts > a later workflow on the same side costs one blob read, reusing the commit and trees',
    },
  ),
  derived(
    'w2.actions.maxYamlNodes',
    'count',
    [
      'runner.actionsComposedHeapAllowanceBytes',
      'runner.heapBytesPerYamlNode',
      'evidence.envelope.totalTimeoutMs',
      'runner.parseMsPerYamlNode',
      'runner.parseCountYamlNode',
      'runner.parseExponentYamlNode',
    ],
    (allowance, perNode, deadline, cost, count, exponent) =>
      Math.min(Math.floor(allowance / perNode), harmPoint(deadline, cost, count, exponent)),
    `The YAML nodes whose composed value fits the approved heap allowance, limit:runner.actionsComposedHeapAllowanceBytes ÷ limit:runner.heapBytesPerYamlNode, rounded down, and never above the CPU harm point (harmPoint in src/limits.ts on limit:runner.parseMsPerYamlNode, limit:runner.parseCountYamlNode and limit:runner.parseExponentYamlNode): 36,500,000 ÷ 192.43 = 189,679 at the defaults, against a harm point of 1,272,118, so the heap binds. The count is cumulative across every workflow read, base and head, and charges both the preflight and the composition; aliases decouple the composed value from the bytes read, so the node count, not a byte cap, bounds it, and its heap is set aside as limit:runner.actionsComposedHeapBytes. Legitimate use is far below it: the largest of the 4 recorded large public workflows charges 3,565 nodes (npm run probe:parse-cost -- use, on 2026-11-28), so 15 such workflows in one PR count 106,950, which the earlier 100,000 refused, and limit:w2.actions.maxWorkflows (20) count 71,300 a side. ${L11_EXIT_APPROVAL}: D7, option (b) on 2026-11-29, keeping the 36.5 MB the decision accepted at the densest measured shape.`,
    {
      protects:
        'Caps YAML nodes across PR-controlled workflows, so a node-amplifying document cannot make composition unbounded in memory or CPU.',
      effect:
        'Debiting past the cap throws budget and the workflow read is unavailable with reason budget.',
      test: 'src/evidence/actions-yaml.test.ts > a workflow charging exactly w2.actions.maxYamlNodes is read and one node more is budget',
    },
  ),
  {
    id: 'runner.actionsComposedHeapAllowanceBytes',
    value: 36_500_000,
    unit: 'bytes',
    protects:
      'Sets the heap the composed values of PR-controlled workflows may hold at once, so limit:w2.actions.maxYamlNodes can be sized from it and limit:packet.bytes can set it aside.',
    basis: {
      kind: 'safety',
      reason: `The allowance the L11 exit decision D7 accepted: about 36.5 MB of evidence heap for composed workflow nodes, the cost the proposal gave for the node cap at its harm point (about 1,272,000 nodes at 28.7 bytes a node). That rate was the anchored-map shape; the densest measured shape holds 192.43 bytes a node (limit:runner.heapBytesPerYamlNode), so the maintainer kept the 36.5 MB, written as 36,500,000 bytes, and let the node cap follow it rather than the harm point (option (b)). Harm: above it the composed value takes heap from limit:packet.bytes at limit:runner.evidenceHeapBytesPerPacketByte; this allowance takes about 2.5 million bytes of packet cap. ${L11_EXIT_APPROVAL}: D7, option (b) on 2026-11-29.`,
    },
    effect:
      'Not enforced. limit:w2.actions.maxYamlNodes divides it by limit:runner.heapBytesPerYamlNode.',
    test: 'src/limits.test.ts > the composed workflow heap fits its allowance and the node cap stays under its harm point',
  },
  {
    id: 'runner.heapBytesPerWorkflowByte',
    value: 534.49,
    unit: 'bytes',
    protects:
      "States the heap one production workflow read takes per input byte at limit:w2.actions.maxFileBytes: the decoded text, the yaml library's whole token tree, which it builds before the node and depth caps apply, and what readWorkflow composes from it, so the evidence phase can set the parse of one workflow at the file cap aside.",
    basis: {
      kind: 'measured',
      command: 'npm run probe:parse-cost -- workflow-parse',
      corpus:
        'crafted workflows, never a recorded file, each exactly limit:w2.actions.maxFileBytes (500,000 bytes; WORKFLOW_PARSE_SHAPES in scripts/probe-parse-cost/core.ts): flow sequences of one-character scalars, empty maps, empty sequences, quoted empty scalars, aliases and ambiguous aliases, flow sequences of nested one- and two-scalar sequences, one-key maps and one-entry sequences, sequences and maps nested to the file cap, one job of uses: steps, block sequences of scalars, empty flow maps and one-scalar flow sequences, comment lines, and three malformed shapes, a run of stray brackets (a parse error a byte), a run of commas in a flow sequence (a composer error a byte) and a run of document ends (`...` lines, refused at the second document), each read by the production path, scripts/probe-parse-cost/workflow-read.ts register, with the production limits, each run in its own process; on Node 24.18.0 (V8 13.6), the release .tool-versions pins, on the CI runner (ubuntu-latest, x64, 4 CPUs) and on macOS arm64',
      statistic:
        'per shape, the confirmed minimum old space on the production path: the smallest --max-old-space-size, in whole MiB, at which workflow-read.ts register completes with a 1 MiB semi space, by the largest of 3 bisections, then stepped up a MiB at a time until 20 runs in a row complete (core.confirmedMinimum), less the heap the loaded modules hold after a full collection (workflow-read.ts baseline), the baseline src/evidence/actions-yaml.heap.test.ts adds the parse term to, divided by the input bytes and rounded up to 0.01; the larger platform and the densest shape are kept: on the CI runner, sequences nested to the file cap, which the depth cap refuses as budget only after the parser has built the tree, 269 MiB (282,066,944 bytes; bisections 269, 268 and 267, and 269 confirmed with none passed over), less the modules, 14,824,496 bytes, 267,242,448 bytes, 534.484896 a byte, rounded up to 534.49 (on macOS arm64 268 MiB, less 14,616,752 bytes of modules, 532.81). Near the minimum a read completes only sometimes, so a bisection that tries each size once can keep a size that passed once: on the CI runner this shape completed 3 of 20 runs at 267 MiB, 19 of 20 at 268 and 20 of 20 at 269 to 271; on macOS arm64, 20 of 30 at 267 and 30 of 30 at 268. The other shapes on the CI runner: nested one-scalar sequences 492.55, aliases 477.87, empty maps 463.19, nested two-scalar sequences 461.09, empty sequences 458.99, one-entry sequences 421.24, one-character scalars 414.95, block one-scalar sequences 381.40, one-key maps 370.91, quoted 362.52, nested maps 335.26, ambiguous aliases 314.29, block maps 255.57, block scalars 228.31, uses: steps 194.75, comments 127.64, commas 125.55, and stray brackets and document ends at 13 MiB, below the heap the modules hold; measured on 2026-12-13. Approved by the maintainer on 2026-12-13: the confirmed minimum replaces the largest of 3 single-shot bisections, which on Node 24.22.3 on 2026-11-29 gave 267 MiB and 531.84, a size the heap check passed only sometimes',
      headroom:
        'none: a platform property, not a demand; the confirmed minimum is the smallest whole MiB at which 20 runs in a row complete, on the platform that needs more',
      measured: '2026-12-13',
    },
    effect:
      'Not enforced. limit:runner.actionsParseHeapBytes multiplies limit:w2.actions.maxFileBytes by it; a larger value lowers limit:packet.bytes.',
    test: 'src/evidence/actions-yaml.heap.test.ts > the parse reserve covers the measured rate at the file cap',
  },
  derived(
    'runner.actionsParseHeapBytes',
    'bytes',
    [
      'w2.actions.maxFileBytes',
      'runner.heapBytesPerWorkflowByte',
      'evidence.readsInFlight',
      'evidence.envelope.maxResponseBytes',
      'runner.heapBytesPerEvidenceByte',
    ],
    (file, perByte, inFlight, response, perResponseByte) =>
      Math.max(0, Math.ceil(file * perByte) - inFlight * response * perResponseByte),
    `The heap one workflow parse needs beyond the response in flight the evidence phase already sets aside. Workflows are read one at a time, after their blob response is parsed and released (collectFile and readSideResult in src/evidence/actions.ts await each read, and readWorkflow is synchronous), so the parse of a workflow at limit:w2.actions.maxFileBytes, at limit:runner.heapBytesPerWorkflowByte, and the response in flight, limit:evidence.readsInFlight × limit:evidence.envelope.maxResponseBytes × limit:runner.heapBytesPerEvidenceByte, are alternative peaks, never held together. The phase must hold the larger, so this term is the parse peak less the response term, never below 0: ⌈500,000 × 534.49⌉ − 1 × 1,048,576 × 59 = 267,245,000 − 61,865,984 = 205,379,016 at the defaults. With the response term, nothing is counted twice. The composed values expansion builds beside the token tree are limit:runner.actionsComposedHeapBytes. limit:runner.evidenceRetainedHeapBytes adds it, so limit:packet.bytes sets it aside. ${L11_PARSE_HEAP_APPROVAL}.`,
    {
      protects:
        "Sets aside the yaml library's token tree and document for one workflow at the file cap, which the node cap cannot bound because the tree is built before it applies.",
      effect:
        'Not enforced. limit:runner.evidenceRetainedHeapBytes adds it; a larger file cap or parse rate lowers limit:packet.bytes.',
      test: 'src/evidence/actions-yaml.heap.test.ts > the parse reserve covers the measured rate at the file cap',
    },
  ),
  {
    id: 'runner.heapBytesPerYamlNode',
    value: 192.43,
    unit: 'bytes',
    protects:
      'States how much heap one composed workflow YAML node holds after composition, on the densest shape, so the node cap can be sized from a heap allowance.',
    basis: {
      kind: 'measured',
      command: 'npm run probe:parse-cost -- workflow-heap',
      corpus:
        'crafted workflows, never a recorded file, composed by the actions composer (expand, src/evidence/actions-yaml.ts) with its count caps lifted, each shape in its own process: flow sequences of one-character scalars, empty maps and empty sequences at limit:w2.actions.maxFileBytes, and an anchored map aliased in a flow sequence (1,000 keys aliased 1,555 times, and an empty map aliased 200,000 times); on Node 24.22.3 (V8 13.6) with a 1 GiB semi space',
      statistic:
        'per shape, the heap the composed value holds after a full collection with the parsed document already held, divided by the nodes expand charged; the densest shape is kept, and the largest of 3 runs: empty maps, 32,071,344 bytes for 166,665 nodes, 192.4300 (anchored empty map 97.19, anchored map 28.62, empty sequences 40.37, scalars 8.27), measured on 2026-11-29',
      headroom:
        'none: a platform property, not a demand; the densest shape is an upper bound on the composed shapes measured',
      measured: '2026-11-29',
    },
    effect:
      'Not enforced. limit:w2.actions.maxYamlNodes divides the allowance by it and limit:runner.actionsComposedHeapBytes multiplies the cap by it; a larger value lowers the node cap.',
    test: 'src/limits.test.ts > the composed workflow heap fits its allowance and the node cap stays under its harm point',
  },
  derived(
    'runner.actionsComposedHeapBytes',
    'bytes',
    ['w2.actions.maxYamlNodes', 'runner.heapBytesPerYamlNode'],
    (nodes, perNode) => Math.ceil(nodes * perNode),
    `The heap the composed values of the workflows read hold at once at the node cap: limit:w2.actions.maxYamlNodes × limit:runner.heapBytesPerYamlNode, rounded up, 36,499,930 at the defaults, within limit:runner.actionsComposedHeapAllowanceBytes. The cap is cumulative, so it bounds what every workflow composes together. limit:runner.evidenceRetainedHeapBytes adds it to the evidence the readers keep, so limit:packet.bytes sets it aside. ${L11_EXIT_APPROVAL}: D7, option (b) on 2026-11-29.`,
    {
      protects:
        'Sets aside the heap of composed workflow values in the evidence phase, so the node cap cannot take heap the packet cap assumes.',
      effect:
        'Not enforced. limit:runner.evidenceRetainedHeapBytes adds it; a larger value lowers limit:packet.bytes.',
      test: 'src/limits.test.ts > the composed workflow heap fits its allowance and the node cap stays under its harm point',
    },
  ),
  ...parseFit(
    {
      cost: 'runner.parseMsPerYamlNode',
      count: 'runner.parseCountYamlNode',
      exponent: 'runner.parseExponentYamlNode',
    },
    'w2.actions.maxYamlNodes',
    {
      counter: 'workflow-nodes',
      corpus:
        'workflows whose flow sequence holds one-character scalars, filling doubling sizes around limit:w2.actions.maxFileBytes, parsed, composed and read by the actions reader (src/evidence/actions-yaml.ts) with its count caps lifted',
      shape: 'scalars',
      series:
        '124,994 to 1,999,994 nodes, the slowest run takes 579.1, 1,104.1, 2,398.6, 4,867.4 and 9,560.1 ms',
      count: 1_999_994,
      slowestMs: '9,560.1',
      msPerUnit: 0.004781,
      fitted: '1.0230',
      exponent: 1.03,
      spread: '1.26 times',
      extrapolation: '0.64',
    },
  ),
  {
    id: 'w2.actions.maxYamlDepth',
    value: 32,
    unit: 'count',
    protects:
      'Caps YAML nesting depth before composition, so deeply nested input cannot exhaust the recursion stack or CPU in the composer.',
    basis: {
      kind: 'safety',
      reason:
        'Largest legitimate use: a workflow nests about six levels (jobs.<id>.steps[].with.<input>); four large public workflows read on 2026-11-27 (microsoft/vscode pr.yml, nodejs/node test-linux.yml, pytorch/pytorch pull.yml, home-assistant/core ci.yaml) nest five or six. Harm: the parse and compose of the yaml library, with the options of this reader, overflow the call stack at 776 levels of nested flow sequences in a fresh process (npm run probe:json-depth -- overflow, yamlCompose, on 2026-11-28 under Node 24.22.3, the runtime of the action); the library reports the overflow as a document error, so the workflow would fail as malformed rather than crash. The cap is checked before composition and sits far between the two. Approved by the maintainer on 2026-11-27 (L11, #383).',
    },
    effect:
      'Exceeding the depth throws budget and the workflow read is unavailable with reason budget.',
    test: 'src/evidence/actions-yaml.test.ts > counts cumulative nodes and UTF-8 bytes at exact boundaries and bounds deeply nested flow input before composition',
  },
  derived(
    'w2.actions.maxAliasExpansions',
    'count',
    [
      'evidence.envelope.totalTimeoutMs',
      'runner.parseMsPerAliasExpansion',
      'runner.parseCountAliasExpansion',
      'runner.parseExponentAliasExpansion',
    ],
    harmPoint,
    `The CPU harm point of the cumulative alias expansion count (harmPoint in src/limits.ts): the count at which the slowest run, with the allowance of #467 for a runner 10 times slower, takes a quarter of limit:evidence.envelope.totalTimeoutMs, on the cost curve through the largest count the probe timed, limit:runner.parseCountAliasExpansion expansions at limit:runner.parseMsPerAliasExpansion each, growing as the count to the power limit:runner.parseExponentAliasExpansion: count × (deadline ÷ 4 ÷ 10 ÷ (cost × count))^(1/exponent), rounded down, so 666,659 × (6,000 ÷ 6,037.3)^(1/1) = 662,544 at the defaults, 0.99 times the largest count timed. It follows the evidence deadline setting. Legitimate use is far below it: the largest of the 4 recorded large public workflows expands 34 aliases (npm run probe:parse-cost -- use, on 2026-11-28), so limit:w2.actions.maxWorkflows (20) such workflows count 1,360, which the earlier 100 refused. A higher count enlarges no structure: every expansion composes at least one node, charged to limit:w2.actions.maxYamlNodes, so the node cap binds first and bounds the composed document as before; limit:dependabot.maxAliasExpansions copies this cap, and limit:packet.bytes does not depend on it. ${L11_HARM_APPROVAL}.`,
    {
      protects:
        'Caps alias expansions in one YAML document, so anchors and aliases cannot amplify the composed graph beyond the node budget.',
      effect:
        'The alias that exceeds the cap throws budget and the workflow read is unavailable with reason budget. While limit:w2.actions.maxYamlNodes is below this cap, the node budget refuses first, with the same reason.',
      test: 'src/evidence/actions-yaml.test.ts > expands anchored jobs, steps and refs into independent consuming locations',
    },
  ),
  ...parseFit(
    {
      cost: 'runner.parseMsPerAliasExpansion',
      count: 'runner.parseCountAliasExpansion',
      exponent: 'runner.parseExponentAliasExpansion',
    },
    'w2.actions.maxAliasExpansions',
    {
      counter: 'workflow-aliases',
      corpus:
        'workflows whose flow sequence aliases one anchored scalar, filling doubling sizes around limit:w2.actions.maxFileBytes, parsed, composed and read by the actions reader (src/evidence/actions-yaml.ts) with its count caps lifted',
      shape: 'aliased scalars',
      series:
        '41,659 to 666,659 expansions, the slowest run takes 462.6, 1,017.4, 1,549.0, 3,000.4 and 6,037.1 ms',
      count: 666_659,
      slowestMs: '6,037.1',
      msPerUnit: 0.009056,
      fitted: '0.8972',
      exponent: 1,
      spread: '1.56 times',
      extrapolation: '0.99',
    },
  ),
  derived(
    'w2.actions.maxOccurrences',
    'count',
    [
      'evidence.envelope.totalTimeoutMs',
      'runner.parseMsPerWorkflowOccurrence',
      'runner.parseCountWorkflowOccurrence',
      'runner.parseExponentWorkflowOccurrence',
    ],
    harmPoint,
    `The CPU harm point of the cumulative uses: occurrence count (harmPoint in src/limits.ts): the count at which the slowest run, with the allowance of #467 for a runner 10 times slower, takes a quarter of limit:evidence.envelope.totalTimeoutMs, on the cost curve through the largest count the probe timed, limit:runner.parseCountWorkflowOccurrence occurrences at limit:runner.parseMsPerWorkflowOccurrence each, growing as the count to the power limit:runner.parseExponentWorkflowOccurrence: count × (deadline ÷ 4 ÷ 10 ÷ (cost × count))^(1/exponent), rounded down, so 142,855 × (6,000 ÷ 3,855.7)^(1/1) = 222,304 at the defaults, 1.56 times the largest count timed. It follows the evidence deadline setting. Legitimate use is far below it: the largest of the 4 recorded large public workflows has 83 uses: entries (npm run probe:parse-cost -- use, on 2026-11-28), so limit:w2.actions.maxWorkflows (20) such workflows count 3,320, which the earlier 1,000 refused. The count no longer bounds memory: every job, step and gap the extraction keeps is charged, as it is made, at its UTF-8 JSON bytes to limit:w2.actions.maxRetainedBytes across all workflows read (maxHeldBytes in src/evidence/actions-yaml.ts, L11 exit D8(a)), so the state held in flight is the retained cap the register already sets aside, not this count (assembling the inventory briefly holds a second copy of it, a small overlap the term does not count); limit:packet.bytes does not depend on it. ${L11_EXIT_APPROVAL}: D8(a).`,
    {
      protects:
        'Caps action-use occurrences across read workflows, so a workflow with unbounded uses entries cannot make identity parsing unbounded in CPU; the bytes they hold are bounded by the retained cap.',
      effect:
        'Debiting past the cap throws budget for that workflow read; the shared budget also accumulates across base and head files. Held extraction state past limit:w2.actions.maxRetainedBytes is budget for that workflow read the same way.',
      test: 'src/evidence/actions.test.ts > occurrence and alias budgets accumulate across base/head files',
    },
  ),
  ...parseFit(
    {
      cost: 'runner.parseMsPerWorkflowOccurrence',
      count: 'runner.parseCountWorkflowOccurrence',
      exponent: 'runner.parseExponentWorkflowOccurrence',
    },
    'w2.actions.maxOccurrences',
    {
      counter: 'workflow-occurrences',
      corpus:
        'workflows of one job whose steps are each a uses: reference, filling doubling sizes around limit:w2.actions.maxFileBytes, parsed, composed and read by the actions reader (src/evidence/actions-yaml.ts) with its count caps lifted',
      shape: 'uses: steps',
      series:
        '8,927 to 142,855 occurrences, the slowest run takes 275.9, 517.0, 1,062.1, 2,414.6 and 3,855.1 ms',
      count: 142_855,
      slowestMs: '3,855.1',
      msPerUnit: 0.02699,
      fitted: '0.9832',
      exponent: 1,
      spread: '1.37 times',
      extrapolation: '1.56',
    },
  ),
  retainedSetting(
    'w2.actions.maxRetainedBytes',
    'limits.evidenceBytes.actionsRetained',
    2_000_000,
    'bytes',
    {
      tradeoff:
        "Raise it when the list of a PR's GitHub Actions changes is cut short. Lower it to leave more memory for the review packet.",
      protects: 'Caps the serialized actions inventory bytes kept in memory.',
      effect:
        'The inventory is trimmed to the longest prefix that fits with a budget gap; if no prefix fits the result is unavailable with reason budget.',
      test: 'src/evidence/actions.test.ts > retention bounds preserve explicit incompleteness, valid packet references and a detached immutable result',
    },
  ),
  derived(
    'w2.uv.maxFileBytes',
    'bytes',
    ['w2.session.maxFileBytes'],
    copy,
    'A uv.lock or pyproject.toml may be as large as any file the session reader returns, as a package-lock.json may (approved by the maintainer on 2026-11-27, #462).',
    {
      protects:
        'Caps bytes of one PR-controlled uv.lock or pyproject.toml before fatal UTF-8 decoding and TOML parsing.',
      effect:
        'A file over the cap throws budget before decoding, and the side yields a budget gap for that file.',
      test: 'src/evidence/uv.test.ts > enforces file, edge, marker and selected-root caps at boundaries',
    },
  ),
  {
    id: 'w2.uv.maxTomlDepth',
    value: 32,
    unit: 'count',
    protects:
      'Caps TOML nesting depth in PR-controlled files, so recursive inline parsing cannot exhaust the stack.',
    basis: {
      kind: 'safety',
      reason:
        'Largest legitimate use: a uv.lock nests eight levels of tables and arrays (package, its wheels or dependencies, an entry, its fields); four public uv.lock files read on 2026-11-27 (astral-sh/uv, pydantic/pydantic, fastapi/fastapi, apache/airflow) nest eight. Harm: TOML parsing recurses per level, and smol-toml overflows the call stack at about 3,328 levels of nested inline arrays when its own depth guard is off (measured on 2026-11-27 under Node 22); the cap is also the depth guard the parser is given. Approved by the maintainer on 2026-11-27 (L11, #383).',
    },
    effect: 'Exceeding the depth throws budget for that file and the side yields a budget gap.',
    test: 'src/evidence/uv.test.ts > enforces exact/over %s through the real collector across both sides',
  },
  derived(
    'w2.uv.maxTomlEntries',
    'count',
    [
      'evidence.envelope.totalTimeoutMs',
      'runner.parseMsPerUvTomlEntry',
      'runner.parseCountUvTomlEntry',
      'runner.parseExponentUvTomlEntry',
    ],
    harmPoint,
    `The CPU harm point of the cumulative uv TOML entry count (harmPoint in src/limits.ts): the count at which the slowest run, with the allowance of #467 for a runner 10 times slower, takes a quarter of limit:evidence.envelope.totalTimeoutMs, on the cost curve through the largest count the probe timed, limit:runner.parseCountUvTomlEntry entries at limit:runner.parseMsPerUvTomlEntry each, growing as the count to the power limit:runner.parseExponentUvTomlEntry: count × (deadline ÷ 4 ÷ 10 ÷ (cost × count))^(1/exponent), rounded down, so 666,666 × (6,000 ÷ 1,418.7)^(1/1.06) = 2,598,545 at the defaults, 3.90 times the largest count timed. It follows the evidence deadline setting. Legitimate use is below it: of the 4 recorded public uv.lock files, the one within limit:w2.uv.maxFileBytes has 6,312 entries, and all 4 hold 102,123 entries in 5,042,143 bytes (npm run probe:parse-cost -- use, on 2026-11-28), so limit:w2.uv.maxRoots (20) roots at the file cap and that density would count about 405,000, which the earlier 100,000 refused. A higher count enlarges no parsed structure beyond what the bytes read allow: TOML has no aliases, and the parsed files are held inside the session byte share. The bytes do not bind first: an entry takes at least 2 bytes, so limit:w2.session.maxTotalBytes (12,582,912) holds up to 6,291,456 entries, more than this cap, and the count cap binds on dense files. The register's heap rates were measured on JSON; the heap a TOML byte costs at its parse peak is not measured, so the session share's rate covers it only by assumption. limit:packet.bytes does not depend on it. ${L11_HARM_APPROVAL}.`,
    {
      protects:
        'Caps cumulative TOML object properties and array elements across all uv files, so ignored fields cannot drive unbounded parse work.',
      effect: 'Debiting past the cap throws budget and the file yields a budget gap.',
      test: 'src/evidence/uv.test.ts > enforces exact/over %s through the real collector across both sides',
    },
  ),
  ...parseFit(
    {
      cost: 'runner.parseMsPerUvTomlEntry',
      count: 'runner.parseCountUvTomlEntry',
      exponent: 'runner.parseExponentUvTomlEntry',
    },
    'w2.uv.maxTomlEntries',
    {
      counter: 'toml',
      corpus:
        'uv files of integer arrays and empty inline tables filling doubling sizes around limit:w2.uv.maxFileBytes, parsed and copied by the uv TOML reader (src/evidence/uv-toml.ts) with its count caps lifted',
      shape: 'inline tables',
      series:
        '41,666 to 666,666 entries, the slowest run takes 74.2, 171.2, 360.7, 720.5 and 1,418.1 ms',
      count: 666_666,
      slowestMs: '1,418.1',
      msPerUnit: 0.002128,
      fitted: '1.0586',
      exponent: 1.06,
      spread: '1.63 times',
      extrapolation: '3.90',
    },
  ),
  derived(
    'w2.uv.maxPackages',
    'count',
    ['w2.uv.maxRoots', 'w2.uv.maxFileBytes', 'uv.minRecordBytes'],
    (roots, fileBytes, recordBytes) => Math.floor((2 * roots * fileBytes) / recordBytes),
    'As many package entries as the uv.lock files one run reads can hold: 2 sides (base and head) × limit:w2.uv.maxRoots lockfiles of at most limit:w2.uv.maxFileBytes, over the smallest array element the parser counts, limit:uv.minRecordBytes, rounded down. The count is cumulative across files and sides, so a fixed number bound legitimate PRs (one 600-package uv.lock read on base and head passes 1,000); bytes bound the input first. It follows the uv root setting (L11, Q1(a)). Approved by the maintainer on 2026-11-27 (L11, #383).',
    {
      protects:
        'Caps cumulative attempted package entries across uv.lock files, so a very large lock cannot drive unbounded parse and graph work.',
      effect: 'Debiting past the cap throws budget and the file yields a budget gap.',
      test: 'src/evidence/uv.test.ts > enforces exact/over %s through the real collector across both sides',
    },
  ),
  derived(
    'w2.uv.maxDeclarations',
    'count',
    ['w2.uv.maxRoots', 'w2.uv.maxFileBytes', 'uv.minRecordBytes'],
    (roots, fileBytes, recordBytes) => Math.floor((2 * 2 * roots * fileBytes) / recordBytes),
    'As many requirement declarations as the files one run reads can hold: 2 sides (base and head) × limit:w2.uv.maxRoots roots × 2 files (pyproject.toml and the uv.lock requires-dist lists) of at most limit:w2.uv.maxFileBytes, over the smallest array element the parser counts, limit:uv.minRecordBytes, rounded down. The count is cumulative, so bytes bound the input first. It follows the uv root setting (L11, Q1(a)). Approved by the maintainer on 2026-11-27 (L11, #383).',
    {
      protects:
        'Caps cumulative requirement declarations from manifests and lock requires-dist items, bounding requirement parsing work.',
      effect: 'Debiting past the cap throws budget and the side yields a budget gap.',
      test: 'src/evidence/uv.test.ts > enforces exact/over %s through the real collector across both sides',
    },
  ),
  derived(
    'w2.uv.maxEdges',
    'count',
    ['w2.uv.maxRoots', 'w2.uv.maxFileBytes', 'uv.minRecordBytes'],
    (roots, fileBytes, recordBytes) => Math.floor((2 * roots * fileBytes) / recordBytes),
    'As many dependency edges as the uv.lock files one run reads can hold: 2 sides (base and head) × limit:w2.uv.maxRoots lockfiles of at most limit:w2.uv.maxFileBytes, over the smallest array element the parser counts, limit:uv.minRecordBytes, rounded down. The count is cumulative, so bytes bound the input first. It follows the uv root setting (L11, Q1(a)). Approved by the maintainer on 2026-11-27 (L11, #383).',
    {
      protects: 'Caps cumulative dependency edges parsed from uv.lock, bounding graph input size.',
      effect: 'Debiting past the cap throws budget and the head side yields a budget gap.',
      test: 'src/evidence/uv.test.ts > enforces file, edge, marker and selected-root caps at boundaries',
    },
  ),
  derived(
    'uv.minRecordBytes',
    'bytes',
    [],
    () => Buffer.byteLength('1,'),
    'The fewest bytes one counted record can take in a uv file: the uv parsers debit every element of a package, dependency or requires-dist array before they check it (src/evidence/uv-lock.ts, src/evidence/uv-manifest.ts), and the shortest TOML array element is a one-digit value and its comma. Approved by the maintainer on 2026-11-27 (L11, #383).',
    {
      protects:
        'Sizes the uv package, declaration and edge counts from the file bytes, so the count bounds never sit below what the bytes admit.',
      effect:
        'Not enforced: it is the divisor of limit:w2.uv.maxPackages, limit:w2.uv.maxDeclarations and limit:w2.uv.maxEdges.',
      test: 'src/evidence/uv-lock.test.ts > every array element counts as one record, so a record can be as small as uv.minRecordBytes',
    },
  ),
  {
    id: 'w2.uv.maxStringBytes',
    value: 4_096,
    unit: 'bytes',
    protects:
      'Caps each TOML key or string value and requirement text, so one very long string cannot drive unbounded decode and identity work.',
    basis: {
      kind: 'safety',
      reason:
        'Largest legitimate use: requirement, marker and artifact URL strings run to hundreds of bytes; the longest string in four public uv.lock files read on 2026-11-27 is 463 bytes (a resolution marker). Harm: each string is decoded, normalized and, for a requirement, tokenized and kept, so without a per-string cap one string could be the whole file (limit:w2.uv.maxFileBytes) and multiply that work for every entry that names it. Approved by the maintainer on 2026-11-27 (L11, #383).',
    },
    effect: 'A string over the cap throws budget for that entry, which becomes a budget gap.',
    test: 'src/evidence/uv.test.ts > enforces exact/over %s through the real collector across both sides',
  },
  {
    id: 'w2.uv.maxRequirementTokens',
    value: 200,
    unit: 'count',
    protects:
      'Caps lexical tokens per requirement, so one pathological requirement string cannot drive unbounded tokenization.',
    basis: {
      kind: 'safety',
      reason:
        'Largest legitimate use: the longest requirement in four public uv.lock files read on 2026-11-27, a dependency with a four-way platform marker, needs 71 tokens, and the longest requires-dist entry 23. Harm: tokenizing and parsing a requirement is linear in its tokens, and without this cap a string at limit:w2.uv.maxStringBytes would yield up to about 2,000 tokens, each parsed again for every side and root that reads it. Approved by the maintainer on 2026-11-27 (L11, #383).',
    },
    effect:
      'Exceeding the token cap throws budget for that requirement, which becomes a budget gap.',
    test: 'src/evidence/uv.test.ts > enforces exact/over %s through the real collector across both sides',
  },
  {
    id: 'w2.uv.maxMarkerDepth',
    value: 16,
    unit: 'count',
    protects:
      'Caps parenthesis nesting in requirement environment markers, so nested markers cannot drive unbounded recursion.',
    basis: {
      kind: 'safety',
      reason:
        'Largest legitimate use: uv writes markers as a disjunction of conjunctions, one level of parentheses; across the 1,546 requires-dist entries and 378 dependency markers of four public uv.lock files read on 2026-11-27 the deepest nests one. Harm: the marker parser recurses once per parenthesis, and plain recursion overflows the call stack at about 9,640 frames (measured on 2026-11-27 under Node 22). Approved by the maintainer on 2026-11-27 (L11, #383).',
    },
    effect:
      'Exceeding the nesting depth throws budget for that requirement, which becomes a budget gap.',
    test: 'src/evidence/uv.test.ts > enforces file, edge, marker and selected-root caps at boundaries',
  },
  configured(
    'w2.uv.maxRoots',
    20,
    'count',
    {
      setting: 'limits.coverage.uvRoots',
      tradeoff:
        'Raise it when PRs change more uv projects than it reads, at the cost of quota and time from limits.githubRequests.session; each project costs its pyproject.toml and uv.lock reads. Lower it to spend less on PRs that touch many Python projects; projects past it are not read, and the review says so.',
      maximum: 'dependabot.maxRoots',
    },
    "The adopter: each selected uv root costs pyproject.toml and uv.lock reads on both sides from the session's GitHub requests, so a larger setting buys coverage of more Python projects with quota and time. Coverage bound category (L11, Q9(a)); its hard maximum is the roots dependabot.yml may name.",
    {
      protects:
        'Caps the number of selected uv roots read, so many changed directories cannot multiply file reads beyond the session budget.',
      effect:
        "Configured roots above the cap make the uv reader's input invalid; discovered roots past the cap are not read and each adds a budget gap.",
      test: 'src/evidence/uv.test.ts > enforces file, edge, marker and selected-root caps at boundaries',
    },
  ),
  retainedSetting('w2.uv.maxRetainedBytes', 'limits.evidenceBytes.uvRetained', 1_000_000, 'bytes', {
    tradeoff:
      "Raise it when the list of a PR's uv package changes is cut short. Lower it to leave more memory for the review packet.",
    protects: 'Caps serialized uv metadata bytes kept in memory and handed to the graph stage.',
    effect:
      'The metadata is trimmed to the longest fitting root prefix with explicit budget gaps; if no prefix fits the result is unavailable with reason budget.',
    test: 'src/evidence/uv.test.ts > retention keeps a deterministic root prefix and every omitted file scope visible',
  }),
  derived(
    'w2.graph.maxGraphWork',
    'count',
    [
      'evidence.envelope.totalTimeoutMs',
      'runner.parseMsPerGraphWorkUnit',
      'runner.parseCountGraphWorkUnit',
      'runner.parseExponentGraphWorkUnit',
    ],
    harmPoint,
    `The CPU harm point of the graph work count (harmPoint in src/limits.ts), measured on the npm stage, the costlier per unit (the uv stage charges the same budget): the count at which the slowest run, with the allowance of #467 for a runner 10 times slower, takes a quarter of limit:evidence.envelope.totalTimeoutMs, on the cost curve through the largest count the probe timed, limit:runner.parseCountGraphWorkUnit units at limit:runner.parseMsPerGraphWorkUnit each, growing as the count to the power limit:runner.parseExponentGraphWorkUnit: count × (deadline ÷ 4 ÷ 10 ÷ (cost × count))^(1/exponent), rounded down, so 490,061 × (6,000 ÷ 975.7)^(1/1) = 3,013,561 at the defaults, 6.15 times the largest count timed. It follows the evidence deadline setting. The probe's synthetic npm lockfiles at limit:w2.npm.maxFileBytes need 108,259 units (chain) and 123,293 (star), and the synthetic uv locks of the earlier stop note needed up to 2,527,674 units at 469 packages (npm run probe:parse-cost -- harm graph-uv, 2026-11-28); no real uv PR has been timed, and a real lock is a shallower graph than those. A higher count enlarges no structure: the graph stage's input and output are held inside limit:w2.graph.maxRetainedBytes. limit:packet.bytes does not depend on it. ${L11_EXIT_APPROVAL}: D9(a), as with the other harm-point caps (${L11_HARM_APPROVAL}).`,
    {
      protects:
        'Caps structural inspection and proof-search steps in the npm and uv graph stages, so PR-controlled dependency graphs cannot drive unbounded CPU time.',
      effect:
        'Exhaustion throws budget: the uv graph result is unavailable with reason budget, while the uv core inventory with budget observations is kept at the minimum passing work; npm proofs past the cut are truncated with budget reasons.',
      test: 'src/evidence/uv-paths.test.ts > optional proof-work exhaustion retains the entire usable inventory and an explicit limit',
    },
  ),
  ...parseFit(
    {
      cost: 'runner.parseMsPerGraphWorkUnit',
      count: 'runner.parseCountGraphWorkUnit',
      exponent: 'runner.parseExponentGraphWorkUnit',
    },
    'w2.graph.maxGraphWork',
    {
      counter: 'graph-npm',
      corpus:
        'npm package-lock.json pairs of chain and star graphs filling doubling sizes around limit:w2.npm.maxFileBytes (190,172 to 3,042,756 bytes), one member changed, run through the npm graph stage (src/evidence/npm-graph.ts) with its work cap lifted; measured on 2026-11-28 for the L11 exit, after the file cap became 760,689 bytes',
      shape: 'star',
      series:
        '31,313 to 490,061 units, the slowest run takes 77.6, 138.3, 207.3, 478.1 and 975.7 ms',
      count: 490_061,
      slowestMs: '975.7',
      msPerUnit: 0.001991,
      fitted: '0.9171',
      exponent: 1,
      spread: '4.38 times',
      extrapolation: '6.15',
    },
  ),
  retainedSetting(
    'w2.graph.maxRetainedBytes',
    'limits.evidenceBytes.graphRetained',
    2_000_000,
    'bytes',
    {
      tradeoff:
        "Raise it when the review can't work out how the changed packages depend on each other, or drops the proof of how they do. Lower it to leave more memory for the review packet.",
      protects:
        "Caps serialized bytes of the graph stage's input and output, so inventories and proofs cannot grow retained memory without bound.",
      effect:
        'Input over the cap throws budget; an output that cannot fit is unavailable with reason budget; optional proofs are dropped first and scope records kept.',
      test: 'src/evidence/npm-graph.test.ts > second proofs are dropped after pair verdicts, and core overflow still fails the result',
    },
  ),
  derived(
    'w2.registry.maxRequests',
    'count',
    ['evidence.allocation.registry.maxRequests'],
    copy,
    "The registry reader's request ceiling is its allocation share's request cap; the reader gets the share scaled from the npm inventory's members, capped here.",
    {
      protects:
        'Caps uncached registry requests per session, so the credential-free registry fetch cannot run past the registry share of the envelope.',
      effect:
        'The next uncached request throws budget before dispatch, and later uncached reads return unavailable with reason budget.',
      test: 'src/evidence/npm-registry.test.ts > a request budget stops subsequent uncached reads',
    },
  ),
  derived(
    'w2.registry.maxResponseBytes',
    'bytes',
    ['evidence.envelope.maxResponseBytes'],
    copy,
    "The registry reader's response cap is the envelope's response cap.",
    {
      protects:
        'Caps one registry response, so a single oversized registry document cannot exhaust memory.',
      effect:
        'An oversized response fails only its own read with reason budget; later reads still run.',
      test: 'src/evidence/npm-registry.test.ts > an oversized response fails only its own read',
    },
  ),
  derived(
    'w2.registry.maxTotalBytes',
    'bytes',
    ['evidence.allocation.registry.maxTotalBytes'],
    copy,
    "The registry reader's byte cap is its allocation share's byte cap.",
    {
      protects:
        'Caps cumulative registry response bytes per session, so many registry reads cannot exceed the registry allocation.',
      effect:
        'The read whose bytes would exceed the cap fails with reason budget, and later reads also return budget.',
      test: 'src/evidence/npm-registry.test.ts > total deadlines and byte exhaustion stop later requests',
    },
  ),
  derived(
    'w2.registry.maxJsonEntries',
    'count',
    [
      'evidence.envelope.totalTimeoutMs',
      'runner.parseMsPerRegistryJsonEntry',
      'runner.parseCountRegistryJsonEntry',
      'runner.parseExponentRegistryJsonEntry',
    ],
    harmPoint,
    `The CPU harm point of the cumulative registry JSON entry count (harmPoint in src/limits.ts): the count at which the slowest run, with the allowance of #467 for a runner 10 times slower, takes a quarter of limit:evidence.envelope.totalTimeoutMs, on the cost curve through the largest count the probe timed, limit:runner.parseCountRegistryJsonEntry entries at limit:runner.parseMsPerRegistryJsonEntry each, growing as the count to the power limit:runner.parseExponentRegistryJsonEntry: count × (deadline ÷ 4 ÷ 10 ÷ (cost × count))^(1/exponent), rounded down, so 1,398,101 × (6,000 ÷ 527.5)^(1/1.15) = 11,580,704 at the defaults, 8.28 times the largest count timed. It follows the evidence deadline setting. Legitimate use is below it: the 4,251 recorded npm version documents hold 477,274 entries in 15,021,998 bytes (npm run probe:parse-cost -- use, on 2026-11-28), so a run that spends limit:w2.registry.maxTotalBytes at that density counts about 133,260, which the earlier 100,000 refused. A higher count enlarges no parsed structure: a JSON entry takes at least 2 bytes, so limit:w2.registry.maxTotalBytes (4,194,304) holds at most 2,097,152 entries across the run, below this cap, and binds first; the registry byte share is held in the evidence-phase heap at limit:runner.heapBytesPerRetainedByte, and limit:packet.bytes does not depend on it. ${L11_HARM_APPROVAL}.`,
    {
      protects:
        'Caps cumulative JSON entries in registry documents, so a very large registry document cannot drive unbounded parse work.',
      effect: 'Crossing the cap throws budget and the read is unavailable with reason budget.',
      test: 'src/evidence/npm-registry.test.ts > registry JSON entries at the cap parse and one more entry is a budget failure',
    },
  ),
  ...parseFit(
    {
      cost: 'runner.parseMsPerRegistryJsonEntry',
      count: 'runner.parseCountRegistryJsonEntry',
      exponent: 'runner.parseExponentRegistryJsonEntry',
    },
    'w2.registry.maxJsonEntries',
    {
      counter: 'registry',
      corpus:
        'registry documents of numbers, empty arrays and empty objects filling doubling sizes around limit:w2.registry.maxResponseBytes, parsed and walked by the npm registry reader (src/evidence/npm-registry.ts) with its count caps lifted',
      shape: 'empty objects',
      series:
        '87,381 to 1,398,101 entries, the slowest run takes 22.6, 44.6, 54.5, 232.7 and 527.5 ms',
      count: 1_398_101,
      slowestMs: '527.5',
      msPerUnit: 0.0003773,
      fitted: '1.1472',
      exponent: 1.15,
      spread: '1.60 times',
      extrapolation: '8.28',
    },
  ),
  {
    id: 'w2.registry.maxJsonDepth',
    value: 32,
    unit: 'count',
    protects:
      'Caps nesting depth in registry documents, so deep JSON cannot exhaust the stack or CPU in the walker.',
    basis: {
      kind: 'safety',
      reason:
        'Largest legitimate use: an npm version document nests about four levels; the next, typescript, react, @babel/core and eslint version documents read from registry.npmjs.org on 2026-11-27 nest four. Harm: the reader walks the parsed value and serializes what it keeps, and JSON.stringify overflows the call stack at about 4,166 levels of nested arrays (measured on 2026-11-27 under Node 22). The cap sits far between the two. Approved by the maintainer on 2026-11-27 (L11, #383).',
    },
    effect: 'Exceeding the depth throws budget and the read is unavailable with reason budget.',
    test: 'src/evidence/npm-registry.test.ts > registry JSON nesting at the depth cap parses and one level deeper is a budget failure',
  },
  derived(
    'w2.registry.requestTimeoutMs',
    'milliseconds',
    ['evidence.envelope.requestTimeoutMs'],
    copy,
    "The registry reader's request timeout is the envelope's request timeout.",
    {
      protects:
        'Bounds one registry request and its stalled body, so a hung registry response cannot hold the job.',
      effect:
        'The request is aborted at the smaller of this value and the time left, and the result is unavailable with reason timeout.',
      test: 'src/evidence/npm-registry.test.ts > request deadlines bound a fetch and stalled body even when transport ignores abort',
    },
  ),
  derived(
    'w2.totalTimeoutMs',
    'milliseconds',
    ['evidence.envelope.totalTimeoutMs'],
    copy,
    "The W2 total timeout is the envelope's total timeout.",
    {
      protects:
        "Caps the W2 read's total time at the job envelope, so analysis stops before the runner's job timeout kills the run.",
      effect:
        'Each reader gets the smaller of this value and the time left before the deadline; when the envelope runs out, reads stop with reason timeout and partial evidence is kept.',
      test: 'src/collection.test.ts > limits the session to %s',
    },
  ),
  // Research readers, from research.ts.
  {
    id: 'research.maxJsonEntries',
    value: 1_250_000,
    unit: 'count',
    protects:
      'Untrusted upstream JSON cannot make a research reader parse an unbounded number of entries (CPU and memory).',
    basis: {
      kind: 'safety',
      reason:
        'The largest legitimate use is limit:packet.changes members at the highest cumulative upstream entries per member measured on the #462 uv PRs. Those PRs used, in PR order, 251,223 entries for 34 members, 246,140 for 32, 240,318 for 31, and 225,529 for 29; the highest per member is 7,777 (the 29-member PR), so 160 × 7,777 = 1,244,320, under the cap. In practice the upstream byte ceiling stops reading at about 62 members, about 482,000 entries at 7,777 per member, so the practical margin is about 2.6×. Harm begins near 18 million: a bench on the development Mac on 2026-11-27 (#467) measured JSON copying at 33 ms per 100,000 entries, and with a 10× allowance for a slower runner, 18 million entries would spend a quarter of limit:evidence.envelope.totalTimeoutMs on JSON copy alone. The cap sits above the first and far below the second. The same value also caps TOML entries in upstream pyproject reads (src/evidence/upstream-github.ts:175) and license expression tokens (src/evidence/policy-signals-licenses.ts:64); there the per-response byte caps bound the input first. Approved by the maintainer on 2026-11-27, #467; raised from 1,000,000 for a change default of 160, approved on 2026-12-25 (SPEC-limit-register, K3, #583).',
    },
    effect:
      "Exceeding the cap fails that reader's read with reason budget; the stage stops and is recorded unavailable with its reason.",
    test: 'src/research.test.ts > the npm registry reader counts exactly research.maxJsonEntries entries and refuses one more',
  },
  {
    id: 'research.maxJsonDepth',
    value: 32,
    unit: 'count',
    protects:
      'Untrusted upstream JSON cannot nest deeper than the cap, so parsing cannot exhaust the stack or CPU.',
    basis: {
      kind: 'safety',
      reason:
        "Measured with npm run probe:json-depth on 2026-11-28 under Node 24.22.3, the action's runtime. Largest legitimate use, counted as the readers count it (the root is depth 0), from `nesting` over a downloaded corpus: 4,251 npm version documents from the public registry nest at most 8 levels; 2,000 PyPI project and release documents nest at most 5; and the 20 example responses GitHub's OpenAPI description gives for the repository, ref, tag, contents, release, compare, commit and global-advisory reads nest at most 5. OSV was not sampled: the session's network egress refused api.osv.dev, so no OSV response could be read. The OSV schema instead fixes a query response at 9 levels outside its free-form database_specific and ecosystem_specific objects. Harm, from `overflow`: the readers walk the parsed value with an explicit stack and keep it with structuredClone, which overflows the call stack at 3,301 levels of nested arrays, and JSON.stringify at 4,471. The cap sits far between the two. The same value bounds TOML and marker nesting in upstream pyproject reads and license-expression nesting, whose inputs the per-response byte cap also bounds. Approved by the maintainer on 2026-11-27 (L11, #383).",
    },
    effect:
      "Input nested deeper than the cap fails that reader's read with reason budget; the stage is recorded unavailable.",
    test: 'src/evidence/advisory-read.test.ts > advisory JSON depth accepts the register depth exactly and refuses one level deeper',
  },
  derived(
    'research.maxRetainedBytes',
    'bytes',
    ['research.cache.maxTotalBytes'],
    copy,
    "A research reader may keep what research may read: the registry, upstream, advisory, and signals byte shares that bound the run's research cache. That is about 104 MB of raw cached bodies (about 102 MB at the change default of 128, before #583); parsed copies and V8 object overhead make the worst-case heap a few hundred MB to about 1 GB, still within the default Node heap on the smallest standard GitHub-hosted Linux runner (2 CPUs and 8 GB for private repositories, https://docs.github.com/en/actions/reference/runners/github-hosted-runners, checked 2026-11-27). Approved by the maintainer on 2026-11-27, #467. Since #480 (2026-11-29) the cache total leaves out the publish-time share, whose reader bypasses the cache and keeps only the times it asked for, inside this cap.",
    {
      protects:
        'Bytes a research stage keeps from untrusted responses are bounded, so retained evidence cannot exhaust memory.',
      effect:
        'Exceeding the cap sets the stage stop to budget; the stage stops, keeps the members it already retained, and records the stop.',
      test: 'src/research.test.ts > the npm registry reader retains exactly research.maxRetainedBytes and refuses one byte more',
    },
  ),
  // Policy signals, from policy-signals-evidence.ts.
  {
    id: 'signals.attemptsPerMember',
    unit: 'count',
    protects:
      'Optional signal attempts per member come only from fixed call sites, so the per-member attempt count is structurally bounded and cannot grow with untrusted data.',
    effect:
      'No runtime cap: the constant is exported and read by no runtime code. An attempt count above 15 would be a code defect, not a trimmed result.',
    basis: {
      kind: 'derived',
      inputs: [],
      formula: () => 15,
      description:
        'Each member gets at most 15 signal attempts, one per fixed call site over its sides and the optional categories; no loop runs over untrusted data.',
      structuralTest:
        'src/evidence/policy-signals.test.ts > optional attempt exhaustion keeps a bounded explained result and known deprecation findings',
    },
    test: 'src/evidence/policy-signals.test.ts > optional attempt exhaustion keeps a bounded explained result and known deprecation findings',
  },
  // Snapshot reads, from snapshot.ts.
  {
    id: 'github.blobEnvelopeBytes',
    value: 512,
    unit: 'bytes',
    protects:
      'Bounds the JSON a Get a blob response spends outside its content, so the decoded bytes one response of limit:github.maxResponseBytes carries can be derived.',
    basis: {
      kind: 'safety',
      reason:
        "Largest legitimate use: the response holds sha, node_id, size, url, content and encoding (https://docs.github.com/en/rest/git/blobs#get-a-blob, read 2026-11-28), written compactly. Outside the content and the node id that is 75 bytes of keys and punctuation, a 40-character sha, at most 7 size digits for a blob the response cap admits, the 8 characters of base64, and a url of https://api.github.com/repos/{owner}/{repo}/git/blobs/{sha}, at most 220 bytes with GitHub's 39-character account and 100-character repository names: 350 bytes, which leaves 162 for the node id, more than either node id format GitHub writes. Harm: none at run time; a larger envelope would make a blob at limit:snapshot.maxReadableBlobBytes fail its response cap with budget, which stops the snapshot read share instead of giving the file's own size failure. No recorded blob response pins it yet (L11 item 9 and 12 review follow-up, 2026-11-28).",
    },
    effect:
      'Not enforced: limit:snapshot.maxReadableBlobBytes is derived from it, and through it the config and Dependabot file caps.',
    test: 'src/snapshot.test.ts > a blob at snapshot.maxReadableBlobBytes fits one GitHub blob response and one byte more does not',
  },
  derived(
    'snapshot.maxReadableBlobBytes',
    'bytes',
    ['snapshot.maxBlobBytes', 'github.maxResponseBytes', 'github.blobEnvelopeBytes'],
    (blob, response, envelope) => Math.min(blob, blobDecodedCapacity(response, envelope)),
    'The largest file the snapshot can read in one blob response: the smaller of limit:snapshot.maxBlobBytes and the decoded bytes one response of limit:github.maxResponseBytes carries with an envelope of limit:github.blobEnvelopeBytes. GitHub returns blob content base64, wrapped at 60 characters, and each line break is written as an escaped \\n, so 45 decoded bytes cost 62 response bytes (blobDecodedCapacity in src/limits.ts): about (1,048,576 − 512) × 45 ÷ 62. A file between it and limit:snapshot.maxBlobBytes would pass the blob size check and then fail its response cap, which stops the snapshot read share; caps that copy it refuse such a file from its tree size instead. The base64 rule is from the L11 evidence proposal (2026-11-28, #383); added by the L11 item 9 and 12 review follow-up (2026-11-28).',
    {
      protects:
        'Keeps the file caps of blobs the snapshot reads whole at what one blob response can carry, so an oversized file gets its own size failure.',
      effect:
        'Not enforced directly: limit:config.maxBytes and limit:dependabot.maxFileBytes copy it.',
      test: 'src/snapshot.test.ts > a blob at snapshot.maxReadableBlobBytes fits one GitHub blob response and one byte more does not',
    },
  ),
  derived(
    'snapshot.maxBlobBytes',
    'bytes',
    ['github.maxResponseBytes', 'github.blobEnvelopeBytes'],
    blobDecodedCapacity,
    'The most decoded bytes one Get a blob response can carry inside the GitHub response cap, limit:github.maxResponseBytes, with an envelope of limit:github.blobEnvelopeBytes: GitHub returns blob content base64, wrapped at 60 characters, each line break written as an escaped \\n (https://docs.github.com/en/rest/git/blobs), so 45 decoded bytes cost 62 response bytes (blobDecodedCapacity in src/limits.ts), about (1,048,576 − 512) × 45 ÷ 62. The reader cannot fetch a larger blob in one response, so a larger cap would only let a file pass the size check and then fail its response cap. It follows the evidence response cap. Approved by the maintainer on 2026-11-27 (L11, area 2, #383). The recorded blob response that pins the base64 rule is still owed (L11 stops proposal, live runs).',
    {
      protects:
        'A repository blob larger than the cap is refused before it is fetched, so one file cannot make the snapshot read unbounded bytes (memory and network).',
      effect:
        'The blob is refused before fetching with reason budget; the snapshot read is reported unusable with that reason.',
      test: 'src/snapshot.test.ts > a link target at snapshot.maxBlobBytes is read and one byte more is refused unfetched',
    },
  ),
  derived(
    'snapshot.maxTreeEntries',
    'count',
    ['evidence.allocation.transport.snapshot.maxTotalBytes', 'snapshot.minTreeEntryBytes'],
    (bytes, entryBytes) => Math.floor(bytes / entryBytes),
    'As many tree entries as the snapshot byte share, limit:evidence.allocation.transport.snapshot.maxTotalBytes, can carry at the smallest entry the snapshot accepts, limit:snapshot.minTreeEntryBytes, rounded down. GitHub documents no entry limit for a non-recursive tree, and the bytes bound the listing first, so the count never cuts a listing the share admits. It follows the snapshot byte setting (L11, Q1(a)). Approved by the maintainer on 2026-11-27 (L11, Q7(a), #383).',
    {
      protects:
        'The total number of tree entries listed from GitHub is bounded, so a very large repository cannot make the snapshot listing unbounded (memory and requests).',
      effect:
        'Once the running count exceeds the cap, the listing throws Unavailable with the default reason unknown, and the snapshot is reported unusable.',
      test: 'src/snapshot.test.ts > a listing at snapshot.maxTreeEntries is read and one more entry is refused',
    },
  ),
  derived(
    'snapshot.minTreeEntryBytes',
    'bytes',
    [],
    () =>
      Buffer.byteLength(
        JSON.stringify({ path: 'a', mode: '040000', type: 'tree', sha: '0'.repeat(40) }),
      ) + 1,
    'The serialized size of the smallest tree entry the snapshot accepts (classifyEntry, src/snapshot.ts): a one-character path, a six-character mode, the four-character type tree, a 40-character sha and no optional field, plus the comma that separates it from the next entry. Approved by the maintainer on 2026-11-27 (L11, Q7(a), #383).',
    {
      protects:
        'Sizes limit:snapshot.maxTreeEntries from the snapshot byte share, so the count bound never sits below what the bytes admit.',
      effect: 'Not enforced: it is the divisor of limit:snapshot.maxTreeEntries.',
      test: 'src/snapshot.test.ts > the smallest tree entry the snapshot accepts serializes to snapshot.minTreeEntryBytes',
    },
  ),
  // GitHub reads, from runtime.ts. Each mirrors the evidence share it is read from.
  derived(
    'github.snapshot.maxRequests',
    'count',
    ['evidence.allocation.transport.snapshot.maxRequests'],
    copy,
    "The GitHub snapshot share's request cap mirrors the transport snapshot allocation.",
    {
      protects:
        'Snapshot reads have their own request share, so a heavy snapshot cannot use up the requests that freshness checks need after a slow model run (time and API quota).',
      effect:
        'The transport refuses the next snapshot read with reason budget; freshness reads are unaffected.',
      test: 'src/runtime.test.ts > refuses a %s read after its own request share',
    },
  ),
  derived(
    'github.snapshot.maxTotalBytes',
    'bytes',
    ['evidence.allocation.transport.snapshot.maxTotalBytes'],
    copy,
    "The GitHub snapshot share's byte cap mirrors the transport snapshot allocation.",
    {
      protects:
        'Snapshot reads have a byte share, so one large snapshot cannot exhaust the response bytes that other reads depend on (memory and quota).',
      effect:
        "Once the share's bytes are spent, the next snapshot read returns budget; the freshness share is untouched.",
      test: "src/runtime.test.ts > stops a %s read at that share's byte limit and leaves the other share alone",
    },
  ),
  derived(
    'github.freshness.maxRequests',
    'count',
    ['evidence.allocation.transport.freshness.maxRequests'],
    copy,
    "The GitHub freshness share's request cap mirrors the transport freshness allocation.",
    {
      protects:
        'Freshness reads keep a reserved request share, so a finished review can still be checked after a slow model run (time and API quota).',
      effect:
        'The transport refuses the next freshness read with reason budget; snapshot reads are unaffected.',
      test: 'src/runtime.test.ts > refuses a %s read after its own request share',
    },
  ),
  derived(
    'github.freshness.maxTotalBytes',
    'bytes',
    ['evidence.allocation.transport.freshness.maxTotalBytes'],
    copy,
    "The GitHub freshness share's byte cap mirrors the transport freshness allocation.",
    {
      protects:
        'Freshness reads keep a reserved byte share, so snapshot traffic cannot starve the checks that run after a slow model (memory and quota).',
      effect:
        "Once the freshness share's bytes are spent, the next freshness read returns budget; the snapshot share is untouched.",
      test: "src/runtime.test.ts > stops a %s read at that share's byte limit and leaves the other share alone",
    },
  ),
  derived(
    'github.maxResponseBytes',
    'bytes',
    ['evidence.envelope.maxResponseBytes'],
    copy,
    "The GitHub response cap mirrors the evidence envelope's response cap.",
    {
      protects:
        'A GitHub response body larger than the cap is not read in full, so one response cannot exhaust memory (memory).',
      effect:
        'Reading stops once the cap is exceeded, the body is cancelled, and the read returns budget.',
      test: 'src/runtime.test.ts > stops reading an HTTP %i body once it exceeds the per-response bound',
    },
  ),
  derived(
    'github.requestTimeoutMs',
    'milliseconds',
    ['evidence.envelope.requestTimeoutMs'],
    copy,
    "The GitHub request timeout mirrors the evidence envelope's request timeout.",
    {
      protects:
        'A GitHub request cannot run longer than the cap, so a stalled connection cannot hold the job past its window (time). The always-run failure attempt runs past the window on purpose: each of its requests runs under the lesser of this cap and the cancel grace left (G1 requirement 9, #282).',
      effect: 'The request times out at the cap with reason timeout, and its body is cancelled.',
      test: 'src/runtime.test.ts > times out and cancels an error body that never finishes',
    },
  ),
  derived(
    'github.totalTimeoutMs',
    'milliseconds',
    ['evidence.envelope.totalTimeoutMs'],
    copy,
    "The GitHub total timeout mirrors the evidence envelope's total timeout.",
    {
      protects:
        'The GitHub evidence reads share one deadline, so the reads cannot outlive the job window (time).',
      effect:
        'A late request is limited to the time left before the deadline and returns timeout when that time runs out.',
      test: 'src/runtime.test.ts > limits a late request to the time left in the total deadline',
    },
  ),
  // Source context, from context.ts. Packet copies mirror the packet entry they bound.
  derived(
    'context.maxDependencies',
    'count',
    ['packet.changes'],
    copy,
    "The context dependency cap mirrors the packet's change cap.",
    {
      protects:
        "The packet validator rejects a context with more dependency entries than the packet's change cap, limit:packet.changes, so a longer list cannot be sent in a packet.",
      effect:
        'More than limit:context.maxDependencies dependency identities fail the whole source context (category input) before any enumeration or content read; no partial result is kept.',
      test: 'src/context.test.ts > dependency identities are bounded and cannot share IDs',
    },
  ),
  derived(
    'context.maxIdCodeUnits',
    'code units',
    ['packet.idCodeUnits'],
    copy,
    "The context identifier cap mirrors the packet's identifier cap.",
    {
      protects:
        'Packet identifiers are capped at 256 code units, so a longer dependency id or name would fail packet validation.',
      effect:
        'An id or name over 256 code units fails the whole source context (category input) before any read; no partial result.',
      test: 'src/context.test.ts > dependency identities are bounded and cannot share IDs',
    },
  ),
  derived(
    'context.maxPathBytes',
    'bytes',
    ['packet.identityBytes'],
    copy,
    "The context path cap mirrors the packet's identity byte cap that bounds every path.",
    {
      protects:
        'Paths are refused above 1,024 UTF-8 bytes before any filesystem call, matching the packet identity cap that bounds every path.',
      effect:
        'A configured path over 1,024 bytes fails the source context with category path, with no lstat. An over-long tracked path also fails the context with category path. No partial result.',
      test: 'src/context.test.ts > UTF-8 path budget accepts 1,024 bytes and rejects 1,025 before stat',
    },
  ),
  derived(
    'context.maxSourceContextBytes',
    'bytes',
    ['packet.contextBytes'],
    copy,
    "The serialized source-context cap mirrors the packet's context byte cap.",
    {
      protects:
        'The packet rejects a context whose serialized JSON exceeds limit:packet.contextBytes (budget), so the collector must stop before that point.',
      effect:
        'The empty-context check (src/context.ts:319) fails a context with category budget, before any content is read, when its widest reservation is over the cap. With every id and name at limit:context.maxIdCodeUnits that reservation is 119,877 bytes at 148 dependencies, under the cap, and 120,685 at 149, over it, so 149 to limit:context.maxDependencies such dependencies are refused (accepted with the change default of 160, SPEC-limit-register K4, #583); the test pins both sides. Real ids are much shorter. During collection the fact that would overflow is dropped with reason context-byte-limit and collection stops, keeping facts already added (partial).',
      test: 'src/context.test.ts > the serialized context cap admits a context of exactly the cap and drops the fact one byte past it',
    },
  ),
  derived(
    'context.maxSourceExcerptCodeUnits',
    'code units',
    ['packet.excerptCodeUnits'],
    copy,
    "The excerpt cap mirrors the packet's excerpt code-unit cap.",
    {
      protects:
        'The packet caps each excerpt at 500 code units, so the collector must cut excerpts to that length before building facts.',
      effect:
        'Excerpts are cut to 500 code units with excerptTruncated set. A match whose name falls past the cut is dropped with reason excerpt-limit. Other facts and partial status are kept.',
      test: 'src/context.test.ts > exact 500-unit excerpts and multibyte file-byte boundaries are enforced',
    },
  ),
  derived(
    'context.maxSourceFactsPerDependency',
    'count',
    ['packet.facts'],
    copy,
    "The fact cap per dependency mirrors the packet's fact cap.",
    {
      protects:
        'The packet caps facts per dependency at limit:packet.facts, so the collector must stop adding facts at that count.',
      effect:
        'The fact past the cap for a dependency is not added. Reason fact-limit is recorded, status is partial, and the facts up to the cap are kept.',
      test: 'src/context.test.ts > line and fact caps retain identity, complete characters, and visible limits',
    },
  ),
  derived(
    'snapshot.fixedReads',
    'count',
    [],
    () => SNAPSHOT_FIXED_READS,
    `The snapshot reads ${SNAPSHOT_FIXED_READS} times before any excerpt file in the shallowest layout: the repository, the commit, the root listing, the .github listing, the config blob, the Dependabot blob and one source-root listing (src/snapshot.ts), fixed call sites. It is the hard minimum of the snapshot request share, so a share cannot fall below the reads every snapshot makes (L12, decision 6(b), approved by the maintainer on 2026-11-28, #384).`,
    {
      protects:
        'Counts the reads every snapshot makes, so an adopter setting of the snapshot request share cannot fall below them.',
      effect:
        'The config parser rejects a snapshot request share below it with category limits; a share that leaves no excerpt file read is rejected through limit:context.maxSourceCandidates.',
      test: 'src/snapshot.test.ts > a single-directory layout reads exactly the snapshot share for the excerpt file cap',
    },
  ),
  derived(
    'snapshot.preConfigReads',
    'count',
    [],
    () => 5,
    'The snapshot reads before the config is parsed: the repository, the commit, the root listing, the .github listing and the config blob (src/snapshot.ts), fixed call sites and a prefix of limit:snapshot.fixedReads. Approved by the user on 2026-11-30 (SPEC-limit-register, Job Timeout Input Amendment J3, #385).',
    {
      protects:
        'Counts the snapshot reads made before the config is parsed, so the job timeout floor holds them before any adopter setting is known.',
      effect: 'Not enforced: it sizes limit:job.timeoutFloorMinutes.',
      test: 'src/snapshot.test.ts > the config is parsed after exactly snapshot.preConfigReads snapshot reads',
    },
  ),
  {
    id: 'context.maxSourceCandidates',
    unit: 'count',
    protects:
      'Each excerpt file is stat-checked, matched against the tracked inventory and read with one blob request, so the number of excerpt files is capped.',
    effect:
      'More excerptFiles than the cap fails config validation. The runtime candidate-limit (src/context.ts) would stop scanning with reason candidate-limit, but validated config keeps the selected set at the cap or fewer, so that branch cannot trigger. A layout whose directories need more reads than the snapshot share holds stops reading where the share runs out and reports budget, keeping the context already read (partial).',
    basis: {
      kind: 'derived',
      inputs: ['evidence.allocation.transport.snapshot.maxRequests'],
      formula: (requests) => requests - SNAPSHOT_FIXED_READS,
      description: `The excerpt files whose blobs the snapshot request share can read after its ${SNAPSHOT_FIXED_READS} fixed reads in the shallowest layout: the repository, the commit, the root listing, the .github listing, the config blob, the Dependabot blob and one source-root listing (src/snapshot.ts). So 200 − ${SNAPSHOT_FIXED_READS} = 193; it follows the snapshot share setting. A deeper layout costs one more tree read for each directory on an excerpt path, and a config link one more blob read; when the share runs out inside collectContext the snapshot stops reading, keeps what it read, and reports budget for every configured path not yet read, never missing-source (SPEC-source-context, Amended L11), so no count of excerpt files can make the snapshot unavailable. Approved by the maintainer on 2026-11-28 (L11, item 8(a), #383).`,
      structuralTest:
        'src/snapshot.test.ts > a single-directory layout reads exactly the snapshot share for the excerpt file cap',
    },
    test: 'src/config.test.ts > the excerpt file cap admits exactly the registered count and rejects one more',
  },
  derived(
    'context.maxTrackedPathEntries',
    'count',
    ['snapshot.maxTreeEntries'],
    copy,
    'The tracked-file inventory is the snapshot listing, so it can hold no more entries than the listing: a copy of limit:snapshot.maxTreeEntries. Approved by the maintainer on 2026-11-27 (L11, #383).',
    {
      protects:
        'The tracked-file inventory is streamed one entry at a time, and the cap stops the scan on an arbitrarily large repository.',
      effect:
        'On the entry past the cap the scan stops with reason inventory-limit and the iterator is closed. Facts already found and partial status are kept.',
      test: 'src/context.test.ts > inventory budget bounds %i records including duplicates',
    },
  ),
  configured(
    'context.maxSourceFileBytes',
    65_536,
    'bytes',
    {
      setting: 'limits.coverage.sourceFileBytes',
      tradeoff:
        'Raise it when source files you want scanned for how your code uses a dependency are skipped as too large (file-byte-limit), at the cost of repository reads and memory per file. Lower it to skip large files and save both.',
      maximum: 'snapshot.maxBlobBytes',
    },
    'The adopter: a larger setting reads longer source files for facts, at the cost of snapshot bytes and heap per file; a smaller one leaves more files unused with file-byte-limit. Coverage bound category (L11, Q9(a)); its hard maximum is the largest blob the snapshot fetches, since a source file arrives as one blob.',
    {
      protects:
        'A source file is read into memory, so each read is capped at 65,536 bytes plus one probe byte.',
      effect:
        'A file over the cap is not used: reason file-byte-limit is recorded, no facts come from it, status is partial, and other files are still scanned.',
      test: 'src/context.test.ts > file cap distinguishes complete exact-boundary content from an overflow',
    },
  ),
  configured(
    'context.maxTotalSourceReadBytes',
    MiB,
    'bytes',
    {
      setting: 'limits.coverage.sourceReadBytes',
      tradeoff:
        "Raise it when the scan of your source stops (total-read-limit) before it reaches the files you want, at the cost of repository reads; it can't exceed limits.evidenceBytes.snapshot. Lower it to read fewer source files.",
      maximum: 'evidence.allocation.transport.snapshot.maxTotalBytes',
    },
    'The adopter: a larger setting reads more source files for facts, at the cost of snapshot bytes; a smaller one stops collection earlier with total-read-limit. Coverage bound category (L11, Q9(a)); its hard maximum is the snapshot byte share, through which every source byte is read.',
    {
      protects:
        'Total content read per run is capped, so many medium files cannot together read an unbounded amount.',
      effect:
        "When the setting's budget is spent, later files are not read. Reason total-read-limit is recorded and collection stops; facts already found are kept (partial).",
      test: 'src/context.test.ts > total returned bytes, including overflow probes, never exceed one MiB',
    },
  ),
  // Dependabot roots, from dependabot-roots.ts.
  derived(
    'dependabot.maxFileBytes',
    'bytes',
    ['snapshot.maxReadableBlobBytes'],
    copy,
    'The Dependabot config is a blob the snapshot reads, so it can be no larger than limit:snapshot.maxReadableBlobBytes, the largest blob one response carries under the base64 rule, which binds before limit:snapshot.maxBlobBytes; a larger file is refused from its tree size, unfetched, with budget, rather than stopping the snapshot read share at its blob response (L11 item 12 review follow-up, 2026-11-28; it was a copy of limit:snapshot.maxBlobBytes). No document gives a Dependabot file size limit, and the file is controlled by the PR, so this is a parse bound and never an adopter setting. It covers the largest recorded legitimate configs (68,918, 71,729 and 82,528 bytes, among the largest dependabot.yml files GitHub code search returned on 2026-11-28), which the earlier 65,536 refused. The parse is transient: at 1 MiB, above this cap, with the other Dependabot caps of the register, each of the three crafted shapes (densest nodes, updates and roots) is refused with budget at its count cap, after the parser has built the whole document; one parse allocates at most 918,691,592 bytes of heap (an upper bound on its peak, measured with a 1 GiB young generation so no collection runs during it), and after a full collection with the result kept at most 60,928 bytes stay held; the slowest of 5 parses takes 2,646 ms, inside the CPU harm point of limit:dependabot.maxYamlNodes (npm run probe:parse-cost -- heap, on 2026-11-28 under Node 24.22.3). On the production path at this cap, measured as for limit:runner.heapBytesPerWorkflowByte, the confirmed minimum old space, the smallest whole MiB at which 20 runs in a row complete with a 1 MiB semi space, for the densest of the workflow parse-probe shapes, sequences nested to the cap, which the depth cap refuses with budget after the tree is built, is 402 MiB (bisections 401, 402 and 401, and 402 confirmed with none passed over), 406,908,544 bytes beyond the loaded modules, inside the bound above; a parse error or composer error is refused as malformed at the first, so the comma run takes 97,578,624, and the bracket run completes at 13 MiB, below the heap the modules hold (npm run probe:parse-cost -- dependabot-parse, on 2026-12-14 under Node 24.18.0, the release .tool-versions pins, on macOS arm64). The parse runs in the snapshot, before any evidence is retained, inside limit:runner.heapBytes. Approved by the maintainer on 2026-11-28 (L11, item 12(a), #383). Re-measured with the confirmed method on 2026-12-14 (#544).',
    {
      protects:
        'The Dependabot config is parsed in memory, so its size is capped before any YAML parsing.',
      effect:
        'A file over the cap is not parsed. The whole file is unavailable with reason budget, and no roots are kept.',
      test: 'src/dependabot-roots.test.ts > accepts values exactly at each limit',
    },
  ),
  {
    id: 'dependabot.maxYamlNodes',
    value: 20_000,
    unit: 'count',
    protects:
      'The count of YAML nodes is capped before composition, so untrusted config cannot force unbounded parser work.',
    basis: {
      kind: 'safety',
      reason:
        'Largest legitimate use: among the largest dependabot.yml files GitHub code search returned on 2026-11-28 (14 files above 40,000 bytes, of which 8 are Dependabot version-2 configs), the most nodes the preflight counts is 5,353, and the most the composition charges to its own budget at the same cap is 3,348 (npm run probe:parse-cost -- use, over those files, on 2026-11-28; of the 14, the reader refuses 7, 4 as malformed, 2 at limit:dependabot.maxYamlDepth and 1 for its npm roots, and the counts are taken with the caps lifted). Harm: CPU. As the reader parses, preflights, composes and expands a config at limit:dependabot.maxFileBytes and at doublings up to 16 times it, from 8,185 to 524,281 preflight nodes, the slowest of 5 runs takes 75.5 to 3,546 ms, each doubling multiplying it by 1.53, 1.74, 2.21, 1.79, 2.16 and 2.06, so the cost is linear in the count (npm run probe:parse-cost -- harm dependabot-nodes, on 2026-11-28 under Node 24.22.3, the runtime of the action); from the largest, with the allowance of #467 for a runner 10 times slower, harm begins near 887,000 nodes, where one config would spend a quarter of limit:evidence.envelope.totalTimeoutMs on its parse alone; the 60-second quarter of limit:evidence.envelope.totalTimeoutMs is a borrowed CPU yardstick here, since parseDependabotRoots runs in the snapshot, outside that deadline. The parse is transient: the reader returns only the sorted root lists. The cap sits between the two. Approved by the maintainer on 2026-11-27 (L11, card and Q8(a), #383).',
    },
    effect: 'Exceeding 20,000 nodes fails the whole file with budget, and no roots are read.',
    test: 'src/dependabot-roots.test.ts > the YAML node cap admits exactly the registered node count and refuses one node more',
  },
  {
    id: 'dependabot.maxYamlDepth',
    value: 16,
    unit: 'count',
    protects:
      'YAML nesting is capped, so the parse and compose cannot recurse without bound on untrusted input.',
    basis: {
      kind: 'safety',
      reason:
        'Largest legitimate use: a Dependabot config nests about five collections (updates, an entry, its directories, ignore or groups lists); the largest dependabot.yml files GitHub code search returned on 2026-11-28 (14 files above 40,000 bytes, of which 8 are Dependabot version-2 configs) nest at most 6 levels as the preflight counts them. Harm: the parse and compose of the yaml library, with the options of this reader, overflow the call stack at 776 levels of nested flow sequences in a fresh process (npm run probe:json-depth -- overflow, yamlCompose, on 2026-11-28 under Node 24.22.3, the runtime of the action); the library reports the overflow as a document error, so the file would fail as malformed rather than crash. The cap is checked before composition and sits far between the two. Approved by the maintainer on 2026-11-27 (L11, #383).',
    },
    effect: 'Nesting deeper than 16 fails the whole file with budget, and no roots are read.',
    test: 'src/dependabot-roots.test.ts > reports exceeding the limit on %s as budget',
  },
  derived(
    'dependabot.maxAliasExpansions',
    'count',
    ['w2.actions.maxAliasExpansions'],
    copy,
    "Dependabot's documentation says nothing on YAML anchors, and Dependabot's own parser change to accept them (dependabot-core PR #9653) was still open when checked on 2026-11-28, so whether GitHub accepts them is in doubt; refusing every alias could then reject a legitimate config. The same parser and expansion read workflow files, so the cap copies limit:w2.actions.maxAliasExpansions, and the composed document, aliases expanded, is charged to a node budget of its own at limit:dependabot.maxYamlNodes, so an expansion cannot pass the node cap. Approved by the maintainer on 2026-11-27 (L11, D11 and Q23(b), #383). The copied entry has been the CPU harm point of the workflow reader since 2026-11-28 (L11, follow-up to Q8(a)), far above anything this file can reach: every expansion composes at least one node, so limit:dependabot.maxYamlNodes binds first, and limit:dependabot.maxUpdates bounds the entries that use one, so the composed document is no larger than before.",
    {
      protects:
        'Caps alias expansions in the Dependabot config, so anchors and aliases cannot amplify the composed document beyond the node budget.',
      effect:
        'The alias that exceeds the cap fails the whole file with budget, and no roots are read; at the copied value the node budget refuses first, with the same outcome. A merge through an alias (<<: *name) fails it as unsupported; a literal << key, like any key the reader does not use, is ignored.',
      test: 'src/dependabot-roots.test.ts > expands aliases until the node budget refuses one more',
    },
  ),
  {
    id: 'dependabot.maxUpdates',
    value: 256,
    unit: 'count',
    protects:
      'Each update entry is a Dependabot job definition, and the count is capped so the root scan stays bounded.',
    basis: {
      kind: 'safety',
      reason:
        'Largest legitimate use: among the largest dependabot.yml files GitHub code search returned on 2026-11-28 (14 files above 40,000 bytes, of which 8 are Dependabot version-2 configs), the most update entries in the updates list the reader composes is 200 (npm run probe:parse-cost -- use, over those files, on 2026-11-28; of the 14, the reader refuses 7, 4 as malformed, 2 at limit:dependabot.maxYamlDepth and 1 for its npm roots, and the counts are taken with the caps lifted), in an 82,528-byte config that limit:dependabot.maxFileBytes refuses today. Harm: CPU. As the reader parses and reads a config at limit:dependabot.maxFileBytes and at doublings up to 16 times it, from 419 to 26,885 npm update entries, the slowest of 5 runs takes 33.9 to 943.8 ms, each doubling multiplying it by 1.10, 1.68, 2.10, 1.72, 2.05 and 2.04, so the cost is linear in the count (npm run probe:parse-cost -- harm dependabot-updates, on 2026-11-28 under Node 24.22.3, the runtime of the action); from the largest, with the allowance of #467 for a runner 10 times slower, harm begins near 171,000 entries, where one config would spend a quarter of limit:evidence.envelope.totalTimeoutMs on its parse alone; the 60-second quarter of limit:evidence.envelope.totalTimeoutMs is a borrowed CPU yardstick here, since parseDependabotRoots runs in the snapshot, outside that deadline. The cap sits between the two. Approved by the maintainer on 2026-11-27 (L11, card and Q8(a), #383).',
    },
    effect:
      'More than 256 update entries fail the whole file with budget before any entry is read.',
    test: 'src/dependabot-roots.test.ts > accepts values exactly at each limit',
  },
  {
    id: 'dependabot.maxRoots',
    value: 256,
    unit: 'count',
    protects:
      'Distinct roots per ecosystem are capped, so the root list handed to collectors stays bounded.',
    basis: {
      kind: 'safety',
      reason:
        'Largest legitimate use: among the largest dependabot.yml files GitHub code search returned on 2026-11-28 (14 files above 40,000 bytes, of which 8 are Dependabot version-2 configs), the most distinct npm roots in one config is 207 and the most uv roots 1 (npm run probe:parse-cost -- use, over those files, on 2026-11-28; of the 14, the reader refuses 7, 4 as malformed, 2 at limit:dependabot.maxYamlDepth and 1 for its npm roots, and the counts are taken with the caps lifted); a longer list for an ecosystem this reader ignores is never counted. Harm: CPU. As the reader parses and reads a config at limit:dependabot.maxFileBytes and at doublings up to 16 times it, from 3,530 to 182,750 distinct npm directories, the slowest of 5 runs takes 33.3 to 1,516 ms, each doubling multiplying it by 1.51, 2.04, 2.03, 1.98, 1.98 and 1.86, so the cost is linear in the count (npm run probe:parse-cost -- harm dependabot-roots, on 2026-11-28 under Node 24.22.3, the runtime of the action); from the largest, with the allowance of #467 for a runner 10 times slower, harm begins near 723,000 roots, where one config would spend a quarter of limit:evidence.envelope.totalTimeoutMs on its parse alone; the 60-second quarter of limit:evidence.envelope.totalTimeoutMs is a borrowed CPU yardstick here, since parseDependabotRoots runs in the snapshot, outside that deadline. The collectors read at most limit:w2.npm.maxRoots and limit:w2.uv.maxRoots of the list. The cap sits between the two. Approved by the maintainer on 2026-11-27 (L11, card and Q8(a), #383).',
    },
    effect:
      'More than 256 distinct roots for one ecosystem makes only that ecosystem unavailable with reason budget. The other ecosystem is unaffected, and no partial list is returned.',
    test: 'src/dependabot-roots.test.ts > limits the roots per ecosystem after deduplication',
  },
  derived(
    'dependabot.maxPathBytes',
    'bytes',
    ['packet.identityBytes'],
    copy,
    "The Dependabot path cap mirrors the packet's identity byte cap that bounds every path.",
    {
      protects:
        'Dependabot paths are capped at the packet identity byte cap (1,024), so a path the packet cannot carry is refused.',
      effect:
        'A path over 1,024 bytes marks only its ecosystem malformed. The other ecosystem stays usable, and no truncated path enters roots.',
      test: 'src/dependabot-roots.test.ts > accepts values exactly at each limit',
    },
  ),
  // Event file, from startup.ts.
  {
    id: 'startup.maxEventBytes',
    value: 25_000_000,
    unit: 'bytes',
    protects:
      'The event file is read whole into a buffer before validation; an oversized file would allocate unbounded memory at startup.',
    effect:
      "A file over the cap throws 'event too large' and startup fails; no partial text is returned.",
    test: 'src/startup.test.ts > reads an event file of %s as bounded text only when it is valid',
    basis: {
      kind: 'external',
      url: 'https://docs.github.com/en/webhooks/webhook-events-and-payloads#payload-cap',
      checked: '2026-11-28',
      platformValue: 25_000_000,
      margin:
        'none: "Payloads are capped at 25 MB", read as decimal megabytes, the smaller reading; GitHub delivers no larger payload. Since L11 item 11(b) (approved by the maintainer on 2026-11-28, #383) the parsed event is held only for verification (holdEvent, src/pipeline.ts) and is unreachable before the first tree read, so no heap phase holds it and limit:packet.bytes does not count it; its parse peak falls at startup, when nothing else is held, inside limit:runner.heapBytes: JSON.parse of an event at the cap allocates at most 533,423,208 bytes of heap, for the densest of five shapes, an array of empty objects (numbers 100,005,064, arrays 333,354,360, strings 66,671,776, objects with one key 125,011,208), measured with a 1 GiB young generation so no collection runs during it, and the slowest of 5 parses takes 1,547 ms (npm run probe:parse-cost -- event, on 2026-11-28 under Node 24.22.3; it replaces the earlier estimate of about 1,475,000,000 at limit:runner.heapBytesPerEvidenceByte, item 11 review follow-up). The read buffer, sized from the file and at most the cap plus one byte (src/startup.ts readBoundedEvent), and the decoded text, an external string outside the V8 heap for an ASCII event, are counted in limit:runner.offHeapBytes',
    },
  },
  // Configuration file and validator bounds, from config.ts.
  derived(
    'config.maxBytes',
    'bytes',
    ['snapshot.maxReadableBlobBytes'],
    copy,
    "The review config is a blob the snapshot reads, so it can be no larger than limit:snapshot.maxReadableBlobBytes, the largest blob one response carries under the base64 rule; a larger file gets the parser's size failure from its tree size, unfetched, rather than stopping the snapshot read share at its blob response (L11 item 9 review follow-up, 2026-11-28; it was a safety bound of 1 MiB, the size of limit:snapshot.maxBlobBytes, approved by the maintainer on 2026-11-28, L11 item 9(a), #383). A parse bound, so never an adopter setting. Largest legitimate use: about 594 KB, a config listing 385 source roots (the largest recorded Dependabot directory list) and limit:context.maxSourceCandidates excerpt paths, each at limit:context.maxPathBytes and written compactly: 578 × 1,027 = 593,606 bytes and the skeleton, inside this cap. The root count has no bound of its own (L11, item 9), and JSON allows unbounded whitespace, so no derivation gives the largest valid config. Harm: the config is retained through the evidence phase at limit:runner.heapBytesPerRetainedByte and counted in limit:analysis.projectionBytes, so each byte lowers limit:packet.bytes by about 1.87 bytes; it stays positive below about 77.6 MB of config, far above this cap.",
    {
      protects:
        'The configuration file is read from the checked-out repository, which can be large or hostile; reading it without a cap allocates unbounded memory before parsing.',
      effect:
        'A file over the cap fails with category size before parsing; no default configuration is substituted.',
      test: 'src/config.test.ts > accepts the exact byte limit and rejects overflow',
    },
  ),
  {
    id: 'config.maxModelCodeUnits',
    value: 128,
    unit: 'code units',
    protects:
      'The configured model ID is passed to the analysis provider request; an unbounded string could flow into it, and the cap with the ASCII pattern keeps it a valid identifier.',
    effect:
      'A model over 128 code units, or one that fails the pattern, fails the config with field analysis.model.',
    test: 'src/config.test.ts > the model cap admits exactly the registered code units and rejects one more',
    basis: {
      kind: 'safety',
      reason:
        'Largest legitimate use: Mistral documents no model id length; the longest of the 59 API ids on its models overview (docs.mistral.ai/getting-started/models/models_overview, read on 2026-11-28), retired ones included, is 37 characters. Harm above: the cap is reserved, one byte per character, in limit:analysis.fixedRequestBytes of every analysis request, so each unit of cap comes out of limit:analysis.unitBytes for every unit; an unbounded id would also flow unchecked into the provider request. 128 keeps every documented id with room for longer names while reserving 128 bytes per request. Approved by the maintainer on 2026-11-27 (L11, #383).',
    },
  },
  derived(
    'config.maxReleaseAgeDays',
    'count',
    [],
    () => 100_000_000,
    'ECMAScript time values span exactly 100,000,000 days on each side of the epoch (8.64 × 10^15 ms; ECMA-262, Time Values and Time Range): a Date past them is invalid. A structural property of the runtime, not a policy cap. It bounds policy.minimumReleaseAgeDays, whose window must end at a representable time, and 100,000,000 × 86,400,000 ms stays below Number.MAX_SAFE_INTEGER, so the recheck time is exact. Approved by the maintainer on 2026-11-27 (L11, E18 and Q24(b), #383).',
    {
      protects:
        'Keeps the release-age window inside the times a Date can represent, so the recheck time it gives is a real, exact time.',
      effect:
        'A policy.minimumReleaseAgeDays above it fails the config with field policy.minimumReleaseAgeDays, in the parser and the schema.',
      test: 'src/config.test.ts > the release-age window admits config.maxReleaseAgeDays and rejects one more day in parser and schema',
    },
  ),
  // Comment bodies, from comments.ts.
  {
    id: 'github.comment.maxBodyBytes',
    value: 262_144,
    unit: 'bytes',
    protects:
      "Records GitHub's real limit on an issue or pull-request comment body, which the reviewer's comment cap must stay under.",
    basis: {
      kind: 'external',
      url: 'https://github.com/andrewpucci/dependency-update-advisor/issues/381#issuecomment-7083984132',
      checked: '2026-11-22',
      platformValue: 262_144,
      margin:
        "none: comment.maxBodyCodeUnits derives from it with a worst-case bound. GitHub's 422 says 'maximum is 65536 characters', but the probe found 262,144 UTF-8 bytes enforced on create and update.",
      probe: {
        command: 'npm run probe:comment-limit',
        repositoryType: 'private, user-owned, github.com',
      },
    },
    effect:
      'A longer body is refused by GitHub with a 422; the reviewer never sends one, because its cap derives from this.',
    test: "src/limits.test.ts > the comment cap is derived from GitHub's byte limit so any body within it fits",
  },
  {
    id: 'github.stepSummary.maxBytes',
    value: MiB,
    unit: 'bytes',
    protects:
      "Records GitHub's limit on one step's job summary, which holds the full review when its required content does not fit the comment.",
    basis: {
      kind: 'external',
      url: 'https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-commands',
      checked: '2026-11-28',
      platformValue: MiB,
      margin:
        'none: "each step is restricted to a maximum size of 1MiB", read as 1,048,576 bytes; GitHub fails the upload of a larger summary. The renderer measures the summary in UTF-8 bytes against it. Approved by the maintainer on 2026-11-28 (L11, B1, #383).',
    },
    effect:
      'A review whose full text is larger is not rendered: the renderer returns size, which W2 reports as render-size, and the prior comment is kept. The digest replaces only the comment, so a full review over this cap still fails as size: at the caps, limit:packet.changes units × limit:analysis.steps follow-ups of limit:analysis.followupBytes, each byte escaped to at most 5 (&amp;), are 1,792,000 bytes alone, so the largest groups still fail closed (L11, item 1 review follow-up, 2026-11-28). Until D4 writes the summary, the handoff records its byte length and SHA-256.',
    test: 'src/reporting.test.ts > replaces required content too long for the comment with a digest and keeps the full review for the step summary',
  },
  derived(
    'comment.maxBodyCodeUnits',
    'code units',
    ['github.comment.maxBodyBytes'],
    (bytes) => Math.floor(bytes / 3),
    "GitHub's byte limit divided by three, rounded down: one UTF-16 code unit is at most three UTF-8 bytes, so a body within this many code units never exceeds GitHub's limit, whatever its text.",
    {
      protects:
        "The comment body must fit GitHub's comment limit before the write; the renderer rejects oversize bodies instead of truncating them.",
      effect:
        'Oversize publication input fails with category input and no write. The renderer omits optional sections, then fails with size.',
      test: 'src/comments.test.ts > enforces the exact body ceiling and optional digest agreement',
    },
  ),
  // Analysis contract, from analysis/contract.ts, batches.ts, and mistral.ts.
  configured(
    'analysis.maxUnits',
    8,
    'count',
    {
      setting: 'limits.analysis.maxUnits',
      tradeoff:
        'Raise it to review a PR in fewer model calls, if your model handles larger batches without cut-off replies. Lower it when replies are cut off: smaller batches are less likely to reach the completion budget, but take more calls, and so more cost and time under limits.analysis.maxCalls.',
      maximum: 'packet.changes',
    },
    "The adopter: fewer units per call means more calls, which cost more and take longer under limit:analysis.maxCalls and the analysis deadline; more units per call risk length truncation, which the batch splitting absorbs at the cost of extra calls. Each unit is a packet change at most, so a batch never holds more than limit:packet.changes units. Section 5 admitted it as configuration on 2026-11-27 (L11, Q16(a), #383); the reply's row count is bounded by the units in the request, not by this setting.",
    {
      protects:
        "A batch's units share one request and one reply. The reviewed batch size (2 to 8 units) was measured against the completion budget, so a larger batch risks length truncation.",
      effect:
        "Batches are packed to at most this many units; the rest become separate batches. A prepared batch with more units is refused. A reply is refused when it has more rows than the request's units.",
      test: 'src/analysis/batches.test.ts > a batch packs exactly the registered unit count and the next unit starts a new batch',
    },
  ),
  derived(
    'analysis.sourceBytes',
    'bytes',
    ['packet.textBytes'],
    copy,
    'The upstream excerpt sent to the model is no larger than the packet text it comes from (SPEC-mistral-transport: "No larger than T4 text"), limit:packet.textBytes. Approved by the maintainer on 2026-11-27 (L11, #383).',
    {
      protects:
        'The upstream excerpt sent to the model is cut to a byte cap, so one source cannot inflate the request.',
      effect:
        'An excerpt over the cap is shortened and flagged excerptTruncated. The unit is kept and nothing fails.',
      test: 'src/analysis/projection.test.ts > enforces the final escaped UTF-8 request boundary, and truncates only source text',
    },
  ),
  derived(
    'analysis.fixedRequestBytes',
    'bytes',
    ['config.maxModelCodeUnits'],
    (modelCodeUnits) => ANALYSIS_REQUEST_TEXT.fixedBytes + modelCodeUnits,
    'The fixed part of every analysis request: the request skeleton and system prompt, ANALYSIS_REQUEST_TEXT.fixedBytes serialized, plus the model id, at most limit:config.maxModelCodeUnits ASCII characters (src/config.ts), so one byte each. Approved by the maintainer on 2026-11-27 (L11, Q15(a), #383).',
    {
      protects:
        'States the request bytes no unit can use, so limit:analysis.unitBytes can be derived from the request cap.',
      effect: 'Not enforced: limit:analysis.unitBytes subtracts it.',
      test: 'src/analysis/projection.test.ts > the fixed request bytes are the skeleton and system prompt the projection sends',
    },
  ),
  derived(
    'analysis.unitBytes',
    'bytes',
    ['analysis.requestBytes', 'analysis.fixedRequestBytes'],
    (requestBytes, fixedBytes) => Math.floor((requestBytes - fixedBytes) / 2),
    "A lone unit of this size, with the fixed request, fits one request after JSON escaping: the projection is stringified into the user message (src/analysis/projection.ts), where only a quote, a backslash or a packet-permitted line break or tab grows, to 2 bytes, so the unit's bytes at most double. So the size is half of limit:analysis.requestBytes less the fixed request, limit:analysis.fixedRequestBytes, rounded down. The bound does not cover the run-wide projection fields sent beside the unit (version, coverage and the coverage-only sources it names, context status and reasons, policy). Packet caps bound them, but their worst case leaves no room for a unit: coverage alone may name 3 × limit:packet.listEntries = 96 sources outside the unit, whose locators of up to limit:packet.identityBytes are 98,304 bytes before keys, reasons and escaping. So they are not counted in the fixed part, and a request they push past limit:analysis.requestBytes is refused with budget at preparation, before any call. Until 2026-12-31 a larger unit was refused on this size alone, although real escaping adds far less than double. Approved by the maintainer on 2026-11-27 (L11, Q15(a), #383). Amended by the maintainer on 2026-12-31 (SPEC-mistral-transport, Unit Size Amendment).",
    {
      protects:
        'States the unit size that fits one request however much JSON escaping adds, so the text and context caps can be derived from it.',
      effect:
        'Not enforced. limit:packet.textBytes and limit:packet.contextBytes derive from it. limit:analysis.requestBytes alone refuses a unit that is too large.',
      test: 'src/analysis/bounds.test.ts > only the request cap refuses a lone unit, however large its attributable bytes',
    },
  ),
  {
    id: 'analysis.model.contextTokens',
    value: 262_144,
    unit: 'tokens',
    protects:
      'States the context window of the smallest model the default alias can resolve to, so the request cap leaves room for the completion inside it.',
    basis: {
      kind: 'external',
      url: 'https://docs.mistral.ai/models/mistral-large-3-25-12',
      checked: '2026-11-27',
      platformValue: 262_144,
      margin:
        "none: Mistral Large 3 (mistral-large-2512) documents a 256K context, read as 262,144 tokens (256 × 1,024). If 256K means 256,000, limit:analysis.requestBytes drops by 6,144 to 239,611, limit:analysis.unitBytes, limit:packet.contextBytes and limit:context.maxSourceContextBytes to 117,513, and limit:packet.textBytes and limit:analysis.sourceBytes to 3,672; a request between those caps could then be refused by Mistral with a 400. This is the smaller window `mistral-large-latest` can resolve to until its retirement on 2027-04-30 (Mistral Large 4 documents 1M). Mistral does not document what the alias names, so the smaller window is the one that holds for both. The template tokens beside it, limit:analysis.model.templateTokens, are read from the Hugging Face chat template of the open weights, not from Mistral's API; whether response_format json_object adds prompt tokens on Mistral's side is not covered. A consumer that configures a model with a smaller window gets a 400 at a request near the cap; a run-time read of the model's max_context_length is not implemented (L11, Q13(a), #383).",
    },
    effect: 'Not enforced: limit:analysis.requestBytes derives from it.',
    test: 'src/limits.test.ts > the analysis request and unit caps derive from the context window',
  },
  {
    id: 'analysis.model.templateTokens',
    value: 5,
    unit: 'tokens',
    protects:
      'States the special tokens the chat template adds around the two messages the reviewer sends, which count against the context window beside the message text.',
    basis: {
      kind: 'external',
      url: 'https://huggingface.co/mistralai/Mistral-Large-3-675B-Instruct-2512/blob/main/chat_template.jinja',
      checked: '2026-11-28',
      platformValue: 5,
      margin:
        'none: for one system message, one user message and no tools, the template writes the begin-of-sequence token, [SYSTEM_PROMPT] and [/SYSTEM_PROMPT] around the system message, and [INST] and [/INST] around the user message: 5 tokens. A supplied system message replaces the default one, so no default prompt is added. This is the open-weights template; that the Mistral API applies the same one, and whether response_format json_object adds prompt tokens, is not covered.',
    },
    effect: 'Not enforced: limit:analysis.requestBytes subtracts it.',
    test: 'src/limits.test.ts > the analysis request and unit caps derive from the context window',
  },
  derived(
    'analysis.requestBytes',
    'bytes',
    ['analysis.model.contextTokens', 'analysis.completionTokens', 'analysis.model.templateTokens'],
    (context, completion, template) => context - completion - template,
    'Mistral requires "the token count of your prompt plus max_tokens" not to exceed the model\'s context length (https://docs.mistral.ai/api/endpoint/chat). Tekken is a byte-level BPE tokenizer, so every text token covers at least one byte, and the message text is at most the serialized request bytes. So a request body of this many bytes, with limit:analysis.completionTokens of output and the template\'s limit:analysis.model.templateTokens, fits limit:analysis.model.contextTokens. Reasoning tokens count against max_tokens. Approved by the maintainer on 2026-11-27 (L11, Q13(a), #383).',
    {
      protects:
        'The serialized request body is capped before dispatch, so an oversized body is never sent, and a body at the cap leaves the completion budget inside the context window.',
      effect:
        'A body over the cap is refused with budget at preparation (invalid, not attempted) and again before fetch (failed, not attempted). No call is made. A batch of several units is split first; a unit whose own request is over the cap is reported budget.',
      test: 'src/analysis/projection.test.ts > enforces the final escaped UTF-8 request boundary, and truncates only source text',
    },
  ),
  configured(
    'analysis.completionTokens',
    16_384,
    'tokens',
    {
      setting: 'limits.analysis.completionTokens',
      tradeoff:
        'Raise it when a model that reasons at length has its replies cut off. Each raise costs more output per call, which you pay for, and more memory per reply in flight, which shrinks the review packet; it also leaves less room for the request (limit:analysis.requestBytes). Lower it to cap the output, and so the cost, of each call.',
      maximum: 'analysis.completionTokensMax',
    },
    'The adopter: the model is consumer configuration, so a larger budget lets a model that reasons at length finish a reply, at the cost of output per call they pay for, a smaller request (limit:analysis.requestBytes), and the heap a reply of limit:analysis.responseBytes takes in flight, which lowers limit:packet.bytes. Section 5 admitted completion tokens as configuration on 2026-11-17; its hard maximum is the floor rule (L11, Q14(a) and A1, approved 2026-11-28, #383).',
    {
      protects:
        'max_tokens caps the output one call may produce, which bounds output cost per call and sizes the reply-byte formula. The spec records that reasoning tokens count against this budget.',
      effect:
        'A reply that reaches the cap ends with finish_reason length and is reported truncated. The batch splits toward single units, and results from other batches are kept.',
      test: 'src/analysis/mistral.test.ts > admits a valid stop at the full token-byte, escaping and envelope allowance, but rejects one extra observed byte',
    },
    L11_STOPS_APPROVAL,
  ),
  derived(
    'analysis.completionTokensMax',
    'tokens',
    [
      ...PACKET_HEAP_INPUTS,
      'packet.floorBytes',
      'analysis.maxTokenEscapedBytes',
      'analysis.responseEnvelopeBytes',
      'analysis.model.contextTokens',
      'analysis.fixedRequestBytes',
      'analysis.model.templateTokens',
    ],
    (...values) => {
      const heap = packetHeapInputs(values);
      const [floor = 0, tokenBytes = 0, envelope = 0, context = 0, fixed = 0, template = 0] =
        values.slice(PACKET_HEAP_INPUTS.length);
      return largestAtFloor(context - fixed - template, floor, (tokens) =>
        packetBytesWithReplies(heap, heap.calls, replyBytesFor(tokens, tokenBytes, envelope)),
      );
    },
    'The hard maximum of limit:analysis.completionTokens: the largest token budget at which limit:packet.bytes stays at or above limit:packet.floorBytes, with every other setting at its default (the floor rule, SPEC-limit-register section 5). A larger budget raises limit:analysis.responseBytes (replyBytesFor), so each reply in flight holds more heap (limit:analysis.replyHeapBytes) and more off-heap memory (limit:runner.offHeapBytes, which lowers limit:runner.heapBytes). It never passes the Q14(a) bound, limit:analysis.model.contextTokens less the smallest request (limit:analysis.fixedRequestBytes) and limit:analysis.model.templateTokens. Approved by the maintainer on 2026-11-28 (L11, Q14(a) and A1, #383).',
    {
      protects:
        'Keeps an adopter setting of the completion budget from taking the packet cap below its structural floor.',
      effect:
        "The config parser rejects a larger budget, evaluated at the file's settings, with category limits (src/config.ts, L12, #384); check:limits evaluates the register at this value.",
      test: 'src/limits.test.ts > no heap setting at its hard maximum takes packet.bytes below its floor',
    },
  ),
  configured(
    'analysis.requestTimeoutMs',
    240_000,
    'milliseconds',
    {
      setting: 'limits.analysis.requestTimeoutMs',
      tradeoff:
        "Raise it when your model's calls fail with deadline before they reply, at the cost of more analysis time lost when a call hangs. Lower it so a hung call wastes less time; calls slower than it fail. A call never outlasts limit:job.maxAnalysisTimeMs, which derives from the job timeout.",
      maximum: 'job.maxAnalysisTimeMs',
    },
    'The adopter: the model is consumer configuration, so its speed is not a fixed platform property; a longer timeout lets a slower model finish a call and spends more of the analysis time on one hung request. A call cannot outlast the analysis time the job leaves, limit:job.maxAnalysisTimeMs. Section 5 admitted it as configuration on 2026-11-27 (L11, Q18(a), #383).',
    {
      protects:
        'Each Mistral call is stopped at the timeout, so one hung request cannot consume the analysis window. Live replies took 58 to 101 s.',
      effect:
        'The call is aborted at the earlier of the timeout and the remaining analysis time. It is reported failed with category deadline and yields no assessments.',
      test: 'src/analysis/mistral.test.ts > clips the per-request limit independently of the caller deadline',
    },
  ),
  derived(
    'job.maxAnalysisTimeMs',
    'milliseconds',
    [
      'job.window',
      'freshness.readsPerCheck',
      'github.requestTimeoutMs',
      'evidence.envelope.totalTimeoutMs',
      'analysis.publicationReserveMs',
      'job.freshnessAllowance',
    ],
    (window, recheckReads, requestMs, evidenceMs, publicationMs, freshnessMs) =>
      window - evidenceMs - recheckReads * requestMs - publicationMs - freshnessMs,
    'The analysis time the job leaves after the evidence deadline: limit:job.window less the evidence deadline at its setting (limit:evidence.envelope.totalTimeoutMs), the before-model recheck (limit:freshness.readsPerCheck sequential reads of limit:github.requestTimeoutMs), the publication reserve (limit:analysis.publicationReserveMs) and the final freshness allowance (limit:job.freshnessAllowance). It mirrors limit:job.maxEvidenceDeadlineMs, which leaves one full model call. Approved by the maintainer on 2026-11-27 (L11, Q17(a) and Q18(a), #383).',
    {
      protects:
        'Keeps an adopter setting of the model call timeout from outlasting the analysis time the job window leaves.',
      effect:
        "The config parser rejects a longer request timeout, evaluated at the file's settings, with category limits (src/config.ts, L12, #384); check:limits evaluates the register at this value. limit:analysis.maxAnalysisMs copies it as the least analysis time a run gets.",
      test: 'src/config.limits.test.ts > $name above its hard maximum at the defaults fails with category limits, and the maximum passes',
    },
  ),
  derived(
    'analysis.responseBytes',
    'bytes',
    [
      'analysis.completionTokens',
      'analysis.maxTokenEscapedBytes',
      'analysis.responseEnvelopeBytes',
    ],
    replyBytesFor,
    'The largest legal reply: limit:analysis.completionTokens tokens of at most limit:analysis.maxTokenEscapedBytes JSON-escaped bytes each, plus limit:analysis.responseEnvelopeBytes for the envelope. The reader counts the raw UTF-8 body, in which the content is one JSON string, so the token bound is already in escaped bytes and no escape multiplier applies.',
    {
      protects:
        'The reply body read is capped so a runaway or hostile response cannot exhaust memory. The cap is sized to hold the largest legal reply.',
      effect:
        'A reply body over the cap fails the whole call as response-size. No assessments are kept.',
      test: 'src/analysis/mistral.test.ts > admits a valid stop at the full token-byte, escaping and envelope allowance, but rejects one extra observed byte',
    },
  ),
  {
    id: 'runner.heapBytesPerReplyByte',
    value: 41.44,
    unit: 'bytes',
    protects:
      'States how much heap one reply byte in flight can cost at peak, while the reply is read, parsed and copied, so the heap left for the packet can be computed.',
    basis: {
      kind: 'measured',
      command: 'npm run measure:heap',
      corpus:
        'crafted reply bodies of limit:analysis.responseBytes (16,842,752 bytes) of empty arrays, empty objects and arrays nested 32 deep, for both calls of an invented 12-member npm packet (255,932 bytes, two batches, limit:analysis.maxConcurrentCalls in flight), on Node 24.22.3 (V8 13.6) with a 1 MiB semi space',
      statistic:
        'the smallest --max-old-space-size at which the review completes with the worst shape (nested arrays, 1,335 MiB; flat 895, objects 1,152), less that packet at limit:runner.heapBytesPerPacketByte, divided by the reply bytes in flight (2 × 16,842,718): 41.435, rounded up to 41.44. The process baseline stays in it. At the former 12,648,448-byte cap the same shape needed 1,016 MiB, 41.95 per byte',
      headroom:
        'none at the measured shape; every reply in flight is assumed to be a hostile body of the full reply cap, which no valid reply reaches',
      measured: '2026-11-27',
    },
    effect:
      'Not enforced. limit:analysis.replyHeapBytes multiplies it by the reply bytes in flight.',
    test: 'src/limits.test.ts > the heap inputs of packet.bytes keep their sources and formula',
  },
  derived(
    'analysis.replyHeapBytes',
    'bytes',
    ['analysis.maxConcurrentCalls', 'analysis.responseBytes', 'runner.heapBytesPerReplyByte'],
    replyHeapBytesFor,
    'The heap the model replies can hold at peak: limit:analysis.maxConcurrentCalls replies of limit:analysis.responseBytes in flight at once, at limit:runner.heapBytesPerReplyByte each, rounded up. Its measurement includes the process baseline, so limit:packet.bytes needs no separate term for it.',
    {
      protects:
        'Reserves the runner heap the concurrent model replies can take, so the packet cap leaves room for them.',
      effect: 'Not enforced. limit:packet.bytes subtracts it from limit:runner.heapBytes.',
      test: 'src/limits.test.ts > the heap inputs of packet.bytes keep their sources and formula',
    },
  ),
  {
    id: 'analysis.textBytes',
    value: 1_024,
    unit: 'bytes',
    protects:
      'Each model text field (reason, impact, action, rationale) is capped at 1,024 UTF-8 bytes, which the spec states as concise per-unit advice. The downstream comment body is separately checked.',
    basis: {
      kind: 'safety',
      reason:
        'Parse safety on untrusted model output, which section 5 makes never configurable. Largest legitimate use: one concise paragraph per field, the spec\'s "concise per-unit advice", which the system prompt states as under 1,024 bytes. Harm above: blocker text (reason, impact, evidence claims, remediation and validation steps) renders in the Reasons-not-to-merge lines of the comment head, which fitComment (src/reporting.ts) never drops, so a longer field makes the run fail with category size sooner; assessment text renders in the sections fitComment drops, the assessments last. The cap alone does not keep the head inside limit:comment.maxBodyCodeUnits (87,381 code units): rendering the malware analysis parity scenario (tests/parity/analysis.ts) with its blocker filled to the caps, a blocker whose reason, impact, one evidence claim and limit:analysis.steps remediation and validation steps are each 1,024 ASCII bytes renders as an 18,830-code-unit line, so 5 such blockers overflow the comment (5 × 18,830 = 94,150) whatever else the head holds; with limit:analysis.references evidence claims at the cap one blocker is 52,868 code units and 2 overflow; text that escapes (each & renders as 5 code units) overflows with 1. Approved by the maintainer on 2026-11-27 (L11, #383). Since 2026-11-28 (L11, B1, #383) a head too long for the comment renders as the decision digest, one line per unit with its blocker count, and the full review goes to the step summary (limit:github.stepSummary.maxBytes); only a full review above that fails with size.',
    },
    effect:
      'A field over the cap fails validation of the whole reply (category schema), and no assessment is kept.',
    test: 'src/analysis/bounds.test.ts > reason text counts UTF-8 bytes at the exact boundary for %j',
  },
  {
    id: 'analysis.featureBytes',
    value: 512,
    unit: 'bytes',
    protects:
      'Each capability feature label is capped at 512 bytes, which the spec states as at most one capability per unit.',
    basis: {
      kind: 'safety',
      reason:
        'Parse safety on untrusted model output, as for limit:analysis.textBytes. Largest legitimate use: one short label naming a capability, below a paragraph, so the cap sits below the text cap. Harm above: capability lines render in the optional sections fitComment (src/reporting.ts) drops first to fit limit:comment.maxBodyCodeUnits, so longer labels drop them sooner. Approved by the maintainer on 2026-11-27 (L11, #383).',
    },
    effect:
      'An over-cap feature fails validation of the whole reply (category schema), and no assessment is kept.',
    test: 'src/analysis/bounds.test.ts > capability feature, action and rationale use their own byte ceilings',
  },
  {
    id: 'analysis.followupBytes',
    value: 280,
    unit: 'bytes',
    protects:
      "Follow-up descriptions are capped at 280 bytes, which the spec says does not expand the baseline's 280-character bound.",
    basis: {
      kind: 'safety',
      reason:
        "Parse safety on untrusted model output, which section 5 makes never configurable. Largest legitimate use: one short follow-up sentence, the baseline's 280-character bound. Harm above: follow-ups are required content, so fitComment (src/reporting.ts) never drops them; limit:packet.changes units × limit:analysis.steps follow-ups × 280 bytes is 358,400 code units of description alone, above limit:comment.maxBodyCodeUnits (87,381). When required content does not fit, the comment carries the decision digest, one line per unit with its blocker and follow-up counts, at most about 86,400 code units at the change cap with ids at limit:packet.idCodeUnits (src/reporting.test.ts), and the full review goes to the step summary, limit:github.stepSummary.maxBytes. At the change cap with every follow-up unit at 8 follow-ups of 280 ASCII bytes, the comment is a 22,610-code-unit digest and the full review 454,175 bytes (158 units with follow-ups at 160 changes, measured 2026-12-25); with every character an & (5 code units escaped) the follow-up text alone is about 1.77 MB, above the step summary, so that run still fails with size (render-size). Approved by the maintainer on 2026-11-28 (L11, B1, #383).",
    },
    effect:
      'An over-cap description fails validation of the whole reply (category schema), and no assessment is kept.',
    test: 'src/analysis/bounds.test.ts > follow-up descriptions and list lengths accept the byte ceiling and reject overflow',
  },
  {
    id: 'analysis.steps',
    value: 8,
    unit: 'count',
    protects:
      'Remediation, validation and follow-up lists are capped at 8 entries, which the spec states as concrete bounded lists. The list length bounds the output each assessment carries.',
    basis: {
      kind: 'safety',
      reason:
        "Parse safety on untrusted model output, as for limit:analysis.followupBytes. Largest legitimate use: a short ordered list of concrete steps, the spec's bounded lists. Harm above: each entry is required content the comment never drops, so a longer list makes more reviews too long for the comment; they then render as the decision digest with the full review in the step summary (limit:github.stepSummary.maxBytes), and only a full review above that fails with size. The figures at the change cap are those of limit:analysis.followupBytes. Approved by the maintainer on 2026-11-28 (L11, B1, #383).",
    },
    effect:
      'A ninth entry fails validation of the whole reply (category schema), and no assessment is kept.',
    test: 'src/analysis/bounds.test.ts > blocker text, evidence claims and remediation/validation lists preserve their exact limits',
  },
  derived(
    'analysis.references',
    'count',
    ['packet.listEntries'],
    copy,
    'A claim cannot usefully cite more entries than a packet list carries, so the evidence, blocker, finding and reference lists of a reply copy limit:packet.listEntries. Approved by the maintainer on 2026-11-27 (L11, #383).',
    {
      protects:
        'Evidence and reference lists per claim are capped at the packet list size, the count the prompt states, so one claim cannot carry unbounded references.',
      effect:
        'A list past the cap fails validation of the whole reply (category schema), and no assessment is kept.',
      test: 'src/analysis/bounds.test.ts > blocker text, evidence claims and remediation/validation lists preserve their exact limits',
    },
  ),
  configured(
    'analysis.maxCalls',
    32,
    'count',
    {
      setting: 'limits.analysis.maxCalls',
      tradeoff:
        'Raise it when reviews leave units unassessed with call_budget and the extra calls are worth their cost. Lower it to cap model cost per review; large PRs then leave more units unassessed.',
      maximum: 'analysis.maxCallsMax',
    },
    'The adopter: each call is a paid request to their model provider, so the call count is their cost and run time. Section 5 admitted it as configuration on 2026-11-17; its hard maximum is structural, since Mistral documents no call limit (L11, Q17(a), approved 2026-11-27, #383).',
    {
      protects:
        'Each analysis call is a paid external request with a cost the spec records, so the number of calls per run is capped.',
      effect:
        'Once the cap is dispatched no more are sent. The remaining units are recorded unattempted with category call_budget, and earlier assessments are kept. The cap can also stop the one retry of a rejected reply: those units stay rejected with their first category and do not report call_budget.',
      test: 'src/analysis/batches.test.ts > request cap leaves split children explicit and retains earlier work',
    },
  ),
  {
    id: 'analysis.maxCallsMax',
    unit: 'count',
    protects:
      "Keeps an adopter setting of the call cap no larger than the calls a run's first pass can need, since Mistral documents no call limit.",
    basis: {
      kind: 'derived',
      inputs: ['packet.changes', 'analysis.maxUnits'],
      formula: (changes, units) => 2 * changes - Math.ceil(changes / units),
      description:
        "The most calls a run's first pass can need, before any retry of a rejected reply: at most limit:packet.changes units (one per change at most), packed into ⌈changes ÷ limit:analysis.maxUnits⌉ batches, each split by truncation down to single units, which makes 2s − 1 calls for a batch of s units (src/analysis/batches.ts). So 2 × changes − ⌈changes ÷ units⌉. A run that uses them all has none left for a retry. Approved by the maintainer on 2026-11-27 (L11, Q17(a), #383); the first-pass wording on 2026-12-26 (#288).",
      structuralTest:
        'src/analysis/batches.test.ts > splitting every batch down to single units makes 2 × units − batches calls',
    },
    effect:
      'The config parser rejects a larger call cap with category limits (src/config.ts, L12, #384); check:limits evaluates the register at this value.',
    test: 'src/analysis/batches.test.ts > splitting every batch down to single units makes 2 × units − batches calls',
  },
  configured(
    'analysis.maxConcurrentCalls',
    2,
    'count',
    {
      setting: 'limits.analysis.maxConcurrentCalls',
      tradeoff:
        "Raise it to finish analysis sooner on a provider that allows more calls at once, at the cost of memory per reply in flight, which shrinks the review packet. Lower it to stay within your provider's rate limits or to leave more memory for the packet; analysis then takes longer.",
      maximum: 'analysis.maxConcurrentCallsMax',
    },
    'The adopter: the model is consumer configuration, so more calls in flight finish a run sooner on a provider that allows them, at the cost of the heap each reply in flight takes, which lowers limit:packet.bytes. Section 5 admitted concurrency as configuration on 2026-11-17; its hard maximum is the floor rule (L11, A1, approved 2026-11-28, #383).',
    {
      protects:
        'Provider calls in flight are capped, so the replies held at once stay inside the heap the packet cap leaves.',
      effect:
        'No new call starts while this many are in flight. Final records do not depend on completion order.',
      test: 'src/analysis/batches.test.ts > completion order does not change dispatched batches, concurrency, or final states',
    },
    L11_STOPS_APPROVAL,
  ),
  derived(
    'analysis.maxConcurrentCallsMax',
    'count',
    [...PACKET_HEAP_INPUTS, 'packet.floorBytes', 'analysis.maxCalls'],
    (...values) => {
      const heap = packetHeapInputs(values);
      const [floor = 0, maxCalls = 0] = values.slice(PACKET_HEAP_INPUTS.length);
      return largestAtFloor(maxCalls, floor, (calls) =>
        packetBytesWithReplies(heap, calls, heap.reply),
      );
    },
    'The hard maximum of limit:analysis.maxConcurrentCalls: the largest number of calls in flight at which limit:packet.bytes stays at or above limit:packet.floorBytes, with every other setting at its default (the floor rule, SPEC-limit-register section 5), and never more than the calls a run may make, limit:analysis.maxCalls. Each call in flight holds a reply of limit:analysis.responseBytes at its parse peak (limit:analysis.replyHeapBytes) and two off-heap copies of it (limit:runner.offHeapBytes, which lowers limit:runner.heapBytes). Approved by the maintainer on 2026-11-28 (L11, A1, #383).',
    {
      protects:
        'Keeps an adopter setting of the call concurrency from taking the packet cap below its structural floor.',
      effect:
        "The config parser rejects a larger concurrency, evaluated at the file's settings, so concurrency never passes the call cap, with category limits (src/config.ts, L12, #384); check:limits evaluates the register at this value.",
      test: 'src/limits.test.ts > no heap setting at its hard maximum takes packet.bytes below its floor',
    },
  ),
  derived(
    'analysis.maxAnalysisMs',
    'milliseconds',
    ['job.maxAnalysisTimeMs'],
    copy,
    "The analysis time every run is guaranteed, a copy of limit:job.maxAnalysisTimeMs: the job window less the evidence deadline at its setting, the before-model recheck, the publication reserve and the final freshness allowance. 533,516 ms at the defaults (528,101 before G1's 21-minute default and publication reserve, #282, and 524,569 before limit:runner.startupMs was re-measured on 2026-11-30), 323,929 ms with limit:evidence.envelope.totalTimeoutMs at its hard maximum (440,640, where limit:packet.bytes meets its floor; values at the L11 exit), and 240,000 ms, one model call, with it at limit:job.maxEvidenceDeadlineMs. It is a floor, not a ceiling: analysis runs to the job time that actually remains, the caller deadline (job start + limit:job.window − limit:job.freshnessAllowance) less limit:analysis.publicationReserveMs, so evidence that ends early leaves its unspent time to analysis, and evidence that runs to its deadline still leaves this much. The earlier 600,000, timed from the start of analysis, had no basis and passed the job bound at the defaults; a cap of this value timed the same way would cut analysis short whenever evidence ended early. It was approved as configuration (SPEC-limit-register section 5, 2026-11-17), but the time a run leaves is not the adopter's to set, so it is derived. Approved by the maintainer on 2026-11-28 (L11, follow-up to Q17(a), #383).",
    {
      protects:
        'States the least analysis time the job leaves after evidence, so the evidence deadline setting can never leave analysis less than one model call.',
      effect:
        'Not enforced as a limit: analysis stops dispatching at the caller deadline less the publication reserve, which is never earlier than this long after analysis starts, because evidence and the recheck end by the evidence deadline and their own timeouts. In-flight calls end with deadline at that cutoff.',
      test: 'src/analysis/batches.test.ts > analysis runs past the guaranteed analysis time to the caller deadline less the reserve',
    },
  ),
  derived(
    'analysis.publicationReserveMs',
    'milliseconds',
    ['freshness.readsPerCheck', 'github.requestTimeoutMs'],
    (recheck, requestMs) => publicationReserveRequests(recheck) * requestMs,
    "The sequential publication requests after analysis, each read counted at one page and each allowed the GitHub request timeout (G1 requirement 13): the comment path, which is T3's check points before and after its write (each limit:freshness.readsPerCheck reads and one status-list read), its list, its reread and its write, 2 × 4 + 3 = 11; and the terminal path, which is T2's check points before and after its write and the write, 2 × 4 + 1 = 9. 20 × limit:github.requestTimeoutMs = 232,780 ms. The always-run attempt and any read past its first page are not reserved. Approved by the maintainer on 2026-11-27 (L11, #383); recomputed from G1's counts, which W2's D4 note left open until publication is wired, on 2026-12-19 (G1 planning duty 1, #282).",
    {
      protects:
        'Publication needs time after analysis. Without a reserve, a call could consume the whole deadline and leave nothing to publish.',
      effect:
        'Analysis calls are cut at the caller deadline less this reserve, which leaves the reserve for publication.',
      test: 'src/analysis/batches.test.ts > a call ended by the deadline timer records the elapsed time at the cutoff',
    },
  ),
  {
    id: 'analysis.maxContentChunks',
    value: 64,
    unit: 'count',
    protects:
      "A reply's content array is capped at 64 chunks, so chunk iteration over untrusted provider output stays bounded.",
    basis: {
      kind: 'safety',
      reason:
        'Parse safety on the untrusted provider envelope. Largest legitimate use: 2 chunks, a thinking chunk and then the text, as the live probe of SPEC-mistral-transport recorded. Harm above: unbounded iteration and allocation over provider-controlled chunks, whose total bytes limit:analysis.responseBytes already caps. Approved by the maintainer on 2026-11-27 (L11, #383).',
    },
    effect:
      'More than 64 chunks fails the call as envelope. No text is read and no assessment is kept.',
    test: 'src/analysis/mistral.test.ts > rejects %s',
  },
  // Complexity report, from scripts/complexity/report.mjs.
  {
    id: 'complexity.threshold',
    value: 15,
    unit: 'count',
    protects:
      "Flags new or worsened functions too complex to review reliably, the advisory gate the maintainer's review rules name.",
    effect:
      'Functions above the threshold that are new or worse are listed as advisory; nothing fails.',
    test: 'scripts/complexity/report.test.mjs > reports only new or worse functions above 15, matching duplicates by rank',
    basis: {
      kind: 'external',
      url: 'https://biomejs.dev/linter/rules/no-excessive-cognitive-complexity',
      checked: '2026-11-28',
      platformValue: 15,
      margin:
        "none: the report flags what Biome's port of the SonarJS cognitive-complexity rule would flag at its documented default ('The default is 15'), so the advisory matches the tool convention",
    },
  },
  {
    id: 'complexity.gitMaxBufferBytes',
    value: 32 * MiB,
    unit: 'bytes',
    protects:
      "git output is buffered in memory by execFileSync; without a cap a large ls-tree or show would grow the script's memory without limit.",
    effect:
      'Output over the cap makes execFileSync throw, so the run fails and produces no report for that revision.',
    test: 'none: the buffer for git output in the advisory complexity report; a run over it fails the report job, which never gates a merge',
    basis: {
      kind: 'safety',
      reason:
        'Largest legitimate use: the report buffers one git ls-tree listing and one git show of a source file at a time; at this commit the largest file it reads is 280,793 bytes (src/limits.ts) and the src and scripts listing is 18,272 bytes, so the cap is over 100 times either. Harm: execFileSync keeps the whole output and decodes it to a string, so an unbounded buffer would take heap at GB scale on a huge blob, where the report process would run out of memory. Approved by the maintainer on 2026-11-27 (L11, #383).',
    },
  },
  {
    id: 'complexity.cellInputCodeUnits',
    value: 160,
    unit: 'code units',
    protects:
      'Function names and paths come from the reviewed PR; unbounded cells would inflate the comment past its body ceiling.',
    effect:
      'Each value is cut to the input cap before escaping, so a long name shows truncated with no error.',
    test: 'none: a display truncation in the advisory complexity report table, which never gates a merge',
    basis: {
      kind: 'safety',
      reason:
        'Largest legitimate use: function names and paths under 100 code units; at this commit the longest path the report lists is 74 and the longest function name about 30. Harm: escaping is linear in the input, and a name or path is bounded only by limit:complexity.gitMaxBufferBytes, so the input cut bounds the escape work per cell to 160 characters. It does not bound the output: an escaped character takes up to 6 code units, so 34 of them already fill the 200-unit output cap, which limit:complexity.cellOutputCodeUnits then cuts. Approved by the maintainer on 2026-11-27 (L11, #383).',
    },
  },
  {
    id: 'complexity.cellOutputCodeUnits',
    value: 200,
    unit: 'code units',
    protects:
      'Escaped cell text can grow well past its input length, so an output cap keeps each cell bounded in the comment.',
    effect:
      'Escaped text is cut to the output cap, then a trailing partial entity is removed, so no broken entity is shown.',
    test: 'none: a display truncation in the advisory complexity report table, which never gates a merge',
    basis: {
      kind: 'safety',
      reason:
        'Largest legitimate use: a legitimate name or path escapes to about its own length (under 100 code units), since only & < > | ` and line breaks are escaped. Harm: each row holds two cells, and limit:complexity.maxListedFindings divides the comment cap by the widest row, so every unit of output cap costs listed rows; 200 keeps legitimate cells whole and lists 177 rows. Approved by the maintainer on 2026-11-27 (L11, #383).',
    },
  },
  derived(
    'complexity.maxCommentCodeUnits',
    'code units',
    ['comment.maxBodyCodeUnits'],
    copy,
    "The complexity report is posted as a PR comment, so it has the reviewer's comment cap, limit:comment.maxBodyCodeUnits, the worst-case code units of GitHub's probed comment limit. The comment job's literal check in .github/workflows/complexity.yml repeats it, and check:limits compares the two. Approved by the maintainer on 2026-11-27 (L11, E19 and Q26(a), #383).",
    {
      protects:
        'Keeps the complexity comment within GitHub’s comment body limit, so the comment job never posts a body GitHub would reject.',
      effect:
        'The comment job throws Invalid complexity report for a longer body and posts nothing; the job summary still has the report. Known gap: the comment job receives the body JSON-encoded in one environment variable (REPORT_JSON, .github/workflows/complexity.yml), and Linux caps one environment string at 131,072 bytes (MAX_ARG_STRLEN, 32 pages of 4,096), name and terminator included, so at most 131,059 bytes of encoded body. A body at this cap can encode to 262,143 bytes when every code unit is a non-ASCII BMP character (3 UTF-8 bytes), or 174,762 when every one is a quote or backslash JSON escapes; then the github-script step fails to launch with E2BIG and no comment is posted, which the advisory job tolerates. An all-ASCII body without quotes or backslashes fits. Passing the body as a file needs an artifact upload and download between the jobs, which is not done here.',
      test: 'scripts/complexity/report.test.mjs > a report at complexity.maxListedFindings rows of the widest kind fits complexity.maxCommentCodeUnits',
    },
  ),
  derived(
    'complexity.maxListedFindings',
    'count',
    ['complexity.maxCommentCodeUnits', 'complexity.cellOutputCodeUnits'],
    (comment, cell) =>
      Math.floor(
        (comment - COMPLEXITY_REPORT_TEXT.reportFixedCodeUnits) /
          (2 * cell + COMPLEXITY_REPORT_TEXT.rowFixedCodeUnits),
      ),
    'As many rows of the widest kind as fit in the comment beside the report’s fixed text: (limit:complexity.maxCommentCodeUnits − COMPLEXITY_REPORT_TEXT.reportFixedCodeUnits) ÷ (2 × limit:complexity.cellOutputCodeUnits + COMPLEXITY_REPORT_TEXT.rowFixedCodeUnits), rounded down, with every number at 16 digits. Approved by the maintainer on 2026-11-27 (L11, E19 and Q26(a), #383).',
    {
      protects:
        'The regression table lists at most this many rows so the comment stays within its body ceiling; the total count is still reported.',
      effect:
        "The table shows the first rows up to the cap and the line 'Showing the first N of M findings'.",
      test: 'scripts/complexity/report.test.mjs > a report at complexity.maxListedFindings rows of the widest kind fits complexity.maxCommentCodeUnits',
    },
  ),
  {
    id: 'tests.largeInventoryRenderTimeoutMs',
    value: 30_000,
    unit: 'milliseconds',
    protects:
      'Keeps the large-inventory reporting and parity tests, and the schema test that fills a packet to limit:packet.bytes, from failing by chance on a slow CI runner, while still ending a build or render that hangs.',
    basis: {
      kind: 'safety',
      reason:
        "The heaviest of these tests take about 2 s locally and timed out at vitest's 5 s default on CI runners about three times slower (PR #424 for reporting; main at 99131b3 and PR #425 for the parity test that builds the inventory twice); 30 s leaves several times that headroom and still stops a hung test well inside the CI job's timeout.",
    },
    effect:
      "A reporting or parity test past the allowance fails under vitest's timeout behavior, as any timed-out test does.",
    test: 'none: a test-runner allowance for src/reporting.test.ts, tests/parity/large-inventory.test.ts, the exact packet budget test in src/schema.test.ts, the oversized-group handoff in src/pipeline.test.ts and the configurable-limit test listing in src/config.limits.test.ts, which no application code reads',
  },
  {
    id: 'tests.largeInventoryPacketHeadroomBytes',
    value: 4_096,
    unit: 'bytes',
    protects:
      'Real packets this close to `limit:packet.bytes` would lose members to `budget` gaps; this fails the large-inventory parity test when a source-text change leaves its packet less than this far under the cap.',
    basis: {
      kind: 'measured',
      command:
        'npx vp test --run tests/parity/large-inventory.test.ts -t "builds 93", reading Buffer.byteLength(JSON.stringify(packet)) of the scenario packet',
      corpus:
        'the synthetic large inventory: 93 npm members plus 2 same-named nested copies, with C6 and C7 batched source text',
      statistic:
        'exact packet bytes: 1,043,616, unchanged since 2026-11-26, now about 45.8 MB under the heap-derived limit:packet.bytes',
      headroom:
        'the 4,096-byte floor set under the former 1 MiB cap, kept: with the cap derived from heap the floor no longer binds, and the test now fails only if the scenario packet grows to within it of the cap',
      measured: '2026-11-27',
    },
    effect:
      'The large-inventory parity test fails when that packet comes within this many bytes of the packet cap.',
    test: 'tests/parity/large-inventory.test.ts > builds 93 members plus two same-named nested copies as standalone npm units',
  },
  // The demand measurement runs one whole review per test, from scripts/measure-demand.
  derived(
    'measureDemand.testTimeoutMs',
    'milliseconds',
    ['job.budget'],
    copy,
    'Each demand test runs one whole review, which the runner allows at most limit:job.budget, so the test timeout copies it. Approved by the maintainer on 2026-11-27 (L11, #383).',
    {
      protects:
        'A hung review run inside the demand measurement would otherwise run indefinitely; the timeout ends that test at the review job limit.',
      effect:
        "A test past the timeout fails under vitest's timeout behavior, which is not read in this repo.",
      test: 'none: the timeout of the manual demand measurement, which needs a live token and is not part of npm test',
    },
  ),
  {
    id: 'measureDemand.quotaTraceValueUnits',
    value: 32,
    unit: 'code units',
    protects:
      'Keeps the opt-in quota trace to short rate-limit header values, so an unexpected or oversized header value never reaches a report the maintainer shares.',
    basis: {
      kind: 'safety',
      reason:
        'GitHub rate-limit headers are a short resource name or a whole number (Unix-second resets have 10 digits); 32 code units keeps every expected value with room to spare while rejecting free text.',
    },
    effect:
      "A trace header value that is longer, or is not lowercase letters, digits, and underscores, is reported as 'invalid'.",
    test: 'src/measurement/demand.test.ts > a quota trace reports an unexpected header value as invalid',
  },
  // Limits moved from call sites by the L5 register sweep (issue #377).
  {
    id: 'signals.reasonCodeUnits',
    unit: 'code units',
    protects:
      "Registry deprecation text is untrusted; an unbounded reason would bloat the packet's text and the comment.",
    effect:
      "Longer text is cut at the cap without splitting a surrogate pair and marked '[reason truncated]'.",
    basis: {
      kind: 'derived',
      inputs: ['packet.excerptCodeUnits'],
      formula: (excerpt) =>
        Math.floor(
          (excerpt - SIGNAL_EXCERPT.reasonWrapperCodeUnits - SIGNAL_EXCERPT.reasonMarker.length) /
            2,
        ),
      description:
        "The longest reason whose deprecation excerpt always fits limit:packet.excerptCodeUnits, so a cut reason never loses its deprecation evidence as truncated. The excerpt is JSON.stringify of {deprecated: {marker, reason}} (src/evidence/policy-signals-npm.ts npmDeprecation, src/evidence/policy-signals-evidence.ts recordSignal): 50 code units around the reason, and a cut reason ends with the 19-unit ' [reason truncated]'. boundedReason replaces control characters and lone surrogates, so only a quote or a backslash escapes, each to 2 units. So ⌊(500 − 50 − 19) ÷ 2⌋ = 215: a reason of 215 quotes and the marker is a 499-unit excerpt, and 216 would be 501. The finding's rationale, 46 units and the cut reason, is at most 280 units and 710 UTF-8 bytes, inside limit:packet.textBytes. It follows the excerpt setting (Q27). Approved by the maintainer on 2026-11-28 (L11, item 6(a), #383).",
      structuralTest:
        'src/evidence/policy-signals-npm.test.ts > a deprecation reason of quotes cut at the cap keeps its excerpt inside the excerpt cap',
    },
    test: 'src/evidence/policy-signals-npm.test.ts > a long deprecation reason never splits a surrogate pair',
  },
  {
    id: 'signals.npmMaxMaintainers',
    unit: 'count',
    protects:
      'A registry response can list an unbounded number of maintainers; the cap stops an oversized list from entering the publisher facts.',
    effect:
      'Above the cap, the maintainers check fails with budget and that observation is recorded as unchecked.',
    basis: {
      kind: 'derived',
      inputs: ['packet.excerptCodeUnits'],
      formula: (excerpt) =>
        Math.floor(
          (excerpt - SIGNAL_EXCERPT.maintainersWrapperCodeUnits + 1) /
            SIGNAL_EXCERPT.maintainerCodeUnits,
        ),
      description:
        "The longest maintainer list that could ever fit the publisher excerpt, so the cap never refuses a list the excerpt could record. The excerpt is JSON.stringify of {level: 'registry_reported', maintainers: {kind: 'known', value: names}} (src/evidence/policy-signals-npm.ts factSource): 71 code units around the names, each name at least 4 (a one-character name, its quotes and its comma) and the last 3. Names match [a-z\\d_.-]+, so nothing escapes. So ⌊(500 − 71 + 1) ÷ 4⌋ = 107. The cap counts the listed entries before deduplication, which only shrinks the list. A longer list of realistic names still overflows the excerpt and is recorded as truncated, a Q27 matter. Largest recorded use: 12 of 4,251 npm version documents in the L11 corpus run list more than 32 maintainers, at most 74. It follows the excerpt setting (Q27). Approved by the maintainer on 2026-11-28 (L11, item 7(a), #383).",
      structuralTest:
        'src/evidence/policy-signals-npm.test.ts > the publisher excerpt takes 71 code units around the maintainer names and 4 for each name',
    },
    test: 'src/evidence/policy-signals-npm.test.ts > a maintainer list at the registered cap is kept and one more is unchecked for budget',
  },
  configured(
    'research.maxTagCandidates',
    100,
    'count',
    {
      setting: 'limits.coverage.tagCandidates',
      tradeoff:
        "Raise it when release notes go unchecked for packages with long release histories, at the cost of quota, CPU and time; it can't exceed limits.githubRequests.upstream. Lower it to spend less on matching releases in such repositories. For GitHub Actions it counts only the version tags on the updated commit, so it rarely matters there.",
      maximum: 'evidence.allocation.upstream.maxRequests',
    },
    'The adopter: no registry or GitHub document bounds how many releases a repository has, so a larger setting buys coverage of longer release histories with quota, CPU and time. Coverage bound category (L11, Q9(a)); its hard maximum is the upstream request ceiling. That is not a per-candidate request bound: the range stage lists releases limit:upstream.releasePageSize (100) to a page, and a release outside the range costs no request beyond its page, so 240 requests could list about 24,000 candidates; only a release inside the range costs its tag, correspondence and recheck reads, and those stop once a member has limit:packet.listEntries range sources. For Actions it counts the version tags on the recorded commit, not every release (Actions tag list amendment, #597).',
    {
      protects:
        'Release and tag candidates from untrusted upstream data are bounded, so tag matching cannot grow requests or CPU without limit (requests and CPU).',
      effect:
        'For a package, the candidate past the cap fails with reason budget. For an Action, no candidate is read and that version is unknown with reason budget. Research goes on.',
      test: 'src/evidence/upstream-range.test.ts > range release candidates are counted up to the register cap and refused one past it',
    },
  ),
  {
    id: 'research.maxTagDepth',
    value: 10,
    unit: 'count',
    protects:
      'The annotated-tag chain followed from an untrusted GitHub ref is bounded, so peeling cannot loop or cost unbounded requests (requests).',
    basis: {
      kind: 'safety',
      reason:
        'Largest legitimate use: one level. A release tag is a lightweight ref to a commit (depth 0) or an annotated tag object whose target is the commit (depth 1); a longer chain needs a tag object that tags another tag object, which release tooling does not create. Harm: each level is one more charged GitHub read of up to a full response (src/evidence/upstream-github.ts:116-125), on the shared GITHUB_TOKEN quota, and the release stage reserves the depth for both candidate tags in limit:research.share.upstream.bytes.base; a cycle is already refused by the seen set, so the cap bounds the reads of a long acyclic chain an untrusted repository can build. The cap sits above the one level with room for unusual tooling. Approved by the maintainer on 2026-11-27 (L11, #383).',
    },
    effect: 'A chain deeper than the cap fails with reason budget.',
    test: 'src/evidence/upstream-github.test.ts > annotated tag chains resolve up to the register depth and fail one tag deeper',
  },
  derived(
    'research.maxWork',
    'count',
    [
      'evidence.envelope.totalTimeoutMs',
      'runner.parseMsPerResearchWorkUnit',
      'runner.parseCountResearchWorkUnit',
      'runner.parseExponentResearchWorkUnit',
    ],
    harmPoint,
    `The CPU harm point of the research work counter (harmPoint in src/limits.ts): the count at which the slowest run, with the allowance of #467 for a runner 10 times slower, takes a quarter of limit:evidence.envelope.totalTimeoutMs, on the cost curve through the largest count the probe timed, limit:runner.parseCountResearchWorkUnit units at limit:runner.parseMsPerResearchWorkUnit each, growing as the count to the power limit:runner.parseExponentResearchWorkUnit: count × (deadline ÷ 4 ÷ 10 ÷ (cost × count))^(1/exponent), rounded down, so 1,398,102 × (6,000 ÷ 2,269.1)^(1/1.11) = 3,357,250 at the defaults, 2.40 times the largest count timed. It follows the evidence deadline setting. A reader spends one unit per copied entry and per scanned release, and decoded manifest bytes and reused cached bytes at limit:research.byteWorkWeight a byte; the npm publish-time reader charges each read limit:npm.publishTimeReadWork, each parser token limit:npm.publishTimeTokenWork and each decoded byte limit:npm.publishTimeByteWork, in whole millionths of a unit (WORK_SUB_UNITS, #523), each at its measured cost over a work unit's at the largest count timed. So the cap is CPU in copied-entry units. The largest legitimate use is still not recorded (a reader's work sums those charges, and the #462 measurement recorded entries, not work; npm run measure:demand with the work reported would give it); the earlier 5,000,000 was above the harm point. A count cap of work enlarges no parsed structure: the responses' bytes and limit:research.maxRetainedBytes bound what is parsed and kept. ${L11_HARM_APPROVAL}.`,
    {
      protects:
        'The work a research reader does on untrusted data is bounded, so one stage cannot consume unbounded CPU (CPU).',
      effect:
        'Spending past the cap sets the stop to budget and throws; the stage stops and its stop is recorded as unavailable.',
      test: 'src/research.test.ts > the upstream reader spends exactly research.maxWork units and refuses the next one',
    },
  ),
  ...parseFit(
    {
      cost: 'runner.parseMsPerResearchWorkUnit',
      count: 'runner.parseCountResearchWorkUnit',
      exponent: 'runner.parseExponentResearchWorkUnit',
    },
    'research.maxWork',
    {
      counter: 'research',
      corpus:
        'responses of numbers, empty arrays and empty objects filling doubling sizes around limit:evidence.envelope.maxResponseBytes, read and copied by a research reader (src/evidence/upstream-read.ts) with its count caps lifted, one unit per copied entry',
      shape: 'empty objects',
      series:
        '87,382 to 1,398,102 units, the slowest run takes 110.7, 219.1, 458.8, 1,130.4 and 2,267.9 ms',
      count: 1_398_102,
      slowestMs: '2,267.9',
      msPerUnit: 0.001623,
      fitted: '1.1080',
      exponent: 1.11,
      spread: '1.67 times',
      extrapolation: '2.40',
    },
  ),
  {
    id: 'runner.parseMsPerResearchByte',
    value: 0.00001056,
    unit: 'milliseconds',
    protects:
      'Records the CPU time one decoded manifest byte costs a research reader, so limit:research.maxWork can charge byte work at what it costs, not at the price of a copied entry.',
    basis: {
      kind: 'measured',
      command: 'npm run probe:parse-cost -- harm research-bytes',
      corpus:
        'contents responses whose base64 text, wrapped at 60 characters as GitHub writes it, decodes to sizes halving down from the most a response at limit:evidence.envelope.maxResponseBytes carries (49,152 to 786,432 bytes), decoded, checked and hashed by the reader (decodedContents and verifyContents in src/evidence/upstream-github.ts); crafted inputs, never a recorded file, on Node 24.22.3 (V8 13.6). Fixture: tests/probe-parse-cost/fixtures/harm.json holds the combined timings',
      statistic: `Per decoded byte at the largest size: 8.3 ms for 786,432 bytes, ${HARM_FIT_RULE}. Over the series the slowest run takes 0.8, 1.0, 2.1, 4.1 and 8.3 ms, which grows no faster than the bytes (a fit of 0.87, taken as 1), and the invocations differed by up to 1.56 times. A reused cached response is charged per byte too, but its reuse returns the frozen cached value and does no per-byte work, so this cost overstates it`,
      ...HARM_FIT_BASIS,
    },
    effect:
      'Not enforced. limit:research.byteWorkWeight divides it by the cost of a copied entry; a larger cost charges byte work more.',
    test: 'src/limits.test.ts > the harm fits recompute from the recorded probe timings',
  },
  derived(
    'research.byteWorkWeight',
    'count',
    ['runner.parseMsPerResearchByte', 'runner.parseMsPerResearchWorkUnit'],
    (byteMs, entryMs) => byteMs / entryMs,
    'The work units one decoded manifest byte or reused cached byte costs in limit:research.maxWork: its measured CPU cost, limit:runner.parseMsPerResearchByte, over that of a copied entry, limit:runner.parseMsPerResearchWorkUnit, so the work cap measures CPU whatever mix of entries and bytes a reader spends. The reader charges ⌈bytes × weight⌉ (byteWork in src/evidence/upstream-read.ts). Charged one unit a byte, as before, a run that decoded more than about 3.4 MB of manifests stopped with budget although the upstream byte share is limit:evidence.allocation.upstream.maxTotalBytes; at this weight the whole share costs a fraction of the cap. Approved by the maintainer on 2026-11-28 (L11, follow-up to Q8(a), #383).',
    {
      protects:
        'Prices byte work at its measured CPU cost, so decoding legitimate manifests cannot exhaust the work cap meant for parse work.',
      effect:
        'Each decoded manifest and each reused cached response spends ⌈bytes × weight⌉ work units; spending past limit:research.maxWork stops the reader with budget.',
      test: 'src/limits.test.ts > research byte work is charged at its measured weight and the upstream share fits the work cap',
    },
  ),
  {
    id: 'research.maxAttempts',
    unit: 'count',
    protects:
      'The number of attempt records one enrichment can carry is bounded, so the output built from them stays within memory and output size (memory).',
    effect: 'Output with more attempts than the cap fails the enrichment with reason budget.',
    basis: {
      kind: 'derived',
      inputs: ['packet.changes', 'research.maxTagCandidates'],
      formula: (changes, candidates) => changes * (candidates + 1 + UPSTREAM_FIXED_ATTEMPTS),
      description: `The most attempts the members of one packet can record: limit:packet.changes members, each at most limit:research.maxTagCandidates range attempts (one per release the scan reads, src/evidence/upstream-range.ts), 1 range summary or stop, and ${UPSTREAM_FIXED_ATTEMPTS} fixed attempts outside the scan: 2 metadata reads (base and head) and the metadata fallback record (src/evidence/upstream.ts), 2 release tag candidates (src/evidence/upstream-github.ts, packageTags), the comparison, the record of its dropped file list (compare file-list overflow amendment item 8, #472) and its final tag recheck, and 3 changelog paths (src/evidence/upstream-range.ts). An Actions member records fewer: 2 mappings, 1 release-notes failure, 4 ref rechecks and 1 comparison with its dropped file list. So 160 × (100 + 1 + ${UPSTREAM_FIXED_ATTEMPTS}) = 17,920 at the defaults; it follows both settings. R1 #276 recorded 594 attempts for 105 members, which the earlier 512 refused. Approved by the maintainer on 2026-11-28 (L11, item 5(a), #383). The L11 proposal estimated 6 fixed attempts (13,696); the structural test counts ${UPSTREAM_FIXED_ATTEMPTS}. The test drives one path, and it is the worst one because every recording site in src/evidence records at most a fixed number per member on any path, and that path reaches each at its most: metadataAttempt once per side (2) and the fallback record once (upstream.ts); the target release, one per packageTags candidate, which is at most 2, or 1 when the repository fails first (upstream-github.ts), and one more for the one tag read last, whichever of its possible names exists (otherTags), which makes 3 only for a package whose usual tags are all unproven, and its comparison then records 1 attempt, not 3; the comparison, its exact comparison, the record of its dropped file list and its final recheck (3), or 1 when it fails first; the range scan, one per release read, refused past limit:research.maxTagCandidates, and then its summary or its stop (1, upstream-range.ts); and the changelog, one per path, at most 3, or 1 when the repository fails first. researchAttempts copies each stage's attempts one for one, and skippedStages records only for stages that did not run, so a path that skips a stage records at most as many as one that runs and fails it, and a stop records one skip for a stage it prevented and nothing else for it: 4 skipped stages after missing metadata, 3 after the target release, 2 after the comparison or for a one-sided change, each no more than the attempts those stages record when they run and fail. A rollback only drops the member's own records. The attempts' bytes are still bounded by limit:research.maxRetainedBytes and limit:packet.bytes in the same check, and at the worst-case record size the byte cap binds first: a record with a 768-byte member id, a name@version target, a range, an encoded registry URL, all ten reasons and one source id serializes to 12,089 bytes, so 17,920 of them would need 216,634,880 bytes against the 104,252,928 limit:research.maxRetainedBytes allows, which holds about 8,623 (the count cap would bind only below about 5,817 bytes a record). An overflow fails with budget. This count is therefore a structural ceiling on the attempts one packet can record, and the retained-bytes cap is the binding one. The dropped file list's attempt raised the fixed attempts from 10 to 11 and this cap from 14,208 to 14,336 at the change default of 128; approved by the maintainer on 2026-12-13 in review of PR #534 (#472).`,
      structuralTest:
        'src/evidence/upstream.test.ts > a package member records at most research.maxTagCandidates + 1 + the fixed attempts',
    },
    test: 'src/evidence/upstream.test.ts > upstream bounds keep exactly research.maxAttempts attempts and refuse one more',
  },
  derived(
    'research.maxFindings',
    'count',
    ['packet.findings'],
    copy,
    "The research finding cap mirrors the packet's finding cap, since research findings land in the packet.",
    {
      protects:
        'Research findings land in the packet, so the research finding cap mirrors the packet findings cap and bounds packet size (packet size).',
      effect: 'Advisory findings past the cap fail the reader with reason budget.',
      test: 'src/evidence/advisory-read.test.ts > advisory findings accept the register cap exactly and refuse the finding past it',
    },
  ),
  derived(
    'analysis.unitDerivedBytes',
    'bytes',
    ['packet.changes', 'packet.relationships', 'packet.idCodeUnits', 'packet.identityBytes'],
    unitDerivedBytes,
    'The string bytes the T5 unit expansion can add beyond copies of packet strings, fixed by the count caps: unitDerivedBytes in src/limits.ts, whose fixed text sizes (UNIT_TEXT) src/units.test.ts pins against src/units.ts, src/schema.ts and src/config.ts. Each id counts at most min(limit:packet.identityBytes, 3 × limit:packet.idCodeUnits) bytes, JSON-escaped or not; the relationship limits number at most 2 (n − k)(k − 1) for n = limit:packet.changes. Approved by the maintainer on 2026-11-28 (L11, #383).',
    {
      protects:
        'Bounds what the decision-unit expansion adds to the snapshot input, so the projection caps can be derived from it.',
      effect: 'Not enforced: limit:analysis.projectionBytes adds it.',
      test: 'src/units.test.ts > the unit expansion of the largest-expansion packet stays inside its structural bound',
    },
  ),
  derived(
    'analysis.unitDerivedEntries',
    'count',
    ['packet.changes', 'packet.relationships', 'packet.reachability'],
    unitDerivedEntries,
    'The values the T5 unit expansion can add beyond copies of packet values, fixed by the count caps: unitDerivedEntries in src/limits.ts. Approved by the maintainer on 2026-11-28 (L11, #383).',
    {
      protects:
        'Bounds what the decision-unit expansion adds to the values the snapshot visits, so the entry cap can be derived from it.',
      effect: 'Not enforced: limit:analysis.projectionEntries adds it.',
      test: 'src/units.test.ts > the unit expansion of the largest-expansion packet stays inside its structural bound',
    },
  ),
  derived(
    'analysis.projectionBytes',
    'bytes',
    ['packet.bytes', 'analysis.unitDerivedBytes', 'config.maxBytes'],
    (packet, units, config) => 3 * packet + units + config + UNIT_TEXT.configDefaultBytes,
    "The string bytes one run input can hold (src/analysis/projection.ts:154; src/analysis/batches.ts:62): the packet's own strings (at most limit:packet.bytes), their copies in the units, at most limit:packet.bytes again plus once more for proof keys JSON-escaped inside ambiguous-anchor limits, so 3 × limit:packet.bytes; the derived unit strings (limit:analysis.unitDerivedBytes); and the config, whose strings come from at most limit:config.maxBytes of text plus its defaults (UNIT_TEXT.configDefaultBytes). Approved by the maintainer on 2026-11-28 (L11, #383).",
    {
      protects:
        'Input work during snapshot (the run input: the accepted packet, its T5 unit expansion and the config, and their detached copy) is capped in string bytes, so crafted input cannot allocate without bound.',
      effect:
        'Exceeding the byte budget throws a budget error and no snapshot or batch is produced. Nothing partial is kept. Every packet T4 accepts fits under it.',
      test: 'src/analysis/projection.test.ts > a packet near its caps with the largest unit expansion passes the projection',
    },
  ),
  derived(
    'analysis.projectionEntries',
    'count',
    ['packet.bytes', 'analysis.unitDerivedEntries', 'config.maxBytes'],
    (packet, units, config) =>
      packet + units + Math.ceil(config / 2) + UNIT_TEXT.configDefaultEntries,
    'The values one run input can hold: every packet value takes at least 2 serialized bytes with its separator, so the packet and its copies in the units hold at most limit:packet.bytes values together; the derived unit values (limit:analysis.unitDerivedEntries); and the config, at most half its limit:config.maxBytes of text plus its defaults (UNIT_TEXT.configDefaultEntries). Approved by the maintainer on 2026-11-28 (L11, #383).',
    {
      protects:
        'Input work during snapshot is capped in values visited (strings, numbers, arrays and objects), so crafted input cannot make the detached copy visit an unbounded number of values.',
      effect:
        'Exceeding the entry budget, or an array or object with more entries than remain, throws a budget error and no snapshot or batch is produced. Nothing partial is kept. Every packet T4 accepts fits under it.',
      test: 'src/analysis/projection.test.ts > a packet near its caps with the largest unit expansion passes the projection',
    },
  ),
  {
    id: 'analysis.maxProjectionDepth',
    value: 64,
    unit: 'count',
    protects:
      'Snapshot recursion depth is capped at 64, so deeply nested input cannot exhaust the call stack.',
    basis: {
      kind: 'safety',
      reason:
        'Parse safety on the run input the snapshot copies. Largest legitimate use: the packet, its decision units and the config nest about 10 levels; the run input of the analysis parity scenario (tests/parity/analysis.ts) nests 8. Harm above: recursion over crafted nesting exhausts the V8 stack; npm run probe:json-depth puts that at 3,301 levels for structuredClone and 4,471 for JSON.stringify under Node 24.22.3, and the cap sits far below both. Approved by the maintainer on 2026-11-27 (L11, #383).',
    },
    effect: 'Input deeper than 64 levels throws a budget error and no snapshot is taken.',
    test: 'src/analysis/projection.test.ts > the snapshot depth cap admits a leaf at the registered depth and refuses one level deeper',
  },
  {
    id: 'analysis.maxTokenEscapedBytes',
    value: 1_024,
    unit: 'bytes',
    protects:
      'Bounds the reply bytes one completion token can add: the longest vocabulary token of the models `mistral-large-latest` may point to, measured after JSON string escaping, so the reply byte cap covers the largest legal reply.',
    basis: {
      kind: 'external',
      url: 'https://huggingface.co/mistralai/Mistral-Large-4-1T-A52B/blob/6c0166e17ab8a3d504ff1553804abec9fb0993dc/tekken.json',
      checked: '2026-11-27',
      platformValue: 1_024,
      margin:
        "none: the larger of the two tokenizers the undocumented alias may name. Mistral Large 4 (tekken.json v15 at 6c0166e17ab8a3d504ff1553804abec9fb0993dc, 203,800 vocab tokens) has a 1,024-byte token of 1,024 spaces (rank 128398): 1,024 bytes raw, 1,024 UTF-16 code units, 1,024 bytes JSON-escaped. Mistral Large 3 (mistralai/Mistral-Large-3-675B-Instruct-2512, tekken.json v13 at 51330c9da67945183568346369a07be224e5e1b0, 130,072 vocab tokens) tops out at 76 (rank 98679, 76 '-'). Special tokens, measured from token_str, reach 18 bytes. Escaped bytes are UTF-8 bytes of JSON.stringify of the decoded token, so a provider that writes non-ASCII as \\u escapes could exceed this; the probe also reports that form.",
      probe: {
        command: 'npm run probe:token-length',
        repositoryType:
          'public, organization-owned, huggingface.co model repositories; the file path is the argument',
      },
    },
    effect:
      'Caller limits whose responseBytes is below the reply formula fail preparation as budget (src/analysis/projection.ts). A reply over limit:analysis.responseBytes fails as response-size at runtime.',
    test: 'src/analysis/bounds.test.ts > every declared resource limit rejects larger, unsafe, fractional and incompatible values before a usable handle',
  },
  {
    id: 'analysis.responseEnvelopeBytes',
    value: 65_536,
    unit: 'bytes',
    protects:
      "Allowance for the reply's JSON envelope on top of the token text, so a maximal valid reply is not rejected as oversize.",
    basis: {
      kind: 'safety',
      reason: `Largest legitimate use: the documented chat completion fields (https://docs.mistral.ai/api/endpoint/chat) that the transport reads or allows (src/analysis/mistral.ts document and replyText) at their bounds, written compactly: a 64-character id, the object chat.completion, created and the three usage counts at the largest safe integer, a model id of limit:config.maxModelCodeUnits code units each escaped to 6 bytes, one choice with index, finish_reason stop and null logprobs, and an assistant message whose content is limit:analysis.maxContentChunks chunks, every one a thinking chunk wrapping one empty text chunk, with null tool_calls and false prefix. That envelope is 4,961 bytes (src/analysis/bounds.test.ts); every thinking and text character is a completion token, which limit:analysis.completionTokens × limit:analysis.maxTokenCodeUnits already counts. The rest, about 13 times that envelope, covers fields Mistral may add without notice. Harm above: every envelope byte is one more limit:analysis.responseBytes byte for each call in flight, which limit:analysis.replyHeapBytes holds at the reply heap rate, so a larger allowance lowers limit:packet.bytes; at 65,536 it is 0.39% of limit:analysis.responseBytes. No real reply is recorded in the repository. ${L11_EXIT_APPROVAL}: D10(a).`,
    },
    effect:
      'Caller limits whose responseBytes is below the formula fail preparation as budget (projection.ts:132-137). A reply over responseBytes fails as response-size at runtime (mistral.ts:350).',
    test: 'src/analysis/bounds.test.ts > a maximal documented Mistral envelope fits the envelope allowance',
  },
  derived(
    'advisories.maxLookups',
    'count',
    ['packet.changes'],
    (changes) => 2 * changes,
    'The advisory lookup cap is one identity per side of each packet change.',
    {
      protects:
        'Public identity and action-version lookups sent to advisory sources are bounded to one per side of each packet change, so lookup requests cannot grow past the change count (outbound requests).',
      effect:
        "An input with more lookups than the cap fails validation before any lookup is sent, with reason malformed by advisoryCheck's default.",
      test: 'src/evidence/advisories.test.ts > accepts exactly advisories.maxLookups public identities and refuses one more',
    },
  ),
  {
    id: 'npm.maxIntegrityCodeUnits',
    value: 1_024,
    unit: 'code units',
    protects:
      'The integrity string from the untrusted npm registry is bounded before the hash parser splits and matches it, so the parse cannot do unbounded work (CPU).',
    basis: {
      kind: 'safety',
      reason:
        'Largest legitimate use: an SRI string is the algorithm prefix and a base64 digest, 95 code units for sha512 and about 140 with a second hash; the longest of the npm/cli lockfile read on 2026-11-27 is 95. Harm: the hash parser splits and matches the untrusted string, and without this cap the string could be a whole registry response (limit:w2.registry.maxResponseBytes). Approved by the maintainer on 2026-11-27 (L11, #383).',
    },
    effect:
      "A longer integrity string fails the registry document with reason malformed, so the package's registry evidence is unavailable.",
    test: 'src/evidence/npm-registry.test.ts > an integrity string at the code-unit cap binds and one more code unit is malformed',
  },
  {
    id: 'github.compareMaxFiles',
    value: 300,
    unit: 'count',
    protects:
      'A compare response with the cap or more changed files may be incomplete, so the list is marked truncated instead of being treated as complete (evidence completeness).',
    basis: {
      kind: 'external',
      url: 'https://docs.github.com/en/rest/commits/commits#compare-two-commits',
      checked: '2026-11-27',
      platformValue: 300,
      margin:
        'none: the response "includes up to 300 changed files for the entire comparison", so a list of that length may be cut and is marked truncated. Approved by the maintainer on 2026-11-27 (L11, #383).',
    },
    effect:
      'At or above the cap, filesComplete is false and the reason truncated is recorded; the patches already read are kept. A file list never read, because the first compare page did not fit the response cap at one commit, records budget, not truncated (compare file-list overflow amendment, #472).',
    test: 'src/evidence/upstream-github.test.ts > a comparison keeps its file list complete below the register file cap and truncates at it',
  },
  {
    id: 'github.processingTimeoutMs',
    value: 10_000,
    unit: 'milliseconds',
    protects:
      'Records how long GitHub processes one REST request before it terminates it with a timeout response, the floor below which the reviewer would cut off a request GitHub still answers.',
    basis: {
      kind: 'external',
      url: 'https://docs.github.com/en/rest/using-the-rest-api/troubleshooting-the-rest-api#timeouts',
      checked: '2026-11-27',
      platformValue: 10_000,
      margin:
        'none: "If GitHub takes more than 10 seconds to process an API request, GitHub will terminate the request and you will receive a timeout response." GitHub reserves the right to change the window. The GraphQL API documents the same 10-second processing timeout. It covers processing before the response, not the body transfer, which limit:evidence.envelope.requestTimeoutMs adds.',
    },
    effect:
      'Not enforced by the reviewer; limit:evidence.envelope.requestTimeoutMs derives from it.',
    test: 'none: platform figure; src/limits.test.ts pins how limit:evidence.envelope.requestTimeoutMs derives from it',
  },
  {
    id: 'upstream.throughputBytesPerSecond',
    value: 640_000,
    // The register has no rate unit: the value is bytes per second, as its id says.
    unit: 'bytes',
    protects:
      'Records the read throughput of upstream research reads (GitHub releases and PyPI JSON), in bytes per second, so the request timeout and the upstream byte ceiling can be sized in time.',
    basis: {
      kind: 'external',
      url: 'https://github.com/andrewpucci/dependency-update-advisor/pull/468',
      checked: '2026-11-27',
      platformValue: 640_000,
      margin:
        'none: a measured platform property, not demand (L11, E4, approved 2026-11-27). Bytes per second over the upstream reads of the #462 uv PRs, measured for #467 and stated in #468 as 0.64 MB/s. npm run probe:upstream-throughput reproduces it: it reads each named GitHub releases page and PyPI project one after another and reports the total body bytes over the total wall time, rounded down. The derived ceilings carry their own margin (the upstream byte ceiling takes half the window).',
      probe: {
        command: 'npm run probe:upstream-throughput',
        repositoryType:
          'public, organization- and user-owned, github.com and pypi.org; the arguments name the upstream projects of the #462 uv members',
      },
    },
    effect:
      'Not enforced; limit:evidence.envelope.requestTimeoutMs and limit:evidence.allocation.upstream.maxTotalBytes derive from it. A lower figure gives a longer timeout and a smaller upstream byte ceiling.',
    test: 'tests/probe-research-timing/core.test.ts > throughput is the successful bytes over their summed wall time, rounded down',
  },
  {
    id: 'osv.slowestResponseMs',
    value: 541,
    unit: 'milliseconds',
    protects:
      'Records the slowest OSV v1/query response, so the advisory request ceiling can be sized in time.',
    basis: {
      kind: 'external',
      url: 'https://github.com/andrewpucci/dependency-update-advisor/pull/468',
      checked: '2026-11-27',
      platformValue: 541,
      margin:
        'none: a measured platform property, not demand (L11, E4, approved 2026-11-27). The slowest OSV response measured for #467 and stated in #468. npm run probe:osv-latency reproduces it: it queries each named package version one after another and reports the slowest successful response, rounded up. The advisory ceiling carries its own margin (it takes half the window).',
      probe: {
        command: 'npm run probe:osv-latency',
        repositoryType:
          'public, api.osv.dev; the arguments name the package versions of the #462 uv members',
      },
    },
    effect:
      'Not enforced; limit:evidence.allocation.advisory.maxRequests derives from it. A slower figure gives fewer advisory lookups.',
    test: 'tests/probe-research-timing/core.test.ts > the slowest response is the longest successful read, rounded up',
  },
  {
    id: 'github.pageSize',
    value: 100,
    unit: 'count',
    protects:
      'GitHub returns at most 100 entries per page, so the reader requests 100 and treats a longer page as malformed (outside platform limit).',
    basis: {
      kind: 'external',
      url: 'https://docs.github.com/en/rest/pulls/pulls#list-pull-requests-files',
      checked: '2026-11-22',
      platformValue: 100,
      margin:
        "none: the reader asks for the endpoint's documented per_page maximum, and a longer page is malformed",
    },
    effect:
      'A page longer than 100 fails the read as malformed (src/github-read.ts:581); a Link URL with a different per_page is a conflict (src/github-read.ts:280); a short page ends pagination (src/github-read.ts:589).',
    test: 'src/github-read.test.ts > a page of exactly github.pageSize rows is accepted and a longer page is malformed',
  },
  {
    id: 'github.treeMaxFiles',
    value: 3_000,
    unit: 'count',
    protects:
      "GitHub's pull-request files endpoint stops at 3,000 files, so a list at that size is incomplete and must be marked truncated (outside platform limit).",
    basis: {
      kind: 'external',
      url: 'https://docs.github.com/en/rest/pulls/pulls#list-pull-requests-files',
      checked: '2026-11-22',
      platformValue: 3_000,
      margin:
        'none: a list that reaches the documented maximum may be incomplete, so the value is the maximum itself',
    },
    effect:
      'At 3000 files the discovery stops with reason truncated and keeps the files already read.',
    test: 'src/github-read.test.ts > exactly 3000 files remains partial at the endpoint cap',
  },
  {
    id: 'github.token.restRequestsPerHour',
    value: 1_000,
    unit: 'count',
    protects:
      "Records GitHub's REST quota for the workflow's GITHUB_TOKEN, so the adopter's GitHub request cap can never be set above what the token can spend in an hour.",
    basis: {
      kind: 'external',
      url: 'https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api#primary-rate-limit-for-github_token-in-github-actions',
      checked: '2026-11-22',
      platformValue: 1_000,
      margin:
        'none: this is the platform figure itself. Resources owned by a GitHub Enterprise Cloud account get a higher limit (15,000 per hour per repository); this entry records the lower one, which every adopter has. L12 states the headroom below it.',
    },
    effect:
      'Not enforced yet; L12 makes it the hard maximum of the GitHub request cap. Research already follows the quota GitHub reports at run time.',
    test: 'none: platform figure; L12 makes it the hard maximum of the GitHub request cap',
  },
  derived(
    'github.token.requestCapMax',
    'count',
    [
      'github.token.restRequestsPerHour',
      'evidence.allocation.transport.freshness.maxRequests',
      'freshness.readsPerCheck',
      'freshness.watch.maxRequests',
    ],
    (perHour, freshness, readsPerCheck, watch) =>
      perHour - freshness - 1 - 8 * readsPerCheck - watch,
    "The joint hard maximum of the GitHub request cap's settings: the documented GITHUB_TOKEN quota, limit:github.token.restRequestsPerHour, less the freshness reads every run makes, limit:evidence.allocation.transport.freshness.maxRequests, so the settings together never spend the reads a review needs to stay valid. It bounds only GitHub reads: limit:research.githubQuota.researchCeiling also counts other hosts, so it cannot serve. Approved by the maintainer on 2026-11-27 (L11, Q6(a), #383). G1 (#282) also subtracts publication's github-token reads, the bot-user read and 8 check points × limit:freshness.readsPerCheck, and the supersession watch's limit:freshness.watch.maxRequests: 1,000 − 17 − 1 − 24 − 54 = 904 at the defaults (983 before). Approved by the maintainer on 2026-12-20 (G1 Task 3, #564, posted on #282)",
    {
      protects:
        "Keeps the adopter's GitHub request settings, together, inside one hour of the GITHUB_TOKEN quota with the freshness reads reserved.",
      effect:
        'The config parser rejects a file whose request shares sum past it with category limits (src/config.ts, L12, #384); check:limits checks the defaults against it.',
      test: 'src/config.limits.test.ts > $name above its hard maximum at the defaults fails with category limits, and the maximum passes',
    },
  ),
  {
    id: 'github.hostedJobMaxMinutes',
    value: 360,
    unit: 'minutes',
    protects:
      "Records GitHub's job length on a hosted runner, one of the two figures limit:job.timeoutMaxMinutes takes the lesser of, so the adopter's job budget can never be set past the point where GitHub terminates the job.",
    basis: {
      kind: 'external',
      url: 'https://docs.github.com/en/actions/reference/limits#existing-system-limits',
      checked: '2026-11-22',
      platformValue: 360,
      margin:
        "none: GitHub ends the job at this figure either way, and the pipeline's own window ends earlier, by the app-token step's timeout and limit:job.preStartupAllowance (approved by the user on 2026-11-30, SPEC-limit-register, Job Timeout Input Amendment J2, #385). Since G1 requirement 16 (#282) the input's hard maximum is limit:job.timeoutMaxMinutes, which the App token's lifetime holds below this figure.",
    },
    effect:
      "Not enforced: limit:job.timeoutMaxMinutes, the job timeout input's hard maximum, takes the lesser of this and the App token's lifetime, which is the smaller (G1 requirement 16, #282). Before G1 this was the input's hard maximum (L13, #385).",
    test: 'src/limits.test.ts > the job timeout maximum is the token lifetime less the cancel grace, under the hosted-job limit',
  },
  {
    id: 'github.appTokenLifetimeMs',
    value: 3_600_000,
    unit: 'milliseconds',
    protects:
      'Records how long the App installation token the app-token step mints stays valid, so no publisher request runs after it has expired.',
    basis: {
      kind: 'external',
      url: 'https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app',
      checked: '2026-12-20',
      platformValue: 3_600_000,
      margin:
        'none: the platform figure. The token is minted after the job starts, so its expiry is never earlier than the job start plus this; approved by the maintainer on 2026-12-20 (G1 requirement 16, Task 3 values, #282)',
    },
    effect: 'Not enforced: limit:job.timeoutMaxMinutes is derived from it.',
    test: 'src/limits.test.ts > the job timeout maximum is the token lifetime less the cancel grace, under the hosted-job limit',
  },
  {
    id: 'runner.cancelGraceMs',
    value: 10_000,
    unit: 'milliseconds',
    protects:
      "Records how long the runner lets a step's process run after it signals a timeout or cancel, before it kills it, which bounds how late a publisher request can run after the job timeout.",
    basis: {
      kind: 'external',
      url: 'https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-cancellation',
      checked: '2026-12-20',
      platformValue: 10_000,
      margin:
        "none, with a recorded gap: the page's step 4 sends SIGINT, SIGTERM 7,500 ms later and the kill 2,500 ms after that, but Task 2 measured 15.0 to 15.7 s from SIGINT to the kill on a timeout as well as a cancel (#563). limit:job.timeoutMaxMinutes is 59 at 10 s and at 15.7 s. Step 5's five-minute server-side timeout is left out: it ends jobs whose runner stopped responding, after the runner has killed the step's processes. Approved by the maintainer on 2026-12-20 (G1 requirement 16, Task 3 values, #282)",
    },
    effect: 'Not enforced: limit:job.timeoutMaxMinutes subtracts it.',
    test: 'src/limits.test.ts > the job timeout maximum is the token lifetime less the cancel grace, under the hosted-job limit',
  },
  derived(
    'job.timeoutMaxMinutes',
    'minutes',
    ['github.hostedJobMaxMinutes', 'github.appTokenLifetimeMs', 'runner.cancelGraceMs'],
    (hosted, lifetime, grace) => Math.min(hosted, Math.floor((lifetime - grace) / 60_000)),
    "The hard maximum of the job timeout input: the lesser of limit:github.hostedJobMaxMinutes and the App token's lifetime, limit:github.appTokenLifetimeMs, less the runner's cancel grace, limit:runner.cancelGraceMs, rounded down to whole minutes: min(360, ⌊(3,600,000 − 10,000) ÷ 60,000⌋) = 59. The token is minted after the job starts and no publisher request runs later than the grace after the job timeout, so none outlives the token. Post steps, such as the token revoke, run inside the runner's own cancel deadline and are outside this bound. Approved by the maintainer on 2026-12-18 (G1 requirement 16, #282).",
    {
      protects:
        'Keeps the job timeout input short enough that the App installation token outlives every publisher request.',
      effect:
        'parseRuntime rejects a job-timeout-minutes input above it and the run fails closed (G1 requirement 16, #282; L13, #385).',
      test: 'src/runtime.test.ts > rejects a job timeout input %s',
    },
  ),
  derived(
    'upstream.releasePageSize',
    'count',
    ['github.pageSize'],
    copy,
    'The release ladder starts at GitHub\'s per_page maximum for listing releases, limit:github.pageSize (https://docs.github.com/en/rest/releases/releases#list-releases, "max 100"), as the compare ladder does (#471), so releases that fit read in the fewest pages. Approved by the maintainer on 2026-11-27 (L11, #383).',
    {
      protects:
        'The start size of the release page-size ladder is bounded, so a release page that does not fit the response cap is halved and retried instead of failing outright (response size and memory).',
      effect:
        'A page that does not fit halves and is retried at the same offset; a single release over the cap fails with reason budget.',
      test: 'src/evidence/upstream-releases.test.ts > halves the page until it fits and keeps reading from the same release',
    },
  ),
  derived(
    'upstream.comparePageSize',
    'count',
    ['github.pageSize'],
    copy,
    "The compare ladder starts at GitHub's per_page maximum, limit:github.pageSize, the size the compare read asked for before it had a ladder, so a comparison that fits reads in the fewest pages.",
    {
      protects:
        'The start size of the compare page-size ladder is bounded, so a compare page that does not fit the response cap is halved and retried instead of failing outright (response size and memory).',
      effect:
        'A first compare page that does not fit is retried once at 1, not at the sizes between (#472). If that is refused too, the file list is dropped with reason budget and the commits are read from later pages, the first commit from its Git commit object. A later page that does not fit is retried at the next smaller size of a divisor chain from this value down to 1, and each later page returns to the largest size whose boundary falls on the commits already read; a later page of one commit over the cap fails the comparison with reason budget. Each retry is an ordinary request against the upstream share.',
      test: 'src/evidence/upstream-github.test.ts > a compare page over the response cap is retried at one commit and climbs back',
    },
  ),
  {
    id: 'uv.maxCorroborationCodeUnits',
    value: 4_096,
    unit: 'code units',
    protects:
      'Lines over the cap are skipped before the claim regex runs, so untrusted changelog text cannot make the matcher do unbounded work (CPU).',
    basis: {
      kind: 'safety',
      reason:
        'Largest legitimate use: a claim line is "Bumps [name](url) from a to b."; with the longest project name in the PyPI simple index read on 2026-11-28 (188 code units, among 951,539 names), a GitHub repository URL at the documented 39-character owner and 100-character repository name limits, and the longest version among the 2,000 recorded PyPI project and release documents (23) on both sides, it is 414 code units (npm run probe:parse-cost -- use, over those files, on 2026-11-28). Harm: CPU. On a description of about 250,000 code units, half of limit:w2.graph.maxGraphWork, which the stage charges one unit per code unit, lines that each reopen a Markdown link whose URL never closes take a median of 18.1, 28.4, 38.9 and 48.7 ms at 512, 1,024, 2,048 and 4,096 code units a line, against 8.6 to 10.2 ms for plain text: within a line the cost grows with its length, by 1.29 to 1.68 a doubling, until the link scan reaches the 1,024 bound of its repetitions. At a fixed line length the cost is linear in the text: doubling such a description from about 61,500 to 1 million code units multiplies the slowest of 5 runs by 2.17, 2.10, 1.66 and 2.30 at lines of 1,024, and by 1.89, 2.14, 2.10 and 2.89 at lines of limit:uv.maxCorroborationCodeUnits (medians 1.96, 2.14, 2.01 and 2.00), up to 375.2 ms (npm run probe:parse-cost -- harm claims, on 2026-11-28 under Node 24.22.3, the runtime of the action). On a fit over the slowest runs at the cap, time grows as the length to the power 1.13, with the allowance of #467 for a runner 10 times slower, harm begins near 11.6 million code units, a quarter of limit:evidence.envelope.totalTimeoutMs. The cap sits far between the two. Approved by the maintainer on 2026-11-27 (L11, Q8(a), #383).',
    },
    effect: 'A longer line is skipped and yields no claim; the remaining lines are still read.',
    test: 'src/evidence/uv-corroboration.test.ts > a changelog line at the registered code-unit cap is read and one code unit longer is skipped',
  },
  derived(
    'uv.corroborationWorkPerEntry',
    'count',
    [],
    () => Math.max(...Object.values(CORROBORATION_VISITS)),
    `The most fixed visits corroborateUv makes to one claim, changed member or source beyond the claims × changes comparison term (CORROBORATION_VISITS in src/limits.ts): 9 for a claim or a member, 4 for a source, so the reservation covers the most-visited kind. The earlier 64 had no structural count behind it. The members' sort comparisons and the hashing proportional to the claim text's bytes are not visits and stay uncharged, as before; the work is still spent against limit:w2.graph.maxGraphWork. ${L11_EXIT_APPROVAL}: D11(a).`,
    {
      protects:
        'Each corroborated entry reserves a fixed work cost before any contradiction is learned, so corroboration cannot run past the work budget (CPU).',
      effect:
        'Work that exceeds the graph budget stops corroboration with reason budget, while the validated inventory is kept.',
      test: 'src/evidence/uv-corroboration.test.ts > the corroboration reservation charges the structural visits per entry',
    },
  ),
  {
    id: 'handoff.maxTraces',
    value: 32,
    unit: 'count',
    protects:
      'The rehearsal sink is a local, bounded record of runs; an unbounded trace list would grow memory with each run.',
    effect:
      'The 33rd record is refused: record returns false and no trace is kept; existing traces are kept.',
    test: 'src/handoff.test.ts > bounds the rehearsal trace at 32 records and refuses the next',
    basis: {
      kind: 'safety',
      reason:
        'Largest legitimate use: one trace per run; startup creates one rehearsal sink and the pipeline records one handoff into it (src/startup.ts, src/pipeline.ts). Harm above: each trace keeps one comment body of up to limit:comment.maxBodyCodeUnits UTF-16 code units, about 174,762 bytes of heap as a two-byte string, outside the heap the register shares out, so the list must stay bounded if a sink is ever reused; 32 traces hold at most about 5.6 MB, under 0.1% of limit:runner.heapBytes. Approved by the maintainer on 2026-11-27 (L11, #383).',
    },
  },
  derived(
    'startup.maxReportedDurationMs',
    'milliseconds',
    ['job.budget'],
    (budget) => 10 ** String(Math.trunc(budget)).length - 1,
    'No call lasts longer than the job, so a production duration is at most limit:job.budget; the cap is the largest number with as many digits, 10^digits(limit:job.budget) − 1. The line then prints every real duration exactly and no injected clock can make it longer. It follows the job budget setting (L11, Q1(a)). Approved by the maintainer on 2026-11-27 (L11, #383).',
    {
      protects:
        'Keeps the one-line stderr timing summary bounded: an injected or faulty clock cannot lengthen the line, since each call prints at most as many digits as the job budget has.',
      effect:
        'A duration above the cap prints as the cap in the stderr timing line; the carried timing data is not clamped.',
      test: 'src/startup.test.ts > prints bounded timing for %s',
    },
  ),
  derived(
    'research.githubQuota.researchCeiling',
    'count',
    [
      'evidence.allocation.upstream.maxRequests',
      'evidence.allocation.advisory.maxRequests',
      'evidence.allocation.signals.maxRequests',
    ],
    sum,
    "The requests research may make on every host, the three research stages' request ceilings together, including the PyPI metadata and npm registry readers' requests: a loose upper bound on research's GitHub requests, not a count of GitHub requests alone.",
    {
      protects:
        "States the approved ceiling for research's GitHub requests that the R1 demand measurement is judged against, so a measured run that exceeds its shares is visible.",
      effect:
        'No runtime check: the demand measurement reports research GitHub requests beside it; each stage is still capped by its own share and the quota guard.',
      test: 'src/measurement/demand.test.ts > the R1 ceiling is the sum of the research request ceilings and scales with them',
    },
  ),
  {
    id: 'research.githubQuota.reserve',
    unit: 'count',
    protects:
      'Keeps GitHub quota for the freshness rechecks that run after research, so a heavy research run cannot leave the final head check without requests.',
    effect:
      'Research GitHub requests are refused once the estimated remaining quota would fall below this; refused members are unavailable with rate_limit and the rechecks still run.',
    basis: {
      kind: 'derived',
      inputs: ['freshness.readsPerCheck', 'freshness.watch.maxRequests'],
      formula: (reads, watch) => (2 + 6) * reads + watch,
      description:
        "The github-token reads that can run after research: two freshness rechecks (before the model and the final check), each reading the run, the pull request, and the comparison when the base moved; since G1 (#282), publication's 6 post-analysis check points (the comment's, the terminal status's and the always-run attempt's, before and after each write, which over-reserves one), each limit:freshness.readsPerCheck reads; and the supersession watch's limit:freshness.watch.maxRequests, since how many watch reads land after research depends on timing. 6 + 18 + 54 = 78 at the defaults (6 before). Approved by the maintainer on 2026-12-20 (G1 Task 3, #564, posted on #282)",
      structuralTest:
        'src/pipeline.test.ts > the research quota reserve covers every GitHub read after research',
    },
    test: 'src/pipeline.test.ts > the research quota reserve covers every GitHub read after research',
  },
  {
    id: 'research.githubQuota.retryMarginMs',
    value: 1000,
    unit: 'milliseconds',
    protects:
      "Keeps a resend from reaching GitHub just before its quota resets when the runner's clock runs slightly ahead of GitHub's, which would waste the reader's only wait.",
    basis: {
      kind: 'safety',
      reason:
        'GitHub reports reset times in whole seconds, so the true reset can fall up to a second after the reported one; a second also covers ordinary clock skew between a synced runner and GitHub, while costing research little of its time.',
    },
    effect:
      'A reader waits this long past the retry time before resending, and a wait fits only if the retry time, this margin, and one request timeout fit the time left.',
    test: 'src/evidence/github-quota.test.ts > waits past the retry time by the margin, so a skewed clock does not resend too early',
  },
  {
    id: 'research.githubQuota.waitsPerReader',
    value: 1,
    unit: 'count',
    protects:
      "Bounds how much of research's time one reader can spend idle waiting for a GitHub rate-limit reset, so one stalled reader cannot hold the rest of research back.",
    basis: {
      kind: 'safety',
      reason:
        'One wait covers the common secondary-limit retry-after; a reader rate-limited again after waiting is under sustained pressure, where another wait would mostly spend time the deadline cannot spare.',
    },
    effect:
      "After this many waits, a reader's next rate-limit stop ends its members rate_limit at once and records the retry time.",
    test: 'src/evidence/upstream-read.test.ts > a second stop after a wait ends rate_limit without waiting again',
  },
  {
    id: 'research.githubQuota.windowMs',
    value: 3_600_000,
    unit: 'milliseconds',
    protects:
      'Rejects a reported GitHub quota reset that is not plausible for the hourly limit, so a bad header cannot make research wait or stop for longer than the quota really lasts.',
    basis: {
      kind: 'external',
      url: 'https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api',
      checked: '2026-11-21',
      platformValue: 3_600_000,
      margin: "none: the window is the platform's hourly quota period",
    },
    effect:
      'A reset time more than this far ahead is ignored: the estimate is unchanged and no wait or retry time uses it.',
    test: 'src/evidence/github-quota.test.ts > judges a reset on the wall clock: past or beyond the window is ignored',
  },
  // The comment-limit probe (scripts/probe-comment-limit), run by hand in a test repository.
  {
    id: 'probe.commentLimit.writeIntervalMs',
    value: 1_000,
    unit: 'milliseconds',
    protects:
      "Keeps the probe's comment writes and deletes under GitHub's secondary rate limits, so a run is not cut short or flagged as abuse.",
    basis: {
      kind: 'external',
      url: 'https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api#pause-between-mutative-requests',
      checked: '2026-11-22',
      platformValue: 1_000,
      margin:
        "none: GitHub's guidance is to wait at least one second between POST, PATCH, PUT, or DELETE requests, and the probe waits exactly that",
    },
    effect:
      'The probe waits this long before every create, update, or delete after its first, and sends them one at a time.',
    test: 'tests/probe-comment-limit/run.test.ts > mutative requests wait for the full pause and never overlap',
  },
  {
    id: 'probe.commentLimit.maxWrites',
    value: 32,
    unit: 'count',
    protects:
      "Bounds the comments one probe run can create or edit in the user's test repository, far below GitHub's content-creation limit of 80 a minute and 500 an hour.",
    basis: {
      kind: 'safety',
      reason:
        'The longest run, a wrongly stated maximum followed by a halving search from the first body, needs 1 + 2 + 20 + 4 unit bodies + 1 seed + 2 updates + 1 line-break body = 31 writes from a one-MiB first body; 32 covers it, and with as many deletes a run stays under GitHub content-creation limits.',
    },
    effect:
      'At the cap the next write is not sent; the result is inconclusive, and cleanup still deletes every comment made.',
    test: 'tests/probe-comment-limit/run.test.ts > reaching the write cap gives inconclusive and sends no further write',
  },
  {
    id: 'probe.commentLimit.firstBodyCodeUnits',
    value: 1_048_576,
    unit: 'code units',
    protects:
      "Starts the probe's search above GitHub's comment limit, so the first body is rejected and the search has an upper bound.",
    basis: {
      kind: 'safety',
      reason:
        "The first live run (2026-11-22, #381) had a 131,072-unit body accepted unchanged, so the limit is above that and above the 65,536 figure in this spec's Evidence. One MiB of ASCII is eight times that, still one ordinary request, and keeps the longest run within probe.commentLimit.maxWrites. A larger real limit makes the first body accepted and the result inconclusive, never wrong.",
    },
    effect:
      'The first create sends this many ASCII code units; if GitHub accepts it, the probe stops inconclusive.',
    test: 'tests/probe-comment-limit/run.test.ts > the register write cap covers the longest run from the register first body',
  },
  {
    id: 'probe.commentLimit.detailCodeUnits',
    value: 256,
    unit: 'code units',
    protects:
      "Bounds each GitHub validation message the probe prints for a 422 it cannot classify, so untrusted response text cannot flood the user's terminal or the public probe record.",
    basis: {
      kind: 'safety',
      reason:
        "GitHub's validation messages are one short sentence; its too-long message is about 50 units. 256 keeps any such message whole while bounding untrusted text (user-approved 2026-11-22).",
    },
    effect:
      'Each message is cut to this many code units; the run is still inconclusive and nothing else changes.',
    test: 'tests/probe-comment-limit/core.test.ts > an unclassified 422 keeps GitHub validation messages, capped, without links',
  },
  // The publication probe (scripts/probe-publication), run in a sandbox workflow the user
  // dispatches (docs/specs/SPEC-review-publication.md, Success Criterion 4).
  {
    id: 'probe.publication.writeIntervalMs',
    value: 1_000,
    unit: 'milliseconds',
    protects:
      "Keeps the probe's status and comment writes under GitHub's secondary rate limits, so a run is not cut short or flagged as abuse.",
    basis: {
      kind: 'external',
      url: 'https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api#pause-between-mutative-requests',
      checked: '2026-12-19',
      platformValue: 1_000,
      margin:
        "none: GitHub's guidance is to wait at least one second between POST, PATCH, PUT, or DELETE requests, and the probe waits exactly that",
    },
    effect:
      'The probe waits this long before every status write and every comment create, update, or delete after its first, and sends them one at a time.',
    test: 'tests/probe-publication/run.test.ts > writes wait for the full pause and never overlap',
  },
  {
    id: 'probe.publication.descriptionCeilingChars',
    value: 1_024,
    unit: 'code units',
    protects:
      "Starts the probe's description search above GitHub's status description limit, so the search has an upper bound.",
    basis: {
      kind: 'safety',
      reason:
        "GitHub's status docs state no description maximum. T2's longest description, 'Review unavailable or incomplete. Previous comment is stale' with the claim suffix at a 20-digit run ID and a 10-digit attempt, is under 120 code units, and all of it is ASCII, so an ASCII search measures the unit T2 writes. 1,024 is more than eight times that; if GitHub stores it whole, the result is inconclusive, never wrong.",
    },
    effect:
      'The first description write sends this many ASCII code units; if GitHub stores it whole, the search stops inconclusive.',
    test: 'tests/probe-publication/core.test.ts > a ceiling stored whole makes the search inconclusive',
  },
  {
    id: 'probe.publication.lagSamples',
    value: 10,
    unit: 'count',
    protects:
      'Gives publication.confirmLagMs a measured corpus and statistic (the largest sample) instead of one observation.',
    basis: {
      kind: 'safety',
      reason:
        'Ten status creates, each followed by list reads until it appears, give a maximum over ten samples within the write cap; the register margin is applied to that maximum when the value is proposed.',
    },
    effect: 'The probe creates this many lag statuses and reports each one and their maximum.',
    test: 'tests/probe-publication/run.test.ts > the lag phase takes every sample and reports the largest',
  },
  {
    id: 'probe.publication.lagPollIntervalMs',
    value: 500,
    unit: 'milliseconds',
    protects:
      "Bounds the probe's list reads while it waits for a created status to appear, so a slow sample cannot spend the App installation's hourly request quota.",
    basis: {
      kind: 'safety',
      reason:
        'At most probe.publication.lagMaxWaitMs / 500 = 180 reads per sample and 1,800 per run, under two fifths of the 5,000 requests an hour an installation token gets. A sample is reported as the time of the first read that shows it, so the interval only rounds the lag up.',
    },
    effect:
      'After a status create the probe reads the status list at once, then waits this long between reads until the status appears.',
    test: 'tests/probe-publication/run.test.ts > the lag phase reads at once, then waits the poll interval between reads',
  },
  {
    id: 'probe.publication.lagMaxWaitMs',
    value: 90_000,
    unit: 'milliseconds',
    protects: 'Ends a lag sample whose status never appears, so the probe always finishes.',
    basis: {
      kind: 'safety',
      reason:
        "Above the 53,516 ms at which the plan's J3 floor (limit:job.timeoutFloorMinutes) would have to rise from 9 to 10 minutes, so a sample at or near that bound is still measured; a sample not seen by then is reported unseen.",
    },
    effect:
      'A status not in the list this long after its create is reported unseen, and the probe goes on to the next sample.',
    test: 'tests/probe-publication/run.test.ts > a status never listed is reported unseen after the wait bound',
  },
  {
    id: 'probe.publication.maxWrites',
    value: 32,
    unit: 'count',
    protects:
      "Bounds the statuses and comment writes one probe run makes in the user's sandbox repository, far below GitHub's content-creation limits.",
    basis: {
      kind: 'safety',
      reason:
        'The longest run is 11 description writes (the ceiling, then a halving search from 1,024 to one code unit), 10 lag statuses (probe.publication.lagSamples), and 3 comment writes (create, update, delete): 24. 32 covers it.',
    },
    effect:
      'At the cap the next write is not sent; that phase is inconclusive, and the comment is still deleted.',
    test: 'tests/probe-publication/run.test.ts > the register write cap covers the longest run',
  },
  // The response-size probe (scripts/probe-response-size), run by hand in a test repository the
  // user chooses (G1 Task 3, #564; committed with Task 10, #571).
  {
    id: 'probe.responseSize.fieldChars',
    value: 65_536,
    unit: 'count',
    protects:
      'Writes the PR body and commit message the watch reads carry at their platform maximum, so the probe measures the largest PR and run responses GitHub returns.',
    basis: {
      kind: 'safety',
      reason:
        "G1 Task 3's capture (#564): GitHub accepted a PR body of 65,536 characters and refused a 262,144-byte body with 422, and cut a run's head_commit.message to about 65,536 bytes even from a 4 MiB commit message. A longer field is not stored whole, so it cannot make a larger PR or run response.",
    },
    effect:
      "The probe's corpus command prints each character class this many characters long, for the PR bodies and commit messages prepared by hand.",
    test: 'tests/probe-response-size/core.test.ts > the corpus fields are fieldChars characters in every class',
  },
  {
    id: 'probe.responseSize.writeIntervalMs',
    value: 1_000,
    unit: 'milliseconds',
    protects:
      "Keeps the probe's comment creates and deletes under GitHub's secondary rate limits, so a run is not cut short or flagged as abuse.",
    basis: {
      kind: 'external',
      url: 'https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api#pause-between-mutative-requests',
      checked: '2026-12-19',
      platformValue: 1_000,
      margin:
        "none: GitHub's guidance is to wait at least one second between POST, PATCH, PUT, or DELETE requests, and the probe waits exactly that",
    },
    effect:
      'The probe waits this long before every comment create or delete after its first, and sends them one at a time.',
    test: 'tests/probe-response-size/run.test.ts > comment writes wait for the full pause between them',
  },
  // The batching equivalence probe (scripts/measure-batching), run by hand with the user's token.
  {
    id: 'probe.batching.maxRequests',
    value: 1_500,
    unit: 'count',
    protects:
      "Bounds the REST and GraphQL requests one probe run sends with the user's token, so a run cannot spend that token's hourly quota.",
    basis: {
      kind: 'external',
      url: 'https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api',
      checked: '2026-11-26',
      platformValue: 5_000,
      margin:
        "3,500 requests, 70% of the hour's quota: the probe runs with the user's personal token, whose 5,000 REST requests per hour every other tool using that token shares. Each GraphQL query is one request here and costs at least one point of the separate 5,000-point GraphQL user quota (https://docs.github.com/en/graphql/overview/rate-limits-and-query-limits-for-the-graphql-api, checked 2026-11-26), so that quota keeps the same margin. A workflow GITHUB_TOKEN (1,000 per hour per repository) is not a supported token for this probe.",
    },
    effect:
      'At the cap the next request is not sent; the probe stops, its report says the budget ran out and keeps every section it reached, and the verdict is incomplete.',
    test: 'tests/measure-batching/probe.test.ts > at the register request cap the next request is not sent and the report keeps what was measured',
  },
  {
    id: 'probe.batching.maxBatchTargets',
    value: 1_000,
    unit: 'count',
    protects:
      'Sets the largest versioned npm batch the probe sends, at the `affects` maximum GitHub documents, so the probe also tries one more to record what GitHub does above it.',
    basis: {
      kind: 'external',
      url: 'https://docs.github.com/en/rest/security-advisories/global-advisories',
      checked: '2026-11-26',
      platformValue: 1_000,
      margin:
        "none: GitHub's documented `affects` maximum bounds the sizes the probe measures, and the one batch above it records what GitHub does there. The proposed maximum the verification requires (S1 Batched Lookup Amendment) is the largest positive-last batch at or below this value whose first URL fits limit:advisory.batch.urlBytes; the URL cap, not this value, sets it on real targets",
    },
    effect:
      'Batch sizes halve down from this value to one as measurement, and the probe also sends one batch of this many plus one, which the verdict ignores. The batch at the proposed maximum (`maxFitTargets`) and every sweep batch hold at most this many, with a first URL within the URL cap; the proposed-maximum batch must complete for the verdict to.',
    test: 'tests/measure-batching/probe.test.ts > npm batches reach the register maximum and one more, and the sweep splits a larger group at the maximum',
  },
  {
    id: 'probe.batching.maxTagsPerQuery',
    value: 100,
    unit: 'count',
    protects:
      'Bounds the tag candidates in one GraphQL existence query the probe sends, so a query stays far below GraphQL node and size limits.',
    basis: {
      kind: 'safety',
      reason:
        "GitHub documents no alias, field, or query-size limit for GraphQL; its documented bounds are 500,000 nodes per call, a 10-second processing timeout, and per-hour and per-minute point limits (https://docs.github.com/en/graphql/overview/rate-limits-and-query-limits-for-the-graphql-api, checked 2026-11-26). Each candidate selects one repository, one ref, and its target, with no connection, so 100 candidates request a few hundred nodes, under a thousandth of the node limit, in one query of a few tens of KB. 100 is the top of the probe's measured sizes; the production value, limit:upstream.tagExistence.maxCandidatesPerQuery, was approved at the same size from this probe's cost and bytes (2026-11-26). A size GitHub rejects is recorded as an unanswered query, never as a disagreement.",
    },
    effect:
      'Agreement queries carry at most this many candidates each, and the cost sweep halves down from this value to one.',
    test: 'tests/measure-batching/probe.test.ts > tag queries carry at most the register maximum, and one more candidate starts a second query',
  },
  derived(
    'probe.batching.cursorRoomBytes',
    'bytes',
    ['packet.identityBytes'],
    (identity) => '&after='.length + 3 * identity,
    `The room the batching probe leaves under limit:advisory.batch.urlBytes when it fits a first URL, since the probe, unlike the reader, does not resplit a query whose continuation overflows (L11 exit D4(a)): the longest continuation the reader accepts adds the \`&after=\` key and a cursor of at most limit:packet.identityBytes bytes, each percent-encoded as at most 3, so 7 + 3 × 1,024 = 3,079 at the defaults. So every continuation the probe follows stays within the cap. It follows the identity cap. ${L11_EXIT_APPROVAL}: D4(a).`,
    {
      protects:
        "Keeps every continuation URL the batching probe sends within the approved URL cap, since the probe sends GitHub's cursor as it is and never resplits.",
      effect:
        'The probe fills a first URL to at most the URL cap less this room; a target that cannot fit alone is not batched by the probe.',
      test: 'tests/measure-batching/probe.test.ts > the sweep fits each first URL at the longest page size, leaving the probe cursor room',
    },
  ),
  ...allScaledShareEntries(),
] as const satisfies readonly LimitDefinition[];

export type LimitId = (typeof DEFINITIONS)[number]['id'];

/** The register at the defaults: what a run uses for every setting its config leaves unset. */
export const REGISTER = buildRegister(DEFINITIONS);

/** The register a run evaluates, with the definitions it was built from. */
export type RunLimits = Readonly<{
  definitions: readonly LimitDefinition[];
  register: ReadonlyMap<string, Limit>;
}>;

// Read back from REGISTER, so a register the heap probe's hooks rebuild (scripts/measure-heap)
// is the default run's in full.
const DEFAULT_RUN: RunLimits = Object.freeze({
  definitions: definitionsOf(REGISTER),
  register: REGISTER,
});
const RUN = new AsyncLocalStorage<RunLimits>();

/**
 * Runs `work` with the register built at the adopter's settings (SPEC-limit-register section 5,
 * L12, approved 2026-11-28, #384): every `limit()` read inside it, including from callbacks and
 * promises it starts, gives the run's value. Outside a run, reads give the defaults.
 */
export function withRunLimits<T>(run: RunLimits, work: () => T): T {
  return RUN.run(run, work);
}

/** The register and definitions of the current run, or the defaults outside one. */
export function runLimits(): RunLimits {
  return RUN.getStore() ?? DEFAULT_RUN;
}

/**
 * A value built from `limit()` reads, built once per run register: a run's limits are fixed while
 * it lasts, so the view is cached against the register it was built at.
 */
export function perRun<T>(build: () => T): () => T {
  const built = new WeakMap<ReadonlyMap<string, Limit>, T>();
  return () => {
    const { register } = runLimits();
    if (built.has(register)) return built.get(register) as T;
    const value = build();
    built.set(register, value);
    return value;
  };
}

/** The entry as the current run evaluates it: at the adopter's settings inside a run. */
export function limitEntry(id: LimitId): Limit {
  const entry = runLimits().register.get(id);
  if (entry === undefined) throw new Error(`unknown limit id: ${id}`);
  return entry;
}

/** The value the current run uses: the adopter's setting or what derives from it, else the default. */
export function limit(id: LimitId): number {
  return limitEntry(id).value;
}
