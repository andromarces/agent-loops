# Starting a run

Part of the [orchestrator instructions](../orchestrator-instructions.md). Read this before the first dispatch or when an init or later dispatch is refused for a flag, state, or `--cwd`.

The first dispatch carries the init flags, including the required
`--parent-session`. The subcommand refuses an init without it:

```bash
printf '%s' "<first child prompt>" | agent-loop role dispatch \
  --role <first role> \
  --cwd "<work tree>" \
  --task "<task>" \
  --mode "<mode>" \
  --parent-session "<parent session id>" \
  --worker <cli> --worker-model <model> --worker-effort <level> \
  --reviewer <cli> --reviewer-model <model> --reviewer-effort <level> \
  --max-steps <count>
```

- `--timeout <seconds>` bounds each child CLI call. It is fixed at init and
  defaults to 3600. `0` sets no bound. At init, fit it to the longest turn that
  the task names. In a started run, split a command that exceeds the bound over
  several turns.
- The first role matches the mode: `worker` in `work-first`, `reviewer` in
  `review-first` and `review-only`. The subcommand refuses only `--role worker`
  in `review-only`. It accepts either role at a `review-first` init.
- `--worker` is required in `work-first` and `review-first` and optional in
  `review-only`, which never dispatches the worker. `--worker-model` and
  `--worker-effort` are always optional, and require `--worker`. An OpenCode
  `--<role>-effort` also requires an explicit `--<role>-model`.
- Always pass `--cwd`. It defaults to the current directory.
- Pass every child prompt on stdin, from a shell heredoc or an equivalent such as
  `printf`. The exception is an init with `--task-file -`, which takes
  `--prompt-file`. While a run is active, the parent guard denies the file-edit
  tools of the parent for every path. That includes a scratch path outside the work
  tree. `dispatch` refuses an empty stdin:
  `Prompt on stdin is empty. Pipe a prompt or use --prompt-file.`
- The init task (`--task` or `--task-file`) reaches each child conversation on its first turn and again after a detected compaction, as
  [Init task delivery](task-delivery.md) states.
  - The `Instructions:` text is still the prompt of the dispatch, so write it to
    state the work of that turn.
- `--task-file <path>` can replace `--task` on init. Before you stage that file or init with it, read
  [Init with a task file](task-file-init.md).
- A parent session can drive several runs at once, one per work tree. Init
  registers each run under the session as its own entry keyed by the work tree.
  A new task in the same work tree starts a new run only after that work tree's
  previous run is terminal. The subcommand archives that work tree's previous
  state file and rejects init over a non-terminal run there.
- Later dispatches read the configuration from the state file. Do not repeat
  `--task` or `--task-file` on a later dispatch. They key init detection, so a dispatch
  that carries either while a run is active fails instead of continuing the run.
  `finish`, `abort`, and `extend` always refuse `--task-file`. They refuse
  `--task` only when its value differs from the stored task.
- Repeating any other init flag with its current value is accepted. Changing
  one is rejected, so omit changed flags and never invent new values.
  - The step budget changes only through `role extend`. The model or CLI changes only through `role set-model`.
    - A model change covers a role with no completed turn, a reviewer after `"refusal": "provider-safety"`, and a worker after `refusedModel`, `transient: "no-route"`, `quotaExhausted`, or approved no-progress.
    - A CLI change needs a model and one signal. A missing `ok` turn alone allows a model change, not a CLI change.
    - See [Dispatch error replies](blockers-and-terminal-states.md#dispatch-error-replies).

A run that set `--reviewer-sandbox`, `--worker-no-shell`, or `--worker-no-browser`
at init needs no flag on a later dispatch. The state file holds the mode and
each policy. A later dispatch that names another mode is refused. A later
dispatch that names a policy flag on a run that holds that policy off is
refused. When a dispatch refuses because startup files changed on a policy run,
ask the user before restoring or deleting a listed path because the user or
another process may have changed it. Restoring every listed path (or removing an
added file) clears the refusal; if the task intentionally changes a startup
file, abort and rerun without `--worker-no-shell` or `--worker-no-browser`.

## Dispatch work tree check

`dispatch` checks the work tree before it reads the run state, charges a step, or
spawns a child. A refused `--cwd` leaves the run as it was. A refused init writes
no state file. A refused dispatch charges no step, changes no lifecycle, and
spawns no child. The envelope carries `status: "error"` with
`--cwd must be inside a Git work tree: <path>`.
