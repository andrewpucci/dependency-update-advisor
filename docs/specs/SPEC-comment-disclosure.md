# Spec Delta: Progressive Disclosure in the Review Comment

Status: **implemented, 2026-12-28**, for
[#660](https://github.com/andrewpucci/dependency-update-advisor/issues/660).
Approved, with its plan, for implementation, 2026-12-27. The live check is
[#672](https://github.com/andrewpucci/dependency-update-advisor/issues/672); it
could not report aliases replaced, because the no-write runner doesn't count
them. This repository's caller is pinned to a revision that has it
([#673](https://github.com/andrewpucci/dependency-update-advisor/issues/673)).
Module: `shared-review`, with companion changes in `review-config` and
`analysis-providers`, in the [capability map](README.md). Effort tier: L.

The maintainer made three decisions on 2026-12-27:

- Required package lists may sit in collapsed `<details>` when a visible line
  states the gap, the package count, and the action. Blockers and unresolved
  updates are never collapsed.
- The change covers the renderer, the model prompt, and resolving leaked
  aliases. Every model follow-up is kept.
- A `merge_with_followups` assessment may have no follow-ups when an evidence
  gap is its only cause.

The maintainer then approved this spec for planning the same day, and during
planning asked for a caution alert on holds. They approved the plan and the
edits made during planning on 2026-12-27, including those from a fresh-context
review and the lower `limit:packet.excerptCodeUnitsMax` in section 5.

This delta changes the [comment experience](SPEC-comment-experience.md),
[decision brief](SPEC-decision-brief.md) (O1),
[evidence coverage](SPEC-evidence-coverage.md),
[advisory policy](SPEC-advisory-policy.md) (C3), and
[Mistral transport](SPEC-mistral-transport.md) (M1) specs. What it doesn't name
stays as those specs have it. Each is edited with the change that implements its
part.

## Objective

A maintainer who opens a Dependabot PR can answer four questions from the
comment without expanding anything:

1. What does the review recommend, and what do I do next?
2. Which direct dependencies change, and from which version to which?
3. Did the review find anything dangerous?
4. What could it not check?

Everything else stays in the comment, one click away.

## Evidence

Two live comments, read 2026-12-27:
[PR #590](https://github.com/andrewpucci/dependency-update-advisor/pull/590#issuecomment-8058472788)
(one Action) and
[PR #579](https://github.com/andrewpucci/dependency-update-advisor/pull/579#issuecomment-8058564932)
(an npm group; Dependabot lists three updates and
the review counts 132).

| Measurement                                           | PR #590 | PR #579 |
| ----------------------------------------------------- | ------: | ------: |
| Body, in code units                                   |   2,991 |  59,880 |
| Rendered height at a 543 px column, in pixels         |   1,213 |  17,640 |
| `<details>` sections                                  |       0 |       0 |
| Model follow-ups                                      |       1 |     166 |
| Model follow-ups that mention upstream evidence       |       0 |     111 |
| Follow-up lines containing a batch alias (`m0`, `u3`) |       0 |      85 |

A reader given only the comment text, with no repository context, was asked
what to do, what changes, what is dangerous, what was not checked, and which
follow-ups need action. The failures:

- **Versions are missing.** PR #579 shows no version change. Only Package
  assessments has them, and that section was dropped for size. The reader could
  not tell which packages were direct. For PR #590 they could not find the old
  version, because the comment shows only commit SHAs.
- **The next action is arbitrary.** PR #579 names one transitive package, the
  first of many with the same gap.
- **The comment asks for work the review already did.** PR #590 tells the
  maintainer to check the release-age window, but its policy ceiling is `merge`,
  so `recentRelease` had not applied. That model follow-up is the only reason
  the verdict is stricter. The likely cause is in the input: every
  publication-time finding carries fixed steps to check the release-age window,
  even when it has passed. For an Action they are "Review the release and
  configured release-age window." and "Recheck the original ref, selected tag
  and release time.", which the follow-up echoes. Policy records a result only
  when the rule applies or a verified advisory exempts the version, and the
  model is not sent the evaluation time.
- **Statements conflict.** "Non-blocking follow-ups" contains "before merging".
  "Policy: merge" sits under "Merge with follow-ups". Install scripts are
  "checked, none found", then follow-ups ask for them to be reviewed.
- **Internal terms leak.** `m0` names a different package in each batch. The
  reader also could not explain "decision unit", "immutable lockfile path",
  "budget", or "conflict".
- **Copied names are broken.** The renderer puts a zero-width space after `@`,
  so a name copied from the comment includes it. PR #579 has 556 of them.
  Finding a name in the page still works in the one Chromium browser tested.

### What GitHub supports

"Documented" is GitHub's documentation, read 2026-12-27. "Rendered" is the
output of `POST /markdown` in `gfm` mode for synthetic text on the same date.

| Feature                                 | Result                                                                                     | Basis                     |
| --------------------------------------- | ------------------------------------------------------------------------------------------ | ------------------------- |
| `<details>` with `<summary>`            | Collapsed by default; `open` expands it.                                                   | [Documented][collapsed]   |
| Markdown, lists, and tables inside      | Work when a blank line follows `</summary>`. Without it, the Markdown shows as plain text. | Rendered                  |
| Nested `<details>`                      | Works, including inside a list item.                                                       | Rendered; docs are silent |
| Markdown inside `<summary>`             | Not parsed. `**`, backticks, and backslash escapes show literally. Inline HTML works.      | Rendered                  |
| Alerts, such as `> [!WARNING]`          | Work at the top level. Inside `<details>` they become a plain quote.                       | Rendered                  |
| How many alerts                         | Only when crucial, one or two at most, never consecutive.                                  | [Documented][alerts]      |
| Code spans                              | `@name`, `#1`, and a SHA inside a code span produce no mention or link.                    | Rendered                  |
| Email and mobile display of `<details>` | Unknown. Docs are silent, and it was not tested.                                           | —                         |

Collapsing shortens what a reader scrolls. It doesn't shorten the body, so
`limit:comment.maxBodyCodeUnits` still governs what fits.

[collapsed]: https://docs.github.com/en/get-started/writing-on-github/working-with-advanced-formatting/organizing-information-with-collapsed-sections
[alerts]: https://docs.github.com/en/get-started/writing-on-github/getting-started-with-writing-and-formatting-on-github/basic-writing-and-formatting-syntax#alerts

## New behavior

### 1. Three layers

| Layer     | Contents                                                                                                                                                        | Collapsed |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- |
| Decision  | Recommendation, next action, evidence line, reviewed head and date, Reasons not to merge, Decision queue, **What changes**                                      | Never     |
| Summary   | One line per check result, finding group, and evidence gap; every follow-up on a direct update; Use now items                                                   | Never     |
| Reference | Full package lists with their links, transitive updates, follow-ups on transitive updates, Package assessments, Consider later, Not relevant, Unchecked signals | Always    |

1. The split follows the packet's `role`. `direct` and `unknown` are visible.
   `transitive` may be collapsed. No size threshold decides it, so the same
   input always gives the same layout.
2. A blocker or an unresolved update is visible whatever its role.
3. A summary line names its direct and unknown-role packages, counts its
   transitive ones, and states the action. When it counts any, a `<details>`
   directly below lists every package in the group by name. A line with no
   transitive package has no `<details>`. A follow-up on a direct-update group
   is on a direct update, so it is visible and follows this rule.
4. Model follow-ups on transitive updates share one `<details>`, grouped by
   package. The visible line above it gives the follow-up and package counts.
   When the section also lists evidence gaps, the line says that they are listed
   separately (condition added by the maintainer, 2026-12-28).
5. A verified advisory, and a finding whose policy rule sets its unit's ceiling
   below `merge`, names its package on the visible line whatever its role. The
   one exception is `recentRelease`, which section 3 item 5 counts, because a
   large update can hold a hundred fresh transitive versions.

### 2. What changes

1. A required section, **What changes**, follows the opening and any blockers
   and decision queue. It lists every direct and unknown-role change: name,
   old version, new version, and whether it was added or removed.
2. It is part of the required body. It no longer depends on Package
   assessments fitting.
3. An Action shows the release tag for each side that validated evidence proves.
   The proof is that side's mapping source, whose vetted URL ends in
   `/releases/tag/` and the tag; its title can be a release name, so the title
   is never used. Without that proof, a commit SHA is shown short, and any other
   ref, such as `v4`, as written. The renderer never infers a tag.
4. Transitive changes appear in a `<details>` directly below, in the same
   form. The visible text gives the total and the count for each role; an
   unknown role is never counted as direct (maintainer, 2026-12-28).
5. An npm change to a declared range is its own packet record with no resolved
   version. When a direct resolved change has the same name and root and is the
   package's own top-level install, `node_modules/<name>`, the range joins that
   entry, as in "1.11.0 → 1.12.0 (declared ^1.11.0 → ^1.12.0)", and the two
   count once. An install under an npm alias never matches (maintainer,
   2026-12-27). Otherwise the entry shows the old and new declared ranges and
   says they are declared. It never shows "unknown". Other sections also call
   it a declared range (maintainer, 2026-12-28).

### 3. Next action and evidence wording

1. The order that selects the next action is unchanged. When an evidence gap is
   selected, the action covers the whole group with the same category, status,
   reasons, and answered case. It names the group's direct packages, counts its
   transitive ones, and points to the section that lists them. In the digest it
   always gives the count and points to the step summary, so a long list of
   names can't push the digest over its limit. When a model follow-up is
   selected, the action starts with its package's name, or its group's names and
   count, and the digest again gives the count (maintainer, 2026-12-28). A
   hold's action starts with the package of the first listed reason and counts
   the other reasons; the digest gives only the number of reasons (maintainer,
   2026-12-28). When only answered lookups or follow-ups remain, the action puts
   the instruction first and leaves the gap's status and reasons to the
   follow-ups section. An answered lookup's action opens with "You can merge"
   when the required evidence is complete and no finding's policy rule asks for
   follow-ups. Otherwise it opens with the instruction alone. A model
   follow-up's action always opens with "Follow up on", because the model may
   ask for something before merging (maintainer, 2026-12-28).
2. Fixed renderer text uses plain words. "Update" replaces "decision unit"
   where each unit is one update; a direct-update group says it was assessed
   together. Each evidence reason has a fixed phrase, such as "hit a review
   limit" for `budget`. The raw reason stays in the collapsed list. An
   informational finding also uses plain words: it says what the review can't
   see or couldn't establish, not how it works (maintainer, 2026-12-28).
3. `available` upstream evidence with no finding reads "release evidence read",
   not "none found", which suggests that no release exists.
4. Policy records one release-age result for each proposed version with a
   verified publication time: passed, inside the window, or exempt. The rule and
   its verdicts don't change. The model input and the renderer both use that
   result, so neither recalculates it. A publication-time finding's
   remediation and validation steps reach the model only for a version inside
   the window, or when the finding also reports a deprecation.
5. The comment groups release ages by result, one line each, under the rules in
   section 1. A direct package's line gives its publication date. A passed
   release reads "older than the 1-day minimum", because "past the window"
   sounds like a failure (maintainer, 2026-12-28).
6. When the model's verdict is stricter than the policy ceiling, a visible line
   in Non-blocking follow-ups says so and that the follow-ups are the reason. It
   names direct packages and counts transitive ones. Package assessments repeats
   it, but that section is collapsed and can be omitted.

### 4. Formatting rules

1. Every `<details>` has a blank line after `</summary>` and before
   `</details>`. One section builder opens and closes it, so omission can't
   leave a tag unbalanced.
2. `<summary>` holds only renderer-owned words and counts. Package names,
   versions, and model text never go there, because Markdown escapes don't work
   in it.
3. The summary says what is inside, for example "All 119 packages with no
   reviewed notes". "Details" or "More" alone is not allowed.
4. Sections are at most one level deep. No section uses `open`.
5. Package names render as code spans without zero-width characters. A name that
   contains a backtick, `<`, `>`, `&`, a line break, or a control character, or
   that starts or ends with a space, uses today's escaped text. Comment
   ownership is read from the raw body, so a code span alone doesn't make `<!--`
   safe. All other external text keeps today's escaping.
6. The head link shows a short SHA; the marker keeps the full one. The visible
   date is to the minute, in UTC.
7. A `do_not_merge` recommendation opens with one `> [!CAUTION]` alert that
   holds the recommendation and next action. A blank line follows it; without
   one, GitHub pulls the next line into the alert. It is at the top level,
   because alerts don't render inside `<details>`. No other outcome uses an
   alert, and a comment never has two. The digest's opening follows the same
   rule.
8. No tables, emoji, or other decoration. Lists fit a narrow screen better than
   tables.

### 5. Model text

1. **Prompt.** The fixed system message gains this paragraph, word for word:

   ```text
   In prose, name packages, never aliases. Do not use a followup to restate a supplied evidence gap or ask for it to be completed; the comment reports it. Do not ask for a check whose result is supplied. A releaseAges result of passed or exempt needs no followup; for inside, when the verdict is merge_with_followups, give the time the window ends and ask for a re-run then. Do not make a non-blocking followup a condition of merging. Give an action for this repository's maintainer, not a package owner.
   ```

   It replaces "Only merge_with_followups has followups and it requires at least
   one." with:

   ```text
   Only merge_with_followups has followups. It requires at least one, unless incompleteEvidence is the only rule setting the unit's merge_with_followups ceiling; then followups may be empty.
   ```

   A version inside the window still gets the follow-up that C3 rule 5 requires,
   so a unit held only by `recentRelease` has a follow-up it can give.

   These edits add 620 bytes to the fixed request. By the register's formulas,
   `limit:packet.excerptCodeUnitsMax`, the most a consumer can set for
   `limits.coverage.excerptCodeUnits`, falls by three code units. A config
   within three of today's maximum would be refused. No default changes.
   Lowering that maximum is an Ask first change, which the maintainer approved
   on 2026-12-27.

   The maintainer narrowed two sentences the same day, after the review of the
   first wording. A hold that a coverage gap causes needs remediation steps, so
   the gap sentence covers followups only. A relaxed `recentRelease` leaves a
   `merge` verdict, which can't have a followup, so the re-run sentence names
   the verdict it applies to.

   On 2026-12-29 the maintainer approved replacing the last sentence, which
   asked for an action "in the repository or upstream". On a live review, the
   model told the maintainer to change npm publishing settings and rotate
   credentials for packages they don't own. The new sentence is
   the same length, so no limit moves.

2. **Alias resolution.** After a reply passes validation, a whole-token unit or
   member alias from that batch's snapshot is replaced in prose with its
   package name. Aliases count in base 36, so some are words: `me`, `ms`, `my`,
   `up`, and `us`. Only an alias with a digit after its letter is replaced; an
   all-letter one stays as written. Each field is scanned once, so an inserted
   name is never scanned again. A name shared by several updates in the batch
   gets its ecosystem, root or workflow location, and version, or "declared
   range" when it has none (maintainer, 2026-12-28). A token that is
   also a package's name in the batch stays as written, as does a dash range
   such as `m0–m3`, since two names would hide the updates between them. A
   direct-update group becomes "the group for" its direct package. This uses
   only the snapshot the reply belongs to, as [ADR
   0005](../adr/0005-batch-local-analysis-aliases.md) requires. Source,
   finding, hold, and context aliases are not replaced, because tokens such as
   `s3` are ordinary words. A leaked alias never rejects a reply.
3. Byte limits apply to the reply as received and to the replaced text, so
   replacement never makes a field exceed its limit. When names would, a
   single-update unit's own aliases become "it", which is no longer than any
   alias. Every other alias stays as written, since "it" could name the wrong
   package. The renderer escapes the replaced text like any
   other model text.
4. **Gap-only follow-ups.** M1 accepts a `merge_with_followups` assessment with
   an empty follow-up list only when `incompleteEvidence` is the only rule that
   sets the unit's `merge_with_followups` ceiling. The gap line already gives
   that unit's action. Every other `merge_with_followups` assessment still
   needs a follow-up, including one stricter than its ceiling. The prompt
   states this rule.
5. No other model text is merged, dropped, shortened, or reordered.

A model may not follow the prompt. Collapsing transitive follow-ups limits the
effect, and nothing deterministic depends on the model complying.

### 6. Size and fallback

The omission order, digest, step summary, and `size` failure are unchanged. The
omission notice names the omitted sections. Unchecked signals names the kinds
of signal, such as license or publisher, in its summary and in that notice
(maintainer, 2026-12-28). Collapsed required content is still
required, so it is never omitted to fit.

What changes and the added tags make the required body larger. The R1-shaped and
twice-R1 fixtures in the comment experience spec must still render as the normal
comment, not the digest. If they can't, the plan stops and reports it.

### Example

Synthetic, for a PR with two direct updates. Metadata lines are omitted.

```markdown
# Dependabot review: example/repo PR 12

**Recommendation:** Merge with follow-ups.
**Next action:** You can merge. Then read the release notes for `build-tool`:
this review matched none to the version it checked, or to those of 40 transitive
updates. See Non-blocking follow-ups.
Required evidence: Lookups finished, but 41 packages have no reviewed notes.

Reviewed head: [1a2b3c4](https://github.com/example/repo/commit/…)
Generated: 2026-12-27 18:48 UTC

## What changes

42 updates: 2 direct, 40 transitive.

- `build-tool`: 1.11.0 → 1.12.0
- `@example/types`: 26.6.11 → 26.6.12

<details>
<summary>All 40 transitive updates</summary>

- `@example/binding-linux-x64`: 1.11.0 → 1.12.0
- …

</details>

## Decision coverage

- Vulnerabilities, malware, and install scripts: checked, none found for
  `build-tool`, `@example/types`, and 40 transitive packages.

<details>
<summary>All 42 packages checked</summary>

- …

</details>

## Non-blocking follow-ups

- `build-tool` and 40 transitive packages: This review matched no release
  notes to the version it checked, under the tag names it tries. The project may
  still have some. Read each project's own notes.
```

The example leaves out the last `<details>` for length. The plan settles the
exact wording.

## Rules this replaces

| Rule                                                                           | Change                                                                                                                                                               |
| ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Comment experience §2.1 and O1 requirement 3, section order                    | Add What changes after the Decision queue.                                                                                                                           |
| Comment experience §2.4–2.5 and O1 requirement 5                               | Package assessments and Consider later are collapsed, as Not relevant already is.                                                                                    |
| Comment experience §4.1                                                        | The visible head may be a short SHA.                                                                                                                                 |
| Comment experience §3.1, "decorative color"                                    | The rule keeps meaning from depending on color. A caution alert also has an icon and the word "Caution", so it is allowed for a hold (maintainer, 2026-12-27).       |
| Capacity amendment items 1 and 3; "never replace named members … with a count" | A count may stand in the visible line only when the full list is directly below it. A count alone is still forbidden, and so is "and N others" for unresolved units. |
| O1 requirement 4 and answered release lookup amendment rule 7                  | A gap's visible line may count transitive packages under the same condition.                                                                                         |
| Capacity amendment item 4 and "model text is unchanged"                        | One exception: alias resolution.                                                                                                                                     |
| Evidence coverage §4, reader-facing states and actions                         | Plain phrases for reasons, and "release evidence read" for upstream. States and actions keep their meaning.                                                          |
| M1 fixed request size, and `limit:packet.excerptCodeUnitsMax`                  | The longer prompt lowers this maximum by three code units. Approved 2026-12-27.                                                                                      |
| C3 rule traces                                                                 | Record the release-age result even when `recentRelease` does not apply.                                                                                              |
| M1 item 6 of Identity, references, and policy                                  | A gap-only `merge_with_followups` may have an empty follow-up list.                                                                                                  |
| M1 fixed system message                                                        | Add the prose rules. References still use aliases.                                                                                                                   |

The policy guide's meaning for `merge with followups` also changes: the comment
may name an evidence gap instead of a follow-up.

The plan must list the existing tests that assert the old forms and change each
one on purpose.

## Success criteria

Each is a renderer or validator assertion unless it says otherwise.

1. Before the first `<details>`, the body has the recommendation, next action,
   evidence line, reviewed head, every blocker, every unresolved update, and
   every direct change with its versions, declared ranges, or whether it was
   added or removed. This is for the normal comment, not the digest.
2. Every required package, link, gap, finding, and follow-up in today's body is
   still in the new one.
3. Every count of transitive packages in a section has a `<details>` in that
   section naming each of them, and the numbers match. A count in the opening
   points to such a section.
4. No prose contains a unit or member alias from its own batch, apart from
   all-letter aliases and the over-limit case in section 5. Ordinary tokens such
   as `s3`, `ms`, and `up`, and versions or package names that contain an alias,
   are unchanged.
5. `<details>` tags balance on the normal, omission, and digest paths, for
   hostile names and model text that contain `</details>` or `<summary>`.
6. The next action for a gap names every direct package in its group and counts
   the transitive ones, except in the digest, which gives the total. The largest
   digest still fits with the caution alert.
7. A package name the renderer writes in a code span has no zero-width
   character. GitHub's rendered HTML has no mention, issue link, or unvetted
   `href`.
8. The omission notice names what was omitted. Size limits and the digest
   behave as before, and the R1-shaped and twice-R1 fixtures still render the
   normal comment within `limit:comment.maxBodyCodeUnits`.
9. For versions inside, at, and after the window, and an exempt one, the model
   input and the comment give the same release-age result as policy.
10. An empty follow-up list passes validation for a gap-only unit, whose gap
    action is visible in the comment. It fails when another rule also sets the
    ceiling, and when the ceiling is `merge`.
11. A `do_not_merge` comment has exactly one alert, at the top level, holding
    the recommendation and next action. Every other outcome has none, and
    external text can't start one.

## Testing strategy

- **Fixtures.** Add a synthetic one shaped like PR #579: a few direct and more
  than one hundred transitive updates, with additions, removals, repeated gaps,
  and follow-ups that contain aliases. Add one shaped like PR #590. Neither
  copies a live payload.
- **Named mutations** that must fail: collapsing a blocker or an unresolved
  update; a count without its list; dropping one member from a list; treating
  `unknown` as `transitive`; dropping What changes when assessments are
  omitted; a package name in `<summary>`; no blank line after `</summary>`;
  an alert on another outcome or inside `<details>`; resolving an alias from
  another batch; replacing `s3`, `ms`, or `up`; no blank line after the alert;
  listing a declared range as a second update; taking a tag from a source title;
  and naming only the
  first package in the next action.
- **GitHub rendering.** Run the hostile and PR #579-shaped fixtures through
  `POST /markdown` in `gfm` mode with repository context.
- **Human check.** Preview both fixtures in desktop and narrow layouts. Repeat
  the cold-reader test: a fresh reader answers the four Objective questions from
  the visible text alone.
- **Live check.** One no-write replay reports the visible size, total size,
  aliases replaced, and follow-ups that restate a gap. Follow-up counts vary
  between runs, so they are reported, not gated.

On the implementation revision:

```sh
npm test -- --run
npm run check
npm run lint
npm run format:check
npm run check:limits
npm run build
```

The tree must be clean after the build. For this draft, run `npm run lint:md`,
`npm run format:check`, and `git diff --check`.

## Project structure and style

`src/reporting.ts` holds layout and wording. `src/analysis/projection.ts` holds
the prompt, and `src/analysis/validation.ts` resolves aliases. `src/policy.ts`
records the release-age result. Tests sit beside each. The committed action
bundle is rebuilt. There is no new dependency.

Build each collapsed section in one place, for example:

```ts
/** `summary` is renderer-owned text: Markdown escapes do not work inside <summary>. */
function collapsed(summary: string, lines: readonly string[]): string[] {
  return ['', '<details>', `<summary>${summary}</summary>`, '', ...lines, '', '</details>'];
}
```

## Boundaries

- **Always:** keep blockers, unresolved updates, and each evidence gap's
  action visible; keep
  every required name in the comment; escape external text.
- **Ask first:** drop or merge model follow-ups, change a size limit or a
  verdict rule, or loosen validation beyond the gap-only rule.
- **Never:** hide a gap behind a label that doesn't state it, put external text
  in `<summary>`, or resolve an alias outside its own batch.

## Out of scope (deferred)

- **Dropping follow-ups that restate a gap.** The maintainer chose to keep all
  of them. Reconsider after the live check.
- **Links for repository-file citations.** "base file" and "proposed file" have
  no destination today. Linking them needs its own privacy review.
- **Reference-style links** to shorten repeated URLs.
- **Changing the step summary** or splitting a review across comments.

## Open questions

None.
