# Session resume

## Session resume after a failed turn

A failed first turn keeps its session. When the CLI reported a session id, the adapter stores it on the role state on every failure path, including a non-zero exit, a timeout, and a response-validation failure such as a missing response text, so the next turn resumes that session and the edits the failed turn left. Each adapter selects the reported id by its own rule, then requires the selected id to be a non-empty string. Claude and opencode take the first truthy id in the output, so an empty id is skipped and a later valid id is used, while a truthy invalid id, such as a number or an object, fails the turn.

Codex takes the `thread_id` of its first `thread.started` event, and an empty or invalid one fails. Copilot takes the id of its last result event (`sessionId`, or `session_id` when `sessionId` is null or absent), and an empty or invalid one fails. When a failed Copilot first turn reports no id (absent or null, not an invalid one), the adapter keeps the pre-assigned id with `sessionUnconfirmed` if the session holds a saved turn (see the Copilot row below, ADR 0030).

Muse takes the id of the JSONL events whose `stream.kind` is `session`, requires one valid id, and raises `resumeMismatchError` when a resumed turn reports another id. Its first turn passes no `--session-id` and a resumed turn passes the stored id with `--session-id`. A failed first turn keeps a reported id.

agy reads the `conversation_id` of its one result object, and an empty or invalid one fails. A failed selection stores nothing on a first turn and leaves a resumed turn with its stored id. In every adapter except agy, a resumed turn whose selected id differs from the stored id raises `resumeMismatchError`. agy has no mismatch check: a successful resumed turn stores the valid `conversation_id` its result carries. When that id differs from the requested one, agy started a new conversation: the adapter logs a warning and sets `conversationReplaced`, and it ignores stderr.

A failed turn never changes the id of a resumed session in any adapter. A resumed agy turn is sent without the role preamble, so a new conversation that agy started has not received it. A Claude first turn passes a pre-assigned UUID with `--session-id` and keeps it when the turn fails, unless the failed output reported another id, which wins. A kill that leaves stdout empty therefore keeps the id. Claude Code 2.1.292 probe, with the same prompt shape each time: (1) a first turn killed with SIGTERM 30 s into a `sleep 90` tool call printed nothing, wrote its session file, and `--resume` of the pre-assigned id answered with the earlier command in its history and echoed the id; (2) a first turn killed 0.4 s in wrote no session file, and `--resume` of its id exited 1 with `No conversation found with session ID: <id>` and empty stdout, so the next turn reaches the missing-session fallback below and reruns once as a first turn with a new pre-assigned id.

A successful first turn adopts the id the CLI reports and logs a warning when it differs from the pre-assigned one. A resumed turn passes no `--session-id`. On the interactive `role dispatch` path, the adapter reports the pre-assigned id before it starts the CLI and the dispatcher writes it to the state file at once, so a parent crash during a first turn leaves the id, and the first turn after `--resume-interrupted` resumes that session. If the CLI never saved the session, that resume reaches the missing-session fallback.

A failed write stops the turn before the CLI starts. A first turn that the CLI rejects with `Error: Session ID <id> is already in use.` (exit 1, empty stdout, that one line byte for byte, optional LF or CRLF; Claude Code 2.1.292) never keeps the id: the id names another session, so the state file records null and the next turn starts with a fresh id. The rejected turn is not rerun and charges its step.

The adapter withdraws the id through the same callback as soon as it sees that rejection, before it rethrows, so the state file holds no rejected id while the turn ends. Only a crash in the instant between the rejection and that write can still leave it. The state file also marks a pre-assigned id `sessionUnconfirmed` until the CLI output reports the session, because an unrelated session of another work tree can hold the same UUID and `resumeMismatchError` cannot catch it: that session reports the same id. Before the adapter resumes an unconfirmed id, in crash recovery, after `--continue-from`, or on the next turn, it requires a Claude Code session file `<id>.jsonl` under `$CLAUDE_CONFIG_DIR/projects` (default `~/.claude/projects`) whose first user record names the id and this work tree and carries the marker `[agent-loop session <id> role <role>]`. The adapter appends that line to the prompt of every first turn.

The id is a fresh random value that only the state of this run records, and the role is part of the marker, so another session in the same work tree, a session of another role, and a session of another id never match. Only the marker match reads session content, from the first 256 KiB of the file, and nothing of it is logged. An id that is not a canonical lowercase UUID is refused before any path is built. A symlinked project directory or session file is not followed, and only a regular file counts.

`--continue-from` restores the `sessionUnconfirmed` mark with the id from the transcript, and a transcript whose mark is not a boolean is refused. An id that fails the check raises the missing-session error before any CLI starts, so the runtime clears it and reruns the turn as a first turn with a new pre-assigned id, with the preamble and no second step. A session store elsewhere reads as not owned.

The headless loop does the same when `--transcript` is set (issue #564), for a Claude orchestrator, worker, or reviewer: it rewrites the transcript before the CLI starts, with the id and `sessionUnconfirmed` on that role, so a parent crash during a first turn leaves a transcript that `--continue-from` resumes after the ownership check. A rejected id is withdrawn the same way. The written file keeps that id until the next transcript write, so a crash during the turn leaves it on disk. The id is held in an in-memory overlay that the end of the CLI call clears, and the role state is not changed.

The next write, at the latest the write at exit, records what the adapter decided: an id that the output reported, else the pre-assigned id with its mark, else none. Three limits apply. A failed transcript write only warns, as at exit. A run with no `--transcript` keeps no record, so a crash there still loses the id.

The mutation check of an orchestrator or reviewer turn covers the whole Git work tree (the repository root, not only `--cwd`) and has no exemption. A transcript inside that tree therefore cannot be written during those turns. For those two turns the loop writes a session record outside the tree, `<tmpdir>/agent-loops/session-records/<key>.json`. For a transcript inside the tree, the loop also writes the transcript once before the first turn. That write adds `runNonce`, a random UUID of the run.

The record holds `version` (always 1), `transcript` (the key), `cwd`, `runNonce`, `transcriptSha256`, `role`, `sessionId`, and `sessionUnconfirmed` (always `true`).
It holds `pendingFullRules` when full rules are pending, `compactedInstructionsPending` when the orchestrator needs instructions after compaction, and `sessionPromptBytes` when the loop has a valid sum.
`transcriptSha256` is the digest of the transcript file that the loop wrote last.
The record holds no task text and is a small regular file of the current user.
A valid record binds to this transcript, work tree, run, and digest. Five tests apply.

It has only those fields.
`pendingFullRules` and `compactedInstructionsPending` are optional booleans.
`sessionPromptBytes` is an optional non-negative safe integer.
The id and the nonce are UUID strings, and no other type passes.
The record names this transcript and work tree, the `runNonce` in the transcript, and the current digest.

Every later transcript write removes the record and makes an older one stale.
A valid record gives a Claude role with no id the recorded id and the unconfirmed mark.
It gives the pending full-rules mark, the `compactedInstructionsPending` mark, and any recorded `sessionPromptBytes`.
The ownership check always runs before the id resumes (ADR 0027).

The third limit is a lost record. A clean-up of the temporary directory removes it. If the temporary directory is inside the work tree, the loop saves nothing before an orchestrator or reviewer turn and logs a warning. A refused Claude ownership check on a resumed orchestrator id ends the run and keeps the id with its mark. The orchestrator reruns no turn for that refusal, so the next `--continue-from` checks the id again. The restore runs inside the mutation check, so a failed snapshot after the turn cannot lose the mark.

Not verified: the behavior on a Windows file system (path case, junctions, and rename over an open file), and the transcript left by a real process kill. The tests simulate the kill by reading the file mid-turn. The worker turn is not under the check and writes. Separate processes that share one transcript path have no write coordination: each write is atomic, and the last one wins.

The Copilot adapter keeps the id that the result event of a failed first turn reports. When the output reports no id, it keeps the pre-assigned id with `sessionUnconfirmed` only if the session holds a saved turn (a `user.message` event in `events.jsonl`, see the Copilot row below and ADR 0030), because a failed turn that saved no turn leaves a session that holds nothing, and a kept id would skip the preamble for nothing. An id that the output reports but that is empty or not a string stores nothing. On Copilot CLI 1.0.90-4, a first turn that failed on a bad model printed no result event, and a later call with the same pre-assigned id completed and echoed that id.

Issue #642 showed on Copilot CLI 1.0.96-2 only that a bad-model failure saves no turn. The 1.0.90-4 run did not check the session files, so that it behaved the same there is an inference. On 1.0.95, a call with the id of a successful first turn resumed that session.

When a resume fails because the CLI has no such session, the Claude and Codex adapters mark the error, and only for exit 1 without a timeout, cancel, or signal, with empty stdout and stderr that is the one verified line for the requested id, byte for byte, followed by at most one line ending (LF or CRLF). That line ending is the only normalization: leading or trailing spaces, blank lines, a second line, or any other text leave the error unmarked, so a real failure is never rerun. The runtime then clears the id and reruns the turn once as a first turn: a worker gets the role preamble again. The rerun charges no second step. The failed resume ran no model turn, so the step pays for the one requested turn, and the rerun happens at most once per turn. The transcript shows two `invocation` events with the same `stepsUsed`, and the state file keeps one `turns` entry (issue #360, ADR 0016).

The OpenCode adapter also marks a missing session, from the stored-rule read of a resumed turn that denies an action ([Details](#opencode-resume-of-a-missing-session)).

Verified on the installed CLIs (Claude Code 2.1.284 and 2.1.292 for issue #395, 2.1.295 on Windows 11 for issue #565, 2.1.296 on macOS 27.2 for issue #580, and 2.1.302 on Windows 11 for issue #710, codex-cli 0.161.0-alpha.1, OpenCode v0.0.0-dev-20291, agy 1.2.13 and 1.3.2 for issue #579 (1.3.2 on macOS, and on Windows 11 for issue #657), Copilot CLI 1.0.90-4, 1.0.95 and 1.0.96-2 for issues #641 and #642, Muse Code 1.5.5 on Windows 11 for issue #2713):

| CLI        | Resume of a missing session                                                                                                                                               | Session id in the output of a failed first turn                                                                                                                                                                                                                                          | Resume after a kill in the middle of a tool call                                                                                                                                       |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `claude`   | Exit 1, stderr `No conversation found with session ID: <id>`. Triggers the fallback.                                                                                      | An error result printed on stdout carries it. A kill leaves stdout empty, so the adapter keeps the pre-assigned id with its unconfirmed mark. Both are saved before the CLI starts: in the state file of `role dispatch`, and in the `--transcript` file of a headless run (issue #564). | Resumed and answered, on a session created with `--session-id`, which the adapter passes on every first turn (Claude Code 2.1.292, issue #395). [Details](#claude-resume-after-a-kill) |
| `codex`    | Exit 1, stderr `Error: thread/resume: thread/resume failed: no rollout found for thread id <id> (code -32600)`. Triggers the fallback.                                    | `thread.started` is on stdout, also after a kill.                                                                                                                                                                                                                                        | Resumed and answered.                                                                                                                                                                  |
| `opencode` | Exit 0. The CLI creates a session under the given id. [Details](#opencode-resume-of-a-missing-session)                                                                    | The stream carries `sessionID`, also after a kill.                                                                                                                                                                                                                                       | Resumed and answered.                                                                                                                                                                  |
| `agy`      | The probe showed exit 0, stderr `warning: conversation "<id>" not found`, and a new conversation with a new id in the result. [Details](#agy-resume-of-a-missing-session) | A non-zero exit that prints a result object with a non-empty `conversation_id` keeps it on a first turn; a bad-model error printed an empty one. A kill at 25 s left stdout empty.                                                                                                       | Probe of issue #398 on macOS 27.2 with agy 1.3.2, in a disposable Git repository. [Details](#agy-resume-after-a-kill)                                                                  |
| `copilot`  | No missing-session error was seen. [Details](#copilot-resume-of-a-missing-session)                                                                                        | The adapter keeps the id that the result event of a failed first turn reports. [Details](#copilot-session-id-of-a-failed-first-turn)                                                                                                                                                     | Probe of issue #641 on Windows 11 Pro 10.0.26220, Node v26.8.1, in a disposable Git repository outside the repository under test. [Details](#copilot-resume-after-a-kill)              |
| `muse`     | Exit 0. The CLI creates a session under the given id. No fallback is possible.                                                                                            | The JSONL event whose `stream.kind` is `session` carries it; the adapter requires one valid id.                                                                                                                                                                                          | Not probed.                                                                                                                                                                            |

### `claude`: resume after a kill

A Claude resume of an unconfirmed id needs a session file that this work tree and role own. A kill before the client writes that file leaves no session. The turn then reruns as a first turn, or an orchestrator run ends and keeps the id with its mark. The commands, timings, and output are in [ADR 0016](https://github.com/andromarces/agent-loops/blob/main/adr/0016-resume-a-failed-first-turn-with-a-fallback.md), and Linux and the Windows symlink cases are not verified.

### `opencode`: resume of a missing session

A resumed turn that denies an action reads the stored rules before its model process ([ADR 0430](https://github.com/andromarces/agent-loops/blob/main/adr/0430-rerun-a-missing-opencode-session-as-a-first-turn.md)). A missing session needs exit 1 and the JSON error `SessionNotFoundError` for that id on stdout. A timeout, cancel, or signal that ends the read never counts.

The adapter then starts no model process. The runtime reruns a worker or reviewer turn once as a first turn. The headless orchestrator starts one new conversation with its instructions.

In two cases, a missing session is not caught. The session that OpenCode creates then gets only the prompt that the turn rendered for a resume, and the turn can report `ok`. On an ordinary resumed worker or reviewer turn, that prompt is the delta.

- A turn that denies no action reads nothing. A default worker turn, with neither `--worker-no-shell` nor `--worker-no-browser`, is such a turn.
- A session is deleted after the read and before the model process starts.

### `agy`: resume of a missing session

The adapter stores the valid id the result carries. When that id differs from the resumed one, with or without the stderr text, the adapter logs a warning. It also marks the state `conversationReplaced`. A resumed delta turn carries no preamble.

Resumed worker and reviewer turns without pending full rules send a delta ([ADR 0256](https://github.com/andromarces/agent-loops/blob/main/adr/0256-send-a-delta-on-resumed-worker-and-reviewer-turns.md)).
A first turn, a replaced conversation, a missing session, and a detected compaction get the full rule set.
OpenCode has [known limits](#opencode-resume-of-a-missing-session) for a missing session, and Muse Code has no fallback for it.
A detected compaction of a worker or reviewer keeps the session, marks pending full rules, and clears the task mark.
It starts no preamble-only turn, no task-only turn, and no rerun.

The runtime keeps pending full rules until a full turn succeeds without another detected compaction.
A repair turn and a failed or canceled child turn keep that state.
A cancel counts the init task delivered only when its prompt reached the adapter call in a session with a known id.
A saved-prompt signal counts a carried task delivered and clears pending full rules in the same session.
Only the Copilot adapter sends that signal, and only on a turn that resumed no session.
A detected compaction wins over the saved-prompt clear and over a task record of the same call.

A CLI compaction keeps the session id.
An adapter reports a signal when it detects the compaction.
Claude Code reports a `compact_boundary` system event of the role session.
Another session id, a parent tool use, or a sidechain mark does not count.
Any failed Claude call with empty stdout and a held session id reads the saved session file for a boundary since turn start.
Codex reads the rollout file of the exact thread id for a `compacted` record of this turn.

OpenCode reads a `compaction` message of this turn from the session export.
It reports no signal for a failed turn, a cancel before or during export, or a spent time budget after the response.
It reports no signal when any stream part lacks a valid message id or the stream has no confirmed session.
It reports no signal when the startup-file check refuses or fails, or the export fails or is unreadable.
Copilot, Antigravity, and Muse report no signal.

The worker role record also keeps `bodyEditRulesPending` when a full turn renders with the body-edit gate closed ([ADR 0270](https://github.com/andromarces/agent-loops/blob/main/adr/0270-send-the-worker-body-edit-rules-once-when-the-gate-opens-in-a-resumed-session.md)). Each resumed delta turn with the mark set and the gate open carries the body-edit rules. The first such child turn that ends `ok` clears the mark.

A failed or canceled child turn that keeps its session id keeps the mark, so the rules repeat. A role with no session id has no mark. A cancel that arrives after the child turn ended `ok`, such as during the dispatcher open-PR read, does not restore it. Clearing or replacing the session clears the mark, and the next full turn decides again. `--continue-from` validates the mark as a boolean and restores it only with its session id.

For a worker, the runtime then runs one preamble-only turn in the new conversation, in the same step. It never reruns the task, so its edits are not repeated. Limits: the task prompt reaches the new conversation before the preamble. The preamble-only turn can still write, because a worker turn has no mutation check.

A failed preamble turn only warns. The preamble-only turn carries the `Init task:` block with the preamble. A reviewer gets a task-only turn instead, in the same step: it carries the `Init task:` block and asks for no review and no verdict, and its reply is dropped. It costs one extra child turn and runs under its own mutation check, apart from the review turn. A failed task-only turn, other than by a cancel, records no delivery and makes the whole reviewer turn an error result with no verdict. That result carries the same class marks and the same `timedOut` flag as a failed review turn.

A failed preamble turn keeps the mark and does not count the task as sent. The next worker turn sends the full rule set with the task.

The next reviewer turn then carries the block, because `taskSentTo` names the old conversation. A task-only turn that runs in a third conversation delivers the task there and records that conversation, so the next turn does not repeat it. The turn is an error result too, because the conversation that gave the verdict never had the task. A verdict from a conversation without the task never counts toward a finish.

An orchestrator turn is read-only, so the runtime can rerun a replaced turn. The rerun of a later prompt has the initial instructions before that prompt, and a turn has at most one replacement rerun. The earlier orchestrator turns are lost. Each call has its own mutation check, so an edit that the rerun restores is still detected. A context-limit failure of one of these calls has its own single retry in a new conversation ([ADR 0255](https://github.com/andromarces/agent-loops/blob/main/adr/0255-track-role-context-use-and-recover-from-a-context-limit-failure.md)).

The runtime adds a checkpoint of the latest worker report only when such a report exists and its read succeeds ([ADR 0325](https://github.com/andromarces/agent-loops/blob/main/adr/0325-give-a-replaced-headless-conversation-the-latest-worker-report.md)). The rerun of a prompt that holds no worker result carries it. A prompt of the instructions alone already holds them, so it is rerun only to add the checkpoint. A short continuation prompt holds none, so its rerun sends the full first prompt. A prompt of the instructions alone goes to a conversation known to be new when the run has no orchestrator session id or carries a replaced mark. It holds the checkpoint under the same condition, and the replacement rerun skips it.

A worker turn canceled after the replacement ends as canceled. This includes a cancel in the preamble-only turn. The turn keeps the id the CLI reported (ADR 0027) and leaves `conversationReplaced` set on the role. The next worker turn then sends the preamble with its task.

An orchestrator role keeps the mark after a cancel or another failure only when it holds a session id whose conversation has not received the replacement text. A call delivers its text when the adapter returns. A plain prompt that another conversation answered is not the replacement text, unless the resumed conversation was known to be new before the call. After a call that lands in another conversation, `sessionPromptBytes` holds the prompt of that call, and each further call in that conversation adds its prompt.

An orchestrator role also keeps `compactedInstructionsPending` after a detected compaction, distinct from `conversationReplaced`.
The next delivered prompt of any kind, while the mark is pending, carries the instructions, the sentence `The conversation was compacted.`, and the prompt.
That text names no lost earlier turns.
The mark clears only when that text was delivered with no new detected compaction, and normal prompts resume.
A continuation whose first prompt already holds the instructions adds no second copy.
When both marks exist, the replacement text wins.

A canceled reviewer turn sets `conversationReplaced` when `pendingFullRules` is still set from a replaced conversation.
A detected compaction alone keeps `pendingFullRules` without that mark.
A cancel during the reads after a plain failed call is the exception: it does not set or restore the mark.
While `pendingFullRules` is set, the next reviewer turn sends the full rule set.

The role state also keeps `taskSentTo`, the id of the conversation that last carried the init task. A worker preamble leaves out the `Init task:` block when `taskSentTo` names the session it resumes.

A canceled turn that carried the task counts as delivered only when its prompt reached the adapter call in a session with a known id. A turn refused before that call records no delivery, with or without a later cancel. [ADR 0425](https://github.com/andromarces/agent-loops/blob/main/adr/0425-refuse-an-opencode-resume-whose-stored-rules-allow-a-denied-action.md) decision 8 states when a turn counts no delivery. A detected compaction clears `taskSentTo` for the same session, so the next full turn carries the init task again.

If the CLI dropped a prompt that counts as delivered, the conversation can miss the task. A cancel in the reviewer task-only turn follows the same rule. The cancel gives no verdict, so a run that ends first has no accepted verdict from that conversation. The replacement mark is stored in the run state of `role dispatch` and in the `--transcript` roles, and `--continue-from` restores it with the id.

A missing conversation returns a new `conversation_id`. A worker replacement then gets a preamble-only turn, a reviewer gets a task-only turn, and an orchestrator reruns with the initial instructions. The probe commands, the stderr warning, and the results are in issue #579, and issue #657 repeats them on Windows 11. Linux is not verified.

### `agy`: resume after a kill

The first turn used `agy --input-format text --output-format json --dangerously-skip-permissions`. The prompt asked to remember a word and to run `sleep 63; echo hi`. `SIGKILL` went to the `agy` process 15 s after the start. The conversation transcript shows `run_command` with status `RUNNING` as a background task. Stdout was empty, so the output named no id.

The conversation existed on disk as `~/.gemini/antigravity-cli/conversations/<id>.db`. A second call with `--conversation <id>` exited 0 and returned the same `conversation_id`. It answered `The secret word is PAPAYA, and the sleep command did not finish because the background task stopped during a server restart.`. A kill during a tool call therefore leaves a conversation that resumes. The adapter keeps no id, so it cannot resume it.

With `--output-format stream-json`, the first event (`init`) carries `conversation_id`. The adapter does not use that format. The tool shell stayed alive after the `agy` process ended, with parent pid 1. The kill probe is not verified on Linux or Windows, because no host of either kind was available in issue #675. No result contradicts the adapter. ADR 0016 holds the commands.

### `copilot`: resume of a missing session

A call with an existing `--session-id` resumes that session, and an id with no session creates a new one. The `result` event carries the session id that the adapter reads. The probe commands and results are in issue #375 and [ADR 0016](https://github.com/andromarces/agent-loops/blob/main/adr/0016-resume-a-failed-first-turn-with-a-fallback.md).

### `copilot`: session id of a failed first turn

When the output reports no id (the field is absent or null), it keeps the pre-assigned id, marked `sessionUnconfirmed`, only if the child process started and `<COPILOT_HOME or ~/.copilot>/session-state/<id>/events.jsonl` is a regular file in a real directory, neither followed through a link, whose first 256 KiB holds a `user.message` event (issue #642, ADR 0030). An id that the output reports but that is empty or not a string is invalid, and it stores nothing, with or without a saved turn. A failure before the prompt was recorded, such as a bad model or an unsupported effort, leaves no `events.jsonl` and keeps no id, so the next worker turn carries the preamble. A resume of an unconfirmed id runs the same check first.

A session with no saved turn raises the missing-session error before any CLI starts, and the runtime reruns the turn as a first turn with the preamble. A result event or a failed result that reports the kept id clears the mark. Another reported id leaves the kept id and its mark, and the mismatch error follows. A resumed turn never changes its id.

### `copilot`: resume after a kill

Copilot CLI 1.0.95 ran the first probe and 1.0.96-2 ran the second, because the CLI updated itself between them. Each probe used `copilot --session-id <fresh uuid> -s --no-ask-user --output-format json --allow-all-tools`, with the prompt on stdin: remember a codeword, then run `ping -n 60 127.0.0.1 > nul & echo PROBE_TOOL_DONE`. The probe read the stdout events and ended the process tree with `taskkill /F /T` 1.5 s after the first `tool.execution_start` event.

In both probes the first call exited 1, printed a `tool.execution_start` event with no `tool.execution_complete` event, and printed no `result` event. The second call used the same `--session-id` with the prompt `What codeword did I ask you to remember, and which shell command did you run? Answer in one line.` It exited 0 and its `result` event echoed the pre-assigned id. In the 1.0.96-2 probe the reply was `Codeword: ZEBRA933905; Command: ping -n 60 127.0.0.1 > nul & echo PROBE_TOOL_DONE`, which matches the first prompt. In the 1.0.95 probe the reply named the same command and declined to repeat the word, which it called secret.

The session file of each probe in `~/.copilot/session-state/<id>/events.jsonl` held two `user.message` events and one `tool.execution_start` event. The resumed session therefore holds the turn that failed after a tool call, and a failure of this kind leaves a session under the pre-assigned id. The result holds for a kill.

Issue #642 probed on 1.0.96-2, same host: a bad `--model` and `--reasoning-effort xhigh` on a model that does not support it each exited with an error and no result event, and left a session directory with `workspace.yaml` and no `events.jsonl`. An adapter run of a first turn that the timeout ended after the prompt was recorded (9 s to 13 s) kept the pre-assigned id with the mark, and one that the timeout ended before the prompt was recorded (3 s to 7 s) and the bad-model run kept none. A completed turn wrote `events.jsonl` with `session.start`, `user.message`, `assistant.message`, and `session.shutdown`. A model error in the middle of a model call could not be produced, and its failure ends like a kill with no result event, so the same file check decides it (test only).

Issue #398 repeated the kill on macOS 27.2 with Copilot CLI 1.0.96-2. Each call used `copilot --session-id <fresh uuid> -s --no-ask-user --output-format json`. The tool case also used `--allow-all-tools`. The probe sent `SIGKILL` to the `copilot` process. Each resume used the same `--session-id` and asked for the word of the first prompt.

A kill 3 s after the first `tool.execution_start` event of `sleep 60` left no `result` event on stdout. The session directory held `events.jsonl` with a `user.message` and a `tool.execution_start` event. The resume exited 0 and echoed the id. It answered `MANGO; no, the sleep command did not finish.`.

A kill 2.5 s after the start printed only MCP status events. It left a session directory with no `events.jsonl`. The resume answered `MANGO`. A kill 0.3 s after the start left no session directory. The resume exited 0 and answered `NONE`, so it started a new session under the id.

The result matches issue #641 on macOS. It adds no new contradiction of the adapter. The `copilot` command runs a Node loader that starts the native binary. A kill of the loader pid left the native process and the tool shell with parent pid 1. ADR 0030 keeps the id when `events.jsonl` holds a `user.message` event (issue #642). ADR 0016 holds the commands.

Issue #675 killed the native process instead, on macOS 27.2 with Copilot CLI 1.0.96-2. `SIGKILL` went to the native `copilot` child of the loader pid, 3 s after the first `tool.execution_start` event. The loader exited with code 1, and stdout held no `result` event. The resume with the same `--session-id` exited 0 and recalled the word of the first prompt. The tool shell stayed alive with parent pid 1, which issue #679 probes. No result contradicts the adapter, and ADR 0016 holds the command and the decisive output.

### OpenCode

#### Current contract

The OpenCode adapter passes `--standalone` on every OpenCode call of a turn. These calls are the run, the `session export` that reads the resolved model, and the stored rule read. A resumed turn with a deny entry reads the stored rules first, and those rules can refuse it ([ADR 0425](https://github.com/andromarces/agent-loops/blob/main/adr/0425-refuse-an-opencode-resume-whose-stored-rules-allow-a-denied-action.md) decision 2). Each call uses a private server, not the background service, so no `opencode serve --service` process of the turn outlives it (issue #1992). Provider variables from `opencode service set env` do not reach a standalone call, so set them in the process environment. See [Background service](https://opencode.ai/v2/docs/cli#background-service) in the OpenCode CLI docs.

The stream splits one response across several `text` parts, and each part carries the `messageID` of its message. `joinTextParts` (`src/agents/opencode-text.mjs`) joins them into one response:

- Parts of one message join with no separator. Only one message id parts join, so a fence or a record never crosses a message boundary. A split record joins across the parts of one message id.
- The last message that holds a tagged record attempt governs alone. Earlier messages that hold an attempt drop, and messages without an attempt stay.
- The turn fails when two messages that hold an attempt interleave in the stream, or when the governing message is the unidentified one, spans more than one part, and holds an accept record. The error text is redacted (ADR 0017) and bounded to its last 4000 code units (issues #510 and #529).

A non-zero OpenCode exit reports the exit code and the provider detail, and no stream text. The message has the form `opencode exited with code <n>: <error.type>: <message>`. A signal, a timeout, and a spawn failure are reported as themselves, because the output of a killed process names a provider error that is not why the turn died (issue #326).

The OpenCode adapter reads the stdout stream during the turn. A complete `retry` event line with a `provider.rate-limit` status 429 and a finite wait above 300000 ms ends the turn at once (ADR 0380). The reset time is the read time plus the wait. The error envelope carries `quotaExhausted: true` and `quotaResetAt`, and the orchestrator error `invocation` transcript event carries both fields. Its message names the rate limit, model, and reset time and holds no provider text. A bounded wait keeps the present result.

#### OpenCode error evidence

The error envelope is verified on macOS and Windows (issues #339, #605, #638, #676, #699, and #677). On Linux, only the `provider.rate-limit` envelope is verified, through `role dispatch` against a 429 mock with `Retry-After` 0, 5, 30, or none (issue #707). Each of those turns ended before the dispatch timeout, which gives no general bound. A `Retry-After` above 30 and a 429 body that is not JSON are verified on Windows 11 with `opencode v0.0.0-dev-1564`, in two pairings: `Retry-After: 45` with a JSON `rate_limit_error` body, and `Retry-After: 1` with a plain-text body. Both were direct OpenCode CLI runs against a loopback mock provider, each ending with a `provider.rate-limit` event (status 429) and exit code 1. They establish no general bound for a `role dispatch` timeout, and neither pairing is verified through `role dispatch`. The #638 retry past 110 seconds stays unresolved. The npm package `opencode-ai` was not run. The probe logs are in [ADR 0105](https://github.com/andromarces/agent-loops/blob/main/adr/0105-keep-probe-evidence-in-the-linked-issue-or-adr.md#opencode-provider-error-probes).

## Reviewer replacement and the task-only turn

The adapter that sets `conversationReplaced` is agy. A resumed turn whose `conversation_id` differs from the requested id logs a warning, sets the mark, and adopts the new id. The runtime then runs the task-only reviewer turn in that conversation before the dispatch returns.

The next reviewer turn after a replaced conversation sends the full rule set, including the present re-read rule.

Reviewer conversation replacement and an interrupt during the task-only turn are verified on agy 1.4.12 with model `gemini-3.8-flash-low` on macOS 27.2. Windows, Linux, and the other CLIs are not verified. The probe logs are in [ADR 0105](https://github.com/andromarces/agent-loops/blob/main/adr/0105-keep-probe-evidence-in-the-linked-issue-or-adr.md#reviewer-replacement-live-checks).

## Resumed reviewer delta

A resumed reviewer turn without pending full rules sends a delta ([ADR 0256](https://github.com/andromarces/agent-loops/blob/main/adr/0256-send-a-delta-on-resumed-worker-and-reviewer-turns.md)). The delta carries the list of changed files, or the present re-read rule.

### Changed files

The runtime records a baseline after a reviewer turn that completed on an exact state with a report and with positive proof ([ADR 0416](https://github.com/andromarces/agent-loops/blob/main/adr/0416-read-again-only-the-changed-files-on-a-resumed-reviewer-turn.md)). The next resumed turn of that session lists the files that changed since the last review. The list follows the changes that Git reports, staged, unstaged, untracked, and committed. It names both paths of a rename, and it names a path deleted only when the disk holds no file there. An empty list states that no file changed. A clean filter or a sparse checkout can hide a change of a clean tracked file.

A file is listed when its staged entry, its work tree content, or its mode differs from the reviewed one. A plain stage, an unstage, and a commit of content that was not staged at the review each list the file. A commit of content that was staged at the review lists nothing.

The reviewer reads the listed files again, and each assessed file that its session no longer holds. It relies on no diff or test result from an earlier turn. A `--test-cmd` run replaces a second run of the same tests only when it passed, changed no file, and saw no later change. Each dirty file mode must also be equal before the run, after it, and at the review. No run is replaced while the required-check status has no readable source. Otherwise the reviewer runs the covering tests again, or names them as not run.

### The reviewed record

The record of the baseline sits in `<tmpdir>/agent-loops/session-records/reviewed-<key>.json`, one file for each CLI and session id. `AGENT_LOOP_SESSION_RECORDS_ROOT` moves that directory, and no age prunes the files. The transcript and the run state hold only `reviewedMark`, which names the record by its digest. The runtime reads, writes, and removes no record inside the work tree, and follows no symbolic link. The guard starts no Git process. It takes that tree from the compare, else the nearest directory with a `.git` entry at or above the real `--cwd`, else `--cwd`.

A turn with an empty list keeps the record, unless it starts a fresh session. Each other turn removes it before the CLI starts, and a failed removal empties the file. A null report, a failure, a cancel, a compaction, a compaction check that could not complete, a replaced conversation, and an inexact state leave no record. A canceled turn sets no new mark. An older transcript can still match, when the session last reviewed the same content.

A baseline needs positive proof. A turn that starts its session and completes with a report on an exact state records one. A resumed turn is proven when its `reviewedMark` matches the record, which holds a baseline or an answer. A proven turn that completes with a report records a baseline, or writes nothing after an empty list. A resumed turn without proof uses the present rule. When it completes with a report on an exact state, it records an answer, a random value that its mark names.

The runtime starts a fresh session inside a turn for a missing session, a context limit, or the prompt-byte bound. Such a turn starts its session, so it records a baseline for the new id. The runtime removes the record of the dropped session before the fresh one starts. A conversation that the CLI replaced by itself on a resume is different. That turn leaves no record, and the present rule follows.

So a lost or unreadable record is safe, and no fact has to survive a null report. The cost comes after a break. Two completed turns use the present rule before the list comes back. The first records the answer, and the second records the baseline.

### The present re-read rule

The present rule applies when the runtime has no list. It tells the reviewer to read each assessed file from disk again, and to run the covering tests again ([ADR 0193](https://github.com/andromarces/agent-loops/blob/main/adr/0193-re-read-each-assessed-file-on-a-resumed-reviewer-turn.md)). The runtime has no list in these cases:

- The record is absent, unreadable, or malformed, holds an answer, or belongs to another user, session, CLI, or work tree.
- The mark does not match the record, because a later turn replaced it or another version advanced the session.
- An earlier reviewer turn failed, timed out, was canceled, returned no report, or ended on a state that is not exact.
- An earlier reviewer turn detected a compaction in its session, or ran in a conversation that the CLI replaced.
- A Git read failed, or the repository has no commit.
- The list holds more than 100 files.
- The record path is a symbolic link, or the record sits inside the work tree.

The two cases of an earlier turn end after two later turns complete with a report and save their results. A later turn that starts a fresh session ends them at once.

The delta also carries the finding-class rule. When a blocker is one instance of a class, the reviewer checks other instances in the reviewed scope. It reports all of them in one blocker ([ADR 0302](https://github.com/andromarces/agent-loops/blob/main/adr/0302-report-every-instance-of-a-finding-class-in-one-reviewer-turn.md)). The runtime sets the rule on every turn that resumes a stored session. A replaced conversation gets the full rule set on its next review turn.
