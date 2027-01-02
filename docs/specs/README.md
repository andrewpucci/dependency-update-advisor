# Capability Map: Dependency Update Advisor

Status: approved for specification, 2026-09-23.

Limit citation amendment (L10,
[#382](https://github.com/andrewpucci/dependency-update-advisor/issues/382)):
the user approved this spec's change on 2026-11-26. It cites register
entries as `limit:<id>` instead of stating their values, with no value
change.

The v1 product is an advisory reviewer for Dependabot pull requests on GitHub.
It will serve four initial repositories and cover npm, GitHub Actions, and uv.
The name leaves room for other update bots and hosts later; v1 does
not implement those adapters.

| Module ID            | Responsibility                                                                                                                                              | Depends on                                                              |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `review-config`      | Validate trusted, repository-local provider, context, and advisory policy choices.                                                                          | —                                                                       |
| `shared-review`      | Host the pinned reusable workflow and reviewer action; verify events and PR heads, publish review status, and manage the comment.                           | `review-config`                                                         |
| `analysis-providers` | Translate the provider-neutral analysis contract into a tested Mistral adapter for v1.                                                                      | `review-config`, `shared-review`                                        |
| `npm-evidence`       | Reconcile GitHub comparison results with npm manifests, lockfiles, and Dependabot text; account for updates, additions, removals, and nested package roots. | `shared-review`                                                         |
| `actions-evidence`   | Reconcile GitHub comparison results with workflow diffs and Dependabot text; account for Actions updates, additions, removals, and coverage gaps.           | `shared-review`                                                         |
| `uv-evidence`        | Collect direct and transitive uv changes from `pyproject.toml` and `uv.lock`, including extras, additions, removals, and explicit coverage gaps.            | `shared-review`                                                         |
| `repo-adoption`      | Add SHA-pinned callers, explicit config and credentials, and current-head status verification to each initial consumer.                                     | `analysis-providers`, `npm-evidence`, `actions-evidence`, `uv-evidence` |
| `parity-cutover`     | Compare all consumers with the baseline and scenario fixtures, restore any material fidelity loss, then retire the source repository's local reviewer.      | `repo-adoption`                                                         |

Build order: `review-config` → `shared-review` → (`analysis-providers`,
`npm-evidence`, `actions-evidence`, and `uv-evidence`) → `repo-adoption` →
`parity-cutover`.

## Shared contracts

- Reviewer source and tests use strict TypeScript. The pinned workflow runs a
  committed JavaScript action bundle built from that source; external data
  remains subject to runtime validation. See [ADR 0001](../adr/0001-typescript-source.md).
- The reviewer is advisory. A `dependabot-review` commit status reports
  whether the current-head review completed; it is not a required branch check
  in v1. A failed review leaves the old comment intact and publishes a failed
  status on the current PR head.
- The privileged `workflow_run` binds the intended CI run to an open
  Dependabot PR and its current head before writing. It uses trusted code,
  named secrets, minimum permissions, and a full-SHA-pinned reusable workflow.
  It does not execute PR code or consume untrusted artifacts or caches. See
  [ADR 0002](../adr/0002-privileged-review-boundary.md).
- Configuration is local to each consumer. Defaults are fail secure: no model
  provider and no source excerpts without explicit choices. Local advisory
  rules may override defaults in either direction, but cannot hide findings
  or incomplete coverage.
- Mistral is the only tested v1 model adapter. The analysis contract remains
  provider-neutral so another adapter can be added after its own tests.
- An empty or unavailable GitHub dependency comparison is not proof that no
  dependencies or vulnerabilities changed. npm, Actions, and uv collectors
  use immutable manifests, lockfiles, and workflow diffs as needed and report
  coverage limits explicitly. See
  [ADR 0003](../adr/0003-immutable-files-for-dependency-inventory.md).
- Each evidence collector reports its own coverage. The shared reviewer
  combines their results for grouped PRs without allowing one ecosystem's
  evidence to conceal another's incomplete coverage.
- The comment follows [the comment experience spec](SPEC-comment-experience.md):
  decision and next action first, evidence limits visible, and a reviewed head
  near the opening.

## Evidence that the implementation must cover

The public pilot found that GitHub's comparison data omitted an Actions update
on [PR #302](https://github.com/andrewpucci/andrewpucci.com/pull/302), while
the workflow diff and Dependabot text identified it. On
[PR #307](https://github.com/andrewpucci/andrewpucci.com/pull/307), 20 distinct
npm additions were not paired version updates. An endpoint-specific comparison
403 must not become an empty inventory. Synthetic, sanitized fixtures cover these
gaps and an introduced vulnerability before parity is claimed.

## Spec index

By convention, specs are value-free: they cite a register entry as
`limit:<id>` instead of stating its value, as the
[limit register](SPEC-limit-register.md) defines.

- [Review configuration](SPEC-review-config.md) — approved for planning.
- [Trusted config parser](SPEC-config-parser.md) — implemented on `main`
  for C1 #5, with the approved C3 amendment in #49.
- [Bounded source context](SPEC-source-context.md) — approved for C2 execution
  in `review-config`, scoped to issue #6; implemented on `main`, with
  [verification evidence](https://github.com/andrewpucci/dependency-update-advisor/issues/47).
- [Trusted Dependabot roots](SPEC-dependabot-roots.md) — C4 in
  `review-config`, approved for planning 2026-11-08; supplies W2's trusted npm
  and uv roots. Implemented and merged into `main` in
  [PR #257](https://github.com/andrewpucci/dependency-update-advisor/pull/257).
- [Advisory policy rules and overrides](SPEC-advisory-policy.md) — implemented
  on `main` in `review-config` for C3 #7; [verification and integration limits](https://github.com/andrewpucci/dependency-update-advisor/issues/52)
  remain separate from downstream collector, provider, renderer, and workflow gates.
- [Shared workflow](SPEC-shared-review.md) — approved for planning.
- [Upstream range evidence](SPEC-upstream-evidence.md) — implemented for S2 #20
  and #183–#192 in `shared-review`; merged into `main` in [PR
  #193](https://github.com/andrewpucci/dependency-update-advisor/pull/193).
  Exact npm/PyPI proofs, attributable release/comparison/range/changelog
  evidence, explicit bounded fallback outcomes, and proven Actions mappings feed
  S1 without changing inventory or packet schemas. The user approved the
  specification, plan, dependency pins, and automatic execution on 2026-11-07,
  with one closing PR. [Verification
  #192](https://github.com/andrewpucci/dependency-update-advisor/issues/192)
  retains live transport, workflow diagnostics/budgets, downstream analysis,
  publication, packaging, adoption, parity, and cutover gates. A [batched tag
  existence
  amendment](SPEC-upstream-evidence.md#batched-tag-existence-amendment) is
  approved for planning (#380, 2026-11-19). A [compare page-size ladder
  amendment](SPEC-upstream-evidence.md#compare-page-size-ladder-amendment) is
  approved and implemented (2026-11-27). A [compare file-list overflow
  amendment](SPEC-upstream-evidence.md#compare-file-list-overflow-amendment) is
  approved for implementation, 2026-12-12, and merged into `main` for #472 in
  [PR #534](https://github.com/andrewpucci/dependency-update-advisor/pull/534):
  when a comparison's first page does not fit because of its file list, keep the
  checks and commit messages, drop only the file list, and mark the comparison
  partial. Its seven open questions are decided in the amendment. An [answered
  release lookup
  amendment](SPEC-upstream-evidence.md#answered-release-lookup-amendment) is
  implemented by
  [#605](https://github.com/andrewpucci/dependency-update-advisor/issues/605)
  through
  [#612](https://github.com/andrewpucci/dependency-update-advisor/issues/612): a
  failed required lookup still blocks a successful review, and an answered one
  without usable notes no longer does. An [Actions tag list
  amendment](SPEC-upstream-evidence.md#actions-tag-list-amendment) is
  implemented by
  [#595](https://github.com/andrewpucci/dependency-update-advisor/issues/595)
  through
  [#599](https://github.com/andrewpucci/dependency-update-advisor/issues/599):
  find an Action's version from its repository's tag list instead of reading the
  tag of every release.
  A [required lookups first
  amendment](SPEC-upstream-evidence.md#required-lookups-first-amendment),
  approved for execution 2026-12-27 for
  [#591](https://github.com/andrewpucci/dependency-update-advisor/issues/591), is
  implemented by
  [#650](https://github.com/andrewpucci/dependency-update-advisor/issues/650)
  through
  [#655](https://github.com/andrewpucci/dependency-update-advisor/issues/655):
  run every change's required lookups before any change's optional ones. An
  [other tag notes
  amendment](SPEC-upstream-evidence.md#other-tag-notes-amendment), approved
  2026-12-29, then looks for an npm package's notes under one other tag.
  A [release name tags
  amendment](SPEC-upstream-evidence.md#release-name-tags-amendment) adds more
  tag names to that lookup, approved for execution 2027-01-01 and implemented by
  [#696](https://github.com/andrewpucci/dependency-update-advisor/issues/696).
  Its second part, release notes shared with platform packages, is approved for
  planning only, 2026-12-31.
- [Applicable vulnerability advisories](SPEC-advisory-lookup.md) — S1 #19 and
  #173–#181 implemented and merged into `main` in
  [PR #182](https://github.com/andrewpucci/dependency-update-advisor/pull/182).
  Exact public-identity proofs, Actions mappings and separate lookup outcomes
  preserve T4/T5/C3 attribution;
  [verification #181](https://github.com/andrewpucci/dependency-update-advisor/issues/181)
  retains live proof acquisition, downstream workflow and cutover gates. A
  [package name form amendment](SPEC-advisory-lookup.md#package-name-form-amendment),
  with its
  [S3 malware counterpart](SPEC-policy-signals.md#package-name-form-amendment),
  is approved, 2026-11-20, and merged in PR #407: OSV for PyPI reviewed lookups
  and stored-name discovery for GitHub Actions and malware queries, tracked in
  [#398](https://github.com/andrewpucci/dependency-update-advisor/issues/398). A
  [batched lookup amendment](SPEC-advisory-lookup.md#batched-lookup-amendment)
  is approved for planning (#380, 2026-11-19). A
  [batching reconciliation amendment](SPEC-advisory-lookup.md#batching-reconciliation-amendment)
  that reconciles the two is approved for planning, 2026-11-20
  ([#408](https://github.com/andrewpucci/dependency-update-advisor/issues/408)).
  A [shared advisory wording amendment](SPEC-advisory-lookup.md#shared-advisory-wording-amendment),
  approved 2026-12-30, says when the current version has an advisory too.
  A [removed package advisory amendment](SPEC-advisory-lookup.md#removed-package-advisory-amendment),
  approved the same day, notes what the checks found on a removed version.
- [Advisory policy signals](SPEC-policy-signals.md) — implemented and merged
  into `main` in [PR
  #208](https://github.com/andrewpucci/dependency-update-advisor/pull/208);
  supporting S3 #53 contract in `shared-review`; explicit malware queries and
  exact-version release, trust, publisher, license, and Actions pinning evidence
  for C3. The user approved the plan, exact dependency pins, and `as-build auto`
  on 2026-11-07. Tasks #195–#207 are implemented; verification, resolved review
  findings, and remaining integration gates are in
  [#207](https://github.com/andrewpucci/dependency-update-advisor/issues/207).
  The task issues are sub-issues of
  [#53](https://github.com/andrewpucci/dependency-update-advisor/issues/53) on
  the implementation project. Live transport, workflow, downstream
  assessment/publication, adoption, and cutover remain separate gates. A
  [batched malware lookup
  amendment](SPEC-policy-signals.md#batched-malware-lookup-amendment) is
  approved for planning (#380, 2026-11-19).
- [Common review packet validation](SPEC-review-packet.md) — implemented for
  T4 #11 and #77–#84 in `shared-review`, merged in
  [PR #89](https://github.com/andrewpucci/dependency-update-advisor/pull/89).
  [Verification evidence](https://github.com/andrewpucci/dependency-update-advisor/issues/84)
  keeps collector/T5/M2/O1/W2, disclosure, adoption, and cutover gates separate.
  The `limit:packet.changes` change rejection remains an approved
  intentional parity difference.
- [Deterministic decision units](SPEC-decision-units.md) — implemented supporting
  contract for T5 #12 in `shared-review`; initial scope uses proven grouping
  with exactly one direct change per root and complete ecosystem inventory.
  Interview decisions are confirmed; [#93](https://github.com/andrewpucci/dependency-update-advisor/issues/93)
  tracks broader reachability evidence, with a [multi-anchor amendment](SPEC-decision-units.md#multi-anchor-grouping-amendment)
  approved for planning. Implemented for #94–#99 and parent #12
  and merged into `main` in [PR #100](https://github.com/andrewpucci/dependency-update-advisor/pull/100).
  [Verification #99](https://github.com/andrewpucci/dependency-update-advisor/issues/99)
  keeps collector/M2/O1/W2, publication, adoption, and cutover gates separate.
- [Complete npm/uv reachability evidence](SPEC-reachability-evidence.md) —
  approved for planning, 2026-11-10, for
  [#93](https://github.com/andrewpucci/dependency-update-advisor/issues/93).
  Per-pair reachability verdicts, an in-place T4 v1 amendment, and multi-anchor
  T5 grouping. Implemented for tasks #266–#274 under #93 and merged into `main`
  in
  [PR #277](https://github.com/andrewpucci/dependency-update-advisor/pull/277);
  it does not block T5, N2, or U2.
  [ADR 0006](../adr/0006-amend-packet-v1-in-place-for-reachability.md) records
  the versioning decision.
- [Current-head execution status](SPEC-execution-status.md) — approved
  supporting contract for T2 #9 in `shared-review`; implemented and
  merged into `main`. [Verification evidence](https://github.com/andrewpucci/dependency-update-advisor/issues/69)
  remains separate from W1/W2 transport, durable ownership, comment ordering,
  recovery, and consumer adoption.
- [App-owned managed comments](SPEC-managed-comments.md) — implemented for
  T3 #10 in `shared-review`; merged into `main` in
  [PR #76](https://github.com/andrewpucci/dependency-update-advisor/pull/76).
  [Verification evidence](https://github.com/andrewpucci/dependency-update-advisor/issues/75)
  retains separate W1/W2 transport, ownership, ordering/recovery, O1 rendering,
  exact-body round-trip, and adoption gates.
- [CI event and current PR head verification](SPEC-event-verification.md) —
  approved supporting contract for T1 #8 in `shared-review`; implemented and
  merged into `main` in [PR #63](https://github.com/andrewpucci/dependency-update-advisor/pull/63).
  [Verification evidence](https://github.com/andrewpucci/dependency-update-advisor/issues/62)
  remains separate from W1/W2 transport/claims and T2/T3 publication gates.
  A [base-identity amendment](SPEC-event-verification.md#base-identity-amendment)
  for T1 and the T4 binding check is implemented and merged into `main`;
  [#107](https://github.com/andrewpucci/dependency-update-advisor/issues/107)
  tracks it.
  A [read-reason amendment](SPEC-event-verification.md#read-reason-amendment)
  (diagnostic amendment 2, approved 2026-11-11) adds an optional fixed
  `reason` to `VerificationError` for failed reads.
- [Analysis providers](SPEC-analysis-providers.md) — approved for planning.
- [Bounded decision-unit analysis](SPEC-analysis-batches.md) — approved for
  execution for M2 #22 after plan approval, 2026-11-07. A
  [timing and split-depth diagnostics amendment](SPEC-analysis-batches.md#timing-and-split-depth-diagnostics-amendment)
  (`callDurationsMs`, `maxSplitDepth`) is approved for planning, 2026-11-15;
  both fields are implemented and merged (#331, #332, PR #336). The companion
  [W2 Amendment 5](SPEC-review-orchestration.md#diagnostic-amendment-5-assessment-failure-reason-and-analysis-timing)
  (#334, #337) is implemented and merged in PR #345, which prints the values
  on the no-write rehearsal line and trace.
  A [rejected reply retry amendment](SPEC-analysis-batches.md#rejected-reply-retry-amendment)
  (approved 2026-12-26) is implemented under #619 to #625, and R1's caller is
  pinned to a revision that has it.
- [Mistral transport and single-batch validation](SPEC-mistral-transport.md) —
  approved for execution for M1 #21 in `analysis-providers`, 2026-11-07, after
  the user's edits, plan review, and `as-build auto`. M1 owns projection, common
  validation, and transport; M2 retains scheduling, splits, and aggregation. The
  approved plan includes a live `model_length` spike and initial
  resource/interface choices; #210–#218 are ordered sub-issues of #21 on the
  implementation project. After the inconclusive spike, the user approved
  ordinary-failure handling for `model_length` and continued execution.
  #210–#218 are implemented and merged into `main` in
  [PR #219](https://github.com/andrewpucci/dependency-update-advisor/pull/219).
  [Verification #218](https://github.com/andrewpucci/dependency-update-advisor/issues/218)
  records exact-revision results and review disposition. The
  [implemented handoff](SPEC-mistral-transport.md#implemented-interface-and-handoff)
  preserves separate M2, workflow, packaging, provider/consumer trial, adoption,
  parity, and cutover gates. A
  [reasoning-model compatibility amendment](SPEC-mistral-transport.md#reasoning-model-compatibility-amendment)
  ([#309](https://github.com/andrewpucci/dependency-update-advisor/issues/309))
  is approved for planning and execution, 2026-11-12: `top_p`, content chunks,
  and larger budgets; merged in
  [PR #330](https://github.com/andrewpucci/dependency-update-advisor/pull/330),
  with the R1 caller re-pinned in
  [PR #335](https://github.com/andrewpucci/dependency-update-advisor/pull/335)
  and its no-write rehearsal recorded on
  [#309](https://github.com/andrewpucci/dependency-update-advisor/issues/309#issuecomment-6906519401):
  it ended `internal-failure at assessment`. A
  [reference category revision](SPEC-mistral-transport.md#reference-category-revision-413)
  ([#413](https://github.com/andrewpucci/dependency-update-advisor/issues/413))
  is approved, 2026-12-16: a precise prompt rule for reference categories, with
  validation unchanged. Implemented in
  [PR #559](https://github.com/andrewpucci/dependency-update-advisor/pull/559);
  its live remeasure passed, with `category` failures from 21 to 0 and units
  rejected as `reference` from 32 to 8
  ([record](https://github.com/andrewpucci/dependency-update-advisor/issues/413#issuecomment-7829975786)).
  A [citation repair amendment](SPEC-mistral-transport.md#citation-repair-amendment)
  is approved and implemented, 2026-12-29: two mistakes in a model citation are
  corrected instead of rejecting the reply. The first run of its live check
  failed on two rules it does not repair. An
  [uncitable sources amendment](SPEC-mistral-transport.md#uncitable-sources-amendment)
  is approved and implemented, 2026-12-29: the request leaves out a failed
  lookup that an evidence entry already reports. With both amendments, the
  live check passed the same day. A
  [unit size amendment](SPEC-mistral-transport.md#unit-size-amendment) is
  approved and implemented, 2026-12-31: only the request cap refuses a unit for
  its size. Its live check is outstanding.
- [Immutable GitHub evidence reads](SPEC-github-read.md) — implemented for
  D1 #13 and #101–#107 in `shared-review`, merged into `main`. Caller-supplied
  budgets cover discovery, immutable file bytes, and independent comparison
  availability; base/merge-base divergence remains incomplete discovery.
  [Verification #106](https://github.com/andrewpucci/dependency-update-advisor/issues/106)
  retains transport/collector/publication, adoption, and cutover gates.
- [Reuse validated PR freshness snapshots](SPEC-pr-freshness-snapshot.md) —
  supporting T1/D1 interface amendment, merged into `main` in [PR
  #114](https://github.com/andrewpucci/dependency-update-advisor/pull/114), for
  [#110](https://github.com/andrewpucci/dependency-update-advisor/issues/110) in
  `shared-review`; preserves the base-identity decision table and comparison
  request. [Verification
  #113](https://github.com/andrewpucci/dependency-update-advisor/issues/113)
  records exact-revision checks and remaining gates.
- [npm evidence](SPEC-npm-evidence.md) — approved for planning.
- [npm change inventory](SPEC-npm-inventory.md) — implemented for N1 #14 and
  #124–#131, merged into `main` in [PR #132](https://github.com/andrewpucci/dependency-update-advisor/pull/132).
  Includes T4/T5 declaration records and combined `limit:packet.changes`
  record accounting;
  [verification #131](https://github.com/andrewpucci/dependency-update-advisor/issues/131)
  retains separate N2, research, workflow, assessment/rendering, and cutover gates.
  An [unchanged overrides amendment](SPEC-npm-inventory.md#unchanged-overrides-amendment)
  is implemented (#600, #601): `overrides` equal on both sides no longer leaves
  npm coverage incomplete.
- [Proven npm relationships and lifecycle evidence](SPEC-npm-relationships.md) —
  implemented for N2 #15 and #133–#139 and on `main`.
  Preserves T5 single-anchor grouping and exact per-member lifecycle evidence;
  broader reachability is planned under #93 via a
  [reachability amendment](SPEC-npm-relationships.md#reachability-amendment).
  A [removed package script
  amendment](SPEC-npm-relationships.md#removed-package-script-amendment) is
  approved and implemented, 2026-12-29. Its live check passed the same day.
  [Verification #140](https://github.com/andrewpucci/dependency-update-advisor/issues/140)
  retains downstream research, workflow, publication, adoption, and cutover gates.
- [GitHub Actions evidence](SPEC-actions-evidence.md) — approved for planning.
- [GitHub Actions reference inventory](SPEC-actions-inventory.md) — X1 #16 and
  #142–#149 implemented and merged into `main` in [PR
  #150](https://github.com/andrewpucci/dependency-update-advisor/pull/150). The
  user approved the revised spec and plan and authorized `as-build auto` in one
  PR on 2026-11-01. Exact refs, occurrence pairing, bounded YAML aliases,
  comparison-set corroboration, and D1/T4/T5 fixtures preserve separate
  coverage. [Verification
  #149](https://github.com/andrewpucci/dependency-update-advisor/issues/149)
  records resolved complexity findings and downstream integration/cutover gates.
  A [YAML node budget
  amendment](SPEC-actions-inventory.md#yaml-node-budget-amendment) for
  [#151](https://github.com/andrewpucci/dependency-update-advisor/issues/151)
  counts structure instead of formatting; merged into `main` in [PR
  #281](https://github.com/andrewpucci/dependency-update-advisor/pull/281). A
  [self repository reference
  amendment](SPEC-actions-inventory.md#self-repository-reference-amendment) is
  implemented by
  [#594](https://github.com/andrewpucci/dependency-update-advisor/issues/594):
  `uses: $/path` is read as a local reference.
- [uv evidence](SPEC-uv-evidence.md) — approved for planning.
- [Tested uv metadata](SPEC-uv-metadata.md) — U1 #17 and #152–#159 implemented
  and merged into `main` in [PR
  #160](https://github.com/andrewpucci/dependency-update-advisor/pull/160). The
  user approved the revised spec/plan and authorized `as-build auto` in one PR
  on 2026-11-01. Supports schema 1 revisions 3 and 5 with exact
  `smol-toml@1.9.1`, bounded immutable snapshots, and independent comparison
  availability. [Verification
  #159](https://github.com/andrewpucci/dependency-update-advisor/issues/159)
  keeps U2 #18 reconciliation, mixed T4/T5 integration, research, live
  transport, workflow/publication, adoption, and cutover separate.
- [Conservative uv change reconciliation](SPEC-uv-relationships.md) — implemented
  for U2 #18 and #161–#169 and on `main`.
  The user approved the revised spec/plan and authorized `as-build auto`
  in one PR on 2026-11-02. Preserves exact variants, scoped extras, conservative
  same-side proofs, bounded prose hints, and existing T4/T5 gates. Real
  D1/U1/U2/T4/T5 fixtures include mixed ecosystems and the approved zero-member
  conflict mapping. [Verification #169](https://github.com/andrewpucci/dependency-update-advisor/issues/169)
  retains live transport, workflow prose acquisition, research, assessment,
  rendering, publication, packaging, adoption, parity, and cutover gates.
- [Repository adoption](SPEC-repo-adoption.md) — approved for planning.
- [R1 self-adoption](SPEC-adoption-self.md) — approved for planning,
  2026-11-11; supporting consumer record for
  [#27](https://github.com/andrewpucci/dependency-update-advisor/issues/27)
  in `repo-adoption`. W2 #26 merged as a no-write rehearsal; G1's live
  publication and claim backend are merged (#580), the caller is live, and
  the live trial
  ([#288](https://github.com/andrewpucci/dependency-update-advisor/issues/288))
  passed on 2026-12-26. The spec has the [rollback](SPEC-adoption-self.md#rollback).
  A [rehearsal evidence amendment](SPEC-adoption-self.md#rehearsal-evidence-amendment)
  for the #329 close-out rehearsal is approved for planning, 2026-11-15.
- [Comment experience](SPEC-comment-experience.md) — approved supporting contract.
  A [comment capacity amendment](SPEC-comment-experience.md#comment-capacity-amendment)
  ([#348](https://github.com/andrewpucci/dependency-update-advisor/issues/348)),
  which also amends O1 requirements 3, 4, and 7, is approved for planning,
  2026-11-16. Its
  [compaction acceptance revision](SPEC-comment-experience.md#compaction-acceptance-revision-412)
  ([#412](https://github.com/andrewpucci/dependency-update-advisor/issues/412))
  is approved for planning and execution, 2026-12-13. The twice-R1 fixture
  (#537, #538) is merged, the local R1 replay (#539) is recorded on #412,
  and the R1 re-pin (#540) is merged. The replay missed half the limit, so
  #412 stays open.
  A renderer-only
  [link and finding compaction revision](SPEC-comment-experience.md#link-and-finding-compaction-revision-412)
  is approved for planning and execution, 2026-12-14. It is merged
  (#547–#549, in #551), and its live replay (#550) is recorded on #412. The
  replay is still over half the limit, so #412 stays open.
  A [closure basis revision](SPEC-comment-experience.md#closure-basis-revision-412)
  that replaces the half-limit closure condition is approved, 2026-12-14.
- [Progressive disclosure in the review comment](SPEC-comment-disclosure.md)
  ([#660](https://github.com/andrewpucci/dependency-update-advisor/issues/660))
  — approved for implementation, 2026-12-27; implemented, 2026-12-28. A delta to
  the comment experience, decision brief, evidence coverage, advisory policy,
  and Mistral transport specs: collapse long package lists under visible
  summaries, show direct version changes, and keep internal aliases out of model
  text.
- [Evidence coverage and scaled read budgets](SPEC-evidence-coverage.md)
  ([#350](https://github.com/andrewpucci/dependency-update-advisor/issues/350))
  — approved for planning, 2026-11-16. Per-item instead of stage-wide
  research failures, one read per request per run, budgets scaled to the
  change, and reader-facing evidence states; amends the W2 envelope, S1's
  cache scope, and S3 and research-orchestration stage failures. A
  [scaled-share function amendment](SPEC-evidence-coverage.md#scaled-share-function-amendment)
  for B11 ([#369](https://github.com/andrewpucci/dependency-update-advisor/issues/369))
  is approved for planning, 2026-11-21, and implemented for #369 and
  #414–#422, merged into `main` in
  [PR #423](https://github.com/andrewpucci/dependency-update-advisor/pull/423):
  scaled shares, a research GitHub
  quota guard that follows GitHub's reported quota, a bounded wait and
  retry, and the retry time in the comment, with the retry time as a
  required packet field. B12 (#370) fits its values, and a
  [fitted share values amendment](SPEC-evidence-coverage.md#fitted-share-values-amendment)
  (B13, [#371](https://github.com/andrewpucci/dependency-update-advisor/issues/371)),
  approved 2026-11-26, applies them and scales the collection registry
  share on npm members. A
  [quota counter amendment](SPEC-evidence-coverage.md#quota-counter-amendment)
  ([#447](https://github.com/andrewpucci/dependency-update-advisor/issues/447)),
  approved for execution 2026-11-26, keeps one guard estimate per GitHub
  quota counter. A
  [required lookup requests amendment](SPEC-evidence-coverage.md#required-lookup-requests-amendment),
  approved 2026-12-30, lets required upstream lookups use the request ceiling
  whatever the change's size. A
  [uv share sizing amendment](SPEC-evidence-coverage.md#uv-share-sizing-amendment)
  ([#467](https://github.com/andrewpucci/dependency-update-advisor/issues/467)),
  approved by the maintainer 2026-11-27, scales the upstream byte share and
  the PyPI metadata share with members, derives the upstream byte base from
  one member's release-stage reads, the advisory ceiling from the evidence
  deadline, the malware ceiling from the packet change limit, and the
  retained-byte cap from the research cache total, and gives the research
  JSON entry cap a safety basis.
- [Limit register](SPEC-limit-register.md) — approved for planning,
  2026-11-17; its plan was approved for execution the same day. One
  register for every limit (maxima, minima, defaults, timeouts, thresholds),
  with what it protects, its basis, effect, and boundary test; specs cite
  register ids instead of values; an enforcement check over code, workflows,
  and specs; adopter configuration whose settings override defaults, with an
  adopter guide. An
  [external citations amendment](SPEC-limit-register.md#external-citations-amendment)
  for L9 ([#381](https://github.com/andrewpucci/dependency-update-advisor/issues/381))
  is approved for planning, 2026-11-22, and merged into `main` in
  [PR #425](https://github.com/andrewpucci/dependency-update-advisor/pull/425):
  dated platform citations, a committed comment-limit probe that
  measured GitHub's comment limit in bytes
  (`limit:github.comment.maxBodyBytes`), and a comment cap derived from
  it. A
  [job timeout input amendment](SPEC-limit-register.md#job-timeout-input-amendment)
  for L13 ([#385](https://github.com/andrewpucci/dependency-update-advisor/issues/385))
  is approved for planning, 2026-11-30, and merged into `main` in
  [PR #494](https://github.com/andrewpucci/dependency-update-advisor/pull/494):
  a reusable-workflow input for the job timeout, from which the register
  derives the job budget, with a hard minimum derived at the run's settings.
  A [budget guide amendment](SPEC-limit-register.md#budget-guide-amendment)
  for L14 ([#386](https://github.com/andrewpucci/dependency-update-advisor/issues/386))
  is approved for planning, 2026-11-30, and merged into `main` in
  [PR #506](https://github.com/andrewpucci/dependency-update-advisor/pull/506):
  the generated adopter guide keeps its values, gains a reason to change
  each setting from a new register field, and covers the job timeout input.
  A [publish-time token weight amendment](SPEC-limit-register.md#publish-time-token-weight-amendment)
  is implemented for P1 and P2 in
  [PR #522](https://github.com/andrewpucci/dependency-update-advisor/pull/522),
  2026-12-01 (#514): a committed probe of what the npm publish-time
  reader's parser tokens and bytes cost against a research work unit,
  recorded before a later revision proposes charging
  `limit:research.maxWork` at that cost. That revision, the
  [publish-time token charge amendment](SPEC-limit-register.md#publish-time-token-charge-amendment)
  for P3 ([#523](https://github.com/andrewpucci/dependency-update-advisor/issues/523)),
  is merged into `main` in
  [PR #533](https://github.com/andrewpucci/dependency-update-advisor/pull/533),
  2026-12-12, with its seven open questions settled by recommendation at the
  maintainer's request, and implemented in
  [PR #535](https://github.com/andrewpucci/dependency-update-advisor/pull/535):
  it charges each publish-time read, parser token and decoded byte at its
  measured cost, in whole millionths of a work unit, against the same cap. A
  second revision, 2026-12-27, fixes the first fresh-context review's findings
  and says how the R1 re-run is measured (H13). Approved by the maintainer,
  2026-12-27, both revisions; the R1 re-run met its target on 2026-12-28
  (UTC), with its
  [results on #523](https://github.com/andrewpucci/dependency-update-advisor/issues/523#issuecomment-8136219325).
  A [change default amendment](SPEC-limit-register.md#change-default-amendment)
  ([#583](https://github.com/andrewpucci/dependency-update-advisor/issues/583))
  is implemented (#602, #603, #604), with its no-write run recorded on #583
  and its release notes in the R1 re-pin PR: it raises the default of
  `limits.coverage.packetChanges` to the largest round value the current
  guarantees allow (one opt-in source-context case aside), with the JSON entry
  cap whose reason scales by it, so grouped Dependabot PRs such as PR #579
  reach the model instead of being rejected whole.
  `limit:analysis.maxCalls` keeps its default.
- [Decision brief rendering](SPEC-decision-brief.md) — approved for execution
  for O1 #23; the renderer is merged into `main` in
  [PR #233](https://github.com/andrewpucci/dependency-update-advisor/pull/233).
  No desktop or narrow preview yet includes the policy guide link.
  Live publication remains a separate gate.
- [Parity and cutover](SPEC-parity-cutover.md) — approved for planning.
- [Extraction baseline](SPEC-extraction-baseline.md) — completed B1 #2
  supporting contract for `parity-cutover`; [baseline handoff](../../tests/parity/README.md).
- [Local tooling](SPEC-local-tooling.md) — implemented on `main` for B2 #3
  in `shared-review`; [verification evidence](https://github.com/andrewpucci/dependency-update-advisor/issues/3).
  A [Markdown linter replacement amendment](SPEC-local-tooling.md#markdown-linter-replacement-amendment)
  ([#87](https://github.com/andrewpucci/dependency-update-advisor/issues/87))
  that swaps `markdownlint-cli` for `rumdl` is approved for execution,
  2026-12-27, and implemented under #635–#638. #640 tracks verification and
  the alert check after merge.
- [CI enforcement](SPEC-ci-enforcement.md) — implemented on `main` for B3 #4
  in `shared-review`; [verification evidence](https://github.com/andrewpucci/dependency-update-advisor/issues/37).
- [Action package](SPEC-action-package.md) — supporting contract for A1 #24
  and #234–#238 in `shared-review`; merged into `main`. Committed Node.js 24 bundle,
  license notices, startup test, and CI drift gate; the entry is a fail-closed
  stub. W2 owns orchestration.
- [Reusable workflow](SPEC-reusable-workflow.md) — implemented for W1 #25
  and tasks #240–#248; supporting contract for
  W1 #25 in `shared-review`. Pinned `workflow_call`
  entry, named secrets, minimum permissions, `$/` action resolution, and no PR
  checkout, artifact, or cache. Transport, pagination, identity, and claim
  obligations that other specs assign to W1 are handed to W2 #26.
  The approved
  [pull-request comment permission amendment](SPEC-reusable-workflow.md#pull-request-comment-permission-amendment)
  (#585) adds `Pull requests: write` to the App token.
- [Review orchestration](SPEC-review-orchestration.md) — approved for planning
  supporting contract for W2 #26 in `shared-review`, after the user approved its
  capability map and specification on 2026-11-08. It scopes the no-write,
  injected-claim-store coordinator; publication remains separate. It is
  implemented and merged into `main` in [PR
  #257](https://github.com/andrewpucci/dependency-update-advisor/pull/257). Its
  2026-11-11 fixed-stage diagnostic amendment is approved for planning and
  execution and is merged. A second amendment (a freshness time allowance and a
  `freshness` stage,
  [#297](https://github.com/andrewpucci/dependency-update-advisor/issues/297))
  is approved for planning and execution; its code (#299-#303) is merged, the R1
  caller is re-pinned in [PR
  #308](https://github.com/andrewpucci/dependency-update-advisor/pull/308), and
  its rehearsal is recorded on #304. A third amendment (a fixed
  `limit:job.preStartupAllowance` pre-startup allowance,
  [#306](https://github.com/andrewpucci/dependency-update-advisor/issues/306))
  is approved for planning and execution 2026-11-11 and merged into `main` in
  [PR #313](https://github.com/andrewpucci/dependency-update-advisor/pull/313).
  The approved map's #209 contracts are merged into `main` in [PR
  #265](https://github.com/andrewpucci/dependency-update-advisor/pull/265):
  [shared PyPI release observations](SPEC-shared-release-observations.md),
  charged to the existing Signals: PyPI metadata allocation, and [bounded-reader
  consolidation](SPEC-bounded-reader-consolidation.md). The ordered #260–#264
  tasks preserve separate publication, adoption, parity, and cutover gates. A
  fourth amendment ([fixed model-unavailable
  reason](SPEC-review-orchestration.md#diagnostic-amendment-4-fixed-model-unavailable-reason),
  [#309](https://github.com/andrewpucci/dependency-update-advisor/issues/309))
  is approved for planning and execution, 2026-11-11; code merged. Its closing
  rehearsal (#319, superseded by #329) ended `internal-failure at assessment`. A
  fifth amendment ([assessment failure reason and analysis
  timing](SPEC-review-orchestration.md#diagnostic-amendment-5-assessment-failure-reason-and-analysis-timing),
  [#337](https://github.com/andrewpucci/dependency-update-advisor/issues/337),
  [#334](https://github.com/andrewpucci/dependency-update-advisor/issues/334))
  is implemented and merged in PR #345, naming that failure's cause and printing
  M2 timing on the no-write rehearsal line and trace. A sixth amendment ([OSV
  query in the no-write
  guard](SPEC-review-orchestration.md#amendment-6-osv-query-in-the-no-write-guard),
  [#398](https://github.com/andrewpucci/dependency-update-advisor/issues/398))
  is approved for execution, 2026-11-20, and merged with the S1 package name
  form amendment in PR #407. A seventh amendment ([tag existence query in the
  no-write
  guard](SPEC-review-orchestration.md#amendment-7-tag-existence-query-in-the-no-write-guard),
  [#396](https://github.com/andrewpucci/dependency-update-advisor/issues/396))
  is approved for execution, 2026-11-26, with the C9 tag existence pre-pass in
  PR #454.
- [Review diagnostics record](SPEC-review-diagnostics.md) — implemented
  2026-12-27; supporting contract for `shared-review`
  ([#343](https://github.com/andrewpucci/dependency-update-advisor/issues/343)).
  It carries W2's failure reasons and analysis timing as one typed record,
  with no change to what is printed or to which facts are recorded.
- [Review publication](SPEC-review-publication.md) — approved for planning,
  2026-12-19; plan approved and execution started the same day
  ([#562](https://github.com/andrewpucci/dependency-update-advisor/issues/562)
  to [#576](https://github.com/andrewpucci/dependency-update-advisor/issues/576));
  its requirement 13 amendment, the comment list's own response bound and
  page-size ladder after Task 3
  ([#564](https://github.com/andrewpucci/dependency-update-advisor/issues/564)),
  was approved as of 3a57d26 on 2026-12-20. Tasks 4 to 14 merged in
  [#578](https://github.com/andrewpucci/dependency-update-advisor/pull/578);
  Task 15 switches the action to live publication, so a commit from then on
  publishes and a consumer stays no-write by pinning an earlier one. R1's
  caller was re-pinned to the Task 15 merge for the live trial
  ([#288](https://github.com/andrewpucci/dependency-update-advisor/issues/288)),
  which also closed #282, and then to the merge that lets the App token
  comment on a pull request (#586), and then to the merge that completes the
  amendments the trial's success case waited on (#615), and then to the merge
  of two fixes the trial showed were needed (#618), and then to a revision with
  the rejected reply retry (#627), and then to one with the shorter review
  comment (#675). Supporting contract `review-publication` for
  [G1 #282](https://github.com/andrewpucci/dependency-update-advisor/issues/282)
  in `shared-review`, the gate for the R1 live trial, which passed. It
  specifies the publisher and a production claim store built on a per-PR Actions
  concurrency group and the `dependabot-review` status record, with no new
  service, secret, or caller change; its comment write needs W1's
  `Pull requests: write` amendment (#585). It amends
  shared-review, A1, W1, W2, T1, T2, T3, and the limit register.
- [Advisory complexity review](SPEC-complexity-review.md) — user-requested
  supporting repository tooling contract; implemented and merged into `main`
  in [PR #65](https://github.com/andrewpucci/dependency-update-advisor/pull/65).
  Separate from dependency review.

The source repository's existing Dependabot specs and reviewer code provide
the fidelity baseline. Private consumer policy, exact excerpt allowlists,
credential choices, and private PR links belong in their consumer repositories,
not in this public implementation repository.
