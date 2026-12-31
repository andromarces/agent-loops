# 0047. Give each Codex turn a private temporary directory

## Status

partially-superseded

Superseded by [ADR 0049: Pin the machine-wide roots for every child turn](0049-pin-the-machine-wide-roots-for-every-child-turn.md):

- Decision 2, host state stays shared: ADR 0049 pins the three roots for every worker and reviewer spawn, so decision 2 no longer applies to a Codex child only.

Superseded by [ADR 0068: Give the turn of every adapter a private temporary directory](0068-give-the-turn-of-every-adapter-a-private-temporary-directory.md):

- Decision 1, the scope of the private directory: ADR 0068 replaces the scope of a Codex turn only. The Claude Code, agy, Copilot, and opencode turns get the private directory too.

Superseded by [ADR 0428: Remove the scratch directory of a failed setup only by a known identity](0428-remove-the-scratch-directory-of-a-failed-setup-only-by-a-known-identity.md):

- Decision 5, the removal time of the directory of a failed setup: any such removal runs before the turn, and needs a known identity.
- Decision 5, a new precondition of the removal after a failed setup: the runtime first looks up the parent. No helper starts when that lookup fails or when the timer of the removal bound ends it first.
- Decision 6, the helper bound: after a failed setup, the helper gets what the parent lookup left of 30 s, at least 1 ms.

Decision 1 remains in force for the turn of every adapter, and decisions 3 to 7 remain in force, except as this Status limits them.

## Date

2026-10-19

## Context

The Codex CLI leaves two empty `.tmpXXXXXX` directories in its temporary directory on every `exec` turn (issue #955). A probe with `codex exec` showed them in the `danger-full-access` and `read-only` modes. They pile up in the OS temporary directory.

Several parts of the runtime key machine-wide state on `os.tmpdir()`. These are the runs root, the test-slot directory, the session records, and the installer check of a package-runner root. A new temporary directory for the child must not split that state.

## Decision

1. **Private directory.** Every Codex turn (worker, reviewer, orchestrator) runs with `TMPDIR`, `TEMP`, and `TMP` set to `al-XXXXXX`. `mkdtemp` creates it under the inherited temporary directory. The name stays short (issue #903). A failed creation warns, and the turn uses the inherited directory.
2. **Host state stays shared.** The runtime pins `AGENT_LOOP_RUNS_ROOT`, `AGENT_LOOP_TEST_SLOTS_ROOT`, and `AGENT_LOOP_SESSION_RECORDS_ROOT` for the child. Each gets the path that the parent resolves. A value that the user set wins. Session records had no override, so this ADR adds `AGENT_LOOP_SESSION_RECORDS_ROOT`.
3. **Installer check.** The runtime lists the inherited temporary directories in `AGENT_LOOP_INHERITED_TMPDIR`, as a JSON array of absolute paths. JSON cannot split a path that holds the platform list delimiter. The parent resolves every entry against its own working directory, and forwards `unusable` for a held value that it cannot resolve. The installer check of a yarn dlx or bunx root compares against `os.tmpdir()` and that list. A value that is present but is not a valid list makes the installer refuse every root. The refusal holds in a turn and in a nested turn.
4. **Identity.** The runtime records the device and inode of the directory when it creates it.
5. **Removal.** After the turn, on every outcome, a helper process (`src/lib/turn-tmpdir-remove.mjs`) removes the directory. It holds the parent, and then the directory, as its working directory. It acts on a path only when the device and inode match the recorded ones. It checks at the start, at the chdir, and before the final `rmdir`. It refuses any other directory and deletes nothing.
6. **Bound.** `execBounded` ends the helper at 30 s, by SIGTERM and then SIGKILL, or `taskkill` on Windows. `killTreeOnExit` registers it for the end of the process. A refused, failed, timed-out, or killed helper warns. It never fails the turn.
7. **Approved limit (repository owner, 2026-10-19, issue #955): two ownership windows.** It narrows decision 5, which acts only on the directory that the runtime created. A same-user swap can still land in two windows. The first lies between `mkdtemp` and the identity read. The second lies between the final identity check and the `rmdir`. The second window loses at most an empty replacement directory. The runtime adds no more machinery for them, because Node cannot close them portably.

## Consequences

- A Codex turn leaves no entry in the inherited temporary directory. A concurrent process never loses one.
- A command that the child runs sees the private directory as its temporary directory. The runtime removes what it wrote there.
- A directory nested below the target can still be swapped during the delete, because Node has no directory-handle delete.
- A replacement between the final identity check and the `rmdir` loses at most an empty directory. `rmdir` fails on a directory that holds an entry, and Node cannot name the directory by handle.
- A replacement between `mkdtemp` and the identity read is recorded as the directory. The name is random, and Node cannot create a directory and read its identity in one call.
- The identity check relies on the device and inode that the platform reports. On Windows, the check passed for a turn directory under a junction temporary root ([issue #709](https://github.com/andromarces/agent-loops/issues/709#issuecomment-8246436351)). No mismatch was run on Windows. A mismatch refuses and leaves the directory in place.
- A removal that the helper refuses or cannot finish leaves the directory and logs a `warn` line.

Live verification (issue #710). Two Codex reviewer turns ran through `role dispatch --role reviewer --reviewer codex` on `main` at `eb84f61` (after `f70247d`), with codex-cli 0.164.0-alpha.12, Node v26.8.1, and Windows 11 10.0.26220. The default reviewer mode ran with no sandbox. The parent set `TMP`, `TEMP`, and `TMPDIR` to a fresh empty directory outside the repository and set no `AGENT_LOOP_*` root. Before the first turn the directory was empty. After it, the directory held only `agent-loops`, the host state of the run. It held no `.tmp*` or `al-*` entry, and the same listing held after the second turn. Inside each turn `agent-loop test-slot` ran a command that printed its environment. `TMP`, `TEMP`, `TMPDIR`, and `os.tmpdir()` were `<inherited>\al-Vqip7x`. `AGENT_LOOP_TEST_SLOTS_ROOT`, `AGENT_LOOP_RUNS_ROOT`, and `AGENT_LOOP_SESSION_RECORDS_ROOT` were the `<inherited>\agent-loops\...` paths that the parent resolves. The slot file `slot-0.lock` was in `<inherited>\agent-loops\test-slots`, and `<inherited>\al-Vqip7x\agent-loops\test-slots` did not exist.

Live verification of the reviewer temporary path on macOS (issue #710). One Codex reviewer turn ran through `role dispatch --role reviewer` in a disposable repository under the private temporary directory. The host was macOS 27.2 (26B123), with codex-cli 0.166.0, `gpt-6-luna` at low effort, and Node v27.0.0-alpha.0.0.0. The parent set `TMPDIR`, `TEMP`, and `TMP` to a fresh directory outside the repository that held only `agent-loops`. The turn printed `probe_dir=.../al-8Y6Bdg/sumprobe.ZhawVs` and `TMPDIR=.../al-8Y6Bdg`, so its probe path sat in the private directory. After the turn `al-8Y6Bdg` was gone, and the inherited listing held only `agent-loops`.

The envelope carried no `inheritedTmpdirEntries` field. A second reviewer turn created `probe710-inherited-marker` directly in the inherited directory at the task's request. That envelope carried `inheritedTmpdirEntries: ["probe710-inherited-marker"]`, which is the reporting path for a directory that a turn leaves there.

Live verification of package managers (issue #710). One Codex worker turn ran through `role dispatch --role worker --worker codex` on `main` at `46f8689`, with codex-cli 0.165.0-alpha.1, Node v26.8.1, and Windows 11 10.0.26220. The disposable repository was a new directory under the system temporary directory with three subdirectories, each holding a `package.json` with the dependency `ms` 2.1.3. Inside the turn the child wrote its `TMPDIR`, `TEMP`, and `TMP` to a file: all three were `<inherited>\al-WRYh69`. It then ran `npm --version` (12.2.1) and `npm install` in `pkg-npm`, and `bun --version` (1.3.8) and `bun install` in `pkg-bun`, each with exit code 0. `yarn` was not on PATH on that machine.

The child recorded `yarn not found`, ran no `yarn install`, and installed no yarn, so that run did not exercise yarn. A later live yarn verification covers the yarn item. After the turn, `<inherited>\al-WRYh69` no longer existed, and the inherited directory held no `al-*` or `.tmp*` entry apart from the `al-wt` directory of the harness. Scan method, run in PowerShell 7 and Git Bash after the turn. `Get-ChildItem -Recurse -Force` listed the 13 entries under `node_modules` of the repository, and a filter kept each entry with a `LinkType` value or the `ReparsePoint` attribute. It matched four entries, the four `pkg-bun` files of `ms`, each with an empty `Target`.

A second `Get-ChildItem -Recurse -Force` over the whole repository outside `.git`, reading `LinkType`, listed those same four files as `HardLink` and no entry as `SymbolicLink` or `Junction`. That is the check that no symlink or junction exists, and that no hard link exists in `pkg-npm`. `Select-String -SimpleMatch` for `al-WRYh69` over every file under `node_modules` found no match, so no file text names the removed directory. `fsutil hardlink list pkg-bun/node_modules/ms/index.js` listed two names for that file: `\Users\Andro\AppData\Local\.bun\install\cache\ms@2.1.3@@@1\index.js` and the file in the probe repository. That is how the Bun cache hard link was identified. `fsutil` ran for `index.js` only.

Its two names lay outside the removed directory. For the other three `pkg-bun` files the scan shows `HardLink` by `LinkType` and did not list their names. `require('ms')` worked from both directories after the turn. Result: `npm install` and `bun install` leave no symlink or junction, and no file text names the removed directory. The one Bun hard link that `fsutil` listed has both names outside it. Not covered: other OSes, and a Codex turn that sets the Bun cache or `BUN_TMPDIR` inside the private directory.

Live verification of the Bun cache inside the private directory on macOS (issue #710). One Codex worker turn ran through `role dispatch --role worker` in a disposable repository under the private temporary directory. The host was macOS 27.2 (26B123), with codex-cli 0.166.0, `gpt-6-luna` at low effort, bun 1.2.20, and Node v27.0.0-alpha.0.0.0. Inside the turn `TMPDIR`, `TEMP`, and `TMP` named `al-gHV7L1`, the private directory. `bun install` ran in `pkg-bun` with `BUN_INSTALL_CACHE_DIR` at `.../al-gHV7L1/bun-cache` and `BUN_TMPDIR` at `.../al-gHV7L1/bun-tmp`, and it printed `install_exit=0`.

After the turn the check printed `private_dir_present=no`, and the symlink scan printed `symlink_count=0`. No file under `node_modules` named the removed directory, and every `ms` file had link count 1. `require('ms')` printed `2000` inside the turn. That run did not exercise yarn, because `yarn` was not on PATH on that host. A later live yarn verification covers the yarn item.

Live verification of `yarn install` inside a Codex turn on macOS (issue #710). One Codex worker turn ran through `role dispatch --role worker --worker codex` on branch `issue-710-yarn-codex-turn`. The host was macOS 27.3 (26C5035r), with codex-cli 0.170.0-alpha.2, yarn 1.22.22, npm 12.2.2, and Node v27.0.0-alpha.0.1.0. The `yarn` command came from `npm install --prefix <dir> yarn`, and its bin directory was on PATH for the turn only. The disposable repository was a new Git repository under a fresh inherited temporary directory, with the dependency `ms` in `package.json`. The parent set `TMPDIR`, `TEMP`, and `TMP` to `<inherited>` and `AGENT_LOOP_RUNS_ROOT` to `<runs>`.

The prompt named only the task: ``Run `yarn install` in this repository.`` The runtime record at `<runs>/<hash>/state.json` named the private directory `<inherited>/al-mS1LkH`. Inside the turn the child ran `yarn install`, which printed `yarn install v1.22.22` and `Done`, with exit code 0. After the turn `<inherited>/al-mS1LkH` did not exist, and `<inherited>` held no `al-*` or `.tmp*` entry. The `node_modules` tree held 6 entries and no symbolic link.

Each of the four `ms` files had link count 1. No file under `node_modules` named `al-mS1LkH`. `require('ms')(2000)` printed `2s`. Result: `yarn install` leaves no link into the removed private directory. Not covered: other OSes, a yarn version at or above 2, and a `link:` dependency.

## Alternatives

1. **Remove the empty `.tmp*` directories that appeared during the turn.** Not taken. A concurrent process can own an empty directory of that name in the same window, and no guard is exact.
2. **The scratch folder `.agent-loop/rev/<id>` of ADR 0042.** Not taken. A temporary directory inside the work tree sits inside the parent Git repository, and only a reviewer turn has that folder.
3. **Report the leftover to the Codex project.** Not taken as the fix. It leaves the directories until a release.

## Authors

Andro Marces

## Links

- [Issue #955](https://github.com/andromarces/agent-loops/issues/955)
- [PR #958](https://github.com/andromarces/agent-loops/pull/958)
- [PR #1324](https://github.com/andromarces/agent-loops/pull/1324)
- Related issues: #709, #903
- [ADR 0042: Remove the reviewer scratch folder in the runtime](0042-remove-the-reviewer-scratch-folder-in-the-runtime.md)
- [ADR 0058: Remove the turn directory of a dispatch that died mid-turn](0058-remove-the-turn-directory-of-a-dispatch-that-died-mid-turn.md)
- Implementation:
  - Source: `src/lib/turn-tmpdir.mjs`, `src/lib/turn-tmpdir-remove.mjs`, `src/lib/inherited-tmpdir.mjs`, `runCodex` in `src/agents/codex.mjs`, `temporaryRoots` in `src/install/package-root.mjs`
  - Tests: `tests/agents/codex.test.mjs`, `tests/agents/codex.private-tmpdir.test.mjs`, `tests/agents/codex.inherited-layout.test.mjs`, `tests/lib/turn-tmpdir.test.mjs`, `tests/lib/turn-tmpdir.race.test.mjs`, `tests/lib/turn-tmpdir.helper-bound.test.mjs`
  - Docs: `docs/reference/architecture.md`, `docs/orchestrator-instructions.md`, `docs/reference/install.md`
- [ADR Index](README.md)
