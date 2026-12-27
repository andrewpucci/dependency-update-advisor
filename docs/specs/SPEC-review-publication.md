# Spec: G1 Review Publication and Production Claim Backend

Status: approved for planning, 2026-12-19; the user approved this spec as of
commit 0850fda, after fourteen fresh-context reviews. After Task 2's probe,
[#563](https://github.com/andrewpucci/dependency-update-advisor/issues/563),
the user changed requirement 3's App read to the App token
([Open Question 3](#open-questions)) and approved the amended spec as of
commit 8e5d5f4 on 2026-12-19, after seven fresh-context reviews of the
amendment. After Task 3's captures,
[#564](https://github.com/andrewpucci/dependency-update-advisor/issues/564),
the user chose on 2026-12-20 to give the comment list a response bound of its
own and a page-size ladder in requirement 13
([Open Question 4](#open-questions)) and approved the amended spec as of
commit 3a57d26 on 2026-12-20, after two fresh-context reviews of the
amendment. Supporting contract
`review-publication` in the
[W2 supporting-contract map](SPEC-review-orchestration.md), scoped to
[G1 #282](https://github.com/andrewpucci/dependency-update-advisor/issues/282),
the gate for the R1 live trial
([#27](https://github.com/andrewpucci/dependency-update-advisor/issues/27),
[R1 spec](SPEC-adoption-self.md)). Effort tier: L, because it amends
approved shared-review, A1, W1, W2, T1, T2, and T3 text, the limit register,
the shared workflow's shape, and W2's exported interfaces.

Execution approval: the user approved the 15-task plan on 2026-12-19, tracked
as [#562](https://github.com/andrewpucci/dependency-update-advisor/issues/562) to
[#576](https://github.com/andrewpucci/dependency-update-advisor/issues/576), and
invoked `as-build auto` the same day, asking for as few PRs as possible. That
authorizes implementation, per-task commits, and PRs. It doesn't authorize the
live writes in the platform probes and register measurements, posting to #282,
or merging the switch to live; each needs its own yes.

The maintainer made these choices on 2026-12-17, each Ask-first under
[W2's Boundaries](SPEC-review-orchestration.md#boundaries) or an approved
spec:

1. The claim backend is an Actions concurrency group per PR.
2. The claim record is the source run in T2's status description.
3. The publisher reads statuses and comments with the App token.
4. The always-run `failure` attempt is in-process.
5. The App's identity comes from the app-token step's `app-slug` output.
6. The job timeout's hard maximum is capped at the App token's lifetime
   (2026-12-18).
7. A rerun that finds its identity still `pending` from an earlier attempt
   fails with a fixed diagnostic instead of passing (2026-12-19).
8. A run that becomes obsolete after its pending write, while its head is
   still the PR head and no newer source attempt exists, fails with the
   same diagnostic instead of passing (2026-12-19).
9. Choice 8 excludes merged and closed PRs: a run that finds its PR merged
   or closed after pending passes with no write, since no new CI attempt
   could replace its `pending` (2026-12-19). Choice 8 therefore covers a
   retargeted PR or a moved merge base, and only before a terminal status
   is confirmed.
10. The default of `limit:workflow.dependabotReview.review.timeoutMinutes` rises
    to the smallest whole number of minutes at which the publication reserve
    leaves the slowest case at least one model call of analysis time; the
    register entry records the value (2026-12-19).

The approved [shared-review contract](SPEC-shared-review.md),
[action package](SPEC-action-package.md) (A1),
[event verification](SPEC-event-verification.md) (T1),
[execution status](SPEC-execution-status.md) (T2),
[managed comments](SPEC-managed-comments.md) (T3),
[reusable workflow](SPEC-reusable-workflow.md) (W1),
[review orchestration](SPEC-review-orchestration.md) (W2), and the
[limit register](SPEC-limit-register.md) remain authoritative except where
[Amendments](#amendments) names a change.

## Objective

W2 ends at a redacted publication handoff, and its startup always exits
with the not-wired code without writing. This contract adds the publisher:
for a fresh, owned handoff it writes the advisory `dependabot-review` status
and the managed comment in the order T2 and T3 already define, rechecking
freshness and ownership before and after every write. It also supplies the
production `ClaimStore` that T1 and W2 require, built from GitHub state the
reviewer already writes, with no new service, secret, App permission, or
consumer caller change. (The comment write does need one more App permission:
[W1's amendment](SPEC-reusable-workflow.md#pull-request-comment-permission-amendment),
#585.)

The users are consumer maintainers, who see one advisory status and one
managed comment per current PR head, and the R1 live trial, which needs a
successful current-head review, an invalid-config failure that keeps the
older comment, and stale-run rejection.

## Design

1. **Serialization.** The shared workflow's `review` job sets a concurrency
   group per consumer repository and PR. GitHub runs at most one job in a
   group at a time, so no two reviewer runs for one PR overlap, and the
   claim's read-then-write is serialized.
2. **Claim record.** The `dependabot-review` statuses on the bound head are
   the claim records. Each description carries the source CI run ID and
   attempt; its target URL already names the reviewer run attempt (T2).
   `pending` means claimed; `success` or `failure` means completed. No
   other storage exists, so retention is GitHub's status retention and
   consumers configure nothing.
3. **Supersession.** A newer CI attempt or a moved head waits in the
   concurrency queue while an older owner runs. The older owner stops
   through T1's freshness check, which reads the run's latest attempt and
   the PR's current head at the pipeline's fixed checkpoints, on a slow
   watch timer while work is pending (requirement 15), and before and after
   every write.
4. **Recovery.** An owner that dies after `pending` leaves its identity
   claimed. As T1 already requires, recovery is a new CI attempt, never a
   rerun of the reviewer job for the same identity. A rerun or redelivery
   that reads `claimed` skips as a duplicate in T1 but fails the job with a
   fixed diagnostic telling the maintainer to start a new CI attempt
   (requirement 14), so a stuck `pending` never sits beside a green job.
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
   any write. The job sets `cancel-in-progress: false` and `queue: max`, so
   a later run waits instead of replacing a pending one
   ([Open Question 2](#open-questions)).
2. **Claim record format.** T2's exact descriptions gain a fixed suffix
   ` (CI run <id>, attempt <n>)` after any stale-comment suffix, where both
   values are positive safe integers from the T1 binding. Nothing else is
   interpolated. GitHub documents no description maximum, so planning
   measures one with a controlled status write and records it as a
   `measured` register entry, `github.status.descriptionMaxChars`; a test
   pins the longest description within it.
3. **App identity.** The reviewer step receives the app-token step's `app-slug`
   output as a new action input. The first time the claim store is read, which
   is T1's replay read after its event, workflow, run, and PR checks have
   passed, it resolves the App ID and its bot user ID with one read each at
   GitHub's fixed API origin: the App read with the App token, and the bot-user
   read, a public read, with `github-token`. Because this happens only at the
   replay read, an ineligible run makes neither read. It validates that
   the App read's `slug` equals the input, that the bot user's `type` is `Bot`,
   and that its login is the slug followed by `[bot]`. A failed, malformed, or
   mismatched read is a replay error, so no write follows. These values are T3's
   `publisher.appId` and `publisher.botUserId`. The App read uses the App token
   because `github-token` cannot read a private App
   ([Open Question 3](#open-questions)).
4. **Claim reads.** The claim store reads the head's commit statuses newest
   first from GitHub's list endpoint, with the App token, at
   `limit:github.pageSize`, up to `publication.claimReadPages` pages. That
   entry's basis is `measured`: planning counts the statuses that CI and other
   apps post on R1's Dependabot heads after a source attempt starts, and sizes
   the bound above them with the register's margin. Reaching it is a replay or
   ownership error. The list has ended when a response carries no `next`
   relation in its `Link` header, or when it reaches a record created before the
   source attempt started: no record of this identity, or of this reviewer run,
   can be older than that attempt. The start time comes from T1's run read: T1
   passes it to the claim store with the replay read, as a new argument of
   `EventReads.readReplay`, and the claim store keeps it in-process for
   `confirm`; `ReviewBinding` is unchanged. It considers only
   `dependabot-review` records whose `creator.id` is the App's bot user ID; a
   record with a null or other creator is not the App's. An App-created record
   whose description does not parse carries no identity. For the replay read, it
   returns:
   - `claimed` or `completed` from the newest record carrying this
     identity, `pending` or terminal respectively, as soon as one is found;
   - `unseen` only when the list ended within the bound and no record
     carries this identity;
   - an error, never `unseen`, when the bound is reached first or a read
     fails or is malformed.

   For `confirm`, a newest App-created record that does not parse is an
   ownership error for this run only; the next CI attempt's own pending
   record supersedes it, so a head is never wedged.

5. **Trust in the record.** A status from any other creator is ignored, so
   a consumer CI token with statuses access cannot forge a claim. A record
   never authorizes a write on its own; every write also needs T1 freshness.
6. **`ClaimStore`.** Each method of W2's interface:
   - `replay`: requirement 4.
   - `claim`: takes the binding and the reviewer run and attempt, and is the T2
     `pending` write carrying the claim record. It carries no stale-comment
     suffix: T3's stale-comment discovery runs after it, as T2 allows ("pending
     does not wait for it"), and only later `failure` descriptions can carry the
     indicator. `owner` is the reviewer run ID and attempt; `generation` is the
     source run attempt, and nothing orders claims by it. A rejected or
     uncertain pending write is a T2 status-write error: the job fails and no
     comment is mutated. A rerun then reads `claimed` only if the write landed;
     otherwise it reads `unseen` and may claim.
   - `read`: answered in-process, so the pipeline's per-request and timer
     checks add no request. It reports `owned` until this process completes
     or abandons the claim.
   - `confirm` (new): the remote ownership read. It returns `owned`, with that
     record's state (`pending`, `success`, or `failure`), when the newest
     App-created `dependabot-review` record on the bound head carries this
     identity and this reviewer run's target URL. It returns `lost` only after
     finding this run's own record in the list, when an App-created record above
     it in the newest-first order carries a different identity or target URL.
     Every other case (a failed or malformed read, reaching
     `publication.claimReadPages` pages first, or no record of this run found,
     whatever lies above) is an ownership error, never `lost` and never `owned`.
     Only for the first read of the records after a pending write that may have
     landed (the post-pending `confirm`, or requirement 9's deciding read when
     the post-pending check, its read and any lag re-read, did not complete), a
     read that finds no record of this run is repeated once after
     `publication.confirmLagMs` before it becomes that error, so one slow list
     read does not fail a healthy run.
   - `complete`: marks the in-process claim completed after the terminal
     status is confirmed; the terminal status is the durable record.
   - `abandon`: marks the in-process claim lost. The durable record stays
     `pending`, so the identity stays claimed (design 4).
7. **Ownership at each check point.** T2's and T3's `readOwnership` is
   backed as follows, and every check point in this table also runs T1's
   freshness check:

   | Check point                                               | Ownership read                          |
   | --------------------------------------------------------- | --------------------------------------- |
   | Before the pending write                                  | In-process `read`; no record exists yet |
   | After the pending write                                   | `confirm`                               |
   | Before and after the comment write                        | `confirm`                               |
   | Before and after the terminal status                      | `confirm`                               |
   | Always-run `failure` attempt (before and after its write) | `confirm`                               |

   The pipeline's per-request and `OWNERSHIP_WATCH_MS` timer checks are not
   check points: they use the in-process `read` alone, with no freshness read
   and no request (requirement 15 covers supersession during that work).

   Cross-job exclusion comes from the concurrency group; `confirm` catches a
   record changed by anything else. If GitHub still does not return a
   just-created status after requirement 6's one lag re-read, the post-pending
   `confirm` is an ownership error and the job fails; Success Criterion 4 checks
   this before the trial.

8. **Write order.** Follow T3's
   [publication gates and order](SPEC-managed-comments.md#publication-gates-and-order),
   T2's [state selection](SPEC-execution-status.md#state-selection), and
   [shared-review requirement 7](SPEC-shared-review.md#requirements):
   pending, then at most one comment create or update, then `success` only
   after the comment is confirmed current, or `failure`. A
   failure-status-only handoff writes no comment.
9. **Always-run failure attempt.** Once this run has attempted its pending
   write, confirmed or not, the action's top-level `finally`, and a handler
   for the runner's cancellation signals, make exactly one `failure`
   attempt when the job is failing without a confirmed terminal status, as
   [shared-review requirement 7](SPEC-shared-review.md#requirements) says.
   It is gated by `confirm` and T1 freshness, so when the pending write
   never landed, `confirm` finds no record of this run and nothing is
   written. The first cancellation signal starts it; a later signal neither
   starts a second attempt nor exits before the attempt ends. GitHub sends
   SIGINT, then SIGTERM, then kills the process within a short fixed
   window, so the attempt can be cut off; that leaves `pending`. It is the
   only status recovery; no other status write is
   retried. If the runner kills the process before it runs, or it fails,
   `pending` remains, which reports no success.

   The handler lives in the relaunched child process that runs the
   pipeline; the entry process only forwards signals to it, as
   `src/relaunch.ts` does today. On the first signal, the action aborts the
   pipeline's work and lets the
   main path start no further write. If a pending, comment, or terminal
   write is in flight, the attempt waits for it to settle before deciding:
   after a confirmed terminal status it does nothing, as T2's Integration
   Gates require, and after a pending write that landed, `confirm` finds
   it. No main-path write starts after the attempt has begun.

   The attempt's requests are not bounded by `limit:job.window`, which a job
   timeout has always passed by the time its signal arrives. They draw on
   publication's share, each under the lesser of `limit:github.requestTimeoutMs`
   and the grace left before the runner kills the process
   (`runner.cancelGraceMs`, from GitHub's documented cancellation sequence);
   without a signal, they run until the job timeout's own signal arrives, after
   which the signal rules above apply, so the attempt never gives up while job
   time remains. The first signal does not abort an in-flight write. The attempt
   first makes its own deciding `confirm`, before it calls T2; that read is not
   a check point and runs no freshness read, since T2's gate checks freshness
   right before the write. When the deciding read is the first read of the
   records after a pending write that may have landed (the write was in flight
   at the signal, its outcome was uncertain, or the signal came before the
   post-pending check, its read and any lag re-read, completed), it gets
   requirement 6's one lag re-read; after a completed post-pending check it gets
   none. When that read reports this run's newest record as owned with a
   terminal state, that terminal write landed, so the attempt does nothing; when
   it reports `pending`, the attempt calls T2's `failure` write, whose gate runs
   freshness and `confirm` before and after as at every check point, where
   `owned` in any state counts as ownership; when it reports `lost` or fails,
   the attempt writes nothing, as T2's gate would refuse; an unconfirmed
   terminal write that never appears leaves the attempt to write `failure`,
   which never claims success.

10. **Publication inputs.** The publisher receives the comment body and,
    for a digest body, the full step-summary text in-process from the
    pipeline. Neither reaches a trace, stderr, or any other module; traces
    keep the existing `body` flag and the summary's byte length and digest.
11. **Step summary.** For a digest body, write the full review to the job's
    step summary, bounded by `limit:github.stepSummary.maxBytes`, after T3
    confirms the comment current and before the terminal status. That order
    meets the decision-brief rule that the summary is written "under the
    same gates as the comment": it is written only after the comment's
    checks before and after its write have passed, and adds no check point.
    A failed summary write is treated as a comment-publication failure under
    T2's state selection: the terminal status is `failure`, never `success`.
    The action can observe only its write to the summary file; the runner
    uploads the summary after the step ends, and a failed upload is outside
    this contract.
12. **Credentials.** `github-token` performs every read that does not use the
    App token, as W2 requirement 3 says, including requirement 3's bot-user
    read, which the claim store makes before its first commit-status list.
    Only the publisher and the claim store hold the App token, and they send it
    only to GitHub's fixed API origin: the claim store for requirement 3's App
    read, the commit-status list, and the pending write that `claim` makes, and
    the publisher for the later status creates and T3's comment list, read,
    create, and update. The replay read reaches T1 as a closure over the claim
    store; with the App token, that closure can call only requirement 3's App
    read and the commit-status list. Collectors, source context, registries,
    and M1/M2 never receive the App token.
13. **Budget.** Publication is a reader of its own, outside the evidence
    envelope, with request and byte shares that no other reader borrows:
    - `publication.maxRequests` covers every publication request at its page
      bound. As a formula, it is the sum of: 2 App identity reads;
      `publication.claimReadPages` times 10 status-list reads (the replay read,
      the post-pending lag re-read, and 8 `confirm` reads: after pending, before
      and after the comment, before and after the terminal status, the
      always-run attempt's deciding read, and before and after its write);
      `publication.commentListPages` times 2 (the stale-comment discovery and
      T3's list); 1 comment reread; `limit:freshness.readsPerCheck` times 8
      (requirement 7's check points, the pre-pending one included); and 4 writes
      (pending, comment, terminal, and always-run). The check after the terminal
      status and the always-run attempt cannot both run, so the formula
      over-reserves by one check point, which is safe. It counts one lag
      re-read; two run only when a signal cuts off the post-pending re-read, a
      path that skips the comment and terminal checks, so the total still fits.
    - `publication.maxTotalBytes` bounds their response bytes. Planning sizes
      it to hold every request that `publication.maxRequests` counts at that
      request's own response bound, and each comment-list request also with a
      refused body, which is charged the bytes read up to the cut and can pass
      the bound by the chunk that crossed it. Large comments therefore cannot
      spend bytes that later publication reads need. Each response except the
      comment list's is also bounded by `limit:github.maxResponseBytes`, and
      the status list uses `limit:github.pageSize`. T3's reread and its create
      and update responses fit that bound because they carry this reviewer's
      own body, at most `limit:github.comment.maxBodyBytes` and built from
      schema-validated text with no C0 or C1 control character other than a
      line break or tab, which GitHub's JSON escapes to at most twice its
      length; a managed comment that someone else edits past the bound fails
      the reread closed. Any publication response
      over its bound is a read error, never a truncated list or a partial
      read, except a comment page that the ladder below resends.
    - The comment list is read with `accept: application/vnd.github+json`, so
      each comment carries only its raw `body`. Its responses have a bound of
      their own, `publication.commentList.maxResponseBytes`, set in planning
      from the largest measured page of one comment at
      `limit:github.comment.maxBodyBytes` in the character class that GitHub's
      JSON escapes most, so a page holding one maximum-length comment from any
      author fits the bound.
    - Comment pages use a page-size ladder. Its sizes form a divisor chain
      from `publication.commentPageSize` down to one comment: each size is the
      one above divided by its smallest prime factor (100, 50, 25, 5, 1 from
      100), so every size divides every larger one. A `200` page over the
      bound is resent at the same offset at the next smaller size. After each
      page that claims a next page, the next page asks for the largest size in
      the chain that divides the number of comments read so far, so after a
      heavy comment the listing climbs back to full pages, as the grow-back of
      upstream evidence's
      [Compare Page-Size Ladder Amendment](SPEC-upstream-evidence.md#compare-page-size-ladder-amendment)
      (item 3) does. Every page follows this rule, the first included; the
      compare read's other retry rules do not apply. Each request, resends
      included, counts toward the listing's `publication.commentListPages`
      and the publication shares, and a refused body stays charged to
      `publication.maxTotalBytes`. A request at offset `o` and size `s` asks
      for `page` `o ÷ s + 1` with `per_page` `s`; each `Link` relation is
      checked against the `per_page` that request asked for, and the next
      request is built from the comments read so far, not taken from the
      `next` link. The listing has ended when a response carries no `next`
      relation in its `Link` header. A page of size one over
      the bound, an error body over it (never resent), a page that claims a
      next page but holds fewer comments than it asked for, and a listing that
      needs more requests are read errors, never a truncated list.
    - So one maximum-length comment among ordinary ones costs at most the
      resends down the chain and the pages back up, and ordinary comments list
      `publication.commentPageSize` to a page. Planning derives, and the
      register entry for `publication.commentListPages` records, how many
      comments of any size and author always list within that bound; its
      worst case is every comment so large that no two share a page
      (maximum-length comments of control characters). Enough large comments
      can still use up the requests and fail the list closed, since no fixed
      request bound lists any number of comments.
    - Like freshness reads, publication reads, except the always-run attempt's
      (requirement 9), are bounded by the job window, not by
      `limit:evidence.envelope.totalTimeoutMs`, which bounds evidence reads
      only, and they do not count toward the evidence envelope's totals. The
      pipeline's freshness share keeps covering only the pipeline's own reads.

    Time is reserved where each request runs, each read counted at one page:
    - **Before the config is parsed:** the App identity reads, the replay read,
      the pending write with its checks before and after, the post-pending lag
      re-read with its `publication.confirmLagMs` delay, and then the
      stale-comment discovery. These join the reads that
      `limit:job.timeoutFloorMinutes` holds. The pipeline's entry recheck, which
      W2 Diagnostic Amendment 2 item 4 requires and the floor already counts,
      still follows the post-pending check point: it repeats those reads
      deliberately, so a freshness failure there keeps W2's `freshness` stage
      and the pipeline does not depend on the publisher's result. These reads
      are measured from startup, so they also spend the evidence deadline: when
      GitHub is slow they can leave evidence incomplete, and the review then
      records `failure`. That cost is accepted.
    - **After analysis:** the comment path (T3's checks before and after,
      its list, reread, and write) and the terminal path (T2's checks before
      and after, and its write). `limit:analysis.publicationReserveMs` is
      recomputed from this count, which W2's D4 note left open until
      publication is wired. The pipeline's final freshness check stays, as
      W2 Diagnostic Amendment 2 item 7 requires ("The final freshness check
      still gates every handoff"); it is paid from the pipeline's freshness
      share and reserved separately by the derived maximums, at
      `limit:freshness.readsPerCheck`. T3's gate is a separate check point,
      because T3 lists and rereads comments between the two, and only T3's
      gate is in the publication count.
    - **Not reserved:** the always-run attempt, and any read past its first
      page, comment-list resends included, run in whatever job time is left,
      with the attempt bounded as requirement 9 says; if the job ends first,
      `pending` remains, as shared-review requirement 7 accepts.
    - The derived entries `limit:job.timeoutMinMinutes`,
      `limit:job.maxEvidenceDeadlineMs`, `limit:job.maxAnalysisTimeMs`, and
      `limit:analysis.maxAnalysisMs` are recomputed with them. Planning shows
      the new minimum stays within the default of
      `limit:workflow.dependabotReview.review.timeoutMinutes` that choice 10
      sets and within R1's caller, and the default evidence deadline within
      its new maximum; if not, changing a default is Ask first.
    - Planning shows the model-call headroom left at `limit:packet.changesMax`
      on the register's slow-runner assumption, using the rationale of
      `limit:packet.changesTimeMax`. Choice 10 restores at least one
      `limit:analysis.requestTimeoutMs` of headroom. At today's
      `limit:packet.changesMax` the margin above that is smaller than one
      `limit:github.requestTimeoutMs`, so planning first makes W2 Amendment 3
      item 8's hosted pre-startup measurement and then compares the hosted
      `startupMs` with this margin, which tolerates up to about twice today's
      local measurement; the register keeps the local value (item 8). If the
      headroom falls below one model call, any further change to a default or
      the reserve is Ask first.
    - Planning likewise shows that the defaults of the entries derived from
      `limit:runner.offHeapBytes`, `limit:runner.maxEvidenceRetainedBytes`,
      and `limit:packet.bytes` still fit after the watch terms, among them
      `limit:packet.changesMax` (which the watch terms lower slightly),
      `limit:analysis.maxConcurrentCallsMax`,
      `limit:analysis.completionTokensMax`, and
      `limit:runner.relaunchHeapBytes`. It also shows that publication's own
      heap fits within the analysis-phase term: the body, the step summary up
      to `limit:github.stepSummary.maxBytes`, and T3's comment collection:
      every page of a listing, up to `publication.commentListPages` times
      `publication.commentList.maxResponseBytes`, counted at
      `limit:runner.heapBytesPerEvidenceByte`. That count holds while the
      transport and T3 keep at most two whole copies, the parsed pages and
      T3's copy: the two copies take twice
      `limit:runner.heapBytesPerRetainedByte` per byte, and while the last page
      parses, the earlier pages' retained heap plus that page's parse peak at
      `limit:runner.heapBytesPerEvidenceByte` is smaller still. Publication's
      off-heap buffers, one comment-list response's chunks and joined body at
      twice `publication.commentList.maxResponseBytes`, join
      `limit:runner.offHeapBytes` as the watch's do. The stale-comment
      discovery runs before the config is parsed, before the evidence phase:
      planning shows its collection fits the evidence-phase heap, and the
      discovery keeps only what T2's indicator needs, so the collection is
      released before evidence reads start. If any of these does not fit,
      planning adds a term.

    Names without `limit:` are new register entries. Planning proposes each
    value from these counts, and the maintainer approves it under the limit
    register's rules. Exceeding a share is a fail-closed error before the
    write it would precede, except in the stale-comment discovery, where a
    share refusal is one of its read errors: the indicator is omitted and the
    run continues. The shares hold both listings at their bounds, so the
    discovery cannot spend what T3's list needs.

14. **Exit and diagnostics.** Each result maps to one job conclusion. T2 forbids
    any write once freshness reports obsolete, so a run that becomes obsolete
    after pending cannot replace its own `pending`. When a new CI attempt would
    replace it (the PR is open, its head is unchanged, no newer source attempt
    exists, and no terminal status is confirmed yet), the job fails with choice
    8's diagnostic, so a stuck `pending` never sits beside a green job on an
    open PR. A merged or closed PR passes (choice 9), unless an error result
    came first. So does a run superseded by a newer source attempt; if the PR
    then closes before that attempt's reviewer runs, its `pending` stays on a
    closed PR, which choice 9 accepts. The cause travels from T1's freshness
    result through T2's and T3's results and the pipeline's result to the exit
    mapping. A stale outcome whose source names no cause, such as D1's session
    open or file discovery, runs the pipeline's final T1 freshness check, which
    a stale outcome skips today, to name it: an `obsolete` result supplies the
    cause; `fresh` means D1 and T1 disagree and is an error; an error stays an
    error. Both errors fail the job after requirement 9. When several causes
    hold, T1 may report any of them in the order of its own reads, except that a
    passing cause (closed or merged, head moved, or newer source attempt) is
    always reported over retargeted or merge base moved. So the job fails only
    when retargeting or a moved merge base is the sole change:

    | Result                                                                                                                                                              | Job                                                                                                                        |
    | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
    | `skipped` (ineligible, obsolete, or duplicate of a `completed` `success` record)                                                                                    | Succeeds                                                                                                                   |
    | `skipped: duplicate` of a `completed` `failure` record                                                                                                              | Fails, no write; fixed new-CI-attempt diagnostic                                                                           |
    | Obsolete before pending                                                                                                                                             | Succeeds                                                                                                                   |
    | Stopped as `lost` (another writer outside the group), at any point, even after a confirmed terminal status                                                          | Fails, no write; fixed exclusion diagnostic                                                                                |
    | Obsolete after pending: closed or merged, head moved, or newer source attempt                                                                                       | Succeeds, no write                                                                                                         |
    | Obsolete after pending, before a confirmed terminal status: retargeted or merge base moved                                                                          | Fails, no write; fixed new-CI-attempt diagnostic                                                                           |
    | Obsolete after a confirmed terminal status, for any T1 cause                                                                                                        | Exits as that status does                                                                                                  |
    | Recorded `success` status                                                                                                                                           | Succeeds                                                                                                                   |
    | Recorded `failure` status (any non-complete outcome)                                                                                                                | Fails                                                                                                                      |
    | Recorded terminal status, then T2's check after that write returns an error (not obsolete)                                                                          | Fails; the status stands; own exit code                                                                                    |
    | `skipped: duplicate` whose replay state was `claimed`                                                                                                               | Fails, no write; fixed new-CI-attempt diagnostic                                                                           |
    | `not-eligible: verification`, App identity error, or an ownership or T2 gate error before the pending write is attempted                                            | Fails, no write                                                                                                            |
    | Invalid runtime, event, or workflow resolution before T1                                                                                                            | Fails, no write                                                                                                            |
    | Cancelled or timed out (a signal arrived)                                                                                                                           | Fails, with a nonzero exit; GitHub may show a user cancellation as cancelled; after requirement 9 if pending was attempted |
    | Handoff `failed`, T2/T3 error, claim, `confirm`, or any ownership error, causeless-stale error, or escaping throw after pending, before a confirmed terminal status | Fails, after requirement 9 if pending was attempted                                                                        |
    | Startup self-check or heap failure                                                                                                                                  | A1's existing exits                                                                                                        |

    The job's conclusion matches the recorded status, so the Actions run and the
    PR agree, except in these accepted cases: a T2 check that fails after a
    confirmed `success`, or an uncertain `success` write that landed, fails the
    job with `success` shown, as does `lost` after a confirmed `success`; a
    cancelled or timed-out job fails whatever its attempt recorded; an obsolete
    run with a passing cause leaves `pending` beside a green job (choice 9, or a
    newer attempt replaces it); and choice 8 leaves `pending` beside a failed
    job until a new CI attempt runs. Four narrow races are also accepted. A
    newer attempt that appears after T1 reads the run, on a PR that is also
    retargeted or whose merge base moved, is reported by that cause and fails
    the job needlessly. A run replaced by a newer attempt passes with its
    `pending` left; if the newer run then finds the PR retargeted before its own
    pending write, it also passes, and the older `pending` stays until a new CI
    attempt. A PR closed while `pending` (choice 9) and later reopened keeps
    that `pending` unless the consumer's CI runs on `reopened`. A PR that D1
    sees closed and that reopens before the final freshness check is the D1 and
    final-check disagreement: the always-run attempt writes `failure` on the
    open PR and the job fails. Each new failing row has its own fixed exit code
    that A1 documents, never 1, which A1's startup test reserves for an
    unexpected crash. The invalid runtime, event, and workflow-resolution rows
    keep the existing code that is today called not wired, which A1 documents as
    a setup failure instead; the self-check and heap codes stay. With the group
    serializing runs, `lost` means a writer outside the group, such as an
    overlap the group should prevent, so it fails visibly instead of hiding the
    breach. T1's duplicate result does not say which replay state caused it, so
    the claim store keeps its replay answer in-process, including a completed
    record's `success` or `failure` state, and the exit mapping reads it there;
    T1's result type is unchanged. `lost` reaches the exit mapping as the cause
    on T2's and T3's `obsolete` results, as their amendments say. Rows are
    matched in this order: `lost` always uses the `lost` row, so a breach is
    never hidden behind a recorded `success`; a cancelled or timed-out job uses
    the cancelled row; otherwise, when the main path records a terminal status,
    a recorded-status row applies (the post-write-error row when T2's check
    after that write returns an error, and the confirmed-terminal obsolete row
    when it returns `obsolete` with a T1 cause), and a failing comment or
    summary stage appears on its line; once an error result has occurred after
    pending, the job fails by the after-pending error row even if a later check
    finds a passing obsolete cause, as T3's "Comment errors require job failure"
    requires; an after-pending error row applies only when the main path
    recorded no terminal status; any error before the pending write is
    attempted, including a T2 gate error with the write not attempted, uses the
    before-pending row and writes nothing. An error result here is one that
    matches the after-pending error row: a T2 or T3 error result, a claim,
    `confirm`, or ownership error, handoff `failed`, the D1 and final-check
    disagreement, the final check's own error after a causeless stale outcome,
    or an unexpected throw that escapes the pipeline's own handling; a recorded
    `failure` outcome is not one, and neither is a `stale` outcome, including
    W2's `stale` that replaces a freshness internal failure, which records no
    status and maps by cause. Both causeless-stale errors print the
    after-pending line with stage `freshness`, W2's stage for a freshness
    failure, as does a freshness read that fails inside a T2 or T3 gate. A throw
    inside evaluation is already W2's recorded `internal-failure at
    unclassified`, a recorded `failure`. A throw that escapes the pipeline's own
    handling, such as in the publisher or the claim store, uses the
    before-pending row with reason `unclassified` before the pending write is
    attempted, the after-pending error row with stage `unclassified` after it
    and before a confirmed terminal status, and the post-write-error row after a
    confirmed terminal status. A failed stale-comment discovery read only omits
    the indicator, as T2 says, and is not an error. Stderr and traces keep W2's
    fixed, redacted forms: no response body, error text, URL, credential, or
    payload. The numeric comment IDs that T3 requires W2 to write to the job log
    for duplicate managed comments are allowed.

    **Live stderr.** Each run prints one outcome line, plus at most one line
    listing the numeric IDs of duplicate managed comments that T3 requires in
    the job log. Lines use only fixed strings and fixed literals: W2's outcomes,
    model-unavailable reasons, internal-failure stages, and `(<field> <reason>)`
    or assessment-failure details, exactly as W2's rehearsal lines print them;
    the obsolete causes of requirement 14; the publication stages
    `verification`, `pending`, `analysis`, `ownership`, `freshness`,
    `unclassified`, `comment`, `summary`, and `terminal`; and R1's analysis
    timing, which gives the number of retries and names the closed category of
    each call that was not accepted,
    in the form of W2 Diagnostic Amendment 5 item 4. Each exit row has one line:

    | Exit row                                                                                        | Line                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
    | ----------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
    | Recorded `success`                                                                              | `dependabot-review: published <outcome>[; <analysis timing>]; status success.`                                                                                                                                                                                                                                                                                                                                                                                                    |
    | Recorded `failure`                                                                              | `dependabot-review: published <outcome>[ (<reason>)][ at <stage>[ (<detail>)]][; <analysis timing>]; status failure.`                                                                                                                                                                                                                                                                                                                                                             |
    | Recorded status, then T2's post-write check fails or a throw escapes                            | The recorded-status line, ending `; recheck failed at terminal.`                                                                                                                                                                                                                                                                                                                                                                                                                  |
    | Recorded status, then obsolete with a T1 cause                                                  | The recorded-status line, ending `; run obsolete (<cause>) afterward.`                                                                                                                                                                                                                                                                                                                                                                                                            |
    | `skipped` (ineligible, obsolete, or duplicate of a `completed` `success`)                       | `dependabot-review: event skipped (<reason>); nothing was published.`                                                                                                                                                                                                                                                                                                                                                                                                             |
    | Duplicate of a `claimed` record                                                                 | `dependabot-review: review claimed by an earlier attempt; start a new CI attempt.`                                                                                                                                                                                                                                                                                                                                                                                                |
    | Duplicate of a `completed` `failure` record                                                     | `dependabot-review: review already recorded failure; start a new CI attempt.`                                                                                                                                                                                                                                                                                                                                                                                                     |
    | Obsolete before pending, or after pending with a passing cause                                  | `dependabot-review: run obsolete (<cause>); nothing more was published.`                                                                                                                                                                                                                                                                                                                                                                                                          |
    | Obsolete after pending, retargeted or merge base moved                                          | `dependabot-review: run obsolete (<cause>); start a new CI attempt.`                                                                                                                                                                                                                                                                                                                                                                                                              |
    | `lost`                                                                                          | `dependabot-review: another writer changed this review's status; nothing more was published.`                                                                                                                                                                                                                                                                                                                                                                                     |
    | `not-eligible`, App identity, ownership, or T2 gate error before the pending write is attempted | `dependabot-review: no publishable handoff (<reason>); nothing was published.`                                                                                                                                                                                                                                                                                                                                                                                                    |
    | Error after pending, including handoff `failed`                                                 | `dependabot-review: publication failed at <stage>; failure status <recorded or not recorded>.`                                                                                                                                                                                                                                                                                                                                                                                    |
    | Invalid runtime, event, or workflow resolution; startup self-check or heap failure              | A1's existing fixed lines.                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
    | Cancelled or timed out                                                                          | `dependabot-review: job cancelled at <stage>; status <success, failure, or not recorded>.`, with stage `verification` before the pending write is dispatched, `pending` from dispatch until the post-pending check and its lag re-read settle, `analysis` until the comment or terminal path starts (the pipeline's final freshness check and the stale-comment discovery count as `analysis`), and the publication stage after; each stage is a separate case of the stderr test |

    The rehearsal sink stays a test dependency; production has no separate
    trace, and the trace fields R1 reads appear on these lines.

15. **Supersession watch.** With `read` answered in-process, the pipeline's
    per-request and timer ownership checks can no longer see a newer run. While
    evidence or model work is pending, a separate timer runs T1's freshness
    check every `freshness.watchIntervalMs`, at most `freshness.watchChecks`
    times per run. At most one watch read is in flight: the next check is
    scheduled only after the previous one settles.
    - A stale result aborts pending work and stops the run as obsolete without a
      later write. Its job conclusion follows requirement 14 by obsolete cause.
    - A failed, unavailable, budget-refused, or over-cap watch read, and a watch
      result of `error: mismatch` or `error: input`, change nothing. The fixed
      checkpoints and the write gates stay authoritative, so the watch only
      shortens how long an obsolete run holds the group.
    - Its reads come from a share of their own,
      `freshness.watch.maxRequests` (`freshness.watchChecks` ×
      `limit:freshness.readsPerCheck`) and `freshness.watch.maxTotalBytes`,
      bounded by the job window, so they can never starve the checkpoints'
      freshness share. Like publication's, they sit outside the evidence
      envelope and do not count toward its totals.
    - Watch reads overlap evidence reads and model calls, which the heap model
      does not allow today: `limit:evidence.readsInFlight` divides the
      evidence-phase heap for one read at a time. Each watch response is
      therefore capped at a new entry, `freshness.watch.maxResponseBytes`, set
      from the largest measured response of each freshness read (the PR read
      with a maximum-length body, the run read with a maximum-length
      `head_commit` message, and the compare read), not from a guess, and one
      watch response at that cap times `limit:runner.heapBytesPerEvidenceByte`
      is subtracted in both the evidence-phase terms
      (`limit:runner.maxEvidenceResponseBytes`,
      `limit:runner.maxEvidenceRetainedBytes`, and `limit:packet.bytes`) and the
      analysis-phase term. Its off-heap buffers join `limit:runner.offHeapBytes`
      the same way. A response over the cap is a failed watch read, which
      changes nothing.
    - Watch reads use `github-token`, whose hourly quota research and
      other reviews share. Planning sizes `freshness.watchIntervalMs` and
      `freshness.watchChecks` against it, and
      `limit:research.githubQuota.reserve` grows to keep quota for the watch
      and for publication's `github-token` reads.
    - The in-process `read` on every request and on the
      `OWNERSHIP_WATCH_MS` timer stays, since it costs nothing.

16. **Token lifetime.** The App installation token expires a fixed time after
    the app-token step mints it, and the publisher needs it until the job ends.
    A new `external` register entry, `github.appTokenLifetimeMs`, records
    GitHub's documented lifetime. The `job_timeout_minutes` input's hard maximum
    becomes a new derived entry, `job.timeoutMaxMinutes`: the lesser of
    `limit:github.hostedJobMaxMinutes` and the token lifetime less a new
    `external` entry for the runner's cancellation window,
    `runner.cancelGraceMs`, rounded down to whole minutes. The token is minted
    after the job starts, and no publisher request runs later than that window
    after the job timeout, so no publisher request outlives the token. Post
    steps, such as the token revoke, run after a timeout inside the runner's own
    cancel deadline and are outside this bound. This requirement changes only
    the hard maximum; choice 10 changes the default. The maintainer chose this
    on 2026-12-18.

## Amendments

Each takes effect only when this spec is approved. In running text below, a
bare "requirement N" means this spec's requirement N, also written "G1
requirement N" inside text that lands in another spec. A nested bullet that
starts with "Requirement N" names the amended spec's own requirement, and any
other reference to another spec's requirement names that spec, as in "W2
requirement 2".

- **Shared-review requirement 7** (and its opening summary): the always-run
  `failure` attempt is an in-process attempt (requirement 9), not a
  separate step.
- **A1:** the entry stub's not-wired exit becomes requirement 14's exits: the
  setup-failure rows keep its numeric code, renamed from not wired to setup
  failure, and the new failing rows get codes of their own; the self-check and
  heap exits and the self-check's redaction stay. The startup test that pins the
  rehearsal stderr text pins requirement 14's live lines instead, and pins each
  row's exit code, the setup-failure code included. The action gains the
  `app-slug` input of requirement 3.
- **Job timeout default (choice 10):** the reusable workflow's
  `job_timeout_minutes` default, which
  `limit:workflow.dependabotReview.review.timeoutMinutes` reads, takes the value
  choice 10 records. The register entry's default,
  `tests/reusable-workflow.test.ts`'s pinned default, and
  `tests/limits/check-limits.test.ts`'s `CLEAN_WORKFLOWS` fixture change with
  it; `docs/budget-guide.md` is regenerated with `npm run limits:guide`, not
  edited; and the derived entries are recomputed.
  `limit:startup.maxReportedDurationMs` follows automatically, but
  `src/startup.test.ts`'s timing case pins its clamp as literals, so that test
  derives it from the limit instead. The tests that hard-code values derived
  from the default or the reserve are updated to the recomputed values:
  `src/budget.test.ts`'s job budget and window, `src/limits.test.ts`'s job
  budget, evidence-deadline maximum, and analysis-time maximum,
  `tests/reusable-workflow.test.ts`'s job budget, `src/startup.test.ts`'s
  final-read end, `src/limits.test.ts`'s pinned default and its `steps.1` copy,
  and `tests/limits/check-limits.test.ts`'s step-timeout mismatch fixture. W2
  Diagnostic Amendment 3's stated final-read end ("841,805 ms") is recomputed
  from the new reserve; its analysis deadline, which uses the test's explicit
  job timeout and not the default or the reserve, is unchanged. R1's caller sets
  no value, so it takes the new default.
- **W1:**
  - The handoff row "use `github-token` for reads, `app-token` only for
    publication" becomes "use `github-token` for every read except G1
    requirement 3's App read, the commit-status list, and T3's comment lists
    (its stale-comment discovery and its list) and read, and `app-token` only
    for those reads and the status and comment writes, as G1 requirement 12
    says".
  - The handoff row "Derive the numeric App ID and bot user ID … use the
    action's `app-slug` output and the public API; unverified" becomes: derive
    them from the `app-slug` output with G1 requirement 3's App read, made
    with the App token, and its bot-user read, a public read made with
    `github-token`; Task 2 verified both on 2026-12-19, in
    [#563](https://github.com/andrewpucci/dependency-update-advisor/issues/563).
  - Requirement 5 (exact shape) allows exactly one job-level `concurrency`
    key with the group, `cancel-in-progress: false`, and `queue: max` of G1
    requirement 1, and a sixth reviewer `with` key, `app-slug`. No
    `concurrency` at workflow or step level.
  - Requirement 9 (expressions) allows exactly the group key's expressions
    (`github.repository_id`, the first PR association's number, and the
    source run ID) and `steps.app-token.outputs.app-slug`. No other
    `github.event.*` expression is allowed.
  - Requirement 10 drops "no `concurrency` key"; the limit register's tests
    that cite "R10 bounds execution without concurrency or ignored failures"
    are updated to the renamed test.
  - Requirement 9's count of allowed expressions ("so it holds nine")
    grows by the new ones.
  - Requirement 12 (action inputs) and W1 requirement 13's L13 amendment
    ("`action.yml` declares exactly five inputs") add `app-slug`, making
    six; A1's action-package test of the exact inputs changes with them.
  - The mutation rows that "add a sixth input" (R12) and "add
    `concurrency` at workflow or job level" (R10) are rewritten so they
    still fail for anything beyond this spec's additions.
  - Requirement 3 (permissions) is unchanged.
  - Open Question 7, the handoff row "Exclusive durable claim and
    always-run failure step", and the handoff note that a concurrency group
    "is not ownership" are superseded by this spec: with `queue: max` and
    `confirm`, the group is the exclusion and the status record is the
    ownership.
- **W2:**
  - Code Style's sentence "a future T2/T3 publisher gets the App token"
    becomes "the claim store and the publisher get the App token, as G1
    requirement 12 says".
  - Assumption 1 and the handoff row that reads the declared inputs: the inputs
    are the current ones plus `app-slug`, and the App token is used by the claim
    store (G1 requirement 3's App read, its status-list reads, and `claim`'s
    pending write) and the publisher, not only at publication.
  - Assumption 4: "W2 receives an injected atomic `ClaimStore`" becomes "an
    injected `ClaimStore` whose exclusion comes from the PR's concurrency
    group (G1 requirement 1)"; production claim storage needs no consumer
    storage, credential, or retention setting, and `repo-adoption` adds
    nothing for it.
  - The job-window rules apply to every freshness read except the always-run
    attempt's: W2 requirement 2's "freshness reads are bounded by the job
    window" and its "time bound is the job window"; Diagnostic Amendment 2 item
    1's bound at "the end of the job window" and its request timer; Diagnostic
    Amendment 2 item 8's test that a read "made near the job end times out at
    the time left"; Diagnostic Amendment 3 item 3 ("Both readers use the
    window"); Diagnostic Amendment 3 item 5's refusal of a read started at or
    after the end of the window with `budget` and its abort of a read in flight
    when the window ends with `timeout`; and Diagnostic Amendment 3 item 6's
    test that a read made at `jobWindowMs` is refused with `budget` and its
    timer clause (the smaller of the request timeout and the time left in
    `jobWindowMs`). The always-run attempt's reads, including its T2 gate's T1
    freshness reads, are bounded instead by G1 requirement 9: each under the
    lesser of `limit:github.requestTimeoutMs` and the cancel grace left, and
    sent even after the window has passed. Those tests gain this exception.
  - Requirement 2: publication (requirement 13) and the supersession watch
    (requirement 15) are separate readers with their own shares, outside the
    evidence envelope and bounded by the job window, except the always-run
    attempt's requests; the envelope's totals are unchanged.
  - Requirement 6: pending work is also aborted when the supersession
    watch finds the run stale.
  - Requirement 3: "`github-token` performs GitHub reads" becomes
    "`github-token` performs every GitHub read that does not use the App
    token", and "`app-token` is reserved for later publication" becomes
    "`app-token` is used only by the claim store and the publisher, as G1
    requirement 12 says", which covers G1 requirement 3's App read, the
    replay read, and the pending write made before the pipeline, as well as
    the publisher's reads.
  - Requirement 5: "Atomically claim … with owner nonce, state, and
    monotonic generation" becomes "claim the complete T1 identity with a
    pending status under the PR's concurrency group, read-then-write";
    `generation` is the source run attempt and orders nothing. "A later
    eligible attempt … supersedes the earlier owner, which observes `lost`"
    becomes "… which stops as obsolete through T1 freshness, or as `lost`
    through `confirm`", and "A local set or read-then-write implementation
    fails this requirement" applies only outside a concurrency group.
  - Requirement 7 and its L11 amendment: the body and step-summary text
    reach the publisher in-process (requirement 10); the exported handoff
    types change to carry them to it, and traces stay as they are. "This
    contract calls neither T2/T3 writer nor a real App-token request"
    becomes: the pipeline calls the claim store, whose replay read and
    `claim` make the App-token App read (G1 requirement 3), status list, and
    T2 pending write; every other T2/T3 write is the publisher's.
  - Diagnostic Amendments 1, 2, 4, and 5: their rehearsal stderr lines
    remain the test sink's; a live run prints requirement 14's lines, which
    carry the same fixed literals, including R1's analysis timing, the number
    of retries and the categories of the calls that were not accepted.
  - `PipelineResult` and the pipeline's stale outcome carry the obsolete cause,
    so the exit mapping can apply requirement 14. A causeless stale outcome,
    such as D1's, no longer skips the final freshness check (requirement 14); D1
    itself is unchanged. The supersession watch's stale outcome carries its T1
    cause, so it needs no final check.
  - `ClaimResult` gains an `obsolete` kind and the T2 status-write error kinds,
    beside `owned` and `duplicate`. Like T2's result, `obsolete` carries its
    write outcome (`not-attempted` before the pending write, or `confirmed` when
    T2's check after a landed pending write finds the run obsolete) and T1's
    cause, or `lost` when `confirm` finds another writer. A `confirmed` one maps
    through requirement 14's after-pending rows, never the before-pending row.
  - `ClaimStore`: `claim`'s new arguments, `confirm`, and in-process `read`,
    as G1 requirement 6 maps; the test store implements them.
  - Requirement 8, Success Criterion 4, and the shipped-bundle no-write guard
    (M1 amendment item 8, Amendments 6 and 7): the rehearsal is a test sink and
    an earlier pin, not a runtime mode. The shipped bundle's startup test
    replaces the guard with a write-set check: the only writes are `claim`'s
    pending write and the publisher's ordered status and comment writes, all
    with the App token; the only App-token reads are G1 requirement 3's App
    read, the commit-status list, and T3's comment lists (stale-comment
    discovery and its list) and read. Its model, OSV, and tag-existence
    exemptions stay.
  - Testing Strategy row "Duplicate, simultaneous, replacement, abandoned
    claims": duplicate is a replay skip; simultaneous is prevented by the
    concurrency group (W1 shape test and G1 Success Criterion 4); replacement
    is a queued newer attempt that runs after an older owner stops as
    obsolete; abandoned leaves `pending`, recovered by a new CI attempt.
  - Testing Strategy's required rejection of "a mutation that omits
    ownership rechecks" applies to `confirm` at each check point of G1
    requirement 7, since the in-process `read` cannot detect anything.
- **T1 [Reruns and replay
  state](SPEC-event-verification.md#reruns-and-replay-state)** **and its
  integration table:** replay state comes from requirement 4; W2's exclusive
  claim is the concurrency group plus `confirm`. **Freshness result:**
  `obsolete` gains a fixed cause (closed or merged, head moved, newer source
  attempt, retargeted, or merge base moved) from the reads T1 already makes,
  with requirement 14's precedence; its write rules are unchanged. **Run read:**
  T1 also parses the source attempt's start time, which requirement 4's scan
  cutoff uses, and passes it as `readReplay`'s new argument. **Tech Stack:**
  "neither the validator nor its freshness check receives a write token" still
  holds for the validator's code: its replay read is a closure that, with the
  App token, can only make G1 requirement 3's App read and list commit
  statuses; its bot-user read uses `github-token`.
- **W2 Amendment 3 item 8:** planning measures this action's pre-startup
  time with `npm run probe:runtime-baseline` on a hosted runner, compares
  it with `limit:job.preStartupAllowance`, and records the result here;
  raising the allowance is Ask first. Result (2026-12-19, Task 2,
  [#563](https://github.com/andrewpucci/dependency-update-advisor/issues/563)):
  one invocation of 5 runs on the standard `ubuntu-latest` hosted runner
  (`ubuntu-26.04`, Node 24.24.0), after `npm run build`, measured a slowest
  `startupMs` of 486.01 ms. That is within the allowance, and below the
  hosted value that requirement 13's margin tolerates (about twice the local
  measurement). It is the check that D3(a) calls for, not a new measured
  basis: `limit:runner.startupMs`, the allowance derived from it, and every
  register rationale that quotes them or the model-call headroom keep the
  local measurement. Task 3's headroom check,
  [#564](https://github.com/andrewpucci/dependency-update-advisor/issues/564),
  uses the hosted value only to recompute planning's headroom figure. This
  supersedes W2 Amendment 3's "It keeps its value until a hosted-runner run …
  gives a basis; that run has not been made": the run has been made, and the
  value stays.
- **T2 and W2 requirement 5, owner order:** "older owners publishing over
  newer owners" and "a later eligible attempt … supersedes the earlier
  owner" mean claim order within the PR's group. A run of an older CI run
  on the same head that claims after a newer one's review is the newer
  owner; both bind the same head SHA, so its publication is accurate.
- **T2:** descriptions gain requirement 2's suffix, and receipts validate the
  full description. The sentence "a process-local flag or a one-time ownership
  read is insufficient" and the Integration Gates' "exclusive durable claims"
  are met by the concurrency group, the in-process `read` before the pending
  write, and `confirm` after it and before and after each later write
  (requirement 7); the always-run step becomes requirement 9's attempt. **Job
  conclusion:** "An `obsolete` result stops publication without failing the job"
  (Review Decision), the result table's "stop publishing without job failure",
  the interface's "`obsolete` stops publication without job failure", and "A
  claim confirmed as lost is obsolete" keep their zero-write rule, but the job's
  conclusion becomes requirement 14's: `lost` and choice 8's causes fail the
  job. **`StatusResult`:** its `obsolete` kind carries T1's cause, or `lost` for
  a claim confirmed lost.
- **T3:** the Inputs rule that W2 "supplies exclusive durable ownership" and the
  Publication gates' "A process-local flag or one ownership read cannot
  establish that property" are met the same way. The publisher supplies the
  bounded comment listing under `publication.commentListPages`, with
  requirement 13's comment-list bound and page-size ladder; a listing it
  cannot complete is a discovery error, as T3 requires. **Job
  conclusion:** the result table's "Stop without job failure", "an obsolete
  result stops without job failure", and step 5's "obsolete results stop
  publication" keep their zero-write rule, with the job's conclusion set by
  requirement 14. **`CommentResult`:** its `obsolete` kind carries the cause as
  `StatusResult` does.
- **Limit register:** adds the entries of requirements 2, 4, 6, 9, 13, 15, and
  16; changes `limit:github.requestTimeoutMs`' `protects` field ("a stalled
  connection cannot hold the job past its window") to except the always-run
  attempt, which runs past the window on purpose; changes `limit:job.window`'s
  effect ("A freshness read started at or after the window is refused") to
  except the always-run attempt's reads (requirement 9); recomputes the heap
  terms of requirement 15 and updates `limit:evidence.readsInFlight`' rationale,
  which says no evidence-phase read overlaps another, and
  `src/pipeline.test.ts`'s check that a full run has at most that many evidence
  responses in flight, which counts evidence reads apart from the one watch
  read; recomputes `limit:job.timeoutFloorMinutes` (J3) and its test,
  `limit:analysis.publicationReserveMs`, `limit:job.timeoutMinMinutes`,
  `limit:job.maxEvidenceDeadlineMs`, `limit:job.maxAnalysisTimeMs`, and
  `limit:analysis.maxAnalysisMs`, and `limit:packet.changesMax` and
  `limit:packet.changesTimeMax`, the other dependents of the reserve, whose
  rationales quote today's values and model-call headroom; and
  `limit:research.githubQuota.reserve` and `limit:github.token.requestCapMax`
  (requirement 15), since publication and the watch add `github-token` reads to
  every run; changes J2's hard maximum for
  `limit:workflow.dependabotReview.review.timeoutMinutes` to
  `job.timeoutMaxMinutes` (requirement 16), with J3's `parseRuntime` bound
  ("above `limit:github.hostedJobMaxMinutes`"), the
  `limit:github.hostedJobMaxMinutes` entry's rationale, effect, and test fields
  (it is no longer the input's hard maximum), `src/runtime.ts`'s bound, and the
  tests that pin the old maximum: `src/runtime.test.ts`'s acceptance of a value
  at the hosted-job limit, `src/startup.test.ts`'s rejection of a value above
  the hosted-job limit, and the `maximum` fixtures in
  `tests/reusable-workflow.test.ts` and `tests/limits/check-limits.test.ts`,
  with `docs/budget-guide.md` regenerated; and corrects
  `limit:freshness.entryReads`' rationale, which says the replay read never
  reaches GitHub, and the matching comment in `src/event.test.ts`; and replaces
  SPEC-limit-register's note "Revisit the ownership watch interval when the
  claim store has a backend" with a pointer to requirement 15's watch.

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
src/claims.ts           -> production ClaimStore over the status records (new)
src/claims.test.ts      -> replay, claim, confirm, creator, bound tests (new)
src/publication.ts      -> publisher, always-run attempt, summary (new)
src/publication.test.ts -> ordering, freshness, ownership, failure tests (new)
src/review.ts           -> ClaimStore changes; test store updated
src/handoff.ts          -> in-process body and summary for the publisher
src/status.ts           -> T2 description suffix and receipt validation
src/startup.ts          -> wires the publisher; not-wired exit removed
src/pipeline.ts         -> supersession watch timer and its share
src/event.ts            -> obsolete cause and the source attempt's start time
src/comments.ts         -> obsolete cause on T3's results
src/runtime.ts          -> job-timeout maximum from the token lifetime
src/limits.ts           -> publication entries and recomputed reserve
src/adapters.ts         -> replay read and ownership adapters wired
src/budget.ts           -> publication and watch shares
src/format.ts           -> live outcome lines and exit codes
.github/workflows/dependabot-review.yml -> concurrency and app-slug
.github/actions/dependabot-review/action.yml -> app-slug input
tests/                  -> W1 shape test; shipped-bundle write-set check
```

Planning selects exact exports and may merge files, but may not duplicate
T2/T3 validation or weaken a bounded read.

## Code Style

Follow W2: strict TypeScript, injected dependencies, frozen boundary values,
and tagged results.

```ts
// T2's and T3's gates call this adapter. Before the pending write is
// dispatched it answers in-process; afterward it reads the records.
const readOwnership = async (_identity: ReviewIdentity) => {
  const read = dispatched ? await claims.confirm(claim) : claims.read(claim);
  if (read.kind === 'owned') return { identity: claim.identity, state: 'owned' as const };
  if (read.kind === 'lost') return { identity: claim.identity, state: 'lost' as const };
  throw new OwnershipReadError(); // the gate reports an ownership error
};
```

## Testing Strategy

Source-adjacent `vite-plus/test` tests with injected transport, clock, and
App-token sentinel. Every failure test asserts that stderr and traces omit
the sentinel, body text, response bodies, and URLs.

| Scenario                                                                                                                                                    | Required assertion                                                                                                                                                                                                                                                                                                    |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Complete, fresh, owned                                                                                                                                      | pending, then comment, then success; one write each, in order.                                                                                                                                                                                                                                                        |
| Invalid config or model unavailable                                                                                                                         | pending, then failure; no comment mutation.                                                                                                                                                                                                                                                                           |
| Same identity redelivered or rerun, replay `completed` `success`                                                                                            | Skipped with no write; the job succeeds.                                                                                                                                                                                                                                                                              |
| Same identity redelivered or rerun, replay `claimed`                                                                                                        | Skipped with no write; the job fails with the fixed new-CI-attempt diagnostic.                                                                                                                                                                                                                                        |
| Same identity after another run completed at head                                                                                                           | Older record found past the newest; `completed`; skipped.                                                                                                                                                                                                                                                             |
| Newest record is a `pending` one with a different identity                                                                                                  | `unseen` only after the list ends within the bound; never `claimed`.                                                                                                                                                                                                                                                  |
| List reaches the page bound first                                                                                                                           | Error, never `unseen`; no write; job fails.                                                                                                                                                                                                                                                                           |
| Record from another creator                                                                                                                                 | Ignored for replay and `confirm`.                                                                                                                                                                                                                                                                                     |
| Record with a null creator above this run's own record                                                                                                      | Ignored for replay and `confirm`; `confirm` still returns `owned`.                                                                                                                                                                                                                                                    |
| This run's record missing on the post-pending read and on the one lag re-read                                                                               | Ownership error after exactly one re-read; the always-run attempt's deciding `confirm`, with no further re-read, finds the same error and writes nothing; the job fails.                                                                                                                                              |
| This run's record missing on a `confirm` after the comment                                                                                                  | Ownership error without a lag re-read.                                                                                                                                                                                                                                                                                |
| Watch read returns T1 `error: input`                                                                                                                        | Nothing changes; the next fixed check point decides.                                                                                                                                                                                                                                                                  |
| Newer attempt queued behind an older one, or first                                                                                                          | In either order, the older attempt is skipped at T1 as obsolete; the newer one is reviewed.                                                                                                                                                                                                                           |
| Newer CI attempt or moved head during the run                                                                                                               | Older owner stops before its next write; no success for the old head.                                                                                                                                                                                                                                                 |
| Pending write rejected or uncertain                                                                                                                         | Job fails; no comment mutation.                                                                                                                                                                                                                                                                                       |
| Crash after pending, then a new CI attempt                                                                                                                  | New identity is `unseen` and is reviewed.                                                                                                                                                                                                                                                                             |
| Comment write fails after pending                                                                                                                           | The main path writes one `failure`; no always-run attempt follows unless that write fails; no success.                                                                                                                                                                                                                |
| Success write fails after a recorded comment                                                                                                                | One always-run failure attempt, gated by `confirm`; if it fails too, `pending` remains and the job fails.                                                                                                                                                                                                             |
| Pending write times out but landed                                                                                                                          | One always-run failure attempt, gated by `confirm`; never a silent green job.                                                                                                                                                                                                                                         |
| SIGINT then SIGTERM during the always-run attempt                                                                                                           | One attempt; the second signal neither starts another nor exits early.                                                                                                                                                                                                                                                |
| Ineligible run                                                                                                                                              | No App identity read, no claim read, no write.                                                                                                                                                                                                                                                                        |
| No signal, terminal write fails late in the job                                                                                                             | The always-run attempt still runs until the job timeout's signal.                                                                                                                                                                                                                                                     |
| App read's `slug` differs from the input, or the bot user's `type` is not `Bot`                                                                             | Replay error before any write; the job fails.                                                                                                                                                                                                                                                                         |
| Description with both the stale-comment suffix and the claim suffix                                                                                         | Parses to the identity.                                                                                                                                                                                                                                                                                               |
| Busy head: statuses from other contexts fill pages before the cutoff                                                                                        | The scan stops at a record older than the source attempt; `unseen` if none matched.                                                                                                                                                                                                                                   |
| Rerun after a completed `failure`                                                                                                                           | Skipped with no write; the job fails with the new-CI-attempt diagnostic.                                                                                                                                                                                                                                              |
| `confirm` returns `lost`                                                                                                                                    | No write; the job fails with the exclusion diagnostic.                                                                                                                                                                                                                                                                |
| `job_timeout_minutes` at `job.timeoutMaxMinutes`, and one minute above                                                                                      | Accepted, and rejected.                                                                                                                                                                                                                                                                                               |
| Each row of requirement 14's exit table                                                                                                                     | The row's fixed exit code, and the job's conclusion except where GitHub sets it for a cancellation.                                                                                                                                                                                                                   |
| Watch reaches `freshness.watchChecks`                                                                                                                       | No further watch read is sent.                                                                                                                                                                                                                                                                                        |
| SIGINT then SIGTERM through the relaunched entry process                                                                                                    | The child runs one attempt; the entry process only forwards.                                                                                                                                                                                                                                                          |
| Step-summary write fails                                                                                                                                    | Terminal status is `failure`; never `success`.                                                                                                                                                                                                                                                                        |
| Newest App-created record does not parse                                                                                                                    | Replay skips it; `confirm` is an ownership error.                                                                                                                                                                                                                                                                     |
| Pending write times out and did not land                                                                                                                    | `confirm` finds no record; nothing is written; the job fails.                                                                                                                                                                                                                                                         |
| `confirm` read fails, is malformed, or reaches its bound                                                                                                    | Ownership error, never `lost`; one always-run attempt, gated by `confirm`; the job fails.                                                                                                                                                                                                                             |
| Newer App record with a different identity before a write                                                                                                   | `confirm` returns `lost`; no write; the job fails with the exclusion diagnostic.                                                                                                                                                                                                                                      |
| Newer App record with this identity but another target URL                                                                                                  | `confirm` returns `lost`; no write; the job fails with the exclusion diagnostic.                                                                                                                                                                                                                                      |
| `job_timeout_minutes` above the token lifetime                                                                                                              | Rejected as above its hard maximum.                                                                                                                                                                                                                                                                                   |
| Obsolete after pending: closed or merged, head moved, or newer source attempt                                                                               | No write; the job succeeds.                                                                                                                                                                                                                                                                                           |
| Obsolete after pending, before a terminal status: retargeted or merge base moved, head unchanged                                                            | No write; the job fails with the fixed new-CI-attempt diagnostic.                                                                                                                                                                                                                                                     |
| PR merged between the comment write and the terminal status                                                                                                 | T2 returns `obsolete` with cause closed or merged; no write; the job succeeds.                                                                                                                                                                                                                                        |
| Retargeted and head moved at once                                                                                                                           | Cause head moved is reported; the job succeeds.                                                                                                                                                                                                                                                                       |
| D1 session finds the PR obsolete after pending, head moved                                                                                                  | The final freshness check names head moved; the job succeeds.                                                                                                                                                                                                                                                         |
| D1 session finds the PR obsolete after pending, retargeted                                                                                                  | The final freshness check names retargeted; the job fails with the new-CI-attempt diagnostic.                                                                                                                                                                                                                         |
| D1 reports obsolete but the final freshness check is `fresh`                                                                                                | Error; one always-run attempt; the job fails.                                                                                                                                                                                                                                                                         |
| Retargeted at T2's check right after the pending write                                                                                                      | `ClaimResult` `obsolete`, `confirmed`, cause retargeted; no further write; the job fails with the new-CI-attempt diagnostic.                                                                                                                                                                                          |
| Head moved at T2's check right after the pending write                                                                                                      | `ClaimResult` `obsolete`, `confirmed`, cause head moved; the job succeeds.                                                                                                                                                                                                                                            |
| `confirm` returns `lost` at T2's check right after the pending write                                                                                        | `ClaimResult` `obsolete`, `confirmed`, `lost`; no further write; the job fails with the exclusion diagnostic.                                                                                                                                                                                                         |
| `confirm` returns `lost` at T2's check after a confirmed `success`                                                                                          | The `success` stands; the job fails with the exclusion diagnostic.                                                                                                                                                                                                                                                    |
| Comment write times out, then T2's gate before `failure` finds the PR merged                                                                                | No further write; the job fails by the after-pending error row.                                                                                                                                                                                                                                                       |
| Each row of the live stderr table                                                                                                                           | Exactly that line, with only fixed literals.                                                                                                                                                                                                                                                                          |
| Obsolete with a T1 cause seen by T2's check after a confirmed `success`                                                                                     | The job succeeds.                                                                                                                                                                                                                                                                                                     |
| T2's check after a confirmed `success` times out                                                                                                            | The `success` stands; the job fails with the post-write-check exit code.                                                                                                                                                                                                                                              |
| Terminal write timed out but landed, then a signal                                                                                                          | `confirm` reports owned with a terminal state; the attempt sends nothing.                                                                                                                                                                                                                                             |
| This run's record not yet listed and another identity's record newest                                                                                       | `confirm` is an ownership error, never `lost`; the job fails.                                                                                                                                                                                                                                                         |
| Cancellation signal after pending                                                                                                                           | One always-run failure attempt; none after a confirmed terminal status.                                                                                                                                                                                                                                               |
| Signal while `success` is in flight                                                                                                                         | The attempt waits; the write is confirmed; no `failure` follows.                                                                                                                                                                                                                                                      |
| Signal before the comment write                                                                                                                             | No comment or `success` write starts; one `failure` attempt.                                                                                                                                                                                                                                                          |
| Signal during T1 verification, before the pending write                                                                                                     | No pending write and no always-run attempt; the job fails as cancelled.                                                                                                                                                                                                                                               |
| Throw escaping the pipeline before the pending write is attempted                                                                                           | Before-pending row, reason `unclassified`; no write.                                                                                                                                                                                                                                                                  |
| Throw escaping the pipeline after the pending write, before a terminal status                                                                               | After-pending error row, stage `unclassified`; one always-run attempt; the job fails.                                                                                                                                                                                                                                 |
| Throw escaping the publisher after a confirmed `success`                                                                                                    | Post-write-error row; the `success` stands; no always-run attempt; the job fails.                                                                                                                                                                                                                                     |
| D1 reports obsolete and the final freshness check errors                                                                                                    | After-pending line at `freshness`; one always-run attempt; the job fails.                                                                                                                                                                                                                                             |
| Signal while `pending` is in flight and it lands                                                                                                            | The attempt waits, `confirm` finds the record, and one `failure` is written.                                                                                                                                                                                                                                          |
| Signal while `pending` is in flight; it lands, and the first list read lags                                                                                 | The deciding read repeats once after the lag delay, finds the record, and one `failure` is written.                                                                                                                                                                                                                   |
| Signal during the post-pending lag re-read                                                                                                                  | The re-read is cut off; the deciding read gets its own one re-read; it writes `failure` only if it finds this run's `pending`.                                                                                                                                                                                        |
| Job timeout signal with the clock past `limit:job.window`                                                                                                   | The attempt's reads and write are sent, not refused by the window.                                                                                                                                                                                                                                                    |
| Watch response over its cap during evidence reads                                                                                                           | The read stops at the cap and counts as failed; nothing changes.                                                                                                                                                                                                                                                      |
| Watch read slower than the interval                                                                                                                         | No second watch read starts until the first settles.                                                                                                                                                                                                                                                                  |
| Record dated between the source attempt's start and the reviewer run's start                                                                                | The scan reaches it; a rerun finds the earlier `pending` and fails per choice 7.                                                                                                                                                                                                                                      |
| App-created record of another context whose description parses                                                                                              | Ignored by replay and `confirm`.                                                                                                                                                                                                                                                                                      |
| Post-pending list lags once, then shows the record                                                                                                          | The lag re-read finds it; the run continues.                                                                                                                                                                                                                                                                          |
| Check points                                                                                                                                                | Each row of requirement 7 uses its listed ownership read, plus freshness; pipeline per-request checks send no request.                                                                                                                                                                                                |
| App identity read fails or the login mismatches                                                                                                             | Error before any claim read or write.                                                                                                                                                                                                                                                                                 |
| Head moves while the model call is pending                                                                                                                  | The watch finds it stale and aborts the call; no later write.                                                                                                                                                                                                                                                         |
| Watch read fails or its share runs out                                                                                                                      | Run continues; checkpoints and write gates still decide.                                                                                                                                                                                                                                                              |
| Publication budget exhausted                                                                                                                                | Fail-closed error before the next write; the freshness share is untouched.                                                                                                                                                                                                                                            |
| T3's list: one maximum-length comment of control characters among a few ordinary comments                                                                   | Listed in one page under the comment-list bound.                                                                                                                                                                                                                                                                      |
| T3's list: comment page over its bound at a nonzero offset, then a climb of more than one size                                                              | The test asserts every request's `page` and `per_page`: the page is resent at the next smaller size at the same offset (`page` is the offset divided by the size, plus one), and after the heavy comments the next page asks for the largest size dividing the comments read, several sizes up; the list is complete. |
| T3's list: the recorded number of maximum-length control-character comments, then one more                                                                  | The recorded number lists within `publication.commentListPages`; one more is a discovery error.                                                                                                                                                                                                                       |
| T3's list: a page of size one over the bound, an error body over it, a short page that claims a next page, or a listing past `publication.commentListPages` | Discovery error, never a truncated list; the error body is not resent; no comment write.                                                                                                                                                                                                                              |
| T3's list: a resend refused by a publication share                                                                                                          | Not sent; fail-closed error before the next write.                                                                                                                                                                                                                                                                    |
| T3's list: a resend                                                                                                                                         | `publication.maxTotalBytes` is charged the refused body's bytes read up to the cut, then the resent page's.                                                                                                                                                                                                           |
| Stale-comment discovery: any of those read errors, a share refusal included                                                                                 | No stale-run indicator; not an error, and the run continues.                                                                                                                                                                                                                                                          |
| Stale-comment discovery: a heavy comment before the earlier run's managed comment                                                                           | Resent smaller by the same ladder; the indicator is still found.                                                                                                                                                                                                                                                      |
| Digest body                                                                                                                                                 | Step summary after the comment, within its limit; trace has length and digest.                                                                                                                                                                                                                                        |
| Description lengths                                                                                                                                         | Longest suffixed description fits the register's limit.                                                                                                                                                                                                                                                               |
| Shipped bundle                                                                                                                                              | Writes and App-token reads equal the allowed set; nothing else.                                                                                                                                                                                                                                                       |

Named mutations that must fail a test: keeping a D1 `stale` outcome when the
final freshness check errors; an unexpected throw after pending exiting without
the always-run attempt; exiting successfully on `lost` after a confirmed
`success`; exiting successfully after a confirmed `success` whose post-write
check returned an error; mapping a `confirmed` `ClaimResult` `obsolete` to the
before-pending row; a live line missing W2's internal-failure stage or detail;
taking the scan cutoff from the reviewer run's start instead of the source
attempt's; overlapping watch reads; inferring `unseen` from a failed, truncated,
or bound-exceeded read; considering only the newest record for replay; treating
any `pending` record as `claimed` regardless of identity; accepting a record
from another creator; skipping `confirm` at any check point of requirement 7
after pending; writing success before the comment is confirmed; a second
always-run attempt; obsolete after pending on an open PR with an unchanged head,
no newer attempt, and no confirmed terminal status exiting successfully; a
merged or closed PR with no earlier error, or an obsolete result with a T1 cause
after a confirmed terminal `success`, failing the job; reporting retargeted or
merge base moved while a passing cause also holds; merging the pipeline's final
freshness check with T3's gate; the always-run attempt writing after `confirm`
reports a terminal state; `confirm` returning `lost` without locating this run's
own record; `confirm` treating any record of this run as owned while ignoring
newer records, or dropping the target-URL comparison; a `claimed` duplicate
exiting successfully; the attempt deciding before an in-flight write settles, or
a main-path write starting after it; bounding the attempt by the job window;
watch responses without their cap; capping comment-list responses at
`limit:github.maxResponseBytes` instead of
`publication.commentList.maxResponseBytes`; treating a comment page over its
bound as the end of the list; resending it at the same size or another
position; skipping a size in the chain; not growing back after a resend, or
growing to a size that does not divide the comments read, or to a smaller
size than the largest that does; keeping the old `page` when the size
changes; resending an error body over the bound; not charging a refused body
to `publication.maxTotalBytes`; a stale-comment discovery without the ladder;
not counting resends toward `publication.commentListPages`; sending the App
token to a collector or another origin; drawing publication reads from
the freshness share; mapping a failed, malformed, or bound-exceeded `confirm`
read to `lost`; skipping the
always-run attempt after an unconfirmed pending write; allowing a job timeout
past the token lifetime; writing the reviewer run instead of the source run in
the description suffix (fixtures use distinct reviewer and source IDs); dropping
the `dependabot-review` context filter in replay or `confirm`; a second signal
starting a second attempt; treating a null creator as the App's; letting a
failed watch read end the run, or drawing watch reads from the checkpoints'
freshness share; keying the group by head SHA or run ID instead of PR; removing
`queue: max` or setting `cancel-in-progress: true`; sending requirement 3's App
read with `github-token`; sending its bot-user read with the App token. Fakes of
GitHub answer the App read with 403 when it carries `github-token`, as GitHub
did for a private App in Task 2,
[#563](https://github.com/andrewpucci/dependency-update-advisor/issues/563),
so the first of those fails a test. Fixtures use distinct `github-token` and
App-token values, and a test asserts the token each identity read carries, so
the second fails too.

A fresh-context reviewer confirms that these checks reject plausible wrong
implementations before execution.

## Boundaries

- **Always:** recheck freshness and ownership before and after every GitHub
  write;
  write only to the bound head; keep `dependabot-review` advisory; keep the
  App token inside the publisher and the claim store (requirement 12);
  record exact verification in the issue or
  PR.
- **Ask first:** add a service, secret, App permission, or caller
  permission; change the status context, descriptions beyond requirement
  2, or managed marker; change the concurrency settings; change a new
  register value; make the status required; enable a consumer other than
  R1 before the R1 trial passes.
- **Never:** infer `unseen` from a failed or truncated read or a missing
  comment; write for a skipped, stale, or unowned result; retry a status
  write outside requirement 9; expose a credential, body text, or payload;
  present a rehearsal as live.

## Success Criteria

1. Requirements 1 to 16 hold, with the Testing Strategy scenarios and named
   mutations as automated checks.
2. The amended W1 shape test requires the job-level concurrency settings
   and the `app-slug` input, and nothing else new.
3. The R1 live trial
   ([#288](https://github.com/andrewpucci/dependency-update-advisor/issues/288))
   records a successful current-head status and comment, an invalid-config
   failure that keeps the older comment, and stale-run rejection, produced by
   moving the trial PR's head (for example a Dependabot rebase) either while an
   earlier reviewer run is queued or before the old head's CI run is rerun, so
   that reviewer run is rejected without writing, as R1 requires. The maintainer
   chose the second order for the trial on 2026-12-26. Its evidence lives in the
   R1 issue and PR.
4. Before that trial, a controlled run shows that two reviewer runs in one group
   never overlap inside the reusable workflow, that a job-level `concurrency`
   key with `queue: max` is accepted inside a called workflow and keeps both,
   whether time spent waiting in the queue counts toward `timeout-minutes`, that
   a just-created status is returned by the next list read, that the created
   status's `creator.id` is the App's bot user ID, that requirement 3's App read
   with the App token and bot-user read with `github-token` succeed for R1's
   App, whether a job timeout sends the same signals as a cancellation, that the
   next queued job does not start while a cancelled or timed-out job's
   always-run attempt is still running, and, from a recorded or live response,
   that created, updated, and reread comment bodies are byte-identical, as T3
   requires. It also shows that the relaunched child dies when the runner kills
   the entry process's tree, and whether the runner signals the whole process
   group (a second SIGINT the handler then ignores). If it shows overlapping
   jobs in one group, queue time counting toward `timeout-minutes`, a job
   timeout without the cancellation signals, or a queued job starting during an
   always-run attempt, the design returns to review before the trial.

## Out of Scope (Deferred)

- An external store with a true conditional write: unnecessary unless the
  concurrency guarantee proves insufficient.
- Recovering a dead owner without a new CI attempt: T1 forbids it.
- Adopting consumers other than R1: `repo-adoption`. A consumer whose old
  reviewer writes the `dependabot-review` context with the same App would see
  live runs fail, since `confirm` treats such records as ownership errors or
  `lost`; `repo-adoption` plans that cutover.

## Open Questions

1. **Concurrency inside a reusable workflow.** GitHub documents at most one
   running job per group and the `queue` property, but not how a called
   workflow's job-level group behaves. Success Criterion 4 checks it.
2. **`queue: max`.** Added after the backend choice, once the docs were read
   verbatim. With the default queue, a later run replaces a pending one: CI for
   successive Dependabot pushes can finish out of order while a review holds the
   group, and a manual reviewer rerun can also replace a pending run, leaving a
   current head unreviewed until CI runs again. `queue: max` keeps waiting runs
   up to GitHub's documented maximum, beyond which GitHub cancels new runs
   without a status. Confirmed: the user approved this spec on 2026-12-19,
   which approves `queue: max`.
3. **App read for a private App.** GitHub's "Get an app" page states no
   authentication rule and lists 403 and 404 without conditions. Task 2's
   controlled run on 2026-12-19,
   [#563](https://github.com/andrewpucci/dependency-update-advisor/issues/563),
   found that a job's `github-token` reads a public App but gets 403 for a
   private one, while the private App's own installation token reads it.
   Confirmed: the user chose on 2026-12-19 to make requirement 3's App read
   with the App token, keeping the App private and `appId` in T3. The bot-user
   read stays on `github-token`, which read it in the same run. The user
   approved the amended spec as of commit 8e5d5f4 the same day.
4. **Comment list size.** Task 3's captures on 2026-12-20,
   [#564](https://github.com/andrewpucci/dependency-update-advisor/issues/564),
   found that GitHub accepts comments up to
   `limit:github.comment.maxBodyBytes` (262,144 bytes) and that a page of one
   such comment of control characters, which GitHub's JSON escapes to six
   bytes each, is 1,576,149 bytes. That is over
   `limit:github.maxResponseBytes` at any page size, so in a public repository
   one comment from anyone would fail the list closed. Confirmed: the user
   chose on 2026-12-20 to give the comment list a response bound of its own
   and a page-size ladder (requirement 13), so one such comment never fails
   the list; a count bound remains. The user approved the amended spec as of
   commit 3a57d26 the same day.
