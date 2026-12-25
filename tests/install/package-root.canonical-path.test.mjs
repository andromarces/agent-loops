import { link, mkdir, rename, symlink, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { existsSync, realpathSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative, sep } from "node:path";
import { afterEach, expect, test, vi } from "vite-plus/test";
import {
  EPHEMERAL_ROOT_MESSAGE,
  installRefusal,
  isEphemeralPackageRoot,
} from "../../src/install/package-root.mjs";
import { removePath, trackedTempDir } from "../fs-helpers.mjs";
import { LINK_TYPE } from "./install-helpers.mjs";

const realpathMock = vi.hoisted(() => ({
  fail: null,
  readdirFail: null,
  readdirList: null,
  lstatFail: null,
  beforeLstat: null,
}));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal();
  const failing =
    (realpath) =>
    (path, ...rest) => {
      if (realpathMock.fail?.(String(path))) {
        throw Object.assign(new Error(`EACCES: permission denied, realpath '${path}'`), {
          code: "EACCES",
        });
      }
      return realpath(path, ...rest);
    };
  // A predicate that returns an error code makes the call throw it.
  const failingWith =
    (call, predicate) =>
    (path, ...rest) => {
      const code = realpathMock[predicate]?.(String(path));
      if (code) throw Object.assign(new Error(`${code}: ${call} '${path}'`), { code });
      return actual[call](path, ...rest);
    };
  return {
    ...actual,
    // `readdirList` returns the listing to report for a directory, or null for the real one.
    readdirSync: (path, ...rest) =>
      realpathMock.readdirList?.(String(path)) ??
      failingWith("readdirSync", "readdirFail")(path, ...rest),
    // `beforeLstat` runs before each `lstatSync` until it returns true, to change the file
    // system mid-check.
    lstatSync: (path, ...rest) => {
      if (realpathMock.beforeLstat?.(String(path)) === true) realpathMock.beforeLstat = null;
      return failingWith("lstatSync", "lstatFail")(path, ...rest);
    },
    realpathSync: Object.assign(failing(actual.realpathSync), {
      native: failing(actual.realpathSync.native),
    }),
  };
});

const BUNX_LAYOUT = ["bunx-501-pkg@1.0.0", "node_modules"];
const YARN_LAYOUT = ["xfs-8de51b90", "dlx-31536", ".yarn", "cache", "x.zip", "node_modules"];
const paths = [];

afterEach(async () => {
  realpathMock.fail = null;
  realpathMock.readdirFail = null;
  realpathMock.readdirList = null;
  realpathMock.lstatFail = null;
  realpathMock.beforeLstat = null;
  for (const path of paths.splice(0)) await removePath(path);
});

async function scratch() {
  return realpathSync(await trackedTempDir("agent-loop-canonical-", paths));
}

// Usefulness: verifies #962 review — a package junction inside a runner layout stays refused when its target is stable, because the installer renders the junction path into the entry points and the runner can delete it.
test("a junction package root inside a temporary runner layout is refused", async () => {
  const base = await scratch();
  const tempRoot = join(base, "temp");
  const stable = join(base, "stable", "pkg");
  await mkdir(stable, { recursive: true });
  const roots = { bunx: [tempRoot], yarn: [tempRoot] };
  for (const layout of [BUNX_LAYOUT, YARN_LAYOUT]) {
    await mkdir(join(tempRoot, ...layout), { recursive: true });
    const junction = join(tempRoot, ...layout, "pkg");
    await symlink(stable, junction, LINK_TYPE);
    expect(isEphemeralPackageRoot(junction, process.platform, roots), junction).toBe(true);
  }
  expect(isEphemeralPackageRoot(stable, process.platform, roots)).toBe(false);
});

// Usefulness: verifies #962 review — a realpath failure other than a missing path refuses the install, so an unreadable alias is never accepted where its canonical spelling is refused.
test("a package root that cannot be canonicalized is refused", async () => {
  const base = await scratch();
  const realTemp = join(base, "real");
  const linkTemp = join(base, "link");
  await mkdir(join(realTemp, ...BUNX_LAYOUT, "pkg"), { recursive: true });
  await symlink(realTemp, linkTemp, LINK_TYPE);
  const roots = { bunx: [realTemp], yarn: [realTemp] };
  const alias = join(linkTemp, ...BUNX_LAYOUT, "pkg");
  expect(isEphemeralPackageRoot(alias, process.platform, roots)).toBe(true);

  realpathMock.fail = (path) => path.startsWith(linkTemp);
  expect(isEphemeralPackageRoot(alias, process.platform, roots), alias).toBe(true);
  const stable = join(base, "stable", "pkg");
  await mkdir(stable, { recursive: true });
  realpathMock.fail = (path) => path === stable;
  expect(isEphemeralPackageRoot(stable, process.platform, roots), stable).toBe(true);
  expect(installRefusal(stable)).toMatch(/^Refusing to install/);
});

// Usefulness: verifies #1081 — an unreadable folder refuses with a message that names the unreadable package path and not a runner cache, so a user with a stable global install is not told to install globally; a proven runner cache keeps its own message.
test("a package root that cannot be read is refused without the runner-cache message", async () => {
  const base = await scratch();
  const stable = join(base, "stable", "pkg");
  await mkdir(stable, { recursive: true });
  realpathMock.fail = (path) => path === stable;
  const refusal = installRefusal(stable);
  expect(refusal).toMatch(/^Refusing to install/);
  expect(refusal).toContain(stable);
  expect(refusal).not.toMatch(/npx|dlx|bunx|cache/);
  expect(refusal).not.toBe(EPHEMERAL_ROOT_MESSAGE);
  realpathMock.fail = null;

  const npxRoot = join(base, "_npx", "0123456789abcdef", "node_modules", "pkg");
  await mkdir(npxRoot, { recursive: true });
  expect(installRefusal(npxRoot)).toBe(EPHEMERAL_ROOT_MESSAGE);
});

// Usefulness: verifies #1088 — the unreadable-path refusal names the folder that failed, not only the package root, so a user can fix the permission on that folder without searching for it; it also covers a parent folder and a temporary root, which the package root alone does not point at.
test("the unreadable-path refusal names the folder that failed", async () => {
  const base = await scratch();
  const denied = join(base, "denied");
  const stable = join(denied, "pkg");
  await mkdir(stable, { recursive: true });
  // The check names a folder by its long spelling, which differs from `denied` under an 8.3
  // temporary root, so the mock and the assertions match on the folder name.
  const namesFolder = (name) => new RegExp(`folder .*[\\\\/]${name} cannot be read`);
  realpathMock.fail = (path) => basename(path) === "denied";
  const refusal = installRefusal(stable);
  expect(refusal).toMatch(/^Refusing to install/);
  expect(refusal).toMatch(namesFolder("denied"));
  expect(refusal).not.toBe(EPHEMERAL_ROOT_MESSAGE);
  expect(isEphemeralPackageRoot(stable, process.platform, { bunx: [], yarn: [] })).toBe(true);

  const unreadableTemp = join(base, "unreadable-temp");
  await mkdir(unreadableTemp);
  realpathMock.fail = (path) => basename(path) === "unreadable-temp";
  const saved = process.env.AGENT_LOOP_INHERITED_TMPDIR;
  process.env.AGENT_LOOP_INHERITED_TMPDIR = JSON.stringify([unreadableTemp]);
  try {
    expect(installRefusal(stable)).toMatch(namesFolder("unreadable-temp"));
  } finally {
    if (saved === undefined) delete process.env.AGENT_LOOP_INHERITED_TMPDIR;
    else process.env.AGENT_LOOP_INHERITED_TMPDIR = saved;
  }
});

// Usefulness: verifies #1088 review — when the stat of a child folder fails, the refusal names that child and not its readable parent, so the user fixes the folder that is denied; the 8.3 expansion that reads each segment runs on Windows only.
test.skipIf(process.platform !== "win32")(
  "the refusal names a child folder whose stat fails, not its parent",
  async () => {
    const base = await scratch();
    const denied = join(base, "denied");
    const stable = join(denied, "pkg");
    await mkdir(stable, { recursive: true });
    realpathMock.lstatFail = (path) => (basename(path) === "denied" ? "EPERM" : null);
    const refusal = installRefusal(stable);
    expect(refusal).toMatch(/folder .*[\\/]denied cannot be read/);
    expect(refusal).not.toBe(EPHEMERAL_ROOT_MESSAGE);
    expect(isEphemeralPackageRoot(stable, process.platform, { bunx: [], yarn: [] })).toBe(true);
  },
);

// Usefulness: verifies #1088 review — when the stat of a sibling entry fails during short-name expansion, the refusal names the folder that holds the sibling and never calls the sibling, which may be a regular file, a folder; the expansion runs on Windows only.
test.skipIf(process.platform !== "win32")(
  "the refusal does not call a sibling file whose stat fails a folder",
  async () => {
    const base = await scratch();
    const stable = join(base, "stablepkg", "pkg");
    await mkdir(stable, { recursive: true });
    await writeFile(join(base, "aaa-file.txt"), "");
    // The listing of `base` omits `stablepkg`, so the expansion compares file ids of the siblings.
    realpathMock.readdirList = (path) =>
      basename(path) === basename(base) ? ["aaa-file.txt"] : null;
    realpathMock.lstatFail = (path) => (basename(path) === "aaa-file.txt" ? "EPERM" : null);
    const refusal = installRefusal(stable);
    expect(refusal).toMatch(/^Refusing to install/);
    expect(refusal).not.toContain("aaa-file.txt");
    expect(refusal).toMatch(/folder .*[\\/]agent-loop-canonical-[^\\/]+ cannot be read/);
  },
);

// Usefulness: verifies #962 review — a temporary root that cannot be canonicalized refuses every package root, since the match cannot rule the root out.
test("a temporary root that cannot be canonicalized refuses every package root", async () => {
  const base = await scratch();
  const stable = join(base, "stable", "pkg");
  await mkdir(stable, { recursive: true });
  const unreadableRoot = join(base, "unreadable");
  await mkdir(unreadableRoot);
  realpathMock.fail = (path) => path === unreadableRoot;
  const roots = { bunx: [unreadableRoot], yarn: [unreadableRoot] };
  expect(isEphemeralPackageRoot(stable, process.platform, roots)).toBe(true);
});

// Usefulness: verifies #1081 review — a package junction inside a bunx or yarn dlx layout of an inherited temporary-root junction keeps the runner-cache message when a folder listing fails, in either spelling of the root, and a stable root under the same failure gets the unreadable message.
test.skipIf(process.platform !== "win32")(
  "a proven runner layout under a linked temporary root keeps the runner-cache message",
  async () => {
    const base = await scratch();
    const stable = join(base, "stablenamedparent", "pkg");
    await mkdir(stable, { recursive: true });
    const saved = process.env.AGENT_LOOP_INHERITED_TMPDIR;
    try {
      for (const layout of [BUNX_LAYOUT, YARN_LAYOUT]) {
        const realRoot = join(base, `realtemproot${layout.length}`);
        const linkRoot = join(base, `linkedtemproot${layout.length}`);
        await mkdir(join(realRoot, ...layout), { recursive: true });
        await symlink(stable, join(realRoot, ...layout, "packagejunctionlink"), LINK_TYPE);
        await symlink(realRoot, linkRoot, LINK_TYPE);
        realpathMock.readdirFail = () => "EPERM";
        const cases = [
          [realRoot, linkRoot],
          [linkRoot, realRoot],
        ];
        for (const [inherited, spelled] of cases) {
          process.env.AGENT_LOOP_INHERITED_TMPDIR = JSON.stringify([inherited]);
          const packageRoot = join(spelled, ...layout, "packagejunctionlink");
          expect(installRefusal(packageRoot), packageRoot).toBe(EPHEMERAL_ROOT_MESSAGE);
        }
        const stableRefusal = installRefusal(stable);
        expect(stableRefusal).toMatch(/^Refusing to install/);
        expect(stableRefusal).not.toBe(EPHEMERAL_ROOT_MESSAGE);
        realpathMock.readdirFail = null;
      }
    } finally {
      if (saved === undefined) delete process.env.AGENT_LOOP_INHERITED_TMPDIR;
      else process.env.AGENT_LOOP_INHERITED_TMPDIR = saved;
    }
  },
);

/** The 8.3 spelling of an existing directory, or null when the volume has no short names. */
function shortSpelling(dir) {
  const out = execFileSync("cmd.exe", ["/d", "/s", "/c", `for %I in ("${dir}") do @echo %~sI`], {
    windowsVerbatimArguments: true,
  })
    .toString()
    .trim();
  return out.toLowerCase() === dir.toLowerCase() ? null : out;
}

// Usefulness: verifies #1068 — an 8.3 spelling of the package root or the temporary root refuses like the canonical spelling, and the same layout under a stable parent stays accepted.
test.skipIf(process.platform !== "win32")(
  "an 8.3 spelling of the package root or the temporary root is refused",
  async () => {
    const base = await scratch();
    const longRoot = join(base, "shortnamedtemproot");
    await mkdir(join(longRoot, ...BUNX_LAYOUT, "pkg"), { recursive: true });
    const shortRoot = shortSpelling(longRoot);
    if (shortRoot === null) return;
    const canonicalPackage = join(longRoot, ...BUNX_LAYOUT, "pkg");
    const shortPackage = join(shortRoot, ...BUNX_LAYOUT, "pkg");
    const canonicalRoots = { bunx: [longRoot], yarn: [longRoot] };
    const shortRoots = { bunx: [shortRoot], yarn: [shortRoot] };
    expect(isEphemeralPackageRoot(canonicalPackage, "win32", canonicalRoots)).toBe(true);
    expect(isEphemeralPackageRoot(shortPackage, "win32", canonicalRoots), "short package").toBe(
      true,
    );
    expect(isEphemeralPackageRoot(canonicalPackage, "win32", shortRoots), "short temp").toBe(true);
    const stable = join(base, "stablenamedparent", "pkg");
    await mkdir(stable, { recursive: true });
    const shortStable = join(shortSpelling(join(base, "stablenamedparent")), "pkg");
    expect(isEphemeralPackageRoot(shortStable, "win32", canonicalRoots)).toBe(false);
  },
);

// Usefulness: verifies #1068 review — a package junction inside a runner layout refuses when it or its temporary root is spelled 8.3, as it does when spelled canonically, even when its target is stable.
test.skipIf(process.platform !== "win32")(
  "an 8.3 spelling of a junction package root inside a temporary runner layout is refused",
  async () => {
    const base = await scratch();
    const tempRoot = join(base, "shortnamedtemproot");
    const stable = join(base, "stablenamedparent", "pkg");
    await mkdir(stable, { recursive: true });
    const roots = { bunx: [tempRoot], yarn: [tempRoot] };
    for (const layout of [BUNX_LAYOUT, YARN_LAYOUT]) {
      await mkdir(join(tempRoot, ...layout), { recursive: true });
      const junction = join(tempRoot, ...layout, "packagejunctionlink");
      await symlink(stable, junction, LINK_TYPE);
      const shortJunction = shortSpelling(junction);
      if (shortJunction === null) return;
      expect(isEphemeralPackageRoot(junction, "win32", roots), junction).toBe(true);
      expect(isEphemeralPackageRoot(shortJunction, "win32", roots), shortJunction).toBe(true);
      const shortRoots = { bunx: [shortSpelling(tempRoot)], yarn: [shortSpelling(tempRoot)] };
      expect(isEphemeralPackageRoot(junction, "win32", shortRoots), "short temp").toBe(true);
    }
    expect(isEphemeralPackageRoot(stable, "win32", roots)).toBe(false);
  },
);

// Usefulness: verifies #1068 review — an 8.3 expansion that fails on the directory listing or on a sibling stat refuses the install, as a realpath failure does, so a short-spelled junction in a runner layout is never accepted for lack of an expansion.
test.skipIf(process.platform !== "win32")(
  "a failed 8.3 expansion of a junction package root inside a runner layout is refused",
  async () => {
    const base = await scratch();
    const tempRoot = join(base, "shortnamedtemproot");
    const stable = join(base, "stablenamedparent", "pkg");
    await mkdir(stable, { recursive: true });
    const roots = { bunx: [tempRoot], yarn: [tempRoot] };
    const failures = {
      readdirFail: () => "EACCES",
      lstatFail: (path) => (basename(path).includes("~") ? null : "ENOENT"),
    };
    for (const layout of [BUNX_LAYOUT, YARN_LAYOUT]) {
      await mkdir(join(tempRoot, ...layout), { recursive: true });
      const junction = join(tempRoot, ...layout, "packagejunctionlink");
      await symlink(stable, junction, LINK_TYPE);
      const shortJunction = shortSpelling(junction);
      if (shortJunction === null) return;
      expect(isEphemeralPackageRoot(shortJunction, "win32", roots), "no failure").toBe(true);
      for (const [name, predicate] of Object.entries(failures)) {
        realpathMock[name] = predicate;
        expect(isEphemeralPackageRoot(shortJunction, "win32", roots), name).toBe(true);
        realpathMock[name] = null;
      }
    }
  },
);

// Usefulness: verifies #1068 review — a short segment that vanishes between canonical resolution and expansion refuses the install instead of keeping its name, while a stable path with a missing suffix stays accepted.
test.skipIf(process.platform !== "win32")(
  "a short segment that vanishes during expansion is refused and a missing stable suffix is accepted",
  async () => {
    const base = await scratch();
    const tempRoot = join(base, "shortnamedtemproot");
    const stable = join(base, "stablenamedparent", "pkg");
    await mkdir(stable, { recursive: true });
    const roots = { bunx: [tempRoot], yarn: [tempRoot] };
    for (const layout of [BUNX_LAYOUT, YARN_LAYOUT]) {
      await mkdir(join(tempRoot, ...layout), { recursive: true });
      const junction = join(tempRoot, ...layout, "packagejunctionlink");
      await symlink(stable, junction, LINK_TYPE);
      const shortJunction = shortSpelling(junction);
      if (shortJunction === null) return;
      realpathMock.lstatFail = (path) => (basename(path).includes("~") ? "ENOENT" : null);
      expect(isEphemeralPackageRoot(shortJunction, "win32", roots), shortJunction).toBe(true);
      realpathMock.lstatFail = null;
    }
    const missing = join(base, "stablenamedparent", "missing", "pkg");
    expect(isEphemeralPackageRoot(missing, "win32", roots)).toBe(false);
  },
);

/**
 * Creates `alias` in `parent` as a second name of the file `target`, with the same file id, so a
 * listing that holds only `target` models a listing that holds only the long name of a short
 * segment. Returns the alias path.
 */
async function aliasPath(parent, target, alias) {
  const path = join(parent, alias);
  await link(target, path);
  return path;
}

// Usefulness: verifies #2492 — a listed sibling that vanishes between the listing and its stat is skipped, so a later entry with the segment's file id still resolves it and a stable package root beside a temporary root is accepted; without the skip the vanished sibling reads as a missing segment and refuses it.
test.skipIf(process.platform !== "win32")(
  "a sibling that vanishes during an 8.3 expansion does not refuse a stable package root",
  async () => {
    const base = await scratch();
    const tempRoot = join(base, "temproot");
    await mkdir(tempRoot);
    const target = join(tempRoot, "realfile");
    await writeFile(target, "");
    const packageRoot = await aliasPath(tempRoot, target, "salias");
    // The listing holds the other name of the file, as a listing holds the long name of a short
    // segment, so the name match fails and the file-id scan runs.
    realpathMock.readdirList = (path) =>
      basename(path) === basename(tempRoot) ? ["aaa-vanished", "realfile"] : null;
    realpathMock.lstatFail = (path) => (basename(path) === "aaa-vanished" ? "ENOENT" : null);
    const roots = { bunx: [tempRoot], yarn: [tempRoot] };
    expect(isEphemeralPackageRoot(packageRoot, "win32", roots), packageRoot).toBe(false);
  },
);

// Usefulness: verifies #2492 decision — a sibling whose stat fails with an error other than a missing path is skipped too, so it cannot decide the result when a later entry matches; before the change EPERM failed the whole check closed.
test.skipIf(process.platform !== "win32")(
  "an unreadable sibling before a matching entry does not refuse a stable package root",
  async () => {
    const base = await scratch();
    const tempRoot = join(base, "temproot");
    await mkdir(tempRoot);
    const target = join(tempRoot, "realfile");
    await writeFile(target, "");
    const packageRoot = await aliasPath(tempRoot, target, "salias");
    realpathMock.readdirList = (path) =>
      basename(path) === basename(tempRoot) ? ["aaa-unreadable", "realfile"] : null;
    realpathMock.lstatFail = (path) => (basename(path) === "aaa-unreadable" ? "EPERM" : null);
    const roots = { bunx: [tempRoot], yarn: [tempRoot] };
    expect(isEphemeralPackageRoot(packageRoot, "win32", roots), packageRoot).toBe(false);
  },
);

// Usefulness: verifies #2492 decision — when no entry matches, an existing segment is still an unresolved failure, so an unreadable sibling that could be the match refuses the install instead of reading as a missing segment that a stable path accepts.
test.skipIf(process.platform !== "win32")(
  "no matching entry with an unreadable sibling still refuses",
  async () => {
    const base = await scratch();
    const tempRoot = join(base, "temproot");
    const stableParent = join(base, "stableparent");
    await mkdir(tempRoot);
    await mkdir(stableParent);
    const target = join(stableParent, "realfile");
    await writeFile(target, "");
    const packageRoot = await aliasPath(stableParent, target, "salias");
    realpathMock.readdirList = (path) =>
      basename(path) === basename(stableParent) ? ["aaa-unreadable"] : null;
    // The first read of the segment succeeds, then the second read, after no entry matched,
    // fails with another error code.
    let segmentReads = 0;
    realpathMock.lstatFail = (path) => {
      if (basename(path) === "aaa-unreadable") return "EPERM";
      if (basename(path) === "salias" && ++segmentReads > 1) return "EPERM";
      return null;
    };
    const roots = { bunx: [tempRoot], yarn: [tempRoot] };
    expect(isEphemeralPackageRoot(packageRoot, "win32", roots), packageRoot).toBe(true);
    segmentReads = 0;
    const refusal = installRefusal(packageRoot);
    expect(refusal).toMatch(/^Refusing to install/);
    expect(refusal).toMatch(/folder .*stableparent cannot be read/);
    expect(refusal).not.toMatch(/folder .*salias cannot be read/);
  },
);

// Usefulness: verifies #2492 decision — a segment that disappears during the scan stays a missing segment, so a temporary root spelling that vanishes while its sibling is read is kept instead of turning into an unreadable-parent refusal that fails a stable package root closed.
test.skipIf(process.platform !== "win32")(
  "a segment that disappears during the scan stays a missing segment",
  async () => {
    const base = await scratch();
    const stable = join(base, "stableparent", "pkg");
    await mkdir(stable, { recursive: true });
    const container = join(base, "tempcontainer");
    await mkdir(container);
    const target = join(container, "realfile");
    await writeFile(target, "");
    const tempRoot = await aliasPath(container, target, "salias");
    realpathMock.readdirList = (path) =>
      basename(path) === basename(container) ? ["aaa-unreadable"] : null;
    realpathMock.lstatFail = (path) => (basename(path) === "aaa-unreadable" ? "EPERM" : null);
    realpathMock.beforeLstat = (path) =>
      basename(path) === "aaa-unreadable" && (rmSync(tempRoot), true);
    const roots = { bunx: [tempRoot], yarn: [tempRoot] };
    expect(isEphemeralPackageRoot(stable, "win32", roots), stable).toBe(false);
  },
);

// Usefulness: verifies #1068 review — a short segment whose stat succeeds but whose directory listing holds no entry with its file id refuses the install, while a literal name that the listing holds stays accepted.
test.skipIf(process.platform !== "win32")(
  "a short segment with no matching listing entry is refused and a listed literal name is accepted",
  async () => {
    const base = await scratch();
    const tempRoot = join(base, "shortnamedtemproot");
    const stable = join(base, "stablenamedparent", "pkg");
    await mkdir(stable, { recursive: true });
    const roots = { bunx: [tempRoot], yarn: [tempRoot] };
    for (const layout of [BUNX_LAYOUT, YARN_LAYOUT]) {
      await mkdir(join(tempRoot, ...layout), { recursive: true });
      const junction = join(tempRoot, ...layout, "packagejunctionlink");
      await symlink(stable, junction, LINK_TYPE);
      const shortJunction = shortSpelling(junction);
      if (shortJunction === null) return;
      realpathMock.readdirList = () => [];
      expect(isEphemeralPackageRoot(shortJunction, "win32", roots), shortJunction).toBe(true);
      realpathMock.readdirList = null;
    }
    const literal = join(base, "stablenamedparent", "literal~1dir", "pkg");
    await mkdir(literal, { recursive: true });
    expect(isEphemeralPackageRoot(literal, "win32", roots)).toBe(false);
  },
);

/** True when a hand-set 8.3 name was applied, which needs the privilege that `fsutil` requires. */
function setShortName(path, name) {
  try {
    execFileSync("fsutil", ["file", "setshortname", path, name], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

// Usefulness: verifies #1068 review — a hand-set 8.3 name without a tilde and digit refuses like the canonical spelling does, for the temporary root and for a junction package root in a bunx and a yarn dlx layout.
test.skipIf(process.platform !== "win32")(
  "a hand-set 8.3 name without a tilde refuses a junction package root inside a runner layout",
  async () => {
    const base = await scratch();
    const tempRoot = join(base, "handsettemproot");
    const stable = join(base, "stablenamedparent", "pkg");
    await mkdir(stable, { recursive: true });
    await mkdir(tempRoot);
    if (!setShortName(tempRoot, "TEMPROOT")) return;
    const aliasRoot = join(base, "TEMPROOT");
    const roots = { bunx: [tempRoot], yarn: [tempRoot] };
    for (const layout of [BUNX_LAYOUT, YARN_LAYOUT]) {
      await mkdir(join(tempRoot, ...layout), { recursive: true });
      const junction = join(tempRoot, ...layout, "packagejunctionlink");
      await symlink(stable, junction, LINK_TYPE);
      expect(setShortName(junction, "PKGLINK"), "junction short name").toBe(true);
      expect(isEphemeralPackageRoot(junction, "win32", roots), junction).toBe(true);
      const aliasJunction = join(tempRoot, ...layout, "PKGLINK");
      expect(isEphemeralPackageRoot(aliasJunction, "win32", roots), aliasJunction).toBe(true);
      const viaRoot = join(aliasRoot, ...layout, "packagejunctionlink");
      expect(isEphemeralPackageRoot(viaRoot, "win32", roots), viaRoot).toBe(true);
      const aliasRoots = { bunx: [aliasRoot], yarn: [aliasRoot] };
      expect(isEphemeralPackageRoot(junction, "win32", aliasRoots), "alias temp root").toBe(true);
    }
    expect(isEphemeralPackageRoot(stable, "win32", roots)).toBe(false);
  },
);

// Usefulness: verifies #1068 review — an existing stable package root given as a relative path stays accepted, since the check must resolve it against the working directory like any other path.
test("a relative stable package root is accepted", async () => {
  const base = await scratch();
  const tempRoot = join(base, "shortnamedtemproot");
  const stable = join(base, "stablenamedparent", "pkg");
  await mkdir(stable, { recursive: true });
  const roots = { bunx: [tempRoot], yarn: [tempRoot] };
  const relativeStable = relative(process.cwd(), stable);
  expect(isEphemeralPackageRoot(relativeStable, process.platform, roots), relativeStable).toBe(
    false,
  );
});

// Usefulness: verifies #1068 review — a short name of the temporary root that is already gone when the path is canonicalized still refuses a runner layout under it, so a rename before the check cannot turn a refusal into an accept.
test.skipIf(process.platform !== "win32")(
  "a short temporary root name renamed away before canonicalization is refused",
  async () => {
    const base = await scratch();
    const stable = join(base, "stablenamedparent", "pkg");
    await mkdir(stable, { recursive: true });
    for (const layout of [BUNX_LAYOUT, YARN_LAYOUT]) {
      const tempRoot = join(base, `shortnamedtemproot${layout.length}`);
      await mkdir(join(tempRoot, ...layout), { recursive: true });
      const junction = join(tempRoot, ...layout, "packagejunctionlink");
      await symlink(stable, junction, LINK_TYPE);
      const shortRoot = shortSpelling(tempRoot);
      if (shortRoot === null) return;
      await rename(tempRoot, join(base, `renamedtemprootaway${layout.length}`));
      const viaAlias = join(shortRoot, ...layout, "packagejunctionlink");
      const roots = { bunx: [tempRoot], yarn: [tempRoot] };
      expect(isEphemeralPackageRoot(viaAlias, "win32", roots), viaAlias).toBe(true);
    }
  },
);

// Usefulness: verifies #1068 review — a package junction reached through a junction spelling of the temporary parent folder refuses inside a runner layout, as it does through the canonical spelling, even when the package target is stable.
test("a junction spelling of the temporary parent refuses a junction package root", async () => {
  const base = await scratch();
  const tempRoot = join(base, "realtemproot");
  const linkedTemp = join(base, "linkedtemproot");
  const stable = join(base, "stablenamedparent", "pkg");
  await mkdir(stable, { recursive: true });
  await mkdir(tempRoot);
  await symlink(tempRoot, linkedTemp, LINK_TYPE);
  const roots = { bunx: [tempRoot], yarn: [tempRoot] };
  for (const layout of [BUNX_LAYOUT, YARN_LAYOUT]) {
    await mkdir(join(tempRoot, ...layout), { recursive: true });
    await symlink(stable, join(tempRoot, ...layout, "pkg"), LINK_TYPE);
    const viaLink = join(linkedTemp, ...layout, "pkg");
    expect(isEphemeralPackageRoot(join(tempRoot, ...layout, "pkg"), process.platform, roots)).toBe(
      true,
    );
    expect(isEphemeralPackageRoot(viaLink, process.platform, roots), viaLink).toBe(true);
  }
  expect(
    isEphemeralPackageRoot(
      join(linkedTemp, "..", "stablenamedparent", "pkg"),
      process.platform,
      roots,
    ),
  ).toBe(false);
});

// Usefulness: verifies #1074 — a layout directory that vanishes while the check runs refuses a package root spelled through a link to that layout, since the dangling link leaves no spelling that names a temporary root.
test.skipIf(process.platform !== "win32")(
  "a layout directory that vanishes during the check refuses a link spelling of it",
  async () => {
    const base = await scratch();
    const stable = join(base, "stablenamedparent", "pkg");
    await mkdir(stable, { recursive: true });
    for (const layout of [BUNX_LAYOUT, YARN_LAYOUT]) {
      const tempRoot = join(base, `temproot${layout.length}`);
      const roots = { bunx: [tempRoot], yarn: [tempRoot] };
      const layoutDir = join(tempRoot, layout[0]);
      await mkdir(join(tempRoot, ...layout), { recursive: true });
      await symlink(stable, join(tempRoot, ...layout, "packagejunctionlink"), LINK_TYPE);
      const layoutLink = join(base, `linkedlayout${layout.length}`);
      await symlink(layoutDir, layoutLink, LINK_TYPE);
      const viaLink = join(layoutLink, ...layout.slice(1), "packagejunctionlink");
      expect(isEphemeralPackageRoot(viaLink, "win32", roots), `${viaLink} before`).toBe(true);
      realpathMock.beforeLstat = (path) =>
        path.startsWith(layoutLink) && (rmSync(layoutDir, { recursive: true, force: true }), true);
      expect(isEphemeralPackageRoot(viaLink, "win32", roots), `${viaLink} during`).toBe(true);
      expect(isEphemeralPackageRoot(viaLink, "win32", roots), `${viaLink} after`).toBe(true);
    }
    expect(isEphemeralPackageRoot(stable, "win32", { bunx: [base], yarn: [base] })).toBe(false);
  },
);

// Usefulness: verifies #2513 review — a package link repointed during the first optional-root lookup is refused.
test("a package link repointed during the first optional-root lookup is refused", async () => {
  for (const key of ["bunTemp", "bunWindowsTemps"]) {
    const base = await scratch();
    const tempRoot = join(base, "temproot");
    const optionalRoot = join(base, "optional-root");
    await mkdir(join(tempRoot, ...BUNX_LAYOUT, "pkg"), { recursive: true });
    const stable = join(base, "stable", "pkg");
    await mkdir(stable, { recursive: true });
    await mkdir(optionalRoot, { recursive: true });
    const packageLink = join(base, "package-link");
    await symlink(join(tempRoot, ...BUNX_LAYOUT, "pkg"), packageLink, LINK_TYPE);
    const stableLink = join(base, "stable-link");
    await symlink(stable, stableLink, LINK_TYPE);
    const roots = { bunx: [tempRoot], yarn: [tempRoot] };
    roots[key] = key === "bunWindowsTemps" ? [optionalRoot] : optionalRoot;
    expect(isEphemeralPackageRoot(packageLink, process.platform, roots), `${key} before`).toBe(
      true,
    );

    let repointed = false;
    realpathMock.fail = (path) => {
      if (!repointed && path.startsWith(optionalRoot)) {
        rmSync(packageLink);
        renameSync(stableLink, packageLink);
        repointed = true;
      }
      return false;
    };
    expect(isEphemeralPackageRoot(packageLink, process.platform, roots), `${key} during`).toBe(
      true,
    );
    realpathMock.fail = null;
  }
});

// Usefulness: verifies #2513 review — a package alias removed during the first optional-root lookup is refused.
test("a package alias removed during the first optional-root lookup is refused", async () => {
  const base = await scratch();
  const tempRoot = join(base, "temproot");
  const bunTemp = join(base, "bun-temp-root");
  await mkdir(join(tempRoot, ...BUNX_LAYOUT, "pkg"), { recursive: true });
  await mkdir(bunTemp, { recursive: true });
  const layoutLink = join(base, "linkedlayout");
  await symlink(join(tempRoot, BUNX_LAYOUT[0]), layoutLink, LINK_TYPE);
  const viaLink = join(layoutLink, ...BUNX_LAYOUT.slice(1), "pkg");
  await mkdir(viaLink, { recursive: true });
  const roots = { bunx: [tempRoot], yarn: [tempRoot], bunTemp };
  expect(isEphemeralPackageRoot(viaLink, process.platform, roots), "before").toBe(true);

  let removed = false;
  realpathMock.fail = (path) => {
    if (!removed && path.startsWith(bunTemp)) {
      renameSync(layoutLink, join(base, "renamedlayout"));
      removed = true;
    }
    return false;
  };
  expect(isEphemeralPackageRoot(viaLink, process.platform, roots), "during").toBe(true);
  realpathMock.fail = null;
});

// Usefulness: verifies #1077 — a link spelling of a runner layout that is renamed away as the first canonicalization starts still refuses, because an earlier look saw the link, while a missing stable path stays accepted.
test("a link spelling that vanishes before the first canonicalization is refused", async () => {
  const base = await scratch();
  const stable = join(base, "stablenamedparent", "pkg");
  await mkdir(stable, { recursive: true });
  for (const layout of [BUNX_LAYOUT, YARN_LAYOUT]) {
    const tempRoot = join(base, `temproot${layout.length}`);
    const roots = { bunx: [tempRoot], yarn: [tempRoot] };
    await mkdir(join(tempRoot, ...layout), { recursive: true });
    const layoutLink = join(base, `linkedlayout${layout.length}`);
    await symlink(join(tempRoot, layout[0]), layoutLink, LINK_TYPE);
    const viaLink = join(layoutLink, ...layout.slice(1), "pkg");
    await mkdir(viaLink, { recursive: true });
    expect(isEphemeralPackageRoot(viaLink, process.platform, roots), `${viaLink} before`).toBe(
      true,
    );
    let renamed = false;
    realpathMock.fail = () => {
      if (!renamed) renameSync(layoutLink, join(base, `renamedlayout${layout.length}`));
      renamed = true;
      return false;
    };
    expect(isEphemeralPackageRoot(viaLink, process.platform, roots), `${viaLink} during`).toBe(
      true,
    );
    realpathMock.fail = null;
  }
  const missing = join(base, "stablenamedparent", "missing", "pkg");
  const otherRoot = join(base, "temproot");
  const roots = { bunx: [otherRoot], yarn: [otherRoot] };
  expect(isEphemeralPackageRoot(missing, process.platform, roots), "missing stable").toBe(false);
});

// Usefulness: verifies #1074 — a link spelling of the temporary root that is renamed away while the check runs still refuses a runner layout under it, so a rename cannot turn an existing alias into a missing segment that passes.
test.skipIf(process.platform !== "win32")(
  "a link spelling of the temporary root renamed away is refused",
  async () => {
    const base = await scratch();
    const stable = join(base, "stablenamedparent", "pkg");
    await mkdir(stable, { recursive: true });
    for (const layout of [BUNX_LAYOUT, YARN_LAYOUT]) {
      const tempRoot = join(base, `temproot${layout.length}`);
      const roots = { bunx: [tempRoot], yarn: [tempRoot] };
      await mkdir(join(tempRoot, ...layout), { recursive: true });
      await symlink(stable, join(tempRoot, ...layout, "packagejunctionlink"), LINK_TYPE);
      const rootLink = join(base, `linkedtemproot${layout.length}`);
      await symlink(tempRoot, rootLink, LINK_TYPE);
      const viaLink = join(rootLink, ...layout, "packagejunctionlink");
      expect(isEphemeralPackageRoot(viaLink, "win32", roots), `${viaLink} before`).toBe(true);
      // The rename lands while the temporary root is read, before the package root is resolved.
      realpathMock.beforeLstat = (path) =>
        path === tempRoot &&
        (renameSync(rootLink, join(base, `renamedaway${layout.length}`)), true);
      expect(isEphemeralPackageRoot(viaLink, "win32", roots), `${viaLink} during`).toBe(true);
    }
  },
);

const RUNNER_BUNX_LAYOUT = ["bunx-501-@andromarces", "agent-loops@0.5.0", "node_modules", "pkg"];
const RUNNER_BUNX_UNSCOPED_LAYOUT = ["bunx-501-ccstatusline@latest", "node_modules", "pkg"];
const BUNX_CACHE_LAYOUTS = [
  [".bunx-501", "@", "andromarces-agent-loops-0.5.0.tgz", "node_modules", "agent-loop"],
  [".bunx-501", "@andromarces", "agent-loops@0.5.0", "node_modules", "@andromarces", "agent-loops"],
];
const BUNX_TARBALL_LAYOUT = ["bunx-501-pkg@tarball@0123456789abcdef", "node_modules", "pkg"];
const RUNNER_YARN_LAYOUT = [
  "xfs-8de51b90",
  "dlx-31536",
  ".yarn",
  "cache",
  "x.zip",
  "node_modules",
  "pkg",
];

// Usefulness: verifies #207 — a complete bunx or yarn dlx layout is refused directly under each resolved temporary root.
test("a bunx or yarn dlx layout directly under a temporary root is refused", () => {
  const tempRoots = new Set([tmpdir(), realpathSync(tmpdir())]);
  for (const root of tempRoots) {
    for (const layout of [RUNNER_BUNX_LAYOUT, RUNNER_BUNX_UNSCOPED_LAYOUT, RUNNER_YARN_LAYOUT]) {
      expect(isEphemeralPackageRoot(join(root, ...layout)), join(root, ...layout)).toBe(true);
    }
  }
  const bunxRoots = ["/tmp", "/private/tmp"].filter((root) => existsSync(root));
  for (const root of bunxRoots) {
    for (const layout of [RUNNER_BUNX_LAYOUT, RUNNER_BUNX_UNSCOPED_LAYOUT]) {
      expect(isEphemeralPackageRoot(join(root, ...layout)), join(root, ...layout)).toBe(true);
    }
  }
});

// Usefulness: verifies #962 — a package root reached through a link into a temporary root is refused like its canonical spelling, so a symlinked `/var` against `/private/var` cannot hide a layout.
test("a runner layout reached through a link to a temporary root is refused", async () => {
  const base = realpathSync(await trackedTempDir("agent-loop-alias-", paths));
  const realTemp = join(base, "real");
  const linkTemp = join(base, "link");
  await mkdir(realTemp);
  await symlink(realTemp, linkTemp, process.platform === "win32" ? "junction" : "dir");
  const temp = { bunx: [realTemp], yarn: [realTemp] };
  for (const layout of [RUNNER_BUNX_LAYOUT, RUNNER_BUNX_UNSCOPED_LAYOUT, RUNNER_YARN_LAYOUT]) {
    await mkdir(join(realTemp, ...layout), { recursive: true });
    const viaLink = join(linkTemp, ...layout);
    expect(isEphemeralPackageRoot(join(realTemp, ...layout), process.platform, temp)).toBe(true);
    expect(isEphemeralPackageRoot(viaLink, process.platform, temp), viaLink).toBe(true);
  }
});

// Usefulness: verifies #962 — a `..` segment in the package root is resolved before the match, so it neither hides a temporary layout nor makes a stable layout look temporary.
test("a package root with a .. segment is compared by its canonical path", () => {
  const temp = { bunx: [tmpdir()], yarn: [tmpdir()] };
  const raw = (...segments) => segments.join(sep);
  for (const layout of [RUNNER_BUNX_LAYOUT, RUNNER_BUNX_UNSCOPED_LAYOUT, RUNNER_YARN_LAYOUT]) {
    const hidden = raw(tmpdir(), "elsewhere", "..", ...layout);
    expect(isEphemeralPackageRoot(hidden, process.platform, temp), hidden).toBe(true);
  }
  const climbed = raw(tmpdir(), ...RUNNER_BUNX_LAYOUT.slice(0, 3), "..", "..", "stable", "pkg");
  expect(isEphemeralPackageRoot(climbed, process.platform, temp), climbed).toBe(false);
});

// Usefulness: verifies #207 does not over-match — a complete bunx or yarn dlx layout under a stable parent is still accepted.
test("a bunx or yarn dlx layout under a stable parent is not refused", () => {
  const stableParents = [join("home", "user", "projects"), join("home", "user", "tmp")];
  for (const parent of stableParents) {
    for (const layout of [RUNNER_BUNX_LAYOUT, RUNNER_BUNX_UNSCOPED_LAYOUT, RUNNER_YARN_LAYOUT]) {
      expect(isEphemeralPackageRoot(join(parent, ...layout)), join(parent, ...layout)).toBe(false);
    }
  }
  const split = { bunx: ["/var/T", "/tmp"], yarn: ["/var/T"] };
  expect(isEphemeralPackageRoot(join("/tmp", ...RUNNER_BUNX_LAYOUT), "linux", split)).toBe(true);
  expect(isEphemeralPackageRoot(join("/tmp", ...RUNNER_YARN_LAYOUT), "linux", split)).toBe(false);
  const lookalikes = [
    join(tmpdir(), "bunx-501-tools", "node_modules", "pkg"),
    join(tmpdir(), "bunx-demo", "node_modules", "pkg"),
    join(tmpdir(), "dlx-31536", "node_modules", "pkg"),
    join(tmpdir(), "xfs-8de51b90", "project", "dlx-31536", "node_modules", "pkg"),
  ];
  for (const packageRoot of lookalikes) {
    expect(isEphemeralPackageRoot(packageRoot), packageRoot).toBe(false);
  }
});

// Usefulness: verifies #2478 — a bunx package root inside a `.bunx-<uid>` cache is refused under any parent, for the default Linux cache, a cache that BUN_INSTALL_CACHE_DIR moves, and both observed folder layouts; a non-numeric look-alike or a folder with no node_modules below stays accepted.
test("a bunx .bunx-<uid> cache is refused under any parent", () => {
  const roots = { bunx: [], yarn: [] };
  for (const cache of [
    join("home", "user", ".bun", "install", "cache"),
    join("mnt", "moved-bun-cache"),
  ]) {
    for (const layout of BUNX_CACHE_LAYOUTS) {
      const packageRoot = join(cache, ...layout);
      expect(isEphemeralPackageRoot(packageRoot, "linux", roots), packageRoot).toBe(true);
    }
  }
  for (const packageRoot of [
    join("home", "user", ".bun", "install", "cache", ".bunx-501", "pkg"),
    join("home", "user", ".bun", "install", "cache", ".bunx-tools", "node_modules", "pkg"),
  ]) {
    expect(isEphemeralPackageRoot(packageRoot, "linux", roots), packageRoot).toBe(false);
  }
});

// Usefulness: verifies #2478 — the tarball form of a bunx folder is refused under every bunx root, and not under a stable parent, since the second @ must not hide the layout.
test("a tarball bunx folder is refused under every bunx root", () => {
  const roots = ["/tmp", "/var/tmp", join("home", "user", ".cache")];
  const temp = { bunx: roots, yarn: [] };
  for (const root of roots) {
    const packageRoot = join(root, ...BUNX_TARBALL_LAYOUT);
    expect(isEphemeralPackageRoot(packageRoot, "linux", temp), packageRoot).toBe(true);
  }
  const stable = join("home", "user", "projects", ...BUNX_TARBALL_LAYOUT);
  expect(isEphemeralPackageRoot(stable, "linux", temp), stable).toBe(false);
});

// Usefulness: verifies #2478 — on Windows %LOCALAPPDATA%\bun-temp is a bunx root only when the value is absolute, whether or not the folder exists, and it is not a yarn dlx root; a scoped bunx layout there is refused with case folded, while an unset, empty, or relative value adds no root.
test.skipIf(process.platform !== "win32")(
  "a Windows bunx layout under LOCALAPPDATA bun-temp is refused",
  async () => {
    const base = await scratch();
    const stable = join(base, "stable", "pkg");
    await mkdir(stable, { recursive: true });
    const saved = process.env.LOCALAPPDATA;
    const setLocalAppData = (value) => {
      if (value === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = value;
    };
    try {
      // bun-temp does not exist yet: its optional root adds no match, so a stable root stays accepted.
      for (const value of [base, "", "relative", undefined]) {
        setLocalAppData(value);
        expect(installRefusal(stable), String(value)).toBe(null);
      }
      const bunTemp = join(base, "bun-temp");
      const layout = ["bunx-501-@andromarces", "agent-loops@latest", "node_modules", "pkg"];
      await mkdir(join(bunTemp, ...layout), { recursive: true });
      // An unset, empty, or relative value adds no root: the layout sits under a stable parent.
      for (const value of [undefined, "", "relative"]) {
        setLocalAppData(value);
        expect(isEphemeralPackageRoot(join(bunTemp, ...layout)), String(value)).toBe(false);
      }
      setLocalAppData(base);
      expect(installRefusal(join(bunTemp, ...layout))).toBe(EPHEMERAL_ROOT_MESSAGE);
      const upper = join(base, "BUN-TEMP", ...layout.map((segment) => segment.toUpperCase()));
      expect(isEphemeralPackageRoot(upper), upper).toBe(true);
      const junction = join(base, "junction-to-bunx");
      await symlink(join(bunTemp, ...layout), junction, LINK_TYPE);
      expect(isEphemeralPackageRoot(junction), junction).toBe(true);
      const shortLayout = shortSpelling(join(bunTemp, ...layout));
      if (shortLayout !== null) {
        expect(isEphemeralPackageRoot(shortLayout), shortLayout).toBe(true);
      }
      const yarnLayout = join(bunTemp, ...YARN_LAYOUT, "pkg");
      await mkdir(yarnLayout, { recursive: true });
      expect(installRefusal(yarnLayout), yarnLayout).toBe(null);
    } finally {
      if (saved === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = saved;
    }
  },
);

// Usefulness: verifies #2478 review — an unlistable parent of bun-temp does not refuse an unrelated stable package root, since bun-temp only adds matches and its unreadable folder never names another refusal.
test.skipIf(process.platform !== "win32")(
  "an unlistable parent of bun-temp does not refuse a stable package root",
  async () => {
    const base = await scratch();
    const stable = join(base, "stable", "pkg");
    await mkdir(stable, { recursive: true });
    const denied = join(base, "denied");
    await mkdir(join(denied, "bun-temp"), { recursive: true });
    const saved = process.env.LOCALAPPDATA;
    process.env.LOCALAPPDATA = denied;
    realpathMock.readdirFail = (path) => (path === denied ? "EACCES" : null);
    try {
      expect(installRefusal(stable)).toBe(null);
    } finally {
      realpathMock.readdirFail = null;
      if (saved === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = saved;
    }
  },
);

// Usefulness: verifies #2478 review — a missing short-named directory in a stable path beside bun-temp is accepted, because bun-temp stays out of the root list that the 8.3 guard reads.
test.skipIf(process.platform !== "win32")(
  "a missing short-named directory beside bun-temp is accepted",
  async () => {
    const base = await scratch();
    const otherTemp = await scratch();
    await mkdir(join(base, "bun-temp"), { recursive: true });
    const saved = {
      LOCALAPPDATA: process.env.LOCALAPPDATA,
      TEMP: process.env.TEMP,
      TMP: process.env.TMP,
    };
    process.env.LOCALAPPDATA = base;
    process.env.TEMP = otherTemp;
    process.env.TMP = otherTemp;
    try {
      expect(installRefusal(join(base, "missing", "pkg"))).toBe(null);
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  },
);

// Usefulness: verifies #2478 review — when the listing of bun-temp's parent is denied, the canonical spelling of the junction still matches, so the scoped, unscoped, and tarball layouts are refused through the junction target and not only through the literal bun-temp path.
test.skipIf(process.platform !== "win32")(
  "a denied listing of bun-temp's parent keeps the junction target spelling",
  async () => {
    const base = await scratch();
    const denied = join(base, "denied");
    const cache = join(base, "readable-bun-cache");
    await mkdir(denied, { recursive: true });
    await mkdir(cache, { recursive: true });
    const bunTemp = join(denied, "bun-temp");
    await symlink(cache, bunTemp, LINK_TYPE);
    const layouts = [
      ["bunx-501-@andromarces", "agent-loops@latest", "node_modules", "pkg"],
      ["bunx-501-agent-loops@0.10.0", "node_modules", "pkg"],
      ["bunx-501-agent-loops@tarball@0123456789abcdef", "node_modules", "pkg"],
    ];
    const saved = process.env.LOCALAPPDATA;
    process.env.LOCALAPPDATA = denied;
    realpathMock.readdirFail = (path) => (path === denied ? "EACCES" : null);
    try {
      for (const layout of layouts) {
        await mkdir(join(cache, ...layout), { recursive: true });
        const literal = join(bunTemp, ...layout);
        const target = join(cache, ...layout);
        expect(isEphemeralPackageRoot(literal), literal).toBe(true);
        expect(isEphemeralPackageRoot(target), target).toBe(true);
      }
    } finally {
      realpathMock.readdirFail = null;
      if (saved === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = saved;
    }
  },
);

// Usefulness: verifies #207 and #625 on Windows — every runner layout compares case-insensitively there, and only there.
test("windows folds case for every runner layout", () => {
  const winTemp = "C:\\Users\\Dev\\AppData\\Local\\Temp";
  const temp = { bunx: [winTemp], yarn: [winTemp] };
  const upperTemp = "C:\\USERS\\DEV\\APPDATA\\LOCAL\\TEMP";
  for (const layout of [RUNNER_BUNX_LAYOUT, RUNNER_YARN_LAYOUT]) {
    const upper = [upperTemp, ...layout.map((segment) => segment.toUpperCase())].join("\\");
    expect(isEphemeralPackageRoot(upper, "win32", temp), upper).toBe(true);
    expect(isEphemeralPackageRoot(upper, "linux", temp), upper).toBe(false);
  }
  const stable = ["C:\\Projects-stable-parent", ...RUNNER_BUNX_LAYOUT].join("\\");
  expect(isEphemeralPackageRoot(stable, "win32", temp), stable).toBe(false);
  const npxRoots = [
    ["C:", "cache", "_npx", "09f5e92d3f3f415f", "node_modules", "pkg"],
    ["C:", "cache", "_NPX", "09F5E92D3F3F415F", "node_modules", "pkg"],
    ["C:", "cache", "_Npx", "09f5e92d3f3f415f", "Node_Modules", "pkg"],
  ].map((segments) => segments.join("\\"));
  const dlxRoots = [
    ["C:", "pnpm", "dlx", "0dd49d4f3230c83239c085437bfea068", "node_modules"],
    ["C:", "pnpm", "DLX", "0DD49D4F3230C83239C085437BFEA068", "node_modules"],
    ["C:", "pnpm", "Dlx", "0dd49d4f3230c83239c085437bfea068", "work", "NODE_MODULES"],
  ].map((segments) => segments.join("\\"));
  for (const packageRoot of [...npxRoots, ...dlxRoots]) {
    expect(isEphemeralPackageRoot(packageRoot, "win32", temp), packageRoot).toBe(true);
  }
  const mixedCase = [...npxRoots, ...dlxRoots].filter(
    (root) => root !== npxRoots[0] && root !== dlxRoots[0],
  );
  for (const packageRoot of mixedCase) {
    expect(isEphemeralPackageRoot(packageRoot, "linux", temp), packageRoot).toBe(false);
  }
});

// Usefulness: verifies #625 does not over-match — on Windows a `_NPX` or `DLX` segment outside the cache layout (hash directory, then node_modules) is still accepted.
test("windows accepts a case-different npx or dlx look-alike outside the cache layout", () => {
  const temp = { bunx: [], yarn: [] };
  const lookalikes = [
    ["C:", "work", "DLX", "project", "node_modules", "pkg"],
    ["C:", "work", "_NPX", "tools", "node_modules", "pkg"],
    ["C:", "work", "DLX", "09F5E92D3F3F415F", "src", "pkg"],
    ["C:", "work", "_NPX", "short", "node_modules", "pkg"],
    ["C:", "DLX", "node_modules", "09F5E92D3F3F415F", "pkg"],
  ].map((segments) => segments.join("\\"));
  for (const packageRoot of lookalikes) {
    expect(isEphemeralPackageRoot(packageRoot, "win32", temp), packageRoot).toBe(false);
  }
});

// Usefulness: verifies #2513 — a bunx layout under a Windows Bun temporary root is refused and a stable root is not.
test("a bunx layout under a Windows Bun temporary root is refused", () => {
  const roots = {
    TMPDIR: "C:\\Users\\Dev\\AppData\\Local\\Temp\\bun-tmpdir",
    TMP: "C:\\Users\\Dev\\AppData\\Local\\Temp\\bun-tmp",
    TEMP: "C:\\Users\\Dev\\AppData\\Local\\Temp\\bun-temp",
  };
  for (const [name, root] of Object.entries(roots)) {
    const temp = { bunx: [], yarn: [], bunWindowsTemps: [root] };
    const packageRoot = [root, ...BUNX_LAYOUT, "pkg"].join("\\");
    expect(isEphemeralPackageRoot(packageRoot, "win32", temp), name).toBe(true);
    const stable = ["C:", "Projects", "stable", "pkg"].join("\\");
    expect(isEphemeralPackageRoot(stable, "win32", temp), `${name} stable`).toBe(false);
  }
});

// Usefulness: verifies #2513 — on Windows the environment read treats each absolute TMPDIR, TMP, and TEMP value as a bunx root.
test.skipIf(process.platform !== "win32")(
  "on Windows the environment read treats each absolute TMPDIR, TMP, and TEMP value as a bunx root",
  async () => {
    const base = await scratch();
    const stable = join(base, "stable", "pkg");
    await mkdir(stable, { recursive: true });
    const saved = {
      TMPDIR: process.env.TMPDIR,
      TMP: process.env.TMP,
      TEMP: process.env.TEMP,
      LOCALAPPDATA: process.env.LOCALAPPDATA,
    };
    try {
      for (const name of ["TMPDIR", "TMP", "TEMP"]) {
        const root = join(base, `bun-${name.toLowerCase()}`);
        await mkdir(join(root, ...BUNX_LAYOUT, "pkg"), { recursive: true });
        process.env.TMPDIR = name === "TMPDIR" ? root : base;
        process.env.TMP = name === "TMP" ? root : base;
        process.env.TEMP = name === "TEMP" ? root : base;
        delete process.env.LOCALAPPDATA;
        const packageRoot = join(root, ...BUNX_LAYOUT, "pkg");
        expect(installRefusal(packageRoot), name).toBe(EPHEMERAL_ROOT_MESSAGE);
        expect(installRefusal(stable), `${name} stable`).toBe(null);
      }
      process.env.TMPDIR = "relative";
      delete process.env.TMP;
      process.env.TEMP = join(base, "missing-temp");
      delete process.env.LOCALAPPDATA;
      expect(installRefusal(stable), "relative or missing").toBe(null);
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  },
);
