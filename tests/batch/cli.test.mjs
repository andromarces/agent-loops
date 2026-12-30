import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execa } from "execa";
import { afterAll, beforeAll, expect, test, vi } from "vite-plus/test";
import { runBatchMain } from "../../src/batch/cli.mjs";
import { removeBatch } from "../../src/batch/remove.mjs";
import { runBatch } from "../../src/batch/supervisor.mjs";
import { childArguments } from "../../src/batch/worker.mjs";
import { refuseRootInGitWorkTree } from "../../src/batch/args.mjs";
import { tryStateLock as acquireStateLock } from "../../src/lib/state-lock.mjs";
import { writeAudit } from "../../src/batch/audit-store.mjs";
import { setLogsToStderr } from "../../src/lib/log.mjs";
import { git } from "../../src/batch/git.mjs";
import { batchPaths, readManifest } from "../../src/batch/store.mjs";
import { createTempRepo } from "../git-helpers.mjs";
import { removePath } from "../fs-helpers.mjs";
import { deadPid } from "../process-helpers.mjs";

const sleepHelpers = vi.hoisted(() => ({ calls: 0 }));
vi.mock("../../src/lib/sleep-assertion.mjs", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    holdSleepAssertion: () => {
      sleepHelpers.calls += 1;
      return null;
    },
  };
});

const auditRun = vi.hoisted(() => ({ fake: null }));
const batchRun = vi.hoisted(() => ({ fake: null }));
const argsFakes = vi.hoisted(() => ({ prepareBatch: null, refuseRootInGitWorkTree: null }));
const ghApi = vi.hoisted(() => ({ calls: [], fail: false }));

vi.mock("../../src/batch/supervisor.mjs", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    runBatch: (options) => (batchRun.fake ?? real.runBatch)(options),
  };
});
vi.mock("../../src/batch/args.mjs", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    prepareBatch: (...args) => (argsFakes.prepareBatch ?? real.prepareBatch)(...args),
    refuseRootInGitWorkTree: (...args) =>
      (argsFakes.refuseRootInGitWorkTree ?? real.refuseRootInGitWorkTree)(...args),
  };
});
vi.mock("../../src/batch/audit.mjs", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    runAudit: (options) => (auditRun.fake ?? real.runAudit)(options),
  };
});

const slugRead = vi.hoisted(() => ({ fail: false }));
const pushRead = vi.hoisted(() => ({ denied: false }));
vi.mock("../../src/lib/checks/gh-api.mjs", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    runGh: async (args, cwd, options) => {
      ghApi.calls.push(args);
      if (ghApi.fail) return { status: 1, stdout: "", stderr: "gh blocked in test" };
      if (pushRead.denied && args.some((arg) => arg.startsWith(".permissions.push"))) {
        return { status: 0, stdout: "false\n", stderr: "" };
      }
      if (slugRead.fail && args[0] === "repo" && args[1] === "view") {
        return { status: 1, stdout: "", stderr: "not found" };
      }
      return real.runGh(args, cwd, options);
    },
  };
});

async function runQuiet(argv, options) {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const code = await runBatchMain(argv, options);
    return {
      code,
      out: log.mock.calls.map((call) => call.join(" ")).join("\n"),
      err: error.mock.calls,
    };
  } finally {
    log.mockRestore();
    error.mockRestore();
    setLogsToStderr(false);
  }
}

// Usefulness: a refused start exits 2 before any state write or child.
test("a refused start exits 2", async () => {
  const { code, out } = await runQuiet(["start", "--issue", "1"]);
  expect(code).toBe(2);
  expect(out).toBe("");
});

// Usefulness: the batch start command refuses --worker-no-shell for codex and agy before
// any repo read, batch store, or child. The parser refusal already held; this test covers the
// command entry and the absent batch store, which the parser unit test does not (ADR 0247).
test("a start with an unproven --worker-no-shell worker CLI writes no state", async () => {
  const runsRoot = await mkdtemp(join(tmpdir(), "batch-no-shell-refusal-"));
  const previous = process.env.AGENT_LOOP_RUNS_ROOT;
  process.env.AGENT_LOOP_RUNS_ROOT = runsRoot;
  try {
    for (const cli of ["codex", "agy", "muse"]) {
      const { code, out, err } = await runQuiet([
        "start",
        "--repo",
        join(runsRoot, "repo"),
        "--issue",
        "1",
        "--orchestrator",
        "codex",
        "--worker",
        cli,
        "--reviewer",
        "agy",
        "--loops",
        "1",
        "--max-steps",
        "1",
        "--worker-no-shell",
      ]);
      expect(code).toBe(2);
      expect(out).toBe("");
      expect(err.flat().join("\n")).toContain(
        `--worker-no-shell is not supported for --worker ${cli}`,
      );
    }
    await expect(stat(join(runsRoot, "batches"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    if (previous === undefined) delete process.env.AGENT_LOOP_RUNS_ROOT;
    else process.env.AGENT_LOOP_RUNS_ROOT = previous;
    await removePath(runsRoot);
  }
});

// Usefulness: the batch start command refuses --worker-no-browser for codex and agy
// before any repo read, batch store, or child, covering the command entry and the absent store
// (ADR 0244 decision 5, ADR 0249).
test("a start with an unproven --worker-no-browser worker CLI writes no state", async () => {
  const runsRoot = await mkdtemp(join(tmpdir(), "batch-no-browser-refusal-"));
  const previous = process.env.AGENT_LOOP_RUNS_ROOT;
  process.env.AGENT_LOOP_RUNS_ROOT = runsRoot;
  try {
    for (const cli of ["codex", "agy", "muse"]) {
      const { code, out, err } = await runQuiet([
        "start",
        "--repo",
        join(runsRoot, "repo"),
        "--issue",
        "1",
        "--orchestrator",
        "codex",
        "--worker",
        cli,
        "--reviewer",
        "agy",
        "--loops",
        "1",
        "--max-steps",
        "1",
        "--worker-no-browser",
      ]);
      expect(code).toBe(2);
      expect(out).toBe("");
      expect(err.flat().join("\n")).toContain(
        `--worker-no-browser is not supported for --worker ${cli}`,
      );
    }
    await expect(stat(join(runsRoot, "batches"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    if (previous === undefined) delete process.env.AGENT_LOOP_RUNS_ROOT;
    else process.env.AGENT_LOOP_RUNS_ROOT = previous;
    await removePath(runsRoot);
  }
});

// Usefulness: batch start refuses --isolate-roles for an unverified named role CLI before any state.
test("a start with an unverified --isolate-roles role CLI writes no state", async () => {
  const runsRoot = await mkdtemp(join(tmpdir(), "batch-isolate-refusal-"));
  const previous = process.env.AGENT_LOOP_RUNS_ROOT;
  process.env.AGENT_LOOP_RUNS_ROOT = runsRoot;
  try {
    // Usefulness: verifies batch start refuses a named orchestrator on muse before any state write.
    for (const cli of ["codex", "muse"]) {
      const { code, out, err } = await runQuiet([
        "start",
        "--repo",
        join(runsRoot, "repo"),
        "--issue",
        "1",
        "--orchestrator",
        cli,
        "--worker",
        "claude",
        "--reviewer",
        "claude",
        "--loops",
        "1",
        "--max-steps",
        "1",
        "--isolate-roles",
        "orchestrator",
      ]);
      expect(code).toBe(2);
      expect(out).toBe("");
      const text = err.flat().join("\n");
      expect(text).toContain("orchestrator");
      expect(text).toContain(cli);
      await expect(stat(join(runsRoot, "batches"))).rejects.toMatchObject({ code: "ENOENT" });
    }
  } finally {
    if (previous === undefined) delete process.env.AGENT_LOOP_RUNS_ROOT;
    else process.env.AGENT_LOOP_RUNS_ROOT = previous;
    await removePath(runsRoot);
  }
});

// Usefulness: batch start refuses a named reviewer fallback with no verified isolation form.
test("a start with an unverified isolated fallback reviewer writes no state", async () => {
  const runsRoot = await mkdtemp(join(tmpdir(), "batch-isolate-fallback-refusal-"));
  const previous = process.env.AGENT_LOOP_RUNS_ROOT;
  process.env.AGENT_LOOP_RUNS_ROOT = runsRoot;
  try {
    // Usefulness: verifies batch start refuses a muse fallback reviewer for a named reviewer.
    for (const cli of ["agy", "muse"]) {
      const { code, out, err } = await runQuiet([
        "start",
        "--repo",
        join(runsRoot, "repo"),
        "--issue",
        "1",
        "--orchestrator",
        "claude",
        "--worker",
        "claude",
        "--reviewer",
        "claude",
        "--fallback-reviewer",
        cli,
        "--loops",
        "1",
        "--max-steps",
        "1",
        "--isolate-roles",
        "reviewer",
      ]);
      expect(code).toBe(2);
      expect(out).toBe("");
      const text = err.flat().join("\n");
      expect(text).toContain("fallback reviewer");
      expect(text).toContain(cli);
      await expect(stat(join(runsRoot, "batches"))).rejects.toMatchObject({ code: "ENOENT" });
    }
  } finally {
    if (previous === undefined) delete process.env.AGENT_LOOP_RUNS_ROOT;
    else process.env.AGENT_LOOP_RUNS_ROOT = previous;
    await removePath(runsRoot);
  }
});

// Usefulness: verifies a resume whose preparation fails refuses before the sleep helper and any
// child, so a saved batch with a missing repository starts no process and writes no launch state
// (ADR 0247).
test("a resume with a failed preparation starts no sleep helper", async () => {
  const { id } = await makeBatchStore();
  const previous = process.env.AGENT_LOOP_RUNS_ROOT;
  process.env.AGENT_LOOP_RUNS_ROOT = removeRunsRoot;
  sleepHelpers.calls = 0;
  try {
    const { code, err } = await runQuiet(["resume", "--batch", id], { holdSleep: true });
    expect(code).toBe(2);
    expect(err.flat().join("\n")).toContain("--repo is not a Git work tree");
    expect(sleepHelpers.calls).toBe(0);
    expect((await readManifest(removeRunsRoot, id)).status).toBe("completed");
  } finally {
    if (previous === undefined) delete process.env.AGENT_LOOP_RUNS_ROOT;
    else process.env.AGENT_LOOP_RUNS_ROOT = previous;
  }
});

// Usefulness: verifies a resume refuses each malformed stored isolation list before any sleep helper or child.
test("a resume with a malformed isolateRoles setting names the field", async () => {
  const previous = process.env.AGENT_LOOP_RUNS_ROOT;
  process.env.AGENT_LOOP_RUNS_ROOT = removeRunsRoot;
  sleepHelpers.calls = 0;
  try {
    for (const bad of [
      "worker",
      null,
      [],
      ["bogus"],
      ["worker", "worker"],
      ["reviewer", "worker"],
      [1],
      { role: "worker" },
    ]) {
      const { id } = await makeBatchStore({
        manifest: { settings: { loops: 1, maxSteps: 2, isolateRoles: bad } },
      });
      const { code, err } = await runQuiet(["resume", "--batch", id], { holdSleep: true });
      expect(code).toBe(1);
      expect(err.flat().join("\n")).toContain("isolateRoles");
      expect(sleepHelpers.calls).toBe(0);
      expect((await readManifest(removeRunsRoot, id)).settings.isolateRoles).toEqual(bad);
    }
  } finally {
    if (previous === undefined) delete process.env.AGENT_LOOP_RUNS_ROOT;
    else process.env.AGENT_LOOP_RUNS_ROOT = previous;
  }
});

// Usefulness: both fallback reviewer refusals exit 2 before any state write, so no batch store is
// created. Not redundant: no other test drives the fallback refusal through the command.
test("a refused fallback reviewer exits 2 and writes no state", async () => {
  const runsRoot = await mkdtemp(join(tmpdir(), "batch-fallback-refusal-"));
  const previous = process.env.AGENT_LOOP_RUNS_ROOT;
  process.env.AGENT_LOOP_RUNS_ROOT = runsRoot;
  const base = [
    "start",
    "--repo",
    "REPO",
    "--issue",
    "1",
    "--orchestrator",
    "codex",
    "--worker",
    "claude",
    "--reviewer",
    "agy",
    "--loops",
    "1",
    "--max-steps",
    "1",
  ];
  try {
    const orphan = await runQuiet([...base, "--fallback-reviewer-model", "claude-sonnet-5-5"]);
    expect(orphan.code).toBe(2);
    expect(orphan.out).toBe("");
    expect(orphan.err.flat().join("\n")).toContain(
      "--fallback-reviewer-model requires --fallback-reviewer.",
    );
    const same = await runQuiet([...base, "--fallback-reviewer", "agy"]);
    expect(same.code).toBe(2);
    expect(same.out).toBe("");
    expect(same.err.flat().join("\n")).toContain(
      "The fallback reviewer CLI and model must differ from the reviewer.",
    );
    const codexBase = base.map((value) => (value === "agy" ? "codex" : value));
    const sandbox = await runQuiet([
      ...codexBase,
      "--reviewer-sandbox",
      "read-only",
      "--fallback-reviewer",
      "claude",
    ]);
    expect(sandbox.code).toBe(2);
    expect(sandbox.out).toBe("");
    expect(sandbox.err.flat().join("\n")).toContain("--reviewer-sandbox");
    await expect(stat(join(runsRoot, "batches"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    if (previous === undefined) delete process.env.AGENT_LOOP_RUNS_ROOT;
    else process.env.AGENT_LOOP_RUNS_ROOT = previous;
    await removePath(runsRoot);
  }
});

// Usefulness: a refused fallback worker model exits 2 before any state write, so no batch store is
// created.
test("a refused fallback worker model exits 2 and writes no state", async () => {
  const runsRoot = await mkdtemp(join(tmpdir(), "batch-fallback-worker-refusal-"));
  const previous = process.env.AGENT_LOOP_RUNS_ROOT;
  process.env.AGENT_LOOP_RUNS_ROOT = runsRoot;
  const base = [
    "start",
    "--repo",
    "REPO",
    "--issue",
    "1",
    "--orchestrator",
    "codex",
    "--worker",
    "claude",
    "--reviewer",
    "agy",
    "--loops",
    "1",
    "--max-steps",
    "1",
  ];
  try {
    const unsupported = await runQuiet([...base, "--fallback-worker-model", "sonnet"]);
    expect(unsupported.code).toBe(2);
    expect(unsupported.out).toBe("");
    expect(unsupported.err.flat().join("\n")).toContain(
      "--fallback-worker-model is not supported for --worker claude",
    );
    const opencode = base.map((value) => (value === "claude" ? "opencode" : value));
    const same = await runQuiet([
      ...opencode,
      "--worker-model",
      "p/m1",
      "--fallback-worker-model",
      "p/m1",
    ]);
    expect(same.code).toBe(2);
    expect(same.out).toBe("");
    expect(same.err.flat().join("\n")).toContain(
      "The fallback worker model must differ from the worker model.",
    );
    await expect(stat(join(runsRoot, "batches"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    if (previous === undefined) delete process.env.AGENT_LOOP_RUNS_ROOT;
    else process.env.AGENT_LOOP_RUNS_ROOT = previous;
    await removePath(runsRoot);
  }
});

// Usefulness: a missing flag value keeps usage and exit 2 for batch and audit starts.
test("a missing flag value exits 2 for batch and audit starts", async () => {
  const batch = await runQuiet(["start", "--repo"]);
  expect(batch.code).toBe(2);
  expect(batch.err.flat().join("\n")).toContain("Missing value for --repo.");
  const audit = await runQuiet(["audit", "start", "--repo"]);
  expect(audit.code).toBe(2);
  expect(audit.err.flat().join("\n")).toContain("Missing value for --repo.");
});

// Usefulness: a status read of an unknown batch is a usage refusal, not a crash.
test("status of an unknown batch exits 2", async () => {
  const { code } = await runQuiet(["status", "--batch", "no-such-batch"]);
  expect(code).toBe(2);
});

async function runWithRoot(runsRoot, argv) {
  const previous = process.env.AGENT_LOOP_RUNS_ROOT;
  process.env.AGENT_LOOP_RUNS_ROOT = runsRoot;
  try {
    return await runQuiet(argv);
  } finally {
    if (previous === undefined) delete process.env.AGENT_LOOP_RUNS_ROOT;
    else process.env.AGENT_LOOP_RUNS_ROOT = previous;
  }
}

async function writeStatusStore(runsRoot, { manifest, loops = [], files = {} }) {
  const paths = batchPaths(runsRoot);
  const dir = paths.batchDir(manifest.id);
  await mkdir(join(dir, "loops"), { recursive: true });
  await writeFile(join(dir, "batch.json"), `${JSON.stringify(manifest)}\n`);
  for (const loop of loops) {
    const key = loop.issue ?? loop.key;
    await writeFile(paths.loop(manifest.id, key), `${JSON.stringify(loop)}\n`);
  }
  for (const [relative, text] of Object.entries(files)) {
    const file = join(dir, relative);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, text);
  }
  return dir;
}

function statusManifest(id, overrides = {}) {
  return {
    id,
    repo: "C:/repo",
    repoKey: `key-${id}`,
    createdAt: "2026-01-01T00:00:00.000Z",
    base: "main",
    workTreeRoot: "C:/root",
    issues: [1],
    items: [{ key: 1, kind: "issue", number: 1, mode: "work-first" }],
    skipped: [],
    status: "completed",
    settings: { loops: 1, maxSteps: 1 },
    ...overrides,
  };
}

function statusLoop(issue, overrides = {}) {
  return {
    issue,
    key: issue,
    kind: "issue",
    number: issue,
    mode: "work-first",
    status: "succeeded",
    skipReason: null,
    reason: null,
    attempts: 1,
    branch: `batch/b/${issue}`,
    workTree: null,
    transcript: null,
    log: null,
    pid: null,
    startTime: null,
    stepsUsed: 1,
    remainingSteps: 0,
    pr: null,
    prUndeclared: null,
    cleanup: null,
    decision: null,
    blockingIssues: [],
    report: null,
    ...overrides,
  };
}

const MISSING_REPORT = {
  state: "missing",
  summary: null,
  error: null,
  failedTurnTest: null,
  warnings: null,
  warningsOverflow: null,
  transcriptRead: { ok: false, reason: "the checkpoint holds no report" },
};

function withoutTaskText(entry) {
  const next = { ...entry };
  delete next.task;
  delete next.taskText;
  delete next.taskOverride;
  delete next.text;
  return next;
}

function expectedLoopView(loop, partialReasons = []) {
  return {
    issue: loop.issue,
    ...(loop.kind !== undefined && loop.kind !== "issue"
      ? { kind: loop.kind, mode: loop.mode, number: loop.number ?? null }
      : {}),
    status: loop.status,
    skipReason: loop.skipReason,
    reason: loop.reason,
    workTree: loop.workTree?.path ?? null,
    branch: loop.branch,
    task: loop.task ?? null,
    taskText: loop.taskText ?? null,
    taskSource: loop.taskSource ?? null,
    adrNumber: loop.adrNumber ?? null,
    ...(loop.claimState == null ? {} : { claimState: loop.claimState }),
    pr: loop.pr,
    prUndeclared: loop.prUndeclared ?? null,
    attempts: loop.attempts,
    stepsUsed: loop.stepsUsed,
    remainingSteps: loop.remainingSteps,
    log: loop.log,
    transcript: loop.transcript,
    cleanup: loop.cleanup,
    decision: null,
    blockingIssues: loop.blockingIssues ?? [],
    report: loop.report ?? MISSING_REPORT,
    ...(partialReasons.length === 0 ? {} : { partial: true, partialReasons }),
    requiredMerges: [],
    nextAction: null,
  };
}

function richStatusFixture() {
  const marker = `UNIQUE_TASK_MARKER_${"x".repeat(120)}`;
  const source = { kind: "inline", time: "2026-01-01T00:00:00.000Z" };
  const paths = (prefix) => Array.from({ length: 21 }, (_, index) => `${prefix}${index}.mjs`);
  const skipped = [
    {
      issue: 3,
      key: 3,
      kind: "issue",
      number: 3,
      mode: "work-first",
      status: "skipped",
      task: `${marker}-skipped-one`,
      taskText: `${marker}-skipped-one-text`,
      taskOverride: `${marker}-skipped-one-override`,
      text: `${marker}-skipped-one-free`,
      taskSource: source,
    },
    {
      issue: 4,
      key: 4,
      kind: "issue",
      number: 4,
      mode: "work-first",
      status: "skipped",
      task: `${marker}-skipped-two`,
      taskText: `${marker}-skipped-two-text`,
      taskOverride: `${marker}-skipped-two-override`,
      text: `${marker}-skipped-two-free`,
      taskSource: { kind: "file", name: "second.md" },
    },
  ];
  const manifest = statusManifest("b-rich", {
    issues: [1, 2],
    items: [
      { key: 1, kind: "issue", number: 1, mode: "work-first", task: `${marker}-item-one` },
      { key: 2, kind: "issue", number: 2, mode: "work-first", task: `${marker}-item-two` },
    ],
    skipped,
    overlapGroups: [
      { pulls: [11, 12], paths: paths("overlap-a-") },
      { pulls: [13, 14], paths: paths("overlap-b-") },
    ],
    overlapIncomplete: [15],
    trialMergeGroups: [
      {
        pulls: [11, 12],
        paths: paths("trial-a-"),
        trialMerge: {
          merges: [
            { pr: 11, head: "h1", conflicts: paths("conflict-a1-") },
            { pr: 12, head: "h2", conflicts: paths("conflict-a2-") },
          ],
          tests: "failed",
        },
      },
      {
        pulls: [13, 14],
        paths: paths("trial-b-"),
        allPulls: true,
        cleanupError: "leftover work tree",
        trialMerge: {
          merges: [
            { pr: 13, head: "h3", conflicts: paths("conflict-b1-") },
            { pr: 14, head: "h4", conflicts: paths("conflict-b2-") },
          ],
          tests: "passed",
        },
      },
    ],
    settings: { loops: 2, maxSteps: 1, taskTemplate: `Template ${marker} {issue}` },
  });
  const loops = [
    {
      ...statusLoop(1),
      claimState: "kept",
      task: `${marker}-loop-one`,
      taskText: `${marker}-set-one`,
      taskOverride: `${marker}-override-one`,
      text: `${marker}-free-one`,
      taskSource: source,
      transcript: "transcript-1.json",
    },
    {
      ...statusLoop(2),
      task: `${marker}-loop-two`,
      taskText: `${marker}-set-two`,
      taskOverride: `${marker}-override-two`,
      text: `${marker}-free-two`,
      taskSource: { kind: "file", name: "task-two.md" },
      transcript: "transcript-2.json",
    },
  ];
  const partialReasons = ["no-pull-request"];
  const expectedLoops = loops.map((loop) => expectedLoopView(loop, partialReasons));
  const expectedFull = {
    ...manifest,
    completion: { status: manifest.status, complete: false },
    loops: expectedLoops,
  };
  const expectedCompact = {
    ...manifest,
    settings: { loops: manifest.settings.loops, maxSteps: manifest.settings.maxSteps },
    skipped: manifest.skipped.map(withoutTaskText),
    overlapGroups: manifest.overlapGroups.map((group) => ({
      ...group,
      paths: group.paths.slice(0, 20),
      pathsTotal: group.paths.length,
    })),
    trialMergeGroups: manifest.trialMergeGroups.map((group) => ({
      ...group,
      paths: group.paths.slice(0, 20),
      pathsTotal: group.paths.length,
      trialMerge: {
        ...group.trialMerge,
        merges: group.trialMerge.merges.map((merge) => ({
          ...merge,
          conflicts: merge.conflicts.slice(0, 20),
          conflictsTotal: merge.conflicts.length,
        })),
      },
    })),
    completion: { status: manifest.status, complete: false },
    loops: expectedLoops.map(withoutTaskText),
  };
  delete expectedCompact.items;
  return { manifest, loops, marker, expectedFull, expectedCompact };
}

// Usefulness: compact --batch output omits every long task marker and keeps taskSource (issue 2725).
test("compact --batch output omits long task text and keeps taskSource", async () => {
  const runsRoot = await mkdtemp(join(tmpdir(), "batch-status-compact-"));
  const fixture = richStatusFixture();
  await writeStatusStore(runsRoot, fixture);
  try {
    const compact = await runWithRoot(runsRoot, ["status", "--batch", fixture.manifest.id]);
    expect(compact.code).toBe(0);
    expect(compact.out).not.toContain(fixture.marker);
    expect(compact.out).not.toContain("\n");
    expect(JSON.parse(compact.out)).toEqual(fixture.expectedCompact);
  } finally {
    await removePath(runsRoot);
  }
});

// Usefulness: --full prints the full indented JSON with items, task text, and whole path lists (issue 2725).
test("--full prints the full indented JSON with items, task text, and whole path lists", async () => {
  const runsRoot = await mkdtemp(join(tmpdir(), "batch-status-full-"));
  const fixture = richStatusFixture();
  const olderManifest = statusManifest("b-older", {
    createdAt: "2025-12-31T00:00:00.000Z",
    issues: [9],
    items: [{ key: 9, kind: "issue", number: 9, mode: "work-first" }],
    status: "failed",
  });
  const olderLoops = [statusLoop(9, { status: "failed" })];
  await writeStatusStore(runsRoot, fixture);
  await writeStatusStore(runsRoot, { manifest: olderManifest, loops: olderLoops });
  const expectedBatchText = JSON.stringify(fixture.expectedFull, null, 2);
  const expectedListText = JSON.stringify([fixture.manifest, olderManifest], null, 2);
  try {
    const fullBatch = await runWithRoot(runsRoot, [
      "status",
      "--batch",
      fixture.manifest.id,
      "--full",
    ]);
    expect(fullBatch.code).toBe(0);
    expect(fullBatch.out).toBe(expectedBatchText);
    const fullBeforeBatch = await runWithRoot(runsRoot, [
      "status",
      "--full",
      "--batch",
      fixture.manifest.id,
    ]);
    expect(fullBeforeBatch.code).toBe(0);
    expect(fullBeforeBatch.out).toBe(expectedBatchText);
    const fullList = await runWithRoot(runsRoot, ["status", "--full"]);
    expect(fullList.code).toBe(0);
    expect(fullList.out).toBe(expectedListText);
  } finally {
    await removePath(runsRoot);
  }
});

// Usefulness: the no-id form has the same byte length for short and very long task and report text (issue 2725).
test("no-id status has the same bytes for a short and a very long task and report", async () => {
  const marker = `HUGE_REPORT_MARKER_${"y".repeat(20000)}`;
  const shortRoot = await mkdtemp(join(tmpdir(), "batch-status-short-"));
  const longRoot = await mkdtemp(join(tmpdir(), "batch-status-long-"));
  const manifest = statusManifest("b-length", {
    createdAt: "2026-01-02T00:00:00.000Z",
    settings: { loops: 1, maxSteps: 1, taskTemplate: "Work {issue}" },
  });
  const olderManifest = statusManifest("b-length-older", {
    createdAt: "2026-01-01T00:00:00.000Z",
    status: "failed",
    issues: [2],
    items: [{ key: 2, kind: "issue", number: 2, mode: "work-first" }],
  });
  const olderLoop = statusLoop(2, { status: "failed" });
  const shortLoop = statusLoop(1, {
    task: "short task",
    taskText: "short task",
    text: "short task",
    report: {
      state: "read",
      summary: { deferred: "", notDone: "", open: "", notes: "short" },
      error: null,
      warnings: [],
      warningsOverflow: 0,
    },
  });
  const longLoop = statusLoop(1, {
    task: `${marker}-task`,
    taskText: `${marker}-taskText`,
    text: `${marker}-text`,
    report: {
      state: "read",
      summary: { deferred: marker, notDone: "", open: "", notes: marker },
      error: null,
      warnings: [],
      warningsOverflow: 0,
    },
  });
  await writeStatusStore(shortRoot, { manifest, loops: [shortLoop] });
  await writeStatusStore(shortRoot, { manifest: olderManifest, loops: [olderLoop] });
  await writeStatusStore(longRoot, {
    manifest: {
      ...manifest,
      settings: { loops: 1, maxSteps: 1, taskTemplate: `${marker} {issue}` },
      items: [{ key: 1, kind: "issue", number: 1, task: `${marker}-item` }],
    },
    loops: [longLoop],
  });
  await writeStatusStore(longRoot, { manifest: olderManifest, loops: [olderLoop] });
  try {
    const short = await runWithRoot(shortRoot, ["status"]);
    const long = await runWithRoot(longRoot, ["status"]);
    expect(short.code).toBe(0);
    expect(long.code).toBe(0);
    expect(Buffer.byteLength(long.out)).toBe(Buffer.byteLength(short.out));
    expect(long.out).toBe(short.out);
    expect(long.out).not.toContain(marker);
    expect(JSON.parse(long.out)).toHaveLength(2);
  } finally {
    await removePath(shortRoot);
    await removePath(longRoot);
  }
});

// Usefulness: a corrupt checkpoint keeps its entry with an error and does not hide a healthy batch (issue 2725).
test("no-id status keeps a batch with a corrupt checkpoint beside a healthy batch", async () => {
  const runsRoot = await mkdtemp(join(tmpdir(), "batch-status-corrupt-"));
  const healthyManifest = statusManifest("b-healthy", {
    createdAt: "2026-01-01T00:00:00.000Z",
    issues: [10, 11, 13],
    items: [
      { key: 10, kind: "issue", number: 10 },
      { key: 11, kind: "issue", number: 11 },
      { key: 12, kind: "issue", number: 12 },
      { key: 13, kind: "issue", number: 13 },
    ],
    skipped: [
      {
        issue: 12,
        key: 12,
        kind: "issue",
        number: 12,
        status: "skipped",
        skipReason: "closed",
      },
    ],
    status: "running",
  });
  const badManifest = statusManifest("b-corrupt", {
    createdAt: "2026-01-02T00:00:00.000Z",
    issues: [20],
    items: [{ key: 20, kind: "issue", number: 20 }],
    status: "completed",
  });
  const oldManifest = statusManifest("b-old", {
    createdAt: "2025-12-31T00:00:00.000Z",
    issues: [21, 22],
    items: [
      { key: 21, kind: "issue", number: 21 },
      { key: 22, kind: "issue", number: 22 },
    ],
    status: "failed",
  });
  await writeStatusStore(runsRoot, {
    manifest: healthyManifest,
    loops: [statusLoop(10, { status: "running", pid: await deadPid(), pr: 11 })],
  });
  await writeStatusStore(runsRoot, {
    manifest: badManifest,
    files: { "loops/issue-20.json": "{not-json\n" },
  });
  await writeStatusStore(runsRoot, {
    manifest: oldManifest,
    loops: [statusLoop(21)],
  });
  const previous = process.env.AGENT_LOOP_RUNS_ROOT;
  process.env.AGENT_LOOP_RUNS_ROOT = runsRoot;
  ghApi.calls.length = 0;
  ghApi.fail = true;
  try {
    const result = await runQuiet(["status"]);
    expect(result.code).toBe(0);
    expect(ghApi.calls).toEqual([]);
    expect(result.out).not.toContain("\n");
    expect(JSON.parse(result.out)).toEqual([
      {
        id: "b-corrupt",
        status: "completed",
        createdAt: "2026-01-02T00:00:00.000Z",
        loops: {},
        error: expect.stringContaining("not valid JSON"),
      },
      {
        id: "b-healthy",
        status: "running",
        createdAt: "2026-01-01T00:00:00.000Z",
        loops: { stale: 1, queued: 2, skipped: 1 },
      },
      {
        id: "b-old",
        status: "failed",
        createdAt: "2025-12-31T00:00:00.000Z",
        loops: { succeeded: 1, queued: 1 },
      },
    ]);
  } finally {
    ghApi.fail = false;
    if (previous === undefined) delete process.env.AGENT_LOOP_RUNS_ROOT;
    else process.env.AGENT_LOOP_RUNS_ROOT = previous;
    await removePath(runsRoot);
  }
});

// Usefulness: printed start and resume summaries omit task text and keep other fields and path lists (issue 2725).
test("printed start and resume summaries omit task text", async () => {
  const runsRoot = await mkdtemp(join(tmpdir(), "batch-summary-compact-"));
  const marker = `SUMMARY_TASK_MARKER_${"z".repeat(80)}`;
  const source = { kind: "inline", time: "2026-01-01T00:00:00.000Z" };
  const loopStatuses = [
    "queued",
    "running",
    "waiting",
    "succeeded",
    "skipped",
    "failed",
    "stopped",
    "needs-owner",
    "interrupted",
  ];
  const summaryTemplate = {
    batchId: "b-summary",
    status: "completed",
    overlapGroups: [
      {
        pulls: [1, 2],
        paths: Array.from({ length: 21 }, (_, index) => `p${index}.mjs`),
      },
    ],
    trialMergeGroups: [
      {
        pulls: [1, 2],
        paths: Array.from({ length: 21 }, (_, index) => `t${index}.mjs`),
        trialMerge: {
          merges: [
            {
              pr: 1,
              head: "h1",
              conflicts: Array.from({ length: 21 }, (_, index) => `c${index}.mjs`),
            },
          ],
          tests: "failed",
        },
      },
    ],
    loops: loopStatuses.map((loopStatus, index) => ({
      ...statusLoop(index + 1),
      status: loopStatus,
      task: `${marker}-task-${loopStatus}`,
      taskText: `${marker}-taskText-${loopStatus}`,
      taskOverride: `${marker}-taskOverride-${loopStatus}`,
      text: `${marker}-text-${loopStatus}`,
      taskSource: source,
    })),
  };
  const statuses = ["running", "completed", "failed", "waiting", "paused", "interrupted"];
  const exitCodes = [0, 1, 130];
  const commands = ["start", "resume"];
  const cases = statuses.flatMap((status) =>
    exitCodes.flatMap((exitCode) => commands.map((command) => ({ status, exitCode, command }))),
  );
  const resumeManifest = statusManifest("b-resume", {
    issues: [1, 2, 3],
    items: [1, 2, 3].map((issue) => ({
      key: issue,
      kind: "issue",
      number: issue,
      mode: "work-first",
    })),
    settings: {
      loops: 2,
      maxSteps: 1,
      taskTemplate: "Work {issue}",
      roles: {
        orchestrator: { kind: "codex", model: null, effort: null },
        worker: { kind: "claude", model: null, effort: null },
        reviewer: { kind: "agy", model: null, effort: null },
      },
    },
  });
  const startArgs = [
    "start",
    "--repo",
    "C:/repo",
    "--base",
    "main",
    "--issue",
    "1",
    "--issue",
    "2",
    "--issue",
    "3",
    "--orchestrator",
    "codex",
    "--worker",
    "claude",
    "--reviewer",
    "agy",
    "--loops",
    "2",
    "--max-steps",
    "1",
  ];
  argsFakes.prepareBatch = async () => ({});
  argsFakes.refuseRootInGitWorkTree = async () => {};
  try {
    await writeStatusStore(runsRoot, {
      manifest: resumeManifest,
      loops: [statusLoop(1), statusLoop(2), statusLoop(3)],
    });
    for (const entry of cases) {
      const summary = JSON.parse(JSON.stringify({ ...summaryTemplate, status: entry.status }));
      const expectedSummary = {
        ...summary,
        loops: summary.loops.map(withoutTaskText),
      };
      batchRun.fake = async () => ({ exitCode: entry.exitCode, summary });
      const result =
        entry.command === "start"
          ? await runWithRoot(runsRoot, startArgs)
          : await runWithRoot(runsRoot, ["resume", "--batch", "b-resume"]);
      const label = `${entry.command} status=${entry.status} exitCode=${entry.exitCode}`;
      expect(result.code, label).toBe(entry.exitCode);
      expect(result.out, label).not.toContain(marker);
      expect(result.out, label).toContain('\n  "batchId"');
      expect(JSON.parse(result.out), label).toEqual(expectedSummary);
    }
  } finally {
    batchRun.fake = null;
    argsFakes.prepareBatch = null;
    argsFakes.refuseRootInGitWorkTree = null;
    await removePath(runsRoot);
  }
});

// Usefulness: resume, remove, batch audit, and --full=value refuse --full as an unknown argument (issue 2725).
test("only batch status accepts --full and it takes no value", async () => {
  for (const argv of [
    ["resume", "--batch", "known", "--full"],
    ["remove", "--batch", "known", "--full"],
    ["status", "--full=1"],
    ["status", "--batch", "known", "--full=1"],
    ["audit", "status", "--full"],
    ["audit", "status", "--audit", "known", "--full"],
  ]) {
    const { code, out, err } = await runQuiet(argv);
    expect(code).toBe(2);
    expect(out).toBe("");
    expect(err.flat().join("\n")).toContain("Unknown argument: --full");
  }
});

// Usefulness: a failed {repoSlug} read is a refusal before any state write, so start exits 2 as
// the batch help and reference page state.
test("a failed {repoSlug} read on start exits 2", async () => {
  const repo = await createTempRepo();
  try {
    await execa("git", ["remote", "add", "origin", "https://github.com/owner/name.git"], {
      cwd: repo,
    });
    await execa("git", ["update-ref", "refs/remotes/origin/main", "HEAD"], { cwd: repo });
    await execa("git", ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"], {
      cwd: repo,
    });
    slugRead.fail = true;
    const { code, out, err } = await runQuiet([
      "start",
      "--repo",
      repo,
      "--issue",
      "1",
      "--orchestrator",
      "codex",
      "--worker",
      "claude",
      "--reviewer",
      "agy",
      "--loops",
      "1",
      "--max-steps",
      "1",
      "--task-template",
      "Work {issue} of {repoSlug}",
    ]);
    expect(code).toBe(2);
    expect(out).toBe("");
    expect(err.flat().join("\n")).toContain("The GitHub repository name read failed");
  } finally {
    slugRead.fail = false;
    await removePath(repo);
  }
});

// Usefulness: a failed ADR tree read is a refusal before any state write, so start exits 2 and
// names the read. Not redundant: no other case reads a reservation from a remote branch.
test("a failed ADR tree read on start exits 2 before any state write", async () => {
  const repo = await createTempRepo();
  const remote = `${repo}-remote`;
  const runsRoot = await mkdtemp(join(tmpdir(), "batch-adr-read-"));
  const previous = process.env.AGENT_LOOP_RUNS_ROOT;
  const base = (await git(["rev-parse", "--abbrev-ref", "HEAD"], repo)).stdout;
  try {
    await mkdir(join(repo, "adr"), { recursive: true });
    await writeFile(join(repo, "adr", "0001-first.md"), "# 0001\n");
    await execa("git", ["add", "adr"], { cwd: repo });
    await execa("git", ["commit", "-m", "add an ADR"], { cwd: repo });
    await execa("git", ["init", "--bare", remote]);
    await execa("git", ["remote", "add", "origin", remote], { cwd: repo });
    await execa("git", ["push", "-u", "origin", base], { cwd: repo });
    await execa("git", ["update-ref", `refs/remotes/origin/${base}`, "HEAD"], { cwd: repo });
    await execa(
      "git",
      ["symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${base}`],
      { cwd: repo },
    );
    // A valid object that is not a tree makes the tree read fail while the fetch succeeds.
    const blob = (await execa("git", ["rev-parse", "HEAD:adr/0001-first.md"], { cwd: repo }))
      .stdout;
    await execa("git", ["update-ref", "refs/remotes/origin/broken", blob], { cwd: repo });
    process.env.AGENT_LOOP_RUNS_ROOT = runsRoot;
    const { code, out, err } = await runQuiet([
      "start",
      "--repo",
      repo,
      "--issue",
      "1",
      "--orchestrator",
      "codex",
      "--worker",
      "claude",
      "--reviewer",
      "agy",
      "--loops",
      "1",
      "--max-steps",
      "1",
    ]);
    expect(code).toBe(2);
    expect(out).toBe("");
    const message = err.flat().join("\n");
    expect(message).toContain("The ADR tree read of refs/remotes/origin/broken failed");
    expect(message).not.toContain(repo);
    await expect(stat(join(runsRoot, "batches"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    if (previous === undefined) delete process.env.AGENT_LOOP_RUNS_ROOT;
    else process.env.AGENT_LOOP_RUNS_ROOT = previous;
    await removePath(remote);
    await removePath(repo);
    await removePath(runsRoot);
  }
});

// Usefulness: a failed ADR fetch is a refusal before any state write, so start exits 2 and names
// the fetch. Not redundant: the tree-read case fetches successfully first.
test("a failed ADR fetch on start exits 2 before any state write", async () => {
  const repo = await createTempRepo();
  const runsRoot = await mkdtemp(join(tmpdir(), "batch-adr-fetch-"));
  const previous = process.env.AGENT_LOOP_RUNS_ROOT;
  const base = (await git(["rev-parse", "--abbrev-ref", "HEAD"], repo)).stdout;
  try {
    await execa("git", ["remote", "add", "origin", join(repo, "missing-remote")], { cwd: repo });
    await execa("git", ["update-ref", `refs/remotes/origin/${base}`, "HEAD"], { cwd: repo });
    await execa(
      "git",
      ["symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${base}`],
      { cwd: repo },
    );
    process.env.AGENT_LOOP_RUNS_ROOT = runsRoot;
    const { code, out, err } = await runQuiet([
      "start",
      "--repo",
      repo,
      "--issue",
      "1",
      "--orchestrator",
      "codex",
      "--worker",
      "claude",
      "--reviewer",
      "agy",
      "--loops",
      "1",
      "--max-steps",
      "1",
    ]);
    expect(code).toBe(2);
    expect(out).toBe("");
    const message = err.flat().join("\n");
    expect(message).toContain("The ADR reservation fetch of origin failed");
    expect(message).not.toContain(repo);
    await expect(stat(join(runsRoot, "batches"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    if (previous === undefined) delete process.env.AGENT_LOOP_RUNS_ROOT;
    else process.env.AGENT_LOOP_RUNS_ROOT = previous;
    await removePath(repo);
    await removePath(runsRoot);
  }
});

// Usefulness: resume requires the batch id.
test("resume without --batch exits 2", async () => {
  const { code } = await runQuiet(["resume"]);
  expect(code).toBe(2);
});

// Usefulness: an unknown batch command is refused.
test("an unknown batch command exits 2", async () => {
  const { code } = await runQuiet(["wat"]);
  expect(code).toBe(2);
});

// Usefulness: a start help request prints the usage and exits 0, not an unknown argument refusal.
test("batch start and audit start --help print usage and exit 0", async () => {
  for (const argv of [
    ["start", "--help"],
    ["audit", "start", "--help"],
  ]) {
    const { code, out, err } = await runQuiet(argv);
    expect(code).toBe(0);
    expect(out).toContain("agent-loop batch");
    if (argv[0] === "start") {
      expect(out).toContain("--report-format json");
      expect(out).toContain("default json");
    }
    expect(err).toEqual([]);
  }
});

// Usefulness: --help as a value of a value flag keeps the missing-value refusal for both start commands.
test("batch start and audit start keep --help as a flag value", async () => {
  const batch = await runQuiet(["start", "--repo", "REPO", "--task-template", "--help"]);
  expect(batch.code).toBe(2);
  expect(batch.err.flat().join("\n")).toContain("Missing value for --task-template.");
  const audit = await runQuiet(["audit", "start", "--focus", "--help"]);
  expect(audit.code).toBe(2);
  expect(audit.err.flat().join("\n")).toContain("Missing value for --focus.");
});

// Usefulness: batch help prints the command surface.
test("batch help prints the commands and exit codes", async () => {
  const { code, out } = await runQuiet(["--help"]);
  expect(code).toBe(0);
  expect(out).toContain("agent-loop batch start");
  expect(out).toContain("--from-audit");
  expect(out).toContain("--reviewer-workspace-write");
  expect(out).toContain("agent-loop batch answer");
  expect(out).toContain("130");
});

// Usefulness: answer requires its three flags and does not reach the store without them.
test("answer without its flags exits 2", async () => {
  expect((await runQuiet(["answer"])).code).toBe(2);
  expect((await runQuiet(["answer", "--batch", "b1"])).code).toBe(2);
  expect((await runQuiet(["answer", "--batch", "b1", "--decision", "d1"])).code).toBe(2);
});

// Usefulness: answering an unknown decision writes nothing and exits nonzero.
test("answer of an unknown decision exits 2", async () => {
  const { code, out } = await runQuiet([
    "answer",
    "--batch",
    "no-such-batch",
    "--decision",
    "no-such-decision",
    "--option",
    "resume",
  ]);
  expect(code).toBe(2);
  expect(out).toBe("");
});

// Usefulness: a damaged item list does not change the refusal or the exit code. Not redundant: only
// this case answers an unknown decision of a batch that exists.
test("answer of an unknown decision with a damaged item list exits 2", async () => {
  const runsRoot = await mkdtemp(join(tmpdir(), "batch-cli-answer-"));
  vi.stubEnv("AGENT_LOOP_RUNS_ROOT", runsRoot);
  try {
    const file = batchPaths(runsRoot).manifest("b1");
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify({ id: "b1", issues: {} }));
    const argv = ["answer", "--batch", "b1", "--decision", "d1", "--option", "resume"];
    const { code, err } = await runQuiet(argv);
    expect(code).toBe(2);
    expect(err.join("\n")).toContain("No decision d1 in batch b1.");
  } finally {
    vi.unstubAllEnvs();
    await removePath(runsRoot);
  }
});

// Usefulness: an audit start with no settings is a usage refusal before any store or child.
test("an audit start with no settings exits 2", async () => {
  const { code, out } = await runQuiet(["audit", "start"]);
  expect(code).toBe(2);
  expect(out).toBe("");
});

// Usefulness: audit status needs a known id to be a usage refusal, not a crash.
test("audit status of an unknown audit exits 2", async () => {
  const { code } = await runQuiet(["audit", "status", "--audit", "no-such-audit"]);
  expect(code).toBe(2);
});

// Usefulness: an audit resume without an id is refused.
test("audit resume without --audit exits 2", async () => {
  const { code } = await runQuiet(["audit", "resume"]);
  expect(code).toBe(2);
});

// Usefulness: the focus belongs to start only, so a resume or approve that carries it is a usage
// refusal before any store read or write (issue #1750).
test("audit resume and approve take no focus flag", async () => {
  for (const command of ["resume", "approve"]) {
    const focus = await runQuiet(["audit", command, "--audit", "known", "--focus", "cleanup"]);
    expect(focus.code).toBe(2);
    expect(focus.out).toBe("");
    const file = await runQuiet(["audit", command, "--audit", "known", "--focus-file", "f.txt"]);
    expect(file.code).toBe(2);
    expect(file.out).toBe("");
  }
});

// Usefulness: an unknown audit command is refused.
test("an unknown audit command exits 2", async () => {
  const { code } = await runQuiet(["audit", "wat"]);
  expect(code).toBe(2);
});

// Usefulness: remove needs one known audit id, so a missing or foreign id is a usage refusal
// rather than a removal of something else (ADR 0118).
test("audit remove requires a known audit id", async () => {
  expect((await runQuiet(["audit", "remove"])).code).toBe(2);
  const unknown = await runQuiet(["audit", "remove", "--audit", "no-such-audit"]);
  expect(unknown.code).toBe(2);
  expect(unknown.err.flat().join("\n")).toContain("No audit no-such-audit");
});

// Usefulness: audit help prints the command surface, the focus flags, and the exit codes.
test("audit help prints the commands and exit codes", async () => {
  const { code, out } = await runQuiet(["audit", "--help"]);
  expect(code).toBe(0);
  expect(out).toContain("agent-loop batch audit start");
  expect(out).toContain("agent-loop batch audit remove");
  expect(out).toContain("--focus");
  expect(out).toContain("--focus-file");
  expect(out).toContain("--reviewer-workspace-write");
  expect(out).toContain("130");
});
// Usefulness: decision 8 keeps checkpoints outside any repository, so a runs root inside the
// target work tree is refused before any state write.
test("a runs root inside the repository is refused before any write", async () => {
  const main = await createTempRepo();
  const remote = `${main}-remote`;
  const base = (await git(["rev-parse", "--abbrev-ref", "HEAD"], main)).stdout;
  const previous = process.env.AGENT_LOOP_RUNS_ROOT;
  try {
    await execa("git", ["init", "--bare", remote]);
    await execa("git", ["remote", "add", "origin", remote], { cwd: main });
    await execa("git", ["push", "-u", "origin", base], { cwd: main });
    await execa("git", ["update-ref", `refs/remotes/origin/${base}`, "HEAD"], { cwd: main });
    await execa(
      "git",
      ["symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${base}`],
      {
        cwd: main,
      },
    );
    process.env.AGENT_LOOP_RUNS_ROOT = join(main, "runs");
    const { code } = await runQuiet([
      "start",
      "--repo",
      main,
      "--issue",
      "1",
      "--orchestrator",
      "codex",
      "--worker",
      "claude",
      "--reviewer",
      "agy",
      "--loops",
      "1",
      "--max-steps",
      "2",
    ]);
    expect(code).toBe(2);
    await expect(
      import("node:fs/promises").then(({ stat }) => stat(join(main, "runs"))),
    ).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    if (previous === undefined) delete process.env.AGENT_LOOP_RUNS_ROOT;
    else process.env.AGENT_LOOP_RUNS_ROOT = previous;
    await removePath(remote);
    await removePath(main);
  }
});

// Usefulness: an unknown single-brace placeholder in --task-template exits 2 through the
// in-process batch CLI and names the doubled-brace escape, before any runs state appears. The
// refusal point is unchanged, and the escape wording is new.
test("an unknown task-template placeholder exits 2 with the escape before any state write", async () => {
  const parent = await mkdtemp(join(tmpdir(), "batch-template-escape-"));
  const previous = process.env.AGENT_LOOP_RUNS_ROOT;
  const runsRoot = join(parent, "runs");
  try {
    process.env.AGENT_LOOP_RUNS_ROOT = runsRoot;
    const { code, err } = await runQuiet([
      "start",
      "--repo",
      parent,
      "--issue",
      "1",
      "--task-template",
      "Do {issue} for {owner}",
      "--orchestrator",
      "codex",
      "--worker",
      "claude",
      "--reviewer",
      "agy",
      "--loops",
      "1",
      "--max-steps",
      "2",
    ]);
    expect(code).toBe(2);
    expect(err.flat().join("\n")).toContain("{{owner}}");
    await expect(stat(runsRoot)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    if (previous === undefined) delete process.env.AGENT_LOOP_RUNS_ROOT;
    else process.env.AGENT_LOOP_RUNS_ROOT = previous;
    await removePath(parent);
  }
});

// Usefulness: an unknown single-brace placeholder in a per-item task exits 2 through the in-process
// batch CLI and names the doubled-brace escape, before any runs state appears.
test("an unknown per-item task placeholder exits 2 with the escape before any state write", async () => {
  const parent = await mkdtemp(join(tmpdir(), "batch-item-escape-"));
  const previous = process.env.AGENT_LOOP_RUNS_ROOT;
  const runsRoot = join(parent, "runs");
  const file = join(parent, "items.json");
  try {
    process.env.AGENT_LOOP_RUNS_ROOT = runsRoot;
    await writeFile(
      file,
      JSON.stringify([{ kind: "issue", number: 1, task: "Do {issue} for {owner}" }]),
    );
    const { code, err } = await runQuiet([
      "start",
      "--repo",
      parent,
      "--items-file",
      file,
      "--orchestrator",
      "codex",
      "--worker",
      "claude",
      "--reviewer",
      "agy",
      "--loops",
      "1",
      "--max-steps",
      "2",
    ]);
    expect(code).toBe(2);
    expect(err.flat().join("\n")).toContain("{{owner}}");
    await expect(stat(runsRoot)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    if (previous === undefined) delete process.env.AGENT_LOOP_RUNS_ROOT;
    else process.env.AGENT_LOOP_RUNS_ROOT = previous;
    await removePath(parent);
  }
});

// Usefulness: a batch started from a paused audit is refused before any batch state write
// (issue #1734).
test("--from-audit of a paused audit exits 2 and writes no batch", async () => {
  const runsRoot = await mkdtemp(join(tmpdir(), "batch-from-audit-"));
  const previous = process.env.AGENT_LOOP_RUNS_ROOT;
  const id = "20260101-000000-abcd1234";
  try {
    process.env.AGENT_LOOP_RUNS_ROOT = runsRoot;
    await writeAudit(runsRoot, { id, repo: runsRoot, status: "paused" });
    const { code } = await runQuiet([
      "start",
      "--repo",
      runsRoot,
      "--from-audit",
      id,
      "--orchestrator",
      "codex",
      "--worker",
      "claude",
      "--reviewer",
      "agy",
      "--loops",
      "1",
      "--max-steps",
      "2",
    ]);
    expect(code).toBe(2);
    expect(await readdir(join(runsRoot, "batches"))).toEqual(["audits"]);
  } finally {
    if (previous === undefined) delete process.env.AGENT_LOOP_RUNS_ROOT;
    else process.env.AGENT_LOOP_RUNS_ROOT = previous;
    await removePath(runsRoot);
  }
});

// Usefulness: `status --help` wins over a later flag with no value, as the other batch help paths do.
test("status --help before a missing flag value prints usage and exits 0", async () => {
  const { code, out } = await runQuiet(["status", "--help", "--batch"]);
  expect(code).toBe(0);
  expect(out).toContain("agent-loop batch status");
});

// ---- batch remove (issue #2180) ----

let removeBase;
let removeRunsRoot;
let removeCounter = 0;
let guardRan = false;
let guardRuns = 0;

beforeAll(async () => {
  removeBase = await mkdtemp(join(tmpdir(), "batch-remove-shared-"));
  removeRunsRoot = join(removeBase, "runs");
  await mkdir(removeRunsRoot, { recursive: true });
});

afterAll(async () => {
  if (removeBase !== undefined) await removePath(removeBase);
});

function nextRemoveId() {
  removeCounter += 1;
  return `20260101-000000-r${removeCounter}`;
}

// One real runs-root guard result covers every remove fixture, so no remove test starts a process
// per case.
async function sharedGuard(runsRoot) {
  if (!guardRan) {
    guardRuns += 1;
    await refuseRootInGitWorkTree(runsRoot, "runs root");
    guardRan = true;
  }
}

function succeededLoop(overrides = {}) {
  return { issue: 11, key: 11, kind: "issue", status: "succeeded", attempts: 1, ...overrides };
}

function removeManifest(base, id, overrides = {}) {
  return {
    id,
    repo: join(base, "repo"),
    repoKey: `key-${id}`,
    createdAt: "2026-01-01T00:00:00.000Z",
    base: "main",
    workTreeRoot: join(base, "roots", id),
    issues: [11],
    items: [{ key: 11, kind: "issue", number: 11 }],
    skipped: [],
    settings: { maxSteps: 2 },
    status: "completed",
    ...overrides,
  };
}

async function makeBatchStore({
  id = nextRemoveId(),
  manifest = {},
  loops = [succeededLoop()],
  decisions = [],
  answers = [],
  files = {},
} = {}) {
  const record = removeManifest(removeBase, id, manifest);
  const runsRoot = removeRunsRoot;
  const paths = batchPaths(runsRoot);
  const dir = paths.batchDir(record.id);
  await mkdir(join(dir, "loops"), { recursive: true });
  await writeFile(join(dir, "batch.json"), `${JSON.stringify(record, null, 2)}\n`);
  for (const loop of loops) {
    const segment = typeof loop.issue === "number" ? `issue-${loop.issue}` : loop.issue;
    await writeFile(join(dir, "loops", `${segment}.json`), `${JSON.stringify(loop, null, 2)}\n`);
  }
  for (const decision of decisions) {
    await mkdir(paths.decisions(record.id), { recursive: true });
    await writeFile(
      join(paths.decisions(record.id), `${decision.id}.json`),
      `${JSON.stringify(decision, null, 2)}\n`,
    );
  }
  for (const answer of answers) {
    await mkdir(paths.answers(record.id), { recursive: true });
    await writeFile(
      join(paths.answers(record.id), `${answer.decisionId}.json`),
      `${JSON.stringify(answer, null, 2)}\n`,
    );
  }
  for (const [relative, text] of Object.entries(files)) {
    const path = join(dir, relative);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text);
  }
  return { base: removeBase, runsRoot, dir, manifest: record, id: record.id };
}

async function runRemove(runsRoot, argv) {
  const previous = process.env.AGENT_LOOP_RUNS_ROOT;
  process.env.AGENT_LOOP_RUNS_ROOT = runsRoot;
  try {
    return await runQuiet(argv);
  } finally {
    if (previous === undefined) delete process.env.AGENT_LOOP_RUNS_ROOT;
    else process.env.AGENT_LOOP_RUNS_ROOT = previous;
  }
}

async function removeDirect(id, deps = {}) {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const result = await removeBatch({
      runsRoot: removeRunsRoot,
      id,
      deps: { refuseRoot: sharedGuard, ...deps },
    });
    return { code: result.exitCode, summary: result.summary, err: error.mock.calls };
  } finally {
    error.mockRestore();
    setLogsToStderr(false);
  }
}

function pendingDecision(batchId, overrides = {}) {
  return {
    id: "decision-1",
    batchId,
    issue: 11,
    attempt: 0,
    reason: "unverified-steps",
    evidence: null,
    options: [
      { key: "abandon", label: "Abandon", recommended: true },
      { key: "skip", label: "Skip" },
    ],
    recommended: "abandon",
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

async function writeClaim(runsRoot, manifest, batchId, issue = 11, pid = process.pid) {
  const file = batchPaths(runsRoot).claim(manifest.repoKey, issue);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(
    file,
    `${JSON.stringify(
      {
        batchId,
        issue,
        repo: manifest.repo,
        workTree: null,
        pid,
        startTime: null,
        createdAt: new Date().toISOString(),
      },
      null,
      2,
    )}\n`,
  );
  return file;
}

async function treeSnapshot(root) {
  const entries = {};
  async function walk(dir, relative) {
    for (const name of (await readdir(dir)).sort()) {
      const path = join(dir, name);
      const key = relative === "" ? name : `${relative}/${name}`;
      const info = await lstat(path);
      if (info.isDirectory()) {
        entries[key] = { kind: "dir", mtimeMs: info.mtimeMs };
        await walk(path, key);
      } else {
        entries[key] = {
          kind: "file",
          mtimeMs: info.mtimeMs,
          size: info.size,
          content: await readFile(path, "utf8"),
        };
      }
    }
  }
  await walk(root, "");
  return entries;
}

// Usefulness: a completed batch store costs disk after every loop is terminal and the work-tree
// root is gone, so remove deletes it (ADR 0205).
// Behavior exception: this is the one end-to-end removal run. The first sharedGuard call runs the
// real runs-root guard once for every remove fixture.
test("batch remove deletes the store of a completed batch", async () => {
  const { runsRoot, dir, id, manifest } = await makeBatchStore({
    files: {
      "transcripts/issue-11.json": "{}\n",
      "transcripts/issue-11.json.excerpts/worker-report-0123456789abcdef.txt": "full\n",
      "logs/issue-11.1.log": "log\n",
      "tasks/issue-11.txt": "long task\n",
    },
  });
  const claim = batchPaths(runsRoot).claim(manifest.repoKey, 11);
  const { code, summary } = await removeDirect(id);
  expect(code).toBe(0);
  expect(summary).toMatchObject({ status: "removed", removed: true, reason: null });
  await expect(stat(dir)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(stat(join(dir, "transcripts", "issue-11.json.excerpts"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  await expect(stat(join(dir, "tasks", "issue-11.txt"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  await expect(stat(join(runsRoot, "batches"))).resolves.toBeDefined();
  // No claim of this batch existed, so the removal writes none: the no-op case of the stale claim
  // keep reason (ADR 0218).
  await expect(stat(claim)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(stat(batchPaths(runsRoot).claimDir(manifest.repoKey))).rejects.toMatchObject({
    code: "ENOENT",
  });
});

// Usefulness: a failed batch with every loop terminal is as finished as a completed one, so
// remove deletes its store instead of leaving it for a hand delete (issue #2222, ADR 0218).
test("batch remove deletes the store of a failed batch with terminal loops", async () => {
  const id = nextRemoveId();
  const { dir } = await makeBatchStore({
    id,
    manifest: {
      status: "failed",
      issues: [11, 12],
      items: [
        { key: 11, kind: "issue", number: 11 },
        { key: 12, kind: "issue", number: 12 },
      ],
    },
    loops: [
      succeededLoop({ status: "failed", reason: "worker-failed" }),
      succeededLoop({ issue: 12, key: 12 }),
    ],
  });
  const { code, summary } = await removeDirect(id);
  expect(code).toBe(0);
  expect(summary).toMatchObject({ status: "removed", removed: true, reason: null });
  await expect(stat(dir)).rejects.toMatchObject({ code: "ENOENT" });
});

// Usefulness: a failed batch with a non-terminal loop is still resumable work, so its store stays
// with the loop reason and no write (ADR 0218, ADR 0205).
test("batch remove keeps a failed batch store while a loop is non-terminal", async () => {
  const { dir, id } = await makeBatchStore({
    manifest: { status: "failed" },
    loops: [succeededLoop({ status: "running" })],
  });
  const before = await treeSnapshot(dir);
  const { code, summary } = await removeDirect(id);
  expect(code).toBe(1);
  expect(summary.removed).toBe(false);
  expect(summary.reason).toContain("running");
  await expect(treeSnapshot(dir)).resolves.toEqual(before);
});

// Usefulness: a stale claim of this batch keeps its checkpoint, because the next batch reclaims
// the claim through that checkpoint; deleting the checkpoint first blocks the item forever
// (issue #2222, ADR 0218).
test("batch remove keeps a failed batch store while a stale claim of this batch exists", async () => {
  const id = nextRemoveId();
  const { dir, manifest } = await makeBatchStore({
    id,
    manifest: { status: "failed" },
    loops: [succeededLoop({ status: "failed" })],
  });
  const claim = batchPaths(removeRunsRoot).claim(manifest.repoKey, 11);
  await mkdir(dirname(claim), { recursive: true });
  await writeFile(
    claim,
    `${JSON.stringify(
      {
        batchId: id,
        issue: 11,
        repo: manifest.repo,
        workTree: null,
        pid: await deadPid(),
        startTime: null,
        createdAt: new Date().toISOString(),
      },
      null,
      2,
    )}\n`,
  );
  const { code, summary } = await removeDirect(id);
  expect(code).toBe(1);
  expect(summary.removed).toBe(false);
  expect(summary.reason).toContain("stale claim");
  await expect(stat(join(dir, "batch.json"))).resolves.toBeDefined();
});

// Usefulness: a completed batch is still removed when a dead claim remains for
// a succeeded loop, because that checkpoint cannot authorize a reclaim (ADR 0218).
test("batch remove deletes a completed store beside a dead claim that cannot authorize a reclaim", async () => {
  const id = nextRemoveId();
  const { dir, manifest } = await makeBatchStore({ id, loops: [succeededLoop()] });
  await writeClaim(removeRunsRoot, manifest, id, 11, await deadPid());
  const { code, summary } = await removeDirect(id);
  expect(code).toBe(0);
  expect(summary).toMatchObject({ status: "removed", removed: true, reason: null });
  await expect(stat(dir)).rejects.toMatchObject({ code: "ENOENT" });
});

// Usefulness: a live claim stays the keep reason even when a dead claim of an earlier item cannot
// authorize a reclaim, so the owner sees the real keep reason (ADR 0218).
test("batch remove reports a live claim after an earlier stale claim", async () => {
  const id = nextRemoveId();
  const { dir, manifest } = await makeBatchStore({
    id,
    manifest: {
      issues: [11, 12],
      items: [
        { key: 11, kind: "issue", number: 11 },
        { key: 12, kind: "issue", number: 12 },
      ],
    },
    loops: [succeededLoop({ status: "failed" }), succeededLoop({ issue: 12, key: 12 })],
  });
  await writeClaim(removeRunsRoot, manifest, id, 11, await deadPid());
  await writeClaim(removeRunsRoot, manifest, id, 12);
  const { code, summary } = await removeDirect(id);
  expect(code).toBe(1);
  expect(summary.reason).toBe("item 12 holds a live claim");
  await expect(stat(join(dir, "batch.json"))).resolves.toBeDefined();
});

// Usefulness: a removal that wins the race before the resume lease must not let the resume
// recreate the store, take a claim, or write a checkpoint (issue #2222, ADR 0218).
test("a resume that loses the store before its lease makes no store, checkpoint, or claim", async () => {
  const id = nextRemoveId();
  const { dir, manifest } = await makeBatchStore({
    id,
    manifest: { status: "failed" },
    loops: [succeededLoop({ status: "queued" })],
  });
  const claim = batchPaths(removeRunsRoot).claim(manifest.repoKey, 11);
  const error = await runBatch({
    prepared: { id, resume: true },
    runsRoot: removeRunsRoot,
    gh: async () => {
      throw new Error("a resume of a removed store must read no GitHub");
    },
    deps: {
      notifier: async () => ({ spawned: false, ok: true }),
      installSignal: false,
      beforeResumeLease: async () => {
        await removePath(dir);
      },
    },
  }).then(
    () => null,
    (err) => err,
  );
  expect(error).toMatchObject({ usage: true });
  await expect(stat(dir)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(stat(join(dir, "loops", "issue-11.json"))).rejects.toMatchObject({ code: "ENOENT" });
  await expect(stat(claim)).rejects.toMatchObject({ code: "ENOENT" });
});

// Usefulness: an already-ended failed batch whose store a removal deleted before the resume lease
// must not recreate the store through finalization; it exits with the unknown-batch usage error
// (issue #2222, ADR 0218).
test("a resume of an ended batch that loses its store before the lease recreates nothing", async () => {
  const id = nextRemoveId();
  const { dir, manifest } = await makeBatchStore({
    id,
    manifest: { status: "failed" },
    loops: [succeededLoop({ status: "failed" })],
  });
  const claim = batchPaths(removeRunsRoot).claim(manifest.repoKey, 11);
  const error = await runBatch({
    prepared: { id, resume: true },
    runsRoot: removeRunsRoot,
    gh: async () => {
      throw new Error("a resume of a removed store must read no GitHub");
    },
    deps: {
      notifier: async () => ({ spawned: false, ok: true }),
      installSignal: false,
      beforeResumeLease: async () => {
        await removePath(dir);
      },
    },
  }).then(
    () => null,
    (err) => err,
  );
  expect(error).toMatchObject({ usage: true });
  await expect(stat(dir)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(stat(join(dir, "batch.json"))).rejects.toMatchObject({ code: "ENOENT" });
  await expect(stat(claim)).rejects.toMatchObject({ code: "ENOENT" });
});

// Usefulness: a removal that wins while an ended resume awaits its completion notification must
// not recreate the store or mark the notification on a new store; it exits with the unknown-batch
// usage error (issue #2222, ADR 0218).
test("a resume that loses its store while awaiting the completion notification recreates nothing", async () => {
  const id = nextRemoveId();
  const { dir, manifest } = await makeBatchStore({
    id,
    manifest: { status: "failed", completionNotified: false },
    loops: [succeededLoop({ status: "failed" })],
  });
  const claim = batchPaths(removeRunsRoot).claim(manifest.repoKey, 11);
  const notifications = [];
  const error = await runBatch({
    prepared: { id, resume: true },
    runsRoot: removeRunsRoot,
    gh: async () => {
      throw new Error("a resume of a removed store must read no GitHub");
    },
    deps: {
      notifier: async (event) => {
        notifications.push(event.kind);
        await removePath(dir);
        return { spawned: false, ok: true };
      },
      installSignal: false,
    },
  }).then(
    () => null,
    (err) => err,
  );
  expect(error).toMatchObject({ usage: true });
  expect(notifications).toEqual(["batch-completed"]);
  await expect(stat(dir)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(stat(claim)).rejects.toMatchObject({ code: "ENOENT" });
});

// Usefulness: a running batch can still write checkpoints, so its store is kept (ADR 0205).
test("batch remove keeps a running batch store and names the reason", async () => {
  const { dir, id } = await makeBatchStore({ manifest: { status: "running" } });
  const { code, summary, err } = await removeDirect(id);
  expect(code).toBe(1);
  expect(summary.removed).toBe(false);
  expect(summary.reason).toContain("running");
  expect(err.flat().join("\n")).toContain("running");
  await expect(stat(join(dir, "batch.json"))).resolves.toBeDefined();
});

// Usefulness: an interrupted batch is resumable, so its store is kept (ADR 0205).
test("batch remove keeps an interrupted batch store and names the reason", async () => {
  const { dir, id } = await makeBatchStore({ manifest: { status: "interrupted" } });
  const { code, summary } = await removeDirect(id);
  expect(code).toBe(1);
  expect(summary.reason).toContain("interrupted");
  await expect(stat(join(dir, "batch.json"))).resolves.toBeDefined();
});

// Usefulness: a needs-owner loop waits on its owner, so a completed manifest that holds one keeps
// the store (ADR 0205).
test("batch remove keeps a store that holds a needs-owner loop", async () => {
  const { dir, id } = await makeBatchStore({
    loops: [succeededLoop({ status: "needs-owner" })],
  });
  const { code, summary } = await removeDirect(id);
  expect(code).toBe(1);
  expect(summary.removed).toBe(false);
  expect(summary.reason).toContain("needs-owner");
  await expect(stat(join(dir, "batch.json"))).resolves.toBeDefined();
});

// Usefulness: an unanswered decision is owner work, so the store that holds it is kept (ADR 0205).
test("batch remove keeps a store with a pending decision", async () => {
  const id = nextRemoveId();
  const { dir } = await makeBatchStore({
    id,
    loops: [succeededLoop({ decision: "decision-1" })],
    decisions: [pendingDecision(id)],
  });
  const { code, summary } = await removeDirect(id);
  expect(code).toBe(1);
  expect(summary.reason).toContain("decision");
  await expect(stat(join(dir, "batch.json"))).resolves.toBeDefined();
});

// Usefulness: a live claim of this batch proves a loop still runs, so the store is kept and the
// claim file is never removed (ADR 0205).
test("batch remove keeps a store whose loop holds a live claim", async () => {
  const { dir, manifest, id } = await makeBatchStore();
  const claim = await writeClaim(removeRunsRoot, manifest, id);
  const { code, summary } = await removeDirect(id);
  expect(code).toBe(1);
  expect(summary.reason).toContain("claim");
  await expect(stat(join(dir, "batch.json"))).resolves.toBeDefined();
  await expect(stat(claim)).resolves.toBeDefined();
});

// Usefulness: a claim of another batch is not this batch's work and must survive a removal
// (ADR 0205).
test("batch remove never removes a claim of another batch", async () => {
  const { manifest, id } = await makeBatchStore();
  const claim = await writeClaim(removeRunsRoot, manifest, "20260101-000000-other");
  const { code, summary } = await removeDirect(id);
  expect(code).toBe(0);
  expect(summary.removed).toBe(true);
  await expect(stat(claim)).resolves.toBeDefined();
  expect(JSON.parse(await readFile(claim, "utf8")).batchId).toBe("20260101-000000-other");
});

// Usefulness: a link inside the store that names a directory outside it must survive, so the
// delete never follows a link or junction (ADR 0205).
test("batch remove does not follow a link out of the store", async () => {
  const { dir, id } = await makeBatchStore();
  const outside = join(removeBase, "outside", id);
  await mkdir(outside, { recursive: true });
  await writeFile(join(outside, "keep.txt"), "kept\n");
  await symlink(outside, join(dir, "linked"), process.platform === "win32" ? "junction" : "dir");
  const { code } = await removeDirect(id);
  expect(code).toBe(0);
  expect(await readFile(join(outside, "keep.txt"), "utf8")).toBe("kept\n");
  await expect(stat(dir)).rejects.toMatchObject({ code: "ENOENT" });
});

// Usefulness: a kept store must stay inspectable, so a status keep and a live-lock refusal write
// nothing (ADR 0205 decision 5).
test("batch remove writes nothing into a kept store", async () => {
  for (const scenario of ["status", "live-lock"]) {
    const { dir, id } = await makeBatchStore(
      scenario === "status" ? { manifest: { status: "running" } } : {},
    );
    if (scenario === "live-lock") {
      await writeFile(
        join(dir, "batch.lock"),
        `${JSON.stringify({ pid: process.pid, startTime: null }, null, 2)}\n`,
      );
    }
    const before = await treeSnapshot(dir);
    const { code, summary } = await removeDirect(id);
    expect(code).toBe(1);
    if (scenario === "live-lock") {
      expect(summary.reason).toContain("another command");
    }
    expect(await treeSnapshot(dir)).toEqual(before);
  }
});

// Usefulness: a decision file that the stop cleared from its loop is history, so the store is
// removed after the batch completed (ADR 0205).
test("batch remove removes a completed store with a historical decision", async () => {
  const id = nextRemoveId();
  const { dir } = await makeBatchStore({
    id,
    loops: [succeededLoop({ status: "stopped", decision: null, claimState: "released" })],
    decisions: [pendingDecision(id)],
  });
  const { code, summary } = await removeDirect(id);
  expect(code).toBe(0);
  expect(summary.removed).toBe(true);
  await expect(stat(dir)).rejects.toMatchObject({ code: "ENOENT" });
});

// Usefulness: a linked store root can name a directory outside the runs root, so it is refused
// before any store read and its target is untouched (ADR 0205).
test("batch remove refuses a linked store root", async () => {
  const base = await mkdtemp(join(tmpdir(), "batch-remove-link-"));
  const runsRoot = join(base, "runs");
  const outside = join(base, "outside-store");
  const id = "20260101-000000-linked-store";
  try {
    await mkdir(join(runsRoot, "batches"), { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, "batch.json"), "{}\n");
    await symlink(
      outside,
      join(runsRoot, "batches", id),
      process.platform === "win32" ? "junction" : "dir",
    );
    const { code, out } = await runRemove(runsRoot, ["remove", "--batch", id]);
    expect(code).toBe(1);
    expect(JSON.parse(out).reason).toContain("link");
    expect(await readFile(join(outside, "batch.json"), "utf8")).toBe("{}\n");
  } finally {
    await removePath(base);
  }
});

// Usefulness: a linked batches directory can redirect every store path, so it is refused before
// any store read and its target is untouched (ADR 0205).
test("batch remove refuses a linked batches directory", async () => {
  const base = await mkdtemp(join(tmpdir(), "batch-remove-link-"));
  const runsRoot = join(base, "runs");
  const outside = join(base, "outside-batches");
  const id = "20260101-000000-linked-batches";
  try {
    await mkdir(runsRoot, { recursive: true });
    await mkdir(join(outside, id), { recursive: true });
    await writeFile(join(outside, id, "batch.json"), "{}\n");
    await symlink(
      outside,
      join(runsRoot, "batches"),
      process.platform === "win32" ? "junction" : "dir",
    );
    const { code, out } = await runRemove(runsRoot, ["remove", "--batch", id]);
    expect(code).toBe(1);
    expect(JSON.parse(out).reason).toContain("batches");
    expect(await readFile(join(outside, id, "batch.json"), "utf8")).toBe("{}\n");
  } finally {
    await removePath(base);
  }
});

// Usefulness: a rename that fails leaves the store retryable, so the command keeps it and names
// the reason (ADR 0205).
test("a forced rename failure keeps the store", async () => {
  const { dir, id } = await makeBatchStore();
  const result = await removeDirect(id, {
    rename: async () => {
      const err = new Error("forced rename failure");
      err.code = "EACCES";
      throw err;
    },
  });
  expect(result.code).toBe(1);
  expect(result.summary.removed).toBe(false);
  expect(result.summary.reason).toContain("forced rename failure");
  expect((await stat(join(dir, "batch.json"))).isFile()).toBe(true);
  await expect(stat(join(removeRunsRoot, "batches", `.remove-${id}`))).rejects.toMatchObject({
    code: "ENOENT",
  });
  await expect(stat(join(dir, "batch.lock"))).rejects.toMatchObject({ code: "ENOENT" });
  await expect(stat(join(dir, "controls.lock"))).rejects.toMatchObject({ code: "ENOENT" });
});

// Usefulness: a failed tombstone delete stays retryable, so a later remove finishes it and
// reports success with the store gone (ADR 0205).
test("a forced tombstone delete failure is finished by a retry", async () => {
  const { dir, id } = await makeBatchStore();
  const tombstone = join(removeRunsRoot, "batches", `.remove-${id}`);
  const first = await removeDirect(id, {
    removeDirectoryTree: async () => ({ removed: false, reason: "forced tombstone failure" }),
  });
  expect(first.code).toBe(1);
  expect(first.summary.reason).toContain("forced tombstone failure");
  await expect(stat(join(dir, "batch.json"))).rejects.toMatchObject({ code: "ENOENT" });
  await expect(stat(join(tombstone, "batch.json"))).resolves.toBeDefined();
  // The failed run releases its moved locks, so the retry needs no manual cleanup.
  await expect(stat(join(tombstone, "batch.lock"))).rejects.toMatchObject({ code: "ENOENT" });
  await expect(stat(join(tombstone, "controls.lock"))).rejects.toMatchObject({ code: "ENOENT" });
  const second = await removeDirect(id);
  expect(second.code).toBe(0);
  expect(second.summary.removed).toBe(true);
  await expect(stat(tombstone)).rejects.toMatchObject({ code: "ENOENT" });
});

// Usefulness: a throw after the control lock is taken must not leave that lock behind (ADR 0205).
test("a throw during batch lock acquisition releases the control lock", async () => {
  const { dir, id } = await makeBatchStore();
  const result = await removeDirect(id, {
    tryStateLock: async (file, options) => {
      if (file.endsWith("batch.lock")) throw new Error("forced batch lock failure");
      return acquireStateLock(file, options);
    },
  });
  expect(result.code).toBe(1);
  expect(result.summary.reason).toContain("forced batch lock failure");
  await expect(stat(join(dir, "batch.json"))).resolves.toBeDefined();
  await expect(stat(join(dir, "controls.lock"))).rejects.toMatchObject({ code: "ENOENT" });
});

// Usefulness: a store that vanishes between the pre-check and the lock call is not recreated; the
// command reports the missing store (ADR 0205).
test("a store removed before the lock call is not recreated", async () => {
  const { id, dir } = await makeBatchStore();
  const result = await removeDirect(id, {
    tryStateLock: async (file, options) => {
      await removePath(dir);
      return acquireStateLock(file, options);
    },
  });
  expect(result.code).toBe(1);
  expect(result.summary.reason).toContain("missing");
  await expect(stat(dir)).rejects.toMatchObject({ code: "ENOENT" });
});

// Usefulness: when the store vanishes before the controls lock, one remove invocation finishes the
// tombstone (ADR 0205).
test("a store removed before the controls lock finishes the tombstone", async () => {
  const { id, dir } = await makeBatchStore();
  const tombstone = join(removeRunsRoot, "batches", `.remove-${id}`);
  const result = await removeDirect(id, {
    tryStateLock: async (file, options) => {
      if (file === join(dir, "controls.lock")) await rename(dir, tombstone);
      return acquireStateLock(file, options);
    },
  });
  expect(result.code).toBe(0);
  expect(result.summary.removed).toBe(true);
  await expect(stat(dir)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(stat(tombstone)).rejects.toMatchObject({ code: "ENOENT" });
});

// Usefulness: when the store vanishes before the batch lock, the held control lock is released and
// one remove invocation finishes the tombstone (ADR 0205).
test("a store removed before the batch lock finishes the tombstone", async () => {
  const { id, dir } = await makeBatchStore();
  const tombstone = join(removeRunsRoot, "batches", `.remove-${id}`);
  const result = await removeDirect(id, {
    tryStateLock: async (file, options) => {
      if (file === join(dir, "batch.lock")) await rename(dir, tombstone);
      return acquireStateLock(file, options);
    },
  });
  expect(result.code).toBe(0);
  expect(result.summary.removed).toBe(true);
  await expect(stat(dir)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(stat(tombstone)).rejects.toMatchObject({ code: "ENOENT" });
});
// Usefulness: a store replaced between the first containment check and the final check must not
// be removed (ADR 0205).
test("a store identity change before the final check is refused", async () => {
  const { id, dir, manifest } = await makeBatchStore();
  const moved = join(removeBase, "moved", id);
  const result = await removeDirect(id, {
    afterFirstContainment: async () => {
      await mkdir(dirname(moved), { recursive: true });
      await rename(dir, moved);
      await mkdir(join(dir, "loops"), { recursive: true });
      await writeFile(join(dir, "batch.json"), `${JSON.stringify(manifest, null, 2)}\n`);
      await writeFile(
        join(dir, "loops", "issue-11.json"),
        `${JSON.stringify(succeededLoop(), null, 2)}\n`,
      );
    },
  });
  expect(result.code).toBe(1);
  expect(result.summary.reason).toContain("identity");
  await expect(stat(join(dir, "batch.json"))).resolves.toBeDefined();
  await expect(stat(join(moved, "batch.json"))).resolves.toBeDefined();
});

// Usefulness: a second remove can strand an empty store beside the tombstone, and a later remove
// must finish that state (ADR 0205).
test("a stranded empty store beside a tombstone is finished by a retry", async () => {
  const id = nextRemoveId();
  const store = join(removeRunsRoot, "batches", id);
  const tombstone = join(removeRunsRoot, "batches", `.remove-${id}`);
  await mkdir(store, { recursive: true });
  await mkdir(tombstone, { recursive: true });
  await writeFile(
    join(tombstone, "batch.json"),
    `${JSON.stringify(removeManifest(removeBase, id), null, 2)}\n`,
  );
  const result = await removeDirect(id);
  expect(result.code).toBe(0);
  expect(result.summary.removed).toBe(true);
  await expect(stat(store)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(stat(tombstone)).rejects.toMatchObject({ code: "ENOENT" });
});

// Usefulness: a thrown error in stranded recovery still returns the JSON summary and exit 1
// (ADR 0205).
test("a forced throw in stranded recovery returns the JSON summary", async () => {
  const id = nextRemoveId();
  const store = join(removeRunsRoot, "batches", id);
  const tombstone = join(removeRunsRoot, "batches", `.remove-${id}`);
  await mkdir(store, { recursive: true });
  await mkdir(tombstone, { recursive: true });
  await writeFile(join(store, "batch.lock"), "{}\n");
  await writeFile(
    join(tombstone, "batch.json"),
    `${JSON.stringify(removeManifest(removeBase, id), null, 2)}\n`,
  );
  const result = await removeDirect(id, {
    lockHeld: async () => {
      throw new Error("forced stranded failure");
    },
  });
  expect(result.code).toBe(1);
  expect(result.summary.removed).toBe(false);
  expect(result.summary.reason).toContain("forced stranded failure");
  await expect(stat(store)).resolves.toBeDefined();
  await expect(stat(tombstone)).resolves.toBeDefined();
});

// Usefulness: a store with real content beside a tombstone is not stranded, so both are kept and
// the summary names the reason (ADR 0205).
test("a store with content beside a tombstone keeps both", async () => {
  const { id, dir } = await makeBatchStore();
  const tombstone = join(removeRunsRoot, "batches", `.remove-${id}`);
  await mkdir(tombstone, { recursive: true });
  await writeFile(join(tombstone, "batch.json"), "{}\n");
  const result = await removeDirect(id);
  expect(result.code).toBe(1);
  expect(result.summary.reason).toContain("tombstone");
  await expect(stat(join(dir, "batch.json"))).resolves.toBeDefined();
  await expect(stat(tombstone)).resolves.toBeDefined();
});

// Usefulness: a remaining batch work-tree root holds a kept loop work tree, so the store stays
// until the root is gone (ADR 0205).
test("batch remove keeps a store while the work-tree root exists", async () => {
  const { dir, id, manifest } = await makeBatchStore();
  await mkdir(manifest.workTreeRoot, { recursive: true });
  const { code, summary } = await removeDirect(id);
  expect(code).toBe(1);
  expect(summary.reason).toContain("work-tree root");
  await expect(stat(join(dir, "batch.json"))).resolves.toBeDefined();
});

// Usefulness: remove needs one valid known batch id, so a missing, malformed, or foreign id is a
// Usefulness: verifies a resume rebuilds the worker shell policy from the stored batch settings, so
// a resumed batch keeps the value its start stored and a state written before the field reads as off
// (ADR 0247).
test("a resume keeps the stored worker shell policy", async () => {
  const { storedBatchSettings } = await import("../../src/batch/cli.mjs");
  const manifest = {
    id: "b1",
    repo: "/repo",
    issues: [1],
    base: "main",
    workTreeRoot: "/root",
    settings: { loops: 1, maxSteps: 5, workerNoShell: true },
  };
  expect(storedBatchSettings(manifest).workerNoShell).toBe(true);
  const legacy = { ...manifest, settings: { loops: 1, maxSteps: 5 } };
  expect(storedBatchSettings(legacy).workerNoShell).toBe(false);
});

// Usefulness: a resume keeps the stored fallback worker model, so a resumed batch launches the
// fallback worker model without a new start flag.
test("a resume keeps the stored fallback worker model", async () => {
  const { storedBatchSettings } = await import("../../src/batch/cli.mjs");
  const manifest = {
    id: "b1",
    repo: "/repo",
    issues: [1],
    base: "main",
    workTreeRoot: "/root",
    settings: { loops: 1, maxSteps: 5, fallbackWorkerModel: "p/m2" },
  };
  expect(storedBatchSettings(manifest).fallbackWorkerModel).toBe("p/m2");
  const legacy = { ...manifest, settings: { loops: 1, maxSteps: 5 } };
  expect(storedBatchSettings(legacy).fallbackWorkerModel).toBeNull();
});

// Usefulness: verifies a resume names no stored setting, so an explicit worker shell flag is an
// unknown argument rather than a way to change the stored value (ADR 0247).
test("a resume takes no --worker-no-shell", async () => {
  const { code } = await runQuiet(["resume", "--batch", "known", "--worker-no-shell"]);
  expect(code).toBe(2);
});

// Usefulness: verifies a resume keeps the stored copy opt-out and takes no settings flag for it.
test("a resume keeps the stored copy opt-out and takes no --no-copy-local-files", async () => {
  const { storedBatchSettings } = await import("../../src/batch/cli.mjs");
  const settings = { loops: 1, maxSteps: 5 };
  const stored = { settings: { ...settings, noCopyLocalFiles: true } };
  expect(storedBatchSettings(stored).noCopyLocalFiles).toBe(true);
  const { code, err } = await runQuiet(["resume", "--batch", "known", "--no-copy-local-files"]);
  expect(code).toBe(2);
  expect(err.flat().join("\n")).toContain("Unknown argument: --no-copy-local-files");
});

// Usefulness: verifies a stored batch without the copy setting reads as copy on, so a child that a
// resume launches, fresh or continued, gets the default arguments.
test("a stored batch without the copy setting builds the default child arguments", async () => {
  const { storedBatchSettings } = await import("../../src/batch/cli.mjs");
  const roles = {
    orchestrator: { kind: "codex", model: null, effort: null },
    worker: { kind: "claude", model: null, effort: null },
    reviewer: { kind: "agy", model: null, effort: null },
  };
  const manifest = {
    settings: {
      loops: 1,
      maxSteps: 10,
      taskTemplate: "Work {issue}",
      requireSpecification: false,
      trialMerge: false,
      setupCmd: null,
      setupTimeout: 600,
      testCmd: null,
      testCmdTimeout: null,
      timeout: 3600,
      reviewerSandbox: null,
      reportFormat: "json",
      workerNoShell: false,
      workerNoBrowser: false,
      roles,
    },
  };
  const prepared = { ...storedBatchSettings(manifest), roles };
  const loop = { kind: "issue", mode: "work-first", task: "work", attempts: 0, remainingSteps: 10 };
  const expected = [
    "--orchestrator",
    "codex",
    "--worker",
    "claude",
    "--reviewer",
    "agy",
    "--cwd",
    "C:/work",
    "--task",
    "work",
    "--max-steps",
    "10",
    "--transcript",
    "run.json",
    "--require-accept",
    "--timeout",
    "3600",
    "--report-format",
    "json",
  ];
  const argsOf = (continueFrom) =>
    childArguments({
      prepared,
      loop,
      workTree: "C:/work",
      transcript: "run.json",
      maxSteps: prepared.maxSteps,
      resume: { continueFrom, pr: null },
    });
  expect(argsOf(null)).toEqual(expected);
  expect(argsOf("run.json")).toEqual([...expected, "--continue-from", "run.json"]);
});

// Usefulness: verifies a resume rebuilds the worker browser policy from the stored batch settings
// and refuses a settings flag, so a resumed batch keeps the stored value and cannot change it
// (ADR 0249).
test("a resume keeps the stored worker browser policy and takes no --worker-no-browser", async () => {
  const { storedBatchSettings } = await import("../../src/batch/cli.mjs");
  const manifest = {
    id: "b1",
    repo: "/repo",
    issues: [1],
    base: "main",
    workTreeRoot: "/root",
    settings: { loops: 1, maxSteps: 5, workerNoBrowser: true },
  };
  expect(storedBatchSettings(manifest).workerNoBrowser).toBe(true);
  const legacy = { ...manifest, settings: { loops: 1, maxSteps: 5 } };
  expect(storedBatchSettings(legacy).workerNoBrowser).toBe(false);
  const { code, err } = await runQuiet(["resume", "--batch", "known", "--worker-no-browser"]);
  expect(code).toBe(2);
  expect(err.flat().join("\n")).toContain("Unknown argument: --worker-no-browser");
});

// Usefulness: verifies resume rebuilds the stored isolation list and passes it to child arguments.
test("a resume keeps the stored isolation list and takes no --isolate-roles", async () => {
  const { storedBatchSettings } = await import("../../src/batch/cli.mjs");
  const roles = {
    orchestrator: { kind: "claude", model: null, effort: null },
    worker: { kind: "claude", model: null, effort: null },
    reviewer: { kind: "claude", model: null, effort: null },
  };
  const manifest = {
    id: "b1",
    repo: "/repo",
    issues: [1],
    base: "main",
    workTreeRoot: "/root",
    settings: { loops: 1, maxSteps: 5, isolateRoles: ["worker", "reviewer"], roles },
  };
  expect(storedBatchSettings(manifest).isolateRoles).toEqual(["worker", "reviewer"]);
  const legacy = { ...manifest, settings: { loops: 1, maxSteps: 5, roles } };
  expect(storedBatchSettings(legacy).isolateRoles).toEqual([]);
  const malformed = { ...manifest, settings: { ...manifest.settings, isolateRoles: "worker" } };
  expect(() => storedBatchSettings(malformed)).toThrow(/isolateRoles/);
  const loop = { kind: "issue", mode: "work-first", task: "work", attempts: 0, remainingSteps: 10 };
  for (const [settings, expected] of [
    [manifest.settings, ["--isolate-roles", "worker,reviewer"]],
    [legacy.settings, []],
  ]) {
    const prepared = { ...storedBatchSettings({ settings }), roles };
    for (const continueFrom of [null, "run.json"]) {
      const args = childArguments({
        prepared,
        loop,
        workTree: "C:/work",
        transcript: "run.json",
        maxSteps: prepared.maxSteps,
        resume: { continueFrom, pr: null },
      });
      for (const item of expected) expect(args).toContain(item);
      if (expected.length === 0) expect(args).not.toContain("--isolate-roles");
    }
  }
  const { code, err } = await runQuiet(["resume", "--batch", "known", "--isolate-roles", "worker"]);
  expect(code).toBe(2);
  expect(err.flat().join("\n")).toContain("Unknown argument: --isolate-roles");
});

// usage refusal that touches no store (ADR 0205).
test("batch remove requires a valid known batch id", async () => {
  const { dir } = await makeBatchStore();
  expect((await runRemove(removeRunsRoot, ["remove"])).code).toBe(2);
  const invalid = await runRemove(removeRunsRoot, ["remove", "--batch", "../escape"]);
  expect(invalid.code).toBe(2);
  expect(invalid.err.flat().join("\n")).toContain("Invalid batch id");
  const unknown = await runRemove(removeRunsRoot, ["remove", "--batch", "no-such-batch"]);
  expect(unknown.code).toBe(2);
  expect(unknown.err.flat().join("\n")).toContain("No batch no-such-batch");
  await expect(stat(join(dir, "batch.json"))).resolves.toBeDefined();
  // The shared guard ran once; each real guard call would spawn one git process.
  expect(guardRuns).toBe(1);
});

// Usefulness: a dead claim of a stopped loop keeps the store and names the exact release command;
// after that release the removal succeeds. Not redundant: it covers the stopped-claim keep reason.
test("batch remove keeps a stopped loop's dead claim until the release command runs", async () => {
  const id = nextRemoveId();
  const loop = succeededLoop({
    status: "stopped",
    reason: "stopped by owner",
    claimState: "kept",
  });
  const { dir, manifest } = await makeBatchStore({ id, loops: [loop] });
  const claim = await writeClaim(removeRunsRoot, manifest, id, 11, await deadPid());
  const kept = await removeDirect(id);
  const command = `agent-loop batch stop --batch ${id} --item 11 --release-claim`;
  expect(kept.code).toBe(1);
  expect(kept.summary).toMatchObject({ removed: false });
  expect(kept.summary.reason).toContain(command);
  await expect(stat(join(dir, "batch.json"))).resolves.toBeDefined();
  expect(await readFile(claim, "utf8")).toContain(`"batchId": "${id}"`);
  const released = await runRemove(removeRunsRoot, [
    "stop",
    "--batch",
    id,
    "--item",
    "11",
    "--release-claim",
  ]);
  expect(released.code).toBe(0);
  expect(JSON.parse(released.out)).toMatchObject({
    batchId: id,
    item: 11,
    reason: "stopped by owner",
    claimState: "released",
  });
  await expect(stat(claim)).rejects.toMatchObject({ code: "ENOENT" });
  const removed = await removeDirect(id);
  expect(removed.code).toBe(0);
  expect(removed.summary).toMatchObject({ status: "removed", removed: true, reason: null });
  await expect(stat(dir)).rejects.toMatchObject({ code: "ENOENT" });
});

// Usefulness: issue #2664, Ctrl+Break aborts the audit run signal, and an audit listens for a close.
test("an audit on Windows cancels on SIGBREAK and listens for SIGHUP", async () => {
  const runsRoot = await mkdtemp(join(tmpdir(), "audit-console-"));
  const previous = process.env.AGENT_LOOP_RUNS_ROOT;
  const id = "20260101-000000-abcd1234";
  const counts = () => ["SIGBREAK", "SIGHUP"].map((name) => process.listenerCount(name));
  const before = counts();
  let during;
  let aborted;
  auditRun.fake = async ({ signal }) => {
    during = counts();
    process.emit("SIGBREAK");
    aborted = signal.aborted;
    return { exitCode: 130, summary: {} };
  };
  try {
    process.env.AGENT_LOOP_RUNS_ROOT = runsRoot;
    await writeAudit(runsRoot, { id, repo: runsRoot, status: "paused" });
    const { code } = await runQuiet(["audit", "resume", "--audit", id], {
      deps: { platform: "win32" },
    });
    expect(code).toBe(130);
    expect(aborted).toBe(true);
    expect(during).toEqual(before.map((count) => count + 1));
    expect(counts()).toEqual(before);
  } finally {
    auditRun.fake = null;
    if (previous === undefined) delete process.env.AGENT_LOOP_RUNS_ROOT;
    else process.env.AGENT_LOOP_RUNS_ROOT = previous;
    await removePath(runsRoot);
  }
});

// Usefulness: acceptance — a read-only account ends `batch start` with exit 2 at the command entry.
// Not redundant: it asserts the exit code at the command entry.
test("a start with no push permission exits 2", async () => {
  const repo = await createTempRepo();
  try {
    await execa("git", ["remote", "add", "origin", "https://github.com/owner/name.git"], {
      cwd: repo,
    });
    // No case may reach the network.
    await execa("git", ["config", "protocol.https.allow", "never"], { cwd: repo });
    await execa("git", ["update-ref", "refs/remotes/origin/main", "HEAD"], { cwd: repo });
    await execa("git", ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"], {
      cwd: repo,
    });
    pushRead.denied = true;
    const { code, out, err } = await runQuiet([
      "start",
      "--repo",
      repo,
      "--issue",
      "1",
      "--orchestrator",
      "codex",
      "--worker",
      "claude",
      "--reviewer",
      "agy",
      "--loops",
      "1",
      "--max-steps",
      "1",
    ]);
    expect(code).toBe(2);
    expect(out).toBe("");
    expect(err.flat().join("\n")).toContain("no push permission on github.com/owner/name");
  } finally {
    pushRead.denied = false;
  }
});
