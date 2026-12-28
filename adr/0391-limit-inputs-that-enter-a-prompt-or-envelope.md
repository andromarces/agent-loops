# 0391. Limit the size of each input that enters a prompt or an envelope

## Status

accepted

## Supersedes

This ADR partially supersedes [ADR 0262: Send one copy of each child report in the headless result prompt](0262-send-one-copy-of-each-child-report-in-the-headless-result-prompt.md). Decision 3 keeps `raw` whole with no bound. Over 16,384 bytes, `raw` is redacted, excerpted, and written to a file, with a `rawExcerpt` field beside it. Every other decision stays in force.

This ADR partially supersedes [ADR 0261: Bound audit consolidation prompts and trim audit reviewer rules](0261-bound-audit-consolidation-prompts-and-trim-audit-reviewer-rules.md). Decision 8 keeps the full focus in the audit reviewer prompt and accepts a 66,000-byte focus file. Operator input now stops at 65,536 UTF-8 bytes before any turn. The audit reviewer prompt keeps a focus within that limit. Every other decision stays in force.

This ADR partially supersedes [ADR 0277: Adopt an existing local copy into the comparison](0277-adopt-an-existing-local-copy-into-the-comparison.md). Decision 4 leaves the init envelope uncapped. The init envelope now caps each list at 20 entries with a count, and reports `unknown` entries first when cut. Every other decision stays in force.

This ADR partially supersedes [ADR 0018: Copy untracked local files into a linked run work tree](0018-copy-local-files-into-a-linked-run-work-tree.md). Decision 13 reports `localFiles` as three uncapped lists. Each list now carries at most 20 entries and a count only when cut. Every other decision stays in force.

This ADR partially supersedes [ADR 0074: Report the side that changed in localFilesDiffer](0074-report-the-side-that-changed-in-local-files-differ.md). Decision 4 caps later dispatches at 20 entries with no count. Every dispatch now caps the list and adds `localFilesDifferCount` when cut. Every other decision stays in force.

This ADR partially supersedes [ADR 0190: Replace the Markdown closing block with a validated JSON report record](0190-replace-the-markdown-closing-block-with-a-json-report-record.md). Decision 10 puts the whole response in the result prompt and each envelope. Over 16,384 bytes, a report or `raw` is excerpted and filed, with an excerpt field beside it. The state and transcript keep the full text. Every other decision stays in force.

This ADR partially supersedes [ADR 0202: Report file overlap between concurrent interactive role runs](0202-report-file-overlap-between-concurrent-interactive-role-runs.md). Decision 6 reports each group as `{cwds, paths}` with no cap. A group now carries at most 20 paths and `pathsCount` when cut. The batch overlap report stays unchanged. Every other decision stays in force.

This ADR partially supersedes [ADR 0255: Track role context use and recover from a context-limit failure](0255-track-role-context-use-and-recover-from-a-context-limit-failure.md). Decision 5 and its checkpoint section carry the full report. A checkpoint report is limited to 16,384 bytes and can be omitted when the pending prompt holds it. Every other decision stays in force.

No rule of ADR 0267 or ADR 0325 is replaced. The `conversation-replaced` checkpoint path of ADR 0325 keeps its behavior.

## Date

2026-12-28

## Context

Several inputs reached a prompt or an envelope with no size limit. An operator could send a task, batch item, worker note, or audit focus of any size. A child report, `raw` text, or recovery checkpoint report could fill a fresh session. List fields could grow without bound. A context-limit retry could send the same report in the pending prompt and the checkpoint.

## Decision

1. **Operator inputs stop at 65,536 UTF-8 bytes at intake.** Refused fields are `--task`, `--task-file`, `--worker-note`, batch item `task` and `text`, `--task-template`, `batch set-task`, `--focus`, `--focus-file`, and a rendered batch task. The refusal names the field, its byte size, and the limit, and quotes no text. A stored role task or audit focus still resumes without a new check. A batch task is rendered and checked again at each launch.
2. **A rendered batch task over the limit skips only its loop.** The skip runs before any work tree, setup command, or child. The launch releases its claim on the usual skipped path.
3. **Child text stops at 16,384 UTF-8 bytes at the payload boundary.** The covered payloads are `report` by its JSON, `raw`, and checkpoint `lastReport` by its JSON. Transcript events, `state.lastResult`, role `lastReport`, gate input, and `role finish` keep the full text. Prompt builders stay pure where they were pure, and callers perform file writes.
4. **The order is fixed.** A payload under the limit stays byte-identical with no new key. Otherwise the full text is redacted by string field before serialization. If the redacted text fits, it is sent whole with no file. Otherwise the full redacted text is written to a file and the excerpt is cut from it.
5. **Cuts are safe.** A cut never splits a redaction marker, a UTF-8 character, or a surrogate pair. The excerpt plus its cut mark fits 16,384 bytes. A report excerpt keeps every key and stays valid per field. `verdict` is never changed.
6. **Report shortening order.** The longest text fields shorten first. `blockers` and `deferred` stay whole while other fields can free enough space.
7. **One conditional field states the excerpt.** `reportExcerpt`, `rawExcerpt`, or `lastReportExcerpt` sits beside the text. It holds the full redacted byte size and the file path. A failed write warns and names no file in that field, and the run continues.
8. **Excerpt file names and places.** A file name holds the role, the kind, and the SHA-256 digest of its content. Equal content writes nothing, and differing content is replaced. Files use private permissions. Role runs use a subdirectory of the state directory. Headless runs with an outside transcript use a sibling directory of the transcript. Other headless runs use a private directory under the runs root, removed when the run ends.
9. **Read grants cover the excerpt directory only.** A grant applies only on a turn whose run wrote such a file. Other command lines stay byte-identical. A grant grants the narrowest read access its CLI offers, never the state directory. No grant weakens an existing deny or read-only guard.
10. **Lists cap at 20 entries with a count.** Covered lists are `sharedGitChanged`, `localFiles.copied`, `localFiles.existing`, `localFiles.skipped`, `localFilesDiffer`, `MutationError` message paths, and role overlap group `paths`. A count field or count sentence appears only when entries are cut. The runtime still compares, stores, and records the full list, and `err.paths` stays complete. The batch overlap report stays unchanged.
11. **Priority entries survive a cut.** Priority `sharedGitChanged` entries are `core.bare`, `core.worktree`, `core.hooksPath`, and identity and signing keys. `localFilesDiffer` puts `unknown` entries first, because they appear once only.
12. **Recovery sends a report once.** A context-limit retry omits checkpoint `lastReport` only when the pending prompt holds that same report. The prompt builder supplies an explicit fact. An excerpt counts as held. Error results, null reports, repair prompts, refused-finish prompts, plan-mode retries, and first prompts keep the checkpoint report. The checkpoint sentence changes only when the report is omitted.

## Consequences

- A task or focus at 65,536 bytes is accepted, and one byte more is refused before any turn.
- A child payload under 16,384 bytes stays byte-identical.
- An oversized child payload reaches the parent as an excerpt and a file path.
- A read-only role turn can read the excerpt file under its narrow grant.
- The removal of the run state removes role excerpt files.
- Batch removal removes an excerpt directory inside the batch store.
- Recovery sends a pending report once instead of twice.
- Each capped list reports its total when entries are cut.
- A failed excerpt write leaves the excerpt with a null path and no failed run.

## Alternatives

1. **Fail the run when an excerpt file write fails.** Refused. The excerpt still bounds the session, and a failed write costs only the full-file copy.
2. **Cap all lists in the runtime state.** Refused. The runtime compares and stores full lists, and caps only payload fields.
3. **Add a static prompt rule for excerpts.** Refused. The conditional excerpt field states itself, and prompt cost outranks diff size.
4. **Pass `--add-dir` where a read-only allow rule exists.** Refused. Some CLIs load skills and settings from that directory, or grant writes there.

## Authors

Andro Marces

## Links

- [Issue #2724: Limit the size of each input that enters a prompt or an envelope](https://github.com/andromarces/agent-loops/issues/2724)
- [Implementation: limits](../src/lib/limits.mjs)
- [Implementation: role dispatch](../src/role/dispatch.mjs)
- [Implementation: runtime](../src/runtime.mjs)
- [Implementation: checkpoint](../src/lib/checkpoint.mjs)
- [Tests: limits](../tests/lib/limits.test.mjs)
- [ADR 0261](0261-bound-audit-consolidation-prompts-and-trim-audit-reviewer-rules.md)
- [ADR 0262](0262-send-one-copy-of-each-child-report-in-the-headless-result-prompt.md)
- [ADR 0277](0277-adopt-an-existing-local-copy-into-the-comparison.md)
- [ADR Index](README.md)
