import { HTTP_STATUS } from './format.js';
import { jobWindowMs, publicationLimits } from './budget.js';
import { positiveId, ReadFailure, type FreshnessReads, type RepositoryIdentity } from './event.js';
import { httpReason } from './github-read.js';
import { appSlug, boundedBody, json, route, type GithubRead } from './runtime.js';
import type { EvidenceReason } from './schema.js';
import type { CommentCreateRequest, CommentReadRequest, CommentUpdateRequest } from './comments.js';
import type { StatusRequest } from './status.js';

const ORIGIN = 'https://api.github.com';

type Credential = 'app' | 'github';
type Sent =
  | Readonly<{ kind: 'response'; response: Response; value: unknown }>
  | Readonly<{ kind: 'over'; status: number }>
  | Readonly<{ kind: 'refused' }>
  | Readonly<{ kind: 'failed'; timeout: boolean }>;

/** A write's or comment read's answer as T2 and T3 read it; status 0 when its body was unreadable. */
export type PublicationResponse = Readonly<{ status: number; data?: unknown }>;
export type StatusListRead =
  | Readonly<{ kind: 'available'; value: unknown; next: boolean }>
  | Readonly<{ kind: 'unavailable'; reason: EvidenceReason }>;
export type CommentListing =
  | Readonly<{ status: typeof HTTP_STATUS.ok; complete: true; data: readonly unknown[] }>
  | Readonly<{ complete: false; reason: EvidenceReason }>;
export type PublicationTransport = Readonly<{
  /** G1 requirement 3's App read, with the App token. */
  readApp: (slug: string) => Promise<GithubRead>;
  /** G1 requirement 3's bot-user read, a public read with `github-token`. */
  readBotUser: (slug: string) => Promise<GithubRead>;
  /** One page of the head's commit statuses, newest first, with the App token (requirement 4). */
  listStatuses: (
    repository: RepositoryIdentity,
    sha: string,
    page: number,
  ) => Promise<StatusListRead>;
  createStatus: (request: StatusRequest) => Promise<PublicationResponse>;
  /** T3's complete comment list, by requirement 13's page-size ladder, with the App token. */
  listComments: (
    target: Readonly<{ repository: RepositoryIdentity; pullNumber: number }>,
  ) => Promise<CommentListing>;
  readComment: (request: CommentReadRequest) => Promise<PublicationResponse>;
  createComment: (request: CommentCreateRequest) => Promise<PublicationResponse>;
  updateComment: (request: CommentUpdateRequest) => Promise<PublicationResponse>;
  /** The check points' freshness reads, with `github-token`, from publication's share. */
  freshnessReads: FreshnessReads;
  /** The requests and response bytes spent from the share so far. */
  spent: () => Readonly<{ requests: number; bytes: number }>;
  /** Whether the share is spent, at this transport's own size: no further request would be sent. */
  exhausted: () => boolean;
  /**
   * Starts G1 requirement 9's always-run attempt: from now on no request is refused or cut by the
   * job window, and each runs under the lesser of the request timeout and the cancel grace left.
   * `graceEndsAt` gives the end of that grace on the `now` clock, or undefined before any signal.
   * The share still applies, and no main-path write follows once the attempt has begun.
   */
  beginAttempt: (graceEndsAt: () => number | undefined) => void;
}>;
type PublicationTransportDependencies = Readonly<{
  appToken: string;
  githubToken: string;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  now: () => number;
  /**
   * The job's start on the `now` clock, as startup's transport takes it. Required: publication's
   * transport is made late in the run, and a window counted from then would outlast the runner.
   */
  startedAt: number;
  /** The share's request count in place of the register's; the runner's tests inject a smaller one. */
  maxRequests?: number;
  /** The share's bytes in place of the register's, which every legal path fits; tests inject less. */
  maxTotalBytes?: number;
}>;

/** The ladder's sizes: each the one above divided by its smallest prime factor, down to 1. */
export function divisorChain(start: number): readonly number[] {
  const chain = [start];
  for (let size = start; size > 1;) {
    let factor = 2;
    while (size % factor !== 0) factor += 1;
    size /= factor;
    chain.push(size);
  }
  return chain;
}

const LINK_PART = /^<([^<>]*)>;\s*rel="([a-z]+)"$/u;

/**
 * Whether a list page claims a next page, or null when its `Link` header is malformed: every
 * relation must point at the API origin and name the page size this request asked for, and `next`
 * the page after this one.
 */
function claimsNext(header: string | null, size: number, page: number): boolean | null {
  if (header === null || header.trim() === '') return false;
  let next = false;
  for (const part of header.split(',')) {
    const match = LINK_PART.exec(part.trim());
    if (!match) return null;
    let url: URL;
    try {
      url = new URL(match[1]!);
    } catch {
      return null;
    }
    if (url.origin !== ORIGIN || url.searchParams.get('per_page') !== String(size)) return null;
    if (match[2] === 'next') {
      if (url.searchParams.get('page') !== String(page + 1)) return null;
      next = true;
    }
  }
  return next;
}

const sha = (value: string) => /^[a-f\d]{40}$/u.test(value);
const malformed = (): Promise<GithubRead> =>
  Promise.resolve({ kind: 'unavailable', reason: 'malformed' });

/**
 * The publisher's and claim store's only route to GitHub (G1 requirements 12 and 13): the App token
 * goes to the fixed API origin for the App read, the status list and create, and the comment list,
 * read, create and update; `github-token` for the bot-user read and the check points' freshness
 * reads. Every request draws on publication's share and ends with the job window, except the
 * always-run attempt's (requirement 9).
 */
export function createPublicationTransport(
  dependencies: PublicationTransportDependencies,
): PublicationTransport {
  const used = { requests: 0, bytes: 0 };
  /** The share's size: the register's, or what the caller injected. */
  const share = () => {
    const limits = publicationLimits();
    return {
      requests: dependencies.maxRequests ?? limits.maxRequests,
      bytes: dependencies.maxTotalBytes ?? limits.maxTotalBytes,
    };
  };
  const started = dependencies.startedAt;
  let attemptGraceEndsAt: (() => number | undefined) | undefined;

  /** How long a request may run, or null when it may not start. */
  const timeoutMs = (requestTimeoutMs: number): number | null => {
    const now = dependencies.now();
    if (attemptGraceEndsAt) {
      const graceEnd = attemptGraceEndsAt();
      return graceEnd === undefined
        ? requestTimeoutMs
        : Math.max(0, Math.min(requestTimeoutMs, graceEnd - now));
    }
    const left = jobWindowMs() - (now - started);
    return left > 0 ? Math.min(requestTimeoutMs, left) : null;
  };

  const send = async (
    credential: Credential,
    method: 'GET' | 'POST' | 'PATCH',
    url: string,
    bound: number,
    body?: Readonly<Record<string, string>>,
  ): Promise<Sent> => {
    const limits = publicationLimits();
    const timeout = timeoutMs(limits.requestTimeoutMs);
    if (used.requests >= share().requests || used.bytes >= share().bytes || timeout === null)
      return { kind: 'refused' };
    used.requests += 1;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      const token = credential === 'app' ? dependencies.appToken : dependencies.githubToken;
      const response = await dependencies.fetch(url, {
        method,
        redirect: 'manual',
        credentials: 'omit',
        headers: {
          accept: 'application/vnd.github+json',
          authorization: 'Bearer ' + token,
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: controller.signal,
      });
      const left = share().bytes - used.bytes;
      const read = await boundedBody(response, Math.min(bound, left), controller.signal);
      // The bytes read up to the cut stay charged, even for a body that is refused.
      used.bytes += read.size;
      if (!read.body)
        return bound <= left ? { kind: 'over', status: response.status } : { kind: 'refused' };
      return { kind: 'response', response, value: json(read.body) };
    } catch {
      return { kind: 'failed', timeout: controller.signal.aborted };
    } finally {
      clearTimeout(timer);
    }
  };

  const read = async (credential: Credential, url: string): Promise<GithubRead> => {
    const sent = await send(credential, 'GET', url, publicationLimits().maxResponseBytes);
    if (sent.kind === 'refused' || sent.kind === 'over')
      return { kind: 'unavailable', reason: 'budget' };
    if (sent.kind === 'failed')
      return { kind: 'unavailable', reason: sent.timeout ? 'timeout' : 'unknown' };
    if (sent.response.status !== HTTP_STATUS.ok)
      return { kind: 'unavailable', reason: httpReason(sent.response, sent.value ?? null) };
    return sent.value === undefined
      ? { kind: 'unavailable', reason: 'malformed' }
      : { kind: 'available', value: sent.value };
  };

  /** A write or comment read: its status and data, or a thrown fixed failure. */
  const answer = async (
    method: 'GET' | 'POST' | 'PATCH',
    url: string,
    body?: Readonly<Record<string, string>>,
  ): Promise<PublicationResponse> => {
    const sent = await send('app', method, url, publicationLimits().maxResponseBytes, body);
    if (sent.kind === 'refused') throw new Error('refused');
    if (sent.kind === 'failed') {
      if (sent.timeout) throw Object.assign(new Error('timeout'), { kind: 'timeout' });
      throw new Error('transport');
    }
    if (sent.kind === 'over') return { status: 0 };
    return { status: sent.response.status, data: sent.value };
  };

  const freshness = async (url: string): Promise<unknown> => {
    const result = await read('github', url);
    if (result.kind !== 'available') throw new ReadFailure(result.reason);
    return result.value;
  };

  const listComments: PublicationTransport['listComments'] = async ({ repository, pullNumber }) => {
    if (!positiveId(pullNumber)) return { complete: false, reason: 'malformed' };
    const limits = publicationLimits();
    const chain = divisorChain(limits.commentPageSize);
    const comments: unknown[] = [];
    let size = chain[0]!;
    for (let requests = 0; ;) {
      if (requests >= limits.commentListPages) return { complete: false, reason: 'budget' };
      requests += 1;
      // Every size divides every larger one, so the offset is always a whole number of pages.
      const page = comments.length / size + 1;
      const sent = await send(
        'app',
        'GET',
        route(
          'repos',
          repository.owner,
          repository.name,
          'issues',
          String(pullNumber),
          'comments',
        ) + `?per_page=${size}&page=${page}`,
        limits.commentListMaxResponseBytes,
      );
      if (sent.kind === 'refused') return { complete: false, reason: 'budget' };
      if (sent.kind === 'failed')
        return { complete: false, reason: sent.timeout ? 'timeout' : 'unknown' };
      if (sent.kind === 'over') {
        // Only a page over the bound is resent, at the same offset, one size down.
        if (sent.status !== HTTP_STATUS.ok || size === 1)
          return { complete: false, reason: 'budget' };
        size = chain[chain.indexOf(size) + 1]!;
        continue;
      }
      if (sent.response.status !== HTTP_STATUS.ok)
        return { complete: false, reason: httpReason(sent.response, sent.value ?? null) };
      const items = sent.value;
      const next = claimsNext(sent.response.headers.get('link'), size, page);
      if (
        !Array.isArray(items) ||
        items.length > size ||
        next === null ||
        (next && items.length < size)
      )
        return { complete: false, reason: 'malformed' };
      comments.push(...items);
      if (!next) return { status: HTTP_STATUS.ok, complete: true, data: comments };
      // Grow back: the largest size whose boundary falls on the comments read so far.
      size = chain.find((candidate) => comments.length % candidate === 0)!;
    }
  };

  return Object.freeze({
    readApp: (value) => (appSlug(value) ? read('app', route('apps', value)) : malformed()),
    readBotUser: (value) =>
      appSlug(value) ? read('github', route('users', `${value}[bot]`)) : malformed(),
    listStatuses: async (repository, head, page) => {
      if (!sha(head) || !positiveId(page)) return { kind: 'unavailable', reason: 'malformed' };
      const size = publicationLimits().statusPageSize;
      const sent = await send(
        'app',
        'GET',
        route('repos', repository.owner, repository.name, 'commits', head, 'statuses') +
          `?per_page=${size}&page=${page}`,
        publicationLimits().maxResponseBytes,
      );
      if (sent.kind === 'refused' || sent.kind === 'over')
        return { kind: 'unavailable', reason: 'budget' };
      if (sent.kind === 'failed')
        return { kind: 'unavailable', reason: sent.timeout ? 'timeout' : 'unknown' };
      if (sent.response.status !== HTTP_STATUS.ok)
        return { kind: 'unavailable', reason: httpReason(sent.response, sent.value ?? null) };
      const next = claimsNext(sent.response.headers.get('link'), size, page);
      if (sent.value === undefined || next === null)
        return { kind: 'unavailable', reason: 'malformed' };
      return { kind: 'available', value: sent.value, next };
    },
    createStatus: (request) =>
      answer(
        'POST',
        route('repos', request.repository.owner, request.repository.name, 'statuses', request.sha),
        {
          state: request.state,
          target_url: request.target_url,
          description: request.description,
          context: request.context,
        },
      ),
    listComments,
    readComment: (request) =>
      answer(
        'GET',
        route(
          'repos',
          request.repository.owner,
          request.repository.name,
          'issues',
          'comments',
          String(request.commentId),
        ),
      ),
    createComment: (request) =>
      answer(
        'POST',
        route(
          'repos',
          request.repository.owner,
          request.repository.name,
          'issues',
          String(request.pullNumber),
          'comments',
        ),
        { body: request.body },
      ),
    updateComment: (request) =>
      answer(
        'PATCH',
        route(
          'repos',
          request.repository.owner,
          request.repository.name,
          'issues',
          'comments',
          String(request.commentId),
        ),
        { body: request.body },
      ),
    freshnessReads: Object.freeze<FreshnessReads>({
      readRun: (repository, runId) =>
        freshness(
          route('repos', repository.owner, repository.name, 'actions', 'runs', String(runId)),
        ),
      readPullRequest: (repository, pullNumber) =>
        freshness(route('repos', repository.owner, repository.name, 'pulls', String(pullNumber))),
      readComparison: (repository, base, head) =>
        freshness(
          route('repos', repository.owner, repository.name, 'compare', `${base}...${head}`),
        ),
    }),
    spent: () => Object.freeze({ ...used }),
    exhausted: () => used.requests >= share().requests || used.bytes >= share().bytes,
    beginAttempt: (graceEndsAt) => {
      attemptGraceEndsAt = graceEndsAt;
    },
  });
}
