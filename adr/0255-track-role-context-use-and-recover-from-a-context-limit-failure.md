# 0255. Track role context use and recover from a context-limit failure

## Status

accepted

Partially supersedes [ADR 0008: Keep the turn history in the state file](0008-state-file-turn-history.md), decision 1. A failed turn entry now carries `errorKind: "context-limit"` when the adapter classifies the failure.

Partially supersedes [ADR 0027: Save the session id of an in-tree transcript outside the work tree](0027-save-the-session-id-of-an-in-tree-transcript-outside-the-work-tree.md), decision 4. The one-rerun rule covers a context-limit failure as a second rerun case. The missing-session rerun rule stays in force.

## Date

2026-12-15

## Context

The step budget counts dispatches and does not bound the history of a resumed session. Adapters put usage on `state.usage`, and the runtime reads none of its growth across turns. A context-limit failure also looks like an ordinary child error, so a parent loses the role conversation with no recovery path.

The CLIs report token use in different ways. Codex and Copilot report cumulative values per thread or session. Claude, OpenCode, and Antigravity report per-turn counts. Claude Code, Copilot, and Antigravity expose no public source or doc that names a context-limit error text.

## Decision

1. **Prompt size.** Every `invocation` event and turn log line records `promptBytes`, the UTF-8 byte length of the rendered prompt. The field covers every role, the headless orchestrator included.
2. **Current context use.** `contextTokens` records current context use only when the CLI exposes per-turn counts for the current context. Claude sums `input_tokens`, `cache_read_input_tokens`, and `cache_creation_input_tokens`. OpenCode uses the last `step_finish` step input and cache values. Antigravity sums `input_tokens` and `cache_read_tokens`.
   - Codex records null, because its `turn.completed.usage` is cumulative for the thread. Copilot records null, because its result usage is cumulative and exposes no token counts. An adapter with no count records null.
   - The docs in [usage.md](../docs/reference/usage.md) state the per-adapter fields.
3. **Context-limit error kind.** A classified failure sets `errorKind: "context-limit"` on the error and turn record. The marker follows `flagMissingSession` and the `refusal: "provider-safety"` marker in `src/agents/shared.mjs`.
   - **Codex.** Source: `openai/codex` version `0.178.0-alpha.5`, `codex-rs/codex-api/src/error.rs`. `ApiError::ContextWindowExceeded` displays `context window exceeded`. `parse_terminal_provider_error` maps provider code `context_length_exceeded` to it. The fixture text `Your input exceeds the context window of this model.` appears in `codex-rs/codex-api/src/sse/responses.rs`.
   - **OpenCode.** Source: `anomalyco/opencode` version `0.0.0-dev-1450`, `packages/ai/src/provider-error.ts`. `isContextOverflowMessage` lists the overflow message patterns. The adapter uses those cited patterns and excludes throttles.
   - **Unclassified adapters.** Claude Code 2.1.347, Copilot CLI 1.0.126-4, and agy 1.5.31 stay unclassified. No public CLI source or doc names a context-limit error text for them.
4. **Worker and reviewer recovery.** A context-limit failure of a worker or reviewer turn clears that role session. The runtime reruns the turn once in a fresh session. The rerun charges no second step, as the missing-session rerun does.
   - The rerun gets the init task and one structured checkpoint. The checkpoint holds the role's last parsed Conclusion, Blockers, and Deferred. It also holds `stepsUsed`, `maxSteps`, and the work tree head and clean state read right before the rerun.
   - A second context-limit failure on the rerun fails the turn. The recovery never loops.
5. **Headless orchestrator recovery.** A headless orchestrator context-limit failure starts a fresh orchestrator conversation through the replaced-conversation path in `src/runtime.mjs`. It gets the same checkpoint, built from the latest child results. A second context-limit failure fails the run.
6. **Configured bound.** The optional init flag `--session-prompt-bytes <n>` is accepted by `role` init and the headless command. The value is a positive integer, and the default is off.
   - The bound covers a role session's summed `promptBytes`. Before a turn raises the sum above n, the runtime starts a fresh session with the init task and a checkpoint. A fresh session resets the sum.
   - The sum lives in the role state and the transcript role record as `sessionPromptBytes`. It survives a separation of `role dispatch` processes and `--continue-from`.
   - `--continue-from` keeps the stored option and refuses another value. A state update runs only when a stored value changes.
7. **Turn history.** The role turn record keeps the fixed shape of ADR 0008 and adds `errorKind` on a failed context-limit turn.

## Consequences

- Every invocation exposes prompt size, so a parent can audit growth per role and per session.
- A context-limit failure of a worker, reviewer, or orchestrator has one recovery attempt with enough state to continue the task.
- Codex and Copilot report null context tokens. Claude Code, Copilot, and Antigravity report no context-limit error kind.
- The role state and the transcript role record gain `sessionPromptBytes` and `lastReport`. A state or transcript from before this change reads those fields as absent.
- A run with `--session-prompt-bytes` starts fresh sessions more often than its step budget alone requires. The step budget stays unchanged.
- The live context-limit behavior of each CLI is still unverified. Issue #710 tracks that live check.

## Alternatives

1. **Read context growth from usage alone.** Rejected, because Codex and Copilot report cumulative totals and Claude Code reports no error text in public docs.
2. **Retry a context-limit failure in the same session with a shorter prompt.** Rejected, because the stored history still fills the context window.
3. **Trim the session history in the runtime.** Rejected, because the runtime owns no transcript model per CLI.
4. **Count every retry against the step budget.** Rejected, because the failed call ran no completed turn and the single rerun is bounded.

## Authors

Andro Marces

## Links

- [Issue #2340: Track context use per role and recover from a context-limit failure](https://github.com/andromarces/agent-loops/issues/2340)
- [ADR 0008: Keep the turn history in the state file](0008-state-file-turn-history.md)
- [ADR 0027: Save the session id of an in-tree transcript outside the work tree](0027-save-the-session-id-of-an-in-tree-transcript-outside-the-work-tree.md)
- Implementation: `src/child-turn.mjs`, `src/runtime.mjs`, `src/role/dispatch.mjs`, `src/lib/checkpoint.mjs`, and the adapters in `src/agents/`.
- Tests: `tests/child-turn.context-limit.test.mjs`, `tests/runtime.context-limit.test.mjs`, and `tests/role/dispatch.context-limit.test.mjs`.
- [ADR Index](README.md)
