# 0391. Limit the size of each input that enters a prompt or an envelope

## Status

accepted

## Supersedes

This ADR partially supersedes [ADR 0262: Send one copy of each child report in the headless result prompt](0262-send-one-copy-of-each-child-report-in-the-headless-result-prompt.md). Decision 3 keeps `raw` whole with no bound. Over 16,384 bytes, `raw` is redacted. A redacted text over 16,384 bytes is cut and written to a file, with a `rawExcerpt` field beside it. Every other decision stays in force.

This ADR partially supersedes [ADR 0261: Bound audit consolidation prompts and trim audit reviewer rules](0261-bound-audit-consolidation-prompts-and-trim-audit-reviewer-rules.md). Decision 8 keeps the full focus in the audit reviewer prompt and accepts a 66,000-byte focus file. Operator input now stops at 65,536 UTF-8 bytes before any turn. The limit applies to the trimmed focus that enters the prompt. Every other decision stays in force.

This ADR partially supersedes [ADR 0277: Adopt an existing local copy into the comparison](0277-adopt-an-existing-local-copy-into-the-comparison.md). Decision 4 leaves the init envelope uncapped. The init envelope now caps each list at 20 entries with a count, and reports `unknown` entries first when cut. Every other decision stays in force.

This ADR partially supersedes [ADR 0018: Copy untracked local files into a linked run work tree](0018-copy-local-files-into-a-linked-run-work-tree.md). Decision 13 reports `localFiles` as three uncapped lists. Each list now carries at most 20 entries and a count only when cut. Every other decision stays in force.

This ADR partially supersedes [ADR 0074: Report the side that changed in localFilesDiffer](0074-report-the-side-that-changed-in-local-files-differ.md). Decision 4 caps later dispatches at 20 entries with no count. Every dispatch now caps the list and adds `localFilesDifferCount` when cut. Every other decision stays in force.

This ADR partially supersedes [ADR 0190: Replace the Markdown closing block with a validated JSON report record](0190-replace-the-markdown-closing-block-with-a-json-report-record.md). Decision 10 puts the whole response in the result prompt and each envelope. Over 16,384 bytes, a report or `raw` is redacted. A redacted payload over 16,384 bytes is excerpted and filed, with an excerpt field beside it. The state and transcript keep the full text. Every other decision stays in force.

This ADR partially supersedes [ADR 0202: Report file overlap between concurrent interactive role runs](0202-report-file-overlap-between-concurrent-interactive-role-runs.md). Decision 6 reports each group as `{cwds, paths}` with no cap. A group now carries at most 20 paths and `pathsCount` when cut. The batch overlap report stays unchanged. Every other decision stays in force.

This ADR partially supersedes [ADR 0204: Stop one batch loop or replace its task without interrupting the others](0204-stop-one-batch-loop-or-replace-its-task.md). Decision 6 says the new task text reaches the child through the existing `--task` argument. A task over 8,192 bytes now reaches the child through `--task-file` and a private batch-store file. Every other decision stays in force.

This ADR partially supersedes [ADR 0255: Track role context use and recover from a context-limit failure](0255-track-role-context-use-and-recover-from-a-context-limit-failure.md). Decision 5 and its checkpoint section carry the full report. A checkpoint report is limited to 16,384 bytes and can be omitted when the pending prompt holds it. Every other decision stays in force.

No rule of ADR 0267 is replaced. The `conversation-replaced` checkpoint path of ADR 0325 keeps its behavior. A replacement rerun followed by a context limit drops the worker report, as on base. ADR 0325 decision 8 keeps its report source. The acceptance need holds because the pending report appears once.

## Date

2026-12-28

## Context

Saved runs stayed small. This change prevents a fault that has not occurred yet. Several inputs had no size limit at the prompt or envelope boundary. A task, batch item, worker note, audit focus, child report, `raw` text, checkpoint report, and list field entered a payload without a bound. A context-limit retry sent the same report in the pending prompt and the checkpoint.

## Decision

1. **Operator inputs stop at 65,536 UTF-8 bytes at intake.** The fields are `--task`, `--task-file`, `--worker-note`, batch item `task` and `text`, `--task-template`, `batch set-task`, `--focus`, and `--focus-file`. The refusal names the field, its byte size, and the limit, and quotes no text. The focus limit applies to the trimmed text, because only that text enters the prompt. A stored role task or audit focus resumes without a new check. A batch task is rendered and checked again at each launch.
2. **A rendered batch task over the limit fails only its loop.** The check runs in `launchStart`, before the attempt record and the child. The failed loop keeps its recorded work tree and remaining steps. It records a no-attempt report with the reason, and it releases its claim. The batch exits nonzero for that failed loop. A batch task over 8,192 bytes uses a private task file and `--task-file`, while shorter tasks keep `--task`.

   Note, 2026-12-29 (issue #2796): the claim release in this decision is a request. `releaseOwnClaim` in `src/batch/store.mjs` can keep the claim, as the [note in ADR 0106](0106-foreground-batch-scheduling.md) states.

3. **Refused operators keep exact boundaries.** A batch item `task` or `text` at 65,537 bytes refuses at intake. A batch item `task` at 65,536 bytes starts through a real start path. A batch item `text` at 65,536 bytes is accepted at intake. The largest item text that renders a 65,536-byte task starts, and delivery text counts toward that size. A rendered task at 65,536 bytes starts, one at 65,537 bytes fails its loop, and the appended ADR rule counts toward the size.
4. **Child payload measures.** A `report` and checkpoint `lastReport` use escaped rendered JSON bytes. The escape replaces U+0085, U+2028, and U+2029 with six ASCII bytes. The checkpoint block sends raw JSON, which is never larger than the escaped measure. A `raw` text uses its UTF-8 text bytes. A payload at or under 16,384 bytes stays byte-identical with no new key.
5. **The order is fixed.** Otherwise the full text is redacted by string field before serialization. If the redacted text fits, it is sent whole with no file. Otherwise the excerpt is cut from the redacted text and the full redacted text is written to a file.
6. **Cuts are safe.** A cut never splits a redaction marker, a UTF-8 character, or a surrogate pair. The escaped measure replaces one code point with six ASCII bytes, so a cut stays on a character and marker boundary. The excerpt plus its cut mark fits 16,384 bytes. A report excerpt keeps every key and stays valid per field. `verdict` is never changed.
7. **Report shortening uses one shared cap.** A JSON-escaped per-field cap applies to the longest fields first. `blockers` and `deferred` stay whole while other fields can fit. The same cap applies to `blockers` and `deferred` only when the other fields cannot free enough space.
8. **One conditional field states the excerpt.** `reportExcerpt`, `rawExcerpt`, or `lastReportExcerpt` sits beside the text. Its note states that the text is an excerpt. It holds the full redacted byte size and the file path. A failed write warns, sets the path to null, and states that no file holds the full text.
9. **Excerpt file names and places.** A file name holds the role, the kind, and 16 hex characters of the SHA-256 digest of its content. Equal content writes nothing, and differing content is replaced with private permissions. A role run uses a state subdirectory, and a headless run uses a sibling of an outside transcript path. Another headless run uses a private directory under `stateRoot()`. The run removes that private directory after finish, error, and cancel, and removes the empty parent when safe.
10. **An operator environment root moves the excerpt files.** When `AGENT_LOOP_RUNS_ROOT` names a directory inside the work tree, run state and excerpt files follow it. A transcript outside the work tree has a sibling `.excerpts` directory with no removal command. The user deletes that directory with the transcript. A transcript inside the work tree uses the private directory under `stateRoot()`, which the run removes.
11. **The excerpt directory entry is checked.** Before a write, an `lstat` check refuses a link or a non-directory. The write warns and returns the no-file form.
12. **Read grants cover the excerpt directory only.** A grant applies only on a turn whose run wrote such a file. Other command lines stay byte-identical. No grant weakens an existing deny or read-only guard.
    - Claude uses `--allowedTools` with `Read(//abs/path/**)`.
    - Note, 2027-01-02 (issue #2866): on Windows, in `dontAsk` mode the drive form `Read(//C:/<dirs>/**)` did not match for the plain, spaced, and parenthesized folders, while the POSIX drive form `Read(//c/<dirs>/**)` matched for all three; in `manual` mode the drive form did not match for the plain folder, and the POSIX form and the other folders were not tested there. The adapter still emits the drive form, and no adapter-turn failure was observed because `plan`-mode reads passed without the rule.
    - Codex gets no grant; probes read outside the work tree in all three sandbox modes.
    - Copilot read-only uses `--add-dir`; `read(path)` did not pass path verification outside the work tree. A worker turn already has `--allow-all`.
    - OpenCode adds a grant to its runtime agent entry. It merges an operator `OPENCODE_CONFIG_CONTENT` object and keeps every value. A non-JSON value or a string build permission skips the grant and warns once. A normal worker passes that build-agent grant. A custom default agent keeps its own policy, which can deny the excerpt read.
    - Agy uses `--add-dir`; plan mode stays read-only, and a worker grants workspace access to the excerpt directory only.
    - Muse passes `--permission-profile :unrestricted`; its read tools need no excerpt grant.
13. **Glob characters in a grant.** Claude escapes pattern characters with a backslash in its rule path. OpenCode has no working escape, so it skips the grant and warns for a pattern character. Spaces and the parentheses of `Program Files (x86)` stay ordinary in both rules. A live CLI probe recorded this for each rule.
14. **OpenCode grant probes.** A project config with agent string permission `"allow"` or `"deny"` kept its other access in the installed CLI probe. The top-level `permission.external_directory` form widened shell access under agent string deny. The normal worker therefore keeps the build-agent grant.
15. **Lists cap at 20 entries with a count.** Covered lists are `sharedGitChanged`, `localFiles.copied`, `localFiles.existing`, `localFiles.skipped`, `localFilesDiffer`, `MutationError` message paths, and role overlap group `paths`. A count field or count sentence appears only when entries are cut. The runtime still compares, stores, and records the full list. The batch overlap report stays unchanged.
16. **Priority entries survive a cut.** Priority `sharedGitChanged` entries are `core.bare`, `core.worktree`, `core.hooksPath`, and identity and signing keys. `localFilesDiffer` puts `unknown` entries first, because they appear once only. More than 20 action keys and an equal file with a changed mode are out of bound.
17. **Mutation paths persist in both records.** The envelope and log keep the capped `MutationError` message. When the message is cut, the role state and headless transcript add `errorPaths` with the complete redacted paths. Each path is redacted like other path fields, and one entry stays per raw path. Batch audit reviewer, consolidation, and top-level records store the same redacted paths, and a short list leaves each record byte-identical. No batch or status reader parses paths from the message text.
18. **Recovery sends a report once.** A context-limit retry omits checkpoint `lastReport` only when the pending prompt holds that same report. The prompt builder supplies an explicit fact. An excerpt counts as held. Error results, null reports, repair prompts, refused-finish prompts, plan-mode retries, and first prompts keep the checkpoint report. The checkpoint sentence changes only when the report is omitted.
19. **Out-of-bound inputs stay outside.** A path or link planted by hand is out of scope. A list of more than 20 action keys is out of scope. No normal run creates either one. The bound leaves every acceptance line, guard, regression, and factual statement in force.

## Consequences

- A task or focus at 65,536 bytes is accepted, and one byte more is refused before any turn.
- A child payload under 16,384 bytes stays byte-identical.
- An oversized child payload reaches the parent as an excerpt and a file path, unless the redacted text fits whole.
- A failed file write sends the excerpt with the null path and no failed run.
- A read-only role turn can read the excerpt file under its narrow grant.
- On Windows the narrow grant matched only in the POSIX drive form in `dontAsk` mode; `manual` mode was tested only with the drive form for the plain folder; see the note under decision 12 and issue #2866.
- The removal of the run state removes role excerpt files.
- Batch removal removes an excerpt directory and task file inside the batch store.
- Recovery sends a pending report once instead of twice.
- Each capped list reports its total when entries are cut.
- A short mutation path list leaves records byte-identical.
- A stop or set-task control file written after the last control read is not honored.

## Alternatives

1. **Fail the run when an excerpt file write fails.** Refused. The excerpt still bounds the session, and a failed write costs only the full-file copy.
2. **Cap all lists in the runtime state.** Refused. The runtime compares and stores full lists, and caps only payload fields.
3. **Add a static prompt rule for excerpts.** Refused. The conditional excerpt field states itself, and prompt cost outranks diff size.
4. **Pass `--add-dir` where a read-only allow rule exists.** Refused. Some CLIs load skills and settings from that directory, or grant writes there.
5. **Keep the batch refusal skipped.** Refused. A skipped-only batch exits zero although its item never ran.

## Authors

Andro Marces

## Links

- [Pull request #2750](https://github.com/andromarces/agent-loops/pull/2750)
- [Issue #2724: Limit the size of each input that enters a prompt or an envelope](https://github.com/andromarces/agent-loops/issues/2724)
- [Implementation: limits](../src/lib/limits.mjs)
- [Implementation: role dispatch](../src/role/dispatch.mjs)
- [Implementation: runtime](../src/runtime.mjs)
- [Implementation: checkpoint](../src/lib/checkpoint.mjs)
- [Tests: limits](../tests/lib/limits.test.mjs)
- [ADR 0261](0261-bound-audit-consolidation-prompts-and-trim-audit-reviewer-rules.md)
- [ADR 0204](0204-stop-one-batch-loop-or-replace-its-task.md)
- [ADR 0262](0262-send-one-copy-of-each-child-report-in-the-headless-result-prompt.md)
- [ADR 0277](0277-adopt-an-existing-local-copy-into-the-comparison.md)
- [ADR Index](README.md)
