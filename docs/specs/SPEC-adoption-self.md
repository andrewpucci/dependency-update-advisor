# Spec: Adopt the Shared Reviewer in This Repository (R1)

Status: approved for planning, 2026-11-11; the user approved the plan
(`tasks/plan.md`, tasks #283–#289, gate #282) the same day, after a
fresh-context Opus review. Execution approval is a separate gate. The caller
is live, and the live trial
([#288](https://github.com/andrewpucci/dependency-update-advisor/issues/288))
passed its three cases on 2026-12-26. Its records are on #27.
Supporting consumer record for
[#27](https://github.com/andrewpucci/dependency-update-advisor/issues/27) under
`repo-adoption` in [the capability map](README.md). It applies
[SPEC-repo-adoption.md](SPEC-repo-adoption.md) to this repository as the first
of four consumers and adds no shared-contract change.

## Objective

Make `andrewpucci/dependency-update-advisor` call its own pinned shared
reviewer, and prove that it analyzes the current Dependabot PR head, publishes
the advisory `dependabot-review` status, and manages only its own comment. This
repository has no previous reviewer, so [rollback](#rollback) removes the caller
and config. The separate parity and cutover gate is not part of R1.

The repository is public, so sanitized adoption evidence lives in the R1 issue
and PR. Secrets, raw model payloads, and unsanitized fixtures stay out.

## Tech Stack

Unchanged from [SPEC-repo-adoption.md](SPEC-repo-adoption.md): a `workflow_run`
caller, the SHA-pinned `workflow_call` target in
`.github/workflows/dependabot-review.yml`, trusted default-branch
`.github/dependabot-review.json`, three named secrets, and a repository-scoped
GitHub App token.

## Decisions (confirmed 2026-11-11)

- Provider `mistral`, model `mistral-large-latest`.
- `sendSourceExcerptsToModel: false`. No source lines are sent; the excerpt
  disclosure review is recorded as not applicable. Enabling excerpts later is an
  Ask-first change that reopens that review.
- No `policy` section: shared default verdict rules apply, recorded as the
  explicit policy choice. `context.sourceRoots` stays `["src"]`.
- No `limits` section: every limit stays at its register default. The user
  raised `limits.coverage.packetChanges` on 2026-12-21 (#288), because the
  default then rejected grouped Dependabot PR #579 and its 131 changes. The
  [change default amendment](SPEC-limit-register.md#change-default-amendment)
  raised the default enough for #579, so the user removed the setting on
  2026-12-26, with the re-pin that brings in that default.
- The Dependabot schedule and ecosystems already in `.github/dependabot.yml`
  are retained: npm and GitHub Actions, both at `/`, weekly on Tuesday at 09:00
  America/Los_Angeles. R1 reviews and records the rationale and changes no value.

## Assumptions to verify during inventory

1. The caller triggers on `workflow_run` for the workflow named `CI` and passes
   the literal `ci_workflow: .github/workflows/ci.yml`.
2. The caller references the shared workflow by full commit SHA from this
   repository's `main`: first a commit that includes the merged W2 no-write
   rehearsal (user decision 2026-11-11: the caller merges before live
   publication exists), re-pinned to the publication commit for the live trial.
   A moving ref is never used.
3. Secrets are exactly `llm_api_key`, `review_app_client_id`, and
   `review_app_private_key`, with no `secrets: inherit`. The App is installed only
   on this repository and other selected consumers whose approved adoption records
   name it, with issues, pull requests, and statuses write access.
4. Branch rules, comment ownership, and the App identity are unrecorded and are
   inventoried from live GitHub state, not assumed. The caller filename is
   `.github/workflows/dependabot-review-caller.yml`; its first no-write pin is
   `8493d18e987a94dc263e47f6ef9d1452bf9cec82`, the passing `main` revision that
   contains merged W2 rehearsal code. It was re-pinned to
   `e858ee0a1c21d302ebfcde38c7d973a0d0609de4`, the passing `main` revision that
   contains the fixed-stage diagnostics, so the no-write rehearsal reports
   `internal-failure at <stage>`. It was then re-pinned to
   `351cc6e125afc415195a974ca881223e00453b09`, the passing `main` revision that
   contains the freshness time allowance and `freshness` stage detail, so a
   slow run completes or reports `internal-failure at freshness (<field>
   <reason>)`. It was then re-pinned to
   `214fbfc284cae4d19d270ec7c8b17e6b7999bb40`, the passing `main` revision that
   contains the pre-startup allowance and the fixed model-unavailable reason, so
   a rehearsal that ends `model-unavailable` reports `(<reason>)`. It was then
   re-pinned to `ac232bbedf7d5ad1a6df9a6b3a10d704571c865f`, the passing `main`
   revision that contains the reasoning-model compatibility change (#330), so
   the rehearsal can complete against Mistral's reasoning model. It was then
   re-pinned to `f74a9201995a1be5472c8c4626c3ae3794f2cdea`, the passing `main`
   revision that contains the assessment-failure reason and analysis-timing
   diagnostics (PR #345), so the rehearsal names an assessment failure and
   reports per-call durations and split depth. It was then re-pinned to
   `a258af8deb6d8cb6495f4d9023e3510d5aef98f8`, the passing `main` revision
   that contains the derived comment cap (PR #425) and the required-content
   compaction (PR #434), after the local R1 replay on that revision passed
   the re-pin gate
   ([#412 record](https://github.com/andrewpucci/dependency-update-advisor/issues/412#issuecomment-7683789490)).
   It also brings in every contract merged after PR #345, including the
   decision digest and, in the shared workflow, the optional
   `job_timeout_minutes` input, which replaces the fixed 15-minute job
   timeout, a step timeout for the app token, and `create-github-app-token`
   v3.4.0. For the live trial
   ([#288](https://github.com/andrewpucci/dependency-update-advisor/issues/288))
   it was re-pinned to `7a81512b1bb65402b356710912d4a4dd20fd5a60`, the passing
   `main` revision that merges G1's switch to live publication (PR #580), so
   the reviewer writes the `dependabot-review` status and its managed comment.
   It was then re-pinned to `ec10232d8a50d1d34bbcc03b1fcae6fa98eec50f`, the
   passing `main` revision that merges the
   [comment permission amendment](SPEC-reusable-workflow.md#pull-request-comment-permission-amendment)
   (PR #586), so the App token can comment on a pull request. That re-pin gives
   the App token `Pull requests: write`, which R1's App accepted first. It
   was then re-pinned to `d80c9c05b1fa4a943987fe9d5f8b34770dabc2a0`, the
   passing `main` revision that merges the last of the amendments the live
   trial's success case waited on (PRs #613, #614, and #615), after two local
   no-write runs of #579 on the same code
   ([#583 record](https://github.com/andrewpucci/dependency-update-advisor/issues/583#issuecomment-8109134283)).
   One ended `complete` and the other `incomplete-evidence`, with a batch of
   updates left unassessed. It was then re-pinned to
   `f70782beb8cdc4c18f7d43c31d40f5cb8d043fe5`, the passing `main` revision that
   merges two fixes the live trial showed were needed
   ([#618](https://github.com/andrewpucci/dependency-update-advisor/pull/618)),
   after a local no-write run of #579 on that revision ended `complete`. It was
   then re-pinned to `f4cf911d2884ee3b851afed0ca5e0a3dec6b318d`, the passing
   `main` revision that adds one retry of a rejected model reply
   ([#627](https://github.com/andrewpucci/dependency-update-advisor/pull/627)).
   The live review of #579 on the earlier pin had left one batch unassessed. A
   local no-write run on the new revision retried one rejected reply and ended
   `complete`. It was then re-pinned to
   `dc0a4683a06508e287bdbd0fe61200d925729032`, the passing `main` revision that
   merges the shorter comment
   ([progressive disclosure](SPEC-comment-disclosure.md), PRs #674, #675, and
   #676) and the upstream lookup order (PR #659), after local no-write runs of
   #579 and #590 on that revision each ended `complete`. It was then re-pinned to
   `c689e5e3f4addff20f225162bd701c3c4fd843b2`, the passing `main` revision that
   fixes the defects the second adopter's trials exposed (PRs #682, #683, #685,
   #686, #687, #688, and #690), with `create-github-app-token` v3.5.0 (PR #590).
   Local no-write runs of #689 and #684 on that revision each ended `complete`.
   #689 had failed on the earlier pin, because the reviewer couldn't read
   `minimatch`'s repository link. The maintainer waived the gate on 2026-12-30
   for what those runs did not exercise, listed in the
   [re-pin gate waiver](#waiver-of-2026-12-30). It was then re-pinned to
   `8587bb5143ebac1eb946a636ad51293ff18f0cac`, the passing `main` revision that
   merges stream-json 3.9.1 (PR #684). The bundled code is identical to the
   earlier pin's, and the maintainer
   [waived the gate](#second-waiver-of-2026-12-30). No re-pin changes the
   caller's permissions, secrets, or trigger, and only the comment permission
   re-pin adds to the App token's permissions.

## Commands

Run against the exact caller and config revision:

```sh
npm ci
npm run lint
npm run format:check
npm run check
npm test -- --run
npm run build
git diff --exit-code
```

`ci.yml` runs this sequence plus a check that the build leaves no untracked or
ignored output. The no-write rehearsal command comes from the
W2 interface (merged in
[PR #257](https://github.com/andrewpucci/dependency-update-advisor/pull/257))
and is confirmed against that code during planning, not assumed here.

## Project Structure

```text
.github/dependabot.yml                    → reviewed, unchanged
.github/dependabot-review.json            → new trusted config (decisions above)
.github/workflows/dependabot-review-caller.yml → new workflow_run caller
tests/adoption/                           → caller and config contract fixtures
docs/specs/SPEC-adoption-self.md          → this spec
```

The caller's filename may not equal the reusable workflow's
(`dependabot-review.yml`); planning picks the final name.

## Code Style

Keep the caller declarative: full-SHA `uses`, explicit minimum `permissions`,
three mapped secrets, no checkout, artifact, or cache, and no expression in
`ci_workflow`.

The live config is:

```json
{
  "version": 1,
  "analysis": { "provider": "mistral", "model": "mistral-large-latest" },
  "context": { "sourceRoots": ["src"], "sendSourceExcerptsToModel": false }
}
```

## Testing Strategy

- Contract tests in `tests/adoption/` fail on a moving ref, `secrets: inherit`,
  extra write permissions, a PR checkout or execution step, an artifact or cache
  step, an expression-valued `ci_workflow`, a missing config, or a config that
  does not validate against `schemas/review-config-v1.json`. Each test must be
  shown failing on a named mutation of the caller or config.
- Verify reusable-workflow and bundled-action resolution at the pinned SHA.
- No-write rehearsal on a representative current-head Dependabot PR, then a
  controlled PR trial covering the three live cases below. The live trial
  depended on live publication and a production claim backend, which G1 merged
  after W2 #26's no-write rehearsal.

## Boundaries

- **Always:** pin the full SHA, keep minimum permissions, write only to the
  current head, preserve the older comment on failure, and keep the old-reviewer
  question out of R1.
- **Ask first:** change the Dependabot schedule, add a provider or secret,
  enable excerpts, or make `dependabot-review` required.
- **Never:** commit secrets or raw model payloads, inherit secrets, execute PR
  code with credentials, or claim a live result that did not run.

## Re-pin Gate

A local R1 measurement or replay must accept each change before a re-pin brings
it into the caller. Only the maintainer can waive this, for one re-pin at a
time, and the waiver is recorded with its date and reason. A rollback to a
revision the caller has already run doesn't need the gate. The earlier waivers
are in the
[comment permission amendment](SPEC-reusable-workflow.md#pull-request-comment-permission-amendment),
item 7. The user approved moving this rule here from `CONTEXT.md`, the waiver
terms, and the rollback exemption on 2026-12-26.

One way to measure is `npm run review:no-write -- --pr <number>` at the revision
to be pinned, on an open Dependabot PR that exercises the change. Record every
run at that revision, and why the PR exercises the change. A `complete` run is
necessary for this route but not sufficient: the maintainer decides, and anything
the run does not exercise needs another check or a waiver. The user approved this
paragraph on 2026-12-26.

[No-write review](../../CONTRIBUTING.md#no-write-review) explains the command and
its limits.

### Waiver of 2026-12-30

The maintainer accepted the no-write runs of #689 and #684 at
`c689e5e3f4addff20f225162bd701c3c4fd843b2` and waived the gate, for that re-pin
only, for the changes neither run showed:

- **#683:** ignoring the `oidc:` prefix when comparing publishers.
- **#685:** finding release notes under the other tag.
- **#686:** packages with no readable repository, removed packages, and results
  after a stop.
- **#687:** citation repair, failed lookups left out of the model request, and
  unsettled install scripts on removed packages.
- **#688:** required lookups past the optional share, and the advice when both
  versions share an advisory.
- **#690:** the note on a removed package's advisories.
- **#682:** a changed license.
- **#590 and #579:** the app-token action, the build tools, and the shipped
  bundle, which a no-write run never covers.

Reason: the earlier pin failed #689 and this revision completes it, the
`dependabot-review` status is advisory, and a rollback to `dc0a4683` needs no
gate. The second adopter's live reviews on this revision showed the #683 and
#685 items, the shared-advisory advice of #688, and the action and bundle, but
they are not an R1 measurement.

### Second waiver of 2026-12-30

The maintainer waived the gate for the re-pin to
`8587bb5143ebac1eb946a636ad51293ff18f0cac` only. No no-write run was made at that
revision, and #684 can't have one because it is merged.

Reason: the bundled `index.js`, `src/`, and the shared workflow are identical to
those at `c689e5e3`. In the shipped action, only the versions of `stream-json`
and `stream-chain` in the third-party notices changed. The parser the reviewer
imports is the same in both `stream-json` releases.

## Rollback

The user approved these steps on 2026-12-26. They replace the earlier rollback,
which was to revert the caller and config commits. The credential cleanup was
amended on 2026-12-28 because other consumers may share the App.

To stop using the reviewer, merge one PR that deletes these files:

```sh
git rm .github/workflows/dependabot-review-caller.yml \
  .github/dependabot-review.json \
  tests/adoption/caller.test.ts tests/adoption/config.test.ts
```

The files arrived in `6707badd` (caller) and `cc5facaa` (config). Don't run
`git revert` on those two commits: later re-pins changed the same files, so it
conflicts. Deleting the files needs no history rewrite, and reverting the
deletion turns the reviewer back on. `tests/adoption/dependabot.test.ts` stays,
because it covers the Dependabot schedule.

GitHub starts a `workflow_run` workflow only from the default branch, so no new
review starts after the merge. Statuses and comments already on PRs stay. They
block nothing, because `dependabot-review` isn't a required check. The
maintainer can then remove the three secrets, revoke this repository's private
key, and remove this repository from the App installation; turning the reviewer
back on needs them again. Don't uninstall the App while another consumer uses it.

Two smaller steps are available first:

- **Stop new reviews without a PR:** the maintainer runs
  `gh workflow disable dependabot-review-caller.yml`. That doesn't stop a review
  that is already running or queued, which can still post. List those with
  `gh run list --all --workflow dependabot-review-caller.yml`, and stop each with
  `gh run cancel <run-id>`. A review cancelled after it starts tries to leave a
  `failure` status.
- **Go back to an earlier reviewer:** re-pin the caller, its test and
  Assumption 4 to an earlier revision listed there. The last one that writes
  nothing to a PR is `a258af8deb6d8cb6495f4d9023e3510d5aef98f8`; its job always
  fails, by design.

## Success Criteria

1. `.github/dependabot-review.json` is merged on `main` with the decisions above
   and validates against the schema.
2. The caller is merged with a full-SHA pin and `ci.yml` identity, and the
   contract tests reject each named mutation.
3. A controlled PR shows a successful current-head status plus a managed
   comment; an invalid-config run shows a failed status with the older comment
   preserved; a stale run is rejected without writing.
4. The R1 issue records shared and consumer revisions, exact commands, observed
   head and status, the no-excerpt choice, the no-write findings, and a
   rollback that needs no history rewrite. `dependabot-review` stays advisory.
5. Reusable-workflow and bundled-action resolution, App permissions, and a
   controlled current-head trial pass before the next adopter starts.

## Rehearsal Evidence Amendment

**Status: approved for planning, 2026-11-15 (the user invoked `as-plan` on
this reviewed draft, after a fresh-context Opus review). Plan and execution
approval remain separate gates.** Scoped to
[#329](https://github.com/andrewpucci/dependency-update-advisor/issues/329),
the close-out rehearsal after the reasoning-model compatibility change merged
in [PR #330](https://github.com/andrewpucci/dependency-update-advisor/pull/330).
#329 supersedes
[#319](https://github.com/andrewpucci/dependency-update-advisor/issues/319)
(whose own re-pin, `b370de3`, is already merged), so #319 closes with #329. The
rehearsal stays no-write and depends on neither #288 nor #289.

### Required first step

The caller was pinned to `214fbfc`, which predates the reasoning-model change
([#326](https://github.com/andrewpucci/dependency-update-advisor/issues/326)).
A rehearsal "on that code" first needed the re-pin in #329's acceptance
criteria (merged in PR #335): the caller, its test, and the pin sentence in
Assumption 4 moved to the merged `main` SHA, with the caller test red before
and green after. That re-pin changed no permission, secret, or trigger;
Assumption 4 names the later one that did.

### What #329 records

On #309, sanitized (no payloads, reasoning text, or private links):

- the outcome and, if any, its reason;
- the run and the exact revision; and
- the total duration of the action step.

M2's diagnostics (calls dispatched, truncation splits) are never printed: the
action reports one fixed stderr line, and step timing spans the whole action
(reads, research, analysis, freshness), so it cannot isolate model calls.
Per-call durations and whether a half-batch split again are therefore **not
available on this code**, and the record says so; it never infers them.

### Durable source

Per-call duration and split depth need two separate Ask-first amendments, not
one:

1. the
   [M2 timing and split-depth diagnostics amendment](SPEC-analysis-batches.md#timing-and-split-depth-diagnostics-amendment)
   (`callDurationsMs`, `maxSplitDepth`), which makes M2 return them; and
2. a W2 amendment,
   [Amendment 5](SPEC-review-orchestration.md#diagnostic-amendment-5-assessment-failure-reason-and-analysis-timing)
   (implemented and merged in PR #345), that prints them as fixed integers,
   because reporting a number is Ask-first under [W2 Amendment 4](SPEC-review-orchestration.md#amendment-4-boundaries).

#329 waited for neither. Both are now merged, so later rehearsals, including
#288's live trial, record both values. This adds no behavior, permission,
secret, or trigger change to R1.

## Open Questions

- Resolved 2026-12-26: G1's live publication and claim backend are merged, and
  the live trial passed. W2 #26 merged first (2026-11-10) as a no-write
  rehearsal, and on 2026-11-11 the user decided the order: the caller merges as
  a no-write rehearsal before live publication and the production claim backend
  land; those gates (G1) block only the live trial.
  [#282](https://github.com/andrewpucci/dependency-update-advisor/issues/282)
  tracked G1's review-publication specification and production claim backend.
- Resolved 2026-11-11: the invalid-config proof uses a temporary invalid config
  on `main`, then a revert. `main` CI is knowingly red for that window.
- Resolved 2026-11-11: the caller is
  `.github/workflows/dependabot-review-caller.yml`.
- Resolved 2026-12-26: the maintainer confirmed in GitHub's settings that the App
  is installed on this repository only. It has write access to commit statuses,
  issues, and pull requests, and read access to metadata.
- Amended 2026-12-28: the maintainer approved sharing this App with other selected
  consumers, under requirement 4 of [SPEC-repo-adoption.md](SPEC-repo-adoption.md).
