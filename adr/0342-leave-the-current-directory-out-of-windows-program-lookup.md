# 0342. Leave the current directory out of Windows program lookup

## Status

accepted

## Date

2026-12-26

## Context

On Windows, a program that is started by bare name is searched in the current directory before `PATH`. The runtime starts `git`, `gh`, `powershell.exe`, and the agent CLIs by name, often with a work tree as the current directory, so a file of such a name in a checked-out tree ran in place of the program. With `NoDefaultCurrentDirectoryInExePath` set, the lookup leaves the current directory out. Some shells set it, so the result depended on the caller.

## Decision

1. **One module.** `protectProgramLookup` in `src/lib/program-lookup.mjs` sets `NoDefaultCurrentDirectoryInExePath=1` on Windows, with the marker `AGENT_LOOP_SET_NO_CWD=1`, when the environment does not hold the variable. It keeps an existing value, of any content, and adds no marker. An inherited marker stays in the environment of the runtime, also beside a changed caller value, and `withCallerLookup` then hides only the marker from the user command. macOS and Linux change nothing.
2. **Entry points.** An entry is a tracked file that a person, Git, a package manager script, or an agent CLI runs directly as a process, and that starts a program, or starts a tool that starts one. Files under `node_modules`, the generated `.vite-hooks/_` files, GitHub workflow steps, test files, and modules that load inside another program are not entries. `src/cli.mjs`, `src/entrypoints/copilot.mjs`, `.vite-hooks/install.mjs`, and `scripts/test-duration.mjs` call `protectProgramLookup` before their first start. Each bootstrap reaches it through the module that it loads. The parent guard hooks and `src/lib/turn-tmpdir-remove.mjs` start no program. `.vite-hooks/pre-commit` and `.vite-hooks/pre-push` run under `sh -e`, in a process that no installer protects, and a shell file cannot import the module. Each therefore starts with this line:

   ```sh
   [ "$OS" != Windows_NT ] || env | grep -qi ^NoDefaultCurrentDirectoryInExePath= || export NoDefaultCurrentDirectoryInExePath=1
   ```

   On Windows, it sets the variable, with no marker, unless the environment holds the name in any spelling, an empty value included. macOS and Linux change nothing.

3. **No `PATH` lookup in the exec code.** One variable in the environment of the runtime covers every start of the runtime except a user command, on every admitted Node version (probe below). A start therefore passes its program name unchanged.
4. **User commands.** `--test-cmd`, `--setup-cmd`, `test-slot`, and `body-lock` commands start through `withCallerLookup`. On Windows with the marker present, it removes the marker from the environment of the runtime for that one start, and the variable only when its value is exactly `1`, the value that the runtime sets. It restores them before any other code runs. A variable of any other value is the caller's: it stays, in its spelling. Without the marker, and off Windows, nothing changes. Snapshots and every other start keep the protection.
5. **Inheritance.** Agent CLIs and batch loop children inherit the variable, and the marker when the runtime holds it. A nested `agent-loop` keeps both and applies Decision 4 to its user commands. A caller value is therefore a value that differs from `1`, or any value with no marker. Under an inherited marker, a caller's `1` cannot be told from the runtime's `1`, so it counts as the runtime's. This is accepted, because the entry points set exactly `1`.
6. **Module inside another program.** `.markdownlint-cli2.mjs` runs inside `markdownlint-cli2`, so it changes no environment variable. It starts `git` by the `PATH` file that `programOnPath` names, and fails as not found when `PATH` holds none.

## Probe (2026-12-26)

UTC date. Windows 11 10.0.26320. Node 24.11.0 (libuv 1.51.0) and 26.0.0 (libuv 1.52.1), the oldest versions of `engines`, from the `win-x64` archives of nodejs.org with the published SHA-256, and Node v27.0.0-alpha.0.5.0. execa 10.2.1.

- Stand-ins: a `.exe`, a `.cmd`, and a `.bat` file named `git`, `gh`, `powershell`, and `claude` in a directory, and a `.exe` of each name in a `PATH` directory.
- Starts: `spawnSync`, `execaSync`, and `cmd.exe /d /c`, each with the files in the current directory of the process, in the `cwd` option, and with an `env` option that holds no variable.
- With the variable unset, the three versions gave the same results. `spawnSync` ran the `.exe` stand-in. `execaSync` and `cmd.exe` ran each of the three stand-ins.
- With the variable set in the parent, every start ran the `PATH` program, except `cmd.exe` with its own `env` that lacked the variable: `cmd.exe` reads the variable from its own environment. Of the starts of the runtime, only a user command (Decision 4) can pass `cmd.exe` such an environment.

## Consequences

- A same-named program in the current directory does not run for a start of the runtime other than a user command.
- On Windows, a `cmd.exe` shell of an agent CLI runs a program of its current directory only by a path, such as `.\build.cmd`.
- A new entry point that starts a program calls `protectProgramLookup`, or, for a shell file, starts with the line of Decision 2. A new start of a user command goes through `withCallerLookup`.
- A new start that gives a child an environment without the inherited variables must keep this variable.
- known-limit: a relative `PATH` entry such as `.` still names the current directory.
- known-limit: under an inherited marker, a user command does not receive a caller's `1`.

## Alternatives

1. **Resolve every program from `PATH` in the exec code.** Rejected. It repeats the lookup of Node, execa, and `cmd.exe`, and does not reach the starts that a child makes.
2. **Set the variable in the child environment only.** Rejected. The lookups of Node and execa read the environment of the runtime.
3. **Pass the user command an environment without the variable.** Rejected. execa then still reads the variable of the runtime for a name in an argument vector.

## Authors

Andro Marces

## Links

- [Issue #2615: Do not start a same-named program from the current directory on Windows](https://github.com/andromarces/agent-loops/issues/2615)
- [Pull request #2627](https://github.com/andromarces/agent-loops/pull/2627)
- [ADR 0003: GitHub Copilot CLI session entry point and parent guard](0003-copilot-session-entrypoint-and-parent-guard.md)
- [ADR 0017: Run an operator test command before each reviewer turn](0017-run-a-test-command-before-each-reviewer-turn.md)
- [ADR 0022: Run the dev toolchain and Git hooks through Vite+](0022-vite-plus-toolchain-and-npm-distribution.md)
- [ADR 0028: End the Windows process tree of a child when the runtime exits](0028-end-the-windows-process-tree-when-the-runtime-exits.md)
- [ADR 0036: Bound every snapshot-path read and end the evidence snapshot on a second cancel](0036-bound-every-snapshot-path-read-and-end-the-evidence-snapshot-on-a-second-cancel.md)
- [ADR 0039: Gate full-suite test runs with a machine-wide test slot](0039-machine-wide-test-slot.md)
- [ADR 0040: Run the test command in a test slot and route child full suites through the wrapper](0040-run-the-test-command-in-a-test-slot.md)
- [ADR 0044: Route a targeted run through the test slot while any slot is held](0044-route-a-targeted-run-through-the-test-slot-while-a-slot-is-held.md)
- [ADR 0046: Default the test slot count to one](0046-default-the-test-slot-count-to-one.md)
- [ADR 0104: Accept a test-slot command as an argument vector](0104-accept-a-test-slot-command-as-an-argument-vector.md)
- [ADR 0106: Run several issue loops in one foreground batch](0106-foreground-batch-scheduling.md)
- [ADR 0133: Drop the Husky hooks-path migration from the prepare guard](0133-drop-the-husky-hooks-path-migration.md)
- [ADR 0201: Record the cause of a failed batch setup command](0201-record-the-cause-of-a-failed-batch-setup-command.md)
- [ADR 0208: Hold a machine-wide lock for one issue or pull request body](0208-machine-wide-lock-for-one-issue-or-pull-request-body.md)
- [ADR 0236: Name the body-lock release outcome on stderr from the outcome channel](0236-name-the-body-lock-release-outcome-on-stderr-from-the-outcome-channel.md)
- [ADR 0238: Add an append mode to body-lock](0238-add-an-append-mode-to-body-lock.md)
- [ADR 0254: Load a backslash package root through a CommonJS bootstrap](0254-load-a-backslash-package-root-through-a-commonjs-bootstrap.md)
- [ADR 0263: Omit the tail of a passing test run from model payloads](0263-omit-the-tail-of-a-passing-test-run-from-model-payloads.md)
- [ADR 0271: Add a file input to the body-lock append form](0271-add-a-file-input-to-the-body-lock-append-form.md)
- [ADR 0310: Format and lint every supported file in the Git hooks](0310-format-and-lint-every-supported-file-in-the-git-hooks.md)
- [ADR 0311: Fail lint on a warning in every entry point](0311-fail-lint-on-a-warning-in-every-entry-point.md)
- [ADR 0312: Lint Markdown with markdownlint-cli2](0312-lint-markdown-with-markdownlint-cli2.md)
- [ADR 0321: Accept an empty row as a separator in a body-lock append file](0321-accept-an-empty-row-as-a-separator-in-a-body-lock-append-file.md)
- [ADR 0335: Count an empty line after its appended row as a first-read line](0335-count-an-empty-line-after-its-appended-row-as-a-first-read-line.md)
- Implementation: `src/lib/program-lookup.mjs`. Tests: `tests/lib/program-lookup.test.mjs`, `tests/vite-hooks/hooks.test.mjs`, `tests/vite-hooks/install.test.mjs`, `tests/scripts/test-duration.test.mjs`, `tests/markdownlint-cli2.test.mjs`
- [ADR Index](README.md)
