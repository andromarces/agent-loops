# Maintenance

## Development

```bash
pnpm fmt         # Format files with vp fmt (Oxfmt)
pnpm fmt:check   # Check formatting
pnpm lint        # Lint files with vp lint (Oxlint) and markdownlint-cli2; a warning fails
pnpm test        # Run the test suite with vp test (Vitest)
pnpm test:duration  # Print total time and the 20 slowest files and tests
```

`pnpm test:duration` runs the suite and prints the elapsed time of the whole run, teardown included. It lists the 20 slowest test files and the 20 slowest tests with durations. A total time per operating system more than 10% over the base branch needs a PR justification. Compare only runs with the same runner class, test configuration, worker count, and sharding configuration.

The Windows and macOS CI test jobs pass `--shard=<index>/<count>`. Vitest's default split assigns files by a hash of their path, which ignores cost. `vite.config.mjs` therefore sets `sequence.sequencer` to `tests/shard-sequencer.mjs`. That sequencer groups files by estimated duration, so shard wall times stay close. `tests/shard-weights.json` holds the per-file durations from the last measurement, and a file absent from that table is estimated from its byte size.

The toolchain config lives in `vite.config.mjs`. A `vite-plus` upgrade re-pins the
`vite` and `vitest` overrides in `pnpm-workspace.yaml` to the values that `vite-plus`
depends on, then runs `pnpm install`. `tests/pnpm-workspace.overrides.test.mjs` fails when an override differs ([ADR 0022](https://github.com/andromarces/agent-loops/blob/main/adr/0022-vite-plus-toolchain-and-npm-distribution.md)).

`vite.config.mjs` sets `lint.options.denyWarnings`, so a lint warning fails `pnpm lint`, the CI lint step, and the `pre-push` hook ([ADR 0311](https://github.com/andromarces/agent-loops/blob/main/adr/0311-fail-lint-on-a-warning-in-every-entry-point.md)). A `vite-plus` upgrade that adds a default rule can therefore fail lint, and the upgrade pull request must resolve it.

`.markdownlint-cli2.mjs` holds the Markdown lint rules and asks Git for the Markdown files to lint, so every Git exclude source applies. `pnpm lint`, the CI lint step, and the `pre-push` hook read it ([ADR 0312](https://github.com/andromarces/agent-loops/blob/main/adr/0312-lint-markdown-with-markdownlint-cli2.md)). Oxfmt removes the blank line between a table and a list that follows it in the same list item, and `MD058` requires that line. Put a paragraph between them.

### From a clone (development)

Development uses pnpm and the repository Git hooks. The dev toolchain is
Vite+ (`vite-plus`), which needs the Node range in [Requirements](install.md#requirements).

The `pre-commit` hook runs `vp staged --no-stash`, which needs Node 24.11.0 or
later, and Git 2.32.0 or later. It writes no Git stash entry
([ADR 0369](https://github.com/andromarces/agent-loops/blob/main/adr/0369-run-the-pre-commit-hook-with-no-backup-stash.md)).
It checks the format of the staged files and formats none. For a refused commit,
run `pnpm exec vp fmt <file>`, stage the file, and commit again. A stopped hook
can leave unstaged edits only in `lint-staged/<id>/unstaged.patch` under the
directory that `git rev-parse --git-dir` prints. At the top of the work tree,
run `git apply -v --whitespace=nowarn --recount <patch>` to restore them.

Every script runs the project-local `vp`, so no global `vp` install is needed.
User-scope integrations
point at the package location, so a clone registers its own copy with `npm link`
before `agent-loop install`:

```bash
git clone <repository-url>
cd agent-loops
pnpm install
npm link
agent-loop install
```

`npm link` writes its bin shim to the global prefix bin directory, so that
directory must be on `PATH` for `agent-loop` to resolve. It is the
`npm prefix -g` directory on Windows and `$(npm prefix -g)/bin` on macOS and
Linux.

Entries rendered from a clone point at that clone. After the clone moves, run
`npm link --force` from the new location, then `agent-loop install` again. A
plain `npm link` fails with `EEXIST` on Windows when a shim already exists.
`--force` overwrites the shim.
`pnpm link` is not a supported path: pnpm 12 `link` has no global mode. Without a
link, call the CLI entry from the repository root:

```bash
node ./src/cli.bootstrap.cjs install --harness claude --yes
```

`pnpm agent-loop` still runs the CLI entry from the repository root. On
Linux, from a clone path that holds a backslash, the `NODE_OPTIONS` that `pnpm run`
sets makes it fail, so use the command above. The
repository Git hooks check the format of staged files on commit, and check
formatting and lint on push. A lint warning blocks the push. They need `pnpm install` to have completed, because its `prepare`
script installs the Vite+ hook dispatcher (`vp config`). The hook scripts live
in `.vite-hooks/`.

`prepare` exits 0 in CI, in production, with `VP_GIT_HOOKS=0`, and when
`vite-plus` is absent. `prepare` writes nothing to stdout. When the dispatcher
install fails, it writes one warning line to stderr and still exits 0. `prepare`
changes no `core.hooksPath` value.

A clone that still holds the Husky `core.hooksPath` (`<repo>/.husky/_`) runs no
hook: `vp config` skips the install, and no warning appears. Clear the local value,
then run `pnpm install` again:

```bash
git config --local --unset core.hooksPath
pnpm install
```

[ADR 0133](https://github.com/andromarces/agent-loops/blob/main/adr/0133-drop-the-husky-hooks-path-migration.md) is the record of that change.

## Releasing

The release workflow stages a version on a published GitHub release or a manual dispatch, authenticated by OIDC trusted publishing. No npm token is stored.

npm requires the package to exist before a trusted publisher can be configured, so the first version is published once from a checkout:

```bash
npm login
npm publish
```

Then add a trusted publisher on npmjs.com: package settings, **Trusted publishing**, **GitHub Actions**, organization or user `andromarces`, repository `agent-loops`, workflow filename `release.yml`, allowed actions `npm stage publish`.

For later releases, bump the version, then publish a GitHub release with tag `v<version>`. The tag must match the `package.json` version. The workflow runs `npm stage publish` and prints a stage id. Review and approve the staged version with 2FA:

```bash
npm stage list
npm stage view <stage-id>
npm stage approve <stage-id>
```

A manual dispatch must run on the release tag, for example `gh workflow run release.yml --ref v<version>`. A dispatch on a branch is rejected, because npm records provenance from the run ref, not the checked-out commit.

The version goes live only after approval. Staged publishing needs npm 11.15.0 or later and 2FA on the account.

## Manual smoke test

Run against real CLI agents in a temporary Git repository.

Bash:

```bash
mkdir /tmp/smoke-repo && cd /tmp/smoke-repo &&
git init &&
git -c user.name=smoke -c user.email=smoke@example.invalid commit --allow-empty -m "init" &&
agent-loop \
  --orchestrator codex \
  --worker claude \
  --reviewer agy \
  --max-steps 4 \
  --timeout 600 \
  --transcript ./run.json \
  --task "Add a README line that names the project."
```

PowerShell:

```powershell
& {
  $ErrorActionPreference = "Stop"
  $smokeRepo = Join-Path $env:TEMP "smoke-repo"
  New-Item -ItemType Directory $smokeRepo | Out-Null
  Set-Location $smokeRepo
  git init
  if ($LASTEXITCODE -ne 0) { throw "git init failed" }
  git -c user.name=smoke -c user.email=smoke@example.invalid commit --allow-empty -m "init"
  if ($LASTEXITCODE -ne 0) { throw "git commit failed" }
  agent-loop `
    --orchestrator codex `
    --worker claude `
    --reviewer agy `
    --max-steps 4 `
    --timeout 600 `
    --transcript ./run.json `
    --task "Add a README line that names the project."
}
```

Both blocks stop at the first failed step, so `agent-loop` never runs in an unintended directory. An existing `smoke-repo` directory is a failure: remove it before a rerun. In PowerShell, a backtick must be the last character on its line, with no trailing space.
