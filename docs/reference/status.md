# Status

`agent-loop status [--json]` shows every batch and every interactive `role` run in the runs
root, for all repositories. It changes nothing, answers no decision, and reads nothing from
GitHub. The state comes from the runs root only. The repository name also reads the Git
pointer files of the stored work tree, so an entry names the folder of the main work tree.
When that directory is gone, the entry shows the folder name of the stored path. The base
advance of a pull request is in [`batch status --batch <id>`](batch.md).

## Terminal view

The first list has one headline and one line per batch or role run. It shows the entries
that need the owner first, then the running ones, the waiting and paused batches, and the
others, newest first in each group. A batch is as new as its `createdAt`. A role run stores
no start time, so it is as new as `lastDispatch.at`, the time of its latest dispatch. A
repository name is cut only when its line does not fit the terminal, and the task title of a
role run is cut before it. When a list line, loop line, or detail header might not fit up to
its state word, the word comes directly after the symbol, or after the kind on a list line,
and the cut takes the end of the names.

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
batch, the process of a `running` loop, or the dispatch of a `dispatched` role run. A
`running` loop with no recorded process is stale when its batch is stale.

An item key is a positive integer, its digit string, or a `pr-` or `task-` id. Each item key
that `items`, `issues`, or `skipped` of a batch manifest names is a loop. It is `unreadable`
when it has no record and none can be built. Any other value names no item.

| Key      | Action                                     |
| -------- | ------------------------------------------ |
| Up, Down | Select an entry, or scroll a detail screen |
| Enter    | Open the batch, loop, or role run          |
| Esc      | Go back                                    |
| `r`      | Read the store again, on every screen      |
| `q`      | Quit with exit 0                           |
| Ctrl+C   | Quit with exit 130                         |

Each screen is a snapshot, and there is no timer. `Reading...` shows while the first read
runs, and `q` and Ctrl+C work during it and during `r`. A batch screen lists its loops and
one count of the queued ones. A detail screen starts with the state symbol and shows the
state, pull request, reason, and next step. The next step of an interrupted or stale role
run names the flags of the later `agent-loop role` call with placeholders. For a pending
decision it shows the options and the recommendation. When the loop needs you, it also shows
the `agent-loop batch answer` command, plus the `batch resume` command when the batch is not
running and the recommendation is `resume`. A decision or answer that is damaged, or that
names another item, is `malformed` and offers no option and no command.

On a terminal of at least 40 columns by 10 rows, each list line, loop line, and detail
header shows its state symbol and word, a command and a next step are never cut, and the
screen never takes more rows than the terminal has. The headline of a batch screen shows the
state as an uppercase word, and an unknown stored state as stored. Names, other text, and an
unknown stored state can be cut. A detail text that is taller than the window scrolls by
rows. The view turns the automatic line wrap of the terminal off, except around a command or
a next step, and turns it on again when it ends. A batch id longer than 128 characters gets
no resume command.

## JSON output

The command prints one JSON document and exits 0 when stdin or stdout is not a terminal, the
terminal has no raw mode, `TERM` is `dumb`, or `--json` is present. The document holds two
arrays, `batches` and `roleRuns`, in the order of the list. A batch holds its `loops`, and a
loop with a pending decision holds `decision` with its `options`, `recommended` key, and,
when the loop needs you, answer `command`. A field with no value is absent. An unreadable
record is an entry or a loop with the state `unreadable`, and a damaged decision or answer
is a `decision` with the state `malformed`. A role run holds `lastDispatchAt`. An empty
store gives two empty arrays.

Any argument other than `--json`, `--help`, and `-h` exits 2.
