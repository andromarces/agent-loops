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

The task-template placeholder `{repo}` renders the `--repo` value as given. A batch started with
`--repo "$PWD"` therefore renders a local path, which is what `gh ... --repo` refuses. A template
that edited a shared tracking issue from a local batch passed the local path to `gh`. The worker
recovered only by reading the repository itself.

`readRepositoryIdentity` already reads the GitHub `OWNER/NAME` and default branch with one
`gh repo view --json nameWithOwner,defaultBranchRef` call for the batch delivery checks.

## Decision

1. **`{repo}` keeps its value.** It renders the `--repo` value as given, which can be a local
   path. Existing templates do not change behavior.
2. **`{repoSlug}` renders the GitHub `OWNER/NAME`.** It renders the `nameWithOwner` of the
   repository that the batch targets, so a template can pass it to `gh ... --repo`.
3. **The read is lazy.** The batch reads the repository name only when `--task-template` or a
   per-item `task` names `{repoSlug}`, and reuses `readRepositoryIdentity`. A batch with the
   default template reads nothing new.
4. **A failed read fails closed.** When a task text names `{repoSlug}` and the read fails, the
   start or resume stops before any state write. No task renders an empty value, a local path, or
   the literal placeholder.
5. **The escape, validation, and rendering are unchanged.** `{repoSlug}` joins the known
   placeholder set, so `{{repoSlug}}` renders the literal `{repoSlug}`. The `{issue}`
   requirement and the unknown-placeholder refusal hold.
6. **The docs state every value.** `docs/reference/batch.md`, the batch-runs skill page, and the
   `batch` help text state what `{issue}`, `{title}`, `{branch}`, `{repo}`, and
   `{repoSlug}` render, and that a `gh ... --repo` argument needs `{repoSlug}`.

## Acceptance checks

1. A template with `{repoSlug}` and `--repo` given as a local path renders the GitHub
   `OWNER/NAME`.
2. A template with `{repoSlug}` whose repository read fails stops before any task renders.
3. A template with no `{repoSlug}` performs no repository read.
4. `{{repoSlug}}` renders the literal `{repoSlug}`.
5. The batch reference, the skill page, and the help text state each placeholder value.

## Consequences

- A template can name the GitHub repository for a `gh` command while `{repo}` keeps the local
  path.
- A batch whose template names `{repoSlug}` depends on a successful `gh repo view` before it
  starts.
- A resumed batch that names `{repoSlug}` reads the repository name again at resume.

## Alternatives

1. **Make `{repo}` render `OWNER/NAME`.** Rejected. Existing templates would change behavior,
   and a template that needs the local path would lose it.
2. **Read the slug eagerly for every batch.** Rejected. The default template needs no slug, so an
   eager read would add a `gh` call and a failure mode to every batch.
3. **Render a local path or an empty value when the read fails.** Rejected. A `gh --repo`
   command would then edit the wrong repository or fail late in the worker.

## Authors

Andro Marces

## Links

- [Issue #2193: Name what the {repo} task-template placeholder renders, and offer the GitHub OWNER/NAME](https://github.com/andromarces/agent-loops/issues/2193)
- [PR #2203: Add the GitHub repository slug task-template placeholder](https://github.com/andromarces/agent-loops/pull/2203)
- [ADR 0165: Render the task placeholders in a per-item task text](0165-render-task-placeholders-in-a-per-item-task-text.md)
- [ADR 0196: Allow a literal brace word in a batch task template](0196-allow-a-literal-brace-word-in-a-batch-task-template.md)
- Implementation: `src/batch/args.mjs`, `src/batch/worker.mjs`, `src/batch/cli.mjs`
- [ADR Index](README.md)
