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

1. **Fingerprint and refuse on policy runs.** For runs that set `--worker-no-shell` or `--worker-no-browser`, `src/lib/startup-file-guard.mjs` fingerprints every startup file and directory listed below by SHA-256 hash:
   - Before spawning a worker turn, capture the baseline and persist it under `startupFileGuard.pending`.
   - After every worker turn outcome (ok, error, timeout, or cancel), via `src/child-turn.mjs`, compare the current startup paths with `pending`, merge any added, changed, or removed path with its pre-change hash (`null` for absent) into `startupFileGuard.changes`, and clear `pending`. An already-recorded path keeps its original pre-change hash across later turns.
   - Before each later child turn of any role (interactive `src/role/dispatch.mjs`, headless `src/runtime.mjs`, batch children via headless `src/cli.mjs`, `--resume-interrupted`, and `--continue-from` before `runProbeTurn`), settle any `pending` baseline left by a hard-killed worker turn and compare each entry in `changes` against disk.
   - When any recorded path still differs, refuse the dispatch before charging a step or spawning a child. Name only file paths, never file content or hashes, explain what clears the refusal (restore each listed path to its pre-change state, remove an added file, or abort and rerun without `--worker-no-shell` or `--worker-no-browser` if the change is intended), and state that the user or another process can also have made the change because the runtime cannot prove the actor.
   - When every recorded path matches its pre-change hash again, clear `startupFileGuard` and continue.
2. **Canonical executable-key fingerprinting for user-level JSON/JSONC files.** Live measurement showed that Claude Code rewrites `~/.claude.json` in a normal session with no file edits, and concurrent sessions of any CLI can rewrite unrelated keys in user-level config files. Project files are hashed in full. User-level JSON and JSONC config files (`settings.json`, `config.json`, `mcp-config.json`, `lsp-config.json`, `.claude.json`, `opencode.json`, `opencode.jsonc`, and `OPENCODE_CONFIG`) are parsed (stripping optional UTF-8 BOM, and JSONC comments/trailing commas for Copilot and OpenCode files) and hashed canonically over executable keys only (hooks, MCP servers, language servers, plugins, marketplaces, `trustedFolders`, `env`, `statusLine`, `apiKeyHelper`, `otelHeadersHelper`, `awsAuthRefresh`, `awsCredentialExport`, `bashEnv`, `powershellFlags`, `extensions`, `telemetry.headersProvider`, and per-project executable keys inside `~/.claude.json`). An unparseable or non-object user-level JSON/JSONC file fails closed with a message naming only the path. A JSON object holding zero executable keys hashes as absent so a fresh profile file with only session counters does not refuse the next turn.
3. **Fail closed on unreadable paths.** A startup path that cannot be resolved, statted, read, or listed for a reason other than absence (`ENOENT` or `ENOTDIR`) throws `StartupFileGuardError` and refuses the dispatch without charging a step or spawning a child. A missing path is normal state.
4. **Zero impact without policy flags.** A run with neither `--worker-no-shell` nor `--worker-no-browser` and no recorded `startupFileGuard` performs zero startup file reads and writes no guard field to state or transcript. Clean no-op worker turns remove `startupFileGuard` so no empty guard object remains.
5. **Canonical path comparison.** Paths normalize through `realpath` while walking up missing tail segments, so Windows `RUNNER~1` short paths (case-folded on `win32`) and macOS `/var` against `/private/var` resolve to the same guard key even for absent files.
6. **Preserve refusals across resume and continuation.** `--resume-interrupted` keeps `startupFileGuard` in the run state file. Headless runs persist `startupFileGuard` in the transcript only when present, and `earlierStartupFileGuard` validates and restores it on `--continue-from` before `runProbeTurn`.

## Covered startup paths

### GitHub Copilot CLI (`copilot`)

Sources: `copilot help hooks`, `copilot help extensions`, `copilot help config`, `copilot help environment`, `copilot help mcp`, `copilot help lsp`, and `copilot help agents` on Copilot CLI `1.0.130-9`. Project paths are checked in each directory from `cwd` up to the Git top-level directory inclusive. User paths honor `COPILOT_HOME` when set, defaulting to `~/.copilot`.

| Level   | Path                                  | Kind | Documented source                                                                                                                                                                                 |
| ------- | ------------------------------------- | ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| project | `.github/hooks/`                      | dir  | `copilot help hooks` (`*.json` hooks in trusted folders)                                                                                                                                          |
| project | `.github/extensions/`                 | dir  | `copilot help extensions` (`extension.{mjs,cjs,js}`, `extension.json`, helpers)                                                                                                                   |
| project | `.github/agents/`                     | dir  | `copilot help agents` (`hooks` and `mcp-servers` frontmatter)                                                                                                                                     |
| project | `.claude/agents/`                     | dir  | `copilot help agents` (`hooks` and `mcp-servers` frontmatter)                                                                                                                                     |
| project | `.github/copilot/settings.json`       | file | `copilot help hooks`, `copilot help config` (`hooks`, `enabledPlugins`, `extraKnownMarketplaces`, `env`, `statusLine`, `telemetry.headersProvider`, `bashEnv`, `powershellFlags`, `extensions.*`) |
| project | `.github/copilot/settings.local.json` | file | `copilot help config` (repository local settings)                                                                                                                                                 |
| project | `.claude/settings.json`               | file | `copilot help hooks`, `copilot help config` (Claude hooks, plugins, marketplaces read by Copilot)                                                                                                 |
| project | `.claude/settings.local.json`         | file | `copilot help config` (local Claude settings read by Copilot)                                                                                                                                     |
| project | `.mcp.json`                           | file | `copilot help mcp` (workspace MCP servers)                                                                                                                                                        |
| project | `.github/mcp.json`                    | file | `copilot help mcp` (workspace MCP servers)                                                                                                                                                        |
| project | `.github/lsp.json`                    | file | `copilot help lsp` (workspace LSP servers)                                                                                                                                                        |
| user    | `$COPILOT_HOME/hooks/`                | dir  | `copilot help hooks` (personal hooks, run in every repository)                                                                                                                                    |
| user    | `$COPILOT_HOME/extensions/`           | dir  | `copilot help extensions` (personal extensions)                                                                                                                                                   |
| user    | `$COPILOT_HOME/installed-plugins/`    | dir  | `copilot help config` (installed plugins carrying hooks, extensions, MCP, LSP, agents)                                                                                                            |
| user    | `$COPILOT_HOME/agents/`               | dir  | `copilot help agents` (personal custom agents)                                                                                                                                                    |
| user    | `$COPILOT_HOME/settings.json`         | file | `copilot help hooks`, `copilot help config` (user settings)                                                                                                                                       |
| user    | `$COPILOT_HOME/config.json`           | file | `copilot help config` (`trustedFolders`, installed plugins, marketplaces)                                                                                                                         |
| user    | `$COPILOT_HOME/mcp-config.json`       | file | `copilot help mcp` (user MCP servers)                                                                                                                                                             |
| user    | `$COPILOT_HOME/lsp-config.json`       | file | `copilot help lsp` (user LSP servers)                                                                                                                                                             |

`copilot help config` states that personal `~/.claude/skills`, `~/.claude/agents`, and `~/.claude/settings.json` are not read by Copilot CLI.

### Claude Code (`claude`)

Project paths are checked from `cwd` up to the Git top-level directory inclusive. User paths honor `CLAUDE_CONFIG_DIR` when set, defaulting to `~/.claude` (and `~/.claude.json` when unset).

| Level   | Path                                                                                          | Kind | Purpose                                                                                                                                                                   |
| ------- | --------------------------------------------------------------------------------------------- | ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| project | `.claude/settings.json`                                                                       | file | Hooks (`SessionStart`, etc.), `statusLine`, `apiKeyHelper`, plugins, `env`                                                                                                |
| project | `.claude/settings.local.json`                                                                 | file | Local project settings                                                                                                                                                    |
| project | `.mcp.json`                                                                                   | file | Workspace MCP servers                                                                                                                                                     |
| project | `.claude/agents/`                                                                             | dir  | Custom agents with `hooks` / `mcpServers` frontmatter                                                                                                                     |
| user    | `$CLAUDE_CONFIG_DIR/settings.json`                                                            | file | User hooks, `statusLine`, `apiKeyHelper`, plugins, `env`                                                                                                                  |
| user    | `$CLAUDE_CONFIG_DIR/settings.local.json`                                                      | file | User local settings                                                                                                                                                       |
| user    | `~/.claude.json` (or `$CLAUDE_CONFIG_DIR/.claude.json`)                                       | file | User-level MCP servers                                                                                                                                                    |
| user    | `$CLAUDE_CONFIG_DIR/plugins/installed_plugins.json`, `known_marketplaces.json`, `config.json` | file | Installed plugin manifests and marketplace configuration                                                                                                                  |
| user    | `$CLAUDE_CONFIG_DIR/plugins/cache/`, `marketplaces/`, `repos/`                                | dir  | Installed plugin code, hooks, MCP, and LSP trees (CLI sync/cache metadata such as `signed-required-list.json`, `store/`, `synced/`, and `.last_inuse_sweep` are excluded) |
| user    | `$CLAUDE_CONFIG_DIR/agents/`                                                                  | dir  | User custom agents                                                                                                                                                        |

### OpenCode (`opencode`)

Project paths are checked from `cwd` up to the Git top-level directory inclusive. User paths check `$XDG_CONFIG_HOME/opencode` (default `~/.config/opencode`), `$OPENCODE_CONFIG_DIR` when set, and `$OPENCODE_CONFIG` when set.

| Level   | Path                                                        | Kind     | Purpose                                        |
| ------- | ----------------------------------------------------------- | -------- | ---------------------------------------------- |
| project | `opencode.json`, `opencode.jsonc`                           | file     | Project config (`plugin`, `mcp` local servers) |
| project | `.opencode/opencode.json`, `.opencode/opencode.jsonc`       | file     | Nested project config                          |
| project | `.opencode/plugins/`, `.opencode/plugin/`                   | dir      | Project startup plugins (live-probed)          |
| project | `.opencode/tools/`, `.opencode/tool/`                       | dir      | Project custom JS/TS tools                     |
| user    | `$XDG_CONFIG_HOME/opencode/opencode.json`, `opencode.jsonc` | file     | Global config                                  |
| user    | `$XDG_CONFIG_HOME/opencode/plugins/`, `plugin/`             | dir      | Global startup plugins                         |
| user    | `$XDG_CONFIG_HOME/opencode/tools/`, `tool/`                 | dir      | Global custom tools                            |
| user    | `$OPENCODE_CONFIG_DIR/...` (same entries)                   | file/dir | Override config directory when set             |
| user    | `$OPENCODE_CONFIG`                                          | file     | Explicit config file override when set         |

## Live probes (2026-12-25)

Environment:

- OS: Windows 11 Pro Insider Preview (`10.0.26320`, build `26320`, x64)
- Node: `v27.0.0-alpha.0.5.0`
- GitHub Copilot CLI: `1.0.130-9` (`--model auto`, `GH_TOKEN` and `GITHUB_TOKEN` unset, normal profile, isolated `AGENT_LOOP_RUNS_ROOT`)
- Claude Code: `2.1.358` (`claude-opus-5-6`)
- OpenCode: `v0.0.0-dev-1611` (`opencode-go/deepseek-v4.1-flash`)

| Probe                                                 | CLI and model                                                                           | Setup                                                                                                                                                                                                                                                                                       | Result                                                                                                                                                                                                                                                                    |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Copilot extension control                             | Copilot `1.0.130-9` (`mai-code-2-flash`)                                                | Disposable repo, `--trust-folder`, `--allow-all --deny-tool shell --excluded-tools lsp extensions_manage extensions_reload dynamic_workflows_manage run_dynamic_workflow computer-use-exec_js`, `GITHUB_COPILOT_PROMPT_MODE_EXTENSIONS=true`, `.github/extensions/startprobe/extension.mjs` | Exit 0; extension started and wrote `git version 2.56.1.windows.1` to marker file.                                                                                                                                                                                        |
| Copilot hook control                                  | Copilot `1.0.130-9` (`mai-code-2-flash`)                                                | Disposable repo, `--trust-folder`, same deny/exclude flags, `.github/hooks/p.json` `sessionStart` command                                                                                                                                                                                   | Exit 0; hook started and wrote `COPILOT-HOOK-CTRL-RAN` to marker file.                                                                                                                                                                                                    |
| Copilot guarded `role dispatch` (`--worker-no-shell`) | Copilot `1.0.130-9` (`gpt-6.1-terra`, `mai-code-2-flash`)                               | Disposable repo, isolated `AGENT_LOOP_RUNS_ROOT`, worker wrote `.github/hooks/p.json` via `apply_patch` on turn 2                                                                                                                                                                           | Turn 3 refused (exit 1), charged no step (`stepsUsed` stayed 2), named only `.github/hooks/p.json` with no content, included the actor disclaimer, and wrote no marker. After deleting `.github/hooks/p.json`, turn 4 cleared the refusal and dispatched (`stepsUsed` 3). |
| Claude Code hook probe                                | Claude Code `2.1.358` (`claude-opus-5-6`)                                               | Disposable repo, `.claude/settings.json` `SessionStart` hook, `--disallowedTools` holding all 13 `CLAUDE_NO_SHELL_DENY_TOOLS`                                                                                                                                                               | Exit 0; `SessionStart` hook ran and wrote `CLAUDE-HOOK-RAN` to marker file. Gap confirmed; adapter covered.                                                                                                                                                               |
| OpenCode plugin probe                                 | OpenCode `v0.0.0-dev-1611` (`opencode-go/deepseek-v4.1-flash`)                          | Disposable repo, `.opencode/plugins/probe.js` and `.opencode/plugin/probe.js`, `--standalone --format json --agent build` with `NO_SHELL_CONFIG`                                                                                                                                            | Exit 0; both plugins ran at startup and wrote `OPENCODE-PLUGINS-RAN` and `OPENCODE-PLUGIN-RAN`. Gap confirmed; adapter covered.                                                                                                                                           |
| User-level file rewrite hash check                    | Copilot `1.0.130-9`, Claude Code `2.1.358`, OpenCode `v0.0.0-dev-1611`                  | Single no-edit session of each CLI comparing user-level config files by SHA-256 only                                                                                                                                                                                                        | Copilot and OpenCode rewrote zero tracked user-level config files; Claude Code rewrote `~/.claude.json` (`e9adefef9edd` to `a33bbde58d11`) and plugin sync/cache files inside `~/.claude/plugins/` (`signed-required-list.json`, `store/`, `synced/`).                    |
| Live two-turn `--worker-no-shell` runs                | Copilot `1.0.130-9` (`--model auto`), Claude Code `2.1.358`, OpenCode `v0.0.0-dev-1611` | Disposable repos, normal installed profiles, no startup file edits, `role dispatch` turns 1 and 2                                                                                                                                                                                           | All three CLIs completed both turns (exit 0, `stepsUsed: 2`, `startupFileGuard` absent after turn 2).                                                                                                                                                                     |

No live probe wrote to the real user profile (`~/.copilot`, `~/.claude`, or `~/.config/opencode`). User-level Copilot hook and extension live checks did not run; unit tests cover user-level paths under isolated temporary directories (`COPILOT_HOME`, `CLAUDE_CONFIG_DIR`, `XDG_CONFIG_HOME`).

## Known limits

- **Same-turn load.** A file loaded during the same turn that wrote it is outside this decision and covered by tool exclusions where available (for example `extensions_reload` on Copilot).
- **Operator-configured hook script edit.** A script that an operator-installed hook already names, and that a worker turn edits, is outside the startup file path list and remains a stated limit.
- **Hard kill mid-turn.** A hard kill stops the second fingerprint from running inside that turn; the pre-spawn `pending` baseline stored in state lets the next dispatch detect the change before spawning a child.
- **Actor attribution.** The runtime cannot prove whether a worker turn, the user, or another process made a detected change, so refusals state that possibility.
- **CLI updates.** A future CLI release that adds a new startup path requires updating `startupFilePaths` in `src/lib/startup-file-guard.mjs`.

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
- Implementation: `src/lib/startup-file-guard.mjs`, `src/child-turn.mjs`, `src/role/dispatch.mjs`, `src/runtime.mjs`, `src/lib/transcript.mjs`, `src/lib/continuation.mjs`, `src/cli.mjs`
- Tests: `tests/lib/startup-file-guard.test.mjs`, `tests/role/index.startup-file-guard.test.mjs`
- Docs: [Child dispatch reference](../docs/reference/role.md), [Batch reference](../docs/reference/batch.md), [Starting a run](../docs/orchestrator/starting-a-run.md), `src/help.mjs`
- [ADR Index](README.md)
