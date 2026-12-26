import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { removePath, trackedTempDir } from "../fs-helpers.mjs";
import { deadPid, processExists } from "../process-helpers.mjs";

// Delays each in-process lock attempt by `ms`, so a test can make one acquisition pass end
// after the wait bound. With `failTableRelease`, the release of the short acquisition lock
// removes the lock and then throws. With `failSlotLock`, an attempt on a slot file throws.
// With `tableQueue` set to a promise, in-process passes take the acquisition lock in turn, so none
// finds it busy. Every spawned wrapper uses the real module.
const slowLock = vi.hoisted(() => ({
  ms: 0,
  failTableRelease: false,
  failSlotLock: false,
  tableQueue: null,
}));
vi.mock("../../src/lib/state-lock.mjs", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    tryStateLock: async (lockFile, ...rest) => {
      await new Promise((resolve) => setTimeout(resolve, slowLock.ms));
      if (slowLock.failSlotLock && !lockFile.endsWith("acquire.lock")) {
        throw new Error("slot lock failed");
      }
      if (slowLock.tableQueue && lockFile.endsWith("acquire.lock")) {
        const turn = slowLock.tableQueue;
        let done;
        slowLock.tableQueue = new Promise((resolve) => (done = resolve));
        await turn;
        const release = await real.tryStateLock(lockFile, ...rest);
        return async () => {
          await release();
          done();
        };
      }
      const release = await real.tryStateLock(lockFile, ...rest);
      if (release && slowLock.failTableRelease && lockFile.endsWith("acquire.lock")) {
        return async () => {
          await release();
          throw new Error("release failed");
        };
      }
      return release;
    },
  };
});

// Lets a test set the CPU count that the in-process module reads.
const hostCpus = vi.hoisted(() => ({ count: null }));
vi.mock("node:os", async (importOriginal) => {
  const real = await importOriginal();
  return { ...real, availableParallelism: () => hostCpus.count ?? real.availableParallelism() };
});

// A command whose run the test ends: the gate records its start and end, and the test resolves it.
const gate = vi.hoisted(() => ({ order: [], pending: new Map() }));
vi.mock("../../src/lib/exec.mjs", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    execBounded: (command, args = [], options) => {
      if (command !== "gate-command") return real.execBounded(command, args, options);
      const id = args[0];
      gate.order.push(`s${id}`);
      return new Promise((resolve) => {
        gate.pending.set(id, () => {
          gate.order.push(`e${id}`);
          resolve({ exitCode: 0, stdout: "", stderr: "" });
        });
      });
    },
  };
});

import { parseTestSlotArgs, runTestSlot } from "../../src/lib/test-slot-cli.mjs";
import { SLOT_LOG_ENV } from "../../src/lib/test-slot-log.mjs";
import { runTestCmd } from "../../src/lib/test-cmd.mjs";
import { holdTestSlot } from "../../src/lib/test-slot.mjs";
import { tryStateLock } from "../../src/lib/state-lock.mjs";

const CLI = fileURLToPath(new URL("../../src/cli.mjs", import.meta.url));
const SLOT_ENV = [
  "AGENT_LOOP_TEST_SLOTS_ROOT",
  "AGENT_LOOP_TEST_SLOTS",
  "AGENT_LOOP_TEST_SLOT_WAIT",
  "AGENT_LOOP_TEST_SLOT_HELD",
  SLOT_LOG_ENV,
];

const dirs = [];
// Captured per test, after the file isolation has unset an inherited root pin, so the restore never reinstates it (issue #1022).
let savedEnv;
beforeEach(() => {
  savedEnv = Object.fromEntries(SLOT_ENV.map((name) => [name, process.env[name]]));
});
afterEach(async () => {
  hostCpus.count = null;
  slowLock.ms = 0;
  slowLock.failTableRelease = false;
  slowLock.failSlotLock = false;
  slowLock.tableQueue = null;
  gate.order.length = 0;
  gate.pending.clear();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
  for (const dir of dirs.splice(0)) {
    await removePath(dir);
  }
});

// A work directory with a slot root inside it. Commands are script files in the work
// directory, so no command text needs quoting inside a shell argument.
async function setup(scripts = {}) {
  const cwd = await trackedTempDir("test-slot-", dirs);
  for (const [name, body] of Object.entries(scripts)) {
    await writeFile(join(cwd, name), body, "utf8");
  }
  return { cwd, root: join(cwd, "slots") };
}

// Starts `agent-loop test-slot` as its own process. A marker or override inherited from a
// wrapped test run is dropped, so each test sets exactly the environment it names. A case that
// tests process behavior, such as a signal or a nested wrapper, keeps this spawn.
function wrapper(args, { cwd, root, env = {} }) {
  const base = { ...process.env };
  for (const name of SLOT_ENV) {
    delete base[name];
  }
  const child = spawn(process.execPath, [CLI, "test-slot", ...args], {
    cwd,
    env: { ...base, AGENT_LOOP_TEST_SLOTS_ROOT: root, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stdout.resume();
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const done = new Promise((resolve) =>
    child.on("close", (code, signal) => resolve({ code, signal, stderr })),
  );
  return { child, done };
}

async function holdSlot(root, owner, index = 0) {
  await mkdir(root, { recursive: true });
  await writeFile(join(root, `slot-${index}.lock`), JSON.stringify(owner), "utf8");
}

const liveOwner = (nonce = "live") => ({
  pid: process.pid,
  startedAt: new Date().toISOString(),
  nonce,
});

const MARK = "import { writeFileSync } from 'node:fs';\nwriteFileSync('mark', 'x');\n";
const HANG =
  "import { writeFileSync } from 'node:fs';\n" +
  "writeFileSync('pid', String(process.pid));\n" +
  "setTimeout(() => {}, 60_000);\n";

// Points the in-process wrapper at `ctx` and returns a command that runs `script` with
// `ctx.cwd` as its directory, so the run needs no change of the worker's directory.
function inProcess(ctx, script) {
  process.env.AGENT_LOOP_TEST_SLOTS_ROOT = ctx.root;
  for (const name of SLOT_ENV.slice(1)) {
    delete process.env[name];
  }
  return `node -e "process.chdir(process.argv[1]); import(require('url').pathToFileURL(process.argv[2]).href)" "${ctx.cwd}" "${join(ctx.cwd, script)}"`;
}

// Runs the wrapper in this process for a case that tests slot logic but no process behavior.
// A marker or override inherited from a wrapped test run is dropped, as `wrapper` drops it.
function runInProcess(ctx, args, env = {}) {
  for (const name of SLOT_ENV) delete process.env[name];
  process.env.AGENT_LOOP_TEST_SLOTS_ROOT = ctx.root;
  Object.assign(process.env, env);
  return runTestSlot(args);
}

// Holds a slot in this process for a case that asserts the slot decision and runs no command.
function holdInProcess(ctx, { ifHeld = false, slots = 1, waitSeconds = 10 } = {}, env = {}) {
  for (const name of SLOT_ENV) delete process.env[name];
  process.env.AGENT_LOOP_TEST_SLOTS_ROOT = ctx.root;
  Object.assign(process.env, env);
  return holdTestSlot({ slots, waitSeconds, ifHeld, signal: new AbortController().signal });
}

const waitForFile = (path, ms = 10_000) =>
  vi.waitFor(() => expect(existsSync(path), `${path} did not appear`).toBe(true), {
    timeout: ms,
    interval: 50,
  });

// Usefulness: acceptance (#847) — with one slot, two concurrent wrappers run their commands one after the other, which is the slot's point.
// In process: a gated command double keeps each command live until the test ends it.
test("with --slots 1, two concurrent wrappers run their commands one after the other", async () => {
  const ctx = await setup();
  const run = (id) => runInProcess(ctx, ["--slots", "1", "--wait", "60", "--", "gate-command", id]);
  const logs = [];
  for (const name of ["log", "error"]) {
    vi.spyOn(console, name).mockImplementation((line) => logs.push(String(line)));
  }

  const first = run("first");
  await vi.waitFor(() => expect(gate.pending.has("first")).toBe(true), { timeout: 10_000 });
  const second = run("second");
  // The second wrapper either starts its command or logs that it waits for the slot.
  await vi.waitFor(
    () =>
      expect(gate.pending.has("second") || /waiting for a test slot/.test(logs.join("\n"))).toBe(
        true,
      ),
    { timeout: 10_000 },
  );
  // The second command does not start while the first command holds the only slot.
  expect(gate.order).toEqual(["sfirst"]);

  gate.pending.get("first")();
  await vi.waitFor(() => expect(gate.pending.has("second")).toBe(true), { timeout: 10_000 });
  expect(gate.order).toEqual(["sfirst", "efirst", "ssecond"]);

  gate.pending.get("second")();
  await expect(first).resolves.toBe(0);
  await expect(second).resolves.toBe(0);
  expect(gate.order).toEqual(["sfirst", "efirst", "ssecond", "esecond"]);
}, 60_000);

// Usefulness: acceptance (#847) — a slot left by a process that no longer exists is
// reclaimed, so a crashed wrapper cannot block every later run until the wait bound.
// In process: the reclaimed slot name and owner are the whole outcome.
test("a slot left by a dead process is reclaimed", async () => {
  const ctx = await setup();
  await holdSlot(ctx.root, {
    pid: await deadPid(),
    startedAt: new Date().toISOString(),
    nonce: "n",
  });
  const slot = await holdInProcess(ctx, { slots: 1 });
  expect(slot).not.toBeNull();
  expect(JSON.parse(await readFile(join(ctx.root, "slot-0.lock"), "utf8")).pid).toBe(process.pid);
  await slot.release();
  expect(existsSync(join(ctx.root, "slot-0.lock"))).toBe(false);
});

// Usefulness: acceptance (#847) — at the wait bound the command does not run and the
// wrapper exits 75; the environment overrides of the slot count and the bound apply.
test("at the wait bound the command does not run and the wrapper exits 75", async () => {
  const ctx = await setup({
    "mark.mjs": "import { writeFileSync } from 'node:fs';\nwriteFileSync('mark', 'x');\n",
  });
  const owner = { pid: process.pid, startedAt: new Date().toISOString(), nonce: "live" };
  await holdSlot(ctx.root, owner);
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const code = await runInProcess(ctx, ["--", inProcess(ctx, "mark.mjs")], {
    AGENT_LOOP_TEST_SLOTS: "1",
    AGENT_LOOP_TEST_SLOT_WAIT: "0.05",
  });
  expect(code).toBe(75);
  expect(errors.mock.calls.flat().join("\n")).toMatch(/no test slot/i);
  expect(existsSync(join(ctx.cwd, "mark"))).toBe(false);
  expect(JSON.parse(await readFile(join(ctx.root, "slot-0.lock"), "utf8"))).toEqual(owner);
});

// Usefulness: acceptance (#847) — the wrapper exits with the exit code of the command and
// frees the slot, so a caller reads the test result through the wrapper.
// Process: only a separate CLI process reports the command's exit code to its caller.
test("the wrapper exits with the command's exit code and releases the slot", async () => {
  const ctx = await setup({ "exit7.mjs": "process.exit(7);\n" });
  const { done } = wrapper(["--slots", "1", "--wait", "10", "--", "node exit7.mjs"], ctx);
  expect((await done).code).toBe(7);
  expect(existsSync(join(ctx.root, "slot-0.lock"))).toBe(false);
});

// Usefulness: issue #1673 — the argument-vector form spawns the executable with its arguments
// without a shell, so an argument holding a shell metacharacter reaches the program unchanged,
// and the wrapper keeps the command exit code and frees the slot.
test("the argument-vector form runs without a shell and keeps the exit code", async () => {
  const ctx = await setup({
    "argv.mjs":
      "import { writeFileSync } from 'node:fs';\n" +
      "writeFileSync('argv.json', JSON.stringify(process.argv.slice(2)));\n" +
      "process.exit(7);\n",
  });
  const { done } = wrapper(
    ["--slots", "1", "--wait", "10", "--", process.execPath, "argv.mjs", "a b", "$HOME", ";"],
    ctx,
  );
  expect((await done).code).toBe(7);
  expect(JSON.parse(await readFile(join(ctx.cwd, "argv.json"), "utf8"))).toEqual([
    "a b",
    "$HOME",
    ";",
  ]);
  expect(existsSync(join(ctx.root, "slot-0.lock"))).toBe(false);
});

// Usefulness: acceptance (#847) — a nested wrapper inside a wrapped command runs at once
// instead of waiting on the slot its parent holds, so it cannot deadlock.
// Process: the nested wrapper is a second CLI process inside the wrapped command.
test("a nested wrapper inside a wrapped command runs without waiting", async () => {
  const ctx = await setup({
    "mark.mjs": "import { writeFileSync } from 'node:fs';\nwriteFileSync('mark', 'x');\n",
  });
  const inner = `node "${CLI}" test-slot --slots 1 --wait 1 -- "node mark.mjs"`;
  const { done } = wrapper(["--slots", "1", "--wait", "10", "--", inner], ctx);
  const result = await done;
  expect(result.code).toBe(0);
  expect(existsSync(join(ctx.cwd, "mark"))).toBe(true);
}, 30_000);

// Usefulness: acceptance (#2184) — a wrapper that holds a slot records its interval in the file
// that AGENT_LOOP_TEST_SLOT_LOG names, so the runtime can compare a Git trace2 hook event with it.
// In process: the log file content is the whole outcome.
test("a wrapper run with the slot log set records its interval", async () => {
  const ctx = await setup({ "mark.mjs": MARK });
  const file = join(ctx.cwd, "intervals.log");
  expect(
    await runInProcess(ctx, ["--", inProcess(ctx, "mark.mjs")], {
      [SLOT_LOG_ENV]: file,
    }),
  ).toBe(0);
  const intervals = (await readFile(file, "utf8"))
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line));
  expect(intervals).toHaveLength(1);
  expect(Number.isInteger(intervals[0].start)).toBe(true);
  expect(intervals[0].start).toBeLessThanOrEqual(intervals[0].end);
  expect(existsSync(join(ctx.cwd, "mark"))).toBe(true);
}, 30_000);

// Usefulness: acceptance (#2184) — a run without the log variable, and a direct --if-held run that
// holds no slot, write no interval, so no wrapped run is ever read as a held one.
// In process: the absent log file is the whole outcome.
test("a run outside a slot writes no interval", async () => {
  const ctx = await setup({ "mark.mjs": MARK });
  const file = join(ctx.cwd, "intervals.log");
  expect(await runInProcess(ctx, ["--", inProcess(ctx, "mark.mjs")])).toBe(0);
  expect(existsSync(file)).toBe(false);
  expect(
    await runInProcess(ctx, ["--if-held", "--", inProcess(ctx, "mark.mjs")], {
      [SLOT_LOG_ENV]: file,
    }),
  ).toBe(0);
  expect(existsSync(file)).toBe(false);
}, 30_000);

// Usefulness: acceptance (#847) — a signal ends the command's tree before the slot is
// freed, so no test process keeps running outside a slot. Windows has no catchable
// SIGTERM for an outside sender, so the check runs on POSIX.
// Process: an outside signal must reach a separate wrapper process.
test.skipIf(process.platform === "win32")(
  "SIGTERM ends the command tree and releases the slot",
  async () => {
    const ctx = await setup({
      "hang.mjs":
        "import { writeFileSync } from 'node:fs';\n" +
        "writeFileSync('pid', String(process.pid));\n" +
        "setTimeout(() => {}, 60_000);\n",
    });
    const { child, done } = wrapper(["--slots", "1", "--wait", "10", "--", "node hang.mjs"], ctx);
    await waitForFile(join(ctx.cwd, "pid"));
    const pid = Number(await readFile(join(ctx.cwd, "pid"), "utf8"));
    child.kill("SIGTERM");
    const result = await done;
    expect(result.code).toBe(143);
    // A killed child can stay a zombie until its new parent reaps it, so the check polls.
    const deadline = Date.now() + 5000;
    while (processExists(pid) && Date.now() < deadline) {
      await delay(50);
    }
    expect(processExists(pid)).toBe(false);
    expect(existsSync(join(ctx.root, "slot-0.lock"))).toBe(false);
  },
  30_000,
);

// Usefulness: an invalid slot count is refused before any wait or command, with the
// documented usage code, so a typo never runs the suite unguarded.
test("an invalid --slots value exits 64 without running the command", async () => {
  const ctx = await setup({
    "mark.mjs": "import { writeFileSync } from 'node:fs';\nwriteFileSync('mark', 'x');\n",
  });
  const code = await runInProcess(ctx, ["--slots", "0", "--", inProcess(ctx, "mark.mjs")]);
  expect(code).toBe(64);
  expect(existsSync(join(ctx.cwd, "mark"))).toBe(false);
});

// Usefulness: issue #847 contract — a caller starts only while fewer than its own N slots are
// held by live owners, so an N=1 caller waits while an N=2 caller holds any slot.
// In process: the held slot and the returned slot are the whole outcome.
test("a caller with --slots 1 waits while another caller holds any slot", async () => {
  const ctx = await setup();
  await holdSlot(ctx.root, liveOwner(), 1);
  expect(await holdInProcess(ctx, { slots: 1, waitSeconds: 0.05 })).toBeNull();
  const two = await holdInProcess(ctx, { slots: 2 });
  expect(two).not.toBeNull();
  await two.release();
}, 30_000);

// Usefulness: issue #847 review — a nested-call marker that names no slot held by a live
// owner is ignored, so an exported or leftover marker cannot bypass the throttle.
test.each([
  ["a hand-exported marker", () => "1"],
  [
    "a marker whose holder exited",
    (root) => JSON.stringify({ lock: join(root, "slot-0.lock"), nonce: "gone" }),
  ],
])("%s does not bypass the slot", async (_name, marker) => {
  const ctx = await setup();
  const dead = { pid: await deadPid(), startedAt: new Date().toISOString(), nonce: "gone" };
  await holdSlot(ctx.root, dead);
  await holdSlot(ctx.root, liveOwner(), 1);
  // In process: `holdTestSlot` reads the marker, so the decision needs no command.
  expect(
    await holdInProcess(
      ctx,
      { slots: 1, waitSeconds: 0.05 },
      { AGENT_LOOP_TEST_SLOT_HELD: marker(ctx.root) },
    ),
  ).toBeNull();
});

// Usefulness: issue #847 review — when the outer wrapper ends its command tree, the command
// of a nested wrapper ends too, so no test process outlives the slot. POSIX only: the
// defect is a separate process group, and Windows has no catchable outside SIGTERM.
// Process: the signal must cross two wrapper processes.
test.skipIf(process.platform === "win32")(
  "SIGTERM to the outer wrapper ends the command of a nested wrapper",
  async () => {
    const ctx = await setup({ "hang.mjs": HANG });
    const inner = `node "${CLI}" test-slot --slots 1 --wait 5 -- "node hang.mjs"`;
    const { child, done } = wrapper(["--slots", "1", "--wait", "10", "--", inner], ctx);
    await waitForFile(join(ctx.cwd, "pid"));
    const pid = Number(await readFile(join(ctx.cwd, "pid"), "utf8"));
    child.kill("SIGTERM");
    expect((await done).code).toBe(143);
    const deadline = Date.now() + 5000;
    while (processExists(pid) && Date.now() < deadline) {
      await delay(50);
    }
    expect(processExists(pid)).toBe(false);
  },
  30_000,
);

// Usefulness: issue #847 review — a nested wrapper that a signal reaches exits with the
// documented signal code, not the code of the killed command.
// Process: the command must run in a child so the signal can end it.
test("a nested wrapper ended by SIGTERM exits 143", async () => {
  const ctx = await setup({ "hang.mjs": HANG });
  const command = inProcess(ctx, "hang.mjs");
  await holdSlot(ctx.root, liveOwner("outer"));
  process.env.AGENT_LOOP_TEST_SLOT_HELD = JSON.stringify({
    lock: join(ctx.root, "slot-0.lock"),
    nonce: "outer",
  });
  const run = runTestSlot(["--slots", "1", "--wait", "5", "--", command]);
  await waitForFile(join(ctx.cwd, "pid"));
  process.emit("SIGTERM", "SIGTERM");
  expect(await run).toBe(143);
}, 30_000);

// Usefulness: issue #847 review — an acquisition that ends after the wait bound never
// starts the command, so the bound holds even when one pass is slow.
test("a slot won after the wait bound does not run the command", async () => {
  const ctx = await setup({ "mark.mjs": MARK });
  const command = inProcess(ctx, "mark.mjs");
  slowLock.ms = 120;
  expect(await runTestSlot(["--slots", "1", "--wait", "0.05", "--", command])).toBe(75);
  expect(existsSync(join(ctx.cwd, "mark"))).toBe(false);
  expect(existsSync(join(ctx.root, "slot-0.lock"))).toBe(false);
}, 30_000);

// Usefulness: verifies the #926 decision: the default is 1 slot on any CPU count, and an
// override still wins. No other test reads the default.
test("the default slot count is 1 on a 16-CPU host, and AGENT_LOOP_TEST_SLOTS overrides it", () => {
  hostCpus.count = 16;
  expect(parseTestSlotArgs(["--", "x"], {}).slots).toBe(1);
  expect(parseTestSlotArgs(["--", "x"], { AGENT_LOOP_TEST_SLOTS: "3" }).slots).toBe(3);
});

// Usefulness: verifies a valid flag wins over an invalid environment value, and the invalid value
// is refused only when no flag replaces it, so one bad variable never blocks a valid call.
test("a valid flag wins over an invalid environment value", () => {
  const env = { AGENT_LOOP_TEST_SLOTS: "many", AGENT_LOOP_TEST_SLOT_WAIT: "-1" };
  expect(parseTestSlotArgs(["--slots", "2", "--wait", "5", "--", "x"], env)).toEqual({
    slots: 2,
    waitSeconds: 5,
    ifHeld: false,
    command: "x",
  });
  expect(() => parseTestSlotArgs(["--wait", "5", "--", "x"], env)).toThrow(/AGENT_LOOP_TEST_SLOTS/);
  expect(() => parseTestSlotArgs(["--slots", "2", "--", "x"], env)).toThrow(
    /AGENT_LOOP_TEST_SLOT_WAIT/,
  );
});

// Usefulness: issue #1673 — two or more arguments after -- form an argument vector that runs
// without a shell, so a Git Bash child passes the suite command with no quoting step; one
// argument keeps the shell-string form.
test("two or more arguments after -- parse as an argument vector, one keeps the string form", () => {
  expect(parseTestSlotArgs(["--", "node", "tests/foo.test.mjs", "run"], {})).toEqual({
    slots: 1,
    waitSeconds: 1800,
    ifHeld: false,
    command: "node",
    args: ["tests/foo.test.mjs", "run"],
  });
  expect(parseTestSlotArgs(["--", "node tests/foo.test.mjs"], {})).toEqual({
    slots: 1,
    waitSeconds: 1800,
    ifHeld: false,
    command: "node tests/foo.test.mjs",
  });
});

// Usefulness: issue #1673 — the vector needs the -- separator, at least two arguments, and a
// non-empty executable, so a malformed call is a usage error instead of a shell run.
test("an argument vector needs -- and a non-empty executable", () => {
  expect(usageRefusal(() => parseTestSlotArgs(["--"], {})).usage).toBe(true);
  expect(usageRefusal(() => parseTestSlotArgs(["node", "x"], {})).usage).toBe(true);
  expect(usageRefusal(() => parseTestSlotArgs(["--", "", "x"], {})).usage).toBe(true);
});

// Usefulness: #847 — `--wait 0` is one attempt: a free slot runs the command, a held one exits 75 at once without a run.
// In process: the held slot is the whole outcome, so no command process starts.
test("--wait 0 takes a free slot and gives up on a held one", async () => {
  const ctx = await setup();
  const free = await holdInProcess(ctx, { slots: 1, waitSeconds: 0 });
  expect(free).not.toBeNull();
  await free.release();
  await holdSlot(ctx.root, liveOwner());
  expect(await holdInProcess(ctx, { slots: 1, waitSeconds: 0 })).toBeNull();
}, 30_000);

// Usefulness: issue #847 review — a slot file that cannot be read counts as held, so a caller
// never takes a free index while the unreadable slot may belong to a live holder. A directory
// at the slot path is unreadable as a file on every platform.
test("an unreadable slot file counts as held", async () => {
  const ctx = await setup({ "mark.mjs": MARK });
  await mkdir(join(ctx.root, "slot-1.lock"), { recursive: true });
  const code = await runInProcess(ctx, [
    "--slots",
    "1",
    "--wait",
    "1",
    "--",
    inProcess(ctx, "mark.mjs"),
  ]);
  expect(code).toBe(75);
  expect(existsSync(join(ctx.cwd, "mark"))).toBe(false);
}, 30_000);

// Usefulness: issue #847 review — a slot won exactly at the wait bound does not run the
// command, so the command starts only strictly before the bound.
test("a slot won exactly at the wait bound does not run the command", async () => {
  const ctx = await setup({ "mark.mjs": MARK });
  const command = inProcess(ctx, "mark.mjs");
  const start = Date.now();
  // The first reading sets the bound; every later reading is exactly at it.
  vi.spyOn(Date, "now")
    .mockReturnValueOnce(start)
    .mockReturnValue(start + 1000);
  expect(await runTestSlot(["--slots", "1", "--wait", "1", "--", command])).toBe(75);
  expect(existsSync(join(ctx.cwd, "mark"))).toBe(false);
  expect(existsSync(join(ctx.root, "slot-0.lock"))).toBe(false);
}, 30_000);

// Usefulness: issue #847 review — a failed release of the short acquisition lock frees the
// slot it took and exits 1 without running the command, so no slot leaks.
test("a failed acquisition-lock release frees the slot and exits 1", async () => {
  const ctx = await setup({ "mark.mjs": MARK });
  const command = inProcess(ctx, "mark.mjs");
  slowLock.failTableRelease = true;
  expect(await runTestSlot(["--slots", "1", "--wait", "5", "--", command])).toBe(1);
  expect(existsSync(join(ctx.cwd, "mark"))).toBe(false);
  expect(existsSync(join(ctx.root, "slot-0.lock"))).toBe(false);
}, 30_000);

// Usefulness: issue #847 review — when the slot claim fails and the acquisition-lock release
// also fails, the wrapper reports both errors, so the release failure never hides the cause.
test("a failed slot claim and a failed acquisition-lock release are both reported", async () => {
  const ctx = await setup({ "mark.mjs": MARK });
  const command = inProcess(ctx, "mark.mjs");
  slowLock.failSlotLock = true;
  slowLock.failTableRelease = true;
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  expect(await runTestSlot(["--slots", "1", "--wait", "5", "--", command])).toBe(1);
  const output = errors.mock.calls.flat().join("\n");
  expect(output).toContain("slot lock failed");
  expect(output).toContain("release failed");
  expect(existsSync(join(ctx.cwd, "mark"))).toBe(false);
}, 30_000);

// Usefulness: #921 — with all slots free, `--if-held` runs the command at once and takes no slot, so a plain wrapper for the only slot starts.
// In process: the returned slot entry is the whole outcome, so no command process starts.
test("--if-held runs at once while all slots are free and leaves the slot to others", async () => {
  const ctx = await setup();
  const direct = await holdInProcess(ctx, { ifHeld: true, waitSeconds: 0 });
  expect(direct).toMatchObject({ nested: false, env: undefined });
  const other = await holdInProcess(ctx, { slots: 1, waitSeconds: 0 });
  expect(other).not.toBeNull();
  await other.release();
}, 30_000);

// Usefulness: #921 — a held slot makes the command wait as a slot holder, so a targeted run under load exits 75 at the bound.
test("--if-held waits while a slot is held and gives up at the bound", async () => {
  const ctx = await setup();
  await holdSlot(ctx.root, liveOwner());
  expect(await holdInProcess(ctx, { ifHeld: true, waitSeconds: 0.05 })).toBeNull();
}, 30_000);

// Usefulness: #921 — any held slot counts, so one of two held runs the command in the free slot and makes the plain wrapper exit 75.
test("--if-held runs as a slot holder when one of two slots is held", async () => {
  const ctx = await setup();
  await holdSlot(ctx.root, liveOwner());
  const held = await holdInProcess(ctx, { ifHeld: true, slots: 2, waitSeconds: 5 });
  expect(held.env).toBeDefined();
  expect(held.nested).toBe(false);
  expect(await holdInProcess(ctx, { slots: 2, waitSeconds: 0 })).toBeNull();
  await held.release();
}, 30_000);

// Usefulness: issue #921 (option 2) — a slot left by a dead process is not held, so `--if-held`
// stays direct and a crashed holder never makes edit loops wait.
test("--if-held ignores a slot whose owner is gone", async () => {
  const ctx = await setup();
  await holdSlot(ctx.root, {
    pid: await deadPid(),
    startedAt: new Date().toISOString(),
    nonce: "dead",
  });
  expect(await holdInProcess(ctx, { ifHeld: true, waitSeconds: 0 })).toMatchObject({
    nested: false,
    env: undefined,
  });
}, 30_000);

// Usefulness: issue #921 (option 2) — a missing slot directory means no slot is held, so the
// first targeted run on a host runs directly instead of failing.
test("--if-held runs directly when the slot directory does not exist", async () => {
  const ctx = await setup();
  expect(await holdInProcess(ctx, { ifHeld: true, waitSeconds: 0 })).toMatchObject({
    nested: false,
    env: undefined,
  });
}, 30_000);

// Returns the usage error that `run` throws, so a test checks its flag and message.
function usageRefusal(run) {
  try {
    run();
  } catch (err) {
    return err;
  }
  throw new Error("expected a usage refusal");
}

// Usefulness: acceptance (#1469) — the inline form parses to the same options and command as the
// separated form, so every caller can use either spelling.
test("--slots=3 and --wait=0 parse the same as the separated forms", () => {
  const separated = parseTestSlotArgs(["--slots", "3", "--wait", "0", "--", "x"], {});
  expect(parseTestSlotArgs(["--slots=3", "--wait=0", "--", "x"], {})).toEqual(separated);
  expect(separated).toEqual({ slots: 3, waitSeconds: 0, ifHeld: false, command: "x" });
  expect(parseTestSlotArgs(["--slots=3", "--", "run --slots=3"], {})).toEqual({
    slots: 3,
    waitSeconds: 1800,
    ifHeld: false,
    command: "run --slots=3",
  });
});

// Usefulness: acceptance (#1469) — a count above Number.MAX_SAFE_INTEGER rounds in a double.
// The parser refuses that flag value as a usage error instead of accepting a rounded count.
test("a --slots value above Number.MAX_SAFE_INTEGER is refused with usage: true", () => {
  const tooLarge = String(Number.MAX_SAFE_INTEGER + 1);
  const error = usageRefusal(() => parseTestSlotArgs([`--slots=${tooLarge}`, "--", "x"], {}));
  expect(error.usage).toBe(true);
  expect(error.message).toBe(`--slots must be a positive integer, got "${tooLarge}".`);
});

// Usefulness: issue #1469 — the same unsafe count arrives through AGENT_LOOP_TEST_SLOTS, so the
// environment path gets the refusal too and never rounds a slot count.
test("an unsafe AGENT_LOOP_TEST_SLOTS value is refused with usage: true", () => {
  const tooLarge = String(Number.MAX_SAFE_INTEGER + 1);
  const error = usageRefusal(() =>
    parseTestSlotArgs(["--", "x"], { AGENT_LOOP_TEST_SLOTS: tooLarge }),
  );
  expect(error.usage).toBe(true);
  expect(error.message).toBe(
    `AGENT_LOOP_TEST_SLOTS must be a positive integer, got "${tooLarge}".`,
  );
});

// Usefulness: issue #1469 — each inline edge case keeps its refusal, so the new form accepts no
// value that the separated form refuses.
test.each([
  ["--slots=", '--slots must be a positive integer, got "".'],
  ["--wait=", '--wait must be a number of seconds of 0 or more, got "".'],
  ["--slots==3", '--slots must be a positive integer, got "=3".'],
  ["--wait=-1", '--wait must be a number of seconds of 0 or more, got "-1".'],
  ["--slots=0", '--slots must be a positive integer, got "0".'],
  ["--slots=1e3", '--slots must be a positive integer, got "1e3".'],
])("%s is refused as a usage error", (arg, message) => {
  const error = usageRefusal(() => parseTestSlotArgs([arg, "--", "x"], {}));
  expect(error.usage).toBe(true);
  expect(error.message).toBe(message);
});

// Usefulness: issue #1469 — a repeated flag in both forms keeps the last value, as the separated
// loop already does. The inline form adds no new precedence rule.
test("a repeated --slots flag in both forms keeps the last value", () => {
  expect(parseTestSlotArgs(["--slots", "2", "--slots=3", "--", "x"], {}).slots).toBe(3);
  expect(parseTestSlotArgs(["--slots=3", "--slots", "2", "--", "x"], {}).slots).toBe(2);
});

// Usefulness: issue #1469 — a boolean flag keeps its plain unknown-option refusal, so the inline
// value belongs to the value flags only.
test("--if-held=1 keeps its unknown-option refusal", () => {
  const error = usageRefusal(() => parseTestSlotArgs(["--if-held=1", "--", "x"], {}));
  expect(error.usage).toBe(true);
  expect(error.message).toBe("Unknown option --if-held=1.");
});

// Usefulness: issue #1469 — help wins after an inline value flag, as it does after the separated
// form. An inline flag before --help does not hide the help text.
test("--help after an inline value flag prints help", () => {
  expect(parseTestSlotArgs(["--slots=3", "--help", "x"], {})).toEqual({ help: true });
});

// The error lines of each wrapper run, collected while `console.error` stays quiet.
function captureErrors() {
  const lines = [];
  vi.spyOn(console, "error").mockImplementation((line) => lines.push(String(line)));
  return lines;
}

const missLines = (lines) => lines.filter((line) => line.includes("no test slot won within"));

// Holds slot 0 through the real hold, with `options` naming the command of the holder.
function holdWithCommand(ctx, options) {
  for (const name of SLOT_ENV) delete process.env[name];
  process.env.AGENT_LOOP_TEST_SLOTS_ROOT = ctx.root;
  return holdTestSlot({
    slots: 1,
    waitSeconds: 0,
    signal: new AbortController().signal,
    ...options,
  });
}

// The miss text of one hold that wins no slot, or null when it reports none.
async function missOf(ctx, options = {}) {
  let miss = null;
  const slot = await holdWithCommand(ctx, { ...options, onMiss: (text) => (miss = text) });
  expect(slot).toBeNull();
  return miss;
}

const slotRecord = async (ctx) => JSON.parse(await readFile(join(ctx.root, "slot-0.lock"), "utf8"));

// The command that the slot record holds for one hold with `options`.
async function recordedCommand(ctx, options) {
  const slot = await holdWithCommand(ctx, options);
  const { command } = await slotRecord(ctx);
  await slot.release();
  return command;
}

// Usefulness: issue #2611 — with one held slot and the default count, each of several waiters
// exits 75 and names the holder pid, the holder command, and its own wait time.
test("each waiter behind one held slot names the holder and its own wait time", async () => {
  const ctx = await setup();
  const holder = await holdWithCommand(ctx, { command: "node suite.mjs --reporter=dot" });
  const lines = captureErrors();
  // No pass of one waiter meets the busy table lock of another, so each first pass sees the holder.
  slowLock.tableQueue = Promise.resolve();
  const waits = [0, 0.2, 1.2];

  const results = await Promise.all(
    waits.map(async (wait) => {
      const startedAt = Date.now();
      const code = await runTestSlot(["--wait", String(wait), "--", "gate-command", "x"]);
      return { code, elapsed: (Date.now() - startedAt) / 1000 };
    }),
  );
  expect(results.map((result) => result.code)).toEqual([75, 75, 75]);

  expect(gate.order).toEqual([]);
  for (const [index, wait] of waits.entries()) {
    const line = missLines(lines).find((text) => text.includes(`within ${wait}s`));
    expect(line).toContain(
      `last seen holder: slot 0, pid ${process.pid}, command: node suite.mjs --reporter=dot`,
    );
    const waited = Number(/waited (\d+\.\d)s/.exec(line)[1]);
    expect(waited).toBeGreaterThanOrEqual(wait);
    expect(waited).toBeLessThanOrEqual(results[index].elapsed + 0.05);
  }
  await holder.release();
}, 30_000);

// Usefulness: issue #2611 — a record from an older version, or with an unusable command, gives the
// pid only.
test.each([undefined, "", 7, { a: 1 }])(
  "a holder record with command %j gives the pid only",
  async (command) => {
    const ctx = await setup();
    await holdSlot(ctx.root, { ...liveOwner(), command });
    expect(await missOf(ctx)).toMatch(
      new RegExp(`holder: slot 0, pid ${process.pid} \\(no command in its record\\)$`),
    );
  },
);

// Usefulness: issue #2611 — a holder whose record cannot be read or parsed is reported as such.
test.each([
  ["unreadable", (path) => mkdir(path, { recursive: true })],
  ["unparseable", (path) => writeFile(path, "{", "utf8")],
])("an %s holder record is named as unreadable", async (_name, write) => {
  const ctx = await setup();
  await mkdir(ctx.root, { recursive: true });
  await write(join(ctx.root, "slot-0.lock"));
  expect(await missOf(ctx)).toMatch(/last seen holder: slot 0, unreadable record$/);
});

// Usefulness: issue #2611 — a wait whose passes all find the acquisition lock busy saw no holder,
// and the report invents none.
test("a wait that saw no holder says so", async () => {
  const ctx = await setup();
  await mkdir(ctx.root, { recursive: true });
  await writeFile(join(ctx.root, "acquire.lock"), JSON.stringify(liveOwner()), "utf8");
  expect(await missOf(ctx)).toMatch(/^waited \d+\.\ds; no holder was seen$/);
});

// Usefulness: issue #2611 — a later pass that sees no holder keeps the holder of an earlier pass.
test("a later pass with no holder in sight keeps the last seen holder", async () => {
  const ctx = await setup();
  await holdSlot(ctx.root, { ...liveOwner(), command: "node earlier.mjs" });
  const logs = [];
  for (const name of ["log", "error"]) {
    vi.spyOn(console, name).mockImplementation((line) => logs.push(String(line)));
  }
  const miss = missOf(ctx, { waitSeconds: 5 });
  await vi.waitFor(() => expect(logs.join("\n")).toMatch(/waiting for a test slot/), {
    timeout: 10_000,
  });
  await writeFile(join(ctx.root, "acquire.lock"), JSON.stringify(liveOwner()), "utf8");
  await removePath(join(ctx.root, "slot-0.lock"));
  expect(await miss).toContain("command: node earlier.mjs");
}, 30_000);

// Usefulness: issue #2611 — a pass that wins a slot at or after the bound frees it, and the report
// of each caller still names the holder that this pass saw.
test.each([
  [
    "test-slot",
    async (ctx, lines) => {
      const code = await runInProcess(ctx, ["--slots", "2", "--wait", "0.05", "--", "x"]);
      expect(code).toBe(75);
      return missLines(lines)[0];
    },
  ],
  [
    "--test-cmd",
    async (ctx) => {
      await runInProcess(ctx, ["--help"]);
      process.env.AGENT_LOOP_TEST_SLOTS = "2";
      process.env.AGENT_LOOP_TEST_SLOT_WAIT = "0.05";
      return (await runTestCmd({ command: "x", cwd: ctx.cwd })).summary;
    },
  ],
])("a late win of a second slot keeps the holder in the %s report", async (_caller, report) => {
  const ctx = await setup();
  await holdSlot(ctx.root, { ...liveOwner(), command: "node first.mjs" });
  const lines = captureErrors();
  vi.spyOn(console, "log").mockImplementation(() => {});
  slowLock.ms = 120;

  expect(await report(ctx, lines)).toContain(
    `last seen holder: slot 0, pid ${process.pid}, command: node first.mjs`,
  );
  expect(existsSync(join(ctx.root, "slot-1.lock"))).toBe(false);
});

// Usefulness: issue #2611 — with several held slots the report names the lowest index and counts
// the others.
test("several held slots name the lowest index and count the others", async () => {
  const ctx = await setup();
  await holdSlot(ctx.root, { ...liveOwner(), command: "second" }, 2);
  await holdSlot(ctx.root, { ...liveOwner(), command: "first" }, 1);
  expect(await missOf(ctx, { slots: 2 })).toContain(
    `slot 1 (and 1 other held slot), pid ${process.pid}, command: first`,
  );
});

// Usefulness: issue #2611 — a cancel is not a missed slot, so it reports none.
test("a canceled wait reports no miss", async () => {
  const ctx = await setup();
  await holdSlot(ctx.root, liveOwner());
  const controller = new AbortController();
  controller.abort();
  expect(await missOf(ctx, { signal: controller.signal, waitSeconds: 5 })).toBeNull();
});

// Usefulness: issue #2611 — the record holds one bounded line with no secret value, no assigned
// value, and no control character, because other processes and OS users can read it.
test.each([
  [
    "a secret-named environment value",
    { command: "deploy s3cr3t-value-123" },
    "deploy [redacted:SLOT_TEST_TOKEN]",
  ],
  ["control characters", { command: "a\u0007b\r\nc\u009fd\te" }, "ab cd e"],
  ["a long command", { command: "x".repeat(500) }, `${"x".repeat(200)}...`],
])("the slot record keeps %s safe", async (_name, options, expected) => {
  const ctx = await setup();
  vi.stubEnv("SLOT_TEST_TOKEN", "s3cr3t-value-123");
  expect(await recordedCommand(ctx, options)).toBe(expected);
});

// Usefulness: issue #2611 — the written record holds the name of each inline assignment and no part
// of its value, for each string or vector form, quote style, shell script or not, and `set`.
test("the slot record drops the value of each inline assignment form", async () => {
  const ctx = await setup();
  // Each row is the command, its vector arguments or null, and the expected record.
  const rows = [
    // Shell string.
    ["A=s3c cmd", null, "A=... cmd"],
    ['A="s3c r3t" cmd', null, "A=... cmd"],
    ["A='s3c r3t' cmd", null, "A=... cmd"],
    ['A=pre"s3c r3t"post cmd', null, "A=... cmd"],
    ['env A="s3c r3t" cmd', null, "env A=... cmd"],
    ['env "A=s3c r3t" cmd', null, 'env "A=..." cmd'],
    ["env 'A=s3c r3t' cmd", null, "env 'A=...' cmd"],
    ['tool -c "A=s3c r3t" x', null, 'tool -c "A=..." x'],
    ["B=s3c C=r3t cmd --reporter=dot;E=s3c", null, "B=... C=... cmd --reporter=dot;E=..."],
    ["A=C:\\s3c\\r3t cmd", null, "A=... cmd"],
    // Shell string, an end in doubt.
    ["A=$(echo s3c r3t) cmd", null, "A=..."],
    ["A=${X:-s3c r3t} cmd", null, "A=..."],
    ["A=`echo s3c r3t` cmd", null, "A=..."],
    ["A=s3c\\ r3t cmd", null, "A=..."],
    ["A=s3c^ r3t cmd", null, "A=..."],
    ['A="s3c \\" r3t" cmd', null, "A=..."],
    ['A="s3c r3t', null, "A=..."],
    ['env "A=s3c""r3t" x', null, 'env "A=...'],
    // Shell string with a shell script.
    ['bash -c "CI=s3c npm test"', null, 'bash -c "CI=... npm test"'],
    ["sh -c 'A=\"s3c r3t\" npm test'", null, "sh -c 'A=... npm test'"],
    ["/usr/bin/bash -lc \"A='s3c r3t' npm test\"", null, '/usr/bin/bash -lc "A=... npm test"'],
    [
      'pwsh -NoProfile -Command "A=s3c npm test"',
      null,
      'pwsh -NoProfile -Command "A=... npm test"',
    ],
    ['bash -c "A=\\"s3c r3t\\" npm test"', null, 'bash -c "A=...'],
    // cmd.exe `set`.
    ["set A=s3c r3t&& cmd", null, "set A=...&& cmd"],
    ['set "A=s3c r3t" && cmd', null, 'set "A=..." && cmd'],
    ['cmd /c "set A=s3c r3t && npm test"', null, 'cmd /c "set A=...&& npm test"'],
    ['cmd /c "set "A=s3c r3t" && npm test"', null, 'cmd /c "set "A=..." && npm test"'],
    ['cmd.exe /d /s /c "set A=s3c r3t"', null, 'cmd.exe /d /s /c "set A=...'],
    ["(set A=s3c r3t) & cmd", null, "(set A=...& cmd"],
    ['echo "set A=s3c r3t"', null, 'echo "set A=...'],
    ['set "A=s3c" r3t" && cmd', null, 'set "A=...'],
    ['set A="s3c&r3t" && cmd', null, "set A=...&& cmd"],
    ["set A=s3c^&r3t && cmd", null, "set A=..."],
    // Argument vector with a shell script.
    ["bash", ["-c", 'A="s3c r3t" npm test'], 'bash -c "A=... npm test"'],
    ["bash", ["-c", "A='s3c r3t' npm test"], 'bash -c "A=... npm test"'],
    ["bash", ["-c", "CI=s3c npm test"], 'bash -c "CI=... npm test"'],
    ["env", ["bash", "-c", "CI=s3c npm test"], 'env bash -c "CI=... npm test"'],
    ["C:\\Git\\bin\\sh.exe", ["-e", "-c", "A=s3c x"], 'C:\\Git\\bin\\sh.exe -e -c "A=... x"'],
    ["cmd", ["/c", "set A=s3c r3t && npm test"], 'cmd /c "set A=...&& npm test"'],
    ["cmd", ["/c", 'set "A=s3c r3t" && npm test'], 'cmd /c "set \\"A=...\\" && npm test"'],
    ["cmd", ["/c", "set A=s3c", "r3t"], 'cmd /c "set A=..."'],
    ["cmd", ["/c", "set", "A=s3c", "r3t", "&&", "npm"], "cmd /c set A=... && npm"],
    // Argument vector with no shell script.
    ["env", ["A=s3c r3t", "node", "--reporter=dot", "a b"], 'env A=... node --reporter=dot "a b"'],
    ["tool", ["-c", "A=s3c r3t"], "tool -c A=..."],
    ["ssh", ["host", "A=s3c r3t"], "ssh host A=..."],
    ["tool", ['run "A=s3c r3t" now'], 'tool "run \\"A=...\\" now"'],
    ["tool", ["run 'A=s3c r3t' now"], "tool \"run 'A=...' now\""],
  ];

  const written = [];
  for (const [command, args] of rows) {
    written.push(await recordedCommand(ctx, { command, args: args ?? undefined }));
  }

  expect(written).toEqual(rows.map((row) => row[2]));
});

// Usefulness: issue #2611 — the record holds no home path, in each shape, slash, and drive case,
// quoted or not, and a path outside the shapes stays whole.
test("the slot record replaces each home path form with ~", async () => {
  const ctx = await setup();
  vi.stubEnv("HOME", "/srv/al");
  vi.stubEnv("USERPROFILE", "D:\\people\\Jo Doe");
  const rows = [
    // The home of the current user, with a drive.
    ["D:\\people\\Jo Doe", "~"],
    ["D:/people/Jo Doe/x", "~/x"],
    ["d:\\PEOPLE\\jo doe\\x", "~\\x"],
    ["d:/people/JO DOE", "~"],
    ["/d/people/Jo Doe/x", "~/x"],
    ["/D/People/jo doe", "~"],
    ['"D:\\people\\Jo Doe"', '"~"'],
    // The home of the current user, with no drive.
    ["/srv/al", "~"],
    ["\\srv\\al\\x", "~\\x"],
    ['"/srv/al"', '"~"'],
    // <drive>:\Users\<name>
    ["C:\\Users\\bob", "~"],
    ["c:/users/bob/x", "~/x"],
    ["C:\\Users\\RUNNER~1\\x", "~\\x"],
    ["C:\\Users\\Two Words\\x", "~\\x"],
    ['"C:\\Users\\Two Words"', '"~"'],
    ["'c:/Users/Two Words'", "'~'"],
    ['"--dir=C:\\Users\\Two Words"', '"--dir=~"'],
    ['cd \\"C:\\Users\\Two Words\\"', 'cd \\"~\\"'],
    // /<drive>/Users/<name>
    ["/c/Users/bob", "~"],
    ["/C/users/Two Words/x", "~/x"],
    ['"/c/Users/Two Words"', '"~"'],
    ["'/C/Users/Two Words'", "'~'"],
    // /Users/<name>
    ["/Users/bob", "~"],
    ["\\Users\\bob\\x", "~\\x"],
    ["/Users/Two Words/x", "~/x"],
    ['"/Users/Two Words"', '"~"'],
    ["--dir=/Users/RUNNER~1/x", "--dir=~/x"],
    // /home/<name>
    ["/home/bob", "~"],
    ["-I/home/bob/x", "-I~/x"],
    ["/home/Two Words/x", "~/x"],
    ['"/home/Two Words"', '"~"'],
    ["'/home/srv al'", "'~'"],
    // Outside the shapes.
    ["/srv/alice/x", "/srv/alice/x"],
    ["tests/home/foo.test.mjs", "tests/home/foo.test.mjs"],
    ["src/Users/foo", "src/Users/foo"],
  ];

  const written = [];
  for (const [command] of rows) written.push(await recordedCommand(ctx, { command }));
  // A vector argument with a space is quoted, so its name ends at the closing quote.
  written.push(await recordedCommand(ctx, { command: "ls", args: ["/home/Two Words"] }));

  expect(written).toEqual([...rows.map((row) => row[1]), 'ls "~"']);
});

// Usefulness: issue #2611 — a record comes from another process with another environment, so the
// waiter makes its command safe again before it prints it.
test("a waiter makes the command of a holder record safe again", async () => {
  const ctx = await setup();
  await holdSlot(ctx.root, { ...liveOwner(), command: "A=hidden\n\u001b[31m /home/other/x" });
  expect(await missOf(ctx)).toMatch(/command: A=\.\.\. \[31m ~\/x$/);
});

// Usefulness: issue #2611 — the command field belongs to the slot record: the retry after a stale
// removal keeps it, and another lock user writes none.
test("a reclaimed slot records the command, and another lock records none", async () => {
  const ctx = await setup();
  await holdSlot(ctx.root, { pid: await deadPid(), startedAt: new Date().toISOString() });
  const slot = await holdWithCommand(ctx, { command: "node reclaim.mjs" });
  expect((await slotRecord(ctx)).command).toBe("node reclaim.mjs");
  await slot.release();
  const release = await tryStateLock(join(ctx.root, "other.lock"));
  expect(Object.keys(JSON.parse(await readFile(join(ctx.root, "other.lock"), "utf8")))).toEqual([
    "pid",
    "startedAt",
    "startTime",
    "nonce",
  ]);
  await release();
});
