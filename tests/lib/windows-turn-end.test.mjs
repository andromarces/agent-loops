import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";

import { exec } from "../../src/lib/exec.mjs";
import { system32File } from "../../src/lib/exec-tree.mjs";
import { endWindowsTurn, takeTree, trustedMsysInstall } from "../../src/lib/windows-turn-end.mjs";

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

// A helper double. `msys` holds one table per read, and the last one repeats.
function fakeHelper({ windows = nested(), msys = [nestedMsys()], starts, ...overrides } = {}) {
  const ended = [];
  const calls = [];
  let read = 0;
  const helper = {
    ended,
    calls,
    windows: async () => windows,
    msys: async () => msys[Math.min(read++, msys.length - 1)],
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

// Usefulness: the three link kinds are the whole reach of the step; a lost kind leaves a command alive.
test("takeTree follows Windows, MSYS parent, and process group links, parents first", () => {
  const windows = table(win(ROOT, OWNER, 1), win(200, ROOT, 2), win(300, 9, 3), win(500, 7, 5));
  // 500 lost its MSYS parent (ppid 1) and keeps the group of the outer shell.
  const msys = [row(200, 20), row(300, 30, 20), row(500, 50, 1, 20)];
  expect(takeTree(ROOT, windows, msys).map((taken) => taken.pid)).toEqual([ROOT, 200, 300, 500]);
});

// Usefulness: a reused parent pid or group id must not adopt an older, foreign process.
test("takeTree takes no process that is older than the process that links it", () => {
  const windows = table(win(ROOT, OWNER, 5), win(200, ROOT, 1), win(300, ROOT, 6), win(400, 9, 2));
  const msys = [row(300, 30), row(400, 40, 30)];
  expect(takeTree(ROOT, windows, msys).map((taken) => taken.pid)).toEqual([ROOT, 300]);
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
  const helper = fakeHelper({ msys: [[command, inner, outer]] });
  await run(helper);
  expect(helper.ended).toEqual([ROOT, 200, 300, 400]);
});

// Usefulness: the same holds for processes that started after the first read.
test("ends a late shell before its late command when the table lists the command first", async () => {
  const late = [row(700, 70, 60, 20), row(600, 60, 30, 20), ...nestedMsys()];
  const helper = fakeHelper({ msys: [nestedMsys(), late], starts: { 600: at(8), 700: at(9) } });
  await run(helper);
  expect(helper.ended).toEqual([ROOT, 200, 300, 400, 600, 700]);
});

// Usefulness: a pid reused between the table read and the handle must never be ended.
test("does not end a pid whose creation time changed", async () => {
  const helper = fakeHelper({ starts: { 300: at(99) } });
  await run(helper);
  expect(helper.ended).toEqual([ROOT, 200, 400]);
});

// Usefulness: a Git Bash command of another loop is in the same MSYS table and must survive.
test("does not end an MSYS process with no link to the tree", async () => {
  const windows = nested().set(900, win(900, 1, 3));
  const helper = fakeHelper({ windows, msys: [[...nestedMsys(), row(900, 90)]] });
  await run(helper);
  expect(helper.ended).not.toContain(900);
});

// Usefulness: a command started during the first read links only to a held shell.
test("ends a row that appears after the first read", async () => {
  const late = [...nestedMsys(), row(600, 60, 30, 20)];
  const helper = fakeHelper({
    msys: [nestedMsys(), late],
    starts: { 600: at(8) },
  });
  await run(helper);
  expect(helper.ended).toEqual([ROOT, 200, 300, 400, 600]);
});

// Usefulness: a reused group id can name a late row of an older process, younger than the root.
test("does not end a late row that is older than the process that links it", async () => {
  const late = [...nestedMsys(), row(600, 60, 30, 20)];
  const helper = fakeHelper({ msys: [nestedMsys(), late], starts: { 600: at(2) } });
  await run(helper);
  expect(helper.ended).toEqual([ROOT, 200, 300, 400]);
});

// Usefulness: the last read is the proof that a held row still is the MSYS process that linked it.
test("does not end an MSYS-linked pid whose MSYS pid changed in the last read, and names it", async () => {
  const changed = [row(200, 20), row(300, 31, 20, 20), row(400, 40, 30, 20)];
  const helper = fakeHelper({ msys: [nestedMsys(), changed] });
  await run(helper);
  expect(helper.ended).toEqual([ROOT, 200, 400]);
  expect(warned()).toEqual([expect.stringContaining("pids not ended: 300")]);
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

// Usefulness: a child that ended during the read can leave a pid that another process holds.
test("kills nothing when the child ended or the root has another parent", async () => {
  const ended = fakeHelper();
  await run(ended, { isLive: () => false });
  const foreign = fakeHelper({ windows: nested().set(ROOT, win(ROOT, 5, 1)) });
  await run(foreign);
  expect([...ended.calls, ...ended.ended, ...foreign.calls, ...foreign.ended]).toEqual([]);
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

// Usefulness: `ps` runs outside any sandbox of the turn, so a file the turn can write is refused,
// also when the work tree is spelled with a short name or another letter case.
test("trustedMsysInstall takes the ps of the PATH git and refuses one inside the work tree", () => {
  const long = (path) => path.replace("RUNNER~1", "runneradmin");
  const find = (gitFile, cwd) =>
    trustedMsysInstall({
      cwd,
      findGit: () => gitFile,
      exists: (file) =>
        ["C:\\Git", "C:\\Users\\RUNNER~1\\wt\\Git"].some(
          (root) => file === `${root}\\usr\\bin\\ps.exe`,
        ),
      canonical: long,
    });
  expect(find("C:\\Git\\cmd\\git.exe", "C:\\work")?.ps).toBe("C:\\Git\\usr\\bin\\ps.exe");
  expect(find("C:\\Git\\ucrt64\\bin\\git.exe", "C:\\work")?.root).toBe("C:\\Git");
  expect(
    find("C:\\Users\\RUNNER~1\\wt\\Git\\cmd\\git.exe", "C:\\users\\RUNNERADMIN\\WT"),
  ).toBeNull();
  expect(find(".\\git.exe", "C:\\work")).toBeNull();
});

// Usefulness: acceptance items 1 and 3 on real processes. A double cannot show that MSYS leaves a
// command with a dead Windows parent, or that a handle of the helper ends it, so this runs one
// Git Bash tree under a node root and one unrelated Git Bash command.
describe.skipIf(process.platform !== "win32")("real Git Bash tree", () => {
  test("a canceled turn runs no next step of a nested shell and spares another command", async () => {
    const install = trustedMsysInstall({ cwd: process.cwd() });
    const bash = join(install.root, "bin", "bash.exe");
    const dir = await mkdtemp(join(tmpdir(), "turn-end-"));
    const marker = join(dir, "next").replaceAll("\\", "/");
    const other = join(dir, "other").replaceAll("\\", "/");
    const bystander = spawn(bash, ["-c", `sleep 8; echo x > '${other}'`], { stdio: "ignore" });
    const otherDone = new Promise((resolve) => bystander.once("exit", resolve));
    const script = `require("child_process").spawn(${JSON.stringify(bash)}, ["-c", process.argv[1]], { stdio: "ignore" }); setTimeout(() => {}, 30000)`;
    const controller = new AbortController();
    let cancel;
    try {
      const turn = exec(
        process.execPath,
        ["-e", script, `bash -c "sleep 8; echo x > '${marker}'"; true`],
        { signal: controller.signal, windowsTurnEnd: true, cwd: dir },
      ).catch((error) => error);
      cancel = setTimeout(() => controller.abort(), 2000);
      expect((await turn).isCanceled).toBe(true);
      // The bystander waits as long as the command, so its end shows that the step had its chance.
      await otherDone;
      expect(existsSync(other)).toBe(true);
      expect(existsSync(marker)).toBe(false);
    } finally {
      clearTimeout(cancel);
      if (bystander.exitCode === null) {
        spawnSync(system32File("taskkill.exe"), ["/pid", String(bystander.pid), "/T", "/F"]);
      }
      await rm(dir, { recursive: true, force: true });
    }
  });
});
