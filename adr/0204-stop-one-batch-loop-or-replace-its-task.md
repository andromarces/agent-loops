# 0204. Stop one batch loop or replace its task without interrupting the others

## Status

partially-superseded

Partially superseded by [ADR 0285: Release a kept claim of a stopped batch loop after the stop](0285-release-a-kept-claim-of-a-stopped-batch-loop.md). The replaced parts, only for `batch stop --release-claim` on a loop that the first checkpoint read already shows as `stopped`, are decision 1's sentence on the loop states that the command accepts, `It works on a running, queued, waiting, or paused loop.`, and decision 4's request-creation rules: "A control command writes one request file per item under `<runs root>/batches/<batch id>/controls/<segment>.json`.", "An existing pending request refuses the second command with exit 2 and writes nothing.", and "A repeated command then creates a new request.". Decision 4's queued-item fallback rule "uses the queued-item fallback when no checkpoint exists yet" is also replaced for that release-only command, which uses no queued-item fallback. These rules stay in force for each command that creates a request. Decision 4's fail-closed rule for a malformed file and its in-gate refusal of a loop that became terminal while the command waited stay in force; a first stop that loses the race still gets that refusal, and the owner repeats the command. Every other decision stays in force.

Partially superseded by [ADR 0391: Limit the size of each input that enters a prompt or an envelope](0391-limit-inputs-that-enter-a-prompt-or-envelope.md). Decision 6's sentence that the new task text reaches the child through the existing `--task` argument is replaced for a task over 8,192 bytes. Such a task reaches the child through `--task-file` and a private batch-store file. Every other decision stays in force.
Partially superseded by [ADR 0393: Print a compact batch status by default](0393-print-a-compact-batch-status-by-default.md).
The replaced part is decision 3's sentence that `batch status` shows `task`, `taskText`, and `taskSource`.
Default `batch status` omits task text and keeps `taskSource`.
`--full` prints the full indented JSON, with task text and whole path lists.
Every other part stays in force.

Partially superseded by [ADR 0401](0401-refuse-a-batch-whose-github-account-cannot-push.md). The replaced parts are its `batch resume` steps,
only for a resume that the push permission check ends. Every other part stays in force.

## Superseded by

[adr/0391-limit-inputs-that-enter-a-prompt-or-envelope.md](0391-limit-inputs-that-enter-a-prompt-or-envelope.md)
partially supersedes this ADR. Decision 6's sentence that the new task text reaches the child
through the existing `--task` argument is replaced for a task over 8,192 bytes. Such a task
reaches the child through `--task-file` and a private batch-store file.

[adr/0285-release-a-kept-claim-of-a-stopped-batch-loop.md](0285-release-a-kept-claim-of-a-stopped-batch-loop.md)
partially supersedes this ADR. The replaced parts, only for `batch stop --release-claim` on a loop
that the first checkpoint read already shows as `stopped`, are decision 1's sentence on the loop
states that the command accepts, `It works on a running, queued, waiting, or paused loop.`, and
decision 4's request-creation rules: "A control command writes one request file per item under
`<runs root>/batches/<batch id>/controls/<segment>.json`.", "An existing pending request refuses
the second command with exit 2 and writes nothing.", and "A repeated command then creates a new
request.". Decision 4's queued-item fallback rule "uses the queued-item fallback when no
checkpoint exists yet" is also replaced for that release-only command, which uses no queued-item
fallback. These rules stay in force for each command that creates a request. Decision 4's
fail-closed rule for a malformed file and its in-gate refusal of a loop that became terminal
while the command waited stay in force.

[adr/0393-print-a-compact-batch-status-by-default.md](0393-print-a-compact-batch-status-by-default.md)
partially supersedes this ADR. The replaced part is decision 3's sentence that `batch status`
shows `task`, `taskText`, and `taskSource`. Default `batch status` omits task text and keeps
`taskSource`. `--full` prints the full indented JSON, with task text and whole path lists. Every other decision, consequence, and
acceptance check stays in force.

[adr/0401-refuse-a-batch-whose-github-account-cannot-push.md](0401-refuse-a-batch-whose-github-account-cannot-push.md)
partially supersedes this ADR. [Status](#status) names the replaced parts.

## Supersedes

This ADR partially supersedes
[ADR 0106: Run several issue loops in one foreground batch](0106-foreground-batch-scheduling.md).
The replaced parts are decision 1's exit-code sentence that the command exits 0 only when every
selected issue ended `succeeded` or `skipped`, and decision 7's terminal-claim rule that a
terminal loop releases its claim. A stopped loop is an owner action, not a failure, so a batch
whose other loops succeed also exits 0. A stopped loop keeps its claim by default
(`--keep-claim`); `--release-claim` releases it. The command family in decision 1 gains the
`stop` and `set-task` subcommands. Every other decision, consequence, and acceptance check of
ADR 0106 stays in force.

## Date

2026-12-08

## Context

A running batch freezes each item's task text at `batch start`. There is no command that stops
one loop or changes its task. The only stop is SIGINT, which interrupts every live loop of the
batch. A resumed batch reuses the text frozen at start, so the owner must start a new batch to
change one task.

The owner needs to end one loop while the others keep running. The stopped loop must keep its
work tree, branch, transcript, and pull request, because its work may still be useful. The owner
also needs to replace the task text of a queued or running loop, including after an interruption,
without paying for a new batch and without losing the loop's remaining step budget.

`batch answer` already coordinates a separate command with a running supervisor through one
exclusive file per decision under the batch store (ADR 0110). The same local, atomic mechanism
serves an item control request on Windows and macOS.

## Decision

### 1. `batch stop` stops one named loop

The command is:

```bash
agent-loop batch stop --batch <id> --item <item id> [--reason <text>] \
  [--keep-claim | --release-claim]
```

`--item` is the identity that `batch status` shows: an issue number, `pr-<n>`, or `task-<id>`.
The command stops one item and leaves every other loop running. It works on a running, queued,
waiting, or paused loop. Superseded in part by [ADR 0285](0285-release-a-kept-claim-of-a-stopped-batch-loop.md): with `--release-claim`, a loop the first checkpoint read already shows as `stopped` also takes the command; the in-gate refusal of decision 4 stays in force. A queued or waiting loop is marked `stopped` so it does not launch. A
running loop's child receives a cooperative cancel through the supervisor's own child handle
(SIGINT on POSIX, or the per-attempt cancel file on Windows, with a bounded process-tree end), and
no other child is signalled.

The stopped loop keeps its work tree, branch, transcript, and pull request. Its checkpoint records
`status: "stopped"`, the reason, and the claim outcome. The default reason is
`stopped by owner`.

### 2. The claim is kept by default and may be released

The default is `--keep-claim`, because the work tree, branch, and pull request remain and a later
manual step may need the claim. `--release-claim` releases the local claim of that item. Passing
both flags is a usage error, and nothing is written. The checkpoint records
`claimState: "kept"` or `claimState: "released"`, and `batch status` shows it.

Note, 2026-12-29 (issue #2796): `--release-claim` requests the claim release, in Supersedes, in this decision, and in the consequences. A running stop can return `requested`. The release-only command can refuse, as the [stop rules](../docs/reference/batch.md#stopping-one-loop-or-replacing-its-task) state. `--keep-claim` leaves any existing claim in place. The `stopped` status does not prove ownership, as the [note in ADR 0106](0106-foreground-batch-scheduling.md) states.

### 3. `batch set-task` replaces the task text

The command is:

```bash
agent-loop batch set-task --batch <id> --item <item id> (--task <text> | --task-file <path>)
```

The command replaces the task text of a queued, waiting, paused, or running loop. It refuses a
missing text, a blank text, and both text flags together. The text is literal, so it is not
rendered as a template.

The replacement is stored in the loop checkpoint and in the frozen item list. A queued or waiting
loop keeps its status and uses the new text when it launches, and `batch resume` uses it instead
of the text frozen at start. A running loop's child is stopped alone, and the loop returns to the
queue with the new text, its recorded attempts, and its remaining step budget. The other loops keep
running.

The checkpoint records `taskSource`: the source kind (`inline` or `file`), the file's base name
for a file source, and the source time. `batch status` shows `task`, `taskText`, and `taskSource`,
so the owner sees both the replaced text and where it came from.
Superseded in part by [ADR 0393](0393-print-a-compact-batch-status-by-default.md): default `batch status` omits task text and keeps `taskSource`. `--full` prints the full indented JSON, with task text and whole path lists.

### 4. One exclusive control file per item

A control command writes one request file per item under
`<runs root>/batches/<batch id>/controls/<segment>.json`. Superseded in part by
[ADR 0285](0285-release-a-kept-claim-of-a-stopped-batch-loop.md): the release-only command on a
stopped loop creates no request file. The file is created with no overwrite,
so two requests for one item cannot both win. An existing pending request refuses the second
command with exit 2 and writes nothing. Superseded in part by
[ADR 0285](0285-release-a-kept-claim-of-a-stopped-batch-loop.md): the release-only command on a
stopped loop consumes a valid leftover request. A malformed or unreadable file fails closed and
is reported; it is never guessed.

The running supervisor reads the control files before each scheduling pass and on a short wait
while children run. A supervisor lease records the live owner. A preflight-canceled or all-skipped
`batch start` creates no batch directory and no supervisor lease. An idle `batch resume` that
returns `waiting` with no actionable work preserves the existing batch directory, creates no
supervisor lease, and leaves an already-`waiting` manifest unchanged; a stale `running` manifest
updates to `waiting` under the existing resume behavior. Both start and resume hold the per-loop ownership lock from before the
spawn through child settlement, so a concurrent resume leaves a pending control for that loop. When
the supervisor owns a live child for the item, it signals only that child, waits for it, and applies
the recorded outcome. A control that arrives after the child spawns but before its handle is registered takes
the same cancel, exit, transcript, claim, and checkpoint path; the attempt is never rolled back and
the claim is never released before the child exits. When no child is live, it applies the outcome to the
checkpoint directly. A control command that finds no live child applies the change directly under the short control
gate and removes its request. Inside that gate it re-reads the checkpoint, uses the queued-item
fallback when no checkpoint exists yet, and refuses a loop that became terminal while it waited.
Superseded in part by [ADR 0285](0285-release-a-kept-claim-of-a-stopped-batch-loop.md): the
release-only command on a stopped loop uses no queued-item fallback. A direct stop of a stale
running checkpoint reads the PR declared in a readable transcript. A loop
whose per-loop ownership lock another live process holds is left to that owner.

The supervisor removes a request after it applies it. A repeated command then creates a new
request. Superseded in part by [ADR 0285](0285-release-a-kept-claim-of-a-stopped-batch-loop.md):
the release-only command on a stopped loop creates no control request. A stop request for an
already stopped loop is consumed without a second write. A replaced
loop is queued only after the control file and the per-loop ownership lock are gone. A transient
Windows sharing failure on either unlink is retried; a persistent failure keeps the recoverable
control file or lock on disk and finishes the batch as unfinished, never as completed with exit 0.
A fresh `batch resume` reaps a dead-owner loop lock through the guarded stale-lock path and
releases its own nonce; the guarded acquisition and the nonce release both use the bounded
EPERM/EBUSY retry, and a live owner is never retried or removed. A live or still unremovable lock
keeps the batch paused. It also removes a terminal item's leftover control file before completed;
a persistent failure keeps the batch paused. A persistent control-file cleanup
during a resume leaves the queued checkpoint and control file on disk, updates the manifest to
paused, and exits 1.

### 5. A stopped loop is terminal and does not fail the batch

`stopped` joins `succeeded`, `skipped`, and `failed` as a terminal status. The loop holds no slot,
is never relaunched by a resume, and keeps its cleanup for the owner. A stopped loop is not a
failed loop, so it does not set the batch exit code to 1. A batch whose other loops succeed reaches
`completed` and exits 0. A stopped loop without a reason omits the reason, as an ended loop with no
reason already does.

### 6. The existing launch, claim, and resume paths stay

A set-task relaunch runs the existing eligibility, claim, work-tree verification, reconciliation,
and child-start path. The new text reaches the child through the existing `--task` argument. The
remaining step budget is the recorded remainder. The replacement therefore composes with the
setup retry, the answer, and the recovery rules instead of adding a second launch path.

### 7. Documentation and help

The implementation updates `src/batch/cli.mjs` help, `src/help.mjs`, and
`docs/reference/batch.md`. No README expansion is part of this change.

## Consequences

- An owner can stop one loop of a running batch and keep the other loops running.
- The stopped loop keeps its work tree, branch, transcript, and pull request, and the owner chooses
  whether its claim stays.
- An owner can replace a queued or running task without a new batch, and the replacement survives a
  resume.
- A running replacement costs one stopped child, and can cost a relaunch from the recorded transcript within
  the remaining budget.
- Control requests are local and unsigned, like a decision or a checkpoint. A well-formed edit can
  misdirect one, and the readers fail closed on every malformed record.
- A control request for a loop that another live resume owns waits for that owner.

## Windows live probe (2026-12-26)

Decisions 1, 2, 3, 5, and 6 were checked on Windows with two headless loops (issue #709). Product code of `68698f26`, Windows 11 10.0.26320.10270, Node v27.0.0-alpha.0.5.0, git 2.56.1.windows.2, gh 2.108.0, agent-loop 0.10.0, Claude Code 2.1.358. Every role requested `haiku`. The transcripts record `claude-sonnet-5-6` for the orchestrator and the reviewer, and `claude-haiku-5-5` for the worker. The remote was the private repository `andromarces/agent-loops-live-tests`.

- Batch `20261226-063640-72581ba7`, two task items, `--loops 2 --max-steps 8 --timeout 420`. Each control command ran while the worker of that loop had a sleeping command below it.
- `batch stop --release-claim` on loop A: the headless child started `taskkill /T /F` on its agent CLI. All 17 recorded processes of the loop were gone after 1.7 s. The child log reads `worker canceled by signal`, and its transcript reads exit 130, `Interrupted by SIGINT`. The checkpoint was `stopped` with the reason and `claimState: "released"`, and the claim file was gone. The work tree, branch, and transcript stayed.
- Loop B stayed live during the stop.
- `batch set-task` on loop B: the old headless child started `taskkill /T /F` on its agent CLI. All 17 recorded processes of that child were gone after 1.5 s, and its transcript read exit 130, `Interrupted by SIGINT`. The new child got the new text, `--max-steps 7`, and `--continue-from`. B succeeded with `stepsUsed: 3` and `remainingSteps: 5`. Its pushed branch held `REPLACED-B.txt` and no `ORIGINAL` file.
- The batch exited 0. After `batch resume`, A was still `stopped` and was not relaunched.
- Controls ran with a fake agent CLI and a local bare remote, and the run above used a GitHub remote. `batch stop` with the default claim option kept the claim (`claimState: "kept"`), the untouched loop stayed live and succeeded, and a loop with no `set-task` followed its original text. The remote kind does not bear on the kept claim, because `applyStopControl` in `src/batch/controls.mjs` reads no remote.
- Limits: the first real run exited 1. Its remote was a local bare repository, so the relaunch could not read the pull request list, and B became `needs-owner`. A second setup failed at an HTTPS clone before any batch start. The cancel file itself was not captured. The reported runs saved no version. The versions above were recorded on the same machine earlier that day.

## Windows live probe of set-task (2026-12-26)

The runs used live agent CLIs (issue #710) and checked the inline `--task` replacement of a running loop (part of decision 3) and its relaunch (part of decision 6). They did not exercise decisions 1, 2, 5, or 7, the other cases of decision 3, the refusal and no-live-child cases of decision 4, or the setup-retry, answer, and recovery composition of decision 6. Product commit `9326cac3`, Windows 11 10.0.26320.10270, Node v27.0.0-alpha.0.5.0, git 2.56.1.windows.2, gh 2.108.0, agent-loop 0.10.0, Claude Code 2.1.358. Every role requested `haiku`. The transcripts record `claude-sonnet-5-6` for the orchestrator and the reviewer, and `claude-haiku-5-5` for the worker. The remote was the private Free-plan repository `andromarces/agent-loops-live-tests`, whose rulesets read answers HTTP 403, so each pull request that a loop opened stayed undeclared. Times are UTC.

- c1, batch `20261226-103430-370e1953`, two task items x and y: `--items-file <path> --loops 2 --max-steps 10 --timeout 600 --work-tree-root <dir>`. `batch set-task` replaced the task of x at 10:37:39, after its `pr-undeclared` event for PR 64 and while its second worker turn slept. The old child exited 3.9 s after the command started. The checkpoint then held `stepsUsed: 3`, `remainingSteps: 7`, and `prUndeclared: 64`, and the transcript shows 3 used steps.
- The relaunched child got the replacement text only, `--max-steps 7`, `--continue-from` with the same transcript path, and `--compare-head 64`. The transcript kept the 14 events of the stopped child and gained one `continued` event. The branch head `57d3b622` holds the first-turn file and the replacement file, and not the second file of the old text. PR 64 stayed the only pull request. `batch status` showed `task`, `taskText`, and `taskSource`. x ended `succeeded` with `stepsUsed: 5` and `remainingSteps: 5`, and the batch exited 0.
- Sibling control: y kept one attempt and one child through the replacement, had `--max-steps 10` and no `continued` event, and ended `succeeded` with its original file (PR 65, `stepsUsed: 2`).
- c2, budget control, batch `20261226-103431-fe6bfce6`, one task item with `--max-steps 3`. `set-task` ran at 10:37:53 while the second worker turn slept, and the old child exited 5.6 s after the command started. The loop ended `failed` with `step-budget-exhausted`, `stepsUsed: 3`, and `remainingSteps: 0`. No second child launched, and `batch start` exited 1.

Observation, with no proven cause: a Git for Windows `sleep.exe` under the shell tool of a canceled child outlived the cancel. This applied to all 8 probe sleeps that were running when `set-task` or Ctrl+C canceled their child, in c1, c2, and the three replaced-task runs of [ADR 0228](0228-resume-a-batch-loop-whose-task-was-replaced-before-its-first-push.md#windows-live-probe-2026-12-26). The watcher recorded no live ancestor process for any of them, and it saw none end before its full sleep time. It did not record whether a parent shell also survived, or whether a longer command chain goes on.

## Alternatives

1. **Send SIGINT to the batch and resume every loop.** Rejected. It interrupts the loops the owner
   did not name and spends no step on the task change.
2. **Edit the checkpoint by hand.** Rejected. It is not atomic with a running supervisor, and a
   running child would finish over the edit.
3. **Start a new batch for one changed task.** Rejected. It leaves the old loop running or
   abandoned and pays for a new work tree and branch.
4. **Write the control to GitHub.** Rejected. The batch creates no label or comment, and a remote
   write is not atomic.

## Authors

Andro Marces

## Links

- [Issue #2179: Stop one loop of a running batch, or replace its task text, without interrupting the others](https://github.com/andromarces/agent-loops/issues/2179)
- [Pull request #2182: Stop one batch loop or replace its task without interrupting the others](https://github.com/andromarces/agent-loops/pull/2182)
- [ADR 0106: Run several issue loops in one foreground batch](0106-foreground-batch-scheduling.md)
- [ADR 0110: Release batch loop slots on owner decisions, resume after merges, and notify](0110-release-batch-slots-on-owner-decisions.md)
- Code:
  - Control requests: `src/batch/controls.mjs`
  - Control commands: `runBatchMain` in `src/batch/cli.mjs`
  - Supervisor consumption: `runBatchWithListeners` in `src/batch/supervisor.mjs`
  - Status fields: `loopEntry` in `src/batch/loop-records.mjs`
- Docs: `docs/reference/batch.md`
- Tests: `tests/batch/controls.test.mjs`
- [ADR Index](README.md)
