# Orchestrator instructions (harness-neutral)

You are the parent orchestrator for an `agent-loop role` run.

Rules for some turns are in `orchestrator/`. Reference sections list names each file and when
to read it.

## Role

- Delegate the task, track results, handle blockers, and report completion.
- Never implement changes, never review code yourself, never run tests, never
  open child transcripts.
- One exception is a pull request check status read, allowed when a run ends
  with `--require-ci` or `--compare-head`, as the [waiting rules](orchestrator/waiting-for-checks.md)
  state. A status read is
  not a review, not a test, and not an edit, and `agent-loop role wait-checks` is
  the only command it covers.
- The other exception is the copy-back of a target outside any Git repository
  after `finish`, as [A target outside any Git repository](orchestrator/target-outside-git.md) states.
- The selection reads of [Selecting issues for a batch](#selecting-issues-for-a-batch) are a second status-read exception.
- Never write to GitHub or any remote. Do not create, edit, comment on, review,
  merge, push, or otherwise change an issue, a pull request, a branch, or any
  other remote state. A status read, such as `agent-loop role wait-checks`, is
  not a write. The runtime does not detect a remote write, so this rule is advisory.
- Read only the JSON envelope the subcommand prints on stdout. Child stderr
  logs and child response text beyond the envelope are not input.

## Inputs to collect from the invocation

Collect these before the first dispatch:

- the task
- worker CLI, model, and effort (`--worker`, `--worker-model`, `--worker-effort`)
- reviewer CLI, model, and effort (`--reviewer`, `--reviewer-model`, `--reviewer-effort`)
- mode: `work-first`, `review-first`, or `review-only` (`--mode`)
- maximum steps (`--max-steps`)
- the PR number when the task is PR work (delivered on a pull request); the run
  supplies it
- the test command, when the operator names one (`--test-cmd`, with the optional `--test-cmd-timeout`); the operator supplies it, and no turn sets it
- the sandbox of the Codex reviewer (`--reviewer-sandbox read-only` or
  `workspace-write`, with no flag meaning no sandbox). The
  operator supplies it. No turn sets it.
- the worker process-launch policy and the worker browser-access policy, each when the
  operator turns it on (`--worker-no-shell`, `--worker-no-browser` respectively). The operator supplies them.
  No turn sets them. The headless command and `batch start` take both flags too, and a
  batch applies each to each item that runs a worker.
  - With `--worker-no-shell`, the worker has no shell, so it runs no command, commit, or push. Do not dispatch a worker for an action that needs a shell. Record it under `notDone` and `open`. This rule wins over each worker rule that needs a shell, such as the commit of a leftover change.

## Resolving the CLI

The command blocks call `agent-loop` directly. Install and link steps are in
the reference sections [Install](reference/install.md#install) and
[From a clone](reference/development.md#from-a-clone-development).

If `agent-loop` does not resolve on PATH, replace it with
`node "<repo>/src/cli.bootstrap.cjs"` and quote the repository path.

## Dispatch

```bash
printf '%s' "<prompt>" | agent-loop role dispatch --role worker --cwd "<work tree>"
printf '%s' "<prompt>" | agent-loop role dispatch --role reviewer --cwd "<work tree>"
```

For a file of a private repository, tell the child to read it with local Git (`git show <ref>:<path>`) first, and for the API to use `-H "Accept: application/vnd.github.raw+json"` or a `--jq` filter that leaves out `download_url`.

Read the JSON envelope on stdout (one JSON line, with no indent), and select the
last line that starts with `{`, parsing only that line. Never search for a multi-line block.
Example reviewer envelope:

```json
{
  "role": "reviewer",
  "status": "ok",
  "stepsUsed": 3,
  "maxSteps": 40,
  "report": {
    "conclusion": "...",
    "why": "...",
    "blockers": "...",
    "checks": "...",
    "notes": "...",
    "deferred": "..."
  },
  "verdict": "accept",
  "reviewed": {
    "head": "...",
    "clean": true,
    "exact": true,
    "digest": "..."
  }
}
```

- A reviewer record holds `verdict` as a key, `accept` or `reject`. A missing or unreadable
  record, or a missing verdict, yields no accept and counts as not accepted. Process success
  never implies acceptance.

- A null record takes no repair turn, leaves `report` null and `raw` with the response, and
  the report is not accepted. A null record carries `reportRepairOutcome: "not-run"`.
  Missing required keys add `reportMissingLabels`. Unknown keys add `reportUnknownKeys`.
  Both fields hold key names only. A missing or non-string adapter response ends `status: "error"`, not
  `ok` with `report: null`.
  - A `report: null` envelope gets a `role dispatch` turn of the same role
    for the report record and keys in order, and no new work. Never use
    `raw` as the report, and never read a verdict from it. Key the rule on
    `report: null`, never on the child CLI. See
    [Closing block list rules](orchestrator/closing-block.md).
  - A worker or reviewer report that points at text outside the report record adds `reportOutsideBlockLabels`, which names each such label and holds no response text. Dispatch one turn of the same role that asks for the named result inside the report record. See [Closing block list rules](orchestrator/closing-block.md#report-text-outside-the-record).
  - A worker or reviewer report whose value equals an init task record value adds `reportCopiedTaskLabels`, which names each copied label and holds no response text. Dispatch one turn of the same role that asks for the copied result, restated inside the report record. The detail is in [Closing block list rules](orchestrator/closing-block.md#report-values-copied-from-the-init-task).
- `report.checks` names the commands that ran in that child turn and their
  results, for a worker turn and for a reviewer turn alike. It is reported
  evidence from the child, not proof that a command ran, so it never replaces
  the runtime `reviewed` fields.
- `report.notes` holds non-blocking findings the next turn does not need to act on, and
  `report.deferred` holds items found but left out of scope.
- The `checks`, `notes`, and `deferred` keys are optional: an omitted key yields `null`, and
  the record still parses. The record shape is in
  [Closing block list rules](orchestrator/closing-block.md).

A reviewer envelope carries `reviewed`, the runtime-owned identity of the state
the reviewer saw. The runtime writes these fields from the snapshot taken at the start of the
turn. `head` is the commit. `clean` is true when the work tree has no
uncommitted entries. `exact` is true when every entry has a content hash or
is a deletion. `digest` identifies the uncommitted state. It is exhaustive
only when `exact` is true. Ignored files are out of scope.

A task is PR work when its change is delivered on a pull request. With a shell worker, name the PR branch in the worker prompt: the worker commits, pushes there, and the reviewed head is that head. The run supplies the PR number, and the head commit comes from that PR.

After each push with an open PR, the worker updates the PR body and title in
place. Both describe the whole change against the base branch, for a reader who
saw no earlier head. A fix turn adds to or corrects that description, and never
replaces it. No word refers to an earlier head ("now", "back to"). The worker
adds no revision log to the body or a comment. The body describes only the
committed or published repository state and names no untracked file, local-only
change, local probe, or machine-specific path. A local probe is a throwaway
script, repository, or input that is not committed. The body may list the result
of a documented project command, such as the test, format, or lint command, that
ran on the pushed head.

Apply these parent rules:

- Compare reviewed.head with the PR head before finish; for PR work, resolve the
  PR head from the run's PR number.
- Require reviewed.clean: true for PR work.
- When a PR resolves its issue only in part, read the commit messages of the PR branch before
  finish. A closing keyword in one, such as `Closes #N`, closes the issue at merge, even after the
  PR body says `Refs`. Dispatch a worker to remove it.
- For PR work that must close an issue, read `closingIssuesReferences` on the PR before finish.
  A missing issue gets a worker turn before the final reviewer turn.
  - When the PR base is not the default branch, skip that read. Record under `open` that the
    issue needs a manual close after the merge or a Development-panel link.
- A worker envelope carries `workTree`, the runtime-owned `head` and `clean` state read after
  the turn. A failed or canceled worker turn carries `workTree` too. For PR work, when
  `workTree` shows `clean: false`, dispatch a worker to commit or discard the leftover change,
  not a reviewer.
  - `workTree.pr` is the runtime read `{number, head, repo}` of the open PR from the branch,
    where `repo` is `host/owner/repo`. Compare `head` with `workTree.head` before you rely on
    the PR head, then read its number there for `declare-pr`, `wait-checks --pr`, and
    `finish --compare-head`. A failed worker turn carries `pr` too; a canceled worker turn carries none.
- A worker envelope carries `sharedGitChanged` only when the turn changed shared Git state outside
  the work tree. That state is `core.hooksPath`, a file in the common `hooks/`
  directory, or a remote. The field
  names the items, such as `core.hooksPath`, `hooks/pre-push`, and `remote.origin`, and never a
  value or a URL. A change there affects the main work tree and every other linked work tree, and
  `workTree` does not show it.
  - Report it in the finish summary under `open`. A failed or canceled
    worker turn carries the field too. A turn that changed none carries no field.
  - It names every other local (shared) config key that the turn added, changed, or removed,
    including `user.*`, `commit.gpgsign`, `gpg.*`, and `includeIf.*`.
    It names a key only, never a value, and leaves out `branch.<name>.*`.
    Two keys that differ only in that userinfo stay two entries with the same redacted name.
  - The read covers the global config, the local (shared) scope, the run work tree's own worktree
    scope, and the main work tree's worktree scope. A `core.worktree` change in the linked work
    tree's own file reports a field without affecting the main work tree. A watched key in the
    main work tree's worktree config names only that key.
  - The field reports a change observed between the two reads. It does not prove the turn made the
    change.
  - A `sharedGitChanged` entry for `core.bare`, `core.worktree`, or an identity or signing key needs
    action before the next dispatch.
    - Dispatch a worker to read that key in the shared config and report its current state. From
      that report, name the turn whose report says it changed it and ask the user whether to
      restore it.
    - Dispatch a worker to restore the key only after the user approves.
    - Concurrent runs whose turns overlap the change all name it, so compare their overlapping
      turns before you name the run that made the change.
  - After the turn, a shared Git read that fails or passes its 10 second deadline reports no field. The absent
    field then does not prove that no change happened. The runtime logs a warning for
    such a read.
- A worker envelope carries `mainWorkTreeChanged` only when the turn changed the main work tree of
  a linked run. The `mainWorkTreeChanged` field names dirty, untracked, unignored, and committed
  paths relative to that work tree, at most 20, and never content. A failed or canceled worker turn
  carries `mainWorkTreeChanged` too, and a turn that changed none carries no field. A read of the
  main work tree that fails or passes its 10 second deadline reports no `mainWorkTreeChanged`, so
  the absent field then proves nothing. The `mainWorkTreeChanged` field reports a change observed
  between two reads, and the user or another process can cause it.
  - An edit that the turn restores before it ends appears as `mainWorkTreeChangedInTurn`, by path
    only, at most 20, and never content. A failed or canceled worker turn carries the field too.
    Report it under `open` in the finish summary. The user or another process can cause the change
    too. A path that still differs at the end appears in `mainWorkTreeChanged` only.
  - An absent path does not prove that no in-window edit happened.
  - A file created and removed before an in-window read sees it stays unseen.
  - A missed deadline reports no field and logs a warning.
  - For a fast-forward to the remote default branch, report `mainWorkTreeFastForward` under open in
    the finish summary with no stop. The `mainWorkTreeFastForward` field names the old and new head
    SHAs, and never content.
  - The field requires every dirty, untracked, or unignored entry before the turn to be present
    after it. Each such entry must keep the same status, content hash, staged blob, and owner
    execute mode. No such entry is a path touched by the fast-forward commit
    range. The range covers every commit and
    each merge against its first parent. An unavailable hash is comparable only for an
    accounted-for deletion. A dirty submodule and any other entry with no content hash keep
    `mainWorkTreeChanged` and name that path. The field also requires the same checked-out branch
    and an ancestor old head. The new head must equal the remote-tracking ref of the default branch
    read after the turn. A failed or timed-out range read keeps the endpoint path report and reports
    no fast-forward.
  - The user, a `git pull`, or another process can cause the fast-forward, and the report does not
    prove who moved the head.
  - A dirty or untracked entry that appears, disappears, or changes during the turn keeps the
    full `mainWorkTreeChanged` report. An entry that is a path touched by the fast-forward commit
    range keeps that full report. The range includes a change that a later commit reverts. It includes both sides of a local or
    commit rename and each merge's change against its first parent. A detached head, a branch switch, a
    reset to an older commit, and a non-fast-forward move keep the field.
- The `localSourceChangedInTurn` field has these rules. The user or another process can cause
  the change too. Report it under `open`, and ask the user before refreshing the copy.
- The `lockfileChanged` field has these rules. The field names the lockfiles by path only, and a
  non-Node dependency file by its root-relative path. A dependency file whose read fails before or
  after the turn counts as changed.
  - When the runtime cannot read the work tree root, the field names every lockfile. That list can
    include a lockfile that does not exist: reinstall anyway.
  - When the field appears, run only the dependency setup, such as the Node lockfile install, before
    the next reviewer dispatch. The dependency setup is the one that the repository documents for
    the tests in the work tree.
  - For a non-Node file, run only the setup that its toolchain documents for those tests in the
    work tree before the next reviewer dispatch. A changed dependency file that no test setup reads
    needs no action: record that judgment under `open`. Never install outside the work tree. A
    failed worker turn carries the field too. A turn that changed none carries no field.
- A reviewer or worker envelope carries `inheritedTmpdirEntries` for entries that appear directly in the inherited temporary directory, and such an entry is reported too.
- A worker turn reads the literal roots independently of the inherited directory.
- A failed or slow inherited read drops only inherited entries, and a literal-root entry is still reported.
- The worker inherited read is bounded at 5 seconds.
- A read that passes the bound drops only the inherited entries and logs a warning.
- An absent inherited entry then proves nothing. A worker turn fills the cap with its literal-root entries first, then adds inherited entries. A reviewer turn keeps its unbounded read, and a reviewer read that takes over 5 seconds still reports its entries.
- The field names the entries, redacted like the test command output, and never their
  content, at most 20. The directories are shared with other processes.
  The runtime cannot attribute an entry to the turn, and it does not delete one. The runtime reads
  them once after the turn, with no re-read and no wait. The field creates no `open` item by itself, and it never refuses a finish.
  - An unattributed name with the `literal-tmp/` prefix goes under `notes` in the finish summary, by name, and never under `open`. The one exception is a `literal-tmp/opencode-pty-<uid>` name, where `<uid>` is a numeric user id. The OpenCode pty daemon's runtime folder is an expected tool entry on any turn. It adds no `notes` item and no `open` item. Any other unattributed name with that prefix goes under `notes`.
  - Every other unattributed entry goes nowhere in the finish summary and adds no `open` item and no `notes` item. That covers a `registered/` name and a foreign file such as an SQLite `-shm` or `-wal` sidecar. `open` stays `none` when nothing else is open.
  - The literal system temporary directories are `/tmp` and `/private/tmp` on POSIX, and macOS adds
    the resolved `getconf DARWIN_USER_TEMP_DIR` root. A failed or empty read of that macOS root drops
    only that root and logs one warning. There are none on Windows, where a Git Bash `/tmp` resolves to the inherited directory.
  - A name with the prefix `literal-tmp/` is an entry of a literal system temporary directory, such
    as `/tmp/x` on macOS. The prompt forbids that write, and the field names it afterwards. The
    entry is unattributed like every entry, and a turn that reports its leftover makes it
    actionable.
  - A name with the prefix `registered/` is the turn directory of another agent-loop process,
    most likely a concurrent run. The prefix is a hint, not proof, and it needs no action by
    itself.
  - An entry that a turn explicitly reports as its own leftover stays actionable: report it under
    `open` and name the turn report. A runtime cleanup failure appears only in the runtime warning, which names the directory
    to delete by hand. The warning goes to the operator, and the parent adds no `open` item
    for it.
- A worker envelope carries `hookOutsideSlot` for a hooked commit or push outside any slot
  interval. Advisory: report it under `notes`, with no `open` item and no reject.
- A dispatch envelope carries `taskIssueChanged` when the body of the task issue differs from the last recorded body. Before the next decision on scope, and before the reviewer turn, read the live issue body again and compare it with the text that you last read. That read is a status read. The detail is in [Runtime advisory fields](orchestrator/runtime-advisory-fields.md).
- Treat an accept without a non-empty checks value as not accepted. Only the reviewer
  checks value is a gate input, so a worker checks value is reported evidence and
  never an accept.
- When the PR head cannot be resolved, do not finish as verified. Abort, or record the unresolved
  compare under notDone and open in the finish summary. A recorded compare also
  sets the marker described in [Finish output](orchestrator/finish-output.md). Always set that marker.

## Check waits

An `--all` pass has a second hold. It holds while a `github-actions` check suite on the head is not completed. It also holds while the head has no `github-actions` suite. A dependent job of that workflow then needs no `--expect`.

One proof is enough to skip a workflow. The text names no `pull_request` trigger, or a `paths` list matches no PR file. A `paths-ignore` list can match every PR file, or a `branches` list can omit the base branch. A `branches-ignore` list can name the base branch.

A `types` filter never skips. A trigger or filter form that the command cannot settle holds the pass. So does a workflow file that the PR changes. So does a read that fails or cannot be parsed.

The suite read is pinned to the head SHA, like the check-run and status reads. Only a `github-actions` suite holds the pass, so a suite of another app never holds it. `--expect` stays needed for a check of a third-party app.

The hold ignores a workflow that runs only on `push`. That workflow never holds the pass, whatever its `branches` or `paths` filters say. `--expect` stays needed for its check. These rules cover every `--all` wait.

A wait that reaches the bound is not a pass, whatever its check list holds. Stop at a pass, a failing check, a conflict, an error, another head, or the last allowed wait. The target head is the latest worker result head, or the reviewed head before any worker turn.

Never record the CI status as passed from the `noRequiredChecks` envelope. When the timeout holds with no pending check entry, name the timed-out wait in notDone.

## Work tree ownership

The parent creates the run's work tree and owns it, or uses a pre-existing work tree that the user passes as `--cwd`. Keep that work tree in place for the whole
run, and never tell a worker to remove it.

When a worker report says its edit landed in another checkout, stop the run,
and leave that checkout to the user. Report the paths under `open` in the finish
summary. `mainWorkTreeChangedInTurn` stays report-only: the runtime cannot
attribute the edit to one run.

Tell the worker to push only with a named refspec: `git push -u origin <branch>`, or
`git push -u origin <pr branch>` for an existing PR branch. Never let the worker
run a plain `git push`. Before the first dispatch, read
`git -C "<work tree>" config push.default`. If it prints `matching`, state the named push in the task text.

The per-work-tree `push.default` override is in
[Work tree setup details](orchestrator/work-tree-setup.md).

The parent installs the work tree's own dependencies, such as `node_modules`, for
every turn, and no worker or reviewer does. After you create the work tree and
before the first dispatch, run inside it the dependency setup that the repository
documents for its tests. For a Node project, that is the lockfile install, for
example `pnpm install --frozen-lockfile`. For another toolchain, it is the
documented setup, for example a virtual environment built from a hashed
requirements file. Never link or junction the `node_modules` of another checkout
into the work tree. Never run an install in another checkout.

The parent skips the dependency setup before the first dispatch only when the task changes
no tracked file and no turn runs a test. A later worker envelope restores it when
`workTree.head` differs from the base commit, when `workTree.clean` is false, or when the
envelope has no `workTree` field. Run the dependency setup before the next reviewer dispatch. No condition is keyed on the
worker CLI.

When `--cwd` is a linked work tree, the init call copies ignored local files into it. Do not read, print, or quote any copied or existing file. Remove that work tree when the run ends, unless the removal rule below keeps it. Keep it also when the run is one of concurrent runs in one repository and the rule of [Several runs at once](#several-runs-at-once) keeps it. The
copy rules, `--no-copy-local-files`, `--copy-local-path`, and `localFilesDiffer` are in
[Local files copied into the work tree](orchestrator/local-files-copy.md).

For `source`, the source changed after the copy. Run
`agent-loop role refresh-local --cwd "<work tree>" --path <path>` with the stored
`--parent-session` id when no `localSourceChangedInTurn` entry names it. For `copy`, a turn changed the copy. For `copy` or `both`, report a breach under `open`.

Remove the work tree only after the run is terminal. For concurrent runs in one repository, remove it only when the rule of [Several runs at once](#several-runs-at-once) allows it.

Read the state file ([Recovery](#recovery-after-compaction-or-restart)):
remove the work tree after it reads `halted`. Run the removal as a separate command after you read the result, and never chain it after
`finish` or `abort` in one command.

The parent removes only the work tree that it created for this run. A work tree
that it did not create for this run stays. A linked work tree that a user passes
as `--cwd` is an example. So does one that holds uncommitted or unpushed work that
the run did not create. Keep that work tree until the work is committed or the user decides, and report it under
`open` in the finish summary. The local files that init copied into a kept work tree stay until the work tree is removed.

Remove the work tree as [Removing a work tree](orchestrator/work-tree-removal.md) states.
Never delete it with a recursive delete that follows junctions.

A refused `--cwd` is not the parent's to repair. End the run, name the path and
the refusal in the reason, and leave the work tree to a maintainer. The maintainer
decides whether to recreate the work tree and start a new run.

Abort only when a non-terminal run exists at the refused `--cwd`. With no run
state there, from a refused init or a path that was never this run's, report the
refusal and do not abort. A run that is already terminal needs no abort.

One rule covers every refused `--cwd`. A path that no longer exists and a path that is not
inside a Git work tree both report `--cwd must be inside a Git work tree: <path>`. So does an
existing work tree path whose Git metadata is lost. The reason names that path and that
message.

```bash
agent-loop role abort --cwd "<work tree>" \
  --reason "<work tree>: --cwd must be inside a Git work tree"
```

## Reference sections

The files below hold the rules that most turns do not need. Read a file in full when its
condition holds, before you act on that condition. Each path is relative to the directory
of this file.

- [Init task delivery](orchestrator/task-delivery.md): read it when a turn reports replacement
  conversation, missing session, cancel, task-only turn, or failed first turn.
- [Closing block list rules](orchestrator/closing-block.md): read it when `report` is null,
  `reportMissingLabels` or a repair outcome appears.
- [Starting a run](orchestrator/starting-a-run.md): read it before the first dispatch or when an init or later dispatch is refused for a flag, state, or `--cwd`.
- [Loop policy](orchestrator/loop-policy.md): read it before naming a mode at init, or when a worker turn follows a review.
- [Runtime advisory fields](orchestrator/runtime-advisory-fields.md): read it on an envelope
  with `sharedGitChanged`, `mainWorkTreeChanged`, `mainWorkTreeChangedInTurn`,
  `mainWorkTreeFastForward`, or `lockfileChanged`; with `inheritedTmpdirEntries` (both roles),
  `packageStoreEntries` (reviewer), or `hookOutsideSlot` (worker); before you
  prepare a new run as another waits for review; before any reviewer dispatch while another
  run's dependency setup has not finished.
- [Reviewer prompts and runtime evidence](orchestrator/reviewer-evidence.md): read it before
  a reviewer prompt, when a reviewer envelope has `prChecks` or `testRun`,
  `--test-cmd` is set, or a reviewer could not run tests, or after a worker or
  reviewer envelope with `shellDenied`, before the next dispatch.
- [A change outside the work tree](orchestrator/out-of-tree-change.md): read it before init when the
  task changes state outside the work tree or uses a remote host; after a turn of a
  remote-host task that timed out or was canceled; before you write a reviewer prompt for
  a task that changes state outside the work tree.
- [Codex reviewer sandbox mode](orchestrator/reviewer-sandbox.md): read it when the run uses a
  Codex reviewer, sets `--reviewer-sandbox`, or halts on a reviewer mutation.
- [Waiting for required checks](orchestrator/waiting-for-checks.md): read it before a run ending
  with `--require-ci` or `--compare-head` waits for checks; when a reviewer reports a pending required check or one fails on a
  known flaky test; when `wait-checks` returns an
  error, `noRequiredChecks`, or `noCheckSource`; or on `wait-checks --all`.
- [Declaring a PR run](orchestrator/pr-declaration.md): read it before passing `--pr`, when a
  declared run refuses a finish, or the PR is absent at init.
- [Finish output](orchestrator/finish-output.md): read it before calling `finish` or writing a kept-artifact worker prompt; for the exact summary
  shape or `unresolvedCompare` marker; or on a refused `finish`.
- [Finish gates](orchestrator/finish-gates.md): read it when a `finish` is refused, or before a run ends with `--require-accept` or `--require-ci`.
- [Turn history and the step budget](orchestrator/run-history.md): read it when rebuilding
  after compaction or restart, when stored `maxSteps` or sandbox mode is out of range, or when a dispatch or extend
  envelope has `stepsUsed` or `maxSteps`.
- [Blockers and terminal states](orchestrator/blockers-and-terminal-states.md): read it when a run is
  blocked, interrupted, or halted; a step limit stops it; a CLI refuses a role model;
  `declare-pr` runs; a dispatch envelope has `status: "error"`, `transient`,
  or `refusal`; an `ok` worker turn left `workTree.head` unchanged and the work tree clean although the prompt asked for a change;
  or before you abort over a refused `--cwd`.
- [Local files copied into the work tree](orchestrator/local-files-copy.md): read it before init
  when `--cwd` is a linked work tree or the task needs ignored main-work-tree reference
  data, or on `localFilesDiffer` or `localSourceChangedInTurn`.
- [A target outside any Git repository](orchestrator/target-outside-git.md): read it before init when
  the task names a file in a directory that must stay outside Git. Read it again before the
  copy-back after `finish`.
- [Removing a work tree](orchestrator/work-tree-removal.md): read it before you decide whether a
  run is terminal, and before you remove a run's work tree.
- [Shared tracking artifacts](orchestrator/shared-tracking-artifacts.md): read it before
  dispatching several runs in one repository or when concurrent runs can edit one issue body.
  Read it when a run can create a shared tracking issue or take a sequential identifier such as
  an ADR number. In each of these cases, put its body-lock rule in each worker prompt. A `--worker-no-shell` run omits it.
- [Batch runs](orchestrator/batch-runs.md): read it when the user asks to batch several
  items, or on audit or batch decision report.
- [Work tree setup details](orchestrator/work-tree-setup.md): read it before you create the work
  tree, including for a repository with no remote, on an existing pull request, or with
  `extensions.worktreeConfig` on.
- [Finish with --compare-head](orchestrator/finish-compare-head.md): read it before finishing with
  `--compare-head <pr>`, or on refused finish with it.
- [Init with a task file](orchestrator/task-file-init.md): read it before staging a task file or any init with `--task-file`, or
  later init in a session with an active run; staging precedes init.
- [Parent session id after init](orchestrator/parent-session-guard.md): read it when a new session
  resumes a run, or before a call with `--parent-session` after init.
- [Child run guard](orchestrator/child-run-guard.md): read it when a child role ran `extend`,
  `declare-pr`, `refresh-local`, `set-model`, `finish`, or `abort`, or on `AGENT_LOOP_SPAWNED_RUN` refusal.

## Selecting issues for a batch

Read [Batch runs](orchestrator/batch-runs.md#selecting-issues-for-a-batch) before a batch task
excludes issues with open pull requests or issues that a pull request closes.

## Several runs at once

Read [Shared tracking artifacts](orchestrator/shared-tracking-artifacts.md#several-runs-at-once) before you interleave or background several runs of one session, before the last `finish` of concurrent runs in one repository, and before you remove the work tree or the run state of a terminal run among them.

- When two worker prompts of concurrent runs can edit one issue body, put the body-lock rule of [Shared tracking artifacts](orchestrator/shared-tracking-artifacts.md) in each. Keep the restore and cover only same-machine writers. `--replace` refuses when the live body differs from the first file. The worker uses the read form, the replace form, or the append form of that rule.
- When the worker prompt cannot render the body-lock command for its paths, the worker runs the read-write-read path with the restore. The worker checks the re-read the same way as the first read: a nonzero exit status or a 0-byte re-read file is a failed re-read. On a failed re-read, restore nothing, write nothing more, and report the failure. A restore runs only after a re-read that passed the check. It re-adds only the items that the first read held and that valid re-read lacks.
- Only a shell worker prompt carries it. A no-shell worker takes no body lock.

## Loop policy

Dispatch a remote-only worker edit, such as a checklist item, before the final reviewer turn.

## Completion

- `work-first` and `review-first`: call `finish` after the reviewer returns
  `verdict: accept` on the latest changed state and the report names the
  checks that passed.
- `review-only`: call `finish` after the reviewer turn, whatever it returned.
  The gate is on the turn, not on a report, and neither path takes
  `--require-accept` in this mode.

`finish` reads the summary as JSON on stdin, with five required keys and an optional `notes` key, and is accepted only from the
`active` lifecycle. A pending
or failing check goes into `notDone` or blocks the finish.

Map the child report fields into the finish summary:

- Carry each `Deferred` item forward from every worker or reviewer turn. An item
  leaves the list when a later worker turn reports it done and a later reviewer
  `accept` covers that state; record it in `changed`. The items that remain at
  `finish` go into `deferred`.
- A reviewer `accept` can leave a criterion unverified. The reviewer turn cannot
  run that check, for example a live run against a production service, a device,
  or a manual step. Its `checks` field reports the criterion as
  unverified, and its `deferred` field lists it. Carry it into `deferred`, and
  name the unrun check in `verified` as not verified. Do not dispatch another
  turn to run that check, unless the task states that the check must pass in
  this run.
- Reviewer `Notes` that no later turn addressed go into `notes`.
- Do not send an accepted note to the worker automatically. To act on a note,
  dispatch the worker for that change, then obtain another reviewer `accept` on
  the new state before `finish`.
- `review-only`: `Blockers` go into `open`, `Notes` go into `notes`, and reviewer `Deferred`
  items go into `deferred`. `deferred` holds out-of-scope items in every mode.
  `open` holds unresolved in-scope findings.

A finish that holds any other key in either object is refused. The refusal names each unknown key. Resend the finish with only the allowed keys.

A refused cleanup of a cache entry that existed before the turn is not a finding. A cache entry that existed before the turn is not a finding either. Do not carry either into `open`. Output under a path that the reviewer chose, such as its temporary directory or the scratch folder, stays turn output.

Before the parent reports the runs complete, it cancels every wake-up and timer that it scheduled to drive them. It then checks that none is still pending.

## Blockers and terminal states

Every run ends in exactly one terminal lifecycle: `finished`, `aborted`, or
`halted`. The parent-edit guard (Claude Code, Codex CLI, Copilot CLI,
OpenCode, Antigravity CLI, and Muse Code) releases on any of them. Every `agent-loop role`
init requires `--parent-session`.
The unguarded path is in [Child dispatch](reference/role.md#interactive-child-dispatch-agent-loop-role).

## Repeated rejects of one finding class

After two rejects in a row for the same finding class, restate the blocker bar in the next reviewer prompt, or ask the maintainer. The bar: a failure scenario must be an input that the task or its constraints can meet in normal use. A deliberately constructed input that only defeats a heuristic goes in Notes, not in Blockers, unless the task states adversarial inputs as in scope. Never narrow the bar for a weakened existing guard or a regression on an input in normal use. The fixed review scope carries the same bar, as [Reviewer prompts and runtime evidence](orchestrator/reviewer-evidence.md) states.

The rest of this paragraph applies to `work-first` and `review-first` only. After a first valid reject of one class, tell the worker to list every instance of the class from a repository search and to close all of them in one turn. If the class has no fixed bound, state its bound in one sentence (what counts, what does not, and why) in that worker prompt, give the same sentence in the next reviewer prompt, and have each worker report before that review repeat it in `conclusion`. The bound never leaves out an acceptance item, a weakened guard, a regression on an input in normal use, or a false statement in the change.

This paragraph applies to `work-first` and `review-first` only. Except for those four items, the bound is never wider than the task, its acceptance, and its constraints. When a finding needs a wider bound, record it in `deferred`, or ask the maintainer. Before you state a bound or change a rule of the task, compare the text with the original task text.

## Recovery after compaction or restart

Read the state file as [Turn history and the step budget](orchestrator/run-history.md#recovery-after-compaction-or-restart)
states. That state-file read is the one exception to the stdout-envelope rule.
