import { mkdir, mkdtemp, readdir, readFile, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";

const fail = vi.hoisted(() => ({ unlink: false, truncate: false, root: false }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    unlink: async (path) => {
      if (fail.unlink) throw Object.assign(new Error("locked"), { code: "EPERM" });
      return real.unlink(path);
    },
    truncate: async (path) => {
      if (fail.truncate) throw Object.assign(new Error("locked"), { code: "EPERM" });
      return real.truncate(path);
    },
  };
});
vi.mock("../../src/lib/snapshot.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  workTreeRoot: async (cwd) => {
    if (fail.root) throw new Error("no root");
    return cwd;
  },
}));

import { createDelivery } from "../../src/lib/orchestrator-delivery.mjs";
import { removePath } from "../fs-helpers.mjs";

let base;
let tree;
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "delivery-"));
  tree = join(base, "tree");
  await mkdir(tree);
  process.env.AGENT_LOOP_SESSION_RECORDS_ROOT = join(base, "records");
});
afterEach(async () => {
  fail.unlink = false;
  fail.truncate = false;
  fail.root = false;
  vi.restoreAllMocks();
  delete process.env.AGENT_LOOP_SESSION_RECORDS_ROOT;
  await removePath(base);
});

const newRole = () => ({ kind: "claude", sessionId: "conversation-1" });

// One run that completes one turn, and returns the record that it publishes.
async function run(earlier, { persist = true } = {}) {
  const orchestrator = newRole();
  const delivery = await createDelivery(earlier, orchestrator, { cwd: tree, persist });
  const held = delivery.held() !== null;
  delivery.confirm({ instructions: "instructions", task: "task" });
  await delivery.save();
  return { held, delivered: orchestrator.delivered };
}

const filesUnder = async (dir) =>
  (await readdir(dir, { recursive: true, withFileTypes: true }).catch(() => [])).filter((entry) =>
    entry.isFile(),
  );

// Usefulness: verifies #2720: a claim follows the placement rule of session records. A run never
// leaves one in the work tree, and the next run then holds nothing.
test.each([
  [
    "a records root inside the work tree",
    () => (process.env.AGENT_LOOP_SESSION_RECORDS_ROOT = join(tree, "records")),
  ],
  ["a work tree root that cannot be read", () => (fail.root = true)],
])("%s gets no claim and publishes no record", async (_name, arrange) => {
  arrange();
  const { delivered } = await run(null);

  expect(delivered).toBeUndefined();
  expect(await filesUnder(tree)).toEqual([]);
  expect(await filesUnder(join(base, "records"))).toEqual([]);
});

// Usefulness: verifies #2720: a run that saves no transcript writes no claim that nothing can use.
test("a run with no transcript writes no claim", async () => {
  const { delivered } = await run(null, { persist: false });

  expect(delivered).toBeUndefined();
  expect(await filesUnder(join(base, "records"))).toEqual([]);
});

// Usefulness: verifies #2720: a claim that cannot be removed backs no record, in that run or later.
test("a claim that cannot be removed is not trusted and publishes no record", async () => {
  const first = (await run(null)).delivered;

  fail.unlink = true;
  const blocked = await run(first);
  fail.unlink = false;
  const later = await run(first);

  expect(blocked).toEqual({ held: false, delivered: undefined });
  expect(later.held).toBe(false);
});

// Usefulness: verifies #2720: a child can write in the work tree, so a claim folder there is never
// touched. It backs no record, and the run publishes none.
test("a claim inside the work tree is neither trusted nor touched", async () => {
  const first = (await run(null)).delivered;
  const inside = join(tree, "records");
  await rename(join(base, "records"), inside);
  process.env.AGENT_LOOP_SESSION_RECORDS_ROOT = inside;
  const claims = async () =>
    Promise.all(
      (await filesUnder(inside)).map((entry) =>
        readFile(join(entry.parentPath, entry.name), "utf8"),
      ),
    );

  expect(await run(first)).toEqual({ held: false, delivered: undefined });
  expect(await claims()).toEqual([first.claim]);
});

// Usefulness: verifies #2720: a claim that stays readable as before is reported once, and it backs
// no new record.
test("a claim that can be neither removed nor emptied logs one warning", async () => {
  const first = (await run(null)).delivered;
  const warnings = vi.spyOn(console, "error").mockImplementation(() => {});

  fail.unlink = true;
  fail.truncate = true;

  expect(await run(first)).toEqual({ held: false, delivered: undefined });
  expect(warnings.mock.calls).toHaveLength(1);
});

// Usefulness: verifies #2720: the rules above leave the ordinary continuation holding its record.
test("the next run holds the record of a saved run", async () => {
  const first = (await run(null)).delivered;

  expect((await run(first)).held).toBe(true);
});
