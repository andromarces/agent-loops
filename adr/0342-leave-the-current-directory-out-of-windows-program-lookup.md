# 0342. Leave the current directory out of Windows program lookup

## Status

accepted

## Date

2026-12-26

## Context

On Windows, a program that is started by bare name is searched in the current directory before `PATH`. The runtime starts `git`, `gh`, `powershell.exe`, and the agent CLIs by name, often with a work tree as the current directory, so a file of such a name in a checked-out tree ran in place of the program. With `NoDefaultCurrentDirectoryInExePath` set, the lookup leaves the current directory out. Some shells set it, so the result depended on the caller.

## Decision

1. **One module.** `protectProgramLookup` in `src/lib/program-lookup.mjs` sets `NoDefaultCurrentDirectoryInExePath=1` on Windows, with the marker `AGENT_LOOP_SET_NO_CWD=1`. A value that the caller set, of any content, stays, with no marker. macOS and Linux change nothing.
2. **Entry points.** `src/cli.mjs`, `src/entrypoints/copilot.mjs`, `.vite-hooks/install.mjs`, and `scripts/test-duration.mjs` call it before their first start. Each bootstrap reaches it through the module that it loads. The parent guard hooks, the OpenCode plugin, and `src/lib/turn-tmpdir-remove.mjs` start no program.
3. **No `PATH` lookup in the exec code.** One variable in the environment of the runtime covers every start of the runtime, on every admitted Node version (probe below). A start therefore passes its program name unchanged.
4. **User commands.** `--test-cmd`, `--setup-cmd`, `test-slot`, and `body-lock` commands start through `withCallerLookup`. While the marker is set, it removes the variable and the marker from the environment of the runtime for that one start, and restores both before any other code runs. The command and the lookup of its name then behave as with the environment of the caller. Snapshots and every other start keep the protection.
5. **Inheritance.** Agent CLIs and batch loop children inherit the variable and the marker. A nested `agent-loop` therefore reads the value as set by the runtime, not by the caller, and removes it from its user commands.
6. **Module inside another program.** `.markdownlint-cli2.mjs` runs inside `markdownlint-cli2`, so it changes no environment variable. It starts `git` by the `PATH` file that `programOnPath` names, and fails as not found when `PATH` holds none.

## Probe (2026-12-26)

UTC date. Windows 11 10.0.26320. Node 24.11.0 (libuv 1.51.0) and 26.0.0 (libuv 1.52.1), the oldest versions of `engines`, from the `win-x64` archives of nodejs.org with the published SHA-256, and Node v27.0.0-alpha.0.5.0. execa 10.2.1.

- Stand-ins: a `.exe`, a `.cmd`, and a `.bat` file named `git`, `gh`, `powershell`, and `claude` in a directory, and a `.exe` of each name in a `PATH` directory.
- Starts: `spawnSync`, `execaSync`, and `cmd.exe /d /c`, each with the files in the current directory of the process, in the `cwd` option, and with an `env` option that holds no variable.
- With the variable unset, the three versions gave the same results. `spawnSync` ran the `.exe` stand-in. `execaSync` and `cmd.exe` ran each of the three stand-ins.
- With the variable set in the parent, every start ran the `PATH` program, except `cmd.exe` with its own `env` that lacked the variable: `cmd.exe` reads the variable from its own environment. No start of the runtime passes `cmd.exe` such an environment, because each child environment holds the inherited variables.

## Consequences

- A same-named program in the current directory does not run for a start of the runtime.
- On Windows, a `cmd.exe` shell of an agent CLI runs a program of its current directory only by a path, such as `.\build.cmd`.
- A new entry point that starts a program calls `protectProgramLookup`. A new start of a user command goes through `withCallerLookup`.
- A new start that gives a child an environment without the inherited variables must keep this variable.
- known-limit: a relative `PATH` entry such as `.` still names the current directory.
- known-limit: a user command also loses a value that a user set in an agent shell when the inherited marker is present.

## Alternatives

1. **Resolve every program from `PATH` in the exec code.** Rejected. It repeats the lookup of Node, execa, and `cmd.exe`, and does not reach the starts that a child makes.
2. **Set the variable in the child environment only.** Rejected. The lookups of Node and execa read the environment of the runtime.
3. **Pass the user command an environment without the variable.** Rejected. execa then still reads the variable of the runtime for a name in an argument vector.

## Authors

Andro Marces

## Links

- [Issue #2615: Do not start a same-named program from the current directory on Windows](https://github.com/andromarces/agent-loops/issues/2615)
- [Pull request #2627](https://github.com/andromarces/agent-loops/pull/2627)
- [ADR 0017: Run a test command before each reviewer turn](0017-run-a-test-command-before-each-reviewer-turn.md)
- [ADR 0104: Accept a test-slot command as an argument vector](0104-accept-a-test-slot-command-as-an-argument-vector.md)
- [ADR 0208: Machine-wide lock for one issue or pull request body](0208-machine-wide-lock-for-one-issue-or-pull-request-body.md)
- Implementation: `src/lib/program-lookup.mjs`. Test: `tests/lib/program-lookup.test.mjs`
- [ADR Index](README.md)
