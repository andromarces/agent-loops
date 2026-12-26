# 0345. Skip a pending transcript rename after the forced write

## Status

accepted

## Supersedes

This ADR partially supersedes [ADR 0339: End the Windows test command tree on Ctrl+Break and console close](0339-end-the-windows-test-command-tree-on-ctrl-break-and-console-close.md).

- Replaced: the known limit that an asynchronous transcript write can finish its rename after the forced write of the headless transcript, which leaves the earlier content.
- In force: decisions 1 to 7, the rest of the consequences, the alternatives, the dated probe records, and the partial supersession of ADR 0028.

## Date

2026-12-26

## Context

A second SIGINT, a Ctrl+Break, and a console close write the headless transcript synchronously ([ADR 0033](0033-cancel-a-run-on-sigint-and-escalate-on-a-second-sigint.md), ADR 0339). A rename that the OS holds cannot be stopped from JavaScript, so an earlier asynchronous write can replace the forced content. No run has shown the loss.

## Decision

1. The transcript writer owns the coordination. The forced write sets a flag before it writes.
2. An asynchronous transcript write keeps its asynchronous temp-file write. Before each rename attempt, the first and each retry, it checks the flag and renames synchronously in the same tick. One thread runs both, so the rename is complete before the forced write or never starts.
3. A skipped write removes its temp file on a best-effort basis. A skip is not a write failure, with or without `strict`, and it changes no session record.
4. The retry codes, the retry delays, and the symlink resolution stay. The forced write stays synchronous, with no wait and no retry.
5. Every other caller of `writeFileAtomic` keeps the asynchronous rename.

The session records of ADR 0033, decision 8, need no change. A record counts only when its digest equals the digest of the transcript bytes ([ADR 0027](0027-save-the-session-id-of-an-in-tree-transcript-outside-the-work-tree.md)). A record binds to the digest of an earlier transcript, which the forced content does not match.

## Consequences

- No asynchronous write of the same writer replaces the forced content.
- known-limit: the runtime exits in the same tick as the forced write, so the temp file of a pending write can stay beside the transcript.
- known-limit: the removal of a skipped write's temp file is best effort, so a failed removal leaves the file.
- A forced write that fails leaves the earlier content, and a pending write is skipped all the same.
- known-limit: while a transcript rename stalls in the OS, the event loop is blocked. The handling of a SIGINT, a Ctrl+Break, or a console close, with its kill pass, and the 5 s fallback exit of [ADR 0036](0036-bound-every-snapshot-path-read-and-end-the-evidence-snapshot-on-a-second-cancel.md) wait until that rename returns. On a console close, Windows can end the runtime first. For a stalled rename only, this qualifies decision 4 of ADR 0339 (the forced steps run at once) and the fallback of ADR 0036, decision 4. ADR 0033, decision 7, already accepts an unbounded stall of the forced write.
- Runs that share one transcript path still have no write coordination.

## Windows probe of a pending write (2026-12-26)

UTC date. Item "Forced transcript write against a pending write (live)" of [issue #709](https://github.com/andromarces/agent-loops/issues/709). Windows 11 Pro Insider Preview 10.0.26320.10270, Node v27.0.0-alpha.0.5.0, Git 2.56.1.windows.2, Python 3.14.3 (probe driver), product commit 2ed5176d.

Method:

- The headless command, `node src/cli.mjs --mode work-first --transcript <dir>/t.json`, ran with a scripted stand-in for the `claude` CLI and a transcript outside the work tree. Each run had its own `conhost.exe` window. In each run that saved the console process list, the list before the first event held only the CLI, the launcher, and the driver.
- To hold a write pending, the driver opened the transcript with read and write sharing and no delete sharing, so a rename over it fails with a sharing conflict. Not earlier than 250 ms after the creation of the temp file of the write, it released the handle and sent the event.
- While each attempt fails with a retry code, the retry delays add to 385 ms, so the last attempt is not earlier than that. The open handle, the times, the retained temp file, and the log of the forced exit support a retry that is pending at the event.
- A run is valid when the events under test were sent less than 385 ms after the temp file was created and that temp file stayed beside the transcript. A retained temp file shows only that it was never renamed onto the transcript. A failed attempt can leave it.
- Final write: a first Ctrl+C or Ctrl+Break started the cancel, the handle held the final write, which holds `exitCode` 130, and the second event was sent in the window. For the close case, the first event was Ctrl+C.
- Worker session write: the handle held the write of the worker session id, which holds `exitCode` 1, and both Ctrl+C events, both Ctrl+Break events, or one close were sent in the window.
- Watch: one run of each table row and 3 no-pending controls for each event also had a `ReadDirectoryChangesW` watch on the transcript directory, from before the first event to after the last read, with no overflow or error. A create and a rename made by the driver proved the watch. These runs read the console process list again before each event under test.

| Event under test  | Pending write        | Valid runs | With watch | Sent after temp creation | Leftover temp `exitCode` |
| ----------------- | -------------------- | ---------- | ---------- | ------------------------ | ------------------------ |
| second Ctrl+C     | final write          | 4          | 1          | 251 to 291 ms            | 130                      |
| second Ctrl+Break | final write          | 4          | 1          | 251 to 260 ms            | 130                      |
| console close     | final write          | 6          | 1          | 251 to 261 ms            | 130                      |
| two Ctrl+C        | worker session write | 4          | 1          | 251 to 275 ms            | 1                        |
| two Ctrl+Break    | worker session write | 4          | 1          | 255 to 308 ms            | 1                        |
| console close     | worker session write | 4          | 1          | 250 to 251 ms            | 1                        |

Result: every valid run in the table exited 130, and its transcript parsed and held `exitCode` 130 and the error `Interrupted by SIGINT`. Each logged the forced steps, `second SIGINT`, `SIGBREAK`, or `SIGHUP`. One `t.json.<pid>.1.tmp` file stayed beside the transcript. It held the content of the pending write, not the earlier transcript.

In each watched pending run, the watch shows the creation of `.1.tmp` before the event under test and no rename of it, then the creation of `.2.tmp` after the last event and its rename onto the transcript. The watch does not show a failed rename attempt. With a pending worker session write, the transcript also shows that the pending `exitCode` 1 content did not replace the forced content.

Controls:

- No pending write, watched, 3 runs for each event: two Ctrl+C or two Ctrl+Break, sent 16 to 37 ms apart, or one close, during a hanging turn. The watch shows no temp file created from its start to the last event, and after it one temp file, `.1.tmp`, renamed onto the transcript. Each exited 130 with `exitCode` 130 and the error. In 4 of these runs, the console list before the second event also held `taskkill.exe`, which the driver identified as a child of a probe process.
- No hold and no watch, 3 runs for each event, the double events 15.7 to 53.7 ms apart: each exited 130 with `exitCode` 130 and the error, and left no `.tmp` file. These runs show that no hold was set, not that no write was pending.
- Pending final write and no second event, 2 runs: the driver ended the CLI with `TerminateProcess`, exit code 1. The transcript kept the earlier content with `exitCode` 1, and the temp file holding `exitCode` 130 stayed.
- Handle held through the forced write, 1 run: the run logged `second SIGINT: the final write failed: EPERM`, exited 130, and left the transcript unchanged.

Attempts with no result:

- One second Ctrl+C run: a reported stopped attempt with no saved outcome.
- One close run missed: the driver saw no temp file within its 3 s wait after the first Ctrl+C, so it sent no close. The CLI logged a failed transcript write with `EPERM` and exited 130, and the transcript held `exitCode` 1.
- Three worker session close runs stopped: the driver saw no temp file and sent no event, and the CLI did not exit within 30 s. The driver ended the processes.
- Two two-Ctrl+Break runs with a pending worker session write missed: the process exited 130, the transcript held 130 and `Interrupted by SIGINT`, and no temp file was left. The pending state is not determined.
- Four no-pending runs stopped, one two-Ctrl+C and three two-Ctrl+Break: before the second event, the console list held a process the driver did not know, so it sent no second event.

Limits: no real agent CLI ran. The probe holds no rename inside the OS, so it does not show the loss that decision 2 prevents.

## Alternatives

1. **Check the flag, then rename asynchronously.** Rejected. The OS can hold a rename that started before the forced write.
2. **The forced write waits for the pending write.** Rejected. A console close leaves a few seconds, and the forced write adds no wait.
3. **A second rename or a re-read after the forced write.** Rejected. The exit follows in the same tick.
4. **Coordination inside every atomic write.** Rejected. Only the transcript has a forced writer of the same file.

## Authors

Andro Marces

## Links

- [Issue #2618: Keep the cancel result when an earlier transcript write finishes late](https://github.com/andromarces/agent-loops/issues/2618)
- [Issue #2588: End the test command tree on Ctrl+Break and console close on Windows](https://github.com/andromarces/agent-loops/issues/2588)
- [Pull request #2608](https://github.com/andromarces/agent-loops/pull/2608)
- [Pull request #2624](https://github.com/andromarces/agent-loops/pull/2624)
- [Pull request #2656: Record Windows live checks](https://github.com/andromarces/agent-loops/pull/2656)
- [Issue #709: Verification checklist: Windows](https://github.com/andromarces/agent-loops/issues/709)
- [ADR 0027: Save the session id of an in-tree transcript outside the work tree](0027-save-the-session-id-of-an-in-tree-transcript-outside-the-work-tree.md)
- [ADR 0033: Cancel a run on SIGINT and escalate on a second SIGINT](0033-cancel-a-run-on-sigint-and-escalate-on-a-second-sigint.md)
- [ADR 0036: Bound every snapshot-path read and end the evidence snapshot on a second cancel](0036-bound-every-snapshot-path-read-and-end-the-evidence-snapshot-on-a-second-cancel.md)
- [ADR 0339: End the Windows test command tree on Ctrl+Break and console close](0339-end-the-windows-test-command-tree-on-ctrl-break-and-console-close.md)
- Implementation: `createTranscriptWriter` in `src/lib/transcript.mjs` and `writeFileAtomic` in `src/lib/atomic-write.mjs`. Tests: `tests/lib/transcript.forced-write.test.mjs`
- [ADR Index](README.md)
