# Spec: G1 Review Publication and Production Claim Backend

Status: draft, 2026-12-17. Not approved. Supporting contract
`review-publication` in the
[W2 supporting-contract map](SPEC-review-orchestration.md), scoped to
[G1 #282](https://github.com/andrewpucci/dependency-update-advisor/issues/282),
the gate for the R1 live trial
([#27](https://github.com/andrewpucci/dependency-update-advisor/issues/27),
[R1 spec](SPEC-adoption-self.md)). On 2026-12-17 the maintainer chose
the claim backend (an Actions concurrency group per PR) and the claim record
(the source run in T2's status description); both are Ask-first under
[W2's Boundaries](SPEC-review-orchestration.md#boundaries). Effort tier: L,
because it amends approved A1, W1, W2, T1, and T2 text, the shared
workflow's shape, and W2's exported `ClaimStore` interface.

The approved [shared-review contract](SPEC-shared-review.md),
[action package](SPEC-action-package.md) (A1),
[event verification](SPEC-event-verification.md) (T1),
[execution status](SPEC-execution-status.md) (T2),
[managed comments](SPEC-managed-comments.md) (T3),
[reusable workflow](SPEC-reusable-workflow.md) (W1), and
[review orchestration](SPEC-review-orchestration.md) (W2) remain
authoritative except where [Amendments](#amendments) names a change.

## Objective

W2 ends at a redacted publication handoff, and its startup always exits
with the not-wired code without writing. This contract adds the publisher:
for a fresh, owned handoff it writes the advisory `dependabot-review` status
and the managed comment in the order T2 and T3 already define, rechecking
freshness and ownership before every write. It also supplies the production
`ClaimStore` that T1 and W2 require, built from GitHub state the reviewer
already writes, with no new service, secret, or App permission.

The users are consumer maintainers, who see one advisory status and one
managed comment per current PR head, and the R1 live trial, which needs a
successful current-head review, an invalid-config failure that keeps the
older comment, and stale-run rejection.

## Decisions

1. **Serialization.** The shared workflow's `review` job sets a concurrency
   group per consumer repository and PR, with `cancel-in-progress` false.
   GitHub runs at most one job in a group at a time, so the claim's
   read-then-write runs serialized. This replaces W1's rule that no
   `concurrency` key exists.
2. **Claim record.** The `dependabot-review` status on the bound head is the
   claim record. Its description carries the source CI run ID and attempt;
   its target URL already names the reviewer run attempt (T2). `pending`
   means claimed; `success` or `failure` means completed. No other storage
   exists, so retention is GitHub's status retention and consumers configure
   nothing.
3. **Supersession.** A newer CI attempt or a moved head waits in the
   concurrency queue while an older owner runs. The older owner never sees a
   newer claim; it stops through T1's freshness check, which already reads
   the run's latest attempt and the PR's current head before every write.
4. **Recovery.** An owner that dies after `pending` leaves its identity
   claimed. As T1 already requires, recovery is a new CI attempt, never a
   rerun of the reviewer job for the same identity.
5. **Live switch.** The action at the publication commit publishes. A
   consumer stays no-write by pinning an earlier commit, as R1 assumption 2
   already plans. No input or flag selects rehearsal; the rehearsal sink
   remains a test dependency.

## Requirements

1. **Group key.** The `review` job's concurrency group is a fixed prefix
   unique to this workflow, the consumer repository ID, and the number of
   the `workflow_run` event's first PR association, or the source run ID
   when it has none. The key only groups runs: T1 still verifies every
   identity, and it rejects an event with no or several associations before
   any write. The job sets `cancel-in-progress: false` and `queue: max`,
   which keeps pending runs up to GitHub's documented maximum, processed
   first in, first out, instead of the default that replaces a pending run
   ([Open Question 2](#open-questions)).
2. **Claim record format.** T2's exact descriptions gain a fixed suffix
   ` (CI run <id>, attempt <n>)` after any stale-comment suffix, where both
   values are positive safe integers from the T1 binding. Nothing else is
   interpolated. The longest description stays within GitHub's
   status-description limit, and a test pins that length.
3. **Replay read.** For a verified binding, read the latest
   `dependabot-review` status on the bound head with one bounded request
   (GitHub's combined status for a ref), using `github-token`
   ([Open Question 3](#open-questions)). Return:
   - `unseen` when no such status exists, or its recorded identity differs
     from the binding's;
   - `claimed` when it is `pending` with this identity;
   - `completed` when it is `success` or `failure` with this identity;
   - an error, never `unseen`, when the read fails or is malformed, or a
     `dependabot-review` description does not parse.
4. **Trust in the record.** Anyone who can write statuses on the consumer
   can write a `dependabot-review` status; they are inside the consumer's
   trust boundary. A record can therefore only deny: an unparseable or
   unexpected latest record stops the run without a write, and no record
   ever authorizes a write on its own.
5. **`ClaimStore` mapping.** Each method of W2's `ClaimStore`:
   - `replay`: requirement 3.
   - `claim`: with replay state `unseen` and a fresh T1 binding, the T2
     `pending` write carrying the claim record. A rejected or uncertain
     pending write is a T2 status-write error: the job fails, no comment is
     mutated, and the identity is treated as claimed. `owner` is the
     reviewer run ID and attempt; `generation` is the source run attempt,
     and nothing orders claims by it.
   - `read`: answered in-process, so the pipeline's per-request and timer
     ownership checks add no request. It reports `owned` until this process
     completes or abandons the claim. Under the concurrency group no other
     reviewer run can claim this PR meanwhile.
   - `confirm` (new): the remote ownership read of requirement 6, called by
     the publisher before every write after `pending`.
   - `complete`: marks the in-process claim completed after the terminal
     status is confirmed; the terminal status is the durable record.
   - `abandon`: marks the in-process claim lost. The durable record stays
     `pending`, so the identity stays claimed (decision 4).
6. **Ownership before each write.** Before the comment write and the
   terminal status write, `confirm` requires that the latest
   `dependabot-review` status on the bound head carries this identity and
   this reviewer run's target URL, and T1's freshness check passes.
   Anything else is lost or obsolete, and the publisher stops without
   writing.
7. **Write order.** Follow T3's
   [publication gates and order](SPEC-managed-comments.md#publication-gates-and-order),
   T2's [state selection](SPEC-execution-status.md#state-selection), and the
   parent's amended requirement 7: pending, then at most one comment create
   or update, then `success` only after the comment is confirmed current, or
   `failure`. A failure-status-only handoff writes no comment. Each status
   write is attempted once; W2's always-run failure attempt is the only
   recovery.
8. **Step summary.** When the handoff's body is the decision digest, write
   the full review to the job's step summary, bounded by
   `limit:github.stepSummary.maxBytes`, and only after the comment is
   recorded. The trace keeps only the summary's byte length and digest
   (W2 requirement 7, L11 amendment).
9. **Credentials.** `github-token` performs every read, including the claim
   reads. Only the publisher receives the App token, and it sends it only to
   the fixed GitHub API origin for the status and comment writes and T3's
   comment reads. Collectors, source context, registries, and M1/M2 never
   receive it (W2 requirement 3).
10. **Exit and diagnostics.** A recorded publication, `skipped`, or obsolete
    result exits successfully; every T2/T3 error result fails the job, as
    T2 already requires. A1's self-check exit is unchanged. Stderr and traces
    keep W2's fixed, redacted forms: no response body, error text, URL,
    credential, or payload.

## Amendments

Each takes effect only when this spec is approved:

- **A1 entry stub:** the not-wired exit is replaced by requirement 10's
  exits. The self-check exit and its redaction stay.
- **W1 requirement 10 and the shape rule (requirement 9):** the `review`
  job gains exactly one `concurrency` key with the group,
  `cancel-in-progress: false`, and `queue: max` of requirement 1. No
  `concurrency` at workflow or step level. The workflow's `permissions`
  gain `statuses: read` for `github-token`. W1's structural test is updated
  to require both.
- **W2 Assumption 4:** production claim storage needs no consumer storage,
  credential, or retention setting; `repo-adoption` adds nothing for it.
- **W2 requirement 5:** a read-then-write claim is allowed under the
  concurrency group. An older owner observes lost or obsolete before every
  write, through requirement 6.
- **W2 `ClaimStore`:** gains `confirm`, and `read` becomes in-process, as
  requirement 5 maps. The test store implements both.
- **W2 requirement 8, Success Criterion 4, and the shipped-bundle no-write
  guard (M1 amendment item 8, W2 Amendments 6 and 7):** the rehearsal is a
  test sink and an earlier pinned commit, not a runtime mode. The shipped
  bundle's startup test replaces its no-write guard with a write-set check:
  the only writes are the publisher's ordered status and comment writes with
  the App token, and the only status read is the read-token claim read. Its
  existing exemptions for the model call, the OSV query, and the tag
  existence query are kept.
- **W2 Testing Strategy row "Duplicate, simultaneous, replacement,
  abandoned claims":** duplicate is a replay skip; simultaneous is prevented
  by the concurrency group (W1 shape test and Success Criterion 4);
  replacement is a queued newer attempt that runs after an older owner stops
  as obsolete; abandoned leaves `pending`, recovered by a new CI attempt.
- **T1 [Reruns and replay state](SPEC-event-verification.md#reruns-and-replay-state):**
  replay state comes from the claim record of requirement 3.
- **T2 descriptions:** the suffix of requirement 2, and receipts validate
  the full description including it.

## Commands

```sh
npm ci
npm run lint
npm run format:check
npm run check
npm run check:limits
npx vp test run
npm run build
git diff --exit-code
git diff --check
```

## Project Structure

```text
src/claims.ts           -> production ClaimStore over the status record (new)
src/claims.test.ts      -> replay, claim, confirm, record-parsing tests (new)
src/publication.ts      -> publisher: handoff to T2/T3 writes, summary (new)
src/publication.test.ts -> ordering, freshness, ownership, failure tests (new)
src/review.ts           -> ClaimStore gains confirm; test store updated
src/status.ts           -> T2 description suffix and receipt validation
src/startup.ts          -> wires the publisher; not-wired exit removed
.github/workflows/dependabot-review.yml -> concurrency and statuses: read
tests/                  -> W1 shape test; shipped-bundle write-set check
```

Planning selects exact exports and may merge files, but may not duplicate
T2/T3 validation or weaken a bounded read.

## Code Style

Follow W2: strict TypeScript, injected dependencies, frozen boundary values,
and tagged results.

```ts
const state = await claims.confirm(claim);
if (state.kind !== 'owned') return { kind: 'obsolete', reason: 'ownership' };
const fresh = await reverifyReviewBinding(binding, reads);
if (fresh.kind !== 'fresh') return { kind: 'obsolete', reason: fresh.kind };
return publishManagedComment(request, dependencies);
```

## Testing Strategy

Source-adjacent `vite-plus/test` tests with injected transport, clock, and
App-token sentinel. Every failure test asserts that stderr and traces omit
the sentinel, response bodies, and URLs.

| Scenario                                          | Required assertion                                                        |
| ------------------------------------------------- | ------------------------------------------------------------------------- |
| Complete, fresh, owned                            | pending, then comment, then success; one write each, in order.            |
| Invalid config or model unavailable               | pending, then failure; no comment mutation.                               |
| Same identity redelivered or reviewer rerun       | Replay `claimed` or `completed`; skipped with no write.                   |
| Newer CI attempt or moved head during the run     | Older owner stops before its next write; no success for the old head.     |
| Latest status unparseable, unexpected, unreadable | No write; never `unseen`; job outcome per requirement 4 or 10.            |
| Pending write rejected or uncertain               | Job fails; no comment mutation; identity treated as claimed.              |
| Comment write fails after pending                 | Failure status attempted once; no success.                                |
| Success write fails after a recorded comment      | `pending` remains and the job fails (parent requirement 7).               |
| Pipeline ownership checks                         | `read` makes no request; `confirm` makes exactly one before each write.   |
| Digest body                                       | Step summary written after the comment, within its limit; trace has hash. |
| Description lengths                               | Longest suffixed description fits GitHub's limit.                         |
| Shipped bundle                                    | Writes equal the publisher's ordered write set; nothing else writes.      |

Named mutations that must fail a test: inferring `unseen` from a failed or
unparseable read; skipping `confirm` before the comment or terminal write;
writing success before the comment is confirmed; sending the App token to a
collector, a read, or another origin; removing the concurrency key, its
`queue: max`, or setting `cancel-in-progress: true`; a shipped bundle that
writes a status or comment outside the publisher's order.

A fresh-context reviewer confirms that these checks reject plausible wrong
implementations before execution.

## Boundaries

- **Always:** recheck freshness and ownership before every write; write only
  to the bound head; keep `dependabot-review` advisory; keep the App token
  inside the publisher; record exact verification in the issue or PR.
- **Ask first:** add a service, secret, or App permission; change the
  status context, descriptions beyond requirement 2, or managed marker;
  change the concurrency settings; make the status required; enable a
  consumer other than R1 before the R1 trial passes.
- **Never:** infer `unseen` from a failed read or a missing comment; write
  for a skipped, stale, or unowned result; retry a status write outside W2's
  always-run failure; expose a credential or payload; present a rehearsal
  as live.

## Success Criteria

1. Requirements 1 to 10 hold, with the Testing Strategy scenarios and named
   mutations as automated checks.
2. The amended W1 shape test requires the job-level concurrency settings and
   `statuses: read`.
3. The R1 live trial
   ([#288](https://github.com/andrewpucci/dependency-update-advisor/issues/288))
   records a successful current-head status and comment, an invalid-config
   failure that keeps the older comment, and stale-run rejection. Its
   evidence lives in the R1 issue and PR.
4. Before that trial, planning confirms on a controlled run that two
   reviewer runs in one group never overlap inside the reusable workflow and
   that `queue: max` keeps both.

## Out of Scope (Deferred)

- An external store with a true conditional write: unnecessary unless the
  concurrency guarantee proves insufficient.
- Recovering a dead owner without a new CI attempt: T1 forbids it.
- Adopting consumers other than R1: `repo-adoption`.

## Open Questions

1. **Concurrency inside a reusable workflow.** GitHub documents at most one
   running job per group, the `queue` property, and FIFO processing, but the
   workflow syntax page does not say how a called workflow's job-level group
   behaves. Planning verifies it with a controlled run (Success Criterion 4).
2. **`queue: max`.** Added after the backend choice, once the docs were read
   verbatim. With the default queue, a newer pending run is replaced by any
   later one: CI runs for successive Dependabot pushes can finish out of
   order while a review holds the group, and a manual reviewer rerun can
   also replace a pending run, so a current head could go unreviewed until
   CI runs again. `queue: max` keeps pending runs up to GitHub's documented
   maximum, and older ones stop as obsolete. Recommended; confirm.
3. **Claim-read credential.** The draft reads the claim record with
   `github-token`, adding `statuses: read` to the workflow's permissions, so
   the App token stays out of T1's replay read and W2 requirement 3 is
   unchanged. The alternative is reading with the App token, which keeps
   W1's permissions but amends W2 requirement 3. Recommended; confirm.
4. **Newer run at the same head (pre-existing).** T1's freshness catches a
   newer attempt of the same CI run and a moved head, but not a different
   CI run at the same head, which closing and reopening a PR can create.
   Requirement 3 treats a differing recorded identity as `unseen`, so a
   delayed older run can overwrite a newer completed record at that head
   with its own CI conclusion. W2's test store behaves the same way, so this
   is not a regression. Decide whether this spec closes it (for example by
   comparing source run IDs) or records it as a known limit.
