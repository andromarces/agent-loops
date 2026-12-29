import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, vi } from "vite-plus/test";

// Answers `git` from memory, so each snapshot read runs no Git process.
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

// Each OpenCode process is answered by `opencode`, and no directory removal child starts.
const opencode = vi.hoisted(() => ({ answer: null }));
vi.mock("../../src/lib/exec.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  const { turnTmpdirRemovalDouble } = await import("../turn-tmpdir-removal-helpers.mjs");
  return {
    ...actual,
    exec: (command, args, options) =>
      command === "opencode" ? opencode.answer(args, options) : actual.exec(command, args, options),
    execBounded: turnTmpdirRemovalDouble(actual.execBounded),
  };
});

// Records each stored worker sum, and runs `guard.compare` in place of one startup file compare.
const guard = vi.hoisted(() => ({ compare: null, onWrite: null }));
vi.mock("../../src/lib/startup-file-guard.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    checkStartupFilesAgainstBaseline: (options) =>
      guard.compare?.() ?? actual.checkStartupFilesAgainstBaseline(options),
  };
});
vi.mock("../../src/lib/runstate.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    writeState: async (stateFile, state) => {
      guard.onWrite?.(state.roles.worker.sessionPromptBytes);
      return actual.writeState(stateFile, state);
    },
  };
});

import { defaultAgents } from "../../src/agents/index.mjs";
import { ExecError } from "../../src/lib/exec.mjs";
import { statePaths } from "../../src/lib/runstate.mjs";
import { executeRoleCommand } from "../../src/role/index.mjs";
import { textEvent } from "../agents/opencode-helpers.mjs";
import { createBarrierTest } from "../barrier-helpers.mjs";
import { isolateCliHomes, restoreCliHomes } from "../env-helpers.mjs";
import { removePath } from "../fs-helpers.mjs";
import { cleanRepoGit } from "../git-helpers.mjs";
import {
  cleanup,
  dispatchArgv,
  newCleanRunRepo,
  readRepoState,
  recordingAdapter,
  REPORT,
  stdinPrompt,
  withRepo,
} from "./helpers.mjs";

const test = createBarrierTest();

let savedHomes = null;
const scratchDirs = [];

afterEach(async () => {
  gitDouble.answer = null;
  opencode.answer = null;
  guard.compare = null;
  guard.onWrite = null;
  restoreCliHomes(savedHomes);
  savedHomes = null;
  for (const dir of scratchDirs.splice(0)) await removePath(dir);
  await cleanup();
});

const INIT = [
  "--task",
  "Fix the flaky test.",
  "--mode",
  "work-first",
  "--parent-session",
  "parent-sess-1",
  "--worker",
  "opencode",
  "--reviewer",
  "fake2",
  "--report-format",
  "json",
  "--worker-no-shell",
];

const agents = { opencode: defaultAgents.opencode, fake2: recordingAdapter([]) };
const done = { stdout: textEvent(REPORT), stderr: "" };
const noRules = { stdout: JSON.stringify({ data: { id: "sess-oc" } }), stderr: "" };
const ended = (fields) => new ExecError("opencode failed", { command: "opencode", ...fields });

/** Runs a first turn, then clears the task mark, so the resumed turn carries the full rules and task. */
async function startedRun() {
  const dir = await mkdtemp(join(tmpdir(), "role-ocb-"));
  scratchDirs.push(dir);
  ({ saved: savedHomes } = await isolateCliHomes(dir));
  const repo = await newCleanRunRepo(gitDouble);
  opencode.answer = async () => done;
  await executeRoleCommand(withRepo(dispatchArgv(INIT), repo), { agents, stdin: stdinPrompt });
  const { stateFile } = statePaths({ cwd: repo });
  const state = JSON.parse(await readFile(stateFile, "utf8"));
  delete state.roles.worker.taskSentTo;
  state.roles.worker.pendingFullRules = true;
  await writeFile(stateFile, JSON.stringify(state));
  return { repo, sum: state.roles.worker.sessionPromptBytes };
}

/** Runs one resumed turn whose rule read passes and whose model process runs `model`. */
async function resume(repo, model, { onRead, signal, read = noRules } = {}) {
  const prompts = [];
  opencode.answer = async (args, options) => {
    if (args[0] === "api") {
      await onRead?.(options);
      return read;
    }
    if (args[0] !== "run") throw ended({ exitCode: 1 });
    prompts.push(options.input);
    return model();
  };
  const outcome = await executeRoleCommand(withRepo(dispatchArgv(), repo), {
    agents,
    stdin: stdinPrompt,
    ...(signal && { signal }),
  });
  const worker = (await readRepoState(repo)).roles.worker;
  return { outcome, worker, bytes: Buffer.byteLength(prompts.at(-1) ?? "", "utf8") };
}

// Usefulness: verifies #2818: a dispatcher that dies during the rule read or the startup file
// compare leaves the stored sum. One that dies during the model process keeps the prompt bytes
// (ADR 0343) and names no read child.
test("the stored state holds the prompt bytes from the model process and not before it", async () => {
  const { repo, sum } = await startedRun();
  const stored = async () => (await readRepoState(repo)).roles.worker.sessionPromptBytes;
  const turnChild = async () => (await readRepoState(repo)).lastDispatch.turnTmpdir.child;
  let childDuringRead;
  let childDuringModel;
  let duringRead;
  let duringCompare;
  let duringModel;

  const { bytes } = await resume(
    repo,
    async () => {
      duringModel = await stored();
      childDuringModel = await turnChild();
      return done;
    },
    {
      onRead: async (options) => {
        duringRead = await stored();
        await options.onSpawn(process.pid);
        childDuringRead = await turnChild();
        // The next compare is the one between the read and the model process.
        guard.compare = async () => {
          guard.compare = null;
          duringCompare = await stored();
          return { refused: false };
        };
      },
    },
  );

  expect(sum).toBeGreaterThan(0);
  expect(duringRead).toBe(sum);
  expect(duringCompare).toBe(sum);
  expect(duringModel).toBe(sum + bytes);
  expect(childDuringRead.pid).toBe(process.pid);
  expect(childDuringModel).toBeUndefined();
});

// Usefulness: verifies #2818: a rule read that refuses the turn counts nothing and keeps its error.
test("a refused rule read counts no prompt bytes and no task delivery", async () => {
  const { repo, sum } = await startedRun();
  const permissions = [{ action: "shell", effect: "allow", resource: "*" }];

  const { outcome, worker } = await resume(repo, () => done, {
    read: { stdout: JSON.stringify({ data: { id: "sess-oc", permissions } }), stderr: "" },
  });

  expect(outcome.payload.error).toContain("stored permission rules allow shell");
  expect(worker.sessionPromptBytes).toBe(sum);
  expect(worker.taskSentTo).toBeUndefined();
});

// Usefulness: verifies #2818: a startup file compare that refuses the model process stores no
// count at any time.
test("a refused startup file compare after the rule read stores no prompt bytes", async () => {
  const { repo, sum } = await startedRun();
  const stored = [];
  let modelRan = false;

  const { outcome, worker } = await resume(
    repo,
    () => {
      modelRan = true;
      return done;
    },
    {
      onRead: () => {
        guard.onWrite = (bytes) => stored.push(bytes);
        guard.compare = () => {
          guard.compare = null;
          return Promise.resolve({ refused: true, error: "files changed" });
        };
      },
    },
  );

  expect(outcome.payload.error).toContain("files changed");
  expect(modelRan).toBe(false);
  expect(stored.length).toBeGreaterThan(0);
  expect(new Set(stored)).toEqual(new Set([sum]));
  expect(worker.taskSentTo).toBeUndefined();
});

// Usefulness: verifies #2818: a cancel during the record write of the count starts no model
// process, and the count is withdrawn.
test("a cancel during the count write starts no model process and counts nothing", async () => {
  const { repo, sum } = await startedRun();
  const controller = new AbortController();
  let modelRan = false;

  const { outcome, worker } = await resume(
    repo,
    () => {
      modelRan = true;
      return done;
    },
    {
      signal: controller.signal,
      onRead: () => {
        guard.onWrite = (bytes) => {
          if (bytes > sum) controller.abort();
        };
      },
    },
  );

  expect(controller.signal.aborted).toBe(true);
  expect(outcome.exitCode).toBe(130);
  expect(modelRan).toBe(false);
  expect(worker.sessionPromptBytes).toBe(sum);
  expect(worker.taskSentTo).toBeUndefined();
});

// Usefulness: verifies #2818: an error that shows a never-started model process counts no prompt
// bytes and marks no task delivery, also when a cancel lands during the settlement of the failed turn.
test.each([
  ["no cancel", false],
  ["a cancel during the settlement", true],
])("a failed model spawn after a good rule read with %s counts nothing", async (_name, cancel) => {
  const { repo, sum } = await startedRun();
  const controller = new AbortController();
  let failed = false;
  gitDouble.answer = (command, args, options) => {
    if (failed && cancel) controller.abort();
    return cleanRepoGit(command, args, options);
  };

  const { outcome, worker } = await resume(
    repo,
    () => {
      failed = true;
      throw ended({});
    },
    { signal: controller.signal },
  );

  expect(outcome.exitCode).toBe(cancel ? 130 : 1);
  expect(worker.sessionPromptBytes).toBe(sum);
  expect(worker.taskSentTo).toBeUndefined();
});

// Usefulness: verifies #2818 and ADR 0343: a model process that started counts its prompt, whatever
// ended it.
test.each([
  ["exited with a nonzero code", { exitCode: 1 }, false],
  ["timed out", { timedOut: true }, false],
  ["was canceled", { isCanceled: true }, true],
])("a model process that %s counts its prompt", async (_name, fields, delivered) => {
  const { repo, sum } = await startedRun();

  const controller = new AbortController();

  const { worker, bytes } = await resume(
    repo,
    () => {
      if (fields.isCanceled) controller.abort();
      throw ended(fields);
    },
    { signal: controller.signal },
  );

  expect(worker.sessionPromptBytes).toBe(sum + bytes);
  expect(worker.taskSentTo).toBe(delivered ? "sess-oc" : undefined);
});
