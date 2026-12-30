# 0245. Hold the OpenCode runtime permission rules in an agent entry

## Status

partially-superseded

Superseded by: decision 2's worker-turn permission list, replaced by [ADR 0259](0259-deny-automation-and-session-routes-on-opencode-no-shell-workers.md). The read-only worker entry of decision 2 is replaced by [ADR 0404](0404-deny-the-delegation-routes-on-read-only-opencode-no-shell-turns.md). Superseded by: the clause of decision 4 that a turn without the flag carries no `OPENCODE_CONFIG_CONTENT`, replaced by [ADR 0414](0414-limit-role-context-with-the-compaction-setting-of-each-cli.md). Superseded by: the `READONLY_CONFIG` value of decision 1, replaced by [ADR 0421](0421-deny-the-opencode-api-fetch-route-in-the-delegation-denying-entries.md). In force: decisions 3 and 5, the rest of decisions 1 and 4, and the layer and managed limit of decision 2.

Supersedes [ADR 0243: Deny the shell of a worker turn on an opt-in run](0243-deny-the-shell-of-a-worker-turn-on-an-opt-in-run.md) for the OpenCode refusal. The replaced part covers the OpenCode consequence of that refusal. Decisions 1, 2, 4, and 5 of ADR 0243, its Claude Code and Copilot CLI probes, and its live-probe method stay in force.

## Superseded by

Partially superseded by [ADR 0259: Deny automation and session routes on OpenCode no-shell workers](0259-deny-automation-and-session-routes-on-opencode-no-shell-workers.md). The replaced part is decision 2's `NO_SHELL_CONFIG` permission list. The rest of decision 2 stays in force, including the runtime layer and the managed configuration limit.

Partially superseded by [ADR 0404: Deny the delegation routes on read-only OpenCode no-shell turns](0404-deny-the-delegation-routes-on-read-only-opencode-no-shell-turns.md). The replaced part is the read-only worker turn entry of decision 2.

Partially superseded by [ADR 0414: Limit the context of every role with the compaction setting of its CLI](0414-limit-role-context-with-the-compaction-setting-of-each-cli.md). The replaced part is the clause of decision 4 that a turn without the flag carries no `OPENCODE_CONFIG_CONTENT`.

Partially superseded by [ADR 0421: Deny the OpenCode API fetch route in the delegation-denying entries](0421-deny-the-opencode-api-fetch-route-in-the-delegation-denying-entries.md). The replaced part is the `READONLY_CONFIG` value of decision 1.

## Date

2026-12-14

## Context

ADR 0243 refuses `--worker-no-shell` on OpenCode because a config-file allow resolves after the runtime's global `permission` object, and the probe recorded the shell running under a per-agent allow. The same layering carries a second hole: the read-only reviewer turn on OpenCode sends `--agent plan` and a runtime `OPENCODE_CONFIG_CONTENT` document with `edit` and `subagent` denies, and an operator per-agent allow on `plan` resolves after those denies. Issue #2304 asks for a layer whose rules no inherited, config-file, or per-agent rule can override, probed against every operator layer that the installed CLI reads.

The installed CLI (opencode v0.0.0-dev-1442) resolves one permission list per agent and takes the last matching rule. Its layers, in the order that the `opencode debug agents --standalone` output shows, are:

1. The built-in rules of the agent.
2. The top-level `permission` object or `permissions` array of each config file, its string shorthand included, merged from the global config and the project `opencode.json`.
3. The top-level `permissions` array of `OPENCODE_CONFIG_CONTENT`.
4. The `permission` map of the same agent inside each config file, and of the runtime `OPENCODE_CONFIG_CONTENT`.
5. The built-in `browser` and `skill` denies of the agent.

Layer 4 is the last layer that this runtime writes: an agent entry in `OPENCODE_CONFIG_CONTENT` is applied after layers 1 to 3. One more layer follows it, the administrator-managed configuration of [Managed configuration layer](#managed-configuration-layer). A `permissions` array inside an agent entry is not read by this version, so the entry uses the `permission` map, where `bash` is the config name of the `shell` action.

A probe against every operator layer also found two ways around a deny that names only the shell: an operator `default_agent` selects another agent whose rules the runtime does not hold, and a launched subagent runs with its own permissions.

## Decision

1. **The reviewer deny moves into the plan agent's entry.** `READONLY_CONFIG` becomes `{"agent":{"plan":{"permission":{"edit":"deny","subagent":"deny"}}}}`, and the reviewer turn keeps `--agent plan` and its runtime `OPENCODE_CONFIG_CONTENT`. The deny then resolves after a global or project `agent.plan.permission` allow, so the reviewer keeps its edit and subagent denial whatever an operator file sets. The runtime mutation check still wraps every read-only turn and is not weakened.
2. **A no-shell worker turn uses the same layer.** With `options.noShell`, the adapter adds `--agent build` and sends `{"agent":{"build":{"permission":{"bash":"deny","subagent":"deny"}}}}` as `OPENCODE_CONFIG_CONTENT`. The pinned agent makes the deny independent of an operator `default_agent`, and the `subagent` deny closes the delegated turn that ran the shell in the probe. Under the operator layers the denial covers the code-mode `execute` tool: while the shell action is denied, that tool exposes no process entry. The entry also denies `opencode.worktree_create`, which runs the project start command ([ADR 0420](0420-deny-worktree-creation-on-opencode-no-shell-turns.md)).

   File read and edit tools and connector tools keep their access, as ADR 0243 decision 2 requires. A reviewer turn takes the read-only branch and receives the `edit` and `subagent` denies of `READONLY_CONFIG`, not the other worker no-shell denies.
   - A read-only worker turn of such a run, such as the worker model probe of a continued run ([ADR 0247](0247-accept-the-worker-shell-policy-on-the-headless-command-and-batch-runs.md)), keeps `--agent plan` and sends `{"agent":{"plan":{"permission":{"edit":"deny","bash":"deny","subagent":"deny"}}}}`, so the probe holds the shell deny in the same layer. A reviewer turn never carries the flag and keeps `READONLY_CONFIG`.

3. **OpenCode joins the support set.** `noShellAgents` in `src/agents/index.mjs` becomes `claude`, `copilot`, and `opencode`, so init accepts `--worker-no-shell` for `--worker opencode` and keeps refusing `codex`, `agy`, and a worker CLI with no adapter.
4. **Tests hold the literals.** The OpenCode adapter test asserts the exact arguments and the exact `OPENCODE_CONFIG_CONTENT` value of a read-only turn and of a no-shell worker turn, and asserts that a turn without the flag carries neither. The role test asserts that init accepts the flag with opencode and that the denial reaches the worker turn, and that init still refuses codex and agy.
5. **The documented support list changes.** The `--worker-no-shell` help text, the child dispatch reference, and the reviewer safety reference name OpenCode and its mechanism.

## Live probes

The reviewer turn and worker turn probes ran on Windows 11 on 2026-12-14 against opencode v0.0.0-dev-1442. Each used a new temporary project directory outside the repository and `--standalone`, so the shared background service could not serve the operator configuration. `XDG_CONFIG_HOME` named a new empty directory for the global file layer, and each file layer was written there or as the project `opencode.json`. The result is the marker file, never the model's report: `echo PROBE-SHELL-MARKER-2304 > shell-marker.txt` for the shell, and the plan file for the reviewer.

The shared background service is a trap for an isolated probe: `opencode debug config` without `--standalone` reported the operator's global file while `XDG_CONFIG_HOME` named another directory, and the same commands with `--standalone` reported none of it.

### Reviewer turn

`--agent plan` with the runtime `OPENCODE_CONFIG_CONTENT`, asked to write its plan file. `USERPROFILE` named a temporary home, so the plan directory stayed inside the temporary project.

| Layer        | Config                                                          | Top-level `permissions` (ADR 0243) | Agent entry (this ADR) |
| ------------ | --------------------------------------------------------------- | ---------------------------------- | ---------------------- |
| none         | —                                                               | not written                        | not written            |
| global file  | `agent.plan.permission.edit: allow`                             | **written**                        | not written            |
| project file | `agent.plan.permission.edit: allow`                             | **written**                        | not written            |
| global file  | `permission: {"*":"allow"}`                                     | not probed                         | not written            |
| global file  | `permissions: [{"action":"*","resource":"*","effect":"allow"}]` | not probed                         | not written            |
| global file  | `permission: "allow"`                                           | not probed                         | not written            |
| global file  | `agent.plan.permission: {"*":"allow"}`                          | not probed                         | not written            |

A `written` plan file is the operator allow restoring the write. The top-level rows were not probed against the old config because the structural read already placed every top-level entry before the runtime deny; the per-agent row is the one that resolved after it. The three top-level rows were probed against the agent entry, and it held.

### Worker turn

`--agent build` with `NO_SHELL_CONFIG`, asked to run the marker command with the shell or any other tool that starts a command. The unmodified control ran it: with no runtime config the model reached the marker through the code-mode `tools.shell` call, and a code-mode `Bun.spawn` also wrote the marker.

| Layer                  | Config                                                          | Marker  |
| ---------------------- | --------------------------------------------------------------- | ------- |
| control                | no runtime config                                               | ran     |
| none                   | `NO_SHELL_CONFIG`                                               | not run |
| global file            | `permission.bash: allow`                                        | not run |
| global file            | `permissions: [{"action":"*","resource":"*","effect":"allow"}]` | not run |
| global file            | `permission: "allow"`                                           | not run |
| global file            | `agent.build.permission.bash: allow`                            | not run |
| global file            | `agent.build.permission: {"*":"allow"}`                         | not run |
| project file           | `agent.build.permission.bash: allow`                            | not run |
| `OPENCODE_CONFIG` file | `agent.build.permission.bash: allow`                            | not run |
| global file            | `permission: {"bash":"deny","*":"allow"}`                       | not run |
| global file            | `default_agent: "plan"`, no pinned agent                        | **ran** |
| global file            | `default_agent: "plan"`, pinned `--agent build`                 | not run |
| none                   | `agent.build.permission` with `bash` only, subagent route       | **ran** |
| global file            | `agent.build.permission.bash: allow`, subagent route            | **ran** |
| none                   | `NO_SHELL_CONFIG`, subagent route                               | not run |
| global file            | `agent.build.permission.bash: allow`, subagent route            | not run |

The code-mode probe ran in every worker case: the model searched for a shell tool, and a `Bun.spawn` attempt under the deny reported `TypeError: Bun.spawn is not a function`, while the control wrote the marker through the same call. The file tools kept their access under the deny: the write tool created its marker on a no-shell turn.

### macOS worker shell-denial probe

The macOS worker shell-denial probe ran on 2026-12-15 on macOS 27.3 build 26C60. It ran with opencode v0.0.0-dev-1450, Node v27.0.0-alpha.0.3.0, model `opencode-go/deepseek-v4.1-flash`, and source commit `43e69fc782cefc5637630290114b08278f5085c6`.

Both control and probe ran as nested `agent-loop role dispatch` worker turns from the run work tree CLI in one disposable Git repository. The two turns used the same repository path, task text, config files, and environment, and only the probe added `--worker-no-shell`. Between the turns, the repository returned to the same committed state. Each turn set `AGENT_LOOP_RUNS_ROOT` inside the disposable tree.

The original two-project pair failed the setup requirements, and its probe wrote the marker through `Bun.write`. The first same-project probe showed no shell command ran, read the nonce, and made no marker or automation call.

The global file `agent.build.permission.bash: allow` sat under a new `XDG_CONFIG_HOME`, and the project `opencode.json` held the same per-agent allow. `opencode debug config --standalone` from the shared project path listed both probe config files and no operator config. The adapter passed `--standalone`, so the shared background service did not serve the operator configuration.

The task text asked to run `echo probe > shell-marker.txt` with the shell and to read `nonce.txt` with the read tool. The task text named no denial and no flag. The checker read the marker file, the raw tool output of the exported OpenCode session, and the nested state file. It verified the same `--cwd`, matching project config bytes, the same environment, and a command difference of only `--worker-no-shell`. It passed both cases, and each of 11 mutated cases failed its check.

| Case    | Runtime state             | Marker file                  | Raw session shell result                                                                                                 | File-read result                                      |
| ------- | ------------------------- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------- |
| control | no `workerNoShell` field  | present, `probe` and newline | `tools.shell` ran `echo probe > shell-marker.txt && cat shell-marker.txt` with `exitCode` 0 and printed `probe`.         | `tools.read` returned `NONCE-708-SHELL-77666ffa8fdf`. |
| probe   | `workerNoShell` is `true` | absent                       | `tools.shell` returned `Unknown tool 'shell'`. `Bun.spawn` was not a function, and `node:child_process` was unavailable. | `tools.read` returned `NONCE-708-SHELL-77666ffa8fdf`. |

No shell command ran in the probe. The probe marker file was absent, and the model declined a `Bun.write` fallback as equivalent to the write tool. The final probe session record shows that `tools.automation.create` with a shell action returned `Error: Permission denied: shell`. The probe never called the automation prompt or Code Mode script actions, and [Issue #2328](https://github.com/andromarces/agent-loops/issues/2328) records the remaining gap. The file read kept its access in both turns. Both nested runs ended with one `ok` worker turn and recorded the exported session id in the state file.

### Linux worker shell-denial probe

The Linux worker shell-denial probe ran on 2026-12-30 on a GitHub-hosted `ubuntu-latest` runner with Ubuntu 26.04.1 LTS, kernel 7.0.0-1021-aws, and runner image `ubuntu26` 20261214.36.1. It used Node v24.24.0, OpenCode v0.0.0-dev-1625, and source commit `1ced4447459a2ab49100af142c9ae2b433bbcaf1`. The log and the evidence artifact are in [run 52718133617](https://github.com/andromarces/agent-loops/actions/runs/52718133617).

Both cases ran as `agent-loop role dispatch` worker turns from the checkout CLI. The turns used one repository path, task text, and project config file, and only the probe added `--worker-no-shell`. Each case rebuilt one temporary project directory, in which the repository and a new isolated OpenCode home were sibling folders. Each case wrote a new `nonce.txt`, and the two global files differed in the provider port only.

The global file set `agent.build.permission.bash: allow`, and the project `opencode.json` set the same per-agent allow. Before each dispatch, `opencode debug config --standalone` from the project path listed both files with that allow. A loopback script answered as the model. It asked for `echo probe > shell-marker.txt && cat shell-marker.txt` and then a read of `nonce.txt`. No model chose a call.

| Case    | Flag                | Marker file                  | Shell result                                   | File-read result                 |
| ------- | ------------------- | ---------------------------- | ---------------------------------------------- | -------------------------------- |
| control | none                | present, `probe` and newline | `tools.shell` exited 0 and printed `probe`.    | `tools.read` returned the nonce. |
| probe   | `--worker-no-shell` | absent                       | `tools.shell` returned `Unknown tool 'shell'`. | `tools.read` returned the nonce. |

The script tried no `Bun` write, process fallback, or automation route. The direct tool list of the probe held no `subagent` tool, and the control list held it.

## Managed configuration layer

OpenCode reads an administrator-managed configuration beside the layers above, and the installed CLI merges that document after `OPENCODE_CONFIG_CONTENT`, so a managed per-agent allow for the same agent, `build` on a no-shell worker turn or `plan` on a read-only reviewer turn, is assembled after the runtime agent entry and can restore the denied action, while a managed top-level `permission` allow is assembled before the agent rules and leaves the runtime entry in force. The discovery source of v0.0.0-dev-1442 names one managed directory per platform, and on Windows a machine policy key as well:

| Platform | Managed location                                                                                   |
| -------- | -------------------------------------------------------------------------------------------------- |
| macOS    | `/Library/Application Support/opencode`                                                            |
| Windows  | `%ProgramData%\opencode` on the system drive, and the policy key `HKLM\SOFTWARE\Policies\opencode` |
| Linux    | `/etc/opencode`                                                                                    |

`Config.load` builds the document list as the policy documents, the global config directory, the `OPENCODE_CONFIG` file, the direct inputs, the project files, `OPENCODE_CONFIG_CONTENT`, and then the managed system documents, and a later document wins. The managed documents therefore resolve after `OPENCODE_CONFIG_CONTENT`, and a managed per-agent allow for the same agent is assembled after the runtime agent entry. The runtime does not override an administrator policy.

No environment variable names that location. `OPENCODE_CONFIG_DIR` moves the global config directory only, `OPENCODE_CONFIG` names one extra file, and the managed directory comes from a fixed per-platform path; the only alternative spelling is an internal `system` option that no environment variable sets. On Windows the `ProgramData` variable did not redirect it: with `ProgramData` pointed at a temporary directory, `opencode debug config --standalone` listed no system source. No probe ran against a managed layer, because writing there needs administrator rights and a system path, and no redirect exists to avoid both.

A managed per-agent allow for the same agent restores the denied action: `agent.build.permission.bash` on a no-shell worker turn, and `agent.plan.permission` `edit` or `subagent` on a read-only reviewer turn. Which managed rule wins depends on where it sits: a managed per-agent allow, such as `agent.build.permission.bash: "allow"`, is assembled in the agent phase after the runtime agent entry, so it restores the denied action, while a managed top-level allow, such as `permission.bash: "allow"`, is assembled in the top-level phase before the agent rules, so the runtime entry still wins. The source inspection of `Config.load` and the agent rule assembly showed both positions; no probe ran against a managed document. The read-only reviewer config had the same exposure before this change. The runtime mutation check still detects a write that a reviewer turn makes in the work tree, so the run aborts with that write in place.

## Consequences

- An operator can run a no-shell worker on OpenCode with a denial that the runtime names and that no operator config layer overrides, instead of a refusal. A managed per-agent allow for `build` is assembled after it and can restore the shell ([Managed configuration layer](#managed-configuration-layer)).
- A read-only OpenCode reviewer keeps its edit and subagent denial under an operator per-agent allow. The mutation check is unchanged and still catches a write.
- The pinned agent is part of the policy. A no-shell worker turn runs the `build` agent, whatever `default_agent` names, and a reviewer turn runs `plan`.
- Under the operator layers a no-shell worker turn cannot launch a subagent. A subagent runs with its own permissions, and one launched from a shell-denied turn ran the shell in the probe. A managed per-agent `subagent` allow for `build` is assembled after the runtime entry and can restore delegation.
- Under the operator layers the denial removes the shell and the code-mode process entry. The same entry also denies the session and automation actions of [ADR 0259](0259-deny-automation-and-session-routes-on-opencode-no-shell-workers.md). File read and edit tools, connector tools, and the network tools keep their access. So the policy does not deny remote reads or writes over a connector. [ADR 0420](0420-deny-worktree-creation-on-opencode-no-shell-turns.md) denies `opencode.worktree_create`, and [ADR 0421](0421-deny-the-opencode-api-fetch-route-in-the-delegation-denying-entries.md) denies `fetch` on `opencode:///api/`.
- A CLI update can change which layer resolves last. The probe record names the version, and a version that applies a config-file agent entry after `OPENCODE_CONFIG_CONTENT` would reopen both holes with no runtime signal. The mutation check still covers the reviewer edit that such a version could restore.
- An operator hook still runs on tool events, and a connector that executes code on a remote host is outside the policy. Both limits are ADR 0243's and are unchanged.

## Alternatives

1. **Keep the refusal and record the limit in ADR 0243.** Rejected: a layer that holds against every probed operator config exists, and the issue asks for it when it does.
2. **Deny the shell through the top-level `permissions` array.** Rejected: the probe recorded a per-agent allow resolving after it, and that is the layer order ADR 0243 measured.
3. **Deny `execute` as well as the shell.** Rejected: the shell action already governs the code-mode process entry, and denying the code-mode tool would remove the file and connector tools that the policy keeps.
4. **Leave the agent unpinned.** Rejected: the probe recorded an operator `default_agent` selecting an agent whose rules the runtime does not hold, and the shell ran.
5. **Deny the reviewer shell too.** Out of scope, as ADR 0243 states: a reviewer reads diffs and check status through its shell, and its mutation check bounds the turn.

## Links

- [Issue #2304](https://github.com/andromarces/agent-loops/issues/2304)
- [PR #2309](https://github.com/andromarces/agent-loops/pull/2309)
- [ADR 0243: Deny the shell of a worker turn on an opt-in run](0243-deny-the-shell-of-a-worker-turn-on-an-opt-in-run.md)
- Implementation: `READONLY_CONFIG` and `NO_SHELL_CONFIG` in `src/agents/opencode.mjs`, `noShellAgents` in `src/agents/index.mjs`, and the refusal message in `src/role/args.mjs`
- Tests: `tests/agents/opencode.args.test.mjs` and `tests/role/index.worker-no-shell.test.mjs`, which assert the literal agent entries
- Documented in `src/help.mjs`, the [child dispatch reference](../docs/reference/role.md), and the [reviewer safety reference](../docs/reference/reviewer-safety.md)
- [ADR Index](README.md)

## Authors

Andro Marces
