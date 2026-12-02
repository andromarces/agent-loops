import { readFile, writeFile } from "node:fs/promises";
import { afterEach, expect, test, vi } from "vite-plus/test";

// Answers `git` from memory, so the two in-process runs start no git process.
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

import { main } from "../src/cli.mjs";
import { cleanRepoGit, createWithContinueRepo } from "./git-helpers.mjs";

afterEach(() => {
  gitDouble.answer = null;
});

const withContinueRepo = createWithContinueRepo(gitDouble);

const BASE = [
  "--orchestrator",
  "codex",
  "--worker",
  "claude",
  "--reviewer",
  "agy",
  "--task",
  "report format task",
];

const JSON_REPLY = `\`\`\`agent-loop-report\n{"conclusion":"done","why":"ok","blockers":"none"}\n\`\`\``;
const WORK = JSON.stringify({ action: "run_worker", prompt: "w" });
const ABORT = JSON.stringify({ action: "abort", reason: "done" });

function agents(orchReplies, workerReplies, prompts) {
  const adapter = (name, replies) => ({
    async run(state, prompt) {
      prompts.push({ name, prompt });
      state.sessionId ??= `${name}-session`;
      return replies.shift();
    },
  });
  return {
    codex: adapter("codex", orchReplies),
    claude: adapter("claude", workerReplies),
    agy: adapter("agy", []),
  };
}

const transcriptOf = async (path) => JSON.parse(await readFile(path, "utf8"));

// Usefulness: verifies the headless flag reaches the worker prompt, is stored in the transcript, and
// survives --continue-from without the flag (ADR 0190 decision 5).
test("--report-format json is stored and kept by --continue-from", async () => {
  await withContinueRepo(async (repo, transcriptPath) => {
    const prompts = [];
    const first = agents([WORK, ABORT], [JSON_REPLY], prompts);
    await main(
      [
        ...BASE,
        "--cwd",
        repo,
        "--max-steps",
        "2",
        "--transcript",
        transcriptPath,
        "--report-format",
        "json",
      ],
      first,
    );
    expect(process.exitCode).toBe(1);
    expect(prompts.find((entry) => entry.name === "claude").prompt).toContain("agent-loop-report");
    expect((await transcriptOf(transcriptPath)).options.reportFormat).toBe("json");

    prompts.length = 0;
    const second = agents([WORK, ABORT], [JSON_REPLY], prompts);
    await main(
      [
        ...BASE,
        "--cwd",
        repo,
        "--max-steps",
        "2",
        "--continue-from",
        transcriptPath,
        "--transcript",
        transcriptPath,
      ],
      second,
    );
    expect(prompts.find((entry) => entry.name === "claude").prompt).toContain("agent-loop-report");
    expect((await transcriptOf(transcriptPath)).options.reportFormat).toBe("json");
  });
});

// Usefulness: verifies a transcript written before the option existed reads as markdown, so main's
// behavior is unchanged (ADR 0190 decision 5).
test("a transcript with no report format reads as markdown", async () => {
  await withContinueRepo(async (repo, transcriptPath) => {
    const prompts = [];
    const first = agents([WORK, ABORT], ["Conclusion: done\nWhy: ok\nBlockers: none"], prompts);
    await main([...BASE, "--cwd", repo, "--max-steps", "2", "--transcript", transcriptPath], first);
    const transcript = await transcriptOf(transcriptPath);
    delete transcript.options.reportFormat;
    await writeFile(transcriptPath, JSON.stringify(transcript), "utf8");

    prompts.length = 0;
    const second = agents([WORK, ABORT], ["Conclusion: done\nWhy: ok\nBlockers: none"], prompts);
    await main(
      [
        ...BASE,
        "--cwd",
        repo,
        "--max-steps",
        "2",
        "--continue-from",
        transcriptPath,
        "--transcript",
        transcriptPath,
      ],
      second,
    );
    expect(prompts.find((entry) => entry.name === "claude").prompt).toContain(
      "Conclusion: one or two sentences.",
    );
  });
});
