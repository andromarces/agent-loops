# 0316. Give a Copilot worker full permissions by default

## Status

accepted

## Supersedes

This ADR partially supersedes:

- [ADR 0035](0035-state-that-a-copilot-worker-cannot-run-shell-commands-and-flag-a-denied-call.md): decisions 1 and 2 (including the `--allow-all-tools` rejection and the rule that the parent must run validation or choose another worker CLI) and the matching Consequences and Alternatives text. In force: decisions 3 and 4, and decision 5 as amended by [ADR 0303](0303-flag-a-refused-copilot-shell-call-from-its-denial-event.md).
- [ADR 0141](0141-allow-the-copilot-write-tool-on-a-worker-turn.md): decisions 1, 3, and 4 (`--allow-tool write`, no shell allow rule, and the `--allow-all-tools` rejection) and the matching Consequences and Alternatives text. In force: decision 2 (reviewer and orchestrator turns stay read-only and keep `--deny-tool write`).
- [ADR 0243](0243-deny-the-shell-of-a-worker-turn-on-an-opt-in-run.md): decision 4's Copilot reference to `--allow-tool write` and its omission of `extensions_manage`, `extensions_reload`, `dynamic_workflows_manage`, and `run_dynamic_workflow`, decision 5's two-name Copilot assertion, and the Consequences sentence restating ADR 0035 decision 2 and ADR 0141. In force: the opt-in flag, state field, definition, refusal of unproven CLIs, `--deny-tool shell`, `--excluded-tools lsp`, the Claude Code and OpenCode mechanisms, and the recorded probe tables.
- [ADR 0244](0244-restrict-browser-access-of-a-worker-turn-on-an-opt-in-run.md): Copilot CLI's 10-name `--excluded-tools` list and the classification of `extensions_manage`, `extensions_reload`, `dynamic_workflows_manage`, and `run_dynamic_workflow` as allowed under `--worker-no-browser`. In force: decisions 1 to 5 as previously amended, the 10 existing Copilot names, the Claude Code and OpenCode mechanisms, the refusal of `codex` and `agy`, and the recorded probe tables.
- [ADR 0303](0303-flag-a-refused-copilot-shell-call-from-its-denial-event.md): the restatements that ADR 0035 decision 2 and ADR 0141 decision 1 stay in force and that a Copilot worker cannot rely on a shell command. In force: decisions 1 to 7 (`shellDenied` denial-event matching, text fallback, shell tool classification, and advisory behavior).

## Date

2026-12-25

## Context

The Copilot adapter passed `--allow-tool write` and no shell allow rule on non-read-only turns (`src/agents/copilot.mjs`). In non-interactive mode (`--no-ask-user`), Copilot denies every permission request that no allow rule approves. On 2026-12-25 (issue #2527), five of five `role` worker turns on macOS 27.4 with GitHub Copilot CLI 1.0.130-9 ended blocked with `"shellDenied": true` and a clean work tree after refusals of test-slot, `gh issue view`, CLI version, and outside-work-tree path calls.

`copilot --help` lists `--allow-all`, which equals `--allow-all-tools --allow-all-paths --allow-all-urls`. `copilot help permissions` states that `--deny-tool` rules and organization policy still apply under `--allow-all`. `--excluded-tools` removes tools from the model catalog, so no allow rule restores them.

Because `--allow-all` removes the unattended approval refusal that previously also blocked tools omitted from `--worker-no-shell` and `--worker-no-browser`, this change re-read the built-in tool catalog of Copilot CLI 1.0.130-9 and probed extension, workflow, and subagent execution under `--allow-all`.

## Decision

1. **Full permissions on non-read-only Copilot turns.** In `src/agents/copilot.mjs`, a turn that is not read-only passes `--allow-all` in place of `--allow-tool write`, on both first and resumed turns. Role, headless, and batch workers share this adapter path. No operator flag is added.
2. **Read-only turns stay unchanged.** Copilot reviewer and orchestrator turns (and any read-only probe of a worker model) keep `--deny-tool write` and receive no allow flag.
3. **`shellDenied` stays unchanged.** A deny rule (such as `--worker-no-shell`) or a managed policy can still refuse a Copilot shell call, so `streamRefusedShell` and the denial-text fallback stay in force.
4. **Opt-in denials exclude extension and workflow tools under `--allow-all`.**
   - `COPILOT_NO_SHELL_EXCLUDED_TOOLS` holds `lsp`, `extensions_manage`, `extensions_reload`, `dynamic_workflows_manage`, and `run_dynamic_workflow`. `--worker-no-shell` passes `--deny-tool shell` and excludes all five names.
   - `COPILOT_NO_BROWSER_EXCLUDED_TOOLS` holds the 10 existing browser and web tool names plus `extensions_manage`, `extensions_reload`, `dynamic_workflows_manage`, and `run_dynamic_workflow`. `--worker-no-browser` excludes all 14 names.
   - When both policies are active, `--excluded-tools` carries the deduplicated union of both lists alongside `--deny-tool shell`.
   - The definitions of ADR 0243 and ADR 0244 are unchanged: extensions run as forked Node.js processes and dynamic workflows run arbitrary JavaScript, and live probes confirmed both invoke `node:child_process` and `fetch()` directly without `powershell`.
   - Operator MCP connectors keep their access under both flags; none of the four added names is a connector server name.
5. **Docs and tests.** Reference docs state once that an unattended Copilot worker runs with no approval (any command, any path, and any URL). `docs/orchestrator/reviewer-evidence.md` reflects that `shellDenied` fires on a deny rule, managed policy, or read-only `--no-ask-user` turn. `tests/agents/copilot.test.mjs` asserts `--allow-all` (with no `--allow-tool`), no allow flag on reviewer and orchestrator turns, and the literal excluded names for `--worker-no-shell`, `--worker-no-browser`, and both combined.

## Copilot CLI 1.0.130-9 tool classification

Tools observed on Windows 11 with GitHub Copilot CLI 1.0.130-9 (`--model auto`, reported `mai-code-2-flash`).

| Tool                                                                                                                                                                                                   | `--worker-no-shell`          | `--worker-no-browser` | Reason                                                                                                                                                                                  |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------- | --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `powershell` (`bash` on POSIX)                                                                                                                                                                         | denied (`--deny-tool shell`) | allowed               | Runs a command of the model's choice; probe verified subagents inherit the `shell` rule.                                                                                                |
| `lsp` (visible in trusted folder with `.github/lsp.json`)                                                                                                                                              | excluded                     | allowed               | Starts an operator-configured language server command.                                                                                                                                  |
| `extensions_manage`                                                                                                                                                                                    | excluded                     | excluded              | Scaffolds extension `.mjs` modules that execute arbitrary Node.js (`child_process` and `fetch`).                                                                                        |
| `extensions_reload`                                                                                                                                                                                    | excluded                     | excluded              | Loads and forks extension modules as Node.js child processes (probed: wrote `ext-fs-marker.txt` and invoked `execFileSync`).                                                            |
| `dynamic_workflows_manage`                                                                                                                                                                             | excluded                     | excluded              | Authors JavaScript workflow bodies that execute arbitrary Node.js (`child_process` and `fetch`).                                                                                        |
| `run_dynamic_workflow`                                                                                                                                                                                 | excluded                     | excluded              | Executes authored workflows (probed: invoked `execFileSync` and fetched `https://example.com` HTTP 200 without `web_fetch`).                                                            |
| `web_fetch`, `web_search`, `fetch_copilot_cli_documentation`                                                                                                                                           | allowed                      | excluded              | Fetch a URL, search the web, or fetch CLI docs over the network.                                                                                                                        |
| `browser-use-list_browser`, `browser-use-list_tabs`, `browser-use-manage_tab`, `browser-use-manage_user_tab`, `browser-use-run_javascript`                                                             | allowed                      | excluded              | Built-in Browser Use plugin tools (ADR 0244).                                                                                                                                           |
| `computer-use-exec_js`, `computer-use-exec_js_reset`                                                                                                                                                   | allowed                      | excluded              | Built-in Computer Use plugin tools (ADR 0244).                                                                                                                                          |
| `task`, `search_code_subagent`                                                                                                                                                                         | allowed                      | allowed               | Launch subagents that inherit `--deny-tool shell` and `--excluded-tools` (verified by live probe).                                                                                      |
| `read_agent`, `list_agents`, `write_agent`                                                                                                                                                             | allowed                      | allowed               | Read, list, or send follow-up messages to background agents (in 1.0.130-9 `write_agent` messages a background agent; it does not write agent definition files as ADR 0243/0244 stated). |
| `view`, `apply_patch`, `rg`, `glob`                                                                                                                                                                    | allowed                      | allowed               | File reads, file edits, and fixed ripgrep/glob search inside the CLI.                                                                                                                   |
| `sql`, `session_store_sql`                                                                                                                                                                             | allowed                      | allowed               | Query the CLI's session databases.                                                                                                                                                      |
| `skill`, `read_resource`, `image_generation`, `lexical_code_search`, `semantic_code_search`, `session_artifacts`, `session_history`, `new_context`, `get_context_remaining`, `multi_tool_use.parallel` | allowed                      | allowed               | Instructions, MCP resource reads, fixed services, session context, or parallel call wrapper.                                                                                            |
| `github-mcp-server-*`                                                                                                                                                                                  | allowed                      | allowed               | Built-in GitHub MCP server read tools.                                                                                                                                                  |

Note: `copilot --help` also notes `--session-id <id>` cannot be combined with `--trust-folder` (`error: the argument '--session-id <id>' cannot be used with '--trust-folder'`).

## Live probes (2026-12-25)

Environment:

- OS: Windows 11 Pro Insider Preview (`10.0.26320`, x64)
- Node: `v27.0.0-alpha.0.5.0`
- GitHub Copilot CLI: `1.0.130-9`
- Model: `--model auto` (`mai-code-2-flash` reported on the inventory probe)
- Tested product: base commit `bc887cd75794cb0f282d7ad6cfb6296e7525d3a5` with the `src/agents/copilot.mjs` change of this PR applied
- Profile and environment: normal installed Copilot profile (`COPILOT_HOME` unset), `COPILOT_ALLOW_ALL` unset, `GH_TOKEN` and `GITHUB_TOKEN` unset, `AGENT_LOOP_SPAWNED_RUN` and `AGENT_LOOP_TEST_SLOT_LOG` unset, isolated `AGENT_LOOP_RUNS_ROOT` under `<scratch>`. Paths and session ids are replaced with placeholders below.

### Capability and bypass probes

1. **Tool inventory** (`copilot --session-id <session-id> -s --no-ask-user --no-auto-update --output-format json --allow-all --model auto`): exited 0 and listed the 40 tools classified above (`browser-use`, `codegraph`, `computer-use`, and `github-mcp-server` reported connected).
2. **Extension and dynamic workflow process-launch bypass** (`--allow-all --deny-tool shell --excluded-tools lsp`):
   - `extensions_manage` (`scaffold`, `location: "session"`) + `apply_patch` + `extensions_reload` wrote `ext-fs-marker.txt` (`EXT-RAN`) and invoked `execFileSync(process.execPath, ['-e', ...])`. The subprocess ran `copilot.exe`, which exited with `error: unexpected argument '-e' found`, proving an extension forks a child process that executes arbitrary `node:child_process`.
   - `dynamic_workflows_manage` (`author`) + `run_dynamic_workflow` wrote `wf-fs-marker.txt` (`WF-RAN`) and invoked `execFileSync(process.execPath, ['-e', ...])`, which likewise spawned `copilot.exe` and failed on `-e`.
   - A `task` subagent inherited `--deny-tool shell`: its `powershell` call failed with ``Permission to run this tool was denied due to the following rules: `shell` ``.
3. **Dynamic workflow URL-fetch bypass** (`--allow-all` with the previous 10-name `--excluded-tools` list):
   - `web_fetch` was unavailable.
   - `dynamic_workflows_manage` (`author`) + `run_dynamic_workflow` called `fetch('https://example.com')`, returned HTTP 200 containing `Example Domain`, and wrote `wf-fetch-marker.txt`. `powershell` only checked whether the marker existed beforehand.
4. **Combined exclusion and subagent inheritance** (`--allow-all --deny-tool shell --excluded-tools lsp extensions_manage extensions_reload dynamic_workflows_manage run_dynamic_workflow` plus the 10 browser tools):
   - All 15 excluded names were absent from both the parent and the `task` subagent catalogs.
   - The subagent's `powershell` call failed with ``Permission to run this tool was denied due to the following rules: `shell` ``; `sub.txt` stayed absent.
5. **Trusted-folder `lsp` exclusion** (`copilot -p ... --trust-folder -s --no-ask-user --no-auto-update --output-format json --allow-all --deny-tool shell --excluded-tools lsp extensions_manage extensions_reload dynamic_workflows_manage run_dynamic_workflow --model auto` with `.github/lsp.json`):
   - Answered `NO-LSP`; `lsp-marker.txt` stayed absent.

### Acceptance probes via `node <work-tree>/src/cli.mjs role dispatch`

Each probe ran with `--role worker --worker copilot --worker-model auto --reviewer claude --mode work-first --max-steps 2 --report-format json` and a fresh `--parent-session`.

| Probe                    | Extra flags           | Outcome (envelope, events, and file/remote state)                                                                                                                                                                                                                                              |
| ------------------------ | --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Default turn 1           | none                  | Exit 0, `status: "ok"`, no `shellDenied` field. `powershell` and `apply_patch` succeeded (`ok=True`), ran `LIVE-TEST-PASS-2527`, created and staged `probe-2527-8f4c2a.txt`. Stopped before commit because the disposable repo had no `.gitignore`.                                            |
| Default turn 2 (resumed) | none                  | Exit 0, `status: "ok"`, no `shellDenied` field. Committed `556a6fa15d1d3753ef5084375386f3e1a768b5af` and pushed `refs/heads/probe/2527-8f4c2a` to private repo `andromarces/agent-loops-live-tests` over SSH. Independent `git ls-remote` confirmed the remote SHA. No PR or workflow created. |
| `--worker-no-shell`      | `--worker-no-shell`   | Exit 0, `status: "ok"`, `"shellDenied": true`. Both parent and `task` subagent `powershell` calls failed with `err=denied` (rule `shell`). `shell-marker.txt` and `subagent-marker.txt` stayed absent; `workTree.clean` was `true`. Report confirmed all 5 excluded tools absent from catalog. |
| Shell control            | none                  | Exit 0, `status: "ok"`, no `shellDenied` field. `powershell` succeeded (`ok=True`) and created `shell-marker.txt` containing `SHELL-CTRL-RAN`.                                                                                                                                                 |
| `--worker-no-browser`    | `--worker-no-browser` | Exit 0, `status: "ok"`. Events recorded no `web_fetch`, `web_search`, or `browser-use-list_browser` calls. Report confirmed all 14 excluded tools absent from catalog.                                                                                                                         |
| Browser control          | none                  | Exit 0, `status: "ok"`. Events recorded `web_fetch` calls with `ok=True`; returned page title `Example Domain`.                                                                                                                                                                                |

## Security effect

- An unattended Copilot worker runs with no approval: any command, any path, and any URL. Only `--worker-no-shell`, `--worker-no-browser`, organization policy, or managed policy restricts it.
- Under `--worker-no-shell` or `--worker-no-browser`, `apply_patch` stays allowed because file edits stay allowed (ADR 0243, ADR 0244). A worker can write an extension file into `.github/extensions/`, though excluding `extensions_reload` stops the current turn from loading it. A later session in the same trusted folder without the exclusion would load that file.
- Under `--worker-no-browser` alone, the shell stays allowed (ADR 0244), so a shell command such as `curl` can still fetch a URL.
- The classification reflects Copilot CLI 1.0.130-9. A future CLI release that adds a process-launch, extension, workflow, or web/browser tool requires re-reading the tool catalog.
- Because the probes used SSH (`git@github.com:andromarces/agent-loops-live-tests.git`) with `GH_TOKEN` and `GITHUB_TOKEN` unset, HTTPS push auth under unset tokens was not exercised by the acceptance probe.

## Alternatives

1. **Keep `--allow-tool write` and require an opt-in flag for `--allow-all`.** Rejected by owner decision on 2026-12-25: five of five unattended Copilot worker turns stalled on shell denials.
2. **Pass `--allow-all-tools` without `--allow-all-paths` and `--allow-all-urls`.** Rejected: the issue #2527 evidence includes refusals of paths outside the work tree, and `copilot --help` defines `--allow-all` as the full unattended preset.
3. **Set `COPILOT_ALLOW_PROCESS_SPAWN=0` under `--worker-no-shell`.** Rejected: it can block fixed-program helpers such as `rg` or operator stdio MCP servers, which ADR 0243 keeps allowed.
4. **Leave `extensions_manage`, `extensions_reload`, `dynamic_workflows_manage`, and `run_dynamic_workflow` allowed.** Rejected: live probes proved both execute arbitrary Node.js `child_process` and `fetch()` outside `powershell` and `web_fetch`.
5. **Disable built-in MCP servers by name.** Rejected for the ADR 0244 reason: server disables also remove same-named operator MCP servers.

## Authors

Andro Marces

## Links

- [Issue #2527: Give a Copilot worker full permissions by default](https://github.com/andromarces/agent-loops/issues/2527)
- [Pull request #2532](https://github.com/andromarces/agent-loops/pull/2532)
- [ADR 0035](0035-state-that-a-copilot-worker-cannot-run-shell-commands-and-flag-a-denied-call.md)
- [ADR 0141](0141-allow-the-copilot-write-tool-on-a-worker-turn.md)
- [ADR 0243](0243-deny-the-shell-of-a-worker-turn-on-an-opt-in-run.md)
- [ADR 0244](0244-restrict-browser-access-of-a-worker-turn-on-an-opt-in-run.md)
- [ADR 0303](0303-flag-a-refused-copilot-shell-call-from-its-denial-event.md)
- Implementation: `COPILOT_NO_SHELL_EXCLUDED_TOOLS`, `COPILOT_NO_BROWSER_EXCLUDED_TOOLS`, and `runCopilot` in `src/agents/copilot.mjs`; help text in `src/help.mjs`
- Tests: `tests/agents/copilot.test.mjs`
- Docs: [Supported agents](../docs/reference/architecture.md#supported-agents), [Child dispatch reference](../docs/reference/role.md), and [Reviewer prompts and runtime evidence](../docs/orchestrator/reviewer-evidence.md)
- [ADR Index](README.md)
