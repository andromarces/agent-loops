# 0425. Refuse an OpenCode resume whose stored rules allow a denied action

## Status

accepted

Partially supersedes [ADR 0421: Deny the OpenCode API fetch route in the delegation-denying entries](0421-deny-the-opencode-api-fetch-route-in-the-delegation-denying-entries.md). The replaced part is the statement in the first consequence about a stored permission rule of the session. It is replaced only as far as decision 2 of this ADR refuses the turn. Every other part stays in force.

Partially supersedes [ADR 0026: Detect a changed resolved model on --continue-from](0026-detect-a-changed-resolved-model-on-continue-from.md). The replaced part is the process count of an OpenCode turn in the cost consequence. Every other part that stayed in force before stays in force.

Partially supersedes [ADR 0343](0343-keep-the-session-when-the-bound-started-call-sends-no-prompt.md): decisions 1, 2, and 4, and the consequence that one write holds the sum of a resumed turn. Each is replaced only as far as decisions 8 and 9 of this ADR differ from it. Every other part stays in force, including the second sentence of decision 4.

Partially supersedes [ADR 0355](0355-keep-the-init-task-and-prompt-bytes-correct-after-an-interrupted-turn.md): decisions 1, 2, and 4. Each is replaced only as far as decision 8 of this ADR differs from it. Every other part that stayed in force before stays in force.

## Date

2026-12-30

## Context

OpenCode stores permission rules on a session. It appends them after the agent rules, and the last matching rule decides. A stored `allow` therefore overrides a deny of the runtime agent entry on a resumed turn (issue #2818).

A reading of the OpenCode v0.0.0-dev-1625 code gave these facts:

- The session create, session prompt, worktree create, and automation create, update, and resume tools assert no permission. The tool catalog is their only gate.
- The tool catalog hides a tool by its own match of the permission rules. Decision 2 follows that match.
- A child session takes the rules of its parent session.
- A saved project approval applies only when the rules give `ask`.

A session held no stored rule after its first turn in the probe.

## Decision

1. **Read the stored rules before a resumed turn that denies an action.** The adapter runs `opencode api get --standalone /api/session/<id>`. The read adds one process to such a turn. A first turn and a turn with no deny entry add none.
2. **Refuse the turn when the stored rules expose a denied action.** This decision holds the whole rule match.
   - A denied action is each action that the runtime agent entry of the turn denies. The config name `bash` is the `shell` action.
   - A rule action is a wildcard pattern: `*` matches any text, and `?` matches one character. A pattern that ends in ` *` also matches the text without that end. Letter case counts on every platform.
   - A matching `allow` or `ask` rule counts, whatever its resource. A matching `deny` rule counts only when its resource holds only `*` characters, with an optional ` *` end.
   - The rules apply in their stored order. An action is exposed when the last rule that counts is an `allow` or an `ask`.
3. **Pass only a usable read.** This decision holds which read passes. Every other read refuses the turn, and the message holds no output of the read.
   - A reply passes when it names that session id, its rules have a known shape, and decision 2 finds no exposed action.
   - The `permissions` field of a known shape is a list of rules, or is absent. An absent field holds no rule. Each rule holds a text action, a text resource, and the effect `allow`, `deny`, or `ask`.
   - A failed read passes only for a missing session: exit status 1 with `SessionNotFoundError` for that id. A read that a timeout, a cancel, or a signal ended is never a missing session.
   - A failed read of a canceled turn ends as canceled.
4. **Change no rule and no session on a refusal.** The adapter edits no rule, starts no other session, and keeps the session id.
5. **Start the read as the model process starts.** It gets the same directory, environment, private temporary directory, cancel signal, turn-end cleanup, and process ID report. It gets no prompt and no stream reader.
6. **Share one turn deadline** among the read, the model process, and the session export, on a turn with a timeout. The model process gets the exact time that remains. A deadline check that finds no time left ends the turn as a timeout.
7. **Compare the startup files around the read.** This decision holds when a turn that reads first compares the files, and what a compare detects.
   - With a startup baseline of [ADR 0317](0317-refuse-later-turns-after-a-startup-file-change-on-policy-runs.md), the turn compares the files before the read process.
   - It compares them again after the prompt count and before the model process.
   - A compare refuses only a change that the startup-file guard refuses. ADR 0317 holds that coverage.
   - A turn without a baseline runs no compare.
8. **Count the prompt for a model process that can start.** This decision holds when a prompt counts. A counted prompt adds its bytes to the session sum.
   - A turn that reads first counts at `onPromptStart`, after the read passes and after a cancel check and a deadline check. Every other turn counts at the first of two points: the turn-directory record write, or the adapter call.
   - A failed record write of the count withdraws it.
   - A turn that reads first and ends before its model process counts no prompt and no task delivery. Decision 9 holds the dispatcher crash.
   - For every adapter, a turn also counts neither when its error shows a never-started process (`childRan`). Such an error is an `ExecError` with no exit code and no timeout, cancel, termination, or stream end. A later process of a turn must therefore let no such error escape.
   - A started model process counts, also after a cancel, a timeout, or a nonzero exit. A failed or canceled Muse Code model list counts too.
9. **Accept the higher count after a crash.** In `role dispatch`, a turn that reads first writes its count with a second turn-directory record write. That write comes before the last checks of the turn, the second compare of decision 7 included. A dispatcher crash after that write and before the model process leaves the higher count.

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

- The operator starts a new run after a refusal of decision 2.
- A rule that changes after the read, for example during the turn, is not seen.
- A managed per-agent allow can still restore a denied action (ADR 0245).
- Decision 2 can refuse a turn although OpenCode blocks the call, for example when a `deny` of one resource follows an `allow`.
- The read depends on the reply shape of one OpenCode version. Decision 3 refuses a reply of another shape.
- Decision 3 treats a reply with no `permissions` field as the no-rule reply of that build. A version that renames the field therefore passes too.
- Decision 1 reads no rule for a deny that only an operator config holds.
- After the crash of decision 9, a later `--resume-interrupted` near the byte bound can start a fresh session.
- A missing model command on Windows can report exit code 1 through `cmd`. Its prompt then counts.
- Muse Code can list its models before the model process. Decision 8 states when that list counts.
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
