# 0275. Redact download-token URLs from child output

## Status

partially-superseded

Partially superseded by [ADR 0377: Mask token values when a secret hides a URL host](0377-mask-token-values-when-a-secret-hides-a-url-host.md). The replaced part is the decision 2 sentence on `redactEnvSecrets` scope and results. The matching reason in alternative 1 is also replaced. Every other part stays in force.

Partially superseded by [ADR 0389](0389-add-the-tool-output-rule-and-gate-prompt-rules.md) in part: decision 3's rule that `privateRepoFileRule` renders in the full worker prompt. A `--worker-no-shell` worker prompt omits it because the rule directs `git` or `gh`. Every other part stays in force.
Partially superseded by [ADR 0390: Limit what the headless orchestrator reads itself](0390-limit-what-the-headless-orchestrator-reads-itself.md). The replaced part is decision 3's clause that the private-repository file rule renders in the headless orchestrator prompt. Its consequence that the rule adds a constant there is also replaced. The rule stays in the full worker, reviewer, and audit reviewer prompts, and every other part stays in force.

## Superseded by

[ADR 0377: Mask token values when a secret hides a URL host](0377-mask-token-values-when-a-secret-hides-a-url-host.md) partially supersedes this ADR in part. The replaced part is the decision 2 sentence on `redactEnvSecrets` scope and results and the matching reason in alternative 1. Every other part stays in force.

[ADR 0390: Limit what the headless orchestrator reads itself](0390-limit-what-the-headless-orchestrator-reads-itself.md) partially supersedes this ADR in part. The replaced part is decision 3's clause on the headless orchestrator prompt and the consequence that the rule adds a constant there. The rule stays in the full worker, reviewer, and audit reviewer prompts. Every other decision, consequence, and alternative stays in force.

## Supersedes

This ADR partially supersedes [ADR 0017: Run an operator test command before each reviewer turn](0017-run-a-test-command-before-each-reviewer-turn.md). The replaced part is the decision 6 sentence that states the exact-value redaction detects no other secret: a token query parameter value in a `raw.githubusercontent.com` URL is now also redacted at the output boundaries named below. The exact-value rule of decision 6 and every other decision remain in force.

## Date

2026-12-16

## Context

For a file of a private repository, the GitHub contents API returns a `download_url` whose `token` query parameter is a temporary access token. A child turn can read it through a command such as `gh api repos/<owner>/<repo>/contents/<path>` with no `--jq` filter. The token then reaches the child session, the role envelope, the state file, the transcript, and the provider's records. The prompts of the parent, worker, and reviewer do not warn about this field (issue #2403).

The exact-value rule of ADR 0017 matches the exact values of secret-named environment variables. A download token is not an environment value, so the exact-value rule does not find it.

## Decision

1. **Shape-based redaction from two regular expressions.** `redactTokenUrls` in `src/lib/redact.mjs` replaces the value of a `token` query parameter in a `raw.githubusercontent.com` URL with the fixed marker `[redacted:token]`, and keeps the rest of the text.
   - The outer expression matches the host `raw.githubusercontent.com` in any letter case and then every following character that is not whitespace, a quote, a backtick, or an angle bracket. A backslash, a comma, and an escaped line break such as `\n` stay inside this run, so any escape depth and URL joins are one run. Each character is consumed once, so the scan is linear.
   - The inner expression runs on that run only. It replaces the value after `token=` when a `?`, an `&`, `&amp;`, or a single `\u0026` sequence stands directly before it. It matches only one backslash before `u0026`, because the suffix of a longer escape matches too and a repeated backslash quantifier is quadratic. The value ends at `&`, `#`, whitespace, a quote, a backslash, a comma, a semicolon, a bracket of any kind, or the end. The opening bracket is excluded too, so the marker never matches again and the rule is idempotent.
   - Masking is accepted for every URL that follows a `raw.githubusercontent.com` URL in the same unbroken run, including a join by a comma or by a JSON-escaped line break such as `\n`. An extra masked token does no harm, and a missed one leaks. A URL outside such a run, a URL with no `token` parameter, and text such as `token=` outside such a URL stay unchanged. The rule needs no environment value.
2. **Output boundaries.** `redactAndClean` runs the shape rule at the end, beside the exact-value rule, so the test output tail, the batch report, the checkpoint report, and every other present caller get it. The exact-value redaction of `redactEnvSecrets` keeps its present scope and results.
   - JSON serialization of the headless transcript, the forced-exit transcript, the `role` envelope, the `role` state file, and the `role --transcript` lines uses the shared `redactJsonReplacer` with `JSON.stringify` to mask string values. It makes no object copy.
   - `batch status` redacts a saved checkpoint report when it builds its printed loop entry, so a checkpoint saved by an older version names no token. The JSON output stays valid JSON, and the report record still parses.
3. **Private-repository file rule.** The shared constant `privateRepoFileRule` in `src/prompts/rules.mjs` tells a role to read a file of a private repository with local Git (`git show <ref>:<path>`) first. If the API is necessary, the role uses `-H "Accept: application/vnd.github.raw+json"` or a `--jq` filter that leaves out `download_url`. The rule renders once in the full worker prompt, the full reviewer prompt, the headless orchestrator prompt, and the audit reviewer prompt. A resumed worker or reviewer turn sends a delta and does not repeat it ([ADR 0256](0256-send-a-delta-on-resumed-worker-and-reviewer-turns.md)). `docs/orchestrator-instructions.md` holds one sentence of the same rule for the interactive parent.
4. **Tests use a synthetic token only.** Unit cases cover the shape rule, doubled and quadruple backslashes, a comma list, a JSON-escaped line break join, an escaped ampersand, a later token parameter, idempotence, other URLs, and the shared JSON replacer. A synthetic `raw.githubusercontent.com` URL is redacted in a headless transcript and its nested report, a `role` state file, a `role` envelope raw field, the `role --transcript` lines, a batch report, and `batch status`. A prompt test checks the rule in each full prompt alone and its absence from a resumed worker and reviewer prompt.

## Consequences

- A temporary download token in a `raw.githubusercontent.com` URL is replaced before it reaches the named output forms. A child that already received the URL in its model response or session still holds what the provider recorded before the runtime redacts its output.
- Every other secret that the shape rule does not match stays outside the exact-value rule of ADR 0017. The prompt rule lowers the chance that a child calls the contents API without a safe filter.
- The rule adds one shared prompt constant to the full worker, reviewer, and audit reviewer prompts. The headless orchestrator clause is obsolete under [ADR 0390](0390-limit-what-the-headless-orchestrator-reads-itself.md). The interactive parent instructions gain one sentence inside the size cap.
- Every URL that follows a `raw.githubusercontent.com` URL in the same unbroken run masks its token parameter too, including a join by a comma or by a JSON-escaped line break such as `\n`. An extra masked token does no harm, and a missed one leaks.

## Alternatives

1. **Extend the exact-value rule to URL parameters.** Rejected. The token is not an environment value, and the exact-value rule keeps its present scope and results.
2. **Scan each URL with a hand-written state machine.** Rejected. Two regular expressions consume each character once and match any escape depth and URL joins without a nested search.
3. **Refuse a contents API call.** Rejected. The runtime does not inspect each child command, and the issue asks for a prompt rule and output redaction.
4. **Warn only in the prompts.** Rejected. A child can still print a download URL, so the output forms need the shape rule.

## Authors

Andro Marces

## Links

- [Issue #2403: A child turn can capture a temporary download token from the GitHub contents API](https://github.com/andromarces/agent-loops/issues/2403)
- [PR #2406: Redact download-token URLs from child output](https://github.com/andromarces/agent-loops/pull/2406)
- [ADR 0017: Run an operator test command before each reviewer turn](0017-run-a-test-command-before-each-reviewer-turn.md)
- [ADR 0256: Send a delta on resumed worker and reviewer turns](0256-send-a-delta-on-resumed-worker-and-reviewer-turns.md)
- Implementation: `src/lib/redact.mjs`, `src/lib/transcript.mjs`, `src/lib/runstate.mjs`, `src/role/envelope.mjs`, `src/role/dispatch.mjs`, `src/batch/report.mjs`, `src/batch/loop-records.mjs`, `src/prompts/rules.mjs`, `src/prompts/worker.mjs`, `src/prompts/reviewer.mjs`, `src/prompts/orchestrator.mjs`
- Tests: `tests/lib/redact.test.mjs`, `tests/cli.redaction.test.mjs`, `tests/role/dispatch.test.mjs`, `tests/role/envelope.test.mjs`, `tests/batch/report.test.mjs`, `tests/batch/status.test.mjs`, `tests/prompts/rules.test.mjs`
- Documented in `docs/orchestrator-instructions.md`, `docs/orchestrator/reviewer-evidence.md`, and `docs/reference/harness-entry-points.md`
- [ADR Index](README.md)
