# 0360. Add a read-only status command for batches and role runs

## Status

accepted

## Date

2026-12-27

## Context

`agent-loop batch status` prints only JSON, and no command lists the interactive `role` runs. A person cannot see at a glance what runs, what is done, and what needs action ([issue #2647](https://github.com/andromarces/agent-loops/issues/2647)). The runs root already holds every batch store and role state.

## Decision

1. **A separate command.** `agent-loop status` lists every batch and role run of the runs root. It reads the local store only, takes no lock, creates no directory, writes nothing, and reads nothing from GitHub. The output of every other command, `batch status` included, does not depend on it. The per-loop view of `batch status` is one function that both commands call.
2. **The terminal selects the form.** The command shows an interactive view when stdin and stdout are terminals with raw mode and `--json` is absent. Every other case prints one JSON document with the batches and the role runs, and waits for no key.
3. **Needs the owner.** An entry needs the owner when a batch is interrupted or holds a `needs-owner` or stale loop, or a role run is interrupted or stale. A stale batch and an unreadable entry are in the same group.
4. **Stale.** Stale means that the recorded owner process is gone: no live supervisor lease for a batch whose stored status is `running`, the loop rule of `batch status`, and no live owner of `state.lock` for a `dispatched` role run. The manifest or state is read again after the liveness read, so an end between the two reads does not show as stale.
5. **A snapshot with no timer.** Each screen shows the last read. `r` reads the whole store again.
6. **One unreadable record hides nothing.** An unreadable manifest, loop, decision, or role state shows as such, and the other entries still show.

## Consequences

- A screen can be old. The owner presses `r`.
- A read costs one process-identity query for each live owner that a running state names.
- The base advance of a pull request is not shown. `batch status --batch <id>` reports it.
- Single headless runs have no central record, so they are not listed.

## Alternatives

1. **A terminal form of `batch status`.** Rejected. It changes the output of a command that scripts read, and it cannot list role runs.
2. **A refresh timer.** Rejected. Each refresh repeats the process-identity queries, which start one process each on Windows.
3. **A GitHub read for pull request states.** Rejected. The view must work offline and stay fast.

## Authors

Andro Marces

## Links

- [Issue #2647](https://github.com/andromarces/agent-loops/issues/2647)
- [Pull request #2658](https://github.com/andromarces/agent-loops/pull/2658)
- [ADR 0106](0106-foreground-batch-scheduling.md)
- [ADR 0110](0110-release-batch-slots-on-owner-decisions.md)
- [ADR 0178](0178-mark-a-succeeded-loop-that-does-not-deliver-its-item.md)
- Implementation: [`src/status/`](../src/status)
- Documented in [status](../docs/reference/status.md)
- [ADR Index](README.md)
