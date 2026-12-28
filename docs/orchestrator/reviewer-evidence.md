# Reviewer prompts and runtime evidence

Part of the [orchestrator instructions](../orchestrator-instructions.md). Read this before you write a reviewer prompt, or when a reviewer envelope carries `prChecks`. Read it after any worker or reviewer envelope that carries `shellDenied`, before the next dispatch. Read [Test command evidence](test-command-evidence.md) when the run sets `--test-cmd`, a reviewer envelope carries `testRun`, or a reviewer could not run tests.

## Reviewer prompts

Name the guards and contracts that the change puts at risk. Do not
restate the spec as the pass condition.

The init task reaches each role once. Restate every operator decision made after
init in the next reviewer prompt, beside the worker prompt that carries it. State
the decision as an approved change of the spec, with the guard or contract that it
changes.

The fixed review scope also sets what a blocker is. A weakened existing guard or
documented contract stays a blocker. A finding that is not a defect against the
task, not a weakened existing guard or documented contract, and not a regression
from the base branch is hardening: it goes in `Notes`, not in `Blockers`.

A blocker needs a concrete failure scenario. A blocker's failure scenario must be an input that the task or its constraints can meet in normal use. A weakened existing guard and a regression on an input in normal use stay blockers.

The fixed review scope also bars contact with a host or service that the task
does not name. GitHub reads that the rules allow stay allowed. A local process
or loopback server that a check starts stays allowed. A check that needs such a
contact goes in `Checks` as unverified and in `Deferred`.

The required-check rule applies when the task or the prompt names a pull request.
A prompt that names the PR number keeps the rule in force when the task names
only an issue. A full reviewer turn carries this rule, and a resumed reviewer delta
keeps it. The reviewer then reads `gh pr checks <pr> --required` for
the reviewed head. The command reads status only and changes nothing. The
`--require-ci` finish gate stays the enforcement point.

A run or a prompt that names a PR keeps the body check in the reviewer prompt.
A resumed reviewer delta keeps that check when the PR is in scope, including a
worker-opened PR that first appears after an issue-only review. The reviewer
checks that each claim in the pull request body matches the reviewed head. It
also checks the pull request title against the reviewed head the same way.

The body scope is the worker's: it describes only the committed or published
repository state. It names no untracked file, local-only change, local probe, or
machine-specific path. A local probe is a throwaway script, repository, or input
that is not committed. The body may list the result of a documented project
command, such as the test, format, or lint command, that ran on the pushed head.
A claim in the body or the title that the reviewed head contradicts is a
blocker, and so is a body or a title that leaves out the main change of the pull
request. A missing minor detail goes in `Notes`, as a wording or style finding
does.

## The runtime supplies the required-check status

A run that names its PR with `--pr <pr>`, or gates it with `--require-ci <pr>`,
knows the pull request before the first turn. The runtime reads the
required-check status for that PR head and supplies it to every reviewer prompt.

That status is advisory evidence, in place of the reviewer reading the checks:
the reviewer reports it, keeps its own read as the fallback. It reads the checks
itself when the supplied status is unresolved. The `--require-ci` finish gate
re-reads GitHub and enforces the condition. The runtime reports the status it read
beside the reviewer result, so compare it with the reviewer checks value.

The reviewer's own read is never removed. A supplied status
is evidence for that turn, not a gate: a failed read is an
unresolved status rather than a turn failure. The runtime reports the
status it read beside the reviewer result, in the dispatch envelope and in the
state file, so compare it with the reviewer checks value and act on a
disagreement. A turn that made no read carries no `prChecks` field.

A turn whose CLI refuses a shell call (a deny rule or managed policy on Copilot,
or `--no-ask-user` on a read-only turn) can carry `"shellDenied": true`.
The stream holds a refused command, or a message holds the denial text as a
fallback, so a claimed check may not have run. Run the check yourself or drop
the deny. A turn with neither source carries no field. Orchestrator turns never
carry it.

The prompt never reports a pass for a head the reviewer is not looking at, and every supplied status states the head it describes.

The runtime reads the check runs and commit statuses by SHA, every page of each, for
the commit the gate evaluates (the test merge commit when it carries a check,
otherwise the head). The required checks come from the
same resolution the `--require-ci` gate uses, and a status never passes a state the
gate refuses.

The envelope field is `prChecks`:
`{ pr, head, status, checks, summary, advisory }`, where `status` is `pass`,
`failing`, `pending`, or `unresolved`, `checks` names the checks in that state, and
`summary` is the one-line form that the reviewer prompt carries. Every supplied status still carries `advisory: true`, and the `--require-ci` finish
gate re-reads GitHub and enforces the condition. The status is a snapshot taken
before the turn, so a check that starts or finishes later is not in it. The reviewer
treats the status as evidence. A status never replaces the gate.

The status is `failing` when a required check failed, `pending` when a required
check or commit status is pending or has no run or status on the commit, and
`pass` when every required check passed. A failure among entries that share a
required name wins over pending. These are unresolved: a ruleset source that cannot
be read, a reply or an entry that cannot be parsed or ordered (an empty name
included), a protection reply that cannot be interpreted, a failed read of the
required names, a base branch with no required check, a stalled read, and a pass withheld for a
reviewed work tree that is not clean or a merge state the gate refuses (blocked,
behind, conflicting, or unknown).

A run that names no PR reads no status, and the reviewer keeps its own read.
An undeclared worker-opened PR supplies no status, so its reviewer turn reads the
checks itself. A later worker turn that reads no PR clears the prompt PR.
