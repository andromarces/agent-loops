# 0258. Add the macOS user temp root to the literal temporary roots

## Status

accepted

This ADR partially supersedes [ADR 0225: Report a worker-turn entry of the inherited temporary directory](0225-report-a-worker-turn-entry-of-the-inherited-temporary-directory.md). The replaced part is the fixed literal root list that ADR 0225 keeps from ADR 0108 decision 1.

## Supersedes

This ADR partially supersedes [ADR 0225: Report a worker-turn entry of the inherited temporary directory](0225-report-a-worker-turn-entry-of-the-inherited-temporary-directory.md). The replaced part is the literal root list: only `/tmp` and `/private/tmp` on POSIX and no macOS user temp root. Decision 4's literal-root rule, its equal-root rule, and all other parts of ADR 0225 stay in force.

ADR 0108 decision 1's root list stays in force for Linux and Windows. This ADR changes only the macOS root set through ADR 0225.

## Date

2026-12-15

## Context

A macOS Claude Code worker turn ran `mktemp -d` (issue #2326). The inherited `TMPDIR` was a private turn directory inside the platform user temp root. The macOS `mktemp` reads `_CS_DARWIN_USER_TEMP_DIR` first, so it created the folder in the platform user temp root, the parent of the inherited directory. `inheritedTmpdirEntries` named no entry, because the literal roots held only `/tmp` and `/private/tmp`.

`getconf DARWIN_USER_TEMP_DIR` names the platform user temp root. On macOS, `realpath` turns it into the same canonical path that the inherited directory read uses.

## Decision

1. **Add the macOS user temp root to the literal roots.** On darwin, the literal roots are `/tmp`, `/private/tmp`, and the resolved `getconf DARWIN_USER_TEMP_DIR` root. The process reads `getconf DARWIN_USER_TEMP_DIR` once under one read bound and caches the resolved root. A failed, timed-out, empty, or unresolved read drops only that root and logs one warning per process. Linux and Windows keep today's roots.
2. **Keep the literal-root rules.** A root that resolves to the inherited directory is left out while that directory is read. A root that holds the inherited directory is read. Outside the equal-root case, an entry of the macOS user temp root reports under the `literal-tmp/` prefix.
3. **Keep the literal-root injection.** Tests inject the platform and the getconf reader, so no test depends on the host root.

## Consequences

- A new `mktemp -d` folder in the platform user temp root reports as `literal-tmp/<name>`, with one exception. When that root is the inherited directory and both inherited reads succeed, the folder reports as a plain inherited name. The report keeps its cap of 20 entries.
- A failed or empty `getconf` read leaves the `/tmp` and `/private/tmp` roots in force and drops only the macOS user temp root.
- Linux and Windows report the same entries as before.

## Alternatives

1. **Walk parent directories of the inherited directory.** Not taken. Any ancestor with other process entries joins the report, and the macOS tool lookup names the exact root.
2. **Change `TMPDIR` for the child shell.** Not taken. The issue asks for the report, and macOS `mktemp` still prefers the platform user temp root.

## Authors

- Andro Marces

## Links

- [Issue #2326](https://github.com/andromarces/agent-loops/issues/2326)
- [PR #2341](https://github.com/andromarces/agent-loops/pull/2341)
- [ADR 0225: Report a worker-turn entry of the inherited temporary directory](0225-report-a-worker-turn-entry-of-the-inherited-temporary-directory.md)
- [ADR 0108: Report a literal system temporary directory entry in the inherited temporary directory field](0108-report-a-literal-system-temporary-directory-entry-in-the-inherited-tmpdir-field.md)
- Implementation:
  - Source: `literalTmpdirRoots` in `src/lib/evidence/tmpdir-entries.mjs`, `createTurnEvidence` in `src/lib/evidence/turn-evidence-window.mjs`
  - Tests: `tests/lib/evidence/tmpdir-entries.test.mjs`
  - Docs: `docs/orchestrator-instructions.md`, `docs/orchestrator/runtime-advisory-fields.md`, `docs/reference/role.md`, `src/prompts/orchestrator.mjs`
- [ADR Index](README.md)
