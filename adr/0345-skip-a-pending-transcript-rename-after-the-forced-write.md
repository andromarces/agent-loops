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
3. A skipped write removes its temp file on a best-effort basis: a removal that fails with `EPERM`, `EACCES`, or `EBUSY` is retried once, and the file then stays. A skip is not a write failure, with or without `strict`, and it changes no session record.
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
- [Issue #709: Verification checklist: Windows](https://github.com/andromarces/agent-loops/issues/709)
- [ADR 0027: Save the session id of an in-tree transcript outside the work tree](0027-save-the-session-id-of-an-in-tree-transcript-outside-the-work-tree.md)
- [ADR 0033: Cancel a run on SIGINT and escalate on a second SIGINT](0033-cancel-a-run-on-sigint-and-escalate-on-a-second-sigint.md)
- [ADR 0036: Bound every snapshot-path read and end the evidence snapshot on a second cancel](0036-bound-every-snapshot-path-read-and-end-the-evidence-snapshot-on-a-second-cancel.md)
- [ADR 0339: End the Windows test command tree on Ctrl+Break and console close](0339-end-the-windows-test-command-tree-on-ctrl-break-and-console-close.md)
- Implementation: `createTranscriptWriter` in `src/lib/transcript.mjs` and `writeFileAtomic` in `src/lib/atomic-write.mjs`. Tests: `tests/lib/transcript.forced-write.test.mjs`
- [ADR Index](README.md)
