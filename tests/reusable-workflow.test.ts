import { readFileSync } from 'node:fs';
import { expect, test } from 'vite-plus/test';
import { isScalar, parseDocument, visit } from 'yaml';
import { limit, limitEntry } from '../src/limits.js';

const workflowPath = new URL('../.github/workflows/dependabot-review.yml', import.meta.url);

function parseWorkflow() {
  return parseDocument(readFileSync(workflowPath, 'utf8'), { uniqueKeys: true });
}

type LocatedText = { path: string; value: string };

function stringsIn(value: unknown, path: string[] = []): LocatedText[] {
  if (typeof value === 'string') return [{ path: path.join('.'), value }];
  if (Array.isArray(value))
    return value.flatMap((entry, index) => stringsIn(entry, [...path, String(index)]));
  if (value && typeof value === 'object') {
    return Object.entries(value).flatMap(([key, entry]) => [
      { path: [...path, '<key>'].join('.'), value: key },
      ...stringsIn(entry, [...path, key]),
    ]);
  }
  return [];
}

function expressionsIn(value: unknown): LocatedText[] {
  return stringsIn(value).flatMap(({ path, value: text }) =>
    [...text.matchAll(/\$\{\{\s*([^}]+?)\s*\}\}/g)].map((match) => ({
      path,
      value: match[1]!,
    })),
  );
}

function keysNamed(value: unknown, name: string): string[] {
  if (Array.isArray(value)) return value.flatMap((entry) => keysNamed(entry, name));
  if (value && typeof value === 'object') {
    return Object.entries(value).flatMap(([key, entry]) => [
      ...(key === name ? [key] : []),
      ...keysNamed(entry, name),
    ]);
  }
  return [];
}

test('R1 trigger permits only workflow_call', () => {
  const workflow = parseWorkflow().toJS() as { on: unknown };
  expect(workflow.on).toEqual({ workflow_call: expect.any(Object) });
});

const JOB_TIMEOUT = 'workflow.dependabotReview.review.timeoutMinutes';
const JOB_TIMEOUT_INPUT = '${{ inputs.job_timeout_minutes }}';
/**
 * G1 requirement 1: one group per consumer repository and PR, or per source run when the event has
 * no PR association. A later run waits in the queue instead of replacing a pending one.
 */
const CONCURRENCY = {
  group:
    'dependabot-review-${{ github.repository_id }}-${{ github.event.workflow_run.pull_requests[0].number || github.event.workflow_run.id }}',
  'cancel-in-progress': false,
  queue: 'max',
};
const JOB_TIMEOUT_DESCRIPTION =
  'Minutes before GitHub cancels the review job; the review gets this less the app-token step.';

test('R2 names exactly the required secrets and two inputs', () => {
  const workflow = parseWorkflow().toJS() as {
    on: { workflow_call: { inputs: unknown; secrets: unknown } };
  };
  // The job timeout input is optional: a caller that leaves it unset gets the register default
  // (SPEC-limit-register, Job Timeout Input Amendment J1, #385).
  expect(workflow.on.workflow_call.inputs).toEqual({
    ci_workflow: {
      description: 'Repository-relative file path of the intended CI workflow.',
      type: 'string',
      required: true,
    },
    job_timeout_minutes: {
      description: JOB_TIMEOUT_DESCRIPTION,
      type: 'number',
      required: false,
      default: limit(JOB_TIMEOUT),
    },
  });
  expect(workflow.on.workflow_call.secrets).toEqual({
    llm_api_key: { required: true },
    review_app_client_id: { required: true },
    review_app_private_key: { required: true },
  });
});

test('R3 grants only minimum workflow permissions', () => {
  const workflow = parseWorkflow().toJS() as {
    jobs: { review: { permissions?: unknown; steps: Array<{ permissions?: unknown }> } };
    permissions: unknown;
  };
  expect(workflow.permissions).toEqual({
    actions: 'read',
    contents: 'read',
    'pull-requests': 'read',
  });
  expect(workflow.jobs.review.permissions).toBeUndefined();
  for (const step of workflow.jobs.review.steps) expect(step.permissions).toBeUndefined();
});

test('R4 resolves the reviewer action from the called commit', () => {
  const workflow = parseWorkflow().toJS() as {
    jobs: { review: { steps: Array<{ uses?: unknown }> } };
  };
  expect(workflow.jobs.review.steps[1]?.uses).toBe('$/.github/actions/dependabot-review');
});

test('R5 uses the exact privileged review job shape', () => {
  expect(parseWorkflow().toJS()).toEqual({
    name: 'Dependabot review',
    on: {
      workflow_call: {
        inputs: {
          ci_workflow: {
            description: 'Repository-relative file path of the intended CI workflow.',
            type: 'string',
            required: true,
          },
          job_timeout_minutes: {
            description: JOB_TIMEOUT_DESCRIPTION,
            type: 'number',
            required: false,
            default: limit(JOB_TIMEOUT),
          },
        },
        secrets: {
          llm_api_key: { required: true },
          review_app_client_id: { required: true },
          review_app_private_key: { required: true },
        },
      },
    },
    permissions: {
      actions: 'read',
      contents: 'read',
      'pull-requests': 'read',
    },
    jobs: {
      review: {
        name: 'Dependabot review',
        'runs-on': 'ubuntu-latest',
        'timeout-minutes': JOB_TIMEOUT_INPUT,
        concurrency: CONCURRENCY,
        steps: [
          {
            id: 'app-token',
            // Any full commit SHA, so a routine update needs no edit here (requirement 5).
            uses: expect.stringMatching(/^actions\/create-github-app-token@[0-9a-f]{40}$/),
            'timeout-minutes': 3,
            with: {
              'client-id': '${{ secrets.review_app_client_id }}',
              'private-key': '${{ secrets.review_app_private_key }}',
              'permission-issues': 'write',
              'permission-pull-requests': 'write',
              'permission-statuses': 'write',
            },
          },
          {
            uses: '$/.github/actions/dependabot-review',
            'timeout-minutes': JOB_TIMEOUT_INPUT,
            with: {
              'github-token': '${{ github.token }}',
              'app-token': '${{ steps.app-token.outputs.token }}',
              'app-slug': '${{ steps.app-token.outputs.app-slug }}',
              'llm-api-key': '${{ secrets.llm_api_key }}',
              'ci-workflow': '${{ inputs.ci_workflow }}',
              'job-timeout-minutes': JOB_TIMEOUT_INPUT,
            },
          },
        ],
      },
    },
  });
});

test('R10 bounds execution, serializes each PR in one waiting queue, and ignores no failure', () => {
  const workflow = parseWorkflow().toJS() as {
    concurrency?: unknown;
    jobs: {
      review: {
        concurrency?: unknown;
        'continue-on-error'?: unknown;
        'timeout-minutes'?: unknown;
        steps: Array<{
          concurrency?: unknown;
          'continue-on-error'?: unknown;
          'timeout-minutes'?: unknown;
        }>;
      };
    };
  };
  const review = workflow.jobs.review;
  // The job timeout input sets the job's and the review step's timeouts (SPEC-limit-register, Job
  // Timeout Input Amendment J1, #385); the app-token step carries one derived from its requests
  // at the GitHub request timeout, and the review gets the job timeout less it.
  const appToken = limit('workflow.dependabotReview.review.steps.0.timeoutMinutes');
  expect(review['timeout-minutes']).toBe(JOB_TIMEOUT_INPUT);
  expect(review.steps[1]['timeout-minutes']).toBe(JOB_TIMEOUT_INPUT);
  expect(review.steps[0]['timeout-minutes']).toBe(appToken);
  expect(appToken).toBe(
    Math.ceil(
      (limit('appToken.maxRequests') * limit('github.requestTimeoutMs') +
        limit('appToken.retryWaitMs')) /
        60_000,
    ),
  );
  expect(appToken).toBe(3);
  expect(limitEntry(JOB_TIMEOUT).configurable).toEqual({
    setting: 'inputs.job_timeout_minutes',
    default: 21,
    tradeoff: expect.any(String),
    maximum: 'job.timeoutMaxMinutes',
    minimum: 'job.timeoutMinMinutes',
  });
  expect(limit('workflow.dependabotReview.review.steps.1.timeoutMinutes')).toBe(limit(JOB_TIMEOUT));
  expect(limit('job.budget')).toBe((limit(JOB_TIMEOUT) - appToken) * 60_000);
  expect(limit('job.budget')).toBe(1_080_000);
  // Only the job holds a group: at workflow level it would key the caller's whole run, and at step
  // level it would leave the claim's read-then-write unserialized.
  expect(workflow.concurrency).toBeUndefined();
  expect(review.concurrency).toEqual(CONCURRENCY);
  expect(review['continue-on-error']).toBeUndefined();
  for (const step of review.steps) {
    expect(step.concurrency).toBeUndefined();
    expect(step['continue-on-error']).toBeUndefined();
  }
});

test('R6 pins the GitHub App-token action with a version comment', () => {
  const workflow = readFileSync(workflowPath, 'utf8');
  expect(workflow).toMatch(
    /^        uses: actions\/create-github-app-token@[0-9a-f]{40} # v\d+(?:\.\d+)*$/m,
  );
});

test('R7 scopes every named secret to its one allowed action input', () => {
  const workflow = parseWorkflow().toJS();
  expect(keysNamed(workflow, 'env')).toEqual([]);
  expect(stringsIn(workflow).filter(({ value }) => /secrets(?:\.|\[)/.test(value))).toEqual([
    {
      path: 'jobs.review.steps.0.with.client-id',
      value: '${{ secrets.review_app_client_id }}',
    },
    {
      path: 'jobs.review.steps.0.with.private-key',
      value: '${{ secrets.review_app_private_key }}',
    },
    {
      path: 'jobs.review.steps.1.with.llm-api-key',
      value: '${{ secrets.llm_api_key }}',
    },
  ]);
});

test('R8 mints the App token with exactly its three required permissions', () => {
  const workflow = parseWorkflow().toJS() as {
    jobs: { review: { steps: Array<{ with?: unknown }> } };
  };
  expect(workflow.jobs.review.steps[0]?.with).toEqual({
    'client-id': '${{ secrets.review_app_client_id }}',
    'private-key': '${{ secrets.review_app_private_key }}',
    'permission-issues': 'write',
    'permission-pull-requests': 'write',
    'permission-statuses': 'write',
  });
});

test('R9 permits only the declared expressions and no if key', () => {
  const workflow = parseWorkflow().toJS();
  expect(expressionsIn(workflow)).toEqual([
    { path: 'jobs.review.timeout-minutes', value: 'inputs.job_timeout_minutes' },
    { path: 'jobs.review.concurrency.group', value: 'github.repository_id' },
    {
      path: 'jobs.review.concurrency.group',
      value: 'github.event.workflow_run.pull_requests[0].number || github.event.workflow_run.id',
    },
    { path: 'jobs.review.steps.0.with.client-id', value: 'secrets.review_app_client_id' },
    { path: 'jobs.review.steps.0.with.private-key', value: 'secrets.review_app_private_key' },
    { path: 'jobs.review.steps.1.timeout-minutes', value: 'inputs.job_timeout_minutes' },
    { path: 'jobs.review.steps.1.with.github-token', value: 'github.token' },
    { path: 'jobs.review.steps.1.with.app-token', value: 'steps.app-token.outputs.token' },
    { path: 'jobs.review.steps.1.with.app-slug', value: 'steps.app-token.outputs.app-slug' },
    { path: 'jobs.review.steps.1.with.llm-api-key', value: 'secrets.llm_api_key' },
    { path: 'jobs.review.steps.1.with.ci-workflow', value: 'inputs.ci_workflow' },
    { path: 'jobs.review.steps.1.with.job-timeout-minutes', value: 'inputs.job_timeout_minutes' },
  ]);
  expect(keysNamed(workflow, 'if')).toEqual([]);
});

test('R13 rejects malformed, duplicate, aliased, and merged YAML', () => {
  const document = parseWorkflow();
  const anchors: unknown[] = [];
  const aliases: unknown[] = [];
  const mergeKeys: unknown[] = [];
  visit(document, {
    Alias: (_key, node) => void aliases.push(node),
    Node: (_key, node) => {
      if ('anchor' in node && node.anchor) anchors.push(node);
    },
    Pair: (_key, pair) => {
      if (isScalar(pair.key) && pair.key.value === '<<') mergeKeys.push(pair);
    },
  });
  expect(document.errors).toEqual([]);
  expect(anchors).toEqual([]);
  expect(aliases).toEqual([]);
  expect(mergeKeys).toEqual([]);
});
