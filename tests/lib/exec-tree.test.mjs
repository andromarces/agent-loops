import { spawn } from "node:child_process";
import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execa } from "execa";
import { expect, test, vi } from "vite-plus/test";
import {
  endDescendantTrees,
  endSubprocessTree,
  killLiveTrees,
  killTreeOnExit,
  processTableRows,
  recordDescendants,
} from "../../src/lib/exec-tree.mjs";
import { PROCESS_END_LOG_ENV, readProcessEnds } from "../../src/lib/process-end-log.mjs";
import { removePath } from "../fs-helpers.mjs";
import { processExists } from "../process-helpers.mjs";

const EXEC_TREE_URL = new URL("../../src/lib/exec-tree.mjs", import.meta.url).href;
const LOG_URL = new URL("../../src/lib/log.mjs", import.meta.url).href;
const EXECA_URL = import.meta.resolve("execa");
const IS_WINDOWS = process.platform === "win32";
const MISSING_ROOT = "Z:/exec-tree-missing-root";

const waitUntil = (predicate, timeout) =>
  vi.waitFor(async () => expect(await predicate()).toBe(true), { timeout, interval: 100 });

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function endProcess(pid) {
  if (Number.isInteger(pid) && pid > 0 && processExists(pid)) process.kill(pid, "SIGKILL");
}

/**
 * Ends every process that a failed run can have left: the pids in `known`, then the pids that the
 * `files` hold now. A second round reads the files again, so a process that recorded its pid while
 * the first round ran is ended too, and a failure before a pid file exists leaves no reader behind.
 */
async function endRecorded(known, files) {
  for (let round = 0; round < 2; round += 1) {
    const recorded = await Promise.all(files.map(readPid));
    [...known, ...recorded].forEach(endProcess);
    await sleep(300);
  }
}

async function readPid(file) {
  const pid = Number(await readFile(file, "utf8").catch(() => ""));
  return Number.isInteger(pid) && pid > 0 ? pid : undefined;
}

/**
 * Starts `script` as a Node process with `Win32_Process.Create`, so it runs outside the process
 * tree of the test runner, and returns its pid. In a probe on Windows 11, a parent that the runner
 * spawned lost its nested run the moment it exited, with or without the fix, so that parent cannot
 * show the defect of issue #612. A parent that a user shell starts shows it. The created process
 * gets the system environment, so the test relies on no `PATH` entry: every executable is an
 * absolute path. For the same reason it does not inherit the opt-in `AGENT_LOOP_KILL_LOG`, so a
 * kill of its runtime is not recorded (ADR 0301).
 */
async function startOutsideRunner(script) {
  const powershell = join(
    process.env.SystemRoot,
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  const commandLine = `"${process.execPath}" "${script}"`;
  const created = await execa(powershell, [
    "-NoProfile",
    "-Command",
    `(Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine='${commandLine}'}).ProcessId`,
  ]);
  return Number(created.stdout.trim());
}

// Usefulness: acceptance (#612) — a parent that exits through `process.exit` while a nested run is
// live leaves no process of that run. Windows `taskkill /T` cannot find the descendants of a
// process that already exited, and execa cleanup starts it without waiting, so only a kill that
// finishes inside the exit handler covers this row. Not redundant: the timeout row is covered by
// setup-tmpdir.test.mjs, and no other test exits the parent early.
test.skipIf(!IS_WINDOWS)(
  "a parent that exits with a nested run live leaves no process of that run",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "exec-tree-"));
    const pidFile = join(dir, "nested.pid");
    const childPidFile = join(dir, "child.pid");
    const shellPidFile = join(dir, "shell.pid");
    const failedFile = join(dir, "failed.txt");
    let parentPid;
    try {
      // The shell starts the child, and the child starts a grandchild that records its pid. The
      // chain is as deep as the nested `pnpm exec vp` run of issue #612, and a plain child with no
      // shell does not show the defect. Both processes end on their own after 60 s if a failure
      // leaves them.
      await writeFile(
        join(dir, "hang.cjs"),
        [
          'require("node:fs").writeFileSync(process.argv[2], String(process.pid));',
          "setTimeout(() => {}, 60000);",
        ].join("\n"),
      );
      await writeFile(
        join(dir, "child.cjs"),
        [
          'const { spawn } = require("node:child_process");',
          'require("node:fs").writeFileSync(process.argv[4], String(process.pid));',
          'spawn(process.execPath, [process.argv[2], process.argv[3]], { stdio: "ignore" });',
          "setTimeout(() => {}, 60000);",
        ].join("\n"),
      );
      const command = [
        process.execPath,
        join(dir, "child.cjs"),
        join(dir, "hang.cjs"),
        pidFile,
        childPidFile,
      ]
        .map((part) => `"${part}"`)
        .join(" ");
      await writeFile(
        join(dir, "parent.mjs"),
        [
          `import { execa } from ${JSON.stringify(EXECA_URL)};`,
          `import { killTreeOnExit } from ${JSON.stringify(EXEC_TREE_URL)};`,
          'import { existsSync, writeFileSync } from "node:fs";',
          `const run = killTreeOnExit(execa(${JSON.stringify(command)}, { shell: true, cwd: ${JSON.stringify(dir)}, reject: false, cleanup: true, killDescendants: true }));`,
          // The pid of the shell, which is the root that the exit handler kills.
          `writeFileSync(${JSON.stringify(shellPidFile)}, String(run.pid));`,
          // The nested run ended before it recorded a pid: report why, so a CI failure names the cause.
          `run.then((r) => { if (!existsSync(${JSON.stringify(pidFile)})) { writeFileSync(${JSON.stringify(failedFile)}, String(r.shortMessage ?? r.message ?? r.exitCode)); process.exit(3); } });`,
          `setInterval(() => { if (existsSync(${JSON.stringify(pidFile)})) process.exit(0); }, 50);`,
          "setTimeout(() => process.exit(2), 20000);",
        ].join("\n"),
      );

      parentPid = await startOutsideRunner(join(dir, "parent.mjs"));
      await waitUntil(() => !processExists(parentPid), 30000);
      expect(await readFile(failedFile, "utf8").catch(() => "")).toBe("");

      const tree = await Promise.all([shellPidFile, childPidFile, pidFile].map(readPid));
      expect(tree.every((pid) => typeof pid === "number")).toBe(true);
      await waitUntil(() => tree.every((pid) => !processExists(pid)), 8000);
    } finally {
      await endRecorded([parentPid], [shellPidFile, childPidFile, pidFile]);
      await removePath(dir);
    }
  },
  60000,
);

/**
 * Runs a parent that registers one run with `killTreeOnExit` while `SystemRoot` names a directory
 * that holds no `taskkill.exe`, so every kill attempt fails and logs. Returns the exit code, the
 * stderr, and the pid of the child that the parent started, if any.
 */
async function runFailingKillParent(mode) {
  const dir = await mkdtemp(join(tmpdir(), "exec-tree-"));
  try {
    // Set after the child starts: a Node child without a valid `SystemRoot` aborts at startup.
    const breakRoot = [
      `process.env.SystemRoot = ${JSON.stringify(MISSING_ROOT)};`,
      `process.env.windir = ${JSON.stringify(MISSING_ROOT)};`,
    ];
    const body = {
      live: [
        'const run = execa(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { cleanup: false, killDescendants: true, reject: false });',
        ...breakRoot,
        "killTreeOnExit(run);",
        "console.log(run.pid);",
        "setTimeout(() => process.exit(0), 1000);",
      ],
      exited: [
        'const run = execa(process.execPath, ["-e", ""], { cleanup: false, killDescendants: true, reject: false });',
        "await run;",
        ...breakRoot,
        "killTreeOnExit(run);",
        "console.log(run.pid);",
        "process.exit(0);",
      ],
      pid0: [
        ...breakRoot,
        'killTreeOnExit(Object.assign(Promise.resolve({}), { pid: 0, exitCode: null, signalCode: null, kill() { throw new Error("kill called"); } }));',
        "process.exit(0);",
      ],
    }[mode];
    const script = join(dir, "parent.mjs");
    await writeFile(
      script,
      [
        `import { execa } from ${JSON.stringify(EXECA_URL)};`,
        `import { killTreeOnExit } from ${JSON.stringify(EXEC_TREE_URL)};`,
        ...body,
      ].join("\n"),
    );
    const result = await execa(process.execPath, [script], { reject: false });
    return { exitCode: result.exitCode, stderr: result.stderr, childPid: Number(result.stdout) };
  } finally {
    await removePath(dir);
  }
}

// Usefulness: a kill failure on exit is logged at warn level and never throws out of the exit
// handler, so the parent still exits 0 and the operator sees that a tree can remain. Not
// redundant: the first test covers only a successful kill.
test.skipIf(!IS_WINDOWS)("a failed taskkill on exit is logged and does not throw", async () => {
  const { exitCode, stderr, childPid } = await runFailingKillParent("live");
  try {
    expect(exitCode).toBe(0);
    expect(stderr).toMatch(/warn: process tree of pid \d+ not ended on exit: taskkill failed/);
  } finally {
    endProcess(childPid);
  }
});

// Usefulness: `taskkill` exit code 128 (no process with that pid) must not read as a confirmed tree
// kill, because `taskkill /T` walks the parent links of a live root only. Not redundant: the first
// test covers a kill that ends a live tree, and no other test covers a root that is gone. The pid
// is odd, and Windows pids are multiples of 4, so no process can have it.
test.skipIf(!IS_WINDOWS)(
  "a taskkill that finds no process is not logged as a tree kill",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "exec-tree-"));
    try {
      const script = join(dir, "parent.mjs");
      await writeFile(
        script,
        [
          `import { killTreeOnExit } from ${JSON.stringify(EXEC_TREE_URL)};`,
          `import { setVerbose } from ${JSON.stringify(LOG_URL)};`,
          "setVerbose(true);",
          "killTreeOnExit(Object.assign(Promise.resolve({}), { pid: 999999999, exitCode: null, signalCode: null }));",
          "process.exit(0);",
        ].join("\n"),
      );
      const result = await execa(process.execPath, [script], { reject: false });
      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe("");
      expect(result.stdout).toMatch(/debug: taskkill found no process with pid 999999999/);
      expect(result.stdout).not.toMatch(/ended on exit/);
    } finally {
      await removePath(dir);
    }
  },
);

// Usefulness: a Windows taskkill attempt reaches the cross-process record with its target pid and
// result, so a later failed read of any process can be correlated with it. Not redundant: no other
// test reads the record from a kill, and the injected run starts no process.
test.skipIf(!IS_WINDOWS)("a taskkill attempt is written to the record", async () => {
  const dir = await mkdtemp(join(tmpdir(), "exec-tree-record-"));
  const saved = process.env[PROCESS_END_LOG_ENV];
  process.env[PROCESS_END_LOG_ENV] = join(dir, "kills.log");
  try {
    endSubprocessTree(
      Object.assign(Promise.resolve({}), { pid: 999999923, exitCode: null, signalCode: null }),
      { taskkill: () => ({ status: 128 }) },
    );
    const entries = readProcessEnds({
      since: Date.now() - 60_000,
      until: Date.now() + 1000,
      limit: 1,
    });
    expect(entries[0]).toMatchObject({ sourcePid: process.pid, pid: 999999923, status: 128 });
  } finally {
    if (saved === undefined) delete process.env[PROCESS_END_LOG_ENV];
    else process.env[PROCESS_END_LOG_ENV] = saved;
    await removePath(dir);
  }
});

// Usefulness: the exit handler never signals a child that already exited, because the OS can
// reassign its pid (a stale pid). Not redundant: only an attempted kill logs here, so the silence
// shows that none ran.
test.skipIf(!IS_WINDOWS)("an exited child gets no taskkill on exit", async () => {
  const { exitCode, stderr, childPid } = await runFailingKillParent("exited");
  endProcess(childPid);
  expect(exitCode).toBe(0);
  expect(stderr).toBe("");
});

// Usefulness: a pid of 0 is never signaled, because `taskkill /pid 0` does not name a child of
// this process. Not redundant: only an attempted kill logs here, so the silence shows that none ran.
test.skipIf(!IS_WINDOWS)("a run with pid 0 gets no taskkill on exit", async () => {
  const { exitCode, stderr } = await runFailingKillParent("pid0");
  expect(exitCode).toBe(0);
  expect(stderr).toBe("");
});

// Usefulness: the helper must not break a caller that holds no child process, such as a spawn that
// failed, and it changes nothing off Windows. Not redundant: spawn-bounds.test.mjs mocks execa with
// a promise that has no pid.
test("a subprocess with no pid passes through unchanged", () => {
  const failed = Promise.resolve({ exitCode: 1 });
  expect(killTreeOnExit(failed)).toBe(failed);
});

// Usefulness: acceptance (#669) — killLiveTrees ends a live child that ignores SIGTERM, on every
// platform, so a forced exit of the runtime leaves no child alive.
test("killLiveTrees ends a live child that ignores SIGTERM", async () => {
  const dir = await mkdtemp(join(tmpdir(), "exec-tree-force-"));
  const pidFile = join(dir, "child.pid");
  const script =
    'process.on("SIGTERM", () => {});' +
    'require("fs").writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000);';
  const subprocess = killTreeOnExit(
    execa(process.execPath, ["-e", script, pidFile], {
      reject: false,
      cleanup: true,
      killDescendants: true,
    }),
  );
  let pid;
  try {
    await waitUntil(async () => (pid = await readPid(pidFile)) !== undefined, 20_000);
    killLiveTrees();
    await waitUntil(() => !processExists(pid), 5000);
  } finally {
    endProcess(pid);
    await subprocess;
    await removePath(dir);
  }
}, 40_000);

// Usefulness: acceptance (#669) — a SIGKILL that execa does not deliver (it returns false) is
// logged at warn level and does not stop the kill of the next live run, so ADR 0033 can name it.
test("killLiveTrees warns when a SIGKILL is not delivered and still kills the next run", () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "linux" });
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  const refused = Object.assign(Promise.resolve(), { pid: 424241, kill: vi.fn(() => false) });
  const killed = Object.assign(Promise.resolve(), { pid: 424242, kill: vi.fn(() => true) });
  try {
    killTreeOnExit(refused);
    killTreeOnExit(killed);
    killLiveTrees();
    const logged = warn.mock.calls.map((call) => String(call[0])).join("\n");
    expect(killed.kill).toHaveBeenCalledWith("SIGKILL");
    expect(logged).toMatch(/warn: .*424241.*not ended.*SIGKILL/);
    expect(logged).not.toMatch(/424242/);
  } finally {
    Object.defineProperty(process, "platform", platform);
    warn.mockRestore();
  }
});

/**
 * Starts a parent that runs one child with `execOptions`. It waits until the child's detached
 * command tree records its pid. Then it sends `SIGTERM` to the parent, and returns the parent exit
 * and the tree pid. The child stands in for a Codex child. Its command runs in its own session, so
 * the process-group signal of the parent cannot reach it.
 */
async function startSigTermParent(execOptions = { treeEnd: true }) {
  const dir = await mkdtemp(join(tmpdir(), "exec-tree-sigterm-"));
  const treePidFile = join(dir, "tree.pid");
  const sleepPidFile = join(dir, "sleep.pid");
  const childPidFile = join(dir, "child.pid");
  const parentReadyFile = join(dir, "parent.pid");
  const orphanFile = join(dir, "orphan.txt");
  const child = join(dir, "child.mjs");
  const parent = join(dir, "parent.mjs");
  const treeCommand = `sleep 60 & echo $! > ${JSON.stringify(sleepPidFile)}; sleep 1; echo ORPHAN > ${JSON.stringify(orphanFile)}; wait`;
  await writeFile(
    child,
    [
      'import { spawn } from "node:child_process";',
      'import { writeFileSync } from "node:fs";',
      `writeFileSync(${JSON.stringify(childPidFile)}, String(process.pid));`,
      `const tree = spawn("/bin/sh", ["-c", ${JSON.stringify(treeCommand)}], { detached: true, stdio: "ignore" });`,
      `writeFileSync(${JSON.stringify(treePidFile)}, String(tree.pid));`,
      "setInterval(() => {}, 1000);",
    ].join("\n"),
  );
  await writeFile(
    parent,
    [
      'import { writeFileSync } from "node:fs";',
      `import { exec } from ${JSON.stringify(new URL("../../src/lib/exec.mjs", import.meta.url).href)};`,
      `exec(process.execPath, [${JSON.stringify(child)}], ${JSON.stringify(execOptions)}).catch(() => {});`,
      // `exec` registers its signal handlers before it returns.
      `writeFileSync(${JSON.stringify(parentReadyFile)}, String(process.pid));`,
    ].join("\n"),
  );
  const runner = spawn(process.execPath, [parent], { stdio: "ignore" });
  const exited = new Promise((resolve) =>
    runner.once("exit", (code, signal) => resolve({ code, signal })),
  );
  let treePid;
  let sleepPid;
  let childPid;
  try {
    await waitUntil(async () => {
      const pids = await Promise.all(
        [treePidFile, sleepPidFile, childPidFile, parentReadyFile].map(readPid),
      );
      return pids.every((pid) => pid !== undefined);
    }, 20_000);
    treePid = Number(await readFile(treePidFile, "utf8"));
    sleepPid = Number(await readFile(sleepPidFile, "utf8"));
    childPid = Number(await readFile(childPidFile, "utf8"));
  } catch (error) {
    // A failed wait still ends every pid that the fixture recorded, and the parent.
    endProcess(runner.pid);
    const [tree, sleep, direct] = await Promise.all([
      readPid(treePidFile),
      readPid(sleepPidFile),
      readPid(childPidFile),
    ]);
    endProcess(tree);
    endProcess(sleep);
    endProcess(direct);
    await removePath(dir);
    throw error;
  }
  runner.kill("SIGTERM");
  const exit = await exited;
  return { dir, exit, treePid, sleepPid, childPid, orphanFile };
}

// A second SIGTERM watcher ends in the first signal dispatch, so no watcher reads the re-sent
// signal. This test models a signal-exit unload before the loop dispatches that signal.
// Usefulness: acceptance (#1886) — a re-sent SIGTERM ends the parent when the loop empties. Not
// redundant: the other case can pass when the handler sends the signal only once.
test.skipIf(IS_WINDOWS)(
  "a re-sent SIGTERM ends the parent after the last signal watcher ends",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "exec-tree-sigterm-loop-"));
    const parent = join(dir, "parent.mjs");
    const readyFile = join(dir, "ready.pid");
    let runner;
    try {
      await writeFile(
        parent,
        [
          'import { writeFileSync } from "node:fs";',
          `import { killTreeOnExit } from ${JSON.stringify(EXEC_TREE_URL)};`,
          "killTreeOnExit(Object.assign(Promise.resolve(), { pid: 1 }), { treeEnd: true });",
          "const keep = setInterval(() => {}, 1000);",
          'const other = () => { clearInterval(keep); process.removeListener("SIGTERM", other); };',
          'process.on("SIGTERM", other);',
          `writeFileSync(${JSON.stringify(readyFile)}, String(process.pid));`,
        ].join("\n"),
      );
      runner = spawn(process.execPath, [parent], { stdio: "ignore" });
      const exited = new Promise((resolve) =>
        runner.once("exit", (code, signal) => resolve({ code, signal })),
      );
      await waitUntil(async () => (await readPid(readyFile)) !== undefined, 20_000);
      runner.kill("SIGTERM");
      const exit = await exited;
      expect(exit.signal).toBe("SIGTERM");
    } finally {
      endProcess(runner?.pid);
      await removePath(dir);
    }
  },
  20_000,
);

// Usefulness: acceptance (#1326) — a SIGTERM of the parent ends a command tree that left the Codex
// child's process group. No orphan write lands after the parent exit. Not redundant: the other
// tests end a tree through a kill inside the parent, never through a parent signal.
test.skipIf(IS_WINDOWS)(
  "a parent SIGTERM ends a descendant command tree that left the child process group",
  async () => {
    const { dir, exit, treePid, sleepPid, childPid, orphanFile } = await startSigTermParent();
    try {
      expect(exit.signal, `parent exit code ${exit.code}, signal ${exit.signal}`).toBe("SIGTERM");
      await vi.waitFor(() => expect(processExists(treePid)).toBe(false), {
        timeout: 4_000,
        interval: 100,
      });
      // The tree writes the orphan file 1 s after its start if it survives the parent. The pid
      // check above proves the shell is gone, so no write can land.
      expect(await readFile(orphanFile, "utf8").catch(() => null)).toBe(null);
    } finally {
      endProcess(treePid);
      endProcess(sleepPid);
      endProcess(childPid);
      await removePath(dir);
    }
  },
  60_000,
);

// Usefulness: acceptance (#2286 review) — a parent SIGTERM does not run the tree walk for a child that sets only turnEnd.
// Process: only a real parent signal runs the registered signal handler.
test.skipIf(IS_WINDOWS)(
  "a parent SIGTERM leaves a turnEnd-only detached tree to the group signal",
  async () => {
    const { dir, exit, treePid, sleepPid, childPid } = await startSigTermParent({ turnEnd: true });
    try {
      expect(exit.signal).toBe("SIGTERM");
      // The parent-signal walk is absent, so the detached tree outlives the parent. A 1.5 s wait
      // passes the tree's own 1 s write. The finally block then ends that process by pid.
      await new Promise((resolve) => setTimeout(resolve, 1500));
      expect(processExists(treePid)).toBe(true);
    } finally {
      endProcess(treePid);
      endProcess(sleepPid);
      endProcess(childPid);
      await removePath(dir);
    }
  },
  60_000,
);

/** Builds a process table from `[pid, ppid, start]` rows. */
const tableOf = (rows) =>
  new Map(
    rows.map(([pid, ppid, start = "Mon Jan 1 00:00:00 2026"]) => [pid, { pid, ppid, start }]),
  );

// Usefulness: acceptance (#1326) — the walk ends only the given roots and their descendants, so a
// process of another agent-loop run is never ended. Not redundant: no other test covers a table
// with a second, unrelated tree.
test("a tree end signals only its own roots and their descendants", () => {
  const table = tableOf([
    [100, 1],
    [101, 100],
    [102, 101],
    [200, 1],
    [201, 200],
    [1, 0],
  ]);
  const killed = [];
  const ended = endDescendantTrees({
    roots: [100],
    readTable: () => table,
    stop: () => {},
    kill: (pid) => killed.push(pid),
  });
  expect(killed.sort()).toEqual([100, 101, 102]);
  expect(ended.sort()).toEqual([100, 101, 102]);
});

// Usefulness: acceptance (#1326) — the Codex child is stopped before any descendant. It cannot reap
// a first-level child and free that pid before the stop. Not redundant: no other test records the
// stop order from the root.
test("the Codex child is stopped before any descendant", () => {
  const table = tableOf([
    [100, 1],
    [101, 100],
    [102, 101],
  ]);
  const stops = [];
  endDescendantTrees({
    roots: [100],
    readTable: () => table,
    stop: (pid) => stops.push(pid),
    kill: () => {},
  });
  expect(stops).toEqual([100, 101, 102]);
});

// Usefulness: acceptance (#1326) — each process is killed while its parent is still stopped and
// alive. The Codex child is killed last, so no killed parent releases a zombie child to init. Not
// redundant: no other test records the kill order.
test("each kill comes before its parent's kill, and the Codex child is killed last", () => {
  const table = tableOf([
    [100, 1],
    [101, 100],
    [102, 101],
  ]);
  const parentOf = new Map([
    [101, 100],
    [102, 101],
  ]);
  const events = [];
  const killed = new Set();
  const killedAfterParent = [];
  const ended = endDescendantTrees({
    roots: [100],
    readTable: () => table,
    stop: (pid) => events.push(`stop ${pid}`),
    kill: (pid) => {
      events.push(`kill ${pid}`);
      if (killed.has(parentOf.get(pid))) killedAfterParent.push(pid);
      killed.add(pid);
    },
  });
  expect(killedAfterParent).toEqual([]);
  expect(events.filter((event) => event.startsWith("kill "))).toEqual([
    "kill 102",
    "kill 101",
    "kill 100",
  ]);
  expect(ended).toEqual([102, 101, 100]);
});

// Usefulness: acceptance (#2286) — the timeout record takes each descendant with its start stamp for the PID reuse guard.
// Not redundant: no other test calls the record step, and the walk tests read their own table.
// In-process: the table read is injected, so no process starts.
test("the timeout record takes each descendant of the child with its start stamp", () => {
  const table = tableOf([
    [100, 1, "root"],
    [101, 100, "a"],
    [102, 101, "b"],
    [200, 1, "other"],
    [201, 100, "c"],
  ]);
  const recorded = recordDescendants(100, { readTable: () => table });
  expect(Object.fromEntries(recorded)).toEqual({ 101: "a", 102: "b", 201: "c" });
});

// Usefulness: acceptance (#2286) — a failed record read returns null, so no recorded tree is ended.
// Not redundant: only this test fails the record read.
test("a failed record read returns null", () => {
  expect(recordDescendants(100, { readTable: () => null })).toBeNull();
});

// Usefulness: acceptance (#2286) — a recorded pid with a changed stamp is resumed and left alive.
// Not redundant: the walk guard checks a child stamp, while this checks a recorded root.
test("a recorded pid whose start stamp changed is resumed and not killed", () => {
  const table = tableOf([[101, 1, "new"]]);
  const stopped = [];
  const resumed = [];
  const killed = [];
  const ended = endDescendantTrees({
    roots: [101],
    expectedStarts: new Map([[101, "old"]]),
    readTable: () => table,
    stop: (pid) => stopped.push(pid),
    kill: (pid) => killed.push(pid),
    resume: (pid) => resumed.push(pid),
  });
  expect(stopped).toEqual([101]);
  expect(resumed).toEqual([101]);
  expect(killed).toEqual([]);
  expect(ended).toEqual([]);
});

// Usefulness: acceptance (#2286) — a recorded pid with a matching stamp is killed with its subtree.
// Not redundant: the changed-stamp test kills nothing.
test("a recorded pid with a matching start stamp is killed with its subtree", () => {
  const table = tableOf([
    [101, 1, "a"],
    [102, 101, "b"],
  ]);
  const killed = [];
  const ended = endDescendantTrees({
    roots: [101],
    expectedStarts: new Map([[101, "a"]]),
    readTable: () => table,
    stop: () => {},
    kill: (pid) => killed.push(pid),
  });
  expect(killed).toEqual([102, 101]);
  expect(ended).toEqual([102, 101]);
});

// Usefulness: acceptance (#2286) — a failed read resumes every stopped pid and warns with every stopped or recorded pid.
// Not redundant: the walk tests expect the stopped set to be killed on a failed read.
test("a failed read in a recorded cleanup warns with the recorded pids and ends nothing", () => {
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  const resumed = [];
  const killed = [];
  try {
    const ended = endDescendantTrees({
      roots: [101, 102],
      expectedStarts: new Map([
        [101, "a"],
        [102, "b"],
      ]),
      readTable: () => null,
      stop: () => {},
      kill: (pid) => killed.push(pid),
      resume: (pid) => resumed.push(pid),
    });
    expect(resumed.sort()).toEqual([101, 102]);
    expect(killed).toEqual([]);
    expect(ended).toEqual([]);
    const logged = warn.mock.calls.map((call) => String(call[0])).join("\n");
    expect(logged).toMatch(/not ended: 101, 102/);
    // A cleanup with no label keeps the unlabeled line (issue #2830).
    expect(warn.mock.calls).toEqual([
      ["[agent-loop] warn: process tree end: pids not ended: 101, 102"],
    ]);
  } finally {
    warn.mockRestore();
  }
});

// Usefulness: acceptance (#2288) — the cleanup hands each pid it did not end, with its read stamp.
test("a cleanup names each pid it did not end with its recorded start stamp", () => {
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  const survivors = [];
  try {
    const table = tableOf([
      [101, 1, "a"],
      [102, 101, "b"],
    ]);
    endDescendantTrees({
      roots: [101],
      expectedStarts: new Map([[101, "a"]]),
      readTable: () => table,
      stop: () => {},
      kill: (pid) => {
        if (pid === 102) throw new Error("denied");
      },
      resume: () => {},
      onSurvivors: (kept) => survivors.push(...kept),
    });
    expect(survivors).toEqual([{ pid: 102, start: "b" }]);
  } finally {
    warn.mockRestore();
  }
});

// Usefulness: acceptance (#2288) — a pid with no recorded stamp is never kept for a later warning.
test("a pid with no recorded start stamp is not kept", () => {
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  const survivors = [];
  try {
    endDescendantTrees({
      roots: [101],
      readTable: () => tableOf([[101, 1, "a"]]),
      stop: () => {},
      kill: () => {
        throw new Error("denied");
      },
      resume: () => {},
      onSurvivors: (kept) => survivors.push(...kept),
    });
    expect(survivors).toEqual([]);
  } finally {
    warn.mockRestore();
  }
});

// Usefulness: acceptance (#2288) — a throwing survivor callback logs and leaves the result unchanged.
test("a throwing survivor callback logs and leaves the cleanup result unchanged", () => {
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const ended = endDescendantTrees({
      roots: [101],
      expectedStarts: new Map([[101, "a"]]),
      readTable: () => tableOf([[101, 1, "a"]]),
      stop: () => {},
      kill: () => {},
      onSurvivors: () => {
        throw new Error("boom");
      },
    });
    expect(ended).toEqual([101]);
    const logged = warn.mock.calls.map((call) => String(call[0])).join("\n");
    expect(logged).toContain("survivor record failed");
  } finally {
    warn.mockRestore();
  }
});

// Usefulness: acceptance (#2286 review) — a rejected stamp is never stopped or killed again under another root.
// Not redundant: the changed-stamp test has no second frozen root over the replacement pid.
test("a recorded pid rejected by its stamp is not stopped or killed under another root", () => {
  const table = tableOf([
    [100, 1, "root"],
    [101, 100, "new"],
    [102, 101, "child"],
  ]);
  const stopped = [];
  const resumed = [];
  const killed = [];
  const ended = endDescendantTrees({
    roots: [100, 101],
    expectedStarts: new Map([
      [100, "root"],
      [101, "old"],
    ]),
    readTable: () => table,
    stop: (pid) => stopped.push(pid),
    kill: (pid) => killed.push(pid),
    resume: (pid) => resumed.push(pid),
  });
  expect(stopped).toEqual([100, 101]);
  expect(resumed).toEqual([101]);
  expect(killed).toEqual([100]);
  expect(ended).toEqual([100]);
});

// Usefulness: acceptance (#2286 review) — a failed stop of a live recorded pid is named by PID in a warning.
// Not redundant: no other test fails the stop of a recorded root.
test("a failed stop of a live recorded pid is named by PID in a warning", () => {
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  const table = tableOf([[101, 1, "a"]]);
  try {
    const ended = endDescendantTrees({
      roots: [101],
      expectedStarts: new Map([[101, "a"]]),
      readTable: () => table,
      stop: () => {
        throw Object.assign(new Error("denied"), { code: "EPERM" });
      },
      kill: () => {},
      resume: () => {},
    });
    expect(ended).toEqual([]);
    const logged = warn.mock.calls.map((call) => String(call[0])).join("\n");
    expect(logged).toMatch(/not ended: 101/);
  } finally {
    warn.mockRestore();
  }
});

// Usefulness: acceptance (#2286 review) — a failed stop of a pid found after the snapshot is named by PID.
// Not redundant: the other failed-stop test stops a snapshot root, not a walk row.
test("a failed stop of a pid found after the snapshot is named by PID", () => {
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  const table = tableOf([
    [100, 1, "root"],
    [101, 100, "child"],
  ]);
  try {
    endDescendantTrees({
      roots: [100],
      expectedStarts: new Map([[100, "root"]]),
      readTable: () => table,
      stop: (pid) => {
        if (pid !== 101) return;
        throw Object.assign(new Error("denied"), { code: "EPERM" });
      },
      kill: () => {},
      resume: () => {},
    });
    const logged = warn.mock.calls.map((call) => String(call[0])).join("\n");
    expect(logged).toMatch(/not ended: 101/);
  } finally {
    warn.mockRestore();
  }
});

// Usefulness: acceptance (#2286 review) — a failed later read names a discovered pid that the cleanup stopped.
// Not redundant: the other failed-read test stops only snapshot roots.
test("a failed later read names a discovered pid that the cleanup stopped", () => {
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  const table = tableOf([
    [100, 1, "root"],
    [101, 100, "child"],
  ]);
  let reads = 0;
  try {
    endDescendantTrees({
      roots: [100],
      expectedStarts: new Map([[100, "root"]]),
      readTable: () => {
        reads += 1;
        return reads <= 3 ? table : null;
      },
      stop: () => {},
      kill: () => {},
      resume: () => {},
    });
    const logged = warn.mock.calls.map((call) => String(call[0])).join("\n");
    expect(logged).toContain("101");
  } finally {
    warn.mockRestore();
  }
});

// Usefulness: acceptance (#2286 review) — a failed guard read names a discovered pid before its stop.
// Not redundant: the other failed-read tests fail after the stop or discover no row.
test("a failed guard read names a discovered pid before its stop", () => {
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  const table = tableOf([
    [100, 1, "root"],
    [101, 100, "child"],
  ]);
  let reads = 0;
  try {
    endDescendantTrees({
      roots: [100],
      expectedStarts: new Map([[100, "root"]]),
      readTable: () => {
        reads += 1;
        return reads <= 2 ? table : null;
      },
      stop: () => {},
      kill: () => {},
      resume: () => {},
    });
    const logged = warn.mock.calls.map((call) => String(call[0])).join("\n");
    expect(logged).toContain("101");
  } finally {
    warn.mockRestore();
  }
});

// Usefulness: acceptance (#2286 review) — a read that throws names a discovered pid that was stopped.
// Not redundant: the other failed-read tests use a null read, not a throwing one.
test("a later read that throws names a discovered pid that was stopped", () => {
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  const table = tableOf([
    [100, 1, "root"],
    [101, 100, "child"],
  ]);
  let reads = 0;
  try {
    endDescendantTrees({
      roots: [100],
      expectedStarts: new Map([[100, "root"]]),
      readTable: () => {
        reads += 1;
        if (reads <= 3) return table;
        throw new Error("read failed");
      },
      stop: () => {},
      kill: () => {},
      resume: () => {},
    });
    const logged = warn.mock.calls.map((call) => String(call[0])).join("\n");
    expect(logged).toContain("101");
  } finally {
    warn.mockRestore();
  }
});

// Usefulness: acceptance (#2286 review) — a throwing first post-stop read names and resumes the stopped roots.
// Not redundant: the other throwing-read test fails after a discovery and a stop.
test("a throwing first post-stop read names and resumes the stopped roots", () => {
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  const resumed = [];
  try {
    const ended = endDescendantTrees({
      roots: [100],
      expectedStarts: new Map([[100, "root"]]),
      readTable: () => {
        throw new Error("read failed");
      },
      stop: () => {},
      kill: () => {},
      resume: (pid) => resumed.push(pid),
    });
    expect(ended).toEqual([]);
    expect(resumed).toEqual([100]);
    const logged = warn.mock.calls.map((call) => String(call[0])).join("\n");
    expect(logged).toContain("100");
  } finally {
    warn.mockRestore();
  }
});

// Usefulness: acceptance (#2286 review) — a discovered pid whose parent changed stays named and is never signaled.
// Not redundant: the changed-stamp test drops a row before it is known, and this changes only the parent.
test("a discovered pid whose parent changed stays named as not ended", () => {
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  const table = tableOf([
    [100, 1, "root"],
    [101, 100, "child"],
  ]);
  const changed = tableOf([
    [100, 1, "root"],
    [101, 101, "child"],
  ]);
  const reads = [table, table, changed];
  const stopped = [];
  const killed = [];
  try {
    endDescendantTrees({
      roots: [100],
      expectedStarts: new Map([[100, "root"]]),
      readTable: () => reads.shift(),
      stop: (pid) => stopped.push(pid),
      kill: (pid) => killed.push(pid),
      resume: () => {},
    });
    expect(stopped).toEqual([100]);
    expect(killed).toEqual([100]);
    const logged = warn.mock.calls.map((call) => String(call[0])).join("\n");
    expect(logged).toContain("101");
  } finally {
    warn.mockRestore();
  }
});

// Usefulness: acceptance (#2286 review) — a pid warning lists every stopped or recorded pid across several warnings.
// Not redundant: the other failed-read test fits one line and never reaches the truncation bound.
test("a failed read warns every stopped or recorded pid across several warnings", () => {
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  const expectedStarts = new Map();
  const roots = [];
  for (let index = 1; index <= 80; index += 1) {
    const pid = 1000 + index;
    expectedStarts.set(pid, "s");
    roots.push(pid);
  }
  try {
    endDescendantTrees({
      roots,
      expectedStarts,
      readTable: () => null,
      stop: () => {},
      kill: () => {},
      resume: () => {},
    });
    const lines = warn.mock.calls.map((call) => String(call[0]));
    const logged = lines.join("\n");
    for (const pid of roots) expect(logged).toContain(String(pid));
    expect(lines.length).toBeGreaterThan(1);
  } finally {
    warn.mockRestore();
  }
});

// Usefulness: the walk reads the table twice and drops a pid whose start stamp changed. A pid
// reused between the read and the signal is never ended. Not redundant: no other test presents a
// changed stamp.
test("a pid whose start stamp changed between the reads is not signaled", () => {
  const first = tableOf([
    [100, 1, "a"],
    [101, 100, "a"],
    [102, 100, "a"],
  ]);
  const second = tableOf([
    [100, 1, "a"],
    [101, 100, "b"],
    [102, 100, "a"],
  ]);
  const reads = [first, second];
  const killed = [];
  const stopped = [];
  endDescendantTrees({
    roots: [100],
    readTable: () => reads.shift(),
    stop: (pid) => stopped.push(pid),
    kill: (pid) => killed.push(pid),
  });
  expect(stopped).toEqual([100, 102]);
  expect(killed).toEqual([102, 100]);
});

// Usefulness: a failed process-table read still ends the stopped root, so a broken read never leaves
// a process stopped. Not redundant: it is the first read of the walk and the guard read is separate.
test("a failed process table read still ends the stopped root", () => {
  const killed = [];
  expect(
    endDescendantTrees({
      roots: [100],
      readTable: () => null,
      stop: () => {},
      kill: (pid) => killed.push(pid),
    }),
  ).toEqual([100]);
  expect(killed).toEqual([100]);
});

// Usefulness: a failed guard read still ends the stopped root, so the guard cannot leave a process
// stopped. Not redundant: it fails on the second read, after the root is stopped.
test("a failed guard read still ends the stopped root", () => {
  const table = tableOf([
    [100, 1],
    [101, 100],
  ]);
  let reads = 0;
  const killed = [];
  endDescendantTrees({
    roots: [100],
    readTable: () => (reads++ === 0 ? table : null),
    stop: () => {},
    kill: (pid) => killed.push(pid),
  });
  expect(killed).toEqual([100]);
});

// Usefulness: a walk that reaches its budget still ends the stopped set. A slow or deep tree cannot
// hold the parent exit past the budget. Not redundant: no other test moves the walk clock.
test("the walk ends at its budget and still ends the stopped set", () => {
  const table = tableOf([
    [100, 1],
    [101, 100],
  ]);
  let clock = 0;
  const stopped = [];
  const killed = [];
  endDescendantTrees({
    roots: [100],
    readTable: () => {
      clock += 2_000;
      return table;
    },
    stop: (pid) => stopped.push(pid),
    kill: (pid) => killed.push(pid),
    now: () => clock,
    budgetMs: 4_000,
  });
  expect(stopped).toEqual([100, 101]);
  expect(killed).toEqual([101, 100]);
});

// Usefulness: a read that fails after a level is stopped still kills the stopped set from the leaves
// up. A broken read never leaves the freeze in place. Not redundant: the other read-failure tests
// stop no descendant.
test("a failed read after a stop still ends the stopped set", () => {
  const table = tableOf([
    [100, 1],
    [101, 100],
  ]);
  let reads = 0;
  const killed = [];
  const ended = endDescendantTrees({
    roots: [100],
    readTable: () => (reads++ < 2 ? table : null),
    stop: () => {},
    kill: (pid) => killed.push(pid),
  });
  expect(killed).toEqual([101, 100]);
  expect(ended).toEqual([101, 100]);
});

// Usefulness: a kill that fails resumes the row, so a failed kill never leaves a process stopped.
// Not redundant: the other tests kill every stopped row.
test("a row that a failed kill leaves stopped is resumed", () => {
  const table = tableOf([
    [100, 1],
    [101, 100],
  ]);
  const resumed = [];
  const ended = endDescendantTrees({
    roots: [100],
    readTable: () => table,
    stop: () => {},
    kill: (pid) => {
      if (pid === 101) throw new Error("not permitted");
    },
    resume: (pid) => resumed.push(pid),
  });
  expect(resumed).toEqual([101]);
  expect(ended).toEqual([100]);
});

// Usefulness: records the accepted gap of ADR 0071. A descendant that lost its parent chain, for
// example reparented to pid 1, is not found by a parent-link walk. Not redundant: this is the one
// hostile case that the fix does not cover, and the assertion pins it.
test("a process reparented to pid 1 is not a descendant of the root", () => {
  const table = tableOf([
    [100, 1],
    [301, 1],
  ]);
  const signalled = [];
  endDescendantTrees({
    roots: [100],
    readTable: () => table,
    stop: (pid) => signalled.push(`stop ${pid}`),
    kill: (pid) => signalled.push(`kill ${pid}`),
  });
  expect(signalled).toEqual(["stop 100", "kill 100"]);
  expect(signalled.some((event) => event.endsWith("301"))).toBe(false);
});

// Usefulness: a `ps` that hangs is ended at the read bound, so a parent signal never holds the
// exit beyond it. Not redundant: no other test exercises the real synchronous read and its bound.
test.skipIf(IS_WINDOWS)(
  "a hanging process-table read ends at its bound",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "exec-tree-read-"));
    try {
      const shim = join(dir, "ps");
      // `exec` replaces the shell, so the bound ends the `sleep` itself.
      await writeFile(shim, "#!/bin/sh\nexec sleep 30\n");
      await chmod(shim, 0o755);
      const script = [
        `import { endDescendantTrees } from ${JSON.stringify(EXEC_TREE_URL)};`,
        "const started = Date.now();",
        "const ended = endDescendantTrees({ roots: [process.pid], stop: () => {}, kill: () => {}, resume: () => {} });",
        "console.log(JSON.stringify({ pid: process.pid, ended, elapsed: Date.now() - started }));",
      ].join("\n");
      const result = await execa(process.execPath, ["--input-type=module", "-e", script], {
        env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
        timeout: 20_000,
        reject: false,
      });
      expect(result.exitCode).toBe(0);
      const { pid, ended, elapsed } = JSON.parse(result.stdout);
      expect(ended).toEqual([pid]);
      expect(elapsed).toBeLessThan(5_000);
    } finally {
      await removePath(dir);
    }
  },
  30_000,
);

// Usefulness: a table read that returns no parseable row is an empty table, not a crash. Not
// redundant: the parse is the only place that reads raw `ps` output.
test("a process table with no parseable row is empty", () => {
  expect(processTableRows("not a table\n")).toEqual(new Map());
  expect(processTableRows("  1     0 Sat Oct 31 09:50:03 2026\n").get(1)).toEqual({
    pid: 1,
    ppid: 0,
    start: "Sat Oct 31 09:50:03 2026",
  });
});
