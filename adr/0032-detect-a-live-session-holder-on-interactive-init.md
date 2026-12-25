# 0032. Detect a live session holder on interactive init, keep the headless gap

## Status

accepted

Partially supersedes [ADR 0031: Refuse --continue-from and --resume-interrupted while a live process holds a Claude session](0031-refuse-continue-from-and-resume-interrupted-while-a-live-process-holds-a-claude-session.md): the match rule of its decision 1, a process that names the id anywhere in its command line, is replaced by the session-flag rule of decision 2 below. That rule also applies to the `--resume-interrupted` check of ADR 0031 decision 5, because both paths call one shared function. The other decisions of ADR 0031 hold. ADR 0031 is `partially-superseded`; its other decisions remain in force. ADR 0029 is already superseded as a whole by ADR 0031.

## Date

2026-10-10

## Context

ADR 0031 refuses `--continue-from` and `--resume-interrupted` when a live process names the session id of a Claude role in its command line. It lists two cases it does not find: a fresh run in the same work tree, which holds no earlier id, and a holder that does not carry the id in its command line. Issue #673 asks how a fresh run can find a live child of an earlier run in the same work tree. The orphan is the `claude` child of a hard-killed runtime (ADR 0027, issue #627, observed on macOS).

Records that exist in the code now, read from the source:

- **Interactive `agent-loop role dispatch`.** The per-work-tree state directory is `<runs root>/<cwdHash(cwd)>` (`statePaths`, `src/lib/runstate.mjs`). Its `state.json` holds `roles.<role>.kind` and `roles.<role>.sessionId`. `onSessionAssigned` in `dispatchLocked` (`src/role/dispatch.mjs`) writes the pre-assigned id to `state.json` before the CLI starts, so a hard kill leaves it. `init` over a terminal state (`halted`, `finished`, `aborted`) renames it to `state.<timestamp>.json` in the same directory (`archiveState`) and keeps it. `init` over a non-terminal state is refused. A killed turn leaves `dispatched`, so the operator runs `abort` first, which makes the state terminal.
- **Headless `agent-loop`.** `src/cli.mjs` reads and writes no run state. A Claude first turn writes its pre-assigned id only into the `--transcript` file, or into a session record outside the work tree when that transcript is inside it (ADR 0027). Both bind to the `--transcript` path. A run with no `--transcript` saves no id before the turn. A fresh run does not name the `--transcript` of an earlier run.

A working directory match was also examined. Probed on Windows 11 Pro 10.0.26220, PowerShell 7.6.6, Claude Code 2.1.296, Node v26.8.1: `Win32_Process` has no working-directory property, and no `claude` command line holds the work tree path, because the runtime passes the work tree through the `cwd` option of `exec`, not through an argument (`src/agents/claude.mjs`).

## Decision

1. A fresh `role dispatch` init, before it archives or writes any state, reads the Claude role sessions of the current and the archived state files in the work tree state directory (`readClaudeSessions`). It then runs the process-table check of ADR 0031 on those ids (`refuseHeldIds` in `src/lib/command-line.mjs`, the shared core of `refuseHeldSessions`). A live process other than the runtime that holds one of the ids refuses the init with exit 1, and the error names the role, the id, and the pid. Nothing is archived or written, and no child starts. An unreadable process table warns and lets the init continue, and a cancel ends the init with exit 130, both as in ADR 0031 decisions 4 and 6.
2. A process holds an id when its command line passes the id through a session flag: an argument `--session-id`, `--resume`, or `-r` immediately followed by an argument equal to the id, or one argument `--session-id=<id>`, `--resume=<id>`, or `-r=<id>`, with quotes stripped and without case. The maintainer chose this rule after six rejected designs that traded false refusals against missed holders. The adapter passes the id only through `--resume <id>` or `--session-id <id>`, as two arguments (`src/agents/claude.mjs`, the one spawn form), so every holder that it starts carries the flag. Probed on this host with Claude Code 2.1.296: a child that the adapter starts as `claude -p --session-id <id>` or `claude -p --resume <id>` shows in the process table with that flag and id. Rejected rules: a substring match refused a run for a log path or a longer token that held the id. A match on the value of a flag alone missed a quoted flag such as `"--resume" <id>`. A match under either Windows parser refused an unrelated process that carries the id inside a larger argument, because `CommandLineToArgvW` splits a separate id out of it. A Claude-process test by executable or entry script, with a bare-id match, missed a POSIX npm script path that holds a space and a hyphen field, and refused an unrelated program with a data argument named `claude`. **The bare-id refusal of ADR 0031, which counted a process that carried the id as any argument, is narrowed by maintainer decision to the session flag.** The program is not examined, and a bare id argument does not count. **Windows parser:** the native `claude.exe` reads its command line with the argument parser of the C runtime, the parser that gives `process.argv` in Node. Probe: `claude.exe --output-format "b""c" d` reports the argument `b"c`, `"b""" c` reports `b"`, and `"b c"" d` reports `b c" d`. These are the tokens of the C runtime parser and not of `CommandLineToArgvW`. `splitWindowsArguments` therefore implements the C runtime rules only: space and tab separate arguments outside quotes, a quote toggles the quoted section and is dropped, `2n` backslashes before a quote give `n` backslashes, `2n+1` give `n` backslashes and a literal quote, and a doubled quote inside a quoted section gives a literal quote and keeps the section open. The expected tokens of 41 command lines are taken from that parser on the host (Windows 11 Pro 10.0.26220, Node v26.8.1) and sit in `tests/lib/command-line.test.mjs`. The two parsers differ for 8 of those lines, all for a doubled quote inside a quoted section. The `CommandLineToArgvW` side of that comparison was called through PowerShell 7.6.6 on the same host. **POSIX:** `ps -eo pid=,command=` joins the arguments with single spaces and keeps no quoting, so the text is split on white space only. A UUID holds no white space, so the id of a holder is one field. A shell-style split was rejected because a literal quote or apostrophe inside an earlier argument could swallow a later id and hide a real holder. The check uses the kind recorded in the earlier state, not the kind of the new run. Only a Claude role whose id is a canonical UUID is checked. A work tree with no such id reads no process table.
3. The check is by the recorded id. It adds no working-directory match, no identification of the program, and no match on a holder that omits a session flag.
4. The headless fresh run adds no detection. No record keyed by the work tree exists on that path. A record for it needs a new store, a write before each Claude turn, and a stale-entry rule, which this decision does not add. Reopen it when headless runs gain per-work-tree state, when Claude Code puts the working directory in the command line of a headless child, or when Windows and POSIX both expose a process working directory through one call that needs no native code.
5. The runtime does not wait for the holder and does not end it (ADR 0031 decision 7).

## Consequences

- An init after an `abort` of a hard-killed `role dispatch` run ends with exit 1 and a named holder while the orphan lives, whether its state is the current file or an archive.
- Any process that passes the id through a session flag refuses the init, as in ADR 0031, whatever the program. The error names the pid. A process that carries the id as a bare argument, inside a path, or inside a longer token does not refuse. Accepted limits: a holder that does not carry a session flag is not found, for example one that reads the id from a file or from the environment. The flag `-r` is common, so an unrelated program that carries the id after it refuses the init and the run, for example `grep -r <id> logs/`, `rm -r <id>`, or `cp -r <id> dest`. The error names the pid, so the operator can see that the process is unrelated. On POSIX, `ps` keeps no argument boundaries, so a flag and an id that sit as separate words inside one argument that holds spaces, for example a prompt text, count as a holder. The init is refused on the safe side. The Windows program name is parsed with the argument rules, which differs from the runtime only for a program path that ends in a backslash before its closing quote. The Windows rules assume the C runtime parser, which is verified for `claude.exe` 2.1.296 on one host. A Claude CLI build that reads its command line another way can differ for a doubled quote inside a quoted section.
- The cost is one process-table read per init in a work tree with an earlier Claude session, and a read of every state file of the work tree. Archives are not pruned, so the read grows with the number of earlier runs.
- The headless fresh run and a holder without a session flag stay unfound. An orphan of a headless run can still write to the tree.
- The `--resume-interrupted` check of ADR 0031 decision 5 and the `--continue-from` check use the same `heldSessionIds` through `refuseHeldSessions`, so the session-flag rule narrows both. An orphan that carries no session flag is not found on either path.
- The check and the init are not atomic. A holder that starts between them is not found.
- Verified on Windows 11 Pro 10.0.26220, Node v26.8.1, Claude Code 2.1.296, through the real process table.
  - A live `claude -p --session-id <id>` and a live `claude -p --resume <id>`, started as the adapter starts them, are found by their pid.
  - Nothing is found after the first exits.
  - A live `node` child whose arguments are `-- "a "" <id>"` is not found. That is the shape that `CommandLineToArgvW` splits.
  - A child with `claude <id>` is not found.
  - A child with `--resume --verbose <id>` is not found.
  - A `claude -p` child with stdin left open exits after about 3 seconds in this probe, so the read must run sooner.
  - Tests cover the refusal, the archived-state case, the no-holder case, the unrelated-program case, the bare-id case, and the match rules, with an injected process table.
  - `tests/cli.continue-from.test.mjs` starts a holder that passes `--resume <id>`.
- Verified on macOS 27.2 (Darwin 27.2.0, arm64), Node v26.11.1, Claude Code 2.1.296, through the real `ps` table, with a real orphan (issue #697, probe on 2026-10-10). The work tree was a throwaway Git repository under the system temporary directory. `AGENT_LOOP_RUNS_ROOT` named a directory beside it.
  1. A worker turn of `role dispatch` on `claude` ran one long `Bash` call, `node -e "setTimeout(()=>{},600000)"`.
  2. A `SIGKILL` to the dispatch pid only left the `claude -p --session-id <id> --output-format json --verbose` child alive, with parent pid 1.
  3. `role abort` exited 0 with `{"status":"ok","lifecycle":"aborted"}`.
  4. A fresh `role dispatch` init in the same work tree exited 1 with `init: the worker session <id> is held by process <pid>, a leftover of an earlier run. End that process, or wait for it to finish, and run again.` The id and the pid were those of the orphan.
  5. After the refusal, the state directory held only `state.json`, and `session-runs` held only the first parent session. The init archived and wrote nothing.
  6. The `ps` read ended in 20 ms with exit 0.
  7. The probe ended the orphan tree by exact pid.
- Windows record with a real forced end (issue #697, item of the Windows checklist of issue #709, probe on 2026-12-25 UTC). Host: Windows 11 Pro Insider Preview 10.0.26320.10270, Node v27.0.0-alpha.0.5.0, Claude Code 2.1.358, Git 2.56.1.windows.1, commit `fb722f48`. The work tree was a disposable Git repository under the temporary directory, `AGENT_LOOP_RUNS_ROOT` named a directory beside it, and every role used `haiku`. The driver removed the `CLAUDE*` variables of its own session from the probe environment.
  1. A worker turn of `role dispatch` on `claude` ran one long `Bash` call, `node -e "setTimeout(()=>{},150000)"`. The process table listed the `claude -p --session-id <id>` child.
  2. `taskkill /F /PID <pid>` on the dispatch process only, without `/T`, exited 0. The dispatch process exited 1.
  3. The first read after that end found no `claude` process with the id, and the recorded `claude` pid was not live. Three `bash.exe`, one `node.exe` (the delay), and one `conhost.exe` of the listed tree were live. The record of these reads was logged 10.5 s after the logged `taskkill` result. The exit mechanism of the child is not established.
  4. `role abort` exited 0 with `{"status":"ok","lifecycle":"aborted"}`.
  5. A fresh `role dispatch` init in the same work tree exited 0 while those five processes ran. It archived the aborted state and ran a worker turn under a new session id. Those processes pass no id through a session flag, so the check of decision 2 does not find them.
  6. The probe ended the five processes by exact pid.
  - No `claude` orphan was found, so the init refusal against a real orphan is not verified on Windows.
  - Supplementary sample with a holder that the probe started, not an orphan. A second run had a force-ended dispatch, a resumed turn, and `role abort`. The probe then started `claude -p --resume <id>` on the recorded worker id. A fresh init exited 1 with `init: the worker session <id> is held by process <pid>, a leftover of an earlier run. End that process, or wait for it to finish, and run again.`, with the pid of that holder. The state directory kept only `state.json`, and the lifecycle stayed `aborted`. The holder had the same pid and creation time before and after the call. Control: after the holder ended, the same init exited 0 and archived the state.
- Live SIGINT during the init process-table read on macOS, 2026-11-02 (decision 1). Host: macOS 27.2 (Darwin 27.2.0, arm64), build 26B123, Node v27.0.0-alpha.0.0.0, agent-loop source `7274986`. The record holds `sw_vers -productVersion` 27.2, the build, the source revision, and the shell identity. It holds the environment fields `AGENT_LOOP_TEST_SLOT_HELD`, `AGENT_LOOP_RUNS_ROOT`, `AGENT_LOOP_SESSION_RECORDS_ROOT`, `AGENT_LOOP_TEST_SLOTS_ROOT`, `TMPDIR`, and `PATH_prefix`. A logging `ps` shim on `PATH` slept 6 s and wrote its pid, parent pid, start time, and arguments to a file. The probe waited for the shim line with `-eo pid=,command=`, the holder read, then sent one SIGINT to the dispatch pid.
  - The disposable repository held an aborted state with the earlier Claude session id `c0d06c61-d46d-4108-9e46-da71ba4ed809`, so the init read the table.
  - The dispatch pid was 54529, and the shim pid 54546 was alive at the signal time `2026-11-01T21:15:59.794Z`.
  - The dispatch exited 130 with the stdout envelope `{"status":"error","error":"Interrupted by SIGINT"}`. The stderr held only `[agent-loop] info: ps started`.
  - The lifecycle stayed `aborted`, the state directory held only `state.json` after the exit, and the state file kept its SHA-256.
  - The observed descendants were pids 54546 and 54548. Each had `alive: false` at a fresh check 300 ms after the exit.
  - Mutant: a source copy with the `isCanceled` branch of `errorResult` removed exited 1 with `process table read was canceled`. The check failed as required.
- Not verified:
  - A real `claude` orphan of a hard-killed `role dispatch` on Linux. On Windows, no `claude` process was found after the forced end of the dispatch process (Windows record above), so the init did not run against a real orphan.
  - The npm package layout of Claude Code.
  - A Linux process table.
  - The Windows bound of the read.
  - `/proc/<pid>/cwd` on Linux.
  - `lsof -d cwd` on macOS.

  The decision does not depend on the last two.

## Alternatives

1. **Match the working directory of each process**: rejected. No Windows field exists, and the POSIX tools are not verified and differ between macOS and Linux.
2. **A new registry of session ids per work tree for both paths**: rejected for now. The interactive path already holds the ids in its run state, so a registry there duplicates it. The headless path would need the store, the write, and the stale rule described in decision 4.
3. **Read only the current state file**: rejected. `init` archives a terminal state first, so a second init after the kill would not see the earlier id.
4. **Refuse a fresh run when any headless `claude` process runs on the host**: rejected. A run in another work tree would block it, and the refusal could not name the work tree.
5. **End the orphan found by the match**: rejected by ADR 0017 item 4 and ADR 0031 decision 7.

## Authors

Andro Marces

## Links

- [Issue #673](https://github.com/andromarces/agent-loops/issues/673)
- [Issue #647](https://github.com/andromarces/agent-loops/issues/647)
- [Issue #709: Verification checklist: Windows](https://github.com/andromarces/agent-loops/issues/709)
- [PR #680: Refuse role init while a live process holds an earlier Claude session](https://github.com/andromarces/agent-loops/pull/680)
- [ADR 0031: Refuse --continue-from and --resume-interrupted while a live process holds a Claude session](0031-refuse-continue-from-and-resume-interrupted-while-a-live-process-holds-a-claude-session.md)
- [ADR 0027: Save the session id of an in-tree transcript outside the work tree](0027-save-the-session-id-of-an-in-tree-transcript-outside-the-work-tree.md)
- [ADR 0020: Remove orphan claim files with a writer liveness check](0020-remove-orphan-claim-files-with-a-writer-liveness-check.md)
- Implementation:
  - Source: `readClaudeSessions` in `src/lib/runstate.mjs`
  - Source: `refuseHeldIds` in `src/lib/command-line.mjs`
  - Source: `heldSessionIds` in `src/lib/command-line.mjs`
  - Source: The call in `dispatchLocked` in `src/role/dispatch.mjs`
  - Test: `tests/role/index.init.test.mjs`
  - Test: `tests/lib/continuation.test.mjs`
  - Test: `tests/lib/command-line.test.mjs`
- [Pull request #2554: Record the Windows orphan and held-session probes](https://github.com/andromarces/agent-loops/pull/2554)
- [ADR Index](README.md)
