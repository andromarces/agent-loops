import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { statePaths } from "../../src/lib/runstate.mjs";
import { executeRoleCommand } from "../../src/role/index.mjs";
import {
  cleanup,
  dispatchArgv,
  INIT_OVERRIDES,
  newCleanRunRepo,
  newRunRepo,
  recordingAdapter,
  REPORT,
  ACCEPT,
  reviewerTurn,
  stdinPrompt,
  withRepo,
} from "./helpers.mjs";
import { removePath } from "../fs-helpers.mjs";
import { SUMMARY } from "../run-fixtures.mjs";

// A turn reads the host's literal `/tmp` roots, whose churn these assertions do not cover (issue
// #1713). `tmpdirRead.hook` runs inside each post-turn temporary directory read.
const tmpdirRead = vi.hoisted(() => ({ hook: null }));
vi.mock("../../src/lib/evidence/tmpdir-entries.mjs", async (importOriginal) => {
  const real = await importOriginal();
  const hooked =
    (read) =>
    (...args) => {
      tmpdirRead.hook?.();
      return read(...args);
    };
  return {
    ...real,
    literalTmpdirRoots: () => [],
    appearedInWorkerTmpdir: hooked(real.appearedInWorkerTmpdir),
    appearedInInheritedTmpdir: hooked(real.appearedInInheritedTmpdir),
  };
});

// Answers `git` from memory for the cases that open their repo with `newCleanRunRepo`: they assert
// the init task delivery, never a Git result. Every other case, and every other command, reaches the
// real `execa`.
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

afterEach(async () => {
  gitDouble.answer = null;
  tmpdirRead.hook = null;
  await cleanup();
});

const newCleanRepo = () => newCleanRunRepo(gitDouble);

const TASK_BLOCK = "Init task:\nFix the flaky test.";

const workerTurn = (repo, agents, overrides = []) =>
  executeRoleCommand(withRepo(dispatchArgv(overrides), repo), { agents, stdin: stdinPrompt });

// Usefulness: acceptance of #826. A worker that gets only "continue working" still learns the task,
// once, and a resumed turn of the same role does not repeat it.
test("the first worker turn shows the init task under its own label and a later turn does not", async () => {
  const repo = await newCleanRepo();
  const worker = recordingAdapter([]);
  const agents = { fake1: worker, fake2: recordingAdapter([]) };

  await workerTurn(repo, agents, INIT_OVERRIDES);
  await workerTurn(repo, agents);

  const [first, second] = worker.recorded.map((call) => call.prompt);
  expect(first).toContain(TASK_BLOCK);
  expect(first.indexOf(TASK_BLOCK)).toBeLessThan(first.indexOf("Instructions:\ncontinue working"));
  expect(second).not.toContain("Fix the flaky test.");
});

// Usefulness: acceptance of #826 for the reviewer, whose prompt is rebuilt on every turn and so
// needs its own once-only rule.
test("the first reviewer turn shows the init task under its own label and a later turn does not", async () => {
  const repo = await newCleanRepo();
  const reviewer = recordingAdapter([ACCEPT]);
  const agents = { fake1: recordingAdapter([]), fake2: reviewer };

  await workerTurn(repo, agents, INIT_OVERRIDES);
  await reviewerTurn(repo, agents);
  await reviewerTurn(repo, agents);

  const [first, second] = reviewer.recorded.map((call) => call.prompt);
  expect(first).toContain(TASK_BLOCK);
  expect(first.indexOf(TASK_BLOCK)).toBeLessThan(first.indexOf("Instructions:\ncontinue working"));
  expect(second).not.toContain("Fix the flaky test.");
});

// The paragraph every resumed reviewer turn carries (issue #2139).
const RESUMED_RULE =
  "This turn continues an earlier review session, and the work tree can differ from what earlier turns saw. Read again from disk each file that you assess. Rely on no file view, diff, or test result from an earlier turn. Run the covering tests again, or name them as not run in Checks.";

// The text of a resumed reviewer turn on a tree that did not change since the last review (#2722).
const UNCHANGED_REVIEW_RULE =
  "This turn continues an earlier review session. No file changed since your last review.\n\nRead again from disk each assessed file that your session no longer holds. Rely on no diff or test result from an earlier turn. Run the covering tests again, or name them as not run in Checks.";

// Usefulness: verifies #2139 — a resumed dispatch prompt carries the re-read paragraph and a first dispatch prompt does not.
test("a resumed reviewer dispatch carries the re-read rule and the first does not", async () => {
  const repo = await newCleanRepo();
  const reviewer = recordingAdapter([ACCEPT]);
  const agents = { fake1: recordingAdapter([]), fake2: reviewer };

  await workerTurn(repo, agents, INIT_OVERRIDES);
  await reviewerTurn(repo, agents);
  await reviewerTurn(repo, agents);

  const [first, second] = reviewer.recorded.map((call) => call.prompt);
  expect(reviewer.recorded.map((call) => call.incomingSessionId)).toEqual([null, "sess-1"]);
  expect(first).not.toContain("This turn continues an earlier review session");
  expect(second).toContain(UNCHANGED_REVIEW_RULE);
  expect(second).not.toContain(RESUMED_RULE);
});

for (const role of ["worker", "reviewer"]) {
  // Usefulness: a resume that fails with a missing session reruns the turn as a first turn
  // (ADR 0016), and the new conversation has never seen the task, so each rerun prompt must carry
  // it again.
  test(`a ${role} turn rerun as a first turn after a missing session shows the init task`, async () => {
    const repo = await newCleanRepo();
    const prompts = [];
    const flaky = {
      async run(state, prompt) {
        prompts.push(prompt);
        if (state.sessionId === "sess-old") {
          throw Object.assign(new Error("No conversation found"), { sessionMissing: true });
        }
        state.sessionId = "sess-new";
        return REPORT;
      },
    };
    const first = recordingAdapter([
      (state) => {
        state.sessionId = "sess-old";
        return REPORT;
      },
    ]);
    const agents =
      role === "worker"
        ? { fake1: first, fake2: recordingAdapter([]) }
        : { fake1: recordingAdapter([]), fake2: first };
    await workerTurn(repo, agents, INIT_OVERRIDES);
    if (role === "reviewer") {
      await reviewerTurn(repo, agents);
    }
    // The role under test now holds a stored session that the CLI no longer has.
    agents[role === "worker" ? "fake1" : "fake2"] = flaky;
    await (role === "worker" ? workerTurn(repo, agents) : reviewerTurn(repo, agents));

    expect(prompts).toHaveLength(2);
    expect(prompts[0]).not.toContain("Fix the flaky test.");
    expect(prompts[1]).toContain(TASK_BLOCK);
  });
}

for (const role of ["worker", "reviewer"]) {
  // Usefulness: a role with no stored session id starts a new child conversation, which also gets
  // the full preamble, so the init task belongs in that turn. This pins the once-per-conversation
  // rule for the only way a real adapter reaches it: a first turn that failed before reporting a
  // session.
  test(`a ${role} turn in a new conversation after a failed first turn shows the init task`, async () => {
    const repo = await newCleanRepo();
    const prompts = [];
    const failsOnce = {
      async run(state, prompt) {
        prompts.push({ sessionId: state.sessionId, prompt });
        if (prompts.length === 1) {
          throw new Error("boom before any session id");
        }
        state.sessionId = "sess-new";
        return REPORT;
      },
    };
    const agents =
      role === "worker"
        ? { fake1: failsOnce, fake2: recordingAdapter([]) }
        : { fake1: recordingAdapter([]), fake2: failsOnce };
    await workerTurn(repo, agents, INIT_OVERRIDES);
    if (role === "reviewer") {
      await reviewerTurn(repo, agents);
    }
    await (role === "worker" ? workerTurn(repo, agents) : reviewerTurn(repo, agents));

    expect(prompts.map((p) => p.sessionId)).toEqual([null, null]);
    expect(prompts[0].prompt).toContain(TASK_BLOCK);
    expect(prompts[1].prompt).toContain(TASK_BLOCK);
  });
}

// Usefulness: a turn canceled after the preamble-only turn carried the init task keeps the replaced
// conversation mark, so the resumed turn repeats the preamble (ADR 0027). The task must still reach
// that conversation once: the repeat would give one child conversation the task twice.
test("a resumed turn does not resend the init task to a replacement conversation that got it", async () => {
  const repo = await newCleanRepo();
  const worker = recordingAdapter([
    REPORT,
    (state) => {
      state.sessionId = "replacement";
      state.conversationReplaced = true;
      return REPORT;
    },
    () => {
      throw Object.assign(new Error("worker was canceled."), { isCanceled: true });
    },
  ]);
  const agents = { fake1: worker, fake2: recordingAdapter([]) };

  await workerTurn(repo, agents, INIT_OVERRIDES);
  // The replaced turn runs, then the preamble-only turn in the same dispatch is canceled.
  const canceled = await workerTurn(repo, agents);
  expect(canceled.exitCode).toBe(130);
  const resumed = await workerTurn(repo, agents, ["--resume-interrupted"]);
  expect(resumed.exitCode).toBe(0);

  const prompts = worker.recorded.map((call) => call.prompt);
  expect(prompts).toHaveLength(4);
  expect(prompts[2]).toContain(TASK_BLOCK);
  expect(worker.recorded[3].incomingSessionId).toBe("replacement");
  expect(prompts[3]).toContain("You are the implementation agent");
  expect(prompts[3]).not.toContain("Fix the flaky test.");
});

const cancelTurn = () => {
  throw Object.assign(new Error("worker was canceled."), { isCanceled: true });
};

// Usefulness: the delivery record must survive every cancel of the replacement path, so a second
// cancel and the resumes after it never give the replacement conversation the task again.
test("successive cancels in a replacement conversation never resend the init task", async () => {
  const repo = await newCleanRepo();
  const worker = recordingAdapter([
    REPORT,
    (state) => {
      state.sessionId = "replacement";
      state.conversationReplaced = true;
      return REPORT;
    },
    cancelTurn, // the preamble-only turn, which carries the task
    cancelTurn, // the resumed turn that repeats the preamble
  ]);
  const agents = { fake1: worker, fake2: recordingAdapter([]) };

  await workerTurn(repo, agents, INIT_OVERRIDES);
  expect((await workerTurn(repo, agents)).exitCode).toBe(130);
  expect((await workerTurn(repo, agents, ["--resume-interrupted"])).exitCode).toBe(130);
  expect((await workerTurn(repo, agents, ["--resume-interrupted"])).exitCode).toBe(0);

  const prompts = worker.recorded.map((call) => call.prompt);
  expect(prompts).toHaveLength(5);
  expect(prompts[2]).toContain(TASK_BLOCK);
  expect(prompts[3]).not.toContain("Fix the flaky test.");
  expect(prompts[4]).not.toContain("Fix the flaky test.");
});

// Usefulness: #890. A replaced reviewer conversation gets the task in the same dispatch, so a run
// that finishes on that accept never leaves the conversation without it, and a later turn does not repeat it.
test("a replaced reviewer conversation gets the init task in the same dispatch and once", async () => {
  const repo = await newCleanRepo();
  const reviewer = recordingAdapter([
    ACCEPT,
    (state) => {
      state.sessionId = "replacement";
      state.conversationReplaced = true;
      return ACCEPT;
    },
  ]);
  const agents = { fake1: recordingAdapter([]), fake2: reviewer };

  await workerTurn(repo, agents, INIT_OVERRIDES);
  await reviewerTurn(repo, agents);
  const replaced = await reviewerTurn(repo, agents);

  expect(replaced.exitCode).toBe(0);
  expect(replaced.payload.verdict).toBe("accept");
  const seen = reviewer.recorded.map((call) => [
    call.incomingSessionId,
    call.prompt.includes("Fix the flaky test."),
  ]);
  expect(seen).toEqual([
    [null, true],
    ["sess-1", false],
    ["replacement", true],
  ]);

  await reviewerTurn(repo, agents);
  expect(reviewer.recorded[3].prompt).not.toContain("Fix the flaky test.");
});

const finishGated = (repo) =>
  executeRoleCommand(withRepo(["finish", "--cwd", "<repo>", "--require-accept"], repo), {
    stdin: async () => JSON.stringify(SUMMARY),
  });
const replaceConversation = (reply) => (state) => {
  state.sessionId = "replacement";
  state.conversationReplaced = true;
  return typeof reply === "function" ? reply() : reply;
};

// Usefulness: #890 acceptance. A run that ends on a reviewer accept in a replacement conversation
// finishes only after that conversation received the init task.
test("a run finishes on a reviewer accept in a replacement conversation that has the init task", async () => {
  const repo = await newCleanRepo();
  const reviewer = recordingAdapter([ACCEPT, replaceConversation(ACCEPT)]);
  const agents = { fake1: recordingAdapter([]), fake2: reviewer };

  await workerTurn(repo, agents, INIT_OVERRIDES);
  await reviewerTurn(repo, agents);
  await reviewerTurn(repo, agents);
  const finished = await finishGated(repo);

  expect(finished.exitCode).toBe(0);
  const last = reviewer.recorded.at(-1);
  expect(last.incomingSessionId).toBe("replacement");
  expect(last.prompt).toContain(TASK_BLOCK);
});

// This case keeps real `git`: the halt rests on the read-only check seeing the edit of a tracked file.
// Usefulness: a reviewer write in the replaced turn must halt the run even when the task-only turn
// restores it, so the follow-up never hides an edit from the read-only check.
test("a reviewer edit in the replaced turn halts the run even when the task-only turn restores it", async () => {
  const repo = await newRunRepo();
  const file = join(repo, "init.txt");
  const reviewer = recordingAdapter([
    ACCEPT,
    replaceConversation(async () => {
      await writeFile(file, "edited\n");
      return ACCEPT;
    }),
    async () => {
      await writeFile(file, "hello\n");
      return "OK";
    },
  ]);
  const agents = { fake1: recordingAdapter([]), fake2: reviewer };

  await workerTurn(repo, agents, INIT_OVERRIDES);
  await reviewerTurn(repo, agents);
  const halted = await reviewerTurn(repo, agents);

  expect(halted.exitCode).not.toBe(0);
  expect((await finishGated(repo)).exitCode).toBe(1);
});

// Usefulness: verifies requirement "the entries are read after the last child call of the
// dispatch" (issue #1024): a directory that the task-only turn leaves in the inherited temporary
// directory is reported, so a read before that turn cannot miss it.
test("a directory that the task-only turn leaves in the inherited temporary directory is reported", async () => {
  const repo = await newCleanRepo();
  const temp = await mkdtemp(join(tmpdir(), "first-turn-inherited-"));
  try {
    const reviewer = recordingAdapter([
      ACCEPT,
      replaceConversation(ACCEPT),
      async () => {
        await mkdir(join(temp, "m54-3db54ca8"));
        return "OK";
      },
    ]);
    const agents = { fake1: recordingAdapter([]), fake2: reviewer };

    await workerTurn(repo, agents, INIT_OVERRIDES);
    await reviewerTurn(repo, agents);
    for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, temp);
    const second = await reviewerTurn(repo, agents);

    expect(second.exitCode).toBe(0);
    expect(second.payload.inheritedTmpdirEntries).toEqual(["m54-3db54ca8"]);
  } finally {
    vi.unstubAllEnvs();
    await removePath(temp);
  }
});

// Usefulness: a failed task-only turn must not count as delivery or as an accept, so the run cannot
// finish on a verdict from a conversation without the task, and the next turn sends the task.
test("a failed task-only turn is no accept and the next reviewer turn sends the init task", async () => {
  const repo = await newCleanRepo();
  const reviewer = recordingAdapter([
    ACCEPT,
    replaceConversation(ACCEPT),
    () => {
      throw new Error("task turn failed");
    },
  ]);
  const agents = { fake1: recordingAdapter([]), fake2: reviewer };

  await workerTurn(repo, agents, INIT_OVERRIDES);
  await reviewerTurn(repo, agents);
  const failed = await reviewerTurn(repo, agents);

  expect(failed.payload.status).toBe("error");
  expect((await finishGated(repo)).exitCode).toBe(1);

  await reviewerTurn(repo, agents);
  const retry = reviewer.recorded.at(-1);
  expect(retry.incomingSessionId).toBe("replacement");
  expect(retry.prompt).toContain(TASK_BLOCK);
});

const CLASS_MARKS = ["transient", "refusal", "refusedModel", "errorKind", "quotaExhausted"];
const classMarks = (payload) =>
  Object.fromEntries(CLASS_MARKS.filter((key) => key in payload).map((key) => [key, payload[key]]));

// Dispatches one reviewer turn and returns its envelope with the runtime result of its transcript.
const transcribedReviewerTurn = async (repo, agents) => {
  const path = join(statePaths({ cwd: repo }).stateDir, "task-turn.jsonl");
  const { payload } = await reviewerTurn(repo, agents, ["--transcript", path]);
  const events = (await readFile(path, "utf8")).trim().split("\n").map(JSON.parse);
  return { payload, result: events.find((event) => event.type === "result").result };
};

// Usefulness: verifies #2589: a task-only turn that times out reports `timedOut` in its runtime
// result and keeps the error text that names the failed turn, which no review turn timeout covers.
test("a timed-out task-only turn reports timedOut and keeps the task turn error", async () => {
  const repo = await newCleanRepo();
  const reviewer = recordingAdapter([
    ACCEPT,
    replaceConversation(ACCEPT),
    () => {
      throw Object.assign(new Error("turn failed"), { timedOut: true });
    },
  ]);
  const agents = { fake1: recordingAdapter([]), fake2: reviewer };

  await workerTurn(repo, agents, INIT_OVERRIDES);
  await reviewerTurn(repo, agents);
  const { payload, result } = await transcribedReviewerTurn(repo, agents);

  const error = "the task turn in the new conversation failed: turn failed";
  expect(result).toMatchObject({ status: "error", timedOut: true, error });
  expect(payload).toMatchObject({ status: "error", error });
});

// Usefulness: verifies #2561: a failed task-only turn keeps each class mark of its first error, as a
// failed review turn does, so the parent can tell a quota stop or a refusal from a plain failure.
test.each([
  ["a transient", { transient: "capacity" }],
  ["a refusal", { refusal: "provider-safety" }],
  ["a refused model", { refusedModel: "example-model" }],
  ["a context limit", { errorKind: "context-limit" }],
  ["a quota stop", { quotaExhausted: true }],
  ["no", {}],
])("a failed task-only turn with %s mark gives the envelope of a review turn", async (_, mark) => {
  const fail = () => {
    throw Object.assign(new Error("turn failed"), mark);
  };
  const failedReviewTurn = async (replies) => {
    const repo = await newCleanRepo();
    const agents = { fake1: recordingAdapter([]), fake2: recordingAdapter([ACCEPT, ...replies]) };
    await workerTurn(repo, agents, INIT_OVERRIDES);
    await reviewerTurn(repo, agents);
    return transcribedReviewerTurn(repo, agents);
  };

  // A resumed review turn that fails at the context limit is rerun once, so the rerun fails too.
  const review = await failedReviewTurn([fail, fail]);
  const task = await failedReviewTurn([replaceConversation(ACCEPT), fail]);

  expect(classMarks(review.payload)).toStrictEqual(mark);
  expect(classMarks(task.payload)).toStrictEqual(mark);
  expect(task.payload.error).toBe("the task turn in the new conversation failed: turn failed");
  // #2589: a failure that is no timeout carries no `timedOut`.
  expect(task.result).not.toHaveProperty("timedOut");
});

// Usefulness: a verdict counts toward a finish only when the conversation that gave it had the
// task. A second replacement during the task-only turn leaves the verdict with a conversation
// that never got the task, while the task is recorded for the new conversation and not repeated.
test("a verdict from a conversation that the task-only turn replaced never counts and the task is not repeated", async () => {
  const repo = await newCleanRepo();
  const moveTo = (id, reply) => (state) => {
    state.sessionId = id;
    state.conversationReplaced = true;
    return reply;
  };
  const reviewer = recordingAdapter([
    ACCEPT,
    moveTo("conversation-a", ACCEPT),
    moveTo("conversation-b", "OK"),
    ACCEPT,
  ]);
  const agents = { fake1: recordingAdapter([]), fake2: reviewer };

  await workerTurn(repo, agents, INIT_OVERRIDES);
  await reviewerTurn(repo, agents);
  const moved = await reviewerTurn(repo, agents);

  expect(moved.payload.status).toBe("error");
  expect((await finishGated(repo)).exitCode).toBe(1);

  await reviewerTurn(repo, agents);
  const next = reviewer.recorded.at(-1);
  expect(next.incomingSessionId).toBe("conversation-b");
  expect(next.prompt).not.toContain("Fix the flaky test.");
});

// Usefulness: a canceled task-only turn counts as delivered, as for any turn that carried the task
// (#826), so the resumed turn never gives the same conversation the task twice.
test("a cancel in the task-only turn does not make the next reviewer turn resend the init task", async () => {
  const repo = await newCleanRepo();
  const reviewer = recordingAdapter([ACCEPT, replaceConversation(ACCEPT), cancelTurn, ACCEPT]);
  const agents = { fake1: recordingAdapter([]), fake2: reviewer };

  await workerTurn(repo, agents, INIT_OVERRIDES);
  await reviewerTurn(repo, agents);
  expect((await reviewerTurn(repo, agents)).exitCode).toBe(130);
  expect((await reviewerTurn(repo, agents, ["--resume-interrupted"])).exitCode).toBe(0);

  const prompts = reviewer.recorded.map((call) => call.prompt);
  expect(prompts[2]).toContain(TASK_BLOCK);
  expect(reviewer.recorded[3].incomingSessionId).toBe("replacement");
  expect(prompts[3]).not.toContain("Fix the flaky test.");
});

// Usefulness: verifies #2139 and #2668 — a turn after a canceled replacement resumes the session with full rules.
test("a reviewer turn after a canceled replacement carries the full rules and re-read rule", async () => {
  const repo = await newCleanRepo();
  const reviewer = recordingAdapter([ACCEPT, replaceConversation(ACCEPT), cancelTurn, ACCEPT]);
  const agents = { fake1: recordingAdapter([]), fake2: reviewer };

  await workerTurn(repo, agents, INIT_OVERRIDES);
  await reviewerTurn(repo, agents);
  expect((await reviewerTurn(repo, agents)).exitCode).toBe(130);
  expect((await reviewerTurn(repo, agents, ["--resume-interrupted"])).exitCode).toBe(0);

  const resumed = reviewer.recorded.at(-1);
  expect(resumed.incomingSessionId).toBe("replacement");
  expect(resumed.prompt).toContain(RESUMED_RULE);
  expect(resumed.prompt).toContain("Review scope, in addition to the task below:");
  expect(resumed.prompt).not.toContain("The first-turn rules still hold.");
});

// Usefulness: a state file from before the task record, or one with a bad value, must not crash a
// dispatch. The record then reads as unsent, so the reviewer conversation gets the task once.
test("a state with no task record or a malformed one reads as unsent and records the delivery", async () => {
  const repo = await newCleanRepo();
  const reviewer = recordingAdapter([]);
  const agents = { fake1: recordingAdapter([]), fake2: reviewer };
  await workerTurn(repo, agents, INIT_OVERRIDES);
  await reviewerTurn(repo, agents);

  const { stateFile } = statePaths({ cwd: repo });
  for (const value of [undefined, 42]) {
    const state = JSON.parse(await readFile(stateFile, "utf8"));
    if (value === undefined) delete state.roles.reviewer.taskSentTo;
    else state.roles.reviewer.taskSentTo = value;
    await writeFile(stateFile, JSON.stringify(state));
    expect((await reviewerTurn(repo, agents)).exitCode).toBe(0);
    expect((await reviewerTurn(repo, agents)).exitCode).toBe(0);
  }

  const has = reviewer.recorded.map((call) => call.prompt.includes("Fix the flaky test."));
  expect(has).toEqual([true, true, false, true, false]);
});

// Usefulness: a reviewer turn that carries the task and runs in a replacement conversation delivers
// the task to that conversation, so the next turn must not send it again.
test("two consecutive reviewer replacements deliver the init task once per conversation", async () => {
  const repo = await newCleanRepo();
  const replaceWith = (id) => (state) => {
    state.sessionId = id;
    state.conversationReplaced = true;
    return ACCEPT;
  };
  const reviewer = recordingAdapter([
    ACCEPT,
    replaceWith("replacement-1"),
    replaceWith("replacement-2"),
  ]);
  const agents = { fake1: recordingAdapter([]), fake2: reviewer };

  await workerTurn(repo, agents, INIT_OVERRIDES);
  for (let turn = 0; turn < 5; turn += 1) {
    await reviewerTurn(repo, agents);
  }

  const has = reviewer.recorded.map((call) => call.prompt.includes("Fix the flaky test."));
  // The task-only turn after turn 2 carries the task into replacement-1 and runs in replacement-2.
  expect(has).toEqual([true, false, true, false, false, false]);
});

// Usefulness: the worker follows the same rule as the reviewer. A task-carrying resumed turn that
// runs in a second replacement delivers the task there, so the preamble-only turn leaves it out.
test("a worker turn that carries the init task into a replacement conversation does not repeat it", async () => {
  const repo = await newCleanRepo();
  const controller = new AbortController();
  const worker = recordingAdapter([
    REPORT,
    (state) => {
      state.sessionId = "replacement-1";
      state.conversationReplaced = true;
      controller.abort(); // ends the dispatch before the preamble-only turn
      return REPORT;
    },
    (state) => {
      state.sessionId = "replacement-2";
      state.conversationReplaced = true;
      return REPORT;
    },
  ]);
  const agents = { fake1: worker, fake2: recordingAdapter([]) };

  await workerTurn(repo, agents, INIT_OVERRIDES);
  const canceled = await executeRoleCommand(withRepo(dispatchArgv(), repo), {
    agents,
    stdin: stdinPrompt,
    signal: controller.signal,
  });
  expect(canceled.exitCode).toBe(130);
  await workerTurn(repo, agents, ["--resume-interrupted"]);
  await workerTurn(repo, agents);

  const has = worker.recorded.map((call) => call.prompt.includes("Fix the flaky test."));
  // Calls: init, replaced turn, task-carrying resume that replaces again, preamble-only, later turn.
  expect(worker.recorded).toHaveLength(5);
  expect(has).toEqual([true, false, true, false, false]);
});

// How each cancel timing ends the armed turn. `lookup` runs in the adapter lookup, before the
// adapter call, and `run` runs in the adapter call. A null lookup result refuses the turn.
const CANCEL_TIMINGS = {
  "a cancel before the adapter call": { lookup: "cancel", sent: false },
  "a cancel during the adapter call": { run: "cancel", sent: true },
  "a cancel before the process that takes the prompt": {
    run: "cancel",
    unsent: true,
    sent: false,
  },
  "a refusal before the adapter call and a cancel in the reads that follow": {
    lookup: "refuse",
    sent: false,
  },
};

// Cancels inside the first temporary directory read after the adapter lookup refused the turn, and
// records that the signal was live when the read started.
const cancelInReadAfterRefusal = (events, controller) => {
  tmpdirRead.hook = () => {
    if (!events.includes("refused") || controller.signal.aborted) return;
    events.push("read started with a live signal");
    controller.abort();
    events.push("canceled inside the read");
  };
};
const CANCELED_IN_READ = ["refused", "read started with a live signal", "canceled inside the read"];

const canceledError = () => Object.assign(new Error("canceled."), { isCanceled: true });

// Usefulness: verifies #2644: a canceled dispatch records the init task as sent only when its
// prompt reached the adapter call. The startup-file and task-only cancel tests cover neither a
// cancel nor a refusal before that call. A cancel that the adapter marks `promptNotSent` sent no
// prompt either (#2818), so it also adds no prompt bytes.
test.each(
  ["worker", "reviewer"].flatMap((role) =>
    Object.entries(CANCEL_TIMINGS).map(([timing, spec]) => [role, timing, spec]),
  ),
)("a %s dispatch with %s", async (role, _timing, { lookup, run, unsent, sent }) => {
  const repo = await newCleanRepo();
  const controller = new AbortController();
  const prompts = [];
  const events = [];
  let armed = false;
  const adapter = {
    // As on a first OpenCode turn, the runtime then counts the prompt before the call.
    privateTmpdir: unsent === true,
    async run(state, prompt) {
      prompts.push(prompt);
      if (armed && run === "cancel") {
        controller.abort();
        throw Object.assign(canceledError(), unsent && { promptNotSent: true });
      }
      state.sessionId ??= "sess-1";
      return role === "worker" ? REPORT : ACCEPT;
    },
  };
  const other = recordingAdapter([]);
  const key = role === "worker" ? "fake1" : "fake2";
  const agents = {
    fake1: other,
    fake2: other,
    get [key]() {
      if (armed && lookup === "cancel") {
        controller.abort();
        throw canceledError();
      }
      if (armed && lookup === "refuse") {
        events.push("refused");
        return undefined;
      }
      return adapter;
    },
  };
  const turn = role === "worker" ? workerTurn : reviewerTurn;
  await workerTurn(repo, agents, INIT_OVERRIDES);
  if (role === "reviewer") await reviewerTurn(repo, agents);
  // The role holds a session that has not received the task, and a worker owes the full rules.
  const { stateFile } = statePaths({ cwd: repo });
  const state = JSON.parse(await readFile(stateFile, "utf8"));
  delete state.roles[role].taskSentTo;
  if (role === "worker") state.roles.worker.pendingFullRules = true;
  await writeFile(stateFile, JSON.stringify(state));

  armed = true;
  cancelInReadAfterRefusal(events, controller);
  const canceled = await executeRoleCommand(withRepo(dispatchArgv([], role), repo), {
    agents,
    stdin: stdinPrompt,
    signal: controller.signal,
  });
  expect(canceled.exitCode).toBe(130);
  expect(events).toEqual(lookup === "refuse" ? CANCELED_IN_READ : []);
  armed = false;
  tmpdirRead.hook = null;
  const after = JSON.parse(await readFile(stateFile, "utf8"));
  expect(after.roles[role].taskSentTo).toBe(sent ? "sess-1" : undefined);
  if (!sent) {
    expect(after.roles[role].sessionPromptBytes).toBe(state.roles[role].sessionPromptBytes);
  }

  const calls = prompts.length;
  await turn(repo, agents, ["--resume-interrupted"]);
  expect(prompts).toHaveLength(calls + 1);
  expect(prompts.at(-1).includes(TASK_BLOCK)).toBe(!sent);
});
