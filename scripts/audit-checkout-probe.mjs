// Temporary probe for issue #2419. It is added by a probe commit and removed by its revert.
// Dense mode reads the real audit checkout functions on unchanged work trees. Mixed and shard
// modes repeat the full Windows shard, and mixed mode runs dense readers beside it.
import { execFileSync, spawn, spawnSync } from "node:child_process";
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
const logDir = () => process.env.AUDIT_PROBE_LOG_DIR ?? tmpdir();

function runGit(args, cwd) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function makeCheckout(workers) {
  const root = mkdtempSync(join(tmpdir(), "audit-mixed-"));
  const repo = join(root, "repo");
  mkdirSync(repo, { recursive: true });
  runGit(["init", "-q"], repo);
  runGit(["config", "user.name", "probe"], repo);
  runGit(["config", "user.email", "probe@example.com"], repo);
  runGit(["config", "core.autocrlf", "false"], repo);
  writeFileSync(join(repo, "init.txt"), "init\n");
  runGit(["add", "init.txt"], repo);
  runGit(["commit", "-q", "-m", "init"], repo);
  const revision = runGit(["rev-parse", "HEAD"], repo).trim();
  const workTrees = [];
  for (let index = 0; index < workers; index += 1) {
    const workTree = join(root, `wt-${index}`);
    runGit(["worktree", "add", "--detach", workTree, revision], repo);
    workTrees.push(workTree);
  }
  return { root, revision, workTrees };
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
  const trace = process.argv.includes("--trace");
  const { revision, workTrees } = makeCheckout(workers);
  const deadline = Date.now() + minutes * 60_000;
  const children = workTrees.map((workTree) => {
    const child = spawn(
      process.execPath,
      [script, "dense-worker", workTree, revision, String(deadline)],
      {
        env: { ...process.env, AUDIT_PROBE_TRACE: trace ? "1" : "0" },
        stdio: ["ignore", "ignore", "ignore"],
      },
    );
    return new Promise((resolve) => child.on("close", resolve));
  });
  await Promise.all(children);
  summarize();
}

function runOnce(logFile, extraArgs) {
  return new Promise((resolve) => {
    const out = createWriteStream(logFile);
    const child = spawn("pnpm", ["exec", "vp", "test", "run", ...extraArgs], {
      cwd: process.cwd(),
      env: process.env,
      shell: process.platform === "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.pipe(out);
    child.stderr.pipe(out);
    child.on("error", (err) => out.end(() => resolve(`spawn error: ${err.message}`)));
    child.on("close", (code) => out.end(() => resolve(code ?? 1)));
  });
}

function recordTestFailure(roundLog, round, exitCode) {
  if (!existsSync(roundLog)) return;
  const lines = readFileSync(roundLog, "utf8")
    .split(/\r?\n/)
    .filter((line) => /FAIL |AssertionError|× |Test Files|Tests /.test(line))
    .slice(0, 80);
  record({ type: "test-failure", round, exitCode, lines });
}

async function loopShard(deadline) {
  const rounds = join(logDir(), "rounds");
  mkdirSync(rounds, { recursive: true });
  let round = 0;
  while (Date.now() < deadline) {
    round += 1;
    const roundLog = join(rounds, `shard-${process.pid}-${round}.log`);
    const exitCode = await runOnce(roundLog, ["--shard=4/5"]);
    record({ type: "shard-round", round, exitCode });
    if (exitCode !== 0) recordTestFailure(roundLog, round, exitCode);
    try {
      unlinkSync(roundLog);
    } catch {
      // A missing round log changes no result.
    }
  }
  return round;
}

async function mixed() {
  const readers = Number(value("--readers", "2"));
  const minutes = Number(value("--minutes", "22"));
  const { revision, workTrees } = makeCheckout(readers);
  const deadline = Date.now() + minutes * 60_000;
  const children = workTrees.map((workTree) => {
    const child = spawn(
      process.execPath,
      [script, "dense-worker", workTree, revision, String(deadline)],
      {
        env: { ...process.env, AUDIT_PROBE_TRACE: "0" },
        stdio: ["ignore", "ignore", "ignore"],
      },
    );
    return new Promise((resolve) => child.on("close", resolve));
  });
  const rounds = await loopShard(deadline);
  await Promise.all(children);
  record({ type: "probe-summary", mode: "mixed", rounds });
  summarize();
}

async function shard() {
  const minutes = Number(value("--minutes", "22"));
  const rounds = await loopShard(Date.now() + minutes * 60_000);
  record({ type: "probe-summary", mode: "shard", rounds });
  summarize();
}

function securityWindow(anchorMs) {
  if (process.platform !== "win32") return { skipped: "not Windows" };
  const script = `$ErrorActionPreference="Continue"
$start=[datetime]::UnixEpoch.AddMilliseconds(${anchorMs - 5000})
$end=[datetime]::UnixEpoch.AddMilliseconds(${anchorMs + 5000})
try {
  Get-WinEvent -FilterHashtable @{LogName="Security"; Id=4688,4689; StartTime=$start; EndTime=$end} -ErrorAction Stop | ForEach-Object {
    $x=[xml]$_.ToXml()
    $d=@{}
    foreach ($item in $x.Event.EventData.Data) { $d[$item.Name]=$item."#text" }
    $new=$d["NewProcessName"]
    $proc=$d["ProcessName"]
    if (($new -match "git\\.exe|taskkill\\.exe|node\\.exe") -or ($proc -match "git\\.exe|taskkill\\.exe|node\\.exe")) {
      [pscustomobject]@{id=$_.Id; time=$_.TimeCreated.ToString("o"); newPid=$d["NewProcessId"]; parentPid=$d["ProcessId"]; newName=$new; status=$d["Status"]} | ConvertTo-Json -Compress
    }
  }
} catch { Write-Output ("security read failed: " + $_.Exception.Message) }`;
  try {
    const result = spawnSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", script],
      { encoding: "utf8", timeout: 20_000 },
    );
    if (result.error) return { error: String(result.error.message ?? result.error) };
    return {
      exitCode: result.status,
      lines: String(result.stdout ?? "")
        .split(/\r?\n/)
        .filter(Boolean)
        .slice(0, 40),
      stderr: String(result.stderr ?? "").slice(0, 1000),
    };
  } catch (err) {
    return { error: String(err?.message ?? err) };
  }
}

function normalAnswer(args, exitCode) {
  if (exitCode !== 1) return false;
  const [first, second] = args ?? [];
  if (first === "merge-base" && second === "--is-ancestor") return true;
  if (first === "config" && (args.includes("--get") || args.includes("--get-all"))) return true;
  if (first === "rev-parse" && args.includes("--verify")) return true;
  return false;
}

function summarize() {
  const dir = logDir();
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
  const gitFailures = [];
  const gitChildren = [];
  const kills = [];
  const taskkills = [];
  let rounds = 0;
  for (const entry of records) {
    if (entry.type === "git-call-counts") {
      for (const [command, count] of Object.entries(entry.counts ?? {})) {
        calls[command] = (calls[command] ?? 0) + count;
      }
    } else if (entry.type === "git-failure") {
      failures[`${entry.args?.[0]} exit ${entry.exitCode}`] =
        (failures[`${entry.args?.[0]} exit ${entry.exitCode}`] ?? 0) + 1;
      gitFailures.push(entry);
    } else if (entry.type === "git-child") {
      gitChildren.push(entry);
    } else if (entry.type === "kill") {
      kills.push(entry);
    } else if (entry.type === "taskkill") {
      taskkills.push(entry);
    } else if (entry.type === "read-result") {
      results[entry.result] = (results[entry.result] ?? 0) + 1;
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
    } else if (entry.type === "shard-round") {
      rounds += 1;
    }
  }
  const silent = gitFailures.filter(
    (entry) =>
      !normalAnswer(entry.args, entry.exitCode) &&
      (entry.stdoutBytes ?? 0) === 0 &&
      (entry.stderrBytes ?? 0) === 0,
  );
  const joined = [];
  let matched = 0;
  for (const failure of silent) {
    const at = Date.parse(failure.at);
    const child = gitChildren.find(
      (entry) =>
        JSON.stringify(entry.args) === JSON.stringify(failure.args) &&
        Math.abs((entry.endedAt ?? 0) - at) <= 5000,
    );
    const anchor = child?.endedAt ?? at;
    const nearKills = kills.filter((entry) => {
      const killAt = Date.parse(entry.at);
      return killAt <= anchor && anchor - killAt <= 5000;
    });
    const nearTaskkills = taskkills.filter((entry) => {
      const killAt = Date.parse(entry.at);
      const namesPid =
        child?.gitPid !== undefined && child?.gitPid !== null
          ? `${entry.stdout}${entry.stderr}`.includes(String(child.gitPid))
          : false;
      return namesPid || (killAt <= anchor && anchor - killAt <= 5000);
    });
    if (nearKills.length > 0 || nearTaskkills.length > 0) matched += 1;
    joined.push({
      failure,
      child: child ?? null,
      kills: nearKills,
      taskkills: nearTaskkills,
      ...(joined.length < 5 ? { security: securityWindow(anchor) } : {}),
    });
  }
  console.log("=== probe summary ===");
  console.log("shard rounds:", rounds);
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
  console.log(
    "kills by source:",
    JSON.stringify(
      kills.reduce((out, entry) => {
        out[entry.source] = (out[entry.source] ?? 0) + 1;
        return out;
      }, {}),
    ),
  );
  console.log(
    "kills whose target had already exited:",
    kills.filter((entry) => entry.targetSeenExited === true).length,
  );
  console.log(
    "silent Git failures by exit code:",
    JSON.stringify(
      silent.reduce((out, entry) => {
        out[entry.exitCode] = (out[entry.exitCode] ?? 0) + 1;
        return out;
      }, {}),
    ),
  );
  console.log("silent Git failures that match a kill:", matched);
  console.log("=== joined records, capped at 100 ===");
  for (const item of joined.slice(0, 100)) console.log(JSON.stringify(item));
}

const mode = process.argv[2];
if (mode === "dense") await dense();
else if (mode === "dense-worker")
  await denseWorker(process.argv[3], process.argv[4], Number(process.argv[5]));
else if (mode === "mixed") await mixed();
else if (mode === "shard") await shard();
else if (mode === "summarize") summarize();
else {
  console.error(
    "usage: audit-checkout-probe.mjs dense|mixed|shard [--workers n] [--readers n] [--minutes n] [--trace]",
  );
  process.exit(2);
}
