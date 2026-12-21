/**
 * The response-size probe's runner (G1 Task 3, #564; committed with Task 10, #571). It measures the
 * decoded bytes of the responses limit:freshness.watch.maxResponseBytes and
 * limit:publication.commentList.maxResponseBytes bound, in a test repository the user chooses:
 *
 *   npm run probe:response-size -- corpus --class <name> --field body|message
 *
 *   GITHUB_TOKEN=<job token> APP_TOKEN=<app token> \
 *     npm run probe:response-size -- measure --repo <owner/name> --pull <n> [--pull <n> ...] \
 *       [--issue <n>]
 *
 * `corpus` prints one text and makes no request. The corpus is prepared by hand from a clone of
 * the test repository: for each class, an empty commit whose message is the class's `message`
 * text, on a branch of its own, pushed so a workflow run starts on it, and a PR from that branch
 * whose body is the class's `body` text.
 *
 * `measure` reads each PR, the newest workflow run on its head, and the compare from its base to
 * its head with the job token, as src/runtime.ts reads them. With --issue, on an issue with no
 * comments, it creates one comment per class at limit:github.comment.maxBodyBytes with the App
 * token, lists it with per_page=1, and deletes it. It never writes to this repository, and prints
 * decoded byte counts only: no repository name, number, ID, token, or response text.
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
const core = await load<typeof Core>('scripts/probe-response-size/core.ts');
const { HTTP_STATUS } = await load<typeof Format>('src/format.ts');
const { limit } = await load<typeof Limits>('src/limits.ts');

/** This repository: the probe never writes here. */
const THIS_REPOSITORY = 'andrewpucci/dependency-update-advisor';
const API = 'https://api.github.com';

export type Method = 'GET' | 'POST' | 'DELETE';
/** One request; `body` is the response body as received, after any content decoding. */
export type Http = (
  method: Method,
  path: string,
  body?: Record<string, string>,
) => Promise<{ status: number; body: Uint8Array }>;

export type ProbeLimits = { fieldChars: number; commentMaxBytes: number; writeIntervalMs: number };

export type ProbeDeps = {
  /** Sends the job's `github-token`. */
  jobHttp: Http;
  /** Sends the App installation token. */
  appHttp: Http;
  sleep: (ms: number) => Promise<void>;
  limits: ProbeLimits;
};

type CorpusArgs = { command: 'corpus'; entry: Core.CharacterClass; field: 'body' | 'message' };
type MeasureArgs = { command: 'measure'; repo: string; pulls: number[]; issue?: number };

const positive = (text: string | undefined): number | undefined => {
  const value = Number(text);
  return Number.isSafeInteger(value) && value >= 1 ? value : undefined;
};

export function parseArgs(argv: readonly string[]): CorpusArgs | MeasureArgs | { error: string } {
  const [command, ...rest] = argv;
  const value = (flag: string) => {
    const index = rest.indexOf(flag);
    return index === -1 ? undefined : rest[index + 1];
  };
  if (command === 'corpus') {
    const entry = core.classNamed(value('--class') ?? '');
    const field = value('--field');
    if (!entry)
      return {
        error: `needs --class <${core.CHARACTER_CLASSES.map(({ name }) => name).join('|')}>`,
      };
    if (field !== 'body' && field !== 'message') return { error: 'needs --field body|message' };
    return { command, entry, field };
  }
  if (command !== 'measure') return { error: 'needs corpus or measure' };
  const repo = value('--repo');
  if (repo === undefined || !/^[\w.-]+\/[\w.-]+$/.test(repo))
    return { error: 'needs --repo <owner/name>' };
  const pulls = rest.flatMap((flag, index) => (flag === '--pull' ? [rest[index + 1]] : []));
  const numbers = pulls.map(positive);
  if (numbers.length === 0 || numbers.some((number) => number === undefined))
    return { error: 'needs --pull <number> for each PR' };
  const issueFlag = value('--issue');
  const issue = positive(issueFlag);
  if (issueFlag !== undefined && issue === undefined) return { error: 'needs --issue <number>' };
  return {
    command,
    repo,
    pulls: numbers as number[],
    ...(issue === undefined ? {} : { issue }),
  };
}

type Answer = { status: number; body: Uint8Array } | { error: string };

const answerOf = async (send: () => Promise<{ status: number; body: Uint8Array }>) => {
  try {
    return (await send()) as Answer;
  } catch (error) {
    return { error: error instanceof Error ? error.name : 'network error' } as Answer;
  }
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

/** A successful answer's decoded byte count and parsed body. */
function measured(answer: Answer, status: number = HTTP_STATUS.ok) {
  if ('error' in answer || answer.status !== status) return undefined;
  let data: unknown;
  try {
    data = JSON.parse(new TextDecoder().decode(answer.body)) as unknown;
  } catch {
    data = undefined;
  }
  return { bytes: answer.body.byteLength, data };
}

const shaOf = (value: unknown): string | undefined =>
  isRecord(value) && typeof value.sha === 'string' && /^[0-9a-f]{40}$/i.test(value.sha)
    ? value.sha
    : undefined;

/** The three freshness reads for one PR, each counted in decoded bytes. */
async function readPull(repo: string, number: number, label: string, deps: ProbeDeps) {
  const get = (path: string) => answerOf(() => deps.jobHttp('GET', `/repos/${repo}${path}`));
  const pull = measured(await get(`/pulls/${number}`));
  const pullData = isRecord(pull?.data) ? pull.data : {};
  const head = shaOf(pullData.head);
  const base = shaOf(pullData.base);
  const samples: Core.Sample[] = [{ read: 'pull', label, bytes: pull?.bytes ?? null }];
  if (head === undefined || base === undefined)
    return [
      ...samples,
      { read: 'run', label, bytes: null },
      { read: 'compare', label, bytes: null },
    ] satisfies Core.Sample[];
  const runs = measured(await get(`/actions/runs?head_sha=${head}&per_page=1`));
  const list = isRecord(runs?.data) ? runs.data.workflow_runs : undefined;
  const id = Array.isArray(list) && isRecord(list[0]) ? list[0].id : undefined;
  const run = typeof id === 'number' ? measured(await get(`/actions/runs/${id}`)) : undefined;
  const compare = measured(await get(`/compare/${base}...${head}`));
  return [
    ...samples,
    { read: 'run', label, bytes: run?.bytes ?? null },
    { read: 'compare', label, bytes: compare?.bytes ?? null },
  ] satisfies Core.Sample[];
}

type CommentResult = { class: string; bytes: number | null; deleted: boolean | null };

/**
 * One maximum comment per class, each alone on the issue, so the first page at `per_page=1` is that
 * comment: created, listed, then deleted whatever the list read did.
 */
async function commentPhase(
  repo: string,
  issue: number,
  deps: ProbeDeps,
): Promise<CommentResult[] | { refusal: string }> {
  const list = `/repos/${repo}/issues/${issue}/comments?per_page=1&page=1`;
  const empty = measured(await answerOf(() => deps.appHttp('GET', list)));
  if (!Array.isArray(empty?.data) || empty.data.length !== 0)
    return { refusal: 'needs an issue with no comments' };
  let writes = 0;
  const write = async (method: Method, path: string, body?: Record<string, string>) => {
    if (writes++ > 0) await deps.sleep(deps.limits.writeIntervalMs);
    return answerOf(() => deps.appHttp(method, path, body));
  };
  const results: CommentResult[] = [];
  for (const entry of core.CHARACTER_CLASSES) {
    const created = measured(
      await write('POST', `/repos/${repo}/issues/${issue}/comments`, {
        body: core.commentBody(entry, deps.limits.commentMaxBytes),
      }),
      HTTP_STATUS.created,
    );
    const id = isRecord(created?.data) ? created.data.id : undefined;
    if (typeof id !== 'number') {
      results.push({ class: entry.name, bytes: null, deleted: null });
      continue;
    }
    let bytes: number | null = null;
    try {
      bytes = measured(await answerOf(() => deps.appHttp('GET', list)))?.bytes ?? null;
    } finally {
      const removed = await write('DELETE', `/repos/${repo}/issues/comments/${id}`);
      results.push({
        class: entry.name,
        bytes,
        deleted:
          'status' in removed &&
          removed.status >= HTTP_STATUS.successMin &&
          removed.status <= HTTP_STATUS.successMax,
      });
    }
  }
  return results;
}

/** Refuses this repository before any write. */
async function checkTarget(repo: string, deps: ProbeDeps): Promise<string | undefined> {
  const repository = measured(await answerOf(() => deps.jobHttp('GET', `/repos/${repo}`)));
  const name = isRecord(repository?.data) ? repository.data.full_name : undefined;
  if (typeof name !== 'string') return 'could not read the repository';
  if (name.toLowerCase() === THIS_REPOSITORY) return 'refuses to write to this repository';
  return undefined;
}

export async function probe(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  deps: ProbeDeps,
): Promise<{ exitCode: number; output: string }> {
  const args = parseArgs(argv);
  if ('error' in args) return { exitCode: 1, output: `probe:response-size ${args.error}` };
  if (args.command === 'corpus') {
    const { fieldChars } = deps.limits;
    const text =
      args.field === 'body'
        ? core.fieldText(args.entry, fieldChars)
        : core.commitMessage(args.entry, fieldChars);
    return { exitCode: 0, output: text };
  }
  if (!env.GITHUB_TOKEN || (args.issue !== undefined && !env.APP_TOKEN))
    return {
      exitCode: 1,
      output: 'probe:response-size needs GITHUB_TOKEN, and APP_TOKEN with --issue',
    };
  if (args.issue !== undefined) {
    const refusal = await checkTarget(args.repo, deps);
    if (refusal !== undefined) return { exitCode: 1, output: `probe:response-size ${refusal}` };
  }
  const reads: Core.Sample[] = [];
  for (const [index, number] of args.pulls.entries())
    reads.push(...(await readPull(args.repo, number, `pull ${index + 1}`, deps)));
  const comments =
    args.issue === undefined ? null : await commentPhase(args.repo, args.issue, deps);
  if (comments !== null && 'refusal' in comments)
    return { exitCode: 1, output: `probe:response-size ${comments.refusal}` };
  const pages: Core.Sample[] = (comments ?? []).map((result) => ({
    read: 'comment page',
    label: result.class,
    bytes: result.bytes,
  }));
  const result = {
    reads,
    comments,
    largestRead: core.largest(reads),
    largestCommentPage: core.largest(pages),
  };
  const leftBehind = (comments ?? []).some((entry) => entry.deleted === false);
  return { exitCode: leftBehind ? 1 : 0, output: JSON.stringify(result, null, 2) };
}

/** The real GitHub REST client: one request at a time, with the token in a header only. */
function githubHttp(token: string): Http {
  return async (method, path, body) => {
    const response = await fetch(`${API}${path}`, {
      method,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'User-Agent': 'response-size-probe',
        'X-GitHub-Api-Version': '2022-11-28',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    // fetch has already undone any content encoding, so these are the decoded bytes.
    return { status: response.status, body: new Uint8Array(await response.arrayBuffer()) };
  };
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { exitCode, output } = await probe(process.argv.slice(2), process.env, {
    jobHttp: githubHttp(process.env.GITHUB_TOKEN ?? ''),
    appHttp: githubHttp(process.env.APP_TOKEN ?? ''),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    limits: {
      fieldChars: limit('probe.responseSize.fieldChars'),
      commentMaxBytes: limit('github.comment.maxBodyBytes'),
      writeIntervalMs: limit('probe.responseSize.writeIntervalMs'),
    },
  });
  // A corpus text goes out exactly, so a body piped to a file stays at the field length.
  process.stdout.write(process.argv[2] === 'corpus' && exitCode === 0 ? output : `${output}\n`);
  process.exitCode = exitCode;
}
