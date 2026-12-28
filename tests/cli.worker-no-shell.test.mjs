import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";

// Counts the sleep-helper starts, so a refusal can prove it started none.
const sleepHelpers = vi.hoisted(() => ({ calls: 0 }));
// A held-session refusal, switched on only by its own case.
const heldSessions = vi.hoisted(() => ({
  refuse: false,
  id: "99999999-1111-4222-8333-444444444444",
}));
vi.mock("../src/lib/command-line.mjs", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    refuseHeldSessions: (roles, deps = {}) =>
      heldSessions.refuse
        ? real.refuseHeldSessions(roles, {
            ...deps,
            readProcessCommands: async () => [
              { pid: 4242, command: `claude -p --resume ${heldSessions.id}` },
            ],
          })
        : Promise.resolve(),
  };
});
vi.mock("../src/lib/sleep-assertion.mjs", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    holdSleepAssertion: () => {
      sleepHelpers.calls += 1;
      return null;
    },
  };
});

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
import { captureStartupBaseline } from "../src/lib/startup-file-guard.mjs";
import { isolateCliHomes, restoreCliHomes } from "./env-helpers.mjs";
import { removePath } from "./fs-helpers.mjs";
import { createWithContinueRepo } from "./git-helpers.mjs";

let savedHomes = null;
let homeDir = null;

beforeEach(async () => {
  homeDir = await mkdtemp(join(tmpdir(), "cli-no-shell-home-"));
  ({ saved: savedHomes } = await isolateCliHomes(homeDir));
});

afterEach(async () => {
  gitDouble.answer = null;
  heldSessions.refuse = false;
  restoreCliHomes(savedHomes);
  savedHomes = null;
  if (homeDir) {
    await removePath(homeDir);
    homeDir = null;
  }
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
      calls.push({ name, prompt, options });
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

const PROBE_PROMPT = "Reply with the single word OK.";

/**
 * A transcript whose three roles recorded a resolved model, so a continuation probes each role
 * before its first turn.
 */
function probeTranscript(repo, options) {
  return JSON.stringify({
    task: "shell policy task",
    cwd: repo,
    options: {
      maxSteps: 2,
      reportFormat: "json",
      timeout: 3600,
      requireAccept: false,
      pr: null,
      requireCi: null,
      ...options,
    },
    roles: {
      orchestrator: {
        kind: "codex",
        model: null,
        effort: null,
        sessionId: "o-1",
        resolvedModel: "gpt-x",
      },
      worker: {
        kind: "claude",
        model: null,
        effort: null,
        sessionId: "w-1",
        resolvedModel: "claude-x",
      },
      reviewer: {
        kind: "agy",
        model: null,
        effort: null,
        sessionId: "r-1",
        resolvedModel: "gemini-x",
      },
    },
    events: [],
    exitCode: 1,
    error: null,
    warnings: [],
  });
}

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
test("a headless --worker-no-shell refuses codex, agy, and muse with no state or child", async () => {
  await withContinueRepo(async (repo, transcriptPath, errorSpy) => {
    for (const cli of ["codex", "agy", "muse"]) {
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

// Usefulness: verifies the model probe of a continued worker runs as a worker turn under the stored
// shell policy, so a --continue-from run cannot start an unguarded worker process for that probe
// (ADR 0247).
test("a continued worker model probe carries the stored shell denial", async () => {
  await withContinueRepo(async (repo) => {
    const path = join(repo, "probe.json");
    const transcript = JSON.parse(probeTranscript(repo, { workerNoShell: true }));
    transcript.startupFileGuard = await captureStartupBaseline({ cwd: repo, root: repo });
    await writeFile(path, JSON.stringify(transcript));
    const calls = [];
    await main(
      [...BASE, "--cwd", repo, "--max-steps", "2", "--continue-from", path],
      agents([ABORT, ABORT], [JSON_REPLY], calls),
    );
    const probes = calls.filter((call) => call.prompt === PROBE_PROMPT);
    const workerProbe = probes.find((call) => call.name === "claude");
    expect(workerProbe).toBeDefined();
    expect(workerProbe.options.noShell).toBe(true);
    const reviewerProbe = probes.find((call) => call.name === "agy");
    expect(reviewerProbe.options.noShell).toBeFalsy();
  });
});

// Usefulness: verifies a refused stored-policy change starts no sleep helper, no child, and no
// transcript, and that the accepted path does start the helper, so the refusal precedes every
// process and state write (ADR 0247).
test("a refused --continue-from policy change starts no sleep helper or state", async () => {
  await withContinueRepo(async (repo, transcriptPath) => {
    const openPath = join(repo, "helper-open.json");
    const first = [];
    await main(
      [...BASE, "--cwd", repo, "--max-steps", "2", "--transcript", openPath],
      agents([WORK, ABORT], [JSON_REPLY], first),
    );
    sleepHelpers.calls = 0;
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
        "--transcript",
        transcriptPath,
        "--worker-no-shell",
      ],
      agents([WORK, ABORT], [JSON_REPLY], changed),
      { holdSleep: true },
    );
    expect(process.exitCode).toBe(1);
    expect(sleepHelpers.calls).toBe(0);
    expect(changed).toEqual([]);
    await expect(readFile(transcriptPath, "utf8")).rejects.toThrow();

    const kept = [];
    await main(
      [...BASE, "--cwd", repo, "--max-steps", "2", "--continue-from", openPath],
      agents([WORK, ABORT], [JSON_REPLY], kept),
      { holdSleep: true },
    );
    expect(sleepHelpers.calls).toBe(1);
  });
});

// Usefulness: verifies a held-session refusal on --continue-from starts no sleep helper, child, or
// transcript, so every continuation refusal precedes the first process (ADR 0247).
test("a held-session refusal on --continue-from starts no sleep helper or state", async () => {
  await withContinueRepo(async (repo, transcriptPath, errorSpy) => {
    const path = join(repo, "held.json");
    const transcript = JSON.parse(probeTranscript(repo, {}));
    transcript.roles.worker.sessionId = heldSessions.id;
    await writeFile(path, JSON.stringify(transcript));
    heldSessions.refuse = true;
    sleepHelpers.calls = 0;
    const calls = [];
    await main(
      [
        ...BASE,
        "--cwd",
        repo,
        "--max-steps",
        "2",
        "--continue-from",
        path,
        "--transcript",
        transcriptPath,
      ],
      agents([ABORT, ABORT], [JSON_REPLY], calls),
      { holdSleep: true },
    );
    expect(process.exitCode).toBe(1);
    expect(errorText(errorSpy)).toContain("is held by process 4242");
    expect(sleepHelpers.calls).toBe(0);
    expect(calls).toEqual([]);
    await expect(readFile(transcriptPath, "utf8")).rejects.toThrow();
  });
});
