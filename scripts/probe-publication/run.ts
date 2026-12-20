/**
 * The publication probe's runner (docs/specs/SPEC-review-publication.md, Success Criterion 4 and
 * Open Question 3). It runs in a workflow job in a sandbox repository the user chooses, after the
 * same pinned app-token step the shared workflow uses:
 *
 *   GITHUB_TOKEN=<job token> APP_TOKEN=<app token> APP_SLUG=<app-slug output> \
 *     npm run probe:publication -- --repo <owner/name> --sha <commit> --issue <number>
 *
 * It reads the App with the App token and its bot user with the job token, as requirement 3 makes
 * them. With the App token it also searches for the status description limit, measures how long a
 * created status takes to appear in the status list the claim store reads, checks each created
 * status's creator against the bot user, and checks that a comment's body comes back byte for byte
 * after create, update, and reread. Statuses go to the given commit under `g1-probe/` contexts,
 * never `dependabot-review`; GitHub cannot delete them, so the commit must not be the default
 * branch head. The comment is deleted. It prints one JSON result with statuses, counts, and
 * booleans only: no repository name, App slug, ID, token, or response text.
 */
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type * as Core from './core.js';
import type * as Format from '../../src/format.js';
import type * as Limits from '../../src/limits.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
// Loaded by path, not by a static import, so Node can run this file directly (see check.ts).
const load = async <T>(file: string): Promise<T> =>
  (await import(pathToFileURL(join(ROOT, file)).href)) as T;
const core = await load<typeof Core>('scripts/probe-publication/core.ts');
const { HTTP_STATUS } = await load<typeof Format>('src/format.ts');
const { limit } = await load<typeof Limits>('src/limits.ts');

/** This repository: the probe never writes here. */
const THIS_REPOSITORY = 'andrewpucci/dependency-update-advisor';
const API = 'https://api.github.com';
const DESCRIPTION_CONTEXT = 'g1-probe/description';
const LAG_CONTEXT = 'g1-probe/lag';

export type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE';
export type Http = (
  method: Method,
  path: string,
  body?: Record<string, string>,
) => Promise<{ status: number; data: unknown }>;

export type ProbeLimits = {
  writeIntervalMs: number;
  maxWrites: number;
  descriptionCeiling: number;
  lagSamples: number;
  lagPollIntervalMs: number;
  lagMaxWaitMs: number;
  pageSize: number;
};

export type ProbeDeps = {
  /** Sends the job's `github-token`. */
  jobHttp: Http;
  /** Sends the App installation token. */
  appHttp: Http;
  sleep: (ms: number) => Promise<void>;
  /** Milliseconds on a monotonic clock. */
  now: () => number;
  today: () => string;
  limits: ProbeLimits;
  signal?: AbortSignal;
};

type Args = { repo: string; sha: string; issue: number };

export function parseArgs(argv: readonly string[]): Args | { error: string } {
  const value = (flag: string) => {
    const index = argv.indexOf(flag);
    return index === -1 ? undefined : argv[index + 1];
  };
  const repo = value('--repo');
  const sha = value('--sha');
  const issue = Number(value('--issue'));
  if (repo === undefined || !/^[\w.-]+\/[\w.-]+$/.test(repo))
    return { error: 'needs --repo <owner/name>' };
  if (sha === undefined || !/^[0-9a-f]{40}$/i.test(sha))
    return { error: 'needs --sha <full commit SHA>' };
  if (!Number.isSafeInteger(issue) || issue < 1) return { error: 'needs --issue <number>' };
  return { repo, sha: sha.toLowerCase(), issue };
}

/** Visibility and owner type only; never the name. */
function repositoryType(data: Record<string, unknown>): string {
  const owner =
    core.isRecord(data.owner) && data.owner.type === 'Organization' ? 'organization' : 'user';
  return `${data.private === true ? 'private' : 'public'}, ${owner}-owned, github.com`;
}

const answerOf = async (send: () => Promise<{ status: number; data: unknown }>) => {
  try {
    return await send();
  } catch (error) {
    return { error: error instanceof Error ? error.name : 'network error' };
  }
};

/** Sends App-token writes one at a time, paced, under the write cap. */
function writer(deps: ProbeDeps) {
  let writes = 0;
  const write = async (
    method: Method,
    path: string,
    body?: Record<string, string>,
  ): Promise<Core.Answer | { stop: string }> => {
    if (deps.signal?.aborted) return { stop: 'interrupted' };
    if (writes >= deps.limits.maxWrites) return { stop: 'write cap reached' };
    if (writes++ > 0) await deps.sleep(deps.limits.writeIntervalMs);
    return answerOf(() => deps.appHttp(method, path, body));
  };
  return {
    write,
    read: (path: string) => deps.appHttp('GET', path),
    /** A delete that bypasses the cap, so the probe never leaves its comment behind. */
    remove: (path: string) => deps.appHttp('DELETE', path),
    count: () => writes,
  };
}

type Writer = ReturnType<typeof writer>;

/** Every created status's creator ID, kept in memory only for the bot comparison. */
const creatorOf = (answer: Core.Answer): number | undefined =>
  'data' in answer &&
  core.isRecord(answer.data) &&
  core.isRecord(answer.data.creator) &&
  typeof answer.data.creator.id === 'number'
    ? answer.data.creator.id
    : undefined;

async function lagSample(
  args: Args,
  deps: ProbeDeps,
  session: Writer,
  index: number,
  creators: number[],
): Promise<number | null | { stop: string } | { failed: number | null }> {
  const answer = await session.write('POST', `/repos/${args.repo}/statuses/${args.sha}`, {
    state: 'pending',
    context: LAG_CONTEXT,
    description: `lag sample ${index + 1}`,
  });
  if ('stop' in answer) return answer;
  if ('error' in answer) return { failed: null };
  if (answer.status !== HTTP_STATUS.created || !core.isRecord(answer.data))
    return { failed: answer.status };
  const id = answer.data.id;
  const creator = creatorOf(answer);
  if (creator !== undefined) creators.push(creator);
  const start = deps.now();
  const list = `/repos/${args.repo}/commits/${args.sha}/statuses?per_page=${deps.limits.pageSize}`;
  for (;;) {
    const read = await answerOf(() => deps.appHttp('GET', list));
    const elapsed = deps.now() - start;
    if (
      'data' in read &&
      read.status === HTTP_STATUS.ok &&
      Array.isArray(read.data) &&
      read.data.some((status: unknown) => core.isRecord(status) && status.id === id)
    )
      return elapsed;
    if (elapsed >= deps.limits.lagMaxWaitMs) return null;
    await deps.sleep(deps.limits.lagPollIntervalMs);
  }
}

async function lagPhase(args: Args, deps: ProbeDeps, session: Writer, creators: number[]) {
  const samples: (number | null)[] = [];
  const failed: (number | null)[] = [];
  let reason: string | undefined;
  for (let index = 0; index < deps.limits.lagSamples; index++) {
    const sample = await lagSample(args, deps, session, index, creators);
    if (sample !== null && typeof sample === 'object') {
      if ('stop' in sample) {
        reason = sample.stop;
        break;
      }
      failed.push(sample.failed);
      continue;
    }
    samples.push(sample);
  }
  return {
    ...core.summarizeLag(samples),
    failedWrites: failed,
    ...(reason === undefined ? {} : { reason }),
  };
}

async function commentPhase(args: Args, session: Writer) {
  const result: {
    created: boolean | null;
    updated: boolean | null;
    reread: boolean | null;
    deleted: boolean;
    reason?: string;
  } = { created: null, updated: null, reread: null, deleted: false };
  const create = await session.write('POST', `/repos/${args.repo}/issues/${args.issue}/comments`, {
    body: core.COMMENT_BODIES.create,
  });
  if ('stop' in create || 'error' in create || create.status !== HTTP_STATUS.created)
    return { ...result, reason: 'the comment was not created' };
  const data = core.isRecord(create.data) ? create.data : {};
  const id = data.id;
  if (typeof id !== 'number') return { ...result, reason: 'the comment create had no ID' };
  const path = `/repos/${args.repo}/issues/comments/${id}`;
  try {
    result.created = core.sameBytes(core.COMMENT_BODIES.create, data.body);
    const update = await session.write('PATCH', path, { body: core.COMMENT_BODIES.update });
    if ('data' in update && update.status === HTTP_STATUS.ok && core.isRecord(update.data)) {
      result.updated = core.sameBytes(core.COMMENT_BODIES.update, update.data.body);
      const reread = await answerOf(() => session.read(path));
      if ('data' in reread && reread.status === HTTP_STATUS.ok && core.isRecord(reread.data))
        result.reread = core.sameBytes(core.COMMENT_BODIES.update, reread.data.body);
    } else result.reason = 'the comment update was not accepted';
  } finally {
    const removed = await session.write('DELETE', path);
    const answer = 'stop' in removed ? await answerOf(() => session.remove(path)) : removed;
    result.deleted = 'status' in answer && answer.status < HTTP_STATUS.redirectMin;
  }
  return result;
}

/** Reads the target and refuses this repository and the default-branch head. */
async function checkTarget(
  args: Args,
  deps: ProbeDeps,
): Promise<{ data: Record<string, unknown> } | { refusal: string }> {
  const repository = await deps.jobHttp('GET', `/repos/${args.repo}`);
  const data = core.isRecord(repository.data) ? repository.data : {};
  if (repository.status !== HTTP_STATUS.ok || typeof data.full_name !== 'string')
    return { refusal: `could not read the repository (${repository.status})` };
  if (data.full_name.toLowerCase() === THIS_REPOSITORY)
    return { refusal: 'refuses to write to this repository' };
  const head = await deps.jobHttp(
    'GET',
    `/repos/${args.repo}/commits/${encodeURIComponent(String(data.default_branch))}`,
  );
  const headSha = core.isRecord(head.data) ? String(head.data.sha).toLowerCase() : '';
  if (head.status !== HTTP_STATUS.ok || headSha === '')
    return { refusal: `could not read the default branch head (${head.status})` };
  if (headSha === args.sha)
    return { refusal: 'refuses to write statuses to the default branch head' };
  return { data };
}

/** A 200 answer's body, when it is an object. */
const okRecord = (answer: Awaited<ReturnType<typeof answerOf>>) =>
  'data' in answer && answer.status === HTTP_STATUS.ok && core.isRecord(answer.data)
    ? answer.data
    : undefined;

/**
 * Requirement 3's reads, as the claim store will make them: the App read with the App token,
 * which can read a private App, and the bot-user read with the job token.
 */
async function identityReads(slug: string, deps: ProbeDeps) {
  const app = await answerOf(() => deps.appHttp('GET', `/apps/${encodeURIComponent(slug)}`));
  const bot = await answerOf(() =>
    deps.jobHttp('GET', `/users/${encodeURIComponent(`${slug}[bot]`)}`),
  );
  const appData = okRecord(app);
  const botData = okRecord(bot);
  return {
    appRead: {
      status: 'status' in app ? app.status : null,
      slugMatches: appData ? appData.slug === slug : null,
    },
    botRead: {
      status: 'status' in bot ? bot.status : null,
      isBot: botData ? botData.type === 'Bot' : null,
    },
    botId: typeof botData?.id === 'number' ? botData.id : undefined,
  };
}

export async function probe(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  deps: ProbeDeps,
): Promise<{ exitCode: number; output: string }> {
  const args = parseArgs(argv);
  if ('error' in args) return { exitCode: 1, output: `probe:publication ${args.error}` };
  const slug = env.APP_SLUG ?? '';
  if (!env.GITHUB_TOKEN || !env.APP_TOKEN || slug === '')
    return { exitCode: 1, output: 'probe:publication needs GITHUB_TOKEN, APP_TOKEN, and APP_SLUG' };

  const target = await checkTarget(args, deps);
  if ('refusal' in target) return { exitCode: 1, output: `probe:publication ${target.refusal}` };
  const identity = await identityReads(slug, deps);

  const session = writer(deps);
  const creators: number[] = [];
  const description = await core.searchDescription(deps.limits.descriptionCeiling, async (n) => {
    const text = 'a'.repeat(n);
    const answer = await session.write('POST', `/repos/${args.repo}/statuses/${args.sha}`, {
      state: 'pending',
      context: DESCRIPTION_CONTEXT,
      description: text,
    });
    if ('stop' in answer) return answer;
    const creator = creatorOf(answer);
    if (creator !== undefined) creators.push(creator);
    return core.classifyDescription(text, answer);
  });
  const lag = await lagPhase(args, deps, session, creators);
  const comment = await commentPhase(args, session);

  const result = {
    date: deps.today(),
    repositoryType: repositoryType(target.data),
    appRead: identity.appRead,
    botRead: identity.botRead,
    creatorMatchesBot:
      identity.botId === undefined || creators.length === 0
        ? null
        : creators.every((creator) => creator === identity.botId),
    creatorsChecked: creators.length,
    description,
    lag,
    comment,
    writes: session.count(),
  };
  return {
    exitCode: comment.deleted || comment.created === null ? 0 : 1,
    output: JSON.stringify(result, null, 2),
  };
}

/** The real GitHub REST client: one request at a time, with the token in a header only. */
function githubHttp(token: string): Http {
  return async (method, path, body) => {
    const response = await fetch(`${API}${path}`, {
      method,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'User-Agent': 'publication-probe',
        'X-GitHub-Api-Version': '2022-11-28',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, data: text === '' ? null : (JSON.parse(text) as unknown) };
  };
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const controller = new AbortController();
  process.once('SIGINT', () => controller.abort());
  const { exitCode, output } = await probe(process.argv.slice(2), process.env, {
    jobHttp: githubHttp(process.env.GITHUB_TOKEN ?? ''),
    appHttp: githubHttp(process.env.APP_TOKEN ?? ''),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => performance.now(),
    today: () => new Date().toISOString().slice(0, 'YYYY-MM-DD'.length),
    limits: {
      writeIntervalMs: limit('probe.publication.writeIntervalMs'),
      maxWrites: limit('probe.publication.maxWrites'),
      descriptionCeiling: limit('probe.publication.descriptionCeilingChars'),
      lagSamples: limit('probe.publication.lagSamples'),
      lagPollIntervalMs: limit('probe.publication.lagPollIntervalMs'),
      lagMaxWaitMs: limit('probe.publication.lagMaxWaitMs'),
      pageSize: limit('github.pageSize'),
    },
    signal: controller.signal,
  });
  process.stdout.write(`${output}\n`);
  process.exitCode = exitCode;
}
