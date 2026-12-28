import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { execa } from "execa";
import { afterEach, expect, vi } from "vite-plus/test";
import { execBounded } from "../../src/lib/exec.mjs";
import { createReviewedTurn } from "../../src/lib/reviewed-turn.mjs";
import { readReviewedRecord, reviewedRecordPath } from "../../src/lib/session-record.mjs";
import { snapshot } from "../../src/lib/snapshot.mjs";
import { createBarrierTest } from "../barrier-helpers.mjs";
import { removePath } from "../fs-helpers.mjs";
import { createTempRepo } from "../git-helpers.mjs";

vi.mock("../../src/lib/exec.mjs", async (importOriginal) => {
  const real = await importOriginal();
  return { ...real, execBounded: vi.fn(real.execBounded) };
});
vi.mock("../../src/lib/session-record.mjs", async (importOriginal) => {
  const real = await importOriginal();
  return { ...real, readReviewedRecord: vi.fn(real.readReviewedRecord) };
});

const realExec = await vi.importActual("../../src/lib/exec.mjs");
const realRecords = await vi.importActual("../../src/lib/session-record.mjs");
const test = createBarrierTest();
const dirs = [];
const record = () => reviewedRecordPath("fake", "s-cancel");

afterEach(async () => {
  vi.mocked(execBounded).mockImplementation(realExec.execBounded);
  vi.mocked(readReviewedRecord).mockImplementation(realRecords.readReviewedRecord);
  await Promise.all([record(), ...dirs.splice(0)].map((path) => removePath(path)));
});

const git = (cwd, ...args) => execa("git", args, { cwd });

// A repository with one completed reviewer turn, so the role holds a mark and a record exists.
async function reviewed() {
  const repo = await createTempRepo();
  dirs.push(repo);
  await writeFile(join(repo, "a.txt"), "1");
  await git(repo, "add", "-A");
  await git(repo, "commit", "-qm", "files");
  const role = { kind: "fake", sessionId: "s-cancel", sessionPromptBytes: 10 };
  const turn = createReviewedTurn(role, repo);
  await turn.compare({ snap: await snapshot(repo) });
  await turn.complete({ report: {}, compacted: false, replaced: false });
  return { repo, role };
}

const atFirstGitRead = (cancel) => cancel.git.push(() => cancel.controller.abort());
const atRecordRead = (cancel) =>
  vi.mocked(readReviewedRecord).mockImplementation((...args) => {
    cancel.controller.abort();
    return realRecords.readReviewedRecord(...args);
  });

// Usefulness: ADR 0036 decision 3: after a cancel, the compare and the cleanup start no Git process.
test.each([
  ["before the compare", (cancel) => cancel.controller.abort()],
  ["during the first Git read", atFirstGitRead],
  [
    "during the first Git read of a session with no mark",
    (cancel, { role }) => {
      delete role.reviewedMark;
      atFirstGitRead(cancel);
    },
  ],
  [
    "during the record read",
    // A new head makes the compare read the head difference after the record.
    async (cancel, { repo }) => {
      await writeFile(join(repo, "a.txt"), "2");
      await git(repo, "commit", "-qam", "next");
      atRecordRead(cancel);
    },
  ],
])("a cancel %s starts no Git process and removes the record", async (_name, arrange) => {
  const context = await reviewed();
  const cancel = { controller: new AbortController(), git: [] };
  await arrange(cancel, context);
  const snap = await snapshot(context.repo);
  const late = [];
  vi.mocked(execBounded).mockImplementation((command, args, options) => {
    if (command === "git" && cancel.controller.signal.aborted) late.push(args[0]);
    else if (command === "git") cancel.git.shift()?.();
    return realExec.execBounded(command, args, options);
  });
  const turn = createReviewedTurn(context.role, context.repo);

  await expect(turn.compare({ snap, signal: cancel.controller.signal })).rejects.toMatchObject({
    isCanceled: true,
  });
  await turn.discard();

  expect(late).toEqual([]);
  expect(existsSync(record())).toBe(false);
});
