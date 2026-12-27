# 0377. Mask token values when a secret hides a URL host

## Status

accepted

## Supersedes

This ADR partially supersedes [ADR 0275: Redact download-token URLs from child output](0275-redact-download-token-urls-from-child-output.md).
The replaced part is the decision 2 sentence on `redactEnvSecrets` scope and results.
The matching reason in alternative 1 is also replaced.
Decision 1, decision 3, decision 4, and the rest of decision 2 stay in force.

## Date

2026-12-27

## Context

- [Issue #2690: Mask the rest of a URL whose start is a masked secret value](https://github.com/andromarces/agent-loops/issues/2690)

A secret-named value can match the start of a `raw.githubusercontent.com` URL.
`redactEnvSecrets` then masks that value and removes the host or the `token=` prefix.
The token rule in `redactAndClean` no longer matches, so the token value can stay.
A masked secret can also leave a URL rest after the marker in a work tree read reason.

## Decision

1. **`redactEnvSecrets` masks hidden token values.** In each round, it scans token URL run pieces and parameter spans in the current text.
   When a secret run hides a host text or a `token=` prefix, it adds the affected token value spans to that round.
   After a secret run hides a host text, every later token value in the same unbroken run is masked.
   The host text of a joined URL, a path, or a query counts. Decision 1 of ADR 0275 accepts an extra masked token in such a run.
2. **Token span marker.** An added span uses `[redacted:token]`.
   It uses `[*]` when a complete secret value occurs in that marker, in later rounds, or with `shrink`.
   With `shrink`, the span also covers `token=`, so the text never becomes longer.
   `[redacted:token]` counts as a marker for decision 4 of ADR 0361.
3. **No change without a hidden part.** When no secret run hides a host text in a run or a `token=` prefix, the result stays byte-identical.
   A literal `[redacted:token]` in the text also counts as a marker when a trimmed secret value occurs in it.
4. **Work tree read reason drops an unsafe marker tail.** The reason drops `stderr` when a marker direct rest is absent from the masked-first text.
   It also drops `stderr` when a marker tail is absent from that text after the same mask pass.

## Consequences

- A secret value that hides a token URL part no longer leaves a token value in redacted text.
- `redactEnvSecrets` changes result only for a hidden host text in a run or hidden `token=` prefix, except the marker case in decision 3.
- A work tree read reason keeps no URL rest after a redaction marker.

## Alternatives

1. **Run the token rule before secret redaction.** Rejected. It can split a secret value that spans the URL.
2. **Treat a marker as a URL start in `redactTokenUrls`.** Rejected. It misses a value that ends in `?token=` and changes marker-only text.
3. **Record the limit in ADR 0361.** Rejected. A safe code fix exists.

## Authors

Andro Marces

## Links

- [Issue #2690: Mask the rest of a URL whose start is a masked secret value](https://github.com/andromarces/agent-loops/issues/2690)
- [PR #2698](https://github.com/andromarces/agent-loops/pull/2698)
- Related: [ADR 0017: Run an operator test command before each reviewer turn](0017-run-a-test-command-before-each-reviewer-turn.md)
- Related: [ADR 0275: Redact download-token URLs from child output](0275-redact-download-token-urls-from-child-output.md)
- Related: [ADR 0327: Redact values of variables named by a secret segment](0327-redact-values-of-variables-named-by-a-secret-segment.md)
- Related: [ADR 0361: Mask a secret value without its final line break](0361-mask-a-secret-value-without-its-final-line-break.md)
- Code: `src/lib/redact.mjs`, `src/lib/git-read.mjs`
- Tests: `tests/lib/redact.test.mjs`, `tests/batch/cleanup.remote-read.test.mjs`
- [ADR Index](README.md)
