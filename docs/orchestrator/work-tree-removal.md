# Removing a work tree

Part of the [orchestrator instructions](../orchestrator-instructions.md). Read this before you decide whether a run is terminal, and before you remove a run's work tree. Follow the removal steps only when the core rule does not keep the work tree.

## Terminal state signals

A `finish` or `abort` envelope with `status: "ok"` carries `lifecycle: "finished"` or `lifecycle: "aborted"`. A refused `finish` or `abort` prints `status: "error"` and no `lifecycle`, and the run keeps its lifecycle, `active` or `interrupted`. A dispatch that halts the run (reviewer mutation or snapshot error) also prints no `lifecycle`, as does a child error that leaves the run `active`. When a dispatch envelope with `status: "error"` leaves the lifecycle of an existing run uncertain, read the state file, as [Work tree ownership](../orchestrator-instructions.md#work-tree-ownership) states.

## Removal steps

For concurrent runs in one repository, the rule of [Several runs at once](shared-tracking-artifacts.md#several-runs-at-once) keeps the work tree and the run state of a terminal run until the last run is terminal and the overlap check has run. Remove the work tree and run `remove-state` only after that. A single run, and runs in different repositories, remove both at run end.

The run holds a Git work tree lock while it is active. `role dispatch` locks a linked `--cwd` at init, with the reason `agent-loop run <id> active`. A terminal lifecycle unlocks it: `finished`, `aborted`, and `halted`. The documented removal command then succeeds. Init in the main work tree holds no lock. Do not pass `-f -f` to a locked work tree, and do not unlock it by hand.

A lock can remain on a terminal run. Run `agent-loop role finish --cwd "<work tree>"` again to release it. The command also reports `Run is already finished` and exits non-zero. A later `abort` does the same. The release matches the lock reason exactly, so another run, another tool, or an empty reason stays locked. Then run the removal command.

Remove the work tree with `git worktree remove --force "<work tree>"`,
then check whether the folder still exists. On Windows, the remove can leave a
folder of links and directories, such as `node_modules` with junctions into
the shared pnpm store. When the folder remains, check that it holds
only links and directories. On Windows, run
`Get-ChildItem -LiteralPath "<work tree>" -Recurse -Force -Attributes "!Directory+!ReparsePoint"`
in PowerShell. On POSIX, run `find "<work tree>" -not -type d -not -type l`. Each
command includes hidden files and never descends into a link or a junction.

Any path that it prints is a file: stop and leave the folder to a maintainer. When it
prints nothing, delete the folder without following links:
`cmd.exe /c rmdir /s /q "$($wt.Replace('/', '\'))"` in PowerShell, with the work tree path in `$wt`,
`cmd.exe /c rmdir /s /q "<work tree>"` in cmd.exe,
`MSYS_NO_PATHCONV=1 cmd.exe /c rmdir /s /q "$(cygpath -w "<work tree>")"` in Git
Bash, `rm -rf "<work tree>"` on POSIX, which does not follow symbolic links. The
cmd.exe forms need a path with backslashes. A harness PowerShell tool can refuse the
PowerShell form. When it refuses, run the Git Bash form instead. Run the Windows
delete as `cmd.exe /c rmdir`. In Git Bash, keep `MSYS_NO_PATHCONV=1`. Never use a
recursive delete that follows junctions.

After the work tree is gone, remove the run state directory with
`agent-loop role remove-state --cwd "<work tree>"`. The command removes the directory of a
`finished`, `aborted`, or `halted` run. It keeps the directory of an `active`, `dispatched`,
or `interrupted` run, one whose `state.json` is missing or unreadable, one that is a link or
not a directory, one whose state lock another process holds, one that records a live child
process, one whose Claude session a live process holds, and one whose session holder check
cannot read the process table. A kept directory exits 1 and the envelope names the reason. A
`--cwd` with no state directory never creates it and removes only leftover directories, claim
files, and session entries.
Pass the same `--cwd` spelling that init used; the path need not exist. The command moves the
directory aside before the delete; a failed delete exits 1, names the leftover, and a later
call removes it. The delete follows no link or junction, and it removes archived
`state.<timestamp>.json` files of earlier runs on the same `--cwd`.
