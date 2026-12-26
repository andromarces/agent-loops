import { EventEmitter } from "node:events";
import { expect, test } from "vite-plus/test";
import { runStatusSession } from "../../src/status/session.mjs";

const LEAVE = "\x1b[?25h\x1b[?1049l";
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

function start({ snapshot = snapshotOf("running", "active"), read } = {}) {
  const input = new FakeInput();
  const output = new FakeOutput();
  const signals = new EventEmitter();
  let next = snapshot;
  const reads = [];
  const done = runStatusSession({
    input,
    output,
    signals,
    snapshot,
    read:
      read ??
      (async () => {
        reads.push(next);
        return next;
      }),
  });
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
        await new Promise((resolve) => setImmediate(resolve));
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
  const session = start();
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
  const session = start();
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
  const session = start();
  await session.press("return", "return");
  session.store({ batches: [], roleRuns: [] });
  await session.press("r");
  expect(session.output.screen).toContain("No batch or role run");
  await session.press("q");
  await session.done;
});

// Usefulness: keys wait for a read, and q and Ctrl+C still act during it.
test("only q and Ctrl+C act during a read", async () => {
  const session = start({ read: () => new Promise(() => {}) });
  await session.press("r", "return");
  expect(session.output.screen).not.toContain("0/1 done ·");
  expect(session.output.screen).toContain("2 running");
  session.input.emit("keypress", "\x03", { name: "c", ctrl: true });
  expect(await session.done).toBe(130);
  expectRestored(session);
});

// Usefulness: a resize draws again from the held snapshot.
test("a resize redraws without a read", async () => {
  const session = start();
  const before = session.output.chunks.length;
  session.output.emit("resize");
  expect(session.output.chunks.length).toBe(before + 1);
  expect(session.reads).toHaveLength(0);
  await session.press("q");
  await session.done;
});

// Usefulness: every end of the session restores the terminal and removes its listeners.
test.each([
  ["end of input", (s) => s.input.emit("end"), 0],
  ["a closed input", (s) => s.input.emit("close"), 0],
  ["SIGINT", (s) => s.signals.emit("SIGINT"), 130],
  ["SIGTERM", (s) => s.signals.emit("SIGTERM"), 143],
])("%s restores the terminal", async (_name, end, code) => {
  const session = start();
  end(session);
  expect(await session.done).toBe(code);
  expectRestored(session);
});

// Usefulness: an output error ends the session, restores raw mode, and reaches the caller.
test("an output error restores the terminal and rejects", async () => {
  const session = start();
  session.output.emit("error", new Error("EPIPE"));
  await expect(session.done).rejects.toThrow("EPIPE");
  expectRestored(session);
});

// Usefulness: a thrown read or draw error restores the terminal too.
test("a failed read or draw restores the terminal and rejects", async () => {
  const failedRead = start({ read: async () => Promise.reject(new Error("no store")) });
  const readDone = expect(failedRead.done).rejects.toThrow("no store");
  await failedRead.press("r");
  await readDone;
  expectRestored(failedRead);

  const failedDraw = start();
  failedDraw.output.fail = true;
  failedDraw.output.emit("resize");
  await expect(failedDraw.done).rejects.toThrow("write failed");
  expect(failedDraw.input.rawMode).toBe(false);
  expect(failedDraw.input.paused).toBe(true);
});
