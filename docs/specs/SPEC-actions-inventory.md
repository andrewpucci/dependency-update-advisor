# Spec: X1 GitHub Actions Reference Inventory

Status: X1 #16 and #142–#149 implemented and merged into `main` in
[PR #150](https://github.com/andrewpucci/dependency-update-advisor/pull/150).
Approved for execution, 2026-11-01. Supporting contract for `actions-evidence`
in [the capability map](README.md), scoped to
[issue #16: X1](https://github.com/andrewpucci/dependency-update-advisor/issues/16).
Approval: the user invoked `as-plan` on the reviewed, revised specification on
2026-11-01, explicitly requesting sub-issues and project mapping. This approves
the specification for planning; plan and execution approval remain separate.
This refines the inventory slice of
[Actions evidence](SPEC-actions-evidence.md); it adds no module, dependency
direction, or packet-schema amendment.

Limit citation amendment (L10,
[#382](https://github.com/andrewpucci/dependency-update-advisor/issues/382)):
the user approved this spec's change on 2026-11-26. It cites register
entries as `limit:<id>` instead of stating their values, with no value
change.

Amendment approved 2026-11-01:

- An unsupported reference anywhere in a selected workflow, including an
  unchanged Docker or dynamic reference, prevents complete Actions coverage.
- A comparison record for a selected workflow side that was never read, because
  of the workflow limit or a failed read, keeps that read reason instead of a
  `conflict` gap.

## Objective and Scope

Give maintainers an immutable, occurrence-level inventory of external Actions
and reusable-workflow references changed by a Dependabot PR. Preserve exact
refs and workflow locations even when GitHub's dependency comparison omits an
action. Keep an Actions gap visible in a mixed npm/Actions/uv review.

X1 owns workflow selection, bounded YAML parsing, before/after occurrence
reconciliation, provenance, and Actions inventory coverage. It consumes
[D1](SPEC-github-read.md) and produces inputs for
[T4](SPEC-review-packet.md). Upstream releases, advisory applicability,
malware research, model assessment, rendering, workflow orchestration,
publication, adoption, and parity/cutover remain downstream gates. Complete
inventory does not establish complete research or a successful review.

## Inputs and Immutable Reads

1. Accept a runtime-validated T1 binding, a D1 read session for that binding,
   and explicit trusted parsing/retention limits. Reject invalid identities
   or limits before dependent work. No configuration or PR text may exclude
   a changed workflow in the supported directory.
2. Use D1's `discoverFiles()`, `readFile({ side, path })`, and
   `readComparison()`; do not introduce another GitHub client. Validate result
   repository/revision identities against the binding. An obsolete attempt
   returns no usable inventory and must not be retargeted.
3. Select immediate `.github/workflows/*.yml` and `*.yaml` files from both
   current and previous changed paths. Include additions, removals, renames,
   and moves into or out of that directory. For a rename within it, read the
   previous path at base and current path at head. A move across the
   directory boundary reads only its workflow side; T4 accepts only immediate
   workflow paths, so its occurrences are additions or removals with the
   outside side `null`. Preserve each side's repository, commit SHA, workflow
   path, and resolved blob identity in the collector handoff. Map file
   citations to T4's existing provenance shape.
4. Dependabot's Actions updater can also edit `action.yml` or `action.yaml`
   files, such as a root action or composite actions under `.github/actions/`.
   X1 does not inventory them. A changed path with either basename on either
   side is an `unsupported` Actions gap that prevents `complete` and
   `not_applicable`; do not read or traverse it.
5. Read complete immutable files, never reconstruct YAML from patch text.
   D1's affirmative absence and established add/remove path semantics can
   establish a missing side. A generic 404, failed read, unsupported object,
   or malformed workflow cannot prove that a reference was added or removed.
6. Preserve incomplete discovery, including base/merge-base divergence,
   pagination failure, and budgets. Readable known files do not prove that
   every changed workflow was found. Completed discovery with no changed
   workflow or action-definition paths can support `not_applicable`; empty
   comparison data cannot.
7. Prefer inventory reads before optional comparison corroboration. Respect
   D1's sequential dispatch, cancellation, and cumulative budgets. No retries,
   alternate credentials, checkout, or full-tree fallback are added by X1.

## YAML and Reference Contract

Parse untrusted UTF-8 YAML without executing expressions, tags, actions, or
consumer code. Validate the structure used for `jobs`, job mappings, `steps`,
and `uses`. A workflow is one YAML document with string mapping keys; duplicate
keys, invalid UTF-8, malformed YAML, and incompatible used-field shapes remain
explicit gaps. Do not coerce a non-string `uses` value into a reference or let
YAML boolean coercion reinterpret the ordinary `on` key.

Approved v1 construct support includes finite YAML anchors and aliases.
[GitHub documents aliases of whole jobs](https://docs.github.com/en/actions/reference/workflows-and-actions/reusing-workflow-configurations),
so inventory each effective occurrence at its consuming job/step location.
Bound aliases and expansion before materializing or walking the expanded
graph. Cyclic aliases, unsupported custom tags, merge keys, or constructs the
chosen reader cannot interpret safely leave explicit incomplete coverage;
never silently skip an alias containing `uses` and claim completeness.
This construct support is included in the planning approval above.

The approved plan selects exact runtime `yaml@2.9.1`, with bounded CST
inspection before composition and bounded effective AST traversal. No regex
YAML reader or unrestricted JS conversion is used. Reject unsupported input
explicitly when the reader cannot enforce a required bound.

Require positive safe-integer caller limits for file bytes, workflow count,
parsed nodes/entries, nesting depth, alias expansion, occurrences, and retained
result bytes. Check byte bounds before decoding/parsing and structural bounds
before unbounded traversal or expansion. Limit exhaustion retains only
bounded, attributable evidence with `budget`; it never silently trims a
complete inventory. D1's network budgets and T4's combined
`limit:packet.changes` change ceiling remain independent and unchanged.

Amended (L11, exit decision D6(a); approved by the maintainer on 2026-11-28,
[#383](https://github.com/andrewpucci/dependency-update-advisor/issues/383)):
the workflow count is `limit:w2.actions.maxWorkflows`, an adopter setting
whose hard maximum `limit:w2.actions.maxWorkflowsMax` is the workflows the
session request share can read on base and head. D1 reuses commits and trees
by SHA within the session, so each workflow after the first costs one blob
read a side. A run that also reads lockfiles shares those requests and reports
`budget` for workflows it could not read.

Amended (L11, exit decision D8(a); approved by the maintainer on 2026-11-28,
[#383](https://github.com/andrewpucci/dependency-update-advisor/issues/383)):
every job, step and gap that workflow extraction keeps is charged, as it is
made, at its UTF-8 JSON bytes against `limit:w2.actions.maxRetainedBytes`,
across all workflows read. A workflow whose extraction would pass it is
unavailable with `budget`, and a refused read releases what it charged. The
in-flight state therefore never exceeds the retained cap the inventory is
checked against, and the occurrence count, `limit:w2.actions.maxOccurrences`,
is set at its CPU harm point.

Amended (L11, exit decision D7; approved by the maintainer on 2026-11-29,
[#383](https://github.com/andrewpucci/dependency-update-advisor/issues/383)):
the node count, `limit:w2.actions.maxYamlNodes`, is the composed nodes whose
heap fits the approved allowance, `limit:runner.actionsComposedHeapAllowanceBytes`
(36.5 MB), at the densest measured shape, `limit:runner.heapBytesPerYamlNode`
(192.43 bytes a node, from `npm run probe:parse-cost -- workflow-heap`). The
count never exceeds its CPU harm point. The register sets that heap aside in
the evidence phase as `limit:runner.actionsComposedHeapBytes`.

Amended (L11, workflow parse heap; approved by the maintainer on 2026-11-29,
[#383](https://github.com/andrewpucci/dependency-update-advisor/issues/383)):
the yaml library builds a workflow's whole token tree before the node count
applies, so no count cap bounds that heap. The register charges the measured
parse peak, `limit:runner.heapBytesPerWorkflowByte` (from
`npm run probe:parse-cost -- workflow-parse`), for one workflow at
`limit:w2.actions.maxFileBytes`. Workflows are read one at a time, after their
blob response is released, so the parse and the response in flight are
alternative peaks. `limit:runner.actionsParseHeapBytes` holds the parse beyond
the response term, and the evidence phase sets it aside.

Amended (L11, workflow parse fix; approved by the maintainer on 2026-11-29,
[#383](https://github.com/andrewpucci/dependency-update-advisor/issues/383)):
the measured parse peak, `limit:runner.heapBytesPerWorkflowByte`, is the
bisected minimum old space of the production read on the densest shape. A
parse error or composer error refuses the read as malformed at the first one,
so malformed text is never composed into one error object per byte.

Amended (workflow parse peak confirmed; approved by the maintainer on
2026-12-13): near its minimum old space a heap-limited read completes only
sometimes, so a bisection that tries each size once can keep a size that
passed once. The probe now steps up from the largest of its bisections until
20 runs in a row complete, on the Node.js release `.tool-versions` pins, both
locally and on the CI runner, and the register keeps the larger. The heap
check grants that peak, so it no longer depends on a lucky run.

Inventory these locations, retaining zero-based step indexes:

| Workflow location                                                                          | Reference inventory                                                                                                                       |
| ------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `jobs[jobId].steps[index].uses`                                                            | External repository action, including repository subpaths.                                                                                |
| `jobs[jobId].uses`                                                                         | External repository reusable workflow, with `stepIndex: null`.                                                                            |
| Local `./` or `$/` reference                                                               | Recognized local reference; no external dependency record. Transitions to/from an external reference still account for the external side. |
| Docker, dynamic, missing-ref, or otherwise uninterpretable reference, changed or unchanged | Explicit scoped `unsupported` or `malformed` gap; no fabricated repository/ref.                                                           |

Do not traverse local action definitions, reusable-workflow dependencies, or
Docker registries. An unsupported reference anywhere in a selected workflow
prevents a completeness claim, even when unchanged.
Ignore `uses` text inside comments, `run` scripts, names, or arbitrary mappings.
Preserve independently valid occurrences when another job is unsupported;
do not salvage references from syntactically broken YAML using regexes.

For an interpretable external reference, separate `owner/repository[/subpath]`
from its exact YAML string ref. Preserve spelling, case, and ref text without
trimming, version coercion, or removing a leading `v`. A comment suggesting a
release version is not ref identity; X1 retains no YAML comments. A full
40-hex commit ref can be `sha`; use `unknown` for other refs unless their
tag/branch kind is attributable. `v1` and `main` alone do not prove tag or
branch existence. Do not resolve refs or invent a semantic version during X1
collection. Preserve original ref text in the collector snapshot if T4
normalizes SHA casing. Reject unsafe control characters, credentials, and
invalid repository/path forms with a safe fixed gap rather than copying them
into diagnostics.

## Occurrence Reconciliation and Determinism

1. Preserve distinct workflow/job/step occurrences of the same action.
   One exact base occurrence and one exact head occurrence can each belong
   to at most one change. Never collapse by action name or ref alone.
2. Pair only when workflow correspondence, job, and step correspondence are
   established. A validated D1 rename can establish workflow correspondence;
   job correspondence requires the same job ID. A job-level `uses` pairs on
   workflow and job correspondence alone. A step `id` unique within the
   job on both sides establishes step correspondence. Otherwise, steps
   correspond by index only when the job has the same step count on both
   sides and every index has the same action identity, or no `uses`, on both
   sides; refs, comments, and other step fields are ignored. `./path` and
   `$/path` with the same path count as the same. A ref-only
   Dependabot bump therefore pairs as `update`. Index alone after an
   insertion/removal/reorder, display name, or identical action name in
   different jobs cannot establish pairing.
3. A paired same-action ref change is `update`, with exact old/new locations
   and refs. A changed action identity is a removal plus addition. An
   established one-sided external occurrence is `addition` or `removal` with
   the opposite side exactly `null`. External/local transitions account for
   the external removal/addition without inventing a local package identity.
4. Unchanged action/ref pairs produce no dependency change merely because
   unrelated workflow settings changed. A proven location-only move can stay
   unchanged while retaining its before/after snapshot locations. If a rename
   or reorder prevents reliable correspondence, retain identifiable sides as
   removal/addition records with an explicit pairing gap; do not label them
   a verified version update. Missing unreadable sides remain snapshot
   evidence and gaps, never falsely proven additions/removals.
5. Return normalized occurrence snapshots as well as changes so a readable
   side is not lost when its counterpart cannot be interpreted. Unsupported
   identities that T4 cannot represent remain scoped gaps outside `changes`;
   do not weaken T4 to manufacture a packet record.
6. Stable IDs use an unambiguous encoding of bound review identity and
   semantic occurrence sides. If hashing, detect collisions. Sort using
   locale-independent code-unit order. Changing discovery, comparison, or
   job-map iteration order must not change IDs, counts, or source attribution;
   changing the actual ordered step sequence may change location identity.

## Comparison, Coverage, and Packet Handoff

Treat D1 comparison records as untrusted corroboration. GitHub's Actions records
carry the workflow `manifest`, the action `name` including any subpath, a
`version`, and an `added` or `removed` change type; they carry no job or step.
Dependency-graph versions can be full SHAs or refs with a leading `v` removed,
so they are not exact ref identity. Match a record to the set of occurrences
with the same workflow, action/subpath, and side (`removed` is base, `added` is
head). It corroborates a ref that equals `version`, equals it after removing one
leading `v`, or, for a 40-hex ref, equals it ignoring case. One record
corroborates every occurrence in that set, so repeated occurrences are not
ambiguous, and it corroborates no other workflow. Comparison-only records cannot
create verified file-backed changes. Do not duplicate occurrences or overwrite
file refs with version descriptions. X1 accepts no Dependabot PR text and adds
no PR-body fetch or provider call.

An available empty comparison, omitted action or workflow, permission 403,
ambiguous 403, rate limit, or partial comparison cannot erase workflow
changes. Retain comparison availability and fixed reasons independently.
Comparison failure or omission alone does not make an otherwise proven
workflow inventory incomplete; actual file/discovery failures still do. A
record whose workflow, action/subpath, and side match no file-backed
occurrence is a `conflict` gap that prevents `complete`, unless that workflow
side was selected but never read; it then keeps the read reason. A matched record
whose `version` corroborates none of the set's refs stays a visible
comparison discrepancy without lowering inventory coverage.

Return detached readonly binding, changes, sources, occurrence snapshots,
scoped gaps, Actions inventory coverage, and comparison availability. Gaps
name workflow, side, job/step when known, and a T4 fixed reason. Preserve D1
reasons without raw YAML, PR text, exceptions, or response bodies. Use T4's
existing `complete`, `partial`, `unavailable`, and evidence-backed
`not_applicable` meanings. `complete`, including zero changes, requires
completed discovery and readable base/head files for every relevant workflow;
it does not require an available dependency comparison. Preserve known
changes with incomplete coverage.

Use existing `ActionsSide` fields and explicit change kinds; these references
are direct workflow dependencies, not npm graph nodes. For example, the
existing packet shape retains a job-level location without an invented index:

```ts
const side: ActionsSide = {
  workflow: '.github/workflows/example.yml',
  jobId: 'review',
  stepIndex: null,
  action: 'example/automation/.github/workflows/review.yml',
  ref: 'v2',
  refKind: 'unknown',
  sourceId: 'head-workflow',
};
```

Each non-null side cites the correct immutable file source. Required
`upstream`, `vulnerability`, and `malware` evidence records remain explicit;
unperformed research is `unavailable` with `missing`, not zero findings.
Optional unchecked signals remain optional. X1 emits no researched security
finding or relationship proof. Exercise T4 validation with minimally completed
packet envelopes and preserve T5 standalone handling. Packet validity grants
neither a fresh head nor authority for T2/T3 writes. An npm-complete result
cannot hide an Actions gap, including a zero-change Actions failure.

## Tech Stack, Project Structure, and Code Style

Use the existing Node.js `>=24.11.0 <25`, ESM, strict TypeScript, and Vite+
stack. Follow adjacent collectors: `unknown` at external boundaries,
discriminated results, camelCase, single quotes, small pure parsers, and
injected D1 sessions for tests. The code example above uses the existing
schema; public function/type names and helper boundaries are planning choices.

| Location                        | Responsibility                                           |
| ------------------------------- | -------------------------------------------------------- |
| `src/evidence/actions.ts`       | X1 immutable occurrence inventory and coverage.          |
| `src/evidence/actions.test.ts`  | Parsing, reconciliation, D1 handoff, and T4/T5 fixtures. |
| `tests/parity/`                 | Sanitized omission scenario and provenance limits.       |
| `src/schema.ts`, `src/units.ts` | Existing T4/T5 consumers; no contract change proposed.   |
| `docs/specs/`                   | Inventory contract and approval index.                   |

## Commands and Testing Strategy

For this documentation change:

```sh
npm run lint:md
npm run format:check
git diff --check
```

Implementation verification uses the existing repository commands:

```sh
npm ci
npm run lint
npm run format:check
npm run check
npm test -- --run
```

No build command exists; packaging remains A1. Record the exact shared
revision, working-tree edits, environment, commands, outcomes, and unrun
checks in the relevant issue/PR. Unit fixtures do not certify live transport,
permissions, research, disclosure, publication, adoption, or cutover.

Use synthetic YAML and mocked D1 results, including a collector-to-T4/T5
handoff. Tests must check actual locations, refs, counts, source membership,
and independent coverage rather than only matching snapshots.

| Fixture                                                                                                   | Required result                                                                                                        |
| --------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Step action; reusable workflow; repository subpath; duplicate occurrences                                 | Exact distinct locations and refs, once per changed occurrence.                                                        |
| Quoted/unquoted refs, SHA/tag-like/branch-like text, misleading version comments                          | Preserve refs; unsupported classification stays unknown.                                                               |
| Add/remove workflow, job, step, or action; identity replacement; local transition                         | Correct explicit kinds and null sides; no name-based invented update.                                                  |
| Ref-only bump in steps without IDs or a job-level reusable workflow; step ID kept across an inserted step | Paired `update` with exact old/new sides; `stepIndex: null` for job-level `uses`.                                      |
| Rename, move into/out of workflows, inserted/reordered steps, repeated names                              | Side locations kept; cross-directory moves null-sided; correspondence or pairing gap.                                  |
| Changed root or composite `action.yml`/`action.yaml`, alone or with workflows                             | `unsupported` Actions gap; never `complete` or `not_applicable`.                                                       |
| Unchanged action in edited workflow; comments and `run` text containing `uses`                            | No phantom external change.                                                                                            |
| Anchored job/step/ref; repeated aliases; cycle; excessive expansion                                       | Each effective occurrence counted; invalid/bounded failures visible.                                                   |
| Malformed YAML/UTF-8, duplicate keys, non-string `uses`, unsupported tags/merge keys                      | Fixed scoped gaps; no regex recovery or false empty success.                                                           |
| Dynamic/Docker reference; failed/missing/truncated side; incomplete discovery                             | Retain known evidence; no false absence or complete coverage.                                                          |
| Empty/omitted comparison, 403, rate limit, including a `run`-only workflow edit                           | File inventory survives; complete files give `complete` Actions coverage, even with zero changes; limits stay visible. |
| One record for repeated occurrences; `v`-stripped version; unmatched record                               | Set corroborated; version discrepancy visible; unmatched record is a `conflict` gap.                                   |
| Mixed npm/Actions/uv packet, including zero Actions changes with a gap                                    | T4/T5 preserve per-ecosystem gaps and distinct repeated occurrences.                                                   |
| Each parsing/retention limit at and above boundary; reordered input maps                                  | Bounded results with explicit exhaustion; deterministic IDs and output.                                                |
| More than `limit:packet.changes` combined packet changes; mutated returned data                           | Existing packet rejection preserved; no silent trimming or shared mutation.                                            |

The [PR #302 baseline handoff](../../tests/parity/scenarios.md#public-actions-comparison-omission-pr-302)
records workflow-derived evidence for `voidzero-dev/setup-vp`,
`github/codeql-action/upload-sarif`, and `chromaui/action`, and its
[comparison shape](../../tests/parity/scenarios.md#comparison-shape-observed-2026-11-01).
Create a
sanitized immutable base/head workflow fixture derived from that documented
scenario, with synthetic repository identities, SHA refs, ref-only bumps, and
clearly stated provenance. Run it with an empty comparison and with a
synthetic comparison of the observed shape: records for only some workflows
and none for the CodeQL subpath action. Assert that every changed occurrence
in every workflow, including that action, is a paired `update` with exact
refs and locations, and that a record in one workflow corroborates no other
workflow. Document that these are synthetic comparison responses, not an
archived historical API replay or full-PR parity.
Do not fetch new live fixtures or publish raw consumer workflow contents as
part of this specification change.

## Boundaries and Success Criteria

- **Always:** Use immutable D1 evidence, preserve exact refs and occurrences,
  enforce trusted bounds, validate packet handoffs, retain scoped uncertainty,
  and keep comparison and research availability distinct from inventory.
- **Ask first:** Add/select a YAML dependency, change the proposed YAML subset,
  expand workflow directories, inventory `action.yml` files, amend T4/T5,
  add research providers, or claim security applicability for unresolved
  refs. The selected `yaml@2.9.1` dependency is authorized by the approved
  execution plan; changing it requires a new decision.
- **Never:** Execute PR/action code, evaluate expressions, follow untrusted
  URLs, invent SHA versions, expose credentials/raw payloads, suppress gaps
  behind another ecosystem, or infer zero dependencies/vulnerabilities from
  unavailable comparison evidence. Keep the old reviewer active.

X1 is complete when the fixtures establish exact occurrence inventory and
honest failure coverage, the omission scenario retains the missing action,
T4/T5 retain separate Actions coverage in mixed packets, and all four
implementation checks pass on one recorded shared revision. Research,
orchestration, rendering, publication, consumer adoption, and cutover gates
remain explicit.

## Open Questions and Approval

No new module boundary or packet amendment is proposed. The approved X1
contract includes bounded anchors/aliases and conservative pairing.
The approved plan selects `yaml@2.9.1` and its bounded CST/AST controls.
Numeric live budgets remain trusted orchestration choices.

The parent spec's Dependabot PR-body corroboration (requirement 4) has no
assigned issue, and X1 neither fetches nor accepts PR text. Assign it before
S2 #20 planning or amend the parent spec; until then, SHA-pinned refs have no
version hint beyond attributable upstream research.

Dependabot can also read workflow YAML in any directory configured for its
`github-actions` ecosystem, not only `action.yml` files. X1 does not detect
such configured directories, so a PR changing only one can still look
`not_applicable`. Expanding directories remains an Ask-first decision.

Spec approval, plan approval, and execution authorization remain separate.

The proposed eight-task plan is tracked as ordered sub-issues #142–#149 of
[#16](https://github.com/andrewpucci/dependency-update-advisor/issues/16),
with native dependencies in the implementation project.
The gitignored `tasks/plan.md` holds the working handoff and checkpoints.
Plan approval: the user explicitly answered `approved` on 2026-11-01 and
invoked `as-build auto`, authorizing all eight tasks, the exact `yaml@2.9.1`
runtime dependency, per-task commits, and one PR covering #16 and #142–#149.
This single approval replaces manual stops between the plan checkpoints;
each checkpoint still requires its verification. Merge, adoption, and cutover
remain separate gates.

## Implemented Handoff and Remaining Gates

`src/evidence/actions.ts` exports
`collectActionsInventory({ binding, limits }, { session })`. It accepts unknown
input and returns `invalid`, `obsolete`, fixed `unavailable`, or an immutable
`inventory` with changes, sources, workflow snapshots, scoped gaps, Actions
coverage, and independent comparison availability. It adds no caller roots
or PR-text input. `ActionsLimits` names required byte/workflow/node/depth/
alias/occurrence/retention bounds; count accounting spans both revisions.

The reader lives in `src/evidence/actions-yaml.ts`. Snapshots retain exact
safe reference and location data with immutable file identities, without raw
YAML, comments, or scripts. File/comparison source scopes split at T4's
existing member bound. Retention overflow produces explicit budget coverage
and a fitting attributable prefix, or a fixed unavailable envelope; it does
not enlarge or silently satisfy the packet ceiling.

[Verification #149](https://github.com/andrewpucci/dependency-update-advisor/issues/149)
records exact revisions, checks, independent review, mutation checks, and
resolved finding disposition. The sanitized fixture covers omission fallback
through D1/X1/T4/T5; it does not certify all source-PR parity or live operation.
PR-body ownership before S2 #20, nonstandard configured directories, numeric
live budgets/transport, S2/S3 research, M2/O1, W1/W2 publication, adoption, and
cutover remain separate. Keep the old reviewer active.

## YAML Node Budget Amendment

Status: implemented and merged into `main` in
[PR #281](https://github.com/andrewpucci/dependency-update-advisor/pull/281),
for [#151](https://github.com/andrewpucci/dependency-update-advisor/issues/151);
approved for planning, 2026-11-11. Approval: the user answered `yes` to leaving
the numeric limits unchanged and invoked `as-plan` on the reviewed draft. This
approves the specification for planning; plan and execution approval remain
separate. Plan approval: the user answered `yes` on 2026-11-11 to the three-task
plan after fresh-context review; tasks are ordered sub-issues
[#278](https://github.com/andrewpucci/dependency-update-advisor/issues/278),
[#279](https://github.com/andrewpucci/dependency-update-advisor/issues/279), and
[#280](https://github.com/andrewpucci/dependency-update-advisor/issues/280) of
#151 on the implementation project. Execution approval: the user invoked
`as-build auto` in one PR on 2026-11-11. Review amendment: after the code review
of [PR #281](https://github.com/andrewpucci/dependency-update-advisor/pull/281),
the user answered `yes` on 2026-11-11 to rejecting a second document before
composition (contract item 2) and to recording the measured composer cost
(contract item 5). It refines the "parsed nodes/entries" bound above and adds no
module, dependency direction, or packet-schema amendment.

### Problem

`preflight` debits the shared `maxYamlNodes` budget for every CST object it
visits, including `space`, `newline`, and `comment` tokens, indicators,
documents, and start/end markers. The effective-graph walk then debits the same
budget again for each node it visits (it does not charge map keys or null
values). The limit therefore measures formatting, and the cumulative
budget across base and head reads lets a heavily commented workflow exhaust it
while the same workflow without comments fits. The spec bounds parsed nodes and
entries, so formatting is outside the contract.

`preflight` is also C4's only node counter: `parseDependabotRoots` calls it
under its approved `limit:dependabot.maxYamlNodes` node cap with no later
effective-graph walk.

### Contract

1. `preflight` debits one node for each CST token of a structural kind:
   `block-map`, `block-seq`, `flow-collection`, the four scalar kinds
   (`scalar`, `single-quoted-scalar`, `double-quoted-scalar`, `block-scalar`),
   and `alias`. Every other token is free: `space`, `newline`, `comment`,
   `doc-start`/`doc-end`, `document`, indicators (`map-value-ind`,
   `seq-item-ind`, `explicit-key-ind`, flow start/end), `anchor`, `tag`,
   `block-scalar-header`, `directive`, `comma`, `byte-order-mark`, `doc-mode`,
   `flow-error-end`, and `error`. Entries are free on purpose: a comment can
   create a comment-only entry, so counting entries would again charge
   formatting.
2. Limits are unchanged, and existing checks keep their order. Depth is still
   bounded for every visited token, and unsupported tags and directives are
   still rejected, before composition; free tokens remain subject to those
   checks. Exhaustion is still `budget`. Both callers accept one document only,
   so a second `document` token returns `malformed` before it is inspected or
   composed; otherwise free document tokens would let a stream of empty
   documents reach composition.
3. The budget stays cumulative across base and head reads. The effective-graph
   walk keeps its own debits, including per-alias expansion, so alias
   amplification still consumes budget before the graph is walked.
4. Adding, removing, or reflowing comments, blank lines, or indentation does
   not change the debit, so it cannot change whether a workflow fits.
5. Numeric limits are unchanged, including C4's `limit:dependabot.maxYamlNodes`
   node cap. Under C4 the cap now counts collections, scalars, and aliases only.
   Besides formatting, commas, `-`/`:` indicators, and entries are free, and an
   empty sequence item costs nothing. Measured on yaml@2.9.1, about 20,000 list
   elements now fit where 10,001 used to exceed the cap, and 32,000 empty `-`
   items parse under the `limit:dependabot.maxYamlNodes` cap. The
   `limit:dependabot.maxFileBytes` byte cap still bounds the work, so this is
   accepted as defense in depth, not a defect. The user confirmed keeping
   `limit:dependabot.maxYamlNodes` on 2026-11-11, and again after this effect
   was stated. Free entries also let maps with empty or null keys reach
   composition: C4 `x: {` with 60,000 commas measured 35 ms `budget` before and
   190 ms `malformed` after. The user accepted that cost on 2026-11-11.
6. Output, gaps, and retained evidence are unchanged; no formatting, comments,
   or raw YAML are retained.

### Acceptance checks

New-behavior checks are written first and must fail on the current code.

| Check                                                                                                                                                                   | Required result                                                                                                                                  |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| The `ordinary` workflow and a copy with added comments, blank lines, trailing spaces, and a dedented trailing comment inside a nested collection (a comment-only entry) | Equal `budget.nodes`; the same `maxYamlNodes` boundary passes for both and fails by one for both                                                 |
| Same pair read cumulatively through one budget                                                                                                                          | The second read's outcome does not depend on the first's comments                                                                                |
| `jobs: {}` pinned as a literal at both levels: `preflight` alone, and `readWorkflow` `budget.nodes`                                                                     | `preflight` 3 and `budget.nodes` 5 (the current code gives 9 and 11); the implementation confirms the numbers                                    |
| One document with a plain, a single-quoted, a double-quoted, a block, and an aliased scalar, plus comments                                                              | Exact count pinned as a number: every structural kind counted once, comments free                                                                |
| Comment-heavy input at the node boundary                                                                                                                                | Parses at the limit; `limit - 1` returns `budget`, not a formatting-driven failure                                                               |
| `parseDependabotRoots` with a commented file over the old formatting-inflated count                                                                                     | Parses                                                                                                                                           |
| `parseDependabotRoots` with `x: !custom 1`                                                                                                                              | `unsupported` from `preflight`'s tag check, not `malformed`; catches an early `continue` for non-structural tokens that skips the tag check      |
| `readWorkflow` and `parseDependabotRoots` with a valid first document and a second document that is over the node cap, empty, or tagged                                 | `malformed`, not `budget` or `unsupported`, and the composer is never called: the second document is rejected before it is inspected or composed |

Preservation checks pass on the current code and must keep passing:

| Check                                                                                                      | Required result                                                                                                                                                          |
| ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Existing X1 exact-boundary, cumulative, alias-amplification, and deeply nested flow tests                  | Unchanged; nested flow input beyond depth is still rejected before composition                                                                                           |
| C4's `YAML nodes in an ignored key` case                                                                   | Re-pinned to `'1,'.repeat(20_001)` (still `budget`); the old input no longer exceeds the cap, so this case fails once the rule lands and is re-pinned in the same change |
| `parseDependabotRoots` with a structurally over-cap file, and the existing depth, tag, and directive cases | Still `budget` or `unsupported` as before                                                                                                                                |

Named mutations: restoring the unconditional debit (every token charged),
removing the debit for structural kinds, counting entries or only
`scalar` tokens, and a deny-list that frees only `space`, `newline`, and
`comment` must each fail at least one check.

### Boundaries

- **Always:** Keep depth, tag, and directive checks before composition and keep
  the cumulative budget.
- **Ask first:** Change a numeric limit, drop the preflight debit entirely
  (leaves C4 without a node bound), or change what counts as structural.
- **Never:** Make comments, whitespace, or key order affect the result, or
  weaken `budget` for alias amplification.

### Decisions and open questions

The user chose on 2026-11-11 to keep a preflight debit for structural tokens
only, rather than drop it, so a spent cumulative budget is still detected before
composition and C4 retains a node bound.

- The issue states that nothing sets a production `maxYamlNodes`; code does
  (`src/collection.ts` sets `limit:w2.actions.maxYamlNodes` for Actions,
  `src/startup.ts` a startup probe, and C4 `limit:dependabot.maxYamlNodes`). The
  user confirmed on 2026-11-11 that these numbers stay unchanged.
- Add a one-line pointer in [SPEC-dependabot-roots.md](SPEC-dependabot-roots.md)
  that its node cap now counts structure.
- The committed action bundle contains `preflight`, so the implementation
  regenerates it with `npm run build` for the CI drift gate.

Verification for the eventual change: `npm run check`, `npm run lint`,
`npm run format:check`, and `npx vp test run` on one recorded revision. This
specification change runs `npm run lint:md`, `npm run format:check`, and
`git diff --check`.

## Self Repository Reference Amendment

**Status: approved for planning, 2026-12-25.** Drafted 2026-12-24 and revised
2026-12-25 after two fresh-context reviews. The maintainer approved it in review
of [#593](https://github.com/andrewpucci/dependency-update-advisor/pull/593).
It is implemented by
[#594](https://github.com/andrewpucci/dependency-update-advisor/issues/594). The
[Actions Tag List Amendment](SPEC-upstream-evidence.md#actions-tag-list-amendment)
was approved separately.

### Self references: problem

GitHub accepts `uses: $/path` for an action or reusable workflow in the same
repository as the file that names it. Its
[workflow syntax](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax)
(read 2026-12-24) recommends this form over `./path`. X1 doesn't know it. It
looks for an `@ref`, finds none, and records a `malformed` gap, so no change to
that workflow can get a successful review.

This repository's own reusable workflow has such a line, as its
[spec](SPEC-reusable-workflow.md) requires. The first live review of
[#590](https://github.com/andrewpucci/dependency-update-advisor/pull/590)
failed on it.

### Self references: contract

1. A step-level or job-level `uses` that starts with `$/` is a recognized local
   reference, like `./`. It makes no external dependency record.
2. The path after `$/` follows the same rules as after `./`: no empty, `.`, or
   `..` segment, no backslash, and no colon. It also has no `@`, because GitHub
   says a `$/` reference must not carry a ref. A path that breaks a rule is
   `malformed`, as today, and an expression stays `unsupported`. `./` keeps
   today's rules, which allow `@`.
3. `./path` and `$/path` with the same path are the same local reference when
   steps are paired. Changing one to the other records no dependency change and
   doesn't affect how the job's other steps pair. A change between `$/` and an
   external reference accounts for the external side, as `./` does today. That
   includes today's pairing gap when the changed step, or another external step
   in the job, has no `id` that is unique on both sides.
4. Nothing behind the path is read, as for `./`. A changed `action.yml` keeps
   its `unsupported` gap.

### Self references: success criteria

- A workflow with a valid `$/` step and one with a valid `$/` job each give
  complete Actions coverage. Both have a `malformed` gap on `main`.
- `$/`, `$/../x`, `$/a//b`, and `$/a@v1` are each `malformed`. So is `$x/a`,
  which isn't this form.
- Each transition in rule 3 has a fixture. `./path` to `$/path` has two more, in
  a job that also has an external step, with no step `id`. If the external step
  is unchanged, no change is recorded. If it is updated, one paired `update` is.
  Both have complete coverage. An implementation that compares the two paths as
  written fails both.
- Changing `$/a/b` to `a/b@v1` in a job whose steps have no `id` keeps today's
  pairing gap. An implementation that drops the prefix and compares bare paths
  fails.
- An update to another action in the same file as a `$/` step stays a paired
  `update` with its exact refs.

### Self references: text this changes

- The "Local `./` reference" row in
  [YAML and Reference Contract](#yaml-and-reference-contract) covers `$/` too.
- [Occurrence Reconciliation and Determinism](#occurrence-reconciliation-and-determinism)
  item 2: when steps pair by index, `./path` and `$/path` with the same path
  count as the same.
- [SPEC-actions-evidence](SPEC-actions-evidence.md): the unchanged local
  references it ignores include `$/`.
