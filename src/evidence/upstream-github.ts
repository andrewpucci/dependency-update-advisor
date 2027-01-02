import { createHash } from 'node:crypto';
import { isPlainObject, isEvidencePath } from './common.js';
import { readToml } from './uv-toml.js';
import {
  byteWork,
  requireUpstream,
  upstreamCopy,
  upstreamText,
  UpstreamFailure,
  upstreamFailureReason,
  type UpstreamReader,
  type GithubUpstreamTarget,
  COMPARE_PAGE_SIZES,
  type TagCandidate,
  type TagExistence,
} from './upstream-read.js';
import { forEachLadderPage } from './upstream-releases.js';
import type { EvidenceReason } from '../schema.js';
import { limit } from '../limits.js';

export type UpstreamRepository = Readonly<{ repository: string; directory: string }>;
export type PackageResearchTarget = Readonly<{
  ecosystem: 'npm' | 'uv';
  name: string;
  version: string;
  metadata: Readonly<Record<string, unknown>>;
}>;
export type UpstreamDocument = Readonly<{
  kind: 'release' | 'compare' | 'metadata';
  url: string;
  title: string;
  text: string;
  range: { from: string | null; to: string | null } | null;
}>;
export type ResearchAttempt = Readonly<{
  side?: 'base' | 'head';
  stage: 'release' | 'compare' | 'range' | 'changelog' | 'mapping';
  target: string;
  url: string | null;
  outcome: 'available' | 'unavailable' | 'skipped';
  reasons: readonly EvidenceReason[];
  range: { from: string | null; to: string | null } | null;
}>;
/** What GitHub's answers proved about a tag that gives no notes (answered lookup amendment, rule 2). */
type TagAnswered = 'no_tag' | 'other_package' | 'no_notes';
/** What reading one checked tag proved; `proven` is for reads that need no release. */
export type TagOutcome = TagAnswered | 'notes' | 'proven' | 'failed';
/** One checked tag's outcome, and the commit it was proven to lead to. */
export type TagRead = Readonly<{ tag: string; outcome: TagOutcome; sha: string | null }>;
/**
 * A lookup that got its answer, and the answer rules this tag out. It is thrown only where the read
 * that proves it is made, because one reason covers both answers and failures: `missing` is a 404
 * for a tag and also for an annotated tag's object.
 */
class AnsweredFailure extends UpstreamFailure {
  constructor(
    reason: EvidenceReason,
    readonly answer: TagAnswered,
    readonly sha: string | null = null,
  ) {
    super(reason);
  }
}
function failedTag(tag: string, error: unknown): TagRead {
  return error instanceof AnsweredFailure
    ? { tag, outcome: error.answer, sha: error.sha }
    : { tag, outcome: 'failed', sha: null };
}
/**
 * How a comparison ended (answered lookup amendment, rule 4). `limited` was read as far as it can
 * be, so a rerun gives the same answer; `unneeded` has nothing to compare.
 */
export type ComparisonEnd = 'unneeded' | 'failed' | 'complete' | 'empty' | 'limited';
export type UpstreamResearch = {
  status: 'available' | 'partial' | 'unavailable';
  reasons: EvidenceReason[];
  sources: UpstreamDocument[];
  attempts: ResearchAttempt[];
  repository?: UpstreamRepository;
  head?: { sha: string; ref: string };
  /** The target's checked tags, in order; empty when its repository could not be read. */
  tags?: TagRead[];
  comparison?: ComparisonEnd;
  /** The registry names no public GitHub repository this review can read; no tag was looked for. */
  unsourced?: true;
};
export async function githubData(
  reader: UpstreamReader,
  target: Omit<GithubUpstreamTarget, 'kind'>,
  fresh = false,
) {
  const result = await reader.read({ kind: 'github', ...target }, fresh);
  if (result.status !== 'available' || !result.data)
    throw new UpstreamFailure(result.reasons[0] ?? 'unknown', result.refusedBy, result.moved);
  return result.data;
}
/** A read whose 404, and only that, is the given answer; the reader's `missing` is always a 404. */
async function githubAnswer(
  reader: UpstreamReader,
  target: Omit<GithubUpstreamTarget, 'kind'>,
  answer: TagAnswered,
  fresh = false,
) {
  try {
    return await githubData(reader, target, fresh);
  } catch (error) {
    if (upstreamFailureReason(error) === 'missing') throw new AnsweredFailure('missing', answer);
    throw error;
  }
}
export async function publicRepository(repository: string, reader: UpstreamReader) {
  const data = await githubData(reader, { repository, resource: 'repository' });
  requireUpstream(
    data.private === false &&
      typeof data.full_name === 'string' &&
      data.full_name.toLowerCase() === repository.toLowerCase(),
    'conflict',
  );
}
/**
 * The registry names no repository this review can read, which a rerun would find again: no link, one
 * to another host, or one in a form that isn't accepted (Repository Links Amendment, rule 2).
 */
class UnsourcedFailure extends UpstreamFailure {}
// The link patterns have no `u` flag: with it, `i` also reads letters such as the Kelvin sign as `k`.
/** npm's short forms for a GitHub repository: `owner/repo` and `github:owner/repo`. */
const SHORT_REPOSITORY = /^(?:github:)?([a-z\d][a-z\d-]*\/[a-z\d_.-]+)$/i;
/**
 * The start of npm's other links to GitHub, up to `OWNER/REPO`. Only `git` may be the user name. An
 * SSH link may have `:` there too, but digits after it are a port.
 */
const NPM_LINK =
  /^(?:git:\/\/github\.com\/|(?:git\+)?(?:http:\/\/|https:\/\/git@)github\.com\/|(?:git\+)?ssh:\/\/git@github\.com(?:\/|:(?!\d+\/))|git@github\.com:)/i;
/** The web URL an npm link stands for, without the branch, tag, or commit after its `#`. */
function npmRepositoryUrl(value: unknown) {
  if (typeof value !== 'string') return value;
  const link = value.replace(/#.*$/su, '');
  const short = SHORT_REPOSITORY.exec(link);
  return short ? 'https://github.com/' + short[1] : link.replace(NPM_LINK, 'https://github.com/');
}
/** A web URL that is nothing but a GitHub repository, matched as written: a URL parser hides `..`. */
const WEB_LINK = /^(?:git\+)?https:\/\/github\.com\/([a-z\d][a-z\d-]*\/[a-z\d_.-]+)\/?$/i;
/** The lowercase `owner/repo` a web URL names on GitHub. */
function githubPath(link: string): string {
  const path = WEB_LINK.exec(link.trim())?.[1]
    .replace(/\.git$/u, '')
    .toLowerCase();
  requireUpstream(path && !/\/\.{0,2}$/u.test(path), 'unsupported');
  return path;
}
/**
 * The one repository the links name. A single link that can't be read is an answer; one beside
 * another link is not, because the two may name different repositories.
 */
function linkedRepository(links: readonly string[]): string {
  const distinct = [...new Set(links)];
  if (!distinct.length) throw new UnsourcedFailure('unsupported');
  try {
    const named = new Set(distinct.map(githubPath));
    requireUpstream(named.size === 1, 'conflict');
    return [...named][0];
  } catch (error) {
    if (distinct.length > 1) throw error;
    throw new UnsourcedFailure(upstreamFailureReason(error));
  }
}
export function repositoryCandidate(
  metadata: Readonly<Record<string, unknown>>,
): UpstreamRepository {
  const repo = metadata.repository;
  const links: unknown[] = [npmRepositoryUrl(isPlainObject(repo) ? repo.url : repo)];
  if (isPlainObject(metadata.project_urls))
    for (const [key, value] of Object.entries(metadata.project_urls)) {
      if (['source', 'source code', 'repository'].includes(key.toLowerCase())) links.push(value);
    }
  const repository = linkedRepository(links.filter((v): v is string => typeof v === 'string'));
  if (!isPlainObject(repo) || repo.directory === undefined) return { repository, directory: '' };
  const { directory } = repo;
  // Publishers write a folder as `./packages/orbit/` too.
  const folder =
    typeof directory === 'string'
      ? directory.replace(/^\.\//u, '').replace(/(?<=.)\/$/u, '')
      : directory;
  if (folder !== '' && !isEvidencePath(folder)) throw new UnsourcedFailure('unsupported');
  return { repository, directory: String(folder) };
}
/** Whether the metadata alone says that no repository can be read, so nothing is asked of GitHub. */
export function namesNoRepository(metadata: Readonly<Record<string, unknown>>): boolean {
  try {
    repositoryCandidate(metadata);
    return false;
  } catch (error) {
    if (error instanceof UpstreamFailure) return error instanceof UnsourcedFailure;
    throw error;
  }
}
/** GitHub repository names are case-insensitive; tag names are compared exactly. */
function existenceKey(repository: string, tag: string) {
  return JSON.stringify([repository.toLowerCase(), tag]);
}
/**
 * Asks the reader's existence query about each candidate the run's map has not answered, and keeps
 * every answer for the run (amendment item 7). Without a map, or a reader that can ask, it does
 * nothing, so every candidate is probed over REST as today.
 */
export async function settleTagExistence(
  reader: UpstreamReader,
  candidates: readonly TagCandidate[],
): Promise<void> {
  const map = reader.existence;
  if (!map || !reader.tagExistence) return;
  const unanswered = new Map<string, TagCandidate>();
  for (const candidate of candidates) {
    const key = existenceKey(candidate.repository, candidate.tag);
    if (!map.has(key)) unanswered.set(key, candidate);
  }
  if (!unanswered.size) return;
  const answers = await reader.tagExistence([...unanswered.values()]);
  // Answers are paired by the candidate each names, never by position. Only asked candidates are
  // filed, so an answer for any other is ignored; disagreeing answers for one candidate, or none,
  // leave it `unknown`.
  const settled = new Map<string, TagExistence>();
  for (const { candidate, answer } of answers) {
    const key = existenceKey(candidate.repository, candidate.tag);
    const prior = settled.get(key);
    settled.set(key, prior === undefined || prior === answer ? answer : 'unknown');
  }
  for (const key of unanswered.keys()) map.set(key, settled.get(key) ?? 'unknown');
}
/**
 * The exact tags the release and comparison stages probe for one package side, within the
 * candidate cap; none when its metadata names no supported repository.
 */
export function packageTagCandidates(
  target: PackageResearchTarget,
  reader: UpstreamReader,
): TagCandidate[] {
  let repo: UpstreamRepository;
  try {
    repo = repositoryCandidate(target.metadata);
  } catch (error) {
    // The release stage skips exactly these, so there is nothing to ask about. Anything else is a
    // bug and propagates.
    if (error instanceof UpstreamFailure) return [];
    throw error;
  }
  return packageTags(target, repo)
    .slice(0, reader.limits.maxTagCandidates)
    .map((tag) => ({ repository: repo.repository, tag }));
}
/** `fresh` reads the ref itself again rather than from the run cache; objects never change. */
export async function resolveUpstreamRef(
  repository: string,
  ref: string,
  reader: UpstreamReader,
  fresh = false,
): Promise<
  | { status: 'available'; sha: string; ref: string }
  /**
   * `absent` when GitHub answered that the tag itself does not exist; `held` when the read would
   * have used a request kept by `UpstreamReader.hold`.
   */
  | { status: 'unavailable'; reason: EvidenceReason; absent?: true; held?: true }
> {
  // An absent answer settles the tag as a REST 404 would, with no request; `present` and
  // `unknown` are proved over REST, since a GraphQL answer is never proof (amendment items 2-3).
  if (
    ref.startsWith('tags/') &&
    reader.existence?.get(existenceKey(repository, ref.slice('tags/'.length))) === 'absent'
  )
    return { status: 'unavailable', reason: 'missing', absent: true };
  try {
    const data = await githubAnswer(reader, { repository, resource: 'ref', ref }, 'no_tag', fresh);
    requireUpstream(data.ref === 'refs/' + ref && isPlainObject(data.object), 'conflict');
    let object = data.object;
    const seen = new Set<string>();
    for (let depth = 0; depth <= reader.limits.maxTagDepth; depth++) {
      requireUpstream(typeof object.sha === 'string' && /^[a-f\d]{40}$/u.test(object.sha));
      requireUpstream(!seen.has(object.sha), 'conflict');
      seen.add(object.sha);
      if (object.type === 'commit') return { status: 'available', sha: object.sha, ref };
      requireUpstream(object.type === 'tag', 'unsupported');
      requireUpstream(depth < reader.limits.maxTagDepth, 'budget');
      const tag = await githubData(reader, { repository, resource: 'tag', sha: object.sha });
      requireUpstream(tag.sha === object.sha && isPlainObject(tag.object), 'conflict');
      object = tag.object;
    }
    throw new UpstreamFailure('budget');
  } catch (error) {
    return {
      status: 'unavailable',
      reason: upstreamFailureReason(error),
      ...(error instanceof AnsweredFailure ? { absent: true } : {}),
      ...(error instanceof UpstreamFailure && error.limit === 'held' ? { held: true } : {}),
    };
  }
}
export async function immutableContents(
  repo: UpstreamRepository,
  sha: string,
  path: string,
  reader: UpstreamReader,
) {
  const fullPath = repo.directory ? repo.directory + '/' + path : path;
  const data = await githubData(reader, {
    repository: repo.repository,
    resource: 'contents',
    sha,
    path: fullPath,
  });
  const bytes = decodedContents(data);
  reader.spend(byteWork(bytes.byteLength));
  requireUpstream(bytes.byteLength <= reader.limits.maxResponseBytes, 'budget');
  verifyContents(data, bytes);
  return bytes;
}
/** A contents response's file, decoded from its base64 text; the probe times it per byte. */
export function decodedContents(data: Readonly<Record<string, unknown>>): Buffer {
  requireUpstream(
    data.type === 'file' && data.encoding === 'base64' && typeof data.content === 'string',
    'unsupported',
  );
  const encoded = (data.content as string).replace(/\n/gu, '');
  requireUpstream(/^(?:[A-Za-z\d+/]{4})*(?:[A-Za-z\d+/]{2}==|[A-Za-z\d+/]{3}=)?$/u.test(encoded));
  return Buffer.from(encoded, 'base64');
}
/** Requires the decoded bytes to be the blob the response names, by its git object hash. */
export function verifyContents(data: Readonly<Record<string, unknown>>, bytes: Buffer): void {
  const hash = createHash('sha1')
    .update('blob ' + bytes.byteLength + '\0')
    .update(bytes)
    .digest('hex');
  requireUpstream(
    data.sha === hash && (data.size === undefined || data.size === bytes.length),
    'conflict',
  );
}
async function packageManifest(
  target: PackageResearchTarget,
  repo: UpstreamRepository,
  sha: string,
  reader: UpstreamReader,
) {
  const path = target.ecosystem === 'npm' ? 'package.json' : 'pyproject.toml';
  let bytes: Buffer;
  try {
    bytes = await immutableContents(repo, sha, path, reader);
  } catch (error) {
    // Only the read itself can be `missing`; decoding and checking the file never are.
    if (upstreamFailureReason(error) === 'missing') throw otherPackage('missing');
    throw error;
  }
  if (target.ecosystem === 'npm')
    return upstreamCopy(
      JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)),
      reader.limits,
    );
  const n = reader.limits.maxJsonEntries;
  const parsed = readToml(bytes, {
    maxFileBytes: reader.limits.maxResponseBytes,
    maxTomlDepth: reader.limits.maxJsonDepth,
    maxTomlEntries: n,
    maxStringBytes: reader.limits.maxResponseBytes,
    maxPackages: n,
    maxDeclarations: n,
    maxEdges: n,
    maxRequirementTokens: n,
    maxMarkerDepth: reader.limits.maxJsonDepth,
  });
  requireUpstream(
    parsed.kind === 'parsed',
    parsed.kind === 'unavailable' ? parsed.reason : 'malformed',
  );
  return parsed.value.project;
}
const otherPackage = (reason: EvidenceReason) => new AnsweredFailure(reason, 'other_package');
export async function packageCorrespondence(
  target: PackageResearchTarget,
  repo: UpstreamRepository,
  sha: string,
  reader: UpstreamReader,
) {
  const manifest = await packageManifest(target, repo, sha, reader);
  if (!isPlainObject(manifest) || typeof manifest.name !== 'string')
    throw otherPackage('unsupported');
  // Dynamic Python versions (and unversioned manifests) cannot be proven from static content.
  if (typeof manifest.version !== 'string') throw otherPackage('unsupported');
  const name =
    target.ecosystem === 'uv'
      ? manifest.name.toLowerCase().replace(/[-_.]+/gu, '-')
      : manifest.name;
  if (name !== target.name || manifest.version !== target.version) throw otherPackage('conflict');
}
export function releaseIdentity(
  data: Readonly<Record<string, unknown>>,
  repository: string,
  tag: string,
): { url: string; title: string } {
  requireUpstream(
    Number.isSafeInteger(data.id) && Number(data.id) > 0 && data.tag_name === tag,
    'conflict',
  );
  if (data.draft === true) throw new AnsweredFailure('missing', 'no_notes');
  requireUpstream(
    data.draft === false &&
      upstreamText(data.published_at) &&
      Number.isFinite(Date.parse(data.published_at)),
    'missing',
  );
  const url = 'https://github.com/' + repository + '/releases/tag/' + encodeURIComponent(tag);
  requireUpstream(typeof data.html_url === 'string', 'conflict');
  const html = new URL(data.html_url),
    path = decodeURIComponent(html.pathname),
    prefix = '/' + repository + '/releases/tag/';
  // GitHub owner/repository names are case-insensitive and html_url uses canonical case; tags are not.
  requireUpstream(
    path.length === prefix.length + tag.length &&
      path.slice(0, prefix.length).toLowerCase() === prefix.toLowerCase() &&
      path.slice(prefix.length) === tag &&
      html.origin === 'https://github.com' &&
      !html.search &&
      !html.hash &&
      !html.username &&
      !html.password,
    'conflict',
  );
  return { url, title: upstreamText(data.name) ? data.name : tag };
}
export function releaseDocument(
  data: Readonly<Record<string, unknown>>,
  repository: string,
  tag: string,
): Omit<UpstreamDocument, 'range'> {
  const identity = releaseIdentity(data, repository, tag);
  if (data.body === null || (typeof data.body === 'string' && !data.body.trim()))
    throw new AnsweredFailure('missing', 'no_notes');
  requireUpstream(typeof data.body === 'string', 'missing');
  return { kind: 'release', ...identity, text: data.body };
}
/** A tag's commit, or the failure its read ended with. */
async function tagCommit(repository: string, tag: string, reader: UpstreamReader) {
  const resolved = await resolveUpstreamRef(repository, 'tags/' + tag, reader);
  if (resolved.status === 'available') return resolved;
  throw resolved.absent
    ? new AnsweredFailure(resolved.reason, 'no_tag')
    : new UpstreamFailure(resolved.reason);
}
/** Whether the tag, asked for again, still leads to the commit it was proven at. */
async function unmoved(
  repository: string,
  tag: string,
  sha: string,
  reader: UpstreamReader,
  fresh: boolean,
) {
  const again = await resolveUpstreamRef(repository, 'tags/' + tag, reader, fresh);
  return again.status === 'available' && again.sha === sha;
}
export async function targetAtTag(
  target: PackageResearchTarget,
  repo: UpstreamRepository,
  tag: string,
  reader: UpstreamReader,
) {
  const resolved = await tagCommit(repo.repository, tag, reader);
  await packageCorrespondence(target, repo, resolved.sha, reader);
  const still = (fresh: boolean) => unmoved(repo.repository, tag, resolved.sha, reader, fresh);
  let document: Omit<UpstreamDocument, 'range'>;
  try {
    const release = await githubAnswer(
      reader,
      { repository: repo.repository, resource: 'release', ref: tag },
      'no_notes',
    );
    document = releaseDocument(release, repo.repository, tag);
  } catch (error) {
    if (!(error instanceof AnsweredFailure)) throw error;
    // A tag without notes is an answer only while it is still proven; the reason stays either way.
    throw (await still(true))
      ? new AnsweredFailure(error.reason, error.answer, resolved.sha)
      : new UpstreamFailure(error.reason);
  }
  // The run cache may answer this one, so a tag that moves while its notes are read isn't noticed: a
  // stated limit, since asking again for every package with notes would outrun the request share.
  requireUpstream(await still(false), 'conflict');
  return { document, resolved };
}
export function releaseAttempt(
  target: PackageResearchTarget,
  { repository }: UpstreamRepository,
  tag: string,
  reasons: EvidenceReason[],
): ResearchAttempt {
  return {
    stage: 'release',
    target: tag,
    url: 'https://github.com/' + repository + '/releases/tag/' + encodeURIComponent(tag),
    outcome: reasons.length ? 'unavailable' : 'available',
    reasons,
    range: { from: null, to: target.version },
  };
}
/** The notes at a tag proven to be the target's, as a source, with the record of reading them. */
async function releaseAtTag(
  target: PackageResearchTarget,
  repo: UpstreamRepository,
  tag: string,
  reader: UpstreamReader,
) {
  const { document, resolved } = await targetAtTag(target, repo, tag, reader);
  const source: UpstreamDocument = {
    ...document,
    text: `Tag ${tag} resolves to ${resolved.sha}; package identity verified.\n${document.text}`,
    range: { from: null, to: target.version },
  };
  return { source, resolved, attempt: releaseAttempt(target, repo, tag, []) };
}
export async function collectTargetRelease(
  target: PackageResearchTarget,
  reader: UpstreamReader,
): Promise<UpstreamResearch> {
  const tags: TagRead[] = [];
  const result: UpstreamResearch = {
    status: 'unavailable',
    reasons: [],
    sources: [],
    attempts: [],
    tags,
  };
  try {
    const repo = repositoryCandidate(target.metadata);
    await publicRepository(repo.repository, reader);
    result.repository = repo;
    const candidates = packageTags(target, repo);
    for (const [index, tag] of candidates.entries()) {
      try {
        requireUpstream(index < reader.limits.maxTagCandidates, 'budget');
        const { source, resolved, attempt } = await releaseAtTag(target, repo, tag, reader);
        result.sources.push(source);
        tags.push({ tag, outcome: 'notes', sha: resolved.sha });
        result.head = { sha: resolved.sha, ref: tag };
        result.status = 'available';
        result.attempts.push(attempt);
        return result;
      } catch (error) {
        const reason = upstreamFailureReason(error);
        tags.push(failedTag(tag, error));
        result.reasons.push(reason);
        result.attempts.push({
          ...releaseAttempt(target, repo, tag, [reason]),
          outcome: index < reader.limits.maxTagCandidates ? 'unavailable' : 'skipped',
        });
      }
    }
  } catch (error) {
    const reason = upstreamFailureReason(error);
    // Tags catch their own failures, so a 301 here is GitHub's answer about the repository.
    const isRenamed = error instanceof UpstreamFailure && error.moved;
    if (error instanceof UnsourcedFailure || isRenamed) result.unsourced = true;
    result.reasons.push(reason);
    result.attempts.push({
      stage: 'release',
      target: target.version,
      url: null,
      outcome: 'skipped',
      reasons: [reason],
      range: null,
    });
  }
  result.reasons = [...new Set(result.reasons)];
  return result;
}

/** Where else a version's notes may be. One of these tags is read: see `chosenTag`. */
export type OtherTags = Readonly<{
  /** The folder is only where to look: the manifest there must name the package and version. */
  repo: UpstreamRepository;
  /** Tags that carry the package's name, in order. */
  named: readonly string[];
  /** Those the run has no answer for yet, so the next existence query asks about them. */
  unasked: readonly string[];
  /** The tag to read when none of those is known to exist. */
  fallback: string;
  /** Whether the folder is a guess, so the manifest may be at the root instead. */
  guessed: boolean;
}>;
/**
 * Where else an npm package's notes may be, once `release` found none (Release Name Tags Amendment,
 * Part A). Null when nothing is left to try.
 */
export function otherTags(
  target: PackageResearchTarget,
  release: UpstreamResearch,
  reader: UpstreamReader,
): OtherTags | null {
  const { repository: repo, tags: tried = [] } = release;
  if (target.ecosystem !== 'npm' || !repo || tried.length >= reader.limits.maxTagCandidates)
    return null;
  const { name, version } = target;
  const short = name.split('/').at(-1)!;
  const styles = [`${name}@`, `${short}@`, `${short}-v`, `${short}_v`];
  const named = styles
    .map((style) => style + version)
    .filter((tag) => !tried.some((read) => read.tag === tag));
  const unasked = named.filter((tag) => !reader.existence?.has(existenceKey(repo.repository, tag)));
  // A plain version tag can be another package's release, so it is only the fallback.
  if (repo.directory) return { repo, named, unasked, fallback: 'v' + version, guessed: false };
  // The root manifest already is this package, so its usual tag is the right one.
  if (tried.some((read) => read.outcome === 'no_notes')) return null;
  const plain = tried.find((read) => read.outcome === 'other_package');
  return {
    repo: { ...repo, directory: 'packages/' + short },
    named,
    unasked,
    fallback: plain?.tag ?? named[0],
    guessed: true,
  };
}
/**
 * The first named tag that is known to exist, if any. None when the query about these tags failed,
 * even if an earlier one found a tag here: the lookup may then cost no more than the fallback does.
 */
function foundTag({ repo, named, unasked }: OtherTags, reader: UpstreamReader): string | undefined {
  const answer = (tag: string) =>
    reader.existence?.get(existenceKey(repo.repository, tag)) ?? 'unknown';
  if (unasked.every((tag) => answer(tag) === 'unknown')) return undefined;
  return named.find((tag) => answer(tag) === 'present');
}
/** The one tag to read. */
export function chosenTag(other: OtherTags, reader: UpstreamReader): string {
  return foundTag(other, reader) ?? other.fallback;
}
/**
 * Reads the notes at one other tag, with the manifest in the package's folder or at the root. Its
 * reasons are the attempt's alone: a miss decides nothing. Null when the folder was a guess and has
 * no manifest, so the root is still to be read.
 */
export async function collectOtherTagNotes(
  target: PackageResearchTarget,
  other: OtherTags,
  reader: UpstreamReader,
  atRoot: boolean,
): Promise<UpstreamResearch | null> {
  const repo = atRoot ? { ...other.repo, directory: '' } : other.repo;
  const found = foundTag(other, reader);
  const tag = chosenTag(other, reader);
  // The fallback's root manifest was already refused, or the query failed and may not cost more.
  const mayBeRoot = !atRoot && found !== undefined && other.guessed;
  return await releaseAtTag(target, repo, tag, reader).then(
    ({ source, attempt }) => ({
      status: 'available',
      reasons: [],
      sources: [source],
      attempts: [attempt],
    }),
    (error: unknown) => {
      // A folder that holds another package is an answer; only one without a manifest isn't.
      const { outcome } = failedTag(tag, error);
      const reason = upstreamFailureReason(error);
      if (mayBeRoot && outcome === 'other_package' && reason === 'missing') return null;
      return {
        status: 'unavailable',
        reasons: [],
        sources: [],
        attempts: [releaseAttempt(target, repo, tag, [reason])],
      };
    },
  );
}

type Endpoint = Readonly<{ sha: string; value: string }>;
type ComparisonState = {
  valid: boolean;
  total: number | null;
  messages: Map<string, string>;
  /** Each commit's `parents` as the compare page listed them, checked only when they are used. */
  parents: Map<string, unknown>;
  mergeBase: unknown;
  patches: string[];
  forward: boolean;
  filesComplete: boolean;
  /** Page 1 did not fit at one commit, so no file list was read (#472, item 3). */
  filesDropped: boolean;
  /** The comparison's first commit, read from its Git commit object when the file list was dropped. */
  earliest: { sha: string; message: string } | null;
  /** The status every page must repeat. */
  status: unknown;
  reasons: Set<EvidenceReason>;
  /** Something is missing, corrupt, or contradictory, so the comparison is not just limited. */
  failed: boolean;
};
/** Records a problem and whether it leaves the comparison `limited` or `failed`. */
function problem(state: ComparisonState, end: 'limited' | 'failed', reason: EvidenceReason) {
  state.reasons.add(reason);
  if (end === 'failed') state.failed = true;
}
const FULL_SHA = /^[a-f\d]{40}$/u;
function comparisonIdentity(
  data: Readonly<Record<string, unknown>>,
  base: Endpoint,
  state: ComparisonState,
) {
  requireUpstream(isPlainObject(data.base_commit) && data.base_commit.sha === base.sha, 'conflict');
  requireUpstream(isPlainObject(data.merge_base_commit));
  requireUpstream(Number.isSafeInteger(data.total_commits) && Number(data.total_commits) >= 0);
  requireUpstream(state.total === null || state.total === data.total_commits, 'conflict');
  state.total = Number(data.total_commits);
  // The first-commit search trusts one merge base, so every page must report the same one.
  requireUpstream(
    state.mergeBase === null || state.mergeBase === data.merge_base_commit.sha,
    'conflict',
  );
  state.mergeBase = data.merge_base_commit.sha;
  state.forward =
    data.status === 'ahead' &&
    data.behind_by === 0 &&
    data.ahead_by === state.total &&
    data.merge_base_commit.sha === base.sha;
  // `ahead` with other counts or another merge base contradicts itself.
  const behind =
    (data.status === 'diverged' || data.status === 'behind') && Number(data.behind_by) > 0;
  const consistent = state.forward || behind || data.status === 'identical';
  if (state.status !== null && state.status !== data.status) state.failed = true;
  state.status = data.status;
  if (!state.forward) problem(state, consistent ? 'limited' : 'failed', 'unsupported');
}
function comparisonCommits(data: Readonly<Record<string, unknown>>, state: ComparisonState) {
  requireUpstream(Array.isArray(data.commits));
  for (const commit of data.commits) {
    requireUpstream(
      isPlainObject(commit) && typeof commit.sha === 'string' && FULL_SHA.test(commit.sha),
    );
    requireUpstream(isPlainObject(commit.commit) && typeof commit.commit.message === 'string');
    requireUpstream(!state.messages.has(commit.sha), 'conflict');
    state.messages.set(commit.sha, commit.commit.message);
    state.parents.set(commit.sha, commit.parents);
  }
  requireUpstream(state.messages.size <= state.total!, 'conflict');
}
function comparisonFiles(data: Readonly<Record<string, unknown>>, state: ComparisonState) {
  requireUpstream(Array.isArray(data.files));
  state.filesComplete =
    data.files.length < limit('github.compareMaxFiles') &&
    data.files.every(
      (file) =>
        isPlainObject(file) && upstreamText(file.filename) && typeof file.patch === 'string',
    );
  // GitHub leaves out a patch it won't show, as for a binary file; anything else is corrupt.
  const listed = data.files.every(
    (file) =>
      isPlainObject(file) &&
      upstreamText(file.filename) &&
      ['string', 'undefined'].includes(typeof file.patch),
  );
  if (!state.filesComplete) problem(state, listed ? 'limited' : 'failed', 'truncated');
  state.patches = data.files
    .filter(
      (file) =>
        isPlainObject(file) && typeof file.filename === 'string' && typeof file.patch === 'string',
    )
    .map((file) => file.filename + '\n' + file.patch);
}
/** A full commit SHA, or `malformed` (#472, item 4.2). */
function fullSha(value: unknown): string {
  requireUpstream(typeof value === 'string' && FULL_SHA.test(value));
  return value;
}
/**
 * The parents of the commits read that are neither read nor the merge base, in order of first
 * appearance: commits in comparison order, each one's parents in listed order (#472, item 4.2).
 */
function earliestCandidates(state: ComparisonState, mergeBase: string): string[] {
  const candidates = new Set<string>();
  for (const parents of state.parents.values()) {
    requireUpstream(Array.isArray(parents));
    for (const parent of parents) {
      requireUpstream(isPlainObject(parent));
      const sha = fullSha(parent.sha);
      if (!state.messages.has(sha) && sha !== mergeBase) candidates.add(sha);
    }
  }
  return [...candidates];
}
/**
 * Whether a candidate is in the range: not reachable from the merge base. Read from the comparison
 * of the merge base with the candidate at page 2 of one commit, which carries no file list (#472,
 * item 4.3).
 */
async function inRange(
  repository: string,
  mergeBase: string,
  candidate: string,
  reader: UpstreamReader,
): Promise<boolean> {
  const data = await githubData(reader, {
    repository,
    resource: 'compare',
    base: mergeBase,
    head: candidate,
    page: 2,
    perPage: 1,
  });
  requireUpstream(isPlainObject(data.base_commit));
  requireUpstream(data.base_commit.sha === mergeBase, 'conflict');
  if (data.status === 'behind' || data.status === 'identical') return false;
  requireUpstream(data.status === 'ahead' || data.status === 'diverged');
  return true;
}
/**
 * The comparison's first commit, when every other commit was read from the files-free pages (#472,
 * item 4). It is the head when the head was not read; otherwise the one parent of the commits read
 * that is in the range, checked against the merge base only when there are several. A non-forward
 * comparison skips the checks: GitHub documents its commit list as `git log BASE..HEAD`, which with
 * several merge bases is not the list a check against the one merge base it reports describes
 * (open question 6).
 */
async function earliestSha(
  repository: string,
  head: Endpoint,
  state: ComparisonState,
  reader: UpstreamReader,
): Promise<string> {
  if (!state.messages.has(head.sha)) return head.sha;
  const mergeBase = fullSha(state.mergeBase);
  const candidates = earliestCandidates(state, mergeBase);
  requireUpstream(candidates.length, 'conflict');
  if (candidates.length === 1) return candidates[0];
  requireUpstream(state.forward, 'unsupported');
  for (const candidate of candidates)
    if (await inRange(repository, mergeBase, candidate, reader)) return candidate;
  throw new UpstreamFailure('conflict');
}
/** Reads the first commit's message from its Git commit object, or records why it is missing. */
async function readEarliest(
  repository: string,
  head: Endpoint,
  state: ComparisonState,
  reader: UpstreamReader,
) {
  // Only a read of every other commit leaves exactly one to find (item 4).
  if (!state.total || state.messages.size !== state.total - 1) return;
  try {
    const sha = await earliestSha(repository, head, state, reader);
    const data = await githubData(reader, { repository, resource: 'gitCommit', sha });
    requireUpstream(data.sha === sha, 'conflict');
    requireUpstream(typeof data.message === 'string');
    state.earliest = { sha, message: data.message };
  } catch (error) {
    // The missing commit itself is recorded as `truncated` by the count (item 4.5).
    problem(state, 'failed', upstreamFailureReason(error));
  }
}
/** The commits kept, in comparison order: the first commit read another way comes first. */
function orderedCommits(state: ComparisonState): Array<[string, string]> {
  const read = [...state.messages];
  return state.earliest ? [[state.earliest.sha, state.earliest.message], ...read] : read;
}
async function comparisonPages(
  repository: string,
  base: Endpoint,
  head: Endpoint,
  reader: UpstreamReader,
) {
  const state: ComparisonState = {
    valid: false,
    total: null,
    messages: new Map(),
    parents: new Map(),
    mergeBase: null,
    patches: [],
    forward: false,
    filesComplete: false,
    filesDropped: false,
    earliest: null,
    status: null,
    reasons: new Set(),
    failed: false,
  };
  let complete = false;
  try {
    await forEachLadderPage(
      reader,
      COMPARE_PAGE_SIZES,
      (page, perPage) => ({
        kind: 'github',
        repository,
        resource: 'compare',
        base: base.sha,
        head: head.sha,
        page,
        perPage,
      }),
      async ({ data, offset }) => {
        const before = state.messages.size;
        comparisonIdentity(data, base, state);
        comparisonCommits(data, state);
        // GitHub lists the changed files on the first page only, whatever its size.
        if (offset === 0) comparisonFiles(data, state);
        state.valid = true;
        return state.messages.size - before;
      },
      {
        // Only the first page carries the file list, so later pages climb back to full size.
        grow: true,
        // A first page that does not fit at one commit loses only its file list (#472).
        skipFirst: () => {
          state.filesDropped = true;
        },
      },
    );
    complete = true;
  } catch (error) {
    problem(state, 'failed', upstreamFailureReason(error));
  }
  // A dropped file list is our cap, not GitHub's: `budget`, never `truncated` (item 5).
  if (state.filesDropped) problem(state, 'limited', 'budget');
  if (!complete) {
    // Commits read before a failed page are kept; on the files-free route the missing ones are
    // recorded too (item 11).
    if (state.filesDropped && state.valid) problem(state, 'failed', 'truncated');
    return state;
  }
  if (state.filesDropped && state.valid) await readEarliest(repository, head, state, reader);
  const commits = orderedCommits(state);
  if (commits.length !== state.total) problem(state, 'failed', 'truncated');
  // The head check runs on the whole ordered list; a missing first commit that is the head leaves
  // nothing to check it against.
  const headKnown = !state.filesDropped || state.earliest !== null || state.messages.has(head.sha);
  if (state.forward && headKnown && commits.at(-1)?.[0] !== head.sha)
    problem(state, 'failed', 'conflict');
  return state;
}
function comparisonEnd(state: ComparisonState): ComparisonEnd {
  if (state.failed || !state.valid) return 'failed';
  if (!state.reasons.size) return 'complete';
  const read = !state.filesDropped;
  const content = [...orderedCommits(state).map(([, message]) => message), ...state.patches];
  return read && !content.some((text) => text.trim()) ? 'empty' : 'limited';
}
/** The compare source's notes, ahead of the messages so a cut excerpt keeps them (#472, item 7). */
function droppedFileNotes(state: ComparisonState): string {
  if (!state.filesDropped) return '';
  const notes = [
    "The changed-file list was not read because the comparison's first page did not fit the response limit, so no file changes were reviewed.",
  ];
  // One missing message is the first commit's; more mean a later page failed too.
  const missing = (state.total ?? 0) - orderedCommits(state).length;
  if (missing === 1)
    notes.push("One commit's message is missing: the comparison's first commit was not read.");
  else if (missing > 1)
    notes.push(
      `${missing} of ${state.total} commit messages are missing: the comparison was not read in full.`,
    );
  return notes.join('\n') + '\n';
}
export async function collectExactComparison(
  repository: string,
  base: Endpoint,
  head: Endpoint,
  reader: UpstreamReader,
): Promise<UpstreamResearch> {
  const state = await comparisonPages(repository, base, head, reader);
  const url = 'https://github.com/' + repository + '/compare/' + base.sha + '...' + head.sha;
  const reasons = [...state.reasons];
  const commits = orderedCommits(state);
  // With no file list, a comparison needs a commit message to be attributable content (item 6).
  const usable = state.valid && (!state.filesDropped || commits.length > 0);
  const status = !usable ? 'unavailable' : reasons.length ? 'partial' : 'available';
  const range = { from: base.value, to: head.value };
  const attempts: ResearchAttempt[] = [
    {
      stage: 'compare',
      target: base.value + '...' + head.value,
      url,
      outcome: usable ? 'available' : 'unavailable',
      reasons,
      range,
    },
  ];
  // The file list's own record tells a dropped list from commits lost to a spent share (item 8).
  if (state.filesDropped)
    attempts.push({
      stage: 'compare',
      target: base.value + '...' + head.value + ' changed files',
      url,
      outcome: 'unavailable',
      reasons: ['budget'],
      range,
    });
  return {
    status,
    reasons,
    comparison: comparisonEnd(state),
    sources: usable
      ? [
          {
            kind: 'compare',
            url,
            title: `${base.value} to ${head.value} upstream comparison`,
            text:
              `Exact commits ${base.sha} to ${head.sha}. ${status === 'available' ? 'Complete bounded comparison.' : 'Partial comparison; not all changes were reviewed.'}\n` +
              droppedFileNotes(state) +
              [...commits.map(([, message]) => message), ...state.patches].join('\n'),
            range,
          },
        ]
      : [],
    attempts,
  };
}
/** An absent later candidate must not hide what an earlier candidate proved wrong. */
function strongerFailure(previous: EvidenceReason, next: EvidenceReason) {
  return next === 'missing' ? previous : next;
}
/** The first tag proven for this version, every tag read up to it, and why none was proven. */
export async function packageVersionTags(
  target: PackageResearchTarget,
  repo: UpstreamRepository,
  reader: UpstreamReader,
) {
  const tags: TagRead[] = [];
  let failure: EvidenceReason = 'missing';
  for (const [index, tag] of packageTags(target, repo).entries()) {
    if (index >= reader.limits.maxTagCandidates) {
      tags.push({ tag, outcome: 'failed', sha: null });
      return { proven: null, tags, failure: 'budget' as const };
    }
    try {
      const { sha } = await tagCommit(repo.repository, tag, reader);
      await packageCorrespondence(target, repo, sha, reader);
      // The run cache may answer this one: a comparison asks for both its tags again at its end.
      requireUpstream(await unmoved(repo.repository, tag, sha, reader, false), 'conflict');
      tags.push({ tag, outcome: 'proven', sha });
      return { proven: { sha, value: target.version, ref: tag }, tags, failure };
    } catch (error) {
      // Like the target-release stage, one unproven candidate does not rule out the next.
      tags.push(failedTag(tag, error));
      failure = strongerFailure(failure, upstreamFailureReason(error));
    }
  }
  return { proven: null, tags, failure };
}
export async function resolvePackageVersion(
  target: PackageResearchTarget,
  repo: UpstreamRepository,
  reader: UpstreamReader,
) {
  const { proven, failure } = await packageVersionTags(target, repo, reader);
  if (!proven) throw new UpstreamFailure(failure);
  return proven;
}
export function packageTags(target: PackageResearchTarget, repo: UpstreamRepository) {
  return repo.directory
    ? [target.name + '@' + target.version]
    : ['v' + target.version, target.version];
}
/**
 * Whether two versions of a package can have a comparison at all: they differ, and both name the
 * same usable repository and directory. An unusable target repository is a failure, not this.
 */
function comparable(base: PackageResearchTarget, head: PackageResearchTarget): boolean {
  if (base.version === head.version) return false;
  let after: UpstreamRepository;
  try {
    after = repositoryCandidate(head.metadata);
  } catch {
    return true;
  }
  try {
    const before = repositoryCandidate(base.metadata);
    return before.repository === after.repository && before.directory === after.directory;
  } catch (error) {
    return !(error instanceof UpstreamFailure);
  }
}
/** The proven tag, or a throw that first says whether every tag was answered. */
function provenTag(read: Awaited<ReturnType<typeof packageVersionTags>>, onAnswered: () => void) {
  if (read.proven) return read.proven;
  if (read.tags.every((tag) => tag.outcome !== 'failed')) onAnswered();
  throw new UpstreamFailure(read.failure);
}
export async function collectPackageComparison(
  base: PackageResearchTarget,
  head: PackageResearchTarget,
  reader: UpstreamReader,
): Promise<UpstreamResearch> {
  let comparison: ComparisonEnd = comparable(base, head) ? 'failed' : 'unneeded';
  let tags: TagRead[] = [];
  const unneeded = () => {
    comparison = 'unneeded';
  };
  try {
    requireUpstream(
      base.ecosystem === head.ecosystem && base.name === head.name && base.version !== head.version,
      'unsupported',
    );
    const before = repositoryCandidate(base.metadata),
      after = repositoryCandidate(head.metadata);
    requireUpstream(
      before.repository === after.repository && before.directory === after.directory,
      'conflict',
    );
    await publicRepository(before.repository, reader);
    // The proposed endpoint first: the target-release stage has already probed its candidates, so
    // a missing proposed tag answers from the run cache and the base candidates are never probed
    // for a comparison that cannot be built (#432).
    const target = await packageVersionTags(head, after, reader);
    tags = target.tags;
    const to = provenTag(target, unneeded);
    const previous = await packageVersionTags(base, before, reader);
    const from = provenTag(previous, unneeded);
    const compared = await collectExactComparison(before.repository, from, to, reader);
    // Only a complete comparison makes up for an old tag whose read failed.
    const oldTagFailed = previous.tags.some((tag) => tag.outcome === 'failed');
    const end = compared.comparison;
    try {
      for (const endpoint of [from, to]) {
        const { ref, sha } = endpoint;
        requireUpstream(await unmoved(before.repository, ref, sha, reader, true), 'conflict');
      }
      return {
        ...compared,
        repository: after,
        head: { sha: to.sha, ref: to.ref },
        tags,
        comparison: oldTagFailed && end !== 'complete' ? 'failed' : end,
      };
    } catch (error) {
      const reason = upstreamFailureReason(error);
      return {
        ...compared,
        tags,
        comparison: 'failed',
        status: compared.sources.length ? 'partial' : 'unavailable',
        reasons: [...new Set([...compared.reasons, reason])],
        sources: compared.sources.map((doc) => ({
          ...doc,
          range: null,
          text:
            'Package tag correspondence changed after collection; exact version applicability is unknown.\n' +
            doc.text,
        })),
        attempts: [
          ...compared.attempts,
          {
            stage: 'compare',
            target: 'Final package tag recheck',
            url: null,
            outcome: 'unavailable',
            reasons: [reason],
            range: null,
          },
        ],
      };
    }
  } catch (error) {
    const reason = upstreamFailureReason(error);
    return {
      status: 'unavailable',
      reasons: [reason],
      sources: [],
      tags,
      comparison,
      attempts: [
        {
          stage: 'compare',
          target: base.version + '...' + head.version,
          url: null,
          outcome: 'skipped',
          reasons: [reason],
          range: { from: base.version, to: head.version },
        },
      ],
    };
  }
}
