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
- Default: 128.
- Minimum: 1.
- Maximum: `limit:packet.changesMax`: 561 with every other setting at its
  default.
- Derived from the job timeout: its bounds derive from `job_timeout_minutes`.
- Why change it: Lower it to reject large PRs with budget rather than spend run
  time and model calls on them; a PR over it is never reviewed in part. Raise it
  so larger PRs get a review, at more run time and model cost. Raising it needs
  `limits.analysis.maxCalls` raised too: a call analyses at most
  `limit:analysis.maxUnits` units, so a review with more units than its calls
  can carry leaves the rest without a model assessment (call_budget).
- What happens when the review reaches it: The packet is rejected with budget on
  changes, counted before reference resolution, and no usable packet is
  returned.

### `limits.coverage.excerptCodeUnits`

- Register entry: `limit:packet.excerptCodeUnits`.
- Default: 500 code units.
- Minimum: 1.
- Maximum: `limit:packet.excerptCodeUnitsMax`: 1,260 code units with every other
  setting at its default.
- Why change it: Lower it to disclose less of your source to the model provider
  and send less model input per call. Raise it when the model needs more of each
  usage to judge a change, at the cost of more source disclosed and more model
  input.
- What happens when the review reaches it: An over-long excerpt rejects the
  context with budget on context. Policy signals mark an over-long known value
  as truncated and drop it.

### `limits.coverage.pipSpellings`

- Register entry: `limit:advisory.discovery.spellingCeiling`.
- Default: 243.
- Minimum: 1.
- Maximum: `limit:advisory.discovery.spellingCeilingMax`: 19,683 with every
  other setting at its default.
- Why change it: Lower it to spend less of the advisory request share
  (`limit:evidence.allocation.advisory.maxRequests`) and time on Python names
  with many separators; more of those names are then unsupported. Raise it when
  PyPI names in your PRs are unsupported for having too many spellings, at the
  cost of advisory requests and time. Each separator multiplies a name's
  spellings, so a raise covers few more separators than it suggests.
- What happens when the review reaches it: A name whose separators give more
  spellings than the setting allows is unsupported before any request.

### `limits.coverage.npmRoots`

- Register entry: `limit:w2.npm.maxRoots`.
- Default: 10.
- Minimum: 1.
- Maximum: `limit:dependabot.maxRoots`: 256 with every other setting at its
  default.
- Why change it: Lower it to spend fewer session requests and less time on PRs
  that touch many npm package directories; roots past it are not read and the
  inventory records a budget gap. Raise it when PRs change more npm roots than
  it reads, at the cost of GITHUB_TOKEN quota and time; each root's lockfile
  reads come from `limits.githubRequests.session`.
- What happens when the review reaches it: Roots past the cap are not read; a
  budget gap is recorded for the whole inventory and the first sorted roots are
  kept.

### `limits.coverage.workflows`

- Register entry: `limit:w2.actions.maxWorkflows`.
- Default: 20.
- Minimum: 1.
- Maximum: `limit:w2.actions.maxWorkflowsMax`: 59 with every other setting at
  its default.
- Why change it: Lower it to read fewer workflow files per PR, saving session
  requests and time; files past it are recorded as skipped with a budget gap.
  Raise it when PRs change more workflow files than it reads. Its maximum
  derives from `limits.githubRequests.session`, so a large raise can need that
  raised too.
- What happens when the review reaches it: Files past the cap are not read, are
  recorded as skipped, and add a budget gap; changes from files already read are
  kept.

### `limits.coverage.uvRoots`

- Register entry: `limit:w2.uv.maxRoots`.
- Default: 20.
- Minimum: 1.
- Maximum: `limit:dependabot.maxRoots`: 256 with every other setting at its
  default.
- Why change it: Lower it to spend fewer session requests and less time on PRs
  that touch many Python projects; roots past it are not read and each adds a
  budget gap. Raise it when PRs change more uv roots than it reads, at the cost
  of GITHUB_TOKEN quota and time; each root's pyproject.toml and uv.lock reads
  come from `limits.githubRequests.session`.
- What happens when the review reaches it: Configured roots above the cap make
  the uv reader's input invalid; discovered roots past the cap are not read and
  each adds a budget gap.

### `limits.coverage.sourceFileBytes`

- Register entry: `limit:context.maxSourceFileBytes`.
- Default: 65,536 bytes (64 KiB).
- Minimum: 1.
- Maximum: `limit:snapshot.maxBlobBytes`: 760,689 bytes with every other setting
  at its default.
- Why change it: Lower it to skip large source files, saving snapshot bytes and
  heap per file; more files are then left unused with file-byte-limit. Raise it
  when files you want scanned for facts are left unused with file-byte-limit, at
  the cost of snapshot bytes and heap per file.
- What happens when the review reaches it: A file over the cap is not used:
  reason file-byte-limit is recorded, no facts come from it, status is partial,
  and other files are still scanned.

### `limits.coverage.sourceReadBytes`

- Register entry: `limit:context.maxTotalSourceReadBytes`.
- Default: 1,048,576 bytes (1 MiB).
- Minimum: 1.
- Maximum: `limit:evidence.allocation.transport.snapshot.maxTotalBytes`:
  9,437,184 bytes (9 MiB) with every other setting at its default.
- Why change it: Lower it to read fewer source files for facts, saving snapshot
  bytes; collection then stops earlier with total-read-limit. Raise it when
  collection stops with total-read-limit before it reaches the files you want
  scanned, at the cost of snapshot bytes. Its maximum is
  `limits.evidenceBytes.snapshot`.
- What happens when the review reaches it: When the setting's budget is spent,
  later files are not read. Reason total-read-limit is recorded and collection
  stops; facts already found are kept (partial).

### `limits.coverage.tagCandidates`

- Register entry: `limit:research.maxTagCandidates`.
- Default: 100.
- Minimum: 1.
- Maximum: `limit:evidence.allocation.upstream.maxRequests`: 240 with every
  other setting at its default.
- Why change it: Lower it to spend less GITHUB_TOKEN quota, CPU and time
  matching releases in repositories with long release histories; the upstream
  stage then stops with budget sooner. Raise it when upstream research stops
  with budget on repositories with many releases, at the cost of quota, CPU and
  time.
- What happens when the review reaches it: The candidate past the cap fails with
  reason budget; the upstream stage stops with that reason.

## Evidence time

### `limits.evidence.deadlineMs`

- Register entry: `limit:evidence.envelope.totalTimeoutMs`.
- Default: 240,000 milliseconds (4 minutes).
- Minimum: 1.
- Maximum: `limit:job.maxEvidenceDeadlineMs`, which is 528,101 milliseconds at
  the defaults. Another bound, a joint maximum or the packet floor, is reached
  first: 425,902 milliseconds with every other setting at its default.
- Derived from the job timeout: its bounds derive from `job_timeout_minutes`,
  and `job_timeout_minutes`'s minimum derives from it.
- Why change it: Lower it to end research sooner and shorten each review;
  readers then stop earlier and more evidence is missing. Raise it when research
  stops at the deadline before readers finish, at the cost of run time. A longer
  deadline can need a larger `job_timeout_minutes`.
- What happens when the review reaches it: Once the time is spent, a reader's
  next request is refused with budget or cut off with timeout, and the evidence
  already collected is kept.

## GitHub requests

### `limits.githubRequests.snapshot`

- Register entry: `limit:evidence.allocation.transport.snapshot.maxRequests`.
- Default: 200.
- Minimum: `limit:snapshot.fixedReads`, which is 7 at the defaults.
- Maximum: `limit:github.token.requestCapMax`, shared with other settings (see
  [Joint maximums](#joint-maximums)): 567 with every other setting at its
  default.
- Why change it: Lower it to spend less of your GITHUB_TOKEN quota reading the
  repository snapshot; a repository with deep paths then has snapshot reads
  refused with budget. Raise it when snapshot reads stop with budget, at the
  cost of quota. It shares `limit:github.token.requestCapMax` with the other
  `limits.githubRequests` fields, so raising it can mean lowering one of them.
- What happens when the review reaches it: The read past the share is refused
  with budget before any request is sent.

### `limits.githubRequests.session`

- Register entry: `limit:evidence.allocation.session.maxRequests`.
- Default: 160.
- Minimum: 1.
- Maximum: `limit:github.token.requestCapMax`, shared with other settings (see
  [Joint maximums](#joint-maximums)): 527 with every other setting at its
  default.
- Why change it: Lower it to spend less of your GITHUB_TOKEN quota reading the
  PR's lockfiles and workflow files; the session reader then stops with budget
  sooner and less of the change is inventoried. Raise it when the session reader
  stops with budget, at the cost of quota. It must leave room for
  `limit:w2.session.maxPages` file-list pages. It shares
  `limit:github.token.requestCapMax` with the other `limits.githubRequests`
  fields, so raising it can mean lowering one of them.
- What happens when the review reaches it: The request past the cap returns
  budget and no request is sent; other readers are not borrowed from.

### `limits.githubRequests.upstream`

- Register entry: `limit:evidence.allocation.upstream.maxRequests`.
- Default: 240.
- Minimum: 1.
- Maximum: `limit:github.token.requestCapMax`, shared with other settings (see
  [Joint maximums](#joint-maximums)): 607 with every other setting at its
  default.
- Why change it: Lower it to spend less of your GITHUB_TOKEN quota on upstream
  research for large groups; the upstream reader then stops with budget sooner
  and fewer members get upstream evidence. Raise it when upstream research stops
  with budget, at the cost of quota and time. It is also the maximum of
  `limits.coverage.tagCandidates`. It shares `limit:github.token.requestCapMax`
  with the other `limits.githubRequests` fields, so raising it can mean lowering
  one of them.
- What happens when the review reaches it: The ceiling of the scaled upstream
  request share; the upstream reader stops with budget at the share, and the
  stage keeps the evidence already gathered.

### `limits.githubRequests.signalsUpstream`

- Register entry:
  `limit:evidence.allocation.signals.readers.upstream.maxRequests`.
- Default: 16.
- Minimum: 1.
- Maximum: `limit:github.token.requestCapMax`, shared with other settings (see
  [Joint maximums](#joint-maximums)): 383 with every other setting at its
  default.
- Why change it: Lower it to spend less of your GITHUB_TOKEN quota on GitHub
  Actions upstream reads in the signals stage; that reader then stops with
  budget sooner on PRs that change many actions. Raise it when that reader stops
  with budget, at the cost of quota. It shares
  `limit:github.token.requestCapMax` with the other `limits.githubRequests`
  fields, so raising it can mean lowering one of them.
- What happens when the review reaches it: The request past the cap returns
  budget and the upstream reader stops.

## Evidence bytes

### `limits.evidenceBytes.snapshot`

- Register entry: `limit:evidence.allocation.transport.snapshot.maxTotalBytes`.
- Default: 9,437,184 bytes (9 MiB).
- Minimum: 1.
- Maximum: `limit:runner.maxEvidenceRetainedBytes`, shared with other settings
  (see [Joint maximums](#joint-maximums)): 71,101,768 bytes with every other
  setting at its default.
- Why change it: Lower it to leave more runner heap for the packet; a large
  repository's snapshot reads then stop with budget sooner. Raise it when
  snapshot reads stop with budget on a large repository. A larger value spends
  more evidence-phase heap, which lowers `limit:packet.bytes`, and it shares
  `limit:runner.maxEvidenceRetainedBytes` with the other byte settings listed
  there, so raising it can mean lowering one of them.
- What happens when the review reaches it: A read that would pass the share's
  remaining bytes returns budget and is not returned as available; the freshness
  share is unaffected.

### `limits.evidenceBytes.session`

- Register entry: `limit:evidence.allocation.session.maxTotalBytes`.
- Default: 12,582,912 bytes (12 MiB).
- Minimum: `limit:w2.session.maxResponseBytes`, which is 1,048,576 bytes (1 MiB)
  at the defaults.
- Maximum: `limit:runner.maxEvidenceRetainedBytes`, shared with other settings
  (see [Joint maximums](#joint-maximums)): 74,247,496 bytes with every other
  setting at its default.
- Why change it: Lower it to leave more runner heap for the packet; the GitHub
  session reader then stops with budget sooner. Raise it when the session reader
  stops with budget on large lockfiles or workflow files. A larger value spends
  more evidence-phase heap, which lowers `limit:packet.bytes`, and it shares
  `limit:runner.maxEvidenceRetainedBytes` with the other byte settings listed
  there, so raising it can mean lowering one of them.
- What happens when the review reaches it: A response past the share's remaining
  bytes returns budget and the reader stops; other shares are unaffected.

### `limits.evidenceBytes.registry`

- Register entry: `limit:evidence.allocation.registry.maxTotalBytes`.
- Default: 4,194,304 bytes (4 MiB).
- Minimum: `limit:evidence.envelope.maxResponseBytes`, which is 1,048,576 bytes
  (1 MiB) at the defaults.
- Maximum: `limit:runner.maxEvidenceRetainedBytes`, shared with other settings
  (see [Joint maximums](#joint-maximums)): 34,473,106 bytes with every other
  setting at its default.
- Why change it: Lower it to leave more runner heap for the packet; npm registry
  detail reads then stop with budget sooner. Raise it when npm registry detail
  reads stop with budget. A larger value spends more evidence-phase heap, which
  lowers `limit:packet.bytes`, and it shares
  `limit:runner.maxEvidenceRetainedBytes` with the other byte settings listed
  there, so raising it can mean lowering one of them.
- What happens when the review reaches it: A response past the share's remaining
  bytes returns budget and the reader stops; other shares are unaffected.

### `limits.evidenceBytes.advisory`

- Register entry: `limit:evidence.allocation.advisory.maxTotalBytes`.
- Default: 5,242,880 bytes (5 MiB).
- Minimum: 1.
- Maximum: `limit:runner.maxEvidenceRetainedBytes`, shared with other settings
  (see [Joint maximums](#joint-maximums)): 35,521,682 bytes with every other
  setting at its default.
- Why change it: Lower it to leave more runner heap for the packet; advisory
  reads then stop with budget sooner. Raise it when advisory reads stop with
  budget. A larger value spends more evidence-phase heap, which lowers
  `limit:packet.bytes`, and it shares `limit:runner.maxEvidenceRetainedBytes`
  with the other byte settings listed there, so raising it can mean lowering one
  of them.
- What happens when the review reaches it: A response past the share's remaining
  bytes is refused with budget and the advisory reader stops.

### `limits.evidenceBytes.malwareSignal`

- Register entry:
  `limit:evidence.allocation.signals.readers.malware.maxTotalBytes`.
- Default: 1,572,864 bytes (1,536 KiB).
- Minimum: 1.
- Maximum: `limit:runner.maxEvidenceRetainedBytes`, shared with other settings
  (see [Joint maximums](#joint-maximums)): 31,851,666 bytes with every other
  setting at its default.
- Why change it: Lower it to leave more runner heap for the packet; malware
  signal reads then stop with budget sooner. Raise it when the malware signal
  reader stops with budget. A larger value spends more evidence-phase heap,
  which lowers `limit:packet.bytes`, and it shares
  `limit:runner.maxEvidenceRetainedBytes` with the other byte settings listed
  there, so raising it can mean lowering one of them.
- What happens when the review reaches it: A response past the share's remaining
  bytes returns budget and the reader stops.

### `limits.evidenceBytes.publishTimeSignal`

- Register entry:
  `limit:evidence.allocation.signals.readers.publishTimes.maxTotalBytes`.
- Default: 24,310,282 bytes at the defaults. Left out, it follows its maximum at
  your settings, so a setting that lowers the maximum lowers it too.
- Minimum: 1.
- Maximum: `limit:signals.publishTimes.maxTotalBytesMax`: 24,310,282 bytes with
  every other setting at its default.
- Why change it: Lower it to cap the time the npm publish-time reader spends
  parsing packuments; fewer npm members then get a verified release age. Left
  unset it follows its maximum, which the evidence deadline sets through
  `limit:research.maxWork`, so to give the reader more, raise
  `limits.evidence.deadlineMs` rather than this setting.
- What happens when the review reaches it: A response past the share's remaining
  bytes returns budget and the reader stops.

### `limits.evidenceBytes.registrySignal`

- Register entry:
  `limit:evidence.allocation.signals.readers.registry.maxTotalBytes`.
- Default: 2,097,152 bytes (2 MiB).
- Minimum: 1.
- Maximum: `limit:runner.maxEvidenceRetainedBytes`, shared with other settings
  (see [Joint maximums](#joint-maximums)): 32,375,954 bytes with every other
  setting at its default.
- Why change it: Lower it to leave more runner heap for the packet; npm registry
  policy reads then stop with budget sooner. Raise it when the npm registry
  policy reader stops with budget. A larger value spends more evidence-phase
  heap, which lowers `limit:packet.bytes`, and it shares
  `limit:runner.maxEvidenceRetainedBytes` with the other byte settings listed
  there, so raising it can mean lowering one of them.
- What happens when the review reaches it: A response past the share's remaining
  bytes returns budget and the reader stops.

### `limits.evidenceBytes.upstreamSignal`

- Register entry:
  `limit:evidence.allocation.signals.readers.upstream.maxTotalBytes`.
- Default: 1,048,576 bytes (1 MiB).
- Minimum: `limit:evidence.envelope.maxResponseBytes`, which is 1,048,576 bytes
  (1 MiB) at the defaults.
- Maximum: `limit:runner.maxEvidenceRetainedBytes`, shared with other settings
  (see [Joint maximums](#joint-maximums)): 31,327,378 bytes with every other
  setting at its default.
- Why change it: Lower it to leave more runner heap for the packet; GitHub
  Actions upstream signal reads then stop with budget sooner. Raise it when the
  GitHub Actions upstream signal reader stops with budget. A larger value spends
  more evidence-phase heap, which lowers `limit:packet.bytes`, and it shares
  `limit:runner.maxEvidenceRetainedBytes` with the other byte settings listed
  there, so raising it can mean lowering one of them.
- What happens when the review reaches it: A response past the share's remaining
  bytes is refused with budget and the upstream reader stops.

### `limits.evidenceBytes.sessionRetained`

- Register entry: `limit:w2.session.maxRetainedBytes`.
- Default: 2,000,000 bytes.
- Minimum: 1.
- Maximum: `limit:runner.maxEvidenceRetainedBytes`, shared with other settings
  (see [Joint maximums](#joint-maximums)): 63,664,584 bytes with every other
  setting at its default.
- Why change it: Lower it to leave more runner heap for the packet; the session
  then stops with budget sooner when its kept results fill the setting. Raise it
  when the session stops with budget because its kept results fill the setting.
  A larger value spends more evidence-phase heap, which lowers
  `limit:packet.bytes`, and it shares `limit:runner.maxEvidenceRetainedBytes`
  with the other byte settings listed there, so raising it can mean lowering one
  of them.
- What happens when the review reaches it: A single retained result that does
  not fit throws budget and marks the session stopped; a collection that
  overflows keeps the prefix that fits and reports budget.

### `limits.evidenceBytes.npmRetained`

- Register entry: `limit:w2.npm.maxRetainedBytes`.
- Default: 2,000,000 bytes.
- Minimum: 1.
- Maximum: `limit:runner.maxEvidenceRetainedBytes`, shared with other settings
  (see [Joint maximums](#joint-maximums)): 63,664,584 bytes with every other
  setting at its default.
- Why change it: Lower it to leave more runner heap for the packet; a large npm
  inventory is then trimmed with a budget gap sooner. Raise it when the npm
  inventory is trimmed with a budget gap. A larger value spends more
  evidence-phase heap, which lowers `limit:packet.bytes`, and it shares
  `limit:runner.maxEvidenceRetainedBytes` with the other byte settings listed
  there, so raising it can mean lowering one of them.
- What happens when the review reaches it: The inventory is trimmed to the
  longest prefix that fits with a budget gap; if no prefix fits the result is
  unavailable with reason budget.

### `limits.evidenceBytes.actionsRetained`

- Register entry: `limit:w2.actions.maxRetainedBytes`.
- Default: 2,000,000 bytes.
- Minimum: 1.
- Maximum: `limit:runner.maxEvidenceRetainedBytes`, shared with other settings
  (see [Joint maximums](#joint-maximums)): 63,664,584 bytes with every other
  setting at its default.
- Why change it: Lower it to leave more runner heap for the packet; a large
  Actions inventory is then trimmed with a budget gap sooner. Raise it when the
  Actions inventory is trimmed with a budget gap. A larger value spends more
  evidence-phase heap, which lowers `limit:packet.bytes`, and it shares
  `limit:runner.maxEvidenceRetainedBytes` with the other byte settings listed
  there, so raising it can mean lowering one of them.
- What happens when the review reaches it: The inventory is trimmed to the
  longest prefix that fits with a budget gap; if no prefix fits the result is
  unavailable with reason budget.

### `limits.evidenceBytes.uvRetained`

- Register entry: `limit:w2.uv.maxRetainedBytes`.
- Default: 1,000,000 bytes.
- Minimum: 1.
- Maximum: `limit:runner.maxEvidenceRetainedBytes`, shared with other settings
  (see [Joint maximums](#joint-maximums)): 62,664,584 bytes with every other
  setting at its default.
- Why change it: Lower it to leave more runner heap for the packet; uv metadata
  is then trimmed with budget gaps sooner. Raise it when uv metadata is trimmed
  with budget gaps. A larger value spends more evidence-phase heap, which lowers
  `limit:packet.bytes`, and it shares `limit:runner.maxEvidenceRetainedBytes`
  with the other byte settings listed there, so raising it can mean lowering one
  of them.
- What happens when the review reaches it: The metadata is trimmed to the
  longest fitting root prefix with explicit budget gaps; if no prefix fits the
  result is unavailable with reason budget.

### `limits.evidenceBytes.graphRetained`

- Register entry: `limit:w2.graph.maxRetainedBytes`.
- Default: 2,000,000 bytes.
- Minimum: 1.
- Maximum: `limit:runner.maxEvidenceRetainedBytes`, shared with other settings
  (see [Joint maximums](#joint-maximums)): 63,664,584 bytes with every other
  setting at its default.
- Why change it: Lower it to leave more runner heap for the packet; the graph
  stage then drops optional proofs, or returns unavailable with budget, sooner.
  Raise it when the graph stage drops proofs or returns unavailable with budget.
  A larger value spends more evidence-phase heap, which lowers
  `limit:packet.bytes`, and it shares `limit:runner.maxEvidenceRetainedBytes`
  with the other byte settings listed there, so raising it can mean lowering one
  of them.
- What happens when the review reaches it: Input over the cap throws budget; an
  output that cannot fit is unavailable with reason budget; optional proofs are
  dropped first and scope records kept.

## Model analysis

### `limits.analysis.maxUnits`

- Register entry: `limit:analysis.maxUnits`.
- Default: 8.
- Minimum: 1.
- Maximum: `limit:packet.changes`: 128 with every other setting at its default.
- Why change it: Lower it to put fewer units in each model call, which lowers
  the risk that a reply is cut off at the completion budget but makes more
  calls, at more cost and run time under `limits.analysis.maxCalls`. Raise it to
  analyse a PR in fewer calls when your model handles larger batches without
  truncated replies.
- What happens when the review reaches it: Batches are packed to at most this
  many units; the rest become separate batches. A prepared batch with more units
  is refused. A reply is refused when it has more rows than the request's units.

### `limits.analysis.completionTokens`

- Register entry: `limit:analysis.completionTokens`.
- Default: 16,384 tokens.
- Minimum: 1.
- Maximum: `limit:analysis.completionTokensMax`: 66,765 tokens with every other
  setting at its default.
- Why change it: Lower it to cap the output, and so the cost, of each model
  call; a reply that reaches it is reported truncated and its batch splits.
  Raise it when a model that reasons at length reports truncated replies, at the
  cost of output you pay for, a smaller request (`limit:analysis.requestBytes`)
  and more heap per reply in flight, which lowers `limit:packet.bytes`.
- What happens when the review reaches it: A reply that reaches the cap ends
  with finish_reason length and is reported truncated. The batch splits toward
  single units, and results from other batches are kept.

### `limits.analysis.requestTimeoutMs`

- Register entry: `limit:analysis.requestTimeoutMs`.
- Default: 240,000 milliseconds (4 minutes).
- Minimum: 1.
- Maximum: `limit:job.maxAnalysisTimeMs`: 528,101 milliseconds with every other
  setting at its default.
- Derived from the job timeout: its bounds derive from `job_timeout_minutes`,
  and `job_timeout_minutes`'s minimum derives from it.
- Why change it: Lower it so one hung call wastes less of the analysis time;
  calls slower than it fail with deadline. Raise it when your model's calls fail
  with deadline before they reply, at the cost of more analysis time lost to a
  hung call. A call never outlasts `limit:job.maxAnalysisTimeMs`, which derives
  from the job timeout.
- What happens when the review reaches it: The call is aborted at the earlier of
  the timeout and the remaining analysis time. It is reported failed with
  category deadline and yields no assessments.

### `limits.analysis.maxCalls`

- Register entry: `limit:analysis.maxCalls`.
- Default: 32.
- Minimum: 1.
- Maximum: `limit:analysis.maxCallsMax`: 240 with every other setting at its
  default.
- Why change it: Lower it to cap model cost per review. A large PR then leaves
  more units without an assessment (call_budget). Raise it when reviews report
  call_budget and the extra calls are worth their cost.
- What happens when the review reaches it: Once the cap is dispatched no more
  are sent. The remaining units are recorded unattempted with category
  call_budget, and earlier assessments are kept.

### `limits.analysis.maxConcurrentCalls`

- Register entry: `limit:analysis.maxConcurrentCalls`.
- Default: 2.
- Minimum: 1.
- Maximum: `limit:analysis.maxConcurrentCallsMax`: 8 with every other setting at
  its default.
- Why change it: Lower it to hold fewer replies in runner heap at once, which
  leaves more for the packet (`limit:packet.bytes`), or to stay within your
  provider's rate limits; analysis then takes longer. Raise it to finish
  analysis sooner on a provider that allows more calls in flight, at the cost of
  heap per reply in flight.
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
- Default: 18 minutes.
- Floor: `limit:job.timeoutFloorMinutes`, which is 6 minutes at the defaults; it
  holds at any settings.
- Minimum: `limit:job.timeoutMinMinutes`, which is 14 minutes at the defaults.
- Maximum: `limit:github.hostedJobMaxMinutes`: 360 minutes with every other
  setting at its default.
- Settings whose bounds derive from it: `limits.coverage.packetChanges`,
  `limits.evidence.deadlineMs`, `limits.analysis.requestTimeoutMs`.
- Fields its minimum derives from: `limits.evidence.deadlineMs`,
  `limits.analysis.requestTimeoutMs`.
- Why change it: Lower it to spend fewer Actions minutes and get each review
  sooner; evidence and analysis then get less time. Raise it when reviews run
  out of evidence or analysis time, at the cost of more Actions minutes and a
  longer wait for each review.
- What happens when the review reaches it: The runner cancels the job when the
  timeout passes; the pipeline derives its job budget from this value less the
  app-token step, so its deadlines are set to end before it.

## Joint maximums

`limit:github.token.requestCapMax`, 983 at the defaults, bounds the sum of:

- `limits.githubRequests.snapshot`
- `limits.githubRequests.session`
- `limits.githubRequests.upstream`
- `limits.githubRequests.signalsUpstream`

`limit:runner.maxEvidenceRetainedBytes`, 106,840,456 bytes at the defaults,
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
