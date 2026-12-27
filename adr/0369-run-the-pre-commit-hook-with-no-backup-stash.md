# 0369. Run the pre-commit hook with no backup stash

## Status

accepted

## Supersedes

This ADR partially supersedes [ADR 0310: Format and lint every supported file in the Git hooks](0310-format-and-lint-every-supported-file-in-the-git-hooks.md). The replaced parts are:

- Decision 1's `staged` rule string, and the rule that `pre-commit` formats staged files.
- The consequence about a failed commit of a partially staged file, and the restore after it.

Every other decision and consequence of ADR 0310 that was in force stays in force.

This ADR also partially supersedes [ADR 0022: Run the dev toolchain and Git hooks through Vite+](0022-vite-plus-toolchain-and-npm-distribution.md). The replaced part is decision 5's rule that `pre-commit` runs plain `vp staged` and formats staged files. The rest of decision 5 that was in force stays in force.

## Date

2026-12-27

## Context

The work trees of one repository share one Git stash. `vp staged` stores a backup entry there, finds it with `git stash list`, and drops it by index. A commit in another work tree between those two steps moves the index. The wrong entry is then dropped, and the backup stays ([issue #2660](https://github.com/andromarces/agent-loops/issues/2660)).

`--no-stash` turns off the backup and the revert after a failure. The runner still hides unstaged changes of the partly staged files that it finds, in a patch file under the Git directory. With plain `--no-stash`, a formatter change beside a hidden edit made `git apply` fail. The retry with `git apply --3way` then left conflict markers and an unmerged index.

`vp fmt --check` changes no file, so a failed task needs no revert of formatter changes.

## Decision

1. **No backup stash.** `pre-commit` runs `pnpm exec vp staged --no-stash`.
2. **Check only.** The `staged` rule in `vite.config.mjs` is `"*": "vp fmt --check --no-error-on-unmatched-pattern"`. The check rewrites no staged file, so a refused commit needs no rollback. For a partly staged file that it finds, the runner writes a patch under the Git directory. It then puts the staged content in the work tree file. After the check, it applies the patch again through Git.
3. **No stash compare in the batch runtime.** The batch parent reads the stash list after a batch, by the rule in `docs/orchestrator/batch-runs.md`. The runtime records and compares no stash entry. The parent drops no stash entry.

## Consequences

- The hook writes no stash entry, so parallel commits cannot drop an entry through it.
- The hook refuses a commit when the check finds an unformatted file. Run `pnpm exec vp fmt <file>`, stage the file, and commit again.
- The runner does not pass or hide every staged file, so a commit can pass with an unformatted file. Examples are a merge commit with a file equal to one parent, and a file that changes to or from a symbolic link. The hook with a backup stash has the same limits. CI checks the format of the whole repository.
- Git line-ending attributes apply when the runner applies the patch again. An unstaged edit with CRLF endings can come back with LF endings, as with the backup stash.
- A killed hook can leave the hidden edits only in `lint-staged/<id>/unstaged.patch` under the directory that `git rev-parse --git-dir` prints. At the top of the work tree, run `git apply -v --whitespace=nowarn --recount <patch>` to restore them.
- A batch on a repository that keeps the default backup can still drop or leave an entry. The parent rule reports a leftover entry. It does not detect a dropped entry that the owner made.

## Alternatives

1. **Format with plain `--no-stash`**: rejected. A partly staged file that the formatter rewrites can get conflict markers.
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
