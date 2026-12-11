import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { removePath, trackedTempDir } from "../fs-helpers.mjs";
import {
  BODY_LOCK_LOG_FILE,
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

const holder = {
  repo: "owner/repo",
  number: 7,
  pid: 1234,
  startTime: "linux-proc:1:b:2",
  nonce: "n",
};

// Usefulness: acceptance (#2268) — one rotation bounds the event log, so a busy body lock cannot
// grow one file without limit while the latest events stay readable.
// In process: a small cap and one pre-filled log file make the rotation observable in one call.
test("the event log rotates once when it reaches its size cap", async () => {
  const ctx = await setup();
  const file = bodyLockLogFile();
  expect(file).toBe(join(ctx.root, BODY_LOCK_LOG_FILE));
  await writeFile(file, "x".repeat(200), "utf8");
  recordBodyLockEvent("acquired", holder, { maxBytes: 100 });
  expect(await readFile(`${file}.1`, "utf8")).toHaveLength(200);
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

// Usefulness: acceptance (#2268) — a failed event write warns and never throws, so traceability
// cannot fail an edit or a wrapper.
// In process: the log path is a directory, which makes every append fail.
test("a failed event log write warns and never throws", async () => {
  const ctx = await setup();
  await mkdir(join(ctx.root, BODY_LOCK_LOG_FILE));
  const warnings = [];
  vi.spyOn(console, "error").mockImplementation((line) => warnings.push(String(line)));
  expect(() => recordBodyLockEvent("released", holder)).not.toThrow();
  expect(warnings.join("\n")).toMatch(/body lock event log not written/);
});

// Usefulness: acceptance (#2268) — every line holds the same seven fields, so a reader can parse
// the log without a schema version and no body or command text can enter it.
// In process: the writer is called with the holder fields only.
test("one event line holds exactly the documented fields", async () => {
  await setup();
  recordBodyLockEvent("acquired", holder);
  const [line] = (await readFile(bodyLockLogFile(), "utf8")).trim().split("\n");
  expect(Object.keys(JSON.parse(line))).toEqual([
    "time",
    "event",
    "repo",
    "number",
    "pid",
    "startTime",
    "nonce",
  ]);
});
