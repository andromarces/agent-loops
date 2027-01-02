# A pull request from a fork

Part of the [orchestrator instructions](../orchestrator-instructions.md). Read this when the run's pull request comes from a fork (`isCrossRepository` is true).

Find the remote that names the head repository: list `git remote`, then read `git remote get-url --push <name>` for each name. The remote whose URL names the head repository is the fork remote; a clone whose `origin` is the fork keeps `origin`. When no remote names it, the worker makes no push and reports the missing remote.

Add the fork remote when it is absent, then fetch the head branch from it:

```bash
git remote add fork <fork url>
git fetch fork <head branch>
git worktree add --no-track -B <head branch> <work tree> fork/<head branch>
```

Before the first dispatch, check `gh pr view <pr> --json maintainerCanModify --jq .maintainerCanModify`. When it is false, stop and report to the user, and make no push.

Init the run with `--pr <n>`: `workTree.pr` is absent for a fork pull request, so the run cannot read the PR number from the work tree. `wait-checks` and `finish --require-ci` use that number.

A CI run of a new head can wait for maintainer approval before it reports checks. The parent never approves a run; the maintainer approves it in GitHub, and the parent reports the wait.
