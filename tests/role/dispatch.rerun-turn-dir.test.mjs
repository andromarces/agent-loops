import { existsSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vite-plus/test";

// Every removal of a turn directory fails, so each directory stays. No removal child starts.
vi.mock("../../src/lib/exec.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    execBounded: async (command, args, options) =>
      String(args[0]).endsWith("turn-tmpdir-remove.mjs")
        ? { exitCode: 1, stderr: "removal refused by the test" }
        : actual.execBounded(command, args, options),
  };
});

import { withTurnTmpdir } from "../../src/lib/turn-tmpdir.mjs";
import { executeRoleCommand } from "../../src/role/index.mjs";
import { removePath } from "../fs-helpers.mjs";
import { deadPid } from "../process-helpers.mjs";
import {
  basicDeps,
  cleanup,
  dispatchArgv,
  initRun,
  newRunRepo,
  readRepoState,
  REPORT,
  stdinPrompt,
  withRepo,
} from "./helpers.mjs";

const scratches = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const dir of scratches.splice(0)) await removePath(dir);
  await cleanup();
});

const useTmpRoot = (root) => {
  for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, root);
};

/**
 * Resumes a run whose first attempt finds its session missing and leaves its turn directory. The
 * rerun gets a private directory only when `rerunHasDir` is true. Returns the first record, the pid
 * of its child, and the stored state after the child of the rerun was recorded.
 */
async function rerunState({ rerunHasDir }) {
  const repo = await newRunRepo();
  const root = await mkdtemp(join(tmpdir(), "rerun-dir-"));
  scratches.push(root);
  const firstPid = await deadPid();
  let first = null;
  let during = null;
  const turn = (options, body) =>
    withTurnTmpdir(body, {
      onCreated: async (record) => {
        first ??= record;
        await options.onTurnTmpdir(record);
      },
    });
  const fake1 = {
    async run(role, _prompt, options) {
      if (!role.sessionId && during === null && first === null) {
        role.sessionId = "sess-1";
        return REPORT;
      }
      if (role.sessionId) {
        return turn(options, async () => {
          await options.onTurnChild(firstPid);
          throw Object.assign(new Error("no session"), { sessionMissing: true });
        });
      }
      if (!rerunHasDir) useTmpRoot(join(root, "missing"));
      return turn(options, async () => {
        await options.onTurnChild(process.pid);
        during = await readRepoState(repo);
        role.sessionId = "sess-2";
        return REPORT;
      });
    },
  };
  const agents = { ...basicDeps().agents, fake1 };
  await initRun(repo, { agents });
  vi.spyOn(console, "error").mockImplementation(() => {});
  useTmpRoot(root);
  const { payload } = await executeRoleCommand(withRepo(dispatchArgv(), repo), {
    agents,
    stdin: stdinPrompt,
  });
  expect(payload.status).toBe("ok");
  expect(existsSync(first.dir)).toBe(true);
  return { first, firstPid, during };
}

// Usefulness: ADR 0429 decision 2 for a rerun inside one dispatch. The second record must not drop
// the first. Not redundant: the other cases replace the record in a later dispatch.
test("a rerun with its own directory keeps the record of the first directory that stays", async () => {
  const { first, firstPid, during } = await rerunState({ rerunHasDir: true });

  expect(during.keptTurnTmpdirs).toEqual([
    expect.objectContaining({ dir: first.dir, child: expect.objectContaining({ pid: firstPid }) }),
  ]);
  expect(during.lastDispatch.turnTmpdir.dir).not.toBe(first.dir);
  expect(during.lastDispatch.turnTmpdir.child.pid).toBe(process.pid);
});

// Usefulness: ADR 0429 decision 3 for a rerun whose directory setup fails. The child of the rerun
// must not replace the child that decides the removal of the first directory.
test("a rerun with no directory never becomes the child of the first directory", async () => {
  const { first, firstPid, during } = await rerunState({ rerunHasDir: false });

  expect(during.keptTurnTmpdirs).toEqual([
    expect.objectContaining({ dir: first.dir, child: expect.objectContaining({ pid: firstPid }) }),
  ]);
  expect(during.lastDispatch.turnTmpdir).toBeUndefined();
});
