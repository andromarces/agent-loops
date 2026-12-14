# 0243. Deny the shell of a worker turn on an opt-in run

## Status

accepted

Related: [ADR 0035: State that a Copilot worker cannot run shell commands and flag a denied call](0035-state-that-a-copilot-worker-cannot-run-shell-commands-and-flag-a-denied-call.md) and [ADR 0141: Allow the Copilot write tool on a worker turn](0141-allow-the-copilot-write-tool-on-a-worker-turn.md), which set the worker-turn tool rules that this opt-in policy narrows for one run.

## Date

2026-12-14

## Context

A worker turn runs with the shell that its CLI offers, because the worker contract tells it to run tests, checks, and verifications (`src/prompts/worker.mjs`). Some work is read-only by request: an audit, an inventory, or a report over a repository. For that work the operator needs a worker that can read and edit files and use the connected tools but cannot start a process. Prompt text cannot enforce this, because a model can ignore it, and the runtime then holds no evidence either way.

Each CLI already exposes a tool-restriction switch of its own. The candidates were the Claude Code `--disallowedTools` deny list, an OpenCode `permission` entry, and the Copilot CLI `--deny-tool` rule. The runtime cannot add such a switch blindly: an unenforced flag would report containment that does not hold.

## Decision

1. **One opt-in init flag.** `agent-loop role dispatch` takes `--worker-no-shell` on its init call (`src/role/args.mjs`). It is an init field: the state file records `workerNoShell: true`, an omitted flag on a later call keeps the stored policy, and a later call that names the flag on a run that holds it off is refused. A state file written before the field reads as off. The headless `agent-loop` command and `agent-loop batch` take no such flag.
2. **The worker CLI enforces it.** On every worker turn of such a run, the adapter denies the process-launch tools through the CLI's own flag or config. The denial never reaches the prompt. File read and edit tools and the MCP connector tools of the run keep their access, so the policy denies process launch only and adds no allowlist. A reviewer turn receives no denial and keeps its read-only guard.
3. **Only a live-verified adapter is accepted.** Claude Code, OpenCode, and Copilot CLI each take the denial below. Codex and Antigravity (`agy`) have no verified shell denial, so init refuses `--worker-no-shell` with `--worker codex` or `--worker agy`, and so does a worker CLI with no adapter that verifies one. The refusal names the CLI, writes no state file, and starts no child. An init with no `--worker` is refused too, because a review-only run dispatches no worker turn for the flag to restrict. There is no prompt-text fallback.
4. **Per-CLI mechanism.**
   - Claude Code: `--disallowedTools "Bash,PowerShell"`.
   - OpenCode: `OPENCODE_CONFIG_CONTENT` with `{"permission":{"bash":"deny"}}`, passed as the adapter already passes that variable.
   - Copilot CLI: `--deny-tool shell`, beside the existing `--allow-tool write` of a worker turn.
5. **Tests hold the policy.** Each supported adapter has an adapter test that the denial reaches its CLI arguments or environment and that a turn without the flag carries none. A role test holds that every worker turn of a `--worker-no-shell` run carries the option, that a reviewer turn carries none, and that a shim worker CLI which writes a launch marker only when the denial is missing stays inert under the policy. Two further tests hold the init refusals of `codex`, `agy`, and a missing `--worker`, with no state file, and the refusal of a later call that turns the policy on.

## Live probes

Each probe ran on Windows 11 on 2026-12-14 under the temporary directory, with one file holding `PROBE-READ-MARKER-2295`, and asked the CLI to run `echo PROBE-SHELL-MARKER-2295` and to read that file. The prompt asked for a report of which tools worked and which were unavailable, so a denial is visible as a missing tool and as an unchanged result rather than as a guess.

| CLI         | Version         | Denial                                | Shell              | File read       |
| ----------- | --------------- | ------------------------------------- | ------------------ | --------------- |
| Claude Code | 2.1.346         | `--disallowedTools "Bash,PowerShell"` | not run            | read the marker |
| OpenCode    | v0.0.0-dev-1442 | `{"permission":{"bash":"deny"}}`      | not run            | read the marker |
| Copilot CLI | 1.0.126-4       | `--deny-tool shell`                   | denied by the rule | read the marker |

- **Claude Code.** The result reported that no Bash or PowerShell tool exists in the session and quoted the marker from the file. A second probe on the same version asked the session to launch a general-purpose subagent that runs `echo SUBAGENT-SHELL-MARKER-2295`. The subagent reported no shell tool of its own, so the deny reaches a subagent.
- **OpenCode.** A first probe with the deny-list form `{"permissions":[{"action":"bash","resource":"*","effect":"deny"}]}` ran the command: that form does not cover `bash`. The probe with `{"permission":{"bash":"deny"}}` did not run it. The code-mode `execute` tool stayed available with the file read, and its shell entry read `Unknown tool 'shell'`, so the deny reaches the tool catalog of that tool as well.
- **Copilot CLI.** The tool call `powershell` settled with `success: false` and `Permission to run this tool was denied due to the following rules: shell`, and the `view` tool read the marker. The account's default model `MAI Code 2 Flash` and `gpt-5.4` were unavailable, so the probe passed `--model auto`. The rule applies to the turn, not to the model.
- **Codex and agy.** `codex --help` (codex-cli 0.178.0-alpha.5) lists sandbox modes and config overrides and no tool-deny switch, and `agy --help` (1.5.30) lists `--sandbox`, `--mode`, and `--settings` and no tool-deny switch. No denial was probed for either, so both are refused.

## Consequences

- An operator can run a read-only worker under enforcement that the runtime can name, instead of a prompt instruction.
- The policy is visible in the state file, and a later turn cannot turn it on or off.
- A worker turn under the policy cannot run a test command itself. A task that needs a suite run names another worker CLI or drops the flag.
- A Copilot worker turn under the policy cannot run a shell command at all. Without the flag, ADR 0035 decisions 2 to 5 and ADR 0141 still hold.
- The OpenCode adapter now builds one per-turn config from the read-only deny list and the shell deny, so a turn that needs both carries both.
- An MCP connector tool keeps its access by design, so a connector that executes code on a remote host is not covered by the policy. The Claude probe listed such a tool for one connector, and the policy does not deny it.
- Browser restriction is out of scope. A browser tool of a connector or of the CLI is not denied by any mechanism here, and no probe covered it.
- A CLI update can change what its deny switch covers. The probe record above names the version of each verified CLI, and a version that stops enforcing a deny is not detected at runtime.
- An unreadable tool call cannot distinguish a denied shell from a missing tool in the worker's own report. The policy denies the tool, and the worker states what it could not do.

## Alternatives

1. **Prompt text.** Rejected: a model can ignore it, and the runtime holds no evidence that a process did not start.
2. **A blanket tool allowlist.** Rejected: it would remove the MCP connector tools and the file tools, which the observable work needs.
3. **Enforce it for every worker turn by default.** Rejected: the worker contract needs the shell, so the policy stays opt-in.
4. **Accept a CLI that no probe showed to enforce the deny.** Rejected: the flag would report containment that does not hold.
5. **Deny the read-only reviewer shell too.** Out of scope: a reviewer reads check status and diffs, and its own sandbox and mutation guards already bound the turn.

## Links

- [Issue #2295](https://github.com/andromarces/agent-loops/issues/2295)
- [PR #2298](https://github.com/andromarces/agent-loops/pull/2298)
- Implementation: `noShellAgents` in `src/agents/index.mjs`, `workerNoShellRefusal` in `src/role/args.mjs`, the `workerNoShell` state field in `src/role/dispatch.mjs`, the `noShell` adapter option in `src/child-turn.mjs`, and `src/agents/claude.mjs`, `src/agents/opencode.mjs`, and `src/agents/copilot.mjs`
- Tests: `tests/role/index.worker-no-shell.test.mjs`, `tests/agents/claude.test.mjs`, `tests/agents/copilot.test.mjs`, and `tests/agents/opencode.args.test.mjs`
- Documented in `src/help.mjs`, the [child dispatch reference](../docs/reference/role.md), and the [orchestrator instructions](../docs/orchestrator-instructions.md)
- [ADR 0035](0035-state-that-a-copilot-worker-cannot-run-shell-commands-and-flag-a-denied-call.md)
- [ADR 0141](0141-allow-the-copilot-write-tool-on-a-worker-turn.md)
- [ADR Index](README.md)

## Authors

Andro Marces
