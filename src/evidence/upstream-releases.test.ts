import { describe, expect, test, vi } from 'vite-plus/test';
import { limit } from '../limits.js';
import type { EvidenceReason } from '../schema.js';
import {
  createUpstreamReader,
  upstreamGithubUrl,
  UpstreamFailure,
  type UpstreamLimits,
  type UpstreamLookup,
  type UpstreamReader,
} from './upstream-read.js';
import { createResearchCache } from './research-cache.js';
import { forEachLadderPage, forEachRelease, readTagList } from './upstream-releases.js';

const limits: UpstreamLimits = {
  maxRequests: 500,
  maxPages: 100,
  maxTagCandidates: 5000,
  maxTagDepth: 5,
  maxResponseBytes: 50_000,
  maxTotalBytes: 5_000_000,
  maxJsonEntries: 50_000,
  maxJsonDepth: 32,
  maxWork: 1_000_000,
  maxRetainedBytes: 5_000_000,
  maxAttempts: 100,
  requestTimeoutMs: 1000,
  totalTimeoutMs: 10_000,
};

type FakeOptions = {
  total: number;
  /** Largest number of items one response may carry before it is reported as too large. */
  fits: number | ((start: number) => number);
  maxPages?: number;
  stopped?: EvidenceReason | null;
  /** Serves one item fewer than asked for, while still claiming another page. */
  short?: boolean;
  /** Refuses every read with this reason, whatever its size. */
  refuse?: EvidenceReason;
};

function fakeReader({
  total,
  fits,
  maxPages = 100,
  stopped = null,
  short = false,
  refuse,
}: FakeOptions) {
  const sizes: number[] = [];
  const reader: UpstreamReader = {
    limits: { ...limits, maxPages },
    read: async (target: unknown): Promise<UpstreamLookup> => {
      const { perPage, page } = target as { perPage: number; page: number };
      sizes.push(perPage);
      const start = (page - 1) * perPage;
      const count = Math.max(0, Math.min(perPage, total - start));
      const cap = typeof fits === 'number' ? fits : fits(start);
      if (refuse)
        return { status: 'unavailable', fetched: true, url: null, data: null, reasons: [refuse] };
      if (count > cap)
        return { status: 'unavailable', fetched: true, url: null, data: null, reasons: ['budget'] };
      const served = short ? count - 1 : count;
      const items = Array.from({ length: served }, (_, i) => ({ id: start + i }));
      return {
        status: 'available',
        fetched: true,
        url: null,
        data: { items },
        reasons: [],
        nextPage: start + count < total,
      };
    },
    close: () => {},
    spend: () => {},
    stopped: () => stopped,
  };
  return { reader, sizes };
}

async function visitAll(reader: UpstreamReader) {
  const seen: { id: number }[] = [];
  await forEachRelease(reader, 'fixture/action', async (item) => {
    seen.push(item as { id: number });
  });
  return seen;
}

async function rejectionReason(promise: Promise<unknown>): Promise<EvidenceReason> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(UpstreamFailure);
    return (error as UpstreamFailure).reason;
  }
  throw new Error('expected a rejection');
}

describe('forEachRelease', () => {
  test('reads every release in order when the first page fits', async () => {
    const { reader, sizes } = fakeReader({ total: 150, fits: 100 });
    const seen = await visitAll(reader);
    expect(seen.map((item) => item.id)).toEqual(Array.from({ length: 150 }, (_, i) => i));
    expect(new Set(sizes)).toEqual(new Set([100]));
  });

  test('halves the page until it fits and keeps reading from the same release', async () => {
    const { reader, sizes } = fakeReader({ total: 150, fits: 20 });
    const seen = await visitAll(reader);
    const ids = seen.map((item) => item.id);
    expect(ids).toEqual(Array.from({ length: 150 }, (_, i) => i));
    expect(new Set(ids).size).toBe(ids.length);
    // The ladder is the divisor chain 100, 50, 25, 5, 1; 5 is the first size that fits.
    expect(sizes.slice(0, 4)).toEqual([100, 50, 25, 5]);
    expect(sizes.slice(3).every((size) => size <= 25)).toBe(true);
  });

  test('halves mid-stream and keeps reading from the offset already reached', async () => {
    const { reader, sizes } = fakeReader({ total: 150, fits: (start) => (start < 100 ? 100 : 20) });
    const ids = (await visitAll(reader)).map((item) => item.id);
    expect(ids).toEqual(Array.from({ length: 150 }, (_, i) => i));
    expect(sizes.slice(0, 5)).toEqual([100, 100, 50, 25, 5]);
  });

  test('a single release over the cap fails with budget', async () => {
    const { reader, sizes } = fakeReader({ total: 5, fits: 0 });
    expect(await rejectionReason(visitAll(reader))).toBe('budget');
    expect(sizes.at(-1)).toBe(1);
  });

  test('a stopped reader is not retried at a smaller size', async () => {
    const { reader, sizes } = fakeReader({ total: 150, fits: 0, stopped: 'budget' });
    expect(await rejectionReason(visitAll(reader))).toBe('budget');
    expect(sizes).toEqual([100]);
  });

  test('stops at the page limit', async () => {
    const { reader, sizes } = fakeReader({ total: 1000, fits: 100, maxPages: 3 });
    expect(await rejectionReason(visitAll(reader))).toBe('budget');
    expect(sizes).toEqual([100, 100, 100]);
  });

  test('smaller-size retries count against the page limit', async () => {
    const { reader, sizes } = fakeReader({ total: 150, fits: 20, maxPages: 3 });
    expect(await rejectionReason(visitAll(reader))).toBe('budget');
    expect(sizes).toEqual([100, 50, 25]);
  });

  test.each(['rate_limit', 'timeout', 'permission', 'truncated', 'malformed'] as const)(
    'a page refused for %s, not budget, is not retried at a smaller size',
    async (refuse) => {
      const { reader, sizes } = fakeReader({ total: 150, fits: 100, refuse });
      expect(await rejectionReason(visitAll(reader))).toBe(refuse);
      expect(sizes).toEqual([100]);
    },
  );

  test('a short page that claims more is a conflict', async () => {
    const { reader } = fakeReader({ total: 150, fits: 100, short: true });
    expect(await rejectionReason(visitAll(reader))).toBe('conflict');
  });
});

describe('forEachLadderPage', () => {
  test('a size that does not divide the offset reached is skipped for one that does', async () => {
    // A compare-shaped target over a list that is not a divisor chain: from 25 the next size is
    // 12, and after one page of 25 only 1 divides the offset.
    const { reader, sizes } = fakeReader({ total: 40, fits: (start) => (start < 25 ? 25 : 10) });
    const ids: number[] = [];
    await forEachLadderPage(
      reader,
      [100, 50, 25, 12, 6, 3, 1],
      (page, perPage) => ({
        kind: 'github',
        repository: 'fixture/orbit',
        resource: 'compare',
        page,
        perPage,
      }),
      async ({ data, offset }) => {
        const items = data.items as { id: number }[];
        expect(items[0]?.id ?? offset).toBe(offset);
        ids.push(...items.map((item) => item.id));
        return items.length;
      },
    );
    expect(ids).toEqual(Array.from({ length: 40 }, (_, i) => i));
    expect(sizes.slice(0, 5)).toEqual([100, 50, 25, 25, 1]);
  });
});

describe('releases request shape', () => {
  test('releases URLs carry the requested page size and page', () => {
    expect(
      upstreamGithubUrl({
        kind: 'github',
        repository: 'fixture/action',
        resource: 'releases',
        perPage: 16,
        page: 3,
      }),
    ).toMatch(/\/releases\?per_page=16&page=3$/u);
  });

  test('releases reads without a supported page size are unsupported and not sent', async () => {
    const fetch = vi.fn(async () => Response.json([]));
    const opened = createUpstreamReader(limits, { fetch, now: () => 0 });
    if (opened.kind !== 'ready') throw new Error('reader');
    const target = { kind: 'github', repository: 'fixture/action', resource: 'releases', page: 1 };
    for (const perPage of [64, 32, 16, 12]) {
      const result = await opened.reader.read({ ...target, perPage });
      expect(result).toMatchObject({ status: 'unavailable', reasons: ['unsupported'] });
    }
    expect(await opened.reader.read(target)).toMatchObject({
      status: 'unavailable',
      reasons: ['unsupported'],
    });
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('readTagList', () => {
  const repository = 'fixture/orbit';
  const API = `https://api.github.com/repos/${repository}/tags?per_page=100&page=`;
  const sha = (n: number) => n.toString(16).padStart(40, '0');
  type Page = { names: string[]; status?: number; items?: unknown };
  const names = (page: number, count = 2) =>
    Array.from({ length: count }, (_, i) => `v${page}.${i}.0`);
  type Setup = {
    /** The page the first page's `last` link names; none when null. */
    last?: number | null;
    maxRequests?: number;
    cache?: ReturnType<typeof createResearchCache>;
  };
  /** Serves `pages` as GitHub does, over the real reader. */
  function serve(pages: Page[], { last = pages.length, maxRequests = 20, cache }: Setup = {}) {
    const read: number[] = [];
    const fetch = async (url: string) => {
      const page = Number(new URL(url).searchParams.get('page'));
      read.push(page);
      const { names: listed, status = 200, items } = pages[page - 1];
      const links = [
        ...(page < pages.length ? [`<${API}${page + 1}>; rel="next"`] : []),
        ...(page < pages.length && last !== null ? [`<${API}${last}>; rel="last"`] : []),
      ];
      return Response.json(
        items ?? listed.map((name, i) => ({ name, commit: { sha: sha(page * 1000 + i) } })),
        { status, headers: links.length ? { link: links.join(', ') } : {} },
      );
    };
    // As in a review, where a reader's page and request limits are the same number.
    const opened = createUpstreamReader(
      { ...limits, maxRequests, maxPages: maxRequests },
      { fetch, now: () => 0, cache },
    );
    if (opened.kind !== 'ready') throw new Error('reader');
    return { reader: opened.reader, read };
  }
  const pages = (count: number): Page[] =>
    Array.from({ length: count }, (_, i) => ({ names: names(i + 1) }));

  test.each([
    ['with', 3],
    ['without', null],
  ])('reads every page %s a last link', async (_, last) => {
    const { reader, read } = serve(pages(3), { last });
    expect(await readTagList(reader, repository)).toEqual(
      [1, 2, 3].flatMap((p) => names(p).map((name, i) => ({ name, sha: sha(p * 1000 + i) }))),
    );
    expect(read).toEqual([1, 2, 3]);
  });

  test.each([
    [404, 'missing'],
    [429, 'rate_limit'],
    [500, 'unknown'],
  ] as const)(
    'a second page answered %s gives %s, whatever page 1 held',
    async (status, reason) => {
      const { reader } = serve([{ names: names(1) }, { names: [], status }, { names: names(3) }]);
      expect(await rejectionReason(readTagList(reader, repository))).toBe(reason);
    },
  );

  test('every listed tag is charged as work', async () => {
    const { reader } = serve(pages(3));
    let spent = 0;
    await readTagList({ ...reader, spend: (amount) => void (spent += amount) }, repository);
    expect(spent).toBe(6);
  });

  test('a repeated name, on one page or two, is a conflict', async () => {
    const twice = serve([{ names: ['v1.0.0', 'v1.0.0'] }]);
    expect(await rejectionReason(readTagList(twice.reader, repository))).toBe('conflict');
    const across = serve([{ names: ['v1.0.0'] }, { names: ['v2.0.0', 'v1.0.0'] }]);
    expect(await rejectionReason(readTagList(across.reader, repository))).toBe('conflict');
  });

  test.each([
    ['an entry with no commit', [{ name: 'v1.0.0' }]],
    ['a commit that is no SHA', [{ name: 'v1.0.0', commit: { sha: 'main' } }]],
    ['an entry with no name', [{ commit: { sha: sha(1) } }]],
    ['a body that is no list', { name: 'v1.0.0' }],
  ])('%s is malformed', async (_, items) => {
    const { reader } = serve([{ names: [], items }]);
    expect(await rejectionReason(readTagList(reader, repository))).toBe('malformed');
  });

  test('stops after one page unless every page and one exact read fit the requests left', async () => {
    const fits = serve(pages(3), { maxRequests: 4 });
    expect(await readTagList(fits.reader, repository)).toHaveLength(6);
    // Three requests cover the three pages, and leave none for the exact read.
    for (const maxRequests of [3, 2]) {
      const short = serve(pages(3), { maxRequests });
      expect(await rejectionReason(readTagList(short.reader, repository))).toBe('budget');
      expect(short.read).toEqual([1]);
    }
    // A held request isn't left.
    const held = serve(pages(3), { maxRequests: 4 });
    held.reader.hold!(1);
    expect(await rejectionReason(readTagList(held.reader, repository))).toBe('budget');
    expect(held.read).toEqual([1]);
    // Without a last link, each page is checked before it is read.
    const unknown = serve(pages(3), { maxRequests: 3, last: null });
    expect(await rejectionReason(readTagList(unknown.reader, repository))).toBe('budget');
    expect(unknown.read).toEqual([1, 2]);
  });

  test('a last page far past what the reader can read is refused without listing its pages', async () => {
    const { reader, read } = serve(pages(2), { last: 9_007_199_254_740_991 });
    expect(await rejectionReason(readTagList(reader, repository))).toBe('budget');
    expect(read).toEqual([1]);
  });

  test('a list is read up to the most pages a run can hold, and refused one past it', async () => {
    const most = limit('evidence.allocation.upstream.maxRequests');
    // More requests than either list needs, so only the page bound can refuse one.
    const maxRequests = most + 50;
    const fits = serve(pages(most), { maxRequests });
    expect(await readTagList(fits.reader, repository)).toHaveLength(2 * most);
    const past = serve(pages(most + 1), { maxRequests });
    expect(await rejectionReason(readTagList(past.reader, repository))).toBe('budget');
    expect(past.read).toEqual([1]);
  });

  test('pages the run or the reader already holds cost nothing', async () => {
    const cache = createResearchCache({ maxEntryBytes: 1 << 20, maxTotalBytes: 1 << 22 });
    await readTagList(serve(pages(3), { cache }).reader, repository);
    const later = serve(pages(3), { cache, maxRequests: 1 });
    later.reader.hold!(1);
    expect(await readTagList(later.reader, repository)).toHaveLength(6);
    expect(later.read).toEqual([]);
    const { reader, read } = serve(pages(3), { maxRequests: 4 });
    await readTagList(reader, repository);
    reader.hold!(1);
    expect(await readTagList(reader, repository)).toHaveLength(6);
    expect(read).toEqual([1, 2, 3]);
  });
});
