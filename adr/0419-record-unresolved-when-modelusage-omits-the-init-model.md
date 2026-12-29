# 0419. Record unresolved when several modelUsage models omit the init model

## Status

accepted

## Supersedes

This ADR partially supersedes [ADR 0026: Detect a changed resolved model on --continue-from](0026-detect-a-changed-resolved-model-on-continue-from.md).
The replaced parts apply only when `modelUsage` names several models and omits the `init` model.
They are the decision 8 rule that takes the `init` model as the main-loop model, and the known limit of that case under Consequences.
Every other part stays in force.

## Date

2026-12-29

## Context

A resumed plan-mode Claude turn listed `claude-sonnet-4-6` and `claude-sonnet-5-6` in `modelUsage`, while `init` named `claude-haiku-5-5` (issue #2784).
The assistant message named `claude-sonnet-5-6`, but the record held `claude-haiku-5-5`.
The `--continue-from` check compares a recorded model with a probed model, so a wrong record can refuse an unchanged model.

Probes on 2026-12-29 (Claude Code 2.1.358, macOS) compared the spelling of the model ids:

- A `modelUsage` key had the same spelling as the `init` model, for a dated id and for an id without a date.
- A requested `[1m]` suffix appeared in neither the `init` model nor the key.
- The assistant message of a `claude-haiku-4-5` turn named `claude-haiku-4-5-20251001`.

## Decision

1. A turn records `resolvedModel` `null`, with no source, when `modelUsage` names several distinct models and omits the `init` model.
2. The membership test and the distinct count ignore a trailing `[1m]` suffix. ADR 0026 records that suffix on a Windows `init` model.
3. Only a valid model id counts as a distinct model.
4. An absent or empty `modelUsage`, or one that holds the `init` model, keeps the `init` model. A single other model is still recorded.
5. The adapter reads no model from an assistant message.

## Consequences

- A continuation does not probe or compare a role whose latest turn is unresolved. It warns under decision 11 of ADR 0026 and is not refused.
- A Claude worker therefore gets no default-model check after such a turn. Before, the check compared the `init` model, which did not name the model that answered.
- The cost report names an unknown route for such a role that passed no model. The per-model usage entries stay.
- A record written before this decision keeps its `init` model, and a continuation still compares it.

## Alternatives

1. **Record the assistant message model.** Not taken, because the adapter reads no model from it, and its spelling can differ from the keys.
2. **Keep the `init` model.** Not taken, because the record names a model that did not answer.
3. **Record the last or largest `modelUsage` key.** Not taken, because the output does not say which key answered.

## Authors

Andro Marces

## Links

- [Issue #2784: A resumed Claude turn records the init model when modelUsage names several other models](https://github.com/andromarces/agent-loops/issues/2784)
- [ADR 0026: Detect a changed resolved model on --continue-from](0026-detect-a-changed-resolved-model-on-continue-from.md)
- Implementation: `turnModels` in `src/agents/claude.mjs`
- Tests: `tests/agents/claude.test.mjs` and `tests/scripts/transcript-cost.unknowns.test.mjs`
