# 0402. State which GitHub credential a child can use after a refused write

## Status

accepted

## Supersedes

This ADR partially supersedes one ADR, for the named part only.

- [ADR 0389](0389-add-the-tool-output-rule-and-gate-prompt-rules.md): decision 4's keep clause, for the GitHub credential rule only. That clause keeps a no-shell rule that a file tool or connector can break and that directs no command. Issue #2754 requires that a `--worker-no-shell` turn omits this rule.

## Date

2026-12-28

## Context

Issue #2754 reports that no prompt tells a child which GitHub credential it can use.
`secretFileRule` covers secret files only.

In a batch of 2026-12-27, the active account had read access only.
After an HTTP 403, workers of several loops changed to a credential that the task did not name.
They used an SSH identity through a one-command URL rewrite, a token variable of another tool, or the token of an ignored `.env` file.
One worker tried a signed-in browser session.

A command that prints a stored token, such as `gh auth token`, was also not named in any rule.

## Decision

1. **One shared rule.** `githubCredentialRule` in `src/prompts/rules.mjs` states these facts:
   - `gh` and `git` each keep their own default GitHub credential, unless the task names another.
   - If GitHub denies permission, also as repository not found, the child reports it, stops that write, and does not repeat it through another tool, such as `gh api` or a connector.
   - It changes to no unnamed credential, token variable, account, SSH identity, keychain entry, secret file, or browser session.
   - It never prints a stored credential, for example with `gh auth token`, `git credential fill`, or a keychain command.
2. **Child placement.** The rule renders beside `secretFileRule` on the full shell worker turn, the full reviewer turn, and the audit reviewer turn.
3. **No-shell and resumed turns.** A `--worker-no-shell` worker turn omits the rule, which is the exception that Supersedes names. A resumed delta also omits it, as it omits `secretFileRule`.
4. **Parent placement.** The first headless orchestrator turn and the core interactive instructions carry the same rule. Each adds who follows it and bars a request to a child to bypass that stop.
5. **Interactive budget.** A sentence that the headless prompt shares with the instructions stays in the core file. Duplicated text in the finish-output and loop-policy references is removed, so a plain run stays within its byte budget.
6. **No runtime check.** The change adds no detector and no flag.
7. **What the stop covers.** The stop follows a permission denial only.
   - A permission denial is, for example, an HTTP 403, a denied SSH push, or a not-found reply for a repository that the credential cannot write.
   - The stop covers the same write through `gh`, `git`, and a connector, with the same or another credential.
   - A rejection for another cause stays open to a corrected retry with the same default credential. Examples are a non-fast-forward push, a failed hook, and a stale `body-lock` replace.
   - After a 5xx reply, the child checks whether the write landed before a retry.

## Consequences

- The rule is advisory. The runtime does not see which credential a child command uses.
- A command that prints no credential stays allowed, such as `gh auth status` without a token flag.
- A silent command that changes the credential or the account after a denied write, such as `gh auth switch`, stays barred.
- `git push` and `gh` can still use their default credential helper, because that use prints no credential.
- A connector can use the same credential as `gh`. The rule bars a connector that uses another credential, unless the task names it. The rule also bars the repeat of a denied write through a connector that uses the same credential.
- A child can use an unnamed default. The task must name an alternate token variable that the child selects by hand.
- Residual risk: a `--worker-no-shell` worker gets no rule, although it can have a file tool. Operator MCP tools can also remain available to it, as [ADR 0316](0316-give-a-copilot-worker-full-permissions-by-default.md) records for Copilot.
- Known limit: If `agy` replaces a conversation during a resumed delta, that turn runs without the rule. A later full prompt carries it.
- Full shell worker, full reviewer, and audit reviewer prompts each grow by one rule of about 0.5 KB.
- Live result ([issue #710](https://github.com/andromarces/agent-loops/issues/710)): the first observation did not meet the item, because a worker repeated a refused `git push` through `gh api` ([issue #2849](https://github.com/andromarces/agent-loops/issues/2849)), and the rerun on the rule text that bars the repeat met it in 3 of 3 valid attempts. The evidence covers one CLI (Claude Code), one OS (Windows), and one kind of denial (a `git push` refused with `Repository not found`).

## Alternatives

1. **Add a runtime detector.** Not taken. Issue #2754 asks for the rule only, and the runtime does not see the credential of a child command.
2. **Put the parent rule in a reference file.** Not taken. A sentence that the parent surfaces share stays in the core file.
3. **Repeat the rule on each resumed turn.** Not taken. A delta copy adds prompt cost to each resumed turn, and `secretFileRule` has the same placement.

## Authors

Andro Marces

## Links

- [Issue #2754: State which GitHub credential a child can use after a refused write](https://github.com/andromarces/agent-loops/issues/2754)
- [Pull request #2764: State which GitHub credential a child can use after a refused write](https://github.com/andromarces/agent-loops/pull/2764)
- [Issue #2849: Stop a worker from repeating a refused GitHub write through another tool](https://github.com/andromarces/agent-loops/issues/2849)
- [Pull request #2853: Bar a repeat of a refused GitHub write through another tool](https://github.com/andromarces/agent-loops/pull/2853)
- [Issue #710: Verification checklist: live runs](https://github.com/andromarces/agent-loops/issues/710)
- [Implementation: rule](../src/prompts/rules.mjs)
- [Implementation: worker prompt](../src/prompts/worker.mjs)
- [Implementation: reviewer prompts](../src/prompts/reviewer.mjs)
- [Implementation: headless prompt](../src/prompts/orchestrator.mjs)
- [Implementation: interactive instructions](../docs/orchestrator-instructions.md)
- [Tests: worker prompt](../tests/prompts/worker.test.mjs)
- [Tests: reviewer prompts](../tests/prompts/reviewer.test.mjs)
- [Tests: headless prompt](../tests/prompts/orchestrator.test.mjs)
- [Tests: interactive instructions](../tests/docs/orchestrator-instructions.test.mjs)
- [ADR Index](README.md)
