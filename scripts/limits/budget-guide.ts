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
const { BINARY_BYTES, DURATION_MS, RUNTIME_INVALID_LINES } = (await import(
  pathToFileURL(join(ROOT, 'src/format.ts')).href
)) as typeof Format;
const { WORKFLOW_INPUT_SETTING_PREFIX, dependents, sharedSettings } = (await import(
  pathToFileURL(join(ROOT, 'src/limits.ts')).href
)) as typeof Limits;
type Limit = Limits.Limit;

export const GUIDE_FILE = 'docs/budget-guide.md';
const LIMITS_FIELD = 'limits';
/** The group of the workflow input, printed after the `limits` groups. */
const INPUT_GROUP = 'input';
/**
 * The one workflow input the guide has rules for: the job timeout (the same id as JOB_TIMEOUT_ID
 * in src/budget.ts, which plain node can't load here). Its floor line, rules and links are its own,
 * so another input fails generation until the guide is given rules for it (code review of #506).
 */
const INPUT_ENTRY_ID = 'workflow.dependabotReview.review.timeoutMinutes';
/** The register entry that floors the job timeout input; LimitSetting names no floor, so the guide does. */
const INPUT_FLOOR_ID = 'job.timeoutFloorMinutes';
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
  [INPUT_GROUP]: 'Workflow input',
};

const REGISTER_LABEL = 'Register entry';
const DEFAULT_LABEL = 'Default';
const FLOOR_LABEL = 'Floor';
const MINIMUM_LABEL = 'Minimum';
const MAXIMUM_LABEL = 'Maximum';
const TRADEOFF_LABEL = 'Why change it';
const EFFECT_LABEL = 'What happens when the review reaches it';
const BOUNDS_DERIVE_LABEL = 'Settings whose bounds derive from it';
const MINIMUM_DERIVES_LABEL = 'Fields its minimum derives from';
const DERIVED_LABEL = 'Derived from the job timeout';

/** The bullet labels each `limits` setting section writes, in order; the guide test reads them back. */
export const SETTING_LABELS = [
  REGISTER_LABEL,
  DEFAULT_LABEL,
  MINIMUM_LABEL,
  MAXIMUM_LABEL,
  TRADEOFF_LABEL,
  EFFECT_LABEL,
] as const;

/** The labels of a setting section whose bounds or minimum derive from the input: the link line follows Maximum. */
export const LINKED_SETTING_LABELS = [
  REGISTER_LABEL,
  DEFAULT_LABEL,
  MINIMUM_LABEL,
  MAXIMUM_LABEL,
  DERIVED_LABEL,
  TRADEOFF_LABEL,
  EFFECT_LABEL,
] as const;

/** The bullet labels the workflow input's section writes, in order: SETTING_LABELS plus the floor and the two link lines. */
export const INPUT_LABELS = [
  REGISTER_LABEL,
  DEFAULT_LABEL,
  FLOOR_LABEL,
  MINIMUM_LABEL,
  MAXIMUM_LABEL,
  BOUNDS_DERIVE_LABEL,
  MINIMUM_DERIVES_LABEL,
  TRADEOFF_LABEL,
  EFFECT_LABEL,
] as const;

/**
 * Rules a `limits` group states once, before its sections, so each setting's tradeoff need not
 * repeat them (better-documents review of the L14 tradeoff strings).
 */
const GROUP_RULES: Readonly<Record<string, readonly string[]>> = {
  githubRequests: [
    'Each of these caps the GitHub requests one reader makes with your `GITHUB_TOKEN`. They share `limit:github.token.requestCapMax` (see [Joint maximums](#joint-maximums)), so raising one can mean lowering another.',
  ],
  evidenceBytes: [
    "Each of these caps how much evidence one reader reads or keeps. Unless its section says otherwise, that evidence sits in the runner's memory, and memory the readers leave unused raises the review packet's cap, `limit:packet.bytes`, so a large PR keeps more of its optional evidence.",
    'Settings listed together under [Joint maximums](#joint-maximums) share one maximum, so raising one can mean lowering another.',
  ],
};

/** The rules the "Workflow input" group states, printed as a list before its section. */
export const INPUT_RULES: readonly string[] = [
  "The input is `job_timeout_minutes`, set under `with:` in the caller's job that uses the reusable workflow, not in `.github/dependabot-review.json`. It works with or without a config file.",
  'Its value must be at or above the larger of two lower bounds: the floor, which holds at any settings, and the minimum, which is worked out at your settings.',
  "The workflow declares the input as a number, so GitHub handles a value that is not one. The workflow passes it to the action as `job-timeout-minutes`, and the action's messages use that name.",
  `A fraction, or a number above the maximum or below the floor, stops the job before any read. The action writes \`${RUNTIME_INVALID_LINES.jobTimeout}\` when the input is the only invalid runtime input, and otherwise \`${RUNTIME_INVALID_LINES.runtime}\`.`,
  'A value below the minimum fails the review config with category `limits`, naming the input. A low input fails on the input, never on a `limits` field left unset.',
  "The reads that load the config file run within the input's job time, unlike the `limits` fields, which do not apply to those reads.",
];

type Setting = Readonly<{
  entry: Limit;
  field: string;
  group: string;
  /** The adopter's name for the setting: the field path, or the input's name. */
  heading: string;
}>;

function settingsOf(register: ReadonlyMap<string, Limit>): Setting[] {
  return [...register.values()].flatMap((entry): Setting[] => {
    const field = entry.configurable?.setting;
    if (field === undefined) return [];
    if (field.startsWith(WORKFLOW_INPUT_SETTING_PREFIX)) {
      if (entry.id !== INPUT_ENTRY_ID)
        throw new Error(
          `${field}: the guide has rules only for the job timeout input; give it rules for this input first`,
        );
      return [
        {
          entry,
          field,
          group: INPUT_GROUP,
          heading: field.slice(WORKFLOW_INPUT_SETTING_PREFIX.length),
        },
      ];
    }
    if (!field.startsWith(`${LIMITS_FIELD}.`)) return [];
    const [, group = ''] = field.split('.');
    return [{ entry, field, group, heading: field }];
  });
}

/**
 * The adopter settings whose bounds derive from the workflow input, and the limits fields its
 * minimum derives from, each in register order (SPEC-limit-register G2). A bound derives from the
 * input directly or through other derived entries, so the walk is `dependents`; the minimum's
 * sources are `sharedSettings`. The guide names both lists and says nothing of which way a bound moves.
 */
type InputLinks = Readonly<{ input: string; bounds: readonly Limit[]; minimum: readonly Limit[] }>;

function inputLinks(
  register: ReadonlyMap<string, Limit>,
  settings: readonly Setting[],
): InputLinks {
  const input = settings.find((setting) => setting.group === INPUT_GROUP);
  if (input === undefined) return { input: '', bounds: [], minimum: [] };
  const fields = settings.filter((setting) => setting.group !== INPUT_GROUP).map((s) => s.entry);
  const reached = new Set([input.entry.id, ...dependents(register, input.entry.id)]);
  const minimumId = input.entry.configurable!.minimum;
  const shared = new Set<string>(
    minimumId === undefined ? [] : sharedSettings(register, minimumId),
  );
  return {
    input: input.heading,
    bounds: fields.filter((entry) => {
      const { maximum, minimum } = entry.configurable!;
      return reached.has(maximum) || (minimum !== undefined && reached.has(minimum));
    }),
    minimum: fields.filter((entry) => shared.has(entry.id)),
  };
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

/**
 * Register prose as the guide prints it: each `limit:<id>` citation, `limits.*` path and workflow
 * input name becomes a code span, as the guide's own citations are, so adopters can spot and copy
 * them (code review of #506). Text already in a code span is left alone.
 */
function asCode(text: string, inputs: readonly string[]): string {
  const names = inputs.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  const pattern = new RegExp(
    `(?<![\\w\`.-])(?:limit:[A-Za-z]\\w*(?:\\.\\w+)+|limits\\.\\w+(?:\\.\\w+)*${names === '' ? '' : `|${names}`})(?![\\w\`-])`,
    'g',
  );
  return text.replace(pattern, (name) => `\`${name}\``);
}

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

const codeList = (names: readonly string[]) =>
  names.length === 0 ? 'none.' : `${names.map((name) => `\`${name}\``).join(', ')}.`;

/** The link bullets after Maximum: the input lists its two groups, and a linked setting names the link. */
function linkBullets(setting: Setting, links: InputLinks): string[] {
  if (setting.group === INPUT_GROUP)
    return [
      ...bullet(
        `${BOUNDS_DERIVE_LABEL}: ${codeList(links.bounds.map((entry) => entry.configurable!.setting))}`,
      ),
      ...bullet(
        `${MINIMUM_DERIVES_LABEL}: ${codeList(links.minimum.map((entry) => entry.configurable!.setting))}`,
      ),
    ];
  const id = setting.entry.id;
  const inBounds = links.bounds.some((entry) => entry.id === id);
  const inMinimum = links.minimum.some((entry) => entry.id === id);
  if (!inBounds && !inMinimum) return [];
  const name = `\`${links.input}\``;
  const clauses = [
    inBounds ? `its bounds derive from ${name}` : '',
    inMinimum ? `${name}'s minimum derives from it` : '',
  ].filter(Boolean);
  return bullet(`${DERIVED_LABEL}: ${clauses.join(', and ')}.`);
}

function settingSection(
  setting: Setting,
  register: ReadonlyMap<string, Limit>,
  maximumAt: (id: string) => number,
  links: InputLinks,
): string[] {
  const { entry, field, group, heading } = setting;
  const bound = entry.configurable!;
  const value = (id: string) => register.get(id)?.value ?? Number.NaN;
  const isInput = group === INPUT_GROUP;
  const inputs = links.input === '' ? [] : [links.input];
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
  if (bound.tradeoff === undefined)
    throw new Error(`${field}: an adopter setting has no tradeoff to print`);
  // The floor is named here, not on LimitSetting: the input's section is the only one that prints it.
  const floorUnit = register.get(INPUT_FLOOR_ID)?.unit ?? entry.unit;
  const floor = isInput
    ? bullet(
        `${FLOOR_LABEL}: ${cite(INPUT_FLOOR_ID)}, which is ${amount(value(INPUT_FLOOR_ID), floorUnit)} at the defaults; it holds at any settings.`,
      )
    : [];
  return [
    `### \`${heading}\``,
    '',
    ...bullet(`${REGISTER_LABEL}: ${cite(entry.id)}.`),
    ...bullet(
      bound.followsMaximum === true
        ? `${DEFAULT_LABEL}: ${amount(entry.value, entry.unit)} at the defaults. Left out, it follows its maximum at your settings, so a setting that lowers the maximum lowers it too.`
        : `${DEFAULT_LABEL}: ${amount(entry.value, entry.unit)}.`,
    ),
    ...floor,
    ...bullet(`${MINIMUM_LABEL}: ${minimum}`),
    ...bullet(`${MAXIMUM_LABEL}: ${maximum}`),
    ...linkBullets(setting, links),
    ...bullet(`${TRADEOFF_LABEL}: ${asCode(bound.tradeoff, inputs)}`),
    ...bullet(`${EFFECT_LABEL}: ${asCode(entry.effect, inputs)}`),
    '',
  ];
}

const INTRO = [
  'This guide lists the review budget settings an adopter can change. They live',
  'in two places: the fields under `limits` in `.github/dependabot-review.json`,',
  'and the reusable workflow input `job_timeout_minutes`, which the calling',
  'workflow sets (see [Workflow input](#workflow-input)).',
  '',
  'The published [schemas/review-config-v1.json](../schemas/review-config-v1.json)',
  'gives the field names and types. The register in',
  '[src/limits.ts](../src/limits.ts) holds every default and bound.',
  'Each entry gives its basis. This page is generated from the register',
  '(`npm run limits:guide`). `npm run check:limits` fails when the two differ.',
  '',
  'A `limits` field you leave out uses the default shown here, and follows that',
  'default if a later release changes it. A field you set keeps your value.',
  '',
  '## Terms used below',
  '',
  '- When a review reaches a setting, it stops that work and marks what it',
  '  skipped as "Not checked within the review\'s limits". The effects below',
  '  record this as reason `budget`.',
  '- The review packet is the evidence the review assembles for the model and',
  "  its report. Its size cap, `limit:packet.bytes`, shares the runner's memory",
  '  with the evidence the readers keep. When the packet is too large, optional',
  "  evidence is dropped first, and a packet that still doesn't fit is rejected.",
  '- A reader fetches one kind of evidence, such as your repository files,',
  '  lockfiles, npm registry data, security advisories or release notes.',
  '- A unit is a group of related dependency changes that the review decides on',
  '  together. The model assesses units in batches, one batch per call.',
  "- Quota is your `GITHUB_TOKEN`'s GitHub API request quota.",
  '',
  '## How the settings are checked',
  '',
  'The rules below apply to the fields under `limits`. The workflow input has its',
  'own rules, under [Workflow input](#workflow-input).',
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
  // The workflow input's group comes after every `limits` group, whatever the register's order.
  const ordered = [...groups].sort(
    ([a], [b]) => Number(a === INPUT_GROUP) - Number(b === INPUT_GROUP),
  );
  const links = inputLinks(register, settings);
  const sections = ordered.flatMap(([group, members]) => [
    `## ${GROUP_TITLES[group] ?? group}`,
    '',
    ...(group === INPUT_GROUP ? [...INPUT_RULES.flatMap(bullet), ''] : []),
    ...(GROUP_RULES[group] === undefined ? [] : [...GROUP_RULES[group].flatMap(bullet), '']),
    ...members.flatMap((setting) => settingSection(setting, register, maximumAt, links)),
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
