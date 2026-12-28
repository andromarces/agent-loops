# 0414. Limit the context of every role with the compaction setting of its CLI

## Status

accepted

## Supersedes

This ADR partially supersedes [ADR 0245: Hold the OpenCode runtime permission rules in an agent entry](0245-hold-the-opencode-runtime-permission-rules-in-an-agent-entry.md). The replaced part is the clause of decision 4 that a turn without the flag carries no `OPENCODE_CONFIG_CONTENT`. A turn under a context limit can carry that value with a model limit. The agent entry rules of ADR 0245 stay in force.

## Date

2026-12-28

## Context

Nothing limited the context of a role. ADR 0255 records context use and recovers from a failure, but it does not stop growth. Issue #2717 reports a median of 206,095 tokens for a headless orchestrator, and 274,961 tokens for a worker.

Claude Code and Codex each take a compaction setting. Claude Code 2.1.358 with a limit of 100,000 compacted near 75,000 tokens. Codex with a limit of 60,000 compacted near 56,000 tokens. OpenCode starts compaction at the model window minus `compaction.buffer`, so only the model window can set its limit.

## Decision

1. **Add one flag.** `--context-limit-tokens <n|off>` applies to the headless command, `role` init, and `batch start`. It covers every role of the run. The default is 200,000, and the minimum is 100,000, which is the Claude Code minimum. Any other value is refused before any turn or state write.
2. **Store the value and whether the flag named it.** `--continue-from`, `batch resume`, and later `role` calls keep the stored value. A record from an earlier version takes the default. A named flag on `--continue-from` replaces the stored value. A later `role` call that names another value is refused. A batch passes the flag to its loops only when the operator named it.
3. **Claude Code takes an environment variable.** The adapter sets `CLAUDE_CODE_AUTO_COMPACT_WINDOW` in the child environment. An operator value of the variable wins over the default, and loses to a named flag. Windows reads the variable name in any case. An older CLI ignores the variable.
4. **Codex takes a configuration override.** The adapter passes `-c model_auto_compact_token_limit=<n>`.
5. **OpenCode takes a model window.** Before each turn, the adapter runs `opencode models --standalone` with a plugin that reports the model limits. The adapter writes `limit.input` into `OPENCODE_CONFIG_CONTENT` only for a window above the limit. A turn that names no model limits every enabled model above the limit.
6. **OpenCode keeps the operator configuration.** A config that uses the legacy `provider` key takes the limit under `provider`, with the `context` and `output` values of the model. The adapter adds no `providers` key to it, because OpenCode then drops `provider`.
7. **An unknown case changes nothing.** A model with no known window, a failed model list, or a config that cannot be merged keeps the config unchanged. The adapter logs one warning, and the turn runs. The adapter checks the startup files again after the model list run (ADR 0317).
8. **Other CLIs warn once.** Copilot CLI, Antigravity, and Muse Code have no known compaction setting. A run that uses one warns once at start and names the roles. A batch also names a fallback reviewer. `role set-model` warns after a switch to such a CLI.
9. **`off` passes no setting.** The adapters then add nothing, and an operator variable stays.

## Consequences

- A role of Claude Code, Codex, or OpenCode compacts by default. A detected compaction sends the full rules and the init task again (ADR 0383).
- Each OpenCode turn under a limit starts one short model list run. One run took about 3 seconds.
- Batch audit turns, the model probe turns of a continuation, and the parent harness of a `role` run take no limit.
- A managed OpenCode configuration can override the model limit. The runtime does not detect that case.
- The flag adds no prompt text.

## Evidence

A live probe ran on macOS on 2026-12-28 with OpenCode `v0.0.0-dev-1625` and the model `opencode/iceman-free`. The model window was 262,144 tokens. Each turn read 14 files of about 46 KB through the adapter, with `experimental.full_codemode` set to `false`.

| Limit   | Steps | Peak `contextTokens` | Compactions             |
| ------- | ----- | -------------------- | ----------------------- |
| 100,000 | 9     | 73,731               | 2, at 73,731 and 62,442 |
| none    | 2     | 193,493              | 0                       |

The same version showed three more facts without a model turn. A plugin transform cannot override a limit that the operator config sets. A `providers` key makes OpenCode drop the legacy `provider` key. `opencode models` waits for plugin settlement, and `opencode api get /api/model` does not.

The Claude Code and Codex figures of the Context section come from issue #2717. A batch run with the default limit is not yet measured. Issue #710 holds that check.

## Alternatives

1. **Set the OpenCode limit from a plugin.** Not taken. A plugin transform cannot override a limit of the operator config.
2. **Write the limit to every model without a model list.** Not taken. The config cannot express "at most", so the write could raise a smaller limit.
3. **Change `compaction.buffer`.** Not taken. The buffer is relative to the window, so it needs the same window read.
4. **Start a fresh session at a `contextTokens` value.** Not taken. Issue #2717 puts it out of scope.

## Authors

Andro Marces

## Links

- [Issue #2717: Limit the context of every role with the compaction limit of its CLI](https://github.com/andromarces/agent-loops/issues/2717)
- [OpenCode compaction documentation](https://github.com/anomalyco/opencode/blob/v2.5.1/services/site/src/docs/content/compaction.mdx)
- Code: `src/lib/context-limit.mjs`, `src/agents/opencode-context-limit.mjs`, `src/agents/opencode-limit-report/index.js`, `src/agents/claude.mjs`, `src/agents/codex.mjs`, `src/agents/opencode.mjs`.
- Tests: `tests/cli.context-limit.test.mjs`, `tests/role/index.context-limit.test.mjs`, `tests/batch/context-limit.test.mjs`, and `tests/agents/*.context-limit.test.mjs`.
