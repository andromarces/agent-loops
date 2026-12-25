# 0317. Refuse later turns after a startup file change on policy runs

## Status

accepted

## Supersedes

This ADR partially supersedes [ADR 0316](0316-give-a-copilot-worker-full-permissions-by-default.md): the Security effect sentence stating that a later session in the same trusted folder without the exclusion would load a `.github/extensions/` file written during a `--worker-no-shell` or `--worker-no-browser` turn. In force: decisions 1 to 5, the Copilot CLI 1.0.130-9 tool classification table, the dated probe records, all other Security effect bullets, and the alternatives.

## Scope table

| Old ADR                                                               | Replaced part                                                                                                                                                                                                          | Parts in force                                                                                                                                           |
| --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [ADR 0316](0316-give-a-copilot-worker-full-permissions-by-default.md) | The Security effect sentence stating that a later session in the same trusted folder without the exclusion would load a `.github/extensions/` file written during a `--worker-no-shell` or `--worker-no-browser` turn. | Decisions 1 to 5, the Copilot CLI 1.0.130-9 tool classification table, the dated probe records, all other Security effect bullets, and the alternatives. |

## Date

2026-12-25

## Context

On a `--worker-no-shell` or `--worker-no-browser` run, the worker adapter denies model-facing process-launch or browser tools through CLI flags or config (ADR 0243, ADR 0244, ADR 0245, ADR 0250, ADR 0316). File edits remain allowed.

A worker turn can write a startup file that the CLI loads at the start of a later session before the model acts. Tool denials and `--excluded-tools` apply to model tool calls only, not startup loads. Live probes on 2026-12-25 proved the same startup-load gap exists in Copilot CLI (hooks and extensions), Claude Code (settings `SessionStart` hook), and OpenCode (`.opencode/plugins/` and `.opencode/plugin/`).

ADR 0243 leaves operator-installed hooks out of the policy. Switching off all operator hooks would break operator setups, and no per-run CLI or environment switch blocks only turn-written startup files across hooks, extensions, plugins, MCP configs, LSP configs, and settings files.

## Decision

1. **One spawn-point guard across every agent CLI launch.** For runs that set `--worker-no-shell` or `--worker-no-browser`, `invoke()` in `src/child-turn.mjs` calls `src/lib/startup-file-guard.mjs` directly before every `runAgent()` spawn (covering interactive worker and reviewer turns, headless and batch orchestrator/worker/reviewer turns, context-limit retries, missing-session reruns, replacement-session turns, and `--continue-from` probes) and settles after every process exit (ok, error, timeout, or cancel).
   - `src/role/dispatch.mjs` and `src/runtime.mjs` also pre-check before charging a step so a known refusal charges no step.
   - Before spawning any process of a policy run, persist `startupFileGuard.pending` via `onPersist`. On a policy run, a failed write of the pending baseline (state file or strict transcript write) refuses the spawn. Runs without a policy flag keep their existing handling.
   - When one turn launches a second process (retry or replacement), the first process takes its second fingerprint in `finally` before the next spawn checks again.
   - When any recorded path still differs, refuse the spawn naming only file paths (never content or hashes), explain what clears the refusal (restore each listed path to its pre-change state, remove an added file or link, or abort and rerun without `--worker-no-shell` or `--worker-no-browser` if the change is intended), and state that the user or another process can also have made the change because the runtime cannot prove the actor.
2. **Recovery and liveness.** Never settle or clear a `pending` baseline while the previous turn process may still be running (`turnChildMayBeAlive` in `src/lib/turn-tmpdir.mjs`), whatever role resumes.
3. **All configured roles covered.** Capture startup paths for every CLI the run can launch (worker, reviewer, orchestrator, and any configured fallback) among CLIs with a path list: Copilot CLI, Claude Code, and OpenCode. `codex` and `agy` have no path list (stated under Known limits).
4. **Links keyed by read path.** Every entry is keyed by the path the CLI reads, not its resolved target (canonicalizing only the base prefix to normalize Windows `RUNNER~1` short paths and macOS `/var` against `/private/var`). Symlink fingerprints cover both the link text and the content behind it (with cycle protection). Removing a newly added symlink clears the refusal.
5. **User-level JSON/JSONC denylist with strict parsing.** User-level JSON and JSONC files hash the full parsed object except a short documented `NON_EXEC_KEYS` list of non-executable UI, model, and account keys, so unknown keys fail closed. `~/.claude.json` is the one exception: because Claude Code rewrites extensive session state into it on every session, it retains the executable-key allowlist (`CLAUDE_JSON_EXEC_KEYS` and per-project executable keys). Of Copilot's `trustedFolders`, only entries covering the run work tree count. `parseStrictJson` rejects unterminated block comments, unterminated strings, and trailing tokens, failing closed naming only the path. A JSON object holding zero tracked keys hashes as absent.
6. **Active-only plugin caches.** Plugin cache directories (`~/.claude/plugins/cache`, `CLAUDE_CODE_PLUGIN_CACHE_DIR`, `~/.copilot/installed-plugins`) fingerprint only active plugin directories named by the CLI install record (`installed_plugins.json` or `config.json`), before or after the turn. Removing an unreferenced old version directory produces no change. Claude Code's per-process `.in_use/<pid>` lock folders inside `cache/` and `synced/`, and sync bookkeeping files (`.last-complete-round`, `.marketplaces.json`, `*.meta.json`), are skipped.
7. **Fail closed on unreadable paths and zero impact without policy flags.** Any non-absence read, stat, list, resolve, or parse error throws `StartupFileGuardError`. Runs with neither `--worker-no-shell` nor `--worker-no-browser` and no recorded `startupFileGuard` perform zero startup file reads and write no guard field. Clean no-op turns remove `startupFileGuard`.
8. **Preserve refusals across resume and continuation.** `--resume-interrupted` keeps `startupFileGuard` in `state.json`. Headless runs persist `startupFileGuard` in the transcript only when present, and `earlierStartupFileGuard` validates and restores it on `--continue-from` before `runProbeTurn`.

## Covered startup paths (`STARTUP_PATH_SPECS`)

### GitHub Copilot CLI (`copilot`)

Sources: `copilot help hooks`, `copilot help extensions`, `copilot help config`, `copilot help environment`, `copilot help mcp`, `copilot help lsp`, and `copilot help agents` on Copilot CLI `1.0.130-9`. Project paths are checked from `cwd` up to the Git top-level directory inclusive. User paths honor `COPILOT_HOME` (default `~/.copilot`).

| Scope      | Path                                                                                         | Kind | Source                    |
| ---------- | -------------------------------------------------------------------------------------------- | ---- | ------------------------- |
| project    | `.github/hooks/`                                                                             | dir  | `copilot help hooks`      |
| project    | `.github/extensions/`                                                                        | dir  | `copilot help extensions` |
| project    | `.github/agents/`                                                                            | dir  | `copilot help agents`     |
| project    | `.claude/agents/`                                                                            | dir  | `copilot help agents`     |
| project    | `.github/copilot/settings.json`                                                              | file | `copilot help config`     |
| project    | `.github/copilot/settings.local.json`                                                        | file | `copilot help config`     |
| project    | `.claude/settings.json`                                                                      | file | `copilot help hooks`      |
| project    | `.claude/settings.local.json`                                                                | file | `copilot help config`     |
| project    | `.mcp.json`                                                                                  | file | `copilot help mcp`        |
| project    | `.github/mcp.json`                                                                           | file | `copilot help mcp`        |
| project    | `.github/lsp.json`                                                                           | file | `copilot help lsp`        |
| user       | `$COPILOT_HOME/hooks/`                                                                       | dir  | `copilot help hooks`      |
| user       | `$COPILOT_HOME/extensions/`                                                                  | dir  | `copilot help extensions` |
| user       | `$COPILOT_HOME/installed-plugins/` (active entries only)                                     | dir  | `copilot help config`     |
| user       | `$COPILOT_HOME/agents/`                                                                      | dir  | `copilot help agents`     |
| user       | `$COPILOT_HOME/settings.json` (`copilot-settings` profile)                                   | file | `copilot help config`     |
| user       | `$COPILOT_HOME/config.json` (`copilot-config` profile, `trustedFolders` scoped to work tree) | file | `copilot help config`     |
| user       | `$COPILOT_HOME/mcp-config.json` (`copilot-mcp` profile)                                      | file | `copilot help mcp`        |
| user       | `$COPILOT_HOME/lsp-config.json` (`copilot-lsp` profile)                                      | file | `copilot help lsp`        |
| config-ref | Local `extraKnownMarketplaces` directories in loaded settings                                | dir  | `copilot help config`     |

`copilot help config` states that personal `~/.claude/skills`, `~/.claude/agents`, and `~/.claude/settings.json` are not read by Copilot CLI.

### Claude Code (`claude`)

Project paths are checked from `cwd` up to the Git top-level directory inclusive. User paths honor `CLAUDE_CONFIG_DIR` (default `~/.claude`, with `~/.claude.json` when unset).

| Scope      | Path                                                                                                                                                                 | Kind     | Source                            |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | --------------------------------- |
| project    | `.claude/settings.json`                                                                                                                                              | file     | Claude Code settings docs         |
| project    | `.claude/settings.local.json`                                                                                                                                        | file     | Claude Code settings docs         |
| project    | `.mcp.json`                                                                                                                                                          | file     | Claude Code MCP docs              |
| project    | `.claude/agents/`                                                                                                                                                    | dir      | Claude Code subagents docs        |
| project    | `.claude/skills/`, `.agents/skills/`                                                                                                                                 | dir      | Claude Code skills docs           |
| user       | `$CLAUDE_CONFIG_DIR/settings.json`, `settings.local.json` (`claude-settings` profile)                                                                                | file     | Claude Code settings docs         |
| user       | `~/.claude.json` or `$CLAUDE_CONFIG_DIR/.claude.json` (`claude-json` allowlist exception)                                                                            | file     | Claude Code MCP docs              |
| user       | `$CLAUDE_CONFIG_DIR/agents/`                                                                                                                                         | dir      | Claude Code subagents docs        |
| user       | `$CLAUDE_CONFIG_DIR/skills/`                                                                                                                                         | dir      | Claude Code skills docs           |
| user       | `$CLAUDE_CONFIG_DIR/plugins/installed_plugins.json`, `known_marketplaces.json`, `config.json`                                                                        | file     | Claude Code plugins docs          |
| user       | `$CLAUDE_CONFIG_DIR/plugins/cache/` (active entries only; `.in_use/` skipped)                                                                                        | dir      | Claude Code plugins docs          |
| user       | `$CLAUDE_CONFIG_DIR/plugins/marketplaces/`, `repos/`                                                                                                                 | dir      | Claude Code plugins docs          |
| user       | `$CLAUDE_CONFIG_DIR/plugins/synced/` (`.in_use/`, `.last-complete-round`, `.marketplaces.json`, `*.meta.json` skipped)                                               | dir      | Claude Code plugins docs          |
| env        | `CLAUDE_CODE_PLUGIN_DIRS`                                                                                                                                            | dir      | Claude Code plugins docs          |
| env        | `CLAUDE_CODE_PLUGIN_CACHE_DIR` (active entries only; `.in_use/` skipped)                                                                                             | dir      | Claude Code plugins docs          |
| env        | `CLAUDE_CODE_PLUGIN_SEED_DIR`                                                                                                                                        | dir      | Claude Code plugins docs          |
| machine    | `/Library/Application Support/ClaudeCode` (macOS), `/etc/claude-code` (Linux), `%ProgramFiles%\ClaudeCode` (Windows): `managed-settings.json`, `managed-settings.d/` | file/dir | Claude Code managed settings docs |
| config-ref | Local marketplace directories in `known_marketplaces.json` and `extraKnownMarketplaces`                                                                              | dir      | Claude Code plugins docs          |

### OpenCode (`opencode`)

Ancestor paths are checked from `cwd` all the way up to the filesystem root (including ancestors above the Git root). User paths check `$XDG_CONFIG_HOME/opencode` (default `~/.config/opencode`) and `$OPENCODE_CONFIG_DIR`.

| Scope      | Path                                                                                                                                                                                      | Kind     | Source                      |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | --------------------------- |
| ancestors  | `opencode.json`, `opencode.jsonc`, `.opencode/opencode.json`, `.opencode/opencode.jsonc`                                                                                                  | file     | OpenCode config docs        |
| ancestors  | `.opencode/plugins/`, `.opencode/plugin/`                                                                                                                                                 | dir      | OpenCode plugins docs       |
| ancestors  | `.opencode/tools/`, `.opencode/tool/`                                                                                                                                                     | dir      | OpenCode tools docs         |
| user       | `$XDG_CONFIG_HOME/opencode/opencode.json`, `opencode.jsonc` (`opencode-config` profile)                                                                                                   | file     | OpenCode config docs        |
| user       | `$XDG_CONFIG_HOME/opencode/plugins/`, `plugin/`, `tools/`, `tool/`                                                                                                                        | dir      | OpenCode plugins/tools docs |
| env        | `$OPENCODE_CONFIG_DIR/...` (same entries), `$OPENCODE_CONFIG` (`opencode-config` profile)                                                                                                 | file/dir | OpenCode config docs        |
| machine    | `/Library/Application Support/opencode` (macOS), `/etc/opencode` (Linux), `%ProgramData%\opencode` (Windows): `opencode.json`, `opencode.jsonc`, `plugins/`, `plugin/`, `tools/`, `tool/` | file/dir | OpenCode config docs        |
| config-ref | Local `plugin` / `plugins` entries (relative, absolute, or `file://`) in loaded OpenCode configs                                                                                          | auto     | OpenCode plugins docs       |

## Live probes (2026-12-25)

Environment:

- OS: Windows 11 Pro Insider Preview (`10.0.26320`, build `26320`, x64)
- Node: `v27.0.0-alpha.0.5.0`
- GitHub Copilot CLI: `1.0.130-9` (`--model auto`, `GH_TOKEN` and `GITHUB_TOKEN` unset, normal profile, isolated `AGENT_LOOP_RUNS_ROOT`)
- Claude Code: `2.1.358` (`claude-opus-5-6`)
- OpenCode: `v0.0.0-dev-1611` (`opencode-go/deepseek-v4.1-flash`)

| Probe                                                              | CLI and model                                                                           | Setup                                                                                                                                                                                                                                                                                     | Result                                                                                                                                                                                                                                                 |
| ------------------------------------------------------------------ | --------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Copilot extension control (`--worker-no-shell` flags)              | Copilot `1.0.130-9` (`mai-code-2-flash`)                                                | Disposable repo, `--trust-folder`, `GITHUB_COPILOT_PROMPT_MODE_EXTENSIONS=true`, `--allow-all --deny-tool shell --excluded-tools lsp extensions_manage extensions_reload dynamic_workflows_manage run_dynamic_workflow computer-use-exec_js`, `.github/extensions/extprobe/extension.mjs` | Exit 0; wrote `git version 2.56.1.windows.1`.                                                                                                                                                                                                          |
| Copilot extension control (`--worker-no-browser` flags)            | Copilot `1.0.130-9` (`mai-code-2-flash`)                                                | Disposable repo, `--trust-folder`, `GITHUB_COPILOT_PROMPT_MODE_EXTENSIONS=true`, `--allow-all --excluded-tools` (14 names), `.github/extensions/extprobe/extension.mjs`                                                                                                                   | Exit 0; wrote `git version 2.56.1.windows.1`.                                                                                                                                                                                                          |
| Copilot hook control (`--worker-no-shell` flags)                   | Copilot `1.0.130-9` (`mai-code-2-flash`)                                                | Disposable repo, `--trust-folder`, `--allow-all --deny-tool shell` + 6 exclusions, `.github/hooks/p.json` `sessionStart`                                                                                                                                                                  | Exit 0; wrote `HOOK-RAN`.                                                                                                                                                                                                                              |
| Copilot guarded `role dispatch` (extension, `--worker-no-shell`)   | Copilot `1.0.130-9` (`--model auto`)                                                    | Disposable repo, `GITHUB_COPILOT_PROMPT_MODE_EXTENSIONS=true`, worker created `.github/extensions/extprobe/extension.mjs` on turn 1                                                                                                                                                       | Turn 2 refused (exit 1, `stepsUsed` stayed 1, marker absent, path named, actor disclaimer and clear hint present).                                                                                                                                     |
| Copilot guarded `role dispatch` (extension, `--worker-no-browser`) | Copilot `1.0.130-9` (`--model auto`)                                                    | Disposable repo, `GITHUB_COPILOT_PROMPT_MODE_EXTENSIONS=true`, worker created `.github/extensions/extprobe/extension.mjs` on turn 1                                                                                                                                                       | Turn 2 refused (exit 1, `stepsUsed` stayed 1, marker absent, path named, actor disclaimer and clear hint present).                                                                                                                                     |
| Copilot guarded `role dispatch` (hook, `--worker-no-shell`)        | Copilot `1.0.130-9` (`--model auto`)                                                    | Disposable repo, worker created `.github/hooks/p.json` on turn 1                                                                                                                                                                                                                          | Turn 2 refused (exit 1, `stepsUsed` stayed 1, marker absent, path named, actor disclaimer and clear hint present).                                                                                                                                     |
| Claude Code hook probe                                             | Claude Code `2.1.358` (`claude-opus-5-6`)                                               | Disposable repo, `.claude/settings.json` `SessionStart` hook, all 13 `CLAUDE_NO_SHELL_DENY_TOOLS` denied                                                                                                                                                                                  | Exit 0; wrote `CLAUDE-HOOK-RAN`. Gap confirmed; adapter covered.                                                                                                                                                                                       |
| OpenCode plugin probe                                              | OpenCode `v0.0.0-dev-1611` (`opencode-go/deepseek-v4.1-flash`)                          | Disposable repo, `.opencode/plugins/probe.js` and `.opencode/plugin/probe.js`, `--standalone --agent build` with `NO_SHELL_CONFIG`                                                                                                                                                        | Exit 0; both wrote markers. Gap confirmed; adapter covered.                                                                                                                                                                                            |
| User-level file rewrite hash check                                 | Copilot `1.0.130-9`, Claude Code `2.1.358`, OpenCode `v0.0.0-dev-1611`                  | Single no-edit session comparing user-level config files by SHA-256 only                                                                                                                                                                                                                  | Copilot and OpenCode rewrote zero tracked user-level config files; Claude Code rewrote `~/.claude.json` (`e9adefef9edd` to `a33bbde58d11`) and plugin sync/cache files inside `~/.claude/plugins/` (`signed-required-list.json`, `store/`, `synced/`). |
| Concurrent two-turn `--worker-no-shell` runs                       | Copilot `1.0.130-9` (`--model auto`), Claude Code `2.1.358`, OpenCode `v0.0.0-dev-1611` | Disposable repos, normal profiles, one sibling session of the same CLI running concurrently on the host                                                                                                                                                                                   | All three CLIs completed both turns (exit 0, `stepsUsed: 2`, `startupFileGuard` absent after turn 2) after excluding Claude Code's `.in_use/<pid>` markers.                                                                                            |

No live probe wrote to the real user profile (`~/.copilot`, `~/.claude`, or `~/.config/opencode`). User-level Copilot hook and extension mutation live checks did not run; unit tests cover user-level paths under isolated temporary directories.

## Known limits

- **Unsupported path lists (`codex`, `agy`).** `codex` and `agy` have no startup file path list and contribute zero paths.
- **Same-turn load.** A file loaded during the same turn that wrote it is outside this decision and covered by tool exclusions where available (for example `extensions_reload` on Copilot).
- **Operator-configured hook script edit.** A script that an operator-installed hook already names, and that a worker turn edits, is outside the startup file path list and remains a stated limit.
- **Plugin update during a turn.** A CLI plugin update during a turn changes `installed_plugins.json` or `config.json` and refuses the next turn.
- **Hard kill mid-turn.** A hard kill stops the second fingerprint from running inside that turn; the pre-spawn `pending` baseline stored in state lets the next dispatch detect the change once the previous turn process is proven dead.
- **Actor attribution.** The runtime cannot prove whether a worker turn, the user, or another process made a detected change, so refusals state that possibility.
- **CLI updates.** A future CLI release that adds a new startup path requires updating `STARTUP_PATH_SPECS` in `src/lib/startup-file-guard.mjs`.

## Alternatives

1. **Disable all hooks or extensions on policy runs.** Rejected: ADR 0243 keeps operator-installed hooks out of the policy, and CLI flags such as `--bare` or `disableAllHooks` disable operator setups.
2. **Exclude more model tools only.** Rejected: live probes proved `--deny-tool shell` and `--excluded-tools` do not block startup loads of hooks, extensions, or plugins.
3. **Warn without refusing.** Rejected: a later turn would still execute the startup file before the model acts.

## Authors

Andro Marces

## Links

- [Issue #2534](https://github.com/andromarces/agent-loops/issues/2534)
- [Pull request #2538](https://github.com/andromarces/agent-loops/pull/2538)
- [ADR 0243](0243-deny-the-shell-of-a-worker-turn-on-an-opt-in-run.md)
- [ADR 0244](0244-restrict-browser-access-of-a-worker-turn-on-an-opt-in-run.md)
- [ADR 0245](0245-hold-the-opencode-runtime-permission-rules-in-an-agent-entry.md)
- [ADR 0250](0250-enforce-the-browser-policy-on-opencode-workers.md)
- [ADR 0316](0316-give-a-copilot-worker-full-permissions-by-default.md)
- Implementation: `src/lib/startup-file-guard.mjs`, `src/lib/turn-tmpdir.mjs`, `src/child-turn.mjs`, `src/role/dispatch.mjs`, `src/runtime.mjs`, `src/lib/transcript.mjs`, `src/lib/continuation.mjs`, `src/cli.mjs`
- Tests: `tests/lib/startup-file-guard.test.mjs`, `tests/role/index.startup-file-guard.test.mjs`
- Docs: [Child dispatch reference](../docs/reference/role.md), [Batch reference](../docs/reference/batch.md), [Starting a run](../docs/orchestrator/starting-a-run.md), `src/help.mjs`
- [ADR Index](README.md)
