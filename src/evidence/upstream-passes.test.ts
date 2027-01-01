import { createHash } from 'node:crypto';
import { describe, expect, test } from 'vite-plus/test';
import { identityGaps } from './upstream.js';
import { UPSTREAM_FIXED_ATTEMPTS } from '../limits.js';
import { createUpstreamReader } from './upstream-read.js';
import { forEachLadderPage } from './upstream-releases.js';
import {
  passSha,
  reviewPasses,
  type PassMember,
  type PassOptions,
  type TagStyle,
} from '../../tests/parity/upstream-passes.js';

/** A package whose deciding stages find nothing whole, so both of its optional ones are due. */
const wanting = (
  name: string,
  ecosystem: 'npm' | 'uv' = 'npm',
  more: Partial<PassMember> = {},
): PassMember => ({ name, ecosystem, between: 5, changelog: '# Changes', ...more });
const noted = (name: string, ecosystem: 'npm' | 'uv' = 'npm'): PassMember => ({
  name,
  ecosystem,
  notes: 'Fixed a bug.',
});
/** A read only an optional stage makes. In-range tags start at 1.1.0. */
const isOptional = (url: string) =>
  /\/releases\?|\/contents\/CHANGELOG|\/tags\/v1\.[1-9]\.0$/u.test(url);
type Review = Awaited<ReturnType<typeof reviewPasses>>;
const packetPart = ({ result: { changes, sources, findings } }: Review) =>
  Buffer.byteLength(JSON.stringify({ changes, sources, findings }));
const many = { maxRequests: 500 };
const isGitHub = (url: string) => new URL(url).hostname === 'api.github.com';

describe('optional package lookups', () => {
  test("don't cost a later package its notes (#591)", async () => {
    // What two direct updates shared before required lookups could use the ceiling.
    const run = await reviewPasses([wanting('first'), noted('second')], {
      limits: { maxRequests: 21 },
    });
    expect(run.upstream('second')).toMatchObject({ status: 'available', disposition: 'reviewed' });
    expect(run.upstream('first').disposition).toBe('limited');
  });

  test.each<[string, PassMember[]]>([
    ['npm', [wanting('one'), wanting('two'), noted('three')]],
    ['uv', [wanting('one', 'uv'), wanting('two', 'uv'), noted('three', 'uv')]],
    ['npm and uv', [wanting('one'), wanting('two', 'uv'), noted('three')]],
  ])('start after the last required one, for %s', async (_, members) => {
    const { calls } = await reviewPasses(members, { limits: many });
    const first = calls.findIndex(isOptional);
    expect(calls.filter(isOptional)).toHaveLength(2 * (1 + 5 + 1));
    // What an optional stage reads beside its own paths is the manifest at an in-range tag.
    const required = calls.filter((url) => /\/compare\/|\/releases\/tags\//u.test(url));
    // Each release by its tag, and the two comparisons.
    expect(required).toHaveLength(3 + 2);
    for (const url of required) expect(calls.indexOf(url)).toBeLessThan(first);
  });

  const compared = wanting('second', 'npm', { complete: true });
  test.each<[string, PassOptions]>([
    ['the page limit', { limits: { ...many, maxPages: 2 } }],
    [
      'a GitHub rate limit',
      {
        limits: many,
        answer: (url) =>
          url.pathname === '/repos/fixture/first/releases'
            ? Response.json({}, { status: 429, headers: { 'x-ratelimit-remaining': '0' } })
            : undefined,
      },
    ],
  ])("that reach %s don't cost a later package its comparison", async (_, options) => {
    const run = await reviewPasses([wanting('first'), compared], options);
    expect(run.upstream('second')).toMatchObject({ status: 'available', disposition: 'reviewed' });
    expect(run.attempts('first').flatMap((a) => a.reasons)).toContain(
      options.answer ? 'rate_limit' : 'budget',
    );
  });

  test("that fill the packet don't cost a later package its evidence", async () => {
    const members = [wanting('first'), noted('second')];
    const packetBytes = packetPart(await reviewPasses(members, { limits: many })) - 1;
    const run = await reviewPasses(members, { limits: many, packetBytes });
    expect(run.upstream('second')).toMatchObject({ status: 'available', disposition: 'reviewed' });
    expect(packetPart(run)).toBeLessThanOrEqual(packetBytes);
  });

  test('that stop leave every change decided', async () => {
    const members = [wanting('first'), noted('second')];
    const maxRequests = (await reviewPasses(members, { limits: many })).asked('first', '/releases');
    const run = await reviewPasses(members, { limits: { maxRequests } });
    expect(run.result).toMatchObject({ stopped: 'budget', everyChangeDecided: true });
    expect(run.upstream('first').disposition).toBe('limited');
    expect(run.upstream('second').disposition).toBe('reviewed');
    // The advisory lookups need these.
    const { publicIdentities } = (await reviewPasses(members, { limits: many })).result;
    expect(publicIdentities).toHaveLength(4);
    expect(run.result.publicIdentities).toEqual(publicIdentities);
  });

  test('are no part of what a stop in the required pass says was decided', async () => {
    const members = [wanting('first'), wanting('second')];
    const { calls } = await reviewPasses(members, { limits: many });
    const stopAt = (path: RegExp) =>
      reviewPasses(members, { limits: { maxRequests: calls.findIndex((url) => path.test(url)) } });
    const early = await stopAt(/first\/compare\//u);
    expect(early.upstream('second')).not.toHaveProperty('disposition');
    expect(early.result.stopped).toBe('budget');
    expect(early.result).not.toHaveProperty('everyChangeDecided');
    // The last change is decided as failed, which blocks by itself.
    const last = await stopAt(/second\/compare\//u);
    expect(last.upstream('second').disposition).toBe('failed');
    expect(last.result).toMatchObject({ stopped: 'budget', everyChangeDecided: true });
  });

  test('never start after a stop in the last required one', async () => {
    const members = [wanting('first'), wanting('second')];
    const normal = await reviewPasses(members, { limits: many });
    const maxRequests = normal.calls.findIndex((url) => /second\/compare\//u.test(url));
    const run = await reviewPasses(members, { limits: { maxRequests } });
    expect(run.result.stopped).toBe('budget');
    expect(run.calls.filter(isOptional)).toEqual([]);
    expect(run.upstream('first').disposition).toBe('limited');
    expect(run.upstream('first').reasons).not.toContain('budget');
  });
});

describe('optional package stages that never ran or did not fit', () => {
  const members = [wanting('first'), wanting('second', 'uv')];
  const stopAt = async (find: (url: string) => boolean) => {
    const normal = await reviewPasses(members, { limits: many });
    const run = await reviewPasses(members, {
      limits: { maxRequests: normal.calls.findIndex(find) },
    });
    expect(run.result.stopped).toBe('budget');
    return run;
  };
  const skips = (run: Review, name: string) =>
    run
      .attempts(name)
      .filter((a) => a.outcome === 'skipped')
      .map((a) => [a.stage, ...a.reasons]);
  const both = [
    ['range', 'budget'],
    ['changelog', 'budget'],
  ];

  test('are each recorded once as skipped after a stop in the required pass', async () => {
    const run = await stopAt((url) => /second\/compare\//u.test(url));
    expect(skips(run, 'first')).toEqual(both);
    expect(run.upstream('first').reasons).not.toContain('budget');
    // Its own required lookup stopped, so its optional ones were due too.
    expect(skips(run, 'second')).toEqual(both);
  });

  test('leave a change the required pass never reached with its metadata attempts alone', async () => {
    const run = await stopAt((url) => /first\/compare\//u.test(url));
    expect(skips(run, 'first')).toEqual(both);
    expect(run.attempts('second').map((a) => [a.stage, a.side, a.outcome])).toEqual([
      ['metadata', 'base', 'available'],
      ['metadata', 'head', 'available'],
    ]);
  });

  test("carry the stop's own reason", async () => {
    let time = 0;
    const run = await reviewPasses(members, {
      limits: { ...many, totalTimeoutMs: 1000 },
      now: () => time,
      answer: (url) => {
        if (url.pathname.startsWith('/repos/fixture/second/compare/')) time = 2000;
        return undefined;
      },
    });
    expect(run.result.stopped).toBe('timeout');
    expect(skips(run, 'first')).toEqual([
      ['range', 'timeout'],
      ['changelog', 'timeout'],
    ]);
  });

  test('are skipped after a stop in an earlier optional stage, which keeps its own record', async () => {
    const run = await stopAt((url) => /first\/releases\?/u.test(url));
    expect(run.attempts('first').filter((a) => a.stage === 'range')).toMatchObject([
      { outcome: 'unavailable', reasons: ['budget'] },
    ]);
    expect(skips(run, 'first')).toEqual([['changelog', 'budget']]);
    expect(run.attempts('first').some((a) => a.target.startsWith('Metadata fallback'))).toBe(false);
    expect(skips(run, 'second')).toEqual(both);
    // As it was when its required lookups ended.
    const early = await stopAt((url) => /second\/compare\//u.test(url));
    expect(early.upstream('first').reasons).not.toContain('budget');
    const { reasons, sourceIds, disposition } = run.upstream('second');
    expect(reasons).not.toContain('budget');
    expect(sourceIds).toHaveLength(2);
    expect(disposition).toBe('limited');
  });

  test('keep the record made in the required pass when they were not needed', async () => {
    const noted2 = { ...noted('first') };
    const one: PassMember = { name: 'added', ecosystem: 'npm', kind: 'addition', changelog: '# C' };
    const list = [noted2, one, wanting('last')];
    const normal = await reviewPasses(list, { limits: many });
    const maxRequests = normal.calls.findIndex((url) => /last\/compare\//u.test(url));
    const run = await reviewPasses(list, { limits: { maxRequests } });
    expect(skips(run, 'first')).toEqual([['compare'], ['range'], ['changelog']]);
    expect(run.of('first')).toEqual(normal.of('first'));
    expect(skips(run, 'added')).toEqual([
      ['compare', 'unsupported'],
      ['range', 'unsupported'],
      ['changelog', 'budget'],
    ]);
  });

  test('still start after a GitHub rate limit, and record it', async () => {
    const run = await reviewPasses(members, {
      limits: many,
      answer: (url) =>
        url.pathname === '/repos/fixture/first/releases'
          ? Response.json({}, { status: 429, headers: { 'x-ratelimit-remaining': '0' } })
          : undefined,
    });
    expect(run.result).not.toHaveProperty('stopped');
    const second = run.attempts('second').filter((a) => a.stage === 'range');
    expect(second).toMatchObject([{ outcome: 'unavailable', reasons: ['rate_limit'] }]);
    // So does the changelog of the package whose own range ran into it.
    const changelog = run.attempts('first').filter((a) => a.stage === 'changelog');
    expect(changelog.flatMap((a) => a.reasons)).toContain('rate_limit');
  });

  test.each([0, 1])('that overflow leave every other change as it was (member %i)', async (at) => {
    // The big one alone passes the limit; without it everything fits.
    const names = ['first', 'second', 'third'];
    const list = (changelog: string) =>
      names.map((name, i) =>
        wanting(name, 'npm', { between: 0, changelog: i === at ? changelog : '#' }),
      );
    const small = await reviewPasses(list('#'), { limits: many });
    const packetBytes = packetPart(small) + 100;
    const run = await reviewPasses(list('#'.repeat(3000)), { limits: many, packetBytes });
    for (const name of names.filter((_, i) => i !== at))
      expect(run.of(name)).toEqual(small.of(name));
    const hit = run.of(names[at]);
    expect(run.upstream(names[at]).reasons).toContain('budget');
    expect(hit.sources).toEqual(small.of(names[at]).sources.slice(0, -1));
  });

  test('that do not fit in range leave the changelog unread and unrecorded', async () => {
    const list = [wanting('first')];
    const decided = await reviewPasses([wanting('first', 'npm', { between: 0 })], {
      limits: many,
      answer: (url) =>
        /CHANGELOG/u.test(url.pathname) ? Response.json({}, { status: 404 }) : undefined,
    });
    const run = await reviewPasses(list, { limits: many, packetBytes: packetPart(decided) + 50 });
    expect(run.upstream('first')).toMatchObject({ disposition: 'limited' });
    expect(run.upstream('first').reasons).toContain('budget');
    expect(run.asked('first', '/contents/CHANGELOG.md')).toBe(-1);
    expect(run.attempts('first').map((a) => a.stage)).not.toContain('range');
    expect(run.attempts('first').map((a) => a.stage)).not.toContain('changelog');
  });

  test('fit exactly the size both reach, and lose only the last source one byte under it', async () => {
    const list = [wanting('first'), wanting('second')];
    const normal = await reviewPasses(list, { limits: many });
    const packetBytes = packetPart(normal);
    const exact = await reviewPasses(list, { limits: many, packetBytes });
    expect(exact.result).toEqual(normal.result);
    const under = await reviewPasses(list, { limits: many, packetBytes: packetBytes - 1 });
    expect(under.result.sources).toEqual(normal.result.sources.slice(0, -1));
    expect(under.of('first')).toEqual(normal.of('first'));
  });

  test('are never recorded both as run and as skipped, wherever a stop falls', async () => {
    const normal = await reviewPasses(members, { limits: many });
    const runs = await Promise.all(
      normal.calls.map((_, i) => reviewPasses(members, { limits: { maxRequests: i + 1 } })),
    );
    for (const run of runs)
      for (const { name } of members) {
        const attempts = run.attempts(name);
        const skipped = attempts.filter((a) => a.outcome === 'skipped' && a.reasons.length);
        for (const { stage } of skipped)
          if (stage === 'range' || stage === 'changelog')
            expect(attempts.filter((a) => a.stage === stage)).toHaveLength(1);
        // One a release read, the range's summary, and limit:research.maxAttempts' fixed ones.
        expect(attempts.length).toBeLessThanOrEqual(5 + 1 + UPSTREAM_FIXED_ATTEMPTS);
      }
  });

  test('never displace evidence with the record of a skip', async () => {
    const find = (url: string) => /second\/compare\//u.test(url);
    const normal = await reviewPasses(members, { limits: many });
    const maxRequests = normal.calls.findIndex(find);
    const roomy = await reviewPasses(members, { limits: { maxRequests } });
    const recorded = roomy.result.attempts.length;
    for (let room = recorded - 4; room <= recorded; room++) {
      const run = await reviewPasses(members, { limits: { maxRequests, maxAttempts: room } });
      expect(run.result.attempts).toHaveLength(room);
      expect(run.result.sources).toEqual(roomy.result.sources);
      expect(run.result.changes).toEqual(roomy.result.changes);
    }
  });
});

/** Packages whose notes the usual lookup misses, as in the live cases the spec names. */
const LISTED = { repository: 'mono', directory: 'packages/listed', folder: 'packages/listed' };
const elsewhere: Record<string, PassMember> = {
  'under a plain tag, with its folder listed': { ...noted('listed'), ...LISTED },
  'under a plain tag, with no folder listed': { ...noted('plain'), folder: 'packages/plain' },
  'under a plain tag, for a scoped package with no folder listed': {
    ...noted('@scope/icons'),
    repository: 'icons',
    folder: 'packages/icons',
  },
  'under a tag with its name, with no folder listed': {
    ...noted('named'),
    folder: 'packages/named',
    tagged: 'name',
  },
};
/** A read only the extra notes lookup makes: a listed package's plain tag, or a guessed folder. */
const isExtra = (url: string) =>
  /\/mono\/git\/ref\/tags\/v|\/contents\/packages\/(?:plain|named)\/|tags\/named%40/u.test(url);

describe('notes under another tag', () => {
  test.each(Object.entries(elsewhere))('are found %s', async (_, member) => {
    const run = await reviewPasses([{ ...member, changelog: '# C' }], { limits: many });
    const { name } = member;
    const tag = member.tagged ? `${name}@2.0.0` : 'v2.0.0';
    expect(run.upstream(name)).toMatchObject({
      status: 'available',
      reasons: [],
      disposition: 'reviewed',
    });
    const [release, ...others] = run.of(name).sources.filter((s) => s.kind === 'release');
    expect(others).toEqual([]);
    expect(run.upstream(name).sourceIds).toEqual([release.id]);
    expect(release.provenance).toMatchObject({
      title: tag,
      excerpt: expect.stringContaining(`Tag ${tag} resolves to`),
      subjects: [{ side: 'head', value: '2.0.0' }],
    });
    // Whole notes leave nothing for the later optional stages to add.
    expect(run.calls.filter((url) => /\/releases\?|CHANGELOG/u.test(url))).toEqual([]);
    const skipped = run
      .attempts(name)
      .filter((a) => a.stage === 'range' || a.stage === 'changelog');
    expect(skipped).toMatchObject([
      { stage: 'range', outcome: 'skipped', reasons: [] },
      { stage: 'changelog', outcome: 'skipped', reasons: [] },
    ]);
  });

  test('that are too long are clipped, and later context is still read', async () => {
    const long = { ...elsewhere['under a plain tag, with its folder listed'], changelog: '# C' };
    const run = await reviewPasses([{ ...long, notes: 'x'.repeat(20_000) }], { limits: many });
    expect(run.upstream('listed')).toMatchObject({ status: 'partial', disposition: 'clipped' });
    expect(run.upstream('listed').reasons).toContain('truncated');
    expect(run.calls.some((url) => url.includes('/releases?'))).toBe(true);
  });

  const { [`under a plain tag, with no folder listed`]: plain } = elsewhere;
  const at = (path: RegExp, response: () => Response) => (url: URL) =>
    path.test(url.pathname) ? response() : undefined;
  const manifest = (value: object) => () => text(JSON.stringify(value));
  const text = (value: string) => {
    const bytes = Buffer.from(value);
    const sha = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    return Response.json({
      type: 'file',
      encoding: 'base64',
      content: bytes.toString('base64'),
      sha,
    });
  };
  const folder = /\/contents\/packages\/plain\//u;
  const release = /\/releases\/tags\//u;
  test.each<[string, (url: URL) => Response | undefined]>([
    ['no package there', at(folder, () => Response.json({}, { status: 404 }))],
    ['another name', at(folder, manifest({ name: 'other', version: '2.0.0' }))],
    ['another version', at(folder, manifest({ name: 'plain', version: '2.0.1' }))],
    ['no release', at(release, () => Response.json({}, { status: 404 }))],
    ['a server error', at(release, () => Response.json({}, { status: 500 }))],
    [
      'a rate limit',
      at(release, () =>
        Response.json({}, { status: 429, headers: { 'x-ratelimit-remaining': '0' } }),
      ),
    ],
  ])('that end in %s leave the change as it was', async (_, answer) => {
    // Its later context can't be read either way, so what is left is what the required pass found.
    const run = await reviewPasses([plain], { limits: many, answer });
    const before = await reviewPasses([plain], {
      limits: { ...many, maxTagCandidates: 2 },
      answer,
    });
    expect(before.calls.filter(isExtra)).toEqual([]);
    expect(run.calls.filter(isExtra)).toHaveLength(1);
    expect(run.upstream('plain').disposition).toBe('unlinked');
    expect(run.upstream('plain')).toMatchObject({
      status: before.upstream('plain').status,
      sourceIds: before.upstream('plain').sourceIds,
      disposition: before.upstream('plain').disposition,
    });
    expect(run.attempts('plain').filter((a) => a.stage === 'release')).toHaveLength(3);
  });

  test('that end in a tag of no package leave it with none found', async () => {
    const member: PassMember = { ...noted('named'), folder: 'lib', tagged: 'name' };
    const run = await reviewPasses([member], { limits: many });
    expect(run.upstream('named').disposition).toBe('none');
    // The range and changelog stages add their own reasons; a refused extra lookup adds none.
    expect(
      run
        .attempts('named')
        .filter((a) => a.stage === 'release')
        .at(-1),
    ).toMatchObject({
      target: 'named@2.0.0',
      outcome: 'unavailable',
      reasons: ['missing'],
    });
  });

  test.each<[string, PassMember]>([
    [
      'a package whose tags could be compared in part',
      { name: 'none', ecosystem: 'npm', ...LISTED, tagged: 'name' },
    ],
    ['a package whose own tag has no notes', { name: 'none', ecosystem: 'npm', complete: true }],
    ['a package with notes', noted('none')],
  ])('are never looked for, for %s', async (_, member) => {
    const run = await reviewPasses([member], { limits: many });
    const tags = run.attempts('none').filter((a) => a.stage === 'release' && a.url);
    expect(tags).toHaveLength(member.notes || member.directory ? 1 : 2);
  });

  test('are never looked for, for a uv package whose tag holds another', async () => {
    const answer = at(/\/contents\/pyproject/u, () => Response.json({}, { status: 404 }));
    const run = await reviewPasses([{ ...noted('one', 'uv') }], { limits: many, answer });
    expect(run.upstream('one').disposition).toBe('unlinked');
    expect(run.attempts('one').filter((x) => x.stage === 'release')).toHaveLength(2);
  });

  test("don't rescue a package whose required lookup failed", async () => {
    const member = elsewhere['under a plain tag, with its folder listed'];
    const answer = at(/\/tags\/listed(?:@|%40)2/u, () => Response.json({}, { status: 500 }));
    const run = await reviewPasses([member], { limits: many, answer });
    expect(run.upstream('listed').disposition).toBe('failed');
    expect(run.calls.filter((url) => url.includes('/tags/v2.0.0'))).toEqual([]);
  });

  test('that fail add no reason of their own to the evidence', async () => {
    // An addition has no comparison or in-range stage to add one either.
    const member: PassMember = { ...plain, kind: 'addition' };
    const answer = at(release, () => Response.json({}, { status: 500 }));
    const run = await reviewPasses([member], { limits: many, answer });
    const before = await reviewPasses([member], {
      limits: { ...many, maxTagCandidates: 2 },
      answer,
    });
    expect(run.attempts('plain').some((a) => a.reasons.includes('unknown'))).toBe(true);
    expect(run.upstream('plain')).toEqual(before.upstream('plain'));
  });

  test("come after the Actions' old versions", async () => {
    const members = [plain, action('tool', { pin: 'tag' })];
    const { calls, asked } = await reviewPasses(members, { limits: many });
    const old = asked('tool', '/git/ref/tags/v1.0.0');
    expect(old).toBeGreaterThan(-1);
    expect(old).toBeLessThan(calls.findIndex(isExtra));
  });

  test('use the plain tag that comes first when both hold another package', async () => {
    // The bare tag leads to the same commit, whose root manifest is another package's.
    const answer = at(/\/git\/ref\/tags\/2\.0\.0$/u, () =>
      Response.json({
        ref: 'refs/tags/2.0.0',
        object: { type: 'commit', sha: passSha('plain', '2.0.0') },
      }),
    );
    const run = await reviewPasses([plain], { limits: many, answer });
    const releases = run.attempts('plain').filter((a) => a.stage === 'release');
    expect(releases.map((a) => a.target)).toEqual(['v2.0.0', '2.0.0', 'v2.0.0']);
  });

  test('never take a package past its fixed attempts', async () => {
    // No usual tag is proven, so the comparison leaves one record where it could leave three.
    const run = await reviewPasses([{ ...plain, between: 0, notes: undefined }], { limits: many });
    const attempts = run.attempts('plain');
    expect(attempts.filter((a) => a.stage === 'release')).toHaveLength(3);
    expect(attempts.filter((a) => a.stage === 'compare')).toHaveLength(1);
    expect(attempts.filter((a) => a.stage !== 'range').length).toBeLessThanOrEqual(
      UPSTREAM_FIXED_ATTEMPTS,
    );
  });

  test('are looked for after every required lookup and before any other package context', async () => {
    const members = [wanting('first'), ...Object.values(elsewhere), wanting('last')];
    const { calls } = await reviewPasses(members, { limits: many });
    const extra = calls.flatMap((url, i) => (isExtra(url) ? [i] : []));
    const required = calls.flatMap((url, i) => (/\/compare\//u.test(url) ? [i] : []));
    expect(extra.length).toBeGreaterThanOrEqual(3);
    expect(required).toHaveLength(2);
    expect(Math.min(...extra)).toBeGreaterThan(Math.max(...required));
    expect(Math.max(...extra)).toBeLessThan(calls.findIndex(isOptional));
  });

  test("aren't lost when an earlier package's context uses up the requests", async () => {
    const members = [wanting('first'), elsewhere['under a plain tag, with no folder listed']];
    const normal = await reviewPasses(members, { limits: many });
    const maxRequests = normal.asked('first', '/releases') + 1;
    const run = await reviewPasses(members, { limits: { maxRequests } });
    expect(run.result.stopped).toBe('budget');
    expect(run.upstream('plain').disposition).toBe('reviewed');
  });

  test('that a stop prevents are recorded once and change nothing else', async () => {
    const members = Object.values(elsewhere);
    const normal = await reviewPasses(members, { limits: many });
    const maxRequests = normal.calls.findIndex(isExtra);
    const run = await reviewPasses(members, { limits: { maxRequests } });
    expect(run.result).toMatchObject({ stopped: 'budget', everyChangeDecided: true });
    expect(run.upstream('named')).toMatchObject({ disposition: 'none' });
    expect(run.upstream('named').reasons).not.toContain('budget');
    const skipped = run.attempts('named').filter((a) => a.reasons.includes('budget'));
    expect(skipped.map((a) => [a.stage, a.outcome])).toEqual([
      ['release', 'skipped'],
      ['range', 'skipped'],
      ['changelog', 'skipped'],
    ]);
  });

  test("that don't fit the packet leave the change and its other context as they were", async () => {
    // Its own tag has no release, but the changelog there can still be read.
    const member: PassMember = {
      ...noted('listed'),
      ...LISTED,
      notes: 'y'.repeat(2000),
      kind: 'addition',
    };
    const named = (url: URL) => {
      const path = decodeURIComponent(url.pathname);
      if (path.endsWith('/git/ref/tags/listed@2.0.0'))
        return Response.json({
          ref: 'refs/tags/listed@2.0.0',
          object: { type: 'commit', sha: passSha('mono', '2.0.0') },
        });
      return path.endsWith('/contents/packages/listed/CHANGELOG.md') ? text('# C') : undefined;
    };
    const without = await reviewPasses([member], {
      limits: { ...many, maxTagCandidates: 1 },
      answer: named,
    });
    expect(without.of('listed').sources.map((x) => x.kind)).toEqual(['metadata', 'metadata']);
    const packetBytes = packetPart(without) + 20;
    const run = await reviewPasses([member], { limits: many, packetBytes, answer: named });
    expect(run.result.changes).toEqual(without.result.changes);
    expect(run.result.sources).toEqual(without.result.sources);
    const dropped = run.attempts('listed').filter((a) => a.target === 'v2.0.0');
    expect(dropped).toMatchObject([{ outcome: 'unavailable', reasons: ['budget'] }]);
  });

  test('are first asked about together', async () => {
    const members = Array.from({ length: 6 }, (_, i): PassMember => ({
      name: 'p' + i,
      ecosystem: 'npm',
      folder: 'lib',
      tagged: 'v',
      repository: 'r' + i,
    })).map((m) => ({ ...m, directory: 'lib/' + m.name }));
    const run = await reviewPasses(
      members.map((m) => ({ ...m, tagged: 'name' as const, folder: 'other' })),
      { limits: many, batched: true },
    );
    expect(run.calls.filter((url) => url.endsWith('/graphql'))).toHaveLength(2);
    expect(run.calls.filter((url) => url.includes('/git/ref/tags/v2.0.0'))).toEqual([]);
    for (const { name } of members) expect(run.upstream(name).disposition).not.toBe('failed');
  });

  describe('in a style with the package name', () => {
    const kit: PassMember = { ...noted('@scope/kit'), repository: 'mono' };
    const named = { directory: 'lib/kit', folder: 'lib/kit' };
    const batched = { limits: many, batched: true };
    const releases = (run: Review) =>
      run.attempts('@scope/kit').filter((a) => a.stage === 'release' && a.url);
    /** The paths read in the shared repository, in order. */
    const paths = (run: Review) =>
      run.calls
        .map((url) => decodeURIComponent(new URL(url).pathname))
        .filter((path) => path.startsWith('/repos/fixture/mono/'))
        .map((path) => path.replace('/repos/fixture/mono', ''));
    const tags: Record<TagStyle, string> = {
      name: '@scope/kit@2.0.0',
      'short@': 'kit@2.0.0',
      'short-v': 'kit-v2.0.0',
      short_v: 'kit_v2.0.0',
      v: 'v2.0.0',
      not: '',
    };

    test.each<[TagStyle, string, Partial<PassMember>]>(
      (['short@', 'short-v', 'short_v'] as const).flatMap((style) => [
        [style, 'the folder npm names', named],
        [style, 'a guessed folder', { folder: 'packages/kit' }],
      ]),
    )('are found under %s, in %s', async (tagged, _, place) => {
      const run = await reviewPasses([{ ...kit, ...place, tagged }], batched);
      expect(run.upstream('@scope/kit')).toMatchObject({ reasons: [], disposition: 'reviewed' });
      const [release] = run.of('@scope/kit').sources.filter((s) => s.kind === 'release');
      expect(release.provenance).toMatchObject({ title: tags[tagged] });
    });

    test.each<TagStyle>(['name', 'short@', 'short-v', 'short_v'])(
      'are found under %s, with the package at the root',
      async (tagged) => {
        const run = await reviewPasses([{ ...kit, tagged }], batched);
        expect(run.upstream('@scope/kit')).toMatchObject({ reasons: [], disposition: 'reviewed' });
        expect(releases(run).at(-1)).toMatchObject({ target: tags[tagged], outcome: 'available' });
        // The tag is resolved once, so the root costs one request more than the folder alone.
        expect(paths(run).filter((path) => path.startsWith('/contents/'))).toEqual([
          '/contents/packages/kit/package.json',
          '/contents/package.json',
        ]);
      },
    );

    test("aren't looked for at the root when npm names a folder", async () => {
      const run = await reviewPasses(
        [{ ...kit, kind: 'addition', directory: 'lib/kit', tagged: 'short-v' }],
        batched,
      );
      expect(run.upstream('@scope/kit').disposition).toBe('none');
      expect(releases(run).at(-1)).toMatchObject({ target: tags['short-v'], reasons: ['missing'] });
      expect(paths(run)).not.toContain('/contents/package.json');
    });

    test("aren't looked for at the root when the guessed folder holds another package", async () => {
      const answer = at(
        /\/contents\/packages\/kit\//u,
        manifest({ name: 'kit', version: '2.0.0' }),
      );
      const run = await reviewPasses([{ ...kit, kind: 'addition', tagged: 'short-v' }], {
        ...batched,
        answer,
      });
      expect(run.upstream('@scope/kit').disposition).toBe('none');
      expect(releases(run).at(-1)).toMatchObject({
        target: tags['short-v'],
        reasons: ['conflict'],
      });
      expect(paths(run)).not.toContain('/contents/package.json');
    });

    test('are never looked for when a root package has its own tag without notes', async () => {
      // The second tag has notes, so looking for it would find them.
      const both: PassMember = { ...kit, kind: 'addition', alsoTagged: 'short-v' };
      const answer = at(/\/releases\/tags\/v2/u, () => Response.json({}, { status: 404 }));
      const run = await reviewPasses([both], { ...batched, answer });
      expect(run.upstream('@scope/kit').disposition).toBe('none');
      expect(releases(run).map((a) => a.target)).toEqual([tags.v, '2.0.0']);
    });

    // Another package's release can have the plain version tag, so it comes last.
    test.each<[TagStyle, TagStyle, Partial<PassMember>]>([
      ['name', 'short@', { folder: 'packages/kit' }],
      ['short@', 'short-v', named],
      ['short-v', 'short_v', named],
      ['short-v', 'v', named],
      ['short_v', 'v', named],
      ['short_v', 'v', { folder: 'packages/kit' }],
    ])('are read under %s before %s', async (first, second, place) => {
      const both = { ...kit, ...place, tagged: second, alsoTagged: first };
      const run = await reviewPasses([both], batched);
      expect(run.upstream('@scope/kit').disposition).toBe('reviewed');
      expect(releases(run).at(-1)).toMatchObject({ target: tags[first], outcome: 'available' });
    });

    test('are read under a later name when the query leaves an earlier one unanswered', async () => {
      const both: PassMember = { ...kit, ...named, tagged: 'short-v', alsoTagged: 'short_v' };
      const unanswered = (tag: string) => tag === tags['short-v'];
      const run = await reviewPasses([both], { ...batched, unanswered });
      expect(run.upstream('@scope/kit').disposition).toBe('reviewed');
      expect(releases(run).map((a) => a.target)).toEqual([tags.name, tags.short_v]);
    });

    test("aren't looked for under a second name when the first holds another package", async () => {
      const other = 'c'.repeat(40);
      const both: PassMember = { ...kit, ...named, tagged: 'v', alsoTagged: 'short-v' };
      // The plain version tag is good, so reading it after the refusal would find notes.
      const answer = (url: URL) => {
        if (decodeURIComponent(url.pathname).endsWith('/git/ref/tags/' + tags['short-v']))
          return Response.json({
            ref: 'refs/tags/' + tags['short-v'],
            object: { type: 'commit', sha: other },
          });
        return url.searchParams.get('ref') === other
          ? manifest({ name: 'kit', version: '2.0.0' })()
          : undefined;
      };
      const run = await reviewPasses([both], { ...batched, answer });
      const before = await reviewPasses([both], {
        ...batched,
        limits: { ...many, maxTagCandidates: 1 },
      });
      expect(releases(before)).toHaveLength(1);
      expect(run.upstream('@scope/kit').disposition).toBe('none');
      expect(before.upstream('@scope/kit').disposition).toBe('none');
      expect(releases(run).map((a) => [a.target, a.outcome, a.reasons])).toEqual([
        [tags.name, 'unavailable', ['missing']],
        [tags['short-v'], 'unavailable', ['conflict']],
      ]);
      expect(paths(run)).not.toContain('/git/ref/tags/' + tags.v);
    });

    test('are still read in a guessed folder under a usual tag of another package', async () => {
      const run = await reviewPasses([{ ...kit, folder: 'packages/kit' }], batched);
      expect(run.upstream('@scope/kit').disposition).toBe('reviewed');
      expect(releases(run).map((a) => a.target)).toEqual([tags.v, '2.0.0', tags.v]);
    });

    test('cost no more requests when the query fails', async () => {
      const addition: PassMember = { ...kit, kind: 'addition', tagged: 'name' };
      const run = await reviewPasses([addition], { ...batched, unanswered: () => true });
      // What one extra tag cost before there were more names to ask about.
      expect(paths(run)).toEqual([
        '/git/ref/tags/v2.0.0',
        '/git/ref/tags/2.0.0',
        '/git/ref/tags/@scope/kit@2.0.0',
        '/contents/packages/kit/package.json',
      ]);
      expect(run.upstream('@scope/kit').disposition).toBe('none');
    });

    test('cost no more requests when only the query before the required lookups answers', async () => {
      // That query finds the sibling's own tag, which is also a name to try for the scoped package.
      const sibling: PassMember = { ...noted('kit'), ...named, repository: 'mono', tagged: 'name' };
      const scoped: PassMember = { ...kit, kind: 'addition', tagged: 'not' };
      const late = new Set([tags.name, tags['short-v'], tags.short_v]);
      const run = await reviewPasses([sibling, scoped], {
        ...batched,
        unanswered: (tag) => late.has(tag),
      });
      expect(run.upstream('kit').disposition).toBe('reviewed');
      expect(releases(run).at(-1)).toMatchObject({ target: tags.name, reasons: ['missing'] });
      expect(paths(run).filter((path) => path.includes('packages/kit'))).toEqual([]);
      expect(paths(run)).not.toContain('/contents/package.json');
    });

    test.each<[string, Partial<PassMember>, TagStyle]>([
      ['with no usual tag', { folder: 'packages/kit', tagged: 'short-v' }, 'name'],
      ['in a folder npm names', { ...named, tagged: 'short-v' }, 'v'],
      [
        'whose usual tag holds another package',
        { folder: 'packages/kit', alsoTagged: 'short-v' },
        'v',
      ],
    ])(
      "that a stop prevents are recorded under today's one tag, for a package %s",
      async (_, place, tag) => {
        const members: PassMember[] = [
          elsewhere['under a plain tag, with its folder listed'],
          { ...kit, repository: 'kits', ...place },
        ];
        const normal = await reviewPasses(members, batched);
        const maxRequests = normal.calls.findIndex(isExtra);
        const run = await reviewPasses(members, { ...batched, limits: { maxRequests } });
        expect(run.result).toMatchObject({ stopped: 'budget', everyChangeDecided: true });
        expect(releases(run).at(-1)).toMatchObject({ target: tags[tag], outcome: 'skipped' });
      },
    );

    /** A package in its own folder, which npm names when `listed`. */
    const inside = (name: string, listed: boolean, more: Partial<PassMember>): PassMember => ({
      ...noted(name),
      folder: 'packages/' + name,
      ...(listed ? { directory: 'packages/' + name } : {}),
      ...more,
    });
    test.each<[string, string, number, (name: string) => PassMember, TagStyle, boolean]>(
      (
        [
          ['a folder npm names', 'v', true],
          ['a guessed folder', 'v', false],
          ['a guessed folder', 'name', false],
        ] as const
      ).flatMap(([where, tagged, listed]) => [
        [
          'a release tagged short-v',
          `${tagged}, in ${where}`,
          45,
          (name: string) => inside(name, true, { repository: 'mono', tagged: 'short-v' }),
          tagged,
          listed,
        ],
        [
          'packages at their root tagged name',
          `${tagged}, in ${where}`,
          30,
          (name: string): PassMember => ({ ...noted(name), tagged: 'name' }),
          tagged,
          listed,
        ],
      ]),
    )(
      "in %s don't take the requests of packages already read under %s",
      async (_, __, count, found, tagged, listed) => {
        const first = Array.from({ length: count }, (_, i) => found('member-' + i));
        const others = Array.from({ length: 10 }, (_, i) =>
          inside('other-' + i, listed, { tagged }),
        );
        const run = await reviewPasses([...first, ...others], { batched: true });
        const reviewed = (members: PassMember[]) =>
          members.filter(({ name }) => run.upstream(name).disposition === 'reviewed').length;
        // Too few requests for everyone, or the order wouldn't matter.
        expect(run.result.stopped).toBe('budget');
        expect(reviewed(others)).toBe(others.length);
        expect(reviewed(first)).toBeGreaterThan(0);
        expect(reviewed(first)).toBeLessThan(first.length);
      },
    );

    /** The repositories read after the last query, in order. */
    const readAfterQuery = (run: Review) => {
      const last = run.calls.findLastIndex((url) => url.endsWith('/graphql'));
      const read = run.calls.slice(last + 1).map((url) => new URL(url).pathname.split('/')[3]);
      return read.filter((name, i) => name !== read[i - 1]);
    };
    test.each<[string, string[], PassOptions]>([
      [
        'after every package read as before, and then at the root',
        ['root', 'named', 'plain', 'short', 'root'],
        {},
      ],
      [
        'in the given order when the query fails',
        ['short', 'root', 'named', 'plain'],
        { unanswered: () => true },
      ],
    ])('are looked for %s', async (_, order, options) => {
      const members = [
        inside('short', true, { kind: 'addition', tagged: 'short-v' }),
        { ...noted('root'), kind: 'addition' as const, tagged: 'name' as const },
        inside('named', false, { kind: 'addition', tagged: 'name' }),
        inside('plain', true, { kind: 'addition' }),
      ];
      const run = await reviewPasses(members, { ...batched, ...options });
      expect(readAfterQuery(run)).toEqual(order);
    });

    test.each<[string, PassMember[], string[]]>([
      [
        'at the root before a later package under a new tag',
        [
          { ...noted('root'), kind: 'addition', tagged: 'name' },
          inside('short', true, { kind: 'addition', tagged: 'short-v' }),
          inside('plain', true, { kind: 'addition' }),
        ],
        ['root', 'plain', 'root', 'short'],
      ],
      [
        "early under today's tag, though another named tag exists",
        [
          inside('short', true, { kind: 'addition', tagged: 'short-v' }),
          inside('both', false, { kind: 'addition', tagged: 'name', alsoTagged: 'short-v' }),
        ],
        ['both', 'short'],
      ],
    ])('are looked for %s', async (_, members, order) => {
      expect(readAfterQuery(await reviewPasses(members, batched))).toEqual(order);
    });

    test("aren't looked for at the root when the folder is right but its tag has no release", async () => {
      const { notes: _, ...silent } = kit;
      const run = await reviewPasses(
        [{ ...silent, kind: 'addition', folder: 'packages/kit', tagged: 'short-v' }],
        batched,
      );
      expect(releases(run).at(-1)).toMatchObject({ target: tags['short-v'], reasons: ['missing'] });
      expect(paths(run)).not.toContain('/contents/package.json');
    });

    test("are looked for at the root before any package's other context", async () => {
      const members: PassMember[] = [wanting('first'), { ...noted('root'), tagged: 'short-v' }];
      const { calls, upstream } = await reviewPasses(members, batched);
      const root = calls.findIndex((url) => url.includes('/fixture/root/contents/package.json'));
      expect(upstream('root').disposition).toBe('reviewed');
      expect(root).toBeGreaterThan(0);
      expect(root).toBeLessThan(calls.findIndex(isOptional));
    });

    test('at the root that a stop prevents are recorded once', async () => {
      const members: PassMember[] = [
        { ...noted('root'), kind: 'addition', tagged: 'name' },
        { ...noted('next'), kind: 'addition', tagged: 'name' },
        inside('plain', true, { kind: 'addition' }),
      ];
      const normal = await reviewPasses(members, batched);
      const isRoot = (url: string) => url.includes('/fixture/root/contents/package.json');
      const maxRequests = normal.calls.findIndex(isRoot);
      expect(maxRequests).toBeGreaterThan(0);
      const run = await reviewPasses(members, { ...batched, limits: { maxRequests } });
      expect(run.result).toMatchObject({ stopped: 'budget', everyChangeDecided: true });
      expect(run.upstream('plain').disposition).toBe('reviewed');
      const last = (name: string) =>
        run
          .attempts(name)
          .filter((a) => a.stage === 'release' && a.target === name + '@2.0.0')
          .map((a) => [a.outcome, a.reasons]);
      // The first is refused a request, which is the stop; the next is never begun.
      expect(last('root')).toEqual([['unavailable', ['budget']]]);
      expect(last('next')).toEqual([['skipped', ['budget']]]);
    });

    test("that don't fit the packet are recorded under the tag that was read", async () => {
      const addition: PassMember = {
        ...kit,
        ...named,
        kind: 'addition',
        tagged: 'short-v',
        notes: 'y'.repeat(2000),
      };
      const without = await reviewPasses([addition], {
        ...batched,
        limits: { ...many, maxTagCandidates: 1 },
      });
      const packetBytes = packetPart(without) + 20;
      const run = await reviewPasses([addition], { ...batched, packetBytes });
      expect(run.result.sources).toEqual(without.result.sources);
      expect(releases(run).at(-1)).toMatchObject({
        target: tags['short-v'],
        outcome: 'unavailable',
        reasons: ['budget'],
      });
    });
  });

  // PR #682 looked for these tags in the required pass, and its large groups lost required lookups.
  test.each(
    (['v', 'short-v'] as const).flatMap((tagged) =>
      [0, 15, 20, 30, 40].map((count) => [tagged, count] as const),
    ),
  )(
    'cost a 45-package release tagged %s and %i other packages nothing they need',
    async (tagged, count) => {
      const family = Array.from({ length: 45 }, (_, i): PassMember => ({
        name: 'member-' + i,
        ecosystem: 'npm',
        repository: 'mono',
        directory: 'packages/member-' + i,
        folder: 'packages/member-' + i,
        notes: 'z'.repeat(20_000),
        tagged,
      }));
      const others = Array.from({ length: count }, (_, i) => noted('other-' + i));
      const members = [...family, ...others];
      const run = await reviewPasses(members, { batched: true });
      // The larger groups run out of requests without the extra lookups too, so what matters is that
      // nothing is worse than when they find no tag to read.
      const untagged = members.map((m) => (m.repository ? { ...m, tagged: 'not' as const } : m));
      const before = await reviewPasses(untagged, { batched: true });
      expect(run.result.publicIdentities).toEqual(before.result.publicIdentities);
      for (const { name } of others) expect(run.of(name)).toEqual(before.of(name));
      for (const { name } of family) {
        const { disposition } = before.upstream(name);
        expect([disposition, disposition && 'clipped']).toContain(run.upstream(name).disposition);
      }
      const found = family.map(({ name }) => run.upstream(name).disposition);
      if (!before.result.stopped) expect(found).toContain('clipped');
      // The share runs out partway through these lookups, so some of the family go without.
      if (count === 20) expect(found).toContain('none');
      expect(run.result.everyChangeDecided ?? !run.result.stopped).toBe(count < 30);
    },
  );
});

const action = (name: string, more: Partial<PassMember> = {}): PassMember => ({
  name,
  ecosystem: 'actions',
  notes: 'Fixed a bug.',
  ...more,
});
/** The sides a member's version was found for. */
const sides = (run: Review, name: string) => run.of(name).versions.map((v) => v.side);
const gaps = (run: Review, name: string) =>
  identityGaps(run.result)
    .filter((gap) => gap.memberId === run.of(name).change!.id)
    .map((gap) => [gap.side, ...gap.reasons]);

describe('old Action versions', () => {
  test.each(['commit', 'tag', 'annotated'] as const)(
    "don't cost a later Action its proposed one, for a group pinned by %s (#591)",
    async (pin) => {
      const names = Array.from({ length: 20 }, (_, i) => 'action-' + i);
      // The share of 20 direct updates, which can't cover every old version.
      const run = await reviewPasses(
        names.map((name) => action(name, { pin })),
        { limits: { maxRequests: 127 } },
      );
      expect(run.result).toMatchObject({ stopped: 'budget', everyChangeDecided: true });
      for (const name of names) {
        expect(sides(run, name)).toContain('head');
        expect(run.upstream(name)).toMatchObject({ status: 'available', reasons: [] });
      }
      const without = names.filter((name) => !sides(run, name).includes('base'));
      expect(without).not.toEqual([]);
      for (const name of without) expect(gaps(run, name)).toEqual([['base', expect.any(String)]]);
      // One can have stopped midway; the last ones never began.
      expect(gaps(run, names.at(-1)!)).toEqual([['base', 'budget']]);
    },
  );

  test('come after every required lookup and before any in-range release', async () => {
    const members = [
      wanting('first'),
      action('one', { pin: 'tag' }),
      wanting('last', 'uv'),
      action('two', { notes: undefined }),
    ];
    const { calls, asked } = await reviewPasses(members, { limits: many });
    const old = [asked('one', '/git/ref/tags/v1.0.0'), asked('two', '/git/ref/tags/v1.0.0')];
    const required = calls.filter((url) => /\/compare\/|\/releases\/tags\//u.test(url));
    expect(required.length).toBeGreaterThan(4);
    expect(old[0]).toBeGreaterThan(Math.max(...required.map((url) => calls.indexOf(url))));
    expect(old[1]).toBeGreaterThan(old[0]);
    expect(calls.findIndex(isOptional)).toBeGreaterThan(old[1]);
  });

  test('that do not fit are dropped alone', async () => {
    for (const notes of ['Fixed a bug.', undefined]) {
      const members = [action('one', { notes, complete: true })];
      const normal = await reviewPasses(members, { limits: many });
      expect(sides(normal, 'one')).toEqual(['head', 'base']);
      const packetBytes = packetPart(normal) - 1;
      const run = await reviewPasses(members, { limits: many, packetBytes });
      expect(run.of('one').change).toEqual(normal.of('one').change);
      expect(run.upstream('one').status).toBe('available');
      expect(run.of('one').versions).toEqual(normal.of('one').versions.slice(0, 1));
      const isOld = (source: { provenance: object }) =>
        JSON.stringify(source.provenance).includes('"side":"base","value"') &&
        !JSON.stringify(source.provenance).includes('"side":"head"');
      expect(run.of('one').sources).toEqual(normal.of('one').sources.filter((s) => !isOld(s)));
      expect(gaps(run, 'one')).toEqual([['base', 'budget']]);
      expect(run.attempts('one').filter((a) => a.side === 'base')).toMatchObject([
        { stage: 'mapping', outcome: 'unavailable', reasons: ['budget'] },
      ]);
    }
  });

  test('leave everything found before them, and in its order, when not even the record fits', async () => {
    const members = [action('one', { notes: undefined })];
    const size = (run: Review) => Buffer.byteLength(JSON.stringify(run.result));
    const limited = (maxRetainedBytes: number) =>
      reviewPasses(members, { limits: { ...many, maxRetainedBytes } });
    const stages = (run: Review) => run.attempts('one').map((a) => [a.side, a.stage]);
    const proposed = [
      ['head', 'mapping'],
      ['head', 'release'],
    ];
    const normal = await reviewPasses(members, { limits: many });
    expect(stages(normal)).toEqual([...proposed, ['base', 'mapping'], ['head', 'compare']]);
    const recorded = await limited(size(normal) - 1);
    expect(stages(recorded)).toEqual(stages(normal));
    expect(sides(recorded, 'one')).toEqual(['head']);
    const bare = await limited(size(recorded) - 1);
    expect(stages(bare)).toEqual([...proposed, ['head', 'compare']]);
    expect(bare.result.sources).toEqual(recorded.result.sources);
    expect(bare.result.changes).toEqual(recorded.result.changes);
  });

  test('leave every other change as it was when they do not fit', async () => {
    const members = [action('one'), action('two')];
    const normal = await reviewPasses(members, { limits: many });
    const run = await reviewPasses(members, { limits: many, packetBytes: packetPart(normal) - 1 });
    expect(run.of('one')).toEqual(normal.of('one'));
    expect(sides(run, 'two')).toEqual(['head']);
  });

  // The ref here is the version's tag too; upstream-actions.test.ts moves a floating one alone.
  test.each<[string, PassMember['pin'], number]>([
    ['ref', 'tag', 2],
    ["version's tag", 'commit', 1],
  ])('whose %s moved are lost alone', async (_, pin, before) => {
    let reads = 0;
    const run = await reviewPasses([action('one', { pin })], {
      limits: many,
      cached: false,
      answer: (url) =>
        url.pathname === '/repos/fixture/one/git/ref/tags/v1.0.0' && ++reads > before
          ? Response.json({
              ref: 'refs/tags/v1.0.0',
              object: { type: 'commit', sha: passSha('one', 'moved') },
            })
          : undefined,
    });
    expect(sides(run, 'one')).toEqual(['head']);
    expect(run.upstream('one')).toMatchObject({ status: 'available', reasons: [] });
    const failed = run.attempts('one').filter((a) => a.reasons.length);
    expect(failed).toMatchObject([
      { side: 'base', target: expect.stringMatching(/^Final /u), reasons: ['conflict'] },
    ]);
  });

  test("aren't a removed Action's version, which is required", async () => {
    const members = [action('gone', { kind: 'removal' }), noted('last')];
    const run = await reviewPasses(members, { limits: many });
    expect(sides(run, 'gone')).toEqual(['base']);
    expect(run.asked('gone', '/git/ref/tags/v1.0.0')).toBeLessThan(
      run.asked('last', '/releases/tags/v2.0.0'),
    );
  });

  test('that a stop interrupts leave every change decided', async () => {
    const members = [action('one'), action('two'), wanting('last')];
    const normal = await reviewPasses(members, { limits: many });
    const maxRequests = normal.asked('one', '/git/ref/tags/v1.0.0');
    const run = await reviewPasses(members, { limits: { maxRequests } });
    expect(run.result).toMatchObject({ stopped: 'budget', everyChangeDecided: true });
    for (const name of ['one', 'two']) {
      expect(run.of(name).change).toEqual(normal.of(name).change);
      expect(gaps(run, name)).toEqual([['base', 'budget']]);
    }
    // The first had begun, so it records its failure; the second never did.
    const outcomes = (name: string) =>
      run
        .attempts(name)
        .filter((a) => a.side === 'base')
        .map((a) => [a.stage, a.outcome]);
    expect(outcomes('one')).toEqual([['mapping', 'unavailable']]);
    expect(outcomes('two')).toEqual([['mapping', 'skipped']]);
    expect(run.upstream('last').disposition).toBe('limited');
  });

  test('are skipped after a stop in the required pass, with the evidence unchanged', async () => {
    // The deadline passes while the second one's notes are read.
    let time = 0;
    const run = await reviewPasses([action('one'), action('two')], {
      limits: { ...many, totalTimeoutMs: 1000 },
      now: () => time,
      answer: (url) => {
        if (url.pathname.endsWith('two/releases/tags/v2.0.0')) time = 2000;
        return undefined;
      },
    });
    expect(run.result.stopped).toBe('timeout');
    expect(run.calls.some((url) => url.includes('/v1.0.0'))).toBe(false);
    // The second one's old ref was due for a comparison, so failing to read it is no skip.
    for (const [name, outcome] of [
      ['one', 'skipped'],
      ['two', 'unavailable'],
    ])
      expect(run.attempts(name).filter((a) => a.side === 'base')).toMatchObject([
        { stage: 'mapping', outcome, reasons: ['timeout'] },
      ]);
    expect(run.upstream('one')).toMatchObject({ status: 'available', reasons: [] });
  });

  test("are recorded as skipped after a stop at the Action's own proposed ref", async () => {
    const run = await reviewPasses([action('one', { pin: 'tag' }), action('two')], {
      limits: { maxRequests: 1 },
    });
    expect(run.attempts('one').filter((a) => a.side === 'base')).toMatchObject([
      { stage: 'mapping', outcome: 'skipped', reasons: ['budget'] },
    ]);
    expect(gaps(run, 'one')).toContainEqual(['base', 'budget']);
  });

  test("leave no requests kept from the next Action's notes", async () => {
    const members = [action('one', { pin: 'tag', notes: undefined }), action('two')];
    const review = (maxRequests: number) => {
      let reads = 0;
      return reviewPasses(members, {
        limits: { maxRequests },
        cached: false,
        // The first one's proposed ref moves, so its comparison is never made.
        answer: (url) =>
          url.pathname === '/repos/fixture/one/git/ref/tags/v2.0.0' && ++reads > 2
            ? Response.json({
                ref: 'refs/tags/v2.0.0',
                object: { type: 'commit', sha: passSha('one', 'moved') },
              })
            : undefined,
      });
    };
    const notes = (await review(many.maxRequests)).asked('two', '/releases/tags/v2.0.0');
    expect(notes).toBeGreaterThan(0);
    expect((await review(notes + 1)).upstream('two').status).toBe('available');
  });

  test("don't take the rerun advice from an Action whose only reason is a timeout", async () => {
    const options: PassOptions = {
      limits: { ...many, requestTimeoutMs: 20 },
      answer: (url) =>
        url.pathname.startsWith('/repos/fixture/slow/compare/')
          ? (new Promise(() => {}) as never)
          : undefined,
    };
    const members = [action('one'), action('slow', { notes: undefined })];
    const normal = await reviewPasses(members, options);
    const maxRequests = normal.asked('one', '/git/ref/tags/v1.0.0');
    const run = await reviewPasses(members, {
      ...options,
      limits: { ...options.limits, maxRequests },
    });
    expect(run.result.stopped).toBe('budget');
    expect(gaps(run, 'slow')).toEqual([['base', 'budget']]);
    expect(run.upstream('slow').reasons).toContain('timeout');
    expect(run.upstream('slow')).toEqual(normal.upstream('slow'));
  });

  test('give budget as the reason wherever the requests run out', async () => {
    const members = [action('one', { notes: undefined, pin: 'tag', complete: true })];
    const normal = await reviewPasses(members, { limits: many });
    for (let maxRequests = 1; maxRequests < normal.calls.length; maxRequests++) {
      const run = await reviewPasses(members, { limits: { maxRequests } });
      if (!sides(run, 'one').includes('base'))
        expect(gaps(run, 'one'), `${maxRequests} requests`).toContainEqual(['base', 'budget']);
    }
  });

  test('never make an Action record more attempts than it may, wherever a stop falls', async () => {
    const members = [action('one', { notes: undefined, pin: 'tag' }), action('two')];
    const normal = await reviewPasses(members, { limits: many });
    for (let maxRequests = 1; maxRequests <= normal.calls.length; maxRequests++) {
      const run = await reviewPasses(members, { limits: { maxRequests } });
      for (const { name } of members) {
        const old = run.attempts(name).filter((a) => a.side === 'base' && a.stage === 'mapping');
        expect(old.length, `${maxRequests} requests`).toBeLessThanOrEqual(1);
        expect(run.attempts(name).length).toBeLessThanOrEqual(UPSTREAM_FIXED_ATTEMPTS);
      }
    }
  });
});

test('with enough budget a mixed review keeps the order of every list and its requests', async () => {
  const members: PassMember[] = [
    wanting('late', 'npm', { between: 1 }),
    action('plain', { notes: undefined }),
    noted('ready', 'uv'),
    action('noted', { pin: 'tag' }),
  ];
  const { result, calls } = await reviewPasses(members, { limits: many });
  const of = (id: string) => id.split(':')[1];
  const upstream = result.sources.filter((s) => s.provenance.kind === 'upstream');
  expect(result.changes.map((c) => of(c.id))).toEqual(['late', 'plain', 'ready', 'noted']);
  expect(
    upstream.map((s) => {
      const subject = s.provenance.kind === 'upstream' && s.provenance.subjects[0];
      return `${of(s.memberIds[0])} ${s.kind} ${subject ? subject.side : ''}`;
    }),
  ).toEqual([
    'late metadata base',
    'late metadata head',
    'late compare base',
    'late release head',
    'late metadata head',
    'plain metadata head',
    'plain metadata base',
    'plain compare base',
    'ready metadata base',
    'ready metadata head',
    'ready release head',
    'noted metadata head',
    'noted metadata base',
    'noted release head',
  ]);
  expect(result.attempts.map((a) => `${of(a.memberId)} ${a.side} ${a.stage} ${a.outcome}`)).toEqual(
    [
      'late base metadata available',
      'late head metadata available',
      'late head release unavailable',
      'late head release unavailable',
      'late head compare available',
      'late head range available',
      'late head range available',
      'late head changelog available',
      'late head metadata available',
      'plain head mapping available',
      'plain head release unavailable',
      'plain base mapping available',
      'plain head compare available',
      'ready base metadata available',
      'ready head metadata available',
      'ready head release available',
      'ready head compare skipped',
      'ready head range skipped',
      'ready head changelog skipped',
      'noted head mapping available',
      'noted base mapping available',
    ],
  );
  expect(result.publicIdentities.map((p) => `${of(p.memberId)} ${p.side}`)).toEqual([
    'late base',
    'late head',
    'ready base',
    'ready head',
  ]);
  expect(result.actionVersions.map((v) => `${of(v.memberId)} ${v.side}`)).toEqual([
    'plain head',
    'plain base',
    'noted head',
    'noted base',
  ]);
  const versions = ['1.0.0', '1.1.0', '2.0.0'];
  const short = (url: string) => {
    let path = decodeURIComponent(url.replace(/^https:\/\/[^/]+\/(?:repos\/fixture\/)?/u, ''));
    for (const { name } of members)
      for (const v of versions) path = path.replaceAll(passSha(name, v), `<${v}>`);
    return path;
  };
  expect(calls.map(short).toSorted()).toEqual([
    'late',
    'late/1.0.0',
    'late/2.0.0',
    'late/compare/<1.0.0>...<2.0.0>?per_page=100&page=1',
    'late/contents/CHANGELOG.md?ref=<2.0.0>',
    'late/contents/package.json?ref=<1.0.0>',
    'late/contents/package.json?ref=<1.1.0>',
    'late/contents/package.json?ref=<2.0.0>',
    'late/git/ref/tags/2.0.0',
    'late/git/ref/tags/v1.0.0',
    'late/git/ref/tags/v1.0.0',
    'late/git/ref/tags/v1.1.0',
    'late/git/ref/tags/v2.0.0',
    'late/git/ref/tags/v2.0.0',
    'late/git/ref/tags/v2.0.0',
    'late/releases/tags/v2.0.0',
    'late/releases?per_page=100&page=1',
    'noted',
    'noted/git/ref/heads/v1.0.0',
    'noted/git/ref/heads/v2.0.0',
    'noted/git/ref/tags/v1.0.0',
    'noted/git/ref/tags/v2.0.0',
    'noted/releases/tags/v2.0.0',
    'noted/tags?per_page=100&page=1',
    'plain',
    'plain/commits/<1.0.0>',
    'plain/commits/<2.0.0>',
    'plain/compare/<1.0.0>...<2.0.0>?per_page=100&page=1',
    'plain/git/ref/tags/v1.0.0',
    'plain/git/ref/tags/v2.0.0',
    'plain/releases/tags/v2.0.0',
    'plain/tags?per_page=100&page=1',
    'pypi/ready/1.0.0/json',
    'pypi/ready/2.0.0/json',
    'ready',
    'ready/contents/pyproject.toml?ref=<2.0.0>',
    'ready/git/ref/tags/v2.0.0',
    'ready/releases/tags/v2.0.0',
  ]);
});

describe('a removed package', () => {
  const removed = (name: string, over: Partial<PassMember> = {}): PassMember => ({
    ...noted(name),
    kind: 'removal',
    ...over,
  });

  test.each(['npm', 'uv'] as const)(
    'from %s reads its metadata and no repository',
    async (kind) => {
      const run = await reviewPasses([removed('gone', { ecosystem: kind }), noted('kept')], {
        limits: many,
        batched: true,
      });
      expect(run.upstream('gone')).toMatchObject({ status: 'partial', disposition: 'unneeded' });
      expect(run.calls.filter((url) => url.includes('/fixture/gone'))).toEqual([]);
      expect(run.queries.join()).not.toContain('gone');
      // The vulnerability and malware checks need this proof.
      expect(run.of('gone').identities).toMatchObject([{ side: 'base', version: '1.0.0' }]);
      expect(run.attempts('gone').map((a) => [a.stage, a.outcome])).toEqual([
        ['metadata', 'available'],
        ['release', 'skipped'],
        ['compare', 'skipped'],
        ['range', 'skipped'],
        ['changelog', 'skipped'],
      ]);
      const alone = await reviewPasses([noted('kept')], { limits: many, batched: true });
      expect(run.of('kept')).toEqual(alone.of('kept'));
    },
  );

  test('whose metadata cannot be read is failed', async () => {
    const run = await reviewPasses([removed('gone', { unregistered: true })], { limits: many });
    expect(run.upstream('gone').disposition).toBe('failed');
  });

  test('needs no repository link', async () => {
    const run = await reviewPasses([removed('gone', { link: null })], { limits: many });
    expect(run.upstream('gone').disposition).toBe('unneeded');
  });
});

describe('a package whose registry entry names no repository this review can read', () => {
  const linked = (link: PassMember['link']): PassMember => ({ ...noted('orbit'), link });

  test.each<[string, PassMember['link']]>([
    ['no link', null],
    ['a link to GitLab', 'https://gitlab.com/fixture/orbit'],
    ['a link to Codeberg', 'git+https://codeberg.org/fixture/orbit.git'],
    [
      'a link in a form that is not accepted',
      'https://github.com/fixture/orbit/tree/main/packages',
    ],
    ['text that is not a link', 'orbit'],
  ])('is unsourced with %s, and asks GitHub nothing', async (_, link) => {
    for (const ecosystem of ['npm', 'uv'] as const) {
      const run = await reviewPasses([{ ...linked(link), ecosystem }], { limits: many });
      expect(run.upstream('orbit'), ecosystem).toMatchObject({
        status: 'partial',
        disposition: 'unsourced',
      });
      expect(run.calls.filter(isGitHub)).toEqual([]);
      expect(run.of('orbit').identities.length).toBeGreaterThan(0);
    }
  });

  const repository = (response: () => Response) => (url: URL) =>
    url.pathname === '/repos/fixture/orbit' ? response() : undefined;
  test('is unsourced when GitHub says the repository was renamed, which is not followed', async () => {
    const location = 'https://api.github.com/repositories/7';
    const run = await reviewPasses([noted('orbit')], {
      limits: many,
      answer: repository(() => Response.json({}, { status: 301, headers: { location } })),
    });
    expect(run.upstream('orbit').disposition).toBe('unsourced');
    expect(run.calls).not.toContain(location);
  });

  test('is unsourced for every package of one renamed repository, which is asked for once', async () => {
    const run = await reviewPasses(
      ['one', 'two'].map((name) => ({ ...noted(name), repository: 'orbit' })),
      { limits: many, answer: repository(() => Response.json({}, { status: 301 })) },
    );
    expect(run.upstream('one').disposition).toBe('unsourced');
    expect(run.upstream('two').disposition).toBe('unsourced');
    expect(run.calls.filter((url) => url.includes('/repos/fixture/orbit'))).toHaveLength(1);
  });

  test.each<[string, () => Response]>([
    ['is missing', () => Response.json({}, { status: 404 })],
    ['redirects for now', () => Response.json({}, { status: 302 })],
    ['is private', () => Response.json({ private: true, full_name: 'fixture/orbit' })],
    ['answers with another name', () => Response.json({ private: false, full_name: 'fixture/x' })],
    ['is refused', () => Response.json({}, { status: 403 })],
    ['is rate limited', () => Response.json({}, { status: 429 })],
    ['fails', () => Response.json({}, { status: 500 })],
    ['is malformed', () => new Response('{', { headers: { 'content-type': 'application/json' } })],
  ])('is still failed when the repository %s', async (_, response) => {
    const run = await reviewPasses([noted('orbit')], {
      limits: many,
      answer: repository(response),
    });
    expect(run.upstream('orbit').disposition).toBe('failed');
  });

  test('is still failed when its requests ran out before the repository was read', async () => {
    const run = await reviewPasses([noted('orbit')], { limits: { maxRequests: 2 } });
    expect(run.upstream('orbit').disposition ?? 'failed').toBe('failed');
  });

  test('is still failed when the repository does not answer in time', async () => {
    const run = await reviewPasses([noted('orbit')], {
      limits: { ...many, requestTimeoutMs: 5 },
      answer: (url) =>
        url.pathname === '/repos/fixture/orbit' ? new Promise<Response>(() => {}) : undefined,
    });
    expect(run.upstream('orbit').reasons).toContain('timeout');
    expect(run.upstream('orbit').disposition).toBe('failed');
  });

  test.each(['/git/ref/tags/', '/contents/', '/releases/tags/'])(
    'is still failed when a 301 answers %s and not the repository',
    async (part) => {
      const run = await reviewPasses([noted('orbit')], {
        limits: many,
        answer: (url) =>
          url.pathname.includes('/fixture/orbit' + part)
            ? Response.json({}, { status: 301 })
            : undefined,
      });
      expect(run.upstream('orbit').disposition).toBe('failed');
    },
  );
});

describe('a package its registry metadata alone decides', () => {
  const unread = (name: string, over: Partial<PassMember> = {}): PassMember => ({
    ...noted(name),
    link: 'https://gitlab.com/fixture/x',
    ...over,
  });
  const settled: PassMember[] = [
    { ...noted('gone'), kind: 'removal' },
    { ...noted('gone-uv', 'uv'), kind: 'removal' },
    unread('elsewhere'),
    unread('elsewhere-uv', { ecosystem: 'uv' }),
    unread('unlinked', { link: null, kind: 'addition' }),
  ];
  const members = [wanting('first'), ...settled, wanting('last')];
  /** What a run found for the package, but for the optional stages a stop prevents. */
  const found = (run: Review, name: string) => ({
    ...run.of(name),
    attempts: run
      .attempts(name)
      .filter((a) => !['range', 'changelog'].includes(a.stage) && !a.target.startsWith('Metadata')),
  });
  const expectSettled = (run: Review, normal: Review) => {
    for (const { name, kind } of settled) {
      const expected = kind === 'removal' ? 'unneeded' : 'unsourced';
      expect(run.upstream(name).disposition, name).toBe(expected);
      expect(found(run, name), name).toEqual(found(normal, name));
      expect(run.of(name).identities.length, name).toBeGreaterThan(0);
    }
  };

  test('is decided after a stop at an earlier package, with no more requests', async () => {
    const normal = await reviewPasses(members, { limits: many });
    const maxRequests = normal.calls.findIndex((url) => url.includes('/first/compare/'));
    const run = await reviewPasses(members, { limits: { maxRequests } });
    expect(run.result.stopped).toBe('budget');
    expect(run.calls).toEqual(normal.calls.slice(0, maxRequests));
    expectSettled(run, normal);
    // The stop still blocks success: a package that needed GitHub was never reached.
    expect(run.upstream('last')).not.toHaveProperty('disposition');
    expect(run.upstream('last').reasons).toContain('budget');
    expect(run.result).not.toHaveProperty('everyChangeDecided');
    // The optional stage it was still due says what prevented it.
    expect(run.attempts('elsewhere').at(-1)).toMatchObject({
      stage: 'changelog',
      outcome: 'skipped',
      reasons: ['budget'],
    });
  });

  test('is decided after a timeout too', async () => {
    let time = 0;
    const normal = await reviewPasses(members, { limits: many });
    const run = await reviewPasses(members, {
      limits: { ...many, totalTimeoutMs: 1000 },
      now: () => time,
      answer: (url) => {
        if (url.pathname.startsWith('/repos/fixture/first/compare/')) time = 2000;
        return undefined;
      },
    });
    expect(run.result.stopped).toBe('timeout');
    expectSettled(run, normal);
  });

  const beforeRead = async (list: PassMember[], path: RegExp) => {
    const normal = await reviewPasses(list, { limits: many });
    const maxRequests = normal.calls.findIndex((url) => path.test(url));
    expect(maxRequests).toBeGreaterThan(0);
    const run = await reviewPasses(list, { limits: { maxRequests } });
    expect(run.result.stopped).toBe('budget');
    expect(run.calls.filter(isGitHub)).toEqual([]);
    return { run, normal };
  };

  test('is decided after a stop while metadata was still being read', async () => {
    const { run, normal } = await beforeRead(members, /\/last\/1\.0\.0/u);
    expectSettled(run, normal);
    for (const name of ['first', 'last'])
      expect(run.upstream(name)).not.toHaveProperty('disposition');
    expect(run.of('first').identities).toHaveLength(2);
    expect(run.attempts('elsewhere').at(-1)).toMatchObject({
      stage: 'changelog',
      outcome: 'skipped',
      reasons: ['budget'],
    });
  });

  test('keeps its place when a stop and a nearly full packet leave room for one', async () => {
    const list = [settled[0], wanting('first'), wanting('last')];
    const normal = await reviewPasses(list, { limits: many });
    const maxRequests = normal.calls.findIndex((url) => /\/last\/1\.0\.0/u.test(url));
    const kept = new Set<string>();
    for (let packetBytes = 3_000; packetBytes < 9_000; packetBytes += 100) {
      const run = await reviewPasses(list, { limits: { maxRequests }, packetBytes }).catch(
        () => null,
      );
      if (!run) continue;
      const count = (name: string) => run.of(name).identities.length;
      if (count('first')) expect(count('gone'), String(packetBytes)).toBe(1);
      kept.add(`${count('gone')} ${count('first')}`);
    }
    // The sweep went from no room to room for both.
    expect([...kept]).toEqual(['0 0', '1 0', '1 2']);
  });

  test('stays undecided when the stop came before all its metadata', async () => {
    const list = [wanting('first'), unread('elsewhere'), settled[0]];
    const { run } = await beforeRead(list, /\/elsewhere\/2\.0\.0/u);
    for (const name of ['elsewhere', 'gone'])
      expect(run.upstream(name)).not.toHaveProperty('disposition');
  });
});

describe('the share that holds optional lookups', () => {
  const members = [wanting('first'), wanting('second', 'uv'), noted('third')];
  /** How many requests the members' required lookups take, and all of them together. */
  const demand = async () => {
    const { calls } = await reviewPasses(members, { limits: many });
    return { required: calls.findIndex(isOptional), all: calls.length };
  };
  const stages = (run: Review, name: string) =>
    run
      .attempts(name)
      .filter((a) => ['range', 'changelog'].includes(a.stage))
      .map((a) => [a.stage, a.outcome, ...a.reasons]);

  test("doesn't hold required ones, which can use the ceiling", async () => {
    const run = await reviewPasses([wanting('first'), noted('second')], { optionalRequests: 3 });
    expect(run.limits.maxRequests).toBe(240);
    expect(run.upstream('first').disposition).toBe('limited');
    expect(run.upstream('second').disposition).toBe('reviewed');
    expect(run.result).toMatchObject({ stopped: 'budget', everyChangeDecided: true });
  });

  test.each([
    ['one package with a long comparison', 1, 15],
    ['13 packages', 13, 86],
  ])('is too small for what %s must read, which the ceiling covers', async (_, count, share) => {
    const names = Array.from({ length: count }, (_unused, i) => 'p' + i);
    const list = names.map((name) => wanting(name, 'npm', { changelog: undefined }));
    // One package's comparison comes in single-commit pages; bigger ones are over the response cap.
    const total = 20;
    const commit = (i: number) => ({
      sha: i === total ? passSha('p0', '2.0.0') : passSha('commit', String(i)),
      commit: { message: 'Change ' + i },
    });
    const answer = (url: URL) => {
      if (count > 1 || !url.pathname.includes('/compare/')) return undefined;
      const size = Number(url.searchParams.get('per_page')),
        page = Number(url.searchParams.get('page'));
      if (size > 1) return new Response('x'.repeat((1 << 20) + 1));
      const base = { sha: passSha('p0', '1.0.0') };
      const next = `<${url.origin}${url.pathname}?per_page=1&page=${page + 1}>; rel="next"`;
      return Response.json(
        {
          base_commit: base,
          merge_base_commit: base,
          status: 'ahead',
          ahead_by: total,
          behind_by: 0,
          total_commits: total,
          commits: [commit(page)],
          files: page === 1 ? [{ filename: 'a.png' }] : [],
        },
        { headers: page < total ? { link: next } : {} },
      );
    };
    const run = await reviewPasses(list, { answer });
    expect(run.limits.maxRequests).toBe(240);
    expect(run.calls.length).toBeGreaterThan(share);
    expect(run.calls.filter(isOptional)).toEqual([]);
    expect(run.result).toMatchObject({ everyChangeDecided: true });
    for (const name of names) expect(run.upstream(name).disposition, name).toBe('limited');
    // Mutation "the share holds every lookup", as before: some of them stay undecided or fail.
    const held = await reviewPasses(list, { answer, limits: { maxRequests: share } });
    const found = names.map((name) => held.upstream(name).disposition);
    expect(found.every((disposition) => disposition === 'limited')).toBe(false);
  });

  test.each(['at', 'over'])(
    'sends none once the required ones are %s it, and records each as skipped',
    async (where) => {
      const { required } = await demand();
      const run = await reviewPasses(members, {
        optionalRequests: where === 'at' ? required : required - 1,
      });
      // Mutation "the ceiling holds optional lookups too": they are sent.
      expect(run.calls.filter(isOptional)).toEqual([]);
      expect(run.calls).toHaveLength(required);
      expect(run.result).toMatchObject({ stopped: 'budget', everyChangeDecided: true });
      for (const name of ['first', 'second']) {
        // Mutation "stop at the next refused request": the first stage is `unavailable`.
        expect(stages(run, name)).toEqual([
          ['range', 'skipped', 'budget'],
          ['changelog', 'skipped', 'budget'],
        ]);
        expect(run.upstream(name).reasons).not.toContain('budget');
      }
    },
  );

  test('stops them at the same request as a reader limited to it from the start', async () => {
    const { required, all } = await demand();
    for (let share = required + 1; share <= all + 1; share++) {
      const now = await reviewPasses(members, { optionalRequests: share });
      const before = await reviewPasses(members, { limits: { maxRequests: share } });
      expect(now.calls, String(share)).toEqual(before.calls);
      expect(now.result, String(share)).toEqual(before.result);
    }
  });

  test('stops nothing when no optional lookup is due', async () => {
    const run = await reviewPasses([noted('one'), noted('two')], { optionalRequests: 1 });
    expect(run.result).not.toHaveProperty('stopped');
    expect(run.upstream('two').disposition).toBe('reviewed');
  });

  test('also holds the pages they count and the requests they check for', async () => {
    const reader = createUpstreamReader(
      (await reviewPasses([noted('one')], { limits: { ...many, maxPages: 9 } })).limits,
      { now: () => 0, optionalRequests: 2, fetch: async () => Response.json([]) },
    );
    if (reader.kind !== 'ready') throw new Error('reader');
    const { pageLimit, affords, hold, beginOptional, close } = reader.reader;
    const refs = ['a', 'b', 'c'].map((ref) => ({
      kind: 'github',
      repository: 'fixture/one',
      resource: 'ref',
      ref: 'tags/' + ref,
    }));
    expect([pageLimit!(), affords!(refs)]).toEqual([9, true]);
    beginOptional!();
    expect([pageLimit!(), affords!(refs), affords!(refs.slice(1))]).toEqual([2, false, true]);
    // Only two are left, so three can't be kept, and keeping none lets the next read go.
    hold!(3);
    expect(affords!(refs.slice(2))).toBe(true);
    // A list answered without requests still ends at the lowered page limit.
    let pages = 0;
    const listed = {
      ...reader.reader,
      read: async () => ({
        status: 'available' as const,
        fetched: true,
        url: null,
        data: { items: [] },
        reasons: [],
        nextPage: true,
      }),
    };
    const walk = forEachLadderPage(
      listed,
      [1],
      (page) =>
        ({ kind: 'github', repository: 'fixture/one', resource: 'releases', page }) as never,
      async () => (++pages, 1),
    );
    await expect(walk).rejects.toMatchObject({ reason: 'budget' });
    expect(pages).toBe(2);
    close();
  });
});

describe('a package the required pass never reached', () => {
  const members = [
    wanting('first'),
    noted('later'),
    noted('python', 'uv'),
    action('act'),
    { name: 'gone', ecosystem: 'npm', kind: 'removal' } as const,
  ];
  const compare = (url: string) => /first\/compare\//u.test(url);
  const stopped = async (options: PassOptions = {}) => {
    const { calls } = await reviewPasses(members, { limits: many });
    return reviewPasses(members, { limits: { maxRequests: calls.findIndex(compare) }, ...options });
  };
  const kept = (run: Review, name: string) => run.of(name).identities.map((p) => p.side);

  test('keeps the identities its security checks need, and stays undecided', async () => {
    const run = await stopped();
    expect(run.result.stopped).toBe('budget');
    expect(run.result).not.toHaveProperty('everyChangeDecided');
    for (const name of ['later', 'python']) {
      expect(kept(run, name)).toEqual(['base', 'head']);
      const upstream = run.upstream(name);
      expect(upstream).toEqual({
        status: 'partial',
        reasons: ['budget'],
        sourceIds: [expect.any(String)],
      });
      expect(gaps(run, name)).toEqual([]);
    }
    // An Action's version comes from GitHub, so nothing was read for it.
    expect(run.of('act').versions).toEqual([]);
    expect(run.upstream('act').status).toBe('unavailable');
    expect(gaps(run, 'act')).toEqual([
      ['base', 'budget'],
      ['head', 'budget'],
    ]);
    expect(run.upstream('gone').disposition).toBeDefined();
  });

  test('keeps them after a timeout, with that as its only reason', async () => {
    let time = 0;
    const run = await reviewPasses(members, {
      limits: { ...many, totalTimeoutMs: 1000 },
      now: () => time,
      answer: (url) => {
        if (compare(url.href)) time = 2000;
        return undefined;
      },
    });
    expect(run.result.stopped).toBe('timeout');
    expect(kept(run, 'later')).toEqual(['base', 'head']);
    // Mutation "keep metadata's own `unsupported`": the advice turns from a rerun to a manual check.
    expect(run.upstream('later').reasons).toEqual(['timeout']);
  });

  test('keeps them after a stop on the byte share', async () => {
    const run = await reviewPasses(members, {
      limits: { ...many, maxTotalBytes: 200_000, maxResponseBytes: 200_000 },
      answer: (url) => (compare(url.href) ? new Response('x'.repeat(200_000)) : undefined),
    });
    expect(run.result.stopped).toBe('budget');
    expect(kept(run, 'later')).toEqual(['base', 'head']);
    expect(run.upstream('later').reasons).toEqual(['budget']);
  });

  test('loses only its own when it does not fit, and a removal after it is still decided', async () => {
    // `later` has metadata far larger than the removal's, so what is left fits the removal alone.
    const answer = (url: URL) => {
      const [, name, version] = url.pathname.split('/');
      if (url.hostname !== 'registry.npmjs.org' || name !== 'later') return undefined;
      const dist = { integrity: 'sha512-' + Buffer.alloc(64, 7).toString('base64') };
      const description = 'Long. '.repeat(1000);
      const repository = { url: 'https://github.com/fixture/later' };
      const metadata = { name, version, dist, description, repository };
      return Response.json({ _id: `${name}@${version}`, ...metadata });
    };
    const few = [wanting('first'), { ...noted('later') }, members[4]];
    const { calls } = await reviewPasses(few, { limits: many, answer });
    const limits = { maxRequests: calls.findIndex(compare) };
    const whole = await reviewPasses(few, { limits, answer });
    const removal = whole.of('gone');
    expect(kept(whole, 'gone')).toEqual(['base']);
    expect(kept(whole, 'later')).toEqual(['base', 'head']);
    expect(whole.upstream('later')).not.toHaveProperty('disposition');
    // The removal comes last, so without its sources `later` just fits; with 1,000 bytes less, not.
    const room = packetPart(whole) - Buffer.byteLength(JSON.stringify(removal.sources));
    const run = await reviewPasses(few, { limits, answer, packetBytes: room - 1000 });
    expect(kept(run, 'later')).toEqual([]);
    expect(run.upstream('later')).toEqual({
      status: 'unavailable',
      reasons: ['budget'],
      sourceIds: [],
    });
    expect(run.of('gone')).toEqual(removal);
    expect(run.of('first')).toEqual(whole.of('first'));
  });

  test('still has its repository refused, and not as a stop, by a GitHub rate limit', async () => {
    const run = await reviewPasses(members, {
      limits: many,
      answer: (url) =>
        compare(url.href)
          ? Response.json({}, { status: 429, headers: { 'x-ratelimit-remaining': '0' } })
          : undefined,
    });
    expect(run.result).not.toHaveProperty('stopped');
    expect(run.calls.filter(isGitHub).at(-1)).toMatch(/first\/compare\//u);
    for (const name of ['later', 'python'])
      expect(run.upstream(name)).toMatchObject({ disposition: 'failed' });
    expect(run.upstream('later').reasons).toContain('rate_limit');
  });
});
