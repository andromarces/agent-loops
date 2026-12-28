import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vite-plus/test";
import { main } from "../../src/cli.mjs";
import { bodyLockFile } from "../../src/lib/body-lock.mjs";
import { isEntryPoint, runnableEntry } from "../../src/lib/entrypoint.mjs";
import { setLogsToStderr } from "../../src/lib/log.mjs";
import { removePath } from "../fs-helpers.mjs";

async function withArgv1(value, run) {
  const original = process.argv[1];
  process.argv[1] = value;
  try {
    return await run();
  } finally {
    process.argv[1] = original;
  }
}

// Usefulness: verifies the entry-point check resolves real paths, so a bin that
// reaches the file through a symlinked package directory (pnpm dlx, pnpm global,
// npm on POSIX) still runs main() instead of exiting with no output.
test("entry point detection follows a symlinked package directory", async () => {
  const dir = await mkdtemp(join(tmpdir(), "entrypoint-"));
  try {
    const realDir = join(dir, "real");
    await mkdir(realDir);
    const modulePath = join(realDir, "cli.mjs");
    await writeFile(modulePath, "");
    const linkedDir = join(dir, "linked");
    // A junction on Windows and a directory symlink on POSIX. Both work without
    // elevated privileges, and both defeat a plain path compare.
    await symlink(realDir, linkedDir, "junction");

    await withArgv1(join(linkedDir, "cli.mjs"), () => {
      expect(isEntryPoint(modulePath)).toBe(true);
    });
  } finally {
    await removePath(dir);
  }
});

// Usefulness: verifies a different process entry point is not mistaken for this
// module, so importing the module never runs the CLI.
test("entry point detection rejects a different module", async () => {
  const dir = await mkdtemp(join(tmpdir(), "entrypoint-"));
  try {
    const modulePath = join(dir, "cli.mjs");
    const otherPath = join(dir, "other.mjs");
    await writeFile(modulePath, "");
    await writeFile(otherPath, "");

    await withArgv1(otherPath, () => {
      expect(isEntryPoint(modulePath)).toBe(false);
    });
  } finally {
    await removePath(dir);
  }
});

// Usefulness: verifies a missing argv[1] is not treated as the entry point, so
// an embedded import of the module stays inert.
test("entry point detection rejects a missing argv[1]", async () => {
  await withArgv1(undefined, () => {
    expect(isEntryPoint("C:/nowhere/cli.mjs")).toBe(false);
  });
});

// Usefulness: verifies #2587 that only a POSIX path with a backslash starts through its bootstrap,
// so Windows and every other root keep the spawn arguments.
test("a runnable entry is the bootstrap only for a POSIX path with a backslash", () => {
  expect(runnableEntry("/opt/a\\b/src/cli.mjs", "linux")).toBe("/opt/a\\b/src/cli.bootstrap.cjs");
  expect(runnableEntry("/opt/a\\b/src/cli.mjs", "darwin")).toBe("/opt/a\\b/src/cli.bootstrap.cjs");
  expect(runnableEntry("/opt/ab/src/cli.mjs", "linux")).toBe("/opt/ab/src/cli.mjs");
  expect(runnableEntry("C:\\a\\src\\cli.mjs", "win32")).toBe("C:\\a\\src\\cli.mjs");
});

// Usefulness: acceptance #2723 — an in-process main() caller continues after a body-lock signal exit.
test("main returns to its caller after a canceled body-lock wait", async () => {
  const dir = await mkdtemp(join(tmpdir(), "entrypoint-body-lock-"));
  const root = join(dir, "locks");
  await mkdir(root, { recursive: true });
  const savedRoot = process.env.AGENT_LOOP_BODY_LOCKS_ROOT;
  const savedExitCode = process.exitCode;
  const exitSpy = vi.spyOn(process, "exit").mockImplementation(() => {
    throw new Error("process.exit called");
  });
  let emitted = false;
  const errors = [];
  vi.spyOn(console, "error").mockImplementation((...args) => {
    const line = args.join(" ");
    errors.push(line);
    if (!emitted && /waiting for the body lock/i.test(line)) {
      emitted = true;
      process.emit("SIGINT", "SIGINT");
    }
  });
  try {
    process.env.AGENT_LOOP_BODY_LOCKS_ROOT = root;
    await writeFile(
      bodyLockFile("owner/repo", 7),
      JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), nonce: "live" }),
      "utf8",
    );
    await main([
      "body-lock",
      "--repo",
      "owner/repo",
      "--number",
      "7",
      "--wait",
      "30",
      "--append",
      "line",
    ]);
    expect(emitted).toBe(true);
    expect(exitSpy).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(130);
  } finally {
    exitSpy.mockRestore();
    vi.restoreAllMocks();
    setLogsToStderr(false);
    if (savedRoot === undefined) delete process.env.AGENT_LOOP_BODY_LOCKS_ROOT;
    else process.env.AGENT_LOOP_BODY_LOCKS_ROOT = savedRoot;
    process.exitCode = savedExitCode;
    await removePath(dir);
  }
});
