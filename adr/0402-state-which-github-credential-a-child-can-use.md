# 0402. State which GitHub credential a child can use after a refused write

## Status

accepted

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
   - The child uses only the GitHub credential that `gh` and `git` use by default in the run, or one that the task names.
   - After a refused write, the child stops that write and reports the refusal.
   - It does not change to another token variable, account, SSH identity, keychain entry, secret file, or browser session that the task does not name.
   - It never prints a stored credential, for example with `gh auth token`, `git credential fill`, or a keychain command.
2. **Child placement.** The rule renders beside `secretFileRule` on the full shell worker turn, the full reviewer turn, and the audit reviewer turn.
3. **No-shell and resumed turns.** A `--worker-no-shell` worker turn omits the rule, as [ADR 0389](0389-add-the-tool-output-rule-and-gate-prompt-rules.md) decision 4 gates a command rule. A resumed delta also omits it, as it omits `secretFileRule`.
4. **Parent placement.** The first headless orchestrator turn and the core interactive instructions carry the same rule. Each adds who follows it and bars a request to a child to work around a refusal.
5. **Interactive budget.** A sentence that the headless prompt shares with the instructions stays in the core file. Duplicated text in the finish-output and loop-policy references is removed, so a plain run stays within its byte budget.
6. **No runtime check.** The change adds no detector and no flag.

## Consequences

- The rule is advisory. The runtime does not see which credential a child command uses.
- A command that prints no credential stays allowed, such as `gh auth status` without a token flag.
- The use of a credential helper by `git push` or `gh` stays allowed, because it prints no credential.
- A GitHub connector holds its own credential, so the rule bars it unless the task names it.
- Known limit: a `--worker-no-shell` worker gets no rule, although it can have a connector or a file tool.
- An operator who passes a token under another variable name must name that variable in the task.
- Full shell worker, full reviewer, and audit reviewer prompts each grow by one rule of about 0.4 KB.
- The effect on a live child is not verified. Issue #710 holds the checklist item.

## Alternatives

1. **Add a runtime detector.** Not taken. Issue #2754 asks for the rule only, and the runtime does not see the credential of a child command.
2. **Put the parent rule in a reference file.** Not taken. A sentence that the parent surfaces share stays in the core file.
3. **Repeat the rule on each resumed turn.** Not taken. The resumed conversation holds the first turn, and `secretFileRule` has the same placement.

## Authors

Andro Marces

## Links

- [Issue #2754: State which GitHub credential a child can use after a refused write](https://github.com/andromarces/agent-loops/issues/2754)
- [Pull request #2764: State which GitHub credential a child can use after a refused write](https://github.com/andromarces/agent-loops/pull/2764)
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
