import { spawn } from "node:child_process";
import { EventEmitter, getEventListeners, once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from "vite-plus/test";

import { runSetup } from "../../src/batch/worker.mjs";
import { exec } from "../../src/lib/exec.mjs";
import { runTestCmd } from "../../src/lib/test-cmd.mjs";
import {
  endWindowsTurn,
  spawnTurnEndHelper,
  trustedMsysInstall,
} from "../../src/lib/windows-turn-end.mjs";
import { removePath } from "../fs-helpers.mjs";
import { createTempRepo } from "../git-helpers.mjs";

const OWNER = process.pid;
const ROOT = 100;
// Creation times are 100 ns ticks, so each step is far past the 1 microsecond tolerance.
const at = (second) => BigInt(second) * 10_000_000n;
const win = (pid, ppid, second, image = "") => ({ pid, ppid, created: at(second), image });
const row = (w, m, pp = 1, g = m) => ({ w, m, pp, g });
const table = (...rows) => new Map(rows.map((entry) => [entry.pid, entry]));
const install = { root: "C:\\Git", ps: "C:\\Git\\usr\\bin\\ps.exe" };

// The root (100, a node process) starts an outer shell (200) through an intact Windows link. The
// inner shell (300) and the command (400) keep only their MSYS parent links.
const nested = () => table(win(ROOT, OWNER, 1), win(200, ROOT, 2), win(300, 9, 3), win(400, 8, 4));
const nestedMsys = () => [row(200, 20), row(300, 30, 20, 20), row(400, 40, 30, 20)];

// A helper double over one Windows table and one MSYS table.
function fakeHelper({ windows = nested(), msys = nestedMsys(), starts, ...overrides } = {}) {
  const ended = [];
  const calls = [];
  const helper = {
    ended,
    calls,
    windows: async () => windows,
    msys: async () => msys,
    pin: async (pid) => ({ state: "held", start: starts?.[pid] ?? windows.get(pid)?.created }),
    taskkill: async (pid) => {
      calls.push(`taskkill ${pid}`);
      return 0;
    },
    end: async (pid) => {
      ended.push(pid);
      return "ended";
    },
    exited: async () => false,
    close: vi.fn(),
    ...overrides,
  };
  return helper;
}

const run = (helper, options = {}) =>
  endWindowsTurn({
    rootPid: ROOT,
    cwd: "C:\\work",
    label: "claude",
    isLive: () => true,
    findInstall: () => install,
    openHelper: () => helper,
    record: () => {},
    ...options,
  });

let warnings;
beforeEach(() => {
  warnings = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());
const warned = () => warnings.mock.calls.map(([line]) => line).filter((l) => l.includes("warn:"));
const settled = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// The exact line of one pid warning of a step with the label of `run`.
const pidLine = (text) => `[agent-loop] warn: claude: process tree end: ${text}`;
const UNPROVEN =
  "may belong to the turn, not ended by its link (process group, no creation time, or a parent that is not held), pids";

// Usefulness: a reused parent pid must not adopt an older, foreign process.
test("ends no process that is older than the process that links it", async () => {
  const windows = table(win(ROOT, OWNER, 5), win(200, ROOT, 1), win(300, ROOT, 6), win(400, 9, 2));
  const helper = fakeHelper({ windows, msys: [row(300, 30), row(400, 40, 30, 30)] });
  await run(helper);
  expect(helper.ended).toEqual([ROOT, 300]);
  expect(warned()).toEqual([]);
});

// Usefulness: the issue case. The shell must end before its command, or it runs the next step.
test("ends shells before their commands, after the tree kill", async () => {
  const helper = fakeHelper();
  await run(helper);
  expect(helper.calls).toEqual(["taskkill 100"]);
  expect(helper.ended).toEqual([ROOT, 200, 300, 400]);
  expect(helper.close).toHaveBeenCalled();
});

// Usefulness: `ps` lists rows in no useful order, and a shell that outlives its command for one
// moment runs its next step, so the end order must follow the parent links, not the table.
test("ends a shell before its command when the table lists the command first", async () => {
  const [outer, inner, command] = nestedMsys();
  const helper = fakeHelper({ msys: [command, inner, outer] });
  await run(helper);
  expect(helper.ended).toEqual([ROOT, 200, 300, 400]);
});

// Usefulness: a pid reused between the table read and the handle describes another process, so
// neither a Windows nor an MSYS link leaves it. Its children are named, and an older row is not.
test("takes no child of a pid that changed between the table and the pin", async () => {
  const windows = nested()
    .set(450, win(450, 300, 5))
    .set(451, win(451, 300, 1));
  const helper = fakeHelper({ windows, starts: { 300: at(99) } });
  await run(helper);
  expect(helper.ended).toEqual([ROOT, 200]);
  expect(warned()).toEqual([pidLine(`${UNPROVEN}: 450, 400`)]);
});

// Usefulness: a Git Bash command of another loop is in the same MSYS table and must survive.
test("does not end an MSYS process with no link to the tree", async () => {
  const windows = nested().set(900, win(900, 1, 3));
  const helper = fakeHelper({ windows, msys: [...nestedMsys(), row(900, 90)] });
  await run(helper);
  expect(helper.ended).not.toContain(900);
});

// Usefulness: an MSYS pid can be reused while an old group member lives, so a group proves no
// ownership: an orphan and an unrelated member look the same. Such a process is named, not ended,
// and nothing is reached through it. A member older than the leader is not named.
test("names and does not end a process that only its group links", async () => {
  const windows = nested()
    .set(500, win(500, 7, 5))
    .set(501, win(501, 7, 6))
    .set(502, win(502, 7, 1));
  const msys = [...nestedMsys(), row(500, 50, 1, 20), row(501, 51, 50, 50), row(502, 52, 1, 20)];
  const helper = fakeHelper({ windows, msys });
  await run(helper);
  expect(helper.ended).toEqual([ROOT, 200, 300, 400]);
  expect(warned()).toEqual([expect.stringMatching(/may belong to the turn.*: 500$/)]);
});

// Usefulness: without a creation time no link is proven, for a row that started after the Windows
// read or one with no readable time. It is named, not ended, and nothing is reached through it.
test("names and does not end an MSYS child with no readable creation time", async () => {
  const windows = nested()
    .set(601, { ...win(601, 7, 0), created: 0n })
    .set(602, win(602, 7, 9));
  const msys = [...nestedMsys(), row(600, 60, 30), row(601, 61, 30), row(602, 62, 60)];
  const helper = fakeHelper({ windows, msys });
  await run(helper);
  expect(helper.ended).toEqual([ROOT, 200, 300, 400]);
  expect(warned()).toEqual([expect.stringMatching(/may belong to the turn.*: 600, 601$/)]);
});

// Usefulness: a pid that no end reached is not known to live, so the warning must not say it does.
test("says of an unreadable process only that its end is not known", async () => {
  const helper = fakeHelper();
  const { pin } = helper;
  helper.pin = async (pid) => (pid === 400 ? { state: "denied" } : pin(pid));
  await run(helper);
  expect(warned()).toEqual([pidLine("pids not known to have ended: 400")]);
});

// Usefulness: a helper that starts past the deadline must get no command.
test("asks nothing of a helper that started after the deadline", async () => {
  const windows = vi.fn(async () => nested());
  const helper = fakeHelper({ windows });
  const openHelper = () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
    return helper;
  };
  await run(helper, { openHelper });
  expect(windows).not.toHaveBeenCalled();
  expect(warned()).toEqual([expect.stringContaining("no result within")]);
});

// Usefulness: a step that ran past its deadline must say so, also when the last end was the late one.
test("warns when the last end answers after the deadline", async () => {
  const helper = fakeHelper();
  helper.end = async (pid) => {
    if (pid === 400) vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
    return "ended";
  };
  await run(helper);
  expect(warned()).toEqual([expect.stringContaining("no result within")]);
});

// Usefulness: an error text of a spawn or a stream can hold a path of an environment value.
test("prints only the code of a spawn failure", async () => {
  const openHelper = () => {
    const error = new Error("spawn C:\\SecretRoot\\powershell.exe ENOENT");
    throw Object.assign(error, { code: "ENOENT" });
  };
  await run(undefined, { openHelper });
  expect(warned()).toEqual([expect.stringContaining("(error ENOENT)")]);
  expect(warned().join()).not.toContain("SecretRoot");
});

// Usefulness: acceptance item 2, a command that survives is named.
test("names a held pid that the end call did not end", async () => {
  const helper = fakeHelper({ end: async (pid) => (pid === 400 ? "failed" : "ended") });
  await run(helper);
  expect(warned()).toEqual([pidLine("pids not ended: 400")]);
});

// Usefulness: a shell of another MSYS install is outside the step, so the operator must learn of it.
// A pid whose pin found no process or another creation time can name a different process by now.
test("names only a held shell whose image is outside the trusted install", async () => {
  const image = "D:\\msys64\\usr\\bin\\bash.exe";
  const [held, gone, changed] = [200, 300, 400].map((pid) => win(pid, ROOT, 2, image));
  const helper = fakeHelper({ windows: table(win(ROOT, OWNER, 1), held, gone, changed), msys: [] });
  const { pin } = helper;
  const answers = { 300: { state: "gone" }, 400: { state: "held", start: at(99) } };
  helper.pin = async (pid) => answers[pid] ?? pin(pid);
  await run(helper);
  expect(warned()).toEqual([
    pidLine("shell of another MSYS install, its commands are not covered, pids: 200"),
  ]);
});

// Usefulness: a step that gives up leaves the orphans to nobody, so the operator must get one line
// with the reason; a child that ended during the read can also leave a pid that another holds.
test.each([
  ["the child exited during the first read", { isLive: () => false }, {}],
  ["no root row of this runtime", {}, { windows: nested().set(ROOT, win(ROOT, 5, 1)) }],
  ["no root row of this runtime", {}, { windows: table(win(200, ROOT, 2)) }],
  [
    "the root process 100 was not pinned",
    {},
    { pin: async (pid) => (pid === ROOT ? { state: "denied" } : { state: "held", start: at(1) }) },
  ],
])("warns once with the reason and kills nothing when %s", async (reason, options, overrides) => {
  const helper = fakeHelper(overrides);
  await run(helper, options);
  expect(warned().filter((line) => line.includes("using the tree kill"))).toEqual([
    expect.stringContaining(reason),
  ]);
  expect([...helper.calls, ...helper.ended]).toEqual([]);
});

// Usefulness: once the root is held, its links are proven, so a child that ends by itself must not
// leave the held orphans alive. Only the tree kill of its pid is skipped.
test("ends the held processes when the child exits after the root pin", async () => {
  let live = true;
  const helper = fakeHelper();
  const { pin } = helper;
  helper.pin = async (pid) => {
    if (pid === 200) live = false;
    return pin(pid);
  };
  await run(helper, { isLive: () => live });
  expect(helper.calls).toEqual([]);
  expect(helper.ended).toEqual([ROOT, 200, 300, 400]);
  expect(warned()).toEqual([]);
});

// Usefulness: a walk from a root that is not held with its creation time starts at a pid that can
// name another process, whether the child still runs or not.
test.each(
  [
    ["gone", { state: "gone" }],
    ["denied", { state: "denied" }],
    ["another process", { state: "held", start: at(99) }],
    ["without a creation time", { state: "held", start: at(1) }, 0n],
  ].flatMap((entry) => [
    [...entry.slice(0, 2), entry[2], true],
    [...entry.slice(0, 2), entry[2], false],
  ]),
)("gives up with one warning when the root pin is %s", async (name, answer, created, stays) => {
  let live = true;
  const windows = nested();
  if (created !== undefined) windows.set(ROOT, { ...windows.get(ROOT), created });
  const helper = fakeHelper({ windows });
  const { pin } = helper;
  helper.pin = async (pid) => {
    if (pid !== ROOT) return pin(pid);
    live = stays;
    return answer;
  };
  await run(helper, { isLive: () => live });
  expect(warned().filter((line) => line.includes("using the tree kill"))).toEqual([
    expect.stringContaining("the root process 100 was not pinned"),
  ]);
  expect([...helper.calls, ...helper.ended]).toEqual([]);
});

// The root links a shell (200), its Windows child (210), and by MSYS a shell (300) with a Windows
// child (310). Only the root, 200, and 210 hang on an unbroken chain of Windows parents.
const mixed = () =>
  nested()
    .set(210, win(210, 200, 3))
    .set(310, win(310, 300, 5));

// Usefulness: after a `taskkill` that failed, the present kill still walks from the root, so a shell
// that it can reach must stay as the link to its children. Only the rest ends here.
test.each([1, 255, "ENOENT", "SIGTERM"])(
  "leaves the Windows-linked processes to the tree kill after a taskkill status %s",
  async (status) => {
    const helper = fakeHelper({ windows: mixed(), taskkill: async () => status });
    await run(helper);
    expect(helper.ended).toEqual([300, 310, 400]);
    expect(warned()).toEqual([
      expect.stringContaining("pids not known to have ended: 100, 200, 210"),
    ]);
  },
);

// Usefulness: a status of 0 or 128 leaves no tree, and a failed status can follow a tree that did
// end; the tree kill can then not walk from a gone process, so nothing may be left to it.
test.each([
  ["status 0", 0, [], [ROOT, 200, 210, 300, 400, 310]],
  ["status 128", 128, [], [ROOT, 200, 210, 300, 400, 310]],
  ["a gone root", 255, [ROOT], [ROOT, 200, 210, 300, 400, 310]],
  ["a gone link", 255, [200], [200, 210, 300, 400, 310]],
])("leaves no orphan after %s", async (_, status, gone, ended) => {
  const exited = async (pid) => gone.includes(pid);
  const helper = fakeHelper({ windows: mixed(), taskkill: async () => status, exited });
  await run(helper);
  expect(helper.ended.toSorted((a, b) => a - b)).toEqual(ended.toSorted((a, b) => a - b));
});

// Usefulness: an MSYS row of the root can order another process first, and the root is still killed.
test("kills the tree of the root when an MSYS row orders another process before it", async () => {
  const helper = fakeHelper({ msys: [row(ROOT, 10, 20), ...nestedMsys()] });
  await run(helper);
  expect(helper.calls).toEqual(["taskkill 100"]);
});

/** A helper over a fake PowerShell child. `runFile` stands in for the run of `taskkill`. */
function helperOver(runFile, systemRoot = "C:\\Windows") {
  const shell = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    kill: vi.fn(),
    unref: () => {},
  });
  const helper = spawnTurnEndHelper({
    ps: "C:\\Git\\usr\\bin\\ps.exe",
    deadline: Date.now() + 5000,
    env: { SystemRoot: systemRoot },
    spawnProcess: () => shell,
    ...(runFile && { runFile }),
  });
  onTestFinished(() => helper.close());
  return { helper, shell };
}

// Usefulness: the helper handle keeps the pid of the root from reuse, so a `taskkill` must not
// outlive the helper, whether the step closes it or it ends by itself.
test.each([
  ["the step closes the helper", ({ helper }) => helper.close()],
  ["the helper ends by itself", ({ shell }) => shell.emit("exit", 1)],
])("ends a running taskkill when %s", (_, end) => {
  const running = { kill: vi.fn() };
  const fake = helperOver(() => running);
  fake.helper.taskkill(ROOT).catch(() => {});
  end(fake);
  expect(running.kill).toHaveBeenCalled();
});

// Usefulness: a `taskkill` with an error code, or one that never starts, must give the record a
// status and let the step go on.
test.each([
  ["an exit code", (_, __, ___, done) => done(Object.assign(new Error("x"), { code: 128 })), 128],
  ["no program to start", undefined, "ENOENT"],
])("reports a taskkill that gives %s", async (_, runFile, status) => {
  const { helper } = helperOver(runFile, "C:\\no-such-windows-directory");
  await expect(helper.taskkill(ROOT)).resolves.toBe(status);
});

// Usefulness: a broken output pipe must end the step at once, not at the deadline, and must not
// crash the runtime.
test("falls back with one warning after an error of the helper output", async () => {
  const { helper, shell } = helperOver(() => ({ kill: vi.fn() }));
  const broken = Object.assign(new Error("read C:\\SecretRoot"), { code: "EPIPE" });
  shell.stdin.once("data", () => shell.stdout.destroy(broken));
  await run(helper, { deadlineMs: 2000 });
  expect(warned()).toEqual([expect.stringContaining("(error EPIPE)")]);
});

// Usefulness: a lookup on a slow `PATH` entry must not start a step that the deadline gave up.
test("opens no helper when the lookup ends after the deadline", async () => {
  const lookup = Promise.withResolvers();
  const openHelper = vi.fn();
  await run(undefined, { findInstall: () => lookup.promise, openHelper, deadlineMs: 20 });
  lookup.resolve(install);
  await settled(20);
  expect(openHelper).not.toHaveBeenCalled();
  expect(warned()).toEqual([expect.stringContaining("no result within")]);
});

// Usefulness: a stage that answers after the deadline must not lead to a later kill.
test("kills nothing after a stage that answers past the deadline", async () => {
  const helper = fakeHelper();
  const { pin } = helper;
  helper.pin = async (pid) => {
    await settled(40);
    return pin(pid);
  };
  await run(helper, { deadlineMs: 20 });
  await settled(250);
  expect([...helper.calls, ...helper.ended]).toEqual([]);
});

// Requirement: a forced cancel ends a running step at once, and a late stage then ends nothing.
test("gives up on a forced signal and kills nothing after a late stage", async () => {
  const pinned = Promise.withResolvers();
  onTestFinished(() => pinned.resolve());
  const helper = fakeHelper();
  const { pin } = helper;
  helper.pin = async (pid) => {
    await pinned.promise;
    return pin(pid);
  };
  const force = new AbortController();
  const step = run(helper, { forceSignal: force.signal }).then(() => "gave up");
  await settled(20);
  force.abort();
  expect(await Promise.race([step, settled(500)])).toBe("gave up");
  expect(helper.close).toHaveBeenCalled();
  pinned.resolve();
  await settled(20);
  expect([...helper.calls, ...helper.ended]).toEqual([]);
  expect(warned()).toEqual([expect.stringContaining("(a forced cancel ended it)")]);
});

// Requirement: a step that ends leaves no listener on the forced signal, which outlives many steps.
test("removes its listener of the forced signal", async () => {
  const force = new AbortController();
  await run(fakeHelper(), { forceSignal: force.signal });
  expect(getEventListeners(force.signal, "abort")).toEqual([]);
});

// Usefulness: every failure must reach the present kill at once, with one line for the operator.
test.each([
  ["a failed read", { windows: async () => Promise.reject(new Error("read failed")) }, undefined],
  ["a late read", { msys: () => new Promise(() => {}) }, 20],
  ["a helper crash", { pin: async () => Promise.reject(new Error("helper exited")) }, undefined],
])("returns with one warning after %s", async (_, overrides, deadlineMs) => {
  const helper = fakeHelper(overrides);
  await run(helper, deadlineMs && { deadlineMs });
  expect(warned()).toEqual([expect.stringContaining("using the tree kill")]);
  expect(helper.close).toHaveBeenCalled();
  expect(helper.ended).toEqual([]);
});

// Usefulness: without a trusted `ps` no helper starts, so no untrusted program can stand in.
test("opens no helper and warns when no trusted ps is found", async () => {
  const openHelper = vi.fn();
  await run(undefined, { findInstall: () => null, openHelper });
  expect(openHelper).not.toHaveBeenCalled();
  expect(warned()).toEqual([expect.stringContaining("no trusted")]);
});

/** `trustedMsysInstall` over a file set, with `C:\\repo` as the only work tree. */
function lookup(cwd, path, files, canonical = async (value) => value) {
  return trustedMsysInstall({
    cwd,
    env: { Path: path },
    isFile: async (file) => files.includes(file),
    exists: async (file) => file.toLowerCase() === "c:\\repo\\.git",
    canonical,
  });
}
const gitFiles = (root, git = `${root}\\cmd\\git.exe`) => [git, `${root}\\usr\\bin\\ps.exe`];

// Usefulness: only the real Git program names the install, so a `git.com`, a shim, or a program of
// a relative entry cannot choose the `ps` that runs.
test("takes the ps of the first git.exe on an absolute PATH entry", async () => {
  const path = 'tools;\\rooted;C:\\Com;"C:\\Git\\ucrt64\\bin"';
  const files = [
    "tools\\git.exe",
    "\\rooted\\git.exe",
    "C:\\Com\\git.com",
    "C:\\Com\\git.cmd",
    ...gitFiles("C:\\Git", "C:\\Git\\ucrt64\\bin\\git.exe"),
  ];
  expect(await lookup("C:\\work", path, files)).toEqual({
    root: "C:\\Git",
    ps: "C:\\Git\\usr\\bin\\ps.exe",
  });
});

// Usefulness: `ps` runs outside any sandbox of the turn, so a file the turn can write is refused,
// from any directory of the work tree and with a short name or another letter case.
test.each([
  ["a subdirectory of the work tree", "C:\\repo\\sub\\deep", "C:\\repo\\Git"],
  ["another spelling", "C:\\users\\RUNNERADMIN\\WT", "C:\\Users\\RUNNER~1\\wt\\Git"],
])("refuses a Git install inside the work tree, from %s", async (_, cwd, root) => {
  const long = async (path) => path.replace("RUNNER~1", "runneradmin");
  expect(await lookup(cwd, `${root}\\cmd`, gitFiles(root), long)).toBeNull();
});

// Usefulness: acceptance items 1 and 3 on real processes. A double cannot show that MSYS leaves a
// command with a dead Windows parent, or that a handle of the helper ends it, so this runs one
// Git Bash tree under a node root and one unrelated Git Bash command.
describe.skipIf(process.platform !== "win32")("real Git Bash tree", () => {
  test("a canceled turn runs no next step of a nested shell and spares another command", async () => {
    const install = await trustedMsysInstall({ cwd: process.cwd() });
    const bash = join(install.root, "bin", "bash.exe");
    const dir = await mkdtemp(join(tmpdir(), "turn-end-"));
    const [fixture, ready, release, next, other] = ["", "ready", "release", "next", "other"].map(
      (name) => join(dir, name).replaceAll("\\", "/"),
    );
    const controller = new AbortController();
    let turn;
    let bystanderDone;
    // Runs after a pass, a failed assertion, or a test timeout. A shell that survived leaves its
    // loop, and both commands end before their directory goes. No shell is killed, because a kill
    // leaves its `sleep` alive. The time limit covers the 10 s give-up of `exec` and the whole loop
    // of the unrelated shell, which runs when the release write fails.
    onTestFinished(async () => {
      try {
        await writeFile(release, "");
      } finally {
        controller.abort();
        await turn;
        await bystanderDone;
        await rm(dir, { recursive: true, force: true });
      }
    }, 60_000);
    // Waits for the release file while the directory stays, for at most 100 rounds of 0.2 s.
    const untilReleased = `for i in {1..100}; do [ -e '${release}' ] || ! [ -d '${fixture}' ] && break; sleep 0.2; done`;
    const script = `require("child_process").spawn(${JSON.stringify(bash)}, ["-c", process.argv[1]], { stdio: "ignore" }); setTimeout(() => {}, 30000)`;
    const turnArgs = [
      "-e",
      script,
      `bash -c "echo x > '${ready}'; ${untilReleased}; echo x > '${next}'"; true`,
    ];
    const options = { signal: controller.signal, windowsTurnEnd: true, cwd: dir };
    turn = exec(process.execPath, turnArgs, options).catch((error) => error);
    const bystander = spawn(bash, ["-c", `${untilReleased}; sleep 1; echo x > '${other}'`], {
      stdio: "ignore",
    });
    // `close` also follows a failed spawn, and `once` rejects with the error of that spawn.
    bystanderDone = new Promise((resolve) => bystander.once("close", resolve));
    await once(bystander, "spawn");
    // The cancel follows the start of the nested shell, so the orphan case is in place.
    for (let round = 0; round < 200 && !existsSync(ready); round += 1) await settled(50);
    expect(existsSync(ready)).toBe(true);
    controller.abort();
    expect((await turn).isCanceled).toBe(true);
    // The bystander writes 1 s after the release, so a surviving command has written first.
    await writeFile(release, "");
    await bystanderDone;
    expect(existsSync(other)).toBe(true);
    expect(existsSync(next)).toBe(false);
  });
});

// The two runtime commands that run the step through `execBounded` (ADR 0367). The release file
// stays under test control. A shell that survives waits for it, for at most 300 rounds, before
// its next step.
describe.skipIf(process.platform !== "win32")("real Git Bash tree of a runtime command", () => {
  // Usefulness: covers the step for both runtime commands on a real `cmd.exe` tree.
  test.each([
    ["test command", "timeout"],
    ["setup command", "cancel"],
  ])(
    "a %s runs no next step of a nested shell after a %s",
    async (kind, trigger) => {
      const install = await trustedMsysInstall({ cwd: process.cwd() });
      const bash = join(install.root, "bin", "bash.exe");
      const cwd = await createTempRepo();
      const dir = await mkdtemp(join(tmpdir(), "command-end-"));
      const [fixture, ready, release, next, other, script] = [
        "",
        "ready",
        "release",
        "next",
        "other",
        "turn.sh",
      ].map((name) => join(dir, name).replaceAll("\\", "/"));
      const controller = new AbortController();
      let settledCall;
      let bystanderDone;
      // Runs after a pass, a failed assertion, or a test timeout. A shell that survived leaves its
      // loop, and both calls settle before the directories go.
      onTestFinished(async () => {
        try {
          await writeFile(release, "");
        } finally {
          controller.abort();
          // A rejected call must not skip the other waits or the restore.
          await Promise.allSettled([settledCall, bystanderDone]);
          vi.unstubAllEnvs();
          await removePath(dir);
          await removePath(cwd);
        }
      }, 60_000);
      vi.stubEnv("AGENT_LOOP_TEST_SLOTS_ROOT", join(dir, "slots"));
      vi.stubEnv("AGENT_LOOP_TEST_SLOTS", "1");
      vi.stubEnv("AGENT_LOOP_TEST_SLOT_HELD", undefined);
      // Waits until the release file exists or the directory is gone, for at most 300 rounds of 0.2 s.
      const untilReleased = `for i in {1..300}; do [ -e '${release}' ] || ! [ -d '${fixture}' ] && break; sleep 0.2; done`;
      await writeFile(
        script,
        `bash -c "echo x > '${ready}'; ${untilReleased}; echo x > '${next}'"; true\n`,
      );
      // A batch file holds the quoted Git Bash path, so both commands get the same `cmd.exe` text.
      await writeFile(join(cwd, "turn.cmd"), `@"${bash}" "${script}"\r\n`);
      const command = ".\\turn.cmd";
      const timeoutSeconds = trigger === "timeout" ? 10 : 60;
      const { signal } = controller;
      settledCall =
        kind === "test command"
          ? runTestCmd({ command, cwd, timeoutSeconds, signal }).catch((error) => error.testRun)
          : runSetup({ command, workTree: cwd, timeoutSeconds, signal });
      const bystander = spawn(bash, ["-c", `${untilReleased}; sleep 1; echo x > '${other}'`], {
        stdio: "ignore",
      });
      // `close` also follows a failed spawn, and `once` rejects with the error of that spawn.
      bystanderDone = new Promise((resolve) => bystander.once("close", resolve));
      await once(bystander, "spawn");
      for (let round = 0; round < 400 && !existsSync(ready); round += 1) await settled(50);
      expect(existsSync(ready)).toBe(true);
      if (trigger === "cancel") controller.abort();
      const result = await settledCall;
      const timedOut = trigger === "timeout";
      expect(result).toMatchObject(
        kind === "test command"
          ? { status: timedOut ? "timed-out" : "canceled", exitCode: null, timedOut }
          : { ok: false, timedOut, isCanceled: !timedOut },
      );
      // The bystander writes 1 s after the release, which gives a surviving command time to write.
      await writeFile(release, "");
      await bystanderDone;
      expect(existsSync(other)).toBe(true);
      expect(existsSync(next)).toBe(false);
    },
    45_000,
  );
});
