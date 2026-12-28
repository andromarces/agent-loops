# 0383. Refresh the rules and init task after a CLI compacts a role conversation

## Status

accepted

Partially supersedes [ADR 0256](0256-send-a-delta-on-resumed-worker-and-reviewer-turns.md) in four parts.
The replaced parts are decision 1's turn list, decision 5's pending full-rules clear rule, and decision 6's once-per-conversation init task rule.
The fourth replaced part is the Consequence that the runtime sees no compaction.

Partially supersedes [ADR 0325](0325-give-a-replaced-headless-conversation-the-latest-worker-report.md) in one part.
The replaced part is decision 5's sentence that a continuation restores only the replaced mark for the orchestrator.
The continuation also restores `compactedInstructionsPending` for the orchestrator.

Partially supersedes [ADR 0027](0027-save-the-session-id-of-an-in-tree-transcript-outside-the-work-tree.md) in one part.
The replaced part is decision 7's list of session record fields, as far as it leaves out `compactedInstructionsPending`.

## Date

2026-12-28

## Context

A CLI can compact a session in the middle of a run and keep the same session id.
The summary can drop the first-turn rules and the init task.
The runtime detected only a replaced conversation and a missing session ([ADR 0256](0256-send-a-delta-on-resumed-worker-and-reviewer-turns.md)).
Saved December 2026 batches showed 15 Claude worker compactions and 4 Claude orchestrator compactions.
The issue records the session counts and the probes that found a signal per CLI.

## Decision

1. **Expose one compaction signal per turn.** An adapter sets `conversationCompacted` when it detects compaction of its turn.
   `invoke` reads and clears the signal, then records `conversationCompacted: true` on the `invocation` event.
   No caller parses CLI output for a compaction.
2. **Refill worker and reviewer turns.** A detected compaction sets `pendingFullRules` and clears the init task mark for that conversation.
   The role keeps its session id and sets no replacement mark.
   It starts no preamble-only turn, no task-only turn, and no rerun, and it voids no verdict.
   A later successful full turn with no detected compaction clears the mark and sends a delta after that.
3. **Let compaction win in one turn.** A detected compaction wins over the success clear, the saved-prompt clear, and task delivery of the same call.
   A detected compaction in a failed, timed-out, or canceled turn counts.
   A detected compaction inside a turn that carried the full rules sets them pending again.
4. **Drop the mark with the conversation.** A mark of a conversation that the runtime drops does not reach the new conversation.
   Dropped conversations include a context-limit rerun, a missing session, a byte bound, a model or CLI change, and a replaced conversation.
   When [ADR 0343](0343-keep-the-session-when-the-bound-started-call-sends-no-prompt.md) restores the earlier session fields, the mark comes back with them.
5. **Refresh the headless orchestrator.** The orchestrator state keeps a persistent `compactedInstructionsPending` mark, distinct from `conversationReplaced`.
   The next delivered prompt of any kind, while the mark is pending, carries the instructions, `The conversation was compacted.`, and the prompt.
   That text names no lost earlier turns, and it covers a child result, finish refusal, plan-mode retry, and repair turn.
   The mark clears only when that text was delivered with no new detected compaction, and normal prompts resume.
   A continuation whose first prompt already holds the instructions adds no second copy, and replacement wins when both marks exist.
6. **Persist the marks with validation.** The marks survive a separate `role dispatch` process, the transcript, and `--continue-from`.
   The session record carries `compactedInstructionsPending` where it applies.
   A new persisted field validates as a boolean, and a record from an earlier version reads as no compaction.
   No state write exists beyond the writes that already occur.
7. **Detect compaction per CLI and state each gap in [usage](../docs/reference/usage.md).** Claude Code counts a role session `compact_boundary` event, excluding another session, a parent tool use, and a sidechain.
   It reads the saved session file after any failed call with empty stdout and a held session id.
   Codex reads the exact thread rollout line by line for a `compacted` record of this turn, following no symlink.
   A Codex rollout read failure after CLI start gives no compaction and one warning per run, and Copilot, Antigravity, and Muse report no signal.
   OpenCode reads a `compaction` message from the turn's session export, except after failure, spent budget, startup refusal, failed export, or a bad stream message id.
8. **Store no session content in the runtime, logs, tests, or pull request.** The runtime, its logs, test fixtures, and pull request hold no session content.
   The kept probe stdout files hold output from synthetic prompts.

## Consequences

- A worker or reviewer conversation with a detected compaction gets the full rules and init task on its next turn.
- A successful refill without another detected compaction allows the next delta.
- A retained headless session receives a compaction notice with its instructions and task. An ordinary pending prompt also receives directions for answering it.
- A compaction keeps the session, so edits and review history stay.
- Copilot, Antigravity, and Muse schedule no compaction refill, so their next turns send a delta.

## Alternatives

1. **Start a fresh session after a compaction.** Not taken. It drops the conversation history and repeats work.
2. **Send the full rules on every turn.** Not taken. It repeats rules that the conversation still holds.
3. **Parse CLI output in each caller.** Not taken. One adapter signal and one invocation field serve every caller.
4. **Treat a compaction as a replaced conversation.** Not taken. It adds a preamble or task-only turn and voids a verdict.

## Authors

Andro Marces

## Links

- [Issue #2716](https://github.com/andromarces/agent-loops/issues/2716)
- [Pull request #2732: Refresh rules and task after a CLI compacts a role conversation](https://github.com/andromarces/agent-loops/pull/2732)
- [ADR 0027](0027-save-the-session-id-of-an-in-tree-transcript-outside-the-work-tree.md)
- [ADR 0256](0256-send-a-delta-on-resumed-worker-and-reviewer-turns.md)
- [ADR 0325](0325-give-a-replaced-headless-conversation-the-latest-worker-report.md)
- Code: `src/agents/claude.mjs`, `src/agents/codex.mjs`, `src/agents/opencode.mjs`, `src/agents/compaction.mjs`, `src/child-turn.mjs`, and `src/runtime.mjs`
- Tests: `tests/compaction.test.mjs`, `tests/role/dispatch.compaction.test.mjs`, and the adapter tests
- [ADR Index](README.md)
