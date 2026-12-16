# A change outside the work tree

Part of the [orchestrator instructions](../orchestrator-instructions.md). Read this before init when the task changes state outside the work tree or uses a remote host. Read it after a turn of such a task that timed out or was canceled, and before you write a reviewer prompt for such a task.

An example is a service configuration that a worker applies on a remote host over SSH, with no repository diff.

For a task that changes or uses a remote host, put these rules in the worker prompt:

- Give each remote command that can be long its own bound on the remote host, for example `timeout <seconds>`, that ends before the turn timeout.
- Use a remote scratch path that holds the run-specific name that the parent gives in the prompt.
- Name in the report each remote process and scratch path that the turn started or created.

After a worker or reviewer turn of such a task that timed out or was canceled, and before the next dispatch, dispatch a worker turn that looks on that host for processes and scratch files of the run. Run no remote command yourself.

- Give that turn the run-specific name, the remote user, and the start and end time of the killed turn.
- End or delete only what all of this proof covers: the run-specific scratch path or command line, the remote user, and a start time inside the killed turn. For a scratch file or folder, its creation or change time is its start time.
- Leave anything else, and report it under `open` in the finish summary.

The parent skips the dependency setup before the first dispatch only when the task changes no tracked file and no turn runs a test. A later worker envelope restores the rule when its `workTree.head` differs from the base commit, when its `workTree.clean` is false, or when it carries no `workTree` field. Run the dependency setup before the next reviewer dispatch. No condition is keyed on the worker CLI.

The runtime identity fields cover the work tree only. For such a task, `reviewed.head` is the unchanged base commit, `reviewed.clean` is true, and no field identifies the out-of-tree state. The `--require-accept` gate compares work tree snapshots, so it passes after any later change to the out-of-tree state.

- An accept is the reviewer report on the out-of-tree state at the time of that turn, not an identity that the runtime checks.
- Name the out-of-tree system and its read-only limits in the reviewer prompt, for example no service restart and no file write on the host. The runtime mutation check does not see a write to that system.
- State in `verified` of the finish summary that `reviewed` identifies no change, and name what the reviewer checked on the out-of-tree system.
- Before init, tell the operator that the reviewer turn keeps the credentials of the user for that system, unless the operator chooses a sandboxed mode with `--reviewer-sandbox` ([Codex reviewer sandbox mode](reviewer-sandbox.md)). A sandboxed mode probably cannot reach the system.
