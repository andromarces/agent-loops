# 0425. Refuse an OpenCode resume whose stored rules allow a denied action

## Status

partially-superseded

Superseded by [ADR 0430](0430-rerun-a-missing-opencode-session-as-a-first-turn.md) in part: the bullet of decision 3 that passes a missing session. A missing session now asks for a first-turn rerun. Its conditions for a missing session, the rest of decision 3, and every other decision stay in force.

Partially supersedes [ADR 0421: Deny the OpenCode API fetch route in the delegation-denying entries](0421-deny-the-opencode-api-fetch-route-in-the-delegation-denying-entries.md). The replaced part is the statement in the first consequence about a stored permission rule of the session. It is replaced only as far as decision 2 of this ADR refuses the turn. Every other part stays in force.

Partially supersedes [ADR 0026: Detect a changed resolved model on --continue-from](0026-detect-a-changed-resolved-model-on-continue-from.md). The replaced part is the process count of an OpenCode turn in the cost consequence. Every other part that stayed in force before stays in force.

Partially supersedes [ADR 0343](0343-keep-the-session-when-the-bound-started-call-sends-no-prompt.md): decisions 1, 2, and 4, and the second consequence, on the `role dispatch` write. Each is replaced only as far as decisions 8 and 9 of this ADR differ from it. Every other part stays in force, including the second sentence of decision 4.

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
2. **Refuse the turn when the stored rules expose a denied action.**
   - A denied action is each action that the runtime agent entry of the turn denies. The config name `bash` is the `shell` action.
   - A rule action is a wildcard pattern: `*` matches any text, and `?` matches one character. A pattern that ends in ` *` also matches the text without that end. Letter case counts on every platform.
   - A matching `allow` or `ask` rule counts, whatever its resource. A matching `deny` rule counts only when its resource holds only `*` characters, with an optional ` *` end.
   - The rules apply in their stored order. An action is exposed when the last rule that counts is an `allow` or an `ask`.
3. **Pass only a usable read.** Every other read refuses the turn, and the message holds no output of the read.
   - A successful read passes only for a reply in the format of the installed OpenCode version, v0.0.0-dev-1625, with the session record in `data`.
   - That record must name the id of the resumed session and hold rules of a known shape, and decision 2 must find no exposed action.
   - Known rules are a list in the `permissions` field, or an absent field, which holds no rule. Each rule holds a text action, a text resource, and the effect `allow`, `deny`, or `ask`.
   - The one failed read that passes is a missing session. It needs exit status 1 and the JSON error `SessionNotFoundError` for that id on stdout.
   - A read that a timeout, a cancel, or a signal ended is never a missing session. A failed read of a canceled turn ends as canceled.
4. **Change no rule and no session on a refusal.** The adapter edits no rule, starts no other session, and keeps the session id.
5. **Start the read as the model process starts.** It gets the same directory, environment, private temporary directory, cancel signal, turn-end cleanup, and process ID report. It gets no prompt and no stream reader.
6. **Share one turn deadline** among the read, the model process, and the session export, on a turn with a timeout. The model process gets the exact time that remains. A deadline check that finds no time left ends the turn as a timeout.
7. **Compare the startup files around the read.**
   - With a startup baseline of [ADR 0317](0317-refuse-later-turns-after-a-startup-file-change-on-policy-runs.md), the turn compares the files before the read process.
   - It compares them again after the prompt count and before the model process.
   - A compare refuses only a change that the startup-file guard refuses. ADR 0317 holds that coverage.
   - A turn without a baseline runs no compare.
8. **Count the prompt for a model process that can start.** A counted prompt adds its bytes to the session sum.
   - A turn that reads first counts at `onPromptStart`, after the read passes. Every other turn counts at the earlier of two points: the creation of its turn record, or the adapter call.
   - A failed record write of the count withdraws it.
   - A turn that reads first and ends before its model process counts no prompt and no task delivery. Decision 9 holds the dispatcher crash.
   - For every adapter, a turn also counts neither when its error shows a never-started process (`childRan`). A later process of a turn must therefore let no such error escape.
   - A started model process counts, also after a cancel, a timeout, or a nonzero exit. A failed or canceled Muse Code model list counts too.
9. **Accept the higher count after a crash.** In `role dispatch`, a turn that reads first and has a turn record writes its count with a record write after the read. A dispatcher crash after that write and before the model process leaves the higher count. A turn whose private turn directory was not created has no record. A crash of that turn leaves the earlier stored count.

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

### Other entries and a missing session

A second run used the same OS, Node, and OpenCode versions at commit ff2ac93a. It used an isolated OpenCode home, disposable Git repositories, and a scripted loopback provider. Worker turns ran `role dispatch` with `--worker-no-shell` or with `--worker-no-browser` alone. A first turn of the run created each session. `opencode api patch` stored each `allow`. `opencode api delete` removed the session for the missing case, because no `agent-loop` flag takes a role session id.

| Resumed turn                                   | Rule read                      | Provider requests | Result                     |
| ---------------------------------------------- | ------------------------------ | ----------------- | -------------------------- |
| `--worker-no-shell`, no stored rule            | Exit 0                         | 1                 | `ok`                       |
| `--worker-no-shell`, stored `shell` allow      | Exit 0                         | 0                 | Refused, naming `shell`    |
| `--worker-no-browser`, no stored rule          | Exit 0                         | 1                 | `ok`                       |
| `--worker-no-browser`, stored `webfetch` allow | Exit 0                         | 0                 | Refused, naming `webfetch` |
| `--worker-no-shell`, deleted session           | Exit 1, `SessionNotFoundError` | 2                 | `ok`                       |

Each refusal envelope had the status `error`, and the stored rule stayed. The deleted session resumed with `ok` before the delete. Its read after the delete printed the `SessionNotFoundError` JSON for that id on stdout. OpenCode then created a session under the same id, and the second provider request was its title request. The turn sent the resumed delta prompt into that new session, which [issue #2825](https://github.com/andromarces/agent-loops/issues/2825) tracks.

### Stored rule read on Windows

The probes ran on 2026-12-31 (UTC) on Windows 11 build 10.0.26320.10270 with Node v27.0.0-alpha.0.6.0 and OpenCode v0.0.0-dev-1642, at commit `e132ffa4f8de4073aecf33bea4f9c94f00564af7` ([issue #709](https://github.com/andromarces/agent-loops/issues/709)). The probe called `runOpenCode` directly with the read-only no-shell options and the model `opencode/deepseek-v4.1-flash-free`, in a disposable Git repository. `opencode api patch` stored each rule with the resource `*`, only on sessions that the probe created and then deleted.

| Stored rules on the resumed session            | Result                                                                 |
| ---------------------------------------------- | ---------------------------------------------------------------------- |
| None                                           | `ok`                                                                   |
| `opencode_api` allow                           | Refused before the model process, naming `opencode_api`. Rule stayed.  |
| `opencode_api` allow, then `OPENCODE_API` deny | Refused before the model process, naming `opencode_api`. Rules stayed. |
| `opencode_api` allow, then `opencode_api` deny | `ok`                                                                   |

The run had 6 model turns, 4 first and 2 resumed, and 2 refused resumes with no model process, with 0 invalid. The table rests on this run. A first run with the same counts is not its basis.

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
- The live refusals named five denied actions. The adapter test covers every action of the seven entries.
- The live Windows refusals named `opencode_api` only, including the letter-case form. No other action was run on Windows.

## Alternatives

1. **Deny each action with a `tool.use` policy in the runtime config.** Rejected by a live turn. The policy blocked the `fetch`, but the session tool still created a session.
2. **Deny in a plugin hook.** Rejected by the probe above. The loaded hook refused all three calls. A plugin that did not load let all three calls run without an error. The probe did not test the other denied actions.
3. **Stop a failed load with an agent that the plugin adds.** Rejected by the probe above. The turn then loses the adapter entry, which would change a first turn and replace [ADR 0245](0245-hold-the-opencode-runtime-permission-rules-in-an-agent-entry.md). No other load check was tried.
4. **Disable the OpenCode tool plugins.** Not run. It would also remove tools that the entries do not deny.
5. **Edit the stored rules, or start a new session.** Rejected: the rules belong to the user, and a new session loses the history without an error.

## Links

- [Issue #2818: A stored OpenCode session rule that allows opencode_api overrides the adapter deny](https://github.com/andromarces/agent-loops/issues/2818)
- [PR #2821: Refuse an OpenCode resume whose stored rules allow a denied action](https://github.com/andromarces/agent-loops/pull/2821)
- [Issue #2825: A resume of a missing OpenCode session gets the delta prompt, not the full rule set](https://github.com/andromarces/agent-loops/issues/2825)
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
