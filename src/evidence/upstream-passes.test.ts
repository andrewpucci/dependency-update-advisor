import { describe, expect, test } from 'vite-plus/test';
import { UPSTREAM_FIXED_ATTEMPTS } from '../limits.js';
import {
  reviewPasses,
  type PassMember,
  type PassOptions,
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

describe('optional package lookups', () => {
  test("don't cost a later package its notes (#591)", async () => {
    const run = await reviewPasses([wanting('first'), noted('second')]);
    expect(run.limits.maxRequests).toBe(21);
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

  test('leave a change the required pass never reached without attempts', async () => {
    const run = await stopAt((url) => /first\/compare\//u.test(url));
    expect(skips(run, 'first')).toEqual(both);
    expect(run.attempts('second')).toEqual([]);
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

  test('are recorded either as run or as skipped, wherever a stop falls', async () => {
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
