import { mkdir, mkdtemp, readFile, rename, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterAll, beforeAll, expect, test, vi } from "vite-plus/test";
import {
  auditPaths,
  checkoutStopReason,
  readAudit,
  readAuditCheckout,
  readFrozenIssueSet,
  removeAudit,
  writeAudit,
} from "../../src/batch/audit-store.mjs";
import { canonicalPath } from "../../src/lib/canonical-path.mjs";
import {
  git,
  pathIdentity,
  readRegisteredWorkTrees,
  removeDirectoryWithoutLinks,
  removeWorkTree,
} from "../../src/batch/git.mjs";
import { createTempRepo } from "../git-helpers.mjs";
import { removePath } from "../fs-helpers.mjs";

const roots = [];
const repos = [];
let removeRepo;

beforeAll(async () => {
  removeRepo = await createTempRepo();
  repos.push(removeRepo);
}, 60_000);

afterAll(async () => {
  for (const root of roots.splice(0)) await removePath(root);
  for (const repo of repos.splice(0)) await removePath(repo);
});

function removeAuditState({ repo, revision, workTreeRoot, workTree, ...overrides }) {
  return {
    id: "20260101-000000-remove",
    repo,
    repoKey: "abc123abc123",
    createdAt: new Date().toISOString(),
    base: "main",
    revision,
    workTreeRoot,
    workTree,
    settings: {
      reviewers: [
        { kind: "claude", model: null, effort: null },
        { kind: "agy", model: null, effort: null },
      ],
      worker: { kind: "codex", model: null, effort: null },
      timeout: null,
      reviewerSandbox: null,
      setupCmd: null,
      setupTimeout: 600,
    },
    status: "created",
    pauseReason: null,
    reason: null,
    approvedPartial: false,
    approvedRevision: null,
    approvedFailed: [],
    approvedAt: null,
    reviewers: [
      {
        index: 0,
        kind: "claude",
        model: null,
        effort: null,
        status: "succeeded",
        error: null,
        findings: [],
        auditedRevision: revision,
        clean: true,
      },
      {
        index: 1,
        kind: "agy",
        model: null,
        effort: null,
        status: "succeeded",
        error: null,
        findings: [],
        auditedRevision: revision,
        clean: true,
      },
    ],
    existingIssues: [],
    consolidation: { status: "succeeded", error: null, findings: [] },
    pendingCreate: null,
    created: [],
    issues: [
      {
        title: "Frozen finding",
        number: 4,
        url: "https://example/4",
        existing: false,
        reviewers: ["claude", "agy"],
      },
    ],
    ...overrides,
  };
}

async function writeRemoveAudit(base, state) {
  const runsRoot = join(base, "runs");
  await mkdir(auditPaths(runsRoot).root, { recursive: true });
  await writeAudit(runsRoot, state);
  return runsRoot;
}

// The retained states refuse before any Git call, so a directory and a store are enough.
async function filesystemAudit(overrides = {}) {
  const base = await mkdtemp(join(tmpdir(), "audit-remove-"));
  roots.push(base);
  const workTreeRoot = join(base, "root");
  const workTreePath = join(workTreeRoot, "revision");
  await mkdir(workTreePath, { recursive: true });
  const identity = await pathIdentity(workTreePath);
  const revision = "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef";
  const state = removeAuditState({
    repo: join(base, "repo"),
    revision,
    workTreeRoot,
    workTree: {
      path: workTreePath,
      canonicalPath: await canonicalPath(workTreePath),
      dev: String(identity.dev),
      ino: String(identity.ino),
      revision,
    },
    ...overrides,
  });
  return { base, runsRoot: await writeRemoveAudit(base, state), state };
}

// One shared repository gives each real-registration case its own work tree.
async function registeredAudit() {
  const base = await mkdtemp(join(tmpdir(), "audit-remove-"));
  roots.push(base);
  const revision = (await git(["rev-parse", "HEAD"], removeRepo)).stdout;
  const workTreeRoot = join(base, "root");
  const workTreePath = join(workTreeRoot, "revision");
  await mkdir(workTreeRoot, { recursive: true });
  await git(["worktree", "add", "--detach", workTreePath, revision], removeRepo);
  const identity = await pathIdentity(workTreePath);
  const state = removeAuditState({
    repo: removeRepo,
    revision,
    workTreeRoot,
    workTree: {
      path: workTreePath,
      canonicalPath: await canonicalPath(workTreePath),
      dev: String(identity.dev),
      ino: String(identity.ino),
      revision,
    },
  });
  return { base, runsRoot: await writeRemoveAudit(base, state), state };
}

// Usefulness: a finished audit's work tree folder and store cost disk after the frozen issue set exists.
// Both are gone after remove (ADR 0118).
// Behavior exception: this is the one real end-to-end removal run.
// It removes a real Git work tree and asserts the stderr progress at the removal boundary.
test("remove deletes the work tree and store of a finished audit", async () => {
  const { runsRoot, state } = await registeredAudit();
  const written = [];
  const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    written.push(String(chunk));
    return true;
  });
  let result;
  try {
    result = await removeAudit({ runsRoot, id: state.id });
  } finally {
    spy.mockRestore();
  }
  const stderr = written.join("");

  expect(result.exitCode).toBe(0);
  expect(result.summary.status).toBe("removed");
  expect(result.summary.removed).toBe(true);
  expect(stderr).toContain("removing the work tree and store");
  expect(stderr).toContain("removed the work tree and store");
  expect(await pathIdentity(state.workTree.path)).toBe(null);
  expect(await readAudit(runsRoot, state.id)).toBe(null);
  expect(await pathIdentity(state.workTreeRoot)).toBe(null);
});

// Usefulness: a paused or needs-owner audit can be resumed or inspected.
// Remove keeps both the work tree and the store (ADR 0118).
// Filesystem-only: the status refusal happens before any Git read, so no registration is needed.
test("remove keeps a paused or needs-owner audit", async () => {
  for (const status of ["paused", "needs-owner"]) {
    const { runsRoot, state } = await filesystemAudit({ status });
    const result = await removeAudit({ runsRoot, id: state.id });

    expect(result.exitCode).toBe(1);
    expect(result.summary.removed).toBe(false);
    expect(result.summary.reason).toContain(status);
    expect(await pathIdentity(state.workTree.path)).not.toBe(null);
    expect(await readAudit(runsRoot, state.id)).not.toBe(null);
  }
});

// Usefulness: the store holds the stable identity that reconciles an uncertain issue write.
// Remove keeps both artifacts while the write is unreconciled (ADR 0118).
// Filesystem-only: the unreconciled-write refusal happens before any Git read.
test("remove keeps an audit with an unreconciled issue write", async () => {
  const { runsRoot, state } = await filesystemAudit({
    pendingCreate: { identity: "id-9", title: "Unreconciled" },
  });
  const result = await removeAudit({ runsRoot, id: state.id });

  expect(result.exitCode).toBe(1);
  expect(result.summary.removed).toBe(false);
  expect(result.summary.reason).toContain("unreconciled");
  expect(await pathIdentity(state.workTree.path)).not.toBe(null);
  expect(await readAudit(runsRoot, state.id)).not.toBe(null);
});

// Usefulness: a link inside the work tree that names a directory outside it must survive.
// The removal never follows a link or junction (ADR 0106 decision 13, ADR 0118).
// In-process: the registration read, Git run, and work-tree removal are injected, so this case
// starts no Git process.
test("remove does not follow a link outside the work tree", async () => {
  const { base, runsRoot, state } = await filesystemAudit();
  const outside = join(base, "outside");
  await mkdir(outside, { recursive: true });
  await writeFile(join(outside, "keep.txt"), "kept\n");
  await symlink(
    outside,
    join(state.workTree.path, "linked"),
    process.platform === "win32" ? "junction" : "dir",
  );

  const result = await removeAudit({
    runsRoot,
    id: state.id,
    deps: {
      readRegisteredWorkTrees: async () => [
        { path: state.workTree.path, bare: false, locked: false, reason: null },
      ],
      gitRun: async (args) => ({
        exitCode: 0,
        stdout: args[0] === "rev-parse" ? state.revision : "",
        stderr: "",
        timedOut: false,
      }),
      removeWorkTree: async (_repo, path, identity) => removeDirectoryWithoutLinks(path, identity),
    },
  });

  expect(result.exitCode).toBe(0);
  expect(await readFile(join(outside, "keep.txt"), "utf8")).toBe("kept\n");
  expect(await pathIdentity(state.workTree.path)).toBe(null);
});

// Usefulness: issue #2616 keeps the audit store while a leftover directory stays, names its path,
// and lets a later remove succeed after the owner deletes the directory.
// In-process: the registration read and Git run are injected, so this case starts no Git process.
test("remove keeps the store for a leftover directory until it is deleted", async () => {
  const { runsRoot, state } = await filesystemAudit();
  await writeFile(join(state.workTree.path, "held.txt"), "held\n");
  let registered = [{ path: state.workTree.path, bare: false, locked: false, reason: null }];
  const main = { path: state.repo, bare: false, locked: false, reason: null };
  const deps = {
    readRegisteredWorkTrees: async () => [main, ...registered],
    gitRun: async (args) => ({
      exitCode: 0,
      stdout: args[0] === "rev-parse" ? state.revision : "",
      stderr: "",
      timedOut: false,
    }),
    removeWorkTree: async (repo, path, identity) =>
      removeWorkTree(repo, path, identity, {
        runner: async () => {
          registered = [];
          return { exitCode: 255, stdout: "", stderr: "Permission denied" };
        },
        readRegistrations: async () => [main],
      }),
  };

  const first = await removeAudit({ runsRoot, id: state.id, deps });

  expect(first.exitCode).toBe(1);
  expect(first.summary.reason).toContain(`leftover directory ${state.workTree.path}`);
  expect(await readAudit(runsRoot, state.id)).not.toBe(null);

  await removePath(state.workTree.path);
  const second = await removeAudit({ runsRoot, id: state.id, deps });

  expect(second.exitCode).toBe(0);
  expect(await readAudit(runsRoot, state.id)).toBe(null);
});

// Usefulness: issue #2616 keeps the removal of a finished audit working after the owner deleted the
// whole work tree root, so a missing parent is not an unknown registration state.
// In-process: the registration reads and the Git removal are injected.
test("remove deletes the store after the work tree root was deleted", async () => {
  const { runsRoot, state } = await filesystemAudit();
  await removePath(state.workTreeRoot);
  const readRegistrations = async () => [{ path: state.repo, locked: false }];

  const result = await removeAudit({
    runsRoot,
    id: state.id,
    deps: {
      readRegisteredWorkTrees: readRegistrations,
      removeWorkTree: async (repo, path, identity) =>
        removeWorkTree(repo, path, identity, {
          runner: async () => ({ exitCode: 128, stdout: "", stderr: "not a working tree" }),
          readRegistrations,
        }),
    },
  });

  expect(result.summary.reason).toBe(null);
  expect(result.exitCode).toBe(0);
  expect(await readAudit(runsRoot, state.id)).toBe(null);
});

// Usefulness: issue #2616 keeps the removal of a finished audit working when the work tree root was
// a link whose target is gone and Git lists no registration.
// In-process: the registration reads and the Git removal are injected.
test("remove deletes the store below a root link without a target", async () => {
  const { base, runsRoot, state } = await filesystemAudit();
  const alias = join(base, "alias");
  await symlink(state.workTreeRoot, alias, process.platform === "win32" ? "junction" : "dir");
  const aliased = {
    ...state,
    workTreeRoot: alias,
    workTree: { ...state.workTree, path: join(alias, "revision") },
  };
  await writeAudit(runsRoot, aliased);
  await removePath(state.workTreeRoot);
  const readRegistrations = async () => [{ path: state.repo, locked: false }];

  const result = await removeAudit({
    runsRoot,
    id: state.id,
    deps: {
      readRegisteredWorkTrees: readRegistrations,
      removeWorkTree: async (repo, path, identity) =>
        removeWorkTree(repo, path, identity, {
          runner: async () => ({ exitCode: 128, stdout: "", stderr: "not a working tree" }),
          readRegistrations,
        }),
    },
  });

  expect(result.summary.reason).toBe(null);
  expect(result.exitCode).toBe(0);
  expect(await readAudit(runsRoot, state.id)).toBe(null);
});

// Usefulness: a moved folder must not hide the locked Git registration.
// Otherwise remove deletes the store while Git still holds a locked work tree (ADR 0118 decision 3).
// In-process: a recorded registration reply and an alternate path form stand in for Git, so this
// case starts no Git process.
test("remove keeps a locked work tree whose folder moved away", async () => {
  const { base, runsRoot, state } = await filesystemAudit();
  // A temp directory can reach the same folder through another form, such as a macOS /var link or
  // a Windows short name.
  const aliasBase = join(base, "alias");
  await symlink(base, aliasBase, process.platform === "win32" ? "junction" : "dir");
  const registeredPath = join(aliasBase, relative(base, state.workTree.path));
  const moved = join(base, "moved-revision");
  await rename(state.workTree.path, moved);

  const result = await removeAudit({
    runsRoot,
    id: state.id,
    deps: {
      readRegisteredWorkTrees: async () => [
        { path: registeredPath, bare: false, locked: true, reason: null },
      ],
    },
  });

  expect(result.exitCode).toBe(1);
  expect(result.summary.removed).toBe(false);
  expect(result.summary.reason).toContain("locked");
  expect(await pathIdentity(state.workTree.path)).toBe(null);
  expect(await readAudit(runsRoot, state.id)).not.toBe(null);
  expect(await pathIdentity(moved)).not.toBe(null);
});

// Usefulness: a failed checkout read keeps the audit and is not reported as a wrong revision
// or an unclean tree, so the owner sees the real read failure.
test("remove keeps an audit when the checkout read fails and names the read", async () => {
  const { runsRoot, state } = await filesystemAudit();
  const result = await removeAudit({
    runsRoot,
    id: state.id,
    deps: {
      readRegisteredWorkTrees: async () => [
        { path: state.workTree.path, bare: false, locked: false, reason: null },
      ],
      gitRun: async (args) =>
        args.includes("--abbrev-ref")
          ? { exitCode: 0, stdout: "HEAD", stderr: "", timedOut: false }
          : args[0] === "rev-parse"
            ? { exitCode: 0, stdout: state.revision, stderr: "", timedOut: false }
            : { exitCode: 1, stdout: "", stderr: "", timedOut: false },
    },
  });

  expect(result.exitCode).toBe(1);
  expect(result.summary.removed).toBe(false);
  expect(result.summary.reason).toContain("checkout read failed");
  expect(result.summary.reason).toContain("git status --porcelain exit 1");
  expect(result.summary.reason).not.toContain("revision is not checked out");
  expect(result.summary.reason).not.toContain("not clean");
  expect(await pathIdentity(state.workTree.path)).not.toBe(null);
  expect(await readAudit(runsRoot, state.id)).not.toBe(null);
});

// Usefulness: a status-only failure names the successful HEAD exit without a false empty note.
test("a status-only failure keeps the HEAD exit code and no empty note", async () => {
  const revision = "a".repeat(40);
  const checkout = await readAuditCheckout("work-tree", revision, {
    runner: async (args) => {
      if (args.includes("--abbrev-ref")) {
        return { exitCode: 0, stdout: "HEAD", stderr: "", timedOut: false };
      }
      if (args[0] === "rev-parse") {
        return { exitCode: 0, stdout: revision, stderr: "", timedOut: false };
      }
      return { exitCode: 1, stdout: "", stderr: "", timedOut: false };
    },
  });

  expect(checkout.kind).toBe("failed");
  expect(checkoutStopReason(checkout)).toBe(
    "the audit checkout read failed: git rev-parse HEAD exit 0; git status --porcelain exit 1",
  );
});

// Usefulness: a silent failed read names its empty stderr, its fractional duration in whole ms,
// and its pid, so the next Windows capture can be correlated with a taskkill record of a reused
// pid. Not redundant: the exact-text case above supplies none of these fields.
test("a silent failed read names its stderr, duration, and pid", async () => {
  const revision = "a".repeat(40);
  const checkout = await readAuditCheckout("work-tree", revision, {
    runner: async (args) => {
      if (args.includes("--abbrev-ref")) {
        return { exitCode: 0, stdout: "HEAD", stderr: "", timedOut: false };
      }
      if (args[0] === "rev-parse") {
        return { exitCode: 0, stdout: revision, stderr: "", timedOut: false };
      }
      return {
        exitCode: 1,
        stdout: "",
        stderr: "",
        timedOut: false,
        stderrBytesStripped: 0,
        durationMs: 61.2471,
        pid: 4242,
      };
    },
  });

  expect(checkout.kind).toBe("failed");
  expect(checkoutStopReason(checkout)).toBe(
    "the audit checkout read failed: git rev-parse HEAD exit 0; git status --porcelain exit 1 (stderr 0 bytes without the final newline, 61 ms, pid 4242)",
  );
});

// Usefulness: the checkout read samples its wall-clock start before the first Git command and
// keeps it in a failed record, so the capture window starts there. Not redundant: no other test
// reads the start time, and the injected clock moves it away from the read time.
test("a failed checkout read keeps the start time of its first command", async () => {
  const base = 1_700_000_000_000;
  let clock = base;
  const checkout = await readAuditCheckout("work-tree", "a".repeat(40), {
    now: () => clock,
    runner: async (args) => {
      clock += 1000;
      if (args.includes("--abbrev-ref")) {
        return { exitCode: 0, stdout: "HEAD", stderr: "", timedOut: false };
      }
      if (args[0] === "rev-parse") {
        return { exitCode: 0, stdout: "a".repeat(40), stderr: "", timedOut: false };
      }
      return { exitCode: 1, stdout: "", stderr: "", timedOut: false };
    },
  });

  expect(checkout.kind).toBe("failed");
  expect(checkout.startedAt).toBe(base);
});

// Usefulness: an empty HEAD at exit 0 is named as a missing commit id.
test("an empty HEAD at exit 0 is named as a missing commit id", async () => {
  const checkout = await readAuditCheckout("work-tree", "a".repeat(40), {
    runner: async (args) => {
      if (args.includes("--abbrev-ref")) {
        return { exitCode: 0, stdout: "HEAD", stderr: "", timedOut: false };
      }
      if (args[0] === "rev-parse") {
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
      }
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
    },
  });

  expect(checkout.kind).toBe("failed");
  expect(checkoutStopReason(checkout)).toBe(
    "the audit checkout read failed: git rev-parse HEAD exit 0 (no commit id); git status --porcelain exit 0",
  );
});

// Usefulness: a read that timed out never counts as frozen, even when it exited 0.
test("a timed-out empty status read is a failed read", async () => {
  const revision = "a".repeat(40);
  const checkout = await readAuditCheckout("work-tree", revision, {
    runner: async (args) => {
      if (args.includes("--abbrev-ref")) {
        return { exitCode: 0, stdout: "HEAD", stderr: "", timedOut: false };
      }
      if (args[0] === "rev-parse") {
        return { exitCode: 0, stdout: revision, stderr: "", timedOut: false };
      }
      return { exitCode: 0, stdout: "", stderr: "", timedOut: true };
    },
  });

  expect(checkout.kind).toBe("failed");
  expect(checkoutStopReason(checkout)).toContain("git status --porcelain exit 0 (timeout)");
});

// Usefulness: a proven changed HEAD is reported even when the status read failed, so a failed
// read never hides a real change.
test("a changed HEAD wins over a failed status read", async () => {
  const revision = "a".repeat(40);
  const moved = "b".repeat(40);
  const checkout = await readAuditCheckout("work-tree", revision, {
    runner: async (args) => {
      if (args.includes("--abbrev-ref")) {
        return { exitCode: 0, stdout: "HEAD", stderr: "", timedOut: false };
      }
      if (args[0] === "rev-parse") {
        return { exitCode: 0, stdout: moved, stderr: "", timedOut: false };
      }
      return { exitCode: 1, stdout: "", stderr: "", timedOut: false };
    },
  });

  expect(checkout.kind).toBe("changed-head");
  expect(checkout.head).toBe(moved);
});

// Usefulness: a proven dirty tree is reported even when the HEAD read failed, so a failed read
// never hides a real change.
test("a dirty tree wins over a failed HEAD read", async () => {
  const checkout = await readAuditCheckout("work-tree", "a".repeat(40), {
    runner: async (args) => {
      if (args.includes("--abbrev-ref")) {
        return { exitCode: 1, stdout: "", stderr: "", timedOut: false };
      }
      if (args[0] === "rev-parse") {
        return { exitCode: 1, stdout: "", stderr: "", timedOut: false };
      }
      return { exitCode: 0, stdout: " M a.txt\n?? b.txt\n", stderr: "", timedOut: false };
    },
  });

  expect(checkout.kind).toBe("dirty");
  expect(checkout.paths).toBe(2);
});

// Usefulness: a failed checkout read keeps the exit code and timeout of each deciding command,
// so the reason can name them.
test("a failed checkout read keeps the exit code of each deciding command", async () => {
  const checkout = await readAuditCheckout("work-tree", "a".repeat(40), {
    runner: async (args) => {
      if (args.includes("--abbrev-ref")) {
        return { exitCode: 1, stdout: "", stderr: "", timedOut: false };
      }
      if (args[0] === "rev-parse") {
        return { exitCode: 1, stdout: "", stderr: "", timedOut: false };
      }
      return { exitCode: 2, stdout: "", stderr: "", timedOut: true };
    },
  });

  expect(checkout.kind).toBe("failed");
  expect(checkout.head.exitCode).toBe(1);
  expect(checkout.status.exitCode).toBe(2);
  expect(checkout.status.timedOut).toBe(true);
});

// Builds one audit record in a plain temporary directory, with no Git repository or process, for
// the read-only frozen-set tests.
async function frozenAuditStore(overrides = {}) {
  const base = await mkdtemp(join(tmpdir(), "audit-read-"));
  roots.push(base);
  const repo = join(base, "repo");
  await mkdir(repo);
  const runsRoot = join(base, "runs");
  const state = {
    id: "20260101-000000-read",
    repo,
    status: "created",
    pendingCreate: null,
    created: [],
    issues: [],
    ...overrides,
  };
  await mkdir(auditPaths(runsRoot).root, { recursive: true });
  await writeAudit(runsRoot, state);
  return { runsRoot, repo, state };
}

// Usefulness: a created audit supplies exactly its frozen issue set in the stored order.
// The read writes nothing (issue #1734).
test("a created audit supplies its frozen issue set in order", async () => {
  const { runsRoot, repo, state } = await frozenAuditStore({
    issues: [
      { identity: "id-1", title: "Second finding", number: 12, url: "u12", existing: false },
      { title: "Linked finding", number: 4, url: "u4", existing: true },
    ],
  });
  const file = auditPaths(runsRoot).file(state.id);
  const before = await stat(file);

  const numbers = await readFrozenIssueSet({ runsRoot, id: state.id, repo });

  expect(numbers).toEqual([12, 4]);
  expect((await stat(file)).mtimeMs).toBe(before.mtimeMs);
});

// Usefulness: a paused audit has no finished frozen set.
// A batch start is refused before any state write (issue #1734).
test("a paused audit is refused", async () => {
  const { runsRoot, repo, state } = await frozenAuditStore({ status: "paused" });

  await expect(readFrozenIssueSet({ runsRoot, id: state.id, repo })).rejects.toThrow(
    `Audit ${state.id} is paused, not created.`,
  );
});

// Usefulness: a needs-owner audit is not finished, so a batch start is refused (issue #1734).
test("a needs-owner audit is refused", async () => {
  const { runsRoot, repo, state } = await frozenAuditStore({ status: "needs-owner" });

  await expect(readFrozenIssueSet({ runsRoot, id: state.id, repo })).rejects.toThrow(
    `Audit ${state.id} is needs-owner, not created.`,
  );
});

// Usefulness: a pending issue write is not reconciled.
// Its issue set cannot be trusted (issue #1734).
test("an unreconciled issue write is refused", async () => {
  const { runsRoot, repo, state } = await frozenAuditStore({
    pendingCreate: { identity: "id-1", title: "Unconfirmed" },
    issues: [{ identity: "id-1", title: "Unconfirmed", number: 20, url: "u20", existing: false }],
  });

  await expect(readFrozenIssueSet({ runsRoot, id: state.id, repo })).rejects.toThrow(
    "has an unreconciled issue write",
  );
});

// Usefulness: a frozen set from another repository can launch unrelated issues (issue #1734).
test("an audit of another repository is refused", async () => {
  const { runsRoot, repo, state } = await frozenAuditStore({
    issues: [{ title: "Finding", number: 20, url: "u20", existing: false }],
  });

  await expect(
    readFrozenIssueSet({ runsRoot, id: state.id, repo: `${repo}-other` }),
  ).rejects.toThrow(`Audit ${state.id} belongs to ${repo}.`);
});

// Issue #2662: a canceled checkout read is never frozen, also when its output shows no change.
test.each(["rev-parse", "status"])("a canceled %s read is a failed checkout", async (command) => {
  const revision = "a".repeat(40);
  const checkout = await readAuditCheckout("work-tree", revision, {
    runner: async (args) => ({
      exitCode: 0,
      stdout: args.includes("--abbrev-ref") ? "HEAD" : args[0] === "rev-parse" ? revision : "",
      stderr: "",
      timedOut: false,
      isCanceled: args[0] === command && !args.includes("--abbrev-ref"),
    }),
  });

  expect(checkout.kind).toBe("failed");
  const reason = checkoutStopReason(checkout);
  expect(reason).toContain(
    command === "status" ? "--porcelain canceled" : "rev-parse HEAD canceled",
  );
  expect(reason).not.toContain("undefined");
});

// Issue #2662: a failed work tree list holds no secret in a removal summary. No other test reads one.
test.each(["present", "missing"])(
  "removal with a %s work tree folder masks the list read error",
  async (folder) => {
    const secret = "synthetic-2662-list-value";
    vi.stubEnv("AGENT_LOOP_DUMMY_TOKEN", `${secret}\n`);
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { runsRoot, state } = await filesystemAudit();
      if (folder === "missing") await removePath(state.workTree.path);
      const failed = { exitCode: 128, stdout: "", stderr: `fatal: ${secret}` };
      const { summary } = await removeAudit({
        runsRoot,
        id: state.id,
        deps: {
          readRegisteredWorkTrees: (repo) =>
            readRegisteredWorkTrees(repo, { run: async () => failed }),
        },
      });

      expect(JSON.stringify(summary).includes(secret)).toBe(false);
      expect(
        summary.reason ===
          "the work tree list read failed: git worktree failed: fatal: [redacted:AGENT_LOOP_DUMMY_TOKEN]",
      ).toBe(true);
    } finally {
      spy.mockRestore();
      vi.unstubAllEnvs();
    }
  },
);

const FROZEN = "a".repeat(40);
const MOVED = "b".repeat(40);
const canceledRead = (stdout) => ({ stdout, isCanceled: true });

// Issue #2662: a canceled read proves no change, and a completed proof wins. No other test joins both.
test.each([
  ["a canceled HEAD read with another commit", canceledRead(MOVED), {}, "failed"],
  ["a canceled status read with output", {}, canceledRead(" M file.txt"), "failed"],
  ["dirty status beside a canceled HEAD read", canceledRead(MOVED), { stdout: " M a" }, "dirty"],
  [
    "a moved HEAD beside a canceled status read",
    { stdout: MOVED },
    canceledRead(""),
    "changed-head",
  ],
])("%s gives %s as the checkout", async (_name, head, status, kind) => {
  const read = { exitCode: 0, stdout: "", stderr: "", timedOut: false };
  const checkout = await readAuditCheckout("work-tree", FROZEN, {
    runner: async (args) => {
      if (args.includes("--abbrev-ref")) return { ...read, stdout: "HEAD" };
      return args[0] === "status" ? { ...read, ...status } : { ...read, stdout: FROZEN, ...head };
    },
  });

  expect(checkout.kind).toBe(kind);
  if (kind === "failed") expect(checkoutStopReason(checkout)).toContain(" canceled");
});
