import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  rmdir,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { cwdHash, statePaths } from "../../src/lib/runstate.mjs";
import { executeRoleCommand, parseRoleArgs } from "../../src/role/index.mjs";
import { tryStateLock } from "../../src/lib/state-lock.mjs";
import { exists, removePath, symlinkOrSkip } from "../fs-helpers.mjs";
import { restoreRunsRoot } from "../env-helpers.mjs";
import { ProcessReadError } from "../../src/lib/process-ancestry.mjs";
import { deadPid } from "../process-helpers.mjs";

const roots = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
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

/** Writes the session entry that init writes for `cwd` under `parentSession`. */
async function writeSessionEntry(cwd, parentSession) {
  const paths = statePaths({ cwd, parentSession });
  await mkdir(dirname(paths.sessionEntryFile), { recursive: true });
  await writeFile(paths.sessionEntryFile, `${paths.stateFile}\n`);
  return paths;
}

/** Writes claim lock content that names `pid` as its owner and returns that content. */
async function writeClaim(file, pid) {
  const text = JSON.stringify({ pid, startedAt: new Date().toISOString() });
  await writeFile(file, text, "utf8");
  return text;
}

/** Captures the warn lines that the command writes to stderr until `restore` is called. */
function captureWarnings() {
  const warnings = [];
  const spy = vi.spyOn(console, "error").mockImplementation((...args) => {
    warnings.push(args.join(" "));
  });
  return { warnings, restore: () => spy.mockRestore() };
}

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

// Usefulness: another run in the same session keeps its own entry, so removing one run must leave
// that entry and the session directory in place.
test("a removed run drops its session entry and keeps another run's entry", async () => {
  const cwd = await newRunsRoot();
  const parentSession = "parent-session-1";
  await writeRunState(cwd, "finished", { parentSession });
  const entry = await writeSessionEntry(cwd, parentSession);
  const otherCwd = join(entry.root, "other-work-tree");
  const otherPaths = await writeRunState(otherCwd, "active", { parentSession });
  const otherEntry = await writeSessionEntry(otherCwd, parentSession);

  const result = await removeState(cwd);

  expect(result.exitCode).toBe(0);
  expect(result.payload).toMatchObject({ status: "ok", removed: true });
  expect(await exists(entry.sessionEntryFile)).toBe(false);
  expect((await readFile(otherEntry.sessionEntryFile, "utf8")).trim()).toBe(otherPaths.stateFile);
  expect(await exists(dirname(entry.sessionEntryFile))).toBe(true);
});

// Usefulness: an entry directory with no other entry serves no run, so the command must remove it
// instead of leaving one folder per run.
test("a removed run drops the session directory when it holds no other entry", async () => {
  const cwd = await newRunsRoot();
  const parentSession = "parent-session-2";
  await writeRunState(cwd, "finished", { parentSession });
  const entry = await writeSessionEntry(cwd, parentSession);
  const sessionDir = dirname(entry.sessionEntryFile);

  const result = await removeState(cwd);

  expect(result.exitCode).toBe(0);
  expect(await exists(entry.sessionEntryFile)).toBe(false);
  expect(await exists(sessionDir)).toBe(false);
});

// Usefulness: a headless run has no entry, so the command must succeed and must not create the
// session directory.
test("a run with no session entry removes its state and writes no entry", async () => {
  const cwd = await newRunsRoot();
  const paths = await writeRunState(cwd, "finished");

  const result = await removeState(cwd);

  expect(result.exitCode).toBe(0);
  expect(result.payload).toMatchObject({ status: "ok", removed: true });
  expect(await exists(join(paths.root, "session-runs"))).toBe(false);
});

// Usefulness: a registered parent with no entry is clean, so the command must remove the state and
// create nothing.
test("a registered parent with no entry succeeds without creating one", async () => {
  const cwd = await newRunsRoot();
  const parentSession = "parent-session-missing";
  const paths = statePaths({ cwd, parentSession });
  await writeRunState(cwd, "finished", { parentSession });

  const result = await removeState(cwd);

  expect(result.exitCode).toBe(0);
  expect(result.payload).toMatchObject({ status: "ok", removed: true });
  expect(await exists(join(paths.root, "session-runs"))).toBe(false);
  expect(await exists(paths.sessionEntryLockFile)).toBe(false);
});

// Usefulness: an entry deletion that fails must keep the tombstone, so a later call retries the
// cleanup instead of leaving the entry behind.
test("a failed entry removal keeps the tombstone for a retry", async () => {
  const cwd = await newRunsRoot();
  const parentSession = "parent-session-error";
  const paths = await writeRunState(cwd, "finished", { parentSession });
  const entry = await writeSessionEntry(cwd, parentSession);
  const failingUnlink = async (file) => {
    if (file === entry.sessionEntryFile) {
      throw Object.assign(new Error("denied"), { code: "EACCES" });
    }
    return unlink(file);
  };

  const first = await removeState(cwd, { unlink: failingUnlink });

  expect(first.exitCode).not.toBe(0);
  expect(first.payload).toMatchObject({ status: "kept", removed: false });
  expect(first.payload.tombstone).toMatch(/^\.removing-/);
  expect(await exists(paths.stateDir)).toBe(false);
  expect(await exists(entry.sessionEntryFile)).toBe(true);

  const retry = await removeState(cwd);
  expect(retry.exitCode).toBe(0);
  expect(retry.payload).toMatchObject({ status: "ok", removed: true });
  expect(await exists(entry.sessionEntryFile)).toBe(false);
  expect(await exists(join(paths.root, first.payload.tombstone))).toBe(false);
});

// Usefulness: a busy session entry lock must keep the tombstone and the entry for a later retry.
test("a busy session entry lock keeps the tombstone and the entry for a retry", async () => {
  const cwd = await newRunsRoot();
  const parentSession = "parent-session-lock";
  await writeRunState(cwd, "finished", { parentSession });
  const entry = await writeSessionEntry(cwd, parentSession);

  const first = await removeState(cwd, {
    tryLock: async () => null,
    sessionEntryWaitMs: 0,
  });

  expect(first.exitCode).not.toBe(0);
  expect(first.payload).toMatchObject({ status: "kept", removed: false });
  expect(first.payload.tombstone).toMatch(/^\.removing-/);
  expect(await exists(entry.sessionEntryFile)).toBe(true);

  const retry = await removeState(cwd);
  expect(retry.exitCode).toBe(0);
  expect(await exists(entry.sessionEntryFile)).toBe(false);
});

// Usefulness: a tombstone left by an earlier failed delete still owns its entry, so the retry path
// must remove that entry and the empty session directory too.
test("a retried tombstone removes the session entry", async () => {
  const cwd = await newRunsRoot();
  const parentSession = "parent-session-retry";
  const paths = statePaths({ cwd, parentSession });
  await mkdir(dirname(paths.sessionEntryFile), { recursive: true });
  await writeFile(paths.sessionEntryFile, `${paths.stateFile}\n`);
  const tombstoneName = `.removing-${basename(paths.stateDir)}-0123456789abcdef`;
  const tombstone = join(paths.root, tombstoneName);
  await mkdir(tombstone);
  await writeFile(
    join(tombstone, "state.json"),
    `${JSON.stringify({ cwd, lifecycle: "finished", parentSession })}\n`,
  );

  const result = await removeState(cwd);

  expect(result.exitCode).toBe(0);
  expect(result.payload.tombstones).toEqual([tombstoneName]);
  expect(await exists(paths.sessionEntryFile)).toBe(false);
  expect(await exists(paths.sessionRunsDir)).toBe(false);
  expect(await exists(tombstone)).toBe(false);
});

// Usefulness: a newer run of the same parent owns the entry name, so a tombstone retry must keep
// that live entry for the parent guard.
test("a newer run's entry survives a tombstone retry", async () => {
  const cwd = await newRunsRoot();
  const parentSession = "parent-session-retry-live";
  const paths = statePaths({ cwd, parentSession });
  const tombstoneName = `.removing-${basename(paths.stateDir)}-0123456789abcdef`;
  const tombstone = join(paths.root, tombstoneName);
  await mkdir(tombstone);
  await writeFile(
    join(tombstone, "state.json"),
    `${JSON.stringify({ cwd, lifecycle: "finished", parentSession })}\n`,
  );
  await mkdir(paths.stateDir, { recursive: true });
  await writeFile(
    paths.stateFile,
    `${JSON.stringify({ cwd, lifecycle: "active", parentSession })}\n`,
  );
  await mkdir(dirname(paths.sessionEntryFile), { recursive: true });
  await writeFile(paths.sessionEntryFile, `${paths.stateFile}\n`);

  const result = await removeState(cwd);

  expect(result.exitCode).not.toBe(0);
  expect(result.payload.reason).toMatch(/active/i);
  expect(await exists(paths.sessionEntryFile)).toBe(true);
  expect(await exists(tombstone)).toBe(false);
  expect(await exists(paths.stateDir)).toBe(true);
});

// Usefulness: when the entry is gone but the empty directory removal failed, a later call must
// finish that removal from the tombstone.
test("a failed directory removal is retried from the tombstone", async () => {
  const cwd = await newRunsRoot();
  const parentSession = "parent-session-rmdir";
  const paths = await writeRunState(cwd, "finished", { parentSession });
  const entry = await writeSessionEntry(cwd, parentSession);
  const failingRmdir = async () => {
    throw Object.assign(new Error("denied"), { code: "EACCES" });
  };

  const first = await removeState(cwd, { rmdir: failingRmdir });

  expect(first.exitCode).not.toBe(0);
  expect(first.payload).toMatchObject({ status: "kept", removed: false });
  expect(first.payload.tombstone).toMatch(/^\.removing-/);
  expect(await exists(entry.sessionEntryFile)).toBe(false);
  expect(await exists(dirname(entry.sessionEntryFile))).toBe(true);

  const retry = await removeState(cwd);
  expect(retry.exitCode).toBe(0);
  expect(retry.payload).toMatchObject({ status: "ok", removed: true });
  expect(await exists(entry.sessionEntryFile)).toBe(false);
  expect(await exists(dirname(entry.sessionEntryFile))).toBe(false);
  expect(await exists(paths.stateDir)).toBe(false);
});

/** Writes one archived state file beside the current state, as a later init does. */
const archiveName = (day) => `state.2026-01-0${day}T00-00-00-000Z.json`;
const writeArchive = (paths, day, parentSession) =>
  writeFile(
    join(paths.stateDir, archiveName(day)),
    `${JSON.stringify({ cwd: "x", lifecycle: "aborted", parentSession })}\n`,
  );

/** Writes a finished run of `p3` with archived runs of `p1` and `p2`, each with its session entry. */
async function writeThreeRuns(cwd) {
  const paths = await writeRunState(cwd, "finished", { parentSession: "p3" });
  await writeArchive(paths, 1, "p1");
  await writeArchive(paths, 2, "p2");
  const entries = [];
  for (const parentSession of ["p1", "p2", "p3"]) {
    entries.push(await writeSessionEntry(cwd, parentSession));
  }
  return { paths, entries };
}

// Usefulness: each run of one --cwd can have another parent session, so the removal covers the
// archived parents too.
test("the owned entries of archived parent sessions are removed", async () => {
  const cwd = await newRunsRoot();
  const { paths } = await writeThreeRuns(cwd);

  const result = await removeState(cwd);

  expect(result.exitCode).toBe(0);
  expect(await readdir(join(paths.root, "session-runs"))).toEqual([]);
});

// Usefulness: an archived parent must pass the same entry checks as the current one. Otherwise the
// cleanup can take an entry of another run, or read a parent from a file that is not a state file.
test("an archived parent session keeps the entries that the removed run does not own", async () => {
  const cwd = await newRunsRoot();
  const { paths, entries } = await writeThreeRuns(cwd);
  const [foreign, shared] = entries;
  const otherStateFile = join(paths.root, "other-run", "state.json");
  await writeFile(foreign.sessionEntryFile, `${otherStateFile}\n`);
  const neighbor = join(shared.sessionRunsDir, "other-work-tree");
  await writeFile(neighbor, `${otherStateFile}\n`);
  await writeFile(join(paths.stateDir, "notes.json"), `{"parentSession":"p4"}\n`);
  const unrelated = await writeSessionEntry(cwd, "p4");

  const result = await removeState(cwd);

  expect(result.exitCode).toBe(0);
  expect(await exists(foreign.sessionEntryFile)).toBe(true);
  expect(await exists(shared.sessionEntryFile)).toBe(false);
  expect(await exists(neighbor)).toBe(true);
  expect(await exists(unrelated.sessionEntryFile)).toBe(true);
});

// Usefulness: one damaged archive must not block the removal or leak its content. A readable
// archive with no parent session is normal and must not warn.
test("an unreadable archived state file warns once and does not stop the removal", async () => {
  const cwd = await newRunsRoot();
  const { paths } = await writeThreeRuns(cwd);
  // A directory at the archive path is a read error on every platform.
  await mkdir(join(paths.stateDir, archiveName(3)));
  await writeFile(join(paths.stateDir, archiveName(4)), "private-marker not json\n");
  await writeFile(join(paths.stateDir, archiveName(5)), `["private-marker"]\n`);
  await writeArchive(paths, 6, undefined);
  const { warnings, restore } = captureWarnings();

  const result = await removeState(cwd);
  restore();

  expect(result.exitCode).toBe(0);
  expect(result.payload).toMatchObject({ status: "ok", removed: true });
  expect(await readdir(join(paths.root, "session-runs"))).toEqual([]);
  const unreadable = warnings.filter((line) => line.includes("unreadable"));
  expect(unreadable).toHaveLength(3);
  for (const day of [3, 4, 5]) {
    expect(unreadable.filter((line) => line.includes(archiveName(day)))).toHaveLength(1);
  }
  expect(warnings.join("\n")).not.toContain("private-marker");
});

// Usefulness: an archived value is file content, so it must never build a path outside
// session-runs/.
test("an invalid parent session in an archive builds no entry path", async () => {
  const cwd = await newRunsRoot();
  const paths = await writeRunState(cwd, "finished");
  await writeArchive(paths, 1, "../escape");
  await writeArchive(paths, 2, 5);
  await writeArchive(paths, 3, "");
  const outside = join(paths.root, "escape", basename(paths.stateDir));
  await mkdir(dirname(outside));
  await writeFile(outside, `${paths.stateFile}\n`);

  const result = await removeState(cwd);

  expect(result.exitCode).toBe(0);
  expect(result.payload).toMatchObject({ status: "ok", removed: true });
  expect(await exists(outside)).toBe(true);
});

// Usefulness: a retry must find an archived parent from the kept archives. The marker can lack a
// session that failed, for example at a busy lock. One failure also must not skip the others.
test("a failed removal of one archived entry is retried from the kept archives", async () => {
  const cwd = await newRunsRoot();
  const { paths, entries } = await writeThreeRuns(cwd);
  const [archived, second, current] = entries;
  const busyArchived = async (lockFile, options) =>
    lockFile === archived.sessionEntryLockFile ? null : tryStateLock(lockFile, options);

  const kept = await removeState(cwd, { tryLock: busyArchived, sessionEntryWaitMs: 0 });

  expect(kept.exitCode).not.toBe(0);
  expect(kept.payload).toMatchObject({ status: "kept", removed: false });
  expect(await exists(archived.sessionEntryFile)).toBe(true);
  expect(await exists(second.sessionEntryFile)).toBe(false);
  expect(await exists(current.sessionEntryFile)).toBe(false);
  const tombstone = join(paths.root, kept.payload.tombstone);
  expect(await exists(join(tombstone, archiveName(1)))).toBe(true);

  const retry = await removeState(cwd);

  expect(retry.exitCode).toBe(0);
  expect(await readdir(join(paths.root, "session-runs"))).toEqual([]);
  expect(await exists(tombstone)).toBe(false);
});

// Usefulness: each parent can leave a pending empty directory, so the marker holds a list.
test("pending session directory removals of several parents are retried", async () => {
  const cwd = await newRunsRoot();
  const { paths } = await writeThreeRuns(cwd);
  const failingRmdir = async () => {
    throw Object.assign(new Error("denied"), { code: "EACCES" });
  };

  const kept = await removeState(cwd, { rmdir: failingRmdir });
  expect(kept.exitCode).not.toBe(0);

  const retry = await removeState(cwd);

  expect(retry.exitCode).toBe(0);
  expect(await readdir(join(paths.root, "session-runs"))).toEqual([]);
});

// Usefulness: a tombstone of an earlier version can hold a one-session marker. The
// retry must read it and refuse a state that names another session.
test("a one-session pending marker is still read", async () => {
  for (const [marked, exitCode] of [
    ["p1", 0],
    ["p2", 1],
  ]) {
    const cwd = await newRunsRoot();
    const paths = statePaths({ cwd, parentSession: "p1" });
    await mkdir(paths.sessionRunsDir, { recursive: true });
    const tombstone = join(paths.root, `.removing-${basename(paths.stateDir)}-0123456789abcdef`);
    await mkdir(tombstone);
    await writeFile(join(tombstone, "state.json"), `{"parentSession":"p1"}\n`);
    await writeFile(
      join(tombstone, "session-entry-removed.json"),
      `${JSON.stringify({ parentSession: marked })}\n`,
    );

    const result = await removeState(cwd);

    expect(result.exitCode, marked).toBe(exitCode);
    expect(await exists(paths.sessionRunsDir), marked).toBe(exitCode !== 0);
  }
});

// Usefulness: the marker list is file content, and it can be the only record of a session.
test("a list pending marker finishes a listed session and refuses a bad value", async () => {
  for (const [listed, exitCode] of [
    [["p2"], 0],
    [["../escape"], 1],
    [[5], 1],
  ]) {
    const cwd = await newRunsRoot();
    const paths = statePaths({ cwd, parentSession: "p2" });
    await mkdir(paths.sessionRunsDir, { recursive: true });
    const tombstone = join(paths.root, `.removing-${basename(paths.stateDir)}-0123456789abcdef`);
    await mkdir(tombstone);
    await writeFile(
      join(tombstone, "session-entry-removed.json"),
      `${JSON.stringify({ parentSessions: listed })}\n`,
    );

    const result = await removeState(cwd);

    expect(result.exitCode, String(listed)).toBe(exitCode);
    expect(await exists(tombstone), String(listed)).toBe(exitCode !== 0);
    expect(await exists(paths.sessionRunsDir), String(listed)).toBe(exitCode !== 0);
  }
});

/** The names of tombstones and claim files in the runs root. */
const movedNames = async (root) =>
  (await readdir(root)).filter((name) => name.startsWith(".removing-"));

// Usefulness: a retry must not take the tombstone of a removal that still runs. That removal would
// then can fail on a directory that is gone.
test("a call during a removal leaves its tombstone alone and both exit 0", async () => {
  const cwd = await newRunsRoot();
  const { paths } = await writeThreeRuns(cwd);
  let second;
  const renameThenCall = async (from, to) => {
    await rename(from, to);
    second = await removeState(cwd);
  };
  const { warnings, restore } = captureWarnings();

  const first = await removeState(cwd, { rename: renameThenCall });
  restore();

  expect(first.exitCode).toBe(0);
  expect(second.exitCode).toBe(0);
  expect(second.payload.removed).toBe(false);
  expect(warnings.filter((line) => line.includes("unreadable"))).toEqual([]);
  expect(await readdir(join(paths.root, "session-runs"))).toEqual([]);
  expect(await movedNames(paths.root)).toEqual([]);
});

// Usefulness: two owners can overwrite each other's pending record. A later retry can then leave a
// session directory behind.
test("a call during a removal does not drop a pending session directory", async () => {
  const cwd = await newRunsRoot();
  const { paths, entries } = await writeThreeRuns(cwd);
  const [, second, current] = entries;
  const failingRmdir = async () => {
    throw Object.assign(new Error("denied"), { code: "EACCES" });
  };
  const failingSecondUnlink = async (file) => {
    if (file === second.sessionEntryFile) {
      throw Object.assign(new Error("denied"), { code: "EACCES" });
    }
    return unlink(file);
  };
  let overlapping;
  const unlinkThenCall = async (file) => {
    await unlink(file);
    if (file === current.sessionEntryFile) {
      overlapping = await removeState(cwd, { rmdir: failingRmdir, unlink: failingSecondUnlink });
    }
  };

  const first = await removeState(cwd, { rmdir: failingRmdir, unlink: unlinkThenCall });
  const third = await removeState(cwd, { rmdir });

  expect(third.exitCode).toBe(0);
  expect(await readdir(join(paths.root, "session-runs"))).toEqual([]);
  expect(overlapping.exitCode).toBe(0);
  expect(first.exitCode).not.toBe(0);
  expect(await movedNames(paths.root)).toEqual([]);
});

// Usefulness: a removal with no claim would expose a tombstone that a retry can take, so the
// state directory must stay.
test("a removal that cannot take the tombstone claim keeps the state directory", async () => {
  const cwd = await newRunsRoot();
  const paths = await writeRunState(cwd, "finished", { parentSession: "p1" });
  const entry = await writeSessionEntry(cwd, "p1");

  const result = await removeState(cwd, { tryClaim: async () => null });

  expect(result.exitCode).not.toBe(0);
  expect(result.payload).toMatchObject({ status: "kept", removed: false });
  expect(await exists(paths.stateFile)).toBe(true);
  expect(await exists(entry.sessionEntryFile)).toBe(true);
  expect(await movedNames(paths.root)).toEqual([]);
});

/** Writes the state and the entry of a newer active run of `parentSession` on `cwd`. */
async function writeNewerRun(cwd, parentSession) {
  await writeRunState(cwd, "active", { parentSession });
  return writeSessionEntry(cwd, parentSession);
}

// Usefulness: two spellings of a session name can be one entry on a case-insensitive file system. An
// archived spelling must not remove the entry of the newer run.
test("another spelling of an archived parent keeps the entry of a newer run", async () => {
  for (const phase of ["first removal", "retry"]) {
    const cwd = await newRunsRoot();
    const paths = await writeRunState(cwd, "finished", { parentSession: "current-parent" });
    await writeArchive(paths, 1, "parent-case");
    const old = await writeSessionEntry(cwd, "parent-case");
    // True only on a file system that resolves both spellings to one entry. A case-sensitive one
    // holds the old spelling as its own entry, which the command removes.
    const oneEntry = await exists(
      statePaths({ cwd, parentSession: "PARENT-CASE" }).sessionEntryFile,
    );
    let newer;
    const startNewer = async () => {
      newer = await writeNewerRun(cwd, "PARENT-CASE");
    };

    if (phase === "retry") {
      await rename(
        paths.stateDir,
        join(paths.root, `.removing-${basename(paths.stateDir)}-0123456789abcdef`),
      );
      await startNewer();
      await removeState(cwd);
    } else {
      await removeState(cwd, {
        rename: async (from, to) => {
          await rename(from, to);
          await startNewer();
        },
      });
    }

    expect(await exists(newer.sessionEntryFile), phase).toBe(true);
    expect(await exists(old.sessionEntryFile), phase).toBe(oneEntry);
  }
});

// Usefulness: an owner that cannot be checked must keep the entry, or a newer run can lose its
// guard.
test("an unreadable identity of the newer run's entry keeps the old entry", async () => {
  const cwd = await newRunsRoot();
  const paths = await writeRunState(cwd, "finished", { parentSession: "old-parent" });
  const old = await writeSessionEntry(cwd, "old-parent");
  const newerEntry = statePaths({ cwd, parentSession: "new-parent" }).sessionEntryFile;
  const denied = async (file, options) => {
    if (file === newerEntry) {
      throw Object.assign(new Error("denied"), { code: "EACCES" });
    }
    return lstat(file, options);
  };

  const result = await removeState(cwd, {
    lstat: denied,
    rename: async (from, to) => {
      await rename(from, to);
      await writeNewerRun(cwd, "new-parent");
    },
  });

  expect(result.exitCode).not.toBe(0);
  expect(result.payload.reason).toContain("EACCES");
  expect(await exists(old.sessionEntryFile)).toBe(true);
  expect(await exists(join(paths.root, result.payload.tombstone))).toBe(true);
});

// Usefulness: a newer run can own no entry: no parent, an invalid one, or one with no entry file.
// Such a run must not keep the old entry, and no path is built from a bad value.
test("a newer run that owns no entry does not keep the old entry", async () => {
  for (const parentSession of [undefined, "../escape", "parent-with-no-entry"]) {
    const cwd = await newRunsRoot();
    const paths = await writeRunState(cwd, "finished", { parentSession: "old-parent" });
    const old = await writeSessionEntry(cwd, "old-parent");
    const read = [];
    const result = await removeState(cwd, {
      lstat: (file, options) => {
        read.push(file);
        return lstat(file, options);
      },
      rename: async (from, to) => {
        await rename(from, to);
        await writeRunState(cwd, "active", { parentSession });
      },
    });

    expect(result.exitCode, String(parentSession)).toBe(0);
    expect(await exists(old.sessionEntryFile), String(parentSession)).toBe(false);
    expect(read, String(parentSession)).not.toContain(
      join(paths.root, "escape", basename(paths.stateDir)),
    );
  }
});

// Usefulness: a listed archive that resolves to no file hides its parent session, so the operator
// needs the warning.
test("a dangling archived state file warns once and does not stop the removal", async (ctx) => {
  const cwd = await newRunsRoot();
  const { paths } = await writeThreeRuns(cwd);
  await symlinkOrSkip(
    ctx,
    join(paths.root, "no-such-target"),
    join(paths.stateDir, archiveName(3)),
    process.platform === "win32" ? "junction" : "file",
  );
  const { warnings, restore } = captureWarnings();

  const result = await removeState(cwd);
  restore();

  expect(result.exitCode).toBe(0);
  expect(await readdir(join(paths.root, "session-runs"))).toEqual([]);
  const unreadable = warnings.filter((line) => line.includes("unreadable"));
  expect(unreadable).toHaveLength(1);
  expect(unreadable[0]).toContain(archiveName(3));
});

/** A script that runs `remove-state` and exits between the claim temporary write and its link. */
const EXIT_BEFORE_CLAIM_LINK = `
  import fs from "node:fs/promises";
  import { syncBuiltinESMExports } from "node:module";
  const [index, cwd] = process.argv.slice(1);
  const link = fs.link;
  fs.link = async (from, to) => (to.endsWith(".claim") ? process.exit(86) : link(from, to));
  syncBuiltinESMExports();
  const { executeRoleCommand, parseRoleArgs } = await import(index);
  await executeRoleCommand(parseRoleArgs(["remove-state", "--cwd", cwd]));
`;

/** Runs that script for `cwd` and returns its exit code. */
const exitBeforeClaimLink = (cwd) =>
  new Promise((resolve) => {
    const index = pathToFileURL(join(import.meta.dirname, "../../src/role/index.mjs")).href;
    const args = ["--input-type=module", "-e", EXIT_BEFORE_CLAIM_LINK, index, cwd];
    execFile(process.execPath, args, (error) => resolve(error?.code ?? 0));
  });

const LOCK_TOKEN = "0".repeat(32);
const lockTemp = (file, pid) => `${file}.${pid}.${LOCK_TOKEN}.0.tmp`;
const claimOf = (paths, hex) =>
  join(paths.root, `.removing-${basename(paths.stateDir)}-${hex}.claim`);

// Usefulness: a claim name serves one tombstone, so a later acquisition is not sure to clean the
// files that an exit leaves beside it.
test("a later call removes the claim files that a dead process left", async () => {
  const cwd = await newRunsRoot();
  const paths = await writeRunState(cwd, "finished");
  expect(await exitBeforeClaimLink(cwd)).toBe(86);
  const [temp] = await movedNames(paths.root);
  expect(temp).toMatch(/\.claim\.\d+\.[0-9a-f]{32}\.\d+\.tmp$/);
  const dead = await deadPid();
  const reap = `${claimOf(paths, "1".repeat(16))}.reap.${"a".repeat(64)}`;
  await writeClaim(reap, dead);
  await writeFile(lockTemp(`${claimOf(paths, "2".repeat(16))}.reap.${"b".repeat(64)}`, dead), "");

  const result = await removeState(cwd);

  expect(result.exitCode).toBe(0);
  expect(await movedNames(paths.root)).toEqual([]);
});

// Usefulness: a sweep must keep a claim file whose owner reads as alive, and unrelated names.
test("the claim files of a live process and unrelated names stay", async () => {
  const cwd = await newRunsRoot();
  const paths = statePaths({ cwd });
  const dead = await deadPid();
  const claim = claimOf(paths, "1".repeat(16));
  const reap = `${claim}.reap.${"a".repeat(64)}`;
  await writeClaim(reap, process.ppid);
  const kept = [
    reap,
    lockTemp(claim, process.ppid),
    lockTemp(claimOf(paths, "notes"), dead),
    lockTemp(join(paths.root, ".removing-000000000000-1111111111111111.claim"), dead),
  ];
  for (const file of kept.slice(1)) {
    await writeFile(file, "");
  }

  const result = await removeState(cwd);

  expect(result.exitCode).toBe(0);
  for (const file of kept) {
    expect(await exists(file), basename(file)).toBe(true);
  }
});

// Usefulness: the current state file is no archive, so a failed second read of it must not report a
// damaged archive.
test("the current state file causes no archive warning", async () => {
  const cwd = await newRunsRoot();
  const { paths } = await writeThreeRuns(cwd);
  const { warnings, restore } = captureWarnings();

  const result = await removeState(cwd, {
    rename: async (from, to) => {
      await rename(from, to);
      await writeFile(join(to, "state.json"), "not json\n");
    },
  });
  restore();

  expect(result.exitCode).toBe(0);
  expect(warnings.filter((line) => line.includes("unreadable"))).toEqual([]);
  expect(await readdir(join(paths.root, "session-runs"))).toEqual([]);
});

// Usefulness: /var and /private/var name one runs root, so cleanup must match an entry written
// through the other spelling.
test("an equivalent runs root spelling still matches the entry", async (ctx) => {
  const cwd = await newRunsRoot();
  const parentSession = "parent-session-root";
  const paths = await writeRunState(cwd, "finished", { parentSession });
  const entry = await writeSessionEntry(cwd, parentSession);
  if (!paths.root.startsWith("/var/")) {
    ctx.skip();
    return;
  }
  process.env.AGENT_LOOP_RUNS_ROOT = `/private${paths.root}`;

  const result = await removeState(cwd);

  expect(result.exitCode).toBe(0);
  expect(result.payload).toMatchObject({ status: "ok", removed: true });
  expect(await exists(entry.sessionEntryFile)).toBe(false);
  expect(await exists(dirname(entry.sessionEntryFile))).toBe(false);
});

// Usefulness: a tombstone with no entry and no pending cleanup is clean, so the retry must remove
// only the tombstone and create nothing.
test("a retried tombstone with no entry removes only itself", async () => {
  const cwd = await newRunsRoot();
  const parentSession = "parent-session-retry-empty";
  const paths = statePaths({ cwd, parentSession });
  const tombstoneName = `.removing-${basename(paths.stateDir)}-0123456789abcdef`;
  const tombstone = join(paths.root, tombstoneName);
  await mkdir(tombstone);
  await writeFile(
    join(tombstone, "state.json"),
    `${JSON.stringify({ cwd, lifecycle: "finished", parentSession })}\n`,
  );

  const result = await removeState(cwd);

  expect(result.exitCode).toBe(0);
  expect(result.payload.tombstones).toEqual([tombstoneName]);
  expect(await exists(tombstone)).toBe(false);
  expect(await exists(paths.sessionRunsDir)).toBe(false);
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

/**
 * A runs root with an inherited temporary directory beside it. `record` makes one turn directory
 * there and returns its record, whose child is `pid`.
 */
async function newTurnRun() {
  const cwd = await newRunsRoot();
  const tmpRoot = join(dirname(cwd), "turns");
  await mkdir(tmpRoot);
  for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, tmpRoot);
  const record = async (pid) => {
    const dir = await mkdtemp(join(tmpRoot, "al-"));
    const stat = await lstat(dir, { bigint: true });
    return {
      dir,
      parentReal: await realpath(tmpRoot),
      device: String(stat.dev),
      inode: String(stat.ino),
      child: { pid },
    };
  };
  return { cwd, tmpRoot, record };
}

/** The warn lines that hold the path of `dir`. */
const linesNaming = (warnings, dir) => warnings.filter((line) => line.includes(dir));

/** Writes one archive beside the current state that holds the turn directory records in `state`. */
const writeRecordArchive = (paths, day, state) =>
  writeFile(
    join(paths.stateDir, archiveName(day)),
    `${JSON.stringify({ cwd: "x", lifecycle: "aborted", ...state })}\n`,
  );

/** Renames the state directory of `paths` to a tombstone, as an interrupted removal leaves it. */
const toTombstone = (paths) =>
  rename(
    paths.stateDir,
    join(paths.root, `.removing-${basename(paths.stateDir)}-0123456789abcdef`),
  );

const lastTurn = (record) => ({ role: "worker", turnTmpdir: record });

// Usefulness: verifies ADR 0429, that a removal re-checks every recorded turn directory, and names
// each one that stays, because no record of it is left. Not redundant with the guard test above,
// which keeps the state.
test("a removal removes an ended turn directory and names each one that stays", async () => {
  const { cwd, record } = await newTurnRun();
  const running = await record(process.pid);
  const ended = await record(await deadPid());
  const paths = await writeRunState(cwd, "finished", {
    keptTurnTmpdirs: [running],
    lastDispatch: { role: "worker", turnTmpdir: ended },
  });
  const warnings = captureWarnings();

  const result = await removeState(cwd);

  warnings.restore();
  expect(result.payload.removed).toBe(true);
  expect(await exists(paths.stateDir)).toBe(false);
  expect([await exists(running.dir), await exists(ended.dir)]).toEqual([true, false]);
  expect(linesNaming(warnings.warnings, running.dir)).toHaveLength(1);
  expect(linesNaming(warnings.warnings, ended.dir)).toEqual([]);
});

// Usefulness: verifies ADR 0429, that the records of each archive are re-checked before the delete,
// and that a directory which two files hold is named one time. Not redundant: the test above holds
// every record in the current state.
test("a removal re-checks the records of each archive", async () => {
  const { cwd, record } = await newTurnRun();
  const running = await record(process.pid);
  const listed = await record(await deadPid());
  const last = await record(await deadPid());
  const paths = await writeRunState(cwd, "finished", { keptTurnTmpdirs: [running] });
  await writeRecordArchive(paths, 1, { keptTurnTmpdirs: [listed, running] });
  await writeRecordArchive(paths, 2, { lastDispatch: lastTurn(last) });
  const warnings = captureWarnings();

  const result = await removeState(cwd);

  warnings.restore();
  expect(result.payload.removed).toBe(true);
  expect([await exists(listed.dir), await exists(last.dir), await exists(running.dir)]).toEqual([
    false,
    false,
    true,
  ]);
  expect(linesNaming(warnings.warnings, running.dir)).toHaveLength(1);
});

// Usefulness: verifies ADR 0429, that a retry re-checks the records of a tombstone, and that the
// warning of a removal whose delete fails does not state that the run is removed.
test("a retry after a failed delete re-checks the records of the tombstone", async () => {
  const { cwd, tmpRoot, record } = await newTurnRun();
  const last = await record(await deadPid());
  const archived = await record(await deadPid());
  const paths = await writeRunState(cwd, "finished", { lastDispatch: lastTurn(last) });
  await writeRecordArchive(paths, 1, { keptTurnTmpdirs: [archived] });
  const busyRemove = async (path, options) => {
    if (basename(path).startsWith(".removing-")) {
      throw Object.assign(new Error("busy"), { code: "EBUSY" });
    }
    return rm(path, options);
  };
  // Another inherited temporary directory makes the removal refuse both directories.
  for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, dirname(tmpRoot));
  const warnings = captureWarnings();

  const first = await removeState(cwd, { remove: busyRemove });

  expect(first.payload.removed).toBe(false);
  expect(linesNaming(warnings.warnings, last.dir)).toHaveLength(1);
  expect(linesNaming(warnings.warnings, archived.dir)).toHaveLength(1);
  expect(warnings.warnings.filter((line) => line.includes("run is removed"))).toEqual([]);
  expect([await exists(last.dir), await exists(archived.dir)]).toEqual([true, true]);
  for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, tmpRoot);

  const second = await removeState(cwd);

  warnings.restore();
  expect(second.payload.removed).toBe(true);
  expect([await exists(last.dir), await exists(archived.dir)]).toEqual([false, false]);
});

// Usefulness: verifies ADR 0429, that a sweep re-checks each file of a tombstone, with no current
// state and beside a newer run. A directory that the newer run holds stays while its child runs.
test("a sweep re-checks the records of each file of a tombstone", async () => {
  for (const current of ["missing", "newer run"]) {
    const { cwd, record } = await newTurnRun();
    const running = await record(process.pid);
    const ended = await record(await deadPid());
    const archived = await record(await deadPid());
    const paths = await writeRunState(cwd, "finished", {
      keptTurnTmpdirs: [running],
      lastDispatch: lastTurn(ended),
    });
    await writeRecordArchive(paths, 1, { keptTurnTmpdirs: [archived] });
    await toTombstone(paths);
    if (current === "newer run") {
      await writeRunState(cwd, "active", { keptTurnTmpdirs: [running] });
    }
    const warnings = captureWarnings();

    await removeState(cwd);

    warnings.restore();
    expect(
      [await exists(ended.dir), await exists(archived.dir), await exists(running.dir)],
      current,
    ).toEqual([false, false, true]);
    expect(linesNaming(warnings.warnings, running.dir), current).toHaveLength(1);
    expect(await movedNames(paths.root), current).toEqual([]);
  }
});

// Usefulness: verifies ADR 0429, that a directory which the re-check refuses without its name still
// gets one warning that names it. Not redundant: the re-check names every directory above.
test("a removal names a directory that the re-check refuses without its name", async () => {
  const { cwd, record } = await newTurnRun();
  const made = await record(await deadPid());
  const other = { ...made, dir: join(dirname(made.dir), "other-name") };
  await rename(made.dir, other.dir);
  await writeRunState(cwd, "finished", { keptTurnTmpdirs: [other] });
  const warnings = captureWarnings();

  const result = await removeState(cwd);

  warnings.restore();
  expect(result.payload.removed).toBe(true);
  expect(await exists(other.dir)).toBe(true);
  expect(linesNaming(warnings.warnings, other.dir)).toHaveLength(1);
});

// Usefulness: verifies ADR 0429, that a printed line holds the whole path of a directory that stays
// when the length bound cuts it from the warning of the re-check. Not redundant: each path above fits.
test("a removal prints the whole long path of a directory that stays", async () => {
  for (const state of ["current", "tombstone", "tombstone beside a newer run"]) {
    const { cwd, record } = await newTurnRun();
    const made = await record(await deadPid());
    // The record names a parent that this call does not inherit, so the re-check refuses it.
    const parent = join(dirname(cwd), "p".repeat(Math.max(1, 220 - dirname(cwd).length)));
    await mkdir(parent);
    const kept = {
      ...made,
      dir: join(parent, basename(made.dir)),
      parentReal: await realpath(parent),
    };
    await rename(made.dir, kept.dir);
    const paths = await writeRunState(cwd, "finished", { keptTurnTmpdirs: [kept] });
    if (state !== "current") await toTombstone(paths);
    if (state === "tombstone beside a newer run") await writeRunState(cwd, "active");
    const warnings = captureWarnings();

    await removeState(cwd);

    warnings.restore();
    expect(await exists(kept.dir), state).toBe(true);
    expect.soft(linesNaming(warnings.warnings, kept.dir), state).toHaveLength(1);
  }
});

// Usefulness: verifies ADR 0429, that a linked state file supplies no record, so the turn directory
// of the run it names stays. Not redundant: every other case reads regular state files.
test("a linked state file removes no turn directory", async (ctx) => {
  for (const linked of ["current state", "archive", "tombstone state"]) {
    const { cwd, record } = await newTurnRun();
    const other = await record(await deadPid());
    const otherRun = await writeRunState(join(dirname(cwd), "other-tree"), "finished", {
      lastDispatch: lastTurn(other),
    });
    const paths = await writeRunState(cwd, "finished");
    const file = linked === "archive" ? join(paths.stateDir, archiveName(1)) : paths.stateFile;
    await rm(file, { force: true });
    await symlinkOrSkip(ctx, otherRun.stateFile, file, "file");
    if (linked === "tombstone state") await toTombstone(paths);

    const result = await removeState(cwd);

    expect(result.exitCode, linked).toBe(0);
    expect(result.payload.removed, linked).toBe(true);
    expect(await exists(other.dir), linked).toBe(true);
    expect(await exists(otherRun.stateFile), linked).toBe(true);
    expect(await exists(paths.stateDir), linked).toBe(false);
    expect(await movedNames(paths.root), linked).toEqual([]);
  }
});

// Usefulness: verifies ADR 0429, that a state file whose type cannot be read supplies no record. Not
// redundant: the linked case reads the type of its file.
test("a state file whose type cannot be read removes no turn directory", async () => {
  const { cwd, record } = await newTurnRun();
  const ended = await record(await deadPid());
  const paths = await writeRunState(cwd, "finished", { lastDispatch: lastTurn(ended) });
  // The removal reads the type of the current state file in the tombstone.
  const failing = (file, options) =>
    basename(file) === "state.json" && dirname(file) !== paths.stateDir
      ? Promise.reject(Object.assign(new Error("denied"), { code: "EACCES" }))
      : lstat(file, options);

  const result = await removeState(cwd, { lstat: failing });

  expect(result.payload.removed).toBe(true);
  expect(await exists(ended.dir)).toBe(true);
});

// Usefulness: every finished turn leaves the record of a removed directory in `lastDispatch`, and a
// removal from another temporary directory must not warn about it.
test("a removal stays silent about a turn directory that is gone", async () => {
  const cwd = await newRunsRoot();
  const dir = join(dirname(cwd), "al-gone");
  await writeRunState(cwd, "finished", {
    lastDispatch: {
      role: "worker",
      turnTmpdir: { dir, parentReal: dirname(cwd), device: "1", inode: "1" },
    },
  });
  const warnings = captureWarnings();

  const result = await removeState(cwd);

  warnings.restore();
  expect(result.payload.removed).toBe(true);
  expect(warnings.warnings).toEqual([]);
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

const HELD_ID = "11111111-2222-4333-8444-555555555555";

// Usefulness: a regular file where the directory is derived has no lifecycle, so the command must
// return the clean kept envelope instead of failing on a lock write (EEXIST).
test("a regular file at the derived path is kept without a lock write", async () => {
  const cwd = await newRunsRoot();
  const paths = statePaths({ cwd });
  await writeFile(paths.stateDir, "not a directory\n");
  const result = await removeState(cwd);
  expect(result.exitCode).not.toBe(0);
  expect(result.payload).toMatchObject({ status: "kept", removed: false });
  expect(result.payload.reason).toMatch(/not a directory/i);
  expect(await readFile(paths.stateDir, "utf8")).toBe("not a directory\n");
});

// Usefulness: a link at the derived path names content outside the runs root, so the command must
// keep it and write nothing through it, not even a lock file.
test("a link at the derived path is kept with no write through it", async (ctx) => {
  const cwd = await newRunsRoot();
  const paths = statePaths({ cwd });
  const outside = await mkdtemp(join(tmpdir(), "role-remove-state-outside-"));
  roots.push(outside);
  await symlinkOrSkip(
    ctx,
    outside,
    paths.stateDir,
    process.platform === "win32" ? "junction" : "dir",
  );
  const result = await removeState(cwd);
  expect(result.exitCode).not.toBe(0);
  expect(result.payload).toMatchObject({ status: "kept", removed: false });
  expect(result.payload.reason).toMatch(/symbolic link|junction/i);
  expect(await exists(join(outside, "state.lock"))).toBe(false);
});

// Usefulness: the directory can change between the pre-lock check and the lock, so a different
// identity after the lock keeps the path and releases the lock this call owns.
test("a directory that changes after the lock is acquired is kept", async () => {
  const cwd = await newRunsRoot();
  const paths = await writeRunState(cwd, "finished");
  let calls = 0;
  const changingLstat = async (path, options) => {
    calls += 1;
    if (calls === 2) {
      const err = new Error("gone");
      err.code = "ENOENT";
      throw err;
    }
    return lstat(path, options);
  };
  const result = await removeState(cwd, { lstat: changingLstat });
  expect(result.exitCode).not.toBe(0);
  expect(result.payload).toMatchObject({ status: "kept", removed: false });
  expect(result.payload.reason).toMatch(/changed|disappeared/i);
  expect(await exists(paths.lockFile)).toBe(false);
});

// Usefulness: ADR 0032 keeps a terminal state whose Claude session a live process still holds, so
// removal must reuse the init holder check and name it in the reason.
test("a live Claude session holder keeps the directory", async () => {
  const cwd = await newRunsRoot();
  const paths = await writeRunState(cwd, "finished", {
    roles: { worker: { kind: "claude", sessionId: HELD_ID } },
  });
  const result = await removeState(cwd, {
    readProcessCommands: async () => [{ pid: 4242, command: `claude -p --resume ${HELD_ID}` }],
  });
  expect(result.exitCode).not.toBe(0);
  expect(result.payload).toMatchObject({ status: "kept", removed: false });
  expect(result.payload.reason).toMatch(/session holder check/);
  expect(result.payload.reason).toContain("process 4242");
  expect(await exists(paths.stateDir)).toBe(true);
});

// Usefulness: the holder guard must read the archived state files too, so a session of an earlier
// run on the same key still keeps the directory.
test("a live Claude session holder in an archived state keeps the directory", async () => {
  const cwd = await newRunsRoot();
  const paths = await writeRunState(cwd, "finished");
  await writeFile(
    join(paths.stateDir, "state.2026-01-01T00-00-00-000Z.json"),
    JSON.stringify({ roles: { worker: { kind: "claude", sessionId: HELD_ID } } }),
  );
  const result = await removeState(cwd, {
    readProcessCommands: async () => [{ pid: 4242, command: `claude -p --resume ${HELD_ID}` }],
  });
  expect(result.exitCode).not.toBe(0);
  expect(result.payload.reason).toContain("process 4242");
  expect(await exists(paths.stateDir)).toBe(true);
});

// Usefulness: after the atomic rename a new init can own a fresh lock at the original path, and
// the remove-state exit must not unlink that lock.
test("a fresh lock created after the rename survives the exit", async () => {
  const cwd = await newRunsRoot();
  const paths = await writeRunState(cwd, "finished");
  const withFreshInit = async (from, to) => {
    await rename(from, to);
    await mkdir(paths.stateDir, { recursive: true });
    await writeFile(
      paths.lockFile,
      JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }),
    );
  };
  const result = await removeState(cwd, { rename: withFreshInit });
  expect(result.exitCode).toBe(0);
  expect(result.payload.removed).toBe(true);
  expect(await exists(paths.lockFile)).toBe(true);
  expect(await exists(paths.stateDir)).toBe(true);
});

// Usefulness: a failed rename leaves the directory whole, so the command names the failure and a
// retry removes it.
test("a failed rename keeps the directory and a retry removes it", async () => {
  const cwd = await newRunsRoot();
  const paths = await writeRunState(cwd, "finished");
  const busyRename = async () => {
    const err = new Error("busy");
    err.code = "EBUSY";
    throw err;
  };
  const first = await removeState(cwd, { rename: busyRename });
  expect(first.exitCode).not.toBe(0);
  expect(first.payload.reason).toMatch(/retry/i);
  expect(await exists(paths.stateFile)).toBe(true);
  expect(await exists(paths.lockFile)).toBe(false);
  expect((await readdir(paths.root)).filter((name) => name.endsWith(".claim"))).toEqual([]);
  const second = await removeState(cwd);
  expect(second.exitCode).toBe(0);
  expect(second.payload.removed).toBe(true);
  expect(await exists(paths.stateDir)).toBe(false);
});

// Usefulness: a tombstone delete that fails partway must name the leftover and say a retry removes
// it, and the next call on the same --cwd removes that tombstone.
test("a failed tombstone delete names the leftover and a retry removes it", async () => {
  const cwd = await newRunsRoot();
  const paths = await writeRunState(cwd, "finished");
  let failed = false;
  const busyRemove = async (path, options) => {
    if (!failed) {
      failed = true;
      const err = new Error("busy");
      err.code = "EBUSY";
      throw err;
    }
    return rm(path, options);
  };
  const first = await removeState(cwd, { remove: busyRemove });
  expect(failed).toBe(true);
  expect(first.exitCode).not.toBe(0);
  expect(first.payload.reason).toMatch(/retry/i);
  expect(first.payload.reason).toContain(".removing-");
  expect(await exists(paths.stateDir)).toBe(false);
  const leftovers = (await readdir(paths.root)).filter((name) => name !== basename(paths.stateDir));
  expect(leftovers).toHaveLength(1);
  const second = await removeState(cwd);
  expect(second.exitCode).toBe(0);
  expect(second.payload.removed).toBe(true);
  expect(second.payload.tombstones).toEqual(leftovers);
  expect(await exists(join(paths.root, leftovers[0]))).toBe(false);
});

// Usefulness: a remover that inspected the directory before another removed it must not recreate
// an empty state directory when it acquires the lock.
test("a remover that inspected before another removed it leaves no directory", async () => {
  const cwd = await newRunsRoot();
  const paths = await writeRunState(cwd, "finished");
  let signalInspected;
  const inspected = new Promise((resolve) => {
    signalInspected = resolve;
  });
  let release;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  const blockingLstat = async (path, options) => {
    const entry = await lstat(path, options);
    signalInspected();
    await held;
    return entry;
  };
  const second = removeState(cwd, { lstat: blockingLstat });
  await inspected;
  const first = await removeState(cwd);
  expect(first.exitCode).toBe(0);
  expect(first.payload.removed).toBe(true);
  release();
  const result = await second;
  expect(result.exitCode).toBe(0);
  expect(result.payload).toMatchObject({ status: "ok", removed: false });
  expect(result.payload.reason).toMatch(/nothing to remove/i);
  expect(await exists(paths.stateDir)).toBe(false);
});

// Usefulness: remove-state must fail closed when the session holder check cannot read the process
// table, while init keeps its warn-and-proceed behavior.
test("a process-table read failure with recorded sessions keeps the directory", async () => {
  const cwd = await newRunsRoot();
  const paths = await writeRunState(cwd, "finished", {
    roles: { worker: { kind: "claude", sessionId: HELD_ID } },
  });
  const result = await removeState(cwd, {
    readProcessCommands: async () => {
      throw new ProcessReadError("unreadable");
    },
  });
  expect(result.exitCode).not.toBe(0);
  expect(result.payload).toMatchObject({ status: "kept", removed: false });
  expect(result.payload.reason).toMatch(/session holder check/);
  expect(result.payload.reason).toMatch(/process table could not be read/i);
  expect(await exists(paths.stateDir)).toBe(true);
});

// Usefulness: with no recorded Claude session, a process-table read failure cannot hide a holder
// id, so the decision is to remove.
test("a process-table read failure with no recorded session still removes", async () => {
  const cwd = await newRunsRoot();
  const paths = await writeRunState(cwd, "finished");
  const result = await removeState(cwd, {
    readProcessCommands: async () => {
      throw new ProcessReadError("unreadable");
    },
  });
  expect(result.exitCode).toBe(0);
  expect(result.payload.removed).toBe(true);
  expect(await exists(paths.stateDir)).toBe(false);
});

// Usefulness: the sweep deletes only a name that matches the exact tombstone format, so another
// same-key name is never taken for a leftover.
test("the tombstone sweep matches only the exact tombstone format", async () => {
  const cwd = await newRunsRoot();
  const paths = statePaths({ cwd });
  const key = basename(paths.stateDir);
  const exact = `.removing-${key}-0123456789abcdef`;
  const decoys = [
    `.removing-${key}-0123456789abcdef0`,
    `.removing-${key}-0123456789abcde`,
    `.removing-${key}-0123456789abcdeG`,
    `.removing-${key}-not-a-tombstone`,
  ];
  await mkdir(join(paths.root, exact));
  for (const decoy of decoys) {
    await mkdir(join(paths.root, decoy));
  }
  const result = await removeState(cwd);
  expect(result.exitCode).toBe(0);
  expect(result.payload.tombstones).toEqual([exact]);
  expect(await exists(join(paths.root, exact))).toBe(false);
  for (const decoy of decoys) {
    expect(await exists(join(paths.root, decoy)), decoy).toBe(true);
  }
});

// Usefulness: two overlapping retries must not both report the same tombstone, so the sweep
// claims each tombstone atomically before the delete.
test("two overlapping retries claim one tombstone once", async () => {
  const cwd = await newRunsRoot();
  const paths = statePaths({ cwd });
  const name = `.removing-${basename(paths.stateDir)}-0123456789abcdef`;
  await mkdir(join(paths.root, name));
  let arrived = 0;
  let release;
  const both = new Promise((resolve) => {
    release = resolve;
  });
  const barriered = async () => {
    arrived += 1;
    if (arrived === 2) release();
    await both;
    return readdir(paths.root);
  };
  const [a, b] = await Promise.all([
    removeState(cwd, { readdir: barriered }),
    removeState(cwd, { readdir: barriered }),
  ]);
  expect([a.exitCode, b.exitCode]).toEqual([0, 0]);
  expect([...(a.payload.tombstones ?? []), ...(b.payload.tombstones ?? [])]).toEqual([name]);
  expect([a, b].filter((result) => result.payload.removed === true)).toHaveLength(1);
  expect(
    [a, b].filter((result) => /nothing to remove/i.test(result.payload.reason ?? "")),
  ).toHaveLength(1);
  expect(await exists(join(paths.root, name))).toBe(false);
});

// Usefulness: a crash between the tombstone delete and the claim release leaves a claim with no
// tombstone, and nothing else deletes it, so the sweep must remove a dead owner's orphan claim.
test("a stale orphan claim with no tombstone is removed", async () => {
  const cwd = await newRunsRoot();
  const paths = statePaths({ cwd });
  const name = `.removing-${basename(paths.stateDir)}-0123456789abcdef`;
  const claim = join(paths.root, `${name}.claim`);
  await writeClaim(claim, await deadPid());
  const result = await removeState(cwd);
  expect(result.exitCode).toBe(0);
  expect(await exists(join(paths.root, name))).toBe(false);
  expect(await exists(claim)).toBe(false);
});

// Usefulness: a claim whose owner still runs belongs to that owner, so the sweep must keep it
// unchanged even when its tombstone is gone.
test("a live orphan claim is kept", async () => {
  const cwd = await newRunsRoot();
  const paths = statePaths({ cwd });
  const claim = join(paths.root, `.removing-${basename(paths.stateDir)}-0123456789abcdef.claim`);
  const owner = await writeClaim(claim, process.pid);
  const result = await removeState(cwd);
  expect(result.exitCode).toBe(0);
  expect(await readFile(claim, "utf8")).toBe(owner);
});

// Usefulness: a claim that cannot be unlinked is left for a later call, so the run must stay
// successful and warn that the claim stays.
test("a failed orphan claim release warns and keeps the run successful", async () => {
  const cwd = await newRunsRoot();
  const paths = statePaths({ cwd });
  const name = `.removing-${basename(paths.stateDir)}-0123456789abcdef`;
  const claim = join(paths.root, `${name}.claim`);
  await writeClaim(claim, await deadPid());
  const failingRemove = async (path, options) => {
    if (path === claim) {
      throw Object.assign(new Error("busy"), { code: "EPERM" });
    }
    return rm(path, options);
  };
  const logs = captureWarnings();
  try {
    const result = await removeState(cwd, { remove: failingRemove });
    expect(result.exitCode).toBe(0);
    expect(result.payload).toMatchObject({ status: "ok", removed: false });
    expect(
      logs.warnings.some(
        (line) =>
          line.includes(basename(claim)) && line.includes("EPERM") && line.includes("later call"),
      ),
    ).toBe(true);
    expect(await exists(claim)).toBe(true);
  } finally {
    logs.restore();
  }
});

// Usefulness: a tombstone lookup that fails for another reason cannot prove the tombstone absent, so
// the sweep must keep the claim and warn instead of removing it.
test("a failed tombstone lookup warns and keeps the orphan claim", async () => {
  const cwd = await newRunsRoot();
  const paths = statePaths({ cwd });
  const name = `.removing-${basename(paths.stateDir)}-0123456789abcdef`;
  const claim = join(paths.root, `${name}.claim`);
  const tombstone = join(paths.root, name);
  await writeClaim(claim, await deadPid());
  const failingLstat = async (path, options) => {
    if (path === tombstone) {
      throw Object.assign(new Error("denied"), { code: "EACCES" });
    }
    return lstat(path, options);
  };
  const logs = captureWarnings();
  try {
    const result = await removeState(cwd, { lstat: failingLstat });
    expect(result.exitCode).toBe(0);
    expect(result.payload).toMatchObject({ status: "ok", removed: false });
    expect(
      logs.warnings.some(
        (line) =>
          line.includes(basename(claim)) && line.includes("EACCES") && line.includes("later call"),
      ),
    ).toBe(true);
    expect(await exists(claim)).toBe(true);
  } finally {
    logs.restore();
  }
});

// Usefulness: the second lookup runs after the claim is acquired, so its failure must name the
// release of that claim, and the sweep must leave no lock of this process behind.
test("a failed second tombstone lookup warns that the acquired claim was released", async () => {
  const cwd = await newRunsRoot();
  const paths = statePaths({ cwd });
  const name = `.removing-${basename(paths.stateDir)}-0123456789abcdef`;
  const claim = join(paths.root, `${name}.claim`);
  const tombstone = join(paths.root, name);
  await writeClaim(claim, await deadPid());
  let lookups = 0;
  const failingSecondLookup = async (path, options) => {
    if (path === tombstone) {
      lookups += 1;
      if (lookups === 2) {
        throw Object.assign(new Error("denied"), { code: "EACCES" });
      }
    }
    return lstat(path, options);
  };
  const logs = captureWarnings();
  try {
    const result = await removeState(cwd, { lstat: failingSecondLookup });
    expect(result.exitCode).toBe(0);
    expect(result.payload).toMatchObject({ status: "ok", removed: false });
    const warning = logs.warnings.find((line) => line.includes(basename(claim)));
    expect(warning).toBeDefined();
    expect(warning).toContain("EACCES");
    expect(warning).toContain("released");
    expect(warning).not.toContain("stays");
    expect(await exists(claim)).toBe(false);
  } finally {
    logs.restore();
  }
});

// Usefulness: a failed release after a failed second lookup must report the claim as staying, so it
// emits one warning with both codes and never claims a release that did not happen.
test("a failed second lookup and release leaves one warning that the claim stays", async () => {
  const cwd = await newRunsRoot();
  const paths = statePaths({ cwd });
  const name = `.removing-${basename(paths.stateDir)}-0123456789abcdef`;
  const claim = join(paths.root, `${name}.claim`);
  const tombstone = join(paths.root, name);
  await writeClaim(claim, await deadPid());
  let lookups = 0;
  const failingSecondLookup = async (path, options) => {
    if (path === tombstone) {
      lookups += 1;
      if (lookups === 2) {
        throw Object.assign(new Error("denied"), { code: "EACCES" });
      }
    }
    return lstat(path, options);
  };
  const failingRemove = async (path, options) => {
    if (path === claim) {
      throw Object.assign(new Error("busy"), { code: "EBUSY" });
    }
    return rm(path, options);
  };
  const logs = captureWarnings();
  try {
    const result = await removeState(cwd, { lstat: failingSecondLookup, remove: failingRemove });
    expect(result.exitCode).toBe(0);
    expect(result.payload).toMatchObject({ status: "ok", removed: false });
    const warnings = logs.warnings.filter((line) => line.includes(basename(claim)));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("stays");
    expect(warnings[0]).toContain("EBUSY");
    expect(warnings[0]).toContain("EACCES");
    expect(warnings[0]).not.toContain("released");
    expect(await exists(claim)).toBe(true);
  } finally {
    logs.restore();
  }
});

// Usefulness: the tombstone pass owns a tombstone's claim, so the orphan sweep must leave a claim
// alone whenever the matching tombstone path exists in any form, here a regular file.
test("a claim whose tombstone path exists is left to the tombstone pass", async () => {
  const cwd = await newRunsRoot();
  const paths = statePaths({ cwd });
  const name = `.removing-${basename(paths.stateDir)}-0123456789abcdef`;
  await writeFile(join(paths.root, name), "not a tombstone directory\n", "utf8");
  const claim = join(paths.root, `${name}.claim`);
  await writeClaim(claim, await deadPid());
  const result = await removeState(cwd);
  expect(result.exitCode).toBe(0);
  expect(await readFile(join(paths.root, name), "utf8")).toBe("not a tombstone directory\n");
  expect(await exists(claim)).toBe(true);
});

// Usefulness: an entry with a claim name that is not a regular file is not a claim, so the sweep
// must keep it and must not recurse into it.
test("a directory with a claim name is kept", async () => {
  const cwd = await newRunsRoot();
  const paths = statePaths({ cwd });
  const claim = join(paths.root, `.removing-${basename(paths.stateDir)}-0123456789abcdef.claim`);
  await mkdir(claim);
  await writeFile(join(claim, "keep.txt"), "keep\n");
  const result = await removeState(cwd);
  expect(result.exitCode).toBe(0);
  expect(await readFile(join(claim, "keep.txt"), "utf8")).toBe("keep\n");
});

// Usefulness: lstat must decide the claim kind, so the symlink is kept; a stat-based follow would
// read its aged dead-owner target as a lock and unlink the link itself. Skips on Windows without the
// symlink privilege.
test("a symlink with a claim name is kept", async (ctx) => {
  const cwd = await newRunsRoot();
  const paths = statePaths({ cwd });
  const outside = await mkdtemp(join(tmpdir(), "role-remove-state-outside-"));
  roots.push(outside);
  const name = `.removing-${basename(paths.stateDir)}-0123456789abcdef`;
  const target = join(outside, `${name}.claim`);
  const targetText = await writeClaim(target, await deadPid());
  await utimes(target, new Date(0), new Date(0));
  const claim = join(paths.root, `${name}.claim`);
  await symlinkOrSkip(ctx, target, claim, "file");
  const result = await removeState(cwd);
  expect(result.exitCode).toBe(0);
  expect(await exists(claim)).toBe(true);
  expect(await readFile(target, "utf8")).toBe(targetText);
});

// Usefulness: a runs root reached through a link keeps the same containment after a remover
// removes the directory, so the CI short-name and /var forms do not turn a lost race into a keep.
test("a linked runs root still leaves no directory after a lost race", async (ctx) => {
  const realRoot = await mkdtemp(join(tmpdir(), "role-remove-state-real-"));
  roots.push(realRoot);
  const linkRoot = join(tmpdir(), `role-remove-state-link-${randomUUID().replaceAll("-", "")}`);
  roots.push(linkRoot);
  await symlinkOrSkip(ctx, realRoot, linkRoot, process.platform === "win32" ? "junction" : "dir");
  process.env.AGENT_LOOP_RUNS_ROOT = linkRoot;
  const cwd = join(linkRoot, "work-tree");
  const paths = await writeRunState(cwd, "finished");
  let signalInspected;
  const inspected = new Promise((resolve) => {
    signalInspected = resolve;
  });
  let release;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  const blockingLstat = async (path, options) => {
    const entry = await lstat(path, options);
    signalInspected();
    await held;
    return entry;
  };
  const second = removeState(cwd, { lstat: blockingLstat });
  await inspected;
  const first = await removeState(cwd);
  expect(first.exitCode).toBe(0);
  release();
  const result = await second;
  expect(result.exitCode).toBe(0);
  expect(result.payload.reason).toMatch(/nothing to remove/i);
  expect(await exists(paths.stateDir)).toBe(false);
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

// Usefulness: acceptance (ADR 0391) — remove-state deletes the excerpt subdirectory with the state.
test("remove-state removes an excerpt file beside the run state", async () => {
  const cwd = await newRunsRoot();
  const paths = await writeRunState(cwd, "halted");
  const excerptDir = join(paths.stateDir, "excerpts");
  await mkdir(excerptDir, { recursive: true });
  await writeFile(join(excerptDir, "worker-report-abc.txt"), "full text");
  const result = await removeState(cwd);
  expect(result.exitCode).toBe(0);
  expect(await exists(paths.stateDir)).toBe(false);
  expect(await exists(excerptDir)).toBe(false);
});
