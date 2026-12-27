import { expect, test } from 'vite-plus/test';
import {
  analysisTimingLine,
  exitFor,
  type CancelStage,
  type ExitFacts,
  type RecordedFacts,
} from './exit.js';
import { EXIT_CODE } from './format.js';
import { limit } from './limits.js';
import type { PipelineHandoff } from './pipeline.js';
import type { AnalysisTiming, CallOutcome } from './review.js';

/** A hand-off reduced to the fields a line prints. */
function review(
  fields: Record<string, unknown>,
  handoff: Record<string, unknown> = {},
): PipelineHandoff {
  return {
    kind: 'handed-off',
    recorded: true,
    body: null,
    handoff: { kind: fields.outcome, ...handoff },
    ...fields,
  } as unknown as PipelineHandoff;
}

const COMPLETE = review({ outcome: 'complete' });
const timing = (
  callOutcomes: CallOutcome[],
  over: Partial<AnalysisTiming> = {},
): AnalysisTiming => ({
  callsDispatched: callOutcomes.length,
  callDurationsMs: callOutcomes.map(() => 7),
  callOutcomes,
  retryCalls: 0,
  maxSplitDepth: 0,
  ...over,
});
const recorded = (
  state: 'success' | 'failure',
  extra: Partial<RecordedFacts> = {},
): RecordedFacts => ({
  state,
  review: state === 'success' ? COMPLETE : review({ outcome: 'incomplete' }),
  ...extra,
});
const AFTER_PENDING = { kind: 'after-pending' } as const;

// One row per row of G1 requirement 14's exit table, each with its live stderr line.
test.each<[string, ExitFacts, number, string]>([
  [
    'skipped as ineligible',
    { end: { kind: 'skipped', reason: 'ineligible' } },
    0,
    'dependabot-review: event skipped (ineligible); nothing was published.',
  ],
  [
    'skipped as obsolete',
    { end: { kind: 'skipped', reason: 'obsolete' } },
    0,
    'dependabot-review: event skipped (obsolete); nothing was published.',
  ],
  [
    'a duplicate of a completed success record',
    { end: { kind: 'duplicate', replay: 'success' } },
    0,
    'dependabot-review: event skipped (duplicate); nothing was published.',
  ],
  [
    'a duplicate of a completed failure record',
    { end: { kind: 'duplicate', replay: 'failure' } },
    EXIT_CODE.duplicateFailure,
    'dependabot-review: review already recorded failure; start a new CI attempt.',
  ],
  [
    'a duplicate whose replay state was claimed',
    { end: { kind: 'duplicate', replay: 'claimed' } },
    EXIT_CODE.duplicateClaimed,
    'dependabot-review: review claimed by an earlier attempt; start a new CI attempt.',
  ],
  [
    'obsolete before pending, even retargeted',
    { end: { kind: 'obsolete', cause: 'retargeted', afterPending: false } },
    0,
    'dependabot-review: run obsolete (retargeted); nothing more was published.',
  ],
  [
    'stopped as lost',
    { lost: true, end: AFTER_PENDING },
    EXIT_CODE.lost,
    "dependabot-review: another writer changed this review's status; nothing more was published.",
  ],
  [
    'obsolete after pending, closed or merged',
    { end: { kind: 'obsolete', cause: 'closed', afterPending: true } },
    0,
    'dependabot-review: run obsolete (closed); nothing more was published.',
  ],
  [
    'obsolete after pending, head moved',
    { end: { kind: 'obsolete', cause: 'head-moved', afterPending: true } },
    0,
    'dependabot-review: run obsolete (head-moved); nothing more was published.',
  ],
  [
    'obsolete after pending, newer source attempt',
    { end: { kind: 'obsolete', cause: 'newer-attempt', afterPending: true } },
    0,
    'dependabot-review: run obsolete (newer-attempt); nothing more was published.',
  ],
  [
    'obsolete after pending, retargeted',
    { end: { kind: 'obsolete', cause: 'retargeted', afterPending: true } },
    EXIT_CODE.obsoleteNeedsAttempt,
    'dependabot-review: run obsolete (retargeted); start a new CI attempt.',
  ],
  [
    'obsolete after pending, merge base moved',
    { end: { kind: 'obsolete', cause: 'merge-base-moved', afterPending: true } },
    EXIT_CODE.obsoleteNeedsAttempt,
    'dependabot-review: run obsolete (merge-base-moved); start a new CI attempt.',
  ],
  [
    'obsolete after a confirmed success, for a failing T1 cause',
    {
      recorded: recorded('success', { after: { kind: 'obsolete', cause: 'retargeted' } }),
      end: AFTER_PENDING,
    },
    0,
    'dependabot-review: published complete; status success; run obsolete (retargeted) afterward.',
  ],
  [
    'obsolete after a confirmed failure',
    {
      recorded: recorded('failure', { after: { kind: 'obsolete', cause: 'head-moved' } }),
      end: AFTER_PENDING,
    },
    EXIT_CODE.recordedFailure,
    'dependabot-review: published incomplete; status failure; run obsolete (head-moved) afterward.',
  ],
  [
    'a recorded success',
    { recorded: recorded('success'), end: AFTER_PENDING },
    0,
    'dependabot-review: published complete; status success.',
  ],
  [
    'a recorded failure',
    { recorded: recorded('failure'), end: AFTER_PENDING },
    EXIT_CODE.recordedFailure,
    'dependabot-review: published incomplete; status failure.',
  ],
  [
    "a recorded success, then T2's post-write check errors",
    { recorded: recorded('success', { after: { kind: 'error' } }), end: AFTER_PENDING },
    EXIT_CODE.recheckFailed,
    'dependabot-review: published complete; status success; recheck failed at terminal.',
  ],
  [
    'not eligible at verification',
    { end: { kind: 'error-before-pending', reason: 'verification' } },
    EXIT_CODE.errorBeforePending,
    'dependabot-review: no publishable handoff (verification); nothing was published.',
  ],
  [
    'an App identity error',
    { end: { kind: 'error-before-pending', reason: 'identity' } },
    EXIT_CODE.errorBeforePending,
    'dependabot-review: no publishable handoff (identity); nothing was published.',
  ],
  [
    'a throw before the pending write is attempted',
    { end: { kind: 'error-before-pending', reason: 'unclassified' } },
    EXIT_CODE.errorBeforePending,
    'dependabot-review: no publishable handoff (unclassified); nothing was published.',
  ],
  [
    'an error after pending, failure recorded by the attempt',
    { errorAfterPending: 'comment', attemptRecorded: true, end: AFTER_PENDING },
    EXIT_CODE.errorAfterPending,
    'dependabot-review: publication failed at comment; failure status recorded.',
  ],
  [
    'handoff failed after pending, the attempt not recorded',
    { errorAfterPending: 'handoff', end: AFTER_PENDING },
    EXIT_CODE.errorAfterPending,
    'dependabot-review: publication failed at handoff; failure status not recorded.',
  ],
  [
    'a causeless stale outcome whose final check errors',
    { errorAfterPending: 'freshness', attemptRecorded: true, end: AFTER_PENDING },
    EXIT_CODE.errorAfterPending,
    'dependabot-review: publication failed at freshness; failure status recorded.',
  ],
  [
    'past pending with nothing recorded and no error named',
    { end: AFTER_PENDING },
    EXIT_CODE.errorAfterPending,
    'dependabot-review: publication failed at unclassified; failure status not recorded.',
  ],
])('exits %s with its row code and line', (_name, facts, code, line) => {
  expect(exitFor(facts)).toEqual({ code, line });
});

// Requirement 14's match order, one pair at a time: each later fact holds too, and loses.
test.each<[string, ExitFacts, number]>([
  [
    'lost over a recorded success',
    { lost: true, recorded: recorded('success'), end: AFTER_PENDING },
    EXIT_CODE.lost,
  ],
  [
    'lost as the cause after a confirmed success',
    {
      recorded: recorded('success', { after: { kind: 'obsolete', cause: 'lost' } }),
      end: AFTER_PENDING,
    },
    EXIT_CODE.lost,
  ],
  [
    'lost as an obsolete cause after pending, never the passing obsolete row',
    { end: { kind: 'obsolete', cause: 'lost', afterPending: true } },
    EXIT_CODE.lost,
  ],
  [
    'lost as an obsolete cause before pending',
    { end: { kind: 'obsolete', cause: 'lost', afterPending: false } },
    EXIT_CODE.lost,
  ],
  ['lost over a signal', { lost: true, signal: 'analysis', end: AFTER_PENDING }, EXIT_CODE.lost],
  [
    'a signal over a recorded success',
    { signal: 'terminal', recorded: recorded('success'), end: AFTER_PENDING },
    EXIT_CODE.cancelled,
  ],
  [
    'a signal over an error after pending',
    { signal: 'comment', errorAfterPending: 'comment', end: AFTER_PENDING },
    EXIT_CODE.cancelled,
  ],
  [
    'a recorded status over an error after pending',
    { recorded: recorded('success'), errorAfterPending: 'terminal', end: AFTER_PENDING },
    0,
  ],
  [
    'an error after pending over a later passing obsolete cause',
    {
      errorAfterPending: 'comment',
      end: { kind: 'obsolete', cause: 'closed', afterPending: true },
    },
    EXIT_CODE.errorAfterPending,
  ],
])('matches %s', (_name, facts, code) => {
  expect(exitFor(facts).code).toBe(code);
});

// The cancelled row: each stage is its own case, with the status the run recorded.
test.each<[CancelStage, Partial<ExitFacts>, string]>([
  ['verification', {}, 'not recorded'],
  ['pending', {}, 'not recorded'],
  ['analysis', { attemptRecorded: true }, 'failure'],
  ['comment', { attemptRecorded: true }, 'failure'],
  ['summary', { attemptRecorded: false }, 'not recorded'],
  ['terminal', { recorded: recorded('success') }, 'success'],
])('a signal at %s prints that stage and the recorded status', (stage, facts, status) => {
  expect(exitFor({ signal: stage, end: AFTER_PENDING, ...facts })).toEqual({
    code: EXIT_CODE.cancelled,
    line: `dependabot-review: job cancelled at ${stage}; status ${status}.`,
  });
});

// W2's fragments, exactly as its rehearsal lines print them.
test.each<[string, RecordedFacts, string]>([
  [
    'a model-unavailable reason',
    {
      state: 'failure',
      review: review({
        outcome: 'model-unavailable',
        diagnostics: { detail: { owner: 'model-unavailable', reason: 'no-key' } },
      }),
    },
    'dependabot-review: published model-unavailable (no-key); status failure.',
  ],
  [
    'an internal-failure stage and its freshness detail',
    {
      state: 'failure',
      review: review(
        {
          outcome: 'internal-failure',
          diagnostics: { detail: { owner: 'freshness', field: 'pullRequest', reason: 'timeout' } },
        },
        { stage: 'freshness' },
      ),
    },
    'dependabot-review: published internal-failure at freshness (pullRequest timeout); status failure.',
  ],
  [
    "the assessment stage's failure reason",
    {
      state: 'failure',
      review: review(
        {
          outcome: 'internal-failure',
          diagnostics: { detail: { owner: 'assessment', reason: 'render-size' } },
        },
        { stage: 'assessment' },
      ),
    },
    'dependabot-review: published internal-failure at assessment (render-size); status failure.',
  ],
  [
    'a failed comment on a complete review',
    { state: 'failure', review: COMPLETE, failedAt: 'comment' },
    'dependabot-review: published complete at comment; status failure.',
  ],
  [
    'a failed step summary',
    { state: 'failure', review: COMPLETE, failedAt: 'summary' },
    'dependabot-review: published complete at summary; status failure.',
  ],
  [
    "R1's analysis timing",
    {
      state: 'success',
      review: review({
        outcome: 'complete',
        diagnostics: {
          analysisTiming: timing(['validated', 'validated'], {
            callDurationsMs: [1200, 340],
            maxSplitDepth: 1,
          }),
        },
      }),
    },
    'dependabot-review: published complete; analysis 2 calls (1200, 340 ms), max split depth 1; status success.',
  ],
])('prints %s on the recorded-status line', (_name, facts, line) => {
  expect(exitFor({ recorded: facts, end: AFTER_PENDING }).line).toBe(line);
});

test.each<[string, CallOutcome[], string]>([
  ['no call', [], 'analysis 0 calls, max split depth 0'],
  [
    'only accepted calls',
    ['validated', 'validated'],
    'analysis 2 calls (7, 7 ms), max split depth 0',
  ],
  [
    'one category',
    ['reference', 'validated', 'reference'],
    'analysis 3 calls (7, 7, 7 ms), max split depth 0, not accepted: reference 2',
  ],
  [
    'several categories in alphabetical order',
    ['transport', 'validated', 'reference', 'http-server', 'reference', 'unknown'],
    'analysis 6 calls (7, 7, 7, 7, 7, 7 ms), max split depth 0, not accepted: http-server 1, reference 2, transport 1, unknown 1',
  ],
])('names the calls that were not accepted, for %s', (_name, outcomes, line) => {
  expect(analysisTimingLine(timing(outcomes))).toBe(line);
});

test.each<[string, Partial<AnalysisTiming>, CallOutcome[], string]>([
  // The amendment's two examples, then more than one retry with everything else accepted.
  [
    'one retry that recovered',
    { callDurationsMs: [51144, 37441, 42310], retryCalls: 1 },
    ['validated', 'reference', 'validated'],
    'analysis 3 calls (51144, 37441, 42310 ms), max split depth 0, 1 retry, not accepted: reference 1',
  ],
  [
    'one retry that did not',
    { callDurationsMs: [51144, 61234, 42310, 40127], retryCalls: 1 },
    ['reference', 'http-server', 'validated', 'reference'],
    'analysis 4 calls (51144, 61234, 42310, 40127 ms), max split depth 0, 1 retry, not accepted: http-server 1, reference 2',
  ],
  [
    'two retries',
    { retryCalls: 2 },
    ['json', 'policy', 'validated', 'validated'],
    'analysis 4 calls (7, 7, 7, 7 ms), max split depth 0, 2 retries, not accepted: json 1, policy 1',
  ],
])('prints the number of retries for %s', (_name, over, outcomes, line) => {
  expect(analysisTimingLine(timing(outcomes, over))).toBe(line);
});

test('caps a reported analysis duration as the rehearsal does', () => {
  const cap = limit('startup.maxReportedDurationMs');
  const facts = recorded('success', {
    review: review({
      outcome: 'complete',
      diagnostics: { analysisTiming: timing(['validated'], { callDurationsMs: [cap + 1] }) },
    }),
  });
  expect(exitFor({ recorded: facts, end: AFTER_PENDING }).line).toBe(
    `dependabot-review: published complete; analysis 1 call (${cap} ms), max split depth 0; status success.`,
  );
});

test('gives every failing row its own code, never 0 or 1, apart from setup, self-check, and heap', () => {
  const failing = [
    EXIT_CODE.recordedFailure,
    EXIT_CODE.recheckFailed,
    EXIT_CODE.errorAfterPending,
    EXIT_CODE.errorBeforePending,
    EXIT_CODE.cancelled,
    EXIT_CODE.lost,
    EXIT_CODE.obsoleteNeedsAttempt,
    EXIT_CODE.duplicateClaimed,
    EXIT_CODE.duplicateFailure,
  ];
  const all = Object.values(EXIT_CODE);
  expect(new Set(all).size).toBe(all.length);
  expect(failing.length + 3).toBe(all.length);
  for (const code of all) {
    expect(code).toBeGreaterThan(1);
    // 126 and up are the shell's and signals' codes.
    expect(code).toBeLessThan(126);
  }
  expect(EXIT_CODE.setupFailure).toBe(78);
});

test("A1's spec documents every exit code by name", async () => {
  const { readFile } = await import('node:fs/promises');
  const spec = await readFile(
    new URL('../docs/specs/SPEC-action-package.md', import.meta.url),
    'utf8',
  );
  const documented = [...spec.matchAll(/^\| (\d+) +\| `(\w+)` +\|/gmu)].map(([, code, name]) => [
    name,
    Number(code),
  ]);
  expect(Object.fromEntries(documented)).toEqual(EXIT_CODE);
});
