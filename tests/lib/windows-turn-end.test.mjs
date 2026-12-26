import { spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";

import { exec } from "../../src/lib/exec.mjs";
import { system32File } from "../../src/lib/exec-tree.mjs";
import {
  endWindowsTurn,
  spawnTurnEndHelper,
  trustedMsysInstall,
} from "../../src/lib/windows-turn-end.mjs";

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

// Usefulness: a pid reused between the table read and the handle must never be ended, and its
// `ps` row can describe another process, so no MSYS link leaves it. A Windows link still does.
test("extends no MSYS link from a pid that changed between the table and the pin", async () => {
  const windows = nested().set(450, win(450, 300, 5));
  const helper = fakeHelper({ windows, starts: { 300: at(99) } });
  await run(helper);
  expect(helper.ended).toEqual([ROOT, 200, 450]);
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

// Usefulness: acceptance item 2, a command that survives is named.
test("names a held pid that the end call did not end", async () => {
  const helper = fakeHelper({ end: async (pid) => (pid === 400 ? "failed" : "ended") });
  await run(helper);
  expect(warned()).toEqual([expect.stringContaining("pids not ended: 400")]);
});

// Usefulness: a shell of another MSYS install is outside the step, so the operator must learn of it.
test("names a shell whose image is outside the trusted install", async () => {
  const windows = nested().set(200, win(200, ROOT, 2, "D:\\msys64\\usr\\bin\\bash.exe"));
  await run(fakeHelper({ windows }));
  expect(warned()).toEqual([expect.stringContaining("another MSYS install")]);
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

// Usefulness: once the root is proven, its links are proven, so a child that ends by itself must
// not leave the held orphans alive. Only the tree kill of its pid is skipped.
test.each([
  ["during the first ps", "msys"],
  ["during the pins", "pin"],
  ["before the exit is noticed", "gone"],
])("ends the held processes when the child exits %s", async (_, moment) => {
  let live = true;
  const helper = fakeHelper();
  const { msys, pin } = helper;
  helper.msys = async () => {
    if (moment === "msys") live = false;
    return msys();
  };
  helper.pin = async (pid) => {
    if (moment === "pin" && pid === 200) live = false;
    return pid === ROOT && (!live || moment === "gone") ? { state: "gone" } : pin(pid);
  };
  await run(helper, { isLive: () => live });
  expect(helper.calls).toEqual([]);
  // An exited root that was pinned before the exit is ended too, which its handle reports as gone.
  expect(helper.ended.filter((pid) => pid !== ROOT)).toEqual([200, 300, 400]);
  expect(warned()).toEqual([]);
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
  fake.helper.close();
});

// Usefulness: a `taskkill` with an error code, or one that never starts, must give the record a
// status and let the step go on.
test.each([
  ["an exit code", (_, __, ___, done) => done(Object.assign(new Error("x"), { code: 128 })), 128],
  ["no program to start", undefined, "ENOENT"],
])("reports a taskkill that gives %s", async (_, runFile, status) => {
  const { helper } = helperOver(runFile, "C:\\no-such-windows-directory");
  await expect(helper.taskkill(ROOT)).resolves.toBe(status);
  helper.close();
});

// Usefulness: a broken output pipe must end the step at once, not at the deadline, and must not
// crash the runtime.
test("falls back with one warning after an error of the helper output", async () => {
  const { helper, shell } = helperOver(() => ({ kill: vi.fn() }));
  shell.stdin.once("data", () => shell.stdout.destroy(new Error("pipe broke")));
  await run(helper, { deadlineMs: 2000 });
  expect(warned()).toEqual([expect.stringContaining("pipe broke")]);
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
    const marker = join(dir, "next").replaceAll("\\", "/");
    const other = join(dir, "other").replaceAll("\\", "/");
    let bystander;
    let otherDone;
    const script = `require("child_process").spawn(${JSON.stringify(bash)}, ["-c", process.argv[1]], { stdio: "ignore" }); setTimeout(() => {}, 30000)`;
    const controller = new AbortController();
    let cancel;
    try {
      const turn = exec(
        process.execPath,
        ["-e", script, `bash -c "sleep 7; echo x > '${marker}'"; true`],
        { signal: controller.signal, windowsTurnEnd: true, cwd: dir },
      ).catch((error) => error);
      // The bystander starts at the cancel and waits 2 s longer than the command, so it ends
      // clearly after the time at which a surviving command writes its marker.
      cancel = setTimeout(() => {
        bystander = spawn(bash, ["-c", `sleep 9; echo x > '${other}'`], { stdio: "ignore" });
        otherDone = new Promise((resolve) => bystander.once("exit", resolve));
        controller.abort();
      }, 2000);
      expect((await turn).isCanceled).toBe(true);
      await otherDone;
      expect(existsSync(other)).toBe(true);
      expect(existsSync(marker)).toBe(false);
    } finally {
      clearTimeout(cancel);
      if (bystander?.exitCode === null) {
        spawnSync(system32File("taskkill.exe"), ["/pid", String(bystander.pid), "/T", "/F"]);
      }
      await rm(dir, { recursive: true, force: true });
    }
  });
});
