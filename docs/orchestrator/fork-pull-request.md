# Fork pull request

Part of the [orchestrator instructions](../orchestrator-instructions.md). On a pull request from a
fork, use this file instead of the existing-pull-request section of
[Work tree setup](work-tree-setup.md); `<remote>` is the matched remote.

Find the fork remote or add it:

```sh
git remote
git remote get-url --push --all <remote>
git remote add <remote> <fork URL>
git fetch <remote> <pr branch>
```

Count ahead-or-diverged on a local branch:

```sh
git rev-list --left-right --count <pr branch>...<remote>/<pr branch>
```

A left count above 0 stops the run: report to the user. Create the tree:

```sh
git worktree add --no-track -B <pr branch> <work tree> <remote>/<pr branch>
git -C "<work tree>" for-each-ref --format='%(upstream:short)' "refs/heads/<pr branch>"
```

Upstream must be `<remote>/<pr branch>` or none; the HEAD must equal the PR head
before the first dispatch:

```sh
git -C "<work tree>" rev-parse HEAD
gh pr view <pr> --json headRefOid --jq .headRefOid
```

When they differ, fast-forward:

```sh
git fetch <remote> <pr branch>
git -C "<work tree>" merge --ff-only <remote>/<pr branch>
```

When they still differ, dispatch nothing and report to the user. Declare the pull request at
init with `--pr <n>`, because `workTree.pr` is absent. CI waits for maintainer approval,
which the parent never gives: it reports the wait. When `maintainerCanModify` is false,
stop and report it:

```sh
gh pr view <pr> --json maintainerCanModify
```
