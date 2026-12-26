import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import { recordSystemState, SYSTEM_STATE_ENV } from "../../src/lib/system-state-record.mjs";

const ENV = { [SYSTEM_STATE_ENV]: "1", SystemRoot: "C:\\Windows" };
const MEMORY = { freemem: () => 2048 * 2 ** 20, totalmem: () => 16384 * 2 ** 20 };
const FAILED_AT = Date.parse("2026-01-01T12:00:00.000Z");
const OK = (stdout = "") => ({ exitCode: 0, stdout, stderr: "" });
// FreeVirtualMemory and TotalVirtualMemorySize in KB, then NumberOfProcesses.
const COMMIT = OK("2097152 20971520 150\r\n");

const xmlEvent = (provider, id, time, extra = "") =>
  `<Event xmlns='http://schemas.microsoft.com/win/2004/08/events/event'><System><Provider Name='${provider}'/>` +
  `<EventID Qualifiers='49152'>${id}</EventID><TimeCreated SystemTime='${time}'/><Computer>SECRET-HOST</Computer></System>${extra}</Event>`;

const isCommit = (command) => command.startsWith("powershell");

/** A runner that answers each read by command, and the calls it got. */
function fakeRunner({ commit = () => COMMIT, events = () => OK() } = {}) {
  const calls = [];
  const runner = (command, args, options) => {
    calls.push({ command, args, options });
    return isCommit(command) ? commit() : events();
  };
  return { calls, runner };
}

async function record(options = {}) {
  const lines = [];
  await recordSystemState({
    label: "audit 1",
    startedAt: FAILED_AT - 100,
    platform: "win32",
    env: ENV,
    now: () => FAILED_AT,
    memory: MEMORY,
    log: (line) => lines.push(line),
    eventsWaitMs: 0,
    ...options,
  });
  return lines;
}

afterEach(() => {
  vi.useRealTimers();
});

// Usefulness: a run without the opt-in, or off Windows, starts no process and logs nothing.
test.each([
  ["the variable is unset", { env: { SystemRoot: "C:\\Windows" } }],
  ["the variable is empty", { env: { ...ENV, [SYSTEM_STATE_ENV]: "" } }],
  ["the platform is Linux", { platform: "linux" }],
  ["the platform is macOS", { platform: "darwin" }],
])("nothing starts when %s", async (_name, options) => {
  const { calls, runner } = fakeRunner();
  expect(await record({ runner, ...options })).toEqual([]);
  expect(calls).toHaveLength(0);
});

// Usefulness: the values a reader needs, with memory logged before any process starts.
test("logs memory before any process, then the commit data and the events", async () => {
  const order = [];
  const events = OK(
    xmlEvent("Win32k", 243, "2026-01-01T11:59:59.5000000Z") +
      "\r\n" +
      xmlEvent("Application Popup", 26, "2026-01-01T11:59:30.0000000Z"),
  );
  const { runner } = fakeRunner({ events: () => events });
  await record({
    runner: (...args) => {
      order.push("start");
      return runner(...args);
    },
    log: (line) => order.push(line),
  });
  expect(order).toEqual([
    "audit 1: system state memory: free 2048 MB of 16384 MB",
    "start",
    "start",
    "audit 1: system state commit: free 2048 MB of limit 20480 MB, 150 processes",
    "audit 1: system state events: 2 from 2026-01-01T11:58:59.900Z to 2026-01-01T12:00:05.000Z",
    "audit 1: system state event: win32k id 243 at 2026-01-01T11:59:59.500Z",
    "audit 1: system state event: application-popup id 26 at 2026-01-01T11:59:30.000Z",
  ]);
});

// Usefulness: the query reads only the three provider and id pairs, inside the stated window.
test("limits the event query to the three events, the window, and the cap", async () => {
  const { calls, runner } = fakeRunner();
  await record({ runner });
  const events = calls.find((call) => !isCommit(call.command));
  expect(events.command).toBe("C:\\Windows\\System32\\wevtutil.exe");
  const query = events.args.find((arg) => arg.startsWith("/q:"));
  for (const [provider, id] of [
    ["Application Popup", 26],
    ["Win32k", 243],
    ["Microsoft-Windows-Resource-Exhaustion-Detector", 2004],
  ]) {
    expect(query).toContain(`(Provider[@Name='${provider}'] and EventID=${id})`);
  }
  expect(query).toContain("@SystemTime>='2026-01-01T11:58:59.900Z'");
  expect(query).toContain("@SystemTime<='2026-01-01T12:00:05.000Z'");
  expect(events.args).toContain("/c:9");
});

// Usefulness: a failed read names its result, which is itself a signal, and is never a value.
test.each([
  ["an exit code", () => ({ exitCode: 1, stdout: "", stderr: "x" }), "exit 1"],
  ["a timeout", () => ({ timedOut: true, stdout: "" }), "timeout"],
  ["a spawn error", () => ({ code: "ENOENT", stdout: "" }), "spawn error ENOENT"],
  [
    "a throwing runner",
    () => {
      throw Object.assign(new Error("C:\\Users\\name"), { code: "EPERM" });
    },
    "spawn error EPERM",
  ],
  ["a rejected read", () => Promise.reject(new Error("C:\\Users\\name")), "spawn error unknown"],
  ["output that does not parse", () => OK("<Event>cut"), "unparseable output"],
])("names %s for each spawned read", async (_name, result, expected) => {
  const { runner } = fakeRunner({ commit: result, events: result });
  const lines = await record({ runner });
  expect(lines.slice(1).sort()).toEqual([
    `audit 1: system state commit read failed: ${expected}`,
    `audit 1: system state events read failed: ${expected}`,
  ]);
});

// Usefulness: partial PowerShell output must not read as zero free commit.
test("treats a commit read with a missing field as failed", async () => {
  const { runner } = fakeRunner({ commit: () => OK(" 20971520 150") });
  expect(await record({ runner })).toContain(
    "audit 1: system state commit read failed: unparseable output",
  );
});

// Usefulness: an empty event result is a successful read, unlike a failed one.
test("logs an empty event result as read with no entry", async () => {
  const { runner } = fakeRunner();
  expect(await record({ runner })).toContain(
    "audit 1: system state events: 0 from 2026-01-01T11:58:59.900Z to 2026-01-01T12:00:05.000Z",
  );
});

// Usefulness: a flood of events is bounded, and the record says that entries were cut.
test("logs at most eight events and says that the cap was reached", async () => {
  const events = OK(
    Array.from({ length: 9 }, (_, i) =>
      xmlEvent("Win32k", 243, `2026-01-01T11:59:5${i}.000Z`),
    ).join(""),
  );
  const { runner } = fakeRunner({ events: () => events });
  const lines = await record({ runner });
  expect(lines.filter((line) => line.includes("system state event: "))).toHaveLength(8);
  expect(lines).toContain(
    "audit 1: system state events: 8, cap reached, from 2026-01-01T11:58:59.900Z to 2026-01-01T12:00:05.000Z",
  );
});

// Usefulness: a CI log is public, so no message, path, computer name, or stderr reaches a line.
test("logs no message, path, computer name, or stderr text", async () => {
  const events = OK(
    xmlEvent(
      "Application Popup",
      26,
      "2026-01-01T11:59:59.000Z",
      "<EventData><Data>C:\\Users\\secret\\git.exe failed</Data></EventData>" +
        "<RenderingInfo><Message>SECRET-MESSAGE</Message></RenderingInfo>",
    ),
  );
  const failed = { exitCode: 1, stdout: "C:\\Users\\secret", stderr: "SECRET-STDERR" };
  const { runner } = fakeRunner({ commit: () => failed, events: () => events });
  const lines = await record({ runner });
  expect(lines.join("\n")).not.toMatch(/secret|Users|git\.exe/i);
  expect(lines.every((line) => line.length < 300)).toBe(true);
});

// Usefulness: a tree kill starts `taskkill`, which holds the process after the record returns.
test("asks each read to end only its own process when its bound passes", async () => {
  const { calls, runner } = fakeRunner();
  await record({ runner });
  expect(calls.map((call) => call.options.killDescendants)).toEqual([false, false]);
});

// Usefulness: a query made at once can miss an entry that the failed read caused.
test("queries the event log 2 s after the commit read starts, inside the deadline", async () => {
  vi.useFakeTimers();
  const { calls, runner } = fakeRunner();
  const done = record({ runner, eventsWaitMs: undefined });
  await vi.advanceTimersByTimeAsync(1999);
  expect(calls.map((call) => isCommit(call.command))).toEqual([true]);
  await vi.advanceTimersByTimeAsync(1);
  await done;
  expect(calls.map((call) => isCommit(call.command))).toEqual([true, false]);
  expect(calls[1].options.timeoutMs).toBeLessThanOrEqual(2500);
  expect(vi.getTimerCount()).toBe(0);
});

// Usefulness: a cancel during the wait starts no event query and leaves no timer.
test("starts no event query when the audit is canceled during the wait", async () => {
  vi.useFakeTimers();
  const { calls, runner } = fakeRunner();
  const controller = new AbortController();
  const done = record({ runner, signal: controller.signal, eventsWaitMs: undefined });
  await vi.advanceTimersByTimeAsync(500);
  controller.abort();
  expect(await done).toContain("audit 1: system state events read failed: aborted");
  expect(calls).toHaveLength(1);
  expect(vi.getTimerCount()).toBe(0);
});

// Usefulness: a child that never settles cannot hold the audit or hide the other value.
test("returns at the deadline with no pending timer and keeps the other value", async () => {
  vi.useFakeTimers();
  const child = Object.assign(new Promise(() => {}), { kill: vi.fn(), unref: vi.fn() });
  const { calls, runner } = fakeRunner({ events: () => child });
  const lines = [];
  let done = false;
  const pending = record({ runner, log: (line) => lines.push(line) }).then(() => (done = true));
  await vi.advanceTimersByTimeAsync(4999);
  expect(calls).toHaveLength(2);
  expect(lines.some((line) => line.includes("system state commit: free"))).toBe(true);
  expect(done).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  await pending;
  expect(lines).toContain("audit 1: system state events read failed: timeout");
  expect(child.kill).toHaveBeenCalled();
  expect(child.unref).toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
  // Each read gets a shorter bound, so the runner settles before the deadline.
  expect(calls.every((call) => call.options.timeoutMs < 5000)).toBe(true);
});

describe("the audit abort signal", () => {
  // Usefulness: a cancel ends the record at once instead of after the deadline.
  test("ends a running record early", async () => {
    vi.useFakeTimers();
    const abort = new AbortController();
    const never = () => Object.assign(new Promise(() => {}), { kill: vi.fn() });
    const { calls, runner } = fakeRunner({ commit: never, events: never });
    const pending = record({ runner, signal: abort.signal });
    await vi.advanceTimersByTimeAsync(10);
    abort.abort();
    const lines = await pending;
    expect(lines.slice(1).sort()).toEqual([
      "audit 1: system state commit read failed: aborted",
      "audit 1: system state events read failed: aborted",
    ]);
    expect(calls.every((call) => call.options.signal === abort.signal)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  // Usefulness: an already canceled audit starts no process.
  test("starts no process after a cancel", async () => {
    const abort = new AbortController();
    abort.abort();
    const { calls, runner } = fakeRunner();
    expect(await record({ runner, signal: abort.signal })).toHaveLength(1);
    expect(calls).toHaveLength(0);
  });
});

// Usefulness: the record is evidence only, so no fault inside it can change the audit stop.
test("never throws when the memory read and the log sink throw", async () => {
  const fail = () => {
    throw new Error("broken");
  };
  const { runner } = fakeRunner();
  await expect(record({ runner, log: fail })).resolves.toEqual([]);
  await expect(record({ runner, memory: { freemem: fail, totalmem: fail } })).resolves.toContain(
    "audit 1: system state commit: free 2048 MB of limit 20480 MB, 150 processes",
  );
});

// Usefulness: without an absolute system root, no `wevtutil` is looked up in the working directory
// or on `PATH`, and the read is named as failed.
test("starts no event read without an absolute system root", async () => {
  const { calls, runner } = fakeRunner();
  const lines = await record({ runner, env: { [SYSTEM_STATE_ENV]: "1", SystemRoot: "Windows" } });
  expect(calls.map((call) => call.command)).toEqual(["powershell.exe"]);
  expect(lines).toContain("audit 1: system state events read failed: no system root");
});
