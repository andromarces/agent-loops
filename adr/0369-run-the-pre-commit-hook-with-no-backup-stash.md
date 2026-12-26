# 0369. Run the pre-commit hook with no backup stash

## Status

accepted

## Supersedes

This ADR partially supersedes [ADR 0310: Format and lint every supported file in the Git hooks](0310-format-and-lint-every-supported-file-in-the-git-hooks.md). The replaced parts are:

- Decision 1's `staged` rule string, and the rule that `pre-commit` formats the files of every commit.
- The consequence that `vp staged` restores the original state after a failed commit of a partially staged file.

Every other decision and consequence of ADR 0310 that was in force stays in force.

This ADR also partially supersedes [ADR 0022: Run the dev toolchain and Git hooks through Vite+](0022-vite-plus-toolchain-and-npm-distribution.md). The replaced part is decision 5's rule that `pre-commit` runs plain `vp staged` and formats. The rest of decision 5 that was in force stays in force.

## Date

2026-12-27

## Context

The work trees of one repository share one Git stash. `vp staged` stores a backup entry there, finds it with `git stash list`, and drops it by index. A commit in another work tree between those two steps moves the index. The wrong entry is then dropped, and the backup stays ([issue #2660](https://github.com/andromarces/agent-loops/issues/2660)).

`--no-stash` turns off the backup and the revert after a failure. The runner still hides the unstaged changes of partly staged files, in a patch file under the Git directory. With plain `--no-stash`, a formatter change beside a hidden edit made `git apply` fail. The retry with `git apply --3way` then left conflict markers and an unmerged index.

`vp fmt --check` changes no file, so the hidden patch applies to the text that it came from.

## Decision

1. **No backup.** `pre-commit` runs `pnpm exec vp staged --no-stash`.
2. **Check a partial commit.** The `staged` rule in `vite.config.mjs` is a function. It reads `git status -z --untracked-files=no` before the runner hides changes. When an entry has a staged and an unstaged change, it returns `vp fmt --check --no-error-on-unmatched-pattern` for the files. Otherwise it returns the same command without `--check`.
3. **Own file arguments.** The runner appends no file to a function task, so the rule quotes each path. It starts `git` through `programOnPath`, as [ADR 0342](0342-leave-the-current-directory-out-of-windows-program-lookup.md) does for a module inside another program.
4. **No stash compare in the batch runtime.** The batch parent reads the stash list after a batch, by the rule in `docs/orchestrator/batch-runs.md`. The runtime records and compares no stash entry.

## Consequences

- The hook writes no stash entry, so parallel commits cannot drop an entry through it.
- A commit with a partly staged file is not formatted. It is refused when a staged file is not formatted. To recover, format the file, stage it, and commit again.
- A failed format run with no partly staged file can leave formatter changes of the other staged files. The work tree and the index hold them. Review them with `git diff --cached`.
- A staged change that the formatter removes in full is gone, and no backup holds it. When nothing else is staged, the runner refuses the empty commit.
- A killed hook can leave the hidden edits only in `lint-staged/<id>/unstaged.patch` under the directory that `git rev-parse --git-dir` prints. Run `git apply <patch>` to restore them.
- A batch on a repository that keeps the default backup can still drop or leave an entry. The parent rule reports a leftover entry. It does not detect a dropped entry that the owner made.

## Alternatives

1. **Plain `vp staged --no-stash`**: rejected. A partly staged file that the formatter rewrites gets conflict markers.
2. **A lock around `vp staged`**: not taken. It adds a script and a lock, and every other writer of the stash stays outside it.
3. **A check-only hook**: not taken. It stops the automatic format of a normal commit.
4. **A stash compare in the batch runtime**: not taken. It reports the loss after the loop, adds runtime code and report fields, and prevents nothing.

## Authors

Andro Marces

## Links

- [Issue #2660](https://github.com/andromarces/agent-loops/issues/2660)
- Partially supersedes [ADR 0310](0310-format-and-lint-every-supported-file-in-the-git-hooks.md)
- Partially supersedes [ADR 0022](0022-vite-plus-toolchain-and-npm-distribution.md)
- [ADR 0342: Leave the current directory out of Windows program lookup](0342-leave-the-current-directory-out-of-windows-program-lookup.md)
- [Implementation: staged rule](../vite.config.mjs)
- [Implementation: pre-commit hook](../.vite-hooks/pre-commit)
- [Implementation: parent rule](../docs/orchestrator/batch-runs.md)
- [ADR Index](README.md)
