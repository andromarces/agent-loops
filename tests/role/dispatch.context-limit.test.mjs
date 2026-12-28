import { readFile, stat } from "node:fs/promises";
import { afterEach, expect, vi } from "vite-plus/test";

// Answers `git` from memory, so each snapshot read runs no Git process.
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

// The turn directory removal is answered in this process, so no removal child starts per turn.
vi.mock("../../src/lib/exec.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  const { turnTmpdirRemovalDouble } = await import("../turn-tmpdir-removal-helpers.mjs");
  return { ...actual, execBounded: turnTmpdirRemovalDouble(actual.execBounded) };
});

import { statePaths } from "../../src/lib/runstate.mjs";
import { executeRoleCommand, parseRoleArgs } from "../../src/role/index.mjs";
import { createBarrierTest } from "../barrier-helpers.mjs";
import {
  cleanup,
  dispatchArgv,
  INIT_OVERRIDES,
  newCleanRunRepo,
  readRepoState,
  recordingAdapter,
  stdinPrompt,
  withRepo,
} from "./helpers.mjs";
import { CLEAN_REPO_HEAD } from "../git-helpers.mjs";

const test = createBarrierTest();

afterEach(async () => {
  gitDouble.answer = null;
  await cleanup();
});

const PRIOR_REPORT =
  "```agent-loop-report\n" +
  JSON.stringify({
    conclusion: "prior done",
    why: "ok",
    blockers: "none",
    deferred: "later work",
  }) +
  "\n```";

const limitError = () => {
  throw Object.assign(new Error("context limit"), { errorKind: "context-limit" });
};

/** Identifies a state file write by inode, modification time, and size. */
async function fileIdentity(file) {
  const info = await stat(file, { bigint: true });
  return { ino: info.ino, mtimeNs: info.mtimeNs, size: info.size };
}

// Usefulness: verifies --session-prompt-bytes requires a positive integer at the trust boundary.
test.each(["0", "-1", "1.5", "abc"])("--session-prompt-bytes refuses %s", (value) => {
  expect(() => parseRoleArgs(["dispatch", `--session-prompt-bytes=${value}`])).toThrow(
    "--session-prompt-bytes must be a positive integer.",
  );
});

// Usefulness: verifies the flag accepts the inline form and a positive integer.
test("--session-prompt-bytes parses a positive integer", () => {
  expect(parseRoleArgs(["dispatch", "--session-prompt-bytes=12"]).sessionPromptBytes).toBe(12);
});

// Usefulness: verifies the bound persists in state and starts a fresh session with task and checkpoint.
test("the configured bound starts a fresh role session and persists through state", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const worker = recordingAdapter([PRIOR_REPORT]);
  const agents = { fake1: worker, fake2: recordingAdapter([]) };

  const init = await executeRoleCommand(
    withRepo(dispatchArgv([...INIT_OVERRIDES, "--session-prompt-bytes", "1"]), repo),
    { agents, stdin: stdinPrompt },
  );
  expect(init.exitCode).toBe(0);
  expect(worker.recorded[0].incomingSessionId).toBeNull();
  const firstBytes = Buffer.byteLength(worker.recorded[0].prompt, "utf8");
  let state = await readRepoState(repo);
  expect(state.sessionPromptBytes).toBe(1);
  expect(state.roles.worker.sessionPromptBytes).toBe(firstBytes);
  expect(state.roles.worker.sessionId).toBe("sess-1");

  const second = await executeRoleCommand(withRepo(dispatchArgv([], "worker"), repo), {
    agents,
    stdin: stdinPrompt,
  });
  expect(second.exitCode).toBe(0);
  expect(worker.recorded).toHaveLength(2);
  expect(worker.recorded[1].incomingSessionId).toBeNull();
  const prompt = worker.recorded[1].prompt;
  expect(prompt).toContain("Fix the flaky test.");
  expect(prompt).toContain(
    '"lastReport":{"conclusion":"prior done","blockers":"none","deferred":"later work"}',
  );
  expect(prompt).toContain('"stepsUsed":2');
  expect(prompt).toContain('"maxSteps":20');
  expect(prompt).toContain(`"workTree":{"head":"${CLEAN_REPO_HEAD}","clean":true}`);
  state = await readRepoState(repo);
  expect(state.roles.worker.sessionId).toBe("sess-2");
  expect(state.roles.worker.sessionPromptBytes).toBe(Buffer.byteLength(prompt, "utf8"));

  const paths = statePaths({ cwd: repo, parentSession: "parent-sess-1" });
  const before = await readFile(paths.stateFile, "utf8");
  const beforeIdentity = await fileIdentity(paths.stateFile);
  const refused = await executeRoleCommand(
    withRepo(dispatchArgv(["--session-prompt-bytes", "2"], "worker"), repo),
    { agents, stdin: stdinPrompt },
  );
  expect(refused.exitCode).toBe(1);
  expect(refused.payload.error).toContain("--session-prompt-bytes cannot be changed after init");
  expect(await readFile(paths.stateFile, "utf8")).toBe(before);
  expect(await fileIdentity(paths.stateFile)).toEqual(beforeIdentity);
});

// Usefulness: verifies a dispatch with no prompt-byte change writes no state file.
test("a dispatch with no prompt-byte change writes no state", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const worker = recordingAdapter([PRIOR_REPORT]);
  const agents = { fake1: worker, fake2: recordingAdapter([]) };
  const init = await executeRoleCommand(
    withRepo(dispatchArgv([...INIT_OVERRIDES, "--max-steps", "1"]), repo),
    { agents, stdin: stdinPrompt },
  );
  expect(init.exitCode).toBe(0);
  const paths = statePaths({ cwd: repo, parentSession: "parent-sess-1" });
  const beforeContent = await readFile(paths.stateFile, "utf8");
  const beforeIdentity = await fileIdentity(paths.stateFile);
  const refused = await executeRoleCommand(withRepo(dispatchArgv([], "worker"), repo), {
    agents,
    stdin: stdinPrompt,
  });
  expect(refused.exitCode).toBe(1);
  expect(refused.payload.error).toContain("Step budget exhausted");
  expect(worker.recorded).toHaveLength(1);
  expect(await readFile(paths.stateFile, "utf8")).toBe(beforeContent);
  expect(await fileIdentity(paths.stateFile)).toEqual(beforeIdentity);
});

// Usefulness: verifies a context-limit error reruns once with task and checkpoint in a new session.
test("a role context-limit error reruns once with the init task and checkpoint", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const worker = recordingAdapter([PRIOR_REPORT, limitError]);
  const agents = { fake1: worker, fake2: recordingAdapter([]) };
  await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), {
    agents,
    stdin: stdinPrompt,
  });

  worker.recorded.length = 0;
  worker.run = async function run(state, prompt) {
    this.recorded.push({ incomingSessionId: state.sessionId, prompt });
    state.sessionId ??= `sess-${this.recorded.length + 1}`;
    if (this.recorded.length === 1) {
      throw Object.assign(new Error("context limit"), { errorKind: "context-limit" });
    }
    return PRIOR_REPORT;
  };
  const recovered = await executeRoleCommand(withRepo(dispatchArgv([], "worker"), repo), {
    agents,
    stdin: stdinPrompt,
  });
  expect(recovered.exitCode).toBe(0);
  expect(worker.recorded).toHaveLength(2);
  expect(worker.recorded[0].incomingSessionId).toBe("sess-1");
  expect(worker.recorded[1].incomingSessionId).toBeNull();
  const prompt = worker.recorded[1].prompt;
  expect(prompt).toContain("Fix the flaky test.");
  expect(prompt).toContain(
    '"lastReport":{"conclusion":"prior done","blockers":"none","deferred":"later work"}',
  );
  expect(prompt).toContain('"stepsUsed":2');
  expect(prompt).toContain('"maxSteps":20');
  expect(prompt).toContain(`"workTree":{"head":"${CLEAN_REPO_HEAD}","clean":true}`);
});

// Usefulness: verifies a second context-limit error sets errorKind in the envelope and turn record.
test("a second role context-limit error records errorKind on the envelope and turn", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const worker = recordingAdapter([limitError, limitError]);
  const agents = { fake1: worker, fake2: recordingAdapter([]) };

  const result = await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), {
    agents,
    stdin: stdinPrompt,
  });
  expect(result.exitCode).toBe(1);
  expect(result.payload).toMatchObject({ status: "error", errorKind: "context-limit" });
  expect(worker.recorded).toHaveLength(2);
  const state = await readRepoState(repo);
  const turn = state.turns.at(-1);
  expect(turn).toMatchObject({ role: "worker", status: "error", errorKind: "context-limit" });
});

/**
 * A worker adapter that reads the state file during each turn, which is what a dispatcher crash
 * leaves behind. `assigns` pre-assigns the session id of a first turn, as the Claude adapter does.
 */
function crashProbe(repo, { assigns = false } = {}) {
  let count = 0;
  return {
    privateTmpdir: true,
    seen: [],
    async run(state, prompt, options) {
      if (!state.sessionId && assigns) {
        state.sessionId = `sess-${++count}`;
        await options.onSessionAssigned(state.sessionId);
      }
      const { sessionId, sessionPromptBytes = 0 } = (await readRepoState(repo)).roles.worker;
      this.seen.push({ prompt, sessionId, sessionPromptBytes });
      state.sessionId ??= `sess-${++count}`;
      return PRIOR_REPORT;
    },
  };
}

const bytesOf = ({ prompt }) => Buffer.byteLength(prompt, "utf8");

async function twoTurns(initFlags, options) {
  const repo = await newCleanRunRepo(gitDouble);
  const worker = crashProbe(repo, options);
  const agents = { fake1: worker, fake2: recordingAdapter([]) };
  await executeRoleCommand(withRepo(dispatchArgv([...INIT_OVERRIDES, ...initFlags]), repo), {
    agents,
    stdin: stdinPrompt,
  });
  await executeRoleCommand(withRepo(dispatchArgv(), repo), { agents, stdin: stdinPrompt });
  return worker.seen;
}

// Usefulness: verifies a dispatcher crash in a resumed turn keeps the bytes of its prompt.
test("the state during a resumed turn holds the bytes of its prompt", async () => {
  const [first, second] = await twoTurns([]);
  expect(second.sessionId).toBe("sess-1");
  expect(second.sessionPromptBytes).toBe(bytesOf(first) + bytesOf(second));
});

// Usefulness: verifies a crash in a first Claude turn keeps the new id with the bytes of its prompt.
test("the state during a fresh pre-assigned turn holds the new id with its prompt bytes", async () => {
  const [first] = await twoTurns([], { assigns: true });
  expect(first.sessionId).toBe("sess-1");
  expect(first.sessionPromptBytes).toBe(bytesOf(first));
});

// Usefulness: verifies a fresh conversation with no stored id adds nothing to the stored sum.
test("the state during a fresh turn with no assigned id holds no prompt bytes", async () => {
  const [first] = await twoTurns([]);
  expect(first).toMatchObject({ sessionId: null, sessionPromptBytes: 0 });
});

// Usefulness: verifies a fresh conversation leaves the sum of the earlier stored id unchanged.
test("the state during a bound-started fresh turn keeps the earlier id and its sum", async () => {
  const [first, second] = await twoTurns(["--session-prompt-bytes", "1"]);
  expect(second.sessionId).toBe("sess-1");
  expect(second.sessionPromptBytes).toBe(bytesOf(first));
});

// Usefulness: verifies role dispatch keeps the session and sum when the bound's fresh call never runs.
test("a dispatch that sends nothing after the byte bound keeps the session and its sum", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const worker = recordingAdapter([PRIOR_REPORT]);
  const agents = { fake1: worker, fake2: recordingAdapter([]) };
  await executeRoleCommand(
    withRepo(dispatchArgv([...INIT_OVERRIDES, "--session-prompt-bytes", "1"]), repo),
    { agents, stdin: stdinPrompt },
  );
  const before = (await readRepoState(repo)).roles.worker;

  const unsent = await executeRoleCommand(withRepo(dispatchArgv(), repo), {
    agents: { fake2: agents.fake2 },
    stdin: stdinPrompt,
  });
  expect(unsent.exitCode).toBe(1);
  const after = (await readRepoState(repo)).roles.worker;
  expect(after.sessionId).toBe(before.sessionId);
  expect(after.sessionPromptBytes).toBe(before.sessionPromptBytes);

  await executeRoleCommand(withRepo(dispatchArgv(), repo), { agents, stdin: stdinPrompt });
  expect(worker.recorded[1].incomingSessionId).toBeNull();
  expect(worker.recorded[1].prompt).toContain(
    "The configured session prompt-byte bound started this fresh session.",
  );
});

/**
 * An adapter that records the stored record of `roleName` during each call, then runs the step of
 * that call. A call with no step keeps its conversation and returns the prior report.
 */
function stateProbe(repo, roleName, steps) {
  return {
    privateTmpdir: true,
    seen: [],
    async run(state, prompt) {
      const { sessionId, sessionPromptBytes } = (await readRepoState(repo)).roles[roleName] ?? {};
      const step = steps[this.seen.push({ prompt, sessionId, sessionPromptBytes }) - 1];
      state.sessionId ??= `sess-${this.seen.length}`;
      return step ? step(state) : PRIOR_REPORT;
    },
  };
}

/** Runs the calls of the role: a first turn, then a resumed turn whose first call runs `step`. */
async function resumedTurn(roleName, step) {
  const repo = await newCleanRunRepo(gitDouble);
  const probe = stateProbe(repo, roleName, [undefined, step]);
  const agents = {
    fake1: recordingAdapter([]),
    fake2: recordingAdapter([]),
    [roleName === "worker" ? "fake1" : "fake2"]: probe,
  };
  const dispatch = (flags, role) =>
    executeRoleCommand(withRepo(dispatchArgv(flags, role), repo), { agents, stdin: stdinPrompt });
  await dispatch(INIT_OVERRIDES, "worker");
  if (roleName === "reviewer") await dispatch([], roleName);
  await dispatch([], roleName);
  return probe.seen;
}

const replaced = (state) => {
  state.sessionId = "new-sess";
  state.conversationReplaced = true;
  return PRIOR_REPORT;
};
const missingSession = () => {
  throw Object.assign(new Error("missing session"), { sessionMissing: true });
};

// Each row: the role, what the resumed call does, and the calls whose prompts the stored id received.
const LATER_CALLS = [
  ["a worker preamble turn after a replacement", "worker", replaced, [0]],
  ["a reviewer task-only turn after a replacement", "reviewer", replaced, [0]],
  ["a missing-session rerun", "worker", missingSession, [0]],
  ["a context-limit rerun", "worker", limitError, [0, 1]],
];

// Usefulness: verifies a crash in a later call keeps the stored id with only the prompts it received.
test.each(LATER_CALLS)(
  "the state during %s holds the sum of the stored id",
  async (_name, roleName, step, received) => {
    const seen = await resumedTurn(roleName, step);
    expect(seen).toHaveLength(3);
    expect(seen[2].sessionId).toBe("sess-1");
    expect(seen[2].sessionPromptBytes).toBe(
      received.reduce((sum, call) => sum + bytesOf(seen[call]), 0),
    );
  },
);

// Usefulness: acceptance (ADR 0391) — an oversized checkpoint report gets an excerpt and file.
test("role checkpoint caps a large lastReport and writes the full redacted text", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const secret = "K".repeat(40);
  vi.stubEnv("AGENT_LOOP_TEST_SECRET_VALUE", secret);
  const bigReport =
    "```agent-loop-report\n" +
    JSON.stringify({
      conclusion: "prior done",
      why: "ok",
      blockers: `${"b".repeat(20_000)}${secret}`,
      deferred: "later",
    }) +
    "\n```";
  const worker = recordingAdapter([bigReport, PRIOR_REPORT]);
  const agents = { fake1: worker, fake2: recordingAdapter([]) };
  const init = await executeRoleCommand(
    withRepo(dispatchArgv([...INIT_OVERRIDES, "--session-prompt-bytes", "1"]), repo),
    { agents, stdin: stdinPrompt },
  );
  expect(init.exitCode).toBe(0);
  const second = await executeRoleCommand(withRepo(dispatchArgv([], "worker"), repo), {
    agents,
    stdin: stdinPrompt,
  });
  expect(second.exitCode).toBe(0);
  const prompt = worker.recorded[1].prompt;
  expect(prompt).toContain("lastReportExcerpt");
  const match = prompt.match(/"path":"([^"]+)"/);
  expect(match?.[1]).toBeTruthy();
  const full = await readFile(match[1], "utf8");
  expect(full).toContain("[redacted:AGENT_LOOP_TEST_SECRET_VALUE]");
  expect(full).not.toContain(secret);
  expect(Buffer.byteLength(JSON.stringify(JSON.parse(full)), "utf8")).toBeGreaterThan(16_384);
  vi.unstubAllEnvs();
});
