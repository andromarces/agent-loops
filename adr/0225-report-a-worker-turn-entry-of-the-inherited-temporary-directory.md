# 0225. Report a worker-turn entry of the inherited temporary directory

## Status

partially-superseded

Superseded by [ADR 0258: Add the macOS user temp root to the literal temporary roots](0258-add-the-macos-user-temp-root-to-the-literal-temporary-roots.md).

The superseded part is the literal root list of `/tmp` and `/private/tmp` on POSIX that decision 4 and Consequences keep. ADR 0258 adds the resolved macOS user temp root to that list. The inherited-directory read, the prefixes, the equal-root rule, the bounded worker inherited read, the private turn directory exclusion, and the diagnostic contract stay in force.

[ADR 0095: Report inherited temporary directory names as diagnostics, not open items](0095-report-inherited-tmpdir-names-as-diagnostics-not-open-items.md) keeps its existing partial supersession by [ADR 0108](0108-report-a-literal-system-temporary-directory-entry-in-the-inherited-tmpdir-field.md), and this ADR replaces no further part of it.

Partially superseded by [ADR 0415](0415-send-each-headless-orchestrator-rule-once-per-conversation.md) in part. The replaced part is decision 5, only for the headless orchestrator prompt. That prompt states only the actions of the rule. Every other part stays in force.

Superseded by [ADR 0428: Remove the scratch directory of a failed setup only by a known identity](0428-remove-the-scratch-directory-of-a-failed-setup-only-by-a-known-identity.md):

- Decision 1's exact-name exclusion and decision 3, for a failed setup: the read can list the directory that a failed setup leaves.

This limits the private turn directory exclusion that the paragraph on ADR 0258 keeps.

## Supersedes

This ADR partially supersedes [ADR 0108: Report a literal system temporary directory entry in the inherited temporary directory field](0108-report-a-literal-system-temporary-directory-entry-in-the-inherited-tmpdir-field.md). The replaced parts are:

- Decision 3's rule that a worker turn reads the literal roots only, and its reason that a worker may legitimately write a PR body file in the inherited directory.
- Decision 3's equal-root rule for a worker turn, and the consequence that describes it. A literal root that resolves to the inherited directory is reported once as an inherited entry while both inherited reads succeed, and as a literal entry when the inherited read fails.
- Every other sentence that restates the worker-only read scope, including the sentence in `Supersedes` that a worker turn carries the field for the literal roots, and the sentence in Alternative 3 that names the worker as the role with no inherited-directory report.

Decision 1's literal-root scope, decision 2's prefix, decision 4's detect-not-prevent rule, decision 5's diagnostic contract as [ADR 0175](0175-treat-the-opencode-pty-daemon-folder-as-an-expected-literal-temporary-directory-entry.md) adjusts it, decision 3's reviewer read, and the private turn directory work stay in force.

## Date

2026-12-09

## Context

A Claude Code worker turn on macOS left `mktemp` folders in the inherited temporary directory and not in the private turn directory that the runtime creates (issue #2236). `inheritedTmpdirEntries` did not name them, because a worker turn read only the literal system temporary directories (ADR 0108, decision 3). The parent and the user then had no field that named the leftover.

ADR 0108 kept the worker read narrow because a worker can legitimately write a PR body file in the inherited directory, and that write is not a finding. The observed folder shows the cost: a write that outlives the turn stays invisible. The field is already a diagnostic with no automatic `open` item (ADR 0095), so a legitimate write costs one advisory name, and a leftover becomes visible.

ADR 0068 sets `TMPDIR`, `TEMP`, and `TMP` to the private turn directory for a Claude Code worker turn, and the runtime removes that directory. The read leaves out a turn directory that this process created, so a file inside the private directory stays out of the report.

## Decision

1. **Read the inherited directory on a worker turn.** A reviewer turn keeps its read as it was before this ADR: the same roots, the same timing, and no new deadline, so a reviewer read that takes over 5 seconds still reports its entries. A worker turn reads the inherited temporary directory too, with the same prefixes, the same equal-root handling, the same redaction, the same cap of 20 entries, the same exact-name exclusion of the turn directories that this process created, and the same `opencode-pty-<uid>` handling. The worker literal roots are read independently of the inherited directory, so a missing, unreadable, vanishing, or slow inherited read drops only inherited entries and never a literal-root entry. The worker inherited read ends at a 5 second bound that covers every filesystem call of the inherited step, the readdir, the realpath of `TMPDIR`, and the `registered/` identity lookup included, and no inherited filesystem call starts after the deadline. A worker inherited read that passes the bound drops only the inherited entries and logs a warning, so an absent inherited entry then proves nothing. The literal-root entries fill the cap first, exactly as the worker read reported them before the inherited read existed, and inherited entries fill the remaining places. The runtime changes nothing about how it passes `TMPDIR`, `TEMP`, or `TMP` to a child.
2. **Keep the field and its rules.** The field stays `inheritedTmpdirEntries`. A plain name is an inherited entry, a `literal-tmp/` name is an entry of a literal root, and a `registered/` name is the turn directory of another agent-loop process. The entry is unattributed and creates no automatic `open` item. A turn that reports its own leftover makes it actionable, and the parent deletes nothing.
3. **Leave the private turn directory out.** The read leaves out a directory that this process created for the turn by its exact name. A worker file inside the private turn directory is therefore not reported, and the runtime removes the directory at the turn end.
4. **Keep the literal-root report independent.** A worker turn reports a new entry of a literal system temporary directory as `literal-tmp/<name>`, as before, even when the inherited read fails or passes its bound. A literal root that resolves to the inherited directory is reported once as an inherited entry while both inherited reads succeed, and as a literal entry when the inherited read fails.
5. **State the same rule on every parent surface.** The interactive instructions, the runtime advisory fields, the reference docs, and the headless orchestrator prompt state that a worker turn reports an entry of the inherited directory too, that the worker literal roots stay independent and the worker inherited read is bounded, and that a reviewer read has no new deadline. Each parent copy is tested on its own.

## Consequences

- A macOS Claude Code worker turn that leaves a `mktemp` folder directly in the inherited temporary directory carries its name in the worker envelope, so the parent and the user can act on it.
- A worker turn that writes a PR body file in the inherited directory also carries its name. The entry is a diagnostic with no automatic action, so the cost is one advisory name.
- An entry inside the private turn directory stays out of the report and is removed with that directory.
- A literal `/tmp` write stays reported on POSIX with the `literal-tmp/` prefix, and a literal-root entry stays reported when the inherited read fails, vanishes, or passes its bound.
- A name created and removed around the post-turn read stays unseen. A turn that crashes or is killed carries no field.
- A worker inherited read that passes its 5 second bound drops only the inherited entries and logs a warning, so a stalled directory read does not hold a canceled turn and an absent inherited entry then proves nothing. No inherited filesystem call starts after the bound.
- A worker turn fills the cap with its literal-root entries first, so hidden inherited entries never displace a literal-root entry.
- A reviewer read has no new deadline, so a post-turn read that takes over 5 seconds still reports its entries.
- The field is capped at 20 entries, so a busy inherited directory can hide a later name.

## Alternatives

1. **Keep the worker read narrow and rely on the worker prompt.** Not taken. The prompt already tells the worker to remove its scratch files, and issue #2236 observed a file that stayed. The runtime checked nothing.
2. **Change how the runtime passes `TMPDIR`, `TEMP`, and `TMP` to a child.** Not taken. The runtime cannot make an arbitrary shell use the private directory, and the issue is the missing report, not the passing rule.
3. **Add a new envelope field for worker inherited entries.** Not taken. The existing field is the same diagnostic read at the same point, and a second field would double the dispatch, state, and prompt surface.

## Authors

- Andro Marces

## Links

- [Issue #2236](https://github.com/andromarces/agent-loops/issues/2236)
- [PR #2241](https://github.com/andromarces/agent-loops/pull/2241)
- [ADR 0108: Report a literal system temporary directory entry in the inherited temporary directory field](0108-report-a-literal-system-temporary-directory-entry-in-the-inherited-tmpdir-field.md)
- [ADR 0095: Report inherited temporary directory names as diagnostics, not open items](0095-report-inherited-tmpdir-names-as-diagnostics-not-open-items.md)
- [ADR 0068: Give the turn of every adapter a private temporary directory](0068-give-the-turn-of-every-adapter-a-private-temporary-directory.md)
- [ADR 0175: Treat the OpenCode pty daemon folder as an expected literal temporary directory entry](0175-treat-the-opencode-pty-daemon-folder-as-an-expected-literal-temporary-directory-entry.md)
- Implementation:
  - Source: `snapshotInheritedTmpdir`, `appearedInInheritedTmpdir`, `snapshotWorkerTmpdir`, and `appearedInWorkerTmpdir` in `src/lib/evidence/tmpdir-entries.mjs`, `src/lib/evidence/turn-evidence-window.mjs`, `src/lib/evidence/turn-evidence.mjs`
  - Tests: `tests/lib/evidence/tmpdir-entries.test.mjs`, `tests/child-turn.inherited-tmpdir.test.mjs`, `tests/child-turn.shared-git.test.mjs`, `tests/docs/orchestrator-instructions.test.mjs`
  - Docs: `docs/orchestrator-instructions.md`, `docs/orchestrator/runtime-advisory-fields.md`, `docs/reference/role.md`, `src/prompts/orchestrator.mjs`, `src/prompts/worker.mjs`
- [ADR Index](README.md)
