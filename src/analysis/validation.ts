import { VERDICTS, type Verdict } from '../config.js';
import { freeze, isPlainObject } from '../evidence/common.js';
import { changeLocation, type DecisionUnit } from '../units.js';
import type { BatchSnapshot } from './projection.js';
import type { AnalysisCategory, AnalysisFailure } from './contract.js';

export type ResolvedReference =
  | Readonly<{
      kind: 'source';
      sourceId: string;
      memberId: string;
      side: 'base' | 'head';
      category: string;
      url: string | null;
      /** The model named the other side; the comment then says which version the source covers. */
      sideCorrected?: true;
    }>
  | Readonly<{ kind: 'context'; contextId: string; memberId: string; path: string }>;
export type Claim = Readonly<{ text: string; references: readonly ResolvedReference[] }>;
export type ValidatedBlocker = Readonly<{
  holdId: string;
  reason: string;
  impact: string;
  evidence: readonly Claim[];
  remediation: readonly string[];
  validation: readonly string[];
}>;
export type ValidatedFollowup = Readonly<{
  description: string;
  blocking: false;
  references: readonly ResolvedReference[];
}>;
export type ValidatedCapability = Readonly<{
  kind: 'new_capability';
  memberId: string;
  feature: string;
  sourceId: string;
  sourceUrl: string;
  usefulness: 'use_now' | 'consider_later' | 'not_relevant';
  action: string | null;
  contextId: string | null;
  contextPath: string | null;
  contextStatus: BatchSnapshot['inventory']['packet']['context']['status'];
  contextReasons: readonly string[];
  contextExcerptTruncated: boolean | null;
  rationale: string;
}>;
export type ValidatedAssessment = Readonly<{
  unitId: string;
  verdict: Verdict;
  reason: Claim;
  findingIds: readonly string[];
  blockers: readonly ValidatedBlocker[];
  followups: readonly ValidatedFollowup[];
  newFunctionality: readonly ValidatedCapability[];
}>;
export type AnalysisResult =
  | Readonly<{
      kind: 'validated';
      batchId: string;
      unitIds: readonly string[];
      assessments: readonly ValidatedAssessment[];
    }>
  | Readonly<{
      kind: 'failed';
      category: AnalysisCategory;
      attempted: true;
      batchId: string;
      unitIds: readonly string[];
    }>
  | AnalysisFailure;

export function rejectedAnalysis(
  snapshot: BatchSnapshot,
  category: AnalysisCategory,
): AnalysisResult {
  return freeze({
    kind: 'failed',
    category,
    attempted: true,
    batchId: snapshot.batchId,
    unitIds: snapshot.selected.map((unit) => unit.id),
  });
}

class ValidationError extends Error {
  constructor(readonly category: AnalysisCategory) {
    super(category);
  }
}
function check(value: unknown, category: AnalysisCategory = 'schema'): asserts value {
  if (!value) throw new ValidationError(category);
}
function object(value: unknown, keys: readonly string[]): Record<string, unknown> {
  check(isPlainObject(value));
  check(
    Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key)),
  );
  return value;
}
function list(value: unknown, limit: number): unknown[] {
  check(Array.isArray(value) && value.length <= limit);
  return value;
}
function text(value: unknown, bytes: number): string {
  check(typeof value === 'string' && value.trim().length > 0 && Buffer.byteLength(value) <= bytes);
  return value;
}
function unique<T>(values: T[]): T[] {
  check(new Set(values.map((value) => JSON.stringify(value))).size === values.length, 'reference');
  return values;
}
type Scope = Readonly<{
  snapshot: BatchSnapshot;
  unit: DecisionUnit;
  names: ReadonlyMap<string, string>;
}>;

/**
 * A unit or member alias as a whole token, not part of a longer name, path, version or range such
 * as `m0–m3`, whose two names would hide the updates between them. An alias without a digit, such
 * as `ms` or `up`, can be an ordinary word, so it never matches.
 */
const LEAKED_ALIAS =
  /(?<![\p{L}\p{M}\p{N}_@/.+~–—-])[um](?=[a-z]*\d)[\da-z]+(?![\p{L}\p{M}\p{N}_]|[@/.+~–—-][\p{L}\p{M}\p{N}_])/gu;

/** The name that replaces each unit and member alias of the batch if one leaks into prose. */
function aliasNames({ units, members }: BatchSnapshot): ReadonlyMap<string, string> {
  const updates = units.flatMap((unit) => unit.value.members);
  const packages = new Set(updates.map(({ name }) => name));
  const names = new Map(
    members.map(({ id, value }) => {
      const { name, ecosystem, proposedVersion, currentVersion } = updates.find(
        (update) => update.id === id,
      )!;
      const shared = updates.some((update) => update.id !== id && update.name === name);
      const location = changeLocation((value.to ?? value.from)!);
      const version =
        'basis' in value ? 'declared range' : (proposedVersion ?? currentVersion ?? 'unknown');
      return [id, shared ? `${name} (${ecosystem}, ${location}, ${version})` : name];
    }),
  );
  return new Map(
    [
      ...members.map(({ alias, id }) => [alias, names.get(id)!] as const),
      ...units.map(({ alias, value: { anchorId, memberIds } }) => {
        const name = names.get(anchorId ?? memberIds[0])!;
        return [alias, anchorId ? `the group for ${name}` : name] as const;
      }),
      // A token that is also a package's name in this batch already names that package.
    ].filter(([alias]) => !packages.has(alias)),
  );
}

/**
 * A prose field with leaked aliases replaced by package names. When the names would pass the
 * field's limit, only a single-update unit's own aliases are replaced, with "it"; "it" could name
 * the wrong package anywhere else.
 */
function prose(value: unknown, bytes: number, { snapshot, unit, names }: Scope): string {
  const received = text(value, bytes);
  const named = received.replace(LEAKED_ALIAS, (alias) => names.get(alias) ?? alias);
  if (Buffer.byteLength(named) <= bytes) return named;
  const own = [...snapshot.units, ...snapshot.members]
    .filter(({ id }) => id === unit.id || unit.memberIds.includes(id))
    .map(({ alias }) => alias);
  return received.replace(LEAKED_ALIAS, (alias) =>
    unit.memberIds.length === 1 && names.has(alias) && own.includes(alias) ? 'it' : alias,
  );
}

function member(scope: Scope, alias: unknown) {
  const entry = scope.snapshot.members.find((item) => item.alias === alias);
  check(entry && scope.unit.memberIds.includes(entry.id), 'reference');
  return entry;
}
function sourceReference(
  value: unknown,
  scope: Scope,
): Extract<ResolvedReference, { kind: 'source' }> {
  const ref = object(value, ['kind', 'sourceId', 'memberId', 'side', 'category']);
  const change = member(scope, ref.memberId);
  const source = scope.snapshot.sources.find((entry) => entry.alias === ref.sourceId);
  check(
    source && source.value.memberIds.includes(change.id) && source.value.status !== 'unavailable',
    'reference',
  );
  check(ref.side === 'base' || ref.side === 'head', 'reference');
  const side = ref.side === 'base' ? change.value.from : change.value.to;
  check(side, 'reference');
  // A category must name one of the change's evidence keys or the source's kind, a fixed set, so
  // any other value fails below; the reply's own byte cap bounds its length.
  check(typeof ref.category === 'string' && ref.category.trim().length > 0);
  const category = ref.category;
  const categorySources = change.value.evidence[category]?.sourceIds ?? [];
  const findingSource = scope.unit.findings.some(
    (finding) => finding.memberId === change.id && finding.references.includes(source.id),
  );
  const inventorySource = source.value.provenance.kind === 'file' && side.sourceId === source.id;
  check(
    categorySources.includes(source.id) ||
      (category === source.value.kind && (findingSource || inventorySource)),
    'reference',
  );
  const provenance = source.value.provenance;
  let url: string | null = null;
  if (provenance.kind === 'upstream') {
    const version = 'ref' in side ? side.ref : 'version' in side ? side.version : null;
    check(
      provenance.subjects.some(
        (subject) =>
          subject.memberId === change.id && subject.side === ref.side && subject.value === version,
      ),
      'reference',
    );
    url = provenance.url;
  } else {
    check(provenance.kind === 'file' && provenance.revision === ref.side, 'reference');
  }
  return {
    kind: 'source',
    sourceId: source.id,
    memberId: change.id,
    side: ref.side,
    category,
    url,
  };
}
function contextFact(value: unknown, scope: Scope) {
  const ref = object(value, ['kind', 'contextId', 'memberId']);
  const change = member(scope, ref.memberId);
  const fact = scope.snapshot.contexts.find((entry) => entry.alias === ref.contextId);
  check(
    fact &&
      fact.value.memberId === change.id &&
      ['available', 'partial'].includes(fact.value.status),
    'reference',
  );
  return fact;
}
function contextReference(
  value: unknown,
  scope: Scope,
): Extract<ResolvedReference, { kind: 'context' }> {
  const fact = contextFact(value, scope);
  return {
    kind: 'context',
    contextId: fact.id,
    memberId: fact.value.memberId,
    path: fact.value.path,
  };
}
/** A source reference as named, or on the other side when only that side passes every check. */
function repairedSource(
  value: Record<string, unknown>,
  scope: Scope,
): Extract<ResolvedReference, { kind: 'source' }> {
  try {
    return sourceReference(value, scope);
  } catch (error) {
    if (!(error instanceof ValidationError)) throw error;
    if (value.side !== 'base' && value.side !== 'head') throw error;
    const side = value.side === 'base' ? 'head' : 'base';
    try {
      return { ...sourceReference({ ...value, side }, scope), sideCorrected: true };
    } catch {
      throw error;
    }
  }
}
/** Keeps the first of any equal references, marked if any of them had its side corrected. */
function merged(references: readonly ResolvedReference[]): ResolvedReference[] {
  const kept = new Map<string, ResolvedReference>();
  for (const reference of references) {
    const key = JSON.stringify({ ...reference, sideCorrected: undefined });
    if (!kept.has(key) || 'sideCorrected' in reference) kept.set(key, reference);
  }
  return [...kept.values()];
}
/**
 * One list of references, after the only repairs a reply gets (SPEC-mistral-transport.md, Citation
 * Repair Amendment): the fields decide `kind`, and a swapped `side` is corrected.
 */
function references(value: unknown, scope: Scope): ResolvedReference[] {
  return merged(
    list(value, scope.snapshot.limits.references).map((entry) => {
      check(isPlainObject(entry) && typeof entry.kind === 'string');
      return Object.hasOwn(entry, 'sourceId')
        ? repairedSource(entry, scope)
        : contextReference(entry, scope);
    }),
  );
}
function claim(value: unknown, scope: Scope): Claim {
  const entry = object(value, ['text', 'references']);
  return {
    text: prose(entry.text, scope.snapshot.limits.textBytes, scope),
    references: references(entry.references, scope),
  };
}
function steps(value: unknown, scope: Scope): string[] {
  const entries = list(value, scope.snapshot.limits.steps);
  check(entries.length > 0);
  return entries.map((entry) => prose(entry, scope.snapshot.limits.textBytes, scope));
}
function blocker(value: unknown, scope: Scope): ValidatedBlocker {
  const entry = object(value, [
    'holdId',
    'reason',
    'impact',
    'evidence',
    'remediation',
    'validation',
  ]);
  const hold = scope.snapshot.holds.find((item) => item.alias === entry.holdId);
  check(hold && hold.value.unitId === scope.unit.id, 'policy');
  const evidence = list(entry.evidence, scope.snapshot.limits.references).map((item) =>
    claim(item, scope),
  );
  const findingId = hold.value.trace.findingId;
  if (findingId) {
    const finding = scope.unit.findings.find((item) => item.id === findingId)!;
    check(
      evidence.some((item) =>
        item.references.some(
          (ref) =>
            ref.kind === 'source' &&
            ref.memberId === finding.memberId &&
            finding.references.includes(ref.sourceId),
        ),
      ),
      'reference',
    );
  } else {
    check(hold.value.trace.rule === 'incompleteEvidence' && hold.value.trace.sourceId, 'policy');
  }
  return {
    holdId: hold.id,
    reason: prose(entry.reason, scope.snapshot.limits.textBytes, scope),
    impact: prose(entry.impact, scope.snapshot.limits.textBytes, scope),
    evidence,
    remediation: steps(entry.remediation, scope),
    validation: steps(entry.validation, scope),
  };
}
function followup(value: unknown, scope: Scope): ValidatedFollowup {
  const entry = object(value, ['description', 'blocking', 'references']);
  check(entry.blocking === false);
  return {
    description: prose(entry.description, scope.snapshot.limits.followupBytes, scope),
    blocking: false,
    references: references(entry.references, scope),
  };
}

function capability(value: unknown, scope: Scope): ValidatedCapability {
  const entry = object(value, [
    'kind',
    'memberId',
    'feature',
    'sourceId',
    'usefulness',
    'action',
    'contextId',
    'rationale',
  ]);
  check(entry.kind === 'new_capability');
  check(
    entry.usefulness === 'use_now' ||
      entry.usefulness === 'consider_later' ||
      entry.usefulness === 'not_relevant',
  );
  const change = member(scope, entry.memberId);
  check(scope.unit.kind !== 'direct_group' || scope.unit.anchorId === change.id, 'reference');
  const source = sourceReference(
    {
      kind: 'source',
      sourceId: entry.sourceId,
      memberId: entry.memberId,
      side: 'head',
      category: 'upstream',
    },
    scope,
  );
  check(source.url !== null, 'reference');
  const action =
    entry.action === null ? null : prose(entry.action, scope.snapshot.limits.textBytes, scope);
  const fact =
    entry.contextId === null
      ? null
      : contextFact(
          { kind: 'context', contextId: entry.contextId, memberId: entry.memberId },
          scope,
        );
  if (entry.usefulness !== 'not_relevant') check(action && fact, 'reference');
  const contextState = scope.snapshot.inventory.packet.context;
  const dependency = contextState.dependencies.find((item) => item.id === change.id);
  return {
    kind: 'new_capability',
    memberId: change.id,
    feature: prose(entry.feature, scope.snapshot.limits.featureBytes, scope),
    sourceId: source.sourceId,
    sourceUrl: source.url,
    usefulness: entry.usefulness,
    action,
    contextId: fact?.id ?? null,
    contextPath: fact?.value.path ?? null,
    contextStatus:
      dependency?.status ?? (contextState.status === 'disabled' ? 'disabled' : 'unavailable'),
    contextReasons: dependency?.reasons ?? contextState.reasons,
    contextExcerptTruncated: fact?.value.excerptTruncated ?? null,
    rationale: prose(entry.rationale, scope.snapshot.limits.textBytes, scope),
  };
}

/**
 * Whether an evidence gap alone sets the unit's `merge_with_followups` ceiling. The comment already
 * gives each gap's action, so the model has nothing to add.
 */
function gapOnly({ effectiveCeiling, rules }: BatchSnapshot['policy']['units'][number]): boolean {
  return (
    effectiveCeiling === 'merge_with_followups' &&
    rules
      .filter((trace) => trace.effectiveVerdict === effectiveCeiling)
      .every((trace) => trace.rule === 'incompleteEvidence')
  );
}

function assessment(
  value: unknown,
  snapshot: BatchSnapshot,
  names: Scope['names'],
): ValidatedAssessment {
  const entry = object(value, [
    'unitId',
    'verdict',
    'reason',
    'findingIds',
    'blockers',
    'followups',
    'newFunctionality',
  ]);
  const unit = snapshot.units.find((item) => item.alias === entry.unitId)?.value;
  check(unit, 'reference');
  const scope = { snapshot, unit, names };
  check(typeof entry.verdict === 'string' && VERDICTS.some((listed) => listed === entry.verdict));
  const verdict = entry.verdict as Verdict;
  const policy = snapshot.policy.units.find((item) => item.id === unit.id)!;
  check(VERDICTS.indexOf(verdict) >= VERDICTS.indexOf(policy.effectiveCeiling), 'policy');
  const findingIds = unique(
    list(entry.findingIds, snapshot.limits.references).map((alias) => {
      const finding = snapshot.findings.find((item) => item.alias === alias);
      check(finding && unit.findings.some((item) => item.id === finding.id), 'reference');
      return finding.id;
    }),
  );
  const blockers = list(entry.blockers, snapshot.limits.references).map((item) =>
    blocker(item, scope),
  );
  unique(blockers.map((item) => item.holdId));
  check(verdict === 'do_not_merge' ? blockers.length > 0 : blockers.length === 0, 'policy');
  const followups = list(entry.followups, snapshot.limits.steps).map((item) =>
    followup(item, scope),
  );
  check(
    verdict === 'merge_with_followups'
      ? followups.length > 0 || gapOnly(policy)
      : followups.length === 0,
    'policy',
  );
  const newFunctionality = list(entry.newFunctionality, 1).map((item) => capability(item, scope));
  return {
    unitId: unit.id,
    verdict,
    reason: claim(entry.reason, scope),
    findingIds,
    blockers,
    followups,
    newFunctionality,
  };
}

export function parseAssessments(value: unknown, snapshot: BatchSnapshot): AnalysisResult {
  try {
    const document = object(value, ['assessments']);
    // The reply's rows are bounded by the units in this request, not by the unit setting.
    const rows = list(document.assessments, snapshot.selected.length);
    check(rows.length === snapshot.selected.length, 'reference');
    const names = aliasNames(snapshot);
    const assessments = rows.map((row) => assessment(row, snapshot, names));
    unique(assessments.map((row) => row.unitId));
    return freeze({
      kind: 'validated',
      batchId: snapshot.batchId,
      unitIds: snapshot.selected.map((unit) => unit.id),
      assessments: snapshot.selected.map((unit) =>
        assessments.find((row) => row.unitId === unit.id)!,
      ),
    });
  } catch (error) {
    return rejectedAnalysis(snapshot, error instanceof ValidationError ? error.category : 'schema');
  }
}
