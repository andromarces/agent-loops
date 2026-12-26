# 0318. Require Git 2.36.0 and name it when the work tree list refuses -z

## Status

accepted

## Supersedes

This ADR partially supersedes [ADR 0018](0018-copy-local-files-into-a-linked-run-work-tree.md): the paragraph "Minimum Git version" of decision 10. It states that the repository states no minimum Git version, that the first release with `-z` was not verified, and that the init fails with Git's error. In force: decision 15, so the failed command fails the init, no fallback to the plain format, and every part that ADR 0050 and ADR 0277 do not replace.

## Scope table

| Old ADR                                                          | Replaced part                                       | Parts in force                                                                                                                                                                                                                                                                |
| ---------------------------------------------------------------- | --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [ADR 0018](0018-copy-local-files-into-a-linked-run-work-tree.md) | The paragraph "Minimum Git version" of decision 10. | Decision 15, so the failed command fails the init, no fallback to the plain format, and every part that [ADR 0050](0050-let-an-operator-add-ignored-paths-to-the-local-file-copy.md) and [ADR 0277](0277-adopt-an-existing-local-copy-into-the-comparison.md) do not replace. |

## Date

2026-12-25

## Context

The init copy, the work tree lock, batch, and audit read `git worktree list --porcelain -z`. The [Git 2.36.0 release notes](https://github.com/git/git/blob/v2.36.0/Documentation/RelNotes/2.36.0.txt) introduce the NUL-terminated `-z` format of that command. An older Git refuses the option with the usage exit code 129. The resulting error named no Git version, and batch and audit reported that `--repo` was not a Git work tree ([issue #2545](https://github.com/andromarces/agent-loops/issues/2545)).

## Decision

1. **Minimum.** The repository requires Git 2.36.0 or later, stated in the requirements.
2. **Detection by exit code.** Only a list read that ends with exit code 129 starts one `git version` read, in the same directory, through the reader of the caller, inside its bound. The message text is not read, because Git can localize it.
3. **Refusal.** When the installed version parses and is lower than 2.36.0, the error names the installed version, the minimum 2.36.0, and `git worktree list -z`. The batch and audit start reads omit the reason that `--repo` is not a Git work tree. The work tree lock reports the refusal as its warning with the exit code.
4. **Every other failure.** A failed, timed-out, or unparsed version read, or version 2.36.0 or later, keeps the error of the list read. In the init copy and lock reads, which take a cancel signal, a canceled version read throws its cancel error. The lock turns that error into its warning (ADR 0073), which then holds `error` as the exit code. The batch and audit reads take no cancel signal.

`readWorkTreeList` in `src/lib/git-read.mjs` makes the exit code check, the version check, and the refusal error for every caller of the `-z` read. Each caller supplies its reader.

## Live probe (2026-12-27)

The refusal was checked on a real Git below 2.36.0 (issue #710). Source `2ed5176d`, Windows 11 10.0.26320.10270, Node v27.0.0-alpha.0.5.0, agent-loop 0.10.0, Claude Code 2.1.358. The times are 2026-12-26 18:22 to 18:24 UTC.

- Setup: MinGit 2.35.3 64-bit from the `v2.35.3.windows.1` release of `git-for-windows/git`. Its SHA-256, `9b88c81ad796acf9969825e8736b953cb0e0bfb4717be57fd59336ae94d521e4`, equals the value in the release notes. It was unpacked into a probe directory, not installed, and its `cmd` directory was first on `PATH` for the probe processes only. A throwaway local repository held a linked work tree. The probe used its own `AGENT_LOOP_RUNS_ROOT`.
- The product `gitRead` resolved `git version 2.35.3.windows.1`. `git worktree list --porcelain -z` exited 129 with ``error: unknown switch `z'``.
- `role dispatch --role worker` as the init of a run in the linked work tree, without `--no-copy-local-files`: exit 1, `{"status":"error","error":"git worktree list -z needs Git 2.36.0 or later, and the installed version is 2.35.3.windows.1"}`.
- `batch start --repo <probe>/repo --issue 1 ... --base no-such-branch`: exit 2, `[agent-loop] error: git worktree list -z needs Git 2.36.0 or later, and the installed version is 2.35.3.windows.1`.
- Left behind: the runs root of the refused `role` init held one empty directory and no file, and the batch start wrote no file in its runs root. A later list read showed no lock on the linked work tree.
- Controls, the same commands with Git 2.56.1.windows.2: the list read exited 0. `batch start` exited 2 with `--base no-such-branch has no refs/remotes/origin/no-such-branch.`, a check that follows the work tree list read. `role dispatch` passed the local file copy (`local files: 0 copied, 0 existing, 0 skipped`), locked the work tree, and ran one `claude-haiku-5-5` worker turn to `status: "ok"`, exit 0. `role abort` then unlocked the work tree.
- Failed attempts, four: a probe script got a `file:` URL where it takes a path (exit 1). The first old-Git `role dispatch` had no `--parent-session` and exited 1 with `Init requires --parent-session`. The first `role abort` had no `--reason` (exit 1). The first version capture printed the Windows build only, with no Node, Git, or Claude version: its recorded command holds `D:/` and `C:/` in place of the `/d` and `/c` switches that Git Bash rewrote.

## Alternatives

1. **Check the version at startup.** Rejected: every command pays a process, including commands that read no work tree list.
2. **Parse the plain format on an older Git.** Rejected: the plain format cannot carry a path with a newline, which ADR 0018 decision 10 excludes.
3. **Match the refusal text.** Rejected: Git can localize it.

## Authors

Andro Marces

## Links

- [Issue #2545](https://github.com/andromarces/agent-loops/issues/2545)
- [Pull request #2548](https://github.com/andromarces/agent-loops/pull/2548)
- [ADR 0018](0018-copy-local-files-into-a-linked-run-work-tree.md)
- [ADR 0073](0073-lock-the-work-tree-of-an-active-run.md)
- Implementation: `readWorkTreeList` in `src/lib/git-read.mjs`, and its callers in `src/lib/work-tree-layout.mjs`, `src/batch/git.mjs`, and `src/batch/args.mjs`
- Tests: `tests/lib/git-read.test.mjs`, `tests/lib/work-tree-layout.test.mjs`, `tests/lib/work-tree-lock.test.mjs`, `tests/batch/git.test.mjs`, `tests/batch/args.test.mjs`, `tests/batch/audit-args.test.mjs`
- Docs: [Requirements](../docs/reference/install.md#requirements), [Harness entry points](../docs/reference/harness-entry-points.md#local-files-in-a-linked-work-tree)
- [ADR Index](README.md)
