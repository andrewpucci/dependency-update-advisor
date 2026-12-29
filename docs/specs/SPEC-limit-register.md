# Spec: Limit Register

Status: approved for planning by the user on 2026-11-17; the user approved its
plan, tracked in
[#372](https://github.com/andrewpucci/dependency-update-advisor/issues/372),
for execution the same day.
Revised the same day to match the intent the user confirmed in an interview
(see Resolved). A cross-cutting supporting contract for
`shared-review` in [the capability map](README.md).

G1 amendment
([#282](https://github.com/andrewpucci/dependency-update-advisor/issues/282)):
the [review-publication spec](SPEC-review-publication.md#amendments)'s **Limit
register** and **Job timeout default (choice 10)** amendments, approved on
2026-12-19, change this spec; that text applies where the two differ.

Limit citation amendment (L10,
[#382](https://github.com/andrewpucci/dependency-update-advisor/issues/382)):
the user approved this spec's change on 2026-11-26. It cites register
entries as `limit:<id>` instead of stating their values, with no value
change.

The user asked for this on 2026-11-17, and on the same day approved its
method: each limit gets exactly one stated basis, recorded in one register,
with its effect and its boundary test. This spec sets no new values.

## Objective

A **limit** here means any number the reviewer or its tooling enforces or
relies on, where someone could choose a different value. That includes
maxima and minima, ranges, defaults of bounded settings, timeouts, intervals,
reserves and allowances, concurrency, attempt and page counts, truncation
lengths, and thresholds. It covers CI workflow timeouts and tooling thresholds
as well as `src/`. These are not limits, and the enforcement allowlist names
each with a reason:

- **Format facts:** a 40-character SHA, HTTP status codes, character-code
  ranges, date-field ranges.
- **Structural invariants:** a value must be non-negative or positive.
- **Counter starting values.**

Changing a limit should mean editing one register entry, with no fresh
audit. That entry says what the limit protects, why it has its value, what
happens when it is reached, and which test pins that behavior. The people
who change limits are the maintainer, or an agent working for them, when a
real PR reaches one. Adopters set the few limits that guard their own
budgets.

Every limit must name a concrete harm it prevents or an outside constraint
it respects: a resource such as memory, CPU, time, or model cost; a platform
maximum; an adopter budget; or the packet the model reads. "It might grow
someday" is not a reason. A limit that cannot name one is deleted.

## Evidence

An audit on 2026-11-17 inventoried `src/`, `scripts/`, and
`.github/workflows/` at `0cccd45`, plus the uncommitted evidence-coverage work
(B4–B6). It found 227 numeric literals in limit-like positions. 52 of them
are not limits. Of the other 175:

| Basis                                                                   | Count |
| ----------------------------------------------------------------------- | ----: |
| Chosen: an approved spec or tool states the number but records no basis |    81 |
| Unrecorded: in code only, with no spec entry or reason                  |    58 |
| Duplicate: repeats another limit as a literal                           |    15 |
| Measured                                                                |     8 |
| Derived                                                                 |     7 |
| External                                                                |     6 |

The limits that bind real PRs are all chosen or unrecorded: packet bytes,
per-response bytes, research attempts, the research shares, and the comment
body. The review packet spec says its numbers "are not measured performance
or test-coverage thresholds." The research and collector parse limits equal
the integration-test fixture values, and no spec states them. Several limits
are written as literals in more than one place, among them the comment body,
the identity bounds, and config's source-root and excerpt-file counts. The
audit used pattern matching, so floors of 0 or 1 were reviewed by hand; the
enforcement check in section 4 replaces it. The audit's inventory, with each
limit's basis and effect, is local working material, not part of this
contract.

Platform figures checked on 2026-11-17:

- **Job length.** A job on a GitHub-hosted runner may run for up to 6 hours
  ([Actions limits](https://docs.github.com/en/actions/reference/limits)). The
  reviewer's job timeout,
  `limit:workflow.dependabotReview.review.timeoutMinutes`, is the shared
  workflow's own `timeout-minutes`.
- **REST rate limit.** `GITHUB_TOKEN` gets
  `limit:github.token.restRequestsPerHour` REST requests per hour per
  repository, or 15,000 for Enterprise Cloud resources
  ([REST rate limits](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api)).
- **Comment size.** GitHub's REST docs don't state a comment-body limit. API
  errors report 65,536 characters, and third-party sources disagree on whether
  that counts characters or bytes. The reviewer's cap was then a chosen
  margin under that figure. The L9 probe later measured the enforced limit;
  see the [External Citations Amendment](#external-citations-amendment).

## Contract

### 1. One register

One module, `src/limits.ts`, defines every limit. Each entry has:

- `id`: a stable name, such as `packet.bytes` or `research.upstream.requests`.
- `value` and `unit`: bytes, UTF-16 code units, milliseconds, a count, or
  tokens.
- `protects`: the concrete harm the limit prevents or the outside constraint
  it respects (see Objective).
- `basis`, the reason for the value, exactly one of:
  - `external`: a citation (URL and date checked), the platform value, and the
    stated margin below it;
  - `derived`: a formula over other entry ids, evaluated in code, never copied.
    A derived entry may be **structural**: the code's shape bounds the value,
    so no runtime check is needed. One example is signals attempts: at most
    `limit:signals.attemptsPerMember` per member, because they come from
    fixed call sites with no loop over untrusted data, multiplied by the
    `limit:packet.changes` packet limit. A structural entry names the test
    that pins it;
  - `measured`: the measurement command, the corpus, the statistic (such as
    p95 or max), the headroom, and the date measured;
  - `safety`: why this number protects the named resource. For a guard on
    untrusted input, that is the margin above the largest legitimate value
    observed and below the point where harm begins;
  - `config`: an adopter setting that section 5 admits. The value is its
    default, and the basis names who bears the trade-off and the approval
    that admitted it. The entry's `configurable` field holds the rest;
  - `unjustified`: an explicit, visible marker for a value with no basis yet,
    with a pending note. It exists only during migration, and none may
    remain after phase 2.
- `effect`: what happens when the limit is reached. This means the outcome and
  reason (for example `budget` on one member, a whole-stage `budget`, or a
  `render-size` failure), and whether partial results are kept.
- `test`: the test that pins the at-limit and over-limit behavior, or `none`
  with a reason.
- `configurable`: absent, or the adopter setting with its default and hard
  maximum (section 5). It is set exactly when the basis is `config`. The hard
  maximum, and a hard minimum where one exists, name register entries rather
  than numbers, so a bound derived from other entries moves with them. A
  joint maximum bounds the sum of every setting that names it.

Amended (L11): the `config` kind and the shape of `configurable` were
approved by the maintainer on 2026-11-27
([#383](https://github.com/andrewpucci/dependency-update-advisor/issues/383)),
with the configurable categories in section 5. L12
([#384](https://github.com/andrewpucci/dependency-update-advisor/issues/384))
adds each setting to the config contract, the published schema, and the
parser; until then a run uses the default.

Dependents come from the `derived` formulas, so the register can list every
entry that a change would move.

Existing export names (`PACKET_LIMITS`, `EVIDENCE_READ_ENVELOPE`,
`EVIDENCE_READ_ALLOCATION`, `W2_EVIDENCE_LIMITS`, `ANALYSIS_LIMITS`, and the
named constants) stay, as views over the register, so callers don't churn.
Once the scaled shares from the evidence-coverage spec land, their base, rate,
and limit parameters become register entries too.

### 2. No second copy

No limit value appears anywhere outside the register: not in code, and not
in specs.

- **Code.** Re-hardcoded identity bounds, the duplicated comment cap,
  and any cap that silently equals another (such as attempts and findings
  matching packet findings) become references or `derived` entries.
- **Specs.** Specs stop stating limit values. They cite the register entry
  as `` `limit:<id>` ``, for example `` `limit:packet.bytes` ``, so an old
  number can't compete with the register. Approved specs that now state
  values need these amendments, each with its own approval:
  - `SPEC-review-packet.md`
  - `SPEC-review-orchestration.md` (W2)
  - `SPEC-source-context.md`
  - `SPEC-mistral-transport.md`
  - `SPEC-analysis-batches.md`
  - `SPEC-decision-brief.md`
  - `SPEC-managed-comments.md`
  - `SPEC-config-parser.md`
  - `SPEC-dependabot-roots.md`
  - `SPEC-evidence-coverage.md`
  - `SPEC-comment-experience.md`

Amended (L14, 2026-11-30,
[#386](https://github.com/andrewpucci/dependency-update-advisor/issues/386)):
the generated budget guide, `docs/budget-guide.md`, is the one place outside
the register that states limit values, and only because it is generated
from the register and drift-checked. See section 3 and the
[Budget Guide Amendment](#budget-guide-amendment).

### 3. Documentation

The register file is the documentation for internal limits. Each entry is
readable in place, with its value, `protects`, basis, effect, and test
together. There is no rendered copy.

Adopters get a guide, `docs/budget-guide.md`, next to the
[policy guide](../policy-guide.md). For each configurable limit it explains
what the limit bounds, why an adopter might lower or raise it, and what
happens when a run reaches it. It links to the published config schema and
the register for defaults, hard maxima, and units, and does not copy them.

> Amended (L14, #386): the guide is generated from the register by
> `npm run limits:guide`, and `npm run check:limits` fails when it differs.
> It states each setting's default and bounds, evaluated at the defaults,
> because a generated copy can't compete with the register. It does not
> state them by hand. For each adopter setting it gives the register's
> `tradeoff` as the reason to lower or raise it.

See the [Budget Guide Amendment](#budget-guide-amendment).

### 4. Enforcement

Deterministic checks run in CI. `vp lint` covers code; `npm run check:limits`
covers everything else. They fail when:

- **Code:** a numeric literal sits in a limit-like position in non-test
  `src/` or `scripts/` code outside `src/limits.ts`. Limit-like positions are
  comparisons, limit-named fields and constants, truncation lengths, and call
  arguments that bound a size. Two oxlint rules check this, both run by
  `vp lint`:
  - oxlint's built-in `no-magic-numbers`, which flags literals in
    comparisons, arguments, and object properties;
  - a small custom rule in a repository oxlint plugin, following
    `scripts/complexity/plugin.mjs`. It flags a numeric literal that
    initializes a named constant or field outside the register, which
    `no-magic-numbers` allows. That is how a second copy would otherwise
    slip in.

  An explicit allowlist covers the literals that the Objective says aren't
  limits, with a reason for each.

- **Workflows:** a workflow's `timeout-minutes` differs from its register
  entry. Workflow YAML can't import the register, so the check compares them.
- **Specs:** a spec in `docs/specs/` states a register entry's value, in any
  spelling (`3000`, `3,000`, or `3_000`). An allowlist names each line where
  that number means something else, with a reason. During migration, the
  allowlist also holds each approved spec's values as pending amendments.
  That part must be empty after phase 2.
- **Citations:** a spec cites a `limit:<id>` that doesn't exist.
- **Tests:** an entry names a test that doesn't exist.
- **Migration:** after phase 2, any entry is still `unjustified`.

Amended (L11, item 9(a) follow-up, 2026-11-28,
[#383](https://github.com/andrewpucci/dependency-update-advisor/issues/383)):
when an approved amendment deletes a limit, the approved spec lines that cite
it keep their wording. `scripts/limits/superseded-citations.json` lists each
such line by its trimmed text, with the deleted id and the amendment that
deleted it, and the citation check accepts that id on that line only. An entry
is a problem when its id is back in the register or no doc line has its text.

**Register scope** (L11, Q5 and Q25; approved by the maintainer on
2026-11-27,
[#383](https://github.com/andrewpucci/dependency-update-advisor/issues/383)).
Two kinds of value sit outside the register's basis rule, because no adopter
bears them and no outside constraint bounds them:

- repository tooling policy, such as this repository's own CI and probe
  timeouts and check:limits settings;
- an internal constant whose only rule is an invariant against a register
  entry, such as the pipeline's ownership watch interval, which must stay
  below every request timeout while the claim store has no production
  backend.

Each one stays a named constant beside the code that reads it, with a
lint exception that gives its reason and a test that pins its invariant.
The claim store now has a backend: the [review-publication
spec](SPEC-review-publication.md#requirements)'s requirement 15 adds the
supersession watch and its register entries.

Small values such as 1, 2, and 15 also appear in specs with unrelated
meanings. The plan measures how many spec lines the check matches before
choosing how to scope it, so the allowlist stays reviewable.

### 5. Adopter configuration

A limit may be adopter configuration only when all of these hold:

- the adopter bears its trade-off (their model cost, rate limit, run time, or
  coverage);
- a hard maximum comes from an external limit or a stated invariant;
- the default equals today's value.

These are never configurable:

- parse-safety bounds on untrusted responses;
- schema and identity bounds shared with model projection;
- platform limits;
- freshness allowances.

**Adopter settings win.** These rules protect the budgets adopters set:

- An adopter's setting overrides the repository default.
- The reviewer never goes past an adopter's setting. When a run reaches it,
  the reviewer stops that work and reports `budget`, keeping completed
  results, as section 1's `effect` states. Lowering a setting never hides
  incomplete coverage.
- A change to a repository default reaches only adopters who left that
  setting unset. An adopter who set a value keeps it across re-pins, even
  when it equals the old default. The one exception
  ([Change Default Amendment](#change-default-amendment), K4): a default that
  moves the relaunch heap, as the default of `limit:packet.changes` does,
  moves `limit:runner.maxEvidenceRetainedBytes` for every adopter.
- Release notes name every change to a configurable limit's default.
- The parser rejects a value above the hard maximum, as it rejects any
  invalid config. It never clamps the value.

One limit is already adopter configuration: `policy.minimumReleaseAgeDays`,
an integer from 1 through `limit:config.maxReleaseAgeDays` that defaults
to 1. It becomes the first entry with `configurable` set. Its bounds, 1 and
`limit:config.maxReleaseAgeDays`, need a stated basis like any other limit.

Amended (L11, E18 and Q24(b); approved by the maintainer on 2026-11-27,
[#383](https://github.com/andrewpucci/dependency-update-advisor/issues/383)):
the window has no policy maximum, so it is not a `configurable` entry. No
platform or Dependabot document gives a maximum (Dependabot's `cooldown` days
have none), and a chosen ceiling is not a basis.
`limit:config.maxReleaseAgeDays` is now a structural bound, not a policy cap:
the days ECMAScript time values span on each side of the epoch. A longer
window cannot end at any time a `Date` can represent, and within it the
window's milliseconds (at most 8.64 × 10^15) stay a safe integer, so the
recheck time is exact. The lower bound of 1 is a positivity check, not a
limit.

Configuration is read only from the trusted default-branch file, as today. The
v1 parser rejects unknown keys, so a new `limits` section needs a parser
change. Consumers pin the reviewer by SHA, so an older reviewer never sees the
field. The job budget is set in the shared reusable workflow, not the caller,
so making it adopter configuration also needs a workflow input. That is a
separate decision.

Under the review-config spec's boundaries, adding a configurable category is
Ask-first.

**Derived entries follow the settings they derive from** (L11, Q1; approved
by the maintainer on 2026-11-27,
[#383](https://github.com/andrewpucci/dependency-update-advisor/issues/383)).
An entry derived from an adopter setting takes the value its formula gives
at the run's setting, not at the setting's hard maximum. The register shows
each derived value at the defaults. `npm run check:limits` evaluates the
register at the defaults and again with each setting at its hard maximum,
and fails when a setting leaves its bounds or a derived value is not finite.
A freshness allowance stays never configurable in its own right, but it may
follow a setting it derives from. L12 adds the run-time code path that
builds the register at the adopter's settings.

The user approved these as adopter configuration on 2026-11-17. Each keeps
today's value as its default, and each needs a cited hard maximum before
phase 3:

- **GitHub request cap:** the total research requests on the adopter's
  token. Hard maximum: the documented `GITHUB_TOKEN` rate limit
  (`limit:github.token.restRequestsPerHour` requests per hour per repository)
  less headroom.
- **Model analysis:** calls (`limit:analysis.maxCalls`), concurrency
  (`limit:analysis.maxConcurrentCalls`), and analysis time
  (`limit:analysis.maxAnalysisMs`). Hard maximum: the provider's documented
  limits and the job window.
  - Amended (L11, Q17(a); approved by the maintainer on 2026-11-27,
    [#383](https://github.com/andrewpucci/dependency-update-advisor/issues/383)):
    Mistral documents no call limit, so the call cap's hard maximum is
    structural, `limit:analysis.maxCallsMax`: the calls the first pass of a
    run at `limit:packet.changes` units needs when every batch splits down to
    single units. Retries of rejected replies come after the first pass and add
    nothing to it (approved by the maintainer on 2026-12-26,
    [retry amendment](SPEC-analysis-batches.md#rejected-reply-retry-amendment)).
  - Amended (L11; approved by the maintainer on 2026-11-28,
    [#383](https://github.com/andrewpucci/dependency-update-advisor/issues/383)):
    analysis time is not an adopter setting. Analysis runs to the job time
    that actually remains: the caller deadline, which leaves the final
    freshness allowance, less `limit:analysis.publicationReserveMs`. No cap
    from the start of analysis shortens it, so time evidence leaves unspent
    goes to analysis. `limit:analysis.maxAnalysisMs` is derived, a copy of
    `limit:job.maxAnalysisTimeMs`: the least analysis time a run gets, when
    evidence uses its whole deadline. It falls as the evidence deadline
    rises, to one model call at `limit:job.maxEvidenceDeadlineMs`.
- **Completion tokens:** `limit:analysis.completionTokens`. Hard maximum: the
  provider's maximum output tokens.
- **Job budget and evidence deadline:** `limit:job.budget` and
  `limit:evidence.envelope.totalTimeoutMs`. Hard maximum: the
  `limit:github.hostedJobMaxMinutes` hosted-job limit for the job budget.
  This needs a new
  reusable-workflow
  input, because `timeout-minutes` lives in the shared workflow. The pipeline
  must derive its job window from that input.
  - Amended (L11, Q4(a); approved by the maintainer on 2026-11-27,
    [#383](https://github.com/andrewpucci/dependency-update-advisor/issues/383)):
    the evidence deadline's hard maximum is
    `limit:job.maxEvidenceDeadlineMs`, derived from the job window less what
    must follow evidence: the before-model recheck, one model call, the
    publication reserve, and the final freshness allowance. The hosted-job
    limit bounds it only through the job budget. So an adopter's deadline
    always leaves analysis time for one full model call.
  - Amended (L13, 2026-11-30,
    [#385](https://github.com/andrewpucci/dependency-update-advisor/issues/385)):
    the input is `job_timeout_minutes`, and it sets the job's timeout, not
    the review step's. See the
    [Job Timeout Input Amendment](#job-timeout-input-amendment).

These were approved as adopter configuration on 2026-11-27 (L11,
[#383](https://github.com/andrewpucci/dependency-update-advisor/issues/383)),
each with today's value as its default and the hard maximum named here:

- **GitHub request cap, extended** (Q6(a)): the snapshot, session, and
  signals-upstream request shares join the research requests in the GitHub
  request cap. Tree reads grow with path depth, so these shares have no
  structural bound. Hard maximum, joint over every share in the cap:
  `limit:github.token.requestCapMax`, the documented `GITHUB_TOKEN` rate
  limit less the freshness reads every run makes. It counts GitHub reads
  only, so `limit:research.githubQuota.researchCeiling`, which sums every
  host, cannot serve as it.
- **Coverage bounds** (Q9(a)): limits that bound how much of a change the
  reviewer covers, where the adopter bears the coverage they give up and
  the quota and time a larger setting spends: `limit:w2.npm.maxRoots`,
  `limit:w2.uv.maxRoots`, `limit:w2.actions.maxWorkflows`,
  `limit:research.maxTagCandidates`, `limit:context.maxSourceFileBytes`, and
  `limit:context.maxTotalSourceReadBytes`. Each keeps today's value as its
  default; each register entry names its hard maximum. The npm and uv root
  counts are bounded by the roots Dependabot's file may name,
  `limit:dependabot.maxRoots`.
  - Amended (L11, item 4(a); approved by the maintainer on 2026-11-28,
    [#383](https://github.com/andrewpucci/dependency-update-advisor/issues/383)):
    `limit:advisory.discovery.spellingCeiling` joins the coverage bounds,
    with today's value as its default. Its hard maximum,
    `limit:advisory.discovery.spellingCeilingMax`, is the largest power of
    three whose spellings of the shortest name fit the advisory request
    share for both query kinds.
- **Units per model call** (Q16(a)): `limit:analysis.maxUnits`. The adopter
  bears the call count and cost a smaller batch spends, and the truncation
  risk of a larger one. Hard maximum: `limit:packet.changes`, since a unit
  holds at least one change. It was also the reply's row-count bound, a
  schema bound shared with model projection, which the list above bars; that
  bound is now structural instead: a reply may have no more rows than the
  units in its request.
- **Model request timeout** (Q18(a)): `limit:analysis.requestTimeoutMs`. The
  model is consumer configuration, so its speed is not a fixed platform
  property, and the adopter bears the run time of their chosen model. Hard
  maximum: `limit:job.maxAnalysisTimeMs`, the analysis time the job window
  leaves after the evidence deadline, the recheck, the publication reserve and
  the final freshness allowance.
- **Response cap** (Q3(a)): `limit:evidence.envelope.maxResponseBytes`. It
  is a parse-safety bound on untrusted responses, which the list above bars;
  this amendment admits it by name, because the cap binds legitimate
  responses (such as the compare page of
  [#472](https://github.com/andrewpucci/dependency-update-advisor/issues/472))
  and no constraint gives its value. Hard maximum: the runner heap divided
  by the responses in flight at once times their parse amplification, pinned
  by a structural test. The request timeout derives from the cap, not the
  reverse. Revisit this when #472 lands.
  - Settled (2026-12-12): the
    [compare file-list overflow amendment](SPEC-upstream-evidence.md#compare-file-list-overflow-amendment)
    for #472 keeps the cap internal. A comparison whose first page does not
    fit at one commit now keeps its commits and loses only its file list,
    and raising the cap for the file list is ruled out.
  - Amended (L11; approved by the maintainer on 2026-11-27,
    [#383](https://github.com/andrewpucci/dependency-update-advisor/issues/383)):
    the runner heap here is the evidence phase's share,
    `limit:runner.evidenceHeapBytes`, and the hard maximum is
    `limit:runner.maxEvidenceResponseBytes`: that share divided by
    `limit:evidence.readsInFlight` times the measured
    `limit:runner.heapBytesPerEvidenceByte`. A structural test pins the
    responses in flight.

#### Runner heap by phase

Amended (L11; approved by the maintainer on 2026-11-27,
[#383](https://github.com/andrewpucci/dependency-update-advisor/issues/383)).
A review runs in two heap phases. Snapshot, collection and research make up
the evidence phase. Model analysis and rendering make up the analysis phase,
which starts only once research has returned. Research readers are locals of
research that close when it ends, and cached research bodies are byte arrays
outside the V8 heap. Each phase gets the whole of `limit:runner.heapBytes`
less what it holds, so the two phases' budgets are not added together.

- **Analysis phase:** the model replies in flight
  (`limit:analysis.replyHeapBytes`), the decision-unit expansion
  (`limit:runner.unitExpansionHeapBytes`), and the packet at its analysis rate
  (`limit:runner.heapBytesPerPacketByte`). That rate is measured on the
  densest valid packet shape. `limit:packet.bytes` is derived from this phase.
- **Evidence phase:** the packet at its evidence rate
  (`limit:runner.evidenceHeapBytesPerPacketByte`), which covers assembly,
  validation and revalidation, plus the responses being parsed and the
  evidence readers retain (`limit:runner.evidenceRetainedHeapBytes`).
  `limit:runner.evidenceHeapBytes` is what is left for responses in flight.
- **State that spans both phases** counts in each phase's budget. The
  pipeline releases the snapshot tree, the research cache and the npm
  inventory once research returns, before analysis starts, so they count in
  the evidence phase only.
- Each rate is measured with its own probe (`npm run measure:heap`), never
  borrowed from the other phase.

Amended (L11; approved by the maintainer on 2026-11-28, "Raise heap to
runner memory",
[#383](https://github.com/andrewpucci/dependency-update-advisor/issues/383)).
The heap is no longer V8's default. `limit:runner.heapBytes` is the smallest
runner's memory less what is not old generation:

- the young generation;
- the off-heap buffers the register bounds;
- the runtime baseline, measured with a recorded command;
- what the runner OS and agent keep.

The result is rounded down to whole MiB, because `--max-old-space-size` takes
whole MiB. The relaunch then sets exactly the heap the caps are sized for.

The action relaunches itself once with an old-generation size from the same
formula, using the memory of the runner it runs on: the cgroup limit when one
is set, otherwise physical memory. A relaunched process never relaunches
again.

The relaunch fails closed. The action stops with a fixed error message and
exit code 80, and never runs at V8's default heap, in each of these cases:

- the child process cannot be started;
- the runner's memory leaves no heap for the review;
- the process that runs the review has a V8 heap limit below
  `limit:runner.heapBytes` plus `limit:runner.youngGenerationBytes`. This
  covers both the relaunched child and a process started with its own
  old-generation size.

A runner therefore needs at least `limit:runner.memoryBytes` of memory, the
smallest supported runner's. A smaller runner stops with exit code 80. This
includes GitHub-hosted `macos-latest` (7 GB), which is not supported.

Amended (L11, item 11(b); approved by the maintainer on 2026-11-28,
[#383](https://github.com/andrewpucci/dependency-update-advisor/issues/383)).
The raw event is state of neither phase. Startup parses it into a one-shot
holder that verification takes; the pipeline keeps only the bounded binding
verification returns, so the parsed event is unreachable before the first
tree read, and a test collects garbage there and checks that it is gone. Its
parse peak falls at startup, before either phase holds anything, inside
`limit:runner.heapBytes`, so `limit:startup.maxEventBytes` takes GitHub's
webhook payload cap as an `external` value. The read buffer, the cap plus one
probe byte, is outside the V8 heap and counts in `limit:runner.offHeapBytes`.

Amended (L11, item 11 review follow-up, 2026-11-28,
[#383](https://github.com/andrewpucci/dependency-update-advisor/issues/383)).
The read buffer is sized from the file, one probe byte past its length and at
most the cap plus that byte, so the off-heap term keeps its worst case; a file
that grows past its stated length while read fails closed. A recorded probe,
`npm run probe:parse-cost -- event`, replaces the parse-peak estimate: an event
at the cap in its densest shape allocates at most about 533 MB of heap. It
also shows that V8 keeps an ASCII event's decoded text outside its heap, as an
external string, so `limit:runner.offHeapBytes` counts the cap a second time
for it. A test reads, parses and verifies an event one byte under the cap end
to end.

#### Projection caps

Amended (L11; approved by the maintainer on 2026-11-28,
[#383](https://github.com/andrewpucci/dependency-update-advisor/issues/383)).
`limit:analysis.projectionBytes` and `limit:analysis.projectionEntries` are
derived, not chosen. They are the packet, its copies in the decision units,
the strings and values the unit expansion derives (fixed by the packet's
count caps), and the config. Every packet T4 accepts then passes the
projection. A structural test pins the fixed unit text sizes to the code that
writes them.

#### Hard maxima that move with their setting

Amended (L11; approved by the maintainer on 2026-11-28,
[#383](https://github.com/andrewpucci/dependency-update-advisor/issues/383)).
A hard maximum is read from the register evaluated at the settings. When it
falls as its own setting rises, the hard maximum is the largest setting that
still holds. The response cap's maximum behaves this way, because a larger cap
adds off-heap buffers. `npm run check:limits` evaluates the register there.

#### Packet floor

Amended (L11, A1; approved by the maintainer on 2026-11-28,
[#383](https://github.com/andrewpucci/dependency-update-advisor/issues/383)).
`limit:packet.floorBytes` is the largest required-only packet T4 accepts with
`limit:packet.changes` changes, so any valid PR at the change cap fits. It is
derived and pinned by an offline test that builds and validates that packet.
Below it, some valid change at the change cap cannot produce its packet, so it
is a structural floor, not demand.

- Amended (L11, A1 review follow-up, 2026-11-28): the floor was first the
  smallest valid packet, about 27 KB. It is now the largest. Every change is
  an update with both sides and only its required evidence categories, each
  unavailable for every reason. Every id, path, version and identity is at
  `limit:packet.idCodeUnits` or `limit:packet.identityBytes`, and so are the
  binding's strings. Since #607 an npm or uv change also carries the longest
  upstream disposition an unavailable entry admits.
- The uv shape binds, at about 20.9 MB: its extras and groups each hold
  `limit:packet.listEntries` names. For context, the npm shape is about
  5.3 MB and the Actions shape about 4.2 MB. The proposal's estimate of 1 to
  10 MB was not part of the definition. The test fails if any field of the
  floor packet can grow by one character or entry and still be accepted, so a
  cap that grows without the floor following is caught.
- A setting that spends heap has a hard maximum: the largest value at which
  `limit:packet.bytes` stays at or above `limit:packet.floorBytes`, with the
  other settings at their defaults. This replaces the Q14(a) text, which was
  never written.
- `limit:analysis.maxConcurrentCalls` and `limit:analysis.completionTokens`
  are adopter settings under this rule. Their hard maxima are
  `limit:analysis.maxConcurrentCallsMax`, which also stays at or below
  `limit:analysis.maxCalls`, and `limit:analysis.completionTokensMax`, which
  also stays at or below the Q14(a) bound.
- `limit:runner.maxEvidenceRetainedBytes` is sized beside a packet at the
  floor, not at today's packet cap.
- The settings share one heap, so a setting at its maximum leaves the packet
  cap at the floor. L12 must evaluate the register at the adopter's actual
  settings and require `limit:packet.bytes` at or above the floor.
  `npm run check:limits` already rejects a register that falls below it, at
  the defaults or with any setting at its hard maximum.

#### Retained evidence

Amended (L11, Q10(a); approved by the maintainer on 2026-11-27,
[#383](https://github.com/andrewpucci/dependency-update-advisor/issues/383)).
The evidence the readers keep after a parse is priced at its own measured
rate (`limit:runner.heapBytesPerRetainedByte`), not at the parse peak. Only the
responses in flight are priced at the parse peak
(`limit:runner.heapBytesPerEvidenceByte`).

- The thirteen byte shares and retained caps Q10 names are adopter settings.
  Their defaults are today's values, under one joint hard maximum
  (`limit:runner.maxEvidenceRetainedBytes`). The registry byte share and the
  signals upstream reader's byte share
  (`limit:evidence.allocation.signals.readers.upstream.maxTotalBytes`) have a
  hard minimum of the response cap, so one response at the cap always fits.
  The upstream share is the one exception to "default equals today's value":
  its default rises to the response cap (L11, Q11(a)). That rule applied when
  a limit became a setting. The default of `limit:packet.changes` rose later,
  under the release-notes rule above
  ([Change Default Amendment](#change-default-amendment)).
- They are held beside `limit:research.maxRetainedBytes` and the trusted
  config for the whole evidence phase. Together these make up
  `limit:runner.evidenceRetainedHeapBytes`.
- `limit:packet.bytes` is the smaller of its analysis-phase and
  evidence-phase values. The evidence phase binds on the smallest runner, so
  the packet cap takes the heap the defaults leave. A setting raised above its
  default would lower the packet cap. The joint maximum and the response cap's
  hard maximum are therefore their defaults until the heap is shared out
  differently.
  - Amended (L11, A1; approved by the maintainer on 2026-11-28,
    [#383](https://github.com/andrewpucci/dependency-update-advisor/issues/383)):
    the joint maximum no longer equals the sum of the defaults. It is sized
    beside a packet at `limit:packet.floorBytes` (see
    [Packet floor](#packet-floor)), so a share may rise until the packet cap
    reaches the floor. The response cap's hard maximum still follows
    `limit:packet.bytes` through `limit:runner.evidenceHeapBytes`, so it stays
    its default.
- A demand measurement (`npm run measure:demand`) holds `limit:packet.bytes`
  at its production value. Its scaled read budget would otherwise spend the
  packet's heap.

Amended (L12 review, [#384](https://github.com/andrewpucci/dependency-update-advisor/issues/384),
2026-11-28): the heap is held at the relaunch. The relaunch sets the old
generation before the review config is read, so it is always sized at the
defaults. That size is `limit:runner.relaunchHeapBytes`, and a run register
holds it at its default-register value whatever the adopter sets. The run's
`limit:runner.heapBytes` is the same formula at the run's settings, capped
at `limit:runner.relaunchHeapBytes`:

- A setting that lowers the off-heap buffers, such as fewer concurrent calls
  or fewer completion tokens, leaves that memory unused. It does not raise
  the heap, so `limit:packet.bytes`, `limit:runner.maxEvidenceRetainedBytes`
  and `limit:runner.maxEvidenceResponseBytes` keep their default-run values.
- A setting that raises the off-heap buffers lowers the run heap, as before.
- A lower evidence deadline also shrinks what research keeps
  (`limit:research.maxRetainedBytes`) and the composed workflow heap
  (`limit:runner.actionsComposedHeapBytes`), whose node cap follows the
  deadline. The evidence phase then holds less, so the caps sized from the
  evidence-phase heap rise by what those no longer keep, within the held
  heap.

Amended (#480; approved by the maintainer on 2026-11-29,
[#480](https://github.com/andrewpucci/dependency-update-advisor/issues/480)):
the npm publish-time byte share
(`limit:evidence.allocation.signals.readers.publishTimes.maxTotalBytes`)
leaves the Q10 retained state, so twelve byte shares and retained caps share
`limit:runner.maxEvidenceRetainedBytes`. Its reader streams each packument
through its token parser, keeps only the times it asked for (inside
`limit:research.maxRetainedBytes`), and no longer stores packuments in the
research cache, so the share holds no heap or cache memory:

- The share is time, not memory. Its hard maximum,
  `limit:signals.publishTimes.maxTotalBytesMax`, is
  `limit:research.maxWork` divided by a measured parser tokens per decoded
  packument byte (`npm run probe:parse-cost -- packument`), rounded down.
  The rate is the lowest probed one, `limit:npm.packumentMinTokensPerByte`,
  as amended below (2026-11-30 at 01:06Z).
- It stays an adopter setting
  (`limits.evidenceBytes.publishTimeSignal`). Left unset it follows its hard
  maximum at the run's settings (`followsMaximum` in `configurable`), so a
  shorter evidence deadline lowers the unset share with the work cap instead
  of leaving it above its bound. Its listed default is that maximum at the
  defaults. An explicit setting is kept, and one above the maximum is
  rejected as before. Following the maximum when unset was approved by the
  maintainer on 2026-11-30 at 01:06Z, choosing "Follow the maximum when
  unset"; the rest of this note was approved on 2026-11-29.

Amended (#523, publish-time token charge; the
[Publish-Time Token Charge Amendment](#publish-time-token-charge-amendment),
merged on 2026-12-12 with its open questions settled by recommendation at the
maintainer's request,
[#523](https://github.com/andrewpucci/dependency-update-advisor/issues/523)):
the hard maximum is `limit:research.maxWork` divided by the work the reader
charges a decoded byte at the lowest probed rate,
`limit:npm.publishTimeTokenWork` × `limit:npm.packumentMinTokensPerByte` +
`limit:npm.publishTimeByteWork` (in work units), rounded down, and never above
the largest size the probe timed, `limit:npm.publishTimeProbedBytes` (H10).
The note above, which divides by the rate alone, describes the reader before
#523.

Amended (#480, per-response cap; approved by the maintainer on 2026-11-29,
[#480](https://github.com/andrewpucci/dependency-update-advisor/issues/480)):
the npm publish-time reader's per-response cap is its byte share, not
`min(limit:evidence.envelope.maxResponseBytes, share)`. Every other reader
keeps the envelope's response cap.

- The envelope cap guards a response that is buffered before its size is
  checked. This reader buffers none: it streams the body through its token
  parser, keeps only the times it asked for, and bypasses the research
  cache.
- It still charges every chunk, as it arrives, against both the response cap
  (now the share) and the share's total.
- `limit:research.maxWork` still bounds its parse work, one unit per parser
  token, so a packument larger than the envelope cap is read only while the
  work cap allows.

Amended (#523, publish-time token charge; the
[Publish-Time Token Charge Amendment](#publish-time-token-charge-amendment),
merged on 2026-12-12 with its open questions settled by recommendation at the
maintainer's request,
[#523](https://github.com/andrewpucci/dependency-update-advisor/issues/523)):
`limit:research.maxWork` bounds the reader's work at its measured charge,
rather than a whole unit for each parser token: each read
`limit:npm.publishTimeReadWork`, each
parser token `limit:npm.publishTimeTokenWork` and each decoded byte
`limit:npm.publishTimeByteWork`, in whole millionths of a work unit (H1, H2).
A packument larger than the envelope cap is still read only while the work cap
allows.

Amended (#480, lowest probe rate; decided by the maintainer on 2026-11-30 at
01:06Z,
[#480](https://github.com/andrewpucci/dependency-update-advisor/issues/480)):
the publish-time byte cap's hard maximum is `limit:research.maxWork`
divided by the lowest probed tokens per decoded packument byte,
`limit:npm.packumentMinTokensPerByte`, rounded down to 4 significant figures,
in place of the largest rate. The largest rate's cap was below what the work
cap lets the reader parse: a probed packument was over that byte cap and
under the work cap.

- The work cap binds first on any packument at or above the lowest probed
  rate, to within one network chunk plus parser lag. The reader charges each
  chunk's bytes to the share before it parses that chunk's tokens, so at the
  boundary the byte cap can trip up to one chunk early. A packument below
  that rate can still stop on the byte cap.
- The partial-coverage acceptance of 2026-11-30 at 00:44Z (#480) covers the
  work-cap stops: members past the cap, in research priority order, get
  publish-time coverage `unavailable` with reason `budget`.

Amended (#523, publish-time token charge; the [Publish-Time Token Charge
Amendment](#publish-time-token-charge-amendment), merged on 2026-12-12 with its
open questions settled by recommendation at the maintainer's request,
[#523](https://github.com/andrewpucci/dependency-update-advisor/issues/523)):
the reader charges each chunk's bytes to the work as well as to the share,
before it parses that chunk's tokens, so the work cap can stop a read on a
chunk's bytes before any of its tokens. The work cap binds first on any
packument whose every prefix is at or above the lowest probed rate, while the
read charge covers the tokens of bytes not yet parsed; a larger chunk plus
parser lag can still trip the share first (H10). "To within one network chunk
plus parser lag" above describes the reader before #523.

Amended (L11, Q27(a) and the exit decisions D1(a) and D2(a); approved by the
maintainer on 2026-11-28,
[#383](https://github.com/andrewpucci/dependency-update-advisor/issues/383)):
`limit:packet.changes` and `limit:packet.excerptCodeUnits` are adopter
configuration, an exception to "schema and identity bounds shared with model
projection" above. The adopter bears the PR size they accept and the excerpt
disclosure; T4 still rejects anything past the setting, never trimming. Their
hard maxima are `limit:packet.changesMax`, the change count at which
`limit:runner.unitExpansionHeapBytes` was measured, so for now an adopter can
only lower the change setting, and `limit:packet.excerptCodeUnitsMax`, the
longest excerpt of three-byte characters that fits `limit:packet.textBytes`.

Amended (L11, D1(b); approved by the maintainer on 2026-11-29,
[#383](https://github.com/andrewpucci/dependency-update-advisor/issues/383)):
the unit expansion heap is measured against the change count, so
`limit:packet.changesMax` is no longer the count it was measured at.
`npm run measure:heap -- expansion` measures the largest-expansion shape at
change counts up to `limit:runner.unitExpansionMaxChanges`. The fit has a
measured rate per relationship limit
(`limit:runner.unitExpansionHeapBytesPerLimit`) and per change
(`limit:runner.unitExpansionHeapBytesPerChange`), and its bound is at or above
every measured packet. `limit:runner.unitExpansionHeapBytes` is derived from
the change setting. It charges the rate per limit at the structural maximum of
relationship limits, which grows with the square of the count, plus the rate
per change. `limit:packet.changesMax` is the largest change count at which
`limit:packet.bytes` stays at or above `limit:packet.floorBytes`, with every
other setting at its default (the floor rule). It never exceeds
`limit:runner.unitExpansionMaxChanges`, so the measured bound is never
extrapolated. The default of `limit:packet.changes` is unchanged (the
[Change Default Amendment](#change-default-amendment) later raised it). An
adopter may now raise the change setting up to that maximum.

Amended (L11, D1(b) time maximum; approved by the maintainer on 2026-11-29,
[#383](https://github.com/andrewpucci/dependency-update-advisor/issues/383)):
`limit:packet.changesMax` is also never above `limit:packet.changesTimeMax`.
That is the largest change count whose deterministic analysis CPU, on the
cost curve `npm run measure:analysis-time` fits, takes at most
`limit:analysis.maxAnalysisMs` on a runner 10 times slower (the allowance of
#467). The whole analysis time is the budget, with no share of it reserved.
The fit follows the harm-fit rule, and its costliest shape is the all-npm
structural shape, whose relationship limits reach the structural maximum. The
expansion heap series also measures that shape, at the largest of 3
bisections per point. So the maximum is the smallest of three terms: the
floor rule, `limit:runner.unitExpansionMaxChanges` and the time maximum.

Amended (L11, D1(b) time maximum review; approved by the maintainer on
2026-11-29, [#383](https://github.com/andrewpucci/dependency-update-advisor/issues/383)):
the time maximum is never above `limit:runner.analysisCountChanges`, the
largest change count timed, so the cost curve is never extrapolated, as the
expansion heap is not. Of the measured shapes, the one whose time maximum is
the smaller is fitted. No share of the analysis time is reserved for model
calls, so at a large change setting the CPU takes much of it. Units the
analysis deadline stops before are recorded unattempted, and the review fails
closed on them.

### 6. Changing a limit

A change edits one register entry: its value and its basis together. The
register lists its dependents and states its effect. The named boundary test
shows the new edge. Changing an `external` or `safety` entry is Ask-first. A
`measured` entry records a new measurement, not just a new number. Specs
cite the id, so no spec changes with the value.

## Phases

1. **Register and enforcement, values unchanged.** Move every limit into the
   register with its current basis. Arbitrary values are marked `unjustified`.
   Existing tests prove behavior is preserved. Add the lint rules and
   `npm run check:limits`, with the approved specs' current values in its
   pending-amendment allowlist. This phase starts after the uncommitted B4–B7
   work is committed.
2. **Bases decided.**
   - Every entry states what it `protects`. Limits that can't name a harm or
     outside constraint are proposed for deletion.
   - Measure the reviewer's demand over this repository's Dependabot PRs with
     `npm run measure:demand`. This widens evidence-coverage B12 from research
     shares to every measurable limit, and B12's approval gate stays.
   - Cite external limits, including the comment-limit probe. Write safety
     rationales.
   - Amend the approved specs to cite register ids.

   Each value change, deletion, and spec amendment needs approval. The phase
   ends with no `unjustified` entry and an empty pending-amendment allowlist.

3. **Adopter configuration.** Add the approved configurable limits to the
   config contract, the published schema, and the parser, with the precedence
   rules in section 5. Write `docs/budget-guide.md`.

## Verification

- `vp lint` fails on a limit literal planted in code outside the register,
  and passes on the migrated tree. Mutations: add
  `if (files.length <= 3_000)` to a module, and add
  `const MAX_FILES = 3_000;` to a module.
- `npm run check:limits` fails on each of these and passes on the migrated
  tree:
  - a workflow `timeout-minutes` that differs from its entry;
  - a register value written into a spec line that is not allowlisted
    (mutation: add "at most 3,000 code units" to an approved spec);
  - a `limit:<id>` citation to an id that doesn't exist;
  - an entry that names a missing test;
  - after phase 2, an `unjustified` entry.
- Phase 1 changes no outcome. The full check set passes unchanged, including
  the existing boundary tests (exact comment-limit body, `limit:packet.changes`
  changes and one more, `limit:config.maxBytes` config,
  `limit:github.treeMaxFiles` file listing).
- Every register entry names an existing test, or says `none` with a reason.
- For each configurable limit:
  - a run with a setting below the default stops at the setting and reports
    `budget`, keeping completed results;
  - a value above the hard maximum is a config validation failure;
  - an explicit setting equal to the old default survives a default change in
    a test that changes the default.

Amended (L12, [#384](https://github.com/andrewpucci/dependency-update-advisor/issues/384);
approved by the maintainer on 2026-11-28): the first test checks the stop the
entry's `effect` names, which is `budget` for most settings and another
category for some (`call_budget`, `deadline`, a truncated reply,
`file-byte-limit`, `total-read-limit`, `unsupported`). For a setting that
stops no work (`limit:analysis.maxUnits` packs batches,
`limit:analysis.maxConcurrentCalls` bounds calls in flight), it checks that
the run honours the setting. The second test reads each hard maximum from
the register evaluated at the test's settings, tests a joint maximum on the
sum of its settings, and adds a two-setting case for each joint maximum, a
packet floor case and a lowered-setting case. The third test changes a
default in a copy of the register definitions and parses twice: an unset
setting gets the new default, and one set to the old default keeps it.

## Boundaries

- **Always:** keep one basis per entry; name what each limit protects; keep
  values unchanged in phase 1; keep every `unjustified` marker visible in the
  register.
- **Ask first:** any value change; deleting a limit; any new configurable
  limit; amending an approved spec; changing the workflow's `timeout-minutes`.
- **Never:** invent a basis, record a measurement that wasn't run, keep a limit
  only to cap foreseeable growth, restate a register value in a spec, or let
  configuration raise a limit above its hard maximum or hide `budget`.

## Related work

- [Evidence coverage](SPEC-evidence-coverage.md): B11's scaled-share
  parameters and B12's fitted values become register entries.
  Checkpoint B's 92-member criterion depends on packet bytes, attempts, and
  shares.
- [Comment capacity](SPEC-comment-experience.md#comment-capacity-amendment):
  its acceptance cites `limit:comment.maxBodyCodeUnits`, which the
  [External Citations Amendment](#external-citations-amendment) derives from
  GitHub's measured limit.
- The signals packet check serializes its attempts, which are not packet
  content, against the packet byte limit. That inflates the measured size
  near the limit. Phase 2 should decide what that check measures.
- The audit also found that handoff keeps only the first 4 packet gaps
  (`src/handoff.ts`), and a fifth would be dropped without notice. Traced on
  2026-11-17: every producer emits exactly one gap. Packet assembly stops at
  the first failing collector or at packet validation, and rendering emits
  one `brief` gap. No code joins gap lists, so nothing is dropped today. The
  cap protects no named resource, so phase 2 proposes deleting it, or else
  rejecting a longer list rather than truncating it.

## Resolved

- Sequencing (user, 2026-11-17): evidence-coverage B7 goes ahead first,
  because its per-member rollback at packet limits doesn't depend on any
  limit's value. Then this register's work continues.

- Adopter configuration (user, 2026-11-17): the GitHub request cap, model
  calls, concurrency, and analysis time, completion tokens, and the job
  budget with the evidence deadline (section 5). The job budget will come
  from a new reusable-workflow input.

- Comment limit (user, 2026-11-17): raise it toward GitHub's real limit
  instead of keeping the chosen value. Done on 2026-11-22; see the
  [External Citations Amendment](#external-citations-amendment).
  - A live probe settles the unit first: does GitHub count characters,
    UTF-16 code units, or bytes? The probe posts comments, so it is
    Ask-first and runs in a test repository the user chooses.
  - The new value is an `external` entry, set just under the measured limit
    with a stated margin for the comment metadata.
  - Until the probe runs, the limit keeps its chosen value, marked
    `unjustified`.
  - Raising it changes the comment capacity amendment's acceptance (at most
    the chosen cap), so that amendment needs its own approval.

- Zod 4 for config validation (user, 2026-11-17): investigated and not
  adopted. Configurable limits stay in the hand-written parser in
  `src/config.ts` and the published draft-07 schema. Zod 4 can attach typed
  metadata to a schema and export JSON Schema, so it could hold a configurable
  limit's default, maximum, and basis in one place. It was rejected for these
  reasons:
  - **Small gain.** It would replace only the field validators, about 90
    lines. File loading, the `limit:config.maxBytes` read, strict UTF-8
    decoding, checkout containment, defaults, and override provenance stay
    hand-written either way.
  - **A runtime dependency in the privileged action.** The approved
    [config parser spec](SPEC-config-parser.md) makes a parser dependency
    Ask-first and allows only `ajv`, for tests.
  - **Diagnostics.** The parser spec forbids echoing an unknown key. Zod's
    unknown-key issues carry the supplied key names, so a translation layer
    would be needed and tested against hostile names.
  - **The published schema.** It would become generated and need its own
    drift check. Zod can't express custom refinements in JSON Schema, so a
    rule written as one would be missing from the editor schema.
  - **Little help for this register.** Most limits are not configuration;
    only the settings in section 5 are.

  Revisit this if the config grows well beyond v1, such as several versions
  or many more sections.

- Intent (user, 2026-11-17, confirmed in an interview):
  - Every limit names a concrete harm or outside constraint, or is deleted.
    Capping foreseeable growth is not enough, and `unjustified` is
    migration-only.
  - No rendered `docs/limits.md`. The register file documents internal
    limits; adopters get a guide that links to exact values instead of
    copying them.
    - Amended (L14, 2026-11-30, #386): the guide is generated and states
      the values; see section 3's note.
  - Specs stop stating limit values and cite register ids, so old numbers
    can't compete. The CI check covers spec text.
  - Adopter settings override repository defaults; the reviewer never goes
    past them; default changes reach only adopters who left the setting
    unset.

- Code enforcement tool (user, 2026-11-17): oxlint's built-in
  `no-magic-numbers` plus a small custom rule (section 4), not a script
  using the TypeScript compiler API. The installed oxlint is 1.89, run by
  `vp lint`.
  - A trial with a scratch configuration over non-test `src/` and `scripts/`
    reported 967 hits. It caught the duplicated comment cap in
    `src/comments.ts` and `src/reporting.ts`. Many hits are not limits, so
    the allowlist must be sized in planning.
  - In that trial, the setting to ignore 0, 1, and −1 did not appear to
    apply. The plan confirms the rule's options before relying on them.

## Open questions

None.

## External Citations Amendment

**Status: approved for planning, 2026-11-22; implemented for #381 and merged
into `main` in
[PR #425](https://github.com/andrewpucci/dependency-update-advisor/pull/425),
2026-11-22.** The user invoked `as-plan` on the reviewed draft after a
fresh-context review whose 15 findings were all fixed. The user approved its
plan for execution (`as-build auto`) the same day. The live probe measured
GitHub's comment limit in UTF-8 bytes,
`limit:github.comment.maxBodyBytes` (recorded on #381), and the
comment cap is derived from it (A3). It refines phase
2's "cite external limits, including the comment-limit probe" for
[#381](https://github.com/andrewpucci/dependency-update-advisor/issues/381)
(task L9 under #372). The user chose its scope in an interview on
2026-11-22. Effort tier: L. It changes the `external` basis type in
`src/limits.ts`, adds a probe script, needs a result captured from live
GitHub responses, and may change the comment limit, which amends the
[comment capacity amendment](SPEC-comment-experience.md#comment-capacity-amendment).

Decisions confirmed on 2026-11-22:

- L9 cites the three entries the L7 audit left awaiting citation, runs the
  comment-limit probe, and adds `external` entries for the platform figures
  that section 5's configurable limits need as hard maxima. Phase 3 then
  starts with every hard maximum either cited or recorded on #381 as having
  no fixed public figure.
- L9 raises `limit:comment.maxBodyCodeUnits` to just under the probed limit,
  but only after the user approves the new value and the change to the
  comment capacity amendment's acceptance. Both land in L9's pull request.
  A3 adds the other approved specs that state the cap, so the raise leaves
  no spec stating the old value.
- The probe is a committed, re-runnable script, not a one-off run. The S1
  discovery probes were one-off, and their entries say no repository command
  reproduces them.
- A probe-based value stays an `external` entry. The `external` basis gains
  an optional `probe` field. There is no sixth basis kind.

### Scope

| Entry                                      | Unit       | Today                                           | Source to cite                                                    |
| ------------------------------------------ | ---------- | ----------------------------------------------- | ----------------------------------------------------------------- |
| `comment.maxBodyCodeUnits`                 | code units | `unjustified`, awaiting L9                      | the probe (GitHub's docs state no comment limit)                  |
| `github.pageSize`                          | count      | `unjustified`, awaiting L9                      | the REST docs for the pull-request files endpoint's `per_page`    |
| `github.treeMaxFiles`                      | count      | `unjustified`, awaiting L9                      | the REST docs for the pull-request files endpoint's file maximum  |
| new: `github.token.restRequestsPerHour`    | count      | absent; section 5's GitHub request cap          | the REST rate-limit docs for `GITHUB_TOKEN`                       |
| new: `github.hostedJobMaxMinutes`          | minutes    | absent; section 5's job budget                  | the Actions limits docs for GitHub-hosted runners                 |
| new: `analysis.provider.maxOutputTokens`   | tokens     | absent; section 5's completion tokens           | the provider's model docs, for this repository's configured model |
| new: `analysis.provider.requestsPerSecond` | count      | absent; section 5's model calls and concurrency | the provider's rate-limit docs                                    |

The config has no default model; each adopter names one. So the output-token
entry cites the model in this repository's `.github/dependabot-review.json`
and says that adopters' models may differ. L12 decides how a per-model
maximum applies (user, 2026-11-22).

`github.treeMaxFiles` bounds the pull-request files listing
(`src/github-read.ts`), not a tree. Its id keeps its name, because ids are
stable. Renaming it is out of scope.

A new entry's `test` is `none: <reason>`, the register's existing format,
until L12 makes it the hard maximum of a setting. For example:
`none: platform figure; L12 makes it the hard maximum of the GitHub request
cap`. Each new entry still names what it `protects`.

### A1. The `external` basis records its check

Every `external` entry keeps `url`, `checked`, `platformValue`, and `margin`.

- `url` is the page that states the figure. For a probed figure, it is the
  public probe record on #381.
- `checked` is the date, `YYYY-MM-DD`, on which someone read the page or
  ran the probe. It is never in the future.
- `margin` says how far the entry's value sits below `platformValue` and why,
  or `none:` with a reason.

The optional `probe` field holds:

- `command`: the script name alone, such as `npm run probe:comment-limit`.
  It never includes the arguments, because they name the test repository;
- `repositoryType`: the test repository's visibility and owner type, such
  as "private, user-owned, github.com". It never names the repository.

When a page states no fixed figure, as for limits that vary by account tier,
L9 adds no entry for it. Instead, the agent drafts a comment for #381 that
names the page, the date checked, and what the page says in place of a
figure. Posting it is Ask-first. Section 5's hard maximum for that setting
goes back to the user in L12. L9 never invents a figure.

### A2. The comment-limit probe

`npm run probe:comment-limit -- --repo <owner/name> --issue <number>` posts
and edits comments on one issue or pull request that the user names. It
refuses to run without both arguments. It reads the token from
`GITHUB_TOKEN`, as `npm run measure:demand` does, refuses to run without it,
and never prints it. It reads the repository first, and refuses when the
repository GitHub returns is this one, `andrewpucci/dependency-update-advisor`.
It compares the returned name, so a renamed or redirected name is caught too.

`src/` has no GitHub write adapter for the probe to reuse, so the probe makes
its own REST calls with the request shapes the reviewer's comment writes use:

- create: `POST /repos/{owner}/{repo}/issues/{number}/comments` with `body`;
- update: `PATCH /repos/{owner}/{repo}/issues/comments/{id}` with `body`;
- delete: `DELETE /repos/{owner}/{repo}/issues/comments/{id}`.

It measures the body in full, as the reviewer does, so any marker or
metadata in a body counts.

**Cleanup.** The probe keeps the id of every comment it creates and deletes
each one before it exits. That includes when a later step fails and when the
run is interrupted. A create whose answer is lost, for example to a timeout,
leaves no id. So the probe ends with a sweep: it lists the issue's comments
since the run started and deletes each one that the token's user wrote with
a body the probe sent. The result reports how many probe comments it could
not delete. A count above zero means the user must delete them by hand.
The sweep needs the token's user, so the probe refuses to start when it
cannot read it, as with an Actions installation token. A sweep that cannot
list the comments is reported as `failed`, and the run fails, because a lost
create may then be left behind unseen.

Each write has one of three outcomes:

- **Accepted:** create answers Created or update answers OK, and the comment
  GitHub returns has exactly the body sent. This is the test the reviewer
  applies to its own writes (`src/comments.ts`). A success whose returned
  body differs, for example because GitHub truncated or normalized it, is
  not acceptance.
- **Rejected:** GitHub answers 422, and its `errors` list has an item that
  says the body is too long: an object whose `field` is `body` and whose
  message says "too long", or any other string or object whose text says
  "body is too long". The result keeps that text. The live runs on 2026-11-22
  found GitHub sending "Body is too long (maximum is N characters)" without
  `field` `body`. The record of a 422 it cannot classify shows each error's
  `field` and `code`, so a new shape can be read from the result.
- **Anything else** makes the whole result `inconclusive`. That includes
  any other 422, such as GitHub's "submitted too quickly" content limit; a
  403 or 429 secondary rate limit; a 5xx; a network error; and a success
  whose returned body differs.

It finds the limit L as the longest ASCII body that create accepts: L is
accepted and L + 1 is rejected. The search is bounded:

1. It sends one ASCII body well above the figure the Evidence section
   reports, which GitHub should reject.
2. If the rejection's message states a maximum M, it tests M and M + 1
   only.
3. Otherwise, or if M and M + 1 don't give accept-then-reject, it searches
   by halving between an empty body and the first body's length.

A register entry caps the probe's writes per run, and another sets the pause
between writes, so it stays well under GitHub's content-creation limits.
Reaching the cap makes the result `inconclusive`. Both entries get their
values and bases when the script is written.

With k = ⌊L/2⌋, it then tells the three candidate units apart with bodies
built from one repeated character:

| Body                                | Code points | UTF-16 units | UTF-8 bytes |
| ----------------------------------- | ----------- | ------------ | ----------- |
| L ASCII characters                  | L           | L            | L           |
| k copies of U+1F600 (astral)        | k           | 2k ≤ L       | 4k          |
| k + 1 copies of U+1F600             | k + 1       | 2k + 2 > L   | 4k + 4      |
| L copies of U+00E9 (two-byte BMP)   | L           | L            | 2L          |
| L copies of U+3042 (three-byte BMP) | L           | L            | 3L          |

The two astral rows tell the units apart. The U+00E9 row is a cross-check:
it tells no unit apart from the astral rows, but a rejection there with the
astral rows accepted fits no single unit. The U+3042 row catches a second
cap: if GitHub counted code points but also capped bytes, the astral rows
would look like UTF-16, but this row would be rejected. The result names a
unit only when every outcome fits that unit alone, with no second cap.
Otherwise it is `inconclusive`. It repeats the boundary pair on update. A
limit that differs between create and update is reported, not resolved.

The reviewer's bodies are full of line breaks, and the probe's are not, so
one more body checks line endings: L units of ASCII in which every other
character is `\n`. Every unit accepts it unless GitHub counts a line break
as more than one unit, for example by normalizing LF to CRLF first. The
result records whether it was accepted.

It prints one JSON result: the date, `repositoryType`, the unit, L for
create and update, each body's HTTP status, and the count of comments it
could not delete. It has no links and no repository name. For a 422 it
cannot classify, the write's record keeps GitHub's validation messages, each
cut to `limit:probe.commentLimit.detailCodeUnits`, with no documentation
link. The runner replaces the repository, owner, and user names wherever they
appear in the stop reason and in each detail message, so GitHub's text cannot
leak them. It leaves keys and the probe's own values alone, so a name that is
also an output word cannot corrupt the result (user, 2026-11-22, after the
second live run met an unrecognized 422).

Running it is Ask-first: the user names the test repository and approves the
run. Posting the result on #381 is a separate Ask-first step.

### A3. Raising the comment limit

The raise goes ahead only when all of these hold: the unit is UTF-16 code
units or code points, create and update agree on L, and the line-break body
was accepted. The reviewer keeps measuring code units. A string never has
more code points than code units, so this never undercounts. The agent
proposes a value and a margin, and the user approves both before any change.
The entry then becomes `external`, with the probe as its source.

In every other case, L9 changes nothing about the comment limit. It stops
and returns the result to the user. The cases are:

- **Unit is bytes.** A code-unit cap set to L would undercount non-ASCII
  bodies, so it cannot simply take L. The derived path below applies instead.
  Changing what `src/comments.ts` and `src/reporting.ts` measure is its own
  change.
- **Create and update disagree,** or **the line-break body was rejected.**
  No margin can be stated from what the probe measured.
- **`inconclusive`.**

In the last two cases the entry keeps today's value and stays `unjustified`,
and its note links the probe record. The parent spec allows no `unjustified`
entry after phase 2, so L11 cannot close until the user decides this entry's
basis.

**Derived path for a byte limit** (user, 2026-11-22, after the live probe
measured bytes). When the unit is bytes, create and update agree, and the
line-break body was accepted:

- GitHub's limit becomes its own `external` entry,
  `github.comment.maxBodyBytes`, with the probe as its source and the #381
  record as its `url`.
- `comment.maxBodyCodeUnits` becomes `derived`: ⌊bytes / 3⌋. One UTF-16 code
  unit is at most three UTF-8 bytes (an astral pair is four bytes for two
  units, and a lone surrogate, if sent at all, becomes at most three), so
  a body within the derived cap never exceeds GitHub's byte limit, whatever
  its text.
- The reviewer keeps measuring code units, so no renderer changes. The
  formula is exact, so no further margin is stated.
- Using the full byte limit for ASCII-heavy bodies, by measuring bytes, is
  its own change.

The raise also changes every approved spec that states today's value. Today
the comment cap is written out in the comment capacity amendment, the
[decision brief](SPEC-decision-brief.md), the
[managed comments](SPEC-managed-comments.md) spec, and this spec. Once the
value changes, `npm run check:limits` reports each of those lines'
allowlist entries as stale. So, in L9's pull request, each of those specs
cites `limit:comment.maxBodyCodeUnits` instead of the number, its
allowlist entries are removed, and each spec's change has its own approval.
This takes those lines out of L10.

Raising the cap to the derived value does not make the R1 replay render
([#348](https://github.com/andrewpucci/dependency-update-advisor/issues/348)).
Its required body was longer than the derived cap. Measuring bytes might fit
it, because it was mostly ASCII; that belongs to the byte-measuring change
or the comment capacity amendment's own changes. No other gate moves:
publication, parity, and cutover stay separate.

### Amendment verification

- Unit tests over the probe's pure parts:
  - each body builder returns exactly the code points, UTF-16 units, and
    UTF-8 bytes in the A2 table;
  - the classifier maps each unit's expected outcomes to that unit, and maps
    a mixed set to `inconclusive`. Mutation: swap the code-point and
    code-unit hypotheses;
  - a 403, 429, or 5xx anywhere in the outcomes gives `inconclusive`.
    Mutation: treat any non-2xx status as a rejection;
  - a 422 without a too-long `body` error, such as "submitted too quickly",
    gives `inconclusive`. Mutation: treat any 422 as a rejection;
  - a Created or OK answer whose returned body differs from the one sent gives
    `inconclusive`. Mutation: accept on status alone;
  - code-point outcomes with a rejected U+3042 row give `inconclusive`,
    not UTF-16. Mutation: drop the U+3042 row from the classifier;
  - the k-copy bodies keep the A2 inequalities for both an even and an odd
    L.
- Probe tests with a fake GitHub client, which post nothing:
  - the script refuses to start without `--repo`, `--issue`, or
    `GITHUB_TOKEN`, and refuses when GitHub returns this repository's name,
    including under a different spelling passed in `--repo`. Mutation:
    compare the argument instead of the returned name;
  - every created comment is deleted when a later write throws. Mutation:
    drop the cleanup;
  - a create whose answer is lost is found and deleted by the end sweep,
    and a comment the sweep cannot delete is counted in the result.
    Mutation: drop the sweep;
  - the sweep never deletes a comment by another user or with a body the
    probe did not send;
  - reaching the write cap gives `inconclusive` and sends no further write;
  - a rejection message that states M leads to exactly the M and M + 1
    tests; one that states no maximum leads to the halving search;
  - the printed result has no repository name, URL, or token.
- A register test fails when an `external` entry lacks an `https` `url`, or
  has a `checked` that is not a real `YYYY-MM-DD` date or is after today's
  UTC date, or has a `probe` whose `command` is not `npm run <script>` for a
  `package.json` script, with no arguments.
  Both dates are UTC, so the result does not depend on the runner's time
  zone. The date check runs only in this test, never when the register
  loads.
- After L9, no entry in the scope table is `unjustified`, except the comment
  entry in one of A3's stop cases.
- After a raise, the existing exact-limit comment tests pass with the new
  value. Phase 1's boundary tests still pass. No spec states the old value,
  and `npm run check:limits` passes with those allowlist entries removed.
- `npm run check:limits`, `vp lint`, and the full check set pass.

### Amendment boundaries

- **Always:** record the date each source was checked; keep the probe
  repository's name and links out of this public repository; delete the
  probe's comments.
- **Ask first:** each probe run and its repository; posting the probe result
  on #381; the new comment value and margin; amending each spec that states
  the comment cap; the comment entry's basis after an A3 stop case.
- **Never:** run the probe against this repository or a consumer's;
  record a figure no source or probe states; shrink a margin without saying
  why; treat a probe result as covering a unit it did not test.

### Amendment out of scope

- Renaming `github.treeMaxFiles`, because ids are stable.
- Measuring comment bodies in bytes. If the probe finds bytes, that is its
  own change.
- Reproducing the S1 discovery probes as scripts. Their entries keep their
  approved notes.
- Making any limit configurable. That is phase 3.

### Amendment open questions

None.

## Job Timeout Input Amendment

**Status: approved for planning by the user on 2026-11-30; plan approved for
execution the same day; implemented for #385 and merged into `main` in
[PR #494](https://github.com/andrewpucci/dependency-update-advisor/pull/494),
2026-11-30.** The user
invoked `as-plan` on the reviewed draft after a fresh-context review whose
three blocking and seven non-blocking findings were all fixed. Its tasks
are #487 to #493. It specifies L13
([#385](https://github.com/andrewpucci/dependency-update-advisor/issues/385),
task L13 under #372): the reusable-workflow input that section 5 requires
for the job budget. Effort tier: L. It changes the reusable workflow's and
the action's declared inputs, amends two approved specs
([W1](SPEC-reusable-workflow.md) and the
[action package](SPEC-action-package.md)), deletes one register entry,
and changes `npm run check:limits`.

Decisions confirmed by the user in an interview on 2026-11-29:

- **Add the input.** This keeps the Resolved entry of 2026-11-17: the job
  budget comes from a new reusable-workflow input.
- **The input sets the job's timeout, not the review step's.** Workflow
  expressions have no arithmetic, so the job's `timeout-minutes` can't be
  written as the review step's timeout plus the app-token step's. Instead,
  the register finds the review time by subtracting the app-token step's
  timeout from the job's. This reverses which way L11 item 10(b) derived
  it. A separate job that computes the sum, and moving the job timeout to
  the hosted maximum, were both rejected.
- **The hard minimum is derived at the run's settings** (J2). A run that
  leaves the evidence deadline and the model timeout unset can't fail on
  them because the job timeout is low. It fails on the input instead.
- **Names:** `job_timeout_minutes` on `workflow_call` and
  `job-timeout-minutes` on `action.yml`. This follows the `ci_workflow` and
  `ci-workflow` pair.

Platform facts checked on 2026-11-29:

- **No arithmetic in expressions.** The
  [expressions reference](https://docs.github.com/en/actions/reference/workflows-and-actions/expressions)
  lists grouping, index, property, `!`, the comparisons, `==`, `!=`, `&&`
  and `||`. No built-in function adds or subtracts numbers.
- **`inputs` works in both timeouts.** The
  [context availability table](https://docs.github.com/en/actions/reference/workflows-and-actions/contexts)
  lists `inputs` for both `jobs.<job_id>.timeout-minutes` and
  `jobs.<job_id>.steps.timeout-minutes`.
- **Number inputs exist.** In
  [workflow syntax](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax),
  a `workflow_call` input's `type` must be `boolean`, `number` or `string`.

### Current behavior

- The job's timeout is fixed at
  `limit:workflow.dependabotReview.review.timeoutMinutes`. That is derived
  as the app-token step's timeout plus the review step's.
- The review step's timeout,
  `limit:workflow.dependabotReview.review.steps.1.timeoutMinutes`, is a
  `configured` entry. Its setting is marked provisional for L13, and its
  hard maximum is `job.reviewStepMaxMinutes`.
- `limit:job.budget` is the review step's timeout in milliseconds.
- `src/budget.ts` reads `limit:job.budget` and `limit:job.window` once, when
  the module loads, so they always hold their default values.
- `npm run check:limits` requires each `timeout-minutes` to be a literal
  that equals its entry.

### J1. The workflow input

- `on.workflow_call.inputs.job_timeout_minutes` has `type: number` and
  `required: false`. Its `default` is the default of
  `limit:workflow.dependabotReview.review.timeoutMinutes`, which is today's
  job timeout.
- The job's `timeout-minutes` is `${{ inputs.job_timeout_minutes }}`, and so
  is the review step's. The app-token step keeps its literal
  `limit:workflow.dependabotReview.review.steps.0.timeoutMinutes`.
- The review step passes `job-timeout-minutes: ${{ inputs.job_timeout_minutes }}`.
- A caller that leaves the input unset gets the default of the workflow
  commit it pins. A caller that sets it keeps that value across re-pins,
  even when it equals an old default (section 5).
- The review step's own timeout now never ends the review before the job
  timeout does. Its budget is unchanged: the pipeline still derives every
  deadline from `limit:job.budget`. So at the default, only a hung review
  gets more time before the runner stops it: until the job timeout instead
  of the old step timeout.
- A hung review then uses the job's last minutes. Today the app-token post
  step, which revokes the token, runs in the minutes the app-token step
  left unspent (the job timeout's register entry). A review that runs to
  the job timeout leaves it no minutes inside the job. The runner still runs
  the post step after a job timeout, inside its cancel deadline (resolved
  open question 3), so the token is still revoked.

### J2. Register entries

- `workflow.dependabotReview.review.timeoutMinutes` becomes `configured`:
  - **Setting:** the `job_timeout_minutes` input.
  - **Default:** today's value.
  - **Hard maximum:** `limit:github.hostedJobMaxMinutes`.
  - **Hard minimum:** `job.timeoutMinMinutes`.
  - **Basis:** `config`. The adopter bears the trade-off. A longer job
    spends more Actions minutes and keeps a PR waiting longer. A shorter one
    leaves less time for evidence and analysis. Its `approved` field cites
    the user's admission of the job budget as adopter configuration on
    2026-11-17 (section 5 and Resolved) and this amendment's approval.
- `workflow.dependabotReview.review.steps.1.timeoutMinutes` becomes derived.
  It equals the job timeout, because both read the same input. At the
  default it rises from the old step value to the job timeout. That is a
  change to a workflow `timeout-minutes`, which is Ask-first, so approving
  this amendment approves it.
- `job.budget` becomes the job timeout less
  `limit:workflow.dependabotReview.review.steps.0.timeoutMinutes`, in
  milliseconds. It is unchanged at the default.
- New `job.timeoutMinMinutes`, derived. Sum these in milliseconds, round
  the sum up to whole minutes once, and add
  `limit:workflow.dependabotReview.review.steps.0.timeoutMinutes`. No term is
  rounded on its own: rounding each term up would put the minimum above the
  default when the evidence deadline is at its hard maximum.
  - the evidence deadline at its setting
    (`limit:evidence.envelope.totalTimeoutMs`);
  - the recheck before the model call (`limit:freshness.readsPerCheck` reads
    at `limit:github.requestTimeoutMs`);
  - one model call at its setting (`limit:analysis.requestTimeoutMs`);
  - `limit:analysis.publicationReserveMs`;
  - `limit:job.freshnessAllowance`;
  - `limit:job.preStartupAllowance`.

  The minimum mirrors `limit:job.maxEvidenceDeadlineMs`. At the minimum,
  the evidence deadline at its setting is at or below its own maximum, and
  `limit:job.maxAnalysisTimeMs` holds at least one model call. Two bounds
  depend on each other here: the minimum depends on the evidence deadline,
  and the deadline's maximum depends on the job timeout. The register
  already has such a pair: the evidence deadline and the model timeout.

  The input's effective lower bound is the larger of this minimum and the
  floor in J3. So a value at the minimum never fails at the floor, even
  when the evidence deadline and the model timeout are set very low.

- `job.reviewStepMaxMinutes` is deleted, because no setting names it any
  more. Its test in `tests/reusable-workflow.test.ts` becomes a test of the
  new maximum, and `src/limits.test.ts` stops listing it. Any approved spec
  line that cites it goes into
  `scripts/limits/superseded-citations.json` (section 4).
- `github.hostedJobMaxMinutes` gets a new `effect` and `test`, because it
  is now the input's hard maximum. Its `margin` says that L12 and L13 state
  the headroom below it. It changes to `none`, with this reason: the input
  is the job timeout itself, and GitHub ends the job at this figure either
  way. The pipeline's own window ends earlier, by the app-token step's
  timeout and `limit:job.preStartupAllowance`. Changing an `external` entry
  is Ask-first (section 6), so approving this amendment approves it.
- Tests that pin the old direction change with it:
  - `src/config.limits.test.ts` asserts that the job timeout is
    configurable but never a config field. It names the review step's
    entry, which J2 makes derived, so the assertion would pass whatever the
    code did. It must name
    `workflow.dependabotReview.review.timeoutMinutes`.
  - `src/limits.test.ts` checks that `job.budget` and `job.window` derive
    from the review step's timeout. It changes to derive them from the job
    timeout less the app-token step's.
  - `tests/reusable-workflow.test.ts` pins literal step and job timeouts.
    It changes to the input expressions and the register's defaults.

### J3. The action reads the input

- `action.yml` declares a required `job-timeout-minutes` input with no
  `default`, which W1 Requirement 12 requires of every action input.
- `parseRuntime` (`src/runtime.ts`) reads the input. A value that isn't a
  plain decimal whole number with no sign, leading zero or spaces, or that
  is above `limit:github.hostedJobMaxMinutes`, makes `parseRuntime` return
  `null`, as a malformed `ci-workflow` does. The run then fails closed.
- `parseRuntime` also rejects a value below a new derived floor,
  `job.timeoutFloorMinutes`, which does not depend on the config. The config
  is parsed inside the snapshot (`src/startup.ts`, `src/pipeline.ts`), after
  three groups of reads:
  - the workflow is resolved;
  - the event is verified, and the entry recheck runs;
  - the snapshot reads up to the config blob.

  Two deadlines apply to them:
  - **Freshness reads** are measured against `limit:job.window`. A small
    input, such as one at or below the app-token step's timeout, makes
    `limit:job.budget` zero or negative. Those reads are then refused, and
    the run stops as "workflow could not be verified" at startup or as a
    verification failure at entry. It never reaches the minimum check.
  - **Snapshot reads** are measured against the evidence deadline at its
    default, not the job window. A short job can end under them, and then
    the runner stops the step.

  The floor holds the app-token step's timeout,
  `limit:job.preStartupAllowance`, and each of these reads at
  `limit:github.requestTimeoutMs`. The sum is rounded up to whole minutes
  once. The read counts come from register entries pinned by tests, not a
  count made during planning:
  - `limit:freshness.startupReads`;
  - `limit:freshness.entryReads`;
  - `limit:freshness.readsPerCheck` for the entry recheck;
  - a new structural entry, `snapshot.preConfigReads`, for the snapshot
    reads up to and including the config blob. These are a prefix of the
    reads that `limit:snapshot.fixedReads` counts.

- From startup on, the run uses the register evaluated at the input, so
  `limit:job.budget`, `limit:job.window` and every entry derived from them
  follow it. `src/budget.ts` reads these per run, not once when the module
  loads.
- **One settings map.** Today the config parser builds the run register
  only from `limits.` fields (`settingFields` and `configRegister` in
  `src/config.ts`), and the snapshot replaces the run register with that
  one (`src/snapshot.ts`). That would drop the input, and every deadline
  after the config would go back to the default. So the input and the
  config's explicit settings form one settings map. Every caller that
  checks bounds, builds the config register or compares a reparse with the
  run register (`checkSettings`, `configRegister`, `runsWith`) receives
  that map, on the first parse and on every reparse.
- **The minimum is checked on every run.** When the run's settings are
  known, the reviewer checks the input against `job.timeoutMinMinutes` at
  those settings, before any other bound. This includes a run with no
  config file: `loadTrustedReviewConfig` returns the defaults without
  parsing when the file is missing, and the check must still run there. A
  value below the minimum fails with category `limits`, as a setting
  outside its bounds does. The message names the input, not the evidence
  deadline. The failure path takes the input's name from the settings map,
  since it is not a config field. The value is never clamped.

### J4. `npm run check:limits`

- A `timeout-minutes` may be the expression
  `${{ inputs.job_timeout_minutes }}` only in two places:
  - where its entry is the configured job timeout;
  - where its entry is derived with the job timeout as its only input, and
    its formula returns that input unchanged.

  The check confirms the second case by evaluating the entry at the
  default, the minimum and the maximum and comparing it with the job
  timeout. In both cases the input's `default` must equal the job timeout's
  default. Any other expression, or an alias, still fails, and a literal
  must still equal its entry.

- The check evaluates the register at the input's minimum, in addition to
  the defaults and each hard maximum. It fails when:
  - a setting leaves its bounds;
  - a derived value is not finite;
  - the minimum is above the maximum at the defaults;
  - `job.timeoutFloorMinutes` is above `job.timeoutMinMinutes` at the
    defaults. That would mean the floor, not the minimum, rejects a value
    at the default settings.

### J5. Companion amendments

These land in L13's implementation PR. Each needs its own approval, which
may come with this amendment's.

- **W1 Workflow contract:** the expected YAML gains the input, the two
  timeout expressions and the new `with` key. "those four inputs" becomes
  "those five inputs".
- **W1 Requirement 2:** `on.workflow_call.inputs` declares exactly
  `ci_workflow` (string, required) and `job_timeout_minutes` (number, not
  required, with the default in J1). The heading "Named secrets and one
  input" changes to match.
- **W1 Requirement 5:** the expected workflow object gains the input and
  the review step's new `with` key. Its job and step keys are unchanged.
- **W1 Requirement 9:** the expression set gains `inputs.job_timeout_minutes`
  at three paths: the job's `timeout-minutes`, the review step's
  `timeout-minutes`, and `with.job-timeout-minutes`. "Exactly these six"
  becomes "exactly these nine".
- **W1 Requirement 10:** the job's and the review step's timeouts read the
  input (J1). The app-token step's timeout stays a literal.
- **W1 Requirement 12:** `action.yml` declares exactly five inputs. The new
  one is `job-timeout-minutes`, required, with no default. The review step
  gains the matching `with` key.
- **W1 testing table:** new mutations for R2 (drop the default; make the
  input required; make it a string), R9 (read another input at one of the
  three paths), R10 (a literal job timeout; the two timeouts read different
  inputs) and R12 (add a default to `job-timeout-minutes`). The existing
  mutations change: "add a second input" (R2) becomes "add a third input",
  and "add a fifth input" (R12) becomes "add a sixth input".
- **Action package Requirement 1:** "the four W1 action inputs" becomes
  "the W1 action inputs".
- **W2 item 10(b)** (`SPEC-review-orchestration.md`): `JOB_BUDGET_MS` is
  the job timeout less the app-token step's, no longer the step timeout.
  The job timeout is the input, no longer the step timeout plus the
  app-token step's.
- **Config parser, second validation pass** (`SPEC-config-parser.md`):
  - the register is built at the explicit settings and the job timeout
    input (J3's one settings map);
  - a failure names the field, or the input when the input breaks a bound;
  - the reads that load the file use the register at the input, not the
    default register.
- **Review config, L12 amendment** (`SPEC-review-config.md`): the rest of
  the run uses the register at the file's settings and the input, not the
  file's settings alone.
- **This spec, section 5:** the job budget bullet cites this amendment for
  the input.

### Job timeout input success criteria

These are the acceptance criteria for L13. The user must approve them
before planning.

1. **A lower input moves the deadlines.** A run with `job-timeout-minutes`
   below the default and at or above the minimum gets its `limit:job.window`,
   analysis deadline and freshness window from the input. The evidence
   deadline's hard maximum moves with it. The test reads the analysis
   deadline and a freshness window inside the snapshot callback, with a
   config file that sets some other `limits` field, so a run register that
   drops the input fails it. A reparse during analysis is accepted.
2. **Values out of bounds fail, and nothing is clamped.**
   - These fail closed at `parseRuntime`: a value above
     `limit:github.hostedJobMaxMinutes`, zero, a negative number, a
     fraction, an empty value, a value with spaces or a leading zero, and
     a value below `job.timeoutFloorMinutes`. The hard maximum and the floor
     themselves pass.
   - A value at the minimum passes at the settings' lowest values, where
     the floor is the larger bound (J2).
   - A value below `job.timeoutMinMinutes` at the run's settings fails
     with category `limits` and names the input. The minimum itself passes.
     The same holds when the repository has no config file.
   - Two-setting case: a lower evidence deadline lowers the minimum, and an
     input that failed at the default deadline then passes.
3. **An explicit value survives a default change.** GitHub fills in the
   workflow's `default`, so the action always receives an explicit value,
   and no test here can watch GitHub do it. The code proves two things
   instead. Criterion 4 ties the workflow `default` to the register
   default. And in a copy of the definitions with the register default
   changed, a runtime environment whose `job-timeout-minutes` equals the old
   default still yields the old `limit:job.budget` inside the run. The test
   goes through `parseRuntime` and the startup run register, so code that
   drops an input equal to the default fails it.
4. **`npm run check:limits`** fails on each of these and passes on the
   tree:
   - an input default that differs from its entry;
   - a `timeout-minutes` expression other than the input, including a
     review step that reads a different input from the job;
   - a derived review-step entry whose value differs from the job timeout
     at the default, the minimum or the maximum;
   - a floor above the minimum at the defaults.

   It also evaluates the register at the minimum.

5. **The W1 tests fail on their new mutations:** each J5 mutation makes its
   named R2, R9, R10 or R12 test fail.
6. **No other value changes at the defaults.** Evaluated at the defaults,
   the register's values differ from `main` only in the review step's
   timeout (J2), the deleted `job.reviewStepMaxMinutes`, and the new
   `job.timeoutMinMinutes`, `job.timeoutFloorMinutes` and
   `snapshot.preConfigReads`. Bases, effects, margins and tests change as
   J2 and J3 say.
7. **Every gate passes:** `npm run check`, `npm test`, `npm run lint`,
   `npm run check:limits`, `npm run format:check` and `git diff --check`.

### Job timeout input boundaries

- **Ask first:** the input's default value; any other new input; changing
  the app-token step's timeout; making the input required.
- **Never:** clamp the input; let `limit:job.window` run past the job
  timeout less the app-token step's timeout; take the job budget from
  anything other than the input.

### Job timeout input out of scope

- `docs/budget-guide.md`, which is L14
  ([#386](https://github.com/andrewpucci/dependency-update-advisor/issues/386)).
- Self-hosted runners. The workflow's `runs-on` is fixed.
- Bounding the job setup and the app-token post step. They still run in
  the app-token step's unspent minutes, as the job timeout's register entry
  says. If they need more, the review ends early and fails closed.
- Changing the caller in this repository, which leaves the input unset.

### Job timeout input open questions

1. Should a malformed input fail closed silently at `parseRuntime`, as a
   malformed `ci-workflow` does (J3), or publish a `limits` status the way
   a value below the minimum does? Best guess: silently, as `ci-workflow`
   does. A value that GitHub's `number` type accepted but the action
   rejects means the workflow and the action disagree, and that is not a
   config error.
2. Should the floor (J3) hold every read before the config is parsed, or
   only keep `limit:job.window` positive? Best guess: hold the reads. A
   positive window alone lets an input just above the app-token step's
   timeout starve the event checks. The run then fails verification rather
   than naming the input.
3. Does GitHub run an action's post step, such as the app-token
   revocation, after the job reaches its timeout (J1)? Checked on
   2026-11-30, the
   [metadata syntax](https://docs.github.com/en/actions/reference/workflows-and-actions/metadata-syntax)
   says `post` runs by default, with `post-if` defaulting to `always()`.
   The [workflow syntax](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax)
   says only that GitHub cancels the job at its timeout. Neither page says
   what happens to post steps on a timeout.

   **Resolved, 2026-11-30 (L13 task 1,
   [#487](https://github.com/andrewpucci/dependency-update-advisor/issues/487)),
   from the `actions/runner` source at commit
   `4812b901a6bfdbca2366376b798a6c1d28c4371f`:** they run.
   - A job timeout reaches the runner as a cancel request
     (`src/Runner.Listener/JobDispatcher.cs`). The steps loop cancels the
     step that is running, marks the job cancelled, and then runs the post
     steps (`src/Runner.Worker/StepsRunner.cs`).
   - A node action's post step with no `post-if` has the condition
     `always()` (`src/Runner.Worker/ActionManifestManager.cs`), which holds
     for a cancelled job. The post step runs on a fresh cancellation token
     (`src/Runner.Worker/ExecutionContext.cs`).
   - The listener kills the worker a fixed time after the cancel, set by
     the cancel message's timeout and never under a minute
     (`JobDispatcher.cs`). The post step must finish inside that time. The
     app-token action's single revocation request does.
   - A step that reaches its own timeout fails only that step. The job then
     goes on to its `always()` post steps.

   The service side (that a job timeout is sent as a cancel request, and
   the cancel timeout hosted runners get) is inferred from the runner
   source, not documented. Nothing in J1 changes.

## Budget Guide Amendment

**Status: approved for planning by the user on 2026-11-30; plan approved for
execution the same day; implemented for #386 and merged into `main` in [PR
#506](https://github.com/andrewpucci/dependency-update-advisor/pull/506),
2026-11-30**, after a fresh-context review. Its three blocking findings and nine
of its eleven non-blocking findings were fixed in the draft; the other two
became open questions 3 and 4, which the user resolved with the rest (see Budget
guide resolved questions). A second fresh-context review of the approved text
found three blocking and seven non-blocking findings; the user confirmed the
fixes for all ten the same day, and invoked `as-plan` on the result, which
approves it for planning. Its tasks are #496 to #505. It specifies L14
([#386](https://github.com/andrewpucci/dependency-update-advisor/issues/386),
task L14 under #372): the adopter guide that section 3 requires. Effort tier: L.
It adds a field to the exported `LimitSetting` type, changes `npm run
check:limits` and the guide generator, and amends section 3 of this spec. #386
rates it S because it assumed a hand-written page.

Decisions confirmed by the user on 2026-11-30:

- **The guide keeps the values it generates.** Section 3 says the guide
  links to the register for defaults and maxima and does not copy them.
  L12 ([PR #479](https://github.com/andrewpucci/dependency-update-advisor/pull/479))
  instead generates `docs/budget-guide.md` from the register with
  `npm run limits:guide`, and `npm run check:limits` fails when the file
  differs from what the register generates. Section 3 guards against an old
  number competing with the register. A generated, drift-checked copy can't
  compete with it, and adopters need the maximum at the defaults, which is
  only computed, never written. Section 3 is amended to match (G5), and
  #386's second acceptance criterion changes with it.
- **The reason to change a setting lives in the register.** Each adopter
  setting gets an adopter-facing `tradeoff` field (G1). The existing `bears`
  string can't serve: it mixes the trade-off with approval history, issue
  numbers, source paths and measurement runs.

An **adopter setting** here is a `configurable` entry whose `setting` an
adopter can set: a `limits.*` config field or an `inputs.*`
reusable-workflow input. `limit:evidence.envelope.maxResponseBytes` is
`configurable` but internal (L12 decision 2(b)), so it is not one.

### Budget guide current behavior

`docs/budget-guide.md` exists on `main`, generated by
`scripts/limits/budget-guide.ts`. For each `limits.*` field it states the
register entry, default, minimum, maximum and effect. It also states the
joint maximums and the rules the parser applies. It lacks four things
section 3 and #386 ask for:

1. **No reason to change a setting.** Section 3 asks why an adopter might
   lower or raise each limit. The guide gives only what happens when a run
   reaches it.
2. **The job timeout is missing.** `settingsOf` keeps only settings that
   start with `limits.`, so `inputs.job_timeout_minutes`, the input L13
   added, has no section. #386 asks that every configurable limit be
   covered. The intro's rules are also written for config fields only, and
   several are false for the input (G2).
3. **No link to the published schema.** Section 3 asks for a link to
   `schemas/review-config-v1.json`. The intro names only `src/limits.ts`.
4. **Hand-written numbers in effect text.** A scan at `5522fce` of every
   adopter setting's `effect` found three strings that state a number or a
   source path by hand. All three print in the guide:
   - `limit:context.maxTotalSourceReadBytes` names its default size in MiB.
   - `limit:advisory.discovery.spellingCeiling` names the separator count
     its default allows.
   - `limit:w2.uv.maxRoots` cites a source file by line number.

   The drift check doesn't catch these, because the generator copies the
   string unchanged. A value change would leave them wrong in both the
   register and the guide. No check scans register strings: the spec
   check reads only `docs/specs/`.

Nothing outside `docs/specs/` links to the guide.

### G1. A `tradeoff` field on each adopter setting

`LimitSetting` in `src/limits.ts` gains an optional string, `tradeoff`. It
tells an adopter why they would lower the setting and why they would raise
it, in terms of what they bear: cost, quota, run time, coverage or
disclosure. It cites other entries as `limit:<id>` and other settings by
field name. It has no digit outside a `limit:<id>` citation and no path
under `src/`, `scripts/` or `tests/` (G4).

```ts
{
  setting: 'limits.analysis.maxCalls',
  maximum: 'analysis.maxCallsMax',
  tradeoff:
    'Lower it to cap model cost per review. A large PR then leaves more units without an assessment (call_budget). Raise it when reviews report call_budget and the extra calls are worth their cost.',
}
```

`npm run check:limits` fails when an adopter setting has no `tradeoff`,
or an empty one, and when an internal setting has one, since nothing
prints it. The rule sits beside the check's existing setting rules, not
in the register's load-time validation (`checkRegister`), so a missing
`tradeoff` never stops the shipped action, and test fixtures that build
settings need none.

`bears` keeps its text. It stays the record of who bears the trade-off and
which approval admitted the setting. `tradeoff` must not contradict it.

### G2. The generator covers every adopter setting

The guide has a section for every adopter setting and none for an internal
one.

- Each section prints its `tradeoff` under a "Why change it" line, before
  its effect.
- The generator writes rules for a group, such as the `limits` rules in
  the intro and the "Workflow input" group's rules below, but no note
  keyed to one setting's id. The note it adds today to
  `limits.coverage.packetChanges` ("Raising it needs
  `limits.analysis.maxCalls` raised too") moves into that setting's
  `tradeoff`, as prose that cites the ids. The computed numbers the note
  prints today go, since `tradeoff` has no digits.
- The input's section, and each section whose bounds derive from the job
  timeout, gets a generated line naming the others. The generator finds
  them by walking the register's `derived` formulas from the input's
  entry, so the list can't drift. On `main` the dependent settings are
  `limits.evidence.deadlineMs`, `limits.analysis.requestTimeoutMs` and
  `limits.coverage.packetChanges`. Their maxima derive from the input,
  but don't always move with it: another bound can bind first, as the
  runner heap does for `limit:packet.changesMax` at and above the
  input's default. So the generated line says only that the bounds
  derive from the input, and makes no claim about which way they move.
- The intro names both places a setting lives, links
  `schemas/review-config-v1.json` for the field names and types, and links
  `src/limits.ts` for each entry's basis. Its "How the settings are
  checked" rules say they apply to the `limits` fields.
- Each section's heading is a `###` heading whose whole text is one code
  span naming the setting as the adopter writes it: the field path for a
  `limits.*` field, such as `limits.analysis.maxCalls`, and the input
  name for an `inputs.*` input, `job_timeout_minutes`. Group titles and
  "Joint maximums" are `##` headings, and no other `###` heading appears.
- The job timeout gets its own group, "Workflow input", with its own rules.
  Its section states, as `main` behaves today:
  - The input is `job_timeout_minutes`, set under `with:` in the caller's
    job that uses the reusable workflow, not in
    `.github/dependabot-review.json`. It works with or without a config
    file.
  - Its default and maximum, and two lower bounds: the floor,
    `limit:job.timeoutFloorMinutes`, which holds at any settings, and the
    minimum, `limit:job.timeoutMinMinutes`, worked out at the run's
    settings. The value must be at or above the larger of the two (J2).
    The generator prints the floor, which `LimitSetting` doesn't name
    today. The plan decides whether `LimitSetting` gains a field for it or
    the generator names it for this group.
  - The workflow declares the input as a number, so GitHub handles a value
    that isn't one. The workflow passes it to the action as
    `job-timeout-minutes`, and the action's messages use that name. A
    fraction, or a number above the maximum or below the floor, stops the
    job before any read. The guide quotes the log line the action writes:
    `dependabot-review: job-timeout-minutes input invalid; no review ran.`
    when the input is the only invalid runtime input, and otherwise
    `dependabot-review: runtime configuration invalid; no review ran.`
  - A value below the minimum fails the review config with category
    `limits`, naming the input. A low input fails on the input, never on
    a `limits` field left unset.
  - The reads that load the config file run within the input's job time,
    unlike the `limits` fields, which don't apply to those reads.
- The dependency runs both ways, and the guide says both:
  - The input's section, and each section whose maximum or minimum
    derives from the job timeout, gets a generated line naming the others
    (above).
  - The input's minimum derives from some `limits` fields: on `main`,
    `limits.evidence.deadlineMs` and `limits.analysis.requestTimeoutMs`.
    Raising one of them can raise the input's minimum, and the failure
    then names the input. The input's section gets a generated line
    naming those fields, and each of their sections gets one naming the
    input. Internal settings are left out of both lines.

### G3. Effect text states no value

The three `effect` strings in Current behavior item 4 cite the entry, or
say "the setting", instead of the number. The `uv` string names the rule,
not a source line. No value changes.

### G4. `npm run check:limits`

The check gains two rules, beside its existing guide drift check:

- **Coverage.** The set of setting headings in the guide file (G2) equals
  the set of adopter settings: none missing, none extra. It reads every
  `###` heading, maps a `limits.*` heading to the same `setting`, and maps
  any other heading `name` to `inputs.name`. The rule lists
  adopter settings from the register's `configurable` entries itself, not
  through the generator's `settingsOf` or any predicate the generator
  uses. So a generator that drops a setting, or lists an internal one,
  fails this rule. The drift check can't see either, because it compares
  the file only with the generator's own output.
- **No hand-written values.** An adopter setting's `tradeoff` or its
  entry's `effect` fails when it has a digit outside a `limit:<id>`
  citation, or a path under `src/`, `scripts/` or `tests/`. This is
  stricter than the spec check's matcher, which skips values below its
  floor. The scan above found three
  such strings and G3 fixes them, so the rule needs no allowlist. The
  generator's computed lines are exempt; they are not register strings.

The generator test in `tests/limits/check-limits.test.ts`, which today
selects settings that start with `limits.` and expects 32, selects adopter
settings the same way the coverage rule does, so it covers the input
too.

Tests of the generator's derived-from lines (G2) compute the expected
settings with their own walk over each entry's `basis.inputs`. They don't
call `dependents()` or `sharedSettings()`, which the generator may use, so
a defect in those helpers can't pass both.

A generator test also checks the generator's own text for hand-written
values. Every digit in the guide sits on a computed line (a default,
minimum, floor, maximum or joint maximum line) or inside a `limit:<id>`
citation, or is on the test's explicit list of exceptions with a reason
for each. The only exception on `main` is the intro's rule that a field is
at least 1, a positivity check rather than a limit (section 5).

### G5. Section 3, amended

When this amendment is implemented, section 3 gets this note:

> Amended (L14, #386): the guide is generated from the register by
> `npm run limits:guide`, and `npm run check:limits` fails when it differs.
> It states each setting's default and bounds, evaluated at the defaults,
> because a generated copy can't compete with the register. It does not
> state them by hand. For each adopter setting it gives the register's
> `tradeoff` as the reason to lower or raise it.

The intent entry of 2026-11-17 under Resolved, which says the guide links
to exact values instead of copying them, gets a matching note that points
to section 3's. Section 2 gets one too: the generated guide is the one
place outside the register that states limit values, and only because it
is generated and drift-checked.

#386's first acceptance criterion becomes "Every adopter setting is
covered", since `limit:evidence.envelope.maxResponseBytes` is
`configurable` but internal. Its second becomes: "The guide states no
register value by hand, and `check:limits` passes."

`docs/adoption-setup.md` gains a line, beside its link to the repository
adoption spec, that points adopters to the guide for review budgets.

### Budget guide success criteria

These are the acceptance criteria for L14. The user must approve them
before planning.

1. **Every adopter setting is covered.** The guide has a section for each
   `limits.*` field and for `job_timeout_minutes`, and none for an internal
   setting. Mutations, each with the guide regenerated so the drift check
   passes: drop the input's section; add a section for
   `limit:evidence.envelope.maxResponseBytes`. The coverage rule (G4)
   fails on each.
2. **Every adopter setting says why to change it.**
   - `npm run check:limits` fails when an adopter setting lacks
     `tradeoff`, and when an internal setting has one. Mutations: delete
     one setting's `tradeoff`; add a `tradeoff` to
     `limit:evidence.envelope.maxResponseBytes`.
   - Each section prints its `tradeoff`. Mutation: drop the "Why change
     it" line from the generator. A generator test fails.
   - Each section's bullets carry exactly the labels the generator writes
     for every section in its group: register entry, default, minimum,
     maximum, why change it, and what happens, plus the derived-from line
     where G2 calls for it and the floor line in the input's section. A
     generator test checks each section's labels. Mutation: restore the
     `packetChanges` note. The test fails.
3. **The input's rules are stated.** The "Workflow input" section states
   where the input is set, the floor and the minimum and which one
   governs, and both failure modes in G2. A generator test checks each.
   Mutation: print the input with the `limits` group's rules. The test
   fails.
   - The input's section lists every setting whose bounds derive from the
     job timeout, and every `limits` field its minimum derives from; each
     of those sections names the input. A generator test computes both
     lists with its own walk over `basis.inputs` (G4). Mutations: drop one
     setting from each generated list. The test fails on each.
   - The section quotes both log lines. Mutation: change the action's
     message in `src/startup.ts` without regenerating the guide's quote.
     A test that compares the quote with the message fails.
4. **No value is written by hand.** `npm run check:limits` fails when an
   adopter setting's `tradeoff` or `effect` has a digit outside a
   citation, or a source path. Mutations: write one setting's default into
   its `tradeoff`; restore each of the three G3 strings. The generator
   test in G4 fails when the generator's own text has a digit off a
   computed line. Mutation: add a fixed minute count to the "Workflow
   input" rules.
5. **The drift check still holds.** A hand edit to a default line in
   `docs/budget-guide.md` fails `npm run check:limits`.
6. **The guide links the schema and the register,** and its intro names the
   config file and the workflow input as the two places settings live.
   `docs/adoption-setup.md` links the guide. A generator test checks the
   intro's links. A test in `tests/limits/check-limits.test.ts` checks
   that `docs/adoption-setup.md` links `budget-guide.md`; markdownlint
   doesn't check that a link exists or resolves. Mutation: delete the
   adoption doc's line. The test fails.
7. **No limit changes.** Evaluated at the defaults, every register value,
   bound, basis and test is unchanged from `main`. The config parser,
   published schema and workflow are unchanged. The action bundle is
   rebuilt, because register strings ship in it; it changes only in those
   strings and the `tradeoff` validation.
8. **Every gate passes:** `npm run check`, `npm test`, `npm run lint`,
   `npm run check:limits`, `npm run lint:md`, `npm run format:check`,
   `git diff --check`, and `npm run build` followed by
   `git diff --exit-code`, as CI's bundle drift step runs them.

### Budget guide boundaries

- **Always:** generate the guide, never hand-edit it; cite entries as
  `limit:<id>` in `tradeoff` and `effect` text.
- **Ask first:** any `tradeoff` text before it merges, since adopters read
  it as advice; any value change; any change to which settings are adopter
  settings.
- **Never:** state a register value by hand in the guide or in an adopter
  setting's register strings; list an internal setting as one adopters can
  set.

### Budget guide out of scope

- Hand-written numbers in the `effect` text of entries that are not
  adopter settings. Adopters don't read those in the guide. A follow-up can
  widen G4 to the whole register.
- Rewriting `bears`.
- Changing how the action handles an invalid input. The guide describes
  `main` as it is.
- A rendered page of the internal limits. Section 3 still rules it out.

### Budget guide resolved questions

The user resolved these with the best guesses on 2026-11-30.

1. **G4 covers adopter settings only,** not every register string.
   Adopter settings are what the guide shows, and a register-wide sweep
   needs its own allowlist sizing, as section 4's spec check did. It stays
   out of scope.
2. **The `packetChanges` note moves into its `tradeoff`** (G2), as prose
   that cites the ids, without the computed numbers.
3. **The guide does not print `protects`.** The heading, the effect and
   `tradeoff` say what each setting bounds. Four adopter settings'
   `protects` strings hold hand-written digits, and printing them would
   widen G4 to `protects`.
4. **The guide names the settings whose bounds derive from the job
   timeout** (G2), in a generated line on the input's section and on each
   of theirs.

## Publish-Time Token Weight Amendment

**Status: approved for planning by the user on 2026-11-30, and its plan
approved for execution the same day, after its merge into `main` in
[PR #515](https://github.com/andrewpucci/dependency-update-advisor/pull/515);
P1 and P2 implemented for
[#514](https://github.com/andrewpucci/dependency-update-advisor/issues/514)
in [PR #522](https://github.com/andrewpucci/dependency-update-advisor/pull/522),
2026-12-01, with the results recorded on #514. P3 is for a later
revision.**
The user approved the fourth revision for planning. Three fresh-context
reviews had asked for changes: the first revision's proposed weights were
unsound, the second revision's probe could not be built as written, and the
third left the reader's clock, one chunk choice, a formula check and the cost
a read undefined (see Token weight review record). The user chose to measure
first. This revision specifies a committed probe and its recorded
results, and leaves the charge, the byte share and the R1 target to a later
revision that uses those results. Effort tier: L. It adds a probe mode, a
committed fixture and probe tests, and changes no register value.

The R1 demand measurement of 2026-11-30
([#350](https://github.com/andrewpucci/dependency-update-advisor/issues/350#issuecomment-7297999021))
found 44 of 105 npm members without a publish time, each stopped with reason
`budget`. The investigation in [PR
#512](https://github.com/andrewpucci/dependency-update-advisor/pull/512)
traced them to `limit:research.maxWork`: R1's packuments total about 7.8M
parser tokens, 2.3 times the cap. The reader spends one work unit a parser
token, and a work unit is priced at what a research reader's copied entry
costs (`limit:runner.parseMsPerResearchWorkUnit`). Against a work unit timed
on the same machine at the largest count its harm series times, a parser token
on a real packument costs about a quarter of a unit since [PR
#513](https://github.com/andrewpucci/dependency-update-advisor/pull/513); at
the smallest count, 0.33 to 0.42 of a unit (the pooled and slowest-packument
rows below, from the scratch log with #513). So on real packuments the reader
may stop well before the CPU the work cap allows. On crafted input some tokens
cost more than a unit, so a lower charge needs measurement first.

Decisions confirmed by the user on 2026-11-30:

- **Measure what a token costs** before deciding on the budget.
- **Make the reader synchronous first.** Done in #513.
- **Measure first, then decide the charge.** After the first review, the user
  chose to rewrite the amendment around a committed probe instead of fixing
  the first revision's weights, and after the second and third reviews, to
  fix all of their findings.
- **Rule out raising the work cap.** Raising `limit:research.maxWork` about
  six times, as the heaviest corpus PRs would need, would let a slow runner
  spend more than the evidence deadline parsing. Coverage comes from charging
  tokens at their measured cost instead.
- **The tracking issue** is a new task issue, linked from #480 and the #350 R1
  result: [#514](https://github.com/andrewpucci/dependency-update-advisor/issues/514).
- **Keep the top size at four times today's share.** At
  `limit:job.maxEvidenceDeadlineMs` and a charge near a quarter of a unit, the
  share could reach about twice that, so P3 caps the share at the largest size
  timed or extends the probe. A top size from the share at that deadline would
  roughly double an hour-long run, and the heap at that size is not confirmed.
- **Floor the live slope at 0** (the user, 2026-12-01, after the review of PR
  #522). Noise can make larger packuments read faster and the fitted slope
  fall; a cost a token below 0 is not a cost, and the rounding rule covers
  only costs of 0 or more. A floored slope and its ratios print as 0.

### Token weight scratch measurements

These come from one machine (Node 24.18.0, 2026-11-30) and different tools,
and show the pattern the probe has to settle, not values to record. Crafted
rows are single invocations with the reader's caps lifted, one warm-up and
three timed runs, keeping the slowest; most come from the first review's
probe, the plain-string and escape rows also from the author's, whose output
was not saved. Every crafted row ran with the reader's clock stubbed to 0. The
reader reads its clock on every token, so on 12 MB of numbers production's
`performance.now()` made a read about 18% slower (third review, confirmed by
the author), and whitespace runs no slower. The live-packument rows ran with
`performance.now()`, so they and the crafted token-dense rows are not directly
comparable.

| Input                                                                                                     | Source                                                               | Cost                                                                                                                    |
| --------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Research work unit, `objects` shape                                                                       | `npm run probe:parse-cost -- harm research`, 3 invocations of 5 runs | 0.748 µs a unit at `limit:runner.parseCountResearchWorkUnit` units; 0.477 measured at the smallest count (0.480 fitted) |
| The 30 packuments `npm run probe:parse-cost -- packument` lists (18.2M tokens), reader before #513        | author's probe, one invocation of 5 runs                             | 0.38 µs a token pooled (slowest runs over all tokens); 0.41 on the slowest packument of at least 100K tokens            |
| The same, with #513                                                                                       | author's probe                                                       | 0.16 µs a token pooled; 0.20 on the slowest packument of at least 100K tokens                                           |
| Crafted 24 MB bodies with many tokens a byte (numbers, literals, empty values, short keys, short strings) | first review                                                         | 0.10 to 0.16 µs a token                                                                                                 |
| Crafted 24 MB bodies of plain strings a thousand bytes or longer                                          | author and first review                                              | 2.2 to 5.2 ns a byte (0.56 to 1.12 µs a token)                                                                          |
| Crafted 24 MB bodies of whitespace runs and multibyte strings                                             | first review                                                         | up to 5.5 ns a byte (up to 1.82 µs a token)                                                                             |
| Crafted 24 MB bodies of `\u` escapes or surrogate-pair escapes                                            | author and first review                                              | 13 to 30 ns a byte                                                                                                      |

What follows from these:

- **No single token weight fits.** A token's cost ranges from about 0.1 µs to
  about 1.8 µs with its content. Real packuments sit near 0.16 to 0.20 µs.
- **A byte's cost varies about fourteenfold with its content,** from 2.2 to
  30 ns across the byte-heavy rows. Token-dense bodies cost the most a byte
  (up to 146 ns), but their tokens carry it. Escapes cost the most of the
  byte-heavy shapes found.
- **Whether a token's cost depends on body size is not settled.** One shape of
  short escaped strings cost 0.20 µs a token at 24 MB and 0.13 at 80 MB, in
  single invocations.
- **The machine and Node version do not cancel out cleanly.** The work unit's
  cost a unit grows with the count. The register's fixture (Node 24.22.3,
  invocations up to 1.67 times apart) and the scratch run (Node 24.18.0, up to
  1.07 times apart) differ 2.17 times on the `objects` shape at the largest
  count timed and 2.66 times at the smallest. So a token-to-unit ratio depends
  on which count it is taken at.
- **Small packuments carry a fixed cost a read,** so their cost a token
  overstates the token's cost. A least-squares fit across packuments does not
  measure that cost: on the scratch logs its intercept is 1.5 to 1.8 ms with
  #513, more than the whole read of the smallest packuments (0.5 to 1.3 ms),
  and −1.1 ms before it. P1 times it directly.

### Token weight current behavior

- The reader spends one `limit:research.maxWork` unit a parser token over its
  own lifetime (`spend` in `src/evidence/npm-publish-times.ts`). Bytes are
  charged to the byte share, not to work.
- The byte share's hard maximum is `limit:research.maxWork` divided by
  `limit:npm.packumentMinTokensPerByte`. Left unset, the share follows it.
- #512 refuses a lookup unsent once the work cap or the byte share is spent.
- Members past the cap get publish-time coverage `unavailable` with reason
  `budget`, as the #480 partial-coverage acceptance allows.

### P1. The probe mode

A new mode, `npm run probe:parse-cost -- publish-times`, times the production
reader. It prints aggregates only, by shape name or packument position, never
a package name or URL.

**The reader.** Every timed read uses a new reader from
`createNpmPublishTimeReader` with production's clock, the `now` that
`src/startup.ts` passes, `performance.now()`, because the reader reads its
clock on every token. The timeouts are lifted rather than the clock stubbed.
Also lifted: the response-byte, total-byte, JSON-entry and work caps.
`limit:research.maxJsonDepth` and `limit:research.maxRetainedBytes` stay at
their defaults. The stub fetch answers with the body and a JSON content type,
as the reader requires.

**Invocations.** It follows the harm probes' rule (`HARM_FIT_RULE` in
`src/limits.ts`): 3 separate Node invocations of `measure.ts`, each timing 5
runs of every point after a warm-up. `combineInvocations` keeps each point's
slowest run across invocations, and every cost is computed from those slowest
runs.

**Live packuments.** The parent process (`run.ts`) fetches the `packument`
list once, before any invocation, into a temporary directory outside the
repository that is never committed, and every invocation times the same bytes
from those files. The parent deletes the directory when the run ends, whether
or not it succeeds. Each live packument is timed as fetched, under its own
`name` field, since the reader checks the name, asking for the version its
`dist-tags.latest` names, or its last `versions` key if it has none. The
`run.ts` doc comment changes: `packument` stops being the only mode that reads
the network.

**Crafted bodies.** Every crafted body is wrapped as a valid packument:
`{"name":"<name>","pad":<body>,"time":{"<version>":"<timestamp>"}}`, with the
reader asked for that one version, so it parses the whole body and returns a
time.

**Chunks.** Every body, live or crafted, is fed to the reader in 64 KiB chunks.
One shape, surrogate-pair escapes, the costliest a byte in the scratch rows,
is also timed in 1 KiB chunks, below `limit:packet.textBytes`, where the
reader's decode slices change. These small-chunk points are separate points at
the same five sizes, fixed in code, and they count toward B (item 7 below).

**Tokens.** Each point's tokens are counted in an untimed pass that feeds the
parser the slices the reader decodes: the point's chunks, each split at
`limit:packet.textBytes`. A long string yields a token for each slice, so a
count over other slices can differ.

**The cost a read.** In every invocation, the empty packument, the crafted
wrapper with `"pad":0`, is timed as its own point. Its slowest time is the
cost a read, r.

**Crafted shapes,** each at five sizes, `doublingSizes(top, 4, 0)` in
`scripts/probe-parse-cost/core.ts`, from a sixteenth of the top size to the
top size. The top size is four times
`limit:signals.publishTimes.maxTotalBytesMax` at the defaults: fixed by
today's register, not by the weights it informs, and large enough to cover a
share up to four times today's (see Decisions). By the third review's
estimate, the three invocations take about an hour on the scratch machine.

- Token-dense: numbers, long numbers of hundreds of digits each, `null`,
  `true` and `false` literals, empty strings, arrays and objects, short keys,
  short strings, short strings of escapes, and arrays nested so the deepest
  frame, counting the outer object, is at `limit:research.maxJsonDepth`.
- Byte-heavy: plain long strings, long keys, whitespace runs, 2-, 3- and
  4-byte UTF-8 strings, `\n` escapes, `\u` escapes, surrogate-pair escapes and
  lone surrogate escapes.

**The work unit.** In the same invocations, the full `harm research` series
for the `objects` shape, timed as that mode times it. It is the shape whose
cost `limit:runner.parseMsPerResearchWorkUnit` records, named `empty objects`
in the register.

It prints, as one JSON line each:

1. **Every point:** shape, size in bytes, tokens, chunk size, and the slowest
   time.
2. **Every shape:** the cost a token and a byte at each size.
3. **The work unit:** its series, and its harm fit by `harmFit`: the cost c a
   unit at the largest count timed N, and the exponent k. From that fit, the
   cost a unit at n units is c × (n ÷ N)^(k − 1), printed at
   `limit:research.maxWork` units and at the smallest count timed, both
   fitted rather than measured.
4. **The cost a read,** r.
5. **Every live packument, by position:** bytes, tokens, and slowest time.
6. **The live-packument costs:** the least-squares slope of time on tokens
   across all packuments, floored at 0, and the upper-envelope cost a token
   e, the largest of (time − r) ÷ tokens over all packuments. r + e × tokens
   is then at least the measured time of every packument. The fit's intercept
   is not printed.
7. **The crafted envelope:** the token cost A, the largest cost a token over
   the token-dense shapes at any size, and the byte cost B, the largest of
   (time − A × tokens) ÷ bytes over every crafted point, the small-chunk
   points included, floored at 0. A × tokens + B × bytes is then at least the
   measured time at every crafted point.
8. **Ratios:** A, B, e and the slope, each over the work unit's cost a unit at
   the largest count timed, at the smallest, and at `limit:research.maxWork`
   units.

**Rounding.** Every printed cost is rounded up to 4 significant figures, as
`HARM_FIT_RULE` rounds a harm fit, and a cost of 0 stays 0. Each value is
computed from unrounded inputs: B from the unrounded A, e from the unrounded
r, and each ratio from unrounded costs, with the work unit's cost a unit taken
from the slowest time at N over N and `harmFit`'s unrounded exponent
(`fitted`, at least 1). Each ratio is then rounded up to 4 significant
figures.

### P2. Recorded results

- The timings and every value P1 prints go in a committed fixture beside
  `tests/probe-parse-cost/fixtures/harm.json`, with the Node and V8 versions,
  the chunk sizes and the clock, as `packument.json` stores
  `minTokensPerByte` beside its points.
- A test in `tests/probe-parse-cost/` recomputes every printed value from the
  fixture's timings and checks it equals the recorded one.
- The formulas are tested on stub timings against hand-computed values
  (criterion 3), so a wrong formula fails even though the probe and the
  recomputation share it.
- No register value changes. The fixture is evidence for the next revision.
- The sanitized results are recorded on the tracking issue, #514.

### P3. What the next revision decides

From P1's results, a later revision, with its own review and approval,
proposes the charge. It must cover each of these:

- **Integer units.** `boundedLimits` requires a safe integer cap, and a
  floating-point running total is not exact. Options include scaling the
  reader's own running total to a fixed-point integer, or a per-charge ceiling
  like `byteWork` in `src/evidence/upstream-read.ts`; either keeps the cap
  every research reader shares. It names the early-refusal rule, such as
  refusing unsent unless one token's charge still fits, and says how #512's
  exact-cap test changes.
- **A CPU bound for every probed shape.** For each shape, the CPU at whichever
  stops first, the work cap or the byte share, plus r for each read up to
  `limit:evidence.allocation.signals.readers.publishTimes.maxRequests`, is at
  most `limit:research.maxWork` × the work unit's cost a unit at that count,
  checked by a limits test. If a byte charge can't price expensive bytes
  without starving real packuments, the share's hard maximum is also capped at
  that CPU over B.
- **No extrapolation past the probe.** Costs are used only up to the largest
  size P1 timed, as `analysisTimeMaximum` refuses to extrapolate; a share past
  it needs the probe extended first.
- **Which work-unit cost to compare against,** among the three P1 prints,
  given the machine and Node-version dependence above, or whether to re-run
  the whole `harm` probe on one machine instead, which re-records
  `limit:runner.parseMsPerResearchWorkUnit` and moves `limit:research.maxWork`
  and everything derived from it.
- **The deadline on a slower runner.** The reader's CPU at the cap, computed
  from P1's costs, times `HARM_SLOWER_RUNNER`, is at most a quarter of
  `limit:evidence.envelope.totalTimeoutMs`. A local run's wall time can't show
  this: R1's whole measured run took 77 s, and its four research stages about
  38 s.
- **The share at `limit:job.maxEvidenceDeadlineMs`.** The unset share follows
  its maximum, which grows with the deadline. The revision states the share
  there, and the work unit's cost a unit at that deadline's work cap
  (`harmPoint` there), from P1's fit as item 3 computes it. If the share there
  exceeds the largest size P1 timed, the revision caps the share's hard
  maximum at that size or extends the probe first.
- **Mutations for the charge's tests,** distinct from one another, such as a
  per-chunk ceiling on byte work, using `limit:research.byteWorkWeight`
  instead of the new weight, and charging bytes after parsing them.
- **A formula check, not only a recomputation.** Its limits tests compare the
  charge and the share against hand-computed values, so a wrong formula fails.
- **The R1 target,** set from the measured numbers, including each live
  packument's bytes and tokens, rather than assumed.
- **The share's formula.** Today's hard maximum, `limit:research.maxWork` ÷
  `limit:npm.packumentMinTokensPerByte`, assumes one unit a token. The
  revision names its replacement and regenerates the budget guide,
  `docs/budget-guide.md`.
- **Text.** The register entries, the #480 notes above, `src/research.ts` (the
  comment on the publish-time reader's limits) and the reader's charge
  comment, which all say one unit a token.

### Token weight success criteria

1. **The probe mode exists** with every shape and point in P1. Probe tests
   check:
   - the shape list, and the small-chunk points' shape and sizes;
   - that the printer, run on stub points that carry package names, prints none;
   - that the reader is built with a clock that advances. Mutation: a
     constant clock fails it;
   - that a point is combined from the slowest run across invocations, through
     the mode's own aggregation, on at least 3 invocations whose slowest run is
     not their median. Mutation: taking the median fails it.
2. **The fixture is committed** with the timings and every printed value, and
   a probe test recomputes the values from the timings. Mutation: doubling one
   timing in the fixture fails it.
3. **The formulas are right.** Probe tests on stub timings check against
   hand-computed values:
   - the work unit's cost a unit at `limit:research.maxWork` units and at the
     smallest count. For example, a fit of 0.5 µs a unit at 10 units with
     exponent 1.5 costs 0.5 × 4^0.5 = 1 µs a unit at 40 units;
   - r, e and the slope, on stubs whose least-squares intercept is neither 0
     nor r;
   - the crafted envelope, including a stub where B floors at 0;
   - a ratio at each of the three counts;
   - the rounding: a cost of 0 stays 0, and a ratio comes from unrounded
     costs, on a stub where rounding first changes the fourth figure.

   Mutations: each of these fails it:
   - the exponent k instead of k − 1;
   - the total time instead of the cost a unit;
   - e taken against the least-squares intercept instead of r;
   - no floor on B;
   - each packument's slowest cost a token instead of e;
   - A and B fitted by least squares instead of the envelope;
   - a ratio over the rounded-up cost a unit.

4. **No register value changes.** `git diff origin/main -- src/limits.ts` is
   empty, and `npm run check:limits` passes.
5. **The results are recorded** on the tracking issue, #514.
6. **Every gate passes:** `npm run check`, `npm test`, `npm run lint`, `npm
   run check:limits`, `npm run lint:md`, `npm run format:check`, and `git diff
   --check`.

### Token weight boundaries

- **Always:** time every invocation on the same bytes, with production's
  clock; time the work unit in the same invocations; record the Node version,
  the chunk sizes and the clock.
- **Ask first:** adding or removing a shape; changing the probed packument
  list or the top size.
- **Never:** change a register value or the reader's charge in this revision;
  commit a fetched packument.

### Token weight out of scope

- The charge itself, the byte share and the R1 target (P3).
- Packing values in the parser. In a single run on the largest packument it
  cut tokens about 2.8 times, but the extractor relies on streamed chunks to
  stop reading long keys and strings, so a whole string would sit in memory.
- Raising the evidence deadline.
- Raising `limit:research.maxWork` (see Decisions).

### Token weight open questions

None. The user decided the earlier three (the work cap, the tracking issue and
the top size) on 2026-11-30; see Decisions.

### Token weight review record

The first fresh-context review, of the first revision, found six blocking and
nine non-blocking findings:

- **Blocking, moved to P3:**
  - the cost model missed escape, whitespace, multibyte and literal shapes,
    which cost up to 1.57 times more CPU per charged unit than a work unit at
    the first revision's weights;
  - the machine did not cancel out;
  - "slowest cost on the live packuments" was undefined and, read literally,
    failed R1;
  - fractional charges broke #512's exact-cap test (reproduced);
  - the deadline criterion could not fail locally.
- **Blocking, resolved:** unsupported or inconsistent numbers. The R1 byte
  estimate and the share value are dropped; "about 7.8M tokens" is #512's.
- **Non-blocking, resolved:**
  - P1's combine and rounding rule;
  - the chunk size;
  - how the R1 stop reason was established (#512);
  - the stale dependency on #513, now merged;
  - a cross-reference to the wrong criterion, dropped.
- **Non-blocking, moved to P3:** the charge's criterion mutations; a
  recomputation that can't catch a wrong formula; the share at the longest
  evidence deadline; and the code comments that say one unit a token.

The second fresh-context review, of the second revision, found seven blocking
and ten non-blocking findings. The user chose to fix all of them:

- **Blocking, resolved in P1 and P2:**
  - a per-packument fit had no spread in tokens, so P1 fits across packuments;
  - fetching per invocation broke `combineInvocations`, so the parent fetches
    once;
  - "worst coefficients" was undefined, so P1 defines both envelopes;
  - P1 left values to guess (chunk sizes, sizes, rounding, combine, the body's
    wrapper, the work-unit shape); the third review found one chunk choice
    still open;
  - P1 did not print what P3 needs (the work unit's cost at the cap, every
    point, each packument's bytes and tokens).
- **Blocking, resolved:**
  - two items the record moved to P3 were missing from it, and are now there;
  - the recomputation test now has hand-computed checks;
  - wrong or unsupported scratch claims are corrected, attributed or dropped.
- **Non-blocking, resolved:**
  - the Node-version caveat;
  - the count dependence of "a quarter of a unit";
  - named checks for criteria 1 and 4;
  - P3's integer-units options;
  - the reason for the top size and the extrapolation rule;
  - P3's wording;
  - table caveats;
  - the record's counts;
  - probe tests in `tests/probe-parse-cost/`.

The third fresh-context review, of the third revision, found four blocking and
eight non-blocking findings. The user chose to fix all of them:

- **Blocking, resolved:**
  - P1 did not name the reader's clock, which moves a token-dense token's cost
    by about 18% (reproduced by the author); P1 now uses production's clock,
    and the table notes the crafted rows' zero clock;
  - the small-chunk point's shape, sizes and use were left to guess, and an
    invocation choosing its own shape would break `combineInvocations`; P1
    now names them;
  - criterion 3 could not catch a wrong cost a unit at a count or a dropped
    floor; it now checks both counts, with mutations;
  - the least-squares intercept was called the cost a read, though it exceeds
    the smallest reads with #513 and is negative before it (recomputed by the
    author); P1 now times the cost a read directly.
- **Non-blocking, resolved:**
  - the rounding of 0 and the order of rounding, with ratios from unrounded
    costs;
  - the top size, kept at four times (the user agreed, see Decisions), with
    the run's estimated length;
  - P1's token count on the reader's slices, the live version and name, the
    wrapper's scope, the nesting depth, and the fitted smallest-count cost;
  - criterion 1's combine test, on at least 3 invocations;
  - P3's cost a read across many reads, the share's formula and the work
    unit's cost at the longest deadline;
  - scratch accuracy: single invocations, the byte-cost range, the 0.33 ratio,
    and the unsaved rows;
  - long numbers and long keys;
  - the work unit's naming, a material fixture edit, and deleting the fetched
    files.

## Publish-Time Token Charge Amendment

**Status: first revision, 2026-12-11, merged into `main` in
[PR #533](https://github.com/andrewpucci/dependency-update-advisor/pull/533)
on 2026-12-12 with its seven open questions unanswered. The maintainer then
asked that each be settled by its recommendation, the pick that sets the
project up best for the long term, and that the amendment be implemented; the
picks are recorded as decisions (see Token charge decisions). Implemented in
[PR #535](https://github.com/andrewpucci/dependency-update-advisor/pull/535),
merged on 2026-12-13, except criterion 13, the R1 re-run, met on 2026-12-28
(UTC) with its
[results on #523](https://github.com/andrewpucci/dependency-update-advisor/issues/523#issuecomment-8136219325).
Second revision,
2026-12-27: fixes the findings of the first fresh-context review (see Token
charge review record) and adds H13, how the R1 re-run is measured. Approved by
the maintainer on 2026-12-27, both revisions, H13 included.** This
is the later revision that P3 of the
[Publish-Time Token Weight Amendment](#publish-time-token-weight-amendment)
calls for, tracked in
[#523](https://github.com/andrewpucci/dependency-update-advisor/issues/523).
The maintainer asked for this draft on 2026-12-11, for review. Effort tier:
L. It changes the npm publish-time reader's charge, adds four register
entries, changes the publish-time byte share's hard maximum and formula,
amends the #480 notes in section 5, and regenerates `docs/budget-guide.md`.
It does not change `limit:research.maxWork`.

The [P1 results](https://github.com/andrewpucci/dependency-update-advisor/issues/514#issuecomment-7313181010),
recorded in `tests/probe-parse-cost/fixtures/publish-times.json` by
[PR #522](https://github.com/andrewpucci/dependency-update-advisor/pull/522),
show that a parser token costs about 0.3 of a research work unit. The reader
charges a whole unit. This revision charges each live read, each parser token
and each decoded byte at its measured cost, in whole millionths of a work
unit, against the same cap. For every probed shape, the CPU the reader can
spend stays within what `limit:research.maxWork` allows a research reader.
On the 30 live packuments the token and byte charge comes to about 0.49 of a
unit a token, about half of today's charge.

Decided before this revision:

- **Don't raise `limit:research.maxWork`** (the maintainer, 2026-11-30, in
  #514). Coverage comes from charging tokens at their measured cost.
- **This revision gets its own review and approval** (P3).
- **How to weigh e was left open.** The P1 results comment on #514
  (2026-12-01) says e looks like fixed cost and noise on small reads, not a
  heavier token, and leaves its weight to P3. H5 sets one.

The first revision left seven choices to the maintainer as open questions,
each with a recommendation. On 2026-12-12 the maintainer asked that each be
settled by its recommendation, and each was (see Token charge decisions). The
main ones:

1. Price against the work unit's cost at the largest count timed (H4).
2. Charge each read enough to cover the slowest small live read (H5).
3. Don't re-run the whole `harm` probe now (H4).
4. State the R1 target as a rule over R1's per-member numbers, which were not
   recorded before the re-run (H11).

### Token charge sources

Every number in this section is one of these, or is computed from them with
the arithmetic shown.

- **The fixture** at `f93dcae`,
  `tests/probe-parse-cost/fixtures/publish-times.json`, measured on
  2026-12-01 under Node v24.18.0. The table below names each value's field.
  Costs are milliseconds, rounded up to 4 significant figures as P1 prints
  them. Where the arithmetic needs an unrounded cost, it is computed from the
  fixture's timings and says so.
- **The register** at `f93dcae`, cited by id. A spec states no register value
  (section 6), so the arithmetic writes the id. The values at the defaults
  are in `src/limits.ts`.
- **The R1 result** of 2026-11-30 on
  [#350](https://github.com/andrewpucci/dependency-update-advisor/issues/350#issuecomment-7297999021)
  and the investigation in
  [PR #512](https://github.com/andrewpucci/dependency-update-advisor/pull/512):
  105 npm members, 61 with a publish time, 105 publish-time requests, 21.4 MB
  read, and about 7.8M parser tokens over the 105 packuments.
- **The R1 follow-up** of 2026-12-01 on
  [#350](https://github.com/andrewpucci/dependency-update-advisor/issues/350#issuecomment-7298432308):
  the 105 packuments total about 49.8 MB. After #512 the same 61 members were
  covered, with 62 requests and 21,072,212 bytes read.
- **The tables are as of `f93dcae`.** Later register changes (#282, #583)
  moved the publish-time request share and the longest evidence deadline, and
  with them the work cap, share and CPU at that deadline. The figures below
  keep the values they were computed from. `src/limits.test.ts` checks each
  bound at the current values and states the current figures, and the basis of
  `limit:signals.publishTimes.maxTotalBytesMax` gives the current shares.
  Every bound still holds.

| Quantity                                            | Value                                                  | Fixture field                   |
| --------------------------------------------------- | ------------------------------------------------------ | ------------------------------- |
| c, the work unit's cost a unit at the largest count | 0.0006793 ms; 0.00067925 unrounded (949.66 ms ÷ count) | `results.workUnit.atLargestMs`  |
| The work unit's cost at `limit:research.maxWork`    | 0.0007728 ms, fitted                                   | `results.workUnit.atMaxWorkMs`  |
| The work unit's cost at the smallest count          | 0.0004516 ms, fitted                                   | `results.workUnit.atSmallestMs` |
| k, the work unit's fitted exponent                  | 1.14726 (1.15 rounded up)                              | `results.workUnit.fit.fitted`   |
| r, the cost a read                                  | 0.931 ms                                               | `results.readMs`                |
| A, the crafted token cost                           | 0.0002049 ms (`true`); 0.00020482 unrounded            | `results.crafted.tokenMs`       |
| B, the crafted byte cost                            | 0.00002273 ms (surrogate pairs, small chunks)          | `results.crafted.byteMs`        |
| e, the live envelope                                | 0.001164 ms a token                                    | `results.liveCosts.envelopeMs`  |
| The live slope                                      | 0.0002048 ms a token                                   | `results.liveCosts.slopeMs`     |
| A and B over c                                      | 0.3016 and 0.03346                                     | `results.ratios.*.largest`      |
| The largest target size                             | 97,241,128 bytes                                       | `header.topBytes`               |
| The largest size every shape was timed at           | 97,240,162 bytes (whitespace)                          | `results.points`                |
| The 30 live packuments                              | 18,242,475 tokens in 101,999,148 bytes                 | `results.live`                  |
| Their bytes a token                                 | 4.722 to 7.237; 5.591 pooled                           | `results.live`                  |

The largest count timed is `limit:runner.parseCountResearchWorkUnit` units,
the count the register's own work unit was timed at. "Small chunks" and
"large chunks" are P1's two chunk sizes. The scratch file of this arithmetic
is not committed; each figure can be recomputed from the fixture and the
register.

### Token charge current behavior

As Token weight current behavior describes, with #512: the request charge
refuses a lookup unsent, with `budget`, once no whole work unit or no byte of
the share is left. Bytes are charged to the share before their tokens are
parsed, and to no work.

### H1. The charge

The reader keeps one running total of work, in whole millionths of a research
work unit (sub-units). It charges:

- **A live read:** ρ = 6,781 units, when its request is sent (H3, H5).
- **A parser token:** w_t = 0.3016 units, 301,600 sub-units, when it accepts
  the token.
- **A decoded byte:** w_b = 0.03346 units, 33,460 sub-units, when its chunk
  arrives, before any of the chunk's tokens is parsed.

The cap is `limit:research.maxWork` units, the cap every research reader has.
The reader keeps its own total, as today. A charge that would pass the cap
throws `budget` and is not added, so the total never passes the cap.

The weights:

- w_t = A ÷ c = 0.00020482 ÷ 0.00067925 = 0.30153, from unrounded costs,
  rounded up to 0.3016 (`results.ratios.tokenCost.largest`).
- w_b = B ÷ c = 0.000022725 ÷ 0.00067925 = 0.033457, from unrounded costs,
  rounded up to 0.03346 (`results.ratios.byteCost.largest`).
- ρ is set in H5.

With these, c × (ρ + w_t × tokens + w_b × bytes) is at least the slowest time
of every recorded read: the empty packument, every crafted point and every
live packument. The closest is live packument 26, which sets ρ (a ratio of
charge to time of 1.00004), then surrogate pairs in small chunks (1.0097 at
12.15 MB). A limits test checks this (criterion 3). Each of the 30 live
packuments now fits the cap in one read. The largest, 6,203,039 tokens in
31,635,244 bytes, charges 6,781 + 0.3016 × 6,203,039 + 0.03346 × 31,635,244 =
6,781 + 1,870,836.56 + 1,058,515.26 = 2,936,132.82 units. Today it stops on the
cap.

**Tokens and bytes together.** The crafted envelope is linear in tokens and
bytes, so a charge with the same two terms bounds any mix of shapes. P3's
other option charges tokens alone and caps the byte share at the CPU over B.
That bounds each pure shape, but not a mix. A body of `true` literals up to
the work cap, followed by surrogate pairs up to that share, could pass the
cap's CPU. The share would be 2,280.4 ms ÷ B = 100.3 MB. The literals take
2,280.4 ms and 55.7 MB of it, and the 44.7 MB left takes 1,015 ms more:
3,296 ms in all on the probe's machine, 1.45 times the cap's CPU (H6).

**What the byte term costs.** On the 30 live packuments, c × charge is 1.64
times their measured time: 6,193.6 ms against 3,782.3 ms over all 30. Most of
B comes from escapes. Without the escape shapes, the largest leftover cost a
byte would be 0.000003949 ms (`4-byte strings`), 5.76 times less, or 0.005814
of a unit. Charging escapes apart from other bytes needs a new probe, so it
is out of scope here (decision 6).

### H2. Integer units

- **The scale.** A sub-unit is a millionth of a work unit. The scale is a
  named constant beside `HARM_SLOWER_RUNNER` in `src/limits.ts`, not a
  register entry, since it bounds nothing.
- **The cap in sub-units** is `limit:research.maxWork` times the scale. It is
  a safe integer at every setting: at `limit:job.maxEvidenceDeadlineMs` the
  work cap is 6,831,994 units (H9), so the cap is about 6.83 × 10^12
  sub-units, below 2^53 − 1 (about 9.007 × 10^15). A limits test checks it at
  the hard-maximum deadline.
- **Each weight is a whole number of sub-units in the register** (H12), so no
  floating-point product is formed when the reader runs. Each basis gives the
  ratio its weight rounds.
- **The reader's limits carry the charge.** `PublishTimeLimits` is today an
  alias of the shared `BoundedLimits`, which the policy metadata reader
  (`src/evidence/policy-signals-read.ts`) also uses, and `boundedLimits`
  keeps only its own keys. So `PublishTimeLimits` becomes its own type,
  `BoundedLimits` plus the scale and the three weights, and the reader's
  constructor checks them as safe integers after `boundedLimits`. The shared
  type and validator, and every other reader, are unchanged.
  `limit:research.maxWork` stays a safe integer in units.
  `src/research.ts` passes the register's values, and a test can pass a scale
  of 1 and small weights, so a boundary falls on a whole sub-unit.
- **Rejected: a ceiling per charge.** `byteWork` in
  `src/evidence/upstream-read.ts` rounds each charge up to a whole unit. Per
  token that is today's charge. Per chunk it adds up to a unit a chunk, so
  the charge would depend on how the network splits the body, and so would the
  exact-cap tests. Fixed point is exact and keeps the one cap.

### H3. Early refusal

The least a read can spend and still parse a token is L = ρ + w_t + w_b
sub-units: its read, one token and one byte. The request charge (`charge` in
the reader's `fetch`) refuses the lookup unsent, with `budget`, unless all of
these hold:

- the work total plus L is at most the cap;
- the byte share is not spent, as today;
- a request is left, as today.

The work and byte checks still run before the request count increments, so a
refused lookup does not count against `maxRequests` (#512). When the request
is sent, ρ is added, whatever the response.

A sent read can still stop on its first chunk, when that chunk's bytes pass
what is left. The byte share has the same edge today.

A refused charge is not added, so after a work stop the work left is less than
the refused charge. For a token that is less than w_t, and for a chunk of n
bytes less than n × w_b. So after a work stop on a chunk of at most
⌊L ÷ w_b⌋ = ⌊6,781.33506 ÷ 0.03346⌋ = 202,669 bytes, less than L is left and
every later live lookup is refused unsent. A larger refused chunk can leave
enough for a small lookup, which is then sent and may succeed. The chunk sizes
the registry's responses arrive in are not recorded; H13 records them.

A research-cache hit, which only tests make (production's reader has no
cache, #480), skips the request charge, as today. Its parse charges ρ, its
tokens and its bytes to work, and its bytes to no share, as today.

**#512's tests change** (`src/evidence/npm-publish-times.test.ts`):

- `once %s is spent, the next lookup is refused with budget and never sent`
  (line 334). Its `maxWork` case passes its own charge, a scale of 1 and small
  weights, so its small cap still admits the first packument. Its
  `maxTotalBytes` case is unchanged.
- `a read that spends exactly %s leaves the next lookup unsent` (line 374).
  It finds the smallest whole-unit cap that fits the first packument. With a
  fractional charge that cap leaves less than a unit, always less than L, so
  the test would pass without showing the boundary. Its `maxWork` case becomes
  two, with the test's own charge at a scale of 1. With exactly L left after
  the first read, the next lookup is sent (2 requests) and stops with `budget`
  on its first chunk. With L − 1 left, it is refused unsent (1 request). Its
  `maxTotalBytes` case is unchanged.
- A new test uses the register's charge (criterion 4).

### H4. Which work-unit cost

P1 prints the work unit's cost a unit at three counts. Each gives other
weights. ρ is computed as H5 computes it, and the share as H10 computes it, at
each count's cost.

| Cost a unit taken at             | Cost a unit (ms) | w_t    | w_b     | ρ from r | ρ from the live reads | Share at the defaults (bytes) | Share at the longest deadline (bytes) |
| -------------------------------- | ---------------- | ------ | ------- | -------- | --------------------- | ----------------------------- | ------------------------------------- |
| The largest count timed          | 0.0006793        | 0.3016 | 0.03346 | 1,371    | 6,781                 | 44,697,205                    | 90,958,682                            |
| `limit:research.maxWork`, fitted | 0.0007728        | 0.2651 | 0.02941 | 1,205    | 5,960                 | 50,851,775                    | 103,483,215                           |
| The smallest count timed, fitted | 0.0004516        | 0.4536 | 0.05033 | 2,062    | 10,210                | 29,717,498                    | 60,475,023                            |

**Decided: the largest count timed** (decision 1).

- **It is measured, not extrapolated.** The cost at the work cap carries the
  fit 2.40 times past the largest count timed (`limit:research.maxWork` over
  `limit:runner.parseCountResearchWorkUnit`). P3 uses costs only up to the
  largest size timed. With the cost at the cap, the share at the longest
  deadline (103,483,215 bytes) would pass the largest size timed.
- **It is conservative.** The work unit costs more a unit at larger counts
  (k > 1), while the reader's cost a token is flat across the five sizes
  (`numbers`: 0.0001314, 0.0001312, 0.000127, 0.0001269 and 0.0001292 ms). So
  the largest count's cost charges 0.0007728 ÷ 0.0006793 = 1.138 times more
  than the cost a unit at the cap, and 0.0008581 ÷ 0.0006793 = 1.263 times
  more than the cost a unit at the longest deadline's cap (H9).
- **It follows the register's convention.** `limit:research.byteWorkWeight`
  is a byte's cost over the work unit's cost at its largest count.
- **The smallest count** is the least representative: the cap is reached at
  millions of units.

**Decided: keep the ratio rather than re-run the whole `harm` probe on one
machine** (decision 3). P1 timed the work unit in the same invocations as the
reader, so each weight is a ratio of two costs from one machine, Node version
and load.
The register's work unit (`limit:runner.parseMsPerResearchWorkUnit`, timed
under Node 24.22.3) costs 2.39 times P1's at the same count. A whole re-run
would re-record that entry and everything derived from it. On P1's fit, the
work cap at the defaults would be 6,944,963 units
(`results.workUnit.fit.harm`), 2.07 times today's. That is close to the raise
decided against. `HARM_SLOWER_RUNNER` is relative to the measuring machine,
so a faster measuring machine also loosens every harm-point cap. Each probe
run is Ask first (see Amendment boundaries), so this revision runs none
(decision 3).

### H5. The cost a read and the live envelope e

e is the largest (time − r) ÷ tokens over the live packuments. The four with
the fewest tokens set it, from 2,106 to 6,404 tokens. The 12 above 1 MB cost
0.0001892 to 0.0002132 ms a token, close to A and the slope.

Charged at r alone, ρ = r ÷ c = 0.931 ÷ 0.00067925 = 1,370.57, rounded up to
1,371 units. These four reads then cost more than their charge:

| Live packument | Bytes  | Tokens | Slowest (ms) | Median (ms) | c × charge at ρ of 1,371 (ms) | Over it, slowest (ms) | Over it, median (ms) |
| -------------- | ------ | ------ | ------------ | ----------- | ----------------------------- | --------------------- | -------------------- |
| 26             | 22,573 | 4,368  | 6.014        | 2.047       | 2.339                         | 3.674                 | none                 |
| 27             | 36,183 | 6,404  | 5.957        | 2.540       | 3.066                         | 2.891                 | none                 |
| 28             | 17,392 | 3,017  | 3.778        | 2.592       | 1.945                         | 1.834                 | 0.647                |
| 30             | 12,925 | 2,106  | 3.204        | 2.962       | 1.656                         | 1.548                 | 1.305                |

Two things show. A slow run recurs in every invocation: packument 26's
slowest runs are 5.918, 5.812 and 6.014 ms, against medians near 2 ms. The
probe collects the heap before each point, so this is not the previous
point's garbage. And packuments 28 and 30 cost more than their charge even at
the median, so a small real packument costs more to read than the empty one.
The probe does not measure why.

The options:

- **(a) Charge tokens at e.** That is 1.714 units a token at the largest
  count, more than today's one. Rejected: every packument above 1 MB costs
  close to A a token.
- **(b) ρ from r alone, 1,371 units.** The four reads are uncovered by up to
  3.674 ms each. A run that reached the cap after
  `limit:evidence.allocation.signals.readers.publishTimes.maxRequests` − 1
  such reads could spend up to 936.9 ms more than the cap's CPU of
  2,280.4 ms on the probe's machine (that many reads times 3.674 ms), 41%
  over.
- **(c) ρ from the slowest live read. Decided** (decision 2). ρ is the
  largest, over every recorded read, of slowest ÷ c − w_t × tokens − w_b ×
  bytes, from unrounded c, rounded up to 4 significant figures. Packument 26
  sets it:
  6.0136 ÷ 0.00067925 − 0.3016 × 4,368 − 0.03346 × 22,573 = 8,853.30 −
  1,317.39 − 755.29 = 6,780.62, rounded up to 6,781 units, 4.606 ms at c.
  Every recorded read is then covered, as the harm rule takes the slowest
  run. It treats e's excess as a cost a read, where the data puts it, and
  charges it once a read instead of on every token.
- **(d) Extend the probe** to time small reads many times, and set ρ from
  that. Each probe run is Ask first, so it is a follow-up (decision 2).

Option (c) costs 6,781 − 1,371 = 5,410 units a read more than (b). On R1's
105 reads that is 568,050 units, 16.9% of `limit:research.maxWork`. It is
taken anyway: a later measurement can lower ρ through its measured entry,
while a read that costs more than its charge stays unbounded until found.

### H6. The CPU bound

A limits test checks each probed shape, the 22 crafted shapes in large chunks
and surrogate pairs in small chunks, at the defaults and at
`limit:job.maxEvidenceDeadlineMs`:

- **One read.** The read stops at whichever comes first: the work cap (ρ,
  then tokens and bytes at the charge) or the byte share. A shape's tokens and
  time at a size are interpolated linearly between its timed points, starting
  from the empty packument. A stop past the largest size timed fails the test
  (H7).
- **The most reads.**
  `limit:evidence.allocation.signals.readers.publishTimes.maxRequests` − 1
  empty-packument reads come first, each charged ρ alone and costing r, which
  leaves the shape slightly more work than real empty reads would. The shape
  then reads with what is left.
- **The bound.** The CPU, the shape's time at its stop plus r for each other
  read, is at most `limit:research.maxWork` × c, with c unrounded: 2,280.4 ms
  at the defaults and 4,640.6 ms at the longest deadline. At the longest
  deadline the work cap is 6,831,994 units (H9).

It also checks, at every recorded read, that the slowest time is at most c ×
its charge (H1).

**What bounds a mix of reads is H1, not these tables.** Each recorded read
costs at most c × its charge, and the charge is linear, so any sequence of
such reads that fits the work cap costs at most the cap × c. "The most reads"
above is not the costliest sequence: an empty read is charged 4.606 ms at c
and costs 0.931 ms, so filling the other reads with empty packuments usually
lowers the CPU. A second limits test fills them with live packument 26, which
costs all but 0.004% of its charge (6.014 ms), and ends on each shape with
what is left of the cap and the share. The costliest ends on surrogate pairs
in small chunks:

| Deadline and request share         | CPU (ms) | Bound (ms) | Of the bound |
| ---------------------------------- | -------- | ---------- | ------------ |
| Defaults, at `f93dcae`             | 2,265.4  | 2,280.4    | 99.3%        |
| Defaults, 2026-12-27               | 2,273.9  | 2,280.4    | 99.7%        |
| The longest deadline, at `f93dcae` | 4,582.8  | 4,640.6    | 98.8%        |
| The longest deadline, 2026-12-27   | 4,633.1  | 4,683.5    | 98.9%        |

At the defaults (a byte share of 44,697,205 bytes, H10):

| Shape                         | One read stops on  | CPU (ms) | The most reads stop on | CPU (ms) |
| ----------------------------- | ------------------ | -------- | ---------------------- | -------- |
| numbers                       | work cap, 6.90 MB  | 1,358.0  | work cap, 3.34 MB      | 895.2    |
| long numbers                  | share, 44.70 MB    | 131.1    | work cap, 42.53 MB     | 362.0    |
| null                          | work cap, 35.73 MB | 1,402.1  | work cap, 17.29 MB     | 911.5    |
| true                          | work cap, 35.73 MB | 1,405.4  | work cap, 17.29 MB     | 929.4    |
| false                         | work cap, 40.02 MB | 1,327.5  | work cap, 19.36 MB     | 885.1    |
| empty strings                 | work cap, 14.29 MB | 1,213.6  | work cap, 6.91 MB      | 824.4    |
| empty arrays                  | work cap, 14.29 MB | 1,323.6  | work cap, 6.91 MB      | 878.6    |
| empty objects                 | work cap, 14.29 MB | 1,337.2  | work cap, 6.91 MB      | 883.3    |
| short keys                    | work cap, 10.00 MB | 1,259.3  | work cap, 4.84 MB      | 848.8    |
| short strings                 | work cap, 15.62 MB | 1,203.9  | work cap, 7.56 MB      | 816.3    |
| short escapes                 | work cap, 15.63 MB | 1,186.7  | work cap, 7.56 MB      | 816.5    |
| nested arrays                 | work cap, 10.15 MB | 1,405.9  | work cap, 4.91 MB      | 908.2    |
| plain strings                 | share, 44.70 MB    | 143.4    | share, 44.70 MB        | 380.8    |
| long keys                     | share, 44.70 MB    | 162.2    | share, 44.70 MB        | 399.6    |
| whitespace                    | share, 44.70 MB    | 90.0     | share, 44.70 MB        | 327.3    |
| 2-byte strings                | share, 44.70 MB    | 121.1    | share, 44.70 MB        | 358.5    |
| 3-byte strings                | share, 44.70 MB    | 146.0    | share, 44.70 MB        | 383.4    |
| 4-byte strings                | share, 44.70 MB    | 198.6    | share, 44.70 MB        | 436.0    |
| newline escapes               | work cap, 44.31 MB | 1,681.9  | work cap, 21.44 MB     | 1,045.5  |
| unicode escapes               | share, 44.70 MB    | 999.2    | work cap, 33.77 MB     | 999.3    |
| surrogate pairs               | share, 44.70 MB    | 932.5    | work cap, 39.41 MB     | 1,058.9  |
| lone surrogates               | share, 44.70 MB    | 1,056.1  | work cap, 33.77 MB     | 1,038.4  |
| surrogate pairs, small chunks | share, 44.70 MB    | 1,748.8  | work cap, 27.73 MB     | 1,318.3  |

At the longest deadline (a byte share of 90,958,682 bytes, H9):

| Shape                         | One read stops on  | CPU (ms) | The most reads stop on | CPU (ms) |
| ----------------------------- | ------------------ | -------- | ---------------------- | -------- |
| numbers                       | work cap, 14.05 MB | 2,739.3  | work cap, 10.49 MB     | 2,301.1  |
| long numbers                  | share, 90.96 MB    | 267.8    | share, 90.96 MB        | 505.2    |
| null                          | work cap, 72.78 MB | 2,857.0  | work cap, 54.34 MB     | 2,383.8  |
| true                          | work cap, 72.78 MB | 2,876.9  | work cap, 54.34 MB     | 2,377.4  |
| false                         | work cap, 81.52 MB | 2,717.7  | work cap, 60.87 MB     | 2,258.5  |
| empty strings                 | work cap, 29.10 MB | 2,498.3  | work cap, 21.73 MB     | 2,096.3  |
| empty arrays                  | work cap, 29.10 MB | 2,652.0  | work cap, 21.73 MB     | 2,224.8  |
| empty objects                 | work cap, 29.10 MB | 2,712.4  | work cap, 21.73 MB     | 2,264.4  |
| short keys                    | work cap, 20.37 MB | 2,579.0  | work cap, 15.21 MB     | 2,157.1  |
| short strings                 | work cap, 31.83 MB | 2,446.1  | work cap, 23.76 MB     | 2,056.9  |
| short escapes                 | work cap, 31.83 MB | 2,432.2  | work cap, 23.77 MB     | 2,042.4  |
| nested arrays                 | work cap, 20.68 MB | 2,849.0  | work cap, 15.44 MB     | 2,373.7  |
| plain strings                 | share, 90.96 MB    | 289.6    | share, 90.96 MB        | 527.0    |
| long keys                     | share, 90.96 MB    | 357.8    | share, 90.96 MB        | 595.2    |
| whitespace                    | share, 90.96 MB    | 181.0    | share, 90.96 MB        | 418.4    |
| 2-byte strings                | share, 90.96 MB    | 240.2    | share, 90.96 MB        | 477.5    |
| 3-byte strings                | share, 90.96 MB    | 295.4    | share, 90.96 MB        | 532.8    |
| 4-byte strings                | share, 90.96 MB    | 402.9    | share, 90.96 MB        | 640.3    |
| newline escapes               | work cap, 90.26 MB | 3,427.2  | work cap, 67.39 MB     | 2,796.8  |
| unicode escapes               | share, 90.96 MB    | 2,045.3  | share, 90.96 MB        | 2,282.7  |
| surrogate pairs               | share, 90.96 MB    | 1,870.9  | share, 90.96 MB        | 2,108.3  |
| lone surrogates               | share, 90.96 MB    | 2,152.6  | share, 90.96 MB        | 2,390.0  |
| surrogate pairs, small chunks | share, 90.96 MB    | 3,548.3  | work cap, 87.16 MB     | 3,638.0  |

MB here is 10^6 bytes. Every shape is within the bound. The costliest shape
in these tables, not the costliest sequence of reads, is surrogate pairs in
small chunks: 1,748.8 ms on one read at the defaults (77%
of 2,280.4 ms), and 3,638.0 ms on the most reads at the longest deadline (78%
of 4,640.6 ms).

### H7. No extrapolation past the probe

- The largest size P1 timed every shape up to becomes a register entry,
  `npm.publishTimeProbedBytes` (H12). The probe builds each body from whole
  repeats up to its target, so most of the largest bodies fall short of the
  target, `header.topBytes`, by up to 966 bytes. The entry is the least of
  them, so a share capped there stops inside every shape's timed series. (The
  first revision recorded the target, at which the CPU test would have failed
  once the cap bound.)
- The byte share's hard maximum is never above it (H10).
- The CPU test fails, rather than extrapolate, when a stop lies past it (H6).
- At the defaults the share is 46% of it (44,697,205 ÷ 97,240,162 = 0.460),
  and at the longest deadline 93.5% (90,958,682 ÷ 97,240,162 = 0.935). A
  lower `limit:npm.packumentMinTokensPerByte` after a re-run, or smaller
  weights, could make the cap bind at the longest deadline. Neither needs the
  probe extended first, since the cap keeps the share inside the sizes timed.
- Every stop in H6 lies inside the sizes timed. The furthest are the byte
  share stops at the longest deadline, 90.96 MB, and the furthest work-cap
  stop is `newline escapes` on one read there, 90.26 MB.

### H8. The deadline on a slower runner

The reader's CPU at the cap, times `HARM_SLOWER_RUNNER`, must be at most a
quarter of the evidence deadline:

| Check                                                          | Defaults  | Longest deadline |
| -------------------------------------------------------------- | --------- | ---------------- |
| A quarter of the deadline                                      | 60,000 ms | 132,025.25 ms    |
| c × the work cap, × 10 (every recorded read, by H1)            | 22,804 ms | 46,406 ms        |
| The costliest probed shape in H6, × 10                         | 17,488 ms | 36,380 ms        |
| `limit:runner.parseMsPerResearchWorkUnit` × the work cap, × 10 | 54,488 ms | 110,883 ms       |

All hold. The last row prices the cap at the register's own cost a unit, which
was timed 2.39 times slower than P1's (H4). It bounds the reader there only if
the reader slows by the same factor as the work unit, which no run has
measured: the reader was not timed in the register's `harm` run, and the
machine and Node version do not cancel out cleanly (Token weight scratch
measurements). The two recordings of the work unit differ 2.74 times at the
smallest count and 2.39 times at the largest. If the reader slowed 2.74 times,
the last row at the defaults would be 62,483 ms, over the quarter. What P3 asks
for is the second row, P1's own costs times 10, which holds with 2.6 times to
spare at the defaults. For the last row's own count, it holds because the work
unit grows faster than linearly, and the harm point puts the cap's own fitted
CPU at exactly a quarter of the deadline over `HARM_SLOWER_RUNNER`. The second
and third rows use P1's costs, timed on a machine 2.39 times faster than the
one `HARM_SLOWER_RUNNER` is relative to, so only the last row has the harm
rule's full margin, on the condition above. A limits test checks the second,
third and fourth rows at both deadlines. A local wall time can't show this: as
the Token weight amendment records, R1's whole measured run took 77 s, and its
four research stages about 38 s.

### H9. The share at the longest evidence deadline

- **The work cap there** is `harmPoint` at `limit:job.maxEvidenceDeadlineMs`
  on the register's work-unit fit: 6,831,994 units.
- **The work unit's cost a unit there,** from P1's fit as P1 item 3 computes
  it: c × (6,831,994 ÷ the largest count)^(k − 1) = 0.00067925 × 4.8866^0.14726
  = 0.00067925 × 1.2632 = 0.00085801, rounded up to 0.0008581 ms. A over it
  is 0.2388, so the weight at the largest count, 0.3016, charges 1.263 times
  more there.
- **The share there** is ⌊6,831,994 ÷ 0.07511096⌋ = 90,958,682 bytes (H10).
  It is below the largest size timed, so the cap of H7 does not bind.

### H10. The share's formula

Today's hard maximum, `limit:research.maxWork` ÷
`limit:npm.packumentMinTokensPerByte`, assumes one unit a token. It becomes:

`limit:signals.publishTimes.maxTotalBytesMax` = min(⌊`limit:research.maxWork`
÷ (w_t × `limit:npm.packumentMinTokensPerByte` + w_b)⌋,
`npm.publishTimeProbedBytes`), with w_t and w_b in units (their
sub-units over the scale).

- **At the defaults:** 0.3016 × 0.1381 + 0.03346 = 0.041651 + 0.03346 =
  0.07511096 units a byte, and `limit:research.maxWork` ÷ 0.07511096 =
  44,697,205.3, rounded down to 44,697,205 bytes, 1.84 times today's
  maximum.
- **The work cap still binds first** on any packument whose every prefix is at
  or above the lowest probed rate, since each prefix then charges at least
  0.07511096 units a byte, plus ρ. The rate as a whole is not enough: a
  packument with a sparse start and a dense end, such as a long string before
  many numbers, can meet it and still reach the share inside the sparse part.
  The result is `budget` either way. ρ is left out of the formula because it
  only makes the work cap bind sooner. The caveat "to within one network chunk
  plus parser lag" changes: bytes are now charged to the work and to the share
  together, before parsing, so the work cap can stop a read on a chunk's bytes
  before any of its tokens. The tokens of bytes not yet parsed are still
  uncharged when the share is tested, so the work cap binds first only while ρ
  covers them: at most ρ ÷ (w_t × `limit:npm.packumentMinTokensPerByte`) =
  6,781 ÷ 0.04165096 = 162,805 unparsed bytes at the defaults. A larger chunk
  plus parser lag can still trip the share first.
- **Left unset, the share follows the maximum** (`followsMaximum`,
  unchanged), and an explicit setting is kept. So at the defaults the unset
  share rises 1.84 times, and a large npm change can read that many more
  packument bytes. Reads still stop at the evidence deadline, and an adopter
  can lower the share.
- **The budget guide.** `docs/budget-guide.md` states the maximum at the
  defaults. The implementation regenerates it with `npm run limits:guide`,
  and `npm run check:limits` fails until it does. The implementation
  regenerated it.

### H11. The R1 target

What is recorded about R1 is in Token charge sources: 105 reads, 61 members
covered, about 7.8M tokens and 49.8 MB over the 105 packuments. R1's
per-member tokens and bytes were not recorded on 2026-11-30.

- **Floor: the 61 stay covered.** Before this revision they fit at one unit a
  token, with no byte-share stop, so the tokens of every read up to the last
  covered member total at most `limit:research.maxWork`, and their bytes at
  most the byte share of the time. Those reads are at most 105, and each is
  charged ρ whether or not its member is covered. Under H1 their charge is at
  most 105 × 6,781 + 0.3016 × `limit:research.maxWork` + 0.03346 × that share =
  712,005 + 1,012,546.6 + 813,422.0 = 2,537,973.6 units, within the cap.
- **What the floor assumes.** It holds for the packuments as they were on
  2026-11-30. A re-run reads live ones, which grow with every release. With
  the 62 requests and 21,072,212 bytes recorded when the 61 were covered,
  their charge is at most 62 × 6,781 + 1,012,546.6 + 0.03346 × 21,072,212 =
  2,138,045 units, so their token and byte charge could grow about 71% before
  they stop fitting.
- **Estimate.** With all 105 reads charged, the reader can read
  (`limit:research.maxWork` − 105 × 6,781) ÷ (0.3016 + 0.03346 × bytes a
  token) tokens. R1's recorded totals give 49.8 ÷ 7.8 = 6.385 bytes a token.
  The other rows are the live packuments' range, from the unrounded bytes a
  token in `results.live`:

| Bytes a token           | Units a token | Tokens readable | Of R1's 7.8M tokens |
| ----------------------- | ------------- | --------------- | ------------------- |
| 6.385 (R1)              | 0.5152292     | 5,134,113       | 65.8%               |
| 4.722 (the least, live) | 0.4595975     | 5,755,569       | 73.8%               |
| 5.591 (pooled, live)    | 0.4886849     | 5,412,987       | 69.4%               |
| 7.237 (the most, live)  | 0.5437589     | 4,864,739       | 62.4%               |

Before this revision the reader read `limit:research.maxWork` tokens, 43.0% of
R1's. All of R1 would need 105 × 6,781 + 0.5152292 × 7.8M = 4,730,793 units,
1.41 times the cap. With the H4 and H5 alternatives (the cost at the cap and ρ
from r), it would read 96.4% at the pooled live density.

- **Target** (decision 4). It is stated over **lookups**: the reader's
  distinct reads, in the order the signals stage makes them. The reader
  answers a repeated lookup from its own results and charges nothing, so a
  repeat is not counted. A member with no lookup target makes no lookup and
  keeps its own reason. H13 gives each lookup's bytes and tokens. The re-run
  meets the target when:
  1. **The work cap stops the reader where the charge says.** The running
     total adds ρ + w_t × tokens + w_b × bytes for each sent lookup. The stop
     is the first lookup where either less than L (H3) is left before it,
     which is refused unsent, or its own charge brings the total past the cap,
     which is sent. The stop and every later lookup end in `budget`, and every
     later one is unsent. Every lookup before the stop is sent and does not
     end in `budget`; one that fails for another reason, such as a 404 or no
     matching version, is allowed, and is counted by reason. A lookup the
     reader ends unsent for a reason other than `budget`, such as an
     unsupported target, charges nothing and is left out of this rule. One
     that gives times unsent fails it, since only a repeat can. If there is no
     stop, no lookup ends in `budget`.
  2. **Nothing else stops it.** The bytes delivered over all lookups are at
     most the byte share, and no lookup ends in `timeout`.
  3. **The floor.** At least the 61 members covered on 2026-11-30 are
     covered, as a count, since no member's identity was recorded. The floor
     was recorded at the register's own values, so it applies only to R1 run
     with no `MEASURE_SCALE` above 1 and no `MEASURE_SETTINGS`.

  A run that measured nothing gives no verdict on any rule: research did not
  complete, or no lookup gave times, ended in `budget` or had any of its body
  delivered, as when the registry is down and every lookup fails.

  Two results are neither a pass nor a failure of the charge, and go to the
  maintainer with the numbers:
  - A chunk of more than 202,669 bytes arrived and a lookup after the
    stop was sent (H3).
  - Rules 1 and 2 hold and fewer than 61 members are covered. The packuments
    have then grown, or lookups failed for other reasons; the report shows
    which.

### H12. Register entries and text

New entries, with these ids (decision 5). Each is `measured`, with the
command `npm run probe:parse-cost -- publish-times` and the fixture
`tests/probe-parse-cost/fixtures/publish-times.json`, and names a limits test
that recomputes it from the fixture.

| Id                           | Unit              | Value                                | Statistic                                       |
| ---------------------------- | ----------------- | ------------------------------------ | ----------------------------------------------- |
| `npm.publishTimeReadWork`    | sub-units (count) | 6,781 units, 6,781 million sub-units | ρ: the slowest read's leftover cost over c (H5) |
| `npm.publishTimeTokenWork`   | sub-units (count) | 0.3016 units, 301,600 sub-units      | A over c, `results.ratios.tokenCost.largest`    |
| `npm.publishTimeByteWork`    | sub-units (count) | 0.03346 units, 33,460 sub-units      | B over c, `results.ratios.byteCost.largest`     |
| `npm.publishTimeProbedBytes` | bytes             | 97,240,162                           | The largest size every shape was timed at (H7)  |

Changed entries:

- `signals.publishTimes.maxTotalBytesMax`: H10's formula. Its inputs gain the
  token and byte weights and `npm.publishTimeProbedBytes`, and its basis is
  rewritten.
- `evidence.allocation.signals.readers.publishTimes.maxTotalBytes`: its
  `bears` text.
- `npm.packumentMinTokensPerByte`: its `protects` and `effect` text.
- `research.maxWork`: its basis lists what each reader spends, and gains the
  publish-time reader's charge.

Text that says one unit a token, at `f93dcae`, for the implementation plan:

- `src/evidence/npm-publish-times.ts:248` (`work`, a count of units),
  `:268-271` (`spend`, one unit a token), `:281-288` (the refusal comment and
  check) and `:301-310` (`debitBytes`, which charges no work).
- `src/research.ts:342-352`: the comment on the publish-time reader's limits.
  Line 352 sends every parser token to `limit:research.maxWork`.
- `src/limits.ts:3980` (the share's `bears`: it "spends limit:research.maxWork
  on every token"), `:3994` (the maximum's basis: "one work unit per parser
  token"), `:4009` and `:4022` (`npm.packumentMinTokensPerByte`'s `protects`
  and `effect`). `:6404` (`research.maxWork`'s basis) lists what the other
  readers spend and leaves out the publish-time reader; it gains its charge
  (see Changed entries).
- `src/limits.test.ts:1722-1740`: the share test, with its formula at line
  1739 and its value at line 1740.
- `src/evidence/npm-publish-times.test.ts:334` and `:374` (H3).
- `scripts/probe-parse-cost/packument.ts:9`: the probe's doc comment, "one
  work unit per token".
- This spec's #480 notes in section 5: lines 655-660 (the hard maximum as the
  work cap over a token rate), 684-686 ("one unit per parser token") and
  688-704 (the lowest probe rate). On approval each gets an "Amended (#523)"
  note after it, as earlier amendments did, and its approved text stays.
- `docs/budget-guide.md:368` (the default) and `:371` (the maximum),
  regenerated (H10).
- The Token weight amendment's own text, at lines 2046, 2130, 2305, 2310
  and 2402, describes the reader before this revision, and stays.

Lines in this section that state a value which becomes a register value, such
as the share at the defaults, would then fail `npm run check:limits`. The
implementation allowlists or rewords them.

### H13. Measuring the R1 re-run

Before this revision `npm run measure:demand`
reported requests and bytes by share and coverage by category. It recorded no
tokens, nothing by lookup, and not which limit gave a `budget`, so H11's target
could not be checked from it. It gains a `publishTimes` report:

- **What is recorded.** For each lookup, in order: whether it was sent, its
  outcome (`times` or its reason), the bytes delivered to the reader, the
  number of chunks and the largest one. The chunks delivered are kept in
  memory, as they arrived, until the run ends.
- **How it is recorded.** `scripts/measure-demand/run.demand.ts` already
  replaces `createNpmPublishTimeReader` with one that labels its fetches. That
  wrapper also records each `read`, and hands the reader a copy of each
  response with the same chunks, status, headers, `url`, `redirected` and
  `type`. Production code does not change. The publish-time reader is given no
  response cache (#480), so every charged lookup is a request the wrapper sees.
- **Tokens are counted apart from the reader.** After the run, each lookup's
  kept chunks are parsed again with the reader's parser options and decode
  slices, and every token is counted. The slice is the run's own, kept when the
  reader opens, since it follows a setting that no longer applies after the
  run. The parser is called without its stream,
  whose teardown can drop buffered tokens when a body is cut short. The count
  never reads the reader's own total, which would make the check circular. The
  same bytes in the same slices give the same tokens, so there is no tolerance.
- **A stop partway through a lookup.** Only a prefix is delivered. That is
  enough: the stop was the work cap's only if the prefix's bytes and tokens
  bring the running total past the cap. A `budget` on a sent lookup whose
  total does not is another limit's, and rule 1 fails.
- **Refused lookups are not fetched.** The target needs nothing from them, so
  the measurement makes no request of its own.
- **The result.** The report gives the cap, the charge, the byte share and
  the total delivered, one row a lookup by position, and each of H11's rules
  as met, not met, for the maintainer (the two cases H11 names) or no verdict.
  It also gives how far past the cap a sent stop's total went, and the members
  covered beside the floor.
- **Privacy.** Positions and counts only. No name, version, URL or body is
  printed or written, and the kept chunks are dropped after the count.

Three things it can't settle:

- A sent stop whose delivered prefix passes the cap, but which another limit
  (JSON depth, entries or retained bytes) stopped first.
- The exact charge of a lookup that failed partway for another reason, such as
  malformed JSON. The count includes the tokens of its delivered chunks after
  the failure, so it is an upper bound. The report marks such a lookup, and if
  rule 1 fails after one, the maintainer weighs it.
- An undercharge that stays inside the stop. Rule 1 checks which lookup the
  reader stopped in, not where in it, so a reader that charges too little and
  still stops in that lookup meets the rule. The report's figure past the cap
  shows it: a right reader passes the cap by about the charge of its last
  chunks, and the maintainer weighs a larger one. It is not a rule, because the
  chunks read ahead of the parser have no fixed count.

The counting and the rules live in `src/measurement/publish-times.ts`, a pure
module, tested in `src/measurement/publish-times.test.ts` on hand-computed
lookups with a charge at a scale of 1 (a read 5, a token 3, a byte 2):

- Lookups of 4 tokens and 7 bytes charge 31 each, and L is 10. With a cap of
  80 the third is the stop: the running totals are 31, 62 and 93. Sent
  lookups ending in `times`, `times` and `budget`, then one unsent `budget`,
  meet rules 1 and 2.
- With a cap of 71, 9 is left after two lookups, so the third is the stop and
  must be unsent.
- Mutations, each failing a test: ρ left out, which totals 26, 52 and then
  less than 80, so there is no stop; no early refusal in the rule, which
  expects the third lookup at a cap of 71 to be sent; a repeat counted twice;
  a `budget` on a sent lookup accepted within the cap; a lookup sent after the
  stop accepted with chunks under the H3 size; and a 404 before the stop
  failing rule 1.
- One test runs the production reader through the wrapper on a stub fetch,
  with a cap that stops it in the second packument, and meets rules 1 and 2.
  In a second, the byte share stops it first: the delivered bytes pass the
  share and the running total stays within the cap, so neither rule is met.
- The figure past the cap is 13 at a cap of 80, and none at a cap of 71, where
  the stop is unsent.
- Tests also check a recount made after a run whose settings change the decode
  slice; a lookup whose fetch fails, which is charged its read; a repeat the
  reader sends again, which is recorded again; text that is not UTF-8, whose
  tokens stop counting there; no verdict for an incomplete run, no lookups,
  only uncharged ones, or only ones that failed with nothing delivered; and the
  floor at R1 alone, at the register's own values. Mutations, each failing a
  test: the slice read after the run, whole chunks or double slices decoded, a
  decoder that replaces invalid bytes, a lookup marked sent only once its fetch
  resolves, and every repeat dropped.
- A test checks the report holds no name, version, URL or body text from its
  input.

### Token charge success criteria

1. **The charge is H1 to H3,** with the register's weights passed by
   `src/research.ts`. A test checks the reader is built with them. Mutation:
   passing `limit:research.byteWorkWeight` as the byte weight fails it.
2. **The new entries recompute from the fixture.** A limits test checks each
   H12 value against `publish-times.json`. Mutations: the weights at the
   cap's count (0.2651 and 0.02941) fail it, and so does ρ from r alone
   (1,371).
3. **Every recorded read is covered.** A limits test checks that each read's
   slowest time is at most c × its charge, for the empty packument, every
   crafted point and every live packument. Mutation: ρ of 1,371 fails it on
   packument 26.
4. **The charge is right, by hand.** With the register's weights, one read of
   the empty packument (68 bytes, 25 tokens) charges 6,781 million + 25 ×
   301,600 + 68 × 33,460 = 6,790,815,280 sub-units. With a test charge at a
   scale of 10 (a read 5, a token 3, a byte 2), a read of 4 tokens and 7 bytes
   fed in seven 1-byte chunks charges 5 + 12 + 14 = 31 sub-units. Mutations,
   each failing it:
   - a ceiling per chunk on byte work: 7 × ⌈2 ÷ 10⌉ units = 70 sub-units of
     byte work, so 87 in all;
   - `limit:research.byteWorkWeight` in place of the byte weight;
   - no read charge, or a read charged only when a response arrives (a lookup
     whose fetch fails is charged ρ).
5. **Bytes are charged before their tokens.** A chunk whose bytes pass what
   is left stops with `budget` before any of its tokens is accepted, so a time
   inside that chunk is not returned. Mutation: charging a chunk's bytes after
   parsing it fails.
6. **The exact cap and early refusal,** as H3 describes. Mutation: today's
   rule, refusing only when no whole unit is left, sends the lookup with L − 1
   left and fails.
7. **No floating point.** At a scale of 10, ten charges of 0.1 unit and ten
   of 0.2 unit spend exactly a cap of 3 units, so the next charge is refused.
   Added one at a time in that order to a floating-point running total in
   units, they make 3.0000000000000004, which the test asserts, so the
   mutation shows. Mutation: a floating-point running total in units passes
   the cap on the twentieth charge, refuses it, and fails.
8. **The share's formula, by hand.** At the defaults the maximum is
   44,697,205 bytes (H10). On stubs (a work cap of 2,000 units, weights of 0.3
   and 0.03, a rate of 0.15 and a largest size timed of 18,000 bytes), it is
   min(⌊2,000 ÷ 0.075⌋, 18,000) = min(26,666, 18,000) = 18,000. Mutations:
   one unit a token (⌊2,000 ÷ 0.15⌋ = 13,333) fails, and so does leaving out
   the largest size timed (26,666).
9. **The CPU bound,** as H6 describes, at both deadlines, on its tables'
   sequences and after live packument 26 on every other read, and a share at
   `npm.publishTimeProbedBytes` stops inside every shape's series (H7). A stub
   checks the method by hand: a shape timed at (0 bytes, 0 tokens, 1 ms), (270
   bytes, 90 tokens, 10 ms) and (540 bytes, 180 tokens, 19 ms), a charge at a
   scale of 1 (a read 2, a token 1, a byte 0), a cap of 137 units and a share
   above 540 bytes. One read stops on the work cap at 135 tokens, 405 bytes and
   14.5 ms (1 + 135 × 0.1). With 3 reads, two empty ones (0 bytes, 1 ms,
   charged 2 each) leave the third 131 tokens, 393 bytes and 14.1 ms, so 16.1
   ms in all. With a cap of 185 units the stop lies past 540 bytes, at 183
   tokens, and the test reports it out of range. Mutations: extrapolating past
   the largest size fails it, and so does leaving out r for the other reads
   (14.1 ms).
10. **The deadline.** A limits test checks H8's second, third and fourth rows
    at both deadlines, and that the cap in sub-units is a safe integer at
    `limit:job.maxEvidenceDeadlineMs`.
11. **No text says one unit a token.** Each place H12 lists is updated, and
    this search finds only the Token weight amendment's history, this section,
    and the allowlist line that quotes it:

    ```sh
    rg -n "unit (a|per) (parser )?token|maxWork on every token|every parser token to|work units the publish-time reader spends per" src scripts tests docs
    ```

12. **The budget guide is regenerated,** and `npm run check:limits` passes.
13. **The R1 re-run meets H11's target,** measured as H13 describes, with its
    results on #523.
14. **Every gate passes:** `npm run check`, `npm test`, `npm run lint`, `npm
    run check:limits`, `npm run build` with the bundle committed, `npm run
    lint:md`, `npm run format:check`, and `git diff --check`.
15. **The R1 recorder is right, by hand.** H13's tests and mutations pass.

### Token charge boundaries

- **Always:** cover every recorded read with its charge; keep one cap for
  every research reader; use a cost only up to the largest size timed; keep
  the weights as measured entries from the fixture.
- **Ask first:** any probe run, including a re-run of `publish-times`, of
  `harm`, or of an extended probe (H4, H5); changing the count the weights are
  taken at; the R1 re-run, which needs a `GITHUB_TOKEN` and the maintainer's
  machine.
- **Never:** raise `limit:research.maxWork`; keep the charge in floating
  point; extrapolate a cost past the largest size timed; commit a fetched
  packument or a member's name; print or write a member's name, version or
  URL, or a packument's body, from the R1 re-run (H13).

### Token charge out of scope

- Raising `limit:research.maxWork` (decided 2026-11-30).
- Charging escapes apart from other bytes, which needs the probe extended.
- Re-measuring the register's work unit with a whole `harm` re-run.
- Packing values in the parser (see Token weight out of scope).
- Raising the evidence deadline.

### Token charge decisions

The first revision asked these seven as open questions, each with a
recommendation. The maintainer merged it on 2026-12-12 without answering
them and asked that each be settled by the pick that sets the project up best
for the long term, not the smallest change. Each recommendation was taken; no
evidence found while implementing favoured another option. The maintainer can
reverse any of them.

1. **Which work-unit cost? Decided 2026-12-12: the largest count timed,** as
   recommended (H4). It is measured, conservative, and keeps the share inside
   the sizes timed at every deadline. The cost at the cap would read more of
   R1 (H11) but carries the fit 2.40 times past what was timed, and at the
   longest deadline its share would pass the largest size timed.
2. **How to weigh e? Decided 2026-12-12: ρ from the slowest live read,
   6,781 units,** as recommended (H5), so every recorded read is covered now.
   Extending the probe with repeated small reads, which could lower ρ, is Ask
   first, so it was not run; it is a follow-up for the maintainer to decide.
3. **Re-run the whole `harm` probe on one machine? Decided 2026-12-12: no,
   not now,** as recommended (H4). Each weight is a ratio of two costs from
   one set of invocations, so no cost from another machine enters it. It does
   not show how the ratio changes on another machine (H8). A re-run would move `limit:research.maxWork`
   about 2.07 times on this machine, close to the raise decided against.
4. **R1's per-member numbers. Decided 2026-12-12: the R1 re-run records
   them** (aggregates by research-order position), and the target is H11's
   rule, with today's 61 as the floor, as recommended. No per-member numbers
   are recorded from the 2026-11-30 run, so H11 states no member count; the
   maintainer's R1 re-run gives them on #523. The second revision records
   them for each lookup sent, not for each member:
   the target needs nothing from a refused lookup (H13).
5. **The register entries. Decided 2026-12-12: as H12 names them,** four
   measured entries, three of them weights in whole sub-units, as recommended.
   On 2026-12-27 the maintainer asked for every review finding to be fixed,
   which corrected the value of the fourth (H7).
   Integer weights avoid a floating-point product at run time.
6. **An escape-aware charge. Decided 2026-12-12: a follow-up after this
   revision,** as recommended. Without the escape shapes, B would be 5.76
   times smaller, and R1 would come close to fitting, but that needs the probe
   extended to count escapes, then a third weight. It doesn't block this one.
7. **The larger unset share. Decided 2026-12-12: accept it,** as recommended.
   At the defaults the unset share rises 1.84 times (H10), so large npm
   changes read more bytes in the evidence window. The work cap and the
   deadline still bound the reader, and an adopter can lower the share.

### Token charge implementation notes

The implementation
([PR #535](https://github.com/andrewpucci/dependency-update-advisor/pull/535))
made these choices where the plan left room.

- **Field names.** `PublishTimeLimits` is `BoundedLimits` plus `workScale`,
  `readWork`, `tokenWork` and `byteWork`. The reader's constructor checks each
  of the four is a positive safe integer, and that the cap in sub-units and L
  are safe integers; anything else leaves the reader invalid.
  `publishTimeCharge()` in `src/evidence/npm-publish-times.ts` reads the
  register's charge, and `src/research.ts` spreads it into the reader's
  limits.
- **The probe's top size is pinned.** The probe sized its crafted points at
  four times the share's maximum at the defaults. That maximum is now capped at
  the largest size timed (H7), so sizing from it would be circular, and the
  sizes would move with every weight. `TOP_BYTES` in
  `scripts/probe-parse-cost/publish-times.ts` keeps the target size of the
  recorded run, and its test checks that. `limit:npm.publishTimeProbedBytes` is
  the largest size every shape reached under it (H7). `PUBLISH_TIMES_TOP_BYTES`
  still overrides it for a test run.
- **The probe runs the production charge.** `probeLimits()` passes the
  register's charge, with the work cap lifted as far as the cap in sub-units
  stays a safe integer, so a re-run times the reader as production runs it.
  The probe's exact-cap tests use a charge of one unit for the read, each
  token and each byte.
- **Shared helpers.** The charge from the fixture (`publishTimeCharge`), the
  work unit's cost (`workUnitCost`) and the CPU stop on a probed shape
  (`publishTimeStop`) are in `scripts/probe-parse-cost/core.ts`, beside the
  probe's other arithmetic, and `src/limits.test.ts` uses them. The CPU test
  takes r as the fixture records it (`results.readMs`).
- **Other callers.** Tests that build the reader directly pass the register's
  charge, except the boundary tests H3 and the success criteria name, which
  pass their own charge at a scale of 1 or 10.
- **The measurement scale.** At `MEASURE_SCALE=10` the unset share's scaled
  maximum is now capped at the largest size timed (H7), so the scale test of
  a share that follows its maximum checks that cap.
- **The R1 re-run (criterion 13)** met all three of H11's rules at `50033032`,
  covering 76 of 105 members against the floor of 61, with the
  [results on #523](https://github.com/andrewpucci/dependency-update-advisor/issues/523#issuecomment-8136219325).

### Token charge open questions

None; see Token charge decisions. Two follow-ups stay with the maintainer:
whether to extend the probe with repeated small reads (decision 2), and the
escape-aware charge (decision 6).

### Token charge review record

**First fresh-context review, 2026-12-27,** of the first revision and its
implementation, at `8cccc2d5`. Two reviewers who had not seen the drafting
checked the spec's arithmetic and reasoning, and the code and its tests. The
author's session then checked their main findings again. Neither reviewer found
a blocking defect. The weights, ρ, the shares and the tables were recomputed
from the fixture and match, and every mutation the criteria name that a
reviewer tried was caught.

The maintainer asked on 2026-12-27 for every finding to be fixed. The second
revision does so:

- **Spec:** the R1 target's rules, its floor's assumption and its estimate
  (H11), and how it is measured (H13); the costliest sequence of reads (H6);
  the slower runner's condition (H8); when the work cap binds first (H10 and
  the #523 note in section 5); the cost of the rejected option (H1); the date
  of the tables' values; and the status text.
- **Register:** `limit:npm.publishTimeProbedBytes` is the largest size every
  shape was timed at, not the target size (H7), and
  `limit:npm.packumentMinTokensPerByte` no longer describes the reader before
  #523.
- **Tests:** a read charged on a 404, a refused charge not added, a cache
  hit's charge, a chunk longer than one decode slice, a body cut inside a
  character, ρ rounded up rather than to nearest, the costliest sequence of
  reads, and a share at the size probed.

That request was not an approval. The maintainer approved the amendment, both
revisions and H13 included, later on 2026-12-27.

A second fresh-context review, on 2026-12-27, covered the second revision and
the R1 recorder. It found one blocking defect: the recount used the decode
slice in force after the run, not the run's own, which can move a count by one
token. It raised five other findings. The maintainer asked for all of them to
be fixed the same day, with H11 and H13 amended where needed:

- **H11:** no verdict for a run that measured nothing, where the floor applies,
  the 62 requests behind the recorded bytes, and an unsent lookup that gives
  times.
- **H13:** the run's own slice, how far past the cap the stop went, the
  undercharge rule 1 can't see, the copied response, and the added tests.
- **Decision 4:** it no longer says the re-run owes a count rule 1 gives.

A third fresh-context review, on 2026-12-27, covered those fixes and found
nothing blocking. It showed that a run whose every lookup was sent and failed
still met rules 1 and 2. The maintainer approved amending H11 the same day, so
such a run gives no verdict.

## Change Default Amendment

**Status: implemented.** Criterion 7's run is
[recorded on #583](https://github.com/andrewpucci/dependency-update-advisor/issues/583#issuecomment-8109134283),
and criterion 8's release notes are in the description of the PR that re-pins
R1 to this change. Drafted 2026-12-20. The maintainer
approved the 160 default, with the costs in K4, on 2026-12-25 in review of
[#584](https://github.com/andrewpucci/dependency-update-advisor/pull/584). A
higher default (K5) isn't approved. "Today" and "current" below mean before
the change. Built as
[#602](https://github.com/andrewpucci/dependency-update-advisor/issues/602),
[#603](https://github.com/andrewpucci/dependency-update-advisor/issues/603) and
[#604](https://github.com/andrewpucci/dependency-update-advisor/issues/604).
Tracked in
[#583](https://github.com/andrewpucci/dependency-update-advisor/issues/583),
under the R1 live trial
([#288](https://github.com/andrewpucci/dependency-update-advisor/issues/288)).
Effort tier: L. It changes the default of an adopter setting and one `safety`
entry, amends two sentences of section 5, and changes the published schema,
`docs/budget-guide.md`, and the tests that pin the old default. Section 5 lets
a default change, with release notes; section 6 makes the `safety` change
Ask-first. The approval covers both.

On 2026-12-21 (UTC) the live R1 reviewer rejected Dependabot PR #579 whole as
`incomplete-evidence`. #579 groups three npm development updates into 131
changes, over `limit:packet.changes`, so no unit was assessed. Grouped PRs of
that size are ordinary in this repository (see Change default evidence), and a
reviewer that rejects them gives no review at all. This amendment changes the
shared default, so these PRs reach the model and the comment instead of being
rejected whole, without each consumer configuring a value. Whether they then
end with a complete review depends on the rest of the evidence (Change default
resolved questions, item 2). Each consumer's own config stays its own decision.

### Change default decision

1. Raise the default of `limits.coverage.packetChanges`
   (`limit:packet.changes`) from 128 to 160 (K1). 160 is the largest round
   value at which every guarantee in force today still holds, apart from
   the source-context reservation named in K4.
2. Leave `limit:analysis.maxCalls` at its default (K2).
3. Raise `limit:research.maxJsonEntries` from 1,000,000 to 1,250,000, so its
   stated basis holds at the new default (K3).
4. Accept the costs in K4.

160 covers every grouped PR measured here, but the largest has 157 changes, so
only 3 to spare. The next slightly larger group would be rejected again. A
higher default, such as 256, breaks four approved guarantees and needs its own
amendment of each (K5). The maintainer took 160 on 2026-12-25; K5 stays a
separate decision.

### Change default evidence

**Grouped Dependabot PRs in this repository.** These are counted with T4's
npm rule (`resolved` and `declared` in `src/evidence/npm.ts`), applied
offline to each Dependabot PR head and its parent:

- one change per lockfile path whose package instance (name, version,
  source) differs, two when the name changes;
- plus one per `package.json` dependency whose specifiers changed.

This gives #579's 131 exactly. PRs with 42 or fewer changes are left out.

| PR   | Date       | Changes |
| ---- | ---------- | ------: |
| #91  | 2026-10-21 |      94 |
| #115 | 2026-10-25 |     144 |
| #120 | 2026-10-26 |     157 |
| #194 | 2026-11-07 |     112 |
| #276 | 2026-11-10 |     106 |
| #437 | 2026-11-25 |     115 |
| #554 | 2026-12-15 |     108 |
| #579 | 2026-12-21 |     131 |

Three of the eight are over 128: #115, #120 and #579.

**Live timing on #579.** With R1's config set to 256 changes, a live run on
#579 (recorded on #583) made 17 calls. All of them returned, none split, and
the review step took about 519 s. M2 runs calls in waves of
`limit:analysis.maxConcurrentCalls` and waits for the whole wave. #579's
waves took 436 s in all, about 48 s each, and the longest took 66 s. That
leaves about 83 s for everything else.

That run ended `incomplete-evidence`, published no comment, and had at most 136
units. The reasons were found later (Change default resolved questions, item
2).

A second live run on #579, on 2026-12-25 and also at 256 changes, published its
comment. It again ended `incomplete-evidence`, with all 131 updates assessed.
It made 17 calls, none split, and the review step took about 573 s. Its waves
were slower: 492 s in all, about 55 s each, and 73 s at most, which leaves
about 82 s for everything else. The two runs are the only live timings at this
size.

M1's live measurement, replies of 58 to 101 s ([Mistral
transport](SPEC-mistral-transport.md)), was taken under an older contract and
is slower.

**The register at three change defaults.** The register was evaluated at
each change default, with every other setting at its default, by a scratch
script over `buildRegister` and `settingProblems`. `settingProblems` reports
no problem at any of them.

| Register value                                                      |     128 |     160 |     256 |
| ------------------------------------------------------------------- | ------: | ------: | ------: |
| `limit:packet.bytes`                                                | 131.3 M | 127.0 M | 114.0 M |
| `limit:packet.floorBytes`                                           |  16.7 M |  20.9 M |  33.4 M |
| `limit:runner.unitExpansionHeapBytes`                               | 110.3 M | 156.5 M | 339.6 M |
| `limit:packet.changesMax`                                           |     558 |     558 |     558 |
| `limit:analysis.maxCallsMax`                                        |     240 |     300 |     480 |
| Hard maximum of `limit:evidence.envelope.totalTimeoutMs` (ms)       | 424,916 | 411,177 | 369,958 |
| Hard maximum of `limit:analysis.maxConcurrentCalls`                 |       8 |       7 |       7 |
| Hard maximum of `limit:analysis.completionTokens`                   |  66,679 |  65,238 |  60,439 |
| Hard maximum of `limit:evidence.allocation.session.maxTotalBytes`   |  73.9 M |  69.3 M |  55.7 M |
| Hard maximum of `limit:w2.npm.maxRetainedBytes` (and the other W2s) |  63.3 M |  58.8 M |  45.1 M |

M is 10^6 bytes. The hard maxima of the other evidence byte shares fall by
6% to 7% from 128 to 160. The uv W2 cap's maximum is 1 M below the other W2
caps' at each default.

**The test suite at 160.** The suite was run in a scratch copy with only the
change default at 160; the failures are listed on #583. They pin the old
default or a value derived from it, use 160 as an example setting above the
default, or exceed a test-only constant. The exception is the source-context
cap test (K4). The decision digest test at the change cap and the job timeout
floor test (Job Timeout Input Amendment, J2) both pass. The digest test fails
above 162 and the J2 test above 172.

### Change default current behavior

- `limit:packet.changes` is a `configured` entry with default 128. It was
  admitted as adopter configuration under L11 Q27(a) and D1(a). Its hard
  maximum, `limit:packet.changesMax`, was derived under D1(b).
- T4 rejects a packet over the setting with `budget` on changes and never
  trims it, so the whole PR goes unreviewed.
- Other register entries derive from it and follow it (section 5, Q1),
  among them the packet floor, the unit expansion heap, the signals request
  ceilings, `limit:analysis.maxCallsMax` and `limit:context.maxDependencies`.
- Two `safety` entries scale a measured rate per member by the setting in
  their reasons, without following it. They are `limit:packet.findings` and
  `limit:research.maxJsonEntries`.

### K1. The change default

`limit:packet.changes` defaults to 160.

- **Coverage.** Every grouped PR in the evidence fits. The largest, #120,
  has 3 changes to spare.
- **The guarantees that set the ceiling.** Each holds at 160 and fails
  above the value given here:
  - **The worst-case decision digest fits the comment.** This takes the
    widest digest line at the change cap and the largest head, about
    23,863 + 391 × n code units against `limit:comment.maxBodyCodeUnits`.
    It holds up to about 162 (`src/reporting.test.ts`). The
    `limit:analysis.followupBytes` reason states it.
  - **J2's floor.** A job timeout at `limit:job.timeoutFloorMinutes`, with
    the evidence deadline and model timeout set low, always passes. There,
    `limit:packet.changesMax` is 172, so an unset change default above 172
    would fail the config (`src/config.limits.test.ts`).
  - **The publish-time work cap.** `limit:research.maxWork` covers every
    read the publish-time request share allows, 2 × changes, as the
    Publish-Time Token Charge Amendment's H6 check requires. It holds up to
    a default of 247. The share is
    `limit:evidence.allocation.signals.readers.publishTimes.maxRequests`.
- **Heap.** `limit:packet.changesMax` is unchanged at 558, since none of its
  three terms depends on the default. `limit:packet.bytes` stays about 6.1
  times `limit:packet.floorBytes`. The expansion heap series measured 128
  and 192, so 160 is inside it.
- **The relaunch heap.** `limit:runner.relaunchHeapBytes` is sized at the
  defaults before the config is read. At 160 it falls by 2,097,152 bytes,
  because `limit:runner.offHeapBytes` rises by about 2.24 MB. That lowers
  the joint maximum `limit:runner.maxEvidenceRetainedBytes` by 76,343 bytes
  even for a consumer who sets `packetChanges` (K4).
- **Analysis CPU.** On the cost curve, 160 changes take about 29 s on a
  runner 10 times slower (19 s at 128), within `limit:analysis.maxAnalysisMs`.
- **Findings.** At #276's rate of 192 findings for 105 members, 160 members
  give about 293. `limit:packet.findings` leaves about 1.75 times that, so
  its value stays and only its reason is restated.

### K2. The call cap stays

`limit:analysis.maxCalls` keeps its default.

- On npm, decision units run close to one per change, and #579's 17 calls
  are ⌈131 ÷ 8⌉ at `limit:analysis.maxUnits`. At 160 a PR needs ⌈160 ÷ 8⌉ =
  20 calls with no split. That leaves 12 calls of the cap for truncation
  splits, about 6 splits of first-level batches.
- **Time.** Analysis may run until the caller deadline less
  `limit:analysis.publicationReserveMs`. At the default job timeout that is
  about 808 s after the job starts: `limit:job.window` less
  `limit:job.freshnessAllowance` and the reserve.
  - **At #579's pace** (about 48 s a wave), 20 calls take 10 waves and end
    about 570 s in. That takes the 83 s outside the waves as the start of
    analysis, measured from the start of the review step; it also holds
    post-analysis work, so the estimate is conservative. The full cap of 32
    calls takes 16 waves and would end about 860 s in, a little past the
    cutoff.
  - **At the second run's pace** (about 55 s a wave), 20 calls end about 628 s
    in, still inside the cutoff. The full cap would end about 956 s in.
  - **When evidence uses its whole deadline,** analysis still gets
    `limit:analysis.maxAnalysisMs`, 533.5 s. That holds 11 waves, or 22
    calls, at the first run's pace, but only 9 waves, or 18 calls, at the
    second's. A PR of more than about 144 units would then end with some units
    unassessed, and the review fails closed. In the second run, everything
    outside the waves took about 82 s, so it was far from that case.

  So at 160 the split-free need fits at the default job timeout, unless
  evidence uses its whole deadline and replies are as slow as in the second
  run. The analysis deadline and the call cap bind at about the same point. A
  larger `maxCalls` default would only turn `call_budget` stops into `deadline`
  stops.

- At M1's slowest replies of 101 s, 533.5 s holds only 5 waves, or 10 calls,
  when evidence uses its whole deadline; the 725 s left after #579's other work
  holds 7 waves, or 14 calls. If live replies slow toward that, a PR of more
  than 80 to 112 units ends with units unassessed at any change default, and
  the review fails closed. Queued units end `unattempted`; calls in flight at
  the cutoff end `unavailable` with category `deadline`.

### K3. The JSON entry cap follows

`limit:research.maxJsonEntries` becomes 1,250,000.

- Its reason sets the largest legitimate use at `limit:packet.changes`
  members, at #462's highest rate of 7,777 entries per member. That gives
  995,456 at 128, just under today's cap, and 1,244,320 at 160, over it.
- In practice the upstream byte ceiling stops reading at about 62 members,
  so today's cap doesn't bind. Its stated basis would no longer hold,
  though.
- 1,250,000 is still far below where harm begins, which the same reason
  puts near 18 million (JSON copying at a quarter of the evidence deadline
  on a runner 10 times slower).
- By the same reason, the cap also bounds TOML entries in upstream
  `pyproject.toml` reads and license-expression tokens, so those loosen by
  the same factor, still far below the harm point.
- Its boundary test moves to the new value.

### K4. What the new default costs

- **Other settings' hard maxima fall** (the register table in Change default
  evidence): the evidence deadline, every evidence byte share and W2
  retained cap, concurrency from 8 to 7, and completion tokens. A consumer
  who set one of these above its new maximum, but no higher than its old
  one, gets a `limits` config failure after the re-pin. Leaving
  `packetChanges` unset is enough to be affected.
- **A consumer who set `packetChanges` is also reached, narrowly.** Section
  5 says a default change reaches only consumers who left that setting
  unset. The relaunch heap (K1) is sized at the defaults, so the joint
  maximum of the evidence byte shares and W2 retained caps falls by 76,343
  bytes for every consumer.
  - A config within that margin of the joint maximum, such as a byte share
    set to the maximum the guide prints, fails with `limits` on
    `limit:runner.maxEvidenceRetainedBytes`, even with `packetChanges: 128`.
  - For the evidence deadline, concurrency and completion tokens, setting
    `packetChanges: 128` restores the old maxima. For the byte shares and
    W2 retained caps it doesn't; the consumer lowers the share.
  - This is a conflict with section 5 that the maintainer accepts by
    approving this amendment, and K6 amends section 5 to name it.
  - Amended 2026-12-25
    ([#607](https://github.com/andrewpucci/dependency-update-advisor/issues/607),
    approved by the maintainer the same day): the packet now also carries each
    npm and uv change's upstream disposition. That adds 25 bytes a change to
    `limit:packet.floorBytes`, so the joint maximum's drop for such a consumer
    is 78,056 bytes instead of 76,343. A byte share at the old maximum still
    fails with `limits`, now on `limit:packet.changesMax`. The highest
    completion tokens fall by one more token, and the highest evidence
    deadline by 7 ms more. No default or formula changes.
  - Amended 2026-12-29 ([Repository Links
    Amendment](SPEC-upstream-evidence.md#repository-links-amendment)): the
    longest disposition is one byte longer, so the evidence byte settings' maximums
    fall by at most 86 bytes. No default or formula changes.
- **The decision digest on PRs of about 145 to 160 units.** The #412 replay's
  required body was 63,477 code units for 105 units, about 605 a unit. At that
  rate the normal comment passes `limit:comment.maxBodyCodeUnits` at about 144
  units. The comment on #579 on 2026-12-25 was smaller, about 54,800 characters
  for 131 units, or 418 a unit. At that rate 160 units still fit.
  - Above that, the comment becomes the decision digest, and the full review
    goes to the step summary
    ([comment capacity](SPEC-comment-experience.md#comment-capacity-amendment),
    item 5 as amended by B1; [publication](SPEC-review-publication.md),
    item 11). That is a less readable comment, not a failure.
  - #412 stays open, and no comment contract changes.
- **The source-context reservation.** When a consumer opts in to source
  context, its cap is `limit:packet.contextBytes`. At the widest dependency
  ids, an empty context reserves more than that cap above about 149
  dependencies. Since `limit:context.maxDependencies` follows the change
  setting, a context of 150 to 160 such dependencies is refused with
  `budget` before any read. That is a `context-failure`, so the review ends
  `incomplete-evidence` with no comment. Real ids are much shorter than the
  cap, and excerpts are opt-in.
  - The context cap test in `src/context.test.ts` (it admits a context of
    exactly the cap and drops the fact one byte past it) is restated at
    the largest dependency count the cap admits, 149. That is the one test
    whose input this amendment shrinks. The worst case at the change
    default is pinned as refused with `budget`.
  - The longer prompt of
    [#663](https://github.com/andrewpucci/dependency-update-advisor/issues/663)
    lowered the cap (2026-12-27), so the largest count is now 148. From 149
    such dependencies to `limit:context.maxDependencies`, the context is
    refused.
- **Model cost.** A PR of 129 to 160 changes now spends model calls, up to
  the call cap, where today it spends none. Until the amendments in Change
  default resolved questions, item 2, are built, one like #579 spends them and
  still ends `incomplete-evidence`.

### K5. A higher default, such as 256

256 would give about 1.6 times headroom over #120. Above 160 it breaks four
approved guarantees, and each needs its own decision:

1. **The worst-case decision digest** passes the comment limit above about
   162 changes. At 256 the worst case is about 124,000 code units. Realistic
   ids give about 54,000, which fits. Options: amend the
   `limit:analysis.followupBytes` guarantee to realistic ids, or compact the
   digest.
2. **J2's floor** fails above 172. Options: amend J2 so the floor case also
   lowers `packetChanges`, or add a change term to
   `limit:job.timeoutMinMinutes`.
3. **The publish-time work cap** is smaller than the request share above a
   default of 247. At 256, 511 reads of 6,781 work units each pass
   `limit:research.maxWork`, and H6's check cannot run. That needs H6
   re-specified or the work cap amended.
4. **The source-context reservation** (K4) grows with every extra change.

It also needs `limit:packet.findings` raised (468 findings at #276's rate,
against 512), a larger `limit:research.maxJsonEntries`, and either a longer
default job timeout or acceptance of `deadline` stops. At #579's pace, 32
split-free calls take about 770 s of waves against about 725 s of analysis
time. The release notes would also name larger drops in the other hard
maxima. That is a separate amendment, and this one does not depend on it.

### K6. Register, section 5, guide, schema, tests and release notes

- `limit:packet.changes`: value and default 160. Its basis keeps the D1
  history and adds this amendment's approval. Its `tradeoff` is unchanged.
- `limit:research.maxJsonEntries`: the new value, with its reason restated
  at 160.
- Section 5 is amended in two places:
  - **Retained evidence.** "The upstream share is the one exception to
    'default equals today's value'" now also names this change. The
    admission rule ("the default equals today's value") applied when a
    limit became a setting; later default changes follow the rule "Release
    notes name every change to a configurable limit's default".
  - **D1(b).** "The default of `limit:packet.changes` is unchanged" gains a
    note that this amendment later raised it.
  - **Adopter settings win.** "A change to a repository default reaches only
    adopters who left that setting unset" gains an exception: a default
    that moves the relaunch heap moves every consumer's joint evidence
    maximum (K4).
- Register text that states a value at the old default is restated at 160.
  No formula changes:
  - `limit:runner.unitExpansionHeapBytes` (its count of relationship
    limits);
  - the four signals reader request ceilings and the metadata byte share;
  - `limit:research.maxAttempts` and `limit:research.maxRetainedBytes`;
  - `limit:context.maxDependencies`, and the effect of
    `limit:context.maxSourceContextBytes`, whose stated margin under the
    cap no longer holds (K4);
  - `limit:packet.findings`'s reason (K1);
  - `limit:packet.floorBytes` (its shape sizes) and section 5's Packet floor
    text;
  - the follow-up notes in `limit:analysis.followupBytes` and
    `limit:github.stepSummary.maxBytes`.

  The decision brief spec's step-summary note is restated the same way. A
  recorded measurement taken at 128 stays as recorded.

- `schemas/review-config-v1.json`: the `packetChanges` default becomes 160.
- `docs/budget-guide.md` is regenerated (`npm run limits:guide`).
- **Tests.** The plan updates tests that pin the old default or a value
  derived from it. That covers change counts of 126 to 129, `accepts 256
  distinct proofs`, concurrency 8, 240 calls, the envelope snapshots in
  `src/budget.test.ts`, the schema and guide drift tests, the
  publish-time CPU literals, and test names that state a count. It also
  covers tests that use 160 as an example adopter setting; a replacement
  example stays strictly above the new default. It may raise a
  test-only constant, such as `advisoryTestLimits` or a test's byte totals,
  or a test timeout, stating why. It may not shrink a test's input or drop
  a boundary case.
- `scripts/limits/spec-allowlist.json`: this amendment's entries are
  restated as a record of an approved change once it lands, and lines whose
  values move are updated.
- The release notes for the re-pin name the new defaults, each lowered hard
  maximum, and the K4 note for consumers who set `packetChanges`
  (section 5).

### Change default success criteria

1. With `limits.coverage.packetChanges` unset, a packet of 160 changes
   passes T4, and one of 161 is rejected with `budget` on changes. A config
   that sets 128 still rejects 129.
2. `npm run check:limits` passes. `limit:packet.changesMax` is 558.
3. The worst-case decision digest at the change default fits the comment.
   A job timeout at the floor, with the evidence deadline and model timeout
   low and `packetChanges` unset, passes. The publish-time CPU check (H6)
   runs at the default and passes, at the default and the longest evidence
   deadline.
4. The npm registry reader counts exactly 1,250,000 entries and refuses one
   more.
5. At the widest ids, an empty source context at the change default is
   refused with `budget`, and one at the largest dependency count the cap
   admits is accepted (K4).
6. The schema default, the generated guide and the register agree.
7. Before the R1 re-pin, a local no-write R1 run on the candidate revision,
   on a Dependabot PR with more than 128 and at most 160 changes, shows the
   packet accepted with the change setting unset and the model calls made.
   #579 at its head qualifies.
   - The sanitized record on #583 gives the calls attempted and completed,
     `callDurationsMs`, `maxSplitDepth` and the outcome. Where a comment or
     step summary was rendered, it also gives which one and its size.
   - It contains no payload, model text, excerpt or credential.
   - The run renders a body, the normal comment or the decision digest; it
     does not end `render-size` or `internal-failure`. A complete review or
     a published comment is not required.
8. Release notes name the new defaults, each lowered hard maximum, and
   the K4 note for consumers who set `packetChanges`. A config test shows
   the K4 case: with `packetChanges: 128` set, a byte share at the old joint
   maximum fails with `limits` and one at the new joint maximum passes.
9. Unchanged: `limit:packet.changesMax` and its formula, every other
   setting's default, `limit:packet.findings`, the comment contract, and
   T4's whole-packet rejection above the setting.

Verification on the implementation revision: `npm test -- --run`,
`npm run check`, `npm run lint`, `npm run format:check`,
`npm run check:limits`, and `npm run build`, then confirm the tree is clean.

### Change default boundaries

- **Always:** keep T4's whole-packet rejection above the setting. Keep the
  default within `limit:packet.changesMax`. State each changed value with
  its basis.
- **Ask first:** any change to `limit:analysis.maxCalls`, the job timeout
  default, `limit:analysis.maxConcurrentCalls`, or a register value this
  amendment doesn't name. Any change to a guarantee listed in K1.
- **Never:** clamp a consumer's setting. Raise `limit:packet.changesMax` or
  extrapolate a measured series. Shrink a test's input to make it pass.

### Change default out of scope

- Each consumer's own `limits` config, R1's included.
- A default above 160 (K5).
- The default of `job_timeout_minutes`, which G1 approved (choice 10).
- Concurrency, which would shorten analysis at the cost of packet heap.
- Further comment compaction under #412.

### Change default resolved questions

1. **160 now, or K5 instead?** 160 now (maintainer, 2026-12-25). K5 needs its
   own amendment if more headroom is wanted.
2. **Why did #579's live run end `incomplete-evidence`** with a ready packet
   and all calls returned? A diagnosis run on 2026-12-21 found two causes, and
   neither is the change cap:
   - npm inventory was partial because of an unchanged `overrides` field. The
     [Unchanged Overrides Amendment](SPEC-npm-inventory.md#unchanged-overrides-amendment)
     covers it.
   - 124 of the 128 resolved changes had an upstream gap although every lookup
     got an answer. The
     [Answered Release Lookup Amendment](SPEC-upstream-evidence.md#answered-release-lookup-amendment)
     covers it.

   Both are implemented. In large groups, every change's required lookups come
   before any optional one, under the
   [Required Lookups First Amendment](SPEC-upstream-evidence.md#required-lookups-first-amendment).

### Change default review record

- **2026-12-20, first fresh-context review** of a draft that proposed 256.
  It found five blocking issues:
  - the worst-case digest, J2's floor and the publish-time work cap all
    break above 160 (K1, K5);
  - the call-time argument rested on bounds, not on #579's timings;
  - the section 5 sentences in K6 were not amended.

  It also found nine non-blocking issues, among them the source-context
  reservation, the test categories, restatement gaps and wording. This
  revision addresses them: it lowers the proposal to 160, rebuilds K2 from
  #579's live timings, amends section 5, and lists the tests.

- **2026-12-20, second fresh-context review** of the 160 revision. It found
  one blocking issue: the default change also lowers the joint evidence
  maximum for consumers who set `packetChanges`, against section 5's
  "Adopter settings win". It found ten non-blocking issues, among them the
  outcome of #579's run, register text missed in K6, the H6 boundary (247,
  not 248) and wording. This revision states the conflict in K1, K4 and K6,
  adds it to criterion 8, and fixes the others.
- **2026-12-25, approval.** The maintainer approved 160. The approval commit
  then added the second live run on #579 (Change default evidence, K2, K4) and
  the diagnosis of the first. Neither changes a proposed value. These additions
  had no fresh-context review.
