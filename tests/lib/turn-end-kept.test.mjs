import { spawn } from "node:child_process";
import { expect, test, vi } from "vite-plus/test";
import { readProcessTableSync } from "../../src/lib/exec-tree.mjs";
import { addKeptPids, checkKeptPids, keptPidsOf } from "../../src/lib/turn-end-kept.mjs";
import { processExists } from "../process-helpers.mjs";

const IS_WINDOWS = process.platform === "win32";

// Counts the state writes of one case, so a check that writes one is visible.
const writes = vi.hoisted(() => ({ calls: 0 }));
vi.mock("../../src/lib/atomic-write.mjs", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    writeFileAtomic: (...args) => {
      writes.calls += 1;
      return real.writeFileAtomic(...args);
    },
  };
});

// One process-table row per `[pid, start]` pair, in the shape that the cleanup read uses.
function tableOf(rows) {
  return new Map(rows.map(([pid, start]) => [pid, { pid, ppid: 1, start }]));
}

// A process-table read that fails.
const failedRead = () => null;

// Usefulness: acceptance (#2288) — a kept live pid warns at the next dispatch, with its pid.
// Process: the liveness and the stamp come from the real process table.
test.skipIf(IS_WINDOWS)(
  "a kept live process is named in one warning at the next dispatch",
  async () => {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
    });
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await vi.waitFor(() => expect(readProcessTableSync().get(child.pid)?.start).toBeDefined(), {
        timeout: 5000,
      });
      const start = readProcessTableSync().get(child.pid).start;
      const role = { keptTurnEndPids: [{ pid: child.pid, start }] };
      expect(checkKeptPids(role, { roleName: "worker" })).toBe(false);
      expect(role.keptTurnEndPids).toEqual([{ pid: child.pid, start }]);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0][0])).toContain("pid " + child.pid);
    } finally {
      warn.mockRestore();
      child.kill("SIGKILL");
      await vi.waitFor(() => expect(processExists(child.pid)).toBe(false), { timeout: 5000 });
    }
  },
);

// Usefulness: acceptance (#2288) — a stamp from another parent time zone still matches at the check.
// Process: the kept pid and its stamp come from one real child and the real process table.
test.skipIf(IS_WINDOWS)(
  "a kept live pid still warns when the parent time zone changes",
  async () => {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
    });
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      vi.stubEnv("TZ", "UTC0");
      await vi.waitFor(() => expect(readProcessTableSync().get(child.pid)?.start).toBeDefined(), {
        timeout: 5000,
      });
      const start = readProcessTableSync().get(child.pid).start;
      vi.stubEnv("TZ", "Asia/Tokyo");
      const role = { keptTurnEndPids: [{ pid: child.pid, start }] };
      expect(checkKeptPids(role, { roleName: "worker" })).toBe(false);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0][0])).toContain("pid " + child.pid);
    } finally {
      warn.mockRestore();
      vi.unstubAllEnvs();
      child.kill("SIGKILL");
      await vi.waitFor(() => expect(processExists(child.pid)).toBe(false), { timeout: 5000 });
    }
  },
);

// Usefulness: acceptance (#2288) — a reused pid with another stamp is dropped without a warning.
test("a kept pid with a different start stamp is dropped without a warning", () => {
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const role = { keptTurnEndPids: [{ pid: 4242, start: "old" }] };
    const changed = checkKeptPids(role, {
      roleName: "worker",
      readTable: () => tableOf([[4242, "new"]]),
    });
    expect(changed).toBe(true);
    expect("keptTurnEndPids" in role).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  } finally {
    warn.mockRestore();
  }
});

// Usefulness: acceptance (#2288) — a failed read warns once and keeps the kept set unchanged.
test("a failed read warns once and keeps the kept set unchanged", () => {
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  const kept = [{ pid: 4242, start: "old" }];
  try {
    const role = { keptTurnEndPids: kept };
    expect(checkKeptPids(role, { roleName: "worker", readTable: failedRead })).toBe(false);
    expect(role.keptTurnEndPids).toBe(kept);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain("did not run");
  } finally {
    warn.mockRestore();
  }
});

// Usefulness: acceptance (#2288) — an unchanged kept set writes no state and changes nothing.
test("an unchanged kept set makes no state write", () => {
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  const kept = [{ pid: 4242, start: "same" }];
  writes.calls = 0;
  try {
    const role = { keptTurnEndPids: kept };
    expect(
      checkKeptPids(role, { roleName: "worker", readTable: () => tableOf([[4242, "same"]]) }),
    ).toBe(false);
    expect(role.keptTurnEndPids).toBe(kept);
    expect(writes.calls).toBe(0);
  } finally {
    warn.mockRestore();
  }
});

// Usefulness: acceptance (#2288) — the cap drops a later insert and its warning names the count.
test("an insert past the cap logs a warning that names the dropped count", () => {
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const kept = Array.from({ length: 20 }, (_, index) => ({
      pid: 1000 + index,
      start: "s" + index,
    }));
    const role = { keptTurnEndPids: kept };
    const dropped = addKeptPids(
      role,
      [
        { pid: 5000, start: "new" },
        { pid: 5001, start: "newer" },
      ],
      { roleName: "worker" },
    );
    expect(dropped).toBe(2);
    expect(role.keptTurnEndPids).toHaveLength(20);
    expect(role.keptTurnEndPids).toEqual(kept);
    const logged = warn.mock.calls.map((call) => String(call[0])).join("\n");
    expect(logged).toContain("dropped 2");
    expect(logged).toContain("20-entry cap");
  } finally {
    warn.mockRestore();
  }
});

// Usefulness: acceptance (#2288) — a new survivor joins the earlier pids that are still alive.
test("a new survivor joins the earlier pids that are still alive", () => {
  const role = { keptTurnEndPids: [{ pid: 1000, start: "a" }] };
  addKeptPids(role, [{ pid: 2000, start: "b" }], { roleName: "worker" });
  expect(role.keptTurnEndPids).toEqual([
    { pid: 1000, start: "a" },
    { pid: 2000, start: "b" },
  ]);
});

// Usefulness: acceptance (#2288) — a malformed kept set reads as empty and warns once.
test("a malformed kept set reads as empty and logs a warning", () => {
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    for (const value of [
      "nope",
      [{}],
      [{ pid: 0, start: "x" }],
      [{ pid: 42 }],
      [
        { pid: 42, start: "a" },
        { pid: 42, start: "b" },
      ],
      Array.from({ length: 21 }, (_, index) => ({ pid: 100 + index, start: "s" + index })),
    ]) {
      const role = { keptTurnEndPids: value };
      expect(keptPidsOf(role, { roleName: "worker" })).toEqual([]);
    }
    expect(warn).toHaveBeenCalledTimes(6);
  } finally {
    warn.mockRestore();
  }
});
