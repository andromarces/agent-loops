# 0310. Format and lint every supported file in the Git hooks

## Status

partially-superseded

Partially superseded by [ADR 0312: Lint Markdown with markdownlint-cli2](0312-lint-markdown-with-markdownlint-cli2.md). The superseded parts are:

- Decision 2's list of two `pre-push` checks and its sentence that both checks are repo-wide and read the checkout. Superseded by [ADR 0312](0312-lint-markdown-with-markdownlint-cli2.md): `pre-push` also runs `pnpm exec markdownlint-cli2`, so all three checks are repo-wide and read the checkout.
- The consequence that both `pre-push` checks read the checkout. Superseded by [ADR 0312](0312-lint-markdown-with-markdownlint-cli2.md): all three checks read it.

Partially superseded by [ADR 0369: Run the pre-commit hook with no backup stash](0369-run-the-pre-commit-hook-with-no-backup-stash.md). The superseded parts are:

- Decision 1's `staged` rule string, and the rule that `pre-commit` formats staged files. Superseded by [ADR 0369](0369-run-the-pre-commit-hook-with-no-backup-stash.md): the hook checks the format of staged files and formats none.
- The consequence that `vp staged` restores the original state after a failed commit of a partially staged file. Superseded by [ADR 0369](0369-run-the-pre-commit-hook-with-no-backup-stash.md): the hook keeps no backup stash, and a refused commit needs no rollback.

Every other decision and consequence stays in force.

## Supersedes

This ADR partially supersedes [ADR 0022: Run the dev toolchain and Git hooks through Vite+](0022-vite-plus-toolchain-and-npm-distribution.md). The replaced part is decision 5's JS/TS-only file selection in both hooks and its lint of the pushed range. The rest of decision 5 stays in force: `pre-commit` formats and does not lint, `vp check` is not adopted, and `pre-push` checks formatting repo-wide. The format by `pre-commit` is superseded by [ADR 0369](0369-run-the-pre-commit-hook-with-no-backup-stash.md): it checks the format and formats no file.

## Date

2026-12-24

## Context

Both hooks held a list of JS/TS extensions. Oxfmt also formats Markdown, YAML, and JSON, so a formatting error in those files passed `pre-commit` and failed at `pre-push`. A fixed list also misses each file type that a later Oxfmt or Oxlint release supports.

Both tools ignore an unsupported file that is passed with a supported one. When no passed file is supported, each exits non-zero unless `--no-error-on-unmatched-pattern` is set.

A lint of the changed files from the checkout skips a changed file that is absent from the checkout. An export of the pushed commit takes its own ignore files and symbolic links, so its coverage differs from the repository's. The repository lint reads the checkout, as CI does.

## Decision

1. **Format on commit.** The `staged` rule in `vite.config.mjs` is `"*": "vp fmt --no-error-on-unmatched-pattern"`. That is superseded by [ADR 0369](0369-run-the-pre-commit-hook-with-no-backup-stash.md): the rule is `"*": "vp fmt --check --no-error-on-unmatched-pattern"`.
2. **Lint the repository on push.** `pre-push` runs `pnpm exec vp fmt --check` and `pnpm exec vp lint`. The list of two checks is superseded by [ADR 0312](0312-lint-markdown-with-markdownlint-cli2.md): `pre-push` also runs `pnpm exec markdownlint-cli2`. Each blocks the push on failure. Both checks are repo-wide and match CI, and both read the checkout. That is superseded by [ADR 0312](0312-lint-markdown-with-markdownlint-cli2.md): all three checks are repo-wide, match CI, and read the checkout.
3. **The tool selects.** The hooks hold no extension list. Oxfmt and Oxlint select the types they support.

## Consequences

- `pre-commit` formats staged Markdown, YAML, and JSON. That is superseded by [ADR 0369](0369-run-the-pre-commit-hook-with-no-backup-stash.md): `pre-commit` checks their format and formats none.
- A `vite-plus` upgrade that adds a file type extends the hooks with no config change.
- A commit or push that holds only unsupported files or only deletions passes both file-selecting steps.
- Oxfmt still skips lockfiles.
- A commit of a partially staged Markdown, YAML, or JSON file can fail, as it does for JS/TS. It fails when the formatter changes lines next to an unstaged edit. `vp staged` then restores the original state. That is superseded by [ADR 0369](0369-run-the-pre-commit-hook-with-no-backup-stash.md): the check rewrites no staged file, so a refused commit needs no rollback.
- Both `pre-push` checks read the checkout. That is superseded by [ADR 0312](0312-lint-markdown-with-markdownlint-cli2.md): all three `pre-push` checks read it. A lint error in a pushed branch that is not checked out is caught by the required CI check and not by the hook.

## Alternatives

1. **Add `md` to the extension list**: not taken. The list still needs an edit for each new type.
2. **Lint the changed files from the checkout**: not taken. It skips a changed file that is absent from the checkout.
3. **Lint an export of the pushed commit**: not taken. Ignore files and symbolic links change the coverage.

## Authors

Andro Marces

## Links

- [Pull Request #2507](https://github.com/andromarces/agent-loops/pull/2507)
- Partially supersedes [ADR 0022](0022-vite-plus-toolchain-and-npm-distribution.md)
- [ADR 0311: Fail lint on a warning in every entry point](0311-fail-lint-on-a-warning-in-every-entry-point.md)
- [Implementation: toolchain config](../vite.config.mjs)
- [Implementation: pre-push hook](../.vite-hooks/pre-push)
- [ADR Index](README.md)
