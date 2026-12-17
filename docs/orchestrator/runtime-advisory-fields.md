# Runtime advisory fields of a reviewer or worker envelope

Part of the [orchestrator instructions](../orchestrator-instructions.md). Read this when an envelope carries `sharedGitChanged`, `mainWorkTreeChanged`, `mainWorkTreeChangedInTurn`, `mainWorkTreeFastForward`, or `lockfileChanged`. Read it when a reviewer or worker envelope carries `inheritedTmpdirEntries`, a reviewer envelope carries `packageStoreEntries`, or a worker envelope carries `hookOutsideSlot`. Read it before you prepare a new run while another waits for review. Read it before any reviewer dispatch while another run's dependency setup has not finished.

## `sharedGitChanged`

- A worker envelope carries `sharedGitChanged` only when the turn changed shared Git state outside the work tree. That state is `core.hooksPath`, a file in the common `hooks/` directory, or a remote. The field names the items, such as `core.hooksPath`, `hooks/pre-push`, and `remote.origin`, and never a value or a URL. A change there affects the main work tree and every other linked work tree, and `workTree` does not show it.
- Report it in the finish summary under `open`. A failed or canceled worker turn carries the field too. A turn that changed none carries no field.
- The `sharedGitChanged` field also names the shared `core.bare`, `core.worktree`, and `extensions.*` config keys. It names every other local (shared) config key that the turn added, changed, or removed, including `user.*`, `commit.gpgsign`, `gpg.*`, and `includeIf.*`. It names a key only, never a value, and leaves out `branch.<name>.*`. The userinfo of a URL in a key name becomes `<redacted>`. Two keys that differ only in that userinfo stay two entries with the same redacted name.
- The read covers the global config, the local (shared) scope, the run work tree's own worktree scope, and the main work tree's worktree scope. A `core.worktree` change in the linked work tree's own file reports a field without affecting the main work tree. A watched key in the main work tree's worktree config names only that key.
- The field reports a change observed between the two reads. It does not prove the turn made the change. Another process or another run on the host can cause a change.
- A `sharedGitChanged` entry for `core.bare`, `core.worktree`, or an identity or signing key needs action before the next dispatch.
  - Dispatch a worker to read that key in the shared config and report its current state. From that report, name the turn whose report says it changed it and ask the user whether to restore it.
  - Dispatch a worker to restore the key only after the user approves.
  - Concurrent runs whose turns overlap the change all name it, so compare their overlapping turns before you name the run that made the change.
- After the turn, a shared Git read that fails or passes its 10 second deadline reports no field. The absent field then does not prove that no change happened. The runtime logs a warning for such a read.

## `mainWorkTreeChanged`

- A worker envelope carries `mainWorkTreeChanged` only when the turn changed the main work tree of a linked run. The `mainWorkTreeChanged` field names dirty, untracked, unignored, and committed paths relative to that work tree, at most 20, and never content. A failed or canceled worker turn carries `mainWorkTreeChanged` too, and a turn that changed none carries no field.
- A read of the main work tree that fails or passes its 10 second deadline reports no `mainWorkTreeChanged`, and a watch, read, or bound failure reports no field, so the absent field then proves nothing. A missed deadline reports no field and logs a warning. At the turn end the watch closes first, then drains the queue and settlement under a 1000 ms deadline.
- The `mainWorkTreeChanged` field reports a change observed between two reads, and the user or another process can cause it. For `mainWorkTreeChanged`, stop the run and leave the change to the user.
- A read-only access names no path.

## `mainWorkTreeChangedInTurn`

- An edit that the turn restores before it ends appears as `mainWorkTreeChangedInTurn`, by path only, at most 20, and never content. A failed or canceled worker turn carries the field too. Report it under `open` in the finish summary. The user or another process can cause the change too. A path that still differs at the end appears in `mainWorkTreeChanged` only.
- An absent path does not prove that no in-window edit happened. A file created and removed before an in-window read sees it stays unseen.

## `mainWorkTreeFastForward`

- For a fast-forward to the remote default branch, report `mainWorkTreeFastForward` under open in the finish summary with no stop. The `mainWorkTreeFastForward` field names the old and new head SHAs, and never content.
- The field requires every dirty, untracked, or unignored entry before the turn to be present after it. Each such entry must keep the same status, content hash, staged blob, and owner execute mode. No such entry is a path touched by the fast-forward commit range. The range covers every commit and each merge against its first parent.
- An unavailable hash is comparable only for an accounted-for deletion. A dirty submodule and any other entry with no content hash keep `mainWorkTreeChanged` and name that path. The field also requires the same checked-out branch and an ancestor old head. The new head must equal the remote-tracking ref of the default branch read after the turn. A failed or timed-out range read keeps the endpoint path report and reports no fast-forward.
- The user, a `git pull`, or another process can cause the fast-forward, and the report does not prove who moved the head.
- A dirty or untracked entry that appears, disappears, or changes during the turn keeps the full `mainWorkTreeChanged` report. An entry that is a path touched by the fast-forward commit range keeps that full report. The range includes a change that a later commit reverts. It includes both sides of a local or commit rename and each merge's change against its first parent. A detached head, a branch switch, a reset to an older commit, and a non-fast-forward move keep the field.

## `localSourceChangedInTurn`

Read [Local files copied into the work tree](local-files-copy.md) for the copied-source rules.

## `lockfileChanged`

- A worker envelope carries `lockfileChanged` when the turn changed a lockfile at the work tree root or a non-Node dependency file at any depth. Examples are `pnpm-lock.yaml` after a base branch merge and a `requirements.txt` in a subdirectory. The field names the lockfiles by path only, and a non-Node dependency file by its root-relative path. A dependency file whose read fails before or after the turn counts as changed.
- When the runtime cannot read the work tree root, the field names every lockfile. That list can include a lockfile that does not exist: reinstall anyway. When the runtime cannot read the dependency file list, the field names every lockfile and every non-Node path known from the other read.
- When the field appears, run only the dependency setup, such as the Node lockfile install, before the next reviewer dispatch. The dependency setup is the one that the repository documents for the tests in the work tree.
- For a non-Node file, run only the setup that its toolchain documents for those tests in the work tree before the next reviewer dispatch. A changed dependency file that no test setup reads needs no action: record that judgment under `open`. Never install outside the work tree. A failed worker turn carries the field too. A turn that changed none carries no field.
- The field covers `requirements*.txt`, `constraints*.txt`, `Pipfile.lock`, `poetry.lock`, `pdm.lock`, `uv.lock`, `Cargo.lock`, `go.sum`, `Gemfile.lock`, and `composer.lock` at any depth. Ignored paths are never read.
- The field redacts each path like the other path fields, names at most 20 paths, and keeps a fixed root lockfile name byte-identical.

## `inheritedTmpdirEntries`

- A reviewer or worker envelope has `inheritedTmpdirEntries` only for entries appearing directly in the inherited temporary directory or a literal system temporary directory, reported too. The field counts entries during the turn only. A worker turn can write in the inherited directory, and such an entry is reported too.
- It is a diagnostic. The field names the entries, redacted like the test command output, and never their content, at most 20. The directories are shared with other processes. The field creates no `open` item by itself, and it never refuses a finish.
- A worker turn reads the literal roots independently of the inherited directory. A failed or slow inherited read drops only inherited entries, and a literal-root entry is still reported. The worker inherited read is bounded at 5 seconds. A read that passes the bound drops only the inherited entries and logs a warning.
- An absent inherited entry then proves nothing. A worker turn fills the cap with its literal-root entries first, then adds inherited entries. A reviewer turn keeps its unbounded read, and a reviewer read that takes over 5 seconds still reports its entries.
- For `inheritedTmpdirEntries`, only the turn directories that this process created, matched by
  exact name, are left out.
  - A turn directory is left out only until the removal ends. A directory that the removal refused
    or failed on, such as a replacement of the turn directory, is listed.
  - Every other entry of the one post-turn read is listed, an `al-` name too. An entry that the
    repair creates stays unseen.
  - The runtime reads the directories once after the last child call of the dispatch and before
    the closing-block repair, with no re-read and no wait.
  - On macOS the usual inherited directory is under `/var/folders` when `TMPDIR` is set. The
    report follows `os.tmpdir()`, the inherited directory, whatever path it names, and it also
    reads the literal system temporary directories that differ from it. The literal roots are
    `/tmp` and `/private/tmp` on POSIX, and macOS adds the resolved `getconf DARWIN_USER_TEMP_DIR`
    root. A failed or empty read of that macOS root drops only that root and logs one warning. There
    are none on Windows, where a Git Bash `/tmp` resolves to the inherited directory.
  - A literal root that resolves to the inherited directory while that directory is read too is
    left out of the extra read, and a new entry there is reported once as an inherited entry. One
    write gives one name. A root that holds the inherited directory, as with
    `TMPDIR=/tmp/<sub>`, is read, and a write directly in it is still seen.
  - An entry of a literal system temporary directory carries the prefix `literal-tmp/`, for example
    `literal-tmp/x` for a write to `/tmp/x` on macOS. The prompt forbids that write, and the field names it afterwards. The entry is unattributed like every other entry: the
    parent names it to the user and deletes nothing. Another process can hold the same name.
    An entry that a turn explicitly reports as its own leftover stays actionable: report it under `open` and name the turn report.
  - An unattributed name with the `literal-tmp/` prefix goes under `notes` in the finish summary, by name, and never under `open`. Any other unattributed name with that prefix goes under `notes`.
  - A `literal-tmp/opencode-pty-<uid>` name, where `<uid>` is a numeric user id, is the
    OpenCode pty daemon's runtime folder, an expected tool entry on any turn: the parent adds no
    `notes` item and no `open` item for it.
  - Every other unattributed entry goes nowhere in the finish summary and adds no `open` item and no `notes` item. That covers a `registered/` name and a foreign file such as an SQLite `-shm` or `-wal` sidecar. `open` stays `none` when nothing else is open.
  - A runtime cleanup failure appears only in the runtime warning, which names the directory to delete by hand. The warning goes to the operator, and the parent adds no `open` item for it. `removeTurnTmpdir` warns with the directory that it did not remove and says to delete it by hand. The runtime adds no envelope field for it.
  - An entry that is the turn directory of another agent-loop process on the host, such as a
    concurrent run, carries the prefix `registered/`, for example `registered/al-Ab1234`. A process registers each turn directory in the runs root with its device and
    inode, and the entry is marked only while it is still that directory.
    A turn can write a registration for a directory of its
    own, so the prefix is a hint and never proof: the entry stays listed, and the parent creates no
    item for it by itself.
  - The runtime cannot attribute an entry to the turn, and it does not delete one, so the parent cannot prove ownership. The parent never deletes an entry that `inheritedTmpdirEntries` names: it leaves removal to the user. A reviewer `Notes` line never makes an entry safe to delete.
  - Every reviewer or worker turn that read the directories before it started carries the field.
    The turns are an ok turn, a handled error, a turn that a mutation or a snapshot error halted,
    and a canceled turn.
  - The `role dispatch` envelope and the state file `lastResult` carry it for a halted or
    interrupted dispatch.
  - A turn that cannot carry it is one whose process ended
    without a throw, for example a crash or a kill, and one whose before-read
    failed. A run that the next call marks `interrupted` after such an end
    has none.

## `packageStoreEntries`

- A reviewer envelope carries `packageStoreEntries` only when entries changed during the turn in
  the pnpm package store that `node_modules/.modules.yaml` of the work tree records as `storeDir`.
  The field means that store changed, whoever changed it. It never claims that the reviewer's
  install used that store: an install into a store other than the recorded one gives no field,
  whatever selected that store (`pnpm_config_store_dir`, `PNPM_HOME`, `XDG_DATA_HOME`, a config
  file, or a `--store-dir` flag), and so does a work tree that never ran an install. A recorded
  store that config selected is reported like any other.
  - The field names the entries relative to the parent of the recorded `storeDir`, at most 20. Examples are `v11/projects/<hash>`, `v11/links/<package>`, and `v11/index.db`. The names are redacted like the test command output and never hold content. It is advisory: the store is shared with other processes, so the runtime cannot attribute a change and does not revert one. The runtime reads names, sizes, and times only, never file content.
  - The read has a 5-second bound and a 10,000-entry bound per directory, the store root included. No file system call starts after that bound. A store that it cannot read within the bound carries no field. The recorded file is read up to 1 MiB. A file that is missing, unreadable, longer than that, or without a store, or not valid JSON, carries no field. A store path that is not absolute carries no field.
  - The runtime parses the file strictly. The two reads of a turn must see the same root, or the
    turn carries no field. The read has its own bound and takes
    no turn signal. Every reviewer turn that read the store before it started carries the field: an
    ok turn, a handled error, a turn that a mutation or a snapshot error halted, and a canceled
    turn. The `role dispatch` envelope and the state file `lastResult` carry it for a halted or
    interrupted dispatch.
  - The parent runs the dependency install of a new run's work tree before it dispatches a
    reviewer turn of a concurrent run, where it can.
  - pnpm records each project that it installs under `projects/` in the store. When the parent ran
    its own dependency install in another work tree while a reviewer turn ran, a
    `packageStoreEntries` entry under `projects/` can come from that install. Report that entry
    under `notes` in the finish summary, and name the install, not under `open`.
  - Report every other `packageStoreEntries` entry under `open` in the finish summary, and do not
    treat it as a reason to reject.

## `hookOutsideSlot`

- A worker envelope carries `hookOutsideSlot` only when a `pre-commit` or `pre-push` hook run of
  the turn counts as outside. A run counts as outside when its start-to-exit span is not fully
  inside one interval in which a test-slot wrapper held a slot during that turn; an endpoint outside
  either edge is enough. Only a worker turn gets the trace2 target, and only when the runtime
  environment sets no `GIT_TRACE2_EVENT`. The runtime sets `GIT_TRACE2_EVENT` to a directory in the
  turn temporary directory, so only processes of the turn write there, and it forces
  `GIT_TRACE2_EVENT_BRIEF=0` and `GIT_TRACE2_MAX_FILES=0` so an inherited or configured brief or
  max-file setting cannot hide a run. It reads the hook start and exit events at microsecond
  resolution from that turn's files. Each entry names the hook only, such as `pre-commit`, and
  repeated runs add a count, such as `pre-push x2`, at most 20. It cannot tell whether the hook ran
  tests. A user `trace2.eventTarget` config loses events during turns. A Git build without trace2
  hook events gives no field, and an absent field then proves nothing. A read failure or a parse
  failure of the interval log or a trace2 file carries no field and logs a warning, so an absent
  field then proves nothing too. A concurrent slot interval of the same turn can cover an unwrapped
  hook.
  advisory: the parent reports it in the finish summary under `notes`, creates no `open` item, and
  does not reject on it.
