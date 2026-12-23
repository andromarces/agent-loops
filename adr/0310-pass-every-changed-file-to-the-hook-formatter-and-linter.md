# 0310. Pass every changed file to the hook formatter and linter

## Status

accepted

## Supersedes

This ADR partially supersedes [ADR 0022: Run the dev toolchain and Git hooks through Vite+](0022-vite-plus-toolchain-and-npm-distribution.md). The replaced part is decision 5's JS/TS-only file selection in the `pre-commit` and `pre-push` hooks. The rest of decision 5 stays in force: `pre-commit` formats and does not lint, and `pre-push` checks formatting repo-wide.

## Date

2026-12-24

## Context

Both hooks held a list of JS/TS extensions. Oxfmt also formats Markdown, YAML, and JSON, so a formatting error in those files passed `pre-commit` and failed at `pre-push`. A fixed list also misses each file type that a later Oxfmt or Oxlint release supports.

Both tools ignore an unsupported file that is passed with a supported one. When no passed file is supported, each exits non-zero unless `--no-error-on-unmatched-pattern` is set.

## Decision

1. **Format on commit.** The `staged` rule in `vite.config.mjs` is `"*": "vp fmt --no-error-on-unmatched-pattern"`.
2. **Lint on push.** `pre-push` passes every added, copied, modified, or renamed file of the pushed range to `vp lint --no-error-on-unmatched-pattern`.
3. **Bounded batches.** `xargs -s 6000` splits the file list, because `cmd.exe` runs the `vp` shim on Windows and refuses a command line over 8191 characters.
4. **The tool selects.** The hooks hold no extension list. Oxfmt and Oxlint select the types they support.

## Consequences

- `pre-commit` formats staged Markdown, YAML, and JSON.
- A `vite-plus` upgrade that adds a file type extends the hooks with no config change.
- A commit or push that holds only unsupported files or only deletions passes both file-selecting steps.
- Oxfmt still skips lockfiles.

## Alternatives

1. **Add `md` to the list**: not taken. The list still needs an edit for each new type.

## Authors

Andro Marces

## Links

- [Pull Request #2507](https://github.com/andromarces/agent-loops/pull/2507)
- Partially supersedes [ADR 0022](0022-vite-plus-toolchain-and-npm-distribution.md)
- [Implementation: toolchain config](../vite.config.mjs)
- [Implementation: pre-push hook](../.vite-hooks/pre-push)
- [ADR Index](README.md)
