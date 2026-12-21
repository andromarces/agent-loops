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

// Usefulness: a long record is read from its bounded tail, and a line cut by the tail start is
// dropped, so the read cost does not grow with the file. Not redundant: no other test fills it.
test("a long record is read from a bounded tail", async () => {
  const file = await recordFile();
  const base = 1_700_000_000_000;
  let text = "";
  for (let index = 0; index < 400; index += 1) {
    text += `${base + index} ${process.pid} ${index} ${"9".repeat(20)}\n`;
  }
  appendFileSync(file, text);
  const entries = readProcessEnds({ since: 0, until: base + 1000, limit: 2 });
  expect(entries.map((entry) => entry.pid)).toEqual([398, 399]);
});

// Usefulness: a record written by another process is read here, which is the case the capture
// exists for: the killer need not be the audit's own process. Not redundant: every other test
// records in this process. It starts one child and awaits its close.
test("a record written by another process is read here", async () => {
  await recordFile();
  const moduleUrl = new URL("../../src/lib/process-end-log.mjs", import.meta.url).href;
  const script = `import(${JSON.stringify(moduleUrl)}).then((m) => m.recordProcessEnd({ pid: 4242, status: 128 }))`;
  const child = spawn(process.execPath, ["-e", script], { stdio: "ignore" });
  await once(child, "close");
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
