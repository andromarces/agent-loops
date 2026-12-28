# Waiting for required checks

Part of the [orchestrator instructions](../orchestrator-instructions.md). Read this on a wait, pending or failing required check, wait error, `noRequiredChecks`, `noCheckSource`, or `wait-checks --all`. Runtime internals: [Check wait internals](../reference/check-waits.md).

A `--require-ci` run waits for required checks on the new head before the reviewer. A reviewer's pending required check in `Checks` waits before `finish`.

The wait changes nothing. The runtime owns the bound:

```bash
agent-loop role wait-checks --cwd <dir> --pr <n> --head <sha> --timeout <seconds>
```

The command returns inside its bound, before the harness timeout, and prints one JSON envelope. `--cwd` must be inside a Git work tree, as for `dispatch`.

`head` names the commit that `checks` describe. The wait takes no state
from `gh pr checks`.

The required wait judges each context as the `--require-ci` gate does. The `--all` wait judges the latest check run of each name and app, and the latest commit status of each `<sha>` context. So `checks` describe only `head`, even when the PR head moves.

The states of `<sha>` make the outcome stricter. A failing state settles the wait. A pass needs a passing `gh pr checks` outcome and every state of `<sha>` passing. A pending outcome (exit 8) or no check keeps the wait while `<sha>` shows a pass. It ends with `timedOut: true`, never a pass.

A listed `gh pr checks` failure settles the wait whatever `<sha>` shows. That evidence is PR-level, not pinned to `<sha>`, so it never goes into `checks`. `prFailures` appears only on a `gh pr checks` failure in the ending poll. `checks` holds only states read for `head`. Never record a pass from a `prFailures` envelope; the failure can belong elsewhere.

`prFailures` survives a bound that a later read reaches (`timedOut: true`) and a commit
or source read that fails. In the second case `head` is `null` and `checks` is empty.

The required wait refuses a required context it cannot resolve. A ruleset or protection source with no usable reply, invalid JSON, or a failed required-name read exits 1 with `status: "error"` before any state is judged. That applies even when `gh pr checks --required` reports no required check. A listed failure still settles as `prFailures`. The `--all` wait reads no source. A failed or unparseable commit read is also an error.

A `gh` server error or known transport failure is retried inside the bound on the next poll. One that lasts to the bound gives `status: "error"` named in the error, never `timedOut: true` or a pass, unless `prFailures` reports a failure with the bound. This retry belongs to `wait-checks` only; the `--require-ci` gate fails closed on every read failure.

Compare `head` with the commit you expect before you record the checks as passed.

Pass `--head <sha>` with the expected commit, for example `workTree.head`. It takes a full lowercase SHA, 40 or 64 hex digits, and refuses an abbreviation. While the PR head is another commit, the wait reads no checks and continues. A bound before `--head` returns `timedOut: true`, `head: null`, and empty `checks`, never a pass. Without `--head`, it uses the PR head at poll start; `head` is `null` only before a completed read.

`--timeout` is in seconds and defaults to 300. Set it below the command timeout your harness applies when that timeout is smaller. `--timeout 0` is refused.

The bound starts at command entry, with no step adding time. Work-tree validation runs inside it and refuses at the bound; hung `git` cannot push past. Every read uses the time left and gets five seconds to exit after its limit. The total bound is `--timeout` plus five seconds, so set `--timeout` at least five seconds below the harness timeout.

A wait that ends on the bound reports `timedOut: true` with the last check states it read. It is a completed read, not a failure. An empty `checks` with `timedOut: true` means no check state was ever read, so it never reads as a pass.

`childExitUnconfirmed: true` appears only when those five seconds expire with the `gh` child unaccounted for. The command claims no unobserved exit, so an earlier wait can still hold a `gh` process; settle it first. The field covers every `gh` child and rides on every envelope. A check no read yet lists is absent.

The `gh pr checks` exit codes decide. Exit 0 with no pending check is settled; exit 8 is pending. Exit 1 is settled only when output lists a failing required check, or when `gh` prints exactly `no required checks reported on the '<branch>' branch` and no output. That answer is its own outcome, below. Exit 1 with no output and exactly `no checks reported on the '<branch>' branch` is an empty list; no check reported yet, so the wait continues. The poll reads the required-check sources too.

The rulesets and classic protection can both settle nothing with no source naming a check. Then the required wait refuses at once on the first poll with the unresolved-source error below, as on a private Free-plan repository. A readable source keeps the wait running, whether it names a required check or states absence; the required names come from the same `no checks reported` reply, which is no failure.

If the bound arrives with only the `no checks reported on the '<branch>' branch` reply, the wait returns `timedOut: true` and empty `checks`, never a pass. Any other exit 1 or non-check-list output is unresolved: exit 1 with `status: "error"`, recording no check state. An unresolved read is never a pass. Every check item needs a readable name plus `state` or `bucket`; never record an unreadable check as passed.

A branch with no required check ends the wait at once with exit 0, `"noRequiredChecks": true`, an empty `checks`, and `"timedOut": false`. Every required-check source must state the absence, as the `--require-ci` gate decides. `gh` reports no required check, rulesets have a rule without a required-status-check rule, and classic protection reports the branch unprotected. A source that settles nothing exits 1 with `status: "error"`; a private Free-plan 403 does. A source naming a required check is no absence, even beside a ruleset read with no rule; the wait judges that check. It is not a read error and not a pass. Do not rerun the required wait. On `noRequiredChecks`, run `agent-loop role wait-checks --all`: dispatch the reviewer, and never record the CI status as passed from the `noRequiredChecks` envelope. A headless turn runs it only with that prompt command, and repeats it on `timedOut: true` under the rule below.

The reviewer reads the CI status of the PR head itself. The `noRequiredChecks` envelope is never a pass. The `--require-ci` gate still decides the finish. It reads the same sources, so it does not refuse a `noRequiredChecks` branch for an unreadable source.

When no source can state the required checks, the required wait cannot say whether the
PR holds a required check. It refuses with exit 1 and `status: "error"`. The error
names one of three source outcomes: `settled nothing`, `could not be read`, or
`did not state that it holds no required check`. It also says that the required checks
of the PR are unresolved. The 403 of a private repository on the GitHub Free plan is
that case.

Do not run the required wait again. Run the `--all` wait below, as after
`noRequiredChecks`, then dispatch the reviewer, which reads the CI status of the PR
head itself. A headless turn runs that `--all` wait only when its prompt gives that
command, and repeats it on `timedOut: true` under the rule below.

- An `--all` pass is never a required-check pass. Never record the CI status as
  passed from it, from this refusal, or from a `noRequiredChecks` envelope. The
  `--require-ci` gate still decides the finish, and it
  refuses a declared run there. Any other `status: "error"` stays an unresolved read.
  That includes a reply that `could not be parsed` and a failed read of the required check names.
  Do not run `--all` for it.

```bash
agent-loop role wait-checks --all --cwd <dir> --pr <n> --head <sha> --timeout <seconds>
```

`--all` waits on every check of commit `head`, not only required ones. A late third-party check is absent until it starts. For a known late check, add `--expect "<check name>"` once per name:

```bash
agent-loop role wait-checks --all --expect "<check name>" --cwd <dir> --pr <n> --head <sha> --timeout <seconds>
```

The wait does not pass until each named check has a check run on `head`. A name matches a check run name exactly: trimmed, case-sensitive, and any app qualifies. A commit status of that name never matches, though statuses still count in the overall pass. An empty name is refused; a repeated one is accepted. An unregistered name ends at the bound with `timedOut: true` and the name in `awaiting`, never a pass. A failing check settles the wait.

`--expect` needs `--all` and is refused on every other operation.

It runs `gh pr checks <pr>` without `--required`, keeping the bound and outcomes above. Commit states only tighten them: exit 0 with no pending check is settled, exit 8 pending, a listed failure settled, other exit 1 unresolved with `status: "error"`. Exit 1 with no output and exactly `no checks reported on the '<branch>' branch` continues the wait. At the bound with only that reply, `--all` returns `timedOut: true` and empty `checks`, never a pass. No CI workflow waits the full `--timeout`, unless `noCheckSource` ends it.

Every poll of both waits reads the head and merge state in one `gh pr view` reply. When GitHub reports that head as conflicting, the wait returns at once with `"conflicting": true` and `"timedOut": false`. Its `checks` list is empty, and `head` names the head from that reply. That envelope is never a pass. Dispatch a worker to merge the base branch, then run the wait again on the new head.

Without `--head`, a conflict names the head from that reply. With `--head`, a conflict settles the wait only when that reply names the `--head` commit. Another commit's conflict keeps the wait, reaching the bound with `timedOut: true`, `head: null`, and empty `checks`. An `UNKNOWN` or null merge state, and unparseable merge fields, keep the wait.

Exit 1 with `no required checks reported on the '<branch>' branch` stays unresolved. A `noRequiredChecks` envelope never comes from `--all`. Use `--all` only after `noRequiredChecks` or the refusal above that no source states required checks. A `--compare-head` or undeclared worker-opened PR run takes that path. A headless turn uses only that prompt command. When the required wait reads a required check, it stays the one to run. `--all` takes `--head` and refuses other role operations or `--head`.

The `--all` wait holds a pass while a `pull_request` workflow of the base branch can run for the PR. It holds while a `github-actions` check suite on the head is not completed. It also holds while the head has no `github-actions` suite. A dependent job of that workflow then needs no `--expect`.

The hold skips a workflow only when its text proves that no run starts for the PR. One proof is enough. The text names no `pull_request` trigger, or a `paths` list matches no PR file. A `paths-ignore` list can match every PR file, or a `branches` list can omit the base branch. A `branches-ignore` list can name the base branch.

A `types` filter never skips. A trigger or filter form that the command cannot settle holds the pass. So does a workflow file that the PR changes. So does a read that fails or cannot be parsed. The hold ends at the bound with `timedOut: true`, never a pass.

A PR head or base branch that moves during the reads holds the pass. A failing check still settles the wait. The suite read is pinned to the head SHA, like the check-run and status reads. Only a `github-actions` suite holds the pass, so a suite of another app never holds it. `--expect` stays needed for a check of a third-party app.

The hold covers no workflow that runs only on `push`. That workflow never holds the pass, whatever its `branches` or `paths` filters say. `--expect` stays needed for its check. These rules cover every `--all` wait.

The `--all` wait asks once whether any source can report a check for the PR head, when the first read lists no check, no `--expect` name is set, and the PR head by SHA finds no check run or commit status. You read none of it. When all three hold, it returns at once with `noCheckSource: true`, `timedOut: false`, and empty `checks`:

- The PR changes no file under `.github/workflows/`, a rename out of it included.
- No workflow file of the base branch names `pull_request`, `pull_request_target`, `push`, `merge_group`, `workflow_run`, or `check_suite`. A reusable workflow inherits its caller events. The skip passes one YAML workflow with only `pull_request` or `pull_request_target` events and per-event `paths` lists matching no PR file.
- The base head and latest merged PR head of that commit have no check run and no commit status from any source, including a GitHub App or third-party CI with no workflow file.

`noCheckSource` is never a pass. On it, dispatch the reviewer at once, record in `verified` that the CI status is not verified, and never record the CI status as passed. Act only on the field: never read a workflow file, a PR file list, or a check source yourself to decide it. A read that fails, cannot be parsed, is incomplete, or is not settled keeps the normal wait, so an envelope without the field keeps every rule above.

A list at its API cap (3,000 PR files, 1,000 workflow files) is incomplete. A moving base or PR head keeps the wait; so does malformed latest merged PR. A repository with a `pull_request` workflow keeps the wait, unless a `paths` filter excludes every PR file. The limit: the base head and one merged PR head are two commits, so a provider that skipped both stays unseen, and only the wait covers it. `noCheckSource` never comes from the required wait.

A `bucket` of `pending` marks a pending check, and `fail` or `cancel` marks a failed one. A check not started is absent from `checks`, so an empty list means no required check reported yet and the wait continues.

A required check still pending after a wait, whether it failed or the bound
elapsed, is not a finish condition. The `--require-ci` gate refuses a finish
while a required check is pending, so a finish summary cannot carry it.

On `timedOut: true`, run the same command again. The result is never a pass, whatever its `checks` holds. Stop at a pass, failing check, conflict, error, another head, or last allowed wait. Stop too at `childExitUnconfirmed: true` while the earlier `gh` process stays unsettled. Stop when a non-null `head` differs from the target head, the latest worker result head or reviewed head before a worker turn.

A headless turn's wait count is the number of waits that fit in half its `--timeout`, each costing its bound plus the five-second exit ceiling. A higher count covers both waits; one repeats no wait and allows one `--all` fallback. Its bound keeps both waits and exits within three quarters of the turn. With no positive bound, the prompt gives no `--all` command. A gated run dispatches the reviewer; compare-head or undeclared-PR runs read every check on the reviewed head.

After the last allowed wait, dispatch the reviewer again, wait again on a later turn, or `abort` with the pending check named. A finish names each still pending check, optional checks included, and each name in `awaiting`, in `notDone`. When the timeout holds with no pending check entry, name the timed-out wait in `notDone`.

## A required check that fails on a known flaky test

A required check can fail on a test that the diff does not reach. The parent never reruns a job.

Dispatch one worker turn for a required check that fails on a known flaky test. The turn does all of these steps in order:

1. The worker turn must wait, with a bound, until the run completes.
2. The worker turn must read the failure with `gh run view --log-failed`.
3. The worker turn must decide whether the diff reaches the failing test.
4. The worker turn must record a known flaky recurrence in the target repository's flaky-test record, for example its open issue for that test. When the target repository has no record, the worker records nothing and names the recurrence in its report.
5. The worker turn must rerun only the failed jobs with `gh run rerun <run id> --failed`.

If the diff reaches the failure, or no section of the target repository's flaky-test record matches it, the worker turn reruns nothing and reports the failure. A target repository has no such record and no matching section, so the worker reruns nothing and reports the failure. If the run is still in progress at the bound, the worker turn reruns nothing and reports that.

After that worker turn, run `wait-checks` again for the same head before the reviewer turn. Never use `wait-checks` to wait for the rest of the run.

The `--require-ci` finish gate is the only check read that enforces; the advisory status read of a named PR does not. The gate refuses a finish while a required check is pending. A reviewer dispatch corrects that refusal.
