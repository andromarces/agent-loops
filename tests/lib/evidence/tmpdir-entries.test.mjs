import { mkdir, mkdtemp, realpath, rename, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import {
  appearedInInheritedTmpdir,
  appearedInWorkerTmpdir,
  literalTmpdirRoots,
  snapshotInheritedTmpdir,
  snapshotWorkerTmpdir,
} from "../../../src/lib/evidence/tmpdir-entries.mjs";
import { withTurnTmpdir } from "../../../src/lib/turn-tmpdir.mjs";
import { removePath } from "../../fs-helpers.mjs";

// Delays only the filesystem call that a test names, so a worker inherited step can pass its bound
// in the readdir, the realpath, or the registered-turn identity lookup.
const fsDelays = vi.hoisted(() => ({
  readdir: { path: null, ms: 0 },
  realpath: { path: null, ms: 0 },
  lstat: { path: null, ms: 0 },
  realpathCalls: [],
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal();
  const delay = async (entry, path) => {
    if (entry.path !== null && path === entry.path && entry.ms > 0) {
      await new Promise((resolve) => setTimeout(resolve, entry.ms));
    }
  };
  return {
    ...real,
    readdir: async (path, ...rest) => {
      await delay(fsDelays.readdir, path);
      return real.readdir(path, ...rest);
    },
    realpath: async (path, ...rest) => {
      fsDelays.realpathCalls.push({ path, at: Date.now() });
      await delay(fsDelays.realpath, path);
      return real.realpath(path, ...rest);
    },
    lstat: async (path, ...rest) => {
      await delay(fsDelays.lstat, path);
      return real.lstat(path, ...rest);
    },
  };
});

const resetDelays = () => {
  fsDelays.readdir = { path: null, ms: 0 };
  fsDelays.realpath = { path: null, ms: 0 };
  fsDelays.lstat = { path: null, ms: 0 };
  fsDelays.realpathCalls = [];
};

let root;
let runsRoot;
beforeEach(async () => {
  resetDelays();
  root = await mkdtemp(join(tmpdir(), "entries-"));
  // Outside `root`, so the host-wide registry of turn directories is no entry of the listed one.
  runsRoot = await mkdtemp(join(tmpdir(), "entries-runs-"));
  vi.stubEnv("AGENT_LOOP_RUNS_ROOT", runsRoot);
  // `tmpdir()` reads these at call time, so the library lists the private directory.
  for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, root);
});
afterEach(async () => {
  resetDelays();
  vi.unstubAllEnvs();
  await removePath(root);
  await removePath(runsRoot);
});

// A fresh module instance has its own set of created names, like another agent-loop process.
async function anotherProcess() {
  vi.resetModules();
  return import("../../../src/lib/turn-tmpdir.mjs");
}

// Usefulness: verifies requirement "report the entries that appeared directly in the inherited
// temporary directory during a turn" (issue #1024), and that an entry present before is not one.
test("lists only entries that appeared after the snapshot", async () => {
  await mkdir(join(root, "old-probe"));
  const before = await snapshotInheritedTmpdir({ literalRoots: [] });
  await mkdir(join(root, "m54-3db54ca8"));
  expect(await appearedInInheritedTmpdir(before)).toEqual(["m54-3db54ca8"]);
});

// Usefulness: verifies acceptance #1616: the report lists the entries of the one post-turn read,
// with no confirming read and no wait. A settle hook that would change the list must not run.
test("lists the post-turn entries with no confirming read or wait", async () => {
  const before = await snapshotInheritedTmpdir({ literalRoots: [] });
  const name = "4a09873d-cff3-4dee-98a7-9f6f98072662.tmp";
  await writeFile(join(root, name), "");
  const entries = await appearedInInheritedTmpdir(before, {
    settle: async () => {
      throw new Error("no confirming read runs");
    },
  });
  expect(entries).toEqual([name]);
});

// Usefulness: verifies requirement "only the runtime's own turn directories are left out" (issue
// #1024): the directory that `withTurnTmpdir` created is not reported while it exists, and an
// unmanaged `al-` directory that a reviewer created is, so the prefix alone hides nothing.
test("leaves out the directory the runtime created and reports an unmanaged al- directory", async () => {
  const before = await snapshotInheritedTmpdir({ literalRoots: [] });
  await mkdir(join(root, "al-probe"));
  const seen = await withTurnTmpdir(async (env) => {
    expect(env).toBeDefined();
    return appearedInInheritedTmpdir(before);
  });
  expect(seen).toEqual(["al-probe"]);
});

// Usefulness: verifies requirement "a directory the runtime did not remove is reportable" (issue
// #1024): when the turn directory is renamed and its path recreated, the removal refuses the
// replacement by identity, and that replacement must not stay excluded by its name.
test("reports a replacement of the turn directory that the removal refused", async () => {
  const before = await snapshotInheritedTmpdir({ literalRoots: [] });
  let name;
  await withTurnTmpdir(async (env) => {
    name = basename(env.TMPDIR);
    await rename(env.TMPDIR, join(root, "moved-away"));
    await mkdir(env.TMPDIR);
  });
  const entries = await appearedInInheritedTmpdir(before);
  expect(entries).toContain(name);
});

// Usefulness: verifies requirement "a secret-named environment value in a name is redacted" (issue
// #1024, ADR 0017): a reviewer-chosen name can echo a value the process holds, and the list reaches
// the envelope, the state file, and the headless prompt.
test("redacts the value of a secret-named environment variable in a name", async () => {
  vi.stubEnv("PROBE_API_TOKEN", "s3cr3t-value-9402");
  const before = await snapshotInheritedTmpdir({ literalRoots: [] });
  await mkdir(join(root, "probe-s3cr3t-value-9402"));
  const entries = await appearedInInheritedTmpdir(before);
  expect(entries).toEqual(["probe-[redacted:PROBE_API_TOKEN]"]);
  expect(JSON.stringify(entries)).not.toContain("s3cr3t-value-9402");
});

// Usefulness: verifies requirement "an unreadable directory reports nothing instead of a false
// change", as a missing before-state would otherwise read as every entry new.
test("reports nothing when the snapshot could not be read", async () => {
  vi.stubEnv("TMPDIR", join(root, "missing"));
  vi.stubEnv("TEMP", join(root, "missing"));
  vi.stubEnv("TMP", join(root, "missing"));
  const before = await snapshotInheritedTmpdir({ literalRoots: [] });
  expect(before).toBeNull();
  expect(await appearedInInheritedTmpdir(before)).toEqual([]);
});

// Usefulness: verifies the confirmed gap of issue #1713 — on macOS the inherited directory is under
// `/var/folders`, so a literal `/tmp` write appears in no field. The one post-turn read now covers a
// literal system temporary directory that differs from the inherited one, named with its prefix.
test("reports an entry that appeared in a literal system temporary directory", async () => {
  const literal = await mkdtemp(join(root, "literal-"));
  const before = await snapshotInheritedTmpdir({ literalRoots: [literal] });
  await writeFile(join(literal, "x"), "probe");
  expect(await appearedInInheritedTmpdir(before)).toEqual(["literal-tmp/x"]);
});

// Usefulness: verifies a literal root that resolves to the inherited directory is not read twice, so
// one write gives one plain name, as on Linux with TMPDIR unset.
test("reports an entry of a literal root that is the inherited directory once", async () => {
  const before = await snapshotInheritedTmpdir({ literalRoots: [root] });
  await writeFile(join(root, "x"), "");
  expect(await appearedInInheritedTmpdir(before)).toEqual(["x"]);
});

// Usefulness: verifies the confirmed gap for the `TMPDIR=/tmp/<sub>` case: the literal root still
// holds the inherited directory, and a write directly in it stays unreported when the ancestor is
// skipped. The before/after read keeps a pre-existing entry and the inherited entry out.
test("reports a new entry of a literal root that holds the inherited directory", async () => {
  const inner = join(root, "run-private");
  await mkdir(inner);
  await mkdir(join(root, "preexisting"));
  for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, inner);
  const before = await snapshotInheritedTmpdir({ literalRoots: [root] });
  await writeFile(join(root, "x"), "probe");
  await writeFile(join(inner, "y"), "probe");
  expect(await appearedInInheritedTmpdir(before)).toEqual(["literal-tmp/x", "y"]);
});

// Usefulness: verifies a literal root that cannot be read gives no literal entry instead of a
// false change, while the inherited directory is still reported.
test("reads a literal root that does not exist as no entry", async () => {
  const before = await snapshotInheritedTmpdir({ literalRoots: [join(root, "missing")] });
  await writeFile(join(root, "x"), "");
  expect(await appearedInInheritedTmpdir(before)).toEqual(["x"]);
});

// Usefulness: pins the platform roots: POSIX has /tmp, Windows has none, and darwin adds the user root.
test("names the literal system temporary directories of the platform", async () => {
  const userTemp = await mkdtemp(join(root, "user-temp-"));
  const readGetconf = async () => `${userTemp}\n`;
  expect(await literalTmpdirRoots({ platform: "win32", readGetconf })).toEqual([]);
  expect(await literalTmpdirRoots({ platform: "linux", readGetconf })).toEqual([
    "/tmp",
    "/private/tmp",
  ]);
  expect(await literalTmpdirRoots({ platform: "darwin", readGetconf })).toEqual([
    "/tmp",
    "/private/tmp",
    await realpath(userTemp),
  ]);
});

// Usefulness: verifies darwin adds the user temp root and reads getconf once per process.
test("reads the macOS user temporary directory once per process", async () => {
  const userTemp = await mkdtemp(join(root, "user-temp-"));
  const expected = await realpath(userTemp);
  let calls = 0;
  const readGetconf = async () => {
    calls += 1;
    return `${userTemp}\n`;
  };
  const options = { platform: "darwin", readGetconf };
  expect(await literalTmpdirRoots(options)).toEqual(["/tmp", "/private/tmp", expected]);
  expect(await literalTmpdirRoots(options)).toEqual(["/tmp", "/private/tmp", expected]);
  expect(calls).toBe(1);
});

// Usefulness: verifies a failed getconf read drops only the user root and warns once.
test("a failed macOS user temp read drops only that root and warns once", async () => {
  let calls = 0;
  const readGetconf = async () => {
    calls += 1;
    throw new Error("getconf failed");
  };
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const options = { platform: "darwin", readGetconf };
    expect(await literalTmpdirRoots(options)).toEqual(["/tmp", "/private/tmp"]);
    expect(await literalTmpdirRoots(options)).toEqual(["/tmp", "/private/tmp"]);
    expect(calls).toBe(1);
    const warnings = warn.mock.calls.filter(([line]) =>
      String(line).includes("macOS user temporary directory"),
    );
    expect(warnings).toHaveLength(1);
  } finally {
    warn.mockRestore();
  }
});

// Usefulness: verifies an empty getconf reply drops only the user root and warns once.
test("an empty macOS user temp read drops only that root and warns once", async () => {
  let calls = 0;
  const readGetconf = async () => {
    calls += 1;
    return "  \n";
  };
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const options = { platform: "darwin", readGetconf };
    expect(await literalTmpdirRoots(options)).toEqual(["/tmp", "/private/tmp"]);
    expect(await literalTmpdirRoots(options)).toEqual(["/tmp", "/private/tmp"]);
    expect(calls).toBe(1);
    const warnings = warn.mock.calls.filter(([line]) =>
      String(line).includes("macOS user temporary directory"),
    );
    expect(warnings).toHaveLength(1);
  } finally {
    warn.mockRestore();
  }
});

// Usefulness: verifies Linux and Windows keep today's literal roots with no lookup.
test("a non-darwin platform keeps today's literal roots with no lookup", async () => {
  let calls = 0;
  const readGetconf = async () => {
    calls += 1;
    return root;
  };
  expect(await literalTmpdirRoots({ platform: "linux", readGetconf })).toEqual([
    "/tmp",
    "/private/tmp",
  ]);
  expect(await literalTmpdirRoots({ platform: "win32", readGetconf })).toEqual([]);
  expect(calls).toBe(0);
});

// Usefulness: verifies a darwin user temp root entry reports with the literal-tmp prefix.
test("reports an entry of the macOS user temp root as a literal-tmp entry", async () => {
  const platformRoot = join(root, "platform-temp");
  const inherited = join(platformRoot, "run-private");
  await mkdir(inherited, { recursive: true });
  for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, inherited);
  const literalRoots = await literalTmpdirRoots({
    platform: "darwin",
    readGetconf: async () => `${platformRoot}\n`,
  });
  const before = await snapshotInheritedTmpdir({ literalRoots });
  await writeFile(join(platformRoot, "x"), "probe");
  await writeFile(join(inherited, "y"), "probe");
  expect(await appearedInInheritedTmpdir(before)).toEqual(["literal-tmp/x", "y"]);
});

// Usefulness: verifies a darwin user temp root equal to the inherited directory reports once.
test("leaves out a darwin user temp root that is the inherited directory", async () => {
  const literalRoots = await literalTmpdirRoots({
    platform: "darwin",
    readGetconf: async () => `${root}\n`,
  });
  const before = await snapshotInheritedTmpdir({ literalRoots });
  await writeFile(join(root, "x"), "probe");
  expect(await appearedInInheritedTmpdir(before)).toEqual(["x"]);
});

// Usefulness: verifies a worker turn reports an entry of the macOS user temp root.
test("a worker turn reports an entry of the macOS user temp root", async () => {
  const platformRoot = join(root, "platform-temp");
  const inherited = join(platformRoot, "run-private");
  await mkdir(inherited, { recursive: true });
  for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, inherited);
  const literalRoots = await literalTmpdirRoots({
    platform: "darwin",
    readGetconf: async () => `${platformRoot}\n`,
  });
  const before = await snapshotWorkerTmpdir({ literalRoots });
  await writeFile(join(platformRoot, "x"), "probe");
  expect(await appearedInWorkerTmpdir(before)).toContain("literal-tmp/x");
});

// Usefulness: verifies the field stays bounded, so a busy host cannot flood the envelope.
test("lists at most 20 names", async () => {
  const before = await snapshotInheritedTmpdir({ literalRoots: [] });
  for (let i = 0; i < 25; i += 1) await mkdir(join(root, `p${String(i).padStart(2, "0")}`));
  expect(await appearedInInheritedTmpdir(before)).toHaveLength(20);
});

// Usefulness: verifies issue #2236 — a worker literal-root entry is never displaced by inherited
// entries: one literal leftover stays listed although 20 inherited names sort before it.
test("a worker turn keeps a literal-root entry when 20 inherited entries sort before it", async () => {
  const literal = await mkdtemp(join(root, "literal-"));
  const before = await snapshotWorkerTmpdir({ literalRoots: [literal] });
  for (let i = 0; i < 20; i += 1) await mkdir(join(root, `a${String(i).padStart(2, "0")}`));
  await writeFile(join(literal, "leftover"), "probe");
  const entries = await appearedInWorkerTmpdir(before);
  expect(entries).toContain("literal-tmp/leftover");
  expect(entries).toHaveLength(20);
});

// Usefulness: verifies issue #2236 — the whole worker inherited step, the realpath of TMPDIR
// included, sits inside one bound. A 5.3 second realpath ends at 5 seconds, logs the timeout, and
// keeps the literal-root entry.
test("a worker inherited realpath past the bound keeps literal-root entries", async () => {
  const literal = await mkdtemp(join(root, "literal-"));
  const before = await snapshotWorkerTmpdir({ literalRoots: [literal], inheritedBoundMs: 5_000 });
  await writeFile(join(literal, "leftover"), "probe");
  fsDelays.realpath = { path: root, ms: 5_300 };
  const started = Date.now();
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const entries = await appearedInWorkerTmpdir(before, { inheritedBoundMs: 5_000 });
    expect(Date.now() - started).toBeLessThan(6_000);
    expect(entries).toEqual(["literal-tmp/leftover"]);
    expect(warn.mock.calls.some(([line]) => String(line).includes("took over 5000 ms"))).toBe(true);
  } finally {
    resetDelays();
    warn.mockRestore();
  }
});

// Usefulness: verifies issue #2236 — a worker readdir that passes the bound starts no realpath or
// other inherited call afterwards, so the losing branch stops at its next call.
test("a worker readdir past the bound starts no realpath", async () => {
  const literal = await mkdtemp(join(root, "literal-"));
  const before = await snapshotWorkerTmpdir({ literalRoots: [literal], inheritedBoundMs: 5_000 });
  await writeFile(join(literal, "leftover"), "probe");
  const started = Date.now();
  const deadline = started + 500;
  fsDelays.readdir = { path: root, ms: 5_300 };
  fsDelays.realpathCalls = [];
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const entries = await appearedInWorkerTmpdir(before, { inheritedBoundMs: 500 });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(entries).toEqual(["literal-tmp/leftover"]);
    expect(warn.mock.calls.some(([line]) => String(line).includes("took over 500 ms"))).toBe(true);
    // Let the delayed readdir resolve, then check that no realpath started after the deadline.
    const remaining = 5_400 - (Date.now() - started);
    if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, remaining));
    expect(fsDelays.realpathCalls.some((call) => call.path === root && call.at >= deadline)).toBe(
      false,
    );
  } finally {
    resetDelays();
    warn.mockRestore();
  }
});

// Usefulness: verifies issue #2236 — the registered-turn identity lookup is inside the worker
// bound. A 5.3 second lstat of another run's registration ends at the bound with the warning and
// keeps the literal-root entry.
test("a worker registered lookup past the bound ends at the bound and keeps literal entries", async () => {
  const literal = await mkdtemp(join(root, "literal-"));
  const before = await snapshotWorkerTmpdir({ literalRoots: [literal], inheritedBoundMs: 5_000 });
  await writeFile(join(literal, "leftover"), "probe");
  const dir = join(root, "al-Ab1234");
  await mkdir(dir);
  const { dev, ino } = await stat(dir, { bigint: true });
  await mkdir(join(runsRoot, "turn-tmpdirs"), { recursive: true });
  const registryFile = join(runsRoot, "turn-tmpdirs", "al-Ab1234");
  await writeFile(registryFile, `${dev}:${ino}`);
  fsDelays.lstat = { path: registryFile, ms: 5_300 };
  const started = Date.now();
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const entries = await appearedInWorkerTmpdir(before, { inheritedBoundMs: 500 });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(entries).toEqual(["literal-tmp/leftover"]);
    expect(warn.mock.calls.some(([line]) => String(line).includes("took over 500 ms"))).toBe(true);
  } finally {
    resetDelays();
    warn.mockRestore();
  }
});

// Usefulness: verifies requirement "a reviewer turn tells the turn directory of a concurrent run
// apart" (issue #1240): the directory is registered by a process other than the one that reads the
// list, so the exact-name set of the reader cannot cover it, and the entry stays visible, marked.
test("marks the turn directory that another process created and keeps it listed", async () => {
  const other = await anotherProcess();
  const before = await snapshotInheritedTmpdir({ literalRoots: [] });
  let name;
  const seen = await other.withTurnTmpdir(async (env) => {
    name = basename(env.TMPDIR);
    return appearedInInheritedTmpdir(before);
  });
  expect(seen).toEqual([`registered/${name}`]);
});

// Usefulness: verifies requirement "an al- name that no agent-loop process created is reported as
// before" (issue #1240) next to a registered one, so the pattern alone marks nothing.
test("lists an al- directory that no process registered without a mark", async () => {
  const other = await anotherProcess();
  const before = await snapshotInheritedTmpdir({ literalRoots: [] });
  await mkdir(join(root, "al-Zq81xT"));
  const seen = await other.withTurnTmpdir(async () => appearedInInheritedTmpdir(before));
  expect(seen).toContain("al-Zq81xT");
});

// Usefulness: verifies requirement "no turn can remove an entry from the report by writing a record"
// (issue #1240, ADR 0068 decision 4, ADR 0069): a record that a turn forges for its own directory
// at most adds a mark, and the entry stays listed.
test("keeps a directory listed when a turn forges a registration for it", async () => {
  const before = await snapshotInheritedTmpdir({ literalRoots: [] });
  const dir = join(root, "al-Ab1234");
  await mkdir(dir);
  const { dev, ino } = await stat(dir, { bigint: true });
  await mkdir(join(runsRoot, "turn-tmpdirs"), { recursive: true });
  await writeFile(join(runsRoot, "turn-tmpdirs", "al-Ab1234"), `${dev}:${ino}`);
  const entries = await appearedInInheritedTmpdir(before);
  expect(entries.some((entry) => entry.endsWith("al-Ab1234"))).toBe(true);
});
