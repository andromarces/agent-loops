# 0308. Detect an owner edit of the task issue during a run

## Status

partially-superseded

Partially superseded by [ADR 0390](0390-limit-what-the-headless-orchestrator-reads-itself.md). The replaced part is decision 9's headless-parent rule that the parent cannot read the live issue body and dispatches a child. A headless CLI whose read-only turn keeps shell network reads the issue itself. Every other decision stays in force.

## Superseded by

[ADR 0390: Limit what the headless orchestrator reads itself](0390-limit-what-the-headless-orchestrator-reads-itself.md) partially supersedes this ADR in part. The replaced part is decision 9's headless-parent rule. Every other decision, consequence, limit, and alternative stays in force.

## Date

2026-12-22

## Context

A run reads the task issue once and then decides from that text. The owner can edit the issue while the run is active, and the parent keeps deciding from the old text. A worker body edit can then replace the owner's new text, because the body-lock rules cover writers on one machine but not a person, who takes no lock.

The worker body-edit gate already recognizes a `#<digits>` reference and a GitHub issue URL. The task can name more than one issue, and a pull request shares the same URL shape under a different path.

ADR 0260 and ADR 0270 own the body-edit gate and the resumed rule. No part of either is superseded: the one conflicting sentence, ADR 0260 decision 4's resumed-delta rule, is already superseded by ADR 0270.

## Decision

1. **One source for the two patterns.** `bodyEditRulesNeeded` and its `ISSUE_HASH` and `ISSUE_URL` patterns stay as the worker gate states them. The tracker imports those two pattern sources, so the gate cannot change with the tracker.
2. **Reference order.** The tracker returns both reference forms in text order, without duplicates. At a baseline it tries at most the first three in that order and tracks the first one that is an issue. A pull request is skipped. When none is an issue, or a read fails, nothing is tracked at that point, and a later turn can take the baseline.
3. **Identity from the reply.** For a baseline, a pinned, and a later read, the host, owner, repository, and number come from the `url` field of the reply. A URL reference is read with `--repo github.com/<owner>/<repo>`, so `GH_HOST` cannot redirect it. A bare reference is read in the work tree repository, with `GH_REPO` dropped. A later read whose identity differs from the stored one is a moved issue: its identity is stored at the settlement, and a change is reported only when the body hash differs. A URL that is not an issue URL with those parts is a failed read.
4. **One bounded read.** `readTaskIssue` runs one read-only `gh issue view <n> --json body,url` per candidate or tracked issue. It hashes the body with SHA-256. A failed or timed-out read warns once in the redacted style of `readWorkTreePr` in `src/lib/work-tree-pr.mjs`. A cancel is silent. Either way it changes nothing in the run and gives no field.
5. **Field only.** `taskIssueChanged` is `{number, repo}` and never holds body text. It means only that the body differs from the last recorded body. Anyone can have made the edit, this run's worker included.
6. **Settlement.** The stored hash moves only with the delivery of the report. An interactive run advances it in the same state write that settles the turn with its envelope in `lastResult`, and that write holds the same `taskIssueChanged` value that the envelope prints. It never advances before the child starts. A canceled turn that carries no field keeps the old hash. When no hash was stored yet, the first successful read is the baseline and is saved even on a canceled turn, because it loses no change. A dispatcher that dies after that write but before stdout has the new hash; one that dies before the write leaves the old hash, and the next dispatch, `--resume-interrupted` included, detects the change again. A headless run keeps the change pending until a result event and a result prompt carried it.
7. **Compare points and order.** The body is read before each child turn and after each worker turn. In a headless run the pre-turn read runs before the step is charged, so a cancel there starts no child and uses no step. The post-worker read runs before the result event, so the event, the result prompt, and the field agree. A cancel during that read writes the plain result event and ends the run canceled, with no further orchestrator turn. A cancel after the event, in the later pull request lookup, keeps the event's field, but the run ends canceled before its parent sees a result prompt. In an interactive run the post-turn reads run together, for an ok and a thrown turn alike, and also when the turn carries no work tree evidence. The newest successful read becomes the stored hash at the settlement.
8. **Child line.** The child prompt says that the issue body changed only on a turn whose read before it found the change. A change found after a worker turn reaches the parent through the field, and the parent rule covers the next child.
9. **Parent rule.** Before the next decision on scope and before the reviewer turn, the parent gets the current requirements from the live issue. The interactive parent reads the issue body, which is a status read. The headless parent cannot read it, so it dispatches the next child to read the live body and report the changed requirement. The rule keys on the envelope field only.
10. **Worker edit protection.** Before a non-append edit of the issue that the task addresses, the worker compares a fresh read with the issue text that it worked from. When lines that its edit does not own differ, it writes nothing and reports the difference in `blockers`. The rule renders with the existing body-edit rules on every path that renders them, the no-lock branch included. The append form and edits of other shared issues keep their present rules.
11. **No new input.** There is no new flag and no config value.

## Consequences

- The parent sees one owner edit once, before its next scope decision or reviewer turn.
- A worker edit no longer replaces owner text silently.
- The interactive state file grows by three short values.
- The read costs one bounded `gh` call per compare point.
- The stored hash always describes a body that a delivered report covered.

## Limits

- Only the first three references are tried at a baseline, and only the first issue among them is tracked.
- A read failure is silent apart from its warning, and the absent field proves nothing.
- Anyone can have made an edit, and the runtime cannot attribute it.
- A headless run that ends on a cancel or a fatal error can end before its parent sees a change; the transcript event can hold it.
- A continued headless run takes a new baseline at its start, so an edit made before the continuation is not reported.

## Alternatives

1. **Prompt-only rule, with no runtime read.** Not taken. Neither parent can compare a body it never re-reads without the runtime's hash, and a worker cannot know that the owner edited the issue. The runtime read and the envelope field are what make the rule enforceable.

## Authors

Andro Marces

## Links

- [Issue #2485](https://github.com/andromarces/agent-loops/issues/2485)
- [Pull request #2497](https://github.com/andromarces/agent-loops/pull/2497)
- [ADR 0260: Deduplicate, move, and gate the worker body-edit rules](0260-deduplicate-move-and-gate-the-worker-body-edit-rules.md)
- [ADR 0270: Send the worker body-edit rules once when the gate opens in a resumed session](0270-send-the-worker-body-edit-rules-once-when-the-gate-opens-in-a-resumed-session.md)
- Implementation:
  - Source: `taskIssueRefs`, `readTaskIssue`, and `createTaskIssueTracker` in `src/lib/task-issue.mjs`
  - Source: `dispatch` in `src/role/dispatch.mjs`
  - Source: `runLoop` in `src/runtime.mjs`
  - Source: `resultPrompt` in `src/prompts/orchestrator.mjs`
  - Source: `bodyEditRulesNeeded` in `src/prompts/worker.mjs`
  - Reference: `docs/orchestrator/runtime-advisory-fields.md`
- [ADR Index](README.md)
