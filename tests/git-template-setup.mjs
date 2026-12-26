import { cp, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execa } from "execa";
import { removePath } from "./fs-helpers.mjs";

/** Key that carries the template path from the global setup to `inject` in each test file. */
export const TEMPLATE_KEY = "gitTemplate";

/** Key that carries a seeded main and linked work tree pair, for a case that needs no seed. */
export const LINKED_TEMPLATE_KEY = "gitLinkedTemplate";

// The worker turn that runs a suite sets these for its child processes. Unset here first, so the
// template Git commands and every test file never write into that turn's evidence.
const TURN_ENV_VARS = [
  "AGENT_LOOP_TEST_SLOT_LOG",
  "GIT_TRACE2_EVENT",
  "GIT_TRACE2_EVENT_BRIEF",
  "GIT_TRACE2_MAX_FILES",
];

// Every repository that a test creates gets this object format, so it accepts a push from a
// template copy. The variable wins over `init.defaultObjectFormat`.
const OBJECT_FORMAT_ENV_VAR = "GIT_DEFAULT_HASH";

/**
 * Seeds the one immutable git template of the run and provides its path to every test file.
 * Also seeds one main and linked work tree pair that an unseeded `createLinkedWorkTree` copy
 * relocates by text, so no `git worktree add` runs per case.
 * The teardown removes both on every run outcome, a failed seed included.
 */
export default async function setup(project) {
  const saved = Object.fromEntries(
    [...TURN_ENV_VARS, OBJECT_FORMAT_ENV_VAR].map((name) => [name, process.env[name]]),
  );
  const restore = () => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
  let dir;
  let pair;
  try {
    dir = await mkdtemp(join(tmpdir(), "runtime-test-template-"));
    // Cleared only after the first directory exists, and before any Git process runs.
    for (const name of TURN_ENV_VARS) delete process.env[name];
    process.env[OBJECT_FORMAT_ENV_VAR] = "sha1";
    // The batch helper reads and writes loose refs. The variable wins over `init.defaultRefFormat`.
    // The options win over `init.defaultBranch` and `init.defaultObjectFormat`.
    await execa("git", ["init", "--initial-branch=main", "--object-format=sha1"], {
      cwd: dir,
      env: { GIT_DEFAULT_REF_FORMAT: "files" },
    });
    // A commit must not start automatic maintenance, because its lock file can vanish
    // during the recursive copy of the template (issue #1458).
    await execa("git", ["config", "maintenance.auto", "false"], { cwd: dir });
    await execa("git", ["config", "gc.auto", "0"], { cwd: dir });
    await execa("git", ["config", "user.name", "Tester"], { cwd: dir });
    await execa("git", ["config", "user.email", "test@example.com"], { cwd: dir });
    await writeFile(join(dir, "init.txt"), "hello\n");
    await execa("git", ["add", "init.txt"], { cwd: dir });
    await execa("git", ["commit", "-m", "init"], { cwd: dir });
    project.provide(TEMPLATE_KEY, dir);

    pair = await mkdtemp(join(tmpdir(), "runtime-test-linked-template-"));
    const main = join(pair, "main");
    const linked = join(pair, "linked");
    await cp(dir, main, { recursive: true });
    await execa("git", ["worktree", "add", linked, "-b", "run"], { cwd: main });
    project.provide(LINKED_TEMPLATE_KEY, { main, linked });
  } catch (error) {
    restore();
    if (dir !== undefined) await removePath(dir);
    if (pair) await removePath(pair);
    throw error;
  }
  return async () => {
    restore();
    await removePath(dir);
    await removePath(pair);
  };
}
