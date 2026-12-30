# 0425. Refuse an OpenCode resume whose stored rules allow a denied action

## Status

accepted

Partially supersedes [ADR 0421: Deny the OpenCode API fetch route in the delegation-denying entries](0421-deny-the-opencode-api-fetch-route-in-the-delegation-denying-entries.md). The replaced part is the statement in the first consequence about a stored permission rule of the session. It is replaced for each rule that the resume read finds. Every other part stays in force.

Partially supersedes [ADR 0026: Detect a changed resolved model on --continue-from](0026-detect-a-changed-resolved-model-on-continue-from.md). The replaced part is the process count of an OpenCode turn in the cost consequence. Every other part that stayed in force before stays in force.

Partially supersedes [ADR 0343](0343-keep-the-session-when-the-bound-started-call-sends-no-prompt.md): decisions 1 and 2, as far as an adapter call alone counts a prompt. It also replaces the consequence that one write holds the sum of a resumed turn. The replaced parts cover a turn that reads first and a process whose error shows that it never started. In decision 4, it replaces the limit to prompts that the session received or is about to receive, for a turn that reads first. Every other part stays in force, including the second sentence of decision 4.

Partially supersedes [ADR 0355](0355-keep-the-init-task-and-prompt-bytes-correct-after-an-interrupted-turn.md): decisions 1, 2, and 4, as far as an adapter call alone counts a prompt. The replaced parts cover the same two cases. Every other part that stayed in force before stays in force.

## Date

2026-12-30

## Context

OpenCode stores permission rules on a session. It appends them after the agent rules, and the last matching rule decides. A stored `allow` therefore overrides a deny of the runtime agent entry on a resumed turn (issue #2818).

A reading of the OpenCode v0.0.0-dev-1625 code gave these facts:

- The session create, session prompt, worktree create, and automation create, update, and resume tools assert no permission. The tool catalog is their only gate.
- The catalog hides an action only when no `allow` or `ask` rule remains. Only a later `deny` of every resource removes an earlier rule.
- A rule action is a wildcard pattern. A trailing ` *` is optional.
- The action match passes no ignore-case option, so letter case counts on every platform. Only some file resource matches ignore case.
- A child session takes the rules of its parent session.
- A saved project approval applies only when the rules give `ask`.

A session held no stored rule after its first turn in the probe.

## Decision

1. **Read the stored rules before a resumed turn that denies an action.** The adapter runs `opencode api get --standalone /api/session/<id>`.
2. **Refuse the turn when an `allow` or `ask` rule names a denied action.** Any resource counts, and only a later `deny` of every resource cancels the rule. The match follows the two pattern rules above. The config name `bash` is the `shell` action.
3. **Pass the read when the session is missing.** The read must exit with status 1 and report `SessionNotFoundError` for that id. A timeout, a cancel, or a signal never counts as a missing session.
4. **Refuse the turn when the read is not usable.** This covers any other failed read, a timeout, and an unknown reply. A reply with the matching session id and no `permissions` field holds no rule, so the read passes. The message holds no output of the read.
5. **Change no rule and no session on a refusal.** The adapter edits no rule, starts no other session, and keeps the session id.
6. **Start the read as the model process starts.** It gets the same directory, environment, private temporary directory, cancel signal, turn-end cleanup, and process ID report. It gets no prompt and no stream reader.
7. **With the startup-file guard, compare the startup files before each of the two processes** ([ADR 0317](0317-refuse-later-turns-after-a-startup-file-change-on-policy-runs.md)).
8. **Share one turn deadline** among the read, the model process, and the session export, on a turn with a timeout. The model process gets the exact time that remains. A deadline check that finds no time left ends the turn as a timeout.
9. **Count the prompt before the last checks.** A turn that reads first counts the prompt bytes at `onPromptStart`, after the rule read. The startup-file compare of a guarded turn runs after the count, so it sees a file that changed during that step. An error of the read or of a later check starts no model process. It counts no prompt and no task delivery.
10. **Count no prompt when the error shows that the process never started.** This applies to every adapter, through `childRan`. A started model process counts, also after a cancel, a timeout, or a nonzero exit. A failed Muse Code model list before the model process still counts, as before this decision.
11. **Accept the higher count after a crash.** In `role dispatch`, the count write of a turn that reads first comes before its last checks. These include the startup-file compare of a guarded turn. A dispatcher crash after that write and before the model process leaves the higher count.

The read adds one process to a resumed turn whose entry denies an action. A first turn and a turn with no deny entry add none.

## Live probes

The probes ran on 2026-12-30 on macOS 27.4 arm64 with Node v27.0.0-alpha.0.5.0 and OpenCode v0.0.0-dev-1625. The OpenCode home was isolated, and the project was a disposable Git repository. The entry was the read-only no-shell entry, and `experimental.full_codemode` was `false`. The free model answered with a usage limit, so a scripted loopback provider drove the turns. The provider asked for a session create with `fetch`, a session create with the session tool, and a file write. The sessions with stored rules held `allow` rules for `opencode_api`, `opencode_session_create`, and `edit`.

### Deny in a plugin hook

These resumed turns ran `opencode run` directly, each on a session with the stored rules. The hook plugin threw in `execute.before` and set `deny` in `permission.evaluate`.

| Turn                       | `fetch` session create | Session tool    | File write   |
| -------------------------- | ---------------------- | --------------- | ------------ |
| No plugin                  | Status 200             | Session created | File created |
| Hook plugin                | Refused                | Refused         | Refused      |
| Plugin with a syntax error | Ran                    | Ran             | Ran          |

The turn with the broken plugin exited with code 0 and an empty error stream. Only the server log named the load failure. [ADR 0414](0414-limit-role-context-with-the-compaction-setting-of-each-cli.md) confirmed its plugin load with a probe and has no runtime check.

A second plugin added an agent with `ctx.agent.transform`, as a copy of `plan`. When that plugin did not load, `--agent` with its name exited with code 1 before any model request. When it loaded, the turn listed the `shell` and `subagent` tools, so the copy lacked the adapter entry.

### Stored rule read

These resumed turns ran the adapter.

| Session                                             | Result                                                |
| --------------------------------------------------- | ----------------------------------------------------- |
| Stored rules                                        | Refused before the model process. The rules remained. |
| No stored rule                                      | Ran, and none of the three calls succeeded            |
| Stored rules in a database that `OPENCODE_DB` names | Refused before the model process. The rules remained. |
| No stored rule in that database                     | Ran                                                   |

A read without the `OPENCODE_DB` value exited with code 1 and reported the third session as missing.

## Consequences

- A resumed turn does not run when its stored rules allow or ask for a denied action. The operator starts a new run.
- A rule that changes after the read, for example during the turn, is not seen.
- A managed per-agent allow can still restore a denied action (ADR 0245).
- A later `deny` of one resource does not cancel an `allow`. The turn is then refused, although OpenCode can block the call.
- The read depends on the reply shape of one OpenCode version. A `permissions` field of another shape refuses the turn.
- A reply with the matching session id and no `permissions` field passes, as the no-rule reply of that build. A version that renames the field therefore passes too.
- A turn with no deny entry reads no rule. This includes a deny that only an operator config holds.
- After the crash of decision 11, a later `--resume-interrupted` near the byte bound can start a fresh session.
- A missing model command on Windows can report exit code 1 through `cmd`. Its prompt then counts.
- Muse Code can list its models before the model process. A failed or canceled list still counts the prompt.
- The live refusals named three denied actions. The adapter test covers every action of the seven entries.
- No run on Windows confirmed the action match. The code reading found no platform branch in it.

## Alternatives

1. **Deny each action with a `tool.use` policy in the runtime config.** Rejected by a live turn. The policy blocked the `fetch`, but the session tool still created a session.
2. **Deny in a plugin hook.** Rejected by the probe above. The loaded hook refused all three calls. A plugin that did not load let all three calls run without an error. The probe did not test the other denied actions.
3. **Stop a failed load with an agent that the plugin adds.** Rejected by the probe above. The turn then loses the adapter entry, which would change a first turn and replace [ADR 0245](0245-hold-the-opencode-runtime-permission-rules-in-an-agent-entry.md). No other load check was tried.
4. **Disable the OpenCode tool plugins.** Not run. It would also remove tools that the entries do not deny.
5. **Edit the stored rules, or start a new session.** Rejected: the rules belong to the user, and a new session loses the history without an error.

## Links

- [Issue #2818: A stored OpenCode session rule that allows opencode_api overrides the adapter deny](https://github.com/andromarces/agent-loops/issues/2818)
- [PR #2821: Refuse an OpenCode resume whose stored rules allow a denied action](https://github.com/andromarces/agent-loops/pull/2821)
- Implementation: `refuseStoredAllow` in [`src/agents/opencode.mjs`](../src/agents/opencode.mjs)
- Tests: [`tests/agents/opencode.session-rules.test.mjs`](../tests/agents/opencode.session-rules.test.mjs) and [`tests/role/dispatch.opencode-prompt-bytes.test.mjs`](../tests/role/dispatch.opencode-prompt-bytes.test.mjs)
- [ADR 0026: Detect a changed resolved model on --continue-from](0026-detect-a-changed-resolved-model-on-continue-from.md)
- [ADR 0245: Hold the OpenCode runtime permission rules in an agent entry](0245-hold-the-opencode-runtime-permission-rules-in-an-agent-entry.md)
- [ADR 0343: Keep the session when the bound-started call sends no prompt](0343-keep-the-session-when-the-bound-started-call-sends-no-prompt.md)
- [ADR 0355: Keep the init task and prompt bytes correct after an interrupted turn](0355-keep-the-init-task-and-prompt-bytes-correct-after-an-interrupted-turn.md)
- [ADR 0317: Refuse later turns after a startup file change on policy runs](0317-refuse-later-turns-after-a-startup-file-change-on-policy-runs.md)
- [ADR 0414: Limit role context with the compaction setting of each CLI](0414-limit-role-context-with-the-compaction-setting-of-each-cli.md)
- [ADR 0421: Deny the OpenCode API fetch route in the delegation-denying entries](0421-deny-the-opencode-api-fetch-route-in-the-delegation-denying-entries.md)

## Authors

Andro Marces
