import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { execa } from "execa";
import { afterEach, expect, vi } from "vite-plus/test";
import { statePaths, writeState } from "../../src/lib/runstate.mjs";
import { main as runRoleMain } from "../../src/role/index.mjs";
import {
  removeReviewedRecord,
  reviewedRecordPath,
  writeReviewedRecord,
} from "../../src/lib/session-record.mjs";
import {
  cleanup,
  INIT_OVERRIDES,
  newRunRepo,
  readRepoState,
  recordingAdapter,
  reviewerTurn,
  spyStdoutWrite,
} from "./helpers.mjs";
import { createBarrierTest } from "../barrier-helpers.mjs";

vi.mock("../../src/lib/runstate.mjs", async (importOriginal) => {
  const real = await importOriginal();
  return { ...real, writeState: vi.fn(real.writeState) };
});
vi.mock("../../src/lib/session-record.mjs", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    removeReviewedRecord: vi.fn(real.removeReviewedRecord),
    writeReviewedRecord: vi.fn(real.writeReviewedRecord),
  };
});

const realState = await vi.importActual("../../src/lib/runstate.mjs");
const realRecords = await vi.importActual("../../src/lib/session-record.mjs");
const test = createBarrierTest();

afterEach(cleanup);

const PRESENT = "Read again from disk each file that you assess.";
const NONE = "No file changed since your last review.";
const ACCEPT = `\`\`\`agent-loop-report\n${JSON.stringify({ conclusion: "done", why: "ok", blockers: "none", checks: "none", verdict: "accept" })}\n\`\`\``;

async function reviewedRun() {
  const repo = await newRunRepo();
  await writeFile(join(repo, "a.txt"), "1");
  await writeFile(join(repo, "b.txt"), "1");
  await execa("git", ["add", "-A"], { cwd: repo });
  await execa("git", ["commit", "-qm", "files"], { cwd: repo });
  const reviewer = recordingAdapter([]);
  const agents = { fake1: recordingAdapter([]), fake2: reviewer };
  // One separate dispatch. It returns the prompt and the state and record write counts.
  const turn = async (reply = ACCEPT, init = []) => {
    reviewer.run = async function (state, prompt) {
      this.recorded.push({ prompt });
      state.sessionId ??= "sess-r";
      return reply;
    };
    vi.mocked(writeState).mockClear();
    vi.mocked(writeReviewedRecord).mockClear();
    vi.mocked(removeReviewedRecord).mockClear();
    const result = await reviewerTurn(repo, agents, init);
    return {
      result,
      prompt: reviewer.recorded.at(-1).prompt,
      stateWrites: vi.mocked(writeState).mock.calls.length,
      recordWrites: vi.mocked(writeReviewedRecord).mock.calls.length,
      recordRemovals: vi.mocked(removeReviewedRecord).mock.calls.length,
    };
  };
  await turn(ACCEPT, INIT_OVERRIDES);
  return { repo, turn, agents };
}

// Usefulness: acceptance #2722: the list survives a separate role dispatch process, and an unchanged one adds no write.
test("the list survives separate reviewer dispatches, and an unchanged one writes no record", async () => {
  const { repo, turn } = await reviewedRun();
  await writeFile(join(repo, "a.txt"), "2");
  const changed = await turn();
  expect(changed.prompt).toContain('- "a.txt"');
  expect(changed.prompt).not.toContain("b.txt");
  expect(changed.recordWrites).toBe(1);

  const unchanged = await turn();

  expect(unchanged.prompt).toContain(NONE);
  expect(unchanged.recordWrites).toBe(0);
  expect(unchanged.stateWrites).toBe(changed.stateWrites);
  // The state holds a digest of the record, and no path of it.
  expect(JSON.stringify((await readRepoState(repo)).roles.reviewer)).not.toContain("a.txt");

  // A stage changes the staged entry, so it lists the path and replaces the record.
  await execa("git", ["add", "a.txt"], { cwd: repo });
  const staged = await turn();
  expect(staged.prompt).toContain('- "a.txt"');
  expect([staged.recordWrites, staged.recordRemovals]).toEqual([1, 1]);

  // A commit of the staged content changes no staged entry and no byte.
  await execa("git", ["commit", "-qm", "staged"], { cwd: repo });
  const committed = await turn();
  expect(committed.prompt).toContain(NONE);
  expect([committed.recordWrites, committed.recordRemovals]).toEqual([0, 0]);
  expect(committed.stateWrites).toBe(unchanged.stateWrites);
});

// Usefulness: requirement #2722 other versions: a state that main advanced keeps the unknown mark and uses the present rule.
test("a state that another version advanced uses the present rule", async () => {
  const { repo, turn } = await reviewedRun();
  const state = await readRepoState(repo);
  // Main raises the prompt byte sum on a turn and keeps the fields that it does not know.
  state.roles.reviewer.sessionPromptBytes += 100;
  await writeState(statePaths({ cwd: repo }).stateFile, state);

  expect((await turn()).prompt).toContain(PRESENT);
});

// Usefulness: requirement #2722 positive proof: after a null report, two dispatches use the present rule, then the list comes back.
test("the two turns after a null report use the present rule across dispatches", async () => {
  const { repo, turn } = await reviewedRun();
  await turn("no record");

  const reportOnly = await turn();
  expect(reportOnly.prompt).toContain(PRESENT);
  // An answer record, then a baseline.
  expect(reportOnly.recordWrites).toBe(1);
  const next = await turn();
  expect(next.prompt).toContain(PRESENT);
  expect(next.recordWrites).toBe(1);
  expect((await turn()).prompt).toContain(NONE);
  await writeFile(join(repo, "a.txt"), "2");
  expect((await turn()).prompt).toContain('- "a.txt"');
});

// Usefulness: requirement #2722 null report: a failed state save after it still gives no list from a baseline.
test("a null report with a failed state save records no baseline in the next dispatch", async () => {
  const { repo, turn } = await reviewedRun();
  await writeFile(join(repo, "a.txt"), "2");
  // The final save of the turn fails. The other state writes pass.
  vi.mocked(writeState).mockImplementation((file, state) =>
    state.lifecycle === "active"
      ? Promise.reject(new Error("denied"))
      : realState.writeState(file, state),
  );
  expect((await turn("no record")).result.payload).toMatchObject({ error: "denied" });
  vi.mocked(writeState).mockImplementation(realState.writeState);
  // The next call only marks the run interrupted.
  await turn();

  expect((await turn(ACCEPT, ["--resume-interrupted"])).prompt).toContain(PRESENT);
  expect((await turn()).prompt).toContain(PRESENT);
  expect((await turn()).prompt).toContain(NONE);
});

// Usefulness: requirement #2722 null report: a save that keeps failing never lets a report-only turn record a baseline.
test("a retried report-only dispatch records no baseline while the final save fails", async () => {
  const { repo, turn } = await reviewedRun();
  await writeFile(join(repo, "a.txt"), "2");
  // Each final save of a turn fails. The other state writes pass.
  vi.mocked(writeState).mockImplementation((file, state) =>
    state.lifecycle === "active"
      ? Promise.reject(new Error("denied"))
      : realState.writeState(file, state),
  );
  const resumed = async (reply) => {
    // The first call after a lost save only marks the run interrupted.
    await turn();
    return turn(reply, ["--resume-interrupted"]);
  };
  await turn("no record");
  expect((await resumed()).result.payload).toMatchObject({ error: "denied" });
  vi.mocked(writeState).mockImplementation(realState.writeState);

  expect((await resumed()).prompt).toContain(PRESENT);
  expect((await turn()).prompt).toContain(PRESENT);
});

// Usefulness: ADR 0416: a cancel at the record save ends a dispatch as canceled, with no accept, record, or mark.
test("a cancel at the record save cancels a reviewer dispatch", async () => {
  const { repo, agents } = await reviewedRun();
  await writeFile(join(repo, "a.txt"), "2");
  const promptFile = join(repo, ".git", "prompt.txt");
  await writeFile(promptFile, "review");
  vi.mocked(writeReviewedRecord).mockImplementationOnce(async (...args) => {
    await realRecords.writeReviewedRecord(...args);
    process.emit("SIGINT");
  });
  const stdout = spyStdoutWrite();
  vi.spyOn(console, "error").mockImplementation(() => {});
  const exitCode = process.exitCode;

  await runRoleMain(
    ["dispatch", "--role", "reviewer", "--cwd", repo, "--prompt-file", promptFile],
    { agents },
  );

  const envelope = JSON.parse(stdout.mock.calls.at(-1)[0]);
  expect(process.exitCode).toBe(130);
  process.exitCode = exitCode;
  vi.restoreAllMocks();
  expect(envelope).toMatchObject({ status: "error", error: "reviewer was canceled." });
  expect(JSON.stringify(envelope)).not.toContain("accept");
  expect(existsSync(reviewedRecordPath("fake2", "sess-r"))).toBe(false);
  expect((await readRepoState(repo)).roles.reviewer.reviewedMark).toBeUndefined();
});
