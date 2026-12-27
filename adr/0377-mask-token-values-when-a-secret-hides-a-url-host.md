# 0377. Mask token values when a secret hides a URL host

## Status

Accepted

- Supersedes [ADR 0275](0275-redact-download-token-urls-from-child-output.md) (decision 2 and alternative 1: `redactEnvSecrets` scope and results for a host-hidden token URL)

## Context

- Issue: [#2690](https://github.com/andromarces/agent-loops/issues/2690)
- Related: [ADR 0017](0017-run-a-test-command-before-each-reviewer-turn.md), [ADR 0275](0275-redact-download-token-urls-from-child-output.md), [ADR 0327](0327-redact-values-of-variables-named-by-a-secret-segment.md), [ADR 0361](0361-mask-a-secret-value-without-its-final-line-break.md)
- Code: `src/lib/redact.mjs`, `src/lib/git-read.mjs`

A secret-named value can match the start of a `raw.githubusercontent.com` URL.
`redactEnvSecrets` then masks that value and removes the host or the `token=` prefix.
The token rule in `redactAndClean` no longer matches, so the token value can stay.
The same masked secret can leave a URL rest after the marker in a work tree read reason.

## Decision

1. **`redactEnvSecrets` masks hidden token values.** In each round, it finds token URL and parameter spans in the current text.
   When a secret run hides the host or a `token=` prefix, it adds the affected token value spans to that round.
   A host-hidden secret masks every token parameter in the same URL run.
   An added span uses `[redacted:token]`, and `[*]` in later rounds or with `shrink`.
2. **No change without a hidden part.** When no secret run hides a host or a `token=` prefix, the result stays byte-identical.
3. **Work tree read reason drops an unsafe marker tail.** The reason drops `stderr` when a marker tail is absent from the masked-first text.
   It also drops `stderr` when a marker tail holds a bare token parameter.

## Consequences

- A secret value that hides a token URL part no longer leaves a token value in redacted text.
- `redactEnvSecrets` changes result only for that hidden-part case.
- A work tree read reason keeps no bare token rest after a redaction marker.
- A token outside a `raw.githubusercontent.com` URL run still needs the reason guard.
