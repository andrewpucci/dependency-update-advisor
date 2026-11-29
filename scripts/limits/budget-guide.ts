import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type * as Format from '../../src/format.js';
import type * as Limits from '../../src/limits.js';

/**
 * docs/budget-guide.md, generated from the register (SPEC-limit-register phase 3; L12, #384).
 * `npm run limits:guide` writes it, and check:limits fails when the file differs from what the
 * register generates, so the guide cannot drift from the values the reviewer enforces.
 */

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const { BINARY_BYTES, DURATION_MS } = (await import(
  pathToFileURL(join(ROOT, 'src/format.ts')).href
)) as typeof Format;
type Limit = Limits.Limit;

export const GUIDE_FILE = 'docs/budget-guide.md';
const LIMITS_FIELD = 'limits';
/** The command that writes the guide, named in check:limits's drift problem. */
export const GUIDE_COMMAND = 'npm run limits:guide';

/* oxlint-disable no-magic-numbers, limits/no-literal-limit -- Markdown layout, not a limit */
/** markdownlint's MD013 line length, which .markdownlint.json keeps at its default. */
const LINE_WIDTH = 80;
/* oxlint-enable no-magic-numbers, limits/no-literal-limit */

/** Plain names for the `limits` groups; a group not listed here is shown by its key. */
const GROUP_TITLES: Readonly<Record<string, string>> = {
  evidence: 'Evidence time',
  githubRequests: 'GitHub requests',
  evidenceBytes: 'Evidence bytes',
  coverage: 'Coverage',
  analysis: 'Model analysis',
};

type Setting = Readonly<{ entry: Limit; field: string; group: string; name: string }>;

function settingsOf(register: ReadonlyMap<string, Limit>): Setting[] {
  return [...register.values()].flatMap((entry): Setting[] => {
    const field = entry.configurable?.setting;
    if (field === undefined || !field.startsWith(`${LIMITS_FIELD}.`)) return [];
    const [, group = '', name = ''] = field.split('.');
    return [{ entry, field, group, name }];
  });
}

const count = (value: number) => value.toLocaleString('en-US');

/** A value with its unit, and a whole binary size or duration beside it when there is one. */
function amount(value: number, unit: string): string {
  const plain = `${count(value)} ${value === 1 && unit !== 'count' ? unit.replace(/s$/, '') : unit}`;
  const whole = (size: number, name: string) =>
    value >= size && value % size === 0 ? ` (${count(value / size)} ${name})` : '';
  if (unit === 'count') return count(value);
  if (unit === 'bytes')
    return plain + (whole(BINARY_BYTES.MiB, 'MiB') || whole(BINARY_BYTES.KiB, 'KiB'));
  if (unit === 'milliseconds') {
    const minutes = value / DURATION_MS.minute;
    if (Number.isInteger(minutes))
      return `${plain} (${count(minutes)} minute${minutes === 1 ? '' : 's'})`;
    return plain + whole(DURATION_MS.second, 'seconds');
  }
  return plain;
}

/** Text that would start a Markdown block if a wrapped line began with it. */
const BLOCK_START = /^(?:\d+[.)]|[-+*>#=]|\|)/;

/**
 * Wraps prose to the markdownlint line length. A word that would open a block (a list marker or
 * heading) is never put first on a continuation line, so the formatter leaves the text as it is.
 */
function wrap(text: string, first = '', rest = first): string[] {
  const lines: string[] = [];
  let line: string[] = [];
  let prefix = first;
  const width = (words: readonly string[]) => prefix.length + words.join(' ').length;
  for (const word of text.split(/\s+/).filter(Boolean)) {
    if (line.length > 0 && width([...line, word]) > LINE_WIDTH) {
      const carried: string[] = [];
      while (line.length > 1 && BLOCK_START.test(carried[0] ?? word)) carried.unshift(line.pop()!);
      lines.push(prefix + line.join(' '));
      prefix = rest;
      line = carried;
    }
    line.push(word);
  }
  if (line.length > 0) lines.push(prefix + line.join(' '));
  return lines;
}

const bullet = (text: string) => wrap(text, '- ', '  ');
const cite = (id: string) => `\`limit:${id}\``;

/** The settings that share each joint maximum, in register order. */
function jointGroups(settings: readonly Setting[]): Map<string, Setting[]> {
  const groups = new Map<string, Setting[]>();
  for (const setting of settings) {
    const bound = setting.entry.configurable;
    if (bound?.joint !== true) continue;
    groups.set(bound.maximum, [...(groups.get(bound.maximum) ?? []), setting]);
  }
  return groups;
}

const anchor = (title: string) =>
  `#${title
    .toLowerCase()
    .replace(/[^a-z0-9 -]/g, '')
    .replace(/ /g, '-')}`;
const JOINT_TITLE = 'Joint maximums';

/**
 * A setting another one must follow, stated beside it: the change setting admits more units than
 * the default call cap analyses (L11 exit D1(b) review, N4).
 */
const FOLLOWS: Readonly<Record<string, (value: (id: string) => number) => string>> = {
  'packet.changes': (value) =>
    `Raising it needs ${cite('analysis.maxCalls')} (\`limits.analysis.maxCalls\`) raised too. A call analyses at most ${cite('analysis.maxUnits')} units (${value('analysis.maxUnits')} at the defaults), so the default ${value('analysis.maxCalls')} calls analyse about ${value('analysis.maxUnits') * value('analysis.maxCalls')} units; a review with more units leaves the rest without a model assessment.`,
};

function settingSection(
  setting: Setting,
  register: ReadonlyMap<string, Limit>,
  maximumAt: (id: string) => number,
): string[] {
  const { entry, field } = setting;
  const bound = entry.configurable!;
  const value = (id: string) => register.get(id)?.value ?? Number.NaN;
  const highest = maximumAt(entry.id);
  const minimum =
    bound.minimum === undefined
      ? '1.'
      : `${cite(bound.minimum)}, which is ${amount(value(bound.minimum), entry.unit)} at the defaults.`;
  const largest = `${amount(highest, entry.unit)} with every other setting at its default`;
  const maximum =
    bound.joint === true
      ? `${cite(bound.maximum)}, shared with other settings (see [${JOINT_TITLE}](${anchor(JOINT_TITLE)})): ${largest}.`
      : value(bound.maximum) === highest
        ? `${cite(bound.maximum)}: ${largest}.`
        : `${cite(bound.maximum)}, which is ${amount(value(bound.maximum), entry.unit)} at the defaults. Another bound, a joint maximum or the packet floor, is reached first: ${largest}.`;
  return [
    `### \`${field}\``,
    '',
    ...bullet(`Register entry: ${cite(entry.id)}.`),
    ...bullet(
      bound.followsMaximum === true
        ? `Default: ${amount(entry.value, entry.unit)} at the defaults. Left out, it follows its maximum at your settings, so a setting that lowers the maximum lowers it too.`
        : `Default: ${amount(entry.value, entry.unit)}.`,
    ),
    ...bullet(`Minimum: ${minimum}`),
    ...bullet(`Maximum: ${maximum}`),
    ...bullet(`What happens when the review reaches it: ${entry.effect}`),
    ...(FOLLOWS[entry.id] === undefined ? [] : bullet(FOLLOWS[entry.id]!(value))),
    '',
  ];
}

const INTRO = [
  'This guide lists the review budget settings an adopter can change. Each one',
  'is a field under `limits` in `.github/dependabot-review.json`. A field you',
  'leave out uses the default shown here, and follows that default if a later',
  'release changes it. A field you set keeps your value.',
  '',
  'The register in `src/limits.ts` holds every default and bound, and this page',
  'is generated from it (`npm run limits:guide`). `npm run check:limits` fails',
  'when the two differ.',
  '',
  '## How the settings are checked',
  '',
  '- Every field is a whole number, at least 1.',
  '- The review never goes past a setting. When it reaches one, it stops that',
  '  work as the setting says below, and keeps the results it already has.',
  '- The bounds are worked out at your settings, not at the defaults. Lowering',
  '  one setting can lower the bound of another, so a default you left unset can',
  '  become invalid. Set both fields in that case.',
  '- Settings that share a joint maximum must sum to no more than it.',
  `- Every combination must leave the packet cap (${cite('packet.bytes')}) at`,
  `  or above its floor (${cite('packet.floorBytes')}).`,
  '- No derived value may become zero or negative at your settings.',
  '- A config that breaks any bound fails with category `limits`. The error',
  '  names the `field`, the broken register entry as `bound`, and the other',
  '  settings that share it as `with`; an unset one is marked `(default)`. It',
  '  never repeats your value. Nothing is clamped: the review does not run with',
  '  a changed value.',
  '- The reviewer sizes its heap before it reads your config, at the defaults',
  `  (${cite('runner.relaunchHeapBytes')}). Lowering a setting never gives the`,
  '  review more heap than that.',
  '- Settings do not apply to the reads that load the config file itself.',
  '',
];

/** The guide the register generates. `maximumAt` is the setting's hard maximum at the defaults. */
export function budgetGuide(
  register: ReadonlyMap<string, Limit>,
  maximumAt: (id: string) => number,
): string {
  const settings = settingsOf(register);
  const groups = new Map<string, Setting[]>();
  for (const setting of settings)
    groups.set(setting.group, [...(groups.get(setting.group) ?? []), setting]);
  const sections = [...groups].flatMap(([group, members]) => [
    `## ${GROUP_TITLES[group] ?? group}`,
    '',
    ...members.flatMap((setting) => settingSection(setting, register, maximumAt)),
  ]);
  const joint = [...jointGroups(settings)].flatMap(([maximum, members]) => [
    ...wrap(
      `${cite(maximum)}, ${amount(register.get(maximum)?.value ?? Number.NaN, members[0]!.entry.unit)} at the defaults, bounds the sum of:`,
    ),
    '',
    ...members.flatMap((member) => bullet(`\`${member.field}\``)),
    '',
  ]);
  return ['# Budget guide', '', ...INTRO, ...sections, `## ${JOINT_TITLE}`, '', ...joint]
    .join('\n')
    .replace(/\n+$/, '\n');
}

/** The drift problem when the guide on disk is not what the register generates. */
export function guideProblems(expected: string, actual: string | null): string[] {
  if (actual === null) return [`${GUIDE_FILE}: missing; run ${GUIDE_COMMAND}`];
  return actual === expected
    ? []
    : [`${GUIDE_FILE}: differs from the register; run ${GUIDE_COMMAND}`];
}

/** The guide for the repository's register, read by path as check:limits reads it. */
export async function registerGuide(): Promise<string> {
  const { REGISTER, hardMaximum } = (await import(
    pathToFileURL(join(ROOT, 'src/limits.ts')).href
  )) as typeof Limits;
  return budgetGuide(REGISTER, (id) => hardMaximum(REGISTER, id));
}

export function readGuide(): string | null {
  try {
    return readFileSync(join(ROOT, GUIDE_FILE), 'utf8');
  } catch {
    return null;
  }
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  writeFileSync(join(ROOT, GUIDE_FILE), await registerGuide());
}
