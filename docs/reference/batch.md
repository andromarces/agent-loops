# Batch runs

`agent-loop batch start` owns one batch of issue, pull request, and task items for its whole life. It runs in the foreground and prints progress on stderr. It returns one JSON summary on stdout when every selected issue is terminal, when an owner decision is pending, or when the batch is interrupted. There is no daemon and no detached supervisor. [ADR 0106](https://github.com/andromarces/agent-loops/blob/main/adr/0106-foreground-batch-scheduling.md) is the design.

## Commands and settings

```bash
agent-loop batch start --repo <main work tree> --issue 1709 --issue 1710 \
  --orchestrator codex --worker claude --reviewer agy --loops 2 --max-steps 20
agent-loop batch start --repo <main work tree> --items-file items.json \
  --orchestrator codex --worker claude --reviewer agy --loops 2 --max-steps 20
agent-loop batch start --repo <main work tree> --from-audit <audit id> \
  --orchestrator codex --worker claude --reviewer agy --loops 2 --max-steps 20
agent-loop batch status --batch <id>
agent-loop batch resume --batch <id>
agent-loop batch answer --batch <id> --decision <decision id> --option <key>
agent-loop batch stop --batch <id> --item <item id> [--reason <text>] \
  [--keep-claim | --release-claim]
agent-loop batch set-task --batch <id> --item <item id> \
  (--task <text> | --task-file <path>)
agent-loop batch remove --batch <id>
```

`start` requires `--repo` (the main work tree, never a linked one), one item source, `--orchestrator`, `--worker`, `--reviewer`, `--loops` (1 to 64), and `--max-steps`. The item source is explicit `--issue <n>` entries (launch order, duplicates refused). The other forms are a `--items-file <path>` JSON list, or `--from-audit <audit id>` for the frozen set of a finished audit. Two sources together, and a command with none, are refused. It accepts `--base`, `--work-tree-root`, `--task-template`, `--require-specification`, `--trial-merge`, `--trial-merge-all`, `--setup-cmd`, `--setup-timeout`, `--test-cmd`, `--test-cmd-timeout`, `--timeout`, `--reviewer-sandbox`, and the `--<role>-model` and `--<role>-effort` flags. The remaining values keep their headless defaults, and every supplied value goes through the headless parser.

`--items-file` holds a JSON list of items `{ kind, number | text, mode, task, id }`. `kind` is `issue`, `pr`, or `task`. `mode` is `work-first`, `review-first`, or `review-only`, the same values as the single-task `--mode`. The default is `work-first` for an issue and for a task, and `review-first` for a pull request. `task` replaces the task template for that item only, and renders the same placeholders as `--task-template`. A `task` item needs a short unique slug `id`, and its task text in `text`.

A missing, malformed, or duplicate identity, an unknown kind or mode, and a malformed item each exit 2 before any state write. A `task` item runs on branch `batch/<batch id>/task-<id>` in the work tree `task-<id>`. In `work-first` and `review-first`, its worker pushes that branch and opens one pull request whose body states the task and holds no closing keyword. The loop then ends through `--require-ci` for that pull request.

`--base` defaults to the remote default branch and is refused when `origin/<base>` does not exist. `--work-tree-root` defaults to `<repo parent>/<repo name>-batch-<batch id>`. A root inside any Git work tree, or one the batch cannot write, is refused. A batch that moves into `completed` or `failed` removes the root when it is empty and its recorded path is the derived default; a root passed with `--work-tree-root` otherwise stays. A resume of a batch that had already ended does not remove the root.

The task template and a per-item `task` accept `{issue}`, `{title}`, `{branch}`, `{repo}`, and `{repoSlug}`. `{issue}` is the item number, or the identity `task-<id>` for a free-text task. `{title}` is the loop title, or the item text for a free-text task. `{branch}` is the loop branch. `{repo}` is the canonical path of the main work tree named by `--repo`, so `--repo .` renders that absolute path rather than `.`. `{repoSlug}` is the GitHub `OWNER/NAME` of the `origin` remote, which is the remote that the base branch is read from, so a `gh ... --repo` argument needs `{repoSlug}`. The batch reads `{repoSlug}` with `gh repo view <origin URL>` before launch when the template or a per-item task names it, under the same 60-second read bound as other batch `gh` reads. A failed read exits 2 before any state write. A single-brace placeholder renders its value. A doubled brace renders one literal brace, so `{{mg}}` renders `{mg}` and `\d{{2,4}}` renders `\d{2,4}`; the text an escape produces is never read again as a placeholder, and neither is a substituted value that holds braces. An unknown single-brace placeholder is a usage error whose message names the escape. An escaped `{{issue}}` is literal text and does not satisfy the `{issue}` requirement. A lone `{` or `}` with no pair stays literal. A template without `{issue}`, when an issue item uses it, is a usage error; a per-item `task` needs no `{issue}`. For a free-text task, `{issue}` is its identity `task-<id>`, and `{title}` is its text. The default issue template names the issue, the branch push, and the closing pull request. A pull request item uses a review-oriented default template, and a task item delivers its own text plus the push and pull-request instructions.

`--max-steps` is required. A duplicate or conflicting sandbox flag and a runs root inside any Git work tree are also refused. An unknown model or effort value logs one warning. `--timeout 0` passes no timeout to each headless child.

Every refusal happens before a claim, work tree, checkpoint, or child exists, and exits 2.

## Host sleep

`batch start` and `batch resume` hold a system sleep assertion until the command ends. The assertion is `caffeinate -i -w <pid>` on macOS, `systemd-inhibit` on Linux where present, and a `SetThreadExecutionState` helper on Windows. A host that cannot take one logs one warning and continues. A headless `agent-loop` run holds the same assertion.

When a child turn times out, macOS logs the part of the turn window that the host spent asleep, read from `pmset -g log`. Linux and Windows log that the asleep time is not known.

## Selection and eligibility

The runtime selects no item. The skill resolves the request into explicit `--issue` numbers, an explicit `--items-file` list, or the frozen set of a finished audit with `--from-audit <audit id>`. That set is frozen at `start`. A later resume reads the same set.

An issue or pull request opened after `start` is never added, and an item removed from the set is not replaced. A mixed request such as "work on every item of my local list, and review every open pull request" is resolved by the skill. The result is one `--items-file` list: each local item becomes a `task` item with its own slug, and each pull request becomes a `pr` item. The runtime adds no query selector such as "all open pull requests".

`--from-audit` reads the frozen set of an audit in the `created` state, in the stored order, without sorting or dedupe. It refuses with exit 2 before any state write when the audit is unknown, unreadable, running, paused, `needs-owner`, or interrupted. It also refuses an audit that has a `pendingCreate` write that was not reconciled, or one that holds a `created` entry outside its frozen set. It refuses an audit that belongs to another repository, or has an empty, malformed, or duplicate set. The audit command never starts a batch, and the batch command never starts an audit. [ADR 0119](https://github.com/andromarces/agent-loops/blob/main/adr/0119-start-a-batch-from-the-frozen-issue-set-of-a-finished-audit.md) is the design.

Before each launch the batch refreshes one item and skips it with one named reason:

- an issue keeps the reasons `closed`, `blocked`, `claimed`, and `closed-by-open-pr`. An issue that is actually a pull request number is skipped as `is-pull-request` and never launched as new work. `not-specified` applies only with `--require-specification`; without it an issue with no `## Acceptance` heading launches.
- a pull request item reads its state, fork flag, and head. A closed or merged pull request is skipped as `pr-closed`. A head in another repository is skipped as `pr-head-foreign` in `work-first` and `review-first`, and runs in `review-only`. A head that differs from the head frozen at start is skipped as `pr-head-moved`, and the reason names both heads. A live claim of another batch skips it as `claimed`.
- a task item checks only its claim.
- `eligibility-unverified`: the read failed, or returned an unreadable value.

A pull request item runs in a work tree on its head branch in every mode. The head is fetched through `refs/pull/<n>/head`, and a fetched commit that differs from the head frozen at start skips the item as `pr-head-moved`. A missing local branch is created at that head. A branch at the head or behind it is used, with a fast-forward in the second case. A branch with commits the frozen head lacks is skipped as `pr-branch-diverged`.

One checked out in another work tree is skipped as `pr-branch-checked-out`. No branch is forced or reset. On resume, a moved head is accepted only when the loop's own transcript records that head from a worker or reviewer turn. The frozen head must also be an ancestor of it. Any other move stops as `needs-owner` with a reason that names both heads.

`work-first` and `review-first` pass `--pr` and `--require-ci` for that pull request, and a worker correction is pushed with `git push -u origin <branch>`. When the gate read returns `rulesets-unreadable`, the child gets `--compare-head <n>` instead, with no `--pr` and no `--require-ci` (ADR 0186). `review-only` passes none of `--pr`, `--require-ci`, and `--require-accept`, and the loop finishes after its reviewer turn. A `review-only` item ends `succeeded` after that turn, and its report records the reviewer verdict, findings, blockers, notes, and deferred items in separate fields. A `reject` is information, not a failure. A pull request item whose head is in another repository runs on a local branch at the pull request head in `review-only`.

A failed batch-wide read pauses the queue, leaves the unread issues `queued`, and resumes them on the next `batch resume`. The skip report is part of the summary and the checkpoint.

## Loop slots and test slots

`--loops` bounds live headless runs of one batch. It is not machine-wide. A free slot is filled from the frozen set in order. A run holds its slot until it is terminal or the batch stops. A `needs-owner` loop becomes a pending decision and releases its slot once no recorded child process is live. A `waiting` loop holds no slot.

Every `--test-cmd` run still passes through the machine-wide test slot, whose default count is 1. Two loops can therefore run together while their full suites serialize.

## Owner decisions

A loop that stops as `needs-owner` records a pending decision. The decision has a unique id, the reason, the evidence, two option keys, and one recommendation. A normal state offers `resume`, which is recommended, and `abandon`. A loop whose step count cannot be proven offers `abandon`, which is recommended, and `skip`. A loop that exits 4 offers the normal options under reason `pr-head-unresolved`.

`batch status` shows the decision state, the option keys, and the recommendation. A pending decision keeps its claim, work tree, transcript, and remaining budget. It holds no loop slot once no recorded child process is live.

`agent-loop batch answer` binds one listed option to one decision. The answer file is created with no overwrite, so two answers to one decision have exactly one winner. An unknown batch, an unknown decision, another batch's decision, an answered decision, and an unlisted option exit 2 and write nothing.

An answer of `resume` puts the loop back in the queue, and `batch resume` continues it with the remaining budget. An answer of `abandon` ends the loop as `failed` with reason `owner-abandoned` and releases its claim. An answer of `skip` ends it as `skipped` with reason `owner-skipped` and releases its claim. A malformed decision or answer fails closed and is reported.

## Stopping one loop or replacing its task

`agent-loop batch stop --batch <id> --item <item id>` stops one item of a running batch and leaves every other loop running. `--item` is the identity that `batch status` shows: an issue number, `pr-<n>`, or `task-<id>`. The stopped loop keeps its work tree, branch, transcript, and pull request, and the command records the status `stopped` with a reason. The default reason is `stopped by owner`; `--reason <text>` records another one.

The claim option is `--keep-claim` by default, because the work tree, branch, and pull request remain. `--release-claim` releases the local claim of that item. The two flags cannot be combined. The loop checkpoint records `claimState: "kept"` or `claimState: "released"`, and `batch status` shows it. A queued, waiting, or paused loop becomes `stopped` before it launches. A running loop's child receives a cooperative cancel alone (SIGINT on POSIX, or a per-attempt cancel file that the headless runtime observes, with a bounded process-tree end), and the loop records the stop after the child finalizes its transcript.

`agent-loop batch set-task --batch <id> --item <item id> (--task <text> | --task-file <path>)` replaces the task text of a queued, waiting, paused, or running item. The two text flags are mutually exclusive, and a missing or blank text is refused. The text is literal: no placeholder is rendered. The replacement is stored in the loop checkpoint and in the frozen item list, so a later launch and `batch resume` use it instead of the text frozen at start. A queued or waiting loop keeps its status and uses the new text when it launches. A running loop's child is stopped alone, and the loop returns to the queue with the new text and its remaining step budget; the other loops keep running. The checkpoint records `taskSource` with the source kind (`inline` or `file`), the file's base name for a file source, and the source time. `batch status` shows `task`, `taskText`, and `taskSource`.

Both commands write one exclusive control file per item under `controls/` in the batch store. A live supervisor holds an owner lease under `supervisors/` and consumes the file; when no supervisor lease and no live child exist, the command applies the change to the checkpoint directly under the short `controls.lock` gate. A live batch owns every checkpoint and claim transition. A request for a loop whose per-loop ownership lock another live process holds stays pending for that owner. A replaced loop becomes schedulable only after its control file and per-loop lock are gone. A transient sharing failure is retried; a persistent one leaves the recoverable file on disk and the batch reports `paused` instead of `completed`. A fresh resume reaps a dead-owner loop lock through the guarded stale-lock path and removes a terminal item's leftover control file before it reports `completed`; the guarded acquisition and the nonce release both use the bounded EPERM/EBUSY retry, a live owner is never retried or removed, and a live or unremovable lock or a persistent control-file cleanup keeps the batch `paused` with a non-zero exit. A second request for an item whose request is still pending is refused. A refused flag combination, an unknown batch or item, an item that already ended, and a missing value exit 2 and write nothing. [ADR 0204](https://github.com/andromarces/agent-loops/blob/main/adr/0204-stop-one-batch-loop-or-replace-its-task.md) is the design.

## Removing a finished batch store

`agent-loop batch remove --batch <id>` removes one batch store, `<runs root>/batches/<batch id>/`, when the batch is finished. It removes the store only when all of these hold:

- `batch.json` status is `completed`.
- Every loop is `succeeded`, `skipped`, `failed`, or `stopped`. A `needs-owner`, `interrupted`, `waiting`, `running`, or `queued` loop keeps the store.
- No loop record names a decision without an answer. A historical decision file left by a stop that cleared the loop no longer keeps it.
- No loop of this batch holds a live claim. A claim of another batch is neither a keep reason nor removed.
- No live supervisor lease, control lock, or batch lock holds the batch.
- The recorded batch work-tree root no longer exists.

Any other state keeps the store and exits 1 with the first failing reason. A `running`, `interrupted`, or any other non-`completed` status keeps it with the status as the reason. A kept store gets no write: no `batch.json` update and no marker file. A refusal because another owner holds a lock writes nothing and leaves that lock in place.

Before it reads the store, the command checks that `batches` and the store root are real directories, not a link or junction, and that the real path of the store sits directly inside the real path of `batches`. It repeats those checks and the store identity under the batch lock before the rename, and checks the tombstone identity after the rename. A linked or replaced store is refused with exit 1 and its target is untouched. The command also refuses a runs root inside any Git work tree, as `batch start` and `batch resume` do. Lock acquisition never creates the store directory.

The command deletes only the batch store directory. It never deletes, releases, or edits a claim file or any other path, of this batch or another batch. A live claim of this batch is a keep reason. The delete follows no link or junction: a link inside the store is unlinked, and its target survives.

A removal first renames the store to the tombstone `<runs root>/batches/.remove-<batch id>`, then deletes the tombstone. A rename that fails keeps the original store intact, prints the summary with the reason, and exits 1; run the command again later. A delete that fails after the rename leaves the tombstone, prints the summary with the failure, and exits 1; a later `batch remove --batch <id>` finishes the deletion and exits 0, even when the store is already gone. A retry also finishes a stranded empty store path left beside the tombstone by a paused concurrent remove, and releases the locks that failed attempt left in the tombstone. A store with real content beside a tombstone keeps both and names the reason.

An unknown batch id or a missing store exits 2 and removes nothing. An invalid batch id, such as one with a path separator or `..`, is refused with exit 2 before any filesystem access. A removed store exits 0 with `status: "removed"`. [ADR 0205](https://github.com/andromarces/agent-loops/blob/main/adr/0205-remove-a-finished-batch-store.md) is the design.

## Waiting for a blocker merge

An issue with an open blocking issue becomes `waiting` instead of a final skip. The checkpoint records `skipReason: "blocked"` and `blockingIssues`, and the issue holds no claim, work tree, or slot.

The batch re-checks a waiting issue every 15 seconds on a monotonic clock. A closed issue is reported as `skipped` with reason `closed` and launches nothing. A failed poll read logs a warning and retries on the next poll. When every blocker closes, the issue returns to the queue and launches in the next free slot, with no new start command.

A waiting issue keeps the foreground command live until its blockers close or the command is interrupted. A pending decision does not keep it live, because only the owner can answer it.

## Notifications

On macOS and Windows the batch sends a desktop notification for four events. The events are a new pending decision, a required owner merge, a state where only owner merges remain, and batch completion. Linux and other platforms spawn nothing.

The notifier passes the text as an argument on macOS and as environment values on Windows. The text never enters a script. The notifier bounds the text, the process time, and its own child. A failure logs a warning and never fails the batch.

## Claims and checkpoints

The local claim of one repository and item is `<runs root>/batches/claims/<repo key>/<identity>.json`. The repo key is the first 12 hex characters of the SHA-256 of the canonical main work tree path with the Windows drive letter lowercased. An issue identity is its number, a pull request identity is `pr-<n>`, and a task identity is `task-<id>`. It is created atomically with no overwrite, and a partial or unparseable claim counts as held. A claim exists from launch until the loop is terminal. A `failed` loop releases it; an `interrupted` or `needs-owner` loop keeps it. A `stopped` loop keeps it by default and releases it with `--release-claim`.

The batch store is `<runs root>/batches/<batch id>/`. In it, `batch.json` holds the frozen item list, settings, and batch status; `loops/<segment>.json` holds one checkpoint. `transcripts/<segment>.json` holds the headless transcript; `logs/<segment>.<attempt>.log` holds the child output. The segment is `issue-<n>` for an issue, `pr-<n>` for a pull request, and `task-<id>` for a task. The runs root is `AGENT_LOOP_RUNS_ROOT`, else `<os tmpdir>/agent-loops/runs`. Set it to a stable path when a checkpoint must survive a reboot.

The store also holds `decisions/<decision id>.json`, `answers/<decision id>.json`, one `controls/<segment>.json` per pending stop or set-task request, one `supervisors/<pid>.<id>.json` lease per live supervisor, and `cancels/<segment>.<attempt>.cancel` for a cooperative child shutdown. Each file is created with no overwrite, and a partial or unreadable file fails closed.

Checkpoints are written on an event only. The events are `start`, a launch, a skip, a child exit, a reconciliation change, a decision or wait change, and the final status. There is no heartbeat and no periodic write. `batch status` writes nothing. A resume with no actionable work writes no checkpoint and creates no supervisor lease; an already-`waiting` manifest stays unchanged, while a stale `running` manifest updates to `waiting`.

## Loop statuses and the summary

A loop is `queued`, `running`, `waiting`, `succeeded`, `skipped`, `failed`, `stopped`, `needs-owner`, or `interrupted`. `batch status` reports a `running` loop whose recorded owner is dead as `stale` and names `batch resume` as the next action. It also shows each pending decision's options and recommendation, each required merge, and the completion state. A `needs-owner` loop with reason `pr-head-unresolved` names its pull request and the next action. The pull request is the declared one, or the undeclared one when no declaration exists.

`start` and `resume` print progress on stderr and one JSON object on stdout with the batch id, status, and one entry per item. Each entry holds its identity in `issue` (an issue number, `pr-<n>`, or `task-<id>`). A non-issue item also holds its `kind` and `mode`. The entry holds loop status, reason, work tree, branch, pull request, attempts, steps used, and remaining steps. A replaced task also holds `task`, `taskText`, and `taskSource`, and a stopped loop holds `claimState` as `kept` or `released`.

A loop whose runtime refused to declare the pull request its worker opened also holds `prUndeclared`, the resolved number, or `null`. A declared `pr` always wins. `batch status` names the undeclared pull request beside the finish report.

It also holds log, transcript, cleanup result, and report. A `review-only` report also holds the reviewer `verdict` (`accept`, `reject`, or `unknown`). It keeps the reviewer findings, blockers, notes, and deferred items in `reviewerFindings`, `reviewerBlockers`, `reviewerNotes`, and `reviewerDeferred`. A batch that names only `--issue` keeps the previous entry shape.

A `succeeded` loop whose finish summary holds a `notDone` other than `none` also holds `partial: true` and `partialReasons` with `not-done`. A `succeeded` issue loop also holds them with one delivery reason: `no-pull-request` when it records no pull request number, `pull-request-does-not-close-issue` when its pull request does not name the issue among the issues it closes, and `closing-reference-unread` when that evidence cannot be read. The closing evidence is read through the same helpers as the eligibility check, but counts only the closing references whose repository equals the batch repository, compared by owner and name without case or trimming, plus the body keywords of a pull request whose base is not the default branch and its commit messages. It is read once when an issue loop succeeds, for the pull request of the final attempt, declared or undeclared. A failed call, a reply without a closing reference list, a closing reference with no repository identity, and a commit list that reaches the 250-commit page without naming the issue each log one warning and read as `closing-reference-unread`, so unreadable evidence never reads as delivered. A reference to another repository, or one whose identity is malformed, is not closing evidence for the loop. The eligibility check excludes an issue by a closing reference's number, except a reference whose present identity splits into owner and name and names another repository. A missing identity, an identity that does not split, and the batch repository itself, compared by owner and name without case, keep the exclusion. A failed or missing batch repository identity read also keeps the exclusion and pauses the queue. A loop without a reason omits both fields. `batch status` reports `completion.complete: false` while a partial loop exists, so a partial delivery never reads as fully delivered. [ADR 0178](https://github.com/andromarces/agent-loops/blob/main/adr/0178-mark-a-succeeded-loop-that-does-not-deliver-its-item.md) is the design, and it partially supersedes decision 8 of [ADR 0110](https://github.com/andromarces/agent-loops/blob/main/adr/0110-release-batch-slots-on-owner-decisions.md). [ADR 0179](https://github.com/andromarces/agent-loops/blob/main/adr/0179-admit-an-issue-whose-only-open-closing-reference-names-another-repository.md) partially supersedes decision 6 of ADR 0178.

A batch that reaches `completed` or `failed` holds one `overlapGroups` list in the summary and in `batch status`. Each group holds `pulls` and `paths`. `pulls` lists the pull requests of succeeded loops that change at least one common file. `paths` lists the paths that at least two of them change.

The pull request of a succeeded loop is its `pr`, else its `prUndeclared`, as the merged proof and `batch status` take it. A chain of shared paths joins one group. A batch with no common file holds an empty list. Without `--trial-merge` and `--trial-merge-all`, the batch only reports the groups and merges, combines, and tests nothing.

The changed files of one pull request come from the paginated REST file list, read from the repository host of the batch, with every `Link` target judged against that same host. The list is checked against the changed-file count of that pull request, and the pull request head and base are read before and after it. A list that the read cannot prove complete, because a read fails, the head or the base changes, the list length differs from the count, the list reaches the 3000-file API cap, it repeats a path, or an entry names no path, is reported in `overlapIncomplete`. That field holds the pull request numbers whose file list was unread or unprovable, and it is empty when every list is complete. A warning names each such pull request, and a failed repository-name read logs one warning for each pull request it marks incomplete. A succeeded loop that names neither a declared nor an undeclared pull request number is left out of the comparison and named in one warning, so a missing number never reads as no overlap. A failed read never fails the batch. The overlaps are read before the batch is recorded `completed` or `failed`. A cancel during the read exits `130`, and the batch records `interrupted` only when no terminal status is stored: a `completed` or `failed` status that another process already stored stays, while the canceled command still exits `130`. Under the batch lock, a finalizer saves the report only when none is stored, never replaces a stored report, a failed or slower read included, and never moves a batch that another process recorded `completed` or `failed`. The next `batch resume` computes the report when none is stored. A resume of a batch that already ended keeps the stored lists, except a setup retry whose success delivered a pull request clears them before it records the loop success. The next completion then runs the normal first-completion read and saves a fresh report and trial. A finalizer that read the manifest before the clear refuses its older report and status. [ADR 0176](https://github.com/andromarces/agent-loops/blob/main/adr/0176-report-batch-pull-requests-that-change-the-same-files.md) and [ADR 0177](https://github.com/andromarces/agent-loops/blob/main/adr/0177-read-the-undeclared-pull-request-in-the-batch-overlap-report.md) are the design.

`batch status` also reads the base advance of each loop that holds an open pull request. The pull request state, base-head, and compare reads are REST reads pinned to the batch repository host: the pull request state, base branch, and head, the base branch head, and the merge base of the head with the base branch head through the compare endpoint. The reused pull request file-list proof keeps the overlap report's `gh` repository resolution ([ADR 0176](https://github.com/andromarces/agent-loops/blob/main/adr/0176-report-batch-pull-requests-that-change-the-same-files.md), [ADR 0177](https://github.com/andromarces/agent-loops/blob/main/adr/0177-read-the-undeclared-pull-request-in-the-batch-overlap-report.md)). A loop whose base did not advance holds no `baseAdvanced` field. An advanced base holds `baseAdvanced` with `from`, the merge base, `to`, the base branch head, and `overlappingPaths`. A non-empty overlap also holds `needsCombinedValidation: true` on that loop. The base advance list and the pull request list must each be proved complete. A failed read, a list at the 300-file compare cap, a repeated path, an entry with no path, a moved head or base, a reply without the merge base, and a file-list reply whose range or merge base differs from the first read all report `baseAdvanceError` for that loop, and the other loops and fields still print. A failed repository lookup is retried for the next loop. A loop with no pull request number, or whose pull request is not open, makes no base read. The read stores nothing, and `batch status` still writes nothing. [ADR 0195](https://github.com/andromarces/agent-loops/blob/main/adr/0195-report-a-base-branch-advance-that-overlaps-a-loop-pull-request.md) is the design.

With `--trial-merge` on at start, the batch trial-merges each overlap group before it records `completed` or `failed`. With `--trial-merge-all`, it instead trial-merges every succeeded loop pull request head as one group, in loop order, whether or not paths overlap. That group replaces the overlap groups, and `overlapGroups` is still computed and reported. The retry marker names the loop that was retried from setup-failed, so only that loop's outcome triggers the reset write. The retry launch marks the batch `running` and clears the pause reason, as main's resume does before it launches a loop; it does not advance the epoch, reset the notification flag, or clear the report or trial. An epoch-bumping write runs before a retried loop's success or needs-owner outcome is recorded: it advances `completionEpoch`, resets `completionNotified`, and resets a terminal status written by an older finalizer to running. On a success that delivers a pull request it also clears the stored overlap report and trial result and marks the completion state cleared; on a success without a pull request it keeps them, and the completion runs no trial for the stored group. When the retry reaches a terminal status, the new epoch sends one completion notification; a needs-owner retry sends main's owner-decision notification instead. A retry batch decides whether to compute the report and trial from the manifest as it stands under the store lock when the completion decides; a stored trial that the retry did not clear is reused by that completion. Two concurrent resumes can both pass that decision before either stores the trial and both run it, as main's concurrent finalizers do, so no trial lock is added. A crash before a delivered-pull-request success leaves only a set marker, so the next resume records the success and recomputes; a no-PR success does not set a clear marker and keeps the stored report and trial. A retry that ends failed keeps main's failed state. No other write advances the epoch, resets the notification flag, or clears the report or trial. A finalizer cannot overwrite a terminal status saved in the same epoch. A finalizer that read the manifest before the bump refuses every write, including the completion-notified mark, so it cannot exclude the retried pull request, block the newer finalizer, or suppress its notification. A finalizer that refuses or observes a stale epoch stops its notification and work-tree root removal and reports the persisted manifest and current loop records instead; a retry batch reads the epoch again right before the removal, while a batch with no retry uses the final status write's value and adds no read. The next completion runs main's normal first-completion path: it reads the current pull requests, computes the overlap report and the trial for the whole current set, and saves both because none is stored. Main's head reads, cancel handling, timeout handling, and concurrent-finalizer guard stay in force. A retry that fails keeps the stored state as main leaves it. A retry that succeeds without a pull request keeps the stored report and trial but advances the epoch and resets the notification flag, so a terminal completion sends one notification and runs no trial for the stored group; a needs-owner retry sends the owner-decision notification instead. A cancel during the recomputed completion leaves the cleared state for the next resume. Passing both flags means `--trial-merge-all`. The manifest stores `trialMergeGroups`, one entry per group. Each entry holds `pulls`, `paths`, and `trialMerge`; an all-pull-request entry also holds `allPulls: true` and an empty `paths`. `trialMerge` holds `merges` and `tests`. Each merge holds `pr`, `head`, and `conflicts`, plus `error` only on a failure. `tests` is `passed`, `failed`, or `skipped`.

The step adds a detached work tree on the base and merges the heads in loop order. A conflict records its paths and aborts, and the next head merges. A clean group runs `--setup-cmd` and then `--test-cmd`.

When a trial merge is on and no result is recorded, the summary and `batch status` derive `trialMergeNotRun` with the reason from the stored setting, `trialMergeGroups`, `overlapGroups`, and the succeeded loops that hold a pull request. A stored batch written before the field existed shows the same reason. The reason is `no overlap group` for `--trial-merge`, or `fewer than two succeeded loops hold a pull request` for `--trial-merge-all`. A canceled batch says `the batch was canceled before a trial merge result was recorded`, which covers a cancel before launch, during the merge, during setup, or during the test run; ADR 0191 drops its trial reports. The field means that no result is recorded, not that no trial merge started. A batch whose every item is skipped at preflight stores no state, so its summary names the reason and `batch status` has no record.

The step pushes nothing and tries to remove its work tree on every exit path. A cleanup that cannot be confirmed adds `cleanupError` to the entry. A killed or force-stopped process can skip or interrupt the cleanup, so it can leave the trial work tree folder, its Git registration, or both. When `git worktree list --porcelain` shows the trial work tree as locked, run `git worktree unlock <path>` first. Then remove any leftover folder and run `git worktree prune`. After unlock and prune, delete a metadata folder under `<common git dir>/worktrees/` (`git rev-parse --git-common-dir`) only when `git worktree list` omits it, it has no `gitdir` file, its name is the trial work tree folder name with an optional numeric suffix, and no other batch run or `git worktree add` is running in that repository. Otherwise leave it in place. A cancel during the trial exits `130` and stores neither report. With no `--test-cmd`, no setup runs and tests are `skipped`. [ADR 0191](https://github.com/andromarces/agent-loops/blob/main/adr/0191-trial-merge-and-test-each-batch-overlap-group.md) is the design, and [ADR 0198](https://github.com/andromarces/agent-loops/blob/main/adr/0198-trial-merge-every-batch-pull-request-as-one-opt-in-group.md) extends it for the all-pull-request group.

The report holds the last attempt's finish summary, error, failed-turn test result, and delete-by-hand warnings. It also holds a `state`: `read`, `no-attempt`, `unread`, or `missing`. A `state: "read"` report with a null `summary` also holds `lastTurnItems`: the last child turn's role, `deferred`, `notes`, and `blockers`. An `unread`, `missing`, or `no-attempt` report omits the field. A last turn without a parsed report reads null items and a `reason`. A loop that fails its `--setup-cmd` before its first attempt holds `state: "no-attempt"` and an `error` that names the cause: the exit code, or the timeout or the cancel, then the redacted stderr tail, bounded to 8 KiB of UTF-8 bytes and cut on a character boundary. The batch progress line names the short cause, for example `failed (setup-failed: exit 127)`. [ADR 0201](https://github.com/andromarces/agent-loops/blob/main/adr/0201-record-the-cause-of-a-failed-batch-setup-command.md) is the design.

The transcript warning list and the report keep 20 warnings, and `warningsOverflow` names the rest. A capped array in the report keeps its first 20 entries, and a `<field>Overflow` count beside it names the rest. A `transcriptRead` value with `ok: false` means the transcript was unread. Every summary, error, test, and warning field is then null.

Exit codes:

- `0`: every selected issue ended `succeeded`, `skipped`, or was stopped by its owner.
- `1`: a loop ended `failed` or `needs-owner`, the batch waits on a decision or merge, or the queue paused.
- `2`: a refused setting, or a refusal before any state write.
- `130`: SIGINT ended the batch.

## Interruption and resume

The first SIGINT stops new launches, forwards SIGINT to each live child, and waits up to 30 seconds for each to exit. Each child writes its transcript and exit code. The batch then writes every checkpoint, marks unfinished loops `interrupted`, keeps every work tree and claim, and exits 130. A second SIGINT ends the child trees without waiting. A hard kill runs no handler; the next `batch resume` checks process ownership before anything else.

A run that throws while a child is live stops that child the same way, writes the same checkpoints, and rethrows the error.

`batch resume` runs each non-terminal loop in order:

1. A checkpoint whose process still lives is not restarted. The resume waits for that process and reconciles it from its transcript. An identity that cannot be read stops the loop as `needs-owner`.
2. The steps used are the sum of the transcript's segments split at each `continued` event. That sum is the highest `result` count of each segment, plus one for a trailing dispatched turn with no result. The checkpoint count is a cross-check, and the larger value wins. A transcript that cannot prove a count stops as `needs-owner` with reason `unverified-steps`.
3. `remaining = --max-steps at start - steps used`. Zero marks the loop `failed` with reason `step-budget-exhausted`; a positive remainder becomes the next attempt's `--max-steps`.
4. GitHub is reconciled before any repeat (below).
5. The attempt continues the same transcript with `--continue-from <transcript> --transcript <same path> --max-steps <remaining>`. A matching open pull request is supplied as both `--pr <n>` and `--require-ci <n>`. When the gate read returns `rulesets-unreadable`, the attempt gets `--compare-head <n>` instead (ADR 0186).

A pending decision with no answer stays pending and keeps its slot free once no recorded child process is live. A malformed decision or answer keeps the loop `needs-owner` and logs a warning. An answer of `resume` returns the loop to the queue, and an answer of `abandon` ends it as `failed`. An answer of `skip` ends it as `skipped`. A live answer refreshes eligibility, takes the loop lock, and continues the same transcript.

The eligibility check ignores the loop's own open pull request that closes its issue. Another branch's pull request still skips the loop. The loop's own recorded pull request, declared or undeclared, is never another branch's pull request. A live answer and a `batch resume` answer share one continuation step. The step applies the `step-budget-exhausted` check before it reconciles and launches.

A loop with reason `setup-failed` and `attempts: 0` is the one failed loop that a resume retries, and a queued retry that an interruption left is retried too. The retry takes the claim again through the normal acquisition path, so a stale claim that the dead process left is acquired again and a live foreign claim stops it before any setup runs. It accepts the loop's kept work tree, including a pull request item's kept checkout; a checkout of that branch in another work tree is still refused. An absent remote branch is accepted only when a successful remote read confirms that the ref does not exist, so a failed fetch or remote read keeps the normal error handling. An eligibility refusal, a live foreign claim, a closed issue, a blocked issue, or a work-tree refusal leaves a setup-failed loop that the resume leaves untouched with no manifest or checkpoint write and main's result for that loop. A queued retry left by an exited re-setup follows main's queued-loop handling, including a skip when its issue is closed. A second setup failure leaves the loop `failed` with reason `setup-failed` and releases the claim. A cancel during the re-setup writes the loop back as retry-eligible and releases the claim. A retry that succeeds and delivers a pull request clears the stored overlap report and trial result, so the next completion recomputes both from the current pull requests. A retry that succeeds without a pull request keeps the stored overlap and trial, advances the epoch, and resets the notification flag, so a terminal completion sends one notification and runs no trial for the stored group; a needs-owner retry sends the owner-decision notification instead. A retry that fails keeps the stored state as main leaves it.

A `waiting` issue is re-checked on the same 15-second poll, and it launches after its blockers close. Both states survive an interrupted session, so `batch resume` keeps them.

## GitHub reconciliation

Before a resumed attempt, and before any launch that follows an uncertain exit, the batch reads the work tree head and status. It also reads the fetched remote branch, the pull requests for the branch, the issue state, and the commit count. It then applies these rules:

- A missing or replaced work tree, or another branch checked out, is `needs-owner`.
- A merged pull request of this branch that holds every local commit, on a closed issue, is `succeeded` and eligible for cleanup.
- A merged pull request that lacks a local commit is `needs-owner` with `unpushed-local-work`.
- A closed issue with no merged pull request, or a closed-unmerged pull request, is `needs-owner`.
- One open pull request whose head equals the local and remote heads on a clean tree resumes with `--pr` and `--require-ci`. A `rulesets-unreadable` result of that gate read selects `--compare-head <n>` instead (ADR 0186).
- A loop whose only recorded pull request is undeclared resumes through the head compare, with no `--pr` and no `--require-ci`.
- The recorded pull request, declared or undeclared, must appear in the branch read. Its own pull request never reads as another branch's pull request.
- Another open head, more than one open pull request, a remote head that differs, or a diverged branch is `needs-owner`.

The batch never force-pushes, resets, merges, reopens, or deletes a branch to make a state fit.

## Failure isolation and cleanup

A loop that ends on headless exit 1 or 2 is `failed` with its reason. A failed setup (`setup-failed`), a refused finish, or a child error is also `failed`. A failed setup records its exit code, or its timeout or cancel, and the redacted, bounded stderr tail as `report.error`. A `batch resume` retries a `setup-failed` loop that has no attempt: it acquires the claim again through the normal path, accepts the kept work tree and a remote branch absence that a successful remote read confirms, reruns the setup command there, and launches the loop. A live foreign claim or a work-tree refusal leaves a setup-failed loop that the resume leaves untouched unchanged, with main's result. An eligibility refusal does the same. A second setup failure leaves the loop `failed` with reason `setup-failed` and releases the retry claim. A resume that cannot start the retry writes nothing for such an untouched loop; a queued retry left by an exited re-setup follows main's queued-loop handling, including a skip when its issue is closed. A cancel during re-setup leaves the loop retry-eligible and releases its claim. Every other failed loop is not retried. A failure stops neither another loop nor the queue, releases the claim, and keeps the work tree, branch, transcript, and log.

A loop that exits 4 is `needs-owner` with reason `pr-head-unresolved`. It keeps its claim and work tree. Its decision offers `resume` and `abandon`. `resume` reconciles the pull request, so a merged pull request ends the loop `succeeded`. With no remaining step budget, resume fails with `step-budget-exhausted` before reconciliation.

Cleanup removes a work tree only for a `succeeded` loop, and only after every check passes. The path is the recorded path under the batch root and not the main work tree, and `git worktree list` names it. The recorded branch is checked out, the device and inode still match, and the tree is clean. Every local commit is pushed, merged, or on the base branch. No other live process holds the claim, and no live run lock names the tree.

A failed, interrupted, `needs-owner`, or live loop keeps its tree, and so does a success whose proof or removal fails. When cleanup succeeds, the work tree and claim are removed. The branch, pull request, transcript, log, and checkpoint stay.

When a batch moves into `completed` or `failed`, it removes the root only when the root is empty and the recorded path is the derived default. A remaining entry, such as a kept loop work tree, keeps the root, and a root passed with `--work-tree-root` otherwise stays. The recorded path and the derived default are compared as text without resolving a link, so a link at the default path is never removed or followed, and only a resume that moves a non-terminal batch into an end state runs the removal.

The merged proof reads the declared pull request, or the undeclared one when no declaration exists.

The batch never removes the main work tree or any path outside its own root. General system temporary directory cleanup stays out of scope. A hard-killed session leaves a checkpoint that the next session resumes. A transcript that never recorded a step count cannot prove the remainder, so that loop stops as `needs-owner`.

## Reviewer audits

`agent-loop batch audit start` coordinates two or more read-only reviewers on one project revision and turns their findings into issues without duplicates. It runs in the foreground and returns one JSON summary. [ADR 0109](https://github.com/andromarces/agent-loops/blob/main/adr/0109-coordinate-reviewer-audits-and-consolidated-issue-creation.md) is the design, and [ADR 0120](https://github.com/andromarces/agent-loops/blob/main/adr/0120-take-an-operator-focus-and-keep-every-actionable-finding.md) defines the operator focus and the keep-every-actionable-finding rule.

```bash
agent-loop batch audit start --repo <main work tree> \
  --reviewer claude --reviewer agy --worker codex
agent-loop batch audit status --audit <id>
agent-loop batch audit resume --audit <id>
agent-loop batch audit approve --audit <id>
agent-loop batch audit remove --audit <id>
```

`start` requires `--repo` (the main work tree, never a linked one), at least two `--reviewer` entries, and `--worker`. A `--reviewer-model` or `--reviewer-effort` after a `--reviewer` sets that reviewer's value; `--worker-model` and `--worker-effort` set the consolidation worker's values. It accepts `--base`, `--work-tree-root`, `--setup-cmd`, `--setup-timeout`, `--timeout`, `--reviewer-sandbox`, and `--focus <text>` or `--focus-file <path>`. The two focus flags are mutually exclusive, and an empty or blank focus is refused.

A supplied focus is the only goal of each reviewer turn. Without a focus, each reviewer reports any item someone can act on, defects included. The sandbox flag is accepted only when every reviewer is `codex`. Every refusal exits 2 before a store, work tree, or child exists.

The focus is stored in the audit record. `batch audit resume` and `batch audit approve` reuse the stored focus and accept no focus flag. Either flag is a refused setting that exits 2 and writes nothing. `batch audit status` shows the stored focus.

The command resolves `origin/<base>` once to a commit SHA and creates one detached work tree at that SHA. Every reviewer reads the same work tree and revision, in its own session and in the requested order. A reviewer never sees another reviewer's findings.

The reviewer turn uses the existing reviewer prompt, including its test-slot, secret-file, process, and sandbox rules. A Codex reviewer runs with no sandbox unless `--reviewer-sandbox` names one. A `--setup-cmd` runs once in the work tree before the first reviewer and must leave the checkout clean. A tracked or unignored change stops the run as `needs-owner` and starts no reviewer.

After each reviewer turn the runtime reads the work tree HEAD and `git status --porcelain`. The post-reviewer read takes no optional Git lock, so it never rewrites the index. The reads before a reviewer keep the index refresh, so a same-size content change at a cached file stat is still detected. A changed HEAD or a non-empty status fails that audit and stops the run as `needs-owner` with reason `work-tree-changed`. No later reviewer runs, and the runtime deletes or restores nothing. A fatal snapshot failure stops the run before another reviewer. The owner restores the checkout and runs `batch audit resume`. A resume reuses a saved result only when it names the current revision; otherwise the reviewer runs again.

Each reviewer returns a fenced JSON document with a `findings` array of `title`, `body`, and `evidence` entries. A turn that fails, returns no string, or returns no valid document is a failed audit. No consolidation and no issue starts until every requested audit succeeds.

After every audit succeeds, one consolidation worker merges the findings. It compares them with the open and closed issues read once with `gh issue list --state all --limit 1000`. It merges duplicates and keeps every item someone can act on that any reviewer reported, even an item outside the focus. It never drops a finding because it is not a defect. It returns one consolidated `findings` array whose entries hold `title`, `body`, `evidence`, and `existingIssue`. The runtime validates the document: every title and body is non-empty, no two titles are equal, and every named issue is in the stored list.

The runtime then creates one issue per finding that no issue covers. A finding with a named existing issue links that issue. A finding whose title exactly equals an open or closed issue also links that issue, even when the worker named none. Otherwise the runtime creates the issue with `gh issue create`; the body carries the audit id, a stable finding identity, and the revision.

Before the write the runtime records that identity, and on a retry it reads the issue bodies and adopts the issue whose body carries it. The identity does not depend on the current title, so a reworded re-audit links the same issue instead of creating a duplicate. The worker never writes to GitHub.

A failed audit pauses the run and creates no issue. `batch audit resume` retries only the reviewers that failed, then continues. `batch audit approve` records the owner's approval of the partial results, consolidates only the audits that succeeded, and continues. The approval is bound to the exact failed reviewer set and audited revision. A changed set, a changed revision, or a checkout drift discards it and requires a new approval. An approval never covers a failed consolidation.

The audit store is `<runs root>/batches/audits/<audit id>.json`. It holds the revision, work tree identity, every reviewer result, the consolidation, the stored issue list, each created issue, and the frozen issue set. It is written atomically and only on a change; `batch audit status` writes nothing. After creation the issue set is frozen: a later `resume`, `approve`, or `status` changes no entry and creates no issue.

Exit codes:

- `0`: the audit created its issue set, or `remove` deleted a finished audit.
- `1`: the audit paused at a failed audit, a failed consolidation, a failed read, or a failed creation. It also stopped as `needs-owner` at a changed checkout, or `remove` kept the audit.
- `2`: a refused setting, or a refusal before any state write.
- `130`: SIGINT ended the audit.

The audit keeps its work tree and store for inspection until the owner removes them. `agent-loop batch audit remove --audit <id>` removes both only for a finished audit: status `created`, a frozen issue set, and no unreconciled issue write. It removes the work tree first, then the store, and the audit root only when it is empty. A `paused`, `needs-owner`, `interrupted`, or running audit, and an audit whose issue write is unreconciled, keeps both and the summary names the reason. The removal checks the recorded path, root, identity, registration, frozen revision, cleanliness, and work-tree lock, and it follows no link or junction. The audit creates no label, comments on no issue, and edits no issue.
