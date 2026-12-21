import { ReadFailure, type EventReads, type FreshnessReads, type ReviewIdentity } from './event.js';
import type { GithubRead, GithubTransport } from './runtime.js';
import type { ClaimStore, OwnedClaim } from './review.js';

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/** T1's reads throw on any failure; replay state comes from the claim store, never from GitHub. */
export function createEventReads(transport: GithubTransport, claims: ClaimStore): EventReads {
  const value = async (read: Promise<GithubRead>): Promise<unknown> => {
    const result = await read;
    if (result.kind !== 'available') {
      throw new ReadFailure(result.reason);
    }
    return result.value;
  };
  return {
    readWorkflow: (repository, workflowId) =>
      value(transport.readWorkflowById(repository, workflowId)),
    readRun: (repository, runId) => value(transport.readRun(repository, runId)),
    readPullRequest: (repository, pullNumber) =>
      value(transport.readPullRequest(repository, pullNumber)),
    readComparison: (repository, base, head) =>
      value(transport.readComparison(repository, base, head)),
    readReplay: (identity, sourceAttemptStartedAtMs) =>
      claims.replay(identity, sourceAttemptStartedAtMs),
  };
}

/** The claim could not be read; T2's and T3's gates report it as an ownership error. */
export class OwnershipReadError extends Error {
  constructor() {
    super('ownership unavailable');
  }
}

/**
 * T2's and T3's `readOwnership` (G1's Code Style). Before the pending write is dispatched it answers
 * in-process, since no record exists yet; afterward it reads the records with `confirm`.
 */
export function createOwnershipReader(
  claims: Pick<ClaimStore, 'read' | 'confirm'>,
  claim: OwnedClaim,
  dispatched: () => boolean,
): (
  identity: ReviewIdentity,
) => Promise<Readonly<{ identity: ReviewIdentity; state: 'owned' | 'lost' }>> {
  return async (_identity) => {
    const read = dispatched() ? await claims.confirm(claim) : await claims.read(claim);
    if (read.kind === 'owned') return Object.freeze({ identity: claim.identity, state: 'owned' });
    if (read.kind === 'lost') return Object.freeze({ identity: claim.identity, state: 'lost' });
    throw new OwnershipReadError();
  };
}

/** The supersession watch's freshness reads, which throw on any failure as T1's reads do. */
export function createWatchReads(transport: Pick<GithubTransport, 'watch'>): FreshnessReads {
  const value = async (read: Promise<GithubRead>): Promise<unknown> => {
    const result = await read;
    if (result.kind !== 'available') throw new ReadFailure(result.reason);
    return result.value;
  };
  return Object.freeze({
    readRun: (repository, runId) => value(transport.watch.readRun(repository, runId)),
    readPullRequest: (repository, pullNumber) =>
      value(transport.watch.readPullRequest(repository, pullNumber)),
    readComparison: (repository, base, head) =>
      value(transport.watch.readComparison(repository, base, head)),
  });
}

function httpsUrl(url: string): URL {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password)
    throw new Error('request refused');
  return parsed;
}

/** The only holder of the read token: it is added for the GitHub API origin and nothing else. */
export function authenticatedFetch(token: string, fetchImpl: Fetch): Fetch {
  return async (url, init) => {
    if (httpsUrl(url).origin !== 'https://api.github.com') throw new Error('request refused');
    const headers = new Headers(init.headers);
    headers.set('authorization', `Bearer ${token}`);
    return fetchImpl(url, { ...init, headers, credentials: 'omit', redirect: 'manual' });
  };
}

/** Public registries and advisory sources never see a credential, whatever the caller supplies. */
export function publicFetch(fetchImpl: Fetch): Fetch {
  return async (url, init) => {
    httpsUrl(url);
    const headers = new Headers(init.headers);
    for (const name of ['authorization', 'cookie', 'proxy-authorization']) headers.delete(name);
    return fetchImpl(url, { ...init, headers, credentials: 'omit', redirect: 'manual' });
  };
}

/**
 * Fetch for research readers: the read token goes to the GitHub API origin only, the same token and
 * origin as the consumer reads. Registries and every other host stay credential-free, whatever the
 * caller supplies.
 */
export function researchFetch(token: string, fetchImpl: Fetch): Fetch {
  const authenticated = authenticatedFetch(token, fetchImpl);
  const open = publicFetch(fetchImpl);
  return async (url, init) =>
    httpsUrl(url).origin === 'https://api.github.com' ? authenticated(url, init) : open(url, init);
}

/** A fetch that may say it adds the read token to every api.github.com request. */
export type TokenFetch = Fetch & { readonly githubToken?: true };

/**
 * The research fetch carrying the flag research needs: `researchFetch` adds the read token to
 * every api.github.com request, so research may send the batched tag existence query. The flag is
 * a property of the fetch itself, so it cannot travel without the fetch that attaches the token.
 */
export function researchFetchWithToken(
  token: string,
  fetchImpl: Fetch,
): Fetch & { readonly githubToken: true } {
  return Object.assign(researchFetch(token, fetchImpl), { githubToken: true as const });
}

/** `wrapped`, carrying `original`'s token flag, for a wrapper that still sends through it. */
export function withTokenFlag(wrapped: Fetch, original: TokenFetch): TokenFetch {
  return original.githubToken ? Object.assign(wrapped, { githubToken: true as const }) : wrapped;
}

/**
 * Binds every request to one attempt: nothing starts once the attempt has ended or ownership is
 * lost (which ends the attempt), and each request ends when either its own signal or the attempt's
 * does.
 */
export function guardedFetch(
  fetchImpl: Fetch,
  attempt: AbortController,
  owns: () => Promise<boolean>,
): Fetch {
  return async (url, init) => {
    if (attempt.signal.aborted) throw new Error('attempt ended');
    if (!(await owns())) {
      attempt.abort();
      throw new Error('attempt ended');
    }
    const signal = init.signal ? AbortSignal.any([init.signal, attempt.signal]) : attempt.signal;
    return fetchImpl(url, { ...init, signal });
  };
}
