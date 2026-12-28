# A change outside the work tree

Part of the [orchestrator instructions](../orchestrator-instructions.md). Read this before init when the task changes state outside the work tree or uses a remote host. Read it after a turn of a remote-host task that timed out or was canceled. Read it before you write a reviewer prompt for a task that changes state outside the work tree. A commit, push, or pull request edit does not count.

An example is a service configuration that a worker applies on a remote host over SSH, with no repository diff.

The parent skips the dependency setup before the first dispatch only when the task changes no tracked file and no turn runs a test. A later worker envelope restores the rule when its `workTree.head` differs from the base commit, when its `workTree.clean` is false, or when it carries no `workTree` field. Run the dependency setup before the next reviewer dispatch. No condition is keyed on the worker CLI.

The runtime identity fields cover the work tree only. For a task that changes only state outside the work tree, `reviewed.head` is the unchanged base commit, `reviewed.clean` is true, and no field identifies the out-of-tree state. The `--require-accept` gate compares work tree snapshots, so it passes after any later change to the out-of-tree state.

For a change outside the work tree:

- An accept is the reviewer report on the out-of-tree state at the time of that turn, not an identity that the runtime checks.
- Name the out-of-tree system and its read-only limits in the reviewer prompt, for example no service restart and no file write on the host. The runtime mutation check does not see a write to that system.
- State in `verified` of the finish summary that `reviewed` identifies no change, and name what the reviewer checked on the out-of-tree system.
- Before init, tell the operator that the reviewer turn keeps the credentials of the user for that system, unless the operator chooses a sandboxed mode with `--reviewer-sandbox` ([Codex reviewer sandbox mode](reviewer-sandbox.md)). A sandboxed mode probably cannot reach the system.

## Remote host

For a task that changes or uses a remote host, put these rules in the worker prompt, with a run-specific name that you choose:

- Give each remote command that can be long its own bound on the remote host, for example `timeout <seconds>`, that ends before the turn timeout.
- Use a remote scratch path that holds the run-specific name.
- Name in the report each remote process and scratch path that the turn started or created.

After a worker or reviewer turn of such a task that timed out or was canceled, make the next dispatch a worker turn that looks on that host for processes and scratch files of the run. Run no remote command yourself. Put these items in the prompt of that worker turn:

- The run-specific name, the remote user, and the start and end time of the killed turn.
- The ownership proof, all parts required: the run-specific name in the scratch path, the working directory, or the command line, the remote user, and a process start time or a file creation time inside the killed turn. A change time is no proof.
- End or delete only what the whole proof covers. Leave anything else, and name it in the report.

Report each entry that the worker left under `open` in the finish summary.

An interrupted run still needs the maintainer decision of [Blockers and terminal states](blockers-and-terminal-states.md) before that dispatch. When the run permits no worker dispatch, for example in mode `review-only` or with no step left, dispatch none for this check, and report the unchecked host under `open` or in the abort reason.
