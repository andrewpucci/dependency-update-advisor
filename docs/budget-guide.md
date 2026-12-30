# Budget guide

This guide lists the review budget settings an adopter can change. They live
in two places: the fields under `limits` in `.github/dependabot-review.json`,
and the reusable workflow input `job_timeout_minutes`, which the calling
workflow sets (see [Workflow input](#workflow-input)).

The published [schemas/review-config-v1.json](../schemas/review-config-v1.json)
gives the field names and types. The register in
[src/limits.ts](../src/limits.ts) holds every default and bound.
Each entry gives its basis. This page is generated from the register
(`npm run limits:guide`). `npm run check:limits` fails when the two differ.

A `limits` field you leave out uses the default shown here, and follows that
default if a later release changes it. A field you set keeps your value.

## Terms used below

- When a review reaches a setting, it stops that work and marks what it
  skipped as "Not checked within the review's limits". The effects below
  record this as reason `budget`.
- The review packet is the evidence the review assembles for the model and
  its report. Its size cap, `limit:packet.bytes`, shares the runner's memory
  with the evidence the readers keep. When the packet is too large, optional
  evidence is dropped first, and a packet that still doesn't fit is rejected.
- A reader fetches one kind of evidence, such as your repository files,
  lockfiles, npm registry data, security advisories or release notes.
- A unit is a group of related dependency changes that the review decides on
  together. The model assesses units in batches, one batch per call.
- Quota is your `GITHUB_TOKEN`'s GitHub API request quota.

## How the settings are checked

The rules below apply to the fields under `limits`. The workflow input has its
own rules, under [Workflow input](#workflow-input).

- Every field is a whole number, at least 1.
- The review never goes past a setting. When it reaches one, it stops that
  work as the setting says below, and keeps the results it already has.
- The bounds are worked out at your settings, not at the defaults. Lowering
  one setting can lower the bound of another, so a default you left unset can
  become invalid. Set both fields in that case.
- Settings that share a joint maximum must sum to no more than it.
- Every combination must leave the packet cap (`limit:packet.bytes`) at
  or above its floor (`limit:packet.floorBytes`).
- No derived value may become zero or negative at your settings.
- A config that breaks any bound fails with category `limits`. The error
  names the `field`, the broken register entry as `bound`, and the other
  settings that share it as `with`; an unset one is marked `(default)`. It
  never repeats your value. Nothing is clamped: the review does not run with
  a changed value.
- The reviewer sizes its heap before it reads your config, at the defaults
  (`limit:runner.relaunchHeapBytes`). Lowering a setting never gives the
  review more heap than that.
- Settings do not apply to the reads that load the config file itself.

## Coverage

### `limits.coverage.packetChanges`

- Register entry: `limit:packet.changes`.
- Default: 160.
- Minimum: 1.
- Maximum: `limit:packet.changesMax`: 558 with every other setting at its
  default.
- Derived from the job timeout: its bounds derive from `job_timeout_minutes`.
- Why change it: Raise it when PRs you want reviewed are rejected for having too
  many changes, at the cost of run time and model calls. Raise
  `limits.analysis.maxCalls` with it: each call carries at most
  `limit:analysis.maxUnits` units, and units past the last call go unassessed
  (call_budget). Lower it to stop spending run time and model calls on very
  large PRs; a PR over it is rejected whole, never reviewed in part.
- What happens when the review reaches it: The packet is rejected with budget on
  changes, counted before reference resolution, and no usable packet is
  returned.

### `limits.coverage.excerptCodeUnits`

- Register entry: `limit:packet.excerptCodeUnits`.
- Default: 500 code units.
- Minimum: 1.
- Maximum: `limit:packet.excerptCodeUnitsMax`: 1,256 code units with every other
  setting at its default.
- Why change it: Raise it when the model needs to see more of how your code uses
  a dependency to judge a change, at the cost of sending more of your source to
  the model provider and more model input per call. Lower it to disclose less of
  your source.
- What happens when the review reaches it: An over-long excerpt rejects the
  context with budget on context. Policy signals mark an over-long known value
  as truncated and drop it.

### `limits.coverage.pipSpellings`

- Register entry: `limit:advisory.discovery.spellingCeiling`.
- Default: 243.
- Minimum: 1.
- Maximum: `limit:advisory.discovery.spellingCeilingMax`: 19,683 with every
  other setting at its default.
- Why change it: Raise it when Python packages with many separators in their
  names, such as dashes, dots and underscores, are reported unsupported, at the
  cost of advisory requests (`limit:evidence.allocation.advisory.maxRequests`)
  and time. Each extra separator needs about three times the setting, so a raise
  covers fewer names than it suggests. Lower it to spend fewer advisory requests
  on such names.
- What happens when the review reaches it: A name whose separators give more
  spellings than the setting allows is unsupported before any request.

### `limits.coverage.npmRoots`

- Register entry: `limit:w2.npm.maxRoots`.
- Default: 10.
- Minimum: 1.
- Maximum: `limit:dependabot.maxRoots`: 256 with every other setting at its
  default.
- Why change it: Raise it when PRs change more npm package directories than it
  reads, at the cost of quota and time from `limits.githubRequests.session`.
  Lower it to spend less on PRs that touch many directories; directories past it
  are not read, and the review says so.
- What happens when the review reaches it: Roots past the cap are not read; a
  budget gap is recorded for the whole inventory and the first sorted roots are
  kept.

### `limits.coverage.workflows`

- Register entry: `limit:w2.actions.maxWorkflows`.
- Default: 20.
- Minimum: 1.
- Maximum: `limit:w2.actions.maxWorkflowsMax`: 59 with every other setting at
  its default.
- Why change it: Raise it when PRs change more workflow files than it reads; a
  large raise can need `limits.githubRequests.session` raised too, since its
  maximum derives from that. Lower it to read fewer workflow files per PR,
  saving quota and time; files past it are skipped, and the review says so.
- What happens when the review reaches it: Files past the cap are not read, are
  recorded as skipped, and add a budget gap; changes from files already read are
  kept.

### `limits.coverage.uvRoots`

- Register entry: `limit:w2.uv.maxRoots`.
- Default: 20.
- Minimum: 1.
- Maximum: `limit:dependabot.maxRoots`: 256 with every other setting at its
  default.
- Why change it: Raise it when PRs change more uv projects than it reads, at the
  cost of quota and time from `limits.githubRequests.session`; each project
  costs its pyproject.toml and uv.lock reads. Lower it to spend less on PRs that
  touch many Python projects; projects past it are not read, and the review says
  so.
- What happens when the review reaches it: Configured roots above the cap make
  the uv reader's input invalid; discovered roots past the cap are not read and
  each adds a budget gap.

### `limits.coverage.sourceFileBytes`

- Register entry: `limit:context.maxSourceFileBytes`.
- Default: 65,536 bytes (64 KiB).
- Minimum: 1.
- Maximum: `limit:snapshot.maxBlobBytes`: 760,689 bytes with every other setting
  at its default.
- Why change it: Raise it when source files you want scanned for how your code
  uses a dependency are skipped as too large (file-byte-limit), at the cost of
  repository reads and memory per file. Lower it to skip large files and save
  both.
- What happens when the review reaches it: A file over the cap is not used:
  reason file-byte-limit is recorded, no facts come from it, status is partial,
  and other files are still scanned.

### `limits.coverage.sourceReadBytes`

- Register entry: `limit:context.maxTotalSourceReadBytes`.
- Default: 1,048,576 bytes (1 MiB).
- Minimum: 1.
- Maximum: `limit:evidence.allocation.transport.snapshot.maxTotalBytes`:
  9,437,184 bytes (9 MiB) with every other setting at its default.
- Why change it: Raise it when the scan of your source stops (total-read-limit)
  before it reaches the files you want, at the cost of repository reads; it
  can't exceed `limits.evidenceBytes.snapshot`. Lower it to read fewer source
  files.
- What happens when the review reaches it: When the setting's budget is spent,
  later files are not read. Reason total-read-limit is recorded and collection
  stops; facts already found are kept (partial).

### `limits.coverage.tagCandidates`

- Register entry: `limit:research.maxTagCandidates`.
- Default: 100.
- Minimum: 1.
- Maximum: `limit:evidence.allocation.upstream.maxRequests`: 240 with every
  other setting at its default.
- Why change it: Raise it when release notes go unchecked for packages with long
  release histories, at the cost of quota, CPU and time; it can't exceed
  `limits.githubRequests.upstream`. Lower it to spend less on matching releases
  in such repositories. For GitHub Actions it counts only the version tags on
  the updated commit, so it rarely matters there.
- What happens when the review reaches it: For a package, the candidate past the
  cap fails with reason budget. For an Action, no candidate is read and that
  version is unknown with reason budget. Research goes on.

## Evidence time

### `limits.evidence.deadlineMs`

- Register entry: `limit:evidence.envelope.totalTimeoutMs`.
- Default: 240,000 milliseconds (4 minutes).
- Minimum: 1.
- Maximum: `limit:job.maxEvidenceDeadlineMs`, which is 533,516 milliseconds at
  the defaults. Another bound, a joint maximum or the packet floor, is reached
  first: 411,170 milliseconds with every other setting at its default.
- Derived from the job timeout: its bounds derive from `job_timeout_minutes`,
  and `job_timeout_minutes`'s minimum derives from it.
- Why change it: Raise it when evidence is not checked within the review's
  limits because research ran out of time, at the cost of run time; a longer
  deadline can need a larger `job_timeout_minutes`. Lower it to end research
  sooner and shorten reviews, with more evidence left unchecked.
- What happens when the review reaches it: Once the time is spent, a reader's
  next request is refused with budget or cut off with timeout, and the evidence
  already collected is kept.

## GitHub requests

- Each of these caps the GitHub requests one reader makes with your
  `GITHUB_TOKEN`. They share `limit:github.token.requestCapMax` (see [Joint
  maximums](#joint-maximums)), so raising one can mean lowering another.

### `limits.githubRequests.snapshot`

- Register entry: `limit:evidence.allocation.transport.snapshot.maxRequests`.
- Default: 200.
- Minimum: `limit:snapshot.fixedReads`, which is 7 at the defaults.
- Maximum: `limit:github.token.requestCapMax`, shared with other settings (see
  [Joint maximums](#joint-maximums)): 488 with every other setting at its
  default.
- Why change it: Raise it when the review can't read all the repository files it
  needs, as happens with deep paths, at the cost of quota. Lower it to spend
  less quota reading your repository.
- What happens when the review reaches it: The read past the share is refused
  with budget before any request is sent.

### `limits.githubRequests.session`

- Register entry: `limit:evidence.allocation.session.maxRequests`.
- Default: 160.
- Minimum: 1.
- Maximum: `limit:github.token.requestCapMax`, shared with other settings (see
  [Joint maximums](#joint-maximums)): 448 with every other setting at its
  default.
- Why change it: Raise it when the review can't read all of a PR's lockfiles and
  workflow files, at the cost of quota; it must leave room for
  `limit:w2.session.maxPages` file-list pages. Lower it to spend less quota on
  them, with fewer of the PR's package changes found.
- What happens when the review reaches it: The request past the cap returns
  budget and no request is sent; other readers are not borrowed from.

### `limits.githubRequests.upstream`

- Register entry: `limit:evidence.allocation.upstream.maxRequests`.
- Default: 240.
- Minimum: 1.
- Maximum: `limit:github.token.requestCapMax`, shared with other settings (see
  [Joint maximums](#joint-maximums)): 528 with every other setting at its
  default.
- Why change it: Raise it when a review ends incomplete because upstream lookups
  ran out of requests, on a PR of any size, at the cost of quota and time. Lower
  it to spend less quota on release notes. It is also the maximum of
  `limits.coverage.tagCandidates`.
- What happens when the review reaches it: What the lookups a review requires
  can use, whatever the size of the change; optional ones stop at the scaled
  upstream request share, whose ceiling this is. The upstream reader stops with
  budget at whichever applies, and the stage keeps the evidence already
  gathered.

### `limits.githubRequests.signalsUpstream`

- Register entry:
  `limit:evidence.allocation.signals.readers.upstream.maxRequests`.
- Default: 16.
- Minimum: 1.
- Maximum: `limit:github.token.requestCapMax`, shared with other settings (see
  [Joint maximums](#joint-maximums)): 304 with every other setting at its
  default.
- Why change it: Raise it when GitHub Actions upstream checks go unchecked on
  PRs that update many actions, at the cost of quota. Lower it to spend less
  quota on them.
- What happens when the review reaches it: The request past the cap returns
  budget and the upstream reader stops.

## Evidence bytes

- Each of these caps how much evidence one reader reads or keeps. Unless its
  section says otherwise, that evidence sits in the runner's memory, and memory
  the readers leave unused raises the review packet's cap, `limit:packet.bytes`,
  so a large PR keeps more of its optional evidence.
- Settings listed together under [Joint maximums](#joint-maximums) share one
  maximum, so raising one can mean lowering another.

### `limits.evidenceBytes.snapshot`

- Register entry: `limit:evidence.allocation.transport.snapshot.maxTotalBytes`.
- Default: 9,437,184 bytes (9 MiB).
- Minimum: 1.
- Maximum: `limit:runner.maxEvidenceRetainedBytes`, shared with other settings
  (see [Joint maximums](#joint-maximums)): 66,196,586 bytes with every other
  setting at its default.
- Why change it: Raise it when the review can't read all the repository files it
  needs on a large repository. Lower it to leave more memory for the review
  packet.
- What happens when the review reaches it: A read that would pass the share's
  remaining bytes returns budget and is not returned as available; the freshness
  share is unaffected.

### `limits.evidenceBytes.session`

- Register entry: `limit:evidence.allocation.session.maxTotalBytes`.
- Default: 12,582,912 bytes (12 MiB).
- Minimum: `limit:w2.session.maxResponseBytes`, which is 1,048,576 bytes (1 MiB)
  at the defaults.
- Maximum: `limit:runner.maxEvidenceRetainedBytes`, shared with other settings
  (see [Joint maximums](#joint-maximums)): 69,342,314 bytes with every other
  setting at its default.
- Why change it: Raise it when the review stops reading a PR's lockfiles or
  workflow files because they are large. Lower it to leave more memory for the
  review packet.
- What happens when the review reaches it: A response past the share's remaining
  bytes returns budget and the reader stops; other shares are unaffected.

### `limits.evidenceBytes.registry`

- Register entry: `limit:evidence.allocation.registry.maxTotalBytes`.
- Default: 4,194,304 bytes (4 MiB).
- Minimum: `limit:evidence.envelope.maxResponseBytes`, which is 1,048,576 bytes
  (1 MiB) at the defaults.
- Maximum: `limit:runner.maxEvidenceRetainedBytes`, shared with other settings
  (see [Joint maximums](#joint-maximums)): 32,058,687 bytes with every other
  setting at its default.
- Why change it: Raise it when npm package details are not checked within the
  review's limits. Lower it to leave more memory for the review packet.
- What happens when the review reaches it: A response past the share's remaining
  bytes returns budget and the reader stops; other shares are unaffected.

### `limits.evidenceBytes.advisory`

- Register entry: `limit:evidence.allocation.advisory.maxTotalBytes`.
- Default: 5,242,880 bytes (5 MiB).
- Minimum: 1.
- Maximum: `limit:runner.maxEvidenceRetainedBytes`, shared with other settings
  (see [Joint maximums](#joint-maximums)): 33,107,263 bytes with every other
  setting at its default.
- Why change it: Raise it when security advisories are not checked within the
  review's limits. Lower it to leave more memory for the review packet.
- What happens when the review reaches it: A response past the share's remaining
  bytes is refused with budget and the advisory reader stops.

### `limits.evidenceBytes.malwareSignal`

- Register entry:
  `limit:evidence.allocation.signals.readers.malware.maxTotalBytes`.
- Default: 1,572,864 bytes (1,536 KiB).
- Minimum: 1.
- Maximum: `limit:runner.maxEvidenceRetainedBytes`, shared with other settings
  (see [Joint maximums](#joint-maximums)): 29,437,247 bytes with every other
  setting at its default.
- Why change it: Raise it when the malware check is not completed within the
  review's limits. Lower it to leave more memory for the review packet.
- What happens when the review reaches it: A response past the share's remaining
  bytes returns budget and the reader stops.

### `limits.evidenceBytes.publishTimeSignal`

- Register entry:
  `limit:evidence.allocation.signals.readers.publishTimes.maxTotalBytes`.
- Default: 44,697,205 bytes at the defaults. Left out, it follows its maximum at
  your settings, so a setting that lowers the maximum lowers it too.
- Minimum: 1.
- Maximum: `limit:signals.publishTimes.maxTotalBytesMax`: 44,697,205 bytes with
  every other setting at its default.
- Why change it: This setting caps time, not memory. To give the npm release-age
  check more time, raise `limits.evidence.deadlineMs`: left unset, this setting
  follows its maximum, which the evidence deadline sets. Lower it to cap the
  time that check spends on large npm packages; fewer packages then get a
  verified release age.
- What happens when the review reaches it: A response past the share's remaining
  bytes returns budget and the reader stops.

### `limits.evidenceBytes.registrySignal`

- Register entry:
  `limit:evidence.allocation.signals.readers.registry.maxTotalBytes`.
- Default: 2,097,152 bytes (2 MiB).
- Minimum: 1.
- Maximum: `limit:runner.maxEvidenceRetainedBytes`, shared with other settings
  (see [Joint maximums](#joint-maximums)): 29,961,535 bytes with every other
  setting at its default.
- Why change it: Raise it when npm registry policy checks are not completed
  within the review's limits. Lower it to leave more memory for the review
  packet.
- What happens when the review reaches it: A response past the share's remaining
  bytes returns budget and the reader stops.

### `limits.evidenceBytes.upstreamSignal`

- Register entry:
  `limit:evidence.allocation.signals.readers.upstream.maxTotalBytes`.
- Default: 1,048,576 bytes (1 MiB).
- Minimum: `limit:evidence.envelope.maxResponseBytes`, which is 1,048,576 bytes
  (1 MiB) at the defaults.
- Maximum: `limit:runner.maxEvidenceRetainedBytes`, shared with other settings
  (see [Joint maximums](#joint-maximums)): 28,912,959 bytes with every other
  setting at its default.
- Why change it: Raise it when GitHub Actions upstream checks stop on large
  responses. Lower it to leave more memory for the review packet.
- What happens when the review reaches it: A response past the share's remaining
  bytes is refused with budget and the upstream reader stops.

### `limits.evidenceBytes.sessionRetained`

- Register entry: `limit:w2.session.maxRetainedBytes`.
- Default: 2,000,000 bytes.
- Minimum: 1.
- Maximum: `limit:runner.maxEvidenceRetainedBytes`, shared with other settings
  (see [Joint maximums](#joint-maximums)): 58,759,402 bytes with every other
  setting at its default.
- Why change it: Raise it when the review stops reading a PR's files because it
  has kept as much as this allows. Lower it to leave more memory for the review
  packet.
- What happens when the review reaches it: A single retained result that does
  not fit throws budget and marks the session stopped; a collection that
  overflows keeps the prefix that fits and reports budget.

### `limits.evidenceBytes.npmRetained`

- Register entry: `limit:w2.npm.maxRetainedBytes`.
- Default: 2,000,000 bytes.
- Minimum: 1.
- Maximum: `limit:runner.maxEvidenceRetainedBytes`, shared with other settings
  (see [Joint maximums](#joint-maximums)): 58,759,402 bytes with every other
  setting at its default.
- Why change it: Raise it when the list of a PR's npm package changes is cut
  short. Lower it to leave more memory for the review packet.
- What happens when the review reaches it: The inventory is trimmed to the
  longest prefix that fits with a budget gap; if no prefix fits the result is
  unavailable with reason budget.

### `limits.evidenceBytes.actionsRetained`

- Register entry: `limit:w2.actions.maxRetainedBytes`.
- Default: 2,000,000 bytes.
- Minimum: 1.
- Maximum: `limit:runner.maxEvidenceRetainedBytes`, shared with other settings
  (see [Joint maximums](#joint-maximums)): 58,759,402 bytes with every other
  setting at its default.
- Why change it: Raise it when the list of a PR's GitHub Actions changes is cut
  short. Lower it to leave more memory for the review packet.
- What happens when the review reaches it: The inventory is trimmed to the
  longest prefix that fits with a budget gap; if no prefix fits the result is
  unavailable with reason budget.

### `limits.evidenceBytes.uvRetained`

- Register entry: `limit:w2.uv.maxRetainedBytes`.
- Default: 1,000,000 bytes.
- Minimum: 1.
- Maximum: `limit:runner.maxEvidenceRetainedBytes`, shared with other settings
  (see [Joint maximums](#joint-maximums)): 57,759,402 bytes with every other
  setting at its default.
- Why change it: Raise it when the list of a PR's uv package changes is cut
  short. Lower it to leave more memory for the review packet.
- What happens when the review reaches it: The metadata is trimmed to the
  longest fitting root prefix with explicit budget gaps; if no prefix fits the
  result is unavailable with reason budget.

### `limits.evidenceBytes.graphRetained`

- Register entry: `limit:w2.graph.maxRetainedBytes`.
- Default: 2,000,000 bytes.
- Minimum: 1.
- Maximum: `limit:runner.maxEvidenceRetainedBytes`, shared with other settings
  (see [Joint maximums](#joint-maximums)): 58,759,402 bytes with every other
  setting at its default.
- Why change it: Raise it when the review can't work out how the changed
  packages depend on each other, or drops the proof of how they do. Lower it to
  leave more memory for the review packet.
- What happens when the review reaches it: Input over the cap throws budget; an
  output that cannot fit is unavailable with reason budget; optional proofs are
  dropped first and scope records kept.

## Model analysis

### `limits.analysis.maxUnits`

- Register entry: `limit:analysis.maxUnits`.
- Default: 8.
- Minimum: 1.
- Maximum: `limit:packet.changes`: 160 with every other setting at its default.
- Why change it: Raise it to review a PR in fewer model calls, if your model
  handles larger batches without cut-off replies. Lower it when replies are cut
  off: smaller batches are less likely to reach the completion budget, but take
  more calls, and so more cost and time under `limits.analysis.maxCalls`.
- What happens when the review reaches it: Batches are packed to at most this
  many units; the rest become separate batches. A prepared batch with more units
  is refused. A reply is refused when it has more rows than the request's units.

### `limits.analysis.completionTokens`

- Register entry: `limit:analysis.completionTokens`.
- Default: 16,384 tokens.
- Minimum: 1.
- Maximum: `limit:analysis.completionTokensMax`: 65,237 tokens with every other
  setting at its default.
- Why change it: Raise it when a model that reasons at length has its replies
  cut off. Each raise costs more output per call, which you pay for, and more
  memory per reply in flight, which shrinks the review packet; it also leaves
  less room for the request (`limit:analysis.requestBytes`). Lower it to cap the
  output, and so the cost, of each call.
- What happens when the review reaches it: A reply that reaches the cap ends
  with finish_reason length and is reported truncated. The batch splits toward
  single units, and results from other batches are kept.

### `limits.analysis.requestTimeoutMs`

- Register entry: `limit:analysis.requestTimeoutMs`.
- Default: 240,000 milliseconds (4 minutes).
- Minimum: 1.
- Maximum: `limit:job.maxAnalysisTimeMs`: 533,516 milliseconds with every other
  setting at its default.
- Derived from the job timeout: its bounds derive from `job_timeout_minutes`,
  and `job_timeout_minutes`'s minimum derives from it.
- Why change it: Raise it when your model's calls fail with deadline before they
  reply, at the cost of more analysis time lost when a call hangs. Lower it so a
  hung call wastes less time; calls slower than it fail. A call never outlasts
  `limit:job.maxAnalysisTimeMs`, which derives from the job timeout.
- What happens when the review reaches it: The call is aborted at the earlier of
  the timeout and the remaining analysis time. It is reported failed with
  category deadline and yields no assessments.

### `limits.analysis.maxCalls`

- Register entry: `limit:analysis.maxCalls`.
- Default: 32.
- Minimum: 1.
- Maximum: `limit:analysis.maxCallsMax`: 300 with every other setting at its
  default.
- Why change it: Raise it when reviews leave units unassessed with call_budget
  and the extra calls are worth their cost. Lower it to cap model cost per
  review; large PRs then leave more units unassessed.
- What happens when the review reaches it: Once the cap is dispatched no more
  are sent. The remaining units are recorded unattempted with category
  call_budget, and earlier assessments are kept. The cap can also stop the one
  retry of a rejected reply: those units stay rejected with their first category
  and do not report call_budget.

### `limits.analysis.maxConcurrentCalls`

- Register entry: `limit:analysis.maxConcurrentCalls`.
- Default: 2.
- Minimum: 1.
- Maximum: `limit:analysis.maxConcurrentCallsMax`: 7 with every other setting at
  its default.
- Why change it: Raise it to finish analysis sooner on a provider that allows
  more calls at once, at the cost of memory per reply in flight, which shrinks
  the review packet. Lower it to stay within your provider's rate limits or to
  leave more memory for the packet; analysis then takes longer.
- What happens when the review reaches it: No new call starts while this many
  are in flight. Final records do not depend on completion order.

## Workflow input

- The input is `job_timeout_minutes`, set under `with:` in the caller's job that
  uses the reusable workflow, not in `.github/dependabot-review.json`. It works
  with or without a config file.
- Its value must be at or above the larger of two lower bounds: the floor, which
  holds at any settings, and the minimum, which is worked out at your settings.
- The workflow declares the input as a number, so GitHub handles a value that is
  not one. The workflow passes it to the action as `job-timeout-minutes`, and
  the action's messages use that name.
- A fraction, or a number above the maximum or below the floor, stops the job
  before any read. The action writes `dependabot-review: job-timeout-minutes
  input invalid; no review ran.` when the input is the only invalid runtime
  input, and otherwise `dependabot-review: runtime configuration invalid; no
  review ran.`.
- A value below the minimum fails the review config with category `limits`,
  naming the input. A low input fails on the input, never on a `limits` field
  left unset.
- The reads that load the config file run within the input's job time, unlike
  the `limits` fields, which do not apply to those reads.

### `job_timeout_minutes`

- Register entry: `limit:workflow.dependabotReview.review.timeoutMinutes`.
- Default: 21 minutes.
- Floor: `limit:job.timeoutFloorMinutes`, which is 9 minutes at the defaults; it
  holds at any settings.
- Minimum: `limit:job.timeoutMinMinutes`, which is 17 minutes at the defaults.
- Maximum: `limit:job.timeoutMaxMinutes`: 59 minutes with every other setting at
  its default.
- Settings whose bounds derive from it: `limits.coverage.packetChanges`,
  `limits.evidence.deadlineMs`, `limits.analysis.requestTimeoutMs`.
- Fields its minimum derives from: `limits.evidence.deadlineMs`,
  `limits.analysis.requestTimeoutMs`.
- Why change it: Raise it when reviews hit the job timeout before evidence or
  analysis finish, at the cost of more Actions minutes and a longer wait for a
  slow review. Lower it to cap the Actions minutes a slow review can spend;
  evidence and analysis then get less time. Raising `limits.evidence.deadlineMs`
  or `limits.analysis.requestTimeoutMs` can raise its minimum.
- What happens when the review reaches it: The runner cancels the job when the
  timeout passes; the pipeline derives its job budget from this value less the
  app-token step, so its deadlines are set to end before it.

## Joint maximums

`limit:github.token.requestCapMax`, 904 at the defaults, bounds the sum of:

- `limits.githubRequests.snapshot`
- `limits.githubRequests.session`
- `limits.githubRequests.upstream`
- `limits.githubRequests.signalsUpstream`

`limit:runner.maxEvidenceRetainedBytes`, 101,935,274 bytes at the defaults,
bounds the sum of:

- `limits.evidenceBytes.snapshot`
- `limits.evidenceBytes.session`
- `limits.evidenceBytes.registry`
- `limits.evidenceBytes.advisory`
- `limits.evidenceBytes.malwareSignal`
- `limits.evidenceBytes.registrySignal`
- `limits.evidenceBytes.upstreamSignal`
- `limits.evidenceBytes.sessionRetained`
- `limits.evidenceBytes.npmRetained`
- `limits.evidenceBytes.actionsRetained`
- `limits.evidenceBytes.uvRetained`
- `limits.evidenceBytes.graphRetained`
