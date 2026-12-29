import { mkdirSync, rmSync } from "node:fs";
import { mkdir, mkdtemp, readFile, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test, vi } from "vite-plus/test";
import { execa } from "execa";
import { runAudit } from "../../src/batch/audit.mjs";
import { parseAuditArgs, prepareAudit } from "../../src/batch/audit-args.mjs";
import {
  auditPaths,
  createAuditWorkTree,
  readAudit,
  readAuditStatus,
  writeAudit,
} from "../../src/batch/audit-store.mjs";
import { git, pathIdentity } from "../../src/batch/git.mjs";
import { PROCESS_END_LOG_ENV, recordProcessEnd } from "../../src/lib/process-end-log.mjs";
import { tryStateLock } from "../../src/lib/state-lock.mjs";
import { unnamedHostRule } from "../../src/prompts/rules.mjs";
import { MutationError } from "../../src/lib/snapshot.mjs";
import { createTempRepo } from "../git-helpers.mjs";
import { removePath } from "../fs-helpers.mjs";

const roots = [];
const repos = [];
let removeRepo;
let sharedRevision;
let sharedWorkTree;

// Creates the detached checkout of `revision` under `base` and records its identity.
async function auditWorkTree(base, revision) {
  const workTreePath = join(base, "revision");
  await git(["worktree", "add", "--detach", workTreePath, revision], removeRepo);
  const identity = await pathIdentity(workTreePath);
  return {
    path: workTreePath,
    canonicalPath: workTreePath,
    dev: String(identity.dev),
    ino: String(identity.ino),
    revision,
  };
}

// The index of the work tree's own Git directory. A linked work tree keeps its index apart from
// the main checkout, so a status refresh in the work tree rewrites this file.
async function auditIndexPath(workTree) {
  return join((await git(["rev-parse", "--absolute-git-dir"], workTree)).stdout, "index");
}

beforeAll(async () => {
  removeRepo = await createTempRepo();
  repos.push(removeRepo);
  sharedRevision = (await git(["rev-parse", "HEAD"], removeRepo)).stdout;
  const base = await mkdtemp(join(tmpdir(), "audit-shared-"));
  roots.push(base);
  sharedWorkTree = await auditWorkTree(base, sharedRevision);
}, 60_000);

afterAll(async () => {
  for (const root of roots.splice(0)) await removePath(root);
  for (const repo of repos.splice(0)) await removePath(repo);
});

/**
 * The audit state and stderr that a failed exit-code assertion prints. A passing case builds this
 * message too, so the function must never throw.
 */
function failureMessage(summary, stderr) {
  const reviewers = Array.isArray(summary?.reviewers) ? summary.reviewers : [];
  return JSON.stringify({
    status: summary?.status ?? null,
    pauseReason: summary?.pauseReason ?? null,
    reason: summary?.reason ?? null,
    reviewers: reviewers.map((entry) => ({
      status: entry?.status ?? null,
      error: entry?.error ?? null,
    })),
    stderr: typeof stderr === "string" ? stderr : "",
  });
}

/**
 * Runs one audit with its stderr and console error and warn output captured in the returned
 * `stderr`, in write order, so a failed exit-code assertion prints the audit error output. Each
 * line still reaches its original writer.
 */
async function runAuditCaptured(options) {
  const written = [];
  const record = (text) => written.push(String(text));
  const stderr = process.stderr;
  const originalWrite = stderr.write;
  const originalError = console.error;
  const originalWarn = console.warn;
  let forwarding = false;
  const forward =
    (original) =>
    (...args) => {
      record(`${args.map(String).join(" ")}\n`);
      forwarding = true;
      try {
        return original.apply(console, args);
      } finally {
        forwarding = false;
      }
    };
  try {
    stderr.write = (chunk, ...rest) => {
      if (!forwarding) record(chunk);
      return originalWrite.call(stderr, chunk, ...rest);
    };
    console.error = forward(originalError);
    console.warn = forward(originalWarn);
    const result = await runAudit(options);
    return { ...result, stderr: written.join("") };
  } finally {
    stderr.write = originalWrite;
    console.error = originalError;
    console.warn = originalWarn;
  }
}

function fenced(value) {
  return `Reasoning before the document.\n\n\`\`\`json\n${JSON.stringify(value, null, 2)}\n\`\`\`\n`;
}

function matchDocument(matches = []) {
  return fenced({ matches });
}

function mergeDocument(findings = []) {
  return fenced({ findings });
}

function unmatchedFindingsFromPrompt(prompt) {
  const marker = "Unmatched reviewer findings, supplied by the runtime as JSON:\n";
  const start = prompt.indexOf(marker);
  if (start === -1) return [];
  const line = prompt.slice(start + marker.length).split("\n", 1)[0];
  return JSON.parse(line);
}

function findingsFromPrompt(prompt) {
  const marker = "Reviewer findings, supplied by the runtime as JSON:\n";
  const start = prompt.indexOf(marker);
  if (start === -1) return [];
  const line = prompt.slice(start + marker.length).split("\n", 1)[0];
  return JSON.parse(line);
}

function issueNumbersFromPrompt(prompt) {
  return [...prompt.matchAll(/^#(\d+) \[(?:OPEN|CLOSED)\] /gm)].map((match) => Number(match[1]));
}

function fakeGh({ issues = [] } = {}) {
  const calls = [];
  const all = issues.map((issue) => ({ ...issue }));
  let next = Math.max(0, ...all.map((issue) => issue.number)) + 1;
  const gh = async (args) => {
    calls.push(args);
    if (args[0] === "issue" && args[1] === "list") {
      return { status: 0, stdout: JSON.stringify(all), stderr: "" };
    }
    if (args[0] === "issue" && args[1] === "create") {
      const title = args[args.indexOf("--title") + 1];
      const number = next;
      next += 1;
      const url = `https://github.com/o/r/issues/${number}`;
      all.push({ number, title, state: "OPEN", url });
      return { status: 0, stdout: `${url}\n`, stderr: "" };
    }
    return { status: 1, stdout: "", stderr: `unexpected gh ${args.join(" ")}` };
  };
  return { gh, calls, issues: all };
}

function fakeTurns({ reviewers = {}, consolidations = [] } = {}) {
  const calls = [];
  const queue = [...consolidations];
  const runTurn = async (request) => {
    calls.push(request);
    if (request.roleName === "reviewer") {
      const value = reviewers[request.kind];
      if (value instanceof Error) throw value;
      if (typeof value === "function") return value(request);
      return value ?? fenced({ findings: [] });
    }
    const value = queue.shift();
    if (value instanceof Error) throw value;
    return value ?? fenced({ findings: [] });
  };
  return { runTurn, calls };
}

// Process: the audit checkout and its identity are real Git state, so the one shared repository and
// checkout are built once and a case that writes into the checkout gets its own copy.
// One clean repository and checkout serve the cases that never change them. A case that writes
// into the checkout asks for its own, so the shared state stays immutable across cases.
async function preparedAudit({ ownWorkTree = false, ...overrides } = {}) {
  const base = await mkdtemp(join(tmpdir(), "audit-it-"));
  roots.push(base);
  const workTree = ownWorkTree ? await auditWorkTree(base, sharedRevision) : sharedWorkTree;
  return {
    id: "20260101-000000-test",
    repo: removeRepo,
    repoKey: "abc123abc123",
    base: "main",
    revision: sharedRevision,
    workTreeRoot: join(base, "root"),
    reviewers: [
      { kind: "claude", model: null, effort: null },
      { kind: "agy", model: null, effort: null },
    ],
    worker: { kind: "codex", model: null, effort: null },
    timeout: null,
    reviewerSandbox: null,
    setupCmd: null,
    setupTimeout: 600,
    mode: "start",
    ...overrides,
    workTree,
  };
}

const depsWith = (workTree) => ({ createWorkTree: async () => workTree });
// A faked failed read must not start the real system reads where the CI step sets the opt-in.
// A real read keeps the record, so that a recurrence on CI is recorded.
const noRecord = async () => {};

// Usefulness: issue #2642 names the work tree that a failed or timed-out audit `worktree add` can
// leave, with no branch. Not redundant: no other test reaches the audit creation report.
test("a failed audit work tree add names the path that can remain", async () => {
  for (const [outcome, error] of [
    [{ exitCode: 128, stderr: "boom" }, "boom"],
    [{ exitCode: 0, timedOut: true }, "timed out"],
  ]) {
    const prepared = await preparedAudit();
    const workTree = join(prepared.workTreeRoot, "revision");
    const calls = [];
    const runner = async (_file, args) => {
      calls.push(args.slice(0, 2).join(" "));
      await mkdir(workTree);
      return { stdout: "", stderr: "", timedOut: false, ...outcome };
    };

    const { summary } = await runAuditCaptured({
      prepared,
      runsRoot: join(prepared.workTreeRoot, "runs"),
      gh: fakeGh().gh,
      deps: {
        createWorkTree: (options) => createAuditWorkTree(options, { runner }),
        runTurn: fakeTurns().runTurn,
      },
    });

    expect(summary).toMatchObject({
      pauseReason: "work-tree-failed",
      reason: `the audit work tree was not created: the work tree ${workTree} can remain: git worktree failed: ${error}`,
    });
    expect(calls).toEqual(["worktree add"]);
    expect(await pathIdentity(workTree)).not.toBe(null);
  }
});

// Usefulness: issue #2642 keeps the leftover of a work tree add that SIGINT ends. Not redundant: the
// interrupted stop replaces the reason of the failed step.
test("an audit interrupted during a failed work tree add keeps the leftover path", async () => {
  const prepared = await preparedAudit();
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const workTree = join(prepared.workTreeRoot, "revision");
  const abort = new AbortController();
  const calls = [];
  const runner = async (_file, args) => {
    calls.push(args.slice(0, 2).join(" "));
    await mkdir(workTree);
    abort.abort(new Error("stopped in the add"));
    return { exitCode: 130, stdout: "", stderr: "", timedOut: false };
  };

  const result = await runAuditCaptured({
    prepared,
    runsRoot,
    gh: fakeGh().gh,
    signal: abort.signal,
    deps: { createWorkTree: (options) => createAuditWorkTree(options, { runner }) },
  });

  const reason = `interrupted by SIGINT: the work tree ${workTree} can remain`;
  expect(result.exitCode, failureMessage(result.summary, result.stderr)).toBe(130);
  const expected = { status: "interrupted", pauseReason: "interrupted", reason };
  expect(result.summary).toMatchObject(expected);
  expect(await readAudit(runsRoot, prepared.id)).toMatchObject(expected);
  expect(calls).toEqual(["worktree add"]);
  expect(await pathIdentity(workTree)).not.toBe(null);
});

// Usefulness: an audit reviewer receives the audit prompt with safety rules, and Codex defaults to no sandbox (ADR 0038).
test("an audit reviewer receives the reviewer prompt and codex defaults to no sandbox", async () => {
  const prepared = await preparedAudit({
    reviewers: [
      { kind: "codex", model: null, effort: null },
      { kind: "claude", model: null, effort: null },
    ],
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const gh = fakeGh();
  const turns = fakeTurns({
    reviewers: {
      codex: fenced({ findings: [] }),
      claude: fenced({ findings: [] }),
    },
    consolidations: [fenced({ findings: [] })],
  });
  await runAuditCaptured({
    prepared,
    runsRoot,
    gh: gh.gh,
    deps: { ...depsWith(prepared.workTree), runTurn: turns.runTurn },
  });

  const codex = turns.calls.find((call) => call.roleName === "reviewer" && call.kind === "codex");
  const claude = turns.calls.find((call) => call.roleName === "reviewer" && call.kind === "claude");
  expect(codex.prompt).not.toContain("agent-loop-report");
  expect(codex.prompt).not.toContain("End your response with this block, kept short.");
  expect(codex.prompt).toContain("machine-wide test slot");
  expect(codex.prompt).toContain("Never read, print, or quote `.env`");
  expect(codex.prompt).toContain("Never stop, kill, or signal a process");
  expect(codex.prompt).toContain("Sandbox note, supplied by the runtime:");
  expect(codex.prompt).toContain("no sandbox");
  expect(codex.sandboxMode).toBe("none");
  expect(claude.sandboxMode).toBeNull();
  // The plan-mode guard follows the CLI of each audit reviewer (#2758).
  expect(claude.prompt).toContain("Plan mode only guards the reviewed files against edits");
  expect(codex.prompt).not.toContain("Plan mode");
});

// Usefulness: a reviewer that changes the audit checkout fails that audit and stops for the
// owner, leaving the file as found and launching no later reviewer or create (ADR 0019).
test("a reviewer that changes the checkout stops for the owner and leaves the file", async () => {
  const prepared = await preparedAudit({ ownWorkTree: true });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const gh = fakeGh();
  const turns = fakeTurns({
    reviewers: {
      claude: async (request) => {
        await writeFile(join(request.cwd, "mutation.txt"), "changed\n");
        return fenced({ findings: [{ title: "Contaminated", body: "Body", evidence: "" }] });
      },
      agy: fenced({ findings: [{ title: "Clean", body: "Body", evidence: "" }] }),
    },
  });
  const { exitCode, summary, stderr } = await runAuditCaptured({
    prepared,
    runsRoot,
    gh: gh.gh,
    deps: { ...depsWith(prepared.workTree), runTurn: turns.runTurn },
  });

  expect(exitCode, failureMessage(summary, stderr)).toBe(1);
  expect(summary.status, failureMessage(summary, stderr)).toBe("needs-owner");
  expect(summary.pauseReason, failureMessage(summary, stderr)).toBe("work-tree-changed");
  expect(summary.reason).toContain("1 changed path");
  expect(summary.reviewers[0].status).toBe("failed");
  expect(summary.reviewers[1].status).toBe("pending");
  expect(summary.issues).toEqual([]);
  expect(turns.calls.some((call) => call.roleName === "worker")).toBe(false);
  expect(turns.calls.filter((call) => call.roleName === "reviewer")).toHaveLength(1);
  expect(gh.calls.some((args) => args[1] === "create")).toBe(false);
  const status = await git(["status", "--porcelain"], prepared.workTree.path);
  expect(status.stdout).toContain("mutation.txt");
  expect(await readFile(join(prepared.workTree.path, "mutation.txt"), "utf8")).toBe("changed\n");
});

// Usefulness: the post-reviewer checkout read leaves the Git index unchanged, so a blocked index
// rewrite on Windows cannot make the next read report a false dirty tree (issue #2125). A stale
// stat on a tracked file makes a lock-taking `git status` rewrite the index on every platform.
test("the post-reviewer checkout read leaves the Git index unchanged", async () => {
  const prepared = await preparedAudit({ ownWorkTree: true });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const gh = fakeGh();
  const indexPath = await auditIndexPath(prepared.workTree.path);
  const tracked = join(prepared.workTree.path, "init.txt");
  // A modification time that no index entry holds forces Git to refresh this entry.
  const stale = new Date(Date.now() - 86_400_000);
  let check;
  const turns = fakeTurns({
    reviewers: {
      claude: async () => {
        await utimes(tracked, stale, stale);
        check = {
          first: await readFile(indexPath),
          firstMtime: (await stat(indexPath)).mtimeMs,
        };
        return fenced({ findings: [] });
      },
      agy: async () => {
        check.second = await readFile(indexPath);
        check.secondMtime = (await stat(indexPath)).mtimeMs;
        return fenced({ findings: [] });
      },
    },
    consolidations: [fenced({ findings: [] })],
  });

  const { exitCode, summary, stderr } = await runAuditCaptured({
    prepared,
    runsRoot,
    gh: gh.gh,
    deps: { ...depsWith(prepared.workTree), runTurn: turns.runTurn },
  });

  expect(exitCode, failureMessage(summary, stderr)).toBe(0);
  expect(summary.pauseReason).toBeNull();
  expect(turns.calls.filter((call) => call.roleName === "reviewer")).toHaveLength(2);
  expect(check.second.equals(check.first), "the post-reviewer read rewrote the Git index").toBe(
    true,
  );
  expect(check.secondMtime).toBe(check.firstMtime);
});

// Usefulness: a reviewer turn that commits moves the frozen revision, so the audit stops for the
// owner as work-tree-changed and starts no later reviewer (ADR 0019, ADR 0109). The read still
// reports a real change while it takes no optional Git lock.
test("a reviewer that moves the checkout revision stops for the owner", async () => {
  const prepared = await preparedAudit({ ownWorkTree: true });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const gh = fakeGh();
  const turns = fakeTurns({
    reviewers: {
      claude: async (request) => {
        await git(
          [
            "-c",
            "user.name=Tester",
            "-c",
            "user.email=test@example.com",
            "commit",
            "--allow-empty",
            "-m",
            "move",
          ],
          request.cwd,
        );
        return fenced({ findings: [{ title: "Moved", body: "Body", evidence: "" }] });
      },
      agy: fenced({ findings: [] }),
    },
  });

  const { exitCode, summary, stderr } = await runAuditCaptured({
    prepared,
    runsRoot,
    gh: gh.gh,
    deps: { ...depsWith(prepared.workTree), runTurn: turns.runTurn },
  });

  expect(exitCode, failureMessage(summary, stderr)).toBe(1);
  expect(summary.status, failureMessage(summary, stderr)).toBe("needs-owner");
  expect(summary.pauseReason, failureMessage(summary, stderr)).toBe("work-tree-changed");
  const moved = (await git(["rev-parse", "HEAD"], prepared.workTree.path)).stdout;
  expect(summary.reason).toContain(moved);
  expect(summary.reason).not.toContain("changed path");
  expect(summary.reviewers[0].status).toBe("failed");
  expect(summary.reviewers[1].status).toBe("pending");
  expect(summary.issues).toEqual([]);
  expect(turns.calls.filter((call) => call.roleName === "reviewer")).toHaveLength(1);
  expect(gh.calls.some((args) => args[1] === "create")).toBe(false);
  expect(moved).not.toBe(prepared.revision);
});

// Usefulness: a failed post-reviewer Git read is named as a read failure, not as a reviewer
// change, and it starts no later reviewer, consolidation, or create.
test("a failed post-reviewer read pauses and starts no later reviewer", async () => {
  const prepared = await preparedAudit();
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const gh = fakeGh();
  const turns = fakeTurns({
    reviewers: {
      claude: fenced({ findings: [{ title: "Kept", body: "Body", evidence: "" }] }),
      agy: fenced({ findings: [] }),
    },
  });
  const { exitCode, summary, stderr } = await runAuditCaptured({
    prepared,
    runsRoot,
    gh: gh.gh,
    deps: {
      recordSystemState: noRecord,
      ...depsWith(prepared.workTree),
      runTurn: turns.runTurn,
      readCheckout: async () => ({ kind: "frozen" }),
      readCheckoutAfterReview: async () => ({
        kind: "failed",
        head: { exitCode: 1, timedOut: false },
        status: { exitCode: 0, timedOut: false },
      }),
    },
  });

  expect(exitCode, failureMessage(summary, stderr)).toBe(1);
  expect(summary.status, failureMessage(summary, stderr)).toBe("paused");
  expect(summary.pauseReason, failureMessage(summary, stderr)).toBe("checkout-read-failed");
  expect(summary.reason).toContain("git rev-parse HEAD exit 1");
  expect(summary.reason).toContain("git status --porcelain exit 0");
  expect(summary.reviewers[0].status).toBe("failed");
  expect(summary.reviewers[0].error).toContain("checkout read failed");
  expect(summary.reviewers[1].status).toBe("pending");
  expect(turns.calls.filter((call) => call.roleName === "reviewer")).toHaveLength(1);
  expect(turns.calls.some((call) => call.roleName === "worker")).toBe(false);
  expect(gh.calls.some((args) => args[1] === "create")).toBe(false);
});

// Usefulness: a failed checkout read logs the cross-process record one line per entry inside its
// time window, so the 300-character log cut cannot drop a pid that correlates with the failed Git
// read, and an entry outside the window stays out. Not redundant: the reason text names no such
// record, and no other test logs it.
test("a failed checkout read logs the record of its window, one line per entry", async () => {
  const prepared = await preparedAudit();
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const gh = fakeGh();
  const dir = await mkdtemp(join(tmpdir(), "audit-process-end-"));
  const saved = process.env[PROCESS_END_LOG_ENV];
  process.env[PROCESS_END_LOG_ENV] = join(dir, "kills.log");
  const pids = [999999901, 999999909, 999999917, 999999925];
  try {
    const { exitCode, summary, stderr } = await runAuditCaptured({
      prepared,
      runsRoot,
      gh: gh.gh,
      deps: {
        recordSystemState: noRecord,
        ...depsWith(prepared.workTree),
        runTurn: async () => {
          throw new Error("no turn expected");
        },
        // The fixture times are sampled when the read runs, so a slow setup cannot age them out
        // of the capture window.
        readCheckout: async () => {
          const at = Date.now();
          for (const pid of pids) recordProcessEnd({ pid, status: 128, at });
          recordProcessEnd({ pid: 999999899, status: 128, at: at - 60_000 });
          return {
            kind: "failed",
            head: { exitCode: 0, timedOut: false },
            status: { exitCode: 1, timedOut: false, durationMs: 100 },
          };
        },
      },
    });

    expect(exitCode, failureMessage(summary, stderr)).toBe(1);
    expect(summary.pauseReason, failureMessage(summary, stderr)).toBe("checkout-read-failed");
    const lines = stderr.split("\n").filter((line) => line.includes("process-tree end"));
    expect(lines).toHaveLength(pids.length);
    for (const pid of pids) {
      expect(lines.filter((line) => line.includes(`target pid ${pid} `))).toHaveLength(1);
    }
    expect(lines.every((line) => line.trimEnd().endsWith("exit 128"))).toBe(true);
    expect(stderr).toMatch(
      /process-tree end \d\d:\d\d:\d\d\.\d\d\d from pid \d+ target pid 999999925 exit 128/,
    );
    expect(stderr).not.toContain("target pid 999999899 ");
  } finally {
    if (saved === undefined) delete process.env[PROCESS_END_LOG_ENV];
    else process.env[PROCESS_END_LOG_ENV] = saved;
    await removePath(dir);
  }
});

// Usefulness: the capture window starts at the read's first Git command, not at an estimate from
// the longer of two sequential commands, so an entry from during the first command is logged.
// Not redundant: the record test writes its entries at the read time, inside any window.
test("the capture window starts before the first Git command of the read", async () => {
  const prepared = await preparedAudit();
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const gh = fakeGh();
  const dir = await mkdtemp(join(tmpdir(), "audit-process-end-start-"));
  const saved = process.env[PROCESS_END_LOG_ENV];
  process.env[PROCESS_END_LOG_ENV] = join(dir, "kills.log");
  const base = Date.now();
  try {
    // 11 s before the read: inside [start - 5 s, end + 5 s] with a start 8 s ahead, and outside an
    // estimate that subtracts only the longer command's 4 s from the end.
    recordProcessEnd({ pid: 999999777, status: 128, at: base - 11_000 });
    const { exitCode, summary, stderr } = await runAuditCaptured({
      prepared,
      runsRoot,
      gh: gh.gh,
      deps: {
        recordSystemState: noRecord,
        ...depsWith(prepared.workTree),
        runTurn: async () => {
          throw new Error("no turn expected");
        },
        readCheckout: async () => ({
          kind: "failed",
          startedAt: base - 8000,
          head: { exitCode: 0, timedOut: false, durationMs: 4000 },
          status: { exitCode: 1, timedOut: false, durationMs: 4000 },
        }),
      },
    });

    expect(exitCode, failureMessage(summary, stderr)).toBe(1);
    expect(summary.pauseReason, failureMessage(summary, stderr)).toBe("checkout-read-failed");
    expect(stderr).toContain("target pid 999999777 ");
  } finally {
    if (saved === undefined) delete process.env[PROCESS_END_LOG_ENV];
    else process.env[PROCESS_END_LOG_ENV] = saved;
    await removePath(dir);
  }
});

// Usefulness: the record is evidence only. Each case compares a whole stop with the record off.
const FAILED_READ = {
  kind: "failed",
  head: { exitCode: 0, timedOut: false },
  status: { exitCode: 1, timedOut: false },
};

/** The deps that fail the checkout read at `caller`; `onRead` runs inside that read. */
function failedReadAt(caller, onRead = () => {}) {
  const fail = async () => {
    onRead();
    return FAILED_READ;
  };
  if (caller === "entry") return { readCheckout: fail };
  return {
    readCheckout: async () => ({ kind: "frozen" }),
    readCheckoutAfterReview: fail,
  };
}

/** Polls `condition` for at most 5 s, so that a missing state fails with its name. */
async function until(name, condition) {
  const end = Date.now() + 5000;
  while (!(await condition())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${name}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const savedStop = async (runsRoot, id) =>
  (await readAudit(runsRoot, id))?.pauseReason === "checkout-read-failed";

/** One audit run that fails its read at `caller`, reduced to what the record must not change. */
async function failedReadStop(caller, record, { cancelInRead = false, abort } = {}) {
  const prepared = await preparedAudit();
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const controller = abort ?? new AbortController();
  const turns = fakeTurns();
  const { exitCode, summary } = await runAudit({
    prepared,
    runsRoot,
    gh: fakeGh().gh,
    signal: controller.signal,
    deps: {
      ...depsWith(prepared.workTree),
      runTurn: turns.runTurn,
      recordSystemState: (options) => record(options, { runsRoot, prepared, controller }),
      ...failedReadAt(caller, () => {
        if (cancelInRead) controller.abort();
      }),
    },
  });
  const {
    createdAt: _createdAt,
    updatedAt: _updatedAt,
    workTreeRoot: _workTreeRoot,
    ...state
  } = await readAudit(runsRoot, prepared.id);
  return {
    exitCode,
    status: summary.status,
    pauseReason: summary.pauseReason,
    reason: summary.reason,
    state,
    reviewerTurns: turns.calls.length,
  };
}

describe.each(["entry", "post-reviewer"])(
  "a failed %s read with the system state record",
  (caller) => {
    test("stops the same with a record that throws, rejects, or is canceled", async () => {
      const off = await failedReadStop(caller, async () => {});
      expect(off).toMatchObject({
        exitCode: 1,
        status: "paused",
        pauseReason: "checkout-read-failed",
        reviewerTurns: caller === "entry" ? 0 : 1,
      });
      if (caller === "post-reviewer") expect(off.state.reviewers[0].status).toBe("failed");

      const throwing = await failedReadStop(caller, () => {
        throw new Error("record broke");
      });
      const rejecting = await failedReadStop(caller, async () => {
        throw new Error("record broke");
      });
      let ended = false;
      const canceled = await failedReadStop(
        caller,
        async ({ signal }, { runsRoot, prepared, controller }) => {
          await until("the saved stop", () => savedStop(runsRoot, prepared.id));
          controller.abort();
          ended = signal.aborted;
        },
      );
      expect(ended).toBe(true);
      expect(throwing).toEqual(off);
      expect(rejecting).toEqual(off);
      expect(canceled).toEqual(off);
    });

    test("is interrupted by a cancel in the read, with the record off or slow", async () => {
      const off = await failedReadStop(caller, async () => {}, { cancelInRead: true });
      expect(off).toMatchObject({ exitCode: 130, status: "interrupted" });
      const slow = await failedReadStop(
        caller,
        () => new Promise((resolve) => setTimeout(resolve, 50)),
        { cancelInRead: true },
      );
      expect(slow).toEqual(off);
    });

    test("saves the stop and, after a good release, waits for the record with the lock free", async () => {
      const prepared = await preparedAudit();
      const runsRoot = join(prepared.workTreeRoot, "runs");
      const { promise: recorded, resolve: endRecord } = Promise.withResolvers();
      const deps = {
        ...depsWith(prepared.workTree),
        runTurn: fakeTurns().runTurn,
        ...failedReadAt(caller),
      };
      let returned = false;
      const first = runAudit({
        prepared,
        runsRoot,
        gh: fakeGh().gh,
        deps: { ...deps, recordSystemState: () => recorded },
      }).then((result) => {
        returned = true;
        return result;
      });
      try {
        await until("the saved stop", () => savedStop(runsRoot, prepared.id));
        await until("the free lock", async () => {
          const release = await tryStateLock(auditPaths(runsRoot).lock(prepared.id), {
            label: "Audit",
            noun: "audit",
          });
          await release?.();
          return release !== null;
        });
        const resumed = await runAudit({
          prepared: { ...prepared, mode: "resume" },
          runsRoot,
          gh: fakeGh().gh,
          deps: { ...deps, recordSystemState: noRecord },
        });
        expect(resumed.summary.pauseReason).toBe("checkout-read-failed");
        expect(returned).toBe(false);
      } finally {
        endRecord();
      }
      expect((await first).exitCode).toBe(1);
    });
  },
);

// Usefulness: a lock release that rejects neither skips the wait for the record nor loses its own
// error. Not redundant: the record tests above release the lock. One caller, as both share the path.
test("waits for the record when the lock release rejects, and returns the release error", async () => {
  const prepared = await preparedAudit();
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const lock = auditPaths(runsRoot).lock(prepared.id);
  const { promise: recorded, resolve: endRecord } = Promise.withResolvers();
  let settled = false;
  const outcome = runAudit({
    prepared,
    runsRoot,
    gh: fakeGh().gh,
    deps: {
      ...depsWith(prepared.workTree),
      runTurn: fakeTurns().runTurn,
      ...failedReadAt("entry"),
      // A directory at the lock path makes the removal of the lock reject.
      recordSystemState: () => {
        rmSync(lock);
        mkdirSync(lock);
        return recorded;
      },
    },
  })
    .then(
      () => null,
      (error) => error,
    )
    .finally(() => (settled = true));
  try {
    await until("the saved stop", () => savedStop(runsRoot, prepared.id));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(settled).toBe(false);
  } finally {
    endRecord();
  }
  expect(await outcome).toMatchObject({ code: "ERR_FS_EISDIR" });
});

// Usefulness: only a failed read starts the record, never a frozen, dirty, or moved checkout. Not
// redundant: the module tests do not choose the checkout kind.
test.each([
  [{ kind: "frozen" }],
  [{ kind: "dirty", paths: 1 }],
  [{ kind: "changed-head", head: "a".repeat(40), revision: "b".repeat(40) }],
])("a $kind checkout starts no system state record", async (checkout) => {
  const prepared = await preparedAudit();
  const record = vi.fn(async () => {});
  await runAuditCaptured({
    prepared,
    runsRoot: join(prepared.workTreeRoot, "runs"),
    gh: fakeGh().gh,
    deps: {
      ...depsWith(prepared.workTree),
      recordSystemState: record,
      runTurn: fakeTurns({
        reviewers: { claude: fenced({ findings: [] }), agy: fenced({ findings: [] }) },
      }).runTurn,
      readCheckout: async () => checkout,
      readCheckoutAfterReview: async () => checkout,
    },
  });
  expect(record).not.toHaveBeenCalled();
});

// Usefulness: a reviewer whose post-turn read failed is not succeeded, so a resume runs it again.
test("a resume reruns a reviewer after a failed post-reviewer read", async () => {
  const prepared = await preparedAudit();
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const gh = fakeGh();
  const turns = fakeTurns({
    reviewers: { claude: fenced({ findings: [] }), agy: fenced({ findings: [] }) },
  });
  let afterReads = 0;
  const deps = {
    recordSystemState: noRecord,
    ...depsWith(prepared.workTree),
    runTurn: turns.runTurn,
    readCheckout: async () => ({ kind: "frozen" }),
    readCheckoutAfterReview: async () =>
      afterReads++ === 0
        ? {
            kind: "failed",
            head: { exitCode: 1, timedOut: false },
            status: { exitCode: 0, timedOut: false },
          }
        : { kind: "frozen" },
  };

  const first = await runAuditCaptured({ prepared, runsRoot, gh: gh.gh, deps });
  expect(first.exitCode, failureMessage(first.summary, first.stderr)).toBe(1);
  expect(first.summary.pauseReason, failureMessage(first.summary, first.stderr)).toBe(
    "checkout-read-failed",
  );
  expect(first.summary.reviewers[0].status).toBe("failed");

  const second = await runAuditCaptured({
    prepared: { ...prepared, mode: "resume" },
    runsRoot,
    gh: gh.gh,
    deps,
  });
  expect(second.exitCode, failureMessage(second.summary, second.stderr)).toBe(0);
  expect(
    turns.calls.filter((call) => call.roleName === "reviewer" && call.kind === "claude"),
  ).toHaveLength(2);
});

// Usefulness: a failed checkout read keeps the saved findings, and a later frozen read resumes.
test("a failed read keeps saved findings and a later frozen read continues", async () => {
  const prepared = await preparedAudit();
  const runsRoot = join(prepared.workTreeRoot, "runs");
  await pausedAudit(prepared, { reviewerTwo: new Error("failed") });
  const gh = fakeGh();
  const turns = fakeTurns({ reviewers: { agy: fenced({ findings: [] }) } });
  let reads = 0;
  const deps = {
    recordSystemState: noRecord,
    ...depsWith(prepared.workTree),
    runTurn: turns.runTurn,
    readCheckoutAfterReview: async () => ({ kind: "frozen" }),
    readCheckout: async () =>
      reads++ === 0
        ? {
            kind: "failed",
            head: { exitCode: 1, timedOut: false },
            status: { exitCode: 1, timedOut: false },
          }
        : { kind: "frozen" },
  };

  const first = await runAuditCaptured({
    prepared: { ...prepared, mode: "resume" },
    runsRoot,
    gh: gh.gh,
    deps,
  });
  expect(first.exitCode, failureMessage(first.summary, first.stderr)).toBe(1);
  expect(first.summary.status, failureMessage(first.summary, first.stderr)).toBe("paused");
  expect(first.summary.pauseReason, failureMessage(first.summary, first.stderr)).toBe(
    "checkout-read-failed",
  );
  expect(first.summary.reviewers[0].status).toBe("succeeded");
  expect(first.summary.reviewers[0].findings).toBe(1);
  expect(turns.calls).toHaveLength(0);
  expect((await readAudit(runsRoot, prepared.id)).reviewers[0].findings).toHaveLength(1);

  const second = await runAuditCaptured({
    prepared: { ...prepared, mode: "resume" },
    runsRoot,
    gh: gh.gh,
    deps,
  });
  expect(second.exitCode, failureMessage(second.summary, second.stderr)).toBe(0);
  expect(turns.calls.filter((call) => call.roleName === "reviewer")).toHaveLength(1);
});

// Usefulness: a cancel during a failed read is an interruption that keeps the saved findings
// and the approval, because no change was proven.
test("a cancel during a failed read keeps saved findings and approval", async () => {
  const prepared = await preparedAudit();
  const runsRoot = join(prepared.workTreeRoot, "runs");
  await pausedAudit(prepared, {
    reviewerTwo: new Error("failed"),
    approvedPartial: true,
    approvedRevision: prepared.revision,
    approvedFailed: [1],
  });
  const abort = new AbortController();
  const result = await runAuditCaptured({
    prepared: { ...prepared, mode: "resume" },
    runsRoot,
    gh: fakeGh().gh,
    signal: abort.signal,
    deps: {
      recordSystemState: noRecord,
      readCheckout: async () => {
        abort.abort(new Error("stopped in the read"));
        return {
          kind: "failed",
          head: { exitCode: 1, timedOut: false },
          status: { exitCode: 1, timedOut: false },
        };
      },
    },
  });

  expect(result.exitCode, failureMessage(result.summary, result.stderr)).toBe(130);
  expect(result.summary.status).toBe("interrupted");
  expect(result.summary.reason).toBe("interrupted by SIGINT");
  const stored = await readAudit(runsRoot, prepared.id);
  expect(stored.approvedPartial).toBe(true);
  expect(stored.reviewers[0].findings).toHaveLength(1);
});

// Usefulness: a canceled run that proved a change at the entry read still discards the saved
// findings and the approval, so a later run cannot use them after the owner restores.
test("a cancel at the entry read with a proven change discards findings and approval", async () => {
  const prepared = await preparedAudit();
  const runsRoot = join(prepared.workTreeRoot, "runs");
  await pausedAudit(prepared, {
    reviewerTwo: new Error("failed"),
    approvedPartial: true,
    approvedRevision: prepared.revision,
    approvedFailed: [1],
  });
  const abort = new AbortController();
  const result = await runAuditCaptured({
    prepared: { ...prepared, mode: "resume" },
    runsRoot,
    gh: fakeGh().gh,
    signal: abort.signal,
    deps: {
      readCheckout: async () => {
        abort.abort(new Error("stopped in the read"));
        return { kind: "changed-head", head: "f".repeat(40), revision: prepared.revision };
      },
    },
  });

  expect(result.exitCode, failureMessage(result.summary, result.stderr)).toBe(130);
  expect(result.summary.status).toBe("interrupted");
  const stored = await readAudit(runsRoot, prepared.id);
  expect(stored.approvedPartial).toBe(false);
  expect(stored.reviewers[0].findings).toHaveLength(0);
});

// Usefulness: a canceled run that proved a change after a reviewer turn still discards the saved
// findings and a stale approval, because the change is proven before the cancel is handled.
test("a cancel at the post-reviewer read with a proven change discards findings", async () => {
  const prepared = await preparedAudit();
  const runsRoot = join(prepared.workTreeRoot, "runs");
  await pausedAudit(prepared, {
    reviewerTwo: new Error("failed"),
    approvedPartial: true,
    approvedRevision: prepared.revision,
    approvedFailed: [0],
  });
  const abort = new AbortController();
  const turns = fakeTurns({ reviewers: { agy: fenced({ findings: [] }) } });
  const result = await runAuditCaptured({
    prepared: { ...prepared, mode: "resume" },
    runsRoot,
    gh: fakeGh().gh,
    signal: abort.signal,
    deps: {
      runTurn: turns.runTurn,
      readCheckout: async () => ({ kind: "frozen" }),
      readCheckoutAfterReview: async () => {
        abort.abort(new Error("stopped in the read"));
        return { kind: "changed-head", head: "f".repeat(40), revision: prepared.revision };
      },
    },
  });

  expect(result.exitCode, failureMessage(result.summary, result.stderr)).toBe(130);
  expect(result.summary.status).toBe("interrupted");
  const stored = await readAudit(runsRoot, prepared.id);
  expect(stored.approvedPartial).toBe(false);
  expect(stored.reviewers[0].findings).toHaveLength(0);
});

async function pausedAudit(
  prepared,
  {
    reviewerOne = null,
    reviewerTwo = null,
    reviewerOneFindings = [{ title: "Old result", body: "Old body", evidence: "" }],
    ...overrides
  } = {},
) {
  const state = {
    id: prepared.id,
    repo: prepared.repo,
    repoKey: prepared.repoKey,
    createdAt: new Date().toISOString(),
    base: "main",
    revision: prepared.revision,
    workTreeRoot: prepared.workTreeRoot,
    workTree: prepared.workTree,
    settings: {
      reviewers: prepared.reviewers,
      worker: prepared.worker,
      timeout: null,
      reviewerSandbox: null,
      setupCmd: null,
      setupTimeout: 600,
    },
    status: "paused",
    pauseReason: "audit-failed",
    reason: "the audit did not succeed for: agy",
    approvedPartial: false,
    approvedRevision: null,
    approvedFailed: [],
    approvedAt: null,
    reviewers: [
      {
        index: 0,
        kind: "claude",
        model: null,
        effort: null,
        status: reviewerOne === null ? "succeeded" : "failed",
        error: null,
        findings: reviewerOne === null ? reviewerOneFindings : [],
        auditedRevision: reviewerOne === null ? prepared.revision : null,
        clean: reviewerOne === null ? true : null,
      },
      {
        index: 1,
        kind: "agy",
        model: null,
        effort: null,
        status: reviewerTwo === null ? "succeeded" : "failed",
        error: null,
        findings: reviewerTwo === null ? [] : [],
        auditedRevision: reviewerTwo === null ? prepared.revision : null,
        clean: reviewerTwo === null ? true : null,
      },
    ],
    existingIssues: [],
    consolidation: {
      status: "succeeded",
      error: null,
      findings: [{ title: "Old result", body: "Old body", evidence: "", existingIssue: null }],
    },
    pendingCreate: null,
    created: [],
    issues: [],
    ...overrides,
  };
  await mkdir(auditPaths(join(prepared.workTreeRoot, "runs")).root, { recursive: true });
  await writeAudit(join(prepared.workTreeRoot, "runs"), state);
  return state;
}

// Usefulness: a resume that finds a moved HEAD stops for the owner, leaves the checkout as
// found, and discards the saved findings so the old result cannot feed creation.
test("a resume stops for the owner when the checkout moved", async () => {
  const prepared = await preparedAudit({ ownWorkTree: true });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  await pausedAudit(prepared);
  await git(
    [
      "-c",
      "user.name=Tester",
      "-c",
      "user.email=test@example.com",
      "commit",
      "--allow-empty",
      "-m",
      "move",
    ],
    prepared.workTree.path,
  );
  const moved = (await git(["rev-parse", "HEAD"], prepared.workTree.path)).stdout;
  const gh = fakeGh();
  const blocked = fakeTurns();

  const first = await runAuditCaptured({
    prepared: { ...prepared, mode: "resume" },
    runsRoot,
    gh: gh.gh,
    deps: { ...depsWith(prepared.workTree), runTurn: blocked.runTurn },
  });

  expect(first.exitCode, failureMessage(first.summary, first.stderr)).toBe(1);
  expect(first.summary.status, failureMessage(first.summary, first.stderr)).toBe("needs-owner");
  expect(first.summary.pauseReason, failureMessage(first.summary, first.stderr)).toBe(
    "work-tree-changed",
  );
  expect(first.summary.issues).toEqual([]);
  expect(blocked.calls).toHaveLength(0);
  expect(gh.calls.some((args) => args[1] === "create")).toBe(false);
  expect((await git(["rev-parse", "HEAD"], prepared.workTree.path)).stdout).toBe(moved);

  await git(["reset", "--hard", prepared.revision], prepared.workTree.path);
  const turns = fakeTurns({
    reviewers: {
      claude: fenced({ findings: [{ title: "Fresh", body: "Body", evidence: "" }] }),
      agy: fenced({ findings: [] }),
    },
    consolidations: [mergeDocument([{ sources: [0], title: "Fresh", body: "Body", evidence: "" }])],
  });
  const second = await runAuditCaptured({
    prepared: { ...prepared, mode: "resume" },
    runsRoot,
    gh: gh.gh,
    deps: { ...depsWith(prepared.workTree), runTurn: turns.runTurn },
  });

  expect(second.exitCode, failureMessage(second.summary, second.stderr)).toBe(0);
  expect(turns.calls.filter((call) => call.roleName === "reviewer")).toHaveLength(2);
  expect(second.summary.issues.map((issue) => issue.title)).toEqual(["Fresh"]);
});

// Usefulness: the owner's approval does not feed a saved result from a changed checkout; drift
// discards the approval, and a later approval after the owner restores the checkout proceeds.
test("approve does not feed a saved result from a changed checkout", async () => {
  const prepared = await preparedAudit({ ownWorkTree: true });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  await pausedAudit(prepared, {
    reviewerTwo: new Error("failed"),
    approvedPartial: true,
    approvedRevision: prepared.revision,
    approvedFailed: [1],
  });
  await writeFile(join(prepared.workTree.path, "init.txt"), "dirty\n");
  const gh = fakeGh();
  const blocked = fakeTurns();

  const first = await runAuditCaptured({
    prepared: { ...prepared, mode: "approve" },
    runsRoot,
    gh: gh.gh,
    deps: { ...depsWith(prepared.workTree), runTurn: blocked.runTurn },
  });

  expect(first.exitCode, failureMessage(first.summary, first.stderr)).toBe(1);
  expect(first.summary.status, failureMessage(first.summary, first.stderr)).toBe("needs-owner");
  expect(first.summary.approvedPartial).toBe(false);
  expect(first.summary.issues).toEqual([]);
  expect(blocked.calls).toHaveLength(0);
  expect(gh.calls.some((args) => args[1] === "create")).toBe(false);
  expect(await readFile(join(prepared.workTree.path, "init.txt"), "utf8")).toBe("dirty\n");

  await git(["reset", "--hard", prepared.revision], prepared.workTree.path);
  const turns = fakeTurns({
    reviewers: {
      claude: fenced({ findings: [{ title: "Fresh approval", body: "Body", evidence: "" }] }),
    },
    consolidations: [
      mergeDocument([{ sources: [0], title: "Fresh approval", body: "Body", evidence: "" }]),
    ],
  });
  const second = await runAuditCaptured({
    prepared: { ...prepared, mode: "approve" },
    runsRoot,
    gh: gh.gh,
    deps: { ...depsWith(prepared.workTree), runTurn: turns.runTurn },
  });

  expect(second.exitCode, failureMessage(second.summary, second.stderr)).toBe(0);
  expect(second.summary.approvedPartial).toBe(true);
  expect(second.summary.issues.map((issue) => issue.title)).toEqual(["Fresh approval"]);
  expect(turns.calls.filter((call) => call.roleName === "reviewer")).toHaveLength(1);
});

// Usefulness: a fatal post-turn snapshot failure stops the audit before the next reviewer, so a
// possibly changed checkout is never read by another audit or fed to issue creation.
test("a snapshot failure stops the audit before the next reviewer", async () => {
  const prepared = await preparedAudit();
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const gh = fakeGh();
  const turns = fakeTurns({
    reviewers: {
      claude: () => {
        throw Object.assign(new Error("the post-turn snapshot failed"), {
          name: "SnapshotError",
        });
      },
      agy: fenced({ findings: [{ title: "Later", body: "Body", evidence: "" }] }),
    },
  });
  const { exitCode, summary, stderr } = await runAuditCaptured({
    prepared,
    runsRoot,
    gh: gh.gh,
    deps: { ...depsWith(prepared.workTree), runTurn: turns.runTurn },
  });

  expect(exitCode, failureMessage(summary, stderr)).toBe(1);
  expect(summary.status, failureMessage(summary, stderr)).toBe("paused");
  expect(summary.pauseReason, failureMessage(summary, stderr)).toBe("snapshot-failed");
  expect(summary.reviewers[0].status).toBe("failed");
  expect(summary.reviewers[1].status).toBe("pending");
  expect(summary.issues).toEqual([]);
  expect(turns.calls.filter((call) => call.roleName === "reviewer")).toHaveLength(1);
  expect(turns.calls.some((call) => call.roleName === "worker")).toBe(false);
  expect(gh.calls.some((args) => args[1] === "create")).toBe(false);
});

// Usefulness: setup that changes the audit checkout is a drift, so the run stops for the owner,
// launches no reviewer, and leaves the setup's file as found (ADR 0109).
test("setup that changes the checkout stops for the owner and launches no reviewer", async () => {
  const prepared = await preparedAudit({ ownWorkTree: true });
  await mkdir(prepared.workTreeRoot, { recursive: true });
  const setupScript = join(prepared.workTreeRoot, "setup.cjs");
  await writeFile(setupScript, "require('node:fs').writeFileSync('init.txt','changed');\n");
  prepared.setupCmd = `node ${setupScript}`;
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const gh = fakeGh();
  const turns = fakeTurns();
  const { exitCode, summary, stderr } = await runAuditCaptured({
    prepared,
    runsRoot,
    gh: gh.gh,
    deps: { ...depsWith(prepared.workTree), runTurn: turns.runTurn },
  });

  expect(exitCode, failureMessage(summary, stderr)).toBe(1);
  expect(summary.status, failureMessage(summary, stderr)).toBe("needs-owner");
  expect(summary.pauseReason, failureMessage(summary, stderr)).toBe("work-tree-changed");
  expect(turns.calls).toHaveLength(0);
  expect(gh.calls.some((args) => args[1] === "create")).toBe(false);
  expect(await readFile(join(prepared.workTree.path, "init.txt"), "utf8")).toBe("changed");
});

// Usefulness: a failed setup that changes a tracked file's timestamp must not hide a same-size
// content change on resume, so the setup cleanliness guard still stops the audit (ADR 0109).
test("a resume stops for the owner when setup restores a same-size change at the cached timestamp", async () => {
  const prepared = await preparedAudit({ ownWorkTree: true });
  await mkdir(prepared.workTreeRoot, { recursive: true });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const tracked = join(prepared.workTree.path, "init.txt");
  const original = await readFile(tracked);
  const changed = Buffer.from(original);
  changed[0] = changed[0] === 0x6f ? 0x74 : 0x6f;
  // A whole-second timestamp keeps the index and a restored mtime exactly equal.
  const cached = 1_700_000_000;
  const touched = cached + 60;
  await utimes(tracked, cached, cached);
  expect((await git(["status", "--porcelain"], prepared.workTree.path)).stdout).toBe("");
  prepared.setupCmd = "setup";
  const gh = fakeGh();
  const turns = fakeTurns({
    reviewers: { claude: fenced({ findings: [] }), agy: fenced({ findings: [] }) },
    consolidations: [fenced({ findings: [] })],
  });
  let setupRuns = 0;
  const setup = async () => {
    setupRuns += 1;
    if (setupRuns === 1) {
      // The failed setup changes only the timestamp of the tracked file.
      await utimes(tracked, touched, touched);
      return { exitCode: 1, isCanceled: false };
    }
    // The resumed setup restores a different same-size content at the timestamp before setup.
    await writeFile(tracked, changed);
    await utimes(tracked, cached, cached);
    return { exitCode: 0, isCanceled: false };
  };
  const deps = { ...depsWith(prepared.workTree), runTurn: turns.runTurn, execBounded: setup };

  const first = await runAuditCaptured({ prepared, runsRoot, gh: gh.gh, deps });
  expect(first.summary.pauseReason, failureMessage(first.summary, first.stderr)).toBe(
    "setup-failed",
  );

  const second = await runAuditCaptured({
    prepared: { ...prepared, mode: "resume" },
    runsRoot,
    gh: gh.gh,
    deps,
  });

  expect(second.exitCode, failureMessage(second.summary, second.stderr)).toBe(1);
  expect(second.summary.status, failureMessage(second.summary, second.stderr)).toBe("needs-owner");
  expect(second.summary.pauseReason, failureMessage(second.summary, second.stderr)).toBe(
    "work-tree-changed",
  );
  expect(turns.calls.filter((call) => call.roleName === "reviewer")).toHaveLength(0);
  expect(gh.calls.some((args) => args[1] === "create")).toBe(false);
  expect(await readFile(tracked)).toEqual(changed);
});

// Usefulness: an approval for another failed set does not authorize creation; the stale approval
// is discarded and the audit pauses with no issue.
test("an approval bound to another failed set is discarded", async () => {
  const prepared = await preparedAudit();
  const runsRoot = join(prepared.workTreeRoot, "runs");
  await pausedAudit(prepared, {
    reviewerOne: new Error("failed"),
    approvedPartial: true,
    approvedRevision: prepared.revision,
    approvedFailed: [1],
  });
  const gh = fakeGh();
  const turns = fakeTurns({ reviewers: { claude: new Error("still failed") } });
  const { exitCode, summary, stderr } = await runAuditCaptured({
    prepared: { ...prepared, mode: "resume" },
    runsRoot,
    gh: gh.gh,
    deps: { ...depsWith(prepared.workTree), runTurn: turns.runTurn },
  });

  expect(exitCode, failureMessage(summary, stderr)).toBe(1);
  expect(summary.status, failureMessage(summary, stderr)).toBe("paused");
  expect(summary.pauseReason, failureMessage(summary, stderr)).toBe("audit-failed");
  expect(summary.approvedPartial).toBe(false);
  expect(gh.calls.some((args) => args[1] === "create")).toBe(false);
  expect(turns.calls.filter((call) => call.roleName === "reviewer")).toHaveLength(1);
});

// Usefulness: an approval for another revision does not authorize creation; the stale approval is
// discarded and the audit pauses with no issue.
test("an approval bound to another revision is discarded", async () => {
  const prepared = await preparedAudit();
  const runsRoot = join(prepared.workTreeRoot, "runs");
  await pausedAudit(prepared, {
    reviewerTwo: new Error("failed"),
    approvedPartial: true,
    approvedRevision: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
    approvedFailed: [1],
  });
  const gh = fakeGh();
  const turns = fakeTurns({ reviewers: { agy: new Error("still failed") } });
  const { exitCode, summary, stderr } = await runAuditCaptured({
    prepared: { ...prepared, mode: "resume" },
    runsRoot,
    gh: gh.gh,
    deps: { ...depsWith(prepared.workTree), runTurn: turns.runTurn },
  });

  expect(exitCode, failureMessage(summary, stderr)).toBe(1);
  expect(summary.status, failureMessage(summary, stderr)).toBe("paused");
  expect(summary.pauseReason, failureMessage(summary, stderr)).toBe("audit-failed");
  expect(summary.approvedPartial).toBe(false);
  expect(gh.calls.some((args) => args[1] === "create")).toBe(false);
});

describe("bounded audit reads", () => {
  let prepared;
  beforeAll(async () => {
    prepared = await preparedAudit();
  });

  const isolated = (name) => ({ ...prepared, workTreeRoot: join(prepared.workTreeRoot, name) });
  const runsRootOf = (scoped) => join(scoped.workTreeRoot, "runs");
  const frozenCheckout = async () => ({ kind: "frozen" });
  const replyOnAbort =
    (reply) =>
    (args, cwd, options = {}) =>
      new Promise((resolve) => {
        const end = () => resolve(reply);
        if (options.signal?.aborted) end();
        else options.signal?.addEventListener("abort", end, { once: true });
      });

  // Usefulness: the audit issue read ends at the bound instead of hanging the run.
  test("an audit issue read that never returns ends at the bound", async () => {
    const scoped = isolated("bound");
    await pausedAudit(scoped, { existingIssues: null });
    const result = await runAuditCaptured({
      prepared: { ...scoped, mode: "resume" },
      runsRoot: runsRootOf(scoped),
      gh: replyOnAbort({ status: null, stdout: "", stderr: "", timedOut: true }),
      deps: { ...depsWith(scoped.workTree), ghTimeoutMs: 20, readCheckout: frozenCheckout },
    });
    expect(result.exitCode, failureMessage(result.summary, result.stderr)).toBe(1);
    expect(result.summary.pauseReason, failureMessage(result.summary, result.stderr)).toBe(
      "issue-read-failed",
    );
  });

  // Usefulness: a create that reports success after the run abort ends the audit interrupted.
  test("an audit create that ends after the run abort fails closed", async () => {
    const scoped = isolated("cancel");
    await pausedAudit(scoped);
    const abort = new AbortController();
    const gh = (args, cwd, options = {}) => {
      const reply = { status: 0, stdout: "https://github.com/o/r/issues/7\n", stderr: "" };
      if (args[0] !== "issue" || args[1] !== "create") return Promise.resolve(reply);
      abort.abort(new Error("stopped in the create"));
      return options.signal?.aborted
        ? Promise.resolve(reply)
        : new Promise((resolve) => {
            options.signal.addEventListener("abort", () => resolve(reply), { once: true });
          });
    };
    const result = await runAuditCaptured({
      prepared: { ...scoped, mode: "resume" },
      runsRoot: runsRootOf(scoped),
      gh,
      signal: abort.signal,
      deps: { ...depsWith(scoped.workTree), readCheckout: frozenCheckout },
    });
    expect(result.exitCode, failureMessage(result.summary, result.stderr)).toBe(130);
    expect(result.summary.status).toBe("interrupted");
  });
});

// Usefulness: two reviewers audit one revision before one consolidation, and each consolidated
// finding becomes exactly one issue. This is the gate and the creation contract together.
test("two reviewers run before one consolidation and create one issue per finding", async () => {
  const prepared = await preparedAudit();
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const gh = fakeGh();
  const turns = fakeTurns({
    reviewers: {
      claude: fenced({
        findings: [
          { title: "First defect", body: "Body one", evidence: "a.mjs:1" },
          { title: "Second defect", body: "Body two", evidence: "b.mjs:2" },
        ],
      }),
      agy: fenced({
        findings: [{ title: "First defect", body: "Body one again", evidence: "a.mjs:1" }],
      }),
    },
    consolidations: [
      mergeDocument([
        { sources: [0, 2], title: "First defect", body: "Body one", evidence: "a.mjs:1" },
        { sources: [1], title: "Second defect", body: "Body two", evidence: "b.mjs:2" },
      ]),
    ],
  });

  const lines = [];
  const spy = vi.spyOn(console, "log").mockImplementation((line) => lines.push(String(line)));
  try {
    const { exitCode, summary, stderr } = await runAuditCaptured({
      prepared,
      runsRoot,
      gh: gh.gh,
      deps: { ...depsWith(prepared.workTree), runTurn: turns.runTurn },
    });

    expect(exitCode, failureMessage(summary, stderr)).toBe(0);
    expect(summary.status).toBe("created");
    expect(turns.calls.map((call) => call.roleName)).toEqual(["reviewer", "reviewer", "worker"]);
    expect(turns.calls[2].prompt).toContain("First defect");
    expect(turns.calls[2].prompt).toContain("Second defect");
    expect(gh.calls.filter((args) => args[1] === "create")).toHaveLength(2);
    expect(summary.issues.map((issue) => issue.number)).toEqual([1, 2]);
    expect(summary.issues.every((issue) => issue.existing === false)).toBe(true);
    const creationLines = lines.filter(
      (line) => line.includes("creating issue ") || line.includes("created issue #"),
    );
    expect(creationLines).toHaveLength(4);
    expect(creationLines.every((line) => line.startsWith("[agent-loop] info: "))).toBe(true);
  } finally {
    spy.mockRestore();
  }
});

// Usefulness: a failed issue creation logs one error line, so the failure stays visible.
test("a failed issue creation logs one error line", async () => {
  const base = await mkdtemp(join(tmpdir(), "audit-log-"));
  roots.push(base);
  const workTreePath = join(base, "revision");
  await mkdir(workTreePath, { recursive: true });
  const revision = "1111111111111111111111111111111111111111";
  const identity = await pathIdentity(workTreePath);
  const prepared = {
    id: "20260101-000000-test",
    repo: "o/r",
    repoKey: "abc123abc123",
    base: "main",
    revision,
    workTreeRoot: join(base, "root"),
    reviewers: [
      { kind: "claude", model: null, effort: null },
      { kind: "agy", model: null, effort: null },
    ],
    worker: { kind: "codex", model: null, effort: null },
    timeout: null,
    reviewerSandbox: null,
    setupCmd: null,
    setupTimeout: 600,
    mode: "resume",
    workTree: {
      path: workTreePath,
      canonicalPath: workTreePath,
      dev: String(identity.dev),
      ino: String(identity.ino),
      revision,
    },
  };
  const runsRoot = join(prepared.workTreeRoot, "runs");
  await pausedAudit(prepared);
  const gh = fakeGh();
  const failingGh = async (args) =>
    args[0] === "issue" && args[1] === "create"
      ? { status: 1, stdout: "", stderr: "creation refused" }
      : gh.gh(args);
  const errors = [];
  const spy = vi.spyOn(console, "error").mockImplementation((line) => errors.push(String(line)));
  try {
    const { summary, stderr } = await runAuditCaptured({
      prepared,
      runsRoot,
      gh: failingGh,
      deps: { readCheckout: async () => ({ kind: "frozen" }) },
    });
    expect(summary.pauseReason, failureMessage(summary, stderr)).toBe("issue-create-failed");
    const failures = errors.filter((line) => line.includes("issue creation failed"));
    expect(failures).toHaveLength(1);
    expect(failures[0].startsWith("[agent-loop] error: ")).toBe(true);
  } finally {
    spy.mockRestore();
  }
});

// Usefulness: a supplied focus is the only reviewer goal, it reaches every reviewer and the
// consolidation, and the record keeps it for a later resume or status (issue #1750).
test("a focused audit gives the focus to every reviewer and keeps it in the record", async () => {
  const focus =
    "Check refactor, cleanup, documentation, code organization, outdated direct dependencies, and test cost";
  const prepared = await preparedAudit({ focus });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const gh = fakeGh();
  const turns = fakeTurns({
    reviewers: {
      claude: fenced({ findings: [{ title: "Unused export", body: "Body", evidence: "a.mjs:1" }] }),
      agy: fenced({
        findings: [{ title: "Old dependency", body: "Body", evidence: "package.json" }],
      }),
    },
    consolidations: [
      mergeDocument([
        { sources: [0], title: "Unused export", body: "Body", evidence: "a.mjs:1" },
        { sources: [1], title: "Old dependency", body: "Body", evidence: "package.json" },
      ]),
    ],
  });

  const { exitCode, summary, stderr } = await runAuditCaptured({
    prepared,
    runsRoot,
    gh: gh.gh,
    deps: { ...depsWith(prepared.workTree), runTurn: turns.runTurn },
  });

  expect(exitCode, failureMessage(summary, stderr)).toBe(0);
  expect(summary.focus).toBe(focus);
  const reviewerCalls = turns.calls.filter((call) => call.roleName === "reviewer");
  expect(reviewerCalls).toHaveLength(2);
  for (const call of reviewerCalls) {
    expect(call.prompt).toContain(focus);
    expect(call.prompt).not.toContain("Report only defects");
    expect(call.prompt).toContain("Do not change a tracked file");
    expect(call.prompt).toContain("Do not write to GitHub or any remote");
  }
  const worker = turns.calls.find((call) => call.roleName === "worker");
  expect(worker.prompt).toContain(focus);
  expect(worker.prompt).toContain("even an item outside the focus");
  expect(worker.prompt).not.toContain("Drop a finding that is not");
  expect((await readAudit(runsRoot, prepared.id)).focus).toBe(focus);
  expect((await readAuditStatus({ runsRoot, id: prepared.id })).focus).toBe(focus);
});

// Usefulness: without a focus the reviewers look for every actionable item, and a consolidation
// keeps a non-defect item instead of dropping it (issue #1750).
test("an unfocused audit asks for any actionable item and creates a non-defect finding", async () => {
  const prepared = await preparedAudit();
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const gh = fakeGh();
  const turns = fakeTurns({
    reviewers: {
      claude: fenced({
        findings: [{ title: "Remove unused export", body: "Body", evidence: "a.mjs:1" }],
      }),
      agy: fenced({ findings: [] }),
    },
    consolidations: [
      mergeDocument([
        { sources: [0], title: "Remove unused export", body: "Body", evidence: "a.mjs:1" },
      ]),
    ],
  });

  const { exitCode, summary, stderr } = await runAuditCaptured({
    prepared,
    runsRoot,
    gh: gh.gh,
    deps: { ...depsWith(prepared.workTree), runTurn: turns.runTurn },
  });

  expect(exitCode, failureMessage(summary, stderr)).toBe(0);
  expect(summary.focus).toBe(null);
  expect(summary.created).toHaveLength(1);
  const reviewerCalls = turns.calls.filter((call) => call.roleName === "reviewer");
  for (const call of reviewerCalls) {
    expect(call.prompt).toContain("Report any item someone can act on, defects included.");
    expect(call.prompt).not.toContain("Report only defects");
  }
  expect(turns.calls.find((call) => call.roleName === "worker").prompt).toContain(
    "Keep every item someone can act on",
  );
});

// Usefulness: a resume reruns a failed reviewer with the focus stored at start, so the operator
// does not repeat it and the retried audit keeps its goal (issue #1750).
test("a resume reruns the failed reviewer with the stored focus", async () => {
  const focus = "Check test cost opportunities";
  const prepared = await preparedAudit({ focus });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const gh = fakeGh();
  const failed = fakeTurns({
    reviewers: {
      claude: fenced({ findings: [] }),
      agy: new Error("reviewer unavailable"),
    },
  });
  await runAuditCaptured({
    prepared,
    runsRoot,
    gh: gh.gh,
    deps: { ...depsWith(prepared.workTree), runTurn: failed.runTurn },
  });

  const retry = fakeTurns({
    reviewers: { agy: fenced({ findings: [] }) },
    consolidations: [fenced({ findings: [] })],
  });
  const second = await runAuditCaptured({
    prepared: { ...prepared, mode: "resume", focus: null },
    runsRoot,
    gh: gh.gh,
    deps: { ...depsWith(prepared.workTree), runTurn: retry.runTurn },
  });

  expect(second.exitCode, failureMessage(second.summary, second.stderr)).toBe(0);
  const reviewer = retry.calls.find((call) => call.roleName === "reviewer");
  expect(reviewer.kind).toBe("agy");
  expect(reviewer.prompt).toContain(focus);
});

// Usefulness: approve reuses the focus stored at start for consolidation, so an approved partial
// audit keeps the operator goal (issue #1750).
test("approve reuses the stored focus for consolidation", async () => {
  const focus = "Check documentation";
  const prepared = await preparedAudit({ focus });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const gh = fakeGh();
  const failed = fakeTurns({
    reviewers: {
      claude: fenced({ findings: [{ title: "Focus finding", body: "Body", evidence: "" }] }),
      agy: new Error("no model"),
    },
  });
  await runAuditCaptured({
    prepared,
    runsRoot,
    gh: gh.gh,
    deps: { ...depsWith(prepared.workTree), runTurn: failed.runTurn },
  });

  const approved = fakeTurns({
    consolidations: [
      mergeDocument([{ sources: [0], title: "Focus finding", body: "Body", evidence: "" }]),
    ],
  });
  const result = await runAuditCaptured({
    prepared: { ...prepared, mode: "approve", focus: null },
    runsRoot,
    gh: gh.gh,
    deps: { ...depsWith(prepared.workTree), runTurn: approved.runTurn },
  });

  expect(result.exitCode, failureMessage(result.summary, result.stderr)).toBe(0);
  const worker = approved.calls.find((call) => call.roleName === "worker");
  expect(worker.prompt).toContain(focus);
});

// Usefulness: a failed audit blocks consolidation and creation until a retry succeeds, so no issue
// is created from an incomplete audit set.
test("a failed audit creates no issue until a resume succeeds", async () => {
  const prepared = await preparedAudit();
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const gh = fakeGh();
  const failed = fakeTurns({
    reviewers: {
      claude: fenced({ findings: [{ title: "One", body: "Body", evidence: "" }] }),
      agy: new Error("reviewer unavailable"),
    },
  });

  const first = await runAuditCaptured({
    prepared,
    runsRoot,
    gh: gh.gh,
    deps: { ...depsWith(prepared.workTree), runTurn: failed.runTurn },
  });
  expect(first.exitCode, failureMessage(first.summary, first.stderr)).toBe(1);
  expect(first.summary.status, failureMessage(first.summary, first.stderr)).toBe("paused");
  expect(first.summary.pauseReason, failureMessage(first.summary, first.stderr)).toBe(
    "audit-failed",
  );
  expect(failed.calls.some((call) => call.roleName === "worker")).toBe(false);
  expect(gh.calls.some((args) => args[1] === "create")).toBe(false);

  const retry = fakeTurns({
    reviewers: { agy: fenced({ findings: [{ title: "Two", body: "Body two", evidence: "" }] }) },
    consolidations: [
      mergeDocument([{ sources: [0, 1], title: "Two", body: "Body two", evidence: "" }]),
    ],
  });
  const second = await runAuditCaptured({
    prepared: { ...prepared, mode: "resume" },
    runsRoot,
    gh: gh.gh,
    deps: { ...depsWith(prepared.workTree), runTurn: retry.runTurn },
  });

  expect(second.exitCode, failureMessage(second.summary, second.stderr)).toBe(0);
  expect(second.summary.status).toBe("created");
  expect(retry.calls.filter((call) => call.roleName === "reviewer")).toHaveLength(1);
  expect(retry.calls[0].kind).toBe("agy");
  expect(gh.calls.filter((args) => args[1] === "create")).toHaveLength(1);
});

// Usefulness: the owner's approval proceeds with the audits that succeeded, records the failure,
// and never silently reruns or ignores it.
test("approve consolidates only the successful audits and records the failure", async () => {
  const prepared = await preparedAudit();
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const gh = fakeGh();
  const failed = fakeTurns({
    reviewers: {
      claude: fenced({ findings: [{ title: "Kept", body: "Body", evidence: "" }] }),
      agy: new Error("no model"),
    },
  });
  await runAuditCaptured({
    prepared,
    runsRoot,
    gh: gh.gh,
    deps: { ...depsWith(prepared.workTree), runTurn: failed.runTurn },
  });

  const approved = fakeTurns({
    consolidations: [mergeDocument([{ sources: [0], title: "Kept", body: "Body", evidence: "" }])],
  });
  const result = await runAuditCaptured({
    prepared: { ...prepared, mode: "approve" },
    runsRoot,
    gh: gh.gh,
    deps: { ...depsWith(prepared.workTree), runTurn: approved.runTurn },
  });

  expect(result.exitCode, failureMessage(result.summary, result.stderr)).toBe(0);
  expect(result.summary.approvedPartial).toBe(true);
  expect(result.summary.reviewers[1].status).toBe("failed");
  expect(approved.calls.filter((call) => call.roleName === "reviewer")).toHaveLength(0);
  expect(gh.calls.filter((args) => args[1] === "create")).toHaveLength(1);
});

// Usefulness: a repeated approval stores nothing, so the second approve leaves the audit file bytes and mtime unchanged.
test("a repeated approval writes nothing to the audit file", async () => {
  const prepared = await preparedAudit();
  const runsRoot = join(prepared.workTreeRoot, "runs");
  await pausedAudit(prepared, {
    reviewerTwo: new Error("failed"),
    settings: {
      reviewers: prepared.reviewers,
      worker: prepared.worker,
      timeout: null,
      reviewerSandbox: null,
      setupCmd: "failing setup",
      setupTimeout: 600,
    },
  });
  const gh = fakeGh();
  const failingSetup = async () => ({ exitCode: 1, isCanceled: false });
  const file = auditPaths(runsRoot).file(prepared.id);
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    const first = await runAuditCaptured({
      prepared: { ...prepared, mode: "approve" },
      runsRoot,
      gh: gh.gh,
      deps: { ...depsWith(prepared.workTree), execBounded: failingSetup },
    });
    expect(first.exitCode, failureMessage(first.summary, first.stderr)).toBe(1);
    expect(first.summary.pauseReason, failureMessage(first.summary, first.stderr)).toBe(
      "setup-failed",
    );
    expect(first.summary.approvedPartial).toBe(true);
    const before = await readFile(file, "utf8");
    const old = 1_700_000_000;
    await utimes(file, old, old);
    const pinned = (await stat(file)).mtimeMs;

    vi.setSystemTime(new Date("2026-01-02T00:00:00.000Z"));
    const second = await runAuditCaptured({
      prepared: { ...prepared, mode: "approve" },
      runsRoot,
      gh: gh.gh,
      deps: { ...depsWith(prepared.workTree), execBounded: failingSetup },
    });

    expect(second.exitCode, failureMessage(second.summary, second.stderr)).toBe(1);
    expect(second.summary.pauseReason, failureMessage(second.summary, second.stderr)).toBe(
      "setup-failed",
    );
    expect(await readFile(file, "utf8")).toBe(before);
    expect((await stat(file)).mtimeMs).toBe(pinned);
  } finally {
    vi.useRealTimers();
  }
});

// Usefulness: an issue that already covers a finding is linked, by the worker's number and by an
// exact title, and no duplicate issue is created.
test("an existing issue is linked and no duplicate is created", async () => {
  const prepared = await preparedAudit();
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const gh = fakeGh({
    issues: [
      { number: 7, title: "Old defect", state: "CLOSED", url: "https://example/7" },
      { number: 8, title: "Known title", state: "OPEN", url: "https://example/8" },
    ],
  });
  const turns = fakeTurns({
    reviewers: {
      claude: fenced({
        findings: [
          { title: "New wording for the old one", body: "Body", evidence: "" },
          { title: "known title", body: "Body", evidence: "" },
          { title: "A genuinely new one", body: "Body", evidence: "" },
        ],
      }),
      agy: fenced({ findings: [] }),
    },
    consolidations: [
      matchDocument([{ id: 0, existingIssue: 7 }]),
      matchDocument([]),
      mergeDocument([
        { sources: [1], title: "known title", body: "Body", evidence: "" },
        { sources: [2], title: "A genuinely new one", body: "Body", evidence: "" },
      ]),
    ],
  });
  const { exitCode, summary, stderr } = await runAuditCaptured({
    prepared,
    runsRoot,
    gh: gh.gh,
    deps: { ...depsWith(prepared.workTree), runTurn: turns.runTurn },
  });

  expect(exitCode, failureMessage(summary, stderr)).toBe(0);
  expect(gh.calls.filter((args) => args[1] === "create")).toHaveLength(1);
  expect(summary.linked.map((issue) => issue.number)).toEqual([7, 8]);
  expect(summary.issues).toHaveLength(3);
});

// Usefulness: a consolidation that names an issue outside the frozen read is refused before any
// write, so the runtime never trusts an unknown number.
test("an unknown existing issue pauses the consolidation", async () => {
  const prepared = await preparedAudit();
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const gh = fakeGh({
    issues: [{ number: 7, title: "Old", state: "OPEN", url: "https://example/7" }],
  });
  const turns = fakeTurns({
    reviewers: {
      claude: fenced({ findings: [{ title: "X", body: "Body", evidence: "" }] }),
      agy: fenced({ findings: [] }),
    },
    consolidations: [matchDocument([{ id: 0, existingIssue: 99 }])],
  });
  const { exitCode, summary, stderr } = await runAuditCaptured({
    prepared,
    runsRoot,
    gh: gh.gh,
    deps: { ...depsWith(prepared.workTree), runTurn: turns.runTurn },
  });

  expect(exitCode, failureMessage(summary, stderr)).toBe(1);
  expect(summary.status, failureMessage(summary, stderr)).toBe("paused");
  expect(summary.pauseReason, failureMessage(summary, stderr)).toBe("consolidation-invalid");
  expect(gh.calls.some((args) => args[1] === "create")).toBe(false);
});

// Usefulness: the created issue set is frozen for the run, so a later resume neither adds nor
// removes an issue and writes nothing.
test("the created issue set does not change on a later resume", async () => {
  const prepared = await preparedAudit();
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const gh = fakeGh();
  const turns = fakeTurns({
    reviewers: { claude: fenced({ findings: [] }), agy: fenced({ findings: [] }) },
    consolidations: [
      fenced({ findings: [{ title: "Frozen", body: "Body", evidence: "", existingIssue: null }] }),
    ],
  });
  const first = await runAuditCaptured({
    prepared,
    runsRoot,
    gh: gh.gh,
    deps: { ...depsWith(prepared.workTree), runTurn: turns.runTurn },
  });
  const before = await readAudit(runsRoot, prepared.id);
  const creates = gh.calls.filter((args) => args[1] === "create").length;
  const retry = fakeTurns();

  const second = await runAuditCaptured({
    prepared: { ...prepared, mode: "resume" },
    runsRoot,
    gh: gh.gh,
    deps: { ...depsWith(prepared.workTree), runTurn: retry.runTurn },
  });

  const after = await readAudit(runsRoot, prepared.id);
  expect(second.exitCode, failureMessage(second.summary, second.stderr)).toBe(0);
  expect(second.summary.issues).toEqual(first.summary.issues);
  expect(after.issues).toEqual(before.issues);
  expect(gh.calls.filter((args) => args[1] === "create")).toHaveLength(creates);
  expect(retry.calls).toHaveLength(0);
});

// Usefulness: a 1000-entry list is the API page limit, so the runtime refuses to dedupe against an
// incomplete set and creates nothing.
test("an issue read at the page limit pauses before consolidation", async () => {
  const prepared = await preparedAudit();
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const issues = Array.from({ length: 1000 }, (_, index) => ({
    number: index + 1,
    title: `Issue ${index + 1}`,
    state: "OPEN",
    url: `https://example/${index + 1}`,
  }));
  const gh = fakeGh({ issues });
  const turns = fakeTurns({
    reviewers: { claude: fenced({ findings: [] }), agy: fenced({ findings: [] }) },
  });
  const { exitCode, summary, stderr } = await runAuditCaptured({
    prepared,
    runsRoot,
    gh: gh.gh,
    deps: { ...depsWith(prepared.workTree), runTurn: turns.runTurn },
  });

  expect(exitCode, failureMessage(summary, stderr)).toBe(1);
  expect(summary.pauseReason, failureMessage(summary, stderr)).toBe("issue-read-incomplete");
  expect(turns.calls.filter((call) => call.roleName === "worker")).toHaveLength(0);
});

// Usefulness: a create that landed before a crash is adopted from a fresh read, so the retry does
// not create a duplicate.
test("a retry adopts a pending creation from a fresh issue read", async () => {
  const prepared = await preparedAudit();
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const gh = fakeGh({
    issues: [
      {
        number: 5,
        title: "Already landed",
        state: "OPEN",
        url: "https://example/5",
        body: "Audit-Finding: id-1",
      },
    ],
  });
  const state = {
    id: prepared.id,
    repo: prepared.repo,
    repoKey: prepared.repoKey,
    createdAt: new Date().toISOString(),
    base: "main",
    revision: prepared.revision,
    workTreeRoot: prepared.workTreeRoot,
    workTree: prepared.workTree,
    settings: {
      reviewers: prepared.reviewers,
      worker: prepared.worker,
      timeout: null,
      reviewerSandbox: null,
      setupCmd: null,
      setupTimeout: 600,
    },
    status: "paused",
    pauseReason: "issue-create-failed",
    reason: "the issue creation failed",
    approvedPartial: false,
    reviewers: [
      {
        index: 0,
        kind: "claude",
        model: null,
        effort: null,
        status: "succeeded",
        error: null,
        findings: [],
        auditedRevision: prepared.revision,
        clean: true,
      },
      {
        index: 1,
        kind: "agy",
        model: null,
        effort: null,
        status: "succeeded",
        error: null,
        findings: [],
        auditedRevision: prepared.revision,
        clean: true,
      },
    ],
    existingIssues: [],
    consolidation: {
      status: "succeeded",
      error: null,
      findings: [{ title: "Already landed", body: "Body", evidence: "", existingIssue: null }],
    },
    pendingCreate: { identity: "id-1", title: "Already landed" },
    created: [],
    issues: [],
  };
  await mkdir(auditPaths(runsRoot).root, { recursive: true });
  await writeAudit(runsRoot, state);

  const turns = fakeTurns();
  const { exitCode, summary, stderr } = await runAuditCaptured({
    prepared: { ...prepared, mode: "resume" },
    runsRoot,
    gh: gh.gh,
    deps: { ...depsWith(prepared.workTree), runTurn: turns.runTurn },
  });

  expect(exitCode, failureMessage(summary, stderr)).toBe(0);
  expect(gh.calls.filter((args) => args[1] === "create")).toHaveLength(0);
  expect(summary.issues[0].number).toBe(5);
});

// Usefulness: an uncertain create is reconciled by its stable body marker, so a reworded re-audit
// links the created issue instead of creating a duplicate.
test("a reworded re-audit reconciles a pending creation by its marker", async () => {
  const prepared = await preparedAudit();
  const runsRoot = join(prepared.workTreeRoot, "runs");
  await pausedAudit(prepared, {
    existingIssues: null,
    consolidation: { status: "pending", error: null, findings: [] },
    pendingCreate: { identity: "id-2", title: "Old title" },
    reviewerOneFindings: [{ title: "Reworded finding", body: "Body", evidence: "" }],
  });
  const gh = fakeGh({
    issues: [
      {
        number: 9,
        title: "Old title",
        state: "OPEN",
        url: "https://example/9",
        body: "Audit-Finding: id-2",
      },
    ],
  });
  const turns = fakeTurns({
    consolidations: [matchDocument([{ id: 0, existingIssue: 9 }])],
  });
  const { exitCode, summary, stderr } = await runAuditCaptured({
    prepared: { ...prepared, mode: "resume" },
    runsRoot,
    gh: gh.gh,
    deps: { ...depsWith(prepared.workTree), runTurn: turns.runTurn },
  });

  expect(exitCode, failureMessage(summary, stderr)).toBe(0);
  expect(gh.calls.filter((args) => args[1] === "create")).toHaveLength(0);
  expect(summary.issues).toHaveLength(1);
  expect(summary.issues[0]).toMatchObject({
    number: 9,
    title: "Reworded finding",
    existing: false,
  });
});

// Usefulness: a status read is a pure read, so it changes no store mtime.
test("status writes nothing", async () => {
  const prepared = await preparedAudit();
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const gh = fakeGh();
  const turns = fakeTurns({
    reviewers: { claude: fenced({ findings: [] }), agy: fenced({ findings: [] }) },
  });
  await runAuditCaptured({
    prepared,
    runsRoot,
    gh: gh.gh,
    deps: { ...depsWith(prepared.workTree), runTurn: turns.runTurn },
  });
  const file = auditPaths(runsRoot).file(prepared.id);
  const before = await stat(file);
  const summary = await readAuditStatus({ runsRoot, id: prepared.id });
  const after = await stat(file);
  expect(summary.status).toBe("created");
  expect(after.mtimeMs).toBe(before.mtimeMs);
});

// Builds one issue list with padded titles that exceed the consolidation prompt bound.
function paddedIssues(count, padding = 60) {
  return Array.from({ length: count }, (_, index) => ({
    number: index + 1,
    title: `Issue ${String(index + 1).padStart(4, "0")} ${"x".repeat(padding)}`,
    state: index % 2 === 0 ? "OPEN" : "CLOSED",
    url: `https://example/${index + 1}`,
  }));
}

// Usefulness: acceptance item two: an over-bound issue list runs in bounded calls and covers every issue.
test("an over-bound consolidation splits issues into bounded calls", async () => {
  const prepared = await preparedAudit();
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const issues = paddedIssues(999, 60);
  const gh = fakeGh({ issues });
  const workerPrompts = [];
  const runTurn = async (request) => {
    if (request.roleName === "reviewer") {
      return fenced({ findings: [{ title: "One finding", body: "Body", evidence: "a.mjs:1" }] });
    }
    workerPrompts.push(request.prompt);
    if (request.prompt.includes('"matches"')) return matchDocument([]);
    return mergeDocument([
      { sources: [0, 1], title: "One finding", body: "Body", evidence: "a.mjs:1" },
    ]);
  };
  const { exitCode, summary, stderr } = await runAuditCaptured({
    prepared,
    runsRoot,
    gh: gh.gh,
    deps: { ...depsWith(prepared.workTree), runTurn },
  });

  expect(exitCode, failureMessage(summary, stderr)).toBe(0);
  expect(workerPrompts.length).toBeGreaterThan(1);
  for (const prompt of workerPrompts) {
    expect(Buffer.byteLength(prompt, "utf8")).toBeLessThanOrEqual(64_000);
    expect(prompt).toContain("One finding");
  }
  const joined = workerPrompts.join("\n");
  for (const issue of issues) {
    expect(joined).toContain(`#${issue.number} [${issue.state}] ${issue.title}`);
  }
});

// Usefulness: acceptance item two: over-bound findings split too, and every finding meets every issue.
test("an over-bound consolidation splits findings and compares every finding with every issue", async () => {
  const prepared = await preparedAudit();
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const findings = [1, 2, 3].map((index) => ({
    title: `Huge finding ${index}`,
    body: `Body ${index} ${"y".repeat(25_000)}`,
    evidence: "e",
  }));
  const issues = paddedIssues(200, 55);
  const gh = fakeGh({ issues });
  const workerPrompts = [];
  const runTurn = async (request) => {
    if (request.roleName === "reviewer") {
      return request.kind === "claude" ? fenced({ findings }) : fenced({ findings: [] });
    }
    workerPrompts.push(request.prompt);
    if (request.prompt.includes('"matches"')) return matchDocument([]);
    const items = unmatchedFindingsFromPrompt(request.prompt);
    return mergeDocument(
      items.map((item) => ({
        sources: [item.id],
        title: item.title,
        body: item.body,
        evidence: item.evidence,
      })),
    );
  };
  const { exitCode, summary, stderr } = await runAuditCaptured({
    prepared,
    runsRoot,
    gh: gh.gh,
    deps: { ...depsWith(prepared.workTree), runTurn },
  });

  expect(exitCode, failureMessage(summary, stderr)).toBe(0);
  expect(workerPrompts.length).toBeGreaterThan(1);
  for (const prompt of workerPrompts) {
    expect(Buffer.byteLength(prompt, "utf8")).toBeLessThanOrEqual(64_000);
  }
  for (const finding of findings) {
    for (const issue of issues) {
      const pair = `${finding.title} #${issue.number} [`;
      expect(
        workerPrompts.some(
          (prompt) =>
            prompt.includes(finding.title) && prompt.includes(`#${issue.number} [${issue.state}]`),
        ),
        pair,
      ).toBe(true);
    }
  }
});

// Usefulness: a match in any issue group links the issue and a conflict picks the lowest number.
test("a match in any issue group links the issue and picks the lowest number", async () => {
  const prepared = await preparedAudit();
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const baseIssues = paddedIssues(999, 60);
  const issue7 = baseIssues.find((issue) => issue.number === 7);
  const issue9 = baseIssues.find((issue) => issue.number === 9);
  const rest = baseIssues.filter((issue) => issue.number !== 7 && issue.number !== 9);
  const issues = [issue7, ...rest, issue9];
  const gh = fakeGh({ issues });
  const workerPrompts = [];
  const runTurn = async (request) => {
    if (request.roleName === "reviewer") {
      return request.kind === "claude"
        ? fenced({
            findings: [{ title: "Shared finding", body: "Body", evidence: "a.mjs:1" }],
          })
        : fenced({ findings: [] });
    }
    workerPrompts.push(request.prompt);
    if (request.prompt.includes("#9 [OPEN]")) return matchDocument([{ id: 0, existingIssue: 9 }]);
    if (request.prompt.includes("#7 [OPEN]")) return matchDocument([{ id: 0, existingIssue: 7 }]);
    return matchDocument([]);
  };
  const { exitCode, summary, stderr } = await runAuditCaptured({
    prepared,
    runsRoot,
    gh: gh.gh,
    deps: { ...depsWith(prepared.workTree), runTurn },
  });

  expect(exitCode, failureMessage(summary, stderr)).toBe(0);
  expect(workerPrompts.length).toBeGreaterThan(1);
  expect(
    workerPrompts.some((prompt) => prompt.includes("#7 [OPEN]") && prompt.includes("#9 [OPEN]")),
  ).toBe(false);
  expect(gh.calls.filter((args) => args[1] === "create")).toHaveLength(0);
  expect(summary.issues).toHaveLength(1);
  expect(summary.issues[0].number).toBe(7);
  const stored = await readAudit(runsRoot, prepared.id);
  expect(stored.consolidation.findings).toHaveLength(1);
  expect(stored.consolidation.findings[0].existingIssue).toBe(7);
});

// Usefulness: acceptance item three: the audit reviewer prompt drops closing-block and PR-review rules.
test("an audit reviewer prompt carries the json record and no PR review rule", async () => {
  const prepared = await preparedAudit({
    reviewers: [
      { kind: "codex", model: null, effort: null },
      { kind: "claude", model: null, effort: null },
    ],
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const gh = fakeGh();
  const turns = fakeTurns({
    reviewers: { codex: fenced({ findings: [] }), claude: fenced({ findings: [] }) },
    consolidations: [fenced({ findings: [] })],
  });
  await runAuditCaptured({
    prepared,
    runsRoot,
    gh: gh.gh,
    deps: { ...depsWith(prepared.workTree), runTurn: turns.runTurn },
  });

  const codex = turns.calls.find((call) => call.roleName === "reviewer" && call.kind === "codex");
  const prompt = codex.prompt;
  for (const absent of [
    "Review scope, in addition to the task below",
    "gh pr checks",
    "End your response with this block",
    "Conclusion:",
    "Why:",
    "Blockers:",
    "Checks:",
    "Notes:",
    "Deferred:",
    "Verdict: accept",
    "Trace each changed input",
  ]) {
    expect(prompt, absent).not.toContain(absent);
  }
  expect(prompt).toContain("Do not change a tracked file");
  expect(prompt).toContain("A test, build, or probe follows these rules:");
  expect(prompt).toContain("Sandbox note, supplied by the runtime:");
  expect(prompt).toContain("no sandbox");
  expect(prompt).toContain("Never read, print, or quote `.env`");
  expect(prompt).toContain("Never stop, kill, or signal a process");
  expect(prompt).toContain("Run a targeted test file through the test slot wrapper");
  expect(prompt).toContain("Do not write to GitHub or any remote");
});

// Usefulness: a phase-2a linked match links the duplicate report to issue #7 without a create.
test("a phase-2a linked match links the duplicate report to issue #7", async () => {
  const prepared = await preparedAudit();
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const issues = [{ number: 7, title: "Old defect", state: "OPEN", url: "https://example/7" }];
  const gh = fakeGh({ issues });
  const linkedPrompts = [];
  const mergePrompts = [];
  const runTurn = async (request) => {
    if (request.roleName === "reviewer") {
      return request.kind === "claude"
        ? fenced({ findings: [{ title: "Old defect wording", body: "Body one", evidence: "a" }] })
        : fenced({ findings: [{ title: "Duplicate wording", body: "Body two", evidence: "b" }] });
    }
    if (request.prompt.includes("Phase-one linked issues")) {
      linkedPrompts.push(request.prompt);
      return matchDocument([{ id: 1, existingIssue: 7 }]);
    }
    if (request.prompt.includes('"matches"')) {
      return matchDocument([{ id: 0, existingIssue: 7 }]);
    }
    mergePrompts.push(request.prompt);
    return mergeDocument([]);
  };
  const { exitCode, summary, stderr } = await runAuditCaptured({
    prepared,
    runsRoot,
    gh: gh.gh,
    deps: { ...depsWith(prepared.workTree), runTurn },
  });

  expect(exitCode, failureMessage(summary, stderr)).toBe(0);
  expect(linkedPrompts).toHaveLength(1);
  expect(linkedPrompts[0]).toContain("#7 [OPEN] Old defect");
  expect(linkedPrompts[0]).toContain("Old defect wording");
  expect(mergePrompts).toHaveLength(0);
  expect(gh.calls.filter((args) => args[1] === "create")).toHaveLength(0);
  expect(summary.issues).toHaveLength(1);
  expect(summary.issues[0].number).toBe(7);
  const stored = await readAudit(runsRoot, prepared.id);
  expect(stored.consolidation.findings).toHaveLength(2);
  expect(stored.consolidation.findings.every((finding) => finding.existingIssue === 7)).toBe(true);
});

// Usefulness: a phase-2a match outside its linked-row group pauses consolidation before creation.
test("a phase-2a match outside the linked-row group pauses", async () => {
  const prepared = await preparedAudit();
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const issues = [{ number: 7, title: "Old defect", state: "OPEN", url: "https://example/7" }];
  const gh = fakeGh({ issues });
  const runTurn = async (request) => {
    if (request.roleName === "reviewer") {
      return request.kind === "claude"
        ? fenced({ findings: [{ title: "Old defect wording", body: "Body one", evidence: "a" }] })
        : fenced({ findings: [{ title: "Other finding", body: "Body two", evidence: "b" }] });
    }
    if (request.prompt.includes("Phase-one linked issues")) {
      return matchDocument([{ id: 1, existingIssue: 99 }]);
    }
    if (request.prompt.includes('"matches"')) {
      return matchDocument([{ id: 0, existingIssue: 7 }]);
    }
    return mergeDocument([]);
  };
  const { exitCode, summary, stderr } = await runAuditCaptured({
    prepared,
    runsRoot,
    gh: gh.gh,
    deps: { ...depsWith(prepared.workTree), runTurn },
  });

  expect(exitCode, failureMessage(summary, stderr)).toBe(1);
  expect(summary.status, failureMessage(summary, stderr)).toBe("paused");
  expect(summary.pauseReason, failureMessage(summary, stderr)).toBe("consolidation-invalid");
  expect(gh.calls.some((args) => args[1] === "create")).toBe(false);
});

// Usefulness: linked rows over several phase-2a groups complete without a pause.
test("linked rows over several phase-2a groups complete without a pause", async () => {
  const prepared = await preparedAudit({
    reviewers: [{ kind: "claude", model: null, effort: null }],
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const issues = Array.from({ length: 12 }, (_, index) => ({
    number: index + 1,
    title: `Linked issue ${index + 1} ${"l".repeat(150)}`,
    state: "OPEN",
    url: `https://example/${index + 1}`,
  }));
  const small = Array.from({ length: 12 }, (_, index) => ({
    title: `Matched finding ${index + 1}`,
    body: `Body ${index + 1}`,
    evidence: "e",
  }));
  const large = { title: "Large finding", body: "L".repeat(61_500), evidence: "e" };
  const gh = fakeGh({ issues });
  const linkedPrompts = [];
  const runTurn = async (request) => {
    if (request.roleName === "reviewer") {
      return fenced({ findings: [...small, large] });
    }
    const findings = findingsFromPrompt(request.prompt);
    const numbers = new Set(issueNumbersFromPrompt(request.prompt));
    if (request.prompt.includes("Phase-one linked issues")) {
      linkedPrompts.push(request.prompt);
      return matchDocument(
        findings
          .filter((item) => item.id === 12 && numbers.has(1))
          .map((item) => ({ id: item.id, existingIssue: 1 })),
      );
    }
    return matchDocument(
      findings
        .filter((item) => item.id < 12 && numbers.has(item.id + 1))
        .map((item) => ({ id: item.id, existingIssue: item.id + 1 })),
    );
  };
  const { exitCode, summary, stderr } = await runAuditCaptured({
    prepared,
    runsRoot,
    gh: gh.gh,
    deps: { ...depsWith(prepared.workTree), runTurn },
  });

  expect(exitCode, failureMessage(summary, stderr)).toBe(0);
  expect(linkedPrompts.length).toBeGreaterThan(1);
  for (const prompt of linkedPrompts) {
    expect(Buffer.byteLength(prompt, "utf8")).toBeLessThanOrEqual(64_000);
  }
  expect(gh.calls.filter((args) => args[1] === "create")).toHaveLength(0);
  expect(summary.issues).toHaveLength(12);
  expect(summary.issues.every((issue) => issue.existing === true)).toBe(true);
});

// Usefulness: a doubled finding id in one match reply pauses consolidation before any creation.
test("a doubled match id in one reply pauses before creation", async () => {
  const prepared = await preparedAudit();
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const issues = [{ number: 7, title: "Old defect", state: "OPEN", url: "https://example/7" }];
  const gh = fakeGh({ issues });
  const runTurn = async (request) => {
    if (request.roleName === "reviewer") {
      return request.kind === "claude"
        ? fenced({ findings: [{ title: "Old defect", body: "Body one", evidence: "a" }] })
        : fenced({ findings: [] });
    }
    return matchDocument([
      { id: 0, existingIssue: 7 },
      { id: 0, existingIssue: 7 },
    ]);
  };
  const { exitCode, summary, stderr } = await runAuditCaptured({
    prepared,
    runsRoot,
    gh: gh.gh,
    deps: { ...depsWith(prepared.workTree), runTurn },
  });

  expect(exitCode, failureMessage(summary, stderr)).toBe(1);
  expect(summary.status, failureMessage(summary, stderr)).toBe("paused");
  expect(summary.pauseReason, failureMessage(summary, stderr)).toBe("consolidation-invalid");
  expect(gh.calls.some((args) => args[1] === "create")).toBe(false);
});

// Usefulness: a cleared recorded issue matches fresh findings by title and keeps issue #7.
test("recovery keeps a recorded issue by title when source ids are cleared", async () => {
  const prepared = await preparedAudit();
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const state = await pausedAudit(prepared, {
    existingIssues: [],
    issues: [
      { title: "Same finding", number: 7, url: "https://example/7", existing: false, sources: [0] },
    ],
    created: [
      {
        identity: "id-old",
        title: "Same finding",
        number: 7,
        url: "https://example/7",
        createdAt: new Date().toISOString(),
        sources: [0],
      },
    ],
  });
  state.reviewers = state.reviewers.map((reviewer, index) =>
    index === 0 ? { ...reviewer, auditedRevision: "b".repeat(40) } : reviewer,
  );
  await writeAudit(runsRoot, state);
  const gh = fakeGh({ issues: [] });
  const failingCreate = async (args) =>
    args[0] === "issue" && args[1] === "create"
      ? { status: 1, stdout: "", stderr: "creation refused" }
      : gh.gh(args);
  const turns = fakeTurns({
    reviewers: {
      claude: fenced({ findings: [{ title: "Same finding", body: "Fresh body", evidence: "e" }] }),
      agy: fenced({ findings: [] }),
    },
    consolidations: [
      mergeDocument([{ sources: [0], title: "Same finding", body: "Fresh body", evidence: "e" }]),
    ],
  });
  const { exitCode, summary, stderr } = await runAuditCaptured({
    prepared: { ...prepared, mode: "resume" },
    runsRoot,
    gh: failingCreate,
    deps: { ...depsWith(prepared.workTree), runTurn: turns.runTurn },
  });

  expect(exitCode, failureMessage(summary, stderr)).toBe(0);
  expect(gh.calls.filter((args) => args[1] === "create")).toHaveLength(0);
  expect(summary.issues).toHaveLength(1);
  expect(summary.issues[0]).toMatchObject({ number: 7, title: "Same finding" });
});

// Usefulness: recovery clears stale source ids so a new finding is created or linked, never skipped.
test("recovery clears stale source ids before a new finding is created", async () => {
  const prepared = await preparedAudit();
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const oldIssue = { number: 5, title: "Old finding", state: "OPEN", url: "https://example/5" };
  const state = await pausedAudit(prepared, {
    existingIssues: [oldIssue],
    issues: [
      { title: "Old finding", number: 5, url: "https://example/5", existing: false, sources: [0] },
    ],
    created: [
      {
        identity: "id-old",
        title: "Old finding",
        number: 5,
        url: "https://example/5",
        createdAt: new Date().toISOString(),
        sources: [0],
      },
    ],
  });
  state.reviewers = state.reviewers.map((reviewer, index) =>
    index === 0 ? { ...reviewer, auditedRevision: "b".repeat(40) } : reviewer,
  );
  await writeAudit(runsRoot, state);
  const gh = fakeGh({ issues: [oldIssue] });
  const turns = fakeTurns({
    reviewers: {
      claude: fenced({ findings: [{ title: "Fresh finding", body: "Fresh body", evidence: "e" }] }),
      agy: fenced({ findings: [] }),
    },
    consolidations: [
      matchDocument([]),
      mergeDocument([{ sources: [0], title: "Fresh finding", body: "Fresh body", evidence: "e" }]),
    ],
  });
  const { exitCode, summary, stderr } = await runAuditCaptured({
    prepared: { ...prepared, mode: "resume" },
    runsRoot,
    gh: gh.gh,
    deps: { ...depsWith(prepared.workTree), runTurn: turns.runTurn },
  });

  expect(exitCode, failureMessage(summary, stderr)).toBe(0);
  expect(gh.calls.filter((args) => args[1] === "create")).toHaveLength(1);
  expect(summary.issues.some((issue) => issue.title === "Fresh finding")).toBe(true);
  expect(summary.created.some((entry) => entry.title === "Fresh finding")).toBe(true);
});

// Usefulness: two titles for one item link the existing issue across issue groups without a creation.
test("a same item retitled across issue groups links the existing issue", async () => {
  const prepared = await preparedAudit();
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const issues = paddedIssues(999, 60);
  const gh = fakeGh({ issues });
  const matchPrompts = [];
  const runTurn = async (request) => {
    if (request.roleName === "reviewer") {
      return request.kind === "claude"
        ? fenced({ findings: [{ title: "Original title", body: "Body", evidence: "e" }] })
        : fenced({ findings: [{ title: "Retitled title", body: "Body", evidence: "e" }] });
    }
    matchPrompts.push(request.prompt);
    return request.prompt.includes("#7 [OPEN]")
      ? matchDocument([
          { id: 0, existingIssue: 7 },
          { id: 1, existingIssue: 7 },
        ])
      : matchDocument([]);
  };
  const { exitCode, summary, stderr } = await runAuditCaptured({
    prepared,
    runsRoot,
    gh: gh.gh,
    deps: { ...depsWith(prepared.workTree), runTurn },
  });

  expect(exitCode, failureMessage(summary, stderr)).toBe(0);
  expect(matchPrompts.length).toBeGreaterThan(1);
  expect(gh.calls.filter((args) => args[1] === "create")).toHaveLength(0);
  expect(summary.issues).toHaveLength(1);
  expect(summary.issues[0].number).toBe(7);
  const stored = await readAudit(runsRoot, prepared.id);
  expect(stored.consolidation.findings).toHaveLength(2);
  expect(stored.consolidation.findings.map((finding) => finding.title)).toEqual([
    "Original title",
    "Retitled title",
  ]);
  expect(stored.consolidation.findings.every((finding) => finding.existingIssue === 7)).toBe(true);
});

// Usefulness: two distinct findings with one title both survive consolidation and creation.
test("two distinct findings that share a title both survive", async () => {
  const prepared = await preparedAudit();
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const gh = fakeGh();
  const runTurn = async (request) => {
    if (request.roleName === "reviewer") {
      return request.kind === "claude"
        ? fenced({
            findings: [
              { title: "Same title", body: "Body one", evidence: "a.mjs:1" },
              { title: "Same title", body: "Body two", evidence: "b.mjs:2" },
            ],
          })
        : fenced({ findings: [] });
    }
    return mergeDocument([
      { sources: [0], title: "Same title", body: "Body one", evidence: "a.mjs:1" },
      { sources: [1], title: "Same title", body: "Body two", evidence: "b.mjs:2" },
    ]);
  };
  const { exitCode, summary, stderr } = await runAuditCaptured({
    prepared,
    runsRoot,
    gh: gh.gh,
    deps: { ...depsWith(prepared.workTree), runTurn },
  });

  expect(exitCode, failureMessage(summary, stderr)).toBe(0);
  expect(gh.calls.filter((args) => args[1] === "create")).toHaveLength(2);
  expect(summary.issues).toHaveLength(2);
  expect(summary.issues.map((issue) => issue.title)).toEqual(["Same title", "Same title"]);
  const stored = await readAudit(runsRoot, prepared.id);
  expect(stored.consolidation.findings).toHaveLength(2);
});

// Usefulness: duplicate findings in split phase-one groups still merge in one phase-two call.
test("duplicate findings in different finding groups merge for phase two", async () => {
  const prepared = await preparedAudit();
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const issue = {
    number: 1,
    title: "Issue " + "i".repeat(150),
    state: "OPEN",
    url: "https://example/1",
  };
  const gh = fakeGh({ issues: [issue] });
  const matchPrompts = [];
  const mergePrompts = [];
  const runTurn = async (request) => {
    if (request.roleName === "reviewer") {
      return request.kind === "claude"
        ? fenced({
            findings: [
              { title: "Duplicate", body: "p".repeat(31_370), evidence: "e" },
              { title: "Duplicate", body: "p".repeat(31_370), evidence: "e" },
            ],
          })
        : fenced({ findings: [] });
    }
    if (request.prompt.includes('"matches"')) {
      matchPrompts.push(request.prompt);
      return matchDocument([]);
    }
    mergePrompts.push(request.prompt);
    return mergeDocument([
      { sources: [0, 1], title: "Duplicate", body: "Merged body", evidence: "e" },
    ]);
  };
  const { exitCode, summary, stderr } = await runAuditCaptured({
    prepared,
    runsRoot,
    gh: gh.gh,
    deps: { ...depsWith(prepared.workTree), runTurn },
  });

  expect(exitCode, failureMessage(summary, stderr)).toBe(0);
  expect(matchPrompts.length).toBeGreaterThan(1);
  expect(mergePrompts).toHaveLength(1);
  expect(mergePrompts[0]).toContain('"id":0');
  expect(mergePrompts[0]).toContain('"id":1');
  expect(gh.calls.filter((args) => args[1] === "create")).toHaveLength(1);
  const stored = await readAudit(runsRoot, prepared.id);
  expect(stored.consolidation.findings).toHaveLength(1);
});

// Usefulness: a dropped or doubled phase-two source id pauses before any issue creation.
test("a dropped or doubled phase-two source id pauses before creation", async () => {
  const variants = [
    ["dropped", [{ sources: [0], title: "One", body: "Body one", evidence: "e" }]],
    [
      "doubled",
      [
        { sources: [0], title: "One", body: "Body one", evidence: "e" },
        { sources: [0], title: "One again", body: "Body again", evidence: "e" },
      ],
    ],
  ];
  for (const [name, reply] of variants) {
    const prepared = await preparedAudit();
    const runsRoot = join(prepared.workTreeRoot, "runs");
    const gh = fakeGh();
    const runTurn = async (request) => {
      if (request.roleName === "reviewer") {
        return request.kind === "claude"
          ? fenced({
              findings: [
                { title: "One", body: "Body one", evidence: "e" },
                { title: "Two", body: "Body two", evidence: "e" },
              ],
            })
          : fenced({ findings: [] });
      }
      return mergeDocument(reply);
    };
    const { exitCode, summary, stderr } = await runAuditCaptured({
      prepared,
      runsRoot,
      gh: gh.gh,
      deps: { ...depsWith(prepared.workTree), runTurn },
    });

    expect(exitCode, name + " " + failureMessage(summary, stderr)).toBe(1);
    expect(summary.status, name + " " + failureMessage(summary, stderr)).toBe("paused");
    expect(summary.pauseReason, name + " " + failureMessage(summary, stderr)).toBe(
      "consolidation-invalid",
    );
    expect(
      gh.calls.some((args) => args[1] === "create"),
      name,
    ).toBe(false);
  }
});

// Usefulness: a clipped finding keeps its full reviewer body and evidence in the created issue.
test("a clipped finding keeps the full reviewer text in the created issue", async () => {
  const prepared = await preparedAudit();
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const originalBody = "H".repeat(69_900) + "END-ORIGINAL";
  const originalEvidence = "original-evidence";
  const gh = fakeGh();
  const workerPrompts = [];
  const runTurn = async (request) => {
    if (request.roleName === "reviewer") {
      return request.kind === "claude"
        ? fenced({
            findings: [{ title: "Oversized", body: originalBody, evidence: originalEvidence }],
          })
        : fenced({ findings: [] });
    }
    workerPrompts.push(request.prompt);
    return mergeDocument([
      { sources: [0], title: "Oversized", body: "model body", evidence: "model-evidence" },
    ]);
  };
  const { exitCode, summary, stderr } = await runAuditCaptured({
    prepared,
    runsRoot,
    gh: gh.gh,
    deps: { ...depsWith(prepared.workTree), runTurn },
  });

  expect(exitCode, failureMessage(summary, stderr)).toBe(0);
  expect(workerPrompts).toHaveLength(1);
  expect(Buffer.byteLength(workerPrompts[0], "utf8")).toBeLessThanOrEqual(64_000);
  expect(workerPrompts[0]).toContain("[truncated]");
  const create = gh.calls.find((args) => args[0] === "issue" && args[1] === "create");
  expect(create).toBeDefined();
  const body = create[create.indexOf("--body") + 1];
  expect(body).toContain(originalBody);
  expect(body).toContain(`Evidence: ${originalEvidence}`);
  expect(body).not.toContain("model body");
  const stored = await readAudit(runsRoot, prepared.id);
  expect(stored.consolidation.findings[0].body).toBe(originalBody);
  expect(stored.consolidation.findings[0].evidence).toBe(originalEvidence);
});

// Usefulness: per-call clipping keeps full text beside a fitting row and clips the finding beside an overflowing row.
test("a finding stays unclipped beside a fitting issue row and clips only for an overflowing row", async () => {
  const prepared = await preparedAudit();
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const shortIssue = {
    number: 7,
    title: "Short issue",
    state: "OPEN",
    url: "https://example/7",
  };
  const longIssue = {
    number: 8,
    title: "L".repeat(639),
    state: "OPEN",
    url: "https://example/8",
  };
  const originalBody = "H".repeat(62_500);
  const originalEvidence = "original-evidence";
  const gh = fakeGh({ issues: [shortIssue, longIssue] });
  const workerPrompts = [];
  const runTurn = async (request) => {
    if (request.roleName === "reviewer") {
      return request.kind === "claude"
        ? fenced({
            findings: [{ title: "Oversized", body: originalBody, evidence: originalEvidence }],
          })
        : fenced({ findings: [] });
    }
    workerPrompts.push(request.prompt);
    if (request.prompt.includes("Open and closed issues of the repository")) {
      return matchDocument([]);
    }
    return mergeDocument([
      { sources: [0], title: "Oversized", body: "model body", evidence: "model-evidence" },
    ]);
  };
  const { exitCode, summary, stderr } = await runAuditCaptured({
    prepared,
    runsRoot,
    gh: gh.gh,
    deps: { ...depsWith(prepared.workTree), runTurn },
  });

  expect(exitCode, failureMessage(summary, stderr)).toBe(0);
  for (const prompt of workerPrompts) {
    expect(Buffer.byteLength(prompt, "utf8")).toBeLessThanOrEqual(64_000);
  }
  const phaseOnePrompts = workerPrompts.filter((prompt) =>
    prompt.includes("Open and closed issues of the repository"),
  );
  expect(phaseOnePrompts).toHaveLength(2);
  const shortCall = phaseOnePrompts.find((prompt) => issueNumbersFromPrompt(prompt).includes(7));
  const longCall = phaseOnePrompts.find((prompt) => issueNumbersFromPrompt(prompt).includes(8));
  expect(shortCall).toBeDefined();
  expect(longCall).toBeDefined();
  expect(issueNumbersFromPrompt(shortCall)).toEqual([7]);
  expect(issueNumbersFromPrompt(longCall)).toEqual([8]);
  expect(shortCall).toContain(originalBody);
  expect(shortCall).not.toContain("[truncated]");
  expect(longCall).toContain("[truncated]");
  expect(longCall).not.toContain(originalBody);
  const create = gh.calls.find((args) => args[0] === "issue" && args[1] === "create");
  expect(create).toBeDefined();
  const body = create[create.indexOf("--body") + 1];
  expect(body).toContain(originalBody);
  expect(body).toContain(`Evidence: ${originalEvidence}`);
  expect(body).not.toContain("model body");
});

// Usefulness: a merged finding that holds a clipped source appends the original clipped text.
test("a merged clipping source appends the original reviewer text to the body", async () => {
  const prepared = await preparedAudit();
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const issue = {
    number: 1,
    title: "I" + "a".repeat(240),
    state: "OPEN",
    url: "https://example/1",
  };
  const originalBody = "q".repeat(62_750) + "END-ORIGINAL";
  const gh = fakeGh({ issues: [issue] });
  const workerPrompts = [];
  const runTurn = async (request) => {
    if (request.roleName === "reviewer") {
      return request.kind === "claude"
        ? fenced({
            findings: [
              { title: "Oversized", body: originalBody, evidence: "orig-e" },
              { title: "Small", body: "small body", evidence: "s" },
            ],
          })
        : fenced({ findings: [] });
    }
    workerPrompts.push(request.prompt);
    if (request.prompt.includes('"matches"')) return matchDocument([]);
    return mergeDocument([
      { sources: [0, 1], title: "Merged", body: "Merged text", evidence: "merged-evidence" },
    ]);
  };
  const { exitCode, summary, stderr } = await runAuditCaptured({
    prepared,
    runsRoot,
    gh: gh.gh,
    deps: { ...depsWith(prepared.workTree), runTurn },
  });

  expect(exitCode, failureMessage(summary, stderr)).toBe(0);
  expect(workerPrompts.some((prompt) => prompt.includes("[truncated]"))).toBe(true);
  const create = gh.calls.find((args) => args[0] === "issue" && args[1] === "create");
  expect(create).toBeDefined();
  const body = create[create.indexOf("--body") + 1];
  expect(body).toContain("Merged text");
  expect(body).toContain(originalBody);
  expect(body).toContain("Evidence: orig-e");
  const stored = await readAudit(runsRoot, prepared.id);
  expect(stored.consolidation.findings[0]).toMatchObject({
    sources: [0, 1],
    evidence: "merged-evidence",
  });
  expect(stored.consolidation.findings[0].body).toContain(originalBody);
});

// Usefulness: per-group rows keep matched titles, a short finding, and a long finding unclipped.
test("per-group row sizing keeps short and long unmatched findings unclipped", async () => {
  const prepared = await preparedAudit();
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const issues = [{ number: 7, title: "Target issue", state: "OPEN", url: "https://example/7" }];
  const matched = Array.from({ length: 100 }, (_, index) => ({
    title: `${"测".repeat(250)}${String(index).padStart(4, "0")}`,
    body: "Body",
    evidence: "e",
  }));
  const shortFinding = { title: "Short unmatched", body: "Small body", evidence: "e" };
  const longFinding = { title: "Long unmatched", body: "L".repeat(30_000), evidence: "e" };
  const gh = fakeGh({ issues });
  const linkedPrompts = [];
  const workerPrompts = [];
  const runTurn = async (request) => {
    if (request.roleName === "reviewer") {
      return request.kind === "claude"
        ? fenced({ findings: matched })
        : fenced({ findings: [shortFinding, longFinding] });
    }
    workerPrompts.push(request.prompt);
    if (request.prompt.includes("Phase-one linked issues")) {
      linkedPrompts.push(request.prompt);
      return matchDocument([]);
    }
    if (request.prompt.includes("Reviewer findings, supplied by the runtime as JSON:")) {
      const findings = findingsFromPrompt(request.prompt);
      return matchDocument(
        findings.filter((item) => item.id < 100).map((item) => ({ id: item.id, existingIssue: 7 })),
      );
    }
    const findings = unmatchedFindingsFromPrompt(request.prompt);
    return mergeDocument(
      findings.map((item) => ({
        sources: [item.id],
        title: item.title,
        body: item.body,
        evidence: item.evidence,
      })),
    );
  };
  const { exitCode, summary, stderr } = await runAuditCaptured({
    prepared,
    runsRoot,
    gh: gh.gh,
    deps: { ...depsWith(prepared.workTree), runTurn },
  });

  expect(exitCode, failureMessage(summary, stderr)).toBe(0);
  expect(linkedPrompts.length).toBeGreaterThan(1);
  const joined = linkedPrompts.join("\n");
  for (const finding of matched) expect(joined).toContain(finding.title);
  for (const prompt of workerPrompts) {
    expect(Buffer.byteLength(prompt, "utf8")).toBeLessThanOrEqual(64_000);
    expect(prompt).not.toContain("[truncated]");
  }
  for (const prompt of linkedPrompts) {
    expect(prompt).toContain("Short unmatched");
    expect(prompt).toContain("Long unmatched");
    expect(prompt).toContain(longFinding.body);
  }
});

// Usefulness: an 8 KB finding beside many linked rows stays unclipped and keeps full text.
test("an 8 KB finding beside many linked rows runs unclipped", async () => {
  const prepared = await preparedAudit();
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const issues = [{ number: 7, title: "Target issue", state: "OPEN", url: "https://example/7" }];
  const matched = Array.from({ length: 100 }, (_, index) => ({
    title: `${"测".repeat(250)}${String(index).padStart(4, "0")}`,
    body: "Body",
    evidence: "e",
  }));
  const shortFinding = { title: "Short unmatched", body: "Small body", evidence: "e" };
  const eightK = { title: "Eight kilobytes", body: "E".repeat(8_192), evidence: "e" };
  const gh = fakeGh({ issues });
  const workerPrompts = [];
  const runTurn = async (request) => {
    if (request.roleName === "reviewer") {
      return request.kind === "claude"
        ? fenced({ findings: matched })
        : fenced({ findings: [shortFinding, eightK] });
    }
    workerPrompts.push(request.prompt);
    if (request.prompt.includes("Phase-one linked issues")) return matchDocument([]);
    if (request.prompt.includes("Reviewer findings, supplied by the runtime as JSON:")) {
      const findings = findingsFromPrompt(request.prompt);
      return matchDocument(
        findings.filter((item) => item.id < 100).map((item) => ({ id: item.id, existingIssue: 7 })),
      );
    }
    const findings = unmatchedFindingsFromPrompt(request.prompt);
    return mergeDocument(
      findings.map((item) => ({
        sources: [item.id],
        title: item.title,
        body: item.body,
        evidence: item.evidence,
      })),
    );
  };
  const { exitCode, summary, stderr } = await runAuditCaptured({
    prepared,
    runsRoot,
    gh: gh.gh,
    deps: { ...depsWith(prepared.workTree), runTurn },
  });

  expect(exitCode, failureMessage(summary, stderr)).toBe(0);
  for (const prompt of workerPrompts) {
    expect(Buffer.byteLength(prompt, "utf8")).toBeLessThanOrEqual(64_000);
    expect(prompt).not.toContain("[truncated]");
  }
  const create = gh.calls.find(
    (args) =>
      args[0] === "issue" &&
      args[1] === "create" &&
      args[args.indexOf("--title") + 1] === "Eight kilobytes",
  );
  expect(create).toBeDefined();
  const body = create[create.indexOf("--body") + 1];
  expect(body).toContain(eightK.body);
  const stored = await readAudit(runsRoot, prepared.id);
  expect(
    stored.consolidation.findings.some(
      (finding) => finding.title === "Eight kilobytes" && finding.body === eightK.body,
    ),
  ).toBe(true);
});

// Usefulness: a focus at the 65,536-byte limit with no issues consolidates within the prompt bound.
test("a 65,536-byte focus with an empty issue list consolidates", async () => {
  const focus = "f".repeat(65_536);
  const prepared = await preparedAudit({ focus });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const gh = fakeGh();
  const reviewerPrompts = [];
  const workerPrompts = [];
  const runTurn = async (request) => {
    if (request.roleName === "reviewer") {
      if (request.kind === "claude") {
        reviewerPrompts.push(request.prompt);
        return fenced({ findings: [{ title: "Focus item", body: "Body", evidence: "e" }] });
      }
      return fenced({ findings: [] });
    }
    workerPrompts.push(request.prompt);
    return mergeDocument([{ sources: [0], title: "Focus item", body: "Body", evidence: "e" }]);
  };
  const { exitCode, summary, stderr } = await runAuditCaptured({
    prepared,
    runsRoot,
    gh: gh.gh,
    deps: { ...depsWith(prepared.workTree), runTurn },
  });

  expect(exitCode, failureMessage(summary, stderr)).toBe(0);
  expect(workerPrompts).toHaveLength(1);
  expect(Buffer.byteLength(workerPrompts[0], "utf8")).toBeLessThanOrEqual(64_000);
  expect(workerPrompts[0]).toContain("[truncated]");
  expect(workerPrompts[0]).not.toContain(focus);
  expect(reviewerPrompts[0]).toContain(focus);
  expect(gh.calls.filter((args) => args[1] === "create")).toHaveLength(1);
});

// Usefulness: the audit reviewer prompt carries the unnamed host restriction and keeps the trim.
test("an audit reviewer prompt holds the unnamed host restriction", async () => {
  const prepared = await preparedAudit({
    reviewers: [
      { kind: "codex", model: null, effort: null },
      { kind: "claude", model: null, effort: null },
    ],
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const gh = fakeGh();
  const turns = fakeTurns({
    reviewers: { codex: fenced({ findings: [] }), claude: fenced({ findings: [] }) },
  });
  await runAuditCaptured({
    prepared,
    runsRoot,
    gh: gh.gh,
    deps: { ...depsWith(prepared.workTree), runTurn: turns.runTurn },
  });

  const codex = turns.calls.find((call) => call.roleName === "reviewer" && call.kind === "codex");
  expect(codex.prompt).toContain(unnamedHostRule());
  expect(codex.prompt).not.toContain("Review scope, in addition to the task below");
});

// Usefulness: oversized linked rows split titles so the unmatched finding meets every row group.
test("oversized linked rows split titles across phase-2a row groups", async () => {
  const prepared = await preparedAudit();
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const issues = [{ number: 7, title: "Target issue", state: "OPEN", url: "https://example/7" }];
  const matched = Array.from({ length: 100 }, (_, index) => ({
    title: `${"测".repeat(250)}${String(index).padStart(4, "0")}`,
    body: "Body",
    evidence: "e",
  }));
  const unmatched = { title: "Small unmatched", body: "Small body", evidence: "e" };
  const gh = fakeGh({ issues });
  const linkedPrompts = [];
  const runTurn = async (request) => {
    if (request.roleName === "reviewer") {
      return request.kind === "claude"
        ? fenced({ findings: matched })
        : fenced({ findings: [unmatched] });
    }
    if (request.prompt.includes("Phase-one linked issues")) {
      linkedPrompts.push(request.prompt);
      return matchDocument([]);
    }
    if (request.prompt.includes("Reviewer findings, supplied by the runtime as JSON:")) {
      const findings = findingsFromPrompt(request.prompt);
      return matchDocument(
        findings.filter((item) => item.id < 100).map((item) => ({ id: item.id, existingIssue: 7 })),
      );
    }
    return mergeDocument([
      { sources: [100], title: "Small unmatched", body: "Small body", evidence: "e" },
    ]);
  };
  const { exitCode, summary, stderr } = await runAuditCaptured({
    prepared,
    runsRoot,
    gh: gh.gh,
    deps: { ...depsWith(prepared.workTree), runTurn },
  });

  expect(exitCode, failureMessage(summary, stderr)).toBe(0);
  expect(linkedPrompts.length).toBeGreaterThan(1);
  const joined = linkedPrompts.join("\n");
  for (const finding of matched) {
    expect(joined).toContain(finding.title);
  }
  for (const prompt of linkedPrompts) {
    expect(Buffer.byteLength(prompt, "utf8")).toBeLessThanOrEqual(64_000);
    expect(prompt).toContain("Small unmatched");
    expect(findingsFromPrompt(prompt).some((item) => item.id === 100)).toBe(true);
  }
  expect(gh.calls.filter((args) => args[1] === "create")).toHaveLength(1);
});

// Usefulness: a phase-2b reply naming a snapshot issue links it and creates nothing.
test("a phase-2b existingIssue links a snapshot issue without a create", async () => {
  const prepared = await preparedAudit();
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const issues = [
    { number: 7, title: "Old defect", state: "OPEN", url: "https://example/7" },
    { number: 8, title: "Other issue", state: "OPEN", url: "https://example/8" },
  ];
  const gh = fakeGh({ issues });
  const runTurn = async (request) => {
    if (request.roleName === "reviewer") {
      return request.kind === "claude"
        ? fenced({ findings: [{ title: "New wording", body: "Body", evidence: "e" }] })
        : fenced({ findings: [] });
    }
    if (request.prompt.includes('"matches"')) return matchDocument([]);
    return mergeDocument([
      { sources: [0], title: "New wording", body: "Body", evidence: "e", existingIssue: 7 },
    ]);
  };
  const { exitCode, summary, stderr } = await runAuditCaptured({
    prepared,
    runsRoot,
    gh: gh.gh,
    deps: { ...depsWith(prepared.workTree), runTurn },
  });

  expect(exitCode, failureMessage(summary, stderr)).toBe(0);
  expect(gh.calls.filter((args) => args[1] === "create")).toHaveLength(0);
  expect(summary.issues).toHaveLength(1);
  expect(summary.issues[0].number).toBe(7);
  const stored = await readAudit(runsRoot, prepared.id);
  expect(stored.consolidation.findings[0].existingIssue).toBe(7);
});

// Usefulness: a phase-2b existingIssue outside the snapshot pauses before any creation.
test("a phase-2b existingIssue outside the snapshot pauses", async () => {
  const prepared = await preparedAudit();
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const issues = [{ number: 7, title: "Old defect", state: "OPEN", url: "https://example/7" }];
  const gh = fakeGh({ issues });
  const runTurn = async (request) => {
    if (request.roleName === "reviewer") {
      return request.kind === "claude"
        ? fenced({ findings: [{ title: "New wording", body: "Body", evidence: "e" }] })
        : fenced({ findings: [] });
    }
    if (request.prompt.includes('"matches"')) return matchDocument([]);
    return mergeDocument([
      { sources: [0], title: "New wording", body: "Body", evidence: "e", existingIssue: 99 },
    ]);
  };
  const { exitCode, summary, stderr } = await runAuditCaptured({
    prepared,
    runsRoot,
    gh: gh.gh,
    deps: { ...depsWith(prepared.workTree), runTurn },
  });

  expect(exitCode, failureMessage(summary, stderr)).toBe(1);
  expect(summary.status, failureMessage(summary, stderr)).toBe("paused");
  expect(summary.pauseReason, failureMessage(summary, stderr)).toBe("consolidation-invalid");
  expect(gh.calls.some((args) => args[1] === "create")).toBe(false);
});

// Usefulness: a phase-2b reply over the 100-finding cap pauses before any creation.
test("a phase-2b reply over the 100-finding cap pauses", async () => {
  const prepared = await preparedAudit();
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const gh = fakeGh();
  const findings = Array.from({ length: 101 }, (_, index) => ({
    title: `Finding ${index}`,
    body: "Body",
    evidence: "e",
  }));
  const runTurn = async (request) => {
    if (request.roleName === "reviewer") {
      return request.kind === "claude"
        ? fenced({ findings: findings.slice(0, 100) })
        : fenced({ findings: findings.slice(100) });
    }
    return mergeDocument(
      findings.map((finding, index) => ({
        sources: [index],
        title: finding.title,
        body: finding.body,
        evidence: finding.evidence,
      })),
    );
  };
  const { exitCode, summary, stderr } = await runAuditCaptured({
    prepared,
    runsRoot,
    gh: gh.gh,
    deps: { ...depsWith(prepared.workTree), runTurn },
  });

  expect(exitCode, failureMessage(summary, stderr)).toBe(1);
  expect(summary.status, failureMessage(summary, stderr)).toBe("paused");
  expect(summary.pauseReason, failureMessage(summary, stderr)).toBe("consolidation-invalid");
  expect(gh.calls.some((args) => args[1] === "create")).toBe(false);
});

// Usefulness: acceptance (ADR 0391) — audit reviewer mutation records keep full redacted paths.
test("audit reviewer mutation records keep full redacted paths when cut", async () => {
  const secret = "A".repeat(40);
  process.env.AGENT_LOOP_AUDIT_SECRET_VALUE = secret;
  try {
    const paths = Array.from({ length: 20 }, (_, index) => `m${index}.txt`);
    paths.push(`m20-${secret}.txt`);
    const prepared = await preparedAudit();
    const runsRoot = join(prepared.workTreeRoot, "runs");
    const result = await runAuditCaptured({
      prepared,
      runsRoot,
      gh: fakeGh().gh,
      deps: {
        ...depsWith(prepared.workTree),
        runTurn: async (request) => {
          if (request.roleName === "reviewer") throw new MutationError("reviewer", paths);
          return fenced({ findings: [] });
        },
      },
    });
    expect(result.summary.pauseReason).toBe("work-tree-changed");
    const state = await readAudit(runsRoot, prepared.id);
    expect(state.reviewers[0].error).toContain("21 paths total");
    expect(state.reviewers[0].errorPaths).toHaveLength(21);
    expect(state.reviewers[0].errorPaths.at(-1)).toBe(
      "m20-[redacted:AGENT_LOOP_AUDIT_SECRET_VALUE].txt",
    );
    expect(state.errorPaths).toHaveLength(21);
    expect(state.errorPaths.at(-1)).toBe("m20-[redacted:AGENT_LOOP_AUDIT_SECRET_VALUE].txt");
    expect(JSON.stringify(state)).not.toContain(secret);
  } finally {
    delete process.env.AGENT_LOOP_AUDIT_SECRET_VALUE;
  }
});

// Usefulness: acceptance (ADR 0391) — audit consolidation mutation records keep full redacted paths.
test("audit consolidation mutation records keep full redacted paths when cut", async () => {
  const secret = "C".repeat(40);
  process.env.AGENT_LOOP_AUDIT_SECRET_VALUE = secret;
  try {
    const paths = Array.from({ length: 20 }, (_, index) => `c${index}.txt`);
    paths.push(`c20-${secret}.txt`);
    const prepared = await preparedAudit();
    const runsRoot = join(prepared.workTreeRoot, "runs");
    const result = await runAuditCaptured({
      prepared,
      runsRoot,
      gh: fakeGh().gh,
      deps: {
        ...depsWith(prepared.workTree),
        runTurn: async (request) => {
          if (request.kind === "claude") {
            return fenced({ findings: [{ title: "Finding", body: "Body", evidence: "e" }] });
          }
          if (request.roleName === "reviewer") return fenced({ findings: [] });
          throw new MutationError("worker", paths);
        },
      },
    });
    expect(result.summary.status).toBe("paused");
    const state = await readAudit(runsRoot, prepared.id);
    expect(state.consolidation.error).toContain("21 paths total");
    expect(state.consolidation.errorPaths).toHaveLength(21);
    expect(state.consolidation.errorPaths.at(-1)).toBe(
      "c20-[redacted:AGENT_LOOP_AUDIT_SECRET_VALUE].txt",
    );
    expect(state.errorPaths).toHaveLength(21);
    expect(JSON.stringify(state)).not.toContain(secret);
  } finally {
    delete process.env.AGENT_LOOP_AUDIT_SECRET_VALUE;
  }
});

// Usefulness: acceptance (ADR 0391) — short audit mutation records add no errorPaths field.
test("short audit mutation records add no errorPaths", async () => {
  const prepared = await preparedAudit();
  const runsRoot = join(prepared.workTreeRoot, "runs");
  await runAuditCaptured({
    prepared,
    runsRoot,
    gh: fakeGh().gh,
    deps: {
      ...depsWith(prepared.workTree),
      runTurn: async (request) => {
        if (request.roleName === "reviewer") {
          throw new MutationError("reviewer", ["one.txt"]);
        }
        return fenced({ findings: [] });
      },
    },
  });
  const state = await readAudit(runsRoot, prepared.id);
  expect(state.reviewers[0].errorPaths).toBeUndefined();
  expect(state.errorPaths).toBeUndefined();
});

// Usefulness: acceptance (ADR 0391) — a reviewer retry that succeeds clears earlier errorPaths.
test("an audit reviewer retry that succeeds clears its errorPaths", async () => {
  const secret = "R".repeat(40);
  process.env.AGENT_LOOP_AUDIT_SECRET_VALUE = secret;
  try {
    const paths = Array.from({ length: 20 }, (_, index) => `r${index}.txt`);
    paths.push(`r20-${secret}.txt`);
    const prepared = await preparedAudit();
    const runsRoot = join(prepared.workTreeRoot, "runs");
    let fail = true;
    const runTurn = async (request) => {
      if (request.roleName === "reviewer") {
        if (fail) {
          fail = false;
          throw new MutationError("reviewer", paths);
        }
        return fenced({ findings: [] });
      }
      return mergeDocument([]);
    };
    await runAuditCaptured({
      prepared,
      runsRoot,
      gh: fakeGh().gh,
      deps: { ...depsWith(prepared.workTree), runTurn },
    });
    const failed = await readAudit(runsRoot, prepared.id);
    expect(failed.reviewers[0].errorPaths).toHaveLength(21);
    expect(failed.errorPaths).toHaveLength(21);
    const retry = await runAuditCaptured({
      prepared: { ...prepared, mode: "resume" },
      runsRoot,
      gh: fakeGh().gh,
      deps: { ...depsWith(prepared.workTree), runTurn },
    });
    expect(retry.exitCode, failureMessage(retry.summary, retry.stderr)).toBe(0);
    const state = await readAudit(runsRoot, prepared.id);
    expect(state.reviewers[0].error).toBeNull();
    expect(state.reviewers[0]).not.toHaveProperty("errorPaths");
    expect(state).not.toHaveProperty("errorPaths");
    expect(JSON.stringify(state)).not.toContain(secret);
  } finally {
    delete process.env.AGENT_LOOP_AUDIT_SECRET_VALUE;
  }
});

// Usefulness: acceptance (ADR 0391) — a consolidation retry with one path clears earlier errorPaths.
test("an audit consolidation retry with one path clears earlier errorPaths", async () => {
  const paths = Array.from({ length: 21 }, (_, index) => `c${index}.txt`);
  const prepared = await preparedAudit();
  const runsRoot = join(prepared.workTreeRoot, "runs");
  let workerCalls = 0;
  const runTurn = async (request) => {
    if (request.roleName === "reviewer") {
      return request.kind === "claude"
        ? fenced({ findings: [{ title: "Finding", body: "Body", evidence: "e" }] })
        : fenced({ findings: [] });
    }
    workerCalls += 1;
    throw new MutationError("worker", workerCalls === 1 ? paths : ["one.txt"]);
  };
  await runAuditCaptured({
    prepared,
    runsRoot,
    gh: fakeGh().gh,
    deps: { ...depsWith(prepared.workTree), runTurn },
  });
  const failed = await readAudit(runsRoot, prepared.id);
  expect(failed.consolidation.errorPaths).toHaveLength(21);
  expect(failed.errorPaths).toHaveLength(21);
  const retry = await runAuditCaptured({
    prepared: { ...prepared, mode: "resume" },
    runsRoot,
    gh: fakeGh().gh,
    deps: { ...depsWith(prepared.workTree), runTurn },
  });
  expect(retry.exitCode).toBe(1);
  const state = await readAudit(runsRoot, prepared.id);
  expect(state.consolidation.error).toContain("one.txt");
  expect(state.consolidation).not.toHaveProperty("errorPaths");
  expect(state).not.toHaveProperty("errorPaths");
});

// Usefulness: acceptance (ADR 0391) — an at-limit --focus-file reaches each audit reviewer prompt.
test("an at-limit focus file reaches each audit reviewer prompt", async () => {
  const main = await createTempRepo();
  repos.push(main);
  const remote = `${main}-remote`;
  repos.push(remote);
  const base = (await git(["rev-parse", "--abbrev-ref", "HEAD"], main)).stdout;
  await execa("git", ["init", "--bare", remote]);
  await execa("git", ["remote", "add", "origin", remote], { cwd: main });
  await execa("git", ["push", "-u", "origin", base], { cwd: main });
  const dir = await mkdtemp(join(tmpdir(), "audit-focus-file-"));
  roots.push(dir);
  const focusFile = join(dir, "focus.txt");
  const focus = "f".repeat(65_536);
  await writeFile(focusFile, `  ${focus}  `);
  const options = parseAuditArgs([
    "--repo",
    main,
    "--base",
    base,
    "--reviewer",
    "claude",
    "--reviewer",
    "agy",
    "--worker",
    "codex",
    "--focus-file",
    focusFile,
  ]);
  const prepared = await prepareAudit({
    ...options,
    id: "20260101-000000-focus-file",
    workTreeRoot: join(dir, "root"),
  });
  prepared.mode = "start";
  const reviewerPrompts = [];
  const runTurn = async (request) => {
    if (request.roleName === "reviewer") {
      reviewerPrompts.push(request.prompt);
      return fenced({ findings: [] });
    }
    return mergeDocument([]);
  };
  const { exitCode, summary, stderr } = await runAuditCaptured({
    prepared,
    runsRoot: join(dir, "runs"),
    gh: fakeGh().gh,
    deps: { runTurn },
  });
  expect(exitCode, failureMessage(summary, stderr)).toBe(0);
  expect(reviewerPrompts).toHaveLength(2);
  for (const prompt of reviewerPrompts) expect(prompt).toContain(focus);
});

// Usefulness: origin/main's consolidation-invalid state over 150 findings resumes to success.
test("a consolidation-invalid state over one hundred findings resumes and succeeds", async () => {
  const prepared = await preparedAudit();
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const findingsFor = (start, count) =>
    Array.from({ length: count }, (_, offset) => ({
      title: `Finding ${start + offset}`,
      body: `Body ${start + offset}`,
      evidence: "e",
      existingIssue: null,
    }));
  const firstFindings = findingsFor(0, 100);
  const secondFindings = findingsFor(100, 50);
  const findings = [...firstFindings, ...secondFindings];
  await pausedAudit(prepared, {
    focus: null,
    reviewers: [
      {
        index: 0,
        kind: "claude",
        model: null,
        effort: null,
        status: "succeeded",
        error: null,
        findings: firstFindings,
        auditedRevision: prepared.revision,
        clean: true,
      },
      {
        index: 1,
        kind: "agy",
        model: null,
        effort: null,
        status: "succeeded",
        error: null,
        findings: secondFindings,
        auditedRevision: prepared.revision,
        clean: true,
      },
    ],
    status: "paused",
    pauseReason: "consolidation-invalid",
    reason: "the consolidation returned an invalid merged set",
    consolidation: {
      status: "failed",
      error: "the consolidation returned an invalid merged set",
      findings: [],
    },
    issues: null,
  });
  const workerPrompts = [];
  let reviewerRuns = 0;
  const runTurn = async (request) => {
    if (request.roleName === "reviewer") {
      reviewerRuns += 1;
      throw new Error("reviewer ran on resume");
    }
    workerPrompts.push(request.prompt);
    const items = unmatchedFindingsFromPrompt(request.prompt);
    return mergeDocument(
      items.map((item) => ({
        sources: [item.id],
        title: item.title,
        body: item.body,
        evidence: item.evidence,
      })),
    );
  };
  const gh = fakeGh();
  const { exitCode, summary, stderr } = await runAuditCaptured({
    prepared: { ...prepared, mode: "resume" },
    runsRoot,
    gh: gh.gh,
    deps: { ...depsWith(prepared.workTree), runTurn },
  });
  expect(exitCode, failureMessage(summary, stderr)).toBe(0);
  expect(summary.status, failureMessage(summary, stderr)).toBe("created");
  expect(reviewerRuns).toBe(0);
  expect(workerPrompts.length).toBe(2);
  const stored = await readAudit(runsRoot, prepared.id);
  expect(stored.consolidation.status).toBe("succeeded");
  expect(stored.consolidation.findings).toHaveLength(150);
  expect(summary.issues).toHaveLength(150);
  expect(summary.issues.every((issue) => issue.existing === false)).toBe(true);
  expect(summary.issues.map((issue) => issue.title).sort()).toEqual(
    findings.map((finding) => finding.title).sort(),
  );
  expect(gh.calls.filter((args) => args[0] === "issue" && args[1] === "create")).toHaveLength(150);
});
