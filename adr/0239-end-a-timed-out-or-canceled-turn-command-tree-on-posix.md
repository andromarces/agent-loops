# 0239. End a timed-out or canceled turn command tree on POSIX

## Status

accepted

## Extends

This ADR extends [ADR 0071](0071-end-the-codex-reviewer-command-tree-on-posix-after-a-parent-signal.md) to the timeout and cancel ends of a turn command. ADR 0071 stays accepted and keeps the parent-signal path.

## Date

2026-12-12

## Context

Issue #2286 reports a timed-out worker turn on macOS that leaves its `opencode serve` process running, and the resumed session then hangs. `exec` starts each child with execa `killDescendants: true` in `src/lib/exec.mjs`. A timeout or a cancel signals the process group of the child. A descendant in its own process group or session survives that signal.

ADR 0071 added `treeEnd` for the Codex reviewer, but its walk runs only on a parent SIGTERM or SIGINT. Only `src/agents/codex.mjs` set it, so the OpenCode turn command ran with no `treeEnd`. Issue #1992 covered the Windows case.

## Decision

1. The OpenCode turn command sets `treeEnd` on its `exec` call. The short `opencode session export` read keeps its options.
2. `exec` owns the timeout and cancel trigger of a `treeEnd` child on POSIX. A runtime timer and an abort listener record the child's descendants from one bounded process-table read, with each pid and its start stamp. The record runs before the controller that execa holds is aborted, so no signal reaches the child first.
3. After the record, the existing signal sequence runs unchanged. Execa sends the group SIGTERM, then SIGKILL after `forceKillAfterDelay`.
4. After the child settles, `exec` ends the recorded descendants that are still alive, and their subtrees, with the freeze design of `endDescendantTrees`. It stops from the top and kills from the leaves up. One bounded read checks the start stamp of each stopped pid again. On a changed or missing stamp it sends SIGCONT and leaves the pid alive.
5. A timeout and a cancel keep the result classification, the `ExecError` fields, the messages, and the timeout window of the earlier behavior.
6. Every process-table read is bounded. A failed or timed-out read in the recorded cleanup ends nothing more, resumes every stopped pid, and logs one warning that names the recorded pids. A pid that is not ended is named by PID in a warning. No signal reaches pid 1 or lower, the runtime's own pid, or a pid outside the recorded tree. No process is matched by name or command line.
7. Codex keeps `treeEnd`. It gains the same turn-end cleanup, and its root signal sequence is unchanged.
8. Windows behavior is unchanged.
9. A real POSIX process test runs a `treeEnd` child that starts a detached grandchild and a great-grandchild. It covers a timeout and a cancel, and checks that both pids end within a bounded wait. In-process tests inject the table reads for the record, the stamp guard, and the failed-read warning.

## Consequences

- A timed-out or canceled OpenCode turn on POSIX ends the descendants that left its process group. No `opencode serve` process then outlives the turn.
- A timed-out or canceled Codex turn gains the same cleanup.
- **Known limit:** a process that left the child's tree before the record has no parent link. The walk cannot find it. A hard kill of the parent runs no handler, as ADR 0028 states.
- A failed or timed-out table read leaves the recorded pids alive and warns with their pids.
- The cost is one synchronous `ps` read per recorded cleanup, bounded at 2 s, plus one read per walk round.

## Alternatives

1. **Keep the group signal only.** Rejected. The surviving `opencode serve` process runs in another process group.
2. **Record the descendants with a periodic snapshot.** Rejected. It costs repeated reads, and a process can still reparent between the reads.
3. **Match the process by name or command line.** Rejected. It ends processes of other runs on the host (ADR 0007, ADR 0032 decision 4).

## Authors

Andro Marces

## Links

- [Issue #2286: End a timed-out OpenCode turn tree on POSIX](https://github.com/andromarces/agent-loops/issues/2286)
- [Pull request #2287: End a timed-out or canceled OpenCode turn tree on POSIX](https://github.com/andromarces/agent-loops/pull/2287)
- [ADR 0071: End the Codex reviewer command tree on POSIX after a parent signal](0071-end-the-codex-reviewer-command-tree-on-posix-after-a-parent-signal.md)
- [ADR 0028: End the Windows process tree when the runtime exits](0028-end-the-windows-process-tree-when-the-runtime-exits.md)
- Implementation: `src/lib/exec.mjs`, `src/lib/exec-tree.mjs`, `src/agents/opencode.mjs`, and `src/agents/codex.mjs`.
- Tests: `tests/lib/exec.test.mjs` and `tests/lib/exec-tree.test.mjs`.
- [ADR Index](README.md)
