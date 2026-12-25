import type { PacketChange, ActionsSide, EvidenceReason } from '../schema.js';
import { isPlainObject } from './common.js';
import {
  requireUpstream,
  upstreamText,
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
import { compareUpstreamVersions } from './upstream-version.js';
import { forEachRelease, readTagList } from './upstream-releases.js';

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
type ActionsChange = Extract<PacketChange, { ecosystem: 'actions' }>;
type ObservedRef = { sha: string; namespace: string | null };
/** Release-enumeration tag reads the publish time shares; proof rechecks stay fresh. */
type TagReads = Map<string, Awaited<ReturnType<typeof resolveUpstreamRef>>>;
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
  throw new UpstreamFailure(tag.status === 'unavailable' ? tag.reason : 'unknown');
}
export async function recheck(repository: string, observed: ObservedRef, reader: UpstreamReader) {
  if (!observed.namespace) return;
  const next = await resolveUpstreamRef(repository, observed.namespace, reader);
  requireUpstream(next.status === 'available' && next.sha === observed.sha, 'conflict');
  const opposite = observed.namespace.startsWith('tags/') ? 'heads/' : 'tags/';
  const collision = await resolveUpstreamRef(
    repository,
    opposite + observed.namespace.slice(observed.namespace.indexOf('/') + 1),
    reader,
  );
  requireUpstream(collision.status === 'unavailable' && collision.reason === 'missing', 'conflict');
}
type ListedRelease = { version: string; tag: string; data: Readonly<Record<string, unknown>> };
/** The published releases with one concrete version each, checked before any tag is read. */
function versionedReleases(repository: string, items: readonly unknown[]): ListedRelease[] {
  const listed = new Map<string, ListedRelease>();
  for (const item of items) {
    requireUpstream(isPlainObject(item) && upstreamText(item.tag_name));
    if (item.draft === true) continue;
    const tag = item.tag_name,
      version = tag.replace(/^v/u, '');
    if (compareUpstreamVersions('npm', version, version) !== 0) continue;
    requireUpstream(!listed.has(tag), 'conflict');
    releaseIdentity(item, repository, tag);
    listed.set(tag, { version, tag, data: item });
  }
  return [...listed.values()];
}
/**
 * The releases whose tag resolves to `sha`. Each costs a tag read, so none is sent unless the whole
 * list fits the candidate cap and the reader can afford it.
 */
export async function matchingReleases(
  repository: string,
  sha: string,
  tags: TagReads,
  reader: UpstreamReader,
) {
  const items: unknown[] = [];
  await forEachRelease(reader, repository, async (item) => {
    reader.spend(1);
    requireUpstream(items.length < reader.limits.maxTagCandidates, 'budget');
    items.push(item);
  });
  const releases = versionedReleases(repository, items);
  const key = (tag: string) => repository + '\n' + tag;
  const unread = releases
    .filter((r) => !tags.has(key(r.tag)))
    .map((r) => ({ kind: 'github', repository, resource: 'ref', ref: 'tags/' + r.tag }));
  requireUpstream(reader.affords?.(unread) ?? true, 'budget');
  const matches: ListedRelease[] = [];
  for (const release of releases) {
    const resolved =
      tags.get(key(release.tag)) ??
      (await resolveUpstreamRef(repository, 'tags/' + release.tag, reader));
    tags.set(key(release.tag), resolved);
    requireUpstream(
      resolved.status === 'available',
      resolved.status === 'unavailable' ? resolved.reason : 'unknown',
    );
    if (resolved.sha === sha) matches.push(release);
  }
  return matches;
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
  | Readonly<{ kind: 'failed'; reason: EvidenceReason }>;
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
    return reason === 'missing' ? { kind: 'none' } : { kind: 'failed', reason };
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
type ChosenTag = VersionTag & { release: TagRelease | null };
/**
 * The tag that stands for the commit's version, proved by its exact ref. Releases are read to choose
 * between versions, and for the target side's notes, where a tag known to have one is preferred.
 * With one version the first tag is proved before any release is read, so a refused release can't
 * cost the version.
 */
async function chooseTag(
  repository: string,
  candidates: readonly VersionTag[],
  sha: string,
  isTarget: boolean,
  reader: UpstreamReader,
): Promise<ChosenTag> {
  const several = new Set(candidates.map((t) => t.version)).size > 1;
  const [first, ...others] = several
    ? await releasedTags(repository, candidates, reader)
    : candidates;
  await proveTag(repository, first.tag, sha, reader);
  if (!isTarget && !several) return { ...first, release: null };
  const release = await readTagRelease(repository, first.tag, reader);
  if (release.kind === 'published') return { ...first, release };
  for (const other of others) {
    const found = await readTagRelease(repository, other.tag, reader);
    if (found.kind !== 'published') continue;
    await proveTag(repository, other.tag, sha, reader);
    return { ...other, release: found };
  }
  return { ...first, release };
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
        : " The tag's release could not be read.";
  return { url, title: tag, matched: 'tag ' + tag, note };
}
/** The side whose release notes and publish time the review uses: a removal has no proposed one. */
function targetSide(change: ActionsChange) {
  return change.to ? 'head' : 'base';
}
async function mapping(
  instance: ActionsSide,
  side: 'base' | 'head',
  observed: ObservedRef,
  isTarget: boolean,
  reader: UpstreamReader,
) {
  const repository = instance.action.split('/').slice(0, 2).join('/');
  requireUpstream(instance.action === repository, 'unsupported');
  const tags = await versionTags(repository, observed.sha, reader);
  requireUpstream(tags.length > 0, 'missing');
  const chosen = await chooseTag(repository, tags, observed.sha, isTarget, reader);
  await recheck(repository, observed, reader);
  const { url, title, matched, note } = mappingProof(repository, chosen);
  const draft: ActionMappingDraft = {
    tag: chosen.tag,
    sha: observed.sha,
    side,
    action: instance.action,
    ref: instance.ref,
    name: repository,
    version: chosen.version,
    document: {
      kind: 'metadata',
      url,
      title,
      text: `Action ${instance.action}@${instance.ref} resolves to ${observed.sha}, exactly matching ${matched} and concrete version ${chosen.version}.${note}`,
      range: side === 'base' ? { from: instance.ref, to: null } : { from: null, to: instance.ref },
    },
  };
  return { draft, release: chosen.release };
}
/** Keeps the target's release notes, or records and returns why there are none. */
function retainTargetRelease(
  side: 'base' | 'head',
  { draft, release }: Awaited<ReturnType<typeof mapping>>,
  research: UpstreamResearch,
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
    research.attempts.push({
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
  research: UpstreamResearch,
  side: 'base' | 'head',
  target: string,
  error: unknown,
) {
  const reason = upstreamFailureReason(error);
  research.attempts.push({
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
  for (const proof of mappings.filter((m) => m.side === side)) {
    const release = await resolveUpstreamRef(repository, 'tags/' + proof.tag, reader);
    requireUpstream(release.status === 'available' && release.sha === proof.sha, 'conflict');
  }
}
async function finalMappingCheck(
  change: ActionsChange,
  side: 'base' | 'head',
  mappings: ActionMappingDraft[],
  research: UpstreamResearch,
  reader: UpstreamReader,
) {
  const instance = side === 'base' ? change.from : change.to;
  if (!instance) return;
  const repository = instance.action.split('/').slice(0, 2).join('/');
  const requiredSide = side === targetSide(change);
  try {
    await mappingTagsStable(repository, side, mappings, reader);
  } catch (error) {
    discardMapping(mappings, side);
    const reason = recheckFailure(
      research,
      side,
      'Final release tag recheck: ' + instance.ref,
      error,
    );
    if (!requiredSide) return;
    research.sources = research.sources.filter((doc) => doc.kind !== 'release');
    if (!research.sources.length) {
      research.status = 'unavailable';
      research.reasons = [reason];
    }
  }
}
async function finalRefChecks(
  change: ActionsChange,
  observed: Map<'base' | 'head', ObservedRef>,
  mappings: ActionMappingDraft[],
  research: UpstreamResearch,
  reader: UpstreamReader,
) {
  for (const [side, value] of observed) {
    const instance = side === 'base' ? change.from : change.to;
    if (!instance) continue;
    const repository = instance.action.split('/').slice(0, 2).join('/');
    const requiredSide = side === targetSide(change);
    try {
      await recheck(repository, value, reader);
    } catch (error) {
      observed.delete(side);
      discardMapping(mappings, side);
      const reason = recheckFailure(
        research,
        side,
        'Final inventory ref recheck: ' + instance.ref,
        error,
      );
      if (requiredSide) {
        research.sources = [];
        research.status = 'unavailable';
        research.reasons = [reason];
      } else invalidateComparison(research, reason);
      continue;
    }
    await finalMappingCheck(change, side, mappings, research, reader);
  }
}
/** Both sides' commits, when an exact comparison between them is possible. */
function comparableRefs(change: ActionsChange, observed: Map<'base' | 'head', ObservedRef>) {
  const from = observed.get('base'),
    to = observed.get('head');
  return from && to && change.from && change.to && change.from.action === change.to.action
    ? { from, to, base: change.from, head: change.to }
    : null;
}
async function compareActionFallback(
  change: ActionsChange,
  observed: Map<'base' | 'head', ObservedRef>,
  mappings: ActionMappingDraft[],
  research: UpstreamResearch,
  reader: UpstreamReader,
) {
  const refs = comparableRefs(change, observed);
  if (research.status !== 'available' && refs) {
    const repository = refs.head.action.split('/').slice(0, 2).join('/');
    const compared = await collectExactComparison(
      repository,
      { sha: refs.from.sha, value: refs.base.ref },
      { sha: refs.to.sha, value: refs.head.ref },
      reader,
    );
    research.sources.push(...compared.sources);
    research.attempts.push(...compared.attempts);
    research.status = compared.status;
    research.reasons = compared.reasons;
    await finalRefChecks(change, observed, mappings, research, reader);
  }
}
/**
 * The commit each side's ref names, the proposed side's first; `refOf` throws why a side's couldn't
 * be read.
 */
async function observeSides(change: ActionsChange, reader: UpstreamReader) {
  const observed = new Map<'base' | 'head', ObservedRef>();
  const unobserved = new Map<'base' | 'head', unknown>();
  for (const [side, instance] of [
    ['head', change.to],
    ['base', change.from],
  ] as const) {
    if (!instance) continue;
    try {
      const repository = instance.action.split('/').slice(0, 2).join('/');
      await publicRepository(repository, reader);
      observed.set(side, await observeRef(repository, instance, reader));
    } catch (error) {
      unobserved.set(side, error);
    }
  }
  const refOf = (side: 'base' | 'head') => {
    const ref = observed.get(side);
    if (!ref) throw unobserved.get(side);
    return ref;
  };
  return { observed, refOf };
}
export async function collectActionResearch(
  change: PacketChange,
  reader: UpstreamReader,
): Promise<{
  research: UpstreamResearch;
  mappings: ActionMappingDraft[];
}> {
  const mappings: ActionMappingDraft[] = [],
    attempts: ResearchAttempt[] = [];
  const research: UpstreamResearch = {
    status: 'unavailable',
    sources: [],
    attempts,
    reasons: ['unsupported'],
  };
  if (change.ecosystem !== 'actions') return { research, mappings };
  const sideErrors: EvidenceReason[] = [];
  // Both refs are read before any tag list, so the lists can't use the requests they need.
  const { observed, refOf } = await observeSides(change, reader);
  // The comparison is exact evidence even when no version is found, so its first request is kept.
  reader.hold?.(comparableRefs(change, observed) ? 1 : 0);
  // The vulnerability and malware lookups require the proposed version, so it is found first.
  for (const side of ['head', 'base'] as const) {
    const instance = side === 'base' ? change.from : change.to;
    if (!instance) continue;
    try {
      const isTarget = side === targetSide(change);
      const mapped = await mapping(instance, side, refOf(side), isTarget, reader);
      mappings.push(mapped.draft);
      attempts.push({
        side,
        stage: 'mapping',
        target: instance.action + '@' + instance.ref,
        url: mapped.draft.document.url,
        outcome: 'available',
        reasons: [],
        range: mapped.draft.document.range,
      });
      const notesFailure = retainTargetRelease(side, mapped, research);
      if (notesFailure) sideErrors.push(notesFailure);
    } catch (error) {
      const reason = upstreamFailureReason(error);
      sideErrors.push(reason);
      attempts.push({
        side,
        stage: 'mapping',
        target: instance.action + '@' + instance.ref,
        url: null,
        outcome: reason === 'unsupported' ? 'skipped' : 'unavailable',
        reasons: [reason],
        range: null,
      });
    }
  }
  reader.hold?.(0);
  await finalRefChecks(change, observed, mappings, research, reader);
  await compareActionFallback(change, observed, mappings, research, reader);
  if (research.status === 'unavailable')
    research.reasons = [...new Set([...research.reasons, ...sideErrors])];
  return { research, mappings };
}
