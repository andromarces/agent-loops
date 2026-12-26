import { EventEmitter } from "node:events";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { runBatchMain } from "../../src/batch/cli.mjs";
import { batchPaths, readLoop } from "../../src/batch/store.mjs";
import { main } from "../../src/cli.mjs";
import { setLogsToStderr } from "../../src/lib/log.mjs";
import { runStatusCommand } from "../../src/status/command.mjs";
import { exists, removePath, trackedTempDir } from "../fs-helpers.mjs";
import { alive, storeImage, writeBatch, writeDecision, writeRole } from "./fixtures.mjs";

const dirs = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  setLogsToStderr(false);
  for (const dir of dirs.splice(0)) await removePath(dir);
});
const tempRoot = () => trackedTempDir("agent-loop-status-cmd-", dirs);

async function seed() {
  const runsRoot = await tempRoot();
  await writeBatch(runsRoot, "b1", {
    status: "waiting",
    loops: { 7: { status: "needs-owner", decision: "d1", stepsUsed: 3 } },
  });
  await writeDecision(runsRoot, "b1", "d1", 7);
  await writeRole(runsRoot, "aaaaaaaaaaaa", {
    lifecycle: "active",
    cwd: runsRoot,
    task: "Do it",
    lastDispatch: { prompt: "SECRET-PROMPT", at: "2026-12-27T00:00:00.000Z" },
  });
  return runsRoot;
}

function terminal({ raw = true, inputTTY = true, outputTTY = true } = {}) {
  const input = Object.assign(new EventEmitter(), {
    isTTY: inputTTY,
    setRawMode: raw ? () => {} : undefined,
    resume() {},
    pause() {},
  });
  const chunks = [];
  const output = Object.assign(new EventEmitter(), {
    isTTY: outputTTY,
    write(text, callback) {
      chunks.push(text);
      callback?.();
    },
  });
  return { input, output, chunks, env: {}, signals: new EventEmitter() };
}

async function run(argv, runsRoot, io = terminal({ inputTTY: false })) {
  const printed = [];
  const code = await runStatusCommand(argv, {
    ...io,
    runsRoot,
    alive,
    print: (text) => printed.push(text),
  });
  return { code, printed, io };
}

// Usefulness: every non-interactive form prints one JSON document and waits for no key.
test.each([
  ["piped input", [], { inputTTY: false }],
  ["piped output", [], { outputTTY: false }],
  ["no raw mode", [], { raw: false }],
  ["--json in a terminal", ["--json"], {}],
])("%s prints one JSON document", async (_name, argv, options) => {
  const runsRoot = await seed();
  const { code, printed, io } = await run(argv, runsRoot, terminal(options));
  expect(code).toBe(0);
  expect(printed).toHaveLength(1);
  expect(io.chunks).toEqual([]);
  expect(io.input.listenerCount("keypress")).toBe(0);
  const document = JSON.parse(printed[0]);
  expect(Object.keys(document)).toEqual(["batches", "roleRuns"]);
  expect(document.batches[0].loops[0].decision.command).toBe(
    "agent-loop batch answer --batch b1 --decision d1 --option resume",
  );
  expect(document.roleRuns[0]).toMatchObject({ id: "aaaaaaaaaaaa", state: "active" });
  expect(printed[0]).not.toMatch(/stepsUsed|SECRET-PROMPT|null|batch\.json/);
});

// Usefulness: an empty store gives empty lists in JSON and a short message in a terminal.
test("an empty store prints empty lists or one message", async () => {
  const runsRoot = join(await tempRoot(), "none");
  expect(JSON.parse((await run([], runsRoot)).printed[0])).toEqual({ batches: [], roleRuns: [] });
  const interactive = await run([], runsRoot, terminal());
  expect(interactive.code).toBe(0);
  expect(interactive.io.chunks.at(-1)).toBe("\x1b[?7h\x1b[?25h\x1b[?1049l");
  expect(interactive.printed).toEqual(["No batch or role run in the runs root."]);
  expect(await exists(runsRoot)).toBe(false);
});

// Usefulness: a wrong argument is a usage error, and help exits 0.
test("only --json, --help, and -h are accepted", async () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const runsRoot = await tempRoot();
  expect((await run(["--batch", "b1"], runsRoot)).code).toBe(2);
  expect(error.mock.calls.join("\n")).toContain("--batch");
  for (const flag of ["--help", "-h"]) {
    const { code, printed } = await run([flag], runsRoot);
    expect(code).toBe(0);
    expect(printed[0]).toContain("agent-loop status [--json]");
  }
});

// Usefulness: a full terminal session changes no file or directory of the store.
test("a session opens each screen and writes nothing", async () => {
  const runsRoot = await seed();
  const before = await storeImage(runsRoot);
  const io = terminal();
  const pending = run([], runsRoot, io);
  await vi.waitFor(() => expect(io.chunks.at(-1)).toContain("need"));
  const press = (name) => io.input.emit("keypress", undefined, { name });
  for (const name of ["return", "return", "escape", "escape", "down", "return"]) press(name);
  expect(io.chunks.at(-1)).toContain("role · ");
  press("q");
  expect((await pending).code).toBe(0);
  expect(await storeImage(runsRoot)).toEqual(before);
});

// Usefulness: the CLI boundary routes `status` to this command with the runs root of the store.
test("agent-loop status reaches the command", async () => {
  vi.stubEnv("AGENT_LOOP_RUNS_ROOT", await seed());
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const exitCode = process.exitCode;
  try {
    await main(["status", "--json"]);
    expect(process.exitCode).toBe(0);
  } finally {
    process.exitCode = exitCode;
  }
  expect(log.mock.calls).toHaveLength(1);
  expect(JSON.parse(log.mock.calls[0][0]).batches[0].id).toBe("b1");
});

// Usefulness: the printed command works when copied, in the real parser and on a real store.
test("the printed answer command answers the decision", async () => {
  const runsRoot = await seed();
  const { printed } = await run(["--json"], runsRoot);
  const [program, ...words] = JSON.parse(printed[0]).batches[0].loops[0].decision.command.split(
    " ",
  );
  expect([program, words[0]]).toEqual(["agent-loop", "batch"]);
  vi.stubEnv("AGENT_LOOP_RUNS_ROOT", runsRoot);
  vi.spyOn(console, "log").mockImplementation(() => {});
  expect(await runBatchMain(words.slice(1))).toBe(0);
  expect((await readLoop(runsRoot, "b1", 7)).status).toBe("queued");
  expect(await exists(batchPaths(runsRoot).answer("b1", "d1"))).toBe(true);
});

// Usefulness: an outstanding read never holds the process after the user or a signal leaves.
test.each([
  ["q", (io) => io.input.emit("keypress", undefined, { name: "q" }), 0],
  ["Ctrl+C", (io) => io.input.emit("keypress", "\x03", { name: "c", ctrl: true }), 130],
  ["SIGINT", (io) => io.signals.emit("SIGINT"), 130],
  ["SIGTERM", (io) => io.signals.emit("SIGTERM"), 143],
])("%s during a read ends the process after the cleanup", async (_name, end, code) => {
  const runsRoot = await tempRoot();
  await writeBatch(runsRoot, "b1", { loops: { 1: { status: "running", pid: 5 } } });
  const io = terminal();
  const exits = [];
  const pending = runStatusCommand([], {
    ...io,
    runsRoot,
    alive: () => new Promise(() => {}),
    exit: (value) => exits.push([value, io.chunks.at(-1)]),
    print: () => {},
  });
  await vi.waitFor(() => expect(io.input.listenerCount("keypress")).toBe(1));
  end(io);
  expect(await pending).toBe(code);
  expect(exits).toEqual([[code, "\x1b[?7h\x1b[?25h\x1b[?1049l"]]);
});

// Usefulness: a session with no outstanding read ends by itself, with no forced exit.
test("a finished read needs no forced exit", async () => {
  const runsRoot = await seed();
  const io = terminal();
  const exits = [];
  const pending = runStatusCommand([], {
    ...io,
    runsRoot,
    alive,
    exit: (value) => exits.push(value),
  });
  await vi.waitFor(() => expect(io.chunks.at(-1)).toContain("need"));
  io.input.emit("keypress", undefined, { name: "q" });
  expect(await pending).toBe(0);
  expect(exits).toEqual([]);
});

// Usefulness: raw mode is enabled once, so no earlier probe can disagree with the session.
test("the session enables raw mode once", async () => {
  const runsRoot = await seed();
  const io = terminal();
  let enabled = 0;
  io.input.setRawMode = (value) => {
    if (value) enabled += 1;
    if (enabled > 1) throw new Error("EIO");
  };
  const pending = runStatusCommand([], { ...io, runsRoot, alive, print: () => {} });
  await vi.waitFor(() => expect(io.chunks.at(-1)).toContain("need"));
  io.input.emit("keypress", undefined, { name: "q" });
  expect(await pending).toBe(0);
  expect(enabled).toBe(1);
});

// Usefulness: a terminal that refuses raw mode still gets the document, and nothing is left behind.
test("a refused raw mode prints the JSON document", async () => {
  const runsRoot = await seed();
  const io = terminal();
  io.input.setRawMode = () => {
    throw new Error("EIO");
  };
  const { code, printed } = await run([], runsRoot, io);
  expect(code).toBe(0);
  expect(Object.keys(JSON.parse(printed[0]))).toEqual(["batches", "roleRuns"]);
  expect(io.chunks).toEqual([]);
  expect(io.input.eventNames()).toEqual([]);
  expect(io.output.eventNames()).toEqual([]);
  expect(io.signals.eventNames()).toEqual([]);
});
