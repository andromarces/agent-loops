# 0232. Exclude an issue that an open PR references without a closing keyword

## Status

accepted

## Supersedes

This ADR supersedes no part of another ADR. It changes the open-PR exclusion in the selection rules that ADR 0106 delegates to the skill, and it changes no runtime decision of that ADR.

## Date

2026-12-10

## Context

The selection section of `docs/orchestrator/batch-runs.md` excluded only the issues that an open PR closes: `closingIssuesReferences`, the closing keywords of a non-default-base PR body, and the closing keywords of commit messages. It stated no outcome for an open PR that names an issue without a closing keyword, such as `Refs #123`.

A PR can do part of an issue and leave it open on purpose. Without a rule, a batch task that excludes issues with open PRs could select that issue, and its loop could duplicate or conflict with the open PR. Two runs of the same request could also select differently, because each orchestrator decided the case by judgment.

## Decision

1. **One outcome for a non-closing reference.** An issue that an open PR references without a closing keyword is excluded from selection, in the same way as an issue that the PR closes. It does not stay eligible.
2. **Read the reference from three places.** Read the reference from the PR title, the PR body, and every commit message of the PR. Add `title` to the `gh pr list --json` field list of the documented command. The commit read is the existing paginated read, and its 250-commit rule stays unchanged.
3. **The reference grammar is the closing-keyword grammar.** A reference is `#123`, `owner/repo#123` of this repository, or its full issue URL, with or without a keyword. A reference to another repository does not count. The same ignored contexts apply: an inline code span, a fenced or indented code block, a block quote, or a closed HTML comment. A line that starts a comment block hides its lines, and an unclosed inline comment is literal text.
4. **The closing-keyword rules stay unchanged.** `closingIssuesReferences`, the non-default-base PR body read, and the keyword list keep their current rules.
5. **No runtime selection behavior changes.** The runtime selects no issue. This change updates the selection rule that the skill applies, and the runtime eligibility check keeps its `closed-by-open-pr` behavior.

## Consequences

- A batch selection never picks an issue that an open PR names without a closing keyword, so a loop does not work beside that PR.
- The issue stays selectable after the PR merges or closes.
- The runtime eligibility refresh still skips only an issue that an open PR closes. The skill excludes the broader set before the frozen set reaches the runtime.

## Alternatives

1. **Keep the issue eligible and name the PR in the worker prompt.** Not taken. The worker prompt would carry the PR number, but the worker could still duplicate or conflict with the open PR, which the exclusion exists to prevent.
2. **Read only the body.** Not taken. A PR title or a commit message can name an issue without a closing keyword, and a body-only read misses it.

## Authors

Andro Marces

## Links

- [Issue #2258: State whether an issue that an open PR references without a closing keyword is excluded from selection](https://github.com/andromarces/agent-loops/issues/2258)
- [Pull request #2262: Exclude an issue that an open PR references without a closing keyword](https://github.com/andromarces/agent-loops/pull/2262)
- [ADR 0106: Run several issue loops in one foreground batch](0106-foreground-batch-scheduling.md)
- Docs: `docs/orchestrator/batch-runs.md`
- Tests: `tests/docs/orchestrator-instructions.test.mjs`
- [ADR Index](README.md)
