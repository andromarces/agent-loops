# 0360. Add a read-only status command for batches and role runs

## Status

accepted

## Date

2026-12-27

## Context

`agent-loop batch status` prints only JSON, and no command lists the interactive `role` runs. A person cannot see at a glance what runs, what is done, and what needs action ([issue #2647](https://github.com/andromarces/agent-loops/issues/2647)). The runs root already holds every batch store and role state.

## Decision

1. **A separate command.** `agent-loop status` lists every batch and role run of the runs root. The state comes from the runs root only. The repository name also reads the Git pointer files of the stored work tree, and when that directory is gone the entry shows the folder name of the stored path. The command takes no lock, creates no directory, writes nothing, and reads nothing from GitHub. The output of `batch status` does not depend on it. The per-loop view of `batch status` is one function that both commands call.
2. **The terminal selects the form.** The command shows an interactive view when stdin and stdout are terminals with raw mode, `TERM` is not `dumb`, and `--json` is absent. Every other case prints one JSON document with the batches and the role runs, and waits for no key.
3. **Needs the owner.** An entry needs the owner when a batch is interrupted or holds a `needs-owner` or stale loop, or a role run is interrupted or stale. A stale batch and an unreadable entry are in the same group.
4. **Stale.** Stale means that the recorded owner process is gone: no live supervisor lease for a batch whose stored status is `running`, the loop rule of `batch status`, and no live owner of `state.lock` for a `dispatched` role run. A `running` loop with no pid in a stale batch is stale too, because the supervisor was its only owner. A record that reads as stale is read and probed once more, so an end or a new owner between the two reads does not show as stale.
5. **A snapshot with no timer.** Each screen shows the last read. `r` reads the whole store again. The terminal is in raw mode from before the first read. A session that ends during a read ends the process.
6. **One unreadable record hides nothing.** An unreadable manifest, loop, or role state shows as `unreadable`, a damaged decision or answer, or a decision of another item, shows as `malformed`, and the other entries still show. Each item key (a positive integer, its digit string, or a `pr-` or `task-` id) that `items`, `issues`, or `skipped` of a manifest names stays visible, and any other value names no item.
7. **Newest first.** A batch is as new as `createdAt`. A role run is as new as `lastDispatch.at`, the time of its latest dispatch. No start time is stored.
8. **Terminal bound.** On a terminal of at least 40 columns by 10 rows, each list line, loop line, and detail header shows its state symbol and word, a command and a next step are never cut, and the screen never takes more rows than the terminal has. The headline of a batch screen shows the state as an uppercase word, as the example of issue #2647 does, and an unknown stored state as stored. Names, other text, and an unknown stored state can be cut. Automatic wrap is off except around a command or a next step, and row counts use no width table. A smaller terminal only does not throw and is restored.
9. **Leave the screen before raw mode ends.** Every way out of the session writes the sequence that leaves the alternate screen, and ends raw mode after that write. In the other order, the Windows console host crashed and took the shell with it (see the live check).

## Live check on Windows (2026-12-27)

Windows 11 10.0.26320, in-box console host, Node v27.0.0-alpha.0.5.0, `cmd.exe` in a hidden console window of its own. A helper process sent the keys as console input records and read the console mode and the screen text. This is not Windows Terminal, and no person typed.

- **Defect found.** With raw mode ended before the leave, `q` and Ctrl+C crashed `conhost.exe` with `c0000005` in 18 of 18 runs, and the shell ended. With one change at a time in 3 runs each, the crash stayed without the line-wrap, cursor, or clear sequences and without the pause of the input. It did not occur without the alternate screen, with raw mode left on, or with 800 ms between the end of raw mode and the leave. `less` survived 3 of 3 runs with the same key input.
- **With decision 9.** 12 of 12 runs kept the shell, six with `q` and six with Ctrl+C.
- **Full sequence.** The list, a batch, a loop, a role run, `r`, and a resize from 100x30 to 57x19 each drew the expected screen. `q` gave exit 0 and Ctrl+C gave exit 130. After each, the input and output modes were equal to the modes before the start, with echo, line input, and wrap on, and the earlier screen text was back. The probe read the cursor as visible also while the view was open, so it does not prove the cursor part.

## Live check on macOS (2026-12-28)

macOS 27.4 (build `26D5036l`), Node `v27.0.0-alpha.0.5.0`, Terminal 2.15, product commit `3cffeff6974ff241a7c04d751a40bd4ec9f01943`. The check stopped before the view opened, because the session could not send keys. `AXIsProcessTrusted()` and `CGPreflightPostEventAccess()` both returned false. Terminal was not running, so the prompt-free Automation query returned -600. The check opened no window, sent no key, and changed no setting. Exit codes 0 and 130, and the restore of echo, cursor, and earlier screen, were not observed.

## Live check on macOS (2026-12-29)

A GitHub Actions `macos-latest` runner gave this result, not a personal Mac. It had macOS 26.7.3 (build `25G342`, arm64), Node `v26.15.1`, Terminal 2.15, and product commit `04ae4aea270b94232a0e93efa326ce5b51239ddb`. System Events sent the keys and resized the window, and no person typed. The probe read the Terminal accessibility text, took screenshots, and ran `stty` on the window tty. Run 52437876249 also read the visible rows from the accessibility visible range.

Runs [52431612644](https://github.com/andromarces/agent-loops/actions/runs/52431612644) and [52432309016](https://github.com/andromarces/agent-loops/actions/runs/52432309016) each had a `q` job and a Ctrl+C job, and they checked the screens. Run [52437876249](https://github.com/andromarces/agent-loops/actions/runs/52437876249) had a `q` job, a Ctrl+C job, and a plain-program job, and it compared the shell. All seven jobs concluded success.

The writers of `tests/status/fixtures.mjs` made one batch with a `needs-owner` loop and one role run. No agent turn was needed, so no agent CLI ran. The shell was an interactive `bash`.

In run 52437876249, one case script gave each job the same window, shell, and typed commands. Each start state had a 138x41 window, ten filler lines, a marker line on row 11, and the prompt on row 16. Only the program differed, and the start text was equal in all jobs. The plain program used no `agent-loops` code. It used the alternate screen, hid the cursor, drew six rows, redrew on a resize, and waited for a key. It ran in two fresh windows.

- **Screens.** The list, the batch, the loop, and the role run each opened. Esc went back from the loop to the batch, then to the list.
- **`r`.** The role state changed on disk. The role screen kept the old task text for 5 seconds with no key, and `r` showed the new text.
- **Resize.** The tty went from 138x41 to 80x25. The view redrew the held snapshot at the new width with no key.
- **Exit codes.** `q` gave 0 and Ctrl+C gave 130.
- **Echo.** In run 52437876249, characters typed into a `read` command showed before Enter, both before and after each program. At 138x41 after each exit, the `stty -g` and `stty -a` values equaled the values before the program.
- **Cursor.** Screenshots showed a block cursor before the view, none in the list and resized role screens, and one after the exit.
- **Earlier screen.** After each exit, the Terminal text held the earlier marker line and no view text. With no resize, the marker line stayed on visible row 11 in all jobs of run 52437876249. The prompt moved from row 16 to row 17, below the typed command.
- **Earlier screen after the resize.** After the exit at 80x25, the earlier lines were in the scrollback and not on the visible rows. The prompt was on visible row 1. The `q` job, the Ctrl+C job, and both plain windows had equal full text and visible rows. So Terminal does this without `agent-loop`.
- **Resize back (observation).** A resize back to 138x41 showed the marker line on row 11 and the prompt on row 17, in all jobs.

Controls:

- `\033[?25l` left no cursor block in the screenshot, and `\033[?25h` brought one back.
- With `stty -echo`, the `stty -g` value differed and typed characters did not show before Enter.
- A clear of the screen and the scrollback removed the marker line from the Terminal text.

Limits:

- Terminal 2.15 gave no reply to a DECRQM query of mode 25, so the cursor result comes only from screenshots.
- The `stty` result covers the view and the exit of the Node process together.
- A resize by hand, other shells, other macOS versions, and iTerm2 were not checked.

## Consequences

- A screen can be old. The owner presses `r`.
- A read costs one process-identity query for each live owner that a running state names.
- The base advance of a pull request ([ADR 0195](0195-report-a-base-branch-advance-that-overlaps-a-loop-pull-request.md)) is not shown. `batch status --batch <id>` reports it.
- Single headless runs have no central record, so they are not listed.

## Alternatives

1. **A terminal form of `batch status`.** Rejected. It changes the output of a command that scripts read, and it cannot list role runs.
2. **A refresh timer.** Rejected. Each refresh repeats the process-identity queries, which start one process each on Windows.
3. **A GitHub read for pull request states.** Rejected. The view must work offline and stay fast.

## Authors

Andro Marces

## Links

- [Issue #2647](https://github.com/andromarces/agent-loops/issues/2647)
- [Issue #708](https://github.com/andromarces/agent-loops/issues/708): the macOS live check
- [Pull request #2658](https://github.com/andromarces/agent-loops/pull/2658)
- [Pull request #2659](https://github.com/andromarces/agent-loops/pull/2659): decision 9 and the live check
- [Pull request #2780](https://github.com/andromarces/agent-loops/pull/2780): the macOS live check
- [Pull request #2787](https://github.com/andromarces/agent-loops/pull/2787): the live check of 2026-12-29
- [ADR 0020](0020-remove-orphan-claim-files-with-a-writer-liveness-check.md)
- [ADR 0106](0106-foreground-batch-scheduling.md)
- [ADR 0110](0110-release-batch-slots-on-owner-decisions.md)
- [ADR 0121](0121-mix-issue-pull-request-and-task-items-in-one-batch.md)
- [ADR 0178](0178-mark-a-succeeded-loop-that-does-not-deliver-its-item.md)
- [ADR 0195](0195-report-a-base-branch-advance-that-overlaps-a-loop-pull-request.md)
- Implementation: [`src/status/`](../src/status)
- Documented in [status](../docs/reference/status.md)
- [ADR Index](README.md)
