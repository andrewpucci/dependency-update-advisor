import type { Limit, LimitDefinition } from '../limits.js';

/**
 * The derived entries a demand run keeps at their production value; see scaledDefinitions. The
 * config cap copies the blob one response carries, and the session file cap is the blob one
 * response carries (#467); a scaled response cap would lift both, but they are parse bounds, not
 * read budgets, so the files a run parses stay the ones production parses (L11, item 9 review
 * follow-up), and the uv and npm file caps that copy the session cap stay with it.
 */
const HELD = new Set(['packet.bytes', 'config.maxBytes', 'w2.session.maxFileBytes']);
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
): LimitDefinition[] {
  if (!Number.isSafeInteger(factor) || factor < 1)
    throw new Error(`measurement scale must be a positive integer, got ${factor}`);
  return [...register.values()].map(({ value, ...entry }) => {
    // The packet cap is held at its production value: it is the runner heap left beside the
    // retained evidence, which a scaled read budget would spend, and a demand run measures reads,
    // not heap, so it must still admit every packet production admits.
    if (HELD.has(entry.id) && entry.basis.kind === 'derived')
      return { ...entry, basis: { ...entry.basis, inputs: [], formula: () => value } };
    // A built register carries each derived entry's resolved value; a definition must not.
    if (entry.basis.kind === 'derived') return entry;
    const scaled = isReadBudget({ ...entry, value }) ? times(value, factor) : value;
    // An adopter setting's default is its value, so the two scale together.
    const setting = entry.configurable && { ...entry.configurable, default: scaled };
    return { ...entry, value: scaled, ...(setting && { configurable: setting }) };
  });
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
  build: (
    definitions: readonly LimitDefinition[],
    settings: ReadonlyMap<string, number>,
  ) => ReadonlyMap<string, Limit>,
): CheckSettings {
  return (definitions, settings) => ({
    register: build(definitions, settings),
    problems: check(production, settings).problems,
  });
}
