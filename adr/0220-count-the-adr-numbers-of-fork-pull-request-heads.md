# 0220. Count the ADR numbers of fork pull request heads

## Status

accepted

## Supersedes

This ADR partially supersedes [ADR 0217: Reserve the ADR number of each batch loop](0217-reserve-the-adr-number-of-each-batch-loop.md).
These parts are replaced:

- Decision 2's read of the highest ADR number on the base branch and on every remote-tracking
  branch of `origin`, because an open pull request head from a fork holds no origin branch.
- Acceptance check 1's statement that the next numbers sit above every number on the base and on
  every remote-tracking branch of `origin`.
- The consequence sentence "A pull request head in a fork is not counted."

Decision 1's ADR-only scope, decision 2's fetch, storage, and failure rules, decisions 3 to 7,
and acceptance checks 2 to 10 stay in force. ADR 0294 later replaces decision 2's assignment
ordering rule.

## Date

2026-12-09

## Context

[ADR 0217](0217-reserve-the-adr-number-of-each-batch-loop.md) reserves one ADR number per batch
loop. It reads the base branch and every remote-tracking branch of `origin`. A pull request whose
head is in a fork has no branch on `origin`, so an ADR number on that head is not counted and a
sibling loop can take it.

The "Sequential identifiers" rule in `docs/orchestrator/shared-tracking-artifacts.md` asks a run
to count every number that the base branch, a remote branch, or an open pull request already uses.
The batch met the remote-branch part only.

ADR 0217 decision 1 keeps non-ADR sequential identifiers out of the batch reservation. Issue #2221
also asks whether the batch should reserve those identifiers. The orchestrator rule already covers
them through the per-run reservation in the task of each run, and this repository declares no
migration sequence or changelog version sequence of its own.

## Decision

1. **Read every fork pull request head.** When the base branch holds at least one ADR file, after
   the existing reservation fetch, the batch reads the complete list of open pull requests of the
   repository that `origin` names. It resolves the slug and host from the URL that
   `git remote get-url origin` prints, with `url.<base>.insteadOf` rewrites applied, through the
   shared repository-identity resolver. That is the first URL, the one `git fetch origin` reads
   when origin holds more than one. It sends every list request to that host with `--hostname`.
   It does not use an unpinned `gh repo view`, which follows `gh repo set-default` and can name
   another repository. The read takes two complete passes: the pager pages, a
   following page that proves a short page was last, and a check that every page except the last
   holds exactly the page size. Both passes must give the same set of pull request numbers with the
   same head repository identity and head SHA. The read retries a bounded three attempts and then
   refuses. A pull request whose `head.repo.full_name` differs from its `base.repo.full_name` is a
   fork pull request; a null `head.repo`, such as a deleted fork, counts as a fork.
2. **Fetch a fork head into a temporary ref.** Each fork head is fetched through
   `refs/pull/<n>/head` on `origin` into one temporary ref. The fetch uses the same safety flags as
   the reservation fetch: `--no-tags`, `--refmap=`, `--no-recurse-submodules`, and
   `--no-write-fetch-head`. The temporary ref name is unique to the reservation call, so two
   concurrent reservations in one repository never share it. The `adr/` tree of that ref is read
   in raw form, and the temporary ref is removed on every exit path, a failed fetch included. The
   reservation signal is checked before each fork fetch and tree read, so a cancel starts no new
   fetch, and the cleanup runs without that signal. A failed removal refuses the start and names
   the leftover ref, so the owner can remove it. When a cancel and a failed removal happen
   together, the start keeps exit 130 and logs one warning that names the leftover ref. No origin
   branch, remote-tracking ref, or `FETCH_HEAD` is changed.
3. **A same-repository pull request keeps the origin-branch reading.** Its head is already on an
   `origin` branch, which the existing reservation fetch reads. It gets no `refs/pull` fetch and no
   extra read.
4. **The existing switch and the empty batch stay.** On a base branch with no ADR file, the
   reservation makes no GitHub call and no extra fetch. For a batch with no reservable item, the
   reservation reads nothing, as on main.
5. **A failed or incomplete read refuses the start.** A failed or incomplete open pull request
   list, a list that never gives two equal passes, a short page before the last page, an unreadable
   repository location, an entry without a readable number, head/base repository identity, or head
   SHA, and a failed fork-head fetch, tree read, or temporary-ref removal each throw the same usage
   error as the existing reservation failures. The start exits 2 before any state write. The
   message names the failed read, or the leftover ref for a failed removal, and holds no raw Git or
   `gh` stderr, no absolute path, and no URL credential.
6. **A cancel stays a cancel.** The run signal is checked before every list pass, fork fetch, and
   tree read. A canceled or aborted read keeps its cancel class instead of becoming a usage error,
   and the cleanup still runs. A SIGINT during the reservation then ends `batch start` with exit
   130 before any state write, as ADR 0106 and `docs/reference/batch.md` state, rather than
   reporting a refused setting. A cancel with a failed removal keeps exit 130 and logs one warning
   that names the leftover ref.
7. **The batch reserves ADR numbers only.** No non-ADR sequential identifier is reserved.
   `docs/orchestrator/shared-tracking-artifacts.md` covers migration numbers, changelog release
   versions, and any other sequential identifier through the orchestrator's per-run reservation,
   and this repository declares none. ADR 0217 decision 1 stays in force.

## Acceptance checks

1. An ADR number that only a fork pull request head holds is counted, and the next loop does not
   reserve it again.
2. A failed or incomplete open pull request list exits 2 before any state write.
3. A list that never gives two equal passes, and a short page followed by another page, each exit
   2 before any state write.
4. A failed fork-head fetch, tree read, or temporary-ref removal exits 2 before any state write,
   and the removal message names the leftover ref.
5. A same-repository pull request keeps the result of its origin branch and gets no `refs/pull`
   fetch.
6. No temporary ref remains after a successful fork read and after a failed fork read, and a
   concurrent reservation reads the same fork head without sharing a ref name.
7. On a base branch with no ADR file, the reservation makes no GitHub call.
8. The list read resolves the origin URL that `git remote get-url origin` prints, with
   `insteadOf` rewrites applied, never uses `gh repo view`, and sends every call to that URL's
   host. An origin with two URLs never lists the repository that the fetch does not read, and a
   rewrite to another repository lists the rewritten repository.
9. Two issue or task items in a work mode receive distinct numbers, as ADR 0217 requires.
10. A canceled list read and a canceled fork-head read keep the cancel, and `batch start` exits 130
    with no state write. A cancel during the first fork fetch starts no second fork fetch.
11. A cancel with a failed temporary-ref removal exits 130 and logs one warning that names the ref;
    a failed removal with no cancel exits 2 and names the ref.
12. The reference page and the batch help text state the origin repository, the stable double read,
    the unique temporary ref and failed-removal refusal, the exit 130 cancel, the stored
    `adrNumber`, and the task rule line.

## Consequences

- Two loops of one batch cannot take an ADR number that an open fork pull request head holds.
- A batch start with an ADR base reads the open pull request list twice and retries up to three
  attempts, then reads the page after a short page to prove it was last. It makes one fetch per
  fork pull request head. A same-repository pull request adds no fetch.
- The list read goes to the repository that `origin` names, even when `gh repo set-default` names
  another repository.
- A pull request that closes between page reads shifts the list; the second pass catches the shift,
  and an unstable list refuses the start instead of hiding a still-open fork.
- A fork pull request with an unreadable list entry or head refuses the start instead of reserving
  a number that may collide.
- A temporary ref that cannot be removed refuses the start and names the ref, so the owner can
  remove it. A cancel that arrives with a failed removal keeps exit 130 and logs one warning that
  names the leftover ref.
- A canceled list or fork-head read ends the start with exit 130 and writes no state, and a cancel
  before a later fork head starts no further fetch.
- A repository that does not use ADR files pays no GitHub call for the reservation and no extra
  fetch.
- A migration number or a changelog version is still the orchestrator's per-run reservation, not
  the batch's. A repository that declares such a sequence keeps the orchestrator rule.

## Alternatives

1. **Read every open pull request head through `refs/pull`.** Rejected. A same-repository head is
   already on an origin branch, so the extra fetch would add a read and no number.
2. **Read the fork head from the REST API.** Rejected. The tree read applies the same raw ADR file
   pattern as every other ref, and the repository host can deny the contents endpoint.
3. **Leave a fork head uncounted.** Rejected by issue #2221. A sibling loop can then take a number
   that an open pull request already holds.
4. **Reserve the next migration number or changelog version.** Rejected. No repository file
   declares either sequence, and the orchestrator rule already reserves a per-run number in each
   task.
5. **Skip the list read when no fork exists.** Rejected. The list is the only proof that no fork
   pull request is open, and a list that cannot be proved complete is a failed read.
6. **Advances on a failed list read.** Rejected. A guessed number can collide with a fork head, and
   the batch would launch with no proof.

## Authors

Andro Marces

## Links

- [Issue #2221: Extend batch identifier reservation to fork pull request heads and non-ADR identifiers](https://github.com/andromarces/agent-loops/issues/2221)
- [PR #2225: Count ADR numbers on fork pull request heads](https://github.com/andromarces/agent-loops/pull/2225)
- [ADR 0217: Reserve the ADR number of each batch loop](0217-reserve-the-adr-number-of-each-batch-loop.md)
- [ADR 0106: Run several issue loops in one foreground batch](0106-foreground-batch-scheduling.md)
- [ADR 0121: Run issue, pull request, and free-text task items in one batch](0121-mix-issue-pull-request-and-task-items-in-one-batch.md)
- [ADR 0165: Render the task placeholders in a per-item task text](0165-render-task-placeholders-in-a-per-item-task-text.md)
- Implementation: `src/batch/adr-numbers.mjs`, `src/batch/supervisor.mjs`, `src/batch/overlap.mjs`
- Tests: `tests/batch/adr-numbers.test.mjs`
- [ADR Index](README.md)
