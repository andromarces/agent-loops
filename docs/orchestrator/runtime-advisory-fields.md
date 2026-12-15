# Runtime advisory fields of a reviewer or worker envelope

Part of the [orchestrator instructions](../orchestrator-instructions.md). Read this when an envelope carries any runtime advisory field below.

## `sharedGitChanged`

- The `sharedGitChanged` field also names the shared `core.bare`, `core.worktree`, and `extensions.*` config keys.
- The userinfo of a URL in a key name becomes `<redacted>`.
- Another process or another run on the host can cause a change.

## `mainWorkTreeChanged`

- For `mainWorkTreeChanged`, stop the run and leave the change to the user.
- A read-only access names no path.
- A watch, read, or bound failure reports no field, so the absent field proves nothing.
- At the turn end the watch closes first, then drains the queue and settlement under a 1000 ms deadline.

## `localSourceChangedInTurn`

- A worker or reviewer envelope carries `localSourceChangedInTurn` when a copied source of a linked run changed inside that turn window.
- The turn hashes each copied source in the main work tree before and after its child call.
- The field names the paths, at most 20, and never content.
- Never read, print, or quote the file to decide.

## `lockfileChanged`

- A worker envelope carries `lockfileChanged` when the turn changed a lockfile at the work tree root or a non-Node dependency file at any depth.
- Examples are `pnpm-lock.yaml` after a base branch merge and a `requirements.txt` in a subdirectory.
- When the runtime cannot read the dependency file list, the field names every lockfile and every non-Node path known from the other read.
- The field covers `requirements*.txt`, `constraints*.txt`, `Pipfile.lock`, `poetry.lock`, `pdm.lock`, `uv.lock`, `Cargo.lock`, `go.sum`, `Gemfile.lock`, and `composer.lock` at any depth.
- Ignored paths are never read.
- The field redacts each path like the other path fields, names at most 20 paths, and keeps a fixed root lockfile name byte-identical.

- A reviewer or worker envelope has `inheritedTmpdirEntries` only for entries appearing directly
  in the inherited temporary directory or a literal system temporary directory during the turn: a
  worker turn can write in the inherited directory, and such an entry is reported too. A worker turn reads the literal roots independently of the inherited directory: a failed or slow inherited read drops only inherited entries, and a literal-root entry is still reported. The worker inherited read is bounded at 5 seconds, and the bound covers every inherited filesystem call, including the readdir, the TMPDIR realpath, and the `registered/` identity lookup, and a read that passes the bound drops only the inherited entries and logs a warning, so an absent inherited entry then proves nothing. A worker turn fills the cap with its literal-root entries first, then adds inherited entries. A reviewer turn keeps its unbounded read, and a reviewer read that takes over 5 seconds still reports its entries.
- The field names the entries, redacted like the test command output, and never their content, at most 20.
  It is a diagnostic. The directories are shared with other processes. The runtime cannot
  attribute an entry to the turn, and it does not delete one.
- For `inheritedTmpdirEntries`, only the turn directories that this process created, matched by
  exact name, are left out.
  - A turn directory is left out only until the removal ends. A directory that the removal refused
    or failed on, such as a replacement of the turn directory, is listed.
  - Every other entry of the one post-turn read is listed, an `al-` name too. An entry that the
    repair creates stays unseen.
  - The runtime reads the directories once after the last child call of the dispatch and before
    the closing-block repair, with no re-read and no wait. The field creates no `open` item by
    itself, and it never refuses a finish.
  - On macOS the usual inherited directory is under `/var/folders` when `TMPDIR` is set. The
    report follows `os.tmpdir()`, the inherited directory, whatever path it names, and it also
    reads the literal system temporary directories that differ from it. The literal roots are
    `/tmp` and `/private/tmp` on POSIX, and there are none on Windows, where a Git Bash `/tmp`
    resolves to the inherited directory.
  - A literal root that resolves to the inherited directory while that directory is read too is
    left out of the extra read, and a new entry there is reported once as an inherited entry. One
    write gives one name. A root that holds the inherited directory, as with
    `TMPDIR=/tmp/<sub>`, is read.
  - An entry of a literal system temporary directory carries the prefix `literal-tmp/`, for example
    `literal-tmp/x` for a write to `/tmp/x` on macOS. The prompt forbids that write,
    and the field names it after the turn. The entry is unattributed like every other entry: the
    parent names it to the user and deletes nothing. Another process can hold the same name.
    A turn that reports its own leftover makes it actionable.
  - A `literal-tmp/opencode-pty-<uid>` name, where `<uid>` is a numeric user id, is the
    OpenCode pty daemon's runtime folder, an expected tool entry on any turn: the parent adds no
    `notes` item and no `open` item for it.
  - An entry that a turn explicitly reports as its own leftover stays actionable: report it under
    `open` and name the turn report. A runtime cleanup failure stays actionable: `removeTurnTmpdir`
    warns with the directory that it did not remove and says to delete it by hand. The runtime adds
    no envelope field for it.
  - An entry that is the turn directory of another agent-loop process on the host, such as a
    concurrent run, carries the prefix `registered/`, for example `registered/al-Ab1234`. A process registers each turn directory in the runs root with its device and
    inode, and the entry is marked only while it is still that directory.
    A turn can write a registration for a directory of its
    own, so the prefix is a hint and never proof: the entry stays listed, and the parent creates no
    item for it by itself.
  - The runtime cannot attribute an entry to a turn, so the parent cannot prove ownership. The parent never deletes an entry that `inheritedTmpdirEntries` names: it leaves removal to the user. A reviewer `Notes` line never makes an entry safe to delete.
  - Every reviewer turn that read the directory before it started carries the field, a failed, halted, or canceled turn too.
  - Every reviewer or worker turn that read the directories before it started carries the field.
    The turns are an ok turn, a handled error, a turn that a mutation or a snapshot error halted,
    and a canceled turn.
  - The `role dispatch` envelope and the state file `lastResult` carry it for a halted or
    interrupted dispatch.
  - A turn that cannot carry it is one whose process ended
    without a throw, for example a crash or a kill, and one whose before-read
    failed. A run that the next call marks `interrupted` after such an end
    has none.
- A reviewer envelope carries `packageStoreEntries` only when entries changed during the turn in
  the pnpm package store that `node_modules/.modules.yaml` of the work tree records as `storeDir`.
  The field means that store changed, whoever changed it. It never claims that the reviewer's
  install used that store: an install into a store other than the recorded one gives no field,
  whatever selected that store (`pnpm_config_store_dir`, `PNPM_HOME`, `XDG_DATA_HOME`, a config
  file, or a `--store-dir` flag), and so does a work tree that never ran an install. A recorded
  store that config selected is reported like any other.
  - The
    field names the entries, relative to the parent of the recorded `storeDir`, such as
    `v11/projects/<hash>`, `v11/links/<package>`, or `v11/index.db`, redacted like the test command
    output, and never their content, at most 20. It is advisory: the store is shared with
    other processes, so the runtime cannot attribute a change to the turn, and it does not revert
    one. The runtime reads names, sizes, and times only, never file content, within 5 seconds and
    10,000 entries per directory, the store root included, and the read stops at that bound: no file
    system call starts after it. A store that it cannot read within the bound carries no field. The
    recorded file is read up to 1 MiB. A file that is missing, unreadable, longer than that, or
    without a store, or not valid JSON, and a store path that is not absolute, carries no field.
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
