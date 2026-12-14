# 0254. Load a backslash package root through a CommonJS bootstrap

## Status

accepted

## Date

2026-12-15

## Context

On macOS 27.3 build 26C60, Node v27.0.0-alpha.0.3.0 rejects an ESM entry URL whose path holds `%5C` with `ERR_INVALID_MODULE_SPECIFIER`. A CommonJS entry in the same directory loads with no error.

OpenCode v0.0.0-dev-1450 uses Bun and turns a `%5C` path segment into `/`. A direct `file://` import fails with ENOENT. A `file:////` entry URL loads the entry module, then relative imports inside the package fail.

`docs/reference/install.md` promises that a POSIX backslash in a directory name is preserved. Issue #2323 sets the decision to fix path handling. The owner recorded that decision on 2026-12-15.

## Decision

1. **Each ESM entry loads through a CommonJS bootstrap.** `src/lib/bootstrap.cjs` registers a `node:module` resolve hook and imports the entry in the same process. Small `.bootstrap.cjs` files sit beside each entry, and `package.json` bin entries name the bootstrap. Bin targets carry a Node shebang and executable mode.
2. **The hook catches one error only.** It catches `ERR_INVALID_MODULE_SPECIFIER` only for a `file:` URL. A bare package specifier returns the real path of Node's resolved target. A relative or absolute specifier requires a real target inside the real package root. It rethrows other errors and original errors when a real path read fails. Node keeps its default format detection, and the bootstrap keeps `process.argv`, exit codes, stdin, signals, stdout, and entry detection unchanged.
3. **Generated targets use bootstrap paths only for a backslash root.** A POSIX root whose real path holds no backslash keeps every rendered command, plugin string, and manifest byte-identical to origin/main. A backslash root renders the bootstrap path for the Claude and Codex hooks, skill CLI line, Copilot hook args, and Antigravity shim. The Antigravity shim requires the bootstrap through `createRequire`.
4. **The OpenCode plugin loads through a backslash-free root alias.** A backslash root renders `parent-guard-bootstrap.ts`. On macOS it imports the package through `/.vol/<device>/<inode>`. A probe confirmed that this form loads the plugin with no load warning. The mutant with the old `%5C` URL fails to load.
5. **The read-only guard graph has no bare package dependency.** `runstate.mjs` loads `state-lock.mjs` on first lock use. The OpenCode plugin import graph then holds only `node:` builtins and local modules. This change keeps the guard reachable through the root alias.
6. **Tests cover both backslash root spellings.** A test starts the `a\b` root through an executable link with an isolated home. In-process tests cover `a\\b` rendering, the resolve hook, a link root into a backslash directory, and an outside dependency store. They skip on Windows. Live checks on macOS run both hooks with a deny input and load the OpenCode plugin with the installed CLI.

## Consequences

- Every bin entry, generated hook, and OpenCode plugin target starts from a backslash package root.
- Hook commands for a backslash root name a `.bootstrap.cjs` file. Other roots keep their exact prior bytes.
- The OpenCode plugin aliases the package root without a backslash on macOS. The Linux `/proc/self/fd` branch is not verified.
- The Linux hook path is not verified.
- A forwarding loader preloaded through `NODE_OPTIONS` resolves the entry before the bootstrap runs. Node reports `TypeError [ERR_INVALID_MODULE_SPECIFIER]` with `must not include encoded "/" or "\" characters`. This limit affects `agent-loop install`, the generated Claude and Codex hooks, and the generated Copilot parent-guard hook. The Antigravity shim and the OpenCode plugin are unaffected.
- Windows skips the backslash root tests because a backslash is a path separator there.

## Alternatives

1. **Refuse backslash package roots before any write.** Rejected. The owner chose to keep the documented preservation guarantee.
2. **Use a symlink alias for the OpenCode plugin.** Rejected. Bun resolves the symlink target to the real path and fails on `%5C`.
3. **Use `file:////` for the OpenCode plugin.** Rejected. It loads the entry module only, then relative imports fail.
4. **Spawn Node from the OpenCode plugin to run the guard.** Rejected. The plugin loads its factory and decision logic in the OpenCode process.

## Authors

Andro Marces

## Links

- [Issue #2323: Live hooks fail from a macOS 27.3 (26C60) backslash package root](https://github.com/andromarces/agent-loops/issues/2323)
- [PR #2329: Load backslash package roots through a CommonJS bootstrap](https://github.com/andromarces/agent-loops/pull/2329)
- Implementation: `src/lib/bootstrap.cjs`, `src/cli.bootstrap.cjs`, `src/entrypoints/copilot.bootstrap.cjs`, `src/hook/parent-guard.bootstrap.cjs`, `src/hook/copilot-parent-guard.bootstrap.cjs`, `src/hook/antigravity-parent-guard.bootstrap.cjs`
- Implementation: `src/install/targets.mjs`, `src/install/templates/opencode/plugins/parent-guard-bootstrap.ts`, `src/install/templates/antigravity/agent-loop-antigravity-parent-guard-bootstrap.mjs`, `src/lib/runstate.mjs`, `package.json`
- Tests: `tests/install/backslash-root.test.mjs`, `tests/install/installer.templates.test.mjs`
