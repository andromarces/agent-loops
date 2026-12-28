# 0261. Bound audit consolidation prompts and trim audit reviewer rules

## Status

partially-superseded

Partially superseded by [ADR 0391: Limit the size of each input that enters a prompt or an envelope](0391-limit-inputs-that-enter-a-prompt-or-envelope.md). Decision 8 accepts a 66,000-byte focus file and keeps the full focus in the audit reviewer prompt. Operator focus input now stops at 65,536 UTF-8 bytes before any turn, and a 66,000-byte focus is refused. Every other decision stays in force.

[adr/0386-plan-audit-consolidation-calls-by-bytes-and-cap-clips-and-merge-groups.md](0386-plan-audit-consolidation-calls-by-bytes-and-cap-clips-and-merge-groups.md) partially supersedes this ADR. These parts are replaced:

- Decision 5's grouping rule, clip size, and clip order.
- Decision 6's count limit of a merge call only.

Every other decision, consequence, and acceptance check stays in force.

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

1. **Each finding has a stable runtime id.** The runtime numbers flattened reviewer findings from zero for one reviewer result generation. Prompts send each finding as JSON with its id, reviewer, title, body, and evidence. When recovery discards reviewer results, the runtime clears stored source ids from pending, created, and issue entries. A later result generation then cannot collide with an old source id.
2. **Phase one returns id-to-issue matches only.** Match calls pair finding groups with issue groups. Each call sends issues as compact `#<n> [OPEN] <title>` or `#<n> [CLOSED] <title>` rows and unindented finding JSON. A call returns only `{"matches":[{"id":3,"existingIssue":12}]}`. The runtime rejects an id outside its finding group, an issue number outside its issue group, or a doubled id in one reply. A finding that any call matches links that issue, and the lowest issue number wins a conflict across calls.
3. **Phase 2a matches unmatched findings to linked issues.** The runtime sends phase-one unmatched findings and phase-one linked issues to phase-2a. Each linked issue goes as a compact row with its matched finding titles. Its matched titles split at single-title granularity across rows with the same number. Phase 2a uses the match format with doubled-id rejection and validates against its finding group and linked-row group. A finding linked by phase 2a creates no issue, and the lowest number wins across calls.
4. **Phase 2b merges only findings still unmatched.** Merge calls send only findings unmatched after phase 1 and phase 2a, with no linked rows. A reply holds `{"findings":[{"sources":[1,2],"title":"...","body":"...","evidence":"..."}]}`. The runtime validates that every unmatched id appears in exactly one merged finding. A dropped, doubled, or unknown source id pauses the run before any creation. Two distinct findings that share a title both survive.
5. **Consolidation prompts share a 64,000-byte bound.** Each prompt stays within 64,000 UTF-8 bytes, and the planner groups findings so each group fits alone and beside the smallest atomic row. For each finding group, it packs row groups into the bytes left beside that group, and every group meets every row and matched title. Phase-one issue rows stay atomic, and linked rows split at single-title granularity. Clipping is per call: a finding stays whole in every call whose rows leave room for its full text. A call clips that finding only when its row alone leaves too little room.
6. **The merge bound has a known limit.** When unmatched findings pass the bound, the runtime splits them into merge groups. Duplicates in different merge groups are not merged. This known limit keeps the existing duplicate contract within each group. Phase 2b has no issue rows, so it clips a single finding when it alone passes the bound.
7. **The runtime restores clipped reviewer text.** Stored reviewer findings stay unclipped. A created issue with one clipped source uses the original stored body and evidence. A multi-source merged finding appends only the original text of each clipped source to its body.
8. **The focus has a consolidation limit.** Consolidation prompts clip the focus to its escaped rendered form of 8,000 UTF-8 bytes with a marker. The audit reviewer prompt keeps the full focus. Argument validation stays unchanged. A valid 66,000-byte focus file with an empty issue list consolidates.
9. **The audit reviewer prompt carries the safety rules only.** It carries the read-only, scratch, sandbox, test-slot, secret-file, process, probe-copy, and unnamed-host rules. It carries no closing-block rule and no PR-review rule. It reuses the existing rule helpers.
10. **Resume state and writes stay compatible.** A stored audit state from earlier code still resumes. A recorded entry without source ids matches fresh findings by title. An entry with source ids matches by id. The runtime writes state only when a stored value changes.
11. **Phase 2b keeps the origin consolidation reply guards.** A reply holds at most 100 findings through the existing MAX_FINDINGS constant. Every entry needs object shape, non-empty trimmed title and body, and a title at most 256 characters. A non-null existingIssue must be a positive integer in the issue snapshot. That value links the named snapshot issue and creates no issue. Any other non-null value pauses the run before any creation.

## Consequences

- Each consolidation prompt holds at most 64,000 UTF-8 bytes.
- Every finding meets every issue group in phase one.
- A cross-group match links one existing issue and creates no duplicate.
- A phase-2a linked match links a phase-one matched issue and creates no duplicate.
- A doubled id in one match reply pauses the run before creation.
- A dropped, doubled, or unknown source id pauses before creation.
- Recovery clears stale source ids and matches sourceless recorded entries by title.
- A created issue keeps the full reviewer text of each clipped source.
- A large unmatched finding set splits merge groups and can miss cross-group duplicates.
- Linked rows split matched titles at single-title granularity for each finding group.
- Each call clips independently, so a long row does not clip another call.
- Phase 2b keeps the 100-finding cap, title, body, and snapshot existingIssue guards.
- Phase 2b clips a single finding when it alone passes the bound.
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
