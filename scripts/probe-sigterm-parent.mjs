#!/usr/bin/env node
// Probe for issue #2325: repeat the exec-tree parent SIGTERM fixture and classify each parent exit.
// The fixture is the one of startSigTermParent() in tests/lib/exec-tree.test.mjs. One invocation runs
// every arm: each source against each busy-process count, then one forced-order arm. A repeat that
// hangs or fails its setup is a separate outcome, never a parent exit.
//
// Usage:
//   node scripts/probe-sigterm-parent.mjs \
//     --source branch-a=src/lib/exec.mjs [--source prefix=path/src/lib/exec.mjs] \
//     --busy 0,cpus-1,cpus,2cpus --repeats 60 --parallel 8 --timing-off-share 25 \
//     --arm-budget-seconds 240 --repeat-timeout-ms 20000 --forced-repeats 20 --proof-repeats 1
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { cpus, release, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";

const FORCED_BLOCK_MS = 50;

const delay = (ms) => new Promise((done) => setTimeout(done, ms));

function parseBusy(token) {
  const count = cpus().length;
  const named = { "cpus-1": Math.max(0, count - 1), cpus: count, "2cpus": count * 2 };
  if (token in named) return named[token];
  const value = Number(token);
  if (!Number.isInteger(value) || value < 0)
    throw new Error("busy count is not a number: " + token);
  return value;
}

function parseArgs(argv) {
  const options = {
    sources: [],
    busy: [0],
    repeats: 60,
    parallel: 8,
    timingOffShare: 25,
    armBudgetSeconds: 240,
    repeatTimeoutMs: 20000,
    forcedRepeats: 0,
    proofRepeats: 0,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const name = argv[index];
    const value = argv[index + 1];
    const take = () => {
      index += 1;
      return value;
    };
    switch (name) {
      case "--source": {
        const text = take();
        const at = text.indexOf("=");
        if (at <= 0) throw new Error("source is not name=path: " + text);
        options.sources.push({ name: text.slice(0, at), exec: resolve(text.slice(at + 1)) });
        break;
      }
      case "--busy":
        options.busy = take().split(",").map(parseBusy);
        break;
      case "--repeats":
        options.repeats = Number(take());
        break;
      case "--parallel":
        options.parallel = Number(take());
        break;
      case "--timing-off-share":
        options.timingOffShare = Number(take());
        break;
      case "--arm-budget-seconds":
        options.armBudgetSeconds = Number(take());
        break;
      case "--repeat-timeout-ms":
        options.repeatTimeoutMs = Number(take());
        break;
      case "--forced-repeats":
        options.forcedRepeats = Number(take());
        break;
      case "--proof-repeats":
        options.proofRepeats = Number(take());
        break;
      default:
        throw new Error("unknown argument: " + name);
    }
  }
  if (options.sources.length === 0) throw new Error("at least one --source is required");
  return options;
}

async function readPid(file) {
  const pid = Number(await readFile(file, "utf8").catch(() => ""));
  return Number.isInteger(pid) && pid > 0 ? pid : undefined;
}

function endProcess(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // A pid that ended needs no kill.
  }
}

function exited(child) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((done) => child.once("exit", done).once("error", done));
}

async function stopBusy(busy) {
  for (const child of busy) endProcess(child.pid);
  await Promise.all(busy.map(exited));
}

function startBusy(count) {
  const busy = [];
  for (let index = 0; index < count; index += 1) {
    busy.push(spawn(process.execPath, ["-e", "for(;;){}"], { stdio: "ignore" }));
  }
  return busy;
}

async function readTiming(file) {
  const text = await readFile(file, "utf8").catch(() => "");
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

// Repeats the startSigTermParent() fixture once. Returns { kind: "exit", code, signal, timing } or
// { kind: "setup-failed" | "timeout" }. Every recorded pid and the directory are removed first.
async function runRepeat({ source, timing, forcedBlockMs, proofExitZero, root, timeoutMs }) {
  const dir = await mkdtemp(join(root, "repeat-"));
  const treeFile = join(dir, "tree.pid");
  const sleepFile = join(dir, "sleep.pid");
  const childFile = join(dir, "child.pid");
  const orphanFile = join(dir, "orphan.txt");
  const timingFile = join(dir, "timing.json");
  const childScript = join(dir, "child.mjs");
  const parentScript = join(dir, "parent.mjs");
  let runner;
  let runnerExit;
  const outcome = { kind: "setup-failed", timing: Boolean(timing) };
  try {
    const treeCommand =
      "sleep 60 & echo $! > " +
      JSON.stringify(sleepFile) +
      "; sleep 1; echo ORPHAN > " +
      JSON.stringify(orphanFile) +
      "; wait";
    await writeFile(
      childScript,
      [
        'import { spawn } from "node:child_process";',
        'import { writeFileSync } from "node:fs";',
        "writeFileSync(" + JSON.stringify(childFile) + ", String(process.pid));",
        'const tree = spawn("/bin/sh", ["-c", ' +
          JSON.stringify(treeCommand) +
          '], { detached: true, stdio: "ignore" });',
        "writeFileSync(" + JSON.stringify(treeFile) + ", String(tree.pid));",
        "setInterval(() => {}, 1000);",
      ].join("\n"),
    );
    await writeFile(
      parentScript,
      [
        "import { exec } from " + JSON.stringify(pathToFileURL(source.exec).href) + ";",
        "exec(process.execPath, [" +
          JSON.stringify(childScript) +
          "], { treeEnd: true }).catch(() => {});",
        proofExitZero ? 'process.on("SIGTERM", () => process.exit(0));' : "",
      ]
        .filter(Boolean)
        .join("\n"),
    );
    const env = { ...process.env };
    if (timing) env.AGENT_LOOP_PROBE_TREE_TIMING_FILE = timingFile;
    if (forcedBlockMs > 0) env.AGENT_LOOP_PROBE_FORCE_BLOCK_MS = String(forcedBlockMs);
    runner = spawn(process.execPath, [parentScript], { stdio: "ignore", env });
    runnerExit = new Promise((done) =>
      runner.once("exit", (code, signal) => done({ code, signal })),
    );
    const readyUntil = Date.now() + timeoutMs;
    let ready = false;
    while (Date.now() < readyUntil) {
      const [tree, sleep, child] = await Promise.all([
        readPid(treeFile),
        readPid(sleepFile),
        readPid(childFile),
      ]);
      if (tree !== undefined && sleep !== undefined && child !== undefined) {
        ready = true;
        break;
      }
      await delay(25);
    }
    if (!ready) return outcome;
    runner.kill("SIGTERM");
    const exit = await Promise.race([runnerExit, delay(timeoutMs).then(() => null)]);
    if (exit === null) {
      outcome.kind = "timeout";
      return outcome;
    }
    outcome.kind = "exit";
    outcome.code = exit.code;
    outcome.signal = exit.signal;
    if (timing) outcome.timingRecord = await readTiming(timingFile);
    return outcome;
  } finally {
    endProcess(runner?.pid);
    if (runnerExit) await Promise.race([runnerExit, delay(1000)]);
    // Two rounds: a process that recorded its pid during the first round is ended too.
    for (let round = 0; round < 2; round += 1) {
      const recorded = await Promise.all([treeFile, sleepFile, childFile].map(readPid));
      for (const pid of recorded) endProcess(pid);
      await delay(150);
    }
    await rm(dir, { recursive: true, force: true });
  }
}

async function runPool(items, bound, worker) {
  const results = Array.from({ length: items.length });
  let next = 0;
  const lanes = Array.from({ length: Math.max(1, Math.min(bound, items.length)) }, async () => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(lanes);
  return results;
}

function median(values) {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

const total = { repeats: 0 };

function printArm(arm, records) {
  const groups = new Map();
  for (const record of records) {
    const timing = record.timing ? "on" : "off";
    const key =
      record.kind === "exit"
        ? [
            arm.label,
            arm.source.name,
            process.version,
            arm.busy,
            timing,
            "exit=" + record.code,
            "signal=" + record.signal,
          ].join("|")
        : [
            arm.label,
            arm.source.name,
            process.version,
            arm.busy,
            timing,
            "outcome=" + record.kind,
          ].join("|");
    const group = groups.get(key) ?? { arm, record, timing, count: 0, timings: [], raws: [] };
    group.count += 1;
    if (
      record.kind === "exit" &&
      timing === "on" &&
      typeof record.timingRecord?.treeEndToResendMs === "number"
    ) {
      group.timings.push(record.timingRecord.treeEndToResendMs);
    }
    if (record.kind === "exit" && record.signal === null && group.raws.length < 10) {
      group.raws.push({ record, index: records.indexOf(record) });
    }
    groups.set(key, group);
  }
  for (const group of groups.values()) {
    const head =
      "OUTCOME arm=" +
      group.arm.label +
      " source=" +
      group.arm.source.name +
      " node=" +
      process.version +
      " busy=" +
      group.arm.busy +
      " timing=" +
      group.timing;
    const body =
      group.record.kind === "exit"
        ? " exit=" + group.record.code + " signal=" + group.record.signal
        : " outcome=" + group.record.kind;
    let line = head + body + " count=" + group.count;
    if (group.timings.length > 0) {
      line +=
        " treeEndToResendMs min=" +
        Math.min(...group.timings) +
        " median=" +
        median(group.timings) +
        " max=" +
        Math.max(...group.timings);
    }
    console.log(line);
    for (const raw of group.raws) {
      const timingRecord = raw.record.timingRecord ?? {};
      console.log(
        "RAW arm=" +
          group.arm.label +
          " source=" +
          group.arm.source.name +
          " repeat=" +
          raw.index +
          " exit=" +
          raw.record.code +
          " signal=" +
          raw.record.signal +
          " timing=" +
          group.timing +
          " treeEndToResendMs=" +
          String(timingRecord.treeEndToResendMs) +
          " treeEndedAt=" +
          String(timingRecord.treeEndedAt) +
          " resentAt=" +
          String(timingRecord.resentAt),
      );
    }
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const root = await mkdtemp(join(tmpdir(), "probe-sigterm-"));
  console.log(
    "PROBE platform=" +
      process.platform +
      " release=" +
      release() +
      " node=" +
      process.version +
      " cpus=" +
      cpus().length,
  );
  const osRelease = await readFile("/etc/os-release", "utf8").catch(() => "");
  const image = osRelease.split("\n").find((line) => line.startsWith("PRETTY_NAME="));
  console.log(
    "PROBE runnerImage=" +
      (image ? image.slice("PRETTY_NAME=".length) : "unknown") +
      " imageOS=" +
      (process.env.ImageOS ?? "unset") +
      " imageVersion=" +
      (process.env.ImageVersion ?? "unset"),
  );
  const arms = [];
  for (const source of options.sources) {
    for (const busy of options.busy) {
      arms.push({
        label: "normal",
        source,
        busy,
        timingOffShare: options.timingOffShare,
        repeats: options.repeats,
      });
    }
  }
  if (options.forcedRepeats > 0) {
    arms.push({
      label: "forced",
      source: options.sources[0],
      busy: 0,
      timingOffShare: 0,
      repeats: options.forcedRepeats,
      forcedBlockMs: FORCED_BLOCK_MS,
    });
  }
  if (options.proofRepeats > 0) {
    arms.push({
      label: "proof",
      source: options.sources[0],
      busy: 0,
      timingOffShare: 0,
      repeats: options.proofRepeats,
      proofExitZero: true,
    });
  }
  let defect = false;
  try {
    for (const arm of arms) {
      const busy = startBusy(arm.busy);
      const started = performance.now();
      const budgetMs = options.armBudgetSeconds * 1000;
      const records = await runPool(
        Array.from({ length: arm.repeats }, (_, index) => ({
          index,
          timing: (index * 100) / Math.max(1, arm.repeats) >= arm.timingOffShare,
        })),
        options.parallel,
        async (item) => {
          if (performance.now() - started > budgetMs)
            return { kind: "budget-skipped", timing: item.timing };
          const record = await runRepeat({
            source: arm.source,
            timing: item.timing,
            forcedBlockMs: arm.forcedBlockMs ?? 0,
            proofExitZero: arm.proofExitZero ?? false,
            root,
            timeoutMs: options.repeatTimeoutMs,
          });
          total.repeats += 1;
          return record;
        },
      );
      await stopBusy(busy);
      printArm(arm, records);
      if (!records.some((record) => record.kind === "exit")) {
        defect = true;
        console.log(
          "PROBE_DEFECT arm=" +
            arm.label +
            " source=" +
            arm.source.name +
            " busy=" +
            arm.busy +
            " has no parent exit",
        );
      }
      const counts = {};
      for (const record of records) {
        const key =
          record.kind === "exit" ? "exit " + record.code + " " + record.signal : record.kind;
        counts[key] = (counts[key] ?? 0) + 1;
      }
      console.log(
        "ARM arm=" +
          arm.label +
          " source=" +
          arm.source.name +
          " node=" +
          process.version +
          " busy=" +
          arm.busy +
          " repeats=" +
          arm.repeats +
          " counts=" +
          JSON.stringify(counts),
      );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  console.log("PROBE_TOTAL repeats=" + total.repeats);
  if (defect) process.exitCode = 1;
}

await main();
