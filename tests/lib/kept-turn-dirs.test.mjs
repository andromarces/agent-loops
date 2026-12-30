import { existsSync, lstatSync, realpathSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, test, vi } from "vite-plus/test";
import {
  KEPT_TURN_DIRS_MAX,
  keepTurnDir,
  recheckKeptTurnDirs,
} from "../../src/lib/kept-turn-dirs.mjs";
import { removePath, symlinkOrSkip } from "../fs-helpers.mjs";
import { deadPid } from "../process-helpers.mjs";

const roots = [];
let warnings = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map((path) => removePath(path)));
});

/** A fresh inherited temporary directory, with the warn lines of the test in `warnings`. */
async function newTmpRoot() {
  const base = await mkdtemp(join(tmpdir(), "kept-list-"));
  roots.push(base);
  const root = join(base, "turns");
  await mkdir(root);
  for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, root);
  warnings = [];
  vi.spyOn(console, "error").mockImplementation((line) => warnings.push(String(line)));
  return root;
}

/** A turn directory below `root` with its record, whose child is `pid`. */
async function turnRecord(root, pid, prefix = "al-") {
  const dir = await mkdtemp(join(root, prefix));
  writeFileSync(join(dir, "leftover.txt"), "x\n");
  const stat = lstatSync(dir, { bigint: true });
  return {
    dir,
    parentReal: dirname(realpathSync.native(dir)),
    device: String(stat.dev),
    inode: String(stat.ino),
    child: { pid },
  };
}

// Usefulness: verifies ADR 0429, that a kept list which is not a list is dropped without a failure.
test("a kept list that is not a list is dropped and the call does not fail", async () => {
  for (const keptTurnTmpdirs of [null, "al-x", { dir: "al-x" }]) {
    const state = { keptTurnTmpdirs };

    expect(await recheckKeptTurnDirs(state)).toBe(true);

    expect(state).toEqual({});
  }
});

// Usefulness: verifies ADR 0429, that a bad entry deletes nothing and leaves the list, while a valid
// entry beside it still works.
test("a bad entry deletes nothing and a valid entry beside it is still re-checked", async () => {
  const root = await newTmpRoot();
  const ended = await turnRecord(root, await deadPid());
  const running = await turnRecord(root, process.pid);
  const noIdentity = await turnRecord(root, await deadPid());
  delete noIdentity.device;
  const state = { keptTurnTmpdirs: [null, "al-x", {}, { dir: 5 }, noIdentity, ended, running] };

  expect(await recheckKeptTurnDirs(state)).toBe(true);

  expect(state.keptTurnTmpdirs).toEqual([running]);
  expect([noIdentity, ended, running].map((record) => existsSync(record.dir))).toEqual([
    true,
    false,
    true,
  ]);
});

// Usefulness: verifies ADR 0429, that another directory or a symbolic link at a listed path is not
// removed. Not redundant with the helper tests, because the list must also drop the entry.
test("a replaced directory and a symbolic link at a listed path are not removed", async (ctx) => {
  const root = await newTmpRoot();
  const replaced = await turnRecord(root, await deadPid());
  await rename(replaced.dir, `${replaced.dir}.moved`);
  await mkdir(replaced.dir);
  const linked = await turnRecord(root, await deadPid());
  await rename(linked.dir, `${linked.dir}.moved`);
  await symlinkOrSkip(ctx, `${linked.dir}.moved`, linked.dir, "junction");
  const state = { keptTurnTmpdirs: [replaced, linked] };

  await recheckKeptTurnDirs(state);

  expect(state.keptTurnTmpdirs).toBeUndefined();
  expect(existsSync(replaced.dir)).toBe(true);
  expect(existsSync(join(linked.dir, "leftover.txt"))).toBe(true);
});

// Usefulness: verifies ADR 0429, that an entry leaves when its path holds another device or a file,
// also with the recorded inode. Not redundant: the replaced directory above changes the inode.
test("an entry with another device, or with a file at its path, leaves the list", async () => {
  const root = await newTmpRoot();
  const record = await turnRecord(root, await deadPid());
  const file = join(root, "al-aFile1");
  writeFileSync(file, "x\n");
  const stat = lstatSync(file, { bigint: true });
  const state = {
    keptTurnTmpdirs: [
      { ...record, device: `${record.device}0` },
      { ...record, dir: file, device: String(stat.dev), inode: String(stat.ino) },
    ],
  };

  expect(await recheckKeptTurnDirs(state)).toBe(true);

  expect(state.keptTurnTmpdirs).toBeUndefined();
  expect([existsSync(record.dir), existsSync(file)]).toEqual([true, true]);
});

// Usefulness: verifies ADR 0429, that a listed path meets the guards of ADR 0058: the recorded
// parent and the name form. A refused directory stays, so its entry stays.
test("a listed path outside the temporary directory or without the name form stays", async () => {
  const root = await newTmpRoot();
  const outside = await turnRecord(dirname(root), await deadPid());
  const otherName = await turnRecord(root, await deadPid(), "other-");
  const state = { keptTurnTmpdirs: [outside, otherName] };

  expect(await recheckKeptTurnDirs(state)).toBe(false);

  expect([existsSync(outside.dir), existsSync(otherName.dir)]).toEqual([true, true]);
  expect(state.keptTurnTmpdirs).toEqual([outside, otherName]);
});

// Usefulness: verifies ADR 0429, that an entry with a field of a wrong type is dropped before the
// duplicate check, so it cannot hide a valid entry of the same directory.
test("a malformed entry does not hide a valid entry of its directory", async () => {
  const root = await newTmpRoot();
  const dead = await deadPid();
  const malformed = [
    (record) => ({ ...record, parentReal: undefined }),
    (record) => ({ ...record, child: { pid: String(dead) } }),
    (record) => ({ ...record, child: { pid: dead, startTime: 1 } }),
  ];
  for (const damage of malformed) {
    const ended = await turnRecord(root, dead);
    const lastEnded = await turnRecord(root, dead);
    const running = await turnRecord(root, process.pid);
    const state = {
      keptTurnTmpdirs: [damage(ended), ended, lastEnded],
      lastDispatch: { turnTmpdir: damage(lastEnded) },
    };

    await recheckKeptTurnDirs(state);

    expect([existsSync(ended.dir), existsSync(lastEnded.dir)]).toEqual([false, false]);
    const added = { keptTurnTmpdirs: [damage(running)] };
    await keepTurnDir(added, running);
    expect(added.keptTurnTmpdirs).toEqual([running]);
    const refused = {};
    await keepTurnDir(refused, damage(running));
    expect(refused).toEqual({});
  }
});

// Usefulness: verifies ADR 0429, that an entry with no child identity is not malformed. The removal
// keeps its directory, as for `lastDispatch`, so the entry stays listed.
test("an entry with no child identity stays listed", async () => {
  const root = await newTmpRoot();
  const record = await turnRecord(root, process.pid);
  delete record.child;
  const state = { keptTurnTmpdirs: [record] };

  expect(await recheckKeptTurnDirs(state)).toBe(false);

  expect(state.keptTurnTmpdirs).toEqual([record]);
  expect(existsSync(record.dir)).toBe(true);
});

// Usefulness: verifies ADR 0429, that one directory is re-checked and warned one time, and that the
// entry of the directory of `lastDispatch` leaves the list.
test("one directory gets one entry and one warning", async () => {
  const root = await newTmpRoot();
  const twice = await turnRecord(root, process.pid);
  const last = await turnRecord(root, process.pid);
  const state = {
    keptTurnTmpdirs: [twice, { ...twice }, last],
    lastDispatch: { turnTmpdir: last },
  };

  await recheckKeptTurnDirs(state);
  await keepTurnDir(state, twice);

  expect(state.keptTurnTmpdirs).toEqual([twice]);
  expect(warnings.filter((line) => line.includes("may still run"))).toHaveLength(1);
});

// Usefulness: verifies ADR 0429, the bound of the list: the oldest entry leaves with one warning
// that names its directory, and nothing on disk is removed.
test("the oldest entry leaves at the bound with a warning that names its directory", async () => {
  const root = await newTmpRoot();
  const state = {};
  const records = [];
  let warnDropped;
  for (let index = 0; index <= KEPT_TURN_DIRS_MAX; index += 1) {
    records.push(await turnRecord(root, process.pid));
    warnDropped = await keepTurnDir(state, records[index]);
  }

  expect(state.keptTurnTmpdirs).toEqual(records.slice(1));
  // The caller warns after its write, so the list change alone says nothing.
  expect(warnings).toEqual([]);
  warnDropped();
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain(records[0].dir);
  expect(existsSync(records[0].dir)).toBe(true);
});

// Usefulness: verifies ADR 0429, that the warning at the bound holds a long path in full. Not
// redundant: the path in the test above fits the length bound of other warn lines.
test("the warning at the bound holds a long path in full", async () => {
  const root = await newTmpRoot();
  const unmade = (name) => ({ dir: join(root, name), parentReal: root, device: "1", inode: "1" });
  const long = unmade("p".repeat(400));
  const others = Array.from({ length: KEPT_TURN_DIRS_MAX - 1 }, (_, index) =>
    unmade(`al-${index}`),
  );
  const state = { keptTurnTmpdirs: [long, ...others] };

  const warnDropped = await keepTurnDir(state, await turnRecord(root, process.pid));
  warnDropped();

  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain(long.dir);
});

// Usefulness: verifies ADR 0429, that the record of a removed directory does not enter the list.
// Every finished turn leaves such a record, and it must not push a kept entry out at the bound.
test("the record of a removed directory does not enter the list", async () => {
  const root = await newTmpRoot();
  const gone = await turnRecord(root, process.pid);
  await removePath(gone.dir);
  const state = {};

  await keepTurnDir(state, gone);

  expect(state).toEqual({});
});
