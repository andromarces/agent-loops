# 0196. Allow a literal brace word in a batch task template

## Status

partially-superseded

Partially superseded by [ADR 0211: Name the GitHub repository slug in a batch task template](0211-name-the-github-repository-slug-in-a-batch-task-template.md). The replaced part is decision 5's count of "the four placeholders" that a single-brace name is checked against. The known set now holds five. Every other decision, consequence, and acceptance check stays in force.

## Supersedes

This ADR partially supersedes
[ADR 0165: Render the task placeholders in a per-item task text](0165-render-task-placeholders-in-a-per-item-task-text.md).
The replaced part is its consequence that a per-item task with a literal brace pair "is now
refused, as the template already was. A task that needs such text must rephrase it." A doubled
brace now renders one literal brace in the template and in a per-item task. Every decision, other
consequence, and acceptance check of ADR 0165 stays in force.

## Date

2026-12-03

## Context

`batch start --task-template` refused every `{name}` that is not one of the four placeholders.
The refusal catches a typo such as `{isue}`, and it came before any state write. It also blocked a
literal brace word that a task must quote: a code fragment, a JSON member, a regex quantifier such
as `\d{2,4}`, or a test input. Issue #2141 records a template that quoted the dose unit `{mg}`;
the parent reworded the example and lost the exact input string that the worker and the reviewer
had to test.

ADR 0165 renders the placeholders in a per-item task, so the same refusal applies there.

## Decision

1. **A doubled brace is one literal brace.** `{{` renders `{`, and `}}` renders `}`. A template
   with `{{mg}}` renders `{mg}`, and `\d{{2,4}}` renders `\d{2,4}`.
2. **One render pass, left to right.** The tokenizer in `src/batch/args.mjs` splits the text once.
   The text an escape produces is never read again as an escape or a placeholder. A substituted
   value that holds braces is never read again either.
3. **Validation and rendering share the rule.** `validateTemplate` and `renderTask` use one
   tokenizer. A second parser is not allowed, because the two could disagree.
4. **The escape covers the template and a per-item task.** It applies to `--task-template` and to
   the per-item `task` text that ADR 0165 renders.
5. **An unknown single-brace placeholder is still refused.** `{name}` with a name outside the
   four placeholders exits 2 before any claim, work tree, checkpoint, or child exists. The message
   names the escape, for example `Unknown task placeholder: {owner}. Write {{owner}} for a literal
   {owner}.`
6. **An escaped issue name is literal text.** `{{issue}}` renders `{issue}` and does not satisfy
   the `{issue}` requirement of `--task-template`. A template whose only issue placeholder is
   escaped is refused for a missing `{issue}`.
7. **A lone brace keeps the current behavior.** A `{` or `}` with no pair stays literal text. It is
   not a usage error, and it is not an escape.
8. **Behavior change for every doubled name.** Before this ADR, `{{x}}` with an unknown name was
   refused, and `{{issue}}` with a known name rendered the value inside single braces, such as
   `{1}`. After this ADR, every `{{name}}` renders `{name}` for a known name and an unknown
   name alike. Only a single-brace `{name}` renders a value.

## Consequences

- A template and a per-item task can quote an exact brace word, so a worker and a reviewer test
  the input string that the task names.
- A template that writes `{{issue}}` for a literal example no longer satisfies the issue
  requirement. It must also name `{issue}`.
- An existing template with a doubled known name breaks. `--task-template 'Work {{issue}}'`
  was accepted on main and is now refused for a missing `{issue}`. A doubled known name that
  appears beside a real `{issue}` renders its literal name where it rendered the value before.
  The default templates hold no doubled brace and do not change.
- An unknown single-brace placeholder is still refused, with the same exit code 2 and the same
  point before any state write.
- A lone `{` or `}` with no pair keeps its earlier literal text. A template that holds a doubled
  known name changes or is refused, as the two bullets above state.

## Alternatives

1. **Exempt a pattern that looks like a word.** Rejected. A heuristic would admit some typos and
   refuse some literal words, and the runtime could not explain which.
2. **Use a backslash escape.** Rejected. Shell quoting and JSON in an items file would consume the
   backslash before the runtime reads it.
3. **Keep the refusal and require a rephrase.** Rejected by the owner decision of 2026-12-03. It
   drops the exact input string that a task must quote.
4. **Validate with a regex and render with replacement calls.** Rejected. A second rule would
   diverge from the tokenizer, and a substituted value would be read a second time.

## Authors

Andro Marces

## Links

- [Issue #2141: Allow a literal brace word in a batch task template](https://github.com/andromarces/agent-loops/issues/2141)
- [Pull request #2153: Allow a literal brace word in a batch task template](https://github.com/andromarces/agent-loops/pull/2153)
- [ADR 0165: Render the task placeholders in a per-item task text](0165-render-task-placeholders-in-a-per-item-task-text.md)
- Implementation: `src/batch/args.mjs`, `src/batch/worker.mjs`
- [ADR Index](README.md)
