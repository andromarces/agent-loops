# 0369. Run the pre-commit hook with no backup stash

## Status

accepted

## Supersedes

This ADR partially supersedes [ADR 0310: Format and lint every supported file in the Git hooks](0310-format-and-lint-every-supported-file-in-the-git-hooks.md). The replaced parts are:

- Decision 1's `staged` rule string, and the rule that `pre-commit` formats staged files.
- The consequence that `vp staged` restores the original state after a failed commit of a partially staged file.

Every other decision and consequence of ADR 0310 that was in force stays in force.

This ADR also partially supersedes [ADR 0022: Run the dev toolchain and Git hooks through Vite+](0022-vite-plus-toolchain-and-npm-distribution.md). The replaced part is decision 5's rule that `pre-commit` runs plain `vp staged` and formats staged files. The rest of decision 5 that was in force stays in force.

## Date

2026-12-27

## Context

The work trees of one repository share one Git stash. `vp staged` stores a backup entry there, finds it with `git stash list`, and drops it by index. A commit in another work tree between those two steps moves the index. The wrong entry is then dropped, and the backup stays ([issue #2660](https://github.com/andromarces/agent-loops/issues/2660)).

`--no-stash` turns off the backup and the revert after a failure. The runner still hides the unstaged changes of partly staged files, in a patch file under the Git directory. The consequences name the exceptions. With plain `--no-stash`, a formatter change beside a hidden edit made `git apply` fail. The retry with `git apply --3way` then left conflict markers and an unmerged index.

`vp fmt --check` changes no file. A failed task then needs no revert, and the hidden patch applies to the text that it came from.

## Decision

1. **No backup stash.** `pre-commit` runs `pnpm exec vp staged --no-stash`.
2. **Check only.** The `staged` rule in `vite.config.mjs` is `"*": "vp fmt --check --no-error-on-unmatched-pattern"`. The check rewrites no staged file, so a refused commit needs no rollback. For a partly staged file, the runner writes a patch under the Git directory. The work tree file then holds the staged bytes during the check, and the runner restores its bytes after the check. The consequences name the exceptions.
3. **No stash compare in the batch runtime.** The batch parent reads the stash list after a batch, by the rule in `docs/orchestrator/batch-runs.md`. The runtime records and compares no stash entry. The parent drops no stash entry.

## Consequences

- The hook writes no stash entry, so parallel commits cannot drop an entry through it.
- A commit with an unformatted staged file is refused, with the exceptions in the next three items. Run `pnpm exec vp fmt <file>`, stage the file, and commit again.
- When an unstaged symbolic link replaces a staged file, the runner can leave the link in place and write no patch for it. The check then does not read the staged content, and the commit can pass with an unformatted file. The hook with a backup stash has the same limit. CI checks the format of the whole repository.
- When a staged regular file replaces a symbolic link, the runner does not pass it to the check. The commit can pass with an unformatted file. The hook with a backup stash has the same limit.
- For a file marked `assume-unchanged`, Git reports no later edit. The check reads the work tree bytes, so the commit can pass with an unformatted staged file. The hook with a backup stash has the same limit.
- A killed hook can leave the hidden edits only in `lint-staged/<id>/unstaged.patch` under the directory that `git rev-parse --git-dir` prints. At the top of the work tree, run `git apply -v --whitespace=nowarn --recount <patch>` to restore them.
- A batch on a repository that keeps the default backup can still drop or leave an entry. The parent rule reports a leftover entry. It does not detect a dropped entry that the owner made.

## Alternatives

1. **Format with plain `--no-stash`**: rejected. A partly staged file that the formatter rewrites gets conflict markers.
2. **A `staged` function that formats a commit with no partly staged file**: rejected. A syntax error in one staged file left another staged file rewritten and restaged. The hook with a backup restored both.
3. **A format hook with its own rollback**: not taken. It adds a script that must restore the work tree and the index.
4. **A lock around `vp staged`**: not taken. It adds a script and a lock, and every other writer of the stash stays outside it.
5. **A stash compare in the batch runtime**: not taken. It reports the loss after the loop, adds runtime code and report fields, and prevents nothing.
6. **A drop by the parent after user approval, with a restore by `git stash store`**: rejected. A drop by stash index can remove another entry, even after a new list.

## Authors

Andro Marces

## Links

- [Issue #2660](https://github.com/andromarces/agent-loops/issues/2660)
- [Pull Request #2678](https://github.com/andromarces/agent-loops/pull/2678)
- Partially supersedes [ADR 0310](0310-format-and-lint-every-supported-file-in-the-git-hooks.md)
- Partially supersedes [ADR 0022](0022-vite-plus-toolchain-and-npm-distribution.md)
- [Implementation: staged rule](../vite.config.mjs)
- [Implementation: pre-commit hook](../.vite-hooks/pre-commit)
- [Implementation: parent rule](../docs/orchestrator/batch-runs.md)
- [ADR Index](README.md)
