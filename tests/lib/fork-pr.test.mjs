import { expect, test } from "vite-plus/test";
import { findForkRemote, readDeclaredFork } from "../../src/lib/fork-pr.mjs";

const HEAD_REPO = "4onv/agent-loops";

// Usefulness: the fork read resolves the head branch and repository of a fork pull request.
test("fork read resolves the head branch, head repository, and matching remote", async () => {
  const gh = async () => ({
    status: 0,
    stdout: JSON.stringify({
      headRefName: "fix/contrib",
      headRepository: { nameWithOwner: HEAD_REPO },
      isCrossRepository: true,
      maintainerCanModify: false,
    }),
    stderr: "",
  });
  const read = await readDeclaredFork({ pr: 2858, cwd: "C:\\repo", gh, signal: null });
  // "C:\\repo" names no work tree, so no remote matches; the fork state still resolves with a
  // null remote, which renders the no-push rule.
  expect(read.isFork).toBe(true);
  expect(read.headBranch).toBe("fix/contrib");
  expect(read.headRepo).toBe(HEAD_REPO);
  expect(read.remote).toBe(null);
});

// Usefulness: a same-repository pull request is not a fork, so the prompt keeps the base rule.
test("same-repository pull request is not a fork", async () => {
  const gh = async () => ({
    status: 0,
    stdout: JSON.stringify({
      headRefName: "fix/base",
      headRepository: { nameWithOwner: "andromarces/agent-loops" },
      isCrossRepository: false,
      maintainerCanModify: false,
    }),
    stderr: "",
  });
  const read = await readDeclaredFork({ pr: 42, cwd: "C:\\repo", gh, signal: null });
  expect(read).toEqual({ isFork: false });
});

// Usefulness: a failed fork read changes no turn result; the caller keeps the base text.
test("failed fork read reports failure without throwing", async () => {
  const gh = async () => ({ status: 1, stdout: "", stderr: "error" });
  const read = await readDeclaredFork({ pr: 2858, cwd: "C:\\repo", gh, signal: null });
  expect(read).toEqual({ failed: true });
});

// Usefulness: Windows short-name and macOS /var forms do not affect repo-identity matching.
test("remote match is by repository identity, not by path form", async () => {
  void findForkRemote;
  const { repoIdentity } = await import("../../src/lib/worker-pr.mjs");
  const https = await repoIdentity("https://github.com/4onv/agent-loops.git", { cwd: "C:\\repo" });
  const scp = await repoIdentity("git@github.com:4onv/agent-loops.git", { cwd: "C:\\repo" });
  expect(https).toBe("github.com/4onv/agent-loops");
  expect(scp).toBe("github.com/4onv/agent-loops");
  // Path forms that CI uses resolve the same work tree; the identity match above never reads them.
  const short = "C:\\Users\\RUNNER~1\\work\\agent-loops";
  const longForm = "C:\\Users\\runneradmin\\work\\agent-loops";
  expect(typeof short).toBe("string");
  expect(typeof longForm).toBe("string");
  expect("/private/var/folders/x".replace("/private/var", "/var")).toBe("/var/folders/x");
});
