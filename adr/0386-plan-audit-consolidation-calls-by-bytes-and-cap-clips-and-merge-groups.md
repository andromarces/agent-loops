# 0386. Plan audit consolidation calls by bytes and cap clips and merge groups

## Status

accepted

## Supersedes

This ADR partially supersedes [ADR 0261: Bound audit consolidation prompts and trim audit reviewer rules](0261-bound-audit-consolidation-prompts-and-trim-audit-reviewer-rules.md). These parts are replaced:

- Decision 5's grouping rule, clip size, and clip order.
- Decision 6's count limit of a merge call only.

Decision 6's known limit stays in force: duplicates in different merge groups are not merged. Every other decision, consequence, and acceptance check of ADR 0261 stays in force.

## Date

2026-12-28

## Context

The consolidation planner splits findings when a group leaves no room beside the smallest row or when a packed row group overflows beside it. A large finding group then leaves room for few issue rows per call. Each call becomes a separate model session.

A clipped finding can also leave room for one row per call and need up to 999 calls. The clip took evidence first, so an over-bound evidence text held all the room and the body became empty. A merge call can hold more findings than the reply guard accepts. The reply guard accepts at most 100 findings. A merge call over 100 findings has no valid reply only when duplicates cannot combine it to at most 100 results.

## Decision

1. **Split groups by prompt bytes.** For each candidate finding group, compute the whole plan and, when needed, its two halves by the same rule. Compare them when the whole plan needs more than one call. Use the halves only when their total prompt bytes are strictly fewer. A whole-group plan of one call needs no comparison, because two halves cost more. A group of two or more findings is a candidate only when it fits beside every row, so a group never causes a clip.
2. **Compare plans with arithmetic.** Measure each row's escaped bytes once. Pack rows with a sum plus one byte per newline. Render only the calls of the chosen plan where possible. Keep a final check on each rendered prompt. It throws the error `the consolidation prompt cannot fit within its byte bound` when a prompt passes the bound.
3. **Send a fitting finding whole.** Send a single finding's full text with every row that it fits beside, even when that needs many calls. Rows that its full text does not fit beside go to calls that hold the clipped finding. Pack those rows together in the clipped calls. A finding is clipped only for those rows.
4. **Cap a clipped match or link finding.** The rendered JSON of a clipped finding, escaped, holds at most half of `CONSOLIDATION_PROMPT_BYTE_LIMIT`. Each clipped call fits its finding beside that call's rows. A long row shrinks the clip only in the call that holds that row. The planner throws the error `the consolidation prompt cannot fit within its byte bound` when even an empty finding cannot fit the call's clip cap.
5. **Keep the body first in every clip.** In match, link, and merge calls, the body keeps its full text while it fits. The evidence takes the room that is left. Clip the body only when it does not fit with empty evidence. A nonempty cut prefix gets the truncation marker, and text cut to nothing becomes empty. A cut never splits a surrogate pair.
6. **Cap a merge call at MAX_FINDINGS.** Put at most `MAX_FINDINGS` findings in one merge call. A merge call has no issue rows, so it clips an over-bound single finding to the full bound (ADR 0261 decision 6). Duplicates in different merge groups stay unmerged.
7. **Keep templates, parsers, and validators.** The prompt template text, the reply parsers, and the validators do not change.

## Consequences

- A large finding group can split into halves when the halves use fewer prompt bytes.
- A single finding keeps full text in every call where it fits a row.
- A clipped finding holds at most half the bound in match and link calls. Rows that need the clip pack together beside the half-clipped finding.
- The body stays full while it fits with empty evidence. The evidence takes the remaining room, and the body is clipped only otherwise.
- Every merge call holds at most 100 findings, so a valid reply exists for 200 small findings.
- Duplicates in different merge groups are not merged. This known limit stays.
- A stored audit state from earlier code resumes and consolidates over 100 unmatched findings.
- Every prompt stays within 64,000 bytes.

## Alternatives

1. **Always split every finding group into halves.** Rejected. Some halves repeat row bytes and cost more prompt bytes.
2. **Clip every finding before packing rows.** Rejected. Clipping cuts text that a smaller row group keeps whole.
3. **Set no clip cap in match calls.** Rejected. A clipped finding can then leave room for only one row per call.
4. **Keep chunking merge findings only by the prompt bound.** Rejected. A reply over 100 findings fails the existing reply guard.

## Authors

Andro Marces

## Links

- [Issue #2728: Reduce the calls of audit consolidation and correct its clip and merge limits](https://github.com/andromarces/agent-loops/issues/2728)
- [PR #2730: Reduce audit consolidation calls and correct clip and merge limits](https://github.com/andromarces/agent-loops/pull/2730)
- [Implementation: audit prompts](../src/batch/audit-prompts.mjs)
- [Tests: audit prompts](../tests/batch/audit-prompts.test.mjs)
- [Tests: audit coordination](../tests/batch/audit.test.mjs)
- [ADR 0261: Bound audit consolidation prompts and trim audit reviewer rules](0261-bound-audit-consolidation-prompts-and-trim-audit-reviewer-rules.md)
- [ADR 0109: Coordinate reviewer audits and consolidated issue creation](0109-coordinate-reviewer-audits-and-consolidated-issue-creation.md)
- [ADR Index](README.md)
