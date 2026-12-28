import { chmod, mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execa } from "execa";
import { afterEach, expect, vi } from "vite-plus/test";
import { compareReviewedState } from "../../src/lib/reviewed-files.mjs";
import { snapshot } from "../../src/lib/snapshot.mjs";
import { createBarrierTest } from "../barrier-helpers.mjs";
import { removePath, symlinkOrSkip } from "../fs-helpers.mjs";
import { createTempRepo } from "../git-helpers.mjs";

const test = createBarrierTest();
const dirs = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => removePath(dir)));
});

const session = { kind: "fake", sessionId: "s-1" };

const git = (cwd, ...args) => execa("git", args, { cwd });

// One repository per test. `files` are committed before the first review.
async function repoWith(files = {}) {
  const repo = await createTempRepo();
  dirs.push(repo);
  if (Object.keys(files).length > 0) {
    await write(repo, files);
    await commitAll(repo);
  }
  return repo;
}

const write = (repo, files) =>
  Promise.all(Object.entries(files).map(([path, text]) => writeFile(join(repo, path), text)));

async function commitAll(repo) {
  await git(repo, "add", "-A");
  await git(repo, "commit", "-qm", "change");
}

async function compare(repo, baseline, options = {}) {
  const snap = await snapshot(repo);
  return compareReviewedState({
    cwd: repo,
    snap,
    readBaseline: () => baseline,
    session,
    ...options,
  });
}

// The baseline that a completed review of the current state records.
async function review(repo) {
  const { current } = await compare(repo);
  return { ...session, ...current };
}

const changes = async (repo, baseline) => (await compare(repo, baseline)).changes;
const listed = (changed = [], deleted = []) => ({ changed, deleted });

// Usefulness: requirement #2722 content compare: only a path whose content differs is listed.
test("lists a committed change and not an unchanged file", async () => {
  const repo = await repoWith({ "a.txt": "1", "b.txt": "1" });
  const baseline = await review(repo);
  await write(repo, { "a.txt": "2" });
  await commitAll(repo);

  expect(await changes(repo, baseline)).toEqual(listed(["a.txt"]));
});

// Usefulness: requirement #2722 uncommitted states: the compare reads stored hashes, not Git status.
test("lists an uncommitted edit on an earlier uncommitted state", async () => {
  const repo = await repoWith({ "a.txt": "1", "b.txt": "1" });
  await write(repo, { "a.txt": "2", "new.txt": "n1", "b.txt": "2" });
  const baseline = await review(repo);
  await write(repo, { "a.txt": "3", "new.txt": "n2" });

  expect(await changes(repo, baseline)).toEqual(listed(["a.txt", "new.txt"]));
});

// Usefulness: requirement #2722 staged entry: a commit of content that was staged at the review lists nothing.
test("lists nothing after a commit of content that was staged at the review", async () => {
  const repo = await repoWith({ "a.txt": "1", "gone.txt": "1", "old.txt": "rename me\n" });
  await write(repo, { "a.txt": "2", "new.txt": "n" });
  await git(repo, "rm", "-q", "gone.txt");
  await git(repo, "mv", "old.txt", "moved.txt");
  await git(repo, "add", "a.txt", "new.txt");
  const baseline = await review(repo);
  await git(repo, "commit", "-qm", "reviewed");

  expect(await changes(repo, baseline)).toEqual(listed());
});

// Usefulness: requirement #2722 staged entry: a stage, an unstage, and a commit of unstaged content are each listed.
test("lists a stage, an unstage, and a commit of content that was not staged at the review", async () => {
  const repo = await repoWith({ "a.txt": "1", "gone.txt": "1" });
  await write(repo, { "a.txt": "2", "new.txt": "n" });
  await rm(join(repo, "gone.txt"));
  const unstaged = await review(repo);
  const all = listed(["a.txt", "new.txt"], ["gone.txt"]);
  await git(repo, "add", "-A");
  expect(await changes(repo, unstaged)).toEqual(all);
  const staged = await review(repo);
  await git(repo, "reset", "-q");
  expect(await changes(repo, staged)).toEqual(all);
  await commitAll(repo);

  expect(await changes(repo, unstaged)).toEqual(all);
});

// Usefulness: requirement #2722 decision 1: a revert is listed, and a return to the reviewed content is not.
test("lists a revert to the head and not a return to the reviewed content", async () => {
  const repo = await repoWith({ "a.txt": "1", "b.txt": "1" });
  await write(repo, { "a.txt": "2", "b.txt": "2", "new.txt": "n" });
  const baseline = await review(repo);

  await write(repo, { "a.txt": "1", "b.txt": "3" });
  await rm(join(repo, "new.txt"));
  await write(repo, { "b.txt": "2" });

  expect(await changes(repo, baseline)).toEqual(listed(["a.txt"], ["new.txt"]));
});

// Usefulness: requirement #2722 deletions and renames: each is named, both rename paths included.
test("names a deletion and both paths of a rename", async () => {
  const repo = await repoWith({ "a.txt": "a\n", "b.txt": "b\n", "c.txt": "c\n", "d.txt": "d\n" });
  const baseline = await review(repo);
  await git(repo, "mv", "a.txt", "a2.txt");
  await rm(join(repo, "b.txt"));
  await git(repo, "mv", "c.txt", "c2.txt");
  await git(repo, "rm", "-q", "d.txt");
  expect(await changes(repo, baseline)).toEqual(
    listed(["a2.txt", "c2.txt"], ["a.txt", "b.txt", "c.txt", "d.txt"]),
  );
  await commitAll(repo);

  expect(await changes(repo, baseline)).toEqual(
    listed(["a2.txt", "c2.txt"], ["a.txt", "b.txt", "c.txt", "d.txt"]),
  );
});

// Usefulness: requirement #2722 staged versions and file modes are part of the compared content.
test("lists a new staged version and a mode change", async () => {
  const repo = await repoWith({ "a.txt": "1", "mode.sh": "x\n" });
  await write(repo, { "a.txt": "staged", "dirty.sh": "x\n" });
  await git(repo, "add", "a.txt", "dirty.sh");
  await write(repo, { "a.txt": "work" });
  const baseline = await review(repo);
  expect(await changes(repo, baseline)).toEqual(listed());

  await write(repo, { "a.txt": "other staged" });
  await git(repo, "add", "a.txt");
  await write(repo, { "a.txt": "work" });
  for (const path of ["mode.sh", "dirty.sh"]) {
    await git(repo, "update-index", "--chmod=+x", path);
    if (process.platform !== "win32") await chmod(join(repo, path), 0o755);
  }

  expect(await changes(repo, baseline)).toEqual(listed(["a.txt", "dirty.sh", "mode.sh"]));
});

// Usefulness: requirement #2722 file modes: an unstaged mode change of a reviewed dirty file is listed.
test.skipIf(process.platform === "win32")(
  "lists an unstaged mode change of a dirty file",
  async () => {
    const repo = await repoWith({ "x.sh": "1\n" });
    await write(repo, { "x.sh": "2\n" });
    const baseline = await review(repo);
    await chmod(join(repo, "x.sh"), 0o755);

    expect(await changes(repo, baseline)).toEqual(listed(["x.sh"]));
  },
);

// Usefulness: requirement #2722 Windows checkouts: with `core.filemode=false`, a commit of a staged executable edit lists nothing.
test("takes the file mode from Git when the file system mode does not count", async () => {
  const repo = await repoWith({ "x.sh": "1\n" });
  await git(repo, "update-index", "--chmod=+x", "x.sh");
  await git(repo, "commit", "-qm", "executable");
  await git(repo, "config", "core.filemode", "false");
  await write(repo, { "x.sh": "2\n", "staged.sh": "1\n" });
  await git(repo, "add", "x.sh", "staged.sh");
  await git(repo, "update-index", "--chmod=+x", "staged.sh");
  const baseline = await review(repo);
  await git(repo, "commit", "-qm", "reviewed");

  expect(await changes(repo, baseline)).toEqual(listed());
});

// Usefulness: requirement #2722: a symbolic link compares by its target and is not followed.
test("compares a symbolic link by its target", async (ctx) => {
  const repo = await repoWith({ "one.txt": "same", "two.txt": "same" });
  await symlinkOrSkip(ctx, "one.txt", join(repo, "link"));
  await git(repo, "add", "link");
  const baseline = await review(repo);
  await commitAll(repo);
  expect(await changes(repo, baseline)).toEqual(listed());

  await rm(join(repo, "link"));
  await symlink("two.txt", join(repo, "link"));

  expect(await changes(repo, baseline)).toEqual(listed(["link"]));
});

// Usefulness: requirement #2722 line endings and clean filters: a converted checkout lists no file.
test("applies line-ending and clean filters before the compare", async () => {
  const repo = await repoWith({ "a.txt": "1\n", "b.dat": "1\n" });
  await git(repo, "config", "core.autocrlf", "true");
  await git(repo, "config", "filter.strip.clean", "sed s/noise//g");
  await write(repo, { ".gitattributes": "*.dat filter=strip\n" });
  await commitAll(repo);
  await write(repo, { "a.txt": "2\r\n", "b.dat": "2noise\n" });
  await git(repo, "add", "-A");
  const baseline = await review(repo);
  await commitAll(repo);
  await rm(join(repo, "a.txt"));
  await git(repo, "checkout", "--", "a.txt");

  expect(await changes(repo, baseline)).toEqual(listed());
});

// Usefulness: requirement #2722 line endings: a staged file whose blob keeps CRLF under autocrlf, committed as reviewed, is not listed.
test("lists no file whose bytes did not change, when a filter changes only its blob id", async () => {
  const repo = await repoWith({ "a.txt": "1\r\n" });
  await git(repo, "config", "core.autocrlf", "true");
  await write(repo, { "a.txt": "2\r\n" });
  await git(repo, "add", "a.txt");
  const baseline = await review(repo);
  await commitAll(repo);

  expect(await changes(repo, baseline)).toEqual(listed());
});

// Usefulness: requirement #2722 NUL-separated reads: a path with any character stays whole.
test("keeps a path with unusual characters whole", async () => {
  const names = [
    "a b.txt",
    "é ü.txt",
    ...(process.platform === "win32" ? [] : ['q"uote.txt', "line\nbreak.txt", "back\\slash.txt"]),
  ];
  const repo = await repoWith();
  await mkdir(join(repo, "sub dir"));
  names.push("sub dir/in.txt");
  await write(repo, Object.fromEntries(names.map((name) => [name, "1"])));
  await git(repo, "add", "-A");
  const baseline = await review(repo);
  await commitAll(repo);
  expect(await changes(repo, baseline)).toEqual(listed());

  await write(repo, Object.fromEntries(names.map((name) => [name, "2"])));

  expect((await changes(repo, baseline)).changed.sort()).toEqual([...names].sort());
});

// Usefulness: requirement #2722 disk content: new bytes are listed when a clean filter gives the reviewed blob id.
test("lists new bytes that a clean filter maps to the reviewed blob", async () => {
  const repo = await repoWith({ "a.dat": "1\n" });
  await git(repo, "config", "filter.strip.clean", "sed s/noise//g");
  await write(repo, { ".gitattributes": "*.dat filter=strip\n" });
  await commitAll(repo);
  await write(repo, { "a.dat": "2noise\n" });
  const baseline = await review(repo);
  await write(repo, { "a.dat": "2noisenoise\n" });

  expect(await changes(repo, baseline)).toEqual(listed(["a.dat"]));
});

// Usefulness: requirement #2722 staged content: a changed staged entry is listed, also when it then matches the work tree.
test("lists a staged replacement and a new staged deletion", async () => {
  const repo = await repoWith({ "a.txt": "1", "b.txt": "1", "c.txt": "1", "d.txt": "moved\n" });
  await rm(join(repo, "d.txt"));
  await write(repo, { "d2.txt": "moved\n", "a.txt": "staged", "b.txt": "staged" });
  await git(repo, "add", "a.txt", "b.txt");
  await write(repo, { "a.txt": "work" });
  await rm(join(repo, "b.txt"));
  await rm(join(repo, "c.txt"));
  const baseline = await review(repo);
  expect(await changes(repo, baseline)).toEqual(listed());

  await git(repo, "add", "-A", "a.txt", "b.txt", "d.txt", "d2.txt");
  await git(repo, "rm", "--cached", "-q", "c.txt");

  // The stage removes `d.txt` from the index and adds `d2.txt`, which the review saw as untracked.
  expect(await changes(repo, baseline)).toEqual(
    listed(["a.txt", "d2.txt"], ["b.txt", "c.txt", "d.txt"]),
  );
});

// Usefulness: requirement #2722 deletions: a path that a new ignore rule hides stays on the disk, so it is never named deleted.
test("compares a newly ignored path by its bytes and names no deletion", async () => {
  const repo = await repoWith();
  await write(repo, { "same.log": "1", "edit.log": "1" });
  const baseline = await review(repo);
  await write(repo, { ".gitignore": "*.log\n", "edit.log": "2" });

  expect(await changes(repo, baseline)).toEqual(listed([".gitignore", "edit.log"]));
});

// Usefulness: requirement #2722 deletions: a file that a directory replaced is deleted.
test("names a file that a directory replaced as deleted", async () => {
  const repo = await repoWith({ "a.txt": "1" });
  const baseline = await review(repo);
  await rm(join(repo, "a.txt"));
  await mkdir(join(repo, "a.txt"));
  await write(repo, { "a.txt/x": "1" });

  expect(await changes(repo, baseline)).toEqual(listed(["a.txt/x"], ["a.txt"]));

  await commitAll(repo);

  expect(await changes(repo, baseline)).toEqual(listed(["a.txt/x"], ["a.txt"]));
});

// Usefulness: requirement #2722 list bound: 100 files are listed and 101 files give no list.
test("gives no list above 100 files", async () => {
  const repo = await repoWith();
  const baseline = await review(repo);
  const names = Array.from({ length: 100 }, (_, i) => `f${String(i).padStart(3, "0")}`);
  await write(repo, Object.fromEntries(names.map((name) => [name, "1"])));
  expect((await changes(repo, baseline)).changed).toEqual(names);

  await write(repo, { f100: "1" });

  expect(await changes(repo, baseline)).toBeNull();
});

// Usefulness: requirement #2722 fallbacks: an unusable baseline gives no list and keeps the current state.
test("gives no list for an absent, malformed, or foreign baseline", async () => {
  const repo = await repoWith({ "a.txt": "1" });
  await write(repo, { "a.txt": "2" });
  const baseline = await review(repo);
  const snap = await snapshot(repo);
  const [path, work, index, raw] = baseline.files[0];
  const variants = [
    undefined,
    null,
    "main wrote no baseline",
    [],
    {},
    { ...baseline, sessionId: "other" },
    { ...baseline, kind: "other" },
    { ...baseline, root: `${baseline.root}-other` },
    { ...baseline, head: "--output=x" },
    { ...baseline, files: "a.txt" },
    { ...baseline, files: [[path, work, index]] },
    { ...baseline, head: "a".repeat(41) },
    { ...baseline, files: [[path, "not a hash", index, raw]] },
    { ...baseline, files: [[path, `100644 ${"a".repeat(41)}`, index, raw]] },
    { ...baseline, files: [[path, work, `100644 ${"a".repeat(64)}`, raw]] },
    { ...baseline, files: [[path, work, 1, raw]] },
    { ...baseline, files: [[path, work, index, "a".repeat(65)]] },
  ];

  for (const variant of variants) {
    const readBaseline = () => variant;
    const result = await compareReviewedState({ cwd: repo, snap, readBaseline, session });
    expect(result.changes, JSON.stringify(variant)).toBeNull();
    expect(result.current).not.toBeNull();
  }

  // A head of the other object format is malformed, so no Git read of it fails with a warning.
  const warned = vi.spyOn(console, "error");
  await compare(repo, { ...baseline, head: "a".repeat(64), files: [] });
  expect(warned).not.toHaveBeenCalled();
  warned.mockRestore();
});

// Usefulness: requirement #2722 fallbacks: a missing head object or a failed Git read gives no list.
test("gives no list when a Git read fails, and keeps a cancel", async () => {
  const repo = await repoWith({ "a.txt": "1" });
  const baseline = await review(repo);
  expect(await changes(repo, { ...baseline, head: "f".repeat(40) })).toBeNull();
  await write(repo, { "a.txt": "2" });
  const failing = async () => {
    throw new Error("read failed");
  };
  expect((await compare(repo, baseline, { read: failing })).changes).toBeNull();
  expect((await compare(repo, baseline, { read: failing })).current).toBeNull();

  const canceled = async () => {
    throw Object.assign(new Error("canceled"), { isCanceled: true });
  };
  await expect(compare(repo, baseline, { read: canceled })).rejects.toMatchObject({
    isCanceled: true,
  });
});

// Usefulness: requirement #2722 fallbacks: no repository and a state that is not exact give no list.
test("gives no list outside a repository or for a state that is not exact", async () => {
  const repo = await repoWith({ "a.txt": "1" });
  const baseline = await review(repo);
  const plain = await mkdtemp(join(tmpdir(), "not-a-repo-"));
  dirs.push(plain);
  const snap = await snapshot(repo);
  const readBaseline = () => baseline;
  const outside = await compareReviewedState({ cwd: plain, snap, readBaseline, session });
  expect(outside).toEqual({ current: null, changes: null });
  const unborn = { ...snap, head: "unborn" };
  expect(await compareReviewedState({ cwd: repo, snap: unborn, readBaseline, session })).toEqual({
    current: null,
    changes: null,
  });

  await mkdir(join(repo, "nested"));
  await git(join(repo, "nested"), "init", "-q");
  await write(repo, { "nested/x": "1" });

  expect(await compare(repo, baseline)).toEqual({ current: null, changes: null });
});
