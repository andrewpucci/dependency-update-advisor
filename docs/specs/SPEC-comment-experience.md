# Spec: Dependabot Review Comment Experience

Status: approved for planning, 2026-09-23. This spec describes the
maintainer-facing comment; the shared workflow spec owns when a comment is
published and how its current-head status is reported.

## Objective

Help the maintainer decide what to do with a Dependabot pull request after one
quick scan. The comment must lead with its advisory recommendation, the next
action, and any uncertainty that changes the decision. A reader who continues
should find the relevant package evidence and sources without reading a
release-note dump.

The reader is a maintainer reviewing a single or grouped Dependabot PR, often
on GitHub's mobile view. The comment is a decision brief, not a CI report or a
substitute for required branch checks.

## Tech Stack

Deterministic Markdown rendering from validated review data in strict
TypeScript for Node.js 24 ESM, with source-adjacent Vitest tests. Use GitHub's
native Markdown, links, and controlled `<details>` sections for low-priority
material. The renderer requires no client-side code, new dependency, or
external publishing service.

## Commands

After implementation provides the test, check, and build scripts, validate
the shared repository with:

```sh
npm ci
npm test -- --run
npm run lint
npm run check
npm run build
```

Until extraction, the source repository's focused renderer command is
`vp test run .github/actions-scripts/dependabot-review/reporting.test.ts`.

## Project Structure

```text
docs/specs/SPEC-comment-experience.md                 → maintainer-facing comment contract
src/reporting.ts                                     → proposed deterministic renderer
src/reporting.test.ts                                 → proposed renderer tests
source repo: .github/actions-scripts/dependabot-review/ → current parity baseline
```

## Code Style

Render from structured, validated fields. Keep headings plain, sentences
short, and links descriptive. Escape untrusted text and link targets before
interpolating them into Markdown.

```ts
lines.push(`**Next action:** ${escape(action)}`);
```

Preserve the managed-comment marker, review digest when present, and full
reviewed head SHA in machine-readable metadata.

## Requirements

### 1. Lead with the decision

1. The first visible screen must answer, in this order: what the advisory
   recommendation is, what the maintainer should do next, and whether evidence
   is complete. Never build toward a conclusion after package details.
2. State `decision_incomplete` and `analysis_unavailable` as **no merge
   recommendation**. State `do_not_merge` as a hold with its concrete blocker.
   A completed review may recommend `merge` or `merge_with_followups`, subject
   to policy. Avoid approval language for an incomplete review.
   Amended ([progressive disclosure](SPEC-comment-disclosure.md), section 4,
   item 7; [#670](https://github.com/andrewpucci/dependency-update-advisor/issues/670)):
   a hold puts its recommendation and next action in one GitHub caution alert,
   in the full comment and the digest. No other outcome has an alert. A blank
   line after it keeps evidence completeness outside.
3. Place a verified blocker immediately after the opening. If both a blocker
   and unresolved evidence exist, show the blocker first, then the decision
   queue. The verdict must not hide either condition.
4. Do not restate GitHub CI status or imply that an advisory recommendation is
   a required branch check. The separate `dependabot-review` commit status
   reports review execution, not the merge verdict.

### 2. Give the reader a route through the evidence

1. Follow the opening with only the sections that apply, in this order:
   **Reasons not to merge**, **Decision queue**, **What changes**, **Decision
   coverage**, **Package assessments**, **Non-blocking follow-ups**, **New
   capabilities to adopt now**, and lower-priority detail. This is priority
   order, not package or collection order.
2. Each decision-queue item names the affected package or direct-update
   group, the changed-update count, the evidence gap, and one concrete action.
   Never substitute a generic "manual review required" or "and N others" for
   unresolved decision units.
   When evidence is partial but the decision unit is assessed, name the
   affected package and its exact next action in **Non-blocking follow-ups**.
   There a line may count transitive packages, with the full list directly
   below ([Proposed contract](#proposed-contract), item 1).
   Amended ([Answered Release Lookup
   Amendment](SPEC-upstream-evidence.md#answered-release-lookup-amendment),
   rule 7): an upstream gap that got an answer says which case it is, here and
   in the decision queue. Packages share a line only when their case is the
   same too. A package whose registry entry names no GitHub repository this
   review can read says so ([Repository Links
   Amendment](SPEC-upstream-evidence.md#repository-links-amendment), rule 3).
   An unsettled install script on a removed package has no next action. It says
   why there is nothing to do ([Removed Package Script
   Amendment](SPEC-npm-relationships.md#removed-package-script-amendment)).
3. Summarize coverage near the top: changed updates, and how many of them were
   assessed and are unresolved. A direct-update group counts each of its
   updates; say that they are assessed together rather than claiming each
   transitive member was separately researched.
4. Keep each package or grouped decision-unit assessment compact: package and
   version change, direct or transitive role when known, evidence status,
   policy result, and a short reason with a vetted source link. Label
   repository context separately from upstream evidence. Do not ask the reader
   to infer the meaning of an uncaptioned count or status.
5. Show only concrete **Use now** actions with their supporting context and
   upstream source. Put **Consider later** after decision-relevant material.
   It, Package assessments, and Unchecked signals are collapsed ([progressive
   disclosure](SPEC-comment-disclosure.md), section 1).
   Preserve **Not relevant** rationale and source in a collapsed `<details>`
   section. Avoid duplicate feature descriptions and release-note summaries.
6. Give a copyable remediation prompt or external-research handoff only where
   it helps resolve a blocker or decision-queue item. Keep such material below
   the main decision brief and collapsed when it is long. For each blocker,
   retain its impact, supporting evidence, remediation, and validation step.

### 3. Use restrained, consistent formatting

1. Use one heading level for peer sections, short paragraphs, and bullets for
   distinct actions or findings. Use bold only for the verdict, next action,
   and short labels within lists. Do not combine bold, italics, and decorative
   symbols on the same point; never underline non-links or use decorative
   color, emoji, borders, or filler images. A hold's caution alert is allowed,
   because its icon and the word "Caution" carry the meaning without color.
2. Make links say what they lead to, such as a package release or advisory,
   rather than repeating "source" for every link. Render only vetted URLs.
3. Every table or count, if one is ever used, must state what it measures.
   Prefer a short sentence to a dense table in the PR timeline.
4. If the comment approaches GitHub's size limit, keep the opening,
   blockers, every unresolved decision-queue item, coverage limits, and
   concrete next actions. Omit lower-priority detail with an explicit note
   that names the omitted sections.
   If required decision content cannot fit, fail comment generation rather
   than publish a misleading partial recommendation.
5. Escape Markdown structure, HTML, code fences, and links supplied by
   external evidence so a package name or model string cannot alter headings,
   hide a warning, or add an unvetted destination. A package name is written as
   a code span, or escaped where
   [progressive disclosure](SPEC-comment-disclosure.md), section 4, item 5 says
   so.

### 4. Make the review's scope and age visible

1. The title must identify the document as a Dependabot review and include
   the repository and PR context. Show the generated date in UTC, to the
   minute, and a visible link to the reviewed head near the opening. The link
   shows a short SHA. Retain the full SHA in the managed marker for exact
   matching.
2. A rerun updates the same managed comment. The displayed head and date must
   change with the reviewed result. If a later run fails before it can safely
   update the comment, the older comment remains unchanged and the current
   PR-head `dependabot-review` status fails with a run link. The older comment
   must not be described as a review of the new head.
3. Preserve the established managed-comment identity and upsert behavior;
   do not post duplicate comments for one PR.

## Testing Strategy

Use focused renderer assertions, not snapshots. Cover all verdicts, an
incomplete grouped PR, a blocker plus unresolved evidence, empty and populated
optional sections, escaping, validated links, and the size boundary. Assert
the first-screen order, complete decision queue, heading consistency, visible
head/date, managed marker, and that an older comment remains attributable to
its old head after a failed current-head run.

Review one rendered comment in GitHub's desktop and narrow mobile layouts.
Within the opening, the maintainer should be able to state the recommendation,
next action, and coverage limit without expanding details. Use the existing
grouped-PR dry-run fixture and the parity matrix from the shared-review
cutover spec to compare content with the current reviewer.

## Comment Capacity Amendment

**Status: approved for planning, 2026-11-16.** The user explicitly approved
the reviewed draft (merged in PR #351) after a fresh-context review whose
blocking findings were resolved. Plan and execution approval remain separate
gates. Scoped to
[#348](https://github.com/andrewpucci/dependency-update-advisor/issues/348).
Effort tier: L. It amends this contract and
[O1 decision brief rendering](SPEC-decision-brief.md) requirements 3, 4, and
7, and changes the deterministic renderer and its behavior checks. It does not
authorize publication, a production claim backend, a new action permission,
a change to M1 model validation, or a live rerun.

### Decision for review

Render each repeated deterministic finding and evidence gap once, naming
every affected package, instead of once per decision unit. Group unresolved
units only when their reason, action, and gaps are identical apart from
package identity, and name each unit in the group. Render the
[evidence coverage spec's](SPEC-evidence-coverage.md#4-reader-facing-evidence-states)
three evidence states. Required text is never shortened. A valid lockfile
fan-out whose distinct required content fits must render rather than return
`render-size`. This does not make a review complete or authorize
publication.

### Evidence

The R1 no-write rehearsal on Dependabot PR #276 (head `657f221`) ended
`render-size` after 12 calls at split depth 0. A local no-write replay of
that run's recorded GitHub, registry, and model responses reproduced the
same result. The recording stays outside the repository because it holds raw
model payloads. Its sanitized measurements:

- 93 standalone decision units: 2 direct and 91 transitive updates, with no
  direct-update group. 72 were assessed (71 `merge_with_followups`, 1
  `merge`); 21 were rejected in three whole batches, all category `reference`.
- 93 units have only 91 distinct package names: `vite-plus` and
  `@oxc-project/types` each appear twice.
- The required body, excluding the already optional Package assessments
  (38,999 code units), is 105,413 code units:

  | Section                 | Code units | Content                                                               |
  | ----------------------- | ---------: | --------------------------------------------------------------------- |
  | Non-blocking follow-ups |     51,974 | 253 evidence-gap lines and 71 model follow-ups (10,558 of model text) |
  | Finding lines           |     35,489 | 183 informational findings, each one of two fixed sentences           |
  | Decision queue          |     17,134 | 21 rejected units carrying 83 gap texts                               |
  | Header and coverage     |        816 |                                                                       |

- 276 of the 336 gaps are three repeated conditions: malware, upstream, and
  vulnerability evidence unavailable for 92 units.

Model prose is about one tenth of the required body. Without it, the
renderer's own text is about 95,000 code units, so bounding model output
cannot fit this PR. Repetition across units can: the escaped list of all 93
package names is about 2,700 code units. A simulation of items 1 and 2 on the
recorded sections gives a required body of 29,513 code units: Decision queue
2,218, finding lines 5,879, Non-blocking follow-ups 20,600, and header and
coverage 816. The simulation is not the implementation; the replay check
below must confirm the implemented result before any re-pin.

### Proposed contract

1. **Merge identical deterministic records.** Findings with identical kind,
   rationale, applicability, severity, and rendered citations render as one
   line that names every affected package. Assessed-unit evidence gaps with
   the same category, status, and reasons render in Non-blocking follow-ups as
   one line that names every affected package and states the action once.
   This is the normal form, not a size fallback. A merged line names each
   member; it never substitutes a count or "and N others". Members that share
   a name are distinguished with the qualifier that Unchecked signals already
   uses (ecosystem, location, and version).
   - Amended ([progressive disclosure](SPEC-comment-disclosure.md), section 1;
     approved by the maintainer on 2026-12-27,
     [#667](https://github.com/andrewpucci/dependency-update-advisor/issues/667)):
     a merged line names its direct and unknown-role packages and counts the
     transitive ones. A count needs a collapsed list directly below it that
     names every package on the line, each with its own citations. The line
     still names a transitive package with an advisory, or with a finding whose
     rule keeps the update below `merge`. A release inside its age window is
     only counted. Unresolved units are never counted or collapsed.
   - Amended (progressive disclosure, section 3,
     [#669](https://github.com/andrewpucci/dependency-update-advisor/issues/669)):
     when the next action is an evidence gap, it covers the same packages as
     that gap's line and says where they are listed. A blocking gap repeats the
     line's words; an answered one gives the instruction first and leaves its
     status and reasons to the line. The
     digest counts them instead and points to the step summary. These lines
     and lists count updates, so two versions of a package count twice; the
     evidence line counts packages by name.
   - Amended (same section and issue): a finding that is only a publication
     time renders in a release-age line instead. There is one line for each
     result policy recorded: inside the window, exempt, or older than the
     minimum. Each
     package shows its publication date and, inside the window, when that
     ends. An Action's date says it is the first release of that version at the
     Action's commit. The line for releases inside says when to rerun CI, unless
     `recentRelease` is set to `merge`. The renderer never works out a result.
     A finding that also reports a deprecation keeps its finding line.
   - Amended ([#667](https://github.com/andrewpucci/dependency-update-advisor/issues/667),
     maintainer 2026-12-27): copies of one package at the same place and version
     also get their lock file path or, for uv, their marker.
2. **Group unresolved units only when identical.** Decision-queue units whose
   reason, recovery action, changed-update count, and complete gap set
   (each gap's category, status, and reasons) are identical, apart from
   package identity, may share one item. An unresolved unit's gaps stay in
   its queue item, not in Non-blocking follow-ups. The item names each unit
   with its changed-update count, and states the shared gap and one concrete
   action. Units that differ in any of those fields stay separate. O1
   requirement 4 is amended to permit this; it still forbids replacing units
   with an aggregate.
3. **Render the evidence states.** This amendment owns rendering of the
   states that the evidence coverage spec defines:
   - **Found:** each finding renders by its existing rule: a blocker for a
     hold, otherwise a merged finding line. A category that is `partial` and
     also has a finding renders both the finding and its coverage gap.
   - **Checked, none found:** one required line per category, placed in
     Decision coverage after its counts, that names every package whose
     category is `available` with no finding. The line has no action. It
     survives size pressure like a coverage limit. This amends §2.1 of this
     contract and O1 requirement 3, which place it, and §3.4 of this contract
     and O1 requirement 7, which add it to the content preserved when the
     body is too large. Amended (progressive disclosure, sections 1 and 3):
     the line follows item 1's rule for transitive packages, and upstream
     evidence reads "release evidence read", because "none found" suggests
     that no release exists.
   - **Not checked:** the merged gap lines of item 1 and the queue items of
     item 2. Each states the action that the evidence coverage spec assigns
     to its reasons. A gap says to rerun CI only when that spec's action for
     every one of its reasons allows it.
4. **Keep model text per unit.** Model follow-ups, blocker text, and
   assessment reasons are not merged, deduplicated across units, shortened,
   or reordered. The renderer adds no model text to merged deterministic
   lines.
5. **Fallback and `render-size`.** If the merged body exceeds the comment
   limit, `limit:comment.maxBodyCodeUnits` code units, the renderer omits
   optional sections in the existing priority order with the existing
   notice. If the required body still exceeds the limit, it
   returns `size`. W2 reports `render-size`, a fail-closed outcome with the
   existing `brief`/`budget` gap; the trace and stderr stay redacted as W2
   specifies. No required text is shortened or truncated.
   - Amended (L11, B1; approved by the maintainer on 2026-11-28,
     [#383](https://github.com/andrewpucci/dependency-update-advisor/issues/383)):
     a required body over the limit no longer returns `size`. It renders as
     the decision digest of the
     [decision brief spec](SPEC-decision-brief.md#rendering-contract), with the
     full body for the step summary. `size` and `render-size` remain for a
     digest over the comment limit or a full body over
     `limit:github.stepSummary.maxBytes`.
6. **No new disclosure channel.** Merged lines add no raw response, source
   excerpt, error text, credential, URL, or CI result to the comment, trace,
   or stderr. Package names stay escaped and autolink-neutralized.

The plan chooses the exact merged-line and state-line wording. Those choices
must satisfy the verification below.

### Required verification

- **Committed synthetic fixture** shaped like the R1 measurements: 93
  standalone units, including two pairs of same-named members; two shared
  informational findings per unit; three or four shared unavailable gaps per
  unit, with reasons `budget`, `missing`, and `unsupported`; 21 unresolved
  units across at least two distinct gap sets; and 71 model follow-ups of
  about 150 characters. It renders within `limit:comment.maxBodyCodeUnits`. Every
  member, including each same-named member, appears in each merged record
  that applies to it, and every unresolved unit, follow-up, action, and
  required citation is visible. It also includes an assessed `merge` unit
  with no evidence category, gap, finding, or follow-up, and asserts that the
  unit is counted in coverage.
- **Checked-state fixture:** the same 93 units with every required category
  `available` and no finding, except one `partial` category with a finding,
  renders within `limit:comment.maxBodyCodeUnits`. It shows one "checked, none found"
  line per category naming each member, and shows both the finding and the
  gap for the partial category. A variant with optional sections large
  enough to force omission still shows every checked line in Decision
  coverage.
- **Reason-specific actions:** a merged `budget`, `missing`, or `unsupported`
  gap never says to rerun CI; a gap whose only reasons are `rate_limit` or
  `timeout` does.
- **Named mutations fail those checks:** merging records that differ in any
  rendered field or citation; dropping one member from a merged line;
  collapsing same-named members; replacing names with a count that has no
  full list below it; grouping unresolved units with different actions or
  gaps; moving an unresolved unit's gaps into Non-blocking follow-ups;
  merging, shortening, or dropping model text; rendering a `partial` category
  with a finding as found only; listing an unchecked package as checked;
  omitting a checked line under size pressure; and saying to rerun CI for a
  `budget` gap.
- **Irreducible boundary:** a fixture whose distinct required records cannot
  fit after merging still returns `size`, and W2 still reports
  `internal-failure` with reason `render-size` and the `brief`/`budget` gap.
- **Preserved checks:** existing escaping, autolink, priority-order,
  exact-limit (`limit:comment.maxBodyCodeUnits`) boundary, and
  optional-omission checks continue to pass. Full repository checks and the
  reproducible action-bundle check run on the implementation revision.
- **Local R1 replay before re-pin:** replaying the recorded R1 responses
  against the implementation renders a body within `limit:comment.maxBodyCodeUnits`
  that names every member with a required record (92 of the 93), all 21
  unresolved units, and all 71 follow-ups. The one assessed `merge` unit has
  no evidence category, gap, finding, or follow-up, so it appears only in the
  optional Package assessments, as O1 requirement 7 already allows. The
  sanitized result is recorded on #348. The R1 caller is re-pinned only after
  this passes.

### Compaction revision (#412)

**Status: decided by the user on 2026-11-24 on
[#412](https://github.com/andrewpucci/dependency-update-advisor/issues/412#issuecomment-7150562565).**
It keeps `limit:comment.maxBodyCodeUnits` and the set of required records, and
targets a required body at or below half that limit on the recorded R1 input.
The [Closure basis revision](#closure-basis-revision-412) replaces that
target as a closure condition.
It revises the wording above as follows; every rule in Amendment boundaries
still holds.

- **Checked, none found:** instead of one line per category, each package
  appears on one line, the line for the exact set of required categories
  that are `available` with no finding for it. The line lists those
  categories, for example
  `- upstream, vulnerability, and malware: checked, none found for a, b.`
  A package never appears on a line for a category it was not checked for.
  The checked-state fixture asserts this form in place of "one line per
  category". Amended (progressive disclosure, section 3): with upstream in the
  set, the line reads `- upstream: release evidence read; vulnerability and
  malware: checked, none found for a, b.`
- **Queue gaps:** in a decision-queue item, gaps that share a status and
  reasons are one sentence that lists their categories once and states each
  distinct manual step once, for example
  `upstream and vulnerability evidence is unavailable (hit a review limit).
  Not checked within the review's limits; check manually: read its release
  notes; search the GitHub Advisory Database for it.` Gaps that differ in
  status or reasons stay separate sentences. A one-unit item names its unit
  only in the entry; a one-unit item with several members keeps each gap's
  member name.
- **Action text:** the fixed manual-check text is reworded without dropping a
  step. Each manual reason group has a short cause: `Not checked within the
  review's limits`, `No supported source found`, or `Source could not be
  trusted`. A gap's causes are joined with semicolons and followed once by
  `check manually:` and its steps, so a gap with reasons from several groups
  still states each step once. Permission and rerun actions stay separate
  sentences before it. A step refers to the package as "it" or "each package"
  because the line already names it.
- **Follow-ups:** a unit with more than one model follow-up names its members
  once, with each follow-up as its own nested line in record order. Model text
  is unchanged. Amended (progressive disclosure, section 1): a direct-update
  group names its direct package and lists its members below, and follow-ups
  on transitive updates share one collapsed list.

### Compaction acceptance revision (#412)

**Status: approved for planning and execution by the maintainer,
2026-12-13.** Item 1 is implemented for
[#537](https://github.com/andrewpucci/dependency-update-advisor/issues/537) and
[#538](https://github.com/andrewpucci/dependency-update-advisor/issues/538) and
merged in
[PR #542](https://github.com/andrewpucci/dependency-update-advisor/pull/542).
The replay
([#539](https://github.com/andrewpucci/dependency-update-advisor/issues/539))
ran as a fresh run under item 3 and is
[recorded on #412](https://github.com/andrewpucci/dependency-update-advisor/issues/412#issuecomment-7683789490):
it passed the re-pin gate but missed half the limit, so #412 stays open. The
re-pin
([#540](https://github.com/andrewpucci/dependency-update-advisor/issues/540))
is merged in
[PR #543](https://github.com/andrewpucci/dependency-update-advisor/pull/543).
It covers only
[#412](https://github.com/andrewpucci/dependency-update-advisor/issues/412)'s
acceptance items still open after the compaction wording merged in
[PR #434](https://github.com/andrewpucci/dependency-update-advisor/pull/434).
The maintainer made the choices in items 1, 3, and 4 on 2026-12-13, after a
fresh-context review the same day; they are not yet posted on #412. The
compaction wording, its target on the recorded R1 input, the required-record
set, `limit:comment.maxBodyCodeUnits`, and every rule in Amendment boundaries
are unchanged.

Two things changed after the #412 decision. The adopter change setting
(approved 2026-11-29 on
[#383](https://github.com/andrewpucci/dependency-update-advisor/issues/383))
lets `limit:packet.changes` rise to `limit:packet.changesMax`, which removes
the default change cap that blocked the larger fixture in PR #434. The decision
digest (Proposed contract item 5, amended on #383) renders a required body
that is over the limit instead of returning `size`. "It rendered" therefore
no longer shows that the required body fit. Below, the **normal comment** is
the comment that is not the decision digest; it may omit optional sections
as O1 requirement 7 allows. It is not the decision brief spec's "full body",
which omits nothing.

1. **Fixture at twice R1.**
   - **Shape.** It doubles the unit, unresolved, `merge`, and follow-up
     counts of the 2026-11-21 R1 recording
     ([results](https://github.com/andrewpucci/dependency-update-advisor/issues/348#issuecomment-7068514044)).
     Units are counted as the R1-shaped fixture counts them, by npm units:
     210 npm units, including two pairs of same-named members, plus the
     builder's other units. 82 units are unresolved, across at least two
     distinct gap sets. Two `merge` units have every required category
     available and no gap or follow-up; like every member, they carry the
     builder's shared findings, as in the R1-shaped fixture. 126 units have
     follow-ups, 16 of them with two, for 142 follow-ups of about 150
     characters. Findings and gaps follow the
     R1-shaped fixture's mix.
   - **Pass condition.** The change setting equals the packet's change
     count, within `limit:packet.changesMax`. The comment is the normal
     comment within `limit:comment.maxBodyCodeUnits`. It names every unit with
     a required record (all 210 npm units, through their findings), all 82
     unresolved units, and all 142 follow-ups.
   - **Named mutations** fail it: taking the digest path, dropping one
     member, and collapsing a same-named pair.
   - **Feasibility.** At `d33661e` the builder reaches 196 children. At
     197 it fails on the test-only retained-bytes budget
     `upstreamTestLimits.maxRetainedBytes`. The plan may raise that constant,
     and may raise the register test timeout
     `limit:tests.largeInventoryRenderTimeoutMs`, which bound the test
     harness, not the review. If the fixture runs through analysis batching,
     it may raise `limit:analysis.maxCalls` with the change setting, as the
     [budget guide](../budget-guide.md) says. It raises no other limit.
     Findings then sit at `limit:packet.findings`. If 210 npm units still
     can't be reached, the plan stops and reports that. It does not shrink
     the fixture.
   - **What it shows.** The synthetic mix is lighter than real R1, so this
     fixture doubles R1's counts, not its size. The replay covers real R1.
2. **Replay input.** "The recorded R1 input" is the 2026-11-21 recording: 105
   units, 104 with a required record, 41 unresolved, 71 follow-ups, recorded
   on `a6d4667` against PR #276 at head `91de180`. Its counts replace the
   earlier recording's counts in the local R1 replay check above.
   The result is recorded on #412 instead of #348, as the #412 decision
   asks. The replay runs on the maintainer's machine with the local harness,
   which stays outside the repository as the
   [evidence coverage spec](SPEC-evidence-coverage.md#out-of-scope) says. It
   runs against the exact candidate re-pin revision.
3. **Input written for an older contract.** If the candidate revision rejects
   the recorded input, the replay may add only fields that later contracts
   require, each set to its absent or empty value. It never invents evidence,
   findings, references, or model text. If that isn't enough, a fresh
   no-write R1 run on an open Dependabot PR in this repository, on the
   candidate revision, may satisfy the re-pin gate in item 4. Its own counts
   are the ones checked. It cannot close #412. The recording was not
   available, and no Dependabot PR was open, so on 2026-12-13 the maintainer
   accepted closed PR #276, read as open at the recording's head `91de180`
   and bound to the recording's CI run, as that open PR.
4. **Re-pin gate and #412 closure.** These are separate:
   - The R1 caller is re-pinned when the replay's comment is the normal
     comment within `limit:comment.maxBodyCodeUnits`, and names every member
     with a required record, every unresolved unit, and every follow-up.
   - #412 closes when three things hold. The required body on the recorded
     input, or on that input with fields added under item 3, is at most half
     that limit (43,690 code units). The item 1 fixture is merged. The caller
     is re-pinned. The required body is the required sections without the
     omission notice, matching the 49,429 baseline that #348 reported.
   - If the replay passes the re-pin gate but misses half the limit, the
     re-pin still goes ahead. #412 stays open, and any further compaction
     needs its own decision within Amendment boundaries. So does closing
     #412 on any input other than the recording.
5. **Re-pin target.** The target is the passing `main` revision the replay
   ran against. It must contain the derived cap (PR #425, `8aeda5e`) and the
   compaction (PR #434, `b402468`). The caller was pinned to `f74a920`,
   so the re-pin also brings in every contract merged after PR #345,
   including the decision digest. In the shared workflow these include the
   `job_timeout_minutes` input, which replaces the fixed 15-minute job
   timeout, and a newer `create-github-app-token`. The re-pin is recorded
   in item 4 of "Assumptions to verify during inventory" in the
   [R1 self-adoption spec](SPEC-adoption-self.md). Like the earlier
   re-pins, it changes no permission, secret, or trigger.
6. **Sanitized record.** The #412 record states the candidate revision, the
   input used (the recording, the recording with added fields, or a fresh
   run), the total and required body in code units, each required section's
   size, and whether the digest was used. It also gives named counts against
   the expected counts. It contains no payload, model text, excerpt, or
   credential.

Verification for this revision: the item 1 fixture and its named mutations,
plus the preserved checks above. On the implementation revision, run
`npm test -- --run`, `npm run check`, `npm run lint`, `npm run format:check`,
and `npm run check:limits`. Then run `npm run build` and confirm the tree is
clean. The replay has no committed command, so its record on #412 is the
evidence for items 2, 3, 4, and 6. The caller re-pin commit is the evidence
for item 5.

### Link and finding compaction revision (#412)

**Status: approved for planning by the maintainer, 2026-12-14,** after
the fresh-context review below, and for execution the same day. Items 1–3
are implemented in
[#551](https://github.com/andrewpucci/dependency-update-advisor/pull/551),
merged 2026-12-14, and the item 3 live replay is
[recorded on #412](https://github.com/andrewpucci/dependency-update-advisor/issues/412#issuecomment-7721106531).
Scoped to
[#412](https://github.com/andrewpucci/dependency-update-advisor/issues/412),
which stays open. On 2026-12-14 the maintainer chose a renderer-only step
first, short labels for citations in finding lines and follow-ups only, and
acceptance by structural checks with one live replay that reports the size
change. A fresh-context review of the first draft the same day found the
label scope, the label definition, and the acceptance checks wanting; this
revision answers it. Effort tier: L. It amends Proposed contract item 1, the
matching mutation in Required verification, and the citation labels in
finding lines and Non-blocking follow-ups. It does not change model text,
the required-record set, `limit:comment.maxBodyCodeUnits`, blocker or queue
text, or any rule in Amendment boundaries.

**Evidence.** Two fresh no-write replays on `main` (`7752b44`), with the
input that item 3 of the Compaction acceptance revision accepts, rendered
the normal comment and named every required record. Sanitized measurements,
in code units. Indented rows are part of the row above them.

| Part of the required body                  | Replay 2 (126 follow-ups) | Replay 3 (139 follow-ups) |
| ------------------------------------------ | ------------------------: | ------------------------: |
| Required body                              |                    62,314 |                    68,835 |
| Decision coverage                          |                    27,090 |                    27,091 |
| &nbsp;&nbsp;Finding lines (71 lines)       |                    23,643 |                    23,643 |
| Non-blocking follow-ups                    |                    33,441 |                    41,203 |
| &nbsp;&nbsp;Model follow-up text           |                    16,291 |                    18,555 |
| &nbsp;&nbsp;Citations after follow-up text |                    10,709 |                    15,639 |

Citations after follow-up text include link labels, URLs, unlinked file labels,
separators, and line ends. Replay 3 also counted links: 197 links, 69 of them
on finding lines and the rest on follow-ups, carry 8,180 code units of rendered
label and 13,157 of URL. Of the 71 finding lines, 63 differ from another only
by a URL; with every citation removed, they fall into four groups whose
repeated sentences come to 7,423 code units. Labels built from titles such as
`${name} ${version} metadata` repeat the package name the line already shows,
and give the only version or side on the line.

Estimates for replay 3: the merge in item 1 saves about 7,400, and the labels
in item 2 about 5,000, bringing it to about 57,000. Replay 2 did not count
links, so its figures are estimated from replay 3: finding lines are
identical, so the merge saves the same, and the labels save about 4,000,
bringing it to about 51,000. Both stay over half the limit (43,690). Model
text and URLs, about 32,000 of replay 3, are unchanged by this revision, so
it cannot close #412 by itself.

1. **Merge findings that differ only by citation.** Findings with identical
   kind, rationale, applicability, and severity render as one line, even
   when their citations differ. Members whose citations are identical are
   listed together, followed by those citations once; a citation that every
   member shares ends the line once. Each member keeps exactly the
   citations it had, including a member with several findings in the same
   group. Findings that differ in any other rendered field stay separate.
   This replaces "identical … rendered citations" in Proposed contract
   item 1, and narrows the Required verification mutation "merging records
   that differ in any rendered field or citation" to findings that differ in
   kind, rationale, applicability, or severity. It retires two tests in
   `src/reporting.test.ts`: "keeps release-metadata findings with differing
   upstream URLs on separate lines", and the citation part of the key in
   "merges findings that share every rendered field into one line each".
   Every other part of Proposed contract item 1 holds.
2. **Short citation labels in finding lines and follow-ups.** There, each
   citation is labeled by its source's kind, with the side where the table
   gives one:

   | Source kind      | Label                                  |
   | ---------------- | -------------------------------------- |
   | `file`           | `base file` or `proposed file`         |
   | `file-list`      | `file list`                            |
   | `comparison`     | `dependency comparison`                |
   | `dependabot`     | `Dependabot description`               |
   | `release`        | `base release` or `proposed release`   |
   | `compare`        | `upstream comparison`                  |
   | `metadata`       | `base metadata` or `proposed metadata` |
   | `install-script` | `install scripts`                      |
   | `publishTime`    | `publication time`                     |
   | `deprecation`    | `deprecation`                          |
   | `trust`          | `trust`                                |
   | `publisher`      | `publisher`                            |
   | `advisory`       | the advisory title, unchanged          |
   | `malware`        | the malware record title, unchanged    |

   A repository-context citation keeps `Repository context:` and its path.
   Reasons not to merge, the Decision queue, and the optional sections keep
   their current labels, so no blocker text changes. URLs, link vetting,
   escaping, and which sources are cited are unchanged. The labels still
   say what each link leads to, as §3.2 and O1's descriptive-link rule ask,
   and context stays labeled apart from upstream evidence, as §2.4 asks.
   Changelog context is a `metadata` source, so it reads as metadata.
   In every section, a line that cites a source with a corrected side puts
   "(old version)" or "(new version)" after each citation of that source, as
   decision 3 of the
   [citation repair amendment](SPEC-mistral-transport.md#citation-repair-amendment)
   says.

3. **Acceptance.** There is no size bar; the checks below fix the structure
   that produces the saving.
   - **Fixture.** A committed fixture shaped from the replay 3 breakdown: as
     many follow-ups as replay 3 had, with a median of about 125 characters,
     and about 70 finding lines on the base revision, most differing from
     another only by a URL. It also contains findings that differ in exactly
     one of kind, rationale, applicability, or severity and have different
     citations; a member with two findings in the same group; a citation shared
     by every member of a group; every source kind in the table that real
     collectors can cite from a finding line or a follow-up, with both sides
     for `file`, `release`, and `metadata`; a repository-context citation; and
     an advisory citation. It names every member with a required record, every
     unresolved unit, and every follow-up. A kind in the table that the fixture
     cannot reach that way has a direct check of its table entry instead; the
     maintainer accepted this on 2026-12-14, after planning found that
     `comparison`, `compare`, `dependabot`, and `file-list` are not cited there
     in the existing scenarios.
   - **Positive checks.** Findings that differ only by citation render as
     one line. Every citation label in finding lines and follow-ups equals
     its table entry. No source title, other than an advisory or malware
     record title, appears in finding lines or follow-ups. Labels in
     Reasons not to merge are unchanged.
   - **Named mutations** fail it: merging findings that differ in kind,
     rationale, applicability, or severity; leaving findings that differ only
     by citation on separate lines; dropping a member's own citation,
     including the second citation of a member with two findings in one
     group; attaching a citation to the wrong member; a generic label such as
     `source` for every citation; a label that keeps the title; one label for
     base and proposed; shortening labels in Reasons not to merge; and
     dropping or changing a URL.
   - **Preserved checks.** The escaping check for hostile source titles
     stays meaningful: it is restated for the sections that still render
     titles and for advisory and malware titles.
   - **Live replay.** One fresh no-write replay on the candidate revision,
     with the same input, renders the normal comment and names every
     required record. Its sanitized breakdown, including the required body,
     is recorded on #412, as item 6 of the Compaction acceptance revision
     describes. It reports the size change; it is not a pass condition,
     because the model's follow-ups vary from run to run, and it does not
     close #412.
4. **What comes next.** Reaching half the limit needs a separate decision
   on model follow-ups within Amendment boundaries: moving them out of the
   required set, bounding their length in M1 validation, or relaxing the
   half-limit target. Rendering repeated URLs once, as Markdown reference
   links, was not measured and is not part of this revision.

Verification for this revision: the item 3 fixture, positive checks, and
named mutations, plus the preserved checks above as item 1 narrows them. On
the implementation revision, run `npm test -- --run`, `npm run check`,
`npm run lint`, `npm run format:check`, and `npm run check:limits`. Then run
`npm run build` and confirm the tree is clean.

### Closure basis revision (#412)

**Status: approved by the maintainer, 2026-12-14,** after the fresh-context
review recorded on its pull request. It changes no code, so it needs no plan.
Scoped to
[#412](https://github.com/andrewpucci/dependency-update-advisor/issues/412).
On 2026-12-14 the maintainer chose to reset the closure target rather than
compact model follow-ups further. This section and its pull request record
that choice, and the comment that closes #412 links to them. Effort tier: L,
because it amends the approved Compaction acceptance revision. It amends, in
that revision, the sentence "It cannot close #412." in item 3 and the #412
closure bullets in item 4; and, in the Link and finding compaction revision,
"and it does not close #412" in item 3 and all of item 4. It changes no code,
no test, no limit, and no rule in Amendment boundaries.

**Why the current terms can't be met.** #412 closes when the required body
on the recorded R1 input, or on that input with fields added under item 3,
is at most half `limit:comment.maxBodyCodeUnits`
(43,690 code units). The 2026-11-21 recording is not available, and item 3
of the Compaction acceptance revision says a fresh run cannot close #412. No
compaction can therefore close it as written.

**Evidence.** Two fresh no-write replays after the link and finding
compaction, with the input that item 3 of the Compaction acceptance revision
accepts, rendered the normal comment and named every required record,
unresolved unit, and follow-up. Sanitized measurements, in code units:

| Measurement                           | Replay 4 (`19b3ade`) | Replay 5 (`89cdadd`) |
| ------------------------------------- | -------------------: | -------------------: |
| Required body                         |               47,671 |               46,735 |
| Unresolved units                      |                   24 |                   24 |
| Follow-ups                            |                   90 |                   93 |
| Model follow-up text                  |               15,266 |               13,717 |
| URLs repeated after their first link  |         not measured |                1,872 |
| Follow-up text repeating another unit |         not measured |                2,819 |

Both are below the 49,429 baseline that #348 reported, and both are over half
the limit. Replay 3, on an earlier revision, had no unresolved units and 139
follow-ups: a unit that resolves usually adds follow-ups, so the two counts
move together. With the link and finding compaction applied, its required body
is estimated at about 55,900: 68,835, less the 9,756 saved on finding lines,
less about 3,200 for labels on its follow-up links, at about 16 code units
each instead of 41. The same input therefore moves a run by several thousand
code units. The levers left within Amendment boundaries are small next to
that: reference-style links for repeated URLs save at most the 1,872 above,
and listing a repeated follow-up once at most 2,819, which also merges
model-authored text. Making follow-ups optional would omit actions, which
Amendment boundaries never allow, and shortening them in M1 validation would
lower the approved `limit:analysis.followupBytes` and fail whole replies.

**What the target protected.** The 2026-11-24 decision on #412 set half the
limit to leave room for a PR about twice R1's size. Two checks now cover that
room without it. Item 1 of the Compaction acceptance revision shows that twice
R1's counts render as the normal comment; its synthetic mix is lighter than
real R1, so it shows counts, not size. For size, a PR whose required body is
over the limit still gets the decision digest, which keeps every unit
visible, with the full review in the step summary, as Proposed contract item
5 says. Half the limit was a margin before that fallback, not a condition
for correct output.

1. **New closure basis.** #412 closes when all of these hold:
   - The twice-R1 fixture (item 1 of the Compaction acceptance revision) is
     merged. It is, in #542.
   - The R1 caller is re-pinned past the derived cap. It is, in #543.
   - A fresh no-write replay on a `main` revision that includes the link and
     finding compaction (#551), with the input item 3 of the
     Compaction acceptance revision accepts, renders the normal comment,
     names every member with a required record, every unresolved unit, and
     every follow-up, and has a required body below the 49,429 baseline. Its
     sanitized breakdown is recorded on #412, as item 6 of that revision
     describes. Replays 4 and 5 above both meet this, and replay 4 is
     already [recorded on #412](https://github.com/andrewpucci/dependency-update-advisor/issues/412#issuecomment-7721106531).

   The required body is measured as before: the required sections without
   the omission notice. One run is enough because the baseline is the size
   #348 accepted for R1 before any compaction, and the condition is that the
   compaction holds on real input, not that every run stays below it. A
   later run above the baseline that still renders the normal comment and
   names every record is reported on #412 and does not reopen it. A run that
   renders the digest or misses a record is a defect, as it already is.

2. **Half the limit is no longer a closure condition.** It stays a reported
   figure in each replay record, not a pass condition, because follow-up
   counts vary from run to run. This replaces the #412 closure bullets in
   item 4 of the Compaction acceptance revision, and item 4 of the Link and
   finding compaction revision. A fresh run may close #412 under item 1, which
   replaces "It cannot close #412." in item 3 of the Compaction acceptance
   revision and "and it does not close #412" in item 3 of the Link and
   finding compaction revision.
3. **Not pursued.** Each needs its own decision:
   - Reference-style links for repeated URLs, and asking for shorter
     follow-ups in the prompt, are within Amendment boundaries.
   - Listing a repeated follow-up once merges model-authored text, and
     shortening follow-ups in M1 validation changes M1 validation and lowers
     the approved `limit:analysis.followupBytes`. Both are Ask first.
   - Optional follow-ups would omit actions, which needs a change to the
     Never rule in Amendment boundaries.

Verification for this revision: `npm run lint:md`, `npm run format:check`,
`npm run check:limits`, and `git diff --check`.

### Amendment boundaries

- **Always:** account for every required decision-bearing record, name every
  affected member, preserve trusted links and escaped output, keep the
  `limit:comment.maxBodyCodeUnits` bound, and leave the no-write and
  publication boundary unchanged.
- **Ask first:** change which records are required, merge or shorten
  model-authored text, change the size limit, the managed-comment identity,
  status semantics, workflow permissions, or M1 validation.
- **Never:** replace named units with a count, or named members with a count
  that has no full list directly below it, omit or shorten a blocker, gap, or
  action, show an unchecked category as checked, expose a raw model response
  or other sensitive input, or treat a comment as completed publication.

### Out of scope

- M1 validation is unchanged. The 21 `reference` rejections, each failing a
  whole batch, need their own issue.
- Evidence availability and reason-to-action mapping are owned by the
  [evidence coverage spec](SPEC-evidence-coverage.md). Upstream, malware, and
  vulnerability evidence was unavailable for 92 of 93 units because research
  stages stopped on their limits and discarded completed work, not because
  checks found nothing.

## Retry Time Amendment

**Status: approved for planning and execution, 2026-11-21, with the
amendment it comes from; implemented for #421 and merged into `main` in
[PR #423](https://github.com/andrewpucci/dependency-update-advisor/pull/423),
2026-11-22.** From A4 of the
[scaled-share function amendment](SPEC-evidence-coverage.md#a4-retry-time-in-the-review)
to the evidence coverage spec. When a gap's action is "Rerun CI later" and
the packet's `retryAfter`, passed to the renderer as
`DecisionBriefInput.retryAfter`, is set, the action reads "Rerun CI after
HH:MM UTC.": 24-hour, zero-padded UTC time, rounded up to the next whole
minute. The text is built from the validated timestamp, not escaped
untrusted text. Every other action, and the rule that a gap with a
non-transient reason never says to rerun CI, is unchanged.

## Boundaries

- **Always:** Put decision and next action first; name incomplete evidence;
  cite vetted upstream claims; keep the reviewed head and date visible.
- **Ask first:** Change the managed-comment identity, add reactions or reviews,
  post additional comments, or make the advisory status a required check.
- **Never:** Present unavailable evidence as verified, hide an unresolved
  decision unit to fit the size limit, reproduce CI status, or render external
  HTML beyond the controlled `<details>` structure.

## Success Criteria

1. The opening lets a maintainer identify the advisory recommendation, next
   action, evidence completeness, and reviewed head without scrolling through
   package detail.
2. Every unresolved decision unit has a specific visible action; every
   `do_not_merge` blocker remains visible even when other evidence is missing.
3. Each package assessment distinguishes vetted upstream evidence from local
   context and identifies any unknown role or evidence status.
4. Lower-priority capabilities never displace a blocker, coverage limit, or
   actionable item, including at the comment-size boundary.
5. The managed comment and current-head execution status cannot make an old
   recommendation appear current after a failed new review.

## Open Questions

None for the comment hierarchy. Exact wording and the future shared renderer
path can be settled during implementation without changing these reader-facing
requirements.
