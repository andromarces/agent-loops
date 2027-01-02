import { expect, test } from "vite-plus/test";
import { workerPrompt } from "../../src/prompts/worker.mjs";
import { initialPrompt } from "../../src/prompts/orchestrator.mjs";

const FORK = {
  isFork: true,
  headBranch: "fix/contrib",
  headRepo: "4onv/agent-loops",
  remote: "fork",
};
const FORK_NO_REMOTE = {
  isFork: true,
  headBranch: "fix/contrib",
  headRepo: "4onv/agent-loops",
  remote: null,
};

// Usefulness: a fork run pushes to the fork remote with an explicit refspec and never to origin.
// First worker turn renders that rule with the contributor-credit rule.
test("first worker turn of a fork run pushes to the fork remote and keeps contributor commits", () => {
  const prompt = workerPrompt("do the task", true, null, {}, null, {
    pr: 2858,
    fork: FORK,
  }).replace(/\s+/g, " ");
  expect(prompt).toContain("git push -u fork fix/contrib");
  expect(prompt).not.toContain("git push -u origin");
  expect(prompt).toContain("Keep the contributor commits");
  expect(prompt).toContain("never amend, squash, rebase, or force push");
});

// Usefulness: a fork run with no matching remote makes no push but still commits on the head branch.
test("first worker turn of a fork run with no matching remote makes no push", () => {
  const prompt = workerPrompt("do the task", true, null, {}, null, {
    pr: 2858,
    fork: FORK_NO_REMOTE,
  }).replace(/\s+/g, " ");
  expect(prompt).toContain("Do not push");
  expect(prompt).toContain("4onv/agent-loops");
  expect(prompt).toContain("Commit on fix/contrib");
  expect(prompt).toContain("never amend, squash, rebase, or force push");
});

// Usefulness: a resumed fork turn repeats the push rule because the delta carries no other push rule.
test("resumed worker turn of a fork run repeats the fork push rule", () => {
  const prompt = workerPrompt("fix the finding", false, null, {}, null, {
    pr: 2858,
    fork: FORK,
  }).replace(/\s+/g, " ");
  expect(prompt).toContain("git push -u fork fix/contrib");
  expect(prompt).not.toContain("git push -u origin");
  expect(prompt).toContain("never amend, squash, rebase, or force push");
});

// Usefulness: a replaced-conversation rerun as a first turn renders the same fork push rule.
test("rerun-as-first worker turn of a fork run renders the fork push rule", () => {
  const task =
    "No task this turn. Reply with the single word OK and change nothing. The rules above apply to every later turn.";
  const prompt = workerPrompt(task, true, null, {}, null, { pr: 2858, fork: FORK }).replace(
    /\s+/g,
    " ",
  );
  expect(prompt).toContain("git push -u fork fix/contrib");
  expect(prompt).toContain("never amend, squash, rebase, or force push");
});

// Usefulness: the headless parent instructs its worker with the fork push rule and credit rule.
test("headless prompt of a fork run names the fork push and the contributor rule", () => {
  const prompt = initialPrompt({ task: "T", maxSteps: 5, pr: 2858, fork: FORK }).replace(
    /\s+/g,
    " ",
  );
  expect(prompt).toContain("git push -u fork fix/contrib");
  expect(prompt).toContain("never to `origin` or the base repository");
  expect(prompt).toContain("never amending, squashing, rebasing, or force pushing");
});

// Usefulness: a base-repository pull request gains no fork text, so its prompt stays byte-identical.
test("base-repository pull request prompt gains no fork text", () => {
  const base = workerPrompt("do the task", true, null, {}, null, { pr: 42 });
  const same = workerPrompt("do the task", true, null, {}, null, {
    pr: 42,
    fork: { isFork: false },
  });
  expect(same).toBe(base);
  expect(base).toContain("git push -u origin");
  const resumedBase = workerPrompt("fix", false, null, {}, null, { pr: 42 });
  const resumedSame = workerPrompt("fix", false, null, {}, null, {
    pr: 42,
    fork: { isFork: false },
  });
  expect(resumedSame).toBe(resumedBase);
  const headlessBase = initialPrompt({ task: "T", maxSteps: 5, pr: 42 });
  const headlessSame = initialPrompt({ task: "T", maxSteps: 5, pr: 42, fork: { isFork: false } });
  expect(headlessSame).toBe(headlessBase);
});

// Usefulness: a --worker-no-shell fork prompt carries no push text.
test("no-shell fork worker prompt carries no push text", () => {
  const prompt = workerPrompt("do the task", true, null, {}, null, {
    pr: 2858,
    workerNoShell: true,
    fork: FORK,
  });
  expect(prompt).not.toContain("git push -u fork");
  expect(prompt).not.toContain("Do not push");
  const resumed = workerPrompt("fix", false, null, {}, null, {
    pr: 2858,
    workerNoShell: true,
    fork: FORK,
  });
  expect(resumed).not.toContain("git push -u fork");
  const headless = initialPrompt({
    task: "T",
    maxSteps: 5,
    pr: 2858,
    workerNoShell: true,
    fork: FORK,
  });
  expect(headless).not.toContain("git push -u fork");
});
