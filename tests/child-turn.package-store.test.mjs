import { mkdir, mkdtemp, realpath, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";

// Answers `git` from memory (`untrackedFilesGit`): the turn snapshots a directory that holds the
// files the case writes, and no `git` process runs.
const gitDouble = vi.hoisted(() => ({ answer: null }));
vi.mock("execa", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    execa: (command, args, options) =>
      gitDouble.answer && command === "git"
        ? gitDouble.answer(command, args, options)
        : real.execa(command, args, options),
  };
});

import { runChild } from "../src/child-turn.mjs";
import {
  changedInPackageStore,
  snapshotPackageStore,
} from "../src/lib/evidence/package-store-entries.mjs";
import { failedTurnEvidence } from "../src/lib/evidence/turn-evidence.mjs";
import { ExecError } from "../src/lib/exec.mjs";
import { setVerbose } from "../src/lib/log.mjs";
import { MutationError } from "../src/lib/snapshot.mjs";
import { scripted } from "./agent-doubles.mjs";
import { removePath } from "./fs-helpers.mjs";
import { createCleanRepoDir, createLinkedWorkTree, untrackedFilesGit } from "./git-helpers.mjs";

// A turn reads the host's literal `/tmp` roots, whose churn these assertions do not cover (issue
// #1713).
vi.mock("../src/lib/evidence/tmpdir-entries.mjs", async (importOriginal) => {
  const real = await importOriginal();
  return { ...real, literalTmpdirRoots: () => [] };
});

let repo;
let store;
const modulesFile = () => join(repo, "node_modules", ".modules.yaml");
const record = async (text) => {
  await mkdir(join(repo, "node_modules"), { recursive: true });
  await writeFile(modulesFile(), text);
};
const recordStore = (dir) => record(JSON.stringify({ storeDir: dir }, null, 2));
// The directory holds the files the case writes, and `untrackedFilesGit` reports each top-level
// file, so a mutation check still sees a leak and no `git` process runs.
beforeEach(async () => {
  repo = await createCleanRepoDir();
  gitDouble.answer = untrackedFilesGit;
  store = await mkdtemp(join(tmpdir(), "package-store-"));
  for (const dir of ["links", "projects", "files"]) {
    await mkdir(join(store, "v11", dir), { recursive: true });
  }
  await writeFile(join(store, "v11", "index.db"), "index");
  await recordStore(join(store, "v11"));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  gitDouble.answer = null;
  await removePath(repo);
  await removePath(store);
});

const turn = (roleName, act, cwd = repo) =>
  runChild({
    agents: { fake: scripted([act]) },
    role: { kind: "fake", sessionId: null },
    roleName,
    prompt: "go",
    cwd,
  });

// The work tree root that the double reports. Null is a directory outside Git.
const rootIs = (root) => {
  gitDouble.answer = (command, args, options) =>
    args.includes("--show-toplevel")
      ? { exitCode: root === null ? 128 : 0, stdout: root ?? "", stderr: "" }
      : untrackedFilesGit(command, args, options);
};

const install = async () => {
  await mkdir(join(store, "v11", "projects", "hash1"));
  await mkdir(join(store, "v11", "links", "@scope"));
  await writeFile(join(store, "v11", "index.db"), "index grew");
};
const INSTALL_NAMES = ["v11/index.db", "v11/links/@scope", "v11/projects/hash1"];

// Usefulness: verifies acceptance #1045 — a reviewer turn that writes to the package store reports
// the names that changed, because the mutation check cannot see a write outside the repository.
test("an ok reviewer turn reports a package store change by name", async () => {
  const result = await turn("reviewer", async () => {
    await install();
    return "done";
  });
  expect(result.status).toBe("ok");
  expect(result.packageStoreEntries).toEqual(INSTALL_NAMES);
});

// Usefulness: verifies the failed turn reports it too, because a failed install is the turn most
// likely to leave a half-written store.
test("an error reviewer turn reports a package store change by name", async () => {
  const result = await turn("reviewer", async () => {
    await install();
    throw new Error("adapter failed");
  });
  expect(result.status).toBe("error");
  expect(result.packageStoreEntries).toEqual(INSTALL_NAMES);
});

// Usefulness: verifies acceptance #1045 — a turn with no store change carries no field.
test("a reviewer turn that changed no package store entry carries no field", async () => {
  const result = await turn("reviewer", async () => "done");
  expect(result).not.toHaveProperty("packageStoreEntries");
});

// Usefulness: verifies the report is reviewer-only, because a worker legitimately installs.
test("a worker turn carries no field", async () => {
  const result = await turn("worker", async () => {
    await install();
    return "done";
  });
  expect(result).not.toHaveProperty("packageStoreEntries");
});

// Usefulness: verifies the list is bounded, because a large install adds thousands of names.
test("the report names at most 20 entries, sorted", async () => {
  const result = await turn("reviewer", async () => {
    for (let i = 0; i < 30; i++) {
      await mkdir(join(store, "v11", "links", `pkg-${String(i).padStart(2, "0")}`));
    }
    return "done";
  });
  expect(result.packageStoreEntries).toHaveLength(20);
  expect(result.packageStoreEntries[0]).toBe("v11/links/pkg-00");
  expect(result.packageStoreEntries).toEqual([...result.packageStoreEntries].sort());
});

// Usefulness: verifies the read is bounded in size, because the store grows without limit. A
// directory over the scan limit is not read, so the snapshot is null and no turn fails on it.
test("a directory over the scan limit is left unread", async () => {
  for (let i = 0; i < 8; i++) await mkdir(join(store, "v11", "links", `pkg-${i}`));
  expect(await snapshotPackageStore({ cwd: repo, scanLimit: 5 })).toBeNull();
  expect(await snapshotPackageStore({ cwd: repo, scanLimit: 50 })).not.toBeNull();
});

// Usefulness: verifies a host with no package store reports nothing and fails nothing.
test("a missing package store carries no field", async () => {
  await recordStore(join(store, "absent", "v11"));
  const result = await turn("reviewer", async () => "done");
  expect(result.status).toBe("ok");
  expect(result).not.toHaveProperty("packageStoreEntries");
});

// Usefulness: verifies requirement "a fatal reviewer error carries the entries": a mutation ends
// the turn by a throw, and the entries must still reach the dispatcher.
test("a reviewer mutation error carries the package store entries", async () => {
  const error = await turn("reviewer", async () => {
    await install();
    await writeFile(join(repo, "leak.txt"), "leak\n");
    return "done";
  }).catch((err) => err);
  expect(error).toBeInstanceOf(MutationError);
  expect(failedTurnEvidence(error).packageStoreEntries).toEqual(INSTALL_NAMES);
});

// Usefulness: verifies the same for a cancel, which ends the turn by a different throw.
test("a canceled reviewer turn carries the package store entries", async () => {
  const error = await turn("reviewer", async () => {
    await install();
    throw new ExecError("canceled", { isCanceled: true });
  }).catch((err) => err);
  expect(error).toMatchObject({ isCanceled: true });
  expect(failedTurnEvidence(error).packageStoreEntries).toEqual(INSTALL_NAMES);
});

// Usefulness: verifies a fatal error that cannot take a property still carries the entries.
test("a frozen fatal error still carries the package store entries", async () => {
  const fatal = Object.freeze(Object.assign(new Error("fatal"), { name: "MutationError" }));
  const error = await turn("reviewer", async () => {
    await install();
    throw fatal;
  }).catch((err) => err);
  expect(error).toBe(fatal);
  expect(failedTurnEvidence(error).packageStoreEntries).toEqual(INSTALL_NAMES);
});

// Usefulness: verifies requirement "a cancel ends the turn as a cancel on every path" (issue #1045):
// a reviewer turn that fails while its signal is aborted must propagate the cancel, because a
// handled-error result would record a canceled turn as a failed one.
test("a reviewer turn that fails after a cancel ends as a cancel", async () => {
  const controller = new AbortController();
  const error = await runChild({
    agents: {
      fake: scripted([
        async () => {
          await install();
          controller.abort();
          throw new Error("adapter failed");
        },
      ]),
    },
    role: { kind: "fake", sessionId: null },
    roleName: "reviewer",
    prompt: "go",
    cwd: repo,
    signal: controller.signal,
  }).catch((err) => err);
  expect(error).toMatchObject({ isCanceled: true });
  // The reads ran before the cancel check, so the cancel error carries what they found, as the
  // fatal path does, because the dispatcher builds its envelope and `lastResult` from the error.
  expect(failedTurnEvidence(error).packageStoreEntries).toEqual(INSTALL_NAMES);
});

// Usefulness: verifies requirement "a cancel after the post-turn reads scans each advisory list once"
// (issue #1127): the scan logs one debug line per list, so a second scan in the cancel path shows as
// a repeated line, which no other test would catch because the carried lists stay equal.
test("a cancel after the post-turn reads scans each advisory list once", async () => {
  const temp = await mkdtemp(join(tmpdir(), "package-store-inherited-"));
  for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, temp);
  const controller = new AbortController();
  // The cancel lands after the post-turn reads start: the first advisory diagnostic aborts the signal.
  // The advisory lines are debug diagnostics, so the turn runs with verbose logging on.
  setVerbose(true);
  const debug = vi.spyOn(console, "log").mockImplementation((line) => {
    if (String(line).includes("debug: reviewer:")) controller.abort();
  });
  try {
    const error = await runChild({
      agents: {
        fake: scripted([
          async () => {
            await install();
            await mkdir(join(temp, "m54-3db54ca8"));
            return "done";
          },
        ]),
      },
      role: { kind: "fake", sessionId: null },
      roleName: "reviewer",
      prompt: "go",
      cwd: repo,
      signal: controller.signal,
    }).catch((err) => err);
    expect(error).toMatchObject({ isCanceled: true });
    expect(failedTurnEvidence(error).packageStoreEntries).toEqual(INSTALL_NAMES);
    expect(failedTurnEvidence(error).inheritedTmpdirEntries).toEqual(["m54-3db54ca8"]);
    const lines = debug.mock.calls.map((call) => String(call[0]));
    expect(lines.filter((line) => line.includes("inherited temporary directory"))).toHaveLength(1);
    expect(lines.filter((line) => line.includes("package store entries changed"))).toHaveLength(1);
  } finally {
    debug.mockRestore();
    setVerbose(false);
    await removePath(temp);
  }
});

// Usefulness: verifies the sibling evidence on the same path (issue #1024): the entries that the
// turn left in the inherited temporary directory ride on the cancel error as well.
test("a reviewer turn that fails after a cancel carries the temporary directory entries", async () => {
  const temp = await mkdtemp(join(tmpdir(), "package-store-inherited-"));
  for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, temp);
  try {
    const controller = new AbortController();
    const error = await runChild({
      agents: {
        fake: scripted([
          async () => {
            await mkdir(join(temp, "m54-3db54ca8"));
            controller.abort();
            throw new Error("adapter failed");
          },
        ]),
      },
      role: { kind: "fake", sessionId: null },
      roleName: "reviewer",
      prompt: "go",
      cwd: repo,
      signal: controller.signal,
    }).catch((err) => err);
    expect(error).toMatchObject({ isCanceled: true });
    expect(failedTurnEvidence(error).inheritedTmpdirEntries).toEqual(["m54-3db54ca8"]);
  } finally {
    await removePath(temp);
  }
});

// Usefulness: verifies the narrowed contract (issue #1045): the field names changes in the store
// that the `node_modules/.modules.yaml` of the work tree records as `storeDir`, and any other
// case gives no field. It never claims that the reviewer's install used that store.
describe("the store that the work tree recorded", () => {
  const installed = async () => {
    await install();
    return "done";
  };

  // Usefulness: verifies the field names changes in the store that the work tree records, so the
  // parent knows the recorded store changed during the turn. The runtime cannot attribute the
  // change to the turn.
  test("is read when the file names it", async () => {
    await recordStore(join(store, "v11"));
    const result = await turn("reviewer", installed);
    expect(result.packageStoreEntries).toEqual(INSTALL_NAMES);
  });

  // Usefulness: verifies the field does not predict the store of a later install: an environment
  // variable that selects another store changes nothing, because the field only reports changes
  // in the recorded store, whoever made them.
  test("is read whatever the environment selects for a later install", async () => {
    vi.stubEnv("pnpm_config_store_dir", join(store, "elsewhere"));
    vi.stubEnv("PNPM_HOME", join(store, "elsewhere"));
    vi.stubEnv("XDG_DATA_HOME", join(store, "elsewhere"));
    vi.stubEnv("XDG_CONFIG_HOME", join(store, "elsewhere"));
    const result = await turn("reviewer", installed);
    expect(result.packageStoreEntries).toEqual(INSTALL_NAMES);
  });

  // Usefulness: verifies a store file that is absent, malformed, relative, a directory, or over the
  // byte cap gives no field, so a read the runtime cannot trust never names a store.
  test.each([
    ["is absent", () => removePath(join(repo, "node_modules"))],
    ["names no store", () => record('{ "layoutVersion": 5 }')],
    // pnpm 12.11.2 writes JSON. Metadata that does not parse as JSON gives no field.
    [
      "is malformed JSON",
      () =>
        record(`{
  "storeDir": ${JSON.stringify(join(store, "v11"))},
  "list": [
`),
    ],
    [
      "is plain YAML",
      () =>
        record(`layoutVersion: 5
storeDir: ${join(store, "v11")}
`),
    ],
    ["names a relative store", () => record('{ "storeDir": "relative/store" }')],
    [
      "is a directory",
      async () => {
        await removePath(modulesFile());
        await mkdir(modulesFile());
      },
    ],
    [
      "is over the byte cap",
      () => record(`{ "storeDir": ${JSON.stringify(join(store, "v11"))} }${" ".repeat(2 << 20)}`),
    ],
  ])("gives no field when the file %s", async (_name, arrange) => {
    await arrange();
    const result = await turn("reviewer", installed);
    expect(result.status).toBe("ok");
    expect(result).not.toHaveProperty("packageStoreEntries");
  });

  // Usefulness: verifies the reported case: an unused default store that changes during the turn
  // gives no field when the work tree recorded another store.
  test("gives no field for a change in an unused default store", async () => {
    const home = await mkdtemp(join(tmpdir(), "package-store-home-"));
    try {
      for (const name of ["HOME", "USERPROFILE"]) vi.stubEnv(name, home);
      vi.stubEnv("LOCALAPPDATA", join(home, "AppData", "Local"));
      vi.stubEnv("XDG_DATA_HOME", undefined);
      const unused = [
        join(home, "AppData", "Local", "pnpm", "store"),
        join(home, "Library", "pnpm", "store"),
        join(home, ".local", "share", "pnpm", "store"),
      ];
      for (const root of unused) await mkdir(join(root, "v11", "projects"), { recursive: true });
      await recordStore(join(store, "v11"));
      const result = await turn("reviewer", async () => {
        for (const root of unused) await mkdir(join(root, "v11", "projects", "hash9"));
        return "done";
      });
      expect(result).not.toHaveProperty("packageStoreEntries");
    } finally {
      await removePath(home);
    }
  });
});

// Issue #2620: a directory below the work tree root often has no recorded-store file of its own.
describe("a run that starts below the work tree root", () => {
  let other;
  let sub;
  const recordAt = async (dir, text) => {
    await mkdir(join(dir, "node_modules"), { recursive: true });
    await writeFile(join(dir, "node_modules", ".modules.yaml"), text);
  };
  const naming = (storeRoot) => JSON.stringify({ storeDir: join(storeRoot, "v11") });
  beforeEach(async () => {
    other = await mkdtemp(join(tmpdir(), "package-store-nested-"));
    await mkdir(join(other, "v11"));
    sub = join(repo, "packages", "a");
    await mkdir(sub, { recursive: true });
    rootIs(repo);
  });
  afterEach(async () => {
    await removePath(other);
  });

  // Usefulness: verifies #2620 - a reviewer install into the store that the root records is
  // reported, and a directory between `cwd` and the root is not read.
  test("finds the store of the root, not of a directory between", async () => {
    await recordAt(join(repo, "packages"), naming(other));
    const result = await turn(
      "reviewer",
      async () => {
        await install();
        return "done";
      },
      sub,
    );
    expect(result.packageStoreEntries).toEqual(INSTALL_NAMES);
    await removePath(modulesFile());
    expect(await snapshotPackageStore({ cwd: sub })).toBeNull();
  });

  // Usefulness: verifies #2620 - a file in `cwd` still wins over the file of the root.
  test("reads a valid file in cwd over the file of the root", async () => {
    await recordAt(sub, naming(other));
    expect((await snapshotPackageStore({ cwd: sub })).root).toBe(other);
  });

  // Usefulness: verifies #2620 - a file in `cwd` that exists is final, so an unusable one never
  // falls back to the valid file of the root. The byte cap of the `cwd` read stays.
  test.each([
    ["is malformed", (file) => writeFile(file, "{")],
    ["names no store", (file) => writeFile(file, '{ "layoutVersion": 5 }')],
    ["names a relative store", (file) => writeFile(file, '{ "storeDir": "relative/store" }')],
    ["is over the byte cap", (file) => writeFile(file, `${naming(other)}${" ".repeat(2 << 20)}`)],
    ["is a directory", (file) => mkdir(file)],
  ])("gives no field when the file in cwd %s", async (_name, arrange) => {
    await mkdir(join(sub, "node_modules"));
    await arrange(join(sub, "node_modules", ".modules.yaml"));
    expect(await snapshotPackageStore({ cwd: sub })).toBeNull();
  });

  // Usefulness: verifies #2620 - the byte cap applies to the read of the root file too.
  test("gives no field when the file of the root is over the byte cap", async () => {
    await record(`${naming(store)}${" ".repeat(2 << 20)}`);
    expect(await snapshotPackageStore({ cwd: sub })).toBeNull();
  });

  // Usefulness: verifies #2620 - a directory outside Git has no root to read, which is an unknown
  // store and not a failed read, so it logs no warning.
  test("gives null without a warning outside Git", async () => {
    rootIs(null);
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await snapshotPackageStore({ cwd: sub })).toBeNull();
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  // Usefulness: verifies #2620 - a linked work tree reads its own root. Real `git` is needed,
  // because it resolves the root from the `.git` file of the tree, which a double would only echo.
  test("reads the root of a linked work tree, not the main work tree", async () => {
    gitDouble.answer = null;
    const { base, main, linked } = await createLinkedWorkTree();
    try {
      const nested = join(linked, "packages", "a");
      await mkdir(nested, { recursive: true });
      await recordAt(main, naming(other));
      await recordAt(linked, naming(store));
      expect((await snapshotPackageStore({ cwd: nested })).root).toBe(store);
      await removePath(join(linked, "node_modules"));
      expect(await snapshotPackageStore({ cwd: nested })).toBeNull();
    } finally {
      await removePath(base);
    }
  });
});

// Usefulness: verifies requirement "the after-read runs on a cancel too, under its own bound"
// (issue #1045): a canceled reviewer turn keeps the field, as `inheritedTmpdirEntries` does, even
// though the turn signal is aborted.
test("a canceled reviewer turn with an aborted signal still carries the entries", async () => {
  const controller = new AbortController();
  const error = await runChild({
    agents: {
      fake: scripted([
        async () => {
          await install();
          controller.abort();
          throw new ExecError("canceled", { isCanceled: true });
        },
      ]),
    },
    role: { kind: "fake", sessionId: null },
    roleName: "reviewer",
    prompt: "go",
    cwd: repo,
    signal: controller.signal,
  }).catch((err) => err);
  expect(error).toMatchObject({ isCanceled: true });
  expect(failedTurnEvidence(error).packageStoreEntries).toEqual(INSTALL_NAMES);
});

// Usefulness: verifies the size bound covers the root directory too, because the root listing is
// a directory read like any other.
test("a store root over the scan limit is left unread", async () => {
  for (let i = 0; i < 8; i++) await mkdir(join(store, `entry-${i}`));
  expect(await snapshotPackageStore({ cwd: repo, scanLimit: 5 })).toBeNull();
});

// Usefulness: verifies requirement "a snapshot keeps its root" (issue #1045): a recorded store that
// changes between the two reads must give no field, because the two reads saw different stores
// and every entry would read as added or removed.
test("a recorded store that changes between the reads gives no field", async () => {
  const other = await mkdtemp(join(tmpdir(), "package-store-other-"));
  try {
    await mkdir(join(other, "v11", "projects", "unrelated"), { recursive: true });
    const before = await snapshotPackageStore({ cwd: repo });
    await recordStore(join(other, "v11"));
    expect(await changedInPackageStore(before, { cwd: repo })).toEqual([]);
    await recordStore(join(store, "v11"));
    await mkdir(join(store, "v11", "projects", "hash1"));
    expect(await changedInPackageStore(before, { cwd: repo })).toEqual(["v11/projects/hash1"]);
  } finally {
    await removePath(other);
  }
});

// Issue #2577: a new `projects/` entry is a link to the directory that an install recorded.
describe("a new projects/ link", () => {
  let other;
  let extra;
  beforeEach(async () => {
    other = await mkdtemp(join(tmpdir(), "package-store-project-"));
    extra = [other];
  });
  afterEach(async () => {
    for (const dir of extra) await removePath(dir);
  });

  // A junction on Windows, which needs no privilege. The type is ignored elsewhere.
  const link = (target, path) => symlink(target, path, "junction");
  const project = (target, name = "hash1") => link(target, join(store, "v11", "projects", name));
  const directory = async (...parts) => {
    const dir = join(...parts);
    await mkdir(dir, { recursive: true });
    return dir;
  };
  // The record that `withTurnTmpdir` gives `onTurnTmpdir`, and the path that it names.
  const turnRecord = async () => {
    const parent = await mkdtemp(join(tmpdir(), "package-store-turn-"));
    extra.push(parent);
    const dir = await directory(parent, "al-turn01");
    const record = { dir, parentReal: await realpath(parent) };
    return { record, path: join(record.parentReal, basename(dir)) };
  };
  // The changed names between two reads around `act`.
  const changedBy = async (act, { cwd = repo, turnDirs = [] } = {}) => {
    const before = await snapshotPackageStore({ cwd });
    await act();
    return changedInPackageStore(before, { cwd, turnDirs });
  };
  // Usefulness: verifies #2577 — an install of another work tree is not named.
  test("to a directory outside the run is left out", async () => {
    expect(await changedBy(() => project(other))).toEqual([]);
  });

  // Usefulness: verifies the filter compares with the Git root, so an install at the root stays
  // named when `cwd` is a subdirectory that records the store.
  test("into the work tree of the run is reported", async () => {
    const sub = await directory(repo, "sub");
    await mkdir(join(sub, "node_modules"));
    await writeFile(
      join(sub, "node_modules", ".modules.yaml"),
      JSON.stringify({ storeDir: join(store, "v11") }),
    );
    rootIs(repo);
    const names = await changedBy(
      async () => {
        await project(repo, "root");
        await project(await directory(repo, "packages", "a"), "nested");
      },
      { cwd: sub },
    );
    expect(names).toEqual(["v11/projects/nested", "v11/projects/root"]);
  });

  // Usefulness: verifies an install of the reviewer in its private temporary directory stays named,
  // while the directory exists and after its removal.
  test("into a private turn directory is reported", async () => {
    const kept = await turnRecord();
    const removed = await turnRecord();
    const names = await changedBy(
      async () => {
        await project(await directory(kept.path, "probe"), "kept");
        await project(await directory(removed.path, "probe"), "removed");
        await removePath(removed.record.dir);
      },
      { turnDirs: [kept.path, removed.path] },
    );
    expect(names).toEqual(["v11/projects/kept", "v11/projects/removed"]);
  });

  // Usefulness: verifies the compare is by path segment, so a sibling with the work tree path as a
  // text prefix is another project.
  test("to a sibling with the same prefix as the work tree is left out", async () => {
    const sibling = await directory(`${repo}-other`);
    extra.push(sibling);
    expect(await changedBy(() => project(sibling))).toEqual([]);
  });

  // Usefulness: verifies an entry that is not proven to be another project stays named.
  test("to a missing target, and an entry that is not a link, are reported", async () => {
    const names = await changedBy(async () => {
      const gone = await directory(other, "gone");
      await project(gone, "gone");
      await removePath(gone);
      await mkdir(join(store, "v11", "projects", "plain"));
    });
    expect(names).toEqual(["v11/projects/gone", "v11/projects/plain"]);
  });

  // Usefulness: verifies #2577 — a new `links/` entry, a vanished `projects/` entry, and `index.db`
  // stay named beside a left-out entry.
  test("leaves a new links/ entry, a vanished entry, and index.db reported", async () => {
    await project(other, "old");
    const names = await changedBy(async () => {
      await removePath(join(store, "v11", "projects", "old"));
      await project(other);
      await link(other, join(store, "v11", "links", "linked"));
      await writeFile(join(store, "v11", "index.db"), "index grew");
    });
    expect(names).toEqual(["v11/index.db", "v11/links/linked", "v11/projects/old"]);
  });

  // Usefulness: verifies an unknown turn directory or work tree root keeps the entry.
  test("is reported when the turn directories or the work tree root are unknown", async () => {
    expect(await changedBy(() => project(other), { turnDirs: null })).toEqual([
      "v11/projects/hash1",
    ]);
    rootIs(null);
    expect(await changedBy(() => project(other, "hash2"))).toEqual(["v11/projects/hash2"]);
    rootIs(join(other, "missing"));
    expect(await changedBy(() => project(other, "hash3"))).toEqual(["v11/projects/hash3"]);
  });

  // Usefulness: verifies both sides of the compare are canonical, so an alias of the work tree
  // (a link here, as for `/var` or an 8.3 short path, and another case on Windows) is the same place.
  test("compares the work tree and the target by their real paths", async () => {
    const alias = join(other, "alias");
    await link(repo, alias);
    const inside = await directory(repo, "inside");
    rootIs(alias);
    expect(await changedBy(() => project(inside, "real"))).toEqual(["v11/projects/real"]);
    rootIs(await realpath(repo));
    expect(await changedBy(() => project(join(alias, "inside"), "aliased"))).toEqual([
      "v11/projects/aliased",
    ]);
    if (process.platform === "win32") {
      expect(await changedBy(() => project(inside.toUpperCase(), "cased"))).toEqual([
        "v11/projects/cased",
      ]);
    }
  });

  // Usefulness: verifies the target is the real path of the entry: pnpm writes a relative link on
  // POSIX, and its text names another directory from a store path that goes through a link.
  // Skipped on Windows, where a relative directory symlink needs a privilege.
  test.skipIf(process.platform === "win32")(
    "resolves a relative link against the real store path",
    async () => {
      const base = await realpath(other);
      const realStore = join(base, "store");
      for (const dir of ["links", "projects"]) await directory(realStore, "v11", dir);
      // The alias is deeper than the store, so `..` segments climb to another place from it.
      const alias = join(await directory(base, "x", "y"), "alias");
      await symlink(realStore, alias);
      await recordStore(join(alias, "v11"));
      const relativeProject = async (target, name) => {
        const projects = join(realStore, "v11", "projects");
        const text = relative(projects, await realpath(target));
        await symlink(text, join(projects, name));
        return resolve(alias, "v11", "projects", text);
      };
      const outside = await directory(base, "target");
      const inside = await directory(repo, "inside");
      const names = await changedBy(async () => {
        await relativeProject(outside, "out");
        // A directory where the text lands from the alias, so a text resolve reads it as outside.
        const textual = await relativeProject(inside, "in");
        expect(relative(await realpath(repo), textual).startsWith("..")).toBe(true);
        await directory(textual);
      });
      expect(names).toEqual(["v11/projects/in"]);
    },
  );

  // Usefulness: verifies left-out entries take no place under the cap of 20.
  test("takes no place in the capped list", async () => {
    const names = await changedBy(async () => {
      for (let i = 0; i < 25; i++) await project(other, `a${String(i).padStart(2, "0")}`);
      await mkdir(join(store, "v11", "projects", "zzz"));
    });
    expect(names).toEqual(["v11/projects/zzz"]);
  });

  // A reviewer turn whose adapter reports its private directory, as `runAgent` does.
  const reviewerTurn = (act, options) =>
    runChild({
      agents: { fake: scripted([act].flat()) },
      role: { kind: "fake", sessionId: null },
      roleName: "reviewer",
      prompt: "go",
      cwd: repo,
      ...options,
    });

  // Usefulness: verifies the turn gives the read its private directory, and the caller callback
  // also receives the record.
  test("is left out or reported by a reviewer turn", async () => {
    const { record, path } = await turnRecord();
    const seen = [];
    const outside = await reviewerTurn(
      async (_state, _prompt, options) => {
        await options.onTurnTmpdir?.(record);
        await project(other, "outside");
        return "done";
      },
      { onTurnTmpdir: async (value) => seen.push(value) },
    );
    expect(outside.status).toBe("ok");
    expect(outside).not.toHaveProperty("packageStoreEntries");
    expect(seen).toEqual([record]);
    const inside = await reviewerTurn(async (_state, _prompt, options) => {
      await options.onTurnTmpdir?.(record);
      await project(await directory(path, "probe"), "inside");
      return "done";
    });
    expect(inside.packageStoreEntries).toEqual(["v11/projects/inside"]);
  });

  // Usefulness: verifies every child call of a turn counts: a rerun keeps the directory of the
  // first call, and one call with no usable record keeps every entry.
  test.each([
    ["gives a record", true, ["v11/projects/first"]],
    ["gives no record", false, ["v11/projects/first", "v11/projects/outside"]],
  ])("is judged against each child call when the rerun %s", async (_name, records, expected) => {
    const first = await turnRecord();
    const second = await turnRecord();
    const result = await reviewerTurn([
      async (_state, _prompt, options) => {
        await options.onTurnTmpdir?.(first.record);
        throw Object.assign(new Error("context limit"), { errorKind: "context-limit" });
      },
      async (_state, _prompt, options) => {
        await options.onTurnTmpdir?.(records ? second.record : { dir: second.record.dir });
        await project(await directory(first.path, "probe"), "first");
        await project(other, "outside");
        return "done";
      },
    ]);
    expect(result.packageStoreEntries).toEqual(expected);
  });
});
