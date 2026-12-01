# Spec: Limit Register

Status: approved for planning by the user on 2026-11-17; the user approved its
plan, tracked in
[#372](https://github.com/andrewpucci/dependency-update-advisor/issues/372),
for execution the same day.
Revised the same day to match the intent the user confirmed in an interview
(see Resolved). A cross-cutting supporting contract for
`shared-review` in [the capability map](README.md).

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
Revisit the ownership watch interval when the claim store has a backend.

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
  when it equals the old default.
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
    structural, `limit:analysis.maxCallsMax`: the calls a run at
    `limit:packet.changes` units needs when every batch splits down to single
    units.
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
  binding's strings.
- The uv shape binds, at about 16.7 MB: its extras and groups each hold
  `limit:packet.listEntries` names. For context, the npm shape is about
  4.2 MB and the Actions shape about 3.4 MB. The proposal's estimate of 1 to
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
  its default rises to the response cap (L11, Q11(a)).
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
extrapolated. The default of `limit:packet.changes` is unchanged. An adopter
may now raise the change setting up to that maximum.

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
