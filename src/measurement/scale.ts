import type { Limit, LimitDefinition } from '../limits.js';

/**
 * The derived entries a demand run keeps at their production value; see scaledDefinitions. The
 * config cap copies the blob one response carries, and the session file cap is the blob one
 * response carries (#467); a scaled response cap would lift both, but they are parse bounds, not
 * read budgets, so the files a run parses stay the ones production parses (L11, item 9 review
 * follow-up), and the uv and npm file caps that copy the session cap stay with it.
 */
// The job budget is held too: it is the job timeout less the app-token step's timeout, and that
// step's timeout is derived from the GitHub request timeout, which a scaled response cap lengthens;
// a demand run measures reads, not the job's time (SPEC-limit-register, Job Timeout Input
// Amendment J2, #385).
const HELD = new Set(['packet.bytes', 'config.maxBytes', 'w2.session.maxFileBytes', 'job.budget']);
const SCALED_RESEARCH = new Set(['research.maxJsonEntries']);
/** Scaled-share bases and rates, so a share lifts with its ceiling and the run sees uncut demand. */
const SHARE_PREFIXES = ['research.share.', 'collection.share.'];

/**
 * The hand-set read budget a demand measurement lifts: every evidence share and envelope value,
 * every scaled-share base and rate, and the research JSON entry cap. The research attempt cap is
 * derived from limit:packet.changes and the tag candidate setting (L11, item 5), so it needs no
 * lift: no run can record more. The entry cap stopped upstream on every real uv change measured
 * for #462, so a run shows that demand while production keeps the register value. Derived entries are left for `buildRegister`
 * to recompute, so totals and copies of these values scale with them: the retained-byte cap
 * follows the research cache total (#467), and the advisory and upstream byte ceilings follow the
 * evidence deadline. A ceiling derived only from `packet.changes` stays unscaled, since no change
 * can need more. The PyPI metadata request ceiling, two reads per change (#467), and the npm
 * publish-time and registry policy ceilings, two reads per change (L11, #383), are such ceilings.
 */
export function isReadBudget(entry: Limit): boolean {
  if (entry.basis.kind === 'derived') return false;
  return (
    entry.id.startsWith('evidence.') ||
    SHARE_PREFIXES.some((prefix) => entry.id.startsWith(prefix)) ||
    SCALED_RESEARCH.has(entry.id)
  );
}

/**
 * `value × factor` on the value's decimal digits, so a rate such as 0.1 × 3 is 0.3 rather than
 * 0.30000000000000004. A value written in exponent form is multiplied directly.
 */
function times(value: number, factor: number): number {
  const written = String(value);
  if (!/^\d+(?:\.\d+)?$/u.test(written)) return value * factor;
  const [whole, fraction = ''] = written.split('.');
  return Number(`${BigInt(whole + fraction) * BigInt(factor)}e-${fraction.length}`);
}

/**
 * The register's definitions with the read budget multiplied by `factor`, ready for
 * `buildRegister`. Measuring at a factor large enough that no stage stops on budget shows the
 * demand the current shares cut off.
 */
export function scaledDefinitions(
  register: ReadonlyMap<string, Limit>,
  factor: number,
  build: BuildRegister,
  explicit: ReadonlySet<string> = new Set(),
): LimitDefinition[] {
  return scaledWithClamps(register, factor, build, explicit).definitions;
}

/**
 * A measurement-only clamp (#480): a pinned setting that follows its maximum in production, set
 * to `scaled` but held at the run's `value` of that maximum, which grew by less than the factor.
 * Adopter config parsing never clamps; only demand-run tooling does, and it records each clamp.
 */
export type MeasuredClamp = { id: string; scaled: number; value: number; maximum: string };

function scaledWithClamps(
  register: ReadonlyMap<string, Limit>,
  factor: number,
  build: BuildRegister,
  explicit: ReadonlySet<string>,
): { definitions: LimitDefinition[]; clamped: MeasuredClamp[] } {
  if (!Number.isSafeInteger(factor) || factor < 1)
    throw new Error(`measurement scale must be a positive integer, got ${factor}`);
  const definitions = [...register.values()].map(({ value, ...entry }): LimitDefinition => {
    // The packet cap is held at its production value: it is the runner heap left beside the
    // retained evidence, which a scaled read budget would spend, and a demand run measures reads,
    // not heap, so it must still admit every packet production admits.
    if (HELD.has(entry.id) && entry.basis.kind === 'derived')
      return { ...entry, basis: { ...entry.basis, inputs: [], formula: () => value } };
    // A built register carries each derived entry's resolved value; a definition must not.
    if (entry.basis.kind === 'derived') return entry;
    const scaled = isReadBudget({ ...entry, value }) ? times(value, factor) : value;
    // An adopter setting's default is its value, so the two scale together. A setting that follows
    // its maximum (#480) and was left unset keeps following it, so it takes its maximum at the
    // scaled register: a share scaled by the factor could pass a maximum that grows by less (the
    // work cap grows slower than the deadline). A measured setting (`explicit`), or one below its
    // maximum, is fixed at its value, scaled as any other, and then held at most at its scaled
    // maximum (`clampPinned`).
    const follows =
      entry.configurable?.followsMaximum === true &&
      !explicit.has(entry.id) &&
      value === register.get(entry.configurable.maximum)?.value;
    const { followsMaximum: _follows, ...bound } = entry.configurable ?? {
      setting: '',
      maximum: '',
    };
    const setting = entry.configurable && {
      ...(follows ? entry.configurable : bound),
      default: scaled,
    };
    return { ...entry, value: scaled, ...(setting && { configurable: setting }) };
  });
  return clampPinned(relistFollowing(definitions, build), followingIds(register.values()), build);
}

/**
 * The definitions with each pinned setting that follows its maximum in production held at that
 * maximum in the scaled register when its scaled value passes it, and the clamps made.
 */
function clampPinned(
  definitions: LimitDefinition[],
  following: ReadonlySet<string>,
  build: BuildRegister,
): { definitions: LimitDefinition[]; clamped: MeasuredClamp[] } {
  if (following.size === 0) return { definitions, clamped: [] };
  // Setting each following id explicitly is safe for the reason relistFollowing gives.
  const register = build(definitions, new Map([...following].map((id) => [id, 1])));
  const clamped: MeasuredClamp[] = [];
  const held = definitions.map((entry): LimitDefinition => {
    const maximum = entry.configurable?.maximum;
    if (!following.has(entry.id) || maximum === undefined || entry.value === undefined)
      return entry;
    const value = register.get(maximum)?.value ?? Number.NaN;
    if (entry.configurable?.followsMaximum === true || entry.value <= value) return entry;
    clamped.push({ id: entry.id, scaled: entry.value, value, maximum });
    return { ...entry, value, configurable: { ...entry.configurable!, default: value } };
  });
  return { definitions: held, clamped };
}

/**
 * The definitions with each setting that follows its maximum listing that maximum at their
 * defaults, as buildRegister requires: the maximums resolve with those settings given explicitly,
 * which skips the listing check.
 */
function relistFollowing(definitions: LimitDefinition[], build: BuildRegister): LimitDefinition[] {
  const following = definitions.filter((entry) => entry.configurable?.followsMaximum === true);
  if (following.length === 0) return definitions;
  // Giving each following setting an explicit value (1) only to read its maximum is safe: the
  // register's cycle check (derivedGraph adds the setting -> maximum edge) forbids a maximum that
  // depends on its own following setting, so the placeholder cannot reach the value read here.
  const register = build(definitions, new Map(following.map((entry) => [entry.id, 1])));
  return definitions.map((entry): LimitDefinition => {
    if (entry.configurable?.followsMaximum !== true) return entry;
    const value = register.get(entry.configurable.maximum)?.value ?? Number.NaN;
    return { ...entry, value, configurable: { ...entry.configurable, default: value } };
  });
}

/**
 * Each setting that follows its maximum in production (#480, `following`) whose value passes that
 * maximum in a measured register. A scaled run passes the heap and quota maxima by design (see
 * measuredSettingsCheck), but this maximum is the work cap the share is sized from, scaled with
 * the run, so a value above it is a share the reader can never spend: measured runs hold it at
 * the maximum and record the clamp (MeasuredClamp).
 */
export function aboveScaledMaximum(
  register: ReadonlyMap<string, Limit>,
  following: ReadonlySet<string>,
): { id: string; value: number; maximum: string; maximumValue: number }[] {
  return [...following].flatMap((id) => {
    const entry = register.get(id);
    const maximum = entry?.configurable?.maximum;
    if (entry === undefined || maximum === undefined) return [];
    const maximumValue = register.get(maximum)?.value ?? Number.NaN;
    return entry.value > maximumValue ? [{ id, value: entry.value, maximum, maximumValue }] : [];
  });
}

/** The settings of these definitions or entries that follow their maximum. */
function followingIds(
  definitions: Iterable<Pick<LimitDefinition, 'id' | 'configurable'>>,
): Set<string> {
  return new Set(
    [...definitions]
      .filter((entry) => entry.configurable?.followsMaximum === true)
      .map((e) => e.id),
  );
}

type CheckSettings = (
  definitions: readonly LimitDefinition[],
  settings: ReadonlyMap<string, number>,
) => Readonly<{ register: ReadonlyMap<string, Limit>; problems: readonly unknown[] }>;

/**
 * The settings check a demand run uses: the adopter's settings are held to the production bounds,
 * and the run gets the register built from the scaled definitions at those settings. A scaled read
 * budget exceeds the production bounds by design (the shares pass the GitHub token quota, the
 * response cap passes the heap that holds it, the deadline passes the job window), so checking the
 * scaled register would reject the defaults themselves; the run still refuses every config
 * production refuses, and measures the demand the production shares cut off.
 */
export function measuredSettingsCheck(
  check: CheckSettings,
  production: readonly LimitDefinition[],
  build: BuildRegister,
  applied: ReadonlyMap<string, number> = new Map(),
  onClamp: (clamped: readonly MeasuredClamp[]) => void = () => {},
): CheckSettings {
  // The measured settings stand in the adopter's config (see measuredLimits), so a config the run
  // reads is checked with them, and its own settings take their place where both set one.
  const following = followingIds(production);
  return (definitions, settings) => {
    const problems = check(production, new Map([...applied, ...settings])).problems;
    let register = build(definitions, settings);
    // A config whose own settings lower a following share's maximum (a shorter deadline lowers
    // the work cap) below the run's pinned, scaled share: the run holds the share at that maximum
    // and records it, measurement only, never throwing past the config result. A share the config
    // sets itself is left to the production check above, which never clamps.
    const clamped = aboveScaledMaximum(register, following)
      .filter(({ id }) => !settings.has(id))
      .map(({ id, value, maximum, maximumValue }) => ({
        id,
        scaled: value,
        value: maximumValue,
        maximum,
      }));
    if (clamped.length > 0)
      register = build(
        definitions,
        new Map([...settings, ...clamped.map(({ id, value }): [string, number] => [id, value])]),
      );
    onClamp(clamped);
    return { register, problems };
  };
}

type BuildRegister = (
  definitions: readonly LimitDefinition[],
  settings: ReadonlyMap<string, number>,
) => ReadonlyMap<string, Limit>;

/**
 * MEASURE_SETTINGS: a JSON object from adopter setting fields, as `.github/dependabot-review.json`
 * names them (`limits.<group>.<name>`), to values, as register ids to values. Unset or empty sets
 * none. A field the register does not hold, or a value that is not a safe integer of at least 1, is
 * refused, as the config parser refuses it; the bounds are checked by `measuredLimits`.
 */
export function parseMeasureSettings(
  text: string | undefined,
  register: ReadonlyMap<string, Limit>,
): Map<string, number> {
  const settings = new Map<string, number>();
  if (text === undefined || text.trim() === '') return settings;
  const parsed: unknown = JSON.parse(text);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
    throw new Error('MEASURE_SETTINGS must hold a JSON object of adopter settings');
  const ids = new Map(
    [...register.values()].flatMap((entry): [string, string][] =>
      entry.configurable?.setting.startsWith('limits.') === true
        ? [[entry.configurable.setting, entry.id]]
        : [],
    ),
  );
  for (const [field, value] of Object.entries(parsed)) {
    const id = ids.get(field);
    if (id === undefined) throw new Error(`MEASURE_SETTINGS: ${field} is not an adopter setting`);
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1)
      throw new Error(`MEASURE_SETTINGS: ${field} must be a safe integer of at least 1`);
    settings.set(id, value);
  }
  return settings;
}

/** Each measurement clamp by config field, as a report records them: the scaled and held values. */
export function clampsByField(
  clamped: readonly MeasuredClamp[],
  register: ReadonlyMap<string, Limit>,
): Record<string, { scaled: number; value: number }> {
  return Object.fromEntries(
    clamped
      .map(({ id, scaled, value }): [string, { scaled: number; value: number }] => [
        register.get(id)?.configurable?.setting ?? id,
        { scaled, value },
      ])
      .sort(([a], [b]) => a.localeCompare(b)),
  );
}

/** The settings by config field, sorted, as a report records them. */
export function settingsByField(
  settings: ReadonlyMap<string, number>,
  register: ReadonlyMap<string, Limit>,
): Record<string, number> {
  return Object.fromEntries(
    [...settings]
      .map(([id, value]): [string, number] => [
        register.get(id)?.configurable?.setting ?? id,
        value,
      ])
      .sort(([a], [b]) => a.localeCompare(b)),
  );
}

/**
 * The value `register` gives each of `ids`, by config field: what a run used for the settings
 * asked for and the ones its config set, a read-budget setting at its scaled run value.
 */
export function effectiveSettings(
  ids: Iterable<string>,
  register: ReadonlyMap<string, Limit>,
): Record<string, number> {
  const values = [...new Set(ids)].map((id): [string, number] => [
    id,
    register.get(id)?.value ?? Number.NaN,
  ]);
  return settingsByField(new Map(values), register);
}

/**
 * The definitions and register a demand run uses at the measured settings: the production
 * register is built at the settings as if the adopter's config set them, refused when it breaks a
 * production bound, and then scaled by `factor` (`scaledDefinitions`). So a held entry keeps the
 * production value at those settings (the packet cap falls as limit:packet.changes rises), a
 * setting that is a read budget scales as its default does, and a run at no settings is the
 * scaled defaults.
 */
export function measuredLimits(
  production: readonly LimitDefinition[],
  factor: number,
  applied: ReadonlyMap<string, number>,
  check: CheckSettings,
  build: BuildRegister,
): Readonly<{
  definitions: LimitDefinition[];
  register: ReadonlyMap<string, Limit>;
  clamped: MeasuredClamp[];
}> {
  const { register: atSettings, problems } = check(production, applied);
  if (problems.length > 0)
    throw new Error(
      `MEASURE_SETTINGS breaks a production bound: ${JSON.stringify(problems, null, 1)}`,
    );
  const { definitions, clamped } = scaledWithClamps(
    atSettings,
    factor,
    build,
    new Set(applied.keys()),
  );
  return { definitions, register: build(definitions, new Map()), clamped };
}
