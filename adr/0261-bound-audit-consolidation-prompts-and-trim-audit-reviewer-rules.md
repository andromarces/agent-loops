# 0261. Bound audit consolidation prompts and trim audit reviewer rules

## Status

accepted

## Supersedes

This ADR partially supersedes [ADR 0109: Coordinate reviewer audits and consolidated issue creation](0109-coordinate-reviewer-audits-and-consolidated-issue-creation.md). These parts are replaced:

- Decision 4's rule that an audit reviewer turn uses the existing reviewer prompt with its required-check rule.
- Decision 6's rule that one consolidation worker runs one turn over every finding and every issue.
- Decision 7's rule that no two consolidated entries share a title.

Every other decision, consequence, and acceptance check of ADR 0109 stays in force.

## Date

2026-12-15

## Context

The audit consolidation prompt can exceed the context of the consolidation model. An earlier version put every finding and every issue into one indented prompt. The runtime reads up to 999 issues, and each reviewer can return 100 findings with unbounded body and evidence.

An audit reviewer turn received the full reviewer prompt. That prompt included PR-review rules and Markdown closing-block rules that audit does not use. Audit reads only its `{"findings":[...]}` JSON document through `parseFindings`.

## Decision

1. **Each finding has a stable runtime id.** The runtime numbers flattened reviewer findings from zero. Prompts send each finding as JSON with its id, reviewer, title, body, and evidence.
2. **Phase one returns id-to-issue matches only.** Match calls pair finding groups with issue groups. Each call sends issues as compact `#<n> [OPEN] <title>` or `#<n> [CLOSED] <title>` rows and unindented finding JSON. A call returns only `{"matches":[{"id":3,"existingIssue":12}]}`. The runtime rejects an id outside its finding group or an issue number outside its issue group. A finding that any call matches links that issue, and the lowest issue number wins a conflict.
3. **Phase two merges only unmatched findings.** Merge calls send unmatched findings with their ids. A reply holds `{"findings":[{"sources":[1,2],"title":"...","body":"...","evidence":"..."}]}`. The runtime validates that every unmatched id appears in exactly one merged finding. A dropped, doubled, or unknown id pauses the run before any creation. Two distinct findings that share a title both survive.
4. **The merge bound has a known limit.** Each consolidation prompt stays within 64,000 UTF-8 bytes. The runtime shrinks the issue group before it splits findings. It clips a finding only when one finding, the fixed text, and one issue row pass the bound. When unmatched findings pass the bound, the runtime splits them into merge groups. Duplicates in different merge groups are not merged, and this known limit keeps the existing duplicate contract within each group.
5. **The runtime restores clipped reviewer text.** Stored reviewer findings stay unclipped. A created issue with one clipped source uses the original stored body and evidence. A multi-source merged finding that holds a clipped source appends each clipped source's original text to its body.
6. **The focus has a consolidation limit.** Consolidation prompts clip the focus to 8,000 UTF-8 bytes with a marker. The audit reviewer prompt keeps the full focus. Argument validation stays unchanged. A valid 66,000-byte focus file with an empty issue list consolidates.
7. **The audit reviewer prompt carries the safety rules only.** It carries the read-only, scratch, sandbox, test-slot, secret-file, process, probe-copy, and unnamed-host rules. It carries no closing-block rule and no PR-review rule. It reuses the existing rule helpers.
8. **Resume state and writes stay compatible.** A stored audit state from earlier code still resumes. The runtime writes state only when a stored value changes.

## Consequences

- Each consolidation prompt holds at most 64,000 UTF-8 bytes.
- Every finding meets every issue group in phase one.
- A cross-group match links one existing issue and creates no duplicate.
- A dropped, doubled, or unknown source id pauses before creation.
- A created issue keeps the full reviewer text of each clipped source.
- A large unmatched finding set splits merge groups and can miss cross-group duplicates.
- An audit reviewer turn avoids PR-review rules and closing-block instructions while keeping the unnamed-host rule.

## Alternatives

1. **Reject an audit whose consolidation prompt passes 64,000 bytes.** Rejected. The runtime can split the prompt and complete the same audit.
2. **Merge all findings by normalized title.** Rejected. Distinct findings with one title collapsed, and matches lost their source identity.
3. **Clip a finding before shrinking the issue group.** Rejected. The clipping cut finding text that a smaller issue group kept whole.
4. **Keep the full focus in consolidation prompts.** Rejected. A valid focus file can exceed the prompt context and stop a clean audit.
5. **Keep the existing reviewer prompt for audit reviewers.** Rejected. Audit reads only its JSON document, so the extra rules waste prompt bytes.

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
