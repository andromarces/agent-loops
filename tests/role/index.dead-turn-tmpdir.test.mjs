import { spawn, spawnSync } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, expect, test, vi } from "vite-plus/test";

// Answers `git` from memory for the cases that open a clean directory: they assert turn-directory
// state, never a Git result. The killed-dispatch cases keep a real repository for their child
// process. Every other command reaches the real `execa`.
const gitDouble = vi.hoisted(() => ({ answer: null }));
vi.mock("execa", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    execa: (command, args, options) =>
      gitDouble.answer && command === "git"
        ? gitDouble.answer(command, args, options)
        : real.execa(command, args, options),
  };
});

import { ownerAlive, processStartTime, startTimeCache } from "../../src/lib/process-identity.mjs";
import {
  readProcessCommands,
  readProcessTable,
  readProcessTableWithCreation,
} from "../../src/lib/process-ancestry.mjs";
import { KEPT_TURN_DIRS_MAX } from "../../src/lib/kept-turn-dirs.mjs";
import { statePaths } from "../../src/lib/runstate.mjs";
import { lockHeld, readLockOwner } from "../../src/lib/state-lock.mjs";
import { withTurnTmpdir } from "../../src/lib/turn-tmpdir.mjs";
import { executeRoleCommand } from "../../src/role/index.mjs";
import {
  basicDeps,
  cleanup,
  dispatchArgv,
  INIT_OVERRIDES,
  initRun,
  newCleanRunRepo,
  newRunRepo as newRealRunRepo,
  readRepoState,
  REPORT,
  stdinPrompt,
  withRepo,
} from "./helpers.mjs";
import { removePath } from "../fs-helpers.mjs";
import { deadPid, processExists } from "../process-helpers.mjs";
import { within } from "../wait-helpers.mjs";

const newRunRepo = () => newCleanRunRepo(gitDouble);

// Passes every state write through, except the ones that a test arms to fail after the record write
// of a turn directory. `failures` is how many of the next writes throw, `Infinity` for every one.
const stateWrites = vi.hoisted(() => ({ failures: 0, count: 0 }));
vi.mock("../../src/lib/atomic-write.mjs", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    writeFileAtomic: async (...args) => {
      stateWrites.count += 1;
      if (stateWrites.failures > 0) {
        stateWrites.failures -= 1;
        throw new Error("EIO: injected state write failure");
      }
      return real.writeFileAtomic(...args);
    },
  };
});

const ROLE = fileURLToPath(new URL("../../src/role/index.mjs", import.meta.url));
const scratches = [];
// Every spawned dispatch, so teardown ends it on every path, a startup timeout included.
const dispatches = [];
// A live child that a case records as the child of a dead turn, so teardown ends it too.
const children = [];
// The fake `codex` pid and start time of each `killedDispatch` scratch, so teardown can narrow
// pid reuse. An unread identity falls back to the pid-only cleanup.
const fakeStarts = new Map();

/** Starts a live node process, to stand as the child of a dead turn. */
function liveChild() {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
  });
  children.push(child);
  return child;
}

/** Ends a recorded live child and waits for the process to go. */
async function endChild(child) {
  child.kill("SIGKILL");
  await vi.waitFor(() => expect(processExists(child.pid)).toBe(false), { timeout: 5000 });
}

// A group leader that starts one member, prints the member pid, and exits when its stdin ends.
// Windows keeps the member past the leader only when it is detached. POSIX keeps it in the group of
// the leader only when it is not.
const GROUP_LEADER = `
const member = require("node:child_process").spawn(
  process.execPath,
  ["-e", "setInterval(() => {}, 1000)"],
  { stdio: "ignore", detached: process.platform === "win32" },
);
member.unref();
process.stdout.write(String(member.pid));
process.stdin.resume().on("end", () => process.exit(0));
`;

/**
 * Starts a group leader with one member, to stand as the CLI child of a dead turn. `leave` ends the
 * leader and keeps the member. `end` ends the member and waits until no process is left below.
 */
async function ledGroup() {
  const leader = spawn(process.execPath, ["-e", GROUP_LEADER], {
    detached: process.platform !== "win32",
    stdio: ["pipe", "pipe", "ignore"],
  });
  children.push(leader);
  const [text] = await once(leader.stdout, "data");
  const pid = Number(String(text));
  const member = { pid, kill: (signal) => process.kill(pid, signal) };
  children.push(member);
  let record;
  return {
    leader,
    async leave() {
      record = await turnChildRecord(leader);
      const exited = once(leader, "exit");
      leader.stdin.end();
      await exited;
    },
    async end() {
      await endChild(member);
      children.splice(children.indexOf(member), 1);
      await waitForNoneBelow(record);
    },
  };
}

// The pid that the fake `codex` of `scratch` wrote as its first action, or null when it never ran.
async function fakePid(scratch) {
  const pid = Number(await readFile(join(scratch, "pid.txt"), "utf8").catch(() => ""));
  return pid > 0 ? pid : null;
}

// Ends a dispatcher and every process below it, with no window between a spawn and its end. On
// POSIX the dispatcher is stopped first, so it spawns nothing more, then every descendant that the
// process table shows is ended, then the dispatcher. A process group would miss a child that
// starts its own group. On Windows `taskkill /T` walks the tree.
async function endTree(child) {
  try {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/T", "/F", "/PID", String(child.pid)], { stdio: "ignore" });
      return;
    }
    process.kill(child.pid, "SIGSTOP");
    const table = await readProcessTable();
    const below = new Set([child.pid]);
    for (let grew = true; grew;) {
      grew = false;
      for (const { pid, ppid } of table) {
        if (below.has(ppid) && !below.has(pid)) {
          below.add(pid);
          grew = true;
        }
      }
    }
    for (const pid of below) process.kill(pid, "SIGKILL");
  } catch {
    // The tree is already gone, or the table is unreadable and the pid fallback decides.
    if (process.platform !== "win32") child.kill("SIGKILL");
  }
}

// Ends every spawned dispatcher and every fake `codex`, on every path of a test, a startup timeout
// included: the tree of a live dispatcher first, then each fake by the pid-only cleanup. When a
// start time was recorded, the signal waits for that identity; an unread identity falls back to
// the pid-only cleanup.
async function endSpawned() {
  for (const child of dispatches.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once("exit", resolve));
      await endTree(child);
      await exited;
    }
  }
  for (const dir of scratches) {
    const fake = fakeStarts.get(dir);
    fakeStarts.delete(dir);
    if (fake === undefined) {
      // The cleanup for a fake whose pid was written but whose identity was never recorded.
      const pid = await fakePid(dir);
      if (pid !== null && processExists(pid)) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // The fake ended between the check and the signal.
        }
      }
      continue;
    }
    const signal = fake.startTime === undefined ? processExists(fake.pid) : await ownerAlive(fake);
    if (signal) {
      try {
        process.kill(fake.pid, "SIGKILL");
      } catch {
        // The fake ended between the check and the signal.
      }
    }
  }
  for (const child of children.splice(0)) {
    if (processExists(child.pid)) child.kill("SIGKILL");
  }
}

afterEach(async () => {
  gitDouble.answer = null;
  stateWrites.failures = 0;
  vi.unstubAllEnvs();
  await endSpawned();
  await cleanup();
  for (const dir of scratches.splice(0)) await removePath(dir);
});

// A fake `codex` that waits `FAKE_CODEX_START_DELAY_MS` before its first statement, writes its pid in
// a path that the test owns, reports its temporary directory after `FAKE_CODEX_DELAY_MS`, leaves a
// file in that directory, and hangs, so a test can kill the dispatch that owns it mid-turn.
const FAKE_CODEX = `
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.env.FAKE_CODEX_START_DELAY_MS));
const fs = require("fs");
const dir = process.env.TMPDIR;
fs.writeFileSync(process.env.FAKE_CODEX_PID, String(process.pid));
setTimeout(() => {
  fs.writeFileSync(process.env.FAKE_CODEX_REPORT, JSON.stringify({ pid: process.pid, dir }));
  fs.writeFileSync(dir + "/leftover.txt", "x");
}, Number(process.env.FAKE_CODEX_DELAY_MS));
setInterval(() => {}, 1000);
setTimeout(() => process.exit(0), 60000);
`;

// The killed-turn wait keeps the 5 s bound and 50 ms poll. The state read after the kill is a
// read only, so it has its own bound; the recovery call is awaited to completion, so no work of it
// survives teardown.
const DEAD_TURN_WAIT_MS = 5000;
const DEAD_TURN_POLL_MS = 50;
const STATE_READ_BOUND_MS = 5000;
// The case's own timeout and the margin kept to report a budget failure before it.
const CASE_TIMEOUT_MS = 60_000;
const CASE_MARGIN_MS = 2000;
const STATE_READ_RESERVE_MS = 1000;
// The wait reserves this much of its bound to end a timed-out descendant read and await its
// settlement, so the read's helper cannot outlive the wait. It is taken from the bound.
const DESCENDANT_SETTLE_RESERVE_MS = 1000;
// The product bounds one process-table read at 30 s (ADR 0036 decision 2). The descendant phase
// keeps that bound instead of a share of the 5 s liveness bound (issue #2170).
const DESCENDANT_READ_BOUND_MS = 30_000;
// The read timeout is sampled before the spawn call, so it also covers that call and the
// child's start. One second is the same reserve the product gives the settlement.
const DESCENDANT_LAUNCH_ALLOWANCE_MS = 1000;
// The least read timeout that is worth starting.
const DESCENDANT_MIN_READ_MS = 1000;
// Poll interval of the descendant read race; the read itself blocks.
const DESCENDANT_POLL_MS = 10;
// 15 s is the success cutoff of the below-child wait. A read child that never exits can delay the
// failure until about 24 s, which leaves about 36 s of the 60 s case timeout.
const BELOW_GONE_BOUND_MS = 15_000;
// The liveness read keeps this much of its bound to end a timed-out product query and await its
// settlement, so the query cannot outlive the wait. It is taken from the read bound.
const LIVENESS_SETTLE_RESERVE_MS = 1000;

/**
 * Races one liveness read against `deadline`. A read that reaches it is awaited until
 * `settleDeadline`, measured when the settlement timer starts, so no product query outlives the
 * shared budget; a read that still does not settle is reported as unsettled and the wait goes on
 * to teardown. The query's own timeout is shorter than the read deadline (see
 * `readTurnLiveness`).
 */
async function readLiveness(
  promise,
  deadline,
  label,
  settleDeadline,
  now = () => performance.now(),
) {
  const bound = Math.max(0, deadline - now());
  const settled = promise.then(
    (value) => ({ value }),
    (error) => ({ error: error instanceof Error ? error.message : String(error) }),
  );
  let timer;
  const outcome = await Promise.race([
    settled,
    new Promise((resolve) => {
      timer = setTimeout(() => resolve({ timedOut: true }), bound);
    }),
  ]).finally(() => clearTimeout(timer));
  if (outcome.timedOut !== true) {
    return outcome;
  }
  // One clock sample when the settlement timer starts: a duration measured before the read would
  // run past the shared case deadline.
  const settleBound = settleDeadline - now();
  const late =
    settleBound > 0
      ? await within(settled, settleBound, `${label} settlement`).then(
          (value) => ({ value }),
          () => ({ unsettled: true }),
        )
      : { unsettled: true };
  if (late.unsettled === true) {
    return {
      error: `${label} did not finish within ${Math.round(bound)} ms and its read did not settle before the case deadline`,
    };
  }
  return {
    error:
      `${label} did not finish within ${Math.round(bound)} ms` +
      (late.value.error === undefined ? "" : ` (${late.value.error})`),
  };
}

/**
 * The liveness of the killed turn: `lockHeld` for the state lock, and `ownerAlive` with the
 * recorded start time for each child. Each poll builds a single-use start-time cache, so it applies
 * a fresh read with no value carried from an earlier poll, as lock acquisition does. The start-time
 * probe samples the clock when it is called, after the lock file read, against the absolute shared
 * `deadline`; it computes a whole-millisecond timeout rounded down and starts no query unless the
 * timeout is at least 1 ms after the settlement reserve. Each read is bounded by `deadline` and its
 * timed-out settlement by `settleDeadline`.
 */
async function readTurnLiveness(
  { lockFile, lockPid, child, fake },
  deadline,
  settleDeadline,
  { now = () => performance.now(), probe = processStartTime } = {},
) {
  // One single-use cache for all three roles, with a per-role wrapper that records what its call got.
  const outcomesByKey = new Map();
  let active;
  const record = (state, outcome) => {
    state.outcome = outcome;
    outcomesByKey.set(state.key, { ...outcome });
  };
  const shared = startTimeCache({
    probe: (pid) => {
      const state = active;
      state.ran = true;
      const launchedAt = now();
      const timeoutMs = Math.floor(deadline - launchedAt) - LIVENESS_SETTLE_RESERVE_MS;
      if (timeoutMs < 1) {
        record(state, { status: "no-budget", stamp: null });
        return null;
      }
      let pending;
      try {
        pending = probe(pid, { timeoutMs });
      } catch (error) {
        record(state, {
          status: "error",
          stamp: null,
          returnedAt: now(),
          error: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }
      return Promise.resolve(pending).then(
        (stamp) => {
          const valid = typeof stamp === "string" && stamp.length > 0;
          record(state, {
            status: valid ? "stamp" : "empty",
            stamp: valid ? stamp : null,
            returnedAt: now(),
          });
          return stamp;
        },
        (error) => {
          record(state, {
            status: "error",
            stamp: null,
            returnedAt: now(),
            error: error instanceof Error ? error.message : String(error),
          });
          throw error;
        },
      );
    },
    monotonic: now,
  });
  const roleCache = () => {
    const outcome = { status: "not-probed" };
    const cache = {
      async probe(pid, recorded) {
        const state = { key: `${pid}\u0000${recorded}`, ran: false };
        active = state;
        try {
          const stamp = await shared.probe(pid, recorded);
          if (state.ran) {
            Object.assign(outcome, state.outcome);
          } else {
            const cached = outcomesByKey.get(state.key);
            if (cached !== undefined) Object.assign(outcome, cached);
          }
          return stamp;
        } catch (error) {
          if (state.ran && state.outcome !== undefined) Object.assign(outcome, state.outcome);
          throw error;
        }
      },
      forget(pid) {
        shared.forget(pid);
      },
    };
    return { cache, outcome };
  };
  const lockRead = roleCache();
  const childRead = roleCache();
  const fakeRead = roleCache();
  const [lock, childAlive, fakeAlive] = await Promise.all([
    readLiveness(
      lockHeld(lockFile, lockRead.cache),
      deadline,
      `the state lock read for pid ${lockPid ?? "none"}`,
      settleDeadline,
      now,
    ),
    readLiveness(
      ownerAlive(child, childRead.cache),
      deadline,
      `the child liveness read for pid ${child.pid}`,
      settleDeadline,
      now,
    ),
    readLiveness(
      ownerAlive(fake, fakeRead.cache),
      deadline,
      `the fake codex liveness read for pid ${fake.pid}`,
      settleDeadline,
      now,
    ),
  ]);
  return {
    lock,
    child: childAlive,
    fake: fakeAlive,
    probes: {
      lock: { ...lockRead.outcome },
      child: { ...childRead.outcome },
      fake: { ...fakeRead.outcome },
    },
  };
}

/**
 * The live process below the recorded child, as the removal's Windows process-table check reads
 * it, or null. A console host of the cmd shim belongs to the table tree too, so the wait applies
 * the same rule as the removal instead of the recorded pids alone.
 */
function liveBelow(rootPid, table, childStartTime) {
  const match = /^win32-creation:(\d{1,15})$/.exec(childStartTime ?? "");
  const childSecond = match === null ? null : Number(match[1]);
  const second = (created) => {
    const value = typeof created === "string" && /^\d+$/.test(created) ? Number(created) : created;
    return Number.isInteger(value) ? value : null;
  };
  const predates = (created) => {
    const value = second(created);
    return childSecond !== null && value !== null && value < childSecond;
  };
  const micros = (value) => (Number.isSafeInteger(value) ? value : null);
  const rootRow = table.find((row) => row.pid === rootPid);
  const rootSecond = rootRow === undefined ? null : second(rootRow.created);
  const laterMicros =
    childSecond !== null && rootSecond !== null && rootSecond > childSecond
      ? micros(rootRow.createdMicros)
      : null;
  const reached = new Set([rootPid]);
  for (let grew = true; grew;) {
    grew = false;
    for (const { pid, ppid, created, createdMicros } of table) {
      if (!reached.has(ppid) || reached.has(pid) || predates(created)) continue;
      if (ppid === rootPid && laterMicros !== null) {
        const value = micros(createdMicros);
        if (value !== null && value > laterMicros) continue;
      }
      reached.add(pid);
      grew = true;
    }
  }
  reached.delete(rootPid);
  const pid = reached.values().next().value;
  if (pid === undefined) return null;
  const row = table.find((entry) => entry.pid === pid);
  return { pid, ppid: row?.ppid, created: row?.created, name: row?.name };
}

/**
 * Waits until the product table read finds no process below the recorded child, by the rule of
 * `liveBelow`. It passes only on an empty table that settles within `boundMs`, and a failed read
 * never counts as no process. Each read gets a whole-second timeout and a forced-end delay that fit
 * before `boundMs` ends. When no further read of 1 s or more fits, it rejects with the last found
 * process and read failure. It awaits each started read, so it can reject after `boundMs`. `exec`
 * gives up on a read child that never exits `KILL_GRACE_MS` after the read timeout.
 */
async function waitForNoneBelow(
  { pid, startTime },
  {
    boundMs = BELOW_GONE_BOUND_MS,
    readTable = readProcessTableWithCreation,
    now = () => performance.now(),
    sleep = delay,
  } = {},
) {
  const deadline = now() + boundMs;
  let found;
  let readFailure;
  for (;;) {
    // Whole seconds keep the millisecond timeout whole for execa. A timeout of 0 means no bound.
    const timeout = Math.floor((deadline - now() - DESCENDANT_SETTLE_RESERVE_MS) / 1000);
    if (timeout < 1) break;
    try {
      const rows = await readTable({
        timeout,
        forceKillAfterDelay: DESCENDANT_SETTLE_RESERVE_MS,
      });
      const below = liveBelow(pid, rows, startTime);
      if (below !== null) found = below;
      else if (now() <= deadline) return;
    } catch (error) {
      readFailure = error.message;
    }
    await sleep(Math.min(DESCENDANT_POLL_MS, Math.max(0, deadline - now())));
  }
  let last = "no process was read";
  if (found !== undefined) {
    const readable = typeof found.name === "string" && found.name.trim() !== "";
    const name = readable ? `name ${found.name}` : "name unreadable";
    const created = /^\d+$/.test(String(found.created)) ? found.created : "unreadable";
    last = `last found: ${name}, pid ${found.pid}, parent pid ${found.ppid}, creation time ${created}`;
  }
  const failed = readFailure === undefined ? "" : `; read failure: ${readFailure}`;
  throw new Error(`no empty read below child pid ${pid} within ${boundMs} ms; ${last}${failed}`);
}

const PROCESS_TABLE_READ =
  "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,@{Name='CreationSeconds';Expression={[DateTimeOffset]::new($_.CreationDate).ToUnixTimeSeconds()}},@{Name='CreationMillis';Expression={[DateTimeOffset]::new($_.CreationDate).ToUnixTimeMilliseconds()}},@{Name='CreationMicros';Expression={[long][decimal]::Floor(([DateTimeOffset]::new($_.CreationDate).UtcTicks - 621355968000000000) / [decimal]10)}},Name | ConvertTo-Json -Compress";

/**
 * Maps one reader outcome and its output to `{ value }` or `{ error }`. As the product's
 * process-table read does, an error event, a signal exit, a nonzero exit, or output that is not
 * JSON is a failed read, never a table with no descendants.
 */
function descendantReadResult(outcome, stdout, rootPid, childStartTime) {
  if (outcome.error !== undefined) {
    return {
      error: outcome.error instanceof Error ? outcome.error.message : String(outcome.error),
    };
  }
  if (outcome.signal !== null && outcome.signal !== undefined) {
    return { error: `the process-table read was killed by ${outcome.signal}` };
  }
  if (outcome.code !== 0) {
    return { error: `the process-table read exited with code ${outcome.code}` };
  }
  let parsed;
  try {
    parsed = JSON.parse(stdout.trim() || "[]");
  } catch {
    return { error: "the process-table read returned output that is not JSON" };
  }
  const rows = (Array.isArray(parsed) ? parsed : [parsed]).map((row) => {
    const millis = Number(row?.CreationMillis);
    return {
      pid: Number(row?.ProcessId),
      ppid: Number(row?.ParentProcessId),
      created: row?.CreationSeconds ?? null,
      createdMs:
        row?.CreationMillis !== null && row?.CreationMillis !== undefined && Number.isFinite(millis)
          ? millis
          : null,
      createdMicros: row?.CreationMicros ?? null,
      name: String(row?.Name ?? ""),
    };
  });
  const row = rows.find((entry) => entry.pid === rootPid) ?? null;
  return { value: liveBelow(rootPid, rows, childStartTime), row };
}

/**
 * Starts one Windows process-table read as a child that the test owns. `result` settles with
 * `{ value }` or `{ error }` on the child's close or error. `killAt` is the absolute time,
 * computed before the spawn, at which the read kills itself, so a launch delay does not move
 * the kill past the settlement reserve. The timer is cleared on that settlement or on
 * `detach`, which removes the listeners this reader added and unrefs a child that did not
 * settle. `stop` kills the child as the wait's backstop.
 */
function readBelow(
  turn,
  killAt,
  now = () => performance.now(),
  spawnChild = spawn,
  platform = process.platform,
) {
  // The PowerShell read and its timer run on Windows only. `platform` lets a test drive this branch
  // on every host with a fake child.
  if (platform !== "win32") {
    return {
      result: Promise.resolve({ value: null }),
      timedOut: false,
      stop: async () => {},
      detach: () => {},
    };
  }
  const child = spawnChild(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", PROCESS_TABLE_READ],
    { stdio: ["ignore", "pipe", "ignore"], windowsHide: true },
  );
  let stdout = "";
  const onData = (chunk) => {
    stdout += chunk;
  };
  child.stdout?.setEncoding?.("utf8");
  child.stdout?.on?.("data", onData);
  let settle;
  const settled = new Promise((resolve) => {
    settle = resolve;
  });
  let timedOut = false;
  const kill = () => {
    timedOut = true;
    try {
      child.kill("SIGKILL");
    } catch {
      // The reader ended between the kill and the signal.
    }
  };
  let timer;
  const onClose = (code, signal) => {
    clearTimeout(timer);
    settle({ code, signal });
  };
  const onError = (error) => {
    clearTimeout(timer);
    settle({ error });
  };
  child.once("close", onClose);
  child.once("error", onError);
  // The kill time was computed before the spawn, so the launch is already spent. Arm what is
  // left of it, and kill at once when the launch used it all.
  const untilKill = killAt - now();
  if (untilKill <= 0) {
    kill();
  } else {
    timer = setTimeout(kill, untilKill);
  }
  return {
    result: settled.then((outcome) =>
      descendantReadResult(outcome, stdout, turn.child.pid, turn.child.startTime),
    ),
    get timedOut() {
      return timedOut;
    },
    stop: kill,
    detach: () => {
      clearTimeout(timer);
      child.off?.("close", onClose);
      child.off?.("error", onError);
      child.stdout?.off?.("data", onData);
      child.unref?.();
    },
  };
}

// One role's start-time probe history from the wait, or a note that it was not recorded.
function describeProbe(role, source, read) {
  const probe = source?.[role];
  if (probe === undefined) return "start-time probe not recorded";
  const status = probe.finalStatus ?? probe.status;
  const lastStamp =
    typeof probe.lastStamp === "string"
      ? probe.lastStamp
      : status === "stamp" && typeof probe.stamp === "string"
        ? probe.stamp
        : undefined;
  const parts = [];
  if (lastStamp !== undefined) {
    const returnedAtMs = probe.lastStampReturnedAtMs;
    const when = Number.isFinite(returnedAtMs)
      ? `returned ${Math.round(returnedAtMs)} ms after the wait start`
      : "returned at an unrecorded time";
    parts.push(`last probe stamp ${lastStamp} ${when}`);
  } else {
    parts.push("no start-time probe returned a stamp");
  }
  const probeOutcome =
    status === "no-budget"
      ? "no probe budget left"
      : status === "empty"
        ? "returned nothing"
        : status === "stamp"
          ? `returned stamp ${probe.finalStamp ?? probe.stamp ?? "unknown"}`
          : status === "error"
            ? `failed (${probe.finalError ?? probe.error ?? "unknown"})`
            : status === "not-probed"
              ? "no start-time probe ran"
              : "not recorded";
  if (read?.error !== undefined) {
    parts.push(`final liveness read did not finish (${read.error})`);
    parts.push(`probe outcome: ${probeOutcome}`);
    return parts.join("; ");
  }
  if (read?.value === true) {
    if (status === "no-budget") {
      parts.push("final read pid-only (no probe budget left)");
    } else if (status === "empty") {
      parts.push("final read pid-only (probe returned nothing)");
    } else if (status === "stamp") {
      parts.push(`final read probed (stamp ${probe.finalStamp ?? probe.stamp ?? "unknown"})`);
    } else if (status === "not-probed") {
      parts.push("final read alive; no start-time probe ran");
    } else {
      parts.push(`final read alive; probe outcome: ${probeOutcome}`);
    }
    return parts.join("; ");
  }
  if (read?.value === false) {
    parts.push("final read gone");
    parts.push(`probe outcome: ${probeOutcome}`);
    return parts.join("; ");
  }
  parts.push("final liveness read not recorded");
  parts.push(`probe outcome: ${probeOutcome}`);
  return parts.join("; ");
}

// One process-table read outcome, without its observation time.
function describeTableResult(turn, result) {
  if (result.timedOut === true) {
    return `unreadable (${result.error ?? "the process-table read timed out"})`;
  }
  if (result.error !== undefined) return `unreadable (${result.error})`;
  if (result.row === null) return `no row for pid ${turn.child.pid}`;
  if (result.row === undefined) return "row not recorded";
  const { row } = result;
  const name = row.name || "unknown";
  const ppid = Number.isFinite(row.ppid) ? row.ppid : "unknown";
  const created = Number.isFinite(row.createdMs)
    ? `${new Date(row.createdMs).toISOString()} (${row.createdMs} ms)`
    : row.created !== null && row.created !== undefined
      ? `${row.created} s`
      : "unknown";
  return `pid ${row.pid} name ${name}, parent pid ${ppid}, creation ${created}`;
}

// A process-table snapshot with its own read time relative to the wait start.
function describeTableSnapshot(turn, snapshot) {
  const label = snapshot.earlier === true ? "earlier process table read" : "process table read";
  const when = Number.isFinite(snapshot.atMs)
    ? `${Math.round(snapshot.atMs)} ms after the wait start`
    : "at an unrecorded time";
  return `${label} ${when}: ${describeTableResult(turn, snapshot.result)}`;
}

// The fresh read, why it could not start, and any earlier snapshot, each with its read time.
function describeTableDiagnostic(turn, diagnostic) {
  if (diagnostic === undefined) return null;
  const parts = [];
  if (diagnostic.noFresh !== undefined) {
    const when = Number.isFinite(diagnostic.atMs)
      ? ` at ${Math.round(diagnostic.atMs)} ms after the wait start`
      : "";
    parts.push(`no fresh process table read could start${when}: ${diagnostic.noFresh}`);
  }
  for (const snapshot of diagnostic.snapshots ?? []) {
    parts.push(describeTableSnapshot(turn, snapshot));
  }
  return parts.length === 0 ? null : parts.join("; ");
}

// The pids, recorded start times, liveness reads, and elapsed time of a killed-turn failure.
function describeTurn(
  { turnDir, lockPid, lockStartTime, child, fake, identityMs },
  reads,
  dispatcherExited,
  elapsedMs,
  diagnostics = {},
) {
  const status = (read) =>
    read === undefined
      ? "not read"
      : read.error !== undefined
        ? `not read (${read.error})`
        : read.value
          ? "alive"
          : "gone";
  const descendant = (read) =>
    read === undefined
      ? "not read"
      : read.timedOut === true
        ? "read timed out"
        : read.error !== undefined
          ? `not read (${read.error})`
          : read.value
            ? `alive (pid ${read.value.pid} ${read.value.name})`
            : "gone";
  const identityRead = identityMs === undefined ? "not recorded" : `${Math.round(identityMs)} ms`;
  const probes = diagnostics.probes ?? reads?.waitProbes;
  const probeNote = (role) =>
    probes === undefined ? "" : ` [${describeProbe(role, probes, reads?.[role])}]`;
  return (
    `the turn directory is ${existsSync(turnDir) ? "present" : "absent"} ${Math.round(elapsedMs)} ms after the kill; ` +
    `at the wait, state lock owner pid ${lockPid ?? "none"} (recorded start time ${lockStartTime ?? "unknown"}) ${status(reads?.lock)}${probeNote("lock")}; ` +
    `child pid ${child.pid} (recorded start time ${child.startTime ?? "unknown"}) ${status(reads?.child)}${probeNote("child")}; ` +
    `fake codex pid ${fake.pid} (recorded start time ${fake.startTime ?? "unknown"}, identity read ${identityRead}) ${status(reads?.fake)}${probeNote("fake")}; ` +
    `dispatcher ${dispatcherExited ? "exited" : "not exited"}; ` +
    `descendants ${descendant(reads?.below)}` +
    (reads?.belowIncomplete ? "; a later descendant read did not settle" : "")
  );
}

/**
 * Waits, with one bound fixed at the start, until the killed turn reads gone by the rule the next
 * call uses. On Windows, when `below` is given, it then reads the process table until no live
 * process is below the recorded child. The descendant phase ends at the earlier of its own product
 * read bound, `descendantBoundMs` (ADR 0036 decision 2), and the absolute case deadline. One clock
 * sample before the read's spawn gives the read its timeout: the phase time left minus the
 * settlement reserve and the launch allowance. The reader kills itself at that timeout, and once
 * the descendant phase has started a retry is gated only by the phase deadline. A read that does
 * not settle by the phase deadline is detached and fails the wait. When the phase finds no live
 * process, the wait reads the state lock's liveness rule once more with a fresh copy of the same
 * liveness bound, capped by the phase deadline, because the phase can outlast the read that started
 * it, and resolves only when that fresh read finds the turn gone. Another platform starts no
 * descendant read and keeps the 5 s liveness bound.
 * A read that reaches its deadline is awaited until the shared case deadline, measured when the
 * settlement timer starts, and an unsettled read is reported in the failure. `reads`, `below`,
 * `platform`, `now`, and `sleep` are injectable so a test drives the wait itself. Resolves with
 * the last reads; rejects with the pids, the reads, and the elapsed time.
 */
async function waitForKilledTurn(
  turn,
  {
    dispatcherExited,
    waitForFake = true,
    boundMs = DEAD_TURN_WAIT_MS,
    budgetMs = boundMs,
    pollMs = DEAD_TURN_POLL_MS,
    reads = readTurnLiveness,
    below = null,
    platform = process.platform,
    descendantBoundMs = DESCENDANT_READ_BOUND_MS,
    descendantReserveMs = 0,
    descendantLaunchMs = 0,
    descendantMinReadMs = 0,
    now = () => performance.now(),
    sleep = delay,
  } = {},
) {
  const effectiveBoundMs = Math.min(boundMs, budgetMs);
  const startedAt = now();
  const deadline = startedAt + effectiveBoundMs;
  const windowsBelow = platform === "win32" ? below : null;
  const reserveMs = platform === "win32" ? descendantReserveMs : 0;
  const launchMs = platform === "win32" ? descendantLaunchMs : 0;
  // One absolute deadline for every step after the kill, from the case budget that the caller
  // passes from the case start.
  const caseDeadline = startedAt + budgetMs;
  let last;
  let lastCompletedBelow;
  let lastCompletedBelowAtMs;
  let lastBelowRead;
  let belowDeadline;
  const probeDiagnostics = { lock: {}, child: {}, fake: {} };
  let probeDataSeen = false;
  const updateProbeDiagnostics = (read) => {
    const probes = read?.probes;
    if (probes === undefined) return;
    for (const role of ["lock", "child", "fake"]) {
      const probe = probes[role];
      if (probe === undefined) continue;
      probeDataSeen = true;
      const entry = probeDiagnostics[role];
      const returnedAtMs =
        typeof probe.returnedAt === "number" ? probe.returnedAt - startedAt : undefined;
      if (probe.status === "stamp" && typeof probe.stamp === "string") {
        entry.lastStamp = probe.stamp;
        entry.lastStampReturnedAtMs = returnedAtMs;
      }
      entry.finalStatus = probe.status;
      entry.finalStamp = typeof probe.stamp === "string" ? probe.stamp : null;
      if (probe.error !== undefined) entry.finalError = probe.error;
    }
  };
  const snapshotProbes = () => {
    if (!probeDataSeen) return undefined;
    return {
      lock: { ...probeDiagnostics.lock },
      child: { ...probeDiagnostics.child },
      fake: { ...probeDiagnostics.fake },
    };
  };
  const decorateLast = (value) => {
    const probes = snapshotProbes();
    return probes === undefined ? value : { ...value, waitProbes: probes };
  };
  const earlierSnapshots = () =>
    lastCompletedBelow === undefined
      ? []
      : [{ result: lastCompletedBelow, atMs: lastCompletedBelowAtMs, earlier: true }];
  const noFreshDiagnostic = (noFresh, atMs) => ({
    noFresh,
    atMs,
    snapshots: earlierSnapshots(),
  });
  // On a failed wait, read the process table once more for the recorded child's row, inside the
  // case deadline and its kill and settlement reserves. A failed read is reported, never thrown.
  // A descendant-phase failure reports the read that just ended and starts no second read.
  const readFailureTable = async (descendant, elapsedMs) => {
    if (platform !== "win32") return undefined;
    if (descendant) {
      if (lastBelowRead === undefined) return undefined;
      const snapshots = [{ result: lastBelowRead.result, atMs: lastBelowRead.atMs }];
      if (lastBelowRead.incomplete === true && lastCompletedBelow !== undefined) {
        snapshots.push({
          result: lastCompletedBelow,
          atMs: lastCompletedBelowAtMs,
          earlier: true,
        });
      }
      return { snapshots };
    }
    if (windowsBelow === null) {
      return noFreshDiagnostic("no process-table reader is configured", elapsedMs);
    }
    const readAt = now();
    const readAtMs = readAt - startedAt;
    const remainingMs = caseDeadline - readAt;
    const readBudgetMs = Math.min(descendantBoundMs, remainingMs);
    if (readBudgetMs <= reserveMs + launchMs) {
      return noFreshDiagnostic(
        `no process-table read could start inside the case deadline (${Math.round(Math.max(0, remainingMs))} ms remained)`,
        readAtMs,
      );
    }
    const readTimeoutMs = readBudgetMs - reserveMs - launchMs;
    if (readTimeoutMs < Math.max(1, descendantMinReadMs)) {
      return noFreshDiagnostic(
        `no process-table read could settle inside the case deadline (${Math.round(remainingMs)} ms remained)`,
        readAtMs,
      );
    }
    let reader;
    try {
      reader = windowsBelow(turn, readAt + readTimeoutMs, now);
    } catch (error) {
      return {
        snapshots: [
          {
            result: { error: error instanceof Error ? error.message : String(error) },
            atMs: now() - startedAt,
          },
        ],
      };
    }
    const timedOutDiagnostic = (error, snapshotAtMs) => ({
      snapshots: [{ result: { timedOut: true, error }, atMs: snapshotAtMs }],
    });
    let settled = false;
    let result;
    let settledAt;
    const pending = Promise.resolve(reader.result).then(
      (value) => {
        settled = true;
        result = value;
        settledAt = now();
      },
      (error) => {
        settled = true;
        result = { error: error instanceof Error ? error.message : String(error) };
        settledAt = now();
      },
    );
    await Promise.resolve();
    while (!settled && now() < caseDeadline) {
      await sleep(Math.min(DESCENDANT_POLL_MS, Math.max(0, caseDeadline - now())));
    }
    if (!settled) {
      reader.stop?.();
      const waitMs = caseDeadline - now();
      const inTime =
        waitMs > 0
          ? await within(pending, waitMs, "the process-table read").then(
              () => true,
              () => false,
            )
          : false;
      if (!inTime) {
        reader.detach?.();
        return timedOutDiagnostic(
          "the process-table read did not settle inside the case deadline",
          now() - startedAt,
        );
      }
    }
    if (reader.timedOut === true || (settledAt !== undefined && settledAt > caseDeadline)) {
      const snapshotAtMs = settledAt === undefined ? now() - startedAt : settledAt - startedAt;
      return timedOutDiagnostic(
        "the process-table read timed out inside the case deadline",
        snapshotAtMs,
      );
    }
    return { snapshots: [{ result, atMs: settledAt - startedAt }] };
  };
  const failure = async (reason, { descendant = false } = {}) => {
    const elapsedMs = now() - startedAt;
    const dispatcher = dispatcherExited();
    const probes = snapshotProbes();
    const base = describeTurn(turn, last, dispatcher, elapsedMs, { probes });
    let diagnostic;
    try {
      diagnostic = await readFailureTable(descendant, elapsedMs);
    } catch (error) {
      diagnostic = {
        snapshots: [
          {
            result: { error: error instanceof Error ? error.message : String(error) },
            atMs: now() - startedAt,
          },
        ],
      };
    }
    const tableText = describeTableDiagnostic(turn, diagnostic);
    return new Error(`${tableText === null ? base : `${base}; ${tableText}`}; ${reason}`);
  };
  // The liveness gate starts at the fixed bound. A descendant phase can outlast its last read, so
  // after that phase the gate reads the rule again with a fresh copy of the same bound, still capped
  // by the phase deadline and the case budget: the lock rule is read once more before it resolves.
  let livenessDeadline = deadline;
  let livenessBoundMs = effectiveBoundMs;
  let recheckLiveness = false;
  let descendantPhase = false;

  for (;;) {
    if (!descendantPhase) {
      // One clock sample admits the read. A second sample could reach the deadline and hand the
      // read a zero or negative bound after the admission check passed.
      const sampledAt = now();
      if (sampledAt >= livenessDeadline) {
        throw await failure(
          `the wait reached its ${livenessBoundMs} ms bound before the turn was gone`,
        );
      }
      const readResult = await reads(turn, livenessDeadline, caseDeadline, { now });
      updateProbeDiagnostics(readResult);
      last = readResult;
      if (lastCompletedBelow !== undefined) {
        last = { ...last, below: lastCompletedBelow };
      }
      const finishedAt = now();
      // The wait fails a liveness read that finishes after its bound, whether or not it read gone.
      if (finishedAt > livenessDeadline) {
        throw await failure(`the wait passed after its ${livenessBoundMs} ms bound`);
      }
      const gone =
        dispatcherExited() &&
        last.lock.value === false &&
        last.child.value === false &&
        (!waitForFake || last.fake.value === false);
      if (!gone) {
        if (finishedAt >= livenessDeadline) {
          throw await failure("the killed turn still reads as live");
        }
        await sleep(Math.min(pollMs, Math.max(0, livenessDeadline - now())));
        continue;
      }
      if (recheckLiveness) {
        return decorateLast(last);
      }
      if (windowsBelow === null) {
        if (now() <= livenessDeadline) {
          return decorateLast(last);
        }
        throw await failure(`the wait passed after its ${livenessBoundMs} ms bound`);
      }
      if (belowDeadline === undefined) {
        belowDeadline = Math.min(caseDeadline, finishedAt + descendantBoundMs);
      }
      descendantPhase = true;
    }
    // One clock sample before the read's spawn gives the read its timeout and decides whether it
    // starts at all. The phase deadline is the only gate once the phase has started.
    const sampledAt = now();
    const remainingMs = belowDeadline - sampledAt;
    if (remainingMs <= reserveMs) {
      throw await failure(
        `the wait reached its ${descendantBoundMs} ms descendant read bound before the read`,
        { descendant: true },
      );
    }
    const readTimeoutMs = remainingMs - reserveMs - launchMs;
    if (readTimeoutMs < descendantMinReadMs) {
      throw await failure(
        `the wait has ${Math.round(remainingMs)} ms left of its ${descendantBoundMs} ms descendant read bound and no read can settle inside it`,
        { descendant: true },
      );
    }
    let reader;
    try {
      reader = windowsBelow(turn, sampledAt + readTimeoutMs, now);
    } catch (error) {
      const errorResult = { error: error instanceof Error ? error.message : String(error) };
      lastBelowRead = { result: errorResult, atMs: now() - startedAt, incomplete: false };
      last = { ...last, below: errorResult };
      throw await failure("the descendant read failed", { descendant: true });
    }
    let settled = false;
    let result;
    let resultAtMs;
    const pending = Promise.resolve(reader.result).then(
      (value) => {
        settled = true;
        result = value;
        resultAtMs = now() - startedAt;
      },
      (error) => {
        settled = true;
        result = { error: error instanceof Error ? error.message : String(error) };
        resultAtMs = now() - startedAt;
      },
    );
    // Let a reader that already settled settle before the wait decides that it is late.
    await Promise.resolve();
    // The reader kills itself at its timeout. The phase deadline is only the backstop for a reader
    // that never settles.
    while (!settled && now() < belowDeadline) {
      await sleep(Math.min(DESCENDANT_POLL_MS, Math.max(0, belowDeadline - now())));
    }
    if (!settled) {
      reader.stop();
      // One clock sample decides the settlement wait. A zero or negative wait would schedule a
      // timer after the deadline, so it is skipped and the read is reported unsettled.
      const waitMs = belowDeadline - now();
      const inTime =
        waitMs > 0
          ? await within(pending, waitMs, "the descendant read").then(
              () => true,
              () => false,
            )
          : false;
      if (!inTime) {
        reader.detach?.();
        const timedOutResult = { timedOut: true, error: "the read did not settle" };
        lastBelowRead = {
          result: timedOutResult,
          atMs: now() - startedAt,
          incomplete: lastCompletedBelow !== undefined,
        };
        last = {
          ...last,
          below: lastCompletedBelow ?? timedOutResult,
          belowIncomplete: lastCompletedBelow !== undefined,
        };
        throw await failure("the descendant read did not settle before its bound", {
          descendant: true,
        });
      }
      const timedOutResult = { timedOut: true, error: "read timed out" };
      lastBelowRead = {
        result: timedOutResult,
        atMs: resultAtMs ?? now() - startedAt,
        incomplete: lastCompletedBelow !== undefined,
      };
      last = {
        ...last,
        below: lastCompletedBelow ?? timedOutResult,
        belowIncomplete: lastCompletedBelow !== undefined,
      };
      throw await failure("the descendant read timed out", { descendant: true });
    }
    if (reader.timedOut === true) {
      const timedOutResult = { timedOut: true, error: "read timed out" };
      lastBelowRead = {
        result: timedOutResult,
        atMs: resultAtMs ?? now() - startedAt,
        incomplete: lastCompletedBelow !== undefined,
      };
      last = {
        ...last,
        below: lastCompletedBelow ?? timedOutResult,
        belowIncomplete: lastCompletedBelow !== undefined,
      };
      throw await failure("the descendant read timed out", { descendant: true });
    }
    lastCompletedBelow = result;
    lastCompletedBelowAtMs = resultAtMs ?? now() - startedAt;
    lastBelowRead = {
      result,
      atMs: lastCompletedBelowAtMs,
      incomplete: false,
    };
    last = { ...last, below: result, belowIncomplete: false };
    if (result.error !== undefined || result.value !== null) {
      if (now() >= belowDeadline) {
        throw await failure("the killed turn still has a process below the recorded child", {
          descendant: true,
        });
      }
      await sleep(Math.min(pollMs, Math.max(0, belowDeadline - now())));
      continue;
    }
    // The descendant phase may outlast the liveness read that started it. The two failure reads
    // differ only in time: the recovery read the same lock owner pid later and found it live. A pid
    // reused after the earlier read, with no readable stamp for the new process, is the inferred
    // cause; the failed runs record no process at that pid. Read the lock rule again with a fresh
    // copy of the same liveness cap, still capped by the phase deadline, so the wait resolves only
    // on a read taken after the phase and no bound grows.
    const recheckAt = now();
    descendantPhase = false;
    recheckLiveness = true;
    livenessDeadline = Math.min(belowDeadline, recheckAt + effectiveBoundMs);
    livenessBoundMs = Math.round(livenessDeadline - recheckAt);
  }
}
/**
 * Starts a real `role dispatch` whose Codex turn hangs and kills the dispatch with SIGKILL mid-turn,
 * once the state file holds the child of the turn. The orphaned fake `codex` is ended unless
 * `keepChild` is set, and teardown ends it either way. Waits, with a bound, until the killed
 * dispatch, its recorded child, and every process below that child no longer read as live by the
 * rules that the state lock and the turn removal use, because the next call reads them as a lock
 * owner, as a child of the dead turn, and through the Windows process table. Returns the work tree,
 * the temporary directory of the turn (as the turn child saw it), the
 * temporary root that holds it, the pid of the fake `codex`, the time of the kill, and a function
 * that reports the pids, liveness reads, and elapsed time of a later failure.
 */
async function killedDispatch({
  keepChild = false,
  startupMs = 30_000,
  reportDelayMs = 0,
  startDelayMs = 0,
  deadline = Infinity,
} = {}) {
  const repo = await newRealRunRepo();
  const { lockFile } = statePaths({ cwd: repo });
  const scratch = await mkdtemp(join(tmpdir(), "dead-turn-"));
  scratches.push(scratch);
  const bin = join(scratch, "bin");
  const tmpRoot = join(scratch, "tmp");
  mkdirSync(bin);
  mkdirSync(tmpRoot);
  const script = join(bin, "fake-codex.cjs");
  const report = join(scratch, "report.json");
  const promptFile = join(scratch, "prompt.txt");
  await writeFile(script, FAKE_CODEX, "utf8");
  await writeFile(promptFile, "work it", "utf8");
  if (process.platform === "win32") {
    await writeFile(join(bin, "codex.cmd"), `@echo off\r\nnode "${script}"\r\n`);
  } else {
    await writeFile(join(bin, "codex"), `#!/bin/sh\nexec node '${script}'\n`, { mode: 0o755 });
  }
  const runner = [
    `import { main } from ${JSON.stringify(pathToFileURL(ROLE).href)};`,
    "await main(process.argv.slice(1));",
  ].join("\n");
  // Process: each dispatch runs as its own CLI, so a crash mid-turn leaves the directory behind.
  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      runner,
      "--",
      "dispatch",
      "--role",
      "worker",
      "--cwd",
      repo,
      "--parent-session",
      "dead-turn-session",
      "--task",
      "Fix the flaky test.",
      "--worker",
      "codex",
      "--reviewer",
      "codex",
      "--prompt-file",
      promptFile,
    ],
    {
      stdio: "ignore",
      env: {
        ...process.env,
        PATH: `${bin}${process.platform === "win32" ? ";" : ":"}${process.env.PATH}`,
        TMPDIR: tmpRoot,
        TEMP: tmpRoot,
        TMP: tmpRoot,
        FAKE_CODEX_REPORT: report,
        FAKE_CODEX_PID: join(scratch, "pid.txt"),
        FAKE_CODEX_DELAY_MS: String(reportDelayMs),
        FAKE_CODEX_START_DELAY_MS: String(startDelayMs),
      },
    },
  );
  dispatches.push(child);
  let dispatcherExited = false;
  child.once("exit", () => {
    dispatcherExited = true;
  });
  let turn;
  let recordedChild;
  await vi.waitFor(
    async () => {
      turn = JSON.parse(await readFile(report, "utf8").catch(() => "null"));
      expect(turn?.pid).toBeGreaterThan(0);
      // The dispatch has recorded the child, so the kill leaves the record a recovery reads.
      const state = await readRepoState(repo).catch(() => null);
      recordedChild = state?.lastDispatch?.turnTmpdir?.child;
      expect(recordedChild?.pid).toBeGreaterThan(0);
    },
    { timeout: startupMs, interval: 100 },
  );
  // The lock owner is the dispatcher, and the fake codex is the child of the turn. Both start
  // times are read before the kill, so the wait can apply the same rule as the state lock.
  const lockOwner = await readLockOwner(lockFile);
  // The identity query runs before the kill, so it cannot extend the post-kill wait. Its elapsed
  // time is part of every later failure report.
  const identityStartedAt = performance.now();
  const fakeStartTime = (await processStartTime(turn.pid)) ?? undefined;
  const identityMs = performance.now() - identityStartedAt;
  const fake = { pid: turn.pid, startTime: fakeStartTime };
  fakeStarts.set(scratch, fake);
  const killedAt = Date.now();
  child.kill("SIGKILL");
  // The cleanup: signal the fake by pid when the dispatcher is killed, whether or not its
  // recorded identity was read. The recorded start time narrows the teardown signal; an unread
  // identity falls back to this pid-only cleanup.
  if (!keepChild && processExists(turn.pid)) {
    try {
      process.kill(turn.pid, "SIGKILL");
    } catch {
      // The child ended between the check and the signal; the wait below confirms it.
    }
  }
  // Windows keeps a killed process in the process table while a handle to it is open. The next call
  // reads the dispatcher pid as the state-lock owner and the recorded child as the child of the dead
  // turn, so either one that still looks live refuses the lock or keeps the turn directory. The
  // wait uses the state lock's rule (`lockHeld`) and the turn removal's rule (`ownerAlive`) with a
  // fresh read for every poll, and starts no read at or after its bound. The dispatcher exit waits
  // in the same bound, so a late exit event cannot hold the case past it.
  const turnLiveness = {
    turnDir: turn.dir,
    lockFile,
    lockPid: lockOwner?.pid,
    lockStartTime: lockOwner?.startTime,
    child: { pid: recordedChild.pid, startTime: recordedChild.startTime },
    fake,
    identityMs,
  };
  const reads = await waitForKilledTurn(turnLiveness, {
    dispatcherExited: () => dispatcherExited,
    waitForFake: !keepChild,
    // The removal keeps the directory while a process below the recorded child may run, and the
    // console host of the cmd shim is one, so the wait applies that rule before the next call. The
    // reserve ends and awaits a timed-out read inside the same bound.
    below: keepChild ? null : readBelow,
    descendantReserveMs: DESCENDANT_SETTLE_RESERVE_MS,
    descendantLaunchMs: DESCENDANT_LAUNCH_ALLOWANCE_MS,
    descendantMinReadMs: DESCENDANT_MIN_READ_MS,
    budgetMs: Math.max(0, deadline - Date.now()),
  });
  return {
    repo,
    turnDir: turn.dir,
    tmpRoot,
    childPid: turn.pid,
    killedAt,
    diagnose: () => describeTurn(turnLiveness, reads, dispatcherExited, Date.now() - killedAt),
    recoveryBudgetMs: () => Math.max(0, deadline - Date.now()),
  };
}

// The recovery call inherits the temporary directory that held the turn directory, as a call of the
// same host does. A record of another parent is refused (issue #1216).
const nextCall = (repo, tmpRoot) => {
  for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, tmpRoot);
  return executeRoleCommand(withRepo(dispatchArgv(), repo), { ...basicDeps(), stdin: stdinPrompt });
};

const RECOVERY_STDERR_MAX_CHARS = 8192;
const RECOVERY_WARNING_LINE_MAX_CHARS = 300;
const RECOVERY_WARNING_LINES_MAX = 8;

// The recovery call's stderr warning lines, bounded, for a failure message.
function describeRecovery(recovered) {
  if (recovered === undefined) return "recovery call stderr not recorded";
  const stderr = typeof recovered.stderr === "string" ? recovered.stderr : "";
  const lines = stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /\bwarn:/i.test(line))
    .map((line) =>
      line.length > RECOVERY_WARNING_LINE_MAX_CHARS
        ? `${line.slice(0, RECOVERY_WARNING_LINE_MAX_CHARS)}...`
        : line,
    );
  const kept = lines.slice(-RECOVERY_WARNING_LINES_MAX);
  const omitted = lines.length - kept.length;
  const notes = [];
  if (recovered.stderrTruncated === true) {
    notes.push(`stderr bounded to last ${RECOVERY_STDERR_MAX_CHARS} chars`);
  }
  if (omitted > 0) notes.push(`${omitted} earlier warning line(s) omitted`);
  const suffix = notes.length === 0 ? "" : ` (${notes.join("; ")})`;
  return kept.length === 0
    ? `recovery call had no warning lines${suffix}`
    : `recovery call warnings: ${kept.join(" | ")}${suffix}`;
}

// Adds the recovery call's warning lines to a failure detail after the call ran.
function failureDetail(baseDetail, recovered) {
  return recovered === undefined ? baseDetail : `${baseDetail}; ${describeRecovery(recovered)}`;
}

// Prepends a failure detail to an error once, preserving the original error and message.
function withFailureDetail(error, detail) {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof Error) {
    if (!message.includes(detail)) error.message = `${detail}; ${message}`;
    return error;
  }
  return new Error(`${detail}; ${message}`);
}

// Runs the recovery as the real CLI in its own process, so the test can end it at the budget and
// await its close or error inside the remaining case budget. The child writes state, so no
// test-side timeout leaves it running. Its timer starts before the spawn, and its post-kill wait
// is computed from one clock sample against the case deadline, so a late timer cannot push the
// settlement past that deadline; a child that does not settle is unref'd.
// Process: the case already runs one real dispatch; this is the second entry point, and it lets the
// test meet the budget without a late state write.
async function recoveryCall(
  repo,
  tmpRoot,
  budgetMs,
  { spawnChild = spawn, now = () => performance.now() } = {},
) {
  const startedAt = now();
  // The case deadline is the recovery budget plus the state-read reserve.
  const caseDeadline = startedAt + budgetMs + STATE_READ_RESERVE_MS;
  const settleAfterKill = () => Math.min(STATE_READ_RESERVE_MS, caseDeadline - now());
  const runner = [
    `import { main } from ${JSON.stringify(pathToFileURL(ROLE).href)};`,
    "await main(process.argv.slice(1));",
  ].join("\n");
  const args = dispatchArgv().map((value) => (value === "<repo>" ? repo : value));
  // The timer starts before the spawn, so the spawn call and the launch are inside the budget.
  let timer;
  const expired = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ timedOut: true }), budgetMs);
  });
  let stdout = "";
  let stderr = "";
  let stderrTruncated = false;
  const withStderr = (error) => {
    error.stderr = stderr;
    error.stderrTruncated = stderrTruncated;
    return error;
  };
  let child;
  try {
    child = spawnChild(process.execPath, ["--input-type=module", "-e", runner, "--", ...args], {
      cwd: repo,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, TMPDIR: tmpRoot, TEMP: tmpRoot, TMP: tmpRoot },
    });
  } catch (error) {
    clearTimeout(timer);
    throw new Error(
      `the recovery call could not start: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  child.stdout?.setEncoding?.("utf8");
  child.stdout?.on?.("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr?.setEncoding?.("utf8");
  child.stderr?.on?.("data", (chunk) => {
    const next = stderr + String(chunk);
    if (next.length > RECOVERY_STDERR_MAX_CHARS) {
      stderr = next.slice(-RECOVERY_STDERR_MAX_CHARS);
      stderrTruncated = true;
    } else {
      stderr = next;
    }
  });
  // A failed launch emits `error` and may never emit `close`, so both settle the helper.
  let settle;
  const done = new Promise((resolve) => {
    settle = resolve;
  });
  child.once("close", (code, signal) => settle({ code, signal }));
  child.once("error", (error) => settle({ error }));
  let killed = false;
  try {
    const result = await Promise.race([done, expired]);
    if (result.timedOut) {
      killed = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // The launch already failed; no process runs.
      }
      const waitMs = settleAfterKill();
      if (waitMs <= 0) {
        child.unref?.();
        throw withStderr(new Error("the recovery call did not settle inside its case deadline"));
      }
      await within(done, waitMs, "the recovery call").catch(() => {
        child.unref?.();
        throw withStderr(new Error("the recovery call did not settle inside its case deadline"));
      });
      return { timedOut: true, code: null, stdout, stderr, stderrTruncated };
    }
    if (result.error !== undefined) {
      throw withStderr(
        new Error(
          `the recovery call could not start: ${result.error instanceof Error ? result.error.message : String(result.error)}`,
        ),
      );
    }
    return {
      timedOut: false,
      code: result.code,
      signal: result.signal,
      stdout,
      stderr,
      stderrTruncated,
    };
  } finally {
    clearTimeout(timer);
    if (!killed && child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        // The launch already failed; no process runs.
      }
      const waitMs = settleAfterKill();
      if (waitMs <= 0) {
        child.unref?.();
      } else {
        await within(done, waitMs, "the recovery call").catch(() => child.unref?.());
      }
    }
  }
}

// Runs another role operation on the run in `repo`, under the temporary root of its killed
// dispatch, so a re-check of the kept turn directory meets the record origin check.
const laterCall = (repo, tmpRoot, argv) => {
  for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, tmpRoot);
  return executeRoleCommand(withRepo(argv, repo), { ...basicDeps(), stdin: stdinPrompt });
};

// The child record of a kept turn: the pid and, when readable, the start time that tells a reused
// pid from the recorded child, as the real dispatch records it.
async function turnChildRecord(child) {
  if (!child) {
    return { pid: await deadPid() };
  }
  return { pid: child.pid, startTime: (await processStartTime(child.pid)) ?? undefined };
}

// Turns the run in `repo` into an interrupted run that kept a turn directory whose recorded child
// is dead. Returns the directory and the temporary root that holds it.
async function interruptedWithKeptDir(repo, { child } = {}) {
  const made = await keptTurnDir();
  const state = await readRepoState(repo);
  state.lifecycle = "interrupted";
  // A dispatch that dies mid-turn records no turn of its own.
  state.turns = [];
  state.lastDispatch = {
    role: "worker",
    at: new Date().toISOString(),
    turnTmpdir: { ...made.record, child: await turnChildRecord(child) },
  };
  await writeFile(
    statePaths({ cwd: repo }).stateFile,
    `${JSON.stringify(state, null, 2)}\n`,
    "utf8",
  );
  return { dir: made.dir, tmpRoot: made.tmpRoot };
}

// Turns the run in `repo` into the state that a dispatch process leaves when it dies mid-turn: the
// durable `dispatched` lifecycle and the record of the turn directory, with a dead child.
async function dispatchedWithKeptDir(repo, { child, tmpRoot } = {}) {
  const made = await keptTurnDir(tmpRoot);
  const state = await readRepoState(repo);
  state.lifecycle = "dispatched";
  // A dispatch that dies mid-turn records no turn of its own.
  state.turns = [];
  state.lastDispatch = {
    role: "worker",
    at: new Date().toISOString(),
    turnTmpdir: { ...made.record, child: await turnChildRecord(child) },
  };
  await writeFile(
    statePaths({ cwd: repo }).stateFile,
    `${JSON.stringify(state, null, 2)}\n`,
    "utf8",
  );
  return { dir: made.dir, tmpRoot: made.tmpRoot };
}

/** Makes a turn directory in a fresh temporary root, with the record that a killed turn leaves. */
async function keptTurnDir(root) {
  const tmpRoot = root ?? (await mkdtemp(join(tmpdir(), "kept-turn-")));
  if (!root) scratches.push(tmpRoot);
  const dir = await mkdtemp(join(tmpRoot, "al-"));
  writeFileSync(join(dir, "leftover.txt"), "x\n");
  const stat = lstatSync(dir, { bigint: true });
  return {
    dir,
    tmpRoot,
    record: {
      dir,
      parentReal: dirname(realpathSync.native(dir)),
      device: String(stat.dev),
      inode: String(stat.ino),
    },
  };
}

// Usefulness: verifies issue #1207 acceptance 1, that the call which marks a run `interrupted`
// after its dispatch process died mid-turn removes the directory of that turn.
// Process: this is the one real crash that proves a killed dispatch leaves its turn directory and
// state record for the next call. Every other case writes that state in process.
test(
  "the call that marks a killed dispatch interrupted removes its turn directory",
  async () => {
    const caseStartedAt = Date.now();
    const { repo, turnDir, tmpRoot, diagnose, recoveryBudgetMs } = await killedDispatch({
      deadline: caseStartedAt + CASE_TIMEOUT_MS - CASE_MARGIN_MS,
    });
    // Every failure past the kill reports the pids, the liveness reads, and the time from the kill
    // to the check (issue #2042).
    let recovered;
    const check = () => failureDetail(diagnose(), recovered);
    const withCheck = (error) => {
      if (recovered === undefined && error?.stderr !== undefined) recovered = error;
      return withFailureDetail(error, check());
    };
    try {
      expect(existsSync(turnDir), check()).toBe(true);

      // The identity read time is already spent from this budget. The recovery gets what remains,
      // less a reserve for the state read, and it runs in a process the test ends and awaits.
      const recoveryBudget = recoveryBudgetMs() - STATE_READ_RESERVE_MS;
      if (recoveryBudget <= 0) {
        throw new Error("the recovery budget is exhausted");
      }
      recovered = await recoveryCall(repo, tmpRoot, recoveryBudget);
      if (recovered.timedOut) {
        throw new Error(`the recovery call did not finish within ${recoveryBudget} ms`);
      }
      const next = {
        exitCode: recovered.code,
        payload: JSON.parse(recovered.stdout.trim().split("\n").at(-1)),
      };
      // The budget is checked before the read starts, so no read starts after its deadline.
      const readBudget = Math.min(STATE_READ_BOUND_MS, recoveryBudgetMs());
      if (readBudget <= 0) {
        throw new Error("the state-read budget is exhausted");
      }
      const stateRead = readRepoState(repo);
      stateRead.catch(() => {});
      const state = await within(stateRead, readBudget, "the state read");

      expect(next.exitCode, check()).toBe(1);
      expect(next.payload.error, check()).toContain("interrupted");
      expect(state.lifecycle, check()).toBe("interrupted");
      expect(existsSync(turnDir), check()).toBe(false);
      expect(readdirSync(tmpRoot), check()).toEqual([]);
    } catch (error) {
      throw withCheck(error);
    }
  },
  CASE_TIMEOUT_MS,
);

// The wait cases below drive `waitForKilledTurn`, the function the killed-dispatch case runs, with
// an injected read source and clock. No process is started.
const waitTurn = {
  turnDir: join(tmpdir(), "dead-turn-wait-absent"),
  lockPid: 1234,
  lockStartTime: "darwin-lstart:1000",
  child: { pid: 2345, startTime: "darwin-lstart:1000" },
  fake: { pid: 3456, startTime: "darwin-lstart:1000" },
  identityMs: 12,
};

// Usefulness: verifies issue #2042, that the wait asks the state lock's rule and not a recorded pid
// whether the turn is gone. Every recorded pid is this live process, so a pid-only gate holds the
// wait to its bound. Not redundant: the case's own wait is the function under test.
test("the dead-turn wait resolves when the lock rule reads every recorded pid gone", async () => {
  const liveTurn = {
    ...waitTurn,
    lockPid: process.pid,
    child: { pid: process.pid, startTime: "unused" },
    fake: { pid: process.pid, startTime: "unused" },
  };
  const reads = async () => ({
    lock: { value: false },
    child: { value: false },
    fake: { value: false },
  });
  let clock = 0;

  await expect(
    waitForKilledTurn(liveTurn, {
      dispatcherExited: () => true,
      boundMs: 100,
      pollMs: 10,
      reads,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    }),
  ).resolves.toEqual({
    lock: { value: false },
    child: { value: false },
    fake: { value: false },
  });
  expect(processExists(process.pid)).toBe(true);
});

// Usefulness: verifies issue #2042 blockers 2 and 3, that the wait reports the pids, the liveness
// reads, the identity read time, and the elapsed time at its bound, and starts no read after it.
// The case passes the budget left after the identity read, so the wait uses the smaller of the
// 5 s bound and that budget. Not redundant: no other case drives the shared budget or the failure text.
test("the dead-turn wait spends the budget left after the identity read", async () => {
  let clock = 0;
  let calls = 0;
  const reads = async () => {
    calls += 1;
    return { lock: { value: true }, child: { value: false }, fake: { value: false } };
  };

  const failure = await waitForKilledTurn(waitTurn, {
    dispatcherExited: () => true,
    budgetMs: 60,
    pollMs: 100,
    reads,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
  }).catch((error) => error);

  expect(failure).toBeInstanceOf(Error);
  expect(failure.message).toContain("state lock owner pid 1234");
  expect(failure.message).toContain("alive");
  expect(failure.message).toContain("identity read 12 ms");
  expect(failure.message).toContain("60 ms after the kill");
  expect(calls).toBe(1);
});

// Usefulness: verifies issue #2042 blocker 3, that a liveness read which reaches the wait bound is
// reported with its pid and elapsed time. Not redundant: the held-lock case never takes the read
// error path.
test("the dead-turn wait reports a liveness read that reaches its bound", async () => {
  let clock = 0;
  let calls = 0;
  const reads = async (_turn, remaining) => {
    calls += 1;
    clock += 100;
    return {
      lock: {
        error: `the state lock read for pid 1234 did not finish within ${Math.round(remaining)} ms`,
      },
      child: { value: false },
      fake: { value: false },
    };
  };

  const failure = await waitForKilledTurn(waitTurn, {
    dispatcherExited: () => true,
    boundMs: 100,
    pollMs: 10,
    reads,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
  }).catch((error) => error);

  expect(failure).toBeInstanceOf(Error);
  expect(failure.message).toContain(
    "the state lock read for pid 1234 did not finish within 100 ms",
  );
  expect(failure.message).toContain("100 ms after the kill");
  expect(calls).toBe(1);
});

// A completed descendant read, for the cases that never reach the stop time.
const completedBelow = (result) => ({ result: Promise.resolve(result), stop: async () => {} });

// Usefulness: verifies issue #2148, that the dead-turn wait applies the removal's Windows
// process-table rule and resolves only after the last process below the recorded child is gone,
// where a console host of the cmd shim can outlive every recorded pid. Not redundant: no other
// case drives the descendant rule, and the recorded pids are all gone on its first read.
test("the dead-turn wait waits for the recorded child's last descendant", async () => {
  let clock = 0;
  let belowCalls = 0;
  const reads = async () => ({
    lock: { value: false },
    child: { value: false },
    fake: { value: false },
  });
  const below = () => {
    belowCalls += 1;
    return completedBelow(
      belowCalls === 1 ? { value: { pid: 4567, name: "conhost.exe" } } : { value: null },
    );
  };

  const last = await waitForKilledTurn(waitTurn, {
    dispatcherExited: () => true,
    boundMs: 1000,
    pollMs: 10,
    reads,
    below,
    platform: "win32",
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
  });

  expect(last.below).toEqual({ value: null });
  expect(belowCalls).toBe(2);
});

// Usefulness: verifies issue #2279, that the wait reads the state lock's liveness rule again after
// the descendant phase instead of resuming from the read taken before it. Not redundant: the other
// descendant cases keep the lock gone, so none shows a fresh read that finds it live again.
// In-process: the injected reads return gone, then live for the lock after the descendant read.
test("the dead-turn wait re-reads the lock rule after the descendant phase", async () => {
  let clock = 0;
  let livenessCalls = 0;
  let belowCalls = 0;
  const reads = async () => {
    livenessCalls += 1;
    const live = livenessCalls === 2;
    return {
      lock: { value: live, seenAt: livenessCalls },
      child: { value: false, seenAt: livenessCalls },
      fake: { value: false, seenAt: livenessCalls },
    };
  };
  const below = () => {
    belowCalls += 1;
    return completedBelow({ value: null });
  };

  const last = await waitForKilledTurn(waitTurn, {
    dispatcherExited: () => true,
    boundMs: 1000,
    pollMs: 10,
    reads,
    below,
    platform: "win32",
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
  });

  expect(livenessCalls).toBe(3);
  expect(belowCalls).toBe(1);
  expect(last.lock).toEqual({ value: false, seenAt: 3 });
  expect(last.below).toEqual({ value: null });
});

// Usefulness: verifies the #2279 fix keeps the lock recheck inside the existing liveness cap
// instead of the descendant phase's remaining time. Not redundant: the #2279 case above does not
// inspect the deadline the recheck receives.
// In-process: the descendant read advances the clock 20 s, and the recheck records its deadline.
test("the dead-turn wait caps the lock recheck at the liveness bound", async () => {
  let clock = 0;
  let livenessCalls = 0;
  let recheckDeadline;
  const reads = async (_turn, deadline) => {
    livenessCalls += 1;
    if (livenessCalls === 2) recheckDeadline = deadline;
    return { lock: { value: false }, child: { value: false }, fake: { value: false } };
  };
  const below = () => {
    clock += 20_000;
    return completedBelow({ value: null });
  };

  const last = await waitForKilledTurn(waitTurn, {
    dispatcherExited: () => true,
    boundMs: 5000,
    budgetMs: 60_000,
    pollMs: 10,
    reads,
    below,
    platform: "win32",
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
  });

  expect(livenessCalls).toBe(2);
  expect(recheckDeadline - clock).toBeGreaterThan(0);
  expect(recheckDeadline - clock).toBeLessThanOrEqual(5000);
  expect(last.below).toEqual({ value: null });
});

// Usefulness: verifies one clock sample decides a liveness read and the read receives the absolute
// shared deadline, not a duration measured before an await. Not redundant: the other cases advance
// the clock only in sleep or reads, so none exposes the second sample.
// In-process: now advances past the bound between the admission check and the read.
test("the dead-turn wait starts a liveness read at the shared deadline", async () => {
  let samples = 0;
  let deadline;
  const reads = async (_turn, shared) => {
    deadline = shared;
    return { lock: { value: false }, child: { value: false }, fake: { value: false } };
  };
  const now = () => {
    samples += 1;
    return samples <= 2 ? 0 : 6000;
  };

  await waitForKilledTurn(waitTurn, {
    dispatcherExited: () => true,
    boundMs: 5000,
    pollMs: 10,
    reads,
    now,
    sleep: async () => {},
  }).catch(() => {});

  expect(deadline).toBe(5000);
});

// Usefulness: verifies a liveness read that reaches its bound waits for the underlying read to
// settle, so a product query cannot outlive the wait into teardown. Not redundant: no wait case
// observes the losing side of the read race.
// In-process: the helper settles after the race bound; no process is started.
test("a liveness read that reaches its bound waits for the read to settle", async () => {
  let settled = false;
  // The helper starts its 40 ms settlement only when the second clock sample releases it.
  // That sample is taken after the bound race times out, when the settlement timer starts,
  // so the helper cannot settle before the bound however long the start is delayed.
  // After the release it still settles later, so a read that does not wait for settlement
  // leaves `settled` false.
  let releaseHelper;
  const helperGate = new Promise((resolve) => {
    releaseHelper = resolve;
  });
  const helper = helperGate
    .then(() => delay(40))
    .then(() => {
      settled = true;
      return { value: false };
    });

  const startedAt = performance.now();
  // Only the first clock sample is fixed at `startedAt`, so the printed bound is exactly 10 ms.
  // Later samples use the real clock, so the settlement wait derives from the one absolute deadline.
  // The second sample releases the helper.
  let samples = 0;
  const now = () => {
    const sample = samples++;
    if (sample === 1) releaseHelper();
    return sample === 0 ? startedAt : performance.now();
  };
  const outcome = await readLiveness(
    helper,
    startedAt + 10,
    "the helper read",
    startedAt + 1010,
    now,
  );

  expect(outcome.error).toContain("did not finish within 10 ms");
  expect(settled).toBe(true);
});

// Usefulness: verifies the settlement timer is measured from the shared deadline when it starts,
// so a read that consumes most of the budget cannot report past that deadline. Not redundant: the
// settlement case above settles well inside the deadline.
// In-process: the read consumes 50 ms of a 60 ms budget and the helper never settles in time.
test("a liveness read starts its settlement timer at the shared deadline", async () => {
  const startedAt = performance.now();
  let settled = false;
  const helper = delay(300).then(() => {
    settled = true;
    return { value: false };
  });

  const outcome = await readLiveness(helper, startedAt + 50, "the helper read", startedAt + 60);
  const elapsed = performance.now() - startedAt;

  expect(outcome.error).toContain("did not settle");
  expect(settled).toBe(false);
  expect(elapsed).toBeLessThan(200);
});

// Usefulness: verifies the start-time probe takes its clock sample after the lock file read, so a
// slow read cannot leave a query with a stale timeout, and starts no query once the settlement
// reserve is all that remains. Not redundant: the wait cases inject reads and never drive the
// product probe.
// In-process: an injected clock advances between the deadline sample and the probe sample.
test("the dead-turn liveness probe samples the clock after the lock read", async () => {
  const dir = await mkdtemp(join(tmpdir(), "liveness-probe-"));
  scratches.push(dir);
  const lockFile = join(dir, "state.lock");
  await writeFile(
    lockFile,
    JSON.stringify({ pid: process.pid, startTime: "win32-creation:1", nonce: "probe" }),
    "utf8",
  );
  const probeTurn = {
    lockFile,
    lockPid: process.pid,
    child: { pid: await deadPid(), startTime: "unused" },
    fake: { pid: await deadPid(), startTime: "unused" },
  };
  const probe = vi.fn(async () => "win32-creation:2");
  const result = await readTurnLiveness(probeTurn, 5000, 60_000, {
    now: () => 3000,
    probe,
  });

  expect(probe).toHaveBeenCalledWith(process.pid, {
    timeoutMs: 5000 - 3000 - LIVENESS_SETTLE_RESERVE_MS,
  });
  expect(result.lock).toEqual({ value: true });

  probe.mockClear();
  const unreadable = await readTurnLiveness(probeTurn, 5000, 60_000, {
    now: () => 4000,
    probe,
  });
  expect(probe).not.toHaveBeenCalled();
  expect(unreadable.lock).toEqual({ value: true });
});

// Usefulness: verifies the query timeout is a whole number of milliseconds and a query starts only
// when that timeout is at least 1 ms after the settlement reserve, so exec never sees a zero
// timeout that it reads as no timeout. Not redundant: the probe-clock case covers the stale sample
// but not the boundary values.
// In-process: the injected clock fixes the remaining time at the reserve and its two neighbours.
test("the dead-turn liveness probe starts no query below a 1 ms timeout", async () => {
  const dir = await mkdtemp(join(tmpdir(), "liveness-boundary-"));
  scratches.push(dir);
  const lockFile = join(dir, "state.lock");
  await writeFile(
    lockFile,
    JSON.stringify({ pid: process.pid, startTime: "win32-creation:1", nonce: "boundary" }),
    "utf8",
  );
  const probeTurn = {
    lockFile,
    lockPid: process.pid,
    child: { pid: await deadPid(), startTime: "unused" },
    fake: { pid: await deadPid(), startTime: "unused" },
  };
  const deadline = 10_000;
  const run = async (remainingMs) => {
    const probe = vi.fn(async () => "win32-creation:2");
    const result = await readTurnLiveness(probeTurn, deadline, 60_000, {
      now: () => deadline - remainingMs,
      probe,
      deadline,
    });
    return { probe, result };
  };

  for (const remainingMs of [LIVENESS_SETTLE_RESERVE_MS, LIVENESS_SETTLE_RESERVE_MS + 0.5]) {
    const { probe, result } = await run(remainingMs);
    expect(probe).not.toHaveBeenCalled();
    expect(result.lock).toEqual({ value: true });
  }
  const { probe, result } = await run(LIVENESS_SETTLE_RESERVE_MS + 1);
  expect(probe).toHaveBeenCalledWith(process.pid, { timeoutMs: 1 });
  expect(result.lock).toEqual({ value: true });
});

// Usefulness: verifies a timed-out read is awaited only for the shared case budget and the
// unsettled read is reported, so the wait cannot hang on a query the product runner abandoned.
// Not redundant: the settlement test above has a helper that settles inside its budget.
// In-process: the helper settles after the short settlement budget; no process is started.
test("a liveness read bounds the wait for a timed-out read to settle", async () => {
  let settled = false;
  const helper = delay(200).then(() => {
    settled = true;
    return { value: false };
  });

  const startedAt = performance.now();
  const outcome = await readLiveness(helper, startedAt + 10, "the helper read", startedAt + 30);
  const elapsed = performance.now() - startedAt;

  expect(outcome.error).toContain("did not settle");
  expect(settled).toBe(false);
  expect(elapsed).toBeLessThan(150);
});

// Usefulness: verifies the wait hands the read the absolute shared case deadline, not a duration
// measured before the read. Not redundant: the settlement cases drive readLiveness directly and
// never show the wait passing the deadline.
// In-process: the clock advances 2 s before the read, and the read records the third argument.
test("the dead-turn wait passes the shared case deadline to the read settlement", async () => {
  let settleDeadline;
  let samples = 0;
  const now = () => {
    samples += 1;
    return samples === 1 ? 0 : 2000;
  };
  const reads = async (_turn, _deadline, shared) => {
    settleDeadline = shared;
    return { lock: { value: false }, child: { value: false }, fake: { value: false } };
  };

  await waitForKilledTurn(waitTurn, {
    dispatcherExited: () => true,
    boundMs: 5000,
    budgetMs: 8000,
    pollMs: 10,
    reads,
    now,
    sleep: async () => {},
  });

  expect(settleDeadline).toBe(8000);
});

// Usefulness: verifies issue #2148, that a process which remains below the recorded child at the
// bound is reported with its pid, name, and the elapsed time, and starts no read after the
// deadline. Not redundant: the liveness-read failure never takes the descendant path.
test("the dead-turn wait reports a live descendant at its bound", async () => {
  let clock = 0;
  let belowCalls = 0;
  const reads = async () => ({
    lock: { value: false },
    child: { value: false },
    fake: { value: false },
  });
  const below = () => {
    belowCalls += 1;
    clock += 200;
    return completedBelow({ value: { pid: 4567, name: "conhost.exe" } });
  };

  const failure = await waitForKilledTurn(waitTurn, {
    dispatcherExited: () => true,
    boundMs: 100,
    pollMs: 10,
    reads,
    below,
    platform: "win32",
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
  }).catch((error) => error);

  expect(failure).toBeInstanceOf(Error);
  expect(failure.message).toContain("pid 4567 conhost.exe");
  expect(failure.message).toContain("200 ms after the kill");
  expect(failure.message).toContain("still has a process below the recorded child");
  expect(belowCalls).toBe(1);
});

// Usefulness: verifies issue #2170, that the descendant read keeps the product's 30 s phase budget
// instead of a share of the 5 s liveness bound: a read that settles at 5 s is accepted. Not
// redundant: every other descendant case settles inside the about 4 s window.
// In-process: an injected clock settles the reader at 5000 ms.
test("the dead-turn wait gives the descendant read the product read budget", async () => {
  let clock = 0;
  let readTimeout;
  let settleReader;
  const reads = async () => ({
    lock: { value: false },
    child: { value: false },
    fake: { value: false },
  });
  const below = (_turn, timeoutMs) => {
    readTimeout = timeoutMs;
    return {
      result: new Promise((resolve) => {
        settleReader = resolve;
      }),
      stop: async () => {},
      detach: () => {},
    };
  };

  const last = await within(
    waitForKilledTurn(waitTurn, {
      dispatcherExited: () => true,
      boundMs: 5000,
      budgetMs: 40_000,
      pollMs: 10,
      reads,
      below,
      platform: "win32",
      descendantReserveMs: 1000,
      descendantLaunchMs: 1000,
      descendantMinReadMs: 1000,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
        if (clock >= 5000) settleReader({ value: null });
      },
    }),
    2000,
    "the dead-turn wait",
  );

  expect(last.below).toEqual({ value: null });
  expect(clock).toBe(5000);
  expect(readTimeout).toBe(DESCENDANT_READ_BOUND_MS - 1000 - 1000);
});

// Usefulness: verifies issue #2170, that the launch allowance is part of the read timeout because
// the timeout is sampled before the spawn call. Not redundant: the product-budget case never
// shows the allowance on its own.
// In-process: the reader records the timeout it receives and settles at once.
test("the dead-turn wait counts the launch allowance in the read timeout", async () => {
  let clock = 0;
  let readTimeout;
  const reads = async () => ({
    lock: { value: false },
    child: { value: false },
    fake: { value: false },
  });
  const below = (_turn, timeoutMs) => {
    readTimeout = timeoutMs;
    return completedBelow({ value: null });
  };

  const last = await waitForKilledTurn(waitTurn, {
    dispatcherExited: () => true,
    boundMs: 5000,
    budgetMs: 20_000,
    pollMs: 10,
    reads,
    below,
    platform: "win32",
    descendantReserveMs: 1000,
    descendantLaunchMs: 1000,
    descendantMinReadMs: 1000,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
  });

  expect(last.below).toEqual({ value: null });
  expect(readTimeout).toBe(20_000 - 1000 - 1000);
});

// Usefulness: verifies issue #2170, that a reader which does not settle fails at the phase deadline
// with the case diagnostics and has the listeners it added detached. Not redundant: the normal
// reader settles on close, and no other case leaves it pending.
// In-process: the reader never settles, and detach only records the call.
test("the dead-turn wait fails an unsettled reader at the phase deadline", async () => {
  let clock = 0;
  let detached = false;
  const reads = async () => ({
    lock: { value: false },
    child: { value: false },
    fake: { value: false },
  });
  const below = () => ({
    result: new Promise(() => {}),
    stop: async () => {},
    detach: () => {
      detached = true;
    },
  });

  const failure = await within(
    waitForKilledTurn(waitTurn, {
      dispatcherExited: () => true,
      boundMs: 5000,
      budgetMs: 80,
      pollMs: 10,
      reads,
      below,
      platform: "win32",
      descendantReserveMs: 20,
      descendantLaunchMs: 20,
      descendantMinReadMs: 10,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    }).catch((error) => error),
    1000,
    "the dead-turn wait",
  ).catch((error) => error);

  expect(failure).toBeInstanceOf(Error);
  expect(failure.message).toContain("did not settle");
  expect(failure.message).toContain("state lock owner pid 1234");
  expect(failure.message).toContain("child pid 2345");
  expect(failure.message).toContain("fake codex pid 3456");
  expect(failure.message).toContain("dispatcher exited");
  expect(failure.message).toContain("descendants");
  expect(detached).toBe(true);
});

// Usefulness: verifies issue #2170, that a completed failing read stays in the report when a later
// read hangs. Not redundant: the single unsettled-read case has no completed result to keep.
// In-process: the reader fails once with a nonzero exit, then never settles.
test("the dead-turn wait keeps a completed failing read when a later read hangs", async () => {
  let clock = 0;
  let belowCalls = 0;
  let detached = false;
  const reads = async () => ({
    lock: { value: false },
    child: { value: false },
    fake: { value: false },
  });
  const below = () => {
    belowCalls += 1;
    if (belowCalls === 1) {
      return completedBelow({ error: "the process-table read exited with code 1" });
    }
    return {
      result: new Promise(() => {}),
      stop: async () => {},
      detach: () => {
        detached = true;
      },
    };
  };

  const failure = await within(
    waitForKilledTurn(waitTurn, {
      dispatcherExited: () => true,
      boundMs: 5000,
      budgetMs: 200,
      pollMs: 10,
      reads,
      below,
      platform: "win32",
      descendantReserveMs: 20,
      descendantLaunchMs: 20,
      descendantMinReadMs: 10,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    }).catch((error) => error),
    1000,
    "the dead-turn wait",
  ).catch((error) => error);

  expect(failure).toBeInstanceOf(Error);
  expect(failure.message).toContain(
    "descendants not read (the process-table read exited with code 1)",
  );
  expect(failure.message).toContain("a later descendant read did not settle");
  expect(belowCalls).toBe(2);
  expect(detached).toBe(true);
});
// Usefulness: verifies issue #2170, that the reader is killed at its own timeout (phase minus the
// settlement and launch allowances), not at the phase deadline. Not redundant: no other case
// observes the kill time against the passed timeout.
// In-process: an injected clock advances and the reader records its own kill at the passed timeout.
test("the dead-turn wait leaves the reader's kill to its own budget", async () => {
  let clock = 0;
  let readTimeout;
  let killAt;
  let killedAt;
  let settleKilled;
  const reads = async () => ({
    lock: { value: false },
    child: { value: false },
    fake: { value: false },
  });
  const below = (_turn, absoluteKillAt) => {
    killAt = absoluteKillAt;
    readTimeout = killAt - clock;
    return {
      result: new Promise((resolve) => {
        settleKilled = resolve;
      }),
      stop: async () => {},
      detach: () => {},
      get timedOut() {
        return clock >= killAt;
      },
    };
  };

  const failure = await waitForKilledTurn(waitTurn, {
    dispatcherExited: () => true,
    boundMs: 5000,
    budgetMs: 60_000,
    pollMs: 10,
    reads,
    below,
    platform: "win32",
    descendantReserveMs: 1000,
    descendantLaunchMs: 1000,
    descendantMinReadMs: 1000,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
      if (settleKilled && clock >= killAt) {
        killedAt = clock;
        settleKilled({ error: "the process-table read was killed by SIGKILL" });
      }
    },
  }).catch((error) => error);

  expect(readTimeout).toBe(30_000 - 1000 - 1000);
  expect(killedAt).toBeGreaterThanOrEqual(30_000 - 1000 - 1000);
  expect(killedAt).toBeLessThan(30_000);
  expect(failure).toBeInstanceOf(Error);
  expect(failure.message).toContain("the descendant read timed out");
  expect(failure.message).toContain("28000 ms after the kill");
});

// Usefulness: verifies issue #2170, that the reader arms its kill at the absolute time computed
// before the spawn, so a launch delay does not move the kill, and that its close after the kill
// still settles the read. Not redundant: the wait cases cannot observe the reader's own timer.
// In-process: a fake child and a captured timer stand in for the spawned process and its kill.
test("the reader kills itself at the computed kill time after a launch delay", async () => {
  const child = new EventEmitter();
  child.stdout = Object.assign(new EventEmitter(), { setEncoding() {} });
  child.kill = vi.fn();
  let clock = 0;
  const armed = [];
  const timeoutSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation((fn, delay) => {
    armed.push({ fn, delay });
    return 0;
  });
  let reader;
  try {
    reader = readBelow(
      waitTurn,
      28_000,
      () => clock,
      () => {
        clock += 1300;
        return child;
      },
      "win32",
    );
  } finally {
    timeoutSpy.mockRestore();
  }

  expect(armed).toHaveLength(1);
  expect(armed[0].delay).toBe(28_000 - 1300);
  let settled = false;
  const result = reader.result.then((value) => {
    settled = true;
    return value;
  });
  armed[0].fn();
  expect(child.kill).toHaveBeenCalledTimes(1);
  await Promise.resolve();
  expect(settled).toBe(false);
  clock += 5;
  child.emit("close", null, "SIGKILL");
  expect(await result).toEqual({ error: "the process-table read was killed by SIGKILL" });
  expect(settled).toBe(true);
  expect(reader.timedOut).toBe(true);
});

// Usefulness: verifies issue #2170, that the wait schedules no zero or negative settlement wait at
// the phase deadline and goes straight to the unsettled-reader path. Not redundant: a zero wait
// schedules a timer that fires after the deadline.
// In-process: a zero-delay setTimeout call is observable while the clock reaches the deadline.
test("the dead-turn wait schedules no settlement wait at the deadline", async () => {
  let clock = 0;
  let detached = false;
  const delays = [];
  const realSetTimeout = globalThis.setTimeout;
  const timeoutSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation((fn, ms, ...rest) => {
    delays.push(ms);
    return realSetTimeout(fn, ms, ...rest);
  });
  const reads = async () => ({
    lock: { value: false },
    child: { value: false },
    fake: { value: false },
  });
  const below = () => ({
    result: new Promise(() => {}),
    stop: async () => {},
    detach: () => {
      detached = true;
    },
  });
  let failure;
  try {
    failure = await waitForKilledTurn(waitTurn, {
      dispatcherExited: () => true,
      boundMs: 5000,
      budgetMs: 200,
      pollMs: 10,
      reads,
      below,
      platform: "win32",
      descendantReserveMs: 20,
      descendantLaunchMs: 20,
      descendantMinReadMs: 10,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    }).catch((error) => error);
  } finally {
    timeoutSpy.mockRestore();
  }

  expect(failure).toBeInstanceOf(Error);
  expect(failure.message).toContain("did not settle");
  expect(detached).toBe(true);
  expect(delays.every((ms) => ms > 0)).toBe(true);
});

// Usefulness: verifies issue #2170, that a live descendant found after the liveness bound still
// allows a clean retry inside the descendant phase. Not redundant: a loop that rechecks the
// liveness bound on every retry fails this case.
// In-process: the first read returns a live descendant after 5.2 s, the second returns gone.
test("the dead-turn wait retries a live descendant after the liveness bound", async () => {
  let clock = 0;
  let belowCalls = 0;
  const reads = async () => ({
    lock: { value: false },
    child: { value: false },
    fake: { value: false },
  });
  const below = () => {
    belowCalls += 1;
    if (belowCalls === 1) {
      clock += 5200;
      return completedBelow({ value: { pid: 4567, name: "conhost.exe" } });
    }
    return completedBelow({ value: null });
  };

  const last = await waitForKilledTurn(waitTurn, {
    dispatcherExited: () => true,
    boundMs: 5000,
    budgetMs: 40_000,
    pollMs: 10,
    reads,
    below,
    platform: "win32",
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
  });

  expect(last.below).toEqual({ value: null });
  expect(belowCalls).toBe(2);
});
// Usefulness: verifies issue #2148 finding 1, that a reader which exits nonzero with a valid
// process table is a failed read and never reads as no descendants, as the product rejects every
// nonzero exit. Not redundant: no other case drives a nonzero reader exit.
// In-process: the reader result is built from an injected close outcome; no process is started.
test("the dead-turn wait keeps a nonzero descendant read from counting as gone", async () => {
  let clock = 0;
  const reads = async () => ({
    lock: { value: false },
    child: { value: false },
    fake: { value: false },
  });
  const below = () => {
    return {
      result: Promise.resolve(
        descendantReadResult(
          { code: 1, signal: null },
          JSON.stringify([{ ProcessId: 4567, ParentProcessId: 1234, Name: "conhost.exe" }]),
          1234,
        ),
      ),
      stop: async () => {},
    };
  };

  const failure = await waitForKilledTurn(waitTurn, {
    dispatcherExited: () => true,
    boundMs: 100,
    pollMs: 10,
    reads,
    below,
    platform: "win32",
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
  }).catch((error) => error);

  expect(failure).toBeInstanceOf(Error);
  expect(failure.message).toContain(
    "descendants not read (the process-table read exited with code 1)",
  );
  expect(failure.message).toContain("bound");
});

// Usefulness: issue #2499 acceptance for the wait's copy of the rule, that a direct child of a
// later process with the recorded child pid is not a live descendant.
// In-process: the table reader returns parsed rows; no process is started.
test("the dead-turn wait does not count a process below a reused child pid", () => {
  const childSecond = 1_790_000_000;
  const rows = JSON.stringify([
    {
      ProcessId: 2345,
      ParentProcessId: 1,
      CreationSeconds: childSecond + 60,
      CreationMicros: (childSecond + 60) * 1_000_000 + 100,
      Name: "explorer.exe",
    },
    {
      ProcessId: 4244,
      ParentProcessId: 2345,
      CreationSeconds: childSecond + 60,
      CreationMicros: (childSecond + 60) * 1_000_000 + 101,
      Name: "node.exe",
    },
  ]);
  const result = descendantReadResult(
    { code: 0, signal: null },
    rows,
    2345,
    `win32-creation:${childSecond}`,
  );
  expect(result.value).toBeNull();
});

// Usefulness: issue #2499 fail-closed case for the wait's copy, that an orphan created before the
// later process still counts as a live descendant.
// In-process: the table reader returns parsed rows; no process is started.
test("the dead-turn wait counts an orphan that predates the reused child pid", () => {
  const childSecond = 1_790_000_000;
  const rows = JSON.stringify([
    {
      ProcessId: 2345,
      ParentProcessId: 1,
      CreationSeconds: childSecond + 60,
      CreationMicros: (childSecond + 60) * 1_000_000,
      Name: "explorer.exe",
    },
    {
      ProcessId: 4244,
      ParentProcessId: 2345,
      CreationSeconds: childSecond + 5,
      CreationMicros: (childSecond + 5) * 1_000_000,
      Name: "node.exe",
    },
  ]);
  const result = descendantReadResult(
    { code: 0, signal: null },
    rows,
    2345,
    `win32-creation:${childSecond}`,
  );
  expect(result.value).toEqual({
    pid: 4244,
    ppid: 2345,
    created: childSecond + 5,
    name: "node.exe",
  });
});

// Usefulness: issue #2437 — the later-abort wait returns only after the process is gone, and a failed read never passes.
test("the below-child wait returns only after a present process is gone", async () => {
  let clock = 0;
  const reads = [
    () => {
      throw new Error("process table read failed to start");
    },
    () => [{ pid: 4244, ppid: 2345, name: "conhost.exe" }],
    () => [],
  ];
  let calls = 0;

  await waitForNoneBelow(
    { pid: 2345 },
    {
      readTable: async () => reads[calls++](),
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    },
  );

  expect(calls).toBe(3);
});

// Usefulness: issue #2437 — read timeouts fit the cutoff, and the wait error keeps the read failure; no other test checks either.
test("the below-child wait fails with the last found process when no further read fits", async () => {
  const childSecond = 1_790_000_000;
  const row = { pid: 4244, ppid: 2345, created: childSecond + 5, name: "conhost.exe" };
  let clock = 0;
  const bounds = [];

  const failure = await waitForNoneBelow(
    { pid: 2345, startTime: `win32-creation:${childSecond}` },
    {
      boundMs: 5000,
      readTable: async (options) => {
        bounds.push(options);
        clock += 1000;
        if (bounds.length === 1) return [row];
        throw new Error("process table read timed out after 2 seconds");
      },
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
        // A wait with no bound ends here and fails the assertions, instead of running forever.
        if (clock > 60_000) throw new Error("the wait passed its bound");
      },
    },
  ).catch((error) => error);

  expect(failure?.message).toContain(
    `name conhost.exe, pid 4244, parent pid 2345, creation time ${childSecond + 5}`,
  );
  expect(failure?.message).toContain("process table read timed out after 2 seconds");
  expect(bounds).toEqual([4, 2, 1].map((timeout) => ({ timeout, forceKillAfterDelay: 1000 })));
});

// Usefulness: issue #2437 — an empty table that arrives after the bound never passes; no other read here settles late.
test("the below-child wait rejects a read that settles after its bound", async () => {
  const row = { pid: 4244, ppid: 2345, name: "conhost.exe" };
  for (const [rows, last] of [
    [[], "no process was read"],
    [[row], "name conhost.exe, pid 4244"],
  ]) {
    let clock = 0;

    const failure = await waitForNoneBelow(
      { pid: 2345 },
      {
        boundMs: 3000,
        readTable: async () => {
          clock = 3001;
          return rows;
        },
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
      },
    ).catch((error) => error);

    expect(failure?.message).toContain(
      `within 3000 ms; ${rows.length ? "last found: " : ""}${last}`,
    );
  }
});

// Usefulness: issue #2437 — unreadable names and times print as unreadable, and the caller keeps an empty name; untested elsewhere.
test("the below-child wait prints an unreadable name or creation time as unreadable", async () => {
  const rows = JSON.stringify([{ ProcessId: 4244, ParentProcessId: 2345 }]);
  expect(descendantReadResult({ code: 0, signal: null }, rows, 2345).value.name).toBe("");
  for (const name of [undefined, null, 7, "", "  "]) {
    let clock = 0;

    const failure = await waitForNoneBelow(
      { pid: 2345 },
      {
        boundMs: 2000,
        readTable: async () => [{ pid: 4244, ppid: 2345, created: "", name }],
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
      },
    ).catch((error) => error);

    expect(failure?.message).toContain(
      "last found: name unreadable, pid 4244, parent pid 2345, creation time unreadable",
    );
  }
});

// Usefulness: verifies issue #2148 finding 3, that the failure report keeps the last completed
// descendant read and says when a later read does not complete. Not redundant: no other case has a
// completed error followed by a read that reaches the stop time.
// In-process: the injected reader returns one error, then one read that stops from its stop.
test("the dead-turn wait keeps a completed descendant error when a later read does not finish", async () => {
  let clock = 0;
  let belowCalls = 0;
  let stopCalled = false;
  const reads = async () => ({
    lock: { value: false },
    child: { value: false },
    fake: { value: false },
  });
  const below = () => {
    belowCalls += 1;
    if (belowCalls === 1) return completedBelow({ error: "the process table could not be read" });
    let resolveResult;
    const result = new Promise((resolve) => {
      resolveResult = resolve;
    });
    return {
      result,
      stop: async () => {
        stopCalled = true;
        clock += 5;
        resolveResult({ value: null });
      },
    };
  };

  const failure = await waitForKilledTurn(waitTurn, {
    dispatcherExited: () => true,
    boundMs: 100,
    pollMs: 10,
    reads,
    below,
    platform: "win32",
    descendantReserveMs: 20,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
  }).catch((error) => error);

  expect(failure).toBeInstanceOf(Error);
  expect(failure.message).toContain("not read (the process table could not be read)");
  expect(failure.message).toContain("a later descendant read did not settle");
  expect(stopCalled).toBe(true);
});

// Usefulness: verifies issue #2148, that the descendant read gets the budget of one clock sample,
// so a read never starts with an expired budget. Not redundant: the live-descendant case resolves
// before its read and never observes the bound the read receives.
// In-process: an injected clock advances on every sample and the read records its bound.
test("the dead-turn wait gives the descendant read the budget of one clock sample", async () => {
  let clock = 0;
  let bound;
  let belowCalls = 0;
  const reads = async () => ({
    lock: { value: false },
    child: { value: false },
    fake: { value: false },
  });
  const below = (_turn, remaining) => {
    belowCalls += 1;
    bound = remaining;
    return completedBelow({ value: null });
  };

  await waitForKilledTurn(waitTurn, {
    dispatcherExited: () => true,
    boundMs: 100,
    pollMs: 10,
    reads,
    below,
    platform: "win32",
    now: () => {
      const value = clock;
      clock += 20;
      return value;
    },
    sleep: async (ms) => {
      clock += ms;
    },
  }).catch(() => {});

  expect(bound).toBeGreaterThan(0);
  expect(bound).toBeLessThanOrEqual(100);
  expect(belowCalls).toBe(1);
});

// Usefulness: verifies issue #2148 finding 2, that the wait keeps the 5 s bound and starts no
// descendant read on a platform that does not use the Windows table rule. Not redundant: every
// other descendant case runs on the Windows path.
// In-process: an injected platform, clock, and reader stand in for a macOS or Ubuntu host.
test("the dead-turn wait keeps the 5 s bound on a non-Windows platform", async () => {
  let clock = 0;
  let belowCalls = 0;
  const reads = async () => {
    if (clock < 4300) clock = 4300;
    return { lock: { value: false }, child: { value: false }, fake: { value: false } };
  };
  const below = () => {
    belowCalls += 1;
    return completedBelow({ value: { pid: 4567, name: "conhost.exe" } });
  };

  const last = await waitForKilledTurn(waitTurn, {
    dispatcherExited: () => true,
    boundMs: 5000,
    pollMs: 10,
    reads,
    below,
    platform: "darwin",
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
  });

  expect(belowCalls).toBe(0);
  expect(last.below).toBeUndefined();
  expect(clock).toBe(4300);
});

// Usefulness: verifies issue #2437 acceptance 1, that a failed wait reports the last real
// start-time stamp with its read time and whether the final read was pid-only and why.
// In-process: real liveness reads use a fake clock and an injected probe; no process is started.
test("the dead-turn wait reports the last real stamp and a pid-only final read", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wait-probe-"));
  scratches.push(dir);
  const lockFile = join(dir, "state.lock");
  await writeFile(
    lockFile,
    JSON.stringify({ pid: process.pid, startTime: "win32-creation:1000", nonce: "wait-probe" }),
    "utf8",
  );
  const dead = await deadPid();
  const probeTurn = {
    turnDir: join(tmpdir(), "dead-turn-wait-absent"),
    lockFile,
    lockPid: process.pid,
    lockStartTime: "win32-creation:1000",
    child: { pid: dead, startTime: "unused" },
    fake: { pid: dead, startTime: "unused" },
    identityMs: 12,
  };
  const runWait = async (firstStamp, secondStamp, pollMs) => {
    let clock = 0;
    const probe = vi.fn().mockResolvedValueOnce(firstStamp).mockResolvedValue(secondStamp);
    const reads = (turn, deadline, settleDeadline, { now }) =>
      readTurnLiveness(turn, deadline, settleDeadline, { now, probe });
    const failure = await waitForKilledTurn(probeTurn, {
      dispatcherExited: () => true,
      boundMs: 5000,
      pollMs,
      reads,
      platform: "darwin",
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    }).catch((error) => error);
    return { failure, probe };
  };

  const noBudget = await runWait("win32-creation:1000", "win32-creation:1000", 4500);
  expect(noBudget.failure).toBeInstanceOf(Error);
  expect(noBudget.probe).toHaveBeenCalledTimes(1);
  expect(noBudget.failure.message).toContain("(recorded start time win32-creation:1000)");
  expect(noBudget.failure.message).toContain(
    "last probe stamp win32-creation:1000 returned 0 ms after the wait start",
  );
  expect(noBudget.failure.message).toContain("final read pid-only (no probe budget left)");

  const empty = await runWait("win32-creation:1000", null, 3999);
  expect(empty.failure).toBeInstanceOf(Error);
  expect(empty.probe).toHaveBeenCalledTimes(2);
  expect(empty.failure.message).toContain("last probe stamp win32-creation:1000 returned 0 ms");
  expect(empty.failure.message).toContain("final read pid-only (probe returned nothing)");
});

// Usefulness: verifies issue #2437 review finding 2, that a probe's reported time is its return time, not its launch time.
// In-process: real liveness reads use a fake clock and an injected probe that returns after launching; no process is started.
test("the dead-turn wait prints the time a start-time probe returned", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wait-probe-return-"));
  scratches.push(dir);
  const lockFile = join(dir, "state.lock");
  await writeFile(
    lockFile,
    JSON.stringify({ pid: process.pid, startTime: "win32-creation:1000", nonce: "probe-return" }),
    "utf8",
  );
  const dead = await deadPid();
  let clock = 0;
  const probe = vi.fn(async () => {
    clock += 150;
    return "win32-creation:1000";
  });
  const reads = (turn, deadline, settleDeadline, { now }) =>
    readTurnLiveness(turn, deadline, settleDeadline, { now, probe });
  const probeTurn = {
    turnDir: join(tmpdir(), "dead-turn-wait-absent"),
    lockFile,
    lockPid: process.pid,
    lockStartTime: "win32-creation:1000",
    child: { pid: dead, startTime: "unused" },
    fake: { pid: dead, startTime: "unused" },
    identityMs: 12,
  };
  const failure = await waitForKilledTurn(probeTurn, {
    dispatcherExited: () => true,
    boundMs: 5000,
    pollMs: 4500,
    reads,
    platform: "darwin",
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
  }).catch((error) => error);

  expect(failure).toBeInstanceOf(Error);
  expect(failure.message).toContain(
    "last probe stamp win32-creation:1000 returned 150 ms after the wait start",
  );
});

// Usefulness: verifies issue #2437 review finding 3, that a timed-out child liveness read with a late null probe is not reported as pid-only.
// In-process: the child liveness timer wins the race, then the settlement-bound clock sample releases an injected pending probe with null; no process is started.
test("a timed-out child liveness read with a late null probe is not reported as pid-only", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wait-timeout-"));
  scratches.push(dir);
  const dead = await deadPid();
  let resolveProbe;
  const probe = vi.fn(
    () =>
      new Promise((resolve) => {
        resolveProbe = resolve;
      }),
  );
  // now() calls: lock read bound, probe launch, child read bound, fake read bound,
  // settlement bound (releases the probe), probe return.
  const times = [0, 0, 4990, 0, 10, 150];
  let sample = 0;
  let released = false;
  const now = () => {
    const index = sample++;
    const value = times[Math.min(index, times.length - 1)];
    if (index === 4) {
      released = true;
      resolveProbe(null);
    }
    return value;
  };
  const turn = {
    turnDir: join(tmpdir(), "dead-turn-wait-absent"),
    lockFile: join(dir, "missing.lock"),
    lockPid: undefined,
    lockStartTime: undefined,
    child: { pid: process.pid, startTime: "win32-creation:1000" },
    fake: { pid: dead, startTime: "unused" },
    identityMs: 12,
  };
  const result = await readTurnLiveness(turn, 5000, 60_000, { now, probe });

  expect(released).toBe(true);
  expect(probe).toHaveBeenCalledTimes(1);
  expect(result.child.error).toContain("did not finish within 10 ms");
  expect(result.probes.child.status).toBe("empty");

  let clock = 0;
  const failure = await waitForKilledTurn(turn, {
    dispatcherExited: () => true,
    boundMs: 5000,
    pollMs: 5000,
    reads: async () => result,
    platform: "darwin",
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
  }).catch((error) => error);

  expect(failure).toBeInstanceOf(Error);
  expect(failure.message).not.toContain("pid-only");
  expect(failure.message).toContain("final liveness read did not finish");
  expect(failure.message).toContain("probe outcome: returned nothing");
});

// Usefulness: verifies issue #2437 review finding 1, that each role keeps its own probe outcome for a shared pid and an unprobed role says no probe ran.
// In-process: real liveness reads use an injected probe and a live shared pid; no process is started.
test("the dead-turn liveness read attributes each role's probe outcome for a shared pid", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wait-shared-pid-"));
  scratches.push(dir);
  const lockFile = join(dir, "state.lock");
  await writeFile(lockFile, JSON.stringify({ pid: process.pid, nonce: "shared-pid" }), "utf8");
  const probe = vi.fn().mockResolvedValueOnce("win32-creation:2000").mockResolvedValue(null);
  const turn = {
    turnDir: join(tmpdir(), "dead-turn-wait-absent"),
    lockFile,
    lockPid: process.pid,
    lockStartTime: undefined,
    child: { pid: process.pid, startTime: "win32-creation:1000" },
    fake: { pid: process.pid, startTime: "win32-creation:1000" },
    identityMs: 12,
  };

  let clock = 0;
  const result = await readTurnLiveness(turn, 5000, 60_000, {
    now: () => clock,
    probe,
  });
  expect(probe).toHaveBeenCalledTimes(2);
  expect(result.lock).toEqual({ value: true });
  expect(result.child).toEqual({ value: false });
  expect(result.fake).toEqual({ value: true });
  expect(result.probes.lock.status).toBe("not-probed");
  expect(result.probes.child.status).toBe("stamp");
  expect(result.probes.fake.status).toBe("empty");

  const failure = await waitForKilledTurn(turn, {
    dispatcherExited: () => true,
    boundMs: 5000,
    pollMs: 5000,
    reads: async () => result,
    platform: "darwin",
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
  }).catch((error) => error);

  expect(failure).toBeInstanceOf(Error);
  expect(failure.message).toContain(
    `child pid ${process.pid} (recorded start time win32-creation:1000) gone`,
  );
  expect(failure.message).toContain("last probe stamp win32-creation:2000 returned");
  expect(failure.message).toContain("final read pid-only (probe returned nothing)");
  expect(failure.message).toContain("final read alive; no start-time probe ran");
});

// Usefulness: verifies issue #2437 review finding 1, that a stamped lock owner and child sharing a pid reuse one shared-cache probe and both report its stamp and return time.
// In-process: injected clock and probe resolve the child read before the lock file read reaches the cache; no process is started.
test("a stamped lock owner and child sharing a pid reuse the shared cache stamp", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wait-shared-cache-"));
  scratches.push(dir);
  const lockFile = join(dir, "state.lock");
  await writeFile(
    lockFile,
    JSON.stringify({ pid: process.pid, startTime: "win32-creation:1000", nonce: "shared-cache" }),
    "utf8",
  );
  let clock = 0;
  const probe = vi.fn(async () => {
    clock = 150;
    return "win32-creation:1000";
  });
  const turn = {
    turnDir: join(tmpdir(), "dead-turn-wait-absent"),
    lockFile,
    lockPid: process.pid,
    lockStartTime: "win32-creation:1000",
    child: { pid: process.pid, startTime: "win32-creation:1000" },
    fake: { pid: await deadPid(), startTime: "unused" },
    identityMs: 12,
  };

  const result = await readTurnLiveness(turn, 5000, 60_000, {
    now: () => clock,
    probe,
  });
  expect(probe).toHaveBeenCalledTimes(1);
  expect(probe).toHaveBeenCalledWith(process.pid, {
    timeoutMs: 5000 - 0 - LIVENESS_SETTLE_RESERVE_MS,
  });
  expect(result.lock).toEqual({ value: true });
  expect(result.child).toEqual({ value: true });
  expect(result.probes.lock).toEqual({
    status: "stamp",
    stamp: "win32-creation:1000",
    returnedAt: 150,
  });
  expect(result.probes.child).toEqual(result.probes.lock);

  let waitClock = 0;
  const failure = await waitForKilledTurn(turn, {
    dispatcherExited: () => true,
    boundMs: 5000,
    pollMs: 5000,
    reads: async () => result,
    platform: "darwin",
    now: () => waitClock,
    sleep: async (ms) => {
      waitClock += ms;
    },
  }).catch((error) => error);
  expect(failure).toBeInstanceOf(Error);
  expect(
    failure.message.match(
      /last probe stamp win32-creation:1000 returned 150 ms after the wait start/g,
    ),
  ).toHaveLength(2);
});

// A failed wait whose diagnostic process-table read returns `tableResult`, with the diagnostic
// read's kill time. In-process: injected reads, clock, and table result; no process is started.
async function failedWaitWithTable(tableResult) {
  let clock = 0;
  let killAt;
  const reads = async () => ({
    lock: { value: true },
    child: { value: false },
    fake: { value: false },
  });
  const below = (_turn, at) => {
    killAt = at;
    return completedBelow(tableResult);
  };
  const failure = await waitForKilledTurn(waitTurn, {
    dispatcherExited: () => true,
    boundMs: 100,
    budgetMs: 1000,
    pollMs: 100,
    reads,
    below,
    platform: "win32",
    descendantReserveMs: 100,
    descendantLaunchMs: 100,
    descendantMinReadMs: 10,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
  }).catch((error) => error);
  return { failure, killAt };
}

// Usefulness: verifies issue #2437 acceptance 1, that a failed wait reports the recorded child's
// process-table row with name, parent pid, and sub-second creation time.
// In-process: the table reader returns one parsed row; no process is started.
test("the dead-turn wait reports the child's process-table row at a failed wait", async () => {
  const createdMs = 1797473722123;
  const rows = JSON.stringify([
    {
      ProcessId: 999,
      ParentProcessId: 1,
      CreationSeconds: 1797473700,
      CreationMillis: 1797473700000,
      Name: "other.exe",
    },
    {
      ProcessId: 2345,
      ParentProcessId: 4321,
      CreationSeconds: 1797473722,
      CreationMillis: createdMs,
      Name: "cmd.exe",
    },
  ]);
  const { failure, killAt } = await failedWaitWithTable(
    descendantReadResult(
      { code: 0, signal: null },
      rows,
      waitTurn.child.pid,
      waitTurn.child.startTime,
    ),
  );

  expect(failure).toBeInstanceOf(Error);
  expect(failure.message).toContain(
    "process table read 100 ms after the wait start: pid 2345 name cmd.exe",
  );
  expect(failure.message).toContain("parent pid 4321");
  expect(failure.message).toContain(new Date(createdMs).toISOString());
  expect(failure.message).toContain("the wait reached its 100 ms bound before the turn was gone");
  expect(killAt).toBeLessThanOrEqual(1000 - 100 - 100);
});

// Usefulness: verifies issue #2437 acceptance 1, that a failed wait says when the process table
// has no row for the recorded child pid.
// In-process: the table reader returns rows without the child pid; no process is started.
test("the dead-turn wait reports a missing process-table row at a failed wait", async () => {
  const rows = JSON.stringify([
    {
      ProcessId: 999,
      ParentProcessId: 1,
      CreationSeconds: 1797473700,
      CreationMillis: 1797473700000,
      Name: "other.exe",
    },
  ]);
  const { failure } = await failedWaitWithTable(
    descendantReadResult(
      { code: 0, signal: null },
      rows,
      waitTurn.child.pid,
      waitTurn.child.startTime,
    ),
  );

  expect(failure).toBeInstanceOf(Error);
  expect(failure.message).toContain(
    "process table read 100 ms after the wait start: no row for pid 2345",
  );
  expect(failure.message).toContain("the wait reached its 100 ms bound before the turn was gone");
});

// Usefulness: verifies issue #2437 acceptance 1, that an unreadable process table is reported as
// unreadable and never hides the original wait failure.
// In-process: the table reader returns a nonzero exit; no process is started.
test("the dead-turn wait reports an unreadable process table at a failed wait", async () => {
  const { failure } = await failedWaitWithTable(
    descendantReadResult(
      { code: 1, signal: null },
      "",
      waitTurn.child.pid,
      waitTurn.child.startTime,
    ),
  );

  expect(failure).toBeInstanceOf(Error);
  expect(failure.message).toContain("process table read 100 ms after the wait start: unreadable");
  expect(failure.message).toContain("the process-table read exited with code 1");
  expect(failure.message).toContain("the wait reached its 100 ms bound before the turn was gone");
});

// A wait whose first liveness read is gone, whose descendant read has no row, and whose recheck reads the child alive.
// In-process: injected reads, clock, and table results; no process is started.
async function recheckFailureAfterDescendant({ budgetMs = 30_000, freshResult } = {}) {
  let clock = 0;
  let livenessCalls = 0;
  let belowCalls = 0;
  const staleRows = JSON.stringify([
    {
      ProcessId: 999,
      ParentProcessId: 1,
      CreationSeconds: 1797473700,
      CreationMillis: 1797473700000,
      Name: "other.exe",
    },
  ]);
  const staleResult = descendantReadResult(
    { code: 0, signal: null },
    staleRows,
    waitTurn.child.pid,
    waitTurn.child.startTime,
  );
  const freshRows = JSON.stringify([
    {
      ProcessId: 2345,
      ParentProcessId: 4321,
      CreationSeconds: 1797473722,
      CreationMillis: 1797473722123,
      Name: "cmd.exe",
    },
  ]);
  const freshRead =
    freshResult ??
    descendantReadResult(
      { code: 0, signal: null },
      freshRows,
      waitTurn.child.pid,
      waitTurn.child.startTime,
    );
  const reads = async () => {
    livenessCalls += 1;
    if (livenessCalls === 1) {
      return { lock: { value: false }, child: { value: false }, fake: { value: false } };
    }
    clock = 5000;
    return { lock: { value: false }, child: { value: true }, fake: { value: false } };
  };
  const below = () => {
    belowCalls += 1;
    return completedBelow(belowCalls === 1 ? staleResult : freshRead);
  };
  const failure = await waitForKilledTurn(waitTurn, {
    dispatcherExited: () => true,
    boundMs: 5000,
    budgetMs,
    pollMs: 10,
    reads,
    below,
    platform: "win32",
    descendantReserveMs: 100,
    descendantLaunchMs: 100,
    descendantMinReadMs: 10,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
  }).catch((error) => error);
  return { failure, belowCalls };
}

// Usefulness: verifies issue #2437 review finding 1, that a recheck failure takes a fresh process-table row with its own read time instead of reusing the older no-row table.
// In-process: injected reads and table results drive the recheck failure and fresh read; no process is started.
test("a recheck failure after a completed descendant read reports a fresh process-table row", async () => {
  const { failure, belowCalls } = await recheckFailureAfterDescendant();

  expect(failure).toBeInstanceOf(Error);
  expect(failure.message).toContain(
    "process table read 5000 ms after the wait start: pid 2345 name cmd.exe",
  );
  expect(failure.message).toContain("parent pid 4321");
  expect(failure.message).not.toContain("no row for pid 2345");
  expect(failure.message).not.toContain("process table at failure");
  expect(belowCalls).toBe(2);
});

// Usefulness: verifies issue #2437 review finding 1, that without fresh-read budget a recheck failure reports no fresh read and labels the older table earlier with its time.
// In-process: injected reads and table results exhaust the case deadline at the recheck; no process is started.
test("a recheck failure without fresh-read budget reports the earlier snapshot", async () => {
  const { failure, belowCalls } = await recheckFailureAfterDescendant({ budgetMs: 5000 });

  expect(failure).toBeInstanceOf(Error);
  expect(failure.message).toContain("no fresh process table read could start");
  expect(failure.message).toContain(
    "earlier process table read 0 ms after the wait start: no row for pid 2345",
  );
  expect(failure.message).not.toContain("process table at failure");
  expect(belowCalls).toBe(1);
});

// Usefulness: verifies issue #2437 review finding 2, that a diagnostic table settling after the case deadline is reported timed out with its time and no row.
// In-process: injected reads, clock, and table result settle 50 ms past the case deadline; no process is started.
test("a diagnostic process table read that settles after the case deadline is reported as timed out", async () => {
  let clock = 0;
  let belowCalls = 0;
  let resolveTable;
  const rows = JSON.stringify([
    {
      ProcessId: 2345,
      ParentProcessId: 4321,
      CreationSeconds: 1797473722,
      CreationMillis: 1797473722123,
      Name: "cmd.exe",
    },
  ]);
  const tableResult = descendantReadResult(
    { code: 0, signal: null },
    rows,
    waitTurn.child.pid,
    waitTurn.child.startTime,
  );
  const reads = async () => ({
    lock: { value: true },
    child: { value: false },
    fake: { value: false },
  });
  const below = () => {
    belowCalls += 1;
    return {
      result: new Promise((resolve) => {
        resolveTable = resolve;
      }),
      stop: async () => {},
      detach: () => {},
    };
  };
  const failure = await waitForKilledTurn(waitTurn, {
    dispatcherExited: () => true,
    boundMs: 100,
    budgetMs: 1000,
    pollMs: 100,
    reads,
    below,
    platform: "win32",
    descendantReserveMs: 100,
    descendantLaunchMs: 100,
    descendantMinReadMs: 10,
    now: () => clock,
    sleep: async (ms) => {
      if (belowCalls > 0 && clock < 1000) {
        clock = 1050;
        resolveTable(tableResult);
        await Promise.resolve();
        return;
      }
      clock += ms;
    },
  }).catch((error) => error);

  expect(failure).toBeInstanceOf(Error);
  expect(failure.message).toContain(
    "process table read 1050 ms after the wait start: unreadable (the process-table read timed out inside the case deadline)",
  );
  expect(failure.message).not.toContain("cmd.exe");
  expect(failure.message).toContain("the wait reached its 100 ms bound before the turn was gone");
  expect(belowCalls).toBe(1);
});

// Usefulness: verifies issue #2170, that a recovery timer delivered late still fails at or before
// the case deadline instead of granting a fresh settlement window. Not redundant: no other case
// drives a recovery settlement that cannot start inside the case.
// In-process: the child never settles and the injected clock is already past the case deadline
// when the timer fires.
test("the recovery call fails at its case deadline when its timer is late", async () => {
  const child = new EventEmitter();
  child.stdout = Object.assign(new EventEmitter(), { setEncoding() {} });
  child.exitCode = null;
  child.signalCode = null;
  child.kill = vi.fn();
  let calls = 0;

  const outcome = await within(
    recoveryCall("unused", "unused", 30, {
      spawnChild: () => child,
      now: () => (calls++ === 0 ? 0 : 1050),
    }),
    1500,
    "the recovery call",
  ).catch((error) => error);

  expect(outcome).toBeInstanceOf(Error);
  expect(outcome.message).toContain("did not settle inside its case deadline");
});
// Usefulness: verifies issue #2437 review finding 4, that a rejected recovery call keeps its deadline error and captured warning for the failure detail.
// In-process: a fake child emits one warning and never settles before the late timer; no process is started.
test("a rejected recovery call keeps its deadline error and captured warning", async () => {
  const child = new EventEmitter();
  child.stdout = Object.assign(new EventEmitter(), { setEncoding() {} });
  child.stderr = Object.assign(new EventEmitter(), { setEncoding() {} });
  child.exitCode = null;
  child.signalCode = null;
  child.kill = vi.fn();
  const warning =
    "[agent-loop] warn: turn temporary directory kept, a child of the dead turn may still run (pid 2345): C:\\tmp\\al-dead";
  const spawnChild = () => {
    process.nextTick(() => child.stderr.emit("data", `${warning}\n`));
    return child;
  };
  let calls = 0;

  const error = await recoveryCall("unused", "unused", 30, {
    spawnChild,
    now: () => (calls++ === 0 ? 0 : 1050),
  }).catch((caught) => caught);

  expect(error).toBeInstanceOf(Error);
  expect(error.message).toBe("the recovery call did not settle inside its case deadline");
  expect(error.stderr).toContain(warning);
  const carried = withFailureDetail(
    error,
    failureDetail("the turn directory is absent after the kill", error),
  );
  expect(carried).toBe(error);
  expect(carried.message).toContain("the recovery call did not settle inside its case deadline");
  expect(carried.message).toContain(warning);
});

// Usefulness: verifies issue #2042, that a recovery process which fails to launch settles at once
// with the launch error, so the case reports the pids, liveness, identity read, and elapsed time
// instead of an outer timeout. Not redundant: no other case fails a launch.
// In-process: the child double emits `error`; no process is started.
test("a recovery launch failure settles with its error", async () => {
  const child = new EventEmitter();
  child.stdout = Object.assign(new EventEmitter(), { setEncoding() {} });
  child.exitCode = null;
  child.signalCode = null;
  child.kill = vi.fn();
  const spawnChild = vi.fn(() => {
    process.nextTick(() => {
      child.emit("error", Object.assign(new Error("spawn EAGAIN"), { code: "EAGAIN" }));
    });
    return child;
  });

  await expect(recoveryCall("unused", "unused", 1000, { spawnChild })).rejects.toThrow(
    /the recovery call could not start: spawn EAGAIN/,
  );
  expect(child.kill).toHaveBeenCalled();
});

// Usefulness: verifies issue #2437 acceptance 1, that the recovery call's stderr warning text
// reaches every later failure message.
// In-process: a fake child emits one warning line and exits; no process is started.
test("the recovery call keeps its stderr warning lines for a later failure", async () => {
  const child = new EventEmitter();
  child.stdout = Object.assign(new EventEmitter(), { setEncoding() {} });
  child.stderr = Object.assign(new EventEmitter(), { setEncoding() {} });
  child.exitCode = null;
  child.signalCode = null;
  child.kill = vi.fn();
  const warning =
    "[agent-loop] warn: turn temporary directory kept, a child of the dead turn may still run (pid 2345): C:\\tmp\\al-dead";
  const spawnChild = () => {
    process.nextTick(() => {
      child.stderr.emit("data", `${warning}\n`);
      child.stdout.emit("data", '{"error":"interrupted"}\n');
      child.exitCode = 1;
      child.signalCode = null;
      child.emit("close", 1, null);
    });
    return child;
  };

  const recovered = await recoveryCall("unused", "unused", 1000, { spawnChild });
  expect(recovered.stderr).toContain(warning);
  const failed = withFailureDetail(
    new Error("expected exit code 1 to be 0"),
    failureDetail("the turn directory is absent after the kill", recovered),
  );
  expect(failed.message).toContain("the turn directory is absent after the kill");
  expect(failed.message).toContain(warning);
});

// Usefulness: verifies issue #1207 acceptance 2, that a recorded directory which is already gone
// does not fail the call and the run is still marked `interrupted`.
// In-process: the durable `dispatched` state of a killed turn is written directly, so the case
// still proves the transition to `interrupted`.
test("a recorded turn directory that is gone does not fail the interrupted mark", async () => {
  const repo = await newRunRepo();
  await initRun(repo, { agents: basicDeps().agents });
  const { dir, tmpRoot } = await dispatchedWithKeptDir(repo);
  expect((await readRepoState(repo)).lifecycle).toBe("dispatched");
  await removePath(dir);

  const next = await nextCall(repo, tmpRoot);

  expect(next.payload.error).toContain("interrupted");
  expect((await readRepoState(repo)).lifecycle).toBe("interrupted");
}, 60_000);

// Usefulness: verifies issue #1207 acceptance 2, that a directory which replaced the recorded one
// is not followed or removed, and the run is still marked `interrupted`.
// In-process: the durable `dispatched` state of a killed turn is written directly, so the case
// still proves the transition to `interrupted`.
test("a directory that replaced the recorded turn directory keeps its content", async () => {
  const repo = await newRunRepo();
  await initRun(repo, { agents: basicDeps().agents });
  const { dir, tmpRoot } = await dispatchedWithKeptDir(repo);
  expect((await readRepoState(repo)).lifecycle).toBe("dispatched");
  renameSync(dir, join(tmpRoot, "moved"));
  mkdirSync(dir);
  const sentinel = join(dir, "sentinel.txt");
  writeFileSync(sentinel, "keep\n");

  const next = await nextCall(repo, tmpRoot);

  expect(next.payload.error).toContain("interrupted");
  expect((await readRepoState(repo)).lifecycle).toBe("interrupted");
  expect(existsSync(sentinel)).toBe(true);
}, 60_000);

// Usefulness: verifies issue #1207 review blocker 2, that a child of the dead dispatch which still
// runs keeps its turn directory, and the run is still marked `interrupted`.
// Process: a live child is what the guard reads, so the case starts one and records its pid. The
// durable `dispatched` state is written in process, so the case still proves the transition.
test("a live child of the killed dispatch keeps the turn directory", async () => {
  const repo = await newRunRepo();
  await initRun(repo, { agents: basicDeps().agents });
  const child = liveChild();
  const { dir, tmpRoot } = await dispatchedWithKeptDir(repo, { child });
  expect((await readRepoState(repo)).lifecycle).toBe("dispatched");
  expect(processExists(child.pid)).toBe(true);

  const next = await nextCall(repo, tmpRoot);

  expect(next.payload.error).toContain("interrupted");
  expect((await readRepoState(repo)).lifecycle).toBe("interrupted");
  expect(existsSync(join(dir, "leftover.txt"))).toBe(true);
}, 60_000);

// Usefulness: verifies issue #1591 acceptance 1 and 2, that `abort` on a run whose dispatch was
// killed removes the turn directory when no process of the dead child runs, and records the killed
// turn as `interrupted` in `turns`. Not redundant with the interrupted-run test below, which needs
// a dispatch call first and never exercises the direct `dispatched` abort.
// In-process: the durable `dispatched` state that the death leaves is written directly, because no
// case here reads the death itself.
test("abort after a killed dispatch removes its turn directory and records the interrupted turn", async () => {
  const repo = await newRunRepo();
  await initRun(repo, { agents: basicDeps().agents });
  const { dir, tmpRoot } = await dispatchedWithKeptDir(repo);
  expect(existsSync(dir)).toBe(true);
  const before = await readRepoState(repo);
  expect(before.lifecycle).toBe("dispatched");
  expect(before.turns).toEqual([]);

  const aborted = await laterCall(repo, tmpRoot, ["abort", "--cwd", "<repo>", "--reason", "stop"]);

  expect(aborted.exitCode).toBe(0);
  expect(aborted.payload).toMatchObject({ status: "ok", lifecycle: "aborted" });
  expect(existsSync(dir)).toBe(false);
  expect(readdirSync(tmpRoot)).toEqual([]);
  const state = await readRepoState(repo);
  expect(state.lifecycle).toBe("aborted");
  expect(state.turns).toHaveLength(1);
  expect(state.turns[0]).toMatchObject({
    role: "worker",
    status: "interrupted",
    verdict: null,
    head: null,
  });
}, 60_000);

// Usefulness: verifies issue #1591 acceptance 1, that `abort` keeps the turn directory and warns
// while a process of the dead child still runs, and still records the killed turn as `interrupted`.
// Not redundant with the removal test above, which has no live child to keep the directory.
// Process: a live child is what the guard reads, so the case starts one and records its pid.
test("abort after a killed dispatch keeps the turn directory while the dead child runs", async () => {
  const repo = await newRunRepo();
  await initRun(repo, { agents: basicDeps().agents });
  const child = liveChild();
  const { dir, tmpRoot } = await dispatchedWithKeptDir(repo, { child });
  expect(processExists(child.pid)).toBe(true);

  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const aborted = await laterCall(repo, tmpRoot, [
      "abort",
      "--cwd",
      "<repo>",
      "--reason",
      "stop",
    ]);

    expect(aborted.exitCode).toBe(0);
    expect(aborted.payload).toMatchObject({ status: "ok", lifecycle: "aborted" });
    const warnings = errorSpy.mock.calls.map((call) => String(call[0]));
    expect(warnings.some((line) => line.includes("kept") && line.includes(dir))).toBe(true);
    expect(existsSync(join(dir, "leftover.txt"))).toBe(true);
    const state = await readRepoState(repo);
    expect(state.lifecycle).toBe("aborted");
    expect(state.turns).toHaveLength(1);
    expect(state.turns[0]).toMatchObject({ role: "worker", status: "interrupted" });
    expect(processExists(child.pid)).toBe(true);
  } finally {
    errorSpy.mockRestore();
  }
}, 60_000);

// Usefulness: verifies issue #1329 acceptance 1, that a later call on an interrupted run
// re-checks the kept turn directory and removes it once no process of the dead child group runs.
// Process: a live child stands as the group at first, and its end is the condition under test.
test("a later abort removes the turn directory kept for a dead child group", async () => {
  const repo = await newRunRepo();
  await initRun(repo, { agents: basicDeps().agents });
  const child = liveChild();
  const { dir, tmpRoot } = await dispatchedWithKeptDir(repo, { child });
  const record = (await readRepoState(repo)).lastDispatch.turnTmpdir.child;
  expect(record.pid).toBe(child.pid);
  expect(typeof record.startTime).toBe("string");
  await nextCall(repo, tmpRoot);
  expect(existsSync(join(dir, "leftover.txt"))).toBe(true);

  await endChild(child);
  // A process below the ended child keeps the directory, and the table can list one after the end.
  await waitForNoneBelow(record);

  const later = await laterCall(repo, tmpRoot, ["abort", "--cwd", "<repo>", "--reason", "stop"]);

  expect(later.exitCode).toBe(0);
  expect(later.payload.lifecycle).toBe("aborted");
  expect(existsSync(dir)).toBe(false);
  expect(readdirSync(tmpRoot)).toEqual([]);
}, 60_000);

// Usefulness: verifies issue #1329 hostile case, that a later call keeps the turn directory and
// warns while a process of the dead child group still runs.
// Process: a live child is what the guard reads, so the case starts one and records its pid.
test("a later call keeps the turn directory and warns while the dead child group runs", async () => {
  const repo = await newRunRepo();
  await initRun(repo, { agents: basicDeps().agents });
  const child = liveChild();
  const { dir, tmpRoot } = await dispatchedWithKeptDir(repo, { child });
  await nextCall(repo, tmpRoot);
  expect(existsSync(join(dir, "leftover.txt"))).toBe(true);

  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const later = await nextCall(repo, tmpRoot);

    expect(later.exitCode).toBe(1);
    expect(later.payload.error).toContain("interrupted");
    const warnings = errorSpy.mock.calls.map((call) => String(call[0]));
    expect(warnings.some((line) => line.includes("kept") && line.includes(dir))).toBe(true);
    expect(existsSync(join(dir, "leftover.txt"))).toBe(true);
    expect(processExists(child.pid)).toBe(true);
  } finally {
    errorSpy.mockRestore();
  }
}, 60_000);

// Usefulness: verifies issue #1329 hostile case, that a later call does not follow a directory that
// replaced the kept turn directory.
// Process: a live child is what the guard reads, so the case starts one and records its pid.
test("a later call keeps a directory that replaced the kept turn directory", async () => {
  const repo = await newRunRepo();
  await initRun(repo, { agents: basicDeps().agents });
  const child = liveChild();
  const { dir, tmpRoot } = await dispatchedWithKeptDir(repo, { child });
  await nextCall(repo, tmpRoot);
  renameSync(dir, join(tmpRoot, "moved"));
  mkdirSync(dir);
  const sentinel = join(dir, "sentinel.txt");
  writeFileSync(sentinel, "keep\n");

  await endChild(child);

  const later = await laterCall(repo, tmpRoot, ["abort", "--cwd", "<repo>", "--reason", "stop"]);

  expect(later.exitCode).toBe(0);
  expect(existsSync(sentinel)).toBe(true);
}, 60_000);

// Usefulness: verifies issue #1329 hostile case, that a later call with no turn directory record
// still ends the run, because the re-check has nothing to remove.
test("a later abort with no turn directory record still ends the run", async () => {
  const repo = await newRunRepo();
  await initRun(repo, { agents: basicDeps().agents });
  const state = await readRepoState(repo);
  state.lifecycle = "interrupted";
  delete state.lastDispatch.turnTmpdir;
  await writeFile(
    statePaths({ cwd: repo }).stateFile,
    `${JSON.stringify(state, null, 2)}\n`,
    "utf8",
  );

  const later = await executeRoleCommand(
    withRepo(["abort", "--cwd", "<repo>", "--reason", "stop"], repo),
    basicDeps(),
  );

  expect(later.exitCode).toBe(0);
  expect(later.payload.lifecycle).toBe("aborted");
});

// Usefulness: verifies issue #1329, that `dispatch --resume-interrupted` re-checks the kept turn
// directory of an ended child before it starts the new turn.
test("resume-interrupted removes the kept turn directory of an ended child", async () => {
  const repo = await newRunRepo();
  await initRun(repo, { agents: basicDeps().agents });
  const { dir, tmpRoot } = await interruptedWithKeptDir(repo);

  const resumed = await laterCall(repo, tmpRoot, dispatchArgv(["--resume-interrupted"]));

  expect(resumed.exitCode).toBe(0);
  expect(existsSync(dir)).toBe(false);
}, 60_000);

// Usefulness: verifies issue #2827, that a resume while the group of a dead CLI child still runs
// keeps the record, so a later call removes each kept directory after its group ends. Not redundant
// with the resume test above, where no process is left.
test("a later call removes each turn directory kept over a resume", async () => {
  const repo = await newRunRepo();
  await initRun(repo, { agents: basicDeps().agents });
  const [firstGroup, secondGroup] = await Promise.all([ledGroup(), ledGroup()]);
  const first = await dispatchedWithKeptDir(repo, { child: firstGroup.leader });
  await firstGroup.leave();
  await nextCall(repo, first.tmpRoot);
  await laterCall(repo, first.tmpRoot, dispatchArgv(["--resume-interrupted"]));
  const second = await dispatchedWithKeptDir(repo, {
    child: secondGroup.leader,
    tmpRoot: first.tmpRoot,
  });
  await secondGroup.leave();
  await nextCall(repo, first.tmpRoot);
  await laterCall(repo, first.tmpRoot, dispatchArgv(["--resume-interrupted"]));
  expect([existsSync(first.dir), existsSync(second.dir)]).toEqual([true, true]);

  await firstGroup.end();
  await nextCall(repo, first.tmpRoot);
  expect([existsSync(first.dir), existsSync(second.dir)]).toEqual([false, true]);

  await secondGroup.end();
  const later = await nextCall(repo, first.tmpRoot);

  expect(later.exitCode).toBe(0);
  expect(existsSync(second.dir)).toBe(false);
  expect((await readRepoState(repo)).keptTurnTmpdirs).toBeUndefined();
}, 60_000);

/** Ends a recorded live child and waits until no process is left below it. */
async function endRecordedChild(child) {
  const record = await turnChildRecord(child);
  await endChild(child);
  await waitForNoneBelow(record);
}

/** A run with one kept list entry, whose child is `child`, and no directory in `lastDispatch`. */
async function withKeptEntry(repo, { child, lifecycle = "active" } = {}) {
  const made = await keptTurnDir();
  const state = await readRepoState(repo);
  state.lifecycle = lifecycle;
  state.keptTurnTmpdirs = [{ ...made.record, child: await turnChildRecord(child) }];
  await writeFile(statePaths({ cwd: repo }).stateFile, `${JSON.stringify(state, null, 2)}\n`);
  return { dir: made.dir, tmpRoot: made.tmpRoot };
}

// Usefulness: verifies issue #2827, that an end command re-checks the kept list of an `active` run.
// Not redundant with the dispatch test above, which takes another call path.
test("an end command removes a listed turn directory of an ended child", async () => {
  const repo = await newRunRepo();
  await initRun(repo, { agents: basicDeps().agents });
  const { dir, tmpRoot } = await withKeptEntry(repo);

  const later = await laterCall(repo, tmpRoot, ["abort", "--cwd", "<repo>", "--reason", "stop"]);

  expect(later.exitCode).toBe(0);
  expect(existsSync(dir)).toBe(false);
  expect((await readRepoState(repo)).keptTurnTmpdirs).toBeUndefined();
}, 60_000);

// Usefulness: verifies ADR 0429, that an init over a terminal run carries each record whose
// directory stays, the one of `lastDispatch` included. Not redundant with the init test below, whose
// directory is removed.
test("a new init over a terminal run carries the records whose directories stay", async () => {
  const repo = await newRunRepo();
  await initRun(repo, { agents: basicDeps().agents });
  const listedChild = liveChild();
  const listed = await withKeptEntry(repo, { child: listedChild, lifecycle: "aborted" });
  const lastChild = liveChild();
  const made = await keptTurnDir(listed.tmpRoot);
  const state = await readRepoState(repo);
  state.lastDispatch.turnTmpdir = { ...made.record, child: await turnChildRecord(lastChild) };
  await writeFile(statePaths({ cwd: repo }).stateFile, `${JSON.stringify(state, null, 2)}\n`);

  for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, listed.tmpRoot);
  const warned = vi.spyOn(console, "error");
  await initRun(repo, { agents: basicDeps().agents });

  const lines = warned.mock.calls.map(String).filter((line) => line.includes("may still run"));
  warned.mockRestore();
  expect(lines).toHaveLength(2);
  const carried = (await readRepoState(repo)).keptTurnTmpdirs;
  expect(carried.map((record) => record.dir)).toEqual([listed.dir, made.dir]);
}, 60_000);

// Usefulness: verifies ADR 0429, that a call writes no state when the kept list does not change,
// with no list and with a list whose directory stays. Not redundant: every other case changes it.
test.each([
  ["no kept list", false],
  ["a kept list that stays", true],
])("a refused dispatch with %s writes no state", async (_name, listed) => {
  const repo = await newRunRepo();
  await initRun(repo, { agents: basicDeps().agents });
  const child = liveChild();
  let tmpRoot;
  if (listed) {
    ({ tmpRoot } = await withKeptEntry(repo, { child, lifecycle: "interrupted" }));
  } else {
    ({ tmpRoot } = await interruptedWithKeptDir(repo, { child }));
  }
  stateWrites.count = 0;

  const later = await nextCall(repo, tmpRoot);

  expect(later.exitCode).toBe(1);
  expect(stateWrites.count).toBe(0);
});

// Usefulness: verifies ADR 0429, that an end command which leaves the kept list unchanged writes no
// state. Not redundant with the refused dispatch test above, which takes another call path.
test("an end command with an unchanged kept list writes no state", async () => {
  const repo = await newRunRepo();
  await initRun(repo, { agents: basicDeps().agents });
  const child = liveChild();
  const { dir, tmpRoot } = await withKeptEntry(repo, { child });
  stateWrites.count = 0;

  const later = await laterCall(repo, tmpRoot, ["finish", "--cwd", "<repo>"]);

  expect(later.exitCode).toBe(1);
  expect(stateWrites.count).toBe(0);
  expect(existsSync(dir)).toBe(true);
}, 60_000);

// Usefulness: verifies ADR 0429, that an init which fails to publish keeps the records in the
// archive, so `remove-state` re-checks them after a good init. Not redundant: every other init test
// publishes its state.
test("remove-state re-checks the records of an init that failed to publish", async () => {
  const repo = await newRunRepo();
  await initRun(repo, { agents: basicDeps().agents });
  const child = liveChild();
  const { dir, tmpRoot } = await withKeptEntry(repo, { child, lifecycle: "aborted" });
  for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, tmpRoot);
  stateWrites.failures = Infinity;
  await initRun(repo, { agents: basicDeps().agents });
  stateWrites.failures = 0;
  expect(existsSync(statePaths({ cwd: repo }).stateFile)).toBe(false);
  await initRun(repo, { agents: basicDeps().agents });
  await laterCall(repo, tmpRoot, ["abort", "--cwd", "<repo>", "--reason", "stop"]);
  await endRecordedChild(child);

  const removed = await laterCall(repo, tmpRoot, ["remove-state", "--cwd", "<repo>"]);

  expect(removed.payload.removed).toBe(true);
  expect(existsSync(dir)).toBe(false);
}, 60_000);

/**
 * A run whose kept list is at the bound, with one more record in `lastDispatch`, all of one live
 * child. `save` writes `state`, and `oldest` is the record that leaves first.
 */
async function withFullKeptList(repo) {
  const { tmpRoot } = await withKeptEntry(repo, { child: liveChild() });
  const state = await readRepoState(repo);
  const oldest = state.keptTurnTmpdirs[0];
  while (state.keptTurnTmpdirs.length < KEPT_TURN_DIRS_MAX) {
    const made = await keptTurnDir(tmpRoot);
    state.keptTurnTmpdirs.push({ ...made.record, child: oldest.child });
  }
  const last = await keptTurnDir(tmpRoot);
  state.lastDispatch.turnTmpdir = { ...last.record, child: oldest.child };
  const stateFile = statePaths({ cwd: repo }).stateFile;
  const save = () => writeFile(stateFile, `${JSON.stringify(state, null, 2)}\n`);
  await save();
  return { tmpRoot, state, oldest, last: last.dir, save };
}

/** Spies on the warn lines. `dropped` returns the lines of a record that left at the bound. */
function spyDropped() {
  const warned = vi.spyOn(console, "error");
  const dropped = () => warned.mock.calls.map(String).filter((line) => line.includes("dropped"));
  return { warned, dropped };
}

// Usefulness: verifies ADR 0429, that a resumed or later dispatch warns for the record that its save
// drops at the bound. Not redundant: the test below covers the failed save and `init`.
test("a dispatch warns for the record that leaves at the bound", async () => {
  const repo = await newRunRepo();
  await initRun(repo, { agents: basicDeps().agents });
  const { tmpRoot, oldest, last } = await withFullKeptList(repo);
  const { warned, dropped } = spyDropped();

  const later = await laterCall(repo, tmpRoot, dispatchArgv());

  expect(later.exitCode).toBe(0);
  expect(dropped()).toEqual([expect.stringContaining(oldest.dir)]);
  warned.mockRestore();
  const kept = (await readRepoState(repo)).keptTurnTmpdirs.map((record) => record.dir);
  expect(kept).toHaveLength(KEPT_TURN_DIRS_MAX);
  expect(kept.at(-1)).toBe(last);
}, 60_000);

// Usefulness: verifies ADR 0429, that the warning for a record that leaves at the bound follows the
// write that drops it. A failed save and a refused init drop nothing.
test("a bound warning follows only a save that drops the record", async () => {
  const repo = await newRunRepo();
  await initRun(repo, { agents: basicDeps().agents });
  const { tmpRoot, state, oldest, save } = await withFullKeptList(repo);
  const { warned, dropped } = spyDropped();

  stateWrites.failures = 1;
  await nextCall(repo, tmpRoot);
  expect(dropped()).toEqual([]);
  state.lifecycle = "aborted";
  await save();
  const refused = await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), {
    ...basicDeps(),
    stdin: async () => "",
  });
  expect(refused.exitCode).toBe(1);
  expect(dropped()).toEqual([]);
  await initRun(repo, { agents: basicDeps().agents });

  expect(dropped()).toEqual([expect.stringContaining(oldest.dir)]);
  warned.mockRestore();
}, 60_000);

// Usefulness: verifies issue #1329, that a new init after abort re-checks a directory that abort
// kept because it ran under another temporary directory, and removes it.
test("a new init after abort removes a turn directory that abort kept", async () => {
  const repo = await newRunRepo();
  await initRun(repo, { agents: basicDeps().agents });
  const { dir, tmpRoot } = await interruptedWithKeptDir(repo);

  const elsewhere = await mkdtemp(join(tmpdir(), "other-tmp-"));
  scratches.push(elsewhere);
  const aborted = await laterCall(repo, elsewhere, [
    "abort",
    "--cwd",
    "<repo>",
    "--reason",
    "stop",
  ]);
  expect(aborted.exitCode).toBe(0);
  expect(existsSync(dir)).toBe(true);

  const reinit = await laterCall(repo, tmpRoot, [
    "dispatch",
    "--role",
    "worker",
    ...INIT_OVERRIDES,
    "--cwd",
    "<repo>",
  ]);

  expect(reinit.exitCode).toBe(0);
  expect(existsSync(dir)).toBe(false);
}, 60_000);

// Usefulness: verifies issue #1329, that `extend` on an interrupted run re-checks and removes a kept
// turn directory whose child has ended.
test("extend re-checks the kept turn directory of an interrupted run", async () => {
  const repo = await newRunRepo();
  await initRun(repo, { agents: basicDeps().agents });
  const { dir, tmpRoot } = await interruptedWithKeptDir(repo);

  const extended = await laterCall(repo, tmpRoot, [
    "extend",
    "--cwd",
    "<repo>",
    "--max-steps",
    "100",
    "--parent-session",
    "parent-sess-1",
  ]);

  expect(extended.exitCode).toBe(0);
  expect(existsSync(dir)).toBe(false);
}, 60_000);

// Usefulness: verifies issue #1329, that `declare-pr` on an interrupted run re-checks and removes a
// kept turn directory whose child has ended.
test("declare-pr re-checks the kept turn directory of an interrupted run", async () => {
  const repo = await newRunRepo();
  await initRun(repo, { agents: basicDeps().agents });
  const { dir, tmpRoot } = await interruptedWithKeptDir(repo);

  const declared = await laterCall(repo, tmpRoot, [
    "declare-pr",
    "--cwd",
    "<repo>",
    "--pr",
    "42",
    "--parent-session",
    "parent-sess-1",
  ]);

  expect(declared.exitCode).toBe(0);
  expect(existsSync(dir)).toBe(false);
}, 60_000);

// Usefulness: verifies issue #1329, that a plain dispatch refused for an interrupted run still
// re-checks and removes a kept turn directory whose child has ended.
test("a plain dispatch refused for the interrupted run removes the kept directory", async () => {
  const repo = await newRunRepo();
  await initRun(repo, { agents: basicDeps().agents });
  const { dir, tmpRoot } = await interruptedWithKeptDir(repo);

  const refused = await nextCall(repo, tmpRoot);

  expect(refused.exitCode).toBe(1);
  expect(refused.payload.error).toContain("interrupted");
  expect(existsSync(dir)).toBe(false);
}, 60_000);

// The pids of the processes that run the fake `codex` script of `scratch`.
async function fakeProcesses(scratch) {
  const script = join(scratch, "bin", "fake-codex.cjs");
  return (await readProcessCommands())
    .filter(({ command }) => command.includes(script))
    .map(({ pid }) => pid)
    .filter((pid) => pid !== process.pid);
}

// Usefulness: verifies issue #1207 review items 1 and 2, that teardown ends the fake `codex`. The
// case observes no PID file after the startup wait rejects, then a live process, then its end by
// teardown.
// Process: the case proves teardown of a real child, which no double can show.
test("teardown ends the fake codex after the startup wait rejects", async () => {
  await expect(
    // The slowest measured start of the fake on hosted Windows was 2980 ms (#709).
    killedDispatch({ startupMs: 3500, reportDelayMs: 20_000, startDelayMs: 20_000 }),
  ).rejects.toThrow();
  const scratch = scratches.at(-1);
  expect(await fakePid(scratch)).toBeNull();
  let running = [];
  // A process-table read is bounded at 30 s, so the default 1 s wait can end before one returns.
  await vi.waitFor(
    async () => {
      running = await fakeProcesses(scratch);
      expect(running.length).toBeGreaterThan(0);
    },
    { timeout: 30_000 },
  );

  await endSpawned();

  await vi.waitFor(async () => expect(await fakeProcesses(scratch)).toEqual([]), {
    timeout: 5000,
  });
}, 60_000);

// Runs one `role dispatch` of a worker whose adapter mirrors the Codex adapter: it creates the turn
// directory with `withTurnTmpdir` and hands the record to `onTurnTmpdir`, then starts its child.
// `failAfterRecord` arms the state writes that follow the start of the record write: the write of
// the record itself is the first one to fail. Returns the call result, the number of children
// started, the turn directory, the temporary root that held it, and the step count before the call.
async function dispatchWithRecordFailure(failAfterRecord) {
  const repo = await newRunRepo();
  const tmpRoot = await mkdtemp(join(tmpdir(), "record-failure-"));
  scratches.push(tmpRoot);
  let armed = false;
  let started = 0;
  let turnDir = null;
  const agents = {
    fake1: {
      async run(_state, _prompt, options) {
        await withTurnTmpdir(
          async (env) => {
            started += 1;
            return env;
          },
          {
            onCreated: async (record) => {
              if (armed) {
                turnDir = record.dir;
                stateWrites.failures = failAfterRecord;
              }
              await options.onTurnTmpdir(record);
            },
          },
        );
        return REPORT;
      },
    },
    fake2: { run: async () => REPORT },
  };
  await initRun(repo, { agents });
  armed = true;
  started = 0;
  const stepsBefore = (await readRepoState(repo)).stepsUsed;
  vi.stubEnv("TMPDIR", tmpRoot);
  vi.stubEnv("TEMP", tmpRoot);
  vi.stubEnv("TMP", tmpRoot);
  const result = await executeRoleCommand(withRepo(dispatchArgv(), repo), {
    agents,
    stdin: stdinPrompt,
  });
  stateWrites.failures = 0;
  return { repo, result, started, turnDir, tmpRoot, stepsBefore };
}

// Usefulness: verifies ADR 0058 decision 1, first sentences, that a dispatch whose record write
// fails once starts no child, removes the turn directory, charges the step, and returns the run to
// `active` with an error result. Not redundant with tests/lib/turn-tmpdir.test.mjs, which stops at
// `withTurnTmpdir` and never reaches the lifecycle or the step count.
test("a failed record write starts no child and returns the run to active with the step charged", async () => {
  const { repo, result, started, turnDir, tmpRoot, stepsBefore } =
    await dispatchWithRecordFailure(1);

  expect(result.exitCode).toBe(1);
  expect(result.payload.status).toBe("error");
  expect(started).toBe(0);
  expect(existsSync(turnDir)).toBe(false);
  expect(readdirSync(tmpRoot)).toEqual([]);
  const state = await readRepoState(repo);
  expect(state.lifecycle).toBe("active");
  expect(state.stepsUsed).toBe(stepsBefore + 1);
  expect(state.lastResult.status).toBe("error");
});

// Usefulness: verifies ADR 0058 decision 1, last sentences, that when the write of the error result
// fails too, the call fails and the run keeps the durable `dispatched` state of the write before the
// spawn, with the step charged, no child started, and the turn directory removed.
test("a failed record write and a failed result write leave the run dispatched with the step charged", async () => {
  const { repo, result, started, turnDir, tmpRoot, stepsBefore } =
    await dispatchWithRecordFailure(Infinity);

  expect(result.exitCode).toBe(1);
  expect(result.payload.error).toContain("injected state write failure");
  expect(started).toBe(0);
  expect(existsSync(turnDir)).toBe(false);
  expect(readdirSync(tmpRoot)).toEqual([]);
  const state = await readRepoState(repo);
  expect(state.lifecycle).toBe("dispatched");
  expect(state.stepsUsed).toBe(stepsBefore + 1);
  expect(state.lastResult.status).not.toBe("error");
});

// Usefulness: verifies issue #1216 stale record, that a record write which fails leaves no record in
// the state that the later error-result write saves, because the directory is already removed.
// Not redundant with the lifecycle tests above, which never read the saved record.
test("a failed record write leaves no turn directory record in the saved state", async () => {
  const { repo } = await dispatchWithRecordFailure(1);

  const state = await readRepoState(repo);
  expect(state.lastDispatch.turnTmpdir).toBeUndefined();
});
