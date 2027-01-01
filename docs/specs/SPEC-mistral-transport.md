# Spec: M1 Mistral Transport and Single-Batch Validation

Status: approved for execution, 2026-11-07. Supporting contract for
`analysis-providers` in [the capability map](README.md), scoped to
[M1 #21](https://github.com/andrewpucci/dependency-update-advisor/issues/21).
The approved [analysis-provider contract](SPEC-analysis-providers.md) remains
authoritative. The spike decision is resolved below; paid-call limits remain fixed.

Limit citation amendment (L10,
[#382](https://github.com/andrewpucci/dependency-update-advisor/issues/382)):
the user approved this spec's change on 2026-11-26. It cites register
entries as `limit:<id>` instead of stating their values, with no value
change.

Confirmed scope decision, 2026-11-07: the user agreed that M1 owns
provider-neutral request projection and full response validation for one
batch, as well as Mistral transport. [M2 #22](https://github.com/andrewpucci/dependency-update-advisor/issues/22)
owns scheduling, truncation splits, and aggregation. This confirms the scope
boundary, not approval of the full specification, plan, or execution.

Review revisions accepted by the user, 2026-11-07: batch-local aliases with
local batch binding, internal C3 evaluation, the `do_not_merge` blocker rule,
`temperature: 0`, the rejected-fence parity difference, `not_relevant` context
status, the response-byte rule, and a planning spike for `model_length`.
Those revisions preceded full-spec approval.

Amendment, 2026-11-11: the user approved the HTTP category split in
[Amendment 4][a4-309] of the W2 spec, a change to this approved contract
(#309). The single `http` category becomes four classes, chosen from the
response status alone: `http-auth` (401, 403),
`http-rate-limit` (429), `http-server` (500-599), and `http-other` (any other
status, including a redirected response). Each is a `failed`, attempted result.
Where this document says "HTTP" as a failure category, read these four.

Specification approval, 2026-11-07: after editing and reviewing this document,
the user explicitly approved it and invoked `as-plan`. This approves the
revised specification for planning, including the ordered `model_length`
spike. It does not authorize implementation, credential access, or paid calls;
the spike retains its explicit approval condition below.

Plan and execution approval, 2026-11-07: the user invoked `as-build auto`
after reviewing the proposed plan. This approves its nine tasks, initial
resource/interface selections, automatic checkpoints, and per-task commits.
M1.2–M1.4 may proceed while M1.1 awaits the separately required paid-call,
model, and credential-source decisions. Transport remains blocked on M1.1.
Publication and merge are not authorized by this execution approval.

Amendment approved 2026-11-07 (PR #219 review): a coverage-only source cited by
no batch member keeps its alias, kind, status, reasons, and vetted URL. Its
title, excerpt, subjects, ranges, advisory identity, and affected range are
withheld, so item 4 governs where item 5 would otherwise retain them.

Working handoff: `tasks/plan.md` indexes M1.1–M1.9 as
[#210–#218 under #21](https://github.com/andrewpucci/dependency-update-advisor/issues/21),
in plan order on the implementation project. Issues record current status.
M1.1 is a hard prerequisite of transport; preparation/validation is independent.

Paid-spike approval, 2026-11-07: the user approved at most four synthetic
requests, each capped at 4 MiB, 4,096 completion tokens, and 120 seconds,
within eight minutes total. The user selected `mistral-medium-latest` and
authorized the execution environment's `MISTRAL_API_KEY` source. No credential
value is recorded here. Credential availability and live evidence remain gates;
this does not authorize another model/source or expanding the probe envelope.

Credential-source amendment approved 2026-11-07: the user authorized retrieving
the Mistral API credential from 1Password instead. Use scoped CLI injection
into the probe's environment; never print the key or write a plaintext keyfile.
This changes only credential acquisition, not model, endpoint, or paid-call limits.

Amendment approved 2026-11-07 (PR #226 review):
split preparation so run-wide checks happen once per M2 run instead of once
per batch. The new exports are listed under
[exported operations](#exported-operations-and-closed-wire-fields).
`prepareAnalysisBatch` keeps its signature and results, and `batchId`
derivation is unchanged.

Reference category revision
([#413](https://github.com/andrewpucci/dependency-update-advisor/issues/413)):
[approved](#reference-category-revision-413) by the maintainer, 2026-12-16,
and implemented in
[PR #559](https://github.com/andrewpucci/dependency-update-advisor/pull/559).
It states the prompt's category rule precisely and changes no validation rule.
Its live remeasure passed: `category` failures fell from 21 to 0 and units
rejected as `reference` from 32 to 8
([record](https://github.com/andrewpucci/dependency-update-advisor/issues/413#issuecomment-7829975786)).

## Implemented Interface and Handoff

M1 is implemented and merged into `main` in
[PR #219](https://github.com/andrewpucci/dependency-update-advisor/pull/219).
[Verification #218](https://github.com/andrewpucci/dependency-update-advisor/issues/218)
records exact-revision checks, review findings, and retained integration gates.
The [alias decision](../adr/0005-batch-local-analysis-aliases.md) explains the
short-reference and local-ownership tradeoff.

M1.2–M1.4 supply the preparation and validation path in `src/analysis/`.
`prepareAnalysisBatch` returns a frozen owned handle whose `request` is the
exact bounded chat request and whose `unitIds` retain original T5 identities.
`preparedSnapshot` is an internal inspection boundary for trusted adapters
and fixtures; copied handles cannot resolve through its private ownership map.

`receiveAnalysisReply(batch, receive)` captures ownership around a trusted
adapter's response callback and detaches its returned JSON. The opaque reply
can be used only with that same handle in `validateAnalysisReply`. No raw body
or alias map can be supplied to rebind a reply. The validator restores original
references, normalizes order, preserves per-member context uncertainty and
truncation, and exposes no partial assessment on failure. C3/T5 still own the
authoritative PR decision and independently retain deterministic findings.

The alias/projection and validation details live in `projection.ts` and
`validation.ts`; neither depends on Mistral SDK types. Input-copy work is
bounded separately to `limit:analysis.maxProjectionDepth` levels,
`limit:analysis.projectionEntries` values, and `limit:analysis.projectionBytes`
of string values for the accepted packet plus T5 expansion. Neither budget
derives from `limit:packet.bytes`. Reply-copy entries/string
bytes are bounded by the selected response ceiling. These are work/retention
limits, not expanded T4/C2 wire allowances or measured performance thresholds.

`analyzeMistralBatch` in `mistral.ts` accepts that authentic prepared handle,
separate `{ apiKey, deadlineMs, signal? }`, and optional native-compatible
`{ fetch, now }` dependencies. It reads neither environment variables nor files.
W2 must supply the named consumer secret; provider credentials do not enter
preparation, the binding digest, or the JSON body. The adapter sends one
fixed-endpoint POST using the prepared model/options and never retries.

`deadlineMs` and `now()` are monotonic milliseconds, normally based on
`performance.now()`. `evaluatedAt` is UTC epoch milliseconds for C3; it is a
different clock. The adapter clips its timeout to remaining analysis time,
races headers and each body read against abort/deadline, and checks the clock
after synchronous parsing and validation. Every exit requests abort/body
cancellation and releases timers, listeners, and owned readers without
awaiting stalled cleanup. Late headers are cancelled and never accepted.
M2/W2 still own cumulative budgets and publication reserve.

The result carries a frozen `diagnostics` object with exactly `provider`,
`model`, `headSha`, `unitCount`, `memberCount`, `attempted`, and `category`.
The selected trusted model is reported; returned provider model metadata is
discarded. An unowned handle has null model/head and zero counts. After
preparation, failures retain the local `batchId` and original `unitIds`.
No failure has assessments, raw provider text, exception details, or headers.

M2 must check the expected local binding before converting results to the
existing C3 `AssessmentState` contract:

| M1 result                               | M2 handoff                                                                                                                                                                                                                                                  |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `validated`                             | Map each original `unitId` to `{ state: 'assessed', verdict }` using the normalized assessment.                                                                                                                                                             |
| `failed`, output validation             | Map every affected unit to `rejected`, with fixed reason/next-action text and explicit coverage limits. M2 may first retry the batch once if the reply's content was rejected ([retry amendment](SPEC-analysis-batches.md#rejected-reply-retry-amendment)). |
| `failed`, transport/HTTP class/deadline | Map every affected unit to `unavailable`; preserve independent successful batches.                                                                                                                                                                          |
| `truncated`, category `length`          | No usable assessment. M2 may split a multi-unit batch within its own budget; a single-unit truncation remains unavailable.                                                                                                                                  |
| `invalid` or pre-call `unavailable`     | No HTTP attempt. Preserve each affected unit as unresolved, including `unattempted` for exhausted or cancelled pre-request work.                                                                                                                            |

Call `summarizeDecisionCoverage(inventory, config, evaluatedAt, states)` with
the same trusted inventory/config/time. An explicit empty states map means
post-analysis omissions, rather than pre-analysis. Keep findings and policy
outside model ownership: a deterministic hold survives failed calls, and an
ordinary unresolved unit prevents merge advice. Neither a validated batch nor
a `do_not_merge` recommendation is a claim of completed current-head execution.

Focused synthetic checks are available through:

```sh
npm test -- --run src/analysis
```

The four repository implementation checks and advisory complexity report
remain the final verification commands. Default tests use only invented
files/HTTP data and mocked Mistral; no credential or paid request is needed.
The full-response boundary fixture admits exactly
`limit:analysis.responseBytes`, including the recorded completion-byte
allowance, the escaped token bytes and metadata.
That allowance holds for the recorded tokenizers, not every tokenizer.

M2 must separately prove packing, concurrency, request counts, recursive length
splits, every-unit accounting, and PR aggregation. O1/W1/W2 must prove rendering,
bounded acquisition, ownership, freshness, publication, and named-secret wiring;
A1 must prove packaging/reproducible builds. The four-call spike did not settle
`model_length` behavior; the approved ordinary-failure decision and incomplete
evidence remain in #210. Broader provider compatibility, consumer trials,
adoption, parity (including fenced-JSON rejection), and cutover remain open.
The existing reviewer stays active. No publication or merge is implied.

## Objective and Scope

Give reviewer contributors one bounded call that returns either validated
assessments for every requested decision unit or a classified failure with
no usable model assessment. Maintainers must never receive a recommendation
based on an unvalidated response, missing credential, or silently omitted unit.

M1 supplies the provider-neutral single-batch contract, projection, reference
validation, and fixed-endpoint Mistral adapter. M2 uses these results to
preserve independent successes, account for every unit, and call the existing
T5/C3 decision guard. M1 does not partition or schedule work, retry requests,
aggregate a PR verdict, collect evidence, read repository files, render
comments, publish status, or implement a workflow. The old reviewer remains
active until adoption, parity, and cutover gates pass.

## Inputs and Existing Contracts

- [C1](SPEC-config-parser.md) selects `mistral` and a model explicitly from
  trusted configuration. Its model syntax is 1–`limit:config.maxModelCodeUnits`
  ASCII characters matching `[A-Za-z0-9][A-Za-z0-9._-]*`; this is not a
  model-availability guarantee.
  There is no default provider, model, endpoint override, or credential field.
- [T4](SPEC-review-packet.md) supplies a validated immutable packet;
  [T5](SPEC-decision-units.md) supplies its stable ordered `UnitInventory`.
  Use existing unit IDs, including their repository/base/head identity and
  member composition. Never regroup units or substitute package-name keys.
- [C3](SPEC-advisory-policy.md) supplies `evaluateUnitPolicy`, which M1 calls
  itself with the same inventory, trusted config, and the caller's fixed
  evaluation time. Its findings, rule traces, coverage gaps, optional unchecked
  signals, exemptions, release-age results, default ceiling, and effective
  ceiling remain authoritative. The projection sends each release-age result,
  with the window's end as a UTC timestamp when the version is inside it and a
  timestamp can hold that end. A
  publication-time finding's remediation and validation steps are sent only when
  its version is inside the window or it also reports a deprecation.
- [C2](SPEC-source-context.md) and T4 supply trusted-context provenance and
  already eligible source facts. M1 must preserve disabled/unavailable/partial
  states and may not recover rejected lines from raw files or auxiliary data.
- Trusted orchestration supplies the named `llm_api_key` secret separately,
  explicit resource limits, cancellation, and an analysis deadline that reserves
  time for publication. A packet or provider response cannot authorize I/O,
  excerpt disclosure, a longer deadline, or a GitHub write.

This is one supporting capability within the approved module map. No new
module or dependency direction is proposed. The public
[baseline analysis contract](https://github.com/andrewpucci/andrewpucci.com/blob/0f767f27c92f55fc5aecf1cc93cacb3897d6290b/SPEC-analysis-contract.md)
and [transport](https://github.com/andrewpucci/andrewpucci.com/blob/0f767f27c92f55fc5aecf1cc93cacb3897d6290b/.github/actions-scripts/dependabot-review/analysis.mjs)
provide fidelity evidence. Their package-keyed results are adapted to T5
units; their fallback must not replace the shared C3/T5 decision guard.

## Tech Stack and Project Structure

Use the existing Node.js `>=24.11.0 <25`, ESM, strict TypeScript, Node built-ins,
and source-adjacent tests importing from `vite-plus/test`. Native `fetch`
is sufficient; no SDK, runtime validator dependency, or new provider is needed.
Keep external JSON typed as `unknown` until validated.

```text
src/analysis/contract.ts         → provider-neutral projection and assessment validation
src/analysis/contract.test.ts    → identity, references, policy, disclosure, and bounds
src/analysis/mistral.ts          → one fixed-endpoint request and envelope validation
src/analysis/mistral.test.ts     → synthetic HTTP, stream, deadline, and credential tests
src/analysis/*.integration.test.ts → actual C1/C2/T4/T5/C3 handoff with mocked Mistral
docs/specs/SPEC-mistral-transport.md → this M1 supporting contract
```

Paths for new files are proposed. Keep projection and common validation usable
without Mistral types. Reuse `src/config.ts`, `src/context.ts`, `src/schema.ts`,
`src/units.ts`, and `src/policy.ts`; do not introduce competing finding or
policy vocabularies. M2's future `batches.ts` is outside M1.

## Single-Batch Input and Projection

1. Accept an authentic T4/T5 inventory, trusted successful C1 config, the
   evaluation time in epoch milliseconds, and a nonempty ordered subset of
   distinct unit IDs. Reject unknown, duplicate, or reordered units before
   I/O. Compute policy internally with
   `evaluateUnitPolicy(inventory, config, evaluatedAt)`; a failed evaluation
   prevents a call. Do not accept a caller-supplied policy evaluation,
   projection, or ceilings as validated authority. `PolicyEvaluation` records
   neither its time nor its inventory, so a supplied one cannot be checked
   for staleness. Exported types alone do not establish provenance.
2. An empty inventory or empty requested batch makes no provider call. M2/T5
   distinguish a proven empty inventory from missing inventory; M1 does not
   invent a successful empty assessment. Failed config or context preparation
   also prevents a call, following the existing workflow stop conditions.
3. Project only the requested units and their actual members, both existing
   change sides, roles, relationship scope/proofs, per-category evidence
   statuses/reasons, relevant sources, deterministic findings/policy, and
   eligible context. Retain declaration-only npm changes, additions/removals,
   Actions occurrences, uv variants, and null absent sides. Proven grouping
   reduces assessment count, not member identity or evidence obligations.
   A failed lookup that an evidence entry lists is not a relevant source
   ([Uncitable Sources Amendment](#uncitable-sources-amendment)).
4. Preserve all three ecosystem inventory statuses and packet-wide coverage
   limits even when a batch contains one ecosystem. An unrelated ecosystem's
   complete evidence cannot conceal an inventory gap. Do not project unrelated
   source text or unrelated units merely because they share a source URL.
5. For sources cited by a batch member, retain source IDs, vetted URLs,
   titles, exact subjects/ranges, source status/reasons, and existing
   truncation flags. The sources that the
   [Uncitable Sources Amendment](#uncitable-sources-amendment) leaves out are
   the exception. A coverage-only source keeps its ID, vetted URL, and
   status/reasons, with its text and ranges withheld and marked truncated.
   Shorten only eligible text fields with explicit truncation metadata.
   Never shorten or drop identity, source destinations, findings, required
   reference bindings, coverage status, or policy ceilings to make a request
   fit. If required structure cannot fit, fail projection without sending a
   partial request.
6. Bound text per source and across the serialized projection
   ([Unit Size Amendment](#unit-size-amendment)).
   Measure the final UTF-8 JSON bytes, including escaping and prompt/envelope
   overhead, rather than estimating with string length or `Content-Length`.
   Do not read raw files or perform extra research to fill the projection.
7. Send repository source excerpts only when trusted config explicitly permits
   them and the accepted C2 result contains them. Recheck that opt-out cannot be
   bypassed by an otherwise valid packet/context mismatch. Disabled context
   sends no source lines, file snippets, or reconstructed source facts.
   Partial context never implies complete usage; no match is not non-use.
8. Create a detached immutable projection with an opaque batch identity bound
   to its exact contents, requested unit order, review/context revisions, and
   effective policy/config/time. Exclude credentials. Validation uses this
   exact snapshot, not a later mutable input or another batch's allowlist.
   The identity stays local to the snapshot; it is never sent for the model
   to echo. The canonical identity encoding is selected during planning and
   tested for changes in any decision-relevant input.
9. Give every identifier the model must return a short batch-local alias,
   assigned deterministically in projection order: units, members, sources,
   findings, holds, and context facts. T5 unit IDs embed repository, PR,
   base/head SHAs, and member IDs, so exact echo of the originals is a
   realistic needless failure. The validator resolves each alias back to its
   original identity through this snapshot only. Each context-fact alias is
   tied to its dependency identity, trusted revision, path, and retained
   fact. A path alone is insufficient: two packages may use the same file.
   Do not rewrite collector dependency IDs to force a context match. An
   unproven dependency match supplies no context basis for adoption advice.
10. Keep instructions in a fixed system message; serialize evidence as data
    in a separate user message. Explicitly request the common JSON shape and
    state that upstream, Dependabot, source, and model text are untrusted.
    Prompt instructions supplement local validation; they grant no authority.
    The message also carries these rules, from
    [progressive disclosure](SPEC-comment-disclosure.md), section 5, item 1:

    > Only merge_with_followups has followups. It requires at least one, unless
    > incompleteEvidence is the only rule setting the unit's
    > merge_with_followups ceiling; then followups may be empty. In prose, name
    > packages, never aliases. Do not use a followup to restate a supplied
    > evidence gap or ask for it to be completed; the comment reports it. Do
    > not ask for a check whose result is supplied. A releaseAges result of
    > passed or exempt needs no followup; for inside, when the verdict is
    > merge_with_followups, give the time the window ends and ask for a re-run
    > then. Do not make a non-blocking followup a condition of merging. Give an
    > action for this repository's maintainer, not a package owner.

    A reply that breaks a prose rule is still valid; validation doesn't check
    prose. The rules add 620 bytes to the fixed request, and the limits that
    derive from it follow their formulas.

## Provider-Neutral Assessment Contract

The closed response document has one `assessments` array and no batch
identity; the batch binding is local. It carries no PR-level verdict, new
evidence, replacement inventory, or replacement policy. Require all
documented fields, explicit empty arrays, and `null` for absent nullable
values. Reject unknown keys, coercions,
unsupported enum values, over-limit strings/lists, and non-object roots. A
reference's `kind` and `side` are the exceptions the
[citation repair amendment](#citation-repair-amendment) lists.

Each assessment contains these logical fields; planning locks their exact
TypeScript shape and named limits without weakening these semantics:

| Field              | Required meaning                                                                                               |
| ------------------ | -------------------------------------------------------------------------------------------------------------- |
| `unitId`           | Batch-local alias for exactly one requested T5 unit; the validator maps it back to the original ID.            |
| `verdict`          | `merge`, `merge_with_followups`, or `do_not_merge`, subject to C3.                                             |
| `reason`           | Short explanation, with typed source/context references for cited claims.                                      |
| `findingIds`       | Aliases of existing findings for this unit; never model-created finding records.                               |
| `blockers`         | Explanations keyed to existing effective holds, retaining impact, evidence, remediation, and validation steps. |
| `followups`        | Bounded concrete actions explicitly marked `blocking: false`.                                                  |
| `newFunctionality` | At most one newly introduced opt-in capability for the unit, with exact member attribution.                    |

### Identity, references, and policy

1. Require exactly one assessment for every requested unit. Reject omissions,
   duplicates, and unknown aliases. Validate a response only against the
   snapshot whose request produced it; aliases never resolve through another
   batch's snapshot, even when alias counts match. Normalize accepted
   assessments to the original unit order and T5 unit IDs. One invalid
   assessment rejects the whole batch; M1 exposes no apparently valid subset.
   Independent batches remain M2's responsibility.
2. Resolve source aliases against both the projected unit and the exact member,
   change side/range, and evidence category being discussed. A URL present
   elsewhere in the packet does not authorize a claim for this member.
   File/context references must resolve to projected facts of that member
   at the trusted context revision. Missing or unavailable sources cannot
   support a verified upstream claim. The
   [citation repair amendment](#citation-repair-amendment)
   says how the reference type and a swapped side are resolved, and that equal
   references in one list are merged.
3. Use source and context aliases in reference fields; resolve destinations from
   the projection rather than accepting model-supplied URLs or paths. Reject
   unsupported reference fields and destinations. Model prose remains plain
   untrusted text; O1 must escape it and render links only from vetted references.
   Reference validation establishes attribution, not semantic proof that a
   model's paraphrase is true. Model claims never become deterministic findings.
   After a reply passes these checks, a unit or member alias that leaked into
   prose is replaced with its package name from the same snapshot, by the rules
   in [progressive disclosure](SPEC-comment-disclosure.md), section 5, items 2
   and 3. A leaked alias never rejects a reply, and reference fields don't
   change.
4. Reject a verdict more permissive than the unit's effective C3 ceiling.
   Retain default/effective policy and override provenance separately. Do not
   repair a rejected verdict by silently clamping it or dropping findings.
   A model cannot invent a security, compatibility, or provenance blocker.
5. Retain every deterministic finding and effective hold outside model-owned
   fields, regardless of what the model mentions. An effective hold is a C3
   rule trace for this unit whose effective verdict is `do_not_merge`: a
   finding-backed trace, or a coverage-rule trace keyed to its gap. Each
   blocker names exactly one such hold, with no duplicates; it cannot create
   a new hold. A `do_not_merge` verdict requires at least one blocker, so a
   unit with no effective hold cannot receive `do_not_merge`. Other verdicts
   have an empty blocker list. Reject violations rather than clamping. C3 holds
   the model does not explain remain visible; a missing explanation cannot
   erase a deterministic hold.
6. A `merge_with_followups` assessment requires a nonempty bounded list of
   specific non-blocking actions, with one exception: the list may be empty when
   `incompleteEvidence` is the only rule that sets the unit's
   `merge_with_followups` ceiling, because the comment already gives each gap's
   action. A rule relaxed below that ceiling doesn't set it. An assessment
   stricter than its ceiling still needs a follow-up. Other verdicts have an
   empty follow-up list;
   blockers retain their own remediation. Coverage gaps and incomplete units
   remain explicit even if a local policy override relaxes their ceiling.

### Capability advice

Retain `new_capability` and the `use_now`, `consider_later`, and `not_relevant`
classifications from the baseline. Bug fixes, security patches, compatibility
changes, performance work, docs, and maintenance are not new capabilities.
Every capability retains its member ID, vetted upstream source, and rationale.

Both `use_now` and `consider_later` require a concrete adoption action and an
exact matching trusted context fact demonstrating an existing use case.
`use_now` additionally means the proposed update supports adoption now.
`not_relevant` retains its rationale and upstream source; absent action/context
is explicit `null`. Missing context does not authorize invented usage.
`not_relevant` is not a claim that the repository lacks a use case: disabled,
partial, unavailable, or unmatched context is not proof of non-use. The
validated result retains the member's projected context status so O1 can
state when repository usage is unknown.

A direct group may describe a capability only for its directly researched
anchor with its own upstream and context support. Group-backed transitive
members receive no claim of individual research or adoption advice from the
anchor's sources. Unknown or unavailable evidence cannot satisfy these checks.

## Mistral Transport

1. Route only trusted `mistral` selection to this adapter, with the exact
   configured model. Missing provider/model/credential or an unsupported
   provider is unavailable analysis, never a fallback provider/model or an
   anonymous request. Reject empty/whitespace-only or header-invalid secrets
   before I/O; do not trim, rewrite, echo, or persist the credential.
2. POST only to `https://api.mistral.ai/v1/chat/completions` with bearer
   authorization and JSON request/accept headers. Reject redirects, including
   same-origin redirects; do not forward credentials to another destination.
   No endpoint, header, tool, or remote URL is accepted from evidence/config.
   The read token and App write token never enter the adapter.
3. Send the selected model, one choice, non-streaming completion,
   `temperature: 0` as in the baseline with `top_p: 1` (Mistral rejects
   greedy sampling without it),
   `response_format: { type: 'json_object' }`, a bounded `max_tokens`, and
   fixed prompt messages. Supply no tools, tool execution, attachments,
   repository access, or provider-side retrieval. Mistral documents the
   [endpoint, request parameters, and bearer authentication](https://docs.mistral.ai/api/endpoint/chat).
   Its [JSON mode](https://docs.mistral.ai/inference/conversations/structured-output/json_mode)
   still needs an explicit JSON instruction and does not replace local checks.
4. Make at most one HTTP request per invocation. No automatic SDK/fetch retry,
   provider/model fallback, `Retry-After` sleep, or second repair request is
   allowed. HTTP 401/403, 429, 5xx, malformed output, and network failure all
   terminate this invocation. Only the distinct length outcome lets M2
   consider splitting a multi-unit batch.
5. Bound request bytes, response bytes, output tokens, per-request elapsed
   time, and the caller's remaining analysis deadline. Validate limits before
   I/O. Do not start after cancellation/deadline exhaustion. Timeout covers
   headers and the entire response body, not just the initial `fetch` promise.
   The values are in Initial resource ceilings below.
   Cancellation must settle the call and release timers/readers even when a
   transport or body stalls; late completion cannot become accepted output.
6. Accept only a non-streaming HTTP 200 response with `application/json`
   media type, allowing normal casing and parameters. Reject HTML,
   missing/wrong content type, and SSE.
   Bound actual streamed bytes before decoding or parsing; content-length is
   only an early rejection hint. Stop/cancel on overflow or failure rather
   than draining an unbounded error body. Reject invalid UTF-8 and JSON.
7. Validate the provider envelope separately from the inner review document:
   exactly one choice, valid choice index, assistant role, no tool calls,
   and a supported finish reason. Successful output requires `stop` and
   nonempty message content: a string, or an array of chunks accepted by the
   Reasoning-Model Compatibility Amendment (`thinking` chunks ignored, `text`
   chunks joined in order). Reject null, any other array or chunk shape,
   refusals, unexpected roles, and tool/function outputs. Ignore only bounded
   provider metadata not consumed by the contract; never return it downstream.
8. A well-formed single choice with `finish_reason: 'length'` yields the
   distinct truncated outcome. Validate envelope fields before classification;
   its partial content need not be valid inner JSON and supplies no usable
   assessment. Unknown finish reasons and invalid envelopes are ordinary
   failures, not permission to split/retry. Mistral's client also defines
   `model_length` (prompt plus output reached the model's context window).
   The user approved treating it as an ordinary envelope failure, with no
   split/retry signal. The live spike did not conclusively establish its
   behavior; this is the recorded conservative v1 contract choice.
   Parse successful content as one JSON document; do not extract fenced
   JSON, repair syntax, or strip prose. This intentionally differs from the
   baseline, which stripped one surrounding code fence: JSON mode makes a
   fence unexpected, and stripping would accept wrapped output. Parity review
   treats a rejected fenced reply as an expected difference.
9. Pass that document through the provider-neutral validator against the exact
   projection. Return only its detached immutable result. Report the selected
   model in diagnostics; do not require a returned resolved model name to equal
   a configured moving alias or silently switch the requested model.

## Reasoning-Model Compatibility Amendment

**Status: approved for planning and automatic execution, 2026-11-12; implemented
for #324-#328 and merged in PR #330; the R1 caller is re-pinned in
[PR #335](https://github.com/andrewpucci/dependency-update-advisor/pull/335),
and its no-write rehearsal, recorded on
[#309](https://github.com/andrewpucci/dependency-update-advisor/issues/309#issuecomment-6906519401),
ended `internal-failure at assessment`.** The user reviewed the open questions
(`limit:analysis.requestTimeoutMs` timeout; no model change) and approved the
amendment, then invoked `as-plan`. Scoped to
[#309](https://github.com/andrewpucci/dependency-update-advisor/issues/309). It
changes the approved M1 request, envelope, and budget contract, which is
Ask-first under this spec's boundaries. It does not authorize live publication
or a production claim backend. Effort tier: L (changes the M1 contract and its
limits, and amends approved text).

### Evidence

The R1 rehearsal reported `model-unavailable (http-other)` (run 43244142170 on
`main` at `214fbfc`, recorded on #309). A local probe of the configured model,
`mistral-large-latest`, with a locally held key found three incompatibilities
with the current request and parser. The probe is not committed and prints no
key. Mistral's [chat endpoint reference](https://docs.mistral.ai/api/endpoint/chat)
and [reasoning guide](https://docs.mistral.ai/capabilities/reasoning) describe
`reasoning_effort` and chunked content, but do not state the first rule below,
so these facts were observed on 2026-11-12 and may change:

- **Greedy sampling needs `top_p`.** `temperature: 0` with no `top_p` returns
  HTTP 400, `type: invalid_request_greedy_sampling`, code `3054`: "top_p must
  be 1 when using greedy sampling". The same request with `top_p: 1`
  succeeds, and a `temperature` of `0.1` needs no `top_p`.
- **The model returns content chunks.** Every successful reply had
  `message.content` as an array of `thinking` then `text` chunks, never a
  string. Item 7 of Mistral Transport rejects arrays, so each reply would fail
  as `envelope`. The `reasoning_effort` values `low`, `medium`, and `high` are
  accepted; `none` is rejected with HTTP 400 for this model.
- **Reasoning tokens count against `max_tokens`.** With the real request at
  `max_tokens: 4096`, six of six fixture batches (2 to 8 units) used 4,095
  reasoning tokens, returned only a `thinking` chunk, and stopped with
  `finish_reason: length`. At 16,384, seven of seven complete replies stopped
  with `stop`, using 4.1k to 8.0k completion tokens (3.2k to 7.0k reasoning).
  Calls took 58 to 101 s at default effort, against the current 120 s request
  timeout, so a reply near the new cap would time out.

### Decisions

1. **Request.** Add `top_p: 1` to the fixed request, beside `temperature: 0`,
   for every model. Send no `reasoning_effort`: only reasoning-capable models
   accept it (this one rejects `none`), and M1 stays model-agnostic. A
   configurable effort is a later config change, not part of this amendment.
2. **Content shapes.** `message.content` is a nonempty string, as today, or a
   bounded array of chunks. Each chunk is a plain object with a string `type`.
   A `thinking` chunk is ignored: its content is never read beyond its type,
   and is never parsed, returned, logged, or placed in diagnostics. A `text`
   chunk must carry a string `text`. Any other chunk type, a non-object chunk,
   or a `text` chunk without a string is an `envelope` failure. At most 64
   chunks are accepted. The `text` chunks, concatenated in order, are the
   content for every later check. Reasoning output is untrusted model text
   derived from untrusted evidence, like any other reply.
3. **Finish reasons.** Validate chunk shape first, then classify. A well-formed
   array with `finish_reason: 'length'` is the distinct truncated outcome,
   including a reply with only a `thinking` chunk. A `stop` reply needs a
   nonempty concatenated `text`; an array with no usable `text` is `envelope`.
   Item 8's string rules otherwise stand. `tool_calls` stays null or empty.
4. **Budgets.** The completion-token budget rises from 4,096 to
   **`limit:analysis.completionTokens`**, at its 2026-11-12 value about twice
   the largest observed completion (8.0k). The per-request timeout rises from
   120,000 ms to **`limit:analysis.requestTimeoutMs`**: at the observed 70 to
   75 tokens per second, a reply that uses the full cap at its 2026-11-12
   value takes about 230 s. The observed-bytes
   ceiling `limit:analysis.responseBytes` follows the stated formula:
   `limit:analysis.completionTokens` times
   `limit:analysis.maxTokenEscapedBytes`, plus
   `limit:analysis.responseEnvelopeBytes`. The token bound is the longest
   vocabulary token after JSON string escaping, so no separate escape
   multiplier applies (L11, #383). Each remains clipped
   to the caller's remaining analysis time, and M2's
   `limit:analysis.maxAnalysisMs` analysis maximum, `limit:analysis.maxCalls`
   call cap, and `limit:analysis.maxConcurrentCalls` concurrency do not change.
   Request bytes, units per batch, and every input bound stay as they are.

   Amended (L11, exit decision D10(a); approved by the maintainer on 2026-11-28,
   [#383](https://github.com/andrewpucci/dependency-update-advisor/issues/383)):
   `limit:analysis.responseEnvelopeBytes` keeps its value as a `safety`
   bound. Its largest legitimate use is the documented chat completion
   fields at their bounds, a few kilobytes, and the rest covers fields
   Mistral may add. No real reply is recorded.
   Output cost per call roughly doubles to triples; that is accepted.

5. **No other change.** Outcomes, categories, diagnostics, redirect and
   credential rules, the single-request rule, and the inner-document validator
   are unchanged. This amendment adds no failure category and no diagnostic
   field.
6. **Supersedes when implemented.** Item 3 of Mistral Transport gains
   `top_p: 1`. Item 5 and item 7 are narrowed by decisions 2 and 3: the clause
   "Reject null, arrays/content chunks" becomes "reject null and any array that
   decision 2 does not accept". The resource-ceiling rows for completion
   tokens, per-request timeout, and observed response bytes take the values in
   decision 4, and the "retain the baseline" reasons are replaced by this
   evidence. `ANALYSIS_LIMITS` in `src/analysis/contract.ts`, the request in
   `src/analysis/projection.ts`, and the parser in `src/analysis/mistral.ts`
   change with them, as do the tests that assert the old request, string-only
   content, or the old limits.
7. **Fail-closed preservation.** A reply that is not one string or one accepted
   chunk array still fails, no reasoning text reaches a result, and an
   incomplete or invalid reply still yields no assessment.

### Required checks

Write each check first and show it failing on the prior code.

- **Request.** The projected request equals the exact expected object,
  including `top_p: 1`, `temperature: 0`, and `max_tokens` set to
  `limit:analysis.completionTokens`, and has no `reasoning_effort` key.
- **Content table.** Through the real transport with an injected fetch:
  a nonempty string; `[text]`; `[thinking, text]`; `[text, thinking]`; several
  `text` chunks concatenated in order; `[thinking]` with `stop`; `[]`;
  `[thinking]` with `length` (truncated); an unknown chunk type; a chunk that
  is not an object; a `text` chunk with a non-string `text`; 65 chunks; and
  `null`. Each maps to the stated outcome, and a sentinel placed in a
  `thinking` chunk never appears in the result, its diagnostics, or an
  error.
- **Limits.** The three limit values, the formula relation between response
  bytes and completion tokens, and the clipping of the timeout to the
  remaining analysis time are asserted; an out-of-range value is `budget`.
- **Inner document.** A valid review document in the `text` chunk passes the
  unchanged validator and reaches `validated`.
- **Live verification.** After implementation, a rehearsal on a Dependabot PR
  reaches `complete` or names a reason, and the result, run, and revision are
  recorded on #309. This needs the repository secret and is not a CI check.

Named mutations that must each fail a test: dropping `top_p`; sending
`reasoning_effort`; accepting an unknown chunk type; returning `thinking` text;
treating a thinking-only `stop` reply as valid; classifying a thinking-only
`length` reply as `envelope`; concatenating chunks out of order; leaving any of
the three limits at its old value; and computing response bytes without the
formula.

### Amendment Boundaries

- **Always:** keep the single request, the redirect and credential rules, and
  fail-closed envelope validation; discard `thinking` content unread.
- **Ask first:** send `reasoning_effort` or any other new request field;
  change the budgets again; add a chunk type, failure category, or diagnostic
  field; or change the configured model.
- **Never:** return, log, or render reasoning text; fall back to another model
  or provider; retry inside M1; or publish an unvalidated reply.

### Open Questions

- **Timeout.** `limit:analysis.requestTimeoutMs` covers a full-cap reply on the
  observed throughput. A lower value (for example 180,000 ms) saves little and
  risks `deadline` failures on slow replies. Best guess:
  `limit:analysis.requestTimeoutMs`.
- **Cost.** Per-call output rises to about 4k to 8k tokens. A non-reasoning
  pinned model in the R1 consumer config would avoid both the cost and the
  chunk handling, but it was not tested, and `top_p: 1` is still required. Best
  guess: proceed with this amendment and leave the model choice as is.

## Reference Category Revision (#413)

**Status: approved by the maintainer, 2026-12-16,** after the fresh-context
review recorded on
[its pull request](https://github.com/andrewpucci/dependency-update-advisor/pull/555#issuecomment-7795481903).
Approval includes the lower maximum of the configured excerpt setting in
decision 3. **Implemented** in
[PR #559](https://github.com/andrewpucci/dependency-update-advisor/pull/559),
merged 2026-12-17; the live remeasure passed the criterion under Open
Questions
([record](https://github.com/andrewpucci/dependency-update-advisor/issues/413#issuecomment-7829975786)).
Scoped to
[#413](https://github.com/andrewpucci/dependency-update-advisor/issues/413),
its second acceptance item. It changes the fixed system message (item 10 of
[Single-Batch Input and Projection](#single-batch-input-and-projection)) and
the limits that derive from its size. It replaces no approved sentence in this
spec, and it changes no validation rule. Effort tier: L, because it changes
the approved M1 request, and `limit:analysis.unitBytes` and the limits
derived from it move with it.

### Evidence (#413)

A local diagnostic in the R1 replay harness, outside the repository, walked
every model reply with the same checks as M1 validation without stopping at
the first failure. It recorded field paths and failure kinds only. The
sanitized breakdown is on
[#413](https://github.com/andrewpucci/dependency-update-advisor/issues/413#issuecomment-7794227912):
a fresh no-write run on `b466ab5` with the #412 replay input, live model, 14
calls.

- All 32 unresolved units were rejected as `reference`, in 4 batches of 8. The
  diagnostic accounted for all 32 and found no failure in a validated reply.
- Every failure was the `category` of a source reference: 21 references in 12
  units. The other 20 units had no failure and were rejected with their batch,
  as item 1 of [Identity, references, and policy](#identity-references-and-policy)
  requires.
- 16 references named a source's kind (`metadata`) where the member's
  `upstream` evidence key listed the source and no finding cited it, so only
  `upstream` was accepted.
- 5 references named a finding's subject (`vulnerability`, `installScript`)
  for a source that a finding cited but no evidence key listed, so only the
  source's kind was accepted.

The request already shows the model each member's evidence keys with their
source aliases, each source's kind, and each finding's references. The prompt
says only that the category is the "projected evidence category" and that "For
finding/inventory references the category may be the source's own kind". The
model applied the exception where it doesn't hold, and used a finding's
subject where the exception was the only valid label. The validator matches
item 2 of Identity, references, and policy, so it is not stricter than this
spec.

### Decisions (#413)

1. **Prompt rule.** In the fixed system message, the sentence "For
   finding/inventory references the category may be the source's own kind."
   becomes:

   > Category is the member's evidence key whose sourceIds list the source.
   > Only if no key lists it, use the source's top-level kind, and only when a
   > unit finding for that member cites it or it is the sourceId of the cited
   > side (base is from, head is to). Never name a key that does not list the
   > source. Do not cite a source no category fits.

   Every category this rule picks passes the validator's category check. It
   names the evidence key whenever one lists the source, though the validator
   also accepts the source's kind there when a finding or the cited side links
   it. The member, source, and side checks are unchanged. "Top-level kind" is
   the source's `kind`, not its `provenance.kind`, which can also read
   `upstream`. A finding's kind is not banned outright: `vulnerability` and
   `malware` are both finding kinds and evidence keys, and a finding-backed
   blocker must cite its source under the key that lists it.

2. **Validation unchanged by this revision;** the
   [citation repair amendment](#citation-repair-amendment)
   later changed it. `src/analysis/validation.ts`, the reference checks
   in [Identity, references, and policy](#identity-references-and-policy), and
   whole-batch rejection stay as they are, so no citation that fails today can
   pass after this revision.
3. **Fixed request size.** The rule adds 262 UTF-8 bytes to the system message,
   with no character that JSON escapes. `ANALYSIS_REQUEST_TEXT.fixedBytes` in
   `src/limits.ts` rises by the same amount, and with it
   `limit:analysis.fixedRequestBytes`. `limit:analysis.unitBytes` is half the
   request cap less that fixed part, so it falls by 131 bytes, and every limit
   derived from it (`limit:packet.contextBytes`,
   `limit:context.maxSourceContextBytes`, `limit:packet.textBytes`,
   `limit:analysis.sourceBytes`) follows its existing formula.
   `limit:analysis.requestBytes` and every configured default are unchanged.
   One consumer-visible ceiling moves: `limit:packet.excerptCodeUnitsMax`, the
   hard maximum of the configured `limits.coverage.excerptCodeUnits` setting,
   falls by one code unit, so a consumer config at the old maximum would be
   refused. That is a configured-limit change under Ask first, so approving
   this revision approves it. The
   figures quoted for the 256,000-token reading in the
   `analysis.model.contextTokens` entry are recomputed.
4. **Supersedes when implemented.** The prompt sentence in
   `src/analysis/projection.ts`; `ANALYSIS_REQUEST_TEXT.fixedBytes`; the pinned
   batch IDs, request bytes, and hashes in `src/analysis/contract.test.ts`
   (the batch identity covers the analysis limits, which decision 3 moves);
   the derived-value assertions in `src/analysis/bounds.test.ts` and
   `src/limits.test.ts`; `docs/budget-guide.md`, regenerated with
   `npm run limits:guide`; the register descriptions of
   `packet.excerptCodeUnitsMax` and `packet.facts`, which quote values that
   move and which `npm run check:limits` does not check; and the built action
   in `.github/actions/dependabot-review/dist/`, which carries the old
   sentence and register text and is rebuilt from the source.

### Required checks (#413)

Write each check first and show it failing on the prior code.

- **Exact prompt.** The request's system message contains the rule in decision
  1 and not the replaced sentence, and the pinned request bytes and hashes
  match the new prompt.
- **Rule matches the validator.** An offline test computes, from the wire
  projection alone, the category the rule in decision 1 picks for every
  member, source, and side in the analysis fixtures. Through the real
  validator, it tries every candidate category for that triple: the member's
  evidence keys, the source kinds, and the finding kinds. Where some candidate
  is accepted, the rule's pick is one of them. Where the rule picks none, no
  candidate is accepted. A triple that no candidate passes, because a member,
  source, or side check fails, is out of scope for this check. The fixtures
  must include an inventory file of the cited side, and a source that a unit
  finding cites but no evidence key lists (the `security-fix` scenario has
  one). Named mutations that must each fail it: dropping the inventory-side
  clause from the rule function; dropping the finding clause; and changing
  the validator's accepted categories without changing the rule.
- **Validator untouched.** The implementation diff leaves
  `src/analysis/validation.ts` and its tests unchanged.
- **Limits.** `npm run check:limits` passes, and the derived values in decision
  3 are asserted.
- **Live remeasure.** No offline test can show that the model follows the rule.
  After merge, a local R1 replay with the #413 diagnostic, on the same input,
  records its breakdown on #413. It must report the diagnostic complete, with
  no drift. Its pass criterion is resolved under Open Questions below.

### Amendment Boundaries (#413)

- **Always:** keep validation and whole-batch rejection unchanged; record only
  field paths, failure kinds, and counts from a replay.
- **Ask first:** add a per-source category to the projection; change any
  reference check; reject per unit or drop citations; change a configured
  limit.
- **Never:** accept a citation the validator rejects today, which the
  [citation repair amendment](#citation-repair-amendment) later allowed for two
  mistakes; record model text, aliases, URLs, or payloads from a replay.

### Open Questions (#413)

- **Prompt or projection.** A per-member list of each source's citable
  category in the projection would not rely on the model applying a rule. It
  adds bytes for every member and source, and needs the same side logic in
  data. **Resolved 2026-12-16:** the maintainer chose the prompt rule. The
  projection field stays the fallback if the remeasure doesn't pass, and
  adding it is still Ask first.
- **Remeasure criterion.** Replays vary: three fresh runs on this input left
  8, 24, and 32 units unresolved, and the recordings had 21 and 32 `reference`
  rejections. **Resolved 2026-12-16:** the maintainer chose this criterion. One
  replay passes when its `category` failures total
  at most 5 (a quarter of 21) and fewer than 32 units are rejected as
  `reference`; a second replay is run only if the first misses.

## Citation Repair Amendment

**Status: approved by the maintainer, 2026-12-29. Implemented. The first
run of its live check failed on two rules it does not repair; see the
[Uncitable Sources Amendment](#uncitable-sources-amendment). With both
amendments, two runs passed the same day.** Effort tier: L,
because it changes approved validation rules. It
loosens reference checks, which [Boundaries](#boundaries) here and in the
[provider contract](SPEC-analysis-providers.md) list under Ask first; the
approval covers that. One fresh-context review covered the first draft and
found five blocking problems, which the approved text fixes. A second reviewed
the implementation; it led to the last clause of decision 3 and two checks.

### Repair problem and evidence

One bad citation rejects a whole batch, and M2 retries a rejected batch once. A
small PR rarely meets this. A large PR needs many replies, and it fails if any
batch is rejected twice.

Observed on 2026-12-29, on one consumer PR with 164 changes, at `67819285`.
Each run made 21 first-pass calls before any split:

| Run            | First replies rejected | Result                                     |
| -------------- | ---------------------- | ------------------------------------------ |
| Live, first    | 1, as `reference`      | Its retry ran out of time; 8 units lost    |
| Live, second   | 4, as `reference`      | 3 retries accepted, 1 rejected; 8 lost     |
| Local no-write | 1, as `reference`      | Its retry was accepted; all units assessed |

Only the local run used a diagnostic that names the broken rule. Two mistakes
are known:

- **Wrong `kind`.** In the local run, all 24 references in the rejected reply
  had a `kind` that was neither `source` nor `context`. The diagnostic checks
  nothing else in such a reference, so whether these would pass with the right
  `kind` is not known.
- **Wrong `side`.** In two earlier runs, on two other PRs, the only failures
  were references that named the wrong `side` of an upstream source ([#413
  record](https://github.com/andrewpucci/dependency-update-advisor/issues/413#issuecomment-7829975786),
  [retry amendment
  status](SPEC-analysis-batches.md#rejected-reply-retry-amendment)).

Not known: which rule the live rejections broke. These runs are too few to give
a rejection rate. The local run also ended `incomplete-evidence` with every
unit assessed. Its cause was not recorded, and this amendment does not address
it.

Both fields repeat what the rest of the reference already says. The two
reference types have different fields, so the fields give the `kind`. A source
often covers one side of a member, so the source and member give the `side`.

### Repair decisions

These rules apply to every reference list: assessment reasons, blocker evidence
and follow-ups.

1. **`kind` comes from the fields.** A reference with exactly the fields
   `kind`, `sourceId`, `memberId`, `side` and `category` is a source reference.
   One with exactly `kind`, `contextId` and `memberId` is a context reference.
   The value of `kind` must be a string and is otherwise ignored. A missing or
   non-string `kind`, or any other set of fields, is rejected as `schema`.
2. **A swapped `side` is corrected only when the other side is right.** `side`
   must be `base` or `head`; any other value is rejected as `reference`, as
   today. If the reference passes every check with the side it names, it is
   unchanged. If it fails, and the same reference with the other side passes
   every check, it gets the other side. Otherwise the reply is rejected.
3. **A corrected side is visible.** The validated reference records that its
   side was corrected. Wherever the comment shows that citation, it adds "(old
   version)" for `base` or "(new version)" for `head` after the link. Without
   this, a reader could not tell: reasons and blocker evidence show only a
   source's title, and many sources have the same title for both versions. A
   source already shown this way is not listed again without the note: every
   citation of it in the same line has the note, including a link the renderer
   adds itself.
4. **Equal references are merged.** After repair, the first of any equal
   references in a list is kept, with the note if any of them was corrected.
   This also accepts a repeat that no repair caused, which is rejected today.
   The limit on the list's length applies to the list as received.
5. **Nothing else is repaired.** The source, member, context fact and category
   must still pass every check as the model gave them. A repair never picks
   another source, member, fact or category, and never changes a verdict,
   finding, hold or text. One reference that cannot be repaired still rejects
   the whole batch.
6. **Capability advice is not repaired.** Its source is always checked as
   `head`, so notes for the old version still cannot support a new capability.
7. **The prompt, retry rule and limits are unchanged.** A reply is retried only
   if it is still rejected after repair.

**Accepted risk.** A swapped side can mean that the model described one version
and picked evidence for the other. Today that rejects the batch. After this
change the claim is shown, and the note tells the reader which version the
evidence covers. The claim cannot hide a finding or relax the policy, because
both come from the evidence and not from the model. A finding-backed blocker
must still cite its finding's own source.

### Repair options compared

| Option                                            | Fixes the known mistakes | Cost or risk                                                                      |
| ------------------------------------------------- | ------------------------ | --------------------------------------------------------------------------------- |
| **Repair `kind` and `side`, with a visible note** | Both                     | Accepts some replies that are rejected today; a small renderer change             |
| Repair `kind` only                                | One                      | No reader-facing risk; swapped sides still cost a retry, or the review            |
| Prompt change                                     | Perhaps                  | Changes the request size and derived limits; the prompt already states both rules |
| Retry with the error named                        | Perhaps                  | A second prompt, and another paid call for each rejection                         |
| More retries                                      | Perhaps                  | More calls and time; the same request can fail the same way                       |
| Drop a bad citation, keep the claim               | Both                     | A claim could lose its only evidence without anyone noticing                      |
| Keep valid rows, reject the rest                  | No                       | The review still fails, because some units stay unassessed                        |

### Repair supersession

This amendment changes:

- **This spec:**
  - the intro of [Provider-Neutral Assessment
    Contract](#provider-neutral-assessment-contract), which rejects unsupported
    enum values: a reference's `kind` is the exception;
  - [Identity, references, and policy](#identity-references-and-policy) item 2:
    the side and the reference type are resolved by the rules above;
  - the [closed wire fields](#exported-operations-and-closed-wire-fields):
    `kind` is derived from the fields;
  - the test table row that says invalid references are never "silently
    repaired success": these repairs are the exception; and
  - the [reference category revision](#reference-category-revision-413):
    decision 2 and "Never: accept a citation the validator rejects today"
    describe that revision only, and get a pointer here.
- **[Retry amendment](SPEC-analysis-batches.md#retry-success-criteria)**
  criterion 1: its rejected reply has a citation on the wrong side. It becomes
  a citation with a wrong category.
- **[Comment experience](SPEC-comment-experience.md)**, link and finding
  compaction revision, item 2: citations gain the note in decision 3.
- **The [spec index](README.md)** entry for this spec.
- **Code:** `src/analysis/validation.ts`, `src/reporting.ts` and the built
  action.
- **Tests that state the old rule:**
  - `src/analysis/contract.test.ts`: the attribution test's `side: 'base'` case
    is now accepted as `head`. Its other four cases still fail.
  - `src/analysis/reference-category.test.ts`: the rule is compared on the side
    as named, and a corrected side is checked against it. Its pinned counts do
    not change, which shows that nothing else is newly accepted.
  - `src/assessment.test.ts`: the `citing` helper uses a wrong side to get a
    reply rejected. It uses a wrong category instead.

### Repair checks

Write each check first and show it failing on the prior code.

- **Kind.** Every source and context reference in the analysis fixtures is
  accepted with an invented `kind`, and with the other type's `kind`. Its
  result equals the result with the right `kind`. A missing or non-string
  `kind`, a missing field and an extra field each fail as `schema`.
- **Side.** For every member and source in the fixtures, and for both sides,
  the result matches an independent rule written in the test: the named side if
  it passes, else the other side if that passes, else rejection. Add fixtures
  where none exist: an added package, a removed package, and a source that
  covers both sides. An invented side still fails.
- **Every list.** A repaired `kind` and a repaired `side` are each accepted in
  a reason, in blocker evidence and in a follow-up.
- **Same line.** The note is on every citation of the source in a line: a
  finding's own source, which the line links again; two claims of one blocker;
  and two members that cite one file.
- **Note.** A corrected citation shows the right note in each of those three
  places, for a source whose two versions have the same title. A line with
  no corrected citation has no note and is unchanged from today.
- **Repeats.** Equal references, with and without a repair, give one reference,
  and the note survives in either order. References that differ in any one field
  are all kept. A list over the limit fails even if
  merging would shorten it.
- **Limits of the repair.** An unknown source, a source of another member, an
  unavailable source, a wrong category and a wrong context fact each still
  fail, with a right or a wrong `kind` and `side`. The
  [Uncitable Sources Amendment](#uncitable-sources-amendment) tests the
  unavailable source in the validator, because most are no longer sent.
- **Capability.** Add a fixture whose anchor lists a source covering only
  `base` under its `upstream` evidence. A capability that cites it fails, with
  everything else valid.
- **Whole batch.** A reply with one repairable and one unrepairable reference
  is rejected, and M2 retries it once.

Named mutations that must each fail a check: skip the category check on a
repaired reference; swap a side that already passes; repair a capability's
side; repair only reasons; omit the note; drop the note when merging; ignore an
extra field when deriving `kind`.

**Live check.** No offline test shows how often the model makes these mistakes.
Before a consumer re-pins, two no-write runs review the PR above with the
diagnostic. They pass when both runs assess every unit. Record, for each run,
the repairs by field, every rejected reply by rule, and the reason if a run
ends `incomplete-evidence`. If a run fails on another rule, this amendment was
not enough, and the next step needs its own decision.

### Repair boundaries

- **Always:** run every existing check on the repaired reference; reject what
  these rules do not allow.
- **Ask first:** repair any other field; drop a citation; accept part of a
  reply; change the prompt or the retry rule.
- **Never:** repair a citation without the note when its side changed; record
  model text, aliases, URLs or payloads from a run.

### Repair open questions

1. **Should the log name the broken rule?** On 2026-12-26 the maintainer chose
   the category only, and to add the rule [if `reference` rejections
   continue](SPEC-analysis-batches.md#retry-resolved-questions). They have
   continued. Recommendation: decide after the live check, as a separate
   change, because it also changes M1's result type and the log line.

## Uncitable Sources Amendment

**Status: approved 2026-12-29, implemented. The live check passed the same day.**
Effort tier: L, because it changes the approved M1 request.

### Uncitable problem and evidence

A failed lookup leaves a source with the status `unavailable`. Before this
amendment, the request listed that source under the member's evidence key, like
any other. The prompt says to use the evidence key "whose sourceIds list the
source". The validator then rejected the citation, because an unavailable
source supports no claim. So a model that followed the prompt could lose its
whole batch, and nothing in the prompt warned it.

- **Live.** On 2026-12-29 the first live check of the [citation repair
  amendment](#citation-repair-amendment), a no-write run at `214e942d` on one
  consumer PR with 164 changes, assessed 157 of 165 units. One batch of 8 was
  rejected twice: first as `policy`, because follow-ups did not match the
  verdict, and then as `reference`, for 6 citations of unavailable sources. The
  diagnostic found no other failure in the second reply, and no reply in the
  run needed a repair.
- **Offline.** In 20 variants of the analysis fixtures, all 718 listings of an
  available source under an evidence key can be cited on some side, and none of
  the 198 listings of an unavailable source can.

Not known: whether the 6 live citations were of listed sources, because the
diagnostic did not record it, and how often this caused earlier rejections,
whose rule was not recorded.

### Uncitable decisions

1. **The request leaves out listed unavailable sources.** This means a source
   with the status `unavailable` that an evidence entry of a batch member, or
   an ecosystem's coverage entry, lists. It is not in `sources` and gets no
   alias. No `sourceIds` list names it: not a member's or a unit's evidence, a
   policy rule, gap or unchecked signal, or coverage. An `upstream` entry that
   is `unneeded` does not count, because the request does not show it. If a
   source belongs to several batch members, one listing is enough to leave it
   out; collectors give each failed lookup one member.
2. **The gap stays visible.** Every evidence and coverage entry keeps its
   `status` and `reasons`, also when its `sourceIds` list becomes empty.
   Ceilings, rules, gaps and holds are unchanged.
3. **An unlisted unavailable source stays in `sources`, with its reasons.**
   Nothing else in the request reports it. Examples are a failed base-side
   advisory lookup, where the `vulnerability` entry covers only the proposed
   version, and a failed license read. The prompt already forbids citing one,
   because no category fits it.
4. **Nothing else is left out.** Partial sources stay. Any other ID without an
   alias, whether it is missing from the packet or belongs to a source outside
   the batch, still fails projection.
5. **Validation is unchanged.** The check that a source is not unavailable
   stays as defense in depth. A model that names a source it was not shown is
   rejected as an unknown alias.
6. **The prompt and configured limits are unchanged.** Aliases, request bytes
   and batch identities change for any batch that had such a source. Smaller
   requests can only mean fewer splits for size. `IDENTITY_VERSION` stays as it
   is, because the identity already hashes the projection.

**What the model no longer sees:** the kind and the separate reasons of each
listed failed lookup. In every fixture, each entry that lists such a source
already has all its reasons. A failed lookup has no URL, title, text, version
or side. The coverage source for unread npm or uv roots does have a repository
and commits, and its reason is in the coverage entry.

**Remaining risks.** The model can still cite an unlisted unavailable source,
against the prompt, and lose the batch. The fixtures have 53 of these, against
198 listings removed. The model may also cite an available source that does not
fit a claim about missing evidence. That is possible today too, and validation
still checks every citation.

### Uncitable options compared

| Option                                      | Removes the trap       | Cost or risk                                                             |
| ------------------------------------------- | ---------------------- | ------------------------------------------------------------------------ |
| **Leave out listed unavailable sources**    | Yes, for every listing | Changes the request; unlisted ones can still be cited against the prompt |
| Leave out every unavailable source          | Yes                    | Hides failures that no evidence entry reports                            |
| Add a prompt rule against citing them       | Perhaps                | Relies on the model obeying; a larger prompt lowers derived limits       |
| Leave them in `sources`, out of `sourceIds` | Mostly                 | The model still sees an alias it can never use                           |
| Accept the citation                         | Yes                    | A failed lookup would support a claim                                    |
| Drop the bad citation, keep the claim       | Yes                    | A claim could lose its only evidence without anyone noticing             |

### Uncitable supersession

This amendment changes:

- **[Single-Batch Input and Projection](#single-batch-input-and-projection)**
  items 3 and 5: relevant sources, and the retained source status and reasons,
  no longer include a listed unavailable source.
- **[Citation Repair Amendment](#citation-repair-amendment)**, "Limits of the
  repair": its unavailable-source case is tested in the validator, as below.
- **`src/analysis/projection.ts`** and the built action.
- **Tests that state the old request:**
  - `src/analysis/contract.test.ts`: the pinned identities and request sizes of
    batches that had an unavailable source.
  - `src/analysis/reference-category.test.ts`: the pinned `outOfScope` count
    falls, because it counted listed unavailable sources. The other counts do
    not change.
  - `src/citation-repair.test.ts`: the unavailable-source case has no alias to
    cite. The Validator check below replaces it.
- **The [spec index](README.md)** entry for this spec.

### Uncitable checks

Write each check first. Show "No dead ends" and "Nothing dangles" failing on
the prior code. The others already pass there, so show each failing on its
named mutation.

- **No dead ends.** For every fixture mode, plus added, removed and declared
  packages and failed lookups: every source listed under a member's evidence
  key is accepted by the validator under that key, on some side. The set must
  include members with unavailable sources in the packet.
- **Nothing dangles.** Every ID in every `sourceIds` list of the request names
  a source in `sources`, and no named source is unavailable.
- **Gaps survive.** For every member, unit link, policy rule, policy gap,
  unchecked signal and ecosystem, the `status` and `reasons` in the request
  equal those of today's request. This includes an entry whose sources are all
  unavailable, and one that keeps some.
- **Reasons survive.** The reasons of every unavailable source that today's
  request shows are in every entry that listed it or, if none did, in
  `sources`. Include a failed base-side advisory lookup and a failed license
  read. Also include a source shared by two members and listed only by the one
  outside the batch: it stays in `sources`.
- **Partial sources stay.** A partial source is still listed and can be cited.
  No analysis fixture mode has one, so add one.
- **Validator.** Take a citation that passes. In a copy of the snapshot, change
  only its source's `status` to `unavailable`, keeping its provenance and
  alias. The same reply now fails as `reference`. A real failed lookup is not
  enough here, because it has no provenance and a later check also rejects it.
- **Unknown IDs.** A `sourceIds` entry fails projection when it names no source
  in the packet, and when it names an available source outside the batch.

Named mutations that must each fail a check: leave out partial sources; leave
out unlisted unavailable sources; count a listing by a member outside the
batch; drop a left-out source's reasons from its entry; leave the ID in one
kind of list; drop an entry, or a rule's evidence, whose list is empty; turn an
entry with an empty list into `available`; ignore an ID that is not in the
packet; ignore an ID outside the batch; remove the validator's check.

**Live check.** It joins the citation repair's live check: before a consumer
re-pins, two no-write runs on the PR above, with both amendments, must each
assess every unit. Record, for each run, every rejected reply by rule, whether
a cited unavailable source was listed, and whether follow-ups were missing or
came with a `merge` verdict. The `policy` rejection above is not addressed
here. If it stops a run, it needs its own decision.

**Live result.** On 2026-12-29 two no-write runs at `c9a6d41f` on that PR each
assessed all 165 units:

| Run    | Calls | Rejected replies | Citation repairs | Time  |
| ------ | ----- | ---------------- | ---------------- | ----- |
| First  | 21    | 0                | 0                | 692 s |
| Second | 21    | 0                | 0                | 703 s |

No reply cited an unavailable source or broke the follow-up rule. No reply
needed a citation repair, so these runs don't show that repair working live.
Nothing prevents another follow-up mismatch. Both runs still ended
`incomplete-evidence`; the first blocking gap their comments name is an install
script mismatch on a removed package, which neither amendment covers.

### Uncitable boundaries

- **Always:** keep the status and reasons of every gap in the request.
- **Ask first:** leave out any other source, including an unlisted unavailable
  one; change the prompt; change a verdict or follow-up rule.
- **Never:** present missing evidence as complete.

## Unit Size Amendment

**Status: approved by the maintainer, 2026-12-31, implemented. The live check
is outstanding.** Effort tier: L, because it changes an approved limit.

### Unit size problem and evidence

`limit:analysis.unitBytes` refused any unit over half the request cap, because
JSON escaping can at most double a unit's bytes. Real text grows far less, so
the cap refused units whose request fits.

On 2026-12-31 a live review of one public consumer PR at `8587bb51` ended
`incomplete-evidence`, because one direct group of 13 changes was refused with
`budget`. The evidence was collected again and measured offline:

| Group of 13 changes              | Bytes   | Cap     |
| -------------------------------- | ------- | ------- |
| Projection, before JSON escaping | 163,369 | 120,585 |
| Serialized request               | 190,096 | 245,755 |

Upstream excerpts were 31,366 of those bytes. With every excerpt cut to one
byte, the unit was still over its cap.

### Unit size decisions

1. **The request cap alone decides.** Preparation no longer refuses a unit for
   its own bytes. `limit:analysis.requestBytes` is measured on the final
   serialized body, at preparation and again before the request is sent.
2. **A unit that is too large is still refused before any call.** A unit whose
   own request is over the request cap is `unavailable` with `budget`. A batch
   over it is split first. Nothing is shortened or left out to make it fit.
3. **No limit value changes.** `limit:analysis.unitBytes` stays in the register
   because `limit:packet.textBytes` and `limit:packet.contextBytes` derive from
   it. It is no longer a field of the limits a caller passes to preparation.
4. **Requests are unchanged.** A batch that was prepared before has the same
   request bytes. Its batch identity changes, because the identity hashes the
   caller's limits. `IDENTITY_VERSION` stays as it is.

**Remaining risk.** Larger units now reach the model. A reply that is cut off or
times out for a lone unit leaves it `unavailable`, as before.

### Unit size options compared

| Option                               | Fits the group above | Cost or risk                                         |
| ------------------------------------ | -------------------- | ---------------------------------------------------- |
| **Let the request cap decide**       | Yes                  | Larger requests reach the model                      |
| Raise `limit:analysis.unitBytes`     | Yes                  | Moves every limit derived from it; still an estimate |
| Shorten excerpts until the unit fits | No                   | The rest of the unit alone is over the cap           |
| Split a direct group                 | Yes                  | Breaks the rule that a proven group is one decision  |

### Unit size checks

- A lone unit over `limit:analysis.unitBytes` whose request fits is prepared
  with all its members and findings. It is accepted at exactly its own request
  size and refused with `budget` one byte below. Fails on the prior code.
- A batch over the request cap that holds such a unit is split without a
  truncation split, and every unit is assessed. Fails on the prior code.
- A unit whose own request is over the cap is never sent, and the units that
  shared its batch are assessed.
- The pinned request sizes and hashes, and every register value, are unchanged.

**Live check.** Before a consumer relies on this, one review of the PR above
must assess every unit.

## Outcomes, Budgets, and Diagnostics

The single-batch result distinguishes validated success, length truncation,
invalid preparation, pre-request unavailability, and attempted failure. Carry
the batch/unit identities when preparation established them, plus a fixed
failure category and whether a request was attempted. No failure variant
contains raw content or usable assessments. Keep the original trusted
inventory/policy available independently of this result.

Categories distinguish configuration/credential, projection/budget, cancellation
or deadline, transport, HTTP class (`http-auth`, `http-rate-limit`,
`http-server`, `http-other`), media type, response size/encoding, envelope,
inner JSON, assessment schema/reference/policy, and length truncation. Public
reasons and next actions come from fixed safe templates, never exception
messages, provider error bodies, response headers, or supplied text.

M2 maps attempted failures to explicit unavailable/rejected states and
pre-request exhaustion to unattempted states for every affected unit. It may
split only a length-truncated multi-unit batch; one-unit truncation stays
unavailable. It must retain all other validated batches and use
`summarizeDecisionCoverage` with the same config/time. A verified blocker
survives even if every call fails; otherwise unresolved units prohibit a merge
recommendation. A valid single-batch response alone grants neither complete
PR coverage nor successful current-head execution.

Planning must select and record initial numeric limits for source/unit/batch
bytes, text/list/assessment fields, response bytes, completion tokens, and
per-request timeout. M2/W2 own cumulative requests, concurrency, and the
shared deadline/publication reserve. The baseline's 4,096-token completion
limit and 120,000 ms request timeout are comparison inputs, not new approvals.
The response-byte limit must admit a complete reply at the chosen completion
token limit plus envelope overhead, using a recorded bytes-per-token
allowance; otherwise a valid `stop` reply fails as oversized.
Existing C2/T4 ceilings remain upper bounds. Lock chosen values with exact
boundary tests; this draft does not invent performance or coverage thresholds.

Emit or return only allowlisted, bounded diagnostics: provider, validated
selected model, reviewed head, unit/member counts, attempt flag, and fixed
failure category. Do not log payloads, source lines, secrets, arbitrary IDs
or paths, parser/error text, provider metadata, or request/response bodies.
Use synthetic sentinels to check logs, result errors, and diagnostics. Never
persist raw model data in public fixtures or comments.

## Code Style

Use camelCase, discriminated outcomes, explicit string unions, and pure
projection/validation helpers. Inject transport and clock for deterministic
tests. Keep Mistral envelope handling outside the common assessment validator.
The intended reference check is:

```ts
const unit = batch.unitsByAlias.get(assessment.unitId);
if (!unit) return { ok: false, category: 'reference' };
```

This illustrates style, not an implemented signature. Do not hide failure in
an empty successful array or use a thrown parser message as a public reason.

## Commands and Verification

The repository already provides these commands:

```sh
npm ci
npm run lint
npm run format:check
npm run check
npm test -- --run
```

For this documentation-only draft, run:

```sh
npm run lint:md
npm run format:check
git diff --check
```

No `npm run build` script exists yet; A1 owns packaging. Focused M1 commands
can be recorded when their test files exist. Run the four implementation
quality checks on the same exact revision and record results in the relevant
issue/PR, with environment, warnings, and omitted checks. Do not claim a live
model request or workflow integration from mocked tests.

## Testing Strategy and Success Criteria

Use synthetic packets, eligible context, and provider-shaped responses. Mock
HTTP/streams and clocks; default tests require no key, live API, paid call,
consumer checkout, dependency installation from PR content, or external write.
Behavior changes must leave checks that would catch their intended defect.

| Required scenario                                                                 | Observable acceptance                                                                                                                                          |
| --------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Missing/invalid config, model, or credential                                      | No request, no fallback, safe classified failure.                                                                                                              |
| Explicit configured model and named credential                                    | Exactly one POST to the fixed endpoint; the actual request uses only that model/key and fixed headers/options.                                                 |
| Redirects, including to a hostile host                                            | No follow-up request or credential forwarding.                                                                                                                 |
| C2 opt-out and failed preparation                                                 | Actual serialized request contains no source sentinel under opt-out; failures prevent I/O.                                                                     |
| Real C1/C2/T4/T5/C3 handoff                                                       | A mixed npm/Actions/uv packet forms and projects real units/policy; a mocked valid response returns exactly those units.                                       |
| Grouped unit, standalone unit, additions/removals, declarations, uv variants      | Member/side/root/occurrence identities and gaps survive; group-backed evidence cannot support individual transitive advice.                                    |
| Same URL/path for different members                                               | Wrong attribution is rejected, including a context fact for the wrong dependency in the same file.                                                             |
| Response validated against another snapshot, or after inputs change               | Binding check fails; aliases never resolve to another batch's units, even with equal alias counts.                                                             |
| Long T5/member/source IDs                                                         | The request carries only aliases; a valid aliased response maps back to the exact original IDs.                                                                |
| Missing/duplicate/unknown assessments or fields                                   | Whole batch fails without exposing a partial assessment set.                                                                                                   |
| Policy violation or invented finding/blocker                                      | Rejected; deterministic findings and holds remain independently available.                                                                                     |
| `do_not_merge` with empty, duplicate, or non-hold blockers                        | Rejected without clamping; a unit with no effective hold cannot receive `do_not_merge`.                                                                        |
| Caller-supplied policy evaluation or ceilings                                     | Not accepted; M1's internal C3 evaluation at the supplied time is the only policy binding.                                                                     |
| `use_now`, `consider_later`, and `not_relevant`                                   | Valid source/context/action combinations pass; unsupported classifications and missing/wrong member context fail.                                              |
| ASCII/multibyte text and JSON escaping at limits                                  | Exact UTF-8 source/unit/request/response boundaries pass; overflow fails before unbounded retention or I/O as appropriate.                                     |
| Projection truncation versus required-structure overflow                          | Text shortening is explicit; identity/findings/gaps/ceilings survive, or projection fails intact.                                                              |
| 401/403, 429, 5xx, network failure, cancellation, timeout                         | One attempt at most, no repair call or sleep, no usable assessment, timers/readers released.                                                                   |
| Wrong/missing content type, SSE, invalid UTF-8, oversized/missing-length streams  | Classified failure; observed bytes and body time remain bounded.                                                                                               |
| Valid `stop`, `length`, unknown finish, tools/refusal, wrong choice count/content | Only `stop` plus valid inner content succeeds; only valid `length` reports truncation.                                                                         |
| Maximum-size valid `stop` reply at the completion-token limit                     | Passes the response-byte limit.                                                                                                                                |
| `not_relevant` under disabled, partial, or unmatched context                      | Result retains the member's context status; it is not represented as proven non-use.                                                                           |
| Headers arrive then body stalls; transport ignores cancellation; late response    | Invocation settles within its effective budget and never accepts late output.                                                                                  |
| Malformed/fenced JSON or invalid schema/references                                | Ordinary failure, never a length-split signal or silently repaired success, except the repairs in the [citation repair amendment](#citation-repair-amendment). |
| Blocker plus a failed independent call                                            | Feeding M1 results to real T5/C3 retains the hold and unresolved unit; no PR-level success is inferred.                                                        |
| Hostile evidence instructions and secret/source/model sentinels                   | Cannot alter endpoint, model, schema, references, or policy; no sentinel leaks into diagnostics/errors/logs.                                                   |
| Mutation of caller inputs or returned values                                      | Projection/validation remains bound to its original immutable snapshot.                                                                                        |

The integration fixture exercises M1 and existing exports directly; it does
not implement M2 to claim scheduling/splitting coverage. M2 must separately
verify concurrency, request-count limits, recursive splits, every-unit
accounting, independent successes, and PR aggregation. O1/W2/A1 must separately
verify rendering, freshness/publication, named-secret wiring, and packaging.
Consumer trials, live-provider compatibility, adoption, parity, and cutover
remain separate gates. Mocked success does not certify any of them.

## Boundaries

- **Always:** Validate before transmission and after response, preserve exact
  unit/member/source/context attribution and deterministic policy, bound work,
  honor excerpt opt-out, and return explicit safe failures.
- **Ask first:** Add providers, endpoints, SDK/runtime dependencies, data
  categories, or tools; loosen reference checks; change approved budgets or
  workflow time; amend C1/C2/T4/T5/C3 contracts or disclosure policy.
- **Never:** Execute dependency/model code, forward credentials on redirects,
  infer trust from TypeScript alone, log raw data, retry a failed model call
  inside M1, publish unvalidated text, or claim an incomplete PR is reviewed.

## Approved Planning Selections

The following initial choices were approved with the M1 plan. They do not claim
measured performance or live-provider compatibility. No dependency changes
are proposed. M2/W2 still choose their cumulative budgets and publication reserve.

### Initial resource ceilings

| Limit                                              | Proposed value                                                             | Reason                                                                                                    |
| -------------------------------------------------- | -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Units per prepared batch                           | `limit:analysis.maxUnits`                                                  | Small ordered batches; a proven group remains one unit with all its members.                              |
| Members/sources/findings retained locally          | T4's `limit:packet.changes`/`limit:packet.sources`/`limit:packet.findings` | Preserve the accepted inventory and required findings; no new larger input allowance.                     |
| Upstream excerpt UTF-8 bytes                       | `limit:analysis.sourceBytes` per source                                    | No larger than T4 text; retain truncation metadata.                                                       |
| Repository source excerpt                          | C2's existing `limit:context.maxSourceExcerptCodeUnits`                    | Only already eligible C2 text; its `limit:context.maxSourceContextBytes` total context cap still applies. |
| Serialized projected unit bytes                    | `limit:analysis.unitBytes`                                                 | Not enforced since the [Unit Size Amendment](#unit-size-amendment); other limits derive from it.          |
| Final serialized HTTP request bytes                | `limit:analysis.requestBytes`                                              | Includes prompts, options, escaping, envelope. Refuses an oversized unit; never removes its records.      |
| Completion tokens                                  | `limit:analysis.completionTokens`                                          | Reasoning tokens count against it; live replies used 4.1k-8.0k (2026-11-12).                              |
| Per-request timeout                                | `limit:analysis.requestTimeoutMs` maximum                                  | Live replies took 58-101 s; clipped to the caller's remaining analysis time.                              |
| Content allowance per completion token             | `limit:analysis.maxTokenEscapedBytes` bytes                                | Longest vocabulary token after JSON string escaping, over the tokenizers `mistral-large-latest` may name. |
| Provider envelope allowance                        | `limit:analysis.responseEnvelopeBytes`                                     | Bounded metadata overhead beyond generated content.                                                       |
| Observed response bytes                            | `limit:analysis.responseBytes`                                             | Completion tokens × escaped bytes per token + envelope allowance; input C2/T4 limits remain unchanged.    |
| Model reason/rationale/action/impact text          | `limit:analysis.textBytes` each                                            | Concise per-unit advice; nonempty when required.                                                          |
| Feature text                                       | `limit:analysis.featureBytes`                                              | At most one capability per unit.                                                                          |
| Follow-up description                              | `limit:analysis.followupBytes`                                             | Does not expand the baseline's 280-character bound.                                                       |
| Follow-ups, remediation steps, validation steps    | `limit:analysis.steps` each                                                | Concrete bounded lists; mandatory nonempty lists where required.                                          |
| Blockers, finding references, references per claim | `limit:analysis.references` each                                           | Model explains a bounded subset; all deterministic findings remain outside model ownership.               |

Amended (L11, Q13(a), Q15(a) and Q16(a); approved by the maintainer on
2026-11-27, [#383](https://github.com/andrewpucci/dependency-update-advisor/issues/383)):

- `limit:analysis.requestBytes` derives from the context window of the
  smallest model the default alias can resolve to,
  `limit:analysis.model.contextTokens`, less the completion budget and the
  chat template's `limit:analysis.model.templateTokens`. A Tekken token covers
  at least one byte, so a request at the cap leaves the completion inside the
  window.
- `limit:analysis.unitBytes` is half of the request cap less the fixed
  request, `limit:analysis.fixedRequestBytes`, so a lone unit at the cap fits
  beside the fixed request after JSON string escaping. The run-wide
  projection fields (coverage and the sources it names, context status,
  policy) are not counted, since their packet-bounded worst case leaves no
  room for a unit; a request they push past the cap is refused with `budget`
  before any call.
- `limit:analysis.sourceBytes` copies `limit:packet.textBytes`, and
  `limit:analysis.references` copies `limit:packet.listEntries`.
- A reply's assessment rows are bounded by the units in its request, not by
  `limit:analysis.maxUnits`, which is now an adopter setting.

Apply lower caller-supplied limits when valid; reject larger, non-finite,
fractional, unsafe, or incompatible values before I/O. The response cap must
still cover the selected token allowance and envelope; lowering it requires
lowering the completion-token limit consistently. Per-unit bytes count the
fully serialized unit with its attributable source/context records. Count
deduplicated shared records once in the full batch and in every owning unit's
individual budget. No initial packing or retry logic is added to M1.

The response allowance is sized from the reply, not from T4's input-packet
byte ceiling: the provider nests a JSON document as an escaped string and adds
metadata. It does not enlarge any T4 or C2 input. The heap the concurrent
replies can hold, `limit:analysis.replyHeapBytes`, is instead subtracted from
the runner heap that `limit:packet.bytes` is derived from. The spike must
record whether its observed outputs challenge the allowance; a different
allowance needs review.
Boundary fixtures prove acceptance within this recorded allowance, not a
maximum for every tokenizer or that all eight rich assessments fit
`limit:analysis.completionTokens` tokens.

### Local identity and aliases

Use versioned canonical JSON with object keys sorted by UTF-16 code-unit order
and array order preserved. Hash with Node's SHA-256 over original review and
unit/member identities, the exact aliased projection, trusted model/config,
internal C3 evaluation, fixed epoch time, limits, and prompt/schema version.
The local `batchId` is the lowercase digest, with a version prefix. It never
appears in the prompt or model document; credentials never enter the hash.

Amended (L11, D1(b) batch identity; approved by the maintainer on 2026-11-29,
[#383](https://github.com/andrewpucci/dependency-update-advisor/issues/383)):
the identity is hashed in two steps. `prepareAnalysisRun` hashes the run-wide
inputs once: the inventory, trusted config, C3 evaluation, evaluation time and
limits, with the identity version. Each batch then hashes that run digest with
its own unit selection and exact aliased projection. The prefix becomes `v2:`,
so every `batchId` changes, but each input that identified a batch before
still determines it. Preparing a batch no longer re-encodes the whole
inventory, which made analysis preparation grow with the batch count times
the inventory. The request and its bytes are unchanged.

Use zero-based base-36 indices with prefixes `u`, `m`, `s`, `f`, `h`, and `c`
for unit/member/source/finding/hold/context references. Assign by deterministic
projection order. Map every reference-bearing field, including relationship
proofs and policy traces; do not send T5 proof-key strings with embedded IDs.
Keep exact original identities in detached local maps. Package names, versions,
vetted destinations, and trusted paths remain evidence data, not echo targets.

Seal the prepared handle and maps with module-private ownership rather than
relying on a public TypeScript brand. The adapter captures that exact handle
when sending and consuming its response; attach the local binding to the
normalized result. A local bound reply paired with another batch must fail.
Raw JSON with coincidentally equal aliases has no independent request proof;
do not expose a production API that reassigns arbitrary raw replies to maps.

### Exported operations and closed wire fields

`prepareAnalysisBatch` takes
`{ inventory, config, evaluatedAt, unitIds, limits }`.
It returns either `{ kind: 'prepared', batch }` or a safe failure without a
usable handle. `config` is the trusted C1 result; `evaluatedAt` is epoch
milliseconds. Re-form T5 units from the accepted packet to check supplied
inventory consistency, and call C3 internally. The trusted caller still
establishes T4 provenance; comparing a packet with itself cannot establish it.

`prepareAnalysisRun` takes `{ inventory, config, evaluatedAt, limits }` and
performs those run-wide checks once: detaching the input, parsing the config,
re-forming T5 units, checking limits, and evaluating C3. It returns
`{ kind: 'ready', run }` or the same safe failure shape, where `configuration`
is `unavailable` and every other category is `invalid`. The run handle is
sealed with the same module-private ownership as batch handles, so a
structural lookalike fails as `reference`. `prepareRunBatch(run, unitIds)`
detaches and checks only the unit selection, then projects and returns the
same result as `prepareAnalysisBatch`. For equal inputs both paths produce
the same `batchId`, request, and request bytes. `prepareAnalysisBatch` is now
equivalent to `prepareAnalysisRun` followed by `prepareRunBatch`. M2 prepares
one run per inventory. A run-wide failure, including `budget`, makes every
unit `unavailable` without a call; only a per-batch `budget` failure re-packs.

`analyzeMistralBatch(batch, options, dependencies)` accepts only a locally
prepared handle. Options contain the separate `apiKey`, monotonic `deadlineMs`,
and optional abort signal. Dependencies supply native-compatible `fetch` and
monotonic `now` for tests; production uses `performance.now`. Deadline and
epoch evaluation time have different units/origins and are never interchanged.

The response root contains only `assessments`. Each assessment contains exactly
`unitId`, `verdict`, `reason`, `findingIds`, `blockers`, `followups`, and
`newFunctionality`. These nested fields are closed:

- A claim is `{ text, references }`; each reference is either
  `{ kind: 'source', sourceId, memberId, side, category }` or
  `{ kind: 'context', contextId, memberId }`. All IDs are aliases on the wire.
  The other fields decide the type: `kind` must be a string, and its value is
  ignored ([citation repair amendment](#citation-repair-amendment)).
  An explanation of unavailable evidence may have an empty references array;
  that cannot support a verified upstream or usage claim.
- A blocker is `{ holdId, reason, impact, evidence, remediation, validation }`.
  `reason`/`impact` are text, `evidence` is a list of claims, and remediation/
  validation are nonempty bounded text lists. A finding-backed hold requires
  references to that finding's actual evidence; a coverage hold may cite its
  projected gap and cannot invent an available source. `holdId` resolves to
  the exact effective finding-backed trace or coverage gap/trace.
- A follow-up is `{ description, blocking, references }` with literal `false`
  for `blocking`. References use the same typed source/context variants.
- A capability is `{ kind, memberId, feature, sourceId, usefulness, action,
  contextId, rationale }`, with literal `new_capability` for `kind`.
  Nullable `action`/`contextId` are present. Source/member/context attribution
  and the three usefulness cases follow the approved capability rules.

Normalized output restores original IDs and derives destinations, context
status/reasons, findings, and holds from the snapshot rather than echoing model
versions. A success is `{ kind: 'validated', batchId, unitIds, assessments }`.
Other result kinds are `invalid`, `unavailable`, `failed`, and `truncated`,
with fixed `category`, `attempted`, and prepared identities when available;
none carries usable assessments or raw provider data. Missing credentials are
`unavailable` with `attempted: false`; invalid preparation is `invalid`;
HTTP/body/parse/schema failures after dispatch are `failed`; a recognized
completion-length stop is `truncated`. M2 maps these to existing C3 states;
the transport does not publish them or aggregate a verdict.

The native POST uses `redirect: 'error'`, `credentials: 'omit'`, `n: 1`,
`stream: false`, and the fixed options already specified. Accept only choice
index `0`; normal nullable/empty absent tool/refusal fields are not themselves
a refusal or tool call, but populated ones fail. Body validation remains
independent of selected model aliases and bounded ignorable provider metadata.

## Finish Decision and Open Questions

Decision approved 2026-11-07: after reviewing the four-call
[live spike evidence](https://github.com/andrewpucci/dependency-update-advisor/issues/210),
the user explicitly approved keeping `model_length` as an ordinary failure
and continuing the automatic build. Only a well-formed `length` result enables
M2 splitting; HTTP 400 remains a non-retryable HTTP failure
(`http-other`). The incomplete
live evidence is retained rather than treated as proof that `model_length`
cannot occur. No additional paid calls were authorized by this decision.

This resolves M1.1's decision gate and permits transport implementation.
No product-scope question remains for M1. Numeric budgets, canonical identity,
aliases, and exported types are approved for execution. M2 scheduling, live
workflow/consumer integration, adoption, parity, and cutover remain separate.

[a4-309]: SPEC-review-orchestration.md#diagnostic-amendment-4-fixed-model-unavailable-reason
