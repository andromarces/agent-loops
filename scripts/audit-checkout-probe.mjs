// Temporary probe for issue #2419. It is added by a probe commit and removed by its revert.
// Dense mode reads the real audit checkout functions on unchanged work trees. Repeat mode runs
// the two recorded test files in parallel. Every record goes to a log outside the checkout.
import { execFileSync, spawn } from "node:child_process";
import {
  appendFileSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readAuditCheckout, readAuditCheckoutAfterReview } from "../src/batch/audit-store.mjs";

const script = fileURLToPath(import.meta.url);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const record = (entry) => {
  const file = process.env.AUDIT_PROBE_LOG;
  if (!file) return;
  appendFileSync(
    file,
    `${JSON.stringify({ at: new Date().toISOString(), pid: process.pid, ...entry })}\n`,
  );
};
const value = (name, fallback) => {
  const index = process.argv.indexOf(name);
  return index === -1 ? fallback : process.argv[index + 1];
};
const flag = (name) => process.argv.includes(name);

function runGit(args, cwd) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function readDetail(result) {
  if (result.kind === "changed-head") return { head: result.head, revision: result.revision };
  if (result.kind === "dirty") return { paths: result.paths };
  if (result.kind === "failed") {
    return {
      head: { exitCode: result.head?.exitCode, timedOut: result.head?.timedOut },
      status: { exitCode: result.status?.exitCode, timedOut: result.status?.timedOut },
    };
  }
  return {};
}

async function denseWorker(workTree, revision, deadline) {
  let reads = 0;
  let iterations = 0;
  const results = new Map();
  while (Date.now() < deadline) {
    iterations += 1;
    const after = iterations % 2 === 0;
    const read = after ? readAuditCheckoutAfterReview : readAuditCheckout;
    const name = after ? "after-review" : "plain";
    let result;
    try {
      result = await read(workTree, revision);
    } catch (err) {
      record({ type: "read-error", read: name, message: String(err?.message ?? err) });
      continue;
    }
    reads += 1;
    results.set(result.kind, (results.get(result.kind) ?? 0) + 1);
    if (result.kind === "frozen") continue;
    record({ type: "read-result", read: name, result: result.kind, ...readDetail(result) });
    if (result.kind === "dirty") {
      try {
        const porcelain = runGit(["status", "--porcelain"], workTree).split(/\r?\n/);
        record({ type: "false-dirty", porcelain });
      } catch (err) {
        record({ type: "false-dirty", porcelainError: String(err?.message ?? err) });
      }
    }
    for (const delay of [0, 100, 250, 1000]) {
      if (delay > 0) await sleep(delay);
      let again;
      try {
        again = await read(workTree, revision);
      } catch (err) {
        again = { kind: "error", message: String(err?.message ?? err) };
      }
      record({ type: "read-diagnostic", delay, result: again.kind });
    }
  }
  record({
    type: "worker-summary",
    mode: "dense",
    reads,
    iterations,
    results: Object.fromEntries(results),
  });
}

async function dense() {
  const workers = Number(value("--workers", "6"));
  const minutes = Number(value("--minutes", "20"));
  const trace = flag("--trace");
  const root = mkdtempSync(join(tmpdir(), "audit-dense-"));
  const repo = join(root, "repo");
  const logs = join(root, "logs");
  const traces = join(root, "traces");
  mkdirSync(repo, { recursive: true });
  mkdirSync(logs, { recursive: true });
  mkdirSync(traces, { recursive: true });
  runGit(["init", "-q"], repo);
  runGit(["config", "user.name", "probe"], repo);
  runGit(["config", "user.email", "probe@example.com"], repo);
  runGit(["config", "core.autocrlf", "false"], repo);
  writeFileSync(join(repo, "init.txt"), "init\n");
  runGit(["add", "init.txt"], repo);
  runGit(["commit", "-q", "-m", "init"], repo);
  const revision = runGit(["rev-parse", "HEAD"], repo).trim();
  const deadline = Date.now() + minutes * 60_000;
  const children = [];
  for (let index = 0; index < workers; index += 1) {
    const workTree = join(root, `wt-${index}`);
    runGit(["worktree", "add", "--detach", workTree, revision], repo);
    const log = join(logs, `worker-${index}.log`);
    const child = spawn(
      process.execPath,
      [script, "dense-worker", workTree, revision, String(deadline)],
      {
        env: {
          ...process.env,
          AUDIT_PROBE_LOG: log,
          AUDIT_PROBE_TRACE: trace ? "1" : "0",
          AUDIT_PROBE_TRACE_DIR: traces,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const out = createWriteStream(join(logs, `worker-${index}.out.log`));
    child.stdout.pipe(out);
    child.stderr.pipe(out);
    children.push(new Promise((resolve) => child.on("close", resolve)));
  }
  await Promise.all(children);
  summarize(logs);
}

async function repeatWorker(deadline, id) {
  let rounds = 0;
  while (Date.now() < deadline) {
    rounds += 1;
    const roundLog = join(tmpdir(), `audit-round-${process.pid}-${rounds}.log`);
    const code = await runTestOnce(roundLog);
    if (code !== 0) {
      const text = existsSync(roundLog) ? readFileSync(roundLog, "utf8") : "";
      const lines = text
        .split(/\r?\n/)
        .filter((line) => /FAIL |AssertionError|× |Test Files|Tests /.test(line))
        .slice(0, 80);
      record({ type: "test-failure", worker: id, round: rounds, exitCode: code, lines });
    }
    try {
      unlinkSync(roundLog);
    } catch {
      // A missing round log changes no result.
    }
  }
  record({ type: "worker-summary", mode: "repeat", worker: id, rounds });
}

function runTestOnce(logFile) {
  return new Promise((resolve) => {
    const out = createWriteStream(logFile);
    const child = spawn(
      "pnpm",
      [
        "exec",
        "vp",
        "test",
        "run",
        "tests/batch/audit.test.mjs",
        "tests/lib/evidence/shared-git.test.mjs",
      ],
      {
        cwd: process.cwd(),
        env: process.env,
        shell: process.platform === "win32",
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    child.stdout.pipe(out);
    child.stderr.pipe(out);
    child.on("error", (err) => {
      out.end(() => resolve(`spawn error: ${err.message}`));
    });
    child.on("close", (code) => {
      out.end(() => resolve(code ?? 1));
    });
  });
}

async function repeat() {
  const workers = Number(value("--workers", "2"));
  const minutes = Number(value("--minutes", "20"));
  const root = mkdtempSync(join(tmpdir(), "audit-repeat-"));
  const logs = join(root, "logs");
  mkdirSync(logs, { recursive: true });
  const deadline = Date.now() + minutes * 60_000;
  const children = [];
  for (let index = 0; index < workers; index += 1) {
    const child = spawn(
      process.execPath,
      [script, "repeat-worker", String(deadline), String(index)],
      {
        env: { ...process.env, AUDIT_PROBE_LOG: join(logs, `repeat-${index}.log`) },
        stdio: ["ignore", "inherit", "inherit"],
      },
    );
    children.push(new Promise((resolve) => child.on("close", resolve)));
  }
  await Promise.all(children);
  summarize(logs);
}

function summarize(dir) {
  const records = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".log")) continue;
    for (const line of readFileSync(join(dir, name), "utf8").split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        records.push(JSON.parse(line));
      } catch {
        // A torn line from a parallel writer is not a record.
      }
    }
  }
  const calls = {};
  const failures = {};
  const results = {};
  const diagnostics = new Map();
  const tests = new Map();
  const raw = [];
  for (const entry of records) {
    if (entry.type === "git-call-counts") {
      for (const [command, count] of Object.entries(entry.counts ?? {})) {
        calls[command] = (calls[command] ?? 0) + count;
      }
    } else if (entry.type === "git-failure") {
      const key = `${entry.args?.[0]} exit ${entry.exitCode}`;
      failures[key] = (failures[key] ?? 0) + 1;
      raw.push(entry);
    } else if (entry.type === "read-result") {
      results[entry.result] = (results[entry.result] ?? 0) + 1;
      raw.push(entry);
    } else if (entry.type === "read-diagnostic") {
      const key = `${entry.delay}ms`;
      const item = diagnostics.get(key) ?? { frozen: 0, total: 0 };
      item.total += 1;
      if (entry.result === "frozen") item.frozen += 1;
      diagnostics.set(key, item);
    } else if (entry.type === "test-failure") {
      for (const line of entry.lines ?? []) {
        const match = /FAIL (.*)/.exec(line);
        if (match) tests.set(match[1].trim(), (tests.get(match[1].trim()) ?? 0) + 1);
      }
      raw.push(entry);
    }
  }
  console.log("=== probe summary ===");
  console.log("git calls by command:", JSON.stringify(calls));
  console.log("git failures by command and exit:", JSON.stringify(failures));
  console.log("reads by result:", JSON.stringify(results));
  console.log(
    "diagnostic repeats:",
    JSON.stringify(
      Object.fromEntries(
        [...diagnostics].map(([delay, item]) => [delay, `${item.frozen}/${item.total} frozen`]),
      ),
    ),
  );
  console.log("failed tests:", JSON.stringify(Object.fromEntries(tests)));
  console.log("=== raw records, capped at 200 ===");
  for (const entry of raw.slice(0, 200)) console.log(JSON.stringify(entry));
}

const mode = process.argv[2];
if (mode === "dense") await dense();
else if (mode === "dense-worker") {
  await denseWorker(process.argv[3], process.argv[4], Number(process.argv[5]));
} else if (mode === "repeat") await repeat();
else if (mode === "repeat-worker") {
  await repeatWorker(Number(process.argv[3]), Number(process.argv[4]));
} else {
  console.error(
    "usage: audit-checkout-probe.mjs dense|repeat [--workers n] [--minutes n] [--trace]",
  );
  process.exit(2);
}
