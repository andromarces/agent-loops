import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vite-plus/test";

// Answers `git` from memory for the test that switches it on (see `gitAbortingPostTurn` in
// git-helpers.mjs); every other test reaches the real `execa`.
const gitDouble = vi.hoisted(() => ({ answer: null }));
vi.mock("execa", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    execa: (command, args, options) =>
      gitDouble.answer
        ? gitDouble.answer(command, args, options)
        : real.execa(command, args, options),
  };
});
import { execa } from "execa";
import { MutationError } from "../src/lib/snapshot.mjs";
import { runProbeTurn } from "../src/child-turn.mjs";
import { runLoop } from "../src/runtime.mjs";
import { scripted } from "./agent-doubles.mjs";
import { removePath } from "./fs-helpers.mjs";
import {
  createCleanRepoDir,
  createTempRepo,
  gitAbortingPostTurn,
  cleanRepoGit,
} from "./git-helpers.mjs";

// Every case starts with a fresh double, also after a case that fails before its cleanup.
afterEach(() => {
  gitDouble.answer = null;
});

// Process: every case reads real Git state, because the mutation check and the status read are the
// assertion.
// 16. Usefulness: verifies reviewer mutation is detected, fatal, and does not revert changes.
test("reviewer mutation is detected and fatal", async () => {
  const repo = await createTempRepo();
  try {
    const orchReplies = [JSON.stringify({ action: "run_reviewer", prompt: "mutate" })];
    const reviewerAdapter = scripted([
      async () => {
        await writeFile(join(repo, "leak.txt"), "leak\n");
        return "done";
      },
    ]);

    await expect(
      runLoop({
        task: "Task 16",
        cwd: repo,
        maxSteps: 5,
        roles: {
          orchestrator: { kind: "orch", sessionId: null },
          worker: { kind: "work", sessionId: null },
          reviewer: { kind: "rev", sessionId: null },
        },
        agents: { orch: scripted(orchReplies), work: scripted([]), rev: reviewerAdapter },
      }),
    ).rejects.toThrow(MutationError);

    // No-revert rule: mutated file still exists on disk
    const s = await execa("git", ["status", "--porcelain"], { cwd: repo });
    expect(s.stdout).toContain("leak.txt");
  } finally {
    await removePath(repo);
  }
});

// 17. Usefulness: verifies orchestrator mutation is detected and fatal.
test("orchestrator mutation is detected and fatal", async () => {
  const repo = await createTempRepo();
  try {
    const orchAdapter = scripted([
      async () => {
        await writeFile(join(repo, "orch-leak.txt"), "leak\n");
        return JSON.stringify({ action: "run_worker", prompt: "go" });
      },
    ]);

    await expect(
      runLoop({
        task: "Task 17",
        cwd: repo,
        maxSteps: 5,
        roles: {
          orchestrator: { kind: "orch", sessionId: null },
          worker: { kind: "work", sessionId: null },
          reviewer: { kind: "rev", sessionId: null },
        },
        agents: { orch: orchAdapter, work: scripted([]), rev: scripted([]) },
      }),
    ).rejects.toThrow(MutationError);
  } finally {
    await removePath(repo);
  }
});

// 18. Usefulness: verifies mutation on failed turn prioritizes MutationError.
test("reviewer mutation on failed turn is fatal MutationError", async () => {
  const repo = await createTempRepo();
  try {
    const orchReplies = [JSON.stringify({ action: "run_reviewer", prompt: "mutate and throw" })];
    const reviewerAdapter = scripted([
      async () => {
        await writeFile(join(repo, "leak.txt"), "leak\n");
        throw new Error("inner error");
      },
    ]);

    await expect(
      runLoop({
        task: "Task 18",
        cwd: repo,
        maxSteps: 5,
        roles: {
          orchestrator: { kind: "orch", sessionId: null },
          worker: { kind: "work", sessionId: null },
          reviewer: { kind: "rev", sessionId: null },
        },
        agents: { orch: scripted(orchReplies), work: scripted([]), rev: reviewerAdapter },
      }),
    ).rejects.toThrow(MutationError);
  } finally {
    await removePath(repo);
  }
});

// 19. Usefulness: verifies reviewer mutation by commit is detected via <HEAD>.
test("reviewer mutation by commit is fatal MutationError", async () => {
  const repo = await createTempRepo();
  try {
    const orchReplies = [JSON.stringify({ action: "run_reviewer", prompt: "commit" })];
    const reviewerAdapter = scripted([
      async () => {
        await writeFile(join(repo, "init.txt"), "mutated commit\n");
        await execa("git", ["add", "init.txt"], { cwd: repo });
        await execa("git", ["commit", "-m", "illegal"], { cwd: repo });
        return "done";
      },
    ]);

    await expect(
      runLoop({
        task: "Task 19",
        cwd: repo,
        maxSteps: 5,
        roles: {
          orchestrator: { kind: "orch", sessionId: null },
          worker: { kind: "work", sessionId: null },
          reviewer: { kind: "rev", sessionId: null },
        },
        agents: { orch: scripted(orchReplies), work: scripted([]), rev: reviewerAdapter },
      }),
    ).rejects.toThrow(MutationError);
  } finally {
    await removePath(repo);
  }
});

// 20. Usefulness: verifies mutation during the orchestrator repair turn (first response malformed,
// repair turn writes a file) is fatal, so every orchestrator turn stays mutation-checked.
test("orchestrator mutation on repair turn is fatal MutationError", async () => {
  const repo = await createTempRepo();
  try {
    const orchAdapter = scripted([
      "malformed response with no JSON",
      async () => {
        await writeFile(join(repo, "repair-leak.txt"), "leak\n");
        return JSON.stringify({ action: "run_worker", prompt: "go" });
      },
    ]);

    await expect(
      runLoop({
        task: "Task 20",
        cwd: repo,
        maxSteps: 5,
        roles: {
          orchestrator: { kind: "orch", sessionId: null },
          worker: { kind: "work", sessionId: null },
          reviewer: { kind: "rev", sessionId: null },
        },
        agents: { orch: orchAdapter, work: scripted([]), rev: scripted([]) },
      }),
    ).rejects.toThrow(MutationError);
  } finally {
    await removePath(repo);
  }
});

// 21. Usefulness: verifies a reviewer-turn snapshot failure is fatal, not a recoverable child error.
test("reviewer snapshot failure is fatal when agent succeeds", async () => {
  const repo = await createTempRepo();
  try {
    const orchReplies = [JSON.stringify({ action: "run_reviewer", prompt: "break snapshot" })];
    const reviewerAdapter = scripted([
      async () => {
        await rm(join(repo, ".git"), { recursive: true, force: true });
        return "done";
      },
    ]);

    await expect(
      runLoop({
        task: "Task 21",
        cwd: repo,
        maxSteps: 5,
        roles: {
          orchestrator: { kind: "orch", sessionId: null },
          worker: { kind: "work", sessionId: null },
          reviewer: { kind: "rev", sessionId: null },
        },
        agents: { orch: scripted(orchReplies), work: scripted([]), rev: reviewerAdapter },
      }),
    ).rejects.toMatchObject({ name: "SnapshotError" });
  } finally {
    await removePath(repo);
  }
});

// 22. Usefulness: verifies a failed reviewer-turn snapshot wins over the agent error and attaches it as cause.
test("reviewer snapshot failure is fatal when agent also fails", async () => {
  const repo = await createTempRepo();
  try {
    const orchReplies = [JSON.stringify({ action: "run_reviewer", prompt: "break snapshot" })];
    const agentError = new Error("reviewer crashed");
    const reviewerAdapter = scripted([
      async () => {
        await rm(join(repo, ".git"), { recursive: true, force: true });
        throw agentError;
      },
    ]);

    await expect(
      runLoop({
        task: "Task 22",
        cwd: repo,
        maxSteps: 5,
        roles: {
          orchestrator: { kind: "orch", sessionId: null },
          worker: { kind: "work", sessionId: null },
          reviewer: { kind: "rev", sessionId: null },
        },
        agents: { orch: scripted(orchReplies), work: scripted([]), rev: reviewerAdapter },
      }),
    ).rejects.toMatchObject({
      name: "SnapshotError",
      cause: agentError,
    });
  } finally {
    await removePath(repo);
  }
});

// Usefulness: the resolved-model probe is a child turn, so a probe that changes the work tree halts with
// the same MutationError as any read-only turn, and a clean probe leaves the tree alone (#394).
test("a probe turn that changes the work tree is a fatal mutation", async () => {
  const repo = await createTempRepo();
  try {
    const state = { kind: "rev", sessionId: null };
    const seen = [];
    const clean = scripted([
      async (_state, _prompt, options) => {
        seen.push(options);
        return "OK";
      },
    ]);
    await runProbeTurn({ agents: { rev: clean }, state, roleName: "reviewer", cwd: repo });
    expect(seen[0]).toMatchObject({ readOnly: true, role: "reviewer", cwd: repo });

    // A continuation probe is read-only for every role, so a worker probe keeps the write guard.
    const worker = scripted([
      async (_state, _prompt, options) => {
        seen.push(options);
        return "OK";
      },
    ]);
    await runProbeTurn({
      agents: { rev: worker },
      state: { kind: "rev", sessionId: null },
      roleName: "worker",
      cwd: repo,
    });
    expect(seen[1]).toMatchObject({ readOnly: true, role: "worker", cwd: repo });

    const leak = scripted([
      async () => {
        await writeFile(join(repo, "probe-leak.txt"), "leak\n");
        return "OK";
      },
    ]);
    await expect(
      runProbeTurn({ agents: { rev: leak }, state, roleName: "reviewer", cwd: repo }),
    ).rejects.toThrow(MutationError);
  } finally {
    await removePath(repo);
  }
});

// Usefulness: issue #1376. A continuation probe is read-only on every adapter, so a CLI startup
// action cannot write to the work tree.
test("a continuation probe is read-only on every adapter", async () => {
  // The directory is not a repository: the probe's only Git reads are answered from memory, so
  // the case checks the option it passes and starts no `git` process.
  const repo = await createCleanRepoDir();
  gitDouble.answer = cleanRepoGit;
  try {
    for (const kind of ["claude", "codex", "agy", "opencode", "copilot", "muse"]) {
      const seen = [];
      const agent = {
        async run(_state, _prompt, options) {
          seen.push(options);
          return "OK";
        },
      };
      await runProbeTurn({
        agents: { [kind]: agent },
        state: { kind, sessionId: null },
        roleName: "worker",
        cwd: repo,
      });
      expect(seen[0]).toMatchObject({ readOnly: true });
    }
  } finally {
    gitDouble.answer = null;
    await removePath(repo);
  }
});

// Usefulness: verifies a cancel that lands during the post-turn snapshot of the resolved-model probe
// ends it as canceled, so `--continue-from` exits 130 and not on a probe that read as clean (#587).
test("a cancel during the probe post-turn snapshot ends the probe as canceled", async () => {
  const repo = await createTempRepo();
  const controller = new AbortController();
  const post = gitAbortingPostTurn(controller);
  gitDouble.answer = post.git;
  try {
    const rev = scripted([
      () => {
        post.arm();
        return "OK";
      },
    ]);
    await expect(
      runProbeTurn({
        agents: { rev },
        state: { kind: "rev", sessionId: null },
        roleName: "reviewer",
        cwd: repo,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ isCanceled: true });
    expect(post.fired).toBe(true);
  } finally {
    gitDouble.answer = null;
    await removePath(repo);
  }
});

// Usefulness: verifies an edit by the first orchestrator call that the rerun of a replaced
// conversation restores is still a fatal mutation, because each call is checked on its own
// (issue #396, ADR 0016).
test("an orchestrator edit restored by the replaced-conversation rerun is detected", async () => {
  const repo = await createTempRepo();
  try {
    const leak = join(repo, "orch-leak.txt");
    const calls = [];
    const orch = {
      async run(state, prompt) {
        calls.push(prompt);
        if (calls.length === 1) {
          state.sessionId = "orch-old";
          return JSON.stringify({ action: "run_worker", prompt: "go" });
        }
        if (calls.length === 2) {
          await writeFile(leak, "leak\n");
          state.sessionId = "replacement";
          state.conversationReplaced = true;
          return "no decision";
        }
        await rm(leak);
        return JSON.stringify({ action: "abort", reason: "restored" });
      },
    };

    await expect(
      runLoop({
        task: "Task",
        cwd: repo,
        maxSteps: 5,
        roles: {
          orchestrator: { kind: "orch", sessionId: null },
          worker: { kind: "work", sessionId: null },
          reviewer: { kind: "rev", sessionId: null },
        },
        agents: { orch, work: scripted(["done"]), rev: scripted([]) },
      }),
    ).rejects.toThrow(MutationError);
    expect(calls).toHaveLength(2);
  } finally {
    await removePath(repo);
  }
});
