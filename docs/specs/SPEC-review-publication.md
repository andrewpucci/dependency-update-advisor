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
because it amends approved W1, W2, T1, and T2 text and the shared workflow's
shape.

The approved [shared-review contract](SPEC-shared-review.md),
[event verification](SPEC-event-verification.md) (T1),
[execution status](SPEC-execution-status.md) (T2),
[managed comments](SPEC-managed-comments.md) (T3),
[reusable workflow](SPEC-reusable-workflow.md) (W1), and
[review orchestration](SPEC-review-orchestration.md) (W2) remain
authoritative except where [Amendments](#amendments) names a change.

## Objective

W2 ends at a redacted publication handoff, and its startup always exits
without writing. This contract adds the publisher: for a fresh, owned
handoff it writes the advisory `dependabot-review` status and the managed
comment in the order T2 and T3 already define, rechecking freshness and
ownership before every write. It also supplies the production `ClaimStore`
that T1 and W2 require, built from GitHub state the reviewer already writes,
with no new service, secret, or App permission.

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
6. **Claim reads use the App token.** The claim store is part of the
   publisher, so it reads statuses with the App token, whose `statuses:
   write` permission covers reads. The workflow's `github.token` permissions
   do not change. See [Open Questions](#open-questions).

## Requirements

1. **Group key.** The concurrency group is a fixed prefix unique to this
   workflow, the consumer repository ID, and the PR number from the
   `workflow_run` event's single PR association. An event with no or several
   associations uses its run ID instead, so it serializes with nothing and
   T1 rejects it before any write. The key is a grouping hint only; T1
   still verifies every identity it contains.
2. **Claim record format.** T2's exact descriptions gain a fixed suffix
   ` (CI run <id>, attempt <n>)` after any stale-comment suffix, where both
   values are positive safe integers from the T1 binding. Nothing else is
   interpolated. The longest description stays within GitHub's
   status-description limit, and a test pins that length.
3. **Replay read.** For a verified binding, read the latest
   `dependabot-review` status on the bound head with one bounded request
   (GitHub's combined status for a ref). Return:
   - `unseen` when no such status exists, or its recorded identity differs
     from the binding's;
   - `claimed` when it is `pending` with this identity;
   - `completed` when it is `success` or `failure` with this identity;
   - an error, never `unseen`, when the read fails, is malformed, is
     paginated past the bound, or the record's description does not parse.
4. **Foreign records.** A `dependabot-review` status not created by the
   configured App can only deny: it never yields `claimed` ownership for
   this run and never authorizes a write. If the latest record is foreign,
   the claim is lost and the run stops without a write. Planning verifies
   which endpoint returns the status creator; if the combined read does not,
   the read uses the commit statuses list with the same bound.
5. **Claim.** With replay state `unseen` and a fresh T1 binding, the T2
   `pending` write with the claim record is the claim. An unconfirmed or
   uncertain pending write is a status-write error under T2: the job fails,
   no comment is mutated, and the identity is treated as claimed.
6. **Ownership read.** Before every later write, ownership holds only when
   the latest `dependabot-review` status on the bound head carries this
   identity and this reviewer run's target URL, and T1's freshness check
   passes. Anything else is `lost` or obsolete, and the publisher stops
   without writing.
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
9. **Credentials.** Only the publisher and its claim store receive the App
   token, and they send it only to the fixed GitHub API origin for the
   statuses and comments endpoints. Collectors, source context, registries,
   and M1/M2 never receive it (W2 requirement 3).
10. **Exit and diagnostics.** A recorded publication, `skipped`, or obsolete
    result exits successfully; every T2/T3 error result fails the job. Stderr
    and traces keep W2's fixed, redacted forms: no response body, error
    text, URL, credential, or payload.

## Amendments

Each takes effect only when this spec is approved:

- **W1 requirement 10 and the shape rule (requirement 9):** the `review`
  job gains exactly one `concurrency` key with the group of requirement 1
  and `cancel-in-progress: false`. No other new key, and no `concurrency`
  at workflow or step level. W1's structural test is updated to require it.
- **W2 Assumption 4:** production claim storage needs no consumer storage,
  credential, or retention setting; `repo-adoption` adds nothing for it.
- **W2 requirement 5:** a read-then-write claim is allowed under the
  concurrency group of this spec. An older owner observes `lost` or obsolete
  before every write, through the ownership read of requirement 6.
- **W2 requirement 8 and Success Criterion 4:** the no-write rehearsal is a
  test sink and an earlier pinned commit, not a runtime mode.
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
src/claims.ts              -> production ClaimStore over the status record (new)
src/claims.test.ts         -> replay, claim, ownership, foreign-record tests (new)
src/publication.ts         -> publisher: handoff to T2/T3 writes, step summary (new)
src/publication.test.ts    -> ordering, freshness, ownership, failure tests (new)
src/status.ts              -> T2 description suffix and receipt validation
src/startup.ts             -> wires the publisher in place of the rehearsal sink
.github/workflows/dependabot-review.yml -> job-level concurrency group
tests/                     -> W1 structural test update
```

Planning selects exact exports and may merge files, but may not duplicate
T2/T3 validation or weaken a bounded read.

## Code Style

Follow W2: strict TypeScript, injected dependencies, frozen boundary values,
and tagged results.

```ts
const state = await claims.read(claim);
if (state.kind !== 'owned') return { kind: 'obsolete', reason: 'ownership' };
const fresh = await reverifyReviewBinding(binding, reads);
if (fresh.kind !== 'fresh') return { kind: 'obsolete', reason: fresh.kind };
return publishManagedComment(request, dependencies);
```

## Testing Strategy

Source-adjacent `vite-plus/test` tests with injected transport, clock, and
App-token sentinel. Every failure test asserts that stderr and traces omit
the sentinel, response bodies, and URLs.

| Scenario                                        | Required assertion                                                        |
| ----------------------------------------------- | ------------------------------------------------------------------------- |
| Complete, fresh, owned                          | pending, then comment, then success; one write each, in order.            |
| Invalid config or model unavailable             | pending, then failure; no comment mutation.                               |
| Same identity redelivered or reviewer rerun     | Replay `claimed` or `completed`; skipped with no write.                   |
| Newer CI attempt or moved head during the run   | Older owner stops before its next write; no success for the old head.     |
| Latest status foreign, malformed, or unreadable | No write; never `unseen`; job outcome per requirement 4 or 10.            |
| Pending write rejected or uncertain             | Job fails; no comment mutation; identity treated as claimed.              |
| Comment write fails after pending               | Failure status attempted once; no success.                                |
| Success write fails after a recorded comment    | `pending` remains and the job fails (parent requirement 7).               |
| Digest body                                     | Step summary written after the comment, within its limit; trace has hash. |
| Description lengths                             | Longest suffixed description fits GitHub's limit.                         |

Named mutations that must fail a test: inferring `unseen` from a failed or
foreign read; omitting the ownership read before the comment or terminal
write; writing success before the comment is confirmed; sending the App
token to a collector or another origin; removing the concurrency key or
setting `cancel-in-progress: true`.

A fresh-context reviewer confirms that these checks reject plausible wrong
implementations before execution.

## Boundaries

- **Always:** recheck freshness and ownership before every write; write only
  to the bound head; keep `dependabot-review` advisory; keep the App token
  inside the publisher; record exact verification in the issue or PR.
- **Ask first:** add a service, secret, or App permission; change the
  status context, descriptions beyond requirement 2, or managed marker;
  set `cancel-in-progress: true`; make the status required; enable a
  consumer other than R1 before the R1 trial passes.
- **Never:** infer `unseen` from a failed read or a missing comment; write
  for a skipped, stale, or unowned result; retry a status write outside W2's
  always-run failure; expose a credential or payload; present a rehearsal
  as live.

## Success Criteria

1. Requirements 1 to 10 hold, with the Testing Strategy scenarios and named
   mutations as automated checks.
2. The amended W1 structural test requires the job-level concurrency group.
3. The R1 live trial ([#288](https://github.com/andrewpucci/dependency-update-advisor/issues/288))
   records a successful current-head status and comment, an invalid-config
   failure that keeps the older comment, and stale-run rejection. Its
   evidence lives in the R1 issue and PR.
4. Before that trial, planning confirms on a controlled run that two
   reviewer runs in one group never overlap inside the reusable workflow.

## Out of Scope (Deferred)

- An external store with a true conditional write: unnecessary unless the
  concurrency guarantee proves insufficient.
- Recovering a dead owner without a new CI attempt: T1 forbids it.
- Adopting consumers other than R1: `repo-adoption`.

## Open Questions

1. **Concurrency inside a reusable workflow.** GitHub documents at most one
   running job per group, but the pages read do not say how a called
   workflow's job-level group behaves, and some of those guarantees were read
   from a summary of the page. Planning verifies this against the full docs
   and a controlled run (Success Criterion 4).
2. **Pending replacement.** By default a newly queued run replaces a pending
   one, and GitHub does not guarantee queue order. A delayed older event
   could replace a newer pending attempt, then stop as obsolete, leaving the
   head without a review until CI runs again. That fails safe (no false
   success); the maintainer decides whether that is acceptable or whether a
   larger queue setting is worth verifying.
3. **Claim-read credential.** Decision 6 reads statuses with the App token
   rather than adding `statuses: read` to `github.token`. Confirm, or choose
   the read token and amend W1's permissions.
4. **Run-number ordering.** GitHub does not document `run_number` as
   monotonic, so nothing here orders claims by it; ownership rests on the
   status record and T1 freshness. W2's `generation` field carries the source
   run attempt and no ordering depends on it.
