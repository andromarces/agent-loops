import { AsyncLocalStorage } from "node:async_hooks";
import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, test as baseTest, vi } from "vite-plus/test";
import { readableErrorText } from "../../src/lib/error-message.mjs";
import { logInfo } from "../../src/lib/log.mjs";
import { redactAndClean } from "../../src/lib/redact.mjs";
import { snapshot } from "../../src/lib/snapshot.mjs";
import {
  TAIL_CHARS,
  reportLateChangedPaths,
  runTestCmd,
  testRunCoversState,
} from "../../src/lib/test-cmd.mjs";
import { removePath } from "../fs-helpers.mjs";
import { createTempRepo } from "../git-helpers.mjs";
import {
  ABORT_KILL_TEST_TIMEOUT_MS,
  expectAbortKillsShim,
  processExists,
  withGitHangingAfter,
} from "../process-helpers.mjs";

// One case's temporary paths, kept apart from every other case that runs beside it.
const caseDirs = new AsyncLocalStorage();

// Runs one case with its own temporary paths, removed when the case ends.
function withTempDirs(run) {
  return async (...args) => {
    const dirs = [];
    try {
      return await caseDirs.run(dirs, () => run(...args));
    } finally {
      for (const dir of dirs.splice(0)) await removePath(dir);
    }
  };
}

function trackDir(path) {
  caseDirs.getStore().push(path);
  return path;
}

// Every case removes the paths it created, so a concurrent case never removes another case's paths.
const test = (name, run, timeout) => baseTest(name, withTempDirs(run), timeout);
test.concurrent = (name, run, timeout) => baseTest.concurrent(name, withTempDirs(run), timeout);
test.skipIf = (condition) => (name, run, timeout) =>
  baseTest.skipIf(condition)(name, withTempDirs(run), timeout);
test.concurrent.skipIf = (condition) => (name, run, timeout) =>
  baseTest.concurrent.skipIf(condition)(name, withTempDirs(run), timeout);

// Process: the command cases read the exit code, output, or timeout of a real child.
async function repo() {
  return trackDir(await createTempRepo());
}

async function tempDir(prefix) {
  return trackDir(await mkdtemp(join(tmpdir(), prefix)));
}

// One shell-neutral way to run a JS body: double quotes outside, single quotes inside.
const node = (body) => `node -e "${body}"`;

// Usefulness: verifies a passing command reports exit 0 and its output, so the
// reviewer sees the evidence the runtime read (issue #420).
test("a passing command reports pass, exit 0, and its output", async () => {
  const cwd = await repo();
  const run = await runTestCmd({ command: node("console.log('3 tests passed')"), cwd });
  expect(run).toMatchObject({
    status: "pass",
    exitCode: 0,
    timedOut: false,
    truncated: false,
    workTreeChanged: false,
    advisory: true,
  });
  expect(run.tail).toContain("3 tests passed");
});

// Usefulness: verifies a failing command reports its own exit code as a failure,
// not as a pass and not as an error (issue #420).
test("a failing command reports fail with its exit code", async () => {
  const cwd = await repo();
  const run = await runTestCmd({
    command: node("console.error('1 test failed'); process.exit(3)"),
    cwd,
  });
  expect(run).toMatchObject({ status: "fail", exitCode: 3, timedOut: false });
  expect(run.summary).toBe("exit 3");
  expect(run.tail).toContain("1 test failed");
});

// Usefulness: verifies the command runs in the given work tree, which is the
// run's `--cwd` (issue #420).
test("the command runs in the given work tree", async () => {
  const cwd = await repo();
  const run = await runTestCmd({ command: node("console.log(process.cwd())"), cwd });
  const printed = run.tail.trim();
  expect(await readFile(join(printed, "init.txt"), "utf8")).toBe("hello\n");
});

// A command that records its pid and starts a process tree, then hangs. `orphan` starts the grandchild from an intermediate process
// that exits at once, so the grandchild has no live parent: it is reparented away from
// the command, and no walk of the parent links finds it. `trapTerm` makes the command
// exit 0 on SIGTERM, the shape of a runner that cleans up and exits.
async function hangingTree({ orphan = false, trapTerm = false }) {
  const dir = await tempDir("test-cmd-hang-");
  const grandchildPid = join(dir, "grandchild.pid");
  const childPid = join(dir, "child.pid");
  const grandchild = join(dir, "grandchild.js");
  const middle = join(dir, "middle.js");
  const child = join(dir, "child.js");
  const record = (file) =>
    `require("fs").writeFileSync(${JSON.stringify(file)}, String(process.pid));`;
  const spawnGrandchild = `require("child_process").spawn(process.execPath, [${JSON.stringify(grandchild)}], { stdio: "ignore" }).unref();`;
  await writeFile(grandchild, `${record(grandchildPid)}\nsetTimeout(() => {}, 60000);\n`);
  await writeFile(middle, `${spawnGrandchild}\n`);
  const start = orphan
    ? `const mid = require("child_process").spawn(process.execPath, [${JSON.stringify(middle)}], { stdio: "ignore" });\nmid.on("exit", () => setTimeout(() => {}, 60000));`
    : spawnGrandchild;
  await writeFile(
    child,
    `${trapTerm ? 'process.on("SIGTERM", () => process.exit(0));' : ""}\n${record(childPid)}\n${start}\nsetTimeout(() => {}, 60000);\n`,
  );
  return { command: `node "${child}"`, pidFiles: [childPid, grandchildPid] };
}

// Waits until every file holds a pid, so a cancel never precedes the processes it must kill.
const waitForPidFiles = (files) =>
  vi.waitFor(
    async () => {
      const pids = await Promise.all(
        files.map((file) => readFile(file, "utf8").then(Number.parseInt, () => Number.NaN)),
      );
      expect(pids.every(Number.isInteger), "the process tree never started").toBe(true);
    },
    { timeout: 10_000, interval: 50 },
  );

// Both processes record their pids before the bound, or the test fails: a child
// that never ran proves nothing about the kill. The survival check runs before any
// cleanup kill, so a leaked process fails the test, and the cleanup in `finally`
// only keeps a failed test from leaving a process behind.
async function expectAllGone(pidFiles) {
  const pids = [];
  for (const file of pidFiles) {
    const pid = Number.parseInt(await readFile(file, "utf8"), 10);
    expect(Number.isInteger(pid), `${file} holds no pid, so the process never started`).toBe(true);
    pids.push(pid);
  }
  try {
    const deadline = Date.now() + 4000;
    while (pids.some(processExists) && Date.now() < deadline) {
      await delay(50);
    }
    const survivors = pids.filter(processExists);
    expect(survivors, `processes outlived the kill: ${survivors.join(", ")}`).toEqual([]);
  } finally {
    for (const pid of pids.filter(processExists)) {
      process.kill(pid, "SIGKILL");
    }
  }
}

// A runner that spawns a descendant with ignored stdio and exits on SIGTERM, while the
// descendant ignores SIGTERM and stays alive: only the immediate group SIGKILL reaches it.
async function termIgnoringTree() {
  const dir = await tempDir("test-cmd-sigterm-");
  const pidFile = join(dir, "descendant.pid");
  const descendant = join(dir, "descendant.js");
  const runner = join(dir, "runner.js");
  await writeFile(
    descendant,
    'process.on("SIGTERM", () => {});\n' +
      `require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nsetInterval(() => {}, 1000);\n`,
  );
  await writeFile(
    runner,
    `require("child_process").spawn(process.execPath, [${JSON.stringify(descendant)}], { stdio: "ignore" });\n` +
      "setInterval(() => {}, 1000);\n",
  );
  return { command: `node "${runner}"`, pidFile };
}

// Usefulness: verifies a descendant that ignores SIGTERM and stdio still dies with the group at
// the timeout, so execa's SIGTERM never replaces the runtime's immediate SIGKILL (#1307 review).
test.concurrent.skipIf(process.platform === "win32")(
  "POSIX only: a timeout SIGKILLs a descendant that ignores SIGTERM and stdio",
  async () => {
    const cwd = await repo();
    const { command, pidFile } = await termIgnoringTree();
    const run = await runTestCmd({ command, timeoutSeconds: 3, cwd });
    expect(run).toMatchObject({ status: "timed-out", exitCode: null });
    await expectAllGone([pidFile]);
  },
  20_000,
);

// Usefulness: verifies a cancel sends the immediate group SIGKILL too, so a descendant that
// ignores SIGTERM and stdio never survives the cancel (#1307 review).
test.skipIf(process.platform === "win32")(
  "POSIX only: a cancel SIGKILLs a descendant that ignores SIGTERM and stdio",
  async () => {
    const cwd = await repo();
    const { command, pidFile } = await termIgnoringTree();
    const controller = new AbortController();
    const pending = runTestCmd({ command, timeoutSeconds: 60, cwd, signal: controller.signal });
    const outcome = pending.catch((err) => err);
    await waitForPidFiles([pidFile]);
    controller.abort();
    expect(await outcome).toMatchObject({ isCanceled: true });
    await expectAllGone([pidFile]);
  },
  30_000,
);

// Usefulness: verifies a command that runs past its bound is reported as timed
// out, never as a failure or a pass, and that the command and the child process
// it started, which stay in its process group, are both gone (issue #420). The bound
// is 3 seconds, the floor of a whole second plus time for both node processes to
// start on a loaded machine.
test.concurrent("a timeout kills the command and its child process and reports timed-out", async () => {
  const cwd = await repo();
  const { command, pidFiles } = await hangingTree({});
  const run = await runTestCmd({ command, timeoutSeconds: 3, cwd });
  expect(run).toMatchObject({ status: "timed-out", timedOut: true, exitCode: null });
  expect(run.summary).toContain("neither a pass nor a failure");
  expect(run.summary).toContain("an orphan that left it can survive");
  await expectAllGone(pidFiles);
}, 20_000);

// Usefulness: verifies a timed-out result carries exitCode null whatever the
// command exits with after the kill signal, as the ADR and the docs state, so a
// parent never reads a timeout as the exit code of a runner that trapped the
// signal and exited 0 (issue #420 review).
test.concurrent("a timed-out command reports exitCode null even when it exits 0 on the signal", async () => {
  const cwd = await repo();
  const { command, pidFiles } = await hangingTree({ trapTerm: true });
  const run = await runTestCmd({ command, timeoutSeconds: 3, cwd });
  expect(run).toMatchObject({ status: "timed-out", timedOut: true, exitCode: null });
  expect(run.summary).not.toContain("exit 0");
  await expectAllGone(pidFiles);
}, 20_000);

// Usefulness: verifies a timeout kills an orphan that stayed in the process group of the
// command, the group the runtime creates and owns. The guarantee differs by platform: POSIX
// reaches the orphan through the group, and Windows has no group and reaches only the live
// parent links, so the maintainer-approved limit of ADR 0017 keeps an orphan there (issue
// #420, approved 2026-10-04).
test.concurrent.skipIf(process.platform === "win32")(
  "POSIX only: a timeout kills an orphan that stayed in the process group of the command",
  async () => {
    const cwd = await repo();
    const { command, pidFiles } = await hangingTree({ orphan: true });
    const run = await runTestCmd({ command, timeoutSeconds: 3, cwd });
    expect(run).toMatchObject({ status: "timed-out", timedOut: true, exitCode: null });
    await expectAllGone(pidFiles);
  },
  20_000,
);

// Usefulness: verifies a cancel kills the command and its child on every platform, so an
// aborted run leaves no process of the command's own group or tree behind (issue #420).
test("a cancel kills the command and its child process", async () => {
  const cwd = await repo();
  const { command, pidFiles } = await hangingTree({});
  const controller = new AbortController();
  const pending = runTestCmd({ command, timeoutSeconds: 60, cwd, signal: controller.signal });
  const outcome = pending.catch((err) => err);
  await waitForPidFiles(pidFiles);
  controller.abort();
  expect(await outcome).toMatchObject({ isCanceled: true });
  await expectAllGone(pidFiles);
}, 30_000);

// Usefulness: verifies the before snapshot honors the cancel, so a cancel ends a hung `git` read
// and the run rejects as canceled before any command starts (#729).
test(
  "a cancel during the before snapshot ends the run as canceled",
  async () => {
    const error = await expectAbortKillsShim(
      "git",
      (signal, { env }) =>
        runTestCmd({ command: node(""), cwd: tmpdir(), signal, env }).catch((err) => err),
      { abortForceKillAfterDelayMs: 500 },
    );
    expect(error.isCanceled).toBe(true);
  },
  ABORT_KILL_TEST_TIMEOUT_MS,
);

// Usefulness: verifies a second cancel that ends a hung after-command snapshot loses only the
// evidence: a command that finished before the cancel keeps its own result, and the change reads as
// not captured, never as "no change" and never as a killed command (#729).
test.skipIf(process.platform === "win32")(
  "a second cancel after a finished command reports its result and the change as not captured",
  async () => {
    const cwd = await repo();
    await withGitHangingAfter(4, async ({ hungPid, env }) => {
      const second = new AbortController();
      const pending = runTestCmd({ command: node(""), cwd, forceSignal: second.signal, env });
      const pid = await hungPid();
      second.abort();
      const testRun = await pending;
      expect(testRun).toMatchObject({
        status: "pass",
        exitCode: 0,
        workTreeChanged: null,
        changedPaths: [],
        changedCount: null,
      });
      expect(testRun.summary).toMatch(/^exit 0; .*not captured/);
      expect(testRun.summary).not.toMatch(/canceled|killed/);
      expect(processExists(pid)).toBe(false);
    });
  },
  60_000,
);

// Usefulness: verifies a cancel still compares the work tree and carries the result on
// the error, so a write the command made before the cancel is reported and not lost
// (issue #420 review of aa0b25e).
test("a cancel reports the work tree change the command made before it", async () => {
  const cwd = await repo();
  const controller = new AbortController();
  const pending = runTestCmd({
    command: node("require('fs').writeFileSync('early.txt', 'x'); setTimeout(() => {}, 60000)"),
    cwd,
    signal: controller.signal,
  });
  const outcome = pending.catch((err) => err);
  const deadline = Date.now() + 10_000;
  while (!(await readFile(join(cwd, "early.txt"), "utf8").catch(() => null))) {
    expect(Date.now() < deadline, "the command never wrote its file").toBe(true);
    await delay(50);
  }
  controller.abort();
  const error = await outcome;
  expect(error.isCanceled).toBe(true);
  expect(error.testRun.summary).toContain("an orphan that left it can survive");
  expect(error.testRun).toMatchObject({
    status: "canceled",
    exitCode: null,
    workTreeChanged: true,
    changedPaths: ["early.txt"],
  });
}, 20_000);

// Usefulness: verifies an output far over the capture window is cut to the tail,
// keeps the end of the output, and reports the cut, so a noisy suite cannot
// exhaust memory or the reviewer prompt (issue #420).
test("an output over the cap is cut to its tail", async () => {
  const cwd = await repo();
  const run = await runTestCmd({
    command: node("for (let i = 0; i < 20000; i++) console.log('line ' + i)"),
    cwd,
  });
  expect(run.status).toBe("pass");
  expect(run.truncated).toBe(true);
  expect(run.outputBytes).toBeGreaterThan(200_000);
  expect(run.tail.length).toBeLessThanOrEqual(TAIL_CHARS);
  expect(run.tail.trimEnd().endsWith("line 19999")).toBe(true);
  expect(run.tail).not.toContain("line 0\n");
});

// Usefulness: issue #2793 prints the stored tail, so neither cut of the output may start it with
// part of a character. The first command reaches the character cut, the second the byte window.
test("a cut tail starts on a whole character", async () => {
  const cwd = await repo();
  const paired = await runTestCmd({
    command: node("process.stdout.write('\\u{1f600}'.repeat(100)+'x'.repeat(8191))"),
    cwd,
  });
  expect(paired.tail).toBe("x".repeat(TAIL_CHARS - 1));
  const wide = await runTestCmd({
    command: node("process.stdout.write('\\u4e2d'.repeat(7000))"),
    cwd,
  });
  expect(wide.tail).toBe("\u4e2d".repeat(5461));
});

// Usefulness: verifies a command that writes to the work tree is reported with
// the changed paths, a created file and an edited tracked file alike, so the
// writes do not silently become the reviewer baseline (issue #420).
test("a command that changes the work tree reports the changed paths", async () => {
  const cwd = await repo();
  const run = await runTestCmd({
    command: node(
      "const fs = require('fs'); fs.writeFileSync('new.txt', 'x'); fs.appendFileSync('init.txt', 'y')",
    ),
    cwd,
  });
  expect(run).toMatchObject({ status: "pass", workTreeChanged: true, changedCount: 2 });
  expect(run.changedPaths).toEqual(["init.txt", "new.txt"]);
});

// Usefulness: verifies a command that leaves the work tree as it found it
// reports no change, so the report is not noise on every run (issue #420).
test("a command that leaves the work tree alone reports no change", async () => {
  const cwd = await repo();
  const run = await runTestCmd({ command: node("console.log('ok')"), cwd });
  expect(run).toMatchObject({ workTreeChanged: false, changedPaths: [], changedCount: 0 });
});

// Usefulness: verifies the value of a secret-named environment variable never
// reaches the tail or the reported command, because the tail goes to a model and
// a transcript (issue #420).
test("a secret-named environment value is redacted from the tail and the command", async () => {
  const cwd = await repo();
  process.env.TEST_CMD_PROBE_TOKEN = "probe-secret-value-123";
  try {
    const run = await runTestCmd({
      command: node("console.log(process.env.TEST_CMD_PROBE_TOKEN)"),
      cwd,
    });
    expect(run.tail).toContain("[redacted:TEST_CMD_PROBE_TOKEN]");
    expect(run.tail).not.toContain("probe-secret-value-123");
    const inline = await runTestCmd({
      command: `${node("console.log('x')")} probe-secret-value-123`,
      cwd,
    });
    expect(inline.command).not.toContain("probe-secret-value-123");
  } finally {
    delete process.env.TEST_CMD_PROBE_TOKEN;
  }
});

// Runs `command`, waits for `beforeAbort`, then aborts. The abort and the wait for the settled
// run happen on every path, so a failed wait never leaves a live command for the cleanup hooks.
async function abortAfter(command, cwd, beforeAbort) {
  const controller = new AbortController();
  const settled = runTestCmd({ command, cwd, signal: controller.signal }).then(
    () => null,
    (error) => error,
  );
  try {
    await beforeAbort();
  } finally {
    controller.abort();
    await settled;
  }
  return settled;
}

// Timeout for the two abort-signal tests. Windows, local, 5 runs of each test, repo setup included:
// the start-wait test took 0.9-1.5 s and the startup-abort test 0.9-1.2 s. On windows-latest, run
// 38196966644 attempts 1-3, the start-wait test alone took 959, 1402, and 999 ms. The failure of
// run 38160795603 (25.5 s, `Hook timed out` after it) came with an 18 s gap in the runner log,
// not with one measured slow step. The explicit timeout leaves room for load without raising the
// suite default.
const ABORT_CANCEL_TEST_TIMEOUT_MS = 45_000;

// Usefulness: verifies a canceled run throws a cancel the caller already handles and kills the
// command it was running (issue #420). The abort waits for the command to record its pid, so it
// lands on a live command, not on one that the shell still starts (issue #759).
test(
  "an abort signal cancels a started command",
  async () => {
    const cwd = await repo();
    const { command, pidFiles } = await hangingTree({});
    const error = await abortAfter(command, cwd, () => waitForPidFiles([pidFiles[0]]));
    expect(error).toMatchObject({ isCanceled: true });
  },
  ABORT_CANCEL_TEST_TIMEOUT_MS,
);

// Usefulness: verifies an abort that lands before the command runs its own code is a cancel too
// (issue #420, issue #759, issue #770). The old fixed delay reached that case only by chance.
// The command is `gate && command`, and only the command step writes the marker. The gate exits 0
// only when the test writes the release file, which this test never does, and its 5 s bound ends it
// with code 1, so the command step cannot start. The test aborts once the gate recorded its pid. A
// kill that does not happen lets the bound end the gate, which writes `gate-expired.txt` and fails the test.
// Windows check, 2026-10-17, Windows 11 Pro 10.0.26220, Node v26.8.1 (issue #709): with the kill in the
// abort handler disabled, the test failed at the `gate-expired.txt` line:
// `promise resolved "''" instead of rejecting`. After the test, no process ran from `steps.js` or from
// the test directory. The gate had ended itself at its 5 s bound, so the check does not show a leaked gate.
// Windows check, 2026-12-26, Windows 11 10.0.26320.10270, Node v27.0.0-alpha.0.5.0, commit 9326cac3
// (issue #709): a temporary copy had a 120 s gate bound and no `subprocess.kill` call in `requestKill`.
// In 3 of 3 runs, the test failed by its 45 s timeout, then an `afterAll` hook timed out. No assertion
// failed, and `runTestCmd` did not return before the test timeout. After the test process ended, the
// process list showed the gate still live.
// Control, the same 120 s bound with the kill in place: 3 of 3 runs passed, and no process named the
// test directory.
test(
  "an abort signal during the command startup kills the command",
  async () => {
    const cwd = await repo();
    const dir = await tempDir("test-cmd-startup-abort-");
    const gated = join(dir, "gate.pid");
    const release = join(dir, "gate-release.txt");
    const expired = join(dir, "gate-expired.txt");
    const marker = join(dir, "command-ran.txt");
    const script = join(dir, "steps.js");
    await writeFile(
      script,
      `const fs = require("fs");
if (process.argv[2] === "gate") {
  fs.writeFileSync(${JSON.stringify(gated)}, String(process.pid));
  const deadline = Date.now() + 5000;
  setInterval(() => {
    if (fs.existsSync(${JSON.stringify(release)})) {
      process.exit(0);
    }
    if (Date.now() >= deadline) {
      fs.writeFileSync(${JSON.stringify(expired)}, "");
      process.exit(1);
    }
  }, 20);
} else {
  fs.writeFileSync(${JSON.stringify(marker)}, "");
}
`,
    );
    const command = `node "${script}" gate && node "${script}" command`;
    const error = await abortAfter(command, cwd, () => waitForPidFiles([gated]));
    expect(error).toMatchObject({ isCanceled: true });
    await expect(readFile(expired, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(marker, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  },
  ABORT_CANCEL_TEST_TIMEOUT_MS,
);

// Usefulness: verifies the Windows behavior that ADR 0017 records (issue #497): `process.env` holds one
// slot for the names `Probe497_Token` and `probe497_token`, so the value of that slot is redacted in the
// command text, an error text, and a log line, under the one name that the OS reports. POSIX keeps two
// variables, so this check does not apply there.
test.skipIf(process.platform !== "win32")(
  "one Windows environment slot under two name casings is redacted under one name",
  () => {
    const value = "synthetic-casing-value-0001";
    const text = `run ${value} then ${value}`;
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    process.env.Probe497_Token = value;
    process.env.probe497_token = value;
    try {
      const names = Object.keys(process.env).filter((k) => k.toLowerCase() === "probe497_token");
      expect(names).toEqual(["Probe497_Token"]);
      const logged = (logInfo(text), logSpy.mock.calls.flat().join(""));
      for (const shown of [redactAndClean(text), readableErrorText(new Error(text)), logged]) {
        expect(shown).not.toContain(value);
        expect(shown.match(/\[redacted:[^\]]*\]/g)).toEqual([
          "[redacted:Probe497_Token]",
          "[redacted:Probe497_Token]",
        ]);
      }
    } finally {
      delete process.env.Probe497_Token;
      logSpy.mockRestore();
    }
  },
);

// Usefulness: verifies the command text path cannot rebuild a value when it removes a control character
// that sat inside the value (issue #521, ADR 0017): redaction runs again after the cleanup.
test("the command text does not rebuild a value after control characters are removed", () => {
  process.env.TEST_CMD_PROBE_TOKEN = "abcdefgh";
  try {
    expect(redactAndClean("run abcd\u0001efgh now")).not.toContain("abcdefgh");
  } finally {
    delete process.env.TEST_CMD_PROBE_TOKEN;
  }
});

// Usefulness: verifies the tail path has the same guarantee as the command text path (issue #521).
test("the tail does not rebuild a value after control characters are removed", async () => {
  const cwd = await repo();
  process.env.TEST_CMD_PROBE_TOKEN = "abcdefgh";
  try {
    const run = await runTestCmd({
      command: node("process.stdout.write('abcd' + String.fromCharCode(1) + 'efgh')"),
      cwd,
    });
    expect(run.tail).not.toContain("abcdefgh");
  } finally {
    delete process.env.TEST_CMD_PROBE_TOKEN;
  }
});

// Usefulness: requirement #2722 mode guard: the mode of a dirty file must be equal before the command, after it, and at the review.
test.skipIf(process.platform === "win32")(
  "a passing run replaces no run when a dirty file mode differs at one of the three points",
  async () => {
    const cwd = await repo();
    const file = join(cwd, "a.txt");
    await writeFile(file, "dirty");
    // Runs `command`, applies `after`, then reviews the tree.
    const covers = async (command, after = async () => {}) => {
      const run = await runTestCmd({ command, cwd });
      expect(run.status).toBe("pass");
      await after();
      reportLateChangedPaths(run, await snapshot(cwd));
      const covered = testRunCoversState(run);
      await chmod(file, 0o644);
      return covered;
    };
    const setMode = node("require('fs').chmodSync('a.txt', 0o755)");

    expect(await covers(node("0"))).toBe(true);
    expect(await covers(setMode, () => chmod(file, 0o644))).toBe(false);
    expect(await covers(node("0"), () => chmod(file, 0o755))).toBe(false);
  },
);
