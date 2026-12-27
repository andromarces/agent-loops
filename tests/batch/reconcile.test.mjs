import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execa } from "execa";
import { afterAll, beforeAll, expect, test, vi } from "vite-plus/test";
import { reconcileLoop } from "../../src/batch/reconcile.mjs";
import { createLoopWorkTree, git } from "../../src/batch/git.mjs";
import { createTempRepo } from "../git-helpers.mjs";
import { removePath } from "../fs-helpers.mjs";

const HEAD = "a".repeat(40);
const OTHER = "b".repeat(40);
const BRANCH = "batch/1/7";

// The fetch argument list of one branch, spelled out literally so the stubs stay an independent
// check. `--no-tags` follows no tag, `--refmap=` drops the configured mappings, and the explicit
// refspec names the remote-tracking ref.
const fetchKey = (branch) =>
  JSON.stringify([
    "fetch",
    "--no-tags",
    "--refmap=",
    "origin",
    `+refs/heads/${branch}:refs/remotes/origin/${branch}`,
  ]);

const loop = (overrides = {}) => ({
  issue: 7,
  pr: null,
  workTree: {
    path: "C:\\wt",
    canonicalPath: "C:\\wt",
    dev: "1",
    ino: "2",
    branch: BRANCH,
    ...overrides.workTree,
  },
  ...overrides,
});

function gitReplies(map) {
  return async (args) => {
    const reply = map[JSON.stringify(args)];
    if (reply === undefined) {
      return { exitCode: 1, stdout: "", stderr: `unexpected git ${args.join(" ")}` };
    }
    return {
      exitCode: reply[0],
      stdout: reply[1] ?? "",
      stderr: reply[2] ?? "",
      ...(reply[3] === undefined ? {} : { timedOut: reply[3] }),
      ...(reply[4] === undefined ? {} : { isCanceled: reply[4] }),
    };
  };
}

const loopWithBase = (base, overrides = {}) => ({
  ...loop(overrides),
  workTree: { ...loop().workTree, base },
});

const baseGit = (head = HEAD, extra = {}) => ({
  '["rev-parse","--abbrev-ref","HEAD"]': [0, BRANCH],
  '["rev-parse","HEAD"]': [0, head],
  '["status","--porcelain"]': [0, ""],
  '["status","--porcelain","--untracked-files=all"]': [0, ""],
  [fetchKey(BRANCH)]: [0, ""],
  '["rev-parse","--verify","--quiet","refs/remotes/origin/batch/1/7"]': [0, head],
  ...extra,
});

const ghReplies = ({
  pulls = [],
  issue = "OPEN",
  details = {},
  fail = false,
  references = [],
} = {}) => {
  return async (args) => {
    if (fail) return { status: 1, stdout: "", stderr: "gh failed" };
    if (args[0] === "pr" && args[1] === "list") {
      return { status: 0, stdout: JSON.stringify(pulls), stderr: "" };
    }
    if (args[0] === "pr" && args[1] === "view") {
      const value = details[args[2]];
      return value === undefined
        ? { status: 1, stdout: "", stderr: "not found" }
        : { status: 0, stdout: JSON.stringify(value), stderr: "" };
    }
    if (args[0] === "issue" && args[1] === "view") {
      return {
        status: 0,
        stdout: JSON.stringify({ state: issue, closedByPullRequestsReferences: references }),
        stderr: "",
      };
    }
    return { status: 1, stdout: "", stderr: `unexpected gh ${args.join(" ")}` };
  };
};

const deps = (gitMap) => ({
  git: gitReplies(gitMap),
  canonicalPath: async (path) => path,
  pathIdentity: async () => ({ dev: "1", ino: "2" }),
});

const openPull = {
  number: 5,
  state: "OPEN",
  headRefOid: HEAD,
  isCrossRepository: false,
  baseRefName: "main",
};

// Usefulness: one matching open pull request resumes through its required-check gate.
test("a matching open pull request resumes with --pr and --require-ci", async () => {
  const result = await reconcileLoop({
    loop: loop(),
    repo: "C:\\repo",
    base: "main",
    gh: ghReplies({ pulls: [openPull] }),
    deps: deps(baseGit()),
  });
  expect(result).toEqual({ status: "resume", reason: null, pr: 5 });
});

// Usefulness: a timed-out HEAD read that printed a commit id never resumes the loop. Not
// redundant: the read exits 0, so only the timeout refuses it.
test("a timed-out HEAD read with a printed commit id stops the loop", async () => {
  const result = await reconcileLoop({
    loop: loop(),
    repo: "C:\\repo",
    base: "main",
    gh: ghReplies({ pulls: [openPull] }),
    deps: deps(baseGit(HEAD, { '["rev-parse","HEAD"]': [0, HEAD, "", true] })),
  });
  expect(result).toEqual({
    status: "needs-owner",
    reason: "the work tree read failed: a Git read failed",
    pr: null,
  });
});

// Usefulness: another head never resumes as an uncertain write.
test("an open pull request with another head stops the loop", async () => {
  const result = await reconcileLoop({
    loop: loop(),
    repo: "C:\\repo",
    base: "main",
    gh: ghReplies({ pulls: [{ ...openPull, headRefOid: OTHER }] }),
    deps: deps(baseGit()),
  });
  expect(result).toMatchObject({ status: "needs-owner" });
  expect(result.reason).toContain("another head");
});

// Usefulness: more than one open pull request is ambiguous.
test("two open pull requests stop the loop", async () => {
  const result = await reconcileLoop({
    loop: loop(),
    repo: "C:\\repo",
    base: "main",
    gh: ghReplies({
      pulls: [openPull, { ...openPull, number: 6 }],
    }),
    deps: deps(baseGit()),
  });
  expect(result).toMatchObject({ status: "needs-owner" });
  expect(result.reason).toContain("more than one");
});

// Usefulness: one pull request list read resolves every pull request without a view per pull request.
test("one pull request list read resolves every pull request", async () => {
  let listReads = 0;
  let viewReads = 0;
  const gh = async (args) => {
    if (args[0] === "pr" && args[1] === "list") {
      listReads += 1;
      return {
        status: 0,
        stdout: JSON.stringify([openPull, { ...openPull, number: 6 }]),
        stderr: "",
      };
    }
    if (args[0] === "pr" && args[1] === "view") {
      viewReads += 1;
      return { status: 1, stdout: "", stderr: "unexpected pull request view" };
    }
    if (args[0] === "issue" && args[1] === "view") {
      return {
        status: 0,
        stdout: JSON.stringify({ state: "OPEN", closedByPullRequestsReferences: [] }),
        stderr: "",
      };
    }
    return { status: 1, stdout: "", stderr: `unexpected gh ${args.join(" ")}` };
  };
  const result = await reconcileLoop({
    loop: loop(),
    repo: "C:\\repo",
    base: "main",
    gh,
    deps: deps(baseGit()),
  });
  expect(result.reason).toContain("more than one");
  expect(listReads).toBe(1);
  expect(viewReads).toBe(0);
});

// Usefulness: a remote branch equal to the local head resumes without a pull request.
test("an equal remote head with no pull request resumes", async () => {
  const result = await reconcileLoop({
    loop: loop(),
    repo: "C:\\repo",
    base: "main",
    gh: ghReplies(),
    deps: deps(baseGit()),
  });
  expect(result).toEqual({ status: "resume", reason: null, pr: null });
});

// Usefulness: a local branch ahead of its remote with no pull request is not an uncertain write.
test("a local branch ahead of its remote resumes", async () => {
  const result = await reconcileLoop({
    loop: loop(),
    repo: "C:\\repo",
    base: "main",
    gh: ghReplies(),
    deps: deps(
      baseGit(HEAD, {
        '["rev-parse","--verify","--quiet","refs/remotes/origin/batch/1/7"]': [0, OTHER],
        [`["rev-list","--count","${OTHER}..${HEAD}"]`]: [0, "1"],
        [`["merge-base","--is-ancestor","${OTHER}","${HEAD}"]`]: [0, ""],
      }),
    ),
  });
  expect(result.status).toBe("resume");
});

// Usefulness: a diverged branch stops the loop and is never forced.
test("a diverged branch stops the loop", async () => {
  const result = await reconcileLoop({
    loop: loop(),
    repo: "C:\\repo",
    base: "main",
    gh: ghReplies(),
    deps: deps(
      baseGit(HEAD, {
        '["rev-parse","--verify","--quiet","refs/remotes/origin/batch/1/7"]': [0, OTHER],
        [`["rev-list","--count","${OTHER}..${HEAD}"]`]: [0, "1"],
        [`["merge-base","--is-ancestor","${OTHER}","${HEAD}"]`]: [1, ""],
      }),
    ),
  });
  expect(result).toMatchObject({ status: "needs-owner" });
  expect(result.reason).toContain("remote branch head differs");
});

// Usefulness: a closed-unmerged pull request is never reopened or replaced.
test("a closed-unmerged pull request stops the loop", async () => {
  const result = await reconcileLoop({
    loop: loop(),
    repo: "C:\\repo",
    base: "main",
    gh: ghReplies({
      pulls: [{ ...openPull, state: "CLOSED" }],
    }),
    deps: deps(baseGit()),
  });
  expect(result).toMatchObject({ status: "needs-owner" });
  expect(result.reason).toContain("closed without a merge");
});

// Usefulness: a missing work tree is never recreated.
test("a missing work tree stops the loop", async () => {
  const result = await reconcileLoop({
    loop: loop(),
    repo: "C:\\repo",
    base: "main",
    gh: ghReplies(),
    deps: { ...deps(baseGit()), pathIdentity: async () => null },
  });
  expect(result).toMatchObject({ status: "needs-owner" });
  expect(result.reason).toContain("missing");
});

// Usefulness: a failed read is never a pass.
test("a failed read stops the loop", async () => {
  const result = await reconcileLoop({
    loop: loop(),
    repo: "C:\\repo",
    base: "main",
    gh: ghReplies({ fail: true }),
    deps: deps(baseGit()),
  });
  expect(result).toMatchObject({ status: "needs-owner" });
});

// Usefulness: a merged pull request that holds the local head is a delivered success.
test("a merged pull request with no local work beyond its head succeeds", async () => {
  const result = await reconcileLoop({
    loop: loop(),
    repo: "C:\\repo",
    base: "main",
    gh: ghReplies({
      issue: "CLOSED",
      pulls: [{ ...openPull, state: "MERGED", mergeCommit: { oid: "c".repeat(40) } }],
    }),
    deps: deps(
      baseGit(HEAD, {
        [`["rev-list","--count","${HEAD}..${BRANCH}"]`]: [0, "0"],
      }),
    ),
  });
  expect(result).toEqual({ status: "succeeded", reason: null, pr: 5 });
});

// Usefulness: a merged pull request with extra local work is not a success.
test("a merged pull request with extra local work stops the loop", async () => {
  const result = await reconcileLoop({
    loop: loop(),
    repo: "C:\\repo",
    base: "main",
    gh: ghReplies({
      issue: "CLOSED",
      pulls: [{ ...openPull, state: "MERGED", mergeCommit: { oid: "c".repeat(40) } }],
    }),
    deps: deps(
      baseGit(HEAD, {
        [`["rev-list","--count","${HEAD}..${BRANCH}"]`]: [0, "2"],
      }),
    ),
  });
  expect(result).toMatchObject({ status: "needs-owner" });
  expect(result.reason).toContain("lacks a local commit");
});

// Usefulness: a closed issue with no merged pull request is not this loop's delivery.
test("a closed issue with no merged pull request stops the loop", async () => {
  const result = await reconcileLoop({
    loop: loop(),
    repo: "C:\\repo",
    base: "main",
    gh: ghReplies({ issue: "CLOSED", pulls: [openPull] }),
    deps: deps(baseGit()),
  });
  expect(result).toMatchObject({ status: "needs-owner" });
  expect(result.reason).toContain("no pull request of this branch is merged");
});

// Usefulness: a declared pull request that the read does not find is ambiguous.
test("a declared pull request that the read does not find stops the loop", async () => {
  const result = await reconcileLoop({
    loop: loop({ pr: 9 }),
    repo: "C:\\repo",
    base: "main",
    gh: ghReplies({ pulls: [openPull] }),
    deps: deps(baseGit()),
  });
  expect(result).toMatchObject({ status: "needs-owner" });
  expect(result.reason).toContain("declares pull request 9");
});

// Usefulness: an undeclared pull request that the read does not find is ambiguous.
test("an undeclared pull request that the read does not find stops the loop", async () => {
  const result = await reconcileLoop({
    loop: loop({ prUndeclared: 9 }),
    repo: "C:\\repo",
    base: "main",
    gh: ghReplies({ pulls: [openPull] }),
    deps: deps(baseGit()),
  });
  expect(result).toMatchObject({ status: "needs-owner" });
  expect(result.reason).toContain("undeclared pull request 9");
});

// Usefulness: a loop's own undeclared pull request never trips the another-branch exclusion.
test("a loop's own undeclared pull request does not trip the another-branch check", async () => {
  const result = await reconcileLoop({
    loop: loop({ prUndeclared: 5 }),
    repo: "C:\\repo",
    base: "main",
    gh: ghReplies({ pulls: [openPull], references: [{ number: 5 }] }),
    deps: deps(baseGit()),
  });
  expect(result).toEqual({ status: "resume", reason: null, pr: null });
});

// Usefulness: a pull request from another repository never fills the undeclared number.
test("a foreign pull request never fills the undeclared number", async () => {
  const result = await reconcileLoop({
    loop: loop(),
    repo: "C:\\repo",
    base: "main",
    gh: ghReplies({ pulls: [{ ...openPull, isCrossRepository: true }] }),
    deps: deps(baseGit()),
  });
  expect(result).toMatchObject({ status: "needs-owner", pr: null });
  expect(result.reason).toContain("fork");
});

// Usefulness: an open pull request on a dirty tree is not resumed.
test("a dirty work tree with an open pull request stops the loop", async () => {
  const result = await reconcileLoop({
    loop: loop(),
    repo: "C:\\repo",
    base: "main",
    gh: ghReplies({ pulls: [openPull] }),
    deps: deps(baseGit(HEAD, { '["status","--porcelain"]': [0, " M file.txt"] })),
  });
  expect(result).toMatchObject({ status: "needs-owner" });
  expect(result.reason).toContain("not clean");
});

// Usefulness: a failed remote-branch fetch is a read failure, never an absent branch.
test("a failed fetch stops the loop as needs-owner", async () => {
  const result = await reconcileLoop({
    loop: loop(),
    repo: "C:\\repo",
    base: "main",
    gh: ghReplies(),
    deps: deps(baseGit(HEAD, { [fetchKey(BRANCH)]: [1, "", "network down"] })),
  });
  expect(result).toMatchObject({ status: "needs-owner" });
  expect(result.reason).toContain("remote branch");
});

// Usefulness: a pull request of another branch that closes the issue is not this loop's delivery.
test("a pull request from another branch that closes the issue stops the loop", async () => {
  const result = await reconcileLoop({
    loop: loop(),
    repo: "C:\\repo",
    base: "main",
    gh: ghReplies({
      issue: "CLOSED",
      pulls: [openPull],
      references: [{ number: 9 }],
    }),
    deps: deps(baseGit()),
  });
  expect(result).toMatchObject({ status: "needs-owner" });
  expect(result.reason).toContain("9");
});

// Usefulness: a successful fetch followed by a failed ref read is still a failed read.
test("a failed remote-ref read stops the loop", async () => {
  const result = await reconcileLoop({
    loop: loop(),
    repo: "C:\\repo",
    base: "main",
    gh: ghReplies(),
    deps: deps(
      baseGit(HEAD, {
        '["rev-parse","--verify","--quiet","refs/remotes/origin/batch/1/7"]': [
          1,
          "",
          "reference is broken",
        ],
      }),
    ),
  });
  expect(result).toMatchObject({ status: "needs-owner" });
  expect(result.reason).toContain("remote branch");
});

// Usefulness: a loop with an attempt and no pull request resumes when a successful remote read
// confirms its branch absent and its clean head is its recorded base commit.
test("an absent remote branch after an attempt with no pull request resumes", async () => {
  const result = await reconcileLoop({
    loop: loopWithBase(HEAD, { attempts: 1 }),
    repo: "C:\\repo",
    base: "main",
    gh: ghReplies(),
    deps: deps(
      baseGit(HEAD, {
        [fetchKey(BRANCH)]: [1, "", "couldn't find remote ref"],
        '["ls-remote","--exit-code","--heads","origin","refs/heads/batch/1/7"]': [2, "", ""],
      }),
    ),
  });
  expect(result).toEqual({ status: "resume", reason: null, pr: null });
});

// Usefulness: a loop with an attempt and no pull request resumes when its clean head descends from
// its recorded base commit. Not redundant: it covers local commits that the branch never pushed.
test("an absent remote branch with local commits resumes", async () => {
  const result = await reconcileLoop({
    loop: loopWithBase(HEAD, { attempts: 1 }),
    repo: "C:\\repo",
    base: "main",
    gh: ghReplies(),
    deps: deps(
      baseGit(OTHER, {
        [fetchKey(BRANCH)]: [1, "", "couldn't find remote ref"],
        '["ls-remote","--exit-code","--heads","origin","refs/heads/batch/1/7"]': [2, "", ""],
        [`["merge-base","--is-ancestor","${HEAD}","${OTHER}"]`]: [0, ""],
      }),
    ),
  });
  expect(result).toEqual({ status: "resume", reason: null, pr: null });
});

// Usefulness: an absent remote branch never resumes a head that does not descend from the recorded
// base commit. Not redundant: it covers the head the accepted case does not allow.
test("an absent remote branch with another head stays needs-owner", async () => {
  const result = await reconcileLoop({
    loop: loopWithBase(HEAD, { attempts: 1 }),
    repo: "C:\\repo",
    base: "main",
    gh: ghReplies(),
    deps: deps(
      baseGit(OTHER, {
        [fetchKey(BRANCH)]: [1, "", "couldn't find remote ref"],
        '["ls-remote","--exit-code","--heads","origin","refs/heads/batch/1/7"]': [2, "", ""],
        [`["merge-base","--is-ancestor","${HEAD}","${OTHER}"]`]: [1, ""],
      }),
    ),
  });
  expect(result).toMatchObject({ status: "needs-owner" });
  expect(result.reason).toContain("base commit");
});

// Usefulness: an absent remote branch never resumes a dirty work tree that no task replacement
// stopped. Not redundant: the clean tree requirement is independent of the head ancestry check.
test("an absent remote branch on a dirty work tree stays needs-owner", async () => {
  const result = await reconcileLoop({
    loop: loopWithBase(HEAD, { attempts: 1 }),
    repo: "C:\\repo",
    base: "main",
    gh: ghReplies(),
    deps: deps(
      baseGit(HEAD, {
        '["status","--porcelain"]': [0, " M file.txt"],
        [fetchKey(BRANCH)]: [1, "", "couldn't find remote ref"],
        '["ls-remote","--exit-code","--heads","origin","refs/heads/batch/1/7"]': [2, "", ""],
      }),
    ),
  });
  expect(result).toMatchObject({ status: "needs-owner" });
  expect(result.reason).toContain("uncommitted changes");
});

// Usefulness: a loop that a task replacement stopped during a worker turn resumes with the
// uncommitted edits of that turn. Not redundant: it covers the one dirty tree the clean clause
// admits.
test("a task replacement during a worker turn resumes with uncommitted edits", async () => {
  const result = await reconcileLoop({
    loop: loopWithBase(HEAD, { attempts: 1, taskReplacementStopped: true }),
    repo: "C:\\repo",
    base: "main",
    gh: ghReplies(),
    deps: deps(
      baseGit(HEAD, {
        '["status","--porcelain"]': [0, " M file.txt"],
        '["status","--porcelain","--untracked-files=all"]': [0, " M file.txt"],
        [fetchKey(BRANCH)]: [1, "", "couldn't find remote ref"],
        '["ls-remote","--exit-code","--heads","origin","refs/heads/batch/1/7"]': [2, "", ""],
      }),
    ),
  });
  expect(result).toMatchObject({
    status: "resume",
    reason: null,
    pr: null,
    uncommitted: true,
  });
});

// Usefulness: a worker model refusal that left edits in its owned work tree resumes on the
// confirmed absent branch with those edits. Not redundant: it covers the refusal flag that the
// task-replacement flag does not.
test("a worker model refusal with uncommitted edits resumes on an absent branch", async () => {
  const result = await reconcileLoop({
    loop: loopWithBase(HEAD, { attempts: 1, workerRefusalEditsKept: true }),
    repo: "C:\\repo",
    base: "main",
    gh: ghReplies(),
    deps: deps(
      baseGit(HEAD, {
        '["status","--porcelain"]': [0, " M file.txt"],
        '["status","--porcelain","--untracked-files=all"]': [0, " M file.txt"],
        [fetchKey(BRANCH)]: [1, "", "couldn't find remote ref"],
        '["ls-remote","--exit-code","--heads","origin","refs/heads/batch/1/7"]': [2, "", ""],
      }),
    ),
  });
  expect(result).toMatchObject({
    status: "resume",
    reason: null,
    pr: null,
    uncommitted: true,
    uncommittedSource: "worker-refusal",
  });
});

// Usefulness: a worker model refusal with an open pull request and a dirty work tree resumes
// instead of repeating the clean-tree decision. Not redundant: it covers the open-PR path.
test("a worker model refusal with an open pull request and uncommitted edits resumes", async () => {
  const result = await reconcileLoop({
    loop: loopWithBase(HEAD, { attempts: 1, workerRefusalEditsKept: true }),
    repo: "C:\\repo",
    base: "main",
    gh: ghReplies({ pulls: [openPull] }),
    deps: deps(
      baseGit(HEAD, {
        '["status","--porcelain"]': [0, " M file.txt"],
        '["status","--porcelain","--untracked-files=all"]': [0, " M file.txt"],
      }),
    ),
  });
  expect(result).toMatchObject({
    status: "resume",
    pr: 5,
    uncommitted: true,
    uncommittedSource: "worker-refusal",
  });
});

// Usefulness: the refusal flag never skips the recorded-base ancestry clause. Not redundant: it
// covers the clause beside the relaxed clean clause.
test("a worker model refusal with another head names the base commit", async () => {
  const result = await reconcileLoop({
    loop: loopWithBase(HEAD, { attempts: 1, workerRefusalEditsKept: true }),
    repo: "C:\\repo",
    base: "main",
    gh: ghReplies(),
    deps: deps(
      baseGit(OTHER, {
        '["status","--porcelain"]': [0, " M file.txt"],
        [fetchKey(BRANCH)]: [1, "", "couldn't find remote ref"],
        '["ls-remote","--exit-code","--heads","origin","refs/heads/batch/1/7"]': [2, "", ""],
        [`["merge-base","--is-ancestor","${HEAD}","${OTHER}"]`]: [1, ""],
      }),
    ),
  });
  expect(result).toMatchObject({ status: "needs-owner" });
  expect(result.reason).toContain("base commit");
});

// Usefulness: a refusal flag with an unreadable untracked read stays needs-owner. Not redundant:
// the flag relaxes the dirty tree, never the status read.
test("a worker model refusal with an unreadable status stays needs-owner", async () => {
  const result = await reconcileLoop({
    loop: loopWithBase(HEAD, { attempts: 1, workerRefusalEditsKept: true }),
    repo: "C:\\repo",
    base: "main",
    gh: ghReplies(),
    deps: deps(
      baseGit(HEAD, {
        '["status","--porcelain"]': [0, ""],
        '["status","--porcelain","--untracked-files=all"]': [1, "", "status failed"],
        [fetchKey(BRANCH)]: [1, "", "couldn't find remote ref"],
        '["ls-remote","--exit-code","--heads","origin","refs/heads/batch/1/7"]': [2, "", ""],
      }),
    ),
  });
  expect(result).toMatchObject({ status: "needs-owner" });
  expect(result.reason).toBe("the work tree status could not be read");
});

// Usefulness: the refusal exception on the open-PR path still requires the head to descend from
// the recorded base. Not redundant: the local, remote, and PR heads all agree on another commit.
test("a refused worker turn with an open pull request and another head names the base commit", async () => {
  const result = await reconcileLoop({
    loop: loopWithBase(HEAD, { attempts: 1, workerRefusalEditsKept: true }),
    repo: "C:\\repo",
    base: "main",
    gh: ghReplies({ pulls: [{ ...openPull, headRefOid: OTHER }] }),
    deps: deps(
      baseGit(OTHER, {
        '["status","--porcelain"]': [0, " M file.txt"],
        '["status","--porcelain","--untracked-files=all"]': [0, " M file.txt"],
        [`["merge-base","--is-ancestor","${HEAD}","${OTHER}"]`]: [1, ""],
      }),
    ),
  });
  expect(result).toMatchObject({ status: "needs-owner" });
  expect(result.reason).toContain("base commit");
});

// Usefulness: an untracked-only open pull request still runs the recorded-base ancestry proof
// when the plain status read hides untracked files. Not redundant: the plain read reports clean.
test("an untracked-only open pull request with kept edits runs the base ancestry proof", async () => {
  const result = await reconcileLoop({
    loop: loopWithBase(HEAD, { attempts: 1, workerRefusalEditsKept: true }),
    repo: "C:\\repo",
    base: "main",
    gh: ghReplies({ pulls: [{ ...openPull, headRefOid: OTHER }] }),
    deps: deps(
      baseGit(OTHER, {
        '["status","--porcelain"]': [0, ""],
        '["status","--porcelain","--untracked-files=all"]': [0, "?? new.txt"],
        [`["merge-base","--is-ancestor","${HEAD}","${OTHER}"]`]: [1, ""],
      }),
    ),
  });
  expect(result).toMatchObject({ status: "needs-owner" });
  expect(result.reason).toContain("base commit");
});

// Usefulness: an unreadable ancestry on the open-PR path is needs-owner, never a resume with the
// exception. Not redundant: it covers the read that fails rather than finding no descent.
test("a refused worker turn with an unreadable open-PR ancestry is needs-owner", async () => {
  const result = await reconcileLoop({
    loop: loopWithBase(HEAD, { attempts: 1, workerRefusalEditsKept: true }),
    repo: "C:\\repo",
    base: "main",
    gh: ghReplies({ pulls: [{ ...openPull, headRefOid: OTHER }] }),
    deps: deps(
      baseGit(OTHER, {
        '["status","--porcelain"]': [0, " M file.txt"],
        '["status","--porcelain","--untracked-files=all"]': [0, " M file.txt"],
        [`["merge-base","--is-ancestor","${HEAD}","${OTHER}"]`]: [128, "", "bad object"],
      }),
    ),
  });
  expect(result).toMatchObject({ status: "needs-owner" });
  expect(result.reason).toBe("the ancestry of the work tree head could not be read");
});

// Usefulness: a pushed branch with no refusal flag resumes although the explicit status read would
// fail. Not redundant: the flagged case above asserts the needs-owner result.
test("a failed explicit status read without the flag keeps the resume", async () => {
  const result = await reconcileLoop({
    loop: loopWithBase(HEAD, { attempts: 1 }),
    repo: "C:\\repo",
    base: "main",
    gh: ghReplies(),
    deps: deps(
      baseGit(HEAD, {
        '["status","--porcelain","--untracked-files=all"]': [1, "", "status failed"],
      }),
    ),
  });
  expect(result).toMatchObject({ status: "resume", pr: null });
});

// Usefulness: a replaced loop with uncommitted edits gets the warning on a branch that the worker
// already pushed. Not redundant: the absent-branch case does not cover the pushed-branch path.
test("a replaced loop on a pushed branch resumes with uncommitted edits", async () => {
  const result = await reconcileLoop({
    loop: loopWithBase(HEAD, { attempts: 1, taskReplacementStopped: true }),
    repo: "C:\\repo",
    base: "main",
    gh: ghReplies(),
    deps: deps(
      baseGit(HEAD, {
        '["status","--porcelain"]': [0, " M file.txt"],
        '["status","--porcelain","--untracked-files=all"]': [0, " M file.txt"],
      }),
    ),
  });
  expect(result).toMatchObject({
    status: "resume",
    reason: null,
    pr: null,
    uncommitted: true,
  });
});

// Usefulness: an issue loop with an open matching pull request gets the uncommitted warning even
// when the only edits are untracked and the plain status read hides them. Not redundant: it covers
// the open-pull-request resume path.
test("an issue loop with an open pull request gets the uncommitted warning", async () => {
  const result = await reconcileLoop({
    loop: loopWithBase(HEAD, { attempts: 1, taskReplacementStopped: true }),
    repo: "C:\\repo",
    base: "main",
    gh: ghReplies({ pulls: [openPull] }),
    deps: deps(
      baseGit(HEAD, {
        '["status","--porcelain"]': [0, ""],
        '["status","--porcelain","--untracked-files=all"]': [0, "?? new.txt"],
      }),
    ),
  });
  expect(result).toMatchObject({ status: "resume", pr: 5, uncommitted: true });
});

// Usefulness: a confirmed absent branch never resumes a replaced loop whose head does not descend
// from the recorded base commit. Not redundant: it covers the ancestry clause beside the relaxed
// clean clause.
test("a replaced loop with another head names the base commit", async () => {
  const result = await reconcileLoop({
    loop: loopWithBase(HEAD, { attempts: 1, taskReplacementStopped: true }),
    repo: "C:\\repo",
    base: "main",
    gh: ghReplies(),
    deps: deps(
      baseGit(OTHER, {
        [fetchKey(BRANCH)]: [1, "", "couldn't find remote ref"],
        '["ls-remote","--exit-code","--heads","origin","refs/heads/batch/1/7"]': [2, "", ""],
        [`["merge-base","--is-ancestor","${HEAD}","${OTHER}"]`]: [1, ""],
      }),
    ),
  });
  expect(result).toMatchObject({ status: "needs-owner" });
  expect(result.reason).toContain("base commit");
});

// Usefulness: a timed-out ancestry read names the unreadable ancestry, not a head that does not
// descend. Not redundant: the successful exit 1 case must keep the descent reason.
test("a timed-out ancestry read names the unreadable ancestry", async () => {
  const result = await reconcileLoop({
    loop: loopWithBase(HEAD, { attempts: 1, taskReplacementStopped: true }),
    repo: "C:\\repo",
    base: "main",
    gh: ghReplies(),
    deps: deps(
      baseGit(OTHER, {
        [fetchKey(BRANCH)]: [1, "", "couldn't find remote ref"],
        '["ls-remote","--exit-code","--heads","origin","refs/heads/batch/1/7"]': [2, "", ""],
        [`["merge-base","--is-ancestor","${HEAD}","${OTHER}"]`]: [1, "", "", true],
      }),
    ),
  });
  expect(result).toMatchObject({ status: "needs-owner" });
  expect(result.reason).toBe("the ancestry of the work tree head could not be read");
});

// Usefulness: a failed ancestry read of the recorded base object names the unreadable ancestry.
// Not redundant: it covers the nonzero exit that is neither an ancestor nor a non-ancestor.
test("a failed ancestry read names the unreadable ancestry", async () => {
  const result = await reconcileLoop({
    loop: loopWithBase(HEAD, { attempts: 1, taskReplacementStopped: true }),
    repo: "C:\\repo",
    base: "main",
    gh: ghReplies(),
    deps: deps(
      baseGit(OTHER, {
        [fetchKey(BRANCH)]: [1, "", "couldn't find remote ref"],
        '["ls-remote","--exit-code","--heads","origin","refs/heads/batch/1/7"]': [2, "", ""],
        [`["merge-base","--is-ancestor","${HEAD}","${OTHER}"]`]: [128, "", "bad object"],
      }),
    ),
  });
  expect(result).toMatchObject({ status: "needs-owner" });
  expect(result.reason).toBe("the ancestry of the work tree head could not be read");
});

// Usefulness: a failed remote read keeps a loop with an attempt as needs-owner. Not redundant: it
// covers the read the confirmed-absent case requires to succeed.
test("a failed remote read keeps an attempted loop as needs-owner", async () => {
  const result = await reconcileLoop({
    loop: loopWithBase(HEAD, { attempts: 1 }),
    repo: "C:\\repo",
    base: "main",
    gh: ghReplies(),
    deps: deps(
      baseGit(HEAD, {
        [fetchKey(BRANCH)]: [1, "", "network down"],
        '["ls-remote","--exit-code","--heads","origin","refs/heads/batch/1/7"]': [
          1,
          "",
          "network down",
        ],
      }),
    ),
  });
  expect(result).toMatchObject({ status: "needs-owner" });
  expect(result.reason).toBe("the remote branch could not be read");
});

// Usefulness: a timed-out fetch keeps an attempted loop as needs-owner even when a later remote
// read reports the branch absent. Not redundant: it covers the read that a successful reply from
// the other command must not override.
test("a timed-out fetch keeps an attempted loop as needs-owner", async () => {
  const result = await reconcileLoop({
    loop: loopWithBase(HEAD, { attempts: 1 }),
    repo: "C:\\repo",
    base: "main",
    gh: ghReplies(),
    deps: deps(
      baseGit(HEAD, {
        [fetchKey(BRANCH)]: [1, "", "the fetch timed out", true],
        '["ls-remote","--exit-code","--heads","origin","refs/heads/batch/1/7"]': [2, "", ""],
      }),
    ),
  });
  expect(result).toMatchObject({ status: "needs-owner" });
  expect(result.reason).toContain("remote branch");
});

// Usefulness: a localized fetch failure with a confirmed absent branch resumes, because the new
// case reads no Git text. Not redundant: it covers the French message that an English-only
// missing-ref check would reject.
test("a localized fetch failure with a confirmed absent branch resumes", async () => {
  const result = await reconcileLoop({
    loop: loopWithBase(HEAD, { attempts: 1 }),
    repo: "C:\\repo",
    base: "main",
    gh: ghReplies(),
    deps: deps(
      baseGit(HEAD, {
        [fetchKey(BRANCH)]: [1, "", "fatal: impossible de trouver la référence distante batch/1/7"],
        '["ls-remote","--exit-code","--heads","origin","refs/heads/batch/1/7"]': [2, "", ""],
      }),
    ),
  });
  expect(result).toEqual({ status: "resume", reason: null, pr: null });
});

// Usefulness: a pull request that the branch read finds keeps an attempted loop as needs-owner
// even when its remote branch is absent and it recorded none. Not redundant: it covers a merged
// pull request that does not close the issue, whose branch was deleted.
test("a found pull request keeps an absent branch as needs-owner", async () => {
  const result = await reconcileLoop({
    loop: loopWithBase(HEAD, { attempts: 1 }),
    repo: "C:\\repo",
    base: "main",
    gh: ghReplies({
      pulls: [{ ...openPull, state: "MERGED", mergeCommit: { oid: "c".repeat(40) } }],
    }),
    deps: deps(
      baseGit(HEAD, {
        [fetchKey(BRANCH)]: [1, "", "couldn't find remote ref"],
        '["ls-remote","--exit-code","--heads","origin","refs/heads/batch/1/7"]': [2, "", ""],
      }),
    ),
  });
  expect(result).toMatchObject({ status: "needs-owner" });
  expect(result.reason).toContain("pull request 5");
});

// Usefulness: a closed-unmerged pull request whose branch was deleted names the found pull request
// rather than a failed remote read. Not redundant: it covers the closed state of the found-PR case.
test("a closed pull request names the found pull request", async () => {
  const result = await reconcileLoop({
    loop: loopWithBase(HEAD, { attempts: 1 }),
    repo: "C:\\repo",
    base: "main",
    gh: ghReplies({ pulls: [{ ...openPull, state: "CLOSED" }] }),
    deps: deps(
      baseGit(HEAD, {
        [fetchKey(BRANCH)]: [1, "", "couldn't find remote ref"],
        '["ls-remote","--exit-code","--heads","origin","refs/heads/batch/1/7"]': [2, "", ""],
      }),
    ),
  });
  expect(result).toEqual({
    status: "needs-owner",
    reason: "the remote branch is absent and the pull request read finds pull request 5",
    pr: null,
  });
});

// Usefulness: an untracked file hidden by status.showUntrackedFiles=no keeps an attempted loop as
// needs-owner. Not redundant: the default porcelain read alone reports this work tree clean.
test("a hidden untracked file keeps an attempted loop as needs-owner", async () => {
  const result = await reconcileLoop({
    loop: loopWithBase(HEAD, { attempts: 1 }),
    repo: "C:\\repo",
    base: "main",
    gh: ghReplies(),
    deps: deps(
      baseGit(HEAD, {
        '["status","--porcelain","--untracked-files=all"]': [0, "?? untracked.txt"],
        [fetchKey(BRANCH)]: [1, "", "couldn't find remote ref"],
        '["ls-remote","--exit-code","--heads","origin","refs/heads/batch/1/7"]': [2, "", ""],
      }),
    ),
  });
  expect(result).toMatchObject({ status: "needs-owner" });
  expect(result.reason).toContain("uncommitted changes");
});

const NEW = "c".repeat(40);
const prLoop = (overrides = {}) => ({
  issue: "pr-5",
  kind: "pr",
  mode: "review-first",
  pr: 5,
  branch: "feature",
  head: HEAD,
  workTree: {
    path: "C:\\wt",
    canonicalPath: "C:\\wt",
    dev: "1",
    ino: "2",
    branch: "feature",
    ...overrides.workTree,
  },
  ...overrides,
});

// Usefulness: a pull request batch item gets the uncommitted warning from the shared point even
// when the only edits are untracked. Not redundant: it covers the pull request item path.
test("a pull request batch item gets the uncommitted warning", async () => {
  const result = await reconcileLoop({
    loop: { ...prLoop(), taskReplacementStopped: true, attempts: 1 },
    repo: "C:\\repo",
    base: "main",
    gh: ghReplies({
      details: {
        5: { state: "OPEN", headRefOid: HEAD, headRefName: "feature", isCrossRepository: false },
      },
    }),
    deps: deps({
      '["rev-parse","--abbrev-ref","HEAD"]': [0, "feature"],
      '["rev-parse","HEAD"]': [0, HEAD],
      '["status","--porcelain"]': [0, ""],
      '["status","--porcelain","--untracked-files=all"]': [0, "?? new.txt"],
      [fetchKey("feature")]: [0, ""],
      '["rev-parse","--verify","--quiet","refs/remotes/origin/feature"]': [0, HEAD],
    }),
  });
  expect(result).toMatchObject({ status: "resume", pr: 5, uncommitted: true });
});

// Usefulness: a PR item whose refused turn kept edits resumes when the local head equals the PR
// head. Not redundant: the issue path does not cover reconcilePullRequest's clean-tree check.
test("a pull request item with kept edits resumes on a dirty work tree", async () => {
  const result = await reconcileLoop({
    loop: { ...prLoop(), workerRefusalEditsKept: true, attempts: 1 },
    repo: "C:\\repo",
    base: "main",
    gh: ghReplies({
      details: {
        5: { state: "OPEN", headRefOid: HEAD, headRefName: "feature", isCrossRepository: false },
      },
    }),
    deps: deps({
      '["rev-parse","--abbrev-ref","HEAD"]': [0, "feature"],
      '["rev-parse","HEAD"]': [0, HEAD],
      '["status","--porcelain"]': [0, " M file.txt"],
      '["status","--porcelain","--untracked-files=all"]': [0, " M file.txt"],
      [fetchKey("feature")]: [0, ""],
      '["rev-parse","--verify","--quiet","refs/remotes/origin/feature"]': [0, HEAD],
    }),
  });
  expect(result).toMatchObject({
    status: "resume",
    pr: 5,
    uncommitted: true,
    uncommittedSource: "worker-refusal",
  });
});

// Usefulness: a PR item with kept edits and a head that does not descend from the recorded PR head
// is needs-owner. Not redundant: the local, remote, and PR heads can agree on that commit.
test("a pull request item with kept edits and another head is needs-owner", async () => {
  const result = await reconcileLoop({
    loop: { ...prLoop(), workerRefusalEditsKept: true, attempts: 1 },
    repo: "C:\\repo",
    base: "main",
    gh: ghReplies({
      details: {
        5: { state: "OPEN", headRefOid: HEAD, headRefName: "feature", isCrossRepository: false },
      },
    }),
    deps: deps({
      '["rev-parse","--abbrev-ref","HEAD"]': [0, "feature"],
      '["rev-parse","HEAD"]': [0, OTHER],
      '["status","--porcelain"]': [0, " M file.txt"],
      '["status","--porcelain","--untracked-files=all"]': [0, " M file.txt"],
      [`["merge-base","--is-ancestor","${HEAD}","${OTHER}"]`]: [1, ""],
    }),
  });
  expect(result).toMatchObject({ status: "needs-owner" });
  expect(result.reason).toContain("pull request head");
});

// Usefulness: a moved pull request head, even the worker's own recorded push, never uses the
// kept-edits exception on a dirty work tree. Not redundant: the unchanged-head case is the only
// one the exception accepts.
test("a pull request item with kept edits and a moved head is needs-owner", async () => {
  const base = deps({
    '["rev-parse","--abbrev-ref","HEAD"]': [0, "feature"],
    '["rev-parse","HEAD"]': [0, NEW],
    '["status","--porcelain"]': [0, " M file.txt"],
    '["status","--porcelain","--untracked-files=all"]': [0, " M file.txt"],
    [`["merge-base","--is-ancestor","${HEAD}","${NEW}"]`]: [0, ""],
    [fetchKey("feature")]: [0, ""],
    '["rev-parse","--verify","--quiet","refs/remotes/origin/feature"]': [0, NEW],
  });
  const result = await reconcileLoop({
    loop: { ...prLoop(), workerRefusalEditsKept: true, attempts: 1 },
    repo: "C:\\repo",
    base: "main",
    gh: ghReplies({
      details: {
        5: { state: "OPEN", headRefOid: NEW, headRefName: "feature", isCrossRepository: false },
      },
    }),
    deps: { ...base, recordedHeads: async () => [NEW] },
  });
  expect(result).toMatchObject({ status: "needs-owner" });
  expect(result.reason).toBe("the work tree is not clean");
});

// Usefulness: one explicit status read decides both dirtiness and the kept-edits tag, so a file
// that appears between reads cannot tag a moved-head resume. Not redundant: it counts the reads.
test("one explicit status read decides the kept-edits tag", async () => {
  let statusReads = 0;
  const replies = {
    '["rev-parse","--abbrev-ref","HEAD"]': [0, "feature"],
    '["rev-parse","HEAD"]': [0, NEW],
    '["status","--porcelain"]': [0, ""],
    [`["merge-base","--is-ancestor","${HEAD}","${NEW}"]`]: [0, ""],
    [fetchKey("feature")]: [0, ""],
    '["rev-parse","--verify","--quiet","refs/remotes/origin/feature"]': [0, NEW],
  };
  const git = async (args) => {
    if (JSON.stringify(args) === '["status","--porcelain","--untracked-files=all"]') {
      statusReads += 1;
      return { exitCode: 0, stdout: statusReads === 1 ? "" : " M late.txt", stderr: "" };
    }
    const reply = replies[JSON.stringify(args)];
    if (reply === undefined) {
      return { exitCode: 1, stdout: "", stderr: `unexpected git ${args.join(" ")}` };
    }
    return { exitCode: reply[0], stdout: reply[1] ?? "", stderr: reply[2] ?? "" };
  };
  const result = await reconcileLoop({
    loop: { ...prLoop(), head: HEAD, workerRefusalEditsKept: true, attempts: 1 },
    repo: "C:\\repo",
    base: "main",
    gh: ghReplies({
      details: {
        5: { state: "OPEN", headRefOid: NEW, headRefName: "feature", isCrossRepository: false },
      },
    }),
    deps: {
      git,
      canonicalPath: async (path) => path,
      pathIdentity: async () => ({ dev: "1", ino: "2" }),
      recordedHeads: async () => [NEW],
    },
  });
  expect(statusReads).toBe(1);
  expect(result.uncommittedSource).not.toBe("worker-refusal");
});

// Usefulness: a pushed branch with a dirty tree resumes the same with and without the flag, so the
// wrapper adds no tag or gate to that resume. Not redundant: it compares both results.
test("a pushed branch with a dirty tree resumes the same with and without the flag", async () => {
  const run = (extra) =>
    reconcileLoop({
      loop: loopWithBase(HEAD, { attempts: 1, ...extra }),
      repo: "C:\\repo",
      base: "main",
      gh: ghReplies(),
      deps: deps(
        baseGit(HEAD, {
          '["status","--porcelain"]': [0, " M file.txt"],
          '["status","--porcelain","--untracked-files=all"]': [0, " M file.txt"],
        }),
      ),
    });
  const main = await run({});
  const kept = await run({ workerRefusalEditsKept: true });
  expect(main).toEqual({ status: "resume", reason: null, pr: null });
  expect(kept).toEqual(main);
});

// Usefulness: a worker result's workTree head proves the loop's own push on resume.
test("a pull request head moved by the loop's own push resumes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "batch-pr-transcript-"));
  const transcript = join(dir, "transcript.json");
  await writeFile(
    transcript,
    JSON.stringify({
      events: [
        {
          type: "result",
          role: "worker",
          result: {
            status: "ok",
            response: "Conclusion: done.",
            workTree: { clean: true, exact: true, head: NEW, digest: "d".repeat(64) },
          },
        },
      ],
      exitCode: 130,
    }),
  );
  try {
    const result = await reconcileLoop({
      loop: { ...prLoop(), transcript },
      repo: "C:\\repo",
      base: "main",
      gh: ghReplies({
        details: { 5: { state: "OPEN", headRefOid: NEW, mergeCommit: null } },
      }),
      deps: deps({
        '["rev-parse","--abbrev-ref","HEAD"]': [0, "feature"],
        '["rev-parse","HEAD"]': [0, NEW],
        '["status","--porcelain"]': [0, ""],
        [fetchKey("feature")]: [0, ""],
        '["rev-parse","--verify","--quiet","refs/remotes/origin/feature"]': [0, NEW],
        [`["merge-base","--is-ancestor","${HEAD}","${NEW}"]`]: [0, ""],
      }),
    });
    expect(result).toMatchObject({ status: "resume", pr: 5 });
  } finally {
    await removePath(dir);
  }
});

// Usefulness: a PR head moved outside the loop still stops as needs-owner.
test("a pull request head moved outside the loop is refused", async () => {
  const result = await reconcileLoop({
    loop: prLoop(),
    repo: "C:\\repo",
    base: "main",
    gh: ghReplies({
      details: { 5: { state: "OPEN", headRefOid: NEW, mergeCommit: null } },
    }),
    deps: deps({
      '["rev-parse","--abbrev-ref","HEAD"]': [0, "feature"],
      '["rev-parse","HEAD"]': [0, NEW],
      '["status","--porcelain"]': [0, ""],
      [fetchKey("feature")]: [0, ""],
      '["rev-parse","--verify","--quiet","refs/remotes/origin/feature"]': [0, NEW],
      [`["merge-base","--is-ancestor","${HEAD}","${NEW}"]`]: [0, ""],
    }),
  });
  expect(result.status).toBe("needs-owner");
  expect(result.reason).toContain("head moved");
});

// Usefulness: a setup retry keeps its pre-change result when a timed-out fetch is followed by an
// ls-remote reply that confirms the branch absent. Not redundant: it pins the shared path that the
// new case must not tighten.
test("a setup retry with a timed-out fetch and an absent branch resumes", async () => {
  const result = await reconcileLoop({
    loop: loop({ status: "failed", reason: "setup-failed", attempts: 0 }),
    repo: "C:\\repo",
    base: "main",
    gh: ghReplies(),
    deps: deps(
      baseGit(HEAD, {
        [fetchKey(BRANCH)]: [1, "", "the fetch timed out", true],
        '["ls-remote","--exit-code","--heads","origin","refs/heads/batch/1/7"]': [2, "", ""],
      }),
    ),
  });
  expect(result).toEqual({ status: "resume", reason: null, pr: null });
});

// Usefulness: a setup retry keeps the read-error handling when the fetch fails and a remote
// read cannot confirm that the branch is absent. Not redundant: the other retry test covers a
// confirmed absence.
test("a setup retry stops when the fetch fails and the remote read also fails", async () => {
  const result = await reconcileLoop({
    loop: loop({ status: "failed", reason: "setup-failed", attempts: 0 }),
    repo: "C:\\repo",
    base: "main",
    gh: ghReplies(),
    deps: deps(
      baseGit(HEAD, {
        [fetchKey(BRANCH)]: [1, "", "network down"],
        '["ls-remote","--exit-code","--heads","origin","refs/heads/batch/1/7"]': [
          1,
          "",
          "network down",
        ],
      }),
    ),
  });
  expect(result).toMatchObject({ status: "needs-owner" });
  expect(result.reason).toContain("remote branch");
});

// Usefulness: a setup retry proceeds only when a remote read positively confirms that the branch is
// absent. Not redundant: it covers the expected unpublished branch after the setup failure.
test("a setup retry resumes when a remote read confirms the branch is absent", async () => {
  const result = await reconcileLoop({
    loop: loop({ status: "failed", reason: "setup-failed", attempts: 0 }),
    repo: "C:\\repo",
    base: "main",
    gh: ghReplies(),
    deps: deps(
      baseGit(HEAD, {
        [fetchKey(BRANCH)]: [1, "", "couldn't find remote ref"],
        '["ls-remote","--exit-code","--heads","origin","refs/heads/batch/1/7"]': [2, "", ""],
      }),
    ),
  });
  expect(result).toEqual({ status: "resume", reason: null, pr: null });
});

// SHA-256 repositories name a commit with 64 hex characters.
const LONG_BASE = "d".repeat(64);
const LONG_HEAD = "e".repeat(64);
const LONG_NEW = "f".repeat(64);

// Usefulness: a recorded SHA-256 base proves the descent of a head on an absent remote branch. Not
// redundant: the other base proofs use 40-character names.
test("an absent branch resumes a head that descends from a 64-character base", async () => {
  const result = await reconcileLoop({
    loop: loopWithBase(LONG_BASE, { attempts: 1 }),
    repo: "C:\\repo",
    base: "main",
    gh: ghReplies(),
    deps: deps(
      baseGit(LONG_HEAD, {
        [fetchKey(BRANCH)]: [1, "", "couldn't find remote ref"],
        '["ls-remote","--exit-code","--heads","origin","refs/heads/batch/1/7"]': [2, "", ""],
        [`["merge-base","--is-ancestor","${LONG_BASE}","${LONG_HEAD}"]`]: [0, ""],
      }),
    ),
  });
  expect(result).toEqual({ status: "resume", reason: null, pr: null });
});

// Usefulness: a PR item with kept edits resumes a local head ahead of a SHA-256 frozen head. Not
// redundant: it covers the ancestry proof from a 64-character frozen head.
test("a pull request item with kept edits resumes ahead of a 64-character frozen head", async () => {
  const result = await reconcileLoop({
    loop: { ...prLoop({ head: LONG_HEAD }), workerRefusalEditsKept: true, attempts: 1 },
    repo: "C:\\repo",
    base: "main",
    gh: ghReplies({
      details: {
        5: {
          state: "OPEN",
          headRefOid: LONG_HEAD,
          headRefName: "feature",
          isCrossRepository: false,
        },
      },
    }),
    deps: deps({
      '["rev-parse","--abbrev-ref","HEAD"]': [0, "feature"],
      '["rev-parse","HEAD"]': [0, LONG_NEW],
      '["status","--porcelain"]': [0, " M file.txt"],
      '["status","--porcelain","--untracked-files=all"]': [0, " M file.txt"],
      [`["merge-base","--is-ancestor","${LONG_HEAD}","${LONG_NEW}"]`]: [0, ""],
      [fetchKey("feature")]: [0, ""],
      '["rev-parse","--verify","--quiet","refs/remotes/origin/feature"]': [0, LONG_HEAD],
    }),
  });
  expect(result).toMatchObject({ status: "resume", pr: 5, uncommittedSource: "worker-refusal" });
});

// Usefulness: a moved SHA-256 pull request head never uses the kept-edits exception. Not
// redundant: the 40-character case does not prove that the refusal reads a 64-character head.
test("a pull request item with kept edits and a moved 64-character head is needs-owner", async () => {
  const base = deps({
    '["rev-parse","--abbrev-ref","HEAD"]': [0, "feature"],
    '["rev-parse","HEAD"]': [0, LONG_NEW],
    '["status","--porcelain"]': [0, " M file.txt"],
    '["status","--porcelain","--untracked-files=all"]': [0, " M file.txt"],
    [`["merge-base","--is-ancestor","${LONG_HEAD}","${LONG_NEW}"]`]: [0, ""],
    [fetchKey("feature")]: [0, ""],
    '["rev-parse","--verify","--quiet","refs/remotes/origin/feature"]': [0, LONG_NEW],
  });
  const result = await reconcileLoop({
    loop: { ...prLoop({ head: LONG_HEAD }), workerRefusalEditsKept: true, attempts: 1 },
    repo: "C:\\repo",
    base: "main",
    gh: ghReplies({
      details: {
        5: {
          state: "OPEN",
          headRefOid: LONG_NEW,
          headRefName: "feature",
          isCrossRepository: false,
        },
      },
    }),
    deps: { ...base, recordedHeads: async () => [LONG_NEW] },
  });
  expect(result).toMatchObject({ status: "needs-owner", reason: "the work tree is not clean" });
});

// Distinct branches and work trees keep the two real clone cases independent of each other.
const ISSUE_BRANCH = "batch/issue/7";
const PR_BRANCH = "batch/pr/5";

// The single-branch clone is built once here, so both fetch sites run against real Git in the
// same clone without a clone per case.
const single = {};
beforeAll(async () => {
  single.main = await createTempRepo();
  single.remote = await mkdtemp(join(tmpdir(), "batch-reconcile-remote-"));
  await execa("git", ["init", "--bare"], { cwd: single.remote });
  await execa("git", ["remote", "add", "origin", single.remote], { cwd: single.main });
  await execa("git", ["config", "user.name", "Tester"], { cwd: single.main });
  await execa("git", ["config", "user.email", "test@example.com"], { cwd: single.main });
  single.base = (
    await execa("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: single.main })
  ).stdout.trim();
  await execa("git", ["push", "-u", "origin", single.base], { cwd: single.main });
  await execa("git", ["symbolic-ref", "HEAD", `refs/heads/${single.base}`], {
    cwd: single.remote,
  });
  // A clone whose fetch refspec covers only the base branch, as `git clone --single-branch` makes.
  single.clone = await mkdtemp(join(tmpdir(), "batch-reconcile-clone-"));
  await execa("git", [
    "clone",
    "--single-branch",
    "--branch",
    single.base,
    single.remote,
    single.clone,
  ]);
  await execa("git", ["config", "user.name", "Tester"], { cwd: single.clone });
  await execa("git", ["config", "user.email", "test@example.com"], { cwd: single.clone });
  single.root = await mkdtemp(join(tmpdir(), "batch-reconcile-work-"));
  for (const [name, branch] of [
    ["issue", ISSUE_BRANCH],
    ["pr", PR_BRANCH],
  ]) {
    single[name] = await createLoopWorkTree({
      repo: single.clone,
      base: single.base,
      workTree: join(single.root, name),
      branch,
    });
    await execa("git", ["commit", "--allow-empty", "-m", `work on ${name}`], {
      cwd: single[name].path,
    });
    await execa("git", ["push", "-u", "origin", branch], { cwd: single[name].path });
    single[`${name}Head`] = (
      await execa("git", ["rev-parse", "HEAD"], { cwd: single[name].path })
    ).stdout.trim();
  }
}, 60_000);

afterAll(async () => {
  for (const path of [single.root, single.clone, single.remote, single.main]) {
    await removePath(path);
  }
});

// Usefulness: an issue loop resumes on a pushed branch in a clone whose fetch refspec covers only
// the base branch. Not redundant: every other reconcile case stubs Git by argument list.
test("an issue loop resumes on a pushed branch in a single-branch clone", async () => {
  const result = await reconcileLoop({
    loop: loop({ workTree: single.issue }),
    repo: single.clone,
    base: single.base,
    gh: ghReplies(),
    deps: { git },
  });
  expect(result).toEqual({ status: "resume", reason: null, pr: null });
});

// Usefulness: a pull request item resumes on a pushed branch in the same single-branch clone.
// Not redundant: it covers the second fetch site.
test("a pull request item resumes on a pushed branch in a single-branch clone", async () => {
  const result = await reconcileLoop({
    loop: { ...prLoop(), branch: PR_BRANCH, head: single.prHead, workTree: single.pr },
    repo: single.clone,
    base: single.base,
    gh: ghReplies({
      details: {
        5: {
          state: "OPEN",
          headRefOid: single.prHead,
          headRefName: PR_BRANCH,
          isCrossRepository: false,
        },
      },
    }),
    deps: { git },
  });
  expect(result).toEqual({ status: "resume", reason: null, pr: 5 });
});

const LS_REMOTE = '["ls-remote","--exit-code","--heads","origin","refs/heads/batch/1/7"]';
const REMOTE_HEAD = '["rev-parse","--verify","--quiet","refs/remotes/origin/batch/1/7"]';
const UNREAD = { status: "needs-owner", reason: "the remote branch could not be read", pr: null };
const UNREAD_ANCESTRY = {
  ...UNREAD,
  reason: "the ancestry of the work tree head could not be read",
};
const RESUMED = { status: "resume", reason: null, pr: null };

// Usefulness: issue #2640 never counts a timed-out ancestry read, with exit 0 or 1, as the loop's
// own push of a moved pull request head.
test.each([0, 1])(
  "a timed-out own-push ancestry read with exit %i names the unread ancestry",
  async (code) => {
    const result = await reconcileLoop({
      loop: prLoop(),
      repo: "C:\\repo",
      base: "main",
      gh: ghReplies({ details: { 5: { state: "OPEN", headRefOid: NEW, mergeCommit: null } } }),
      deps: {
        ...deps({
          '["rev-parse","--abbrev-ref","HEAD"]': [0, "feature"],
          '["rev-parse","HEAD"]': [0, NEW],
          '["status","--porcelain"]': [0, ""],
          [`["merge-base","--is-ancestor","${HEAD}","${NEW}"]`]: [code, "", "", true],
        }),
        recordedHeads: async () => [NEW],
      },
    });
    expect(result).toEqual(UNREAD_ANCESTRY);
  },
);

const PR_REMOTE_HEAD = '["rev-parse","--verify","--quiet","refs/remotes/origin/feature"]';
const PR_ANCESTOR = `["merge-base","--is-ancestor","${OTHER}","${NEW}"]`;

// Usefulness: issue #2640 resumes an open pull request only when the fetch, the remote head read,
// and the ancestry read all completed. The last row keeps the resume of completed reads.
test.each([
  ["a timed-out fetch", { [fetchKey("feature")]: [0, "", "", true] }, UNREAD],
  ["a timed-out remote head read", { [PR_REMOTE_HEAD]: [0, OTHER, "", true] }, UNREAD],
  ["a timed-out ancestry read with exit 0", { [PR_ANCESTOR]: [0, "", "", true] }, UNREAD_ANCESTRY],
  ["a timed-out ancestry read with exit 1", { [PR_ANCESTOR]: [1, "", "", true] }, UNREAD_ANCESTRY],
  ["completed reads", {}, { status: "resume", reason: null, pr: 5 }],
])("an open pull request resume after %s", async (_name, replies, expected) => {
  const result = await reconcileLoop({
    loop: prLoop(),
    repo: "C:\\repo",
    base: "main",
    gh: ghReplies({
      details: { 5: { state: "OPEN", headRefOid: HEAD, headRefName: "feature" } },
    }),
    deps: deps({
      '["rev-parse","--abbrev-ref","HEAD"]': [0, "feature"],
      '["rev-parse","HEAD"]': [0, NEW],
      '["status","--porcelain"]': [0, ""],
      [fetchKey("feature")]: [0, ""],
      [PR_REMOTE_HEAD]: [0, OTHER],
      [PR_ANCESTOR]: [0, ""],
      ...replies,
    }),
  });
  expect(result).toEqual(expected);
});

const resumeWithoutPr = (overrides, replies) =>
  reconcileLoop({
    loop: loopWithBase(HEAD, overrides),
    repo: "C:\\repo",
    base: "main",
    gh: ghReplies(),
    deps: deps(baseGit(HEAD, replies)),
  });

// Usefulness: issue #2640 marks a timed-out fetch or head read of a resume with no pull request as
// a failed remote read, also after an attempt (ADR 0228).
test.each([
  ["a timed-out fetch", {}, { [fetchKey(BRANCH)]: [0, "", "", true] }],
  ["a timed-out head read", {}, { [REMOTE_HEAD]: [0, HEAD, "", true] }],
  [
    "a timed-out fetch after an attempt",
    { attempts: 1 },
    { [fetchKey(BRANCH)]: [0, "", "", true], [LS_REMOTE]: [2, ""] },
  ],
])("a resume with no pull request stops on %s", async (_name, overrides, replies) => {
  expect(await resumeWithoutPr(overrides, replies)).toEqual(UNREAD);
});

const TIMED_OUT_FETCH = { [fetchKey(BRANCH)]: [0, "", "", true], [REMOTE_HEAD]: [1, ""] };

// Usefulness: issue #2640 accepts an absent branch on a setup retry only from a completed
// `ls-remote`, also after a timed-out fetch that reports exit 0 (ADR 0200, ADR 0228 decision 4).
test.each([
  [
    "a timed-out absence read",
    { [fetchKey(BRANCH)]: [1, "", "network down"], [LS_REMOTE]: [2, "", "", true] },
    UNREAD,
  ],
  [
    "a timed-out fetch and a timed-out absence read",
    { ...TIMED_OUT_FETCH, [LS_REMOTE]: [2, "", "", true] },
    UNREAD,
  ],
  [
    "a timed-out fetch and a present branch",
    { ...TIMED_OUT_FETCH, [LS_REMOTE]: [0, `${HEAD}\trefs/heads/${BRANCH}`] },
    UNREAD,
  ],
  [
    "a timed-out fetch and a confirmed absence",
    { ...TIMED_OUT_FETCH, [LS_REMOTE]: [2, ""] },
    RESUMED,
  ],
])("a setup retry after %s", async (_name, replies, expected) => {
  const setup = { status: "failed", reason: "setup-failed", attempts: 0 };
  expect(await resumeWithoutPr(setup, replies)).toEqual(expected);
});

// A canceled reply with exit 0.
const canceledReply = (stdout = "") => [0, stdout, "", false, true];
const UNREADABLE_ANCESTRY = "the ancestry of the work tree head could not be read";
const UNREADABLE_STATUS = "the work tree status could not be read";
const EXPLICIT_STATUS = '["status","--porcelain","--untracked-files=all"]';
const ANCESTRY = `["merge-base","--is-ancestor","${HEAD}","${OTHER}"]`;
const ABSENT = {
  [fetchKey(BRANCH)]: [1, "", "couldn't find remote ref"],
  '["ls-remote","--exit-code","--heads","origin","refs/heads/batch/1/7"]': [2, "", ""],
};
const prReads = (head, extra) => ({
  '["rev-parse","--abbrev-ref","HEAD"]': [0, "feature"],
  '["rev-parse","HEAD"]': [0, head],
  '["status","--porcelain"]': [0, " M file.txt"],
  [EXPLICIT_STATUS]: [0, " M file.txt"],
  [fetchKey("feature")]: [0, ""],
  '["rev-parse","--verify","--quiet","refs/remotes/origin/feature"]': [0, head],
  ...extra,
});
const prView = {
  details: {
    5: { state: "OPEN", headRefOid: HEAD, headRefName: "feature", isCrossRepository: false },
  },
};

// Issue #2662: a canceled ancestry or explicit status read needs the owner. These rows check the
// cancel flag of a read with exit 0.
test.each([
  [
    "base ancestry",
    {
      gh: { pulls: [{ ...openPull, headRefOid: OTHER }] },
      git: baseGit(OTHER, {
        '["status","--porcelain"]': [0, " M file.txt"],
        [EXPLICIT_STATUS]: [0, " M file.txt"],
        [ANCESTRY]: canceledReply(),
      }),
    },
    UNREADABLE_ANCESTRY,
  ],
  [
    "absent branch status",
    { git: baseGit(HEAD, { ...ABSENT, [EXPLICIT_STATUS]: canceledReply() }) },
    UNREADABLE_STATUS,
  ],
  [
    "open pull request status",
    { gh: { pulls: [openPull] }, git: baseGit(HEAD, { [EXPLICIT_STATUS]: canceledReply() }) },
    UNREADABLE_STATUS,
  ],
  [
    "pull request item status",
    {
      loop: prLoop(),
      gh: prView,
      git: prReads(HEAD, { [EXPLICIT_STATUS]: canceledReply() }),
    },
    UNREADABLE_STATUS,
  ],
  [
    "pull request item ancestry",
    { loop: prLoop(), gh: prView, git: prReads(OTHER, { [ANCESTRY]: canceledReply() }) },
    UNREADABLE_ANCESTRY,
  ],
])("a canceled %s read needs the owner", async (_name, setup, reason) => {
  const result = await reconcileLoop({
    loop: {
      ...(setup.loop ?? loopWithBase(HEAD)),
      attempts: 1,
      workerRefusalEditsKept: true,
    },
    repo: "C:\\repo",
    base: "main",
    gh: ghReplies(setup.gh),
    deps: deps(setup.git),
  });

  expect(result).toMatchObject({ status: "needs-owner", reason });
});

// Issue #2662: a canceled status read proves no uncommitted edit. It covers the warning site.
test("a canceled status read adds no uncommitted warning", async () => {
  const result = await reconcileLoop({
    loop: loopWithBase(HEAD, { attempts: 1, taskReplacementStopped: true }),
    repo: "C:\\repo",
    base: "main",
    gh: ghReplies(),
    deps: deps(baseGit(HEAD, { [EXPLICIT_STATUS]: canceledReply(" M file.txt") })),
  });

  expect(result.status).toBe("resume");
  expect(result.uncommitted).toBeUndefined();
});

// Issue #2662: the reason of a failed read holds no trimmed secret. This case sets no cancel.
test("a failed read reason holds no secret that ends in a line break", async () => {
  const secret = "synthetic-2662-reconcile-value";
  vi.stubEnv("AGENT_LOOP_DUMMY_TOKEN", `${secret}\n`);
  try {
    const result = await reconcileLoop({
      loop: loop(),
      repo: "C:\\repo",
      base: "main",
      gh: ghReplies(),
      deps: deps(baseGit(HEAD, { '["rev-parse","HEAD"]': [128, "", `fatal: ${secret}`] })),
    });

    expect(result.reason.includes(secret)).toBe(false);
    expect(
      result.reason === "the work tree read failed: fatal: [redacted:AGENT_LOOP_DUMMY_TOKEN]",
    ).toBe(true);
  } finally {
    vi.unstubAllEnvs();
  }
});

// Issue #2662: the read reason holds no secret, and names a cancel unless the read timed out. No
// other test cancels this read.
test.each([
  [128, "the work tree read failed: canceled: fatal: [redacted:AGENT_LOOP_DUMMY_TOKEN]", false],
  [0, "the work tree read failed: canceled", false],
  [128, "the work tree read failed: fatal: [redacted:AGENT_LOOP_DUMMY_TOKEN]", true],
  [0, "the work tree read failed: fatal: [redacted:AGENT_LOOP_DUMMY_TOKEN]", true],
])("a canceled state read with exit %s gives %s", async (exitCode, reason, timedOut) => {
  const secret = "synthetic-2662-canceled-value";
  vi.stubEnv("AGENT_LOOP_DUMMY_TOKEN", `${secret}\n`);
  try {
    const head = [exitCode, "", `fatal: ${secret}`, timedOut, true];
    const result = await reconcileLoop({
      loop: loop(),
      repo: "C:\\repo",
      base: "main",
      gh: ghReplies(),
      deps: deps(baseGit(HEAD, { '["rev-parse","HEAD"]': head })),
    });

    expect(result.reason.includes(secret)).toBe(false);
    expect(result.reason === reason).toBe(true);
  } finally {
    vi.unstubAllEnvs();
  }
});
