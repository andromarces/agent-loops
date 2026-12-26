import { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import { logWarn } from "../../src/lib/log.mjs";
import { recordSystemState, SYSTEM_STATE_ENV } from "../../src/lib/system-state-record.mjs";

const ENV = { [SYSTEM_STATE_ENV]: "1", SystemRoot: "C:\\Windows" };
const MEMORY = { freemem: () => 2048 * 2 ** 20, totalmem: () => 16384 * 2 ** 20 };
const FAILED_AT = Date.parse("2026-01-01T12:00:00.000Z");
// FreeVirtualMemory and TotalVirtualMemorySize in KB, then NumberOfProcesses.
const COMMIT = "2097152 20971520 150\r\n";
const WINDOW = "from 2026-01-01T11:58:59.900Z to 2026-01-01T12:00:05.000Z";
const PREFIX = "audit 1: system state ";

const xmlEvent = (provider, id, time, extra = "") =>
  `<Event xmlns='http://schemas.microsoft.com/win/2004/08/events/event'><System><Provider Name='${provider}'/>` +
  `<EventID Qualifiers='49152'>${id}</EventID><TimeCreated SystemTime='${time}'/><Computer>SECRET-HOST</Computer></System>${extra}</Event>`;

const isCommit = (file) => file.endsWith("powershell.exe");

/**
 * A direct child that answers on the next microtask. `hang` stays until it is killed, and
 * `ignoreKill` stays for good. `heldOutput` holds the exit fields of a child that has exited by the
 * time of its kill and whose output pipe stays open.
 */
function fakeChild({
  stdout = "",
  code = 0,
  signal = null,
  hang = false,
  ignoreKill = false,
  outputError,
  errorEvent,
  heldOutput,
} = {}) {
  const child = new EventEmitter();
  child.pid = errorEvent ? undefined : 1;
  child.stdout = Object.assign(new EventEmitter(), { destroy: vi.fn() });
  child.unref = vi.fn();
  child.open = true;
  child.exitCode = null;
  child.signalCode = null;
  const close = (exitCode, exitSignal) => {
    Object.assign(child, { open: false, exitCode, signalCode: exitSignal });
    child.emit("close", exitCode, exitSignal);
  };
  child.kill = vi.fn(() => {
    if (heldOutput) Object.assign(child, heldOutput);
    else if (!ignoreKill) queueMicrotask(() => close(null, "SIGTERM"));
    return true;
  });
  if (hang || ignoreKill || heldOutput) return child;
  queueMicrotask(() => {
    if (errorEvent) return child.emit("error", errorEvent);
    if (outputError) child.stdout.emit("error", outputError);
    else {
      child.stdout.emit("data", Buffer.from(stdout));
      child.stdout.emit("end");
    }
    close(code, signal);
  });
  return child;
}

/** A process start that answers each read by program, and what it started. */
function fakeStart({ commit = { stdout: COMMIT }, events = {} } = {}) {
  const calls = [];
  const start = (file, args, options) => {
    const answer = isCommit(file) ? commit : events;
    const child = typeof answer === "function" ? answer() : fakeChild(answer);
    calls.push({ file, args, options, child, at: Date.now() });
    return child;
  };
  return { calls, start };
}

/** One record under fake timers. `during` moves the clock itself before the record is run out. */
async function record({ during, ...options } = {}) {
  vi.useFakeTimers();
  const lines = [];
  let returnedAt = null;
  const from = performance.now();
  const done = recordSystemState({
    label: "audit 1",
    startedAt: FAILED_AT - 100,
    platform: "win32",
    env: ENV,
    now: () => FAILED_AT,
    memory: MEMORY,
    log: (line) => lines.push(line.replace(PREFIX, "")),
    runtime: new EventEmitter(),
    ...options,
  }).then(() => (returnedAt = performance.now() - from));
  await during?.({ lines, returned: () => returnedAt });
  await vi.advanceTimersByTimeAsync(5000);
  await done;
  expect(vi.getTimerCount()).toBe(0);
  return Object.assign(lines, { returnedAt });
}

const failures = (lines) => lines.filter((line) => line.includes("read failed")).sort();
const both = (failure) => [`commit read failed: ${failure}`, `events read failed: ${failure}`];

// The spies first: `pass` spies on a method of the fake clock.
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** Lets `ms` pass on both clocks with no timer run, as on a blocked event loop. */
function pass(ms) {
  const clock = performance.now.bind(performance);
  vi.spyOn(performance, "now").mockImplementation(() => clock() + ms);
  vi.setSystemTime(Date.now() + ms);
}

// Usefulness: a run without the opt-in, or off Windows, starts no process and logs nothing.
test.each([
  ["the variable is unset", { env: { SystemRoot: "C:\\Windows" } }],
  ["the variable is empty", { env: { ...ENV, [SYSTEM_STATE_ENV]: "" } }],
  ["the platform is Linux", { platform: "linux" }],
  ["the platform is macOS", { platform: "darwin" }],
])("nothing starts when %s", async (_name, options) => {
  const { calls, start } = fakeStart();
  expect(await record({ start, ...options })).toHaveLength(0);
  expect(calls).toHaveLength(0);
});

// Usefulness: the values a reader needs, memory first, and the event query 2 s later, so that it
// can see an entry that the failed read caused.
test("logs memory before any process, then the commit data and the events", async () => {
  const stdout =
    xmlEvent("Win32k", 243, "2026-01-01T11:59:59.5000000Z") +
    "\r\n" +
    xmlEvent("Application Popup", 26, "2026-01-01T11:59:30.0000000Z");
  const { calls, start } = fakeStart({ events: { stdout } });
  const lines = await record({ start });
  expect([...lines]).toEqual([
    "memory: free 2048 MB of 16384 MB",
    "commit: free 2048 MB of limit 20480 MB, 150 processes",
    `events: 2 ${WINDOW}`,
    "event: win32k id 243 at 2026-01-01T11:59:59.500Z",
    "event: application-popup id 26 at 2026-01-01T11:59:30.000Z",
  ]);
  expect(calls[1].at - calls[0].at).toBe(2000);
});

// Usefulness: both programs come from `System32`, run with no shell and no error output, and the
// query reads only the three provider and id pairs, inside the stated window and cap.
test("starts two System32 programs and limits the event query", async () => {
  const { calls, start } = fakeStart();
  await record({ start });
  expect(calls.map((call) => call.file)).toEqual([
    "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    "C:\\Windows\\System32\\wevtutil.exe",
  ]);
  for (const { options } of calls) {
    expect(options).toEqual({ windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
  }
  const query = calls[1].args.find((arg) => arg.startsWith("/q:"));
  for (const [provider, id] of [
    ["Application Popup", 26],
    ["Win32k", 243],
    ["Microsoft-Windows-Resource-Exhaustion-Detector", 2004],
  ]) {
    expect(query).toContain(`(Provider[@Name='${provider}'] and EventID=${id})`);
  }
  expect(query).toContain("@SystemTime>='2026-01-01T11:58:59.900Z'");
  expect(query).toContain("@SystemTime<='2026-01-01T12:00:05.000Z'");
  expect(calls[1].args).toContain("/c:9");
});

const thrown = (code) => () => {
  throw Object.assign(new Error("C:\\Users\\name"), { code });
};

// Usefulness: a failed read names its result, and no failed output is read as a value.
test.each([
  ["an exit code", { code: 1, stdout: COMMIT }, "exit 1"],
  ["a signal end", { code: null, signal: "SIGKILL" }, "signal end"],
  ["a spawn error event", { errorEvent: { code: "ENOENT" } }, "spawn error ENOENT"],
  ["a throwing start", thrown("UNKNOWN"), "spawn error UNKNOWN"],
  ["an output error with exit 0", { outputError: new Error("C:\\Users\\name") }, "output error"],
  ["output over the limit", { stdout: "x".repeat(300_000) }, "output over limit"],
  ["output that does not parse", { stdout: "<Event>cut" }, "unparseable output"],
])("names %s for each read", async (_name, answer, expected) => {
  const { start } = fakeStart({ commit: answer, events: answer });
  expect(failures(await record({ start }))).toEqual(both(expected));
});

// Usefulness: the log is public, so only a code that Node knows is printed, and no odd field can
// throw out of the record.
test.each([
  ["a known code", { code: "ENOMEM" }, "ENOMEM"],
  ["an unknown text", { code: "C:\\Users\\secret" }, "unknown"],
  ["an object", { code: { toString: () => "secret" } }, "unknown"],
  ["an inherited name", { code: "toString" }, "unknown"],
  [
    "a throwing getter",
    {
      get code() {
        throw new Error("secret");
      },
    },
    "unknown",
  ],
  ["no error object", null, "unknown"],
])("prints %s as a spawn error code", async (_name, error, expected) => {
  const start = () => {
    throw error;
  };
  expect(failures(await record({ start }))).toEqual(both(`spawn error ${expected}`));
});

// Usefulness: partial PowerShell output must not read as zero free commit.
test("treats a commit read with a missing field as failed", async () => {
  const { start } = fakeStart({ commit: { stdout: " 20971520 150" } });
  expect(await record({ start })).toContain("commit read failed: unparseable output");
});

// Usefulness: a flood of events is bounded, and the record says that entries were cut.
test("logs at most eight events and says that the cap was reached", async () => {
  const stdout = Array.from({ length: 9 }, (_, i) =>
    xmlEvent("Win32k", 243, `2026-01-01T11:59:5${i}.000Z`),
  ).join("");
  const { start } = fakeStart({ events: { stdout } });
  const lines = await record({ start });
  expect(lines.filter((line) => line.startsWith("event: "))).toHaveLength(8);
  expect(lines).toContain(`events: 8, cap reached, ${WINDOW}`);
});

// Usefulness: a CI log is public, so no message, path, computer name, or output text reaches a line.
test("logs no message, path, computer name, or output text", async () => {
  const stdout = xmlEvent(
    "Application Popup",
    26,
    "2026-01-01T11:59:59.000Z",
    "<EventData><Data>C:\\Users\\secret\\git.exe failed</Data></EventData>" +
      "<RenderingInfo><Message>SECRET-MESSAGE</Message></RenderingInfo>",
  );
  const { start } = fakeStart({
    commit: { code: 1, stdout: "C:\\Users\\secret" },
    events: { stdout },
  });
  const lines = await record({ start });
  expect(lines.join("\n")).not.toMatch(/secret|Users|git\.exe/i);
  expect(lines.every((line) => line.length < 250)).toBe(true);
});

// Usefulness: a slow child is ended through its handle, and its exit is awaited, inside 5 s.
test("kills a child that runs into the deadline and leaves none live", async () => {
  const { calls, start } = fakeStart({ events: { hang: true } });
  const lines = await record({
    start,
    during: async ({ lines, returned }) => {
      await vi.advanceTimersByTimeAsync(4499);
      expect(calls[1].child.kill).not.toHaveBeenCalled();
      expect(lines.some((line) => line.startsWith("commit: free"))).toBe(true);
      expect(returned()).toBeNull();
      await vi.advanceTimersByTimeAsync(1);
    },
  });
  expect(calls[1].child.kill).toHaveBeenCalled();
  expect(calls[1].child.open).toBe(false);
  expect(failures(lines)).toEqual(["events read failed: timeout"]);
  expect(lines.returnedAt).toBeLessThanOrEqual(5000);
});

// Usefulness: a child that no kill ends cannot hold the audit, and the record says so.
test("releases a child that never exits and returns at the deadline", async () => {
  const { calls, start } = fakeStart({ events: { ignoreKill: true } });
  const lines = await record({ start });
  const { child } = calls[1];
  expect(child.stdout.destroy).toHaveBeenCalled();
  expect(child.unref).toHaveBeenCalled();
  expect(lines).toContain("events read failed: timeout");
  expect(lines).toContain("events child did not exit: handles released");
  expect(lines.returnedAt).toBe(5000);
});

// Usefulness: an exited child whose pipe stays open is not reported as a child that did not exit.
test.each([
  ["on its own", { exitCode: 0 }],
  ["on the kill", { signalCode: "SIGTERM" }],
])("releases the pipe of a child that exited %s", async (_name, heldOutput) => {
  const { calls, start } = fakeStart({ events: { heldOutput } });
  const lines = await record({ start });
  expect(calls[1].child.stdout.destroy).toHaveBeenCalled();
  expect(lines).toContain("events read failed: timeout");
  expect(lines).toContain("events output stayed open after the exit: pipe released");
  expect(lines.join()).not.toContain("did not exit");
  expect(lines.returnedAt).toBe(5000);
});

/** A memory read that runs `during` first. */
const memoryWith = (during) => ({
  ...MEMORY,
  freemem: () => {
    during();
    return MEMORY.freemem();
  },
});

// Usefulness: a wall-clock correction during the record moves neither the kill of a child nor the
// return.
test.each([
  ["is steady", 0],
  ["steps back", -3_600_000],
  ["steps forward", 3_600_000],
])("keeps its time budget when the wall clock %s", async (_name, step) => {
  const { calls, start } = fakeStart({ commit: { ignoreKill: true }, events: { hang: true } });
  const kills = () => calls.map((call) => call.child.kill.mock.calls.length);
  const lines = await record({
    start,
    memory: memoryWith(() => vi.setSystemTime(Date.now() + step)),
    during: async () => {
      const from = performance.now();
      await vi.advanceTimersByTimeAsync(4499);
      expect(performance.now() - from).toBe(4499);
      expect(kills()).toEqual([0, 0]);
      await vi.advanceTimersByTimeAsync(1);
      expect(kills()).toEqual([1, 1]);
    },
  });
  expect(lines.returnedAt).toBe(5000);
});

// Usefulness: the deadline counts from the entry of the record, so a slow memory read takes its time
// from the kill and the exit wait.
test("returns 5 s after its start when the memory read is slow", async () => {
  const { start } = fakeStart({ commit: { ignoreKill: true } });
  const lines = await record({ start, memory: memoryWith(() => pass(3000)) });
  expect(lines).toContain("commit child did not exit: handles released");
  expect(lines.returnedAt).toBe(5000);
});

// Usefulness: the start check of each read counts the time of the memory read.
test("starts no process when the memory read leaves no time for a read", async () => {
  const { calls, start } = fakeStart();
  const lines = await record({ start, memory: memoryWith(() => pass(4600)) });
  expect(calls).toHaveLength(0);
  expect(failures(lines)).toEqual(both("timeout before start"));
  expect(lines.returnedAt).toBeLessThanOrEqual(5000);
});

// Usefulness: a record that cannot build its query leaves no timer and no listener behind.
test("arms nothing when the query window is no date", async () => {
  vi.useFakeTimers();
  const runtime = new EventEmitter();
  await recordSystemState({
    label: "audit 1",
    startedAt: 9e15,
    platform: "win32",
    env: ENV,
    memory: MEMORY,
    log: () => {},
    runtime,
    start: fakeStart().start,
  }).catch(() => {});
  expect(vi.getTimerCount()).toBe(0);
  expect(runtime.listenerCount("exit")).toBe(0);
});

// Usefulness: a late event timer starts no query that the deadline leaves no time for.
test("starts no event query when the wait ends after the time to read it", async () => {
  const { calls, start } = fakeStart();
  const lines = await record({
    start,
    during: async () => {
      // The clock passes the read bound while the timers stand still, as on a blocked event loop.
      pass(4600);
    },
  });
  expect(calls).toHaveLength(1);
  expect(lines).toContain("events read failed: timeout before start");
});

describe("the audit abort signal", () => {
  // Usefulness: an already canceled audit starts no process.
  test("starts no process when the cancel came first", async () => {
    const abort = new AbortController();
    abort.abort();
    const { calls, start } = fakeStart();
    expect(await record({ start, signal: abort.signal })).toHaveLength(1);
    expect(calls).toHaveLength(0);
  });

  // Usefulness: a cancel during the wait starts no event query and ends the record at once.
  test("ends the record during the event wait", async () => {
    const abort = new AbortController();
    const { calls, start } = fakeStart();
    const lines = await record({
      start,
      signal: abort.signal,
      during: async () => {
        await vi.advanceTimersByTimeAsync(500);
        abort.abort();
      },
    });
    expect(calls).toHaveLength(1);
    expect(lines).toContain("events read failed: aborted before start");
    expect(lines.returnedAt).toBe(500);
  });

  // Usefulness: a cancel during the reads ends both children through their handles.
  test("kills the running children after the wait", async () => {
    const abort = new AbortController();
    const { calls, start } = fakeStart({ commit: { hang: true }, events: { hang: true } });
    const lines = await record({
      start,
      signal: abort.signal,
      during: async () => {
        await vi.advanceTimersByTimeAsync(2500);
        abort.abort();
      },
    });
    expect(calls.map((call) => call.child.open)).toEqual([false, false]);
    expect(failures(lines)).toEqual(both("aborted"));
    expect(lines.returnedAt).toBe(2500);
  });

  // Usefulness: after a cancel, a child that no kill ends holds the record for 500 ms only.
  test("waits 500 ms at most for a child that never exits", async () => {
    const abort = new AbortController();
    const { start } = fakeStart({ commit: { ignoreKill: true } });
    const lines = await record({
      start,
      signal: abort.signal,
      during: async () => {
        await vi.advanceTimersByTimeAsync(100);
        abort.abort();
      },
    });
    expect(lines).toContain("commit child did not exit: handles released");
    expect(lines.returnedAt).toBe(600);
  });
});

// Usefulness: a runtime exit during the record ends the live children, and the listener does not
// outlive the record.
test("ends its live children in one exit listener that it removes", async () => {
  const runtime = new EventEmitter();
  const { calls, start } = fakeStart({ commit: { hang: true } });
  await record({
    start,
    runtime,
    during: async () => {
      await vi.advanceTimersByTimeAsync(2500);
      expect(runtime.listenerCount("exit")).toBe(1);
      runtime.emit("exit");
      expect(calls[0].child.kill).toHaveBeenCalled();
      // The event child had exited, so the listener does not signal it.
      expect(calls[1].child.kill).not.toHaveBeenCalled();
    },
  });
  expect(runtime.listenerCount("exit")).toBe(0);
});

// Usefulness: the record is evidence only, so no fault inside it can change the audit stop.
test("never throws when the memory read and the log sink throw", async () => {
  const fail = () => {
    throw new Error("broken");
  };
  const { start } = fakeStart();
  await expect(record({ start, log: fail })).resolves.toHaveLength(0);
  expect(await record({ start, memory: { freemem: fail, totalmem: fail } })).toContain(
    "memory read failed",
  );
});

// Usefulness: without an absolute system root, no program is looked up in the working directory or
// on `PATH`, and each read is named as failed.
test("starts no process without an absolute system root", async () => {
  const { calls, start } = fakeStart();
  const lines = await record({ start, env: { [SYSTEM_STATE_ENV]: "1", SystemRoot: "Windows" } });
  expect(calls).toHaveLength(0);
  expect(failures(lines)).toEqual(both("no system root"));
});

// Behavior: the one real run of the module's entry point, with the default process start and the
// real `powershell.exe` and `wevtutil.exe`, so it needs processes of its own. Each read is a value
// or a named failure, so the case holds on a loaded runner. Its lines go to the run log.
// Usefulness: no fake shows that the two programs, their arguments, and their output fit the parser.
test.skipIf(process.platform !== "win32")(
  "reads the real system state inside the deadline and leaves no child",
  async () => {
    const spawnChild = vi.spyOn(ChildProcess.prototype, "spawn");
    const lines = [];
    const from = performance.now();
    await recordSystemState({
      label: "end-to-end test of the record",
      startedAt: Date.now(),
      env: { [SYSTEM_STATE_ENV]: "1", SystemRoot: process.env.SystemRoot },
      log: (line) => {
        lines.push(line);
        logWarn(line);
      },
    });
    const elapsed = performance.now() - from;
    logWarn(`end-to-end test of the record: returned after ${Math.round(elapsed)} ms`);
    const text = lines.join("\n");
    expect(text).toMatch(
      /system state commit(: free \d+ MB of limit \d+ MB, \d+ processes| read failed: )/,
    );
    expect(text).toMatch(/system state events(: \d+(, cap reached,)? from | read failed: )/);
    expect(elapsed).toBeLessThan(6000);
    expect(spawnChild.mock.contexts).toHaveLength(2);
    for (const child of spawnChild.mock.contexts) {
      expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
    }
  },
);
