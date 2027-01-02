import { expect, test } from "vite-plus/test";
import { workerPrompt } from "../../src/prompts/worker.mjs";

const fork = (overrides = {}) => ({
  isFork: true,
  headBranch: "fix/contrib",
  headRepo: "4onv/agent-loops",
  remote: "fork",
  ...overrides,
});

// Usefulness: a fork run pushes to the fork remote with an explicit refspec and never to a
// remote of the base repository, and keeps the contributor commits.
test("first worker turn of a fork run pushes to the fork remote and keeps contributor commits", () => {
  const prompt = workerPrompt("do the task", true, null, {}, null, {
    pr: 42,
    fork: fork(),
  }).replace(/\s+/g, " ");
  expect(prompt).toContain("git push -u fork fix/contrib");
  expect(prompt).toContain("to no remote of the base repository");
  expect(prompt).toContain("Keep the contributor commits");
  expect(prompt).toContain("never amend, squash, rebase, or force push");
});

// Usefulness: the matched remote name decides nothing: when it is `origin`, the rule names it.
test("fork rule names origin when origin is the matched remote", () => {
  const prompt = workerPrompt("do the task", true, null, {}, null, {
    pr: 42,
    fork: fork({ remote: "origin" }),
  }).replace(/\s+/g, " ");
  expect(prompt).toContain("git push -u origin fix/contrib");
});

// Usefulness: a fork run with no matching remote makes no push but still commits on the head branch.
test("first worker turn of a fork run with no matching remote makes no push", () => {
  const prompt = workerPrompt("do the task", true, null, {}, null, {
    pr: 42,
    fork: fork({ remote: null }),
  }).replace(/\s+/g, " ");
  expect(prompt).toContain("Do not push");
  expect(prompt).toContain("4onv/agent-loops");
  expect(prompt).toContain("Commit there");
  expect(prompt).toContain("never amend, squash, rebase, or force push");
});

// Usefulness: a resumed fork turn repeats the push rule because the delta carries no other push rule.
test("resumed worker turn of a fork run repeats the fork push rule", () => {
  const prompt = workerPrompt("fix the finding", false, null, {}, null, {
    pr: 42,
    fork: fork(),
  }).replace(/\s+/g, " ");
  expect(prompt).toContain("git push -u fork fix/contrib");
  expect(prompt).toContain("never amend, squash, rebase, or force push");
});

// Usefulness: a rerun-as-first worker turn renders the same fork push rule.
test("rerun-as-first worker turn of a fork run renders the fork push rule", () => {
  const task =
    "No task this turn. Reply with the single word OK and change nothing. The rules above apply to every later turn.";
  const prompt = workerPrompt(task, true, null, {}, null, {
    pr: 42,
    fork: fork(),
  }).replace(/\s+/g, " ");
  expect(prompt).toContain("git push -u fork fix/contrib");
  expect(prompt).toContain("never amend, squash, rebase, or force push");
});

// Usefulness: shell metacharacters in a branch name are quoted as one literal argument.
test("fork rule quotes a branch name with shell metacharacters", () => {
  const prompt = workerPrompt("do the task", true, null, {}, null, {
    pr: 42,
    fork: fork({ headBranch: "fix/qa&docs" }),
  }).replace(/\s+/g, " ");
  expect(prompt).toContain("git push -u fork 'fix/qa&docs'");
});

// Usefulness: a `$` in a branch name is quoted before any shell can expand it.
test("fork rule quotes a branch name with a dollar sign", () => {
  const prompt = workerPrompt("do the task", true, null, {}, null, {
    pr: 42,
    fork: fork({ headBranch: "fix/$release" }),
  }).replace(/\s+/g, " ");
  expect(prompt).toContain("git push -u fork 'fix/$release'");
});

// Usefulness: a single quote renders no push command, because no shell quotes it.
test("fork rule with a single quote in the branch name makes no push", () => {
  const prompt = workerPrompt("do the task", true, null, {}, null, {
    pr: 42,
    fork: fork({ headBranch: "fix/o'brien" }),
  }).replace(/\s+/g, " ");
  expect(prompt).not.toContain("git push -u");
  expect(prompt).toContain("Do not push with a command");
  expect(prompt).toContain("quote character");
});

// Usefulness: PowerShell reads a curly quote as a single quote, so it renders no push command.
test("fork rule with a curly quote in the branch name makes no push", () => {
  const prompt = workerPrompt("do the task", true, null, {}, null, {
    pr: 42,
    fork: fork({ headBranch: "fix/o\u2019brien" }),
  }).replace(/\s+/g, " ");
  expect(prompt).not.toContain("git push -u");
  expect(prompt).toContain("Do not push with a command");
  expect(prompt).toContain("quote character");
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
});

// Usefulness: a --worker-no-shell fork prompt carries no push text.
test("no-shell fork worker prompt carries no push text", () => {
  const prompt = workerPrompt("do the task", true, null, {}, null, {
    pr: 42,
    workerNoShell: true,
    fork: fork(),
  });
  expect(prompt).not.toContain("git push -u fork");
  expect(prompt).not.toContain("Do not push");
  const resumed = workerPrompt("fix", false, null, {}, null, {
    pr: 42,
    workerNoShell: true,
    fork: fork(),
  });
  expect(resumed).not.toContain("git push -u fork");
});
