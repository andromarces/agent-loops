# 0209. Remove the state directory of a terminal role run

## Status

partially-superseded

Superseded by: the rule that keeps a same-key name outside the tombstone format, for claim files only, replaced by [ADR 0407](0407-remove-the-session-entries-of-archived-runs.md). That rule is in decision 5 and acceptance check 12. In force: the tombstone name, the ownership rules, and every other part of this ADR.

## Date

2026-12-08

## Context

A `agent-loop role` run keeps its state directory,
`<runs root>/<sha256 of --cwd, shortened>/`, after it reaches a terminal lifecycle and its work
tree is removed ([ADR 0008](0008-state-file-turn-history.md)). No command removes the
directory, and the orchestrator instructions give no rule on when a hand delete is safe.
[Removing a work tree](../docs/orchestrator/work-tree-removal.md) covers the work tree only.

Every run with a new work tree path adds one directory under the runs root, so the directories
accumulate in the system temporary directory. A parent that cleans up must hash the `--cwd`
or search `state.json` files, and must decide on its own that a terminal lifecycle makes the
delete safe. A run with a non-terminal lifecycle can still be continued, so its state must
stay.

The work tree lock already treats `finished`, `aborted`, and `halted` as terminal
([ADR 0073](0073-lock-the-work-tree-of-an-active-run.md)). The state lock and the owner
liveness check of [ADR 0020](0020-remove-orphan-claim-files-with-a-writer-liveness-check.md)
serialize a state read with every other state write. The audit removal of
[ADR 0118](0118-remove-a-finished-audit-work-tree-and-store.md) and the reviewer scratch
removal of [ADR 0042](0042-remove-the-reviewer-scratch-folder-in-the-runtime.md) establish the
link-safe delete that this decision reuses. Init refuses while a live process holds a Claude
session recorded in the work tree state, including an archived state
([ADR 0032](0032-detect-a-live-session-holder-on-interactive-init.md) decision 1).

## Decision

### 1. One command removes one state directory

`agent-loop role remove-state --cwd <work tree>` is one of the `agent-loop role`
subcommands. It prints one JSON envelope on stdout and logs to stderr, as the other role
subcommands do. It takes only `--cwd`, `--verbose`, and `--help`, and a child role of the
run cannot run it.

The envelope is:

- `{status: "ok", removed: true, lifecycle, tombstones?}` and exit 0 after a removal, where
  `tombstones` lists the leftovers of an earlier failed delete that this call removed.
- `{status: "kept", removed: false, reason, lifecycle?, tombstones?, tombstone?}` and exit 1
  when the directory stays or a leftover remains.
- `{status: "ok", removed: false, reason}` and exit 0 when `--cwd` has no state directory.

The reason names the lifecycle or the condition that kept the directory. A missing state
directory is already clean, so it is not a failure.

### 2. Validate the derived path before the lock

The command derives the directory with `statePaths({cwd})`, then calls `lstat` on that path
before any lock operation. A missing path returns the nothing-to-remove envelope. A symbolic
link, a junction, a regular file, or any other non-directory is kept with a named reason and
exit 1. Nothing is written in that case: no lock directory is created and no stale lock is
removed through the link. A real directory is kept unless it is a direct child of the resolved
runs root.

The command applies the same check again after it acquires the state lock. A path that
disappeared, turned into a non-directory, or now has another device and inode is kept, and the
lock that this call owns is released. A file at the derived path therefore produces the kept
envelope, never the filesystem error of a lock write.

The containment check resolves the parent of the state directory, not the directory itself. A
directory that is gone then keeps the resolved spelling of the runs root, so the Windows 8.3
short name and the macOS `/var` path compare equal to their long and `/private/var` spellings.
Resolving the gone directory itself would return its lexical spelling and turn a lost race into
a kept directory.

### 3. Only a terminal lifecycle with no live owner is removable

The command reads `state.json` under the state lock and removes the directory only when
`state.lifecycle` is `finished`, `aborted`, or `halted`, the set that
`TERMINAL_LIFECYCLES` holds.

The directory stays when any of these holds:

- The lifecycle is `active`, `dispatched`, `interrupted`, or any value outside the terminal
  set, including a missing value.
- `state.json` is missing or unreadable.
- The state lock is held by another process.
- The state records a live child process. The check reads `lastDispatch.turnTmpdir.child` and
  reuses `ownerAlive`, the pid and start-time check of ADR 0020. A recorded child that no
  longer runs does not keep the directory.
- The current or an archived state file records a Claude session that a live process holds.
  The command calls `readClaudeSessions` and `refuseHeldIds`, the init guard of ADR 0032
  decision 1, and turns its refusal into a kept envelope whose reason names the session holder
  check.
- The process-table read of the holder check fails. Init warns and continues, but a removal must
  fail closed, so the directory stays with a reason that names the session holder check and the
  failed read. A state with no recorded Claude session id reads no process table and is not kept
  for this reason.

The lifecycle read and the delete both run inside the lock, so a concurrent command that holds
the lock keeps the directory. A lock left by a dead owner is stale and is taken over as the
state lock already defines.

Note, 2026-12-29 (issue #707): the recorded child rule above is incomplete. A child record with a valid `linux-proc` or `linux-pidns` stamp of another PID namespace keeps the directory, also after that child ends. An older record, or one with no stamp, can allow the removal when its PID is absent in the namespace of the caller. [ADR 0324](0324-record-the-pid-namespace-when-the-start-ticks-cannot-be-read.md) decisions 1 and 2 give these stamps and this rule. In decision 5, a later call also skips a leftover tombstone while its claim reads as held. A killed owner's claim with a valid `linux-proc` or `linux-pidns` stamp of another namespace reads as held, so that call can exit 0.

### 4. Move the directory aside inside the lock

A delete in place under the lock deletes the lock file with the directory. A fresh init can
then create a new directory and a new lock at the same path, and a lock release at the original
path would unlink that new lock. The command therefore renames the state directory to one
tombstone sibling directly below the runs root before the delete. The name is
`.removing-<state directory name>-<random>`: the leading dot and the name keep every reader
from taking it for a run state directory, and it cannot collide with a key that `statePaths`
derives. The rename is atomic on one filesystem.

After a successful rename, the command deletes the tombstone and does not unlink anything at
the original lock path. It uses the state lock acquire and release of `tryStateLock`: a
refusal or a failure before the rename releases the lock this call owns, and a rename consumes
it. No other caller of the shared lock helper changes behavior.

The acquire passes `createParent: false` so it never
creates the state directory. When the directory is gone at acquire time, the command runs the
same-key tombstone sweep and returns the nothing-to-remove envelope. A remover that inspected
the directory before another remover removed it therefore leaves no empty directory behind.

Every reader of the runs root reads a path it derives or a subdirectory it names: `statePaths`
derives `<root>/<12 hex digits>`, the session entry files name a state file, and the batch,
audit, session-record, and turn-directory readers use `batches`, `session-records`, and
`turn-tmpdirs`. None lists the runs root, and a leading-dot name is not a key that any of them
derives, so no reader takes a tombstone for run state.

### 5. A failed delete leaves a tombstone that a retry removes

A failed rename leaves the directory whole at its original path, with its state file, so the
next call retries the whole removal. A failed tombstone delete leaves the tombstone in place;
the command exits 1 with a reason that names the leftover and says that a retry removes it.

A later `remove-state` on the same `--cwd` deletes the leftover tombstones of that key,
link-safe, before anything else. It does so whether the state directory is present or absent,
and it reports the names it deleted in `tombstones`. A delete that fails while a tombstone is
being cleaned exits 1 and names that leftover, and the main directory stays in place.

The sweep matches only a real directory whose name is exactly
`.removing-<state directory name>-<16 lowercase hex digits>`, the format that the rename
generates. A same-key name with another suffix is not a tombstone and stays. The sweep claims
each tombstone through a sibling state lock named `<tombstone>.claim`: only one contender can
take it, and a loser skips a tombstone that another retry is deleting. The claim is released
after the delete. A tombstone that is already gone when the sweep reads it is skipped and not
reported, so two overlapping retries never both report it.

### 6. The key is the lexical init spelling

The state directory is derived with `statePaths({cwd})` exactly as init derives it. Init
hashes `resolve(--cwd)` without a `realpath` call, so the directory names the lexical path,
and the work tree need not exist when the command runs.

A path that no longer exists keeps its key. The same spelling that init used finds the
directory, including a Windows runner path with the 8.3 short name `RUNNER~1` and a macOS
`/var` path whose real path is `/private/var`. A caller that passes another spelling of the
same work tree is a different key and finds no state directory.
known-limit: the command does not compare the stored `cwd` with `--cwd`, because both derive
the same lexical key; another spelling is not resolved to the init one.

### 7. The delete stays inside the runs root and follows no link

Before the delete, the command resolves the state directory and the runs root
(`AGENT_LOOP_RUNS_ROOT`, else `<os tmpdir>/agent-loops/runs`) and refuses unless the resolved
directory is a real directory and a direct child of the resolved runs root. A symbolic link, a
junction, a file, or a nested path keeps the directory and names the reason. The tombstone is
created with `join(runs root, name)`, so it is a direct child of the same root.

The delete is `fs.rm(tombstone, {recursive: true, force: true})`. As ADR 0042 and ADR 0118
record, it unlinks a symbolic link or a junction inside the directory as an entry and never
follows it, so a target outside the runs root keeps its content. No other helper covers a whole
state directory: the turn-directory helper is bound to a device and inode that only a turn
creation records, and the batch audit removal removes a work tree and a store.

### 8. Archived state files go with the directory

The directory can hold `state.<timestamp>.json` files archived by earlier runs on the same
`--cwd`. They belong to that key only. When the current run is terminal, they are removed
with the directory, and a later run on the same `--cwd` starts with no earlier session
records. A directory whose current `state.json` is missing or unreadable keeps every archived
file too, because the current lifecycle is unknown.

### 9. Documentation

The removal step joins the work tree removal step in
[Removing a work tree](../docs/orchestrator/work-tree-removal.md). The `agent-loop role` help
and the role reference name the command, its envelope, its keep rule, and the retry rule.

### 10. Acceptance checks

1. A `finished`, `aborted`, or `halted` run loses its state directory, archived files
   included.
2. An `active`, `dispatched`, or `interrupted` run keeps it, and the envelope names the
   lifecycle.
3. A missing or unreadable `state.json`, a held state lock, a recorded live child process, and
   a live Claude session holder keep it.
4. A `--cwd` with no state directory exits 0 and removes nothing.
5. A link or junction inside the directory leaves its outside target intact, and a directory
   that is not a direct child of the runs root is refused.
6. A regular file or a link at the derived path yields the kept envelope with no lock write.
7. A lock created at the original path after the rename survives the exit.
8. A failed rename leaves the directory whole and a retry removes it, and a failed tombstone
   delete names the leftover and a retry removes it.
9. A missing work tree keeps the key of the init spelling, including a `RUNNER~1` and a
   `/var` path form.
10. A remover that inspected the directory before another remover removed it leaves no state
    directory and exits 0 with nothing to remove.
11. A process-table read failure keeps a directory that records a Claude session, and a state
    with no recorded session still removes.
12. The sweep ignores a same-key name outside the exact tombstone format, and two overlapping
    retries report one tombstone once.

Note, 2026-12-29 (issue #2783): acceptance check 4 is incomplete. A `--cwd` with no state directory still sweeps the leftovers of its key, as decision 5 states. A successful sweep that deleted a tombstone exits 0 with `removed: true`. A failed sweep exits 1. Decisions 1 and 2, acceptance check 10, and the consequence on another path spelling are incomplete in the same way.

## Consequences

- A parent removes a terminal run's state with one command after the work tree removal, so the
  directories no longer accumulate.
- A run that can still be continued keeps its state, and the envelope says why.
- A terminal run whose Claude session a live process holds keeps its state until that process
  ends, as init does.
- A parent that passes another spelling of a removed work tree removes nothing, because no
  directory exists for that key. The command reports nothing to remove.
- A directory that holds a link or junction into another tree loses the entry and never the
  target.
- The delete is not atomic. A failed rename keeps the directory whole, and a failed tombstone
  delete leaves one dotted sibling. Both exit 1 with a named reason, and the next call on the
  same `--cwd` finishes the removal.
- The acquire never creates the state directory, so a remover that loses a race leaves no empty
  directory behind.
- A live Claude session holder or an unreadable process table keeps the directory with a named
  reason, so a removal never deletes state whose session id a process may still hold.

## Alternatives

1. **Remove the state automatically at the terminal transition.** Rejected. A parent may still
   read the finished state for recovery, and an operator may inspect it after the run.
2. **Keep archived state files and remove only the current `state.json`.** Rejected. The
   directory is the key of one work tree path, and an archived file is a record of an earlier
   run on that path. It has no value after the current run is terminal.
3. **Resolve `--cwd` with `realpath` before hashing.** Rejected. Init does not resolve it, so
   the command would find another key, and a removed work tree has no real path.
4. **Delete with a recursive command that follows links.** Rejected for the reason of ADR
   0118 alternative 5: a junction into the shared package store would delete another checkout.
5. **Add a `--force` flag that removes a non-terminal run.** Rejected. A non-terminal run can
   still be continued, and the terminal command is the only safe cleanup.
6. **Delete the directory in place and release the lock.** Rejected. The delete removes the lock
   file, and the release then unlinks a fresh init lock that a new owner created at the same
   path.
7. **Add a lock option that every caller sees.** Rejected. Only this command moves its locked
   directory, so the narrow acquire and release stay in the command.
8. **Let the lock acquire create the state directory.** Rejected. A remover that loses the race
   would leave an empty directory at the derived path.
9. **Warn and continue when the process-table read fails.** Rejected for removal. The init guard
   keeps that behavior, but a removal cannot prove that no live process holds a recorded session
   id, so it keeps the directory.

## Authors

- Andro Marces

## Links

- [Issue #2186](https://github.com/andromarces/agent-loops/issues/2186)
- [PR #2191](https://github.com/andromarces/agent-loops/pull/2191)
- [ADR 0008](0008-state-file-turn-history.md)
- [ADR 0020](0020-remove-orphan-claim-files-with-a-writer-liveness-check.md)
- [ADR 0032](0032-detect-a-live-session-holder-on-interactive-init.md)
- [ADR 0042](0042-remove-the-reviewer-scratch-folder-in-the-runtime.md)
- [ADR 0073](0073-lock-the-work-tree-of-an-active-run.md)
- [ADR 0118](0118-remove-a-finished-audit-work-tree-and-store.md)
- [Removing a work tree](../docs/orchestrator/work-tree-removal.md)
- [Role reference](../docs/reference/role.md)
- [Implementation](../src/role/remove-state.mjs)
- [Tests](../tests/role/remove-state.test.mjs)
