# Spec Delta: One Review Diagnostics Record

Status: implemented 2026-12-27 in
[#641](https://github.com/andrewpucci/dependency-update-advisor/issues/641) to
[#647](https://github.com/andrewpucci/dependency-update-advisor/issues/647).
The user approved this spec that day, after a fresh-context review whose
findings are applied here, then the plan and its execution. The approval covers
the changes to approved W2 text under
[Supersedes When Implemented](#supersedes-when-implemented), which landed with
the code. Supporting contract for `shared-review`, scoped to
[#343](https://github.com/andrewpucci/dependency-update-advisor/issues/343).
On 2026-12-27 the user chose this scope (one record, with the trace kept) over
dropping the trace's copy and over closing the issue. Effort tier: L (crosses
`assessment`, `pipeline`, `handoff`, and `exit`, and amends approved text).

## Objective

Carry a review's diagnostics (why it failed, and how its model calls went) as
one typed record from assessment to the printed line and the trace. A
maintainer who adds a new kind of reason, such as one for a stage that has none,
then defines it and produces it, without also threading a new optional field
through every layer between.

This is a behavior-preserving refactor. No outcome, status, comment, exit code,
printed line, or reported fact changes.

## Behavior Before This Change

[W2 Diagnostic Amendments 1, 2, 4, and 5](SPEC-review-orchestration.md#diagnostic-amendment-fixed-internal-failure-stages)
define what is reported. The code carried it as separate fields:

| Fact                     | On the assessment result | On the pipeline outcome   | On the pipeline result    | On the trace              |
| ------------------------ | ------------------------ | ------------------------- | ------------------------- | ------------------------- |
| Freshness detail         | not carried              | `freshness`               | `detail`                  | `detail`                  |
| Model-unavailable reason | `reason`                 | `modelUnavailableReason`  | `modelUnavailableReason`  | `modelUnavailableReason`  |
| Assessment reason        | `reason`                 | `assessmentFailureReason` | `assessmentFailureReason` | `assessmentFailureReason` |
| Analysis timing          | `analysisTiming`         | `analysisTiming`          | `analysisTiming`          | `analysisTiming`          |

The issue was filed on 2026-11-16. Just before this change, the code
showed:

- **The printer had moved.** The live line is built in `src/exit.ts` from the
  pipeline result
  ([G1 requirement 14](SPEC-review-publication.md#requirements)), not in
  `src/startup.ts`. No production code reads the trace.
- **Adding a new kind of reason was still expensive.** The assessment reason
  ([#339](https://github.com/andrewpucci/dependency-update-advisor/issues/339))
  needed new fields and `never` markers in the pipeline's types, a branch in
  its hand-off, and a rule in the sink.
- **Other additions were already cheap.** The call outcomes (#620) and retry
  count (#623) did not touch `src/pipeline.ts`, because `analysisTiming`
  already traveled as one object. A new literal in an existing reason list
  touched only that list and its producer. This refactor claims no saving for
  either.

## New Behavior

1. **One record.** A new module, `src/diagnostics.ts`, defines a record with
   two optional parts: `detail`, the fixed reason, and `analysisTiming`, whose
   name and shape do not change. The record holds nothing else.
2. **Closed, tagged details.** `detail` is a discriminated union tagged by its
   `owner`: `model-unavailable`, `assessment`, or `freshness`. Each owner maps
   to its own existing closed vocabulary. It is not a string-keyed map, and no
   vocabulary gains, loses, or renames a literal.
3. **Required where required today.** `src/diagnostics.ts` defines once which
   outcome or stage each owner belongs to, and the types below derive their
   requirements from it. These do not type-check:
   - a `model-unavailable` assessment result, review result, pipeline outcome,
     pipeline result, or trace without its reason;
   - an `internal-failure` assessment result or review result without its
     reason;
   - a `complete` or `incomplete-evidence` assessment result without
     `analysisTiming`;
   - an `assessment`-stage pipeline outcome or trace without its reason;
   - a `freshness`-stage pipeline outcome without its detail; and
   - any assessment result, review result, pipeline outcome, pipeline result, or
     trace with a detail that cannot belong to it.

   Two details stay optional, as today: on a `freshness` trace, and on an
   `internal-failure` pipeline result, whose type does not name its stage. The
   last rule is stricter than today in one way: today's types let a pipeline
   result of any outcome carry a freshness detail, though only a `freshness`
   failure ever does.

4. **The record sits beside the handoff.** `AssessmentResult`, `ReviewResult`,
   the pipeline's outcome, its handed-off result, and `RehearsalTrace` each
   carry it as `diagnostics`, omitted when it would be empty. It is never on
   `ReviewHandoff`, the status, or the comment. `ReviewHandoff.stage` remains
   the only source of the stage; the owner tag says which outcome or stage a
   detail belongs to and never supplies the printed stage.
5. **The record belongs to its outcome.** An outcome that replaces another
   brings its own record. A final freshness check or snapshot re-check that
   discards a finished assessment therefore still drops that assessment's
   reason and timing, and timing is still never recorded beside a freshness
   detail. The pipeline ensures this, as today; the sink does not check it.
6. **The pipeline passes it through.** `src/pipeline.ts` creates a detail only
   where it decides one: a freshness failure, a missing key, and an exception
   that escapes assessment. Everywhere else it passes the record on without
   reading or building a detail. It may still narrow on the outcome kind or
   stage.
7. **One sink argument, same rules.** `RehearsalSink.record` takes the handoff
   and the record. The sink still copies known fields into frozen objects, so
   no other property reaches the trace. The sink's rules differ by owner today,
   and each is kept:

   | Input to the sink                                         | Result                                    |
   | --------------------------------------------------------- | ----------------------------------------- |
   | `model-unavailable` handoff, reason outside the list      | Recorded with reason `unknown`            |
   | `model-unavailable` handoff, no detail or another owner's | Refused                                   |
   | `assessment` stage, reason outside the list               | Refused                                   |
   | `assessment` stage, no detail or another owner's          | Refused                                   |
   | Assessment detail on any other stage or outcome           | Refused                                   |
   | `freshness` stage, no detail                              | Recorded without a detail                 |
   | `freshness` stage, `field` or `reason` outside its list   | Recorded as given                         |
   | Model or freshness detail where it does not belong        | Recorded without it, unless refused above |
   | Malformed timing                                          | Recorded without timing                   |
   | Timing with a call outcome outside the list               | Recorded with that outcome as `unknown`   |

8. **One text function.** One exhaustive function in `src/diagnostics.ts` turns
   a detail into its text, such as `render-size` or `run budget`. `src/exit.ts`
   uses it for the printed line and `scripts/review-no-write/core.ts` uses it
   for the report's `reasons`, whose order and text do not change. Durations
   are still clamped only when printed.
9. **Other consumers keep their output.** The no-write report's `analysis`
   value and `scripts/measure-heap/measure.ts`'s `reason` and `calls` values
   keep their keys and values. That script tests for a `reason` property by
   name, so the type checker would not notice if it began to print `null`.

### Left out of the record

The obsolete `cause`, `finalCheckError`, `preConfig`, and `failedAt` stay where
they are, because they decide exit codes or writes. `gaps` and
`droppedOptional` stay on the handoff, because they describe evidence.

## Code Style

The owner map is the one place that ties a detail to its shape:

```ts
export type DiagnosticDetails = Readonly<{
  'model-unavailable': Readonly<{ reason: ModelUnavailableReason }>;
  assessment: Readonly<{ reason: AssessmentFailureReason }>;
  freshness: FreshnessDetail;
}>;
export type DetailOwner = keyof DiagnosticDetails;
export type DiagnosticDetail<O extends DetailOwner = DetailOwner> = {
  [K in O]: Readonly<{ owner: K }> & DiagnosticDetails[K];
}[O];
```

Each owner's sink rule and text are chosen by an exhaustive `switch` or a
record keyed by `DetailOwner`, so a new owner without them does not type-check.

## Project Structure

```text
src/diagnostics.ts      -> new: the record, owner map, sink rules, copying, detail text
src/diagnostics.test.ts -> new: sink rules, copying, text, and type checks
src/review.ts           -> unchanged home of the closed vocabularies
src/assessment.ts       -> produces the record
src/pipeline.ts         -> passes the record on
src/handoff.ts          -> the sink and trace, applying those rules
src/exit.ts             -> the only builder of the printed line
```

`scripts/review-no-write/core.ts` and `scripts/measure-heap/measure.ts` read
the record. The committed action bundle is rebuilt.

## Commands

```sh
npm ci
npm test -- --run src/diagnostics.test.ts src/assessment.test.ts src/pipeline.test.ts src/handoff.test.ts src/exit.test.ts
npm test -- --run src/startup.test.ts src/live.test.ts tests/action-startup.test.ts tests/review-no-write
npm run lint
npm run check:limits
npm run format:check
npm run check
npm test -- --run
npm run build
npm run complexity -- --base origin/main
git diff --check
```

## Testing Strategy

The issue names the existing line and trace checks as the proof of
preservation. They cannot all stay untouched, because several build or read the
fields this spec replaces. The proof is split so that a changed expectation
cannot pass as a shape edit:

- **Expected output is frozen.** Every expected printed line, exit code,
  report `reasons` list, and report `analysis` value stays byte-identical in
  `src/exit.test.ts`, `src/startup.test.ts`, `src/live.test.ts`,
  `tests/action-startup.test.ts`, and `tests/review-no-write/`.
  `src/live.test.ts` and `tests/action-startup.test.ts` run the real path and
  need no edit.
- **Shape edits are allowed** only where a test builds or reads a replaced
  field: `src/assessment.test.ts`, `src/pipeline.test.ts`,
  `src/handoff.test.ts`, `src/exit.test.ts`, and `src/startup.test.ts`. Each
  edit moves the same literal to its new place. No case is removed, and an
  absence check still proves absence at the new place. In
  `tests/review-no-write/run.test.ts`, only a check added under the next bullet
  may need such an edit, because its harness adds fields to the pipeline result.
- **Gaps are filled first.** Any row of the sink table, or any `reasons` label
  in the no-write report, without a check gets one that passes on the prior
  code before the refactor starts. So does the heap measurement's `reason` for
  a failed result: `src/units.heap.test.ts` reads it, but also passes on an
  `incomplete-evidence` result that has none. So does the snapshot re-check: the
  existing case ends `not-eligible`, so nothing is recorded that could show a
  leak. The new case stays owned, ends `internal-failure at snapshot` after a
  finished assessment, and carries neither reason nor timing on the result or
  the trace.
- **Types are tested.** `@ts-expect-error` cases, which `npm run check` covers,
  prove each clause of item 3.

Named mutations that must each fail a check:

- making the reason optional on any type item 3 lists;
- leaving the heap measurement's test for a top-level `reason` in place;
- recording an unlisted assessment reason, or refusing an unlisted model reason;
- refusing a stray model reason, or recording a stray assessment reason;
- narrowing or refusing a freshness value outside its list;
- copying the record whole into the trace;
- keeping the reason or timing after the final freshness check or the snapshot
  re-check replaces the outcome;
- adding the record to `ReviewHandoff`;
- dropping timing on `complete`;
- printing an unclamped duration; and
- reordering or dropping a label in the no-write report's `reasons`.

## Success Criteria

1. The frozen expectations above are unchanged in the diff, and every command
   passes on the implementation revision.
2. `modelUnavailableReason` and `assessmentFailureReason` no longer exist as
   field names in `src/` or `scripts/`, and no type lists them as `never`.
3. A trial change, recorded in the PR and not merged, adds a new owner: a fixed
   reason for the `packet` stage, printed and kept on the trace. Outside tests
   it edits only `src/review.ts` (the list), `src/diagnostics.ts` (the owner,
   its sink rule, and its text), and the places in `src/pipeline.ts` that
   produce a `packet` failure. It edits none of the pipeline's types or its
   hand-off code, and nothing in `src/handoff.ts`, `src/exit.ts`, or
   `scripts/`.
4. The complexity report shows no new or worsened function above its threshold.
5. Each named mutation fails a check, confirmed by a fresh-context reviewer or
   the user.

## Supersedes When Implemented

These approved texts change with the code, not before it. Every other clause of
the amendments stands, including the redaction rules and closed lists.

- [W2 Diagnostic Amendment 2](SPEC-review-orchestration.md#diagnostic-amendment-2-freshness-time-allowance-and-stage-detail)
  item 5: the detail reaches the sink in the record, not as an optional second
  argument of its own.
- [W2 Diagnostic Amendment 4](SPEC-review-orchestration.md#diagnostic-amendment-4-fixed-model-unavailable-reason)
  item 3: the trace holds the reason in the record, not on a
  `modelUnavailableReason` field, and the argument is no longer a union of
  bare details.
- [W2 Diagnostic Amendment 5](SPEC-review-orchestration.md#diagnostic-amendment-5-assessment-failure-reason-and-analysis-timing)
  item 3: the field name `assessmentFailureReason` and the separate
  `analysisTiming` argument give way to the record. Its narrowing, refusal, and
  omission rules are the table above, and its rule that timing is never recorded
  beside a freshness detail stands (item 5). The Amendment 5 check that names
  `assessmentFailureReason` in the sink reads the record instead.

## Boundaries

W2's boundaries apply. In addition:

- **Always:** keep every printed line byte-identical, keep the sink's rules per
  owner, and choose every value in trusted code from a closed list.
- **Ask first:** change an expected output, unify the sink's rules, add or
  rename a reason, or move a field from "Left out of the record" into it.
- **Never:** put the record on the handoff, status, or comment; accept an open
  key or free text; or remove a test case to make the refactor pass.

## Out of Scope (Deferred)

- **Dropping the trace's copy, or the sink from the live path.** Only tests
  read the trace. The user kept it on 2026-12-27.
- **Narrowing the freshness `field` and `reason` in the sink.** The sink copies
  them without checking them against their closed lists, unlike the other
  reasons. Checking them would change behavior.
- **Keeping timing when a freshness failure replaces the outcome.** Amendment 5
  item 6 already defers it.

## Open Questions

None.
