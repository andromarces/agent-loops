import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";

// Delays only the inherited-directory read named by the test, so a post-turn read can pass the
// 5 second mark that a worker inherited read bounds.
const readDelay = vi.hoisted(() => ({ path: null, ms: 0 }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    readdir: async (path, ...rest) => {
      if (readDelay.path !== null && path === readDelay.path && readDelay.ms > 0) {
        await new Promise((resolve) => setTimeout(resolve, readDelay.ms));
      }
      return real.readdir(path, ...rest);
    },
  };
});

import { createTurnEvidence } from "../../../src/lib/evidence/turn-evidence-window.mjs";
import { removePath } from "../../fs-helpers.mjs";

let inherited;
let literal;
beforeEach(async () => {
  readDelay.path = null;
  readDelay.ms = 0;
  inherited = await mkdtemp(join(tmpdir(), "window-inherited-"));
  literal = await mkdtemp(join(tmpdir(), "window-literal-"));
  for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, inherited);
});
afterEach(async () => {
  readDelay.path = null;
  readDelay.ms = 0;
  vi.unstubAllEnvs();
  await removePath(inherited);
  await removePath(literal);
});

const evidence = (isWorker) =>
  createTurnEvidence({
    cwd: inherited,
    signal: undefined,
    isWorker,
    localFilesCopied: [],
    sharedGitReadBoundMs: 1000,
    tmpdirLiteralRoots: [literal],
  });

// Usefulness: verifies the reviewer turn's evidence read reports an entry of a literal system
// temporary directory that differs from the inherited one (issue #1713), in process and with no
// child process.
test("a reviewer turn reports a literal system temporary directory entry", async () => {
  const turn = evidence(false);
  await turn.beforeTurn();
  await writeFile(join(literal, "x"), "probe");
  expect(await turn.advisory()).toEqual({
    inheritedTmpdirEntries: ["literal-tmp/x"],
    packageStoreEntries: [],
  });
});

// Usefulness: verifies issue #2236 — a reviewer turn has no new deadline on its post-turn read, so
// an inherited read that takes 5.3 seconds still reports the entry; only a worker inherited read
// carries the bound.
test("a reviewer turn reports an entry when its post-turn read takes over 5 seconds", async () => {
  const turn = evidence(false);
  await turn.beforeTurn();
  await writeFile(join(inherited, "leftover"), "probe");
  readDelay.path = inherited;
  readDelay.ms = 5_300;
  expect(await turn.advisory()).toEqual({
    inheritedTmpdirEntries: ["leftover"],
    packageStoreEntries: [],
  });
});
