import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";

vi.mock("../src/lib/command-line.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  refuseHeldSessions: () => Promise.resolve(),
}));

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
import { isolateCliHomes, restoreCliHomes } from "./env-helpers.mjs";
import { removePath } from "./fs-helpers.mjs";
import { createWithContinueRepo } from "./git-helpers.mjs";

let savedHomes = null;
let homeDir = null;

beforeEach(async () => {
  homeDir = await mkdtemp(join(tmpdir(), "cli-context-limit-home-"));
  ({ saved: savedHomes } = await isolateCliHomes(homeDir));
});

afterEach(async () => {
  gitDouble.answer = null;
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
  "opencode",
  "--task",
  "context limit task",
  "--max-steps",
  "4",
];

const WORK = JSON.stringify({ action: "run_worker", prompt: "w" });
const REVIEW = JSON.stringify({ action: "run_reviewer", prompt: "r" });
const ABORT = JSON.stringify({ action: "abort", reason: "done" });
const REPLY =
  '\u0060\u0060\u0060agent-loop-report\n{"conclusion":"done","why":"ok","blockers":"none"}\n\u0060\u0060\u0060';

/** Adapters that record the options of every call. The orchestrator replies from `orchestrator`. */
function agents(calls, orchestrator = [WORK, REVIEW, WORK, REVIEW, ABORT]) {
  const replies = [...orchestrator];
  const adapter = (name, reply) => ({
    async run(state, prompt, options) {
      calls.push({ name, options, resumed: state.sessionId !== null, model: state.model });
      state.sessionId ??= `${name}-session`;
      return reply();
    },
  });
  return {
    codex: adapter("codex", () => replies.shift() ?? ABORT),
    claude: adapter("claude", () => REPLY),
    opencode: adapter("opencode", () => REPLY),
    copilot: adapter("copilot", () => REPLY),
    agy: adapter("agy", () => REPLY),
  };
}

const limits = (calls) => calls.map((call) => call.options.contextLimit);

const transcriptOf = async (path) => JSON.parse(await readFile(path, "utf8"));

const writeTranscript = (path, transcript) => writeFile(path, JSON.stringify(transcript));

/** Every role had a first and a resumed turn, and each turn carries `expected`. */
function expectEveryTurn(calls, expected) {
  for (const name of ["codex", "claude", "opencode"]) {
    const own = calls.filter((call) => call.name === name);
    expect(own.some((call) => !call.resumed)).toBe(true);
    expect(own.some((call) => call.resumed)).toBe(true);
  }
  expect(limits(calls)).toEqual(calls.map(() => expected));
}

// Usefulness: verifies the default limit reaches each role on a first and a resumed turn, and the
// transcript records the value with the fact that no flag named it (issue #2717).
test("a run with no flag passes the default limit to every role and turn", async () => {
  await withContinueRepo(async (repo, transcriptPath) => {
    const calls = [];
    await main([...BASE, "--cwd", repo, "--transcript", transcriptPath], agents(calls));

    expectEveryTurn(calls, { tokens: 200_000, named: false });
    expect((await transcriptOf(transcriptPath)).options.contextLimit).toEqual({
      tokens: 200_000,
      named: false,
    });
  });
});

// Usefulness: verifies a named value reaches each role on each turn as a named value.
test("a run with a named value passes it to every role and turn", async () => {
  await withContinueRepo(async (repo) => {
    const calls = [];
    await main([...BASE, "--cwd", repo, "--context-limit-tokens", "100000"], agents(calls));

    expectEveryTurn(calls, { tokens: 100_000, named: true });
  });
});

// Usefulness: verifies `off` passes no setting to any adapter on any turn.
test("a run with off passes no setting", async () => {
  await withContinueRepo(async (repo, transcriptPath) => {
    const calls = [];
    await main(
      [...BASE, "--cwd", repo, "--transcript", transcriptPath, "--context-limit-tokens=off"],
      agents(calls),
    );

    expectEveryTurn(calls, undefined);
    expect((await transcriptOf(transcriptPath)).options.contextLimit).toEqual({
      tokens: "off",
      named: true,
    });
  });
});

// Usefulness: verifies every refused value stops the command before any child turn and before any
// transcript, so no run starts with a limit that no CLI accepts.
test("a refused value starts no child and writes no transcript", async () => {
  await withContinueRepo(async (repo, transcriptPath, errorSpy) => {
    const values = ["99999", "0", "=-1", "150000.5", "2e5", "=", "on", "0x30d40", "  200000"];
    for (const value of values) {
      errorSpy.mockClear();
      const calls = [];
      const flag = value.startsWith("=")
        ? [`--context-limit-tokens${value}`]
        : ["--context-limit-tokens", value];
      await main([...BASE, "--cwd", repo, "--transcript", transcriptPath, ...flag], agents(calls));

      expect(process.exitCode, value).toBe(1);
      expect(errorSpy.mock.calls.join("\n"), value).toContain("--context-limit-tokens");
      expect(calls, value).toEqual([]);
      await expect(readFile(transcriptPath, "utf8")).rejects.toThrow();
    }
  });
});

// Usefulness: verifies --continue-from keeps the stored value and its source, a named flag replaces
// it, and a transcript that main wrote, with no field, reads as the default that no flag named.
test("--continue-from keeps, replaces, or defaults the stored limit", async () => {
  await withContinueRepo(async (repo) => {
    const storedPath = join(repo, "stored.json");
    await main(
      [...BASE, "--cwd", repo, "--transcript", storedPath, "--context-limit-tokens", "150000"],
      agents([], [ABORT]),
    );

    const run = async (path, ...flags) => {
      const calls = [];
      const out = join(repo, "continued.json");
      await main(
        [...BASE, "--cwd", repo, "--continue-from", path, "--transcript", out, ...flags],
        agents(calls, [WORK, ABORT]),
      );
      return { calls, stored: (await transcriptOf(out)).options.contextLimit };
    };

    const kept = await run(storedPath);
    expect(limits(kept.calls)).toEqual(kept.calls.map(() => ({ tokens: 150_000, named: true })));
    expect(kept.calls.length).toBeGreaterThan(0);
    expect(kept.stored).toEqual({ tokens: 150_000, named: true });

    const replaced = await run(storedPath, "--context-limit-tokens", "300000");
    expect(replaced.stored).toEqual({ tokens: 300_000, named: true });
    expect(replaced.calls[0].options.contextLimit).toEqual({ tokens: 300_000, named: true });

    const fromMain = await transcriptOf(storedPath);
    delete fromMain.options.contextLimit;
    const mainPath = join(repo, "main.json");
    await writeTranscript(mainPath, fromMain);
    const defaulted = await run(mainPath);
    expect(defaulted.stored).toEqual({ tokens: 200_000, named: false });
    expect(defaulted.calls[0].options.contextLimit).toEqual({ tokens: 200_000, named: false });
  });
});

// Usefulness: verifies a damaged stored value is refused before any turn instead of running with a
// guessed limit.
test("--continue-from refuses a damaged stored limit before any turn", async () => {
  await withContinueRepo(async (repo, transcriptPath, errorSpy) => {
    await main([...BASE, "--cwd", repo, "--transcript", transcriptPath], agents([], [ABORT]));
    const damaged = await transcriptOf(transcriptPath);
    damaged.options.contextLimit = { tokens: 5, named: false };
    await writeTranscript(transcriptPath, damaged);

    const calls = [];
    await main([...BASE, "--cwd", repo, "--continue-from", transcriptPath], agents(calls));

    expect(process.exitCode).toBe(1);
    expect(errorSpy.mock.calls.join("\n")).toContain("contextLimit");
    expect(calls).toEqual([]);
  });
});

// Usefulness: verifies the worker turn on the fallback model, which two timed-out turns select,
// carries the limit of the run.
test("a fallback worker model turn keeps the limit", async () => {
  await withContinueRepo(async (repo) => {
    const calls = [];
    const doubles = agents(calls, [WORK, WORK, WORK, ABORT]);
    doubles.claude = {
      async run(state, prompt, options) {
        calls.push({ name: "claude", options, model: state.model });
        state.sessionId ??= "claude-session";
        if (state.model === "primary") {
          throw Object.assign(new Error("turn timed out"), { timedOut: true });
        }
        return REPLY;
      },
    };
    await main(
      [
        ...BASE,
        "--cwd",
        repo,
        "--worker-model",
        "primary",
        "--fallback-worker-model",
        "backup",
        "--context-limit-tokens",
        "120000",
      ],
      doubles,
    );

    const fallback = calls.filter((call) => call.model === "backup");
    expect(fallback.length).toBeGreaterThan(0);
    expect(limits(fallback)).toEqual(fallback.map(() => ({ tokens: 120_000, named: true })));
  });
});

// Usefulness: verifies the run warns one time, at its start, and names each role whose CLI takes no
// limit, and an off run does not warn.
test("a run warns once for the roles on copilot and agy", async () => {
  await withContinueRepo(async (repo, transcriptPath) => {
    const argv = BASE.map((value) =>
      value === "claude" ? "copilot" : value === "opencode" ? "agy" : value,
    );
    const warnings = async (...flags) => {
      await main([...argv, "--cwd", repo, "--transcript", transcriptPath, ...flags], agents([]));
      const stored = await transcriptOf(transcriptPath);
      return stored.warnings.filter((line) => line.includes("context limit"));
    };

    const warned = await warnings();
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain("worker (copilot)");
    expect(warned[0]).toContain("reviewer (agy)");
    expect(warned[0]).not.toContain("orchestrator");

    expect(await warnings("--context-limit-tokens", "off")).toEqual([]);
  });
});
