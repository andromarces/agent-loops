import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { removePath, trackedTempDir } from "./fs-helpers.mjs";

const started = vi.hoisted(() => []);
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal()),
  execFileSync: (program) => {
    started.push(program);
    return "README.md\0";
  },
}));

const dirs = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) await removePath(dir);
});

// Usefulness: the lint config runs inside another program, so no environment variable protects its
// `git` start; no other test loads the config.
test("the Markdown lint config names git by its PATH file on Windows", async () => {
  // The test owns `PATH`, so the expected file does not depend on the `PATH` of the host.
  const bin = await trackedTempDir("markdownlint-git-", dirs);
  await writeFile(join(bin, "git.exe"), "");
  vi.stubEnv("PATH", bin);

  await import("../.markdownlint-cli2.mjs");

  expect(started).toEqual([process.platform === "win32" ? join(bin, "git.exe") : "git"]);
});
