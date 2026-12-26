import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import { removePath, trackedTempDir } from "../fs-helpers.mjs";
import { NO_SYSTEM_SHELL, startUserCommand } from "../../src/lib/user-command.mjs";

const SHELL = "C:\\Windows\\System32\\cmd.exe";

const seen = vi.hoisted(() => ({ calls: [] }));
vi.mock("../../src/lib/exec.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  execBounded: (command, _args, options) => {
    seen.calls.push({ command, shell: options?.shell, comSpec: process.env.ComSpec });
    const result = Promise.resolve({ exitCode: 0 });
    return Object.assign(result, { all: new PassThrough(), kill() {} });
  },
}));
vi.mock("../../src/lib/snapshot.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  snapshot: async () => ({}),
  diffSnapshots: () => [],
}));
// The user command sites pass no platform, so the mock gives them Windows on every host.
vi.mock("../../src/lib/user-command.mjs", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    startUserCommand: (start, options) =>
      real.startUserCommand(start, { platform: "win32", ...options }),
  };
});

const NAMES = ["COMSPEC", "SYSTEMROOT", "WINDIR"];
const OWN = [
  "AGENT_LOOP_TEST_SLOTS_ROOT",
  "AGENT_LOOP_BODY_LOCKS_ROOT",
  "AGENT_LOOP_TEST_SLOT_HELD",
  "AGENT_LOOP_TEST_SLOT_LOG",
];
const owned = (name) => NAMES.includes(name.toUpperCase()) || OWN.includes(name);
const dirs = [];
let saved;

const clearNames = () => {
  for (const name of Object.keys(process.env)) if (owned(name)) delete process.env[name];
};

beforeEach(() => {
  saved = Object.entries(process.env).filter(([name]) => owned(name));
  clearNames();
  seen.calls.length = 0;
});

afterEach(async () => {
  clearNames();
  for (const [name, value] of saved) process.env[name] = value;
  for (const dir of dirs.splice(0)) await removePath(dir);
});

describe("startUserCommand", () => {
  const env = (more) => ({ SystemRoot: "C:\\Windows", ...more });
  const during = (held, platform = "win32") =>
    startUserCommand(() => ({ ...held }), { platform, env: held });

  // Usefulness: the start sees an absolute shell, and the earlier state returns in its spelling.
  test.each([{}, { ComSpec: "" }, { COMSPEC: "" }])(
    "gives the start a system shell for %o",
    (more) => {
      const held = env(more);
      expect(during(held)).toEqual(env({ [Object.keys(more)[0] ?? "ComSpec"]: SHELL }));
      expect(held).toStrictEqual(env(more));
    },
  );

  // Usefulness: a failed start must not leave the value in the environment of the runtime.
  test.each([{}, { comspec: "" }])("restores %o after a start that throws", (more) => {
    const held = env(more);
    expect(() =>
      startUserCommand(
        () => {
          throw new Error("start failed");
        },
        { platform: "win32", env: held },
      ),
    ).toThrow("start failed");
    expect(held).toStrictEqual(env(more));
  });

  // Usefulness: a copied environment can spell the root names in any case.
  test.each(["SYSTEMROOT", "WinDir"])("reads the root from %s", (name) => {
    expect(during({ [name]: "C:\\Windows" }).ComSpec).toBe(SHELL);
  });

  // Usefulness: a set value of any content keeps its present use.
  test.each([{ ComSpec: "cmd.exe" }, { COMSPEC: "D:\\other\\shell.exe" }, { ComSpec: " " }])(
    "keeps the set value %o, also without a system root",
    (held) => {
      expect(during({ ...held })).toEqual(held);
    },
  );

  // Usefulness: macOS and Linux starts do not change.
  test.each(["darwin", "linux"])("changes nothing on %s", (platform) => {
    expect(during({ ComSpec: "" }, platform)).toEqual({ ComSpec: "" });
    expect(during({}, platform)).toEqual({});
  });

  // Usefulness: with no absolute root there is no safe shell, so nothing may start.
  test.each([{}, { SystemRoot: "Windows" }, { SystemRoot: "\\Windows", ComSpec: "" }])(
    "throws before the start for %o",
    (held) => {
      let started = false;
      expect(() =>
        startUserCommand(() => (started = true), { platform: "win32", env: { ...held } }),
      ).toThrow(
        expect.objectContaining({
          code: NO_SYSTEM_SHELL,
          message: expect.stringMatching(/ComSpec.*SystemRoot/),
        }),
      );
      expect(started).toBe(false);
    },
  );
});

const repoArgs = ["--repo", "o/r", "--number", "1", "--"];
const slotRun = async (argv) => {
  const { runTestSlot } = await import("../../src/lib/test-slot-cli.mjs");
  return runTestSlot(argv);
};
const lockRun = async (argv) => {
  const { runBodyLock } = await import("../../src/lib/body-lock-cli.mjs");
  return runBodyLock(argv);
};
// Takes the slot with no wait, so a slot that a failed start still holds gives null.
const slotIsFree = async () => {
  const { holdTestSlot } = await import("../../src/lib/test-slot.mjs");
  const slot = await holdTestSlot({
    slots: 1,
    waitSeconds: 0,
    signal: new AbortController().signal,
  });
  await slot?.release();
  return slot !== null;
};
const lockIsFree = async () => {
  const { holdBodyLock } = await import("../../src/lib/body-lock.mjs");
  const lock = await holdBodyLock({
    repo: "o/r",
    number: 1,
    waitSeconds: 0,
    signal: new AbortController().signal,
  });
  await lock?.release();
  return lock !== null;
};

async function ownRoots() {
  const root = await trackedTempDir("user-command-", dirs);
  process.env.AGENT_LOOP_TEST_SLOTS_ROOT = root;
  process.env.AGENT_LOOP_BODY_LOCKS_ROOT = root;
  return root;
}

async function quietly(run) {
  const { setLogsToStderr } = await import("../../src/lib/log.mjs");
  try {
    return await run();
  } finally {
    setLogsToStderr(false);
  }
}

const testCmd = async (cwd) => {
  const { runTestCmd } = await import("../../src/lib/test-cmd.mjs");
  return runTestCmd({ command: "user-command", cwd });
};
// Returns the result and the program that the setup command starts through.
const setupCmd = async (workTree) => {
  const { runSetup } = await import("../../src/batch/worker.mjs");
  let started;
  const result = await runSetup({
    command: "user-command",
    workTree,
    timeoutSeconds: 5,
    deps: {
      platform: "win32",
      execBounded: async (file) => {
        started = { file, comSpec: process.env.ComSpec };
        return { exitCode: 0 };
      },
    },
  });
  return { result, started };
};

const WRAPPERS = [
  ["test-slot shell string", slotRun, ["--", "user-command"], true],
  ["test-slot argument vector", slotRun, ["--", "user-command", "argument"], false],
  ["body-lock shell string", lockRun, [...repoArgs, "user-command"], true],
  ["body-lock argument vector", lockRun, [...repoArgs, "user-command", "argument"], false],
];

describe.each([
  { held: "unset", value: undefined },
  { held: "empty", value: "" },
])("each user command starts with the system shell while ComSpec is $held", ({ value }) => {
  async function withoutShell() {
    const root = await ownRoots();
    process.env.SystemRoot = "C:\\Windows";
    if (value !== undefined) process.env.ComSpec = value;
    return root;
  }
  const userCalls = () => seen.calls.filter((call) => call.command === "user-command");

  // Usefulness: --test-cmd reaches the shell through the Node shell option, not through a file.
  test("--test-cmd", async () => {
    await testCmd(await withoutShell());
    expect(userCalls()).toEqual([{ command: "user-command", shell: true, comSpec: SHELL }]);
    expect(process.env.ComSpec).toBe(value);
  });

  // Usefulness: --setup-cmd names the shell itself, so a read outside the wrapper fails only here.
  test("--setup-cmd", async () => {
    const { started } = await setupCmd(await withoutShell());
    expect(started).toEqual({ file: SHELL, comSpec: SHELL });
    expect(process.env.ComSpec).toBe(value);
  });

  // Usefulness: execa runs a batch file of the vector form through ComSpec too.
  test.each(WRAPPERS)("%s", async (_name, run, argv, shell) => {
    await withoutShell();
    expect(await quietly(() => run(argv))).toBe(0);
    expect(userCalls()).toEqual([{ command: "user-command", shell, comSpec: SHELL }]);
    expect(process.env.ComSpec).toBe(value);
  });
});

describe("each user command with no system shell to name", () => {
  const stderr = () => {
    const spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    return {
      text: () => [spy, error, warn].flatMap((s) => s.mock.calls.flat()).join("\n"),
      restore: () => [spy, error, warn].forEach((s) => s.mockRestore()),
    };
  };

  // Usefulness: --test-cmd reports a result, never a throw, and frees its slot.
  test("--test-cmd returns an error result and frees the slot", async () => {
    const cwd = await ownRoots();
    const output = stderr();
    try {
      const result = await testCmd(cwd);
      expect(result).toMatchObject({ status: "error", exitCode: null });
      expect(result.summary).toMatch(/ComSpec.*SystemRoot/);
    } finally {
      output.restore();
    }
    expect(seen.calls.filter((call) => call.command === "user-command")).toEqual([]);
    expect(await slotIsFree()).toBe(true);
  });

  // Usefulness: a batch loop records a setup failure, with its cause in the tail.
  test("--setup-cmd returns its failure with the message", async () => {
    const { result, started } = await setupCmd(await ownRoots());
    expect(result).toMatchObject({ ok: false, exitCode: null, isCanceled: false });
    expect(result.stderrTail).toMatch(/ComSpec.*SystemRoot/);
    expect(started).toBeUndefined();
  });

  // Usefulness: a wrapper exits 1 with the cause and leaves nothing held.
  test.each(WRAPPERS)("%s exits 1 and frees its hold", async (name, run, argv) => {
    await ownRoots();
    const output = stderr();
    try {
      expect(await quietly(() => run(argv))).toBe(1);
      expect(output.text()).toMatch(/ComSpec.*SystemRoot/);
    } finally {
      output.restore();
    }
    expect(seen.calls.filter((call) => call.command === "user-command")).toEqual([]);
    expect(await (name.startsWith("test-slot") ? slotIsFree() : lockIsFree())).toBe(true);
  });
});
