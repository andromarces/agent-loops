# Turn history and the step budget

Part of the [orchestrator instructions](../orchestrator-instructions.md). Read this when you rebuild a run after compaction or restart, or when a stored `maxSteps` or sandbox mode is out of range. Read it when a dispatch or extend envelope carries `stepsUsed` or `maxSteps`.

## Turn history

Every `agent-loop role` run keeps its own turn history.

- The state file's `turns` array holds one entry per dispatched turn, in order, and
  each entry survives every later dispatch that overwrites `lastDispatch` and
  `lastResult`. A first turn that a recognized Codex model refusal ends charges no
  step but still records its entry, so a later refusal charges one. A state with
  no `turnsComplete` mark charges a step for a refusal even if a later write
  recreates a history that holds no entry for the role.
- Each entry holds `role`, `status`, `verdict`, `head`, and `at`: the role that
  ran, the turn `status`, the reviewer verdict for a reviewer turn (`null`
  otherwise), the head the reviewer turn reviewed (`null` otherwise), and the
  turn time. A failed turn also holds the provider `refusal` class when it has
  one, so a later call can tell a provider-safety refusal from another failure.
  Report and response text stay out of the entries.
- `status` is `ok`, `error`, or `interrupted`. An `interrupted` entry is a turn
  whose step was charged but whose outcome is unknown: no child result was ever
  recorded for it, so its verdict and head are `null`. The call that marks the
  run `interrupted` records it.
- In a `markdown` run, the one closing-block repair turn after a null child report runs inside the
  step that the original turn charged. It adds no entry and no charge. No refund path exists, and the refund keeps
  its narrow first-turn model-refusal scope.
  - A `json` null record takes no repair turn.
- Size bound: exactly one entry per dispatched turn, and a dispatch past `maxSteps`
  is refused before it runs, so `turns` holds at most `maxSteps` entries plus one
  refunded first-turn refusal for each role. The recovery call runs no child,
  records an already-charged step from the `lastDispatch`
  role and time of that turn, and charges none of its own, so
  it does not push the history past that bound.
- `budgetChanges` holds one entry per `role extend`: `from` and `to` (the old
  and new `maxSteps`), `stepsUsed` when the change ran, and `at`. A `<count>` outside
  the rule that [Blockers and terminal states](../orchestrator-instructions.md#blockers-and-terminal-states)
  states is refused and the state file stays unchanged. The call prints
  `{"status": "ok", "lifecycle": "active", "maxSteps": 40, "stepsUsed": 20}`. A run never
  extended has no `budgetChanges`.
  A run with no refunded first-turn refusal holds at most `maxSteps` entries; each
  refunded refusal adds one entry for its role.
- Accepted `--max-steps` range: 1 to 9007199254740991 (`Number.MAX_SAFE_INTEGER`).
  The CLI refuses a `--max-steps` outside it, and `dispatch`, `finish`, and
  `extend` re-check the stored `maxSteps` against the same range before reading
  the budget. A refusal names the state file field to
  correct. The step count advances by exactly one per charged step.
- `abort` is not subject to that check. It charges no step and reads no budget,
  so it proceeds and ends the run. Use it to close a run whose stored `maxSteps`
  is out of range: `dispatch` and `finish` are refused, and a new init refuses
  over a non-terminal run, so `abort` is the only route to a terminal lifecycle
  for such a run. A new init then starts normally and archives the old state
  file. No field has to be hand-corrected.
- `abort` is not subject to the recorded reviewer sandbox mode check either. `dispatch`,
  `--resume-interrupted`, `extend`, and `finish` refuse a state file whose
  `reviewerSandbox` is present but not `none`, `read-only`, or `workspace-write`. `abort` runs
  no reviewer turn, so it ends such a run, and it ignores a `--reviewer-sandbox` flag that it
  cannot compare with the damaged field. Over a valid mode, `abort` still refuses a flag that
  names another mode.
- Read `turns` after compaction or restart to rebuild which turns ran, which
  verdicts they returned, and which head each reviewer turn saw.
- `--transcript <file>` still appends one JSON line per `invocation` and
  `result` event. It stays a per-call flag and is not the turn history.

## Recovery after compaction or restart

Read the state file at
`<runs root>/<sha256 of the --cwd, shortened>/state.json`, where the runs root
is `<os tmpdir>/agent-loops/runs` by default and the `AGENT_LOOP_RUNS_ROOT`
environment variable overrides it. The directory name is the first 12 hex
characters of the sha256 of the resolved `--cwd`, with the Windows drive letter
lowercased before hashing.
This state-file read is the one exception to the stdout-envelope rule. Honor
the state file's `mode` and `lifecycle`, and continue from `stepsUsed` and
`lastResult`.

A resumed review-only task keeps its prohibition on worker
dispatch. From `interrupted`, the parent aborts; only a maintainer may decide
to resume with `dispatch --resume-interrupted`.
`dispatch --resume-interrupted` exits 1 and names the process when a live process still holds the
Claude session of the role. Do not end that process. The maintainer ends it or waits for it.

## Dispatch and extend budget fields

- A dispatch envelope carries `stepsUsed` and `maxSteps` from the state that was saved under
  the lock after the turn's charge or refund. When the runtime refunds a first-turn model refusal,
  the envelope reports the refunded `stepsUsed`. An `extend` envelope carries the raised
  `maxSteps` with the unchanged `stepsUsed`. Report budget figures from these fields, never from
  your own count. A dispatch refused before it charges a step, such as `Step budget exhausted`, a
  lock refusal, or an argument or state refusal, carries neither field. The forced-exit envelope of
  a second SIGINT also omits both fields, because a state save can be in flight; after the restart,
  read the state file as the recovery section states.
