# Spec: Local TypeScript and Test Tooling

Status: approved for B2 execution, 2026-10-03. Supporting contract for `shared-review`
in [the capability map](README.md), scoped to
[issue #3: B2](https://github.com/andrewpucci/dependency-update-advisor/issues/3).
Approval: B2's specification and implementation plan were approved for
execution on 2026-10-03.
The approved [shared-review contract](SPEC-shared-review.md) and
[ADR 0001](../adr/0001-typescript-source.md) remain authoritative.

Implementation: completed and merged into `main` for B2 #3.
[Verification evidence](https://github.com/andrewpucci/dependency-update-advisor/issues/3#issuecomment-6116292296)
records the clean-checkout checks. CI enforcement is also complete under B3.

## Objective

Let contributors validate TypeScript source and tests from a clean checkout
on Node.js 24 using repository-local, pinned tools. Complete the existing
lint and formatting checks with strict compiler checking and a working test
runner. CI enforcement and contributor-command documentation belong to
[issue #4: B3](https://github.com/andrewpucci/dependency-update-advisor/issues/4),
which depends on B2.

B2 establishes the toolchain. Reviewer extraction, domain behavior, action
packaging, consumer workflows, parity verification, and cutover remain in
their existing scopes. No action build is required for B2.

## Known Inputs and Assumptions

- The attached issue and live GitHub issue agree on the command sequence and
  strict checking of both source and tests.
- Vitest runs through the existing pinned Vite+ toolchain.
- At drafting revision `01fa737238959d19dd3039475f85a33c3f3b4270`, the
  repository has no reviewer source, TypeScript configuration, or `check`,
  `test`, or `build` scripts. `tests/parity/` contains baseline documentation.
- B2 depends on B1. GitHub marks
  [issue #2](https://github.com/andrewpucci/dependency-update-advisor/issues/2)
  completed as of 2026-10-03. Its [baseline handoff](../../tests/parity/README.md)
  is recorded and merged. B1 completion does not establish shared-reviewer parity.

## Tech Stack

Preserve ESM and the declared Node.js range `>=24.11.0 <25`. Keep the existing
exact pins in [`package.json`](../../package.json), including `vite-plus` and
the Markdown linter. `rumdl` is that linter under the
[Markdown linter replacement amendment](#markdown-linter-replacement-amendment).
It replaced `markdownlint-cli`, which had replaced `markdownlint-cli2` under
[issue #33](https://github.com/andrewpucci/dependency-update-advisor/issues/33).
The installed Vite+ package supplies Vitest 5.0.1 and exposes its APIs
through `vite-plus/test`; no separate Vitest dependency is needed. This
matches the [Vite+ test documentation](https://viteplus.dev/guide/test).

The implemented development dependencies pin TypeScript to 7.0.2 and
Node.js 24 type declarations to 24.19.1, with the npm lockfile committed.
Do not upgrade the existing toolchain as an incidental change. The compiler
must be the repository-local `tsc`, not a global installation or a tool
downloaded on demand. Record the actual Node.js and npm versions used.

The compiler includes `DOM` declaration libraries because the installed
Vite+/Vitest and tinybench declarations reference browser types. This keeps
strict checking enabled without `skipLibCheck`. Tests run in Node; the DOM
declarations do not add a browser runtime.

## Commands

The implemented B2 toolchain provides these commands:

```sh
npm ci
npm run lint
npm run format:check
npm run check
npm test -- --run
```

`npm run check` must invoke `tsc --project tsconfig.json --noEmit`, directly
or through a repository-local script. `strict: true` must also be configured.
`npm test` must delegate to `vp test` and forward `--run` for a finite run.
Keep the existing lint and format commands. No build or development server
command is introduced by this scope.

For changes to this specification, use the documentation checks:

```sh
npm run lint:md
npm run format:check
git diff --check
```

## Project Structure

```text
package.json                    → pinned dependencies and public npm scripts
package-lock.json               → reproducible dependency resolution
tsconfig.json                   → strict checking of source, tests, and tool config
vite.config.ts                  → existing lint/format config plus Node test config
src/**/*.ts                     → future reviewer source and adjacent *.test.ts files
tests/**/*.test.ts              → toolchain smoke test and future scenario tests
tests/parity/                   → existing baseline documentation, preserved
docs/specs/SPEC-local-tooling.md → this supporting contract
```

The source globs describe the future layout, not authorization to extract
reviewer code. B2 may add one small TypeScript toolchain smoke test under
`tests/`; it need not add placeholder application source.

## Code Style and Configuration Contract

Use ESM TypeScript with the existing single-quote formatting. Import test
APIs explicitly from `vite-plus/test`. For example, the test style is:

```ts
import { basename } from 'node:path';
import { expect, test } from 'vite-plus/test';

test('loads Node built-ins from a TypeScript test', () => {
  const fixturePath: string = 'tests/parity/README.md';
  expect(basename(fixturePath)).toBe('README.md');
});
```

This illustrates toolchain validation; it is not reviewer or parity evidence.
Place test settings in the existing `vite.config.ts`, using the Node
environment and discovering both `src/**/*.test.ts` and `tests/**/*.test.ts`.
Do not add a browser environment or a second test configuration.

The TypeScript configuration must include all `src/**/*.ts`, `tests/**/*.ts`,
and `vite.config.ts`, including tests adjacent to source. Exclude generated
output and workspace notes. Use ESM module resolution compatible with Node.js
24 and Vite+; confirm the concrete compiler options during planning.
Do not disable individual strict checks to make the smoke test pass.
TypeScript's [strict option](https://www.typescriptlang.org/tsconfig/strict.html)
enables its strict-checking family;
[noEmit](https://www.typescriptlang.org/tsconfig/noEmit.html) prevents compiler
output. Test transpilation and linting do not replace compiler checking.

## Testing Strategy

Include a small passing TypeScript smoke test with a Node built-in import
and a real assertion so B2 proves discovery, execution, and type resolution.
An empty suite or `passWithNoTests` is insufficient. No coverage percentage
or reviewer scenario coverage is claimed by this foundational check.

Verify failure behavior in an isolated validation checkout: introduce a
temporary type error in source, then in a test, and confirm `npm run check`
fails for each. Include a strictness-sensitive case such as an implicit-any
parameter. Confirm a deliberately failing assertion makes the test command
fail. Remove all probes and rerun the required passing sequence. Record probe
contents, commands, and exit codes; do not retain intentionally broken files.

Run final validation from a clean checkout of the implemented revision with
no preinstalled dependencies or reliance on global tools. Record the full
commit SHA, Node.js/npm/compiler/Vite+/Vitest versions, exact commands, exit
codes, and executed test-file/test counts. Verify installation and checks
leave tracked files unchanged and compiler checking emits no output.
Preserve warnings and failed or blocked outcomes in the evidence.

Hand off the verified local commands to B3 for CI enforcement and updates to
`CONTRIBUTING.md`. B2 leaves the existing CI job and contributor instructions
unchanged; the action build remains a later packaging scope.

## Boundaries

- **Always:** Pin development tools and commit their lockfile; check source
  and tests strictly; preserve baseline evidence; record exact validation
  state and outcomes; review public diffs for restricted consumer details.
- **Ask first:** Replace or upgrade the existing toolchain, add unrelated
  dependencies, weaken checking, or expand into reviewer extraction, action
  packaging, coverage targets, consumer changes, or cutover.
- **Never:** Publish private consumer details or credentials; execute consumer
  PR code with review credentials; suppress type errors to claim success;
  accept an empty test run as validation; or retire the existing reviewer.

## Success Criteria

1. A clean Node.js 24 checkout passes `npm ci`, `npm run lint`,
   `npm run format:check`, `npm run check`, and `npm test -- --run` using
   repository-local pinned tools.
2. Compiler checking covers source, tests, and tool configuration with
   `strict` and `noEmit`; isolated probes prove type errors in both source
   and tests produce nonzero exits, with no compiler output emitted.
3. At least one TypeScript test executes in the Node environment; a failing
   assertion produces a nonzero exit. No no-tests bypass is enabled.
4. The documented commands give B3 the exact local sequence to enforce in
   CI, without implementing B3 as part of B2.
5. Validation evidence identifies the exact implemented revision, environment,
   tool versions, command results, and test counts. Reviewer code, consumer
   configuration, B1 evidence, and the active reviewer remain unchanged.

## Open Questions

None. Record revision-specific validation in
[issue #3](https://github.com/andrewpucci/dependency-update-advisor/issues/3#issuecomment-6116292296)
or its PR.

## Markdown Linter Replacement Amendment

**Status: approved for execution, 2026-12-27.** The user explicitly approved the
draft after a fresh-context review whose findings were addressed, and approved
its implementation plan for execution the same day. Scoped to
[issue #87](https://github.com/andrewpucci/dependency-update-advisor/issues/87).
The user chose `rumdl` on 2026-12-27 after comparing it with a KaTeX override,
`markdownlint-cli2`, `remark-cli`, and a renewed deferral. That choice selects
the tool; the approval above covers this contract.

Implementation: complete under #635–#638.
[#640](https://github.com/andrewpucci/dependency-update-advisor/issues/640)
holds the verification record and stays open until the KaTeX alert is observed
closed after merge.

### Amendment objective

Replace `markdownlint-cli` with
[`rumdl`](https://github.com/rvben/rumdl) so that contributors keep one
non-mutating Markdown check, with no dependency on KaTeX. This removes the
last open advisory on #87,
[GHSA-238p-pmpm-9mq7](https://github.com/advisories/GHSA-238p-pmpm-9mq7),
instead of deferring it. The advisory is low severity and its renderer is
never called here, so the gain is a clean audit and a smaller development
tree, not the repair of a known exposure.

### Previous behavior

Before this change, `npm run lint:md` ran `markdownlint-cli` over `**/*.md`,
including hidden directories, except `.context/**` and `node_modules/**`. Rules
came from `.markdownlint.json`, which turned every rule off and enabled a named
set. [The lint tests](../../tests/lint-markdown.test.ts) ran the `lint:md`
script itself against a fixture.

### New behavior

1. `rumdl` is an exact development pin, first at 0.4.4. `markdownlint-cli` and
   its `run-con` override are removed. No other pin changes.
2. `npm run lint:md` runs this command:

   ```sh
   rumdl check --no-cache --deny-config-warnings \
     --respect-gitignore=false --config .markdownlint.json \
     --exclude ".context/**,node_modules/**" .
   ```

   The cache and Git-ignore flags preserve existing guarantees. The
   configuration-warnings flag adds one: `markdownlint-cli` accepts an unknown
   rule option without comment.
   - `--no-cache`: by default `rumdl` writes `.rumdl_cache`, which CI's
     check for untracked or ignored output would reject.
   - `--deny-config-warnings`: an unusable rule option or suppression comment
     fails the check instead of only printing a warning.
   - `--respect-gitignore=false`: by default `rumdl` skips ignored files,
     which the current command checks.

3. `.markdownlint.json` stays the only rule configuration, with the same rules
   enabled. It spells out three options whose `rumdl` defaults are looser:
   - `MD013`: `ignore_link_urls` is `false`, so a link URL counts toward the
     line length.
   - `MD024`: `siblings_only` is `false`, so a repeated heading is reported
     under any parent and at any level.
   - `MD051`: `ignore_case` is `false`, so `#Abc` does not match `#abc`.
4. Suppression comments hold only rule names, because `rumdl` reads a trailing
   reason as more rule names. The reason in
   [the advisory lookup spec](SPEC-advisory-lookup.md) moves to its own
   comment on the line above.
5. The check stays non-mutating. No script or CI step runs `rumdl fmt` or
   `rumdl check --fix`; `vp fmt` remains the only formatter.
6. A repository test covers the most damaging loss found in testing: a table
   that silently drops content. It fails when a table row in a tracked
   Markdown file has an unescaped `|` inside a code span. GitHub splits the
   cell at that character and drops the cells that no longer fit; `rumdl` does
   not report it, and `vp fmt --check` accepts it once the row is formatted.
7. The CI job, its steps, and `npm run lint` are unchanged.

### Accepted differences

These remain with the options above. Approving this amendment accepts them.
The list is what comparison testing found on 2026-12-27, not a proof that no
others exist.

| Area        | Looser                                                                                            | Stricter                                                                                                                 |
| ----------- | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `MD001`     | —                                                                                                 | After a skip of two or more levels, also reports the next heading at the same level.                                     |
| `MD013`     | Long lines inside HTML blocks and comments.                                                       | Some long headings, emphasized lines, and footnotes that contain links.                                                  |
| `MD024`     | Repeated empty headings.                                                                          | —                                                                                                                        |
| `MD025`     | —                                                                                                 | Later top-level headings when the file does not open with one.                                                           |
| `MD036`     | Bold text that reads `Table of Contents`.                                                         | Bold paragraphs inside list items or with trailing spaces.                                                               |
| `MD040`     | —                                                                                                 | Fences that have only attributes or a title.                                                                             |
| `MD041`     | Files that open with an image.                                                                    | Some files that open with HTML.                                                                                          |
| `MD042`     | —                                                                                                 | References to an empty definition.                                                                                       |
| `MD045`     | An HTML `<img>` without `alt`. Markdown images are still checked.                                 | Markdown images whose alt text is only a space.                                                                          |
| `MD051`     | —                                                                                                 | Fragments in links to other files; `#top` and line fragments such as `#L20`; some heading anchors are built another way. |
| `MD052`     | Some undefined labels, such as `[x][int]`.                                                        | —                                                                                                                        |
| `MD056`     | An unescaped pipe inside a code span (covered by item 6), and a text line directly after a table. | Also checks the delimiter row.                                                                                           |
| `MD059`     | Vague link text with formatting, punctuation, or a line break, such as `More…` or `[**here**]`.   | —                                                                                                                        |
| Suppression | `prettier-ignore` and `rumdl-*` comments also hide errors.                                        | —                                                                                                                        |
| Files       | Symbolic links are skipped.                                                                       | Also checks `.markdown`, `.mdx`, `.mkd`, and `.mdown`.                                                                   |

No tracked file was a symbolic link, used one of those extensions, or held one
of those extra suppression comments when this was drafted.

`rumdl` is a pre-1.0 native binary with one main author and frequent releases
(repository and release list read 2026-12-27).
The exact pin, lockfile integrity hashes, and reviewed Dependabot updates
bound that risk. A rule change in an update appears as a lint or test failure,
or not at all if it only loosens an untested case.

### Testing strategy

Extend the existing lint tests, which run the real script. Each new check must
fail against a named wrong implementation:

| Check                                                                                          | Must fail when                                |
| ---------------------------------------------------------------------------------------------- | --------------------------------------------- |
| Every enabled rule reports a planted error, by rule name, against a list written in the test   | a rule is dropped or misspelled in the config |
| `MD013` reports a line that is too long only because of a link URL                             | `ignore_link_urls` is removed                 |
| A file whose only error is fixable, a fence with no language, exits 1 with its bytes unchanged | `--fix` is added                              |
| Errors in `nested/node_modules/` and `nested/.context/` are reported                           | the exclusions stop being limited to the root |
| The table test reports an unescaped pipe in a code span and accepts an escaped one             | the code-span case is not handled             |
| `MD024` reports a repeat under another parent and at another level                             | `siblings_only` is removed                    |
| `MD051` reports a fragment that differs only by case                                           | `ignore_case` is removed                      |
| An unknown rule option fails the check                                                         | `--deny-config-warnings` is removed           |
| A Git-ignored Markdown file with an error is reported                                          | `--respect-gitignore=false` is removed        |
| A run leaves no new file in the fixture                                                        | `--no-cache` is removed                       |

The planted-error check matters most: with either linter, a misspelled rule
name in the configuration is silently ignored and the check still passes. Its
rule list must not be read from the configuration, or dropping a rule would
drop its check too. The existing unchanged-files assertions do not prove the
check is non-mutating, because `rumdl` cannot fix the error they plant. The
existing tests for hidden files, exclusions, disabled rules, unchanged
files, and malformed configuration must keep passing. The test environment
drops inherited `RUMDL_*` variables, as it does `markdownlint_*` today, because
they can change the output or, with `RUMDL_BINARY`, replace the linter.

### Amendment boundaries

These add to the boundaries above.

- **Ask first:** disable a rule, loosen an option, accept a difference not
  listed here, or adopt `rumdl` rules beyond the current set.
- **Never:** reformat documents with `rumdl`, use `npm audit fix --force`, add
  an audit severity filter, or change production dependencies or the action
  bundle as part of this work.

### Success criteria

1. From a clean checkout, the full
   [CI sequence](../../CONTRIBUTING.md#repository-quality-checks) passes,
   including the bundle and untracked-output checks, and a real
   `Repository quality` run passes on Linux.
2. `npm audit` and `npm audit --omit=dev` are run at the candidate revision and
   recorded with separate exit codes. KaTeX, `markdownlint`, and
   `markdownlint-cli` are absent from the lockfile. Any new finding is
   reported, not suppressed.
3. The lockfile adds only `rumdl` and its platform packages, including macOS
   and Linux. Every package that remains keeps its version and integrity hash;
   dependency-type flags may change as npm recomputes them.
4. Every new check in the testing strategy is shown to fail on its named wrong
   implementation, then pass.
5. No current instruction or comment presents `markdownlint-cli` as the linter:
   the pins in this spec and the [CI enforcement spec](SPEC-ci-enforcement.md),
   the file selection in `CONTRIBUTING.md`, and the comments in
   `scripts/limits/budget-guide.ts` and `tests/lint-markdown.test.ts`. The
   limit register's mutation-test note stays as the record of that task.
6. After the change merges, the KaTeX Dependabot alert is observed closed and
   the result is recorded on #87. That record states that this change replaces
   the KaTeX deferral, last renewed there on 2026-12-11 with review on
   2027-03-11.

Rollback is a revert of the change; no document depends on `rumdl`.

### Out of scope

- Native `.rumdl.toml` configuration: the JSON file works and keeps rollback
  simple.
- `rumdl`-only rules, such as checking that relative links resolve: a separate
  decision with its own document changes.
- A standing audit-triage policy: #87 does not ask for one.
