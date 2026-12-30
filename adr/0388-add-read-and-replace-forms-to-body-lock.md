# 0388. Add read and replace forms to body-lock

## Status

partially-superseded

Superseded by: [ADR 0432: Print the replace diff from a child process on Windows](0432-print-the-replace-diff-from-a-child-process-on-windows.md). The replaced part is the statement of decision 6 that the command itself prints the changed lines. It is replaced only for the replace form on Windows. Every other part stays in force.

## Supersedes

This ADR partially supersedes [ADR 0237: Check the re-read before a body-lock restore](0237-check-the-re-read-before-a-body-lock-restore.md).
The replaced parts are the restore rule for an edit that is not append-only and the render path rule.
The fallback read-write-read restore rule and every other part stay in force.

This ADR partially supersedes [ADR 0260: Deduplicate, move, and gate the worker body-edit rules](0260-deduplicate-move-and-gate-the-worker-body-edit-rules.md).
The replaced parts are the rendered `body-diff` step, the restore copy in the rendered path, and the docs rule that names `body-diff`.
The gate rules, the `body-diff` command, and every other part stay in force.

This ADR partially supersedes [ADR 0270: Send the worker body-edit rules once when the gate opens in a resumed session](0270-send-the-worker-body-edit-rules-once-when-the-gate-opens-in-a-resumed-session.md).
The replaced part is Alternative 3, "Let code perform the body edit".
Every other decision and alternative stays in force.

This ADR partially supersedes [ADR 0208: Hold a machine-wide lock for one issue or pull request body](0208-machine-wide-lock-for-one-issue-or-pull-request-body.md).
The replaced part is decision 7's scratch-script and rendered read-write-read rule.
The lock, the fallback read-write-read rule, and every other decision stay in force.

This ADR partially supersedes [ADR 0238: Add an append mode to body-lock](0238-add-an-append-mode-to-body-lock.md).
The replaced part is decision 7's rule that an edit that is not append-only keeps the read-write-read rule.
The append form and every other decision stay in force.

This ADR partially supersedes [ADR 0257: Move rare-field, format, and worker-command rules out of the first prompt](0257-move-rare-field-format-and-worker-command-rules-out-of-the-first-prompt.md).
The replaced part is decision 4's list of worker command steps and its headless reference wording.
The rule that the headless prompt points to the worker prompt, and every other decision, stays in force.

## Date

2026-12-28

## Context

One worker edit of a shared issue or pull request body needs a lock, read, compare, write, re-read, and restore.
The rendered worker prompt carried those steps as shell commands before ADR 0238 added only the append form.
The first worker turn still holds about 3.4 KB of body-edit rules for one edit.
Workers then run each step as a shell call.
The CLI can perform the whole edit under the lock for existing body text, not only appended lines.

## Decision

1. **Read and replace forms.** `--read <file>` and `--replace <first file> <edited file>` are new form options.
   Both take `--repo`, `--number`, `--wait`, and `--kind issue|pr`, with `issue` default.
   `--read=<file>` works inline, and `--replace=<value>` is refused.
   The four forms are mutually exclusive, and each new flag is accepted once.
   The append and command forms keep their present behavior.
2. **Parser refusals.** An empty path, a missing second replace path, and a replace path that names a body-lock option exit 64.
   The replace form compares `stat` with `bigint: true` on `dev` and `ino`.
   Two paths to one file with equal `dev` and `ino` exit 64 before the lock and before a `gh` call.
   That refusal applies when both `ino` values are nonzero.
   With either ino 0, the replace form refuses nothing.
   `--append --read` and `--append --replace` are refused by the option-name check.
3. **Read form.** The read form takes the same lock and reads the body as JSON with the existing read.
   It writes the exact body text as UTF-8 to the file, with no added line break.
   It replaces an existing file, as a shell redirect does.
   A failed, empty, or unparseable read exits 1, writes no file, and leaves an existing file unchanged.
   A failed file write exits 1 with a message.
4. **Replace inputs.** Both input files are read before the lock and decoded as UTF-8, with a fatal decoder and a kept byte order mark.
   A missing or unreadable file and invalid UTF-8 are usage errors.
   An empty first file and an empty or whitespace-only edited file are usage errors.
   Same-file identity uses `stat` with `bigint: true` on `dev` and `ino`, and either ino 0 refuses nothing.
   Each usage error exits 64 before the lock and before a `gh` call.
5. **Replace order.** Under the lock, the command reads the live body as JSON.
   A failed read writes nothing and exits 1.
   When the live body differs from the first file, the command writes nothing and exits 1, also when it equals the edited file.
   Its message tells the worker to read the body again and apply the edit again.
   When the live body and the edited body both equal the first file, the command writes nothing and exits 0.
6. **Diff, write, and read-back.** The command prints changed lines on stdout in the exact `body-diff` format.
   The replace form and `body-diff` share one exported function in `src/lib/body-diff-cli.mjs`.
   A failed diff print writes nothing and exits 1, and the command writes with `--body-file` and reads back.
   A failed, empty, or unparseable read-back restores nothing, writes nothing more, and exits 1.
   A read-back equal to the edited body exits 0.
7. **Valid different read-back.** A valid read-back that differs from the edited body always exits 1.
   When it equals the first body, the first body is already live and the command writes nothing.
   The equal-to-first check comes before the normalized compare.
   Otherwise the command compares both texts after making CRLF LF and removing final line breaks.
   When the texts match, the command writes the first body back without a further read.
8. **Restore and mismatches.** A failed restore write is reported, and the message never claims a restore.
   After a restore write exits 0, the message says the body was sent back and not read again.
   That message tells the worker to read the body again.
   When the texts do not match, the command restores nothing, cannot attribute the difference, and tells the worker to read the body again.
   A whitespace-only difference is normalized only for CRLF and final line breaks.
9. **Cancel and logs.** A cancel in a read, replace, or append call exits 130 or 143, except lock release keeps the chosen result.
   It starts no further `gh` call, logs no success, and prints only the diff on stdout.
   A cancel during a diff print on a full pipe or body-file preparation ends the command and frees the lock.
   Start, success, failure, and each unexpected state go to stderr with the existing logger.
   The read and replace forms log no body text, and the append form logs a caller-supplied row that the re-read lost.
10. **Prompts and docs.** A rendered command names the read, replace, and append forms, drops shell steps, and takes the lock for itself on each call.
    `--replace` refuses when the live body differs from the first file, and the rendered path keeps the first read unchanged.
    The worker edits a copy outside the repository, changes only target lines, and treats a nonzero exit as an unconfirmed edit.
    The worker checks printed lines after the command, and reads the body again with a new replace call on an unexpected line.
    A shell path that cannot render the command keeps every shell fallback step, and task-issue protection stays in both paths.
11. **Docs and help.** The interactive instructions, headless prompt, body-lock reference, body-lock help, and top-level help name the read and replace forms.
    The append form and command form keep their behavior.

## Live check (2026-12-28)

macOS 27.4 arm64, Node v27.0.0-alpha.0.5.0, gh 2.108.0, commit efe027ef. The bodies were one disposable issue and one disposable pull request in a private test repository.

- Three `--read` then `--replace` cycles ran on each body: CRLF with a final CRLF, LF with a final LF, and CRLF with no final line break. Each body held non-ASCII text.
- Each command exited 0. Each read-back was byte-exact, also in a separate REST read.
- A replace with a stale first file exited 1 and left the body unchanged.
- GitHub normalized nothing, so the restore path did not run live.

## Windows live check (2026-12-30)

GitHub `windows-latest`, Windows Server 2025 10.0.26100.34034, Node v26.15.1, commit ff2ac93a. `gh` was a fake, and each body held 600 generated lines.

- Each run started the CLI in a new console. `GenerateConsoleCtrlEvent` sent Ctrl+C to that console, and no person pressed the key.
- A control Node process in such a console received the signal, three of three times.
- A stdout pipe that nothing read blocked a diff print of 121200 bytes.
- In three of three runs, the process was alive 30 seconds after Ctrl+C. It held the lock, and a second call exited 75.
- After the reader started to read, each run exited 130, released the lock, and started no edit.
- Control runs with a reading reader exited 0 and wrote once, three of three.
- The full-pipe statement of decision 9 therefore did not hold on Windows at that commit ([issue #2828](https://github.com/andromarces/agent-loops/issues/2828)). ADR 0432 changes the Windows print.
- Run: [52674422778](https://github.com/andromarces/agent-loops/actions/runs/52674422778).
- At commit `6ebe2d3c`, with the ADR 0432 print, a diff of 140400 bytes blocked in an unread pipe three of three times. After Ctrl+C each run exited 130 with no read, released the lock, and started no edit. Run: [52720089233](https://github.com/andromarces/agent-loops/actions/runs/52720089233).

## Consequences

- The rendered worker prompt drops the shell read forms, byte count, separate `body-diff` run, scratch script, and manual restore steps.
- The replace form performs a non-append edit in code under the lock.
- A note on the rendered path states the same-machine limit and the nonzero exit rule.
- The restore success message says the first body was sent back and was not read again.
- **Known limit:** a writer with no lock can still race between a read and a write.
- **Known limit:** the normalized compare cannot tell a CRLF or final-line-break change by another writer from a store change.
- **Known limit:** the command cannot attribute a non-normalized read-back difference to another writer.

## Alternatives

1. **Keep body edits in a worker script.** Not taken. The CLI holds the lock and can perform the edit, read-back, and restore for nonempty body text.
2. **Run `body-diff` as a separate worker command.** Not taken. The replace form prints the changed lines under the lock through one shared function.
3. **Skip the restore.** Not taken. A store change after the write needs a restore when the read-back matches this command's text after normalization.

## Authors

Andro Marces

## Links

- [Issue #709: Verification checklist: Windows](https://github.com/andromarces/agent-loops/issues/709)
- [Issue #710: Verification checklist: live runs](https://github.com/andromarces/agent-loops/issues/710)
- [Issue #2723](https://github.com/andromarces/agent-loops/issues/2723)
- [Issue #2828](https://github.com/andromarces/agent-loops/issues/2828)
- [Pull request #2751](https://github.com/andromarces/agent-loops/pull/2751)
- [ADR 0208: Hold a machine-wide lock for one issue or pull request body](0208-machine-wide-lock-for-one-issue-or-pull-request-body.md)
- [ADR 0237: Check the re-read before a body-lock restore](0237-check-the-re-read-before-a-body-lock-restore.md)
- [ADR 0238: Add an append mode to body-lock](0238-add-an-append-mode-to-body-lock.md)
- [ADR 0257: Move rare-field, format, and worker-command rules out of the first prompt](0257-move-rare-field-format-and-worker-command-rules-out-of-the-first-prompt.md)
- [ADR 0260: Deduplicate, move, and gate the worker body-edit rules](0260-deduplicate-move-and-gate-the-worker-body-edit-rules.md)
- [ADR 0270: Send the worker body-edit rules once when the gate opens in a resumed session](0270-send-the-worker-body-edit-rules-once-when-the-gate-opens-in-a-resumed-session.md)
- [ADR 0432: Print the replace diff from a child process on Windows](0432-print-the-replace-diff-from-a-child-process-on-windows.md)
- Implementation:
  - Source: `parseBodyLockArgs`, `readSharedBodyToFile`, `replaceSharedBody`, and `readReplaceInputs` in `src/lib/body-lock-cli.mjs`
  - Source: `compareBodyTexts` in `src/lib/body-diff-cli.mjs`
  - Source: `bodyLockCommandForms` and `bodyLockRule` in `src/prompts/rules.mjs`
  - Source: `bodyEditRules` in `src/prompts/worker.mjs` and `sharedBodyEditBlock` in `src/prompts/orchestrator.mjs`
  - Docs: `docs/reference/body-lock.md`, `docs/orchestrator/shared-tracking-artifacts.md`, and `docs/orchestrator-instructions.md`
- [ADR Index](README.md)
