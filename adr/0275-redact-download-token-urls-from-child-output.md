# 0275. Redact download-token URLs from child output

## Status

accepted

## Extends

This ADR extends [ADR 0017: Run an operator test command before each reviewer turn](0017-run-a-test-command-before-each-reviewer-turn.md) with a shape-based redaction rule beside its exact-value rule. ADR 0017 stays accepted, and its exact-value rule and every other decision stay in force.

## Date

2026-12-16

## Context

For a file of a private repository, the GitHub contents API returns a `download_url` whose `token` query parameter is a temporary access token. A child turn can read it through a command such as `gh api repos/<owner>/<repo>/contents/<path>` with no `--jq` filter. The token then reaches the child session, the role envelope, the state file, the transcript, and the provider's records. The prompts of the parent, worker, and reviewer do not warn about this field (issue #2403).

ADR 0017 redacts only the exact values of secret-named environment variables. A download token is not an environment value, so the exact-value rule does not find it.

## Decision

1. **Shape-based redaction.** `redactTokenUrls` in `src/lib/redact.mjs` replaces the value of a `token` query parameter in a `raw.githubusercontent.com` URL with the fixed marker `[redacted:token]`, and keeps the rest of the URL. The host matches in any letter case, `token` matches as the first or a later parameter, and every URL in one text is redacted. The raw form and the JSON-escaped form with `\/` slashes both match. The value ends at `&`, `#`, whitespace, a quote, a backslash, or another delimiter that a URL cannot hold. A URL with no `token` parameter, another host, and text such as `token=` outside such a URL stay unchanged. The rule is linear in the text length and idempotent, and it needs no environment value. `redactTokenUrlsInValue` applies it to every string of a JSON-shaped value without mutation.
2. **Output boundaries.** The rule runs where child text enters a persistent or printed form: the headless transcript file, the `role` envelope on stdout, the `role` state file, the `role --transcript` lines, and the batch report. The JSON output stays valid JSON, and the report record still parses. The exact-value redaction of secret-named environment variables keeps its present scope and results and is not extended to new text.
3. **Private-repository file rule.** The shared constant `privateRepoFileRule` in `src/prompts/rules.mjs` tells a role to read a file of a private repository with local Git (`git show <ref>:<path>`) first. If the API is necessary, the role uses `-H "Accept: application/vnd.github.raw+json"` or a `--jq` filter that leaves out `download_url`. The rule renders once in the full worker prompt, the full reviewer prompt, the headless orchestrator prompt, and the audit reviewer prompt. A resumed worker or reviewer turn sends a delta and does not repeat it ([ADR 0256](0256-send-a-delta-on-resumed-worker-and-reviewer-turns.md)). `docs/orchestrator-instructions.md` holds one sentence of the same rule for the interactive parent.
4. **Tests use a synthetic token only.** Unit cases cover the shape rule. A synthetic `raw.githubusercontent.com` URL is redacted in a headless transcript, a `role` envelope, the role state and transcript, and a batch report. A prompt test checks the rule in each full prompt alone and its absence from a resumed worker and reviewer prompt. The tests and documentation use only synthetic tokens such as `SYNTHETICTOKEN123`.

## Consequences

- A temporary download token in a `raw.githubusercontent.com` URL is replaced before it reaches the named output forms. A child that already received the URL in its model response or session still holds what the provider recorded before the runtime redacts its output.
- Every other secret that the shape rule does not match stays outside the exact-value rule of ADR 0017. The prompt rule lowers the chance that a child calls the contents API without a safe filter.
- The rule adds one shared prompt constant to the full worker, reviewer, headless orchestrator, and audit reviewer prompts. The interactive parent instructions gain one sentence inside the size cap.

## Alternatives

1. **Extend the exact-value rule to URL parameters.** Rejected. The token is not an environment value, and the exact-value rule keeps its present scope and results.
2. **Refuse a contents API call.** Rejected. The runtime does not inspect each child command, and the issue asks for a prompt rule and output redaction.
3. **Warn only in the prompts.** Rejected. A child can still print a download URL, so the output forms need the shape rule.

## Authors

Andro Marces

## Links

- [Issue #2403: A child turn can capture a temporary download token from the GitHub contents API](https://github.com/andromarces/agent-loops/issues/2403)
- [PR #2406: Redact download-token URLs from child output](https://github.com/andromarces/agent-loops/pull/2406)
- [ADR 0017: Run an operator test command before each reviewer turn](0017-run-a-test-command-before-each-reviewer-turn.md)
- [ADR 0256: Send a delta on resumed worker and reviewer turns](0256-send-a-delta-on-resumed-worker-and-reviewer-turns.md)
- Implementation: `src/lib/redact.mjs`, `src/lib/transcript.mjs`, `src/lib/runstate.mjs`, `src/role/envelope.mjs`, `src/role/dispatch.mjs`, `src/batch/report.mjs`, `src/prompts/rules.mjs`, `src/prompts/worker.mjs`, `src/prompts/reviewer.mjs`, `src/prompts/orchestrator.mjs`
- Tests: `tests/lib/redact.test.mjs`, `tests/cli.redaction.test.mjs`, `tests/role/dispatch.test.mjs`, `tests/batch/report.test.mjs`, `tests/prompts/rules.test.mjs`
- Documented in `docs/orchestrator-instructions.md`, `docs/orchestrator/reviewer-evidence.md`, and `docs/reference/harness-entry-points.md`
- [ADR Index](README.md)
