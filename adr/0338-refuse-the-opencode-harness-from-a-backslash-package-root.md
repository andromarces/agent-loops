# 0338. Refuse the OpenCode harness from a backslash package root

## Status

accepted

## Supersedes

This ADR partially supersedes [ADR 0254: Load a backslash package root through a CommonJS bootstrap](0254-load-a-backslash-package-root-through-a-commonjs-bootstrap.md). The replaced part is the promise of an OpenCode plugin target from a backslash package root on Linux and on each other platform with no alias form, which is every platform except macOS and Windows: the side of decision 4 for those platforms, its share of decisions 3 and 6 and of the Consequences, and alternative 1 for that harness on those platforms. Every other decision, consequence, and alternative of ADR 0254 stays in force.

## Date

2026-12-26

## Context

With OpenCode `v2.6.7` on Linux, the plugin did not load from a backslash package root through `/proc/self/fd`, so it denied no edit. The record is in ADR 0254. Linux is the supported case. Each other platform with no alias form, which is every platform except macOS and Windows, is in the same scope. A working form for those platforms would be a third load form, after the plain `file:` URL and the macOS `/.vol` alias. Issue #2586 asks for a load or a refusal.

## Decision

1. **Refuse the install.** `install` with the OpenCode harness selected refuses a package root when its path or its real path holds a backslash. The refusal comes before any write of any harness, and it covers `--dry-run` and the interactive selection. The error names the root, the reason, and two ways out: a package path with no backslash, or the other harnesses.
2. **Platforms.** The refusal applies on each platform with no alias form, so not on macOS and not on Windows.
3. **Remove the Linux branch.** `parent-guard-bootstrap.ts` holds only the macOS `/.vol` alias.
4. **Uninstall is unchanged.** `uninstall` removes an install from such a root.

The reason for the refusal is the cost of a third load form for a rare root.

## Consequences

- A user with a backslash package root on Linux or on another platform with no alias form gets no OpenCode guard and a clear error.
- The other harnesses install from such a root.
- A plugin file that an earlier install wrote from such a root on those platforms stays until `uninstall` removes it, or until a later OpenCode install from a package root with no backslash replaces it. That install replaces the file only when the manifest owns it and it is unchanged. On Linux, the file does not load while it stays.
- A root with no backslash, macOS, and Windows render the same targets, except that the macOS bootstrap plugin holds no Linux branch.

## Alternatives

1. **Add a load form for those platforms.** Not taken. It costs a third load form for a rare root.
2. **Render the plugin and warn.** Not taken. The guard would deny no edit.

## Authors

Andro Marces

## Links

- [Issue #2586: Load the OpenCode parent guard from a backslash package root on Linux](https://github.com/andromarces/agent-loops/issues/2586)
- [Pull request #2606](https://github.com/andromarces/agent-loops/pull/2606)
- [ADR 0254: Load a backslash package root through a CommonJS bootstrap](0254-load-a-backslash-package-root-through-a-commonjs-bootstrap.md)
- Implementation: `src/install/targets.mjs`, `src/install/installer.mjs`, `src/install/commands.mjs`, `src/install/templates/opencode/plugins/parent-guard-bootstrap.ts`
- Tests: `tests/install/opencode-root-refusal.test.mjs`
- [ADR Index](README.md)
