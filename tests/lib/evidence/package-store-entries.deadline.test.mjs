import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import { removePath } from "../../fs-helpers.mjs";

// `linkReads` lists the calls of the `projects/` link step, and `inflight` holds their promises.
// `stall` moves the clocks inside one call, and `refuse` makes one call fail. `monotonicMs` is the
// time that `performance.now` returns in a case that fakes it.
const calls = vi.hoisted(() => ({
  count: 0,
  dirReads: 0,
  slowPath: null,
  linkReads: [],
  inflight: [],
  stall: null,
  refuse: null,
  monotonicMs: 0,
  opens: [],
  rootTree: null,
  rootSignal: null,
}));
// Moves the monotonic clock by the stall, and the wall clock by `wallMs`. `timerPending` runs no
// timer, so the call settles past the deadline before the timer callback runs.
const passTime = vi.hoisted(() => async () => {
  const { vi: clock } = await import("vite-plus/test");
  const { ms, timerPending, wallMs = ms } = calls.stall;
  calls.monotonicMs += ms;
  clock.setSystemTime(Date.now() + wallMs);
  if (!timerPending) await clock.advanceTimersByTimeAsync(ms);
});
// Records the call at its start, then runs it after its stall.
const linkCall = vi.hoisted(() => (key, run) => {
  calls.linkReads.push(key);
  const call = (async () => {
    if (calls.refuse === key) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    if (calls.stall?.keys.includes(key)) await passTime();
    return run();
  })();
  calls.inflight.push(call);
  return call;
});
vi.mock("../../../src/lib/snapshot.mjs", () => ({
  workTreeRoot: (cwd, { signal }) => {
    calls.rootSignal = signal;
    return linkCall("root tree", () => calls.rootTree ?? cwd);
  },
}));
// A stall keyed `compare` passes the deadline inside the containment comparison of an entry.
vi.mock("../../../src/lib/canonical-path.mjs", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    isInside: (parent, child) => {
      if (calls.stall?.keys.includes("compare")) calls.monotonicMs += calls.stall.ms;
      return real.isInside(parent, child);
    },
  };
});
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
    if (calls.stall?.keys.includes(path)) await passTime();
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
    open: counted((path, ...rest) => {
      calls.opens.push(path);
      return real.open(path, ...rest);
    }),
    readlink: (path) =>
      linkCall(`readlink ${path.split(/[\\/]/).at(-1)}`, () => real.readlink(path)),
    // A path outside `projects/` is the work tree root.
    realpath: (path) =>
      linkCall(`realpath ${path.includes("projects") ? path.split(/[\\/]/).at(-1) : "tree"}`, () =>
        real.realpath(path),
      ),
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
  calls.rootTree = null;
  calls.rootSignal = null;
  vi.restoreAllMocks();
  vi.useRealTimers();
  await removePath(store);
  await removePath(cwd);
});

// Usefulness: verifies requirement "the read stops at its time bound" (issue #1045): after the
// bound the traversal itself ends, so only a handle close can start once the snapshot has returned.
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
// for the call that resolves the store: a call that is slow past the bound must be followed
// by no call but its handle close.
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

// Waits for each link call in flight, then one macrotask turn, in which a next call would start.
async function settleLinkCalls() {
  await Promise.allSettled(calls.inflight);
  await new Promise((resolve) => setImmediate(resolve));
}

// Two new links to a project outside `cwd`, read by the link step on a fake clock (issue #2577).
// `stall` applies to the read after `act` only.
async function changedProjects(stall = null) {
  const outside = await mkdtemp(join(tmpdir(), "package-store-outside-"));
  try {
    const before = await snapshotPackageStore({ cwd });
    for (const name of ["a", "b"]) {
      await symlink(outside, join(store, "v0", "projects", name), "junction");
    }
    calls.linkReads.length = 0;
    calls.inflight.length = 0;
    calls.stall = stall;
    calls.monotonicMs = 0;
    vi.spyOn(performance, "now").mockImplementation(() => calls.monotonicMs);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const names = await changedInPackageStore(before, { cwd, turnDirs: [] });
    await settleLinkCalls();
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

const BOTH = ["v0/projects/a", "v0/projects/b"];
const ROOT = ["root tree", "realpath tree"];
const FIRST = [...ROOT, "readlink a", "realpath a"];

// Usefulness: verifies the deadline of the link step for each call of it: every entry not yet proven
// outside stays named, and no later call starts. With the timer still pending, only the clock can
// show that the deadline passed.
describe.each([
  ["the timer ran", false],
  ["the timer is still pending", true],
])("a call that settles after the deadline, when %s,", (_name, timerPending) => {
  test.each([
    ["root tree", BOTH, ["root tree"]],
    ["realpath tree", BOTH, ROOT],
    ["readlink a", BOTH, [...ROOT, "readlink a"]],
    ["realpath a", BOTH, FIRST],
    ["realpath b", ["v0/projects/b"], [...FIRST, "readlink b", "realpath b"]],
  ])("keeps the unproven entries: %s", async (key, expected, reads) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await changedProjects({ keys: [key], ms: 6_000, timerPending })).toEqual(expected);
    expect(calls.linkReads).toEqual(reads);
  });
});

// Usefulness: verifies the deadline is monotonic: a wall clock that steps back does not extend the
// budget, so no later call starts and no name is left out.
test.each([
  ["readlink a", [...ROOT, "readlink a"]],
  ["realpath a", FIRST],
])("a wall clock that steps back during %s does not extend the budget", async (key, reads) => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const stall = { keys: [key], ms: 6_000, wallMs: -60_000, timerPending: true };
  expect(await changedProjects(stall)).toEqual(BOTH);
  expect(calls.linkReads).toEqual(reads);
});

// Usefulness: verifies the deadline is checked between the comparison and the removal, so a
// deadline that passes in the comparison removes no name.
test("a deadline that passes in the comparison removes no name", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const stall = { keys: ["compare"], ms: 6_000, timerPending: true };
  expect(await changedProjects(stall)).toEqual(BOTH);
  expect(calls.linkReads).toEqual(FIRST);
});

// Usefulness: verifies no call of the link step starts when the store read itself settles after the
// deadline with its timer still pending.
test("a store read that settles after the deadline starts no link call", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const stall = { keys: [store], ms: 6_000, timerPending: true };
  expect(await changedProjects(stall)).toEqual(BOTH);
  expect(calls.linkReads).toEqual([]);
});

// Usefulness: verifies the link step shares the deadline of the post-turn store read, not a second
// full bound.
test("the link reads get only the time that the store read left", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  // The second store read stalls 3 s on the fake clock, then one link read stalls 3 s more.
  const stall = { keys: [store, "realpath a"], ms: 3_000 };
  expect(await changedProjects(stall)).toEqual(BOTH);
});

// Usefulness: verifies #2620 - a root read that passes the bound ends the store read with the bound
// warning, gets the abort signal of the read, and is followed by no file system call.
test("no call starts after a root read that passes the bound", async () => {
  await removePath(join(cwd, "node_modules"));
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  calls.linkReads.length = 0;
  calls.inflight.length = 0;
  calls.stall = { keys: ["root tree"], ms: 6_000 };
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const before = calls.count;
  expect(await snapshotPackageStore({ cwd })).toBeNull();
  await settleLinkCalls();
  expect(warn).toHaveBeenCalledWith(
    "[agent-loop] warn: package store not read: read took over 5000 ms",
  );
  expect(calls.linkReads).toEqual(["root tree"]);
  expect(calls.count - before).toBe(1);
  expect(calls.rootSignal.aborted).toBe(true);
});

// Usefulness: verifies #2620 - when `cwd` is the work tree root, a lookup opens its absent file
// once, also when `git` prints an alias of `cwd` (a link here, as for `/var` or an 8.3 short path,
// and another case on Windows).
test("opens the recorded store file once when cwd is the work tree root", async () => {
  await removePath(join(cwd, "node_modules"));
  const holder = await mkdtemp(join(tmpdir(), "package-store-alias-"));
  try {
    const alias = join(holder, "alias");
    await symlink(cwd, alias, "junction");
    const roots = [cwd, alias];
    if (process.platform === "win32") roots.push(cwd.toUpperCase());
    for (const root of roots) {
      calls.rootTree = root;
      calls.opens.length = 0;
      expect(await snapshotPackageStore({ cwd })).toBeNull();
      expect(calls.opens).toHaveLength(1);
    }
  } finally {
    await removePath(holder);
  }
});
