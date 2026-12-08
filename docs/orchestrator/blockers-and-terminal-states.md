# Blockers and terminal states

Part of the [orchestrator instructions](../orchestrator-instructions.md). Read this when a run is blocked, interrupted, or halted, a step limit stops it, a CLI refuses a role model, or you run `declare-pr`.

- Blocker or `interrupted` lifecycle: call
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
- A CLI refuses a role model on the first turn of that role (for example `The 'gpt-6.1' model is not supported`): do not abort. Run `agent-loop role set-model --cwd "<work tree>" --parent-session "<parent session id>" --reviewer-model <valid model>` (or `--worker-model`), then dispatch again. It needs an `active` run and a role with no `ok` turn. Ask the user for the valid model.
- `halted` lifecycle (reviewer mutation or snapshot error): the run is already
  terminal and the subcommand rejects further operations, including `abort`.
  Report the failure and the modified paths from the envelope, then stop.
