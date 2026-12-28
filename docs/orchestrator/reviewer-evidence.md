# Reviewer prompts and runtime evidence

Part of the [orchestrator instructions](../orchestrator-instructions.md). Read this before you write a reviewer prompt, or when a reviewer envelope carries `prChecks`. Read it after any worker or reviewer envelope that carries `shellDenied`, before the next dispatch. Read [Test command evidence](test-command-evidence.md) when the run sets `--test-cmd`, a reviewer envelope carries `testRun`, or a reviewer could not run tests.

## Reviewer prompts

Name the guards and contracts that the change puts at risk. Do not
restate the spec as the pass condition.

The runtime records the session id that carried the init task. It does not detect a compaction under the same id, and it sends the task again on a new session or when the id differs. Restate every operator decision made after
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

## The test-run rule

- A full worker or reviewer turn except a `--worker-no-shell` worker turn states the test-run rule.
  Run a targeted test file through the test slot wrapper with `--if-held`.
  Run a full suite only through the plain wrapper, or rely on the required CI checks.
  A `--worker-no-shell` worker turn omits the test-slot rule and every other shell rule.
  - Exit code 75 from the wrapper means that the suite did not run, which a child
    reports as unresolved. The rule also bars a CPU or memory load generator, a busy
    loop, and a detached or background process that can outlive the turn. The
    required CI checks are the evidence under load.
  - The rule also runs one test command at a time. It starts no concurrent copy of
    a test run and no test run in the background, also when it ends inside the same
    command. A single-test run is a targeted run and takes the `--if-held` wrapper
    form.

## The runtime supplies the required-check status

A run that names its PR with `--pr <pr>` at init, or a headless run gated with
`--require-ci <pr>`, knows the pull request before the first turn. The runtime reads the
required-check status for that PR head and supplies it to every reviewer prompt. The
interactive path receives `--require-ci` only at `finish`, so only `--pr` at init or
`role declare-pr` supplies the status there before a review ([Declaring a PR run](pr-declaration.md)).

That status is advisory evidence, in place of the reviewer reading the checks:
the reviewer reports it, keeps its own read as the fallback. It reads the checks
itself when the supplied status is unresolved. The `--require-ci` finish gate
re-reads GitHub and enforces the condition. The runtime reports the status it read
beside the reviewer result, so compare it with the reviewer checks value.

The reviewer's own read is never removed. A supplied status
is evidence for that turn, not a gate: a failed read is an
unresolved status rather than a turn failure. Compare it with the reviewer
checks value and act on a disagreement. A turn that made no read carries no
`prChecks` field.

A turn whose CLI refuses a shell call (a deny rule or managed policy on Copilot,
or `--no-ask-user` on a read-only turn) can carry `"shellDenied": true`.
A claimed check can go unrun. Run the check yourself or drop the deny. A
turn with no refusal carries no field. Orchestrator turns never carry it.

The prompt never reports a pass for a head the reviewer is not looking at, and every supplied status states the head it describes.

The envelope field is `prChecks`:
`{ pr, head, status, checks, summary, advisory }`, where `status` is `pass`,
`failing`, `pending`, or `unresolved`, `checks` names the checks in that state, and
`summary` is the one-line form that the reviewer prompt carries. Every supplied status still carries `advisory: true`, and the `--require-ci` finish
gate re-reads GitHub and enforces the condition. The status is a snapshot taken
before the turn, so a check that starts or finishes later is not in it. The reviewer
treats the status as evidence. A status never replaces the gate.

The status is `failing` when a required check failed. It is `pending` when a
required check or commit status is pending or missing. It is `pass` when every
required check passed. A failure among entries that share a required name wins
over pending. It is `unresolved` when a source or reply cannot be read, parsed,
or ordered, or when the gate withholds a pass.

A run that names no PR reads no status, and the reviewer keeps its own read.
An undeclared worker-opened PR supplies no status, so its reviewer turn reads the
checks itself. A later worker turn that reads no PR clears the prompt PR.
