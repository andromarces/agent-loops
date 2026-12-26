import { execFile } from "node:child_process";
import { copyFile, link, mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import { removePath, trackedTempDir } from "../fs-helpers.mjs";
import {
  NO_CWD_MARKER,
  NO_CWD_VARIABLE,
  programOnPath,
  protectProgramLookup,
  withCallerLookup,
} from "../../src/lib/program-lookup.mjs";

const BOTH = [NO_CWD_MARKER, NO_CWD_VARIABLE.toUpperCase()].sort();
// The lookup names that `env` holds, in upper case, with their values.
const lookupOf = (env) =>
  Object.fromEntries(
    Object.entries(env)
      .map(([name, value]) => [name.toUpperCase(), value])
      .filter(([name]) => BOTH.includes(name)),
  );
const win32 = { platform: "win32" };

const seen = vi.hoisted(() => ({ calls: [] }));
vi.mock("../../src/lib/exec.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  execBounded: (command) => {
    seen.calls.push({ command, env: { ...process.env } });
    const result = Promise.resolve({ exitCode: 0 });
    return Object.assign(result, { all: new PassThrough(), kill() {} });
  },
}));
vi.mock("../../src/lib/snapshot.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  snapshot: async () => {
    seen.calls.push({ command: "snapshot", env: { ...process.env } });
    return {};
  },
  diffSnapshots: () => [],
}));

// The user command starts pass no platform, so the mock gives them Windows on every host.
vi.mock("../../src/lib/program-lookup.mjs", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    withCallerLookup: (start, options) => real.withCallerLookup(start, { ...win32, ...options }),
  };
});

const dirs = [];
const ENV = ["AGENT_LOOP_TEST_SLOTS_ROOT", "AGENT_LOOP_BODY_LOCKS_ROOT"];
let saved;

// The test shell can hold the variable already, so every test starts with neither name.
const clearLookupNames = () => {
  for (const name of Object.keys(process.env)) {
    if (BOTH.includes(name.toUpperCase())) delete process.env[name];
  }
};

beforeEach(() => {
  saved = Object.entries(process.env).filter(
    ([name]) => BOTH.includes(name.toUpperCase()) || ENV.includes(name),
  );
  clearLookupNames();
  seen.calls.length = 0;
});

afterEach(async () => {
  clearLookupNames();
  for (const name of ENV) delete process.env[name];
  for (const [name, value] of saved) process.env[name] = value;
  for (const dir of dirs.splice(0)) await removePath(dir);
});

describe("protectProgramLookup", () => {
  // Usefulness: states the protection itself and the record of who set it; no other test sets it.
  test("sets the variable and its marker on Windows", () => {
    const env = {};
    protectProgramLookup({ platform: "win32", env });
    expect(env).toEqual({ [NO_CWD_VARIABLE]: "1", [NO_CWD_MARKER]: "1" });
  });

  // Usefulness: a caller value of any content and spelling stays and is never claimed as ours.
  test.each([
    { [NO_CWD_VARIABLE]: "yes" },
    { [NO_CWD_VARIABLE]: "" },
    { NODEFAULTCURRENTDIRECTORYINEXEPATH: "0" },
  ])("keeps the caller value %o", (caller) => {
    const env = { ...caller };
    protectProgramLookup({ platform: "win32", env });
    expect(env).toEqual(caller);
  });

  // Usefulness: macOS and Linux starts do not change.
  test.each(["darwin", "linux"])("changes nothing on %s", (platform) => {
    const env = {};
    protectProgramLookup({ platform, env });
    expect(env).toEqual({});
  });
});

describe("withCallerLookup", () => {
  // Usefulness: a user command sees no runtime value, in any spelling, and the runtime keeps it.
  test("hides a runtime value while the command starts, also an inherited one", () => {
    const env = {
      nodefaultcurrentdirectoryinexepath: "1",
      [NO_CWD_MARKER.toLowerCase()]: "1",
      OTHER: "x",
    };
    const before = { ...env };
    protectProgramLookup({ platform: "win32", env });
    expect(env).toEqual(before);
    expect(withCallerLookup(() => ({ ...env }), { ...win32, env })).toEqual({ OTHER: "x" });
    expect(env).toEqual(before);
    expect(() =>
      withCallerLookup(
        () => {
          throw new Error("start failed");
        },
        { ...win32, env },
      ),
    ).toThrow("start failed");
    expect(env).toEqual(before);
  });

  // Usefulness: a caller value reaches the user command unchanged.
  test("leaves a caller value in place", () => {
    const env = { [NO_CWD_VARIABLE]: "caller" };
    expect(withCallerLookup(() => ({ ...env }), { ...win32, env })).toEqual(env);
  });

  // Usefulness: a value that a shell set under an inherited marker is the caller's, not the runtime's.
  test.each(["0", ""])("keeps the changed value %o under an inherited marker", (value) => {
    const env = { nodefaultcurrentdirectoryinexepath: value, [NO_CWD_MARKER]: "1" };
    const before = { ...env };
    expect(withCallerLookup(() => ({ ...env }), { ...win32, env })).toEqual({
      nodefaultcurrentdirectoryinexepath: value,
    });
    expect(env).toEqual(before);
  });

  // Usefulness: macOS and Linux starts do not change, also with both names inherited.
  test.each(["darwin", "linux"])("changes nothing on %s", (platform) => {
    const env = { [NO_CWD_VARIABLE]: "1", [NO_CWD_MARKER]: "1" };
    const before = { ...env };
    expect(withCallerLookup(() => ({ ...env }), { platform, env })).toEqual(before);
    expect(env).toEqual(before);
  });
});

const VARIABLE = NO_CWD_VARIABLE.toUpperCase();

describe.each([
  { held: "the runtime value", value: "1", command: {} },
  { held: "a changed caller value", value: "caller", command: { [VARIABLE]: "caller" } },
])("each user command starts with the caller lookup under $held", ({ value, command }) => {
  const userCall = () => seen.calls.find((call) => call.command === "user-command");
  const runtime = { [VARIABLE]: value, [NO_CWD_MARKER]: "1" };

  async function protectedEnv() {
    const root = await trackedTempDir("program-lookup-", dirs);
    for (const name of ENV) process.env[name] = root;
    protectProgramLookup({ platform: "win32" });
    process.env[NO_CWD_VARIABLE] = value;
    return root;
  }

  // Usefulness: --test-cmd keeps the caller lookup while the snapshots around it stay protected.
  test("--test-cmd", async () => {
    const cwd = await protectedEnv();
    const { runTestCmd } = await import("../../src/lib/test-cmd.mjs");
    await runTestCmd({ command: "user-command", cwd });
    expect(lookupOf(userCall().env)).toEqual(command);
    const snapshots = seen.calls.filter((call) => call.command === "snapshot");
    expect(snapshots.map((call) => lookupOf(call.env))).toEqual([runtime, runtime]);
    expect(lookupOf(process.env)).toEqual(runtime);
  });

  // Usefulness: --setup-cmd has its own start, so a revert there fails only here.
  test("--setup-cmd", async () => {
    const workTree = await protectedEnv();
    const { runSetup } = await import("../../src/batch/worker.mjs");
    let held;
    await runSetup({
      command: "user-command",
      workTree,
      timeoutSeconds: 5,
      deps: {
        execBounded: async () => {
          held = lookupOf(process.env);
          return { exitCode: 0 };
        },
      },
    });
    expect(held).toEqual(command);
    expect(lookupOf(process.env)).toEqual(runtime);
  });

  // Usefulness: test-slot and body-lock start their commands on separate paths.
  test.each([
    ["test-slot", "../../src/lib/test-slot-cli.mjs", "runTestSlot", ["--", "user-command"]],
    [
      "body-lock",
      "../../src/lib/body-lock-cli.mjs",
      "runBodyLock",
      ["--repo", "o/r", "--number", "1", "--", "user-command", "argument"],
    ],
  ])("%s", async (_name, module, run, argv) => {
    await protectedEnv();
    const { setLogsToStderr } = await import("../../src/lib/log.mjs");
    try {
      expect(await (await import(module))[run](argv)).toBe(0);
    } finally {
      setLogsToStderr(false);
    }
    expect(lookupOf(userCall().env)).toEqual(command);
    expect(lookupOf(process.env)).toEqual(runtime);
  });
});

describe("programOnPath", () => {
  const env = { Path: 'relative;"C:\\quoted dir";C:\\second' };
  const files = new Set(["C:\\quoted dir\\git.exe", "C:\\second\\git.com"]);
  const exists = (file) => files.has(file);

  // Usefulness: a module in another program's process names a PATH file, never a cwd file.
  test("takes the first PATH directory that holds the program", () => {
    expect(programOnPath("git", { platform: "win32", env, exists })).toBe(
      "C:\\quoted dir\\git.exe",
    );
  });

  // Usefulness: a missing program must fail as not found instead of falling back to a bare name.
  test("throws the not-found error when PATH holds no such program", () => {
    expect(() => programOnPath("gh", { platform: "win32", env, exists })).toThrow(
      expect.objectContaining({ code: "ENOENT" }),
    );
  });

  // Usefulness: macOS and Linux starts do not change.
  test("keeps the bare name off Windows", () => {
    expect(programOnPath("git", { platform: "linux", env, exists })).toBe("git");
  });
});

// Process: the lookup of a same-named program is an operating system behavior of real starts, and
// each entry point needs one real run.
// Usefulness: the one proof that a same-named file in the current directory does not run, with the
// variable unset by the caller, and that a user command still finds it.
test.skipIf(process.platform !== "win32")(
  "a same-named program in the current directory does not run on Windows",
  async () => {
    const root = await trackedTempDir("program-lookup-real-", dirs);
    const source = (path) => fileURLToPath(new URL(`../../src/${path}`, import.meta.url));
    const bin = join(root, "bin");
    const log = join(root, "ran.log");
    const names = ["git", "gh", "powershell", "claude"];
    const forms = ["exe", "cmd", "bat"];
    const poison = Object.fromEntries(forms.map((form) => [form, join(root, `poison-${form}`)]));
    for (const dir of [bin, ...Object.values(poison)]) await mkdir(dir);

    // A stand-in `.exe` is a copy of Node. The preload reports its path and ends it.
    const stand = join(root, "stand.exe");
    await copyFile(process.execPath, stand);
    const preload = join(root, "preload.cjs");
    await writeFile(
      preload,
      `if (!/[\\\\/]node\\.exe$/i.test(process.execPath)) {
  require("node:fs").appendFileSync(process.env.AL_RAN_LOG, process.execPath + "\\n");
  require("node:fs").writeSync(1, process.execPath);
  process.exit(0);
}\n`,
    );
    // A batch stand-in records a fixed identity, so no character of its path reaches the batch text.
    const script = (id) => `@echo off\r\necho ${id}\r\necho ${id}>>"%AL_RAN_LOG%"\r\n`;
    for (const name of names) {
      await link(stand, join(bin, `${name}.exe`));
      await link(stand, join(poison.exe, `${name}.exe`));
      await writeFile(join(poison.cmd, `${name}.cmd`), script(`poison-cmd/${name}.cmd`));
      await writeFile(join(poison.bat, `${name}.bat`), script(`poison-bat/${name}.bat`));
    }
    for (const dir of [bin, poison.cmd]) {
      await writeFile(join(dir, "copilot.cmd"), script(`${basename(dir)}/copilot.cmd`));
    }
    // The Windows sleep helper starts `cmd.exe`, which then looks up `powershell.exe`. The helper
    // ignores its output, so the exit code tells the programs apart: Node refuses the PowerShell
    // options with code 9, the poison `cmd.exe` exits 0, and the poison `powershell.exe`, a copy
    // of `whoami.exe`, exits with another code.
    const poisonHelper = join(root, "poison-helper");
    await mkdir(poisonHelper);
    await link(stand, join(poisonHelper, "cmd.exe"));
    await copyFile(
      join(process.env.SystemRoot, "System32", "whoami.exe"),
      join(poisonHelper, "powershell.exe"),
    );

    const driver = join(root, "driver.mjs");
    await writeFile(
      driver,
      `import { once } from "node:events";
import { exec, execBounded } from ${JSON.stringify(pathToFileURL(source("lib/exec.mjs")).href)};
import { holdSleepAssertion } from ${JSON.stringify(
        pathToFileURL(source("lib/sleep-assertion.mjs")).href,
      )};
import { protectProgramLookup, withCallerLookup } from ${JSON.stringify(
        pathToFileURL(source("lib/program-lookup.mjs")).href,
      )};
const poison = ${JSON.stringify(poison)};
protectProgramLookup();
const ran = {};
for (const form of ${JSON.stringify(forms)}) {
  for (const name of ${JSON.stringify(names)}) {
    ran[form + " " + name] = (await exec(name, [], { cwd: poison[form] })).stdout;
  }
}
ran.userCommand = (await withCallerLookup(() => execBounded("git", [], { cwd: poison.exe }))).stdout;
process.env.NoDefaultCurrentDirectoryInExePath = "caller";
ran.changed = (await withCallerLookup(() => execBounded(process.execPath, ["-p",
  "JSON.stringify([process.env.NoDefaultCurrentDirectoryInExePath, process.env.AGENT_LOOP_SET_NO_CWD ?? null])",
]))).stdout;
process.env.NoDefaultCurrentDirectoryInExePath = "1";
process.chdir(${JSON.stringify(poisonHelper)});
const helper = holdSleepAssertion();
helper.ref();
ran.helper = (await once(helper, "exit"))[0];
process.stdout.write("\\n" + JSON.stringify(ran));\n`,
    );

    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([name]) => ![...BOTH, "PATH", "NODE_OPTIONS"].includes(name.toUpperCase()),
      ),
    );
    Object.assign(env, {
      PATH: `${bin};${join(process.env.SystemRoot, "System32")}`,
      NODE_OPTIONS: `--require "${preload.replaceAll("\\", "/")}"`,
      AL_RAN_LOG: log,
      AGENT_LOOP_RUNS_ROOT: join(root, "runs"),
    });
    const node = (args, cwd) =>
      promisify(execFile)(process.execPath, args, { cwd, env }).catch((error) => error);
    // The directory name, so a short and a long form of the temporary path compare equal. `PATHEXT`
    // can give an extension in upper case.
    const from = (file) =>
      `${basename(dirname(file.trim()))}/${basename(file.trim())}`.toLowerCase();

    // The log lines of the starts share stdout, so the result is the last line.
    const ran = JSON.parse((await node([driver], poison.exe)).stdout.split("\n").at(-1));
    const userCommand = from(ran.userCommand);
    const { helper, changed } = ran;
    delete ran.userCommand;
    delete ran.changed;
    delete ran.helper;
    expect(helper).toBe(9);
    expect(JSON.parse(changed)).toEqual(["caller", null]);
    expect(Object.values(ran).map(from)).toEqual(
      forms.flatMap(() => names.map((name) => `bin/${name}.exe`)),
    );
    expect(userCommand).toBe("poison-exe/git.exe");

    await writeFile(log, "");
    await node([source("entrypoints/copilot.mjs"), "task"], poison.cmd);
    expect((await readFile(log, "utf8")).trim().split(/\r?\n/).map(from)).toEqual([
      "bin/copilot.cmd",
    ]);

    await writeFile(log, "");
    const roles = ["--orchestrator", "--worker", "--reviewer"].flatMap((flag) => [flag, "claude"]);
    await node([source("cli.mjs"), ...roles, "--task", "t", "--cwd", poison.exe], poison.exe);
    const cliRan = (await readFile(log, "utf8")).trim().split(/\r?\n/).map(from);
    expect(cliRan).toContain("bin/git.exe");
    expect(cliRan.filter((file) => !file.startsWith("bin/"))).toEqual([]);
  },
);
