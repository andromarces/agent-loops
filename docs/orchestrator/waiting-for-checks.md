# Waiting for required checks

Part of the [orchestrator instructions](../orchestrator-instructions.md). Read this before a run ending with `--require-ci` or `--compare-head` waits for checks. Read it when a reviewer reports a pending required check or one fails on a known flaky test. Read it when `wait-checks` returns an error, `noRequiredChecks`, or `noCheckSource`, or on `wait-checks --all`. Runtime internals are in [Check wait internals](../reference/check-waits.md).

## When to wait

Wait for the required checks on the new PR head before the reviewer dispatch when a run ends with `--require-ci`. Wait before `finish` when a reviewer reports a pending required check in `Checks`.

## Commands

The wait changes nothing. The runtime owns the bound:

```bash
agent-loop role wait-checks --cwd <dir> --pr <n> --head <sha> --timeout <seconds>
```

The command returns inside its own bound, before the command timeout your harness applies to a shell command, and prints one JSON envelope on stdout. `--cwd` must be inside a Git work tree, as it is for `dispatch`.

`head` names the commit that `checks` describe. The wait never takes a check state from `gh pr checks`.

The required wait has a bound of `--timeout`, which defaults to 300 seconds. The command can take five more seconds to stop a read at the bound. Set `--timeout` at least five seconds below your harness command timeout. `--timeout 0` is refused.

Pass `--head <sha>` with the expected commit, for example `workTree.head` of the worker envelope. Compare the envelope `head` with that commit before recording a pass. `--head` takes a full lowercase commit SHA of 40 or 64 hex digits and refuses an abbreviation. While the PR head is another commit, the wait reads no checks and continues. Without `--head`, the wait settles on the PR head at poll start. `head` is `null` only when no read completed.

```bash
agent-loop role wait-checks --all --cwd <dir> --pr <n> --head <sha> --timeout <seconds>
```

`--all` waits on every check of the commit `head` names, not only the required ones. `--all` accepts `--head`.

A `noRequiredChecks` envelope never comes from `--all`. Use `--all` only after `noRequiredChecks` or after the refusal in Outcomes and actions that no source states the required checks. A `--compare-head` run takes the same path, so it runs `--all` after that refusal. A run whose worker opened a PR that the runtime refused to declare takes it too. A headless turn does so only when its prompt gives that command. When the required wait reads a required check, it stays the one to run.

```bash
agent-loop role wait-checks --all --expect "<check name>" --cwd <dir> --pr <n> --head <sha> --timeout <seconds>
```

A check that a third-party app registers late is absent until it starts, so an `--all` pass can come before it. For a late check that you know by name, such as a deployment check, add `--expect "<check name>"` to `--all` once per name.

The wait does not pass until each named check has a check run on `head`. A name
matches the name of a check run exactly: it is trimmed, case-sensitive, and any
app qualifies. A commit status of that name never matches, though commit statuses
still count in the overall pass evaluation. An empty name is refused, and a
repeated name is accepted. A name that
never registers ends the wait at the bound with `timedOut: true` and the name in
`awaiting`, which is never a pass. A failing check still settles the wait at
once.

`--expect` needs `--all` and is refused on every other operation.

`--all` and `--head` are refused on every other role operation.

## Outcomes and actions

- **Pass.** A pass needs a passing `gh pr checks` outcome and every state of `<sha>` passing. Only a pass records the required checks as passed. Never record a check you could not read as passed. An `--all` pass is never a required-check pass, and the CI status is never recorded as passed from it, on either fallback path.
- **A failing check.** A failing check settles the wait and is never a pass. Stop the wait.
- **`prFailures`.** A failure that `gh pr checks` lists settles the wait whatever `<sha>` shows. That evidence is PR-level and is not pinned to `<sha>`, so it never goes into `checks`. It is reported in `prFailures`, a field that appears only when `gh pr checks` listed a failure in the poll that ended the wait. `checks` holds only states read for `head`. Never record a pass from an envelope that carries `prFailures`. The failure can belong to a commit other than `head`, and the parent decides what it means.
- **`timedOut: true`.** A wait that ends on the bound reports `timedOut: true` with the last check states it read. It is a completed read, not a read failure. An empty `checks` with `timedOut: true` means no check state was ever read, so it never reads as a pass. A wait that reaches the bound before `--head` reports `head: null`. A wait with unregistered `--expect` names reports them in `awaiting`. Neither is a pass.

  On `timedOut: true`, run the same command again unless a stop rule in Repeat and stop applies. The result is never a pass, whatever its `checks` list holds.

- **`conflicting`.** Every poll of both waits reads the head and the merge state in one `gh pr view` reply. When GitHub reports that head as conflicting, the wait returns at once with `"conflicting": true` and `"timedOut": false`. Its `checks` list is empty, and `head` names the head from that same reply. That envelope is never a pass. Dispatch a worker to merge the base branch, then run the wait again on the new head. Without `--head`, a conflict names the head from that reply.

  With `--head`, a conflict settles the wait only when that reply names the `--head` commit. A conflict on another commit keeps the wait, which reaches the bound with `timedOut: true`, `head: null`, and an empty `checks`. An `UNKNOWN` or null merge state, and merge fields that the read cannot parse, keep the wait.

- **`noRequiredChecks`.** A branch with no required check ends the wait at once with `"noRequiredChecks": true`, an empty `checks`, and `"timedOut": false`. The wait reports it only when every required-check source states the absence, as the `--require-ci` gate decides it. When a source names a required check, no `noRequiredChecks` envelope appears, and the required wait goes on. After a `noRequiredChecks` envelope, do not run the required wait again. It is not a read error and not a pass.
- **After `noRequiredChecks`.** On `noRequiredChecks`, run `agent-loop role wait-checks --all` first, then dispatch the reviewer, as after the source refusal, and never record the CI status as passed from the `noRequiredChecks` envelope. A headless turn runs that `--all` wait only when its prompt gives that command, and repeats it on `timedOut: true` under the rule below. The reviewer reads the CI status of the PR head itself. The `--require-ci` gate still decides the finish. It reads the same sources, so it does not refuse a `noRequiredChecks` branch for an unreadable source.
- **Refusal when no source states the required checks.**

  When no source can state the required checks, the required wait cannot say whether the
  PR holds a required check. It refuses with exit 1 and `status: "error"`. The error
  names one of three source outcomes: `settled nothing`, `could not be read`, or
  `did not state that it holds no required check`. It also says that the required checks
  of the PR are unresolved. The 403 of a private repository on the GitHub Free plan is
  that case.

  - Do not run the required wait again. Run the `--all` wait in Commands, as after
    `noRequiredChecks`, then dispatch the reviewer, which reads the CI status of the PR
    head itself. A headless turn runs that `--all` wait only when its prompt gives that
    command, and repeats it on `timedOut: true` under the rule below.
  - An `--all` pass is never a required-check pass. Never record the CI status as
    passed from it, from this refusal, or from a `noRequiredChecks` envelope. The
    `--require-ci` gate still decides the finish, and it
    refuses a declared run there. Any other `status: "error"` stays an unresolved read.
    That includes a reply that `could not be parsed` and a failed read of the required check names.
    Do not run `--all` for it.

- **Any other `status: "error"`.** Any other `status: "error"` is an unresolved read and never a pass; do not run `--all` for it. Only a server error with HTTP status 500, 502, 503, or 504 or a known transport failure is retried inside the bound, and the status and reply conditions are in the reference file. Every other read failure, including a reply that `could not be parsed` and a failed read of the required check names, ends the wait with `status: "error"`. When the latest completed poll failed with a retryable error, the wait ends at the bound with `status: "error"`. At that bound it is never `timedOut: true` and never a pass, unless `prFailures` reports a failure with the bound. When a later poll completed, that poll replaces the error, and the wait can end with `timedOut: true`.
- **`childExitUnconfirmed`.** `childExitUnconfirmed: true` appears only when those five seconds expired with the `gh` child still unaccounted for. The command does not claim an exit it did not observe, so a `gh` process from an earlier wait can still be running; a parent that sees it must settle the outstanding `gh` process before starting another wait. The field covers every `gh` child of the poll and rides on every envelope, settled, timed out, or error. It is never a pass.
- **`noCheckSource`.** `noCheckSource` is never a pass. On it, dispatch the reviewer at once, record in `verified` that the CI status is not verified, and never record the CI status as passed. Act only on the field: never read a workflow file, a PR file list, or a check source yourself to decide it.
- **When `noCheckSource` holds.** A read that fails, cannot be parsed, is incomplete, or is not settled keeps the normal wait. An envelope without the field keeps every rule above. A repository with a `pull_request` workflow keeps the wait, unless a `paths` filter keeps that workflow from running for every file of the PR. `noCheckSource` never comes from the required wait.

## What an --all wait holds for

The `--all` wait holds a pass while a `pull_request` workflow of the base branch can run for the PR. It holds while a `github-actions` check suite on the head is not completed. It also holds while the head has no `github-actions` suite. A dependent job of that workflow then needs no `--expect`.

The hold skips a workflow only when its text proves that no run starts for the PR. One proof is enough. The text names no `pull_request` trigger, or a `paths` list matches no PR file. A `paths-ignore` list can match every PR file, or a `branches` list can omit the base branch. A `branches-ignore` list can name the base branch.

A `types` filter never skips. A trigger or filter form that the command cannot settle holds the pass. So does a workflow file that the PR changes. So does a read that fails or cannot be parsed. The hold ends at the bound with `timedOut: true`, never a pass.

A PR head or base branch that moves during the reads holds the pass. A failing check still settles the wait. The suite read is pinned to the head SHA, like the check-run and status reads. Only a `github-actions` suite holds the pass, so a suite of another app never holds it. `--expect` stays needed for a check of a third-party app.

The hold covers no workflow that runs only on `push`. That workflow never holds the pass, whatever its `branches` or `paths` filters say. `--expect` stays needed for its check.

The command reads the workflow files of the base branch and the PR files. You read none of them yourself for the hold or for `noCheckSource`.

A repository with no CI workflow waits the full `--timeout` before it returns, unless `noCheckSource` ends the wait.

## Repeat and stop

A `bucket` of `pending` marks a pending check, and `fail` or `cancel` marks a failed one. A check that has not started is absent from `checks`, so an empty list means no required check has reported yet and the wait continues.

A required check still pending after a wait, whether it failed or the bound elapsed, is not a finish condition. The `--require-ci` gate refuses a finish while a required check is pending, so a finish summary cannot carry it.

On `timedOut: true`, run the same command again unless a stop rule holds. The result is never a pass, whatever its `checks` list holds. Stop at a pass, a failing check, a conflict, an error, another head, or the last allowed wait. Stop too at `childExitUnconfirmed: true` when the earlier `gh` process stays unsettled. Stop when a result names a non-null `head` that differs from the target head. The target head is the latest worker result head, or the reviewed head before any worker turn.

A headless turn's wait count is the number of waits that fit in half its `--timeout`. Each wait costs its bound plus the five-second child-exit ceiling. At the default 3600-second turn that is five waits of 300 seconds, 1500 seconds in total. A higher count than one and its total bound cover the required wait and any `--all` wait. A count of one repeats no wait, and one `--all` fallback can follow. Its bound is at most the required one, so both waits and both exit windows take at most three quarters of the turn.

When no positive bound fits, the prompt gives no `--all` command. A gated run dispatches the reviewer. A compare-head or undeclared-PR run requires a read of every check on the reviewed head.

After the last allowed wait, dispatch the reviewer again, wait again on a later turn, or `abort` with the pending check named in the reason. A finish names each still pending check, optional checks included, and each name in `awaiting`, in `notDone`. When the timeout holds with no pending check entry, name the timed-out wait in `notDone`.

## A required check that fails on a known flaky test

A required check can fail on a test that the diff does not reach. The parent never reruns a job.

Dispatch one worker turn for a required check that fails on a known flaky test. The turn does all of these steps in order:

1. The worker turn must wait, with a bound, until the run completes.
2. The worker turn must read the failure, with `gh run view --log-failed`.
3. The worker turn must decide whether the diff reaches the failing test.
4. The worker turn must record a known flaky recurrence in the flaky-test record of the target repository, for example its open issue for that test, as the rules of that record state. When the target repository has no such record, the worker turn records nothing and names the recurrence in its report.
5. The worker turn must rerun only the failed jobs with `gh run rerun <run id> --failed`.

If the diff reaches the failure, or no section of the target repository's flaky-test record matches it, the worker turn reruns nothing and reports the failure. A target repository with no such record has no matching section, so the worker turn reruns nothing and reports the failure. If the run is still in progress at the bound, the worker turn reruns nothing and reports that.

After that worker turn, run `wait-checks` again for the same head before the reviewer turn. Never use `wait-checks` to wait for the rest of the run.

The `--require-ci` finish gate is the only check read that enforces; the advisory status read of a named PR does not. The gate refuses a finish while a required check is pending. A reviewer dispatch corrects that refusal.
