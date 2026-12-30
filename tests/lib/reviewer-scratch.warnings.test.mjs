import { mkdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rename, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { expect, test, vi } from "vite-plus/test";

// `failWrite(folder)` runs after a partial `.gitignore` write, and then the write fails.
// `beforeRead(path)` runs before each `lstat`, `beforeFail()` before a failed asynchronous one,
// `afterAbsent(path)` after an `lstat` that finds no entry, and `alterStat(path, stat)` changes a
// read result. Each applies to `lstat` and to `lstatSync`.
const hook = vi.hoisted(() => ({
  afterAbsent: null,
  alterStat: null,
  beforeFail: null,
  beforeRead: null,
  failRemove: false,
  failLstat: null,
  failLstatOnce: false,
  failWrite: null,
  id: null,
  root: null,
}));

vi.mock("node:crypto", async (importActual) => {
  const actual = await importActual();
  return {
    ...actual,
    randomBytes: (size) => (hook.id ? Buffer.from(hook.id, "hex") : actual.randomBytes(size)),
  };
});

vi.mock("node:fs", async (importActual) => {
  const actual = await importActual();
  return {
    ...actual,
    lstatSync: (path, options) => {
      hook.beforeRead?.(path);
      if (path === hook.failLstat) throw Object.assign(new Error("denied"), { code: "EACCES" });
      try {
        const stat = actual.lstatSync(path, options);
        hook.alterStat?.(path, stat);
        return stat;
      } catch (err) {
        hook.afterAbsent?.(path);
        throw err;
      }
    },
    rmSync: (path, options) => {
      if (hook.failRemove) throw new Error("the removal was refused");
      return actual.rmSync(path, options);
    },
  };
});

vi.mock("node:fs/promises", async (importActual) => {
  const actual = await importActual();
  return {
    ...actual,
    lstat: async (path, options) => {
      hook.beforeRead?.(path);
      if (path === hook.failLstat) {
        if (hook.failLstatOnce) hook.failLstat = null;
        await hook.beforeFail?.();
        throw Object.assign(new Error("denied"), { code: "EACCES" });
      }
      try {
        const stat = await actual.lstat(path, options);
        hook.alterStat?.(path, stat);
        return stat;
      } catch (err) {
        hook.afterAbsent?.(path);
        throw err;
      }
    },
    rm: (path, options) =>
      hook.failRemove
        ? Promise.reject(new Error("the removal was refused"))
        : actual.rm(path, options),
    writeFile: async (path, data, options) => {
      if (!hook.failWrite || basename(path) !== ".gitignore") {
        return actual.writeFile(path, data, options);
      }
      await actual.writeFile(path, "", options);
      await hook.failWrite(dirname(path));
      throw Object.assign(new Error("no space left"), { code: "ENOSPC" });
    },
  };
});

vi.mock("../../src/lib/snapshot.mjs", async (importActual) => {
  const actual = await importActual();
  return {
    ...actual,
    workTreeRoot: async () => hook.root,
  };
});

const { createReviewerScratch, removeReviewerScratch } =
  await import("../../src/lib/reviewer-scratch.mjs");
const { withRunWarnings } = await import("../../src/lib/run-warnings.mjs");
const { exists, removePath, symlinkOrSkip } = await import("../fs-helpers.mjs");

const ID = "0a0b0c0d";

// Runs `body` in a fresh work tree root, with the folder name of the next creation fixed.
async function setupCase(body) {
  const repo = await mkdtemp(join(tmpdir(), "reviewer-scratch-setup-"));
  const outside = await mkdtemp(join(tmpdir(), "reviewer-scratch-outside-"));
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  Object.assign(hook, { root: repo, id: ID });
  try {
    await body({
      repo,
      outside,
      dir: join(repo, ".agent-loop", "rev", ID),
      output: () => errors.mock.calls.join("\n"),
    });
  } finally {
    Object.assign(hook, {
      afterAbsent: null,
      alterStat: null,
      beforeFail: null,
      beforeRead: null,
      failRemove: false,
      failLstat: null,
      failLstatOnce: false,
      failWrite: null,
      id: null,
      root: null,
    });
    errors.mockRestore();
    await removePath(repo);
    await removePath(outside);
  }
}

// Usefulness: verifies a delete-by-hand scratch warning reaches the run warning list and the log.
test("a delete-by-hand reviewer scratch warning reaches the run warning list", async () => {
  const repo = await mkdtemp(join(tmpdir(), "reviewer-scratch-warning-"));
  hook.root = repo;
  const warnings = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const dir = await createReviewerScratch(repo);
    hook.failRemove = true;
    const collected = [];
    await withRunWarnings(collected, () => removeReviewerScratch(dir));
    expect(collected.some((line) => line.includes("delete it by hand"))).toBe(true);
    expect(warnings.mock.calls.some(([line]) => String(line).includes("delete it by hand"))).toBe(
      true,
    );
  } finally {
    hook.failRemove = false;
    hook.root = null;
    warnings.mockRestore();
    await removePath(repo);
  }
});

// Usefulness: verifies an unexpected parent read error warns and resolves without deleting the scratch folder.
test("an unexpected parent read error warns and deletes nothing", async () => {
  const repo = await mkdtemp(join(tmpdir(), "reviewer-scratch-error-"));
  hook.root = repo;
  const warnings = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const dir = await createReviewerScratch(repo);
    await writeFile(join(dir, "keep.txt"), "keep\n");
    hook.failLstat = join(repo, ".agent-loop");
    await expect(removeReviewerScratch(dir)).resolves.toBeUndefined();
    expect(warnings.mock.calls.flat().join("\n")).toContain("reviewer scratch folder not removed");
    expect(await exists(dir)).toBe(true);
    expect(await readFile(join(dir, "keep.txt"), "utf8")).toBe("keep\n");
  } finally {
    hook.failLstat = null;
    hook.root = null;
    warnings.mockRestore();
    await removePath(repo);
  }
});

// Usefulness: acceptance #2831 — a partial `.gitignore` write leaves no folder, and the warning
// states only that the setup failed.
test("a failed .gitignore write removes the folder and states that the setup failed", async () => {
  await setupCase(async ({ repo, dir, output }) => {
    hook.failWrite = () => {};
    expect(await createReviewerScratch(repo)).toBeNull();
    expect(await readdir(dirname(dir))).toEqual([]);
    expect(output()).toContain("warn: reviewer scratch folder setup failed: no space left");
    expect(output()).not.toContain("turn runs without it");
  });
});

// Usefulness: acceptance #2831 — only a folder that the call created is written or removed.
test("a folder that existed before the call stays with its content", async () => {
  await setupCase(async ({ repo, dir, output }) => {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, ".gitignore"), "mine\n");
    hook.failWrite = () => {};
    expect(await createReviewerScratch(repo)).toBeNull();
    expect(await readFile(join(dir, ".gitignore"), "utf8")).toBe("mine\n");
    expect(output()).toContain("reviewer scratch folder setup failed");
  });
});

for (const parent of [".agent-loop", join(".agent-loop", "rev")]) {
  // Usefulness: acceptance #2831 — the cleanup of a failed setup keeps each parent link check,
  // also when the folder is the created one.
  test(`the cleanup of a failed setup refuses when ${parent} became a link`, async (ctx) => {
    await setupCase(async ({ repo, outside, dir, output }) => {
      const moved = join(outside, "moved");
      hook.failWrite = async () => {
        await rename(join(repo, parent), moved);
        await symlinkOrSkip(ctx, moved, join(repo, parent), "junction");
      };
      expect(await createReviewerScratch(repo)).toBeNull();
      expect(await exists(join(dir, ".gitignore"))).toBe(true);
      expect(output()).toContain("is a link or not a directory");
    });
  });
}

for (const parent of [".agent-loop", join(".agent-loop", "rev")]) {
  // Usefulness: acceptance #2831 — a parent that becomes a link before the folder read deletes
  // nothing.
  test(`the cleanup deletes nothing when ${parent} becomes a link at the folder read`, async (ctx) => {
    await setupCase(async ({ repo, outside, dir, output }) => {
      // A host that cannot create links skips the case before the setup runs.
      await symlinkOrSkip(ctx, outside, join(outside, "can-link"), "junction");
      const moved = join(outside, "moved");
      hook.failWrite = (folder) => {
        writeFileSync(join(folder, "sentinel.txt"), "keep\n");
        hook.beforeRead = (path) => {
          if (path !== dir) return;
          hook.beforeRead = null;
          renameSync(join(repo, parent), moved);
          symlinkSync(moved, join(repo, parent), "junction");
        };
      };
      expect(await createReviewerScratch(repo)).toBeNull();
      expect(await readFile(join(dir, "sentinel.txt"), "utf8")).toBe("keep\n");
      expect(output()).toContain("is a link or not a directory");
    });
  });
}

for (const [entry, warning] of [
  ["the folder", "it cannot be confirmed as the folder created"],
  ["a parent", "cannot be read"],
]) {
  // Usefulness: acceptance #2831 — a failed read in the cleanup deletes nothing, also when the
  // identity of the folder is known.
  test(`a read error of ${entry} in the cleanup deletes nothing`, async () => {
    await setupCase(async ({ repo, dir, output }) => {
      hook.failWrite = () => {
        hook.failLstat = entry === "the folder" ? dir : dirname(dir);
      };
      expect(await createReviewerScratch(repo)).toBeNull();
      expect(await exists(join(dir, ".gitignore"))).toBe(true);
      expect(output()).toContain(warning);
    });
  });
}

for (const found of ["the folder", "no folder"]) {
  // Usefulness: the cleanup of a failed setup removes no parent folder, also an empty one that
  // existed before the call.
  test(`an empty parent folder stays after a cleanup that finds ${found}`, async () => {
    await setupCase(async ({ repo, outside, dir }) => {
      await mkdir(dirname(dir), { recursive: true });
      hook.failWrite = () => (found === "no folder" ? rename(dir, join(outside, "moved")) : null);
      expect(await createReviewerScratch(repo)).toBeNull();
      expect(await readdir(dirname(dir))).toEqual([]);
    });
  });
}

for (const gone of ["folder", "parent"]) {
  // Usefulness: a missing entry leaves nothing to remove, so the cleanup adds no removal warning.
  test(`a missing ${gone} adds no removal warning`, async () => {
    await setupCase(async ({ repo, outside, dir, output }) => {
      const path = gone === "folder" ? dir : dirname(dir);
      hook.failWrite = () => rename(path, join(outside, "moved"));
      expect(await createReviewerScratch(repo)).toBeNull();
      expect(output()).not.toContain("not removed");
    });
  });
}

for (const kind of ["directory", "link"]) {
  // Usefulness: acceptance #2831 — the cleanup deletes no entry that replaced the created folder.
  test(`the cleanup of a failed setup keeps a ${kind} that replaced the folder`, async (ctx) => {
    await setupCase(async ({ repo, outside, output }) => {
      const target = join(outside, "target");
      await mkdir(target);
      await writeFile(join(target, "sentinel.txt"), "keep\n");
      hook.failWrite = async (folder) => {
        await rename(folder, join(outside, "moved"));
        if (kind === "link") return symlink(target, folder, "junction");
        await rename(target, folder);
      };
      // A host that cannot create links skips the case before the setup runs.
      if (kind === "link") await symlinkOrSkip(ctx, target, join(outside, "can-link"), "junction");
      expect(await createReviewerScratch(repo)).toBeNull();
      const kept = join(repo, ".agent-loop", "rev", ID, "sentinel.txt");
      expect(await readFile(kept, "utf8")).toBe("keep\n");
      expect(output()).toContain("it cannot be confirmed as the folder created");
    });
  });
}

for (const reads of ["the first read", "every read"]) {
  // Usefulness: acceptance #2831 — with no known identity the cleanup deletes nothing and warns
  // with the path, also when a later read succeeds.
  test(`an unreadable identity of the folder deletes nothing when ${reads} fails`, async () => {
    await setupCase(async ({ repo, dir, output }) => {
      hook.failLstat = dir;
      hook.failLstatOnce = reads === "the first read";
      await expect(createReviewerScratch(repo)).resolves.toBeNull();
      expect(await exists(dir)).toBe(true);
      expect(output()).toContain(`it cannot be confirmed as the folder created: ${dir}`);
    });
  });
}

for (const identity of ["a known", "an unknown"]) {
  // Usefulness: acceptance #2831 — an absent folder is no positive match, so the cleanup deletes
  // no folder that appears at the path afterward.
  test(`a folder made after the cleanup found none stays, with ${identity} identity`, async () => {
    await setupCase(async ({ outside, dir }) => {
      const leave = () => rename(dir, join(outside, "moved"));
      if (identity === "a known") {
        hook.failWrite = leave;
      } else {
        Object.assign(hook, { failLstat: dir, failLstatOnce: true, beforeFail: leave });
      }
      hook.afterAbsent = (path) => {
        if (path !== dir) return;
        hook.afterAbsent = null;
        mkdirSync(dir);
        writeFileSync(join(dir, "sentinel.txt"), "keep\n");
      };
      expect(await createReviewerScratch(hook.root)).toBeNull();
      expect(await readFile(join(dir, "sentinel.txt"), "utf8")).toBe("keep\n");
    });
  });
}

// Usefulness: acceptance #2831 — inode zero identifies nothing, so two equal reads of it match no
// folder.
test("inode zero on both reads deletes nothing", async () => {
  await setupCase(async ({ repo, dir, output }) => {
    hook.failWrite = () => {};
    hook.alterStat = (path, stat) => {
      if (path === dir) stat.ino = 0n;
    };
    expect(await createReviewerScratch(repo)).toBeNull();
    expect(await exists(dir)).toBe(true);
    expect(output()).toContain(`it cannot be confirmed as the folder created: ${dir}`);
  });
});

// Usefulness: acceptance #2831 — a link can reuse the inode of the removed folder, so the match
// also needs a directory.
test("an entry with the created identity that is not a directory stays", async () => {
  await setupCase(async ({ repo, dir, output }) => {
    hook.failWrite = () => {
      hook.alterStat = (path, stat) => {
        if (path === dir) stat.isDirectory = () => false;
      };
    };
    expect(await createReviewerScratch(repo)).toBeNull();
    expect(await exists(join(dir, ".gitignore"))).toBe(true);
    expect(output()).toContain(`it cannot be confirmed as the folder created: ${dir}`);
  });
});

// Usefulness: acceptance #2831 — a removal that fails after a failed setup warns and does not
// reject, and the setup warning keeps the first error.
test("a failed removal after a failed setup warns and returns null", async () => {
  await setupCase(async ({ repo, dir, output }) => {
    hook.failWrite = () => {};
    hook.failRemove = true;
    const warnings = [];
    await expect(withRunWarnings(warnings, () => createReviewerScratch(repo))).resolves.toBeNull();
    expect(await exists(dir)).toBe(true);
    expect(warnings).toEqual([expect.stringContaining("delete it by hand")]);
    expect(output()).toContain("reviewer scratch folder setup failed: no space left");
  });
});
