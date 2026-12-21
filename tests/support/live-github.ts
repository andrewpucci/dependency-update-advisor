import { HEAD, mockGithub } from '../parity/startup-github.js';

export const SLUG = 'example-reviewer';
export const APP_ID = 7;
export const BOT_ID = 9001;
export const APP_TOKEN = 'Bearer app-token';
export const READ_TOKEN = 'Bearer read-token';
export const ORIGIN = 'https://api.github.com';
export const REPO = '/repos/example/consumer';

export type Sent = Readonly<{ origin: string; method: string; path: string; token: string | null }>;
export type Status = Record<string, unknown> & { id: number; state: string; description: string };
export type Comment = Record<string, unknown> & { id: number; body: string };
/** Answers a request before the fake does, or returns undefined to let it answer. */
export type Intercept = (
  request: Sent,
  body: unknown,
  init: RequestInit,
) => Response | Promise<Response> | undefined;

/**
 * T1's and the snapshot's fake GitHub (the startup fixture), plus the App identity reads, the head's
 * statuses, and the PR's comments, which it keeps as GitHub does. It records the origin, method,
 * path, and token of every request, model and public reads included.
 */
export function liveGithub(
  options: {
    intercept?: Intercept;
    /** Awaited before the fake answers a request it does not intercept, to hold it open. */
    hold?: (request: Sent) => Promise<void> | undefined;
    statuses?: Status[];
    comments?: Comment[];
    github?: Parameters<typeof mockGithub>[0];
    /** The App token's authorization header; a shipped-bundle test sets a sentinel. */
    appToken?: string;
  } = {},
) {
  const base = mockGithub(options.github);
  const sent: Sent[] = [];
  const statuses: Status[] = [...(options.statuses ?? [])];
  const comments: Comment[] = [...(options.comments ?? [])];
  let created = 0;
  const createdAt = () =>
    new Date(Date.parse('2026-12-20T10:30:00Z') + 1000 * created++).toISOString();
  const bot = { id: BOT_ID, login: `${SLUG}[bot]`, type: 'Bot' };
  const issueUrl = `${ORIGIN}${REPO}/issues/42`;
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const parsed = new URL(url);
    const request: Sent = {
      origin: parsed.origin,
      method: init.method ?? 'GET',
      path: decodeURIComponent(parsed.pathname),
      token: new Headers(init.headers).get('authorization'),
    };
    sent.push(request);
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    const intercepted = options.intercept?.(request, body, init);
    if (intercepted) return intercepted;
    await options.hold?.(request);
    const app = request.token === (options.appToken ?? APP_TOKEN);
    const key = `${request.method} ${request.path}`;
    if (parsed.origin === ORIGIN) {
      // GitHub answers a private App's read only to an App token (Task 2).
      if (key === `GET /apps/${SLUG}`)
        return app
          ? Response.json({ id: APP_ID, slug: SLUG })
          : new Response(null, { status: 403 });
      if (key === `GET /users/${SLUG}[bot]`) return Response.json(bot);
      const appRoute =
        request.path === `${REPO}/commits/${HEAD}/statuses` ||
        request.path === `${REPO}/statuses/${HEAD}` ||
        request.path.startsWith(`${REPO}/issues/`);
      if (appRoute && !app) return new Response(null, { status: 403 });
      if (key === `GET ${REPO}/commits/${HEAD}/statuses`) {
        // Newest first, paged as GitHub does, with a Link header naming the next page.
        const size = Number(parsed.searchParams.get('per_page') ?? 30);
        const page = Number(parsed.searchParams.get('page') ?? 1);
        const next =
          page * size < statuses.length
            ? `<${ORIGIN}/repositories/101/commits/${HEAD}/statuses?per_page=${size}&page=${page + 1}>; rel="next"`
            : null;
        return Response.json(statuses.slice((page - 1) * size, page * size), {
          headers: next ? { link: next } : {},
        });
      }
      if (key === `POST ${REPO}/statuses/${HEAD}`) {
        const record: Status = {
          id: 600 + statuses.length + 1,
          ...body,
          creator: bot,
          created_at: createdAt(),
        };
        statuses.unshift(record);
        return Response.json(record, { status: 201 });
      }
      if (key === `GET ${REPO}/issues/42/comments`) {
        // Pages as GitHub does, with a Link header naming the next page.
        const size = Number(parsed.searchParams.get('per_page') ?? 30);
        const page = Number(parsed.searchParams.get('page') ?? 1);
        const link = (rel: string, target: number) =>
          `<${ORIGIN}/repositories/101/issues/42/comments?per_page=${size}&page=${target}>; rel="${rel}"`;
        const relations = [link('first', 1)];
        if (page * size < comments.length) relations.push(link('next', page + 1));
        return Response.json(comments.slice((page - 1) * size, page * size), {
          headers: { link: relations.join(', ') },
        });
      }
      if (key === `POST ${REPO}/issues/42/comments`) {
        const comment: Comment = {
          id: 800 + comments.length + 1,
          body: body.body,
          user: bot,
          performed_via_github_app: { id: APP_ID },
          issue_url: issueUrl,
        };
        comments.push(comment);
        return Response.json(comment, { status: 201 });
      }
      const commentId = /^\/repos\/example\/consumer\/issues\/comments\/(\d+)$/u.exec(
        request.path,
      )?.[1];
      const comment = comments.find(({ id }) => String(id) === commentId);
      if (comment && request.method === 'GET') return Response.json(comment);
      if (comment && request.method === 'PATCH') {
        comment.body = body.body;
        return Response.json(comment);
      }
    }
    return base.fetch(url, init);
  };
  return { fetch, sent, statuses, comments };
}
