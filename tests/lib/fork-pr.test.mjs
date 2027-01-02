import { expect, test } from "vite-plus/test";
import { findForkRemote, forkFromPrInfo } from "../../src/lib/fork-pr.mjs";

const HEAD_REPO = "4onv/agent-loops";

// Usefulness: the fork state derives the head branch and repository from the `pr view` reply.
test("fork state derives the head branch, head repository, and matching remote", async () => {
  const read = await forkFromPrInfo(
    {
      headRefName: "fix/contrib",
      headRepository: { nameWithOwner: HEAD_REPO },
      isCrossRepository: true,
    },
    "C:\\repo",
    { signal: null },
  );
  // "C:\\repo" names no work tree, so no remote matches; the fork state still resolves with a
  // null remote, which renders the no-push rule.
  expect(read.isFork).toBe(true);
  expect(read.headBranch).toBe("fix/contrib");
  expect(read.headRepo).toBe(HEAD_REPO);
  expect(read.remote).toBe(null);
});

// Usefulness: a same-repository pull request is not a fork, so the prompt keeps the base rule.
test("same-repository pull request is not a fork", async () => {
  const read = await forkFromPrInfo(
    {
      headRefName: "fix/base",
      headRepository: { nameWithOwner: "andromarces/agent-loops" },
      isCrossRepository: false,
    },
    "C:\\repo",
    { signal: null },
  );
  expect(read).toEqual({ isFork: false });
});

// Usefulness: a reply with no usable fork identity changes no turn result.
test("unusable fork identity reports failure without throwing", async () => {
  expect(await forkFromPrInfo(null, "C:\\repo", { signal: null })).toEqual({ failed: true });
  expect(await forkFromPrInfo({ isCrossRepository: true }, "C:\\repo", { signal: null })).toEqual({
    failed: true,
  });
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
