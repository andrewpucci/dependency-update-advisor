import { createHash } from 'node:crypto';
import { researchShareParameters, researchShareUnits, researchShares } from '../../src/budget.js';
import { createResearchCache } from '../../src/evidence/research-cache.js';
import { createUpstreamReader, type UpstreamLimits } from '../../src/evidence/upstream-read.js';
import { enrichUpstream, type UpstreamEnrichment } from '../../src/evidence/upstream.js';
import type { PacketChange, PacketSource } from '../../src/schema.js';
import { collectAdvisoryActions, collectAdvisoryNpm, collectAdvisoryUv } from './advisories.js';

/** One update from 1.0.0 to 2.0.0, whose repository is `fixture/<name>` unless given. */
export type PassMember = {
  name: string;
  ecosystem: 'npm' | 'uv' | 'actions';
  kind?: 'update' | 'addition' | 'removal';
  /** The proposed version's release notes; without them its tag has no release. */
  notes?: string;
  /** Whether the comparison has every patch, which decides a package; false unless given. */
  complete?: boolean;
  /** How many releases lie between the two versions. */
  between?: number;
  changelog?: string;
  /** The registry has no such package. */
  unregistered?: boolean;
  /** What an Action's workflow names: a commit unless given. */
  pin?: 'commit' | 'tag' | 'annotated';
  /** A repository shared with other members, in place of the package's own. */
  repository?: string;
  /** The repository link the registry gives in place of the usual one; null for none. */
  link?: string | null;
  /** The folder the registry names, if any. */
  directory?: string;
  /** Where the npm manifest really is; the root one is then another package's. */
  folder?: string;
  /** What its versions are tagged: `v<version>` unless given; `not` leaves them without tags. */
  tagged?: TagStyle;
  /** A second tag on the same commits, with the same notes. */
  alsoTagged?: TagStyle;
};
/** A tag's style, named for how `<short>`, the package's name without its scope, appears in it. */
export type TagStyle = 'v' | 'name' | 'short@' | 'short-v' | 'short_v' | 'not';
export type PassOptions = {
  limits?: Partial<UpstreamLimits>;
  /** The share optional lookups are held to; a review's own unless this or a request limit is given. */
  optionalRequests?: number;
  packetBytes?: number;
  /** Whether the run's cache answers repeated reads, as in a review; true unless given. */
  cached?: boolean;
  /** The reader's clock in milliseconds; it stands still unless given. */
  now?: () => number;
  /** Whether the reader can ask about many tags in one request, as in a review with a token. */
  batched?: boolean;
  /** The tags that request leaves unanswered; one that answers none of its tags fails whole. */
  unanswered?: (tag: string) => boolean;
  /** Answers a request in place of the registry or GitHub. */
  answer?: (url: URL) => Response | Promise<Response> | undefined;
};
export const passSha = (name: string, version: string) =>
  createHash('sha1').update(`${name}@${version}`).digest('hex');
const integrity = 'sha512-' + Buffer.alloc(64, 7).toString('base64');
const missing = () => Response.json({}, { status: 404 });
const home = (member: PassMember) => member.repository ?? member.name;
function styledTag({ name }: PassMember, style: TagStyle, version: string) {
  const short = name.split('/').at(-1)!;
  return {
    v: 'v' + version,
    name: `${name}@${version}`,
    'short@': `${short}@${version}`,
    'short-v': `${short}-v${version}`,
    short_v: `${short}_v${version}`,
    not: 'untagged',
  }[style];
}
const tagOf = (member: PassMember, version: string) =>
  styledTag(member, member.tagged ?? 'v', version);
const tagsOf = (member: PassMember, version: string) => [
  tagOf(member, version),
  ...(member.alsoTagged ? [styledTag(member, member.alsoTagged, version)] : []),
];

function file(text: string) {
  const bytes = Buffer.from(text);
  const sha = createHash('sha1')
    .update('blob ' + bytes.length + '\0')
    .update(bytes)
    .digest('hex');
  return Response.json({
    type: 'file',
    encoding: 'base64',
    content: bytes.toString('base64'),
    sha,
  });
}
function registry(member: PassMember, version: string) {
  if (member.unregistered) return missing();
  const url =
    member.link === undefined ? `https://github.com/fixture/${home(member)}` : member.link;
  const common = { name: member.name, version, description: 'Exact version description.' };
  return Response.json(
    member.ecosystem === 'npm'
      ? {
          ...common,
          _id: `${member.name}@${version}`,
          dist: { integrity },
          ...(url === null
            ? {}
            : {
                repository: {
                  url,
                  ...(member.directory ? { directory: member.directory } : {}),
                },
              }),
        }
      : { info: { ...common, project_urls: url === null ? null : { Source: url } } },
  );
}
/** GitHub's answer about a member's repository. */
function github(member: PassMember, url: URL): Response {
  const { name } = member;
  const place = home(member);
  const repository = 'fixture/' + place;
  const path = decodeURIComponent(url.pathname).replace('/repos/' + repository, '');
  const between = Array.from({ length: member.between ?? 0 }, (_, i) => `1.${i + 1}.0`);
  const versions = ['1.0.0', ...between, '2.0.0'];
  const versionAt = (sha: string | null) => versions.find((v) => passSha(place, v) === sha);
  const release = (version: string, body: string, tag = tagOf(member, version)) => ({
    id: versions.indexOf(version) + 1,
    tag_name: tag,
    draft: false,
    published_at: '2026-10-01T00:00:00Z',
    name: tag,
    body,
    html_url: `https://github.com/${repository}/releases/tag/${encodeURIComponent(tag)}`,
  });
  if (!path) return Response.json({ private: false, full_name: repository });
  if (path.startsWith('/commits/')) return Response.json({ sha: path.split('/')[2] });
  const ref = path.startsWith('/git/ref/tags/') ? path.slice('/git/ref/tags/'.length) : null;
  const tagged = versions.find((v) => ref !== null && tagsOf(member, v).includes(ref));
  if (tagged) {
    const sha = passSha(place, tagged);
    const annotated = member.pin === 'annotated';
    const object = annotated ? { type: 'tag', sha: passSha('tag', sha) } : { type: 'commit', sha };
    return Response.json({ ref: 'refs/tags/' + ref, object });
  }
  if (path.startsWith('/git/tags/')) {
    const id = path.slice('/git/tags/'.length);
    const sha = versions.map((v) => passSha(place, v)).find((s) => passSha('tag', s) === id);
    return Response.json({ sha: id, object: { type: 'commit', sha } });
  }
  if (path === '/tags')
    return Response.json(
      versions.map((v) => ({ name: tagOf(member, v), commit: { sha: passSha(place, v) } })),
    );
  if (path === '/releases')
    return Response.json([
      ...between.map((v) => release(v, 'Notes for ' + v)),
      ...(member.notes ? [release('2.0.0', member.notes)] : []),
    ]);
  const noted = tagsOf(member, '2.0.0').find((tag) => path === '/releases/tags/' + tag);
  if (noted && member.notes) return Response.json(release('2.0.0', member.notes, noted));
  const version = versionAt(url.searchParams.get('ref'));
  if (path === '/contents/package.json' && member.folder && version)
    return file(JSON.stringify({ name: 'root', version: '0.0.0' }));
  const manifest = `/contents/${member.folder ? member.folder + '/' : ''}package.json`;
  if (path === manifest && member.ecosystem === 'npm' && version)
    return file(JSON.stringify({ name, version }));
  if (path === '/contents/pyproject.toml' && member.ecosystem === 'uv' && version)
    return file(`[project]\nname="${name}"\nversion="${version}"\n`);
  if (path === '/contents/CHANGELOG.md' && member.changelog) return file(member.changelog);
  if (path.startsWith('/compare/')) {
    const [base, head] = path.slice('/compare/'.length).split('...');
    return Response.json({
      base_commit: { sha: base },
      merge_base_commit: { sha: base },
      status: 'ahead',
      ahead_by: 1,
      behind_by: 0,
      total_commits: 1,
      commits: [{ sha: head, commit: { message: 'Change' } }],
      files: [member.complete ? { filename: 'index.js', patch: '+change' } : { filename: 'a.png' }],
    });
  }
  return missing();
}

/** The member of a repository that a GitHub path is about; any of them when it doesn't say. */
function about(members: readonly PassMember[], repository: string, path: string) {
  const inside = members.filter((m) => home(m) === repository);
  return (
    inside.find(
      (m) =>
        path.includes(`/${m.folder}/`) ||
        tagsOf(m, '2.0.0').some((tag) => path.endsWith('/' + tag)),
    ) ?? inside[0]
  );
}
/** GraphQL's answer to one existence query, from what the ref endpoint says of each tag. */
function existence(
  members: readonly PassMember[],
  body: string,
  unanswered: (tag: string) => boolean = () => false,
) {
  const { variables } = JSON.parse(body) as { variables: Record<string, string> };
  const data: Record<string, unknown> = {};
  for (let i = 0; variables[`q${i}`]; i++) {
    const name = variables[`n${i}`];
    if (unanswered(variables[`q${i}`].replace('refs/tags/', ''))) continue;
    const path = '/git/ref/' + variables[`q${i}`].replace('refs/', '');
    const member = about(members, name, path);
    const url = new URL(`https://api.github.com/repos/fixture/${name}${path}`);
    const found = member && github(member, url).status === 200;
    data['c' + i] = { nameWithOwner: 'fixture/' + name, ref: found ? { target: {} } : null };
  }
  if (!Object.keys(data).length) return Response.json({}, { status: 502 });
  return Response.json({ data: { ...data, rateLimit: { cost: 1 } } });
}

const templates = Promise.all([
  collectAdvisoryNpm(),
  collectAdvisoryUv(),
  collectAdvisoryActions(),
]).then(([npm, uv, actions]) => {
  const { binding } = npm.input;
  const of = (input: { changes: readonly unknown[]; sources: readonly unknown[] }) => {
    const change = (input.changes as PacketChange[]).find((c) => c.from && c.to)!;
    const source = (side: 'from' | 'to') =>
      (input.sources as PacketSource[]).find((s) => s.id === change[side]!.sourceId)!;
    return { change, sources: { from: source('from'), to: source('to') } };
  };
  return { binding, npm: of(npm.input), uv: of(uv.input), actions: of(actions.input) };
});

/** The reviewed members as the collectors would give them, in the given order. */
export async function passInput(members: readonly PassMember[]) {
  const found = await templates;
  const { binding } = found;
  const changes: PacketChange[] = [],
    sources: PacketSource[] = [];
  const packages = { base: {}, head: {} } as Record<'base' | 'head', Record<string, unknown>>;
  for (const member of members) {
    const { name, ecosystem, kind = 'update', pin = 'commit' } = member;
    const template = structuredClone(found[ecosystem]);
    const id = `${ecosystem}:${name}`;
    const instance = (side: 'from' | 'to') => {
      if (kind === (side === 'from' ? 'addition' : 'removal')) return null;
      const revision = side === 'from' ? 'base' : 'head',
        version = side === 'from' ? '1.0.0' : '2.0.0',
        sourceId = `${ecosystem}:${revision}`;
      const known = sources.find((s) => s.id === sourceId);
      if (known) (known.memberIds as string[]).push(id);
      else
        sources.push({
          ...template.sources[side],
          id: sourceId,
          ecosystems: [ecosystem],
          memberIds: [id],
          provenance: {
            ...template.sources[side].provenance,
            repository: binding.repository,
            revision,
            sha: revision === 'base' ? binding.baseSha : binding.headSha,
          },
        } as PacketSource);
      const at = { ...template.change[side], sourceId };
      if (ecosystem === 'actions')
        return pin === 'commit'
          ? { ...at, action: 'fixture/' + name, ref: passSha(name, version), refKind: 'sha' }
          : { ...at, action: 'fixture/' + name, ref: 'v' + version, refKind: 'tag' };
      const lockPath = 'node_modules/' + name;
      const node = { ...at, name, version, ...(ecosystem === 'npm' ? { lockPath } : {}) };
      if (ecosystem === 'npm') packages[revision][lockPath] = { instance: node, integrity };
      return node;
    };
    const placeholder = { status: 'unavailable', reasons: ['missing'], sourceIds: [] };
    changes.push({
      ...template.change,
      id,
      kind,
      role: 'direct',
      from: instance('from'),
      to: instance('to'),
      evidence: Object.fromEntries(
        Object.keys(template.change.evidence).map((key) => [key, { ...placeholder }]),
      ),
    } as PacketChange);
  }
  const npm = changes.filter((c) => c.ecosystem === 'npm');
  const lock = (side: 'base' | 'head') => ({
    state: 'present',
    lockId: 'npm:' + side,
    packages: packages[side],
  });
  return {
    binding,
    changes,
    sources,
    findings: [],
    ...(npm.length
      ? {
          npmInventory: {
            kind: 'inventory',
            binding,
            changes: npm,
            sources: sources.filter((s) => s.id.startsWith('npm:')),
            roots: [{ root: '.', base: lock('base'), head: lock('head') }],
          },
        }
      : {}),
  };
}

/** Researches the members in order, with the request limits a review of them gets unless given. */
export async function reviewPasses(members: readonly PassMember[], options: PassOptions = {}) {
  const input = await passInput(members);
  const share = researchShares(researchShareUnits(input.changes)).upstream.maxRequests;
  const maxRequests = researchShareParameters().upstream.requests.ceiling;
  const optionalRequests = options.optionalRequests ?? (options.limits?.maxRequests ? null : share);
  const limits: UpstreamLimits = {
    maxRequests,
    maxPages: options.limits?.maxRequests ?? maxRequests,
    maxTagCandidates: 100,
    maxTagDepth: 5,
    maxResponseBytes: 1 << 20,
    maxTotalBytes: 100_000_000,
    maxJsonEntries: 1_000_000,
    maxJsonDepth: 64,
    maxWork: 100_000_000,
    maxRetainedBytes: 50_000_000,
    maxAttempts: 10_000,
    requestTimeoutMs: 1000,
    totalTimeoutMs: 10_000,
    ...options.limits,
  };
  const calls: string[] = [];
  const queries: string[] = [];
  const cache = createResearchCache({ maxEntryBytes: 1 << 20, maxTotalBytes: 1 << 26 });
  const opened = createUpstreamReader(limits, {
    now: options.now ?? (() => 0),
    ...(optionalRequests === null ? {} : { optionalRequests }),
    ...(options.cached === false ? {} : { cache }),
    ...(options.batched ? { githubToken: true, existence: new Map() } : {}),
    fetch: async (value, init) => {
      calls.push(value);
      const url = new URL(value);
      if (url.pathname === '/graphql') {
        queries.push(String(init.body));
        return existence(members, String(init.body), options.unanswered);
      }
      const given = options.answer?.(url);
      if (given) return given;
      const parts = url.pathname.split('/').map(decodeURIComponent);
      const named = (name: string) => members.find((m) => m.name === name);
      const member =
        url.hostname === 'api.github.com'
          ? about(members, parts[3], parts.join('/'))
          : named(url.hostname === 'pypi.org' ? parts[2] : parts[1]);
      if (!member) return missing();
      if (url.hostname === 'api.github.com') return github(member, url);
      return registry(member, url.hostname === 'pypi.org' ? parts[3] : parts[2]);
    },
  });
  if (opened.kind !== 'ready') throw new Error('reader');
  const { packetBytes } = options;
  const result = await enrichUpstream(
    { ...input, limits, ...(packetBytes ? { packetBytes } : {}) },
    { reader: opened.reader },
  );
  opened.reader.close();
  if (result.kind !== 'enriched') throw new Error('enrichment: ' + JSON.stringify(result));
  return { ...passReview(result, calls, limits), queries };
}
function passReview(result: Readonly<UpstreamEnrichment>, calls: string[], limits: UpstreamLimits) {
  const id = (name: string) => result.changes.find((c) => c.id.endsWith(':' + name))!.id;
  return {
    result,
    calls,
    limits,
    upstream: (name: string) =>
      result.changes.find((c) => c.id === id(name))!.evidence.upstream as {
        status: string;
        reasons: string[];
        sourceIds: string[];
        disposition?: string;
      },
    attempts: (name: string) => result.attempts.filter((a) => a.memberId === id(name)),
    /** Everything the result holds for one member. */
    of: (name: string) => ({
      change: result.changes.find((c) => c.id === id(name)),
      sources: result.sources.filter(
        (s) => s.provenance.kind === 'upstream' && s.memberIds.includes(id(name)),
      ),
      attempts: result.attempts.filter((a) => a.memberId === id(name)),
      identities: result.publicIdentities.filter((p) => p.memberId === id(name)),
      versions: result.actionVersions.filter((v) => v.memberId === id(name)),
    }),
    /** Where the first live request for a member's repository path was sent, or -1. */
    asked: (name: string, path: string) =>
      calls.findIndex((url) => new URL(url).pathname === `/repos/fixture/${name}${path}`),
  };
}
