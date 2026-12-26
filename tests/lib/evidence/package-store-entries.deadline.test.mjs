import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { removePath } from "../../fs-helpers.mjs";

// `linkReads` lists the reads of the `projects/` link step. `stall` advances the fake clock inside
// one call, and `refuse` makes one call fail.
const calls = vi.hoisted(() => ({
  count: 0,
  dirReads: 0,
  slowPath: null,
  linkReads: [],
  stall: null,
  refuse: null,
}));
const linkCall = vi.hoisted(() => async (kind, path) => {
  calls.linkReads.push(`${kind} ${path.split(/[\\/]/).at(-1)}`);
  const key = calls.linkReads.at(-1);
  if (calls.refuse === key) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
  const { vi: clock } = await import("vite-plus/test");
  if (calls.stall?.keys.includes(key)) await clock.advanceTimersByTimeAsync(calls.stall.ms);
});
vi.mock("../../../src/lib/snapshot.mjs", () => ({
  workTreeRoot: async (cwd) => {
    await linkCall("root", "tree");
    return cwd;
  },
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal();
  const slow = async (path) => {
    if (path === calls.slowPath) await new Promise((resolve) => setTimeout(resolve, 60));
  };
  const counted =
    (fn) =>
    async (...args) => {
      calls.count++;
      await slow(args[0]);
      return fn(...args);
    };
  // A directory handle that counts each read of the directory, by `read()` or by iteration.
  const opendir = async (path, ...rest) => {
    calls.count++;
    await slow(path);
    if (calls.stall?.keys.includes(path)) await vi.advanceTimersByTimeAsync(calls.stall.ms);
    const handle = await real.opendir(path, ...rest);
    const read = async () => {
      calls.dirReads++;
      return handle.read();
    };
    return {
      read,
      close: () => handle.close(),
      [Symbol.asyncIterator]: () => ({
        next: async () => {
          const entry = await read();
          return entry ? { value: entry, done: false } : { value: undefined, done: true };
        },
        return: async () => {
          await handle.close();
          return { value: undefined, done: true };
        },
      }),
    };
  };
  return {
    ...real,
    default: real,
    opendir,
    readdir: counted(real.readdir),
    stat: counted(real.stat),
    open: counted(real.open),
    readlink: async (path) => {
      await linkCall("readlink", path);
      return real.readlink(path);
    },
    realpath: async (path) => {
      // The work tree root read canonicalizes `cwd`, which is not an entry.
      if (path.includes("projects")) await linkCall("realpath", path);
      return real.realpath(path);
    },
  };
});
const { changedInPackageStore, snapshotPackageStore } =
  await import("../../../src/lib/evidence/package-store-entries.mjs");

let store;
let cwd;
beforeEach(async () => {
  calls.dirReads = 0;
  store = await mkdtemp(join(tmpdir(), "package-store-deadline-"));
  for (let i = 0; i < 40; i++) {
    await mkdir(join(store, `v${i}`, "links"), { recursive: true });
    await mkdir(join(store, `v${i}`, "projects"), { recursive: true });
    await writeFile(join(store, `v${i}`, "index.db"), "index");
  }
  cwd = await mkdtemp(join(tmpdir(), "package-store-cwd-"));
  await mkdir(join(cwd, "node_modules"));
  await writeFile(
    join(cwd, "node_modules", ".modules.yaml"),
    JSON.stringify({ storeDir: join(store, "v0") }),
  );
});
afterEach(async () => {
  calls.slowPath = null;
  calls.stall = null;
  calls.refuse = null;
  vi.useRealTimers();
  await removePath(store);
  await removePath(cwd);
});

// Usefulness: verifies requirement "the read stops at its time bound" (issue #1045): after the
// bound the traversal itself ends, so no file system call starts once the snapshot has returned.
test("the traversal starts no file system call after the time bound", async () => {
  expect(await snapshotPackageStore({ cwd, boundMs: 0 })).toBeNull();
  const atReturn = calls.count;
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(calls.count).toBe(atReturn);
});

// Usefulness: verifies requirement "the bound ends the read with its named reason" (#1269): the
// warning carries the abort reason, so the helper shared by three reads must not change its text.
test("the bound ends the read with the package store read reason", async () => {
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  expect(await snapshotPackageStore({ cwd, boundMs: 0 })).toBeNull();
  expect(warn).toHaveBeenCalledWith(
    "[agent-loop] warn: package store not read: read took over 0 ms",
  );
  warn.mockRestore();
});

// Usefulness: verifies the unbounded read reaches every version directory, so the test above
// proves a stop and not a store that is too small to read in time.
test("a read inside the bound lists every version directory", async () => {
  const before = calls.count;
  const snapshot = await snapshotPackageStore({ cwd });
  expect(snapshot.entries.size).toBe(40);
  expect(calls.count - before).toBeGreaterThan(80);
});

// Usefulness: verifies requirement "no file system call may start after the bound" (issue #1045)
// for the call that resolves the store: a call that is slow past the bound must not be followed
// by another call.
test("no call starts after a slow read of the recorded store file outlasts the bound", async () => {
  calls.slowPath = join(cwd, "node_modules", ".modules.yaml");
  await snapshotPackageStore({ cwd, boundMs: 20 });
  const atReturn = calls.count;
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(calls.count).toBe(atReturn);
});

// Usefulness: verifies the same for the directory iteration: after a directory open that outlasts
// the bound, no read of the directory starts, because each read is a file system call.
test("no directory read starts after a slow directory open outlasts the bound", async () => {
  calls.slowPath = store;
  await snapshotPackageStore({ cwd, boundMs: 20 });
  const atReturn = calls.dirReads;
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(calls.dirReads).toBe(atReturn);
  expect(atReturn).toBe(0);
});

// Two new links to a project outside `cwd`, read by the link step on a fake clock (issue #2577).
async function changedProjects() {
  const outside = await mkdtemp(join(tmpdir(), "package-store-outside-"));
  try {
    const before = await snapshotPackageStore({ cwd });
    for (const name of ["a", "b"]) {
      await symlink(outside, join(store, "v0", "projects", name), "junction");
    }
    calls.linkReads.length = 0;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const names = await changedInPackageStore(before, { cwd, turnDirs: [] });
    vi.useRealTimers();
    // Time for a read that the bound left in flight to start another call, when it would.
    await new Promise((resolve) => setTimeout(resolve, 100));
    return names;
  } finally {
    await removePath(outside);
  }
}

// Usefulness: verifies a link that cannot be read, or a target that cannot be resolved, stays named.
test.each([
  ["readlink a", ["v0/projects/a"]],
  ["realpath b", ["v0/projects/b"]],
])("a failed %s keeps that entry", async (refused, expected) => {
  calls.refuse = refused;
  expect(await changedProjects()).toEqual(expected);
});

// Usefulness: verifies the bound of the link step: every entry not yet proven outside stays named,
// and no file system call or Git call starts after the bound.
test.each([
  ["root tree", ["v0/projects/a", "v0/projects/b"], ["root tree"]],
  ["readlink a", ["v0/projects/a", "v0/projects/b"], ["root tree", "readlink a"]],
  [
    "realpath b",
    ["v0/projects/b"],
    ["root tree", "readlink a", "realpath a", "readlink b", "realpath b"],
  ],
])("a %s that outlasts the bound keeps the unproven entries", async (key, expected, reads) => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  calls.stall = { keys: [key], ms: 6_000 };
  expect(await changedProjects()).toEqual(expected);
  expect(calls.linkReads).toEqual(reads);
});

// Usefulness: verifies the link step shares the deadline of the post-turn store read, not a second
// full bound.
test("the link reads get only the time that the store read left", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  // The second store read stalls 3 s on the fake clock, then one link read stalls 3 s more.
  const outside = await mkdtemp(join(tmpdir(), "package-store-outside-"));
  try {
    const before = await snapshotPackageStore({ cwd });
    await symlink(outside, join(store, "v0", "projects", "a"), "junction");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    calls.stall = { keys: [store, "realpath a"], ms: 3_000 };
    expect(await changedInPackageStore(before, { cwd, turnDirs: [] })).toEqual(["v0/projects/a"]);
  } finally {
    await removePath(outside);
  }
});
