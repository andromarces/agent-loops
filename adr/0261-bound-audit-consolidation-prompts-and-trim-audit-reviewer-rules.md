# 0261. Bound audit consolidation prompts and trim audit reviewer rules

## Status

accepted

## Supersedes

This ADR partially supersedes [ADR 0109: Coordinate reviewer audits and consolidated issue creation](0109-coordinate-reviewer-audits-and-consolidated-issue-creation.md). These parts are replaced:

- Decision 4's rule that an audit reviewer turn uses the existing reviewer prompt with its required-check rule.
- Decision 6's rule that one consolidation worker runs one turn over every finding and every issue.

Every other decision, consequence, and acceptance check of ADR 0109 stays in force.

## Date

2026-12-15

## Context

The audit consolidation prompt can exceed the context of the consolidation model. `consolidationPrompt` puts every finding and every issue into one indented prompt. The runtime reads up to 999 issues, and each reviewer can return 100 findings with unbounded body and evidence.

An audit reviewer turn receives the full reviewer prompt. That prompt includes PR-review rules and Markdown closing-block rules that audit does not use. Audit reads only its `{"findings":[...]}` JSON document through `parseFindings`.

## Decision

1. **Issue rows use a compact form.** The consolidation prompt sends each issue as `#<n> [OPEN] <title>` or `#<n> [CLOSED] <title>`. Findings stay JSON with no indentation.
2. **Each consolidation prompt stays within 64,000 UTF-8 bytes.** The runtime splits the issue list into groups above that bound. The runtime also splits the finding list into batches when the findings alone pass the bound. Each call pairs one finding batch with one issue group. Every finding meets every issue group. A single finding that cannot fit loses trailing body or evidence with a marker.
3. **The runtime merges every call result after the last call.** A finding that any call matches to an existing issue keeps that match and creates no issue. When several calls name different issues, the lowest issue number wins. Findings with the same normalized title merge into one entry. The first occurrence keeps the title, body, and evidence. New issues are decided only after every call ends.
4. **The audit reviewer prompt carries only the safety rules.** It carries the read-only, scratch, sandbox, test-slot, secret-file, process, and probe-copy rules. It carries no closing-block rule and no PR-review rule. It reuses the existing rule helpers.
5. **Resume state and writes stay compatible.** A stored audit state from earlier code still resumes. The runtime writes state only when a stored value changes.

## Consequences

- Every consolidation call holds at most 64,000 UTF-8 bytes of prompt.
- A large issue list or finding set runs in several consolidation calls and still checks every finding against every issue.
- A cross-group match links the existing issue instead of creating a duplicate.
- An audit reviewer turn avoids the PR-review rules and the closing-block instructions.
- A single finding over the bound is clipped with a marker.

## Alternatives

1. **Reject an audit whose consolidation prompt exceeds 64,000 bytes.** Rejected. The runtime can split the prompt and complete the same audit.
2. **Truncate every issue list to a fixed count.** Rejected. The bound needs byte coverage because titles vary in size.
3. **Keep the existing reviewer prompt for audit reviewers.** Rejected. Audit reads only its JSON document, so the extra rules waste prompt bytes.
4. **Merge matches by the first non-null call instead of the lowest number.** Rejected. The lowest number is deterministic across call order.

## Authors

Andro Marces

## Links

- [Issue #2338: Bound the audit consolidation prompt and trim audit reviewer rules](https://github.com/andromarces/agent-loops/issues/2338)
- [PR #2347: Bound audit consolidation prompts and trim audit reviewer rules](https://github.com/andromarces/agent-loops/pull/2347)
- [Implementation: audit prompts](../src/batch/audit-prompts.mjs)
- [Implementation: audit supervisor](../src/batch/audit.mjs)
- [Implementation: reviewer prompts](../src/prompts/reviewer.mjs)
- [Tests: audit prompts](../tests/batch/audit-prompts.test.mjs)
- [Tests: audit coordination](../tests/batch/audit.test.mjs)
- [ADR 0109: Coordinate reviewer audits and consolidated issue creation](0109-coordinate-reviewer-audits-and-consolidated-issue-creation.md)
- [ADR 0120: Take an operator focus and keep every actionable finding](0120-take-an-operator-focus-and-keep-every-actionable-finding.md)
- [ADR Index](README.md)
