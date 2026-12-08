import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, expect, test } from "vite-plus/test";
import { cwdHash, statePaths } from "../../src/lib/runstate.mjs";
import { executeRoleCommand, parseRoleArgs } from "../../src/role/index.mjs";
import { exists, removePath, symlinkOrSkip } from "../fs-helpers.mjs";
import { restoreRunsRoot } from "../env-helpers.mjs";
import { deadPid } from "../process-helpers.mjs";

const roots = [];

afterEach(async () => {
  restoreRunsRoot();
  await Promise.all(roots.splice(0).map((path) => removePath(path)));
});

/** Sets a fresh runs root and returns a --cwd path that init would have used and that need not exist. */
async function newRunsRoot() {
  const root = await mkdtemp(join(tmpdir(), "role-remove-state-"));
  roots.push(root);
  process.env.AGENT_LOOP_RUNS_ROOT = root;
  return join(root, "work-tree");
}

/** Writes one state file for `cwd` as init does and returns its paths. */
async function writeRunState(cwd, lifecycle, extra = {}) {
  const paths = statePaths({ cwd });
  await mkdir(paths.stateDir, { recursive: true });
  await writeFile(paths.stateFile, `${JSON.stringify({ cwd, lifecycle, ...extra })}\n`);
  return paths;
}

const removeState = (cwd, deps) =>
  executeRoleCommand(parseRoleArgs(["remove-state", "--cwd", cwd]), deps);

// Usefulness: the acceptance names finished, aborted, and halted as the lifecycles whose state
// directory is removed, so a regression in any one leaves a directory behind.
test("a finished, aborted, or halted run removes its state directory", async () => {
  for (const lifecycle of ["finished", "aborted", "halted"]) {
    const cwd = await newRunsRoot();
    const paths = await writeRunState(cwd, lifecycle);
    await writeFile(join(paths.stateDir, "state.2026-01-01T00-00-00-000Z.json"), "{}\n");
    const result = await removeState(cwd);
    expect(result.exitCode, lifecycle).toBe(0);
    expect(result.payload).toMatchObject({ status: "ok", removed: true, lifecycle });
    expect(await exists(paths.stateDir), lifecycle).toBe(false);
  }
});

// Usefulness: the acceptance keeps every non-terminal lifecycle and requires the envelope to name
// the reason, so a run that a later command can continue never loses its state.
test("an active, dispatched, or interrupted run keeps its state directory and names the reason", async () => {
  for (const lifecycle of ["active", "dispatched", "interrupted"]) {
    const cwd = await newRunsRoot();
    const paths = await writeRunState(cwd, lifecycle);
    const result = await removeState(cwd);
    expect(result.exitCode, lifecycle).not.toBe(0);
    expect(result.payload).toMatchObject({ status: "kept", removed: false, lifecycle });
    expect(result.payload.reason, lifecycle).toContain(lifecycle);
    expect(await exists(paths.stateDir), lifecycle).toBe(true);
  }
});

// Usefulness: an unknown lifecycle value is not terminal, so the command must fail closed and name
// the value it read.
test("an unknown lifecycle keeps the state directory and names the value", async () => {
  const cwd = await newRunsRoot();
  const paths = await writeRunState(cwd, "mystery");
  const result = await removeState(cwd);
  expect(result.exitCode).not.toBe(0);
  expect(result.payload.removed).toBe(false);
  expect(result.payload.reason).toContain("mystery");
  expect(await exists(paths.stateDir)).toBe(true);
});

// Usefulness: a --cwd with no state directory is already clean, so the command must succeed and
// must not create the directory while it checks.
test("a cwd with no state directory exits 0 and removes nothing", async () => {
  const cwd = await newRunsRoot();
  const paths = statePaths({ cwd });
  const result = await removeState(cwd);
  expect(result.exitCode).toBe(0);
  expect(result.payload.removed).toBe(false);
  expect(result.payload.reason).toMatch(/nothing to remove/i);
  expect(await exists(paths.stateDir)).toBe(false);
});

// Usefulness: a state directory without state.json has no readable lifecycle, so the command must
// keep it instead of treating the directory as a finished run.
test("a missing state.json keeps the directory", async () => {
  const cwd = await newRunsRoot();
  const paths = statePaths({ cwd });
  await mkdir(paths.stateDir, { recursive: true });
  const result = await removeState(cwd);
  expect(result.exitCode).not.toBe(0);
  expect(result.payload.removed).toBe(false);
  expect(result.payload.reason).toMatch(/missing/i);
  expect(await exists(paths.stateDir)).toBe(true);
});

// Usefulness: an unreadable state.json must not be guessed as terminal, so the directory is kept
// with the read named in the reason.
test("an unreadable state.json keeps the directory and names the read", async () => {
  const cwd = await newRunsRoot();
  const paths = statePaths({ cwd });
  await mkdir(paths.stateDir, { recursive: true });
  await writeFile(paths.stateFile, "not json\n");
  const result = await removeState(cwd);
  expect(result.exitCode).not.toBe(0);
  expect(result.payload.removed).toBe(false);
  expect(result.payload.reason).toMatch(/unreadable/i);
  expect(await exists(paths.stateDir)).toBe(true);
});

// Usefulness: another process can own the run while the work tree is gone, so a held state lock
// must keep the directory and be named in the reason.
test("a held state lock keeps the directory and names the lock", async () => {
  const cwd = await newRunsRoot();
  const paths = await writeRunState(cwd, "finished");
  await writeFile(
    paths.lockFile,
    JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }),
    "utf8",
  );
  const result = await removeState(cwd);
  expect(result.exitCode).not.toBe(0);
  expect(result.payload.removed).toBe(false);
  expect(result.payload.reason).toMatch(/lock/i);
  expect(await exists(paths.stateDir)).toBe(true);
});

// Usefulness: a terminal run may still have a child process that uses the state, so a recorded
// live pid must keep the directory.
test("a recorded live child process keeps the directory", async () => {
  const cwd = await newRunsRoot();
  const paths = await writeRunState(cwd, "finished", {
    lastDispatch: { role: "worker", turnTmpdir: { child: { pid: process.pid } } },
  });
  const result = await removeState(cwd);
  expect(result.exitCode).not.toBe(0);
  expect(result.payload.removed).toBe(false);
  expect(result.payload.reason).toMatch(/live child/i);
  expect(await exists(paths.stateDir)).toBe(true);
});

// Usefulness: a recorded child pid that no longer runs must not block cleanup, or every finished
// run would keep its directory.
test("a recorded child process that no longer runs does not keep the directory", async () => {
  const cwd = await newRunsRoot();
  const paths = await writeRunState(cwd, "finished", {
    lastDispatch: { role: "worker", turnTmpdir: { child: { pid: await deadPid() } } },
  });
  const result = await removeState(cwd);
  expect(result.exitCode).toBe(0);
  expect(result.payload.removed).toBe(true);
  expect(await exists(paths.stateDir)).toBe(false);
});

// Usefulness: a link or junction inside the state directory must be removed as an entry, so a
// target outside the runs root survives the delete.
test("a link or junction inside the directory loses no outside content", async (ctx) => {
  const cwd = await newRunsRoot();
  const paths = await writeRunState(cwd, "finished");
  const outside = await mkdtemp(join(tmpdir(), "role-remove-state-outside-"));
  roots.push(outside);
  await writeFile(join(outside, "keep.txt"), "keep\n");
  await symlinkOrSkip(
    ctx,
    outside,
    join(paths.stateDir, "linked"),
    process.platform === "win32" ? "junction" : "dir",
  );
  const result = await removeState(cwd);
  expect(result.exitCode).toBe(0);
  expect(result.payload.removed).toBe(true);
  expect(await readFile(join(outside, "keep.txt"), "utf8")).toBe("keep\n");
});

// Usefulness: the delete is limited to a direct child of the runs root, so a derived path that is
// nested or replaced never deletes another directory.
test("a state directory that is not a direct child of the runs root is refused", async () => {
  const cwd = await newRunsRoot();
  const paths = await writeRunState(cwd, "finished");
  const nested = join(paths.root, "nested", basename(paths.stateDir));
  await mkdir(nested, { recursive: true });
  await writeFile(join(nested, "state.json"), JSON.stringify({ lifecycle: "finished" }));
  const result = await removeState(cwd, {
    paths: {
      ...paths,
      stateDir: nested,
      stateFile: join(nested, "state.json"),
      lockFile: join(nested, "state.lock"),
    },
  });
  expect(result.exitCode).not.toBe(0);
  expect(result.payload.removed).toBe(false);
  expect(result.payload.reason).toMatch(/direct child/i);
  expect(await exists(nested)).toBe(true);
});

// Usefulness: the state directory is keyed by the lexical init spelling, so a removed work tree
// still maps to its directory for a Windows 8.3 short path and a macOS /var path.
test("a missing cwd keeps the init key for RUNNER~1 and /var path forms", async () => {
  const root = await mkdtemp(join(tmpdir(), "role-remove-state-"));
  roots.push(root);
  process.env.AGENT_LOOP_RUNS_ROOT = root;
  for (const cwd of [
    join(root, "RUNNER~1", "work-tree"),
    "/var/folders/aa/bb/T/agent-loop-work-tree",
  ]) {
    const paths = await writeRunState(cwd, "finished");
    expect(paths.stateDir).toBe(join(root, cwdHash(cwd)));
    expect(await exists(cwd)).toBe(false);
    const result = await removeState(cwd);
    expect(result.exitCode, cwd).toBe(0);
    expect(result.payload.removed, cwd).toBe(true);
    expect(await exists(paths.stateDir), cwd).toBe(false);
  }
});
