# Spec: S2 Upstream Range Evidence

Status: approved for execution, 2026-11-07. Supporting contract for `shared-review`
in [the capability map](README.md), scoped to
[issue #20: S2](https://github.com/andrewpucci/dependency-update-advisor/issues/20).
This supplies research to the existing npm, Actions, and uv modules; it adds
no capability-map module or dependency direction. Specification, planning,
and execution approval remain separate gates.

Limit citation amendment (L10,
[#382](https://github.com/andrewpucci/dependency-update-advisor/issues/382)):
the user approved this spec's change on 2026-11-26. It cites register
entries as `limit:<id>` instead of stating their values, with no value
change.

Confirmed scope decision, 2026-11-07: the user agreed that S2 should discover
Actions ref-to-version mappings when bounded GitHub evidence proves the
relationship, supplying both upstream research and S1 advisory lookup.
Ambiguous mappings retain explicit uncertainty.

Specification approval, 2026-11-07: the user invoked `as-plan` after reviewing
the saved draft. Under the repository approval rule, this approves the
specification for planning. The ordered handoff is `tasks/plan.md`, with
implementation tasks tracked as sub-issues of #20 on the implementation
project. Plan and execution approval were separate from that step.

Plan and execution approval, 2026-11-07: the user approved the ten-task plan,
including its exact dependency pins, and invoked `as-build auto`. This
authorizes S2.1–S2.10 in order, per-task commits, automatic verification
checkpoints, issue/project updates, and one PR closing #20 and #183–#192 on
merge. Merge itself, consumer adoption, parity and cutover remain separate.

Implementation handoff:
[#183–#192 under #20](https://github.com/andrewpucci/dependency-update-advisor/issues/20)
cover public metadata proofs, target notes, comparisons, Actions mappings,
version ordering, range/changelog fallback, bounded outcome preservation, mixed
integration, and exact-revision verification. The implementation is merged into
`main` in
[PR #193](https://github.com/andrewpucci/dependency-update-advisor/pull/193);
[verification #192](https://github.com/andrewpucci/dependency-update-advisor/issues/192)
records revision-specific checks and remaining integration gates.

## Objective and Scope

Give maintainers upstream evidence whose package, recorded version or ref,
applicable range, source URL, and lookup outcome can be checked. Missing
releases, failed comparisons, metadata-only fallbacks, and truncated sources
must never appear to be a completed review of unavailable material.

S2 consumes immutable resolved changes from [N1](SPEC-npm-inventory.md),
[X1](SPEC-actions-inventory.md), and [U1](SPEC-uv-metadata.md) through
[U2](SPEC-uv-relationships.md). It returns bounded research enrichment for
[T4](SPEC-review-packet.md), [T5](SPEC-decision-units.md),
[S1](SPEC-advisory-lookup.md), and later analysis. It preserves collector
identities, roles, relationships, inventory gaps, and independent comparison
availability. Complete inventory does not establish complete research.

S2 owns release/comparison/metadata discovery, attribution, fallback outcomes,
and the confirmed Actions mapping boundary. S1 owns vulnerability queries;
[S3 #53](https://github.com/andrewpucci/dependency-update-advisor/issues/53)
owns malware and policy-signal collection. Compatibility judgments, codemod
findings, model calls, rendering, workflow orchestration, publication,
packaging, adoption, parity, and cutover remain separate. The old reviewer
stays active.

## Inputs and Handoff

1. Trusted orchestration supplies a validated T1 binding, collector changes
   and source table, existing findings, and explicit research budgets.
   Validate unknown inputs, exact inventory references, and limits before
   network I/O. Invalid, obsolete, and unavailable collector results cannot
   become empty successful research.
2. Research the proposed side of updates/additions, and only the registry
   metadata of an npm or uv removal's base side ([Repository Links
   Amendment](#repository-links-amendment), rule 4). Updates may use both sides
   to establish a comparison. Discover public-package identity proofs and
   Actions mappings for both existing sides so S1 can check current and proposed
   versions. A failed base lookup does not erase successful proposed research;
   it prevents unsupported before/after claims. Never invent a missing side.
3. npm declaration records retain their empty research object and receive
   no lookup. Unresolved uv records remain collector gaps. Repeated roots,
   npm aliases and installed paths, uv source/marker/extra variants, and
   Actions occurrences retain separate member attribution even when an
   identical request can be shared.
4. Return detached immutable enrichment with unchanged binding, changes,
   unrelated evidence, findings, and inventory sources. Add upstream sources,
   per-member upstream category results, lookup attempts, public identity
   proofs, and established Actions mappings. Do not return raw HTTP bodies
   or replace other research categories. Re-running S2 on its own output must
   not duplicate sources or manufacture conflicting successful results.
5. Use S1's existing `PublicPackageIdentity` and `ActionVersionMapping`
   shapes in `src/evidence/advisories.ts`. Their source IDs must resolve in
   the returned source table, carry the exact member and side, and pass S1's
   current attribution checks. Preserve original Actions refs in subjects;
   the discovered version is a separate mapping value.
6. Keep a bounded attempt record for every attempted or explicitly skipped
   fallback stage: member/side, source kind, requested target and range,
   safe URL when known, outcome, fixed reasons, selected source IDs, and
   truncation. Distinguish unavailable from unattempted/skipped; explain
   budget exhaustion without claiming that a request ran. This handoff is
   separate from packet version 1, which has no attempt-history field.
7. Orchestration supplies S2 proofs and sources to S1, merges independent
   S3 evidence, assembles all ecosystem slots and C2 context, and invokes
   T4 before T5/C3 and model analysis. S2 neither validates the final packet
   nor declares execution successful. W2 must carry bounded fallback
   diagnostics to later consumers rather than silently discarding them.

The implemented entry points are `enrichUpstream(value, { reader })` in
`src/evidence/upstream.ts` and `createUpstreamReader(limits, dependencies)` in
`src/evidence/upstream-read.ts`. `UpstreamInput` accepts the validated binding,
deep-readonly collector changes/sources/findings, explicit `UpstreamLimits`,
and the authentic `NpmInventoryResult` inventory when npm proofs are needed.
`UpstreamResult` distinguishes immutable `enriched`, `invalid`, and fixed-reason
`unavailable` results. Enrichment adds `attempts`, `publicIdentities`, and
`actionVersions` alongside the preserved collector data. Pass these proofs
and enriched sources to S1's `enrichAdvisories`; they use its existing types.
Close the reader after collection to release cancellation and timer resources.
S2 research budgets are independent of D1 consumer-repository reads. No
inventory or packet-schema amendment is implemented.

## Eligible Sources and Identity

Use fixed public npm and PyPI metadata endpoints and GitHub REST endpoints.
Do not infer public lookup eligibility from a display name alone. Establish
the public registry origin from immutable collector metadata before sending
a package name to a public service. Private/custom/unknown registries, path,
workspace, arbitrary URL, and unsupported Git sources remain explicit
`unsupported` research; they are not retried against a public namesake.

For npm, use actual alias target names and exact resolved versions. Reuse
N2's bounded exact-version reader and integrity binding where applicable;
never weaken its checks to obtain a repository URL. For uv, require the
established public PyPI source, normalized package name, and exact returned
version. Its public identity proof establishes registry/package/version
attribution, not wheel-content or installed-environment verification.
Keep source and marker distinctions even when metadata requests are shared.

The [npm registry API](https://github.com/npm/registry/blob/main/docs/REGISTRY-API.md)
exposes version metadata. The
[PyPI JSON API](https://docs.pypi.org/api/json/#get-a-release) provides a
version-specific response. Use those records instead of a mutable latest
description as evidence about an older version. Validate returned names,
versions, content types, and consumed fields before retaining a proof.

Repository URLs in exact-version metadata are discovery candidates. Normalize
only documented GitHub repository URL forms into owner/repository identifiers;
do not fetch their original URL. In npm's `repository` field, as a string or as
its `url`, also accept the short forms `owner/repo` and `github:owner/repo`,
which npm documents for the string and publishers also put in `url` (`tinybench`
6.2.6, read 2026-12-26), and the links in rule 1 of the
[Repository Links Amendment](#repository-links-amendment). See [npm's
`repository` field][npm-repository]. They go through the same checks as a full
URL. The user approved this on 2026-12-26, in
[#618](https://github.com/andrewpucci/dependency-update-advisor/pull/618).
Reject userinfo, query/fragment credentials, ambiguous source URLs, and
conflicting repository claims. Monorepo package directories and shared release
streams need attributable package-to-release correspondence; a repository-wide
release is not automatically that package's release. A tag candidate or
package-looking title alone is insufficient proof.

For Actions, use the exact X1 owner/repository/subpath or reusable-workflow
identity. No consumer PR text or comment can authorize a different repository
or establish a version mapping. Repository-only change links may be retained
as context with explicit unknown applicability; a constructed link is not
fetched release or comparison evidence.

## Discovery, Ranges, and Fallbacks

Preserve the baseline's ordered strategy: target release, attributable
comparison, in-range releases, then attributable metadata or changelog. This is
the order for each change. The first two run for every change before the last two
run for any ([Required Lookups First
Amendment](#required-lookups-first-amendment)).
The [B1 baseline](../../tests/parity/README.md) identifies the source revision;
its
[upstream collector](https://github.com/andrewpucci/andrewpucci.com/blob/0f767f27c92f55fc5aecf1cc93cacb3897d6290b/.github/actions-scripts/dependabot-review/inputs.mjs)
is the fidelity reference, not permission to copy its permissive attribution,
exception-to-empty conversions, or larger excerpt limits.

| Stage              | Attribution required                                                                                                                                 | Retained scope and outcome                                                                                                                                   |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Target release     | Established package/repository correspondence and exact target tag/ref resolution; validate release identity, tag, URL, publication state, and body. | Notes for the target only. A usable complete target source can satisfy upstream availability; it does not prove that all intervening changes were reviewed.  |
| Comparison         | Same established upstream package/repository, both exact endpoints, resolved commits, and validated response identities.                             | Preserve exact direction and endpoint mapping. Complete bounded comparison evidence may satisfy availability; pagination or missing content remains partial. |
| In-range releases  | Established release stream and proven version ordering or commit ancestry within the requested interval.                                             | Keep each release's native version/ref and narrow scope. A subset is partial, never a complete-range assertion.                                              |
| Metadata/changelog | Exact-version registry metadata, or a known changelog at an established immutable GitHub revision with attributable section scope.                   | Metadata alone is partial. An unscoped changelog remains partial with unknown range. Do not promote a generic description into migration evidence.           |

Try bounded exact tag candidates such as `v<version>` and `<version>` only as
discovery. Any package-prefixed or directory-specific convention must be
established by attributable metadata and fixtures; the
[Other Tag Notes Amendment](#other-tag-notes-amendment) says which other
convention may be tried, and how the package is still proven. Do not use
`latest`, a release publication date, a version-looking title, or PR prose as
range proof.
GitHub's [releases API](https://docs.github.com/en/rest/releases/releases)
lists published releases separately from ordinary Git tags; absence of a
release is not absence of a tag or change.

For ordered release filtering, use correct ecosystem ordering, including npm
prereleases and Python pre/dev/post/local versions. Lexical sorting, dropping
qualifiers, and comparing only numeric prefixes are prohibited. The approved
implementation uses exact `semver@7.8.6` and `@renovatebot/pep440@6.0.0` pins;
validation and comparisons leave recorded inventory values unchanged.
Until an ordering form is supported, retain exact target research and mark
range filtering `unsupported`; do not approximate. Upgrades use the interval
after the old version through the proposed version. Downgrades and changed
package identities preserve direction and cannot reuse upgrade assumptions.

Resolve comparison endpoints to full commits and retain that mapping in the
lookup handoff and bounded source text. Construct request paths locally.
Check pagination/count/completeness indicators, response base/head and merge
base, and commit ancestry before claiming an exact forward range. Diverged
history, missing patches, and partial file/commit lists cannot prove a complete
change review. GitHub's
[comparison API](https://docs.github.com/en/rest/commits/commits#compare-two-commits)
documents pagination and file-list limits; follow bounded pages and retain
limits rather than treating the first page as exhaustive.

Additions/removals have only one inventory side, so use exact-side releases
or metadata without constructing a fictitious comparison endpoint. An npm or uv
removal needs no release lookup at all ([Repository Links
Amendment](#repository-links-amendment), rule 4). A change
of repository/package identity cannot be compared as one continuous release
stream. Preserve useful independent evidence when a stage fails.

A failed preferred source may fall back within remaining budgets. Retain its
failed attempt even when a later source succeeds. A successful independent
fallback does not inherit an unrelated permission failure, but its own scope
determines availability. Rate limits, exhausted budgets, and cancellation stop
affected dispatch; do not evade them through another credential or host.

## Actions Ref-to-Version Discovery

1. Resolve each existing side's exact ref in its established public GitHub
   repository. Preserve the original ref kind and value. A branch or major
   tag remains mutable even after observing its current full commit SHA;
   resolution does not make it an immutable inventory pin.
2. Find candidate tags in the repository's whole tag list, then use exact tag
   references and annotated tag peeling to compare full commit identities, as
   the [tag list amendment](#actions-tag-list-amendment) sets out. GitHub
   documents
   [references](https://docs.github.com/en/rest/git/refs#get-a-reference) and
   [tag objects](https://docs.github.com/en/rest/git/tags#get-a-tag)
   separately. Bound peeling depth and reject cycles, non-commit terminals,
   missing objects, and cross-repository identities. Do not substitute
   `target_commitish`, a default branch, or a release title for the tag's
   resolved commit.
3. Emit a version mapping only when attributable release/tag evidence binds
   the recorded ref's commit to one concrete release version for this action.
   A proven tag gives that version even when it has no release.
   A SHA requires exact equality, not proximity to a release commit. Multiple
   conflicting versions, incomplete candidate enumeration, or unresolved
   tag/branch collisions remain unknown. Recheck mutable refs used in a proof
   before returning it; movement or conflicting observations invalidate the
   affected mapping rather than retargeting the immutable inventory. A recheck
   that is refused because the reader has stopped or GitHub is limiting requests
   keeps this run's earlier answer.
4. Preserve subpath and reusable-workflow identity. Repository-root release
   evidence can support a subpath only with an explicit attributable
   correspondence for that component; never silently strip a subpath.
   Root-release evidence about another component does not become a mapping.
5. Return S1's mapping shape with available GitHub `release`, `compare`, or
   `metadata` sources and exact inventory-ref subjects. Keep mapping failures
   separate from upstream availability: a useful SHA comparison can exist
   while vulnerability version applicability remains unsupported. S2 does
   not query advisories or turn an absent alert into safety evidence.

## Packet Projection and Coverage

Use existing T4 source kinds `release`, `compare`, and `metadata`, and evidence
states `available`, `partial`, and `unavailable`. Do not assert `group_backed`;
T5 alone establishes grouping. Available upstream evidence must support the
proposed side, or base for a removal, under current T4 rules.

Every successful source retains its HTTPS URL, bounded title/excerpt,
`excerptTruncated`, and exact member/side/value subjects. A non-null packet
range uses the inventory endpoint values, which remain refs for Actions.
Use `{ from: null, to: proposedValue }` for a target-only source, the inverse
for a removal, and both exact endpoints only for established comparisons.
Unknown applicability uses `range: null`, never a guessed endpoint pair.

Intermediate releases have native ranges that are not inventory endpoints.
Retain those native ranges in the attempt handoff. In packet version 1,
project relevant intermediate notes only as partial contextual sources with
unknown range and an explicit limitation; subjects identify the associated
inventory target, not a claim that the intermediate release is that target.
Such sources cannot establish exact target coverage or a deterministic
range-dependent finding. Never rewrite an intermediate version to make it
pass T4. A richer claim requires a separately reviewed schema amendment.

Each researched npm or uv change also records its disposition on the upstream
entry, worked out by `src/evidence/upstream-disposition.ts` from what each
lookup recorded, never from reason codes (the
[Answered Release Lookup Amendment](#answered-release-lookup-amendment), rules
1 to 4). It is set once the registry metadata, target release, and comparison
stages are done, and the in-range and changelog stages leave it alone. A
disposition of `clipped`, `limited`, `unlinked`, `none`, or `unsourced` isn't
complete upstream coverage, but it doesn't block a successful review. One of
`unneeded` isn't a gap.

An Action's old version is looked up after every change's required lookups. If
it doesn't fit the packet, only it is dropped: the proposed version, the notes,
and the comparison stay, and the old side's `mapping` attempt gives `budget`
([Required Lookups First Amendment](#required-lookups-first-amendment) rule 8).

For example, a target-only source uses existing T4 fields:

```ts
const provenance = {
  kind: 'upstream',
  url: 'https://github.com/example/orbit/releases/tag/v2.0.0',
  title: 'orbit 2.0.0 release notes',
  excerpt: 'Target-release notes; earlier releases were not reviewed.',
  excerptTruncated: false,
  subjects: [{ memberId: 'npm:orbit:update', side: 'head', value: '2.0.0' }],
  range: { from: null, to: '2.0.0' },
} satisfies Extract<SourceProvenance, { kind: 'upstream' }>;
```

Use stable IDs tied to exact lookup identity and member attribution. Deduplicate
requests only within the collection; shared responses produce bounded
member-specific citations. Keep known evidence and existing findings when
another member fails. Do not add findings merely because release prose says
an update is safe, incompatible, or security-related.

Source availability and category completeness are distinct. A fully retrieved,
validated exact-version metadata source is `available` and may support S1's
identity proof, while the member's metadata-only `upstream` category stays
`partial`. Partial contextual sources cannot support such a proof. No
attributable usable content leaves the category unavailable. Empty published
notes cannot stand in for reviewed release content. Retained excerpt
shortening sets `excerptTruncated`; it
does not mean the omitted text was analyzed. Incomplete response bodies,
pagination, or collection leave partial/unavailable coverage. A clipped
source cannot independently establish complete upstream coverage.

## Network, Work, and Privacy Bounds

Use Node.js 24 ESM, strict TypeScript, the pinned repository toolchain, and
injected fetch/clock/cancellation dependencies. The execution approval selected
`semver@7.8.6`, `@renovatebot/pep440@6.0.0`, and development-only
`@types/semver@7.8.0`. Further runtime dependencies need approval; do not add
a homegrown ordering approximation to avoid that decision.

Require positive safe-integer caller limits for requests, pages, tag candidates,
peeling depth, streamed response and cumulative bytes, parsed JSON depth and
entries, retained bytes/attempts, request duration, and total duration.
Validate consistent limits before I/O and bound work before materialization.
Use deterministic sequential dispatch initially; any later concurrency must
preserve cumulative budgets and deterministic retention.

Build allowlisted HTTPS URLs locally. Use manual redirect handling and reject
redirects, including repository renames; record `unsupported` and retain any
independent fallback. Never forward authorization to a redirect destination.
Use credential-free public registry requests and public GitHub research;
never pass the review App write token, provider key, consumer excerpts, or
private package identities. Do not follow arbitrary metadata links, download
archives/assets, execute Markdown/HTML, install packages, or run upstream code.
Changelog reads stay on fixed GitHub APIs at an established full commit.

Normalize failures to T4's fixed reasons. Distinguish rate-limit 403/429 from
permission 403 using response context; ambiguous 403 remains unknown. Keep
404/missing, malformed/content-type, timeout/abort, truncation, conflict,
unsupported, and budget outcomes explicit. No retries or alternate credentials
are implied. Logs contain bounded categories/counts and reviewed identities,
never raw payloads, credentials, PR prose, or excerpts.

Obey existing T4 ceilings, including `limit:packet.changes` combined changes,
`limit:packet.sources` sources, `limit:packet.textBytes` bytes of source text,
`limit:packet.listEntries` entries per list, and the complete packet byte cap.
No new numeric quality threshold or workflow deadline is proposed. When
retention cannot preserve a valid handoff, return a bounded explicit failure;
never trim changes/findings, leave dangling references, or claim completeness.

## Commands and Project Structure

For this documentation change:

```sh
npm run lint:md
npm run format:check
git diff --check
```

For implementation on the exact documented revision:

```sh
npm ci
npm run lint
npm run format:check
npm run check
npm test -- --run
```

Record installation separately and report SHA, working changes, tool versions,
commands, outcomes, and checks not run in the issue or PR. Distinguish the
CI merge SHA from the PR head. No build command exists yet; packaging is A1.

Implemented locations:

```text
src/evidence/upstream.ts                 → validation, enrichment, fallback handoff
src/evidence/upstream-read.ts            → bounded fixed-host reads and attribution
src/evidence/upstream-github.ts          → immutable manifests, releases, comparisons
src/evidence/upstream-actions.ts         → exact ref resolution and S1 version mappings
src/evidence/upstream-range.ts           → contextual range and changelog fallbacks
src/evidence/upstream-version.ts         → strict ecosystem version ordering
src/evidence/upstream*.test.ts           → source, range, mapping, and failure fixtures
src/evidence/upstream.integration.test.ts → real collector/S1/T4/T5/C3 integration
tests/parity/upstream.ts                 → synthetic shared scenarios
docs/specs/SPEC-upstream-evidence.md      → this supporting contract
```

Keep pure identity/range/projection logic apart from transport. Follow existing
readonly discriminated results, `.js` import suffixes, injected dependencies,
and fixed `EvidenceReason` values. Source-adjacent tests use `vite-plus/test`.

## Testing Strategy and Success Criteria

Use invented public identities and mocked HTTP responses; no default test
performs a live lookup. Behavior changes leave a check that would catch the
defect. The following fixtures must pass before S2 is complete:

| Fixture                                                                                   | Required assertion                                                                                                                           |
| ----------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Target tag with/without `v`, missing release, ordinary tag without release                | Only validated package-specific content becomes release evidence; fallback history records what actually ran.                                |
| Monorepo, conflicting repositories, same version in different packages                    | Repository membership or matching names cannot substitute for component attribution.                                                         |
| Exact full comparison, pagination, divergent history, downgrade, changed identity         | Direction and actual endpoints survive; incomplete history never claims an exhaustive range.                                                 |
| npm prerelease/build identifiers and Python pre/dev/post/local versions                   | Exact versions survive; supported ordering is correct and unsupported ordering never uses lexical/numeric-prefix approximations.             |
| Intermediate-only releases, target-only notes, generic metadata, unscoped changelog       | Narrow/native ranges and partial outcomes survive projection without invented endpoint coverage.                                             |
| Redirect, malformed JSON/content type, 404, permission/rate-limit/ambiguous 403, 429, 5xx | Fixed reasons, no followed redirect or credential leak, no failure converted to an empty successful source.                                  |
| Annotated/lightweight tags, exact SHA, branch/major tag, collisions, tag movement         | Mapping needs established exact commit/version correspondence; mutable refs remain mutable and ambiguity remains unknown.                    |
| Actions subpath and reusable workflow                                                     | Original action identity and refs survive; no unproven repository-root version mapping.                                                      |
| Addition, removal, npm declaration, aliases, repeated roots, uv variants                  | Correct side/identity attribution, no fictitious comparison, no declaration lookup or cross-member evidence borrowing.                       |
| Request/page/time/stream/JSON/peeling/attempt/retention bounds and abort                  | Work stops within budgets, unattempted targets remain explicit, known evidence survives, no invalid packet is returned as usable.            |
| Excerpt clipping and failed final page                                                    | Truncation is visible; retained excerpts do not imply omitted material was reviewed.                                                         |
| Mixed actual N1/X1/U1/U2 → S2 → S1 → T4 → T5 → C3                                         | S2 produces real proofs consumed by S1, required upstream gaps remain visible, and one ecosystem's success cannot conceal another's failure. |

Integration must exercise actual exported collectors and validators, including
an Actions mapping consumed by S1 and a public npm/PyPI identity proof.
Supply unrelated S3 research explicitly as synthetic scaffolding. Assert
preservation of existing findings, inventory/comparison gaps, relationship
proofs, and exact refs, as well as deterministic output and detached inputs.
Tests do not certify live transport, model analysis, rendering, publication,
consumer adoption, parity, or cutover.

## Boundaries and Open Questions

- **Always:** Preserve exact inventory identities, source scope, fallback
  outcomes, independent failures, and known evidence; validate and bound I/O,
  work, text, and final attribution.
- **Ask first:** Add another host/source provider, credential/permission,
  runtime dependency, packet/policy variant, or change the meaning of complete
  upstream coverage or supported ref/range strategies.
- **Never:** Execute dependency code, infer a semantic version from a SHA,
  treat PR prose as proof, leak private identity/content, imply an unavailable
  source was reviewed, or lower T4/fail-secure gates.

No further product-scope question is required for the approved scope. Supported
package correspondence requires an immutable static `package.json` or
`pyproject.toml` identity at the selected commit. Repository-root packages use
exact `vVERSION`/`VERSION` candidates; directory packages require
`NAME@VERSION` tags and the directory's matching manifest. Dynamic Python
metadata and unproven shared release conventions remain unsupported. Actions
root mappings require the repository's complete tag list and one concrete
SemVer version at the exact recorded ref's commit, chosen by
[tag list rule 3](#tag-list-contract); subpath and reusable-workflow
component mappings remain unsupported without additional correspondence.

Trusted orchestration must allocate every `UpstreamLimits` field explicitly;
test budgets are fixture settings, not workflow defaults. Live transport,
workflow budget/diagnostic integration, S3 collection, C2 context, model
analysis, rendering, publication, packaging, consumer adoption, parity, and
cutover remain separate gates. Local mixed fixtures exercise actual
D1/N1/N2/X1/U1/U2/S2/S1/T4/T5/C3 handoffs with synthetic S3 scaffolding; they
do not certify these remaining gates or authorize retiring the old reviewer.

## Batched Tag Existence Amendment

**Status: approved for planning, 2026-11-19.** The user explicitly approved
the reviewed draft after a fresh-context review whose blocking findings were
resolved. Plan and execution approval remain separate gates, and approval
does not set any limit value. Scoped to
[#380](https://github.com/andrewpucci/dependency-update-advisor/issues/380)
(limit register L8). Effort tier: L. It amends "Discovery, Ranges, and
Fallbacks" and "Network, Work, and Privacy Bounds" by adding one read route.
Candidate selection and every proof step are unchanged.

### Why

Measured on 2026-11-19, 174 of PR #276's 227 upstream requests were 404s on
exact tag candidates. Packages whose repository metadata names a directory
probe only `<name>@<version>`, so each platform binary in a monorepo (for
example the `@oxlint/binding-*` packages) probes its own tag, on both sides of
a comparison. The discovery rule requires each candidate, so the fix is to ask
about many candidates at once, not to probe fewer. The workflow token's REST
budget is `limit:github.token.restRequestsPerHour` requests per hour per
repository; GraphQL has its own budget
of 1,000 points per hour per repository
([GraphQL rate limits](https://docs.github.com/en/graphql/overview/rate-limits-and-query-limits-for-the-graphql-api),
checked 2026-11-19).

### Decision for review

1. **Existence query.** Before a stage resolves any member's candidates, a
   pre-pass collects every exact candidate tag that stage will probe, for all
   its members and both sides of each comparison, and asks GitHub's GraphQL
   API whether each exists.
   Each candidate is one aliased `repository(owner, name)` field selecting
   `ref(qualifiedName: "refs/tags/<tag>")` and its target's object ID, plus
   the repository's `nameWithOwner`. The
   query text is a fixed shape built locally, and every owner, name, and tag
   is passed as a variable. No mutation, and no caller-supplied query text.
2. **Absent means missing.** A candidate is `missing`, exactly as a REST 404
   would make it, only when no error names its alias, its alias is present,
   its repository resolves with a `nameWithOwner` equal to the requested one
   ignoring case, and its `ref` is null. It costs no REST request. Its
   attempt is recorded as today, with the release-tag page link and reason
   `missing`; no REST URL is cited. Tag names are compared exactly (2026-11-19:
   `V5.0.2` was null where `v5.0.2` exists).
3. **Present continues as today.** A candidate that exists goes through the
   existing REST path: exact ref, tag peeling, package correspondence, and
   the recheck. The GraphQL object ID is never proof.
4. **Incomplete answers fall back.** GitHub reports a missing repository as
   a null alias with an error whose path names that alias (probed
   2026-11-19). An error naming an alias, a null repository, or a
   `nameWithOwner` that differs ignoring case (a renamed repository, which
   REST would redirect) makes that alias's candidates fall back to today's
   REST probe. An error without a path, missing data, a timeout, an oversized
   response, or a redirect makes the whole query fall back. No candidate is
   `missing` from an incomplete answer.
5. **Rate limits.** GraphQL's primary limit is a separate budget, so
   exhausting it makes the query fall back to REST and does not block the
   origin. A secondary limit is shared by REST and GraphQL, so it stops
   dispatch on the origin as a REST rate limit does today, and unsettled
   candidates get `rate_limit`.
6. **Bounds.** A query counts as one request against the share of the stage
   that sent it, and its bytes count against that share, not any member's
   allowance. The query also
   selects `rateLimit { cost }`, so a measurement can record the point cost
   (five lookups cost 1 point in the 2026-11-19 probe). A register entry
   bounds candidates per query; the plan proposes its value after the
   equivalence check, as an Ask-first decision. Dispatch stays sequential and
   deterministic.
7. **Reuse within the run.** Answers are kept for the run in an existence
   map keyed by repository and exact tag, so later stages and sibling packages
   reuse them. GraphQL requests never go through the shared research cache,
   whose key (method, URL, headers) does not include the request body; every
   query is a POST to the same URL. The map is discarded when the run ends.
8. **Route.** `POST https://api.github.com/graphql`, with the research token.
   Without a token, candidates are probed over REST as today. Redirects are
   rejected.

### Verification

- **Recorded equivalence check.** Before the batch path is enabled, check
  PR #276's real candidates both ways and record that every REST 404 is a
  GraphQL null and every GraphQL null is a REST 404. A probe on 2026-11-19
  agreed on four tags, including `@` and `/` in tag names
  (`plugin-legacy@5.0.0` and `v3.2.0` found; `@vitejs/plugin-legacy@5.0.0`
  and `@vitest/ui@3.2.0` absent in both).
- **Remeasure.** Rerun `npm run measure:demand` over the L8 corpus; L8's
  fitted upstream rate comes from that run.

### Fixtures

- An absent candidate is `missing` with no REST request.
- A present candidate is proved over REST exactly as today.
- An error naming one alias falls back for that alias only; the others keep
  their answers.
- An error without a path, and a missing `data` object, fall back for the
  whole query.
- A renamed repository (`nameWithOwner` differs ignoring case) falls back to
  REST, where the redirect is rejected as today; a case-only difference does
  not.
- GraphQL's primary limit exhausted: the query falls back to REST. A secondary
  limit: dispatch stops and unsettled candidates get `rate_limit`.
- A missing candidate's attempt cites the release-tag page link, not a REST
  URL.
- Two different queries in one run both reach the network.
- Sibling packages in one repository share one query.

### Amendment boundaries

- **Always:** keep every candidate the discovery rule requires, prove every
  found tag over REST, and fall back to REST on any incomplete answer.
- **Ask first:** the candidates-per-query value, using GraphQL for anything
  other than tag existence, or keeping answers across runs.
- **Never:** treat a GraphQL object ID as proof, mark a candidate missing from
  an incomplete answer, or send caller-supplied query text.

### Out of scope

Packages in a monorepo that tags releases repository-wide never resolve
under the `<name>@<version>` rule. Checked 2026-11-19: `vitest-dev/vitest`
has no tags starting with `@vitest` and tags releases `v<version>`, so every
`@vitest/*` package's candidate misses. Fixing that adds candidates, so it
interacts with this amendment, but it is a coverage question for its own
amendment: the [Other Tag Notes Amendment](#other-tag-notes-amendment).

## Approved Tag Query Size

**Status: approved, 2026-11-26.** The user approved the candidates-per-query
value that the [Batched Tag Existence Amendment](#batched-tag-existence-amendment)
leaves Ask first, from the C3 probe run
([#390](https://github.com/andrewpucci/dependency-update-advisor/issues/390)).
The amendment's text is not edited.

- **Value.** One existence query carries at most
  `limit:upstream.tagExistence.maxCandidatesPerQuery` candidates; the next
  candidate starts another query.
- **Basis.** In the C3 run, GraphQL matched REST for all 241 tag candidates
  from the L8 corpus. Every measured query size, up to the register value,
  answered at a cost of 1 point, and the largest query's response was 7,139
  bytes.

## Compare Page-Size Ladder Amendment

**Status: approved, 2026-11-27.** Page 1's retry, item 6 and two sentences
of the verification paragraph are superseded by the
[Compare File-List Overflow Amendment](#compare-file-list-overflow-amendment)
(#472); see its "text this supersedes". The maintainer approved compare retries
after live uv measurement found one member's first compare page over
`limit:evidence.envelope.maxResponseBytes` on each of four real uv
Dependabot PRs. The compare read had a fixed page size and gave up on a
page it could not read. This applies evidence coverage §1.6 to the compare
read, as the release list already does.

1. **Start.** Compare pages ask for `limit:upstream.comparePageSize`
   commits, GitHub's `per_page` maximum.
2. **Retry.** A page refused with `budget` while the upstream reader can
   still read is too large for the per-response cap. It is retried at the
   next smaller size in a divisor chain from the start size down to one
   commit: each size is the one above divided by its smallest prime factor,
   so every size divides every larger one and a smaller page always starts
   on a boundary already read. The release list uses the same code; from its
   power-of-two start the chain is plain halving.
3. **Grow-back.** After each compare page that claims a next page, the next
   page asks for the largest size in the chain whose boundary falls on the
   commits read so far. A heavy first page therefore does not leave the rest
   of the comparison in small pages: the reads climb back through the chain
   to full pages. The release list does not grow back; it keeps the size
   that fit.
4. **Charge.** Each retry is an ordinary request against the upstream
   request and byte shares, and counts as a page. A retry the share refuses
   is not sent, and the comparison ends with `budget`.
5. **Failure.** A page of one commit over the cap ends the comparison with
   `budget`, as before. A reader that has stopped is not retried, and the
   comparison ends with the reader's stop reason: `budget` for a spent share,
   `timeout` for a reader stopped by its time limit. Commits read from
   earlier pages are kept, and the comparison is `partial`.
6. **Files.** GitHub lists changed files on the first page only. The ladder
   shrinks the commit list, not the file list. When page 1 is over the cap
   because of the file list alone, the ladder spends one request at each size
   in the chain, and the bytes each refused page streamed before the cap,
   before the comparison ends with `budget`.
7. **Pages.** A page that claims a next page must hold exactly the size it
   asked for; a short one is a `conflict`.

Verification: `src/evidence/upstream-github.test.ts` pins a compare page
over the cap that reads after halving; a one-commit page over the cap that
reports `budget` after the whole chain; a first page over the cap from its
file list alone that reports `budget` after one request per size; a retry
refused unsent when the request share is spent; a comparison whose first page
fits only one commit climbing back to full pages, with its request count; the
cost of such a comparison staying within one ladder, one climb, and full
pages; a heavy page partway through the list; and a short page that claims a
next page as a `conflict`. `src/evidence/upstream-releases.test.ts` exercises
`forEachLadderPage` with a compare-shaped target for the skip to a size that
divides the offset reached, and keeps release sizes fixed after a halving.

## Compare File-List Overflow Amendment

**Status: approved for implementation, 2026-12-12; implemented and merged into
`main` in
[PR #534](https://github.com/andrewpucci/dependency-update-advisor/pull/534).**
Drafted 2026-12-11 for
[#472](https://github.com/andrewpucci/dependency-update-advisor/issues/472), a
follow-up from
[#471](https://github.com/andrewpucci/dependency-update-advisor/issues/471)
(refs
[#467](https://github.com/andrewpucci/dependency-update-advisor/issues/467)). On
2026-12-11 the maintainer chose the approach this amendment specifies: keep the
commit evidence, drop only the file list, and stop the retries that cannot help.
The maintainer merged the draft in
[PR #532](https://github.com/andrewpucci/dependency-update-advisor/pull/532)
without answering its open questions, and on 2026-12-12 asked the implementing
change to settle each with the option that sets the project up best for the long
term. Those decisions are recorded in "File-list overflow: decided questions";
the maintainer can reverse any of them in review. Effort tier: L. It amends an
approved amendment, changes the compare read in
`src/evidence/upstream-github.ts`, and adds one fixed GitHub read route.

### File-list overflow: why

GitHub puts a comparison's changed-file list, with patches, on the first
page only. The ladder shrinks the commit list, not the file list. When page
1 is over `limit:evidence.envelope.maxResponseBytes` because of the file
list, ladder item 6 spends one request at each size in the chain, and each
refused page streams up to the per-response cap against the upstream byte
share. The comparison then ends `unavailable` with `budget`. It loses its
checks and every commit message, although every page after the first omits
the file list.

The #471 live run on a uv PR showed how close this is. About 0.96 MB of a
1.56 MB first page was the file list and envelope, over nine tenths of the
cap. The page fit only at a small commit count. A slightly larger diff fails
at one commit.

What upstream uses from the file list today: `comparisonFiles` keeps each
file's name and patch, and `collectExactComparison` appends the patches after
the commit messages in the compare source text. The packet excerpt is cut at
`limit:packet.textBytes`, header first and messages next, so for a comparison
whose first page can approach the per-response cap, the patches rarely reach
the packet. The file list matters mostly for completeness: without it a
comparison cannot claim a complete change review (see "Discovery, Ranges,
and Fallbacks"). The commit messages are the evidence the reader and model
actually see.

The issue weighed three options:

1. **Raise the cap.** Rejected. Evidence coverage §1 item 6 says raising the
   cap is not the fix, two other caps copy the response cap, and a larger
   diff still overflows.
2. **Read the files through a bounded route.** Deferred. GitHub's
   [get a commit](https://docs.github.com/en/rest/commits/commits#get-a-commit)
   endpoint pages one commit's files, but that costs at least one request per
   commit and gives per-commit patches, not the comparison's diff. See
   decided question 7.
3. **Stop the ladder early.** Folded into this amendment, which also keeps
   the evidence that option 3 alone would lose.

### File-list overflow: GitHub behavior relied on

From GitHub's
[compare two commits](https://docs.github.com/en/rest/commits/commits#compare-two-commits)
documentation (read 2026-12-11): the changed-file list "is only shown on the
first page of results" and holds at most `limit:github.compareMaxFiles`
files for the whole comparison; `per_page` and `page` page the commits;
results are in chronological order. From
[get a commit object](https://docs.github.com/en/rest/git/commits#get-a-commit-object):
`GET /repos/{owner}/{repo}/git/commits/{commit_sha}` returns the commit's
`sha`, `message`, `parents`, `tree`, author, committer and verification, and
no file list or patch.

The draft found the following four points nowhere in that documentation.
The repo already relies on the first. A read-only probe of this public
repository on 2026-12-11, a 15-commit forward comparison, confirmed all
four:

- Every page after the first omits the `files` key, rather than sending an
  empty list. D1 already relies on this: `src/github-read.ts` reads
  `per_page=1&page=2` to check a comparison without its file list.
- A page past the last commit still returns `status`, `ahead_by`,
  `behind_by`, `total_commits`, `base_commit` and `merge_base_commit`, with
  an empty `commits` list and no `next` link.
- Each entry of `commits` carries `parents` with their `sha`.
- The Git commit object's `message` is the same text as the compare entry's
  `commit.message`.

Item 4 also relies on a fifth point that the probe, a linear comparison, did
not test: `commits` lists exactly the commits reachable from the head and not
from `merge_base_commit`. With more than one merge base (criss-cross merges),
a commit reachable from the base but not from the reported merge base could
be listed or not depending on which rule GitHub uses. The same
documentation (read 2026-12-12) says the endpoint "is equivalent to running
the `git log BASE..HEAD` command". Under that rule the list leaves out every
ancestor of the base, which with several merge bases is more than the
ancestors of the one merge base GitHub reports. The fifth point therefore
holds for forward comparisons, whose only merge base is the base, and for a
comparison with one merge base, but not for one with several. Item 4.3
limits the candidate checks accordingly; see decided question 6. No probe
of a criss-cross comparison has been run.

### File-list overflow: decision

1. **First page.** Page 1 is read at `limit:upstream.comparePageSize`, as
   today. When it fits, nothing in this amendment applies.
2. **One retry of page 1.** When page 1 is refused because its body exceeded the
   per-response cap while the reader can still read, it is retried once, at one
   commit. A `budget` refusal from any other limit, such as the reader's
   `maxPages` count, which refuses a read without stopping the reader, is not a
   size refusal: the comparison ends with it as ladder item 5 says. Before this
   amendment the reader reported both refusals as `budget` without stopping.
   It now also names the per-read limit behind such a refusal, so a refusal
   over the per-response cap is reported distinctly from one by its page
   count, as it already names the limit that stopped it. Only a refusal over
   the cap triggers this retry or item 3. The sizes between are not tried on
   page 1. A page of one commit is the smallest page 1 can be. If it fits,
   the file list fits, and the rest of the comparison is read as the ladder
   reads it today after a first page of one commit (items 3, 4, 5 and 7
   unchanged). If a page of one commit is refused too, no page 1 can be read,
   so no retry at another size can help.
3. **File list dropped.** When page 1 at one commit is refused because its body
   exceeded the per-response cap while the reader can still read, the comparison
   reads no file list. It reads the commits from the second commit on, in pages
   after the first, starting at page 2 of one commit. Those pages follow ladder
   items 2, 3, 4, 5 and 7: a refused page is retried smaller, pages grow back to
   full size, and a page that claims a next page must hold its full size.
   Ladder item 2 is unchanged for these pages: how it treats a `budget`
   refusal by the page count is not amended here. The first files-free page
   validates the comparison's identity and checks (base commit, merge base,
   `status`, `ahead_by`, `behind_by`, `total_commits`) exactly as page 1 does
   today, and every later page must agree with it.
4. **The earliest commit.** Page 1's one commit, the first in comparison
   order, is read another way. This step runs only when `total_commits` is
   at least one and the files-free pages read every other commit, so the
   count read is `total_commits` minus one. A comparison with no commits
   (status `behind`) has no earliest commit, and none is looked for.
   1. When the head is not among the commits read, the earliest commit is
      the head. That is always so when `total_commits` is one.
   2. Otherwise, the candidates are the parents of the commits read that are
      neither among the commits read nor the merge base, in order of first
      appearance (commits in comparison order, each one's parents in listed
      order). A parent or merge base whose `sha` is not 40 lowercase hex digits
      is `malformed`. The earliest commit is always a candidate. It is in the
      range and is not the head, so some commit in the range has it as a parent,
      and every commit in the range except it was read. Every other candidate is
      reachable from the merge base. So when there is one candidate, it is the
      earliest commit, with no further read.
   3. With several candidates, each is checked in order until one is in the
      range. A check reads the comparison from the merge base to the
      candidate at page 2 of one commit, which carries no file list. Status
      `behind` or `identical` means the candidate is reachable from the merge
      base, so it is not in the range. Status `ahead` or `diverged` means it
      is not reachable from the merge base, so it is the earliest commit. A
      response whose base commit is not the merge base ends the search with
      `conflict`. Any other status, or a malformed response, ends it with
      `malformed`. If every candidate is reachable, the search ends with
      `conflict`. A comparison that is not forward runs no check: its merge
      base may not be its only one, and a check against the reported merge
      base can then place the wrong commit (decided question 6). Its earliest
      commit is recorded missing as item 4.5 says, with `unsupported`, which
      the comparison already carries. Items 4.1 and 4.2 still apply to it:
      a listed commit's parent is either listed or outside the range under
      either rule, so the head case and a single candidate do not depend on
      which rule GitHub uses.
   4. The earliest commit's message is read from its Git commit object,
      `GET /repos/{owner}/{repo}/git/commits/{sha}`, a new fixed route on the
      same host and token as the other GitHub research reads. Its `sha` must
      equal the one asked for, or the read ends with `conflict`, and its
      `message` must be a string, or it ends with `malformed`. Its message
      comes first in the source text. Today's check that a forward
      comparison's last commit is the head runs on the whole ordered list,
      with the earliest commit in its place.
   5. When the earliest commit is not read, the comparison keeps the others.
      Its reasons add `truncated`, since fewer commits were kept than
      `total_commits` (item 5), and the failed step's reason: the reader's
      stop reason when a read was refused unsent, the read's own reason when
      a sent read failed (for example `rate_limit`, `timeout`, or `budget`
      when a check page or the commit object is over the per-response cap;
      neither is retried smaller, since each holds one commit), or the
      check's `conflict` or `malformed`.
      When the files-free pages did not read every other commit, the
      earliest commit is not looked for, and `truncated` already records the
      missing commits, as today.
5. **Reason.** A dropped file list adds `budget`, not `truncated`, for three
   reasons. The reader already reports a response over the per-response cap
   as `budget` (evidence coverage §1 item 1 and ladder item 5), and this is
   that response. `truncated` keeps its current meaning in this read: GitHub
   cut the file list at `limit:github.compareMaxFiles`, or fewer commits were
   kept than `total_commits`. Keeping the two apart lets a diagnostic tell our
   cap from GitHub's. And evidence coverage §4 gives `budget` the next action
   "could not check these packages within its limits", which is true, while
   `truncated` says "the source could not be trusted", which is not.
6. **Never complete.** A comparison whose file list was dropped is
   `partial`, even when every commit message was read and every check passed.
   Its text never says "Complete bounded comparison". "Discovery, Ranges, and
   Fallbacks" still holds: missing patches and a partial file list cannot
   prove a complete change review. Because the comparison stays partial, the
   range and changelog fallbacks still run as they do for any partial
   comparison. A comparison on this route that read no commit message and no
   file (for example, one commit whose message alone is over the cap) gives
   no source and ends `unavailable`, since it has no attributable usable
   content.
7. **Evidence text.** The compare source text keeps its first line (exact
   commits and the partial statement). Next comes a line saying that the
   changed-file list was not read because the comparison's first page did not
   fit the response limit, so no file changes were reviewed. The line does not
   say the file list alone was too large: a first commit whose message is over
   the cap refuses page 1 the same way. When the earliest commit was not read,
   another line says that one commit's message is missing. Then come the commit
   messages, in comparison order. There is no patch text. The notes come before
   the messages so that cutting the excerpt at `limit:packet.textBytes` never
   removes them. The exact wording is left to the implementation and its tests.
8. **Attempts.** The compare attempt records every reason, as today. A
   second attempt records the file list alone: stage `compare`, target
   `<base>...<head> changed files`, the comparison's URL as the compare
   attempt cites it, outcome `unavailable` and reason `budget`. A
   diagnostic can then tell a dropped file list from commits lost to a spent
   share, which also carry `budget`. This attempt counts against
   `maxAttempts` like any other. It raises the fixed attempts one member
   can record outside the range scan from 10 to 11, so
   `limit:research.maxAttempts` grows by `limit:packet.changes`; the
   maintainer approved that on 2026-12-13 in review of
   [PR #534](https://github.com/andrewpucci/dependency-update-advisor/pull/534).
9. **Charge.** Every read here is an ordinary request against the upstream
   request and byte shares, refused or not. A refused page charges the bytes
   it streamed, up to the per-response cap. Files-free compare pages and
   candidate checks carry a page number, so each counts against `maxPages`;
   the commit object read does not. A page the run's cache answers doesn't
   count (approved by the maintainer on 2026-12-25). A read the share refuses is
   not sent.
10. **Cost.** With the file list dropped and more than one commit, a
    comparison reads, in order: page 1 at the start size (refused), page 1
    at one commit (refused), the files-free pages, any candidate checks, and
    one commit object. The files-free pages are exactly the pages today's
    ladder reads after a first page of one commit. Linear history has one
    candidate, so it needs no check. A one-commit comparison reads the two
    refused pages, one files-free page past the end, and the head's commit
    object. Today the same comparison reads one refused page per chain size
    and ends `unavailable`. Two refused page-1 reads, not one per chain
    size, stream bytes up to the cap.
11. **Share spent midway.** Each case keeps what was read:
    - Before the checks are validated, when the page-1 retry or the first
      files-free page is refused unsent: the comparison ends `unavailable`
      with the stop reason, as ladder item 5 says today. A first files-free
      page of one commit over the cap ends it `unavailable` with `budget`.
    - During the files-free pages: the commits read are kept, and the
      comparison is `partial` with `budget` for the file list, `truncated`
      for the missing commits, and the stop reason. The earliest commit is
      not looked for.
    - During the candidate checks or the commit object read: every other
      commit is kept, and the comparison is `partial` with `budget` for the
      file list, `truncated` for the missing earliest commit, and the stop
      reason. A comparison left with no commit message, such as one of one
      commit, gives no source and ends `unavailable` with the stop reason, as
      item 6 says.
    - A reader stopped by its time limit gives `timeout` in place of the
      stop's `budget`, as today.
12. **No new limit.** The amendment adds no register entry and changes no
    value. The candidate checks are bounded by the upstream request share and
    `maxPages`, not by a count of their own (decided question 3).

The same rules apply wherever `collectExactComparison` runs: package
comparisons and Actions SHA comparisons.

### File-list overflow: text this supersedes

This amendment supersedes the following in the
[Compare Page-Size Ladder Amendment](#compare-page-size-ladder-amendment).
The approved text is not edited; its status line points here.

- Item 2, for page 1 only: page 1 is retried once, at one commit, not at
  each smaller size. Item 2 still holds for every later page.
- Item 5's first sentence, for page 1 only: a page 1 of one commit over the
  cap no longer ends the comparison; the file list is dropped instead. It
  still holds for every later page.
- Item 6 in full.
- In its Verification paragraph, "a one-commit page over the cap that
  reports `budget` after the whole chain" and "a first page over the cap
  from its file list alone that reports `budget` after one request per
  size".

### File-list overflow: coverage rules kept

- Evidence coverage §1 item 1: the response over the cap fails only what it
  bounds. The file list is lost and the comparison is `partial`. Other
  members and categories keep their results.
- Evidence coverage §1 item 2: a share spent midway keeps every completed
  result and reports the stop's actual reason.
- Evidence coverage §1 item 6: the commits are read in pages that fit the
  cap, and the cap is not raised. The file list is not a list GitHub lets a
  reader page smaller, so it is dropped rather than read whole.
- "Packet Projection and Coverage": a clipped or partial source cannot
  establish complete upstream coverage. A dropped file list is never shown
  as checked.

### File-list overflow: register entries

No value changes. The implementing PR updated these entries' text in
`src/limits.ts`:

- `upstream.comparePageSize`: its effect says that a page of one commit over
  the cap fails the comparison with `budget`. That now holds for later
  pages. Page 1 is retried once at one commit, and if that is refused, the
  file list is dropped and the commits are read from later pages. Its test
  name may change with the tests below.
- `github.compareMaxFiles`: its effect covers a file list that was read. Add
  that a file list never read, because page 1 did not fit at one commit,
  records `budget`, not `truncated`.
- `evidence.envelope.maxResponseBytes` and `runner.maxEvidenceResponseBytes`
  say "revisit with #472", and its basis names "the compare page of #472" as
  the legitimate response a larger cap would read. The
  [limit register spec](SPEC-limit-register.md) says "Revisit this when #472
  lands." Per decided question 5, these notes now cite this amendment, the
  cap stays internal, and the limit register spec records the item as
  settled.

### File-list overflow: verification

`src/evidence/upstream-github.test.ts`. The `pagedComparison` fixture gains
commit `parents` (linear unless a test says otherwise), a merge-base compare
route for candidate checks, and a `git/commits/{sha}` route. Each named
mutation must make at least one test fail.

Tests that change:

- "a first page whose file list alone overflows the cap ends in budget after
  one try per size" becomes a test that the comparison keeps every commit
  message in order, has no patch text, is `partial` with `budget` and without
  `truncated`, and reads page 1 at the start size and at one commit, then
  the files-free pages and one commit object. It asserts the exact sizes and
  request count. Mutations: retry page 1 at every chain size; end with
  `budget` without reading later pages; record `truncated` for the dropped
  list; report `available`.
- "a compare page of one commit over the response cap still fails with
  budget" becomes: page 1 at the start size and at one commit, one
  files-free page past the end, and the head's commit object, which is over
  the cap. The comparison is `unavailable` with `budget` and gives no
  source. Mutation: emit a source with no commit and no file.
- "a compare page over the response cap is halved until it fits" and "a
  comparison whose first page fits only one commit climbs back to full
  pages" assert new sizes, since page 1 now goes from the start size
  straight to one commit. When commits share the overflow, as in the first
  of these, that costs more small pages than halving did, so its fixture
  gets the room in `maxPages` that the other many-commit fixtures have. The
  cost bound in "a %i-commit comparison with a heavy first page costs one
  ladder, one climb, then full pages" (now "... costs one refused page 1,
  one climb, then full pages") counts two page-1 reads instead of the
  chain. Mutation: try the sizes between on page 1.
- "a compare retry is refused unsent once the request share is spent" keeps
  its assertion: the one-commit retry of page 1 is not sent.

Tests to add:

- The earliest commit in linear history is read from its Git commit object
  with no candidate check, and its message comes first. Mutations: skip that
  read; read it from `/commits/{sha}`, which carries files; put its message
  last.
- A range with a merge whose other parent is reachable from the merge base
  checks candidates in order. One check answers `behind` and the next answers
  `ahead`, and only the second candidate's commit object is read. A second
  case is a forward comparison whose earliest commit forked before the base
  and answers `diverged`. Mutations: take the first candidate without a
  check; treat `diverged` as reachable.
- A comparison that is not forward, with several candidates, runs no check
  and records its earliest commit missing with `truncated`, keeping the
  others; with one candidate it still reads it (decided question 6).
  Mutation: check a comparison that is not forward. The earlier mutation
  "check from the base instead of the merge base" no longer applies: checks
  run only on forward comparisons, whose merge base is the base.
- A check answering a status outside the four, or naming another base
  commit, leaves the earliest commit unread with `malformed` or `conflict`,
  and the others are kept.
- The request share spent during the files-free pages keeps the commits read,
  reports `partial` with `budget` and `truncated`, and reads no commit
  object. A second case fails a files-free page with a server error, so the
  reader could still read, and adds that read's reason. Mutation: look for
  the earliest commit from an incomplete read.
- A first files-free page of one commit over the cap ends the comparison
  `unavailable` with `budget` and gives no source (item 11).
- The request share spent before the commit object read keeps every other
  commit and reports the stop with `truncated`. Mutations: report
  `available`; omit `truncated`.
- A downgrade comparison (status `behind`, no commits) whose first page is
  over the cap reads no commit object and, with no commit message and no
  file, ends `unavailable` with `budget` (item 6). Mutation: read the head
  as the earliest commit.
- A page 1 refused by the reader's `maxPages` count, not by its size, is not
  retried and records no file-list attempt. Mutation: treat any `budget`
  refusal as a size refusal.
- The file list's own attempt records `unavailable` with `budget`. Mutation:
  omit it.
- A page-1 retry at one commit that fits keeps the file list and reads the
  rest as today. Mutation: drop the file list whenever page 1 was refused.

`src/evidence/upstream.test.ts` (or the projection tests beside it): a
compare source whose file list was dropped keeps its notes in the packet
excerpt when its commit messages exceed `limit:packet.textBytes`, and its
category is `partial`. Mutation: append the notes after the messages.

`src/evidence/upstream-read.test.ts`: the reader accepts the Git commit
object target only for a full 40-hex SHA on an allowed repository, builds
the fixed URL locally, and rejects a redirect, as for the other targets.
Mutation: accept an abbreviated SHA. A refusal by the reader's page count and
a refusal over the per-response cap are reported distinguishably. Mutation:
report both the same way.

`npm run check:limits` passes with the updated register text. The code PR
rebuilds the committed bundle. A live check on a real file-heavy comparison
is not part of this amendment; the maintainer decides whether and when to run
one.

### File-list overflow: boundaries

- **Always:** keep the checks and every commit message that fits, mark a
  comparison without its file list `partial`, and record why.
- **Ask first:** a cap on candidate checks, reading file patches through
  another route, raising the response cap, or using GraphQL for commits.
- **Never:** claim a complete change review without the file list, guess the
  earliest commit from dates or position, or read a commit's files to get its
  message.

### File-list overflow: decided questions

The draft left seven questions open, each with a recommendation. The
maintainer merged it without answering them and asked the implementing
change to settle each with the option that sets the project up best for the
long term. Each answer below is recorded with its reason, and the maintainer
can reverse any of them in review.

1. **How should page 1 retry?** (a) Start size, then one commit, as item 2
   says. (b) Every size in the chain, as today, and drop the file list only
   after one commit is refused. (c) Like (a), but read the first files-free
   page before retrying page 1, and skip the retry for a one-commit
   comparison, whose retry would repeat the refused page. Recommendation:
   (a). Page 1's weight beyond one commit is mostly its file list, since
   commit objects are a few KB each (#471), so the sizes between rarely
   help. (b) spends one more refused read for each size between the start
   and one commit (three with today's chain), each up to the cap in bytes,
   on every file-heavy comparison. (a) costs a few more small pages only when
   commits share the overflow. (c) saves one refused read for one-commit
   comparisons but adds an ordering exception to the ladder.
   - **Decided 2026-12-12: (a), as recommended.** A refused page streams up
     to the cap in bytes, while a small page costs one request of a few KB,
     so (a) spends the byte share less on file-heavy comparisons. The
     tests show the trade-off: in a fixture where commits share the
     overflow, the read takes 14 requests instead of 7, with two refused
     pages instead of three, because it climbs back from one commit. (c)'s
     ordering exception would make the ladder harder to reason about for a
     saving of one read on one-commit comparisons.
2. **Which reason marks the dropped list?** Recommendation: `budget`, for the
   reasons in item 5. The alternative is `truncated`, which would mix our cap
   with GitHub's file cap and give the reader the wrong next action.
   - **Decided 2026-12-12: `budget`, as recommended,** for the reasons in
     item 5.
3. **Should candidate checks have their own cap?** Recommendation: no new
   register entry now. Linear history needs no check. A merge-heavy range
   needs about one check per branch that forked before the base, which is
   usually a few, and the request share and `maxPages` bound the rest. After
   the implementation, measure the check count on the demand corpus, and
   propose a cap only if it binds.
   - **Decided 2026-12-12: no new register entry, as recommended.** Checks
     run only on forward comparisons with more than one candidate (question
     6), each is one page counted against `maxPages`, and a register entry
     without a measured value would be an invented threshold. The
     measurement is still owed: `npm run measure:demand` needs a GitHub
     token, network access and the maintainer's corpus of consumer PRs, so
     it could not run in the implementing session, and the demand report
     does not yet count check reads apart from other compare reads. The
     follow-up is to count them and run the corpus.
4. **Should the dropped file list get its own attempt record (item 8)?**
   Recommendation: yes. Both a dropped list and a spent share carry `budget`,
   so without it a diagnostic cannot tell them apart.
   - **Decided 2026-12-12: yes, as recommended.** The attempt is recorded
     whenever the file list was dropped, also when the comparison then ends
     `unavailable`, since the list was still not read for our cap.
5. **Does this close the "revisit with #472" notes on the response cap?**
   Recommendation: yes. Keep the cap internal and not a config field, and
   update the notes in `src/limits.ts` and the limit register spec to cite
   this amendment. The compare page no longer loses its commit evidence at
   the cap. What a larger cap would still buy is the file list, and §1 item
   6 rules out raising the cap for that.
   - **Decided 2026-12-12: yes, as recommended.** The notes on
     `evidence.envelope.maxResponseBytes` and
     `runner.maxEvidenceResponseBytes` in `src/limits.ts`, and the response
     cap item in the limit register spec, now cite this amendment.
6. **Does the commit list follow the merge base when there are several?**
   Item 4.2 needs `commits` to be exactly the commits reachable from the
   head and not from `merge_base_commit`. Forward comparisons, whose merge
   base is the base, are unaffected. For a diverged comparison with
   criss-cross merge bases, the implementing PR should probe this first.
   Recommendation: if it does not hold, skip the earliest-commit search for
   non-forward comparisons and record it missing, as item 4.5 says.
   - **Decided 2026-12-12: the recommendation's safe path, narrowed to the
     checks; the probe is still owed.** This repository's research access
     cannot call the compare API on a repository with criss-cross merges,
     so no probe ran. GitHub's documentation says the endpoint is equivalent
     to `git log BASE..HEAD` (see "GitHub behavior relied on"), which with
     several merge bases is not the merge-base rule. A comparison that is
     not forward therefore runs no candidate check, and with several
     candidates its earliest commit is recorded missing (item 4.3). This
     deviates from the recommendation in one way: such a comparison still
     takes the head (item 4.1) or its single candidate (item 4.2). Both hold
     under either rule, because a listed commit's parent is either listed or
     outside the range, so the earliest commit is always a candidate and no
     other candidate is in the range. Skipping them would drop evidence the
     reasoning supports. A probe that establishes GitHub's rule could later
     let checks run on these comparisons too, from the base under the
     documented rule; until then the reverse is the maintainer's to choose.
7. **Should file patches be recovered later through get a commit?**
   Recommendation: not now. It costs at least one request per commit, gives
   per-commit patches rather than the comparison's diff, and the patches
   rarely reach the packet excerpt for these comparisons. Revisit only if a
   measured case shows the commit messages are not enough.
   - **Decided 2026-12-12: not now, as recommended.** The boundaries keep
     it Ask first.

## Answered Release Lookup Amendment

**Status: approved for planning, 2026-12-24.** Drafted 2026-12-21 and revised
2026-12-24. The maintainer approved it in review of
[#588](https://github.com/andrewpucci/dependency-update-advisor/pull/588),
with all four [decisions](#decisions-for-approval) as recommended. It changes
what complete upstream coverage means, which this spec leaves Ask first; the
approval covers that change. It is implemented by
[#605](https://github.com/andrewpucci/dependency-update-advisor/issues/605)
through
[#612](https://github.com/andrewpucci/dependency-update-advisor/issues/612).
The no-write run of #579 that the last success criterion asks for was done on
2026-12-26; its result is recorded in
[#615](https://github.com/andrewpucci/dependency-update-advisor/pull/615). The
[Unchanged Overrides
Amendment](SPEC-npm-inventory.md#unchanged-overrides-amendment) was approved
separately; the R1 live trial
([#288](https://github.com/andrewpucci/dependency-update-advisor/issues/288))
needs both.

### Problem

A review succeeds only when every changed npm and uv package has complete
upstream evidence. In practice that means published notes, tied to that exact
package, short enough to keep whole. Many packages can never meet that, and
rerunning doesn't help.

[#579](https://github.com/andrewpucci/dependency-update-advisor/pull/579)
shows it. In a diagnosis run on 2026-12-21, 124 resolved changes had an
upstream gap and 4 had none:

| What the lookup found                                       | Changes |
| ----------------------------------------------------------- | ------- |
| No published release under the names this spec allows       | 74      |
| A tag, but its manifest has another name or version         | 49      |
| The right release, but its notes are longer than an excerpt | 1       |
| No answer: timeout, rate limit, budget, or refused response | 0       |

The counts cover the release and comparison lookups, the only ones that can
produce complete evidence. Each got an answer, yet the status says the review
failed, the same as if GitHub had been down. The later in-range stage did stop
on its release cap for many changes, but it can only add partial context. The
run published nothing and used a local copy with both prerequisites below and
the `overrides` gap ignored.

### Contract

The rule: **a required lookup that got no answer blocks a successful review; an
answer of "no usable notes" doesn't.** The gap stays visible either way.

1. Each resolved npm and uv change gets one upstream disposition. The code that
   makes each lookup records its outcome; the disposition is worked out from
   all of them, and never from today's reason codes, because `conflict` means
   both a different manifest and a moved tag, and `truncated` means both a
   shortened excerpt and an incomplete response.

   | Disposition | Meaning                                                                            | Blocks success |
   | ----------- | ---------------------------------------------------------------------------------- | -------------- |
   | `reviewed`  | Upstream evidence is `available`, as today.                                        | No             |
   | `clipped`   | The notes or comparison were read in full, and only the kept excerpt is shortened. | No             |
   | `limited`   | The comparison was read as far as it can be; see rule 4.                           | No             |
   | `unlinked`  | A tag exists, but the manifest there doesn't prove it is this package and version. | No             |
   | `none`      | No release with notes exists under the tag names this review checks.               | No             |
   | `unsourced` | The registry names no public GitHub repository this review can read.               | No             |
   | `unneeded`  | A removal, whose release notes aren't looked for. It isn't a gap at all.           | No             |
   | `failed`    | Anything else, including a resolved npm or uv change with no disposition.          | Yes            |

   The [Repository Links Amendment](#repository-links-amendment) added
   `unsourced` and `unneeded`, on 2026-12-29.

2. Each tag this review checks for a version gets one outcome. All are kept, so
   a later one can't hide an earlier failure. The first four each need the
   exact proof given here; everything else is `failed`. A tag is _proven_ when
   it leads to a commit whose manifest names this package and version, and it
   hasn't moved. For the old version of an update that is all a tag needs: its
   outcome is proven, no tag, other package, or `failed`, and its release isn't
   read.

   | Outcome       | What proves it                                                                                                                                                                             |
   | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
   | Notes         | Today's full proof: tag, commit, manifest, published release, unchanged tag.                                                                                                               |
   | No tag        | GitHub answered 404 for the tag itself, or the batched tag query answered that it's absent, in a repository just read as public.                                                           |
   | Other package | The tag led to a commit. Its manifest was read, matched its Git hash, and parsed, and has another name or version, or lacks a fixed name or version; or GitHub answered 404 for that file. |
   | No notes      | The tag is proven. GitHub answered 404 for the release, or the release is a draft or has no text.                                                                                          |
   | `failed`      | Anything else.                                                                                                                                                                             |

   So these are all `failed`: a timeout, rate limit, refused permission, spent
   budget, or redirect; a body that isn't the expected JSON or doesn't match
   its hash; a file too large to read; a 404 for the object behind an
   annotated tag; a moved tag; and a release whose identity contradicts its
   tag.

   "No notes" costs one more request than today, because the tag has to be read
   again after a missing release. A comparison costs two more, because both tags
   are read again at its end. Those reads ask GitHub again.

   **A tag that moves while its notes are being read isn't noticed.** The
   recheck after "notes" may use the answer this run already has, as today, so
   the change can still end as `reviewed` or `clipped`. Asking GitHub again
   would cost one more request for each package with notes, more than the
   approved request share allows for a large group. When the excerpt is
   shortened, the read at the end of a comparison can show that the tag moved.
   The comparison is then `failed`, but the change still ends as `clipped`,
   because rule 3 looks at the notes first. The maintainer approved this limit on
   2026-12-25 and the shortened case on 2026-12-26, after the reviews of
   [#615](https://github.com/andrewpucci/dependency-update-advisor/pull/615).

3. The target is the new version. A removal has none, and `unsourced` comes right
   after line 3; the [Repository Links
   Amendment](#repository-links-amendment) gives both rules. The first line that
   applies decides the disposition:
   1. A target tag has the outcome "notes" and they are kept whole: `reviewed`.
   2. The comparison is complete and kept whole: `reviewed`.
   3. The notes, or a complete comparison, were read but the excerpt is
      shortened: `clipped`.
   4. Any deciding lookup failed: `failed`. The deciding lookups are the
      registry metadata of every side the change has, the target's repository
      and tags, and, when a comparison is needed, the old version's tags and
      the comparison.
   5. The comparison is `limited`: `limited`.
   6. Any target tag is "other package", and none is "no notes": `unlinked`.
   7. Otherwise: `none`.

   Shortened notes don't skip the comparison, as today: a complete comparison
   kept whole still makes the change `reviewed`.

4. A comparison is needed only for an update between two different versions,
   when both name the same usable repository and directory and a target tag is
   proven. An addition, a removal, an unchanged version, or an unproven target
   has none. Neither does an update whose old version names another repository
   or no usable one; that repository isn't read. Not needing one isn't a
   failure, and neither is a base version whose tags are all "no tag" or "other
   package". A comparison that was started ends as the first of these that
   applies:

   | Result    | When                                                                                                                                                                                           |
   | --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | `failed`  | A page or commit message is missing, a response is corrupt or contradicts another, or a tag moved before the end. This holds even when a cause below applies too.                              |
   | Complete  | As today: `available`.                                                                                                                                                                         |
   | Empty     | Every page was read and there is no commit message or patch, as for a downgrade. The target's own outcome decides.                                                                             |
   | `limited` | The only problems are these: a file has no patch, the file list reaches `github.compareMaxFiles`, the head isn't a direct descendant of the base, or only the file list was too large to read. |
   | `failed`  | Anything else.                                                                                                                                                                                 |

   The last `limited` case is the
   [file-list overflow route](#compare-file-list-overflow-amendment). It is
   this review's own cap, but a rerun gives the same answer. Its
   comparison stays `partial`, with the notes that amendment requires. A first
   page refused only for its size doesn't count as a missing page there, as long
   as every commit message was read.

5. The registry metadata, target release, and comparison stages decide. Notes
   that the [Other Tag Notes Amendment](#other-tag-notes-amendment) finds can
   then improve the disposition, and nothing else about that lookup changes it.
   The in-range and changelog stages only add partial context, so nothing that
   happens in them changes the disposition:
   - If the evidence from a deciding stage doesn't fit the packet, the
     disposition is `failed`, even though the lookup was answered.
   - Otherwise the member's evidence is saved once its disposition is known. If
     an optional stage then stops, or its result doesn't fit the packet, only
     that stage's evidence is dropped.
   - Optional stages run once every change's required lookups have ended, under
     the [Required Lookups First Amendment](#required-lookups-first-amendment).
     So a stop in one leaves every change decided.
   - A stop of the upstream reader blocks success through the changes it left
     undecided, not by itself. If it left none, it is reported but doesn't
     block. A stop in any other stage blocks as today, and so does an upstream
     stage that returned nothing.
   - If a change's upstream evidence is later reverted, because the packet is
     too large or fails validation, its disposition becomes `failed`.

6. The change keeps its `partial` or `unavailable` status, reasons, sources,
   and attempts. It is still an evidence gap, so the `incompleteEvidence`
   verdict still limits the recommendation; by default that is
   `merge_with_followups`. No release text is attributed to an `unlinked`
   package.
7. A review whose only gaps are `clipped`, `limited`, `unlinked`, `none`, and
   `unsourced` can publish `success`. Its comment must not say plain "Complete":
   it says the lookups finished, how many packages have no reviewed notes, and
   how many had notes kept or read only in part (`clipped` and `limited`). A
   package with versions in both groups counts once, as having no reviewed
   notes. If another of its versions is `reviewed`, the comment says instead
   that the package has a version with no reviewed notes. Each such package says
   which case applies, and its next action is to read the project's own notes,
   not to rerun CI. For `none` it says: "This review matched no release notes to
   the version it checked, under the tag names it tries. The project may still
   have some." (reworded by the maintainer, 2026-12-28, because a removal's
   lookup checks the old version, and again on 2026-12-29 by the [Other Tag
   Notes Amendment](#other-tag-notes-amendment)). A version in between can still
   have notes the review read. It never says the project published no notes.
8. The status and the comment use one shared check, so they can't disagree. It
   takes every input that can block success, including stopped research stages,
   which the comment isn't given today.

Nothing else relaxes. Vulnerability, malware, install-script, and inventory
gaps, unresolved units, and every Actions gap block success as before. So does
an upstream gap on a change that only edits a declaration, if it blocks today.

Amended ([Removed Package Script
Amendment](SPEC-npm-relationships.md#removed-package-script-amendment),
2026-12-29): an install-script gap on a removed npm package doesn't block when
the registry answered for the locked package but the script is still unsettled.

### What approving this accepts

This spec says never to "imply an unavailable source was reviewed, or lower
T4/fail-secure gates". Rules 6 and 7 keep the first part. The second needed the
user's decision: success becomes reachable for packages whose notes nobody
read. The amendment keeps the gate against failed lookups and removes it for
answered ones. Approving it approves that reading, and these results of it:

- **A wrong repository link can end as `none` or `unlinked`.** The repository
  comes from the package's own metadata. When it has none of the expected tags,
  or has them for something else, nothing shows whether the package really
  lives there. A publisher could name an unrelated repository, and the review
  could still succeed, with the gap shown.
- **`none` includes tag styles this spec doesn't check**, such as
  `name-v1.2.3`. The notes may exist.
- **`incompleteEvidence: merge` now has more effect.** A repository with that
  setting can get both a merge recommendation and `success` for packages whose
  notes weren't read. Today the status would still fail.
- **`limited` passes a comparison with parts missing**, including one whose
  file list this review couldn't fit.
- **Notes can come from a tag that has since moved.** A tag that moves while its
  notes are being read isn't noticed, or is noticed without failing the change
  when the excerpt is shortened; see rule 2.

Some packages will still fail on every run, because their lookup is refused
rather than answered. Until the [Repository Links
Amendment](#repository-links-amendment), so did a package whose metadata names no
repository this review can read. These still do:

- The repository its metadata names is missing or private, or it gives two
  different links.
- The package comes from a private registry, git, or a tarball, or its lock
  entry has no integrity value.
- The registry no longer has the old version. Its 404 is an answer, but it
  counts as `failed`, because the version can't be identified.

### Alternatives considered

- **Better lookups only.** Most of these packages have an npm provenance
  attestation that names a build commit, and that commit usually carries a tag
  with notes. Using it would add real evidence. It can't be the whole fix: on
  #579, 37 changes have notes longer than an excerpt and 2 have no notes at
  all.
- **Require notes for direct dependencies only.** #579's three direct
  updates still fail, each for a different reason: long notes, no
  attestation, and no release.
- **Make upstream evidence optional.** Simpler, but a rate limit or an outage
  would then look like a finished review, and the verdict limit in rule 6
  would go away.
- **Block on `none` as well**, because of the wrong-link case above. #579 would
  keep failing, since most of its gaps are this one.
- **Keep the rule as it is.** Grouped npm updates in this repository would
  keep failing, and the live trial's success case would need a hand-picked PR.

### Text this changes

- This spec: "Packet Projection and Coverage", the two boundaries above, and
  the status of the file-list overflow route in rule 4.
- [SPEC-shared-review](SPEC-shared-review.md) requirement 5: `failure` for
  required evidence applies to a `failed` disposition.
- [SPEC-execution-status](SPEC-execution-status.md),
  [SPEC-review-orchestration](SPEC-review-orchestration.md), and
  [SPEC-decision-units](SPEC-decision-units.md): "incomplete required
  evidence" and "required gap" get the same meaning where they decide the
  status.
- [SPEC-advisory-policy](SPEC-advisory-policy.md): `incompleteEvidence` still
  applies to every status but `available` and `group_backed`. Its text that
  local policy can't turn incomplete evidence into success now means a `failed`
  disposition.
- [SPEC-evidence-coverage](SPEC-evidence-coverage.md) sections 1 and 4: what a
  stop in an optional stage costs, the revert in rule 5, and the next actions
  in rule 7.
- [SPEC-decision-brief](SPEC-decision-brief.md) and
  [SPEC-comment-experience](SPEC-comment-experience.md): the evidence line,
  per-package cases, and next actions in rule 7.
- [SPEC-review-config](SPEC-review-config.md): no config field changes a
  disposition. Local policy still can't turn `failed` into success.
- [SPEC-review-packet](SPEC-review-packet.md): the upstream entry carries the
  disposition. This is a packet contract change.
- [The policy guide](../policy-guide.md): what `incompleteEvidence: merge` can
  now lead to.

### Prerequisites

- The comparison row fix in
  [PR #587](https://github.com/andrewpucci/dependency-update-advisor/pull/587).
- The paging fix in
  [PR #589](https://github.com/andrewpucci/dependency-update-advisor/pull/589).
  Without it, the upstream reader refuses GitHub's next-page links as
  `conflict`, so a comparison longer than a page would be `failed` under
  rule 4.

### Success criteria

- Fixtures for `reviewed`, `clipped`, `limited`, `unlinked`, and `none` can
  each reach `success`; on `main`, only `reviewed` does.
- Every case that rule 2 lists as `failed` has a fixture that ends in
  `failure`, for the tag, manifest, and release reads where it can happen.
- A manifest mismatch and a moved tag, both `conflict` today, end differently.
- An update whose old tag is proven, whose target has no release, and whose
  comparison has a file without a patch ends as `limited`.
- Shortened notes with a complete comparison kept whole end as `reviewed`, with
  the same verdict as on `main`; with no usable comparison, as `clipped`.
- Two target tags, one failed and one with any answer but "notes", give
  `failed` in either order. One failed and one with notes give `reviewed`.
- A failed metadata lookup on the old version alone gives `failed`, unless the
  target's notes were read.
- A downgrade whose comparison is empty ends by the target's own outcome.
- Each `limited` cause in rule 4 has a fixture, and each differs from one where
  a page or a commit message is missing, which is `failed`.
- An addition, an unchanged version, a changed repository, an
  old version with no usable repository, and an old version without a tag each
  end by the target's own outcome.
- A comparison with both a `limited` cause and a moved tag is `failed`.
- When the target has no notes, its tag moving during the run gives `failed`,
  and so does the old version's tag moving during the comparison. A target tag
  that moves while its notes are being read doesn't, even when the notes are
  shortened and the comparison shows the move.
- A packet overflow in the release or comparison stage, and a revert when the
  packet is checked again, each give `failed`.
- A target whose repository link is missing, or in a form or under a label the
  reader doesn't accept, gives `unsourced` ([Repository Links
  Amendment](#repository-links-amendment), rule 2). It gave `failed` until then.
- A stop and a packet overflow in the in-range and changelog stages each leave
  the change decided. A stop also leaves every other change decided.
- The comment and the status agree when a research stage stopped and no unit
  has a gap.
- For each non-blocking case, the comment names the package and the case, and
  never says plain "Complete".
- Verdicts are the same as on `main` for every existing fixture.
- A no-write run of #579 with both amendments and both prerequisites reaches
  model analysis with no blocking evidence gap. This doesn't promise a
  successful review: that also needs every unit assessed by the model. It
  can't stand in for the fixtures above, because it doesn't produce most of
  the comparison results in rule 4.

### Deferred

- **Attestation and `gitHead` lookups.** Worth their own amendment: they add
  an endpoint and requests. Their data must be called registry-reported until
  signatures are verified. They would also narrow the wrong-link case.
- More PyPI labels for a GitHub link; see decision 4.
- Longer excerpts, following renamed repositories, other forms of repository
  link, and hosts other than GitHub. New tag naming rules were deferred here too,
  until the [Release Name Tags Amendment](#release-name-tags-amendment).
- Actions references. No Actions gap was measured here.

### Decisions for approval

The maintainer approved all four as recommended on 2026-12-24. The rules above
already follow them.

1. **Does a repository without the expected tags pass?** Recommended: yes, as
   `none`, with the wording in rule 7. Blocking it would keep #579 failing.
2. **Does a stop in an optional stage pass when every change was already
   decided?** Recommended: yes (rule 5). Nothing required was lost.
3. **Does a comparison that is only `limited` pass?** Recommended: yes
   (rule 4), because a rerun can't get more.
4. **Does a package whose repository can't be used block?** _Reversed on
   2026-12-29 by the [Repository Links
   Amendment](#repository-links-amendment)._ Recommended: yes,
   as `failed`, because the reader can't tell a missing link from a refused
   one. #579 has no such change, but it only updates npm packages. On PyPI the
   unread labels above make this ordinary, so a pull request that updates such
   a package fails on every run, as it does today. Reading more labels would
   fix most of that. It changes which links are trusted, so it needs its own
   amendment.

## Actions Tag List Amendment

**Status: approved for planning, 2026-12-25.** Drafted 2026-12-24 and revised
2026-12-25 after two fresh-context reviews. The maintainer approved it in review
of [#593](https://github.com/andrewpucci/dependency-update-advisor/pull/593),
including [what approving it accepts](#tag-list-what-approving-this-accepts).
It is implemented by
[#595](https://github.com/andrewpucci/dependency-update-advisor/issues/595),
[#596](https://github.com/andrewpucci/dependency-update-advisor/issues/596),
[#597](https://github.com/andrewpucci/dependency-update-advisor/issues/597),
[#598](https://github.com/andrewpucci/dependency-update-advisor/issues/598), and
[#599](https://github.com/andrewpucci/dependency-update-advisor/issues/599). The
[Self Repository Reference Amendment](SPEC-actions-inventory.md#self-repository-reference-amendment)
was approved separately.

### Tag list: problem

To name the version behind an Action's commit, the reviewer lists the
repository's releases and then reads the tag of every one with a full version.
Ordinary Actions have dozens: on 2026-12-24, `actions/create-github-app-token`
had 76 and `actions/github-script` had 44. The upstream request share for one
update is far smaller, and it grows by only a few requests per update.

So the reviewer stops before it reads any tag, and the version stays unknown.
Without it, the vulnerability and malware lookups can't run. Both are required,
so the review fails, and rerunning doesn't help. On `main` that happened to all
six Actions tried below, alone and as a group.

### Tag list: contract

1. **Find the tags.** Read the repository's
   [tag list](https://docs.github.com/en/rest/repos/repos#list-repository-tags)
   once per run and repository, in pages of up to `limit:github.pageSize`,
   within the request share. Each entry gives a tag name and a commit. The
   candidates are the tags whose commit is exactly the recorded ref's commit
   and whose name is one full version, with or without a leading `v`. A full
   version is what it is today: complete SemVer, including any prerelease and
   build parts.
2. **An incomplete list proves nothing.** If a page fails, is refused, or is
   malformed, the version is unknown, with that reason. A repeated tag name is
   `conflict`. If the first page's `last` link names more pages than the
   requests left can cover, no further page is read and the reason is `budget`.
   The list must leave one for the exact read in rule 4. Nothing is kept for the
   comparison while the proposed side's list is read ([Required Lookups First
   Amendment](#required-lookups-first-amendment) rule 3). A page this run already
   holds costs nothing.

   A `last` link is checked like `next`: one that can't be read, or that names
   another list, is `conflict`. Without one, pages are read until there is no
   `next`.

   For Actions, `limit:research.maxTagCandidates` now counts the candidates from
   rule 1, not every release. Its npm and uv uses don't change.

3. **Choose the version.**
   - No candidate: unknown, `missing`.
   - All candidates name one version: that version, with or without a release.
   - Several versions: only those with a published release count, as today. If
     one version is left, it's that one. Otherwise the version is unknown:
     `conflict` for several, `missing` for none.

   A candidate has no published release only when GitHub answers 404 for its
   exact tag. When several versions are compared, any other failed release read,
   or a release that contradicts its tag, makes the version unknown, with that
   reason. If the requests left can't cover every candidate's release, none is
   read and the reason is `budget`.

4. **Prove the choice.** The list only finds candidates. The chosen tag is then
   read by its exact ref and peeled, as today, and must lead to the recorded
   commit. If that read fails, the version is unknown, with that read's reason.
   If the tag leads to another commit, the reason is `conflict`. When several
   tags name the chosen version, choose one known to have a published release,
   then one with a leading `v`.

   If the tag preferred for its release can't be read, but another tag for the
   same version has already been proved, that tag is used. The version stands,
   and the notes carry the reason for the failed read. If the preferred tag
   leads to another commit, the version is still unknown, with `conflict`. The
   maintainer approved this paragraph on 2026-12-25, after the review of
   [#613](https://github.com/andrewpucci/dependency-update-advisor/pull/613).

   The rechecks change in two ways. Each side's refs are rechecked once its
   version has been looked up, and those a comparison used again after it
   ([Required Lookups First Amendment](#required-lookups-first-amendment) rule
   9). And if the reader has stopped, GitHub is refusing requests, or the
   requests left are kept for the comparison, a recheck of a ref this run already
   read uses that earlier answer. Today the
   refusal counts as a moved tag and discards a proven version. Within a run the
   run's cache answers the rechecks, so they don't notice a tag that moves during
   the run.

5. **A version doesn't need a release.** One proven tag is enough. The code
   today demands a release, so an update to a tag that never had one fails, and
   an update from one can't say which advisories it adds or resolves. The
   mapping's source links to the tag's page on GitHub and says that no release
   was found, or that none was checked.
6. **Read a release only where it's used.** Those are the releases that rule 3
   compares and, for the proposed side, the release of every tag that names the
   chosen version. A removal has no proposed side, so its old side takes that
   place.

   The proposed side's notes come from the chosen tag's release. Its publish
   time is still the earliest, and that release's tag is also read by its exact
   ref, as today. If the chosen tag's release can't be read, the version stands,
   and the notes and publish time carry the reason. If only another tag's
   release can't be read, the notes stand too, and the publish time carries the
   reason. A target without a release has no notes, so the comparison is tried,
   as today, and its publish time stays unchecked.

   If the chosen tag has no release and reading the release of another tag for
   the same version fails, the notes carry that failure's reason, not `missing`.
   The maintainer approved this paragraph and the wording of the two recheck
   changes in rule 4 on 2026-12-25, after the second review of
   [#613](https://github.com/andrewpucci/dependency-update-advisor/pull/613).

7. **Find the proposed version first.** The vulnerability and malware checks
   require it. Its notes come next, then the comparison when there are none. The
   old side uses the requests that are left after the required lookups of every
   change in the review.

Subpath actions and reusable workflows keep today's rule: the repository's root
versions don't name them.

### Tag list: what approving this accepts

- **GitHub's docs don't say that an annotated tag's entry holds the commit it
  leads to.** It did for every tag checked below. If GitHub returned something
  else for one tag, that tag would be missed. With no other candidate, the
  version is unknown. With another candidate on the same commit, that one would
  be taken as the only version, and the exact read in rule 4 wouldn't notice.
  Today every release's tag is read, so this reliance is new.
- **A tag deleted while the list is being read can hide another tag.** The later
  entries move up, so one can fall between two pages. The effect is the same as
  above. A tag added meanwhile repeats a name, which rule 2 catches.
- **A version can now rest on a tag alone.** Whoever can push to the Action's
  repository controls its tags. The same people control its releases, so this
  trusts nobody new.
- **A tag without a release can still fail the review.** Its version is found
  and its advisories are checked, but it has no notes. An added or removed Action
  then has no upstream evidence, and an update needs a complete comparison.
- **A fork can carry the original's tags without its releases.** Its version is
  then found under the fork's name, and advisories published for the original
  don't match it. Today that version is unknown and the review fails. A fork
  that publishes releases already behaves this way.
- **Tags moved onto one commit usually leave the version unknown**, and the
  review fails, as today. If only one of those versions has a published release,
  that version is used, also as today. `super-linter/super-linter` v4.10.2 and
  v5.0.0 share a commit, and only v5.0.0 has a release. One tag moved alone
  gives that tag's version.

### Tag list: evidence

Checked 2026-12-24 and 2026-12-25 against public GitHub, with nothing published.

- **The list matches git.** For ten Actions, every tag's commit was the same as
  in `git ls-remote`, annotated tags included. They were
  `actions/create-github-app-token`, `actions/checkout`, `actions/setup-node`,
  `actions/cache`, `actions/github-script`, `github/codeql-action`,
  `docker/build-push-action`, `aws-actions/configure-aws-credentials`,
  `voidzero-dev/setup-vp`, and `tj-actions/changed-files`. Eight fit on one
  page. The largest, `github/codeql-action`, had 613 tags, 427 of them
  annotated, on seven pages.
- **Six Actions, one update each.** These were the first five above and
  `voidzero-dev/setup-vp`. A throwaway prototype found both versions for all six
  when each was reviewed alone, using 7 to 9 requests. `main` found none.
- **The same six as one group.** The prototype found the proposed version of all
  six and the old version of five, using 44 of 45 requests. With the old side
  first, the sixth's proposed version was the one it missed.
- **#590.** With both amendments prototyped, an evidence-only run had release
  notes, vulnerabilities, and malware all `available`, in 10 research requests.
  It didn't call the model, so it doesn't show that the review would succeed.
- **Not prototyped.** Every update above had one candidate per side. The rules
  for several candidates, failed reads, rechecks after a refusal, and the `last`
  link come from reading the code and the API, and the success criteria cover
  them.

### Tag list: alternatives considered

- **Raise the request share.** Reading every tag would take about 80 requests
  for one Action, and more with each release it publishes.
- **[List matching references](https://docs.github.com/en/rest/git/refs#list-matching-references).**
  One request returned every tag for the nine Actions tried. But an annotated
  tag's entry names the tag object, not its commit, so each needs another read.
- **Trust the version comment beside the pin.** The pull request supplies it,
  so it proves nothing.
- **GraphQL.** It could return the same data, but using it for more than tag
  existence is Ask first, and it needs a token.

### Tag list: success criteria

- A repository with more releases than the request share gives both versions of
  an update within the share for one update. It fails on `main`.
- Lightweight and annotated tags each give a version.
- An implementation that trusts the list without the exact read fails a fixture
  where the two disagree.
- A match on the second page is found. A failed second page gives an unknown
  version, even when the first page had a match. A repeated tag name gives
  `conflict`. A `last` link past the requests left gives `budget` after one page,
  and so does a list that would leave none for the exact read. A `last` link to
  another list gives `conflict`.
- A rate limit, a timeout, and a spent budget on the exact read each keep their
  own reason, on the mapping and on the vulnerability gap.
- A proven version survives a rate-limited release read. The proposed version
  also survives a rate-limited comparison and one that uses the last request; the
  old version is looked up after them. Each fails if the
  final recheck treats a refused read as a moved tag. A recheck that is answered
  with another commit still discards the version.
- Each case in rule 3 has a fixture, including a floating `v3` beside `v3.5.0`,
  which gives 3.5.0, and `1.2.3` beside `v1.2.3` with no release, which gives
  1.2.3.
- With two candidates of different versions, a timeout, a rate limit, or a
  refused permission on either one's release gives an unknown version, in either
  order. Only a 404 removes a candidate. Too few requests for both gives
  `budget` with neither read.
- With one candidate on the proposed side, a failed release read keeps the
  version and leaves the notes and publish time with that reason.
- With two tags for the proposed version, only the second released, a refused read
  of the second keeps the version the first proved, and the notes carry that
  read's reason. If the second leads to another commit, the version is unknown.
- With two tags for the proposed version, the first proved to have no release and
  the second's release unreadable, the notes carry that read's reason.
- Two released tags for the proposed version give the earlier publish time, and
  that tag must lead to the recorded commit. If only the other tag's release
  can't be read, the version and notes stand, and the publish time has that
  reason.
- A target tag without a release gives a version, no notes, a comparison, an
  unchecked publish time, and an `available` vulnerability lookup against that
  version. A base tag without one gives a version.
- When the requests cover only one side, the proposed version is found.
- The candidate limit is tested at its value and one past it.
- Both sides of an update, and two updates in one repository, share one list
  read.
- An evidence-only run of #590 has no required gap. This also needs the
  [Self Repository Reference Amendment](SPEC-actions-inventory.md#self-repository-reference-amendment).
  Without that, or if #590 has closed, use an Actions update in a workflow with
  no `$/` line.

### Tag list: text this changes

- [Actions Ref-to-Version Discovery](#actions-ref-to-version-discovery) item 2:
  "bounded release/tag enumeration" is the list in rule 1.
- Item 3 there: "release version" includes the version of a proven tag without a
  release.
- [Boundaries and Open Questions](#boundaries-and-open-questions): Actions root
  mappings require a complete tag list and one concrete version under rule 3,
  not a release.
- [SPEC-advisory-lookup](SPEC-advisory-lookup.md): a tag's name alone still
  proves nothing. A tag read by its exact ref and shown to lead to the recorded
  commit does.
- [SPEC-policy-signals](SPEC-policy-signals.md): the same-commit releases it
  picks the earliest from are found through this list.
- The register text of `limit:research.maxTagCandidates`, whose value stays, and
  its entry in the [budget guide](../budget-guide.md).

### Tag list: deferred

- **Actions with very long tag lists.** The whole list must be read, so an
  Action with more tag pages than the request share can hold still fails, even
  alone. `taiki-e/install-action` had 14 pages and `renovatebot/github-action`
  16 on 2026-12-25. An Action with few releases but that many tags works today
  and would stop working. None was found, but none was searched for.
- **Large groups.** An update needs 7 to 9 requests, and the share grows by
  less than that per update, so a group of about six or more can still run
  short. Updates then lose their old version before any loses its proposed one,
  since the [Required Lookups First Amendment](#required-lookups-first-amendment).
  The share's rate is an approved value that comes from a measurement over many
  pull requests, so this amendment doesn't change it.
- Versions for subpath actions, such as `github/codeql-action/init`. They have
  no version today, so they still fail.

## Required Lookups First Amendment

**Status: approved for execution, 2026-12-27.** Scoped to
[#591](https://github.com/andrewpucci/dependency-update-advisor/issues/591).
Effort tier: L. The maintainer approved it with all four
[decisions](#required-first-decisions-for-approval) as recommended, after a
fresh-context review whose findings are applied here, and approved the
implementation plan the same day. A second fresh-context review, of the revised
text, then led to changes in rules 1, 3, 5, 6, 8, and 9 and in the success
criteria, which the maintainer approved before any code. The maintainer then
approved execution the same day. After the implementation was compared with
`main` on random reviews, the maintainer approved rule 3's second paragraph and
the two losses it doesn't cure, also on 2026-12-27. A later review found the
annotated tag loss listed below, which the maintainer accepted too. It is
implemented by
[#650](https://github.com/andrewpucci/dependency-update-advisor/issues/650)
through
[#655](https://github.com/andrewpucci/dependency-update-advisor/issues/655).

It changes the order of the upstream stage's lookups. It adds no limit,
endpoint, or packet field, and changes no limit value.

### Required first: problem

The upstream stage finishes one change before it starts the next, and all
changes share one reader with one set of limits. So lookups that can't fail a
review for one change can use up what a later change needs to pass.

- **npm and uv.** The in-range and changelog stages only add partial context,
  but they run before the next change's target release and comparison.
- **Actions.** Only the proposed version is needed for the vulnerability and
  malware checks. The old ref and the old version are looked up before the next
  Action's proposed one.

A change starved this way is left without evidence it needs, so the review fails
although GitHub would have answered. Rerunning doesn't help.

### Required first: contract

1. **Two passes.** The stage first runs the required lookups of every change,
   then the optional ones. Registry metadata and the [tag existence
   query](#batched-tag-existence-amendment) still come before both. The required
   pass takes changes in the existing [research
   order](SPEC-evidence-coverage.md#3-scaled-budgets). The optional pass takes
   the Actions first and then the packages, each in that order, because an old
   version costs few requests and can decide a policy rule.

   | Change              | Required                                                                                                                                 | Optional                                     |
   | ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
   | npm or uv update    | Target release, then the comparison when it is needed                                                                                    | In-range releases, changelog                 |
   | npm or uv, one side | Target release                                                                                                                           | Changelog                                    |
   | Action update       | The proposed ref, its version, and its notes. Without usable notes, if the two can be compared, also the old ref and then the comparison | The old ref if not yet read, the old version |
   | Action, one side    | That side's ref, version, and notes                                                                                                      | None                                         |

   A removed Action's one side is the version being removed. An npm or uv removal
   needs neither lookup ([Repository Links
   Amendment](#repository-links-amendment), rule 4).

2. **No optional lookup starts until the last required one has ended.** This
   covers every limit the changes share, not only requests: pages, bytes, JSON
   entries, work, time, attempts, retained bytes, and room in the packet. It
   also covers a GitHub rate limit that an optional lookup runs into.
3. **Requests kept for a comparison.** The proposed version comes first: nothing
   is kept while its ref, the tag list, and its tag are read. The notes are read
   next and could use what the comparison needs. So from then until the notes
   are found, the reader keeps one request for the comparison and those for the
   old ref: one for a commit, or three for a tag or branch (the tag, one
   annotated tag object, and the branch of the same name). If fewer than that
   are left, it keeps none. Each is released when the lookup it is kept for
   starts. Without a comparison to make, it keeps none.

   Notes that weren't read because of the kept requests are read after all when
   the comparison doesn't give complete evidence, if a request is left. That
   includes an old ref that can't be read. What this read shows replaces the
   record of the skip. Usable notes also replace the comparison, so the evidence
   is what it would be had they been read first, and the proposed ref and its
   tag are rechecked again. If the proposed version no longer holds, its notes
   aren't read.

4. **A stop in the required pass.** Changes keep the evidence they would keep
   today, less any optional context. No optional lookup starts for any change.
   Whether every change was decided is worked out as today. A stop while
   registry metadata is read ahead is handled as today. Amended: after either
   stop, a change its metadata alone decides is still decided ([Repository Links
   Amendment](#repository-links-amendment), rule 5).
5. **A stop in the optional pass.** Every change keeps what its required lookups
   found: evidence, disposition, version, and identity proofs. The stop is
   reported as one that came after every change was decided, so it doesn't block
   success by itself. The research stage, which marks changes a stopped stage
   didn't reach, leaves every change as the upstream stage returned it.
   Otherwise a package missing from its registry would have its reason replaced
   by the stop's.
6. **Recording optional stages a stop prevented.** This applies to a change
   whose required lookups had started, for each optional stage that was due and
   hadn't begun when the reader stopped. It gets one `skipped` attempt with the
   stop's reason, and the change's evidence reasons don't change. Adding
   `budget` there would turn "rerun CI later" into "check manually" for an
   Action whose only reason is a timeout.
   - A stage that had begun records what it does today. The changelog of a
     change whose in-range stage stopped hadn't begun.
   - Changes the required pass never reached have no attempts, as today.
     _(Superseded by the [Required Lookup Requests
     Amendment](SPEC-evidence-coverage.md#required-lookup-requests-amendment):
     they keep their `metadata` attempts.)_
   - A stage that wasn't needed, that a one-sided change can't have, or that
     missing registry metadata rules out keeps today's record, made in the
     required pass. The record of the metadata fallback is written only after
     the changelog stage has run, as today.
   - A GitHub rate limit or a spent `maxPages` refuses lookups without stopping
     the reader. Later optional stages then start and record that reason, as
     today.
7. **A skipped old version** is recorded on the `mapping` stage of the old side.
   The old side's vulnerability lookup then gives the stop's reason, such as
   `budget`, and not `unsupported`. An old ref that couldn't be read, or failed
   its recheck, isn't a skip: the attempt and the change's reasons are what they
   are today.
8. **An optional result that doesn't fit** is dropped alone. It never removes or
   changes another change's evidence, whichever pass produced it, nor the same
   change's required evidence. As today, `budget` is added to the reasons of a
   package without complete evidence, when it fits. After an in-range result
   that doesn't fit, the package's changelog isn't read or recorded, as today.
   For an Action this is new: today an overflow drops everything found for it.
   An old version that is dropped leaves a `mapping` attempt with `budget`, for
   the same reason as rule 7. A skip or `budget` record that doesn't fit either
   is left out; it never displaces evidence.
9. **Rechecks for Actions.** The proposed ref and its version's tag are
   rechecked once that version is looked up. After a comparison, they and the
   old ref are rechecked. The old ref and the old version's tag are rechecked in
   the optional pass, before the old version is returned. If either fails there,
   only the old version is dropped; a comparison rests on its own recheck. A
   recheck refused only because requests are kept (rule 3) says nothing about
   the ref, so the earlier answer stands.
10. **The result is the same when nothing runs out.** Every list in the stage's
    result has the same entries in the same order as today, because the order of
    sources decides how the model sees them. With the run's research cache,
    which every review has, the same requests are sent in another order.

### Required first: what approving this accepts

- **Less optional context in some reviews.** When requests run short, early
  changes lose in-range releases and changelogs that they get today, so that
  later changes keep required evidence.
- **Fewer old versions in large Actions groups.** Without one, the review can't
  say whether the update introduces or resolves an advisory. An advisory that
  affects the proposed version is still reported.
- **A stricter verdict for some security fixes.** A release younger than the
  minimum age is exempt from `recentRelease` when it resolves an advisory on the
  current version ([SPEC-advisory-policy](SPEC-advisory-policy.md)). Without the
  old version nothing shows that, so the rule applies: `merge_with_followups` by
  default, or whatever the repository sets, including `do_not_merge`. The review
  can still succeed. This already happens today when an old version isn't found;
  it would happen to more updates in a group.
- **A comparison instead of notes in a narrow case.** When only the requests
  rule 3 keeps are left after the proposed version is found, an Action gets its
  comparison and not its release notes. That happens today for commits; for some
  tags it is new.
- **Neither, in a rarer case.** An Action whose old ref is a tag or a branch,
  and that has no notes, needs up to four requests after its proposed version is
  found, besides the read that shows there are no notes. With exactly three
  left, none are kept, so that read can use the one the comparison needed.
  Before this amendment the comparison could still fit. The reader can't know
  that there are no notes without asking.
- **Neither, when an annotated tag takes the last request.** A tag list longer
  than one page leaves one request for the exact read of the version's tag, but
  an annotated tag needs two. If requests run out between them, the version
  isn't proved, and nothing was kept for the comparison (rule 3). Before this
  amendment the comparison could still fit. Leaving two requests would cost some
  Actions with ordinary tags a version they find today, so the list still leaves
  one. The review fails; it doesn't pass without the evidence.
- **An earlier change's evidence can take a later one's place in the packet.**
  Required evidence that an earlier change used to lose now stays, so when
  packet room is short a later change's may no longer fit. That follows from
  taking changes in order.
- **A transitive change's required lookups now come before a direct change's
  optional ones.** Today's priority puts everything for direct changes first.
- **Required lookups can still run short.** Order adds no requests. A long
  comparison, an Action with many tag pages, or many packages without notes can
  use up the share, and later changes then fail as today.

### Required first: evidence

Measured 2026-12-27 at `8cccc2d5` with throwaway tests on mocked responses, a
run cache, and no research token. Shares are the ones `researchShares` computes.

- **npm.** An update with no notes, a comparison missing a patch, and no
  changelog used 11 GitHub requests for required lookups. Its optional ones used
  4, or 14 with five in-range releases. A review of two direct updates gets 21
  requests, of which registry metadata takes 4. So the first update alone can
  use all of them.
- **Actions.** Every update had release notes and a one-page tag list. "Required"
  and "optional" are requests for each update. The other columns count updates
  with their proposed version and notes, or with their old version.

  | Pin                                     | Required | Optional | Group | Share | Proposed, today | Proposed, two passes | Old, today | Old, two passes |
  | --------------------------------------- | -------- | -------- | ----- | ----- | --------------- | -------------------- | ---------- | --------------- |
  | A commit or exact tag, lightweight tags | 5        | 2        | 6     | 45    | 6               | 6                    | 6          | 6               |
  |                                         |          |          | 10    | 68    | 9               | 10                   | 9          | 9               |
  |                                         |          |          | 20    | 127   | 18              | 20                   | 18         | 13              |
  |                                         |          |          | 38    | 234   | 33              | 38                   | 33         | 22              |
  | A commit with annotated tags, or a `v2` | 6        | 3        | 6     | 45    | 5               | 6                    | 5          | 3               |
  |                                         |          |          | 10    | 68    | 7               | 10                   | 7          | 2               |
  |                                         |          |          | 20    | 127   | 14              | 20                   | 14         | 2               |
  |                                         |          |          | 38    | 234   | 26              | 38                   | 26         | 2               |

  "Today" is `main` before this amendment. The two-pass figures were first
  simulated, and the implementation, run on the same mocks, gives the same
  numbers. Longer tag lists and missing notes cost more.

### Required first: alternatives considered

- **Reserve part of the budget for each change not yet read.** It keeps the
  order, but needs a reservation for every shared limit, each with a size to
  justify and maintain. A reservation also can't know what a comparison will
  cost.
- **Raise the request share.** Its rate is an approved, measured value, and a
  long release history could still use any amount.
- **Drop the in-range and changelog stages.** Simplest, but it loses useful
  context in the small reviews that can afford it.
- **Read both Action refs in the required pass.** The first draft did. With
  release notes the old ref decides nothing required, and reading it would leave
  groups pinned to exact tags no better off than today.
- **Run the optional pass after the advisory and signal stages.** It would also
  protect their time and packet room. Those stages build on the upstream result,
  so this is a larger change. See the deferred list.

### Required first: success criteria

A check that passes on today's per-change loop names the mutation it must fail
on.

- **The fixture in #591.** Two direct npm updates, five in-range releases on the
  first, and notes for the second, at the share that `researchShares` gives two
  direct updates. The second ends as `reviewed`. It fails on `main`. From the
  counts above, the second has 6 requests left, and its notes need 4 to 6.
- With enough budget, no optional request is sent before the last required one,
  for npm, uv, Actions, and a mix. In the mix, old versions come before in-range
  releases. Running one change's optional stages early fails it.
- The same protection holds for a limit other than requests: a first change
  whose release list uses up `maxPages` doesn't cost the second its comparison,
  and neither does a rate limit on the first change's release list. The
  `maxPages` case sets its own limits, since a real review allows as many pages
  as requests.
- An optional source on the first change that fills the packet doesn't cost the
  second its required evidence.
- A stop in the first change's in-range stage leaves every change decided, and
  the review can succeed. This replaces a success criterion of the Answered
  Release Lookup Amendment, and the test that pins it.
- A stop in the last change's comparison starts no optional lookup. The check
  looks for the `skipped` attempts and the unchanged reasons, because a stopped
  reader sends no request either way.
- Each case in rule 6 has a fixture. An optional stage that the stop prevented
  has one `skipped` attempt with the stop's reason, and the change's evidence is
  the same as before the stop. An Action whose only reason is a timeout keeps
  the advice to rerun.
- An optional overflow in one change leaves every other change deep-equal to a
  run without it, whether that change comes before or after. A rollback to a
  mark from the required pass fails this.
- Two changes that each gain an optional source fit a packet limit of exactly
  their final size, and lose only the last source at one byte less. Reusing a
  change's size from before its optional pass fails this.
- An Actions group whose share covers every required lookup but not every old
  version finds every proposed version, for commit pins and for exact tags. The
  old sides without one report `budget` on their vulnerability lookup. It fails
  on `main`, and for exact tags also if the old ref is read in the required pass
  of an update with notes.
- An Action without notes, whose proposed side would otherwise use the last
  requests, still gets its old ref and its comparison, for a commit and for an
  annotated tag. Keeping one request, as today, fails it.
- An Action whose old version doesn't fit the packet keeps its proposed version
  and notes, and the old side reports `budget`. It fails on `main`.
- An old ref or old tag that leads to another commit in the optional pass loses
  only the old version. Skipping that recheck fails it, and so does dropping the
  proposed side.
- An old ref that can't be read gives the same `mapping` attempt and the same
  reasons as on `main`. Recording it as a skip fails it.
- A removed Action's version is found in the required pass. Treating every old
  side as optional fails it.
- A fresh release that resolves an advisory on the current version is exempt
  from `recentRelease` when its old version is found in the optional pass.
  Leaving that version out of the stage's result fails it.
- With enough budget, the result is deep-equal to `main`'s for every existing
  fixture, including the order of every list. The exception is a mock whose
  answer depends on how often a ref was read. With a run cache, the same
  requests are sent. Appending the optional pass's sources at the end fails it.
- No change records more attempts than `limit:research.maxAttempts` allows for.
  Recording both a skip and today's failure for one stage fails it.
- An Action reached with exactly the requests its proposed ref, version, and
  notes need gets the version and the notes, whether the old ref is a commit, a
  lightweight tag, or an annotated tag. Keeping requests while the version is
  looked up fails it.
- A package missing from its registry keeps `missing` and its disposition after
  a stop in the optional pass, in the result of the whole research stage.
  Marking it with the stop's reason fails it.
- A recheck refused for a kept request keeps the proposed version. Treating it
  as a moved ref fails it.
- An Action reached with exactly the kept requests, whose old ref is missing or
  whose comparison is incomplete, gets its notes if a request is left. The
  result has no comparison source and no record of skipped notes. Never reading
  them again fails it. With none left, they aren't read, and the reader isn't
  stopped.

#591 also asks that an Action with a typical number of releases gets its version
within one review's share. The [Actions Tag List
Amendment](#actions-tag-list-amendment) already does that; its deferred list
names the exception, Actions with very long tag lists.

### Required first: text this changes

The approved text below is amended when this is implemented, not before.

- [Answered Release Lookup Amendment](#answered-release-lookup-amendment) rule
  5: the bullet that says changes not reached by a stop in an optional stage are
  `failed`, and the paragraph about #591. The success criterion about a stop in
  the in-range and changelog stages changes the same way.
- [Actions Tag List Amendment](#actions-tag-list-amendment) rule 2, on the
  request kept for the comparison; rule 4, on when refs are rechecked; rule 7,
  where the old side uses the requests left after every change's required
  lookups; and "Large groups" in its deferred list.
- [Discovery, Ranges, and Fallbacks](#discovery-ranges-and-fallbacks): the order
  of stages is per change, across two passes.
- [Packet Projection and Coverage](#packet-projection-and-coverage): the Actions
  evidence that survives an optional result that doesn't fit.
- [SPEC-evidence-coverage](SPEC-evidence-coverage.md) section 1 items 2 and 5:
  what a stop or an overflow in an optional stage costs. Section 3 item 5: the
  priority order applies within each pass.
- The pointer to #591 in [SPEC-limit-register](SPEC-limit-register.md).

### Required first: boundaries

- **Always:** finish every change's required lookups before any optional one,
  and keep required evidence whatever an optional stage does.
- **Ask first:** change a request share or its rate, move another lookup between
  the two passes, or run optional lookups after another research stage.
- **Never:** let an optional stage change a disposition, or record a lookup that
  never started as answered or failed. Notes found under the
  [Other Tag Notes Amendment](#other-tag-notes-amendment) are the one exception.

### Required first: deferred

- **Required lookups that starve each other.** A share for each change, or a cap
  on tag pages, would need its own amendment.
- **What the advisory and signal stages share.** They run after the upstream
  stage and share the research deadline, the packet, and the run's GitHub quota
  with it, so optional upstream context can still cost them. This is so today.
- **More old versions in large groups.** That needs a larger request share, whose
  rate is an approved, measured value.

### Required first: decisions for approval

The maintainer approved all four as recommended on 2026-12-27. The rules above
already follow them.

1. **Is an Action's old version optional, although losing it can make the verdict
   stricter?** Recommended: yes. Keeping it required means the last
   updates in a large group fail instead, and a stricter verdict errs on the
   safe side.
2. **Two passes, or a reservation for each change?** Recommended: two passes
   (rule 1), as #591 suggests.
3. **Does a stop in the optional pass stop blocking success?** Recommended: yes
   (rule 5). Every required lookup has ended by then. This changes the approved
   outcome for changes after the stop, which now have their required evidence.
4. **Does an optional stage that a stop prevented leave the change's reasons
   alone?** Recommended: yes (rule 6). The skip is recorded in the attempts.

## Other Tag Notes Amendment

**Status: approved for execution, 2026-12-29.** Effort tier: L. The maintainer
approved the lookup, the guessed folder, and the wording in rule 6 together,
after a live review in another repository told its reader that no release notes
existed for packages that had them.

### Other tags: problem

The target-release stage tries one tag style for each package. When npm names a
folder it tries `<name>@<version>`, and otherwise `v<version>` and `<version>`.
Many repositories use the other style. Three packages read on 2026-12-29:

| Package                               | npm names a folder | Release tag      | Manifest that matches                      |
| ------------------------------------- | ------------------ | ---------------- | ------------------------------------------ |
| `@tabler/icons-svelte-runes` `3.62.0` | Yes                | `v3.62.0`        | `packages/icons-svelte-runes/package.json` |
| `@tabler/icons` `3.62.0`              | No                 | `v3.62.0`        | `packages/icons/package.json`              |
| `bits-ui` `2.24.3`                    | No                 | `bits-ui@2.24.3` | `packages/bits-ui/package.json`            |

Trying both styles in the required pass was built and withdrawn in
[PR #682](https://github.com/andrewpucci/dependency-update-advisor/pull/682). In
a large group from one repository it used requests that other packages needed.

### Other tags: contract

1. **When.** An npm change whose disposition is `none` or `unlinked` once its
   required lookups end gets one more lookup, for notes only. The comparison,
   the in-range releases, and the changelog still use the usual tags. uv and
   Actions changes don't get it, and neither does a package that has used up
   `limits.coverage.tagCandidates`.
2. **Where.** At most one tag is read. A package whose usual tag is proven,
   without notes, gets no lookup. For any other, it is the first [tag with the
   package's name](#release-names-part-a-more-tag-names) that exists. This table
   gives the tag when none of those is known to exist or the query fails, and the
   folder for every tag:

   | npm names a folder | Usual tags                                | Tag tried                 | Folder                     |
   | ------------------ | ----------------------------------------- | ------------------------- | -------------------------- |
   | Yes                | Any                                       | `v<version>`              | The one npm names          |
   | No                 | One exists, and its root manifest differs | That tag                  | `packages/<unscoped name>` |
   | No                 | None exists                               | `<name>@<version>`        | `packages/<unscoped name>` |
   | No                 | One is proven, without notes              | None; the package is root |                            |

   When npm names no folder, a tag with the package's name exists, and
   `packages/<unscoped name>` has no manifest there, the root is read too.

3. **Proof.** As for every tag: the manifest in that folder, at the tag's commit,
   must have the exact name and version, and the tag is checked again after the
   notes are read. The guessed folder only says where to look.
4. **Order.** These lookups are optional, so none starts until every required
   lookup has ended. They come after the Actions' old versions and before any
   package's in-range releases or changelog, which could use up the requests.
   First one [existence query](#batched-tag-existence-amendment) asks about all
   of their tags. Packages are then read in the order [Part A, rule
   7](#release-names-part-a-more-tag-names) gives. No request share changes.
5. **Result.** Notes kept whole make the change `reviewed`, and its in-range and
   changelog stages are recorded as not needed. Shortened notes make it
   `clipped`, and those stages still run. Anything else, including a stop, a
   refusal, a failure, or notes that don't fit the packet, leaves the change's
   evidence and disposition as they were. It is recorded as one `release`
   attempt with the reason.
6. **Wording.** The comment no longer says the review "found no release notes".
   For `none` it says the review matched none to the version under the tag names
   it tries, and that the project may still have some. The next action says it
   "matched none to" the versions. Neither lists the tags, because the packet
   doesn't carry them.

A package records at most one more `release` attempt, but never more than
`limit:research.maxAttempts` allows for. Only a package with a folder can use
this lookup and also have a proven tag to compare, and it has one usual tag, not
two.

### Other tags: what approving this accepts

- **Another package's notes, in a narrow case.** In a repository that versions
  its packages separately, `v1.2.3` can be one package's release while another
  package's manifest there also says `1.2.3`. The source names its tag.
- **Less later context in some reviews.** These lookups come before in-range
  releases and changelogs, so when requests run short some changes lose those.
- **A sentence that is loose in two rare cases.** When notes were found but
  didn't fit the packet, or this lookup was stopped, the comment still says the
  review matched none. The attempts record the reason.
- **Still missed:** other folders, tag styles the [Release Name Tags
  Amendment](#release-name-tags-amendment) doesn't list, uv packages, and a
  package in a repository npm doesn't name.

### Other tags: success criteria

- Each package shape in the table above ends as `reviewed` with whole notes. It
  fails without this lookup.
- Long notes end as `clipped`, not `none` and not without a disposition.
- A missing manifest, another name, another version, no release, a server error,
  and a rate limit each leave the disposition as it was. Skipping the manifest
  check fails the first three.
- Every one of these lookups comes after the last required lookup and before the
  first in-range or changelog lookup, across all packages. Running each
  package's optional stages together fails it.
- A 45-package release from one repository, reviewed with 0, 15, 30, and 40 other
  packages, leaves the others and every identity proof deep-equal to a run where
  the extra tags don't exist. Looking for the tag in the required pass fails it.
- A stop before this lookup records it once as skipped and changes no evidence.
- Notes that don't fit the packet leave the changes and sources as they were.
- Tags that don't exist cost one query together, not one request each.

## Repository Links Amendment

**Status: approved for execution, 2026-12-29.** Effort tier: L. The maintainer
approved the draft with all four decisions as recommended. It changes the packet
contract, which links are read, and what blocks success. Rule 2 reverses
decision 4 of the [Answered Release Lookup
Amendment](#decisions-for-approval), approved on 2026-12-24.

### Repository links: problem

A live review in another repository changed 164 packages. Measured on 2026-12-29
with every research share raised tenfold, 32 still ended as `failed`, so no
request limit could have let that review succeed:

| Why                                                       | Packages |
| --------------------------------------------------------- | -------- |
| A GitHub link in a form this review refuses               | 27       |
| A repository that was renamed, so GitHub answers with 301 | 3        |
| A link to another host                                    | 1        |
| No link                                                   | 1        |

A rerun gives the same answer for all of them. It isn't only large updates: that
repository's lockfile has 734 packages, and 79 have a link this review refuses.
Two of those are direct dependencies, whose every update fails.

Nearly half of the 164 changes were removals. Each looked for the release notes
of a version that is leaving, and those lookups took requests other packages
needed.

### Repository links: contract

1. **Link forms.** In npm's `repository` field, as a string or as its `url`, these
   also name a GitHub repository, with or without `.git`:

   - `git://github.com/OWNER/REPO`
   - `ssh://git@github.com/OWNER/REPO` and `git+ssh://git@github.com/OWNER/REPO`,
     also with `:` before the owner, unless digits follow it: those are a port
   - `git@github.com:OWNER/REPO`
   - `https://git@github.com/OWNER/REPO` and `http://github.com/OWNER/REPO`, each
     also with `git+` in front. Nothing is read over `http`.
   - Any accepted form, including npm's short ones, followed by `#` and a branch,
     tag, or commit, which is ignored.

   npm's `directory` may start with `./` and end with `/`; both are dropped
   before today's path check. Only the owner, repository, and folder are taken
   from a link. It is never fetched, `git` is the only user name accepted, and a
   password, port, or query is still refused. Links are matched as written,
   but for space around a web URL. Every tag, manifest, and release check is
   unchanged.

2. **`unsourced`.** This new disposition doesn't block success. It needs the
   metadata of every side the change has to have been read, and one of these
   about the target:

   | Case            | What proves it                                                         |
   | --------------- | ---------------------------------------------------------------------- |
   | No link         | The metadata has no repository, or none under a label this spec reads. |
   | Another host    | The link is a valid URL whose host isn't `github.com`.                 |
   | Unreadable form | The link isn't one of the accepted forms.                              |
   | Renamed         | GitHub answered 301 for the repository itself.                         |

   These stay `failed`: two different links, unless both name the same GitHub
   repository, because they may name different projects; a repository
   that GitHub says is missing or private; metadata that wasn't read; and any
   timeout, rate limit, refused permission, spent budget, or malformed answer.
   A renamed repository isn't followed.

3. **Still a gap.** An `unsourced` package keeps its `incompleteEvidence` verdict
   limit, as `none` does. The comment names it and says that npm or PyPI names no
   public GitHub repository this review can read, so its notes weren't looked
   for. The next action is to read the project's own notes, not to rerun CI.
4. **Removals.** An npm or uv removal reads its registry metadata and nothing else
   upstream. It ends as `unneeded`, another new disposition, once that metadata
   is read, and as `failed` otherwise. `unneeded` isn't an evidence gap: it
   neither blocks success nor limits the verdict, and the comment asks nobody to
   read notes for it. Its vulnerability, malware, and policy-signal checks are
   unchanged, and so is an Actions removal.
5. **After a stop.** When the reader stops, a change its registry metadata alone
   decides is still decided, if all of that metadata was read: a removal, and a
   package whose metadata names no repository to read. It sends no request, and
   keeps the identity proofs its vulnerability and malware checks need. Every
   other change the stop kept from being researched stays undecided, so the stop
   still blocks success. All are taken in order, so when the packet is nearly full
   the earlier ones get the room. This changes rule 4 of [Required Lookups
   First](#required-lookups-first-amendment). The maintainer asked for this and
   for the last link forms in rule 1 on 2026-12-29, after the first review.
6. **Limits.** No default changes. The upstream share still counts removals until
   demand is measured again.

### Repository links: what approving this accepts

- **Success for a package whose source nobody could find.** Decision 4 blocked
  this because the reader couldn't tell a missing link from a refused one. Rule
  2 tells them apart from failed reads. A publisher can already avoid `failed`
  by linking a repository with no tags, which ends as `none`, so blocking a
  missing link stops an oversight but not an attacker.
- **`incompleteEvidence: merge` reaches further.** A repository with that setting
  can get a merge recommendation and `success` for an `unsourced` package.
- **More PyPI packages can succeed.** A GitHub link under a label this spec
  doesn't read ends as `unsourced` instead of `failed`.
- **A removal's notes are never read**, even for a direct dependency.
- **A link's branch is ignored.** The tag and manifest checks decide which commit
  the notes describe.

### Repository links: success criteria

- Each form in rule 1 ends as `reviewed` where the plain HTTPS link does, and
  requests the same URLs. Each fails on the current code.
- A password, another user name, a port, a query, a look-alike host such as
  `github.com.example`, an extra path segment, and a `..` in the repository or
  folder each send no GitHub request.
- Each `unsourced` case can reach `success`, and its comment names the package
  and the case's action.
- A conflict between two repositories, a 404 or private repository, a timeout, a
  rate limit, a spent budget, and a malformed answer each still end in
  `failure`. Treating every refused repository as `unsourced` fails this.
- A 301 for a tag, commit, or release, rather than for the repository, is still
  `failed`, and no redirect is followed.
- An npm and a uv removal each send no GitHub upstream request, keep their
  vulnerability and malware results deep-equal to today's, and add no gap.
  Skipping the metadata read loses the identity those checks need, and fails.
- A removal whose metadata can't be read is `failed`.
- After a stop at an earlier package, or while other metadata was being read, a
  removal and an `unsourced` package end as they do without the stop, apart from
  the optional stages it prevented, and no request is added. One whose metadata
  wasn't all read stays undecided.
- Reviews with no removal and no newly accepted link are deep-equal to today's.
- The live review above, measured again with its shares raised, has no `failed`
  upstream lookup. Its request count then sets that repository's limit.

### Repository links: other hosts

Not part of this amendment. Supporting GitLab.com and Codeberg would need its own,
because it adds a source provider. Read on 2026-12-29 without an account:

| What the review needs       | GitLab.com              | Codeberg                  |
| --------------------------- | ----------------------- | ------------------------- |
| Tag resolved to a commit    | Yes                     | Yes                       |
| Manifest with its Git hash  | Yes                     | Yes                       |
| Releases                    | Has an endpoint         | Has an endpoint           |
| Comparison                  | Not tried               | Yes                       |
| Anonymous limit it reported | Yes, without its window | Yes, for each ten minutes |

What it would have us trust:

- **The host, to report tags and files honestly.** This is what the review trusts
  GitHub for today. A Git hash shows a file matches the host's answer, not that
  the host is honest.
- **The publisher's link, no more than today.** A matching manifest doesn't prove
  the npm package was built from that repository. Only a verified provenance
  attestation would, and neither package below has one.
- **More untrusted text in the model's input.** Notes from another host get the
  same handling as GitHub's.

What it would require:

- A fixed list of exact hosts. A link must never choose the host, or a package
  could send the review's requests anywhere. So self-hosted servers stay out.
- No credentials. The GitHub token must never reach another host.
- Separate request, byte, and time shares, and a reader for each host's API,
  redirects, and paging.
- A decision on whether an outage or rate limit there blocks success. Anonymous
  limits may be shared with other jobs on the same runner address.

**Recommendation: not yet.** In that lockfile and update, two packages use another
host. `locate-character` has no GitLab releases and no tag for its latest version.
`http-link-header` has no Codeberg releases, though its tags could be compared.
`unsourced` stops both from blocking. Revisit when a direct dependency has notes
on another host.

### Repository links: decisions for approval

The maintainer approved all four as recommended on 2026-12-29. The rules above
already follow them.

1. **Does a package with no readable GitHub repository stop blocking success?**
   Recommended: yes (rule 2). This reverses the earlier decision 4.
2. **Is a renamed repository `unsourced`, or followed?** Recommended: `unsourced`.
   Following it would read more notes, but needs a redirect rule of its own, since
   an old name can be taken over by someone else.
3. **Do removals skip release notes and stop counting as a gap?** Recommended: yes
   (rule 4).
4. **Do other hosts wait?** Recommended: yes.

### Repository links: text this changes

- This spec: requirement 2 of [Inputs and Handoff](#inputs-and-handoff), the link
  forms in [Eligible Sources and Identity](#eligible-sources-and-identity), the
  removal rule in [Discovery, Ranges, and
  Fallbacks](#discovery-ranges-and-fallbacks), and rules 1, 3, and 7, the list of
  packages that still fail, the missing-link success criterion, and decision 4 of
  the Answered Release Lookup Amendment.
- [SPEC-review-packet](SPEC-review-packet.md): two more dispositions.
- [SPEC-decision-units](SPEC-decision-units.md) and
  [SPEC-advisory-policy](SPEC-advisory-policy.md): `unneeded` isn't a gap.
- [SPEC-comment-experience](SPEC-comment-experience.md),
  [SPEC-evidence-coverage](SPEC-evidence-coverage.md), and
  [SPEC-decision-brief](SPEC-decision-brief.md): `unsourced` is one more answered
  case.
- [SPEC-limit-register](SPEC-limit-register.md): the packet floor carries the
  longer disposition.

## Release Name Tags Amendment

**Status: Part A approved for execution, 2027-01-01, and implemented by
[#696](https://github.com/andrewpucci/dependency-update-advisor/issues/696).
Part B approved for planning, 2026-12-31, and not implemented.** Effort tier: L.
The parts are [A, more tag names](#release-names-part-a-more-tag-names), and [B,
notes shared with platform
packages](#release-names-part-b-notes-shared-with-platform-packages). Part B
makes an exception to approved text in
[SPEC-evidence-coverage](SPEC-evidence-coverage.md#boundaries); see [decision
1](#release-names-decisions-for-approval). Plan and execution approval remain
separate gates.

### Release names: problem

A live review in another repository said it matched no release notes for
`oxlint` and 19 of its platform packages. The notes exist, under
`oxlint_v1.100.0`. This review tries only `oxlint@1.100.0` and `v1.100.0`. The
[Other Tag Notes Amendment](#other-tag-notes-amendment) lists other tag styles
as still missed.

Measured on 2026-12-31 over the 819 package versions in two npm lockfiles, using
npm metadata and each repository's public tags: 100 have a tag ending in their
version, but none under a name this review tries. Some of those tags belong to
another package in the repository. This table leaves those out. Each package
version is counted once. `<short>` is the name without its scope.

| Tag style            | Example               | Package versions | Manifest matches | And has notes |
| -------------------- | --------------------- | ---------------- | ---------------- | ------------- |
| `<short>-v<version>` | `eslint-scope-v9.1.3` | 28               | 28               | 28            |
| `<short>_v<version>` | `oxlint_v1.99.0`      | 3                | 3                | 3             |
| `<short>@<version>`  | `pluginutils@1.0.1`   | 3                | 3                | 3             |
| `<short>/<version>`  | `gen-mapping/0.3.13`  | 4                | 4                | 0             |
| `<version>`          | `2.5.0`               | 3                | 0                | 0             |

The last row is packages for which npm names a folder. Without one, the required
lookups already try `<version>`.

One of the 28, `eslint-visitor-keys` `5.0.1`, isn't among the 100, because its
repository also has a `v5.0.1` tag. Five of the 34 in the first three rows have
their manifest at the repository root, where the Other Tag Notes Amendment never
looks.

Tag names alone don't fix platform packages. npm says
`@oxlint/binding-darwin-arm64` is in `npm/oxlint`, but the manifest there names
`oxlint`, so the proof rightly refuses it. In the same lockfiles, 113 platform
package versions are listed by a main package that has notes, and 92 of them
name the main package's folder as their own.

### Release names: Part A, more tag names

This replaces the tags and folders in rule 2 of the Other Tag Notes Amendment.
Its rules on when the lookup runs, its result, and its wording stay. Rule 7 adds
to its order. The last row of its table stays too: a package with no npm folder
whose usual tag is proven, but has no notes, gets no lookup.

1. **Names.** The lookup considers these tags, in this order:

   1. `<name>@<version>`
   2. `<short>@<version>`
   3. `<short>-v<version>`
   4. `<short>_v<version>`
   5. When npm names a folder, `v<version>`. Otherwise, the usual tag that
      exists and whose root manifest is another package, if there is one.

   A tag the required lookups tried is left out, except the usual tag in item 5,
   which is read again in another folder. Names that carry the package come
   first because `v<version>` can be another package's release.

2. **One tag is read.** One [existence query](#batched-tag-existence-amendment)
   pass asks about every name of every package about to have this lookup. The
   first name the query says exists is the only one read. If its proof or notes
   fail, no later name is tried.
3. **When the query can't answer.** A name without an answer is passed over. If
   no name is known to exist, or this query answers none of the names a package
   still needs, the one tag the Other Tag Notes Amendment would try is handled as
   today: read over REST if it has no answer, and recorded as `missing` if it
   doesn't exist. A stop records that same tag as skipped.
4. **Folder.** When npm names a folder, only that folder is read. Otherwise
   `packages/<short>` is read. If that has no manifest, the root is read too,
   but only when the query said the tag exists and it isn't the usual tag in
   item 5, whose root manifest was already refused. The root read adds at most
   one request to a lookup, and none after a failed query.
5. **Proof.** Unchanged: the manifest at the tag's commit must have the exact
   name and version, and the tag is checked again after the notes are read.
6. **Attempts.** Unchanged: a package records at most one more `release`
   attempt.
7. **Order.** After the query, the reads the Other Tag Notes Amendment would also
   make go first: each package whose tag is the one it would try, in the folder
   it would read. Then come packages read under any other tag, and the root reads
   that rule 4 adds. Each round keeps the packages' order. So when requests run
   short, a large group that newly finds its notes can't take the requests of
   packages read as before. Only the query itself can cost them more. A stop
   before a package's root read begins records its tag as skipped; the read that
   meets the stop is recorded as unavailable. The maintainer approved reading
   those packages first on 2027-01-01, after Part A was built.

### Release names: Part B, notes shared with platform packages

1. **Owner.** An npm change in the same review is a package's owner when all of
   these hold for their proposed versions:

   - Both have the same version.
   - The owner's npm metadata for that version lists the package in
     `optionalDependencies` at exactly that version, not a range.
   - Both packages' npm metadata name the same GitHub repository. Their folders
     may differ.
   - No change in the review meets the three conditions above for the owner. So
     two packages that list each other have no owner.

   Both documents are already read, so this costs no request.

2. **What is shared.** Only release notes that the owner's own lookups proved,
   never a comparison, a version in between, or a changelog.
3. **When.** Only for a package whose disposition is `none` or `unlinked` once
   the required lookups end. The other-tag pass then runs in this order:

   1. Packages without an owner have their lookup under Part A.
   2. Each package with an owner takes its notes. With several owners, the first
      in research order that has notes is used. This needs no request, so after
      a stop in either pass it still happens for packages that were already
      decided.
   3. A package that got no notes has its own lookup under Part A. Its tags are
      asked about only now.

   A share that finds nothing records no attempt.

4. **One source.** The owner's release source gains the package in `memberIds`
   and `subjects`, so the notes are kept once. A source holds the owner and as
   many others as `limit:packet.listEntries` leaves. The inventory readers split
   longer lists into several sources; this doesn't, because each copy would
   repeat the notes. A package past the limit, or one that doesn't fit the
   packet, keeps the evidence it had and goes to step 3 of rule 3.
5. **Result.** The package is `reviewed` when the shared source is whole and
   `clipped` when it is shortened, whatever the owner's disposition. An owner
   can be `reviewed` for its comparison while its notes are shortened. Either
   way, the package's in-range and changelog stages are recorded as not needed,
   because the owner's read the same repository. The package records one
   `release` attempt, at the owner's tag.
6. **When evidence is reverted.** A package whose research is reverted, for any
   reason, leaves the source's `memberIds` and `subjects`. The source stays
   while any package is left, including when the owner is the one reverted.
7. **Wording.** Every npm release source, shared or not, starts its title and
   its text with the name and version of the package the tag was proven for,
   before the text is shortened. Sharing then changes only `memberIds` and
   `subjects`, so it can't shorten notes that were whole. The model's input and
   the comment's full links take the title from the source, so they name the
   owner even when it is in another batch or was reverted. Where the comment
   uses a short label instead, such as "proposed release", a release source
   whose title starts with another package's name and version is linked by its
   title. The packet needs no new field.
8. **Nothing else is shared.** Vulnerability, malware, install-script,
   publisher, license, and publish-time checks stay each package's own.

### Release names: what approving this accepts

- **Part B trusts npm metadata for the link.** The commit at the owner's tag
  proves the owner, not the platform package. The manifest at `oxlint_v1.100.0`
  lists no optional dependencies; the release process adds them when it
  publishes. So the link rests on what the publishers say on npm: the owner
  lists the package, and the package names the owner's repository.
- **Notes that may not mention the package.** A change to one platform build may
  be missing from the owner's notes, and the review still counts it as
  `reviewed`.
- **Less later context in some reviews**, as in the Other Tag Notes Amendment: a
  root manifest read can take a request an in-range release would have used.
- **Notes lost in a narrow case.** A package that gets its notes from
  `v<version>` today loses them if a tag with its name also exists, but has no
  notes or fails its proof, or if requests run out before its turn in the second
  round.
- **Slightly less room for notes.** Each npm release source spends a few more
  bytes on its package's name, so notes at the edge of the cap can become
  `clipped`.
- **More names in each query.** A package asks about up to five names, not one.
  Past `limit:upstream.tagExistence.maxCandidatesPerQuery`, that is another
  query, which counts as one request.
- **Still missed:** `<short>/<version>` tags, which had no notes; a package
  whose manifest at the tag has another name or version, as for `typescript`
  `7.1.2`, and so its platform packages; a related package its sibling doesn't
  list, such as `@oxlint/plugins`; an owner outside the review; and uv packages.
- **In-range releases and changelogs still use the usual tags.** Notes at the
  target satisfy the review, so this matters only when they are missing or
  clipped.

### Release names: success criteria

Part A:

- Each style in the first three rows of the table ends as `reviewed`, with its
  manifest in the named folder, in `packages/<short>`, and at the root. Each
  fails on the current code.
- With both `<short>-v<version>` and `v<version>` present, the first is read.
  Trying `v<version>` first fails it.
- A `core-v1.2.3` tag whose manifest is another package's `core` leaves the
  disposition as it was. Skipping the manifest check fails it.
- When the first existing tag fails its proof, no other tag is read and one
  attempt is recorded. Trying each name in turn fails it.
- A failed query sends no more REST requests than the current code does. Reading
  the root after one fails it.
- When the query answers only for a later name, that name is read.
- A usual tag whose root manifest is another package is still read in
  `packages/<short>`. Leaving out every tag already tried fails it.
- A root package whose usual tag is proven without notes still gets no lookup.
- The 45-package criterion of the Other Tag Notes Amendment still holds.
- With a 45-package release under `<short>-v<version>` listed first and too few
  requests for every package, 10 other packages whose notes are under
  `v<version>` all end as `reviewed`. Reading in the given order fails it. The
  same holds with 30 packages at their repositories' root under `<name>@<version>`
  listed first, and with the 10 under `<name>@<version>` in `packages/<short>`.
  Reading each root right after its folder fails it.

Part B:

- An owner found only under `<short>_v<version>` and its 19 platform packages
  all end as `reviewed` with one release source. The other-tag pass asks about
  and reads no tag for the 19. Sharing before the owner's lookup fails it, and
  so does copying the source.
- Each of these leaves the package without the owner's notes: another version, a
  version range in `optionalDependencies`, a listing under `dependencies`,
  another repository, an owner with no notes, an owner with only a comparison,
  and an owner that has an owner itself. Dropping any one check fails its case.
- A malware finding on a platform package is reported as before, and a failed
  malware lookup for it still blocks success.
- The member past `limit:packet.listEntries`, and one that doesn't fit, keep
  their evidence and get their own lookup. Dropping the owner's evidence leaves
  the other packages' citations valid.
- With a shortened release source and a complete comparison, the owner is
  `reviewed` and its platform packages are `clipped`, and the packet is valid.
  Copying the owner's disposition fails it.
- When a platform package is reverted, to fit the packet or as malformed, and
  the owner is kept, the package is in neither of the source's lists. A batch
  without another member of the source has none of the notes. Leaving it in
  `memberIds` fails it.
- Notes that just fit whole for an owner stay whole when they are shared. Adding
  the owner's name only when sharing fails it.
- The comment and the model's input name the owner wherever they give shared
  notes, including in follow-ups, in finding lines, and in a batch the owner
  isn't in.
- After a stop in either pass, a package already decided whose owner has notes
  still gets them.
- A package with shared notes, whole or shortened, has no in-range or changelog
  lookup.

Before the default changes, `npm run measure:demand` is run again and its
upstream requests are compared with the current code's.

Part A was measured this way on 2027-01-01, at `6c9d9b45` against `main` at
`1ce7a6ef`, on two real updates: PR #554 here, and one in another repository.
#554 stands in for #579, the later pull request for the same group. The command
measures only a head with a CI run that Dependabot started, and #579's head is a
maintainer's commit.

| Count                 | #554, `main` | #554, Part A | Other, `main` | Other, Part A |
| --------------------- | ------------ | ------------ | ------------- | ------------- |
| Upstream requests     | 148          | 156          | 57            | 60            |
| GraphQL requests, all | 3            | 5            | 2             | 2             |
| `reviewed`            | 20           | 20           | 15            | 15            |
| `clipped`             | 5            | 7            | 1             | 2             |
| `none`                | 54           | 52           | 20            | 19            |
| `unlinked`            | 12           | 12           | 0             | 0             |
| `unneeded`            | 15           | 15           | 0             | 0             |

No run reached its upstream request share, and no stage was cut short. The
reports hold totals, not package names, so they show no loss but can't rule out
one package's loss hidden by another's gain. Neither update ran short of
requests, so the order in rule 7 is covered only by tests. Part B hasn't been
measured.

### Release names: decisions for approval

The maintainer approved both parts as recommended on 2026-12-31. The rules above
already follow these decisions.

1. **May a platform package use its owner's notes?** Recommended: yes, under
   Part B only. This reverses approved text in
   [SPEC-evidence-coverage](SPEC-evidence-coverage.md), which now says:

   - Under Never: "share results between members without each member's own
     proof".
   - Under Ask first: "whether an unchecked sibling of a checked release subject
     may count as checked".
   - In section 2, item 4: each package "still proves its own package/repository
     correspondence and target".
   - As an open question, whether a platform sibling with the same repository,
     version, and publisher can rely on the checked member. "Fail-secure says no
     today."

   Part B's proof is the owner's exact listing and the package's own repository
   link, which is weaker than a manifest. It doesn't require the same publisher,
   because that would rule out most of these packages. In the 113 measured, the
   publisher's name always matched. But 102 were published through trusted
   publishing, where the name is only `GitHub Actions` and every package had a
   different configuration ID from its owner. An exact match would leave 11.

   If the answer is no, Part A can go ahead alone: `oxlint` gets its notes, and
   its platform packages stay a gap.

2. **Are the three named styles enough?** Recommended: yes. All 34 tags measured
   in them had notes, and none of the 7 in the other two styles did.
3. **Is only the first existing tag read?** Recommended: yes. Reading more would
   raise the requests and attempts each package can use, for a case the
   measurement didn't find.

### Release names: text this changes

The approved text below is amended when each part is implemented, not before.
Part A's is amended.

- This spec: rule 2, the "Still missed" line, and the guessed folder in the
  [Other Tag Notes Amendment](#other-tag-notes-amendment); and "new tag naming
  rules" in the deferred list of the [Answered Release Lookup
  Amendment](#answered-release-lookup-amendment). For Part B, also its meanings
  of `reviewed` and `clipped`, and the attribution row for target releases in
  [Discovery, Ranges, and Fallbacks](#discovery-ranges-and-fallbacks).
- For Part B, [SPEC-evidence-coverage](SPEC-evidence-coverage.md): the four
  passages in decision 1, and what happens to a shared source when evidence is
  reverted.
- For Part B, [SPEC-review-packet](SPEC-review-packet.md): a release source with
  several members. [SPEC-comment-experience](SPEC-comment-experience.md): the
  wording in rule 7, including its rule that follow-ups use short labels and not
  source titles.
- The register text of `limit:research.maxAttempts`, which describes the one
  extra tag, and for Part B that of `limit:packet.listEntries`, which says
  longer member lists are split. Their values stay.
- Tests in `src/evidence/upstream-passes.test.ts` that fix today's order of
  tags. The plan lists them.

[npm-repository]: https://docs.npmjs.com/cli/v11/configuring-npm/package-json#repository
