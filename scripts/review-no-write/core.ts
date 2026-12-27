/**
 * One review of an open Dependabot PR through the production pipeline, publishing nothing. It is
 * wired as src/live.ts wires a live review, without the App token: claims stay in memory, the
 * hand-off goes to the rehearsal sink, and there is no stale-comment step or cancellation signal.
 */
import {
  authenticatedFetch,
  createEventReads,
  createWatchReads,
  researchFetchWithToken,
} from '../../src/adapters.js';
import { preparedSnapshot } from '../../src/analysis/contract.js';
import { analyzeMistralBatch } from '../../src/analysis/mistral.js';
import { JOB_TIMEOUT_ID, runAtJobTimeout } from '../../src/budget.js';
import { detailText } from '../../src/diagnostics.js';
import { GITHUB_API_ORIGIN } from '../../src/evidence/github-quota.js';
import { DURATION_MS } from '../../src/format.js';
import { createRehearsalSink } from '../../src/handoff.js';
import { limit, withRunLimits } from '../../src/limits.js';
import { newestDependabotRun } from '../../src/measurement/demand.js';
import { holdEvent, runReview, type PipelineResult } from '../../src/pipeline.js';
import { createTestClaimStore } from '../../src/review.js';
import { createGithubTransport } from '../../src/runtime.js';
import { createGithubSnapshotReads } from '../../src/snapshot.js';
import { createNoWriteGuard, type Fetch } from './guard.js';

/** A reason the review never started. Its message is fixed text, safe to print. */
export class NotStarted extends Error {}

export type ReviewRequest = Readonly<{
  repository: Readonly<{ owner: string; name: string }>;
  /** The CI workflow's path, as the caller's `ci_workflow` input names it. */
  ciWorkflow: string;
  pullNumber: number;
  readToken: string;
  modelKey: string;
  fetch: Fetch;
  /** Monotonic milliseconds. */
  now: () => number;
  /** Epoch milliseconds. */
  wallNow: () => number;
  say: (line: string) => void;
}>;

/** Read from the first batch sent to the model; null when no batch was sent. */
type Reviewed = Readonly<{
  changes: number;
  units: number;
  /** The default-branch commit the review config was read from, and the limits it sets. */
  configRevision: string;
  configLimits: unknown;
}>;

export type ReviewReport = Readonly<{
  passed: boolean;
  outcome: string;
  /** Why a `complete` outcome did not pass, or which fixed reason another outcome gave. */
  reasons: readonly string[];
  headSha: string;
  seconds: number;
  reviewed: Reviewed | null;
  analysis: unknown;
  gaps: unknown;
  requests: Readonly<Record<string, number>>;
  githubRestRequests: number;
  overWorkflowQuota: boolean;
  refusals: readonly string[];
}>;
export type NoWriteReview = Readonly<{
  report: ReviewReport;
  comment: string | null;
  summary: string | null;
}>;

/** The fixed labels a result carries beyond its outcome; none is provider or error text. */
function outcomeOf(result: PipelineResult): { outcome: string; reasons: string[] } {
  switch (result.kind) {
    case 'handed-off': {
      const detail = result.diagnostics?.detail;
      const labels = [
        result.handoff.stage,
        detail && detailText(detail),
        result.outcome === 'stale' ? result.cause : undefined,
      ];
      return {
        outcome: result.outcome,
        reasons: labels.filter((label): label is string => typeof label === 'string'),
      };
    }
    case 'skipped':
    case 'not-eligible':
      return { outcome: result.kind, reasons: [result.reason] };
    case 'claim-obsolete':
      return { outcome: result.kind, reasons: [result.cause] };
    case 'claim-error':
      return { outcome: result.kind, reasons: [result.error.category] };
    case 'failed':
      return { outcome: result.kind, reasons: [result.stage] };
  }
}

/** Reads the PR's newest completed Dependabot CI run and makes the event GitHub sent for it. */
async function sourceEvent(request: ReviewRequest, read: (path: string) => Promise<any>) {
  const [repo, pull, workflow] = await Promise.all([
    read(''),
    read(`/pulls/${request.pullNumber}`),
    read(`/actions/workflows/${request.ciWorkflow.split('/').at(-1)}`),
  ]);
  if (pull.state !== 'open') throw new NotStarted('the pull request is not open');
  if (workflow.path !== request.ciWorkflow) throw new NotStarted('the CI workflow was not found');
  const { workflow_runs: runs } = await read(
    `/actions/workflows/${workflow.id}/runs?head_sha=${pull.head.sha}&event=pull_request&per_page=${limit('github.pageSize')}`,
  );
  const run = newestDependabotRun<any>(runs.filter((entry: any) => entry.status === 'completed'));
  if (!run) throw new NotStarted('no completed Dependabot CI run exists for the PR head');
  const repository = { id: repo.id as number, ...request.repository };
  return {
    repository,
    headSha: pull.head.sha as string,
    event: holdEvent({
      eventName: 'workflow_run',
      payload: { action: 'completed', workflow_run: run, repository: repo },
      expected: { repository, workflow: { id: workflow.id, path: workflow.path } },
    }),
  };
}

export function reviewWithoutWrites(request: ReviewRequest): Promise<NoWriteReview> {
  // The caller passes no job timeout, so production runs at the register's default.
  return withRunLimits(runAtJobTimeout(limit(JOB_TIMEOUT_ID)), () => review(request));
}

async function review(request: ReviewRequest): Promise<NoWriteReview> {
  const { readToken, modelKey, now, wallNow, say } = request;
  const guard = createNoWriteGuard({ readToken, modelKey, fetch: request.fetch });
  const githubFetch = authenticatedFetch(readToken, guard.fetch);
  const { owner, name } = request.repository;
  const read = async (path: string): Promise<any> => {
    const response = await githubFetch(`${GITHUB_API_ORIGIN}/repos/${owner}/${name}${path}`, {
      headers: { accept: 'application/vnd.github+json' },
    });
    if (!response.ok) throw new NotStarted(`a GitHub read failed with HTTP ${response.status}`);
    return response.json();
  };
  const source = await sourceEvent(request, read).catch((error: unknown) => {
    throw error instanceof NotStarted ? error : new NotStarted('GitHub could not be read');
  });

  let reviewed: Reviewed | null = null;
  let calls = 0;
  const analyze = (async (batch, options) => {
    const snapshot = preparedSnapshot(batch);
    if (snapshot)
      reviewed ??= {
        changes: snapshot.inventory.packet.changes.length,
        units: snapshot.inventory.units.length,
        configRevision: snapshot.inventory.packet.contextRevision.sha,
        configLimits: snapshot.config.config.limits ?? null,
      };
    const call = ++calls;
    const sentAt = now();
    say(`model call ${call} sent`);
    const result = await analyzeMistralBatch(batch, options, { fetch: guard.fetch, now });
    const seconds = Math.round((now() - sentAt) / DURATION_MS.second);
    say(`model call ${call}: ${result.diagnostics.category ?? 'accepted'}, ${seconds} s`);
    return result;
  }) as typeof analyzeMistralBatch;

  const jobStartedAt = now();
  const claims = createTestClaimStore();
  const github = createGithubTransport({
    token: readToken,
    fetch: guard.fetch,
    now,
    startedAt: jobStartedAt,
  });
  const result = await runReview({
    event: source.event,
    repository: source.repository,
    llmApiKey: modelKey,
    eventReads: createEventReads(github, claims),
    watchReads: createWatchReads(github),
    snapshotReads: createGithubSnapshotReads(github),
    claims,
    sink: createRehearsalSink(null)!,
    githubFetch,
    publicFetch: researchFetchWithToken(readToken, guard.fetch),
    model: { now, analyze },
    now,
    jobStartedAt,
    evaluationTime: wallNow(),
    wallNow,
  });

  const { outcome, reasons } = outcomeOf(result);
  const handed = result.kind === 'handed-off' ? result : null;
  const refusals = guard.refusals();
  // `complete` alone is not enough: a PR with nothing to assess completes with no model call, and
  // research absorbs a refused request.
  if (
    outcome === 'complete' &&
    !handed?.diagnostics?.analysisTiming?.callOutcomes.includes('validated')
  )
    reasons.push('no model reply was accepted');
  if (refusals.length > 0) reasons.push('the no-write guard refused a request');
  const rest = guard.githubRestRequests();
  return {
    report: {
      passed: outcome === 'complete' && reasons.length === 0,
      outcome,
      reasons,
      headSha: source.headSha,
      seconds: Math.round((now() - jobStartedAt) / DURATION_MS.second),
      reviewed,
      analysis: handed?.diagnostics?.analysisTiming ?? null,
      gaps: handed?.handoff.gaps ?? [],
      requests: guard.requests(),
      githubRestRequests: rest,
      overWorkflowQuota: rest > limit('github.token.restRequestsPerHour'),
      refusals,
    },
    comment: handed?.body ?? null,
    summary: handed?.summary ?? null,
  };
}
