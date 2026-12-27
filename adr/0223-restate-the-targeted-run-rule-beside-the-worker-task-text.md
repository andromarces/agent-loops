# 0223. Restate the targeted-run rule beside the worker task text

## Status

partially-superseded

Superseded by [ADR 0256](0256-send-a-delta-on-resumed-worker-and-reviewer-turns.md) in part: decision 1's later-turn placement of the targeted-run rule. The resumed worker delta omits that rule, and every other decision stays in force.

Partially superseded by [ADR 0389: Add the tool-output rule and gate worker and reviewer prompt rules](0389-add-the-tool-output-rule-and-gate-prompt-rules.md) in part: decision 1's rule that the first worker turn places the targeted-run line beside the task text. A `--worker-no-shell` worker turn omits it. Every other decision stays in force.

## Date

2026-12-09

## Context

A Claude worker ran each targeted test file directly, with `python3.12 -m unittest <module>`, and did not use `test-slot --if-held`. It reported the bypass only in its own report (issue #2233). Three concurrent `work-first` runs shared one host, and a direct targeted run can overlap another run's suite while the slot is held.

ADR 0166 restated the full-suite rule beside the worker task text after issue #2002. The targeted-run rule stayed inside the long `testSlotRule` list, far from the task text that named the test command. Issue #2233 records the same distance for a targeted run.

The runtime has no signal for a test run outside the slot. A run outside the slot can overlap another run's suite and defeat the machine-wide slot limit.

## Decision

1. **One short line sits beside the task text.** `targetedRunRule` in `src/prompts/rules.mjs` renders the line. The first worker turn puts it immediately after the init task text and before `fullSuiteRule`. A later turn puts it immediately after `fullSuiteRule`, beside the task text.
2. **The line names the wrapper form.** It states that a targeted run of a test command that the task, a repository doc, or a script names, whether it names a test file or a single test, runs through the test slot wrapper as `test-slot --if-held -- <command>`. A full-suite run of any command, the named command included, goes only through the plain wrapper.
3. **The line covers a task that names its own test command.** It holds for a task with no test command and for a task that names one, so a targeted run of the named command keeps the wrapper form.
4. **An unquotable path keeps the direct fallback.** When `slotCommandForms` returns null, the line states that a targeted test file runs directly and keeps the 10-file bound of ADR 0044.
5. **The existing rules stay.** The `testSlotRule` text ([ADR 0044](0044-route-a-targeted-run-through-the-test-slot-while-a-slot-is-held.md), [ADR 0138](0138-run-one-test-command-at-a-time-in-the-child-test-run-rule.md)), the `fullSuiteRule` text and placement of ADR 0166, and the reviewer prompt stay unchanged.

## Acceptance checks

1. The first worker turn renders the targeted-run line immediately after a task with no test command, and immediately after a task that names its own test command.
2. A later worker turn renders the targeted-run line beside the task text for both task forms.
3. Reverting the line fails the behavioral test in `tests/prompts/worker.test.mjs`.
4. The unquotable fallback states the direct targeted run and its 10-file bound.

## Consequences

- A worker reads the targeted-run wrapper form beside the task command that it is about to run.
- A later turn carries the same restatement without the full preamble.
- The change is prompt text, `docs/reference/role.md`, `docs/reference/test-slot.md`, and this ADR. It adds no runtime field.

## Alternatives

1. **Add a runtime-owned advisory field for a test command with no wrapper.** Not taken. The issue names it as the second direction, and the parent chose the clearer rule. The runtime would need to parse report text and could not stop the run.
2. **Keep the line in the rule list only.** Not taken. The issue names the distance between the list and the task text.
3. **Render the line on the first turn only.** Not taken. A later turn receives task text that can name a test command.

## Authors

Andro Marces

## Links

- [Issue #2233: Worker turns still run targeted tests outside the test-slot wrapper after #2002](https://github.com/andromarces/agent-loops/issues/2233)
- [PR #2239: Restate the targeted-run rule beside the worker task text](https://github.com/andromarces/agent-loops/pull/2239)
- [ADR 0166: Restate the full-suite rule beside the worker task text](0166-restate-the-full-suite-rule-beside-the-worker-task-text.md)
- [ADR 0044: Route a targeted run through the test slot while a slot is held](0044-route-a-targeted-run-through-the-test-slot-while-a-slot-is-held.md)
- [ADR 0138: Run one test command at a time in the child test-run rule](0138-run-one-test-command-at-a-time-in-the-child-test-run-rule.md)
- [Implementation: prompt rules](../src/prompts/rules.mjs)
- [Implementation: worker prompt](../src/prompts/worker.mjs)
- [ADR Index](README.md)
