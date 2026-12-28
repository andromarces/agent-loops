import { expect, test, vi } from "vite-plus/test";

// Answers `git` from memory, so a case starts no `git` process.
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

import { runLoop } from "../src/runtime.mjs";
import { scripted } from "./agent-doubles.mjs";
import { removePath } from "./fs-helpers.mjs";
import { cleanRepoGit, createCleanRepoDir } from "./git-helpers.mjs";

const REPORT =
  "```agent-loop-report\n" +
  JSON.stringify({ conclusion: "done", why: "ok", blockers: "none" }) +
  "\n```";
const ACCEPT =
  "```agent-loop-report\n" +
  JSON.stringify({
    conclusion: "done",
    why: "ok",
    blockers: "none",
    checks: "ran",
    verdict: "accept",
  }) +
  "\n```";
const SUMMARY = { changed: "a", verified: "b", deferred: "c", notDone: "d", open: "e" };
const finish = JSON.stringify({ action: "finish", summary: SUMMARY });

// One gh double for the task issue read and the undeclared-PR read after a worker turn.
function issueGh(bodyRef, calls = []) {
  return async (args) => {
    calls.push(args.join(" "));
    if (args[0] === "issue" && args[1] === "view") {
      return {
        status: 0,
        stdout: JSON.stringify({
          body: bodyRef.body,
          url: "https://github.com/owner/repo/issues/2485",
        }),
        stderr: "",
      };
    }
    if (args[0] === "repo" && args[1] === "view") {
      return { status: 0, stdout: "owner/repo", stderr: "" };
    }
    if (args[0] === "pr" && args[1] === "list") {
      return { status: 0, stdout: "[]", stderr: "" };
    }
    return { status: 1, stdout: "", stderr: `unmatched: ${args.join(" ")}` };
  };
}

const roles = () => ({
  orchestrator: { kind: "orch", sessionId: null },
  worker: { kind: "work", sessionId: null },
  reviewer: { kind: "rev", sessionId: null },
});

// Usefulness: verifies an unchanged task issue adds no field and no rule to the parent prompt.
test("an unchanged task issue adds no taskIssueChanged rule", async () => {
  gitDouble.answer = cleanRepoGit;
  const repo = await createCleanRepoDir();
  try {
    const bodyRef = { body: "owner text" };
    const orch = scripted([JSON.stringify({ action: "run_worker", prompt: "go" }), finish]);
    const work = scripted([REPORT]);
    await runLoop({
      task: "Address #2485.",
      cwd: repo,
      maxSteps: 5,
      copyLocalFiles: false,
      gh: issueGh(bodyRef),
      roles: roles(),
      agents: { orch, work, rev: scripted([]) },
    });
    expect(orch.recorded[1].prompt).not.toContain("taskIssueChanged");
    expect(work.recorded[0].prompt).not.toContain("task issue body changed");
  } finally {
    gitDouble.answer = null;
    await removePath(repo);
  }
});

// Usefulness: verifies a change before the reviewer turn reaches the reviewer prompt and is
// reported in the parent result prompt.
test("a change before a reviewer turn reaches it and is reported", async () => {
  gitDouble.answer = cleanRepoGit;
  const repo = await createCleanRepoDir();
  try {
    const bodyRef = { body: "owner text" };
    const orch = scripted([
      JSON.stringify({ action: "run_worker", prompt: "go" }),
      () => {
        bodyRef.body = "owner changed the requirement";
        return JSON.stringify({ action: "run_reviewer", prompt: "review" });
      },
      finish,
    ]);
    const work = scripted([REPORT]);
    const rev = scripted([ACCEPT]);
    await runLoop({
      task: "Address #2485.",
      cwd: repo,
      maxSteps: 5,
      copyLocalFiles: false,
      gh: issueGh(bodyRef),
      roles: roles(),
      agents: { orch, work, rev },
    });
    expect(rev.recorded[0].prompt).toContain(
      "The task issue body changed since the last read. Read the live issue again before you act.",
    );
    expect(orch.recorded[2].prompt).toContain(
      '"taskIssueChanged":{"number":2485,"repo":"github.com/owner/repo"}',
    );
    expect(orch.recorded[2].prompt).toContain("dispatch a child to read the live issue body");
  } finally {
    gitDouble.answer = null;
    await removePath(repo);
  }
});

// Usefulness: verifies a gh-capable orchestrator CLI gets the rule to read the live issue itself.
test("a gh-capable orchestrator gets the rule to read the live issue itself", async () => {
  gitDouble.answer = cleanRepoGit;
  const repo = await createCleanRepoDir();
  try {
    const bodyRef = { body: "owner text" };
    const orch = scripted([
      JSON.stringify({ action: "run_worker", prompt: "go" }),
      () => {
        bodyRef.body = "owner changed the requirement";
        return JSON.stringify({ action: "run_reviewer", prompt: "review" });
      },
      finish,
    ]);
    const work = scripted([REPORT]);
    await runLoop({
      task: "Address #2485.",
      cwd: repo,
      maxSteps: 5,
      copyLocalFiles: false,
      gh: issueGh(bodyRef),
      roles: { ...roles(), orchestrator: { kind: "claude", sessionId: null } },
      agents: { claude: orch, work, rev: scripted([ACCEPT]) },
    });
    expect(orch.recorded[2].prompt).toContain("read the live issue body yourself");
    expect(orch.recorded[2].prompt).not.toContain("dispatch a child to read the live issue body");
  } finally {
    gitDouble.answer = null;
    await removePath(repo);
  }
});

// Usefulness: verifies a worker turn that edits the issue body reports the change, with no change
// line in its own prompt.
test("a change in a worker turn is reported with no child line", async () => {
  gitDouble.answer = cleanRepoGit;
  const repo = await createCleanRepoDir();
  try {
    const bodyRef = { body: "owner text" };
    const orch = scripted([JSON.stringify({ action: "run_worker", prompt: "go" }), finish]);
    const work = scripted([
      () => {
        bodyRef.body = "worker replaced text";
        return REPORT;
      },
    ]);
    await runLoop({
      task: "Address #2485.",
      cwd: repo,
      maxSteps: 5,
      copyLocalFiles: false,
      gh: issueGh(bodyRef),
      roles: roles(),
      agents: { orch, work, rev: scripted([]) },
    });
    expect(work.recorded[0].prompt).not.toContain("task issue body changed");
    expect(orch.recorded[1].prompt).toContain(
      '"taskIssueChanged":{"number":2485,"repo":"github.com/owner/repo"}',
    );
  } finally {
    gitDouble.answer = null;
    await removePath(repo);
  }
});

// Usefulness: verifies the post-turn read runs before the result event for a failed worker turn,
// so the event and the result prompt carry the same field.
test("a failed worker turn carries the field in its event and prompt", async () => {
  gitDouble.answer = cleanRepoGit;
  const repo = await createCleanRepoDir();
  try {
    const bodyRef = { body: "owner text" };
    const orch = scripted([JSON.stringify({ action: "run_worker", prompt: "go" }), finish]);
    const work = scripted([
      () => {
        bodyRef.body = "worker replaced text";
        return "not a report";
      },
    ]);
    const events = [];
    await runLoop({
      task: "Address #2485.",
      cwd: repo,
      maxSteps: 5,
      copyLocalFiles: false,
      gh: issueGh(bodyRef),
      roles: roles(),
      agents: { orch, work, rev: scripted([]) },
      onEvent: (event) => events.push(event),
    });
    const workerResult = events.find((event) => event.type === "result" && event.role === "worker");
    expect(workerResult.taskIssueChanged).toEqual({
      number: 2485,
      repo: "github.com/owner/repo",
    });
    expect(orch.recorded[1].prompt).toContain(
      '"taskIssueChanged":{"number":2485,"repo":"github.com/owner/repo"}',
    );
  } finally {
    gitDouble.answer = null;
    await removePath(repo);
  }
});

// Usefulness: verifies a cancel during the pre-turn issue read starts no child and uses no step.
test("a cancel in the pre-turn read starts no child and uses no step", async () => {
  gitDouble.answer = cleanRepoGit;
  const repo = await createCleanRepoDir();
  try {
    const bodyRef = { body: "owner text" };
    const controller = new AbortController();
    let reads = 0;
    const gh = async (args) => {
      if (args[0] === "issue" && args[1] === "view") {
        reads += 1;
        if (reads === 2) controller.abort();
        return {
          status: 0,
          stdout: JSON.stringify({
            body: bodyRef.body,
            url: "https://github.com/owner/repo/issues/2485",
          }),
          stderr: "",
        };
      }
      return { status: 1, stdout: "", stderr: "unmatched" };
    };
    const orch = scripted([JSON.stringify({ action: "run_worker", prompt: "go" })]);
    const work = scripted([REPORT]);
    const events = [];
    await expect(
      runLoop({
        task: "Address #2485.",
        cwd: repo,
        maxSteps: 5,
        copyLocalFiles: false,
        gh,
        signal: controller.signal,
        roles: roles(),
        agents: { orch, work, rev: scripted([]) },
        onEvent: (event) => events.push(event),
      }),
    ).rejects.toMatchObject({ isCanceled: true });
    expect(work.recorded).toHaveLength(0);
    expect(
      events.filter((event) => event.type === "invocation" && event.role === "worker"),
    ).toEqual([]);
  } finally {
    gitDouble.answer = null;
    await removePath(repo);
  }
});

// Usefulness: verifies a cancel during the post-worker read writes a plain result event, drops a
// change found before the turn, and ends the run canceled.
test("a cancel in the post-worker read writes a plain result and ends canceled", async () => {
  gitDouble.answer = cleanRepoGit;
  const repo = await createCleanRepoDir();
  try {
    const bodyRef = { body: "owner text" };
    const controller = new AbortController();
    let reads = 0;
    const gh = async (args) => {
      if (args[0] === "issue" && args[1] === "view") {
        reads += 1;
        if (reads === 3) controller.abort();
        return {
          status: 0,
          stdout: JSON.stringify({
            body: bodyRef.body,
            url: "https://github.com/owner/repo/issues/2485",
          }),
          stderr: "",
        };
      }
      return { status: 1, stdout: "", stderr: "unmatched" };
    };
    const orch = scripted([
      () => {
        bodyRef.body = "owner changed the requirement";
        return JSON.stringify({ action: "run_worker", prompt: "go" });
      },
    ]);
    const work = scripted([REPORT]);
    const events = [];
    await expect(
      runLoop({
        task: "Address #2485.",
        cwd: repo,
        maxSteps: 5,
        copyLocalFiles: false,
        gh,
        signal: controller.signal,
        roles: roles(),
        agents: { orch, work, rev: scripted([]) },
        onEvent: (event) => events.push(event),
      }),
    ).rejects.toMatchObject({ isCanceled: true });
    // The change before the turn reached the worker prompt.
    expect(work.recorded[0].prompt).toContain("task issue body changed");
    const workerResult = events.find((event) => event.type === "result" && event.role === "worker");
    expect(workerResult).toBeDefined();
    expect(workerResult.taskIssueChanged).toBeUndefined();
    // No further orchestrator turn ran.
    expect(orch.recorded).toHaveLength(1);

    // A cancel after the event, in the later pull request lookup, keeps the event's field. The run
    // ends canceled before the parent gets a result prompt.
    bodyRef.body = "owner text";
    const controller2 = new AbortController();
    const gh2 = async (args) => {
      if (args[0] === "issue" && args[1] === "view") {
        return {
          status: 0,
          stdout: JSON.stringify({
            body: bodyRef.body,
            url: "https://github.com/owner/repo/issues/2485",
          }),
          stderr: "",
        };
      }
      return { status: 1, stdout: "", stderr: "unmatched" };
    };
    const orch2 = scripted([
      () => {
        bodyRef.body = "owner changed again";
        return JSON.stringify({ action: "run_worker", prompt: "go" });
      },
      () => {
        throw Object.assign(new Error("canceled"), { isCanceled: true });
      },
    ]);
    const events2 = [];
    await expect(
      runLoop({
        task: "Address #2485.",
        cwd: repo,
        maxSteps: 5,
        copyLocalFiles: false,
        gh: gh2,
        signal: controller2.signal,
        roles: roles(),
        agents: { orch: orch2, work: scripted([REPORT]), rev: scripted([]) },
        onEvent: (event) => {
          events2.push(event);
          if (event.type === "result" && event.role === "worker") controller2.abort();
        },
      }),
    ).rejects.toMatchObject({ isCanceled: true });
    const keptResult = events2.find((event) => event.type === "result" && event.role === "worker");
    expect(keptResult.taskIssueChanged).toEqual({
      number: 2485,
      repo: "github.com/owner/repo",
    });
  } finally {
    gitDouble.answer = null;
    await removePath(repo);
  }
});
