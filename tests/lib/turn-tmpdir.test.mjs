import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { spawn } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { expect, test, vi } from "vite-plus/test";
import {
  recheckKeptTurnTmpdir,
  removeAbandonedTurnTmpdir,
  withTurnTmpdir,
} from "../../src/lib/turn-tmpdir.mjs";
import { INHERITED_TMPDIR_ENV } from "../../src/lib/inherited-tmpdir.mjs";
import { processStartTime } from "../../src/lib/process-identity.mjs";
import { ProcessReadError } from "../../src/lib/process-ancestry.mjs";
import { removePath } from "../fs-helpers.mjs";
import { deadPid, processExists } from "../process-helpers.mjs";

const TMP_VARS = ["TMPDIR", "TEMP", "TMP", "AGENT_LOOP_RUNS_ROOT"];

// Runs `body(root, base)` with the inherited temporary directory set to a fresh `root`, and the
// runs root beside it, so the registry of turn directories adds no entry to `root`.
async function withRoot(body) {
  const base = await mkdtemp(join(tmpdir(), "turn-tmpdir-"));
  const saved = TMP_VARS.map((name) => process.env[name]);
  const root = join(base, "root");
  mkdirSync(root);
  for (const name of TMP_VARS) process.env[name] = root;
  process.env.AGENT_LOOP_RUNS_ROOT = join(base, "runs");
  try {
    return await body(root, base);
  } finally {
    TMP_VARS.forEach((name, i) => {
      if (saved[i] === undefined) delete process.env[name];
      else process.env[name] = saved[i];
    });
    await removePath(base);
  }
}

// Usefulness: ADR 0207 — an inherited GIT_TRACE2_EVENT belongs to the caller, so the runtime neither
// overrides it nor reads a turn trace2 directory, and the turn carries no hook evidence.
test("withTurnTmpdir keeps an inherited trace2 target", async () => {
  await withRoot(async (root) => {
    const saved = process.env.GIT_TRACE2_EVENT;
    process.env.GIT_TRACE2_EVENT = join(root, "caller-trace2");
    try {
      let env;
      let evidence;
      await withTurnTmpdir(
        async (turnEnv) => {
          env = turnEnv;
        },
        {
          onTurnEvidence: async (value) => {
            evidence = value;
          },
        },
      );
      expect(env.GIT_TRACE2_EVENT).toBeUndefined();
      expect(existsSync(join(env.TMPDIR, "trace2"))).toBe(false);
      expect(evidence).toEqual({ trace2Dir: null, slotLogPath: expect.any(String) });
    } finally {
      if (saved === undefined) delete process.env.GIT_TRACE2_EVENT;
      else process.env.GIT_TRACE2_EVENT = saved;
    }
  });
});

// Usefulness: acceptance (#2185) — a relative body-lock override must not resolve against each
// turn directory: the parent pins one absolute root that two turns inherit.
test("two turns with different temporary directories inherit one absolute body-lock root", async () => {
  await withRoot(async () => {
    const saved = process.env.AGENT_LOOP_BODY_LOCKS_ROOT;
    process.env.AGENT_LOOP_BODY_LOCKS_ROOT = "relative-body-locks";
    try {
      const turns = [];
      for (let i = 0; i < 2; i++) {
        await withTurnTmpdir(async (env) => {
          turns.push({ root: env.AGENT_LOOP_BODY_LOCKS_ROOT, dir: env.TMPDIR });
        });
      }
      expect(turns[0].root).toBeDefined();
      expect(isAbsolute(turns[0].root)).toBe(true);
      expect(turns[1].root).toBe(turns[0].root);
      expect(turns[0].dir).not.toBe(turns[1].dir);
    } finally {
      if (saved === undefined) delete process.env.AGENT_LOOP_BODY_LOCKS_ROOT;
      else process.env.AGENT_LOOP_BODY_LOCKS_ROOT = saved;
    }
  });
});

// Usefulness: verifies a directory that replaces the turn directory before the removal starts keeps
// its content, because the removal acts only on the directory that the runtime created.
test("a replacement of the turn directory loses no content", async () => {
  await withRoot(async (root, base) => {
    let sentinel;
    await withTurnTmpdir(async (env) => {
      renameSync(env.TMPDIR, join(base, "moved"));
      mkdirSync(env.TMPDIR);
      sentinel = join(env.TMPDIR, "sentinel.txt");
      writeFileSync(sentinel, "keep\n");
    });
    expect(existsSync(sentinel)).toBe(true);
    expect(readdirSync(root)).toHaveLength(1);
  });
});

// Usefulness: verifies a directory that replaces the turn directory while the removal runs is not
// removed by the final `rmdir`, so the removal never deletes a directory it did not create.
// Windows refuses to rename a directory that another process holds as its working directory, which
// the helper does while it deletes. The swap then fails, the removal finishes, and nothing of
// another directory is at risk. The test accepts that outcome only when the rename was refused.
test("a replacement during the removal keeps its empty directory", async () => {
  await withRoot(async (root) => {
    // Windows cannot swap, so a short tree keeps its file creation within the test timeout.
    const TOP = process.platform === "win32" ? 20 : 200;
    let replacement;
    let swap = "never tried";
    await withTurnTmpdir(async (env) => {
      for (let d = 0; d < TOP; d++) {
        mkdirSync(join(env.TMPDIR, `d${d}`));
        for (let f = 0; f < 10; f++) writeFileSync(join(env.TMPDIR, `d${d}`, `f${f}`), "x");
      }
      replacement = env.TMPDIR;
      // Swaps as soon as the removal has started deleting content.
      const poll = setInterval(() => {
        try {
          if (readdirSync(replacement).length >= TOP) return;
        } catch {
          // The directory is mid-removal or gone: the next tick or the end of the test decides.
          return;
        }
        clearInterval(poll);
        try {
          renameSync(replacement, join(root, "moved"));
          mkdirSync(replacement);
          swap = "swapped";
        } catch (err) {
          swap = `refused ${err.code}`;
        }
      }, 1);
      setTimeout(() => clearInterval(poll), 20_000).unref();
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    if (process.platform === "win32") {
      // The rename can be refused, and a tree this short can be gone before the first poll.
      expect(swap === "swapped" || swap.startsWith("refused") || swap === "never tried").toBe(true);
    } else {
      expect(swap).toBe("swapped");
    }
    if (swap === "swapped") {
      expect(existsSync(replacement)).toBe(true);
      expect(readdirSync(root).sort()).toEqual(["moved", basename(replacement)].sort());
    } else {
      // No swap happened on this run, so the removal finished normally.
      expect(existsSync(replacement)).toBe(false);
    }
  });
}, 60_000);

// Usefulness: verifies a recorded directory whose name is not a turn directory name is never
// removed, so an edited state file cannot steer the removal at another directory.
test("an abandoned-directory record with another name removes nothing", async () => {
  await withRoot(async (root) => {
    const other = join(root, "keep-me");
    mkdirSync(other);
    writeFileSync(join(other, "sentinel.txt"), "keep\n");
    await removeAbandonedTurnTmpdir({ dir: other, parentReal: root, device: "1", inode: "1" });
    expect(existsSync(join(other, "sentinel.txt"))).toBe(true);
  });
});

// The record that `onCreated` would hand over for a directory that a test made, with the identity
// of that directory and the given recorded child.
// A Windows table row created `micros` microseconds after the whole second `second`.
function rowAt(pid, ppid, second, micros, name = "node.exe") {
  return { pid, ppid, created: second, createdMicros: second * 1_000_000 + micros, name };
}

function abandonedRecord(root, child) {
  const dir = join(root, "al-abc123");
  mkdirSync(dir);
  writeFileSync(join(dir, "sentinel.txt"), "keep\n");
  const stat = lstatSync(dir, { bigint: true });
  return {
    dir,
    parentReal: dirname(realpathSync.native(dir)),
    device: String(stat.dev),
    inode: String(stat.ino),
    ...(child && { child }),
  };
}

// Usefulness: verifies issue #1207 review blocker 1, that a record the caller could not persist
// stops the turn before the child starts and leaves no turn directory behind.
test("a failed record of the turn directory stops the turn and removes the directory", async () => {
  await withRoot(async (root) => {
    let started = false;
    await expect(
      withTurnTmpdir(
        async () => {
          started = true;
        },
        {
          onCreated: async () => {
            throw new Error("state write failed");
          },
        },
      ),
    ).rejects.toThrow("state write failed");
    expect(started).toBe(false);
    expect(readdirSync(root)).toEqual([]);
  });
});

// Usefulness: verifies issue #1216 record origin, that a record whose parent is not the inherited
// temporary directory of the call removes nothing, so an edited state file cannot steer the removal
// at an `al-` directory elsewhere with its real identity.
test("an abandoned-directory record outside the inherited temporary directory removes nothing", async () => {
  await withRoot(async (root, base) => {
    const elsewhere = join(base, "elsewhere");
    mkdirSync(elsewhere);
    const record = abandonedRecord(elsewhere, { pid: await deadPid() });
    await removeAbandonedTurnTmpdir(record);
    expect(existsSync(join(record.dir, "sentinel.txt"))).toBe(true);
  });
});

// Usefulness: verifies issue #1207 review blocker 2, that a recorded child that still runs keeps
// the directory, because the recovery would delete a directory that the live child still uses.
test("an abandoned directory whose recorded child still runs is kept", async () => {
  await withRoot(async (root) => {
    const record = abandonedRecord(root, {
      pid: process.pid,
      startTime: (await processStartTime(process.pid)) ?? undefined,
    });
    await removeAbandonedTurnTmpdir(record);
    expect(existsSync(join(record.dir, "sentinel.txt"))).toBe(true);
  });
});

// Usefulness: verifies issue #1207 review blocker 2, that a record with no child pid keeps the
// directory, because no process of the dead turn can be ruled out.
test("an abandoned directory with no recorded child is kept", async () => {
  await withRoot(async (root) => {
    const record = abandonedRecord(root);
    await removeAbandonedTurnTmpdir(record);
    expect(existsSync(join(record.dir, "sentinel.txt"))).toBe(true);
  });
});

// Usefulness: verifies that the liveness check does not keep a directory forever, so a recorded
// child that has ended lets the removal run.
test("an abandoned directory whose recorded child has ended is removed", async () => {
  await withRoot(async (root) => {
    const record = abandonedRecord(root, { pid: await deadPid() });
    await removeAbandonedTurnTmpdir(record);
    expect(existsSync(record.dir)).toBe(false);
  });
});

// Usefulness: issue #2195 — after PID reuse, a boot-time process whose parent pid equals the dead
// child pid but whose creation time precedes the child start time is not a live descendant, so the
// directory is removed instead of leaking forever.
test.skipIf(process.platform !== "win32")(
  "an abandoned directory whose reused parent-pid row predates the child is removed",
  async () => {
    await withRoot(async (root) => {
      const childSecond = 1_790_000_000;
      const record = abandonedRecord(root, {
        pid: await deadPid(),
        startTime: `win32-creation:${childSecond}`,
      });
      await removeAbandonedTurnTmpdir(record, undefined, {
        readTable: async () => [
          {
            pid: 4242,
            ppid: record.child.pid,
            created: childSecond - 60,
            name: "csrss.exe",
          },
          { pid: 4244, ppid: 4242, created: childSecond + 5, name: "node.exe" },
        ],
      });
      expect(existsSync(record.dir)).toBe(false);
    });
  },
);

// Usefulness: issue #2195 — a genuine descendant created in the same second as the child is still a
// live descendant, so whole-second tolerance never removes a directory that a live process uses.
test.skipIf(process.platform !== "win32")(
  "an abandoned directory whose same-second descendant keeps it",
  async () => {
    await withRoot(async (root) => {
      const childSecond = 1_790_000_000;
      const record = abandonedRecord(root, {
        pid: await deadPid(),
        startTime: `win32-creation:${childSecond}`,
      });
      await recheckKeptTurnTmpdir(record, {
        readTable: async () => [
          { pid: 4243, ppid: record.child.pid, created: childSecond, name: "node.exe" },
        ],
      });
      expect(existsSync(join(record.dir, "sentinel.txt"))).toBe(true);
    });
  },
);

// Usefulness: issue #2499 acceptance — when the row that now has the recorded child pid was
// created after the child, the pid was reused, and its new child is not a descendant of the dead
// child, so the directory is removed. Not redundant: no other case has a later process at the
// recorded child pid, and this one fails while every row below the root is counted.
test.skipIf(process.platform !== "win32")(
  "an abandoned directory whose only descendant belongs to a later process with the child pid is removed",
  async () => {
    await withRoot(async (root) => {
      const childSecond = 1_790_000_000;
      const record = abandonedRecord(root, {
        pid: await deadPid(),
        startTime: `win32-creation:${childSecond}`,
      });
      await removeAbandonedTurnTmpdir(record, undefined, {
        readTable: async () => [
          rowAt(record.child.pid, 1, childSecond + 60, 0, "explorer.exe"),
          rowAt(4244, record.child.pid, childSecond + 61, 0),
        ],
      });
      expect(existsSync(record.dir)).toBe(false);
    });
  },
);

// Usefulness: issue #2499 fail-closed case — a direct child created before the later process is
// an orphan that the dead child started, so the directory stays. Not redundant: the row passes the
// existing child filter, and only the later-process rule can decide it.
test.skipIf(process.platform !== "win32")(
  "an abandoned directory whose orphan predates the later process with the child pid is kept",
  async () => {
    await withRoot(async (root) => {
      const childSecond = 1_790_000_000;
      const record = abandonedRecord(root, {
        pid: await deadPid(),
        startTime: `win32-creation:${childSecond}`,
      });
      await removeAbandonedTurnTmpdir(record, undefined, {
        readTable: async () => [
          rowAt(record.child.pid, 1, childSecond + 60, 0, "explorer.exe"),
          rowAt(4244, record.child.pid, childSecond + 5, 0),
        ],
      });
      expect(existsSync(join(record.dir, "sentinel.txt"))).toBe(true);
    });
  },
);

// Usefulness: issue #2437 — a direct child created strictly after the later process, inside the
// same second, is not a descendant of the dead child, and neither is a process below it. Not
// redundant: only the sub-second time orders these rows.
test.skipIf(process.platform !== "win32")(
  "an abandoned directory whose same-second child is later than the later process is removed",
  async () => {
    await withRoot(async (root) => {
      const childSecond = 1_790_000_000;
      const record = abandonedRecord(root, {
        pid: await deadPid(),
        startTime: `win32-creation:${childSecond}`,
      });
      await removeAbandonedTurnTmpdir(record, undefined, {
        readTable: async () => [
          rowAt(record.child.pid, 1, childSecond + 60, 100, "git.exe"),
          rowAt(4244, record.child.pid, childSecond + 60, 101, "conhost.exe"),
          rowAt(4245, 4244, childSecond + 60, 102),
        ],
      });
      expect(existsSync(record.dir)).toBe(false);
    });
  },
);

// Usefulness: issue #2437 fail-closed cases — an equal, missing, or unreadable sub-second time
// orders nothing, so the directory stays, also when the whole seconds differ. Not redundant: each
// case removes the strict order on a different row.
test.skipIf(process.platform !== "win32").each([
  ["equal times", { createdMicros: 100 }, { createdMicros: 100 }],
  ["no time on the child", { createdMicros: 100 }, {}],
  ["no time on the later process", {}, { createdMicros: 101 }],
  ["an unreadable time on the child", { createdMicros: 100 }, { createdMicros: "soon" }],
  ["an unreadable time on the later process", { createdMicros: null }, { createdMicros: 101 }],
])(
  "an abandoned directory whose child and later process have %s is kept",
  async (_case, later, direct) => {
    await withRoot(async (root) => {
      const childSecond = 1_790_000_000;
      const record = abandonedRecord(root, {
        pid: await deadPid(),
        startTime: `win32-creation:${childSecond}`,
      });
      await removeAbandonedTurnTmpdir(record, undefined, {
        readTable: async () => [
          { pid: record.child.pid, ppid: 1, created: childSecond + 60, ...later },
          { pid: 4244, ppid: record.child.pid, created: childSecond + 61, ...direct },
        ],
      });
      expect(existsSync(join(record.dir, "sentinel.txt"))).toBe(true);
    });
  },
);

// Usefulness: issue #2499 fail-closed case — a direct child with no readable creation time may be
// an orphan of the dead child, so the directory stays. Not redundant: no other case leaves the
// descendant's creation time unreadable.
test.skipIf(process.platform !== "win32")(
  "an abandoned directory whose descendant has no readable creation time is kept",
  async () => {
    await withRoot(async (root) => {
      const childSecond = 1_790_000_000;
      const record = abandonedRecord(root, {
        pid: await deadPid(),
        startTime: `win32-creation:${childSecond}`,
      });
      await removeAbandonedTurnTmpdir(record, undefined, {
        readTable: async () => [
          { pid: record.child.pid, ppid: 1, created: childSecond + 60, name: "explorer.exe" },
          { pid: 4244, ppid: record.child.pid, created: null, name: "node.exe" },
        ],
      });
      expect(existsSync(join(record.dir, "sentinel.txt"))).toBe(true);
    });
  },
);

// Usefulness: issue #2499 fail-closed case — a row of the child pid with no readable creation time
// proves no reuse, so the directory stays. Not redundant: the root row is present but unreadable.
test.skipIf(process.platform !== "win32")(
  "an abandoned directory whose child-pid row has no readable creation time is kept",
  async () => {
    await withRoot(async (root) => {
      const childSecond = 1_790_000_000;
      const record = abandonedRecord(root, {
        pid: await deadPid(),
        startTime: `win32-creation:${childSecond}`,
      });
      await removeAbandonedTurnTmpdir(record, undefined, {
        readTable: async () => [
          { pid: record.child.pid, ppid: 1, created: null, name: "explorer.exe" },
          { pid: 4244, ppid: record.child.pid, created: childSecond + 61, name: "node.exe" },
        ],
      });
      expect(existsSync(join(record.dir, "sentinel.txt"))).toBe(true);
    });
  },
);

// Usefulness: issue #2499 fail-closed case — with no row for the child pid, no reuse is proven, so
// the directory stays. Not redundant: the only table row is the descendant.
test.skipIf(process.platform !== "win32")(
  "an abandoned directory with no child-pid row is kept",
  async () => {
    await withRoot(async (root) => {
      const childSecond = 1_790_000_000;
      const record = abandonedRecord(root, {
        pid: await deadPid(),
        startTime: `win32-creation:${childSecond}`,
      });
      await removeAbandonedTurnTmpdir(record, undefined, {
        readTable: async () => [
          { pid: 4244, ppid: record.child.pid, created: childSecond + 61, name: "node.exe" },
        ],
      });
      expect(existsSync(join(record.dir, "sentinel.txt"))).toBe(true);
    });
  },
);

// Usefulness: issue #2499 fail-closed case — a child record with no valid `win32-creation` stamp
// keeps every row, so the directory stays. Not redundant: the start time cannot be parsed.
test.skipIf(process.platform !== "win32")(
  "an abandoned directory whose child record has no valid start stamp is kept",
  async () => {
    await withRoot(async (root) => {
      const record = abandonedRecord(root, {
        pid: await deadPid(),
        startTime: "win32-creation:not-a-second",
      });
      await removeAbandonedTurnTmpdir(record, undefined, {
        readTable: async () => [
          { pid: record.child.pid, ppid: 1, created: 1_790_000_060, name: "explorer.exe" },
          { pid: 4244, ppid: record.child.pid, created: 1_790_000_061, name: "node.exe" },
        ],
      });
      expect(existsSync(join(record.dir, "sentinel.txt"))).toBe(true);
    });
  },
);

// Usefulness: issue #2499 task 3 — the kept-directory warning names the pid, parent pid, and
// creation time of the found process as diagnostic evidence only. Those descendant fields do not
// show whether the recorded pid was reused, because the same orphan gives the same values either way.
test.skipIf(process.platform !== "win32")(
  "a kept directory warns with the pid, parent pid, and creation time of the found process",
  async () => {
    await withRoot(async (root) => {
      const childSecond = 1_790_000_000;
      const record = abandonedRecord(root, {
        pid: await deadPid(),
        startTime: `win32-creation:${childSecond}`,
      });
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        await removeAbandonedTurnTmpdir(record, undefined, {
          readTable: async () => [
            { pid: record.child.pid, ppid: 1, created: childSecond + 60, name: "explorer.exe" },
            { pid: 4244, ppid: record.child.pid, created: childSecond + 5, name: "node.exe" },
          ],
        });
        const warnings = errorSpy.mock.calls.map(([line]) => String(line));
        const kept = warnings.find((line) =>
          line.includes("process of the dead turn may still run"),
        );
        expect(kept).toContain("pid 4244");
        expect(kept).toContain(`parent pid ${record.child.pid}`);
        expect(kept).toContain(`created ${childSecond + 5}`);
        expect(kept).toContain(", name node.exe)");
      } finally {
        errorSpy.mockRestore();
      }
    });
  },
);

// Usefulness: issue #2499 task 3 and the recheck rule — `recheckKeptTurnTmpdir` gives the same
// warning, and states an unreadable creation time instead of a number.
test.skipIf(process.platform !== "win32")(
  "a later re-check warns when the kept process's creation time is unreadable",
  async () => {
    await withRoot(async (root) => {
      const childSecond = 1_790_000_000;
      const record = abandonedRecord(root, {
        pid: await deadPid(),
        startTime: `win32-creation:${childSecond}`,
      });
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        await recheckKeptTurnTmpdir(record, {
          readTable: async () => [
            { pid: record.child.pid, ppid: 1, created: childSecond + 60, name: "explorer.exe" },
            { pid: 4244, ppid: record.child.pid, created: null, name: "node.exe" },
          ],
        });
        const warnings = errorSpy.mock.calls.map(([line]) => String(line));
        const kept = warnings.find((line) =>
          line.includes("process of the dead turn may still run"),
        );
        expect(kept).toContain("pid 4244");
        expect(kept).toContain("creation time unreadable");
      } finally {
        errorSpy.mockRestore();
      }
    });
  },
);

// Usefulness: issue #2437 — an absent, non-string, or blank name reads `name unreadable`; no other warning row lacks a name.
test.skipIf(process.platform !== "win32")(
  "a kept directory warns name unreadable for a process with no readable name",
  async () => {
    await withRoot(async (root) => {
      const childSecond = 1_790_000_000;
      const record = abandonedRecord(root, {
        pid: await deadPid(),
        startTime: `win32-creation:${childSecond}`,
      });
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        for (const name of [undefined, 7, "  "]) {
          errorSpy.mockClear();
          await recheckKeptTurnTmpdir(record, {
            readTable: async () => [
              { pid: 4244, ppid: record.child.pid, created: childSecond + 5, name },
            ],
          });
          const warnings = errorSpy.mock.calls.map(([line]) => String(line));
          expect(warnings.join("\n")).toContain(
            `created ${childSecond + 5}, name unreadable): ${record.dir}`,
          );
        }
      } finally {
        errorSpy.mockRestore();
      }
    });
  },
);

// Runs `body` with `process.platform` reading `platform`, so one platform branch runs on every host.
async function asPlatform(platform, body) {
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { ...descriptor, value: platform });
  try {
    return await body();
  } finally {
    Object.defineProperty(process, "platform", descriptor);
  }
}

// The stderr lines that `body` writes.
async function linesOf(body) {
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    await body();
    return errorSpy.mock.calls.map(([line]) => String(line));
  } finally {
    errorSpy.mockRestore();
  }
}

const WARN = "[agent-loop] warn: ";
const ROW = `${WARN}recorded child row: `;
const CHILD_SECOND = 1_790_000_000;

// The stderr lines of a Windows-branch removal of a dead child's directory over `rows`. The check
// must keep the directory.
async function keptLines(rows, startTime = `win32-creation:${CHILD_SECOND}`) {
  return withRoot(async (root) => {
    const record = abandonedRecord(root, { pid: await deadPid(), startTime });
    const readTable = async () => {
      if (rows instanceof Error) throw rows;
      return rows(record.child.pid);
    };
    const lines = await asPlatform("win32", () =>
      linesOf(() => removeAbandonedTurnTmpdir(record, undefined, { readTable })),
    );
    expect(existsSync(join(record.dir, "sentinel.txt"))).toBe(true);
    return { lines, pid: record.child.pid, dir: record.dir };
  });
}

// Rows with a later process at the recorded pid, named `name`, and one descendant of the dead child.
const reusedRows = (name) => (child) => [
  { pid: child, ppid: 1, created: CHILD_SECOND + 60, name },
  { pid: 4244, ppid: child, created: CHILD_SECOND + 5, name: "node.exe" },
];

// The row line of `reusedRows` up to the image name.
const reusedFields = (pid) =>
  `${ROW}pid ${pid}, parent pid 1, created ${CHILD_SECOND + 60}, recorded child start ${CHILD_SECOND}, name `;

// Usefulness: issue #2437 — the row of the recorded pid follows the kept warning on its own line.
// Not redundant: it asserts the two lines and their order.
test("a kept directory warns, then prints the row of a reused recorded pid", async () => {
  const { lines, pid } = await keptLines(reusedRows("explorer.exe"));
  expect(lines).toEqual([
    expect.stringContaining("a process of the dead turn may still run (pid 4244"),
    `${reusedFields(pid)}explorer.exe`,
  ]);
});

// Usefulness: issue #2437 — the earlier warning keeps its bounded text, line break included, and
// the row survives beside it. Not redundant: it asserts the exact cut warning and the row line.
test("a long kept-directory warning stays bounded and the row follows on its own line", async () => {
  const dir = join(tmpdir(), "first\nsecond", "d".repeat(400), "al-abc123");
  const pid = await deadPid();
  const lines = await linesOf(() =>
    removeAbandonedTurnTmpdir({
      dir,
      parentReal: dirname(dir),
      device: "1",
      inode: "1",
      child: { pid },
    }),
  );
  const kept = `turn temporary directory not removed, the recorded parent is not the temporary directory of this call: ${dir}`;
  expect(lines).toEqual([
    `${WARN}${kept.slice(0, 300)}...`,
    `${ROW}not read for pid ${pid}, this check reads no process table`,
  ]);
});

// Usefulness: issue #2437 — an image name cannot break or forge a line. Not redundant: it asserts
// the row for a name with line separators and control characters.
test("an image name with line separators and controls stays on one line", async () => {
  const { lines, pid } = await keptLines(reusedRows("a\u2028b\u2029c\nd\re\tf\u0085g\u0007h.exe"));
  expect(lines).toHaveLength(2);
  expect(lines[1]).toBe(`${reusedFields(pid)}a?b?c?de?f?gh.exe`);
});

// Usefulness: issue #2437 — the length bound cuts the image name only. Not redundant: it asserts
// the exact cut row line for a long name.
test("a long image name is cut and the fields before it stay whole", async () => {
  const { lines, pid } = await keptLines(reusedRows("n".repeat(600)));
  const full = `${reusedFields(pid)}${"n".repeat(600)}`;
  expect(lines[1]).toBe(`${full.slice(0, WARN.length + 300)}...`);
});

// Usefulness: issue #2437 — a read table with no row for the recorded pid is a result, not a failed
// read. Not redundant: it asserts the missing-row diagnostic when a descendant keeps the directory.
test("a kept directory warns that the process table lists no recorded pid", async () => {
  const { lines, pid } = await keptLines((child) => [
    { pid: 4244, ppid: child, created: CHILD_SECOND + 61, name: "node.exe" },
  ]);
  expect(lines.at(-1)).toBe(`${ROW}none, the process table lists no pid ${pid}`);
  expect(lines.join("\n")).not.toContain("cannot be read");
});

// Usefulness: issue #2437 — an unreadable table states why no row was read and keeps the reason of
// the read. Not redundant: it asserts both lines when the table read fails.
test("a kept directory warns why no row was read for an unreadable process table", async () => {
  const { lines, pid, dir } = await keptLines(new ProcessReadError("timed out after 30 seconds"));
  expect(lines).toEqual([
    `${WARN}turn temporary directory kept, the process table cannot be read: ${dir}: process table read timed out after 30 seconds`,
    `${ROW}not read for pid ${pid}, the process table cannot be read`,
  ]);
});

// Usefulness: issue #2437 — the row prints no command line or executable path, and redacts the
// image name before a control character is replaced. Not redundant: it asserts the output for a
// table row that holds a secret and a command line.
test("the recorded-pid row is redacted and carries no command line or path", async () => {
  const secret = "kept-row-secret\nvalue-tail";
  vi.stubEnv("AGENT_LOOP_TEST_TOKEN", secret);
  try {
    const { lines } = await keptLines((child) => [
      {
        pid: child,
        ppid: 1,
        created: CHILD_SECOND + 60,
        name: `${secret}.exe`,
        command: "tool.exe --command-line-argument",
        path: "C:\\tools\\tool.exe",
      },
      { pid: 4244, ppid: child, created: CHILD_SECOND + 5, name: "node.exe" },
    ]);
    const output = lines.join("\n");
    expect(lines[1]).toContain("name [redacted:AGENT_LOOP_TEST_TOKEN].exe");
    expect(output).not.toContain("value-tail");
    expect(output).not.toContain("--command-line-argument");
    expect(output).not.toContain("tool.exe");
  } finally {
    vi.unstubAllEnvs();
  }
});

// Usefulness: issue #2437 — a malformed row and start stamp do not throw or change the keep
// decision. Not redundant: it asserts the row text for four unreadable fields.
test("a malformed recorded-pid row is stated field by field and keeps the directory", async () => {
  const { lines, pid } = await keptLines(
    (child) => [
      { pid: child, ppid: { toString: 1, valueOf: 1 }, created: "soon", name: 7 },
      { pid: 4244, ppid: child, created: null, name: "node.exe" },
    ],
    "win32-creation:not-a-second",
  );
  expect(lines.at(-1)).toBe(
    `${ROW}pid ${pid}, parent pid unknown, creation time unreadable, recorded child start unreadable, name unreadable`,
  );
});

// Usefulness: issue #2437 — a re-check of a record that cannot be read warns and returns. Not
// redundant: it asserts both lines for an unreadable child property.
test("a re-check of a record with an unreadable child warns and returns", async () => {
  const lines = await linesOf(() =>
    recheckKeptTurnTmpdir({
      get child() {
        throw new Error("unreadable child");
      },
    }),
  );
  expect(lines).toEqual([
    `${WARN}turn temporary directory not re-checked: unreadable child`,
    `${ROW}not read, the record or the process table cannot be read`,
  ]);
});

// Usefulness: issue #2437 — a kept path with no process table states why, and reads none. Not
// redundant: it asserts the reason lines of the paths that it drives, with no table read.
test("a kept directory with no process table states why no row was read", async () => {
  await withRoot(async (root) => {
    const readTable = vi.fn(async () => []);
    const record = abandonedRecord(root, { pid: process.pid });
    const dead = { pid: await deadPid() };
    const warn = async (kept) =>
      (await linesOf(() => removeAbandonedTurnTmpdir(kept, undefined, { readTable }))).join("\n");
    const noTable = (pid) =>
      `recorded child row: not read for pid ${pid}, this check reads no process table`;

    expect(await warn(record)).toContain(noTable(process.pid));
    expect(await warn({ ...record, child: undefined })).toContain(
      "recorded child row: not read, no pid is recorded",
    );
    expect(await warn({ ...record, dir: join(root, "keep-me"), child: dead })).toContain(
      noTable(dead.pid),
    );
    expect(await warn({ ...record, parentReal: dirname(root), child: dead })).toContain(
      noTable(dead.pid),
    );

    const kill = vi.spyOn(process, "kill").mockImplementation((target) => {
      if (target < 0) return true;
      throw Object.assign(new Error("no such process"), { code: "ESRCH" });
    });
    try {
      const group = await asPlatform("linux", () => warn({ ...record, child: dead }));
      expect(group).toContain("a process in the group of the dead child may still run");
      expect(group).toContain(noTable(dead.pid));
    } finally {
      kill.mockRestore();
    }

    const failed = (
      await linesOf(() =>
        recheckKeptTurnTmpdir({
          get dir() {
            throw new Error("unreadable record");
          },
          child: dead,
        }),
      )
    ).join("\n");
    expect(failed).toContain(
      `recorded child row: not read for pid ${dead.pid}, the re-check failed`,
    );
    expect(readTable).not.toHaveBeenCalled();
    expect(existsSync(join(record.dir, "sentinel.txt"))).toBe(true);
  });
});

// Usefulness: verifies issue #1216 POSIX descendants, that a descendant which outlives a dead child
// keeps the directory. The child leads its own process group (execa `killDescendants`), and the
// group stays while any member runs, which the table no longer shows after the reparent. Not
// redundant with the dead-child test above, which has no descendant.
test.skipIf(process.platform === "win32")(
  "an abandoned directory whose dead child left a live descendant in its group is kept",
  async () => {
    const leader = spawn(
      process.execPath,
      [
        "-e",
        `const c = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
console.log(c.pid);
c.unref();`,
      ],
      { detached: true, stdio: ["ignore", "pipe", "ignore"] },
    );
    let grandchild;
    try {
      let out = "";
      leader.stdout.on("data", (chunk) => (out += chunk));
      await new Promise((resolve) => leader.once("exit", resolve));
      grandchild = Number(out.trim());
      expect(grandchild).toBeGreaterThan(0);
      await withRoot(async (root) => {
        const record = abandonedRecord(root, { pid: leader.pid });
        await removeAbandonedTurnTmpdir(record);
        expect(existsSync(join(record.dir, "sentinel.txt"))).toBe(true);
      });
    } finally {
      if (grandchild > 0) process.kill(grandchild, "SIGKILL");
    }
  },
);

// Usefulness: verifies issue #1329, that a later re-check keeps the turn directory and warns
// while a process of the dead child group runs, then removes it once that group ends.
test.skipIf(process.platform === "win32")(
  "a later re-check removes a kept directory after the dead child group ends",
  async () => {
    const leader = spawn(
      process.execPath,
      [
        "-e",
        `const c = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
console.log(c.pid);
c.unref();`,
      ],
      { detached: true, stdio: ["ignore", "pipe", "ignore"] },
    );
    let grandchild;
    try {
      let out = "";
      leader.stdout.on("data", (chunk) => (out += chunk));
      await new Promise((resolve) => leader.once("exit", resolve));
      grandchild = Number(out.trim());
      expect(grandchild).toBeGreaterThan(0);
      await withRoot(async (root) => {
        const record = abandonedRecord(root, { pid: leader.pid });
        const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
        try {
          await recheckKeptTurnTmpdir(record);
          const warnings = errorSpy.mock.calls.map(([line]) => String(line));
          expect(warnings.some((line) => line.includes("group") && line.includes(record.dir))).toBe(
            true,
          );
          expect(existsSync(join(record.dir, "sentinel.txt"))).toBe(true);

          process.kill(grandchild, "SIGKILL");
          await vi.waitFor(() => expect(processExists(grandchild)).toBe(false), { timeout: 5000 });

          await recheckKeptTurnTmpdir(record);
          expect(existsSync(record.dir)).toBe(false);
        } finally {
          errorSpy.mockRestore();
        }
      });
    } finally {
      if (grandchild > 0 && processExists(grandchild)) process.kill(grandchild, "SIGKILL");
    }
  },
);

// Usefulness: verifies #2681 — the prompt condition holds for each created directory.
test("withTurnTmpdir sets inherited temp env on success and gives no env on failed creation", async () => {
  await withRoot(async (root) => {
    let env;
    await withTurnTmpdir(async (turnEnv) => {
      env = turnEnv;
    });
    const list = JSON.parse(env[INHERITED_TMPDIR_ENV]);
    expect(Array.isArray(list)).toBe(true);
    expect(dirname(env.TMPDIR)).toBe(list[0]);
    expect(basename(env.TMPDIR).startsWith("al-")).toBe(true);
    expect(env.TEMP).toBe(env.TMPDIR);
    expect(env.TMP).toBe(env.TMPDIR);

    const blocker = join(root, "not-a-dir");
    writeFileSync(blocker, "");
    const names = ["TMPDIR", "TEMP", "TMP"];
    const saved = names.map((name) => process.env[name]);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const name of names) process.env[name] = blocker;
      let failedEnv = "unset";
      await withTurnTmpdir(async (turnEnv) => {
        failedEnv = turnEnv;
      });
      expect(failedEnv).toBeUndefined();
      expect(errors.mock.calls.join("\n")).toContain("turn temporary directory setup failed: ");
    } finally {
      errors.mockRestore();
      names.forEach((name, i) => {
        if (saved[i] === undefined) delete process.env[name];
        else process.env[name] = saved[i];
      });
    }
  });
});
