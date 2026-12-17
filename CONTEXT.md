# Dependency Update Advisor context

## Current checkpoint

[C1 config](docs/specs/SPEC-config-parser.md), [C2 context](docs/specs/SPEC-source-context.md),
[C3 policy](docs/specs/SPEC-advisory-policy.md), [T1 verification](docs/specs/SPEC-event-verification.md),
[T2 status](docs/specs/SPEC-execution-status.md), [T3 comments](docs/specs/SPEC-managed-comments.md),
[T4 packet validation](docs/specs/SPEC-review-packet.md), [T5 decision units](docs/specs/SPEC-decision-units.md),
and [D1 reads](docs/specs/SPEC-github-read.md) are merged into `main`.
The shared workflow remains fail closed and the old reviewer stays active.
[W2 orchestration](docs/specs/SPEC-review-orchestration.md) is merged as a
no-write rehearsal; [C4 Dependabot roots](docs/specs/SPEC-dependabot-roots.md)
supplies its collectors' trusted roots. Its diagnostic history and separate
publication/production-claim gates are in the W2 spec.

[M1 transport](docs/specs/SPEC-mistral-transport.md) and
[M2 batching](docs/specs/SPEC-analysis-batches.md), including M2 timing and
split-depth diagnostics, are merged. The R1 `render-size` outcome is decided
and its comment capacity amendment is merged
([#348](https://github.com/andrewpucci/dependency-update-advisor/issues/348)).
[Evidence coverage](docs/specs/SPEC-evidence-coverage.md) ([#350](https://github.com/andrewpucci/dependency-update-advisor/issues/350))
is merged with its fitted share values applied; still open is its token charge
follow-up [#523](https://github.com/andrewpucci/dependency-update-advisor/issues/523).
The [capability map](docs/specs/README.md) is authoritative for all contract
status and remaining integration gates.

## Next action

Plan the approved
[reference category revision](docs/specs/SPEC-mistral-transport.md#reference-category-revision-413)
for [#413](https://github.com/andrewpucci/dependency-update-advisor/issues/413),
whose sanitized `reference` breakdown is recorded on the issue.
[#412](https://github.com/andrewpucci/dependency-update-advisor/issues/412)
stays open: after the link and finding compaction (#551), the R1 replay's
required brief is below the #348 baseline but over half the comment cap. The
approved
[closure basis revision](docs/specs/SPEC-comment-experience.md#closure-basis-revision-412)
closes it on that replay instead of half the cap. The
[implementation project](https://github.com/users/andrewpucci/projects/2)
holds the full working order. Each change is accepted by a local R1
measurement or replay before any re-pin. Publication, production claim
storage, adoption, parity, and cutover remain separate gates.

- The [ADR guide](docs/adr/README.md) indexes durable architecture decisions.
- Issues/PRs hold task results; `tasks/plan.md` is gitignored.
