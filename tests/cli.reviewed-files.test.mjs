import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execa } from "execa";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, vi } from "vite-plus/test";
import { main } from "../src/cli.mjs";
import { reviewedRecordPath, writeReviewedRecord } from "../src/lib/session-record.mjs";
import { createBarrierTest } from "./barrier-helpers.mjs";
import { removePath } from "./fs-helpers.mjs";
import { createTempRepo } from "./git-helpers.mjs";

vi.mock("../src/lib/session-record.mjs", async (importOriginal) => {
  const real = await importOriginal();
  return { ...real, writeReviewedRecord: vi.fn(real.writeReviewedRecord) };
});

const realRecords = await vi.importActual("../src/lib/session-record.mjs");
const test = createBarrierTest();
const dirs = [];
const exitCode = process.exitCode;

afterEach(async () => {
  process.exitCode = exitCode;
  vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map((dir) => removePath(dir)));
});

const record = (value) => `\`\`\`agent-loop-report\n${JSON.stringify(value)}\n\`\`\``;
const ACCEPT = record({
  conclusion: "ok",
  why: "ok",
  blockers: "none",
  checks: "t",
  verdict: "accept",
});
const REVIEW = JSON.stringify({ action: "run_reviewer", prompt: "r" });
const FINISH = JSON.stringify({
  action: "finish",
  summary: { changed: "a", verified: "b", deferred: "c", notDone: "d", open: "e" },
});

const PRESENT = "Read again from disk each file that you assess.";

const quiet = () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
};

// A `link` that runs one headless chain link in `repo`, and the prompts of its reviewer turns.
function linksOn(repo, out) {
  const prompts = [];
  // Whether the transcript of the link existed during its reviewer turn.
  const written = [];
  // Each link runs its reviewer turns, then finishes. A null name runs with no transcript.
  const link = async (name, from, { exit = 0, turns = 1, reply = () => ACCEPT } = {}) => {
    const replies = [...Array(turns).fill(REVIEW), FINISH];
    const adapter = (run) => ({
      async run(state, prompt) {
        state.sessionId ??= "session";
        return run(prompt);
      },
    });
    const transcript = name === null ? null : join(out, `${name}.json`);
    await main(
      [
        "--orchestrator",
        "codex",
        "--worker",
        "claude",
        "--reviewer",
        "agy",
        "--task",
        "long task",
        "--mode",
        "review-only",
        "--cwd",
        repo,
        ...(transcript ? ["--transcript", transcript] : []),
        ...(from ? ["--continue-from", from] : []),
      ],
      {
        codex: adapter(() => replies.shift()),
        claude: adapter(() => ACCEPT),
        agy: adapter(async (prompt) => {
          prompts.push(prompt);
          written.push(transcript !== null && existsSync(transcript));
          return reply(transcript);
        }),
      },
    );
    expect(process.exitCode).toBe(exit);
    return transcript;
  };
  return { link, prompts, written };
}

const outDir = () => mkdtemp(join(tmpdir(), "reviewed-chain-"));
const writeTree = (repo, text) =>
  Promise.all(["a.txt", "b.txt"].map((path) => writeFile(join(repo, path), text)));
const recordPath = () => reviewedRecordPath("agy", "session");

// The repository and the first link that each test continues from. Its transcript stays as it is.
const base = {};

beforeAll(async () => {
  quiet();
  base.repo = await createTempRepo();
  base.out = await outDir();
  await writeTree(base.repo, "1");
  await execa("git", ["add", "-A"], { cwd: base.repo });
  await execa("git", ["commit", "-qm", "files"], { cwd: base.repo });
  const { link, written } = linksOn(base.repo, base.out);
  base.first = await link("first");
  base.written = [...written];
  base.record = await readFile(recordPath());
  process.exitCode = exitCode;
  vi.restoreAllMocks();
});

afterAll(() => Promise.all([base.repo, base.out].map((dir) => removePath(dir))));

// The state after the first link: the tree and the reviewed record are as that link left them.
async function chain() {
  quiet();
  await writeTree(base.repo, "1");
  await writeFile(recordPath(), base.record);
  const out = await outDir();
  dirs.push(out);
  return { repo: base.repo, first: base.first, ...linksOn(base.repo, out) };
}

// Usefulness: acceptance #2722: the list survives a chain of --continue-from links.
test("a chain of continuations lists only what changed", async () => {
  const { repo, first, link, prompts, written } = await chain();
  await writeFile(join(repo, "a.txt"), "2");
  const second = await link("second", first);
  expect(prompts.at(-1)).toContain('Files changed since your last review:\n- "a.txt"\n\n');
  await writeFile(join(repo, "b.txt"), "2");
  await link("third", second);
  expect(prompts.at(-1)).toContain('Files changed since your last review:\n- "b.txt"\n\n');
  // No link writes its transcript before the reviewer turn.
  expect([...base.written, ...written]).not.toContain(true);
});

// Usefulness: acceptance #2722: only the latest link lists from the record.
test("a continuation from a transcript that the session passed gets no list", async () => {
  const { repo, first, link, prompts, written } = await chain();
  await writeFile(join(repo, "a.txt"), "2");
  await link("second", first);

  await link("older", first);

  expect(prompts.at(-1)).toContain(PRESENT);
  expect([...base.written, ...written]).not.toContain(true);
});

// Usefulness: requirement #2722 continuations: a run with no transcript advances the session past the earlier transcript.
test("a continuation from before a run with no transcript gets no list", async () => {
  const { repo, first, link, prompts, written } = await chain();
  await writeFile(join(repo, "a.txt"), "2");
  await link(null, first);
  await link("after", first);

  expect(prompts.at(-1)).toContain(PRESENT);
  expect([...base.written, ...written]).not.toContain(true);
});

// Usefulness: requirement #2722 positive proof: the list comes back after a null report, a report-only turn, and a full review.
test("a chain lists again after a null report, a report-only turn, and a full review", async () => {
  const { repo, first, link, prompts } = await chain();
  await writeFile(join(repo, "a.txt"), "2");
  const replies = ["no record", ACCEPT, ACCEPT];
  const second = await link("second", first, { turns: 3, reply: () => replies.shift() });
  const present = expect.stringContaining(PRESENT);
  expect(prompts.slice(-2)).toEqual([present, present]);
  await writeFile(join(repo, "b.txt"), "2");
  await link("third", second);
  expect(prompts.at(-1)).toContain('Files changed since your last review:\n- "b.txt"\n\n');
});

// Usefulness: requirement #2722 null report: a link that the next one cannot continue from leaves no proof behind.
test.each([
  ["a failed transcript save", "lost"],
  ["a run with no transcript", null],
])("after a null report and %s, the older transcript gives no list", async (_name, name) => {
  const { repo, first, link, prompts } = await chain();
  await writeFile(join(repo, "a.txt"), "2");
  // A directory at the transcript path makes the save fail. A run with no transcript saves none.
  await link(name, first, {
    reply: async (transcript) => {
      if (transcript) await mkdir(transcript);
      return "no record";
    },
  });

  // The report-only turn, then the turn after it.
  await link("report-only", first, { turns: 2 });

  expect(prompts.at(-2)).toContain(PRESENT);
  expect(prompts.at(-1)).toContain(PRESENT);
});

// The unsaved run is in a hook, so neither part comes near its own timeout on a slow runner.
describe.each([
  ["a failed transcript save", "lost"],
  ["a run with no transcript", null],
])("after an unsaved report-only turn and %s", (_name, name) => {
  let lost;
  // One run holds the null report and its report-only turn, and it saves neither.
  beforeEach(async () => {
    lost = await chain();
    await writeFile(join(lost.repo, "a.txt"), "2");
    const replies = ["no record", ACCEPT];
    await lost.link(name, lost.first, {
      turns: 2,
      reply: async (transcript) => {
        if (transcript && replies.length === 2) await mkdir(transcript);
        return replies.shift();
      },
    });
  });

  // Usefulness: requirement #2722 null report: a report-only turn whose result no one saved gives a retry no baseline.
  test("a retry records no baseline", async () => {
    const { first, link, prompts } = lost;
    // The retry from the older transcript, then the turn after it.
    await link("retry", first, { turns: 2 });

    expect(prompts.at(-2)).toContain(PRESENT);
    expect(prompts.at(-1)).toContain(PRESENT);
  });
});

// Usefulness: ADR 0416: a cancel at the record save of a continuation exits 130 and keeps no mark.
test("a cancel at the record save of a continuation exits 130 with no record and no mark", async () => {
  const { repo, first, link } = await chain();
  await writeFile(join(repo, "a.txt"), "2");
  vi.mocked(writeReviewedRecord).mockImplementationOnce(async (...args) => {
    await realRecords.writeReviewedRecord(...args);
    process.emit("SIGINT");
  });

  const second = await link("second", first, { exit: 130 });

  const transcript = JSON.parse(await readFile(second, "utf8"));
  expect(transcript.roles.reviewer.reviewedMark).toBeUndefined();
  expect(existsSync(recordPath())).toBe(false);
});
