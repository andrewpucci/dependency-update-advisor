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
export type UpstreamResearch = {
  status: 'available' | 'partial' | 'unavailable';
  reasons: EvidenceReason[];
  sources: UpstreamDocument[];
  attempts: ResearchAttempt[];
  repository?: UpstreamRepository;
  head?: { sha: string; ref: string };
};
export async function githubData(
  reader: UpstreamReader,
  target: Omit<GithubUpstreamTarget, 'kind'>,
) {
  const result = await reader.read({ kind: 'github', ...target });
  requireUpstream(result.status === 'available' && result.data, result.reasons[0] ?? 'unknown');
  return result.data;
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
export function repositoryCandidate(
  metadata: Readonly<Record<string, unknown>>,
): UpstreamRepository {
  const repo = metadata.repository;
  const candidates: unknown[] = [];
  if (typeof repo === 'string') candidates.push(repo);
  if (isPlainObject(repo)) candidates.push(repo.url);
  if (isPlainObject(metadata.project_urls))
    for (const [key, value] of Object.entries(metadata.project_urls)) {
      if (['source', 'source code', 'repository'].includes(key.toLowerCase()))
        candidates.push(value);
    }
  const normalized = new Set(
    candidates
      .filter((v): v is string => typeof v === 'string')
      .map((value) => {
        const url = new URL(value.replace(/^git\+https:/u, 'https:'));
        requireUpstream(
          url.origin === 'https://github.com' &&
            !url.username &&
            !url.password &&
            !url.search &&
            !url.hash,
          'unsupported',
        );
        requireUpstream(/^\/[a-z\d][a-z\d-]*\/[a-z\d_.-]+\/?$/iu.test(url.pathname), 'unsupported');
        return url.pathname
          .replace(/^\/|\/$/gu, '')
          .replace(/\.git$/u, '')
          .toLowerCase();
      }),
  );
  requireUpstream(normalized.size === 1, normalized.size ? 'conflict' : 'unsupported');
  const directory = isPlainObject(repo) && repo.directory !== undefined ? repo.directory : '';
  requireUpstream(directory === '' || isEvidencePath(directory), 'unsupported');
  return { repository: [...normalized][0], directory: String(directory) };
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
    // The release stage skips exactly these, so there is nothing to ask about: a refusal of the
    // metadata's repository (unsupported or conflicting URLs) or a repository string that is not a
    // URL at all. Anything else is a bug and propagates.
    if (error instanceof UpstreamFailure || invalidUrl(error)) return [];
    throw error;
  }
  return packageTags(target, repo)
    .slice(0, reader.limits.maxTagCandidates)
    .map((tag) => ({ repository: repo.repository, tag }));
}
/** The error `new URL` throws for a string it cannot parse. */
function invalidUrl(error: unknown) {
  return error instanceof TypeError && (error as { code?: unknown }).code === 'ERR_INVALID_URL';
}
export async function resolveUpstreamRef(
  repository: string,
  ref: string,
  reader: UpstreamReader,
): Promise<
  | { status: 'available'; sha: string; ref: string }
  | { status: 'unavailable'; reason: EvidenceReason }
> {
  // An absent answer settles the tag as a REST 404 would, with no request; `present` and
  // `unknown` are proved over REST, since a GraphQL answer is never proof (amendment items 2-3).
  if (
    ref.startsWith('tags/') &&
    reader.existence?.get(existenceKey(repository, ref.slice('tags/'.length))) === 'absent'
  )
    return { status: 'unavailable', reason: 'missing' };
  try {
    const data = await githubData(reader, { repository, resource: 'ref', ref });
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
    return { status: 'unavailable', reason: upstreamFailureReason(error) };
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
  const bytes = await immutableContents(repo, sha, path, reader);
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
export async function packageCorrespondence(
  target: PackageResearchTarget,
  repo: UpstreamRepository,
  sha: string,
  reader: UpstreamReader,
) {
  const manifest = await packageManifest(target, repo, sha, reader);
  requireUpstream(isPlainObject(manifest) && typeof manifest.name === 'string', 'unsupported');
  // Dynamic Python versions (and unversioned manifests) cannot be proven from static content.
  requireUpstream(typeof manifest.version === 'string', 'unsupported');
  const name =
    target.ecosystem === 'uv'
      ? manifest.name.toLowerCase().replace(/[-_.]+/gu, '-')
      : manifest.name;
  requireUpstream(name === target.name && manifest.version === target.version, 'conflict');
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
  requireUpstream(typeof data.body === 'string' && data.body.trim().length > 0, 'missing');
  return { kind: 'release', ...identity, text: data.body };
}
export async function targetAtTag(
  target: PackageResearchTarget,
  repo: UpstreamRepository,
  tag: string,
  reader: UpstreamReader,
) {
  const resolved = await resolveUpstreamRef(repo.repository, 'tags/' + tag, reader);
  requireUpstream(
    resolved.status === 'available',
    resolved.status === 'unavailable' ? resolved.reason : 'unknown',
  );
  await packageCorrespondence(target, repo, resolved.sha, reader);
  const release = await githubData(reader, {
    repository: repo.repository,
    resource: 'release',
    ref: tag,
  });
  const document = releaseDocument(release, repo.repository, tag);
  const recheck = await resolveUpstreamRef(repo.repository, 'tags/' + tag, reader);
  requireUpstream(recheck.status === 'available' && recheck.sha === resolved.sha, 'conflict');
  return { document, resolved };
}
export async function collectTargetRelease(
  target: PackageResearchTarget,
  reader: UpstreamReader,
): Promise<UpstreamResearch> {
  const result: UpstreamResearch = {
    status: 'unavailable',
    reasons: [],
    sources: [],
    attempts: [],
  };
  try {
    const repo = repositoryCandidate(target.metadata);
    await publicRepository(repo.repository, reader);
    result.repository = repo;
    const candidates = packageTags(target, repo);
    for (const [index, tag] of candidates.entries()) {
      const url =
        'https://github.com/' + repo.repository + '/releases/tag/' + encodeURIComponent(tag);
      try {
        requireUpstream(index < reader.limits.maxTagCandidates, 'budget');
        const { document, resolved } = await targetAtTag(target, repo, tag, reader);
        result.sources.push({
          ...document,
          text: `Tag ${tag} resolves to ${resolved.sha}; package identity verified.\n${document.text}`,
          range: { from: null, to: target.version },
        });
        result.head = { sha: resolved.sha, ref: tag };
        result.status = 'available';
        result.attempts.push({
          stage: 'release',
          target: tag,
          url,
          outcome: 'available',
          reasons: [],
          range: { from: null, to: target.version },
        });
        return result;
      } catch (error) {
        const reason = upstreamFailureReason(error);
        result.reasons.push(reason);
        result.attempts.push({
          stage: 'release',
          target: tag,
          url,
          outcome: index < reader.limits.maxTagCandidates ? 'unavailable' : 'skipped',
          reasons: [reason],
          range: { from: null, to: target.version },
        });
      }
    }
  } catch (error) {
    const reason = upstreamFailureReason(error);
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

type Endpoint = Readonly<{ sha: string; value: string }>;
type ComparisonState = {
  valid: boolean;
  total: number | null;
  messages: Map<string, string>;
  patches: string[];
  forward: boolean;
  filesComplete: boolean;
  reasons: Set<EvidenceReason>;
};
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
  state.forward =
    data.status === 'ahead' &&
    data.behind_by === 0 &&
    data.ahead_by === state.total &&
    data.merge_base_commit.sha === base.sha;
  if (!state.forward) state.reasons.add('unsupported');
}
function comparisonCommits(data: Readonly<Record<string, unknown>>, state: ComparisonState) {
  requireUpstream(Array.isArray(data.commits));
  for (const commit of data.commits) {
    requireUpstream(
      isPlainObject(commit) && typeof commit.sha === 'string' && /^[a-f\d]{40}$/u.test(commit.sha),
    );
    requireUpstream(isPlainObject(commit.commit) && typeof commit.commit.message === 'string');
    requireUpstream(!state.messages.has(commit.sha), 'conflict');
    state.messages.set(commit.sha, commit.commit.message);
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
  if (!state.filesComplete) state.reasons.add('truncated');
  state.patches = data.files
    .filter(
      (file) =>
        isPlainObject(file) && typeof file.filename === 'string' && typeof file.patch === 'string',
    )
    .map((file) => file.filename + '\n' + file.patch);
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
    patches: [],
    forward: false,
    filesComplete: false,
    reasons: new Set(),
  };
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
      // Only the first page carries the file list, so later pages climb back to full size.
      { grow: true },
    );
    if (state.messages.size !== state.total) state.reasons.add('truncated');
    if (state.forward && [...state.messages.keys()].at(-1) !== head.sha)
      state.reasons.add('conflict');
  } catch (error) {
    state.reasons.add(upstreamFailureReason(error));
  }
  return state;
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
  const status = !state.valid ? 'unavailable' : reasons.length ? 'partial' : 'available';
  return {
    status,
    reasons,
    sources: state.valid
      ? [
          {
            kind: 'compare',
            url,
            title: `${base.value} to ${head.value} upstream comparison`,
            text:
              `Exact commits ${base.sha} to ${head.sha}. ${status === 'available' ? 'Complete bounded comparison.' : 'Partial comparison; not all changes were reviewed.'}\n` +
              [...state.messages.values(), ...state.patches].join('\n'),
            range: { from: base.value, to: head.value },
          },
        ]
      : [],
    attempts: [
      {
        stage: 'compare',
        target: base.value + '...' + head.value,
        url,
        outcome: state.valid ? 'available' : 'unavailable',
        reasons,
        range: { from: base.value, to: head.value },
      },
    ],
  };
}
/** An absent later candidate must not hide what an earlier candidate proved wrong. */
function strongerFailure(previous: EvidenceReason, next: EvidenceReason) {
  return next === 'missing' ? previous : next;
}
export async function resolvePackageVersion(
  target: PackageResearchTarget,
  repo: UpstreamRepository,
  reader: UpstreamReader,
) {
  const candidates = packageTags(target, repo);
  let failure: EvidenceReason = 'missing';
  for (const [index, tag] of candidates.entries()) {
    requireUpstream(index < reader.limits.maxTagCandidates, 'budget');
    const resolved = await resolveUpstreamRef(repo.repository, 'tags/' + tag, reader);
    if (resolved.status !== 'available') {
      failure = strongerFailure(failure, resolved.reason);
      continue;
    }
    try {
      await packageCorrespondence(target, repo, resolved.sha, reader);
      const check = await resolveUpstreamRef(repo.repository, 'tags/' + tag, reader);
      requireUpstream(check.status === 'available' && check.sha === resolved.sha, 'conflict');
    } catch (error) {
      // Like the target-release stage, one unproven candidate does not rule out the next.
      failure = strongerFailure(failure, upstreamFailureReason(error));
      continue;
    }
    return { sha: resolved.sha, value: target.version, ref: tag };
  }
  throw new UpstreamFailure(failure);
}
export function packageTags(target: PackageResearchTarget, repo: UpstreamRepository) {
  return repo.directory
    ? [target.name + '@' + target.version]
    : ['v' + target.version, target.version];
}
export async function collectPackageComparison(
  base: PackageResearchTarget,
  head: PackageResearchTarget,
  reader: UpstreamReader,
): Promise<UpstreamResearch> {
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
    const to = await resolvePackageVersion(head, after, reader),
      from = await resolvePackageVersion(base, before, reader);
    const compared = await collectExactComparison(before.repository, from, to, reader);
    try {
      for (const endpoint of [from, to]) {
        const check = await resolveUpstreamRef(before.repository, 'tags/' + endpoint.ref, reader);
        requireUpstream(check.status === 'available' && check.sha === endpoint.sha, 'conflict');
      }
      return { ...compared, repository: after, head: { sha: to.sha, ref: to.ref } };
    } catch (error) {
      const reason = upstreamFailureReason(error);
      return {
        ...compared,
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
