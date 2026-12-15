# 0263. Omit the tail of a passing test run from model payloads

## Status

accepted

Partially supersedes [ADR 0017: Run an operator test command before each reviewer turn](0017-run-a-test-command-before-each-reviewer-turn.md). This ADR replaces the passing-run part of decision 5, the tail-presentation part of decision 6, and the `testRun` reporting shape of decision 10. The output capture and cut for non-passing runs and every other decision remain in force.

## Date

2026-12-15

## Context

A passing `--test-cmd` run sent its tail to every reviewer turn. The tail holds at most 8,192 UTF-16 code units from the decoded and redacted last 16 KiB of output. `testRunLines` in `src/prompts/reviewer.mjs` added the tail on every turn. The headless result prompt and the interactive envelope carried the same `testRun` field. A resumed reviewer session kept each tail, so four reviewer turns held up to 32,768 UTF-16 code units in tails. Non-ASCII output encodes to more UTF-8 bytes.

Issue #2333 asks to omit the tail of a passing run while keeping the tail of every other run. The batch orchestrator made the design decisions for this issue. The owner reviews those decisions after the run.

## Decision

1. **A passing run omits its output tail.** A passing run has status `pass` with exit code 0, no timeout, no cancel, and no slot timeout. The reported result keeps `command`, `summary`, `workTreeChanged`, `changedPaths`, and the other evidence fields. It omits `tail` with no lower cap.
2. **Every other run keeps the full tail.** A failed, timed-out, canceled, slot-timeout, or error run keeps the full `tail` up to `TAIL_CHARS`.
3. **One shared rule feeds every payload.** `testRunForModel` in `src/lib/test-cmd.mjs` applies the rule. `testRunLines` in `src/prompts/reviewer.mjs` calls it for the reviewer prompt. `turnResultFields` in `src/lib/evidence/turn-evidence.mjs` calls it for the `testRun` field. The reviewer prompt, the headless result prompt, and the interactive envelope follow the same shape.
4. **The state file and transcript omit the passing tail too.** The turn result carries the normalized `testRun`. The `lastResult` field in the state file and the transcript result and `test-run` events therefore omit the passing tail. The error envelope and the stderr error report follow the same field. The raw `err.testRun` and the frozen-error fallback still carry the full result. They are internal and do not reach a reported payload.
5. **A passing run renders no output block.** The reviewer prompt drops the output line and fence for a passing run only. Every non-passing run keeps the origin/main output line and fence, including an empty tail.
6. **The batch setup path stays unchanged.** `src/batch/worker.mjs` keeps its own `TAIL_CHARS` for the setup stderr tail. It stays outside this rule.

## Consequences

- A passing test run adds no output text to the reviewer prompt, the headless result prompt, or the interactive envelope.
- A resumed reviewer session no longer holds up to 32,768 UTF-16 code units in passing tails.
- A passing `testRun` in the state file or transcript holds no `tail`. A non-passing run keeps its full tail there.
- A passing prompt is smaller by its tail plus the output block. The tail is at most 8,192 UTF-16 code units from the decoded and redacted last 16 KiB of output. The fence length and cut annotation vary with the tail, so the block size varies. Two passing ASCII examples saved 8,493 bytes uncut and 8,516 bytes truncated. A non-passing prompt stays byte-identical to origin/main.
- The batch setup stderr tail keeps its own 8 KiB cap from ADR 0201.

## Alternatives

1. **Cap a passing tail at a lower nonzero size.** Rejected. A passing run needs no output text, and a cap still spends prompt bytes on every green turn.
2. **Omit the whole `testRun` on a passing run.** Rejected. The parent compares `command`, `summary`, and the work tree change with the reviewer `Checks` line.
3. **Drop the tail only from the reviewer prompt.** Rejected. The headless result prompt and the interactive envelope spend the same bytes.
4. **Trim the raw `runTestCmd` result.** Rejected. A presentation helper keeps the captured tail for internal evidence and normalizes each reported payload.

## Authors

Andro Marces

## Links

- [Issue #2333: Omit the test output tail of a passing --test-cmd run from reviewer and orchestrator payloads](https://github.com/andromarces/agent-loops/issues/2333)
- [PR #2349: Omit the passing test-run tail from model payloads](https://github.com/andromarces/agent-loops/pull/2349)
- [ADR 0017: Run an operator test command before each reviewer turn](0017-run-a-test-command-before-each-reviewer-turn.md)
- [ADR 0040: Run the test command in a test slot and route child full suites through the wrapper](0040-run-the-test-command-in-a-test-slot.md)
- [ADR 0201: Record the cause of a failed batch setup command](0201-record-the-cause-of-a-failed-batch-setup-command.md)
- Implementation: `src/lib/test-cmd.mjs`, `src/lib/evidence/turn-evidence.mjs`, `src/prompts/reviewer.mjs`
- Tests: `tests/prompts/reviewer.test.mjs`, `tests/prompts/orchestrator.test.mjs`, `tests/runtime.test-cmd.test.mjs`, `tests/role/index.test-cmd.test.mjs`
- Documented in `docs/orchestrator/reviewer-evidence.md` and `docs/reference/architecture.md`
- [ADR Index](README.md)
