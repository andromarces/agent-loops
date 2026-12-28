# 0392. Isolate named Claude roles from MCP servers and skills

## Status

accepted

## Date

2026-12-28

## Context

A headless Claude role loads the MCP servers and skills of the operator on every session (issue #2719).
One-word probes on one machine with Claude Code 2.1.358 measured the first request tokens:

- No flags: 51,674 and 57,472 tokens in two runs.
- `--strict-mcp-config`: 41,538 tokens.
- `--strict-mcp-config --disable-slash-commands`: 36,809 tokens.
- `--strict-mcp-config --tools "Bash,Read,Grep,Glob"`: 21,356 tokens.
- `--tools "Bash,Read,Grep,Glob"` alone: 373,131 tokens.

The last row is the hazard. That list leaves out tool search, and the cost fits a full load of every MCP tool definition.
The sizes come from one machine and depend on the servers and skills of the operator.
The flag is opt-in because a project can need its MCP servers or skills.

## Decision

1. **One opt-in flag.** `--isolate-roles <list>` accepts `orchestrator`, `worker`, and `reviewer`.
   - The headless command and `batch start` accept every name. `role` init refuses `orchestrator`, because the interactive parent is not a child process.
   - The list is normalized: trimmed names, duplicates removed, and one fixed order. An empty list, empty name, or unknown name is a usage error that names the accepted roles.
   - The default is off for every role. A run without the flag stores no new transcript or role state field and keeps its argument vector byte-identical.
2. **Claude flags per named role.** Each named Claude role receives `--strict-mcp-config` and `--disable-slash-commands`.
   - A named orchestrator or reviewer also receives `--tools "Bash,Read,Grep,Glob"`. On Windows the list adds `PowerShell`.
   - A named worker keeps every built-in tool. `CLAUDE.md` files still load.
   - One adapter branch derives `--strict-mcp-config` and the optional `--tools` list together, so no path emits `--tools` without `--strict-mcp-config`.
3. **Refusals at start.** Each named role must run the `claude` CLI, the only CLI with a verified isolation form (`isolateAgents` in `src/agents/index.mjs`).
   - A named role with another CLI is refused before any turn, with the role and CLI in the message.
   - `role` init refuses a named role without its CLI, such as `worker` in review-only without `--worker`.
   - `batch start` refuses a named reviewer when `--fallback-reviewer` names a CLI without a verified form.
   - `role set-model` refuses a CLI switch of a named worker or reviewer to a CLI without a verified form.
   - `--continue-from` rechecks every named role CLI before any probe turn.
   - A named role on `muse` is refused, because [ADR 0400](0400-support-muse-code-as-parent-harness-worker-and-reviewer.md) records no verified isolation form for Muse Code.
4. **Continuation and batch storage.** The transcript option `isolateRoles` and role state field `isolateRoles` hold the normalized list only when nonempty.
   - A transcript or state without the field reads as none. A malformed stored value is refused, except that `role abort` still ends a run whose state holds one.
   - An omitted flag keeps the stored list. A normalized equal list is accepted, and any other list is refused in both directions.
   - The same comparison applies to a later `role` call after init and to `--continue-from`.
   - `batch start` stores the list in its settings and passes it to every child in every mode, review-only included. `batch resume` keeps the stored value, and an older manifest reads as none.
5. **Scope and combinations.** Isolation is a cost option, not a containment policy.
   - It does not activate the startup file guard of ADR 0317 and changes no prompt text.
   - It combines with `--worker-no-shell` and `--worker-no-browser` with no lost deny name.
   - A model probe turn of a named role receives the same isolation as its other turns.
   - `agent-loop batch audit` turns stay outside this flag.

## Consequences

- A named Claude role runs without the operator MCP servers, skills, and slash commands.
- A named orchestrator or reviewer keeps only `Bash`, `Read`, `Grep`, and `Glob`, and on Windows also `PowerShell`.
- A named worker keeps every built-in tool while losing MCP servers, skills, and slash commands.
- Unflagged runs keep their present arguments, prompts, and stored fields.
- An unverified CLI is refused before any turn, so a flag never silently does nothing.
- Cost depends on the operator configuration, and the probe sizes come from one machine.

## Alternatives

1. **Enable isolation by default.** Rejected because a project can need its MCP servers or skills.
2. **Pass `--tools` without `--strict-mcp-config`.** Rejected because the 373,131-token probe shows the full MCP load hazard.
3. **Restrict the worker built-in tools too.** Rejected because a worker needs edit and write tools beyond the orchestrator list.
4. **Ignore the flag for an unverified CLI.** Rejected because a silent no-op reports isolation that does not exist.
5. **Treat isolation as containment.** Rejected because `CLAUDE.md` files still load and shell access remains in the tool list.

## Links

- [Issue #2719](https://github.com/andromarces/agent-loops/issues/2719)
- [Pull request #2736](https://github.com/andromarces/agent-loops/pull/2736)
- [ADR 0317](0317-refuse-later-turns-after-a-startup-file-change-on-policy-runs.md)
- [ADR 0243](0243-deny-the-shell-of-a-worker-turn-on-an-opt-in-run.md)
- [ADR 0244](0244-restrict-browser-access-of-a-worker-turn-on-an-opt-in-run.md)
- [ADR 0400](0400-support-muse-code-as-parent-harness-worker-and-reviewer.md)
- Implementation: `src/lib/isolate-roles.mjs`, `src/agents/index.mjs`, `src/agents/claude.mjs`, `src/child-turn.mjs`, `src/runtime.mjs`, `src/cli.mjs`, `src/lib/continuation.mjs`, `src/lib/transcript.mjs`, `src/role/args.mjs`, `src/role/dispatch.mjs`, `src/role/index.mjs`, `src/batch/args.mjs`, `src/batch/cli.mjs`, `src/batch/supervisor.mjs`, `src/batch/worker.mjs`
- Tests: `tests/lib/isolate-roles.test.mjs`, `tests/cli.isolate-roles.test.mjs`, `tests/role/index.isolate-roles.test.mjs`, `tests/agents/claude.test.mjs`, `tests/agents/index.test.mjs`, `tests/batch/args.test.mjs`, `tests/batch/worker.test.mjs`, `tests/batch/cli.test.mjs`, `tests/batch/supervisor.scheduling.test.mjs`
- [ADR Index](README.md)

## Authors

Andro Marces
