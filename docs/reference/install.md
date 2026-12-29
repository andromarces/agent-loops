# Installation

## Requirements

- Node.js `^24.11.0 || >=26.0.0` (24.11.0 or later on the 24 line, or 26.0.0 or later)
- Git 2.36.0 or later, the first release with `git worktree list -z` (the target `--cwd`
  must be inside a Git work tree)
- GitHub CLI (`gh`), installed and authenticated. The PR gate, `--require-ci`, and the
  `batch` commands that read or write GitHub (`batch start`, `batch resume`,
  `batch audit start`, `batch audit resume`, and `batch audit approve`) call it.
- Installed and authenticated CLI agents (see [Harness CLI versions](#harness-cli-versions) for the version floors)

The six `--harness` names are `claude`, `codex`, `opencode`, `copilot`, `antigravity`, and
`muse`. The Antigravity adapter kind is also accepted as `agy` in `--worker`, `--reviewer`,
and `--orchestrator`, but `--harness agy` is refused.

pnpm is required only for development in a clone, not for a registry install.

The package `engines.node` range
follows the `vite-plus` range but drops the Node 22 line. On a Node version outside
it, npm warns, and with `engine-strict` set the install fails.

### Harness CLI versions

This table lists the minimum harness CLI version that the runtime depends on,
the feature that sets the floor, and its source. A row with no known floor has
no stated minimum: no code comment, ADR, or reference page records a version at
which a feature that the adapter uses became available.

| Harness                 | Minimum version | Feature that sets the floor                                                                                                                                                                | Source                                                                                                                      |
| ----------------------- | --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| Claude Code             | 2.1.198         | On a read-only turn, `CLAUDE_CODE_DISABLE_EXPLORE_PLAN_AGENTS` disables the built-in Explore and Plan subagents, so plan mode reads files directly. An older version ignores the variable. | The adapter comment in `src/agents/claude.mjs`; [Read-only subagent fan-out](reviewer-safety.md#read-only-subagent-fan-out) |
| Codex CLI               | No known floor  | None stated. The `apply_patch` parent guard passed on 0.156.0-alpha.14, which the guard page records as a known-good runtime, not a stable minimum.                                        | [Parent guard details](parent-guard.md)                                                                                     |
| Antigravity CLI (`agy`) | No known floor  | None stated.                                                                                                                                                                               | No code comment, ADR, or reference page states a minimum.                                                                   |
| OpenCode                | No known floor  | None stated. The supported agent is OpenCode v2 (`@opencode/cli`), and the oldest recorded release is v2.0.0, but neither is stated as a minimum.                                          | [Architecture and supported agents](architecture.md#supported-agents); [Session resume](session-resume.md)                  |
| GitHub Copilot CLI      | No known floor  | None stated. The adapter relies on the pre-assigned session id in the `result` event, which 1.0.95 repeats; older versions are not recorded.                                               | [ADR 0003](https://github.com/andromarces/agent-loops/blob/main/adr/0003-copilot-session-entrypoint-and-parent-guard.md)    |
| Muse Code (`muse`)      | No known floor  | None stated.                                                                                                                                                                               | No code comment, ADR, or reference page states a minimum.                                                                   |

## Install

Install the CLI globally:

```bash
npm install -g @andromarces/agent-loops
# or
pnpm add -g @andromarces/agent-loops
```

Set up the harness entry points and parent guards at user scope:

```bash
agent-loop install
```

For Muse Code, install writes the skill at
`<config home>/muse/skills/agent-loop/SKILL.md` and the parent guard entry in
`<config home>/muse/settings.json`, where the config home is `XDG_CONFIG_HOME`
when it is a non-empty absolute path, else `~/.config`. Muse clears the hook
environment and does not pass `AGENT_LOOP_RUNS_ROOT`, so the hook command
embeds the runs root resolved at install time. Changing `AGENT_LOOP_RUNS_ROOT`
after install requires running `agent-loop install --harness muse` again.

The prompt lists every harness as a checkbox. Space toggles the highlighted
harness, Up and Down move the highlight, and Enter confirms. Ctrl+C or Ctrl+D
cancels the list, and on Windows Ctrl+Z also cancels it. Detected harnesses
start checked. `TERM=dumb`, a standard output that is not a terminal, or a
terminal that cannot switch raw mode on and off selects the numbered prompt
instead.

Probe record of the harness prompt, 2026-12-25: Terminal 2.15 on macOS 26.7.3
build 25G342, GitHub Actions `macos-latest`, Node v26.15.1, commit `140133d6`,
with only the Codex CLI and Copilot CLI detected. With `TERM=dumb`, the numbered
prompt ran: menu number 4 selected `copilot`, 1 selected `claude`, on uninstall
2 removed `codex`, and 6 exited 1 with `No harness at position 6.` and no file
change. With `TERM=xterm-256color`, the checkbox list ran: the arrows, Space,
and Enter wrote or removed the checked set, Ctrl+C exited 130, and Ctrl+D exited
1, both with no file change
([run](https://github.com/andromarces/agent-loops/actions/runs/51847993026)).
No iTerm2 3.7.10 case ran, and each captured launch timeout shows the macOS
first-open dialog on screen.

`install` detects the harness CLIs on `PATH`, preselects them, and writes the
entry point and guard for each selected harness. It is interactive; pass
`--harness <list> --yes` for scripts, and `--dry-run` to print the planned
writes without changing anything. A second run with the same package makes no
change. Install matches each new target to the manifest's recorded targets by
canonical identity: the native real path of the nearest existing ancestor with
the remaining segments appended as spelled. Native realpath returns the on-disk
case of existing components, so a symlink, junction, or case-only spelling of
the same existing directory matches its recorded target, keeps the original
backup and user-edit protection, and replaces one settings entry instead of
adding a second. Two distinct directories that differ only in case on a
case-sensitive Windows directory stay distinct and are installed and removed
separately; a path whose tail does not exist keeps that tail as spelled. Hard
links, separate mounts of one volume under two names, and a link retargeted
between two installs are outside that identity. A recorded target that a new install no longer
includes, such as after a changed `XDG_CONFIG_HOME` or `COPILOT_HOME`, stays
recorded for uninstall. `agent-loop uninstall` removes only the files and
settings entries the install recorded, and restores a file that install changed
when the file is otherwise unchanged.

Probe record of the `PATH` detection, 2026-12-25: macOS 26.7.3 build 25G342 on
GitHub Actions `macos-latest`, Node v26.15.1, commit `fb722f48`, 23 `PATH`
entries. After `sudo purge`, the first `detectHarnesses()` call of a new `node`
process took 0.68 to 27.94 ms (40 samples, median 1.10 ms) and returned all five
installed CLIs. The code holds no time bound for the detection
([run 1](https://github.com/andromarces/agent-loops/actions/runs/51817783420),
[run 2](https://github.com/andromarces/agent-loops/actions/runs/51818085684)).

Install applies a harness guard before its entry point, and
if a write fails part way through it records the writes that completed, so
`uninstall` still removes or restores them. It leaves a target in place when it
cannot remove or restore it safely; see [Uninstall skips](#uninstall-skips). If
`~/.agent-loops` exists as a regular file, `install` and `uninstall` both stop
with an error and change nothing, on every platform. Move or remove the file,
then run the command again.

`--verbose` on `install` and `uninstall` turns on debug-level logging.

A real `install` or `uninstall` holds the lock file `~/.agent-loops.lock` (beside
`~/.agent-loops`, under `AGENT_LOOP_HOME` when set), so two commands on one home
contend whatever their `TMPDIR` or `TEMP` values are. The lock is released when the
command ends, so a full `uninstall` leaves the home empty. A crash leaves a stale
lock that the next command removes once its owner process is dead. A dry run takes
no lock and writes nothing.

If lstat of the home reports ENOENT, `uninstall`
returns at once without a lock. It reports nothing to remove, writes nothing,
and exits 0, so it never creates the home. This includes a Windows path that cannot
name a directory, which reports nothing to remove and no error. See [ADR 0025](https://github.com/andromarces/agent-loops/blob/main/adr/0025-lock-the-install-manifest-beside-the-home.md).

`install` must run from an install whose package location survives an upgrade: a
global install, a project install, or a linked clone. It writes the package
location as an absolute path into every entry point and guard. The `npx`,
`pnpm dlx`, `yarn dlx`, and `bunx` runners place the package in a cache or
temporary directory. The runner or the system can delete that directory. When
`install` detects its own package root inside that directory, it refuses. The
message asks for a global install first. The check covers the `.bunx-<uid>` cache
that bunx uses on Linux, under `<home>/.bun/install/cache` or
`BUN_INSTALL_CACHE_DIR`, and, on Windows, `%LOCALAPPDATA%\bun-temp`.

`install` also refuses, before it writes any file, a package root that holds a
character the generated files cannot encode: a double quote, a dollar sign, a
backtick, a percent sign, or a control character. The guard
command and the skill CLI line are shell double-quoted strings; the Muse hook
command single-quotes its runs root on POSIX and is quote-free on Windows, where
a path that is not plain uses a base64 Node loader. The OpenCode
plugin puts the instructions path in a JavaScript string literal, so such a root
would either break the file or run a different path. Move the package to a path
without these characters, then run `install` again. A backslash in a POSIX
directory name is preserved: a run of two or more backslashes is doubled in
double-quoted shell words, single-quoted Muse runs-root words keep every byte,
and the plugin string escapes each backslash.

A backslash root runs the generated hook commands, including the Muse hook
command on POSIX, the batch child, and the turn-directory
remover through a CommonJS bootstrap. On macOS
the OpenCode plugin imports the package through a backslash-free root alias. On Linux and
on each other platform with no alias form, which is every platform except macOS and
Windows, `install` refuses the OpenCode harness when the package root or its real path
holds a backslash, because OpenCode cannot load the plugin from such a root. The refusal
also covers `--dry-run`, and it happens before any write of any harness. Move the package
to a path with no backslash, or select the other harnesses. `uninstall` still removes an
OpenCode install from such a root. See
[ADR 0254](https://github.com/andromarces/agent-loops/blob/main/adr/0254-load-a-backslash-package-root-through-a-commonjs-bootstrap.md)
and
[ADR 0338](https://github.com/andromarces/agent-loops/blob/main/adr/0338-refuse-the-opencode-harness-from-a-backslash-package-root.md).

### Preloaded loader in NODE_OPTIONS

A package root with a POSIX backslash fails when a forwarding loader preloaded through
`NODE_OPTIONS` resolves the entry first. Node reports
`TypeError [ERR_INVALID_MODULE_SPECIFIER]: Invalid module "<path>" must not include encoded "/" or "\" characters imported from <parent>`.
The CommonJS bootstrap cannot catch that error because Node runs the loader before the bootstrap.
This limit affects `agent-loop install`, the generated Claude, Codex, and Muse hooks, and the generated Copilot parent-guard hook.
The Antigravity shim and the OpenCode plugin are unaffected.
Unset `NODE_OPTIONS`, then run the affected command again.

The `bunx` layout is observed on macOS with bun 1.2.20 and on Windows 11 with bun 1.3.8. The `yarn dlx` layout is observed on macOS with yarn 4.9.2. The `dlx` command is unavailable in yarn 1.22.22 on macOS. On Windows 11 with yarn 4.9.2 and its PnP linker, the `yarn dlx` suffix is observed as `.yarn/cache/<package>.zip/node_modules/<package>` below `xfs-<hex>/dlx-<pid>`. On Linux (Ubuntu 26.04.1 LTS, Node v24.24.0, #707), `npx` used `<home>/.npm/_npx/<hash>/node_modules`, `pnpm dlx` used `<home>/.cache/pnpm/dlx/<hash>/<id>/node_modules/.pnpm/...`, and `yarn dlx` (yarn 4.9.2) used `/tmp/xfs-<hex>/dlx-<pid>/.yarn/cache`. `bunx` (bun 1.5.0) used its default `<home>/.bun/install/cache/.bunx-<uid>/...`; `BUN_INSTALL_CACHE_DIR` changes that location, and Bun 1.5.0 was not observed on macOS. The probe logs are in [ADR 0105](https://github.com/andromarces/agent-loops/blob/main/adr/0105-keep-probe-evidence-in-the-linked-issue-or-adr.md#package-root-layout-probes); the Linux evidence is in [#707](https://github.com/andromarces/agent-loops/issues/707).

A `%TEMP%` that is an 8.3 short path or a junction (#709) was probed on Windows 11 Pro Insider Preview 10.0.26320.10270, Node v27.0.0-alpha.0.4.0, yarn 4.9.2, bun 1.3.8, commit 1341d600, with a probe copy of the package packed from that commit. Under the plain, the 8.3 short, and the junction spelling of one temporary root, `yarn dlx` placed its package at `<temp>/xfs-<hex>/dlx-<pid>/.yarn/cache/@andromarces-agent-loops-file-<hash>-<hash>.zip/node_modules/@andromarces/agent-loops`, and `bunx` placed its package at `<temp>/bunx-<uid>-agent-loop@tarball@<hash>/node_modules/agent-loop`. The child printed `os.tmpdir()` equal to the spelling that was set. Under the junction, both package roots held the real long spelling of the temporary root, while `os.tmpdir()` held the junction spelling. `agent-loop install --harness claude --dry-run` exited 1 with the refusal line in all six runs. Inside an adapter turn, `install` also checks the temporary
directories that the turn inherited. `AGENT_LOOP_INHERITED_TMPDIR` lists them as
a JSON array of absolute paths, so the refusal holds there too. A value that is
present but is not such a list makes `install` refuse every root. `uninstall` reads only the
manifest and the harness files, so it still removes them after the package is
gone.

A pnpm install resolves the package into a version-named virtual store entry, so
the resolved path does not survive an upgrade. `install` writes a
version-independent link when one resolves to the installed package, and checks
each candidate before using it. When none resolves, it writes the resolved store
entry unchanged. That path still names a version and breaks after a pnpm upgrade,
so `install` warns with the path and asks to run `install` again after the
upgrade.

- A pnpm 12 global install puts the store entry in an install directory and keeps a
  hash-named symlink beside that directory, which the `agent-loop` bin shim calls, so
  `install` writes it.
- A pnpm 10 install puts its store directory beside the `node_modules` it links the
  package under, which `pnpm root -g` reports, so `install` writes that link.
- A pnpm 12 project install on Windows links the package from a global store whose path
  names no project. The project `node_modules/.pnpm` directory holds no store entry there.
  `install` writes the project link instead, which the bin shim calls.
- A pnpm 12 project install on macOS links the package into the project
  `node_modules/.pnpm` directory, which holds a version-named entry. `install` writes the
  project link there too, so the rendered path carries no version.

An upgrade repoints every one of them. An npm global install, a clone, and a linked
package have no version in their root and render unchanged. A layout with no link
that resolves to the package renders the version-named store entry unchanged, with
the warning above. See [Upgrade](#upgrade) for the step after an upgrade.

The pnpm 12 project layout is verified end to end on Windows 11 with pnpm 12.8.1, on macOS 27.2 with pnpm 12.10.1, and on Linux (Ubuntu 26.04.1 LTS, runner image `ubuntu-26.04` version 20261214.36.1, Git 2.56.1, Node v24.24.0, pnpm 12.21.0, commit 1341d600cee75a83e4818eb1636efc544da65814) (issue #340). On Linux, a project install of the packed package at 0.10.0 rendered `node "<project>/node_modules/@andromarces/agent-loops/src/hook/parent-guard.mjs"`, and the command exited 0. The rendered command kept the stable project link with no version. pnpm keyed the resolved virtual store entry by the tarball locator: at 0.10.0 its directory name came from the tarball name and held 0.10.0. After an upgrade to a second packed version, 0.10.1, the command exited 0. The project dependency was then removed and 0.10.1 was added again, and `pnpm store prune` removed 1 file (1179 bytes) and 1 package; the command exited 0 after the prune with 0.10.1 installed (<https://github.com/andromarces/agent-loops/actions/runs/51425863515>). A project on a UNC share is not verified. The probe logs are in [ADR 0105](https://github.com/andromarces/agent-loops/blob/main/adr/0105-keep-probe-evidence-in-the-linked-issue-or-adr.md#package-root-layout-probes).

Install the entry points for two harnesses without a prompt, then remove them:

```bash
agent-loop install --harness claude,codex --yes
agent-loop uninstall
```

### Upgrade

Upgrade the package, then run `install` again with the same harness list:

```bash
npm install -g @andromarces/agent-loops@latest
# or
pnpm add -g @andromarces/agent-loops@latest
agent-loop install --harness <list> --yes
```

Run the second command after every upgrade. It makes no change when nothing
changed, so it is safe to run when unsure. It is required when:

- The upgrade starts from 0.3.0 or 0.4.0, the releases that have `install`, and the
  package sat in a pnpm install listed above (a pnpm 10 or pnpm 12 global or project install). Those versions
  wrote the resolved, version-named pnpm store path, which an upgrade deletes. The
  installed files keep naming that directory until `install` runs again, including
  for a pnpm 12 project install (#311). An npm global install, a clone, and a linked
  package wrote a path with no version, so this case does not apply to them.
- A release adds or changes harness files, for example a new hook or a changed entry
  point. Those files reach a harness only through a new `install`.

For Muse Code, run `agent-loop install --harness muse` again also when
`AGENT_LOOP_RUNS_ROOT` changed, because the installed hook command embeds the
runs root it had at install.

When a hook command changes, Codex asks for a new trust step. Run `/hooks` in Codex
to review and trust the changed hook.

### Uninstall skips

`agent-loop uninstall` prints one line per target as
`<harness>: <action> <path> (<detail>)`. A target that it cannot remove or
restore safely reports `skip`, stays on disk, and loses its manifest record:
uninstall deletes the harness record, and removes the manifest when no harness
remains. Uninstall never retries a skipped target, and a backup file can remain
on disk with no record. Recover a skipped target by hand.

`install` writes a backup at `<file>.agent-loops-backup` when the target existed
before install and install changed it, and uninstall reads that file to restore
the pre-install bytes. Install writes no backup when the target did not exist
before install, and none when it already held the installed bytes.

| Reported detail                                    | Target   | What stays on disk                                                   | Manual recovery                                                                                                                                                                                                                                                       |
| -------------------------------------------------- | -------- | -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `owned file changed since install; left unchanged` | file     | The file, with your later edits, and a backup when present           | Restore `<file>.agent-loops-backup` over the file when that backup exists and you want the pre-install content, or delete the file when you do not want it. Delete the backup by hand when it stays behind.                                                           |
| `backup missing; left unchanged`                   | file     | The file, unchanged since install, with no backup                    | Install wrote no backup when the file already held the installed bytes, so the file can be your original and needs no change. Otherwise restore the original from version control or another copy, or delete the file when you do not want the installed entry point. |
| `settings do not parse; left unchanged`            | settings | The settings file, still invalid, and a backup when present          | The record is gone, so no later `agent-loop uninstall` retries it. Repair the syntax and remove the recorded entry by hand, or restore `<file>.agent-loops-backup` when that backup exists and your later edits can be discarded. Then delete the backup.             |
| `recorded entry not found; left unchanged`         | settings | The settings file, with no recorded entry, and a backup when present | The recorded entry is already gone. Remove another agent-loop entry by hand when one is present, then delete the backup when it exists.                                                                                                                               |
| `backup missing; left unchanged`                   | settings | The settings file, still holding the recorded entry                  | Remove the recorded entry by hand, or restore the original from version control or another copy. The backup is gone, so none remains to delete.                                                                                                                       |

When a settings file changed after install but still parses and holds the
recorded entry, uninstall reports `remove-entry` instead: it removes only that
entry, keeps your edits, and leaves the result not byte-identical. The backup at
`<file>.agent-loops-backup` stays behind, so delete it by hand when you no
longer need the pre-install copy.

### Run without installing

Run the CLI from the package cache:

```bash
npx @andromarces/agent-loops --help
pnpm dlx @andromarces/agent-loops --help
```

`--help` writes no config, so it runs from the cache. `install` writes config
that points at the package, so it refuses from a cache that it recognizes; see
[Install](#install).

### Install from a Git URL

Install from a Git URL instead of the registry:

```bash
npm install -g github:andromarces/agent-loops
```

npm 12 disables git fetches by default. On npm 12, pass `--allow-git=all`:

```bash
npm install -g --allow-git=all github:andromarces/agent-loops
```

A Git URL install also installs the devDependencies, including `vite-plus`.
On npm 12, the install blocks the `prepare` script and prints a message like
`1 package had install scripts blocked`. That message is expected. The install still exits 0, and `agent-loop`
works without `prepare`. To run `prepare`, add
`--allow-scripts=@andromarces/agent-loops`:

```bash
npm install -g --allow-git=all --allow-scripts=@andromarces/agent-loops github:andromarces/agent-loops
```

### The `agent-loop` command

The `bin` script keeps its `#!/usr/bin/env node` shebang and executable bit, so macOS and Linux link an executable file. npm generates the `.cmd` and `.ps1` shims on Windows, so `agent-loop` resolves in PowerShell and cmd. An `agent-loops` alias points at the same CLI, so `npx @andromarces/agent-loops` and `pnpm dlx @andromarces/agent-loops` resolve it. The command locates its package files relative to the installed script, not `process.cwd()`, so it works from any directory; `--cwd` selects the work tree.
