import { expect, test } from "vite-plus/test";
import { bodyEditRulesNeeded } from "../../src/prompts/worker.mjs";
import { sha256 } from "../../src/lib/hash.mjs";
import { createTaskIssueTracker, readTaskIssue, taskIssueRefs } from "../../src/lib/task-issue.mjs";

const reply = (value) => ({ status: 0, stdout: JSON.stringify(value), stderr: "" });
const issue = (body, url) => reply({ body, url });
const bodyHash = (body) => sha256(body);

// Usefulness: verifies both reference forms come back in text order without duplicates, so a
// mixed task tracks the reference that the text names first.
test("taskIssueRefs keeps text order and drops duplicates", () => {
  expect(
    taskIssueRefs("See #7, then https://github.com/o/r/issues/9, then #7 again and #8."),
  ).toEqual([
    { number: 7, repo: null },
    { number: 9, repo: "github.com/o/r" },
    { number: 8, repo: null },
  ]);
});

// Usefulness: verifies the gate keeps its answer for a non-GitHub issue URL, which the tracker
// parser does not accept, so the shared pattern does not widen the gate.
test("bodyEditRulesNeeded stays unchanged for a non-GitHub issue URL", () => {
  expect(bodyEditRulesNeeded({ task: "Fix https://gitlab.com/owner/repo/issues/4" })).toBe(false);
  expect(bodyEditRulesNeeded({ task: "Fix https://github.com/owner/repo/issues/4" })).toBe(true);
});

// Usefulness: verifies a leading pull request reference is skipped and the next issue is tracked.
test("readTaskIssue skips a leading pull request reference", async () => {
  const calls = [];
  const gh = async (args) => {
    calls.push(args);
    const number = Number(args[2]);
    if (number === 5) return issue("pr body", "https://github.com/o/r/pull/5");
    return issue("issue body", "https://github.com/o/r/issues/6");
  };
  const refs = taskIssueRefs("See #5 and #6.");
  const read = await readTaskIssue({ refs, cwd: "/repo", gh });
  expect(read).toEqual({ number: 6, repo: "github.com/o/r", bodySha256: bodyHash("issue body") });
  expect(calls).toHaveLength(2);
});

// Usefulness: verifies a github.com URL read pins --repo github.com/<owner>/<repo>, so GH_HOST
// cannot redirect it, and a bare read keeps the work tree repository.
test("readTaskIssue pins a github.com URL and leaves a bare read to the work tree", async () => {
  const calls = [];
  const gh = async (args, cwd, options) => {
    calls.push({ args, options });
    return issue("text", "https://github.com/owner/repo/issues/7");
  };
  const urlRead = await readTaskIssue({
    refs: taskIssueRefs("Fix https://github.com/owner/repo/issues/7"),
    cwd: "/repo",
    gh,
  });
  expect(urlRead.repo).toBe("github.com/owner/repo");
  expect(calls[0].args).toEqual([
    "issue",
    "view",
    "7",
    "--json",
    "body,url",
    "--repo",
    "github.com/owner/repo",
  ]);

  const bareGh = async (args, cwd, options) => {
    calls.push({ args, options });
    return issue("text", "https://github.com/owner/repo/issues/8");
  };
  await readTaskIssue({ refs: taskIssueRefs("Fix #8"), cwd: "/repo", gh: bareGh });
  expect(calls[1].args).toEqual(["issue", "view", "8", "--json", "body,url"]);
  expect(calls[1].options.dropEnv).toContain("GH_REPO");
});

// Usefulness: verifies a failed read tracks nothing, so a failure never looks like an unchanged body.
test("readTaskIssue returns null on a failed read", async () => {
  const gh = async () => ({ status: 1, stdout: "", stderr: "no such issue" });
  expect(await readTaskIssue({ refs: taskIssueRefs("Fix #7"), cwd: "/repo", gh })).toBeNull();
});

// Usefulness: verifies a change reports once, the stored hash moves only on commit, and a
// dispatcher that died before the commit makes the next tracker report the change again.
test("the tracker keeps a change pending until it commits", async () => {
  let body = "one";
  const read = async () => ({ number: 1, repo: "github.com/o/r", bodySha256: bodyHash(body) });
  const tracker = createTaskIssueTracker();

  expect(await tracker.read(read)).toBe(false);
  expect(tracker.stored).toBeNull();
  body = "two";
  expect(await tracker.read(read)).toBe(true);
  expect(tracker.field()).toEqual({ number: 1, repo: "github.com/o/r" });
  // Not committed: a new dispatcher reads the old hash and reports the same edit again.
  const old = { number: 1, repo: "github.com/o/r", bodySha256: bodyHash("one") };
  const resumed = createTaskIssueTracker({ baseline: old });
  expect(await resumed.read(read)).toBe(true);
  expect(resumed.field()).toEqual({ number: 1, repo: "github.com/o/r" });

  tracker.commit();
  expect(tracker.stored).toEqual({
    number: 1,
    repo: "github.com/o/r",
    bodySha256: bodyHash("two"),
  });
  expect(tracker.field()).toBeNull();
  expect(await tracker.read(read)).toBe(false);
});

// Usefulness: verifies a moved issue takes its identity from the reply URL, reports no change
// when the body is the same, and stores the new identity at the settlement.
test("a moved issue stores the new identity and reports only a body change", async () => {
  const gh = async () => issue("same body", "https://github.com/new-owner/new-repo/issues/9");
  const stored = {
    number: 9,
    repo: "github.com/old-owner/old-repo",
    bodySha256: bodyHash("same body"),
  };
  const refs = [{ number: 9, repo: null }];
  const moved = await readTaskIssue({ refs, stored, cwd: "/repo", gh });
  expect(moved).toEqual({
    number: 9,
    repo: "github.com/new-owner/new-repo",
    bodySha256: bodyHash("same body"),
  });

  const tracker = createTaskIssueTracker({ baseline: stored });
  expect(await tracker.read(async () => moved)).toBe(false);
  expect(tracker.field()).toBeNull();
  tracker.commit();
  expect(tracker.stored.repo).toBe("github.com/new-owner/new-repo");
});
