# Loop policy

Part of the [orchestrator instructions](../orchestrator-instructions.md). Read this before you name a mode at init, and when a worker turn follows a review.

- `work-first`: worker, reviewer, worker corrections, reviewer, until
  `verdict: accept`.
- `review-first`: reviewer first, then worker corrections and another review
  if needed.
- `review-only`: reviewer, then report. Findings alone never authorize edits. The subcommand rejects worker dispatch in this mode.

A `review-only` run dispatches no
worker, so it takes none of `--pr`, `--require-accept`, and `--require-ci`.

`--pr <pr>` on the init call declares the run PR work, and the run ends through
the gate for the same PR.
