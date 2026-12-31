# 0430. Rerun a missing OpenCode session as a first turn

## Status

accepted

Partially supersedes [ADR 0425: Refuse an OpenCode resume whose stored rules allow a denied action](0425-refuse-an-opencode-resume-whose-stored-rules-allow-a-denied-action.md). The replaced part is the bullet of decision 3 that passes a missing session. Its conditions for a missing session stay in force. Every other part stays in force.

Partially supersedes [ADR 0256: Send a delta on resumed worker and reviewer turns](0256-send-a-delta-on-resumed-worker-and-reviewer-turns.md). The replaced part is the missing-session case of decision 1, only for the OpenCode cases of decision 4 below. Every other part that stayed in force before stays in force.

## Date

2026-12-30

## Context

OpenCode reports no failure for a resume of a missing session. It creates a session under the given id and exits with code 0. An ordinary resumed worker or reviewer turn sends a delta. The new session of such a turn lacked the full first-turn rule set. In the worker case of issue #2825, that session also got no init task.

A resumed turn that denies an action already reads the stored rules of the session (ADR 0425 decision 1). That read reports a missing session before the model process starts.

## Decision

1. **A missing session on that read asks for the first-turn rerun.** The adapter throws an error with `sessionMissing` and `promptNotSent` set. It starts no model process. A missing session still needs the reply of ADR 0425 decision 3.
2. **Rerun a child turn as a first turn.** The runtime uses the rerun of [ADR 0027](0027-save-the-session-id-of-an-in-tree-transcript-outside-the-work-tree.md) decision 4. The limit of one rerun and the single step charge stay. The session byte sum holds no byte of the unsent prompt.
3. **Restart the headless orchestrator conversation once.** An orchestrator turn that fails with both marks gets one new conversation with its instructions. A missing session without `promptNotSent` still ends the run.
4. **Accept a known limit where the read cannot help.** The session that OpenCode creates then gets only the prompt that the turn rendered for a resume. On an ordinary resumed worker or reviewer turn, that prompt is the delta. Both cases replace the missing-session case of ADR 0256 decision 1 for OpenCode.
   - A turn that denies no action reads nothing. A default worker turn, with neither `--worker-no-shell` nor `--worker-no-browser`, is such a turn. A read on each such turn adds a process and a new failure path.
   - The same limit applies to a session that is deleted after the read and before the model process starts.

## Consequences

- The rerun gets the full turn timeout, as the rerun of another adapter does.
- The `invocation` event and the log line of the failed resume keep `promptBytes`, the size of the rendered prompt ([ADR 0255](0255-track-role-context-use-and-recover-from-a-context-limit-failure.md) decision 1). No model got that prompt on this path.
- A default OpenCode worker turn can still report `ok` for a new session that lacks the full first-turn rule set.
- A cancel, a timeout, or a signal that ends the read starts no rerun.

### Live observation

The tested commit is 9897f42cd6d3aa795c673437a29376ef6a7232cf, on macOS 27.4 (arm64) with OpenCode `v0.0.0-dev-1625`. A scripted provider on loopback served the model requests. Both turns resumed a worker with `role dispatch --worker-no-shell`, and both ended `ok`.

- Deleted session: the requests of the rerun held the full worker rules and the init task, and no request held the delta.
- Session that exists: the request held the delta, with no full rules and no init task.

A second observation covers decision 3. The tested commit is ca74dd188d2747ae463b7e83ede0d3fa39f8fb99, on Windows 11 build 10.0.26320.10270 with Node `v27.0.0-alpha.0.6.0`, OpenCode `v0.0.0-dev-1640` with `opencode-go/deepseek-v4.1-flash`, and Claude Code `2.1.358` for the reviewer, observed on 2026-12-31 for [PR #2848](https://github.com/andromarces/agent-loops/pull/2848). Each headless review-only run used an OpenCode orchestrator. Of three attempts, one was invalid: the probe missed the reviewer start and deleted nothing. The run as written and the control both deleted the orchestrator session between the first and the second orchestrator turn.

- As written: the run logged the missing session, started one new conversation whose first prompt held the orchestrator instructions, and exited 0.
- Control with the missing-session reply ignored: the run started no new conversation and exited 1 on the failed read of the stored permission rules.

## Alternatives

1. **Read the session before every resumed turn.** Rejected: decision 4 states the cost.
2. **Send the full rule set on every resumed OpenCode turn.** Rejected: it gives up the delta of ADR 0256 on each resumed turn that sends one.
3. **Refuse the turn for a missing session.** Rejected: the Claude and Codex adapters recover from a missing session, and this case can recover too.
4. **Leave the headless orchestrator without a restart.** Rejected: the error of decision 1 would then end a run that can pass without it.

## Links

- [Issue #2825: A resume of a missing OpenCode session gets the delta prompt, not the full rule set](https://github.com/andromarces/agent-loops/issues/2825)
- [PR #2836](https://github.com/andromarces/agent-loops/pull/2836)
- Implementation: `refuseStoredAllow` in [`src/agents/opencode.mjs`](../src/agents/opencode.mjs) and `createOrchestratorAdapter` in [`src/runtime.mjs`](../src/runtime.mjs)
- Tests: [`tests/agents/opencode.session-rules.test.mjs`](../tests/agents/opencode.session-rules.test.mjs), [`tests/role/dispatch.opencode-prompt-bytes.test.mjs`](../tests/role/dispatch.opencode-prompt-bytes.test.mjs), and [`tests/runtime.session-replace.test.mjs`](../tests/runtime.session-replace.test.mjs)

## Authors

Andro Marces
