import { limit } from '../limits.js';
import { isPlainObject } from './common.js';
import {
  RELEASE_PAGE_SIZES,
  requireUpstream,
  upstreamText,
  type GithubUpstreamTarget,
  type UpstreamLookup,
  type UpstreamReader,
} from './upstream-read.js';

/** One page a page-size ladder read: its parsed body and the offset of its first item. */
export type LadderPage = Readonly<{ data: Readonly<Record<string, unknown>>; offset: number }>;

/** Options for one ladder read. */
export type LadderOptions = Readonly<{
  /** Each page that claims a next page is followed at the largest size its offset allows. */
  grow?: boolean;
  /**
   * Page 1's own rule, for a list whose first page alone carries a part no smaller page can shrink
   * (the compare file list; compare file-list overflow amendment, items 2-3). A first page refused
   * over the per-response cap while the reader can still read is retried once at the smallest size,
   * not at each size between. If that page is refused over the cap too, `skipFirst` is told, and the
   * read resumes at the second item, in pages after the first, which the ladder reads as it does
   * after any first page of one item; the caller reads the first item another way. Any other
   * refusal of page 1, such as the reader's page count, ends the read with its reason.
   */
  skipFirst?: () => void;
}>;

/** A page refused because its body was over the per-response cap, not by any other limit. */
function overCap(lookup: UpstreamLookup) {
  return lookup.reasons[0] === 'budget' && lookup.refusedBy === 'maxResponseBytes';
}

/** Where a ladder read stands: the size it asks for and the offset of the next item. */
type LadderPosition = { perPage: number; offset: number };

/**
 * The page to read after a refused one, or null when the refusal ends the read. Only a reader that
 * can still read retries. Page 1 under `skipFirst` follows that option's rule; any other page is
 * retried at the next smaller size whose boundary falls on the offset reached.
 */
function retryAfter(
  lookup: UpstreamLookup,
  sizes: readonly number[],
  { perPage, offset }: LadderPosition,
  reader: UpstreamReader,
  options: LadderOptions,
): LadderPosition | null {
  if ((reader.stopped?.() ?? null) !== null) return null;
  if (options.skipFirst && offset === 0) {
    if (!overCap(lookup)) return null;
    const smallest = sizes.at(-1)!;
    if (perPage > smallest) return { perPage: smallest, offset };
    // No first page can be read: skip its one item and read on from page 2 (item 3).
    options.skipFirst();
    return { perPage: smallest, offset: smallest };
  }
  // A smaller page would need the held request too.
  if (lookup.reasons[0] !== 'budget' || lookup.refusedBy === 'held') return null;
  const smaller = sizes.find((size) => size < perPage && offset % size === 0);
  return smaller === undefined ? null : { perPage: smaller, offset };
}

/**
 * Reads a paged GitHub resource in order, in pages that fit the per-response cap (coverage §1.6).
 * `sizes` is a divisor chain ending at 1: each size divides every larger one. A page refused with
 * `budget` while the reader can still read, and not for a held request, is retried at the next
 * smaller size whose page boundary falls on the offset already reached; with `skipFirst`, page 1
 * follows that option's rule instead. With `grow`, each page that claims a next page is followed at
 * the largest size whose boundary falls on the new offset, so one heavy page does not leave the
 * rest of the list in small pages. Every read, retries included, counts against `maxPages` and is
 * charged by the reader as an ordinary request. `visit` checks one page and returns how many items
 * it held; a page that claims a next page must hold exactly `perPage`.
 */
export async function forEachLadderPage(
  reader: UpstreamReader,
  sizes: readonly number[],
  target: (page: number, perPage: number) => GithubUpstreamTarget,
  visit: (page: LadderPage) => Promise<number>,
  options: LadderOptions = {},
): Promise<void> {
  let position: LadderPosition = { perPage: sizes[0], offset: 0 };
  let requests = 0;
  for (;;) {
    requireUpstream(++requests <= (reader.pageLimit?.() ?? reader.limits.maxPages), 'budget');
    const { perPage, offset } = position;
    const lookup = await reader.read(target(offset / perPage + 1, perPage));
    if (lookup.status !== 'available') {
      const retry = retryAfter(lookup, sizes, position, reader, options);
      if (retry) {
        position = retry;
        continue;
      }
    }
    requireUpstream(lookup.status === 'available' && lookup.data, lookup.reasons[0] ?? 'unknown');
    const count = await visit({ data: lookup.data, offset });
    const reached = offset + count;
    if (!lookup.nextPage) return;
    requireUpstream(count === perPage, 'conflict');
    const grown = options.grow ? sizes.find((size) => reached % size === 0) : undefined;
    position = { perPage: grown ?? perPage, offset: reached };
  }
}

/**
 * Visits a repository's releases in order. Release sizes are the divisor chain from the register's
 * `upstream.releasePageSize`, so each smaller size starts on a boundary already read. Releases do
 * not grow back: a release list is uniformly heavy, so a page that needed a smaller size predicts
 * that the next one does too.
 */
export async function forEachRelease(
  reader: UpstreamReader,
  repository: string,
  visit: (item: unknown) => Promise<void>,
): Promise<void> {
  await forEachLadderPage(
    reader,
    RELEASE_PAGE_SIZES,
    (page, perPage) => ({ kind: 'github', repository, resource: 'releases', page, perPage }),
    async ({ data }) => {
      requireUpstream(Array.isArray(data.items));
      for (const item of data.items) await visit(item);
      return data.items.length;
    },
  );
}

/** One entry of a repository's tag list: a tag's name and the commit GitHub lists for it. */
export type ListedTag = Readonly<{ name: string; sha: string }>;

function listedTag(item: unknown): ListedTag {
  requireUpstream(isPlainObject(item) && upstreamText(item.name) && isPlainObject(item.commit));
  const { sha } = item.commit;
  requireUpstream(typeof sha === 'string' && /^[a-f\d]{40}$/u.test(sha));
  return { name: item.name, sha };
}

/** The list only finds a tag; reading it by its exact ref costs at least one more request. */
const EXACT_TAG_READ = 1;

/**
 * Every tag of a repository, or a failure: a partial list proves nothing, so one bad page or a
 * repeated name refuses the whole list. Before each further page, the requests left (not counting
 * a held one) must cover every page up to the `last` one and the exact read of the tag it finds,
 * or the list ends with `budget`. A page the run already holds costs nothing.
 */
export async function readTagList(
  reader: UpstreamReader,
  repository: string,
): Promise<readonly ListedTag[]> {
  const perPage = limit('github.pageSize');
  const target = (page: number): GithubUpstreamTarget => ({
    kind: 'github',
    repository,
    resource: 'tags',
    page,
    perPage,
  });
  const tags = new Map<string, ListedTag>();
  for (let page = 1; ; page++) {
    const lookup = await reader.read(target(page));
    requireUpstream(lookup.status === 'available' && lookup.data, lookup.reasons[0] ?? 'unknown');
    const { items } = lookup.data;
    requireUpstream(Array.isArray(items));
    reader.spend(items.length);
    for (const tag of items.map(listedTag)) {
      requireUpstream(!tags.has(tag.name), 'conflict');
      tags.set(tag.name, tag);
    }
    if (!lookup.nextPage) return [...tags.values()];
    const last = Math.max(lookup.lastPage ?? 0, page + 1);
    // No run holds or can read more pages than this, so an absurd `last` builds no array.
    requireUpstream(last <= limit('evidence.allocation.upstream.maxRequests'), 'budget');
    const pages = Array.from({ length: last - page }, (_, i) => target(page + 1 + i));
    requireUpstream(reader.affords?.(pages, EXACT_TAG_READ) ?? true, 'budget');
  }
}
