import { mkdirSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { mkdtemp, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { expect, test, vi } from "vite-plus/test";
import { exists, removePath } from "../fs-helpers.mjs";

// A hook returns a value or throws to replace the real call, and returns undefined to keep it.
// `helper` replaces the removal helper, and `helperCall` records what the last helper run got.
const hook = vi.hoisted(() => ({
  lstat: null,
  realpath: null,
  stateRoot: null,
  helper: null,
  helperCall: null,
}));

vi.mock("node:fs/promises", async (importActual) => {
  const actual = await importActual();
  return {
    ...actual,
    lstat: async (path, options) => hook.lstat?.(path) ?? actual.lstat(path, options),
    realpath: async (path, options) => hook.realpath?.(path) ?? actual.realpath(path, options),
  };
});

vi.mock("../../src/lib/runstate.mjs", async (importActual) => {
  const actual = await importActual();
  return { ...actual, stateRoot: () => hook.stateRoot?.() ?? actual.stateRoot() };
});

vi.mock("../../src/lib/exec.mjs", async (importActual) => {
  const actual = await importActual();
  return {
    ...actual,
    execBounded: (command, args, options) => {
      hook.helperCall = { args, timeoutMs: options.timeoutMs };
      return hook.helper?.() ?? actual.execBounded(command, args, options);
    },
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
    Object.assign(hook, {
      lstat: null,
      realpath: null,
      stateRoot: null,
      helper: null,
      helperCall: null,
    });
    errors.mockRestore();
    TMP_VARS.forEach((name, i) => {
      if (saved[i] === undefined) delete process.env[name];
      else process.env[name] = saved[i];
    });
    await removePath(base);
  }
}

// Usefulness: acceptance #2831 — a failure after the identity read leaves no directory and no
// stale name, and a cancel stays a cancel.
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

// Usefulness: acceptance #2831 — a failed removal after a failed setup warns, keeps the setup
// error, and does not fail the turn.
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

// Usefulness: acceptance #2831 — a registry error during the cleanup warns and does not take the
// place of the first setup error.
test("a registry error after a failed setup keeps the first setup error", async () => {
  const hooks = () => ({
    realpath: (path) => {
      if (!isTurnDir(path)) return undefined;
      hook.stateRoot = () => refuse("runs root refused");
      return refuse("realpath refused");
    },
  });
  await setupFailure(hooks, async ({ root, output }) => {
    await expect(withTurnTmpdir(async () => "ran")).resolves.toBe("ran");
    expect(output()).toContain("turn temporary directory setup failed: realpath refused");
    expect(output()).toContain("registration removal failed, it can remain");
    expect(await readdir(root)).toEqual([]);
  });
});

// Usefulness: acceptance #2831 — the same registry error in a normal removal does not fail the turn.
test("a registry error in a normal removal keeps the turn result", async () => {
  await setupFailure(
    () => ({}),
    async ({ root, output }) => {
      const turn = withTurnTmpdir(async () => {
        hook.stateRoot = () => refuse("runs root refused");
        return "ran";
      });
      await expect(turn).resolves.toBe("ran");
      expect(output()).toContain("registration removal failed, it can remain");
      expect(await readdir(root)).toEqual([]);
    },
  );
});

// Usefulness: acceptance #2831 — a parent lookup that never ends is given up at the removal bound.
test("a parent lookup that never ends stops at the removal bound", async () => {
  const lookup = Promise.withResolvers();
  const hooks = (parent) => ({
    realpath: (path) => {
      if (isTurnDir(path)) return refuse("realpath refused");
      if (path !== parent) return undefined;
      lookup.resolve();
      return new Promise(() => {});
    },
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await setupFailure(hooks, async ({ root, output }) => {
      const turn = withTurnTmpdir(async () => "ran", { removalBoundMs: 50 });
      await lookup.promise;
      await vi.advanceTimersByTimeAsync(49);
      expect(output()).not.toContain("passed its bound");
      await vi.advanceTimersByTimeAsync(1);
      await expect(turn).resolves.toBe("ran");
      expect(output()).toContain("the parent lookup passed its bound of 50 ms");
      expect(await readdir(root)).toHaveLength(1);
    });
  } finally {
    vi.useRealTimers();
  }
});

// Runs one failed setup whose parent lookup takes `lookupMs` on a controlled clock, with a helper
// that starts no process.
async function helperBudget(lookupMs, body) {
  let now = 0;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
  let dir;
  const hooks = (parent) => ({
    helper: () => Promise.resolve({ exitCode: 0, timedOut: false }),
    realpath: (path) => {
      if (isTurnDir(path)) {
        dir = path;
        return refuse("realpath refused");
      }
      if (path !== parent) return undefined;
      now += lookupMs;
      return realpathSync.native(parent);
    },
  });
  try {
    await setupFailure(hooks, async ({ root }) => {
      await withTurnTmpdir(async () => {});
      body({ root, dir });
    });
  } finally {
    clock.mockRestore();
  }
}

// Usefulness: acceptance #2831 — a slow parent lookup leaves the helper less of the removal bound.
test("the helper gets the part of the removal bound that the parent lookup left", async () => {
  await helperBudget(50, ({ root, dir }) => {
    expect(hook.helperCall.timeoutMs).toBe(29_950);
    expect(hook.helperCall.args.slice(1, 3)).toEqual([realpathSync.native(root), basename(dir)]);
  });
});

// Usefulness: acceptance #2831 — a lookup that leaves none of the removal bound still gives the
// helper a bound, because 0 means no bound.
test("a spent removal bound still bounds the helper", async () => {
  await helperBudget(60_000, () => {
    expect(hook.helperCall.timeoutMs).toBe(1);
  });
});
