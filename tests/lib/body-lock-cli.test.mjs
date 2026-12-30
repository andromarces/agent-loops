import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { existsSync } from "node:fs";
import { link, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { PassThrough } from "node:stream";
import { buffer } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { removePath, trackedTempDir } from "../fs-helpers.mjs";
import { bodyLockFile } from "../../src/lib/body-lock.mjs";
import { bodyLockLogFile } from "../../src/lib/body-lock-log.mjs";
import { setLogsToStderr } from "../../src/lib/log.mjs";
import { appendSharedBody, parseBodyLockArgs, runBodyLock } from "../../src/lib/body-lock-cli.mjs";
import { printInChild, runBodyDiff } from "../../src/lib/body-diff-cli.mjs";

// Gates body-file writes and temporary removals, so tests can model a cancel or cleanup failure.
const fsGate = vi.hoisted(() => ({ writeFile: null, rm: null, stat: null }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    writeFile: async (...args) => {
      if (fsGate.writeFile && String(args[0]).includes("agent-loop-body-append-")) {
        await fsGate.writeFile();
      }
      return real.writeFile(...args);
    },
    rm: async (...args) => {
      if (fsGate.rm && String(args[0]).includes("agent-loop-body-append-")) {
        await fsGate.rm();
      }
      return real.rm(...args);
    },
    stat: async (...args) => {
      if (fsGate.stat) return fsGate.stat();
      return real.stat(...args);
    },
  };
});

const CLI = fileURLToPath(new URL("../../src/cli.mjs", import.meta.url));
const BODY_LOCK_MODULE = new URL("../../src/lib/body-lock.mjs", import.meta.url).href;
const ENV = ["AGENT_LOOP_BODY_LOCKS_ROOT", "AGENT_LOOP_BODY_LOCK_WAIT"];
// Replace options that select the direct print on every host.
const DIRECT_PRINT = { platform: "linux" };
const dirs = [];
let savedEnv;
beforeEach(() => {
  savedEnv = Object.fromEntries(ENV.map((name) => [name, process.env[name]]));
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fsGate.writeFile = null;
  fsGate.rm = null;
  fsGate.stat = null;
  setLogsToStderr(false);
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  for (const dir of dirs.splice(0)) {
    await removePath(dir);
  }
});

async function setup() {
  const cwd = await trackedTempDir("body-lock-cli-", dirs);
  const root = join(cwd, "locks");
  await mkdir(root, { recursive: true });
  for (const name of ENV) delete process.env[name];
  process.env.AGENT_LOOP_BODY_LOCKS_ROOT = root;
  return { cwd, root };
}

// A body lock held by this live process, so a call cannot take it.
async function holdLiveLock(repo, number) {
  await writeFile(
    bodyLockFile(repo, number),
    JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), nonce: "live" }),
    "utf8",
  );
}

// Returns the usage error that `run` throws, so a test checks its flag and message.
function usageRefusal(run) {
  try {
    run();
  } catch (err) {
    return err;
  }
  throw new Error("expected a usage refusal");
}

// Usefulness: acceptance (#2185) — the parser names one repository and number and keeps the two
// command forms of the test-slot wrapper, so a body edit runs through the same call on either shell.
test("the parser takes one repository and number and both command forms", () => {
  expect(
    parseBodyLockArgs(["--repo", "owner/repo", "--number", "7", "--", "node", "edit.mjs"], {}),
  ).toEqual({
    repo: "owner/repo",
    number: 7,
    waitSeconds: 300,
    command: "node",
    args: ["edit.mjs"],
  });
  expect(
    parseBodyLockArgs(["--repo=owner/repo", "--number=7", "--wait=5", "--", "run"], {}),
  ).toEqual({
    repo: "owner/repo",
    number: 7,
    waitSeconds: 5,
    command: "run",
  });
});

// Usefulness: acceptance (#2185) — a missing repository or number, a non-numeric number, and a
// missing command are usage errors, so a typo never writes a body under no lock.
test("a missing or invalid repository, number, or command is a usage error", () => {
  for (const argv of [
    ["--number", "7", "--", "run"],
    ["--repo", "owner/repo", "--", "run"],
    ["--repo", "owner/repo", "--number", "seven", "--", "run"],
    ["--repo", "owner/repo", "--number", "0", "--", "run"],
    ["--repo", "owner/repo", "--number", "7"],
    ["--repo", "owner/repo", "--number", "7", "--"],
  ]) {
    expect(usageRefusal(() => parseBodyLockArgs(argv, {})).usage, argv.join(" ")).toBe(true);
  }
});

// Usefulness: acceptance (#2185) — the help states that no attempt starts at or after the bound,
// that one attempt in progress can finish past it, and that the command never runs after a timeout.
test("the body-lock help states the wait bound rule", async () => {
  const logs = [];
  vi.spyOn(console, "log").mockImplementation((line) => logs.push(String(line)));
  expect(await runBodyLock(["--help"])).toBe(0);
  const help = logs.join(" ").replace(/\s+/g, " ");
  expect(help).toMatch(/no attempt starts at or after the bound/i);
  expect(help).toMatch(/one attempt in progress can finish past it/i);
  expect(help).toMatch(/command never runs after a timeout/i);
  expect(help).not.toMatch(/longest wait/i);
});

// Usefulness: acceptance (#2185) — an invalid wait environment value is refused only when no flag
// replaces it, as the test slot reads its own bound, so one bad variable never blocks a valid call.
test("a valid --wait wins over an invalid environment value", () => {
  const env = { AGENT_LOOP_BODY_LOCK_WAIT: "soon" };
  expect(
    parseBodyLockArgs(["--repo", "o/r", "--number", "7", "--wait", "5", "--", "run"], env),
  ).toMatchObject({ waitSeconds: 5 });
  expect(
    usageRefusal(() => parseBodyLockArgs(["--repo", "o/r", "--number", "7", "--", "run"], env))
      .message,
  ).toBe('AGENT_LOOP_BODY_LOCK_WAIT must be a number of seconds of 0 or more, got "soon".');
});

// Usefulness: acceptance (#2185) — at the wait bound the command does not run, the wrapper exits
// 75, and the held lock stays with its owner.
// In process: the lock holder and the mark file are the whole outcome.
test("at the wait bound the command does not run and the wrapper exits 75", async () => {
  const ctx = await setup();
  await holdLiveLock("owner/repo", 7);
  const mark = join(ctx.cwd, "mark");
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const code = await runBodyLock([
    "--repo",
    "owner/repo",
    "--number",
    "7",
    "--wait",
    "0.05",
    "--",
    process.execPath,
    "-e",
    "require('fs').writeFileSync(process.argv[1], 'x')",
    mark,
  ]);
  expect(code).toBe(75);
  expect(errors.mock.calls.flat().join("\n")).toMatch(/no body lock/i);
  expect(existsSync(mark)).toBe(false);
  expect(JSON.parse(await readFile(bodyLockFile("owner/repo", 7), "utf8")).nonce).toBe("live");
}, 30_000);

// Usefulness: acceptance (#2194) — stdin piped to the wrapper reaches the wrapped command byte for
// byte in both command forms, so a body edit that reads `--body-file -` never writes an empty body.
// Process: the wrapper and the wrapped command are real processes, and a payload past one pipe
// buffer catches a zero-byte or partial forward.
test("piped stdin reaches the wrapped command in both command forms", async () => {
  const ctx = await setup();
  const script = join(ctx.cwd, "echo-stdin.mjs");
  await writeFile(script, "process.stdin.pipe(process.stdout);\n", "utf8");
  const payload = Buffer.from(
    Array.from({ length: 4000 }, (_, index) => `line ${index} ${"x".repeat(40)}`).join("\n") + "\n",
    "utf8",
  );
  const run = (commandArgs) =>
    new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [
          CLI,
          "body-lock",
          "--repo",
          "owner/repo",
          "--number",
          "7",
          "--wait",
          "10",
          "--",
          ...commandArgs,
        ],
        { cwd: ctx.cwd, env: { ...process.env }, stdio: ["pipe", "pipe", "pipe"] },
      );
      const chunks = [];
      let stderr = "";
      child.stdout.on("data", (chunk) => chunks.push(chunk));
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
      });
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, stdout: Buffer.concat(chunks), stderr }));
      // The wrapper can end before the write finishes when it drops stdin, so the test ignores EPIPE.
      child.stdin.on("error", () => {});
      child.stdin.end(payload);
    });
  const argvRun = await run([process.execPath, script]);
  expect(argvRun.code, argvRun.stderr).toBe(0);
  expect(argvRun.stdout.equals(payload)).toBe(true);
  const shellRun = await run([`"${process.execPath}" "${script}"`]);
  expect(shellRun.code, shellRun.stderr).toBe(0);
  expect(shellRun.stdout.equals(payload)).toBe(true);
}, 60_000);

// Usefulness: acceptance (#2185) — the wrapper holds the lock while its command runs, so the
// command can read the body, edit, write, and re-read with no other loop in between.
// Process: the command is a separate process that observes the lock held by the wrapper.
test("the CLI holds the lock while its command runs", async () => {
  const ctx = await setup();
  await writeFile(
    join(ctx.cwd, "held-check.mjs"),
    `import { holdBodyLock } from ${JSON.stringify(BODY_LOCK_MODULE)};
const lock = await holdBodyLock({
  repo: "owner/repo",
  number: 7,
  waitSeconds: 0,
  signal: new AbortController().signal,
});
if (lock) {
  await lock.release();
  process.exit(8);
}
process.exit(7);
`,
    "utf8",
  );
  const child = spawn(
    process.execPath,
    [
      CLI,
      "body-lock",
      "--repo",
      "owner/repo",
      "--number",
      "7",
      "--wait",
      "10",
      "--",
      process.execPath,
      "held-check.mjs",
    ],
    { cwd: ctx.cwd, env: { ...process.env }, stdio: ["ignore", "pipe", "pipe"] },
  );
  child.stdout.resume();
  child.stderr.resume();
  const code = await new Promise((resolve) => child.on("close", resolve));
  expect(code).toBe(7);
  expect(existsSync(bodyLockFile("owner/repo", 7))).toBe(false);
}, 30_000);

// Usefulness: acceptance (#2268) — an operator must find the event log and know its format from
// the help alone, so a later clash can be traced without reading the source.
test("the body-lock help names the event log location, format, and events", async () => {
  const logs = [];
  vi.spyOn(console, "log").mockImplementation((line) => logs.push(String(line)));
  expect(await runBodyLock(["--help"])).toBe(0);
  const help = logs.join(" ").replace(/\s+/g, " ");
  expect(help).toMatch(/\.events\.log/);
  expect(help).toMatch(/one JSON line per event/i);
  for (const event of [
    "acquired",
    "releasing",
    "released",
    "release-failed",
    "release-refused",
    "stale-owner-removing",
    "wait-bound-reached",
  ]) {
    expect(help).toContain(`"${event}"`);
  }
  expect(help).toMatch(/rotates once/i);
  expect(help).toMatch(/only on a write made while the holder holds the lock/i);
  expect(help).toMatch(/no body text, no command text/i);
  expect(help).toMatch(/delay the lock by one append/i);
  expect(help).toMatch(/reason/i);
  expect(help).toMatch(/missing line is not evidence/i);
  expect(help).toMatch(/grow it past 1 MiB/i);
});

// Usefulness: acceptance #2280 — the help alone names the append form, its line and body-kind
// arguments, and the no-command rule, so an operator can use it without reading the source.
test("the body-lock help names the append form", async () => {
  const logs = [];
  vi.spyOn(console, "log").mockImplementation((line) => logs.push(String(line)));
  expect(await runBodyLock(["--help"])).toBe(0);
  const help = logs.join(" ").replace(/\s+/g, " ");
  expect(help).toContain("--append <line>");
  expect(help).toContain("--append-file <path>");
  expect(help).toMatch(/holds shell characters/i);
  expect(help).toMatch(/write the lines to a file/i);
  expect(help).toMatch(/every row is literal text/i);
  expect(help).toMatch(/even a row such as --kind/i);
  expect(help).toMatch(/one final line ending adds no row/i);
  expect(help).toContain("--kind issue|pr");
  expect(help).toMatch(/append form/i);
  // Issue #2540: the help states the separator rule and the remaining empty-row refusals.
  expect(help).toMatch(/an empty row is a separator/i);
  expect(help).toMatch(/written only with the next non-empty row/i);
  expect(help).toMatch(/no second blank line/i);
  expect(help).toMatch(/every non-empty row is already present it writes nothing/i);
  expect(help).toMatch(/an empty row with no non-empty row directly after it/i);
  expect(help).toMatch(/takes no command after --/i);
  expect(help).toMatch(/cancel[^.]*130/i);
  expect(help).toMatch(/write that already ran can stay/i);
});

// Usefulness: acceptance #2723 — the body-lock help names the read and replace forms and their contract.
test("the body-lock help names the read and replace forms", async () => {
  const logs = [];
  vi.spyOn(console, "log").mockImplementation((line) => logs.push(String(line)));
  expect(await runBodyLock(["--help"])).toBe(0);
  const help = logs.join(" ").replace(/\s+/g, " ");
  expect(help).toContain("--read <file>");
  expect(help).toContain("--replace <first file> <edited file>");
  expect(help).toMatch(/mutually exclusive/i);
  expect(help).toMatch(/replaces an existing file, as a shell redirect does/i);
  expect(help).toMatch(/no added line break/i);
  expect(help).toMatch(/body-diff format/i);
  expect(help).toMatch(
    /writes the first body back only when CRLF and final line breaks normalize equal/i,
  );
  expect(help).toMatch(/failed restore write is reported and never claims a restore/i);
  expect(help).toMatch(/failed diff print writes nothing and exits 1/i);
  expect(help).toMatch(/read and replace forms are separate calls/i);
});

// Usefulness: #2357 — the help states that the command form accepts --kind and does not use
// it, and shows the optional flag on both command usage lines, so a reader keeps the flag on a
// script call. In process: the existing help tests do not cover this statement.
test("the body-lock help states the command form accepts --kind", async () => {
  const logs = [];
  vi.spyOn(console, "log").mockImplementation((line) => logs.push(String(line)));
  expect(await runBodyLock(["--help"])).toBe(0);
  const help = logs.join(" ").replace(/\s+/g, " ");
  expect(help).toMatch(/command form accepts the flag and does not use it/i);
  expect(help.split("[--kind issue|pr]").length - 1).toBeGreaterThanOrEqual(3);
});

// A fake gh keeps one body in memory and records every call.
// A view override replaces that call's result.
// An edit override mutates the body that the body file wrote.
// An edit result override models a failed edit result.
function fakeGh(initialBody, { views = [], edits = [], editResults = [] } = {}) {
  const calls = [];
  const written = [];
  let body = initialBody;
  let viewIndex = 0;
  let editIndex = 0;
  const gh = async (args) => {
    calls.push([...args]);
    if (args[1] === "view") {
      const override = views[viewIndex++];
      if (override) return override;
      return { status: 0, stdout: JSON.stringify({ body }), stderr: "" };
    }
    if (args[1] === "edit") {
      const index = editIndex++;
      const override = editResults[index];
      if (override) return override;
      const file = args[args.indexOf("--body-file") + 1];
      const raw = await readFile(file);
      written.push(raw);
      body = raw.toString("utf8");
      const change = edits[index];
      if (change) body = change(body);
      return { status: 0, stdout: "", stderr: "" };
    }
    throw new Error(`unexpected gh ${args.join(" ")}`);
  };
  return {
    gh,
    calls,
    body: () => body,
    written: () => written,
    editCalls: () => calls.filter((call) => call[1] === "edit"),
  };
}

function captureErrors() {
  const lines = [];
  const record = (chunk) => lines.push(String(chunk));
  vi.spyOn(console, "error").mockImplementation(record);
  vi.spyOn(console, "log").mockImplementation(record);
  return lines;
}

const APPEND_OPTIONS = { repo: "owner/repo", number: 7, kind: "issue", lines: ["added"] };

// Usefulness: acceptance #2280 — the CLI append form edits the body under the same call that holds
// the lock, so no worker script runs between the read and the write.
test("the append form reads, writes, and verifies under the lock", async () => {
  await setup();
  const { gh, body, editCalls } = fakeGh("kept\n");
  const code = await runBodyLock(["--repo", "owner/repo", "--number", "7", "--append", "added"], {
    gh,
  });
  expect(code).toBe(0);
  expect(body()).toBe("kept\nadded\n");
  expect(editCalls()).toHaveLength(1);
  expect(existsSync(bodyLockFile("owner/repo", 7))).toBe(false);
});

// Usefulness: acceptance #2280 — a pull request body uses the pr verbs, so an append to a pull
// request never reads or writes it through the issue endpoint.
test("a pull request append uses the pr verbs", async () => {
  const { gh, calls, body } = fakeGh("kept\n");
  const result = await appendSharedBody({ ...APPEND_OPTIONS, kind: "pr", gh });
  expect(result.ok).toBe(true);
  expect(calls.map((call) => call[0])).toEqual(["pr", "pr", "pr"]);
  expect(body()).toBe("kept\nadded\n");
});

// Usefulness: acceptance #2280 — the parser names the appended lines and the body kind, so the
// append mode never has to guess which gh verb reads the body it may write.
test("the parser takes the append lines and the body kind", () => {
  expect(
    parseBodyLockArgs(
      ["--repo", "owner/repo", "--number", "7", "--append", "one", "--append=two"],
      {},
    ),
  ).toEqual({
    repo: "owner/repo",
    number: 7,
    waitSeconds: 300,
    append: ["one", "two"],
    kind: "issue",
  });
  expect(
    parseBodyLockArgs(
      ["--repo", "owner/repo", "--number", "7", "--kind", "pr", "--append", "one"],
      {},
    ),
  ).toMatchObject({ append: ["one"], kind: "pr" });
});

// Usefulness: #2357 — the script forms accept a valid --kind and ignore it, so a caller that
// adds the flag to every body-lock call runs its command instead of a usage error. In process:
// parsing starts no process, and no other test covers --kind on a script form.
test("the script forms accept a valid --kind and ignore it", () => {
  const shell = ["--repo", "owner/repo", "--number", "7", "--", "node edit.mjs"];
  const vector = ["--repo", "owner/repo", "--number", "7", "--", "node", "edit.mjs"];
  for (const [without, withKind] of [
    [shell, ["--repo", "owner/repo", "--number", "7", "--kind", "issue", "--", "node edit.mjs"]],
    [shell, ["--repo", "owner/repo", "--number", "7", "--kind=pr", "--", "node edit.mjs"]],
    [vector, ["--repo", "owner/repo", "--number", "7", "--kind", "pr", "--", "node", "edit.mjs"]],
    [vector, ["--repo", "owner/repo", "--number", "7", "--kind=issue", "--", "node", "edit.mjs"]],
  ]) {
    expect(parseBodyLockArgs(withKind, {})).toEqual(parseBodyLockArgs(without, {}));
  }
});

// Usefulness: #2357 — an invalid --kind on the script form keeps the existing usage error and
// exit 64 without running the command, and --kind with no command keeps the pass-the-command
// error, so a bad value never runs under a guessed body kind.
test("an invalid --kind on the script form is a usage error and runs no command", async () => {
  const invalid = usageRefusal(() =>
    parseBodyLockArgs(
      ["--repo", "owner/repo", "--number", "7", "--kind", "issue-body", "--", "run"],
      {},
    ),
  );
  expect(invalid.usage).toBe(true);
  expect(invalid.message).toBe('--kind must be issue or pr, got "issue-body".');
  const noCommand = usageRefusal(() =>
    parseBodyLockArgs(["--repo", "owner/repo", "--number", "7", "--kind", "pr"], {}),
  );
  expect(noCommand.usage).toBe(true);
  expect(noCommand.message).toBe(
    'Pass the command as one quoted argument, or as two or more arguments after "--" that run without a shell.',
  );
  const ctx = await setup();
  const mark = join(ctx.cwd, "mark");
  const errors = captureErrors();
  const code = await runBodyLock([
    "--repo",
    "owner/repo",
    "--number",
    "7",
    "--kind",
    "issue-body",
    "--",
    process.execPath,
    "-e",
    "require('fs').writeFileSync(process.argv[1], 'x')",
    mark,
  ]);
  expect(code).toBe(64);
  expect(existsSync(mark)).toBe(false);
  expect(errors.join(" ")).toContain('--kind must be issue or pr, got "issue-body".');
});

// Usefulness: #2357 — a real command runs through runBodyLock with --kind, creates its mark
// file, and exits 0, so the ignored flag does not stop the wrapped work.
// Process: one wrapped command process for the whole test.
test("a command runs through runBodyLock with --kind", async () => {
  const ctx = await setup();
  const mark = join(ctx.cwd, "mark");
  const code = await runBodyLock([
    "--repo",
    "owner/repo",
    "--number",
    "7",
    "--kind",
    "pr",
    "--",
    process.execPath,
    "-e",
    "require('fs').writeFileSync(process.argv[1], 'ran')",
    mark,
  ]);
  expect(code).toBe(0);
  expect(await readFile(mark, "utf8")).toBe("ran");
}, 30_000);

// Usefulness: acceptance #2280 — a missing append value, a known command flag in the value slot,
// and an empty value are refused before any read, so `--append --help` cannot edit a body.
test("an append value that is a flag or empty is a usage error", async () => {
  for (const argv of [
    ["--repo", "owner/repo", "--number", "7", "--append", "--help"],
    ["--repo", "owner/repo", "--number", "7", "--append", "-h"],
    ["--repo", "owner/repo", "--number", "7", "--append", "--repo"],
    ["--repo", "owner/repo", "--number", "7", "--append", "--number"],
    ["--repo", "owner/repo", "--number", "7", "--append", "--wait"],
    ["--repo", "owner/repo", "--number", "7", "--append", "--kind"],
    ["--repo", "owner/repo", "--number", "7", "--append", "--append-file"],
    ["--repo", "owner/repo", "--number", "7", "--append", "--append-file=x"],
    ["--repo", "owner/repo", "--number", "7", "--append", "--"],
    ["--repo", "owner/repo", "--number", "7", "--append", ""],
    ["--repo", "owner/repo", "--number", "7", "--append", "one", "--"],
  ]) {
    expect(usageRefusal(() => parseBodyLockArgs(argv, {})).usage, argv.join(" ")).toBe(true);
  }
  expect(
    parseBodyLockArgs(["--repo", "owner/repo", "--number", "7", "--append", "- item"], {}),
  ).toMatchObject({ append: ["- item"] });
  const calls = [];
  const code = await runBodyLock(["--repo", "owner/repo", "--number", "7", "--append", "--help"], {
    gh: async (args) => {
      calls.push(args);
      return { status: 0, stdout: JSON.stringify({ body: "kept\n" }), stderr: "" };
    },
  });
  expect(code).toBe(64);
  expect(calls).toEqual([]);
});

// Usefulness: acceptance #2280 — a SIGINT while the append holds the lock ends the append with the
// documented cancel exit, releases the lock, and makes no edit, so a canceled append never reports
// success.
test("a canceled append releases the lock and exits 130", async () => {
  await setup();
  const calls = [];
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let started;
  const start = new Promise((resolve) => {
    started = resolve;
  });
  const gh = async (args) => {
    calls.push([...args]);
    if (args[1] === "view") {
      started();
      await gate;
      return { status: 0, stdout: JSON.stringify({ body: "kept\n" }), stderr: "" };
    }
    throw new Error("the append wrote after the cancel");
  };
  const errors = captureErrors();
  const run = runBodyLock(["--repo", "owner/repo", "--number", "7", "--append", "added"], { gh });
  await start;
  process.emit("SIGINT", "SIGINT");
  release();
  expect(await run).toBe(130);
  expect(calls.filter((call) => call[1] === "edit")).toHaveLength(0);
  expect(existsSync(bodyLockFile("owner/repo", 7))).toBe(false);
  expect(errors.join(" ")).not.toMatch(/finished for/i);
});

// Usefulness: acceptance #2280 — a bad append argument is refused before any read, so a typo
// cannot write a body and cannot fail after a read that a concurrent writer might race.
test("a bad append argument is a usage error before any read", async () => {
  for (const argv of [
    ["--repo", "owner/repo", "--number", "7", "--append"],
    ["--repo", "owner/repo", "--number", "7", "--append", "one", "--", "run"],
    ["--repo", "owner/repo", "--number", "7", "--append", "one", "--kind", "issue-body"],
    ["--repo", "owner/repo", "--number", "7", "--append", "one\ntwo"],
    ["--repo", "owner/repo", "--number", "7", "--append", "one\rtwo"],
  ]) {
    expect(usageRefusal(() => parseBodyLockArgs(argv, {})).usage, argv.join(" ")).toBe(true);
  }
  const calls = [];
  const code = await runBodyLock(["--repo", "owner/repo", "--number", "7", "--append"], {
    gh: async (args) => {
      calls.push(args);
      return { status: 0, stdout: JSON.stringify({ body: "" }), stderr: "" };
    },
  });
  expect(code).toBe(64);
  expect(calls).toEqual([]);
});

// Usefulness: acceptance #2280 — a failed first read writes nothing, so an append never runs on a
// body that gh could not deliver.
test("a failed append read writes nothing", async () => {
  const { gh, editCalls } = fakeGh("old\n", {
    views: [{ status: 1, stdout: "", stderr: "boom" }],
  });
  const errors = captureErrors();
  const result = await appendSharedBody({ ...APPEND_OPTIONS, gh });
  expect(result.ok).toBe(false);
  expect(editCalls()).toHaveLength(0);
  expect(errors.join(" ")).toMatch(/append read failed/i);
});

// Usefulness: acceptance #2280 — an empty first read writes nothing, so no append turns an empty
// reply into a body that drops every existing line.
test("an empty append read writes nothing", async () => {
  const { gh, editCalls } = fakeGh("", {
    views: [{ status: 0, stdout: JSON.stringify({ body: "" }), stderr: "" }],
  });
  const errors = captureErrors();
  const result = await appendSharedBody({ ...APPEND_OPTIONS, gh });
  expect(result.ok).toBe(false);
  expect(editCalls()).toHaveLength(0);
  expect(errors.join(" ")).toMatch(/empty/i);
});

// Usefulness: acceptance #2280 — an unparseable first read writes nothing, so a gh diagnostic in
// the reply never becomes a body.
test("an unparseable append read writes nothing", async () => {
  const { gh, editCalls } = fakeGh("", {
    views: [{ status: 0, stdout: "not json", stderr: "" }],
  });
  const errors = captureErrors();
  const result = await appendSharedBody({ ...APPEND_OPTIONS, gh });
  expect(result.ok).toBe(false);
  expect(editCalls()).toHaveLength(0);
  expect(errors.join(" ")).toMatch(/parse/i);
});

// Usefulness: acceptance #2280 — a line that the body already holds makes no edit call, so a retry
// adds no duplicate and changes nothing.
test("an already-present append line writes nothing", async () => {
  const { gh, calls, editCalls } = fakeGh("kept\nadded\n");
  const result = await appendSharedBody({ ...APPEND_OPTIONS, gh });
  expect(result.ok).toBe(true);
  expect(calls).toHaveLength(1);
  expect(editCalls()).toHaveLength(0);
});

// Usefulness: acceptance #2280 — a line lost after the write is reported and restored from the
// valid re-read, so one append keeps the existing body.
test("a line lost after the write is reported and restored from the re-read", async () => {
  const { gh, body, editCalls } = fakeGh("kept\n", {
    edits: [(text) => text.replace("kept\n", "")],
  });
  const errors = captureErrors();
  const result = await appendSharedBody({ ...APPEND_OPTIONS, gh });
  expect(result.ok).toBe(true);
  expect(editCalls()).toHaveLength(2);
  expect(body()).toBe("added\nkept\n");
  expect(errors.join(" ")).toMatch(/missing/i);
  expect(errors.join(" ")).toMatch(/first read/i);
  expect(errors.join(" ")).toMatch(/restored/i);
});

// Usefulness: acceptance #2280 — a SIGINT that lands during the append body-file preparation
// starts no edit call, exits 130, and logs no success or finished line.
test("a cancel during the write body file starts no edit", async () => {
  await setup();
  const ctx = fakeGh("kept\n");
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let started;
  const start = new Promise((resolve) => {
    started = resolve;
  });
  fsGate.writeFile = async () => {
    started();
    await gate;
  };
  const logs = captureErrors();
  const run = runBodyLock(["--repo", "owner/repo", "--number", "7", "--append", "added"], {
    gh: ctx.gh,
  });
  await start;
  process.emit("SIGINT", "SIGINT");
  release();
  expect(await run).toBe(130);
  expect(ctx.calls).toHaveLength(1);
  expect(ctx.editCalls()).toHaveLength(0);
  expect(logs.join(" ")).not.toMatch(/body append (?:wrote|finished)/i);
  expect(existsSync(bodyLockFile("owner/repo", 7))).toBe(false);
});

// Usefulness: acceptance #2280 — a SIGINT that lands during the restore body-file preparation
// starts no restore edit call, exits 130, and logs no finished line.
test("a cancel during the restore body file starts no edit", async () => {
  await setup();
  const ctx = fakeGh("kept\n", {
    edits: [(text) => text.replace("kept\n", "")],
  });
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let started;
  const start = new Promise((resolve) => {
    started = resolve;
  });
  let writes = 0;
  fsGate.writeFile = async () => {
    writes++;
    if (writes === 2) {
      started();
      await gate;
    }
  };
  const logs = captureErrors();
  const run = runBodyLock(["--repo", "owner/repo", "--number", "7", "--append", "added"], {
    gh: ctx.gh,
  });
  await start;
  process.emit("SIGINT", "SIGINT");
  release();
  expect(await run).toBe(130);
  expect(ctx.calls).toHaveLength(3);
  expect(ctx.editCalls()).toHaveLength(1);
  expect(logs.join(" ")).not.toMatch(/body append finished/i);
  expect(existsSync(bodyLockFile("owner/repo", 7))).toBe(false);
});

// A fake gh that gates one call until the test releases it, so a SIGINT can arrive while that
// call is in flight. The body follows the same edit path as fakeGh.
function gatedGh(initialBody, { gateCall, edits = [] } = {}) {
  const calls = [];
  let body = initialBody;
  let editIndex = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let started;
  const start = new Promise((resolve) => {
    started = resolve;
  });
  const gh = async (args) => {
    calls.push([...args]);
    if (calls.length === gateCall) {
      started();
      await gate;
    }
    if (args[1] === "view") {
      return { status: 0, stdout: JSON.stringify({ body }), stderr: "" };
    }
    if (args[1] === "edit") {
      const file = args[args.indexOf("--body-file") + 1];
      body = await readFile(file, "utf8");
      const change = edits[editIndex++];
      if (change) body = change(body);
      return { status: 0, stdout: "", stderr: "" };
    }
    throw new Error(`unexpected gh ${args.join(" ")}`);
  };
  return { gh, calls, body: () => body, start, release };
}

// Usefulness: acceptance #2280 — a SIGINT during the append write exits 130, makes no re-read,
// logs no success, and releases the lock. The write that already ran can stay.
test("a canceled append write exits 130 and makes no further call", async () => {
  await setup();
  const ctx = gatedGh("kept\n", { gateCall: 2 });
  const logs = captureErrors();
  const run = runBodyLock(["--repo", "owner/repo", "--number", "7", "--append", "added"], {
    gh: ctx.gh,
  });
  await ctx.start;
  process.emit("SIGINT", "SIGINT");
  ctx.release();
  expect(await run).toBe(130);
  expect(ctx.calls).toHaveLength(2);
  expect(ctx.body()).toBe("kept\nadded\n");
  expect(logs.join(" ")).not.toMatch(/body append (?:wrote|finished)/i);
  expect(existsSync(bodyLockFile("owner/repo", 7))).toBe(false);
});

// Usefulness: acceptance #2280 — a SIGINT during the re-read exits 130, starts no restore, logs no
// finished line, and releases the lock. The append write that already ran can stay.
test("a canceled append re-read exits 130 and starts no restore", async () => {
  await setup();
  const ctx = gatedGh("kept\n", { gateCall: 3 });
  const logs = captureErrors();
  const run = runBodyLock(["--repo", "owner/repo", "--number", "7", "--append", "added"], {
    gh: ctx.gh,
  });
  await ctx.start;
  process.emit("SIGINT", "SIGINT");
  ctx.release();
  expect(await run).toBe(130);
  expect(ctx.calls).toHaveLength(3);
  expect(ctx.body()).toBe("kept\nadded\n");
  expect(logs.join(" ")).not.toMatch(/body append finished/i);
  expect(existsSync(bodyLockFile("owner/repo", 7))).toBe(false);
});

// Usefulness: acceptance #2280 — a SIGINT during the restore write exits 130, logs no finished
// line, and releases the lock. The restore write that already ran can stay.
test("a canceled restore exits 130 and logs no finished line", async () => {
  await setup();
  const ctx = gatedGh("kept\n", {
    gateCall: 4,
    edits: [(text) => text.replace("kept\n", "")],
  });
  const logs = captureErrors();
  const run = runBodyLock(["--repo", "owner/repo", "--number", "7", "--append", "added"], {
    gh: ctx.gh,
  });
  await ctx.start;
  process.emit("SIGINT", "SIGINT");
  ctx.release();
  expect(await run).toBe(130);
  expect(ctx.calls).toHaveLength(4);
  expect(ctx.body()).toBe("added\nkept\n");
  expect(logs.join(" ")).not.toMatch(/body append finished/i);
  expect(existsSync(bodyLockFile("owner/repo", 7))).toBe(false);
});

// Usefulness: acceptance #2280 — a repeated line is verified by occurrence, so a re-read that
// lost one of two identical dividers restores the missing one.
test("a repeated line lost after the write is restored by occurrence", async () => {
  const { gh, body, editCalls } = fakeGh("---\nkept\n---\n", {
    edits: [(text) => text.replace("kept\n---\n", "kept\n")],
  });
  const errors = captureErrors();
  const result = await appendSharedBody({ ...APPEND_OPTIONS, gh });
  expect(result.ok).toBe(true);
  expect(editCalls()).toHaveLength(2);
  expect(
    body()
      .split("\n")
      .filter((line) => line === "---"),
  ).toHaveLength(2);
  expect(errors.join(" ")).toMatch(/line 3 of the first read/i);
});

// Usefulness: acceptance #2280 — every write of a CRLF body uses the first read's line ending, so
// a terminator-less re-read does not turn the restore into LF.
test("a CRLF body restores with CRLF after a terminator-less re-read", async () => {
  const { gh, body, editCalls } = fakeGh("kept\r\nold\r\n", {
    edits: [() => "kept"],
  });
  const result = await appendSharedBody({ ...APPEND_OPTIONS, gh });
  expect(result.ok).toBe(true);
  expect(editCalls()).toHaveLength(2);
  expect(body()).toBe("kept\r\nold\r\nadded");
  expect(body()).not.toMatch(/(?<!\r)\n/);
});

// Usefulness: issue #2560 — a restore that ends in a lost blank line brings the blank line back in
// every body form, and a restore that ends in a text line keeps its bytes.
test("a restore keeps a lost blank line with and without a final line ending", async () => {
  const cases = [
    {
      label: "one blank line",
      initial: "kept\n\nold\n",
      reread: "kept\nold\nadded",
      ended: "kept\nold\nadded\n\n",
      unended: "kept\nold\nadded\n\n",
    },
    {
      label: "lines that end in a blank line",
      initial: "kept\nlost\n\nold\n",
      reread: "kept\nold\nadded",
      ended: "kept\nold\nadded\nlost\n\n",
      unended: "kept\nold\nadded\nlost\n\n",
    },
    {
      label: "a text line",
      initial: "kept\nlost\n\nold\n",
      reread: "kept\n\nold\nadded",
      ended: "kept\n\nold\nadded\nlost\n",
      unended: "kept\n\nold\nadded\nlost",
    },
  ];
  for (const eol of ["\n", "\r\n"]) {
    const form = (text) => text.replaceAll("\n", eol);
    for (const { label, initial, reread, ended, unended } of cases) {
      for (const [final, expected] of [
        [eol, form(ended)],
        ["", form(unended)],
      ]) {
        const name = `${label} ${JSON.stringify({ eol, final })}`;
        const first = fakeGh(form(initial), { edits: [() => form(reread) + final] });
        captureErrors();
        const result = await appendSharedBody({ ...APPEND_OPTIONS, gh: first.gh });
        expect.soft(result, name).toMatchObject({ ok: true, restored: true });
        expect.soft(first.body(), name).toBe(expected);
        vi.restoreAllMocks();

        const restored = first.body();
        const check = fakeGh(form(initial), { edits: [() => restored] });
        const log = captureErrors();
        const checked = await appendSharedBody({ ...APPEND_OPTIONS, gh: check.gh });
        expect.soft(checked, name).toMatchObject({ ok: true, restored: false });
        expect.soft(check.editCalls(), name).toHaveLength(1);
        expect.soft(log.join("\n"), name).not.toContain("re-read is missing");
        vi.restoreAllMocks();
      }
    }
  }
});

// Usefulness: acceptance #2280 — the legacy command form keeps its exact diagnostic when it has no
// command, so an operator of `body-lock --` still learns how to pass one.
test("body-lock -- keeps the command-form diagnostic", () => {
  const commandForm =
    'Pass the command as one quoted argument, or as two or more arguments after "--" that run without a shell.';
  for (const argv of [
    ["--"],
    [],
    ["--repo", "owner/repo", "--number", "7", "--"],
    ["--repo", "owner/repo", "--number", "7"],
  ]) {
    expect(usageRefusal(() => parseBodyLockArgs(argv, {})).message, argv.join(" ")).toBe(
      commandForm,
    );
  }
});

// Usefulness: acceptance #2280 — a failed re-read restores nothing and writes nothing more, so a
// bad re-read never re-adds an item from an unknown body.
test("a failed append re-read writes nothing more", async () => {
  const { gh, body, editCalls } = fakeGh("kept\n", {
    views: [undefined, { status: 1, stdout: "", stderr: "boom" }],
  });
  const errors = captureErrors();
  const result = await appendSharedBody({ ...APPEND_OPTIONS, gh });
  expect(result.ok).toBe(false);
  expect(editCalls()).toHaveLength(1);
  expect(body()).toBe("kept\nadded\n");
  expect(errors.join(" ")).toMatch(/re-read failed/i);
});

// Usefulness: acceptance #2280 — an empty re-read restores nothing and writes nothing more, so a
// cut re-read cannot re-add the whole first body.
test("an empty append re-read writes nothing more", async () => {
  const { gh, body, editCalls } = fakeGh("kept\n", {
    views: [undefined, { status: 0, stdout: JSON.stringify({ body: "" }), stderr: "" }],
  });
  const errors = captureErrors();
  const result = await appendSharedBody({ ...APPEND_OPTIONS, gh });
  expect(result.ok).toBe(false);
  expect(editCalls()).toHaveLength(1);
  expect(body()).toBe("kept\nadded\n");
  expect(errors.join(" ")).toMatch(/re-read/i);
});

// Usefulness: acceptance #2280 — a CRLF body keeps CRLF and its existing lines unchanged, so the
// append does not rewrite the whole body with another line ending.
test("a CRLF body keeps CRLF and appends with CRLF", async () => {
  const { gh, body, editCalls } = fakeGh("kept\r\nsecond\r\n");
  const result = await appendSharedBody({ ...APPEND_OPTIONS, gh });
  expect(result.ok).toBe(true);
  expect(editCalls()).toHaveLength(1);
  expect(body()).toBe("kept\r\nsecond\r\nadded\r\n");
});

const appendFileArgv = (file, extra = []) => [
  "--repo",
  "owner/repo",
  "--number",
  "7",
  ...extra,
  "--append-file",
  file,
];

// Usefulness: issue #2367 — the parser selects the append form from --append-file alone, in both
// value forms, so a file-only call needs no --append line and keeps --kind and repo checks.
test("the parser selects the append form from --append-file alone", () => {
  expect(parseBodyLockArgs(appendFileArgv("lines.txt"), {})).toMatchObject({
    appendFile: "lines.txt",
    kind: "issue",
  });
  expect(
    parseBodyLockArgs(
      ["--repo", "owner/repo", "--number", "7", "--kind=pr", "--append-file=lines.txt"],
      {},
    ),
  ).toMatchObject({ appendFile: "lines.txt", kind: "pr" });
  expect(
    parseBodyLockArgs(["--repo", "owner/repo", "--number", "7", "--append", "one"], {}),
  ).toMatchObject({ append: ["one"] });
});

// Usefulness: issue #2367 — a second --append-file, a missing value, and an empty value are
// usage errors at parse time, so no file is read for a call that already fails.
test("a repeated, missing, or empty --append-file value is a usage error", () => {
  for (const argv of [
    ["--repo", "owner/repo", "--number", "7", "--append-file", "a.txt", "--append-file", "b.txt"],
    ["--repo", "owner/repo", "--number", "7", "--append-file"],
    ["--repo", "owner/repo", "--number", "7", "--append-file="],
    ["--repo", "owner/repo", "--number", "7", "--append-file", ""],
    ["--number", "7", "--append-file", "a.txt"],
    ["--repo", "owner/repo", "--append-file", "a.txt"],
    ["--repo", "owner/repo", "--number", "7", "--append-file", "a.txt", "--", "run"],
  ]) {
    expect(usageRefusal(() => parseBodyLockArgs(argv, {})).usage, argv.join(" ")).toBe(true);
  }
});

// Usefulness: issue #2367 — LF and CRLF rows append with and without a final line ending, and a
// leading byte order mark is dropped, so rows from an editor land exactly as written.
test("append-file rows append with LF, CRLF, no final ending, and a byte order mark", async () => {
  const ctx = await setup();
  const cases = [
    ["one\ntwo\n", "kept\none\ntwo\n"],
    ["one\ntwo", "kept\none\ntwo\n"],
    ["one\r\ntwo\r\n", "kept\none\ntwo\n"],
    ["one\r\ntwo", "kept\none\ntwo\n"],
  ];
  for (const [content, expected] of cases) {
    const file = join(ctx.cwd, "lines.txt");
    await writeFile(file, content, "utf8");
    const { gh, body } = fakeGh("kept\n");
    expect(await runBodyLock(appendFileArgv(file), { gh })).toBe(0);
    expect(body()).toBe(expected);
  }
  const bomFile = join(ctx.cwd, "bom.txt");
  await writeFile(
    bomFile,
    Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("bom-line\n")]),
  );
  const bom = fakeGh("kept\n");
  expect(await runBodyLock(appendFileArgv(bomFile), { gh: bom.gh })).toBe(0);
  expect(bom.body()).toBe("kept\nbom-line\n");
  // Usefulness: issue #2367 review - the decoder drops one leading mark only, so a second mark is row text and stays.
  const twoBomFile = join(ctx.cwd, "two-bom.txt");
  await writeFile(
    twoBomFile,
    Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf, 0xef, 0xbb, 0xbf]), Buffer.from("bom-line\n")]),
  );
  const twoBom = fakeGh("kept\n");
  expect(await runBodyLock(appendFileArgv(twoBomFile), { gh: twoBom.gh })).toBe(0);
  expect(twoBom.body()).toBe("kept\n\uFEFFbom-line\n");
});

// Usefulness: issue #2367 — rows that look like options stay literal lines, so a checklist that
// quotes a flag is appended unchanged instead of refused as a flag value.
test("append-file rows that look like options stay literal lines", async () => {
  const ctx = await setup();
  const file = join(ctx.cwd, "lines.txt");
  await writeFile(file, "--kind\n--help\n--\n", "utf8");
  const { gh, body } = fakeGh("kept\n");
  expect(await runBodyLock(appendFileArgv(file), { gh })).toBe(0);
  expect(body()).toBe("kept\n--kind\n--help\n--\n");
});

// Usefulness: issue #2367 — --append lines come before file rows whatever the argument order, so
// a combined call has one stable order.
test("append-file rows come after --append lines in any argument order", async () => {
  const ctx = await setup();
  const file = join(ctx.cwd, "lines.txt");
  await writeFile(file, "file-one\n", "utf8");
  for (const argv of [
    appendFileArgv(file, ["--append", "cli-one"]),
    ["--repo", "owner/repo", "--number", "7", "--append-file", file, "--append", "cli-one"],
  ]) {
    const { gh, body } = fakeGh("kept\n");
    expect(await runBodyLock(argv, { gh })).toBe(0);
    expect(body()).toBe("kept\ncli-one\nfile-one\n");
  }
});

// Usefulness: issue #2367 — a file whose rows are all present writes nothing, so a retry of a
// file append adds no duplicate.
test("an all-present append-file makes no write", async () => {
  const ctx = await setup();
  const file = join(ctx.cwd, "lines.txt");
  await writeFile(file, "added\n", "utf8");
  const { gh, calls, editCalls } = fakeGh("kept\nadded\n");
  expect(await runBodyLock(appendFileArgv(file), { gh })).toBe(0);
  expect(calls).toHaveLength(1);
  expect(editCalls()).toHaveLength(0);
});

const SECTION_FILE = "\n## From PR\n\n- [ ] New item.\n";

// Usefulness: issue #2540 — a blank row becomes one blank line in the body's own line ending, with
// and without a final line ending, and a second run with the same file writes nothing.
test("append-file empty rows give the section layout once", async () => {
  const ctx = await setup();
  const file = join(ctx.cwd, "lines.txt");
  await writeFile(file, SECTION_FILE, "utf8");
  for (const eol of ["\n", "\r\n"]) {
    for (const end of ["", eol]) {
      const label = JSON.stringify({ eol, end });
      const { gh, body, editCalls } = fakeGh(["- [x] a", "- [x] b"].join(eol) + end);
      expect(await runBodyLock(appendFileArgv(file), { gh }), label).toBe(0);
      expect(body(), label).toBe(
        ["- [x] a", "- [x] b", "", "## From PR", "", "- [ ] New item."].join(eol) + end,
      );
      expect(await runBodyLock(appendFileArgv(file), { gh }), label).toBe(0);
      expect(editCalls(), label).toHaveLength(1);
    }
  }
});

// Usefulness: issue #2540 — a separator goes only with its own written row and never adds a second
// blank line, so a partial retry and an already blank body end keep a clean layout.
test("an append separator is written only with its row and after a non-blank line", async () => {
  const cases = [
    ["body ends blank", "x\n\n", ["", "new"], "x\n\nnew\n"],
    ["body ends with spaces", "x\n  \n", ["", "new"], "x\n  \nnew\n"],
    ["appended row is blank", "x\n", ["  ", "", "new"], "x\n  \nnew\n"],
    ["heading present", "x\n## H\n", ["", "## H", "", "- item"], "x\n## H\n\n- item\n"],
    ["item present", "x\n- item\n", ["", "## H", "", "- item"], "x\n- item\n\n## H\n"],
    ["skipped row", "x\nold\n", ["", "old", "new"], "x\nold\nnew\n"],
    ["duplicate row", "x\n", ["a", "", "a", "b"], "x\na\nb\n"],
  ];
  for (const [label, initial, lines, expected] of cases) {
    const { gh, body } = fakeGh(initial);
    expect((await appendSharedBody({ ...APPEND_OPTIONS, lines, gh })).ok, label).toBe(true);
    expect(body(), label).toBe(expected);
  }
});

// Usefulness: issue #2540 — the first empty row of a file separates it from the --append lines, so
// a combined call keeps the blank line.
test("a leading empty file row separates the file rows from the --append lines", async () => {
  const ctx = await setup();
  const file = join(ctx.cwd, "lines.txt");
  await writeFile(file, "\nfile-one\n", "utf8");
  const { gh, body } = fakeGh("kept\n");
  expect(await runBodyLock(appendFileArgv(file, ["--append", "cli-one"]), { gh })).toBe(0);
  expect(body()).toBe("kept\ncli-one\n\nfile-one\n");
});

// Usefulness: issue #2540 — the re-read check covers the non-empty rows and the first read, so a
// lost row is restored and a lost separator alone causes no second write.
test("the re-read check restores a lost non-empty line and ignores a lost separator", async () => {
  const cases = [
    ["lost row", (text) => text.replace("## H\n", ""), "kept\n\n## H\n", 2, ["## H"]],
    ["lost separator", (text) => text.replace("\n\n", "\n"), "kept\n## H\n", 1, []],
    ["lost first line", (text) => text.replace("kept\n", ""), "\n## H\nkept\n", 2, ["first read"]],
  ];
  for (const [label, change, expected, edits, reported] of cases) {
    const { gh, body, editCalls } = fakeGh("kept\n", { edits: [change] });
    const errors = captureErrors();
    const result = await appendSharedBody({ ...APPEND_OPTIONS, lines: ["", "## H"], gh });
    expect(result, label).toMatchObject({ ok: true, missing: ["## H"], restored: edits === 2 });
    expect(body(), label).toBe(expected);
    expect(editCalls(), label).toHaveLength(edits);
    const log = errors.join(" ");
    if (reported.length === 0) expect(log, label).not.toMatch(/re-read is missing/);
    for (const text of reported) expect(log, label).toContain(text);
    vi.restoreAllMocks();
  }
});

// Usefulness: issue #2540 — the re-read is aligned with the written lines, so an appended separator
// is never taken for a lost blank line of the first read, nor the reverse, after one or more losses.
test("the first-read check leaves out the appended separators", async () => {
  const head = ["Intro", "", "## Earlier", "- last"];
  const short = ["Intro", "", "- old"];
  const section = ["", "## New"];
  const twoRows = ["", "## New", "", "- new"];
  const drop =
    (...pairs) =>
    (eol) =>
    (text) =>
      pairs.reduce(
        (result, [from, to]) => result.replace(from.replaceAll("|", eol), to.replaceAll("|", eol)),
        text,
      );
  const dropIntroBlank = drop(["Intro||", "Intro|"]);
  const dropBlankBeforeNew = drop(["||## New", "|## New"]);
  const cases = [
    {
      label: "original blank lost",
      initial: [...head, ""],
      lines: section,
      change: dropIntroBlank,
      expected: ["Intro", "## Earlier", "- last", "", "## New", "", ""],
      lost: [2],
    },
    {
      label: "separator lost",
      initial: [...head, ""],
      lines: section,
      change: dropBlankBeforeNew,
      expected: [...head, "## New", ""],
    },
    {
      label: "nothing lost",
      initial: [...head, ""],
      lines: section,
      change: drop(),
      expected: [...head, "", "## New", ""],
    },
    {
      label: "separator left out, original blank lost",
      initial: [...head, "", ""],
      lines: section,
      change: dropBlankBeforeNew,
      expected: [...head, "## New", "", ""],
      lost: [5],
    },
    {
      label: "no separator, original blank lost",
      initial: [...head, ""],
      lines: ["## New"],
      change: dropIntroBlank,
      expected: ["Intro", "## Earlier", "- last", "## New", "", ""],
      lost: [2],
    },
    {
      label: "original blank and appended row lost",
      initial: [...short, ""],
      lines: twoRows,
      change: drop(["Intro||", "Intro|"], ["## New|", ""]),
      expected: ["Intro", "- old", "", "", "- new", "", "## New", ""],
      lost: [2],
      rows: ["## New"],
    },
    {
      label: "first-read row and separator lost",
      initial: [...short, ""],
      lines: section,
      change: drop(["- old||", ""]),
      expected: ["Intro", "", "## New", "- old", ""],
      lost: [3],
    },
    {
      label: "whole append lost",
      initial: [...short, ""],
      lines: twoRows,
      change: (eol) => () => [...short, ""].join(eol),
      expected: [...short, "## New", "- new", ""],
      rows: ["## New", "- new"],
    },
    {
      label: "appended row lost, separator kept",
      initial: [...short, ""],
      lines: section,
      change: drop(["## New|", ""]),
      expected: [...short, "", "## New", ""],
      rows: ["## New"],
    },
    {
      label: "another writer added a blank line and a row",
      initial: [...short, ""],
      lines: section,
      change: (eol) => (text) => `${text}${eol}theirs${eol}`,
      expected: [...short, "", "## New", "", "theirs", ""],
    },
  ];
  for (const eol of ["\n", "\r\n"]) {
    for (const { label, initial, lines, change, expected, lost = [], rows = [] } of cases) {
      const name = `${label} ${JSON.stringify(eol)}`;
      const { gh, body, editCalls } = fakeGh(initial.join(eol), { edits: [change(eol)] });
      const errors = captureErrors();
      const result = await appendSharedBody({ ...APPEND_OPTIONS, lines, gh });
      const restored = lost.length + rows.length > 0;
      expect(result, name).toMatchObject({ ok: true, restored });
      expect(body(), name).toBe(expected.join(eol));
      expect(editCalls(), name).toHaveLength(restored ? 2 : 1);
      const log = errors.join("\n");
      expect(
        [...log.matchAll(/missing line (\d+) of the first read/g)].map((match) => Number(match[1])),
        name,
      ).toEqual(lost);
      expect(
        [...log.matchAll(/missing the appended line: (.*)/g)].map((match) => match[1].trimEnd()),
        name,
      ).toEqual(rows);
      vi.restoreAllMocks();
    }
  }
});

// Usefulness: issue #2592 — for each re-read below, pins the restored body, a recheck of that body
// with no report, and a repeated append with no write.
test("a restored blank line passes the recheck and a repeated append", async () => {
  const cases = [
    {
      label: "one blank line",
      initial: ["Intro", "", "Old"],
      reread: ["Intro", "## New", "Old"],
    },
    {
      label: "several blank lines",
      initial: ["A", "", "B", "", "C"],
      reread: ["A", "## New", "B", "", "C"],
    },
    {
      label: "row moved before a lost blank line",
      initial: ["Intro", "", "Old"],
      reread: ["## New", "Intro", "Old"],
    },
    {
      label: "two separators",
      initial: ["Intro", "", "Old"],
      reread: ["## New", "- new", "Intro", "Old"],
      lines: ["", "## New", "", "- new"],
    },
  ];
  for (const eol of ["\n", "\r\n"]) {
    for (const { label, initial, reread, lines = ["", "## New"] } of cases) {
      const name = `${label} ${JSON.stringify(eol)}`;
      const options = { ...APPEND_OPTIONS, lines };
      const restored = [...reread, ""].map((line) => `${line}${eol}`).join("");
      const first = fakeGh(initial.join(eol), { edits: [() => reread.join(eol)] });
      captureErrors();
      await appendSharedBody({ ...options, gh: first.gh });
      expect(first.body(), name).toBe(restored);
      vi.restoreAllMocks();

      const view = { status: 0, stdout: JSON.stringify({ body: restored }), stderr: "" };
      const recheck = fakeGh(initial.join(eol), { views: [null, view] });
      const errors = captureErrors();
      const result = await appendSharedBody({ ...options, gh: recheck.gh });
      expect(result, name).toMatchObject({ ok: true, restored: false });
      expect(recheck.editCalls(), name).toHaveLength(1);
      expect(errors.join("\n"), name).not.toMatch(/re-read is missing/);

      const again = fakeGh(restored);
      expect(await appendSharedBody({ ...options, gh: again.gh }), name).toMatchObject({
        ok: true,
        missing: [],
      });
      expect(again.editCalls(), name).toHaveLength(0);
      vi.restoreAllMocks();
    }
  }
});

// Usefulness: issue #2592 — for each re-read below, pins the first-read lines and the appended rows
// that the check reports as lost.
test("a lost blank line is reported when only an appended separator remains", async () => {
  const short = ["Intro", "", "Old"];
  const long = ["A", "", "B", "", "C"];
  const cases = [
    {
      label: "another line after the separator",
      initial: short,
      reread: ["Intro", "Old", "", "theirs", "## New"],
      lost: [2],
    },
    {
      label: "appended row lost too",
      initial: short,
      reread: ["Intro", "Old", ""],
      lost: [2],
      rows: ["## New"],
    },
    {
      label: "one of several blank lines lost",
      initial: long,
      reread: ["A", "B", "", "C", "", "## New"],
      lost: [4],
    },
    {
      label: "another blank line after the row",
      initial: short,
      reread: ["Intro", "Old", "", "## New", ""],
    },
    { label: "row moved up", initial: short, reread: ["Intro", "", "## New", "Old"] },
    {
      label: "row moved up, another line at the end",
      initial: short,
      reread: ["Intro", "## New", "Old", "", "theirs"],
      lost: [2],
    },
  ];
  for (const eol of ["\n", "\r\n"]) {
    for (const { label, initial, reread, lost = [], rows = [] } of cases) {
      const name = `${label} ${JSON.stringify(eol)}`;
      const text = (lines) => lines.map((line) => `${line}${eol}`).join("");
      const view = { status: 0, stdout: JSON.stringify({ body: text(reread) }), stderr: "" };
      const { gh, body, editCalls } = fakeGh(initial.join(eol), { views: [null, view] });
      const errors = captureErrors();
      await appendSharedBody({ ...APPEND_OPTIONS, lines: ["", "## New"], gh });
      const toRestore = [...lost.map(() => ""), ...rows];
      expect(editCalls(), name).toHaveLength(toRestore.length > 0 ? 2 : 1);
      if (toRestore.length > 0) expect(body(), name).toBe(text([...reread, ...toRestore]));
      const log = errors.join("\n");
      expect(
        [...log.matchAll(/missing line (\d+) of the first read/g)].map((match) => Number(match[1])),
        name,
      ).toEqual(lost);
      expect(
        [...log.matchAll(/missing the appended line: (.*)/g)].map((match) => match[1].trimEnd()),
        name,
      ).toEqual(rows);
      vi.restoreAllMocks();
    }
  }
});

// Usefulness: issue #2367 — each refused file is exit 64 before the lock and before any gh call,
// so a bad file never writes a body and never holds the lock.
test("each refused append-file is exit 64 with no gh call and no lock", async () => {
  const ctx = await setup();
  const write = async (name, content) => {
    const file = join(ctx.cwd, name);
    await writeFile(file, content);
    return file;
  };
  const cases = [
    ["missing", join(ctx.cwd, "no-such.txt")],
    ["directory", ctx.cwd],
    ["empty", await write("empty.txt", "")],
    ["bom-only", await write("bom.txt", Buffer.from([0xef, 0xbb, 0xbf]))],
    ["invalid-utf8", await write("bad.txt", Buffer.from([0x61, 0xff, 0x0a]))],
    ["two-empty-rows", await write("two-rows.txt", "one\n\n\ntwo\n")],
    ["two-leading-empty-rows", await write("leading.txt", "\n\ntwo\n")],
    ["trailing-empty-row", await write("trailing.txt", "one\n\n")],
    ["only-empty-rows", await write("only-rows.txt", "\n\n")],
    ["only-line-ending", await write("eol.txt", "\n")],
    ["bare-cr", await write("cr.txt", "one\rtwo\n")],
  ];
  const refusedRows = {
    "two-empty-rows": 2,
    "two-leading-empty-rows": 1,
    "trailing-empty-row": 2,
    "only-empty-rows": 1,
    "only-line-ending": 1,
  };
  for (const [label, file] of cases) {
    const { gh, calls } = fakeGh("kept\n");
    const errors = captureErrors();
    const code = await runBodyLock(appendFileArgv(file), { gh });
    expect(code, label).toBe(64);
    expect(calls, label).toEqual([]);
    expect(existsSync(bodyLockFile("owner/repo", 7)), label).toBe(false);
    expect(existsSync(bodyLockLogFile(bodyLockFile("owner/repo", 7))), label).toBe(false);
    expect(errors.join(" "), label).not.toContain("one\rtwo");
    if (refusedRows[label]) {
      expect(errors.join(" "), label).toContain(
        `"${file}" row ${refusedRows[label]} is empty with no non-empty row directly after it`,
      );
    }
  }
});

// Usefulness: issue #2367 — the real CLI entry appends a line with backticks, $, and both quotes
// unchanged through a fake gh on PATH, on POSIX and on Windows, so no shell expansion mangles it.
// Process: the CLI and the fake gh are real processes.
test("the real CLI appends a shell-character line from a file unchanged", async () => {
  const ctx = await setup();
  const line = "- item `tick` $VAR 'single' \"double\"";
  const file = join(ctx.cwd, "lines.txt");
  await writeFile(file, line + "\n", "utf8");
  const bin = join(ctx.cwd, "bin");
  await mkdir(bin, { recursive: true });
  const state = join(ctx.cwd, "state.txt");
  await writeFile(state, "kept\n", "utf8");
  const fakeGhScript = join(ctx.cwd, "fake-gh.mjs");
  await writeFile(
    fakeGhScript,
    [
      "import { readFileSync, writeFileSync } from 'node:fs';",
      "const state = process.env.FAKE_GH_STATE;",
      "const args = process.argv.slice(2);",
      "if (args[1] === 'view') { process.stdout.write(JSON.stringify({ body: readFileSync(state, 'utf8') })); }",
      "else if (args[1] === 'edit') { writeFileSync(state, readFileSync(args[args.indexOf('--body-file') + 1], 'utf8')); }",
      "else { process.exit(1); }",
    ].join("\n"),
    "utf8",
  );
  if (process.platform === "win32") {
    await writeFile(join(bin, "gh.cmd"), `@echo off\r\nnode "${fakeGhScript}" %*\r\n`, "utf8");
  } else {
    await writeFile(join(bin, "gh"), `#!/bin/sh\nexec node '${fakeGhScript}' "$@"\n`, {
      mode: 0o755,
    });
  }
  const child = spawn(
    process.execPath,
    [CLI, "body-lock", "--repo", "owner/repo", "--number", "7", "--append-file", file],
    {
      cwd: ctx.cwd,
      env: {
        ...process.env,
        PATH: `${bin}${process.platform === "win32" ? ";" : ":"}${process.env.PATH}`,
        FAKE_GH_STATE: state,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  child.stdout.resume();
  const code = await new Promise((resolve) => child.on("close", resolve));
  expect(code, stderr).toBe(0);
  expect(await readFile(state, "utf8")).toBe("kept\n" + line + "\n");
}, 60_000);

// Usefulness: acceptance #2723 — temporary cleanup failures keep append and replace edit results.
test("a failed temporary folder cleanup keeps the edit result", async () => {
  const ctx = await setup();
  const first = join(ctx.cwd, "first.txt");
  const edited = join(ctx.cwd, "edited.txt");
  await writeFile(first, "kept\n", "utf8");
  await writeFile(edited, "kept\nadded\n", "utf8");
  fsGate.rm = async () => {
    throw new Error("cleanup failed");
  };
  const appendCase = fakeGh("kept\n");
  const appendLogs = captureErrors();
  const appendCode = await runBodyLock(["--repo", "o/r", "--number", "7", "--append", "added"], {
    gh: appendCase.gh,
  });
  expect(appendCode).toBe(0);
  expect(appendCase.body()).toBe("kept\nadded\n");
  expect(appendLogs.join(" ")).toMatch(/cleanup failed/i);
  vi.restoreAllMocks();
  const replaceCase = fakeGh("kept\n");
  const replaceLogs = captureErrors();
  const replaceCode = await runBodyLock(
    ["--repo", "o/r", "--number", "7", "--replace", first, edited],
    { gh: replaceCase.gh, ...DIRECT_PRINT },
  );
  expect(replaceCode).toBe(0);
  expect(replaceCase.body()).toBe("kept\nadded\n");
  expect(replaceLogs.join(" ")).toMatch(/cleanup failed/i);
});

// Usefulness: acceptance #2723 — a failed replace diff print writes nothing and exits 1 with a message.
test("a failed replace diff print writes nothing and exits 1", async () => {
  const ctx = await setup();
  const first = join(ctx.cwd, "first.txt");
  const edited = join(ctx.cwd, "edited.txt");
  await writeFile(first, "kept\n", "utf8");
  await writeFile(edited, "kept\nadded\n", "utf8");
  vi.spyOn(process.stdout, "write").mockImplementation((chunk, encoding, callback) => {
    const failure = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
    process.nextTick(() => {
      (typeof encoding === "function" ? encoding : callback)?.(failure);
      process.stdout.emit("error", failure);
    });
    return false;
  });
  const { gh, calls, body, editCalls } = fakeGh("kept\n");
  const errors = captureErrors();
  const code = await runBodyLock(["--repo", "o/r", "--number", "7", "--replace", first, edited], {
    gh,
    ...DIRECT_PRINT,
  });
  expect(code).toBe(1);
  expect(calls).toHaveLength(1);
  expect(editCalls()).toHaveLength(0);
  expect(body()).toBe("kept\n");
  expect(errors.join(" ")).toMatch(/diff print failed/i);
  expect(errors.join(" ")).toMatch(/wrote nothing/i);
  expect(existsSync(bodyLockFile("o/r", 7))).toBe(false);
});

// Usefulness: acceptance #2723 — the replace form refuses the same file through a hard link.
test("a replace form refuses the same file through a hard link", async () => {
  const ctx = await setup();
  const first = join(ctx.cwd, "first.txt");
  await writeFile(first, "kept\n", "utf8");
  const hard = join(ctx.cwd, "hard.txt");
  await link(first, hard);
  const { gh, calls } = fakeGh("kept\n");
  const errors = captureErrors();
  const code = await runBodyLock(["--repo", "o/r", "--number", "7", "--replace", first, hard], {
    gh,
  });
  expect(code).toBe(64);
  expect(calls).toEqual([]);
  expect(existsSync(bodyLockFile("o/r", 7))).toBe(false);
  expect(errors.join(" ")).toMatch(/different files/i);
});

// Usefulness: acceptance #2723 — the replace form refuses the same file through a symbolic link.
test("a replace form refuses the same file through a symbolic link", async () => {
  const ctx = await setup();
  const first = join(ctx.cwd, "first.txt");
  await writeFile(first, "kept\n", "utf8");
  const symbolic = join(ctx.cwd, "symbolic.txt");
  try {
    await symlink(first, symbolic);
  } catch (error) {
    if (process.platform === "win32" && ["EPERM", "EACCES"].includes(error.code)) return;
    throw error;
  }
  const { gh, calls } = fakeGh("kept\n");
  const errors = captureErrors();
  const code = await runBodyLock(["--repo", "o/r", "--number", "7", "--replace", first, symbolic], {
    gh,
  });
  expect(code).toBe(64);
  expect(calls).toEqual([]);
  expect(existsSync(bodyLockFile("o/r", 7))).toBe(false);
  expect(errors.join(" ")).toMatch(/different files/i);
});

// Usefulness: acceptance #2723 — a zero-inode repeat path passes the compare and writes nothing.
test("a zero-inode repeat path is not refused and writes nothing", async () => {
  const ctx = await setup();
  const first = join(ctx.cwd, "first.txt");
  await writeFile(first, "kept\n", "utf8");
  fsGate.stat = async () => ({ dev: 0n, ino: 0n });
  const { gh, calls, editCalls } = fakeGh("kept\n");
  captureErrors();
  const code = await runBodyLock(
    ["--repo", "o/r", "--number", "7", "--replace", first, join(ctx.cwd, ".", "first.txt")],
    { gh },
  );
  expect(code).toBe(0);
  expect(calls).toHaveLength(1);
  expect(editCalls()).toHaveLength(0);
});

// Usefulness: acceptance #2723 — two different files behind a directory link and dot-dot are distinct.
test("a replace form accepts two different files behind a directory link and dot-dot", async () => {
  // Windows resolves .. before opening a path, so both paths name one file here.
  if (process.platform === "win32") return;
  const ctx = await setup();
  const dirA = join(ctx.cwd, "a");
  const dirB = join(ctx.cwd, "b");
  await mkdir(dirA);
  await mkdir(dirB);
  const first = join(dirA, "target.txt");
  await writeFile(first, "first\n", "utf8");
  await writeFile(join(ctx.cwd, "target.txt"), "edited\n", "utf8");
  await symlink(dirB, join(dirA, "link"), "dir");
  const second = join(dirA, "link") + sep + ".." + sep + "target.txt";
  expect(resolve(second)).toBe(resolve(first));
  const { gh, body, editCalls } = fakeGh("first\n");
  captureErrors();
  const code = await runBodyLock(["--repo", "o/r", "--number", "7", "--replace", first, second], {
    gh,
    ...DIRECT_PRINT,
  });
  expect(code).toBe(0);
  expect(editCalls()).toHaveLength(1);
  expect(body()).toBe("edited\n");
});

// Usefulness: acceptance #2723 — a late write error after cancel keeps the listener for lock release.
test("a late stdout error after a cancel cannot interrupt the lock release", async () => {
  const ctx = await setup();
  const first = join(ctx.cwd, "first.txt");
  const edited = join(ctx.cwd, "edited.txt");
  await writeFile(first, "kept\n", "utf8");
  await writeFile(edited, "kept\nadded\n", "utf8");
  let start;
  const started = new Promise((value) => {
    start = value;
  });
  let writeCallback = null;
  vi.spyOn(process.stdout, "write").mockImplementation((chunk, encoding, callback) => {
    writeCallback = typeof encoding === "function" ? encoding : callback;
    start();
    return false;
  });
  const before = process.stdout.listenerCount("error");
  const { gh, calls, editCalls } = fakeGh("kept\n");
  const errors = captureErrors();
  const run = runBodyLock(["--repo", "o/r", "--number", "7", "--replace", first, edited], {
    gh,
    ...DIRECT_PRINT,
  });
  await started;
  process.emit("SIGINT", "SIGINT");
  expect(await run).toBe(130);
  expect(calls).toHaveLength(1);
  expect(editCalls()).toHaveLength(0);
  expect(process.stdout.listenerCount("error")).toBe(before + 1);
  const failure = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
  expect(() => {
    writeCallback?.(failure);
    process.stdout.emit("error", failure);
  }).not.toThrow();
  await new Promise((resolve) => setImmediate(resolve));
  expect(process.stdout.listenerCount("error")).toBe(before);
  expect(errors.join(" ")).not.toMatch(/replace finished/i);
  expect(existsSync(bodyLockFile("o/r", 7))).toBe(false);
});

// Usefulness: acceptance #2723 — a signal just after lock acquisition returns 130 and releases the lock.
test("a signal after lock acquisition returns 130 and releases the lock", async () => {
  await setup();
  let emitted = false;
  vi.spyOn(console, "error").mockImplementation((...args) => {
    if (!emitted && /acquired/i.test(args.join(" "))) {
      emitted = true;
      process.emit("SIGINT", "SIGINT");
    }
  });
  const calls = [];
  const gh = async (...args) => {
    calls.push(args);
    return { status: 0, stdout: JSON.stringify({ body: "kept\n" }), stderr: "" };
  };
  const code = await runBodyLock(["--repo", "o/r", "--number", "7", "--append", "line"], { gh });
  expect(emitted).toBe(true);
  expect(code).toBe(130);
  expect(calls).toEqual([]);
  expect(existsSync(bodyLockFile("o/r", 7))).toBe(false);
});

// Usefulness: acceptance #2723 — a signal during a failed lock acquisition returns 130.
test("a signal during a failed lock acquisition returns 130", async () => {
  const ctx = await setup();
  const badRoot = join(ctx.cwd, "not-a-dir");
  await writeFile(badRoot, "x", "utf8");
  process.env.AGENT_LOOP_BODY_LOCKS_ROOT = badRoot;
  captureErrors();
  const run = runBodyLock(["--repo", "o/r", "--number", "7", "--append", "line"], {
    gh: async () => {
      throw new Error("gh must not run");
    },
  });
  process.emit("SIGINT", "SIGINT");
  expect(await run).toBe(130);
});

// Usefulness: acceptance #2723 — the replace form refuses a case-only alias where the filesystem ignores case.
test("a replace form refuses a case-only alias on a case-insensitive filesystem", async () => {
  const ctx = await setup();
  const first = join(ctx.cwd, "CaseFile.txt");
  const alias = join(ctx.cwd, "casefile.txt");
  const edited = join(ctx.cwd, "edited.txt");
  await writeFile(first, "kept\n", "utf8");
  await writeFile(edited, "kept\nadded\n", "utf8");
  if (!existsSync(alias)) return;
  const { gh, calls } = fakeGh("kept\n");
  const errors = captureErrors();
  const code = await runBodyLock(["--repo", "o/r", "--number", "7", "--replace", first, alias], {
    gh,
  });
  expect(code).toBe(64);
  expect(calls).toEqual([]);
  expect(existsSync(bodyLockFile("o/r", 7))).toBe(false);
  expect(errors.join(" ")).toMatch(/different files/i);
});

// Usefulness: acceptance #2723 — cancel during a full-pipe diff print exits 130, frees the lock, and starts no edit.
// Behavior: a real pipe and real signal prove the process exits while the reader still does not read.
test("the real CLI exits 130 during a blocked diff print and starts no edit", async () => {
  if (process.platform === "win32") return;
  const ctx = await setup();
  const first = join(ctx.cwd, "first.txt");
  const edited = join(ctx.cwd, "edited.txt");
  const big = "x".repeat(2_000_000);
  const bodyFile = join(ctx.cwd, "body.txt");
  await writeFile(bodyFile, `old ${big}\n`, "utf8");
  await writeFile(first, `old ${big}\n`, "utf8");
  await writeFile(edited, `new ${big}\n`, "utf8");
  const bin = join(ctx.cwd, "bin");
  await mkdir(bin, { recursive: true });
  const viewMarker = join(ctx.cwd, "viewed");
  const editMarker = join(ctx.cwd, "edited");
  const fakeGhScript = join(ctx.cwd, "fake-gh.mjs");
  await writeFile(
    fakeGhScript,
    [
      "import { readFileSync, writeFileSync } from 'node:fs';",
      "const args = process.argv.slice(2);",
      "if (args[1] === 'view') {",
      "  writeFileSync(process.env.VIEW_MARKER, '1');",
      "  process.stdout.write(JSON.stringify({ body: readFileSync(process.env.BODY_FILE, 'utf8') }));",
      "} else if (args[1] === 'edit') {",
      "  writeFileSync(process.env.EDIT_MARKER, '1');",
      "} else process.exit(1);",
    ].join("\n"),
    "utf8",
  );
  await writeFile(join(bin, "gh"), `#!/bin/sh\nexec node '${fakeGhScript}' "$@"\n`, {
    mode: 0o755,
  });
  const child = spawn(
    process.execPath,
    [
      CLI,
      "body-lock",
      "--repo",
      "owner/repo",
      "--number",
      "7",
      "--wait",
      "10",
      "--replace",
      first,
      edited,
    ],
    {
      cwd: ctx.cwd,
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        VIEW_MARKER: viewMarker,
        EDIT_MARKER: editMarker,
        BODY_FILE: bodyFile,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  let closed = false;
  let closeCode = null;
  const closedPromise = new Promise((resolve) => {
    child.on("close", (code) => {
      closed = true;
      closeCode = code;
      resolve(code);
    });
  });
  const waitFor = async (predicate, timeoutMs = 10_000) => {
    const started = Date.now();
    while (!predicate()) {
      if (Date.now() - started > timeoutMs) throw new Error("timed out");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  const waitClose = (timeoutMs) => {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("child did not exit")), timeoutMs);
    });
    return Promise.race([closedPromise, timeout]).finally(() => clearTimeout(timer));
  };
  try {
    await waitFor(() => existsSync(viewMarker));
    await waitFor(() => child.stdout.readableLength >= child.stdout.readableHighWaterMark);
    expect(child.exitCode).toBeNull();
    child.kill("SIGINT");
    const code = await waitClose(5000);
    expect(code, stderr).toBe(130);
    expect(closeCode).toBe(130);
    expect(existsSync(editMarker)).toBe(false);
    expect(existsSync(bodyLockFile("owner/repo", 7))).toBe(false);
  } finally {
    if (!closed) {
      child.kill("SIGKILL");
      await closedPromise;
    }
    child.stdout.destroy();
    child.stderr.destroy();
  }
}, 30_000);

// Usefulness: acceptance #2723 — the parser selects the read form and the replace form with their paths and kind.
test("the parser takes the read and replace forms", () => {
  expect(
    parseBodyLockArgs(["--repo", "owner/repo", "--number", "7", "--read", "out.txt"], {}),
  ).toEqual({
    repo: "owner/repo",
    number: 7,
    waitSeconds: 300,
    read: "out.txt",
    kind: "issue",
  });
  expect(
    parseBodyLockArgs(
      ["--repo", "owner/repo", "--number", "7", "--read=out.txt", "--kind", "pr"],
      {},
    ),
  ).toMatchObject({ read: "out.txt", kind: "pr" });
  expect(
    parseBodyLockArgs(
      ["--repo", "owner/repo", "--number", "7", "--replace", "a.txt", "b.txt", "--kind=pr"],
      {},
    ),
  ).toEqual({
    repo: "owner/repo",
    number: 7,
    waitSeconds: 300,
    replace: { first: "a.txt", edited: "b.txt" },
    kind: "pr",
  });
});

// Usefulness: acceptance #2723 — each bad read or replace argument is exit 64 before any lock or gh call.
test("each bad read or replace argument is exit 64 with no gh call and no lock", async () => {
  const ctx = await setup();
  const first = join(ctx.cwd, "first.txt");
  const edited = join(ctx.cwd, "edited.txt");
  await writeFile(first, "kept\n", "utf8");
  await writeFile(edited, "kept\nadded\n", "utf8");
  const argvCases = [
    ["--repo", "o/r", "--number", "7", "--replace=ignored", first, edited],
    ["--repo", "o/r", "--number", "7", "--replace=first.txt", edited],
    ["--repo", "o/r", "--number", "7", "--read", ""],
    ["--repo", "o/r", "--number", "7", "--read="],
    ["--repo", "o/r", "--number", "7", "--read", "--kind"],
    ["--repo", "o/r", "--number", "7", "--replace", first],
    ["--repo", "o/r", "--number", "7", "--replace", "", edited],
    ["--repo", "o/r", "--number", "7", "--replace", first, ""],
    ["--repo", "o/r", "--number", "7", "--replace", first, "--kind", "issue"],
    ["--repo", "o/r", "--number", "7", "--replace", "--kind", "issue"],
    ["--repo", "o/r", "--number", "7", "--read", first, "--read", edited],
    ["--repo", "o/r", "--number", "7", "--replace", first, edited, "--replace", first, edited],
    ["--repo", "o/r", "--number", "7", "--read", first, "--append", "line"],
    ["--repo", "o/r", "--number", "7", "--append", "line", "--read", first],
    ["--repo", "o/r", "--number", "7", "--append", "line", "--replace", first, edited],
    ["--repo", "o/r", "--number", "7", "--read", first, "--", "run"],
    ["--repo", "o/r", "--number", "7", "--replace", first, edited, "--", "run"],
    ["--repo", "o/r", "--number", "7", "--read", first, "--replace", first, edited],
    ["--repo", "o/r", "--number", "7", "--replace", "--read", first],
  ];
  for (const argv of argvCases) {
    expect(usageRefusal(() => parseBodyLockArgs(argv, {})).usage, argv.join(" ")).toBe(true);
    const { gh, calls } = fakeGh("kept\n");
    const errors = captureErrors();
    const code = await runBodyLock(argv, { gh });
    expect(code, argv.join(" ")).toBe(64);
    expect(calls, argv.join(" ")).toEqual([]);
    expect(existsSync(bodyLockFile("o/r", 7)), argv.join(" ")).toBe(false);
    expect(errors.length, argv.join(" ")).toBeGreaterThan(0);
    vi.restoreAllMocks();
  }
});

// Usefulness: acceptance #2723 — each bad replace input file is exit 64 before lock and before any gh call.
test("each refused replace input file is exit 64 with no gh call and no lock", async () => {
  const ctx = await setup();
  const write = async (name, content) => {
    const file = join(ctx.cwd, name);
    await writeFile(file, content);
    return file;
  };
  const first = await write("first.txt", "kept\n");
  const edited = await write("edited.txt", "kept\nadded\n");
  const cases = [
    ["missing-first", join(ctx.cwd, "missing.txt"), edited],
    ["missing-edited", first, join(ctx.cwd, "missing.txt")],
    ["directory-first", ctx.cwd, edited],
    ["directory-edited", first, ctx.cwd],
    ["empty-first", await write("empty.txt", ""), edited],
    ["empty-edited", first, await write("empty-edited.txt", "")],
    ["whitespace-edited", first, await write("space.txt", " \n\t\r\n")],
    ["invalid-first", await write("bad-first.txt", Buffer.from([0x61, 0xff])), edited],
    ["invalid-edited", first, await write("bad-edited.txt", Buffer.from([0x61, 0xff]))],
  ];
  for (const [label, firstFile, editedFile] of cases) {
    const { gh, calls } = fakeGh("kept\n");
    const errors = captureErrors();
    const code = await runBodyLock(
      ["--repo", "o/r", "--number", "7", "--replace", firstFile, editedFile],
      { gh },
    );
    expect(code, label).toBe(64);
    expect(calls, label).toEqual([]);
    expect(existsSync(bodyLockFile("o/r", 7)), label).toBe(false);
    expect(errors.join(" "), label).not.toContain("kept");
    vi.restoreAllMocks();
  }
});

// Usefulness: acceptance #2723 — the read form writes the exact body bytes and replaces an existing file.
test("the read form writes CRLF, no final line break, non-ASCII, and a byte order mark byte-exact", async () => {
  const ctx = await setup();
  const target = join(ctx.cwd, "body.txt");
  const bodies = [
    "line\n",
    "line",
    "a\r\nb\r\n",
    "mix\r\nline\nend",
    "café 日本語\n",
    "\uFEFFbom\n",
  ];
  for (const body of bodies) {
    await writeFile(target, "old body\n", "utf8");
    const { gh, calls } = fakeGh(body);
    const errors = captureErrors();
    const code = await runBodyLock(["--repo", "o/r", "--number", "7", "--read", target], { gh });
    expect(code, errors.join(" ")).toBe(0);
    expect(calls.map((call) => call.slice(0, 3))).toEqual([["issue", "view", "7"]]);
    expect((await readFile(target)).equals(Buffer.from(body, "utf8")), JSON.stringify(body)).toBe(
      true,
    );
    expect(existsSync(bodyLockFile("o/r", 7))).toBe(false);
    vi.restoreAllMocks();
  }
});

// Usefulness: acceptance #2723 — the read form uses the pr verbs with --kind pr.
test("the read form with --kind pr reads a pull request body", async () => {
  const ctx = await setup();
  const target = join(ctx.cwd, "body.txt");
  const { gh, calls } = fakeGh("pr body\n");
  const code = await runBodyLock(
    ["--repo", "o/r", "--number", "7", "--read", target, "--kind", "pr"],
    { gh },
  );
  expect(code).toBe(0);
  expect(calls).toHaveLength(1);
  expect(calls[0][0]).toBe("pr");
  expect(await readFile(target, "utf8")).toBe("pr body\n");
});

// Usefulness: acceptance #2723 — a failed, empty, or unparseable read exits 1 and leaves the file unchanged.
test("a failed, empty, or unparseable read leaves an existing file unchanged", async () => {
  const ctx = await setup();
  const target = join(ctx.cwd, "keep.txt");
  const views = [
    { status: 1, stdout: "", stderr: "boom" },
    { status: 0, stdout: JSON.stringify({ body: "" }), stderr: "" },
    { status: 0, stdout: "not json", stderr: "" },
  ];
  for (const view of views) {
    await writeFile(target, "keep-me", "utf8");
    const { gh } = fakeGh("body\n", { views: [view] });
    const errors = captureErrors();
    const code = await runBodyLock(["--repo", "o/r", "--number", "7", "--read", target], { gh });
    expect(code).toBe(1);
    expect(await readFile(target, "utf8")).toBe("keep-me");
    expect(errors.join(" ")).toMatch(/read failed/i);
    vi.restoreAllMocks();
  }
  const missing = join(ctx.cwd, "absent.txt");
  const { gh } = fakeGh("body\n", { views: [{ status: 1, stdout: "", stderr: "" }] });
  captureErrors();
  expect(await runBodyLock(["--repo", "o/r", "--number", "7", "--read", missing], { gh })).toBe(1);
  expect(existsSync(missing)).toBe(false);
});

// Usefulness: acceptance #2723 — a failed read-form file write exits 1 with a message.
test("a failed read-form file write exits 1 with a message", async () => {
  const ctx = await setup();
  const { gh } = fakeGh("body\n");
  const errors = captureErrors();
  const code = await runBodyLock(["--repo", "o/r", "--number", "7", "--read", ctx.cwd], { gh });
  expect(code).toBe(1);
  expect(errors.join(" ")).toMatch(/cannot write|write failed/i);
});

// Usefulness: acceptance #2723 — the replace form writes the edit, prints the diff, and exits 0.
test("the replace form writes an edit and prints the body-diff lines", async () => {
  const ctx = await setup();
  const first = join(ctx.cwd, "first.txt");
  const edited = join(ctx.cwd, "edited.txt");
  await writeFile(first, "kept\n", "utf8");
  await writeFile(edited, "kept\nadded\n", "utf8");
  const chunks = [];
  vi.spyOn(process.stdout, "write").mockImplementation((chunk, encoding, callback) => {
    chunks.push(Buffer.from(chunk, typeof encoding === "string" ? encoding : "utf8"));
    (typeof encoding === "function" ? encoding : callback)?.();
    return true;
  });
  const { gh, body, editCalls, written } = fakeGh("kept\n");
  const logs = captureErrors();
  const code = await runBodyLock(["--repo", "o/r", "--number", "7", "--replace", first, edited], {
    gh,
    ...DIRECT_PRINT,
  });
  expect(code).toBe(0);
  expect(body()).toBe("kept\nadded\n");
  expect(written()[0].equals(Buffer.from("kept\nadded\n", "utf8"))).toBe(true);
  expect(editCalls()).toHaveLength(1);
  expect(Buffer.concat(chunks).equals(Buffer.from('+"added\\n"\n'))).toBe(true);
  expect(logs.join(" ")).toMatch(/replace finished/i);
  expect(logs.join(" ")).not.toContain("kept");
  expect(logs.join(" ")).not.toContain("added\n");
  expect(existsSync(bodyLockFile("o/r", 7))).toBe(false);
});

// Usefulness: acceptance #2723 — the replace form refuses a live body that differs from the first file.
test("a body changed since the read writes nothing and exits 1", async () => {
  const ctx = await setup();
  const first = join(ctx.cwd, "first.txt");
  const edited = join(ctx.cwd, "edited.txt");
  await writeFile(first, "kept\n", "utf8");
  await writeFile(edited, "kept\nadded\n", "utf8");
  for (const live of ["other\n", "kept\nadded\n"]) {
    const { gh, editCalls } = fakeGh(live);
    const errors = captureErrors();
    const code = await runBodyLock(["--repo", "o/r", "--number", "7", "--replace", first, edited], {
      gh,
      ...DIRECT_PRINT,
    });
    expect(code, live).toBe(1);
    expect(editCalls()).toHaveLength(0);
    expect(errors.join(" ")).toMatch(/read the body again/i);
    expect(errors.join(" ")).toMatch(/apply the edit again/i);
    vi.restoreAllMocks();
  }
});

// Usefulness: acceptance #2723 — an edited body equal to the live body writes nothing and exits 0.
test("an equal edited body writes nothing and exits 0", async () => {
  const ctx = await setup();
  const first = join(ctx.cwd, "first.txt");
  const edited = join(ctx.cwd, "edited.txt");
  await writeFile(first, "kept\n", "utf8");
  await writeFile(edited, "kept\n", "utf8");
  const { gh, editCalls } = fakeGh("kept\n");
  const logs = captureErrors();
  const code = await runBodyLock(["--repo", "o/r", "--number", "7", "--replace", first, edited], {
    gh,
  });
  expect(code).toBe(0);
  expect(editCalls()).toHaveLength(0);
  expect(logs.join(" ")).toMatch(/wrote nothing/i);
});

// Usefulness: acceptance #2723 — a failed, empty, or unparseable read-back restores nothing and exits 1.
test("a failed read-back restores nothing and exits 1", async () => {
  const ctx = await setup();
  const first = join(ctx.cwd, "first.txt");
  const edited = join(ctx.cwd, "edited.txt");
  await writeFile(first, "kept\n", "utf8");
  await writeFile(edited, "kept\nadded\n", "utf8");
  const views = [
    { status: 1, stdout: "", stderr: "boom" },
    { status: 0, stdout: JSON.stringify({ body: "" }), stderr: "" },
    { status: 0, stdout: "not json", stderr: "" },
  ];
  for (const view of views) {
    const { gh, editCalls } = fakeGh("kept\n", { views: [null, view] });
    const errors = captureErrors();
    const code = await runBodyLock(["--repo", "o/r", "--number", "7", "--replace", first, edited], {
      gh,
      ...DIRECT_PRINT,
    });
    expect(code).toBe(1);
    expect(editCalls()).toHaveLength(1);
    expect(errors.join(" ")).toMatch(/re-read failed/i);
    expect(errors.join(" ")).toMatch(/restored nothing/i);
    vi.restoreAllMocks();
  }
});

// Usefulness: acceptance #2723 — a read-back that equals the first body writes nothing more and exits 1.
test("a read-back equal to the first body writes nothing more", async () => {
  const ctx = await setup();
  const first = join(ctx.cwd, "first.txt");
  const edited = join(ctx.cwd, "edited.txt");
  await writeFile(first, "kept\n", "utf8");
  await writeFile(edited, "kept\nadded\n", "utf8");
  const { gh, body, editCalls } = fakeGh("kept\n", {
    edits: [() => "kept\n"],
  });
  const errors = captureErrors();
  const code = await runBodyLock(["--repo", "o/r", "--number", "7", "--replace", first, edited], {
    gh,
    ...DIRECT_PRINT,
  });
  expect(code).toBe(1);
  expect(editCalls()).toHaveLength(1);
  expect(body()).toBe("kept\n");
  expect(errors.join(" ")).toMatch(/first body is already live/i);
});

// Usefulness: acceptance #2723 — a whitespace-only edit whose read-back equals the first body writes nothing more.
test("a whitespace-only edit whose read-back equals the first body writes nothing more", async () => {
  const ctx = await setup();
  const first = join(ctx.cwd, "first.txt");
  const edited = join(ctx.cwd, "edited.txt");
  await writeFile(first, "kept\n", "utf8");
  await writeFile(edited, "kept \n", "utf8");
  const { gh, editCalls } = fakeGh("kept\n", {
    edits: [() => "kept\n"],
  });
  captureErrors();
  const code = await runBodyLock(["--repo", "o/r", "--number", "7", "--replace", first, edited], {
    gh,
    ...DIRECT_PRINT,
  });
  expect(code).toBe(1);
  expect(editCalls()).toHaveLength(1);
});

// Usefulness: acceptance #2723 — a read-back that is the written body after normalization restores the first body.
test("a normalized read-back restores the first body and exits 1", async () => {
  const ctx = await setup();
  const first = join(ctx.cwd, "first.txt");
  const edited = join(ctx.cwd, "edited.txt");
  await writeFile(first, "kept\n", "utf8");
  await writeFile(edited, "kept\nadded\n", "utf8");
  for (const change of [(text) => text.replace(/\n/g, "\r\n"), (text) => text.replace(/\n$/, "")]) {
    const { gh, body, editCalls } = fakeGh("kept\n", { edits: [change] });
    const errors = captureErrors();
    const code = await runBodyLock(["--repo", "o/r", "--number", "7", "--replace", first, edited], {
      gh,
      ...DIRECT_PRINT,
    });
    expect(code).toBe(1);
    expect(editCalls()).toHaveLength(2);
    expect(body()).toBe("kept\n");
    expect(errors.join(" ")).toMatch(/restore sent the first body/i);
    expect(errors.join(" ")).toMatch(/not read again/i);
    expect(errors.join(" ")).toMatch(/read the body again/i);
    expect(errors.join(" ")).not.toMatch(/replace finished/i);
    vi.restoreAllMocks();
  }
});

// Usefulness: acceptance #2723 — a hard break added in the read-back restores nothing and exits 1.
test("a hard break added in the read-back restores nothing and exits 1", async () => {
  const ctx = await setup();
  const first = join(ctx.cwd, "first.txt");
  const edited = join(ctx.cwd, "edited.txt");
  await writeFile(first, "kept\n", "utf8");
  await writeFile(edited, "kept\nadded\n", "utf8");
  const { gh, body, editCalls } = fakeGh("kept\n", {
    edits: [(text) => text.replace("kept\n", "kept  \n")],
  });
  const errors = captureErrors();
  const code = await runBodyLock(["--repo", "o/r", "--number", "7", "--replace", first, edited], {
    gh,
    ...DIRECT_PRINT,
  });
  expect(code).toBe(1);
  expect(editCalls()).toHaveLength(1);
  expect(body()).toBe("kept  \nadded\n");
  expect(errors.join(" ")).toMatch(/differs from the edited body/i);
  expect(errors.join(" ")).toMatch(/restored nothing/i);
  expect(errors.join(" ")).not.toMatch(/restore sent/i);
});

// Usefulness: acceptance #2723 — a mismatched read-back restores nothing and tells the worker to read again.
test("a mismatched read-back restores nothing and exits 1", async () => {
  const ctx = await setup();
  const first = join(ctx.cwd, "first.txt");
  const edited = join(ctx.cwd, "edited.txt");
  await writeFile(first, "kept\n", "utf8");
  await writeFile(edited, "kept\nadded\n", "utf8");
  const { gh, body, editCalls } = fakeGh("kept\n", {
    edits: [() => "other writer\n"],
  });
  const errors = captureErrors();
  const code = await runBodyLock(["--repo", "o/r", "--number", "7", "--replace", first, edited], {
    gh,
    ...DIRECT_PRINT,
  });
  expect(code).toBe(1);
  expect(editCalls()).toHaveLength(1);
  expect(body()).toBe("other writer\n");
  expect(errors.join(" ")).toMatch(/differs from the edited body/i);
  expect(errors.join(" ")).toMatch(/restored nothing/i);
  expect(errors.join(" ")).toMatch(/read the body again/i);
  expect(errors.join(" ")).not.toMatch(/another writer/i);
});

// Usefulness: acceptance #2723 — a failed restore write is reported and claims no restore.
test("a failed restore write is reported and claims no restore", async () => {
  const ctx = await setup();
  const first = join(ctx.cwd, "first.txt");
  const edited = join(ctx.cwd, "edited.txt");
  await writeFile(first, "kept\n", "utf8");
  await writeFile(edited, "kept\nadded\n", "utf8");
  const { gh, editCalls } = fakeGh("kept\n", {
    edits: [(text) => text.replace(/\n/g, "\r\n")],
    editResults: [null, { status: 1, stdout: "", stderr: "boom" }],
  });
  const errors = captureErrors();
  const code = await runBodyLock(["--repo", "o/r", "--number", "7", "--replace", first, edited], {
    gh,
    ...DIRECT_PRINT,
  });
  expect(code).toBe(1);
  expect(editCalls()).toHaveLength(2);
  expect(errors.join(" ")).toMatch(/restore write failed/i);
  expect(errors.join(" ")).not.toMatch(/restored the first body/i);
  expect(errors.join(" ")).not.toMatch(/replace finished/i);
});

// Usefulness: acceptance #2723 — a cancel during the diff print starts no edit and exits 130.
test("a cancel during the diff print starts no edit and exits 130", async () => {
  const ctx = await setup();
  const first = join(ctx.cwd, "first.txt");
  const edited = join(ctx.cwd, "edited.txt");
  await writeFile(first, "kept\n", "utf8");
  await writeFile(edited, "kept\nadded\n", "utf8");
  let start;
  const started = new Promise((resolve) => {
    start = resolve;
  });
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  vi.spyOn(process.stdout, "write").mockImplementation((chunk, encoding, callback) => {
    start();
    gate.then(() => {
      (typeof encoding === "function" ? encoding : callback)?.();
    });
    return true;
  });
  let prepared = false;
  fsGate.writeFile = async () => {
    prepared = true;
  };
  const { gh, calls, editCalls } = fakeGh("kept\n");
  const errors = captureErrors();
  const run = runBodyLock(["--repo", "o/r", "--number", "7", "--replace", first, edited], {
    gh,
    ...DIRECT_PRINT,
  });
  await started;
  process.emit("SIGINT", "SIGINT");
  release();
  expect(await run).toBe(130);
  expect(prepared).toBe(false);
  expect(calls).toHaveLength(1);
  expect(editCalls()).toHaveLength(0);
  expect(errors.join(" ")).not.toMatch(/replace finished/i);
  expect(existsSync(bodyLockFile("o/r", 7))).toBe(false);
});

// Usefulness: acceptance #2723 — a cancel during the body-file preparation starts no edit and exits 130.
test("a cancel during the replace body-file preparation starts no edit", async () => {
  const ctx = await setup();
  const first = join(ctx.cwd, "first.txt");
  const edited = join(ctx.cwd, "edited.txt");
  await writeFile(first, "kept\n", "utf8");
  await writeFile(edited, "kept\nadded\n", "utf8");
  let start;
  const started = new Promise((resolve) => {
    start = resolve;
  });
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  fsGate.writeFile = async () => {
    start();
    await gate;
  };
  const { gh, calls, editCalls } = fakeGh("kept\n");
  const logs = captureErrors();
  const run = runBodyLock(["--repo", "o/r", "--number", "7", "--replace", first, edited], {
    gh,
    ...DIRECT_PRINT,
  });
  await started;
  process.emit("SIGINT", "SIGINT");
  release();
  expect(await run).toBe(130);
  expect(calls).toHaveLength(1);
  expect(editCalls()).toHaveLength(0);
  expect(logs.join(" ")).not.toMatch(/replace finished/i);
  expect(existsSync(bodyLockFile("o/r", 7))).toBe(false);
});

// Usefulness: acceptance #2723 — a cancel during the read-back exits 130 and starts no restore.
test("a cancel during the replace read-back exits 130 and starts no restore", async () => {
  const ctx = await setup();
  const first = join(ctx.cwd, "first.txt");
  const edited = join(ctx.cwd, "edited.txt");
  await writeFile(first, "kept\n", "utf8");
  await writeFile(edited, "kept\nadded\n", "utf8");
  const gated = gatedGh("kept\n", { gateCall: 3 });
  const logs = captureErrors();
  const run = runBodyLock(["--repo", "o/r", "--number", "7", "--replace", first, edited], {
    gh: gated.gh,
    ...DIRECT_PRINT,
  });
  await gated.start;
  process.emit("SIGINT", "SIGINT");
  gated.release();
  expect(await run).toBe(130);
  expect(gated.calls).toHaveLength(3);
  expect(gated.calls.filter((call) => call[1] === "edit")).toHaveLength(1);
  expect(logs.join(" ")).not.toMatch(/replace finished/i);
  expect(existsSync(bodyLockFile("o/r", 7))).toBe(false);
});

// Usefulness: acceptance #2723 — the replace diff output equals body-diff output for the same files.
test("the replace diff output equals body-diff output for the same files", async () => {
  const ctx = await setup();
  const first = join(ctx.cwd, "first.txt");
  const edited = join(ctx.cwd, "edited.txt");
  await writeFile(first, "Intro\ncafé old\n", "utf8");
  await writeFile(edited, "Intro\ncafé new\n", "utf8");
  const capture = () => {
    const chunks = [];
    const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk, encoding, cb) => {
      chunks.push(Buffer.from(chunk, typeof encoding === "string" ? encoding : "utf8"));
      (typeof encoding === "function" ? encoding : cb)?.();
      return true;
    });
    return { chunks, stop: () => spy.mockRestore() };
  };
  const diffCap = capture();
  expect(await runBodyDiff([first, edited])).toBe(1);
  diffCap.stop();
  const replaceCap = capture();
  const { gh } = fakeGh("Intro\ncafé old\n");
  expect(
    await runBodyLock(["--repo", "o/r", "--number", "7", "--replace", first, edited], {
      gh,
      ...DIRECT_PRINT,
    }),
  ).toBe(0);
  replaceCap.stop();
  expect(Buffer.concat(replaceCap.chunks).equals(Buffer.concat(diffCap.chunks))).toBe(true);
});

// Usefulness: acceptance #2723 — read then replace round-trips CRLF, LF, mixed endings, final breaks, non-ASCII, and BOM.
test("the read form and the replace form round-trip byte-exact bodies", async () => {
  const ctx = await setup();
  const first = join(ctx.cwd, "first.txt");
  const edited = join(ctx.cwd, "edited.txt");
  const bodies = [
    "line\n",
    "line",
    "a\r\nb\r\n",
    "mix\r\nline\nend",
    "café 日本語\n",
    "\uFEFFbom\n",
  ];
  for (const firstBody of bodies) {
    const editedBody = firstBody + "added\r\n";
    await writeFile(edited, editedBody, "utf8");
    const { gh: readGh } = fakeGh(firstBody);
    captureErrors();
    expect(
      await runBodyLock(["--repo", "o/r", "--number", "7", "--read", first], { gh: readGh }),
    ).toBe(0);
    expect((await readFile(first)).equals(Buffer.from(firstBody, "utf8"))).toBe(true);
    const { gh, body, written } = fakeGh(firstBody);
    expect(
      await runBodyLock(["--repo", "o/r", "--number", "7", "--replace", first, edited], {
        gh,
        ...DIRECT_PRINT,
      }),
    ).toBe(0);
    expect(body()).toBe(editedBody);
    expect(written()[0].equals(Buffer.from(editedBody, "utf8"))).toBe(true);
    vi.restoreAllMocks();
  }
});

// Usefulness: acceptance #2723 — the replace form with --kind pr uses the pr verbs.
test("the replace form with --kind pr uses the pr verbs", async () => {
  const ctx = await setup();
  const first = join(ctx.cwd, "first.txt");
  const edited = join(ctx.cwd, "edited.txt");
  await writeFile(first, "kept\n", "utf8");
  await writeFile(edited, "kept\nadded\n", "utf8");
  const { gh, calls, body } = fakeGh("kept\n");
  captureErrors();
  expect(
    await runBodyLock(
      ["--repo", "o/r", "--number", "7", "--replace", first, edited, "--kind", "pr"],
      { gh, ...DIRECT_PRINT },
    ),
  ).toBe(0);
  expect(calls.every((call) => call[0] === "pr")).toBe(true);
  expect(body()).toBe("kept\nadded\n");
});

// Two body files and the argument vector that replaces the first body with the edited one.
async function replaceFiles(edited) {
  const { cwd, root } = await setup();
  const firstFile = join(cwd, "first.txt");
  const editedFile = join(cwd, "edited.txt");
  await writeFile(firstFile, "kept\n", "utf8");
  await writeFile(editedFile, edited, "utf8");
  const argv = ["--repo", "o/r", "--number", "7", "--replace", firstFile, editedFile];
  return { cwd, root, firstFile, editedFile, argv };
}

// Far larger than the buffers of a pipe, so an unread print stays blocked.
const BLOCKING_EDIT = `kept\n${Array.from(
  { length: 4000 },
  (_, i) => `café 日本語 ${i} ${"x".repeat(200)}\n`,
).join("")}`;

// Starts the real print child with its stdout on a pipe that the test controls.
function pipedSpawn() {
  const started = [];
  const spawnChild = (command, args, options) => {
    const child = spawn(command, args, { ...options, stdio: ["pipe", "pipe", "ignore"] });
    started.push({ command, args, options, child });
    return child;
  };
  return { spawnChild, started };
}

// A print child double. `end` runs when its stdin finishes.
function fakeChild(end = () => {}) {
  const child = Object.assign(new EventEmitter(), {
    pid: 4242,
    stdin: new PassThrough(),
    kill: vi.fn(() => true),
    unref: vi.fn(),
  });
  child.stdin.resume();
  child.stdin.on("finish", () => end(child));
  return child;
}

// Usefulness: acceptance #2828 — the Windows print child writes the exact body-diff bytes, also with
// a NODE_OPTIONS startup module that prints. This diff exceeds the pipe buffers, so no edit starts
// before the test reads stdout. One real process.
test("a Windows replace prints the body-diff bytes from a child before it writes", async () => {
  const files = await replaceFiles(BLOCKING_EDIT);
  const chunks = [];
  const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk, encoding, callback) => {
    chunks.push(Buffer.from(chunk, "latin1"));
    callback();
    return true;
  });
  expect(await runBodyDiff([files.firstFile, files.editedFile])).toBe(1);
  spy.mockRestore();
  const { gh, editCalls } = fakeGh("kept\n");
  const { spawnChild, started } = pipedSpawn();
  captureErrors();
  const startup = join(files.cwd, "startup.cjs");
  await writeFile(startup, 'process.stdout.write("startup\\n");\n', "utf8");
  const nodeOptions = `--require "${startup.replaceAll("\\", "/")}"`;
  vi.stubEnv("NODE_OPTIONS", nodeOptions);
  const run = runBodyLock(files.argv, { gh, platform: "win32", spawn: spawnChild });
  await vi.waitFor(() => expect(started).toHaveLength(1));
  const [{ command, args, options, child }] = started;
  await once(child.stdout, "readable");
  await new Promise((done) => setTimeout(done, 200));
  expect(editCalls()).toHaveLength(0);
  expect(child.exitCode).toBeNull();
  const printed = await buffer(child.stdout);
  expect(await run).toBe(0);
  expect(printed.equals(Buffer.concat(chunks))).toBe(true);
  expect(editCalls()).toHaveLength(1);
  expect(command).toBe(process.execPath);
  expect(args.join(" ")).not.toContain("café");
  expect(options.stdio[1]).toBe("inherit");
  expect(options.shell ?? options.detached ?? options.windowsHide).toBeUndefined();
  expect(process.env.NODE_OPTIONS).toBe(nodeOptions);
});

// Usefulness: acceptance #2828 — the environment that spawn gets drops the inherited NODE_OPTIONS
// value and a non-empty OPENSSL_CONF in mixed letter case. process.env keeps both.
test("the Windows print spawn gets no inherited NODE_OPTIONS value and no non-empty OPENSSL_CONF", async () => {
  const envs = [];
  const spawnChild = (_command, _args, options) => {
    envs.push(options.env ?? process.env);
    return fakeChild((child) => child.emit("exit", 0, null));
  };
  const values = (env, name) =>
    Object.keys(env)
      .filter((key) => key.toUpperCase() === name)
      .map((key) => env[key]);
  vi.stubEnv("Node_Options", "--require ./absent.cjs");
  vi.stubEnv("Openssl_Conf", "absent.cnf");
  expect(await printInChild(["+x"], null, { spawn: spawnChild })).toBe(true);
  expect(values(envs[0], "NODE_OPTIONS")).toEqual([]);
  expect(values(envs[0], "OPENSSL_CONF")).toEqual([]);
  expect(process.env.Node_Options).toBe("--require ./absent.cjs");
  expect(process.env.Openssl_Conf).toBe("absent.cnf");
  vi.stubEnv("Openssl_Conf", "");
  expect(await printInChild(["+x"], null, { spawn: spawnChild })).toBe(true);
  expect(values(envs[1], "OPENSSL_CONF")).toEqual([""]);
});

// Usefulness: acceptance #2828 — a cancel during an unread print requests the child end, starts no
// edit, releases the lock, and exits 130. One real process.
test("a cancel during a blocked Windows print requests the child end and starts no edit", async () => {
  const files = await replaceFiles(BLOCKING_EDIT);
  const { gh, editCalls } = fakeGh("kept\n");
  const { spawnChild, started } = pipedSpawn();
  const errors = captureErrors();
  const run = runBodyLock(files.argv, { gh, platform: "win32", spawn: spawnChild });
  await vi.waitFor(() => expect(started).toHaveLength(1));
  const [{ child }] = started;
  await once(child.stdout, "readable");
  process.emit("SIGINT", "SIGINT");
  expect(await run).toBe(130);
  expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
  expect(editCalls()).toHaveLength(0);
  expect(existsSync(bodyLockFile("o/r", 7))).toBe(false);
  expect(errors.join(" ")).not.toMatch(/print failed/i);
  child.stdout.destroy();
});

// Usefulness: acceptance #2828 — a child write to a closed pipe fails the print: no edit starts and
// the exit code is 1. One real process, which covers the write error of the child.
test("a Windows print to a closed reader writes nothing and exits 1", async () => {
  const files = await replaceFiles(BLOCKING_EDIT);
  const { gh, editCalls } = fakeGh("kept\n");
  const { spawnChild } = pipedSpawn();
  const errors = captureErrors();
  const closedReader = (...call) => {
    const child = spawnChild(...call);
    child.stdout.destroy();
    return child;
  };
  expect(await runBodyLock(files.argv, { gh, platform: "win32", spawn: closedReader })).toBe(1);
  expect(editCalls()).toHaveLength(0);
  expect(errors.join(" ")).toMatch(/diff print failed/i);
});

// Usefulness: acceptance #2828 — Ctrl+C reaches the child too, and the child can end before the
// cancel listener runs. The command counts exit 3221225786 or a SIGINT end as a cancel.
test("a Windows print child that Ctrl+C ended first gives exit 130 and no failed print", async () => {
  for (const end of [
    [3221225786, null],
    [null, "SIGINT"],
  ]) {
    const files = await replaceFiles("kept\nadded\n");
    const { gh, editCalls } = fakeGh("kept\n");
    const errors = captureErrors();
    const spawnChild = () => fakeChild((child) => child.emit("exit", ...end));
    const code = await runBodyLock(files.argv, { gh, platform: "win32", spawn: spawnChild });
    expect(code, String(end)).toBe(130);
    expect(editCalls()).toHaveLength(0);
    expect(errors.join(" ")).not.toMatch(/print failed/i);
    expect(existsSync(bodyLockFile("o/r", 7))).toBe(false);
    vi.restoreAllMocks();
  }
});

// Usefulness: acceptance #2828 — a child that cannot start, and a child that exits 1 with a broken
// stdin, are failed prints: no edit, exit 1, and no crash.
test("a failed Windows print writes nothing and exits 1", async () => {
  const cases = {
    "missing program": (ctx) => (_command, args, options) =>
      spawn(join(ctx.cwd, "absent"), args, options),
    "spawn throws": () => () => {
      throw new Error("spawn EINVAL");
    },
    "early end": () => () =>
      fakeChild((child) => {
        child.stdin.emit("error", new Error("write EPIPE"));
        child.emit("exit", 1, null);
      }),
  };
  for (const [name, spawnFor] of Object.entries(cases)) {
    const files = await replaceFiles("kept\nadded\n");
    const { gh, editCalls } = fakeGh("kept\n");
    const errors = captureErrors();
    const spawnChild = spawnFor(files);
    const code = await runBodyLock(files.argv, { gh, platform: "win32", spawn: spawnChild });
    expect(code, name).toBe(1);
    expect(editCalls()).toHaveLength(0);
    expect(errors.join(" "), name).toMatch(/diff print failed/i);
    expect(existsSync(bodyLockFile("o/r", 7))).toBe(false);
    vi.restoreAllMocks();
  }
});

// Usefulness: acceptance #2828 — when the 5-second timer fires with no observed child exit, the
// command releases the lock.
test("a cancel stops waiting for a Windows print child with no observed exit", async () => {
  const files = await replaceFiles("kept\nadded\n");
  const { gh, editCalls } = fakeGh("kept\n");
  const errors = captureErrors();
  let printing;
  const started = new Promise((done) => {
    printing = done;
  });
  const child = fakeChild(() => printing());
  const run = runBodyLock(files.argv, { gh, platform: "win32", spawn: () => child });
  await started;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    process.emit("SIGINT", "SIGINT");
    await vi.advanceTimersByTimeAsync(5000);
  } finally {
    vi.useRealTimers();
  }
  expect(await run).toBe(130);
  expect(child.kill).toHaveBeenCalledTimes(1);
  expect(child.unref).toHaveBeenCalledTimes(1);
  expect(errors.join(" ")).toContain("4242");
  expect(editCalls()).toHaveLength(0);
  expect(existsSync(bodyLockFile("o/r", 7))).toBe(false);
});

// Usefulness: acceptance #2828 — printInChild starts no child for an already aborted signal.
test("an aborted signal starts no Windows print child", async () => {
  const spawnChild = vi.fn();
  expect(await printInChild(["+x"], AbortSignal.abort(), { spawn: spawnChild })).toBe(false);
  expect(spawnChild).not.toHaveBeenCalled();
});
