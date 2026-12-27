# Contributing to Dependency Update Advisor

This public repository contains the shared reviewer, its reusable workflow and
action, their specifications, and local validation tooling. Start with
[CONTEXT.md](CONTEXT.md), the [capability map](docs/specs/README.md), and the
spec for the area you want to change. Follow [AGENTS.md](AGENTS.md) when using a
coding agent.

## Design and review

- Use the [PR body template](.github/pull_request_template.md) to state the
  change, contract, validation, and risks. Before completing a review, apply
  the relevant checks in the [review guide](docs/pr-review.md). Use its
  summary template to report findings.
- Treat every spec marked `draft` as a proposal. Record explicit approval in
  that file before planning or implementing its scope.
- Keep each change within an approved module boundary. Update the relevant
  spec when behavior or its acceptance criteria change.
- Follow the [ADR guide](docs/adr/README.md) when a durable architectural
  choice needs an explanation. Use GitHub Issues for individual implementation
  tasks once their specs are approved.
- Review changes against the source reviewer's current behavior and the
  documented fail-secure and trusted-workflow boundaries. Preserve the old
  reviewer until the parity and cutover gates pass.

## Writing and privacy

- Put the reader's purpose, decision, or next action near the start. Use
  descriptive headings, short paragraphs, and restrained formatting.
- Write requirements as observable behavior with a testable success criterion.
  Keep `CONTEXT.md` short and replace stale status instead of appending a log.
- Use synthetic, sanitized fixtures in this public repository. Keep private
  consumer PR links, exact source paths, excerpt allowlists, credentials, raw
  model payloads, and consumer-specific policy in their consumer repositories.
- Cite the source of non-obvious API behavior. Separate verified evidence
  from assumptions or implementation choices left for planning.

## Checks

For documentation-only changes, run `npm run lint:md`,
`npm run format:check`, and `git diff --check`. Verify edited local links and
inspect the diff for private consumer details. Before publishing, inspect the
staged diff as well. Report the exact commands and revision checked; do not
claim tests that were not run.

Keep verification commands and behavioral limits in repository docs. Record
revision-specific results in the relevant issue or PR, with links to CI runs.
Include the tested SHA, environment, commands, outcomes, warnings, and checks
not run. Development history and temporary probe results belong there too.

### Repository quality checks

With Node.js 24 (`>=24.11.0 <25`), run the commands used by the
`Repository quality` CI job. [`.tool-versions`](.tool-versions) pins the
Node.js patch release for both: asdf and compatible version managers read it
locally, and `actions/setup-node` reads it in CI.

```sh
npm ci
npm run lint
npm run format:check
npm run check
npm test -- --run
npm run build
git diff --exit-code
test -z "$(git status --porcelain --ignored --untracked-files=all | grep -v '^!! node_modules/')"
```

`npm ci` installs the committed lockfile. `npm run lint` runs code and
Markdown linting. `npm run format:check` checks formatting without changing
files. `npm run check` invokes the strict TypeScript compiler with `noEmit`
over source, tests, and tool configuration. `npm test -- --run` executes
the TypeScript test suite once through Vite+; `--run` avoids watch mode. These
four validation commands do not repair or rewrite tracked files.
`npm run build` is the exception: it deletes and regenerates the committed
action bundle, so CI follows it with the drift checks described below.

For changes to complexity tooling, also run `npm run test:complexity`.
Those adapter tests run separately from the Vite+ suite, as described in
[Complexity review](#complexity-review).

The [CI workflow](.github/workflows/ci.yml) runs these checks on every pull
request targeting `main` and every push to `main`. Its `Repository quality`
check must pass before merging, and the PR branch must be up to date with
`main`. The [main ruleset](https://github.com/andrewpucci/dependency-update-advisor/rules)
also requires pull requests and resolved review threads, blocks force pushes
and deletion, and has no bypass actors. No approving reviews are required.
The `dependabot-review` status is advisory.

CI logs the actual checkout SHA and Node/npm versions before validation and
verifies that the checkout matches the event SHA. Pull-request CI keeps the
default merge-commit checkout; it tests integration with `main`. Record that
tested merge SHA separately from the PR head when reporting verification.

Use `npm run format` to apply formatting locally. Oxfmt formats Markdown
syntax and preserves prose line breaks. Markdown linting checks structure,
links, and prose length without fixing files; its line-length rule excludes
tables and code blocks.

`rumdl` lints Markdown with the rules in `.markdownlint.json`. It includes
hidden directories and Git-ignored files, excludes the root `.context/**` and
`node_modules/**`, and skips symbolic links. Keep these checks non-mutating.

To suppress a rule, name only the rule in the comment, as in
`<!-- markdownlint-disable MD024 -->`, and give the reason in a comment on the
line above. `rumdl` reads anything after the rule name as another rule, and the
check fails. In a table, write a pipe inside a code span as `\|`; GitHub splits
the cell at an unescaped one, so a test rejects it.

### Action bundle

`npm run build` bundles `src/index.ts` with `vp pack` into
`.github/actions/dependabot-review/dist/index.js`, inlining every dependency
so the action runs under `runs.using: node24` with no TypeScript loader and no
install. It also writes `THIRD_PARTY_LICENSES.txt` beside the bundle. Never
edit these files by hand; change the source and rebuild.

CI runs the build, then fails on `git diff --exit-code` (tracked drift) and on
any untracked or ignored file other than `node_modules/` (stray output). To fix
a drift failure, run `npm run build` and commit the result. This includes
Dependabot PRs that change dependencies or the toolchain: rebuild on the PR
branch before merging.

Pull-request CI checks the merge commit, so two PRs that pass alone can still
merge into a drifted `main`. Release or pin only a SHA whose push-to-`main` CI
run passed. Moving the pin of this repository's own caller to a new revision
also needs the [re-pin gate](docs/specs/SPEC-adoption-self.md#re-pin-gate); a
[no-write review](#no-write-review) is one way to measure it. See the
[action package spec](docs/specs/SPEC-action-package.md) for the bundle's
contract.

### Complexity review

The separate [Complexity workflow](.github/workflows/complexity.yml) reports
new or worsened functions above a SonarJS cognitive complexity score of 15.
Findings are advisory; analyzer failures fail the job. Complexity is not a
required merge check. Same-repository PRs receive a comment that is updated
on each review; fork PRs receive only a job summary.

To test the adapter and run the report locally, use the commands below.
The report reads committed source at `HEAD`; uncommitted edits are not measured.

```sh
npm ci
npm run test:complexity
npm run complexity -- --base origin/main
```

The report measures tracked `.ts` and `.mjs` files in `src/` and `scripts/`.
It excludes filenames ending in `.test.ts`, `.test.mjs`, `.d.ts`, or `.d.mjs`.
Functions are matched by path and name, ranking duplicate names by descending
score; moves and renames count as new. Zero-score functions count toward the
headline totals, and inline lint suppressions do not hide complexity scores.

On PRs, the workflow compares the PR head with the merge base of the event's
base SHA; pushes to `main` compare with the previous push SHA. The summary
identifies both measured revisions. Invalid source or missing base refs fail
rather than producing a clean comparison. The report shows at most 100
regression rows; comment publication rejects reports over 60,000 characters.

SonarJS runs through the existing Vite+/Oxlint engine with the root lockfile.
The comment job runs without source checkout and skips closed PRs or outdated
heads. See the [complexity contract](docs/specs/SPEC-complexity-review.md) for
workflow permissions, adapter maintenance, and verification requirements.

### Read-demand measurement

The [evidence coverage spec](docs/specs/SPEC-evidence-coverage.md) sets
research budgets from measured demand. To measure one Dependabot PR, open or
closed, run:

```sh
MEASURE_PR=<number> GITHUB_TOKEN=<read token> npm run measure:demand
```

It reads the PR's snapshot, collectors, and public research sources with the
model stubbed, and writes nothing to GitHub. `MEASURE_REPO` (default this
repository), `MEASURE_CI_WORKFLOW` (default `.github/workflows/ci.yml`), and
`MEASURE_OUT` (a JSON report path) are optional. The report holds counts per
research stage and host, repeated-URL requests, stage stop reasons, `units`
(the counts research shares scale with, taken from the packet before research,
so a re-measure at the same revision gives the same units), `researched`
(the packet's record count, and counts read off the researched packet that
follow upstream data), and
members' evidence states and reasons per category; it records no URL, header,
token, or response body. Share only aggregate counts for consumer
repositories.

`MEASURE_TARGETS_OUT` (a path under `.context/`) also writes the advisory and
malware targets the readers settled and the tag candidates the run requested.
That file names public packages and tags, so it stays under `.context/` and is
never committed.

The report's `github` field counts every GitHub API request the run made
(`totalRequests`), splits it into `restRequests` and `graphqlRequests`, and
gives research's share (`researchRequests`). `graphqlPoints.known` sums the
`data.rateLimit.cost` each GraphQL response reported, read from the recorder's
own copy of the body; `graphqlPoints.unknown` counts GraphQL requests whose
cost was missing or invalid, which are never counted as 0.

The report's `publishTimes` field checks the npm publish-time reader against
its
[charge](docs/specs/SPEC-limit-register.md#publish-time-token-charge-amendment)
(H11 and H13). It lists each lookup by position only, with the bytes the reader
took, the parser tokens counted again from them, and the running total. `rules`
gives each rule as `met`, `not met`, `for the maintainer` or `no verdict`. The
last is for a run that measured nothing: research did not complete, or no
lookup gave times, ended in `budget` or had any of its body delivered.
`problems` gives what rule 1 (`workCap`) found wrong, and is listed even with
no verdict. `pastCap` is how far past the cap the stopping lookup's total went,
in sub-units like every charge in the report. Much more than the charge of that
lookup's last chunks means the reader charges too little, which rule 1 misses
when it stays inside that lookup. `rules.floor` is null except for R1 (PR 276
in this repository) with neither `MEASURE_SCALE` above 1 nor
`MEASURE_SETTINGS`, since its recorded coverage was at the default limits.

#### Corpus run

The C10 corpus run
([#397](https://github.com/andrewpucci/dependency-update-advisor/issues/397))
measures every Dependabot PR in this repository at `MEASURE_SCALE=10`. List
the PR numbers as a JSON array in a file under `.context/`, such as
`.context/demand-corpus.json` holding `[<pr>, <pr>, …]`; its order fixes each
PR's index, and the file stays under `.context/` and is never committed. Then
run:

```sh
MEASURE_SCALE=10 MEASURE_CORPUS=.context/demand-corpus.json GITHUB_TOKEN=<read token> npm run measure:demand
```

It measures each PR in turn, one test per PR, exactly as a single-PR run
does, and names each one only by its position: `PR 1..n`. It writes, under
`MEASURE_OUT_DIR` (a path under `.context/`, default
`.context/demand-corpus/`):

- `pr-<index>.json`: each PR's full report, with `prIndex` in place of `pr`.
- `summary.json` and `summary.md`: one row per PR with its scale, total and
  research GitHub requests, REST and GraphQL requests, and GraphQL points;
  their max, median, and sum; and the max and median against the unbatched
  baseline of 556 total GitHub requests per PR, which the
  [advisory lookup spec](docs/specs/SPEC-advisory-lookup.md) cites, in the
  same unit. A PR with any unknown GraphQL cost shows its known points and
  the count of unknown ones, such as `12 (+1 unknown)`; the points sum does
  the same, and the points max and median show as `unknown`. A PR whose
  research did not complete is marked `(floor)` and fails its test; its row
  stays in the table, but it is left out of the max, median, sum, baseline
  comparison, and fit rows, and the summary states how many PRs were
  excluded. A PR with no report is listed as missing.

A PR whose research completed is still censored, a lower bound on some
shares, when any research stage reports a stop reason (such as an upstream
`budget` stop), its report lists a `censored` stage, a member lost an
evidence category to a share (a `budget` reason in `coverage`), or the quota
guard refused a GitHub request (`github.refusals`). Its row is marked
`(lower bound: <shares>)` with the shares cut: a stage cuts the shares it
reads against (upstream `upstream`, advisories `advisory`, signals every
`signals.*` reader); a coverage category the shares that feed it
(`upstream` and `installScript` `upstream`, `vulnerability` `advisory`,
`malware` `signals.malware`, `publishTime` `signals.publishTimes`,
`deprecation`, `trust`, and `publisher` `signals.registry` and
`signals.metadata`); and a revalidation stop, a quota refusal, or a category
not named here every share, since none can be placed on one share. Censored
PRs stay in the max, median, sum, and baseline comparison, since their
requests were all made; the baseline line and a `Censored:` line state how
many there are and what cut each one.

The fit rows section (`fit` in `summary.json`) gives, per share, the
completed PRs uncensored on it, their highest requests and bytes against it,
and the PRs censored on it as lower bounds. A PR censored only on
`signals.publishTimes` is still an uncensored row for `upstream`, and so on;
fit a share only from its uncensored rows.

`MEASURE_CORPUS` replaces `MEASURE_PR`, `MEASURE_OUT`, and
`MEASURE_TARGETS_OUT`, and the run refuses them together. The summary names no
PR number, package, or URL, so it can be shared; map an index back to its PR
only from the local corpus file.

#### Measured settings

`MEASURE_SETTINGS` measures a single-PR or corpus run as if the adopter's
config set some limits: a JSON object of settings by their config field, such
as:

```sh
MEASURE_SETTINGS='{"limits.coverage.packetChanges": 256}' MEASURE_SCALE=10 MEASURE_CORPUS=.context/demand-corpus.json GITHUB_TOKEN=<read token> npm run measure:demand
```

The settings are held to the production bounds before anything runs: a field
the register does not hold, a value that is not a whole number of at least 1,
or a value that breaks a bound the config parser checks (such as a change limit
above `packet.changesMax`) stops the run with the bound it breaks. The register
is built at the settings first and `MEASURE_SCALE` lifts the read budget after,
so the packet cap stays at its production value for those settings. A config
the measured repository sets is checked together with them, its own settings
taking their place. Each report's `settings` field holds the settings asked
for (`requested`), the measured repository config's own (`config`), and the
value the run's register used for each of them (`effective`): a config value
where the config set one, and a read-budget setting at its value scaled by
`MEASURE_SCALE`. In a corpus run, `summary.json` and `summary.md` name the
requested settings, or `defaults`, and each PR's effective ones.
This is for measurement only; a review reads its settings from the config
file.

### No-write review

This reviews one open Dependabot PR of this repository with the checked-out
code and the live model, and publishes nothing. It is one way to measure a
revision for the
[re-pin gate](docs/specs/SPEC-adoption-self.md#re-pin-gate).

1. Check out the revision to be pinned and run `npm ci`. The run refuses a
   checkout with uncommitted or untracked files.
2. Set the credentials without putting them in your shell history. Use a
   fine-grained GitHub token for this repository with read-only Actions,
   Contents, and Pull requests access, as the workflow's token has.

   ```sh
   read -rs GITHUB_TOKEN && export GITHUB_TOKEN
   read -rs MISTRAL_API_KEY && export MISTRAL_API_KEY
   ```

3. Run it on a PR that exercises the change. The model calls are paid.

   ```sh
   npm run review:no-write -- --pr <number>
   ```

| Exit | Meaning                                                                                                |
| ---- | ------------------------------------------------------------------------------------------------------ |
| 0    | Passed: the review ended `complete`, at least one model reply was accepted, and no request was refused |
| 1    | Did not pass; the outcome and reason are printed                                                       |
| 2    | Never started; the reason is printed                                                                   |

Every request goes through a guard that allows only GETs and the three read-only
POSTs the reviewer makes: the model call, the OSV query, and the tag existence
query.

Each run gets its own directory under `.context/no-write-review/` and never
overwrites another. `report.json` holds the revision, the outcome, and counts,
and, once a batch reached the model, the `main` commit and limits the config
came from. `comment.md` is the comment
production would post, so it contains accepted model text; `summary.md` appears
only when the comment had to be shortened. Raw requests and replies are never
saved. The directory stays out of Git.

Results vary between runs of the same code. Record every run at the revision,
failures included, and why the PR exercises the change. The maintainer decides
whether the gate is met.

A pass says nothing about:

- a change the PR does not exercise;
- publishing, the App token and its permissions, or the workflow files;
- the shipped bundle, or the relaunch and its heap size;
- a config change in the re-pin itself, since the config is read from `main` on
  GitHub;
- the lower request quota of a workflow token. The run warns when it used more
  REST requests than such a token may send in an hour.

A closed PR is refused, because GitHub no longer links its CI run to it. When no
open Dependabot PR exercises the change, the gate needs another measurement or a
waiver.

### Batching equivalence probe

Before a batch path is enabled, the
[batching reconciliation](docs/specs/SPEC-advisory-lookup.md#batching-reconciliation-amendment)
requires a recorded check that batches return what per-target queries return.
Replay a targets file from `measure:demand` both ways with:

```sh
MEASURE_TARGETS_IN=.context/<targets file> GITHUB_TOKEN=<read token> npm run probe:batching
```

It runs fixed seeds with or without a targets file, makes no model call, and
writes nothing to GitHub. Every request counts against
`probe.batching.maxRequests`. `PROBE_OUT` (a JSON report path) is optional. The
report holds counts, sizes, and disagreements by kind; it names no package or
tag and records no URL query, token, or response body.

Use a personal read token: the request cap's basis assumes its hourly quota,
not a workflow `GITHUB_TOKEN`'s. The report's `verdict` is `complete` only when
the run finished and every answer it needed was compared; `incomplete` counts
what was not compared, by kind. `equivalent` is `false` when any disagreement
was found, `true` only for a complete run with none, and `null` otherwise.
Targets counted as `skippedUnsupported` are left out of `complete`: the reader
cannot discover them either, so there is no per-target answer to compare.

npm batch URLs are checked against `limit:advisory.batch.urlBytes`, the batch
URL cap approved on 2026-11-26. A batch fits when its first URL, at the
longest `per_page` form, is within that cap less the probe's own cursor
room (`limit:probe.batching.cursorRoomBytes`, the longest cursor the reader
accepts); the reader
itself reserves none and resplits a batch whose continuation overflows. The
probe fits at `per_page=100`,
one byte longer than production's page size, so production can fit one more
target than the probe measures. For each npm type the probe
reports `maxFitTargets`, the most targets a positive-last batch holds and
still fits, and sends that batch; if it does not complete, the run is
incomplete (`npmMaxFitIncomplete`). The sweep splits each group into batches
that fit, and records each batch's size, longest page URL, and HTTP status;
an npm target too long to fit alone is counted as `skippedUnsupported`. The
npm batch sizes still halve from the `affects` maximum, as measurement. A 414
to a size whose URL is over the cap is counted in `overUrlCap` as
`npmBatchRejected` and does not make the run incomplete: `complete` needs
every batch that fits compared. Any other failure, and a 414 to a URL within
the cap (`npmBatchUrlTooLong`, `npmSweepBatchRejected`), is counted in
`incomplete`; another 4xx to a size within the cap is `npmBatchRefused`. A
REST status of both 200 and 404 for one tag is reported as `tagRestConflict`,
which leaves the run incomplete rather than showing a batch gap. A
run stopped by the request cap or a request error still writes what it
measured, with `stopped` saying why.

### Research timing probes

Two register inputs are measured platform figures, not demand: the slowest
OSV response (`limit:osv.slowestResponseMs`) and the upstream read throughput
(`limit:upstream.throughputBytesPerSecond`). Reproduce them with:

```sh
npm run probe:osv-latency -- <ecosystem>:<name>@<version> ...
GITHUB_TOKEN=<read token> npm run probe:upstream-throughput -- github:<owner>/<repo> pypi:<name> ...
```

Each probe reads every target once, one after another, as research does, and
makes no write. It prints one JSON line of counts and the figure, with no
target name, URL, or token. Name the upstream projects and package versions of
the uv PRs the entry cites, and record a new run on the entry's issue before
changing its value.

### Heap measurement

`limit:packet.bytes` is derived from runner heap, from two measured inputs.
Re-measure them on Node 24, the action's runtime, with:

```sh
npm run measure:heap
```

It builds invented packets through the parity collectors, makes no network
request, and takes several minutes. Each figure is the smallest
`--max-old-space-size` at which one packet completes validation,
revalidation, analysis with a stub model, and render in its own process. The
report gives `heapBytesPerPacketByte` for
`limit:runner.heapBytesPerPacketByte` and `replyHeapBytesPerByte` for
`limit:runner.heapBytesPerReplyByte`, measured with hostile replies of the
current `limit:analysis.responseBytes`. Re-measure after a change to the
validation, analysis or render path, and record the new values with the
date.

The same run measures the evidence phase. Its `evidence` block gives
`heapBytesPerPacketByte` for `limit:runner.evidenceHeapBytesPerPacketByte`,
covering the packet through validation and revalidation only. It gives
`heapBytesPerResponseByte` for `limit:runner.heapBytesPerEvidenceByte`: one
response body at `limit:evidence.envelope.maxResponseBytes` pushed through
each evidence reader's parse path, with the largest reader kept. Re-measure
after a change to an evidence reader's read, parse or copy path.

### Runner memory

The action relaunches itself once (`src/relaunch.ts`) with
`--max-old-space-size` derived from the memory of the runner it runs on. That
memory is the cgroup limit when one is set, otherwise physical memory. The
same formula with the smallest runner's memory gives `limit:runner.heapBytes`.
Every cap sized from runner heap derives from that entry. The formula
subtracts four things that are not old generation:

- the young generation (`limit:runner.youngGenerationBytes`), from the V8
  source;
- the off-heap buffers the register bounds (`limit:runner.offHeapBytes`);
- the runtime baseline (`limit:runner.baselineBytes`). Re-measure it on Linux
  and Node 24 after `npm run build` with:

  ```sh
  npm run probe:runtime-baseline
  ```

- what the runner OS and agent keep (`limit:runner.systemReservedBytes`).
  Only the runner can measure it. Run this as a step of a job on a
  GitHub-hosted `ubuntu-latest` runner, before anything else in the job:

  ```sh
  npm run probe:runner-memory
  ```

  Record its `reservedBytes` (MemTotal − MemAvailable), the runner image and
  the runner processes' resident sets on the entry's issue. The recorded value
  comes from a public repository's 16 GB runner and is applied as an absolute
  reserve to the private 8 GB runner, because OS and agent memory does not
  grow with the runner's memory. A run in a private repository would confirm
  it. A run on any other machine, including a Mac, measures a different
  machine.

The relaunch fails closed. If the child process cannot be started, the
runner's memory leaves no heap, or the running process's V8 heap limit is
below `limit:runner.heapBytes` plus the young generation, the action prints a
fixed `dependabot-review: … no review ran.` line and exits with code 80. It
never falls back to V8's default heap. Runners need at least
`limit:runner.memoryBytes` of memory. GitHub-hosted `macos-latest` (7 GB) is
below that and is not supported. To run the action under Node's permission
model, which forbids child processes, pass `--max-old-space-size` yourself;
the action then checks its heap limit and runs without relaunching.

### Token-length probe

`limit:analysis.maxTokenEscapedBytes` is the longest vocabulary token of the
models `mistral-large-latest` may name. Download each model's `tekken.json`
from Hugging Face at a pinned commit and run:

```sh
npm run probe:token-length -- <tekken.json> [<tekken.json> ...]
```

For each file it prints the longest token in raw bytes, decoded UTF-16 code
units, JSON-escaped bytes, and bytes with every non-ASCII code unit escaped,
each with its rank. Record the file's commit with the value.
