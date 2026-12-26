import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execa } from "execa";
import { expect, test, vi } from "vite-plus/test";
import { UNREADABLE_MESSAGE } from "../../src/lib/error-message.mjs";
import { killTreeOnExit } from "../../src/lib/exec-tree.mjs";
import { removePath } from "../fs-helpers.mjs";
import { processExists } from "../process-helpers.mjs";
import {
  beginEvidenceRead,
  cancelOnSigInt,
  canceledError,
  forceCancelSignal,
  SIGINT_MESSAGE,
} from "../../src/lib/sigint.mjs";

const IS_WINDOWS = process.platform === "win32";

// Usefulness: verifies the shared cancel error keeps the SIGINT text and adds a caller field (#1889).
test("canceledError keeps the SIGINT message and adds a caller field", () => {
  const run = { status: "canceled" };

  const sigint = canceledError();
  const testCmd = canceledError("test command canceled", { testRun: run });

  expect(sigint).toMatchObject({ message: SIGINT_MESSAGE, isCanceled: true });
  expect(testCmd).toMatchObject({
    message: "test command canceled",
    isCanceled: true,
    testRun: run,
  });
});

// Usefulness: acceptance (#669) — the first SIGINT cancels the run and the process stays alive, so
// the run handler can set exit 130 and write its transcript; the listener stays registered.
test("the first SIGINT aborts the controller and keeps the listener", () => {
  const exit = vi.spyOn(process, "exit").mockImplementation(() => {});
  const before = process.listenerCount("SIGINT");
  const controller = new AbortController();
  const remove = cancelOnSigInt(controller);
  try {
    process.emit("SIGINT");
    expect(controller.signal.aborted).toBe(true);
    expect(exit).not.toHaveBeenCalled();
    expect(process.listenerCount("SIGINT")).toBe(before + 1);
  } finally {
    remove();
    exit.mockRestore();
  }
  expect(process.listenerCount("SIGINT")).toBe(before);
});

// Usefulness: verifies the force-cancel signal of a run fires on the second SIGINT only, so the
// evidence snapshot of a canceled turn survives the first cancel and ends on the second (#729).
test("the force-cancel signal aborts on the second SIGINT and not on the first", () => {
  const exit = vi.spyOn(process, "exit").mockImplementation(() => {});
  const controller = new AbortController();
  const remove = cancelOnSigInt(controller);
  try {
    const force = forceCancelSignal(controller.signal);
    process.emit("SIGINT");
    expect(controller.signal.aborted).toBe(true);
    expect(force.aborted).toBe(false);
    process.emit("SIGINT");
    expect(force.aborted).toBe(true);
  } finally {
    remove();
    exit.mockRestore();
  }
});

// Usefulness: verifies a second SIGINT during an evidence read defers the exit so the run can write
// its result, and that a hung write still ends at the bound with the final write, and that a third
// SIGINT exits at once (#729).
test("the second SIGINT defers the exit while an evidence read runs, with a bounded fallback", async () => {
  vi.useFakeTimers();
  const exit = vi.spyOn(process, "exit").mockImplementation(() => {});
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  const onForceExit = vi.fn();
  const controller = new AbortController();
  const remove = cancelOnSigInt(controller, { onForceExit });
  const end = beginEvidenceRead(forceCancelSignal(controller.signal));
  try {
    process.emit("SIGINT");
    process.emit("SIGINT");
    expect(forceCancelSignal(controller.signal).aborted).toBe(true);
    expect(exit).not.toHaveBeenCalled();
    expect(onForceExit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(4900);
    expect(exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(onForceExit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(130);
  } finally {
    end();
    remove();
    exit.mockRestore();
    errorSpy.mockRestore();
    vi.useRealTimers();
  }

  const exitAgain = vi.spyOn(process, "exit").mockImplementation(() => {});
  const second = new AbortController();
  const removeSecond = cancelOnSigInt(second);
  const endSecond = beginEvidenceRead(forceCancelSignal(second.signal));
  try {
    process.emit("SIGINT");
    process.emit("SIGINT");
    expect(exitAgain).not.toHaveBeenCalled();
    process.emit("SIGINT");
    expect(exitAgain).toHaveBeenCalledWith(130);
  } finally {
    endSecond();
    removeSecond();
    exitAgain.mockRestore();
  }
});

// Usefulness: acceptance (#669) — a second SIGINT ends a stalled cleanup at once with exit 130, so
// the `on` listener does not trap the user in a run that ignores the cancel.
test("a second SIGINT ends the process with exit code 130", () => {
  const exit = vi.spyOn(process, "exit").mockImplementation(() => {});
  const remove = cancelOnSigInt(new AbortController());
  try {
    process.emit("SIGINT");
    process.emit("SIGINT");
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(130);
  } finally {
    remove();
    exit.mockRestore();
  }
});

// Usefulness: acceptance (#1405) — a final write whose error `message` getter throws logs the
// placeholder and still exits 130, so a hostile getter never escapes the second-SIGINT catch.
test("a second SIGINT logs the placeholder when the final write error is unreadable", () => {
  const exit = vi.spyOn(process, "exit").mockImplementation(() => {});
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  const remove = cancelOnSigInt(new AbortController(), {
    onForceExit: () => {
      throw Object.defineProperty(new Error("final write failed"), "message", {
        get() {
          throw new Error("getter boom");
        },
      });
    },
  });
  try {
    process.emit("SIGINT");
    process.emit("SIGINT");
    expect(errorSpy.mock.calls.flat().join(" ")).toContain(UNREADABLE_MESSAGE);
    expect(exit).toHaveBeenCalledWith(130);
  } finally {
    remove();
    exit.mockRestore();
    errorSpy.mockRestore();
  }
});

// Process: the force kill must reach a real child tree, which a call in this process cannot model.
// Usefulness: acceptance (#669) — the second SIGINT force-kills a live child that ignores SIGTERM,
// runs the final write before the exit, and ends with exit 130, so no child outlives the run. A
// failed final write still ends the process.
test.each([
  ["a final write that succeeds", () => {}],
  [
    "a final write that throws",
    () => {
      throw new Error("disk full");
    },
  ],
])(
  "the second SIGINT kills a SIGTERM-resistant child, writes, and exits 130 (%s)",
  async (_, write) => {
    const dir = await mkdtemp(join(tmpdir(), "sigint-force-"));
    const pidFile = join(dir, "child.pid");
    const script =
      'process.on("SIGTERM", () => {});' +
      'require("fs").writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000);';
    const subprocess = killTreeOnExit(
      execa(process.execPath, ["-e", script, pidFile], {
        reject: false,
        cleanup: true,
        killDescendants: true,
      }),
    );
    const order = [];
    const exit = vi.spyOn(process, "exit").mockImplementation((code) => order.push(`exit ${code}`));
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const remove = cancelOnSigInt(new AbortController(), {
      onForceExit: () => {
        order.push("write");
        write();
      },
    });
    let pid;
    try {
      await vi.waitFor(
        async () => {
          pid = Number(await readFile(pidFile, "utf8").catch(() => ""));
          expect(pid).toBeGreaterThan(0);
        },
        { timeout: 20_000, interval: 100 },
      );
      process.emit("SIGINT");
      process.emit("SIGINT");
      expect(order).toEqual(["write", "exit 130"]);
      await vi.waitFor(() => expect(processExists(pid)).toBe(false), {
        timeout: 5000,
        interval: 100,
      });
    } finally {
      remove();
      exit.mockRestore();
      errorSpy.mockRestore();
      await subprocess;
      await removePath(dir);
    }
  },
  40_000,
);

// Usefulness: acceptance (#669) — a write in flight that never finishes holds the exit for the
// bound only, so a stalled consumer cannot trap the user in a run that was told to stop twice.
test("the second SIGINT waits for a pending write for at most the bound, then exits 130", async () => {
  vi.useFakeTimers();
  const exit = vi.spyOn(process, "exit").mockImplementation(() => {});
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  const remove = cancelOnSigInt(new AbortController(), {
    onForceExit: () => new Promise(() => {}),
  });
  try {
    process.emit("SIGINT");
    process.emit("SIGINT");
    await vi.advanceTimersByTimeAsync(1900);
    expect(exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(exit).toHaveBeenCalledWith(130);
  } finally {
    remove();
    exit.mockRestore();
    errorSpy.mockRestore();
    vi.useRealTimers();
  }
});

/**
 * Writes a child script that starts a command tree in its own session, so the process-group signal of
 * execa cannot reach it. It records both pids and returns the paths that the tests read.
 */
async function setUpTreeEndChild(resistant) {
  const dir = await mkdtemp(join(tmpdir(), "sigint-tree-"));
  const childPidFile = join(dir, "child.pid");
  const treePidFile = join(dir, "tree.pid");
  const orphanFile = join(dir, "orphan.txt");
  const script = [
    'const { spawn } = require("node:child_process");',
    'const { writeFileSync } = require("node:fs");',
    resistant ? 'process.on("SIGTERM", () => {});' : "",
    `writeFileSync(${JSON.stringify(childPidFile)}, String(process.pid));`,
    `const tree = spawn("/bin/sh", ["-c", ${JSON.stringify(`sleep 1; echo ORPHAN > ${orphanFile}; sleep 60`)}], { detached: true, stdio: "ignore" });`,
    `writeFileSync(${JSON.stringify(treePidFile)}, String(tree.pid));`,
    "setInterval(() => {}, 1000);",
  ].join("\n");
  return { dir, childPidFile, treePidFile, orphanFile, script };
}

async function readPidFile(file) {
  const pid = Number(await readFile(file, "utf8").catch(() => ""));
  return Number.isInteger(pid) && pid > 0 ? pid : undefined;
}

// Usefulness: acceptance (#1326) — the first SIGINT ends a descendant that left the child process
// group. A cancel leaves no writer in the work tree. Not redundant: no other first-SIGINT test has
// a descendant outside the group.
test.skipIf(IS_WINDOWS)(
  "the first SIGINT ends a descendant that left the child process group",
  async () => {
    const { dir, childPidFile, treePidFile, orphanFile, script } = await setUpTreeEndChild(false);
    const controller = new AbortController();
    const subprocess = killTreeOnExit(
      execa(process.execPath, ["-e", script], {
        reject: false,
        cleanup: true,
        killDescendants: true,
        cancelSignal: controller.signal,
      }),
      { treeEnd: true },
    );
    const exit = vi.spyOn(process, "exit").mockImplementation(() => {});
    const remove = cancelOnSigInt(controller);
    const pids = [];
    try {
      await vi.waitFor(
        async () => {
          const child = await readPidFile(childPidFile);
          const tree = await readPidFile(treePidFile);
          expect({ child, tree }).toEqual({ child: expect.any(Number), tree: expect.any(Number) });
          pids.splice(0, pids.length, child, tree);
        },
        { timeout: 20_000, interval: 100 },
      );
      process.emit("SIGINT");
      expect(controller.signal.aborted).toBe(true);
      expect(exit).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(processExists(pids[1])).toBe(false), {
        timeout: 4_000,
        interval: 100,
      });
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      expect(await readFile(orphanFile, "utf8").catch(() => null)).toBe(null);
    } finally {
      pids.forEach((pid) => processExists(pid) && process.kill(pid, "SIGKILL"));
      remove();
      exit.mockRestore();
      await subprocess;
      await removePath(dir);
    }
  },
  40_000,
);

// Usefulness: acceptance (#1326) — the second SIGINT also ends a descendant that left the child
// process group, with exit 130. Not redundant: it covers the force branch, which a pre-aborted
// controller reaches without the first branch.
test.skipIf(IS_WINDOWS)(
  "the second SIGINT ends a descendant that left the child process group",
  async () => {
    const { dir, childPidFile, treePidFile, script } = await setUpTreeEndChild(true);
    const subprocess = killTreeOnExit(
      execa(process.execPath, ["-e", script], {
        reject: false,
        cleanup: true,
        killDescendants: true,
      }),
      { treeEnd: true },
    );
    const controller = new AbortController();
    controller.abort();
    const exit = vi.spyOn(process, "exit").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const remove = cancelOnSigInt(controller);
    const pids = [];
    try {
      await vi.waitFor(
        async () => {
          const child = await readPidFile(childPidFile);
          const tree = await readPidFile(treePidFile);
          expect({ child, tree }).toEqual({ child: expect.any(Number), tree: expect.any(Number) });
          pids.splice(0, pids.length, child, tree);
        },
        { timeout: 20_000, interval: 100 },
      );
      process.emit("SIGINT");
      expect(exit).toHaveBeenCalledWith(130);
      await vi.waitFor(() => expect(pids.some(processExists)).toBe(false), {
        timeout: 5_000,
        interval: 100,
      });
    } finally {
      pids.forEach((pid) => processExists(pid) && process.kill(pid, "SIGKILL"));
      remove();
      exit.mockRestore();
      errorSpy.mockRestore();
      await subprocess;
      await removePath(dir);
    }
  },
  40_000,
);

/** Runs `body` with `process.exit` and `console.error` mocked and a Windows console-event opt-in. */
async function withConsoleEvents(options, body) {
  const exit = vi.spyOn(process, "exit").mockImplementation(() => {});
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  const controller = new AbortController();
  const remove = cancelOnSigInt(controller, { consoleEvents: true, platform: "win32", ...options });
  const logged = () => errorSpy.mock.calls.flat().join("\n");
  try {
    await body({ controller, exit, logged, remove });
  } finally {
    remove();
    exit.mockRestore();
    errorSpy.mockRestore();
  }
}

// Usefulness: acceptance (#2588) — Ctrl+Break cancels like the first SIGINT and forces on the second
// event with exit 130. Not redundant: no other test emits SIGBREAK.
test("SIGBREAK cancels on the first event and forces the exit on the second", async () => {
  const onForceExit = vi.fn();
  await withConsoleEvents({ onForceExit }, ({ controller, exit, logged }) => {
    process.emit("SIGBREAK");
    expect(controller.signal.aborted).toBe(true);
    expect(exit).not.toHaveBeenCalled();
    process.emit("SIGBREAK");
    expect(onForceExit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(130);
    expect(logged()).toContain("SIGBREAK: ending the child processes");
    expect(logged()).not.toContain("second SIGINT");
  });
});

// Usefulness: acceptance (#2588) — a console close has a deadline, so its first event runs the
// forced steps, also while an evidence read runs. Not redundant: no other event forces on the first.
test.each([
  ["with no read", () => () => {}],
  ["while an evidence read runs", beginEvidenceRead],
])("SIGHUP runs the forced steps at once with exit 130 (%s)", async (_, begin) => {
  const onForceExit = vi.fn();
  await withConsoleEvents({ onForceExit }, ({ controller, exit, logged }) => {
    const end = begin(forceCancelSignal(controller.signal));
    process.emit("SIGHUP");
    end();
    expect(controller.signal.aborted).toBe(true);
    expect(forceCancelSignal(controller.signal).aborted).toBe(true);
    expect(onForceExit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(130);
    expect(logged()).toContain("SIGHUP: ending the child processes");
    expect(logged()).not.toContain("second SIGINT");
  });
});

// Usefulness: acceptance (#2588) — a close ends the live trees before the abort, so the kill of the
// abort does not compete with the tree end, and aborts before the write. Not redundant: no other test
// observes the order of the forced steps.
test("SIGHUP ends the live trees before it aborts the run and writes", async () => {
  const order = [];
  let release;
  const run = new Promise((resolve) => {
    release = resolve;
  });
  // A live run without a process: the tree end reads `nodeChildProcess` on Windows and calls `kill`
  // on POSIX, and the exit state keeps Windows from a real `taskkill`.
  const nodeChildProcess = () => {
    order.push("tree end");
    return { pid: 4242, exitCode: 0, signalCode: null };
  };
  Object.defineProperty(run, "nodeChildProcess", { get: nodeChildProcess });
  killTreeOnExit(Object.assign(run, { pid: 4242, kill: () => order.push("tree end") > 0 }));
  try {
    const onForceExit = () => {
      order.push("write");
    };
    await withConsoleEvents({ onForceExit }, ({ controller }) => {
      controller.signal.addEventListener("abort", () => order.push("abort"));
      process.emit("SIGHUP");
      expect(order).toEqual(["tree end", "abort", "write"]);
    });
  } finally {
    release();
    await run;
  }
});

// Usefulness: acceptance (#2588) — a close after a cancel, also during a deferred exit, runs the
// forced steps once. Not redundant: it covers the deferred-exit timer, which must not run them again.
test.each([
  ["after a first Ctrl+C", 1],
  ["during a deferred exit", 2],
])("SIGHUP runs the forced steps once %s", async (_, interrupts) => {
  vi.useFakeTimers();
  const onForceExit = vi.fn();
  try {
    await withConsoleEvents({ onForceExit }, async ({ controller, exit }) => {
      const end = beginEvidenceRead(forceCancelSignal(controller.signal));
      for (let sent = 0; sent < interrupts; sent += 1) process.emit("SIGINT");
      expect(exit).not.toHaveBeenCalled();
      process.emit("SIGHUP");
      expect(onForceExit).toHaveBeenCalledTimes(1);
      expect(exit).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(6000);
      expect(onForceExit).toHaveBeenCalledTimes(1);
      expect(exit).toHaveBeenCalledTimes(1);
      end();
    });
  } finally {
    vi.useRealTimers();
  }
});

// Usefulness: acceptance (#2588) — only an opted-in caller on Windows listens for the console
// events, and the one remover removes every listener. Not redundant: no other test counts them.
test.each([
  ["an opted-in caller on Windows", { consoleEvents: true, platform: "win32" }, 1],
  ["an opted-in caller on Linux", { consoleEvents: true, platform: "linux" }, 0],
  ["an opted-in caller on macOS", { consoleEvents: true, platform: "darwin" }, 0],
  ["a caller with no opt-in", { platform: "win32" }, 0],
])("console event listeners for %s", (_, options, added) => {
  const counts = () => ["SIGBREAK", "SIGHUP"].map((name) => process.listenerCount(name));
  const before = counts();
  const remove = cancelOnSigInt(new AbortController(), options);
  try {
    expect(counts()).toEqual(before.map((count) => count + added));
  } finally {
    remove();
  }
  expect(counts()).toEqual(before);
});
