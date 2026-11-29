# Budget guide

This guide lists the review budget settings an adopter can change. Each one
is a field under `limits` in `.github/dependabot-review.json`. A field you
leave out uses the default shown here, and follows that default if a later
release changes it. A field you set keeps your value.

The register in `src/limits.ts` holds every default and bound, and this page
is generated from it (`npm run limits:guide`). `npm run check:limits` fails
when the two differ.

## How the settings are checked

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
- Maximum: `limit:packet.changesMax`: 565 with every other setting at its
  default.
- What happens when the review reaches it: The packet is rejected with budget on
  changes, counted before reference resolution, and no usable packet is
  returned.
- Raising it needs `limit:analysis.maxCalls` (`limits.analysis.maxCalls`) raised
  too. A call analyses at most `limit:analysis.maxUnits` units (8 at the
  defaults), so the default 32 calls analyse about 256 units; a review with more
  units leaves the rest without a model assessment.

### `limits.coverage.excerptCodeUnits`

- Register entry: `limit:packet.excerptCodeUnits`.
- Default: 500 code units.
- Minimum: 1.
- Maximum: `limit:packet.excerptCodeUnitsMax`: 1,260 code units with every other
  setting at its default.
- What happens when the review reaches it: An over-long excerpt rejects the
  context with budget on context. Policy signals mark an over-long known value
  as truncated and drop it.

### `limits.coverage.pipSpellings`

- Register entry: `limit:advisory.discovery.spellingCeiling`.
- Default: 243.
- Minimum: 1.
- Maximum: `limit:advisory.discovery.spellingCeilingMax`: 19,683 with every
  other setting at its default.
- What happens when the review reaches it: A name with more spellings than the
  setting (more than 5 separators at the default) is unsupported before any
  request.

### `limits.coverage.npmRoots`

- Register entry: `limit:w2.npm.maxRoots`.
- Default: 10.
- Minimum: 1.
- Maximum: `limit:dependabot.maxRoots`: 256 with every other setting at its
  default.
- What happens when the review reaches it: Roots past the cap are not read; a
  budget gap is recorded for the whole inventory and the first sorted roots are
  kept.

### `limits.coverage.workflows`

- Register entry: `limit:w2.actions.maxWorkflows`.
- Default: 20.
- Minimum: 1.
- Maximum: `limit:w2.actions.maxWorkflowsMax`: 59 with every other setting at
  its default.
- What happens when the review reaches it: Files past the cap are not read, are
  recorded as skipped, and add a budget gap; changes from files already read are
  kept.

### `limits.coverage.uvRoots`

- Register entry: `limit:w2.uv.maxRoots`.
- Default: 20.
- Minimum: 1.
- Maximum: `limit:dependabot.maxRoots`: 256 with every other setting at its
  default.
- What happens when the review reaches it: Configured roots above the cap make
  the input invalid (src/evidence/uv.ts:173); discovered roots past the cap are
  not read and each adds a budget gap.

### `limits.coverage.sourceFileBytes`

- Register entry: `limit:context.maxSourceFileBytes`.
- Default: 65,536 bytes (64 KiB).
- Minimum: 1.
- Maximum: `limit:snapshot.maxBlobBytes`: 760,689 bytes with every other setting
  at its default.
- What happens when the review reaches it: A file over the cap is not used:
  reason file-byte-limit is recorded, no facts come from it, status is partial,
  and other files are still scanned.

### `limits.coverage.sourceReadBytes`

- Register entry: `limit:context.maxTotalSourceReadBytes`.
- Default: 1,048,576 bytes (1 MiB).
- Minimum: 1.
- Maximum: `limit:evidence.allocation.transport.snapshot.maxTotalBytes`:
  9,437,184 bytes (9 MiB) with every other setting at its default.
- What happens when the review reaches it: When the 1 MiB budget is spent, later
  files are not read. Reason total-read-limit is recorded and collection stops;
  facts already found are kept (partial).

### `limits.coverage.tagCandidates`

- Register entry: `limit:research.maxTagCandidates`.
- Default: 100.
- Minimum: 1.
- Maximum: `limit:evidence.allocation.upstream.maxRequests`: 240 with every
  other setting at its default.
- What happens when the review reaches it: The candidate past the cap fails with
  reason budget; the upstream stage stops with that reason.

## Evidence time

### `limits.evidence.deadlineMs`

- Register entry: `limit:evidence.envelope.totalTimeoutMs`.
- Default: 240,000 milliseconds (4 minutes).
- Minimum: 1.
- Maximum: `limit:job.maxEvidenceDeadlineMs`, which is 524,569 milliseconds at
  the defaults. Another bound, a joint maximum or the packet floor, is reached
  first: 427,930 milliseconds with every other setting at its default.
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
- What happens when the review reaches it: The read past the share is refused
  with budget before any request is sent.

### `limits.githubRequests.session`

- Register entry: `limit:evidence.allocation.session.maxRequests`.
- Default: 160.
- Minimum: 1.
- Maximum: `limit:github.token.requestCapMax`, shared with other settings (see
  [Joint maximums](#joint-maximums)): 527 with every other setting at its
  default.
- What happens when the review reaches it: The request past the cap returns
  budget and no request is sent; other readers are not borrowed from.

### `limits.githubRequests.upstream`

- Register entry: `limit:evidence.allocation.upstream.maxRequests`.
- Default: 240.
- Minimum: 1.
- Maximum: `limit:github.token.requestCapMax`, shared with other settings (see
  [Joint maximums](#joint-maximums)): 607 with every other setting at its
  default.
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
- What happens when the review reaches it: The request past the cap returns
  budget and the upstream reader stops.

## Evidence bytes

### `limits.evidenceBytes.snapshot`

- Register entry: `limit:evidence.allocation.transport.snapshot.maxTotalBytes`.
- Default: 9,437,184 bytes (9 MiB).
- Minimum: 1.
- Maximum: `limit:runner.maxEvidenceRetainedBytes`, shared with other settings
  (see [Joint maximums](#joint-maximums)): 71,750,686 bytes with every other
  setting at its default.
- What happens when the review reaches it: A read that would pass the share's
  remaining bytes returns budget and is not returned as available; the freshness
  share is unaffected.

### `limits.evidenceBytes.session`

- Register entry: `limit:evidence.allocation.session.maxTotalBytes`.
- Default: 12,582,912 bytes (12 MiB).
- Minimum: `limit:w2.session.maxResponseBytes`, which is 1,048,576 bytes (1 MiB)
  at the defaults.
- Maximum: `limit:runner.maxEvidenceRetainedBytes`, shared with other settings
  (see [Joint maximums](#joint-maximums)): 74,896,414 bytes with every other
  setting at its default.
- What happens when the review reaches it: A response past the share's remaining
  bytes returns budget and the reader stops; other shares are unaffected.

### `limits.evidenceBytes.registry`

- Register entry: `limit:evidence.allocation.registry.maxTotalBytes`.
- Default: 4,194,304 bytes (4 MiB).
- Minimum: `limit:evidence.envelope.maxResponseBytes`, which is 1,048,576 bytes
  (1 MiB) at the defaults.
- Maximum: `limit:runner.maxEvidenceRetainedBytes`, shared with other settings
  (see [Joint maximums](#joint-maximums)): 34,797,566 bytes with every other
  setting at its default.
- What happens when the review reaches it: A response past the share's remaining
  bytes returns budget and the reader stops; other shares are unaffected.

### `limits.evidenceBytes.advisory`

- Register entry: `limit:evidence.allocation.advisory.maxTotalBytes`.
- Default: 5,242,880 bytes (5 MiB).
- Minimum: 1.
- Maximum: `limit:runner.maxEvidenceRetainedBytes`, shared with other settings
  (see [Joint maximums](#joint-maximums)): 35,846,142 bytes with every other
  setting at its default.
- What happens when the review reaches it: A response past the share's remaining
  bytes is refused with budget and the advisory reader stops.

### `limits.evidenceBytes.malwareSignal`

- Register entry:
  `limit:evidence.allocation.signals.readers.malware.maxTotalBytes`.
- Default: 1,572,864 bytes (1,536 KiB).
- Minimum: 1.
- Maximum: `limit:runner.maxEvidenceRetainedBytes`, shared with other settings
  (see [Joint maximums](#joint-maximums)): 32,176,126 bytes with every other
  setting at its default.
- What happens when the review reaches it: A response past the share's remaining
  bytes returns budget and the reader stops.

### `limits.evidenceBytes.publishTimeSignal`

- Register entry:
  `limit:evidence.allocation.signals.readers.publishTimes.maxTotalBytes`.
- Default: 15,851,038 bytes at the defaults. Left out, it follows its maximum at
  your settings, so a setting that lowers the maximum lowers it too.
- Minimum: 1.
- Maximum: `limit:signals.publishTimes.maxTotalBytesMax`: 15,851,038 bytes with
  every other setting at its default.
- What happens when the review reaches it: A response past the share's remaining
  bytes returns budget and the reader stops.

### `limits.evidenceBytes.registrySignal`

- Register entry:
  `limit:evidence.allocation.signals.readers.registry.maxTotalBytes`.
- Default: 2,097,152 bytes (2 MiB).
- Minimum: 1.
- Maximum: `limit:runner.maxEvidenceRetainedBytes`, shared with other settings
  (see [Joint maximums](#joint-maximums)): 32,700,414 bytes with every other
  setting at its default.
- What happens when the review reaches it: A response past the share's remaining
  bytes returns budget and the reader stops.

### `limits.evidenceBytes.upstreamSignal`

- Register entry:
  `limit:evidence.allocation.signals.readers.upstream.maxTotalBytes`.
- Default: 1,048,576 bytes (1 MiB).
- Minimum: `limit:evidence.envelope.maxResponseBytes`, which is 1,048,576 bytes
  (1 MiB) at the defaults.
- Maximum: `limit:runner.maxEvidenceRetainedBytes`, shared with other settings
  (see [Joint maximums](#joint-maximums)): 31,651,838 bytes with every other
  setting at its default.
- What happens when the review reaches it: A response past the share's remaining
  bytes is refused with budget and the upstream reader stops.

### `limits.evidenceBytes.sessionRetained`

- Register entry: `limit:w2.session.maxRetainedBytes`.
- Default: 2,000,000 bytes.
- Minimum: 1.
- Maximum: `limit:runner.maxEvidenceRetainedBytes`, shared with other settings
  (see [Joint maximums](#joint-maximums)): 64,313,502 bytes with every other
  setting at its default.
- What happens when the review reaches it: A single retained result that does
  not fit throws budget and marks the session stopped; a collection that
  overflows keeps the prefix that fits and reports budget.

### `limits.evidenceBytes.npmRetained`

- Register entry: `limit:w2.npm.maxRetainedBytes`.
- Default: 2,000,000 bytes.
- Minimum: 1.
- Maximum: `limit:runner.maxEvidenceRetainedBytes`, shared with other settings
  (see [Joint maximums](#joint-maximums)): 64,313,502 bytes with every other
  setting at its default.
- What happens when the review reaches it: The inventory is trimmed to the
  longest prefix that fits with a budget gap; if no prefix fits the result is
  unavailable with reason budget.

### `limits.evidenceBytes.actionsRetained`

- Register entry: `limit:w2.actions.maxRetainedBytes`.
- Default: 2,000,000 bytes.
- Minimum: 1.
- Maximum: `limit:runner.maxEvidenceRetainedBytes`, shared with other settings
  (see [Joint maximums](#joint-maximums)): 64,313,502 bytes with every other
  setting at its default.
- What happens when the review reaches it: The inventory is trimmed to the
  longest prefix that fits with a budget gap; if no prefix fits the result is
  unavailable with reason budget.

### `limits.evidenceBytes.uvRetained`

- Register entry: `limit:w2.uv.maxRetainedBytes`.
- Default: 1,000,000 bytes.
- Minimum: 1.
- Maximum: `limit:runner.maxEvidenceRetainedBytes`, shared with other settings
  (see [Joint maximums](#joint-maximums)): 63,313,502 bytes with every other
  setting at its default.
- What happens when the review reaches it: The metadata is trimmed to the
  longest fitting root prefix with explicit budget gaps; if no prefix fits the
  result is unavailable with reason budget.

### `limits.evidenceBytes.graphRetained`

- Register entry: `limit:w2.graph.maxRetainedBytes`.
- Default: 2,000,000 bytes.
- Minimum: 1.
- Maximum: `limit:runner.maxEvidenceRetainedBytes`, shared with other settings
  (see [Joint maximums](#joint-maximums)): 64,313,502 bytes with every other
  setting at its default.
- What happens when the review reaches it: Input over the cap throws budget; an
  output that cannot fit is unavailable with reason budget; optional proofs are
  dropped first and scope records kept.

## Model analysis

### `limits.analysis.maxUnits`

- Register entry: `limit:analysis.maxUnits`.
- Default: 8.
- Minimum: 1.
- Maximum: `limit:packet.changes`: 128 with every other setting at its default.
- What happens when the review reaches it: Batches are packed to at most this
  many units; the rest become separate batches. A prepared batch with more units
  is refused. A reply is refused when it has more rows than the request's units.

### `limits.analysis.completionTokens`

- Register entry: `limit:analysis.completionTokens`.
- Default: 16,384 tokens.
- Minimum: 1.
- Maximum: `limit:analysis.completionTokensMax`: 66,975 tokens with every other
  setting at its default.
- What happens when the review reaches it: A reply that reaches the cap ends
  with finish_reason length and is reported truncated. The batch splits toward
  single units, and results from other batches are kept.

### `limits.analysis.requestTimeoutMs`

- Register entry: `limit:analysis.requestTimeoutMs`.
- Default: 240,000 milliseconds (4 minutes).
- Minimum: 1.
- Maximum: `limit:job.maxAnalysisTimeMs`: 524,569 milliseconds with every other
  setting at its default.
- What happens when the review reaches it: The call is aborted at the earlier of
  the timeout and the remaining analysis time. It is reported failed with
  category deadline and yields no assessments.

### `limits.analysis.maxCalls`

- Register entry: `limit:analysis.maxCalls`.
- Default: 32.
- Minimum: 1.
- Maximum: `limit:analysis.maxCallsMax`: 240 with every other setting at its
  default.
- What happens when the review reaches it: Once the cap is dispatched no more
  are sent. The remaining units are recorded unattempted with category
  call_budget, and earlier assessments are kept.

### `limits.analysis.maxConcurrentCalls`

- Register entry: `limit:analysis.maxConcurrentCalls`.
- Default: 2.
- Minimum: 1.
- Maximum: `limit:analysis.maxConcurrentCallsMax`: 8 with every other setting at
  its default.
- What happens when the review reaches it: No new call starts while this many
  are in flight. Final records do not depend on completion order.

## Joint maximums

`limit:github.token.requestCapMax`, 983 at the defaults, bounds the sum of:

- `limits.githubRequests.snapshot`
- `limits.githubRequests.session`
- `limits.githubRequests.upstream`
- `limits.githubRequests.signalsUpstream`

`limit:runner.maxEvidenceRetainedBytes`, 107,489,374 bytes at the defaults,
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
