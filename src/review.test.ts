import { expect, test } from 'vite-plus/test';
import {
  createTestClaimStore,
  freshnessDetail,
  internalFailureStage,
  reviewOutcome,
  type ClaimResult,
  type OwnedClaim,
  type ReviewIdentity,
} from './review.js';
import { bindingOf } from '../tests/support/claims.js';

const head = 'a'.repeat(40);
const nextHead = 'b'.repeat(40);

const attempt = (runAttempt: number, sha = head): ReviewIdentity => [
  101,
  301,
  401,
  runAttempt,
  42,
  sha,
];

function owned(value: ClaimResult): OwnedClaim {
  expect(value.kind).toBe('owned');
  if (value.kind !== 'owned') throw new Error('expected owned claim');
  return value;
}

test('exclusively claims one attempt and rejects duplicate delivery', async () => {
  const claims = createTestClaimStore();
  const first = owned(await claims.claim(bindingOf(attempt(1)), undefined));

  expect(first).toMatchObject({ kind: 'owned', generation: 1, identity: attempt(1) });
  await expect(claims.claim(bindingOf(attempt(1)), undefined)).resolves.toEqual({
    kind: 'duplicate',
    identity: attempt(1),
  });
  await expect(claims.read(first)).resolves.toEqual(first);
});

test('supersedes the earlier owner for a later eligible attempt on the same PR', async () => {
  const claims = createTestClaimStore();
  const first = owned(await claims.claim(bindingOf(attempt(1)), undefined));
  const second = owned(await claims.claim(bindingOf(attempt(2)), undefined));

  expect(second).toMatchObject({ kind: 'owned', generation: 2, identity: attempt(2) });
  await expect(claims.read(first)).resolves.toEqual({
    kind: 'lost',
    identity: attempt(1),
    generation: 1,
  });
  await expect(claims.read(second)).resolves.toEqual(second);
});

test('does not let an abandoned identity resume, but accepts a new eligible attempt', async () => {
  const claims = createTestClaimStore();
  const first = owned(await claims.claim(bindingOf(attempt(1)), undefined));

  await claims.abandon(first);
  await expect(claims.claim(bindingOf(attempt(1)), undefined)).resolves.toEqual({
    kind: 'duplicate',
    identity: attempt(1),
  });
  await expect(claims.claim(bindingOf(attempt(2, nextHead)), undefined)).resolves.toMatchObject({
    kind: 'owned',
    generation: 2,
    identity: attempt(2, nextHead),
  });
});

test.each([
  ['skipped', 'none', 'none'],
  ['stale', 'none', 'none'],
  ['invalid-config', 'failure', 'none'],
  ['incomplete-evidence', 'failure', 'eligible'],
  ['model-unavailable', 'failure', 'none'],
  ['complete', 'success', 'eligible'],
  ['internal-failure', 'failure', 'none'],
] as const)('%s has the contracted status and comment eligibility', (kind, status, comment) => {
  expect(reviewOutcome(kind)).toEqual({ kind, status, comment });
});

test('reports replay state for T1 without claiming', async () => {
  const claims = createTestClaimStore();
  await expect(claims.replay(attempt(1), 0)).resolves.toEqual({
    identity: attempt(1),
    state: 'unseen',
  });
  await expect(claims.claim(bindingOf(attempt(1)), undefined)).resolves.toMatchObject({
    kind: 'owned',
  });
  const first = owned(await claims.claim(bindingOf(attempt(2)), undefined));
  await expect(claims.replay(attempt(1), 0)).resolves.toEqual({
    identity: attempt(1),
    state: 'claimed',
  });
  await claims.complete(first);
  await expect(claims.replay(attempt(2), 0)).resolves.toEqual({
    identity: attempt(2),
    state: 'completed',
  });
  // Looking must not create a claim.
  await expect(claims.replay(attempt(3), 0)).resolves.toMatchObject({ state: 'unseen' });
  await expect(claims.claim(bindingOf(attempt(3)), undefined)).resolves.toMatchObject({
    kind: 'owned',
    generation: 3,
  });
});

test('has a freshness stage in the closed vocabulary', () => {
  expect(internalFailureStage('freshness')).toBe('freshness');
  expect(internalFailureStage('sentinel-stage')).toBe('unclassified');
});

test.each([
  ['run', 'read', 'budget', { field: 'run', reason: 'budget' }],
  ['pullRequest', 'read', 'rate_limit', { field: 'pullRequest', reason: 'rate_limit' }],
  ['comparison', 'read', 'missing', { field: 'comparison', reason: 'missing' }],
  ['run', 'read', null, { field: 'run', reason: 'unknown' }],
  ['run', 'mismatch', 'budget', { field: 'run', reason: 'mismatch' }],
  ['pullRequest', 'input', 'budget', { field: 'pullRequest', reason: 'input' }],
  ['binding', 'input', null, { field: 'binding', reason: 'input' }],
  ['workflow', 'read', 'timeout', { field: 'binding', reason: 'timeout' }],
  ['replay', 'replay', 'budget', { field: 'binding', reason: 'unknown' }],
] as const)(
  'maps a %s %s freshness failure with adapter reason %s to a fixed detail',
  (field, category, adapterReason, expected) => {
    expect(
      freshnessDetail({
        kind: 'error',
        category,
        field,
        ...(adapterReason ? { reason: adapterReason } : {}),
      }),
    ).toEqual(expected);
  },
);

test('never reports an adapter reason outside the fixed vocabulary', () => {
  expect(
    freshnessDetail({
      kind: 'error',
      category: 'read',
      field: 'run',
      reason: 'sentinel-reason' as never,
    }),
  ).toEqual({ field: 'run', reason: 'unknown' });
});
