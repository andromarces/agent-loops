// Temporary probe hook for issue #2419. It is loaded with NODE_OPTIONS=--import and is removed
// by the probe revert. It records kills, taskkill output, and Git child lifetimes. It changes no
// result: every wrapper calls the original function and passes its result through.
import { appendFileSync, mkdirSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import childProcess from "node:child_process";

const dir = process.env.AUDIT_PROBE_LOG_DIR;
if (dir) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${process.pid}-${Date.now()}.log`);
  process.env.AUDIT_PROBE_LOG = file;
  const record = (entry) => {
    try {
      appendFileSync(
        file,
        `${JSON.stringify({ at: new Date().toISOString(), pid: process.pid, ppid: process.ppid, ...entry })}\n`,
      );
    } catch {
      // A probe write never changes a result.
    }
  };
  const testFile = () => {
    const stack = new Error().stack ?? "";
    const match = /([^()\s]*tests[\\/][^:()\s]+\.(?:mjs|cjs|js|ts|tsx|jsx))(?::\d+:\d+)?/.exec(
      stack,
    );
    return match === null ? null : match[1].replaceAll("\\", "/");
  };
  const lower = (text) => String(text).toLowerCase();
  const isTaskkill = (command) => /(^|[\\/])taskkill(\.exe)?$/.test(lower(command));
  const isGit = (command) => /(^|[\\/])git(\.exe)?$/.test(lower(command));
  const exited = new Set();
  const gitStarts = new Map();
  const counts = new Map();
  const flushed = new Map();
  const flush = () => {
    const delta = {};
    for (const [command, count] of counts) {
      const before = flushed.get(command) ?? 0;
      if (count > before) delta[command] = count - before;
    }
    if (Object.keys(delta).length > 0) record({ type: "git-call-counts", counts: delta });
    for (const [command, count] of counts) flushed.set(command, count);
  };
  const timer = setInterval(flush, 30_000);
  timer.unref();
  process.on("exit", flush);

  const noteGitStart = (args, child, source) => {
    if (!Number.isInteger(child?.pid)) return;
    child.once("close", () => exited.add(child.pid));
    const childArgs = Array.isArray(args[1]) ? args[1] : [];
    if (!isGit(args[0])) return;
    const key = `git ${childArgs[0] ?? ""}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
    const bytes = { stdout: 0, stderr: 0 };
    for (const [name, stream] of [
      ["stdout", child.stdout],
      ["stderr", child.stderr],
    ]) {
      if (!stream) continue;
      const originalPush = stream.push;
      stream.push = function (chunk, ...rest) {
        if (chunk) bytes[name] += Buffer.byteLength(chunk);
        return originalPush.call(this, chunk, ...rest);
      };
    }
    gitStarts.set(child, {
      gitPid: child.pid,
      args: childArgs,
      ppid: process.pid,
      startedAt: Date.now(),
      source,
    });
    child.once("close", (code, signal) => {
      const start = gitStarts.get(child);
      if (start === undefined) return;
      gitStarts.delete(child);
      if (code === 0 && signal === null) return;
      record({
        type: "git-child",
        ...start,
        endedAt: Date.now(),
        exitCode: code,
        signal,
        durationMs: Date.now() - start.startedAt,
        stdoutBytes: bytes.stdout,
        stderrBytes: bytes.stderr,
      });
    });
  };

  const originalSpawn = childProcess.spawn;
  childProcess.spawn = function (...args) {
    const child = originalSpawn.apply(this, args);
    noteGitStart(args, child, "spawn");
    return child;
  };

  const originalSpawnSync = childProcess.spawnSync;
  childProcess.spawnSync = function (command, args = [], options = {}) {
    const taskkill = isTaskkill(command);
    let options2 = options;
    if (taskkill && options?.stdio === "ignore") {
      options2 = { ...options, stdio: ["ignore", "pipe", "pipe"] };
    }
    const startedAt = Date.now();
    const result = originalSpawnSync.call(this, command, args, options2);
    if (taskkill) {
      record({
        type: "taskkill",
        args,
        source: "spawnSync",
        startedAt,
        endedAt: Date.now(),
        status: result.status,
        signal: result.signal,
        stdoutBytes: Buffer.byteLength(String(result.stdout ?? "")),
        stderrBytes: Buffer.byteLength(String(result.stderr ?? "")),
        stdout: String(result.stdout ?? ""),
        stderr: String(result.stderr ?? ""),
        targetPid: Number(args[args.indexOf("/pid") + 1]) || null,
        targetSeenExited: exited.has(Number(args[args.indexOf("/pid") + 1])),
        callerTestFile: testFile(),
      });
    }
    if (isGit(command)) {
      const key = `git ${args[0] ?? ""}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
      if (result.status !== 0 || result.signal !== null) {
        record({
          type: "git-child",
          gitPid: null,
          args,
          ppid: process.pid,
          startedAt,
          endedAt: Date.now(),
          exitCode: result.status,
          signal: result.signal,
          durationMs: Date.now() - startedAt,
          stdoutBytes: Buffer.byteLength(String(result.stdout ?? "")),
          stderrBytes: Buffer.byteLength(String(result.stderr ?? "")),
          source: "spawnSync",
        });
      }
    }
    return result;
  };

  const originalExecFile = childProcess.execFile;
  childProcess.execFile = function (command, ...rest) {
    const callbackIndex = rest.findIndex((item) => typeof item === "function");
    const args = Array.isArray(rest[0]) ? rest[0] : [];
    if (!isTaskkill(command) || callbackIndex === -1)
      return originalExecFile.call(this, command, ...rest);
    const callback = rest[callbackIndex];
    const startedAt = Date.now();
    const wrapped = (error, stdout, stderr) => {
      record({
        type: "taskkill",
        args,
        source: "execFile",
        startedAt,
        endedAt: Date.now(),
        exitCode: error?.code ?? 0,
        stdoutBytes: Buffer.byteLength(String(stdout ?? "")),
        stderrBytes: Buffer.byteLength(String(stderr ?? "")),
        stdout: String(stdout ?? ""),
        stderr: String(stderr ?? ""),
        targetPid: Number(args[args.indexOf("/pid") + 1]) || null,
        targetSeenExited: exited.has(Number(args[args.indexOf("/pid") + 1])),
        callerTestFile: testFile(),
      });
      return callback(error, stdout, stderr);
    };
    rest[callbackIndex] = wrapped;
    return originalExecFile.call(this, command, ...rest);
  };

  const originalKill = childProcess.ChildProcess.prototype.kill;
  childProcess.ChildProcess.prototype.kill = function (signal = "SIGTERM") {
    if (signal !== 0) {
      record({
        type: "kill",
        source: "ChildProcess.kill",
        targetPid: this.pid ?? null,
        signal: String(signal),
        targetSeenExited: this.exitCode !== null || this.signalCode !== null,
        callerTestFile: testFile(),
      });
    }
    return originalKill.call(this, signal);
  };

  const originalProcessKill = process.kill;
  process.kill = function (pid, signal = "SIGTERM") {
    if (signal !== 0) {
      record({
        type: "kill",
        source: "process.kill",
        targetPid: pid,
        signal: String(signal),
        targetSeenExited: exited.has(pid) ? true : null,
        callerTestFile: testFile(),
      });
    }
    return originalProcessKill.call(this, pid, signal);
  };

  syncBuiltinESMExports();
}
