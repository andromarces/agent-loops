# 0255. Track role context use and recover from a context-limit failure

## Status

partially-superseded

Partially supersedes [ADR 0008: Keep the turn history in the state file](0008-state-file-turn-history.md), decision 1. A failed turn entry now carries `errorKind: "context-limit"` when the adapter classifies the failure.

Partially supersedes [ADR 0027: Save the session id of an in-tree transcript outside the work tree](0027-save-the-session-id-of-an-in-tree-transcript-outside-the-work-tree.md), decision 4. The one-rerun rule gains a context-limit case. The missing-session rerun rule stays in force.

Partially superseded by [ADR 0322: Give a quota stop its own envelope field and parent rule](0322-give-a-quota-stop-its-own-envelope-field.md). The replaced part is decision 3's OpenCode context-limit classification, for a terminal `provider.quota` event. Every other error type, the recovery rules, and every other decision, consequence, and alternative stay in force.

Partially superseded by [ADR 0325: Give a replaced headless conversation the latest worker report](0325-give-a-replaced-headless-conversation-the-latest-worker-report.md). The replaced part is decision 8's two sentences about orchestrator replacement sums, as far as they contradict this rule: after a call that lands in another conversation, the sum holds the prompt of that call, and each further call in that conversation adds its prompt. The rest of those sentences, the rest of decision 8, and every other decision, consequence, and alternative, stay in force.

Partially superseded by [ADR 0343](0343-keep-the-session-when-the-bound-started-call-sends-no-prompt.md) in part: decision 6's fresh session and sum reset, decision 8's zero for a call with no session id, and decision 8's rule that every session set goes through the helper or `clearRoleSession`, each only for a byte-bound fresh call that reaches no adapter. The rest of decisions 6 and 8 and every other decision stay in force.

Partially superseded by [ADR 0355](0355-keep-the-init-task-and-prompt-bytes-correct-after-an-interrupted-turn.md) in part: decision 6's list of the places that hold the sum, as far as it names only the role state and the transcript role record. The session record can hold it too. The rest of decision 6 and every other decision stay in force.

Partially superseded by [ADR 0391: Limit the size of each input that enters a prompt or an envelope](0391-limit-inputs-that-enter-a-prompt-or-envelope.md). The checkpoint report is capped at 16,384 bytes. A report that still exceeds 16,384 bytes after redaction carries an excerpt, and a context-limit retry omits it when the pending prompt holds that report. Every other rule stays in force.

## Date

2026-12-15

## Context

The step budget counts dispatches and does not bound the history of a resumed session. Adapters put usage on `state.usage`, and the runtime reads none of its growth across turns. A context-limit failure also looks like an ordinary child error, so a parent loses the role conversation with no recovery path.

The CLIs report token use in different ways. Codex and Copilot report cumulative values per thread or session. Claude and OpenCode expose per-request counts, and Antigravity reports aggregate turn usage. Claude Code, Copilot, and Antigravity expose no public source or doc that names a context-limit error text.

## Decision

1. **Prompt size.** Every `invocation` event and turn log line records `promptBytes`, the UTF-8 byte length of the rendered prompt. The field covers every role, the headless orchestrator included.
2. **Current context use.** `contextTokens` records current context use only from one request. Claude sums `input_tokens`, `cache_read_input_tokens`, and `cache_creation_input_tokens` from the final assistant message. OpenCode uses the final `step_finish` step input and cache values.
   - Codex records null, because its `turn.completed.usage` is cumulative for the thread. Copilot records null, because its result usage is cumulative and exposes no token counts. Antigravity records null, because its result usage aggregates the turn. An adapter with no per-request count records null.
   - The docs in [usage.md](../docs/reference/usage.md) state the per-adapter fields.
3. **Context-limit error kind.** A classified failure sets `errorKind: "context-limit"` on the error and turn record. The marker follows `flagMissingSession` and the `refusal: "provider-safety"` marker in `src/agents/shared.mjs`.
   - **Codex.** Source: [`codex-rs/codex-api/src/error.rs`](https://github.com/openai/codex/blob/71f031f487eb23aad3c5858e6cdb37a8bd705d3e/codex-rs/codex-api/src/error.rs). `ApiError::ContextWindowExceeded` displays `context window exceeded`. `parse_terminal_provider_error` maps provider code `context_length_exceeded` to it. The fixture text `Your input exceeds the context window of this model.` appears in [`codex-rs/codex-api/src/sse/responses.rs`](https://github.com/openai/codex/blob/71f031f487eb23aad3c5858e6cdb37a8bd705d3e/codex-rs/codex-api/src/sse/responses.rs).
   - **OpenCode.** Source: [`packages/ai/src/provider-error.ts`](https://github.com/anomalyco/opencode/blob/933a2e313f92eb607d6c8bc4b294f20fe7b91a0f/packages/ai/src/provider-error.ts). The adapter mirrors the pinned branch order and status rules. A media or payload-too-large reply stops before context overflow, and a bare 413 is payload-too-large. The overflow list includes DeepInfra and every other pinned pattern. An empty 400 or 413 reply with no body is context overflow. The adapter never marks a 429 or rate-limit response.
   - **Pinned parity.** The test file `tests/agents/opencode.errors.test.mjs` carries all 171 pinned `classifyProviderFailure` raw inputs and all 25 direct `isContextOverflowMessage` inputs. Three 429 cases omit the upstream `retryAfterMs` field, which the adapter does not read. A mechanical diff reports 0 missing and 0 extra on each side.
   - The remaining exclusions are named by group. The `providerErrorMessage` layout assertions that do not call `classifyProviderFailure`, and the `AIError reason` tests that construct errors directly, stay outside the parity claim.
   - A live stream that omits response body, data, or header evidence stays unclassified, and issue #710 tracks that live gap.
   - **Unclassified adapters.** Claude Code 2.1.347, Copilot CLI 1.0.126-4, and agy 1.5.31 stay unclassified. No public CLI source or doc names a context-limit error text for them.
4. **Worker and reviewer recovery.** A context-limit failure of a worker or reviewer turn clears that role session. The runtime reruns the turn once in a fresh session. The rerun charges no second step, as the missing-session rerun does.
   - A reviewer turn compares the work tree after the failed attempt and before the rerun. A change there halts the run with the existing mutation error, and no rerun starts.
   - The rerun gets the init task and one structured checkpoint. The checkpoint names its trigger and holds the role's last parsed Conclusion, Blockers, and Deferred. It also holds `stepsUsed`, `maxSteps`, and the work tree head and clean state read right before the rerun. The checkpoint report text passes through `redactAndClean`.
   - The turn has one rerun, as ADR 0016 requires. A missing-session rerun followed by a context-limit error fails the turn with `errorKind: "context-limit"` and starts no third invocation.
   - A canceled rerun that reported a new session id keeps `conversationReplaced`, so the next worker turn sends the preamble again.
5. **Headless orchestrator recovery.** A headless orchestrator context-limit failure starts a fresh orchestrator conversation through the replaced-conversation path in `src/runtime.mjs`. It gets a checkpoint seeded from the latest child report, including one restored by `--continue-from`. A second context-limit failure fails the run.
6. **Configured bound.** The optional init flag `--session-prompt-bytes <n>` is accepted by `role` init and the headless command. The value is a positive integer, and the default is off.
   - The bound covers a role session's summed `promptBytes`. Before a turn raises the sum above n, the runtime starts a fresh session with the init task and a checkpoint. A fresh session resets the sum. _[ADR 0343](0343-keep-the-session-when-the-bound-started-call-sends-no-prompt.md) keeps the earlier session and sum when the fresh call of the bound reaches no adapter._
   - The sum lives in the role state and the transcript role record as `sessionPromptBytes`. It survives a separation of `role dispatch` processes and `--continue-from`. _As far as this sentence leaves out the session record, it is superseded by [ADR 0355](0355-keep-the-init-task-and-prompt-bytes-correct-after-an-interrupted-turn.md)._
   - The sum resets to zero when a role session is cleared or replaced. This covers a replaced conversation, a model or CLI change, a provider-safety switch, and a fresh-session rerun.
   - `--continue-from` keeps the stored option and refuses another value. A state update runs only when a stored value changes.
7. **Turn history.** The role turn record keeps the fixed shape of ADR 0008 and adds `errorKind` on a failed context-limit turn.
8. **Session prompt-byte accounting.** One helper, `settleSessionPromptBytes`, keeps the sum for the session that the next call resumes. A call that ends with no session id stores zero, a launch failure included. A replacement replaces the old sum with the prompts that ran in the new session, whichever call replaced it. A canceled call that returned a replacement id settles the new bytes before the cancel exit.
   - A first-call orchestrator replacement stores the bytes of its own prompt. A later replacement stores that prompt plus any replacement rerun prompt. _[ADR 0325](0325-give-a-replaced-headless-conversation-the-latest-worker-report.md) supersedes both sentences as far as they contradict this rule: after a call that lands in another conversation, the sum holds the prompt of that call, and each further call in that conversation adds its prompt._
   - Every session set, clear, or replacement in `src/child-turn.mjs`, `src/runtime.mjs`, and `src/role/` goes through the helper or `clearRoleSession`. _[ADR 0343](0343-keep-the-session-when-the-bound-started-call-sends-no-prompt.md) restores the earlier session without the helper, and without a zero sum, when the fresh call of the bound reaches no adapter._
   - A continuation restores the latest child report from the older transcript events. A different transcript stores the latest report and its time for each role. A later continuation then selects the true latest report.
   - A result event without a time uses its order. A timestamp tie compares event order after the time. The restored role records carry that order for a later continuation.
   - The checkpoint applies `redactAndClean` to report text. No path shortening exists in the role envelope, so an ordinary absolute path stays unchanged.

## Consequences

- Every invocation exposes prompt size, so a parent can audit growth per role and per session.
- A context-limit failure of a worker, reviewer, or orchestrator has one recovery attempt with enough state to continue the task.
- Codex, Copilot, and Antigravity report null context tokens. Claude Code, Copilot, and Antigravity report no context-limit error kind.
- The role state and the transcript role record gain `sessionPromptBytes` and `lastReport`. A state or transcript without these fields reads them as absent. _As far as this sentence leaves out the session record, it is superseded by [ADR 0355](0355-keep-the-init-task-and-prompt-bytes-correct-after-an-interrupted-turn.md)._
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
- [Pull request #2343](https://github.com/andromarces/agent-loops/pull/2343)
- [ADR 0008: Keep the turn history in the state file](0008-state-file-turn-history.md)
- [ADR 0027: Save the session id of an in-tree transcript outside the work tree](0027-save-the-session-id-of-an-in-tree-transcript-outside-the-work-tree.md)
- Implementation: `src/child-turn.mjs`, `src/runtime.mjs`, `src/role/dispatch.mjs`, `src/lib/checkpoint.mjs`, and the adapters in `src/agents/`.
- Tests: `tests/child-turn.context-limit.test.mjs`, `tests/runtime.context-limit.test.mjs`, and `tests/role/dispatch.context-limit.test.mjs`.
- [ADR 0325](0325-give-a-replaced-headless-conversation-the-latest-worker-report.md)
- [ADR Index](README.md)
