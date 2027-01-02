# A pull request from a fork

Part of the [orchestrator instructions](../orchestrator-instructions.md). Read this on a fork pull request.

Find the remote that names the head repository: list `git remote`, then read `git remote get-url --push --all <name>` for each name. The fork remote is the one whose push URLs all name the head repository. When no remote names it, the worker makes no push and reports the missing remote.

Add the fork remote only when it is absent. Then fetch the head branch from a remote whose fetch URL is the fork:

```bash
git remote add <remote> <fork url>
git fetch <remote> <head branch>
git worktree add --no-track -B <head branch> <work tree> <remote>/<head branch>
```

Before `-B`, run the ahead-or-diverged check that [Work tree setup details](work-tree-setup.md) states, and follow it.

Before the first dispatch, check `gh pr view <pr> --json maintainerCanModify --jq .maintainerCanModify`. When it is false, stop and report to the user, and make no push.

Init the run with `--pr <n>`: `workTree.pr` is absent for a fork pull request. `wait-checks` and `finish --require-ci` use that number.

A CI run of a new head can wait for maintainer approval before it reports checks. The parent never approves a run; the maintainer approves it in GitHub, and the parent reports the wait.
