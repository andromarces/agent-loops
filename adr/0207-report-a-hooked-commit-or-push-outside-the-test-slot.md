# 0207. Report a hooked commit or push that ran outside the test slot

## Status

accepted

## Date

2026-12-08

## Context

ADR 0039 and ADR 0040 route a full-suite run through a machine-wide test slot, and ADR 0044 and
ADR 0166 tell a worker turn to wrap a targeted run and a full suite. A worker turn still ran
`git push` directly, and a Husky `pre-push` hook started the full Vitest suite outside the slot
(issue #2184). ADR 0166 records an earlier copy of the same bypass (issue #2002). The runtime had no
signal for a test run outside the slot, so the only evidence was the worker's own report text.

## Decision

1. **Runtime-owned advisory envelope field.** A worker turn reports a hooked commit or push that
   ran outside every test-slot interval of the turn in a new envelope field, `hookOutsideSlot`. The
   runtime reads the evidence itself, so the child report is not the signal, and no prevention and
   no hook shim is needed.
2. **Turn-scoped log variable.** The runtime sets `AGENT_LOOP_TEST_SLOT_LOG` for each child turn to
   a file in the turn temporary directory that it owns (ADR 0068). The name holds no `KEY`,
   `SECRET`, or `TOKEN`, so the Codex default shell environment policy keeps it.
3. **Wrapper records intervals.** While that variable is set, `agent-loop test-slot` appends one
   JSON line of `{"start":<ms>,"end":<ms>}` for each interval in which it holds a slot and runs its
   command. A nested call and an `--if-held` direct run hold no slot, so they record nothing, and a
   nested call cannot double count. A write failure warns and changes neither the wrapper exit code
   nor its behavior.
4. **Reflog evidence.** After a worker turn, the runtime reads the work tree reflogs for entries
   inside the turn window, allowing 1 s for reflog second resolution. A HEAD `commit` entry, amend
   included, counts when a `pre-commit` hook resolves. A remote-tracking ref `update by push`
   entry counts when a `pre-push` hook resolves. The hook is resolved through
   `git rev-parse --git-path hooks/<name>`, which honors `core.hooksPath`, so a Husky hooks
   directory is covered. The resolved hook must exist, and on POSIX it must also be executable.
5. **Field shape.** Each entry gives the hook name and the ref only, such as `pre-commit HEAD` or
   `pre-push refs/remotes/origin/<branch>`. The field holds at most 20 entries, sorted and
   deduplicated. It names no command text and no content.
6. **Absent field.** A turn with no such entry carries no field. A read failure carries no field and
   logs a warning, so an absent field then proves nothing.
7. **Parent rule.** The parent reports the field in the finish summary under `notes`, with no
   `open` item, and does not treat it as a reason to reject.

## Consequences

- A hooked commit or push outside every slot interval is visible from the runtime, independently of
  the child report.
- The field is advisory: it cannot tell whether the hook ran tests. It reports a hooked commit or
  push outside any slot, and the hook may do anything.
- A rejected push or a failed hook leaves no reflog entry, so it stays unseen.
- A `--no-verify` commit or push with an active hook still appears, because the reflog records the
  commit and the hook file exists. The worker rule bars `--no-verify`.
- The read adds two `git` calls on a worker turn with no entry, and one more per remote-tracking
  ref on a repository that pushed. It takes no turn signal, so a canceled turn is read too.
- A wrapper killed before it records its interval leaves the hook outside the recorded intervals,
  so the field may report a hook that the wrapper did cover. The record is written when the command
  ends.
- The turn temporary directory removal follows the log read, so the runtime leaves no log file
  behind.

## Alternatives

1. **Prevent a hooked commit or push outside the slot.** Not taken. It would serialize every hooked
   commit and push behind the slot, including a turn that runs no tests, and it needs a per-process
   Git configuration override.
2. **A hook shim through `GIT_CONFIG_COUNT` or `GIT_CONFIG_PARAMETERS`.** Not taken. The Codex
   default `shell_environment_policy` drops environment names that contain `KEY`, so it can leave
   `GIT_CONFIG_COUNT` set without its key and break every `git` call.
3. **A shim that chains the real Husky hooks directory.** Not taken. It must find and chain the real
   hooks directory, and a shared-config change to `core.hooksPath` would trip the
   `sharedGitChanged` evidence that the runtime reports.
4. **A wrapper marker that a hook or a runtime-installed shim checks.** Not taken. It still needs a
   shim in the hook path, with the chaining and environment problems above.
5. **Reading the reflog without a turn window.** Not taken. A reflog entry from another turn would
   be reported against a turn that did not make it.

## Authors

Andro Marces

## Links

- [Issue #2184: A worker push still runs the pre-push test suite outside the test slot after #1602](https://github.com/andromarces/agent-loops/issues/2184)
- [PR #2192: Report a hooked commit or push outside the test slot](https://github.com/andromarces/agent-loops/pull/2192)
- [ADR 0039: Gate full-suite test runs with a machine-wide test slot](0039-machine-wide-test-slot.md)
- [ADR 0040: Run the test command in a test slot and route child full suites through the wrapper](0040-run-the-test-command-in-a-test-slot.md)
- [ADR 0044: Route a targeted run through the test slot while any slot is held](0044-route-a-targeted-run-through-the-test-slot-while-a-slot-is-held.md)
- [ADR 0166: Restate the full-suite rule beside the worker task text](0166-restate-the-full-suite-rule-beside-the-worker-task-text.md)
- Implementation:
  - Source: `recordSlotInterval` and `readSlotLog` in `src/lib/test-slot-log.mjs`
  - Source: `readHooksOutsideSlot` in `src/lib/evidence/hook-outside-slot.mjs`
  - Source: `runTestSlot` in `src/lib/test-slot-cli.mjs`
  - Source: `runChild` in `src/child-turn.mjs`
- Tests: `tests/lib/evidence/hook-outside-slot.test.mjs`, `tests/lib/test-slot.test.mjs`, `tests/role/dispatch.reports.test.mjs`
- [ADR Index](README.md)
