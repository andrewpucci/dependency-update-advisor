# Dependency Update Advisor context

## Current checkpoint

[C1 config](docs/specs/SPEC-config-parser.md), [C2 context](docs/specs/SPEC-source-context.md),
[C3 policy](docs/specs/SPEC-advisory-policy.md), [T1 verification](docs/specs/SPEC-event-verification.md),
[T2 status](docs/specs/SPEC-execution-status.md), [T3 comments](docs/specs/SPEC-managed-comments.md),
[T4 packet validation](docs/specs/SPEC-review-packet.md), [T5 decision units](docs/specs/SPEC-decision-units.md),
and [D1 reads](docs/specs/SPEC-github-read.md) are merged into `main`.
The shared workflow remains fail closed and the old reviewer stays active.
[W2 orchestration](docs/specs/SPEC-review-orchestration.md) is merged;
[C4 Dependabot roots](docs/specs/SPEC-dependabot-roots.md) supplies its
collectors' trusted roots.
[G1 publication](docs/specs/SPEC-review-publication.md) (#576) makes the
action write statuses and comments; R1's caller is pinned to it for the live
trial ([#288](https://github.com/andrewpucci/dependency-update-advisor/issues/288)).

[M1 transport](docs/specs/SPEC-mistral-transport.md), with its #413 reference
category revision, and [M2 batching](docs/specs/SPEC-analysis-batches.md),
including M2 timing and split-depth diagnostics, are merged. The R1
`render-size` outcome is decided and its comment capacity amendment is merged
([#348](https://github.com/andrewpucci/dependency-update-advisor/issues/348)).
[Evidence coverage](docs/specs/SPEC-evidence-coverage.md) ([#350](https://github.com/andrewpucci/dependency-update-advisor/issues/350))
is merged with its fitted share values applied; still open is its token charge
follow-up [#523](https://github.com/andrewpucci/dependency-update-advisor/issues/523).
The [capability map](docs/specs/README.md) is authoritative for all contract
status and remaining integration gates.

## Next action

Run the R1 live trial
([#288](https://github.com/andrewpucci/dependency-update-advisor/issues/288));
its success case waits on a plan for two approved amendments,
[unchanged overrides](docs/specs/SPEC-npm-inventory.md#unchanged-overrides-amendment)
and [answered release lookups](docs/specs/SPEC-upstream-evidence.md#answered-release-lookup-amendment).
A local R1 measurement or replay accepts each change before any re-pin (waived
2026-12-20 and 2026-12-21). [Working order](https://github.com/users/andrewpucci/projects/2).
Adoption, parity, and cutover remain separate gates.

- The [ADR guide](docs/adr/README.md) indexes durable architecture decisions.
- Issues/PRs hold task results; `tasks/plan.md` is gitignored.
