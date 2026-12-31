import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, expect, test } from "vite-plus/test";
import config from "../../vite.config.mjs";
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
# The setup and the reset are not under test, so no hook starts for them.
quiet() { git -c core.hooksPath=no-hooks "$@"; }
commit() { git commit -q -m "$name" >/dev/null 2>&1; echo "$name: exit=$?"; }
lines() { printf '%s\\n' "$@"; }
state() { git hash-object --no-filters *.js; git ls-files -s; }
refuse() {
  before="$(state)"
  commit
  [ "$(state)" = "$before" ] && echo 'files and index: same'
}

printf '* text=auto eol=lf\\n' > .gitattributes
lines 'const a = 1;' > full.js
lines 'const b = 1;' 'const c = 1;' > part.js
git add -A && quiet commit -qm setup
echo owner >> init.txt && quiet stash push -qm owner-entry
printf '[core]\\n\\thooksPath = hooks\\n' >> .git/config

# It runs first, so that \`part.js\` is the only staged change. Its unstaged content is formatted.
name=partly-staged
lines 'const   b   =   2;' 'const c = 1;' > part.js && git add part.js
lines 'const b = 2;' 'const c = 2;' > part.js
refuse

name=syntax-error
lines 'const   a   =   2;' > full.js
lines 'const bad = ;' > bad.js
# The committed content, so that \`part.js\` has no staged change here.
lines 'const b = 1;' 'const c = 1;' > part.js
git add full.js bad.js part.js
refuse

name=unformatted
quiet reset -q --hard
lines 'const   a   =   2;' > full.js && git add full.js
refuse

name=formatted
lines 'const a = 2;' > full.js
lines 'const b = 2;' 'const c = 1;' > part.js
git add full.js part.js
lines 'const b = 2;' 'const c = 2;' > part.js
commit
git show HEAD:full.js HEAD:part.js
cat part.js

git stash list --format='stash: %gs'
echo "stash writes: $(cat "$STASH_LOG" 2>/dev/null | wc -l | tr -d ' ')"
`;

// Process: the hook runs under `git commit`, so one shell run makes every commit.
// Usefulness: the hook writes no shared stash, and three refusals change no file; no other commits.
test("the pre-commit hook writes no stash entry and three refused commits change no file", async () => {
  const root = await createTempRepo();
  dirs.push(root);
  const script = async (file, ...lines) => {
    await mkdir(dirname(join(root, file)), { recursive: true });
    await writeFile(join(root, file), ["#!/bin/sh", ...lines, ""].join("\n"), { mode: 0o755 });
  };
  await script("hooks/pre-commit", 'exec sh -e "$HOOKS/pre-commit"');
  // Shell builtins only, so a ref write starts no more process than the hook shell.
  await script(
    "hooks/reference-transaction",
    '[ "$1" = committed ] || exit 0',
    'while read -r _ _ ref; do [ "$ref" != refs/stash ] || echo "$ref" >> "$STASH_LOG"; done',
  );
  // The stand-in runs the installed `vp`, because the temporary repository has no dependencies.
  // It runs the entry script, so no package manager shell shim starts.
  await script("bin/pnpm", '[ "$1 $2" = "exec vp" ] || exit 2', "shift 2", 'exec node "$VP" "$@"');
  // The hook commands read a literal copy of the repository config, so no `vp` start loads another
  // module of the repository. The copy leaves out `test` (the shard sequencer class) and `plugins`
  // (functions that `defineConfig` adds), which neither `vp staged` nor `vp fmt` reads.
  const { test: _test, plugins: _plugins, ...sections } = config;
  const literal = JSON.stringify(sections);
  expect(JSON.parse(literal), "a repository config value that a JSON copy loses").toStrictEqual(
    sections,
  );
  await writeFile(join(root, "vite.config.mjs"), `export default ${literal};\n`);
  await writeFile(join(root, "package.json"), "{}\n");
  await writeFile(join(root, "run.sh"), STAGED_COMMITS);

  const { stdout } = await promisify(execFile)(
    "git",
    ["-c", "alias.run-commits=!sh ./run.sh", "run-commits"],
    {
      cwd: root,
      env: {
        ...process.env,
        HOOKS,
        // The staged task of the runner finds `vp` in this directory.
        VP_BIN: repoPath("node_modules/.bin"),
        VP: repoPath("node_modules/vite-plus/bin/vp"),
      },
    },
  );

  expect(stdout.trim().split(/\r?\n/)).toEqual([
    "partly-staged: exit=1",
    "files and index: same",
    "syntax-error: exit=1",
    "files and index: same",
    "unformatted: exit=1",
    "files and index: same",
    "formatted: exit=0",
    "const a = 2;",
    "const b = 2;",
    "const c = 1;",
    "const b = 2;",
    "const c = 2;",
    "stash: On main: owner-entry",
    "stash writes: 0",
  ]);
});
