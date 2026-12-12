import { mkdir, readFile } from "node:fs/promises";
import { afterEach, expect, vi } from "vite-plus/test";

// Answers `git` from memory for the clean init fixture: these cases assert the session entry and
// state writes, never a Git result.
const gitDouble = vi.hoisted(() => ({ answer: null }));
// Records the storage calls in order and fails the state save on demand.
const storage = vi.hoisted(() => ({ order: [], failState: false, failAfterState: false }));

vi.mock("execa", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    execa: (command, args, options) =>
      gitDouble.answer && command === "git"
        ? gitDouble.answer(command, args, options)
        : real.execa(command, args, options),
  };
});

vi.mock("../../src/lib/runstate.mjs", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    writeSessionEntry: async (...args) => {
      storage.order.push("entry");
      return real.writeSessionEntry(...args);
    },
    writeState: async (...args) => {
      storage.order.push("state");
      if (storage.failState) {
        throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
      }
      const result = await real.writeState(...args);
      if (storage.failAfterState) {
        throw Object.assign(new Error("after the save"), { code: "EIO" });
      }
      return result;
    },
  };
});

import { readState, statePaths, writeSessionEntry, writeState } from "../../src/lib/runstate.mjs";
import { executeRoleCommand } from "../../src/role/index.mjs";
import { exists } from "../fs-helpers.mjs";
import {
  basicDeps,
  cleanup,
  dispatchArgv,
  INIT_OVERRIDES,
  newCleanRunRepo,
  withRepo,
} from "./helpers.mjs";
import { createBarrierTest } from "../barrier-helpers.mjs";

const test = createBarrierTest();

afterEach(async () => {
  storage.order.length = 0;
  storage.failState = false;
  storage.failAfterState = false;
  gitDouble.answer = null;
  await cleanup();
});

// Usefulness: the guard reads without the session lock, so an active state must never be visible
// before its entry.
test("init publishes the session entry before the active state", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const paths = statePaths({ cwd: repo, parentSession: "parent-sess-1" });

  const result = await executeRoleCommand(
    withRepo(dispatchArgv(INIT_OVERRIDES), repo),
    basicDeps(),
  );

  expect(result.exitCode).toBe(0);
  const entryAt = storage.order.indexOf("entry");
  const stateAt = storage.order.indexOf("state");
  expect(entryAt).toBeGreaterThanOrEqual(0);
  expect(stateAt).toBeGreaterThan(entryAt);
  expect(await readState(paths.stateFile)).not.toBeNull();
});

// Usefulness: a failed first state save must roll back the entry this init newly published and
// prune the directory, so a later init starts clean.
test("a failed state save rolls back the new entry and allows a retry", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const paths = statePaths({ cwd: repo, parentSession: "parent-sess-1" });

  storage.failState = true;
  const failed = await executeRoleCommand(
    withRepo(dispatchArgv(INIT_OVERRIDES), repo),
    basicDeps(),
  );
  expect(failed.exitCode).toBe(1);
  expect(await exists(paths.sessionEntryFile)).toBe(false);
  expect(await exists(paths.sessionRunsDir)).toBe(false);
  expect(await readState(paths.stateFile)).toBeNull();

  storage.failState = false;
  const retry = await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), basicDeps());
  expect(retry.exitCode).toBe(0);
  const state = await readState(paths.stateFile);
  expect(state).toMatchObject({ lifecycle: "active", parentSession: "parent-sess-1" });
});

// Usefulness: a state that committed before the error needs its registration, so the rollback
// must keep that entry.
test("a committed active state keeps its registration", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const paths = statePaths({ cwd: repo, parentSession: "parent-sess-1" });

  storage.failAfterState = true;
  const failed = await executeRoleCommand(
    withRepo(dispatchArgv(INIT_OVERRIDES), repo),
    basicDeps(),
  );
  expect(failed.exitCode).toBe(1);
  expect(await exists(paths.sessionEntryFile)).toBe(true);
  expect(await readState(paths.stateFile)).toMatchObject({
    lifecycle: "active",
    parentSession: "parent-sess-1",
  });
});

// Usefulness: a failed state save must preserve an entry that existed before the init, so a
// pre-existing registration is not discarded.
test("a failed state save preserves a pre-existing entry", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const paths = statePaths({ cwd: repo, parentSession: "parent-sess-1" });
  await mkdir(paths.stateDir, { recursive: true });
  await writeState(paths.stateFile, {
    cwd: repo,
    lifecycle: "finished",
    parentSession: "parent-sess-1",
  });
  await writeSessionEntry(paths.sessionEntryFile, paths.stateFile);

  storage.failState = true;
  const failed = await executeRoleCommand(
    withRepo(dispatchArgv(INIT_OVERRIDES), repo),
    basicDeps(),
  );
  expect(failed.exitCode).toBe(1);
  expect(await exists(paths.sessionEntryFile)).toBe(true);
  expect((await readFile(paths.sessionEntryFile, "utf8")).trim()).toBe(paths.stateFile);

  storage.failState = false;
  const retry = await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), basicDeps());
  expect(retry.exitCode).toBe(0);
  const state = await readState(paths.stateFile);
  expect(state).toMatchObject({ lifecycle: "active", parentSession: "parent-sess-1" });
});
