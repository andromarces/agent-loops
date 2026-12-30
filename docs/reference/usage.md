# Headless runs

## Usage

```bash
agent-loop \
  --orchestrator codex \
  --worker claude \
  --reviewer agy \
  --task "Implement the change."
```

PowerShell:

```powershell
agent-loop --orchestrator codex --worker claude --reviewer agy --task "Implement the change."
```

### Options

`agent-loop --help` lists every option, with its default and its refusals. This file holds no copy of that list. `agent-loop role --help` prints the role usage lines, the dispatch and init task forms, and a pointer to `agent-loop --help` for every role flag; it does not list the role options.

A value flag also accepts the inline form `--flag=value`, for example
`--task=-x`, which allows a value that starts with `-`. A boolean flag rejects
the inline form. This applies to every flag, including `--harness` for
`install` and `uninstall`.

A Claude orchestrator or reviewer runs in plan mode, where Claude Code runs Sonnet for the `--orchestrator-model` or `--reviewer-model` alias `haiku` (tested with Claude Code 2.1.358). The full model id keeps Haiku, for example `claude-haiku-5-5`, and the id changes with each release.

A requested `muse` model is checked against `muse exec --list-models` before a turn that uses it. A model that is not in the list is refused with `refusedModel` set and the available models named; a list that cannot be read is refused with the bounded Muse reason and no `refusedModel`; a model that passed is not checked again after its saved result, and a check can run again after a turn that a crash or an interruption ended before the result was saved. A model set later by `role set-model` or `--fallback-worker-model` is checked before its next turn. Muse reports no capacity, connection, quota, missing-session, or context-limit classification. Every Muse turn passes `--permission-profile :unrestricted`; a read-only turn adds `--disable-write`, which removes `write_file` and `edit_file` and keeps shell network.

`--fallback-worker-model <model>` names the model the worker switches to after two worker turns in a row end by `--timeout`. It keeps the worker CLI and effort, starts a new worker session with the init task and a short note to read `git status` and `git diff` first and keep the timed-out turns' uncommitted edits, and records the fallback in the transcript worker role. It is validated like `--worker-model`, including the shared same-model and OpenCode variant/effort checks. Any other worker result resets the timeout count, a reviewer turn neither counts nor resets it, and a switch resets it. A non-empty `mainWorkTreeChanged` or no remaining step prevents the switch. Without the flag, or when no usable fallback remains, the run changes no model or session; a timeout records no refused model. The child reports a streak of two or more to its batch supervisor over Node IPC, which prints one progress line per count and sends one desktop notification at count 2.

`--isolate-roles <list>` denies MCP servers, skills, and slash commands on each named Claude role turn. A named orchestrator or reviewer keeps only Bash, Read, Grep, and Glob, and on Windows also PowerShell. A named worker keeps every built-in tool. `CLAUDE.md` files still load. The list accepts `orchestrator`, `worker`, and `reviewer`. A named role on `muse` is refused, because no isolation form for Muse Code is verified (ADR 0400).

Each named role must run the `claude` CLI, the only CLI with a verified isolation form. A named role with another CLI is refused before any turn, with the role and CLI in the message. The flag defaults off, and a run without it keeps every current argument. It combines with `--worker-no-shell` and `--worker-no-browser`. It is a cost option and not a containment policy, so it does not activate the startup file guard.

## Host sleep

A headless run, `agent-loop role dispatch` (also the default operation), and `agent-loop role wait-checks` hold a system sleep assertion until the process ends. The other `role` operations start no helper. The assertion is `caffeinate -i -w <pid>` on macOS, `systemd-inhibit` on Linux where present, and a `SetThreadExecutionState` helper on Windows that runs through `cmd.exe` and exits shortly after the process ends. A host that cannot take one logs one warning and continues.

On macOS, a timed-out child turn logs the part of its window that the host spent asleep, read from `pmset -g log`. Other platforms log that the asleep time is not known.

## Program lookup on Windows

`agent-loop` and `agent-loop-copilot` set `NoDefaultCurrentDirectoryInExePath=1` unless it is already set. A file in the current directory then does not run in place of a program that is started by name, such as `git`, `gh`, `powershell.exe`, or an agent CLI. Agent CLIs inherit the variable, so their `cmd.exe` shells run a script of the current directory only by a path such as `.\build.cmd`. The runtime marks a value that it sets with `AGENT_LOOP_SET_NO_CWD`. A `--test-cmd`, `--setup-cmd`, `test-slot`, or `body-lock` command does not receive the marker, and does not receive the variable when the marker is present and its value is exactly `1`. A value of the caller stays: a value that differs from `1`, or any value with no marker. In a shell that inherits the marker, a `1` that the caller sets counts as the value of the runtime. macOS and Linux do not change ([ADR 0342](https://github.com/andromarces/agent-loops/blob/main/adr/0342-leave-the-current-directory-out-of-windows-program-lookup.md)).

With `ComSpec` unset or empty, the shell form and a `.cmd` or `.bat` file of such a command use the `cmd.exe` below `SystemRoot` (or `windir`), not one in the current directory. The command inherits `ComSpec` with that path. When neither names an absolute root, the command does not start, and the error names `ComSpec` and `SystemRoot`. A non-empty `ComSpec` is used as it is ([ADR 0354](https://github.com/andromarces/agent-loops/blob/main/adr/0354-keep-the-hook-commands-and-name-cmd-exe-by-its-system-path.md)).

## Continue a run

A headless run that ends on exit 2 (step limit) keeps its work tree, but a new invocation starts every role in a new session. `--continue-from <transcript>` resumes the earlier orchestrator, worker, and reviewer sessions instead, so each keeps its conversation history and provider prompt cache, and gives the run a new `--max-steps` budget:

```bash
agent-loop --orchestrator codex --worker claude --reviewer agy   --task "Add a README line that names the project."   --max-steps 20 --transcript ./run.json          # exit 2: step limit
agent-loop --orchestrator codex --worker claude --reviewer agy   --task "Add a README line that names the project."   --max-steps 10 --continue-from ./run.json --transcript ./run.json
```

- A continued orchestrator conversation that holds the same instructions gets a short continuation prompt with the current state and a changed task. A fresh or replaced conversation gets the full first prompt. So does a transcript with no `roles.orchestrator.delivered` record, and a run whose instructions changed. A second continuation from the same record gets it too. The record holds digests and its claim only.
- A `--continue-from` run accepts `--worker-note <text>`, which the first worker turn of the continued run includes. A batch resume passes it in three cases only. Two cases are uncommitted edits from a turn under a replaced task or from a refused worker turn. The third case is a proven interrupted worker turn. The flag is refused without `--continue-from`, in `review-only`, and for a blank value.

- Operator `--task`, `--task-file`, and `--worker-note` stop at 65,536 UTF-8 bytes at intake. A stored role task resumes without a new check.
- Child `report`, `raw`, and checkpoint `lastReport` stop at 16,384 bytes at the payload boundary. Reports and checkpoints measure escaped rendered JSON bytes; `raw` measures UTF-8 text bytes. A redacted payload that fits is sent whole with no file. A failed write sends the excerpt with a null path. Run records keep the full text.
- The session ids come from the `roles` object of the earlier `--transcript` file, which holds each role's final session id. A Claude first turn writes its pre-assigned id there before the CLI starts, with `sessionUnconfirmed`, so a transcript that a killed run left resumes that session after the ownership check. A failed Copilot first turn that saved a turn leaves its pre-assigned id with `sessionUnconfirmed` in the final transcript write, and the continued run checks the saved turn before it resumes the id (ADR 0030). When the transcript is inside the work tree, an orchestrator or reviewer turn saves the id to a session record outside the tree.
  - `--continue-from` adds a valid record to the transcript roles (ADR 0027). A canceled `agy` worker or reviewer turn that ran in a replaced conversation also leaves `conversationReplaced: true` on its role, and the continued run restores it with the id. A headless orchestrator leaves the mark after a cancel or another failure only while its conversation has not received the replacement text ([session resume](session-resume.md)). A role that never ran has a null id and starts a new session. The flag takes any earlier transcript, whatever its exit code.
- The run is refused with exit 1, before any turn and without a transcript write, when another live process passes the id of a Claude role session through `--session-id`, `--resume`, or `-r` (as `--flag <id>` or `--flag=<id>`, ADR 0031 and ADR 0032). On macOS, a `SIGKILL` of the earlier parent leaves its `claude` child running, and two writers on one session file fork its history. End that process or wait for it, and run again. A process table that cannot be read logs a warning and lets the run continue.
- A Codex reviewer turn with no sandbox (the default) or under `--reviewer-sandbox workspace-write` has no such check. A command of that turn can write to the work tree after its parent ends, after a clean tree report. The runtime reports nothing for it (issue #712, ADR 0034). A `SIGTERM` or `SIGINT` of the parent ends the Codex child and its descendant commands on POSIX (ADR 0071). A descendant that left the group and lost its parent chain, and a `SIGKILL` of the parent, can still write. After such a run, check for a surviving `codex` process or shell child and for the state of the work tree.
- An orchestrator turn can start a shell command with the same exposure as a reviewer turn. A `SIGKILL` of the headless parent runs no handler. A command tree that the turn started can write to the work tree after the parent ends (issue #1333, ADR 0072). After such a run, check for a surviving orchestrator process or shell child and for the state of the work tree.
- The run is refused with exit 1, before any turn and without a transcript write, when a role kind, a role's recorded model, a role's recorded effort, or `--cwd` differs from the earlier run. There are two exceptions. When the earlier transcript's final attempt ended aborted with a provider-safety refusal as its last child turn, the reviewer CLI or model may change, with its effort, and starts a new session (ADR 0183, ADR 0219). For manual `--continue-from`, the latest worker invocation of the transcript decides: when it has a result with `refusedModel` or `transient: "no-route"` (status error), the worker model may change, with the same worker CLI and effort, and starts a new worker session on the same transcript. A later worker invocation without a result, such as a canceled worker turn, or a result without either class, closes this exception. This worker rule applies even when the run was canceled or ended another way. Any other worker change stays refused (ADR 0274, ADR 0276). An effort-only change stays refused. A session id is valid only for the CLI that created it, and a provider keeps sessions per project directory. One rule covers every CLI, including `opencode` and the orchestrator: the recorded model and effort flag values compare exactly, so an omitted value matches only an omitted value. The transcript also records, per role, the model that the CLI resolved (`roles.<role>.resolvedModel`), where the CLI output names it unambiguously (ADR 0026).
  - `claude` records it when the `system` `init` event of its output names a well-formed model. That model is taken as the main-loop model, even when a subagent ran another (exceptions and limit: ADR 0026 and ADR 0419). With no `init` event, `claude` records it when `modelUsage` holds exactly one well-formed model.
  - `copilot` records it when every assistant message names the same model.
  - `opencode` records it when `opencode session export <id>`, run after the turn, names one `provider/model` for every assistant message that the turn streamed. The export counts only when every stream event names the one session the role keeps.
  - The `opencode` export runs only after a turn that passed every check. A failed turn records `null` and never reads the export. The export runs under the invocation's cancel signal and remaining timeout.
  - An aborted signal at any point after the `opencode` child exits ends the turn as a cancel, never as a success. The turn ends like a cancel that lands while the child runs, with exit code 130. This covers an abort before or during the export, or on a validation return.
  - A stream part with no valid message id also records `null` and skips the export. A model value that holds a secret environment value is never recorded.
  - `muse` records it when the last `run.usage` event holds one valid model in its `models` list. An empty, multiple, or malformed list records `null`, and `run.model.configured.model_id` is not a confirmation. Muse reports no context size, so `contextTokens` stays null.
  - The record describes the latest turn that ran, failed or not, and has three states: a model id (resolved), `null` (unresolved: the turn named several models, no model, or a malformed value), and absent (not reported: `codex`, `agy`, and a transcript written before this change). The model counts only when the output reports the session the role keeps (the retained session id, or the new one a first turn adopts): an output that reports another session, or none, records `null`, and so does an output whose events name more than one session (an array of Claude events where a result event names another session than the system event, or a Copilot stream with two sessions), because the kept session may have run on any model. A failed turn whose output names one model records it, and a failed turn with no readable output (a non-zero exit with no output, a timeout, a cancel, a signal) records `null`, because the session may have run on another model. Only a process that never started leaves the record unchanged.
  - Only a resolved record is compared, and never against an older model. `claude` runs with `--output-format json --verbose`, whose array of events holds the `init` event. Before any turn, each role with a recorded resolved model gets one read-only probe turn in a new session. The probe runs under the same mutation check and SIGINT cancel as any child turn: a probe that changes the work tree halts the run with exit 1, and a SIGINT cancels it with exit 130, both with no transcript write.
    - A Claude turn whose one result event holds a single, valid `modelUsage` entry records that model when the single valid `init` model differs. Plan mode answers a requested `haiku` turn on `claude-sonnet-5-5` while `init` names `claude-haiku-5-5` (issue #1376, Claude Code 2.1.317). Several distinct `modelUsage` models that omit the `init` model record `null` (ADR 0419).
    - A record written before this change holds the `init` model, and a plan-mode probe compares it with the probe's `init` model (limit: ADR 0026). A Claude worker record compares with the probe's `init` model when it exists, and with `resolvedModel` otherwise. A Claude reviewer or orchestrator record compares with the probe's `resolvedModel`. A present source that is not `init` or `modelUsage` fails closed.
  - A run whose probe resolves another model is refused with exit 1, because the CLI default or alias changed. The model flags must equal the earlier run's, so a new `--<role>-model` value is refused too: restore the earlier default in the CLI, or start a new run without `--continue-from`. The probe is one extra model call per such role. A probe that does not name one model skips the comparison with a warning, and a failed probe refuses.
  - A role whose latest recorded turn is unresolved is not probed or compared, and the run warns that the default-model check did not run because that turn did not name one model. A `claude`, `copilot`, `opencode`, or `muse` role with no record, from an earlier version, gets the same warning. `codex` and `agy` report no resolved model in a supported output, so a change of their default model is not detected, and the run says so: pass an explicit `--<role>-model` in both runs to pin it. The refusal writes no transcript, so `--transcript` can name the `--continue-from` file without a refusal overwriting the sessions it holds.
- `--transcript` rewrites its file at exit through a temporary file in the same directory and a rename. So a failed write leaves the earlier file whole. The earlier file is read whole with no size limit.
- When `--transcript` names the `--continue-from` file, the new file keeps every earlier event in order. One `continued` event follows, then the events of the continued run. That `continued` event records the earlier `exitCode`, `error`, and `maxSteps`. The top-level `exitCode`, `error`, `options`, and `roles` describe the continued run. A different `--transcript` path does not take the earlier events. It can take the latest worker report, and an undelivered stopped result with its pull request records and a `continued` event.
- The completion gate state is restored only when the work tree is unchanged (ADR 0023, restated in ADR 0026). A headless run that returns an exit code ends its transcript with a `gate` event that holds its final gate state. A run that ends on a thrown error (for example SIGINT) writes none. A continued run does not trust that record.
  - It replays the earlier events in file order through the same transitions the loop applies (a worker result clears the accept, and a reviewer result sets `reviewerRan` and sets or clears the accept from its record verdict and non-empty checks value), and a `continued` event restarts the replay at the reset state. It restores the gate only when every event is well formed (a role of exactly `worker` or `reviewer` on a result, and the fields of an `ok` or `error` result), no worker or reviewer invocation is left without a result, the last event is the `gate` event, the replayed state equals it, the reviewed state is well formed (a Git head or `unborn`, a SHA-256 digest, an exact snapshot), and the current work tree has the same head and digest. The restored reviewed state comes from the current work tree, not from the file. Then a reviewer accept on that state still satisfies `--require-accept`, a `--require-ci` gate, or a `--mode review-only` finish with no new reviewer turn, and the orchestrator prompt says so.
  - In a `json` transcript, the replay uses the stored record, its `verdict` key, and its `checks` value, not a response line.
  - In every other case the state is reset, including a transcript with no `gate` event, such as one an earlier version wrote, and any malformed value, which never aborts the run. A reset counts the work as unreviewed: under `--require-accept` a finish needs a reviewer record with verdict accept and a non-empty checks value in this run, a `--require-ci` gate reads only a reviewer turn from this run, and a `--mode review-only` finish needs a reviewer turn from this run. The cost is one reviewer turn, so leave a step for it. The refusal flag is never restored, so a continued run always gets its corrective turn after a first refusal.
  - In a review-only `json` run, a reset needs a reviewer turn in this run, whatever the turn returned.
  - Under `--require-accept`, that turn needs the record `verdict: accept` and a non-empty `checks` value.
  - A continuation that restored a gate and ran no turn is not reproduced by the replay, so the next continuation resets. The transcript is a local file with no signature, so the restore does not authenticate it. It checks only the rules above, and promises nothing more about a deleted, added, or reordered event: an edit resets only when it makes an event invalid or makes the replay differ from the `gate` event. A forged sequence that is well formed and replays to the recorded state restores. A `--transcript` file inside the work tree is an untracked file that changes the digest, so keep it outside the work tree or ignored by Git for the restore to apply.
- The worker shell policy of the earlier run is kept (ADR 0247). An omitted `--worker-no-shell` takes `options.workerNoShell` of the earlier transcript, and a transcript from before the option reads as off. A continuation that names the flag on a run that stored none is refused with exit 1, before any turn and without a transcript write. The worker CLI must still be one whose adapter enforces the denial.
- The worker browser policy of the earlier run is kept (ADR 0249). An omitted `--worker-no-browser` takes `options.workerNoBrowser` of the earlier transcript, and a transcript from before the option reads as off. A continuation that names the flag on a run that stored none is refused with exit 1, before any turn and without a transcript write. The worker CLI must still be one whose adapter enforces the denial, and the worker model probe of a continued run carries the denial too.
- The isolation list of the earlier run is kept (ADR 0392). An omitted `--isolate-roles` takes `options.isolateRoles` of the earlier transcript, and a transcript without the field reads as none. A normalized equal list is accepted, and any other list is refused with exit 1 in both directions. A malformed stored value is refused, and the named role CLIs must still have a verified isolation form before any probe turn.
- The Codex reviewer sandbox mode of the earlier run is kept (ADR 0038). An omitted `--reviewer-sandbox` takes the mode in `options.reviewerSandbox` of the earlier transcript. A transcript from before ADR 0038 has none: it gets `workspace-write` when `options.reviewerWorkspaceWrite` is true, and `read-only` otherwise, never `none`. A `--reviewer-sandbox` that names another mode is refused with exit 1, before any turn and without a transcript write. After the provider-safety refusal, a continuation that switches the reviewer to a non-Codex CLI is refused with exit 2 when the earlier mode is `read-only` or `workspace-write`, and a `none` mode is cleared (ADR 0183, ADR 0219). A reviewer CLI or model change without that stored refusal is refused with exit 1.
- The loop mode of the earlier run is kept. An omitted `--mode` takes `options.mode` of the earlier transcript, and the continued run records that mode in its own transcript. A `--mode` that names another mode is refused with exit 1, before any turn and without a transcript write, with both modes named. A transcript with no recorded mode continues with no mode, a `--mode` on it is refused with the earlier mode shown as `none`, and an invalid recorded mode value is refused. The `review-only` refusals for `--pr`, `--require-accept`, `--require-ci`, `--compare-head`, and `--worker-note` run at parse time without `--continue-from`, and on a continuation they run after the mode is resolved, for a flag-named mode and a restored mode alike, with the same wordings.
- The new transcript records `options.continueFrom`, and its `roles` hold the session ids at the end of the continued run, so a run can be continued again.
- This flag shares no code path with the interactive `agent-loop role` design of issue #361. That path already keeps the session ids and gate state in its state file, so it needs only a raised budget. The headless path keeps neither, so it reads the transcript.

## Loop policy and actions

The headless `--mode` is off by default, so a run without the flag keeps the current behavior.

A worker turn whose result carries `mainWorkTreeChanged` ends a headless run on exit 1. The change was observed during that turn, and another actor can cause it. The orchestrator takes no further turn, and no child runs ([ADR 0405](https://github.com/andromarces/agent-loops/blob/main/adr/0405-stop-a-headless-run-on-a-main-work-tree-change.md)). The error names the paths. A fast-forward, `mainWorkTreeChangedInTurn`, and a canceled or fatal worker turn cause no such stop. A cancel during the reads after the turn can end the run on exit 130, and the record keeps the stop.

Check the change, then continue the run with `--continue-from`. The continuation prints one warning that names the paths. Its first orchestrator turn receives the result of the stopped worker turn. A later continuation gives that result again until an orchestrator action follows it, also with another `--transcript` file. On that turn, a refusal in the result directs no abort.

The headless gate follows turn order only; an edit made outside the loop after a reviewer accept is not detected. `agent-loop --require-ci <pr>` applies the same PR gate headlessly, so the runtime resolves the PR head there too (#293). A headless gate refusal is satisfied by a reviewer turn, and the run ends on exit 1 when a finish is refused again with no child turn in between, so budget `--max-steps` for a required check that is still pending.

A headless finish that records an unresolved PR-head compare sets `"unresolvedCompare": true` on the action; the run records an `unresolved-compare` transcript event and exits `4` instead of `0`, so the recorded finish stays distinct from a verified one without a transcript (#266, #279).

A headless orchestrator action allows only these keys. The `run_worker` and `run_reviewer` actions allow only `action` and `prompt`. The `abort` action allows only `action` and `reason`. An action that holds any other key is refused, and the refusal names each unknown key, so a misspelled field is never dropped without a trace. A refused action takes the one repair turn: it dispatches no child and charges no step. A second refused reply ends the run with an error (#1034).

In the headless loop, one refusal names every condition the finish breaks.

The headless loop grants one corrective turn, so a refusal
that named a single condition would spend it on the condition the next refusal
names instead, so a headless parent learns every condition from one call. A headless run
ends when two refusals land with no child turn between them. The marker is
satisfied on a re-finish, with no child turn; the `review-only` condition and
`--require-accept` take the same corrective turn, which costs a step, and the
missing gate of a declared PR run is the one condition no child turn can supply.

The headless loop evaluates every gate it owns,
so the `--require-ci` gate runs whenever the run carries it and the declared-PR
condition did not refuse, and a finish the marker, the `review-only` condition, or
`--require-accept` already refused still runs the gate.

The headless action object allows only `action`, `summary`, and an optional boolean
`unresolvedCompare`. Its nested `summary` object allows only the six summary keys, and `notes` is optional.

- A run declared with `--pr` ends through `agent-loop --require-ci <pr>`, with the same PR number.
- The headless path takes both flags on one command line, so `agent-loop --pr 42 --require-ci 7` is a usage error before the run starts.
- A headless `--mode review-only` run can reach a finish before any reviewer turn. The runtime refuses that finish until a reviewer turn was dispatched. A `run_worker` action ends the headless run on exit 1 with the reason `mode review-only rejects a run_worker action`.
- A headless `--pr` start reads the required-check sources of the PR base once. It refuses when the rulesets read settled nothing, before any state file is written or child spawns.
- A headless run names the PR number in the task.

## Reviewer prompts and result fields

The headless initial prompt tells the orchestrator the mode, and says that its own turns stay read-only.

The headless orchestrator prompt states the same `open` rule.

A headless `--continue-from` run keeps the mode of the earlier run, and a flag that names another mode is refused.

Before init, the interactive parent tells the operator that the reviewer turn keeps the credentials of the user for an out-of-tree system, unless the operator chooses a sandboxed mode. A headless run has no such step: the operator chose the mode in the command.

- Required-check reads with no sandbox: the runtime still supplies the status first. When the orchestrator is `codex`, `copilot`, or unnamed, a headless run with `--require-ci` tells the orchestrator that the reviewer turns do the wait. The reason is that a no-sandbox Codex reviewer keeps shell network. A waiting orchestrator (`claude`, `agy`, `opencode`, `muse`) still runs `agent-loop role wait-checks`, whatever the reviewer mode. A sandboxed Codex reviewer with a non-waiting orchestrator stays on the gate rule. The `--require-ci` finish gate is the only read that enforces.
- A headless run that takes only `--require-ci` supplies the status for the gated PR (issue #350).
- A headless run renders the same status in the result prompt the orchestrator receives after a reviewer turn, as `prChecks` beside the response and the reviewed state, so the orchestrator holds the status and the reviewer checks value in one prompt.
- A worker or reviewer turn can carry `"shellDenied": true` in the headless result prompt when the stream holds a refused shell call or when the turn text holds the denial text, which is a fallback (ADR 0303).
- The headless result prompt includes the worker result's `refusedModel` field. For a current result, the prompt directs an abort with the model refusal in the reason and no retry. For a stopped result delivered on continuation, it names the current worker model and treats the refusal as past evidence.
- A worker result with `transient: "no-route"` and no `mainWorkTreeChanged` adds one line. It says to send the same turn again at most two times. It then says to abort and name the no-route failure in the reason.
- A worker or reviewer result with `quotaExhausted` and no `mainWorkTreeChanged` says: do not send the turn again, abort with the quota stop in the reason.
- A worker result with any `transient` value, `workTree.clean: false`, and no `mainWorkTreeChanged` adds one line. It says to tell the worker, on the retry, to read `git status` and `git diff` first. The worker then keeps and finishes the uncommitted edits.
- `testRun` also appears in the headless result prompt beside the reviewer response, and a reviewer turn that ends in an error carries it in the transcript.

## A headless task whose worker opens the PR

Read this when a headless run declares its PR itself.

A headless run with neither `--pr` nor `--require-ci` has no PR input at start.
After each worker turn that ends `ok`, the runtime looks for the PR that the
worker opened. It declares that PR once, and the run then behaves as one that
passed `--pr` and `--require-ci` for that PR (ADR 0043, ADR 0045).

- The runtime reads Git and GitHub state only. It reads the checked-out branch
  and the URL of the branch remote. It reads the work tree head that it read
  after the turn. It reads `gh pr list --head <branch> --state open`. A worker report, a task text, and an orchestrator
  action never choose or change the PR.
- The runtime declares the PR only when one open PR comes from that branch. Its
  base repository must be the repository of the branch remote. Its URL must end
  in its number. Its head commit must equal the work tree head.
- The work tree head must equal that head before and after the `gh` read. The
  branch and the remote repository must be unchanged by the read. A change
  leaves the run undeclared.
- The branch remote is `branch.<branch>.remote`, or `origin` when none is set.
  The PR URL gives the base repository, because `GH_REPO` can redirect `gh`.
- These states leave the run undeclared: no match, several matches, a PR from a
  fork, a PR for another base repository, and a detached head. A head that
  differs from the turn head does the same. So does a branch or remote that
  changes during the read. A failed `gh` read, an unparseable reply, and any
  malformed entry also leave the run undeclared.
- The runtime logs a warning for each of those states except no match. The next
  worker turn tries again.
- A declaration emits one `pr-declared` event with `pr` and `stepsUsed`. The
  result prompt of that worker turn carries `declaredPr` and states the finish
  rule. Every later reviewer prompt carries the required-check status for that PR.
- The declaration is one way and happens once. A run with `--pr` or
  `--require-ci` at start never resolves a PR. No later turn changes the PR.
- The runtime applies the `--require-ci` gate to the PR that it declared, as if
  the run had passed `--require-ci <pr>` (ADR 0045). A finish passes only after
  a reviewer turn on the current state, with the PR head equal to the reviewed
  commit, a clean reviewed tree, a merge state the gate accepts, and every
  required check passed. A finish is refused while a required check fails or is
  pending, and a refusal names the check. A finish with `unresolvedCompare` is
  refused, because the gate resolves that compare. The missing-gate refusal and
  the abort-only outcome apply only to `--pr` with no `--require-ci`.
- `--continue-from` keeps a declared PR. The continued run restores it from the
  `pr-declared` events of the earlier transcript. It emits a `pr-declared` event
  with `restored: true` for every continuation of a declared run. The exception is a
  same-PR compare on the `rulesets-unreadable` code, which replaces the declaration
  (ADR 0186). A later continuation of that transcript keeps the PR.
- The declared PR is an init field of the continued run. `--pr` or `--require-ci`
  for another PR is refused before any turn. A flag for the same PR is accepted.
- A continuation refuses `--mode review-only` for a declared PR. It also refuses
  a malformed `pr-declared` record, such as a `pr` that is not a positive integer.
- A continued run applies the same gate to the restored PR. A `--pr` for that PR
  adds no refusal, because the PR was declared by the runtime.
- Before the runtime declares the PR, it reads the required-check sources of the
  PR base, as the start of a `--pr` run does (#1092). A server error (HTTP 500, 502,
  503, 504), including the classic-protection reply that ends in `(HTTP 500)`,
  `(HTTP 502)`, `(HTTP 503)`, or `(HTTP 504)` on one line or across several lines, and a
  known transport failure of
  that read are retried inside the
  same bound (#2267). The call returns at that bound plus the child-exit grace one
  read has. A retry child that is still exiting at that cap is left to the runner's
  kill and settles in the background; the call does not await it. When the rulesets
  read settles nothing, such as the Free-plan 403 (#301), the run stays undeclared
  and the runtime logs a warning that names the reason. The runtime then records the PR in
  a `pr-undeclared` transcript event and compares its head at finish, as
  `--compare-head` does (#1111, [ADR 0053](https://github.com/andromarces/agent-loops/blob/main/adr/0053-compare-the-head-of-a-worker-opened-pr-that-the-runtime-refused-to-declare.md)): see the headless compare
  below. A finish with `unresolvedCompare` is refused, because the compare resolves
  that head. A read that still fails at that bound, or fails for another reason,
  warns and still declares the PR (#1097).
- A continued run that restored its PR reads no required-check source at start,
  because the earlier run read at the start of its own `--pr` run or before it
  declared a worker-opened PR (#1092, #1097). Its orchestrator prompt states no
  start read. A continuation that declares a new PR makes the read.
- A repository whose required-check sources are unreadable refuses `--pr <n>` and
  `--require-ci <n>` at start or at finish. A headless run for an existing PR there
  passes `--compare-head <n>` (#1104). At finish, the runtime reads the PR head of
  `<n>` and the reviewed tree. It reads no required-check source, compares the head
  with the reviewed commit, and claims no check result. A pass emits a `head-compare`
  transcript event and the run exits `0`, where `unresolvedCompare` exits `4`.
  - The runtime declares no worker-opened PR in such a run.
- The flag is refused at start with `--pr`, `--require-ci`, and `--mode review-only`.
  A continuation of another declared PR refuses it before any transcript write or turn. A
  continuation of the same declared PR takes the compare only on a `rulesets-unreadable`
  result of the gate read (ADR 0186). Any other result, a failed read or a timeout included,
  refuses that compare at init, and the continuation keeps its declared gate.
  A finish that also sets `unresolvedCompare` is refused before any GitHub read. Omitting
  the flag on a continuation disables the runtime compare and leaves the marker path.
- A PR that the worker opens on such a repository needs no flag (#1111). The runtime
  refuses to declare it, records it in a `pr-undeclared` event with `pr` and
  `stepsUsed`, and applies the same compare at finish with no operator choice: a
  verified compare when the PR is open, its head equals the reviewed head, and the
  reviewed tree is clean, a refused finish when the heads differ or the PR is closed
  or merged. A pass emits `head-compare` and
  the run exits `0`. A run with `--pr`, `--require-ci`, or `--compare-head` never
  records one. A later worker turn that declares a PR clears the undeclared PR, and
  one that refuses another PR replaces it. A PR that leaves the open list keeps
  its place, and the compare refuses it as closed or merged.
  - A continuation restores no
    undeclared PR from the transcript, which restores a PR from a `pr-declared` record
    only. Without `--compare-head`, it resolves the worker-opened PR again after its own
    worker turn, and with no worker turn it keeps the marker path. A batch resume passes
    `--compare-head <n>` for the undeclared PR that the batch recorded
    ([ADR 0328](https://github.com/andromarces/agent-loops/blob/main/adr/0328-compare-the-recorded-undeclared-pr-of-a-resumed-batch-loop.md)).
- To gate a PR that exists at start, pass `--require-ci <n>`.
- The headless `--require-ci` with no `--pr` declares nothing, so the start does not read it and its gate refuses at finish.
- The headless loop has no `declare-pr`, because the orchestrator is a child turn
  and never chooses the PR. The runtime resolves it instead, as this section states.

## Compare-head and an undeclared PR

A headless run on a repository whose required-check sources are unreadable, for
example a private repository on the GitHub Free plan (#301), passes
`--compare-head <pr>` for a PR that exists at start (#1104), and a run without the
flag resolves a worker-opened PR itself (#1111, ADR 0053). It is the headless form of
the interactive `--compare-head` in [Finish output](../orchestrator/finish-output.md) and keeps its contract. At finish, the
runtime reads the PR head and state and refuses unless the PR is open, it equals the
reviewed head, and the reviewed tree is clean. It reads no required-check source and claims no check
result, and it does not evaluate the merge state. A pass emits a `head-compare`
transcript event and the run exits `0`, distinct from `unresolvedCompare` and its
exit `4`. The command refuses the flag with `--pr`, `--require-ci`, and
`--mode review-only`, and a finish that also sets `unresolvedCompare` is refused
before any GitHub read.

A continuation of another declared PR refuses the flag before any transcript write. A
continuation of the same declared PR takes the compare only on a `rulesets-unreadable`
result of the gate read (ADR 0186). Any other result, a failed read or a timeout included,
refuses that compare at init, and the continuation keeps its declared gate.
The transcript records the flag, but a continuation does not restore it: each invocation
selects `--compare-head` again, as it selects `--require-ci`. Omitting it on a
continuation disables the runtime compare and leaves the marker path.

A worker-opened PR is never declared in such a run, because the flag names the PR at
start. A run without the flag needs none for a PR that the worker opens (#1111, ADR
0053): the runtime refuses to declare it, records a `pr-undeclared` event, and
applies the same compare at finish. The result prompt of that event states the same
wait rule as a `--compare-head` run. A finish with `unresolvedCompare` is refused for
it, and a closed or merged PR refuses the finish even when its head is unchanged. A continuation restores no undeclared PR from the transcript. Without
`--compare-head`, it resolves the PR again after its own worker turn, and with no
worker turn it keeps the marker path.

## Required-check waits

The headless `agent-loop` command runs its own orchestrator and renders its own wait
prompt ([ADR 0013](https://github.com/andromarces/agent-loops/blob/main/adr/0013-bound-the-headless-required-check-wait.md)). A `role` parent does not follow that prompt. It follows the wait
rules in [Waiting for required checks](../orchestrator/waiting-for-checks.md), and it runs the wait itself.

The `--all` wait and the `noCheckSource` field are in [Waiting for required checks](../orchestrator/waiting-for-checks.md#waiting-for-required-checks). A headless wait result carries the same rule in `outcomeRules` when the prompt gives the `--all` command.

## Work tree and delivery

The interactive refused-`--cwd` rule is in [Work tree ownership](../orchestrator-instructions.md#work-tree-ownership). The headless loop states the same rule and cannot act on it: `agent-loop` snapshots its `--cwd` before and after every orchestrator turn, so a work tree in any of those three states ends the run on that snapshot failure before the orchestrator can act, and the run keeps no state file. A headless worker turn gets the ownership rule from the same file, because `runChild` builds the worker prompt there for both paths.

A headless run cannot run the copy-back. `finish` ends that loop, and every orchestrator turn is read-only. The operator delivers the accepted file there.

## Transcript

When `--transcript <file>` is specified, a JSON transcript is written upon process exit (except when argv parsing fails).

The transcript records each validated orchestrator action, each child result, and one `invocation` event per CLI call, all with timestamps, plus the final exit code and error. It does not record raw orchestrator responses. Its `exitCode` is the process exit code, so a reader that treats `0` as success must also accept `4` for a recorded finish (#279). A transcript inside the Git work tree is also written once before the first turn.

- A `--transcript` outside the work tree has no removal command. Its excerpt files sit in a sibling `.excerpts` directory, which the user deletes with it. A transcript inside the work tree uses a private directory under `stateRoot()`, which the run removes.

A headless run also writes a transcript outside the work tree before and after each worker turn (ADR 0370). It writes again after a pull request declaration of that turn. A failed write only warns.

The reviewer role can hold `reviewedMark`, which binds the reviewed record of its session to the last reviewer turn. That record sits outside the transcript and holds no file content ([ADR 0416](https://github.com/andromarces/agent-loops/blob/main/adr/0416-read-again-only-the-changed-files-on-a-resumed-reviewer-turn.md)).

It records a top-level `runNonce`, a random UUID of the run (ADR 0027). The nonce binds the session record of [ADR 0027](https://github.com/andromarces/agent-loops/blob/main/adr/0027-save-the-session-id-of-an-in-tree-transcript-outside-the-work-tree.md) to that run, because no transcript field before the first turn is unique to a run. The transcript records `mode` only when the run named one (issue #337), so a mode-free run writes the same file shape as before, except for that `runNonce`.

`--mode <mode>` on the headless command names the three values that the `agent-loop role` init call takes, so a caller learns the loop policy from one flag on both paths. The flag is off by default, so a run without it behaves exactly as before, down to the byte-identical orchestrator prompt, and a repeated `--mode` takes the last value. The headless orchestrator prompt states the mode that the run started with. `--mode work-first` and `--mode review-first` accept `--pr`, `--require-accept`, and `--require-ci`.

`--mode review-only` dispatches no worker, so it takes none of them, and each is refused before any child turn runs, with the wording of the interactive path (`--pr` declares PR work, which needs the --require-ci gate; review-only rejects that gate. and --require-accept and --require-ci apply only to work-first and review-first; review-only accepts any verdict.). Without `--continue-from` the refusal happens at parse time. On a continuation it happens after the mode is resolved, whether the flag named `review-only` or the transcript recorded it, and a flag that names another mode is refused first.

A `run_worker` action in that mode is refused at runtime and ends the run on exit 1 with the reason `mode review-only rejects a run_worker action`, the hard guard that `--role worker` meets on the interactive path: no worker turn runs, and no step is charged. A headless `--mode review-only` run can reach a finish before any reviewer turn, so the runtime refuses that finish until a reviewer turn was dispatched, and that gate checks only the dispatch, so the finish can carry no reviewer report, no accept, and no readable verdict.

A `refusal` event records a `finish` the runtime refused, and a `run_worker` action a `--mode review-only` run refused, with the `reason` string and the `stepsUsed` at the refusal. A `finish` is refused by the `unresolvedCompare` marker rule, the `review-only` reviewer-turn condition, `--require-accept`, the declared-PR gate condition, the `--require-ci` gate (a declared PR included), or the head compare (`--compare-head` or an undeclared worker-opened PR). The event follows the refused `action` event, so a reader sees the refused action, then the refusal and its reason. A `--require-ci` or head compare refusal carries its reason, such as `the PR head differs from the reviewed commit`. When GitHub could not be read at all, the reason is `the PR gate could not be evaluated: <error>` or `the PR head compare could not be evaluated: <error>`. A run emits one `refusal` event per refusal. The run ends with exit 1 at a `finish` refusal that has no child turn since the last one, or with no step budget left for the corrective turn. A `run_worker` action that a `--mode review-only` run refused ends it at once.

In the headless loop, one refusal reports every condition the finish breaks. The interactive `role finish` reports every condition above the `--require-ci` gate, in this order: the `unresolvedCompare` marker, then the completion rule, then the declared-PR gate condition. It never lists a `--require-ci` condition beside those. The marker condition applies to a run that carries the gate and to a run that declared `--pr <pr>`, because both need the gate that resolves the compare.

On that path the `--require-ci` gate runs only when nothing above it refused, so a refused `finish` never reaches the gate and never reads GitHub. A later interactive `finish` can therefore report a `--require-ci` condition that the first refusal did not name. The headless loop evaluates every gate it owns, so the `--require-ci` gate runs whenever the run carries it and the declared-PR condition did not refuse, and a finish the marker, the `review-only` condition, or `--require-accept` already refused still runs the gate.

Only the declared-PR gate condition skips it. Running the gate is not the same as reading GitHub: the gate checks two local conditions first, and only then reads, so it refuses with no GitHub call when the latest reviewer turn has no reviewed state and when the reviewed work tree is not clean, while every other condition it checks needs a read to settle it, the PR head comparison included, because it reads the PR first. The run ends when two refusals land with no child turn between them, or when the step budget is gone, so a prompt that named a single condition would spend its one corrective turn on a condition the next refusal named instead.

Two different things are cleared here, and the wording keeps them apart. Any child turn clears the prior-refusal flag, which is bookkeeping. Satisfying the refused condition is separate: the marker is satisfied by editing the finish action, so a finish refused for the marker alone needs no child turn and costs no step, while every other condition needs one. A gate refusal needs a reviewer turn, since the gate reads the reviewed state that only a reviewer turn establishes. A worker turn resets that state to none rather than establishing it, so on its own it satisfies neither the gate nor the completion rule, and a worker turn is needed first only when the condition is about the change rather than the checks. A finish refused because a required check is still pending therefore consumes a step for the reviewer turn that re-reads the state once the check reports, so leave `--max-steps` room for it.

A re-finish after a marker-only refusal is still a repeat in the bookkeeping sense: if anything else refuses it, the flag is still set and the run ends on exit 1. That is rare, and it is the price of not spending a step on a turn the marker did not need.

A `gh` failure inside the gate is a refusal, not a crash, so a transient credential or network failure is refused on the ordinary path with the work of that attempt intact, and the run ends on exit 1 when the failure recurs with no child turn in between. The orchestrator does not run the gate or hold its credential, so the only retry it owns is a reviewer turn that re-runs the gate, and that costs a step like any other.

An `unresolved-compare` event records a `finish` whose action set `"unresolvedCompare": true`, the case where the parent records an unresolved PR-head compare under `notDone` and `open` instead of verifying it (#266). The event follows the finish `action` event and carries `stepsUsed`. The same finish exits `4` instead of `0` and keeps the same summary, so the recorded finish stays distinguishable without a transcript: a consumer that reads only the exit code sees `4` for a recorded unresolved compare and `0` for a verified finish (#279). Only the parent can report the condition when the runtime holds no PR for the run: no `--pr`, `--require-ci`, or `--compare-head`, no declared PR (a PR that `--continue-from` restored included), and no undeclared PR that this invocation recorded. It does so through that field, and a `finish` that records the compare and omits the field produces no event and exits `0` (issue #286). With `--require-ci <pr>` the runtime resolves the PR head itself, so the marker is refused rather than recorded and the omission leaves nothing to detect (#293). With `--pr <pr>` the run declares that PR, so the gate for that PR is required and the marker is refused with the missing gate (issue #302).

A `head-compare` event records a finish verified through `--compare-head <pr>` or through the compare of an undeclared worker-opened PR (`pr-undeclared`): the PR is open, its head equals the reviewed commit, and the reviewed tree is clean. It carries `pr` and `stepsUsed` and follows the finish `action` event. The runtime reads the PR head with one PR read and reads no required-check source, so the event claims no check result. The same finish exits `0`, distinct from the exit `4` of `unresolvedCompare`.

The input is refused with `--pr`, `--require-ci`, and `--mode review-only` before the run starts. A finish that also sets `unresolvedCompare` is refused before any GitHub read. A continuation refuses it for another declared PR, and takes it for the same PR only on a `rulesets-unreadable` result (ADR 0186). Any other result, a failed read or a timeout included, refuses that compare at init, so the continuation keeps its declared gate. The transcript records the input in `options.compareHead`, but a continuation does not restore it. Each invocation selects it again, and omitting it on a continuation disables the runtime compare (#1104).

A `pr-undeclared` event records the PR that a worker turn opened and the runtime refused to declare, because the required-check sources are unreadable (#1111). It carries `pr` and `stepsUsed`. The runtime applies the `head-compare` check of that PR at finish, and the event is not a declaration: a continuation restores no PR from it.

The `result` event of a stopped worker turn carries `mainWorkTreeStop: true` (ADR 0405). That one record is the only evidence of a main work tree stop. A run with no `--transcript` keeps no record, so no later run receives the result.

A `pr-declared` event records the PR that the runtime resolved after a worker turn of a run with no `--pr` and no `--require-ci`. It carries `pr` and `stepsUsed` (ADR 0043, ADR 0045). A continuation of a declared run emits the same event with `restored: true`, except for a same-PR compare (ADR 0186). The runtime resolves the PR from Git and GitHub state only, and applies the `--require-ci` gate to that PR at finish (ADR 0045). The run ends through a reviewer accept with passing required checks, and a finish is refused while a check fails or is pending. [A headless task whose worker opens the PR](#a-headless-task-whose-worker-opens-the-pr) lists the states that leave a run undeclared.

A `worker-report` event records, in a continued run, the latest worker report of the earlier run, when one exists: its `conclusion`, `blockers`, and `deferred`, redacted. A later continuation reads it for the worker checkpoint of a new orchestrator conversation (ADR 0325).

A `local-files` event records the paths the init copy of local files copied, found existing, and skipped, by name only, with no file content (ADR 0018, ADR 0277).

A `no-required-checks` event records a finish the `--require-ci` gate passed because every required-check source stated that the base branch has no required check, and the merge state was one the gate could read, so the gate verified the PR head, the clean reviewed tree, and the merge state, and no check status at all. It carries the gated `pr` and the `stepsUsed`, and is emitted on an accepted finish only, so a run on a branch that does require a check never carries it and a refused finish never reports an absence. Without the event a finish on such a branch reads exactly like one whose checks passed, which is the gap issue #336 closed (issue #336).

A `gate` event is the last event of a run that returned an exit code. It holds the final gate state: `workerRan`, `reviewerRan`, `reviewerTurnDispatched`, `acceptedSinceWorker`, `workerAfterReview`, and `lastReviewed`. A `--continue-from` run checks it against a replay of the events (see Continue a run). A run that ended on a thrown error writes none. A record written before `workerAfterReview` existed omits that field.

An `invocation` event exists for every CLI call: orchestrator attempts, orchestrator repair turns, and child turns, with `status` `ok` or `error`. Every `invocation` event carries `promptBytes`, the UTF-8 byte length of the rendered prompt, and `contextTokens`, the current context use or null. The turn log line carries the same two fields. When the adapter exposes usage, the event carries a `usage` object. The Claude and Copilot adapters map it from the CLI result:

- `models`: the per-model usage map keyed by model id. The Claude CLI exposes it, and the Copilot CLI does not. On resumed turns of saved runs, Claude Code 2.1.358 reported running totals of the session here.
- `mainLoop`: the top-level `usage` field. Copilot exposes a session-cumulative `result.usage` object here, with no token counts and possible `codeChanges.filesModified` paths. Claude exposes its main-loop usage here.
- `totalCostUsd`: `total_cost_usd`. The CLI must expose it for this key to exist, and Copilot does not. In those Claude Code 2.1.358 runs, it was also a running total of the session.

Do not sum Copilot `mainLoop` values across invocation events. Its usage is cumulative for the session, not per turn.

An orchestrator `invocation` event with `status` `error` carries `quotaExhausted: true` and `quotaResetAt` when the turn had those fields. A `provider.quota` stop carries `quotaExhausted: true` alone. Worker and reviewer `invocation` events carry no quota fields.

The OpenCode adapter maps usage from the `opencode run --standalone --format json` stream. A step that ends with tool calls emits a `step_finish` part carrying `tokens` (`input`, `output`, `reasoning`, `cache.read`, `cache.write`) and `cost`; the adapter sums both across steps:

- `mainLoop`: the summed `tokens` object.
- `totalCostUsd`: the summed `cost`.

A failed turn keeps the usage its completed steps reported, the same as the Claude adapter. No event names the model, so `models` is omitted. Usage was inspected against OpenCode `v0.0.0-dev-19933`; in that version only steps that end with tool calls emit a `step_finish`, so a text-only turn, and the closing text step of a tool-using turn, contribute no usage.

The Antigravity adapter maps `mainLoop` from the CLI `usage` field. Antigravity reports no cost and no per-model breakdown.

The Codex adapter maps `turn.completed.usage` to `mainLoop`. The map contains input, cached input, cache-write input, output, and reasoning-output token counts. The token counts are cumulative for the thread, not per turn. Codex reports no cost or per-model usage.

The Muse adapter maps the last `run.usage` payload to `mainLoop` and its `models` array to `models`, a map keyed by model id whose values hold the reported token and call fields (`input_tokens`, `cached_tokens`, `output_tokens`, `reasoning_tokens`, `calls`). The resolved model comes from the model ids in `run.usage.models`, not from the model-list check. A failed turn keeps the usage its output reported.

Every supported adapter maps its usage as above. An `invocation` event omits `usage` only when the CLI output carries no mapped usage. Per-model usage shows which models ran. On resumed turns, Claude Code 2.1.358 reported it for the session up to that turn, not for one turn. The map cannot separate parent tokens from subagent tokens on the same model.

`contextTokens` is a number only when the adapter exposes one request's current context use. Claude uses the final assistant message. OpenCode uses the final `step_finish` step. Codex and Copilot record null, because their usage is cumulative for the session. Antigravity records null, because its result usage aggregates the turn. Muse records null because its output reports no context size.

An `invocation` event also carries `conversationCompacted: true` when its turn compacted the role conversation.
It carries `compactionUnknown: true` when the check for a compaction could not complete.
Claude Code and Codex report this signal.
OpenCode reports it only under the conditions below.
Copilot, Antigravity, and Muse report no signal, so the runtime detects no compaction for them (ADR 0383).
A failed Codex rollout read logs one warning for the run and counts as no compaction.
Claude Code reads the saved session file after any failed call with empty stdout and a held session id.

OpenCode reports a signal only when the session export holds a `compaction` message created in that turn.
It reports no signal for a failed turn, a cancel before or during export, or a spent time budget after the response.
It reports no signal when any stream part lacks a valid message id or the stream has no confirmed session.
It reports no signal when the startup-file check refuses or fails, or the export fails or is unreadable.

The headless orchestrator sends the rule of a result field once per conversation, and a later result names the field in one line. The full rule goes out again after a replacement, a context-limit restart, a compaction, or a failed turn. It also goes out again after a turn with no completed compaction check. An OpenCode turn with no signal, or an export without the turn messages, has none. Neither does a Codex rollout read that fails or holds no completion record of the turn. Nor does Claude Code output without its init and result events.

A transcript with no null-report record key for a child role has an unknown follow-up state. A version without that key writes only such transcripts. Its continuation sends the full first prompt, which then holds the null-report rules. The state stays unknown until a continuation accepts an orchestrator action.

A delivery record is valid for one continuation. Each run removes or empties its claim before the first send, when it can. It counts for sequential `agent-loop` runs of one conversation when each run has all of these:

- This version of `agent-loop` or a later one.
- The same session records root.
- A claim folder that stays writable.

Every other sequence is a limit, and after one, a short line or prompt can point to a lost rule. The limits include these:

- Overlapping runs of one conversation.
- A records root that changes between runs.
- A claim that can be neither removed nor emptied.
- A run of a version without claims in between.
- Session use outside `agent-loop`.

The claim of a record is under `<tmpdir>/agent-loops/session-records/delivery/`, so a cleared temporary directory costs one full prompt. A run writes and touches no claim under a records root inside the work tree. A run with no transcript writes no claim. A claim that cannot be removed is emptied, and it bars a new record. One small claim file for each conversation stays.

A Copilot, Antigravity, or Muse orchestrator gives no signal. It gets each field rule in full on each result, and the full first prompt on a continuation ([ADR 0415](https://github.com/andromarces/agent-loops/blob/main/adr/0415-send-each-headless-orchestrator-rule-once-per-conversation.md)).

An error envelope and turn record carry `"errorKind": "context-limit"` for a classified context-limit failure. Codex and OpenCode classify cited error text. Claude Code, Copilot, Antigravity, and Muse stay unclassified (ADR 0255).

On a worker or reviewer context-limit failure, the runtime clears that role session and reruns the turn once in a fresh session. The rerun gets the init task and a checkpoint. The checkpoint names its trigger and holds the last parsed Conclusion, Blockers, and Deferred, `stepsUsed`, `maxSteps`, and the work tree head and clean state. A second context-limit failure fails the turn. A headless orchestrator context-limit failure starts a fresh orchestrator conversation once with a checkpoint of the same form. An orchestrator checkpoint omits its report when the prompt already holds that report.

`--context-limit-tokens <n|off>` limits the context of every role through the compaction setting of its CLI. The headless command, `role` init, and `batch start` accept it ([ADR 0414](https://github.com/andromarces/agent-loops/blob/main/adr/0414-limit-role-context-with-the-compaction-setting-of-each-cli.md)).

- The default is 200,000. The value is `off` or an integer of 100,000 or more. Any other value is refused before any turn.
- `off` passes no setting to any CLI.
- Claude Code gets `CLAUDE_CODE_AUTO_COMPACT_WINDOW`. An operator value of that variable wins over the default, and loses to a named flag. An older CLI ignores it.
- A run that starts inside a Claude Code or OpenCode turn of an outer run ignores the limit of that outer run. An operator value passes through both runs, with one exception.
  - In a nested run, a `CLAUDE_CODE_AUTO_COMPACT_WINDOW` equal to the value that the outer run set counts as the value of the outer run. Name the flag on the nested run to set a limit.
- Codex gets `-c model_auto_compact_token_limit=<n>`, which replaces the value of the Codex config.
- OpenCode loads one runtime plugin that lowers the `limit.input` of a model to the limit. The plugin never raises a value, and a model with no known window keeps its state.
- The OpenCode limit covers each model whose final window comes from the catalog, or from the value that the plugin transforms see. It does not cover a value that OpenCode applies from the operator config after those transforms.
  - An explicit `limit.input` stays, also against a named flag.
  - In OpenCode 2.0.4 and 2.5.1, an alias is not covered when its config raises a window from a base at or below the limit. An alias is a model with a `modelID` or a legacy `id` of a catalog model.
  - In OpenCode 2.0.0 to 2.0.3, a config-only model is not covered. A window that the config raises from at or below the limit is not covered either.
- An inline `OPENCODE_CONFIG_CONTENT` that does not parse as an object, or whose `plugins` is not a list, passes unchanged. That turn has no limit, and the run warns.
- A limit plugin file that cannot be written does not stop the turn. That turn has no limit, and the run warns.
- The limit has no effect when the operator turned automatic compaction off in the CLI. For OpenCode, that is `compaction.auto: false`. For Claude Code, that is `autoCompactEnabled: false`, `DISABLE_AUTO_COMPACT`, or `DISABLE_COMPACT`. No such switch is known for Codex.
- Copilot CLI, Antigravity, and Muse Code are not covered. A headless run and a batch warn once at the start. A `role` run warns once, at the first call that reaches a state with a role on one of these CLIs.
- `--continue-from`, `batch resume`, and later `role` calls keep the stored value and its named mark. A flag named on `--continue-from` replaces it. A record from an earlier version takes the default.

`--session-prompt-bytes <n>` is an optional init field for the headless command and `role` init. The value is a positive integer. The bound covers a role session's summed `promptBytes`. Before a turn raises the sum above n, the runtime starts a fresh session with the init task and a checkpoint.

A fresh session starts a new sum, and so do a model or CLI change and a provider-safety switch. A replaced conversation holds only the prompts that reached the new conversation. The transcript role record, the role state, and the [session record](session-resume.md#session-resume-after-a-failed-turn) can store `sessionPromptBytes`, so a `--continue-from` run and a later `role dispatch` can keep the sum. `--continue-from` keeps the stored value and refuses another value.

The sum counts only a prompt that reached the agent adapter. [ADR 0425](https://github.com/andromarces/agent-loops/blob/main/adr/0425-refuse-an-opencode-resume-whose-stored-rules-allow-a-denied-action.md) decision 8 states when a turn counts no prompt. A session that the bound starts, and that counts no prompt, is dropped: the earlier session and its sum stay.

```json
{
  "task": "...",
  "cwd": "...",
  "options": { "maxSteps": 20, "timeout": 3600, "requireAccept": true },
  "roles": {
    "orchestrator": { "kind": "codex", "model": null, "effort": null, "sessionId": "..." },
    "worker": { "kind": "claude", "model": "...", "effort": "...", "sessionId": "..." },
    "reviewer": { "kind": "agy", "model": null, "effort": null, "sessionId": "..." }
  },
  "events": [
    { "type": "invocation", "at": "...", "stepsUsed": 0, "role": "orchestrator", "status": "ok", "usage": { ... } },
    { "type": "action", "at": "...", "stepsUsed": 0, "action": { ... } },
    { "type": "invocation", "at": "...", "stepsUsed": 1, "role": "worker", "status": "ok", "usage": { ... } },
    { "type": "result", "at": "...", "stepsUsed": 1, "role": "worker", "result": { ... } },
    { "type": "invocation", "at": "...", "stepsUsed": 1, "role": "orchestrator", "status": "ok", "usage": { ... } },
    { "type": "action", "at": "...", "stepsUsed": 1, "action": { "action": "finish", "summary": { ... } } },
    { "type": "refusal", "at": "...", "stepsUsed": 1, "reason": "no reviewer accept with a non-empty checks value on the latest changed state after a worker turn" },
    { "type": "invocation", "at": "...", "stepsUsed": 2, "role": "reviewer", "status": "ok", "usage": { ... } },
    { "type": "result", "at": "...", "stepsUsed": 2, "role": "reviewer", "result": { ... } },
    { "type": "invocation", "at": "...", "stepsUsed": 2, "role": "orchestrator", "status": "ok", "usage": { ... } },
    { "type": "action", "at": "...", "stepsUsed": 2, "action": { "action": "finish", "summary": { ... } } }
  ],
  "exitCode": 0,
  "error": null
}
```

A headless run also emits an `inherited-tmpdir` event with `fatal: true` for a fatal error. The transcript keeps that event.

A headless run emits a `package-store` event with `fatal: true` for a fatal error.

A headless run that ends on a fatal error prints the test-command result in its error report on stderr and records it as a `test-run` event in a transcript.

## Exit codes

| Code | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0    | Orchestrator returned `finish` with a valid summary and no `unresolvedCompare` marker.                                                                                                                                                                                                                                                                                                                                                                          |
| 1    | Orchestrator returned `abort`, a `finish` refused with no child turn since the last refusal, or refused with no step budget left (a `--pr` declaration with no matching gate refuses every `finish`), a `--mode review-only` run that refused a `run_worker` action, a usage error, orchestrator CLI failure or timeout, mutation detected, or controller error. A child timeout is not fatal: the orchestrator receives it as an error result and can recover. |
| 2    | Step limit reached (`--max-steps`) with work remaining. `--continue-from` continues that run.                                                                                                                                                                                                                                                                                                                                                                   |
| 4    | Orchestrator returned a `finish` that set `unresolvedCompare: true`. The run is a recorded finish, not a failure: the summary is printed as for exit 0 and the transcript holds no error. The code is what tells an exit-code-only consumer that the PR-head compare was never verified. A consumer that treats any nonzero code as failure must special-case 4, and so must a consumer that reads the transcript `exitCode`.                                   |
| 130  | Interrupted by `Ctrl+C` (active children killed), or on Windows by Ctrl+Break or a console close.                                                                                                                                                                                                                                                                                                                                                               |

A main work tree stop ends the run on exit 1. Cancellation can end the run first on exit 130 (ADR 0405).
