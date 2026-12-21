import { expect, test } from 'vite-plus/test';
import { publicationLimits } from './budget.js';
import type { ReviewBinding, ReviewIdentity } from './event.js';
import type { PipelineHandoff } from './pipeline.js';
import { limit } from './limits.js';
import { createPublicationTransport } from './publication-transport.js';
import {
  attemptFailure,
  publishReview,
  type PublicationRequest,
  type PublisherDependencies,
} from './publication.js';
import { createTestClaimStore, type OwnedClaim } from './review.js';
import type { StatusRequest } from './status.js';

const HEAD = 'a'.repeat(40);
const NEXT = 'c'.repeat(40);
const BASE = 'b'.repeat(40);
const MARKER = '<!-- dependabot-intelligent-review -->';
const PUBLISHER = { appId: 801, botUserId: 802 };
const ISSUE_URL = 'https://api.github.com/repos/example/consumer/issues/42';
const BODY = `${MARKER}\n<!-- reviewed-head: ${HEAD} -->\n## Synthetic review\n`;
const REVIEWER = { runId: 501, runAttempt: 2 };
const REPOSITORY = { id: 101, owner: 'example', name: 'consumer' };
const IDENTITY: ReviewIdentity = [101, 301, 401, 1, 42, HEAD];
const BINDING: ReviewBinding = {
  repository: REPOSITORY,
  workflow: { id: 301, path: '.github/workflows/ci.yml' },
  runId: 401,
  runAttempt: 1,
  pullNumber: 42,
  headRepository: REPOSITORY,
  headSha: HEAD,
  baseRef: 'main',
  baseSha: BASE,
  mergeBaseSha: BASE,
  actorId: 201,
  conclusion: 'success',
  identity: IDENTITY,
};
const PENDING = { headSha: HEAD, state: 'pending', context: 'dependabot-review', statusId: 600 };

type FakeOptions = {
  /** The head the PR read reports once the comment write has been sent. */
  headAfterComment?: string;
  comment?: 'ok' | 'reject' | 'throw' | 'wrong-body';
  existing?: { id: number; body: string; reread?: string };
  listing?: 'ok' | 'failed';
  /** Requests already spent from publication's share when publication starts. */
  spentRequests?: number;
  /** Requests the share spends when the comment write is sent, beyond the write itself. */
  spendOnComment?: number;
  /** Runs when the comment write is sent, before it is answered. */
  onComment?: () => Promise<void>;
};

function fakePublication(options: FakeOptions = {}) {
  const log: string[] = [];
  const statuses: StatusRequest[] = [];
  let commentSent = false;
  const used = { requests: options.spentRequests ?? 0, bytes: 0 };
  const repo = { id: 101, full_name: 'example/consumer' };
  const actor = { id: 201, login: 'dependabot[bot]', type: 'Bot' };
  const headNow = () => (commentSent && options.headAfterComment) || HEAD;
  const run = {
    id: 401,
    workflow_id: 301,
    run_attempt: 1,
    event: 'pull_request',
    status: 'completed',
    conclusion: 'success',
    head_sha: HEAD,
    run_started_at: '2026-12-20T10:00:00Z',
    actor,
    repository: repo,
    head_repository: repo,
    pull_requests: [
      {
        number: 42,
        base: { repo: { id: 101, name: 'consumer' } },
        head: { sha: HEAD, repo: { id: 101, name: 'consumer' } },
      },
    ],
  };
  const comment = (id: number, body: string) => ({
    id,
    body,
    user: { id: PUBLISHER.botUserId, type: 'Bot' },
    performed_via_github_app: { id: PUBLISHER.appId },
    issue_url: ISSUE_URL,
  });
  const spend = <T>(name: string, value: T): T => {
    used.requests += 1;
    log.push(name);
    return value;
  };
  const transport: PublisherDependencies['transport'] = {
    freshnessReads: {
      readRun: async () => spend('run', run),
      readPullRequest: async () =>
        spend('pr', {
          number: 42,
          state: 'open',
          merged: false,
          user: actor,
          base: { ref: 'main', sha: BASE, repo },
          head: { sha: headNow(), repo },
        }),
      readComparison: async () =>
        spend('compare', { base_commit: { sha: BASE }, merge_base_commit: { sha: BASE } }),
    },
    listComments: async () =>
      spend(
        'list comments',
        options.listing === 'failed'
          ? { complete: false as const, reason: 'budget' as const }
          : {
              status: 200 as const,
              complete: true as const,
              data: options.existing ? [comment(options.existing.id, options.existing.body)] : [],
            },
      ),
    readComment: async () =>
      spend('read comment', {
        status: 200,
        data: comment(
          options.existing?.id ?? 0,
          options.existing?.reread ?? options.existing?.body ?? '',
        ),
      }),
    createComment: async (request) => {
      commentSent = true;
      await options.onComment?.();
      used.requests += options.spendOnComment ?? 0;
      spend('create comment', undefined);
      if (options.comment === 'throw') throw new Error('transport');
      if (options.comment === 'reject') return { status: 422, data: {} };
      const body = options.comment === 'wrong-body' ? `${request.body}x` : request.body;
      return { status: 201, data: comment(901, body) };
    },
    updateComment: async (request) => {
      commentSent = true;
      spend('update comment', undefined);
      return { status: 200, data: comment(request.commentId, request.body) };
    },
    createStatus: async (request) => {
      statuses.push(request);
      spend(`create ${request.state}`, undefined);
      return {
        status: 201,
        data: {
          id: 700 + statuses.length,
          state: request.state,
          context: request.context,
          target_url: request.target_url,
          description: request.description,
        },
      };
    },
    exhausted: () =>
      used.requests >= publicationLimits().maxRequests ||
      used.bytes >= publicationLimits().maxTotalBytes,
  };
  return { transport, log, statuses };
}

/** A hand-off as the pipeline gives it, reduced to what the publisher reads. */
function handoffOf(
  outcome: string,
  status: 'success' | 'failure' | 'none',
  comment: 'eligible' | 'none',
  extra: Partial<{ body: string | null; summary: string; preConfig: object }> = {},
): PipelineHandoff {
  return {
    kind: 'handed-off',
    outcome,
    handoff: { status, comment },
    body: extra.body === undefined ? (comment === 'eligible' ? BODY : null) : extra.body,
    recorded: true,
    ...(extra.summary === undefined ? {} : { summary: extra.summary }),
    ...(extra.preConfig === undefined ? {} : { preConfig: extra.preConfig }),
  } as unknown as PipelineHandoff;
}

async function publication(
  handoff: PipelineHandoff,
  options: FakeOptions | ((claims: ReturnType<typeof createTestClaimStore>) => FakeOptions) = {},
  writeStepSummary: PublisherDependencies['writeStepSummary'] = async () => undefined,
) {
  const claims = createTestClaimStore();
  const fake = fakePublication(typeof options === 'function' ? options(claims) : options);
  const claim = (await claims.claim(BINDING, REVIEWER)) as OwnedClaim;
  expect(claim.kind).toBe('owned');
  const request: PublicationRequest = {
    binding: BINDING,
    reviewer: REVIEWER,
    claim,
    publisher: PUBLISHER,
    pending: PENDING as PublicationRequest['pending'],
    handoff,
  };
  const result = await publishReview(request, {
    transport: fake.transport,
    claims,
    writeStepSummary,
  });
  return { ...fake, result, claims, claim };
}

const COMPLETE = () => handoffOf('complete', 'success', 'eligible');

test('writes the comment, then success, one write each, for a complete owned run', async () => {
  const { result, log, statuses, claims, claim } = await publication(COMPLETE());
  expect(log.filter((entry) => entry.startsWith('create'))).toEqual([
    'create comment',
    'create success',
  ]);
  expect(log.indexOf('create comment')).toBeLessThan(log.indexOf('create success'));
  expect(statuses.map((status) => status.description)).toEqual([
    'Review completed (CI run 401, attempt 1)',
  ]);
  expect(result).toMatchObject({
    comment: { kind: 'recorded', mutation: 'confirmed' },
    summary: null,
    status: { kind: 'published', receipt: { state: 'success' } },
    shareExhausted: false,
  });
  await expect(claims.read(claim)).resolves.toMatchObject({ kind: 'completed' });
});

test.each([
  ['invalid-config', 'failure', 'none'],
  ['model-unavailable', 'failure', 'none'],
  ['internal-failure', 'failure', 'none'],
] as const)('writes failure and no comment for %s', async (outcome, status, comment) => {
  const { result, log, statuses } = await publication(handoffOf(outcome, status, comment));
  expect(log).not.toContain('list comments');
  expect(log.filter((entry) => entry.startsWith('create'))).toEqual(['create failure']);
  expect(statuses[0]?.description).toBe('Review unavailable or incomplete (CI run 401, attempt 1)');
  expect(result).toMatchObject({ comment: null, status: { kind: 'published' } });
});

test('writes the comment and failure for incomplete evidence', async () => {
  const { result, log } = await publication(
    handoffOf('incomplete-evidence', 'failure', 'eligible'),
  );
  expect(log.filter((entry) => entry.startsWith('create'))).toEqual([
    'create comment',
    'create failure',
  ]);
  expect(result).toMatchObject({ comment: { kind: 'recorded' }, status: { kind: 'published' } });
});

test('writes nothing for a stale hand-off', async () => {
  const { result, log } = await publication(handoffOf('stale', 'none', 'none'));
  expect(log).toEqual([]);
  expect(result).toEqual({ comment: null, summary: null, status: null, shareExhausted: false });
});

test.each([
  [
    'a reread mismatch',
    { existing: { id: 901, body: BODY.replace('Synthetic', 'Old'), reread: 'x' } },
  ],
  ['a write rejected', { comment: 'reject' }],
  ['a write that throws', { comment: 'throw' }],
  ['an acknowledgement for another body', { comment: 'wrong-body' }],
  ['a listing that failed', { listing: 'failed' }],
] as const)('sends no success after an unconfirmed comment: %s', async (_name, options) => {
  const { result, log } = await publication(COMPLETE(), options as FakeOptions);
  expect(log).not.toContain('create success');
  expect(log.filter((entry) => entry.startsWith('create ')).at(-1)).toBe('create failure');
  expect(result.comment?.kind).toBe('error');
});

test('sends no status at all once a post-write check finds the head moved', async () => {
  const { result, log, claims, claim } = await publication(COMPLETE(), { headAfterComment: NEXT });
  expect(log).toContain('create comment');
  expect(log.filter((entry) => entry.startsWith('create ')).length).toBe(1);
  expect(result).toMatchObject({
    comment: { kind: 'obsolete', cause: 'head-moved', mutation: 'confirmed' },
    status: null,
  });
  await expect(claims.read(claim)).resolves.toMatchObject({ kind: 'lost' });
});

test('writes a digest body, then its full review to the step summary, then success', async () => {
  const order: string[] = [];
  const fake = await publication(
    handoffOf('complete', 'success', 'eligible', { summary: 'full review' }),
    {},
    async (text) => {
      order.push(`summary ${text}`);
    },
  );
  expect(order).toEqual(['summary full review']);
  expect(fake.result).toMatchObject({
    summary: 'written',
    status: { kind: 'published', receipt: { state: 'success' } },
  });
});

test('a failed step-summary write makes the status failure, never success', async () => {
  const { result, log } = await publication(
    handoffOf('complete', 'success', 'eligible', { summary: 'full review' }),
    {},
    async () => {
      throw new Error('disk full');
    },
  );
  expect(log).not.toContain('create success');
  expect(result).toMatchObject({
    comment: { kind: 'recorded' },
    summary: 'failed',
    status: { kind: 'published', receipt: { state: 'failure' } },
  });
});

test('a step summary over its limit is not written, and the status is failure', async () => {
  // At the limit it is written; one byte over, the write is never called (G1 Testing Strategy).
  const max = limit('github.stepSummary.maxBytes');
  const written: number[] = [];
  const write = async (text: string) => {
    written.push(Buffer.byteLength(text));
  };
  const atLimit = await publication(
    handoffOf('complete', 'success', 'eligible', { summary: 'x'.repeat(max) }),
    {},
    write,
  );
  expect(atLimit.result).toMatchObject({ summary: 'written' });
  const over = await publication(
    handoffOf('complete', 'success', 'eligible', { summary: 'x'.repeat(max + 1) }),
    {},
    write,
  );
  expect(written).toEqual([max]);
  expect(over.result).toMatchObject({
    summary: 'failed',
    status: { kind: 'published', receipt: { state: 'failure' } },
  });
});

test('writes no step summary when the comment was not recorded', async () => {
  let written = false;
  const { result } = await publication(
    handoffOf('complete', 'success', 'eligible', { summary: 'full review' }),
    { comment: 'reject' },
    async () => {
      written = true;
    },
  );
  expect(written).toBe(false);
  expect(result.summary).toBeNull();
});

test.each([
  ['with the indicator', { previousCommentIsStale: true }, '. Previous comment is stale'],
  ['after a discovery read error, without it', {}, ''],
])(
  'carries the stale-comment discovery into the failure description %s',
  async (_name, preConfig, suffix) => {
    const { statuses, result } = await publication(
      handoffOf('model-unavailable', 'failure', 'none', { preConfig }),
    );
    expect(result.status).toMatchObject({ kind: 'published' });
    expect(statuses[0]?.description).toBe(
      `Review unavailable or incomplete${suffix} (CI run 401, attempt 1)`,
    );
  },
);

test('fails closed before the next write once the share is spent, and never sends it', async () => {
  // The comment's own write leaves the share spent, so the terminal write is never sent.
  const limits = publicationLimits();
  const before = await publication(COMPLETE(), {
    spendOnComment: limits.maxRequests,
  });
  expect(before.log).not.toContain('create success');
  expect(before.log).not.toContain('create failure');
  expect(before.result).toMatchObject({ status: null, shareExhausted: true });
  // A share spent before the comment write refuses it before it reaches the transport.
  // The list and the check point before the write (run and PR reads) spend the last 3 requests.
  const fake = fakePublication({ spentRequests: limits.maxRequests - 3 });
  const claims = createTestClaimStore();
  const claim = (await claims.claim(BINDING, REVIEWER)) as OwnedClaim;
  const result = await publishReview(
    {
      binding: BINDING,
      reviewer: REVIEWER,
      claim,
      publisher: PUBLISHER,
      pending: PENDING as PublicationRequest['pending'],
      handoff: COMPLETE(),
    },
    { transport: fake.transport, claims, writeStepSummary: async () => undefined },
  );
  expect(fake.log).not.toContain('create comment');
  expect(fake.log.filter((entry) => entry.startsWith('create '))).toEqual([]);
  expect(result).toMatchObject({
    comment: { kind: 'error', category: 'write' },
    status: null,
    shareExhausted: true,
  });
});

test('sends no status once the claim is confirmed lost after the comment write', async () => {
  const { result, log } = await publication(COMPLETE(), (claims) => ({
    // A newer attempt of the same source run takes the claim while the write is in flight.
    onComment: async () => {
      await claims.claim(
        { ...BINDING, runAttempt: 2, identity: [101, 301, 401, 2, 42, HEAD] },
        REVIEWER,
      );
    },
  }));
  expect(log).toContain('create comment');
  expect(log.filter((entry) => entry.startsWith('create ')).length).toBe(1);
  expect(result).toMatchObject({
    comment: { kind: 'obsolete', cause: 'lost', mutation: 'confirmed' },
    status: null,
  });
});

// G1 requirement 9: the always-run failure attempt.

function attemptTransport() {
  const fake = fakePublication();
  const begun: string[] = [];
  const transport = {
    ...fake.transport,
    beginAttempt: () => {
      begun.push(`begin after ${fake.log.length} requests`);
    },
  };
  return { ...fake, transport, begun };
}

test('the attempt writes failure when its deciding confirm finds this run pending', async () => {
  const fake = attemptTransport();
  const claims = createTestClaimStore();
  const claim = (await claims.claim(BINDING, REVIEWER)) as OwnedClaim;
  const result = await attemptFailure(
    { binding: BINDING, reviewer: REVIEWER, claim, previousCommentIsStale: true },
    { transport: fake.transport, claims, graceEndsAt: () => undefined },
  );
  expect(fake.begun).toEqual(['begin after 0 requests']);
  expect(fake.log.filter((entry) => entry.startsWith('create '))).toEqual(['create failure']);
  expect(fake.statuses[0]?.description).toBe(
    'Review unavailable or incomplete. Previous comment is stale (CI run 401, attempt 1)',
  );
  expect(result).toMatchObject({ kind: 'attempted', status: { kind: 'published' } });
  await expect(claims.read(claim)).resolves.toMatchObject({ kind: 'completed' });
});

test.each([
  ['a terminal state of this run', { kind: 'owned', state: 'success' }, 'terminal'],
  ['a failure already recorded', { kind: 'owned', state: 'failure' }, 'terminal'],
  ['the claim lost', { kind: 'lost' }, 'lost'],
  ['a failed read', { kind: 'error' }, 'error'],
] as const)(
  'the attempt writes nothing when its deciding confirm reports %s',
  async (_name, decided, reason) => {
    const fake = attemptTransport();
    const claims = createTestClaimStore();
    const claim = (await claims.claim(BINDING, REVIEWER)) as OwnedClaim;
    const result = await attemptFailure(
      { binding: BINDING, reviewer: REVIEWER, claim },
      {
        transport: fake.transport,
        claims: { ...claims, confirm: async () => ({ ...decided, identity: IDENTITY }) },
        graceEndsAt: () => undefined,
      },
    );
    expect(result).toEqual({ kind: 'not-needed', reason });
    expect(fake.log).toEqual([]);
  },
);

test("the attempt's reads and write are sent past the job window through the real transport", async () => {
  // The window check lives in the transport, so a transport left window-bound refuses the gate's
  // reads and the write never happens.
  const repo = { id: 101, full_name: 'example/consumer' };
  const actor = { id: 201, login: 'dependabot[bot]', type: 'Bot' };
  const sent: string[] = [];
  const fetch = async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    sent.push(`${init.method ?? 'GET'} ${path}`);
    if (path.endsWith('/actions/runs/401'))
      return Response.json({
        id: 401,
        workflow_id: 301,
        run_attempt: 1,
        event: 'pull_request',
        status: 'completed',
        conclusion: 'success',
        head_sha: HEAD,
        run_started_at: '2026-12-20T10:00:00Z',
        actor,
        repository: repo,
        head_repository: repo,
        pull_requests: [
          {
            number: 42,
            base: { repo: { id: 101, name: 'consumer' } },
            head: { sha: HEAD, repo: { id: 101, name: 'consumer' } },
          },
        ],
      });
    if (path.endsWith('/pulls/42'))
      return Response.json({
        number: 42,
        state: 'open',
        merged: false,
        user: actor,
        base: { ref: 'main', sha: BASE, repo },
        head: { sha: HEAD, repo },
      });
    if (path.endsWith(`/statuses/${HEAD}`)) {
      const body = JSON.parse(String(init.body)) as Record<string, string>;
      return Response.json({ id: 701, ...body }, { status: 201 });
    }
    return new Response(null, { status: 404 });
  };
  const transport = createPublicationTransport({
    appToken: 'app-token',
    githubToken: 'read-token',
    fetch,
    now: () => limit('job.window') + 60_000,
    startedAt: 0,
  });
  const claims = createTestClaimStore();
  const claim = (await claims.claim(BINDING, REVIEWER)) as OwnedClaim;
  const result = await attemptFailure(
    { binding: BINDING, reviewer: REVIEWER, claim },
    { transport, claims, graceEndsAt: () => undefined },
  );
  expect(result).toMatchObject({ kind: 'attempted', status: { kind: 'published' } });
  expect(sent.filter((entry) => entry.startsWith('POST'))).toEqual([
    `POST /repos/example/consumer/statuses/${HEAD}`,
  ]);
});

test('tells each publication stage as it starts, in order', async () => {
  const stages: string[] = [];
  const fake = fakePublication();
  const claims = createTestClaimStore();
  const claim = (await claims.claim(BINDING, REVIEWER)) as OwnedClaim;
  await publishReview(
    {
      binding: BINDING,
      reviewer: REVIEWER,
      claim,
      publisher: PUBLISHER,
      pending: PENDING as PublicationRequest['pending'],
      handoff: handoffOf('complete', 'success', 'eligible', { summary: 'full review' }),
    },
    {
      transport: fake.transport,
      claims,
      writeStepSummary: async () => {
        stages.push(`summary written after ${fake.log.length} requests`);
      },
      onStage: (stage) => stages.push(stage),
    },
  );
  expect(stages[0]).toBe('comment');
  expect(stages.slice(1, 3)).toEqual(['summary', expect.stringMatching(/^summary written/u)]);
  expect(stages[3]).toBe('terminal');
  expect(stages).toHaveLength(4);
});
