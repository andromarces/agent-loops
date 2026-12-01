# 0187. Report the test slot wait and scale the batch default timeout

## Status

accepted

## Date

2026-12-01

## Context

Issue #2106 records a live `batch start` on 1 Dec 2026 with six issues, `--loops 5`, and no `--timeout`. Four of the five concurrent first worker turns timed out at 3600 seconds. A reviewer turn timed out too. Every loop recovered on its next turn.

One machine-wide test slot made the turns queue, because each first turn ran the full gate suite. The turn timeout counted that slot wait, and no line named it. The timeout was indistinguishable from slow work. The issue asks for the wait time on a turn line and a timeout that accounts for the slot wait. It also asks for a shorter orchestrator turn after a worker timeout.

The owner decision for this batch takes the first two wanted items. The third item stays open on the issue.

[ADR 0039](0039-machine-wide-test-slot.md), [ADR 0040](0040-run-the-test-command-in-a-test-slot.md), and [ADR 0044](0044-route-a-targeted-run-through-the-test-slot-while-a-slot-is-held.md) define the slot and the wrapper. [ADR 0068](0068-give-the-turn-of-every-adapter-a-private-temporary-directory.md) gives each child turn a private temporary directory. [ADR 0106](0106-foreground-batch-scheduling.md) defines the batch and its turn timeout.

## Decision

1. **The wrapper logs its wait.** A wrapper that takes a slot logs `test slot <n> acquired after <ms>ms`. The value is the time from the first acquisition pass to the taken slot, in whole milliseconds. The bound check stays the last step before the command start. A nested wrapper under a parent slot takes no slot and logs no wait.
2. **Each turn names a wait file.** `withTurnTmpdir` sets `AGENT_LOOP_TEST_SLOT_WAIT_FILE` to `test-slot-wait.log` in the private turn directory. The name holds no `KEY`, `SECRET`, or `TOKEN` part, so a Codex child keeps it in the shell environment.
3. **The wrapper appends one whole record after the start.** A record is one decimal wait with its closing newline, written in one append call. The slot is freed when the command exits, and the append settles after that within a short bound. A failed append warns and never changes the command outcome. A nested wrapper and the direct `--if-held` run append nothing.
4. **The runtime sums the file before removal.** `withTurnTmpdir` reads the file after the child call and before it removes the directory. A record counts only when it ends with its newline. A missing file, an empty file, a partial record, an empty record, and a negative or non-integer record give no value.
5. **The envelope carries `testSlotWaitMs`.** A `role dispatch` envelope carries the sum of every CLI call of its turn. Success, handled error, timeout, refusal, halt, and cancel envelopes carry the field. A fatal error carries it through `errorResult`, and the cancel branch reads it too. The value is a number, so zero stays present.
6. **The batch names every timed-out turn.** The last attempt of a loop prints one progress line for each result with `timedOut: true`. A result with no wait prints `issue <n>: <role> turn timed out (no test slot wait recorded)`. The supervisor reads the transcript only when the child exits, so the lines come after the loop exits.
7. **The batch default scales with the slot queue.** Without `--timeout`, a loop count above the slot count adds the wait bound to `DEFAULT_TIMEOUT` (3600 seconds). The bound rounds up to whole seconds, so the child accepts the value. `testSlotOptions` reads the count and the bound from `AGENT_LOOP_TEST_SLOTS` and `AGENT_LOOP_TEST_SLOT_WAIT`. A loop count at or below the slot count keeps 3600 seconds.
8. **An explicit timeout stays as given.** `--timeout <seconds>` and `--timeout 0` override the default rule. A batch resume reads `settings.timeout` from the manifest, so the chosen value survives the resume.
9. **Start prints the chosen timeout.** The line names the timeout and one reason: the flag, the default, or the default plus the bound.
10. **The third wanted item stays open.** A long orchestrator turn after a worker timeout remains a separate change on issue #2106.

## Consequences

- An operator can tell a slot wait from slow work on the turn envelope and on the batch progress line.
- A batch with more loops than slots gets a default that covers the queued slot waits in that run.
- A command whose wait file cannot be written still runs, and its turn carries no wait field.
- A zero wait stays visible as `testSlotWaitMs: 0`.
- The default grows only when the loop count exceeds the slot count. A host with enough slots keeps the 3600-second default.
- No slot wait is counted twice: a nested wrapper and a direct `--if-held` run add no line.
- The wait of a `--test-cmd` run outside a child turn is not part of the turn field.

## Links

- [Issue #2106: Concurrent first worker turns in a batch time out while the full suite waits for the test slot](https://github.com/andromarces/agent-loops/issues/2106)
- [PR #2111: Report the test slot wait and scale the batch default timeout](https://github.com/andromarces/agent-loops/pull/2111)
- [ADR 0039: Gate full-suite test runs with a machine-wide test slot](0039-machine-wide-test-slot.md)
- [ADR 0106: Run several issue loops in one foreground batch](0106-foreground-batch-scheduling.md)
- [Implementation: slot take and wait](https://github.com/andromarces/agent-loops/blob/main/src/lib/test-slot.mjs)
- [Implementation: wrapper record](https://github.com/andromarces/agent-loops/blob/main/src/lib/test-slot-cli.mjs)
- [Implementation: turn wait file and sum](https://github.com/andromarces/agent-loops/blob/main/src/lib/turn-tmpdir.mjs)
- [Implementation: envelope field](https://github.com/andromarces/agent-loops/blob/main/src/role/dispatch.mjs)
- [Implementation: batch timeout and progress](https://github.com/andromarces/agent-loops/blob/main/src/batch/supervisor.mjs)
- [Implementation: batch default timeout](https://github.com/andromarces/agent-loops/blob/main/src/batch/args.mjs)
- [Tests: test slot](../tests/lib/test-slot.test.mjs)
- [Tests: turn wait file](../tests/lib/turn-tmpdir.test.mjs)
- [Tests: dispatch envelope](../tests/role/dispatch.test.mjs)
- [Tests: batch scheduling](../tests/batch/supervisor.scheduling.test.mjs)
- [ADR Index](README.md)
