# 0074. Report the side that changed in localFilesDiffer

## Status

partially-superseded

Partially superseded by [ADR 0075](0075-report-a-copied-source-that-changed-inside-a-turn-window.md), [ADR 0078](0078-record-a-hand-refresh-of-a-copied-local-file.md), and [ADR 0148](0148-omit-dead-rules-from-the-headless-orchestrator-prompt.md).

Partially superseded by [ADR 0277: Adopt an existing local copy into the comparison](0277-adopt-an-existing-local-copy-into-the-comparison.md). The replaced parts are decision 1's set of hashed files (an adopted existing copy gets a stored hash too), decision 2's init envelope (it carries `localFilesDiffer`), decision 3's meaning of `unknown` for an existing copy (reported once on the init envelope), decision 4's cap (the init envelope is not capped), and the Consequences sentence that the state file grows by one hash per copied file (an adopted existing file adds one too).

- Decision 5's action for `changed: "source"`: superseded by [ADR 0075](0075-report-a-copied-source-that-changed-inside-a-turn-window.md). When `localSourceChangedInTurn` names the path, the parent reports it under `open` and asks the user before a refresh.
- Decision 2's init-hash compare and decision 3's init-hash comparison: superseded by [ADR 0078](0078-record-a-hand-refresh-of-a-copied-local-file.md). Both sides are compared with the stored hash, which a recorded refresh updates.
- Decision 5's source action: superseded by [ADR 0078](0078-record-a-hand-refresh-of-a-copied-local-file.md). That action names `role refresh-local`.
- Decision 5's headless-prompt statement: superseded by [ADR 0148](0148-omit-dead-rules-from-the-headless-orchestrator-prompt.md). The headless prompt omits the `localFilesDiffer` rules, because a headless result cannot carry the field. The interactive documentation keeps them.

The rest remains in force:

Partially superseded by [ADR 0391: Limit the size of each input that enters a prompt or an envelope](0391-limit-inputs-that-enter-a-prompt-or-envelope.md). Decision 4's later-dispatch cap now adds a count when cut, and the init dispatch carries the same cap and count. The rest of decision 4 stays in force.

- Decision 1's init hash write for a file that init copied.
- Decision 3, except the init-hash comparison and the init report of an existing copy.
- Decision 4's redaction and sort, and the 20-entry cap of a later dispatch.
- Decision 5's action for `changed: "copy"` and for a source that no turn window names, on the interactive path.

## Date

2026-11-05

## Context

ADR 0018 copies ignored local files into a linked run work tree. `localFilesDiffer` names a copy that differs from its source after init. The name does not say which side changed. A source change needs a manual copy refresh, while a copy change is a rule breach. The parent cannot read a secret file to decide. Issue #1501 records an observed `.env` case.

## Decision

1. **Init hash.** The init stores a SHA-256 hash of each copied file in the run state as `localFilesCopiedSha256`. The hash never reaches an envelope, a log line, or an error text. Partially superseded by [ADR 0277](0277-adopt-an-existing-local-copy-into-the-comparison.md): an existing copy that the init adopts also gets a stored hash.
2. **Side report.** A later dispatch compares each source and copy with its init hash. The envelope lists `localFilesDiffer` as `{path, changed}` entries, absent when neither side changed. `changed` is `source`, `copy`, or `both`. Partially superseded by [ADR 0277](0277-adopt-an-existing-local-copy-into-the-comparison.md): the init envelope also carries the field.
3. **Fail closed.** A legacy state with no hash field or a malformed hash value reports `unknown`. `unknown` never means no change. Partially superseded by [ADR 0277](0277-adopt-an-existing-local-copy-into-the-comparison.md): an existing copy that the init cannot adopt, a read failure included, is reported once as `unknown` on the init envelope. A side counts as changed when it is missing, unreadable, or its hash differs from the init hash. A path with both sides changed reports `both`, and only a path that both sides prove unchanged is left out.
4. **Report shape.** Paths keep the redaction and 20-entry cap of the other path fields. The plain-list shape changes, and the docs state the new shape. Partially superseded by [ADR 0277](0277-adopt-an-existing-local-copy-into-the-comparison.md): the init envelope is not capped.
5. **Actions.** The docs and the headless prompt tell the parent to refresh the copy for `source` and to report a breach under `open` for `copy`.

## Consequences

- A parent can act on the reported side without reading the file.
- A legacy state reports every copied path as `unknown` once. The parent refreshes or re-inits.
- The state file grows by one hash per copied file, never by content. Partially superseded by [ADR 0277](0277-adopt-an-existing-local-copy-into-the-comparison.md): an adopted existing file adds one hash too.
- A source that changes and returns to the init bytes is not reported.
- A copy that a turn changes and restores is not reported.

## Alternatives

1. **Two lists**: rejected. One list with a side keeps each path and its cause together.
2. **Report the side from source and copy alone**: rejected. A turn can change both to the same bytes.
3. **Treat a legacy state as unchanged**: rejected. It cannot prove the side, so it fails closed.

## Authors

Andro Marces

## Links

- [Issue #1501](https://github.com/andromarces/agent-loops/issues/1501)
- [Pull request #1503](https://github.com/andromarces/agent-loops/pull/1503)
- Implementation: `hashCopiedLocalFiles` and `findLocalFileChanges` in `src/lib/local-file-changes.mjs`, the init hash and envelope report in `src/role/dispatch.mjs`
- Documented in [Local files in a linked work tree](../docs/reference/harness-entry-points.md#local-files-in-a-linked-work-tree), [Local files copied into the work tree](../docs/orchestrator/local-files-copy.md), and the headless orchestrator prompt in `src/prompts/orchestrator.mjs`
- Extends [ADR 0018](0018-copy-local-files-into-a-linked-run-work-tree.md)
- Partially superseded by [ADR 0277: Adopt an existing local copy into the comparison](0277-adopt-an-existing-local-copy-into-the-comparison.md)
- [ADR Index](README.md)
