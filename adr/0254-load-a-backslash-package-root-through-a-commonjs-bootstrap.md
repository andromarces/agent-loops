# 0254. Load a backslash package root through a CommonJS bootstrap

## Status

partially-superseded

Partially superseded by [ADR 0338: Refuse the OpenCode harness from a backslash package root](0338-refuse-the-opencode-harness-from-a-backslash-package-root.md). The superseded parts apply to an OpenCode plugin target from a backslash package root on Linux and on each other platform with no alias form, which is every platform except macOS and Windows:

- Decision 3's rule that a backslash root renders targets, for the OpenCode plugin. Superseded by [ADR 0338](0338-refuse-the-opencode-harness-from-a-backslash-package-root.md).
- Decision 4's rule that a backslash root renders `parent-guard-bootstrap.ts`, on Linux and on each other platform with no alias form. Superseded by [ADR 0338](0338-refuse-the-opencode-harness-from-a-backslash-package-root.md).
- Decision 6's tests of the backslash root spellings, for the OpenCode plugin target on Linux and on each other platform with no alias form. Superseded by [ADR 0338](0338-refuse-the-opencode-harness-from-a-backslash-package-root.md).
- The consequence that every OpenCode plugin target starts from a backslash package root, with its Linux exception. Superseded by [ADR 0338](0338-refuse-the-opencode-harness-from-a-backslash-package-root.md).
- The consequence on the Linux `/proc/self/fd` branch of the plugin. Superseded by [ADR 0338](0338-refuse-the-opencode-harness-from-a-backslash-package-root.md).
- Alternative 1's rejection of a refusal, for the OpenCode harness on Linux and on each other platform with no alias form. Superseded by [ADR 0338](0338-refuse-the-opencode-harness-from-a-backslash-package-root.md).

Every other decision, consequence, and alternative stays in force. The parts in force include the macOS alias of decision 4, the bootstrap targets of every other harness, and the dated probe record.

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

- Every bin entry, generated hook, and OpenCode plugin target starts from a backslash package root. Exception: on Linux, the plugin target did not load with OpenCode `v2.6.7`. The OpenCode plugin target on Linux and on each other platform with no alias form is superseded by [ADR 0338](0338-refuse-the-opencode-harness-from-a-backslash-package-root.md): the install is refused.
- Hook commands for a backslash root name a `.bootstrap.cjs` file. Other roots keep their exact prior bytes.
- The OpenCode plugin aliases the package root without a backslash on macOS. The Linux `/proc/self/fd` branch failed a live probe with OpenCode `v2.6.7`: the plugin did not load, and it denied no edit. The Linux branch is superseded by [ADR 0338](0338-refuse-the-opencode-harness-from-a-backslash-package-root.md): it is removed, and the install is refused on Linux and on each other platform with no alias form.
- The Linux hook path is not verified.
- A forwarding loader preloaded through `NODE_OPTIONS` resolves the entry before the bootstrap runs. Node reports `TypeError [ERR_INVALID_MODULE_SPECIFIER]` with `must not include encoded "/" or "\" characters`. This limit affects `agent-loop install`, the generated Claude and Codex hooks, and the generated Copilot parent-guard hook. The Antigravity shim and the OpenCode plugin are unaffected.
- Windows skips the backslash root tests because a backslash is a path separator there.

### Linux live probe of the OpenCode plugin, 2026-12-25

Item "OpenCode plugin root alias on Linux (live)" of [issue #707](https://github.com/andromarces/agent-loops/issues/707), sources #2323 and PR #2329.

- Host: Ubuntu 26.04.1 LTS on GitHub Actions `ubuntu-latest`, runner image `ubuntu26` version `20261214.36.1`, kernel `7.0.0-1024-azure`, Node `v24.24.0`, pnpm `12.21.0`, git `2.56.1`, npm `11.21.3`, strace `6.19`, OpenCode `v2.6.7` (`@opencode/cli`), product commit `140133d6464de99512496a5ca3302cba3f6855f1`.
- Setup: a package root named `a\b` (bytes `61 5c 62`) on ext4, with `execa` `10.2.1` and `yaml` `2.9.1` installed in it. `agent-loop install --harness opencode` ran through a link to `src/cli.bootstrap.cjs` into an isolated home, exit code 0, and wrote `parent-guard.ts`, rendered from the template `parent-guard-bootstrap.ts`. A local mock provider on loopback, with a dummy key, returned a `write` call. The session became the parent of an active run through `agent-loop role dispatch` with a scripted `claude` stand-in, and the run state named that session.
- Result: the plugin did not load. OpenCode logged `failed to load plugin` with `ENOENT reading "<temp>/c/pkg/a/b/src/hook/opencode-plugin.mjs"`. The `strace` shows the open of `a\b/`, the opens under `/proc/self/fd/<n>/src`, and then an `openat` of the `a/b` path that returned `ENOENT`. The edit from the active parent session was applied, not denied.
- Controls on the `a\b` root: a session with no active run edited the file. A mutant that imports by the `%5C` file URL failed to load with the same line, and its edit was applied.
- Controls on a root with no backslash: the installed plugin loaded and denied the edit with the guard message, the file kept its bytes, and a session with no active run edited the file. The bootstrap form of the plugin, pointed at that root, loaded through `/proc/self/fd` and denied the edit.
- Also observed in run 51847304657: each of the 4 tested dispatches through `<root>/src/cli.bootstrap.cjs` of the `a\b` root left its `al-*` turn directory and logged `turn temporary directory not removed`. The dispatches of the plain-root plugin controls also used that executable. A direct `node <root>/src/lib/turn-tmpdir-remove.mjs` from the `a\b` root exited 1 with `ERR_INVALID_MODULE_SPECIFIER`.
- Runs: four, each one attempt. Run 51846250763 ran on kernel `7.0.0-1021-aws`, and the other three on `7.0.0-1024-azure`. The quoted result is [run 51847304657](https://github.com/andromarces/agent-loops/actions/runs/51847304657). [Run 51845954671](https://github.com/andromarces/agent-loops/actions/runs/51845954671) stopped at the install, because `node <root>/src/cli.mjs`, which is not a bin entry, exited with `ERR_INVALID_MODULE_SPECIFIER`. [Run 51846250763](https://github.com/andromarces/agent-loops/actions/runs/51846250763) stopped at the install with `Cannot find package 'execa'`. [Run 51847109927](https://github.com/andromarces/agent-loops/actions/runs/51847109927) gave the same load failure and applied edit, with no control on a root with no backslash.
- Limits: a mock provider, a scripted stand-in for the dispatched worker, and no hook of another harness was run.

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
