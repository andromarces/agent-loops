# 0432. Print the replace diff from a child process on Windows

## Status

accepted

Partially supersedes [ADR 0388: Add read and replace forms to body-lock](0388-add-read-and-replace-forms-to-body-lock.md). The replaced part is the statement of decision 6 that the command itself prints the changed lines. It is replaced only for the replace form on Windows. Every other part stays in force.

## Date

2026-12-30

## Context

Node.js documents a pipe write to `process.stdout` as synchronous on Windows and asynchronous on POSIX. A replace diff print into a pipe that nothing read therefore blocked the event loop. The cancel listener did not run, so Ctrl+C did not end the command, and the command held the lock ([issue #2828](https://github.com/andromarces/agent-loops/issues/2828)). Decision 9 of ADR 0388 requires that such a cancel ends the command and frees the lock.

## Decision

1. On Windows, the replace form prints the diff from a Node child process. The command starts it with `process.execPath` and an argument array, with no shell. The child inherits stdout and gets the diff on stdin.
2. The child reads all of stdin and then writes those bytes to stdout. A write error exits 1.
3. The command starts the edit only after the child exits 0, and starts none after it observed a cancel. Without a cancel, every other end is a failed print, and so is a child that cannot start. A failed print writes nothing and exits 1.
4. A cancel requests the end of a running child through its own handle. The command waits at most 5 seconds for the exit. With no exit observed in that time, it logs a warning and releases the lock. The child can then still run.
5. A console Ctrl+C reaches the child too, so the child can end first. A child exit code of 3221225786 (`STATUS_CONTROL_C_EXIT`), or a `SIGINT` end, counts as a cancel. With no earlier signal, the command then exits 130.
6. The command removes `NODE_OPTIONS` and a non-empty `OPENSSL_CONF`, in any spelling, from the child environment. Each one can run code in the child that writes to stdout. The environment of the command does not change.
7. Other platforms and the `body-diff` command keep the direct print.

## Windows live check

GitHub `windows-latest`, Windows Server 2025 10.0.26100.34034, Node v26.15.1, commit `6ebe2d3c`, 2026-12-30 UTC. A probe started the command in a new console with a fake `gh`. It sent Ctrl+C with `GenerateConsoleCtrlEvent`, and no person pressed a key. The diff held 140400 bytes, except in the console run.

- A control Node process in such a console received the signal, three of three.
- Nothing read stdout, three of three: before Ctrl+C the command held the lock, and a second call exited 75.
- After Ctrl+C the command exited 130 in less than 0.1 seconds with no read. It released the lock, wrote nothing, and left no print child.
- Stderr in the same unread pipe, three of three: the same exit, lock, and write results. The cancel log line arrived.
- Reading reader, three of three: exit 0 and one write. The stdout bytes equaled the `body-diff` bytes.
- Reader closed during the blocked print, three of three: exit 1 and no write.
- Stdout to a file, one run: exit 0 and the `body-diff` bytes. Stdout to a console, one run: the console showed the non-ASCII diff text.
- Reading reader with a `NODE_OPTIONS` startup module that prints one line, three of three: exit 0. Stdout held that line once, from the command, and then the `body-diff` bytes. The print child did not load the module. A control `node -e` child with that environment printed the line.
- Run: [52720089233](https://github.com/andromarces/agent-loops/actions/runs/52720089233).

## Consequences

- Each Windows replace that prints a diff starts one more Node process.
- The command writes nothing to stdout itself while the child runs.

## Alternatives

1. **Keep the direct print and document the limit.** Not taken. A child process meets decision 9 of ADR 0388.
2. **Write stdout through `fs.write` on the thread pool.** Not taken. A blocked request stays pending in the command, and no call can cancel it.

## Links

- [Issue #2828](https://github.com/andromarces/agent-loops/issues/2828)
- [PR #2838](https://github.com/andromarces/agent-loops/pull/2838)
- [ADR 0388: Add read and replace forms to body-lock](0388-add-read-and-replace-forms-to-body-lock.md)
- Implementation:
  - Source: `printInChild` and `compareBodyTexts` in `src/lib/body-diff-cli.mjs`
  - Source: `runBodyLock` and `replaceSharedBody` in `src/lib/body-lock-cli.mjs`
  - Docs: `docs/reference/body-lock.md`
- [ADR Index](README.md)

## Authors

Andro Marces
