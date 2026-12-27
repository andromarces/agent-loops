import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createDecision } from "../../src/batch/decisions.mjs";
import { queuedLoop } from "../../src/batch/loop-records.mjs";
import { batchPaths, createBatchStore } from "../../src/batch/store.mjs";

/** The liveness probe double: only the pid 1 is alive. */
export const alive = async (owner) => owner.pid === 1;

/** Writes one batch store. `loops` holds one patch per item, keyed by the issue number. */
export async function writeBatch(runsRoot, id, { status = "running", loops = {}, ...rest } = {}) {
  const keys = Object.keys(loops).map(Number);
  const items = keys.map((key) => ({ key, kind: "issue", number: key }));
  const manifest = {
    id,
    repo: join(runsRoot, "no-such", "agent-loops"),
    repoKey: "owner-repo",
    createdAt: "2026-12-26T16:00:00.000Z",
    issues: keys,
    items,
    status,
    ...rest,
  };
  const paths = batchPaths(runsRoot);
  await createBatchStore(
    runsRoot,
    manifest,
    items.map((item) => ({ ...queuedLoop(paths, id, item, 8), ...loops[item.key] })),
  );
  return manifest;
}

/** Adds the live supervisor lease of a batch. */
export async function writeLease(runsRoot, id, pid = 1) {
  const dir = batchPaths(runsRoot).supervisors(id);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "lease.json"), JSON.stringify({ pid }));
}

export const writeDecision = (runsRoot, batchId, id, issue, extra = {}) =>
  createDecision({
    runsRoot,
    batchId,
    id,
    issue,
    attempt: 1,
    reason: "pr-head-unresolved",
    ...extra,
  });

/** Writes one role run state, and its lock when `lockPid` is given. */
export async function writeRole(runsRoot, hash, state, lockPid = null) {
  const dir = join(runsRoot, hash);
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "state.json"),
    typeof state === "string" ? state : JSON.stringify(state),
  );
  if (lockPid !== null) {
    await writeFile(join(dir, "state.lock"), JSON.stringify({ pid: lockPid }));
  }
}

/** Every file and directory under `root` with its content and modification time. */
export async function storeImage(root) {
  const names = (await readdir(root, { recursive: true })).sort();
  return Promise.all(
    names.map(async (name) => {
      const path = join(root, name);
      const info = await stat(path);
      const content = info.isDirectory() ? null : await readFile(path, "utf8");
      return [name, info.mtimeMs, content];
    }),
  );
}
