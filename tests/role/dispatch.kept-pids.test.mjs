import { spawn } from "node:child_process";
import { afterEach, expect, vi } from "vite-plus/test";
import { readProcessTableSync } from "../../src/lib/exec-tree.mjs";
import { statePaths, writeState } from "../../src/lib/runstate.mjs";
import { executeRoleCommand } from "../../src/role/index.mjs";
import { createBarrierTest } from "../barrier-helpers.mjs";
import { processExists } from "../process-helpers.mjs";
import {
  cleanup,
  dispatchArgv,
  INIT_OVERRIDES,
  newCleanRunRepo,
  readRepoState,
  recordingAdapter,
  stdinPrompt,
  withRepo,
} from "./helpers.mjs";

// Answers `git` from memory, because this case asserts a warning and a state field, never a Git
// result.
const gitDouble = vi.hoisted(() => ({ answer: null }));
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

// Records the target of each atomic write, so one dispatch counts its own state saves.
const stateWrites = vi.hoisted(() => ({ files: [] }));
vi.mock("../../src/lib/atomic-write.mjs", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    writeFileAtomic: (...args) => {
      stateWrites.files.push(String(args[0]));
      return real.writeFileAtomic(...args);
    },
  };
});

const test = createBarrierTest();
const IS_WINDOWS = process.platform === "win32";

afterEach(async () => {
  gitDouble.answer = null;
  stateWrites.files.length = 0;
  await cleanup();
});

// Usefulness: acceptance (#2288) — the next dispatch warns for a kept pid that is still alive.
// Process: the kept pid and its stamp come from one real child and the real process table.
test.skipIf(IS_WINDOWS)("the next dispatch warns for a kept pid that is still alive", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
  });
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const init = await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), {
      agents: { fake1: recordingAdapter([]), fake2: recordingAdapter([]) },
      stdin: stdinPrompt,
    });
    expect(init.exitCode).toBe(0);
    await vi.waitFor(() => expect(readProcessTableSync().get(child.pid)?.start).toBeDefined(), {
      timeout: 5000,
    });
    const start = readProcessTableSync().get(child.pid).start;
    const paths = statePaths({ cwd: repo });
    const state = await readRepoState(repo);
    state.roles.worker.keptTurnEndPids = [{ pid: child.pid, start }];
    await writeState(paths.stateFile, state);
    warn.mockClear();

    const result = await executeRoleCommand(withRepo(dispatchArgv(), repo), {
      agents: { fake1: recordingAdapter([]), fake2: recordingAdapter([]) },
      stdin: stdinPrompt,
    });
    expect(result.exitCode).toBe(0);
    const logged = warn.mock.calls.map((call) => String(call[0])).join("\n");
    expect(logged).toContain("pid " + child.pid);
    const after = await readRepoState(repo);
    expect(after.roles.worker.keptTurnEndPids).toEqual([{ pid: child.pid, start }]);
  } finally {
    warn.mockRestore();
    child.kill("SIGKILL");
    await vi.waitFor(() => expect(processExists(child.pid)).toBe(false), { timeout: 5000 });
  }
});

// Usefulness: acceptance (#2288) — an unchanged live kept set adds no state save of its own.
// Process: the kept pid and its stamp come from one real child and the real process table.
test.skipIf(IS_WINDOWS)(
  "an unchanged live kept set adds no state save at the dispatch boundary",
  async () => {
    const repo = await newCleanRunRepo(gitDouble);
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
    });
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const init = await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), {
        agents: { fake1: recordingAdapter([]), fake2: recordingAdapter([]) },
        stdin: stdinPrompt,
      });
      expect(init.exitCode).toBe(0);
      await vi.waitFor(() => expect(readProcessTableSync().get(child.pid)?.start).toBeDefined(), {
        timeout: 5000,
      });
      const start = readProcessTableSync().get(child.pid).start;
      const paths = statePaths({ cwd: repo });
      const state = await readRepoState(repo);
      state.roles.worker.keptTurnEndPids = [{ pid: child.pid, start }];
      await writeState(paths.stateFile, state);
      stateWrites.files.length = 0;

      const result = await executeRoleCommand(withRepo(dispatchArgv(), repo), {
        agents: { fake1: recordingAdapter([]), fake2: recordingAdapter([]) },
        stdin: stdinPrompt,
      });
      expect(result.exitCode).toBe(0);
      const saves = stateWrites.files.filter((file) => file === paths.stateFile).length;
      expect(saves).toBe(2);
      const after = await readRepoState(repo);
      expect(after.roles.worker.keptTurnEndPids).toEqual([{ pid: child.pid, start }]);
    } finally {
      warn.mockRestore();
      child.kill("SIGKILL");
      await vi.waitFor(() => expect(processExists(child.pid)).toBe(false), { timeout: 5000 });
    }
  },
);
