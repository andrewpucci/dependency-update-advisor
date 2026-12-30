import {
  AUTOLINK_SAFE_HEX_PREFIX,
  CHAR_CODE,
  DURATION_MS,
  ISO_DATE_TIME,
  SHORT_SHA_LENGTH,
} from './format.js';
import { isDeepStrictEqual } from 'node:util';
import { byCodeUnit } from './evidence/common.js';
import { parseReviewBinding, type ReviewBinding } from './event.js';
import {
  changeLocation,
  formDecisionUnits,
  type DecisionCoverage,
  type DecisionUnit,
} from './units.js';
import type { UnitRecord } from './analysis/batches.js';
import type { SignalAttempt } from './evidence/policy-signals.js';
import type { ResolvedReference } from './analysis/validation.js';
import { limit } from './limits.js';
import { evidenceGaps, type ReleaseAge } from './policy.js';
import {
  answeredCase,
  requiredEvidence,
  type AnsweredCase,
  type AnsweredGap,
  type AnsweredNotes,
  type RequiredEvidence,
  type RequiredGap,
} from './required-evidence.js';
import type { ResearchStage, UnavailableStage } from './research.js';
import type { EvidenceReason, PacketSource } from './schema.js';

export type DecisionBriefInput = Readonly<{
  binding: ReviewBinding;
  generatedAt: string;
  reviewDigest?: string;
  coverage: DecisionCoverage;
  records: readonly UnitRecord[];
  analysisUnavailable: boolean;
  signalAttempts: readonly SignalAttempt[];
  /** Research stages that stopped or returned nothing. */
  unavailableStages: readonly UnavailableStage[];
  signalBinding: ReviewBinding;
  /** The packet's `retryAfter`, passed by assessment; it must equal the packet's own value. */
  retryAfter?: string | null;
}>;
export type DecisionBriefResult =
  /**
   * `summary` is set only when the required content did not fit the comment: the body is then the
   * decision digest, and the summary holds the full review for the run's step summary.
   */
  | Readonly<{ ok: true; body: string; summary?: string }>
  | Readonly<{ ok: false; category: 'input' | 'reference' | 'content' | 'size' }>;

/** Renderer-owned constant; describes shared defaults, not a consumer's settings. */
const POLICY_GUIDE_URL =
  'https://github.com/andrewpucci/dependency-update-advisor/blob/main/docs/policy-guide.md';

class RenderFailure extends Error {
  constructor(readonly category: 'input' | 'reference' | 'content' | 'size') {
    super(category);
  }
}

function text(value: string): string {
  return value
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/([\\`*_[\]{}()!|~])/gu, '\\$1')
    .replace(/([@#:])/gu, '$1\u200b')
    .replace(/\bwww\./giu, 'www.\u200b')
    .replace(/\b(gh)-(?=\d)/giu, '$1-\u200b')
    .replace(
      /\b[\da-f]{7,40}\b/giu,
      (value) =>
        value.slice(0, AUTOLINK_SAFE_HEX_PREFIX) + '\u200b' + value.slice(AUTOLINK_SAFE_HEX_PREFIX),
    )
    .replace(/[\r\n]+/gu, ' ');
}

/**
 * A package name as a code span, so it copies exactly and GitHub writes no mention or link for it.
 * Names that SPEC-comment-disclosure, section 4, item 5 lists are escaped instead.
 */
function packageName(name: string): string {
  return /^[^\s`<>&\p{Cc}](?:[^`<>&\p{Cc}]*[^\s`<>&\p{Cc}])?$/u.test(name)
    ? `\`${name}\``
    : text(name);
}

/** For untrusted text that starts a list item, where a leading marker would nest a block. */
function lineStart(value: string): string {
  return value
    .trimStart()
    .replace(/^[-+]/u, '\\$&')
    .replace(/^(\d+)\./u, '$1\\.');
}

/**
 * Escaped source or model text as a sentence that another can follow. The text may lack a final
 * period, or have one inside a closing bracket or quote, which `text` can write with a backslash.
 */
function endSentence(value: string): string {
  const sentence = value.trimEnd();
  return /[.!?](?:\\?[)\]"'”’*_`])*$/u.test(sentence) ? sentence : `${sentence}.`;
}

function plural(count: number, label: string): string {
  return `${count} ${label}${count === 1 ? '' : 's'}`;
}

function readableLabel(value: string): string {
  return text(
    value
      .replace(
        /([a-z])([A-Z])/gu,
        (_, lower: string, upper: string) => `${lower} ${upper.toLowerCase()}`,
      )
      .replaceAll('_', ' '),
  );
}

function sourceTitle(value: string): string {
  return text(value.replaceAll('publishTime', 'publication time'));
}

function recovery(category: string | null): string {
  if (category === 'configuration')
    return 'Correct the provider configuration or credential, then rerun CI.';
  if (category === 'budget' || category === 'length')
    return 'Inspect the oversized input or response, resolve it, then rerun CI.';
  if (
    [
      'transport',
      'http-auth',
      'http-rate-limit',
      'http-server',
      'http-other',
      'media-type',
      'response-size',
      'encoding',
      'envelope',
      'json',
      'deadline',
      'cancelled',
      'call_budget',
    ].includes(category ?? '')
  )
    return 'Rerun CI to retry dependency analysis.';
  return 'Investigate the failed review data or validation, correct the cause, then rerun CI.';
}

type ActionGroup = 'permission' | 'retry' | 'budget' | 'noSource' | 'untrusted';

const REASON_GROUPS: Record<EvidenceReason, ActionGroup> = {
  rate_limit: 'retry',
  timeout: 'retry',
  permission: 'permission',
  budget: 'budget',
  missing: 'noSource',
  unsupported: 'noSource',
  malformed: 'untrusted',
  truncated: 'untrusted',
  conflict: 'untrusted',
  unknown: 'untrusted',
};

const RERUN_REASONS: ReadonlySet<EvidenceReason> = new Set(['rate_limit', 'timeout', 'permission']);

const MANUAL_GROUPS: readonly ActionGroup[] = ['budget', 'noSource', 'untrusted'];

const ACTION_ORDER: readonly ActionGroup[] = [
  'permission',
  'retry',
  'budget',
  'noSource',
  'untrusted',
];

/** What each reason means, in plain words. Every phrase is different, so none hides its reason. */
const REASON_PHRASES: Record<EvidenceReason, string> = {
  rate_limit: 'hit a rate limit',
  timeout: 'timed out',
  permission: 'access was denied',
  budget: 'hit a review limit',
  missing: 'not found',
  unsupported: 'no supported source',
  malformed: 'not in the expected form',
  truncated: 'cut short',
  conflict: "details don't match",
  unknown: 'cause unknown',
};

function reasonText(reasons: readonly EvidenceReason[], phrases = REASON_PHRASES): string {
  return reasons.map((reason) => phrases[reason]).join(', ');
}

/** An inventory gap can be a file, layout, or change it has no support for, not a missing source. */
const INVENTORY_PHRASES = { ...REASON_PHRASES, unsupported: 'not supported' };

/** The manual check for a category, said of one package ("it") or of each listed package. */
function manualStep(category: string, plural: boolean): string {
  const it = plural ? 'each package' : 'it';
  const its = plural ? "each package's" : 'its';
  if (category === 'vulnerability' || category === 'malware')
    return `search the GitHub Advisory Database for ${it}`;
  if (category === 'installScript') return `review ${its} install scripts`;
  if (category === 'upstream') return `read ${its} release notes`;
  return `review ${its} ${readableLabel(category)} evidence`;
}

/** "a", "a and b", or "a, b, and c". */
function listOf(items: readonly string[]): string {
  if (items.length <= 2) return items.join(' and ');
  return `${items.slice(0, -1).join(', ')}, and ${items.at(-1)}`;
}

/** A time to wait for, rounded up to the minute so that it is never too early. */
function minuteAfter(epochMs: number): string {
  const { minute } = DURATION_MS;
  return new Date(Math.ceil(epochMs / minute) * minute).toISOString();
}

/** A whole-second UTC retry time as 24-hour `HH:MM`. */
function rerunClock(retryAfter: string): string {
  return minuteAfter(Date.parse(retryAfter)).slice(ISO_DATE_TIME.hour[0], ISO_DATE_TIME.minute[1]);
}

/** The actions for gaps that share reasons; each distinct manual step is stated once. */
function evidenceActions(
  reasons: readonly EvidenceReason[],
  categories: readonly string[],
  plural = false,
  retryAfter: string | null = null,
): string {
  const effective: readonly EvidenceReason[] = reasons.length ? reasons : ['unknown'];
  const groups = new Set(effective.map((reason) => REASON_GROUPS[reason]));
  const rerunOnly = effective.every((reason) => RERUN_REASONS.has(reason));
  const steps = [...new Set(categories.map((category) => manualStep(category, plural)))];
  const manual = `check manually: ${steps.join('; ')}.`;
  const actions: Partial<Record<ActionGroup, string>> = {};
  if (groups.has('permission'))
    actions.permission = rerunOnly
      ? "Correct the reviewer's token permissions, then rerun CI."
      : "Correct the reviewer's token permissions.";
  if (groups.has('retry') && rerunOnly)
    // Built from the validated timestamp, never escaped text, so the colon stays as written.
    actions.retry = retryAfter
      ? `Rerun CI after ${rerunClock(retryAfter)} UTC.`
      : 'Rerun CI later.';
  if (groups.has('budget')) actions.budget = "Not checked within the review's limits";
  if (groups.has('noSource')) actions.noSource = 'No supported source found';
  if (groups.has('untrusted')) actions.untrusted = 'Source could not be trusted';
  // The manual groups share one sentence, so each manual step is stated once.
  const manualGroups = MANUAL_GROUPS.flatMap((group) => actions[group] ?? []);
  return [
    ...ACTION_ORDER.filter((group) => !MANUAL_GROUPS.includes(group)).flatMap(
      (group) => actions[group] ?? [],
    ),
    ...(manualGroups.length ? [`${manualGroups.join('; ')}; ${manual}`] : []),
  ].join(' ');
}

/** Each research stage's name, and the evidence to check by hand when it could not finish. */
const STAGES: Record<ResearchStage, Readonly<{ label: string; categories: readonly string[] }>> = {
  upstream: { label: 'Upstream research', categories: ['upstream', 'installScript'] },
  advisories: { label: 'Advisory research', categories: ['vulnerability'] },
  signals: { label: 'Package signal research', categories: ['malware'] },
  revalidation: {
    label: 'The final evidence check',
    categories: ['upstream', 'vulnerability', 'malware', 'installScript'],
  },
};

function stageAction({ stage, reason }: UnavailableStage, retryAfter: string | null): string {
  const { label, categories } = STAGES[stage];
  return `${label} did not finish (${reasonText([reason])}). ${evidenceActions([reason], categories, true, retryAfter)}`;
}

type EvidenceLink = DecisionUnit['evidenceLinks'][number];

/** What an answered lookup found. None of these says the project published no notes. */
const ANSWERED_CASES: Record<AnsweredNotes, string> = {
  clipped: 'The notes or comparison were read in full, but only a shortened excerpt was kept.',
  limited: 'The comparison with the old version could be read only in part.',
  unlinked:
    "A matching tag exists, but the manifest there doesn't prove it is this package and version.",
  none: 'This review matched no release notes to the version it checked, under the tag names it tries. The project may still have some.',
  unsourced:
    "The registry names no public GitHub repository this review can read, so its release notes weren't looked for.",
};

/** What an answered gap means, and what to read for it, if anything. */
function answeredAction(answered: AnsweredCase, plural: boolean): string {
  if (answered !== 'removedScript')
    return `${ANSWERED_CASES[answered]} Read ${plural ? "each project's" : "the project's"} own notes.`;
  const [version, copy, it] = plural
    ? ['these versions', 'these copies', 'them']
    : ['this version', 'this copy', 'it'];
  return `The lockfile and npm's record don't settle whether ${version} had an install script. This PR removes ${copy}, so no script will run from ${it} after the merge.`;
}

/**
 * One sentence for gaps that share a status and reasons: the categories are listed once, then
 * the shared actions. Callers pass only links with identical status, reasons, and answered case.
 * Rerunning CI gives an answered lookup the same answer, so its action never says to.
 */
export function gapSentence(
  links: readonly EvidenceLink[],
  plural: boolean,
  retryAfter: string | null,
  answered: AnsweredCase | null,
): string {
  const [first] = links;
  const categories = links.map((link) => link.category);
  const action = answered
    ? answeredAction(answered, plural)
    : evidenceActions(first.reasons, categories, plural, retryAfter);
  return `${listOf(categories.map(readableLabel))} evidence is ${readableLabel(first.status)} (${reasonText(first.reasons)}). ${action}`;
}

/** Links grouped by `key`, in first-seen order. */
function groupLinks(
  links: readonly EvidenceLink[],
  key: (link: EvidenceLink) => string,
): EvidenceLink[][] {
  const groups = new Map<string, EvidenceLink[]>();
  for (const link of links) {
    const entry = groups.get(key(link)) ?? [];
    entry.push(link);
    groups.set(key(link), entry);
  }
  return [...groups.values()];
}

function unsafeUrl(value: string): boolean {
  return (
    /\s/u.test(value) ||
    Array.from(value).some(
      (char) =>
        char.charCodeAt(0) < CHAR_CODE.firstPrintable || char.charCodeAt(0) === CHAR_CODE.delete,
    )
  );
}

function vettedLink(title: string, value: string): string {
  const url = URL.parse(value);
  if (!url || url.protocol !== 'https:' || url.username || url.password || unsafeUrl(value))
    throw new RenderFailure('reference');
  return `[${sourceTitle(title)}](<${url.href.replace(/[<>]/gu, '')}>)`;
}

function utcTimestamp(value: string): boolean {
  const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,3}))?(?:Z|\+00:00)$/u.exec(value);
  if (!match) return false;
  const canonical = `${match[1]}.${(match[2] ?? '').padEnd(ISO_DATE_TIME.millisecondDigits, '0')}Z`;
  return new Date(value).toISOString() === canonical;
}

/** A checked timestamp to the minute, such as `2026-11-08 17:48 UTC`. */
function utcMinute(value: string): string {
  return `${value.slice(ISO_DATE_TIME.year[0], ISO_DATE_TIME.day[1])} ${value.slice(ISO_DATE_TIME.hour[0], ISO_DATE_TIME.minute[1])} UTC`;
}

function contextReference(
  ref: Extract<ResolvedReference, { kind: 'context' }>,
  input: DecisionBriefInput,
): string {
  const dependency = input.coverage.inventory.packet.context.dependencies.find(
    (item) => item.id === ref.memberId,
  );
  const index = dependency?.facts.findIndex(
    (fact, i) =>
      JSON.stringify([ref.memberId, fact.path, i]) === ref.contextId && fact.path === ref.path,
  );
  if (index === undefined || index < 0) throw new RenderFailure('reference');
  return `Repository context: ${text(ref.path)}`;
}

/**
 * Citation labels in finding lines and follow-ups, by source kind: one label, or base then
 * proposed; null keeps the record's title (SPEC-comment-experience.md, link and finding compaction
 * revision, item 2). Other sections keep source titles.
 */
const CITATION_LABELS: Readonly<
  Record<PacketSource['kind'], string | readonly [base: string, head: string] | null>
> = {
  file: ['base file', 'proposed file'],
  'file-list': 'file list',
  comparison: 'dependency comparison',
  dependabot: 'Dependabot description',
  release: ['base release', 'proposed release'],
  compare: 'upstream comparison',
  metadata: ['base metadata', 'proposed metadata'],
  'install-script': 'install scripts',
  publishTime: 'publication time',
  deprecation: 'deprecation',
  trust: 'trust',
  publisher: 'publisher',
  advisory: null,
  malware: null,
};

/** The short label for a citation of this source kind on this side, or null to keep its title. */
export function citationLabel(kind: PacketSource['kind'], side: 'base' | 'head'): string | null {
  const entry = CITATION_LABELS[kind];
  return typeof entry === 'string' || entry === null ? entry : entry[side === 'base' ? 0 : 1];
}

function fileReference(
  ref: Extract<ResolvedReference, { kind: 'source' }>,
  revision: 'base' | 'head' | 'context',
  short: boolean,
): string {
  if (revision !== ref.side || ref.url !== null) throw new RenderFailure('reference');
  if (short) return citationLabel('file', ref.side)!;
  return ref.side === 'base'
    ? 'Base repository file evidence'
    : 'Proposed repository file evidence';
}

/**
 * Which version a citation covers, on every citation of a source that `line`, the references one
 * rendered line shows, cites with a corrected side.
 */
function sideNote(sourceId: string, side: 'base' | 'head', line: readonly ResolvedReference[]) {
  const corrected = line.some(
    (ref) => ref.kind === 'source' && ref.sideCorrected && ref.sourceId === sourceId,
  );
  if (!corrected) return '';
  return side === 'base' ? ' (old version)' : ' (new version)';
}

/** The model's citations of one claim, as part of `line`. */
function modelCitations(
  refs: readonly ResolvedReference[],
  unit: DecisionUnit,
  input: DecisionBriefInput,
  { line = refs, short = false } = {},
): string[] {
  return refs.map((ref) => {
    const note = ref.kind === 'source' ? sideNote(ref.sourceId, ref.side, line) : '';
    return `${reference(ref, unit, input, short)}${note}`;
  });
}

/** A vetted citation; `short` labels it by its source kind (finding lines and follow-ups only). */
function reference(
  ref: ResolvedReference,
  unit: DecisionUnit,
  input: DecisionBriefInput,
  short = false,
): string {
  if (!unit.memberIds.includes(ref.memberId)) throw new RenderFailure('reference');
  const packet = input.coverage.inventory.packet;
  if (ref.kind === 'context') return contextReference(ref, input);
  const source = packet.sources.find((item) => item.id === ref.sourceId);
  const change = packet.changes.find((item) => item.id === ref.memberId);
  const side = ref.side === 'base' ? change?.from : change?.to;
  if (
    !source ||
    source.status === 'unavailable' ||
    !source.memberIds.includes(ref.memberId) ||
    !side
  )
    throw new RenderFailure('reference');
  const linked =
    change?.evidence[ref.category]?.sourceIds.includes(source.id) ||
    unit.findings.some(
      (finding) =>
        finding.memberId === ref.memberId &&
        finding.references.includes(source.id) &&
        ref.category === source.kind,
    ) ||
    (source.provenance.kind === 'file' &&
      source.id === side.sourceId &&
      ref.category === source.kind);
  if (!linked) throw new RenderFailure('reference');
  if (source.provenance.kind === 'file')
    return fileReference(ref, source.provenance.revision, short);
  if (source.provenance.kind !== 'upstream' || source.provenance.url !== ref.url)
    throw new RenderFailure('reference');
  const version = 'ref' in side ? side.ref : 'version' in side ? side.version : null;
  if (
    !source.provenance.subjects.some(
      (subject) =>
        subject.memberId === ref.memberId && subject.side === ref.side && subject.value === version,
    )
  )
    throw new RenderFailure('reference');
  const label = short ? citationLabel(source.kind, ref.side) : null;
  return vettedLink(label ?? source.provenance.title, ref.url);
}

function assessmentSourceForSide(
  unit: DecisionUnit,
  link: DecisionUnit['evidenceLinks'][number],
  side: 'head' | 'base',
  input: DecisionBriefInput,
): string | null {
  const packet = input.coverage.inventory.packet;
  const change = packet.changes.find((item) => item.id === link.memberId);
  const version = side === 'head' ? change?.to : change?.from;
  if (!version) return null;
  const value = 'ref' in version ? version.ref : 'version' in version ? version.version : null;
  for (const id of link.sourceIds) {
    const source = packet.sources.find((item) => item.id === id);
    if (!source || source.status === 'unavailable' || source.provenance.kind !== 'upstream')
      continue;
    if (
      !source.provenance.subjects.some(
        (subject) =>
          subject.memberId === link.memberId && subject.side === side && subject.value === value,
      )
    )
      continue;
    return reference(
      {
        kind: 'source',
        sourceId: id,
        memberId: link.memberId,
        side,
        category: link.category,
        url: source.provenance.url,
      },
      unit,
      input,
    );
  }
  return null;
}

function assessmentSource(unit: DecisionUnit, input: DecisionBriefInput): string | null {
  for (const link of unit.evidenceLinks) {
    if (link.category !== 'upstream' || link.status === 'unavailable') continue;
    for (const side of ['head', 'base'] as const) {
      const source = assessmentSourceForSide(unit, link, side, input);
      if (source) return source;
    }
  }
  return null;
}

function consistentOutcome(input: DecisionBriefInput): boolean {
  const { inventory, inventoryGaps, outcome, policyProvenance } = input.coverage;
  const decision = inventoryGaps.length
    ? policyProvenance.withoutAssessments?.decision
    : policyProvenance.assessments.decision;
  if (!inventory.units.length && !inventoryGaps.length) return false;
  if (inventoryGaps.length && decision !== 'do_not_merge')
    return outcome.kind === 'decision_incomplete' && decision !== undefined;
  if (decision === 'decision_incomplete') return outcome.kind === 'decision_incomplete';
  return outcome.kind === 'advice' && outcome.verdict === decision;
}

function consistentCounts(input: DecisionBriefInput): boolean {
  const { inventory, counts } = input.coverage;
  const units = inventory.units;
  const assessed = input.records.filter((record) => record.state.state === 'assessed').length;
  const grouped = units.filter((unit) => unit.kind === 'direct_group').length;
  return (
    input.records.length === units.length &&
    counts.units === units.length &&
    counts.changedMembers === inventory.packet.changes.length &&
    counts.assessedUnits === assessed &&
    counts.unresolvedUnits === input.records.length - assessed &&
    input.analysisUnavailable === (units.length > 0 && assessed === 0) &&
    counts.groupedUnits === grouped &&
    counts.standaloneUnits === units.length - grouped
  );
}

function consistentRecord(record: UnitRecord, unit: DecisionUnit): boolean {
  if (record.unitId !== unit.id) return false;
  if (record.state.state !== 'assessed') return record.assessment === null;
  return (
    !!record.assessment &&
    record.assessment.unitId === record.unitId &&
    record.assessment.verdict === record.state.verdict
  );
}

function consistentEvidence(
  unit: DecisionUnit,
  evaluation: DecisionCoverage['policyProvenance']['assessments']['units'][number],
): boolean {
  const { gaps, uncheckedSignals } = evidenceGaps(unit);
  return (
    isDeepStrictEqual(evaluation.gaps, gaps) &&
    isDeepStrictEqual(evaluation.uncheckedSignals, uncheckedSignals)
  );
}

function consistentUnits(input: DecisionBriefInput): boolean {
  const { inventory, counts, policyProvenance } = input.coverage;
  const units = inventory.units,
    summary = policyProvenance.assessments;
  if (
    summary.unresolvedUnits.length !== counts.unresolvedUnits ||
    summary.assessments.length !== units.length ||
    summary.units.length !== units.length
  )
    return false;
  return units.every((unit, index) => {
    const evaluation = summary.units[index],
      assessment = summary.assessments[index];
    const { unitId, ...state } = assessment;
    return (
      consistentRecord(input.records[index], unit) &&
      evaluation.id === unit.id &&
      isDeepStrictEqual(evaluation.members, unit.members) &&
      isDeepStrictEqual(evaluation.findings, unit.findings) &&
      isDeepStrictEqual(evaluation.sources, unit.sources) &&
      isDeepStrictEqual(evaluation.coverageLimits, unit.coverageLimits) &&
      consistentEvidence(unit, evaluation) &&
      unitId === unit.id &&
      isDeepStrictEqual(state, input.records[index].state)
    );
  });
}

function consistentInventoryGaps(input: DecisionBriefInput): boolean {
  const { inventory, inventoryGaps } = input.coverage;
  const expected = Object.values(inventory.packet.coverage).filter(
    (coverage) => coverage.status === 'partial' || coverage.status === 'unavailable',
  ).length;
  if (inventoryGaps.length !== expected) return false;
  return (['npm', 'actions', 'uv'] as const).every((ecosystem) => {
    const coverage = inventory.packet.coverage[ecosystem];
    const gaps = inventoryGaps.filter((gap) => gap.ecosystem === ecosystem);
    if (coverage.status !== 'partial' && coverage.status !== 'unavailable')
      return gaps.length === 0;
    if (gaps.length !== 1 || gaps[0].status !== coverage.status) return false;
    return (
      isDeepStrictEqual([...gaps[0].reasons].sort(), [...coverage.reasons].sort()) &&
      isDeepStrictEqual([...gaps[0].sourceIds].sort(), [...coverage.sourceIds].sort()) &&
      gaps[0].nextActions.length === coverage.reasons.length &&
      gaps[0].nextActions.every(Boolean)
    );
  });
}

function consistentReview(input: DecisionBriefInput): boolean {
  return (
    consistentOutcome(input) &&
    consistentCounts(input) &&
    consistentUnits(input) &&
    consistentInventoryGaps(input)
  );
}

/** What one digest line counts, for an update or a group (SPEC-decision-brief, decision digest). */
export type DigestEntry = Readonly<{
  unresolved: boolean;
  blockers: number;
  followups: number;
  members: number;
  /** The unit's first member's packet change id. */
  id: string;
}>;

/**
 * One decision-digest line. The digest sits in a fenced code block, where GitHub writes no link,
 * mention, reference or HTML, so an id needs no Markdown escape and costs at most its own code
 * units; a line starts with its position, so it can never close the fence. Only `<!--` is broken,
 * so an id can never repeat a managed-comment marker.
 */
export function digestLine(position: number, entry: DigestEntry): string {
  const state = entry.unresolved ? 'unresolved' : 'assessed';
  return `${position}. ${state}; ${plural(entry.blockers, 'blocker')}; ${plural(entry.followups, 'follow-up')}; ${plural(entry.members, 'changed update')}: ${entry.id.replaceAll('<!--', '<\u200b!--')}`;
}

/** The decision digest that replaces required content too long for the comment. */
function digestLines(entries: readonly DigestEntry[]): string[] {
  return [
    '',
    '## Decision digest',
    '',
    "The full review is longer than one comment allows, so it is in this run's step summary. Each update, or group assessed together, is listed here with its blockers and follow-ups, by its first changed update.",
    '',
    '```text',
    ...entries.map((entry, index) => digestLine(index + 1, entry)),
    '```',
  ];
}

/**
 * A lower-priority section, which goes when the comment is too long. `name` is its heading;
 * `omitted` is what the omission notice calls it, when the name says too little.
 */
type Section = Readonly<{ name: string; lines: readonly string[]; omitted?: string }>;

/**
 * The longest comment that fits. Sections go last-first: `optional`, then `assessments`, which the
 * comment shows above the required follow-ups.
 */
function fitComment(
  head: readonly string[],
  assessments: readonly Section[],
  requiredFollowups: readonly string[],
  optional: readonly Section[],
  digest: Readonly<{ head: string[]; entries: readonly DigestEntry[] }>,
): DecisionBriefResult {
  const sections = [...assessments, ...optional];
  const layout = (count: number) => {
    const omitted = sections.slice(count).map(({ name, omitted: label }) => label ?? name);
    return [
      ...head,
      ...assessments.slice(0, count).flatMap(({ lines }) => lines),
      ...requiredFollowups,
      ...sections.slice(assessments.length, count).flatMap(({ lines }) => lines),
      ...(omitted.length
        ? ['', `Some lower-priority detail was omitted to fit the comment: ${listOf(omitted)}.`]
        : []),
    ].join('\n');
  };
  for (let count = sections.length; count >= 0; count--) {
    const body = layout(count);
    if (body.length <= limit('comment.maxBodyCodeUnits')) return { ok: true, body };
  }
  const full = layout(sections.length);
  // Required content never fits by dropping it: the comment keeps the decision and one digest line
  // per unit, and the full review goes to the step summary, whose own cap it must fit.
  const body = [...digest.head, ...digestLines(digest.entries)].join('\n');
  if (
    body.length > limit('comment.maxBodyCodeUnits') ||
    Buffer.byteLength(full) > limit('github.stepSummary.maxBytes')
  )
    return { ok: false, category: 'size' };
  return { ok: true, body, summary: full };
}

/** Each unit's digest counts: its Reasons-not-to-merge lines and its follow-up entries. */
function digestEntries(r: Review): DigestEntry[] {
  return r.units.map((unit, index) => {
    const record = r.input.records[index];
    const evaluation = r.summary.units[index];
    const findingHolds = r.holds.filter((hold) => hold.unit === evaluation).length;
    const modelHolds = ownModelHolds(r).filter((hold) => hold.unit === unit).length;
    const gaps = record.assessment ? evaluation.gaps.length : 0;
    return {
      unresolved: record.state.state !== 'assessed',
      blockers: findingHolds + modelHolds,
      followups: gaps + (record.assessment?.followups.length ?? 0),
      members: unit.memberCount,
      id: unit.memberIds[0] ?? '',
    };
  });
}

type Summary = DecisionCoverage['policyProvenance']['assessments'];
type Review = Readonly<{
  input: DecisionBriefInput;
  binding: ReviewBinding;
  units: readonly DecisionUnit[];
  summary: Summary;
  holds: ReturnType<typeof collectHolds>['holds'];
  modelHolds: ReturnType<typeof collectHolds>['modelHolds'];
  evidence: RequiredEvidence;
}>;
type Hold = Review['holds'][number];
type ModelHold = Review['modelHolds'][number];

function collectHolds(input: DecisionBriefInput, units: readonly DecisionUnit[], summary: Summary) {
  const modelHolds = input.records.flatMap(
    (record, index) =>
      record.assessment?.blockers.map((blocker) => ({
        unit: units[index],
        blocker,
        rule: summary.units[index].rules.find(
          (rule) =>
            rule.effectiveVerdict === 'do_not_merge' &&
            blocker.holdId ===
              JSON.stringify([
                units[index].id,
                rule.rule,
                rule.findingId ?? null,
                rule.sourceId ?? null,
              ]),
        ),
      })) ?? [],
  );
  // One hold per finding: several rules can hold it, and model blockers explain it.
  const holds = summary.units.flatMap((unit) =>
    [
      ...new Set(
        unit.rules
          .filter((rule) => rule.findingId && rule.effectiveVerdict === 'do_not_merge')
          .map((rule) => rule.findingId),
      ),
    ].map((findingId) => ({
      unit,
      finding: unit.findings.find((f) => f.id === findingId),
      // Packet finding IDs are unique, so the ID alone pins the blocker to this unit.
      blockers: modelHolds.filter((hold) => hold.rule?.findingId === findingId),
    })),
  );
  return { holds, modelHolds };
}

function validateSignals(input: DecisionBriefInput): void {
  const { changes, sources } = input.coverage.inventory.packet;
  if (
    input.signalAttempts.some(
      (attempt) =>
        !changes.some((change) => change.id === attempt.memberId) ||
        attempt.sourceIds.some(
          (id) =>
            !sources.some(
              (source) => source.id === id && source.memberIds.includes(attempt.memberId),
            ),
        ),
    )
  )
    throw new RenderFailure('reference');
}

function validateHolds({ input, holds, modelHolds }: Review): void {
  const { outcome } = input.coverage;
  if (modelHolds.some(({ rule }) => !rule)) throw new RenderFailure('reference');
  if (
    outcome.kind === 'advice' &&
    outcome.verdict === 'do_not_merge' &&
    (!(holds.length || modelHolds.length) || holds.some((hold) => !hold.finding))
  )
    throw new RenderFailure('content');
  if (holds.length && (outcome.kind !== 'advice' || outcome.verdict !== 'do_not_merge'))
    throw new RenderFailure('content');
}

function recommendationText(outcome: DecisionCoverage['outcome']): string {
  if (outcome.kind !== 'advice') return 'No merge recommendation.';
  if (outcome.verdict === 'do_not_merge') return 'Hold; verified blockers require action.';
  if (outcome.verdict === 'merge_with_followups') return 'Merge with follow-ups.';
  return 'Merge.';
}

/** Where the opening is shown: above the whole review, or above the digest that replaces it. */
type Opening = 'review' | 'digest';

/** The model holds the blocker section lists; a finding's own hold already covers the others. */
function ownModelHolds({ modelHolds }: Review): ModelHold[] {
  return modelHolds.filter(({ rule }) => !rule?.findingId);
}

/** The package a model hold is about. */
function modelHoldMember({ unit, rule }: ModelHold): Member {
  const memberId = unit.evidenceLinks.find((link) => link.id === rule?.sourceId)?.memberId;
  const member = unit.members.find((entry) => entry.id === memberId);
  if (!member) throw new RenderFailure('reference');
  return member;
}

/** The first reason's action, with its package and how many other reasons there are. */
function holdAction(r: Review, opening: Opening): string {
  const [hold] = r.holds;
  const own = ownModelHolds(r);
  const action = hold?.finding?.remediation[0] ?? own[0]?.blocker.remediation[0];
  const member = hold
    ? hold.unit.members.find((entry) => entry.id === hold.finding?.memberId)
    : own.length
      ? modelHoldMember(own[0])
      : undefined;
  if (!action || !member) throw new RenderFailure('content');
  const reasons = r.holds.length + own.length;
  if (opening === 'digest')
    return `${plural(reasons, 'reason')} listed in the step summary: ${text(action)}`;
  const more = reasons - 1;
  const others = more
    ? ` ${plural(more, 'more reason')} ${more === 1 ? 'is' : 'are'} under Reasons not to merge.`
    : '';
  return `${displayName(r, member)}: ${more ? endSentence(text(action)) : text(action)}${others}`;
}

function nextAction(r: Review, opening: Opening, firstUnresolved?: UnitRecord): string {
  const { input, evidence } = r;
  const { inventoryGaps, outcome } = input.coverage;
  if (outcome.kind === 'advice' && outcome.verdict === 'do_not_merge')
    return holdAction(r, opening);
  if (firstUnresolved) {
    const action = recovery(firstUnresolved.category);
    return input.analysisUnavailable && inventoryGaps.length
      ? `${text(inventoryGaps[0].nextActions[0] ?? '')} ${action}`
      : action;
  }
  if (inventoryGaps.length) return text(inventoryGaps[0].nextActions[0] ?? '');
  const retryAfter = input.retryAfter ?? null;
  const [firstGap] = evidence.blockingGaps;
  if (firstGap) return gapAction(r, firstGap, opening);
  const [firstStage] = evidence.blockingStages;
  if (firstStage) return stageAction(firstStage, retryAfter);
  const firstNotes = evidence.answeredGaps.find(({ answered }) => answered !== 'removedScript');
  if (firstNotes) return mergeLead(r, notesAction(r, firstNotes, opening));
  const [firstFollowups] = unitFollowups(r);
  if (firstFollowups) return followupAction(r, firstFollowups, opening);
  // Only removed packages' unsettled install scripts are left, which ask for nothing.
  if (evidence.answeredGaps.length) return removedScriptNote(r, opening);
  return 'Review the evidence, then merge.';
}

/**
 * Whether the next action may say "You can merge", which needs complete evidence and no finding that
 * asks for follow-ups: a changed install script or a release inside its window should be looked at
 * first.
 */
function canMerge({ evidence, summary }: Review): boolean {
  const isFindingLimited = summary.units.some(({ rules }) =>
    rules.some((rule) => rule.findingId && rule.effectiveVerdict !== 'merge'),
  );
  return evidence.complete && !isFindingLimited;
}

function mergeLead(r: Review, action: string): string {
  return canMerge(r)
    ? `You can merge. Then ${action}`
    : `${action[0].toUpperCase()}${action.slice(1)}`;
}

/** Points to the removed packages' note, which has nothing to do before or after merging. */
function removedScriptNote(r: Review, opening: Opening): string {
  const count = removedScriptNames(r).size;
  const place = opening === 'digest' ? 'in the step summary' : 'under Non-blocking follow-ups';
  return `${canMerge(r) ? 'You can merge. ' : ''}${plural(count, 'removed package')} ${count === 1 ? 'has' : 'have'} a note ${place}.`;
}

/**
 * What an answered lookup left out for `named` packages and for `rest` more transitive updates, in
 * the words after "this review". A removed Action's lookup reads its old version, so none of these
 * says which version was checked.
 */
const ANSWERED_ACTIONS: Record<AnsweredNotes, (named: number, rest: number) => string> = {
  clipped: (named, rest) =>
    `kept only a shortened excerpt of the notes or comparison ${forEach(named, rest)}`,
  limited: (named, rest) =>
    `could read only part of the comparison with the old version ${forEach(named, rest)}`,
  unlinked: (named, rest) =>
    `couldn't confirm that the matching ${named + rest === 1 ? 'tag is the right one' : 'tags are the right ones'} ${forEach(named, rest)}`,
  none: (named, rest) => {
    const others = rest
      ? `, or to ${rest === 1 ? 'that' : 'those'} of ${plural(rest, 'transitive update')}`
      : '';
    return `matched none to the ${named === 1 ? 'version' : 'versions'} it checked${others}`;
  },
  unsourced: (named, rest) => `found no GitHub repository it can read ${forEach(named, rest)}`,
};

function forEach(named: number, rest: number): string {
  const others = rest ? ` and for ${plural(rest, 'transitive update')}` : '';
  return `for ${named === 1 ? 'it' : 'them'}${others}`;
}

/**
 * Asks for the notes of every direct package that shares the answered gap, and counts the transitive
 * ones; with no direct package, or in the digest, it counts them all.
 */
function notesAction(r: Review, { gap }: RequiredGap, opening: Opening): string {
  const group = gapGroups(r).find(({ link }) => link.id === gap.sourceId);
  if (!group?.answered || group.answered === 'removedScript') throw new RenderFailure('reference');
  const { members, answered } = group;
  const direct = members.filter((member) => !isTransitive(r, member));
  const isCounted = opening === 'digest' || !direct.length;
  const named = isCounted ? members : direct;
  const subject =
    opening === 'digest'
      ? plural(members.length, 'update')
      : isCounted
        ? plural(members.length, 'transitive update')
        : listOf(direct.map((member) => displayName(r, member)));
  const said = ANSWERED_ACTIONS[answered](named.length, members.length - named.length);
  return `read the release notes for ${subject}: this review ${said}. ${seeFollowups(opening)}`;
}

function seeFollowups(opening: Opening): string {
  return opening === 'digest' ? 'See the step summary.' : 'See Non-blocking follow-ups.';
}

/** The first follow-up as the next action. The digest counts its packages, as it does for a gap. */
function followupAction(r: Review, entry: UnitFollowups, opening: Opening): string {
  const { members } = entry.unit;
  const action = text(entry.followups[0].description);
  if (opening === 'digest')
    return `Follow up on ${plural(members.length, 'update')} listed in the step summary: ${action}`;
  if (isHidden(r, entry)) return `Follow up on ${allNames(r, members)}: ${action}`;
  const { names } = packageList(r, members);
  return members.some((member) => isTransitive(r, member))
    ? `Follow up on ${names}: ${endSentence(action)} ${seeFollowups(opening)}`
    : `Follow up on ${names}: ${action}`;
}

/**
 * The action for every package that shares the selected gap, which is always its group's first. The
 * digest only counts them, so a long list of names can't push it over the comment limit.
 */
function gapAction(r: Review, { gap }: RequiredGap, opening: Opening): string {
  const group = gapGroups(r).find(({ link }) => link.id === gap.sourceId);
  if (!group) throw new RenderFailure('reference');
  const { members, sentence } = group;
  return opening === 'digest'
    ? `${plural(members.length, 'update')}: ${sentence} Listed in the step summary.`
    : `${packageList(r, members).names}: ${sentence} Listed under Non-blocking follow-ups.`;
}

function metadataLines(input: DecisionBriefInput, binding: ReviewBinding): string[] {
  const { owner, name } = binding.repository;
  return [
    '<!-- dependabot-intelligent-review -->',
    `<!-- reviewed-head: ${binding.headSha} -->`,
    ...(input.reviewDigest ? [`<!-- review-digest: ${input.reviewDigest} -->`] : []),
    '',
    `# Dependabot review: ${owner}/${name} PR ${binding.pullNumber}`,
    '',
  ];
}

function attributionLines(input: DecisionBriefInput, binding: ReviewBinding): string[] {
  const { owner, name } = binding.repository;
  return [
    `Reviewed head: [${binding.headSha.slice(0, SHORT_SHA_LENGTH)}](https://github.com/${owner}/${name}/commit/${binding.headSha})`,
    `Generated: ${utcMinute(input.generatedAt)}`,
  ];
}

const nameKey = (entry: { ecosystem: string; name: string }) =>
  JSON.stringify([entry.ecosystem, entry.name]);

/** The member an answered gap belongs to. */
function answeredMember({ units }: Review, { unitIndex, memberId }: AnsweredGap): Member {
  const member = units[unitIndex].members.find((entry) => entry.id === memberId);
  if (!member) throw new RenderFailure('reference');
  return member;
}

/** The removed packages whose install script is unsettled, once by name. */
function removedScriptNames(r: Review): Set<string> {
  return new Set(
    r.evidence.answeredGaps
      .filter(({ answered }) => answered === 'removedScript')
      .map((gap) => nameKey(answeredMember(r, gap))),
  );
}

/**
 * How complete the required evidence is. Answered lookups that found nothing usable do not block
 * success, but they never read as plain "Complete": their packages are counted, once by name. One
 * with versions in both groups counts as having no reviewed notes, the larger gap. When another of
 * its versions has whole reviewed notes, only the version is said to have none. An unsettled install
 * script on a removed package is a different gap, so its package counts for it as well.
 */
function evidenceState(r: Review): string {
  const { evidence, input } = r;
  const { complete, answeredGaps } = evidence;
  if (!complete) return 'Incomplete.';
  if (!answeredGaps.length) return 'Complete.';
  const partly = new Set<string>();
  const without = new Set<string>();
  for (const gap of answeredGaps) {
    if (gap.answered === 'removedScript') continue;
    const kept = gap.answered === 'clipped' || gap.answered === 'limited';
    (kept ? partly : without).add(nameKey(answeredMember(r, gap)));
  }
  for (const name of without) partly.delete(name);
  const reviewed = new Set(
    input.coverage.inventory.packet.changes.flatMap((change) => {
      if ('basis' in change || change.ecosystem === 'actions') return [];
      const side = change.to ?? change.from;
      return side && change.evidence.upstream.status === 'available'
        ? [nameKey({ ecosystem: change.ecosystem, name: side.name })]
        : [];
    }),
  );
  const someVersion = [...without].filter((name) => reviewed.has(name)).length;
  const noVersion = without.size - someVersion;
  const scripts = removedScriptNames(r).size;
  const have = (count: number) => `${plural(count, 'package')} ${count === 1 ? 'has' : 'have'}`;
  const counts = [
    ...(noVersion ? [`${have(noVersion)} no reviewed notes`] : []),
    ...(someVersion ? [`${have(someVersion)} a version with no reviewed notes`] : []),
    ...(partly.size ? [`${have(partly.size)} notes kept or read only in part`] : []),
    ...(scripts ? [`${have(scripts)} a removed copy with unconfirmed install script details`] : []),
  ];
  return `Lookups finished, but ${listOf(counts)}.`;
}

function headerLines(r: Review, opening: Opening): string[] {
  const { input, binding } = r;
  const { outcome } = input.coverage;
  const firstUnresolved = input.records.find((record) => record.state.state !== 'assessed');
  const next = nextAction(r, opening, firstUnresolved);
  if (!next) throw new RenderFailure('content');
  const decision = [
    `**Recommendation:** ${recommendationText(outcome)}${input.analysisUnavailable ? ' Analysis is unavailable.' : ''}`,
    `**Next action:** ${next}${input.analysisUnavailable && outcome.kind === 'advice' && firstUnresolved ? ` ${recovery(firstUnresolved.category)}` : ''}`,
  ];
  const isHold = outcome.kind === 'advice' && outcome.verdict === 'do_not_merge';
  return [
    ...metadataLines(input, binding),
    // Without the blank line, GitHub would pull the evidence line into the alert.
    ...(isHold ? ['> [!CAUTION]', ...decision.map((line) => `> ${line}`), ''] : decision),
    `Required evidence: ${evidenceState(r)}`,
    '',
    ...attributionLines(input, binding),
  ];
}

function verifiedLinks(
  { input }: Review,
  finding: NonNullable<Hold['finding']>,
  line: readonly ResolvedReference[],
): string[] {
  const sources = finding.references.map((id) =>
    input.coverage.inventory.packet.sources.find(
      (source) => source.id === id && source.memberIds.includes(finding.memberId),
    ),
  );
  if (sources.some((source) => !source || source.status === 'unavailable'))
    throw new RenderFailure('reference');
  return sources.flatMap((source) => {
    if (source?.provenance.kind !== 'upstream') return [];
    const { subjects, title, url } = source.provenance;
    const notes = subjects
      .filter(({ memberId }) => memberId === finding.memberId)
      .map(({ side }) => sideNote(source.id, side, line));
    return [`${vettedLink(title, url)}${notes.join('')}`];
  });
}

function blockerReferences({ blocker }: ModelHold): readonly ResolvedReference[] {
  return blocker.evidence.flatMap((claim) => claim.references);
}

/** One blocker's claims and citations, as part of `line`. */
function blockerEvidence(
  r: Review,
  hold: ModelHold,
  line: readonly ResolvedReference[] = blockerReferences(hold),
): string {
  const { unit, blocker } = hold;
  if (!blocker.remediation.length || !blocker.validation.length) throw new RenderFailure('content');
  return blocker.evidence
    .map(
      (claim) =>
        `${text(claim.text)} ${modelCitations(claim.references, unit, r.input, { line }).join(' ')}`,
    )
    .join(' ');
}

function distinctText(values: readonly string[]): string {
  return [...new Set(values)].map(text).join(' ');
}

/** One Reasons-not-to-merge line for a finding-backed hold and the model blockers on it. */
function findingHoldLine(r: Review, { unit, finding, blockers }: Review['holds'][number]): string {
  if (!finding || !finding.remediation.length || !finding.validation.length)
    throw new RenderFailure('content');
  const member = unit.members.find((entry) => entry.id === finding.memberId);
  if (!member) throw new RenderFailure('reference');
  const line = blockers.flatMap(blockerReferences);
  const links = verifiedLinks(r, finding, line);
  const evidence = blockers.map((hold) => blockerEvidence(r, hold, line)).filter(Boolean);
  const impact = blockers.length
    ? distinctText(blockers.map(({ blocker }) => blocker.impact))
    : 'this finding requires a hold.';
  return `- ${displayName(r, member)}: ${text(finding.rationale)} Impact: ${impact}${evidence.length ? ` Evidence: ${evidence.join(' ')}` : ''} Remediation: ${distinctText([...finding.remediation, ...blockers.flatMap(({ blocker }) => blocker.remediation)])} Validation: ${distinctText([...finding.validation, ...blockers.flatMap(({ blocker }) => blocker.validation)])} ${links.join(' ')}`;
}

function blockerLines(r: Review): string[] {
  const { holds } = r;
  const own = ownModelHolds(r);
  if (!holds.length && !own.length) return [];
  const lines = [
    '',
    '## Reasons not to merge',
    '',
    ...holds.map((hold) => findingHoldLine(r, hold)),
  ];
  for (const hold of own) {
    const { blocker } = hold;
    const evidence = blockerEvidence(r, hold);
    const member = modelHoldMember(hold);
    lines.push(
      `- ${displayName(r, member)}: ${text(blocker.reason)} Impact: ${text(blocker.impact)} Evidence: ${evidence || 'The policy requires action on the identified evidence gap.'} Remediation: ${blocker.remediation.map(text).join(' ')} Validation: ${blocker.validation.map(text).join(' ')}`,
    );
  }
  return lines;
}

/** Unresolved units with the same reason, recovery, update count, and gaps share one queue item. */
function queueLines(r: Review): string[] {
  const { input, units, summary } = r;
  const lines: string[] = [];
  const { packet } = input.coverage.inventory;
  if (input.coverage.counts.unresolvedUnits) lines.push('', '## Decision queue', '');
  const linkOf = (unit: DecisionUnit, sourceId: string) => {
    const link = unit.evidenceLinks.find((entry) => entry.id === sourceId);
    if (!link || !unit.members.some((member) => member.id === link.memberId))
      throw new RenderFailure('reference');
    return link;
  };
  const groups = new Map<string, { reason: string; category: string | null; indexes: number[] }>();
  for (const [index, unit] of units.entries()) {
    const record = input.records[index];
    if (record.state.state === 'assessed') continue;
    if (!summary.unresolvedUnits.some((entry) => entry.unitId === unit.id))
      throw new RenderFailure('content');
    const gapKeys = summary.units[index].gaps
      .map((gap) => {
        const link = linkOf(unit, gap.sourceId);
        const { category, status, reasons } = link;
        return JSON.stringify([category, status, reasons, answeredCase(packet, link)]);
      })
      .sort();
    const key = JSON.stringify([
      record.state.reason,
      recovery(record.category),
      unit.memberCount,
      gapKeys,
    ]);
    const group = groups.get(key) ?? {
      reason: record.state.reason,
      category: record.category,
      indexes: [],
    };
    group.indexes.push(index);
    groups.set(key, group);
  }
  const retryAfter = input.retryAfter ?? null;
  for (const { reason, category, indexes } of groups.values()) {
    const [first] = indexes;
    const links = summary.units[first].gaps.map((gap) => linkOf(units[first], gap.sourceId));
    const tail = `${text(reason)} ${recovery(category)}`;
    const entries = indexes.map((index) => {
      const unit = units[index];
      const members = allNames(r, unit.members);
      return `${members} (${plural(unit.memberCount, 'changed update')})`;
    });
    const unit = units[first];
    // Gaps that share a status and reasons are stated once. A one-unit item with several
    // members keeps each gap with its member's name, since the gap belongs to that member.
    const named = indexes.length === 1 && unit.members.length > 1;
    const gapText = groupLinks(links, (link) =>
      JSON.stringify([
        named ? link.memberId : null,
        link.status,
        link.reasons,
        answeredCase(packet, link),
      ]),
    )
      .map((shared) => {
        const sentence = gapSentence(
          shared,
          indexes.length > 1,
          retryAfter,
          answeredCase(packet, shared[0]),
        );
        if (!named) return sentence;
        const member = unit.members.find((entry) => entry.id === shared[0].memberId);
        if (!member) throw new RenderFailure('reference');
        return `${packageName(member.name)}: ${sentence}`;
      })
      .join(' ');
    lines.push(`- ${entries.join('; ')}: ${tail}${gapText ? ` ${gapText}` : ''}`);
  }
  return lines;
}

const REQUIRED_CATEGORIES = ['upstream', 'vulnerability', 'malware', 'installScript'];

/**
 * Action-free lines for available required categories with no finding. Each package is named
 * once, on the line for the exact set of categories checked for it. A finding counts
 * against a category when its kind is that category or it cites one of the category's sources. The
 * kind is needed because a vulnerability finding cites its advisory, not the lookup that found it.
 */
function checkedNoneFoundLines(r: Review): string[][] {
  const attributed = new Set(
    r.units.flatMap((unit) =>
      unit.findings.flatMap((finding) =>
        [finding.kind, ...finding.references].map((key) => JSON.stringify([finding.memberId, key])),
      ),
    ),
  );
  const sets = new Map<string, { categories: string[]; members: Member[] }>();
  for (const unit of r.units)
    for (const member of unit.members) {
      const categories = REQUIRED_CATEGORIES.filter((category) => {
        const link = unit.evidenceLinks.find(
          (entry) => entry.memberId === member.id && entry.category === category,
        );
        return (
          link?.status === 'available' &&
          ![category, ...link.sourceIds].some((key) =>
            attributed.has(JSON.stringify([member.id, key])),
          )
        );
      });
      if (!categories.length) continue;
      const key = categories.join();
      const set = sets.get(key) ?? { categories, members: [] };
      set.members.push(member);
      sets.set(key, set);
    }
  return [...sets.values()].map(({ categories, members }) => {
    const others = categories.filter((category) => category !== 'upstream').map(readableLabel);
    const states = [
      // "None found" would suggest that no release exists.
      ...(others.length < categories.length ? ['upstream: release evidence read'] : []),
      ...(others.length ? [`${listOf(others)}: checked, none found`] : []),
    ];
    const packages = packageList(r, members);
    return [
      `- ${states.join('; ')} for ${packages.names}.`,
      ...packages.details(`checked for ${listOf(categories.map(readableLabel))}`),
    ];
  });
}

/** A collapsed section. `summary` is renderer-owned: Markdown escapes don't work inside it. */
function collapsed(summary: string, lines: readonly string[]): string[] {
  return ['', '<details>', `<summary>${summary}</summary>`, '', ...lines, '', '</details>'];
}

/** A whole collapsed section. The heading keeps it apart from the section above. */
function collapsedSection(name: string, summary: string, lines: readonly string[]): Section {
  return { name, lines: ['', `## ${name}`, ...collapsed(summary, lines)] };
}

/** Joins lines that may each have a list below; Markdown restarts only after a blank line. */
function stacked(items: readonly (readonly string[])[]): string[] {
  return items.flatMap((item, index) =>
    items[index - 1]?.at(-1) === '</details>' ? ['', ...item] : item,
  );
}

/**
 * The packages one line covers. `names` is what the line shows: each direct or unknown-role package,
 * each one `pinned` for its finding, and a count of the other transitive ones. When it counts any,
 * `details` lists every package; `about` finishes that list's title in renderer-owned words. `label`
 * writes a package in both places.
 */
function packageList(
  r: Review,
  members: readonly Member[],
  pinned: ReadonlySet<string> = new Set(),
  label: (member: Member) => string = (member) => displayName(r, member),
) {
  const all = members.map((member) => ({ name: label(member), member }));
  const shown = all.filter(({ member }) => pinned.has(member.id) || !isTransitive(r, member));
  const hidden = all.length - shown.length;
  const names = shown.map(({ name }) => name);
  return {
    names: hidden ? listOf([...names, plural(hidden, 'transitive update')]) : names.join(', '),
    details: (about: string, entries: readonly string[] = all.map(({ name }) => name)) =>
      hidden
        ? collapsed(
            `${all.length === 1 ? 'The update' : `All ${all.length} updates`} ${about}`,
            entries.map((entry) => `- ${entry}`),
          )
        : [],
  };
}

type Member = DecisionUnit['members'][number];

function isTransitive({ input }: Review, { id }: Member): boolean {
  const { changes } = input.coverage.inventory.packet;
  return changes.find((change) => change.id === id)?.role === 'transitive';
}

type Packet = DecisionCoverage['inventory']['packet'];
type Change = Packet['changes'][number];
type Declaration = Extract<Change, { basis: 'declaration' }>;

/** A tag from a URL path, or null when its percent-encoding is broken. */
function decodedTag(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

/** The release tag a side's mapping source proves. A title can be a release name, so only the URL counts. */
function provenTag(packet: Packet, memberId: string, side: 'base' | 'head', ref: string) {
  for (const { kind, status, provenance } of packet.sources) {
    if (kind !== 'metadata' || status !== 'available' || provenance.kind !== 'upstream') continue;
    if (
      !provenance.subjects.some(
        (subject) =>
          subject.memberId === memberId && subject.side === side && subject.value === ref,
      )
    )
      continue;
    const url = URL.parse(provenance.url);
    const tag = /^\/[^/]+\/[^/]+\/releases\/tag\/(.+)$/u.exec(url?.pathname ?? '')?.[1];
    if (url?.origin === 'https://github.com' && tag) return decodedTag(tag);
  }
  return null;
}

/** A ref as written, with a commit SHA shortened. */
function shownRef(value: Readonly<{ ref: string; refKind: string }>): string {
  return text(value.refKind === 'sha' ? value.ref.slice(0, SHORT_SHA_LENGTH) : value.ref);
}

function changeVersion(packet: Packet, change: Change, side: 'base' | 'head'): string | null {
  const value = side === 'base' ? change.from : change.to;
  if (!value || 'specifiers' in value) return null;
  if (!('ref' in value)) return text(value.version);
  const tag = provenTag(packet, change.id, side, value.ref);
  return tag === null ? shownRef(value) : text(tag);
}

/** What changed when both versions read the same, such as a tag now pinned by its commit. */
function sameVersionNote({ from, to }: Change): string {
  return from && to && 'ref' in from && 'ref' in to
    ? `written as ${shownRef(from)} → ${shownRef(to)}`
    : 'same version; its source or options changed';
}

type Side = NonNullable<Change['from'] | Change['to']>;

/** Where a change is made, with the lock path or marker when `others` are at the same place. */
function changePlace(side: Side, others: readonly Side[]): string {
  const place = changeLocation(side);
  if (others.filter((other) => changeLocation(other) === place).length < 2) return place;
  const detail = placeDetail(side);
  return detail ? `${place}, ${detail}` : place;
}

/** What tells apart two copies of a package at one place. */
function placeDetail(side: Side): string | null {
  return 'lockPath' in side ? side.lockPath : 'marker' in side ? side.marker : null;
}

/** A declared-range change; its dependency sections are named only when there are several. */
function declaredText({ from, to }: Declaration): string {
  const sections = new Set([from, to].flatMap((side) => Object.keys(side?.specifiers ?? {})));
  const ranges = (side: NonNullable<Declaration['from']>) =>
    Object.entries(side.specifiers)
      .map(
        ([section, range]) =>
          (range ? text(range) : 'any version') + (sections.size > 1 ? ` in ${section}` : ''),
      )
      .join(', ');
  if (from && to) return `declared ${ranges(from)} → ${ranges(to)}`;
  return to ? `newly declared ${ranges(to)}` : `no longer declared, was ${ranges(from!)}`;
}

/**
 * Each change with the declared range that joins it: the one for its own name, at its own top-level
 * install. An npm alias installs a package under another name, which has its own range.
 */
function joinedChanges(packet: Packet) {
  const declarations = packet.changes.filter((change): change is Declaration => 'basis' in change);
  const joined = new Map<string, Declaration>();
  for (const declaration of declarations) {
    const { root, name } = (declaration.to ?? declaration.from)!;
    const install = packet.changes.find((change) => {
      const side = change.to ?? change.from;
      return (
        !('basis' in change) &&
        change.role === 'direct' &&
        side &&
        'lockPath' in side &&
        side.root === root &&
        side.name === name &&
        side.lockPath === `node_modules/${name}`
      );
    });
    if (install) joined.set(install.id, declaration);
  }
  const hidden = new Set([...joined.values()].map(({ id }) => id));
  return packet.changes
    .filter(({ id }) => !hidden.has(id))
    .map((change) => ({ change, declaration: joined.get(change.id) }));
}

/** Reads digits as numbers, so step 2 comes before step 10. */
const inOrder = new Intl.Collator('en', { numeric: true });

/** How many updates there are, by role. An unknown role is never counted as direct. */
function roleCounts(roles: readonly Change['role'][]): string {
  const counts = (['direct', 'unknown', 'transitive'] as const)
    .map((role) => ({
      label: role === 'unknown' ? 'of unknown role' : role,
      count: roles.filter((entry) => entry === role).length,
    }))
    .filter(({ count }) => count);
  const [only] = counts;
  if (counts.length === 1 && only.label !== 'of unknown role')
    return plural(only.count, `${only.label} update`);
  return `${plural(roles.length, 'update')}: ${counts.map(({ count, label }) => `${count} ${label}`).join(', ')}`;
}

/** Every change's versions (SPEC-comment-disclosure, What changes): required, so never omitted. */
export function changeLines(packet: Packet): string[] {
  const entries = joinedChanges(packet).map(({ change, declaration }) => {
    const side = change.to ?? change.from;
    if (!side) throw new RenderFailure('reference');
    return { change, declaration, side, name: 'action' in side ? side.action : side.name };
  });
  if (!entries.length) return [];
  const line = ({ change, declaration, side, name }: (typeof entries)[number]) => {
    const same = entries.filter((entry) => entry.name === name);
    const local = same.filter((entry) => entry.change.ecosystem === change.ecosystem);
    const place = () =>
      changePlace(
        side,
        local.map((entry) => entry.side),
      );
    const qualifier = local.length > 1 ? `, ${text(place())}` : '';
    const label = `${packageName(name)}${same.length > 1 ? ` (${change.ecosystem}${qualifier})` : ''}`;
    if ('basis' in change) return `- ${label}: ${declaredText(change)}`;
    const versions = [changeVersion(packet, change, 'base'), changeVersion(packet, change, 'head')];
    const unchanged = versions[0] === versions[1];
    const notes = [
      ...(change.from ? [] : ['added']),
      ...(change.to ? [] : ['removed']),
      ...(unchanged ? [sameVersionNote(change)] : []),
      ...(declaration ? [declaredText(declaration)] : []),
    ];
    return `- ${label}: ${versions.filter((version) => version !== null).join(' → ')}${notes.length ? ` (${notes.join(', ')})` : ''}`;
  };
  const lines = entries
    .map((entry) => ({ name: entry.name, role: entry.change.role, line: line(entry) }))
    .sort((a, b) => byCodeUnit(a.name, b.name) || inOrder.compare(a.line, b.line));
  const visible = lines.filter(({ role }) => role !== 'transitive').map((entry) => entry.line);
  const transitive = lines.filter(({ role }) => role === 'transitive').map((entry) => entry.line);
  const joined = entries.filter(({ declaration }) => declaration).length;
  const total = `${roleCounts(entries.map((entry) => entry.change.role))}.`;
  return [
    '',
    '## What changes',
    '',
    joined
      ? `${total} Decision coverage also counts ${plural(joined, 'declared range')} listed here with an update.`
      : total,
    ...visible,
    ...(transitive.length
      ? collapsed(
          transitive.length === 1
            ? 'The transitive update'
            : `All ${transitive.length} transitive updates`,
          transitive,
        )
      : []),
  ];
}

function coverageLines(r: Review): string[] {
  const { counts, inventoryGaps } = r.input.coverage;
  const assessed = r.units.reduce(
    (sum, unit, index) => sum + (r.input.records[index].assessment ? unit.memberCount : 0),
    0,
  );
  const harmless = r.input.unavailableStages.filter(
    (stage) => !r.evidence.blockingStages.includes(stage),
  );
  return [
    '',
    '## Decision coverage',
    '',
    `${plural(counts.changedMembers, 'changed update')}: ${assessed} assessed, ${counts.changedMembers - assessed} unresolved.`,
    ...(counts.groupedUnits
      ? ['The updates in a direct-update group are assessed together, not one by one.']
      : []),
    ...stacked([
      ...checkedNoneFoundLines(r),
      ...harmless.map(({ stage, reason }) => [
        `- ${STAGES[stage].label} stopped early (${reasonText([reason])}), but only after it had reached every package.`,
      ]),
      ...inventoryGaps.map((gap) => [
        `- ${text(gap.ecosystem)}: ${reasonText(gap.reasons, INVENTORY_PHRASES)}. ${gap.nextActions.map(text).join(' ')}`,
      ]),
      ...releaseAgeLines(r),
      ...findingLines(r),
    ]),
  ];
}

function displayName(r: Review, member: DecisionUnit['members'][number]): string {
  const shared = r.units
    .flatMap((unit) => unit.members)
    .some((item) => item.id !== member.id && item.name === member.name);
  return shared
    ? `${packageName(member.name)} (${uncheckedQualifier(r, member)})`
    : packageName(member.name);
}

/**
 * The sentence after the names, without citations; findings with the same sentence share one
 * line whatever their citations (#412 link and finding compaction revision, item 1).
 */
function findingSentence(finding: DecisionUnit['findings'][number]): string {
  return ` — ${readableLabel(finding.kind)}: ${text(finding.rationale)} ${'applicability' in finding ? readableLabel(finding.applicability) : ''} ${'severity' in finding && finding.severity ? text(finding.severity) : ''}`;
}

/** `name` is how the line and its list write the package. */
type FindingMember = Readonly<{
  member: Member;
  name: string;
  citations: readonly string[];
  pinned: boolean;
}>;

/**
 * One finding line and any list below it; `about` finishes that list's title. The citations every
 * member shares end the line once. Each member keeps exactly its own citations beside its name, in
 * the list when there is one; without a list, members with the same citations are named together.
 */
function findingLine(
  r: Review,
  sentence: string,
  about: string,
  members: readonly FindingMember[],
): string[] {
  const shared = members[0].citations.filter((citation) =>
    members.every((member) => member.citations.includes(citation)),
  );
  const own = members.map(({ name, citations }) => ({
    name,
    citations: citations.filter((citation) => !shared.includes(citation)),
  }));
  const names = new Map(members.map(({ member, name }) => [member.id, name]));
  const packages = packageList(
    r,
    members.map(({ member }) => member),
    new Set(members.filter(({ pinned }) => pinned).map(({ member }) => member.id)),
    ({ id }) => names.get(id)!,
  );
  const end = `${sentence} ${shared.join(' ')}`.trimEnd();
  const details = packages.details(
    about,
    own.map(({ name, citations }) => [name, ...citations].join(' ')),
  );
  if (details.length) return [`- ${packages.names}${end}`, ...details];
  const groups = new Map<string, string[]>();
  for (const { name, citations } of own) {
    const key = citations.join(' ');
    groups.set(key, [...(groups.get(key) ?? []), name]);
  }
  const cited = [...groups].map(([citations, group]) =>
    `${group.join(', ')} ${citations}`.trimEnd(),
  );
  return [`- ${cited.join('; ')}${end}`];
}

/**
 * Whether a finding's package is named even when it is transitive: one that is or cites an
 * advisory, or a finding whose rule keeps its unit below `merge`. A release inside its age window
 * is only counted, because a large update can hold a hundred of them. Packages on one line can
 * differ: a license finding limits only an update whose license changed.
 */
function isPinned(
  packet: Packet,
  unit: Summary['units'][number],
  finding: DecisionUnit['findings'][number],
) {
  const citesAdvisory = () =>
    packet.sources.some(
      ({ id, kind }) =>
        (kind === 'advisory' || kind === 'malware') && finding.references.includes(id),
    );
  return (
    finding.kind === 'vulnerability' ||
    finding.kind === 'malware' ||
    citesAdvisory() ||
    unit.rules.some(
      (rule) =>
        rule.findingId === finding.id &&
        rule.rule !== 'recentRelease' &&
        rule.effectiveVerdict !== 'merge',
    )
  );
}

function findingCitations(
  input: DecisionBriefInput,
  unit: DecisionUnit,
  finding: DecisionUnit['findings'][number],
): string[] {
  if (!finding.references.length) throw new RenderFailure('reference');
  return finding.references.map((id) => {
    const source = input.coverage.inventory.packet.sources.find((item) => item.id === id);
    if (!source || !source.memberIds.includes(finding.memberId))
      throw new RenderFailure('reference');
    // A source naming both sides links the proposed document, so it is cited on that side.
    const sides =
      source.provenance.kind === 'upstream'
        ? source.provenance.subjects
            .filter((subject) => subject.memberId === finding.memberId)
            .map((subject) => subject.side)
        : [];
    const side =
      source.provenance.kind === 'file'
        ? source.provenance.revision
        : sides.includes('head')
          ? 'head'
          : sides[0];
    if (side !== 'base' && side !== 'head') throw new RenderFailure('reference');
    return reference(
      {
        kind: 'source',
        sourceId: id,
        memberId: finding.memberId,
        side,
        category: source.kind,
        url: source.provenance.kind === 'upstream' ? source.provenance.url : null,
      },
      unit,
      input,
      true,
    );
  });
}

/** What the comment says of each release-age result policy can record; `days` is the window. */
const RELEASE_AGES: Record<ReleaseAge['result'], (days: number) => string> = {
  inside: (days) => `still inside the ${days}-day window`,
  exempt: (days) => `inside the ${days}-day window, but exempt for fixing a verified advisory`,
  passed: (days) => `older than the ${days}-day minimum`,
};

/** One line for each release-age result policy recorded; the comment never works one out itself. */
function releaseAgeLines(r: Review): string[][] {
  const { input, units, summary } = r;
  const ages = summary.units.flatMap(({ releaseAges }, index) =>
    releaseAges.map((age) => {
      const finding = units[index].findings.find(({ id }) => id === age.findingId);
      const member = units[index].members.find(({ id }) => id === age.memberId);
      if (!finding || !member) throw new RenderFailure('reference');
      return { ...age, member, citations: findingCitations(input, units[index], finding) };
    }),
  );
  return (['inside', 'exempt', 'passed'] as const).flatMap((result) => {
    const group = ages.filter((age) => age.result === result);
    if (!group.length) return [];
    const state = RELEASE_AGES[result](summary.policy.minimumReleaseAgeDays);
    const inside = result === 'inside';
    const last = Math.max(...group.map((age) => age.windowEndsAt));
    // A rerun changes nothing when the repository lets a fresh release merge.
    const rerun = inside && summary.policy.verdicts.recentRelease !== 'merge';
    const action = rerun ? ` Rerun CI after ${utcMinute(minuteAfter(last))}.` : '';
    // A package has one entry, dated by its latest release when it has several findings.
    const members = new Map<string, FindingMember>();
    for (const { member } of group) {
      const own = group.filter((age) => age.member === member);
      const latest = own.reduce((a, b) => (b.publishedAt > a.publishedAt ? b : a));
      const published = new Date(latest.publishedAt).toISOString().slice(0, ISO_DATE_TIME.day[1]);
      // Several tags can share an Action's commit; the collector dates it by the first release.
      const first =
        member.ecosystem === 'actions' ? ', the first release of this version at its commit' : '';
      const ends = inside ? `, window ends ${utcMinute(minuteAfter(latest.windowEndsAt))}` : '';
      members.set(member.id, {
        member,
        name: `${displayName(r, member)} (published ${published}${first}${ends})`,
        citations: [...new Set(own.flatMap(({ citations }) => citations))],
        pinned: false,
      });
    }
    return [
      findingLine(r, ` — release age: ${state}.${action}`, `with a release ${state}`, [
        ...members.values(),
      ]),
    ];
  });
}

function findingLines(r: Review): string[][] {
  const { input, units, summary } = r;
  // The release-age lines already show these, unless the finding also reports a deprecation.
  const settled = new Set(
    summary.units.flatMap(({ releaseAges }) => releaseAges.map(({ findingId }) => findingId)),
  );
  const groups = new Map<
    string,
    { finding: DecisionUnit['findings'][number]; members: Map<string, FindingMember> }
  >();
  for (const [index, unit] of units.entries()) {
    for (const finding of unit.findings) {
      const member = unit.members.find((item) => item.id === finding.memberId);
      if (!member) throw new RenderFailure('reference');
      if (settled.has(finding.id) && !('deprecated' in finding && finding.deprecated)) continue;
      const citations = findingCitations(input, unit, finding);
      const sentence = findingSentence(finding);
      const group = groups.get(sentence) ?? { finding, members: new Map() };
      const entry = group.members.get(member.id);
      const all = new Set([...(entry?.citations ?? []), ...citations]);
      const pinned =
        entry?.pinned || isPinned(input.coverage.inventory.packet, summary.units[index], finding);
      group.members.set(member.id, {
        member,
        name: displayName(r, member),
        citations: [...all],
        pinned,
      });
      groups.set(sentence, group);
    }
  }
  return [...groups].map(([sentence, { finding, members }]) =>
    findingLine(r, sentence, `with this ${readableLabel(finding.kind)} finding`, [
      ...members.values(),
    ]),
  );
}

/** The lines that name an assessed update and its versions. */
function assessedUpdate(input: DecisionBriefInput, unit: DecisionUnit): string[] {
  const { changes } = input.coverage.inventory.packet;
  const versions = ({ id, currentVersion, proposedVersion }: Member) => {
    const change = changes.find((entry) => entry.id === id);
    return change && 'basis' in change
      ? declaredText(change)
      : `${text(currentVersion ?? 'unknown')} → ${text(proposedVersion ?? 'unknown')}`;
  };
  if (unit.kind === 'direct_group')
    return [
      `- **Direct-update group** (${unit.ecosystem}; ${plural(unit.memberCount, 'changed update')})`,
      ...unit.members.map((member) => `  - ${packageName(member.name)}: ${versions(member)}`),
    ];
  const [member] = unit.members;
  const change = changes.find(({ id }) => id === member.id);
  return [
    `- **${packageName(member.name)}** (${unit.ecosystem}, ${text(change?.role ?? 'unknown')}): ${versions(member)}`,
  ];
}

function assessmentSections({ input, units, summary }: Review): Section[] {
  const { assessedUnits } = input.coverage.counts;
  if (!assessedUnits) return [];
  const lines: string[] = [];
  for (const [index, unit] of units.entries()) {
    const assessment = input.records[index].assessment;
    if (!assessment) continue;
    const evaluation = summary.units[index];
    lines.push(...assessedUpdate(input, unit));
    const cited = assessment.reason.references;
    const citations = modelCitations(cited, unit, input);
    const upstream = assessmentSource(unit, input);
    if (upstream && !cited.some((ref) => reference(ref, unit, input) === upstream))
      citations.push(upstream);
    lines.push(`  - Assessment: ${text(assessment.reason.text)}`);
    lines.push(
      `  - [Policy](<${POLICY_GUIDE_URL}>): ${readableLabel(evaluation.effectiveCeiling)}${isStricter(assessment, evaluation) ? `; model: ${readableLabel(assessment.verdict)}` : ''}; evidence: ${evaluation.gaps.length ? 'partial' : 'complete'}. ${citations.join(' ')}`,
    );
  }
  const summaryText = `${plural(assessedUnits, 'assessment')}, with reasons, policy results, and sources`;
  return [collapsedSection('Package assessments', summaryText, lines)];
}

type Assessment = NonNullable<UnitRecord['assessment']>;

/**
 * Whether the model asks for follow-ups on a unit that policy would merge. Validation lets it go no
 * further than that: a hold needs a policy hold to cite.
 */
function isStricter({ verdict }: Assessment, unit: Summary['units'][number]): boolean {
  return verdict === 'merge_with_followups' && unit.effectiveCeiling === 'merge';
}

/** Every assessed update's gaps, grouped by category, status, reasons, and answered case. */
function gapGroups({ input, units, summary }: Review) {
  const groups = new Map<
    string,
    {
      link: EvidenceLink;
      answered: AnsweredCase | null;
      members: Map<string, Member>;
    }
  >();
  for (const [index, unit] of units.entries()) {
    if (!input.records[index].assessment) continue;
    for (const gap of summary.units[index].gaps) {
      const link = unit.evidenceLinks.find((entry) => entry.id === gap.sourceId);
      const member = unit.members.find((entry) => entry.id === link?.memberId);
      if (!link || !member) throw new RenderFailure('reference');
      const answered = answeredCase(input.coverage.inventory.packet, link);
      const key = JSON.stringify([link.category, link.status, link.reasons, answered]);
      const group = groups.get(key) ?? { link, answered, members: new Map() };
      group.members.set(member.id, member);
      groups.set(key, group);
    }
  }
  return [...groups.values()].map(({ link, answered, members }) => ({
    link,
    answered,
    members: [...members.values()],
    sentence: gapSentence([link], members.size > 1, input.retryAfter ?? null, answered),
  }));
}

/** One line for each group of gaps. The list's title keeps the raw reasons. */
function gapLines(r: Review): string[][] {
  return gapGroups(r).map(({ link, members, sentence }) => {
    const packages = packageList(r, members);
    const reasons = link.reasons.map(readableLabel).join(', ');
    return [
      `- ${packages.names}: ${sentence}`,
      ...packages.details(
        `with this ${readableLabel(link.category)} gap${reasons ? ` (${reasons})` : ''}`,
      ),
    ];
  });
}

type UnitFollowups = Readonly<{ unit: DecisionUnit; followups: Assessment['followups'] }>;

function unitFollowups({ input, units }: Review): UnitFollowups[] {
  return units.flatMap((unit, index) => {
    const followups = input.records[index].assessment?.followups ?? [];
    return followups.length ? [{ unit, followups }] : [];
  });
}

/** Whether a unit's follow-ups are in the collapsed list, because all its updates are transitive. */
function isHidden(r: Review, { unit }: UnitFollowups): boolean {
  return unit.members.every((member) => isTransitive(r, member));
}

function allNames(r: Review, members: readonly Member[]): string {
  return members.map((member) => displayName(r, member)).join(', ');
}

/** One update's follow-ups after `names`; the model text is unchanged. */
function followupItem(r: Review, names: string, { unit, followups }: UnitFollowups): string[] {
  const lines = followups.map(
    ({ description, references }) =>
      `${text(description)} ${modelCitations(references, unit, r.input, { short: true }).join(' ')}`,
  );
  if (lines.length === 1) return [`- ${names}: ${lines[0]}`];
  return [`- ${names}:`, ...lines.map((line) => `  - ${lineStart(line)}`)];
}

/** Follow-ups on direct updates, each visible, with a group's packages listed below. */
function directFollowups(r: Review, entries: readonly UnitFollowups[]): string[][] {
  return entries.map((entry) => {
    const packages = packageList(r, entry.unit.members);
    return [...followupItem(r, packages.names, entry), ...packages.details('in this group')];
  });
}

/**
 * Follow-ups on transitive updates: both counts, over one list grouped by package. With gaps in the
 * same section, the line says that they are listed apart.
 */
function transitiveFollowups(
  r: Review,
  entries: readonly UnitFollowups[],
  hasGaps: boolean,
): string[][] {
  if (!entries.length) return [];
  const total = entries.reduce((sum, { followups }) => sum + followups.length, 0);
  return [
    [
      `- ${plural(total, 'follow-up')} on ${plural(entries.length, 'transitive update')}.${hasGaps ? ' This review lists its own evidence gaps separately.' : ''}`,
      ...collapsed(
        total === 1
          ? 'The follow-up on a transitive update'
          : `All ${total} follow-ups on transitive updates`,
        entries.flatMap((entry) => followupItem(r, allNames(r, entry.unit.members), entry)),
      ),
    ],
  ];
}

/** Says where the model is stricter than policy; Package assessments does too, but can be omitted. */
function stricterLines(r: Review): string[][] {
  const members = r.units.flatMap((unit, index) => {
    const { assessment } = r.input.records[index];
    return assessment && isStricter(assessment, r.summary.units[index]) ? unit.members : [];
  });
  if (!members.length) return [];
  const packages = packageList(r, members);
  return [
    [
      `- ${packages.names}: the review policy allows a plain merge of ${members.length === 1 ? 'this update' : 'these updates'}. The AI model recommends merging with the follow-ups below instead.`,
      ...packages.details('where the model is stricter than policy'),
    ],
  ];
}

function followupLines(r: Review): string[] {
  const gaps = gapLines(r);
  const entries = unitFollowups(r);
  if (!gaps.length && !entries.length) return [];
  return [
    '',
    '## Non-blocking follow-ups',
    '',
    ...stacked([
      ...gaps,
      ...stricterLines(r),
      ...directFollowups(
        r,
        entries.filter((entry) => !isHidden(r, entry)),
      ),
      ...transitiveFollowups(
        r,
        entries.filter((entry) => isHidden(r, entry)),
        gaps.length > 0,
      ),
    ]),
  ];
}

function capabilityLine(
  { input }: Review,
  capability: NonNullable<UnitRecord['assessment']>['newFunctionality'][number],
  unit: DecisionUnit,
): string {
  if (unit.kind === 'direct_group' && capability.memberId !== unit.anchorId)
    throw new RenderFailure('reference');
  const source = reference(
    {
      kind: 'source',
      sourceId: capability.sourceId,
      memberId: capability.memberId,
      side: 'head',
      category: 'upstream',
      url: capability.sourceUrl,
    },
    unit,
    input,
  );
  const context =
    capability.contextId && capability.contextPath
      ? reference(
          {
            kind: 'context',
            contextId: capability.contextId,
            memberId: capability.memberId,
            path: capability.contextPath,
          },
          unit,
          input,
        )
      : '';
  if (capability.usefulness !== 'not_relevant' && (!capability.action || !context))
    throw new RenderFailure('content');
  return `- ${lineStart(text(capability.feature))} ${capability.action ? text(capability.action) : ''} ${text(capability.rationale)} ${context} ${source}`;
}

function capabilitySections(r: Review): Section[] {
  const { input, units } = r;
  const capabilities = input.records.flatMap(
    (record, index) =>
      record.assessment?.newFunctionality.map((capability) => ({
        capability,
        unit: units[index],
      })) ?? [],
  );
  const sections: Section[] = [];
  for (const [kind, name, purpose] of [
    ['use_now', 'New capabilities to adopt now', null],
    ['consider_later', 'Consider later', 'to consider later'],
    ['not_relevant', 'Not relevant', 'judged not relevant'],
  ] as const) {
    const entries = capabilities.filter(({ capability }) => capability.usefulness === kind);
    if (!entries.length) continue;
    const lines = entries.map(({ capability, unit }) => capabilityLine(r, capability, unit));
    sections.push(
      purpose
        ? collapsedSection(name, `${plural(entries.length, 'new feature')} ${purpose}`, lines)
        : { name, lines: ['', `## ${name}`, '', ...lines] },
    );
  }
  return sections;
}

function uncheckedQualifier({ input, units }: Review, member: Member): string {
  const copies = units
    .flatMap((unit) => unit.members)
    .filter((item) => item.name === member.name && item.ecosystem === member.ecosystem);
  if (copies.length < 2) return member.ecosystem;
  const describe = ({ id, proposedVersion, currentVersion }: Member) => {
    const change = input.coverage.inventory.packet.changes.find((item) => item.id === id);
    const side = change?.to ?? change?.from;
    if (!change || !side) throw new RenderFailure('reference');
    const version =
      'basis' in change ? 'declared range' : (proposedVersion ?? currentVersion ?? 'unknown');
    return { side, place: `${changeLocation(side)}, ${version}` };
  };
  const { side, place } = describe(member);
  const tied = copies.filter((copy) => describe(copy).place === place).length > 1;
  const detail = tied ? placeDetail(side) : null;
  return [member.ecosystem, text(place), ...(detail ? [text(detail)] : [])].join(', ');
}

function uncheckedSections(r: Review): Section[] {
  const { input, units, summary } = r;
  const licenseFailures = input.signalAttempts.filter(
    (attempt) => attempt.category === 'license' && attempt.outcome !== 'available',
  );
  const unchecked = summary.units.flatMap((unit, index) =>
    unit.uncheckedSignals.map((signal) => ({ unit: units[index], signal })),
  );
  if (!licenseFailures.length && !unchecked.length) return [];
  const groups = new Map<string, { member: Member; details: Map<string, string[]> }>();
  const kinds = new Set<string>();
  function add(member: Member, kind: string, detail: string, side = '') {
    kinds.add(kind);
    let group = groups.get(member.id);
    if (!group) {
      group = { member, details: new Map() };
      groups.set(member.id, group);
    }
    const labels = group.details.get(detail) ?? [];
    labels.push(`${kind}${side}`);
    group.details.set(detail, labels);
  }
  for (const { unit, signal } of unchecked) {
    const link = unit.evidenceLinks.find((entry) => entry.id === signal.sourceId);
    const member = unit.members.find((entry) => entry.id === link?.memberId);
    if (!link || !member) throw new RenderFailure('reference');
    const reasons = link.reasons.map(readableLabel).join(', ') || readableLabel(signal.reason);
    add(member, readableLabel(signal.signal), `${reasons}; ${readableLabel(link.status)}`);
  }
  for (const attempt of licenseFailures) {
    const unit = units.find((candidate) => candidate.memberIds.includes(attempt.memberId));
    const member = unit?.members.find((candidate) => candidate.id === attempt.memberId);
    if (!member) throw new RenderFailure('reference');
    const side = attempt.side === 'head' ? 'proposed' : 'base';
    const reasons = attempt.reasons.map(readableLabel).join(', ') || 'not checked';
    add(member, 'license', `${reasons}; ${readableLabel(attempt.outcome)}`, ` (${side})`);
  }
  const lines: string[] = [];
  for (const { member, details } of groups.values()) {
    lines.push(`- **${packageName(member.name)}** (${uncheckedQualifier(r, member)})`);
    for (const [detail, labels] of details) lines.push(`  - ${labels.join(', ')}: ${detail}.`);
  }
  const names = listOf([...kinds].sort(byCodeUnit));
  const summaryText = `Optional signals not checked for ${plural(groups.size, 'update')} (${names})`;
  const section = collapsedSection('Unchecked signals', summaryText, lines);
  return [{ ...section, omitted: `Unchecked signals (${names})` }];
}

function renderNonempty(input: DecisionBriefInput, binding: ReviewBinding): DecisionBriefResult {
  if (!consistentReview(input)) throw new RenderFailure('content');
  const units = input.coverage.inventory.units;
  const summary = input.coverage.policyProvenance.assessments;
  validateSignals(input);
  const r: Review = {
    input,
    binding,
    units,
    summary,
    evidence: requiredEvidence(input.coverage, input.unavailableStages),
    ...collectHolds(input, units, summary),
  };
  validateHolds(r);
  const head = [
    ...headerLines(r, 'review'),
    ...blockerLines(r),
    ...queueLines(r),
    ...changeLines(input.coverage.inventory.packet),
    ...coverageLines(r),
  ];
  return fitComment(
    head,
    assessmentSections(r),
    followupLines(r),
    [...capabilitySections(r), ...uncheckedSections(r)],
    { head: headerLines(r, 'digest'), entries: digestEntries(r) },
  );
}

/** Render an attributed review body; publication readiness is decided by the caller. */
export function renderDecisionBrief(input: DecisionBriefInput): DecisionBriefResult {
  try {
    const binding = parseReviewBinding(input.binding);
    if (
      !binding ||
      !isDeepStrictEqual(binding, parseReviewBinding(input.signalBinding)) ||
      !/^[a-z0-9-]+$/u.test(binding.repository.owner) ||
      !/^[a-z0-9._-]+$/u.test(binding.repository.name) ||
      !isDeepStrictEqual(binding, input.coverage.inventory.packet.binding) ||
      !isDeepStrictEqual(
        formDecisionUnits(input.coverage.inventory.packet),
        input.coverage.inventory,
      ) ||
      !utcTimestamp(input.generatedAt) ||
      (input.retryAfter ?? null) !== input.coverage.inventory.packet.retryAfter ||
      (input.reviewDigest !== undefined && !/^[a-f\d]{64}$/u.test(input.reviewDigest))
    )
      return { ok: false, category: 'input' };
    const { counts, inventoryGaps, outcome } = input.coverage;
    if (outcome.kind !== 'empty_inventory') return renderNonempty(input, binding);
    if (
      input.analysisUnavailable ||
      input.records.length !== 0 ||
      input.signalAttempts.length !== 0 ||
      input.coverage.inventory.units.length !== 0 ||
      input.coverage.inventory.packet.changes.length !== 0 ||
      counts.changedMembers !== 0 ||
      counts.units !== 0 ||
      counts.assessedUnits !== 0 ||
      counts.unresolvedUnits !== 0 ||
      counts.groupedUnits !== 0 ||
      counts.standaloneUnits !== 0 ||
      inventoryGaps.length !== 0 ||
      Object.values(input.coverage.inventory.packet.coverage).some(
        (entry) => entry.status === 'partial' || entry.status === 'unavailable',
      )
    )
      return { ok: false, category: 'content' };
    const { complete, blockingStages } = requiredEvidence(input.coverage, input.unavailableStages);
    const next = complete
      ? 'No dependency action is needed.'
      : stageAction(blockingStages[0], input.retryAfter ?? null);
    const body = [
      ...metadataLines(input, binding),
      'No dependency changes to review.',
      '',
      `**Next action:** ${next}`,
      '',
      `Required evidence: ${complete ? 'Complete' : 'Incomplete'}; 0 changed updates.`,
      '',
      ...attributionLines(input, binding),
    ].join('\n');
    return body.length <= limit('comment.maxBodyCodeUnits')
      ? { ok: true, body }
      : { ok: false, category: 'size' };
  } catch (error) {
    return { ok: false, category: error instanceof RenderFailure ? error.category : 'input' };
  }
}
