import { readFile } from "node:fs/promises";
import { afterEach, expect, vi } from "vite-plus/test";

// Answers `git` from memory for the clean init fixture: these cases assert the session entry and
// state writes, never a Git result.
const gitDouble = vi.hoisted(() => ({ answer: null }));
// Records the storage calls in order and fails the state save on demand.
const storage = vi.hoisted(() => ({ order: [], failState: false }));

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
      return real.writeState(...args);
    },
  };
});

import { readState, statePaths } from "../../src/lib/runstate.mjs";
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

// Usefulness: a failed first state save must leave the entry already published and let a later
// init start over the absent state.
test("a failed state save keeps the published entry and allows a retry", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const paths = statePaths({ cwd: repo, parentSession: "parent-sess-1" });

  storage.failState = true;
  const failed = await executeRoleCommand(
    withRepo(dispatchArgv(INIT_OVERRIDES), repo),
    basicDeps(),
  );
  expect(failed.exitCode).toBe(1);
  expect(await exists(paths.sessionEntryFile)).toBe(true);
  expect((await readFile(paths.sessionEntryFile, "utf8")).trim()).toBe(paths.stateFile);
  expect(await readState(paths.stateFile)).toBeNull();

  storage.failState = false;
  const retry = await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), basicDeps());
  expect(retry.exitCode).toBe(0);
  const state = await readState(paths.stateFile);
  expect(state).toMatchObject({ lifecycle: "active", parentSession: "parent-sess-1" });
});
