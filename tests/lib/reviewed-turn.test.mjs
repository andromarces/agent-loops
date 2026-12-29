import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { execa } from "execa";
import { afterEach, expect, vi } from "vite-plus/test";
import { execBounded } from "../../src/lib/exec.mjs";
import { sha256 } from "../../src/lib/hash.mjs";
import { createReviewedTurn } from "../../src/lib/reviewed-turn.mjs";
import {
  readReviewedRecord,
  removeReviewedRecord,
  reviewedRecordPath,
  writeReviewedRecord,
} from "../../src/lib/session-record.mjs";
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
  return {
    ...real,
    readReviewedRecord: vi.fn(real.readReviewedRecord),
    removeReviewedRecord: vi.fn(real.removeReviewedRecord),
    writeReviewedRecord: vi.fn(real.writeReviewedRecord),
  };
});

const realExec = await vi.importActual("../../src/lib/exec.mjs");
const realRecords = await vi.importActual("../../src/lib/session-record.mjs");
const test = createBarrierTest();
const dirs = [];
const record = () => reviewedRecordPath("fake", "s-cancel");

const restoreRecords = () => {
  vi.mocked(readReviewedRecord).mockReset().mockImplementation(realRecords.readReviewedRecord);
  vi.mocked(removeReviewedRecord).mockReset().mockImplementation(realRecords.removeReviewedRecord);
  vi.mocked(writeReviewedRecord).mockReset().mockImplementation(realRecords.writeReviewedRecord);
};

afterEach(async () => {
  vi.mocked(execBounded).mockImplementation(realExec.execBounded);
  restoreRecords();
  vi.restoreAllMocks();
  const records = [record(), reviewedRecordPath("fake", "s-new")];
  await Promise.all([...records, ...dirs.splice(0)].map((path) => removePath(path)));
});

const git = (cwd, ...args) => execa("git", args, { cwd });

// A repository with the first turn of a session completed, so a mark and a baseline exist.
async function reviewed() {
  const repo = await createTempRepo();
  dirs.push(repo);
  await writeFile(join(repo, "a.txt"), "1");
  await git(repo, "add", "-A");
  await git(repo, "commit", "-qm", "files");
  const role = { kind: "fake", sessionId: null, sessionPromptBytes: 10 };
  const turn = createReviewedTurn(role, repo);
  await turn.compare({ snap: await snapshot(repo) });
  role.sessionId = "s-cancel";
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

// One turn of `role`. It gives the file list, or null for the present rule. `killed` ends the turn
// after the compare.
async function turnOf(
  repo,
  role,
  { report = {}, compacted = false, session, killed = false } = {},
) {
  const turn = createReviewedTurn(role, repo);
  const changes = await turn.compare({ snap: await snapshot(repo) });
  if (session) role.sessionId = session;
  if (!killed) {
    await turn.complete({ report, compacted, replaced: Boolean(session) });
  }
  return changes;
}

const kill = (repo, role) => turnOf(repo, role, { killed: true });
const nothingChanged = { changed: [], deleted: [] };

// The role that a state or transcript holds after the save of a null-report turn failed.
async function unsavedNullReport() {
  const context = await reviewed();
  await writeFile(join(context.repo, "a.txt"), "2");
  const unsaved = structuredClone(context.role);
  await turnOf(context.repo, context.role, { report: null });
  return { ...context, unsaved };
}

// The present rule for this turn and the next one, and a list from the turn after them.
async function expectNoBaselineThenList(repo, role) {
  expect(await turnOf(repo, role)).toBeNull();
  expect(await turnOf(repo, role)).toBeNull();
  expect(await turnOf(repo, role)).toEqual(nothingChanged);
}

const canceledBeforeCompare = async (repo, role) => {
  const turn = createReviewedTurn(role, repo);
  const snap = await snapshot(repo);
  await expect(turn.compare({ snap, signal: AbortSignal.abort() })).rejects.toThrow();
  await turn.discard();
};
const failedAfterCompare = async (repo, role) => {
  const turn = createReviewedTurn(role, repo);
  await turn.compare({ snap: await snapshot(repo) });
  await turn.discard();
};

// A cancel that lands during the record step is seen after it, so the turn is then discarded.
const canceledAfterRecordStep = async (repo, role) => {
  const turn = createReviewedTurn(role, repo);
  await turn.compare({ snap: await snapshot(repo) });
  await turn.complete({ report: {}, compacted: false, replaced: false });
  await turn.discard();
};

// Usefulness: requirement #2722 null report: a failed save of its turn gives no baseline, whatever ends the next turn.
test.each([
  ["no other turn", async () => {}],
  ["a second null report", (repo, role) => turnOf(repo, role, { report: null })],
  ["a cancel before the compare", canceledBeforeCompare],
  ["a failure", failedAfterCompare],
  ["a kill", kill],
  ["a cancel after the record step", canceledAfterRecordStep],
  ["a report-only turn that nothing saved", (repo, role) => turnOf(repo, role)],
])("after an unsaved null report and %s, no turn lists from a baseline", async (_name, between) => {
  const { repo, unsaved } = await unsavedNullReport();
  await between(repo, structuredClone(unsaved));

  await expectNoBaselineThenList(repo, unsaved);
});

// Usefulness: requirement #2722 positive proof: an unreadable record after a null report gives a report-only retry no baseline.
test("a report-only retry that cannot read the record after a null report records no baseline", async () => {
  const { repo, unsaved } = await unsavedNullReport();
  vi.mocked(readReviewedRecord).mockResolvedValue(null);
  expect(await turnOf(repo, unsaved)).toBeNull();
  restoreRecords();

  expect(await turnOf(repo, unsaved)).toBeNull();
});

const FAILED_ACTIONS = {
  write: () => vi.mocked(writeReviewedRecord).mockRejectedValue(new Error("denied")),
  read: () => vi.mocked(readReviewedRecord).mockResolvedValue(null),
  // A removal that fails empties the file.
  removal: () =>
    vi.mocked(removeReviewedRecord).mockImplementation(async () => {
      await writeFile(record(), "");
      return new Error("denied");
    }),
};

// Usefulness: requirement #2722 positive proof: no record action of a null-report turn has to succeed.
test.each(Object.keys(FAILED_ACTIONS))(
  "a null report with a failed record %s gives a report-only retry no baseline",
  async (action) => {
    const { repo, role } = await reviewed();
    await writeFile(join(repo, "a.txt"), "2");
    const older = structuredClone(role);
    vi.spyOn(console, "error").mockImplementation(() => {});
    FAILED_ACTIONS[action]();
    await turnOf(repo, role, { report: null });
    restoreRecords();

    await expectNoBaselineThenList(repo, older);
  },
);

// Usefulness: requirement #2722 positive proof: a resumed turn without a matching record writes an answer, never a baseline.
test.each([
  ["no record", () => removePath(record())],
  ["an empty record", () => writeFile(record(), "")],
  ["a malformed record", () => writeFile(record(), "{")],
  ["the record of another turn", () => writeFile(record(), JSON.stringify({ answered: "other" }))],
  [
    "a matched record of another shape",
    async (role) => {
      await writeFile(record(), "{}");
      role.reviewedMark.digest = sha256("{}");
    },
  ],
  ["a mark of another session", (role) => (role.reviewedMark.sessionId = "s-new")],
  ["an older transcript", (role) => (role.sessionPromptBytes -= 1)],
  ["no mark, as in a state that main wrote", (role) => delete role.reviewedMark],
])("a resumed turn with %s records no baseline", async (_name, arrange) => {
  const { repo, role } = await reviewed();
  await arrange(role);

  await expectNoBaselineThenList(repo, role);
});

// Usefulness: requirement #2722 positive proof: a turn with no reviewed report leaves no record, also on an unchanged tree.
test.each([
  ["a null report", (repo, role) => turnOf(repo, role, { report: null })],
  ["a failure", failedAfterCompare],
  ["a cancel before the compare", canceledBeforeCompare],
  ["a cancel after the record step", canceledAfterRecordStep],
  ["a compaction", (repo, role) => turnOf(repo, role, { compacted: true })],
  ["a replaced session", (repo, role) => turnOf(repo, role, { session: "s-new" })],
])("%s leaves no record", async (_name, end) => {
  const { repo, role } = await reviewed();

  await end(repo, role);

  expect(existsSync(record())).toBe(false);
  expect(existsSync(reviewedRecordPath("fake", "s-new"))).toBe(false);
});

// The state after a null report and a report-only turn, both saved, and the older state before them.
async function answeredNullReport() {
  const { repo, role, unsaved } = await unsavedNullReport();
  await turnOf(repo, role);
  return { repo, role, older: unsaved };
}

// Usefulness: requirement #2722 positive proof: a turn that an answer proves records a baseline, and the list comes back.
test("after a null report and its answer, a full review records a baseline and the list comes back", async () => {
  const { repo, role } = await answeredNullReport();
  expect(await turnOf(repo, role)).toBeNull();
  await writeFile(join(repo, "a.txt"), "3");

  expect(await turnOf(repo, role)).toEqual({ changed: ["a.txt"], deleted: [] });
});

// Usefulness: requirement #2722 positive proof: an answer proves no older state, also after an ordinary turn that does not complete.
test.each([
  ["no other turn", async () => {}],
  ["a kill of the ordinary turn", kill],
  ["a failure of the ordinary turn", failedAfterCompare],
])("after a saved answer and %s, an older state records no baseline", async (_name, between) => {
  const { repo, role, older } = await answeredNullReport();
  await between(repo, structuredClone(role));

  await expectNoBaselineThenList(repo, older);
});

// Usefulness: requirement #2722 positive proof: each answer is unique, so a state with an earlier answer does not match.
test("a state with the answer of an earlier null report records no baseline", async () => {
  const { repo, role } = await answeredNullReport();
  const earlier = structuredClone(role);
  await turnOf(repo, role, { report: null });
  await turnOf(repo, structuredClone(role));

  await expectNoBaselineThenList(repo, earlier);
});

// Usefulness: database write discipline: a null report writes no record.
test("a null report writes no record", async () => {
  const { repo, role } = await reviewed();
  vi.mocked(writeReviewedRecord).mockClear();

  await turnOf(repo, role, { report: null });

  expect(vi.mocked(writeReviewedRecord)).not.toHaveBeenCalled();
});
