import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, expect, test } from "vite-plus/test";
import { removePath, trackedTempDir } from "../fs-helpers.mjs";
import { createTempRepo } from "../git-helpers.mjs";

const repoPath = (path) => fileURLToPath(new URL(`../../${path}`, import.meta.url));
const HOOKS = repoPath(".vite-hooks").replaceAll("\\", "/");

const dirs = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await removePath(dir);
});

// Each case: the shell lines that set the caller environment, and what `pnpm` receives.
const cases = [
  ["OS=Windows_NT", "NoDefaultCurrentDirectoryInExePath=1"],
  [
    "OS=Windows_NT; export NoDefaultCurrentDirectoryInExePath=caller",
    "NoDefaultCurrentDirectoryInExePath=caller",
  ],
  [
    "OS=Windows_NT; export NoDefaultCurrentDirectoryInExePath=",
    "NoDefaultCurrentDirectoryInExePath=",
  ],
  [
    "OS=Windows_NT; export NODEFAULTCURRENTDIRECTORYINEXEPATH=caller",
    "NODEFAULTCURRENTDIRECTORYINEXEPATH=caller",
  ],
  ["unset OS", "unset"],
];

// Process: a hook is a shell file, so a shell runs it. One `git` process gives the shell of Git,
// which also runs the hooks, on every platform.
// Usefulness: the hooks start programs in a process that no module protects; no other test runs them.
test("each Git hook protects the program lookup on Windows only and keeps a caller value", async () => {
  const root = await trackedTempDir("git-hooks-", dirs);
  await mkdir(join(root, "bin"));
  // The stand-in prints the lookup variable that it receives, in every spelling.
  await writeFile(
    join(root, "bin", "pnpm"),
    "#!/bin/sh\nenv | grep -i '^NoDefaultCurrentDirectoryInExePath=' || echo unset\n",
    { mode: 0o755 },
  );
  const runs = ["pre-commit", "pre-push"].flatMap((name) =>
    cases.map(([setup]) => `echo "== ${name}"\n(set -e; ${setup}; . "$HOOKS/${name}")\n`),
  );
  await writeFile(join(root, "run.sh"), `PATH="$(pwd)/bin:$PATH"\n${runs.join("")}`);
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !/^(NoDefaultCurrentDirectoryInExePath|AGENT_LOOP_SET_NO_CWD)$/i.test(name),
    ),
  );
  // The checkout path reaches the shell as a value, never as source text.
  env.HOOKS = HOOKS;

  const { stdout } = await promisify(execFile)(
    "git",
    ["-c", "alias.run-hooks=!sh ./run.sh", "run-hooks"],
    { cwd: root, env },
  );

  // A hook calls `pnpm` more than once, and every call receives the same environment.
  const received = stdout
    .split("== ")
    .slice(1)
    .map((block) => {
      const [name, ...lines] = block.trim().split(/\r?\n/);
      return [name, [...new Set(lines)]];
    });
  expect(received).toEqual(
    ["pre-commit", "pre-push"].flatMap((name) => cases.map(([, value]) => [name, [value]])),
  );
});

// Commits four staged shapes through the real `pre-commit` file. `reference-transaction` records
// each write of `refs/stash`, so one commit shows a stash write without a parallel commit.
const STAGED_COMMITS = `
PATH="$(pwd)/bin:$(cd "$VP_BIN" && pwd):$PATH"
export STASH_LOG="$(pwd)/.git/stash-writes"
commit() { git commit -q "$@" >/dev/null 2>&1; echo "$name: exit=$?"; }
lines() { printf '%s\\n' "$@"; }

git config core.hooksPath no-hooks
printf '* text=auto eol=lf\\n' > .gitattributes
lines 'const a = 1;' 'const b = 2;' > part.js
lines 'const m = 1;' > old.js
git add -A && git commit -qm setup
echo owner >> init.txt && git stash push -qm owner-entry
git config core.hooksPath hooks

name=full
git mv old.js renamed.js
lines 'const   a   =   1;' > 'a b.js' && git add 'a b.js'
commit -m "$name"
git show 'HEAD:a b.js'

name=refused
lines 'const   a   =   10;' 'const b = 2;' > part.js && git add part.js
lines 'const   a   =   10;' 'const b = 20;' > part.js
cp part.js .git/before && staged="$(git rev-parse :part.js)"
commit -m "$name"
cmp -s part.js .git/before && echo 'work tree: same'
[ "$(git rev-parse :part.js)" = "$staged" ] && echo 'index: same'
echo "unmerged: $(git ls-files -u)"

name=partial
git reset -q --hard
lines 'const a = 10;' 'const b = 2;' > part.js && git add part.js
lines 'const a = 10;' 'const b = 20;' > part.js
commit -m "$name"
git show HEAD:part.js
cat part.js

name=all
git reset -q --hard
lines 'const c = 1;' > part.js && git add part.js
lines 'const   c   =   2;' > part.js
commit -a -m "$name"
git show HEAD:part.js

git stash list --format='stash: %gs'
echo "stash writes: $(cat "$STASH_LOG" 2>/dev/null | wc -l | tr -d ' ')"
`;

// Process: the hook runs under `git commit`, so one shell run makes every commit.
// Usefulness: parallel loop commits share one stash, and a commit must take no unstaged change.
test("the pre-commit hook writes no stash entry and takes no unstaged change", async () => {
  const root = await createTempRepo();
  dirs.push(root);
  const script = async (file, ...lines) => {
    await mkdir(dirname(join(root, file)), { recursive: true });
    await writeFile(join(root, file), ["#!/bin/sh", ...lines, ""].join("\n"), { mode: 0o755 });
  };
  await script("hooks/pre-commit", 'exec sh -e "$HOOKS/pre-commit"');
  await script(
    "hooks/reference-transaction",
    '[ "$1" != committed ] || grep " refs/stash$" >> "$STASH_LOG" || true',
  );
  // The stand-in runs the installed `vp`, because the temporary repository has no dependencies.
  await script("bin/pnpm", '[ "$1 $2" = "exec vp" ] || exit 2', "shift 2", 'exec vp "$@"');
  const config = pathToFileURL(repoPath("vite.config.mjs")).href;
  await writeFile(join(root, "vite.config.mjs"), `export { default } from "${config}";\n`);
  await writeFile(join(root, "package.json"), "{}\n");
  await writeFile(join(root, "run.sh"), STAGED_COMMITS);

  const { stdout } = await promisify(execFile)(
    "git",
    ["-c", "alias.run-commits=!sh ./run.sh", "run-commits"],
    { cwd: root, env: { ...process.env, HOOKS, VP_BIN: repoPath("node_modules/.bin") } },
  );

  expect(stdout.trim().split(/\r?\n/)).toEqual([
    "full: exit=0",
    "const a = 1;",
    "refused: exit=1",
    "work tree: same",
    "index: same",
    "unmerged: ",
    "partial: exit=0",
    "const a = 10;",
    "const b = 2;",
    "const a = 10;",
    "const b = 20;",
    "all: exit=0",
    "const c = 2;",
    "stash: On main: owner-entry",
    "stash writes: 0",
  ]);
});
