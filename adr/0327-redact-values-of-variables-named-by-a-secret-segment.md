# 0327. Redact values of variables named by a secret segment

## Status

partially-superseded

Partially superseded by [ADR 0361: Mask a secret value without its final line break](0361-mask-a-secret-value-without-its-final-line-break.md). ADR 0361 replaces the consequence that the rule masks the complete value only. Every other part stays in force.

## Supersedes

This ADR partially supersedes [ADR 0017: Run an operator test command before each reviewer turn](0017-run-a-test-command-before-each-reviewer-turn.md). The replaced part is the list in decision 6 of the variable names that count as secret. The 8-character minimum, the exact-value match, the markers, the over-redaction trade-off, and every other decision stay in force, except the parts that other ADRs replace.

## Date

2026-12-26

## Context

The exact-value redaction counts a variable as secret by six words that match anywhere in its name. A name that marks a personal access token only as `PAT`, such as `GITHUB_MCP_PAT`, holds none of them, so its value reaches captured output, logs, and transcripts (issue #2583). The text `PAT` also occurs in `PATH`, so a match anywhere in the name would mask path values in unrelated text.

## Decision

A variable name counts as secret when at least one of these rules matches, in any case:

1. The name contains `token`, `secret`, `passw`, `key`, `credential`, or `auth`, anywhere.
2. The name holds one of these words as a whole segment. A segment is bounded by the start or end of the name, or by a character that is not a letter or a digit.

| Segment                    | Reason                                                                       |
| -------------------------- | ---------------------------------------------------------------------------- |
| `PAT`                      | The value is a personal access token.                                        |
| `PASS`, `PASSPHRASE`, `PW` | The value is a password or a passphrase. `passw` does not match these names. |
| `CREDS`                    | A short form of `credential`.                                                |
| `JWT`, `BEARER`            | The value is a token.                                                        |
| `COOKIE`                   | The value is normally a session or node cookie.                              |
| `DSN`, `CONNECTION_STRING` | The value normally embeds a password or a key.                               |

These names are left out:

| Name                               | Reason                                                                                                                                |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `PWD`                              | `PWD` and `OLDPWD` hold paths.                                                                                                        |
| `SESSION`                          | Variables such as `XDG_SESSION_ID` and `DESKTOP_SESSION` hold identifiers or labels, and session ids appear in normal runtime output. |
| `SAS`                              | `SAS` also names the SAS software, where a variable can hold a path. `AZURE_STORAGE_SAS_TOKEN` matches through `token`.               |
| `DATABASE_URL` and other URL names | The value often holds no secret.                                                                                                      |

## Consequences

- A password in a name such as `MYSQL_PWD` stays unmatched.
- A segment ends only at a character that is not a letter or a digit, so names such as `GITHUBPAT` and `PAT2` stay unmatched.
- A setting with an added segment and a value of 8 or more characters is also masked, for example `COOKIE_DOMAIN`, a Playwright `PW_` setting, or a Sentry `SENTRY_DSN` that holds only a public key. This is the over-redaction trade-off that ADR 0017 accepts for `APP_AUTH_MODE`.
- The rule masks the complete value only. [ADR 0361](0361-mask-a-secret-value-without-its-final-line-break.md) supersedes the preceding sentence. A password inside a connection string is not masked when it appears alone.

## Alternatives

1. **Match the added words anywhere in the name.** Rejected. `PAT` would match `PATH`, and `PASS` would match `GIT_ASKPASS`, which holds a path.
2. **Mask every variable whose value looks random.** Rejected. ADR 0017 rejects pattern-based redaction.

## Authors

Andro Marces

## Links

- [Issue #2583: Redact the value of an environment variable that is named as a PAT](https://github.com/andromarces/agent-loops/issues/2583)
- [PR #2595](https://github.com/andromarces/agent-loops/pull/2595)
- Implementation: `redactEnvSecrets` in `src/lib/redact.mjs`
- Test: `tests/lib/redact.test.mjs`
- [ADR 0017: Run an operator test command before each reviewer turn](0017-run-a-test-command-before-each-reviewer-turn.md)
- Partially superseded by [ADR 0361: Mask a secret value without its final line break](0361-mask-a-secret-value-without-its-final-line-break.md)
- [ADR Index](README.md)
