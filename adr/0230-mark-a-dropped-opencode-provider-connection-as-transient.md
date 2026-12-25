# 0230. Mark a dropped OpenCode provider connection as a transient failure

## Status

partially-superseded

Partially superseded by [ADR 0322: Give a quota stop its own envelope field and parent rule](0322-give-a-quota-stop-its-own-envelope-field.md). The replaced part is decision 3's reset-text and reset-code rules, and the statements in decisions 2, 3, and 4 and in the non-transport consequence that such a failure stays unmarked, for a terminal `provider.quota` event. A terminal `provider.quota` event still gets no `transient`. Such an event on a shutdown exit of 130 or 143, and a turn with a timeout, cancel, or signal, stay unmarked. Every other error type and every other decision, consequence, and alternative stay in force.

## Supersedes

This ADR supersedes no part of another ADR. It adds `"connection"` beside
`"transient": "capacity"` and keeps every capacity decision in force.

## Date

2026-12-10

## Context

Issue #2260 observed an OpenCode worker turn on 2026-12-10 that ended with exit code 1 and the detail
`unknown: Transport: ECONNRESET: The socket connection was closed unexpectedly.` The dispatch
envelope carried no `transient` field, so the parent had to decide the retry by judgment. The same
prompt dispatched again at once completed with `status: "ok"`.

The OpenCode adapter marked only a provider capacity reply, with `transient: "capacity"`. A dropped
provider connection is a provider outage of another kind, so reusing `capacity` would state the
wrong cause. A new class value is needed, with the same parent action.

## Decision

1. **One new class value.** An adapter sets `transient` to `"connection"` for a failed turn whose
   terminal failure is a reset of the provider connection. `"capacity"` keeps its meaning of a
   provider capacity reply, and neither value is used for the other cause.
2. **The terminal failure decides.** The OpenCode adapter reads the last `error` event of the
   stream, as it does for a capacity reply. An earlier reset followed by another error stays
   unmarked. A malformed or truncated final line is dropped, so an earlier event stays decisive.
3. **A structured code is preferred.** The adapter marks an `ECONNRESET` code or name on the error
   object. Where the event carries no such field, only the known reset text forms are matched:
   `ECONNRESET` and `The socket connection was closed unexpectedly`. Any other error stays
   unmarked.
4. **Only exit code 1 marks a connection reset.** The connection mark also requires that the
   OpenCode process exited with code 1, the exit code of the captured reset. Any other exit code,
   130 and 143 included, leaves the turn unmarked, because OpenCode writes the same socket-closure
   text when it handles a shutdown signal and exits 130 (ADR 0105). The capacity mark keeps its own
   conditions.
5. **A timeout, a cancel, and a signal are never marked.** The mark uses the same guard as the
   capacity mark. A turn that failed for one of those reasons did not fail on the provider
   connection, and a retry of it can repeat the failure.
6. **The parent action is the capacity action.** `docs/orchestrator-instructions.md` names
   `connection` beside `capacity` under one `transient` rule: dispatch the same turn again after a
   short wait, without reading the `error` text, and raise the budget with `extend` when no step is
   left.
7. **The scope is the OpenCode adapter.** The Codex, Claude Code, Copilot, and Antigravity adapters
   keep their current classification. An envelope that carries `refusal: "provider-safety"` still
   carries no `transient` field.
8. **The runtime does not retry.** The turn charges its step and the parent chooses the wait and the
   retry, as for a capacity reply. A retry inside the dispatch would hide a provider outage from the
   parent.

## Consequences

- A parent retries a turn that ended on a dropped provider connection without reading the error
  text, and two parents reach the same decision.
- A `"connection"` envelope names its cause, so it is not mistaken for a capacity reply or a
  reviewer fault.
- A non-transport error, and a reset on a timed-out, canceled, or signaled turn, stays unmarked and
  still needs the parent's judgment.
- A provider connection reset whose text is neither known form stays unmarked: the adapter matches
  text only in the two sourced forms.
- A turn that OpenCode ends on a handled shutdown signal, with exit code 130 and the socket-closure
  text, stays unmarked, so the parent does not retry a turn that ended on a signal.

## Alternatives

1. **Reuse `transient: "capacity"`.** Not taken. The value names a provider capacity reply, and a
   reset is not one.
2. **Mark every transport failure.** Not taken. A DNS failure, a refused connection, and a TLS
   failure share the transport type but not the reset cause, and a retry does not fix every one.
3. **Match the text of any error event.** Not taken. A message that quotes a reset in another event
   would mark a real fault, so only the terminal event and the two known forms count.

## Authors

Andro Marces

## Links

- [Issue #2260: Mark an OpenCode provider connection reset as a transient failure](https://github.com/andromarces/agent-loops/issues/2260)
- [Pull request #2263: Mark an OpenCode provider connection reset as a transient failure](https://github.com/andromarces/agent-loops/pull/2263)
- [ADR 0105: Keep probe evidence in the linked issue or ADR](0105-keep-probe-evidence-in-the-linked-issue-or-adr.md)
- Code: `flagTerminalFailure` and `isConnectionReset` in `src/agents/opencode.mjs`; `markConnectionFailure` in `src/agents/shared.mjs`
- Docs: `docs/orchestrator-instructions.md` and `docs/reference/architecture.md`
- Tests: `tests/agents/opencode.errors.test.mjs`
- [ADR Index](README.md)
