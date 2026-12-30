import { mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vite-plus/test";

// The store write that records an attempt or the running checkpoint holds until the test cancels.
const launchProbe = vi.hoisted(() => ({ onAttempts: null, onRunning: null }));
vi.mock("../../src/batch/store.mjs", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    updateLoop: async (runsRoot, batchId, issue, patch, options) => {
      const sample = typeof patch === "function" ? patch({}) : patch;
      if (sample?.attempts !== undefined && sample?.status === undefined) {
        await launchProbe.onAttempts?.();
      }
      if (sample?.status === "running") {
        await launchProbe.onRunning?.();
      }
      return real.updateLoop(runsRoot, batchId, issue, patch, options);
    },
  };
});

import { parseBatchArgs, renderTask } from "../../src/batch/args.mjs";
import { checkItemEligibility } from "../../src/batch/eligibility.mjs";
import { createLoopWorkTree, createPrWorkTree } from "../../src/batch/git.mjs";
import { itemLabel } from "../../src/batch/items.mjs";
import { createWaitPolling } from "../../src/batch/wait-polling.mjs";
import { runBatchMain } from "../../src/batch/cli.mjs";
import { runBatch } from "../../src/batch/supervisor.mjs";
import { readBatchStatus } from "../../src/batch/status.mjs";
import { removePath } from "../fs-helpers.mjs";
import { pollUntil } from "../wait-helpers.mjs";

const ROLE_ARGS = [
  "--repo",
  "REPO",
  "--orchestrator",
  "codex",
  "--worker",
  "claude",
  "--reviewer",
  "agy",
  "--loops",
  "2",
  "--max-steps",
  "10",
];

async function itemsFile(items) {
  const dir = await mkdtemp(join(tmpdir(), "batch-items-"));
  const file = join(dir, "items.json");
  await writeFile(file, JSON.stringify(items));
  return { dir, file };
}

// Usefulness: a batch line names the item kind of each key shape. Not redundant: only this case reads
// the label of each shape, with a task ID that starts like a pull request key.
test.each([
  [12, "issue 12"],
  ["pr-7", "pull request 7"],
  ["task-fix-help-typo", "task fix-help-typo"],
  ["task-pr-1", "task pr-1"],
])("the label of item key %s is %s", (key, label) => {
  expect(itemLabel(key)).toBe(label);
});

// Usefulness: the poll start line names each item kind and keeps its text for issue items. Not
// redundant: only this line joins several keys.
test.each([
  [[1], [2], "issue(s) 1, 2"],
  [[1, "pr-5"], ["task-b"], "issue 1, pull request 5, task b"],
])("the poll start line for %j and %j", (waiting, pending, listed) => {
  const lines = [];
  const spy = vi.spyOn(console, "log").mockImplementation((line) => lines.push(line));
  try {
    createWaitPolling({
      waiting: new Set(waiting),
      pendingDecisions: new Set(pending),
    }).beginPollLog();
    expect(lines).toEqual([`[agent-loop] info: waiting poll started for ${listed}`]);
  } finally {
    spy.mockRestore();
  }
});

// Usefulness: --items-file carries the three kinds, each with its own default mode.
test("a mixed items file parses every kind and default mode", async () => {
  const { dir, file } = await itemsFile([
    { kind: "issue", number: 12 },
    { kind: "pr", number: 7 },
    { kind: "task", text: "Fix the help typo", id: "fix-help-typo" },
    { kind: "pr", number: 8, mode: "review-only", task: "Only review it" },
  ]);
  try {
    const options = parseBatchArgs([...ROLE_ARGS, "--items-file", file]);
    expect(options.items).toHaveLength(4);
    expect(options.items[0]).toMatchObject({ kind: "issue", key: 12, mode: "work-first" });
    expect(options.items[1]).toMatchObject({ kind: "pr", key: "pr-7", mode: "review-first" });
    expect(options.items[2]).toMatchObject({
      kind: "task",
      key: "task-fix-help-typo",
      mode: "work-first",
    });
    expect(options.items[3]).toMatchObject({ key: "pr-8", mode: "review-only" });
    expect(options.issues).toEqual([12, "pr-7", "task-fix-help-typo", "pr-8"]);
  } finally {
    await removePath(dir);
  }
});

// Usefulness: a malformed item is refused before any state write.
test("a malformed items file is a usage error", async () => {
  const cases = [
    [[{ kind: "nope", number: 1 }], /unknown kind/],
    [[{ kind: "issue", number: 1, mode: "nope" }], /unknown mode/],
    [[{ kind: "task", text: "x" }], /requires an id/],
    [[{ kind: "task", text: "x", id: "bad id" }], /malformed id/],
    [
      [
        { kind: "pr", number: 4 },
        { kind: "pr", number: 4 },
      ],
      /repeats the identity/,
    ],
  ];
  for (const [items, message] of cases) {
    const { dir, file } = await itemsFile(items);
    try {
      expect(() => parseBatchArgs([...ROLE_ARGS, "--items-file", file])).toThrow(message);
    } finally {
      await removePath(dir);
    }
  }
});

function prGh(view, calls = []) {
  return async (args) => {
    calls.push(args);
    if (args[0] === "pr" && args[1] === "view") {
      return { status: 0, stdout: JSON.stringify(view), stderr: "" };
    }
    return { status: 1, stdout: "", stderr: "unexpected" };
  };
}

// Usefulness: a head that moved after start is skipped with both heads in the reason.
test("a moved pull request head is skipped with the frozen and current heads", async () => {
  const result = await checkItemEligibility({
    item: { kind: "pr", key: "pr-7", number: 7, mode: "review-first", head: "a".repeat(40) },
    gh: prGh({ state: "OPEN", headRefOid: "b".repeat(40), headRefName: "feature" }),
    repo: "C:/repo",
    claim: { exists: false },
  });
  expect(result).toMatchObject({ ok: false, reason: "pr-head-moved" });
  expect(result.evidence).toContain("a".repeat(40));
  expect(result.evidence).toContain("b".repeat(40));
});

// Usefulness: a closed pull request is skipped with a named state.
test("a merged pull request item is skipped", async () => {
  const result = await checkItemEligibility({
    item: {
      kind: "pr",
      key: "pr-7",
      number: 7,
      mode: "review-only",
      head: "a".repeat(40),
    },
    gh: prGh({ state: "MERGED", headRefOid: "a".repeat(40), headRefName: "feature" }),
    repo: "C:/repo",
    claim: { exists: false },
  });
  expect(result).toMatchObject({ ok: false, reason: "pr-closed" });
  expect(result.evidence).toContain("MERGED");
});

// Usefulness: a foreign head is skipped for a work mode and allowed for review-only.
test("a foreign pull request head is skipped only for a work mode", async () => {
  const item = {
    kind: "pr",
    key: "pr-7",
    number: 7,
    mode: "work-first",
    head: "a".repeat(40),
  };
  const view = {
    state: "OPEN",
    headRefOid: "a".repeat(40),
    headRefName: "feature",
    isCrossRepository: true,
  };
  const skipped = await checkItemEligibility({
    item,
    gh: prGh(view),
    repo: "C:/repo",
    claim: { exists: false },
  });
  expect(skipped).toMatchObject({ ok: false, reason: "pr-head-foreign" });
  const allowed = await checkItemEligibility({
    item: { ...item, mode: "review-only" },
    gh: prGh(view),
    repo: "C:/repo",
    claim: { exists: false },
  });
  expect(allowed.ok).toBe(true);
});

// Usefulness: an issue item that names a pull request is skipped, never launched as new work.
test("a pull request number given as an issue item is skipped", async () => {
  const gh = async (args) => {
    if (args[0] === "pr" && args[1] === "view") {
      return { status: 0, stdout: JSON.stringify({ number: 7 }), stderr: "" };
    }
    throw new Error(`unexpected ${args.join(" ")}`);
  };
  const result = await checkItemEligibility({
    item: { kind: "issue", key: 7, number: 7, mode: "work-first" },
    gh,
    repo: "C:/repo",
    claim: { exists: false },
    openPrClosures: { closed: new Set(), sources: new Map(), incompletePr: null },
  });
  expect(result).toMatchObject({ ok: false, reason: "is-pull-request" });
  expect(result.evidence).toContain("7");
});

// Usefulness: the acceptance-heading check is off by default and on with the opt-in flag.
test("the not-specified check is opt-in", async () => {
  const body = "## Problem\n\nMissing.\n";
  const gh = async (args) => {
    if (args[0] === "pr" && args[1] === "view") {
      return {
        status: 1,
        stdout: "",
        stderr: "Could not resolve to a PullRequest with the number.",
      };
    }
    if (args[0] === "issue" && args[1] === "view") {
      if (args.includes("state,blockedBy,body,title")) {
        return {
          status: 0,
          stdout: JSON.stringify({ state: "OPEN", blockedBy: { nodes: [] }, body }),
          stderr: "",
        };
      }
      if (args.includes("body")) {
        return { status: 0, stdout: JSON.stringify({ body }), stderr: "" };
      }
      if (args.some((arg) => arg.includes("blockedBy"))) {
        return { status: 0, stdout: JSON.stringify({ blockedBy: { nodes: [] } }), stderr: "" };
      }
      return { status: 0, stdout: JSON.stringify({ state: "OPEN" }), stderr: "" };
    }
    throw new Error(`unexpected ${args.join(" ")}`);
  };
  const item = { kind: "issue", key: 1, number: 1, mode: "work-first" };
  const closures = { closed: new Set(), sources: new Map(), incompletePr: null };
  const byDefault = await checkItemEligibility({
    item,
    gh,
    repo: "C:/repo",
    claim: { exists: false },
    openPrClosures: closures,
  });
  expect(byDefault.ok).toBe(true);
  const optedIn = await checkItemEligibility({
    item,
    gh,
    repo: "C:/repo",
    claim: { exists: false },
    openPrClosures: closures,
    requireSpecification: true,
  });
  expect(optedIn).toMatchObject({ ok: false, reason: "not-specified" });
});

// Usefulness: a free-text task is refused only by a claim of another batch.
test("a free-text task checks only its claim", async () => {
  const gh = async () => {
    throw new Error("a task item must not read GitHub");
  };
  const ok = await checkItemEligibility({
    item: { kind: "task", key: "task-x", text: "Do x", id: "x", mode: "work-first" },
    gh,
    repo: "C:/repo",
    claim: { exists: false },
  });
  expect(ok.ok).toBe(true);
  const claimed = await checkItemEligibility({
    item: { kind: "task", key: "task-x", text: "Do x", id: "x", mode: "work-first" },
    gh,
    repo: "C:/repo",
    claim: { exists: true, held: true, parsed: true, record: { batchId: "other" } },
    batchId: "mine",
  });
  expect(claimed).toMatchObject({ ok: false, reason: "claimed" });
});

const noNotify = async () => ({ spawned: false, ok: true });

function childDouble({ exitCode = 0, events = [], hold = false, initialWriteDelay = 0 } = {}) {
  const calls = [];
  const spawn = async ({ args, cwd, logPath }) => {
    const transcript = args[args.indexOf("--transcript") + 1];
    const call = { args, cwd, logPath, transcript };
    let gate = null;
    if (hold) {
      let release;
      gate = new Promise((resolve) => {
        release = resolve;
      });
      call.release = async () => {
        const data = JSON.parse(await readFile(transcript, "utf8"));
        await writeFile(transcript, JSON.stringify({ ...data, exitCode: 130 }));
        release({ exitCode: 130 });
      };
    }
    if (initialWriteDelay > 0) {
      // A delayed, partly written transcript keeps the release-immediately case a regression test
      // for the order of the call push and the initial write.
      await writeFile(transcript, "");
      await new Promise((resolve) => setTimeout(resolve, initialWriteDelay));
    }
    await writeFile(
      transcript,
      JSON.stringify({
        events: [...events, { type: "gate" }],
        exitCode,
      }),
    );
    // The call is exposed only after the initial write, so a test that releases it on sight reads
    // a complete transcript.
    calls.push(call);
    return {
      pid: process.pid,
      startTime: null,
      done: gate ?? Promise.resolve({ exitCode }),
      kill: () => void call.release?.(),
      hardKill: () => void call.release?.(),
      close: () => {},
    };
  };
  return { spawn, calls };
}

// Usefulness: a call released as soon as it is observable reads a complete transcript, so an
// immediate release cannot throw the SyntaxError of a partly written transcript. Not redundant:
// no other case releases a call this early.
test("a call released as soon as it is observable reads a complete transcript", async () => {
  const dir = await mkdtemp(join(tmpdir(), "batch-items-"));
  const transcript = join(dir, "child.json");
  const child = childDouble({ hold: true, initialWriteDelay: 100 });
  const unhandled = [];
  const onUnhandled = (error) => unhandled.push(error);
  process.on("unhandledRejection", onUnhandled);
  const spawned = child.spawn({
    args: ["--transcript", transcript],
    cwd: dir,
    logPath: join(dir, "child.log"),
  });
  try {
    const call = await pollUntil(() => child.calls[0], 5_000);
    await expect(call.release()).resolves.toBeUndefined();
    expect(await (await spawned).done).toEqual({ exitCode: 130 });
    expect(unhandled).toEqual([]);
    expect(JSON.parse(await readFile(transcript, "utf8"))).toEqual({
      events: [{ type: "gate" }],
      exitCode: 130,
    });
  } finally {
    process.off("unhandledRejection", onUnhandled);
    await spawned.catch(() => {});
    await removePath(dir);
  }
});

// The exact reply a private Free-plan repository writes on its required-check endpoints.
const FREE_PLAN_403 =
  "gh: Upgrade to GitHub Pro or make this repository public to enable this feature. (HTTP 403)";

function mixedGh({
  prHead = "a".repeat(40),
  prState = "OPEN",
  afterFreeze = null,
  rulesetsUnreadable = false,
} = {}) {
  let prReads = 0;
  return async (args) => {
    if (
      rulesetsUnreadable &&
      args[0] === "pr" &&
      args[1] === "view" &&
      args.includes("headRefOid,baseRefName,mergeStateStatus,potentialMergeCommit,state")
    ) {
      return {
        status: 0,
        stdout: JSON.stringify({
          headRefOid: prHead,
          baseRefName: "main",
          mergeStateStatus: "CLEAN",
          potentialMergeCommit: null,
          state: prState,
        }),
        stderr: "",
      };
    }
    if (args[0] === "pr" && args[1] === "view") {
      if (args.includes("number"))
        return {
          status: 1,
          stdout: "",
          stderr: "Could not resolve to a PullRequest with the number.",
        };
      prReads += 1;
      if (afterFreeze !== null && prReads > 1) {
        return {
          status: 0,
          stdout: JSON.stringify({
            state: prState,
            headRefOid: afterFreeze,
            headRefName: "feature",
            isCrossRepository: false,
            title: "A pull request",
          }),
          stderr: "",
        };
      }
      return {
        status: 0,
        stdout: JSON.stringify({
          state: prState,
          headRefOid: prHead,
          headRefName: "feature",
          isCrossRepository: false,
          title: "A pull request",
        }),
        stderr: "",
      };
    }
    if (args[0] === "pr" && args[1] === "list") {
      return { status: 0, stdout: "[]", stderr: "" };
    }
    if (args[0] === "issue" && args[1] === "view") {
      if (args.includes("state,blockedBy,body,title")) {
        return {
          status: 0,
          stdout: JSON.stringify({
            state: "OPEN",
            blockedBy: { nodes: [] },
            body: "## Problem\nMissing.\n\n## Acceptance\n\n- one check\n",
          }),
          stderr: "",
        };
      }
      if (args.includes("title")) {
        return { status: 0, stdout: JSON.stringify({ title: "An issue" }), stderr: "" };
      }
      if (args.some((arg) => arg.includes("blockedBy"))) {
        return { status: 0, stdout: JSON.stringify({ blockedBy: { nodes: [] } }), stderr: "" };
      }
      return { status: 0, stdout: JSON.stringify({ state: "OPEN" }), stderr: "" };
    }
    if (args[0] === "repo" && args[1] === "view") {
      if (args.includes(".nameWithOwner")) {
        return { status: 0, stdout: "o/r", stderr: "" };
      }
      return { status: 0, stdout: JSON.stringify({ nameWithOwner: "o/r" }), stderr: "" };
    }
    if (
      rulesetsUnreadable &&
      args[0] === "api" &&
      typeof args[1] === "string" &&
      (args[1].includes("/rules/branches/") || /\/branches\/[^/]+\/protection$/.test(args[1]))
    ) {
      return { status: 1, stdout: "", stderr: FREE_PLAN_403 };
    }
    return { status: 1, stdout: "", stderr: `unexpected ${args.join(" ")}` };
  };
}

function preparedWith(items, id = "20261109-000000-test0001") {
  return {
    id,
    repo: "C:/repo",
    repoKey: "repo-key",
    base: "main",
    workTreeRoot: join(tmpdir(), `batch-items-work-${id}`),
    loops: 2,
    maxSteps: 10,
    items,
    issues: items.map((item) => item.key),
    taskTemplate: "Work {issue} {title} on {branch} in {repo}",
    requireSpecification: false,
    setupCmd: null,
    setupTimeout: 600,
    testCmd: null,
    testCmdTimeout: null,
    timeout: 60,
    reviewerSandbox: null,
    roles: {
      orchestrator: { kind: "codex", model: null, effort: null },
      worker: { kind: "claude", model: null, effort: null },
      reviewer: { kind: "agy", model: null, effort: null },
    },
  };
}

// The prepared repository is a fake path, so the ADR read is answered in process.
const workTreeDeps = {
  reserveAdrNumbers: async () => new Map(),
  createWorkTree: async ({ workTree, branch }) => ({
    path: workTree,
    canonicalPath: workTree,
    dev: "1",
    ino: "1",
    branch,
  }),
  createPrWorkTree: async ({ workTree, branch, head }) => ({
    path: workTree,
    canonicalPath: workTree,
    dev: "1",
    ino: "1",
    branch,
    head,
  }),
  planPrWorkTree: async ({ head }) => ({ fetched: head, localHead: null, fastForward: false }),
  verifyWorkTree: async () => null,
  reconcileLoop: async () => ({ status: "resume", reason: null, pr: null, requireCi: null }),
  cleanupLoop: async () => ({ removed: false, reason: "test" }),
};

// Usefulness: a mixed issue and pull request batch runs each loop in its own mode and work tree.
test("a mixed batch runs an issue work-first and a pull request review-first", async () => {
  const runsRoot = await mkdtemp(join(tmpdir(), "batch-items-runs-"));
  const items = [
    { kind: "issue", number: 1, key: 1, mode: "work-first", task: null },
    {
      kind: "pr",
      number: 7,
      key: "pr-7",
      mode: "review-first",
      task: null,
      head: undefined,
    },
  ];
  const child = childDouble();
  try {
    const { exitCode, summary } = await runBatch({
      prepared: preparedWith(items),
      runsRoot,
      gh: mixedGh(),
      deps: { ...workTreeDeps, notifier: noNotify, spawn: child.spawn, installSignal: false },
    });
    expect(exitCode).toBe(0);
    expect(summary.loops.map((loop) => loop.issue)).toEqual([1, "pr-7"]);
    expect(child.calls).toHaveLength(2);
    const issueCall = child.calls.find((call) => call.cwd.endsWith("issue-1"));
    const prCall = child.calls.find((call) => call.cwd.endsWith("pr-7"));
    expect(issueCall).toBeTruthy();
    expect(prCall).toBeTruthy();
    expect(issueCall.args).not.toContain("--pr");
    expect(issueCall.args).toContain("--require-accept");
    expect(prCall.args[prCall.args.indexOf("--mode") + 1]).toBe("review-first");
    expect(prCall.args[prCall.args.indexOf("--pr") + 1]).toBe("7");
    expect(prCall.args[prCall.args.indexOf("--require-ci") + 1]).toBe("7");
  } finally {
    await removePath(runsRoot);
  }
});

// Requirement: a supervisor progress line names the item kind (issue #2832).
// Usefulness: the start and result lines of each loop reach a person. Not redundant: no other case
// reads them for a pull request or a task.
test("the start and result lines of a mixed batch name each item kind", async () => {
  const runsRoot = await mkdtemp(join(tmpdir(), "batch-items-runs-"));
  const items = [
    { kind: "issue", number: 1, key: 1, mode: "work-first", task: null },
    { kind: "pr", number: 7, key: "pr-7", mode: "review-first", task: null },
    { kind: "task", number: null, key: "task-b", text: "do it", mode: "work-first", task: null },
  ];
  const stderr = vi.spyOn(process.stderr, "write");
  try {
    await runBatch({
      prepared: preparedWith(items),
      runsRoot,
      gh: mixedGh(),
      deps: {
        ...workTreeDeps,
        notifier: noNotify,
        spawn: childDouble().spawn,
        installSignal: false,
      },
    });
    const lines = stderr.mock.calls.join("");
    for (const label of ["issue 1", "pull request 7", "task b"]) {
      expect(lines).toContain(`batch: ${label}: attempt 1 started (pid `);
      expect(lines).toContain(`batch: ${label}: succeeded (work tree not removed: test)`);
    }
  } finally {
    stderr.mockRestore();
    await removePath(runsRoot);
  }
});

// Usefulness: #2101 — a work-mode PR item compares the head when the rulesets read is refused.
test.each(["work-first", "review-first"])(
  "a %s pull request item compares the head when the rulesets read is refused",
  async (mode) => {
    const runsRoot = await mkdtemp(join(tmpdir(), "batch-items-runs-"));
    const items = [{ kind: "pr", number: 7, key: "pr-7", mode, task: null }];
    const child = childDouble({ events: [{ type: "head-compare", pr: 7 }] });
    try {
      const { exitCode, summary } = await runBatch({
        prepared: preparedWith(items),
        runsRoot,
        gh: mixedGh({ rulesetsUnreadable: true }),
        deps: { ...workTreeDeps, notifier: noNotify, spawn: child.spawn, installSignal: false },
      });
      expect(exitCode).toBe(0);
      expect(child.calls).toHaveLength(1);
      const args = child.calls[0].args;
      expect(args).not.toContain("--pr");
      expect(args).not.toContain("--require-ci");
      expect(args[args.indexOf("--compare-head") + 1]).toBe("7");
      expect(summary.loops[0]).toMatchObject({ status: "succeeded", pr: 7 });
    } finally {
      await removePath(runsRoot);
    }
  },
);

// Usefulness: #2101 — a cancel during the pre-read starts no child, and the resume launches.
test("a cancel during the rulesets pre-read starts no child and resumes normally", async () => {
  const runsRoot = await mkdtemp(join(tmpdir(), "batch-items-runs-"));
  const items = [{ kind: "pr", number: 7, key: "pr-7", mode: "work-first", task: null }];
  const prepared = preparedWith(items);
  const child = childDouble();
  const base = mixedGh();
  let began;
  const begun = new Promise((resolve) => (began = resolve));
  const gh = (args, cwd, options) => {
    if (args[0] === "api" && typeof args[1] === "string" && args[1].includes("/rules/branches/")) {
      began();
      return new Promise((resolve) => {
        options.signal.addEventListener(
          "abort",
          () => resolve({ status: 1, stdout: "", stderr: "gh was canceled" }),
          { once: true },
        );
      });
    }
    return base(args, cwd, options);
  };
  const controller = new AbortController();
  try {
    const run = runBatch({
      prepared,
      runsRoot,
      gh,
      deps: {
        ...workTreeDeps,
        notifier: noNotify,
        spawn: child.spawn,
        installSignal: false,
        signal: controller.signal,
      },
    });
    await begun;
    controller.abort();
    await run;
    expect(child.calls).toHaveLength(0);

    const resumeChild = childDouble({ events: [{ type: "head-compare", pr: 7 }] });
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: mixedGh({ rulesetsUnreadable: true }),
      deps: {
        ...workTreeDeps,
        notifier: noNotify,
        spawn: resumeChild.spawn,
        installSignal: false,
      },
    });
    expect(resumeChild.calls).toHaveLength(1);
    expect(resumed.summary.loops[0].status).toBe("succeeded");
  } finally {
    await removePath(runsRoot);
  }
});

// Usefulness: #2121 — a cancel during the attempt write starts no child and leaves attempts at zero.
test("a cancel during the attempt write starts no child and keeps the attempt count", async () => {
  const runsRoot = await mkdtemp(join(tmpdir(), "batch-items-runs-"));
  const items = [{ kind: "issue", number: 1, key: 1, mode: "work-first", task: null }];
  const prepared = preparedWith(items);
  const child = childDouble();
  const controller = new AbortController();
  let held = false;
  launchProbe.onAttempts = async () => {
    if (held) return;
    held = true;
    controller.abort();
  };
  try {
    const run = runBatch({
      prepared,
      runsRoot,
      gh: mixedGh(),
      deps: {
        ...workTreeDeps,
        notifier: noNotify,
        spawn: child.spawn,
        installSignal: false,
        signal: controller.signal,
      },
    });
    await run;
    expect(child.calls).toHaveLength(0);
    const status = await readBatchStatus({ runsRoot, id: prepared.id });
    expect(status.loops[0].attempts).toBe(0);
  } finally {
    launchProbe.onAttempts = null;
    await removePath(runsRoot);
  }
});

// Usefulness: #2121 — after a cancel during the attempt write, a resume launches once with no decision.
test("a resume after a cancel during the attempt write launches the loop", async () => {
  const runsRoot = await mkdtemp(join(tmpdir(), "batch-items-runs-"));
  const items = [{ kind: "issue", number: 1, key: 1, mode: "work-first", task: null }];
  const prepared = preparedWith(items);
  const child = childDouble();
  const controller = new AbortController();
  let held = false;
  launchProbe.onAttempts = async () => {
    if (held) return;
    held = true;
    controller.abort();
  };
  try {
    await runBatch({
      prepared,
      runsRoot,
      gh: mixedGh(),
      deps: {
        ...workTreeDeps,
        notifier: noNotify,
        spawn: child.spawn,
        installSignal: false,
        signal: controller.signal,
      },
    });
    const resumedChild = childDouble();
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: mixedGh(),
      deps: {
        ...workTreeDeps,
        notifier: noNotify,
        spawn: resumedChild.spawn,
        installSignal: false,
      },
    });
    expect(resumedChild.calls).toHaveLength(1);
    expect(resumed.summary.loops[0]).toMatchObject({
      status: "succeeded",
      decision: null,
      reason: null,
    });
  } finally {
    launchProbe.onAttempts = null;
    await removePath(runsRoot);
  }
});

// Usefulness: #2114 — a cancel during the running write starts no child, and a resume launches it.
test("a cancel during the running checkpoint write starts no child and resumes normally", async () => {
  const runsRoot = await mkdtemp(join(tmpdir(), "batch-items-runs-"));
  const items = [{ kind: "issue", number: 1, key: 1, mode: "work-first", task: null }];
  const prepared = preparedWith(items);
  const child = childDouble();
  const controller = new AbortController();
  let held = false;
  launchProbe.onRunning = async () => {
    if (held) return;
    held = true;
    controller.abort();
  };
  try {
    const stopped = await runBatch({
      prepared,
      runsRoot,
      gh: mixedGh(),
      deps: {
        ...workTreeDeps,
        notifier: noNotify,
        spawn: child.spawn,
        installSignal: false,
        signal: controller.signal,
      },
    });
    expect(stopped.exitCode).toBe(130);
    expect(child.calls).toHaveLength(0);

    const resumedChild = childDouble();
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: mixedGh(),
      deps: {
        ...workTreeDeps,
        notifier: noNotify,
        spawn: resumedChild.spawn,
        installSignal: false,
      },
    });
    expect(resumedChild.calls).toHaveLength(1);
    expect(resumed.summary.loops[0].status).toBe("succeeded");
  } finally {
    launchProbe.onRunning = null;
    await removePath(runsRoot);
  }
});

// Usefulness: #2114 — a canceled continuation resume keeps interrupted status and the prior report.
test("a canceled continuation resume keeps the interrupted status and the next resume launches", async () => {
  const runsRoot = await mkdtemp(join(tmpdir(), "batch-items-runs-"));
  const items = [{ kind: "issue", number: 1, key: 1, mode: "work-first", task: null }];
  const prepared = preparedWith(items);
  const first = childDouble({ hold: true });
  const firstController = new AbortController();
  let markLaunched;
  const launched = new Promise((resolve) => {
    markLaunched = resolve;
  });
  try {
    const start = runBatch({
      prepared,
      runsRoot,
      gh: mixedGh(),
      deps: {
        ...workTreeDeps,
        notifier: noNotify,
        // The launch signal follows the recorded spawn and transcript write.
        spawn: async (options) => {
          const child = await first.spawn(options);
          markLaunched();
          return child;
        },
        installSignal: false,
        signal: firstController.signal,
      },
    });
    await launched;
    firstController.abort();
    const interrupted = await start;
    expect(interrupted.summary.loops[0].status).toBe("interrupted");
    expect(interrupted.summary.loops[0].report.state).toBe("read");
    const transcript = interrupted.summary.loops[0].transcript;

    const canceledChild = childDouble();
    const secondController = new AbortController();
    let held = false;
    launchProbe.onRunning = async () => {
      if (held) return;
      held = true;
      secondController.abort();
    };
    const canceled = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: mixedGh(),
      deps: {
        ...workTreeDeps,
        notifier: noNotify,
        spawn: canceledChild.spawn,
        installSignal: false,
        signal: secondController.signal,
      },
    });
    expect(canceledChild.calls).toHaveLength(0);
    expect(canceled.summary.loops[0].status).toBe("interrupted");
    expect(canceled.summary.loops[0].reason).toBe("interrupted");
    expect(canceled.summary.loops[0].attempts).toBe(1);
    expect(canceled.summary.loops[0].report).toEqual(interrupted.summary.loops[0].report);

    const third = childDouble();
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: mixedGh(),
      deps: { ...workTreeDeps, notifier: noNotify, spawn: third.spawn, installSignal: false },
    });
    expect(resumed.summary.loops[0].status).toBe("succeeded");
    expect(third.calls).toHaveLength(1);
    expect(third.calls[0].transcript).toBe(transcript);
    expect(third.calls[0].args).toContain("--continue-from");
    expect(third.calls[0].args[third.calls[0].args.indexOf("--max-steps") + 1]).toBe("10");
  } finally {
    launchProbe.onRunning = null;
    await removePath(runsRoot);
  }
});

// Usefulness: an item whose pull request head moved after start is skipped before any launch.
test("a moved pull request head skips the item before a claim or work tree", async () => {
  const runsRoot = await mkdtemp(join(tmpdir(), "batch-items-runs-"));
  const items = [{ kind: "pr", number: 7, key: "pr-7", mode: "review-first", task: null }];
  const child = childDouble();
  const created = [];
  try {
    const { exitCode, summary } = await runBatch({
      prepared: preparedWith(items),
      runsRoot,
      gh: mixedGh({ afterFreeze: "b".repeat(40) }),
      deps: {
        ...workTreeDeps,
        createWorkTree: async (options) => {
          created.push(options);
          return workTreeDeps.createWorkTree(options);
        },
        notifier: noNotify,
        spawn: child.spawn,
        installSignal: false,
      },
    });
    expect(exitCode).toBe(0);
    expect(summary.loops[0]).toMatchObject({
      status: "skipped",
      skipReason: "pr-head-moved",
    });
    expect(summary.loops[0].reason).toContain("a".repeat(40));
    expect(summary.loops[0].reason).toContain("b".repeat(40));
    expect(child.calls).toHaveLength(0);
    expect(created).toHaveLength(0);
  } finally {
    await removePath(runsRoot);
  }
});

// Usefulness: a review-only item dispatches no gate flags and records its reviewer verdict.
test("a review-only pull request item succeeds with its verdict", async () => {
  const runsRoot = await mkdtemp(join(tmpdir(), "batch-items-runs-"));
  const items = [{ kind: "pr", number: 7, key: "pr-7", mode: "review-only", task: null }];
  const child = childDouble({
    events: [
      {
        type: "result",
        role: "reviewer",
        result: {
          status: "ok",
          response: "record",
          report: { notes: "one finding" },
          verdict: "reject",
        },
      },
    ],
  });
  try {
    const { summary } = await runBatch({
      prepared: preparedWith(items),
      runsRoot,
      gh: mixedGh(),
      deps: { ...workTreeDeps, notifier: noNotify, spawn: child.spawn, installSignal: false },
    });
    expect(child.calls[0].args).not.toContain("--require-accept");
    expect(child.calls[0].args).not.toContain("--pr");
    expect(child.calls[0].args).not.toContain("--require-ci");
    expect(summary.loops[0].status).toBe("succeeded");
    expect(summary.loops[0].report).toMatchObject({
      verdict: "reject",
      reviewerNotes: "one finding",
    });
  } finally {
    await removePath(runsRoot);
  }
});

// Usefulness: per-item task text replaces the template only for that item.
test("per-item task text replaces the template for that item only", async () => {
  const runsRoot = await mkdtemp(join(tmpdir(), "batch-items-runs-"));
  const items = [
    { kind: "issue", number: 1, key: 1, mode: "work-first", task: "Custom issue task" },
    { kind: "issue", number: 2, key: 2, mode: "work-first", task: null },
  ];
  const child = childDouble();
  try {
    await runBatch({
      prepared: preparedWith(items),
      runsRoot,
      gh: mixedGh(),
      deps: { ...workTreeDeps, notifier: noNotify, spawn: child.spawn, installSignal: false },
    });
    const first = child.calls.find((call) => call.cwd.endsWith("issue-1"));
    const second = child.calls.find((call) => call.cwd.endsWith("issue-2"));
    expect(first.args[first.args.indexOf("--task") + 1]).toBe("Custom issue task");
    expect(second.args[second.args.indexOf("--task") + 1]).toContain("Work 2");
  } finally {
    await removePath(runsRoot);
  }
});

// Usefulness: the batch id is created at start, so a per-item task that names {branch} must receive
// the loop branch instead of the literal placeholder.
test("a per-item task renders the loop branch and the other placeholders", async () => {
  const runsRoot = await mkdtemp(join(tmpdir(), "batch-items-runs-"));
  const items = [
    {
      kind: "issue",
      number: 1,
      key: 1,
      mode: "work-first",
      task: "Push {branch} for {issue} {title} of {repo}",
    },
  ];
  const prepared = preparedWith(items);
  const child = childDouble();
  try {
    await runBatch({
      prepared,
      runsRoot,
      gh: mixedGh(),
      deps: { ...workTreeDeps, notifier: noNotify, spawn: child.spawn, installSignal: false },
    });
    const first = child.calls.find((call) => call.cwd.endsWith("issue-1"));
    expect(first.args[first.args.indexOf("--task") + 1]).toBe(
      `Push batch/${prepared.id}/1 for 1 issue 1 of C:/repo`,
    );
  } finally {
    await removePath(runsRoot);
  }
});

// Usefulness: an unknown placeholder in a per-item task would reach the child verbatim, so it is
// refused before any state write.
test("a per-item task with an unknown placeholder is a usage error", async () => {
  const { dir, file } = await itemsFile([
    { kind: "issue", number: 1, task: "Do {issue} for {owner}" },
  ]);
  try {
    expect(() => parseBatchArgs([...ROLE_ARGS, "--items-file", file])).toThrow(
      "Unknown task placeholder: {owner}.",
    );
  } finally {
    await removePath(dir);
  }
});

// Usefulness: a per-item task that quotes a literal brace word is accepted, so an items file can
// carry the exact input string a worker must test.
test("a per-item task with a doubled brace is accepted", async () => {
  const { dir, file } = await itemsFile([
    { kind: "issue", number: 1, task: "Test {{mg}} for {issue}" },
  ]);
  try {
    expect(() => parseBatchArgs([...ROLE_ARGS, "--items-file", file])).not.toThrow();
  } finally {
    await removePath(dir);
  }
});

// Usefulness: the per-item refusal names the doubled-brace escape, as the template refusal does.
test("a per-item task refusal names the doubled-brace escape", async () => {
  const { dir, file } = await itemsFile([
    { kind: "issue", number: 1, task: "Do {issue} for {owner}" },
  ]);
  try {
    expect(() => parseBatchArgs([...ROLE_ARGS, "--items-file", file])).toThrow("{{owner}}");
  } finally {
    await removePath(dir);
  }
});

// Usefulness: a task template that quotes a brace word must reach each item's task with one brace.
test("a doubled brace in the task template renders one literal brace in each item's task", async () => {
  const runsRoot = await mkdtemp(join(tmpdir(), "batch-items-runs-"));
  const items = [
    { kind: "issue", number: 1, key: 1, mode: "work-first", task: null },
    { kind: "issue", number: 2, key: 2, mode: "work-first", task: null },
  ];
  const prepared = {
    ...preparedWith(items),
    taskTemplate: "Work {issue} on {branch} with {{mg}} and \\d{{2,4}}",
  };
  const child = childDouble();
  try {
    await runBatch({
      prepared,
      runsRoot,
      gh: mixedGh(),
      deps: { ...workTreeDeps, notifier: noNotify, spawn: child.spawn, installSignal: false },
    });
    for (const number of [1, 2]) {
      const call = child.calls.find((entry) => entry.cwd.endsWith(`issue-${number}`));
      expect(call.args[call.args.indexOf("--task") + 1]).toBe(
        `Work ${number} on batch/${prepared.id}/${number} with {mg} and \\d{2,4}`,
      );
    }
  } finally {
    await removePath(runsRoot);
  }
});

// Usefulness: a per-item task that quotes a brace word must reach its item's task with one brace.
test("a doubled brace in a per-item task renders one literal brace", async () => {
  const runsRoot = await mkdtemp(join(tmpdir(), "batch-items-runs-"));
  const items = [
    {
      kind: "issue",
      number: 1,
      key: 1,
      mode: "work-first",
      task: "Keep {{mg}} and \\d{{2,4}} for {issue}",
    },
  ];
  const prepared = preparedWith(items);
  const child = childDouble();
  try {
    await runBatch({
      prepared,
      runsRoot,
      gh: mixedGh(),
      deps: { ...workTreeDeps, notifier: noNotify, spawn: child.spawn, installSignal: false },
    });
    const first = child.calls.find((call) => call.cwd.endsWith("issue-1"));
    expect(first.args[first.args.indexOf("--task") + 1]).toBe("Keep {mg} and \\d{2,4} for 1");
  } finally {
    await removePath(runsRoot);
  }
});

// Usefulness: every doubled known name is literal text, so an escaped {issue} renders its own name
// instead of the issue number.
test("a doubled known placeholder in the task template renders its literal name", async () => {
  const runsRoot = await mkdtemp(join(tmpdir(), "batch-items-runs-"));
  const items = [{ kind: "issue", number: 1, key: 1, mode: "work-first", task: null }];
  const prepared = {
    ...preparedWith(items),
    taskTemplate: "Issue {issue}, escaped {{issue}}, branch {branch}",
  };
  const child = childDouble();
  try {
    await runBatch({
      prepared,
      runsRoot,
      gh: mixedGh(),
      deps: { ...workTreeDeps, notifier: noNotify, spawn: child.spawn, installSignal: false },
    });
    const first = child.calls.find((call) => call.cwd.endsWith("issue-1"));
    expect(first.args[first.args.indexOf("--task") + 1]).toBe(
      `Issue 1, escaped {issue}, branch batch/${prepared.id}/1`,
    );
  } finally {
    await removePath(runsRoot);
  }
});

// Usefulness: a per-item task doubles a known name for literal text and needs no single {issue}.
test("a doubled known placeholder in a per-item task renders its literal name", async () => {
  const runsRoot = await mkdtemp(join(tmpdir(), "batch-items-runs-"));
  const items = [
    {
      kind: "issue",
      number: 1,
      key: 1,
      mode: "work-first",
      task: "Review {{issue}} for {issue}",
    },
  ];
  const prepared = preparedWith(items);
  const child = childDouble();
  try {
    await runBatch({
      prepared,
      runsRoot,
      gh: mixedGh(),
      deps: { ...workTreeDeps, notifier: noNotify, spawn: child.spawn, installSignal: false },
    });
    const first = child.calls.find((call) => call.cwd.endsWith("issue-1"));
    expect(first.args[first.args.indexOf("--task") + 1]).toBe("Review {issue} for 1");
  } finally {
    await removePath(runsRoot);
  }
});

// Usefulness: one render pass keeps braces in a substituted value literal, so a task text that
// quotes {branch} is not replaced a second time.
test("a rendered value that holds a brace word is not read again as a placeholder", async () => {
  const runsRoot = await mkdtemp(join(tmpdir(), "batch-items-runs-"));
  const items = [
    {
      kind: "task",
      text: "Fix {branch} braces",
      id: "fix-braces",
      key: "task-fix-braces",
      mode: "work-first",
      task: "{title} on {branch}",
    },
  ];
  const prepared = preparedWith(items);
  const child = childDouble();
  try {
    await runBatch({
      prepared,
      runsRoot,
      gh: mixedGh(),
      deps: { ...workTreeDeps, notifier: noNotify, spawn: child.spawn, installSignal: false },
    });
    const first = child.calls.find((call) => call.cwd.endsWith("task-fix-braces"));
    expect(first.args[first.args.indexOf("--task") + 1]).toBe(
      `Fix {branch} braces on batch/${prepared.id}/task-fix-braces`,
    );
  } finally {
    await removePath(runsRoot);
  }
});

// Usefulness: a single { with no closing brace and a single } with no opening brace stay literal
// through the parse and render path of a real batch start. The regex and replacement leave a lone
// brace untouched, so this case keeps the literal text.
test("a lone brace with no pair stays literal through validation and rendering", async () => {
  const dir = await mkdtemp(join(tmpdir(), "batch-lone-brace-"));
  const file = join(dir, "items.json");
  await writeFile(
    file,
    JSON.stringify([
      { kind: "issue", number: 1, task: "Fix {issue}: x { y" },
      { kind: "issue", number: 2, task: "Fix {issue}: x } y" },
    ]),
  );
  try {
    const options = parseBatchArgs([
      ...ROLE_ARGS,
      "--task-template",
      "Fix {issue}: x { y",
      "--items-file",
      file,
    ]);
    const values = { issue: 1, title: "t", branch: "b", repo: "r" };
    expect(renderTask(options.taskTemplate, values)).toBe("Fix 1: x { y");
    expect(renderTask(options.items[0].task, values)).toBe("Fix 1: x { y");
    expect(renderTask(options.items[1].task, { ...values, issue: 2 })).toBe("Fix 2: x } y");
    const closing = parseBatchArgs([
      ...ROLE_ARGS,
      "--issue",
      "1",
      "--task-template",
      "Fix {issue}: x } y",
    ]);
    expect(renderTask(closing.taskTemplate, values)).toBe("Fix 1: x } y");
  } finally {
    await removePath(dir);
  }
});

// Usefulness: {repoSlug} must obey the doubled-brace escape, so a template can also quote the
// literal placeholder name.
test("a doubled {repoSlug} renders the literal placeholder", () => {
  const values = { issue: 1, title: "t", branch: "b", repo: "r", repoSlug: "owner/name" };
  expect(renderTask("Work {issue} with {{repoSlug}}", values)).toBe("Work 1 with {repoSlug}");
  expect(renderTask("Work {issue} with {repoSlug}", values)).toBe("Work 1 with owner/name");
});

// Usefulness: a free-text item has no issue number or pull request title, so a per-item task renders
// its identity and its own text rather than a null title.
test("a per-item task on a free-text item renders its identity and text", async () => {
  const runsRoot = await mkdtemp(join(tmpdir(), "batch-items-runs-"));
  const items = [
    {
      kind: "task",
      text: "Fix the help typo",
      id: "fix-help-typo",
      key: "task-fix-help-typo",
      mode: "work-first",
      task: "{issue}: {title} on {branch}",
    },
  ];
  const prepared = preparedWith(items);
  const child = childDouble();
  try {
    await runBatch({
      prepared,
      runsRoot,
      gh: mixedGh(),
      deps: { ...workTreeDeps, notifier: noNotify, spawn: child.spawn, installSignal: false },
    });
    const first = child.calls.find((call) => call.cwd.endsWith("task-fix-help-typo"));
    expect(first.args[first.args.indexOf("--task") + 1]).toBe(
      `task-fix-help-typo: Fix the help typo on batch/${prepared.id}/task-fix-help-typo`,
    );
  } finally {
    await removePath(runsRoot);
  }
});

// Usefulness: a free-text task keeps its identity, branch, work tree, transcript, and budget on resume.
test("a free-text task survives interrupt and resume with the same identity", async () => {
  const runsRoot = await mkdtemp(join(tmpdir(), "batch-items-runs-"));
  const items = [
    {
      kind: "task",
      text: "Fix the help typo",
      id: "fix-help-typo",
      key: "task-fix-help-typo",
      mode: "work-first",
      task: null,
    },
  ];
  const prepared = preparedWith(items);
  const first = childDouble({ hold: true });
  const controller = new AbortController();
  let markLaunched;
  const launched = new Promise((resolve) => {
    markLaunched = resolve;
  });
  try {
    const start = runBatch({
      prepared,
      runsRoot,
      gh: mixedGh(),
      deps: {
        ...workTreeDeps,
        notifier: noNotify,
        // The launch signal follows the recorded spawn and transcript write, so a slow launch
        // cannot leave the loop queued at the abort.
        spawn: async (options) => {
          const child = await first.spawn(options);
          markLaunched();
          return child;
        },
        installSignal: false,
        signal: controller.signal,
      },
    });
    await launched;
    controller.abort();
    const started = await start;
    expect(started.summary.loops[0].status).toBe("interrupted");
    expect(started.summary.loops[0].workTree).toContain("task-fix-help-typo");
    expect(started.summary.loops[0].branch).toBe(`batch/${prepared.id}/task-fix-help-typo`);
    expect(started.summary.loops[0].transcript).toContain("task-fix-help-typo.json");

    const second = childDouble();
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: mixedGh(),
      deps: { ...workTreeDeps, notifier: noNotify, spawn: second.spawn, installSignal: false },
    });
    expect(resumed.summary.loops[0].status).toBe("succeeded");
    expect(second.calls).toHaveLength(1);
    expect(second.calls[0].cwd).toBe(started.summary.loops[0].workTree);
    expect(second.calls[0].transcript).toBe(started.summary.loops[0].transcript);
    expect(second.calls[0].args).toContain("--continue-from");
    expect(second.calls[0].args[second.calls[0].args.indexOf("--max-steps") + 1]).toBe("10");
  } finally {
    await removePath(runsRoot);
  }
});

// Usefulness: a PR item with no frozen head never launches, even when the current read succeeds.
test("a pull request item without a frozen head is refused", async () => {
  const result = await checkItemEligibility({
    item: { kind: "pr", key: "pr-7", number: 7, mode: "review-first", head: null },
    gh: prGh({ state: "OPEN", headRefOid: "a".repeat(40), headRefName: "feature" }),
    repo: "C:/repo",
    claim: { exists: false },
  });
  expect(result).toMatchObject({ ok: false, reason: "pr-head-unfrozen" });
});

// Usefulness: a transient PR lookup failure never lets an issue item launch as new work.
test("a failed PR lookup skips an issue item instead of launching it", async () => {
  const gh = async (args) => {
    if (args[0] === "pr" && args[1] === "view") throw new Error("gh failed");
    if (args[0] === "issue" && args[1] === "view") {
      if (args.includes("state,blockedBy,body,title")) {
        return {
          status: 0,
          stdout: JSON.stringify({
            state: "OPEN",
            blockedBy: { nodes: [] },
            body: "## Problem\nMissing.\n\n## Acceptance\n\n- one check\n",
          }),
          stderr: "",
        };
      }
      if (args.some((arg) => arg.includes("blockedBy"))) {
        return { status: 0, stdout: JSON.stringify({ blockedBy: { nodes: [] } }), stderr: "" };
      }
      return { status: 0, stdout: JSON.stringify({ state: "OPEN" }), stderr: "" };
    }
    throw new Error(`unexpected ${args.join(" ")}`);
  };
  const result = await checkItemEligibility({
    item: { kind: "issue", key: 7, number: 7, mode: "work-first" },
    gh,
    repo: "C:/repo",
    claim: { exists: false },
    openPrClosures: { closed: new Set(), sources: new Map(), incompletePr: null },
  });
  expect(result).toMatchObject({ ok: false, reason: "eligibility-unverified" });
  expect(result.evidence).toContain("pull request lookup failed");
});

// Usefulness: a pull request refusal creates no batch store or loop checkpoint.
test("a refused pull request item leaves no batch store", async () => {
  const frozen = "a".repeat(40);
  for (const [view, reason] of [
    [{ state: "MERGED", headRefOid: frozen, headRefName: "feature" }, "pr-closed"],
    [
      {
        state: "OPEN",
        headRefOid: "b".repeat(40),
        headRefName: "feature",
        isCrossRepository: false,
      },
      "pr-head-moved",
    ],
    [
      {
        state: "OPEN",
        headRefOid: frozen,
        headRefName: "feature",
        isCrossRepository: true,
      },
      "pr-head-foreign",
    ],
  ]) {
    const runsRoot = await mkdtemp(join(tmpdir(), "batch-items-runs-"));
    const items = [
      { kind: "pr", number: 7, key: "pr-7", mode: "work-first", task: null, head: frozen },
    ];
    const prepared = preparedWith(items);
    const child = childDouble();
    let reads = 0;
    const gh = async (args) => {
      if (args[0] === "pr" && args[1] === "view") {
        reads += 1;
        const reply = reads === 1 ? { ...view, headRefOid: frozen } : view;
        return { status: 0, stdout: JSON.stringify(reply), stderr: "" };
      }
      return { status: 1, stdout: "", stderr: "unexpected" };
    };
    try {
      const { summary } = await runBatch({
        prepared,
        runsRoot,
        gh,
        deps: { ...workTreeDeps, notifier: noNotify, spawn: child.spawn, installSignal: false },
      });
      expect(summary.loops[0]).toMatchObject({ status: "skipped", skipReason: reason });
      expect(child.calls).toHaveLength(0);
      await expect(
        stat(join(runsRoot, "batches", prepared.id, "batch.json")),
      ).rejects.toMatchObject({ code: "ENOENT" });
      await expect(stat(join(runsRoot, "batches", prepared.id, "loops"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      await removePath(runsRoot);
    }
  }
});

// Usefulness: issue #2642 names what a failed loop or pull request work tree step can leave, on one
// line, and names no leftover for a failure before `worktree add`. Not redundant: no other test
// asserts the report of a failed add or fast-forward, or the absence of a removal call.
test("a failed work tree step reports what can remain", async () => {
  const runsRoot = await mkdtemp(join(tmpdir(), "batch-items-runs-"));
  const root = await mkdtemp(join(tmpdir(), "batch-items-left-"));
  const secret = "dummy-leftover-secret-2642";
  vi.stubEnv("AGENT_LOOP_DUMMY_TOKEN", secret);
  vi.stubEnv("AGENT_LOOP_DUMMY_KEY", "dummy-first-2642\ndummy-second-2642");
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  const head = "a".repeat(40);
  const failed = { exitCode: 128, stderr: "boom" };
  const late = { exitCode: 0, timedOut: true };
  const cases = {
    1: {
      fail: "add",
      outcome: { exitCode: 128, stderr: "Preparing worktree (new branch 'x')\nfatal: simulated" },
      // Two spaces, which a flattened path would lose.
      name: "tree  1",
      error: "git worktree failed: Preparing worktree (new branch 'x') fatal: simulated",
    },
    2: { fail: "add", outcome: late, error: "git worktree failed: timed out" },
    "pr-3": { fail: "add", outcome: failed, error: "git worktree failed: boom" },
    "pr-4": { fail: "add", outcome: late, local: head, error: "git worktree failed: timed out" },
    "pr-5": {
      fail: "merge",
      outcome: failed,
      local: "b".repeat(40),
      error: "git merge failed: boom",
    },
    "pr-6": { fail: "fetch", outcome: failed, error: "git fetch failed: boom", before: true },
    7: {
      fail: "add",
      outcome: { exitCode: 128, stderr: `boom ${secret} dummy-first-2642\ndummy-second-2642` },
      // A text path past 300 characters. No directory has this name.
      name: `${secret}-${"held".repeat(80)}`,
      error:
        "git worktree failed: boom [redacted:AGENT_LOOP_DUMMY_TOKEN] [redacted:AGENT_LOOP_DUMMY_KEY]",
    },
  };
  const calls = [];
  const seen = {};
  const create = (key, options, make) => {
    const { fail, outcome, local, name = `tree-${key}` } = cases[key];
    const workTree = join(root, name);
    seen[key] = { workTree, branch: options.branch };
    const runner = async (_file, args) => {
      calls.push(args.join(" "));
      const good = { exitCode: 0, stdout: head, stderr: "", timedOut: false };
      if (args[0] === "worktree" && args[1] === "list") return { ...good, stdout: "" };
      if (args[0] === "worktree" && args[1] === "add") {
        if (name.length < 100) await mkdir(workTree);
        return fail === "add" ? { ...good, ...outcome } : good;
      }
      if (args.includes("--quiet")) {
        return local ? { ...good, stdout: local } : { ...good, exitCode: 1 };
      }
      return args[0] === fail ? { ...good, ...outcome } : good;
    };
    return make({ ...options, head: options.head && head, workTree }, { runner });
  };
  const items = Object.keys(cases).map((key) =>
    key.startsWith("pr-")
      ? { kind: "pr", number: Number(key.slice(3)), key, mode: "review-first", task: null, head }
      : { kind: "issue", number: Number(key), key: Number(key), mode: "work-first", task: null },
  );
  try {
    const { summary } = await runBatch({
      prepared: preparedWith(items),
      runsRoot,
      gh: mixedGh({ prHead: head }),
      deps: {
        ...workTreeDeps,
        createWorkTree: (options) =>
          create(Number(options.workTree.split("-").at(-1)), options, createLoopWorkTree),
        createPrWorkTree: (options) => create(`pr-${options.number}`, options, createPrWorkTree),
        notifier: noNotify,
        spawn: childDouble().spawn,
        installSignal: false,
      },
    });

    const logged = errorSpy.mock.calls.map(([text]) => String(text)).join("\n");
    for (const [key, { error, before }] of Object.entries(cases)) {
      const { workTree, branch } = seen[key];
      const left = `the work tree ${workTree} and the branch ${branch} can remain: `;
      const reason = `work-tree-failed: ${before ? "" : left}${error}`.replaceAll(
        secret,
        "[redacted:AGENT_LOOP_DUMMY_TOKEN]",
      );
      const loop = summary.loops.find((entry) => String(entry.issue) === key);
      expect(loop).toMatchObject({ status: "failed", reason });
      expect(logged).toContain(`failed (${reason})`);
    }
    expect(logged).not.toContain(secret);
    expect(logged).not.toContain("dummy-second-2642");
    expect(calls.filter((call) => /^worktree (remove|prune)|^branch /.test(call))).toEqual([]);
    for (const key of [1, 2, "pr-3", "pr-4", "pr-5"]) {
      await expect(stat(seen[key].workTree)).resolves.toBeDefined();
    }
  } finally {
    errorSpy.mockRestore();
    vi.unstubAllEnvs();
    await removePath(runsRoot);
    await removePath(root);
  }
});

// Usefulness: a head that moves between eligibility and fetch is skipped, not reviewed elsewhere.
test("a pull request head that moves before the fetch is skipped", async () => {
  const runsRoot = await mkdtemp(join(tmpdir(), "batch-items-runs-"));
  const frozen = "a".repeat(40);
  const items = [
    { kind: "pr", number: 7, key: "pr-7", mode: "review-first", task: null, head: frozen },
  ];
  const prepared = preparedWith(items);
  const child = childDouble();
  try {
    const { summary } = await runBatch({
      prepared,
      runsRoot,
      gh: mixedGh({ prHead: frozen }),
      deps: {
        ...workTreeDeps,
        createPrWorkTree: async () => {
          const error = new Error(
            `pull request 7 head moved: the frozen head is ${frozen}, the fetched head is ${"b".repeat(40)}`,
          );
          error.code = "pr-head-moved";
          throw error;
        },
        notifier: noNotify,
        spawn: child.spawn,
        installSignal: false,
      },
    });
    expect(summary.loops[0]).toMatchObject({
      status: "skipped",
      skipReason: "pr-head-moved",
    });
    expect(summary.loops[0].reason).toContain(frozen);
    expect(child.calls).toHaveLength(0);
    await expect(
      stat(join(runsRoot, "batches", "claims", prepared.repoKey, "pr-7.json")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await removePath(runsRoot);
  }
});

// Usefulness: an issue item that names a pull request is refused before any batch store.
test("a pull request number as an issue item leaves no batch store", async () => {
  const runsRoot = await mkdtemp(join(tmpdir(), "batch-items-runs-"));
  const items = [{ kind: "issue", number: 7, key: 7, mode: "work-first", task: null }];
  const prepared = preparedWith(items);
  const child = childDouble();
  const gh = async (args) => {
    if (args[0] === "pr" && args[1] === "view") {
      return { status: 0, stdout: JSON.stringify({ number: 7 }), stderr: "" };
    }
    return { status: 1, stdout: "", stderr: "unexpected" };
  };
  try {
    const { summary } = await runBatch({
      prepared,
      runsRoot,
      gh,
      deps: { ...workTreeDeps, notifier: noNotify, spawn: child.spawn, installSignal: false },
    });
    expect(summary.loops[0]).toMatchObject({
      status: "skipped",
      skipReason: "is-pull-request",
    });
    expect(child.calls).toHaveLength(0);
    await expect(stat(join(runsRoot, "batches", prepared.id, "batch.json"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  } finally {
    await removePath(runsRoot);
  }
});

// Usefulness: batch status lists a preflight-skipped pull request with its reason.
test("batch status lists a preflight-skipped pull request item", async () => {
  const runsRoot = await mkdtemp(join(tmpdir(), "batch-items-runs-"));
  const items = [
    { kind: "issue", number: 1, key: 1, mode: "work-first", task: null },
    { kind: "pr", number: 7, key: "pr-7", mode: "work-first", task: null },
  ];
  const prepared = preparedWith(items);
  const child = childDouble();
  try {
    await runBatch({
      prepared,
      runsRoot,
      gh: mixedGh({ prState: "MERGED" }),
      deps: { ...workTreeDeps, notifier: noNotify, spawn: child.spawn, installSignal: false },
    });
    const status = await readBatchStatus({ runsRoot, id: prepared.id });
    expect(status.loops.map((loop) => loop.issue)).toEqual([1, "pr-7"]);
    expect(status.loops.find((loop) => loop.issue === "pr-7")).toMatchObject({
      status: "skipped",
      skipReason: "pr-closed",
    });
  } finally {
    await removePath(runsRoot);
  }
});

// Usefulness: a PR item has no checkpoint until its launch-time head check passes.
test("a queued pull request item has no checkpoint before its launch", async () => {
  const runsRoot = await mkdtemp(join(tmpdir(), "batch-items-runs-"));
  const items = [
    { kind: "issue", number: 1, key: 1, mode: "work-first", task: null },
    { kind: "pr", number: 7, key: "pr-7", mode: "review-only", task: null },
  ];
  const prepared = { ...preparedWith(items), loops: 1 };
  const first = childDouble({ hold: true });
  const second = childDouble();
  const spawn = async (options) =>
    first.calls.length === 0 ? first.spawn(options) : second.spawn(options);
  const run = runBatch({
    prepared,
    runsRoot,
    gh: mixedGh(),
    deps: { ...workTreeDeps, notifier: noNotify, spawn, installSignal: false },
  });
  try {
    for (let attempt = 0; attempt < 100 && first.calls.length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(first.calls).toHaveLength(1);
    await expect(
      stat(join(runsRoot, "batches", prepared.id, "loops", "pr-7.json")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    await first.calls[0].release();
    const { summary } = await run;
    expect(second.calls).toHaveLength(1);
    expect(summary.loops.find((loop) => loop.issue === "pr-7").status).toBe("succeeded");
  } finally {
    await removePath(runsRoot);
  }
});

// Usefulness: a running same-repository PR item whose worker advanced the PR head still relaunches
// after set-task instead of being skipped as pr-head-moved. Not redundant: it covers the own-push
// reconcile path after a worker push.
test("batch set-task relaunches a PR item whose worker advanced the head", async () => {
  const runsRoot = await mkdtemp(join(tmpdir(), "batch-items-runs-"));
  const items = [{ kind: "pr", number: 7, key: "pr-7", mode: "work-first", task: null }];
  const prepared = preparedWith(items);
  const child = childDouble({ hold: true, pr: 7 });
  const planCalls = [];
  const advancedView = {
    state: "OPEN",
    headRefOid: "b".repeat(40),
    headRefName: "feature",
    isCrossRepository: false,
    title: "A pull request",
  };
  let advanced = false;
  const base = mixedGh();
  const gh = (args, cwd, options) => {
    if (
      advanced &&
      args[0] === "pr" &&
      args[1] === "view" &&
      args.includes("state,headRefOid,headRefName,isCrossRepository")
    ) {
      return { status: 0, stdout: JSON.stringify(advancedView), stderr: "" };
    }
    return base(args, cwd, options);
  };
  const deps = {
    ...workTreeDeps,
    planPrWorkTree: async ({ head }) => {
      planCalls.push(head);
      return { fetched: head, localHead: null, fastForward: false };
    },
    notifier: noNotify,
    spawn: async (options) => {
      advanced = true;
      return child.spawn(options);
    },
    installSignal: false,
  };
  const previous = process.env.AGENT_LOOP_RUNS_ROOT;
  try {
    const run = runBatch({ prepared, runsRoot, gh, deps });
    await pollUntil(() => child.calls[0], 10_000);
    process.env.AGENT_LOOP_RUNS_ROOT = runsRoot;
    const code = await runBatchMain([
      "set-task",
      "--batch",
      prepared.id,
      "--item",
      "pr-7",
      "--task",
      "Review the advanced head.",
    ]);
    expect(code).toBe(0);
    const relaunch = await pollUntil(() => child.calls[1], 10_000);
    expect(relaunch.args[relaunch.args.indexOf("--task") + 1]).toBe("Review the advanced head.");
    expect(planCalls).toHaveLength(2);
    child.calls[1].release?.();
    await run;
  } finally {
    if (previous === undefined) delete process.env.AGENT_LOOP_RUNS_ROOT;
    else process.env.AGENT_LOOP_RUNS_ROOT = previous;
    for (const call of child.calls) await call.release?.();
    await removePath(runsRoot);
  }
});
