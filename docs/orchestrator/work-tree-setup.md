# Work tree setup details

Part of the [orchestrator instructions](../orchestrator-instructions.md). Read this before you create the work tree, including for a repository with no remote, on an existing pull request, or with `extensions.worktreeConfig` on.

Create the work tree with no upstream:

```bash
git worktree add --no-track -b <branch> <work tree> origin/<default>
```

The worker sets the upstream to its own remote branch on the first push, with
`git push -u origin <branch>`.

With `extensions.worktreeConfig` on, `git config --worktree push.default matching`
sets the value for one work tree only. That value overrides the repository
value. The `git config push.default` read in
[Work tree ownership](../orchestrator-instructions.md#work-tree-ownership) reads the
effective value of the work tree, override included.

With `extensions.worktreeConfig` on, a new linked work tree inherits the sparse-checkout
setting of the main work tree. Before the first dispatch, run
`git sparse-checkout disable` in the run work tree, or state the exclusion in the task
text. The init envelope reports the setting as `sparseCheckout: {enabled, skipWorktree}`,
by path only, at most 20 paths. A Git read that fails or passes its 10 second bound adds
no field, and the absent field then proves nothing.

A repository with no remote has no `origin/<default>`. Use the local default
branch as the base:

```bash
git worktree add --no-track -b <branch> <work tree> <default>
```

In that repository, a worker commits in the work tree and never pushes. After `finish`, the parent
merges the branch or hands it to the user.

That run is not PR work. Finish it with a plain
`role finish` and no PR gate, after a reviewer record with verdict accept and a non-empty `checks` value on the latest changed state. Add `--require-accept` where it applies. Compare
`reviewed.head` with the `workTree.head` of the last worker envelope. Never pass
`--pr`, `--require-ci`, or `--compare-head`, never run `declare-pr`, and never set
`unresolvedCompare`: each one concerns a PR head, and this run has none.

A run on an existing pull request, such as a review or a correction of PR #N, must
run on the PR head branch. On a pull request from a fork, read
[Fork pull request](fork-pull-request.md) instead of this section. Then the worker
pushes to that branch. Create the work
tree on that branch from the remote branch:

```bash
git fetch origin <pr branch>
git worktree add --no-track -B <pr branch> <work tree> origin/<pr branch>
```

`-B` creates the branch, or moves an existing local branch of that name to
`origin/<pr branch>`. If the local branch exists, run
`git rev-list --left-right --count <pr branch>...origin/<pr branch>` first. A left
count above 0 means the local branch is ahead of or diverged from the PR head. Do not run the command:
report to the user.

A left count of 0 means the local branch equals or is behind the
PR head, and the command is safe. The command fails when another work tree has the
branch checked out. Then report to the user, and never remove that work tree.

`-B` keeps the upstream of an existing local branch. The upstream must be `origin/<pr branch>` or none, and
never the default branch. Before the first dispatch, read it with
`git -C "<work tree>" for-each-ref --format='%(upstream:short)' "refs/heads/<pr branch>"`.
If it prints another branch, such as `origin/<default>`, run
`git -C "<work tree>" branch --unset-upstream`, or set the PR branch with
`git -C "<work tree>" branch -u origin/<pr branch>`.

The upstream `origin/<pr branch>` is acceptable. The worker pushes with `git push -u origin <pr branch>`.

The work tree head must equal the PR head before the first dispatch: compare
`git -C "<work tree>" rev-parse HEAD` with
`gh pr view <pr> --json headRefOid --jq .headRefOid`. If they differ, run `git fetch origin <pr branch>` and
`git -C "<work tree>" merge --ff-only origin/<pr branch>`, then compare again. If
the heads still differ, dispatch nothing and report to the user.
