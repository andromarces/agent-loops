# 0026. Detect a changed resolved model on --continue-from

## Status

partially-superseded

The superseded part is decision 2's equality rule for a changed reviewer CLI or model, with its
effort, after a provider-safety refusal
([ADR 0219](0219-continue-a-batch-loop-with-a-fallback-reviewer-after-a-provider-safety-refusal.md)).
An effort-only change stays refused, and the orchestrator, worker, and cwd checks stay exact.

It is also partially superseded by
[ADR 0274: Continue a batch with another worker model after a provider retires the model](0274-continue-a-batch-with-another-worker-model-after-a-model-refusal.md).
The replaced part is decision 2's worker model equality rule. For manual `--continue-from`, when the transcript's latest worker invocation has a result with `refusedModel`, the worker model may change, with the same worker CLI and effort, and starts a new worker session; a later worker invocation without a result, or a result without `refusedModel`, closes this rule. This manual rule has no final-abort condition; only the batch selection requires the final attempt to have aborted. [ADR 0276](0276-classify-a-no-route-and-a-go-active-worker-reply.md) also partially supersedes this ADR: a latest worker result with `transient: "no-route"` allows the same worker model change, with the same CLI and effort, and a later result with neither class closes the exception. Every other part of decision 2, and every other decision, consequence, and alternative, stays in force.

It is also partially superseded by
[ADR 0384: Bound the error text of a failed Claude or Antigravity turn](0384-bound-the-error-text-of-failed-claude-and-antigravity-turns.md).
The replaced part is the statement in the accepted gap that no adapter bound covers the error text of a failed Claude turn.
Every other part stays in force, including the buffered stdout growth and `maxBuffer` facts.

It is also partially superseded by
[ADR 0419: Record unresolved when several modelUsage models omit the init model](0419-record-unresolved-when-modelusage-omits-the-init-model.md).
The replaced parts are the `init` model rule of decision 8 and its known limit, only for that case.
Every other part stays in force.

It is also partially superseded by
[ADR 0425: Refuse an OpenCode resume whose stored rules allow a denied action](0425-refuse-an-opencode-resume-whose-stored-rules-allow-a-denied-action.md).
The replaced part is the process count of an OpenCode turn in the cost consequence.
Every other part stays in force.

## Superseded by

[adr/0219-continue-a-batch-loop-with-a-fallback-reviewer-after-a-provider-safety-refusal.md](0219-continue-a-batch-loop-with-a-fallback-reviewer-after-a-provider-safety-refusal.md) partially supersedes this ADR. The replaced part is decision 2's rule that a role kind, model, or effort that differs from the earlier run is always refused. For the reviewer only, after a provider-safety refusal, a changed CLI or model, with its effort, is allowed and starts a new session. An effort-only change remains refused, and the orchestrator, worker, and cwd checks stay exact. Every other decision, consequence, and alternative stays in force.

[adr/0274-continue-a-batch-with-another-worker-model-after-a-model-refusal.md](0274-continue-a-batch-with-another-worker-model-after-a-model-refusal.md) also partially supersedes this ADR. The replaced part is decision 2's worker model equality rule. For manual `--continue-from`, the latest worker invocation decides with no final-abort condition: a result with `refusedModel` allows the worker model to change, with the same CLI and effort, and starts a new worker session, while a later worker invocation without a result, or a result without `refusedModel`, closes the exception. Only the batch selection requires a final aborted attempt.

[adr/0384-bound-the-error-text-of-failed-claude-and-antigravity-turns.md](0384-bound-the-error-text-of-failed-claude-and-antigravity-turns.md) also partially supersedes this ADR. The replaced part is the statement in the accepted gap that no adapter bound covers the error text of a failed Claude turn. Every other part stays in force, including the buffered stdout growth and `maxBuffer` facts.

[adr/0419-record-unresolved-when-modelusage-omits-the-init-model.md](0419-record-unresolved-when-modelusage-omits-the-init-model.md) also partially supersedes this ADR. The replaced parts are the decision 8 `init` model rule and the known limit under Consequences. Both apply only to several `modelUsage` models that omit the `init` model. Every other part stays in force.

[adr/0425-refuse-an-opencode-resume-whose-stored-rules-allow-a-denied-action.md](0425-refuse-an-opencode-resume-whose-stored-rules-allow-a-denied-action.md) also partially supersedes this ADR. The replaced part is the OpenCode process count in the cost consequence. A resumed turn whose entry denies an action now starts one more process. Every other part stays in force.

## Supersedes

Supersedes [ADR 0023: Restore the headless gate state on a continued run](0023-restore-the-headless-gate-state-on-a-continued-run.md). The decisions of ADR 0023 that still hold are restated below. One changes: the accepted gap about a changed CLI default model closes for the CLIs that report their resolved model.

## Date

2026-10-07

## Context

A headless run that reaches its step limit exits 2 and keeps its work tree, but a new invocation builds every role with `sessionId: null`. The `--transcript` file records each role's final session id (issue #362). ADR 0023 restores the completion gate state on an unchanged work tree (issue #393) and compares the recorded role model and effort exactly. The transcript records the model the caller requested. An omitted model, and an alias such as `opus`, resolve inside the CLI, so a change of that default or alias target between the two runs went undetected, and the continued run resumed a session under another model (issue #394). ADR 0023 recorded this as an accepted gap. This ADR closes the gap for the CLIs whose output names the resolved model, so it supersedes ADR 0023 and restates its decisions.

A probe of the five CLIs on macOS shows which outputs name the resolved model. The first probe covered Claude, Copilot, and the three CLIs below. Issue #567 repeated the probe for the three on 2026-10-08, with a trivial prompt from a scratch directory outside the repository (codex-cli 0.162.0-alpha.18, agy 1.3.1, opencode v0.0.0-dev-20716):

| CLI      | Output that names the model                                              | Used                                  |
| -------- | ------------------------------------------------------------------------ | ------------------------------------- |
| claude   | `model` of the `system` `init` event of `--output-format json --verbose` | yes, one well-formed model            |
| copilot  | `data.model` of each `assistant.message` event of `--output-format json` | yes, when all messages name one model |
| codex    | none in `--json`: the events carry the thread id and usage only          | no                                    |
| agy      | none in `--output-format json` or `stream-json`                          | no                                    |
| opencode | `model` of each `assistant` message of `opencode session export <id>`    | yes, when all streamed messages agree |

The #567 probe found these facts:

- **codex**: `codex exec --json` emitted `thread.started`, `turn.started`, `item.completed`, and `turn.completed`, and no field named a model. The local rollout file `~/.codex/sessions/YYYY/MM/DD/rollout-<time>-<thread id>.jsonl` holds the model in the `payload.model` of its `turn_context` record. No Codex command prints it. The file layout and format are not documented, the home directory comes from `CODEX_HOME`, and the lookup walks dated directories, so the adapter does not read it (alternative 10).
- **agy**: `agy --input-format text --output-format json --mode plan` printed `conversation_id`, `status`, `response`, `duration_seconds`, `num_turns`, and `usage`. `--output-format stream-json` printed `init`, `step_update`, and `result` events, and none names a model. The `--log-file` output has no model name. The model string `gemini-3.8-flash-medium` appears only inside protobuf blobs of the table `gen_metadata` of `~/.gemini/antigravity-cli/conversations/<conversation id>.db`, beside the tool schemas and a `model_enum` placeholder. That is an undocumented binary record, so the adapter does not read it (alternative 11).
- **opencode**: `opencode run --standalone --format json` with no `--model` emitted `step_start` and `text` events, and none names a model. `opencode session export <session id>` printed `{info, messages}`. Its `assistant` message holds `model: {id, providerID}`, and the probe printed `claude-haiku-5-5` from provider `opencode-go`, the CLI default. A resumed turn added new `assistant` messages with the same field.

## Decision

1. `--continue-from <transcript>` reads the session ids from the `roles` of an earlier transcript and gives the run a new `--max-steps` budget.
2. The run is refused before any turn when a role kind, a role's recorded model, a role's recorded effort, or `--cwd` differs from the earlier run. One rule covers every CLI: model and effort compare exactly, so an omitted value matches only an omitted value. The reviewer CLI or model may change after a provider-safety refusal ([ADR 0219](0219-continue-a-batch-loop-with-a-fallback-reviewer-after-a-provider-safety-refusal.md)), and for manual `--continue-from` the worker model may change with the same CLI and effort when the transcript's latest worker invocation has a result with `refusedModel`, with no final-abort condition; a later worker invocation without a result closes the exception. Only the batch selection requires the final aborted attempt. This supersedes the equality rule for that worker case ([ADR 0274](0274-continue-a-batch-with-another-worker-model-after-a-model-refusal.md)). The resolved-model check of decisions 8 to 11 adds a refusal for a changed CLI default. A refusal writes no transcript. The transcript write is atomic, so a failed write keeps the earlier file. When `--transcript` names the same file, the rewrite keeps the earlier events and adds a `continued` event with the earlier outcome.
3. A headless run that returns an exit code appends a `gate` event as the last event of its transcript. The event holds the gate state of the run: `workerRan`, `reviewerRan`, `reviewerTurnDispatched`, `acceptedSinceWorker`, and `lastReviewed`. A run that ends on a thrown error (SIGINT, a fatal turn, a detected mutation) appends none.
4. `--continue-from` does not trust that record. It rebuilds the gate state by replaying the transcript events in file order through `applyResult`, the transition function that `runLoop` also applies after each child result: a worker result clears the accept, and a reviewer result sets `reviewerRan` when it ended `ok` and sets or clears the accept from its verdict and Checks line. Every result replaces the reviewed state with its own. A `continued` event restarts the replay at the reset state, and so does a transcript of a continued run that has none. The replay returns no state, which keeps the reset, unless all of these hold:
   - Every event is an object with a string `type`. Every `invocation` event has a role that is exactly `orchestrator`, `worker`, or `reviewer`. Every `result` event has a role that is exactly `worker` or `reviewer`, and the fields of its `ok` or `error` result with the right types (a string `response` or `error`, a reviewed state of strings and booleans when present).
   - No worker or reviewer invocation is left without a result.
   - The last event is the `gate` event.
   - The replayed state equals the `gate` event.
     Any unexpected value resets and never throws.
5. The replayed state restores only when it is well formed and the work tree is unchanged. Well formed means: the head is a Git object name or `unborn`, the digest is a SHA-256 hex string, `clean` is a boolean, and `exact` is true. Unchanged means the current snapshot is exact with the same head and digest. The restored `lastReviewed` is the current runtime state, so `clean` and `exact` never come from the file. Any other case keeps the reset: `runLoop` takes `continued`, which starts `workerRan` true, and every other gate input starts empty, so a finish needs reviewer evidence from the continued run. `finishRefused` is never restored, because it paces refusals and is not completion evidence.
6. The orchestrator prompt states the new budget, and states whether the gate was restored or reset.
7. The interactive design of issue #361 shares nothing with this change. `src/lib/continuation.mjs` takes plain role objects, so a later change can reuse the compatibility check.
8. An adapter that reads a resolved model from its output records the resolution state of each turn that ran in `state.resolvedModel`, for the session the role keeps, as one of three distinct states. **Resolved**: a model id, when the output names exactly one model from well-formed evidence (at least one value, every value a model id, which is a non-empty string with no whitespace or control character, and all values equal). **Unresolved**: `null`, when the output is unreadable, malformed, or ambiguous (several models, no model, a value of another type). An earlier model is replaced by `null`, because it describes an earlier turn and the record must not offer a stale value to compare. **Not reported**: the field is absent, for Codex and agy, which never report a model in a supported output, and for a transcript written before this change. The Claude adapter takes the `model` of the `system` `init` event as the main-loop model, despite later subagent or helper models (exceptions under Consequences). Two `init` events that name different models, or an `init` event with no valid model, are unresolved, and the adapter then never falls back to `modelUsage`. An output with no `init` event reads the keys of `modelUsage`, which must be an object whose entries are objects. Several distinct keys alone leave such a turn unresolved. The Copilot adapter reads the `model` of every `assistant.message` event that has the field; different models, or a malformed value, are unresolved. The opencode adapter reads no stream event. After a turn that passed every adapter check (no stream error event, response text present, the session kept), and only when every stream event, and every part that carries one, names the same valid session id, it runs `opencode session export <id>` in `--cwd`, and collects `providerID/id` of the `model` of each `assistant` message whose id a stream event names in `part.messageID`, because the export holds the whole session. A streamed message that the export lacks, a malformed `model`, a stream with no message id, several models, an export that fails, or output that is not a JSON object with a `messages` array are unresolved. The export runs under the run signal and the `--timeout` time that the invocation has left, as the turn does: a spent timeout skips it, and a timed-out or failed export is unresolved. Once the child has exited, an aborted signal at any point before the adapter returns (before or during the export, or on an early or validation return) ends the turn as a cancel that lands while the child runs: one check in `runOpenCode` throws the cancel error with the fixed message `opencode was canceled.`, so `role dispatch` ends the turn interrupted with exit 130 and the headless loop rejects with the cancel error and starts no further turn. The turn keeps its session id and usage and records `null`. The error never carries the text of the failed call, which can hold session content, and no other export failure reaches the caller: only the model field leaves the export path. A stream part with no valid `messageID`, or an export with a message that has no valid id or a repeated id, cannot prove which assistant message belongs to the turn, so it is unresolved and the export is not read for the stream case. A model value that changes under `redactEnvSecrets` (ADR 0017) holds a secret environment value and is unresolved. A failed opencode turn, including an exit 0 turn that fails a later check, records `null` and never reads the export. The same three states apply to every turn whose child process ran, failed or not, because a failed turn may have run the session on a model. A failed turn whose output carries well-formed evidence of one model records it. A failed turn with no readable or an ambiguous output records `null`: a non-zero exit with no output, a timeout, a cancel, a signal, an exit 0 whose output does not parse, and a turn that fails a later session check. The record is set before those checks, so none keeps a stale model. The evidence counts only when the output's session is the session the role keeps after the turn: the retained id, or the new id that a first turn adopts. An output that reports another session than the retained one (the case `resumeMismatchError` catches), or no valid session, cannot be tied to the kept session, which may have run on any model, so the record is `null`. The session and the model come from one source: for Claude, the output must name exactly one valid session across all its events, and every result event, and every `init` event, must name that session itself; for Copilot, whose assistant messages name no session, every event that carries a session id must name the same one, and the last result event, from which the session is read, must name it. Output that names more than one session, a malformed session, or a result event with no session records `null`. Otherwise a continuation would refuse the model A of the kept session on the strength of the model B of another session, and accept B. A missing-session resume that reruns as a first turn records both turns in order, so the rerun decides, and a rerun that fails records `null`. The record stays unchanged only when no child process ran at all (`exec` reports a spawn failure: no exit code, and no timeout, cancel, or signal). The role objects hold the field, so the transcript `roles` record it.
9. `restoreSessions` copies a recorded model id or `null` to the new role, so a role that does not run in the continued run keeps the state for the next continuation. An absent or malformed value stays not reported.
10. After `restoreSessions` and before any turn, `verifyResolvedModels` runs one probe turn per role whose latest recorded state is resolved. The probe uses the role kind, model, and effort of the new run, in a new session. The probe is read-only for every adapter, and a Claude probe keeps plan mode. Every probe runs under the mutation check and the run's SIGINT signal. A mutation, a failed snapshot, or a cancel halts the run, and a probe that resolves another model refuses with exit 1.
11. The comparison runs only when both sides are resolved, and never against an older model. A recorded `null` skips the probe and the comparison, and warns that the default-model check did not run because the latest turn of the earlier run did not name one model. A probe result that is `null` or absent skips the comparison with a warning that the probe did not name one model, never a refusal and never a silent pass. Any other probe failure refuses the continuation, because the model is then unverified. A role whose record is not reported is not probed, and the operator is told that the check did not run: a warning for a CLI that can report a model (an earlier version wrote the record), and an info line for a CLI that never reports one.

A Claude output whose single `init` model differs from its one `modelUsage` model records the `modelUsage` model. A Claude worker record compares with the probe's `init` model when it exists, and with `resolvedModel` otherwise. A Claude reviewer or orchestrator record compares with the probe's `resolvedModel`, because that turn runs in plan mode. A record with no source is accepted when the recorded model equals the probe's `init` model. Any present source compares strictly, and an unknown value fails closed. A real model change refuses when the compared probe model differs from the record.

## Consequences

- A continuation on the tree that the earlier run last reviewed costs no extra reviewer turn. A continuation on a changed tree, or with no derivable gate, costs at most one.
- A continuation never accepts a finish on a saved verdict for a changed tree: the restore needs the same head and digest.
- The transcript gains one event type, `gate`, that holds the final gate state. A transcript from an earlier version has none, so it continues with the reset, as it did before this change.
- **Accepted gap:** the transcript is a local file with no signature. The restore checks that the events are well formed and replay to the recorded state, and that the work tree matches. It does not check any event against another source, and it makes no promise about a deleted, added, or reordered event beyond that replay: an edit resets only when it makes an event invalid or makes the replay differ from the `gate` event. The gap is a forged sequence that is well formed and replays to the recorded state, for example a transcript whose events and `gate` event were all rewritten to end on an accept of the current head and digest. The same trust already covers the session ids in that file.
- A run that ends on a thrown error (for example SIGINT) writes no `gate` event, so its continuation resets, and so does a continuation of a same-file transcript whose later run ended on a thrown error.
- A continuation that restored a gate and ran no turn ends in a state that the replay, which restarts at the reset state, does not reproduce. The next continuation resets. That fails closed.
- A transcript file inside the work tree is an untracked file, so it changes the digest and keeps the reset. Keep it outside the work tree.
- A continuation whose `--transcript` path differs from `--continue-from` holds only its own events, so one that ran no turn has no result to restore from, and the next continuation resets.
- A continuation of a role on Claude or Copilot costs one extra model call per such role. Each call starts a session that the CLI keeps in its own session list.
- **Accepted gap:** a change of a CLI's own default model is not detected for Codex and agy, which report no resolved model in a supported output (the probe of issue #567 found only an undocumented local record for each). Pass an explicit `--<role>-model` in both runs to pin it. An explicit model that is an alias is checked only on Claude, Copilot, and opencode.
- An opencode turn costs one more CLI call, the export, and a continuation of an opencode role costs one probe turn plus its export. `session export` prints the whole session, so a long session enlarges the buffered output. A failed export makes the turn unresolved, never a failed turn.
- **Unverified:** the opencode export format comes from a development build (`v0.0.0-dev-20716`). A format change makes the record `null`, so the check does not run and the operator gets the warning of decision 11.
- Claude Code 2.1.293 on macOS named the main-loop model on the `system` `init` event in the probe of issue #566. That `--output-format json --verbose` output is an array of events with the same session id as the result. A turn that ran a Haiku subagent beside a Sonnet main loop listed both models in `modelUsage` and named only the Sonnet model on `init`, so such a turn resolves. A Claude Code version whose output has no `init` event falls back to the one-key `modelUsage` rule.
- A Claude turn whose single `init` model differs from the one `modelUsage` model records the `modelUsage` model. Plan mode answers a requested `haiku` turn on another model while `init` names `haiku` (issue #1376, Claude Code 2.1.317). A helper or subagent model beside the `init` model in a multi-key `modelUsage` does not change the resolved model.
- A Claude turn that lists several distinct `modelUsage` models and omits the `init` model records `null` ([ADR 0419](0419-record-unresolved-when-modelusage-omits-the-init-model.md)). The membership test and the distinct count ignore a trailing `[1m]` suffix.
- **Accepted gap:** `--output-format json --verbose` prints the events of the turn as one JSON array, which includes the `system` `init` event, so a long turn enlarges the buffered `stdout` and, on a failed turn, the error text that `exec` builds from it. No adapter bound covers this. execa 10.0.1 caps each output stream at `maxBuffer`, 100,000,000 characters of decoded text by default. `exec` ignored the execa `isMaxBuffer` field, so an overflow went undetected and cut `stdout`. That defect predated this change. Issue #578 fixed it: `exec` now throws an `ExecError` that names the overflow and holds no cut output.
- An `init` event counts only when it names the session the role keeps, like the result event. An `init` event with no session, or another session, leaves the turn unresolved.
- On Claude Code 2.1.293 on macOS, with one first turn and one resumed turn, the resumed Claude turn resolves. The probe ran a first turn, then a turn with `--resume <id>`, both with `--output-format json --verbose`. Each output held one `init` event. Its `session_id` equaled the resumed id and the `session_id` of the result event, and its `model` was `claude-opus-5-5` on both turns (issue #582). A resumed turn does not record `null` for a session or model reason on that version.
- Issue #589 repeated the probe on Windows 11 on 2026-10-10, with the prompt `Reply with the word ok.` from a scratch directory outside the repository. Each output held one `init` event whose `session_id` equaled the `session_id` of the result event. Each resumed `init` named the first-turn session id. Each `model` was `claude-opus-5-5[1m]`, a valid model id under decision 8, so no resumed turn records `null`:

  | Claude Code | Turn    | `init` `session_id`                    | `init` `model`        |
  | ----------- | ------- | -------------------------------------- | --------------------- |
  | 2.1.295     | first   | `3887ae85-4103-4771-9792-2b425fdd8f18` | `claude-opus-5-5[1m]` |
  | 2.1.295     | resumed | `3887ae85-4103-4771-9792-2b425fdd8f18` | `claude-opus-5-5[1m]` |
  | 2.1.293     | first   | `6f21b1e6-4127-4102-9167-6e52edc2e5ff` | `claude-opus-5-5[1m]` |
  | 2.1.293     | resumed | `6f21b1e6-4127-4102-9167-6e52edc2e5ff` | `claude-opus-5-5[1m]` |

  Version 2.1.293 ran from a temporary npm install, so the global install (2.1.295) did not change. The `[1m]` suffix did not appear in the macOS probe of issue #582 and comes from the account configuration of the host. A change of that suffix between two runs counts as a changed model under decision 10.

- **Accepted gap:** a Claude turn whose output has no `init` event and several models in `modelUsage`, a Copilot turn whose messages name different models, and a turn whose evidence is malformed are unresolved. The latest turn governs: a role whose latest turn is unresolved is not checked, even when an earlier turn named a model, and the operator gets the warning of decision 11. The alternative, an older model kept as the baseline, falsely refuses an unchanged model B after an ambiguous turn and passes a B-to-A change against a stale A (alternative 9).
- A transcript written before this change records no `resolvedModel` (not reported), so it continues unchecked, with the warning of decision 11. A turn run after this change always records a model id or `null` for a Claude, Copilot, or opencode role.
- The probe runs before `assertGitWorkTree`. A `--cwd` that is not a Git work tree fails the probe's snapshot, so the run is refused.
- Issue #568 ran the default-model check on a live changed default on macOS on 2026-10-10 (Claude Code 2.1.296, GitHub Copilot CLI 1.0.96-2, Node 26.11.1).
  - Setup: each probe used a Git repository in a new directory under the system temporary directory. The runs used `--mode review-only --max-steps 1` and a transcript outside the repository.
  - Override: the second run changed the default for that process only. It set `ANTHROPIC_MODEL=haiku` for Claude and `COPILOT_MODEL=gpt-5.4` for Copilot. No user-level CLI configuration changed.
  - Reach: the runtime passes its environment to every child. Each variable therefore reaches the child of every role that uses that CLI, not only the probed role.
  - In the Claude run, the variable applied to all three roles. In the Copilot run, it applied to the reviewer only.
  - Precedence: both variables rank below `--model`. The adapters pass no `--model` for an omitted model. So the variable sets the default that the probe turn reads.
  - A direct call of each CLI named the new default. It named `claude-haiku-5-5` on the `init` event. It named `gpt-5.4` on `assistant.message`, not `mai-code-1.1-flash`.

  | Role CLI           | Earlier `resolvedModel` | Default of the second run | Probe turn ran | Exit | Transcript written |
  | ------------------ | ----------------------- | ------------------------- | -------------- | ---- | ------------------ |
  | claude (all roles) | `claude-opus-5-5`       | `claude-haiku-5-5`        | yes            | 1    | no                 |
  | copilot (reviewer) | `mai-code-1.1-flash`    | `gpt-5.4`                 | yes            | 1    | no                 |

  Results:
  - The Claude run refused on the orchestrator with `orchestrator resolved to "claude-opus-5-5" in the earlier run, not "claude-haiku-5-5"`.
  - The Copilot run passed the unchanged Claude orchestrator probe. It then refused on the reviewer with `reviewer resolved to "mai-code-1.1-flash" in the earlier run, not "gpt-5.4"`.
  - Both logs showed the probe turn (`probing the model that <role> (<kind>) resolves now`, then the CLI start and finish). Neither showed a later turn.
  - The earlier transcript stayed byte-identical.
  - A control continuation with no changed default passed the probe, ran, exited 0, and wrote its transcript.
  - The worker of a `review-only` run has no session. Each run therefore warned that the check did not run for the worker.
  - No contradiction of the decisions was found, so no bug was opened.

- Issue #710 item A ran the opencode export probe on macOS 27.2 on 2026-11-02, at head `9767ef3`, with Node v27.0.0-alpha.0.0.0.
  - Each build ran a first turn and a resumed turn through the adapter in a disposable Git repository.
  - The probe used the model `opencode-go/deepseek-v4.1-flash` and the prompt `Reply with the word ok.`.
  - Each turn recorded `opencode-go/deepseek-v4.1-flash` in `resolvedModel`.
  - Each `assistant` message named `providerID` `opencode-go` and `id` `deepseek-v4.1-flash` in both exports.
  - The resumed export held two `assistant` messages, and its new message named the same model.
  - `opencode v0.0.0-dev-466`, the installed build, passed the first and the resumed turn.
  - `opencode v2.2.5`, the npm `latest` release, passed the first and the resumed turn.
  - No contradiction of decision 8 was found, so no bug was opened.

- Issue #710 item B ran the `--continue-from` default-model check on macOS 27.2 on 2026-11-02, at head `9767ef3`.
  - The CLIs were opencode v0.0.0-dev-466, Claude Code 2.1.316, and GitHub Copilot CLI 1.0.106-2, with Node v27.0.0-alpha.0.0.0.
  - Each probe used `--mode review-only --max-steps 1` in a disposable Git repository, with its transcript outside the work tree.
  - Each run record saved the exit code, the stdout and stderr text, the transcript state, and the before and after sha256 of each watched file.
  - Each record also saved the environment values the probe set, and the project `opencode.json` content for opencode.
  - opencode: the project `opencode.json` set the default model. The first run recorded `opencode-go/deepseek-v4.1-flash`.
  - The second run set `opencode-go/glm-5.3-flash`, ran the probe turn, and exited 1 with the changed-model refusal.
  - The saved stderr read `orchestrator resolved to "opencode-go/deepseek-v4.1-flash" in the earlier run, not "opencode-go/glm-5.3-flash"`.
  - The saved record showed no transcript after the call, and an unchanged sha256 for the earlier transcript.
  - Claude: `ANTHROPIC_MODEL=haiku` recorded `claude-haiku-5-5`, and `ANTHROPIC_MODEL=sonnet` exited 1 with `claude-sonnet-5-5`.
  - Copilot: `COPILOT_MODEL=gpt-5.4-nano` recorded `mai-code-1.1-flash`, and `COPILOT_MODEL=gemini-3.8-flash` exited 1.
  - Each CLI control continuation with the earlier default exited 0 and wrote a transcript.
  - Each CLI mutant transcript whose recorded model equaled the new default exited 0 and wrote a transcript.
  - A check over the saved records found 51 passes and no failure, and it failed an exit-code mutant and a sha256 mutant.
  - **Not run: a vendor change of an alias target.** No alias target changed during the run, and this host cannot force one.
  - No contradiction of decision 11 was found, so no bug was opened.

- Issue #710 item C ran the Claude plan-mode reviewer check on `--continue-from` on macOS 27.2 on 2026-11-03. The head was `78c95c1`, Claude Code 2.1.317, and Node v27.0.0-alpha.0.0.0. Each run used `--mode review-only` in a disposable Git repository, with its transcript outside the work tree. The first run put `claude` on `haiku` in both roles and exited 0 after one reviewer turn. Its reviewer record held `model` `haiku`, `resolvedModel` `claude-sonnet-5-5`, and `resolvedModelSource` `modelUsage`. Its reviewer `usage.models` held the one key `claude-sonnet-5-5`.
- The second run repeated `--reviewer-model haiku` with `--continue-from`, exited 0, ran the reviewer probe, and re-recorded `claude-sonnet-5-5` on the resumed reviewer turn. The compared probe model therefore equaled the record, and a requested `haiku` reviewer continues while plan mode answers on `claude-sonnet-5-5`. The third run passed `--reviewer-model sonnet` with `--continue-from` and exited 1 before any probe. Its saved stderr read `--continue-from: reviewer model was "haiku" in the earlier run, not "sonnet".` It wrote no transcript, and the earlier transcript kept sha256 `f75767afa56ff1b907e3b279852b0212d41638db7b8eb83e49953a290b6d2e98`. A saved-record check found 14 passes, no failure, and no contradiction of decisions 2, 10, or 11, so no bug was opened.
- `--continue-from` takes only a headless transcript. A `role dispatch` in the same disposable repository with a `haiku` Claude reviewer exited 0 after one reviewer turn. Its state file was refused, exit 1, with the message tail `has an invalid orchestrator role.` under both `haiku` and `sonnet`. Its `--transcript` file, two JSONL events, was refused, exit 1, with the message tail `is not valid JSON.` under both models. Neither refusal wrote a transcript, both source files kept their sha256, and the headless run above is therefore the record.

- Issue #709 ran the opencode export probe on Windows on 2026-12-22, on Windows 11 Pro Insider Preview 10.0.26320.10270, with opencode v0.0.0-dev-1564 and Node v27.0.0-alpha.0.4.0.
  - Each turn ran from a scratch directory outside the repository, with the prompt `Reply with the word ok.` in the adapter form `opencode run --standalone --format json`, and the export ran as `opencode session export --standalone <id>`.
  - With the explicit model `opencode-go/subq-savant-1.4-free`, the first turn and the resumed turn each exited 0, and each export exited 0.
  - The first export held one `assistant` message, with `model` `{providerID: "opencode-go", id: "subq-savant-1.4-free", variant: "default"}`. The resumed export held two `assistant` messages, and the new one named the same model.
  - With no `--model`, the first turn and the resumed turn each exited 0, and each export exited 0.
  - The first export held one `assistant` message, with `model` `{providerID: "opencode-go", id: "deepseek-v4.1-flash"}`, the CLI default. The resumed export held two `assistant` messages, and the new one named the same model.
  - A direct call of the adapter (`runOpenCode`) recorded `resolvedModel` `opencode-go/subq-savant-1.4-free` on both turns with the explicit model, and `opencode-go/deepseek-v4.1-flash` on both turns with no model. Each streamed message id was present once in its export, so the rule of decision 8 resolved every turn.
  - The `role dispatch` state file of this build records no `resolvedModel`, so the adapter call is the live record.
  - No contradiction of decision 8 was found, so no bug was opened.

- **Unverified:** these remain open after the issue #568 run and the issue #710 run.
  - The changed-default refusal on Windows. The run had no Windows host.
  - A changed alias target. The probe changed the default through an environment variable, which does not exercise a vendor change of the `opus` alias.
- **Unverified:** the Copilot CLI and opencode probes of issue #567 ran on macOS only. The Claude `init` event of a resumed turn is verified on macOS (2.1.293) and on Windows (2.1.293 and 2.1.295). Other Claude Code versions are not verified.

## Alternatives

1. **Stored gate flags in the transcript**: rejected after review. An edited flag bypasses a gate. The `gate` event is a record that the replay of the events must reproduce.
2. **Restore with no tree check**: rejected. A saved accept cannot cover an edit made between the runs.
3. **A new session-state file next to the transcript**: rejected. The transcript already holds the ids and the results, and a second file adds a second source of truth.
4. **Compare an effective model per adapter from configuration**: rejected. It needs per-CLI knowledge of configuration layers and of the account default, and cannot resolve an alias.
5. **Compare after the first turn of each role**: rejected. The turn has already resumed the session under the changed model, so the check only reports it.
6. **Record every key of `modelUsage`**: rejected. A helper or subagent model that changes would refuse a continuation that the role model does not need to block.
7. **Record only, with no probe**: rejected. A record that nothing compares does not meet the issue.
8. **Move the Claude adapter to `--output-format stream-json --verbose`**: rejected. The `json` format with `--verbose` already prints the `init` event as an array of events, which `findSessionId` and `findResultEvent` read, so the change is one argv flag and no new parser (issue #566).
9. **Keep the last well-formed model across an unresolved turn**: rejected. The record then describes an older turn than the session state. An unchanged model B after an ambiguous turn is refused against the older A, and a B-to-A change passes against the stale A. Deleting the value is rejected too, because the continuation then cannot tell that the check did not run.
10. **Read the Codex rollout file for `turn_context.model`**: rejected. The file has a model, but its layout and format are not documented and no command prints it. The adapter would depend on `CODEX_HOME`, a directory walk by thread id, and a format that can change. Reopen it when Codex prints the model or documents the file (issue #567).
11. **Read the model string from the agy conversation database**: rejected. The string sits in an undocumented protobuf blob of a local SQLite file, beside a placeholder enum and unrelated model names, and the read needs an SQLite and a protobuf reader. Reopen it when agy prints the model (issue #567).

## Authors

Andro Marces

## Links

- Supersedes [ADR 0023: Restore the headless gate state on a continued run](0023-restore-the-headless-gate-state-on-a-continued-run.md)
- [ADR 0015: Continue a headless run from its transcript](0015-continue-a-headless-run-from-its-transcript.md), superseded by ADR 0023
- [Issue #362: Continue a headless run with a new step budget and its earlier role sessions](https://github.com/andromarces/agent-loops/issues/362)
- [Issue #393: Restore the headless gate state on --continue-from when the tree is unchanged](https://github.com/andromarces/agent-loops/issues/393)
- [Issue #394: Detect a changed default model on --continue-from](https://github.com/andromarces/agent-loops/issues/394)
- [Issue #566: Resolve the Claude role model of a turn that ran more than one model](https://github.com/andromarces/agent-loops/issues/566)
- [Issue #567: Probe whether Codex, agy, and opencode can report the resolved model](https://github.com/andromarces/agent-loops/issues/567)
- [Issue #582: Verify the init event of a resumed Claude turn names the resumed session and model](https://github.com/andromarces/agent-loops/issues/582)
- [Issue #589: Verify the resumed Claude init event on Windows and another Claude Code version](https://github.com/andromarces/agent-loops/issues/589)
- [Issue #568: Verify the --continue-from default-model check on a live changed default and on Windows](https://github.com/andromarces/agent-loops/issues/568)
- [Issue #710: Verification checklist: live runs](https://github.com/andromarces/agent-loops/issues/710)
- [Pull Request #562](https://github.com/andromarces/agent-loops/pull/562)
- [Pull Request #662: Record the live changed-default check of --continue-from](https://github.com/andromarces/agent-loops/pull/662)
- [Pull Request #1332: Record the opencode export and default-model checks for issue #710](https://github.com/andromarces/agent-loops/pull/1332)
- [Pull Request #586: Record the opencode resolved model from session export](https://github.com/andromarces/agent-loops/pull/586)
- Implementation:
  - Source: `gateFromTranscript` and `matchingGate` in `src/lib/gate.mjs`, and `verifyResolvedModels` and `restoreSessions` in `src/lib/continuation.mjs`
  - Source: `runProbeTurn` in `src/child-turn.mjs`
  - Source: `setResolvedModel` in `src/agents/shared.mjs`
  - Source: The adapters `src/agents/claude.mjs`, `src/agents/copilot.mjs`, and `src/agents/opencode.mjs` (`exportedModels`)
  - Source: `--continue-from` in `src/cli.mjs`
  - Test: `tests/lib/continuation.test.mjs`
  - Test: `tests/cli.continue-from.test.mjs`
  - Test: `tests/runtime.mutation.test.mjs`
  - Test: `tests/agents/claude.test.mjs`
  - Test: `tests/agents/copilot.test.mjs`
  - Test: `tests/agents/opencode.*.test.mjs`
  - Documented in [Continue a run](../docs/reference/usage.md#continue-a-run)
- [ADR 0274: Continue a batch with another worker model after a provider retires the model](0274-continue-a-batch-with-another-worker-model-after-a-model-refusal.md)
- [ADR 0419: Record unresolved when several modelUsage models omit the init model](0419-record-unresolved-when-modelusage-omits-the-init-model.md)
- [ADR Index](README.md)
