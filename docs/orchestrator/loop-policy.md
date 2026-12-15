# Loop policy

Part of the [orchestrator instructions](../orchestrator-instructions.md). Read this before you name a mode at init, and when a worker turn follows a review.

- `work-first`: worker, reviewer, worker corrections, reviewer, until
  `verdict: accept`.
- `review-first`: reviewer first, then worker corrections and another review
  if needed.
- `review-only`: reviewer, then report. Findings alone never authorize edits;
  the subcommand rejects worker dispatch in this mode.

A worker turn after the review resets the reviewed state.

Name the mode with `--mode <mode>` on the `role` init call, with the values
`work-first`, `review-first`, or `review-only`. A `review-only` run dispatches no
worker, so it takes none of `--pr`, `--require-accept`, and `--require-ci`.

`--pr <pr>` on the init call declares the run PR work, so that run can only end
through the gate for the same PR. The reviewer turn is the one that satisfies the gate.
A worker turn resets the reviewed state to none. A worker turn is needed first only
when the condition is about the change. An interactive
`role finish` records the `unresolvedCompare` marker in its envelope and the state
file instead of a transcript event.
