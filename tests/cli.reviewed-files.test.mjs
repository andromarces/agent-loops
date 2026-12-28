import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execa } from "execa";
import { afterEach, expect, vi } from "vite-plus/test";
import { main } from "../src/cli.mjs";
import { createBarrierTest } from "./barrier-helpers.mjs";
import { removePath } from "./fs-helpers.mjs";
import { createTempRepo } from "./git-helpers.mjs";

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

// Usefulness: acceptance #2722: the list survives a chain of two --continue-from links in a review-only run.
test("a review-only chain of two continuations lists only what changed since the last review", async () => {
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
  // The reviewed baseline that the transcript of the link holds during its reviewer turn, or
  // `no file` when the link wrote none before the turn.
  const written = [];
  // Each link runs one reviewer turn, then finishes.
  const link = async (name, from) => {
    const replies = [REVIEW, FINISH];
    const adapter = (reply) => ({
      async run(state, prompt) {
        state.sessionId ??= "session";
        return reply(prompt);
      },
    });
    const transcript = join(out, `${name}.json`);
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
        "--transcript",
        transcript,
        ...(from ? ["--continue-from", from] : []),
      ],
      {
        codex: adapter(() => replies.shift()),
        claude: adapter(() => ACCEPT),
        agy: adapter(async (prompt) => {
          prompts.push(prompt);
          written.push(
            await readFile(transcript, "utf8").then(
              (text) => JSON.parse(text).roles.reviewer.reviewedBaseline,
              () => "no file",
            ),
          );
          return ACCEPT;
        }),
      },
    );
    expect(process.exitCode).toBe(0);
    return transcript;
  };

  const first = await link("first");
  await writeFile(join(repo, "a.txt"), "2");
  const second = await link("second", first);
  await writeFile(join(repo, "b.txt"), "2");
  const third = await link("third", second);

  expect(prompts[1]).toContain('Files changed since your last review:\n- "a.txt"\n\n');
  expect(prompts[2]).toContain('Files changed since your last review:\n- "b.txt"\n\n');
  const stored = JSON.parse(await readFile(third, "utf8")).roles.reviewer.reviewedBaseline;
  expect(stored.files.map(([path]) => path)).toEqual(["a.txt", "b.txt"]);
  await link("unchanged", third);
  // A stale baseline leaves the transcript before the turn. An unchanged one takes no write.
  expect(written).toEqual(["no file", undefined, undefined, "no file"]);

  // A transcript inside the work tree is written at the end only, so a killed run can leave an
  // earlier one. It holds no baseline.
  const inside = join(repo, "run.json");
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
      "--transcript",
      inside,
      "--continue-from",
      third,
    ],
    {
      codex: { run: async () => FINISH },
      claude: { run: async () => ACCEPT },
      agy: { run: async () => ACCEPT },
    },
  );
  expect(
    JSON.parse(await readFile(inside, "utf8")).roles.reviewer.reviewedBaseline,
  ).toBeUndefined();
});
