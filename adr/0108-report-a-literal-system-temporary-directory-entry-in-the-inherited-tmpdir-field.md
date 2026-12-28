# 0108. Report a literal system temporary directory entry in the inherited temporary directory field

## Status

partially-superseded

The superseded part is decision 5's rule that the parent names every literal entry to the user, which [ADR 0175](0175-treat-the-opencode-pty-daemon-folder-as-an-expected-literal-temporary-directory-entry.md) replaces for a `literal-tmp/opencode-pty-<uid>` name, where `<uid>` is a numeric user id, on any turn. Every other part stays in force.

[ADR 0225](0225-report-a-worker-turn-entry-of-the-inherited-temporary-directory.md) partially supersedes this ADR too. It replaces decision 3's rule that a worker turn reads the literal roots only, and every sentence that restates it, including the Consequences. A worker turn now also reads the inherited temporary directory, with its literal roots read independently and its inherited read bounded. Decisions 1, 2, 4, and 5, decision 3's reviewer read, and the rest of the ADR stay in force.

Partially superseded by [ADR 0389: Add the tool-output rule and gate worker and reviewer prompt rules](0389-add-the-tool-output-rule-and-gate-prompt-rules.md) in part: decision 4's rule that the literal-temporary-path prompt restriction stays. A `--worker-no-shell` worker prompt omits that restriction. Every other part stays in force.

## Superseded by

[adr/0175-treat-the-opencode-pty-daemon-folder-as-an-expected-literal-temporary-directory-entry.md](0175-treat-the-opencode-pty-daemon-folder-as-an-expected-literal-temporary-directory-entry.md) partially supersedes this ADR. The replaced part is decision 5's rule that the parent names every literal entry to the user: a `literal-tmp/opencode-pty-<uid>` name, where `<uid>` is a numeric user id, is an expected tool entry on any turn and adds no finish item. The consequence that a macOS turn which writes directly in `/tmp` leaves a name for the parent and the user to act on holds for every other name. Decisions 1 to 4 and the rest of decision 5 stay in force.

[ADR 0225: Report a worker-turn entry of the inherited temporary directory](0225-report-a-worker-turn-entry-of-the-inherited-temporary-directory.md) partially supersedes this ADR. The replaced parts are:

- Decision 3's rule that a worker turn reads the literal roots only, and its reason that a worker may legitimately write a PR body file in the inherited directory.
- Decision 3's equal-root rule for a worker turn, and the consequence that describes it. A literal root that resolves to the inherited directory is reported once as an inherited entry while both inherited reads succeed, and as a literal entry when the inherited read fails.
- Every other sentence that restates the worker-only read scope, including the sentence in `Supersedes` that a worker turn carries the field for the literal roots, and the sentence in Alternative 3 that names the worker as the role with no inherited-directory report.

Decisions 1, 2, 4, and 5, decision 3's reviewer read, the diagnostic contract, and the private turn directory work stay in force.

## Supersedes

This ADR partially supersedes [ADR 0095: Report inherited temporary directory names as diagnostics, not open items](0095-report-inherited-tmpdir-names-as-diagnostics-not-open-items.md):

- Decision 1's scope. It read one directory, the inherited temporary directory, and named it in a reviewer envelope. The one post-turn read now also reads the literal system temporary directories that differ from the inherited one, and a worker turn carries the field for those roots. **Superseded by ADR 0225:** a worker turn carries the field for the inherited directory too.
- Decision 6's sentence that a write with an absolute path does not use the private directory. The write still bypasses the private directory, and on POSIX a write directly in a literal system temporary directory is now reported.

Decisions 2 to 5, the diagnostic contract, the `registered/` hint, the action rules, and the private turn directory work stay in force.

## Date

2026-11-09

## Context

A child turn can write a literal `/tmp` path. On macOS the inherited directory is under `/var/folders`, so `/tmp` is another directory, and `inheritedTmpdirEntries` did not read it. Issue #1596 observed a worker write `/tmp/x` on macOS and leave it, with no field naming it. Issue #1529 observed a Codex reviewer writing probe files through a Git Bash `/tmp`, which resolves to the inherited directory there, so that case was covered. Issue #1249 added the rule to the worker prompt, and issue #1596 pinned that wording with a test, but the prompt states a restriction and the runtime checked nothing. Issue #1713 asks for the enforced behavior.

The runtime cannot prevent an arbitrary shell command from naming a path. It can read the directory after the turn, as it already does for the inherited one.

## Decision

1. **Read the literal roots too.** On POSIX the one post-turn read also reads `/tmp` and `/private/tmp`, which are one directory through the macOS symlink. A root that does not resolve, that resolves to the inherited directory while that directory is read too, or that repeats a root already read is left out, so one write gives one name. A root that holds the inherited directory is read, so a write directly in `/tmp` is still seen when `TMPDIR` names a subdirectory such as `/tmp/<sub>`, and the before/after compare keeps a pre-existing entry and the inherited entry out. Windows reads none, because a Git Bash `/tmp` resolves to the inherited directory, which the inherited read covers.
2. **Name the root.** An entry of a literal root carries the prefix `literal-tmp/`, which no entry name can hold, so the parent can tell it apart from an inherited entry. The list stays redacted like the test command output and capped at 20 entries together with the inherited names.
3. **Every child turn.** A reviewer turn reads both the inherited directory and the literal roots. **Superseded by ADR 0225.** A worker turn reads the literal roots only, because a worker may legitimately write a PR body file in the inherited directory and that write is not a finding. **Superseded by ADR 0225.** When the inherited directory is itself a literal root, a worker turn reads it as a literal root and reports a new entry there as `literal-tmp/`, because the runtime cannot tell the allowed write to the variable from the forbidden literal path; the equal-root case then reports a new entry for both roles. The field keeps its name `inheritedTmpdirEntries`; no envelope field is added.
4. **Detect, not prevent.** The change reports the write after the turn. The prompt restriction and its recovery action stay, because the runtime cannot stop a command from naming the path.
5. **Keep the diagnostic contract.** The entry is unattributed: another process can hold the same name, no finish is refused, and an entry creates no automatic `open` item. The parent names it to the user, deletes nothing, and a turn that reports its own leftover makes it actionable. General system temporary directory cleanup stays out of scope (ADR 0095).

## Consequences

- A macOS worker or reviewer turn that writes directly in `/tmp` leaves a `literal-tmp/` name in its envelope, so the parent and the user can act on the write that the prompt forbids.
- A write directly in a literal root is reported when that root holds the inherited directory, so `TMPDIR=/tmp/<sub>` keeps the check.
- **Superseded by ADR 0225.** When the inherited directory is itself a literal root, a worker turn reports a new entry of it, which can be its own allowed write to the `TMPDIR` variable. The entry is a diagnostic with no automatic action, and the alternative reports nothing for that configuration.
- A Linux turn whose inherited directory is another path reads `/tmp`, which other processes also use. Those names are diagnostics, like every other unattributed entry, and they need no action.
- A name created and removed around the post-turn read stays unseen. A turn that crashes or is killed carries no field.
- A root that a turn creates and makes unresolvable, or a read that fails, gives no entry for that root. The inherited read failure keeps the whole snapshot null, so no false change is reported.
- Tests name the literal roots so the churn of the host's `/tmp` stays out of the assertion.
- Probe record, 2026-12-25, the literal roots on macOS (issue #708): macOS 26.7.3 build 25G342 on GitHub Actions `macos-latest`, Node v26.15.1, commit `fb722f48`, `TMPDIR=/private/tmp`. The shipped `tests/runtime.test-cmd.test.mjs` passed its three literal-root cases in 3 of 3 runs beside 119 other test files. With probe-only log lines, a delay in the two fatal cases, and 150 small probe test files, each fatal case passed with the `test-tmp-*` root of another file in its window. With the filter off, each failed in every run that had such a root. In one run each, `com.apple.geoanalyticsd` and `com.apple.tipsd` appeared as `literal-tmp/` entries and failed a fatal case. Runs: [1](https://github.com/andromarces/agent-loops/actions/runs/51817876530), [2](https://github.com/andromarces/agent-loops/actions/runs/51822174458). [PR #1970](https://github.com/andromarces/agent-loops/pull/1970) added the filter.
- Probe record, 2026-12-26, a foreign entry in the fatal inherited-tmpdir cases on macOS (issue #708): macOS 26.7.3 build 25G342 on GitHub Actions `macos-latest`, Node v26.15.1, `TMPDIR=/private/tmp`, the whole `tests/runtime.test-cmd.test.mjs` through the test slot wrapper, 3 runs per condition. At product commit `68698f26` the shipped file passed 3 of 3. With a probe-only diagnostic and a separate process that created a `com.example.*` entry directly in `/private/tmp` during each turn, the fatal reviewer case and the fatal worker case passed 3 of 3 at `68698f26` and at `82ba8bc8`, the head of PR #2573. Logged times put each creation between the start and the end of the child callback, and the entry existed after the turn. The reviewer event held the entry as `literal-tmp/`, so the filter dropped it. The worker event did not hold it, because that case reads only a literal root that it owns, so the `/private/tmp` entry never reached the filter there. Control at `140133d6`, the parent of the first commit of PR #2573, which differs from `82ba8bc8` only in that test file: the reviewer case and the worker case failed 3 of 3 with the entry in the received value, and passed 3 of 3 with the process off. The foreign-entry case gave the same results as the reviewer case. The reviewer order case passed under every condition, so it does not discriminate. In two of the logged turns, `com.apple.siri.SuggestionsBookkeepingService` also appeared as a `literal-tmp/` entry. Run: [1](https://github.com/andromarces/agent-loops/actions/runs/51904419232). [PR #2573](https://github.com/andromarces/agent-loops/pull/2573) changed the tests.

## Alternatives

1. **Prevent the write with a sandbox or a shell hook.** Not taken. The supported adapters run an arbitrary shell command, and no hook sees every write path on every adapter.
2. **Add a new envelope field for literal roots.** Not taken. The existing field is the same diagnostic read at the same point, and a second field would double the dispatch, state, and prompt surface for no new meaning.
3. **Read the literal roots for reviewer turns only.** Not taken. Issue #1596 observed the gap in a worker turn, which is the role that carries no inherited-directory report. **Superseded by ADR 0225:** a worker turn now carries the field for the inherited directory too.
4. **Read the literal roots on Windows as well.** Not taken. A Git Bash `/tmp` there is the inherited directory, and `C:\Windows\Temp` is not a path the prompts forbid.

## Authors

Andro Marces

## Links

- [Issue #1713](https://github.com/andromarces/agent-loops/issues/1713)
- [PR #1721](https://github.com/andromarces/agent-loops/pull/1721)
- Related issues: #1249, #1529, #1596
- [ADR 0095: Report inherited temporary directory names as diagnostics, not open items](0095-report-inherited-tmpdir-names-as-diagnostics-not-open-items.md)
- [ADR 0068: Give the turn of every adapter a private temporary directory](0068-give-the-turn-of-every-adapter-a-private-temporary-directory.md)
- Implementation:
  - Source: `literalTmpdirRoots`, `snapshotInheritedTmpdir`, and `appearedInInheritedTmpdir` in `src/lib/evidence/tmpdir-entries.mjs`, `src/lib/evidence/turn-evidence-window.mjs`, `src/child-turn.mjs`
  - Tests: `tests/lib/evidence/tmpdir-entries.test.mjs`, `tests/child-turn.inherited-tmpdir.test.mjs`
  - Docs: `docs/orchestrator-instructions.md`, `docs/orchestrator/runtime-advisory-fields.md`, `docs/reference/role.md`
- [ADR Index](README.md)
