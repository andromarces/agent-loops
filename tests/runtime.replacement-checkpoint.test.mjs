import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vite-plus/test";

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

// `error` makes the checkpoint reader throw it. `warnings` collects every warning line. `dirty`
// changes the index that the `git` double reports, so the next mutation check detects an edit.
const control = vi.hoisted(() => ({ error: null, warnings: [], dirty: false }));
vi.mock("../src/lib/checkpoint.mjs", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    readCheckpoint: (options) =>
      control.error ? Promise.reject(control.error) : real.readCheckpoint(options),
  };
});
vi.mock("../src/lib/log.mjs", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    logWarn: (message) => {
      control.warnings.push(message);
    },
  };
});

import { extractJsonObject } from "../src/lib/json.mjs";
import { restoreSessions } from "../src/lib/continuation.mjs";
import { refusalPrompt, repairPrompt } from "../src/prompts/orchestrator.mjs";
import { runLoop } from "../src/runtime.mjs";
import { removePath } from "./fs-helpers.mjs";
import { cleanRepoGit, createCleanRepoDir } from "./git-helpers.mjs";

const FINISH = JSON.stringify({
  action: "finish",
  summary: { changed: "a", verified: "b", deferred: "c", notDone: "d", open: "e" },
});
const RUN_WORKER = JSON.stringify({ action: "run_worker", prompt: "work" });
const RUN_REVIEWER = JSON.stringify({ action: "run_reviewer", prompt: "check" });
const INVALID = "no action here";

const CHECKPOINT = "Context checkpoint, supplied by the runtime:";
const CAUSE =
  "The conversation was replaced, and the last report below is the latest worker report.";
const RESTARTED = "The conversation restarted and earlier turns are lost.";

const report = (conclusion, fields = {}) =>
  "```agent-loop-report\n" +
  JSON.stringify({ conclusion, why: "ok", blockers: "none", deferred: "none", ...fields }) +
  "\n```";
const EARLIER = { conclusion: "earlier worker", why: "ok", blockers: "none", deferred: "none" };

/** A reply that answers in a new conversation, as an adapter does after a lost resume. */
const replaced =
  (response, id = "orch-new") =>
  (state) => {
    state.sessionId = id;
    state.conversationReplaced = true;
    return response;
  };

const fails = (props) => () => {
  throw Object.assign(new Error("turn failed"), props);
};

function orchestratorDouble(replies) {
  return {
    recorded: [],
    async run(state, prompt, opts) {
      this.recorded.push({ sessionId: state.sessionId, prompt, opts });
      state.sessionId ??= "orch-1";
      const reply = replies.shift();
      return typeof reply === "function" ? reply(state) : reply;
    },
  };
}

function childDouble(sessionId, replies) {
  return {
    async run(state) {
      state.sessionId ??= sessionId;
      const reply = replies.shift();
      return typeof reply === "function" ? reply(state) : reply;
    },
  };
}

const newRoles = () => ({
  orchestrator: { kind: "orch", sessionId: null },
  worker: { kind: "work", sessionId: null },
  reviewer: { kind: "rev", sessionId: null },
});

let repo;
beforeAll(async () => {
  repo = await createCleanRepoDir();
  gitDouble.answer = (command, args, options) =>
    control.dirty && args[0] === "ls-files" && args[1] === "--stage"
      ? { exitCode: 0, stdout: "changed", stderr: "" }
      : cleanRepoGit(command, args, options);
});
afterAll(async () => {
  gitDouble.answer = null;
  await removePath(repo);
});
beforeEach(() => {
  control.error = null;
  control.warnings.length = 0;
  control.dirty = false;
});

async function run({ replies, worker = [], reviewer = [], roles = newRoles(), ...options }) {
  const orchestrator = orchestratorDouble(replies);
  const events = [];
  const outcome = await runLoop({
    task: "Task",
    cwd: repo,
    maxSteps: 6,
    copyLocalFiles: false,
    reportFormat: "json",
    roles,
    agents: {
      orch: orchestrator,
      work: childDouble("worker-1", worker),
      rev: childDouble("reviewer-1", reviewer),
    },
    onEvent: (event) => events.push(event),
    ...options,
  }).catch((error) => ({ error }));
  const prompts = orchestrator.recorded.map((call) => call.prompt);
  return { outcome, prompts, calls: orchestrator.recorded, events, roles };
}

const resumedRoles = (orchestrator = {}) => {
  const roles = newRoles();
  Object.assign(roles.orchestrator, { sessionId: "orch-1" }, orchestrator);
  return roles;
};

const continuedRun = (options) =>
  run({ continued: true, earlierWorkerReport: EARLIER, ...options });

const bytes = (...texts) => texts.reduce((sum, text) => sum + Buffer.byteLength(text), 0);

// Usefulness: verifies a replaced repair turn gets the worker report, and no adapter gets the flag.
test("a replaced repair turn holds the checkpoint of the worker report", async () => {
  const { prompts, calls } = await run({
    replies: [RUN_WORKER, INVALID, replaced(INVALID), FINISH],
    worker: [report("worker done")],
  });
  expect(prompts).toHaveLength(4);
  expect(prompts[3]).toContain(RESTARTED);
  expect(prompts[3]).toContain(CAUSE);
  expect(prompts[3]).toContain('"conclusion":"worker done"');
  expect(prompts[3].endsWith(prompts[2])).toBe(true);
  for (const call of calls) expect(call.opts).not.toHaveProperty("holdsWorkerResult");
});

// Usefulness: verifies #2720: a replaced standalone prompt restates the pending result, and the
// report stays in the checkpoint alone, so it is sent once.
test("a replaced repair turn restates the worker result with one copy of the report", async () => {
  const { prompts } = await run({
    replies: [RUN_WORKER, INVALID, replaced(INVALID), FINISH],
    worker: [report("worker done")],
  });
  expect(prompts[3]).toContain("Role execution result:");
  expect(prompts[3]).toContain(CAUSE);
  expect(prompts[3].split('"conclusion":"worker done"')).toHaveLength(2);
});

// Usefulness: verifies #2720: the checkpoint holds no reviewer report after a replacement, so the
// restated reviewer result keeps its own.
test("a replaced refusal restates a reviewer result with its report", async () => {
  const { prompts } = await run({
    requireAccept: true,
    replies: [RUN_WORKER, RUN_REVIEWER, FINISH, replaced(FINISH), FINISH],
    worker: [report("worker done")],
    reviewer: [report("reviewer done", { verdict: "reject" })],
  });
  expect(prompts[4]).toContain('"conclusion":"reviewer done"');
  expect(prompts[4]).toContain('"conclusion":"worker done"');
});

// Usefulness: verifies #2720: a compacted conversation gets no checkpoint, so the restated result
// keeps its report.
test("a compacted repair restates the worker result with its report", async () => {
  const compacted = (state) => {
    state.conversationCompacted = true;
    return INVALID;
  };
  const { prompts } = await run({
    replies: [RUN_WORKER, compacted, FINISH],
    worker: [report("worker done")],
  });
  expect(prompts[2]).toContain("The conversation was compacted.");
  expect(prompts[2]).toContain('"conclusion":"worker done"');
});

// Usefulness: verifies a replaced turn after a refused finish gets the worker report.
test("a replaced turn after a refused finish holds the checkpoint", async () => {
  const { prompts } = await run({
    requireAccept: true,
    replies: [RUN_WORKER, FINISH, replaced(FINISH), FINISH],
    worker: [report("worker done")],
  });
  expect(prompts).toHaveLength(4);
  expect(prompts[3]).toContain(CAUSE);
  expect(prompts[3]).toContain('"conclusion":"worker done"');
});

// Usefulness: verifies a reviewer result holds no worker result and never supplies the report.
test("after a reviewer turn the checkpoint holds the worker report", async () => {
  const { prompts } = await run({
    replies: [RUN_WORKER, RUN_REVIEWER, replaced(FINISH), FINISH],
    worker: [report("worker done")],
    reviewer: [report("reviewer done", { verdict: "accept" })],
  });
  expect(prompts).toHaveLength(4);
  const checkpoint = prompts[3].slice(prompts[3].indexOf(CHECKPOINT), -prompts[2].length);
  expect(checkpoint).toContain('"conclusion":"worker done"');
  expect(checkpoint).not.toContain("reviewer done");
});

// Usefulness: verifies a pending worker result is never sent twice.
test("a replaced turn with a pending worker result gets no checkpoint", async () => {
  const { prompts } = await run({
    replies: [RUN_WORKER, replaced(FINISH), FINISH],
    worker: [report("worker done")],
  });
  expect(prompts).toHaveLength(3);
  expect(prompts[2]).toContain(RESTARTED);
  expect(prompts[2]).not.toContain(CHECKPOINT);
  expect(prompts[2].split("worker done")).toHaveLength(2);
});

// Usefulness: verifies a repair and a refused finish in one conversation gain no byte.
test("a repair and a refused finish in the same conversation send their exact prompts", async () => {
  const { prompts } = await run({
    requireAccept: true,
    replies: [RUN_WORKER, INVALID, FINISH, FINISH],
    worker: [report("worker done")],
  });
  expect(prompts[2]).toBe(repairPrompt(extractJsonObject(INVALID).error));
  // The first paragraph is the refusal text, so the whole prompt is that text and the action tail.
  expect(prompts[3].startsWith("Finish refused:")).toBe(true);
  expect(prompts[3]).toBe(refusalPrompt(prompts[3].split("\n\n")[0]));
});

// Usefulness: verifies a continued run that resumes its session gains no byte.
test("a continued first prompt in the same conversation equals one with no worker report", async () => {
  const withReport = await continuedRun({ replies: [FINISH], roles: resumedRoles() });
  const without = await continuedRun({
    replies: [FINISH],
    roles: resumedRoles(),
    earlierWorkerReport: null,
  });
  expect(withReport.prompts).toEqual(without.prompts);
  expect(withReport.prompts[0]).not.toContain(CHECKPOINT);
});

// Usefulness: verifies a continued first prompt that the resume replaced is rerun once with the report.
test("a replaced first prompt of a continued run is rerun with the checkpoint", async () => {
  const { prompts, roles } = await continuedRun({
    replies: [replaced(FINISH), replaced(FINISH, "orch-third")],
    roles: resumedRoles({ sessionPromptBytes: 5000 }),
  });
  expect(prompts).toHaveLength(2);
  expect(prompts[1].startsWith(`${prompts[0]}\n\n${CHECKPOINT}`)).toBe(true);
  expect(prompts[1]).toContain(CAUSE);
  expect(prompts[1]).toContain('"conclusion":"earlier worker"');
  expect(roles.orchestrator.sessionPromptBytes).toBe(bytes(prompts[1]));
});

// Usefulness: verifies a conversation known to be new gets the report with no extra turn.
test.each([
  ["no session id", newRoles],
  ["a carried replaced mark", () => resumedRoles({ conversationReplaced: true })],
])("a continued run with %s puts the checkpoint in the first prompt", async (_name, makeRoles) => {
  const { prompts, roles } = await continuedRun({ replies: [FINISH], roles: makeRoles() });
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain('"conclusion":"earlier worker"');
  expect(roles.orchestrator.conversationReplaced).toBeUndefined();
  expect(roles.orchestrator.sessionPromptBytes).toBe(bytes(...prompts));
});

// Usefulness: verifies a prompt that already holds the checkpoint is never rerun.
test("a replaced prompt that already holds the checkpoint is not rerun", async () => {
  const { prompts, roles } = await continuedRun({
    replies: [replaced(FINISH, "orch-third"), FINISH],
    roles: resumedRoles({ conversationReplaced: true, sessionPromptBytes: 5000 }),
  });
  expect(prompts).toHaveLength(1);
  expect(roles.orchestrator.sessionPromptBytes).toBe(bytes(...prompts));
});

// Usefulness: verifies a lost replacement turn leaves the mark that gives the retry the report.
test.each([
  ["a cancel", { isCanceled: true }],
  ["a failure", {}],
])("%s of the replacement turn keeps the report for a retry", async (_name, props) => {
  const first = await run({
    replies: [RUN_WORKER, INVALID, replaced(INVALID), fails(props)],
    worker: [report("worker done")],
  });
  expect(first.outcome.error.message).toBe("turn failed");
  expect(first.roles.orchestrator.conversationReplaced).toBe(true);

  const roles = newRoles();
  restoreSessions(roles, { cwd: repo, roles: first.roles, events: first.events }, repo);
  const retry = await continuedRun({ replies: [FINISH], roles });
  expect(retry.prompts).toHaveLength(1);
  expect(retry.prompts[0]).toContain(CHECKPOINT);
});

// Usefulness: verifies a failed direct first prompt stays marked and counts the sent text.
test("a failed first prompt that holds the checkpoint keeps the mark", async () => {
  const { prompts, roles } = await continuedRun({
    replies: [fails({})],
    roles: resumedRoles({ conversationReplaced: true }),
  });
  expect(roles.orchestrator.conversationReplaced).toBe(true);
  expect(roles.orchestrator.sessionPromptBytes).toBe(bytes(...prompts));
});

// Usefulness: verifies the context-limit path keeps its own report source and text.
test("a context-limit replacement keeps the latest child report and its cause", async () => {
  const { prompts } = await run({
    replies: [RUN_WORKER, RUN_REVIEWER, fails({ errorKind: "context-limit" }), FINISH],
    worker: [report("worker done")],
    reviewer: [report("reviewer done", { verdict: "accept" })],
  });
  expect(prompts[3]).toContain("The previous session reached its context limit.");
  expect(prompts[3]).toContain('"conclusion":"reviewer done"');
  expect(prompts[3]).not.toContain(CAUSE);
});

// Usefulness: verifies a run with no worker report adds no text and no turn.
test("with no worker report the replacement adds no checkpoint and no turn", async () => {
  const fresh = await run({ replies: [INVALID, replaced(INVALID), FINISH] });
  expect(fresh.prompts).toHaveLength(3);
  expect(fresh.prompts[2]).not.toContain(CHECKPOINT);

  const continued = await continuedRun({
    replies: [replaced(FINISH)],
    roles: resumedRoles(),
    earlierWorkerReport: null,
  });
  expect(continued.prompts).toHaveLength(1);
});

// Usefulness: verifies a failed checkpoint read keeps the present prompt and never ends the run.
test("a failed checkpoint read warns once and keeps the replacement prompt", async () => {
  control.error = new Error("reader broke");
  const readerWarnings = () => control.warnings.filter((line) => line.includes("reader broke"));
  const repair = await run({
    replies: [RUN_WORKER, INVALID, replaced(INVALID), FINISH],
    worker: [report("worker done")],
  });
  expect(repair.outcome.exitCode).toBe(0);
  expect(repair.prompts[3]).toContain(RESTARTED);
  expect(repair.prompts[3]).not.toContain(CHECKPOINT);
  expect(readerWarnings()).toHaveLength(1);

  for (const orchestrator of [{}, { conversationReplaced: true }]) {
    control.warnings.length = 0;
    const first = await continuedRun({
      replies: [replaced(FINISH)],
      roles: resumedRoles(orchestrator),
    });
    expect(first.outcome.exitCode).toBe(0);
    expect(first.prompts).toHaveLength(1);
    expect(readerWarnings()).toHaveLength(1);
  }
});

// Usefulness: verifies a worker model switch, which clears the role record, keeps the report.
test("the worker report survives a worker model switch", async () => {
  const timeout = fails({ timedOut: true });
  const roles = newRoles();
  const { prompts } = await run({
    roles,
    fallbackWorkerModel: "other-model",
    replies: [RUN_WORKER, RUN_WORKER, RUN_WORKER, INVALID, replaced(INVALID), FINISH],
    worker: [report("worker done"), timeout, timeout],
  });
  expect(roles.worker.lastReport).toBeUndefined();
  expect(prompts[5]).toContain('"conclusion":"worker done"');
});

const LIMIT_CAUSE = "The previous session reached its context limit.";

/** The form of one orchestrator prompt: a rerun or not, and which checkpoint it holds. */
function form(prompt) {
  const checkpoint = prompt.includes(CAUSE)
    ? "+worker"
    : prompt.includes(LIMIT_CAUSE)
      ? "+limit"
      : "";
  return `${prompt.includes(RESTARTED) ? "rerun" : "prompt"}${checkpoint}`;
}

// Each entry is one orchestrator call. `abort` cancels the run of the row.
const same = () => () => FINISH;
const other =
  (id = "b") =>
  () =>
    replaced(FINISH, id);
const error = () => () => fails({});
const errorNoId = () => () => (state) => {
  state.sessionId = null;
  return fails({})();
};
const limit = () => () => fails({ errorKind: "context-limit" });
const cancelDuring = () => (abort) => () => {
  abort();
  return fails({ isCanceled: true })();
};
/** The reply returns, so the cancel or the edit lands in the post-turn snapshot. */
const lateCancel =
  (reply = same()) =>
  (abort) =>
  (state) => {
    abort();
    const answer = reply();
    return typeof answer === "function" ? answer(state) : answer;
  };
const mutation =
  (reply = same()) =>
  () =>
  (state) => {
    control.dirty = true;
    const answer = reply();
    return typeof answer === "function" ? answer(state) : answer;
  };
/** The reply lands in another conversation, and the checkpoint read that follows fails. */
const otherThenReadFails =
  (props = {}) =>
  () =>
  (state) => {
    control.error = Object.assign(new Error("reader broke"), props);
    return replaced(FINISH, "b")(state);
  };

// Start states of a continued run with an earlier worker report.
const ABSENT = { orchestrator: { sessionId: null } };
const PRESENT = { orchestrator: {}, base: 5000 };
const CARRIED = { orchestrator: { conversationReplaced: true }, base: 5000 };
const FRESH = { orchestrator: { sessionId: null }, fresh: true };
const NO_REPORT = { orchestrator: {}, base: 5000, earlierWorkerReport: null };
const CARRIED_NO_REPORT = { ...CARRIED, earlierWorkerReport: null };
// A later prompt of a fresh run: the calls before it, then the turn under test.
const REPAIR = { ...FRESH, before: [RUN_WORKER, INVALID] };
const RESULT = { ...FRESH, before: [RUN_WORKER] };

// `sent` lists the forms of the prompts of the turn under test. `sum` lists the prompts, counted
// from the first prompt of the run, that the stored byte sum holds; "base" adds the restored sum.
// `mark` is the stored replaced mark, and `id` the stored session id.
const ROWS = [
  ["no id, same id", ABSENT, [same()], { sent: ["prompt+worker"], sum: [0] }],
  ["no id, error with an id", ABSENT, [error()], { sent: ["prompt+worker"], sum: [0], mark: true }],
  [
    "no id, error with no id",
    ABSENT,
    [errorNoId()],
    { sent: ["prompt+worker"], sum: [], id: null },
  ],
  [
    "no id, cancel during",
    ABSENT,
    [cancelDuring()],
    { sent: ["prompt+worker"], sum: [0], mark: true },
  ],
  ["no id, late cancel", ABSENT, [lateCancel()], { sent: ["prompt+worker"], sum: [0] }],
  ["no id, mutation", ABSENT, [mutation()], { sent: ["prompt+worker"], sum: [0] }],
  [
    "no id, failed read, error",
    { ...ABSENT, readError: {} },
    [error()],
    { sent: ["prompt"], sum: [0], mark: true },
  ],
  ["fresh run, error", FRESH, [error()], { sent: ["prompt"], sum: [0] }],
  ["mark, same id", CARRIED, [same()], { sent: ["prompt+worker"], sum: ["base", 0] }],
  ["mark, other id", CARRIED, [other()], { sent: ["prompt+worker"], sum: [0], id: "b" }],
  [
    "mark, other id, late cancel",
    CARRIED,
    [lateCancel(other())],
    { sent: ["prompt+worker"], sum: [0], id: "b" },
  ],
  ["mark, error", CARRIED, [error()], { sent: ["prompt+worker"], sum: ["base", 0], mark: true }],
  [
    "mark, cancel during",
    CARRIED,
    [cancelDuring()],
    { sent: ["prompt+worker"], sum: ["base", 0], mark: true },
  ],
  [
    "mark, cancel of the read",
    { ...CARRIED, readError: { isCanceled: true } },
    [],
    { sent: [], sum: ["base"], mark: true },
  ],
  [
    "mark, context limit",
    CARRIED,
    [limit(), same()],
    { sent: ["prompt+worker", "prompt+limit"], sum: [1] },
  ],
  [
    "mark, no report, other id, late cancel",
    CARRIED_NO_REPORT,
    [lateCancel(other())],
    { sent: ["prompt"], sum: [0], id: "b" },
  ],
  [
    "mark, no report, other id, mutation",
    CARRIED_NO_REPORT,
    [mutation(other())],
    { sent: ["prompt"], sum: [0], id: "b" },
  ],
  [
    "mark, failed read, other id, late cancel",
    { ...CARRIED, readError: {} },
    [lateCancel(other())],
    { sent: ["prompt"], sum: [0], id: "b" },
  ],
  [
    "mark, failed read, other id, mutation",
    { ...CARRIED, readError: {} },
    [mutation(other())],
    { sent: ["prompt"], sum: [0], id: "b" },
  ],
  ["first, same id", PRESENT, [same()], { sent: ["prompt"], sum: ["base", 0] }],
  [
    "first, other id",
    PRESENT,
    [other(), same()],
    { sent: ["prompt", "prompt+worker"], sum: [0, 1], id: "b" },
  ],
  [
    "first, two other ids",
    PRESENT,
    [other(), other("c")],
    { sent: ["prompt", "prompt+worker"], sum: [1], id: "c" },
  ],
  [
    "first, rerun error",
    PRESENT,
    [other(), error()],
    { sent: ["prompt", "prompt+worker"], sum: [0, 1], id: "b", mark: true },
  ],
  [
    "first, rerun cancel",
    PRESENT,
    [other(), cancelDuring()],
    { sent: ["prompt", "prompt+worker"], sum: [0, 1], id: "b", mark: true },
  ],
  [
    "first, rerun late cancel",
    PRESENT,
    [other(), lateCancel()],
    { sent: ["prompt", "prompt+worker"], sum: [0, 1], id: "b" },
  ],
  [
    "first, rerun mutation",
    PRESENT,
    [other(), mutation()],
    { sent: ["prompt", "prompt+worker"], sum: [0, 1], id: "b" },
  ],
  [
    "first, rerun other id, late cancel",
    PRESENT,
    [other(), lateCancel(other("c"))],
    { sent: ["prompt", "prompt+worker"], sum: [1], id: "c" },
  ],
  [
    "first, other id, late cancel",
    PRESENT,
    [lateCancel(other())],
    { sent: ["prompt"], sum: [0], id: "b", mark: true },
  ],
  [
    "first, other id, mutation",
    PRESENT,
    [mutation(other())],
    { sent: ["prompt"], sum: [0], id: "b", mark: true },
  ],
  [
    "first, other id, cancel of the read",
    PRESENT,
    [otherThenReadFails({ isCanceled: true })],
    { sent: ["prompt"], sum: [0], id: "b", mark: true },
  ],
  [
    "first, other id, failed read",
    PRESENT,
    [otherThenReadFails()],
    { sent: ["prompt"], sum: [0], id: "b" },
  ],
  ["first, error", PRESENT, [error()], { sent: ["prompt"], sum: ["base", 0] }],
  ["first, cancel during", PRESENT, [cancelDuring()], { sent: ["prompt"], sum: ["base", 0] }],
  ["first, mutation", PRESENT, [mutation()], { sent: ["prompt"], sum: ["base", 0] }],
  [
    "first, context limit",
    PRESENT,
    [limit(), same()],
    { sent: ["prompt", "prompt+limit"], sum: [1] },
  ],
  [
    "first, two context limits",
    PRESENT,
    [limit(), limit()],
    { sent: ["prompt", "prompt+limit"], sum: [1], mark: true },
  ],
  [
    "first, rerun, context limit",
    PRESENT,
    [other(), limit(), same()],
    { sent: ["prompt", "prompt+worker", "prompt+limit"], sum: [2] },
  ],
  [
    "first, rerun, two context limits",
    PRESENT,
    [other(), limit(), limit()],
    { sent: ["prompt", "prompt+worker", "prompt+limit"], sum: [2], mark: true },
  ],
  ["first, no report, other id", NO_REPORT, [other()], { sent: ["prompt"], sum: [0], id: "b" }],
  ["first, no report, error", NO_REPORT, [error()], { sent: ["prompt"], sum: ["base", 0] }],
  ["repair, same id", REPAIR, [same()], { sent: ["prompt"], sum: [0, 1, 2] }],
  [
    "repair, other id",
    REPAIR,
    [other(), same()],
    { sent: ["prompt", "rerun+worker"], sum: [2, 3], id: "b" },
  ],
  [
    "repair, two other ids",
    REPAIR,
    [other(), other("c")],
    { sent: ["prompt", "rerun+worker"], sum: [3], id: "c" },
  ],
  [
    "repair, rerun error",
    REPAIR,
    [other(), error()],
    { sent: ["prompt", "rerun+worker"], sum: [2, 3], id: "b", mark: true },
  ],
  [
    "repair, rerun late cancel",
    REPAIR,
    [other(), lateCancel()],
    { sent: ["prompt", "rerun+worker"], sum: [2, 3], id: "b" },
  ],
  [
    "repair, rerun mutation",
    REPAIR,
    [other(), mutation()],
    { sent: ["prompt", "rerun+worker"], sum: [2, 3], id: "b" },
  ],
  [
    "repair, other id, late cancel",
    REPAIR,
    [lateCancel(other())],
    { sent: ["prompt"], sum: [2], id: "b", mark: true },
  ],
  [
    "repair, other id, failed read",
    REPAIR,
    [otherThenReadFails(), same()],
    { sent: ["prompt", "rerun"], sum: [2, 3], id: "b" },
  ],
  ["repair, error", REPAIR, [error()], { sent: ["prompt"], sum: [0, 1, 2] }],
  [
    "repair, rerun, two context limits",
    REPAIR,
    [other(), limit(), limit()],
    { sent: ["prompt", "rerun+worker", "rerun+limit"], sum: [4], mark: true },
  ],
  [
    "result, other id",
    RESULT,
    [other(), same()],
    { sent: ["prompt", "rerun"], sum: [1, 2], id: "b" },
  ],
  [
    "result, two other ids",
    RESULT,
    [other(), other("c")],
    { sent: ["prompt", "rerun"], sum: [2], id: "c" },
  ],
  [
    "result, rerun error",
    RESULT,
    [other(), error()],
    { sent: ["prompt", "rerun"], sum: [1, 2], id: "b", mark: true },
  ],
];

// Usefulness: verifies the prompts, mark, session id, and byte sum of every turn exit that differs.
test.each(ROWS)("turn exit: %s", async (_name, start, calls, expected) => {
  const controller = new AbortController();
  const abort = () => controller.abort();
  const before = start.before ?? [];
  if (start.readError) control.error = Object.assign(new Error("reader broke"), start.readError);
  const roles = newRoles();
  Object.assign(roles.orchestrator, { sessionId: "orch-1" }, start.orchestrator);
  if (start.base) roles.orchestrator.sessionPromptBytes = start.base;
  // A first context-limit call clears the session, so the retry takes the double's default id.
  const replies = [...before, ...calls.map((entry) => entry(abort))];
  const { prompts } = await run({
    roles,
    replies,
    worker: [report("worker done")],
    signal: controller.signal,
    ...(start.fresh
      ? {}
      : {
          continued: true,
          earlierWorkerReport:
            start.earlierWorkerReport === undefined ? EARLIER : start.earlierWorkerReport,
        }),
  });

  const sum = expected.sum.reduce(
    (total, part) => total + (part === "base" ? start.base : bytes(prompts[part])),
    0,
  );
  expect({
    sent: prompts.slice(before.length).map(form),
    mark: roles.orchestrator.conversationReplaced ?? false,
    id: roles.orchestrator.sessionId,
    sum: roles.orchestrator.sessionPromptBytes,
  }).toEqual({
    sent: expected.sent,
    mark: expected.mark ?? false,
    id: expected.id === undefined ? "orch-1" : expected.id,
    sum,
  });
});

// Usefulness: acceptance (ADR 0391) — a pending worker result is checkpointed once after a context limit.
test("a context-limit retry after a worker result omits the repeated checkpoint report", async () => {
  const { prompts } = await run({
    replies: [RUN_WORKER, fails({ errorKind: "context-limit" }), FINISH],
    worker: [report("worker done")],
  });
  expect(prompts).toHaveLength(3);
  expect(prompts[2]).toContain("Its step counts and work tree state are below.");
  expect(prompts[2]).not.toContain('"lastReport"');
  expect(prompts[2].split('"conclusion":"worker done"')).toHaveLength(2);
});

// Usefulness: acceptance (ADR 0391) — a pending reviewer report is likewise sent only once.
test("a context-limit retry after a reviewer result omits the repeated checkpoint report", async () => {
  const { prompts } = await run({
    replies: [RUN_WORKER, RUN_REVIEWER, fails({ errorKind: "context-limit" }), FINISH],
    worker: [report("worker done")],
    reviewer: [report("reviewer done", { verdict: "accept" })],
  });
  expect(prompts).toHaveLength(4);
  expect(prompts[3]).not.toContain('"lastReport"');
  expect(prompts[3].split('"conclusion":"reviewer done"')).toHaveLength(2);
});

// Usefulness: acceptance (ADR 0391) — an error result keeps the checkpoint report.
test("a context-limit retry after an error result keeps the latest checkpoint report", async () => {
  const { prompts } = await run({
    replies: [RUN_WORKER, RUN_WORKER, fails({ errorKind: "context-limit" }), FINISH],
    worker: [
      report("first report"),
      () => {
        throw new Error("worker failed");
      },
    ],
  });
  expect(prompts).toHaveLength(4);
  expect(prompts[3]).toContain('"lastReport"');
  expect(prompts[3]).toContain('"conclusion":"first report"');
  expect(prompts[3]).toContain("Its last report, step counts, and work tree state are below.");
});

// Usefulness: acceptance (ADR 0391) — a repair prompt keeps the checkpoint report.
test("a context-limit retry of a repair prompt keeps the checkpoint report", async () => {
  const { prompts } = await run({
    replies: [RUN_WORKER, INVALID, fails({ errorKind: "context-limit" }), FINISH],
    worker: [report("worker done")],
  });
  expect(prompts).toHaveLength(4);
  expect(prompts[3]).toContain('"lastReport"');
  expect(prompts[3]).toContain('"conclusion":"worker done"');
});

// Usefulness: acceptance (ADR 0391) — a headless result prompt holds the excerpt, path, and full redacted file.
test("a headless result prompt caps an oversized report and raw with excerpt files", async () => {
  const dir = await mkdtemp(join(tmpdir(), "runtime-limit-"));
  const transcript = join(dir, "transcript.json");
  const secret = "H".repeat(40);
  vi.stubEnv("AGENT_LOOP_TEST_SECRET_VALUE", secret);
  try {
    const bigReport =
      "```agent-loop-report\n" +
      JSON.stringify({
        conclusion: "done",
        why: `${"w".repeat(20_000)}${secret}`,
        blockers: "none",
        checks: "ran",
        notes: "n",
        deferred: "later",
      }) +
      "\n```";
    const reportRun = await run({
      replies: [RUN_WORKER, FINISH],
      worker: [bigReport],
      transcript,
    });
    expect(reportRun.prompts).toHaveLength(2);
    const reportPrompt = reportRun.prompts[1];
    expect(reportPrompt).toContain("reportExcerpt");
    const reportPath = reportPrompt.match(/"path":"([^"]+)"/)?.[1];
    expect(reportPath).toBeTruthy();
    const reportFull = await readFile(reportPath, "utf8");
    expect(reportFull).toContain("[redacted:AGENT_LOOP_TEST_SECRET_VALUE]");
    expect(reportFull).not.toContain(secret);
    const reportLine = reportPrompt.split("\n").find((line) => line.startsWith('{"role"'));
    const reportPayload = JSON.parse(reportLine);
    expect(Buffer.byteLength(JSON.stringify(reportPayload.report), "utf8")).toBeLessThanOrEqual(
      16_384,
    );

    const rawTranscript = join(dir, "raw.json");
    const rawRun = await run({
      replies: [RUN_WORKER, FINISH],
      worker: [`${"r".repeat(20_000)}${secret}`],
      transcript: rawTranscript,
    });
    expect(rawRun.prompts[1]).toContain("rawExcerpt");
    const rawPath = rawRun.prompts[1].match(/"path":"([^"]+)"/)?.[1];
    expect(rawPath).toBeTruthy();
    const rawFull = await readFile(rawPath, "utf8");
    expect(rawFull).toContain("[redacted:AGENT_LOOP_TEST_SECRET_VALUE]");
    expect(rawFull).not.toContain(secret);
  } finally {
    vi.unstubAllEnvs();
    await removePath(dir);
  }
});

// Usefulness: acceptance (ADR 0391) — a context-limit retry grant covers a checkpoint written in that turn.
test("a context-limit retry carries the excerpt grant for a checkpoint written in that turn", async () => {
  const dir = await mkdtemp(join(tmpdir(), "runtime-grant-"));
  const transcript = join(dir, "transcript.json");
  const report = {
    conclusion: "big",
    why: "ok",
    blockers: "b".repeat(20_000),
    deferred: "later",
  };
  try {
    const { calls, prompts } = await run({
      roles: resumedRoles(),
      continued: true,
      replies: [fails({ errorKind: "context-limit" }), FINISH],
      earlierChildReport: report,
      transcript,
    });
    expect(calls).toHaveLength(2);
    expect(calls[0].opts).not.toHaveProperty("excerptDir");
    expect(calls[1].opts.excerptDir).toBe(`${transcript}.excerpts`);
    expect(prompts[1]).toContain("lastReportExcerpt");
    const filePath = JSON.parse(`"${prompts[1].match(/"path":"([^"]+)"/)?.[1]}"`);
    expect(filePath).toContain(`${transcript}.excerpts`);
    expect(await readFile(filePath, "utf8")).toContain("b".repeat(20_000));
  } finally {
    await removePath(dir);
  }
});

// Usefulness: acceptance (ADR 0391) — private excerpt directories are removed on finish, error, and cancel.
test("private excerpt directories are removed at the end of every run outcome", async () => {
  const previous = process.env.AGENT_LOOP_RUNS_ROOT;
  const runsRoot = await mkdtemp(join(tmpdir(), "runtime-excerpts-"));
  process.env.AGENT_LOOP_RUNS_ROOT = runsRoot;
  const big = report("big", { blockers: "z".repeat(20_000) });
  const exists = async () => {
    try {
      await stat(join(runsRoot, "excerpts"));
      return true;
    } catch {
      return false;
    }
  };
  try {
    const finished = await run({ replies: [RUN_WORKER, FINISH], worker: [big] });
    expect(finished.outcome.exitCode).toBe(0);
    expect(await exists()).toBe(false);
    const errored = await run({ replies: [RUN_WORKER, fails({})], worker: [big] });
    expect(errored.outcome.error).toBeTruthy();
    expect(await exists()).toBe(false);
    const controller = new AbortController();
    const canceled = await run({
      replies: [
        RUN_WORKER,
        () => {
          controller.abort();
          return fails({ isCanceled: true })();
        },
      ],
      worker: [big],
      signal: controller.signal,
    });
    expect(canceled.outcome.error).toBeTruthy();
    expect(await exists()).toBe(false);
  } finally {
    if (previous === undefined) delete process.env.AGENT_LOOP_RUNS_ROOT;
    else process.env.AGENT_LOOP_RUNS_ROOT = previous;
    await removePath(runsRoot);
  }
});
