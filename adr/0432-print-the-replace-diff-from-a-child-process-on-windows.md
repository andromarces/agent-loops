# 0432. Print the replace diff from a child process on Windows

## Status

accepted

Partially supersedes [ADR 0388: Add read and replace forms to body-lock](0388-add-read-and-replace-forms-to-body-lock.md). The replaced part is the statement of decision 6 that the command itself prints the changed lines. It is replaced only for the replace form on Windows. Every other part stays in force.

## Date

2026-12-30

## Context

Node.js documents a pipe write to `process.stdout` as synchronous on Windows and asynchronous on POSIX. A replace diff print into a pipe that nothing read therefore blocked the event loop. The cancel listener did not run, so Ctrl+C did not end the command, and the command held the lock ([issue #2828](https://github.com/andromarces/agent-loops/issues/2828)). Decision 9 of ADR 0388 requires that such a cancel ends the command and frees the lock.

## Decision

1. On Windows, the replace form prints the diff from a short-lived Node child process. The command starts it with `process.execPath` and an argument array, with no shell. The child inherits stdout and gets the diff on stdin.
2. The child reads all of stdin and then writes those bytes to stdout. A write error exits 1.
3. The edit starts only after the child exits 0. Any other end, and a child that cannot start, is a failed print. A failed print writes nothing and exits 1.
4. A cancel kills the child through its own handle. The command waits at most 5 seconds for the end, then logs a warning and stops waiting.
5. A console Ctrl+C reaches the child too. A child exit code of 3221225786 (`STATUS_CONTROL_C_EXIT`), or a `SIGINT` end, counts as a cancel.
6. Other platforms and the `body-diff` command keep the direct print.

## Consequences

- Each Windows replace that prints a diff starts one more Node process.
- The command writes nothing to stdout itself while the child runs.

## Alternatives

1. **Keep the direct print and document the limit.** Not taken. A child process meets decision 9 of ADR 0388.
2. **Write stdout through `fs.write` on the thread pool.** Not taken. A blocked request stays pending in the command, and no call can cancel it.

## Links

- [Issue #2828](https://github.com/andromarces/agent-loops/issues/2828)
- [ADR 0388: Add read and replace forms to body-lock](0388-add-read-and-replace-forms-to-body-lock.md)
- Implementation:
  - Source: `printInChild` and `compareBodyTexts` in `src/lib/body-diff-cli.mjs`
  - Source: `runBodyLock` and `replaceSharedBody` in `src/lib/body-lock-cli.mjs`
  - Docs: `docs/reference/body-lock.md`
- [ADR Index](README.md)

## Authors

Andro Marces
