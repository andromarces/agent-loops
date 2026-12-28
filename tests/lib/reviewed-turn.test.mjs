import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { execa } from "execa";
import { afterEach, expect, vi } from "vite-plus/test";
import { execBounded } from "../../src/lib/exec.mjs";
import { createReviewedTurn } from "../../src/lib/reviewed-turn.mjs";
import {
  readReviewedRecord,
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
    writeReviewedRecord: vi.fn(real.writeReviewedRecord),
  };
});

const realExec = await vi.importActual("../../src/lib/exec.mjs");
const realRecords = await vi.importActual("../../src/lib/session-record.mjs");
const test = createBarrierTest();
const dirs = [];
const record = () => reviewedRecordPath("fake", "s-cancel");

afterEach(async () => {
  vi.mocked(execBounded).mockImplementation(realExec.execBounded);
  vi.mocked(readReviewedRecord).mockImplementation(realRecords.readReviewedRecord);
  vi.mocked(writeReviewedRecord).mockReset().mockImplementation(realRecords.writeReviewedRecord);
  vi.restoreAllMocks();
  const records = [record(), reviewedRecordPath("fake", "s-new")];
  await Promise.all([...records, ...dirs.splice(0)].map((path) => removePath(path)));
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

// One turn of `role`. It gives the file list, or null for the present rule. `killed` ends the turn
// after the compare.
async function turnOf(repo, role, { report = {}, session, killed = false } = {}) {
  const turn = createReviewedTurn(role, repo);
  const changes = await turn.compare({ snap: await snapshot(repo) });
  if (session) role.sessionId = session;
  if (!killed) {
    await turn.complete({ report, compacted: false, replaced: Boolean(session) });
  }
  return changes;
}

const kill = (repo, role) => turnOf(repo, role, { killed: true });
const nothingChanged = { changed: [], deleted: [] };

// The role that a state or transcript holds after the save of a null-report turn failed.
async function unsavedNullReport({ edit = true } = {}) {
  const context = await reviewed();
  if (edit) await writeFile(join(context.repo, "a.txt"), "2");
  const unsaved = structuredClone(context.role);
  await turnOf(context.repo, context.role, { report: null });
  return { ...context, unsaved };
}

// The present rule with no baseline for this turn, and a baseline again from the turn after it.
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

// Usefulness: requirement #2722 null report: the record keeps the marker when no save kept it, whatever ends the next turn.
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

// Usefulness: requirement #2722 null report: a role with no mark also finds the marker.
test("a role with no mark records no baseline after a null report", async () => {
  const { repo, unsaved } = await unsavedNullReport();
  delete unsaved.reviewedMark;

  await expectNoBaselineThenList(repo, unsaved);
});

// Usefulness: requirement #2722 null report: a cancel keeps the mark that covers a failed record write.
test("a cancel after the record step keeps the mark of the null report", async () => {
  const { repo, role } = await unsavedNullReport();

  await canceledAfterRecordStep(repo, role);

  expect(role.reviewedMark).toEqual({ sessionId: "s-cancel", nullReport: true });
});

// Usefulness: requirement #2722 null report: a cancel keeps the mark of a replaced session with a null report.
test("a cancel after a null report of a replaced session keeps the mark of the new session", async () => {
  const { repo, role } = await unsavedNullReport();
  const turn = createReviewedTurn(role, repo);
  await turn.compare({ snap: await snapshot(repo) });
  role.sessionId = "s-new";
  await turn.complete({ report: null, compacted: false, replaced: true });

  await turn.discard();

  expect(role.reviewedMark).toEqual({ sessionId: "s-new", nullReport: true });
});

// The state after a null report and a report-only turn, both saved, and the older state before them.
async function answeredNullReport() {
  const { repo, role, unsaved } = await unsavedNullReport();
  await turnOf(repo, role);
  return { repo, role, older: unsaved };
}

// Usefulness: requirement #2722 null report: the saved answer lets the next full review record a baseline and list again.
test("after a null report and its answer, a full review records a baseline and the list comes back", async () => {
  const { repo, role } = await answeredNullReport();
  expect(await turnOf(repo, role)).toBeNull();
  await writeFile(join(repo, "a.txt"), "3");

  expect(await turnOf(repo, role)).toEqual({ changed: ["a.txt"], deleted: [] });
});

// Usefulness: requirement #2722 null report: an answered marker outlives an ordinary turn that does not complete.
test.each([
  ["no other turn", async () => {}],
  ["a kill of the ordinary turn", kill],
  ["a failure of the ordinary turn", failedAfterCompare],
])("after a saved answer and %s, an older state records no baseline", async (_name, between) => {
  const { repo, role, older } = await answeredNullReport();
  await between(repo, structuredClone(role));

  await expectNoBaselineThenList(repo, older);
});

// Usefulness: requirement #2722 null report: each answer is unique, so a state with an earlier answer does not match.
test("a state with the answer of an earlier null report records no baseline", async () => {
  const { repo, role } = await answeredNullReport();
  const earlier = structuredClone(role);
  await turnOf(repo, role, { report: null });
  await turnOf(repo, structuredClone(role));

  await expectNoBaselineThenList(repo, earlier);
});

// Usefulness: requirement #2722 null report: a null report puts the open marker in the place of an answered one.
test("a null report over an answered marker records no baseline from that answer", async () => {
  const { repo, role } = await answeredNullReport();
  const answered = structuredClone(role);
  await turnOf(repo, role, { report: null });

  await expectNoBaselineThenList(repo, answered);
});

// Usefulness: requirement #2722 null report: a canceled turn that only the mark knows about still writes the marker.
test("a cancel before the compare writes the marker that a record write missed", async () => {
  const { repo, role } = await reviewed();
  const older = structuredClone(role);
  vi.spyOn(console, "error").mockImplementation(() => {});
  denyWrite();
  await turnOf(repo, role, { report: null });
  vi.mocked(writeReviewedRecord).mockReset().mockImplementation(realRecords.writeReviewedRecord);

  await canceledBeforeCompare(repo, role);

  await expectNoBaselineThenList(repo, older);
});

// Usefulness: requirement #2722 null report: a failed answer write leaves the null-report mark in the state.
test("a failed answer write keeps the mark of the null report", async () => {
  const { repo, role } = await reviewed();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.mocked(writeReviewedRecord).mockRejectedValue(new Error("denied"));
  await turnOf(repo, role, { report: null });
  await turnOf(repo, role);
  vi.mocked(writeReviewedRecord).mockReset().mockImplementation(realRecords.writeReviewedRecord);

  await expectNoBaselineThenList(repo, role);
});

// Usefulness: database write discipline: a record that holds the marker takes no second write.
test("a second null report writes no record", async () => {
  const { repo, role } = await unsavedNullReport();
  vi.mocked(writeReviewedRecord).mockClear();

  await turnOf(repo, role, { report: null });

  expect(vi.mocked(writeReviewedRecord)).not.toHaveBeenCalled();
});

const denyWrite = () =>
  vi.mocked(writeReviewedRecord).mockImplementationOnce(async () => {
    throw new Error("denied");
  });

// Usefulness: requirement #2722 null report: a failed marker write leaves no baseline behind.
test("a failed marker write removes the baseline of an unchanged tree", async () => {
  const { repo, role } = await reviewed();
  vi.spyOn(console, "error").mockImplementation(() => {});
  denyWrite();

  await turnOf(repo, role, { report: null });

  expect(existsSync(record())).toBe(false);
});

// Usefulness: requirement #2722 null report: the turn after a saved mark puts the marker that the record write missed.
test("a turn after a mark alone leaves the marker for an older transcript", async () => {
  const { repo, role } = await reviewed();
  const older = structuredClone(role);
  vi.spyOn(console, "error").mockImplementation(() => {});
  denyWrite();
  await turnOf(repo, role, { report: null });
  vi.mocked(writeReviewedRecord).mockReset().mockImplementation(realRecords.writeReviewedRecord);

  await kill(repo, role);

  await expectNoBaselineThenList(repo, older);
});

// Usefulness: requirement #2722 null report: a replaced session leaves the marker for the old and the new session id.
test("a null report of a replaced session marks both sessions", async () => {
  const { repo, role } = await reviewed();
  const unsaved = structuredClone(role);
  await turnOf(repo, role, { report: null, session: "s-new" });
  // A report of a third turn that leaves the old session says nothing about it, and writes nothing.
  vi.mocked(writeReviewedRecord).mockClear();
  await turnOf(repo, structuredClone(unsaved), { session: "s-new" });
  expect(vi.mocked(writeReviewedRecord)).not.toHaveBeenCalled();

  await expectNoBaselineThenList(repo, { kind: "fake", sessionId: "s-new" });
  await expectNoBaselineThenList(repo, unsaved);
});
