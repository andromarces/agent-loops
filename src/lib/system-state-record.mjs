// The state of the Windows host at a failed audit checkout read (#2419, ADR 0341). It runs only on
// Windows and only when the opt-in AGENT_LOOP_SYSTEM_STATE is set, which the Windows CI test step
// does. It logs physical memory, the commit data of `Win32_OperatingSystem`, and the System log
// entries 26 (Application Popup), 243 (Win32k), and 2004 (Resource-Exhaustion-Detector). A line
// holds numbers, fixed labels, times, exit codes, and error codes only: the log of a CI run is
// public, so no message, path, name, or error output is read into a line.
import { spawn } from "node:child_process";
import { constants, freemem, totalmem } from "node:os";
import { win32 } from "node:path";
import { system32File } from "./exec-tree.mjs";
import { logWarn } from "./log.mjs";

export const SYSTEM_STATE_ENV = "AGENT_LOOP_SYSTEM_STATE";

// One deadline for the whole record, from its entry, on the monotonic clock. A child that still runs
// `EXIT_WAIT_MS` before the deadline is killed, and its end is awaited for the rest of the time, or
// for `EXIT_WAIT_MS` at most after a cancel.
const DEADLINE_MS = 5000;
const EXIT_WAIT_MS = 500;
const MAX_OUTPUT_BYTES = 262_144;

// The event window: this long before the failed read started, to this long after it failed.
const EVENTS_BEFORE_MS = 60_000;
const EVENTS_AFTER_MS = 5000;
const EVENTS_LOGGED = 8;
// The event query waits this long. This rests on one observed Win32k 243 entry: earlier queries did
// not list it, and a query that started 1,131 ms after its time returned it at 1,155 ms. It is no
// bound of the log service, so an entry that Windows writes later can be missing.
const EVENTS_WAIT_MS = 2000;

const EVENTS = [
  { provider: "Application Popup", id: 26, label: "application-popup" },
  { provider: "Win32k", id: 243, label: "win32k" },
  {
    provider: "Microsoft-Windows-Resource-Exhaustion-Detector",
    id: 2004,
    label: "resource-exhaustion-detector",
  },
];

const COMMIT_COMMAND =
  "$o = Get-CimInstance Win32_OperatingSystem -ErrorAction Stop; " +
  '"$($o.FreeVirtualMemory) $($o.TotalVirtualMemorySize) $($o.NumberOfProcesses)"';

const KNOWN_CODES = new Set([...Object.keys(constants.errno), "UNKNOWN"]);

/** The code of a spawn error when Node knows it, else `unknown`. It never throws. */
function errorCode(error) {
  try {
    const { code } = error;
    return KNOWN_CODES.has(code) ? code : "unknown";
  } catch {
    return "unknown";
  }
}

// A request, not a wait: the `close` event of the child follows its exit and the end of its output.
function kill(child) {
  try {
    child.kill();
  } catch {
    // The deadline releases a child that cannot be signaled.
  }
}

/** The commit line of the CIM output, in MB from KB, or null when the output does not parse. */
function commitLines(stdout) {
  const match = /^(\d{1,15}) (\d{1,15}) (\d{1,10})$/.exec(stdout.trim());
  if (!match) return null;
  const [free, limit] = [match[1], match[2]].map((kb) => Math.round(Number(kb) / 1024));
  return [`commit: free ${free} MB of limit ${limit} MB, ${match[3]} processes`];
}

/**
 * The event lines of `wevtutil /f:xml` output, or null when a part of the output is not a whole
 * event of the three. Only the provider, the id, and the time of an event are read.
 */
function eventLines(stdout, window) {
  const found = [];
  const rest = stdout.replace(/<Event[ >][\s\S]*?<\/Event>/g, (xml) => {
    const provider = /<Provider Name=(['"])(.*?)\1/.exec(xml)?.[2];
    const id = Number(/<EventID[^>]*>(\d+)<\/EventID>/.exec(xml)?.[1]);
    const time = Date.parse(/<TimeCreated SystemTime=(['"])(.*?)\1/.exec(xml)?.[2]);
    const event = EVENTS.find((entry) => entry.provider === provider && entry.id === id);
    if (!event || Number.isNaN(time)) return "?";
    found.push(`event: ${event.label} id ${id} at ${new Date(time).toISOString()}`);
    return "";
  });
  if (rest.trim() !== "") return null;
  const count = found.length > EVENTS_LOGGED ? `${EVENTS_LOGGED}, cap reached,` : `${found.length}`;
  return [`events: ${count} ${window}`, ...found.slice(0, EVENTS_LOGGED)];
}

/**
 * Logs the system state of one failed checkout read. Returns within `DEADLINE_MS`, and never
 * throws for a `startedAt` that is a date. It changes nothing but the log, and it starts only direct
 * children, which it ends through their handles: before the deadline, on `signal`, or when
 * `runtime` exits. A canceled run starts no process. `startedAt` is the wall-clock ms of the first
 * Git command of the failed read.
 * @param {{ label: string, startedAt: number, signal?: AbortSignal | null }} options
 */
export async function recordSystemState({
  label,
  startedAt,
  signal = null,
  start = spawn,
  platform = process.platform,
  env = process.env,
  now = Date.now,
  memory = { freemem, totalmem },
  log = logWarn,
  runtime = process,
}) {
  if (platform !== "win32" || !env[SYSTEM_STATE_ENV]) return;
  const deadline = performance.now() + DEADLINE_MS;
  const write = (text) => {
    try {
      log(`${label}: system state ${text}`);
    } catch {
      // A failed sink loses the line and nothing else.
    }
  };
  const failedAt = now();
  try {
    const mb = (bytes) => Math.round(bytes / 2 ** 20);
    write(`memory: free ${mb(memory.freemem())} MB of ${mb(memory.totalmem())} MB`);
  } catch {
    write("memory read failed");
  }
  if (signal?.aborted) return;

  // Built before any timer or listener, so that a fault here leaves none behind.
  const since = new Date(startedAt - EVENTS_BEFORE_MS).toISOString();
  const until = new Date(failedAt + EVENTS_AFTER_MS).toISOString();
  const pairs = EVENTS.map(
    ({ provider, id }) => `(Provider[@Name='${provider}'] and EventID=${id})`,
  ).join(" or ");
  const query = `*[System[(${pairs}) and TimeCreated[@SystemTime>='${since}' and @SystemTime<='${until}']]]`;

  const live = new Set();
  const killLive = () => live.forEach(kill);
  // `stopped` names why the reads end. `gaveUp` settles when the wait for the killed children ends.
  let stopped = null;
  let exitTimer;
  const { promise: stop, resolve: onStop } = Promise.withResolvers();
  const { promise: gaveUp, resolve: giveUp } = Promise.withResolvers();
  const end = (reason) => {
    if (stopped) return;
    stopped = reason;
    killLive();
    onStop();
    exitTimer = setTimeout(
      giveUp,
      Math.max(0, Math.min(EXIT_WAIT_MS, deadline - performance.now())),
    );
  };
  const killTimer = setTimeout(
    end,
    Math.max(0, deadline - EXIT_WAIT_MS - performance.now()),
    "timeout",
  );
  const onAbort = () => end("aborted");
  signal?.addEventListener("abort", onAbort, { once: true });
  runtime.on("exit", killLive);

  const read = async (name, file, args, parse) => {
    const failed = (failure) => write(`${name} read failed: ${failure}`);
    // Never a `PATH` or working-directory lookup: the audit runs in a repository.
    if (file === undefined) return failed("no system root");
    // The remaining time counts, not the timer: a blocked event loop delays both timers.
    if (stopped || performance.now() >= deadline - EXIT_WAIT_MS)
      return failed(`${stopped ?? "timeout"} before start`);
    let child;
    try {
      child = start(file, args, { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    } catch (error) {
      return failed(`spawn error ${errorCode(error)}`);
    }
    live.add(child);
    const { promise: closed, resolve } = Promise.withResolvers();
    const chunks = [];
    let size = 0;
    let complete = false;
    let broken;
    child.on("error", (error) => {
      // A child with no pid never started. A later error of a started child is not a spawn error.
      if (child.pid !== undefined) return;
      broken = `spawn error ${errorCode(error)}`;
      resolve({});
    });
    child.on("close", (code, ended) => resolve({ code, ended }));
    child.stdout?.on("data", (chunk) => {
      size += chunk.length;
      if (size <= MAX_OUTPUT_BYTES) return chunks.push(chunk);
      broken ??= "output over limit";
      kill(child);
    });
    child.stdout?.on("error", () => (broken ??= "output error"));
    child.stdout?.on("end", () => (complete = true));

    const result = await Promise.race([closed, gaveUp]);
    if (result) live.delete(child);
    else {
      child.stdout?.destroy();
      child.unref();
      // An exited child can leave only its output pipe open.
      const exited = child.exitCode !== null || child.signalCode !== null;
      const held = exited
        ? "output stayed open after the exit: pipe released"
        : "child did not exit: handles released";
      write(`${name} ${held}`);
    }
    const failure =
      broken ??
      stopped ??
      (result.ended ? "signal end" : null) ??
      (result.code !== 0 ? `exit ${result.code}` : null) ??
      (complete ? null : "output error");
    if (failure) return failed(failure);
    const lines = parse(Buffer.concat(chunks).toString());
    for (const line of lines ?? [`${name} read failed: unparseable output`]) write(line);
  };

  const readEvents = async () => {
    let wait;
    await Promise.race([new Promise((done) => (wait = setTimeout(done, EVENTS_WAIT_MS))), stop]);
    clearTimeout(wait);
    await read(
      "events",
      system32File("wevtutil.exe", env, win32),
      // One more than the cap, so that a cut list is known.
      ["qe", "System", `/q:${query}`, `/c:${EVENTS_LOGGED + 1}`, "/rd:true", "/f:xml"],
      (stdout) => eventLines(stdout, `from ${since} to ${until}`),
    );
  };
  // `allSettled`: a fault in one read neither rejects the record nor ends the wait for the other.
  await Promise.allSettled([
    read(
      "commit",
      system32File("WindowsPowerShell\\v1.0\\powershell.exe", env, win32),
      ["-NoProfile", "-NonInteractive", "-Command", COMMIT_COMMAND],
      commitLines,
    ),
    readEvents(),
  ]);
  clearTimeout(killTimer);
  clearTimeout(exitTimer);
  signal?.removeEventListener("abort", onAbort);
  runtime.removeListener("exit", killLive);
}
