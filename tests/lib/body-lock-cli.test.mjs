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
const BODY_LOCK_MODULE = new URL("../../src/lib/body-lock.mjs", import.meta.url).href;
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

// Usefulness: acceptance (#2185) — the help states that no attempt starts at or after the bound,
// that one attempt in progress can finish past it, and that the command never runs after a timeout.
test("the body-lock help states the wait bound rule", async () => {
  const logs = [];
  vi.spyOn(console, "log").mockImplementation((line) => logs.push(String(line)));
  expect(await runBodyLock(["--help"])).toBe(0);
  const help = logs.join(" ").replace(/\s+/g, " ");
  expect(help).toMatch(/no attempt starts at or after the bound/i);
  expect(help).toMatch(/one attempt in progress can finish past it/i);
  expect(help).toMatch(/command never runs after a timeout/i);
  expect(help).not.toMatch(/longest wait/i);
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

// Usefulness: acceptance (#2194) — stdin piped to the wrapper reaches the wrapped command byte for
// byte in both command forms, so a body edit that reads `--body-file -` never writes an empty body.
// Process: the wrapper and the wrapped command are real processes, and a payload past one pipe
// buffer catches a zero-byte or partial forward.
test("piped stdin reaches the wrapped command in both command forms", async () => {
  const ctx = await setup();
  const script = join(ctx.cwd, "echo-stdin.mjs");
  await writeFile(script, "process.stdin.pipe(process.stdout);\n", "utf8");
  const payload = Buffer.from(
    Array.from({ length: 4000 }, (_, index) => `line ${index} ${"x".repeat(40)}`).join("\n") + "\n",
    "utf8",
  );
  const run = (commandArgs) =>
    new Promise((resolve, reject) => {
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
          ...commandArgs,
        ],
        { cwd: ctx.cwd, env: { ...process.env }, stdio: ["pipe", "pipe", "pipe"] },
      );
      const chunks = [];
      let stderr = "";
      child.stdout.on("data", (chunk) => chunks.push(chunk));
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
      });
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, stdout: Buffer.concat(chunks), stderr }));
      // The wrapper can end before the write finishes when it drops stdin, so the test ignores EPIPE.
      child.stdin.on("error", () => {});
      child.stdin.end(payload);
    });
  const argvRun = await run([process.execPath, script]);
  expect(argvRun.code, argvRun.stderr).toBe(0);
  expect(argvRun.stdout.equals(payload)).toBe(true);
  const shellRun = await run([`"${process.execPath}" "${script}"`]);
  expect(shellRun.code, shellRun.stderr).toBe(0);
  expect(shellRun.stdout.equals(payload)).toBe(true);
}, 60_000);

// Usefulness: acceptance (#2185) — the wrapper holds the lock while its command runs, so the
// command can read the body, edit, write, and re-read with no other loop in between.
// Process: the command is a separate process that observes the lock held by the wrapper.
test("the CLI holds the lock while its command runs", async () => {
  const ctx = await setup();
  await writeFile(
    join(ctx.cwd, "held-check.mjs"),
    `import { holdBodyLock } from ${JSON.stringify(BODY_LOCK_MODULE)};
const lock = await holdBodyLock({
  repo: "owner/repo",
  number: 7,
  waitSeconds: 0,
  signal: new AbortController().signal,
});
if (lock) {
  await lock.release();
  process.exit(8);
}
process.exit(7);
`,
    "utf8",
  );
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
      "held-check.mjs",
    ],
    { cwd: ctx.cwd, env: { ...process.env }, stdio: ["ignore", "pipe", "pipe"] },
  );
  child.stdout.resume();
  child.stderr.resume();
  const code = await new Promise((resolve) => child.on("close", resolve));
  expect(code).toBe(7);
  expect(existsSync(bodyLockFile("owner/repo", 7))).toBe(false);
}, 30_000);

// Usefulness: acceptance (#2268) — an operator must find the event log and know its format from
// the help alone, so a later clash can be traced without reading the source.
test("the body-lock help names the event log location, format, and events", async () => {
  const logs = [];
  vi.spyOn(console, "log").mockImplementation((line) => logs.push(String(line)));
  expect(await runBodyLock(["--help"])).toBe(0);
  const help = logs.join(" ").replace(/\s+/g, " ");
  expect(help).toMatch(/\.events\.log/);
  expect(help).toMatch(/one JSON line per event/i);
  for (const event of [
    "acquired",
    "releasing",
    "released",
    "release-failed",
    "release-refused",
    "stale-owner-removing",
    "wait-bound-reached",
  ]) {
    expect(help).toContain(`"${event}"`);
  }
  expect(help).toMatch(/rotates once/i);
  expect(help).toMatch(/only on a write made while the holder holds the lock/i);
  expect(help).toMatch(/no body text, no command text/i);
  expect(help).toMatch(/delay the lock by one append/i);
  expect(help).toMatch(/reason/i);
  expect(help).toMatch(/missing line is not evidence/i);
  expect(help).toMatch(/grow it past 1 MiB/i);
});
