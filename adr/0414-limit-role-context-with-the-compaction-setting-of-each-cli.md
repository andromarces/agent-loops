# 0414. Limit the context of every role with the compaction setting of its CLI

## Status

partially-superseded

Superseded by [ADR 0426: Refuse worktree removal on OpenCode no-shell build turns](0426-refuse-worktree-removal-on-opencode-no-shell-build-turns.md):

- Decision 13, one statement: a turn with no private temporary directory runs with no limit. It no longer holds for an OpenCode worker `build` turn under `--worker-no-shell`. That turn stops. It holds for every other turn.

Every other part of this ADR remains in force.

## Supersedes

This ADR partially supersedes two ADRs.

- [ADR 0245: Hold the OpenCode runtime permission rules in an agent entry](0245-hold-the-opencode-runtime-permission-rules-in-an-agent-entry.md), for one clause of decision 4. The clause says that a turn without the flag carries no `OPENCODE_CONFIG_CONTENT`.
- [ADR 0259: Deny automation and session routes on OpenCode no-shell workers](0259-deny-automation-and-session-routes-on-opencode-no-shell-workers.md), for one statement of its Context and decision 5. The statement says that a worker turn without a policy flag carries no runtime entry.

A turn under a context limit carries that value with a plugin entry. The agent entry rules of both ADRs stay in force.

## Date

2026-12-28

## Context

Nothing limited the context of a role. ADR 0255 records context use and recovers from a failure, but it does not stop growth. Issue #2717 reports a median of 206,095 tokens for a headless orchestrator, and 274,961 tokens for a worker.

Claude Code and Codex each take a compaction setting. Claude Code 2.1.358 with a limit of 100,000 compacted near 75,000 tokens. Codex with a limit of 60,000 compacted near 56,000 tokens. OpenCode starts compaction at the model window minus `compaction.buffer`, so only the model window can set its limit.

## Decision

1. **Add one flag.** `--context-limit-tokens <n|off>` applies to the headless command, `role` init, and `batch start`. It covers every role of the run. The default is 200,000, and the minimum is 100,000, which is the Claude Code minimum. Any other value is refused before any turn or state write.
2. **Store the value and whether the flag named it.** `--continue-from`, `batch resume`, and later `role` calls keep the stored value and its named mark. A flag named on `--continue-from` replaces it. A record from an earlier version takes the default. A later `role` call that names another value is refused, and a batch passes only a named flag to its loops.
3. **Claude Code takes an environment variable.** The adapter sets `CLAUDE_CODE_AUTO_COMPACT_WINDOW` in the child environment. An operator value of the variable wins over the default, and loses to a named flag, with one exception under Known limits. Windows reads the variable names in any case. An older CLI ignores the variable.
4. **A nested Claude turn reads no window of its outer run.** The adapter also sets `AGENT_LOOP_CLAUDE_COMPACT_WINDOW`, which holds the set window and the operator value that it replaced. An inner run treats a window that equals that set window as unset, and restores the operator value. A window with no matching marker is an operator value.
5. **Codex takes a configuration override.** The adapter passes `-c model_auto_compact_token_limit=<n>`. It replaces the value of the Codex config. The value is on the command line only, so a nested run inherits none.
6. **OpenCode takes a runtime plugin.** The turn process loads one plugin that lowers `limit.input`. The new value is the smaller of the effective input limit and the run limit. The plugin changes no other key, never raises a value, and skips a model with no known window. The adapter starts no other OpenCode process for the limit.
7. **The plugin uses the hooks of its runtime.** It uses `ctx.provider.transform` and `ctx.model.transform`, and `ctx.catalog.transform` in OpenCode 2.0.0 to 2.0.3. A hook that the runtime lacks is skipped without an error. The provider hook lowers a source model before an alias copies it.
8. **The inline config keeps its content.** The adapter adds the plugin directory as the last `plugins` entry. Every other key and plugin entry stays, JSONC included. Decision 9 states the one removal. Read-only turns and policy worker turns already replace the operator inline config, and that stays.
9. **A nested OpenCode turn loads no plugin of its outer run.** The adapter removes each such `plugins` entry from the inherited inline config. It does so for every turn type, for `off`, and for the session export. It knows an entry by name only: a string in `plugins` whose last path segment is `agent-loop-opencode-limit-` plus six letters or digits. An operator entry with such a name is removed too, and every other entry stays.
10. **A config that cannot take the plugin stays unchanged.** That is an inline config that does not parse as an object, or whose `plugins` is not a list. The turn then has no limit, and the adapter logs one warning with no config content.
11. **The plugin lasts at most as long as the turn directory.** Each turn writes the plugin text, a value of the adapter module, into a new directory under its private temporary directory (ADR 0068). The removal of that directory removes the plugin. A later `role` call removes a turn directory that an abrupt exit left (ADR 0058). A headless or batch run that ends abruptly leaves it, as it leaves every turn file.
12. **A turn loads only its own plugin.** No plugin directory persists as configuration, so the startup-file guard of ADR 0317 takes no new entry. The plugin id holds the limit, because OpenCode loads one plugin for each id.
13. **A plugin that cannot be written does not stop the turn.** The turn runs with no limit, and the adapter logs one warning with the error code. A turn with no private temporary directory also runs with no limit, and logs one warning. A failed write leaves no plugin directory.
14. **Other CLIs warn once.** Copilot CLI, Antigravity, and Muse Code have no known compaction setting. A headless run and a batch warn once at the start and name the roles, fallback reviewer included. A `role` run warns once, at the first call that reaches a state with a role on such a CLI. The state records that.
15. **`off` passes no setting.** The adapters then add nothing. An operator variable stays, and a value of an outer run is removed. Known limits state the equal value case.

## Known limits

- The OpenCode limit covers each model whose final window comes from the catalog, or from the value that the plugin transforms see. It does not cover a value that OpenCode applies from the operator config after those transforms, because no later hook exists. The known cases follow.
  - An explicit `limit.input` in the config stays, also against a named flag.
  - An alias is a model that the config bases on a catalog model, through `modelID` or a legacy `id`. In OpenCode 2.0.4 and 2.5.1, an alias is not covered when its config raises a window from a base at or below the limit.
  - In OpenCode 2.0.0 to 2.0.3, config model limits apply after the plugin. A config-only model is not covered. A window that the config raises from at or below the limit is not covered either.
- In a nested run, a `CLAUDE_CODE_AUTO_COMPACT_WINDOW` equal to the value that the outer run set counts as the value of the outer run. An operator export of that number looks the same. Name the flag on the nested run to set a limit.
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

A probe plugin read the model limit inside each turn. The control turn showed no `limit.input`. A worker, a reviewer, an orchestrator, a no-shell worker, and a resumed worker turn each showed `limit.input` of 100,000. A worker turn that inherited the entry of a removed plugin directory showed the same value.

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
- A loopback `opencode serve` listed a catalog model and two aliases, one with a legacy `id`, each with `limit.input` 100,000.
- An alias with an explicit `limit.input` of 150,000 kept it.

The hooks and the config order of the other versions come from the source of OpenCode 2.0.0, 2.0.4, and 2.5.1. No turn ran on those versions. Issue #710 holds that check.

The Claude Code and Codex figures of the Context section come from issue #2717.

A live batch with the default limit was measured on 2026-12-29 on macOS 27.4 with Node `v27.0.0-alpha.0.5.0`, Claude Code 2.1.358, and Codex `0.181.0-alpha.33`. The batch used source commit `7f5d5145`, and the tables cover its 5 ended loops while 4 loops still ran.

| Role, CLI, and metric                                                                             | Median  | Maximum | #2717 median | #2717 maximum |
| ------------------------------------------------------------------------------------------------- | ------- | ------- | ------------ | ------------- |
| Orchestrator, Claude, `contextTokens`: input of the last request of a turn, cached input included | 88,848  | 107,693 | 206,095      | 356,639       |
| Orchestrator, Claude: highest input of one request per session, cached input included             | 97,953  | 107,693 | not stated   | not stated    |
| Orchestrator, Claude: turns per loop                                                              | 7       | 7       | not stated   | not stated    |
| Worker, Claude (#2717: Claude and OpenCode), `contextTokens`                                      | 118,325 | 155,752 | 274,961      | 767,001       |
| Worker, Claude: highest input of one request per session, cached input included                   | 166,614 | 166,988 | not stated   | not stated    |
| Worker, Claude: turns per loop                                                                    | 3       | 3       | not stated   | not stated    |
| Reviewer, Codex, `contextTokens`                                                                  | none    | none    | none         | none          |
| Reviewer, Codex: highest input of one request per session record (#2717: rollout peak)            | 197,193 | 199,975 | 144,000      | 450,000       |
| Reviewer, Codex: turns per loop                                                                   | 3       | 3       | not stated   | not stated    |
| All roles: charged steps per loop                                                                 | 6       | 6       | not stated   | not stated    |

| Role, CLI, and compaction metric                                                        | Value               |
| --------------------------------------------------------------------------------------- | ------------------- |
| Orchestrator, Claude: compactions over 29 invocations                                   | 0                   |
| Worker, Claude: compactions over 12 invocations                                         | 15, in 9 of them    |
| Worker, Claude: input of the last request before each compaction, cached input included | 155,752 to 166,988  |
| Worker, Claude: `preTokens`, the pre-compaction estimate that Claude Code records       | 167,592 to 177,948  |
| Reviewer, Codex: compactions over 12 invocations                                        | 1                   |
| Reviewer, Codex: input of the last request before the compaction                        | 197,193             |
| Reviewer, Codex: total of that request, input and output                                | 197,671             |
| Reviewer, Codex: total, input and output, of the last request of two sessions           | 200,679 and 200,009 |

The Claude worker and the Codex reviewer compacted before a request input reached 200,000 tokens, and orchestrator compaction was not observed. Issue #2717 covers 25 loops, Claude and OpenCode workers, and another task mix, and it states no step count. These 5 loops ran Claude workers only, so no difference from #2717 is attributed to the limit. No OpenCode role ran in the measured batch, and Codex behavior on a request after the two input-plus-output totals above 200,000 was not observed (#710).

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
- [PR #2777](https://github.com/andromarces/agent-loops/pull/2777)
- [ADR 0058: Remove the turn directory of a dispatch that died mid-turn](0058-remove-the-turn-directory-of-a-dispatch-that-died-mid-turn.md)
- OpenCode source: [the config provider plugin of 2.5.1](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/config/plugin/provider.ts) and [of 2.0.0](https://github.com/anomalyco/opencode/blob/v2.0.0/packages/core/src/config/plugin/provider.ts).
- [OpenCode compaction documentation](https://github.com/anomalyco/opencode/blob/v2.5.1/services/site/src/docs/content/compaction.mdx)
- Code: `src/lib/context-limit.mjs`, `src/agents/opencode-context-limit.mjs`, `src/agents/claude.mjs`, `src/agents/codex.mjs`, `src/agents/opencode.mjs`.
- Tests: `tests/cli.context-limit.test.mjs`, `tests/role/index.context-limit.test.mjs`, `tests/batch/context-limit.test.mjs`, and `tests/agents/*.context-limit.test.mjs`.
