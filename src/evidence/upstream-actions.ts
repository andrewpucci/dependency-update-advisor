import type { PacketChange, ActionsSide, EvidenceReason } from '../schema.js';
import {
  requireUpstream,
  UpstreamFailure,
  upstreamFailureReason,
  type UpstreamReader,
} from './upstream-read.js';
import {
  githubData,
  publicRepository,
  resolveUpstreamRef,
  releaseIdentity,
  releaseDocument,
  collectExactComparison,
  type UpstreamDocument,
  type UpstreamResearch,
  type ResearchAttempt,
} from './upstream-github.js';
import { NAMED_REF_REQUESTS } from '../format.js';
import { compareUpstreamVersions } from './upstream-version.js';
import { readTagList } from './upstream-releases.js';

export type ActionMappingDraft = Readonly<{
  tag: string;
  sha: string;
  side: 'base' | 'head';
  action: string;
  ref: string;
  name: string;
  version: string;
  document: UpstreamDocument;
}>;
export type ActionsChange = Extract<PacketChange, { ecosystem: 'actions' }>;
type ObservedRef = { sha: string; namespace: string | null };
export async function observeRef(
  repository: string,
  instance: ActionsSide,
  reader: UpstreamReader,
): Promise<ObservedRef> {
  if (instance.refKind === 'sha') {
    requireUpstream(/^[a-f\d]{40}$/u.test(instance.ref), 'unsupported');
    const data = await githubData(reader, { repository, resource: 'commit', sha: instance.ref });
    requireUpstream(data.sha === instance.ref, 'conflict');
    return { sha: instance.ref, namespace: null };
  }
  const tag = await resolveUpstreamRef(repository, 'tags/' + instance.ref, reader);
  const branch = await resolveUpstreamRef(repository, 'heads/' + instance.ref, reader);
  requireUpstream(!(tag.status === 'available' && branch.status === 'available'), 'conflict');
  if (tag.status === 'available' && branch.status === 'unavailable' && branch.reason === 'missing')
    return { sha: tag.sha, namespace: 'tags/' + instance.ref };
  if (branch.status === 'available' && tag.status === 'unavailable' && tag.reason === 'missing')
    return { sha: branch.sha, namespace: 'heads/' + instance.ref };
  // Requests running out on the branch's read is why the ref is unknown, though the tag was read.
  if (branch.status === 'unavailable' && (branch.held || branch.reason === reader.stopped?.()))
    throw new UpstreamFailure(branch.reason);
  throw new UpstreamFailure(tag.status === 'unavailable' ? tag.reason : 'unknown');
}
/**
 * Fails when a ref this run already read no longer gives the same answer: `sha`, or no such ref for
 * null. A read refused because the reader has stopped, GitHub is limiting requests, or the requests
 * left are kept says nothing about the ref, so the earlier answer stands.
 */
async function recheckRef(
  repository: string,
  ref: string,
  sha: string | null,
  reader: UpstreamReader,
) {
  const next = await resolveUpstreamRef(repository, ref, reader);
  if (next.status === 'available') return requireUpstream(next.sha === sha, 'conflict');
  if (next.held || next.reason === 'rate_limit' || next.reason === reader.stopped?.()) return;
  requireUpstream(sha === null && next.reason === 'missing', 'conflict');
}
export async function recheck(repository: string, observed: ObservedRef, reader: UpstreamReader) {
  if (!observed.namespace) return;
  await recheckRef(repository, observed.namespace, observed.sha, reader);
  const opposite = observed.namespace.startsWith('tags/') ? 'heads/' : 'tags/';
  const name = observed.namespace.slice(observed.namespace.indexOf('/') + 1);
  await recheckRef(repository, opposite + name, null, reader);
}
/** A tag that names one full version, with or without a leading `v`, at the recorded commit. */
export type VersionTag = Readonly<{ tag: string; version: string }>;
/** What reading a tag's release showed; only GitHub's 404 for the exact tag proves there is none. */
export type TagRelease =
  | Readonly<{
      kind: 'published';
      data: Readonly<Record<string, unknown>>;
      identity: Readonly<{ url: string; title: string }>;
    }>
  | Readonly<{ kind: 'none' }>
  /** `held` when the read would have used a request kept for a later one. */
  | Readonly<{ kind: 'failed'; reason: EvidenceReason; held?: true }>;
/**
 * The version tags the repository's whole tag list gives for `sha`, `v` tags first. They are
 * candidates only: `proveTag` must read the one that is used.
 */
export async function versionTags(
  repository: string,
  sha: string,
  reader: UpstreamReader,
): Promise<VersionTag[]> {
  const found = (await readTagList(reader, repository))
    .filter((listed) => listed.sha === sha)
    .map(({ name }) => ({ tag: name, version: name.replace(/^v/u, '') }))
    .filter(({ version }) => compareUpstreamVersions('npm', version, version) === 0);
  requireUpstream(found.length <= reader.limits.maxTagCandidates, 'budget');
  const plain = ({ tag, version }: VersionTag) => Number(tag === version);
  return found.sort((a, b) => plain(a) - plain(b));
}
/** Reads a tag by its exact ref, which must lead to `sha`; otherwise fails with that read's reason. */
export async function proveTag(
  repository: string,
  tag: string,
  sha: string,
  reader: UpstreamReader,
) {
  const read = await resolveUpstreamRef(repository, 'tags/' + tag, reader);
  if (read.status === 'unavailable') throw new UpstreamFailure(read.reason);
  requireUpstream(read.sha === sha, 'conflict');
}
export async function readTagRelease(
  repository: string,
  tag: string,
  reader: UpstreamReader,
): Promise<TagRelease> {
  let data: Readonly<Record<string, unknown>>;
  try {
    data = await githubData(reader, { repository, resource: 'release', ref: tag });
  } catch (error) {
    const reason = upstreamFailureReason(error);
    if (reason === 'missing') return { kind: 'none' };
    const held = error instanceof UpstreamFailure && error.limit === 'held';
    return { kind: 'failed', reason, ...(held ? { held } : {}) };
  }
  try {
    return { kind: 'published', data, identity: releaseIdentity(data, repository, tag) };
  } catch (error) {
    return { kind: 'failed', reason: upstreamFailureReason(error) };
  }
}
/**
 * The tags of the one version that has a published release, when `tags` name several versions. Only
 * a proven absence rules a version out, so any other failed read leaves the version unknown.
 */
async function releasedTags(
  repository: string,
  tags: readonly VersionTag[],
  reader: UpstreamReader,
): Promise<VersionTag[]> {
  const reads = tags.map(({ tag }) => ({
    kind: 'github',
    repository,
    resource: 'release',
    ref: tag,
  }));
  requireUpstream(reader.affords?.(reads) ?? true, 'budget');
  const released: VersionTag[] = [];
  for (const candidate of tags) {
    const release = await readTagRelease(repository, candidate.tag, reader);
    if (release.kind === 'failed') throw new UpstreamFailure(release.reason);
    if (release.kind === 'published') released.push(candidate);
  }
  const versions = new Set(released.map((t) => t.version));
  requireUpstream(versions.size === 1, versions.size ? 'conflict' : 'missing');
  return released;
}
type ChosenTag = VersionTag & {
  release: TagRelease | null;
  /** Reads the notes again, when a kept request was why they weren't read. */
  retry?: () => Promise<ChosenTag>;
};
/**
 * The tag that stands for the commit's version, proved by its exact ref. Releases are read to choose
 * between versions, and for the target side's notes, where a tag known to have one is preferred.
 * With one version the first tag is proved before any release is read, so a refused release can't
 * cost the version. `keep` is how many requests to keep from then on, or null for a side whose notes
 * aren't used.
 */
async function chooseTag(
  repository: string,
  candidates: readonly VersionTag[],
  sha: string,
  keep: number | null,
  reader: UpstreamReader,
): Promise<ChosenTag> {
  const several = new Set(candidates.map((t) => t.version)).size > 1;
  const tags = several ? await releasedTags(repository, candidates, reader) : candidates;
  const [first] = tags;
  await proveTag(repository, first.tag, sha, reader);
  if (keep === null && !several) return { ...first, release: null };
  if (keep !== null) reader.hold?.(keep);
  const chosen = await versionNotes(repository, tags, sha, reader);
  if (chosen.release?.kind !== 'failed' || !chosen.release.held) return chosen;
  return { ...chosen, retry: () => retriedNotes(repository, tags, sha, reader) };
}
/**
 * Reads skipped notes again. Asking for one request too many would stop the reader for every later
 * change, so a read that none is left for isn't made. The version was proved before, so a failure
 * costs only the notes.
 */
async function retriedNotes(
  repository: string,
  tags: readonly VersionTag[],
  sha: string,
  reader: UpstreamReader,
): Promise<ChosenTag> {
  const affords = (resource: 'release' | 'ref', ref: string) =>
    reader.affords?.([{ kind: 'github', repository, resource, ref }]) ?? true;
  try {
    return await versionNotes(repository, tags, sha, reader, affords);
  } catch (error) {
    return { ...tags[0], release: { kind: 'failed', reason: upstreamFailureReason(error) } };
  }
}
/**
 * A proved version's notes, from whichever of its tags has a published release. A read that `affords`
 * refuses fails with `budget`.
 */
async function versionNotes(
  repository: string,
  [first, other]: readonly VersionTag[],
  sha: string,
  reader: UpstreamReader,
  affords: (resource: 'release' | 'ref', ref: string) => boolean = () => true,
): Promise<ChosenTag> {
  const releaseOf = async ({ tag }: VersionTag): Promise<TagRelease> =>
    affords('release', tag)
      ? readTagRelease(repository, tag, reader)
      : { kind: 'failed', reason: 'budget' };
  const release = await releaseOf(first);
  if (release.kind === 'published') return { ...first, release };
  // One version has at most two tags, with and without the `v`.
  const found = other && (await releaseOf(other));
  // An unread release could exist, so it is the reason there are no notes. One a kept request
  // refused can still be read, so it comes before another failure.
  if (found?.kind === 'failed' && (release.kind === 'none' || found.held))
    return { ...first, release: found };
  if (found?.kind !== 'published') return { ...first, release };
  if (!affords('ref', 'tags/' + other.tag))
    return { ...first, release: { kind: 'failed', reason: 'budget' } };
  const read = await resolveUpstreamRef(repository, 'tags/' + other.tag, reader);
  // The first tag already proves the version, so only the notes are lost.
  if (read.status === 'unavailable')
    return {
      ...first,
      release: { kind: 'failed', reason: read.reason, ...(read.held ? { held: true } : {}) },
    };
  requireUpstream(read.sha === sha, 'conflict');
  return { ...other, release: found };
}
/** The mapping source's identity and what it says about the tag's release. */
function mappingProof(repository: string, chosen: ChosenTag) {
  const { tag, release } = chosen;
  if (release?.kind === 'published')
    return { ...release.identity, matched: 'published tag ' + tag, note: '' };
  const url = 'https://github.com/' + repository + '/releases/tag/' + encodeURIComponent(tag);
  const note =
    release === null
      ? ' Whether the tag has a published release was not checked.'
      : release.kind === 'none'
        ? ' No published release was found for the tag.'
        : " The version's release could not be confirmed.";
  return { url, title: tag, matched: 'tag ' + tag, note };
}
/** The side whose release notes and publish time the review uses: a removal has no proposed one. */
function targetSide(change: ActionsChange) {
  return change.to ? 'head' : 'base';
}
type MappedVersion = {
  draft: ActionMappingDraft;
  /** The target's notes; null for a side whose notes aren't used. */
  release: TagRelease | null;
  retry?: () => Promise<MappedVersion>;
};
async function mapping(
  instance: ActionsSide,
  side: 'base' | 'head',
  observed: ObservedRef,
  keep: number | null,
  reader: UpstreamReader,
): Promise<MappedVersion> {
  const repository = instance.action.split('/').slice(0, 2).join('/');
  requireUpstream(instance.action === repository, 'unsupported');
  const tags = await versionTags(repository, observed.sha, reader);
  requireUpstream(tags.length > 0, 'missing');
  const chosen = await chooseTag(repository, tags, observed.sha, keep, reader);
  // The old side can hold a release too, read only to choose between versions.
  const mapped = (from: ChosenTag): MappedVersion => ({
    draft: mappingDraft(instance, side, observed.sha, from),
    release: keep === null ? null : from.release,
  });
  const { retry } = chosen;
  return { ...mapped(chosen), ...(retry ? { retry: () => retry().then(mapped) } : {}) };
}
function mappingDraft(
  instance: ActionsSide,
  side: ActionSide,
  sha: string,
  chosen: ChosenTag,
): ActionMappingDraft {
  const repository = repositoryOf(instance);
  const { url, title, matched, note } = mappingProof(repository, chosen);
  return {
    tag: chosen.tag,
    sha,
    side,
    action: instance.action,
    ref: instance.ref,
    name: repository,
    version: chosen.version,
    document: {
      kind: 'metadata',
      url,
      title,
      text: `Action ${instance.action}@${instance.ref} resolves to ${sha}, exactly matching ${matched} and concrete version ${chosen.version}.${note}`,
      range: side === 'base' ? { from: instance.ref, to: null } : { from: null, to: instance.ref },
    },
  };
}
/** Keeps the target's release notes, or records and returns why there are none. */
function retainTargetRelease(
  side: 'base' | 'head',
  { draft, release }: MappedVersion,
  research: UpstreamResearch,
  attempts: ResearchAttempt[],
) {
  if (release === null) return;
  try {
    if (release.kind === 'failed') throw new UpstreamFailure(release.reason);
    requireUpstream(release.kind === 'published', 'missing');
    const doc = releaseDocument(release.data, draft.name, draft.tag);
    research.sources.push({
      ...doc,
      text: draft.document.text + '\n' + doc.text,
      range: { from: null, to: draft.ref },
    });
    research.status = 'available';
    research.reasons = [];
  } catch (error) {
    // The mapping already stands; only the notes for its release are missing or unusable.
    const reason = upstreamFailureReason(error);
    attempts.push({
      side,
      stage: 'release',
      target: draft.action + '@' + draft.tag,
      url: draft.document.url,
      outcome: 'unavailable',
      reasons: [reason],
      range: { from: null, to: draft.ref },
    });
    return reason;
  }
}
function discardMapping(mappings: ActionMappingDraft[], side: 'base' | 'head') {
  for (let i = mappings.length - 1; i >= 0; i--)
    if (mappings[i].side === side) mappings.splice(i, 1);
}
function recheckFailure(
  attempts: ResearchAttempt[],
  side: 'base' | 'head',
  target: string,
  error: unknown,
) {
  const reason = upstreamFailureReason(error);
  attempts.push({
    side,
    stage: 'mapping',
    target,
    url: null,
    outcome: 'unavailable',
    reasons: [reason],
    range: null,
  });
  return reason;
}
function invalidateComparison(research: UpstreamResearch, reason: EvidenceReason) {
  if (!research.sources.some((doc) => doc.kind === 'compare')) return;
  research.sources = research.sources.map((doc) =>
    doc.kind === 'compare'
      ? {
          ...doc,
          range: null,
          text:
            'An inventory ref changed after collection; exact ref applicability is unknown.\n' +
            doc.text,
        }
      : doc,
  );
  research.status = 'partial';
  research.reasons = [...new Set([...research.reasons, reason])];
}
async function mappingTagsStable(
  repository: string,
  side: 'base' | 'head',
  mappings: ActionMappingDraft[],
  reader: UpstreamReader,
) {
  for (const proof of mappings.filter((m) => m.side === side))
    await recheckRef(repository, 'tags/' + proof.tag, proof.sha, reader);
}
type ActionSide = 'base' | 'head';
/** The repository an Action's reference names, without the path of a subpath action. */
function repositoryOf(instance: ActionsSide) {
  return instance.action.split('/').slice(0, 2).join('/');
}
/** What one Action's lookups have found so far. */
type ActionState = {
  change: ActionsChange;
  reader: UpstreamReader;
  observed: Map<ActionSide, ObservedRef>;
  /** Why a side's ref couldn't be read. */
  unobserved: Map<ActionSide, unknown>;
  mappings: ActionMappingDraft[];
  research: UpstreamResearch;
  /** Why a side has no version or notes, the proposed side's first. */
  sideErrors: EvidenceReason[];
  /** The attempts in the order they are reported, which isn't the order they are made. */
  attempts: Record<ActionSide | 'rechecked' | 'compared' | 'recompared', ResearchAttempt[]>;
  /** Set when the target's notes weren't read because requests were kept for the comparison. */
  retryNotes?: MappedVersion['retry'];
};
async function finalMappingCheck(
  state: ActionState,
  side: ActionSide,
  instance: ActionsSide,
  attempts: ResearchAttempt[],
) {
  const { change, mappings, research, reader } = state;
  try {
    await mappingTagsStable(repositoryOf(instance), side, mappings, reader);
  } catch (error) {
    discardMapping(mappings, side);
    const target = 'Final release tag recheck: ' + instance.ref;
    const reason = recheckFailure(attempts, side, target, error);
    if (side !== targetSide(change)) return;
    research.sources = research.sources.filter((doc) => doc.kind !== 'release');
    if (!research.sources.length) {
      research.status = 'unavailable';
      research.reasons = [reason];
    }
  }
}
/** Reads a side's ref again, and the tag of its version; what no longer holds is dropped. */
async function finalRefCheck(state: ActionState, side: ActionSide, attempts: ResearchAttempt[]) {
  const { change, observed, mappings, research, reader } = state;
  const instance = side === 'base' ? change.from : change.to;
  const value = observed.get(side);
  if (!instance || !value) return;
  try {
    await recheck(repositoryOf(instance), value, reader);
  } catch (error) {
    observed.delete(side);
    discardMapping(mappings, side);
    const target = 'Final inventory ref recheck: ' + instance.ref;
    const reason = recheckFailure(attempts, side, target, error);
    if (side === targetSide(change)) {
      research.sources = [];
      research.status = 'unavailable';
      research.reasons = [reason];
    } else if (attempts === state.attempts.recompared) invalidateComparison(research, reason);
    return;
  }
  await finalMappingCheck(state, side, instance, attempts);
}
/** Reads the commit a side's ref names, once. */
async function observeSide(state: ActionState, side: ActionSide) {
  const { change, observed, unobserved, reader } = state;
  const instance = side === 'base' ? change.from : change.to;
  if (!instance || observed.has(side) || unobserved.has(side)) return;
  try {
    const repository = repositoryOf(instance);
    await publicRepository(repository, reader);
    observed.set(side, await observeRef(repository, instance, reader));
  } catch (error) {
    unobserved.set(side, error);
  }
}
/**
 * Finds the version a side's ref stands for, and the target's notes. `keep` is how many requests to
 * keep once the version is proved, or null for a side whose notes aren't used.
 */
async function mapSide(state: ActionState, side: ActionSide, keep: number | null) {
  const { change, observed, unobserved, sideErrors, reader } = state;
  const instance = side === 'base' ? change.from : change.to;
  if (!instance) return;
  const target = instance.action + '@' + instance.ref;
  try {
    const ref = observed.get(side);
    if (!ref) throw unobserved.get(side);
    const mapped = await mapping(instance, side, ref, keep, reader);
    recordVersion(state, side, mapped);
    if (mapped.retry) state.retryNotes = mapped.retry;
  } catch (error) {
    const reason = upstreamFailureReason(error);
    sideErrors.push(reason);
    state.attempts[side].push({
      side,
      stage: 'mapping',
      target,
      url: null,
      outcome: reason === 'unsupported' ? 'skipped' : 'unavailable',
      reasons: [reason],
      range: null,
    });
  }
}
/** Keeps a side's version, and the target's notes or why there are none. */
function recordVersion(state: ActionState, side: ActionSide, mapped: MappedVersion) {
  const { draft } = mapped;
  const attempts = state.attempts[side];
  state.mappings.push(draft);
  attempts.push({
    side,
    stage: 'mapping',
    target: draft.action + '@' + draft.ref,
    url: draft.document.url,
    outcome: 'available',
    reasons: [],
    range: draft.document.range,
  });
  const notesFailure = retainTargetRelease(side, mapped, state.research, attempts);
  if (notesFailure) state.sideErrors.push(notesFailure);
}
/**
 * Reads the notes skipped for a comparison that then didn't give enough. What they show replaces the
 * record of the skip, and usable notes replace the comparison's source; its attempt was made, so it
 * stays.
 */
async function readSkippedNotes(state: ActionState, side: ActionSide) {
  const { mappings, research, sideErrors, attempts } = state;
  // A version that no longer holds has no notes to read.
  if (!state.retryNotes || !mappings.some((m) => m.side === side)) return;
  const mapped = await state.retryNotes();
  discardMapping(mappings, side);
  attempts[side] = [];
  // The target is looked up first, so the skip is the first reason; the rest are the old side's.
  const [, ...others] = sideErrors.splice(0);
  recordVersion(state, side, mapped);
  sideErrors.push(...others);
  if (research.status !== 'available') return;
  research.sources = research.sources.filter((doc) => doc.kind === 'release');
  await finalRefCheck(state, side, attempts.recompared);
}
/**
 * How many requests the comparison and the old ref it needs can take. None when there is no
 * comparison to make.
 */
function comparisonRequests({ from, to }: ActionsChange) {
  if (!from || !to || from.action !== to.action) return 0;
  return 1 + (from.refKind === 'sha' ? 1 : NAMED_REF_REQUESTS);
}
/** Compares the two refs' exact commits. An old ref that can't be read is recorded instead. */
async function compareSides(state: ActionState) {
  const { change, observed, unobserved, research, attempts, reader } = state;
  const { from, to } = change;
  if (!from || !to || !observed.has('head')) return;
  reader.hold?.(1);
  await observeSide(state, 'base');
  reader.hold?.(0);
  if (unobserved.has('base')) return mapSide(state, 'base', null);
  const compared = await collectExactComparison(
    repositoryOf(to),
    { sha: observed.get('base')!.sha, value: from.ref },
    { sha: observed.get('head')!.sha, value: to.ref },
    reader,
  );
  research.sources.push(...compared.sources);
  attempts.compared.push(...compared.attempts);
  research.status = compared.status;
  research.reasons = compared.reasons;
  await finalRefCheck(state, 'head', attempts.recompared);
  await finalRefCheck(state, 'base', attempts.recompared);
}
/**
 * The proposed ref, its version and its notes, and without notes the comparison. The vulnerability
 * and malware lookups require the version, so nothing is kept from it; its notes could then use the
 * requests the comparison needs, so those are kept until the notes are found. Notes skipped for that
 * are read after all when the comparison doesn't give enough.
 */
async function requiredLookups(state: ActionState) {
  const { change, research, attempts, reader } = state;
  const side = targetSide(change);
  const keep = comparisonRequests(change);
  try {
    await observeSide(state, side);
    await mapSide(state, side, keep);
    if (research.status === 'available') reader.hold?.(0);
    await finalRefCheck(state, side, attempts.rechecked);
    if (keep && research.status !== 'available') await compareSides(state);
    if (research.status !== 'available') await readSkippedNotes(state, side);
  } finally {
    reader.hold?.(0);
  }
}
/** The old version, which only tells whether an update introduces or resolves an advisory. */
async function oldVersionLookup(state: ActionState) {
  await observeSide(state, 'base');
  await mapSide(state, 'base', null);
  await finalRefCheck(state, 'base', state.attempts.rechecked);
}
/** Whether the old version is still to be looked up: not when its ref is known to be unusable. */
function oldVersionDue({ change, unobserved, attempts }: ActionState) {
  const moved = attempts.recompared.some((a) => a.side === 'base');
  return !!change.from && !!change.to && !unobserved.has('base') && !moved;
}
export type ActionResearch = Readonly<{
  research: UpstreamResearch;
  mappings: readonly ActionMappingDraft[];
}>;
/** The lookup of an update's old version. Each result holds everything found for the Action. */
export type OldVersionLookup = Readonly<{
  run: () => Promise<ActionResearch>;
  /** What was found before it, with one record of why there is no old version. */
  without: (outcome: 'skipped' | 'unavailable', reason: EvidenceReason) => ActionResearch;
}>;
function found({ research, sideErrors, attempts, mappings }: ActionState): ActionResearch {
  const reasons =
    research.status === 'unavailable'
      ? [...new Set([...research.reasons, ...sideErrors])]
      : research.reasons;
  return {
    research: { ...research, reasons, attempts: Object.values(attempts).flat() },
    mappings: [...mappings],
  };
}
function oldVersion(state: ActionState, old: ActionsSide): OldVersionLookup {
  const before = structuredClone(found(state));
  const at = state.attempts.head.length;
  return {
    run: async () => {
      await oldVersionLookup(state);
      return found(state);
    },
    without: (outcome, reason) => {
      const attempts = [...before.research.attempts];
      attempts.splice(at, 0, {
        side: 'base',
        stage: 'mapping',
        target: old.action + '@' + old.ref,
        url: null,
        outcome,
        reasons: [reason],
        range: null,
      });
      return { ...before, research: { ...before.research, attempts } };
    },
  };
}
/**
 * Runs an Action's required lookups. `old` looks up its old version, or is null when there is none
 * to find.
 */
export async function collectActionResearch(
  change: ActionsChange,
  reader: UpstreamReader,
): Promise<ActionResearch & { old: OldVersionLookup | null }> {
  const state: ActionState = {
    change,
    reader,
    observed: new Map(),
    unobserved: new Map(),
    mappings: [],
    research: { status: 'unavailable', sources: [], attempts: [], reasons: ['unsupported'] },
    sideErrors: [],
    attempts: { head: [], base: [], rechecked: [], compared: [], recompared: [] },
  };
  await requiredLookups(state);
  const old = change.from && oldVersionDue(state) ? oldVersion(state, change.from) : null;
  return { ...found(state), old };
}
