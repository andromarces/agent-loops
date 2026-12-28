import { existsSync } from "node:fs";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execa } from "execa";
import { afterEach, expect, vi } from "vite-plus/test";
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
// A repository with a `link` that runs one headless chain link, and the prompts of its reviewer turns.
async function chain() {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  const repo = await createTempRepo();
  const out = await mkdtemp(join(tmpdir(), "reviewed-chain-"));
  dirs.push(repo, out);
  await writeFile(join(repo, "a.txt"), "1");
  await writeFile(join(repo, "b.txt"), "1");
  await execa("git", ["add", "-A"], { cwd: repo });
  await execa("git", ["commit", "-qm", "files"], { cwd: repo });
  const prompts = [];
  // Whether the transcript of the link existed during its reviewer turn.
  const written = [];
  // Each link runs one reviewer turn, then finishes. A null name runs with no transcript.
  const link = async (name, from, exit = 0) => {
    const replies = [REVIEW, FINISH];
    const adapter = (reply) => ({
      async run(state, prompt) {
        state.sessionId ??= "session";
        return reply(prompt);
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
          return ACCEPT;
        }),
      },
    );
    expect(process.exitCode).toBe(exit);
    return transcript;
  };
  return { repo, link, prompts, written };
}

// Usefulness: acceptance #2722: the list survives a chain of --continue-from links, and only the latest link lists from the record.
test("a chain of continuations lists only what changed, and an older transcript gets no list", async () => {
  const { repo, link, prompts, written } = await chain();
  const first = await link("first");
  await writeFile(join(repo, "a.txt"), "2");
  const second = await link("second", first);
  expect(prompts.at(-1)).toContain('Files changed since your last review:\n- "a.txt"\n\n');
  await writeFile(join(repo, "b.txt"), "2");
  await link("third", second);
  expect(prompts.at(-1)).toContain('Files changed since your last review:\n- "b.txt"\n\n');
  // The session passed the state of the first link.
  await link("older", first);
  expect(prompts.at(-1)).toContain(PRESENT);
  // No link writes its transcript before the reviewer turn.
  expect(written).not.toContain(true);
});

// Usefulness: requirement #2722 continuations: a run with no transcript advances the session past the earlier transcript.
test("a continuation from before a run with no transcript gets no list", async () => {
  const { repo, link, prompts, written } = await chain();
  const first = await link("first");
  await writeFile(join(repo, "a.txt"), "2");
  await link(null, first);
  await link("after", first);

  expect(prompts.at(-1)).toContain(PRESENT);
  expect(written).not.toContain(true);
});

// Usefulness: ADR 0416: a cancel at the record save of a continuation exits 130 and keeps no mark.
test("a cancel at the record save of a continuation exits 130 with no record and no mark", async () => {
  const { repo, link } = await chain();
  const first = await link("first");
  await writeFile(join(repo, "a.txt"), "2");
  vi.mocked(writeReviewedRecord).mockImplementationOnce(async (...args) => {
    await realRecords.writeReviewedRecord(...args);
    process.emit("SIGINT");
  });

  const second = await link("second", first, 130);

  const transcript = JSON.parse(await readFile(second, "utf8"));
  expect(transcript.roles.reviewer.reviewedMark).toBeUndefined();
  expect(existsSync(reviewedRecordPath("agy", "session"))).toBe(false);
});
