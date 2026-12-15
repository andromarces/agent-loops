# 0024. Supply the required-check status to the reviewer for every run that names a PR

## Status

partially-superseded

Supersedes [ADR 0011: Supply the required-check status to the reviewer from the runtime](0011-supply-the-required-check-status-to-the-reviewer.md). The decisions of ADR 0011 that still hold are restated below. One changes: a headless run that takes only `--require-ci <pr>` now reads and supplies the status, where ADR 0011 keyed the read on `--pr` alone.
Partially supersedes [ADR 0013: Bound the headless required-check wait with the runtime wait](0013-bound-the-headless-required-check-wait.md). This ADR narrows decision 6 of ADR 0013 (item 15). ADR 0013 is `partially-superseded`: its other decisions remain in force.

Note, 2026-10-18 (issue #932): the Decision section says that ADR 0013 stays `accepted`. That sentence predates the `partially-superseded` status of ADR 0013 and is kept unchanged. Read it as: ADR 0013 stays in force in the parts that this ADR does not narrow.

Superseded by [ADR 0256](0256-send-a-delta-on-resumed-worker-and-reviewer-turns.md) in part: decision 9's placement of the supplied status lines inside the reviewer required-check group. The resumed delta keeps both lines as turn evidence, and every other decision stays in force.

## Date

2026-10-07

## Context

Since issue #313, the fixed reviewer scope asks every reviewer turn whose task
names a pull request to read `gh pr checks <pr> --required` and to report a
failing required check as a blocker. The read depends on the reviewer: a
reviewer whose CLI cannot reach the network, for example a sandboxed `codex`
reviewer, can only report the status as unresolved, and the `--require-ci` gate
refuses the finish on the real condition. A user Codex execpolicy rule that allows `bash -c`, `sh -c`, or `zsh -c` is an exception, as ADR 0019 states. The run then spends a worker turn and
another reviewer turn to learn a status the runtime could have read.

The runtime could not supply that status, because it did not know the pull
request before `finish`. ADR 0009 added `--pr <pr>` as the run's PR input at
init, on both the headless command line and the interactive init call, so the
number is now known before the first turn.

Issue #320 asks for the second option of issue #313, which was left out of scope
there: supply the status to each reviewer prompt when the run carries a PR
input, and report the status the runtime read so a parent can compare it with
the reviewer `Checks` line.

ADR 0011 keyed that read on `--pr`, so a headless run that takes `--require-ci
<pr>` without `--pr` knew the PR number and supplied no status. Its reviewer
depended on its own `gh` read, which a sandboxed Codex reviewer cannot make:
`gh pr checks 418 --required` exits 1 with `error connecting to api.github.com`
under `sandbox_mode="read-only"`. Issue #350 asks whether the runtime supplies the
status for that PR or whether the docs tell the operator to add `--pr`. Supplying
it reverses the explicit no-read decision of ADR 0011 item 2, which materially
changes that decision, so this ADR supersedes ADR 0011 and restates the
decisions that still hold.

## Decision

1. A run that declares a PR reads the required-check status for the reviewed
   commit before each reviewer turn and supplies it in the reviewer prompt. The
   read goes through the same injected `gh` runner the `--require-ci` gate uses,
   and reuses the gate's required-context resolution (`requiredContexts`) and
   per-context judgment (`evaluateContext`). It reads the pull request once,
   then the repository, the rulesets, the classic protection, and the check runs
   and commit statuses of `commits/{head}` for the reviewed head (item 4).
2. The read is keyed on the PR that the run names before its first turn: `--pr`,
   or `--require-ci <pr>` when a headless run declares no `--pr`. The headless
   CLI refuses a `--pr` and a `--require-ci` that name different PRs, so the two
   never conflict. A run that names no PR reads nothing. The interactive path
   receives `--require-ci` only at `finish`, so only `--pr` keys it there. Every
   prompt statement about the supplied read is conditional on a named PR: a run
   with neither flag gets no statement about a status read, because the runtime
   makes none and the prompt must not describe a read that never happens.
3. A status is reported only for the head it describes. The read compares the
   resolved PR head with the local reviewed head, which the runtime already has
   from the pre-turn snapshot. A read whose PR head differs, and a read with no
   local head to compare, are `unresolved`, so the prompt never supplies a pass
   for a head the reviewer is not looking at. Every supplied status states the
   head it describes.
4. The check runs and commit statuses are read by SHA, every page, for the commit
   the gate evaluates (the test merge commit when it carries a check, otherwise the
   head), so the status describes that commit whatever the pull request head does
   during the read, and never passes a state the gate refuses. The gate reads
   every page of the commit statuses too, so the two reads see the same entries. A head that moves from A to B and back to A cannot put the checks of
   B in the status (issue #349). This replaces the head re-read around `gh pr
   checks`, which reports no commit and could not separate that case.
5. Every supplied status still carries `advisory: true`, because the status is a
   report, and the `--require-ci` finish gate re-reads GitHub and enforces the
   condition. The commit binding is exact, but the status is a snapshot taken
   before the turn, so a check that starts or finishes later is not in it. The
   reviewer treats the status as evidence. A status never replaces the gate.
6. The status comes from the per-context judgment the gate uses. A failing
   required check makes the status `failing`. A failure among entries that share a
   required name, for example a check run and a commit status, or an earlier run
   beside a pending one, wins over pending. Otherwise a pending check or commit
   status, or a required check with no run or status on the commit, makes it
   `pending`. Otherwise it is `pass`.
   The read is stricter than the gate where it can be, and each of these is
   `unresolved`: a ruleset read that settles nothing, an empty set of required
   contexts, a failed read of the required names (any exit other than 0, or 1 or 8
   with a non-empty list, or the exact `no required checks reported` answer), a
   reviewed work tree that is not clean, a merge state the gate refuses (BLOCKED,
   BEHIND, DIRTY, UNKNOWN, or a value the gate does not know) when every required
   check passed, a check-run or commit-status
   reply that is not the paginated shape, an entry the judgment cannot read or
   order (an empty name or context, or an id or a timestamp that is missing or not
   a date), a classic
   protection reply whose shape cannot be interpreted, and a ruleset or protection
   source that answers success with a body that is not JSON. A malformed reply
   never reads as a pass. The gate keeps its lenient reads of an entry, so the
   read can report unresolved where the gate passes, and never the reverse.
7. `checks` names the required contexts the status covers, with the app id for an
   app-qualified context.
8. The read is bounded in time, and the bound terminates the child, so a `gh`
   that hangs cannot stall the dispatch or outlive it. A read that exceeds the
   bound is `unresolved` and never fails or halts the dispatch, because the
   status is supplied evidence and the reviewer keeps its own read.
9. The supplied status is added to the reviewer prompt as two lines inside the
   existing required-check group, so it applies only under the pull request
   condition and never narrows the guard rules above it. The first line names the
   PR and the status. The second states that the reviewer keeps its own read as
   the fallback, is preferred when the supplied status is unresolved, and any
   difference between the two goes in `Checks`. `docs/orchestrator-instructions.md`
   and the headless orchestrator prompt state the rule in the same words where
   the prompt states it (item 13), and a test reads both to keep them from
   drifting.
10. The reviewer's own read is never removed. The supplied status is evidence for
    one turn, not a gate: it is a pre-turn snapshot, so a check that starts or
    finishes later is not in it.
11. The read never fails a turn. A `gh` failure, an unreadable head, a mismatched
    head, an unreadable ruleset source, an empty set of required checks,
    and a stalled call are all `unresolved`, which the prompt rule already sends back
    to the reviewer's own read.
12. The status is reported with the reviewer result in three places, so a parent
    can compare it with the reviewer `Checks` line on either path: as `prChecks`
    in the dispatch envelope, beside the response in the state file's
    `lastResult`, and in the headless result prompt the orchestrator receives
    after a reviewer turn, rendered beside the response and the reviewed state.
    A result with no read carries no `prChecks` field, so a turn that made no
    read cannot be read as one that did. The `turns` entry keeps the fixed shape
    ADR 0008 defines, so the status is not recorded there.
13. The prompt wording a run does not need stays unchanged. A run that names no
    PR carries no gate lines at all, because the gate lines render only for a
    gated run. The runtime reads the status for every run that names a PR, but
    the headless orchestrator prompt states the supplied read in one branch
    only: the run where neither the orchestrator CLI nor the reviewer CLI can
    read the checks from a shell command (`requiredCheckWait` returns `gate`).
    That branch gets the reworded lines for the named PR. The other two
    branches, where the orchestrator waits itself (`wait`) or only the reviewer
    CLI can read (`reviewer`), keep their lines and state no supplied read. A
    `copilot` orchestrator is never in the `wait` branch (ADR 0013, #495), so
    in a gate-only run its `gate` line states both its true limit, the refusal
    of `agent-loop role wait-checks` without approval, and the supplied read.
    In every branch the reviewer prompt carries the supplied-status lines whenever
    the runtime read a status.
14. `--require-ci` stays the enforcement point. The supplied status changes no
    gate condition and no refusal.
15. **Narrowing of ADR 0013 decision 6.** ADR 0013 decision 6 and its matching
    Consequences statement say that, when no wait is named, the `--require-ci`
    gate is the only check read. For a run that names a PR, that statement now
    reads: the gate is the only read that enforces, and the runtime adds the
    advisory read of this ADR before each reviewer turn. The runtime read does
    not depend on the prompt naming a wait, so a gate-only run with a turn
    `--timeout` under 12 seconds, or with a refused path character, also
    supplies the status to its reviewer. ADR 0013 stays `accepted`: its wait
    bound, its command, and its refusal to wait when no bound fits all hold. Its
    two statements carry a forward pointer to this ADR.

## Consequences

- A reviewer whose CLI cannot reach the network sees the failing check on the PR
  head, so the run no longer needs a worker turn and a reviewer turn to learn it.
- A status is never supplied for a head the reviewer is not looking at, so a
  mismatch is unresolved rather than a pass on the wrong commit. The checks
  are read by commit SHA, so a head that moves, even away and back, cannot name
  one head for checks that belong to another (issue #349).
- Every status keeps `advisory: true`, because it is a report and the
  `--require-ci` gate re-reads GitHub and enforces the condition. The status is a
  pre-turn snapshot of the head commit.
- The parent can compare two independent reads of the same status, so a
  disagreement between the runtime and the reviewer is visible.
- Every reviewer turn in a declared-PR run costs more `gh` calls than the former
  three: the pull request, the repository, the ruleset and protection sources,
  the required names, and the check runs and statuses of the commit. All are
  status reads that change nothing.
- A stalled `gh` cannot hold a dispatch open, because the read is bounded and the
  bound terminates the child.
- The status is a point-in-time read, taken before the turn. A check that starts
  or finishes after it is not reflected, which is why the reviewer keeps its own
  read and reports a difference.
- A run that names no PR gains nothing and loses nothing: the reviewer's own
  read is the only read, as before.
- A headless run that takes only `--require-ci <pr>` reads the status too, so a
  sandboxed reviewer in that run sees it (issue #350). ADR 0011 left that run
  with the reviewer's own read only.
- A run that names a PR, whose reviewer CLI can reach the network now reads the status
  twice, once in the runtime and once in the reviewer. The prompt tells the
  reviewer to report the supplied status rather than read again, so the second
  read happens only when the reviewer needs the fallback.

## Alternatives

1. **Keep the reviewer read only and let the reviewer prompt name the PR**:
   that is the behavior since #313 and the reason for this issue. Rejected; a
   reviewer without network can only report unresolved.
2. **Gate on the supplied status instead of keeping the `--require-ci` gate**:
   the supplied status covers only the listed checks and no merge state, so it
   cannot replace the gate. Rejected; the gate stays the enforcement point.
3. **Refuse the reviewer turn when the status read fails**: a read failure is
   not a verdict on the work, and the reviewer turn would end for a reason
   outside the run's reach. Rejected; the read fails closed to `unresolved`.
4. **Record the supplied status in the `turns` entry too**: it would grow the
   fixed entry shape ADR 0008 defines. Rejected; `lastResult` and the envelope
   carry it, and the requirement is a comparison, not a history.
5. **Reuse `checkCi` for the supplied status**: it needs a reviewed state and
   applies gate conditions, so it would report a refusal where the prompt needs
   a status. Rejected; the read is a separate, evidence-only function that shares
   the `gh` runner.
6. **Read the check list and infer the head from it**: `gh pr checks --json`
   reports no commit, so the head needs its own read. Rejected; the head read is
   what makes a mismatch detectable at all.
7. **Ask `gh pr checks` for a commit SHA**: it takes a pull request, a URL, or a
   branch, and reports `no pull requests found for branch "<sha>"` for a commit,
   so the check results cannot be bound to the reviewed commit in one call.
   Measured live against this repository. Rejected; the check runs are read by
   SHA through `gh api` instead.
8. **Re-read the head around `gh pr checks`**: the first design of issue #320. It
   detects a head that moved once, and it cannot detect a head that moved away and
   back. Superseded by item 4 of the decision (issue #349).
9. **Rebuild the required-name source for the read**: the read would drift from
   the gate. Rejected; the read calls the gate's `requiredContexts` and
   `evaluateContext`.
10. **Tell the operator to add `--pr` to a gate-only run**: the docs and prompt
    would carry the instruction and the runtime would stay unchanged. Rejected;
    the PR number is already a run input, and the runtime reads the same status
    for it with one changed expression.
11. **Amend ADR 0011 in place**: item 2 states the no-read decision for a
    gate-only run in terms. Reversing it is a material change, so the repository
    ADR rules require a new ADR and a `superseded` status. Rejected.

## Authors

Andro Marces

## Links

- Supersedes [ADR 0011: Supply the required-check status to the reviewer from the runtime](0011-supply-the-required-check-status-to-the-reviewer.md)
- [Issue #350: Supply the required-check status for a headless --require-ci run without --pr](https://github.com/andromarces/agent-loops/issues/350)
- [Pull Request #554](https://github.com/andromarces/agent-loops/pull/554)
- [Issue #320: Put the runtime-read required-check status into each reviewer prompt when the run has a PR input](https://github.com/andromarces/agent-loops/issues/320)
- [Issue #313: Show required-check status to the reviewer before it accepts a PR head](https://github.com/andromarces/agent-loops/issues/313)
- [Issue #302: Require a PR input on every run so an omitted unresolvedCompare marker cannot read as verified](https://github.com/andromarces/agent-loops/issues/302)
- Implementation: `readRequiredChecks` in `src/lib/checks/ci-gate.mjs`, `runtimeReadLines` in `src/prompts/reviewer.mjs`. The read and the `prChecks` result field are in `runChild` in `src/child-turn.mjs`. The dispatch wiring and the `prChecks` envelope field are in `src/role/dispatch.mjs`. Tests are in `tests/lib/checks/ci-gate.*.test.mjs`, `tests/prompts/reviewer.test.mjs`, `tests/runtime*.test.mjs`, and `tests/role/dispatch.test.mjs`. Documented in `docs/orchestrator-instructions.md` and [Interactive child dispatch](../docs/reference/role.md#interactive-child-dispatch-agent-loop-role).
- [ADR 0011: Supply the required-check status to the reviewer from the runtime](0011-supply-the-required-check-status-to-the-reviewer.md), the superseded decision
- [ADR 0009: Declare a PR input on every run that is PR work](0009-declare-a-pr-input-on-every-run.md)
- Partially supersedes [ADR 0013: Bound the headless required-check wait with the runtime wait](0013-bound-the-headless-required-check-wait.md) (decision 6, item 15)
- [ADR 0008: Keep the turn history in the state file](0008-state-file-turn-history.md)
- [ADR Index](README.md)
