import { spawn } from "node:child_process";
import { once } from "node:events";
import { appendFileSync } from "node:fs";
import { mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vite-plus/test";
import {
  PROCESS_END_LOG_ENV,
  formatProcessEnd,
  readProcessEnds,
  recordProcessEnd,
} from "../../src/lib/process-end-log.mjs";
import { removePath } from "../fs-helpers.mjs";

const dirs = [];

afterEach(async () => {
  delete process.env[PROCESS_END_LOG_ENV];
  for (const dir of dirs.splice(0)) await removePath(dir);
});

// Waits for `promise` at most `ms` whole ms and resolves true when it settles, or false on
// expiry. The timer is always cleared, so no bound outlives its wait.
function within(promise, ms) {
  let timer;
  const bound = new Promise((resolve) => {
    timer = setTimeout(() => resolve(false), Math.max(1, Math.floor(ms)));
  });
  return Promise.race([promise.then(() => true), bound]).finally(() => clearTimeout(timer));
}

// Points the opt-in record at a fresh file and returns its path.
async function recordFile() {
  const dir = await mkdtemp(join(tmpdir(), "process-end-log-"));
  dirs.push(dir);
  process.env[PROCESS_END_LOG_ENV] = join(dir, "kills.log");
  return process.env[PROCESS_END_LOG_ENV];
}

// Usefulness: with the opt-in variable unset, nothing is written and nothing is read, so every
// run that does not set it keeps its behavior. Not redundant: it is the only test of that case.
test("an unset record variable writes and reads nothing", async () => {
  delete process.env[PROCESS_END_LOG_ENV];
  const dir = await mkdtemp(join(tmpdir(), "process-end-log-"));
  dirs.push(dir);
  recordProcessEnd({ pid: 4242, status: 128 });
  expect(await readdir(dir)).toEqual([]);
  expect(readProcessEnds()).toEqual([]);
});

// Usefulness: a read keeps only the entries of its window, newest last, at most its limit, so a
// failed read logs what is near it and nothing more. Not redundant: no other test checks the
// window filter or the order.
test("a read keeps the entries of its window, newest last, up to the limit", async () => {
  await recordFile();
  const base = 1_700_000_000_000;
  recordProcessEnd({ pid: 1, status: 0, at: base - 10_000 });
  for (let index = 0; index < 10; index += 1) {
    recordProcessEnd({ pid: 100 + index, status: 128, at: base + index });
  }
  recordProcessEnd({ pid: 2, status: 0, at: base + 10_000 });
  const entries = readProcessEnds({ since: base, until: base + 5000, limit: 4 });
  expect(entries.map((entry) => entry.pid)).toEqual([106, 107, 108, 109]);
  expect(entries.at(-1)).toMatchObject({ at: base + 9, sourcePid: process.pid, status: 128 });
});

// Usefulness: the line bound keeps only the last 64 parsed lines, so the read does not grow with
// a record of many short lines. Not redundant: it fails when the line bound is removed, and the
// byte-bound test below does not exercise it.
test("the line bound keeps the newest lines of a long record", async () => {
  const file = await recordFile();
  const base = 1_700_000_000_000;
  let text = "";
  for (let index = 0; index < 100; index += 1) {
    text += `${base + index} ${process.pid} ${index} 0\n`;
  }
  appendFileSync(file, text);
  const entries = readProcessEnds({ since: 0, until: base + 1000, limit: 100 });
  expect(entries).toHaveLength(64);
  expect(entries[0].pid).toBe(36);
  expect(entries.at(-1).pid).toBe(99);
});

// Usefulness: the byte bound reads only the tail, so an entry before it is not returned and the
// read cost does not grow with the file. Not redundant: it fails when the byte bound is removed,
// and the line-bound test above does not exercise it.
test("the byte bound keeps only the tail of a record with one long line", async () => {
  const file = await recordFile();
  const base = 1_700_000_000_000;
  const line = (pid) => `${base + pid} ${process.pid} ${pid} 0\n`;
  let text = "";
  for (let pid = 0; pid < 10; pid += 1) text += line(pid);
  text += `${"x".repeat(20_000)}\n`;
  for (let pid = 10; pid < 20; pid += 1) text += line(pid);
  appendFileSync(file, text);
  const entries = readProcessEnds({ since: 0, until: base + 1000, limit: 100 });
  expect(entries.map((entry) => entry.pid)).toEqual([10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
});

// Usefulness: a final line without a newline is a partial record of a concurrent writer, so it is
// dropped; a read of it could misstate an exit code (128 for 12). Not redundant: every other test
// writes whole lines only.
test("a final line without a newline is ignored", async () => {
  const file = await recordFile();
  appendFileSync(
    file,
    `1700000000000 ${process.pid} 4242 128\n1700000000001 ${process.pid} 4243 12`,
  );
  const entries = readProcessEnds({ since: 0, until: 1_700_000_001_000, limit: 8 });
  expect(entries.map((entry) => entry.pid)).toEqual([4242]);
});

// Usefulness: a Windows exit status above three digits stays a number, so a capture states the
// exit code and not an error string. Not redundant: no other test uses a large status.
test("a large numeric exit status stays a number", async () => {
  const file = await recordFile();
  appendFileSync(file, `1700000000000 ${process.pid} 4244 3221225794\n`);
  const [entry] = readProcessEnds({ since: 0, until: 1_700_000_001_000, limit: 1 });
  expect(entry.status).toBe(3221225794);
  expect(formatProcessEnd(entry)).toContain("exit 3221225794");
});

// Usefulness: a record written by another process is read here, which is the case the capture
// exists for: the killer need not be the audit's own process. Not redundant: every other test
// records in this process. It starts one child and awaits its close.
test("a record written by another process is read here", async () => {
  await recordFile();
  const moduleUrl = new URL("../../src/lib/process-end-log.mjs", import.meta.url).href;
  const script = `import(${JSON.stringify(moduleUrl)}).then((m) => m.recordProcessEnd({ pid: 4242, status: 128 }))`;
  const child = spawn(process.execPath, ["-e", script], { stdio: "ignore" });
  // One absolute deadline owns the whole wait. Every await below races it, the remaining time is
  // floored to whole ms, and the child is killed on expiry.
  const deadline = Date.now() + 10_000;
  const closed = once(child, "close");
  const remaining = Math.floor(deadline - Date.now());
  // One expiry path: when no whole ms remains, no timer starts, and every expiry kills the child
  // and awaits its close inside the same 5 s final bound before the test fails.
  if (remaining < 1 || !(await within(closed, remaining))) {
    child.kill("SIGKILL");
    await within(closed, 5000);
    throw new Error("the child did not close within its deadline");
  }
  const entries = readProcessEnds({
    since: Date.now() - 60_000,
    until: Date.now() + 1000,
    limit: 1,
  });
  expect(entries).toHaveLength(1);
  expect(entries[0]).toMatchObject({ sourcePid: child.pid, pid: 4242, status: 128 });
});

// Usefulness: one entry is one short line that names the recording pid, the target pid, and the
// result, so a reader can line them up by time. Not redundant: the audit test checks only the
// entries it writes.
test("an entry formats as one short line", () => {
  const line = formatProcessEnd({
    at: Date.UTC(2026, 0, 1, 0, 0, 0, 123),
    sourcePid: 10,
    pid: 20,
    status: 128,
  });
  expect(line).toBe("00:00:00.123 from pid 10 target pid 20 exit 128");
});
