# 0008. Keep the turn history in the state file

## Status

partially-superseded

Partially superseded by [ADR 0084: Charge no step for a first Codex turn that a model refusal ends](0084-charge-no-step-for-a-first-codex-turn-that-a-model-refusal-ends.md). The superseded parts are:

- Decision 2's rule that exactly one entry exists per charged step. Superseded by [ADR 0084](0084-charge-no-step-for-a-first-codex-turn-that-a-model-refusal-ends.md): a first turn that a recognized Codex model refusal ends records an entry without charging a step.
- Decision 5's size bound that `turns` holds at most `maxSteps` entries. Superseded by [ADR 0084](0084-charge-no-step-for-a-first-codex-turn-that-a-model-refusal-ends.md): the array holds at most `maxSteps` entries plus one refunded first-turn refusal for each role.
- The consequence that the state file grows by one entry per turn, bounded by `maxSteps`. Superseded by [ADR 0084](0084-charge-no-step-for-a-first-codex-turn-that-a-model-refusal-ends.md).

Partially superseded by [ADR 0180: Let the parent switch the reviewer model after a provider-safety refusal](0180-let-the-parent-switch-the-reviewer-model-after-a-provider-safety-refusal.md). The superseded part is decision 1's entry shape, which gains the provider `refusal` class on a failed turn.

Partially superseded by [ADR 0255: Track role context use and recover from a context-limit failure](0255-track-role-context-use-and-recover-from-a-context-limit-failure.md). The superseded part is decision 1's entry shape, which gains `errorKind: "context-limit"` on a failed context-limit turn.

The rest of the entry shape, the status values, the append points, the recovery entry, decision 5's recovery accounting and no-truncation rule, decisions 3, 4, 6 to 10, and every other consequence stay in force.

Partially superseded by [ADR 0322: Give a quota stop its own envelope field and parent rule](0322-give-a-quota-stop-its-own-envelope-field.md). The replaced part is decision 1's entry shape, which gains `quotaExhausted: true` on a failed turn. The rest of the entry shape and every other decision and consequence stay in force.

Partially superseded by [ADR 0380: Use the fallback worker model when OpenCode reports a long rate limit](0380-use-the-fallback-worker-model-on-an-opencode-rate-limit.md). The replaced part is decision 1's entry shape, which gains `quotaResetAt` on a rate-limit stop. The rest of the entry shape and every other decision and consequence stay in force.

## Date

2026-09-28

## Context

An `agent-loop role` run left no per-turn record on disk. The state file held
only `lastDispatch` and `lastResult`, and every dispatch overwrote both, so after
a finished run nothing showed which turns ran, which verdicts they returned, or
when they ran. A review of the #305 run for PR #307 (10 turns, three reviewer
rejects, one accept that CI then blocked, and a finish) had to rebuild each turn
from the parent harness conversation log (#312).

`--transcript <file>` already records one `result` event per turn, but it is a
per-call flag and the state file does not store it. An orchestrator must pass
the same path on every `dispatch` and `finish` call, and
`docs/orchestrator-instructions.md` never mentions the flag, so an orchestrator
following the instructions records nothing.

## Decision

1. Every `agent-loop role` dispatch appends one entry to a `turns` array in the
   state file, whether or not `--transcript` was passed. The entry holds the
   turn's identity, not its text: `role`, `status`, `verdict` (the parsed
   reviewer verdict, `null` for every other turn), `head` (the head a reviewer
   turn reviewed, `null` otherwise), and `at`. Superseded in part by
   [ADR 0180](0180-let-the-parent-switch-the-reviewer-model-after-a-provider-safety-refusal.md):
   a failed turn also holds the provider `refusal` class when it has one.
2. Exactly one entry exists per charged step. `status` is `ok`, `error`, or
   `interrupted`. An entry is appended when a dispatch records its result, when
   a child fails, and when the recovery call records the turn a crash left in
   `dispatched`. The last of these runs no child and charges no step: it records
   the already-charged turn the crashed call never recorded, so the history stays
   complete across recovery. It takes the role and time from that turn's
   `lastDispatch`, because the recovery call's `--role` need not be the role that
   ended uncertainly, and it records no verdict and no head, because no child
   result was ever observed.
3. A resumed turn is charged and recorded once on its own, so the uncertain turn
   and the resumed turn are two distinct entries, not the uncertain one twice.
4. Report and response text stay out of the entry. `lastResult` keeps the full
   last response; the history keeps only the fields a later review needs.
5. Size bound: one entry per charged step, and a dispatch past `maxSteps` is
   refused before it runs, so the array holds at most `maxSteps` fixed-shape
   entries. The recovery entry does not consume a step of its own; it accounts
   for the step the crashed call already charged, so the bound still holds.
   No truncation or pruning rule is needed because the step budget already caps
   the count.
6. The accepted `--max-steps` range is 1 to `Number.MAX_SAFE_INTEGER`
   (9007199254740991). The shared integer readers in `src/lib/args.mjs` accept a
   safe integer only, so the headless CLI and the role subcommand refuse the same
   values. Above that range an integer double has no room for `value + 1`: a
   step counter would stop advancing and the bound above would hold for no
   accepted value.
7. The flag check alone does not cover every run. A non-init `dispatch`,
   `finish`, or `abort` loads the stored state, and a `maxSteps` written by an
   earlier version or hand-edited reaches the step-budget guard without passing
   through `--max-steps` validation. `dispatch` and `finish` therefore re-check
   the stored `maxSteps` against the same safe-integer range before reading the
   budget, and refuse with an error that names the state file field. Every budget
   a run reads is a safe integer.
8. `abort` is exempt from that check. It charges no step and reads no budget, so
   the check would buy nothing there, and refusing it would remove the only route
   to a terminal lifecycle: `dispatch` and `finish` are refused, and a new init
   refuses over a non-terminal run, so the run and its parent-edit guard would
   stay stuck. `abort` proceeds and ends the run. A new init then starts
   normally: init reads only the stored `lifecycle`, which is terminal, and
   archives the old state file without re-checking the old `maxSteps`. No field
   has to be hand-corrected, and the invalid value survives only in the archived
   file.
9. `verdict` is parsed from a reviewer turn's own closing block, so it cannot be
   inferred from process success. The state file is the only place the history
   lives; `--transcript` stays a per-call per-event log and is not the history.
10. A state file written before this field starts with an empty history, so a run
    that began on an earlier version keeps working.

## Consequences

- A finished, aborted, or halted run shows every turn on disk, so a later review
  reads the run instead of the parent conversation log.
- The state file grows by one small entry per turn, bounded by `maxSteps`.
- A `--max-steps` value above `Number.MAX_SAFE_INTEGER` is now refused by both
  the headless CLI and the role subcommand, where it was previously accepted.
  Any caller that passed such a value must lower it; no realistic run needs more
  than `Number.MAX_SAFE_INTEGER` steps.
- A run whose stored `maxSteps` is outside the range is refused on its next
  `dispatch` or `finish`, naming the state file field. Such a run cannot
  continue, but `abort` still ends it, so the parent-edit guard releases, and a
  new init then starts normally and archives the old state file. No field has to
  be hand-corrected; the invalid value survives only in the archived file.
- `docs/orchestrator-instructions.md` documents the history, so an orchestrator
  following the instructions reads it after compaction or restart.
- A turn's response text is still only in `lastResult` and, with
  `--transcript`, in that file. Full text for an earlier turn is not on disk by
  default; `--transcript` remains the opt-in path for it.
- Nothing else reads `turns`: the parent guard still evaluates `lifecycle` and
  `parentSession` only.

## Alternatives

1. **Record `--transcript` at init and append to it on later calls**: one flag
   covers the run, but it changes a per-call flag into a run-level contract,
   needs a stored path plus a create-if-absent rule, and writes a second file
   beside the state file. Rejected; the state file is already per run and is
   archived with the run.
2. **Write a default transcript beside `state.json` and archive it with the
   state file**: keeps full per-turn text, but the size is then unbounded by any
   step count because each child response is arbitrary, and archiving has to
   rename a second file. Rejected; the history is meant to be identity, not
   text.

## Authors

Andro Marces

## Links

- [Issue #312: Keep a turn history for a role run without a per-call --transcript flag](https://github.com/andromarces/agent-loops/issues/312)
- [PR #325: feat: keep a per-run turn history in the state file (#312)](https://github.com/andromarces/agent-loops/pull/325)
- Implementation: `recordTurn` in `src/role/dispatch.mjs`; tests in `tests/role/index.turn-history.test.mjs`; documented in `docs/orchestrator-instructions.md` and [Interactive child dispatch](../docs/reference/role.md#interactive-child-dispatch-agent-loop-role)
- [ADR 0007: Concurrent role runs from one parent session](0007-concurrent-session-runs.md)
- Partially superseded by [ADR 0255: Track role context use and recover from a context-limit failure](0255-track-role-context-use-and-recover-from-a-context-limit-failure.md)
- [ADR Index](README.md)
