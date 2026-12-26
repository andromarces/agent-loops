// The state of the Windows host at a failed audit checkout read (#2419, ADR 0341). It runs only on
// Windows and only when the opt-in AGENT_LOOP_SYSTEM_STATE is set, which the Windows CI test step
// does. It logs physical memory, the commit data of `Win32_OperatingSystem`, and the System log
// entries 26 (Application Popup), 243 (Win32k), and 2004 (Resource-Exhaustion-Detector). A line
// holds numbers, fixed labels, times, exit codes, and error codes only: the log of a CI run is
// public, so no message, path, name, or stderr text is read into a line.
import { freemem, totalmem } from "node:os";
import { win32 } from "node:path";
import { execBounded } from "./exec.mjs";
import { system32File } from "./exec-tree.mjs";
import { logWarn } from "./log.mjs";

export const SYSTEM_STATE_ENV = "AGENT_LOOP_SYSTEM_STATE";

// One bound for the whole record. Each read ends itself early enough for `execBounded` to give up
// on a child that does not exit, and to clear its own timers, before the deadline.
const DEADLINE_MS = 5000;
const SETTLE_MARGIN_MS = 500;
const KILL_GRACE_MS = 400;

// The event window: this long before the failed read started, to this long after it failed.
const EVENTS_BEFORE_MS = 60_000;
const EVENTS_AFTER_MS = 5000;
const EVENTS_LOGGED = 8;
// An entry takes a moment to reach the System log: a query made 0.1 s after a Win32k 243 entry did
// not return it. The event query waits this long, so that it can see an entry of the failed read.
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

const errorCode = (code) => (/^[A-Z][A-Z0-9_]{0,30}$/.test(code) ? code : "unknown");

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

// Ends the hold of an unsettled child on this process. The kill is a request, not a wait.
function release(child) {
  try {
    child.kill?.();
    child.stdout?.destroy?.();
    child.stderr?.destroy?.();
    (child.nodeChildProcess ?? child).unref?.();
  } catch {
    // A child that cannot be released is left to the bounds of `execBounded`.
  }
}

/**
 * Logs the system state of one failed checkout read. Returns within `DEADLINE_MS` or at once on
 * `signal`, never throws, and changes nothing but the log. A canceled run starts no process.
 * `startedAt` is the wall-clock ms of the first Git command of the failed read.
 * @param {{ label: string, startedAt: number, signal?: AbortSignal | null }} options
 */
export async function recordSystemState({
  label,
  startedAt,
  signal = null,
  runner = execBounded,
  platform = process.platform,
  env = process.env,
  now = Date.now,
  memory = { freemem, totalmem },
  log = logWarn,
  eventsWaitMs = EVENTS_WAIT_MS,
}) {
  if (platform !== "win32" || !env[SYSTEM_STATE_ENV]) return;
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

  const { promise: ended, resolve: end } = Promise.withResolvers();
  const timer = setTimeout(() => end("timeout"), DEADLINE_MS);
  const onAbort = () => end("aborted");
  signal?.addEventListener("abort", onAbort, { once: true });

  const read = async (name, command, args, parse, waitedMs = 0) => {
    let lines = null;
    let failure = "unparseable output";
    try {
      const child = runner(command, args, {
        signal,
        timeoutMs: DEADLINE_MS - SETTLE_MARGIN_MS - waitedMs,
        killGraceMs: KILL_GRACE_MS,
        // Neither program starts a child. A tree kill runs `taskkill`, which would hold this
        // process after the record returned.
        killDescendants: false,
        windowsHide: true,
      });
      const result = await Promise.race([child, ended]);
      if (typeof result === "string") {
        release(child);
        failure = result;
      } else if (result.timedOut) failure = "timeout";
      else if (result.isCanceled) failure = "aborted";
      else if (!Number.isInteger(result.exitCode)) {
        failure = `spawn error ${errorCode(result.code)}`;
      } else if (result.exitCode !== 0) failure = `exit ${result.exitCode}`;
      else lines = parse(String(result.stdout ?? ""));
    } catch (err) {
      failure = `spawn error ${errorCode(err?.code)}`;
    }
    for (const line of lines ?? [`${name} read failed: ${failure}`]) write(line);
  };

  const since = new Date(startedAt - EVENTS_BEFORE_MS).toISOString();
  const until = new Date(failedAt + EVENTS_AFTER_MS).toISOString();
  const pairs = EVENTS.map(
    ({ provider, id }) => `(Provider[@Name='${provider}'] and EventID=${id})`,
  ).join(" or ");
  const query = `*[System[(${pairs}) and TimeCreated[@SystemTime>='${since}' and @SystemTime<='${until}']]]`;
  // Never a `PATH` or working-directory lookup: the audit runs in a repository.
  const wevtutil = system32File("wevtutil.exe", env, win32);
  if (wevtutil === undefined) write("events read failed: no system root");
  const readEvents = async () => {
    if (eventsWaitMs > 0) {
      let wait;
      const waited = new Promise((resolve) => (wait = setTimeout(resolve, eventsWaitMs)));
      const cut = await Promise.race([waited, ended]);
      clearTimeout(wait);
      if (cut) return write(`events read failed: ${cut}`);
    }
    await read(
      "events",
      wevtutil,
      // One more than the cap, so that a cut list is known.
      ["qe", "System", `/q:${query}`, `/c:${EVENTS_LOGGED + 1}`, "/rd:true", "/f:xml"],
      (stdout) => eventLines(stdout, `from ${since} to ${until}`),
      eventsWaitMs,
    );
  };
  try {
    await Promise.all([
      read(
        "commit",
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", COMMIT_COMMAND],
        commitLines,
      ),
      wevtutil && readEvents(),
    ]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}
