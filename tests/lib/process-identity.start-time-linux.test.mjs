import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readFile, readlink } from "node:fs/promises";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from "vite-plus/test";
import { removePath, trackedTempDir } from "../fs-helpers.mjs";
import { deadPid } from "../process-helpers.mjs";

// The Linux source reads /proc, which does not exist on the other test platforms, so
// the platform is fixed to linux and `readFile` answers the /proc paths from a table.
// `execFile` throws: the Linux source must never spawn a process.
const realFs = await vi.importActual("node:fs/promises");
const realPlatform = process.platform;
const BOOT_ID = "0b6f3b86-6f1c-4c2e-9d57-3c1f0a5d2e10";
const NAMESPACE = "4026531836";
let proc = {};
let namespaceLink = `pid:[${NAMESPACE}]`;
let failingNamespaceReads = 0;

vi.mock("node:fs/promises", async (importOriginal) => ({
  ...(await importOriginal()),
  readFile: vi.fn(async (file, ...rest) =>
    String(file).startsWith("/proc/") ? procFile(String(file)) : realFs.readFile(file, ...rest),
  ),
  readlink: vi.fn(async (file, ...rest) => {
    if (file !== "/proc/self/ns/pid") {
      return await realFs.readlink(file, ...rest);
    }
    if (namespaceLink === null || failingNamespaceReads-- > 0) {
      throw Object.assign(new Error("ENOENT /proc/self/ns/pid"), { code: "ENOENT" });
    }
    return namespaceLink;
  }),
}));

// The loop child of `spawnHeadless` is this double, so no case starts a process.
vi.mock("execa", async (importOriginal) => ({
  ...(await importOriginal()),
  execa: vi.fn(() =>
    Object.assign(Promise.resolve({ exitCode: 0, failed: false }), { pid: process.pid }),
  ),
}));

vi.mock("node:child_process", () => ({
  execFile: vi.fn(() => {
    throw new Error("the Linux source must not spawn");
  }),
}));

function procFile(file) {
  if (!(file in proc)) {
    throw Object.assign(new Error(`ENOENT ${file}`), { code: "ENOENT" });
  }
  return proc[file];
}

// Fields 3 to 22 of /proc/<pid>/stat after the command name, with `ticks` as field 22.
function statLine(ticks, comm = "node (a b)") {
  return `${process.pid} (${comm}) S 1 1 1 0 -1 4194560 1 0 0 0 1 2 0 0 20 0 1 0 ${ticks} 1000 1`;
}

// /proc/self/status as the kernel prints it (tab after the key), with `nspid` as the
// value of the NSpid line, or without that line when `nspid` is null.
function statusFile(nspid = String(process.pid)) {
  return `Name:\tnode\nUmask:\t0022\nTgid:\t${process.pid}\n${
    nspid === null ? "" : `NSpid:\t${nspid}\n`
  }NSpgid:\t1\n`;
}

function setProc(ticks, bootId = BOOT_ID) {
  namespaceLink = `pid:[${NAMESPACE}]`;
  failingNamespaceReads = 0;
  proc = {
    "/proc/self/status": statusFile(),
    [`/proc/${process.pid}/stat`]: statLine(ticks),
    "/proc/sys/kernel/random/boot_id": `${bootId}\n`,
  };
}

beforeAll(() => {
  Object.defineProperty(process, "platform", { value: "linux" });
});

// The /proc constants are read once per module instance, so each test loads a fresh pair.
let processStartTime;
let ownerAlive;
let withStateLock;
let recordedStartTime;
let createSupervisorLease;
beforeEach(async () => {
  vi.resetModules();
  vi.mocked(readFile).mockClear();
  vi.mocked(readlink).mockClear();
  ({ processStartTime, ownerAlive, recordedStartTime } =
    await import("../../src/lib/process-identity.mjs"));
  ({ createSupervisorLease } = await import("../../src/batch/controls.mjs"));
  ({ withStateLock } = await import("../../src/lib/state-lock.mjs"));
});

afterAll(() => {
  Object.defineProperty(process, "platform", { value: realPlatform });
});

let dirs = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const dir of dirs) {
    await removePath(dir);
  }
  dirs = [];
});

async function lockWith(startTime, pid = process.pid) {
  const dir = await trackedTempDir("runstate-linux-", dirs);
  const lockFile = join(dir, "state.lock");
  await writeFile(lockFile, JSON.stringify({ pid, startedAt: "old", startTime }));
  return lockFile;
}

// Usefulness: verifies the stamp is the namespace, the boot id and the ticks of field 22, read past a
// command name that holds spaces and parentheses.
test("processStartTime reads the ticks, the boot id, and the PID namespace from /proc", async () => {
  setProc(987_654);

  await expect(processStartTime(process.pid)).resolves.toBe(
    `linux-proc:${NAMESPACE}:${BOOT_ID}:987654`,
  );
});

// Usefulness: verifies a wall-clock step of 10 s (NTP, a manual set, a suspend) does
// not free the lock of a running owner, the reviewer's failure of the ps-based stamp.
test("a live lock is kept after the wall clock steps 10 seconds", async () => {
  setProc(987_654);
  const lockFile = await lockWith(`linux-proc:${NAMESPACE}:${BOOT_ID}:987654`);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + 10_000);

  await expect(withStateLock(lockFile, async () => "ran")).rejects.toThrow(
    /locked by a live process/,
  );
});

// Usefulness: verifies a pid reused by a process of the same boot (other ticks), or
// after a reboot (other boot id), reads as a different process and the lock is taken over.
test.each([
  ["other ticks", `linux-proc:${NAMESPACE}:${BOOT_ID}:111`],
  ["another boot", `linux-proc:${NAMESPACE}:11111111-2222-3333-4444-555555555555:987654`],
])("a lock with %s is taken over", async (_name, recorded) => {
  setProc(987_654);
  const lockFile = await lockWith(recorded);

  await expect(withStateLock(lockFile, async () => "ran")).resolves.toBe("ran");
});

// Usefulness: verifies every unreadable or incomparable stamp reads as alive: no
// /proc entry, a malformed stat, a kind of another platform, and an earlier number.
test.each([
  ["a missing /proc entry", {}, `linux-proc:${NAMESPACE}:${BOOT_ID}:111`],
  [
    "a malformed stat",
    {
      "/proc/self/status": statusFile(),
      [`/proc/${process.pid}/stat`]: "garbage",
      "/proc/sys/kernel/random/boot_id": BOOT_ID,
    },
    `linux-proc:${NAMESPACE}:${BOOT_ID}:111`,
  ],
  ["a kind mismatch", null, "darwin-lstart:100"],
  ["an earlier number format", null, 100],
])("a live lock is kept for %s", async (_name, table, recorded) => {
  if (table === null) {
    setProc(987_654);
  } else {
    proc = table;
  }
  const lockFile = await lockWith(recorded);

  await expect(withStateLock(lockFile, async () => "ran")).rejects.toThrow(
    /locked by a live process/,
  );
});

// Usefulness: verifies a lock written in another PID namespace (a container that shares
// the runs root) is never taken over on a stamp mismatch: its pid means another process
// here, so a live foreign owner must not read as dead.
test.each([
  ["other ticks", `linux-proc:4026532999:${BOOT_ID}:111`],
  ["another boot", "linux-proc:4026532999:11111111-2222-3333-4444-555555555555:111"],
])("a live lock of another PID namespace with %s is kept", async (_name, recorded) => {
  setProc(987_654);
  const lockFile = await lockWith(recorded);

  await expect(withStateLock(lockFile, async () => "ran")).rejects.toThrow(
    /locked by a live process/,
  );
});

// Usefulness: verifies an unreadable PID namespace of the reader gives no stamp, so the
// stamp comparison is skipped and a live lock is kept.
test("a live lock is kept when the PID namespace of the reader cannot be read", async () => {
  setProc(987_654);
  namespaceLink = null;
  const lockFile = await lockWith(`linux-proc:${NAMESPACE}:${BOOT_ID}:111`);

  await expect(processStartTime(process.pid)).resolves.toBeNull();
  await expect(withStateLock(lockFile, async () => "ran")).rejects.toThrow(
    /locked by a live process/,
  );
});

// Usefulness: verifies a recorded linux-proc stamp that is structurally wrong never
// frees a lock, whichever field is malformed.
test.each([
  "linux-proc:garbage",
  "linux-proc:",
  `linux-proc:${BOOT_ID}:111`,
  `linux-proc:${NAMESPACE}:not-a-boot-id:111`,
  `linux-proc:${NAMESPACE}:${BOOT_ID}:abc`,
  `linux-proc:${NAMESPACE}:${BOOT_ID}:-1`,
  `linux-proc:${NAMESPACE}:${BOOT_ID}:1.5`,
  `linux-proc:${NAMESPACE}:${BOOT_ID}:1e3`,
  `linux-proc:${NAMESPACE}:${BOOT_ID}:111:extra`,
  `linux-proc:${NAMESPACE}:${BOOT_ID}:`,
])("a live lock is kept for the malformed stamp %j", async (recorded) => {
  setProc(987_654);
  const lockFile = await lockWith(recorded);

  await expect(withStateLock(lockFile, async () => "ran")).rejects.toThrow(
    /locked by a live process/,
  );
});

// Usefulness: verifies a /proc view that is not the caller's PID namespace gives no
// stamp, so the stat of an unrelated process is never taken for the owner and a live lock
// is kept. The self link equals process.pid in every case, so only the NSpid check
// (proc_pid_status(5): the leftmost entry is the pid in the namespace of the procfs mount,
// followed by each nested inner namespace) can refuse the two-entry ancestor view.
test.each([
  ["an ancestor view (two NSpid entries)", `${process.pid}\t77`],
  ["an ancestor view of three namespaces", `${process.pid}\t77\t1`],
  ["a single entry of another pid", "4242"],
  ["a missing NSpid line", null],
  ["an empty NSpid line", ""],
  ["a malformed NSpid line", "abc"],
  ["a signed NSpid entry", `+${process.pid}`],
  ["a padded NSpid entry", `0${process.pid}`],
])("a live lock is kept when /proc/self/status has %s", async (_name, nspid) => {
  setProc(987_654);
  proc["/proc/self/status"] = statusFile(nspid);
  const lockFile = await lockWith(`linux-proc:${NAMESPACE}:${BOOT_ID}:111`);

  await expect(processStartTime(process.pid)).resolves.toBeNull();
  await expect(withStateLock(lockFile, async () => "ran")).rejects.toThrow(
    /locked by a live process/,
  );
});

// Usefulness: verifies an unreadable /proc/self/status gives no stamp, so the owner reads
// as alive.
test("a live lock is kept when /proc/self/status cannot be read", async () => {
  setProc(987_654);
  delete proc["/proc/self/status"];
  const lockFile = await lockWith(`linux-proc:${NAMESPACE}:${BOOT_ID}:111`);

  await expect(processStartTime(process.pid)).resolves.toBeNull();
  await expect(withStateLock(lockFile, async () => "ran")).rejects.toThrow(
    /locked by a live process/,
  );
});

// Usefulness: verifies a lock whose stamp names another PID namespace is kept when its pid does
// not exist in the reader namespace (a container pid), so a running foreign owner is not taken over.
test("a lock of another PID namespace with a pid absent here is kept", async () => {
  setProc(987_654);
  const lockFile = await lockWith(`linux-proc:4026532999:${BOOT_ID}:111`, await deadPid());

  await expect(withStateLock(lockFile, async () => "ran")).rejects.toThrow(
    /locked by a live process/,
  );
});

// Usefulness: verifies a lock with a linux-proc stamp is kept when the reader namespace cannot be
// read, because no namespace comparison is possible and a pid probe alone cannot clear the owner.
test("a linux-proc lock with a pid absent here is kept when the reader namespace cannot be read", async () => {
  setProc(987_654);
  namespaceLink = null;
  const lockFile = await lockWith(`linux-proc:${NAMESPACE}:${BOOT_ID}:111`, await deadPid());

  await expect(withStateLock(lockFile, async () => "ran")).rejects.toThrow(
    /locked by a live process/,
  );
});

// Usefulness: verifies a dead owner of the reader namespace is still taken over, so the namespace
// guard does not keep every stamped lock.
test("a lock of the same PID namespace with a dead pid is taken over", async () => {
  setProc(987_654);
  const lockFile = await lockWith(`linux-proc:${NAMESPACE}:${BOOT_ID}:111`, await deadPid());

  await expect(withStateLock(lockFile, async () => "ran")).resolves.toBe("ran");
});

// Usefulness: verifies a lock without a stamp keeps the pid-only check, so a dead pid is taken over.
test("a lock without a stamp and with a dead pid is taken over", async () => {
  setProc(987_654);
  const lockFile = await lockWith(undefined, await deadPid());

  await expect(withStateLock(lockFile, async () => "ran")).resolves.toBe("ran");
});

// Usefulness: verifies the process constants (the NSpid view, the boot id, the PID namespace) are
// each read once however many liveness checks run, so a waiting wrapper does not re-read them on
// every poll.
test("repeated owner checks read each /proc constant once", async () => {
  setProc(987_654);
  const owner = {
    pid: process.pid,
    startTime: `linux-proc:${NAMESPACE}:${BOOT_ID}:987654`,
  };

  await expect(ownerAlive(owner)).resolves.toBe(true);
  await expect(ownerAlive(owner)).resolves.toBe(true);

  const reads = (mocked, path) => mocked.mock.calls.filter(([file]) => file === path).length;
  expect(reads(vi.mocked(readFile), "/proc/self/status")).toBe(1);
  expect(reads(vi.mocked(readFile), "/proc/sys/kernel/random/boot_id")).toBe(1);
  expect(reads(vi.mocked(readlink), "/proc/self/ns/pid")).toBe(1);
});

// Usefulness: verifies concurrent first checks share one read of each process constant, so the
// once-per-process bound holds when several lock polls start together.
test("concurrent first owner checks read each /proc constant once", async () => {
  setProc(987_654);
  const owner = {
    pid: process.pid,
    startTime: `linux-proc:${NAMESPACE}:${BOOT_ID}:987654`,
  };

  await expect(
    Promise.all([ownerAlive(owner), ownerAlive(owner), ownerAlive(owner)]),
  ).resolves.toEqual([true, true, true]);

  const reads = (mocked, path) => mocked.mock.calls.filter(([file]) => file === path).length;
  expect(reads(vi.mocked(readFile), "/proc/self/status")).toBe(1);
  expect(reads(vi.mocked(readFile), "/proc/sys/kernel/random/boot_id")).toBe(1);
  expect(reads(vi.mocked(readlink), "/proc/self/ns/pid")).toBe(1);
});

// Usefulness: verifies only a valid constant is kept: a failed, empty, or malformed read of the NSpid
// view, the boot id, or the PID namespace is read again on the next check, so a stale lock is taken
// over once the source recovers, as it was before the constants were kept.
test.each([
  ["a missing status", () => delete proc["/proc/self/status"]],
  ["a malformed NSpid line", () => (proc["/proc/self/status"] = statusFile("abc"))],
  ["an empty boot id", () => (proc["/proc/sys/kernel/random/boot_id"] = "")],
  ["a malformed boot id", () => (proc["/proc/sys/kernel/random/boot_id"] = "garbage")],
  ["an unreadable namespace", () => (namespaceLink = null)],
  ["a malformed namespace", () => (namespaceLink = "garbage")],
])("a stale lock is taken over after %s is read again", async (_name, breakSource) => {
  setProc(987_654);
  const lockFile = await lockWith(`linux-proc:${NAMESPACE}:${BOOT_ID}:111`);
  const good = { ...proc };
  breakSource();
  await expect(withStateLock(lockFile, async () => "ran")).rejects.toThrow(
    /locked by a live process/,
  );

  setProc(987_654);
  proc = good;

  await expect(withStateLock(lockFile, async () => "ran")).resolves.toBe("ran");
});

// /proc as a view of an ancestor PID namespace: the NSpid line has two entries, so no start ticks
// can be read, while /proc/self/ns/pid still names the namespace of the caller.
function setAncestorProc() {
  setProc(987_654);
  proc["/proc/self/status"] = statusFile(`${process.pid}\t77`);
}

// The lock content that a writer records while it holds `lockFile`.
async function heldOwner() {
  const dir = await trackedTempDir("runstate-linux-", dirs);
  const lockFile = join(dir, "state.lock");
  return withStateLock(lockFile, async () => JSON.parse(await realFs.readFile(lockFile, "utf8")));
}

// Usefulness: verifies a lock writer and a record writer with no readable ticks name their PID
// namespace, the only fact that lets a reader of another namespace keep the lock, while the
// start-time read itself stays null.
test("a writer under an ancestor /proc view records its PID namespace alone", async () => {
  setAncestorProc();

  await expect(heldOwner()).resolves.toHaveProperty("startTime", `linux-pidns:${NAMESPACE}`);
  await expect(recordedStartTime(process.pid)).resolves.toBe(`linux-pidns:${NAMESPACE}`);
  await expect(processStartTime(process.pid)).resolves.toBeNull();
});

// Usefulness: verifies the supervisor lease, a record writer outside the lock code, names the
// namespace too, so a supervisor of another namespace does not read as dead.
test("a supervisor lease under an ancestor /proc view records the PID namespace", async () => {
  setAncestorProc();
  const root = await trackedTempDir("lease-linux-", dirs);
  const paths = { supervisors: () => root };

  const file = await createSupervisorLease({ paths, batchId: "b" });

  expect(JSON.parse(await realFs.readFile(file, "utf8")).startTime).toBe(
    `linux-pidns:${NAMESPACE}`,
  );
});

// Usefulness: verifies the full stamp stays the recorded form when the ticks can be read, so the
// namespace-only form never replaces it.
test("a writer with readable ticks records the linux-proc stamp", async () => {
  setProc(987_654);

  await expect(recordedStartTime(process.pid)).resolves.toBe(
    `linux-proc:${NAMESPACE}:${BOOT_ID}:987654`,
  );
});

// Usefulness: verifies a writer that can read neither the ticks nor the namespace records no
// stamp, so no namespace is invented for it.
test("a writer with an unreadable PID namespace records no stamp", async () => {
  setAncestorProc();
  namespaceLink = null;

  await expect(heldOwner()).resolves.not.toHaveProperty("startTime");
  await expect(recordedStartTime(process.pid)).resolves.toBeNull();
});

// Usefulness: verifies the namespace rule covers the namespace-only stamp: a container owner whose
// pid is absent here keeps its lock, also while the reader cannot read its own namespace.
test.each([
  ["another PID namespace", "4026532999", `pid:[${NAMESPACE}]`],
  ["an unreadable reader namespace", NAMESPACE, null],
])(
  "a namespace-only lock with %s and a pid absent here is kept",
  async (_name, namespace, link) => {
    setProc(987_654);
    namespaceLink = link;
    const lockFile = await lockWith(`linux-pidns:${namespace}`, await deadPid());

    await expect(withStateLock(lockFile, async () => "ran")).rejects.toThrow(
      /locked by a live process/,
    );
  },
);

// Usefulness: verifies a dead owner of the reader namespace still frees a namespace-only lock.
test("a namespace-only lock of this namespace with a dead pid is taken over", async () => {
  setProc(987_654);
  const lockFile = await lockWith(`linux-pidns:${NAMESPACE}`, await deadPid());

  await expect(withStateLock(lockFile, async () => "ran")).resolves.toBe("ran");
});

// Usefulness: verifies a namespace-only stamp never proves a pid reuse, even when the current
// start-time read of the live pid succeeds.
test("a namespace-only lock of this namespace with a live pid is kept", async () => {
  setProc(987_654);
  const lockFile = await lockWith(`linux-pidns:${NAMESPACE}`);

  await expect(withStateLock(lockFile, async () => "ran")).rejects.toThrow(
    /locked by a live process/,
  );
});

// Usefulness: verifies the second pid probe after a null current read (ADR 0252) still frees a pid
// that goes away when the recorded stamp is namespace-only.
test("a namespace-only owner that goes away during the start-time read reads as dead", async () => {
  setProc(987_654);
  const kill = vi
    .spyOn(process, "kill")
    .mockImplementationOnce(() => true)
    .mockImplementationOnce(() => {
      throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
    });

  try {
    await expect(ownerAlive({ pid: 4242, startTime: `linux-pidns:${NAMESPACE}` })).resolves.toBe(
      false,
    );
  } finally {
    kill.mockRestore();
  }
});

// Usefulness: verifies a lock without a stamp keeps the pid-only check for a live pid.
test("a lock without a stamp and with a live pid is kept", async () => {
  setProc(987_654);
  const lockFile = await lockWith(undefined);

  await expect(withStateLock(lockFile, async () => "ran")).rejects.toThrow(
    /locked by a live process/,
  );
});

// Usefulness: verifies a malformed namespace-only value is no stamp, so it never takes the
// namespace step and a dead pid frees the lock.
test.each([
  "linux-pidns:",
  "linux-pidns:abc",
  "linux-pidns:-1",
  "linux-pidns:4026532999:extra",
  `linux-pidns:${"1".repeat(21)}`,
])("a dead-pid lock with the malformed stamp %j is taken over", async (recorded) => {
  setProc(987_654);
  const lockFile = await lockWith(recorded, await deadPid());

  await expect(withStateLock(lockFile, async () => "ran")).resolves.toBe("ran");
});

// Usefulness: verifies the loop child record holds no namespace-only stamp, which would keep a loop
// slot with no end after the container of the child is gone.
test("a batch loop child under an ancestor /proc view records no start stamp", async () => {
  setAncestorProc();
  const { spawnHeadless } = await import("../../src/batch/worker.mjs");
  const dir = await trackedTempDir("child-linux-", dirs);

  const child = await spawnHeadless({ args: [], cwd: dir, logPath: join(dir, "log") });

  expect(child.startTime).toBeNull();
});

// Launches one item up to its claim and returns the claim record.
async function heldClaim() {
  const { createLoopLauncher } = await import("../../src/batch/launch.mjs");
  const { batchPaths } = await import("../../src/batch/store.mjs");
  const root = await trackedTempDir("claim-linux-", dirs);
  const paths = batchPaths(root);
  let claim;
  const { launchIssue } = createLoopLauncher({
    runsRoot: root,
    batchId: "b",
    paths,
    prepared: { repoKey: "rk", repo: root, workTreeRoot: root },
    loops: new Map([[1, { issue: 1, kind: "task", text: "t", attempts: 0 }]]),
    changeLoop: async () => true,
    // The claim is held here. The throw ends the launch before any child.
    createWorkTree: async () => {
      claim = JSON.parse(await realFs.readFile(paths.claim("rk", 1), "utf8"));
      throw new Error("stop after the claim");
    },
  });
  await launchIssue(1);
  return claim;
}

// Usefulness: requirement "a namespace-only own stamp is not kept for a supervisor record", so one
// failed namespace lookup with readable ticks costs no full stamp; the other cases read a stable /proc.
test("a supervisor lease and claim record the full stamp after one failed namespace lookup", async () => {
  setProc(987_654);
  failingNamespaceReads = 1;
  // The first lock of the process takes the failed lookup.
  await expect(heldOwner()).resolves.toHaveProperty("startTime", `linux-pidns:${NAMESPACE}`);
  const root = await trackedTempDir("lease-linux-", dirs);

  const file = await createSupervisorLease({ paths: { supervisors: () => root }, batchId: "b" });
  const claim = await heldClaim();

  const stamp = `linux-proc:${NAMESPACE}:${BOOT_ID}:987654`;
  expect(JSON.parse(await realFs.readFile(file, "utf8")).startTime).toBe(stamp);
  expect(claim.startTime).toBe(stamp);
});

// Usefulness: verifies the batch claim, which another batch reads to decide whether its owner runs,
// carries the namespace.
test("a batch claim under an ancestor /proc view records the PID namespace", async () => {
  setAncestorProc();

  await expect(heldClaim()).resolves.toHaveProperty("startTime", `linux-pidns:${NAMESPACE}`);
});

// Usefulness: verifies the body-lock event log names the same holder stamp as the lock content, also
// when the first namespace read of the process fails and a later one would succeed.
test.each([
  ["a readable namespace", 0, `linux-pidns:${NAMESPACE}`],
  ["a namespace read that fails once", 1, null],
])(
  "body-lock events hold the stamp of the lock content with %s",
  async (_name, failures, stamp) => {
    setAncestorProc();
    failingNamespaceReads = failures;
    const { bodyLockFile, holdBodyLock } = await import("../../src/lib/body-lock.mjs");
    vi.stubEnv("AGENT_LOOP_BODY_LOCKS_ROOT", await trackedTempDir("body-linux-", dirs));
    const holders = [];
    try {
      const lock = await holdBodyLock({
        repo: "owner/repo",
        number: 1,
        waitSeconds: 10,
        signal: new AbortController().signal,
        recordEvent: (_event, holder) => holders.push(holder),
      });
      let content;
      try {
        content = JSON.parse(await realFs.readFile(bodyLockFile("owner/repo", 1), "utf8"));
      } finally {
        await lock.release();
      }

      expect(content.startTime ?? null).toBe(stamp);
      expect(holders.length).toBeGreaterThan(0);
      expect(holders.map((holder) => holder.startTime)).toEqual(holders.map(() => stamp));
    } finally {
      vi.unstubAllEnvs();
    }
  },
);
