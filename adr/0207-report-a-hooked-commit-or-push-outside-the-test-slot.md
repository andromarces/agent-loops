# 0207. Report a hooked commit or push that ran outside the test slot

## Status

accepted

## Date

2026-12-08

## Context

ADR 0039 and ADR 0040 route a full-suite run through a machine-wide test slot, and ADR 0044 and
ADR 0166 tell a worker turn to wrap a targeted run and a full suite. A worker turn still ran
`git push` directly, and a Husky `pre-push` hook started the full Vitest suite outside the slot
(issue #2184). ADR 0166 records an earlier copy of the same bypass (issue #2002). The runtime had no
signal for a test run outside the slot, so the only evidence was the worker's own report text.

A first version of this ADR read the work tree reflogs. Review rejected it: remote-tracking reflogs
are shared with every work tree, so a concurrent work tree's push was attributed to an idle worker;
reflog seconds plus a tolerance re-scanned an earlier turn's commit and suppressed a commit right
after an unrelated interval; an up-to-date push runs `pre-push` but writes no reflog entry; the read
ran up to a hundred serial `git` commands with no overall deadline; and a locked interval log read as
zero intervals.

## Decision

1. **Runtime-owned advisory envelope field.** A worker turn reports each hook run that counts as
   outside in the envelope field `hookOutsideSlot`. A run counts as outside when its start-to-exit
   span is not fully inside one test-slot interval of the turn; an endpoint outside either edge is
   enough. The runtime reads the evidence itself, so the child report is not the signal.
2. **Turn-scoped trace2 target.** Only a worker turn gets the target, and only when the runtime
   environment sets no `GIT_TRACE2_EVENT`. The runtime sets `GIT_TRACE2_EVENT` in the child
   environment to a directory in the turn temporary directory that it creates (ADR 0068), and it also
   sets `GIT_TRACE2_EVENT_BRIEF=0` and `GIT_TRACE2_MAX_FILES=0`. Only the processes of that turn
   inherit the variables, so another work tree and an earlier turn cannot write there, and each Git
   process writes its own file. The two forced values keep full event records and remove the file
   limit, so an inherited or configured brief or max-file setting cannot hide a hook run: the brief
   form omits the `time` field that the comparison needs. If the runtime environment already sets
   `GIT_TRACE2_EVENT`, the runtime does not override it; that turn carries no field and logs one
   warning.
3. **Wrapper intervals stay.** The runtime still sets `AGENT_LOOP_TEST_SLOT_LOG`, and
   `agent-loop test-slot` still appends the interval in which it held a slot and ran its command. A
   nested call and an `--if-held` direct run hold no slot and record nothing.
4. **Read at the turn end.** After each child call of a worker turn, the runtime reads that call's
   trace2 files and interval log under its own 10 s deadline, which starts when that read starts, so
   a slow earlier call cannot discard a later one. Every file system step is raced against the
   deadline and the second-SIGINT evidence signal, and no evidence is returned after either. The read
   spawns no Git process. It takes the `child_start` and `child_exit` events whose `child_class`
   is `hook` and whose `hook_name` is `pre-commit` or `pre-push`, and it reads all trace2 files of
   the call under one aggregate 64 MiB cap.
5. **Coverage rule.** A hook run is covered when its start-to-exit span lies fully inside one
   recorded slot interval; a span that crosses an edge or lies wholly outside counts as outside. The
   comparison uses the event `time` at microsecond resolution, and no tolerance is added: a
   tolerance can span turns, which is the defect that rejected the reflog. Each run that counts as
   outside gives one field entry that names the hook only, such as `pre-commit`, and repeated runs
   add a count, such as `pre-push x2`. The field holds at most 20 entries.
6. **Fail closed.** Any read failure or parse failure of either log, and any deadline or abort that
   ends the read, omits the field and logs a warning. This covers a locked file, a missing trace2
   directory when the turn expected one, an aggregate size above the cap, and a malformed interval
   record. An unreadable interval log is never read as zero intervals. A malformed single trace2 line
   may be skipped only when the other lines still give a definite result; otherwise the field is
   omitted. A hook event with no parseable `time` omits the field.
7. **Parent rule.** The parent reports the field in the finish summary under `notes`, with no
   `open` item, and does not treat it as a reason to reject.

## Consequences

- A hooked commit or push outside every slot interval is visible from the runtime, independently of
  the child report, and the evidence belongs to the turn by construction.
- A failed hook and a rejected or up-to-date push are seen, because Git starts the hook and records
  the child events whichever way the hook ends.
- The field cannot tell whether the hook ran tests; it reports a hook run outside any slot.
- A user `trace2.eventTarget` configuration loses events during turns, because Git replaces the
  target. An inherited `GIT_TRACE2_EVENT` makes the runtime omit the field.
- A Git build without trace2 hook events gives no field, and an absent field proves nothing.
- A concurrent slot interval of the same turn can cover an unwrapped hook.
- A hook killed before its `child_exit`, and any read or parse failure, omit the field, so an absent
  field then proves nothing.
- The read adds no Git process. It lists and reads the turn's files only, under its own 10 s deadline
  and the aggregate 64 MiB cap.

## Alternatives

1. **Reflog evidence (the first version).** Rejected. Remote-tracking reflogs are shared, so a
   concurrent work tree's push is attributed to an idle worker. Reflog second resolution needs a
   tolerance, and the tolerance re-scans an earlier turn's commit and suppresses a commit right after
   an unrelated interval. An up-to-date push runs `pre-push` and writes no reflog entry. The read
   needed many serial `git` commands with no overall deadline, and an unreadable interval log read
   as zero intervals.
2. **Prevention.** Rejected. It would serialize every hooked commit and push behind the slot,
   including a turn that runs no tests.
3. **A hook shim through `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_n` or `GIT_CONFIG_PARAMETERS`.**
   Rejected. The Codex default `shell_environment_policy` drops environment names that contain
   `KEY`, so it can leave `GIT_CONFIG_COUNT` set without its key and break every `git` call. A shim
   would also have to find and chain the real Husky hooks directory, and a shared-config change to
   `core.hooksPath` would trip the `sharedGitChanged` evidence.
4. **Reflog without a turn window.** Rejected. A reflog entry from another turn would be reported
   against a turn that did not make it.
5. **Brief trace2 records and a file limit.** Rejected as sufficient. `GIT_TRACE2_EVENT_BRIEF=1`
   omits the event `time`, so the hook span cannot be compared, and `trace2.maxFiles` drops older
   files that can hold a hook run. The runtime therefore forces both settings off in the child
   environment.

## Authors

Andro Marces

## Links

- [Issue #2184: A worker push still runs the pre-push test suite outside the test slot after #1602](https://github.com/andromarces/agent-loops/issues/2184)
- [PR #2192: Report a hooked commit or push outside the test slot](https://github.com/andromarces/agent-loops/pull/2192)
- [ADR 0039: Gate full-suite test runs with a machine-wide test slot](0039-machine-wide-test-slot.md)
- [ADR 0040: Run the test command in a test slot and route child full suites through the wrapper](0040-run-the-test-command-in-a-test-slot.md)
- [ADR 0044: Route a targeted run through the test slot while any slot is held](0044-route-a-targeted-run-through-the-test-slot-while-a-slot-is-held.md)
- [ADR 0068: Give the turn of every adapter a private temporary directory](0068-give-the-turn-of-every-adapter-a-private-temporary-directory.md)
- [ADR 0166: Restate the full-suite rule beside the worker task text](0166-restate-the-full-suite-rule-beside-the-worker-task-text.md)
- Implementation:
  - Source: `readHookEvidence` and `hookOutsideSlotEntries` in `src/lib/evidence/hook-outside-slot.mjs`
  - Source: `recordSlotInterval` in `src/lib/test-slot-log.mjs`
  - Source: `withTurnTmpdir` in `src/lib/turn-tmpdir.mjs`
  - Source: `runChild` in `src/child-turn.mjs`
- Tests: `tests/lib/evidence/hook-outside-slot.test.mjs`, `tests/lib/evidence/hook-outside-slot.deadline.test.mjs`, `tests/child-turn.hook-outside-slot.test.mjs`, `tests/lib/test-slot.test.mjs`, `tests/role/dispatch.reports.test.mjs`
- [ADR Index](README.md)
