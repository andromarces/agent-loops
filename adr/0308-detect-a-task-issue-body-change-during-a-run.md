# 0308. Detect an owner edit of the task issue during a run

## Status

accepted

## Date

2026-12-22

## Context

A run reads the task issue once at init and then decides from that text. The owner can edit the issue while the run is active, and the parent keeps deciding from the old text. A worker body edit can then replace the owner's new text, because the body-lock rules cover writers on one machine but not a person, who takes no lock.

The task issue is the first GitHub issue that the init task names, as `#<digits>` or as a GitHub issue URL. The worker body-edit gate already recognizes those two forms.

## Decision

1. **One shared reference helper.** `taskIssueRef` in `src/lib/task-issue.mjs` resolves the first issue of the task text. The worker body-edit gate uses it through `bodyEditRulesNeeded`, and its result is unchanged. A task with no issue, and a reference that resolves to a pull request, record nothing.
2. **One bounded read.** `readTaskIssueBody` runs one read-only `gh issue view <n> --json body,url`. It drops `GH_REPO`, so a bare number resolves the work tree repository, and an issue URL pins its repository. It hashes the body with SHA-256 and returns `{number, repo, bodySha256}`. A failed or timed-out read warns in the redacted style of `readWorkTreePr` in `src/lib/work-tree-pr.mjs`. A cancel is silent. Either way it changes nothing in the run and gives no field.
3. **Compare points and one report per edit.** The body hash is read before each child turn and after each worker turn. `createTaskIssueTracker` keeps the last recorded hash. The first successful read becomes the baseline and reports nothing. A read whose hash differs reports one change and records the new hash. The envelope field is `taskIssueChanged: {number, repo, when}`, never body text. `when` is `before-turn` when a read before the turn found the change and no turn of this run made it, `in-turn` when the change was read after a worker turn, and `both` when both reads found one.
4. **The change reaches the child of the same turn.** When a read before a turn finds a change, the runtime adds one short line to that child prompt: the issue body changed and the child reads the live issue again before it acts. The line renders only on that turn.
5. **Persistence.** An interactive run keeps `{number, repo, bodySha256}` in its state file as `taskIssue`. A state file without it keeps working and records no baseline. A headless run keeps the same values in the run, and its result prompt carries the field rule only when the field is present, like the other conditional field rules. A continued headless run takes a new baseline at its start.
6. **Parent rule.** Before the next decision on scope and before the reviewer turn, the parent gets the current requirements from the live issue. The interactive parent reads the issue body, which is a status read. The headless parent cannot read it, so it dispatches the next child to read the live body and report the changed requirement. The rule keys on the envelope field only.
7. **Worker edit protection.** Before a non-append edit of the issue that the task addresses, the worker compares a fresh read with the issue text that it worked from. When lines that its edit does not own differ, it writes nothing and reports the difference in `blockers`. The rule renders with the existing body-edit rules on every path that renders them, the no-lock branch included. The append form and edits of other shared issues keep their present rules.
8. **No new input.** There is no new flag and no config value.

## Consequences

- The parent sees one owner edit once, before its next scope decision or reviewer turn.
- A worker edit no longer replaces owner text silently.
- The state file of an interactive run grows by three short values.
- The read costs one bounded `gh` call per compare point.

## Limits

- Only the first issue of the task is tracked.
- A read failure is silent apart from its warning, and the absent field proves nothing.
- An in-turn change has no known author: the worker's own edit, the owner, and another process look the same.
- A continued headless run starts a new baseline, so an edit made before the continuation is not reported.

## Alternatives

1. **Prompt-only rule, with no runtime read.** Not taken. Neither parent can compare a body it never re-reads without the runtime's hash, and a worker cannot know that the owner edited the issue. The runtime read and the envelope field are what make the rule enforceable.

## Authors

Andro Marces

## Links

- [Issue #2485](https://github.com/andromarces/agent-loops/issues/2485)
- [Pull request #2497](https://github.com/andromarces/agent-loops/pull/2497)
- Implementation:
  - Source: `taskIssueRef`, `readTaskIssueBody`, and `createTaskIssueTracker` in `src/lib/task-issue.mjs`
  - Source: `dispatch` in `src/role/dispatch.mjs`
  - Source: `runLoop` in `src/runtime.mjs`
  - Source: `resultPrompt` in `src/prompts/orchestrator.mjs`
  - Source: `bodyEditRulesNeeded` in `src/prompts/worker.mjs`
  - Reference: `docs/orchestrator/runtime-advisory-fields.md`
- [ADR Index](README.md)
