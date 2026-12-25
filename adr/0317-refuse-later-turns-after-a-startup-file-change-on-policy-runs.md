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

1. **One immutable baseline per policy run.** A run that sets `--worker-no-shell` or `--worker-no-browser` captures one SHA-256 fingerprint of the startup paths after the runtime finishes its own start-time work-tree writes (such as copying ignored local files into a linked work tree) and before its first agent process, then stores it once in `startupFileGuard`:
   - Interactive (`role dispatch`): inside `applyInitSideEffects` after copying ignored local files and before archiving the prior state, publishing the session entry, writing `state.json`, or charging a step.
   - Headless and batch (`src/cli.mjs` and `src/runtime.mjs`): inside `runLoop()` after `copyIntoWorkTree` and before the first agent process, persisted strictly via `onStartupFileGuardInit` into the transcript write before the first agent process, outside every mutation check.
   - When that initial read or write fails, the run does not start and no step is charged.
   - The baseline never changes and is never cleared.
2. **Compare directly before every agent process.**
   - `src/role/dispatch.mjs` and `src/runtime.mjs` compare the current startup files against the baseline before charging a step, so a difference found before a turn charges no step.
   - `invoke()` in `src/child-turn.mjs` compares directly before every `runAgent()` spawn (covering worker, reviewer, orchestrator, context-limit retries, missing-session reruns, replacement-session turns, and `--continue-from` probes). A difference caused by the operator's `--test-cmd` inside a reviewer turn is caught at the reviewer spawn, and that step stays charged because the turn already started.
   - `opencode session export --standalone` runs only after the same compare through `options.checkStartupFiles`. On a difference or check error, the adapter skips the export with a warning and keeps the turn result (with `resolvedModel` unset).
   - On refusal, the message names only the changed paths (never content or hashes), states that the user or another process can also have made the change, and tells the caller how to clear it: restore each listed path to its baseline state (remove an added file or link), or abort and rerun without `--worker-no-shell` or `--worker-no-browser` if the change is intended.
3. **Preserve the baseline across resume and continuation.** `--resume-interrupted` keeps `startupFileGuard` in `state.json` untouched; a late write after a hard kill is caught by the next compare. `--continue-from` validates and loads `startupFileGuard` unchanged before any probe, resolving the Git root via `readTopLevel` only when a policy flag or stored baseline is present so subdirectory continuations detect root-level changes while runs without either flag make zero new Git reads. A continued policy run whose earlier transcript or state file holds no baseline is refused before any probe and with no step charged; the message tells the caller to start a new run. A failed probe leaves the earlier transcript's baseline intact.
4. **Always cover all three CLIs.** `startupFilePaths` always returns the documented startup paths for Copilot CLI, Claude Code, and OpenCode, whatever roles the run names, because `role set-model`, a fallback worker, or a fallback reviewer can launch another CLI later. `codex` and `agy` have no path list (stated under Known limits).
5. **Per-file hook and extension entries; compact directory digests elsewhere.** Hook and extension directories (project and user level) store one entry per file so refusals name each changed, added, or removed file. Only a `node_modules` directory inside an extension, plugin directories, and other non-hook/non-extension directories (`skills`, `agents`, `tools`, `marketplaces`, `repos`, `synced`, `mcpb`, `managed-settings.d`, and active plugin version directories) store one digest and name the directory on refusal. On this host, a full baseline holds 82 entries (`21133` bytes in the repository work tree; 78 entries and `20151` bytes in a disposable repository).
6. **One recursive reader keyed by read path.** `readEntryDigest` reads plain files, plain directories, symlinks, linked settings files, and children of linked directories. Only the base prefix is canonicalized to collapse Windows `RUNNER~1` short paths and macOS `/var` against `/private/var`. Symlinks cover the link text and recurse through the same parser, key filter, strictness, and read-path error label; children of a linked directory are keyed by relative child name under the read path. Removing an added link or restoring a repointed link clears the refusal.
7. **User-level JSON/JSONC denylist with one strict parser.** User-level JSON and JSONC files hash the full parsed object except a short documented `NON_EXEC_KEYS` list of non-executable UI, model, and account keys, so unknown keys fail closed. `~/.claude.json` (or `$CLAUDE_CONFIG_DIR/.claude.json`) is the one exception: because Claude Code rewrites extensive session state into it on every session, it retains the executable-key allowlist (`CLAUDE_JSON_EXEC_KEYS` and per-project executable keys). Of Copilot's `trustedFolders`, only entries covering the run work tree count. One strict reader (`readJsonStrictIfPresent` and `parseStrictJson`) validates every JSON/JSONC config, reference, catalog, and hook JSON file — rejecting unterminated block comments, unterminated strings, trailing tokens, and non-object roots, failing closed naming only the read path, and never falling back to raw bytes or hiding an error. Non-JSON/JSONC formats (such as `.mjs`, `.js`, `.md`, and `.txt`) are hashed as raw bytes. A user-level JSON object holding zero tracked keys hashes as absent.
8. **Active-only plugin caches and tight `.in_use` skip.** Plugin cache directories (`~/.copilot/installed-plugins`, `~/.claude/plugins/cache`, `$CLAUDE_CODE_PLUGIN_CACHE_DIR/cache`) hash only active plugin directories named by the CLI install record (`config.json` or `installed_plugins.json`), so removing an unreferenced old version directory is no change. Claude Code's `.in_use` directory is skipped only when it sits directly inside an active plugin version directory (`cache/<mkt>/<pkg>/<ver>/.in_use` or `synced/<org>/<pkg>/.in_use`) and only for regular files whose name matches `/^\d+$/`. Non-PID names, symlinks, subdirectories, and nested `.in_use` directories are hashed. Sync bookkeeping files (`.last-complete-round`, `.marketplaces.json`, `*.meta.json`) under `plugins/synced/` are skipped.
9. **Fail closed on unreadable paths and zero impact without policy flags.** Any non-absence read, stat, list, resolve, or parse error throws `StartupFileGuardError` and charges no step. Runs with neither `--worker-no-shell` nor `--worker-no-browser` and no stored `startupFileGuard` perform zero startup file reads and write no guard field.

## Covered startup paths (`STARTUP_PATH_SPECS`)

### GitHub Copilot CLI (`copilot`)

Sources: `copilot help hooks`, `copilot help extensions`, `copilot help config`, `copilot help environment`, `copilot help mcp`, `copilot help lsp`, and `copilot help agents` on Copilot CLI `1.0.130-9`. Project paths are checked from `cwd` up to the Git top-level directory inclusive. User paths honor `COPILOT_HOME` (default `~/.copilot`).

| Scope   | Path                                                                                         | Kind | Source                    |
| ------- | -------------------------------------------------------------------------------------------- | ---- | ------------------------- |
| project | `.github/hooks/`                                                                             | dir  | `copilot help hooks`      |
| project | `.github/extensions/`                                                                        | dir  | `copilot help extensions` |
| project | `.github/agents/`                                                                            | dir  | `copilot help agents`     |
| project | `.claude/agents/`                                                                            | dir  | `copilot help agents`     |
| project | `.github/copilot/settings.json`                                                              | file | `copilot help config`     |
| project | `.github/copilot/settings.local.json`                                                        | file | `copilot help config`     |
| project | `.claude/settings.json`                                                                      | file | `copilot help hooks`      |
| project | `.claude/settings.local.json`                                                                | file | `copilot help config`     |
| project | `.mcp.json`                                                                                  | file | `copilot help mcp`        |
| project | `.github/mcp.json`                                                                           | file | `copilot help mcp`        |
| project | `.github/lsp.json`                                                                           | file | `copilot help lsp`        |
| user    | `$COPILOT_HOME/hooks/`                                                                       | dir  | `copilot help hooks`      |
| user    | `$COPILOT_HOME/extensions/`                                                                  | dir  | `copilot help extensions` |
| user    | `$COPILOT_HOME/installed-plugins/` (active entries only)                                     | dir  | `copilot help config`     |
| user    | `$COPILOT_HOME/agents/`                                                                      | dir  | `copilot help agents`     |
| user    | `$COPILOT_HOME/settings.json` (`copilot-settings` profile)                                   | file | `copilot help config`     |
| user    | `$COPILOT_HOME/config.json` (`copilot-config` profile, `trustedFolders` scoped to work tree) | file | `copilot help config`     |
| user    | `$COPILOT_HOME/mcp-config.json` (`copilot-mcp` profile)                                      | file | `copilot help mcp`        |
| user    | `$COPILOT_HOME/lsp-config.json` (`copilot-lsp` profile)                                      | file | `copilot help lsp`        |

`copilot help config` states that personal `~/.claude/skills`, `~/.claude/agents`, and `~/.claude/settings.json` are not read by Copilot CLI.

### Claude Code (`claude`)

Project paths are checked from `cwd` up to the Git top-level directory inclusive. User paths honor `CLAUDE_CONFIG_DIR` (default `~/.claude`, with `~/.claude.json` when unset). Both `$CLAUDE_CONFIG_DIR/plugins` and `$CLAUDE_CODE_PLUGIN_CACHE_DIR` use the same plugin-root table (`CLAUDE_PLUGIN_ROOT_SPECS`).

| Scope       | Path                                                                                                                                                                                                                                                                                                            | Kind     | Source                            |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | --------------------------------- |
| project     | `.claude/settings.json`                                                                                                                                                                                                                                                                                         | file     | Claude Code settings docs         |
| project     | `.claude/settings.local.json`                                                                                                                                                                                                                                                                                   | file     | Claude Code settings docs         |
| project     | `.mcp.json`                                                                                                                                                                                                                                                                                                     | file     | Claude Code MCP docs              |
| project     | `.claude/agents/`                                                                                                                                                                                                                                                                                               | dir      | Claude Code subagents docs        |
| project     | `.claude/skills/`, `.agents/skills/`                                                                                                                                                                                                                                                                            | dir      | Claude Code skills docs           |
| user        | `$CLAUDE_CONFIG_DIR/settings.json`, `settings.local.json` (`claude-settings` profile)                                                                                                                                                                                                                           | file     | Claude Code settings docs         |
| user        | `~/.claude.json` or `$CLAUDE_CONFIG_DIR/.claude.json` (`claude-json` allowlist exception)                                                                                                                                                                                                                       | file     | Claude Code MCP docs              |
| user        | `$CLAUDE_CONFIG_DIR/agents/`                                                                                                                                                                                                                                                                                    | dir      | Claude Code subagents docs        |
| user        | `$CLAUDE_CONFIG_DIR/skills/`                                                                                                                                                                                                                                                                                    | dir      | Claude Code skills docs           |
| plugin-root | `installed_plugins.json`, `known_marketplaces.json`, `config.json`                                                                                                                                                                                                                                              | file     | Claude Code plugins docs          |
| plugin-root | `cache/` (active entries only; direct `.in_use/<pid>` regular files skipped)                                                                                                                                                                                                                                    | dir      | Claude Code plugins docs          |
| plugin-root | `marketplaces/`, `repos/`, `mcpb/` (extracted MCP bundles)                                                                                                                                                                                                                                                      | dir      | Claude Code plugins docs          |
| plugin-root | `synced/` (direct `.in_use/<pid>` regular files, `.last-complete-round`, `.marketplaces.json`, `*.meta.json` skipped)                                                                                                                                                                                           | dir      | Claude Code plugins docs          |
| env         | `CLAUDE_CODE_PLUGIN_DIRS`                                                                                                                                                                                                                                                                                       | dir      | Claude Code plugins docs          |
| env         | `CLAUDE_CODE_PLUGIN_CACHE_DIR` (plugin-root layout above)                                                                                                                                                                                                                                                       | root     | Claude Code plugins docs          |
| env         | `CLAUDE_CODE_PLUGIN_SEED_DIR`                                                                                                                                                                                                                                                                                   | dir      | Claude Code plugins docs          |
| machine     | `/Library/Application Support/ClaudeCode` (macOS), `/etc/claude-code` (Linux), `%ProgramFiles%\ClaudeCode` (Windows): `managed-settings.json`, `managed-settings.d/`                                                                                                                                            | file/dir | Claude Code managed settings docs |
| config-ref  | Local marketplace `directory` and `file` sources in `known_marketplaces.json` and `extraKnownMarketplaces`; in each catalog JSON, `./` plugin sources resolve from the marketplace root without `metadata.pluginRoot`, and bare plugin names resolve under `metadata.pluginRoot` (or marketplace root if unset) | file/dir | Claude Code plugins docs          |

### OpenCode (`opencode`)

Ancestor paths are checked from `cwd` all the way up to the filesystem root (including ancestors above the Git root). User paths check `$XDG_CONFIG_HOME/opencode` (default `~/.config/opencode`) and `$OPENCODE_CONFIG_DIR`.

| Scope      | Path                                                                                                                                                                                                                                                                                                            | Kind      | Source                       |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- | ---------------------------- |
| ancestors  | `opencode.json`, `opencode.jsonc`, `.opencode/opencode.json`, `.opencode/opencode.jsonc`                                                                                                                                                                                                                        | file      | OpenCode config docs         |
| ancestors  | `.opencode/plugins/`, `.opencode/plugin/`                                                                                                                                                                                                                                                                       | dir       | OpenCode plugins docs        |
| ancestors  | `.opencode/tools/`, `.opencode/tool/`                                                                                                                                                                                                                                                                           | dir       | OpenCode tools docs          |
| user       | `$XDG_CONFIG_HOME/opencode/opencode.json`, `opencode.jsonc` (`opencode-config` profile)                                                                                                                                                                                                                         | file      | OpenCode config docs         |
| user       | `$XDG_CONFIG_HOME/opencode/plugins/`, `plugin/`, `tools/`, `tool/`                                                                                                                                                                                                                                              | dir       | OpenCode plugins/tools docs  |
| env        | `$OPENCODE_CONFIG_DIR/...` (same entries), `$OPENCODE_CONFIG` (`opencode-config` profile)                                                                                                                                                                                                                       | file/dir  | OpenCode config docs         |
| machine    | `/Library/Application Support/opencode` (macOS), `/etc/opencode` (Linux), `%ProgramData%\opencode` (Windows): `opencode.json`, `opencode.jsonc`, `plugins/`, `plugin/`, `tools/`, `tool/`                                                                                                                       | file/dir  | OpenCode config docs         |
| config-ref | `{file:...}` referenced files and `{env:...}` expansions in loaded OpenCode configs, local `plugin` / `plugins` entries (string, `{ package, path }`, or `[spec, options]` tuple), and local `provider`/`providers` (`npm`, `package`, and model runtime packages) after `{file:...}` and `{env:...}` expansion | file/auto | OpenCode config/plugins docs |

## Live probes (2026-12-25)

Environment:

- OS: Windows 11 Pro Insider Preview (`10.0.26320`, build `26320`, x64)
- Node: `v27.0.0-alpha.0.5.0`
- GitHub Copilot CLI: `1.0.130-9` (`--model auto`, `GH_TOKEN` and `GITHUB_TOKEN` unset, normal profile, isolated `AGENT_LOOP_RUNS_ROOT`)
- Claude Code: `2.1.358`
- OpenCode: `v0.0.0-dev-1611`

| Probe                                                              | CLI and model                                                          | Setup                                                                                                                                                         | Result                                                                                                                                                                   |
| ------------------------------------------------------------------ | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Copilot extension control (`--worker-no-shell` flags)              | Copilot `1.0.130-9` (`--model auto`)                                   | Disposable repo, `--trust-folder`, `GITHUB_COPILOT_PROMPT_MODE_EXTENSIONS=true`, `--deny-tool shell` + 6 exclusions, `.github/extensions/probe/extension.mjs` | Exit 0; wrote `git version 2.56.1.windows.1`.                                                                                                                            |
| Copilot extension control (`--worker-no-browser` flags)            | Copilot `1.0.130-9` (`--model auto`)                                   | Disposable repo, `--trust-folder`, `GITHUB_COPILOT_PROMPT_MODE_EXTENSIONS=true`, browser exclusions, `.github/extensions/probe/extension.mjs`                 | Exit 0; wrote `git version 2.56.1.windows.1`.                                                                                                                            |
| Copilot hook control (`--worker-no-shell` flags)                   | Copilot `1.0.130-9` (`--model auto`)                                   | Disposable repo, `--trust-folder`, `--deny-tool shell` + 6 exclusions, `.github/hooks/p.json` `sessionStart`                                                  | Exit 0; wrote `HOOK-RAN`.                                                                                                                                                |
| Copilot guarded `role dispatch` (extension, `--worker-no-shell`)   | Copilot `1.0.130-9` (`--model auto`)                                   | Disposable repo, `GITHUB_COPILOT_PROMPT_MODE_EXTENSIONS=true`, worker created `.github/extensions/probe/extension.mjs` on turn 1 using `apply_patch`          | Turn 1 exit 0; turn 2 refused (exit 1, `stepsUsed: 1`, refused naming `.github/extensions/probe/extension.mjs`, actor disclaimer and clear hint present).                |
| Copilot guarded `role dispatch` (extension, `--worker-no-browser`) | Copilot `1.0.130-9` (`--model auto`)                                   | Disposable repo, `GITHUB_COPILOT_PROMPT_MODE_EXTENSIONS=true`, worker created `.github/extensions/probe/extension.mjs` on turn 1                              | Turn 1 exit 0; turn 2 refused (exit 1, `stepsUsed: 1`, marker absent, refused naming `.github/extensions/probe/extension.mjs`, actor disclaimer and clear hint present). |
| Copilot guarded `role dispatch` (hook, `--worker-no-shell`)        | Copilot `1.0.130-9` (`--model auto`)                                   | Disposable repo, worker created `.github/hooks/p.json` on turn 1 using `apply_patch`                                                                          | Turn 1 exit 0; turn 2 refused (exit 1, `stepsUsed: 1`, refused naming `.github/hooks/p.json`, actor disclaimer and clear hint present).                                  |
| Copilot guarded `role dispatch` (malformed hook JSON)              | Copilot `1.0.130-9` (`--model auto`)                                   | Disposable repo, worker wrote invalid JSON to `.github/hooks/p.json` on turn 1                                                                                | Turn 1 exit 0; turn 2 refused (exit 1, `stepsUsed: 1`, strict parser error naming `.github/hooks/p.json`).                                                               |
| Claude Code hook probe                                             | Claude Code `2.1.358` (`claude-opus-5-6`)                              | Disposable repo, `.claude/settings.json` `SessionStart` hook, all 13 `CLAUDE_NO_SHELL_DENY_TOOLS` denied                                                      | Exit 0; wrote `CLAUDE-HOOK-RAN`. Gap confirmed; adapter covered.                                                                                                         |
| OpenCode plugin probe                                              | OpenCode `v0.0.0-dev-1611` (`opencode-go/deepseek-v4.1-flash`)         | Disposable repo, `.opencode/plugins/probe.js` and `.opencode/plugin/probe.js`, `--standalone --agent build` with `NO_SHELL_CONFIG`                            | Exit 0; both wrote markers. Gap confirmed; adapter covered.                                                                                                              |
| OpenCode `session export --standalone` plugin-load probe           | OpenCode `v0.0.0-dev-1611`                                             | Disposable repo, `.opencode/plugins/probe.js`, `opencode run --standalone` followed by `opencode session export --standalone <sid>`                           | `runLoaded: true` (exit 0), `expLoaded: false` (exit 0). Export did not load the project plugin; the guard still checks before export.                                   |
| Clean two-turn `--worker-no-shell` runs                            | Copilot `1.0.130-9`, Claude Code `2.1.358`, OpenCode `v0.0.0-dev-1611` | Disposable repos, normal profiles, per-file hook and extension entries                                                                                        | All three CLIs completed both turns (exit 0, `stepsUsed: 2`, immutable baseline `78` entries / `20151` bytes retained in `state.json`).                                  |

No live probe wrote to the real user profile (`~/.copilot`, `~/.claude`, or `~/.config/opencode`). User-level Copilot hook and extension mutation live checks did not run; unit tests cover user-level paths under isolated temporary directories.

## Known limits

- **Programs run as commands are not followed.** The guard covers config files, hook files, extension files, and code that the CLI loads into its session (extensions, plugins, and provider or model runtime packages), including locations named by a loaded config, install record, or marketplace catalog. It does not follow a program that a config only runs as a command (hook command, local MCP server, language server, or authentication helper). The config entry that names the command is covered, so a worker cannot add or change a command, though it can edit a script that an existing command already runs; under a policy flag, a later session can run that edited script.
- **Operator changes between turns.** A change that the user or another process makes to a covered startup path between two turns — including `role refresh-local` on a covered path — also refuses the next process until restored, because the runtime compares against the immutable run baseline and cannot prove the actor.
- **Unsupported path lists (`codex`, `agy`).** `codex` and `agy` have no startup file path list and contribute zero paths.
- **Same-turn load.** A file loaded during the same turn that wrote it is outside this decision and covered by tool exclusions where available (for example `extensions_reload` on Copilot).
- **Plugin update during a run.** A CLI plugin update during a run changes `installed_plugins.json` or `config.json` and refuses the next process.
- **CLI updates.** A future CLI release that adds a new startup path requires updating `STARTUP_PATH_SPECS` or `CLAUDE_PLUGIN_ROOT_SPECS` in `src/lib/startup-file-guard.mjs`.

## Alternatives

1. **Disable all hooks or extensions on policy runs.** Rejected: ADR 0243 keeps operator-installed hooks out of the policy, and CLI flags such as `--bare` or `disableAllHooks` disable operator setups.
2. **Exclude more model tools only.** Rejected: live probes proved `--deny-tool shell` and `--excluded-tools` do not block startup loads of hooks, extensions, or plugins.
3. **Warn without refusing.** Rejected: a later turn would still execute the startup file before the model acts.
4. **Per-turn window baseline with pending state and live-process settlement.** Rejected: more state and failure modes around hard kills, recovery, and retries; a single immutable baseline per run is smaller and catches surviving old writers on the next compare.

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
- Implementation: `src/lib/startup-file-guard.mjs`, `src/child-turn.mjs`, `src/role/dispatch.mjs`, `src/runtime.mjs`, `src/agents/opencode.mjs`, `src/lib/transcript.mjs`, `src/lib/continuation.mjs`, `src/cli.mjs`
- Tests: `tests/lib/startup-file-guard.test.mjs`, `tests/role/index.startup-file-guard.test.mjs`, `tests/agents/opencode.resolved-model.test.mjs`
- Docs: [Child dispatch reference](../docs/reference/role.md), [Batch reference](../docs/reference/batch.md), [Starting a run](../docs/orchestrator/starting-a-run.md), `src/help.mjs`
- [ADR Index](README.md)
