import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { removePath, trackedTempDir } from "../fs-helpers.mjs";
import { bodyLockFile } from "../../src/lib/body-lock.mjs";
import { parseBodyLockArgs, runBodyLock } from "../../src/lib/body-lock-cli.mjs";

const CLI = fileURLToPath(new URL("../../src/cli.mjs", import.meta.url));
const ENV = ["AGENT_LOOP_BODY_LOCKS_ROOT", "AGENT_LOOP_BODY_LOCK_WAIT"];
const dirs = [];
let savedEnv;
beforeEach(() => {
  savedEnv = Object.fromEntries(ENV.map((name) => [name, process.env[name]]));
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  for (const dir of dirs.splice(0)) {
    await removePath(dir);
  }
});

async function setup() {
  const cwd = await trackedTempDir("body-lock-cli-", dirs);
  const root = join(cwd, "locks");
  await mkdir(root, { recursive: true });
  for (const name of ENV) delete process.env[name];
  process.env.AGENT_LOOP_BODY_LOCKS_ROOT = root;
  return { cwd, root };
}

// A body lock held by this live process, so a call cannot take it.
async function holdLiveLock(repo, number) {
  await writeFile(
    bodyLockFile(repo, number),
    JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), nonce: "live" }),
    "utf8",
  );
}

// Returns the usage error that `run` throws, so a test checks its flag and message.
function usageRefusal(run) {
  try {
    run();
  } catch (err) {
    return err;
  }
  throw new Error("expected a usage refusal");
}

// Usefulness: acceptance (#2185) — the parser names one repository and number and keeps the two
// command forms of the test-slot wrapper, so a body edit runs through the same call on either shell.
test("the parser takes one repository and number and both command forms", () => {
  expect(
    parseBodyLockArgs(["--repo", "owner/repo", "--number", "7", "--", "node", "edit.mjs"], {}),
  ).toEqual({
    repo: "owner/repo",
    number: 7,
    waitSeconds: 300,
    command: "node",
    args: ["edit.mjs"],
  });
  expect(
    parseBodyLockArgs(["--repo=owner/repo", "--number=7", "--wait=5", "--", "run"], {}),
  ).toEqual({
    repo: "owner/repo",
    number: 7,
    waitSeconds: 5,
    command: "run",
  });
});

// Usefulness: acceptance (#2185) — a missing repository or number, a non-numeric number, and a
// missing command are usage errors, so a typo never writes a body under no lock.
test("a missing or invalid repository, number, or command is a usage error", () => {
  for (const argv of [
    ["--number", "7", "--", "run"],
    ["--repo", "owner/repo", "--", "run"],
    ["--repo", "owner/repo", "--number", "seven", "--", "run"],
    ["--repo", "owner/repo", "--number", "0", "--", "run"],
    ["--repo", "owner/repo", "--number", "7"],
    ["--repo", "owner/repo", "--number", "7", "--"],
  ]) {
    expect(usageRefusal(() => parseBodyLockArgs(argv, {})).usage, argv.join(" ")).toBe(true);
  }
});

// Usefulness: acceptance (#2185) — an invalid wait environment value is refused only when no flag
// replaces it, as the test slot reads its own bound, so one bad variable never blocks a valid call.
test("a valid --wait wins over an invalid environment value", () => {
  const env = { AGENT_LOOP_BODY_LOCK_WAIT: "soon" };
  expect(
    parseBodyLockArgs(["--repo", "o/r", "--number", "7", "--wait", "5", "--", "run"], env),
  ).toMatchObject({ waitSeconds: 5 });
  expect(
    usageRefusal(() => parseBodyLockArgs(["--repo", "o/r", "--number", "7", "--", "run"], env))
      .message,
  ).toBe('AGENT_LOOP_BODY_LOCK_WAIT must be a number of seconds of 0 or more, got "soon".');
});

// Usefulness: acceptance (#2185) — at the wait bound the command does not run, the wrapper exits
// 75, and the held lock stays with its owner.
// In process: the lock holder and the mark file are the whole outcome.
test("at the wait bound the command does not run and the wrapper exits 75", async () => {
  const ctx = await setup();
  await holdLiveLock("owner/repo", 7);
  const mark = join(ctx.cwd, "mark");
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const code = await runBodyLock([
    "--repo",
    "owner/repo",
    "--number",
    "7",
    "--wait",
    "0.05",
    "--",
    process.execPath,
    "-e",
    "require('fs').writeFileSync(process.argv[1], 'x')",
    mark,
  ]);
  expect(code).toBe(75);
  expect(errors.mock.calls.flat().join("\n")).toMatch(/no body lock/i);
  expect(existsSync(mark)).toBe(false);
  expect(JSON.parse(await readFile(bodyLockFile("owner/repo", 7), "utf8")).nonce).toBe("live");
}, 30_000);

// Usefulness: acceptance (#2185) — the entry point holds the lock, runs the command, returns the
// command's code, and releases the lock, so a caller reads the edit result through the wrapper.
// Process: only a separate CLI process reports the exit code to its caller.
test("the CLI runs the command under the lock and exits with its code", async () => {
  const ctx = await setup();
  await writeFile(join(ctx.cwd, "exit7.mjs"), "process.exit(7);\n", "utf8");
  const child = spawn(
    process.execPath,
    [
      CLI,
      "body-lock",
      "--repo",
      "owner/repo",
      "--number",
      "7",
      "--wait",
      "10",
      "--",
      process.execPath,
      "exit7.mjs",
    ],
    { cwd: ctx.cwd, env: { ...process.env }, stdio: ["ignore", "pipe", "pipe"] },
  );
  child.stdout.resume();
  child.stderr.resume();
  const code = await new Promise((resolve) => child.on("close", resolve));
  expect(code).toBe(7);
  expect(existsSync(bodyLockFile("owner/repo", 7))).toBe(false);
}, 30_000);
