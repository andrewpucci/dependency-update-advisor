# Spec: Bounded Decision-Unit Analysis

Status: approved for execution, 2026-11-07. Module: `analysis-providers` in the
[capability map](README.md). Scope: [M2 #22](https://github.com/andrewpucci/dependency-update-advisor/issues/22).
The user's invocation of `as-plan` on the reviewed draft approves it for
planning under the repository instructions. The user approved the plan and
`as-build auto` execution on 2026-11-07.

Limit citation amendment (L10,
[#382](https://github.com/andrewpucci/dependency-update-advisor/issues/382)):
the user approved this spec's change on 2026-11-26. It cites register
entries as `limit:<id>` instead of stating their values, with no value
change.

Review revision accepted by the user, 2026-11-07: a multi-unit `budget`
preparation failure may be re-prepared as smaller batches without a model
call. The reviewed revisions are included in the planning approval above.

Review revision accepted by the user, 2026-11-07: units left
undispatched because the request budget ran out carry the M2 category
`call_budget`, not M1's `budget`. M1's `budget` keeps its meaning of a unit or
request too large to prepare, so diagnostics can tell the two apart.

Amendment, 2026-11-11: the user approved splitting M1's `http` category into
`http-auth`, `http-rate-limit`, `http-server`, and `http-other`, in
[Amendment 4][a4-309] of the W2 spec (#309). M2 settles each exactly as it
settled `http`: `unavailable`, attempted.

Review revision accepted by the user, 2026-11-07: a result not
bound to its prepared batch stays `rejected` with `reference`, and its
attempted flag follows the result as reported, `validated` counting as
attempted. Records and calls dispatched then agree.

## Objective and assumptions

Give maintainers a complete, trustworthy accounting of model analysis for a
reviewed dependency PR, even when some calls fail. Schedule bounded batches of
T5 decision units through M1, retain independently validated assessments, and
hand the complete state inventory to T5 and C3. The approved
[provider contract](SPEC-analysis-providers.md),
[M1 handoff](SPEC-mistral-transport.md#implemented-interface-and-handoff),
[T5 contract](SPEC-decision-units.md), and
[C3 policy contract](SPEC-advisory-policy.md) remain authoritative.

Assumptions for review: this scope uses the existing Mistral adapter and
validated inventory, does not publish comments or statuses, and selects
numeric scheduling budgets during planning. M1 and T5 are dependencies;
their presence does not prove workflow integration or production parity.

## Contract

1. Accept the trusted T4-backed T5 inventory, the same trusted config and
   epoch-millisecond `evaluatedAt` used for policy, and a bounded caller
   deadline and cancellation signal. The deadline uses M1's monotonic
   `deadlineMs`/`now()` clock; never interchange it with `evaluatedAt`.
   Reject invalid or inconsistent inputs before dispatch. Keep a detached
   snapshot so caller mutation or a late result cannot change attribution.
2. Process units in stable inventory order in nonempty batches no larger than
   M1 permits. A grouped unit is indivisible. Bound total calls, concurrent
   calls, and elapsed analysis time; reserve the caller's publication time.
   Budget values and a deterministic scheduling/packing policy are planning
   choices, not unreviewed defaults in this draft. No call starts after its
   deadline, cancellation, or exhausted request budget. Given the same
   inventory, limits, and per-batch outcomes, the dispatched batches and
   final states do not depend on completion order or timing, except where
   the deadline or cancellation stops work.
3. Preparation is local and consumes no request budget. M1 reports both an
   oversized unit and an oversized multi-unit request as `invalid` with
   category `budget`. After that result for a multi-unit batch, re-prepare
   its units as smaller nonempty batches; this is packing, not a model retry
   or truncation split. A unit that cannot be prepared alone is unavailable
   without a call. Other preparation categories (`input`, `configuration`,
   `projection`) mean the trusted inputs are inconsistent, not that a batch
   is too large. Reject the run under item 1: dispatch nothing further,
   retain accepted successes, and mark remaining units `unavailable`. Count
   preparation work against the elapsed-time budget.
4. Accept a success only when M1 validated it against the exact prepared batch
   and it accounts for exactly its units. Reject stale, duplicate, unknown,
   cross-batch, or mismatched results; never attach an assessment to another
   head, unit, or group. Preserve valid independent successes regardless of
   completion order or failure elsewhere.
5. Only M1's recognized `truncated` completion for a multi-unit batch permits
   splitting into smaller nonempty batches. Recursively split within the same
   cumulative limits. A truncated single unit is unavailable. A bound reply
   that M1 rejected as `json`, `schema`, `reference` or `policy` is retried
   once, whole and with the same request, after all other work, as the
   [retry amendment](#rejected-reply-retry-amendment) says. No other
   dispatched failure causes a retry or split. That includes HTTP failures
   such as HTTP 400; envelope failures, including M1's ordinary
   `model_length` result; and timeouts. Preparation failures do not become
   truncation. No final aggregation model call occurs.
6. Account for every inventory unit exactly once in stable order: validated
   `assessed`, or an explicit `unavailable`, `rejected`, or `unattempted`
   state with a bounded actionable reason, using the
   [state mapping](#state-mapping) below. Distinguish a failed dispatched
   call from work never dispatched, including split children left unattempted
   after budget exhaustion. Never represent an intermediate truncated parent
   as a second final unit result.
7. C3's `AssessmentState` carries only the state, verdict, reason, next
   action, and coverage limits. Return a per-unit M2 record beside it that
   retains the attempted flag, fixed failure category, local batch identity,
   and, for an assessed unit, M1's validated assessment content. Do not add
   these fields to C3 or T5 types.
8. A deadline or cancellation stops new work and settles the run within its
   effective budget; cancel in-flight work where possible and ignore late
   completions. Preserve successes accepted before the cutoff. A transport
   that ignores cancellation still cannot extend the scheduler's result
   beyond that effective budget. Concurrent scheduling must respect the
   limit at all times.
9. Pass only validated states for the complete, original inventory to T5's
   coverage handoff and its C3 guard, with the same config and evaluation
   time. Do not duplicate policy precedence. Verified effective blockers survive
   missing analysis; otherwise unresolved units yield `decision_incomplete`.
   Packet-wide gaps and empty inventory retain T5's special outcomes.
10. Classify a run as `analysis_unavailable` only when the inventory has at
    least one unit and none is `assessed`, including when every unit is
    `rejected`. It is an additional label: it never replaces T5's outcome,
    hides a verified blocker, or removes findings or unresolved units. A proven
    empty inventory makes no call and is never `analysis_unavailable`.
    Advisory verdict and execution status remain separate; W2 owns
    publication and status.
11. Preserve deterministic findings, evidence gaps, group attribution, and
    validated assessment content. Diagnostics contain only bounded allowlisted
    fields and fixed categories consistent with M1: provider, selected model,
    reviewed head, unit/member counts, calls dispatched, truncation splits,
    maximum split depth (`maxSplitDepth`), per-call durations
    (`callDurationsMs`), how each call ended (`callOutcomes`), how many calls
    were retries (`retryCalls`), per-state unit counts, and failure categories.
    Never expose credentials, source excerpts, raw model responses, arbitrary
    error text, or payloads.

### State mapping

This adopts M1's approved
[handoff table](SPEC-mistral-transport.md#implemented-interface-and-handoff)
and settles the categories it does not name. Each unresolved state carries a
fixed reason, next action, and coverage limits.

| M1 result or condition                                                                                                                                    | M2 state                                        | Attempted   |
| --------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- | ----------- |
| `validated`                                                                                                                                               | `assessed` with normalized verdict              | yes         |
| `failed`: `envelope`                                                                                                                                      | `rejected`                                      | yes         |
| `failed`: `json`, `schema`, `reference`, or `policy`                                                                                                      | `rejected`, unless its one retry is `validated` | yes         |
| `failed`: `transport`, `http-auth`, `http-rate-limit`, `http-server`, `http-other`, `media-type`, `response-size`, `encoding`, `deadline`, or `cancelled` | `unavailable`                                   | yes         |
| `truncated` for a multi-unit batch                                                                                                                        | split under item 5                              | yes         |
| `truncated` for a single unit                                                                                                                             | `unavailable`                                   | yes         |
| `invalid` preparation of a single unit, or pre-call `unavailable` with `configuration`                                                                    | `unavailable`                                   | no          |
| Pre-call `unavailable` with `cancelled` or `deadline`, or not dispatched after request-budget exhaustion                                                  | `unattempted`                                   | no          |
| Result not bound to its prepared batch                                                                                                                    | `rejected` with `reference`                     | as reported |
| Any other category                                                                                                                                        | `unavailable`                                   | as reported |

A `budget` preparation failure for a multi-unit batch is re-packed under
item 3 and has no final state of its own. A unit not dispatched after
request-budget exhaustion carries category `call_budget`; this is the only
category M2 adds to M1's set.

## Structure and style

Use Node.js 24 ESM and strict TypeScript. `src/analysis/batches.ts` owns
scheduling and result accounting; focused tests live beside it, with synthetic
integration fixtures under `tests/` where appropriate. M1 owns projection,
transport, and response validation; T5/C3 own coverage and policy. Use
discriminated outcomes and injected clock/transport for deterministic tests.
For example, a recognized truncation is handled explicitly:

```ts
if (result.kind === 'truncated' && units.length > 1) {
  enqueueSplit(units);
}
```

The example expresses the condition, not an approved exported interface or
queue policy. Exact signatures and any additional dependencies require review
in the plan.

## Testing and acceptance

Use the existing test runner, synthetic packets, fake clocks, and controlled
transport; no secret, paid call, or external write is required. Behavior changes
must leave checks that would catch their defect. Test the real M1/T5/C3 handoff
as well as scheduler isolation. At minimum verify:

- Stable complete accounting for mixed standalone and grouped units, including
  successes that complete before or after another batch fails.
- Exact call and concurrency limits, deadline and cancellation boundaries,
  request-budget exhaustion during recursive splits, and no late-result use.
- Recursive length splits, single-unit truncation, and unscheduled children;
  HTTP, `model_length` envelope, and timeout failures never split or retry;
  malformed and invalid replies never split, and retry once.
- A multi-unit `budget` preparation failure re-packs into smaller batches
  without a call or request-budget use; a unit that cannot be prepared alone
  is `unavailable` with attempted false; other preparation categories
  do not re-pack.
- Every row of the state mapping, including pre- and post-dispatch
  cancellation and deadline, yields its listed state and attempted flag, and
  the M2 record retains category, batch identity, and assessment content.
- Reordered completion timing with the same per-batch outcomes yields the
  same dispatched batches and final states, including under budget
  exhaustion; the deadline and `evaluatedAt` clocks are never interchanged.
- Units left after request-budget exhaustion report `call_budget`, and an
  oversized single unit reports `budget`; the categories never collide.
- Duplicate, omitted, unknown, wrong-head, wrong-group, and cross-batch
  assessments cannot become accepted states; mutation cannot change binding.
- A verified blocker alongside failed or unattempted units stays visible;
  a relaxed hold with unresolved work remains incomplete. Packet-wide gaps and
  complete versus incomplete empty inventories use T5's outcomes.
- `analysis_unavailable` applies to a nonempty inventory with no assessed
  unit, including all-`rejected` results, alongside an unchanged T5 outcome
  and any verified blocker; a proven empty inventory makes no call and does
  not receive it.
- Missing credentials and all-unavailable results retain findings and do not
  imply execution success. Diagnostics and returned failures do not leak
  synthetic secret, source, provider-body, or error sentinels.

Run the following on the exact implementation revision and record revision,
results, warnings, and unrun gates in the issue or PR:

```sh
npm run lint
npm run format:check
npm run check
npm test -- --run
npm run complexity -- --base origin/main
```

The complexity report is advisory and measures committed source at `HEAD`.
For this documentation draft run `npm run lint:md`, `npm run format:check`,
and `git diff --check`. A mocked integration does not establish live provider
compatibility, workflow publication, packaging, adoption, parity, or cutover.

## Timing and Split-Depth Diagnostics Amendment

**Status: implemented and merged. The user approved planning on 2026-11-15
(by invoking `as-plan` on this reviewed draft, after a fresh-context Opus
review); `callDurationsMs`
([#331](https://github.com/andrewpucci/dependency-update-advisor/issues/331))
and `maxSplitDepth`
([#332](https://github.com/andrewpucci/dependency-update-advisor/issues/332))
are implemented and merged in PR #336. The companion
[W2 Amendment 5](SPEC-review-orchestration.md#diagnostic-amendment-5-assessment-failure-reason-and-analysis-timing)
([#334](https://github.com/andrewpucci/dependency-update-advisor/issues/334))
is implemented and merged in PR #345, which prints the values on the
no-write rehearsal line and trace.** Effort tier: L (adds fields to M2's
exported diagnostics and amends item 11's closed allowlist). Scoped to a new
issue under
[#309](https://github.com/andrewpucci/dependency-update-advisor/issues/309),
not to #329. The
[R1 rehearsal evidence amendment](SPEC-adoption-self.md#rehearsal-evidence-amendment)
records its first rehearsal without these fields.

### Why

The reasoning-model change raised each call to a
`limit:analysis.requestTimeoutMs` timeout and `limit:analysis.completionTokens`
completion tokens against this spec's unchanged `limit:analysis.maxAnalysisMs`
analysis maximum.
Diagnostics report `callsDispatched` and `truncationSplits` as counts only, and
nothing prints them, so a maintainer cannot tell how close calls run to the
timeout or whether a batch keeps truncating. Job-log step timing spans the whole
action and cannot supply either value.

### Diagnostics contract

1. Diagnostics add `callDurationsMs`: one integer per call counted in
   `callsDispatched`, in wave order (the order batches enter a wave, which is
   queue order for the first pass, then inventory order for retries, and
   independent of completion order). Its length always equals
   `callsDispatched`, so it is bounded by the `limit:analysis.maxCalls` call
   cap.
2. A duration is measured inside the scheduler's per-call wrapper, from just
   before M1 is invoked to the call's settlement, on the injected monotonic
   deadline clock (never `evaluatedAt`), as a non-negative integer (fractions
   truncated). M1 records no time itself.
   - A call that ends as `cancelled`, `deadline`, or `transport` records the
     elapsed time at that cutoff.
   - A late result that is ignored records the actual time it settled.
   - A call cancelled before M1 is invoked still counts as dispatched, as
     `callsDispatched` already does, and records 0. That branch is
     defensive: the scheduler checks cancellation immediately before starting
     a call, so no public input reaches it, and it has no behavior check.
   - A result with `attempted: false` is not counted in `callsDispatched` and
     has no entry.
3. Diagnostics add `maxSplitDepth`: the greatest split depth reached by any
   truncation split, a non-negative integer. A first-level batch has depth 0;
   a truncation split of a batch at depth _d_ yields two children at depth
   _d_ + 1 and records depth _d_ + 1. A preparation-budget re-pack yields
   children at its parent's depth and does not change `maxSplitDepth`. The
   midpoint split and the `limit:analysis.maxUnits` batch limit bound it at
   the base-2 logarithm of that limit, rounded up. A value of 2 or more means
   a half-batch was truncated and split again.
   `truncationSplits` keeps its meaning.
4. Both of these fields, `callDurationsMs` and `maxSplitDepth`, are integers
   only: no payloads, reasoning text, provider bodies, or error text. They
   change no scheduling, retry, split, state mapping, or outcome. Item 11's
   field list includes both names; existing fields and order are unchanged.

### Checks

Each is written first and shown failing on the prior code or a named mutation:

- With a fake monotonic clock and controlled transport, `callDurationsMs`
  equals the scripted per-call durations in wave order, with reordered
  completion unchanged. A case mixes `attempted: false` results with attempted
  ones: length equals `callsDispatched`, so the array has no entry for the
  unattempted calls. Mutations: wall-clock instead of monotonic time; one entry
  per scheduled call instead of per dispatched call; completion order; omitting
  the cutoff entry.
- Exact split depths: an 8-unit batch that truncates, then both 4-unit halves
  truncate, gives `truncationSplits` 3 and `maxSplitDepth` exactly 2; one batch
  split once gives 1; no split gives 0. A 24-unit run where two first-level
  batches truncate in different waves gives `maxSplitDepth` 1. Mutations:
  counting total splits instead of depth; counting waves that contained a
  split; incrementing depth on a budget re-pack.
- Existing record, coverage, and diagnostics assertions pass unchanged, and a
  sentinel case shows these two fields hold only integers.

Commands: those in [Testing and acceptance](#testing-and-acceptance) above,
on the exact implementation revision.

### Amendment Boundaries

- **Always:** keep this amendment's two fields integer-only and derived from
  the injected clocks and scheduler state; they leave scheduling untouched.
- **Ask first:** add any other diagnostic field, include text, or change a
  limit.
- **Never:** record payload, reasoning, or error text, or let a diagnostic
  change an outcome.

### Companion W2 amendment

Reporting a number was Ask-first under
[W2 Amendment 4](SPEC-review-orchestration.md#amendment-4-boundaries). A
separate, L-tier W2 amendment,
[Amendment 5](SPEC-review-orchestration.md#diagnostic-amendment-5-assessment-failure-reason-and-analysis-timing)
(implemented and merged in PR #345), passes them to the fixed stderr line and
trace as bounded integers.

## Boundaries and open planning choices

- **Always:** honor approved M1/T5/C3 limits and provenance; bound work;
  retain independent successes and unresolved work; use the existing guard.
- **Ask first:** change approved contracts, workflow deadlines or model
  budgets; add a provider, dependency, or data category; loosen validation.
- **Never:** retry ordinary failures, other than one retry of a batch whose
  reply was rejected for its content; split a decision unit, infer successful
  review from incomplete analysis, publish raw model data, or retire the old
  reviewer before its separate cutover gates pass.

Planning must propose and obtain approval for initial request-count,
concurrency, and time budgets, publication reserve, the deterministic
scheduling, packing, re-preparation, and split order, and the exported
interface and M2 record field names. W2 decides whether a missing credential
fails execution when the inventory is proven empty. These are not evidence
of measured provider performance. No product scope change or numeric
threshold is approved by this draft.

## Execution selections and handoff

The user approved the M2 plan and `as-build auto` on 2026-11-07. Initial
ceilings are `limit:analysis.maxCalls` reserved calls,
`limit:analysis.maxConcurrentCalls` concurrent calls,
`limit:analysis.maxAnalysisMs` analysis, and a
`limit:analysis.publicationReserveMs` publication reserve. A supplied workflow
deadline clips the analysis deadline. These are operational limits, not measured
provider performance; W2 must reconcile them with its own deadline and wiring.

Amended (L11; approved by the maintainer on 2026-11-28,
[#383](https://github.com/andrewpucci/dependency-update-advisor/issues/383)):
`limit:analysis.maxAnalysisMs` is no longer a ceiling. The analysis deadline is
the supplied deadline less the publication reserve, and
`limit:analysis.maxAnalysisMs`, a copy of `limit:job.maxAnalysisTimeMs`, is the
least analysis time a run gets.

`analyzeDecisionUnits` accepts the inventory, trusted config, evaluation time,
credential and monotonic deadline. It returns ordered records, T5 coverage,
a separate analysis-unavailable flag, and bounded diagnostics. Each record
retains its C3 state and any validated M1 assessment. Work runs in deterministic
waves; local preparation-budget failures and response-length truncations use
ordered midpoint subdivision. When that work is done, each batch whose reply was
rejected for its content is sent once more, in inventory order. Cancellation and
deadlines preserve accepted independent results and leave other work explicit.
M1 validates each response; T5 and C3 retain the authoritative outcome. The
injected adapter is a trusted test seam, not an interface for binding arbitrary
provider replies.

M2 does not establish live provider behavior, current-head publication,
workflow credential wiring, packaging, adoption, parity, or cutover. The old
reviewer remains active until those separate gates pass.

## Rejected Reply Retry Amendment

**Status: approved for planning by the maintainer, 2026-12-26. The maintainer
approved the plan and its execution the same day. Implemented under
[#288](https://github.com/andrewpucci/dependency-update-advisor/issues/288),
issues #619 to #625. R1's caller is pinned to a revision that has it.** On
2026-12-26 a local no-write run of #579 with real model calls, on `f4cf911d`,
rejected 1 of 17 first replies as `reference`. The retry was accepted, and the
run ended as `success` with all 132 updates assessed. One citation had named the
wrong `side` of an upstream source, as in the #413 remeasure below. The plan
approval also
covers five passages the list under [Retry supersession](#retry-supersession)
does not name: the execution summary and timing contract item 1 in this spec,
the purpose text of `limit:analysis.maxCallsMax`, `CONTEXT.md` and the
capability map. One fresh-context review covered the first draft. Its fixes and
the wording of the three resolved questions have not been independently
reviewed. The approval includes the changes to approved text listed under
[Retry supersession](#retry-supersession): in this spec, the parent [provider
contract](SPEC-analysis-providers.md), M1, W2, G1 and the limit register. The
implementation changed that text. Effort tier: L. It supports the success case
of [#288](https://github.com/andrewpucci/dependency-update-advisor/issues/288).

### Retry problem and evidence

A review succeeds only when every unit is assessed. A reply that breaks one
validation rule in one row loses its whole batch, and before this amendment a
rejected batch was final. So one bad row failed the review, however many other
replies were valid.

Observed:

- **#579, 2026-12-26, `6d90fa71`.** Two local no-write runs of 131 updates made
  17 calls each. The first left 8 consecutive updates unassessed and ended as
  `failure`. That fits one rejected reply; its category was not recorded. The
  second accepted all 17 replies and ended as `success`.
- **#579, live runs.** On 2026-12-25 a run made 17 calls and assessed all 131
  updates. A run on 2026-12-21 also made 17 calls, but how many replies were
  accepted was not recorded
  ([limit register](SPEC-limit-register.md#change-default-evidence)).
- **#413 remeasure, `9998827`.** 1 of 14 replies was rejected as `reference`,
  on another PR's input. In one row, two citations named the wrong `side` of an
  upstream source. The other 7 rows had no failure
  ([record](https://github.com/andrewpucci/dependency-update-advisor/issues/413#issuecomment-7829975786)).
- **Replies vary at `temperature: 0`.** Before the #413 prompt change, three
  fresh runs on the same input left 8, 24 and 32 units unresolved.

These runs are too few, and their inputs too different, to give a rejection
rate.

Inferred, not measured: a second reply to the same request is often valid. The
evidence shows that whole runs differ, not that one rejected request succeeds
when it is sent again. For scale only: if 1 reply in 34 were rejected, each
independently, a run of 17 calls would lose a batch about 40% of the time, and
about 1.5% of the time with one retry. If the log lines of later runs show that
retries mostly fail, reconsider this amendment, starting with a changed request.

### Retry options compared

| Option                                | Can the review still succeed?                              | Extra calls                                            | Time                                         | Fail-secure coverage                                                                                       |
| ------------------------------------- | ---------------------------------------------------------- | ------------------------------------------------------ | -------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| **Retry the batch once (proposed)**   | Yes, if the second reply is valid                          | 1 per rejected batch, inside `limit:analysis.maxCalls` | About one wave for one or two rejections     | Same checks on every accepted reply. Units stay `rejected` if the retry fails                              |
| Keep valid rows, reject invalid units | No. The invalid unit is still unassessed                   | None                                                   | None                                         | Weaker: M1 would return part of a reply that failed validation, against its identity and references item 1 |
| Keep valid rows, retry invalid units  | Yes, if the second reply is valid                          | 1 smaller call per rejected batch                      | About one wave                               | Same weakening of M1, and more code in the validator                                                       |
| Split the batch and retry             | Yes, if both halves are valid                              | 2 per rejected batch, more if halves split again       | One wave for one rejection, more for several | Same checks. If a half fails, fewer units are lost                                                         |
| Leave as is                           | Only if a person reruns CI, which repeats the whole review | None in the run; a rerun repeats every call            | None                                         | Unchanged                                                                                                  |

Splitting helps when a batch is too large, which is the truncation case. A
wrong citation belongs to a row, and halving the batch leaves the same rows to
get right, at twice the calls. Keeping valid rows makes a failed review more
useful, but cannot make it succeed.

Keeping valid rows and retrying only the invalid ones is the closest
competitor. It costs less and does not ask again about valid rows, but M1 would
have to expose part of a rejected reply. Retrying with a changed request, such
as one that names the error, was also considered. It might succeed more often,
but it adds a second prompt to maintain, and there is no evidence yet that it is
needed.

### Retry decisions

1. **What is retried.** M2 sends a batch once more when its call was
   dispatched and M1 returned `failed`, bound to that batch, with category
   `json`, `schema`, `reference` or `policy`. These mean that a complete reply
   had wrong content. Nothing else is retried:
   - `envelope`, which includes `model_length` and refusals;
   - transport, HTTP, media type, response size, encoding, deadline and
     cancellation failures;
   - truncation, which keeps its split rule; and
   - a result not bound to its batch, or one whose units M2 finds mismatched,
     although both are recorded as `reference`. They mean a defect in this
     code, not a bad reply.
2. **Once.** A batch is retried at most once, and a retry is never split or
   retried. A rejected child of a truncation split is its own batch and may be
   retried once. No unit is in more than one retry.
3. **Same request.** The retry prepares the same units again and sends the same
   request, with the same `batchId`. It carries no part of the first reply and
   no validation message, so no model text enters a prompt. M1 still makes one
   request per invocation and rejects a reply whole.
4. **After all other work.** Retries start only when the queue of first
   attempts and split children is empty and every call has settled. They run
   in inventory order, in waves under `limit:analysis.maxConcurrentCalls`. So a
   retry never takes a call or time from a unit that has had no attempt, and
   the first pass sends exactly the calls it sends today. The cost is that a
   retry does not use a free slot in the last first-pass wave.
5. **Same limits.** Retries count against `limit:analysis.maxCalls` and stop at
   the analysis deadline and on cancellation, like any call. No limit value
   changes and none is added.
   `limit:analysis.maxCallsMax` keeps its value and formula; its basis becomes
   the most calls a run's first pass can need. A run that uses the cap in its
   first pass makes no retry. After a preparation failure other than `budget`,
   no retry is sent, because item 3 stops all dispatch.
6. **Only success changes a record.** If M1 validates the retry, its units
   become `assessed` with that reply's assessments. In every other case,
   including a retry that is never sent, the units keep their first record:
   `rejected`, attempted, with the first category and `batchId`. A retry that
   times out does not turn `rejected` into `unavailable`, and one stopped by
   the call cap does not become `call_budget`.
7. **Fail-secure.** The retry adds a second chance to reply, not a second
   standard. Every accepted reply passes the unchanged M1 validator, and
   deterministic findings, holds, ceilings and evidence gaps still come from
   T5 and C3. A unit with no validated reply still makes the review fail.

   A validated reply is never retried. A retry does ask again about every unit
   in the rejected batch, including units whose rows had no error. Their
   verdicts may change in either direction, within the C3 ceiling: a
   `merge_with_followups` in the discarded reply may come back as `merge`. A
   rerun of CI has the same effect today.

   One effect was put to the maintainer. A `policy` rejection covers a verdict above
   the ceiling, follow-ups or blockers that don't match the verdict, and a
   `do_not_merge` with no effective hold. In the last case the retry may return
   `merge`, and the review may succeed where it fails today. M1 already says
   that a model cannot create a blocker, so no authorized signal is lost, but
   the disagreement is then visible only in the diagnostics below. The
   maintainer accepted this on 2026-12-26
   ([question 1](#retry-resolved-questions)).

### Retry cost and time

These estimates use the default `limit:analysis.maxConcurrentCalls`.

- **#579.** One rejected reply makes 18 calls instead of 17. The first pass
  takes 9 waves, about 48 to 55 s each in the runs behind
  [K2](SPEC-limit-register.md#k2-the-call-cap-stays), and analysis can run to
  about 808 s after the job starts. One more wave fits.
- **Largest default PR.** `limit:packet.changes` units need 20 calls with no
  split, which leaves 12 for splits and then retries.
- **Every reply rejected.** Calls at most double, and never pass
  `limit:analysis.maxCalls`. For #579 that is 32 calls instead of 17. A model
  that never follows the contract costs this on every review.
- **Slow evidence.** When evidence uses its whole deadline, a large PR may have
  no time left. The retry is then not sent, or is cut at the deadline, and the
  review fails as it does today. A retry cut this way is still paid for.

### Rejection diagnostics

Before this amendment, neither the log nor the comment named the category of a
rejected batch when other batches succeeded. M2 returns `failureCategories`, but
`src/assessment.ts` drops it. It also misses a rejection that a retry fixed,
because the record then has no category.

1. M2's diagnostics add `callOutcomes`: one literal per entry of
   `callDurationsMs`, in the same order. It is `validated`, or the category M2
   settled the call with, from the closed list in
   [W2 Amendment 4](SPEC-review-orchestration.md#diagnostic-amendment-4-fixed-model-unavailable-reason)
   (`length` for a truncated call), or `unknown` for anything else.
2. M2's diagnostics add `retryCalls`: how many dispatched calls were retries.
   By decision 4 these are always the last entries.
3. `analysisTiming` carries both to the trace and the log line. The timing
   segment gains `, <n> retry` or `, <n> retries` when there were any, then
   `, not accepted: <category> <count>` when any call was not `validated`, with
   categories in alphabetical order, separated by commas. A run with neither
   keeps today's line exactly. A run that succeeds after a truncation split
   prints `not accepted: length 1`, because that call gave no assessment.

   ```text
   dependabot-review: published complete; analysis 3 calls (51144, 37441, 42310 ms), max split depth 0, 1 retry, not accepted: reference 1; status success.
   dependabot-review: published incomplete-evidence; analysis 4 calls (51144, 61234, 42310, 40127 ms), max split depth 0, 1 retry, not accepted: http-server 1, reference 2; status failure.
   ```

4. Neither field reaches the comment, the status or `ReviewHandoff`, and
   neither changes an outcome. They hold fixed literals and integers only.

A category narrows the cause but does not name the broken rule: `reference`
covers unit, member, source, side, category and context checks. #413 needed
field paths to find its cause.

### Retry supersession

This amendment changes:

- **[Provider contract](SPEC-analysis-providers.md) requirement 6:** "Malformed
  JSON, schema violations, ... do not trigger a model retry" keeps transport,
  HTTP and timeout failures, and allows one retry of a reply rejected for its
  content.
- **This spec:**
  - item 5, "No other dispatched failure causes a retry or split", and its
    list entries for malformed replies and validation failures;
  - item 11's field list, which gains `callOutcomes` and `retryCalls`;
  - the state mapping row for `json`, `schema`, `reference` and `policy`, which
    applies after the retry; `envelope` is unchanged;
  - the test bullet that says malformed and schema failures never retry;
  - "Never: retry ordinary failures", which gains this one exception; and
  - item 4 of the timing diagnostics contract, "Both fields are integers only",
    and that amendment's boundary "keep the new fields integer-only ... leave
    scheduling untouched", with its check that "only integers are added". All
    three still describe only its own two fields.
- **[M1](SPEC-mistral-transport.md):** the handoff row for output validation,
  which points to this retry. Its Transport item 4, whole-batch rejection and
  validator do not change.
- **[W2 Amendment 4](SPEC-review-orchestration.md#diagnostic-amendment-4-fixed-model-unavailable-reason):**
  item 1, "No other outcome carries a reason", and the item 8 check that
  `complete` and `incomplete-evidence` carry none. Both stand for
  `ModelUnavailableReason`. `callOutcomes` uses the same literals but is not
  that reason, and it may appear with any outcome that carries timing.
- **[W2 Amendment 5](SPEC-review-orchestration.md#diagnostic-amendment-5-assessment-failure-reason-and-analysis-timing):**
  item 2's `analysisTiming` fields; item 3's "copies only the integer fields",
  which becomes the integers and the closed literals, with the check that
  repeats it; item 4's line forms; item 5, whose bound on the line covers the
  new literals; and the boundary "copy M2's integers unchanged", which gains the
  literals.
- **[G1](SPEC-review-publication.md) requirement 14:** `<analysis timing>` has
  the new form. The line table does not change.
- **[Limit register](SPEC-limit-register.md) section 5:** the Q17(a) paragraph,
  which defines `limit:analysis.maxCallsMax` as the calls a run needs, becomes
  the calls its first pass needs. The register descriptions of
  `limit:analysis.maxCalls` and `limit:analysis.maxCallsMax` change with it, as
  does the budget guide. The first also says that the cap can stop a retry, in
  which case units stay `rejected` and do not report `call_budget`.

### Retry success criteria

Each check runs offline with scripted replies, is written first, and is shown
failing on the prior code or a named mutation. Those marked M1 go through the
real M1 validator with an injected `fetch`.

1. **Recovery (M1).** In a run of several batches, one reply has one row with
   an upstream citation under a wrong category, and the second reply to that batch
   is valid. Every unit is `assessed`, each unit has one record in inventory
   order, one extra call is made, and the assessment outcome is `complete`.
2. **Same request (M1).** The two request bodies for the retried batch are
   byte-identical, and a sentinel in the first reply appears in no later
   request, result or diagnostic.
3. **Categories.** Each of `json`, `schema`, `reference` and `policy` causes
   exactly one retry. Each other attempted category causes none, and neither do
   an unbound result nor a validated result with mismatched units.
4. **Once.** A batch rejected twice makes two calls and keeps its first
   category, also when the second category differs. A rejected child of a
   truncation split is retried once.
5. **First record stands.** A retry that ends in transport failure, HTTP
   failure, `envelope`, `length`, deadline, cancellation, an unbound result or
   mismatched units leaves the first record unchanged, and `length` causes no
   split. So does one that reports `attempted: false`, which is not counted in
   `callsDispatched`, `retryCalls` or `callOutcomes`.
6. **First pass unchanged.** For the same scripted replies, the first-pass
   calls and their order equal those of the prior code, including a truncation
   in the same wave as a rejection. No retry starts before the last
   first-pass call settles.
7. **Limits.** With no call left after the first pass, or the deadline passed,
   or the run cancelled, or after a preparation failure other than `budget` in
   the last queued batch, no retry is sent and the units stay `rejected` with
   their first category. With one call left and two rejected batches, only the
   first in inventory order is retried. Retries never exceed
   `limit:analysis.maxConcurrentCalls`.
8. **Fail-secure.** For any scripted first and second replies, a unit is
   `assessed` only if a validated reply contains it, and every other unit has
   the record the prior code gives it. In a unit with two effective holds, a
   valid retry that explains only one leaves the other visible. A run with
   one batch rejected twice is not `complete`.
9. **Order.** Completion order within a wave changes neither the retries sent
   nor the final records.
10. **Diagnostics.** `callOutcomes`, `callDurationsMs` and `callsDispatched`
    have equal lengths. A recovered run reports the rejected call's category
    and `retryCalls` 1. The printed line matches the form above for no failure,
    one retry, two retries and mixed categories; a category outside the closed
    list prints as `unknown`; and the shipped bundle prints the new form.
    Comment, status and `ReviewHandoff` are unchanged by the fields.

Named mutations that must each fail a check: retrying `envelope` or an HTTP
category; retrying an unbound result; retrying after a
non-`budget` preparation failure; retrying twice; splitting a truncated
retry; putting a retry in the first-pass queue; recording an unsent retry as
`call_budget`; replacing the first record with the retry's failure; adding the
validation category to the retry request; not counting retries against the call
cap; dropping the rejected call from `callOutcomes`; and printing an unlisted
category.

The commands are those in [Testing and acceptance](#testing-and-acceptance),
plus `npm run check:limits` and `npm run build`. These checks do not show how
often a live retry succeeds. The next approved live run records that through
the log line.

### Retry boundaries

- **Always:** validate every reply with the unchanged validator; keep a unit
  `rejected` unless a validated reply contains it; run retries last.
- **Ask first:** retry another category; allow a second retry; change the
  request on a retry; add a limit or change one; show these diagnostics in the
  comment or status; make a paid run.
- **Never:** accept part of a rejected reply; send a reply or a validation
  message back to the model; retry a validated verdict; or log model text,
  aliases, field values or URLs.

### Retry out of scope

- Changing the prompt or a validation rule to make rejections rarer.
- The recovery text in the comment for units that stay `rejected`.
- Retrying transport, rate-limit or server failures.

### Retry resolved questions

1. **Retry `policy` rejections?** **Resolved 2026-12-26:** the maintainer
   chose yes. A reply with follow-ups on a `merge` verdict is a formatting
   slip that a second reply can fix. The alternative excludes the whole
   category. That would keep some unauthorized `do_not_merge` verdicts failing
   the review, but not all: validation stops at the first error, so an earlier
   `schema` or `reference` error hides the disagreement. No recorded rejection
   was `policy`.
2. **Cap retries below the call cap?** **Resolved 2026-12-26:** the maintainer
   chose no separate cap. `limit:analysis.maxCalls` already bounds the cost,
   and a new limit needs a register entry and a basis that two runs cannot
   give. A cap would save money only when many replies are rejected.
3. **Name the broken rule as well as the category?** **Resolved 2026-12-26:**
   the maintainer chose the category only. A fixed literal per validator
   check, such as `reference-side`, would have explained the #413 rejection,
   but it changes M1's result type and every check. Add it if `reference`
   rejections continue.

[a4-309]: SPEC-review-orchestration.md#diagnostic-amendment-4-fixed-model-unavailable-reason
