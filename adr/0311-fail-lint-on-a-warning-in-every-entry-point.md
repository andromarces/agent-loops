# 0311. Fail lint on a warning in every entry point

## Status

partially-superseded

Partially superseded by [ADR 0312: Lint Markdown with markdownlint-cli2](0312-lint-markdown-with-markdownlint-cli2.md). The superseded part is:

- Decision 2's unchanged commands of `pnpm lint` and the `pre-push` hook. Superseded by [ADR 0312](0312-lint-markdown-with-markdownlint-cli2.md): each also runs `markdownlint-cli2`. The shared Oxlint config and its effect stay in force.

Every other decision and consequence stays in force.

## Supersedes

This ADR partially supersedes [ADR 0022: Run the dev toolchain and Git hooks through Vite+](0022-vite-plus-toolchain-and-npm-distribution.md). The replaced parts are decision 2's statement that the `lint` block is empty and keeps the tool defaults, and the consequence that a warning does not fail the run. The `fmt` block stays empty, and every other decision and consequence stays in force.

## Date

2026-12-24

## Context

`vp lint` reports an Oxlint rule violation as a warning and exits 0 by default. `pnpm lint`, the CI lint step, and the `pre-push` hook each ran it with no severity option, so a violation such as `no-debugger` passed all three. Only an error failed them. Two `no-unused-vars` warnings reached `main` in #2474.

`vp lint --help` lists `--deny-warnings`, and the `lint.options` block of `vite-plus` 1.11.1 accepts `denyWarnings`. A probe of `export function f() { debugger; }` exited 0 with the default config and 1 with `denyWarnings: true`.

## Decision

1. `vite.config.mjs` sets `lint: { options: { denyWarnings: true } }`. This is the one shared setting. `fmt` stays empty.
2. `pnpm lint` (`vp lint`), the CI lint step (`pnpm lint`), and the `pre-push` hook (`pnpm exec vp lint`) keep their commands. That is superseded by [ADR 0312](0312-lint-markdown-with-markdownlint-cli2.md): each also runs `markdownlint-cli2`. All three read the same config, so a warning fails each of them and they cannot differ.
3. No other rule or category is enabled.

## Consequences

- A `vite-plus` upgrade that adds a default rule can fail lint. The upgrade pull request must resolve it.
- A warning blocks `pnpm lint`, CI, and a push, in place of the former default where a warning passed.
- The clean repository passes all three.

## Alternatives

1. **A package script with `--deny-warnings`**: not needed once the config setting works. A flag outside the config leaves a caller that can omit it.
2. **Deny each rule on the command line**: rejected. It changes rules, and a new default rule would still warn.

## Authors

Andro Marces

## Links

- Partially supersedes [ADR 0022](0022-vite-plus-toolchain-and-npm-distribution.md)
- [ADR 0310: Format and lint every supported file in the Git hooks](0310-format-and-lint-every-supported-file-in-the-git-hooks.md)
- [Issue #2508](https://github.com/andromarces/agent-loops/issues/2508)
- [Pull Request #2510](https://github.com/andromarces/agent-loops/pull/2510)
- [Implementation: toolchain config](../vite.config.mjs)
- [Implementation: development docs](../docs/reference/development.md)
- [ADR Index](README.md)
