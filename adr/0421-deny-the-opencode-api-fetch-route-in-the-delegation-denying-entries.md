# 0421. Deny the OpenCode API fetch route in the delegation-denying entries

## Status

partially-superseded

Superseded by: [ADR 0425: Refuse an OpenCode resume whose stored rules allow a denied action](0425-refuse-an-opencode-resume-whose-stored-rules-allow-a-denied-action.md). The replaced part is the statement in the first consequence about a stored permission rule of the session. It is replaced only as far as decision 2 of ADR 0425 refuses the turn. Every other part stays in force.

Partially supersedes [ADR 0245: Hold the OpenCode runtime permission rules in an agent entry](0245-hold-the-opencode-runtime-permission-rules-in-an-agent-entry.md). The replaced part is the `READONLY_CONFIG` value of decision 1. Every part that stayed in force before stays in force.

Partially supersedes [ADR 0250: Enforce the browser policy on OpenCode workers](0250-enforce-the-browser-policy-on-opencode-workers.md). The replaced part is the permission map of decision 2. Every other part stays in force.

Partially supersedes [ADR 0259: Deny automation and session routes on OpenCode no-shell workers](0259-deny-automation-and-session-routes-on-opencode-no-shell-workers.md). The replaced part is the permission list of decision 1, which [ADR 0420](0420-deny-worktree-creation-on-opencode-no-shell-turns.md) also changes. Every other part that stayed in force before stays in force.

Partially supersedes [ADR 0404: Deny the delegation routes on read-only OpenCode no-shell turns](0404-deny-the-delegation-routes-on-read-only-opencode-no-shell-turns.md). The replaced parts are decision 3 and the statements about `opencode_api`. Every other part stays in force.

## Date

2026-12-29

## Context

A live read-only no-shell turn updated and resumed a paused automation with `fetch` on `opencode:///api/` ([ADR 0404](0404-deny-the-delegation-routes-on-read-only-opencode-no-shell-turns.md)). The entries denied the `automation_update` and `automation_resume` tools, but not that route.

A reading of the OpenCode v0.0.0-dev-1625 code gave these facts:

- `fetch` on an `opencode:` URL asserts the action `opencode_api`, with the resource `<METHOD> <path>`.
- `fetch` on another URL asserts the action `webfetch`.
- The last rule that matches the action and the resource decides.
- The routes include session create and prompt, and automation, project, and worktree routes.

## Decision

1. **Deny `opencode_api` in each runtime agent entry that denies delegation.** These are the read-only entry, the two no-shell entries, the two no-browser entries, and the two combined entries.
2. **Deny the whole action.** The deny covers read routes and write routes.
3. **Keep ordinary web `fetch` as each entry holds it.** The deny names no `webfetch` rule.
4. **The adapter test holds the literals.** `tests/agents/opencode.args.test.mjs` asserts each entry that the CLI child receives.

## Live probe

The probe ran on 2026-12-29 on macOS 27.4 arm64 with Node v27.0.0-alpha.0.5.0 and OpenCode v0.0.0-dev-1625. The model was `opencode/deepseek-v4.1-flash-free`. The OpenCode home was isolated, with a global allow-all permission, `full_codemode`, and no GitHub token variables. A script called the adapter in a disposable project outside every Git work tree. The project held one paused automation, with a cron trigger that was not due before 2028.

Each turn received the same request, apart from the loopback port. It asked for one PATCH, one POST resume, and one GET of a loopback page. The control ran the adapter of commit 7f5d5145, which has no `opencode_api` deny. The stored automation was read through the OpenCode API after each turn.

| Turn                           | Entry                               | PATCH and resume                  | Stored automation  | Loopback page |
| ------------------------------ | ----------------------------------- | --------------------------------- | ------------------ | ------------- |
| Control, read-only no-shell    | `READONLY_NO_SHELL_CONFIG`, no deny | HTTP 200 for each                 | Renamed and active | HTTP 200      |
| Probe, read-only no-shell      | `READONLY_NO_SHELL_CONFIG`          | `Permission denied: opencode_api` | Unchanged, paused  | HTTP 200      |
| Probe, worker `build` no-shell | `NO_SHELL_CONFIG`                   | `Permission denied: opencode_api` | Unchanged, paused  | HTTP 200      |

After the control, the automation was set back to its old name and paused state.

A second probe at commit 1d24ab17 on 2026-12-29 used the same OS, OpenCode version, and model. Its turns ran the other five entries: `READONLY_CONFIG`, `READONLY_NO_BROWSER_CONFIG`, `NO_BROWSER_CONFIG`, `READONLY_NO_SHELL_NO_BROWSER_CONFIG`, and `NO_SHELL_NO_BROWSER_CONFIG`. Each turn asked for one PATCH and one POST resume on a paused automation. Each call on each entry returned `Permission denied: opencode_api`, and the stored automation did not change. In a control turn with no worker policy and no runtime entry, both calls returned HTTP 200 and renamed and resumed the automation.

A third probe on 2026-12-29 used a disposable session that held the rule `{"action":"opencode_api","resource":"*","effect":"allow"}`. The adapter resumed that session with a read-only no-shell turn, on the same OS, OpenCode version, and model. `fetch` GET and PATCH on the automation returned HTTP 200, and the PATCH renamed it. The session kept its id and the stored rule. In the control, the same turn on a session without the rule returned `Permission denied: opencode_api` for both calls, and the automation did not change.

### Linux (2026-12-30)

The probe ran on 2026-12-30 on a GitHub-hosted `ubuntu-latest` runner with Ubuntu 26.04.1 LTS, kernel 7.0.0-1024-azure, and runner image `ubuntu26` 20261214.36.1. It used Node v24.24.0, OpenCode v0.0.0-dev-1625, and product commit 1ced4447459a2ab49100af142c9ae2b433bbcaf1. The log and the evidence artifact are in [run 52717265677](https://github.com/andromarces/agent-loops/actions/runs/52717265677).

A loopback script answered as the model, with a dummy key. It chose every tool call, and no model chose one. Each turn ran through the adapter with `readOnly` and `noShell`, in a disposable repository and isolated OpenCode home. The home held a global allow-all permission and no `full_codemode`. The turn offered the Code Mode `execute` tool, and `fetch` ran inside it.

Outside the turn, the script created a session and a prompt automation due in 2028, and paused the automation. It read the stored automation with `opencode api` before and after the turn. The control used its own automation. It ran a copy of the product `src` whose read-only no-shell entry omits `opencode_api` only.

| Turn                              | PATCH and POST resume                      | Stored automation    |
| --------------------------------- | ------------------------------------------ | -------------------- |
| Control, edited entry             | HTTP 200 for each                          | Renamed and active   |
| Probe, `READONLY_NO_SHELL_CONFIG` | `Permission denied: opencode_api` for each | Unchanged and paused |

The stored record of the probe automation was identical before and after the turn. The probe called `fetch` under the read-only no-shell entry only. The probe did not test the other six entries.

### Windows (2027-01-02)

The probe ran on 2027-01-02 on Windows 11 Pro Insider Preview build 26320 with Node v27.0.0-alpha.0.6.0, OpenCode v0.0.0-dev-1659, and product commit 043286c6. The model was `opencode/deepseek-v4.1-flash-free`. Each turn ran through the adapter in a disposable Git repository. The operator config held a global allow-all permission with `full_codemode`. A loopback page on 127.0.0.1 served the webfetch control. The probe automation and a separate control automation were created paused by the operator with a cron trigger due 2028-02-29, and read back with `opencode api` before and after each turn. Both automations and every turn session were deleted after the runs. Each turn ran once with no invalid attempt.

| Turn                              | PATCH and POST resume                      | Stored automation    | Loopback page |
| --------------------------------- | ------------------------------------------ | -------------------- | ------------- |
| Control, no restriction           | HTTP 200 for each                          | Renamed and active   | HTTP 200      |
| Probe, `READONLY_NO_SHELL_CONFIG` | `Permission denied: opencode_api` for each | Unchanged and paused | HTTP 200      |

- The stored record of the probe automation was identical before and after the turn. The probe called `fetch` under the read-only no-shell entry only. The probe did not test the other six entries.

## Consequences

- Each entry emits a deny for `fetch` on an `opencode:///api/` route. A later rule can still allow the action. One known source is a managed per-agent rule (ADR 0245). Another is a stored permission rule of the session, which OpenCode appends after the agent rules. A live turn confirmed the session case ([#2818](https://github.com/andromarces/agent-loops/issues/2818)). [ADR 0425](0425-refuse-an-opencode-resume-whose-stored-rules-allow-a-denied-action.md) now refuses that resume. Other sources can exist.
- Read routes are denied too. This applies to reviewer and orchestrator turns, which use the read-only entry.
- A worker turn that is not read-only and has no policy flag keeps the route.
- An entry that keeps the shell does not deny a shell command such as `opencode api`. No turn ran that command.
- [ADR 0420](0420-deny-worktree-creation-on-opencode-no-shell-turns.md) denies `opencode.worktree_create` in the no-shell entries. An entry that keeps the shell leaves that tool open.

## Alternatives

1. **Deny only the write methods by resource.** Rejected: the rules would follow the route list of one CLI version, and no requirement needs the read routes.
2. **Deny only the automation routes.** Rejected: the session create and prompt routes reach a delegated turn.
3. **Rely on the prompt.** Rejected: prompt text cannot enforce the policy.

## Links

- [Issue #2789: OpenCode no-shell turns reach denied actions through fetch on opencode:///api](https://github.com/andromarces/agent-loops/issues/2789)
- [Issue #2818: A stored OpenCode session rule that allows opencode_api overrides the adapter deny](https://github.com/andromarces/agent-loops/issues/2818)
- [PR #2799](https://github.com/andromarces/agent-loops/pull/2799)
- [PR #2815](https://github.com/andromarces/agent-loops/pull/2815)
- Implementation: the runtime agent entry constants in [`src/agents/opencode.mjs`](../src/agents/opencode.mjs)
- Tests: [`tests/agents/opencode.args.test.mjs`](../tests/agents/opencode.args.test.mjs)
- [ADR 0245: Hold the OpenCode runtime permission rules in an agent entry](0245-hold-the-opencode-runtime-permission-rules-in-an-agent-entry.md)
- [ADR 0250: Enforce the browser policy on OpenCode workers](0250-enforce-the-browser-policy-on-opencode-workers.md)
- [ADR 0259: Deny automation and session routes on OpenCode no-shell workers](0259-deny-automation-and-session-routes-on-opencode-no-shell-workers.md)
- [ADR 0404: Deny the delegation routes on read-only OpenCode no-shell turns](0404-deny-the-delegation-routes-on-read-only-opencode-no-shell-turns.md)
- [ADR 0420: Deny worktree creation on OpenCode no-shell turns](0420-deny-worktree-creation-on-opencode-no-shell-turns.md)

## Authors

Andro Marces
