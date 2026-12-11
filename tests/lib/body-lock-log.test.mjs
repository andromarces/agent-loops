import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { removePath, trackedTempDir } from "../fs-helpers.mjs";
import { deadPid } from "../process-helpers.mjs";
import { bodyLockFile, holdBodyLock } from "../../src/lib/body-lock.mjs";
import {
  BODY_LOCK_LOG_MAX_BYTES,
  bodyLockLogFile,
  recordBodyLockEvent,
} from "../../src/lib/body-lock-log.mjs";

const ROOT_ENV = "AGENT_LOOP_BODY_LOCKS_ROOT";
const dirs = [];
let savedEnv;
beforeEach(() => {
  savedEnv = process.env[ROOT_ENV];
});
afterEach(async () => {
  vi.restoreAllMocks();
  if (savedEnv === undefined) delete process.env[ROOT_ENV];
  else process.env[ROOT_ENV] = savedEnv;
  for (const dir of dirs.splice(0)) {
    await removePath(dir);
  }
});

async function setup() {
  const root = await trackedTempDir("body-lock-log-", dirs);
  process.env[ROOT_ENV] = root;
  return { root };
}

const holder = () => ({
  lockFile: bodyLockFile("owner/repo", 7),
  repo: "owner/repo",
  number: 7,
  pid: 1234,
  startTime: "linux-proc:1:b:2",
  nonce: "n",
});

function logPath(repo = "owner/repo", number = 7) {
  return bodyLockLogFile(bodyLockFile(repo, number));
}

// Usefulness: acceptance (#2268) — the log is one file per body beside that body's lock file, so
// it cannot be shared or misread across bodies.
// In process: the path is derived from the same hash as the lock file.
test("the log sits beside the lock file with one rotation name", async () => {
  const ctx = await setup();
  const lock = bodyLockFile("owner/repo", 7);
  const file = bodyLockLogFile(lock);
  expect(dirname(file)).toBe(ctx.root);
  expect(basename(file)).toBe(basename(lock).replace(/\.lock$/, ".events.log"));
  expect(file.endsWith(".events.log")).toBe(true);
  expect(`${file}.1`.endsWith(".events.log.1")).toBe(true);
});

// Usefulness: acceptance (#2268) — one rotation bounds the log while a writer holds the lock,
// so a busy body cannot grow the file without limit.
// In process: a pre-filled file at the cap and one held write make the rotation observable.
test("a held write rotates once at the size cap", async () => {
  await setup();
  const file = logPath();
  const old = "x".repeat(BODY_LOCK_LOG_MAX_BYTES);
  await writeFile(file, old, "utf8");
  recordBodyLockEvent("acquired", holder(), { rotate: true });
  expect(await readFile(`${file}.1`, "utf8")).toBe(old);
  const lines = (await readFile(file, "utf8")).trim().split("\n");
  expect(lines).toHaveLength(1);
  expect(JSON.parse(lines[0])).toMatchObject({
    event: "acquired",
    repo: "owner/repo",
    number: 7,
    pid: 1234,
    startTime: "linux-proc:1:b:2",
    nonce: "n",
  });
});

// Usefulness: acceptance (#2268) — a line written outside the lock only appends, so rotation
// never moves a line that the writer does not hold the lock for.
// In process: a pre-filled file at the cap stays in place after an unlocked event.
test("a line written outside the lock does not rotate", async () => {
  await setup();
  const file = logPath();
  const old = "x".repeat(BODY_LOCK_LOG_MAX_BYTES);
  await writeFile(file, old, "utf8");
  recordBodyLockEvent("wait-bound-reached", { ...holder(), nonce: null }, { rotate: false });
  await expect(readFile(`${file}.1`, "utf8")).rejects.toThrow();
  const text = await readFile(file, "utf8");
  expect(text.startsWith(old)).toBe(true);
  expect(text.slice(old.length).trim()).not.toBe("");
});

// Usefulness: acceptance (#2268) — a failed event write warns and never throws, so traceability
// cannot fail an edit or a wrapper.
// In process: the log path is a directory, which makes every append fail.
test("a failed event log write warns and never throws", async () => {
  await setup();
  await mkdir(logPath());
  const warnings = [];
  vi.spyOn(console, "error").mockImplementation((line) => warnings.push(String(line)));
  expect(() => recordBodyLockEvent("released", holder())).not.toThrow();
  expect(warnings.join("\n")).toMatch(/body lock event log not written/);
});

// Usefulness: acceptance (#2268) — every line holds the same documented fields, so a reader can
// parse the log without a schema version and no body or command text can enter it.
// In process: the writer is called with the holder fields only.
test("one event line holds exactly the documented fields", async () => {
  await setup();
  recordBodyLockEvent("acquired", holder());
  const [line] = (await readFile(logPath(), "utf8")).trim().split("\n");
  expect(Object.keys(JSON.parse(line))).toEqual([
    "time",
    "event",
    "repo",
    "number",
    "pid",
    "startTime",
    "nonce",
    "removerPid",
    "reason",
  ]);
});

// Usefulness: acceptance (#2268) — the stale-claim and temp cleanup in state-lock must never
// match or remove the per-body log or its rotation file.
// In process: a stale lock reclaim runs every prune scan beside the log files.
test("stale-lock cleanup leaves the log and rotation file in place", async () => {
  await setup();
  const lock = bodyLockFile("owner/repo", 7);
  const file = bodyLockLogFile(lock);
  const original = '{"event":"old"}\n';
  await writeFile(file, original, "utf8");
  await writeFile(`${file}.1`, original, "utf8");
  await writeFile(
    lock,
    JSON.stringify({ pid: await deadPid(), startedAt: new Date().toISOString(), nonce: "stale" }),
    "utf8",
  );
  const held = await holdBodyLock({
    repo: "owner/repo",
    number: 7,
    waitSeconds: 10,
    signal: new AbortController().signal,
  });
  await held.release();
  expect(await readFile(`${file}.1`, "utf8")).toBe(original);
  expect((await readFile(file, "utf8")).startsWith(original)).toBe(true);
});

// Usefulness: acceptance (#2268) — a rotation on a new holder's acquired line must keep the
// previous holder's acquired, releasing, and released lines in order in the rotation file.
// In process: the current log is filled to the cap between the two holder intervals.
test("a rotation on a new acquisition keeps the previous holder's lines in order", async () => {
  await setup();
  const first = await holdBodyLock({
    repo: "owner/repo",
    number: 7,
    waitSeconds: 10,
    signal: new AbortController().signal,
  });
  await first.release();
  const file = logPath();
  const firstLines = (await readFile(file, "utf8")).trim().split("\n");
  expect(firstLines.map((line) => JSON.parse(line).event)).toEqual([
    "acquired",
    "releasing",
    "released",
  ]);
  await appendFile(file, "x".repeat(BODY_LOCK_LOG_MAX_BYTES), "utf8");
  const second = await holdBodyLock({
    repo: "owner/repo",
    number: 7,
    waitSeconds: 10,
    signal: new AbortController().signal,
  });
  await second.release();
  const rotated = await readFile(`${file}.1`, "utf8");
  expect(rotated.startsWith(`${firstLines.join("\n")}\n`)).toBe(true);
  const current = (await readFile(file, "utf8")).trim().split("\n");
  expect(current.map((line) => JSON.parse(line).event)).toEqual([
    "acquired",
    "releasing",
    "released",
  ]);
});
