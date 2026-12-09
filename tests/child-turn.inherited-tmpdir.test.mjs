import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";

// Answers `git` from memory (`untrackedFilesGit`): the turn snapshots a directory that holds the
// files the case writes, and no `git` process runs.
const gitDouble = vi.hoisted(() => ({ answer: null }));
vi.mock("execa", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    execa: (command, args, options) =>
      gitDouble.answer && command === "git"
        ? gitDouble.answer(command, args, options)
        : real.execa(command, args, options),
  };
});

import { runChild } from "../src/child-turn.mjs";
import { failedTurnEvidence } from "../src/lib/evidence/turn-evidence.mjs";
import { ExecError } from "../src/lib/exec.mjs";
import { MutationError } from "../src/lib/snapshot.mjs";
import { scripted } from "./agent-doubles.mjs";
import { removePath } from "./fs-helpers.mjs";
import { createCleanRepoDir, untrackedFilesGit } from "./git-helpers.mjs";

// The directory holds the files the case writes, and `untrackedFilesGit` reports each top-level
// file, so a mutation check still sees a leak and no `git` process runs.
let repo;
let temp;
// A temporary directory outside the inherited one, so a test can remove the configured TMPDIR and
// still hold a readable literal root.
let outside;
beforeEach(async () => {
  repo = await createCleanRepoDir();
  gitDouble.answer = untrackedFilesGit;
  temp = await mkdtemp(join(tmpdir(), "inherited-"));
  outside = await mkdtemp(join(tmpdir(), "outside-"));
  for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, temp);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  gitDouble.answer = null;
  await removePath(repo);
  await removePath(temp);
  await removePath(outside);
});

const turn = (roleName, act, options = {}) =>
  runChild({
    agents: { fake: scripted([act]) },
    role: { kind: "fake", sessionId: null },
    roleName,
    prompt: "go",
    cwd: repo,
    // A test names the literal roots, so the churn of the host's `/tmp` stays out of the report.
    tmpdirLiteralRoots: [],
    ...options,
  });

// Usefulness: verifies acceptance #1024 — a directory that a reviewer turn leaves directly in the
// inherited temporary directory is reported in the result, because the runtime cannot remove it.
test("an ok reviewer turn reports a directory left in the inherited temporary directory", async () => {
  const result = await turn("reviewer", async () => {
    await mkdir(join(temp, "m54-3db54ca8"));
    return "done";
  });
  expect(result.status).toBe("ok");
  expect(result.inheritedTmpdirEntries).toEqual(["m54-3db54ca8"]);
});

// Usefulness: verifies the failed turn reports it too, because a failed turn is the one most likely
// to skip its own cleanup.
test("an error reviewer turn reports a directory left in the inherited temporary directory", async () => {
  const result = await turn("reviewer", async () => {
    await mkdir(join(temp, "m54-3db54ca8"));
    throw new Error("adapter failed");
  });
  expect(result.status).toBe("error");
  expect(result.inheritedTmpdirEntries).toEqual(["m54-3db54ca8"]);
});

// Usefulness: verifies a reviewer turn that left nothing carries no field, and nothing is deleted.
test("a reviewer turn that left nothing carries no field", async () => {
  const result = await turn("reviewer", async () => "done");
  expect(result).not.toHaveProperty("inheritedTmpdirEntries");
});

// Usefulness: verifies issue #2236 — a worker turn that leaves a directory directly in the
// inherited temporary directory is reported, as a reviewer turn is, because the private turn
// directory did not hold the write.
test("an ok worker turn reports a directory left in the inherited temporary directory", async () => {
  const result = await turn("worker", async () => {
    await mkdir(join(temp, "m54-3db54ca8"));
    return "done";
  });
  expect(result.status).toBe("ok");
  expect(result.inheritedTmpdirEntries).toEqual(["m54-3db54ca8"]);
});

// Usefulness: verifies issue #2236 — an entry inside the worker's private turn directory is not
// reported, because the runtime removes that directory and leaves its exact name out of the read.
test("an entry inside the worker's private turn directory is not reported", async () => {
  const act = async (state, prompt, options) => {
    await writeFile(join(options.env.TMPDIR, "scratch"), "probe");
    return "done";
  };
  // The machine-wide roots exist under the inherited directory before the turn, so the turn
  // directory registration adds no top-level entry of its own.
  await mkdir(join(temp, "agent-loops"));
  const result = await turn("worker", act, {
    agents: { fake: { privateTmpdir: true, ...scripted([act]) } },
  });
  expect(result.status).toBe("ok");
  expect(result).not.toHaveProperty("inheritedTmpdirEntries");
});

// Usefulness: verifies issue #2236 — a worker turn whose configured TMPDIR disappears during the
// turn still reports a leftover in a readable literal root, because the inherited read and the
// literal-root read are independent.
test("a worker turn whose TMPDIR disappears reports a literal-root leftover", async () => {
  const literal = await mkdtemp(join(outside, "literal-"));
  const result = await turn(
    "worker",
    async () => {
      await rm(temp, { recursive: true, force: true });
      await writeFile(join(literal, "leftover"), "probe");
      return "done";
    },
    { tmpdirLiteralRoots: [literal] },
  );
  expect(result.status).toBe("ok");
  expect(result.inheritedTmpdirEntries).toEqual(["literal-tmp/leftover"]);
});

// Usefulness: verifies the confirmed gap of issue #1713 end to end — a worker write to a literal
// system temporary directory that differs from the inherited one is reported in the envelope
// (#1596 observed it on macOS with no field). This is the one real run for that path: the adapter
// call and the envelope wiring are its behavior, and the read itself is covered in process by
// `tests/lib/evidence/tmpdir-entries.test.mjs` and `tests/lib/evidence/turn-evidence-window.test.mjs`.
test("a worker turn reports a literal system temporary directory entry", async () => {
  const literal = await mkdtemp(join(temp, "literal-"));
  const result = await turn(
    "worker",
    async () => {
      await writeFile(join(literal, "x"), "probe");
      return "done";
    },
    { tmpdirLiteralRoots: [literal] },
  );
  expect(result.status).toBe("ok");
  expect(result.inheritedTmpdirEntries).toEqual(["literal-tmp/x"]);
});

// Usefulness: verifies the runtime never deletes what it cannot attribute (issue #1024).
test("the runtime leaves the reported directory in place", async () => {
  await turn("reviewer", async () => {
    await mkdir(join(temp, "m54-3db54ca8"));
    return "done";
  });
  const { readdir } = await import("node:fs/promises");
  expect(await readdir(temp)).toContain("m54-3db54ca8");
});

// Usefulness: verifies requirement "a fatal reviewer error carries the entries" (issue #1024): a
// mutation ends the turn by a throw, and the entries must still reach the dispatcher, because a
// halted turn is the one most likely to have skipped its own cleanup.
test("a reviewer mutation error carries the entries that appeared", async () => {
  const error = await turn("reviewer", async () => {
    await mkdir(join(temp, "m54-3db54ca8"));
    await writeFile(join(repo, "leak.txt"), "leak\n");
    return "done";
  }).catch((err) => err);
  expect(error).toBeInstanceOf(MutationError);
  expect(failedTurnEvidence(error).inheritedTmpdirEntries).toEqual(["m54-3db54ca8"]);
});

// Usefulness: verifies the same for a cancel, which ends the turn by a different throw.
test("a canceled reviewer turn carries the entries that appeared", async () => {
  const error = await turn("reviewer", async () => {
    await mkdir(join(temp, "m54-3db54ca8"));
    throw new ExecError("canceled", { isCanceled: true });
  }).catch((err) => err);
  expect(error).toMatchObject({ isCanceled: true });
  expect(failedTurnEvidence(error).inheritedTmpdirEntries).toEqual(["m54-3db54ca8"]);
});

// Usefulness: verifies a fatal error that cannot take a property still carries the entries, as a
// frozen error does for the test result.
test("a frozen fatal error still carries the entries", async () => {
  const fatal = Object.freeze(Object.assign(new Error("fatal"), { name: "MutationError" }));
  const error = await turn("reviewer", async () => {
    await mkdir(join(temp, "m54-3db54ca8"));
    throw fatal;
  }).catch((err) => err);
  expect(error).toBe(fatal);
  expect(failedTurnEvidence(error).inheritedTmpdirEntries).toEqual(["m54-3db54ca8"]);
});
