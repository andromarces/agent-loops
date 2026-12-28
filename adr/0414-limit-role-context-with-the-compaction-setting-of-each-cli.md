# 0414. Limit the context of every role with the compaction setting of its CLI

## Status

accepted

## Supersedes

This ADR partially supersedes two ADRs.

- [ADR 0245: Hold the OpenCode runtime permission rules in an agent entry](0245-hold-the-opencode-runtime-permission-rules-in-an-agent-entry.md), for the clause of decision 4 that a turn without the flag carries no `OPENCODE_CONFIG_CONTENT`.
- [ADR 0259: Deny automation and session routes on OpenCode no-shell workers](0259-deny-automation-and-session-routes-on-opencode-no-shell-workers.md), for the statement that a worker turn without a policy flag carries no runtime entry. Its Context and decision 5 hold that statement.

A turn under a context limit carries that value with a plugin entry. The agent entry rules of both ADRs stay in force.

## Date

2026-12-28

## Context

Nothing limited the context of a role. ADR 0255 records context use and recovers from a failure, but it does not stop growth. Issue #2717 reports a median of 206,095 tokens for a headless orchestrator, and 274,961 tokens for a worker.

Claude Code and Codex each take a compaction setting. Claude Code 2.1.358 with a limit of 100,000 compacted near 75,000 tokens. Codex with a limit of 60,000 compacted near 56,000 tokens. OpenCode starts compaction at the model window minus `compaction.buffer`, so only the model window can set its limit.

## Decision

1. **Add one flag.** `--context-limit-tokens <n|off>` applies to the headless command, `role` init, and `batch start`. It covers every role of the run. The default is 200,000, and the minimum is 100,000, which is the Claude Code minimum. Any other value is refused before any turn or state write.
2. **Store the value and whether the flag named it.** `--continue-from`, `batch resume`, and later `role` calls keep the stored value and its named mark. A flag named on `--continue-from` replaces it. A record from an earlier version takes the default. A later `role` call that names another value is refused. A batch passes the flag to its loops only when the operator named it.
3. **Claude Code takes an environment variable.** The adapter sets `CLAUDE_CODE_AUTO_COMPACT_WINDOW` in the child environment. An operator value of the variable wins over the default, and loses to a named flag. Windows reads the variable name in any case. An older CLI ignores the variable.
4. **Codex takes a configuration override.** The adapter passes `-c model_auto_compact_token_limit=<n>`. It replaces the value of the Codex config.
5. **OpenCode takes a runtime plugin.** The turn process loads one plugin whose model transform lowers `limit.input`. The new value is the smaller of the effective input limit and the run limit. The transform changes no other key, never raises a value, and skips a model with no known window. The adapter starts no other OpenCode process for the limit.
6. **The inline config keeps its content.** The adapter adds the plugin directory as the last `plugins` entry. Every other key and plugin entry stays, JSONC included. Read-only turns and policy worker turns already replace the operator inline config, and that stays.
7. **A config that cannot take the plugin stays unchanged.** That is an inline config that does not parse as an object, or whose `plugins` is not a list. The turn then has no limit, and the adapter logs one warning with no config content.
8. **The plugin lasts one turn.** The plugin text is a value of the adapter module. Each turn writes it into a new temporary directory and removes that directory after the turn. No plugin file of an earlier turn loads, so the startup-file guard of ADR 0317 takes no new entry. The plugin id holds the limit, because OpenCode loads one plugin for each id.
9. **Other CLIs warn once.** Copilot CLI, Antigravity, and Muse Code have no known compaction setting. A headless run and a batch warn once at the start and name the roles. A batch also names a fallback reviewer. A `role` run warns once, at the first call with a role on such a CLI, and its state records that.
10. **`off` passes no setting.** The adapters then add nothing, and an operator variable stays.

## Known limits

- An operator `limit.input` in the OpenCode config stays, also against a named flag, and for a model that only that config defines. OpenCode applies config model values after external plugin transforms, and no later plugin hook receives the final value. No smaller limit is raised, and an operator value stays, as for Claude Code.
- A model with no known window keeps its state, and the runtime logs no warning for it.
- The limit has no effect when the operator turned automatic compaction off. OpenCode uses `compaction.auto: false`. Claude Code uses `autoCompactEnabled: false`, `DISABLE_AUTO_COMPACT`, or `DISABLE_COMPACT`. No such switch is known in Codex `0.181.0-alpha.33`.
- OpenCode starts compaction `compaction.buffer` tokens below the window, also below a lowered window.
- A managed OpenCode configuration can set a model limit that wins. The runtime does not detect that case.

## Consequences

- A role of Claude Code, Codex, or OpenCode compacts by default. A detected compaction sends the full rules and the init task again (ADR 0383).
- Batch audit turns, the model probe turns of a continuation, and the parent harness of a `role` run take no limit.
- The flag adds no prompt text.

## Evidence

Live probes ran on macOS 27.4 on 2026-12-29 with OpenCode `v0.0.0-dev-1625` and the model `opencode/iceman-free`. Each probe ran through the adapter in a disposable directory outside every Git work tree, with a disposable OpenCode data directory. The model window was 262,144 tokens.

A probe plugin read the model limit inside each turn. The control turn showed no `limit.input`. A worker, a reviewer, an orchestrator, a no-shell worker, and a resumed worker turn each showed `limit.input` of 100,000.

The compaction turns each read 14 files of about 46 KB, with `experimental.full_codemode` set to `false`.

| Turn    | Limit   | Steps | Peak `contextTokens` | Compactions             |
| ------- | ------- | ----- | -------------------- | ----------------------- |
| control | none    | 17    | 152,151              | 0                       |
| first   | 100,000 | 11    | 78,841               | 1, after 78,841         |
| resumed | 100,000 | 12    | 80,923               | 2, after 80,923, 79,617 |

The same version showed these facts without a model turn.

- A config `limit.input` of 50,000 or 200,000 stayed under a plugin value of 100,000.
- An operator model with `context` and `output` but no `input` was lowered.
- A config-only model with no limit got a default context of 200,000.
- A `plugins` entry kept each legacy `plugin` entry and each operator `plugins` entry.
- An entry that names a directory loaded its `index.js`.
- Of two plugins with one id, only the first ran.

The Claude Code and Codex figures of the Context section come from issue #2717. A batch run with the default limit is not yet measured. Issue #710 holds that check.

## Alternatives

1. **List the models first and write their limits into the config.** Not taken. It starts one more CLI process for each turn, and it needs a parser of CLI output and a merge of both provider config forms.
2. **Write the limit to every model without a model list.** Not taken. The config cannot express "at most", so the write could raise a smaller limit.
3. **Keep one plugin file and register it in the startup-file guard.** Not taken. It adds a file that a worker can edit, and a run with an older baseline would refuse the new file.
4. **Change `compaction.buffer`.** Not taken. The buffer is relative to the window, so it needs the same window read.
5. **Start a fresh session at a `contextTokens` value.** Not taken. Issue #2717 puts it out of scope.

## Authors

Andro Marces

## Links

- [Issue #2717: Limit the context of every role with the compaction limit of its CLI](https://github.com/andromarces/agent-loops/issues/2717)
- [OpenCode compaction documentation](https://github.com/anomalyco/opencode/blob/v2.5.1/services/site/src/docs/content/compaction.mdx)
- Code: `src/lib/context-limit.mjs`, `src/agents/opencode-context-limit.mjs`, `src/agents/claude.mjs`, `src/agents/codex.mjs`, `src/agents/opencode.mjs`.
- Tests: `tests/cli.context-limit.test.mjs`, `tests/role/index.context-limit.test.mjs`, `tests/batch/context-limit.test.mjs`, and `tests/agents/*.context-limit.test.mjs`.
