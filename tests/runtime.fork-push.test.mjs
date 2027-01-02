import { expect, test, vi } from "vite-plus/test";

// Answers `git` from memory, with a fork remote on top of the clean repo answers.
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

import { runLoop } from "../src/runtime.mjs";
import { scripted } from "./agent-doubles.mjs";
import { removePath } from "./fs-helpers.mjs";
import { cleanRepoGit, createCleanRepoDir } from "./git-helpers.mjs";
import { prGateGh } from "./gh-doubles.mjs";
import { gateRoles, REVIEW_ACCEPT } from "./run-fixtures.mjs";

const HEAD = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const FORK_PUSH_URL = "https://github.com/4onv/agent-loops.git";

const WORKER_DONE =
  "```agent-loop-report\n" +
  JSON.stringify({ conclusion: "done", why: "tests pass", blockers: "none" }) +
  "\n```";

/** `git` answers with a `fork` remote on top of the clean repo answers. */
function forkGit() {
  return (command, args, options) => {
    if (command === "git" && args.length === 1 && args[0] === "remote") {
      return { exitCode: 0, stdout: "fork\n", stderr: "" };
    }
    if (
      command === "git" &&
      args[0] === "remote" &&
      args[1] === "get-url" &&
      args.at(-1) === "fork"
    ) {
      return { exitCode: 0, stdout: `${FORK_PUSH_URL}\n`, stderr: "" };
    }
    return cleanRepoGit(command, args, options);
  };
}

/** A `gh` double that answers the gate reads and fork pull request 42. */
function forkGh(head, calls) {
  const gate = prGateGh(head, calls);
  return async (args, cwd, options) => {
    if (args[0] === "pr" && args[1] === "view") {
      calls.push(args.join(" "));
      return {
        status: 0,
        stdout: JSON.stringify({
          headRefOid: head,
          baseRefName: "main",
          mergeStateStatus: "CLEAN",
          potentialMergeCommit: null,
          state: "OPEN",
          url: "https://github.com/owner/repo/pull/42",
          headRefName: "fix/contrib",
          headRepository: { nameWithOwner: "4onv/agent-loops" },
          isCrossRepository: true,
        }),
        stderr: "",
      };
    }
    return gate(args, cwd, options);
  };
}

const prViews = (calls) => calls.filter((key) => key.startsWith("pr view "));
const FORK_PUSH = "git push -u fork fix/contrib";
const CREDIT = "never amend, squash, rebase, or force push";
const RUN_WORKER_THEN_ABORT = [
  JSON.stringify({ action: "run_worker", prompt: "work" }),
  JSON.stringify({ action: "abort", reason: "stop" }),
];

// Usefulness: a fresh headless worker turn of a declared fork pull request names the fork push rule.
test("a fresh headless worker turn names the fork push rule", async () => {
  gitDouble.answer = forkGit();
  const repo = await createCleanRepoDir();
  const calls = [];
  const orch = scripted(RUN_WORKER_THEN_ABORT.map((reply) => reply));
  const work = scripted([WORKER_DONE]);
  const rev = scripted([REVIEW_ACCEPT]);
  try {
    await runLoop({
      task: "PR work: address issue 42 through PR 42.",
      cwd: repo,
      maxSteps: 5,
      pr: 42,
      requireCi: 42,
      copyLocalFiles: false,
      gh: forkGh(HEAD, calls),
      roles: gateRoles(),
      agents: { orch, work, rev },
    });
    expect(work.recorded[0].prompt).toContain(FORK_PUSH);
    expect(work.recorded[0].prompt).toContain(CREDIT);
    expect(prViews(calls)).toHaveLength(1);
  } finally {
    gitDouble.answer = null;
    await removePath(repo);
  }
});

// Usefulness: a continued headless run reads nothing at start and its first worker turn names the fork push rule.
test("a continued headless worker turn names the fork push rule", async () => {
  gitDouble.answer = forkGit();
  const repo = await createCleanRepoDir();
  const calls = [];
  const orch = scripted(RUN_WORKER_THEN_ABORT.map((reply) => reply));
  const work = scripted([WORKER_DONE]);
  const rev = scripted([REVIEW_ACCEPT]);
  try {
    await runLoop({
      task: "PR work: address issue 42 through PR 42.",
      cwd: repo,
      maxSteps: 5,
      continued: true,
      earlierPr: 42,
      copyLocalFiles: false,
      gh: forkGh(HEAD, calls),
      roles: gateRoles(),
      agents: { orch, work, rev },
    });
    expect(work.recorded[0].prompt).toContain(FORK_PUSH);
    expect(work.recorded[0].prompt).toContain(CREDIT);
    expect(prViews(calls)).toHaveLength(1);
  } finally {
    gitDouble.answer = null;
    await removePath(repo);
  }
});

// Usefulness: a gate-only headless worker turn names the fork push rule for its gated pull request.
test("a gate-only headless worker turn names the fork push rule", async () => {
  gitDouble.answer = forkGit();
  const repo = await createCleanRepoDir();
  const calls = [];
  const orch = scripted(RUN_WORKER_THEN_ABORT.map((reply) => reply));
  const work = scripted([WORKER_DONE]);
  const rev = scripted([REVIEW_ACCEPT]);
  try {
    await runLoop({
      task: "PR work: address issue 42 through PR 42.",
      cwd: repo,
      maxSteps: 5,
      requireCi: 42,
      copyLocalFiles: false,
      gh: forkGh(HEAD, calls),
      roles: gateRoles(),
      agents: { orch, work, rev },
    });
    expect(work.recorded[0].prompt).toContain(FORK_PUSH);
    expect(work.recorded[0].prompt).toContain(CREDIT);
    expect(prViews(calls)).toHaveLength(1);
  } finally {
    gitDouble.answer = null;
    await removePath(repo);
  }
});
