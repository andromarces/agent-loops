# 0361. Mask a secret value without its final line break

## Status

accepted

## Supersedes

This ADR partially supersedes [ADR 0017: Run an operator test command before each reviewer turn](0017-run-a-test-command-before-each-reviewer-turn.md). The replaced part is the decision 6 rule that redaction matches the exact value only.

This ADR also partially supersedes [ADR 0327: Redact values of variables named by a secret segment](0327-redact-values-of-variables-named-by-a-secret-segment.md). The replaced part is the consequence that the rule masks the complete value only.

The names that count as secret, the 8-character minimum, the markers, and the over-redaction trade-off stay in force.

## Date

2026-12-27

## Context

A caller can trim a child text before it redacts it. The batch `git()` call trims stderr, and `execa` removes one final newline before that. A secret environment value that ends in a line break then does not match, and the value reaches a batch report ([issue #2662](https://github.com/andromarces/agent-loops/issues/2662)).

## Decision

1. **A second form.** For a secret-named value that ends in LF or CR, the redaction also matches the value without its leading and trailing white space. The JSON-escaped form of that text matches too. The complete value still matches.
2. **The minimum applies to the matched text.** A second form shorter than 8 characters is not matched.
3. **Complete values come first.** A second form inside a complete value adds no name to its marker. The first variable in the environment owns a second form that two values share.
4. **A marker is not a secret.** A second-form match inside a literal `[redacted:NAME]` marker that this redaction can write is ignored. So is a match that complete values and such markers cover together. The same text elsewhere is masked.

## Consequences

- A caller of the shared redaction can trim a text first. A value that ends in a line break then still matches, when its second form meets the minimum.
- A common word of 8 or more characters, with a final line break in a secret-named variable, also masks that word. This is the over-redaction trade-off that ADR 0017 accepts.
- A marker that this redaction writes stays, also when it holds such a word, so a second redaction returns the same text.
- A value with no final line break gets no second form.
- A multi-line value that a caller cuts to one line stays unmatched, unless that caller redacts before the cut.

## Alternatives

1. **Redact in `git()` before the trim.** Rejected. It covers one caller, and it misses a child that prints the value without its final line break.
2. **Match the trimmed form of every secret value.** Rejected. It changes the result of a value with no final line break, which this defect does not touch.

## Authors

Andro Marces

## Links

- [Issue #2662: Keep the cancel and redact before the trim in batch git()](https://github.com/andromarces/agent-loops/issues/2662)
- [PR #2673](https://github.com/andromarces/agent-loops/pull/2673)
- Implementation: `redactEnvSecrets` in `src/lib/redact.mjs`
- Test: `tests/lib/redact.test.mjs`
- [ADR 0017: Run an operator test command before each reviewer turn](0017-run-a-test-command-before-each-reviewer-turn.md)
- [ADR 0327: Redact values of variables named by a secret segment](0327-redact-values-of-variables-named-by-a-secret-segment.md)
- [ADR Index](README.md)
