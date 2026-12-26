import { EventEmitter } from "node:events";
import { expect, test } from "vite-plus/test";
import { runStatusSession } from "../../src/status/session.mjs";

const LEAVE = "\x1b[?7h\x1b[?25h\x1b[?1049l";
const CLEAR = "\x1b[H\x1b[2J";

class FakeInput extends EventEmitter {
  constructor() {
    super();
    this.isTTY = true;
    this.rawMode = false;
    this.paused = false;
  }
  setRawMode(value) {
    this.rawMode = value;
  }
  resume() {
    this.paused = false;
  }
  pause() {
    this.paused = true;
  }
}

class FakeOutput extends EventEmitter {
  constructor() {
    super();
    this.isTTY = true;
    this.columns = 80;
    this.rows = 30;
    this.chunks = [];
    this.fail = false;
  }
  write(text, callback) {
    if (this.fail) throw new Error("write failed");
    this.chunks.push(String(text));
    callback?.();
    return true;
  }
  /** The text of the last drawn screen. */
  get screen() {
    return this.chunks.findLast((chunk) => chunk.startsWith(CLEAR)) ?? "";
  }
}

const loop = (key, state) => ({ key, state });
const snapshotOf = (loopState, roleState) => ({
  batches: [{ id: "b1", repo: "repo", state: "running", loops: [loop("1", loopState)] }],
  roleRuns: [{ id: "r1", repo: "docs", state: roleState }],
});

const tick = () => new Promise((resolve) => setImmediate(resolve));

async function start({ snapshot = snapshotOf("running", "active"), read } = {}) {
  const input = new FakeInput();
  const output = new FakeOutput();
  const signals = new EventEmitter();
  let next = snapshot;
  const reads = [];
  let first = true;
  const done = runStatusSession({
    input,
    output,
    signals,
    read: () => {
      if (first) {
        first = false;
        return Promise.resolve(snapshot);
      }
      reads.push(next);
      return read ? read() : Promise.resolve(next);
    },
  });
  await tick();
  return {
    input,
    output,
    signals,
    done,
    reads,
    store: (value) => {
      next = value;
    },
    async press(...names) {
      for (const name of names) {
        input.emit("keypress", undefined, { name });
        await tick();
      }
    },
  };
}

function expectRestored({ input, output, signals }) {
  expect(input.rawMode).toBe(false);
  expect(input.paused).toBe(true);
  expect(output.chunks.at(-1)).toBe(LEAVE);
  for (const event of ["keypress", "end", "close", "error"]) {
    expect(input.listenerCount(event)).toBe(0);
  }
  expect(output.listenerCount("resize")).toBe(0);
  expect(signals.listenerCount("SIGINT") + signals.listenerCount("SIGTERM")).toBe(0);
}

// Usefulness: the user opens a batch and a loop, goes back, opens a role run, and quits.
test("navigation opens a batch, a loop, and a role run, and q exits 0", async () => {
  const session = await start();
  await session.press("return");
  expect(session.output.screen).toContain("RUNNING · 0/1 done");
  await session.press("return");
  expect(session.output.screen).toContain("1 · running");
  await session.press("escape", "escape", "escape");
  expect(session.output.screen).toContain("2 running");
  await session.press("down", "return");
  expect(session.output.screen).toContain("role · docs · active");
  await session.press("q");
  expect(await session.done).toBe(0);
  expectRestored(session);
});

// Usefulness: r shows a changed store on the list, batch, loop, and role screens.
test("r reads again on every screen and keeps the selection", async () => {
  const session = await start();
  await session.press("down");
  session.store(snapshotOf("succeeded", "halted"));
  await session.press("r");
  expect(session.output.screen).toContain("> x role   docs");
  await session.press("return");
  session.store(snapshotOf("succeeded", "finished"));
  await session.press("r");
  expect(session.output.screen).toContain("role · docs · finished");
  await session.press("escape", "up", "up", "return");
  session.store(snapshotOf("failed", "finished"));
  await session.press("r");
  expect(session.output.screen).toContain("x 1  failed");
  await session.press("return");
  session.store(snapshotOf("skipped", "finished"));
  await session.press("r");
  expect(session.output.screen).toContain("1 · skipped");
  await session.press("q");
  await session.done;
});

// Usefulness: a removed open entry returns to the nearest list that exists.
test("r leaves a screen whose entry is gone", async () => {
  const session = await start();
  await session.press("return", "return");
  session.store({ batches: [], roleRuns: [] });
  await session.press("r");
  expect(session.output.screen).toContain("No batch or role run");
  await session.press("q");
  await session.done;
});

// Usefulness: keys wait for a read, and q and Ctrl+C still act during it.
test("only q and Ctrl+C act during a read", async () => {
  const session = await start({ read: () => new Promise(() => {}) });
  await session.press("r", "return");
  expect(session.output.screen).not.toContain("0/1 done ·");
  expect(session.output.screen).toContain("2 running");
  session.input.emit("keypress", "\x03", { name: "c", ctrl: true });
  expect(await session.done).toBe(130);
  expectRestored(session);
});

// Usefulness: a resize draws again from the held snapshot.
test("a resize redraws without a read", async () => {
  const session = await start();
  const before = session.output.chunks.length;
  session.output.emit("resize");
  expect(session.output.chunks.length).toBe(before + 1);
  expect(session.reads).toHaveLength(0);
  await session.press("q");
  await session.done;
});

// Usefulness: every end of the session restores the terminal and removes its handlers.
test.each([
  ["end of input", (s) => s.input.emit("end"), 0],
  ["a closed input", (s) => s.input.emit("close"), 0],
  ["SIGINT", (s) => s.signals.emit("SIGINT"), 130],
  ["SIGTERM", (s) => s.signals.emit("SIGTERM"), 143],
])("%s restores the terminal", async (_name, end, code) => {
  const session = await start();
  end(session);
  expect(await session.done).toBe(code);
  expectRestored(session);
});

// Usefulness: the Windows console host crashes when raw mode ends just before the alternate screen is
// left. Not redundant: the other cases check the end state only.
test("raw mode ends only after the alternate screen is left", async () => {
  const session = await start();
  const rawAtLeave = [];
  const write = session.output.write.bind(session.output);
  session.output.write = (text, callback) => {
    if (text === LEAVE) rawAtLeave.push(session.input.rawMode);
    return write(text, callback);
  };
  await session.press("q");
  expect(await session.done).toBe(0);
  expect(rawAtLeave).toEqual([true]);
  expectRestored(session);
});

// Usefulness: an output error ends the session, restores raw mode, and reaches the caller.
test("an output error restores the terminal and rejects", async () => {
  const session = await start();
  session.output.emit("error", new Error("EPIPE"));
  await expect(session.done).rejects.toThrow("EPIPE");
  expectRestored(session);
});

// Usefulness: a thrown read or draw error restores the terminal too.
test("a failed read or draw restores the terminal and rejects", async () => {
  const failedRead = await start({ read: async () => Promise.reject(new Error("no store")) });
  const readDone = expect(failedRead.done).rejects.toThrow("no store");
  await failedRead.press("r");
  await readDone;
  expectRestored(failedRead);

  const failedDraw = await start();
  failedDraw.output.fail = true;
  failedDraw.output.emit("resize");
  await expect(failedDraw.done).rejects.toThrow("write failed");
  expect(failedDraw.input.rawMode).toBe(false);
  expect(failedDraw.input.paused).toBe(true);
});

// Usefulness: the terminal is raw and every way out works before the first read ends.
test.each([
  ["q", (s) => s.input.emit("keypress", undefined, { name: "q" }), 0],
  ["Ctrl+C", (s) => s.input.emit("keypress", "\x03", { name: "c", ctrl: true }), 130],
  ["SIGINT", (s) => s.signals.emit("SIGINT"), 130],
  ["SIGTERM", (s) => s.signals.emit("SIGTERM"), 143],
  ["end of input", (s) => s.input.emit("end"), 0],
  ["a closed input", (s) => s.input.emit("close"), 0],
])("%s during the first read restores the terminal", async (_name, end, code) => {
  const input = new FakeInput();
  const output = new FakeOutput();
  const signals = new EventEmitter();
  const done = runStatusSession({ input, output, signals, read: () => new Promise(() => {}) });
  expect(input.rawMode).toBe(true);
  expect(output.screen).toContain("Reading...");
  input.emit("keypress", undefined, { name: "return" });
  output.emit("resize");
  expect(output.screen).toContain("Reading...");
  end({ input, output, signals });
  expect(await done).toBe(code);
  expectRestored({ input, output, signals });
});

// Usefulness: an output error during the first read ends the session like a later one.
test("an output error during the first read restores the terminal", async () => {
  const input = new FakeInput();
  const output = new FakeOutput();
  const signals = new EventEmitter();
  const done = runStatusSession({ input, output, signals, read: () => new Promise(() => {}) });
  output.emit("error", new Error("EPIPE"));
  await expect(done).rejects.toThrow("EPIPE");
  expectRestored({ input, output, signals });
});

// Usefulness: an empty first read leaves the screen at once.
test("an empty first read ends the session with 0", async () => {
  const session = await start({ snapshot: { batches: [], roleRuns: [] } });
  expect(await session.done).toBe(0);
  expectRestored(session);
});

// Usefulness: only a command or a next step wraps, and the session turns wrapping off otherwise.
test("automatic wrap is off except around a line that must wrap", async () => {
  const snapshot = snapshotOf("running", "active");
  snapshot.roleRuns[0].next = "agent-loop role abort --reason <reason>";
  const session = await start({ snapshot });
  expect(session.output.chunks[0]).toBe("\x1b[?1049h\x1b[?25l\x1b[?7l");
  expect(session.output.screen).not.toContain("\x1b[?7h");
  await session.press("down", "return");
  expect(session.output.screen).toContain(
    "\x1b[?7hNext: agent-loop role abort --reason <reason>\x1b[?7l\n",
  );
  expect(session.output.screen.split("\x1b[?7h")).toHaveLength(2);
  await session.press("q");
  expectRestored(session);
});
