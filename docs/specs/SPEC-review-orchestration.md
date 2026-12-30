# Spec: W2 Review Orchestration

Status: approved for planning, 2026-11-08. The user approved this specification
with edits and invoked `as-plan`; execution requires separate approval of the
resulting plan. Supporting contract for `shared-review`, scoped to
[W2 #26](https://github.com/andrewpucci/dependency-update-advisor/issues/26).
The approved [shared-review contract](SPEC-shared-review.md), [event
verification](SPEC-event-verification.md), [execution-status](SPEC-execution-status.md),
[managed-comments](SPEC-managed-comments.md), [GitHub reads](SPEC-github-read.md),
and [reusable workflow](SPEC-reusable-workflow.md), together with
[trusted config](SPEC-config-parser.md), [source context](SPEC-source-context.md),
and [packet validation](SPEC-review-packet.md), remain authoritative. This
draft does not select a production claim backend or authorize live publication.

G1 amendment
([#282](https://github.com/andrewpucci/dependency-update-advisor/issues/282)):
the [review-publication spec](SPEC-review-publication.md#amendments)'s **W2**,
**W2 Amendment 3 item 8**, and **T2 and W2 requirement 5, owner order**
amendments, approved on 2026-12-19, change this spec; that text applies where
the two differ.

Limit citation amendment (L10,
[#382](https://github.com/andrewpucci/dependency-update-advisor/issues/382)):
the user approved this spec's change on 2026-11-26. It cites register
entries as `limit:<id>` instead of stating their values, with no value
change.

**Diagnostic amendment, approved for planning 2026-11-11:** The R1 no-write
rehearsal recorded the intentionally redacted `internal-failure` outcome, but
that aggregate does not identify a safe investigation boundary. The evidence
is recorded in [#27](https://github.com/andrewpucci/dependency-update-advisor/issues/27).
The user approved the following amendment for planning on 2026-11-11 and
approved its execution on 2026-11-11; the work is merged. This amendment does
not authorize live publication or a production claim backend.

**Diagnostic Amendment 2 (freshness time allowance and stage detail), approved
for planning and execution 2026-11-11:** the first rehearsal that reported a
stage was `unclassified`;
[#297](https://github.com/andrewpucci/dependency-update-advisor/issues/297)
tracked the cause and its ordered tasks (#299-#304). Its code (#299-#303) is
merged, the R1 caller is re-pinned in
[PR #308](https://github.com/andrewpucci/dependency-update-advisor/pull/308),
and its rehearsal is recorded on #304. It does not authorize live publication or
a production claim backend.

**Diagnostic Amendment 3 (pre-startup allowance), approved for planning and
execution 2026-11-11, implemented (#310-#312) and merged into `main` in
[PR #313](https://github.com/andrewpucci/dependency-update-advisor/pull/313):**
the job clock starts inside `runStartup`, after time the runner has already
spent
([#306](https://github.com/andrewpucci/dependency-update-advisor/issues/306)).
Its `preStartupAllowanceMs` value was chosen by the user on 2026-11-11.

The user approved this W2 supporting-contract map on 2026-11-08:

| Supporting contract            | Responsibility                                                                                                                  | Depends on                                          |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| `review-orchestration`         | Bind an action invocation to a current Dependabot PR and coordinate existing read, evidence, analysis, and rendering contracts. | W1, T1, T2, T3, D1, M1/M2, S1/S2/S3, N2, X1, U2, O1 |
| `review-publication`           | Exclusive ownership, ordered status/comment writes, recovery, and no-write rehearsal behavior.                                  | `review-orchestration`, T2, T3                      |
| `shared-release-observations`  | Reuse exact PyPI release observations across S2 and S3 within a review.                                                         | `review-orchestration`, S2, S3                      |
| `bounded-reader-consolidation` | Move eligible legacy readers to shared bounded-request plumbing without changing documented outcomes.                           | Existing reader contracts                           |

Build order: `review-orchestration` -> `review-publication` ->
`shared-release-observations`; `bounded-reader-consolidation` may proceed
once its preservation tests are ready. The remaining rows receive their own
drafts only after this one is reviewed.

## Objective

Replace the action package's fail-closed startup stub with a credential-aware,
bounded coordinator. For a valid, current Dependabot CI completion, it
constructs the existing T1/C1/C2/D1/evidence/M2/O1 handoffs exactly once and produces
one redacted review outcome for the later publication contract. It never loads
PR code, treats unavailable data as empty evidence, leaks a credential, or
claims that a live review was published.

The immediate users are shared-review maintainers and future consumer adoption.
Success is integration tests for current-head, invalid-config, incomplete
evidence, model failure, stale-run, and duplicate-run behavior, plus a
controlled no-write rehearsal. A real status or comment write remains outside
this contract until `review-publication` and consumer adoption approve a
production claim backend.

## Assumptions and Decisions

1. W1 supplies four declared inputs: `github-token`, `app-token`,
   `llm-api-key`, and `ci-workflow`. W2 rejects an absent or empty value for
   review execution; the workflow-level required-secret check may pass an
   empty string. An empty LLM key does not prevent T1 verification and claim
   acquisition using otherwise valid inputs for a failure-status-only handoff.
2. The expected repository owner/name and numeric ID come from the runner's
   trusted repository context, never the event. Planning must verify the exact
   called-workflow context variables before selecting the runtime adapter.
3. `ci-workflow` is a repository-relative `.github/workflows/` path. W2
   validates that shape and resolves its ID and exact returned path at
   GitHub's fixed API origin; it does not assume a full path is a REST selector.
4. W2 receives an injected atomic `ClaimStore`. A test implementation is the
   only backend in scope. Production storage, credentials, retention, and
   consumer configuration belong to `repo-adoption`; this draft adds no
   service or permission.
5. An empty LLM key fails the review even for a proven-empty inventory.
6. W1 supplies no checkout. W2 resolves the consumer's authenticated default
   branch once to a full commit SHA, then uses bounded API reads at that SHA
   to materialize the trusted temporary filesystem snapshot required by C1/C2.
   This snapshot is data only; no repository code or scripts are executed.

## Commands

```sh
npm ci
npm run lint
npm run format:check
npm run check
npm test -- --run
npm run build
git diff --exit-code
test -z "$(git status --porcelain --ignored --untracked-files=all | grep -v '^!! node_modules/')"
```

Use focused orchestration tests while iterating, then run the full sequence on
the exact revision. Build and clean-tree checks preserve the committed bundle
and licence notices; they do not authorize a live action run.

## Project Structure

```text
src/index.ts                  -> action entry point; invokes W2 after startup checks
src/review.ts                 -> coordinator and tagged outcome algebra (new)
src/review.test.ts            -> mocked end-to-end coordinator tests (new)
src/github-client.ts          -> fixed-origin, bounded GitHub adapter (new)
src/github-client.test.ts     -> URL, transport, and capability tests (new)
src/event.ts                  -> T1 identity/freshness validation
src/github-read.ts            -> D1 immutable evidence session
src/config.ts, src/context.ts -> C1/C2 trusted config and bounded source context
src/evidence/*.ts             -> collectors; receive neither App nor LLM token
src/analysis/*.ts             -> M1/M2; only adapter receives LLM key
src/status.ts, src/comments.ts -> T2/T3, used by the later publication contract
```

Planning selects exact exports and filenames but may not duplicate an existing
validator or weaken a bounded-read contract.

## Code Style

Use strict TypeScript, ESM, immutable copied boundary values, injected
dependencies, and explicit tagged outcomes. Every environment value and API
response is untrusted until its owning contract validates it. Never log raw
responses, error messages, model data, excerpts, or credentials.

```ts
const current = await reverifyReviewBinding(binding, reads);
if (current.kind !== 'fresh') return { kind: 'not-published', reason: current.kind };

const claim = await claims.read(binding.identity);
if (claim.kind !== 'owned') return { kind: 'not-published', reason: 'ownership' };

return Object.freeze({ kind: 'ready-for-publication', binding, packet, decision });
```

Each dependency receives only its needed capability: GitHub evidence gets the
read token, registries get credential-free fetch, the M1 adapter gets the LLM
key, and a future T2/T3 publisher gets the App token. No downstream module
receives `process.env` or a general fetch function.

## Requirements

1. **Input and context validation.** Reject an invalid event, trusted
   repository context, workflow path, or empty declared input before any
   collector or model operation. Invalid or unverifiable identity authorizes
   no publication handoff. With otherwise valid inputs, an empty LLM key
   still permits T1 verification and exclusive claim acquisition so a fresh,
   owned failure can request a failure status without a comment. Missing read
   credentials must not fall back to the App token or event identity.
   Diagnostics and stderr contain no secret or raw input.
2. **Fixed, bounded GitHub transport.** Use only `https://api.github.com`,
   separately encode path segments, reject redirects, and bound W2 request
   count, bytes, and elapsed time. Cancellation/close aborts work and releases
   bodies. Existing distinctions, including permission/feature versus rate-limit
   403, are preserved.

   Approved execution envelope, amended 2026-11-09:
   `limit:evidence.envelope.maxRequests` total requests,
   `limit:evidence.envelope.maxResponseBytes` per response,
   `limit:evidence.envelope.maxTotalBytes` total response bytes, a
   `limit:evidence.envelope.requestTimeoutMs` request timeout, and a
   `limit:evidence.envelope.totalTimeoutMs` total deadline. Exceeding any
   bound is a fail-closed unavailable outcome; it does not replace an
   individual reader's approved limits.

   The requests and bytes are divided between readers; one reader never
   borrows from another. The time limit is one shared deadline, except that
   freshness reads are bounded by the job window (Diagnostic Amendments 2
   and 3).

   | Reader                                    | Request ceiling                                                      | Request share scales on        | Byte ceiling                                                           | Byte share scales on          |
   | ----------------------------------------- | -------------------------------------------------------------------- | ------------------------------ | ---------------------------------------------------------------------- | ----------------------------- |
   | Snapshot reads (repository, commit, tree) | `limit:evidence.allocation.transport.snapshot.maxRequests`           | fixed                          | `limit:evidence.allocation.transport.snapshot.maxTotalBytes`           | fixed                         |
   | Freshness (workflow, run, PR, compare)    | `limit:evidence.allocation.transport.freshness.maxRequests`          | fixed                          | `limit:evidence.allocation.transport.freshness.maxTotalBytes`          | fixed                         |
   | GitHub evidence session                   | `limit:evidence.allocation.session.maxRequests`                      | fixed                          | `limit:evidence.allocation.session.maxTotalBytes`                      | fixed                         |
   | npm registry details                      | `limit:evidence.allocation.registry.maxRequests`                     | npm inventory members          | `limit:evidence.allocation.registry.maxTotalBytes`                     | fixed                         |
   | Upstream evidence                         | `limit:evidence.allocation.upstream.maxRequests`                     | direct and transitive members  | `limit:evidence.allocation.upstream.maxTotalBytes`                     | direct and transitive members |
   | Advisory lookup                           | `limit:evidence.allocation.advisory.maxRequests`                     | direct and transitive members  | `limit:evidence.allocation.advisory.maxTotalBytes`                     | fixed at the ceiling          |
   | Signals: malware                          | `limit:evidence.allocation.signals.readers.malware.maxRequests`      | every member, plus direct ones | `limit:evidence.allocation.signals.readers.malware.maxTotalBytes`      | fixed at the ceiling          |
   | Signals: npm publish times                | `limit:evidence.allocation.signals.readers.publishTimes.maxRequests` | npm members                    | `limit:evidence.allocation.signals.readers.publishTimes.maxTotalBytes` | fixed at the ceiling          |
   | Signals: npm registry policy              | `limit:evidence.allocation.signals.readers.registry.maxRequests`     | fixed at the ceiling           | `limit:evidence.allocation.signals.readers.registry.maxTotalBytes`     | fixed at the ceiling          |
   | Signals: PyPI metadata                    | `limit:evidence.allocation.signals.readers.metadata.maxRequests`     | uv members                     | `limit:evidence.allocation.signals.readers.metadata.maxTotalBytes`     | uv members                    |
   | Signals: Actions upstream                 | `limit:evidence.allocation.signals.readers.upstream.maxRequests`     | fixed at the ceiling           | `limit:evidence.allocation.signals.readers.upstream.maxTotalBytes`     | fixed at the ceiling          |

   Fitted share values amendment
   ([#371](https://github.com/andrewpucci/dependency-update-advisor/issues/371)):
   the user approved the B12 fit on 2026-11-26. A scaled reader's request
   share is `min(ceiling, base + rate × members)`, rounded up, computed from
   trusted inventory when the reader opens. The bases and rates are the
   `measured` register entries listed in the
   [fitted share values amendment](SPEC-evidence-coverage.md#fitted-share-values-amendment)
   (F2 and F3). A one-member change
   gets a few requests per scaled reader, so a runaway reader stops sooner;
   a large group gets more, up to the ceiling, and past it ends incomplete
   with a `budget` reason. The `limit:evidence.envelope.totalTimeoutMs`
   deadline, not the request count, bounds a very large group. The upstream
   reader's share holds only its optional lookups: required ones can use its
   ceiling whatever the size of the change ([Required Lookup Requests
   Amendment](SPEC-evidence-coverage.md#required-lookup-requests-amendment),
   2026-12-30). The npm
   registry reads go to `registry.npmjs.org` and never count against the
   research GitHub quota.

   uv share sizing amendment
   ([#467](https://github.com/andrewpucci/dependency-update-advisor/issues/467)):
   the maintainer approved its values on 2026-11-27. The upstream byte
   share scales on direct and transitive members, and the PyPI metadata
   share's requests and bytes scale on uv members, by the same formula
   with A1.5's byte floor of one full response. Their bases, rates, and
   ceilings are listed in the
   [uv share sizing amendment](SPEC-evidence-coverage.md#uv-share-sizing-amendment).
   The advisory request ceiling is derived from the
   `limit:evidence.envelope.totalTimeoutMs` deadline, and the malware request
   ceiling from `limit:packet.changes` (U5). Every other byte
   share stays at its ceiling, and the envelope totals stay the sums of the
   ceilings.

   The snapshot share covers C1's `limit:context.maxSourceCandidates` excerpt
   files with their directories. Freshness reads are reserved separately so a
   heavy snapshot cannot prevent the checks that keep a finished review
   valid. A failed freshness read is an internal failure, never a stale head;
   its time bound is the job window, not the shared
   `limit:evidence.envelope.totalTimeoutMs` deadline (Diagnostic Amendments 2
   and 3).

3. **Credential separation.** `github-token` performs GitHub reads;
   `app-token` is reserved for later publication. Collectors, source context,
   public registries, and M1/M2 never receive the App token; collectors and
   GitHub transport never receive the LLM key. Registry requests omit
   credentials and reject cross-origin continuation. Research requests to
   `https://api.github.com` (advisories, releases, comparisons) carry the same
   `github-token` as the consumer reads, because the unauthenticated limit of
   60 requests an hour cannot cover a real group; that token is sent to no
   other host, and every other research request stays credential-free.
4. **Current binding.** Resolve the expected workflow from trusted context and
   `ci-workflow`, then call T1 with bounded reads and replay state. T1 skip,
   error, or stale freshness is terminal and is ineligible for publication.
   Reverify the immutable binding before every later externally mutating
   handoff.
5. **Exclusive claim.** Atomically claim the complete T1 identity with owner
   nonce, state, and monotonic generation. Only the present owner continues;
   duplicate identity is skipped. A later eligible attempt for the same PR
   supersedes the earlier owner, which observes `lost` before every later
   external write. An abandoned owner cannot resume; recovery needs a new
   eligible attempt. A local set or read-then-write implementation fails this
   requirement.
6. **Bounded pipeline and cleanup.** While fresh and owned, load C1 config
   through the snapshot contract below before collectors start. Invoke D1 and
   each applicable npm, Actions, and uv collector, then collect C2 context for
   the dependency identities and supply it before validating the assembled T4
   packet. Preserve each coverage/reason in T4/T5. Invoke S1/S2/S3, M2, and O1
   only through their documented, validated interfaces, using the same
   successful C1 config and policy
   evaluation time. Never fabricate an empty inventory, advisory, or decision.
   Close every session and remove the temporary snapshot in `finally`;
   cancellation reaches pending work and late results are ignored.
7. **Publication handoff only.** Return distinct redacted outcomes:
   `skipped`, `stale`, `invalid-config`, `incomplete-evidence`,
   `model-unavailable`, `complete`, and `internal-failure`. Keep status
   eligibility separate from comment eligibility. A fresh, owned failure
   retains its immutable binding and claim attribution for a failure-status-only
   handoff even when no body can be rendered. Invalid config, an empty LLM key,
   unusable analysis input, and renderer failure preserve the prior comment;
   they never require a fabricated packet or brief to request failure. A
   complete or accurately rendered incomplete result may also supply a
   comment-ready body. The handoff states whether a body exists, separately
   from what the outcome may eventually do. When no packet could be assembled,
   it also names each source that gave no usable evidence (an ecosystem or the
   packet) with one fixed evidence reason, never error text. A group too large
   for the brief to render without truncating a required item is a failure
   with a `brief` gap and reason `budget`, not a defect. Only a complete
   result is eligible for eventual success, after publication confirms the
   current-head comment was recorded.
   Skipped, stale, unverified, or unowned outcomes authorize neither status nor
   comment publication. This contract calls neither T2/T3 writer nor a real
   App-token request; the later publisher rechecks freshness and ownership.

   Amended (L11, item 1 review follow-up, 2026-11-28,
   [#383](https://github.com/andrewpucci/dependency-update-advisor/issues/383)):
   when the body is the decision digest, the full review for the run's step
   summary is returned beside it, and nothing writes it until publication is
   wired (D4). Until then the handoff gains one optional field,
   `stepSummary`, set only in that case: the summary's UTF-8 byte length and
   its `sha256` digest in lowercase hex, never its text. The rehearsal trace
   copies it. No other handoff, status, or comment field changes.

8. **No-write rehearsal.** A rehearsal sink records intended pending/failure/
   success/comment operations, binding, and ordering without a network write.
   It refuses a real App token, has no live-client fallback, and emits only
   bounded, sanitized traces.
9. **Startup diagnostics.** Replacing A1's stub retains its fail-closed
   self-check exit behavior and redaction guarantee. An operator-visible check
   name requires an action-package amendment and a sentinel-redaction test;
   errors and stacks remain forbidden.

## Diagnostic Amendment: Fixed Internal-Failure Stages

This amendment preserves the current outcome contract while making the
no-write rehearsal diagnosable without exposing exception data. It is scoped to
the action's bounded stderr and rehearsal trace; it introduces no status,
comment, configuration, permission, token, trigger, or network-write change.

1. **Additive, fixed detail.** `internal-failure` remains the exact public
   `ReviewOutcomeKind`. An internal failure carries exactly one optional
   `InternalFailureStage` selected from this closed vocabulary:

   - `snapshot` — resolving or materializing the trusted default-branch
     snapshot, including C1/C2 inputs;
   - `packet` — collecting or validating the evidence packet before research;
   - `research` — S1/S2/S3 evidence acquisition and aggregation;
   - `assessment` — M1/M2 analysis or O1 brief rendering;
   - `handoff` — constructing or recording the otherwise publication-eligible
     handoff; or
   - `unclassified` — any unexpected boundary not safely attributable to one
     of the preceding stages.

   The stage is a literal selected by trusted code. It must not be derived from
   an exception name, message, stack, response body, URL, config value, source
   content, PR input, credential, or provider output. Non-`internal-failure`
   outcomes carry no stage.

2. **Redacted reporting.** When a no-write rehearsal records an internal
   failure, its bounded stderr line includes only the literal outcome and
   stage, in the form `internal-failure at <stage>`; Diagnostic Amendment 5
   adds its fixed reason only for `assessment`. The trace may retain that same
   literal stage with the existing binding and operation ordering. No
   stage is sent to a status, comment, or future publisher by this amendment.
   The existing fixed startup diagnostics remain the only output for startup
   self-check failures; an uncategorized exception at that boundary maps to
   `unclassified` if it reaches the rehearsal result.
3. **Fail-closed preservation.** Mapping a stage neither converts an outcome
   to success nor makes a skipped, stale, unverified, or unowned attempt
   publication eligible. Every cleanup, cancellation, ownership, freshness,
   credential-separation, and no-live-write requirement above remains
   unchanged. Failure to classify safely uses `unclassified`; it never emits
   raw diagnostic data.
4. **Required checks.** The implementation must inject a sentinel-bearing
   failure at each classified boundary and prove the corresponding literal
   stage is reported. It must also inject an unexpected failure and prove it
   maps to `unclassified`. The action-level rehearsal test must assert its
   shipped bundle emits the exact fixed diagnostic form. All those tests must
   prove stderr and traces omit the sentinel, plus credentials, config values,
   source lines, raw exception text, response bodies, URLs, and stacks. A
   named mutation that interpolates an exception message or selects a stage
   outside this vocabulary must fail a test. Existing no-write assertions must
   continue to prove that no status, comment, App-token request, or other live
   write occurs.

### Amendment Boundaries

- **Always:** retain the exact outcome kinds and redaction guarantee, use only
  the six literal stages above, and record a stage only for
  `internal-failure`.
- **Ask first:** add or rename a stage, surface it in status or comment text,
  change A1's startup interface, alter the workflow trigger, or change an App
  permission or secret.
- **Never:** report a raw error or external payload, infer a stage from
  untrusted data, weaken fail-closed behavior, or use this diagnostic work to
  start publication or production-claim implementation.

## Diagnostic Amendment 2: Freshness Time Allowance and Stage Detail

**Status: approved for planning and execution 2026-11-11; implemented and merged
into `main` (#299-#303); the R1 caller is re-pinned in
[PR #308](https://github.com/andrewpucci/dependency-update-advisor/pull/308),
and its rehearsal is recorded on #304.** The user approved this amendment and
its `freshnessAllowanceMs` of `limit:job.freshnessAllowance` for planning on
2026-11-11 (it was Ask-first under the approved execution envelope and the first
amendment's boundaries), approved the plan, and approved its execution the same
day. The amendment does not authorize live publication or a production claim
backend. Effort tier: L (crosses `startup`, the GitHub transport, `pipeline`,
`handoff`, and amends approved text). Evidence and the reproduction are in
[#297](https://github.com/andrewpucci/dependency-update-advisor/issues/297).

A rehearsal whose model step ends after the GitHub transport's
`limit:github.totalTimeoutMs` window cannot make its final freshness reads, so a
valid result is reported as `internal-failure at unclassified`. The approved
text causes this: the transport clock starts before `runReview`, "the time limit
is one shared deadline", and "a failed freshness read is an internal failure".
The result must still be re-verified; ending it as `incomplete-evidence` would
hand off a comment-eligible result without checking the head, so this amendment
does not do that.

1. **Freshness reads use the job window.** One job-start timestamp, taken by
   startup before the first GitHub read, is the only clock origin for the
   GitHub transport and for `runReview` (its evidence, research, and analysis
   deadlines). Freshness reads (workflow, run, PR, comparison) are exempt from
   the shared `limit:evidence.envelope.totalTimeoutMs` evidence deadline and
   are bounded instead by their own request and byte shares, the
   `limit:github.requestTimeoutMs` request timeout, and the end of the job
   window (job start plus the `limit:job.budget` job budget). Each freshness
   request's timer is the smaller of the request timeout and the time left in
   the job window, so a read after `limit:evidence.envelope.totalTimeoutMs` is
   neither refused nor clamped to a near-zero timer. Every other reader keeps
   the shared deadline. Freshness reads still return the fixed `budget` reason
   once their own bounds are spent.
2. **Reserved analysis deadline.** The deadline passed to analysis is the job
   start plus the job budget minus `freshnessAllowanceMs`, so the final
   freshness check always has the allowance inside the job. The analysis layer
   already stops at the smaller of that deadline minus its
   `limit:analysis.publicationReserveMs` publication reserve and
   `limit:analysis.maxAnalysisMs` after its own start; the allowance stacks on
   that reserve, so the model ends by `limit:job.budget` minus
   `limit:job.freshnessAllowance` and `limit:analysis.publicationReserveMs`
   after the job start and the final check by about `limit:job.budget` minus
   `limit:analysis.publicationReserveMs`.

   Amended (L11; approved by the maintainer on 2026-11-28,
   [#383](https://github.com/andrewpucci/dependency-update-advisor/issues/383)):
   the analysis layer stops at that deadline minus its publication reserve
   alone. `limit:analysis.maxAnalysisMs` no longer caps analysis from its own
   start; it is the least analysis time a run gets, a copy of
   `limit:job.maxAnalysisTimeMs`, so evidence that ends early leaves its
   unspent time to analysis.

3. **Value: `freshnessAllowanceMs` = `limit:job.freshnessAllowance`.** It
   is the derived minimum: three sequential reads (run, PR, comparison) at the
   `limit:github.requestTimeoutMs` request timeout cover one full
   re-verification, the only freshness check that must follow the model. The
   user approved this value on 2026-11-11; changing it needs a new approval.
4. **Fixed freshness detail.** Add `freshness` to `InternalFailureStage`. It
   replaces `unclassified` at the entry check, the checks before research and
   before the model, and the final check, whether the check returned `error`
   or its own read threw. When the stage is `freshness`, the failure also
   carries a fixed `field` from `ownership`, `run`, `pullRequest`,
   `comparison`, or `binding`, and a fixed `reason`: the `EvidenceReason` the
   read adapter reported, or `mismatch`, `input`, or `unknown` when none
   applies. The read adapter's fixed reason travels on the `VerificationError`
   (`reason`, per the approved amendment in
   [SPEC-event-verification](SPEC-event-verification.md)) and is mapped in
   trusted code, never from error text. When several checks fail, the first one
   that could not verify is reported; a later failure to verify does not
   replace it, though proof that the head moved still ends the attempt as
   `stale`. `ownership` is the claim-store read, which has no `VerificationError`
   source today. No other stage carries `field` or `reason`.
5. **Reporting.** For `freshness` the stderr line is
   `internal-failure at freshness (<field> <reason>)` (for example
   `(run budget)`); `assessment` has Diagnostic Amendment 5's fixed reason,
   and every other stage keeps the exact first-amendment form. The trace
   retains the same literals. The fields appear on the trace and
   stderr only, not on the exported `ReviewHandoff` (which gains only the
   `freshness` stage literal). The detail reaches the trace in the diagnostics
   record passed to `RehearsalSink.record`
   ([SPEC-review-diagnostics](SPEC-review-diagnostics.md)) and reaches stderr on
   the `handed-off` pipeline result. The `failed` result (handoff recording) is
   always stage `handoff` and carries only its stage, never `field` or
   `reason`. Startup self-check diagnostics are unchanged.
6. **Supersedes when implemented.** The first amendment's "six literal
   stages" (Always line) and its item 2 exact form are amended by items 4 and 5
   once this amendment is implemented; its "Ask first" list is satisfied by
   this approval. The envelope text "The time limit is one shared deadline" and
   the freshness-share sentence are narrowed by item 1. The expected values in
   `src/pipeline.test.ts` (the freshness cases) change from `unclassified` to
   `freshness`. The `src/startup.test.ts` unexpected-failure case throws in
   startup before `runReview` runs, so it stays `unclassified`; a new startup
   test covers the `freshness` form.
7. **Fail-closed preservation.** Neither the allowance nor the new fields
   convert an outcome to success or make a skipped, stale, unverified, or
   unowned attempt publication eligible. The final freshness check still gates
   every handoff, and a freshness read that fails within the job window is still
   an internal failure.
8. **Required checks.** Tests must prove:
   - the motivating case: a model step that finishes after the
     `limit:github.totalTimeoutMs` window, with an unmoved head, completes its
     freshness re-verification and reports its normal outcome, not
     `internal-failure`, through the real startup harness with an injected
     clock;
   - one clock origin: a job start that differs from the pipeline's own `now()`
     moves the evidence, research, and analysis deadlines, and a clock that
     advances during workflow resolution does not shift the job window;
   - the request timer: with fake timers, a freshness read made after
     `limit:github.totalTimeoutMs` stays pending for the
     `limit:github.requestTimeoutMs` request timeout and then times out, and
     one made near the job end times out at the time left;
   - a head that moved during that late window is still `stale`, and a
     freshness read that fails within the job window reports
     `internal-failure at freshness (<field> <reason>)` for each `field`,
     including the `mismatch` and `input` reasons and a throwing ownership read
     at each of the four sites;
   - evidence readers still stop at the shared deadline, and the analysis
     deadline leaves the allowance free;
   - sentinel-bearing failures leave stderr and traces without the sentinel,
     credentials, config values, source lines, exception text, response
     bodies, URLs, and stacks, and no other stage carries `field` or `reason`.

   Named mutations that must each fail a test: exempting a non-freshness
   reader from the shared deadline; removing the analysis-deadline reservation
   (asserted directly on the deadline, because the existing
   `limit:analysis.publicationReserveMs` reserve hides it end to end); using
   the pipeline's own clock instead of the shared job start; computing a
   freshness request timer from the `limit:github.totalTimeoutMs` window;
   mapping `field` while ignoring the
   read result's `category`; reporting an unlisted `field` or `reason` or
   deriving either from an exception name or message; and recording either on a
   non-`freshness` stage. The shipped-bundle test asserts the exact `freshness`
   stderr form and that no status, comment, App-token request, or other live
   write occurs.

### Considered and not proposed

- A `cause` taxonomy (`deadline`, `aborted`, `rejected`, `threw`), a `reached`
  progress marker, and an `elapsed` counter. The reproduction in #297 already
  names the failing path. `reached` can move backwards (`collectContext` runs
  inside the packet boundary) and `elapsed` has no single origin; revisit them
  only if a later rehearsal leaves a failure unexplained.
- The failing collector (`npm`, `actions`, `uv`) for a `packet` failure and
  request or byte counters: need per-collector or accounting plumbing without a
  current failure that requires them.

### Amendment 2 Boundaries

- **Always:** keep the final freshness check as a gate for every handoff, bound
  every read, and choose reported values in trusted code from closed
  vocabularies.
- **Ask first:** set `freshnessAllowanceMs`, add or rename a stage, field, or
  reason, report any number, surface these fields in status or comment text, or
  change the workflow trigger, an App permission, or a secret.
- **Never:** end an unverified or late result as `incomplete-evidence` to avoid
  the failure, report a raw error or external payload, infer a value from
  untrusted data, weaken fail-closed behavior, or start publication or
  production-claim implementation.

## Diagnostic Amendment 3: Pre-Startup Allowance

**Status: approved for planning and execution 2026-11-11; implemented
(#310-#312) and merged into `main` in
[PR #313](https://github.com/andrewpucci/dependency-update-advisor/pull/313).**
The user chose the fixed-margin approach and a `preStartupAllowanceMs` of
`limit:job.preStartupAllowance`, then invoked `as-plan` on this reviewed draft,
which is the approval for planning. Plan and execution approval were separate
gates, and the user approved execution the same day. It does not authorize live
publication or a production claim backend. Effort tier: L (crosses `budget`, the
GitHub transport, and `pipeline`, and amends approved text, as Amendment 2 did).
Evidence is in
[#306](https://github.com/andrewpucci/dependency-update-advisor/issues/306),
found in the fresh-context review of PR #305.

`JOB_BUDGET_MS` (`limit:job.budget`) equals the review workflow's
`timeout-minutes` (`limit:workflow.dependabotReview.review.timeoutMinutes`),
but every deadline measures it from the job-start
timestamp `runStartup` takes after the app-token step, action setup, Node load,
and self-check. Time spent before that timestamp is not counted, so the
pipeline's window can end after the runner's. By code reading, the final
freshness check ends at about `limit:job.budget` minus
`limit:analysis.publicationReserveMs` on the startup clock today and the
`limit:analysis.publicationReserveMs` publication reserve absorbs the
pre-startup time; no rehearsal has reached it. It becomes reachable once
publication spends that reserve.

1. **A fixed margin, not a new anchor.** The pipeline treats the job window as
   `jobWindowMs` = `JOB_BUDGET_MS` - `preStartupAllowanceMs`, measured from the
   existing startup job-start timestamp. No workflow-run or job start time is
   read, and no epoch time is converted to the monotonic clock. `timeout-minutes`
   and `JOB_BUDGET_MS` are unchanged.
2. **Value: `preStartupAllowanceMs` = `limit:job.preStartupAllowance`.** The
   user chose it on 2026-11-11. It is an allowance for the app-token step,
   action download, Node load, and self-check, not a measured minimum: no
   recorded rehearsal timing exists in this repository. Changing it needs a new
   approval. If a rehearsal shows pre-startup time near or above it, that is a
   finding for this amendment's owner, not a reason to tune the value silently.
3. **Both readers use the window.** Wherever Amendment 2 says "the job window"
   or "job start plus the job budget" (the freshness read window and each
   freshness request's timer, and the analysis deadline), the end is
   `jobWindowMs` after the job start. The analysis deadline is the job start
   plus `jobWindowMs` minus `freshnessAllowanceMs`. With the unchanged
   `limit:analysis.publicationReserveMs` analysis reserve, the model ends by
   `limit:job.window` minus `limit:job.freshnessAllowance` and
   `limit:analysis.publicationReserveMs` after the job start and the final
   freshness check by about `limit:job.window` minus
   `limit:analysis.publicationReserveMs`. With the full
   `limit:job.preStartupAllowance` allowance spent, that is `limit:job.budget`
   minus `limit:analysis.publicationReserveMs` on the runner clock, leaving
   `limit:analysis.publicationReserveMs` for publication. The shared
   `limit:evidence.envelope.totalTimeoutMs` evidence deadline and every other
   deadline are unchanged.
4. **One definition.** `jobWindowMs` is derived in `src/budget.ts` and is the
   only value the transport and the pipeline read; neither subtracts the
   allowance itself.
5. **Fail-closed preservation.** The allowance only shortens the window. It
   converts no outcome to success, adds no read or credential, and leaves the
   final freshness check as the gate for every handoff. A freshness read
   started at or after the end of the window is refused with the fixed `budget`
   reason; one still in flight when the window ends is aborted and reports the
   fixed `timeout` reason, as Amendment 2 item 8 requires.
6. **Required checks.** Tests must prove:
   - through the real startup harness, with an injected clock that reads
     `limit:job.preStartupAllowance` when startup takes the job start (the
     full allowance spent before startup), a model that advances that same
     clock to one millisecond before the analysis deadline it receives, and an
     earlier advance during evidence so the publication reserve, not the
     `limit:analysis.maxAnalysisMs` analysis cap, sets that deadline: every
     read of the final freshness check ends no later than `limit:job.budget`
     minus `limit:analysis.publicationReserveMs` on the injected clock, which
     leaves the `limit:analysis.publicationReserveMs` publication reserve
     intact. The test hard-codes the literal value of that formula, not one
     derived from the constants under test, and a control with the same
     evidence advance and no model delay is compared. The check fails on the
     code before this amendment (the final reads end at about 855,000);
   - the analysis deadline passed to `reviewPacket` equals job start plus
     `jobWindowMs` minus `freshnessAllowanceMs`, asserted against the literal
     value, not a recomputation from the constants (the analysis layer
     subtracts its own `limit:analysis.publicationReserveMs` reserve from it,
     which hides it end to end);
   - a freshness read made at `jobWindowMs` after the job start is refused with
     `budget`, one made just before it is served, and its request timer is the
     smaller of the request timeout and the time left in `jobWindowMs`;
   - evidence readers still stop at the shared
     `limit:evidence.envelope.totalTimeoutMs` deadline;
   - `src/budget.test.ts` pins `preStartupAllowanceMs` to
     `limit:job.preStartupAllowance` and `jobWindowMs` to `limit:job.window`
     as literals, so an allowance of zero or one subtracted twice inside
     `budget` fails.

   Named mutations that must each fail a test: measuring the transport window
   or the analysis deadline from `JOB_BUDGET_MS` instead of `jobWindowMs`; using
   `jobWindowMs` in only one of the two; subtracting the allowance twice; and
   setting `preStartupAllowanceMs` to zero. The existing tests that assert
   `JOB_BUDGET_MS` windows (`src/pipeline.test.ts`, `src/runtime.test.ts`)
   change to `jobWindowMs` with this amendment, including the two refusal
   tests at the end of the window, so each is tied to the new window explicitly.

7. **Supersedes when implemented.** Amendment 2's references to "the
   `limit:job.budget` job budget" and to a final check at about
   `limit:job.budget` minus `limit:analysis.publicationReserveMs` are narrowed
   by items 1 and 3; the `freshnessAllowanceMs` value is unchanged. The `src/pipeline.test.ts`
   expectations of an analysis deadline of 755,000 ms (job start -100,000) and
   855,000 ms become 695,000 ms and 795,000 ms.
8. **Revisit with publication.** The reserve this amendment protects is first
   spent by publication. The publication work re-checks the allowance against
   its own measured pre-startup time and records the result in its spec.

Amended (L11, item 10(b); approved by the maintainer on 2026-11-28,
[#383](https://github.com/andrewpucci/dependency-update-advisor/issues/383)):
the review's `timeout-minutes` moves from the job to the review step
(`limit:workflow.dependabotReview.review.steps.1.timeoutMinutes`), which the
runner times from the step's own start, after the action download and the
app-token step. `JOB_BUDGET_MS` (`limit:job.budget`) is that step timeout. The
job's `timeout-minutes` (`limit:workflow.dependabotReview.review.timeoutMinutes`)
is the step timeout plus the app-token step's own `timeout-minutes`
(`limit:workflow.dependabotReview.review.steps.0.timeoutMinutes`), derived
from that action's 12 requests at `limit:github.requestTimeoutMs` and its
retry waits, rounded up to 3 minutes; this replaces the user's 2026-11-11
allowance for the time before the step (job.preStepAllowance, deleted in the
item 10 review follow-up). The runner ends the job no earlier than either
step's own timeout unless the job setup and the app-token post step pass the
minutes the app-token step leaves, which fails closed.
`preStartupAllowanceMs` now covers only the in-step time before `runStartup`
takes the job start: Node load, the relaunch, and the self-check. It keeps
its value until a hosted-runner run of the recorded command,
`npm run probe:runtime-baseline` (its `startupMs`), gives a basis; that run
has not been made. Item 1's "`timeout-minutes` and
`JOB_BUDGET_MS` are unchanged" is narrowed accordingly; no job-start anchor is
read and no clock is converted.

Amended (L13; approved by the user on 2026-11-30,
[#385](https://github.com/andrewpucci/dependency-update-advisor/issues/385),
[Job Timeout Input Amendment](SPEC-limit-register.md#job-timeout-input-amendment)):
`JOB_BUDGET_MS` (`limit:job.budget`) is now the job timeout less the
app-token step's timeout, not the review step's timeout. The job's
`timeout-minutes` is the reusable workflow's `job_timeout_minutes` input,
not the step timeout plus the app-token step's, and the review step's
timeout copies it. `src/budget.ts` reads the budget, the window and both
allowances per run (`jobBudgetMs()`, `jobWindowMs()`,
`preStartupAllowanceMs()`, `freshnessAllowanceMs()`), and startup builds the
run register at the input before its first read.

Amended (L11, exit decision D3(a); approved by the maintainer on 2026-11-28,
[#383](https://github.com/andrewpucci/dependency-update-advisor/issues/383)):
`preStartupAllowanceMs` (`limit:job.preStartupAllowance`) is now derived:
the slowest in-step startup `npm run probe:runtime-baseline` measured
locally, after `npm run build` (`limit:runner.startupMs`), times 10, the
allowance of #467 for a slower runner, rounded up. It was measured in a
development container, not on a hosted runner; a hosted-runner run of the same
command remains a check, not a gate. The item 6 literals move with it: the
final freshness reads end by 667,220 ms (841,805 before G1 raised
`limit:analysis.publicationReserveMs`, #282) and the analysis deadline is
865,083 ms on the injected clock.

### Amendment 3 Boundaries

- **Always:** keep one derived `jobWindowMs`, keep the final freshness check as
  a gate for every handoff, and bound every read.
- **Ask first:** change `preStartupAllowanceMs`, `JOB_BUDGET_MS`, or
  `timeout-minutes`; add a run-start or job-start anchor read; or change the
  workflow trigger, an App permission, or a secret.
- **Never:** end an unverified or late result as `incomplete-evidence`, weaken
  fail-closed behavior, or start publication or production-claim implementation.

## Diagnostic Amendment 4: Fixed Model-Unavailable Reason

**Status: approved for planning, 2026-11-11, and for automatic execution; code
implemented for #314-#318 and merged; its closing rehearsal (#319, superseded
by #329) is recorded on #309 and ended `internal-failure at assessment`, whose
fixed reason Amendment 5 now names.** Scoped to
[#309](https://github.com/andrewpucci/dependency-update-advisor/issues/309).
It adds a reported value, which Amendment 2's boundaries make Ask-first, and
the user approved splitting `http` by status class and then approved the
amendment and invoked `as-plan` on 2026-11-11. A fresh-context review
followed, and the user approved applying all of its findings the same day
(the closed list gains `call_budget`; the reason is required). It does not
authorize live publication or a production claim backend. Effort tier: L
(crosses `analysis`, `assessment`, `review`, `pipeline`, `handoff`,
`reporting`, and `startup`, and amends approved text).

The R1 no-write rehearsal on the fixed code ended in `model-unavailable`
(caller run 43170508054 on `main` at `d7482f7`, shared workflow pinned to
`351cc6e`, Dependabot PR #276). The stderr line names only the outcome, and no
log or trace carries the cause: the action step ran about 298 s and printed
nothing else. The run log shows `llm-api-key: ***` was passed, and an empty key
returns before any request, so the 298 s points to analysis rather than a
missing key. That is inference; this amendment exists to replace it with a
recorded cause.

`model-unavailable` has two sources: an empty or unusable key (`pipeline` entry
and `assessment`), and an analysis result with `analysisUnavailable`, meaning at
least one decision unit and none assessed. The analysis layer already records a
closed category per unresolved unit (`src/analysis/batches.ts`); `assessment`
discards it.

1. **Fixed reason.** `model-unavailable` carries exactly one
   `ModelUnavailableReason`, required on that outcome, a literal chosen by
   trusted code from this closed vocabulary:
   - `no-key` — the model key was absent, empty, or not plain text (the runtime
     turns a key with control characters into no key);
   - the analysis categories `input`, `configuration`, `projection`, `budget`,
     `reference`, `policy`, `schema`;
   - `call_budget`, the one category M2 adds;
   - the Mistral transport categories `cancelled`, `deadline`, `transport`,
     `media-type`, `response-size`, `encoding`, `envelope`, `json`, `length`;
   - the four HTTP classes `http-auth`, `http-rate-limit`, `http-server`,
     `http-other` (item 4); and
   - `unknown` — a category outside this list.

   No other outcome carries a `ModelUnavailableReason`; an `internal-failure`
   at `assessment` carries the reason Diagnostic Amendment 5 specifies. That
   amendment's `callOutcomes` uses the same category literals but is not this
   reason, and appears with any outcome that carries timing. The reason is
   never derived from an exception name or message, response body or header,
   URL, config value, source content, PR input, credential, or provider output.
   The one input beyond the category is the HTTP status of the model response,
   read only by item 4's fixed mapping; the number is never reported or stored.
   The analysis record's category is typed `string`; item 2 narrows it.
   `configuration` covers more than one cause (a key containing a space or
   non-ASCII character, and a config with no `analysis` section), so a run that
   reports it does not say which.

2. **Selection.** When analysis is unavailable, the reason is the category of
   the first unresolved unit record in inventory order (the order `batches.ts`
   sorts records into), if it is in the closed list, and `unknown` otherwise. A
   key that is unusable at either check reports `no-key`. The sorted,
   deduplicated `failureCategories` list is not used, because it does not say
   which unit it came from. This is the unit the renderer names first.
3. **Reporting.** The stderr line for `model-unavailable` becomes

   ```text
   dependabot-review: no-write rehearsal recorded model-unavailable (<reason>); nothing was published.
   ```

   Apart from Diagnostic Amendment 5's assessment reason and analysis-timing
   suffix, every other outcome keeps its exact form. The trace retains the same
   literal in its diagnostics record, under the owner `model-unavailable`,
   present only for that outcome. `RehearsalSink.record` takes that record
   ([SPEC-review-diagnostics](SPEC-review-diagnostics.md)), and each owner's
   detail is stored only for its own kind. The reason is not added to
   `ReviewHandoff`, status text, comment text, or any future publisher input,
   and Amendment 2's `field` and `reason` stay `freshness`-only. A
   `model-unavailable` result without a reason does not type-check; it is not
   defaulted at the reporting site.

4. **HTTP split (approved 2026-11-11).** Mistral's `http` category, which
   covers any non-200 or redirected response, is replaced in the M1 category
   vocabulary by four literals chosen from the response status in trusted code
   and never from a body, header (including `retry-after`), or URL:
   - `http-auth` — status 401 or 403 (a rejected or unauthorized key);
   - `http-rate-limit` — status 429;
   - `http-server` — status 500 through 599; and
   - `http-other` — every other status, including a redirected response.

   Each is a `failed`, `attempted` result and settles in M2 exactly as `http`
   does today: `unavailable`, attempted. The renderer's `recovery` returns
   today's retry text for all four, so no comment text changes; `http` leaves
   its list with the category. Known ambiguity: `http-other` includes a 400,
   which covers both a context-length failure and a bad request, and
   `http-auth` covers both 401 and 403. A real redirect makes `fetch` reject
   (`redirect: 'error'`) and reports `transport`, so `http-other` sees a
   redirected response only from an injected fetch. The status number is not
   reported or stored.

5. **Scope.** This amendment names the cause; it does not fix it. A fix or a
   decision follows from the recorded reason, as its own change.
6. **Supersedes when implemented.** No approved text defines the
   `model-unavailable` stderr line today; `rehearsalLine` in `src/startup.ts`
   alone sets it, so item 3 specifies it for the first time. The expected line
   in `src/startup.test.ts` (the no-key case) changes to the item 3 form with
   `no-key`. The rehearsal trace type gains the field for that kind only. In
   [SPEC-mistral-transport](SPEC-mistral-transport.md), the handoff row
   "transport/HTTP/deadline" and the sentence "HTTP 400 remains a non-retryable
   HTTP failure" name the four item 4 classes; in
   [SPEC-analysis-batches](SPEC-analysis-batches.md), the `failed` row of the
   M1-to-M2 table does the same. Each of those approved specs records this
   amendment's approval, which is Ask-first under their boundaries.
   `src/analysis/mistral.ts`, its category type, `recovery` in
   `src/reporting.ts`, and the tests that name `http` change with them.
7. **Fail-closed preservation.** The reason changes no outcome, status, comment,
   freshness gate, claim, or write. A result that was `model-unavailable`
   remains so, and remains ineligible for a success handoff. If the final
   freshness check then turns it into `internal-failure at freshness`, the
   reason is dropped with the outcome.
8. **Required checks.** Tests must prove:
   - each listed category, including `call_budget`, injected through the real
     analysis layer's model seam, reaches stderr and the trace as its own
     literal, and an unlisted category becomes `unknown`;
   - each status maps to its class: 401 and 403 to `http-auth`, 429 to
     `http-rate-limit`, 500, 503, and 599 to `http-server`, and 302, 400, 404,
     408, 499, and a redirected response to `http-other`, with a `retry-after`
     header and a sentinel body that change nothing;
   - the rendered review comment for each `http-*` class contains the literal
     `Rerun CI to retry dependency analysis.`, so a class missing from
     `recovery` (which would fall through to different text) fails;
   - several unresolved units with different categories report the first in
     inventory order, using at least two batches (a batch shares one category)
     and a case where that unit's category differs from the alphabetically
     first;
   - an empty key reports `no-key` at the pipeline entry and at `assessment`
     (the latter by calling it directly), with no evidence or model request, as
     today;
   - the shipped bundle emits the exact item 3 line for `no-key` and the
     Diagnostic Amendment 5 timing form for one transport category, and no
     status, comment, App-token request, or other live write occurs, with the
     only exemption being the model endpoint POST;
   - a `model-unavailable` result followed by a failed final freshness check
     reports `internal-failure at freshness` and carries no reason;
   - a sentinel in an injected exception, response body, URL, or credential
     never appears in stderr or traces; `complete` and `incomplete-evidence`
     carry no `ModelUnavailableReason`; and only the `assessment` stage of an
     `internal-failure` may carry the reason Diagnostic Amendment 5 specifies.

   Named mutations that must each fail a test: reporting a constant reason;
   selecting from sorted `failureCategories` instead of record order; passing
   the category string through without the closed-list check; recording a
   `model-unavailable` reason on another outcome; adding it to the exported
   `ReviewHandoff` or to the status or comment body; mapping the class from a
   header or body; storing or reporting the status number; sending 401 to
   `http-server` or 429 to `http-auth`; omitting an `http-*` class from
   `recovery`; M2 settling an `http-*` class as `rejected` or unattempted;
   keeping the reason after the freshness conversion; and loosening the
   shipped-bundle no-write guard beyond the one model endpoint.

9. **Closing evidence.** After the code is merged and the R1 caller is
   re-pinned to it, a rehearsal on a Dependabot PR either reaches `complete`
   or reports a reason. The reason, the run, and the revision are recorded on
   #309, which satisfies its first acceptance criterion.

### Amendment 4 Boundaries

- **Always:** choose the reason in trusted code from the closed list, keep it
  on stderr and the trace only, and preserve every outcome kind.
- **Ask first:** add or rename a reason or HTTP class, report a number,
  surface the reason in status or comment text, or change the trigger, an App
  permission, or a secret.
- **Never:** report a raw error, payload, status code, header, or URL; derive
  a reason from untrusted data; weaken fail-closed behavior; or start
  publication or production-claim implementation.

### Trusted config and context snapshot

Resolve repository visibility and the default-branch identity through trusted,
bounded repository reads. Resolve that branch to one full commit SHA before
reading config, tree entries, or source bytes, and pin every such read to that
SHA. Retain the repository identity and SHA as T4's `contextRevision`; neither
the event nor PR base/head is a substitute. Later default-branch movement must
not mix revisions within a snapshot.

Materialize only the bounded filesystem data needed by the existing C1/C2
contracts in an isolated temporary directory. Preserve tree entry types,
missing paths, C1's config-link containment behavior, and C2's source-symlink
rejection; never flatten a symlink into an eligible ordinary source file.
Reuse the existing validators and eligibility rules rather than duplicate
them in the API adapter. Planning must demonstrate how materialization
preserves those contracts and obtain approval for any necessary C1/C2
interface amendment before execution.

Load `.github/dependabot-review.json` through C1 with its existing byte, UTF-8,
schema, provenance, and diagnostic limits. Only confirmed absence uses missing
file defaults; permission, transport, malformed, or exhausted-budget results
remain failures. No selected provider means no model request. Invalid config
stops before evidence collectors or model calls and produces a status-only
failure handoff when fresh and owned.

Use authenticated visibility, dependency identities, and a bounded tracked-file
inventory from the same trusted revision with C2. Validate the configured
boundary and shared eligibility before acquiring source contents. Missing-file
defaults and explicit opt-out acquire no source bytes and yield C2's disabled
result; private opt-in without a nonempty exact file list fails before source
contents are read. Opt-in acquires only eligible selected files under C2's
existing limits. Incomplete inventory or failed reads cannot become an empty
successful context. Supply T4 with the authentic successful C2 result, including
disabled/unavailable/partial distinctions, and matching `contextRevision`;
never synthesize either from PR files. Only validated C2 excerpts may reach M1.

## Diagnostic Amendment 5: Assessment Failure Reason and Analysis Timing

**Status: implemented and merged in [PR #345](https://github.com/andrewpucci/dependency-update-advisor/pull/345),
which closes [#337](https://github.com/andrewpucci/dependency-update-advisor/issues/337)
and [#334](https://github.com/andrewpucci/dependency-update-advisor/issues/334).
The user approved planning on 2026-11-15 (by invoking `as-plan` on this
reviewed draft), confirmed the print format, and separately approved
execution.** Scoped to
[#337](https://github.com/andrewpucci/dependency-update-advisor/issues/337)
(the assessment failure reason) and
[#334](https://github.com/andrewpucci/dependency-update-advisor/issues/334)
(printing M2's timing diagnostics), both under
[#309](https://github.com/andrewpucci/dependency-update-advisor/issues/309).
They are one amendment because both add a reported value over the same modules,
which Amendments 2 and 4 make Ask-first. A fresh-context review of the first
draft found five blocking gaps, applied here; the user chose the
`assessment-exception` literal. It does not authorize live publication or a
production claim backend. Effort tier: L (crosses `assessment`, `review`,
`pipeline`, `handoff`, and `startup`, and amends approved text).

The first R1 no-write rehearsal on the reasoning-model change ended
`internal-failure at assessment` (caller run 43798056878, shared workflow pinned
to `ac232bb`, Dependabot PR #276; the action step ran 346 s). That is neither
`complete` nor `model-unavailable`, and the fixed line could not say why.
Eight causes ended at that stage on three paths:

- `assessReviewPacket` returns `internal-failure` when the trusted config is not
  valid (unreachable through the pipeline, which returns `invalid-config`
  first), when M2 returns `ok: false` (category `input` or `configuration`), and
  when anything in its `try` throws: M2, `formDecisionUnits`, or the coverage
  check after M2 returned;
- `reviewPacket` returns `internal-failure` when the brief renderer rejects a
  valid assessment (its size limit, or any other category: the renderer turns
  its own exceptions into category `input`) and when its own render step throws
  outside the renderer; and
- an exception escaping `reviewPacket` is caught by the pipeline's stage
  wrapper and becomes `internal-failure at assessment`.

M2 also returns `callsDispatched`, `callDurationsMs`, and `maxSplitDepth`
([#331](https://github.com/andrewpucci/dependency-update-advisor/issues/331),
[#332](https://github.com/andrewpucci/dependency-update-advisor/issues/332)),
but `assessment` then discarded M2's diagnostics, so no rehearsal could show
them.

1. **Assessment failure reason.** An `internal-failure` at the `assessment`
   stage carries exactly one `AssessmentFailureReason`, required there, a
   literal chosen by trusted code from this closed list:
   - `config` — the trusted config was not valid at assessment (reachable only
     by calling `assessReviewPacket` directly);
   - `analysis-input` and `analysis-configuration` — M2 returned `ok: false`
     with that category;
   - `analysis-exception` — anything threw inside `assessReviewPacket`'s `try`;
   - `render-size` — the renderer rejected the brief for size;
   - `render-rejected` — the renderer rejected it for any other category,
     including its own exceptions;
   - `render-exception` — `reviewPacket`'s render step threw outside the
     renderer; and
   - `assessment-exception` — an exception escaped `reviewPacket` and the
     pipeline's stage wrapper labelled it.

   No stage other than `assessment` carries an `AssessmentFailureReason`;
   `freshness` keeps its own existing detail. The reason is never derived from
   an exception name or message, a response body or header, a URL, a config
   value, source content, PR input, a credential, or provider output.

2. **Analysis timing.** `assessReviewPacket` attaches `analysisTiming` to every
   result it returns after M2 returned `ok: true`: `callsDispatched`,
   `callDurationsMs` (one integer per dispatched call, in M2's wave order),
   `callOutcomes` (one closed literal per dispatched call, in the same order),
   `retryCalls` (how many of those calls were retries) and `maxSplitDepth`,
   copied unchanged from M2's diagnostics. It is therefore
   present on `complete`, `incomplete-evidence`, an analysis `model-unavailable`,
   and a render-failure `internal-failure` (the `render-*` reasons), and absent
   when M2 never ran or returned `ok: false`, on `no-key`, and when anything
   threw inside `assessReviewPacket`, even after M2 returned. Nothing is
   computed, rounded, or derived here.
3. **Fields and plumbing.** The reason and the timing travel in one diagnostics
   record ([SPEC-review-diagnostics](SPEC-review-diagnostics.md)), the
   `diagnostics` field that `AssessmentResult`, `ReviewResult`, the pipeline's
   internal outcome, and the pipeline result of a handed-off rehearsal carry.
   `RehearsalSink.record` takes the same record. The reason is its detail,
   under the owner `assessment`, and `analysisTiming`
   sits beside the detail, so it reaches the trace on every outcome that carries
   it, including `complete`, which has no detail; it is never recorded beside a
   `FreshnessDetail`. The sink narrows the reason to the closed list in item 1,
   as it does the model-unavailable reason, and refuses a record with an
   unlisted reason; it copies only the integer fields and the closed
   `callOutcomes` literals of `analysisTiming`, an unlisted outcome becomes
   `unknown`, and it omits a timing whose lengths differ or whose `retryCalls`
   is not an integer from 0 to `callsDispatched`. The trace retains both.
   **Neither is on the exported `ReviewHandoff`, the status, or the comment
   body.**
4. **Reporting.** The values reach the rehearsal's stderr line and the trace
   only. The reason, when present, follows the stage; the timing segment, when
   present, follows the outcome and reason; `; nothing was published.` comes
   last. The complete forms are:

   ```text
   dependabot-review: no-write rehearsal recorded internal-failure at assessment (render-rejected); analysis 2 calls (61234, 58100 ms), max split depth 1; nothing was published.
   dependabot-review: no-write rehearsal recorded complete; analysis 1 call (61234 ms), max split depth 0; nothing was published.
   dependabot-review: no-write rehearsal recorded model-unavailable (http-server); analysis 0 calls, max split depth 0; nothing was published.
   dependabot-review: no-write rehearsal recorded internal-failure at assessment (analysis-input); nothing was published.
   ```

   The reason uses the parenthesized form Amendment 2 introduced. The
   timing segment is `; analysis <n> calls (<ms>, <ms> ms), max split depth
   <d>`, with `1 call (<ms> ms)` for one call and `analysis 0 calls, max split
   depth 0` for none; the words `call` and `calls` are literal, not `call(s)`.
   When any call was a retry, `, 1 retry` or `, <n> retries` follows the split
   depth. When any call was not `validated`, the segment ends with
   `, not accepted: <category> <count>`, categories in alphabetical order and
   separated by commas, such as `, not accepted: http-server 1, reference 2`
   ([retry amendment](SPEC-analysis-batches.md#rejection-diagnostics)).
   A truncated call that was split counts as `length`.
   The segment shows that analysis returned a result and what it recorded. Its
   absence does not prove that no call was made: M2 can return `ok: false`
   after calls ran, when its coverage summary fails, and that case carries no
   timing.

   The user confirmed this prose format on 2026-11-15 (read by a person, not
   parsed; every duration listed, no `key=value` or summary-only form).

5. **Bounds.** The line stays one line, and every part is an integer or a
   literal from item 1 or Amendments 2 and 4; the categories not accepted come
   from Amendment 4's closed list, each printed once. M2 clips each call to the
   remaining analysis time, at most `limit:analysis.maxAnalysisMs`, and the
   transport timeout is `limit:analysis.requestTimeoutMs`, so a production
   value is at most the larger of the two, which has six digits at current
   values. The printer clamps any value above
   `limit:startup.maxReportedDurationMs` to that cap, so an injected clock
   cannot lengthen the line; the carried data is not clamped.
   Amended (L11; approved by the maintainer on 2026-11-27,
   [#383](https://github.com/andrewpucci/dependency-update-advisor/issues/383)):
   no call outlasts the job, so the cap is the largest number with as many
   digits as `limit:job.budget`, and it follows the job budget setting.
   Amended (L11; approved by the maintainer on 2026-11-28,
   [#383](https://github.com/andrewpucci/dependency-update-advisor/issues/383)):
   the remaining analysis time is no longer capped at
   `limit:analysis.maxAnalysisMs`; it is at most the analysis deadline less
   `limit:analysis.publicationReserveMs`, inside `limit:job.window`, so a
   production value still has at most six digits.
6. **Fail-closed preservation.** Neither value changes an outcome, status,
   comment, freshness gate, claim, or write. If a finished assessment is then
   discarded, the reason and the timing are dropped with it, as Amendment 4
   item 7 does for its reason. That happens on two paths: the final freshness
   check turning the outcome into `stale` or `internal-failure at freshness`,
   and the snapshot's own `active()` re-check after the assessment callback,
   which the pipeline reports as `stale`, `internal-failure at freshness`, or
   `internal-failure at snapshot`. Keeping the timing through those conversions
   is not proposed here; revisit it if rehearsals show slow analysis ending at
   `freshness`.
7. **Implemented supersession.** This amendment changes, in this file:
   Amendment 1 item 2 (the form `internal-failure at <stage>`, which gains a
   reason for `assessment`); Amendment 2 item 5 ("every other stage keeps the
   exact first-amendment form"); Amendment 4 item 1 ("no other outcome carries
   a reason"), item 3 ("every other outcome keeps its exact form", which also
   covers `complete` and `incomplete-evidence` when timing is present), and the
   item 8 check that `internal-failure` outcomes carry no reason, which becomes
   "no stage other than `assessment`", and item 8's exact-line check for the
   shipped bundle. Tests that change with it: exact-shape assertions in
   `src/assessment.test.ts`; the `assessedOutcome` case in `src/pipeline.test.ts`
   that resolves a reasonless `internal-failure`, which no longer type-checks
   (the `inStage` wrapper cases are separate and gain the `assessment-exception`
   reason); the whole-trace `toEqual` assertions in `src/pipeline.test.ts`,
   including the `complete` trace, which gain timing; the expected stderr lines
   in `src/startup.test.ts`; and the exact lines in `tests/action-startup.test.ts`,
   including the `model-unavailable (<reason>); nothing was published.` line that
   Amendment 4 item 3 specifies.

### Amendment 5 checks

Each is written first and shown failing on the prior code or a named mutation:

- Each of the eight reasons is produced through its own path and appears as
  `internal-failure at assessment (<reason>)` on stderr and in the trace:
  `config` by calling `assessReviewPacket` directly; `analysis-input` and
  `analysis-configuration` through M2's seam; `analysis-exception` by a throw
  inside the `try`; `render-size`, `render-rejected`, and `render-exception`
  through the renderer and `reviewPacket`'s own step; and `assessment-exception`
  through the pipeline's stage wrapper. A renderer that throws internally
  reports `render-rejected`, not `render-exception`.
- A sentinel in a thrown error's message, a response body, a URL, and a
  credential never reaches stderr or the trace.
- `analysisTiming` equals M2's diagnostics for a scripted run, including a
  reordered-completion case, and is absent on `no-key`, for `ok: false`
  (including a coverage failure after calls ran), and when something throws
  after M2 returned.
- The printed segment matches item 4 for 0, 1, 2, and 32 calls, and a duration
  of `limit:startup.maxReportedDurationMs` and of one more both print as that
  cap.
- A reason or timing is dropped when the final freshness check turns the outcome
  into `stale` or `internal-failure at freshness`, and when the snapshot's
  post-callback `active()` re-check discards a finished assessment.
- The sink refuses a record whose assessment detail's reason is not in the closed
  list, copies only the integer fields and closed literals of `analysisTiming`,
  and records timing on `complete` as well as on the other outcomes.
- The shipped bundle prints the new line. Its durations come from the real
  clock, so the test matches them with a digit pattern (`\d{1,6}`) and asserts
  the call count and split depth exactly; the model-unavailable case runs
  through the bundle harness, and the render-failure case runs in
  `src/startup.test.ts`, where the renderer can be made to fail. The bundle is
  rebuilt and committed in the task that changes the line.
- No outcome kind, status, or comment text changes.

Named mutations that must each fail a test: mapping two paths to one reason;
defaulting every path to `config`; labelling a renderer rejection
`render-exception`; recording a reason on another stage or outcome; adding
either value to the exported `ReviewHandoff`, the status, or the comment body;
recomputing or re-ordering the durations; attaching timing on `no-key`;
omitting the zero-call segment; printing an unclamped value; printing the
literal `call(s)`; a sink that stores an unlisted reason or the whole timing
object; timing dropped on `complete`; and keeping the reason or timing after
either freshness path.

Run the commands in Commands above, plus `npm run complexity -- --base
origin/main`, on the exact revision.

### Amendment 5 Boundaries

- **Always:** choose reasons in trusted code from the closed list; copy M2's
  integers and closed `callOutcomes` literals unchanged; keep every value on
  stderr and the trace only.
- **Ask first:** add or rename a reason, report another number, surface any
  value in status or comment text, or change a trigger, an App permission, or a
  secret.
- **Never:** report a raw error, payload, status code, header, URL, or model
  text; derive a reason from untrusted data; weaken fail-closed behavior; or
  start publication or production-claim implementation.

## Comment Capacity Amendment Companion

[#348](https://github.com/andrewpucci/dependency-update-advisor/issues/348)
specifies, in the
[comment contract](SPEC-comment-experience.md#comment-capacity-amendment)
(approved for planning, 2026-11-16), merging repeated deterministic findings
and evidence gaps so that an ordinary lockfile fan-out fits the comment limit.
Until that amendment is implemented, a renderer size rejection remains
`render-size`. If implemented,
`render-size` remains the fail-closed `internal-failure` reason, with the
`brief`/`budget` gap, only when the merged required content cannot fit. It
does not change any W2 outcome, reason, trace, or stderr form, and it does not
authorize publication.

## Amendment 6: OSV Query in the No-Write Guard

**Status: approved for execution, 2026-11-20.** The user explicitly approved
this amendment after the shipped bundle's no-write guard flagged the OSV query
added by the S1
[Package Name Form Amendment](SPEC-advisory-lookup.md#package-name-form-amendment).
Tracked in [#398](https://github.com/andrewpucci/dependency-update-advisor/issues/398)
with that change. Effort tier: L.

It amends Amendment 4's named mutation "loosening the shipped-bundle no-write
guard beyond the one model endpoint". OSV's query endpoint accepts only POST,
so a PyPI reviewed-vulnerability lookup is a POST that reads data and writes
nothing.

1. The guard exempts exactly two requests: the one model call, as before, and
   a `POST` to `https://api.osv.dev/v1/query` with no `authorization` header.
2. Any other non-GET request stays a live write, including a different OSV
   path, an OSV request that carries any credential, a PUT to the OSV URL, and
   every status or comment write. GET credential and path rules are unchanged.
3. The named mutation now reads: loosening the guard beyond the model endpoint
   and the unauthenticated OSV query. Each of these mutations must fail the
   guard's unit test: exempting every `api.osv.dev` URL, exempting an OSV
   query that carries a credential, and exempting any method other than POST
   to the OSV URL.

This changes no W2 outcome, reason, trace, stderr form, or publication rule.

## Amendment 7: Tag Existence Query in the No-Write Guard

**Status: approved for execution, 2026-11-26.** The user explicitly approved
this amendment after the shipped bundle's no-write guard flagged the GraphQL
tag existence query added by the S2
[Batched Tag Existence Amendment](SPEC-upstream-evidence.md#batched-tag-existence-amendment)
once research began sending it in C9
([#396](https://github.com/andrewpucci/dependency-update-advisor/issues/396)).
Effort tier: L.

It amends Amendment 6's named mutation. GitHub's GraphQL endpoint accepts
only POST, so a tag existence lookup is a POST that reads data and writes
nothing. It carries the research read token, as the REST reads do.

1. The guard exempts exactly three requests: the one model call, the
   unauthenticated OSV query, both as before, and a `POST` to
   `https://api.github.com/graphql` that carries the read token and whose
   body's query text is exactly the fixed tag existence query for its number
   of candidates.
2. Any other GraphQL request stays a live write, including a mutation, any
   other query text, a body whose query does not match its candidate count, a
   request without the read token or with any other credential, and any method
   other than POST.
3. The named mutation now reads: loosening the guard beyond the model
   endpoint, the unauthenticated OSV query, and the read-token tag existence
   query. Each of these mutations must fail the guard's unit test: exempting
   every `api.github.com/graphql` POST, exempting it without the read token or
   with another credential, and accepting query text other than the fixed
   query.

This changes no W2 outcome, reason, trace, stderr form, or publication rule.

## Testing Strategy

Use source-adjacent `vite-plus/test` tests with injected clock, fetch,
context, claim store, registry adapters, model transport, and rehearsal sink.
Name tests for the requirements they exercise. For every failure scenario,
assert that diagnostics and stderr omit sentinel
credentials, config values, source lines, and raw exception text.

| Scenario                                                          | Required assertion                                                                                               |
| ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Valid current head and complete mocked evidence/model             | One bounded pipeline creates an exact-bound `complete` handoff; rehearsal records success with no live request.  |
| Invalid config or empty LLM key, otherwise valid inputs           | Fresh owned failure retains its binding; rehearsal records failure only, no comment; no collector/model starts.  |
| Invalid identity, missing read token, or initial ownership denial | No publication-eligible handoff or App-token fallback; no collector/model/comment starts or sentinel leaks.      |
| Trusted config absent versus failed read                          | Confirmed absence alone uses C1 defaults; failed reads yield status-only failure, never defaults or model calls. |
| Source-context opt-out                                            | C2 returns disabled; no source bytes are acquired and the actual model request contains no source excerpts.      |
| Valid source-context opt-in                                       | Actual C1/C2 feed T4/M1; config, inventory, source facts, and contextRevision share one pinned trusted revision. |
| Invalid private opt-in or ineligible source paths                 | C2 rules prevent source-content reads; no PR source or flattened symlink can supply a context fact.              |
| Trusted snapshot moves, fails, or exceeds bounds                  | No mixed revisions, empty-success fallback, or usable partial failure; temporary files are removed on all exits. |
| Unusable analysis input or renderer failure                       | Fresh owned failure remains status-only; rehearsal records failure and preserves the prior comment.              |
| Required evidence partial/unavailable                             | No success, unless every gap is one of the two kinds below; reasons and coverage reach the handoff.              |
| Model failure, timeout, or cancellation                           | No success; raw model response/error cannot reach diagnostics.                                                   |
| Stale before or after collection                                  | No publication-eligible result; sessions close and late results cannot revive it.                                |
| Duplicate, simultaneous, replacement, abandoned claims            | One owner advances; replaced owner sees `lost`; recovery needs a new eligible attempt.                           |
| Path/credential probes                                            | Fixed-origin encoded targets; every dependency sees only its assigned capability.                                |

The two kinds of gap that allow success are an answered upstream lookup and an
unsettled install script on a removed npm package ([Removed Package Script
Amendment](SPEC-npm-relationships.md#removed-package-script-amendment)).

The suite must reject the former startup stub, a mutation that omits ownership
rechecks, a mutation that maps unavailable evidence to empty, a mutation that
drops bound failures instead of handing off a failure status, and a mutation
that substitutes PR-head config or source for the trusted snapshot. A
fresh-context reviewer must assess these behavior checks before M/L execution.

## Boundaries

- **Always:** Verify trusted repository/workflow identity and current head; use
  bounded fixed-origin reads; preserve coverage/reasons; close sessions; keep
  capabilities separate; record exact verification in the future issue or PR.
- **Ask first:** Select/configure production claim storage; add a secret, App
  permission, or service; amend C1/C2/T1/T2/T3/D1/M1/M2/O1; enable live publication;
  change workflow shape; or alter a reader failure reason.
- **Never:** Execute/checkout PR code; read artifacts/caches; trust event
  identity; use a moving ref; treat failure as empty evidence; pass App token to
  collectors/model; expose raw credential/payload; or present rehearsal as live.

## Success Criteria

1. A fail-closed action path runs from declared inputs through current T1
   binding, trusted C1/C2 snapshot, and bounded D1/collector/analysis/rendering
   handoffs to a redacted publication handoff. Bound failures remain eligible
   for failure-status-only publication without a replacement comment.
2. Current success, invalid config, incomplete evidence, model failure, stale
   and duplicate events, and claim replacement each have deterministic outcomes
   with no unauthorized side effect.
3. Tests prove fixed-origin encoding, cleanup, credential separation, and
   atomic test-store ownership.
4. One controlled no-write rehearsal records intended operations without a live
   status/comment write or production claim backend.
5. The Commands sequence plus `git diff --check` passes on the exact
   implementation revision; exact results belong in its issue or PR.

## Open Questions

1. `review-publication` must select the production claim backend, trusted
   provenance, retention, and consumer configuration before live writes.
2. Planning must verify called-workflow repository context and GitHub's
   workflow REST selector behavior from official documentation.
