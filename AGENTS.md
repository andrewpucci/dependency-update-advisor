# Repository agent instructions

This file is project-specific and applies to work in
`dependency-update-advisor`. Read [CONTEXT.md](CONTEXT.md), the
[capability map](docs/specs/README.md), the relevant module spec, and
`git status` before changing files. Treat a draft as a draft;
conversation history alone is not approval. The user invoking `as-plan` on a
reviewed draft spec is explicit approval of that spec for planning; record it
in the spec. Plan and execution approval remain separate gates.

## Current phase

See [CONTEXT.md](CONTEXT.md) for the current checkpoint. Do not treat example
commands in draft specs as executable until the corresponding tooling exists.

## Sources of truth

- The [capability map](docs/specs/README.md) indexes modules and their approval
  state. Keep the map and module specs together in `docs/specs/` when applying
  a spec-driven workflow.
- Each `docs/specs/SPEC-*.md` records a module or cross-cutting contract. Index
  new specs in the map and record explicit approval in the file before planning
  or implementing that scope.
- `CONTEXT.md` is a one-screen orientation index (aim for 40 lines or fewer).
  It holds only the current checkpoint and links. Replace stale status when a
  phase changes, and don't append session logs. Put a rule in this file,
  `CONTRIBUTING.md`, or the spec that owns it, and a module's status in the
  capability map.
- Approved architectural decisions belong in `docs/adr/` when they need a
  durable explanation of why. Follow the [ADR guide](docs/adr/README.md):
  create a record when a specific decision is ready, not as a placeholder.
- Keep verification commands and behavioral limits in repository docs.
  Record revision-specific results and development history in the relevant
  issue or PR, with links to CI runs.
- The [PR review guide](docs/pr-review.md) defines which review findings block
  merge and how to rate non-blocking effort; apply it when reviewing changes or
  fixing review findings.
- Use GitHub Issues for individual implementation tasks. If an approved plan
  needs an ordered working handoff, use `tasks/plan.md` in your checkout and
  link its issues. Git ignores that file, so keep anything lasting in the issues.
- Unless the user names a task, take the next unblocked issue in the
  [implementation project](https://github.com/users/andrewpucci/projects/2)'s
  Work order.
- When creating a task issue, link it as a sub-issue of its parent in plan
  order and add it to the
  [implementation project](https://github.com/users/andrewpucci/projects/2)
  with Status `Todo`. Give it a whole-number Work order as the project's
  README describes.

## Boundaries

- This repository is public. Do not commit private consumer PR links, exact
  source paths, excerpt allowlists, credentials, raw model payloads, or
  unsanitized fixtures. Keep those records in their consumer repositories.
- Keep each consumer's `dependabot.yml`, provider secret, excerpt choice, and
  review policy local. The shared repository defines only the schema and
  reviewer behavior.
- Preserve fail-secure coverage and the trusted-workflow boundary defined in
  the specs. Keep the old reviewer active until parity and cutover gates pass.
- Do not copy personal machine instructions or the full upstream
  `agent-skills` package into this repository. Use installed skills as a
  process; store project contracts and decisions here.
- Do not invent quality thresholds, approval, or completed verification.
  Report exactly which commands ran and against which revision.

## Verification

For documentation changes, run `npm run lint:md`, `npm run format:check`, and
`git diff --check`; inspect the staged diff for private consumer details
before publishing. Once code exists, run the commands documented in the
repository and relevant spec before committing.
