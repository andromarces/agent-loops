# 0086. Leave out a read-only access whose modification time predates the turn window

## Status

partially-superseded

Partially supersedes [ADR 0080: Report a main work tree change that a turn restores inside its window](0080-report-a-main-work-tree-change-inside-a-turn-window.md). It replaces decision 3's confirmation filter, which reports a candidate only by its equal pre-turn and post-turn state, and the consequence that a write and a restore before the event is delivered can be missed.

Partially superseded by [ADR 0107: Report a restored main work tree edit that preserves the modification time](0107-report-a-restored-main-work-tree-edit-that-preserves-the-modification-time.md). It adds a change-time signal to decision 2's modification-time test, and replaces decision 5's limit. Decision 1, decision 3's margin for the modification time, and decision 4 stay in force.

Decisions 1, 2, and 4 to 8, decision 3's rule that a path which still differs stays in `mainWorkTreeChanged` only, and every other consequence of ADR 0080 remain in force, except that [ADR 0291](0291-leave-the-pnpm-probe-file-out-of-the-in-turn-field.md) narrows decision 2's scope.

## Date

2026-11-07

## Context

ADR 0080 reports a path that a worker turn restores inside its window. Issue #1583 found that a read on Windows also names a path. NTFS updates the last access time of a file on a read when the stored time is more than one hour old. `fs.watch` reports that update as a `change` event, and the pre-turn and post-turn Git state then match, so the path looked like a restored edit.

A baseline taken from the first in-window read does not separate the two. A write and a restore that both land before the first `lstat` make the restored state its own baseline, and a normal restored edit is then dropped.

The modification time separates them. A read leaves it unchanged, and any write sets it to the write time. The turn window start is known before the child call can write, so an end modification time before that start proves no write in the window.

## Decision

1. **Window start.** `startMainWorkTreeWatch` records the wall-clock time when it starts, before the child call can write.
2. **Confirmation.** A candidate is reported when its pre-turn and post-turn state are equal, as ADR 0080 states, and its modification time at the turn end is not earlier than the window start minus a margin. A candidate with an older modification time is a read-only access and is dropped.
3. **Margin.** The margin is 2000 ms. It covers a file system timestamp granularity of up to two seconds and a small clock skew, in the direction that reports a write: a path within the margin stays reported.
4. **Content state.** The pre-turn and post-turn state equality test of ADR 0080 stays.
5. **Limit.** A restore that preserves the old modification time, for example a copy that preserves times, is not reported as an in-window edit.

## Consequences

- On Windows, a read of a main work tree file names no path, so a turn that only reads the main work tree carries no field.
- A normal restored edit is reported on Windows, macOS, and Linux, including when the write and the restore both land before the watch reads the path.
- A file modified within the margin before the window can still be reported. The field proves no actor, so this is a false positive that the parent reports under `open`.
- A restore that preserves the modification time stays out.
- The end `lstat` that the watch already takes supplies the modification time, so the rule reads no file content.

## Authors

Andro Marces

## Links

- [Issue #1583](https://github.com/andromarces/agent-loops/issues/1583)
- [Pull request #1586](https://github.com/andromarces/agent-loops/pull/1586)
- [ADR 0080](0080-report-a-main-work-tree-change-inside-a-turn-window.md)
- [ADR 0107](0107-report-a-restored-main-work-tree-edit-that-preserves-the-modification-time.md) (decisions 2 and 5)
- Implementation: `startMainWorkTreeWatch` in `src/lib/evidence/main-work-tree-watch.mjs`
- Documented in the [orchestrator instructions](../docs/orchestrator-instructions.md) and the headless prompt in `src/prompts/orchestrator.mjs`
- [ADR Index](README.md)

## Live probe on macOS

On 2026-11-08, a live probe ran on macOS 27.3 (build 26C5035r) with Node v27.0.0-alpha.0.0.0, opencode v0.0.0-dev-973, and agent-loop head e57daf0e2247dd67dc5e297fe6e17ad653398501. A worker turn in a linked work tree restored `file1.txt` by `git checkout` and `file2.txt` by a Vim `:w` save. It rewrote `file3.txt` at the same size, restored its original bytes, and read `file4.txt` with `cat`. The envelope field `mainWorkTreeChangedInTurn` held `["file1.txt","file2.txt","file3.txt"]`, and the envelope carried no `mainWorkTreeChanged` key. Every file ended equal to its start state.

## Live probe on Linux

On 2026-12-23, a live probe ran on Ubuntu 26.04.1 LTS, runner image `ubuntu-26.04` version 20261214.36.1, with Git 2.56.1, Node v24.24.0, pnpm 12.21.0, Vim 9.1, and agent-loop commit 1341d600cee75a83e4818eb1636efc544da65814. The root file system was ext4, mounted with the `relatime` access-time option. A real `git worktree add` linked work tree drove a worker turn through `agent-loop role dispatch`. A scripted stand-in for the `claude` CLI on PATH made the accesses and printed a Claude-shaped result. It restored `probe1.txt` by `git checkout`, `probe2.txt` by two Vim 9.1 `:wq` saves, rewrote `probe3.txt` at the same size and restored its bytes, and read `probe4.txt`, whose access time had been set three hours back before the turn.

The envelope field `mainWorkTreeChangedInTurn` held `["probe1.txt","probe2.txt","probe3.txt"]`, and `probe4.txt` was absent. The envelope carried no `mainWorkTreeChanged` key, and `git status` of the main work tree was clean after the turn.

The read path did not exercise the timestamp filter. On Linux the Node file watch subscribes to no access event: Node v24.24.0 bundles libuv, and its inotify watch mask in `deps/uv/src/unix/linux.c` line 2683 is `IN_ATTRIB | IN_CREATE | IN_MODIFY | IN_DELETE | IN_DELETE_SELF | IN_MOVE_SELF | IN_MOVED_FROM | IN_MOVED_TO`, with no `IN_ACCESS`. A read therefore produces no watch candidate whether or not its access time moves. The access time of `probe4.txt` was unchanged: 19:33:59.085 before and after the read. The read moved no modification time and no change time, and appeared in neither field.

A second run, <https://github.com/andromarces/agent-loops/actions/runs/51421135783>, repeated the probe on the same image and reported the same field, `["probe1.txt","probe2.txt","probe3.txt"]`, with `probe4.txt` absent and its access time unchanged at 19:39:11.087. An earlier run, <https://github.com/andromarces/agent-loops/actions/runs/51418944087>, reported the same three restored paths plus `.probe2.txt.swp` and `probe2.txt~` from Vim swap and backup files, with `probe4.txt` absent and its access time unchanged at 19:28:12.468. The result is recorded in [#707](https://github.com/andromarces/agent-loops/issues/707), and the run at <https://github.com/andromarces/agent-loops/actions/runs/51420086852> is the one whose clean field and access time are quoted above.
