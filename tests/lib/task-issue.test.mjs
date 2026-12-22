import { expect, test } from "vite-plus/test";
import { sha256 } from "../../src/lib/hash.mjs";
import {
  createTaskIssueTracker,
  readTaskIssueBody,
  taskIssueRef,
} from "../../src/lib/task-issue.mjs";

const reply = (value) => ({ status: 0, stdout: JSON.stringify(value), stderr: "" });
const bodyHash = (body) => sha256(body);

// Usefulness: verifies the first issue of the task resolves from a bare number or an issue URL, and
// a pull request reference or an issue-less task records nothing.
test("taskIssueRef resolves the first issue and ignores a pull request", () => {
  expect(taskIssueRef("Fix #1234 and #5678")).toEqual({ number: 1234, repo: null, host: null });
  expect(taskIssueRef("Fix https://github.com/owner/repo/issues/42")).toEqual({
    number: 42,
    repo: "owner/repo",
    host: "github.com",
  });
  expect(taskIssueRef("See https://github.com/owner/repo/pull/42")).toBeNull();
  expect(taskIssueRef("No issue here")).toBeNull();
  expect(taskIssueRef(null)).toBeNull();
});

// Usefulness: verifies the read is one bounded `gh issue view` that drops GH_REPO for a bare number
// and returns the repository and body hash, so the compare never depends on body text.
test("readTaskIssueBody reads the body and repo in one call", async () => {
  const calls = [];
  const gh = async (args, cwd, options) => {
    calls.push({ args, cwd, options });
    return reply({ body: "new text", url: "https://github.com/owner/repo/issues/7" });
  };
  const result = await readTaskIssueBody({
    ref: { number: 7, repo: null, host: null },
    cwd: "/repo",
    gh,
  });
  expect(result).toEqual({ number: 7, repo: "owner/repo", bodySha256: bodyHash("new text") });
  expect(calls).toHaveLength(1);
  expect(calls[0].args).toEqual(["issue", "view", "7", "--json", "body,url"]);
  expect(calls[0].options.dropEnv).toContain("GH_REPO");
});

// Usefulness: verifies an issue URL pins its repository and a pull request reply gives no field.
test("readTaskIssueBody pins a URL repository and refuses a pull request reply", async () => {
  const calls = [];
  const gh = async (args) => {
    calls.push(args);
    return reply({ body: "x", url: "https://github.com/owner/repo/pull/7" });
  };
  const result = await readTaskIssueBody({
    ref: { number: 7, repo: "owner/repo", host: "github.com" },
    cwd: "/repo",
    gh,
  });
  expect(result).toBeNull();
  expect(calls[0]).toContain("--repo");
  expect(calls[0]).toContain("owner/repo");
});

// Usefulness: verifies a failed read reports nothing, so it can neither replace the baseline nor
// claim that the body is unchanged.
test("readTaskIssueBody returns null on a failed read", async () => {
  const gh = async () => ({ status: 1, stdout: "", stderr: "no such issue" });
  expect(
    await readTaskIssueBody({ ref: { number: 7, repo: null, host: null }, cwd: "/repo", gh }),
  ).toBeNull();
});

// Usefulness: verifies a change before a turn and a change after a worker turn each report once,
// with the `when` value that tells them apart, and the first read only sets the baseline.
test("the tracker reports one edit once with its when value", async () => {
  let body = "one";
  const read = async () => ({ number: 1, repo: "o/r", bodySha256: bodyHash(body) });
  const stored = [];
  const tracker = createTaskIssueTracker({ ref: { number: 1 }, onChange: (b) => stored.push(b) });

  expect(await tracker.read("before", read)).toBe(false);
  expect(tracker.field()).toBeNull();
  expect(stored).toHaveLength(1);

  body = "two";
  expect(await tracker.read("before", read)).toBe(true);
  expect(tracker.field()).toEqual({ number: 1, repo: "o/r", when: "before-turn" });
  // A second read of the same body reports nothing, so one edit is one report.
  expect(await tracker.read("before", read)).toBe(false);
  expect(tracker.field().when).toBe("before-turn");

  body = "three";
  expect(await tracker.read("after", read)).toBe(true);
  expect(tracker.field().when).toBe("both");
});

// Usefulness: verifies a failed read keeps the baseline, and an unusable old baseline records no
// baseline instead of comparing across issues.
test("the tracker keeps its baseline on a failed read and ignores an old one", async () => {
  let body = "one";
  const read = async () => ({ number: 1, repo: "o/r", bodySha256: bodyHash(body) });
  const tracker = createTaskIssueTracker({
    ref: { number: 1 },
    baseline: { number: 2, repo: "o/r", bodySha256: bodyHash("other") },
  });
  expect(await tracker.read("before", read)).toBe(false);
  expect(tracker.baseline).toEqual({ number: 1, repo: "o/r", bodySha256: bodyHash("one") });

  expect(await tracker.read("before", async () => null)).toBe(false);
  body = "two";
  expect(await tracker.read("after", read)).toBe(true);
});
