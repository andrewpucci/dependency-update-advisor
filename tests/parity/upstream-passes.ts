import { createHash } from 'node:crypto';
import { researchShareUnits, researchShares } from '../../src/budget.js';
import { createResearchCache } from '../../src/evidence/research-cache.js';
import { createUpstreamReader, type UpstreamLimits } from '../../src/evidence/upstream-read.js';
import { enrichUpstream, type UpstreamEnrichment } from '../../src/evidence/upstream.js';
import type { PacketChange, PacketSource } from '../../src/schema.js';
import { collectAdvisoryActions, collectAdvisoryNpm, collectAdvisoryUv } from './advisories.js';

/** One update from 1.0.0 to 2.0.0, whose repository is `fixture/<name>`. */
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
};
export type PassOptions = {
  limits?: Partial<UpstreamLimits>;
  packetBytes?: number;
  /** Whether the run's cache answers repeated reads, as in a review; true unless given. */
  cached?: boolean;
  /** The reader's clock in milliseconds; it stands still unless given. */
  now?: () => number;
  /** Answers a request in place of the registry or GitHub. */
  answer?: (url: URL) => Response | undefined;
};
export const passSha = (name: string, version: string) =>
  createHash('sha1').update(`${name}@${version}`).digest('hex');
const integrity = 'sha512-' + Buffer.alloc(64, 7).toString('base64');
const missing = () => Response.json({}, { status: 404 });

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
  const url = `https://github.com/fixture/${member.name}`;
  const common = { name: member.name, version, description: 'Exact version description.' };
  return Response.json(
    member.ecosystem === 'npm'
      ? {
          ...common,
          _id: `${member.name}@${version}`,
          dist: { integrity },
          repository: { url },
        }
      : { info: { ...common, project_urls: { Source: url } } },
  );
}
/** GitHub's answer about a member's repository. */
function github(member: PassMember, url: URL): Response {
  const { name } = member;
  const repository = 'fixture/' + name;
  const path = decodeURIComponent(url.pathname).replace('/repos/' + repository, '');
  const between = Array.from({ length: member.between ?? 0 }, (_, i) => `1.${i + 1}.0`);
  const versions = ['1.0.0', ...between, '2.0.0'];
  const versionAt = (sha: string | null) => versions.find((v) => passSha(name, v) === sha);
  const release = (version: string, body: string) => ({
    id: versions.indexOf(version) + 1,
    tag_name: 'v' + version,
    draft: false,
    published_at: '2026-10-01T00:00:00Z',
    name: 'v' + version,
    body,
    html_url: `https://github.com/${repository}/releases/tag/v${version}`,
  });
  if (!path) return Response.json({ private: false, full_name: repository });
  if (path.startsWith('/commits/')) return Response.json({ sha: path.split('/')[2] });
  const tag = path.startsWith('/git/ref/tags/v') ? path.slice('/git/ref/tags/v'.length) : '';
  if (versions.includes(tag)) {
    const sha = passSha(name, tag);
    const annotated = member.pin === 'annotated';
    const object = annotated ? { type: 'tag', sha: passSha('tag', sha) } : { type: 'commit', sha };
    return Response.json({ ref: 'refs/tags/v' + tag, object });
  }
  if (path.startsWith('/git/tags/')) {
    const id = path.slice('/git/tags/'.length);
    const sha = versions.map((v) => passSha(name, v)).find((s) => passSha('tag', s) === id);
    return Response.json({ sha: id, object: { type: 'commit', sha } });
  }
  if (path === '/tags')
    return Response.json(
      versions.map((v) => ({ name: 'v' + v, commit: { sha: passSha(name, v) } })),
    );
  if (path === '/releases')
    return Response.json([
      ...between.map((v) => release(v, 'Notes for ' + v)),
      ...(member.notes ? [release('2.0.0', member.notes)] : []),
    ]);
  if (path === '/releases/tags/v2.0.0' && member.notes)
    return Response.json(release('2.0.0', member.notes));
  const version = versionAt(url.searchParams.get('ref'));
  if (path === '/contents/package.json' && member.ecosystem === 'npm' && version)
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

/** Researches the members in order, with the request share a review of them gets unless limited. */
export async function reviewPasses(members: readonly PassMember[], options: PassOptions = {}) {
  const input = await passInput(members);
  const { maxRequests } = researchShares(researchShareUnits(input.changes)).upstream;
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
  const cache = createResearchCache({ maxEntryBytes: 1 << 20, maxTotalBytes: 1 << 26 });
  const opened = createUpstreamReader(limits, {
    now: options.now ?? (() => 0),
    ...(options.cached === false ? {} : { cache }),
    fetch: async (value) => {
      calls.push(value);
      const url = new URL(value);
      const given = options.answer?.(url);
      if (given) return given;
      const parts = url.pathname.split('/').map(decodeURIComponent);
      const named = (name: string) => members.find((m) => m.name === name);
      const member = named(
        url.hostname === 'api.github.com'
          ? parts[3]
          : url.hostname === 'pypi.org'
            ? parts[2]
            : parts[1],
      );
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
  return passReview(result, calls, limits);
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
