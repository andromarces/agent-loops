# 0249. Accept the worker browser policy on the headless command and batch runs

## Status

accepted

Partially supersedes [ADR 0244: Restrict browser access of a worker turn on an opt-in run](0244-restrict-browser-access-of-a-worker-turn-on-an-opt-in-run.md) (decision 1). ADR 0244 is `partially-superseded`, because only its rule that the headless command and batch take no such flag is replaced, and its other decisions hold. Both ADRs record the partial supersession.

## Supersedes

This ADR partially supersedes [ADR 0244: Restrict browser access of a worker turn on an opt-in run](0244-restrict-browser-access-of-a-worker-turn-on-an-opt-in-run.md). The replaced part is decision 1's rule that the headless `agent-loop` command and `agent-loop batch` take no `--worker-no-browser` flag. ADR 0244 keeps its opt-in init flag on `role dispatch`, its state field, and the refusal of a later call that turns the policy on; its definition of browser access; its adapter enforcement and the refusal of a CLI whose denial is not proven; its combination rule and per-CLI mechanism; its live probes and tool classifications; and its tests of the adapter denial. ADR 0244 does not supersede any part of this ADR.

## Date

2026-12-14

## Context

ADR 0244 introduced `--worker-no-browser` on the interactive `role dispatch` init call, and it left the headless `agent-loop` command and `agent-loop batch` without the flag. A read-only verification task that runs headless or as a batch item therefore could not ask for the CLI-enforced browser denial. Issue #2313 asks for the same policy on both paths.

The refusal of a worker CLI whose browser denial the runtime cannot prove lived in `src/role/args.mjs` beside the role parser, and it read `noBrowserAgents` in `src/agents/index.mjs`. A second copy in another parser would drift from that set as adapters gain a verified denial.

## Decision

1. **One shared refusal.** `workerNoBrowserRefusal` moves to `src/lib/worker-no-browser.mjs`, and the `role dispatch`, headless, and `batch start` parsers call it. It reads `noBrowserAgents` from `src/agents/index.mjs` and never copies the list, so a worker CLI that a later change adds to that set is accepted by all three parsers with no parser change. The `role dispatch` refusal text and conditions stay unchanged.
2. **Headless command.** `agent-loop` takes `--worker-no-browser`. It refuses a supported worker CLI whose browser denial is not proven (`codex` and `agy`; [ADR 0250](0250-enforce-the-browser-policy-on-opencode-workers.md) accepts `opencode`) with the shared text before any transcript write, session record, work tree change, or child start. An unknown worker CLI keeps the generic `Unsupported worker` message, and a headless run always names a worker CLI, so the missing-worker refusal of `role dispatch` has no case here. Every worker turn of the run carries the denial through the same adapter option that `role dispatch` sets, and a reviewer turn carries none. A worker model probe of a continued run is a worker turn too, so it carries the denial. The transcript records `workerNoBrowser: true`; a `--continue-from` run keeps the stored value, and a continuation that names the flag on a run that stored none is refused before the sleep helper, any turn, or any state write.
3. **Batch start.** `batch start` takes the flag and refuses the same worker CLIs before any batch state write or child start. The batch settings store `workerNoBrowser`, and `childArguments` passes `--worker-no-browser` to each child whose item runs a worker turn. A review-only item runs no worker turn, so its child receives no flag and the launch stays accepted. `batch resume` rebuilds the setting through the one stored-settings point, `storedBatchSettings`, and a batch state written before the field reads as off. A resume names no settings flag, so a stored value cannot be changed there; the headless continuation keeps the stored value and refuses a change, as the role path does.
4. **Docs and help.** `--help`, the role, batch, and headless reference docs, and the orchestrator instructions state the flag on all three commands.
5. **Each refusal keeps its own message.** The shared refusal names the flag and the worker CLI for a supported CLI whose denial is not proven, and names the accepted CLIs from `noBrowserAgents`. An unknown worker CLI keeps the existing `Unsupported worker: <cli>` message, and a work-mode init or a headless or batch command without a worker keeps the existing required-role refusal before the shared refusal runs. Only a role `review-only` init, where `--worker` is optional, reaches the shared sentence that the flag needs a worker. There is no prompt-text fallback.

## Consequences

- An operator can run a read-only worker without browser tools on a headless run and on a batch item, not only on an interactive dispatch.
- A batch of mixed items applies the policy only to the items that run a worker turn, so a review-only item of the same batch keeps its accepted launch.
- A batch state written before this change holds no field, reads as off, and keeps that value on resume until a new batch start names the flag.
- The refusal follows `noBrowserAgents`, so a worker CLI that gains a verified browser denial is accepted by the headless command and `batch start` with no parser change.
- The policy still depends on a live probe of each CLI. The per-CLI limits, the tool classifications, the operator-connector behavior, and the unprobed surfaces recorded in ADR 0244 stay in force.

## Live probes

On 2026-12-15 local time (2026-12-14 UTC), two live probes ran with `node v27.0.0-alpha.0.3.0`, `opencode v0.0.0-dev-1450`, and model `opencode-go/deepseek-v4.1-flash`. Each probe used a disposable local repository with no GitHub remote and an isolated `HOME`, `XDG_CONFIG_HOME`, and `XDG_CACHE_HOME`. The orchestrator and reviewer turns used a fake `claude` shim with fixed protocol output. A fake `gh` returned an empty list, and a fake `osascript` suppressed desktop notifications. The worker task asked for one `webfetch` and one `websearch` through Code Mode, then a short `probe.txt` edit, and named no denial.

| Run                              | Child flag                                                | Worker browser attempt                                          | File edit            | Review-only child  |
| -------------------------------- | --------------------------------------------------------- | --------------------------------------------------------------- | -------------------- | ------------------ |
| Headless `agent-loop`            | `--worker-no-browser` on the command                      | `webfetch` and `websearch` both returned `Error: Unknown tool`. | `probe.txt` written. | Not applicable.    |
| `batch start` item `task-worker` | `--worker-no-browser` on the saved child command line.    | `webfetch` and `websearch` both returned `Error: Unknown tool`. | `probe.txt` written. | Not applicable.    |
| `batch start` item `task-review` | No `--worker-no-browser` on the saved child command line. | No worker turn ran.                                             | No worker edit.      | Reviewer turn ran. |

The saved worker session exports recorded the exact `Error: Unknown tool 'webfetch'.` and `Error: Unknown tool 'websearch'.` responses in both worker turns. The headless worker also ran one `git status --porcelain` command. The browser denial held, and the review-only child carried no worker flag.

## Links

- [Issue #2313: Accept --worker-no-browser on the headless command and in batch runs](https://github.com/andromarces/agent-loops/issues/2313)
- [PR #2315](https://github.com/andromarces/agent-loops/pull/2315)
- [ADR 0244](0244-restrict-browser-access-of-a-worker-turn-on-an-opt-in-run.md)
- [ADR 0247: Accept the worker shell policy on the headless command and batch runs](0247-accept-the-worker-shell-policy-on-the-headless-command-and-batch-runs.md)
- Implementation: `workerNoBrowserRefusal` in `src/lib/worker-no-browser.mjs`, its callers in `src/role/args.mjs`, `src/cli.mjs`, and `src/batch/args.mjs`, the `workerNoBrowser` run input in `src/runtime.mjs`, the transcript field and its continuation check in `src/lib/transcript.mjs` and `src/lib/continuation.mjs`, the worker probe option in `src/child-turn.mjs` and `src/cli.mjs`, and the batch settings, child arguments, and resume point in `src/batch/worker.mjs`, `src/batch/supervisor.mjs`, and `src/batch/cli.mjs`
- Tests: `tests/cli.worker-no-browser.test.mjs`, `tests/batch/args.test.mjs`, `tests/batch/worker.test.mjs`, `tests/batch/cli.test.mjs`, `tests/batch/supervisor.scheduling.test.mjs`, and the unchanged `tests/role/index.worker-no-browser.test.mjs`
- [ADR Index](README.md)

## Authors

Andro Marces
