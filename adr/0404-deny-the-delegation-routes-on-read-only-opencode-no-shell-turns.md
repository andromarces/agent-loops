# 0404. Deny the delegation routes on read-only OpenCode no-shell turns

## Status

accepted

Partially supersedes [ADR 0259: Deny automation and session routes on OpenCode no-shell workers](0259-deny-automation-and-session-routes-on-opencode-no-shell-workers.md). The replaced parts are decision 4, the consequence about the read-only no-shell plan entry, and alternative 3. Every other part stays in force.

Partially supersedes [ADR 0245: Hold the OpenCode runtime permission rules in an agent entry](0245-hold-the-opencode-runtime-permission-rules-in-an-agent-entry.md). The replaced part is the read-only worker turn entry of decision 2. Every other part that ADR 0259 left in force stays in force.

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

The automation script route did not run again. ADR 0259 records that its creation failed with `Permission denied: shell`. No live case ran `automation_update` or `automation_resume`.

## Consequences

- A read-only OpenCode no-shell turn cannot create or prompt another session.
- It cannot create, update, or resume an automation.
- Automation read, pause, and delete stay available.
- The managed per-agent allow limit of ADR 0245 applies to these denies on `plan`.
- An automation that existed before the turn can still fire.

## Alternatives

1. **Keep the entry and rely on the fixed probe prompt.** Rejected: prompt text cannot enforce the policy.
2. **Deny only the create and prompt actions of the two covered routes.** The covered routes are session delegation and the automation prompt. In the new-entry probes, `automation.create` was the only denied action that a session called. Rejected: `automation_update` and `automation_resume` can arm an existing automation.

## Links

- [Issue #2760: Deny the session and automation routes on read-only OpenCode no-shell turns](https://github.com/andromarces/agent-loops/issues/2760)
- [PR #2767](https://github.com/andromarces/agent-loops/pull/2767)
- Implementation: `READONLY_NO_SHELL_CONFIG` in `src/agents/opencode.mjs`
- Tests: `tests/agents/opencode.args.test.mjs`
- [ADR 0245: Hold the OpenCode runtime permission rules in an agent entry](0245-hold-the-opencode-runtime-permission-rules-in-an-agent-entry.md)
- [ADR 0247: Accept the worker shell policy on the headless command and batch runs](0247-accept-the-worker-shell-policy-on-the-headless-command-and-batch-runs.md)
- [ADR 0250: Enforce the browser policy on OpenCode workers](0250-enforce-the-browser-policy-on-opencode-workers.md)
- [ADR 0259: Deny automation and session routes on OpenCode no-shell workers](0259-deny-automation-and-session-routes-on-opencode-no-shell-workers.md)

## Authors

Andro Marces
