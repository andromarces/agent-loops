# 0042. Remove the reviewer scratch folder in the runtime

## Status

partially-superseded

Superseded by [ADR 0428: Remove the scratch directory of a failed setup only by a known identity](0428-remove-the-scratch-directory-of-a-failed-setup-only-by-a-known-identity.md):

- Decisions 3 and 4, the removal time of the folder of a failed setup: any such removal runs before the before-snapshot.
- Decision 5, the delete call, the leaf link rule, and the parent prune of a failed setup: the delete uses `fs.rmSync`. A link or junction at the folder path stays in place, and the `rev` and `.agent-loop` parents stay.

Decisions 3 to 5 remain in force for the folder of a successful setup. The rest of decision 5 also remains in force for a failed setup. Decisions 1, 2, and 6 to 8 remain in force.

## Date

2026-10-17

## Context

The reviewer prompt tells the reviewer to remove the output that it wrote under an ignored path (issue #906). A Codex reviewer cannot always do that, because its automatic approval review can refuse the delete command. The output then stays in the target work tree, for example `.wrangler` folders, test cache folders, and pnpm junctions. No runtime step removed it (issue #920).

## Decision

1. **One folder per reviewer turn.** Before the turn, the runtime creates `<work tree root>/.agent-loop/rev/<id>`, with an 8-character hex id. The path stays short (issue #903). The reviewer prompt names the folder as the first place for probe and test output, and states that the runtime removes it. A worker turn and the task-only reviewer turn get none.
2. **Ignore rule inside the folder.** The folder holds a `.gitignore` that contains `*`. That rule ignores the folder and the `.gitignore` itself. The choice needs no change to the target `.gitignore` or to `.git/info/exclude`, and it holds in a linked work tree, where `.git` is a file. Git lists no directory whose files are all ignored, so the mutation check sees none of it.
3. **Order.** The runtime creates the folder before the before-snapshot. It removes the folder after the after-snapshot, in a `finally` around the mutation check. The folder is ignored, so neither snapshot lists it. The removal can neither read as a reviewer mutation nor hide one. A write to any other ignored path is still no mutation.
4. **Every outcome.** The removal runs after an ok turn, a handled error, a cancel, a detected mutation, and a snapshot failure.
5. **No link following.** The removal uses `fs.rm` with `recursive` and `force`. It unlinks a symbolic link or a Windows junction as an entry and never follows it. Nothing outside the folder is deleted. Before the removal, the runtime checks with `lstat` that `.agent-loop` and `.agent-loop/rev` are real directories. If either is a link, a junction, or not a directory, the runtime logs a `warn` line and deletes nothing. The runtime then removes the empty `rev` and `.agent-loop` folders with a plain `rmdir`, which fails on a folder that holds another entry.
6. **Failure is soft.** A failed creation logs a warning at `warn`, and the turn runs with the earlier prompt wording. A failed removal logs a warning at `warn` and never fails or halts the run.
7. **Kept rule.** The `Notes` rule of issue #906 stays for output outside the scratch folder.
8. **Removal rule exception.** The ignored-path removal rule names the scratch folder as an exception, and tells the reviewer not to delete it (issue #997). A refused delete command then adds no `Notes` line. A prompt without a scratch folder keeps the earlier removal rule.

## Consequences

- A reviewer that cannot delete leaves no scratch output when it writes to the named folder.
- Output outside the folder still depends on the reviewer. The runtime does not remove it.
- A reviewer that swaps a parent folder for a link between the check and the removal can still steer the removal. Node has no directory-handle delete. The check runs immediately before `fs.rm` to keep that window short.
- A refused removal leaves the scratch folder in the work tree and logs a `warn` line.
- A repository that tracks a file under `.agent-loop/rev` can show a change during a turn.
- A removal on a real Windows junction is verified on Windows 11 Pro Insider Preview 26H2 (build 10.0.26320.10270), Node v27.0.0-alpha.0.5.0, Git 2.56.1.windows.1, Codex CLI 0.181.0-alpha.18 (model `gpt-6.2-sol`, real provider), `commit 70e3fb74` (2026-12-25): in a real `role dispatch --role reviewer` turn in a disposable repository, the reviewer created a junction (`LinkType: Junction`, `Attributes: Directory, ReparsePoint`) with `New-Item -ItemType Junction` inside `<repo>/.agent-loop/rev/<id>`, and after the turn exited `0` (`status: ok`) the scratch folder and both empty parents were gone while the target sentinel file stayed intact. A control that called `removeReviewerScratch` with `.agent-loop/rev` itself as a real Windows junction logged a `warn` (`is a link or not a directory`) and left the target sentinel intact. In a separate disposable folder outside every repository, `pnpm install --offline` with `pnpm 12.30.1` and a local `link:` dependency exited `0` (`2026-12-25T09:43:26.222Z` to `2026-12-25T09:43:26.386Z`) and created `LinkType: SymbolicLink` (`Attributes: Directory, ReparsePoint`, target `..\..\probe-target-r2`) rather than a junction. The reviewer turn also obeyed its no-install rule, so no pnpm-created junction was tested.

## Alternatives

1. **A folder outside the repository, in the OS temp directory.** Not taken. A Codex reviewer often cannot delete there, and a sandboxed turn can lack write access there (issue #885).
2. **A line in `.git/info/exclude`.** Not taken. It changes the shared Git directory of every linked work tree, and the path differs when `.git` is a file.
3. **A line in the target `.gitignore`.** Not taken. It changes a tracked file.
4. **Remove all ignored output.** Rejected. It deletes `node_modules` and any output that a later step needs.

## Authors

Andro Marces

## Links

- [Issue #920](https://github.com/andromarces/agent-loops/issues/920)
- [PR #922](https://github.com/andromarces/agent-loops/pull/922)
- Related issues: #865, #885, #903, #906
- [ADR 0038: Run the Codex reviewer with no sandbox by default](0038-run-the-codex-reviewer-with-no-sandbox-by-default.md)
- Implementation:
  - Source: `src/lib/reviewer-scratch.mjs`, `runChild` in `src/child-turn.mjs`, `reviewerPrompt` in `src/prompts/reviewer.mjs`
  - Tests: `tests/lib/reviewer-scratch.test.mjs`, `tests/child-turn.reviewer-scratch.test.mjs`, `tests/prompts/reviewer.test.mjs`
  - Docs: `docs/orchestrator-instructions.md`, `docs/reference/reviewer-safety.md`
- [ADR Index](README.md)
