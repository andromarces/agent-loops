# 0247. Accept the worker shell policy on the headless command and batch runs

## Status

accepted

Partially supersedes [ADR 0243: Deny the shell of a worker turn on an opt-in run](0243-deny-the-shell-of-a-worker-turn-on-an-opt-in-run.md) (decision 1). ADR 0243 is `partially-superseded`, because only its rule that the headless command and batch take no such flag is replaced, and its other decisions hold. Both ADRs record the partial supersession.

## Supersedes

This ADR partially supersedes [ADR 0243: Deny the shell of a worker turn on an opt-in run](0243-deny-the-shell-of-a-worker-turn-on-an-opt-in-run.md). The replaced part is decision 1's rule that the headless `agent-loop` command and `agent-loop batch` take no such flag. ADR 0243 keeps its opt-in init flag, its state field, and the refusal of a later call that turns the policy on; its adapter enforcement and the refusal of a CLI whose denial is not proven; its per-CLI mechanism; and its tests of the adapter denial. ADR 0243 does not supersede any part of this ADR.

## Date

2026-12-14

## Context

ADR 0243 introduced `--worker-no-shell` on the interactive `role dispatch` init call, and it deliberately left the headless `agent-loop` command and `agent-loop batch` without the flag. A read-only verification task that runs headless or as a batch item therefore could not ask for the CLI-enforced denial. Issue #2302 asks for the same policy on both paths.

The refusal of a worker CLI whose denial the runtime cannot prove lived in `src/role/args.mjs` beside the role parser, and it read `noShellAgents` in `src/agents/index.mjs`. A second copy in another parser would drift from that set as adapters gain a verified denial.

## Decision

1. **One shared refusal.** `workerNoShellRefusal` moves to `src/lib/worker-no-shell.mjs`, and the `role dispatch`, headless, and `batch start` parsers call it. It reads `noShellAgents` from `src/agents/index.mjs` and never copies the list, so a worker CLI that a later change adds to that set is accepted by all three parsers with no parser change. The `role dispatch` refusal text and behavior stay unchanged.
2. **Headless command.** `agent-loop` takes `--worker-no-shell`. It refuses a supported worker CLI whose denial is not proven (`codex` and `agy`) with the shared text before any transcript write, session record, work tree change, or child start. An unknown worker CLI keeps the generic `Unsupported worker` message, and a headless run always names a worker CLI, so the missing-worker refusal of `role dispatch` has no case here. Every worker turn of the run carries the denial through the same adapter option that `role dispatch` sets, and a reviewer turn carries none. A worker model probe of a continued run is a worker turn too, so it carries the denial. The transcript records `workerNoShell: true`; a `--continue-from` run keeps the stored value, and a continuation that names the flag on a run that stored none is refused before the sleep helper, any turn, or any state write.
3. **Batch start.** `batch start` takes the flag and refuses the same worker CLIs before any batch state write or child start. The batch settings store `workerNoShell`, and `childArguments` passes `--worker-no-shell` to each child whose item runs a worker turn. A review-only item runs no worker turn, so its child receives no flag and the launch stays accepted. `batch resume` rebuilds the setting through the one stored-settings point, `storedBatchSettings`, and a batch state written before the field reads as off. A resume names no settings flag, so a stored value cannot be changed there; the headless continuation keeps the stored value and refuses a change, as the role path does.
4. **Docs and help.** `--help`, the role, batch, and headless reference docs, and the orchestrator instructions state the flag on all three commands.
5. **Each refusal keeps its own message.** The shared refusal names the flag and the worker CLI for a supported CLI whose denial is not proven (`codex` and `agy`), and names the accepted CLIs from `noShellAgents`. An unknown worker CLI keeps the existing `Unsupported worker: <cli>` message, and a work-mode init or a headless or batch command without a worker keeps the existing required-role refusal before the shared refusal runs. Only a role `review-only` init, where `--worker` is optional, reaches the shared sentence that the flag needs a worker. There is no prompt-text fallback.

## Consequences

- An operator can run a read-only worker with the process-launch tools denied on a headless run and on a batch item. This is not limited to an interactive dispatch. [ADR 0420](0420-deny-worktree-creation-on-opencode-no-shell-turns.md) and [ADR 0421](0421-deny-the-opencode-api-fetch-route-in-the-delegation-denying-entries.md) add runtime denies for two OpenCode routes. ADR 0421 names the later rules that can override a deny.
- A batch of mixed items applies the policy only to the items that run a worker turn, so a review-only item of the same batch keeps its accepted launch.
- A batch state written before this change holds no field, reads as off, and keeps that value on resume until a new batch start names the flag.
- The refusal follows `noShellAgents`, so the OpenCode denial of [ADR 0245](0245-hold-the-opencode-runtime-permission-rules-in-an-agent-entry.md) is accepted by the headless command and `batch start` with no parser change.
- The policy still depends on a live probe of each CLI. The per-CLI limits, the tool classifications, and the unprobed surfaces recorded in ADR 0243 stay in force.

## Links

- [Issue #2302: Accept --worker-no-shell on the headless command and in batch runs](https://github.com/andromarces/agent-loops/issues/2302)
- [PR #2306](https://github.com/andromarces/agent-loops/pull/2306)
- [ADR 0243](0243-deny-the-shell-of-a-worker-turn-on-an-opt-in-run.md)
- Implementation: `workerNoShellRefusal` in `src/lib/worker-no-shell.mjs`, its callers in `src/role/args.mjs`, `src/cli.mjs`, and `src/batch/args.mjs`, the `workerNoShell` run input in `src/runtime.mjs`, the transcript field and its continuation check in `src/lib/transcript.mjs` and `src/lib/continuation.mjs`, and the batch settings, child arguments, and resume point in `src/batch/worker.mjs`, `src/batch/supervisor.mjs`, and `src/batch/cli.mjs`
- Tests: `tests/cli.worker-no-shell.test.mjs`, `tests/batch/args.test.mjs`, `tests/batch/worker.test.mjs`, `tests/batch/cli.test.mjs`, `tests/batch/supervisor.scheduling.test.mjs`, and the unchanged `tests/role/index.worker-no-shell.test.mjs`
- [ADR Index](README.md)

## Authors

Andro Marces
