# 0314. Let the parent switch the worker CLI on the same run

## Status

accepted

## Supersedes

This ADR partially supersedes
[ADR 0313: Let the parent switch the worker model after an approved no-progress turn](0313-let-the-parent-switch-the-worker-model-after-an-approved-no-progress-turn.md).
The replaced parts are:

- Decision 5's rule that `set-model` cannot change the worker CLI and that a fallback on another CLI needs `abort` and a new run.
- Decision 5's rule that only a same-CLI fallback worker model counts as approval.
- The consequence that the unchanged-head rule gives the parent a stop condition before more no-progress turns, only for the path that named a worker CLI fallback.

Every other decision, consequence, and alternative of ADR 0313 stays in force.

## Date

2026-12-25

## Context

ADR 0313 lets the parent replace a worker model on the same run.
It still requires `abort` and a new run when the fallback worker is on another CLI.
The new run loses the reviewer session and turn history (issue #2524).

ADR 0183 already allows a reviewer CLI switch after a provider-safety refusal.

## Decision

1. **Worker CLI option.** `role set-model` accepts `--worker <cli>` with `--worker-model` and an optional `--worker-effort`.
   An omitted effort clears the stored worker effort.
2. **Same signals.** A changed worker CLI needs a latest worker turn with `refusedModel`, a latest worker turn with `transient: "no-route"`, or `--user-approved`.
   The check applies with or without an earlier `ok` worker turn.
3. **Same-CLI value.** A `--worker` value that names the stored CLI is not a CLI change.
   It follows the existing model rules and records no `cliChanges` entry.
4. **Validation.** The target CLI, model, and effort follow the init rules.
   A target that cannot hold a stored `--worker-no-shell` or `--worker-no-browser` restriction is refused.
5. **New session.** A successful worker CLI change clears the worker session and its conversation marks.
   The next worker turn starts a new session with the init task.
   The reviewer session, `stepsUsed`, turn history, and PR stay unchanged.
6. **Record and scope.** A CLI change appends `{role:"worker", from, to, at}` to `cliChanges` and returns `kind` and `previousKind`.
   A refused call writes no state.
   Worker and reviewer change flags in one call stay refused.
   The change applies to interactive `role` runs only.
7. **Parent rule.** A fallback worker CLI named in the invocation counts as approval, as a same-CLI fallback model does now.

## Consequences

- A fallback worker on another CLI no longer needs `abort` and a new run.
- The reviewer keeps its session and the run keeps its history.
- A target CLI must still prove the stored worker restrictions.

## Alternatives

1. **Keep abort for a worker CLI change.** Not taken. It loses the reviewer session and turn history.
2. **Allow a worker CLI change without the three signals.** Not taken. It would replace a working worker conversation.

## Authors

Andro Marces

## Links

- [Issue #2524: Let the parent switch the worker CLI on the same run](https://github.com/andromarces/agent-loops/issues/2524)
- [ADR 0183: Let the parent switch the reviewer CLI after a provider-safety refusal](0183-let-the-parent-switch-the-reviewer-cli-after-a-provider-safety-refusal.md)
- [ADR 0313: Let the parent switch the worker model after an approved no-progress turn](0313-let-the-parent-switch-the-worker-model-after-an-approved-no-progress-turn.md)
- Implementation: `src/role/index.mjs`, `src/role/args.mjs`, `src/help.mjs`, `docs/orchestrator/blockers-and-terminal-states.md`, `docs/reference/role.md`
- [ADR Index](README.md)
