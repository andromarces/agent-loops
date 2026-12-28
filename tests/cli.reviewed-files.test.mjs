import { existsSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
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

const PRESENT = "Read again from disk each file that you assess.";
// Seven headless runs in one chain take near 15 s on a Windows runner.
const CHAIN_TIMEOUT_MS = 30_000;

// Usefulness: acceptance #2722: the list survives a chain of --continue-from links, and only the latest link lists from the record.
test(
  "a chain of continuations lists only what changed, and an older transcript gets no list",
  async () => {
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
    const link = async (name, from) => {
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
      expect(process.exitCode).toBe(0);
      return transcript;
    };

    const first = await link("first");
    await writeFile(join(repo, "a.txt"), "2");
    const second = await link("second", first);
    expect(prompts.at(-1)).toContain('Files changed since your last review:\n- "a.txt"\n\n');
    await writeFile(join(repo, "b.txt"), "2");
    const third = await link("third", second);
    expect(prompts.at(-1)).toContain('Files changed since your last review:\n- "b.txt"\n\n');
    // The session passed the state of the first link.
    await link("older", first);
    expect(prompts.at(-1)).toContain(PRESENT);
    const fourth = await link("fourth", third);
    // A run with no transcript advances the session.
    await writeFile(join(repo, "a.txt"), "3");
    await link(null, fourth);
    await link("after", fourth);
    expect(prompts.at(-1)).toContain(PRESENT);
    // No link writes its transcript before the reviewer turn.
    expect(written).not.toContain(true);
  },
  CHAIN_TIMEOUT_MS,
);
