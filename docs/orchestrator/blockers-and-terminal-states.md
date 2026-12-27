# Blockers and terminal states

Part of the [orchestrator instructions](../orchestrator-instructions.md). Read this when a run is blocked, interrupted, or halted; a step limit stops it; a CLI refuses a role model; `declare-pr` runs; a dispatch envelope has `status: "error"`, `transient`, or `refusal`; an `ok` worker turn left `workTree.head` unchanged and the work tree clean although the prompt asked for a change; or before you abort over a refused `--cwd`.

- Blocker other than a `quotaExhausted` stop, or `interrupted` lifecycle: call
  `agent-loop role abort --cwd "<work tree>" --reason "<explanation>"` and
  report the unresolved condition. Never repeat an uncertain turn without a
  maintainer decision.
- Step limit with work remaining (`Step budget exhausted`): if the user
  authorized more steps, raise the budget with
  `agent-loop role extend --cwd "<work tree>" --parent-session "<parent session id>" --max-steps <count>`, then
  dispatch again. Otherwise call `abort` and report the unresolved condition.
  Never raise the budget on your own to avoid a stop the user set. The spawn marker and its
  limits are in [Child run guard](child-run-guard.md).
- `extend` changes the budget in place on the same state file, so each role
  keeps its stored session. Do not
  abort and start a new run to gain steps. `<count>` must be larger than both
  `stepsUsed` and the current `maxSteps`, and follows the `--max-steps` range
  in [Turn history and the step budget](run-history.md). `extend` works from `active`, `dispatched`, and `interrupted`, leaves
  the lifecycle as it is, and refuses a terminal run. An `interrupted` run still
  needs `abort` or `dispatch --resume-interrupted`.
- `declare-pr` sets the run PR once after init, as the section on declaring a PR
  run states. The caller must pass the stored `--parent-session` id, as for `extend`.
- A CLI refuses a role model (for example `The 'gpt-6.1' model is not supported`, or a worker error envelope with `refusedModel`): do not resend that turn. Run the command that fits, then dispatch again. It needs an `active` run.
  - Worker on the same CLI: `agent-loop role set-model --cwd "<work tree>" --parent-session "<parent session id>" --worker-model <model>`. After an `ok` worker turn, it needs a latest worker turn with `refusedModel`, `transient: "no-route"`, or `quotaExhausted`, or `--user-approved` after the user approved the change.
  - Worker on another CLI: the same command with `--worker <cli> --worker-model <model>`. It needs that latest worker turn (`quotaExhausted` included) or `--user-approved` after the user approved the change, with or without an `ok` turn. The target must keep the stored worker restrictions.
  - Reviewer: the same command with `--reviewer-model <model>`, only while the reviewer has no `ok` turn. After one, only the provider-safety rule in [Dispatch error replies](#dispatch-error-replies) allows a change.
  - Ask the user for the model, and for the CLI when it changes. A fallback worker named in the invocation counts as approval and answers it: a model for the same CLI, or a CLI with its model for another CLI.
- A worker turn that ends `ok` with an unchanged `workTree.head` and a clean work tree is unproven when the prompt asked for a change. After two such turns in a row, ask the user about a model or CLI change. A fallback worker named as above counts as approval, so ask nothing. Only with that approval, run the worker command above that fits, with `--user-approved`.
- `halted` lifecycle (reviewer mutation or snapshot error): the run is already
  terminal and the subcommand rejects further operations, including `abort`.
  Report the failure and the modified paths from the envelope, then stop.

## Abort over a refused `--cwd`

`abort` reads only the state file. It ends the run over a work tree that is gone or is not a Git work tree. It
writes nothing inside that path. It needs a non-terminal run at that path. A
path with no run state is refused with `No run state for <path>`. A terminal
run is refused with `Run is already <lifecycle>.`. Neither is a command to
run there. A maintainer who recreates the work tree starts a new run there. A
run over an aborted work tree is not resumed. The state file names the work
tree, not the work in it.

## Dispatch error replies

- `status: "error"` carries `error`. Treat it as not accepted.
- An error envelope can carry `"transient": "capacity"`, `"transient": "connection"`, or
  `"transient": "no-route"`. It means the last failure event of the turn was a provider capacity
  reply, a dropped provider connection, or a provider report of no route to the model. It is a
  provider outage and not a reviewer fault. An OpenCode `provider.internal` 503 is a capacity
  reply, whatever its text says, including a text that names authentication. OpenCode marks
  `"connection"` only when the last failure event is a provider connection reset and the OpenCode
  process exited with code 1. A `no-route` mark proves no retirement: a provider can report it for
  an available model. A turn is not marked when its last failure event carries another cause.
  - Consecutive transient failures stay marked. The runtime ignores a malformed or truncated final line.
  - The turn charged its step and gave no review result.
  - Dispatch the same turn again, after a short wait, without reading the `error` text. Raise the
    budget with `extend` when no step is left. An error with no `transient` field is not known to be
    transient. A worker envelope that also carries `mainWorkTreeChanged` is not sent again: its stop
    rule applies. For `no-route`, dispatch the same turn again at most two times, then change the
    worker model or CLI with `set-model` (worker turn only).
    The user or the invocation names a model, and a CLI too for a CLI change.
    A fallback worker model on the same CLI answers it.
    A fallback on another CLI answers it only when the invocation names both CLI and model.
    With no model named, ask the user for it. Or abort
    and name the no-route failure in the reason.
  - When the worker turn left uncommitted edits (`workTree.clean: false`), the retry prompt says
    so. It tells the worker to read `git status` and `git diff` first, then keep and finish those
    edits.
  - The provider failures that each adapter marks, and the `transient` value it sets, are in
    [Supported agents](../reference/architecture.md#supported-agents).
- `"quotaExhausted": true` means the CLI account has no quota left or needs a long rate-limit wait. Do not send the turn again. An OpenCode long rate-limit stop also carries `quotaResetAt`.
  A `mainWorkTreeChanged` stop comes first. Else keep the run active and the edits in place.
  - For a worker, use the `set-model` worker command above with a fallback worker that the invocation names, else stop and ask the user.
  - For a reviewer, stop and ask the user.
  - After a switch with uncommitted edits, the next worker prompt says so.
- An error envelope can carry `"refusal": "provider-safety"`. It means the last
  failure event of the turn was a provider safety refusal. The turn charged its step
  and gave no review result. An envelope with this field carries no `transient` field.
  - Do not resend the same prompt.
  - Ask the maintainer to choose a retry, a reviewer model or CLI switch, or abort. The retry sends a reworded prompt that limits the review method to reading code, running existing tests, and building no new probe inputs. Act only on the maintainer's choice.
  - When the maintainer chooses a reviewer model or CLI switch and the latest reviewer envelope carries `"refusal": "provider-safety"`, switch the reviewer model or CLI. Do this with or without an earlier `ok` turn. Use `role set-model --reviewer-model <model> --parent-session <id>`. Or use `role set-model --reviewer <cli> --reviewer-model <model> [--reviewer-effort <level>] --parent-session <id>`. A successful reviewer change starts a new reviewer session with the init task. The worker session, the step count, and the turn history stay.
