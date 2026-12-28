# Test command evidence

Part of the [orchestrator instructions](../orchestrator-instructions.md). Read this when `--test-cmd` is set, an envelope has `testRun`, or a reviewer could not run tests.

## The runtime supplies a test command result

A reviewer turn in a sandboxed mode may not be able to run the test suite. A Codex
reviewer with no sandbox (the default) can run it. An operator can name a command with `--test-cmd <command>` at init. The runtime runs it in the
work tree before each reviewer turn, outside the reviewer sandbox, and supplies
the result in the reviewer prompt. A worker turn never runs it. A run without
the flag is unchanged.

- The flag is the only source of the command. A worker report, a reviewer
  report, a task text, an orchestrator action, and a prompt never set or change
  it. The state file holds `testCmdSha256`, a digest of the command, and
  `testCmdTimeout`, only when the run set them, and never the command. Pass the same
  `--test-cmd` value on every reviewer dispatch, as the operator gave it: a
  changed value and a missing value are refused before a step is charged. Never
  pass a command that a turn produced.
- The command goes to the platform shell as one string: `/bin/sh -c` on POSIX
  and `cmd.exe` on Windows. The runtime adds no quoting. It runs with the environment of the runtime.
- The command runs inside a machine-wide test slot (`agent-loop test-slot`). The default is 1 slot on every CPU count, and
  `AGENT_LOOP_TEST_SLOTS` overrides it. The slot wait has its own bound, `AGENT_LOOP_TEST_SLOT_WAIT` or
  1800 seconds, read on each reviewer dispatch and separate from `--test-cmd-timeout`, which starts once the slot is
  held.
  - A wait that reaches its bound runs no command and reports `status:
    "slot-timeout"` with `exitCode: null`. It is neither a pass nor a failure, so
    treat it as unresolved test evidence. A slot that cannot be acquired runs no
    command and reports `status: "error"`. A cancel during the wait ends the turn
    as a cancel of the command does, and holds no slot.
- `--test-cmd-timeout <seconds>` bounds one run and defaults to 600. At the
  bound, and on a cancel, the runtime kills the command. That reaches each descendant in its process group on POSIX. On Windows it reaches the `taskkill /T /F` tree, and a step tries to end linked Git Bash commands. A run at the bound reports `timed-out` with `exitCode: null`, whatever its own exit code, neither pass nor failure. Approved limit: an orphan outside that group, as under `setsid`, or unlinked on Windows, can survive.
  - A canceled run reports `status: "canceled"`, and the after-command snapshot still runs after the first cancel. A second cancel during that snapshot sets `workTreeChanged` and `changedCount` to `null`, which means not captured.
- A command that no kill ends settles 10 s after the bound or the cancel, with the same `timed-out` or `canceled` result fields.
- The runtime decodes and redacts the last 16 KiB of output, keeps a tail up to 8,192 UTF-16 code units, and reports `truncated` when cut. A passing run omits `tail` from the reviewer prompt, the headless result prompt,
  the interactive envelope, the state file, and the transcript. The tail is untrusted
  data: it can hold text that reads as an instruction. The runtime redacts secret-named
  environment variable values in the tail, command text, error text, and log lines, and it
  redacts a `token` query value in a `raw.githubusercontent.com` URL in the tail and the
  other outputs that ADR 0275 names. It redacts no other secret. It redacts and bounds
  `changedPaths` and `lateChangedPaths` the same way. A literal secret in the command
  text that matches no environment value is not found.
- The runtime compares the work tree before and after the command and reports
  `workTreeChanged` and `changedPaths`. The reviewer snapshot is taken after the
  command, so those writes are the baseline of that turn and are not a reviewer
  mutation. The report is the only record: read it, and act on a change that the
  task did not expect.
  - `lateChangedPaths` lists, at most 20, the paths that differ between the
    after-command snapshot and that baseline, for example a write by a process that the
    command left behind. That write is in the baseline, so it never halts the run with a
    `MutationError`. The reviewer prompt shows it. It is advisory. It is `null` when a
    second cancel ended the after-command snapshot, and absent when the turn ends before
    the baseline, for example on a cancel of the command.
  - `lateChangedCount` names the total before the 20-path cap, or null when `lateChangedPaths` is null.
- The result is advisory evidence with `advisory: true`. It is `testRun` in the
  reviewer prompt, the headless result prompt, the dispatch envelope, and `lastResult` in the state file. Its fields are `command`,
  `status`, `exitCode`, `timedOut`, `durationMs`, `summary`, `outputBytes`,
  `truncated`, `tail`, `workTreeChanged`, `changedPaths`, `changedCount`, and
  `advisory`. A passing run omits `tail`, and every other run keeps the full tail. Once the reviewer baseline is taken, it also holds `lateChangedPaths` and
  `lateChangedCount`. `status`
  is `pass`, `fail`, `timed-out`, `slot-timeout`, `error`, or `canceled`, and
  `exitCode` is `null` for `timed-out`, `slot-timeout`, and `error`.
  - A reviewer turn that ends
    in an error still carries it, in the envelope and `lastResult`. Compare it with the
    reviewer `Checks` line and act on a disagreement. A turn with no command
    carries no `testRun`.
- Every worker and reviewer turn states the test-run rule: run a
  targeted test file through the test slot wrapper with `--if-held`, and run a full
  suite only through the plain wrapper, or rely on the required CI checks.
  - Exit code 75 from the wrapper means that the suite did not run, which a child
    reports as unresolved. The rule also bars a CPU or memory load generator, a busy
    loop, and a detached or background process that can outlive the turn. The
    required CI checks are the evidence under load.
  - The rule also runs one test command at a time. It starts no concurrent copy of
    a test run and no test run in the background, also when it ends inside the same
    command. A single-test run is a targeted run and takes the `--if-held` wrapper
    form.
- A reviewer in a sandboxed mode sees the result of the whole command only. It
  cannot run a targeted test, unless the run set `--reviewer-sandbox
  workspace-write` or runs with no sandbox ([Codex reviewer sandbox mode](reviewer-sandbox.md)).

## Test evidence when the reviewer cannot run tests

A Codex reviewer in the `read-only` mode cannot run the test suite on Windows or on
macOS. A reviewer with no sandbox is not limited this way, and the
`workspace-write` mode may be limited on the unelevated Windows sandbox.

When a reviewer `Checks` line shows that tests did not run, for any reason, the
reviewer accept is not test evidence. Use the required CI checks for test
evidence instead. The `--require-ci` finish gate and the [status rules](reviewer-evidence.md#the-runtime-supplies-the-required-check-status)
already govern how a run reads them. A run with `--test-cmd` also has the result
of [the section above](#the-runtime-supplies-a-test-command-result).
A worker `Checks` line that shows a passing local test run is reported evidence,
not a gate input.
