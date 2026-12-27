/**
 * Reviews one open Dependabot PR of this repository with this checkout's code and the live model,
 * and writes nothing to GitHub (CONTRIBUTING.md, No-write review).
 *
 *   GITHUB_TOKEN=<read token> MISTRAL_API_KEY=<key> npm run review:no-write -- --pr <number>
 *
 * It exits 0 when the run passed, 1 when it ran and did not, and 2 when it never started. Every
 * line it prints is fixed text, a count, or a commit SHA: error text can hold a credential.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { limit } from '../../src/limits.js';
import { NotStarted, reviewWithoutWrites, type NoWriteReview } from './core.js';
import type { Fetch } from './guard.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const REPOSITORY = Object.freeze({ owner: 'andrewpucci', name: 'dependency-update-advisor' });
const CI_WORKFLOW = '.github/workflows/ci.yml';
export const EXIT = Object.freeze({ passed: 0, notPassed: 1, notStarted: 2 });

export type RunDependencies = Readonly<{
  repository: Readonly<{ owner: string; name: string }>;
  fetch: Fetch;
  now: () => number;
  wallNow: () => number;
  /** Runs git in this checkout and returns its output. */
  git: (...args: string[]) => string;
  /** Where `.context/` is. */
  root: string;
  say: (line: string) => void;
}>;

function pullNumberFrom(argv: readonly string[]): number {
  const [flag, value, ...rest] = argv;
  const number = Number(value);
  if (
    flag !== '--pr' ||
    rest.length > 0 ||
    !/^[1-9]\d*$/.test(value ?? '') ||
    !Number.isSafeInteger(number)
  )
    throw new NotStarted('usage: npm run review:no-write -- --pr <number>');
  return number;
}

/** Checked before any request: a malformed value would otherwise fail late, or inside an error. */
function credential(env: Readonly<Record<string, string | undefined>>, name: string): string {
  const value = env[name] ?? '';
  if (!/^[\x21-\x7e]+$/.test(value)) throw new NotStarted(`${name} is missing or malformed`);
  return value;
}

/** The commit under review; the run proves nothing about it when the checkout has other changes. */
function cleanRevision(git: RunDependencies['git']): string {
  let revision: string, changes: string;
  try {
    revision = git('rev-parse', 'HEAD').trim();
    changes = git('status', '--porcelain', '--untracked-files=all');
  } catch {
    throw new NotStarted('git could not read this checkout');
  }
  if (changes.trim() !== '')
    throw new NotStarted('the checkout has uncommitted or untracked files');
  return revision;
}

function printReport({ report }: NoWriteReview, say: (line: string) => void): void {
  const { reviewed } = report;
  const reasons = report.reasons.length > 0 ? ` (${report.reasons.join('; ')})` : '';
  say(`${report.passed ? 'PASSED' : 'NOT PASSED'}: ${report.outcome}${reasons}`);
  say(
    reviewed
      ? `${reviewed.changes} changes in ${reviewed.units} units, ${report.seconds} s; config from ${reviewed.configRevision}`
      : `no batch reached the model, ${report.seconds} s`,
  );
  say(`${report.githubRestRequests} GitHub REST requests`);
  if (report.overWorkflowQuota)
    say(
      `warning: a workflow token may send only ${limit('github.token.restRequestsPerHour')} an hour, so production could be rate limited`,
    );
}

export async function main(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  dependencies: RunDependencies,
): Promise<number> {
  const { say, root, wallNow } = dependencies;
  let save: ((name: string, text: string) => void) | undefined;
  let run: Record<string, unknown> = {};
  const saveReport = (fields: Record<string, unknown>) =>
    save?.('report.json', JSON.stringify({ ...run, ...fields }, null, 2) + '\n');
  try {
    const pullNumber = pullNumberFrom(argv);
    const readToken = credential(env, 'GITHUB_TOKEN');
    const modelKey = credential(env, 'MISTRAL_API_KEY');
    const revision = cleanRevision(dependencies.git);

    const startedAt = new Date(wallNow()).toISOString();
    run = { revision, pullNumber, startedAt };
    const runs = join(root, '.context/no-write-review');
    const directory = join(runs, `${startedAt.replaceAll(/[:.]/g, '-')}-pr-${pullNumber}`);
    try {
      mkdirSync(runs, { recursive: true });
      // Not recursive, so it fails rather than reuse an earlier run's directory.
      mkdirSync(directory);
    } catch {
      throw new NotStarted('a new run directory could not be created');
    }
    save = (name, text) => writeFileSync(join(directory, name), text);
    // Written first, so a run that is interrupted still leaves its record.
    saveReport({ passed: false, outcome: 'unfinished' });
    say(`reviewing PR ${pullNumber} at revision ${revision}; nothing is written to GitHub`);

    const review = await reviewWithoutWrites({
      repository: dependencies.repository,
      ciWorkflow: CI_WORKFLOW,
      pullNumber,
      readToken,
      modelKey,
      fetch: dependencies.fetch,
      now: dependencies.now,
      wallNow,
      say,
    });
    saveReport(review.report);
    if (review.comment !== null) save('comment.md', review.comment);
    if (review.summary !== null) save('summary.md', review.summary);
    printReport(review, say);
    say(`saved in ${relative(root, directory)}`);
    return review.report.passed ? EXIT.passed : EXIT.notPassed;
  } catch (error) {
    const started = !(error instanceof NotStarted);
    const reason = started ? 'the run stopped on an unexpected error' : error.message;
    saveReport({ passed: false, outcome: started ? 'error' : 'not-started', reasons: [reason] });
    say(`${started ? 'NOT PASSED' : 'NOT STARTED'}: ${reason}`);
    return started ? EXIT.notPassed : EXIT.notStarted;
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.exitCode = await main(process.argv.slice(2), process.env, {
    repository: REPOSITORY,
    fetch: (url, init) => fetch(url, init),
    now: () => performance.now(),
    wallNow: Date.now,
    git: (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }),
    root: ROOT,
    say: (line) => process.stdout.write(`${line}\n`),
  });
