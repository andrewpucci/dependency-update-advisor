/**
 * The no-write guard: every request the runner makes passes through it. Besides GETs it allows
 * the three POSTs that write nothing (SPEC-review-orchestration, Amendments 6 and 7): the model
 * call, the unauthenticated OSV query, and the fixed tag existence query with the read token.
 */
import { OSV_QUERY_URL } from '../../src/evidence/advisory-read.js';
import { GITHUB_API_ORIGIN } from '../../src/evidence/github-quota.js';
import { GITHUB_GRAPHQL_URL, tagExistenceQuery } from '../../src/evidence/upstream-read.js';

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;
export const MODEL_URL = 'https://api.mistral.ai/v1/chat/completions';

export type Guard = Readonly<{
  fetch: Fetch;
  /** Requests sent, by origin. */
  requests: () => Readonly<Record<string, number>>;
  /** GitHub requests that spend the REST quota: all but GraphQL. */
  githubRestRequests: () => number;
  /** Method and origin of each refused request. The pipeline can absorb a refusal, so read this. */
  refusals: () => readonly string[];
}>;

/** Whether `body` is exactly the fixed tag existence query for its own number of candidates. */
function isTagExistenceQuery(body: unknown): boolean {
  if (typeof body !== 'string') return false;
  try {
    const { query, variables, ...rest } = JSON.parse(body) as Record<string, unknown>;
    const count = Object.keys(variables as object).filter((key) => /^q\d+$/.test(key)).length;
    return count > 0 && Object.keys(rest).length === 0 && query === tagExistenceQuery(count);
  } catch {
    return false;
  }
}

export function createNoWriteGuard(
  options: Readonly<{ readToken: string; modelKey: string; fetch: Fetch }>,
): Guard {
  const readToken = `Bearer ${options.readToken}`;
  const modelKey = `Bearer ${options.modelKey}`;
  const requests: Record<string, number> = {};
  const refusals: string[] = [];
  let rest = 0;

  const allowed = (url: URL, method: string, init: RequestInit): boolean => {
    const token = new Headers(init.headers).get('authorization');
    if (url.protocol !== 'https:' || url.username || url.password) return false;
    if (method === 'GET')
      return token === null || (token === readToken && url.origin === GITHUB_API_ORIGIN);
    if (method !== 'POST') return false;
    if (url.href === MODEL_URL) return token === modelKey;
    if (url.href === OSV_QUERY_URL) return token === null;
    return url.href === GITHUB_GRAPHQL_URL && token === readToken && isTagExistenceQuery(init.body);
  };

  return Object.freeze({
    fetch: async (address, init) => {
      const url = new URL(address);
      const method = (init.method ?? 'GET').toUpperCase();
      if (!allowed(url, method, init)) {
        refusals.push(`${method} ${url.origin}`);
        throw new Error('request refused');
      }
      requests[url.origin] = (requests[url.origin] ?? 0) + 1;
      if (url.origin === GITHUB_API_ORIGIN && url.href !== GITHUB_GRAPHQL_URL) rest += 1;
      // A followed redirect would be a request the guard never saw.
      const redirect = init.redirect === 'error' ? 'error' : 'manual';
      return options.fetch(url.href, { ...init, method, redirect });
    },
    requests: () => ({ ...requests }),
    githubRestRequests: () => rest,
    refusals: () => [...refusals],
  });
}
