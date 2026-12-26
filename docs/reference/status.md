# Status

`agent-loop status [--json]` shows every batch and every interactive `role` run in the runs
root, for all repositories. Each entry names the folder of its main work tree. The command
reads the local store only: it changes nothing, answers no decision, and reads nothing from
GitHub. The base advance of a pull request is in [`batch status --batch <id>`](batch.md).

## Terminal view

The first list has one headline and one line per batch or role run. It shows the entries
that need the owner first, then the running ones, the waiting and paused batches, and the
ended ones, newest first in each group.

| Symbol | State words                                               |
| ------ | --------------------------------------------------------- |
| `!`    | `needs you`, `stale`, `interrupted`, `unreadable`         |
| `>`    | `running`, `active`, `dispatched`                         |
| `~`    | `waiting`, `paused`                                       |
| `*`    | `partial`                                                 |
| `+`    | `done`, `completed`, `finished`                           |
| `x`    | `failed`, `halted`                                        |
| `-`    | `stopped`, `skipped`, `aborted`                           |
| `.`    | `queued`                                                  |
| `?`    | a stored state that the command does not know, as written |

An entry needs the owner when a batch is interrupted, stale, or holds a `needs-owner` or
stale loop, or when a role run is interrupted or stale. An unreadable entry is in the same
group. Stale means that the recorded owner process is gone: the supervisor of a `running`
batch, the process of a `running` loop, or the dispatch of a `dispatched` role run.

| Key      | Action                                     |
| -------- | ------------------------------------------ |
| Up, Down | Select an entry, or scroll a detail screen |
| Enter    | Open the batch, loop, or role run          |
| Esc      | Go back                                    |
| `r`      | Read the store again, on every screen      |
| `q`      | Quit with exit 0                           |
| Ctrl+C   | Quit with exit 130                         |

Each screen is a snapshot, and there is no timer. A batch screen lists its loops and one
count of the queued ones. A detail screen shows the state, pull request, reason, and next
step. For a pending decision it shows the options, the recommendation, and the
`agent-loop batch answer` command, plus the `batch resume` command when the batch is not
running and the recommendation is `resume`.

## JSON output

The command prints one JSON document and exits 0 when stdin or stdout is not a terminal,
the terminal has no raw mode, or `--json` is present. The document holds two arrays,
`batches` and `roleRuns`, in the order of the list. A batch holds its `loops`, and a loop
with a decision holds `decision` with its `options`, `recommended` key, and answer
`command`. A field with no value is absent. An unreadable record is an entry or a loop with
the state `unreadable`. An empty store gives two empty arrays.

Any argument other than `--json`, `--help`, and `-h` exits 2.
