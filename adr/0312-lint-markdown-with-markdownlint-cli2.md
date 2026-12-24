# 0312. Lint Markdown with markdownlint-cli2

## Status

accepted

## Supersedes

This ADR partially supersedes three ADRs. Every other decision in them stays in force.

- [ADR 0022: Run the dev toolchain and Git hooks through Vite+](0022-vite-plus-toolchain-and-npm-distribution.md): decision 1's one toolchain devDependency, decision 3's `vp lint` lint script, decision 5's two `pre-push` checks, and the consequence that one config file and one devDependency replace five devDependencies and two config files.
- [ADR 0310: Format and lint every supported file in the Git hooks](0310-format-and-lint-every-supported-file-in-the-git-hooks.md): decision 2's list of two `pre-push` checks and its sentence that both checks are repo-wide and read the checkout, and the consequence that both `pre-push` checks read the checkout.
- [ADR 0311: Fail lint on a warning in every entry point](0311-fail-lint-on-a-warning-in-every-entry-point.md): decision 2's unchanged commands of `pnpm lint` and the `pre-push` hook.

## Date

2026-12-24

## Context

Oxlint does not lint Markdown, and Oxfmt only formats it. A run of `markdownlint-cli2` 0.25.0 with its default rules on 285 formatted files reported 10371 issues, of which 10331 were `MD013` line length. The other 40 included text that rendered wrong, such as an unescaped `<repo parent>`.

Oxfmt has no option that controls the blank lines of Markdown. Its default output agrees with the enabled rules except in one shape: it removes the blank line between a table and a list that follows it in the same list item, and `MD058` requires that line.

`gitignore: true` reads `.gitignore` files only. A Markdown note that Git ignores through `.git/info/exclude` or `core.excludesFile` then fails lint.

## Decision

1. **Tool.** `markdownlint-cli2` is a devDependency with an exact version. `.markdownlint-cli2.mjs` holds its rules and passes it the existing tracked Markdown files and the untracked Markdown files that no Git exclude source ignores, as literal paths from `git ls-files`. A failed Git call fails the lint. Each entry point runs it with no argument.
2. **Entry points.** `pnpm lint` runs `vp lint` and then `markdownlint-cli2`. The CI lint step runs `pnpm lint`. `pre-push` runs `pnpm exec markdownlint-cli2` after `vp lint`. `pre-commit` does not run it.
3. **Rules.** The default rules apply, with these exceptions:
   - `MD013` is off. Prose has no line length limit, and Oxfmt keeps the line breaks of the author.
   - `MD029` is off. Oxfmt numbers each list, and a list can continue the numbers of an earlier section.
   - `MD038` is off. A code span can quote a literal separator that starts or ends with a space.
   - `MD010` skips code blocks, which can hold verbatim tool output.
   - `MD041` is off for `src/install/templates/`, whose files are fragments with no title.
4. **Formatter agreement.** `fmt` keeps its defaults. In the one conflicting shape, the author puts a paragraph between the table and the list.

## Consequences

- A Markdown violation blocks `pnpm lint`, CI, and a push.
- A `markdownlint-cli2` upgrade that adds a default rule can fail lint. The upgrade pull request must resolve it.
- All three `pre-push` checks read the checkout.

## Alternatives

1. **`markdownlint-cli`**: not taken. It uses the same rules, but its globs and ignores stay on the command line of each entry point.
2. **Oxfmt `proseWrap: "always"` with `MD013` on**: not taken. It rewrites most Markdown files, and a long link or table row still fails the rule.
3. **`MD058` off**: not taken. One passage had the conflict, and a paragraph resolves it.
4. **`gitignore: true`**: not taken. It reads `.gitignore` files only, so it misses `.git/info/exclude` and `core.excludesFile`.

## Authors

Andro Marces

## Links

- [Pull Request #2515](https://github.com/andromarces/agent-loops/pull/2515)
- Partially supersedes [ADR 0022](0022-vite-plus-toolchain-and-npm-distribution.md), [ADR 0310](0310-format-and-lint-every-supported-file-in-the-git-hooks.md), and [ADR 0311](0311-fail-lint-on-a-warning-in-every-entry-point.md)
- [Implementation: Markdown lint config](../.markdownlint-cli2.mjs)
- [Implementation: pre-push hook](../.vite-hooks/pre-push)
- [Implementation: development docs](../docs/reference/development.md)
- [ADR Index](README.md)
