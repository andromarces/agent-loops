import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, expect, test } from "vite-plus/test";
import { removePath, trackedTempDir } from "../fs-helpers.mjs";

const HOOKS = fileURLToPath(new URL("../../.vite-hooks", import.meta.url)).replaceAll("\\", "/");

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
