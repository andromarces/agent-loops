import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execa } from "execa";
import { expect, test, vi } from "vite-plus/test";
import { runBatchMain } from "../../src/batch/cli.mjs";
import { removeBatch } from "../../src/batch/remove.mjs";
import { writeAudit } from "../../src/batch/audit-store.mjs";
import { setLogsToStderr } from "../../src/lib/log.mjs";
import { git } from "../../src/batch/git.mjs";
import { batchPaths } from "../../src/batch/store.mjs";
import { createTempRepo } from "../git-helpers.mjs";
import { removePath } from "../fs-helpers.mjs";

async function runQuiet(argv) {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const code = await runBatchMain(argv);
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
      expect(out).toContain("--report-format markdown|json");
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
// refusal point is unchanged from origin/main, and the escape wording is new.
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

const REMOVE_BATCH_ID = "20260101-000000-removed";

function succeededLoop(overrides = {}) {
  return { issue: 11, key: 11, kind: "issue", status: "succeeded", attempts: 1, ...overrides };
}

function removeManifest(base, overrides = {}) {
  return {
    id: REMOVE_BATCH_ID,
    repo: join(base, "repo"),
    repoKey: "abc123abc123",
    createdAt: "2026-01-01T00:00:00.000Z",
    base: "main",
    workTreeRoot: join(base, "root"),
    issues: [11],
    items: [{ key: 11, kind: "issue", number: 11 }],
    skipped: [],
    settings: { maxSteps: 2 },
    status: "completed",
    ...overrides,
  };
}

async function makeBatchStore({
  manifest = {},
  loops = [succeededLoop()],
  decisions = [],
  answers = [],
  files = {},
} = {}) {
  const base = await mkdtemp(join(tmpdir(), "batch-remove-"));
  const record = removeManifest(base, manifest);
  const runsRoot = join(base, "runs");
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
  return { base, runsRoot, dir, manifest: record };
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

async function writeClaim(runsRoot, manifest, batchId) {
  const file = batchPaths(runsRoot).claim(manifest.repoKey, 11);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(
    file,
    `${JSON.stringify(
      {
        batchId,
        issue: 11,
        repo: manifest.repo,
        workTree: null,
        pid: process.pid,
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
test("batch remove deletes the store of a completed batch", async () => {
  const { base, runsRoot, dir } = await makeBatchStore({
    files: {
      "transcripts/issue-11.json": "{}\n",
      "logs/issue-11.1.log": "log\n",
    },
  });
  try {
    const { code, out } = await runRemove(runsRoot, ["remove", "--batch", REMOVE_BATCH_ID]);
    expect(code).toBe(0);
    expect(JSON.parse(out)).toMatchObject({ status: "removed", removed: true, reason: null });
    await expect(stat(dir)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(join(runsRoot, "batches"))).resolves.toBeDefined();
  } finally {
    await removePath(base);
  }
});

// Usefulness: a running batch can still write checkpoints, so its store is kept (ADR 0205).
test("batch remove keeps a running batch store and names the reason", async () => {
  const { base, runsRoot, dir } = await makeBatchStore({ manifest: { status: "running" } });
  try {
    const { code, out, err } = await runRemove(runsRoot, ["remove", "--batch", REMOVE_BATCH_ID]);
    expect(code).toBe(1);
    expect(JSON.parse(out).removed).toBe(false);
    expect(JSON.parse(out).reason).toContain("running");
    expect(err.flat().join("\n")).toContain("running");
    await expect(stat(join(dir, "batch.json"))).resolves.toBeDefined();
  } finally {
    await removePath(base);
  }
});

// Usefulness: an interrupted batch is resumable, so its store is kept (ADR 0205).
test("batch remove keeps an interrupted batch store and names the reason", async () => {
  const { base, runsRoot, dir } = await makeBatchStore({ manifest: { status: "interrupted" } });
  try {
    const { code, out } = await runRemove(runsRoot, ["remove", "--batch", REMOVE_BATCH_ID]);
    expect(code).toBe(1);
    expect(JSON.parse(out).reason).toContain("interrupted");
    await expect(stat(join(dir, "batch.json"))).resolves.toBeDefined();
  } finally {
    await removePath(base);
  }
});

// Usefulness: a needs-owner loop waits on its owner, so a completed manifest that holds one keeps
// the store (ADR 0205).
test("batch remove keeps a store that holds a needs-owner loop", async () => {
  const { base, runsRoot, dir } = await makeBatchStore({
    loops: [succeededLoop({ status: "needs-owner" })],
  });
  try {
    const { code, out } = await runRemove(runsRoot, ["remove", "--batch", REMOVE_BATCH_ID]);
    expect(code).toBe(1);
    expect(JSON.parse(out).removed).toBe(false);
    expect(JSON.parse(out).reason).toContain("needs-owner");
    await expect(stat(join(dir, "batch.json"))).resolves.toBeDefined();
  } finally {
    await removePath(base);
  }
});

// Usefulness: an unanswered decision is owner work, so the store that holds it is kept (ADR 0205).
test("batch remove keeps a store with a pending decision", async () => {
  const { base, runsRoot, dir } = await makeBatchStore({
    loops: [succeededLoop({ decision: "decision-1" })],
    decisions: [pendingDecision(REMOVE_BATCH_ID)],
  });
  try {
    const { code, out } = await runRemove(runsRoot, ["remove", "--batch", REMOVE_BATCH_ID]);
    expect(code).toBe(1);
    expect(JSON.parse(out).reason).toContain("decision");
    await expect(stat(join(dir, "batch.json"))).resolves.toBeDefined();
  } finally {
    await removePath(base);
  }
});

// Usefulness: a live claim of this batch proves a loop still runs, so the store is kept and the
// claim file is never removed (ADR 0205).
test("batch remove keeps a store whose loop holds a live claim", async () => {
  const { base, runsRoot, dir, manifest } = await makeBatchStore();
  try {
    const claim = await writeClaim(runsRoot, manifest, REMOVE_BATCH_ID);
    const { code, out } = await runRemove(runsRoot, ["remove", "--batch", REMOVE_BATCH_ID]);
    expect(code).toBe(1);
    expect(JSON.parse(out).reason).toContain("claim");
    await expect(stat(join(dir, "batch.json"))).resolves.toBeDefined();
    await expect(stat(claim)).resolves.toBeDefined();
  } finally {
    await removePath(base);
  }
});

// Usefulness: a claim of another batch is not this batch's work and must survive a removal
// (ADR 0205).
test("batch remove never removes a claim of another batch", async () => {
  const { base, runsRoot, manifest } = await makeBatchStore();
  try {
    const claim = await writeClaim(runsRoot, manifest, "20260101-000000-other");
    const { code, out } = await runRemove(runsRoot, ["remove", "--batch", REMOVE_BATCH_ID]);
    expect(code).toBe(0);
    expect(JSON.parse(out).removed).toBe(true);
    await expect(stat(claim)).resolves.toBeDefined();
    expect(JSON.parse(await readFile(claim, "utf8")).batchId).toBe("20260101-000000-other");
  } finally {
    await removePath(base);
  }
});

// Usefulness: a link inside the store that names a directory outside it must survive, so the
// delete never follows a link or junction (ADR 0205).
test("batch remove does not follow a link out of the store", async () => {
  const { base, runsRoot, dir } = await makeBatchStore();
  try {
    const outside = join(base, "outside");
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, "keep.txt"), "kept\n");
    await symlink(outside, join(dir, "linked"), process.platform === "win32" ? "junction" : "dir");
    const { code } = await runRemove(runsRoot, ["remove", "--batch", REMOVE_BATCH_ID]);
    expect(code).toBe(0);
    expect(await readFile(join(outside, "keep.txt"), "utf8")).toBe("kept\n");
    await expect(stat(dir)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await removePath(base);
  }
});

// Usefulness: a kept store must stay inspectable, so a status keep and a live-lock refusal write
// nothing (ADR 0205 decision 5).
test("batch remove writes nothing into a kept store", async () => {
  for (const scenario of ["status", "live-lock"]) {
    const { base, runsRoot, dir } = await makeBatchStore(
      scenario === "status" ? { manifest: { status: "running" } } : {},
    );
    try {
      if (scenario === "live-lock") {
        await writeFile(
          join(dir, "batch.lock"),
          `${JSON.stringify({ pid: process.pid, startTime: null }, null, 2)}\n`,
        );
      }
      const before = await treeSnapshot(dir);
      const { code, out } = await runRemove(runsRoot, ["remove", "--batch", REMOVE_BATCH_ID]);
      expect(code).toBe(1);
      if (scenario === "live-lock") {
        expect(JSON.parse(out).reason).toContain("another command");
      }
      expect(await treeSnapshot(dir)).toEqual(before);
    } finally {
      await removePath(base);
    }
  }
});

// Usefulness: a decision file that the stop cleared from its loop is history, so the store is
// removed after the batch completed (ADR 0205).
test("batch remove removes a completed store with a historical decision", async () => {
  const { base, runsRoot, dir } = await makeBatchStore({
    loops: [succeededLoop({ status: "stopped", decision: null, claimState: "released" })],
    decisions: [pendingDecision(REMOVE_BATCH_ID)],
  });
  try {
    const { code, out } = await runRemove(runsRoot, ["remove", "--batch", REMOVE_BATCH_ID]);
    expect(code).toBe(0);
    expect(JSON.parse(out).removed).toBe(true);
    await expect(stat(dir)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await removePath(base);
  }
});

// Usefulness: a linked store root can name a directory outside the runs root, so it is refused
// before any store read and its target is untouched (ADR 0205).
test("batch remove refuses a linked store root", async () => {
  const base = await mkdtemp(join(tmpdir(), "batch-remove-link-"));
  const runsRoot = join(base, "runs");
  const outside = join(base, "outside-store");
  try {
    await mkdir(join(runsRoot, "batches"), { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, "batch.json"), "{}\n");
    await symlink(
      outside,
      join(runsRoot, "batches", REMOVE_BATCH_ID),
      process.platform === "win32" ? "junction" : "dir",
    );
    const { code, out } = await runRemove(runsRoot, ["remove", "--batch", REMOVE_BATCH_ID]);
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
  try {
    await mkdir(runsRoot, { recursive: true });
    await mkdir(join(outside, REMOVE_BATCH_ID), { recursive: true });
    await writeFile(join(outside, REMOVE_BATCH_ID, "batch.json"), "{}\n");
    await symlink(
      outside,
      join(runsRoot, "batches"),
      process.platform === "win32" ? "junction" : "dir",
    );
    const { code, out } = await runRemove(runsRoot, ["remove", "--batch", REMOVE_BATCH_ID]);
    expect(code).toBe(1);
    expect(JSON.parse(out).reason).toContain("batches");
    expect(await readFile(join(outside, REMOVE_BATCH_ID, "batch.json"), "utf8")).toBe("{}\n");
  } finally {
    await removePath(base);
  }
});

// Usefulness: a rename that fails leaves the store retryable, so the command keeps it and names
// the reason (ADR 0205).
test("a forced rename failure keeps the store", async () => {
  const { base, runsRoot, dir } = await makeBatchStore();
  try {
    const result = await removeBatch({
      runsRoot,
      id: REMOVE_BATCH_ID,
      deps: {
        rename: async () => {
          const err = new Error("forced rename failure");
          err.code = "EACCES";
          throw err;
        },
      },
    });
    expect(result.exitCode).toBe(1);
    expect(result.summary.removed).toBe(false);
    expect(result.summary.reason).toContain("forced rename failure");
    expect((await stat(join(dir, "batch.json"))).isFile()).toBe(true);
    await expect(
      stat(join(runsRoot, "batches", `.remove-${REMOVE_BATCH_ID}`)),
    ).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(join(dir, "batch.lock"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(join(dir, "controls.lock"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await removePath(base);
  }
});

// Usefulness: a failed tombstone delete stays retryable, so a later remove finishes it and
// reports success with the store gone (ADR 0205).
test("a forced tombstone delete failure is finished by a retry", async () => {
  const { base, runsRoot, dir } = await makeBatchStore();
  const tombstone = join(runsRoot, "batches", `.remove-${REMOVE_BATCH_ID}`);
  try {
    const first = await removeBatch({
      runsRoot,
      id: REMOVE_BATCH_ID,
      deps: {
        removeDirectoryTree: async () => ({ removed: false, reason: "forced tombstone failure" }),
      },
    });
    expect(first.exitCode).toBe(1);
    expect(first.summary.reason).toContain("forced tombstone failure");
    await expect(stat(join(dir, "batch.json"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(join(tombstone, "batch.json"))).resolves.toBeDefined();
    // The failed run's process has ended, so its lock stamps are stale.
    for (const name of ["batch.lock", "controls.lock"]) {
      await rm(join(tombstone, name), { force: true });
    }
    const second = await removeBatch({ runsRoot, id: REMOVE_BATCH_ID });
    expect(second.exitCode).toBe(0);
    expect(second.summary.removed).toBe(true);
    await expect(stat(tombstone)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await removePath(base);
  }
});
// Usefulness: a remaining batch work-tree root holds a kept loop work tree, so the store stays
// until the root is gone (ADR 0205).
test("batch remove keeps a store while the work-tree root exists", async () => {
  const { base, runsRoot, dir } = await makeBatchStore();
  try {
    await mkdir(join(base, "root"), { recursive: true });
    const { code, out } = await runRemove(runsRoot, ["remove", "--batch", REMOVE_BATCH_ID]);
    expect(code).toBe(1);
    expect(JSON.parse(out).reason).toContain("work-tree root");
    await expect(stat(join(dir, "batch.json"))).resolves.toBeDefined();
  } finally {
    await removePath(base);
  }
});
// Usefulness: remove needs one valid known batch id, so a missing, malformed, or foreign id is a
// usage refusal that touches no store (ADR 0205).
test("batch remove requires a valid known batch id", async () => {
  const { base, runsRoot, dir, manifest } = await makeBatchStore();
  try {
    expect((await runRemove(runsRoot, ["remove"])).code).toBe(2);
    const invalid = await runRemove(runsRoot, ["remove", "--batch", "../escape"]);
    expect(invalid.code).toBe(2);
    expect(invalid.err.flat().join("\n")).toContain("Invalid batch id");
    const unknown = await runRemove(runsRoot, ["remove", "--batch", "no-such-batch"]);
    expect(unknown.code).toBe(2);
    expect(unknown.err.flat().join("\n")).toContain("No batch no-such-batch");
    expect(manifest.id).toBe(REMOVE_BATCH_ID);
    await expect(stat(join(dir, "batch.json"))).resolves.toBeDefined();
  } finally {
    await removePath(base);
  }
});
