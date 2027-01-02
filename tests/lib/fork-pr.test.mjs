import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execa } from "execa";
import { expect, test } from "vite-plus/test";
import { findForkRemote, forkFromPrInfo, readRunFork, shellQuote } from "../../src/lib/fork-pr.mjs";
import { DEFAULT_READ_TIMEOUT_MS } from "../../src/lib/checks/gh-api.mjs";

const HEAD = { nameWithOwner: "4onv/agent-loops" };
const BASE_URL = "https://github.com/owner/repo/pull/42";

const info = (overrides = {}) => ({
  headRefOid: "a".repeat(40),
  baseRefName: "main",
  mergeStateStatus: "CLEAN",
  potentialMergeCommit: null,
  state: "OPEN",
  url: BASE_URL,
  headRefName: "fix/contrib",
  headRepository: { ...HEAD },
  isCrossRepository: true,
  ...overrides,
});

async function gitRepo() {
  const dir = await mkdtemp(join(tmpdir(), "fork-match-"));
  await execa("git", ["init", "-q"], { cwd: dir });
  return dir;
}

async function addRemote(dir, name, urls, { pushUrls = null } = {}) {
  await execa("git", ["remote", "add", name, urls[0]], { cwd: dir });
  for (const url of urls.slice(1)) {
    await execa("git", ["remote", "set-url", "--add", name, url], { cwd: dir });
  }
  for (const url of pushUrls ?? []) {
    await execa("git", ["remote", "set-url", "--add", "--push", name, url], { cwd: dir });
  }
}

async function removeRepo(dir) {
  await rm(dir, { recursive: true, force: true });
}

// Usefulness: `origin` itself can be the fork remote; the matched name decides nothing.
test("matcher names origin when origin is the fork", async () => {
  const dir = await gitRepo();
  try {
    await addRemote(dir, "origin", ["https://github.com/4onv/agent-loops.git"]);
    await expect(findForkRemote(dir, "github.com/4onv/agent-loops")).resolves.toBe("origin");
  } finally {
    await removeRepo(dir);
  }
});

// Usefulness: a fork remote under another name matches by identity, not by name.
test("matcher names a fork remote under another name", async () => {
  const dir = await gitRepo();
  try {
    await addRemote(dir, "origin", ["https://github.com/owner/repo.git"]);
    await addRemote(dir, "fork", ["https://github.com/4onv/agent-loops.git"]);
    await expect(findForkRemote(dir, "github.com/4onv/agent-loops")).resolves.toBe("fork");
  } finally {
    await removeRepo(dir);
  }
});

// Usefulness: HTTPS and SSH push URL forms name the same repository.
test("matcher compares HTTPS and SSH push URL forms", async () => {
  const dir = await gitRepo();
  try {
    await addRemote(dir, "origin", ["https://github.com/owner/repo.git"]);
    await addRemote(dir, "fork", ["git@github.com:4onv/agent-loops.git"]);
    await expect(findForkRemote(dir, "github.com/4onv/agent-loops")).resolves.toBe("fork");
  } finally {
    await removeRepo(dir);
  }
});

// Usefulness: an SSH host alias resolves through the injected ssh reader.
test("matcher resolves an SSH host alias", async () => {
  const dir = await gitRepo();
  try {
    await addRemote(dir, "origin", ["https://github.com/owner/repo.git"]);
    await addRemote(dir, "fork", ["git@myalias:4onv/agent-loops.git"]);
    const ssh = async () => ({ status: 0, stdout: "hostname github.com\n", stderr: "" });
    await expect(findForkRemote(dir, "github.com/4onv/agent-loops", { ssh })).resolves.toBe("fork");
  } finally {
    await removeRepo(dir);
  }
});

// Usefulness: letter case never decides the match.
test("matcher ignores letter case on both sides", async () => {
  const dir = await gitRepo();
  try {
    await addRemote(dir, "origin", ["https://github.com/owner/repo.git"]);
    await addRemote(dir, "fork", ["https://github.com/4ONV/Agent-Loops.git"]);
    await expect(findForkRemote(dir, "github.com/4onv/agent-loops")).resolves.toBe("fork");
  } finally {
    await removeRepo(dir);
  }
});

// Usefulness: a separate push URL is what the matcher reads, not the fetch URL.
test("matcher reads a separate push URL", async () => {
  const dir = await gitRepo();
  try {
    await addRemote(dir, "origin", ["https://github.com/owner/repo.git"]);
    await addRemote(dir, "fork", ["https://example.com/mirror.git"], {
      pushUrls: ["https://github.com/4onv/agent-loops.git"],
    });
    await expect(findForkRemote(dir, "github.com/4onv/agent-loops")).resolves.toBe("fork");
  } finally {
    await removeRepo(dir);
  }
});

// Usefulness: a remote that also pushes to the base repository does not match.
test("matcher rejects a remote that also pushes to the base repository", async () => {
  const dir = await gitRepo();
  try {
    await addRemote(dir, "origin", ["https://github.com/owner/repo.git"]);
    await addRemote(dir, "both", ["https://github.com/4onv/agent-loops.git"], {
      pushUrls: ["https://github.com/4onv/agent-loops.git", "https://github.com/owner/repo.git"],
    });
    await expect(findForkRemote(dir, "github.com/4onv/agent-loops")).resolves.toBe(null);
  } finally {
    await removeRepo(dir);
  }
});

// Usefulness: no remote names the head repository, so the worker makes no push.
test("matcher reports no match", async () => {
  const dir = await gitRepo();
  try {
    await addRemote(dir, "origin", ["https://github.com/owner/repo.git"]);
    await expect(findForkRemote(dir, "github.com/4onv/agent-loops")).resolves.toBe(null);
  } finally {
    await removeRepo(dir);
  }
});

// Usefulness: a failed reply is no result, so the turn keeps the base text and reads again.
test("reader reports a failed reply without throwing", async () => {
  const gh = async () => ({ status: 1, stdout: "", stderr: "gh: HTTP 500" });
  await expect(readRunFork({ pr: 42, cwd: "C:\\repo", gh })).resolves.toEqual({ failed: true });
});

// Usefulness: a reply without fork identity is incomplete, so the turn keeps the base text.
test("reader reports an incomplete reply without throwing", async () => {
  const missing = async () => ({
    status: 0,
    stdout: JSON.stringify({ headRefOid: "a".repeat(40), state: "OPEN" }),
    stderr: "",
  });
  await expect(readRunFork({ pr: 42, cwd: "C:\\repo", gh: missing })).resolves.toEqual({
    failed: true,
  });
  const forkWithoutBranch = async () => ({
    status: 0,
    stdout: JSON.stringify(info({ headRefName: "" })),
    stderr: "",
  });
  await expect(readRunFork({ pr: 42, cwd: "C:\\repo", gh: forkWithoutBranch })).resolves.toEqual({
    failed: true,
  });
});

// Usefulness: a cancel during the read ends the turn instead of warning and continuing.
test("reader throws a cancel instead of reporting failure", async () => {
  const canceled = Object.assign(new Error("canceled"), { isCanceled: true });
  const gh = async () => {
    throw canceled;
  };
  await expect(
    readRunFork({ pr: 42, cwd: "C:\\repo", gh, signal: AbortSignal.abort() }),
  ).rejects.toBe(canceled);
});

// Usefulness: the read is bounded, so a hung `gh` cannot hold the turn open.
test("reader bounds the gh read with the existing deadline", async () => {
  let seen;
  const gh = async (args, cwd, options) => {
    seen = options;
    return { status: 0, stdout: JSON.stringify(info()), stderr: "" };
  };
  const dir = await gitRepo();
  try {
    const read = await readRunFork({ pr: 42, cwd: dir, gh });
    expect(seen?.timeoutMs).toBe(DEFAULT_READ_TIMEOUT_MS);
    expect(read.isFork).toBe(true);
  } finally {
    await removeRepo(dir);
  }
});

// Usefulness: a same-repository pull request is not a fork, so the prompt keeps the base rule.
test("derivation reports a same-repository pull request as no fork", async () => {
  const read = await forkFromPrInfo(info({ isCrossRepository: false }));
  expect(read).toEqual({ isFork: false });
});

// Usefulness: a cancel during the SSH alias lookup ends the turn instead of reporting a match.
test("matcher throws a cancel during the SSH alias lookup", async () => {
  const dir = await gitRepo();
  try {
    await addRemote(dir, "fork", ["git@myalias:4onv/agent-loops.git"]);
    const controller = new AbortController();
    const ssh = async () => {
      controller.abort();
      return { status: 0, stdout: "hostname github.com\n", stderr: "" };
    };
    await expect(
      findForkRemote(dir, "github.com/4onv/agent-loops", {
        ssh,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ isCanceled: true });
  } finally {
    await removeRepo(dir);
  }
});

// Usefulness: a cancel after a successful read still ends the turn instead of returning a fork.
test("reader throws a cancel after a successful reply", async () => {
  const dir = await gitRepo();
  try {
    await addRemote(dir, "fork", ["https://github.com/4onv/agent-loops.git"]);
    const gh = async () => ({ status: 0, stdout: JSON.stringify(info()), stderr: "" });
    await expect(
      readRunFork({ pr: 42, cwd: dir, gh, signal: AbortSignal.abort() }),
    ).rejects.toMatchObject({ isCanceled: true });
  } finally {
    await removeRepo(dir);
  }
});

// Usefulness: plain shell words stay bare, metacharacters quote as one literal argument.
test("shell quoting keeps safe names bare and quotes metacharacters", () => {
  expect(shellQuote("fork")).toEqual({ quoted: "fork" });
  expect(shellQuote("fix/contrib")).toEqual({ quoted: "fix/contrib" });
  expect(shellQuote("fix/qa&docs")).toEqual({ quoted: "'fix/qa&docs'" });
  expect(shellQuote("fix/$release")).toEqual({ quoted: "'fix/$release'" });
});

// Usefulness: PowerShell reads curly quotes as single quotes, so they render no push command.
test("shell quoting treats curly quotes like an ASCII apostrophe", () => {
  for (const mark of ["\u2018", "\u2019", "\u201a", "\u201b"]) {
    expect(shellQuote(`fix/o${mark}brien`)).toEqual({ unsafe: true });
  }
  expect(shellQuote("fix/o'brien")).toEqual({ unsafe: true });
});
