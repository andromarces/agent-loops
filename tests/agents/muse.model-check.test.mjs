import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";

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

import { runMuse } from "../../src/agents/muse.mjs";
import { defaultAgents } from "../../src/agents/index.mjs";
import { exec } from "../../src/lib/exec.mjs";
import { runLoop } from "../../src/runtime.mjs";
import { executeRoleCommand, parseRoleArgs } from "../../src/role/index.mjs";
import { scripted } from "../agent-doubles.mjs";
import {
  ACCEPT,
  REPORT,
  cleanup,
  dispatchArgv,
  newCleanRunRepo,
  readRepoState,
  recordingAdapter,
  stdinPrompt,
  withRepo,
} from "../role/helpers.mjs";

vi.mock("../../src/lib/exec.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  exec: vi.fn(),
}));
vi.mock("../../src/lib/log.mjs", () => ({
  logDebug: vi.fn(),
  logInfo: vi.fn(),
  logInfoFull: vi.fn(),
  logWarn: vi.fn(),
  logWarnFull: vi.fn(),
  logError: vi.fn(),
  setVerbose: vi.fn(),
  setLogsToStderr: vi.fn(),
}));

const SESSION = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const MODEL = "muse-ember-1.1";
const FALLBACK = "muse-spark-1.3";
const LISTED = ["muse-wonder-1.0", MODEL, FALLBACK];
const DIRS = [];
let queue = [];

const ROLE_INIT = [
  "--task",
  "Fix the flaky test.",
  "--mode",
  "work-first",
  "--parent-session",
  "parent-sess-1",
  "--report-format",
  "json",
];

beforeEach(() => {
  queue = [];
  vi.mocked(exec).mockReset();
  vi.mocked(exec).mockImplementation(async (command, args) => {
    expect(command, "every Muse call starts muse").toBe("muse");
    const next = queue.shift();
    if (next === undefined) {
      throw new Error(`unexpected Muse exec: ${args.join(" ")}`);
    }
    if (next instanceof Error) {
      throw next;
    }
    return next;
  });
});

afterEach(async () => {
  gitDouble.answer = null;
  vi.unstubAllEnvs();
  await cleanup();
  for (const dir of DIRS.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

const pushExec = (...entries) => {
  queue.push(...entries);
};

const listReply = (models = LISTED) => ({
  stdout: `${models.join("\n")}\n`,
  stderr: "",
});

function event(payloadType, payload, stream = { kind: "session", id: SESSION }) {
  return JSON.stringify({ stream, payload_type: payloadType, payload });
}

function usagePayload(models = [{ model: MODEL, input_tokens: 10, output_tokens: 2, calls: 1 }]) {
  return { kind: "run_usage", models, calls: 1 };
}

function completedOutput({ text = REPORT, models, sessionId = SESSION } = {}) {
  return [
    event("run.usage", usagePayload(models), { kind: "exec.usage", id: sessionId }),
    event(
      "run.terminal.completed",
      { kind: "run_terminal", terminal: "completed", text, reason: null },
      { kind: "session", id: sessionId },
    ),
  ].join("\n");
}

const turnReply = (text = REPORT, models) => ({
  stdout: completedOutput({ text, models }),
  stderr: "",
});

function execError(fields) {
  return Object.assign(new Error(fields.message ?? "muse failed"), {
    name: "ExecError",
    exitCode: 1,
    stdout: "",
    stderr: "",
    timedOut: false,
    isCanceled: false,
    isTerminated: false,
    ...fields,
  });
}

const timeoutError = () =>
  execError({ message: "muse timed out after 1 seconds.", timedOut: true, exitCode: 1 });

const isListCall = ([, args]) =>
  args.length === 2 && args[0] === "exec" && args[1] === "--list-models";
const isTurnCall = ([, args]) => args.includes("--prompt-file");
const listCalls = () => vi.mocked(exec).mock.calls.filter(isListCall);
const turnCalls = () => vi.mocked(exec).mock.calls.filter(isTurnCall);

async function promptEnv() {
  const dir = await mkdtemp(join(tmpdir(), "muse-model-check-"));
  DIRS.push(dir);
  return { TMPDIR: dir, TEMP: dir, TMP: dir };
}

// Usefulness: verifies no model list check runs when no model is requested.
test("no requested Muse model runs no model list check", async () => {
  pushExec(turnReply());
  const state = { kind: "muse", sessionId: null, model: null, effort: null };
  await runMuse(state, "p", { cwd: "/dir", env: await promptEnv(), role: "worker" });

  expect(listCalls()).toHaveLength(0);
  expect(turnCalls()).toHaveLength(1);
});

// Usefulness: verifies the first worker turn checks the requested model once before any model turn.
test("the first worker turn checks the requested Muse model before the model turn", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const agents = { muse: defaultAgents.muse, fake2: recordingAdapter([]) };
  pushExec(listReply(), turnReply(REPORT));
  const result = await executeRoleCommand(
    withRepo(
      dispatchArgv([
        ...ROLE_INIT,
        "--worker",
        "muse",
        "--worker-model",
        MODEL,
        "--reviewer",
        "fake2",
      ]),
      repo,
    ),
    { agents, stdin: stdinPrompt },
  );

  expect(result.exitCode).toBe(0);
  expect(listCalls()).toHaveLength(1);
  expect(turnCalls()).toHaveLength(1);
  const calls = vi.mocked(exec).mock.calls;
  expect(calls.findIndex(isListCall)).toBeLessThan(calls.findIndex(isTurnCall));
  expect(listCalls()[0][1]).toEqual(["exec", "--list-models"]);
  expect(turnCalls()[0][1]).toContain("--model");
  expect(turnCalls()[0][1]).toContain(MODEL);
});

// Usefulness: verifies the first reviewer turn checks its model and runs with --disable-write.
test("the first reviewer turn checks its Muse model and runs read-only", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const agents = { fake1: recordingAdapter([]), muse: defaultAgents.muse };
  const init = await executeRoleCommand(
    withRepo(
      dispatchArgv([
        ...ROLE_INIT,
        "--worker",
        "fake1",
        "--reviewer",
        "muse",
        "--reviewer-model",
        MODEL,
      ]),
      repo,
    ),
    { agents, stdin: stdinPrompt },
  );
  expect(init.exitCode).toBe(0);
  pushExec(listReply(), turnReply(ACCEPT));
  const result = await executeRoleCommand(withRepo(dispatchArgv([], "reviewer"), repo), {
    agents,
    stdin: stdinPrompt,
  });

  expect(result.exitCode).toBe(0);
  expect(listCalls()).toHaveLength(1);
  expect(turnCalls()).toHaveLength(1);
  expect(turnCalls()[0][1]).toContain("--disable-write");
  expect(turnCalls()[0][1]).toContain(":unrestricted");
  const calls = vi.mocked(exec).mock.calls;
  expect(calls.findIndex(isListCall)).toBeLessThan(calls.findIndex(isTurnCall));
});

// Usefulness: verifies each role checks the same model separately, so a worker check does not cover the reviewer.
test("each Muse role checks the same model for itself", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const agents = { muse: defaultAgents.muse };
  pushExec(listReply(), turnReply(REPORT), listReply(), turnReply(ACCEPT));
  const init = await executeRoleCommand(
    withRepo(
      dispatchArgv([
        ...ROLE_INIT,
        "--worker",
        "muse",
        "--worker-model",
        MODEL,
        "--reviewer",
        "muse",
        "--reviewer-model",
        MODEL,
      ]),
      repo,
    ),
    { agents, stdin: stdinPrompt },
  );
  expect(init.exitCode).toBe(0);
  const review = await executeRoleCommand(withRepo(dispatchArgv([], "reviewer"), repo), {
    agents,
    stdin: stdinPrompt,
  });

  expect(review.exitCode).toBe(0);
  expect(listCalls()).toHaveLength(2);
  expect(turnCalls()).toHaveLength(2);
});

// Usefulness: verifies the headless run checks the requested Muse model before its first worker turn.
test("the headless run checks the requested Muse model before its first turn", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  pushExec(listReply(), turnReply(REPORT));
  const roles = {
    orchestrator: { kind: "orch", sessionId: null },
    worker: { kind: "muse", model: MODEL, effort: null, sessionId: null },
    reviewer: { kind: "rev", sessionId: null },
  };
  const result = await runLoop({
    task: "Do the work",
    cwd: repo,
    maxSteps: 5,
    roles,
    agents: {
      orch: scripted([
        JSON.stringify({ action: "run_worker", prompt: "work" }),
        JSON.stringify({
          action: "finish",
          summary: { changed: "a", verified: "b", deferred: "c", notDone: "d", open: "e" },
        }),
      ]),
      muse: defaultAgents.muse,
      rev: scripted([]),
    },
  });

  expect(result.exitCode).toBe(0);
  expect(listCalls()).toHaveLength(1);
  expect(turnCalls()).toHaveLength(1);
  const calls = vi.mocked(exec).mock.calls;
  expect(calls.findIndex(isListCall)).toBeLessThan(calls.findIndex(isTurnCall));
});

// Usefulness: verifies a role set-model change checks the new model before its next turn, and the
// refused model starts no model turn.
test("a role set-model change checks the new Muse model before the next turn", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const agents = { muse: defaultAgents.muse, fake2: recordingAdapter([]) };
  pushExec(listReply());
  const init = await executeRoleCommand(
    withRepo(
      dispatchArgv([
        ...ROLE_INIT,
        "--worker",
        "muse",
        "--worker-model",
        "not-listed",
        "--reviewer",
        "fake2",
      ]),
      repo,
    ),
    { agents, stdin: stdinPrompt },
  );
  expect(init.exitCode).toBe(1);
  expect(init.payload.refusedModel).toBe("not-listed");
  expect(listCalls()).toHaveLength(1);
  expect(turnCalls()).toHaveLength(0);

  const changed = await executeRoleCommand(
    parseRoleArgs([
      "set-model",
      "--cwd",
      repo,
      "--parent-session",
      "parent-sess-1",
      "--worker-model",
      MODEL,
    ]),
    { agents },
  );
  expect(changed.exitCode).toBe(0);
  expect(listCalls()).toHaveLength(1);
  expect(turnCalls()).toHaveLength(0);

  pushExec(listReply(), turnReply(REPORT));
  const next = await executeRoleCommand(withRepo(dispatchArgv([], "worker"), repo), {
    agents,
    stdin: stdinPrompt,
  });
  expect(next.exitCode).toBe(0);
  expect(listCalls()).toHaveLength(2);
  expect(turnCalls()).toHaveLength(1);
  expect(turnCalls()[0][1]).toContain(MODEL);
});

// Usefulness: verifies the batch fallback worker model is checked before its first turn, after
// the primary model passed.
test("a batch fallback Muse worker model is checked before its first turn", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  pushExec(listReply(), timeoutError(), timeoutError(), listReply(), turnReply(REPORT));
  const worker = { kind: "muse", model: MODEL, effort: null, sessionId: null };
  const result = await runLoop({
    task: "Do the work",
    cwd: repo,
    maxSteps: 10,
    timeout: 1,
    fallbackWorkerModel: FALLBACK,
    roles: {
      orchestrator: { kind: "orch", sessionId: null },
      worker,
      reviewer: { kind: "rev", sessionId: null },
    },
    agents: {
      orch: scripted([
        JSON.stringify({ action: "run_worker", prompt: "one" }),
        JSON.stringify({ action: "run_worker", prompt: "two" }),
        JSON.stringify({ action: "run_worker", prompt: "three" }),
        JSON.stringify({
          action: "finish",
          summary: { changed: "a", verified: "b", deferred: "c", notDone: "d", open: "e" },
        }),
      ]),
      muse: defaultAgents.muse,
      rev: scripted([]),
    },
  });

  expect(result.exitCode).toBe(0);
  expect(worker.model).toBe(FALLBACK);
  expect(listCalls()).toHaveLength(2);
  expect(turnCalls()).toHaveLength(3);
});

// Usefulness: verifies a later turn in the same role does not check the same model again.
test("a later turn in one role does not check the same Muse model again", async () => {
  const env = await promptEnv();
  const state = { kind: "muse", sessionId: null, model: MODEL, effort: null };
  pushExec(listReply(), turnReply(REPORT), turnReply(REPORT));
  await runMuse(state, "first", { cwd: "/dir", env, role: "worker" });
  await runMuse(state, "second", { cwd: "/dir", env, role: "worker" });

  expect(listCalls()).toHaveLength(1);
  expect(turnCalls()).toHaveLength(2);
});

// Usefulness: verifies a resumed role process uses the persisted confirmation and does not check
// the model again.
test("a resumed role process does not check the same Muse model again", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const agents = { muse: defaultAgents.muse, fake2: recordingAdapter([]) };
  pushExec(listReply(), turnReply(REPORT), turnReply(REPORT));
  const init = await executeRoleCommand(
    withRepo(
      dispatchArgv([
        ...ROLE_INIT,
        "--worker",
        "muse",
        "--worker-model",
        MODEL,
        "--reviewer",
        "fake2",
      ]),
      repo,
    ),
    { agents, stdin: stdinPrompt },
  );
  expect(init.exitCode).toBe(0);
  const state = await readRepoState(repo);
  expect(state.roles.worker.museListedModels).toContain(MODEL);

  const resumed = await executeRoleCommand(withRepo(dispatchArgv([], "worker"), repo), {
    agents,
    stdin: stdinPrompt,
  });
  expect(resumed.exitCode).toBe(0);
  expect(listCalls()).toHaveLength(1);
  expect(turnCalls()).toHaveLength(2);
});

// Usefulness: verifies a model missing from the exact list is refused before any model turn and
// names the listed models.
test("a refused Muse model starts no model turn and names the listed models", async () => {
  const env = await promptEnv();
  pushExec(listReply(LISTED));
  const state = { kind: "muse", sessionId: null, model: "muse-ember-1", effort: null };
  const error = await runMuse(state, "p", { cwd: "/dir", env, role: "worker" }).catch((err) => err);

  expect(error.refusedModel).toBe("muse-ember-1");
  expect(error.message).toContain("muse-wonder-1.0");
  expect(error.message).toContain(MODEL);
  expect(error.message).toContain(FALLBACK);
  expect(listCalls()).toHaveLength(1);
  expect(turnCalls()).toHaveLength(0);
  expect(state.sessionId).toBeNull();
});

// Usefulness: verifies an unreadable Muse model list refuses before any model turn with a bounded,
// redacted Muse reason and no refusedModel mark.
test("an unreadable Muse model list refuses with a bounded redacted reason and no refusedModel", async () => {
  const env = await promptEnv();
  vi.stubEnv("MUSE_LIST_TOKEN", "supersecrettoken123");
  pushExec(
    execError({
      message: "muse exited with code 1.",
      stderr: `missing meta credentials: ${"supersecrettoken123"} ${"z".repeat(700)}`,
    }),
  );
  const state = { kind: "muse", sessionId: null, model: MODEL, effort: null };
  const error = await runMuse(state, "p", { cwd: "/dir", env, role: "worker" }).catch((err) => err);

  expect(error.message).toContain("missing meta credentials");
  expect(error.message).not.toContain("supersecrettoken123");
  expect(error.message).toContain("...");
  expect(error.message.length).toBeLessThan(600);
  expect(error.refusedModel).toBeUndefined();
  expect(listCalls()).toHaveLength(1);
  expect(turnCalls()).toHaveLength(0);
  expect(state.sessionId).toBeNull();
});
