# 0211. Name the GitHub repository slug in a batch task template

## Status

accepted

## Supersedes

This ADR partially supersedes
[ADR 0165: Render the task placeholders in a per-item task text](0165-render-task-placeholders-in-a-per-item-task-text.md).
The replaced part is decision 1's list of four placeholders that a per-item task resolves. The
list now holds `{repoSlug}` too. Every other decision, consequence, and acceptance check of ADR
0165 stays in force.

This ADR partially supersedes
[ADR 0196: Allow a literal brace word in a batch task template](0196-allow-a-literal-brace-word-in-a-batch-task-template.md).
The replaced part is decision 5's count of "the four placeholders" that a single-brace name is
checked against. The known set now holds five. Every other decision, consequence, and acceptance
check of ADR 0196 stays in force.

## Date

2026-12-09

## Context

The task-template placeholder `{repo}` renders the canonical path of the main work tree named
by `--repo`. A batch started with `--repo .` therefore renders an absolute local path, which is
what `gh ... --repo` refuses. A template that edited a shared tracking issue from a local batch
passed that path to `gh`. The worker recovered only by reading the repository itself.

A bare `gh repo view` also chooses its own default remote, so in a checkout whose `origin` is the
target repository the reply can name another repository. The batch must read the `OWNER/NAME` of
the same `origin` remote that preparation reads the base branch from.

`readRepositoryIdentity` already reads the GitHub `OWNER/NAME` and default branch with one
`gh repo view --json nameWithOwner,defaultBranchRef` call for the batch delivery checks.

## Decision

1. **`{repo}` keeps its current rendering.** It renders the canonical path of the main work
   tree named by `--repo`. A relative form such as `.` renders the absolute path, and a linked
   work tree is refused before this point. Existing templates do not change behavior.
2. **`{repoSlug}` renders the GitHub `OWNER/NAME` of the origin remote.** It renders the
   `nameWithOwner` of the `origin` remote, which is the remote that preparation reads the base
   branch from. The origin URL is parsed to a `[HOST/]OWNER/NAME` selector with the existing
   `repoIdentity` parser, and only that selector is passed to `gh repo view`, so `gh` never
   chooses its own default remote. The URL userinfo, which can hold a credential, stays out of
   every `gh` argument, error, log line, and rendered task.
3. **The read is lazy and bounded.** The batch reads the repository name only when
   `--task-template` or a per-item `task` names `{repoSlug}`, and reuses
   `readRepositoryIdentity`. The `gh` read runs under the same 60-second deadline bound as the
   other batch `gh` reads, and the URL parse uses that same value. Start and resume install no
   SIGINT handler before this read, so an interrupt there uses Node's default SIGINT handling
   and writes no state. A batch with the default template reads nothing new.
4. **A failed read fails closed.** When a task text names `{repoSlug}` and the origin URL or the
   repository read fails, the start or resume exits 2 before any state write. No task renders an
   empty value, a local path, or the literal placeholder.
5. **The escape, validation, and rendering are unchanged.** `{repoSlug}` joins the known
   placeholder set, so `{{repoSlug}}` renders the literal `{repoSlug}`. The `{issue}`
   requirement and the unknown-placeholder refusal hold.
6. **The docs state every value.** `docs/reference/batch.md`, the batch-runs skill page, and the
   `batch` help text state that `{issue}` is the item number or the identity `task-<id>` for a
   free-text task, `{title}` is the loop title or the item text for a free-text task,
   `{branch}` is the loop branch, `{repo}` is the canonical main-work-tree path, and
   `{repoSlug}` is the origin remote's `OWNER/NAME`, and that a `gh ... --repo` argument needs
   `{repoSlug}`.

## Acceptance checks

1. A template with `{repoSlug}` and `--repo` given as a local path renders the GitHub
   `OWNER/NAME` of the `origin` remote.
2. A checkout whose base remote differs from the remote that `gh` would choose still renders the
   base remote's `OWNER/NAME`.
3. A template with `{repoSlug}` whose repository read fails exits 2 before any state write and
   before any task renders.
4. A stalled `{repoSlug}` read ends at the batch read bound.
5. A template with no `{repoSlug}` performs no repository read.
6. `{{repoSlug}}` renders the literal `{repoSlug}`.
7. An HTTPS origin with userinfo never puts its credential in a `gh` argument or an error text.
8. The batch reference, the skill page, and the help text state each placeholder value.

## Consequences

- A template can name the GitHub repository for a `gh` command while `{repo}` keeps the
  canonical local path.
- A batch whose template names `{repoSlug}` depends on a successful `gh repo view` of the
  `origin` remote before it starts.
- A failed read exits 2, the documented code for a refusal before any state write.
- A credential in an HTTPS origin's userinfo stays outside `gh` and every error, log, and task.
- An interrupt before the supervisor installs its handler ends the start or resume with no state
  write.
- A resumed batch that names `{repoSlug}` reads the repository name again at resume.

## Alternatives

1. **Make `{repo}` render `OWNER/NAME`.** Rejected. Existing templates would change behavior,
   and a template that needs the local path would lose it.
2. **Read the slug eagerly for every batch.** Rejected. The default template needs no slug, so an
   eager read would add a `gh` call and a failure mode to every batch.
3. **Render a local path or an empty value when the read fails.** Rejected. A `gh --repo`
   command would then edit the wrong repository or fail late in the worker.
4. **Let `gh repo view` choose the remote.** Rejected. A checkout can set a different default
   remote, so the slug could name a repository other than the one that holds the base branch.
5. **Pass the raw origin URL to `gh`.** Rejected. An HTTPS origin can hold a credential in its
   userinfo, which the argument, the malformed-JSON message, and child-process diagnostics would
   carry.
6. **Exit 1 for a failed read.** Rejected. The batch help and reference page assign exit 2 to a
   refusal before any state write, and the read runs before the batch writes state.

## Authors

Andro Marces

## Links

- [Issue #2193: Name what the {repo} task-template placeholder renders, and offer the GitHub OWNER/NAME](https://github.com/andromarces/agent-loops/issues/2193)
- [PR #2203: Add the GitHub repository slug task-template placeholder](https://github.com/andromarces/agent-loops/pull/2203)
- [ADR 0165: Render the task placeholders in a per-item task text](0165-render-task-placeholders-in-a-per-item-task-text.md)
- [ADR 0196: Allow a literal brace word in a batch task template](0196-allow-a-literal-brace-word-in-a-batch-task-template.md)
- Implementation: `src/batch/args.mjs`, `src/batch/worker.mjs`, `src/batch/cli.mjs`
- [ADR Index](README.md)
