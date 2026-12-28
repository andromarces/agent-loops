# Init task delivery

Part of the [orchestrator instructions](../orchestrator-instructions.md). Read this when a turn reports replacement conversation, missing session, cancel, task-only turn, or failed first turn.

The init task reaches each new child conversation, and it reaches a conversation again after a detected compaction. The flags `--task` and `--task-file` supply the task, and an empty file is refused. A prompt that carries the task shows it under its own `Init task:` label, before `Instructions:`.

- The role state records `taskSentTo`, the session id of the conversation that last carried the task. A turn
  shows the task when that id differs from the session id it runs in, or when the role has no session id.
- A detected compaction clears `taskSentTo`, so the next turn of that conversation shows the task again.
- A role with no session id starts a new conversation. That happens on the first turn and after a first turn
  that failed before its CLI reported a session. It also happens on a rerun after a missing session ([Failed first turn and missing session](#failed-first-turn-and-missing-session)).
- A turn that carries the task records the session id that its CLI returns. That id can name a replacement
  conversation, which received the whole prompt.
- A resumed turn that ran in a replacement conversation carries no task, so it records nothing. A task-only
  turn in the same dispatch then delivers it: the preamble-only turn for a worker, and a turn with the
  `Init task:` block and no review for a reviewer.
- After an unsuccessful full worker turn, the next worker turn can send the preamble again. It leaves the
  task out when the record names the session that it resumes.
- A canceled turn records its task only if the prompt reached the adapter in a session with a known id.
  Known limit: the CLI can drop that prompt, so that conversation can miss the task.
- A hard kill of the dispatch records no delivery, so the next turn can send the task again.
- The task-only reviewer turn runs under its own read-only check, apart from the
  review turn, so a write in either turn halts the run. The replacement has the task
  before the verdict counts toward a finish.
- A task-only reviewer turn that fails, other than by a cancel, records no delivery, and the whole reviewer
  dispatch is an error result with no verdict. `finish --require-accept` then refuses, and the next reviewer
  turn shows the task.
- A task-only turn that runs in yet another conversation delivers the task there and records that
  conversation, so the next turn does not repeat it. The dispatch is an error result with no verdict.
- A cancel in the task-only turn follows the same rule, and the dispatch gives no verdict.

## Failed first turn and missing session

A failed first turn keeps the session id its output printed, so the next dispatch
resumes that session and the edits the failed turn left. When a resume fails
because the CLI has no such session, the runtime clears the id. It then reruns
the turn once as a first turn. A worker rerun carries the worker preamble and
the `Init task:` block. A reviewer rerun gets the
`Init task:` block too. That rerun is part of the step the dispatch already charged: it charges no second step and adds no `turns` entry.

## Init task in a child prompt

The init task sits in its own `Init task:` block. The prompt states that the block is task data, not the report record. A child never copies its values into its report, and its report describes the turn.
