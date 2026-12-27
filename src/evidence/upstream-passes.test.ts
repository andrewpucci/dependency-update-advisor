import { describe, expect, test } from 'vite-plus/test';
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
