import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vite-plus/test";

// Answers `git` from memory, so the in-process runs start no git process.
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
import { createWithContinueRepo } from "./git-helpers.mjs";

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
  "shell policy task",
];

const WORK = JSON.stringify({ action: "run_worker", prompt: "w" });
const ABORT = JSON.stringify({ action: "abort", reason: "done" });
const JSON_REPLY =
  '\u0060\u0060\u0060agent-loop-report\n{"conclusion":"done","why":"ok","blockers":"none"}\n\u0060\u0060\u0060';

/**
 * Adapters that record the options of every call and reply from their queue. A spent queue keeps
 * answering with a report, so a case needs no exact reply count.
 */
function agents(orchReplies, workerReplies, calls) {
  const adapter = (name, replies) => ({
    async run(state, prompt, options) {
      calls.push({ name, options });
      state.sessionId ??= `${name}-session`;
      return replies.shift() ?? JSON_REPLY;
    },
  });
  return {
    codex: adapter("codex", orchReplies),
    claude: adapter("claude", workerReplies),
    agy: adapter("agy", []),
  };
}

const workerCalls = (calls) => calls.filter((call) => call.name === "claude");

const errorText = (spy) => spy.mock.calls.map((call) => call.join(" ")).join("\n");

const transcriptOf = async (path) => JSON.parse(await readFile(path, "utf8"));

// Usefulness: verifies the headless command accepts the flag and every worker turn of the run
// carries the CLI-enforced denial, so a headless run holds the same policy as `role dispatch`
// (ADR 0247).
test("a headless run with --worker-no-shell denies the shell on every worker turn", async () => {
  await withContinueRepo(async (repo, transcriptPath) => {
    const calls = [];
    await main(
      [
        ...BASE,
        "--cwd",
        repo,
        "--max-steps",
        "3",
        "--transcript",
        transcriptPath,
        "--worker-no-shell",
      ],
      agents([WORK, WORK, ABORT], [JSON_REPLY, JSON_REPLY], calls),
    );
    expect(process.exitCode).toBe(1);
    const workers = workerCalls(calls);
    expect(workers).toHaveLength(2);
    for (const call of workers) expect(call.options.noShell).toBe(true);
    expect((await transcriptOf(transcriptPath)).options.workerNoShell).toBe(true);
  });
});

// Usefulness: verifies a run without the flag passes no denial, so the policy is the flag's and not
// a default.
test("a headless run without --worker-no-shell passes no denial", async () => {
  await withContinueRepo(async (repo, transcriptPath) => {
    const calls = [];
    await main(
      [...BASE, "--cwd", repo, "--max-steps", "2", "--transcript", transcriptPath],
      agents([WORK, ABORT], [JSON_REPLY], calls),
    );
    expect(process.exitCode).toBe(1);
    expect(workerCalls(calls)[0].options.noShell).toBeFalsy();
    expect((await transcriptOf(transcriptPath)).options.workerNoShell).toBeUndefined();
  });
});

// Usefulness: verifies the headless command refuses a worker CLI whose shell denial the runtime
// cannot prove, before it writes a transcript or runs a child (ADR 0243 decision 3, ADR 0247).
test("a headless --worker-no-shell refuses codex, agy, and opencode with no state or child", async () => {
  await withContinueRepo(async (repo, transcriptPath, errorSpy) => {
    for (const cli of ["codex", "agy", "opencode"]) {
      const calls = [];
      await main(
        [
          ...BASE.map((value) => (value === "claude" ? cli : value)),
          "--cwd",
          repo,
          "--transcript",
          transcriptPath,
          "--worker-no-shell",
        ],
        agents([], [], calls),
      );
      expect(process.exitCode).toBe(1);
      expect(errorText(errorSpy)).toContain(
        `--worker-no-shell is not supported for --worker ${cli}`,
      );
      expect(calls).toEqual([]);
      await expect(readFile(transcriptPath, "utf8")).rejects.toThrow();
    }
  });
});

// Usefulness: verifies a continuation keeps the stored worker shell policy, and refuses an explicit
// flag on a run that stored none, so a changed value is refused like the other stored settings
// (ADR 0247).
test("--continue-from keeps the stored worker shell policy and refuses a changed value", async () => {
  await withContinueRepo(async (repo) => {
    const openPath = join(repo, "open.json");
    const deniedPath = join(repo, "denied.json");

    const openRun = [];
    await main(
      [...BASE, "--cwd", repo, "--max-steps", "2", "--transcript", openPath],
      agents([WORK, ABORT], [JSON_REPLY], openRun),
    );
    expect(process.exitCode).toBe(1);
    expect((await transcriptOf(openPath)).options.workerNoShell).toBeUndefined();

    const changed = [];
    await main(
      [
        ...BASE,
        "--cwd",
        repo,
        "--max-steps",
        "2",
        "--continue-from",
        openPath,
        "--worker-no-shell",
      ],
      agents([WORK, ABORT], [JSON_REPLY], changed),
    );
    expect(process.exitCode).toBe(1);
    expect(workerCalls(changed)).toEqual([]);

    const deniedRun = [];
    await main(
      [...BASE, "--cwd", repo, "--max-steps", "2", "--transcript", deniedPath, "--worker-no-shell"],
      agents([WORK, ABORT], [JSON_REPLY], deniedRun),
    );
    expect(process.exitCode).toBe(1);
    expect((await transcriptOf(deniedPath)).options.workerNoShell).toBe(true);

    const kept = [];
    await main(
      [...BASE, "--cwd", repo, "--max-steps", "2", "--continue-from", deniedPath],
      agents([WORK, ABORT], [JSON_REPLY], kept),
    );
    expect(process.exitCode).toBe(1);
    expect(workerCalls(kept)[0].options.noShell).toBe(true);
  });
});
