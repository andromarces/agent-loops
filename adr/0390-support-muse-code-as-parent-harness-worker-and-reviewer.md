# 0390. Support Muse Code as a parent harness, worker, and reviewer

## Status

accepted

Partially supersedes [ADR 0002: Harness-neutral orchestrator instructions with thin entry points](0002-harness-neutral-orchestrator-instructions.md): the Context list of supported harnesses and the Consequences list of harness entry points gain Muse Code. Every other decision and consequence stays in force.

Partially supersedes [ADR 0005: User-scope harness integrations only](0005-user-scope-integrations.md): the Context list of supported harnesses and the Consequences list of harness paths gain Muse Code. Every other decision and consequence stays in force.

Partially supersedes [ADR 0038: Run the Codex reviewer with no sandbox by default](0038-run-the-codex-reviewer-with-no-sandbox-by-default.md): decision 8's closed list of the other four adapters extends to every non-Codex adapter, including Muse Code. Every other decision and consequence stays in force.

## Date

2026-12-28

## Context

Muse Code is the `muse` CLI from Meta. On Windows 11, Muse Code 1.5.5 (1.5.5-R11585.1) installs as `muse.cmd`, a batch shim that starts a PowerShell launcher, which starts `muse-bin-1.5.5-R11585.1.exe`. The process name carries the version, so the exact-name harness lookup cannot match it. Muse discovers a skill in `<config home>/muse/skills` and in the shared `~/.agents/skills`; the skill in the Muse directory wins over the shared copy. It reads a `PreToolUse` hook from the `hooks` member of `<config home>/muse/settings.json`. The config home is `XDG_CONFIG_HOME` when it is usable, else `~/.config`.

The parent harness and adapter probes in issue #2713 are the observed facts for Muse Code 1.5.5 on Windows, except where this ADR records a later probe. macOS and Linux were not probed. The live probes in the implementation turn added these results:

- `muse exec --list-models` exited 0 with one model id per line on stdout (`muse-wonder-1.0`, `muse-ember-1.1`, `muse-ember-1.0`, `muse-spark-1.3`, `muse-spark-1.2`) and empty stderr. With an empty isolated config home it exited 1 with empty stdout and one stderr line naming missing Meta credentials and the isolated `auth.json` path.
- A resume with an unknown `--session-id` exited 0 and completed the turn in a session with that id. No missing-session error was observed.
- A resumed session with `--permission-profile :unrestricted --disable-write` exited 0 and the model reported that `write_file` was not among its tools; `write_file` and `edit_file` were absent.
- A live tool inventory from a Muse session with model `muse-ember-1.1` listed `muse.workflow`, `muse.read_file`, `muse.search`, `muse.write_file`, `muse.edit_file`, `muse.read_memory`, `muse.add_memory`, `muse.edit_memory`, `muse.work_stop`, `muse.work_list`, `muse.web_fetch`, `muse.web_search`, `muse.powershell`, `muse.powershell_input`, `muse.monitor`, `muse.nothing_to_do`, `muse.cron_create`, `muse.cron_delete`, `muse.cron_list`, `muse.get_goal`, `muse.create_goal`, `muse.update_goal`, `muse.report_progress`, `muse.image_generation`, `muse.video_generation`, `muse.read_skill`, `muse.work_status`, `muse.snooze_reminder`, and `muse.write_todos`. Hook input reports the two workspace file-edit tools as `write_file` and `edit_file`, without the `muse.` prefix.
- A live hook probe received only the names `COMSPEC`, `HOME`, `MUSE_SESSION_ID`, `MUSE_THREAD_ID`, `NO_PROXY`, `PATH`, `PATHEXT`, `PROMPT`, `SHELL`, `SYSTEMROOT`, `TEMP`, `TERM`, `TMP`, `TMPDIR`, `TRACEPARENT`, and `WINDIR`. `AGENT_LOOP_RUNS_ROOT` was absent. Hook stdin carried `session_id`, `tool_name`, `tool_input`, `tool_use_id`, `turn_id`, `cwd`, `model`, and other fields.
- A hook command path with double quotes did not run on Windows. The command reaches `cmd.exe /C` wrapped in quotes, and an inner double quote becomes a literal argument character. A quote-free command ran.
- With a rendered `PreToolUse` entry passed with `-c hooks=...`, an active run under a temporary `AGENT_LOOP_RUNS_ROOT` denied `write_file` and `edit_file`, the reason reached the model, no file changed, and both were allowed after the run became `finished`. A path with a space used the quote-free loader and still denied the tool call.
- A worker first turn and resumed turn through `role dispatch`, and a reviewer first turn and resumed turn through `role dispatch`, completed with exit 0 on model `muse-ember-1.1`. The first turn of each role invoked `muse exec --list-models` before its model turn; the resumed turn did not. The reviewer ran `git diff --stat`, `gh api rate_limit --jq .rate.remaining`, and a Node assertion command, and reported `write_file` absent. A reviewer shell write created an untracked file and halted the run with `Mutation detected during reviewer turn: mutation-probe.txt`.

## Decision

### Parent harness

1. **Registry and detection.** `muse` is in `HARNESS_ORDER` and `HARNESS_META` with label `Muse Code` and command `muse`. `harnessForProcessName` accepts exact `muse` (with an optional executable extension) and `muse-bin-<non-empty version text>`; it rejects another name with the `muse` prefix, such as `muse-helper` or `musescore`. Detection on `PATH` finds `muse` through the existing executable lookup, including `muse.cmd` on Windows.
2. **Skill.** Install writes `<config home>/muse/skills/agent-loop/SKILL.md`. The skill has `disable-model-invocation: true`, the shared harness-check paragraph for `harness-check muse`, the shared session-channel paragraph for `MUSE_SESSION_ID`, and the resolved CLI invocation by absolute path. It leaves the Codex skill at `~/.agents/skills/agent-loop/SKILL.md` unchanged. In Muse, the skill in its own directory wins over the shared copy. The config home is `XDG_CONFIG_HOME` when it is a non-empty absolute path, else `~/.config`.
3. **Guard.** Install merges one entry into the `hooks.PreToolUse` array of `<config home>/muse/settings.json` and preserves every other key and hook. The matcher is `write_file|edit_file`, the two built-in workspace file-edit tools from the live Muse tool inventory: the shell tool is a shell, the memory and todo tools are not workspace file edits, and media generation is not a file-edit tool. The entry reuses `src/hook/parent-guard.mjs`: Muse's hook input has `session_id` and `tool_name`, and the Claude `hookSpecificOutput` deny shape blocked the tools with the reason reaching the model.
4. **Cleared environment and runs root.** The Muse hook environment omits `AGENT_LOOP_RUNS_ROOT`, so the installer renders the runs root resolved at install time as the first argument of `parent-guard.mjs`, which sets `AGENT_LOOP_RUNS_ROOT` before the guard reads session entries. A default install with the variable unset embeds the same default root the CLI resolves, `<os tmpdir>/agent-loops/runs`. A user who sets or changes `AGENT_LOOP_RUNS_ROOT` after install gets a guard that finds no run under the new root; running `agent-loop install --harness muse` again renders the new root. The limit is stated in the guard and install pages.
5. **Windows hook command.** On Windows, the rendered Muse hook command carries no double quotes. When both the guard path and runs root hold only letters, digits, and safe path punctuation, it is a plain unquoted `node <guard> <runsRoot>` command. Otherwise it is a quote-free Node loader whose base64 argument holds the guard URL and runs-root assignment. Both forms ran under Muse's `cmd.exe /C` invocation.
6. **Uninstall.** Install records the resolved config-home paths in the manifest. Uninstall removes the skill, the guard entry, and the created directories from the manifest, and restores a changed settings file byte for byte when it is unchanged since install, also when a later process has another `XDG_CONFIG_HOME`.

### Adapter

7. **Kind and capabilities.** The adapter kind is `muse`, registered in `src/agents/index.mjs` with a private turn temporary directory and in `src/lib/agent-kinds.mjs`. Capability values are: `reportsResolvedModel: true` (only a model `run.usage` confirms), `networkedReadOnly: true` (the read-only turn keeps shell network, and the live `gh` read succeeded), `waitsForChecks: true` (the shell is available), and `reportsRefusedModel: true` (a model-list refusal carries `refusedModel` so `role set-model` and a batch fallback can replace it). `--worker-no-shell` and `--worker-no-browser` refuse Muse at init, headless parse, and batch parse because no live probe shows an enforced CLI denial; Muse is not in `noShellAgents` or `noBrowserAgents`. The model pattern is absent for Muse because the live model list is the authority; effort accepts `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, and `ultra`, the values in Muse's `--reasoning-effort` help.
8. **Prompt file and turn shape.** Each turn writes the prompt to `muse-prompt-<uuid>.txt` in the private turn temporary directory outside the work tree and passes `--prompt-file <path>`, not stdin. The file is removed after the turn on success, failure, timeout, and cancel. Every turn passes `--permission-profile :unrestricted`. A worker turn uses that profile alone. A reviewer or other read-only turn adds `--disable-write`, which removes the file-write tools while leaving shell commands available; the mutation check remains the guard against shell writes. `--reviewer-sandbox` stays Codex-only.
9. **Model check.** One shared adapter point, `runMuse`, checks a requested model before the role's first model turn. It runs `muse exec --list-models`, compares the exact requested model id against the non-empty stdout lines, and starts no model turn on refusal. A model absent from the list throws an error with `refusedModel` set to the requested id and a message that names the listed models. A list that cannot be read throws an error with no `refusedModel` and the bounded, redacted Muse reason (at most 500 characters). No requested model means no check. A model that passed is stored per role in `museListedModels`, persists across `role dispatch` processes and `--continue-from` restoration, and is not checked again in the same run; a model set by `role set-model` or a batch fallback is checked before its next turn. The batch model pattern for Muse is removed so a listed model without a `muse-` prefix is never refused or warned about before this check.
10. **Session and output.** A first turn does not pre-assign a session id; a resumed turn passes the stored id with `--session-id`. The session id comes from the JSONL events whose `stream.kind` is `session` and must be one valid id; a resumed turn whose id differs raises the shared resume mismatch error. A failed first turn keeps a reported session id. Muse's JSONL `run.terminal.completed` event supplies the final text at `payload.text`. A turn that fails has bounded, redacted detail from the terminal failed reason or text, else stderr or the error message; an `ExecError` timeout or cancel keeps the shared cause message.
11. **Usage and resolved model.** The last `run.usage` payload becomes `state.usage.mainLoop` and its `models` array becomes `state.usage.models`, a map keyed by model id with the reported token and call fields. `state.resolvedModel` comes only from the model ids in `run.usage.models`: one valid model records that id, and an empty, multiple, or malformed list records `null`. `run.model.configured.model_id` is not a confirmation; the unknown-model probe showed it repeating the unknown name while `run.usage.models` was empty. Muse reports no context size, so `contextTokens` stays null.
12. **Failure classes.** Capacity, connection, quota, missing session, and context-limit Muse outputs were not observed on Muse Code 1.5.5. The adapter therefore adds no `transient`, `quotaExhausted`, `errorKind`, `refusal`, or `sessionMissing` guess for a failed turn; only the model-list refusal sets `refusedModel`. The unknown-session probe exited 0 and created a session under the given id, so no missing-session fallback is claimed.
13. **Launcher and process end.** The adapter starts `muse` through the existing `exec` helper (execa), which resolves and starts the Windows `muse.cmd` shim. The turn passes `windowsTurnEnd` and `turnEnd` so a timeout or cancel ends the launcher tree. The live probe observed the cmd/launcher, PowerShell, and `muse-bin` processes during the turn and none after a timeout or cancel; the turn ended with `ExecError` `timedOut` or `isCanceled` set.

## Consequences

- Muse Code works as an interactive parent harness, a worker, and a reviewer on Windows 11 with Muse Code 1.5.5. It installs its own skill and parent guard under the Muse config directory, detects its versioned process name, and reuses the shared parent-guard decision and deny shape.
- A Muse reviewer has no file-write tool and can run shell reads such as `git diff`, `gh`, and a test command on the normal user account; the mutation check halts a run on a shell write in the work tree, as the live probe observed.
- The runs root in the Muse hook command is an install-time value. Changing `AGENT_LOOP_RUNS_ROOT` after install requires `agent-loop install --harness muse` again.
- A Muse model that is not in the live list is refused before any model turn and names the listed models; an unreadable list refuses without a model-refusal mark. A passed model is checked once per role per run.
- Muse turns report usage and only list-confirmed resolved models; a failure without an observed Muse class stays an ordinary bounded error. A context-limit or missing-session rerun is not claimed for Muse.

## Limits and unverified

- macOS and Linux were not probed: process names, sandbox and permission behavior, shell variables, and path handling there are unverified.
- An interactive `/agent-loop` typed in Muse with the installed skill at the Muse path was not probed; a headless `/agent-loop` prompt did not load the skill.
- The hook entry loaded from the real `settings.json` was not probed; live guard probes passed the rendered entry with `-c hooks=...`. Installing into the real user config is covered by installer tests with an isolated home and `XDG_CONFIG_HOME`.
- Capacity, connection, quota, missing-session, and context-limit Muse failure outputs were not observed, so the adapter adds no class for them.
- A full test suite inside a Muse reviewer turn is checked separately on the pull request head and recorded in issue #710; this ADR states no result for it before that check.

## Alternatives

1. **Write a separate Muse guard script.** Not taken. Muse's input has the Claude `session_id` and `tool_name` fields and its output accepts the Claude `hookSpecificOutput` deny shape, so the shared `src/hook/parent-guard.mjs` runs unchanged once the runs root is passed to it.
2. **Find the runs root from the CLI at hook time.** Not taken. Muse clears the hook environment and passes no variable that names the root. The installer passes the root resolved at install time instead, and the guard and install pages state the reinstall fix when the variable changes.
3. **Use quoted paths in the Windows hook command.** Not taken. A quoted command did not run under Muse's `cmd.exe /C` invocation in the live probe; the quote-free command and loader run.
4. **Compare Muse models with a name pattern.** Not taken. The live model list is the authority; a listed model without a `muse-` prefix must not be refused before the list check.
5. **Classify Muse failures from guesses.** Not taken. No live probe observed a capacity, connection, quota, missing-session, or context-limit Muse reply, so only the observed model-list refusal sets a class.

## Authors

Andro Marces

## Links

- [Pull request #2735](https://github.com/andromarces/agent-loops/pull/2735)
- [Issue #2713: Support Muse Code (muse CLI) as a parent harness, worker, and reviewer](https://github.com/andromarces/agent-loops/issues/2713)
- [ADR 0002: Harness-neutral orchestrator instructions with thin entry points](0002-harness-neutral-orchestrator-instructions.md) (partially superseded)
- [ADR 0005: User-scope harness integrations only](0005-user-scope-integrations.md) (partially superseded)
- [ADR 0038: Run the Codex reviewer with no sandbox by default](0038-run-the-codex-reviewer-with-no-sandbox-by-default.md) (partially superseded)
- [ADR Index](README.md)
