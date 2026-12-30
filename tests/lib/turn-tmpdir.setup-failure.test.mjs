import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { mkdtemp, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { expect, test, vi } from "vite-plus/test";
import { exists, removePath } from "../fs-helpers.mjs";

// A hook returns a value or throws to replace the real call, and returns undefined to keep it.
const hook = vi.hoisted(() => ({ lstat: null, realpath: null }));

vi.mock("node:fs/promises", async (importActual) => {
  const actual = await importActual();
  return {
    ...actual,
    lstat: async (path, options) => hook.lstat?.(path) ?? actual.lstat(path, options),
    realpath: async (path, options) => hook.realpath?.(path) ?? actual.realpath(path, options),
  };
});

const { isTurnTmpdirName, withTurnTmpdir } = await import("../../src/lib/turn-tmpdir.mjs");
const { withRunWarnings } = await import("../../src/lib/run-warnings.mjs");

const TMP_VARS = ["TMPDIR", "TEMP", "TMP", "AGENT_LOOP_RUNS_ROOT"];
const isTurnDir = (path) => basename(path).startsWith("al-");
const refuse = (message) => {
  throw Object.assign(new Error(message), { code: "EACCES" });
};
const registered = (base) => readdir(join(base, "runs", "turn-tmpdirs")).catch(() => []);

// Runs one turn whose directory setup meets `hooks`, under a fresh temporary directory and runs root.
async function setupFailure(hooks, body) {
  const base = await mkdtemp(join(tmpdir(), "turn-tmpdir-setup-"));
  const saved = TMP_VARS.map((name) => process.env[name]);
  const root = join(base, "root");
  mkdirSync(root);
  for (const name of TMP_VARS) process.env[name] = root;
  process.env.AGENT_LOOP_RUNS_ROOT = join(base, "runs");
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    Object.assign(hook, hooks(resolve(root)));
    await body({ base, root, output: () => errors.mock.calls.join("\n") });
  } finally {
    Object.assign(hook, { lstat: null, realpath: null });
    errors.mockRestore();
    TMP_VARS.forEach((name, i) => {
      if (saved[i] === undefined) delete process.env[name];
      else process.env[name] = saved[i];
    });
    await removePath(base);
  }
}

// Usefulness: acceptance #2831 — a step that fails after the identity read leaves no directory and
// no stale name, and a canceled turn still rejects with its own error.
test("a failed realpath removes the turn directory and keeps the cancel of the turn", async () => {
  const hooks = () => ({
    realpath: (path) => (isTurnDir(path) ? refuse("realpath refused") : undefined),
  });
  await setupFailure(hooks, async ({ base, root, output }) => {
    const canceled = Object.assign(new Error("canceled"), { isCanceled: true });
    let env = "unset";
    await expect(
      withTurnTmpdir(async (turnEnv) => {
        env = turnEnv;
        throw canceled;
      }),
    ).rejects.toBe(canceled);
    expect(env).toBeUndefined();
    expect(await readdir(root)).toEqual([]);
    expect(await registered(base)).toEqual([]);
    expect(output()).toContain("turn temporary directory setup failed: realpath refused");
  });
});

// Usefulness: acceptance #2831 — with no known identity nothing is deleted, also when a later read
// succeeds. The warning names the path, and the name stays in no set and no registry.
test.each([
  ["a failed lstat", () => refuse("lstat refused")],
  ["an entry that is not a directory", () => ({ isDirectory: () => false })],
])("%s deletes nothing and warns with the path", async (_case, read) => {
  let dir;
  const hooks = () => ({
    lstat: (path) => {
      if (dir || !isTurnDir(path)) return undefined;
      dir = path;
      return read();
    },
  });
  await setupFailure(hooks, async ({ base, output }) => {
    await withTurnTmpdir(async () => {});
    expect(await exists(dir)).toBe(true);
    expect(output()).toContain(
      `turn temporary directory not removed, its identity is not known: ${dir}`,
    );
    expect(isTurnTmpdirName(basename(dir))).toBe(false);
    expect(await registered(base)).toEqual([]);
  });
});

// Usefulness: acceptance #2831 — the cleanup of a failed setup keeps the identity check, so a
// directory that replaced the turn directory stays.
test("a replacement before the cleanup of a failed setup stays", async () => {
  let dir;
  const hooks = () => ({
    realpath: (path) => {
      if (!isTurnDir(path)) return undefined;
      dir = path;
      renameSync(path, `${path}-moved`);
      mkdirSync(path);
      writeFileSync(join(path, "sentinel.txt"), "keep\n");
      return refuse("realpath refused");
    },
  });
  await setupFailure(hooks, async ({ base, output }) => {
    await withTurnTmpdir(async () => {});
    expect(await readFile(join(dir, "sentinel.txt"), "utf8")).toBe("keep\n");
    expect(output()).toContain("it is not the directory created");
    expect(isTurnTmpdirName(basename(dir))).toBe(false);
    expect(await registered(base)).toEqual([]);
  });
});

// Usefulness: acceptance #2831 — a removal that fails after a failed setup warns, keeps the first
// setup error, leaves no stale name, and does not fail the turn.
test("a failed removal after a failed setup warns and does not fail the turn", async () => {
  let dir;
  const hooks = (parent) => ({
    realpath: (path) => {
      if (isTurnDir(path)) {
        dir = path;
        return refuse("realpath refused");
      }
      return path === parent ? refuse("parent refused") : undefined;
    },
  });
  await setupFailure(hooks, async ({ base, output }) => {
    const warnings = [];
    await expect(withRunWarnings(warnings, () => withTurnTmpdir(async () => "ran"))).resolves.toBe(
      "ran",
    );
    expect(warnings).toEqual([expect.stringContaining("delete it by hand")]);
    expect(output()).toContain("turn temporary directory setup failed: realpath refused");
    expect(isTurnTmpdirName(basename(dir))).toBe(false);
    expect(await registered(base)).toEqual([]);
  });
});
