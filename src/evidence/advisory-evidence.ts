import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  packetLimits,
  type PacketChange,
  type PacketSource,
  type EvidenceReason,
} from '../schema.js';
import type { Finding } from '../policy.js';
import {
  advisoryCheck,
  OSV_QUERY_URL,
  type AdvisoryTarget,
  type AdvisoryLookup,
  type AdvisoryRecord,
} from './advisory-read.js';
import type { AdvisoryEnrichment, AdvisoryInput } from './advisories.js';
export function reconcileRecords(values: readonly AdvisoryRecord[]) {
  const records = new Map<string, AdvisoryRecord>(),
    conflicts = new Set<string>();
  for (const record of values) {
    const old = records.get(record.id);
    if (
      old &&
      (old.withdrawn !== record.withdrawn ||
        old.severity !== record.severity ||
        (old.range !== undefined && record.range !== undefined && old.range !== record.range))
    )
      conflicts.add(record.id);
    else
      records.set(
        record.id,
        old ? { ...old, ...(record.range ? { range: record.range } : {}) } : record,
      );
  }
  return {
    records: [...records.values()].filter((r) => !conflicts.has(r.id)),
    reasons: conflicts.size ? ['conflict' as EvidenceReason] : [],
  };
}
export function addSource(output: AdvisoryEnrichment, value: PacketSource) {
  const old = output.sources.find((s) => s.id === value.id);
  advisoryCheck(!old || isDeepStrictEqual(old, value), 'conflict');
  if (!old) output.sources.push(value);
}
function ghsa(output: AdvisoryEnrichment, value: Finding) {
  const identities = value.references
    .map((ref) => output.sources.find((s) => s.id === ref)?.provenance)
    .filter((p) => p?.kind === 'upstream')
    .map((p) => p.advisoryId);
  return identities[0];
}
function addFinding(
  output: AdvisoryEnrichment,
  value: Extract<Finding, { kind: 'vulnerability' }>,
) {
  const identity = ghsa(output, value);
  const old = output.findings.find(
    (f) =>
      f.kind === 'vulnerability' && f.memberId === value.memberId && ghsa(output, f) === identity,
  );
  if (!old) {
    output.findings.push(value);
    return;
  }
  advisoryCheck(
    old.kind === 'vulnerability' &&
      old.applicability === value.applicability &&
      old.severity === value.severity &&
      (!old.affectedRange || !value.affectedRange || old.affectedRange === value.affectedRange),
    'conflict',
  );
}
const id = (value: unknown) =>
  'advisory:' + createHash('sha256').update(JSON.stringify(value)).digest('hex');
function subjectValue(change: PacketChange, side: 'head' | 'base') {
  const instance = side === 'head' ? change.to : change.from;
  advisoryCheck(instance);
  return 'ref' in instance ? instance.ref : 'version' in instance ? instance.version : '';
}
function provenance(
  change: PacketChange,
  side: 'head' | 'base',
  lookup: AdvisoryLookup,
  record?: AdvisoryRecord,
): Extract<PacketSource['provenance'], { kind: 'upstream' }> {
  const value = subjectValue(change, side);
  const osv = lookup.url === OSV_QUERY_URL;
  return {
    kind: 'upstream',
    url: record?.url ?? lookup.url,
    title:
      record?.title ??
      (osv
        ? 'Exact-version OSV reviewed advisory lookup'
        : 'Exact-version reviewed advisory lookup'),
    excerpt: record
      ? 'Attributable advisory evidence identifies this exact target.'
      : lookup.batched
        ? // S1 Batched Lookup item 7 and Reconciliation D3: the cited query was not itself fetched.
          'A complete batched query checked reviewed advisories for this target.'
        : osv
          ? "The complete exact-version OSV query checked OSV's mirror of GitHub-reviewed advisories for this target."
          : 'The complete exact-version query checked reviewed advisories for this target.',
    excerptTruncated: false,
    subjects: [{ memberId: change.id, side, value }],
    range: { from: side === 'base' ? value : null, to: side === 'head' ? value : null },
    ...(record
      ? { advisoryId: record.id, ...(record.range ? { affectedRange: record.range } : {}) }
      : {}),
  };
}
/** Whether a registry source origin is the public registry S1 can look the member up in. */
export function publicRegistry(ecosystem: PacketChange['ecosystem'], origin: URL): boolean {
  return (
    (ecosystem === 'npm'
      ? origin.origin === 'https://registry.npmjs.org'
      : origin.origin === 'https://pypi.org' &&
        ['/simple', '/simple/'].includes(origin.pathname)) &&
    !origin.username &&
    !origin.password &&
    !origin.hash &&
    !origin.search
  );
}
/**
 * Why a side has no lookup target. A side whose identity proof upstream tried and lost to a stop
 * carries that stop's reason (`budget`, `timeout`, `rate_limit` or `permission`), as
 * SPEC-evidence-coverage §1.2 requires and §4 gives a next action for. Every other side, where
 * upstream found no identity or none can exist, is `unsupported`.
 */
export function unresolvedReasons(
  input: Pick<AdvisoryInput, 'identityGaps'>,
  change: PacketChange,
  side: 'head' | 'base',
): EvidenceReason[] {
  const gap = input.identityGaps?.find((g) => g.memberId === change.id && g.side === side);
  return gap ? [...gap.reasons] : ['unsupported'];
}
export function source(
  change: PacketChange,
  side: 'head' | 'base',
  lookup: AdvisoryLookup | null,
  record?: AdvisoryRecord,
  missing: readonly EvidenceReason[] = ['unsupported'],
): PacketSource {
  const success = !!lookup && (record || lookup.complete);
  return {
    id: id([change.id, side, record?.id ?? 'lookup']),
    kind: 'advisory',
    ecosystems: [change.ecosystem],
    memberIds: [change.id],
    status: success ? 'available' : 'unavailable',
    reasons: success ? [] : [...(lookup?.reasons ?? missing)],
    provenance: success ? provenance(change, side, lookup!, record) : { kind: 'unavailable' },
  };
}
function noteRemoved(
  change: PacketChange,
  output: AdvisoryEnrichment,
  { records }: SideResult,
  lookup: AdvisoryLookup,
) {
  const active = lookup.records.filter((r) => !r.withdrawn).map((r) => records.get(r.id)!.id);
  const query = lookup.complete ? source(change, 'base', lookup).id : null;
  for (const note of removedNotes(change, 'vulnerability', active, query)) {
    const old = output.findings.find((f) => f.id === note.id);
    advisoryCheck(!old || isDeepStrictEqual(old, note), 'conflict');
    if (!old) output.findings.push(note);
  }
}
/** What the two versions' lookups show about one active advisory, which decides its advice. */
type Step = 'resolved' | CurrentVersion;
type CurrentVersion = 'added' | 'introduced' | 'shared' | 'unsettled';
const AFFECTS_TARGET = 'The cited reviewed advisory affects the exact proposed target.';
const RATIONALE: Readonly<Record<Step, string>> = {
  resolved: 'The complete proposed-version check excludes this current-version advisory.',
  added: AFFECTS_TARGET,
  introduced:
    'The update introduces this advisory: the complete current-version check excludes it.',
  shared: "The current version has this advisory too, so this update doesn't fix it.",
  unsettled: AFFECTS_TARGET,
};
function finding(
  change: PacketChange,
  record: AdvisoryRecord,
  ref: string,
  step: Step,
): Extract<Finding, { kind: 'vulnerability' }> {
  return {
    id: id([change.id, record.id, 'finding']),
    memberId: change.id,
    kind: 'vulnerability',
    applicability: record.withdrawn ? 'withdrawn' : 'affects_proposed',
    ...(record.severity ? { severity: record.severity } : {}),
    ...(record.range ? { affectedRange: record.range } : {}),
    references: [ref],
    rationale: record.withdrawn ? 'The cited advisory was withdrawn.' : RATIONALE[step],
    remediation: remediation(change, record, step),
    validation: [
      record.withdrawn
        ? 'Confirm the advisory is still withdrawn when the review is re-run.'
        : 'Re-run CI and the advisory lookup on the changed version and confirm this advisory no longer applies.',
    ],
  };
}
/** The steps are generic by design: they name the package and range, never a guessed fixed version. */
function remediation(change: PacketChange, record: AdvisoryRecord, step: Step): string[] {
  const instance = change.to ?? change.from;
  const name =
    instance && 'name' in instance
      ? instance.name
      : instance && 'action' in instance
        ? instance.action
        : 'the dependency';
  if (record.withdrawn)
    return [`No change is needed for ${name}; the cited advisory was withdrawn.`];
  const range = record.range ? ` (${record.range})` : '';
  return [
    {
      resolved: `This advisory needs no further change: the proposed version of ${name} is outside its affected range${range}.`,
      added: `Use a version of ${name} outside the affected range${range}.`,
      introduced: `Use a version of ${name} outside the affected range${range}, or keep the current version.`,
      shared: `Use a version of ${name} outside the affected range${range}. Keeping the current version doesn't avoid this advisory.`,
      unsettled: `Use a version of ${name} outside the affected range${range}. This review couldn't tell whether the current version has this advisory too.`,
    }[step],
  ];
}
/**
 * The advisories the PR comparison lists for a target, by id, from every row in the change's own
 * manifests about its exact name and version: one that can't say which copy it is about still counts
 * as listing them. `readable` is false when a row couldn't be read, so what it lists isn't known.
 */
export type ComparedAdvisories = Readonly<{ ids: ReadonlySet<string>; readable: boolean }>;
export type SideResult = {
  target: AdvisoryTarget | null;
  /** The target's own lookup, before the PR comparison was merged into `lookup`. */
  own: AdvisoryLookup | null;
  lookup: AdvisoryLookup | null;
  compared: ComparedAdvisories;
  records: Map<string, PacketSource>;
};
function samePackage(base: SideResult | null, head: SideResult | null) {
  return (
    !!base?.target &&
    !!head?.target &&
    base.target.ecosystem === head.target.ecosystem &&
    base.target.name === head.target.name
  );
}
/**
 * What the current version's side shows about an advisory on the proposed one. Its own lookup
 * outranks the PR comparison: what it finds or excludes counts even when the side conflicts over
 * something else, and a comparison match counts only while that lookup is incomplete. Excluded means
 * that the comparison doesn't list the advisory either.
 */
function currentVersion(
  change: PacketChange,
  id: string,
  base: SideResult | null,
  head: SideResult | null,
): CurrentVersion {
  if (!change.from) return 'added';
  if (!samePackage(base, head) || !base?.own || !base.lookup) return 'unsettled';
  const own = base.own.records.find((r) => r.id === id);
  if (own) return own.withdrawn ? 'unsettled' : 'shared';
  const { ids, readable } = base.compared;
  if (base.own.complete) return readable && !ids.has(id) ? 'introduced' : 'unsettled';
  return base.lookup.records.some((r) => r.id === id) ? 'shared' : 'unsettled';
}
const REMOVED = {
  vulnerability: 'The removed version had a known vulnerability.',
  malware: 'The removed version was reported as malware.',
};
/**
 * What a check found on a version the change only removes, citing its active advisories and the
 * check itself (`query`, null when it was incomplete, because its source is then unavailable). One
 * finding holds `limit:packet.listEntries` references, so a longer list takes more of them, which
 * the comment writes as one line. The ids aren't signal ids, so a packet limit never drops them as
 * optional signals (SPEC-advisory-lookup, Removed Package Advisory Amendment).
 */
export function removedNotes(
  change: PacketChange,
  check: keyof typeof REMOVED,
  advisories: readonly string[],
  query: string | null,
): Finding[] {
  if (!advisories.length) return [];
  const references = [...advisories, ...(query === null ? [] : [query])];
  const size = packetLimits().listEntries;
  return Array.from({ length: Math.ceil(references.length / size) }, (_, i) => ({
    id: id([change.id, 'removed', check, i]),
    memberId: change.id,
    kind: 'informational',
    detail: 'This is about the removed copy only. Another copy of the package can remain.',
    references: references.slice(i * size, (i + 1) * size),
    rationale: REMOVED[check],
    remediation: ['No change is needed for the removed copy.'],
    validation: ['Check the proposed files for another copy of the package.'],
  }));
}
export function attachFindings(
  change: PacketChange,
  output: AdvisoryEnrichment,
  base: SideResult | null,
  head: SideResult | null,
) {
  for (const record of head?.lookup?.records ?? []) {
    const step = currentVersion(change, record.id, base, head);
    addFinding(output, finding(change, record, head!.records.get(record.id)!.id, step));
  }
  if (!change.to && base?.lookup) noteRemoved(change, output, base, base.lookup);
  if (!samePackage(base, head) || !head?.lookup?.complete) return;
  for (const record of base?.lookup?.records ?? []) {
    if (record.withdrawn || head.lookup.records.some((r) => r.id === record.id)) continue;
    const absent = source(change, 'head', head.lookup, record);
    if (absent.provenance.kind === 'upstream') {
      absent.provenance.url = head.lookup.url;
      absent.provenance.excerpt =
        head.lookup.url === OSV_QUERY_URL
          ? "The complete proposed-version OSV query, which checks OSV's mirror of GitHub-reviewed advisories, excludes this current-version advisory."
          : 'The complete proposed-version query excludes this current-version advisory.';
    }
    addSource(output, absent);
    addFinding(output, {
      ...finding(change, record, base!.records.get(record.id)!.id, 'resolved'),
      applicability: 'resolved_by_proposed',
      references: [base!.records.get(record.id)!.id, absent.id],
    });
  }
}
