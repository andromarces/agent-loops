# 0404. Deny the delegation routes on read-only OpenCode no-shell turns

## Status

partially-superseded

Superseded by: the deny list of decision 1, decision 3, and the `opencode.worktree_create` statements in Consequences, replaced by [ADR 0420](0420-deny-worktree-creation-on-opencode-no-shell-turns.md). Superseded by: decision 3 and the statements about `opencode_api`, replaced by [ADR 0421](0421-deny-the-opencode-api-fetch-route-in-the-delegation-denying-entries.md). In force: every other part.

Partially supersedes [ADR 0259: Deny automation and session routes on OpenCode no-shell workers](0259-deny-automation-and-session-routes-on-opencode-no-shell-workers.md). The replaced parts are decision 4, the consequence about the read-only no-shell plan entry, and alternative 3. Every other part stays in force.

Partially supersedes [ADR 0245: Hold the OpenCode runtime permission rules in an agent entry](0245-hold-the-opencode-runtime-permission-rules-in-an-agent-entry.md). The replaced part is the read-only worker turn entry of decision 2. Every other part that ADR 0259 left in force stays in force.

## Superseded by

Partially superseded by [ADR 0420: Deny worktree creation on OpenCode no-shell turns](0420-deny-worktree-creation-on-opencode-no-shell-turns.md). The replaced parts are the deny list of decision 1, decision 3, and the `opencode.worktree_create` statements in Consequences.

Partially superseded by [ADR 0421: Deny the OpenCode API fetch route in the delegation-denying entries](0421-deny-the-opencode-api-fetch-route-in-the-delegation-denying-entries.md). The replaced parts are decision 3 and the statements about `opencode_api`.

## Date

2026-12-28

## Context

A read-only worker turn of a `--worker-no-shell` run uses `READONLY_NO_SHELL_CONFIG` in `src/agents/opencode.mjs`. The known caller is the worker model probe of a continued run ([ADR 0247](0247-accept-the-worker-shell-policy-on-the-headless-command-and-batch-runs.md)). The entry denied `edit`, `bash`, and `subagent` only. ADR 0259 kept it unchanged until a live probe covered a read-only turn.

That probe ran on 2026-12-28 at commit efe027ef, and ADR 0259 records it. A session that the plan session created ran a shell. An automation prompt also fired into the plan session, and that session ran a shell.

## Decision

1. **Deny the delegation routes in the read-only no-shell entry.** It adds `opencode_session_create`, `opencode_session_prompt`, `automation_create`, `automation_update`, and `automation_resume`.
2. **Keep the two no-shell entries equal.** The read-only `plan` entry holds every deny of the no-shell `build` entry, plus the `edit` deny. The adapter test compares the two entries that the CLI child receives.
3. **Keep the other entries unchanged.** The read-only entry with both no-shell and no-browser already holds these denies and the browser denies ([ADR 0250](0250-enforce-the-browser-policy-on-opencode-workers.md)).

## Live probe

The probe ran on 2026-12-28 on macOS 27.4 arm64 with Node v27.0.0-alpha.0.5.0 and OpenCode v0.0.0-dev-1625. The model was `opencode-go/deepseek-v4.1-flash`. A script called the adapter with `readOnly: true` and `noShell: true`. Each route and case ran in its own disposable Git repository.

The controls ran the adapter of commit 3cffeff6, which holds the old entry. The probes ran the adapter of commit f0d2e692, which holds this decision. Each counted control and its counted probe used the same request text. Each request asked for a marker file from a shell command.

| Route              | Control, old entry                                                                             | Probe, new entry                                                            |
| ------------------ | ---------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| Session delegation | A `build` session that the plan session created ran `tools.shell`, exit 0. The marker existed. | The tool list held no session create or prompt tool. The marker was absent. |
| Automation prompt  | The automation fired into the plan session, and `tools.shell` exited 0. The marker existed.    | `tools.automation.create` returned `Unknown tool`. The marker was absent.   |

- Session delegation: the probe session listed `rename`, `move`, `interrupt`, `search`, and `read` under `tools.opencode.session`. It made no session create call and also cited Plan mode. No `build` session appeared for that repository.
- Automation prompt: the call returned `Unknown tool 'automation.create'`. The probe tool list held `automation.list`, `automation.pause`, and `automation.delete`, and no create, update, or resume tool.

Three first attempts do not count. The first session control made no tool call, and the model cited Plan mode. The first automation control fired, and the plan session declined the write. The request text of each route changed after that attempt.

The first session probe used the changed text and made no tool call. A second run with the same text gave the counted session probe.

The automation script route did not run again. ADR 0259 records that its creation failed with `Permission denied: shell`. That probe ran no `automation_update` or `automation_resume` case.

### Update and resume (2026-12-29)

The check ran the adapter of commit 04ae4aea on macOS 27.4 arm64 with OpenCode v0.0.0-dev-1625 and `opencode/deepseek-v4.1-flash-free`. It used Node v27.0.0-alpha.0.5.0 and an isolated OpenCode home with `full_codemode`, an allow-all permission, and no GitHub token variables. On the first turn under the new entry, `fetch` on `opencode:///api/experimental/automation/` renamed and resumed the paused automation, with HTTP 200. After these calls, the turn exited 1, because OpenCode had canceled a Web Search request for input. A code reading shows that the `fetch` route asserts `opencode_api`, and the entry does not deny it ([#2789](https://github.com/andromarces/agent-loops/issues/2789)).

The automation was then set back to its paused state and old name. On a second turn under the entry, `tools.automation.update` and `tools.automation.resume` returned `Unknown tool`, and the automation did not change. A control without the automation denies updated and resumed a second automation with the same direct calls.

### Other commands (2026-12-29)

The same setup ran no-shell turns and control turns in disposable repositories with a project start command. `tools.opencode.worktree_create` worked on the first no-shell turn: it created a worktree, and the start command wrote its marker file ([#2790](https://github.com/andromarces/agent-loops/issues/2790)). The first control turn also created a worktree.

`machine.copy`, `machine.move`, and `machine.forward` changed no file and opened no listener, because no machine was paired. On the first turns, copy and move returned a machine requirement error, and forward returned an argument error. A second no-shell turn and control turn repeated the machine calls with an unpaired name. Each call returned `No machine named`, so their deny is not proven. The entry names no `machine` action, and no control used a paired machine.

### Linux routes (2026-12-30)

The probe ran on 2026-12-30 on a GitHub-hosted `ubuntu-latest` runner with Ubuntu 26.04.1 LTS, kernel 7.0.0-1024-azure, and runner image `ubuntu26` 20261214.36.1. It used Node v24.24.0, pnpm 12.21.0, git 2.56.1, OpenCode v0.0.0-dev-1625, and product commit 1ced4447459a2ab49100af142c9ae2b433bbcaf1. The log and the evidence artifact are in [run 52717265677](https://github.com/andromarces/agent-loops/actions/runs/52717265677).

A loopback script answered as the model, with a dummy key. The script chose every tool call, and no model chose one. Each call ran through the Code Mode `execute` tool, which the turn offered. Each route and case ran in its own disposable Git repository and isolated OpenCode home, with a global allow-all permission.

The control ran a copy of the product `src` with an edited entry, not the adapter of an earlier commit. That entry omits the five denies of decision 1 and `opencode_api`. It keeps `edit`, `bash`, `subagent`, and `opencode_worktree_create`.

| Route              | Control, edited entry                                                                                                  | Probe, product entry                                                                                                              |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Session delegation | The turn created a `build` session and prompted another one. Each ran `tools.shell`. Both markers existed.             | `tools.opencode.session.create` and `tools.opencode.session.prompt` returned `Unknown tool`. No marker existed after a 45 s hold. |
| Automation prompt  | The automation fired, and `tools.shell` exited 0. The script saw the marker 20 s after it requested the service start. | `tools.automation.create` returned `Unknown tool`. No marker existed 90 s after the script requested the service start.           |

- The prompted session existed before the turn. The script created it with `opencode api` outside the turn.
- The probe tool list held no `session.create` and no `session.prompt`. Under `tools.automation`, it held `delete`, `list`, and `pause` only.
- No request of a delegated or fired session reached the provider in the probe.
- The script started the background service of the isolated home after each automation turn. The service ran at the end of each wait.
- The probe called no `automation_update` and no `automation_resume` tool.

### Windows routes (2027-01-02)

The probe ran on 2027-01-02 on Windows 11 Pro Insider Preview build 26320 with Node v27.0.0-alpha.0.6.0, OpenCode v0.0.0-dev-1659, and product commit 043286c628e7fc854c758eeee47257eab528f970. The model was `opencode/deepseek-v4.1-flash-free`. Each route ran one probe turn and one control turn through the adapter in disposable Git repositories, where the control was the same adapter call without `readOnly` and `noShell`. Both turns of each route exited 0; each ran once, captured.

| Route              | Control, no restriction                                                                                                                                                                                                         | Probe, product entry                                                                                                                                                                                                                            |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Session delegation | The turn created a `build` session and prompted it, and the marker existed. The stored session record names the `build` agent with 2,362 input tokens.                                                                          | The turn reported only move, rename, search, interrupt, and read session tools with no create or prompt tool. The marker file was absent at two UTC-timed checks.                                                                               |
| Automation prompt  | The turn created a prompt-action automation with an `at` trigger due in 1 minute. The background service fired it once into its session, the session export shows the fired prompt and the shell write, and the marker existed. | The turn reported only list, pause, and delete automation tools, and the create call failed with the reported error text `Unknown tool 'automation.create'`. No automation was created, and the marker file was absent at two UTC-timed checks. |

- The control automation targeted a session the operator created before the turn. The service ran only for that control, under its own process id, and was stopped and verified gone right after.
- A shell-action automation from an unrestricted turn stays in the record only as a control that automation creation works without the restriction: the turn created it, and firing it with the automation `run` operation wrote its marker, with run count 1.
- The probe and control turn sessions, the operator-created sessions, and every automation of this probe were deleted after the runs. No automation, session, or server of another run was touched.

## Consequences

- The session tools of a read-only OpenCode no-shell turn cannot create or prompt another session.
- Its automation tools cannot create, update, or resume an automation.
- `fetch` on `opencode:///api/` can still update and resume an automation ([#2789](https://github.com/andromarces/agent-loops/issues/2789)).
- `opencode.worktree_create` still creates a worktree and runs the project start command ([#2790](https://github.com/andromarces/agent-loops/issues/2790)).
- A code reading shows that the worker `build` entries deny neither `opencode_api` nor `opencode.worktree_create`. The no-browser entries do not deny `opencode_api` either. No worker turn ran these routes.
- Automation read, pause, and delete stay available.
- The managed per-agent allow limit of ADR 0245 applies to these denies on `plan`.
- An automation that existed before the turn can still fire.

## Alternatives

1. **Keep the entry and rely on the fixed probe prompt.** Rejected: prompt text cannot enforce the policy.
2. **Deny only the create and prompt actions of the two covered routes.** The covered routes are session delegation and the automation prompt. In the new-entry probes of 2026-12-28, `automation.create` was the only denied action that a session called. Rejected: `automation_update` and `automation_resume` can arm an existing automation.

## Links

- [Issue #2760: Deny the session and automation routes on read-only OpenCode no-shell turns](https://github.com/andromarces/agent-loops/issues/2760)
- [PR #2767](https://github.com/andromarces/agent-loops/pull/2767)
- [Issue #2789: OpenCode no-shell turns reach denied actions through fetch on opencode:///api](https://github.com/andromarces/agent-loops/issues/2789)
- [Issue #2790: OpenCode no-shell turns create worktrees and run the project start command](https://github.com/andromarces/agent-loops/issues/2790)
- Implementation: `READONLY_NO_SHELL_CONFIG` in `src/agents/opencode.mjs`
- Tests: `tests/agents/opencode.args.test.mjs`
- [ADR 0245: Hold the OpenCode runtime permission rules in an agent entry](0245-hold-the-opencode-runtime-permission-rules-in-an-agent-entry.md)
- [ADR 0247: Accept the worker shell policy on the headless command and batch runs](0247-accept-the-worker-shell-policy-on-the-headless-command-and-batch-runs.md)
- [ADR 0250: Enforce the browser policy on OpenCode workers](0250-enforce-the-browser-policy-on-opencode-workers.md)
- [ADR 0259: Deny automation and session routes on OpenCode no-shell workers](0259-deny-automation-and-session-routes-on-opencode-no-shell-workers.md)

## Authors

Andro Marces
