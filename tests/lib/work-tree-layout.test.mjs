import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vite-plus/test";

vi.mock("execa", () => ({ execa: vi.fn() }));

import { execa } from "execa";
import { mainWorkTreePath } from "../../src/lib/work-tree-layout.mjs";

const roots = [];

afterEach(async () => {
  execa.mockReset();
  for (const root of roots.splice(0)) {
    await rm(root, { recursive: true, force: true });
  }
});

// Usefulness: verifies a failed work tree list keeps the origin `local files` error text.
// Not redundant: no other test asserts the layout module error text.
test("a failed work tree list keeps the local files error text", async () => {
  const root = await mkdtemp(join(tmpdir(), "layout-test-"));
  roots.push(root);
  execa.mockImplementation(async (_command, args) => {
    if (args[0] === "rev-parse" && args[1] === "--show-toplevel") {
      return { exitCode: 0, stdout: `${root}\n`, stderr: "" };
    }
    if (args[0] === "worktree" && args[1] === "list") {
      return { exitCode: 128, stdout: "", stderr: "fatal: simulated failure" };
    }
    throw new Error(`unexpected git call: ${JSON.stringify(args)}`);
  });

  await expect(mainWorkTreePath(root)).rejects.toThrow(
    "local files: git worktree failed (exit 128): fatal: simulated failure",
  );
});

const OLD_GIT =
  "git worktree list -z needs Git 2.36.0 or later, and the installed version is 2.25.1";

/** Answers the reads before the list, the list with `list`, and `git version` with `version`. */
async function stubGit(list, version) {
  const root = await mkdtemp(join(tmpdir(), "layout-test-"));
  roots.push(root);
  execa.mockImplementation(async (_command, args, options) => {
    if (args[0] === "rev-parse") return { exitCode: 0, stdout: `${root}\n`, stderr: "" };
    if (args[0] === "worktree") return { stdout: "", ...list };
    if (args[0] === "version") return version(options);
    throw new Error(`unexpected git call: ${JSON.stringify(args)}`);
  });
  return root;
}

const versionReads = () => execa.mock.calls.filter(([, args]) => args[0] === "version");

const gitVersion = (version) => () => ({
  exitCode: 0,
  stdout: `git version ${version}\n`,
  stderr: "",
});

// Usefulness: verifies the init copy path names an old Git, whatever language its refusal is in
// (#2545). Not redundant: the helper tests run no layout read.
test("an old Git that refuses -z stops the local file copy with the version", async () => {
  const root = await stubGit(
    { exitCode: 129, stderr: "erreur : option inconnue" },
    gitVersion("2.25.1"),
  );

  await expect(mainWorkTreePath(root)).rejects.toMatchObject({ message: OLD_GIT, exitCode: 129 });
  expect(versionReads().map(([, , options]) => [options.cwd, options.timeout])).toEqual([
    [root, 60_000],
  ]);
});

// Usefulness: verifies every other list failure keeps its full message on the init copy path
// (#2545). Not redundant: the first case asserts a substring and no version read count.
test.each([
  [128, "fatal: simulated failure", 0],
  [129, "error: unknown switch `z'", 1],
])("a list failure with exit %i keeps the full message", async (exitCode, stderr, reads) => {
  const root = await stubGit({ exitCode, stderr }, gitVersion("2.36.0"));

  await expect(mainWorkTreePath(root)).rejects.toHaveProperty(
    "message",
    `local files: git worktree failed (exit ${exitCode}): ${stderr}`,
  );
  expect(versionReads()).toHaveLength(reads);
});

// Usefulness: verifies the signal of the list read reaches the version read, and its cancel stays a
// cancel (#2545). Not redundant: the helper test injects the canceled error.
test("a cancel during the version read rejects as a cancel", async () => {
  const controller = new AbortController();
  const root = await stubGit({ exitCode: 129, stderr: "" }, (options) => {
    expect(options.cancelSignal).toBe(controller.signal);
    controller.abort();
    return { exitCode: undefined, isCanceled: true, stdout: "", stderr: "" };
  });

  await expect(mainWorkTreePath(root, { signal: controller.signal })).rejects.toMatchObject({
    isCanceled: true,
  });
});
