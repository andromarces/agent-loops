import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, vi } from "vite-plus/test";

// Answers `git` from memory only for the reads that a case breaks. Every other command, and the
// reads of the other cases, reaches the real `execa`.
const gitDouble = vi.hoisted(() => ({ answer: null }));
vi.mock("execa", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    execa: (command, args, options) => {
      const answer =
        gitDouble.answer && command === "git" ? gitDouble.answer(command, args, options) : null;
      return answer ?? real.execa(command, args, options);
    },
  };
});

import { execa } from "execa";
import { executeRoleCommand } from "../../src/role/index.mjs";
import {
  cleanup,
  dispatchArgv,
  INIT_OVERRIDES,
  newRunRepo,
  readRepoState,
  recordingAdapter,
  stdinPrompt,
  withRepo,
  WORKER_REPLY,
} from "./helpers.mjs";
import { createBarrierTest } from "../barrier-helpers.mjs";

// Every test body runs through a body barrier (issue #943)
const test = createBarrierTest();

afterEach(async () => {
  gitDouble.answer = null;
  await cleanup();
});

const agents = (worker) => ({ fake1: recordingAdapter([worker]), fake2: recordingAdapter([]) });

/** A `gh` double that answers the repository and PR list reads of the worker envelope. */
function prListGh({ number, headRefOid }) {
  return async (args) => {
    if (args[0] === "repo" && args[1] === "view") {
      return { status: 0, stdout: "owner/repo https://github.com/owner/repo\n", stderr: "" };
    }
    if (args[0] === "pr" && args[1] === "list") {
      return {
        status: 0,
        stdout: JSON.stringify([{ number, headRefOid, isCrossRepository: false }]),
        stderr: "",
      };
    }
    throw new Error(`unexpected gh call: ${args.join(" ")}`);
  };
}

const headOf = async (repo) =>
  (await execa("git", ["rev-parse", "HEAD"], { cwd: repo })).stdout.trim();

// Usefulness: verifies requirement "a failing worker turn that commits before it fails reports
// that head and clean" (issue #2259): a crash after the commit otherwise hides the head and the
// clean state that the parent uses to route the next turn and to compare the PR head.
test("a failing worker turn that commits before it fails reports the head and the clean state", async () => {
  const repo = await newRunRepo();
  const worker = async (_state, _prompt, options) => {
    await writeFile(join(options.cwd, "init.txt"), "committed before the failure\n");
    await execa("git", ["commit", "-am", "commit before the failure"], { cwd: options.cwd });
    throw new Error("adapter failed after the commit");
  };

  const result = await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), {
    agents: agents(worker),
    stdin: stdinPrompt,
  });

  const committed = await headOf(repo);
  expect(result.exitCode).toBe(1);
  expect(result.payload).toMatchObject({ role: "worker", status: "error" });
  expect(result.payload.workTree).toEqual({ head: committed, clean: true });
  expect((await readRepoState(repo)).lastResult.workTree).toEqual({ head: committed, clean: true });
});

// Usefulness: verifies requirement "a failed worker turn carries the open PR of its branch" (issue
// #2259): the turn can push before it fails, and the parent reads the PR number from the envelope
// rather than from a further turn.
test("a failed worker turn carries the open PR of its branch", async () => {
  const repo = await newRunRepo();
  await execa("git", ["remote", "add", "origin", "https://github.com/owner/repo"], { cwd: repo });
  const head = "b".repeat(40);
  const worker = async () => {
    throw new Error("adapter failed after the push");
  };

  const result = await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), {
    agents: agents(worker),
    stdin: stdinPrompt,
    gh: prListGh({ number: 2259, headRefOid: head }),
  });

  const workTreePr = { number: 2259, head, repo: "github.com/owner/repo" };
  expect(result.exitCode).toBe(1);
  expect(result.payload.workTree.pr).toEqual(workTreePr);
  expect((await readRepoState(repo)).lastResult.workTree.pr).toEqual(workTreePr);
});

// Usefulness: verifies requirement "a canceled worker turn carries workTree" (issue #2259): a
// cancel ends the turn by a throw, and the parent reads the envelope and `lastResult` only.
test("a canceled worker turn carries the work tree state", async () => {
  const repo = await newRunRepo();
  const worker = async (_state, _prompt, options) => {
    await writeFile(join(options.cwd, "init.txt"), "left uncommitted\n");
    throw Object.assign(new Error("canceled"), { isCanceled: true });
  };

  const result = await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), {
    agents: agents(worker),
    stdin: stdinPrompt,
  });

  const unchanged = await headOf(repo);
  expect(result.exitCode).toBe(130);
  expect(result.payload.workTree).toEqual({ head: unchanged, clean: false });
  const state = await readRepoState(repo);
  expect(state.lifecycle).toBe("interrupted");
  expect(state.lastResult.workTree).toEqual({ head: unchanged, clean: false });
});

// Usefulness: verifies requirement "a failed post-turn read reports no workTree field" (issue
// #2259): an unreadable work tree is never reported as a clean or unchanged one.
test("a failed work tree read after a failed worker turn reports no work tree state", async () => {
  const repo = await newRunRepo();
  const worker = async () => {
    gitDouble.answer = (command, args) =>
      args[0] === "status"
        ? { exitCode: 128, stdout: "", stderr: "fatal: index file corrupt" }
        : undefined;
    throw new Error("adapter failed");
  };

  const result = await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), {
    agents: agents(worker),
    stdin: stdinPrompt,
  });

  expect(result.exitCode).toBe(1);
  expect(result.payload).toMatchObject({ role: "worker", status: "error" });
  expect(result.payload).not.toHaveProperty("workTree");
  expect((await readRepoState(repo)).lastResult).not.toHaveProperty("workTree");
});

// Usefulness: verifies requirement "a snapshot read that a cancel interrupts reports no workTree
// field, and never starts a second read" (issue #2259): a second read would report a tree state
// that the canceled read did not capture.
test("a canceled work tree read reports no workTree and starts no second snapshot", async () => {
  const repo = await newRunRepo();
  const controller = new AbortController();
  let statusCalls = 0;
  gitDouble.answer = (command, args) => {
    if (args[0] !== "status") return undefined;
    statusCalls += 1;
    if (statusCalls === 1) {
      controller.abort();
      throw Object.assign(new Error("canceled"), { isCanceled: true });
    }
    return undefined;
  };

  const result = await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), {
    agents: agents(async () => WORKER_REPLY),
    stdin: stdinPrompt,
    signal: controller.signal,
  });

  expect(result.exitCode).toBe(130);
  expect(statusCalls).toBe(1);
  expect(result.payload).not.toHaveProperty("workTree");
  const state = await readRepoState(repo);
  expect(state.lifecycle).toBe("interrupted");
  expect(state.lastResult).not.toHaveProperty("workTree");
});

// Usefulness: verifies requirement "a cancel of the PR read after a fatal worker error records the
// interrupted run" (issue #2259): ADR 0122 requires exit 130 and an interrupted lifecycle for a
// canceled turn, and the error that ended the turn is not the cancel itself.
test("a cancel of the PR read after a fatal worker error records the interrupted run", async () => {
  const repo = await newRunRepo();
  await execa("git", ["remote", "add", "origin", "https://github.com/owner/repo"], { cwd: repo });
  const controller = new AbortController();
  const calls = [];
  const gh = async (args) => {
    calls.push(args.join(" "));
    controller.abort();
    return { status: 0, stdout: "owner/repo https://github.com/owner/repo\n", stderr: "" };
  };
  const worker = async () => {
    throw Object.assign(new Error("mutation"), { name: "MutationError" });
  };

  const result = await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), {
    agents: agents(worker),
    stdin: stdinPrompt,
    gh,
    signal: controller.signal,
  });

  expect(calls.length).toBeGreaterThan(0);
  expect(result.exitCode).toBe(130);
  const state = await readRepoState(repo);
  expect(state.lifecycle).toBe("interrupted");
});

// Usefulness: verifies requirement "a canceled worker turn never starts the PR read" (issue #2259):
// a canceled turn carries no `pr`, and the cancel starts no Git or GitHub read.
test("a canceled worker turn starts no PR read", async () => {
  const repo = await newRunRepo();
  await execa("git", ["remote", "add", "origin", "https://github.com/owner/repo"], { cwd: repo });
  const calls = [];
  const gh = async (...call) => {
    calls.push(call);
    throw new Error("the PR read must not start for a canceled turn");
  };
  const worker = async () => {
    throw Object.assign(new Error("canceled"), { isCanceled: true });
  };

  const result = await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), {
    agents: agents(worker),
    stdin: stdinPrompt,
    gh,
  });

  expect(result.exitCode).toBe(130);
  expect(calls).toHaveLength(0);
  expect(result.payload.workTree).not.toHaveProperty("pr");
  const state = await readRepoState(repo);
  expect(state.lifecycle).toBe("interrupted");
  expect(state.lastResult.workTree).not.toHaveProperty("pr");
});
