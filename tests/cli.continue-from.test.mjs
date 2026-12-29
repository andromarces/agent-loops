import { spawn } from "node:child_process";
import { chmod, copyFile, lstat, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, vi } from "vite-plus/test";

// Answers `git` from memory for the tests that switch it on (see `withContinueRepo`). Every other
// test, and every other command, reaches the real `execa`.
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

// Answers the main work tree evidence of each worker turn from `mainTree.turns`, when a test sets
// it, so that test needs no linked work tree. With `turns` null, the mock calls the real reads.
const mainTree = vi.hoisted(() => ({ turns: null, turn: {} }));
vi.mock("../src/lib/evidence/main-work-tree-change.mjs", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    readMainWorkTree: async (cwd, options = {}) => {
      if (mainTree.turns === null) return real.readMainWorkTree(cwd, options);
      if (!options.since) return { root: cwd };
      mainTree.turn = mainTree.turns.shift() ?? {};
      return { root: cwd, fastForward: null };
    },
    diffMainWorkTree: (before, after) =>
      mainTree.turns === null
        ? real.diffMainWorkTree(before, after)
        : (mainTree.turn.changed ?? []),
    diffMainWorkTreeInTurn: (before, after, candidates, options) =>
      mainTree.turns === null
        ? real.diffMainWorkTreeInTurn(before, after, candidates, options)
        : [],
  };
});
vi.mock("../src/lib/evidence/main-work-tree-watch.mjs", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    startMainWorkTreeWatch: async (root, options) =>
      mainTree.turns === null
        ? real.startMainWorkTreeWatch(root, options)
        : { take: async () => ({ failed: false, candidates: [] }), stop: async () => {} },
  };
});

import { mainWorkTreeChangedFromData, transcriptAbortFromData } from "../src/batch/steps.mjs";
import { main, parseArgs } from "../src/cli.mjs";
import { readProcessCommands } from "../src/lib/process-ancestry.mjs";
import { sessionRecordsRoot } from "../src/lib/session-record.mjs";
import { continueAgents } from "./agent-doubles.mjs";
import { removePath, symlinkOrSkip } from "./fs-helpers.mjs";
import {
  CLEAN_REPO_HEAD,
  cleanRepoGit,
  createCleanRepoDir,
  createTempRepo,
  createWithContinueRepo,
} from "./git-helpers.mjs";
import { freePlanGh, prGateGh } from "./gh-doubles.mjs";
import { createPsShim } from "./process-helpers.mjs";
import { within } from "./wait-helpers.mjs";

// Every case starts with a fresh double, also after a case that fails before its cleanup.
afterEach(() => {
  gitDouble.answer = null;
  mainTree.turns = null;
});
import { createBarrierTest } from "./barrier-helpers.mjs";

// Every test body runs through a body barrier (issue #943)
const test = createBarrierTest();

const CLI = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));

// Stub the system sleep helper before the real CLI can spawn one. A POSIX stub records its run.
async function createSleepHelperStubs(marker) {
  const dir = await mkdtemp(join(tmpdir(), "sleep-helper-stubs-"));
  if (process.platform === "win32") {
    await copyFile(process.execPath, join(dir, "powershell.exe"));
    return dir;
  }
  for (const name of ["caffeinate", "systemd-inhibit"]) {
    const path = join(dir, name);
    await writeFile(path, `#!/bin/sh\nprintf ran > ${JSON.stringify(marker)}\nexit 0\n`);
    await chmod(path, 0o755);
  }
  return dir;
}

// True when the process-table read of the product works on this host and lists this process.
const processTableReadable = await readProcessCommands().then(
  (table) => table.some((entry) => entry.pid === process.pid),
  () => false,
);

const CONTINUE_BASE = [
  "--orchestrator",
  "codex",
  "--worker",
  "claude",
  "--reviewer",
  "agy",
  "--task",
  "long task",
  "--report-format",
  "json",
];

const jsonRecord = (value) => "```agent-loop-report\n" + JSON.stringify(value) + "\n```";

const WORKER_OK = jsonRecord({ conclusion: "worker ok", why: "ok", blockers: "none" });
const REVIEWER_OK = jsonRecord({
  conclusion: "reviewer ok",
  why: "ok",
  blockers: "none",
  checks: "t",
  verdict: "accept",
});
const ACCEPT_RECORD = jsonRecord({
  conclusion: "ok.",
  why: "ok.",
  blockers: "none.",
  checks: "t",
  verdict: "accept",
});
const REJECT_RECORD = jsonRecord({
  conclusion: "no.",
  why: "no.",
  blockers: "none.",
  checks: "t",
  verdict: "reject",
});

const CONTINUE_ROLES = ["--orchestrator", "codex", "--worker", "claude", "--reviewer", "agy"];

const FINISH = JSON.stringify({
  action: "finish",
  summary: { changed: "a", verified: "b", deferred: "c", notDone: "d", open: "e" },
});

const withContinueRepo = createWithContinueRepo(gitDouble);

// Each fake agent assigns a session id on its first call, as a real adapter does. It records the id
// that it held when the call arrived.
function sessionAgents(orchReplies, seen) {
  let orchCall = 0;
  const adapter = (name, reply) => ({
    async run(state, prompt) {
      seen[name].push({ sessionId: state.sessionId, prompt });
      state.sessionId ??= `${name}-session`;
      return reply(prompt);
    },
  });
  return {
    codex: adapter("codex", () => orchReplies[orchCall++]),
    // Parsed closing blocks, so these cases take no repair turn.
    claude: adapter("claude", () => WORKER_OK),
    agy: adapter("agy", () => REVIEWER_OK),
  };
}

// Usefulness: verifies --continue-from resumes the earlier orchestrator, worker,
// and reviewer sessions with a new step budget, and records the source (#362).
test("--continue-from resumes the earlier role sessions with a new budget", async () => {
  await withContinueRepo(async (repo, transcriptPath) => {
    const work = JSON.stringify({ action: "run_worker", prompt: "w" });
    const review = JSON.stringify({ action: "run_reviewer", prompt: "r" });
    const seen = { codex: [], claude: [], agy: [] };
    const first = sessionAgents([work, review, work], seen);
    await main(
      [
        ...CONTINUE_BASE,
        "--cwd",
        repo,
        "--max-steps",
        "2",
        "--timeout",
        "999",
        "--transcript",
        transcriptPath,
      ],
      first,
    );
    expect(process.exitCode).toBe(2);
    expect(seen.codex.map((call) => call.sessionId)).toEqual([
      null,
      "codex-session",
      "codex-session",
    ]);

    const second = { codex: [], claude: [], agy: [] };
    await main(
      [
        ...CONTINUE_BASE,
        "--cwd",
        repo,
        "--max-steps",
        "4",
        "--timeout",
        "7",
        "--continue-from",
        transcriptPath,
        "--transcript",
        transcriptPath,
      ],
      sessionAgents([review, work, FINISH], second),
    );

    expect(process.exitCode).toBe(0);
    expect(second.codex[0].sessionId).toBe("codex-session");
    expect(second.codex[0].prompt).toMatch(/continues an earlier run/i);
    expect(second.claude[0].prompt).toContain("This turn has a time limit of 7 seconds.");
    expect(second.claude[0].prompt).not.toContain("999 seconds");
    expect(second.claude[0].prompt).toContain("The first-turn rules still hold.");
    expect(second.agy[0].sessionId).toBe("agy-session");
    const transcript = JSON.parse(await readFile(transcriptPath, "utf8"));
    expect(transcript.options.continueFrom).toBe(transcriptPath);
    expect(transcript.options.maxSteps).toBe(4);
    expect(transcript.roles.worker.sessionId).toBe("claude-session");
  });
});

// Usefulness: verifies #2720: the transcript file carries the delivered state and the pending report
// follow-up into a continued run.
test("--continue-from keeps the delivered rules and the pending report follow-up", async () => {
  await withContinueRepo(async (repo, transcriptPath) => {
    const work = JSON.stringify({ action: "run_worker", prompt: "w" });
    const args = [...CONTINUE_BASE, "--cwd", repo, "--max-steps", "1"];
    args.push("--transcript", transcriptPath);
    const first = { codex: [], claude: [], agy: [] };
    const noRecord = sessionAgents([work, work], first);
    noRecord.claude = { run: async (state) => ((state.sessionId ??= "claude-session"), "none") };
    await main(args, noRecord);

    const second = { codex: [], claude: [], agy: [] };
    await main([...args, "--continue-from", transcriptPath], sessionAgents([work, work], second));

    expect(first.codex[1].prompt).toContain("gets one run_worker turn of the same role");
    expect(second.codex[0].prompt).not.toContain("You are the orchestrator in");
    expect(second.codex[1].prompt).toMatch(
      /^- Apply the rule sent earlier in this conversation for each of these fields:.*\breport\b/m,
    );
  });
});

// One orchestrator run to the step limit, then the orchestrator prompts of each later continuation.
// `transcript` names the file that a later run writes, or null for a run that writes none.
async function continuationRuns(repo, source) {
  const work = JSON.stringify({ action: "run_worker", prompt: "w" });
  const base = [...CONTINUE_BASE, "--cwd", repo, "--max-steps", "1"];
  await main(
    [...base, "--transcript", source],
    sessionAgents([work, work], { codex: [], claude: [], agy: [] }),
  );
  return async ({ from = source, transcript = null, task = null, agents = null } = {}) => {
    const seen = { codex: [], claude: [], agy: [] };
    const args = [...base, "--continue-from", from];
    if (transcript !== null) args.push("--transcript", transcript);
    if (task !== null) args[args.indexOf("--task") + 1] = task;
    await main(args, agents ?? sessionAgents([work, work], seen));
    return seen.codex[0]?.prompt ?? "";
  };
}

const FULL_PROMPT = "You are the orchestrator in";

// Usefulness: verifies #2720: a delivery record is used once. A resume that writes no transcript
// leaves the record in the source, so only a claim outside the file can spend it.
test("a second continuation from one transcript sends the full first prompt", async () => {
  await withContinueRepo(async (repo, transcriptPath) => {
    const resume = await continuationRuns(repo, transcriptPath);
    const source = await readFile(transcriptPath, "utf8");

    expect(await resume()).not.toContain(FULL_PROMPT);
    expect(await resume()).toContain(FULL_PROMPT);
    expect(await readFile(transcriptPath, "utf8")).toBe(source);
  });
});

// Usefulness: verifies #2720: a record that the run cannot spend is not used. A read-only folder
// blocks the removal on POSIX, and neither Windows nor root obeys that mode.
test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "a continuation that cannot spend the delivery record sends the full first prompt",
  async () => {
    await withContinueRepo(async (repo, transcriptPath) => {
      const resume = await continuationRuns(repo, transcriptPath);
      const claims = join(sessionRecordsRoot(), "delivery");
      await chmod(claims, 0o500);
      try {
        expect(await resume()).toContain(FULL_PROMPT);
      } finally {
        await chmod(claims, 0o700);
      }
    });
  },
);

// Usefulness: verifies #2720: a run that dies before it writes a transcript has spent the record.
test("a continuation that ends without a transcript spends the delivery record", async () => {
  await withContinueRepo(async (repo, transcriptPath) => {
    const resume = await continuationRuns(repo, transcriptPath);
    const killed = sessionAgents([], { codex: [], claude: [], agy: [] });
    killed.codex = {
      run: async () => {
        throw new Error("parent killed");
      },
    };

    await resume({ agents: killed });

    expect(await resume()).toContain(FULL_PROMPT);
  });
});

// Usefulness: verifies #2720: a later run that replaced the task voids the record of every
// transcript of the conversation. No short prompt then points to the replaced task.
test("an intervening run that changes the task voids the record of another transcript", async () => {
  await withContinueRepo(async (repo, transcriptPath) => {
    const resume = await continuationRuns(repo, transcriptPath);
    const second = join(dirname(transcriptPath), "second.json");
    await resume({ transcript: second });

    await resume({ task: "another task" });

    expect(await resume({ from: second })).toContain(FULL_PROMPT);
  });
});

const followUpRule = (role) =>
  `A ${role} result with \`report: null\` gets one run_${role} turn of the same role.`;
const NULL_REPORT_NOTE = "turn returned `report: null`";
const ABORT = JSON.stringify({ action: "abort", reason: "stop" });
const action = (name) => ({ type: "action", action: { action: name } });
const childResult = (role, report) => ({
  type: "result",
  role,
  result: { status: "ok", report },
});

// Writes one finished run to `source`, then drops the follow-up keys that main never wrote. With
// `events`, the file is the whole transcript shape of main: those events and no delivery record.
async function unrecordedTranscript(repo, source, events = null, keys = ["worker", "reviewer"]) {
  await continuationRuns(repo, source);
  const older = JSON.parse(await readFile(source, "utf8"));
  for (const role of keys) delete older.roles[role].followUp;
  if (events !== null) {
    older.events = events;
    delete older.roles.orchestrator.delivered;
  }
  await writeFile(source, JSON.stringify(older));
  return older;
}

// One continuation from `source`. Each step is a reply, or a function of the orchestrator state.
async function resumedPrompts(repo, source, steps, transcript = null) {
  const seen = { codex: [], claude: [], agy: [] };
  const agents = sessionAgents([], seen);
  let call = 0;
  agents.codex = {
    async run(state, prompt) {
      seen.codex.push({ prompt });
      state.sessionId ??= "codex-session";
      const step = steps[call++];
      return typeof step === "function" ? step(state) : step;
    },
  };
  const args = [...CONTINUE_BASE, "--cwd", repo, "--max-steps", "1", "--continue-from", source];
  if (transcript !== null) args.push("--transcript", transcript);
  await main(args, agents);
  return seen.codex.map((entry) => entry.prompt);
}

const followUpKeys = async (path) => {
  const { roles } = JSON.parse(await readFile(path, "utf8"));
  return ["worker", "reviewer"].map((role) => (role in roles ? roles[role].followUp : "no role"));
};

// Usefulness: verifies #2720: events do not prove the state of a transcript with no record. A null
// report with a valid follow-up and then a refused finish still gets the general rule.
test.each(["worker", "reviewer"])(
  "a transcript with no %s record after a refused finish resumes with the general rule",
  async (role) => {
    await withContinueRepo(async (repo, transcriptPath) => {
      await unrecordedTranscript(repo, transcriptPath, [
        action(`run_${role}`),
        childResult(role, null),
        action(`run_${role}`),
        childResult(role, { conclusion: "done" }),
        action("finish"),
        { type: "refusal", reason: "refused" },
      ]);

      const [first] = await resumedPrompts(repo, transcriptPath, [ABORT]);

      expect(first).toContain(FULL_PROMPT);
      expect(first).toContain(followUpRule(role));
    });
  },
);

// Usefulness: verifies #2720: an accepted worker dispatch with no result leaves no proof of a
// pending reviewer report, so the prompt names no earlier report.
test("an unrecorded reviewer null report before a worker dispatch takes no note", async () => {
  await withContinueRepo(async (repo, transcriptPath) => {
    await unrecordedTranscript(repo, transcriptPath, [
      action("run_reviewer"),
      childResult("reviewer", null),
      action("run_worker"),
    ]);

    const [first] = await resumedPrompts(repo, transcriptPath, [ABORT]);

    expect(first).toContain(followUpRule("worker"));
    expect(first).toContain(followUpRule("reviewer"));
    expect(first).toContain("credit the restated verdict only on an exact snapshot");
    expect(first).not.toContain(NULL_REPORT_NOTE);
    expect(first).not.toContain("returned this reviewed state");
  });
});

// Usefulness: verifies #2720: a delivery record proves no follow-up state, so a transcript with a
// record and a missing key gets the full prompt.
test.each([
  ["no follow-up key", ["worker", "reviewer"]],
  ["no worker key", ["worker"]],
  ["no reviewer key", ["reviewer"]],
])("a delivery record with %s sends the full prompt with the rule", async (_name, keys) => {
  await withContinueRepo(async (repo, transcriptPath) => {
    const older = await unrecordedTranscript(repo, transcriptPath, null, keys);
    expect(older.roles.orchestrator.delivered).toBeDefined();

    const [first] = await resumedPrompts(repo, transcriptPath, [ABORT]);

    expect(first).toContain(FULL_PROMPT);
    expect(first).toContain(followUpRule("worker"));
  });
});

// Usefulness: verifies #2720: the general rule is part of the instructions of the resumed run, so
// each refresh of those instructions carries it.
test.each([
  [
    "a compacted action repair",
    (state) => {
      state.conversationCompacted = true;
      return "not json";
    },
  ],
  [
    "a replaced action repair",
    (state) => {
      state.conversationReplaced = true;
      return "not json";
    },
  ],
  [
    "a context-limit restart",
    () => {
      throw Object.assign(new Error("too long"), { errorKind: "context-limit" });
    },
  ],
])("%s of an unrecorded continuation carries the general rule", async (_name, step) => {
  await withContinueRepo(async (repo, transcriptPath) => {
    await unrecordedTranscript(repo, transcriptPath, []);

    const prompts = await resumedPrompts(repo, transcriptPath, [step, ABORT, ABORT]);

    expect(prompts[1]).toContain(FULL_PROMPT);
    expect(prompts[1]).toContain(followUpRule("worker"));
    expect(prompts[1]).toContain(followUpRule("reviewer"));
  });
});

// Usefulness: verifies #2720: the state stays unknown until an accepted action. The rule changes the
// instructions digest, so the next continuation sends the full prompt once.
test("a follow-up state stays unknown until a continuation accepts an action", async () => {
  await withContinueRepo(async (repo, transcriptPath) => {
    await unrecordedTranscript(repo, transcriptPath, []);
    const [unaccepted, accepted, known] = ["a", "b", "c"].map((name) =>
      join(dirname(transcriptPath), `${name}.json`),
    );

    await resumedPrompts(repo, transcriptPath, ["none", "none"], unaccepted);
    expect(await followUpKeys(unaccepted)).toEqual([undefined, undefined]);

    const [second] = await resumedPrompts(repo, unaccepted, [ABORT], accepted);
    expect(second).toContain(FULL_PROMPT);
    expect(second).toContain(followUpRule("worker"));
    expect(await followUpKeys(accepted)).toEqual([null, null]);

    const [third] = await resumedPrompts(repo, accepted, [ABORT], known);
    expect(third).toContain(FULL_PROMPT);
    expect(third).not.toContain(followUpRule("worker"));

    const [fourth] = await resumedPrompts(repo, known, [ABORT]);
    expect(fourth).not.toContain(FULL_PROMPT);
  });
});

// Usefulness: verifies #2720: a fresh run states from its first transcript write that no null report
// is pending, and its first prompt holds no follow-up rule.
test("a fresh run records an empty follow-up state before its first turn", async () => {
  await withContinueRepo(async (repo, transcriptPath) => {
    let early = null;
    let first = null;
    const agents = sessionAgents([], { codex: [], claude: [], agy: [] });
    agents.codex = {
      async run(state, prompt) {
        state.sessionId ??= "codex-session";
        early ??= await followUpKeys(transcriptPath);
        first ??= prompt;
        return ABORT;
      },
    };

    await main([...CONTINUE_BASE, "--cwd", repo, "--transcript", transcriptPath], agents);

    expect(early).toEqual([null, null]);
    expect(first).not.toContain("`report: null` gets one");
  });
});

// Usefulness: verifies #2720: a pending report follow-up stays through a run that accepts no
// action. That run writes a new transcript, which holds no earlier result event.
test("a pending report follow-up survives a continuation with no accepted action", async () => {
  await withContinueRepo(async (repo, transcriptPath) => {
    const work = JSON.stringify({ action: "run_worker", prompt: "w" });
    const abort = JSON.stringify({ action: "abort", reason: "stop" });
    const base = [...CONTINUE_BASE, "--cwd", repo, "--max-steps", "1"];
    const noRecord = sessionAgents([work, work], { codex: [], claude: [], agy: [] });
    noRecord.claude = { run: async (state) => ((state.sessionId ??= "claude-session"), "none") };
    await main([...base, "--transcript", transcriptPath], noRecord);

    const middle = join(dirname(transcriptPath), "middle.json");
    await main(
      [...base, "--continue-from", transcriptPath, "--transcript", middle],
      sessionAgents(["none", "none"], { codex: [], claude: [], agy: [] }),
    );
    const last = { codex: [], claude: [], agy: [] };
    await main([...base, "--continue-from", middle], sessionAgents([abort], last));

    expect(last.codex[0].prompt).toContain("gets one run_worker turn of the same role");
  });
});

// Usefulness: verifies #2720: a dispatch of the other role drops the record in the written
// transcript, so the continued run states no follow-up.
test("a transcript drops the follow-up after a dispatch of the other role", async () => {
  await withContinueRepo(async (repo, transcriptPath) => {
    const work = JSON.stringify({ action: "run_worker", prompt: "w" });
    const review = JSON.stringify({ action: "run_reviewer", prompt: "r" });
    const abort = JSON.stringify({ action: "abort", reason: "stop" });
    const base = [...CONTINUE_BASE, "--cwd", repo, "--max-steps", "2"];
    const noRecord = sessionAgents([work, review, work], { codex: [], claude: [], agy: [] });
    noRecord.claude = { run: async (state) => ((state.sessionId ??= "claude-session"), "none") };
    await main([...base, "--transcript", transcriptPath], noRecord);
    const written = JSON.parse(await readFile(transcriptPath, "utf8"));

    const seen = { codex: [], claude: [], agy: [] };
    await main([...base, "--continue-from", transcriptPath], sessionAgents([abort], seen));

    expect(written.roles.worker.followUp).toBeNull();
    expect(seen.codex[0].prompt).not.toContain("turn returned `report: null`");
  });
});

// Usefulness: verifies a pre-assigned worker session id is in the transcript, with its unconfirmed
// mark, before the CLI runs. A parent killed during a first turn then leaves a record that
// --continue-from resumes after the ownership check (#564). No other test reads the transcript
// mid-turn.
test("a pre-assigned session id reaches the transcript before the turn and --continue-from restores it", async () => {
  await withContinueRepo(async (repo, transcriptPath) => {
    const work = JSON.stringify({ action: "run_worker", prompt: "w" });
    let midTurn = null;
    const agents = sessionAgents([work], { codex: [], claude: [], agy: [] });
    agents.claude = {
      async run(state, _prompt, options) {
        state.sessionUnconfirmed = true;
        await options.onSessionAssigned("pre-worker");
        midTurn = await readFile(transcriptPath, "utf8");
        throw new Error("parent killed");
      },
    };
    await main([...CONTINUE_BASE, "--cwd", repo, "--transcript", transcriptPath], agents);

    const record = JSON.parse(midTurn);
    expect(record.roles.worker).toMatchObject({
      sessionId: "pre-worker",
      sessionUnconfirmed: true,
    });
    expect(record.roles.reviewer.sessionId).toBeNull();

    // The mid-turn file is what a kill leaves behind.
    await writeFile(transcriptPath, midTurn);
    let resumed = null;
    const next = sessionAgents([work, FINISH], { codex: [], claude: [], agy: [] });
    next.claude = {
      async run(state) {
        resumed = { sessionId: state.sessionId, unconfirmed: state.sessionUnconfirmed };
        return WORKER_OK;
      },
    };
    await main(
      [
        ...CONTINUE_BASE,
        "--cwd",
        repo,
        "--continue-from",
        transcriptPath,
        "--transcript",
        transcriptPath,
      ],
      next,
    );
    expect(resumed).toEqual({ sessionId: "pre-worker", unconfirmed: true });
  });
});

// Timeout for a --continue-from test that calls main() twice with a real Git repo. Measured per
// continueAfterEdit test (seven tests), as setup / first main() / transcript edit / second main():
// - windows-latest, run 38161410038: 0.51-0.61 s / 3.0-5.2 s / 1-3 ms / 2.9-3.2 s.
// - Local Windows 11, five runs: 0.34-2.4 s / 1.8-10.0 s / 6-30 ms / 1.8-7.0 s.
// - ubuntu-latest, same run: 22-40 ms / 134-283 ms / 0-8 ms / 148-171 ms.
// - macos-latest, same run: 67-110 ms / 348-738 ms / 1 ms / 367-458 ms.
//
// Cause: a main() runs its git calls through execa one after another, and each call costs about
// 0.04-0.06 s on windows-latest. Run 38162688022 (timing patch, since removed): a second main() ran
// 37 git calls, 2.07-2.25 s of its 2.09-2.27 s. A first main() ran 37, 45 or 61 calls (2.05-3.69
// s). Per second main(): 10 rev-parse --show-toplevel (0.54-0.60 s), 8 status, 8 ls-files and 8
// rev-parse --verify (0.43-0.53 s each).
//
// Run 38205835481 (timing patch, since removed), seven tests, on the code after #760: first main()
// 1.73-3.23 s, second main() 1.73-2.02 s. A second main() runs 10 rev-parse --show-toplevel
// (0.45-0.54 s), 8 status, 8 ls-files and 8 rev-parse --verify (0.36-0.48 s each). A first main()
// runs 10, 12 or 16 show-toplevel calls. #760 left the count unchanged: each snapshot resolves its
// own root, and no change of this PR explains the lower timings. The fs calls take 0-7 ms per call
// name.
//
// Local macOS, git shim log of the test "resets when the transcript has no gate record" (#760): the
// second main() ran 37 git calls. The 10 show-toplevel calls were 8 snapshots, 1 transcript
// containment check and 1 local-files copy. The other 27 were 8 status, 8 ls-files, 8 rev-parse
// --verify, and 1 each of --is-inside-work-tree, worktree list and --git-common-dir.
//
// The tests keep real Git, so the timeout covers this cost. The slowest run above, plus setup,
// takes about 6 s on windows-latest and up to 20 s on a slow local Windows machine. So 30 s keeps a
// margin. The #744 timeout at 15028 ms (run 38115126864) did not reproduce in these runs.
const CONTINUE_AFTER_EDIT_TIMEOUT_MS = 30_000;

// Usefulness: verifies --continue-from refuses, before any turn, a claude session that a live
// process still holds (#647), through the real process table. No other CLI test starts a holder.
test(
  "--continue-from refuses a claude session that a live process holds",
  async (ctx) => {
    // A sandbox can deny the process table (ADR 0019: `ps` exits 127 with `operation not permitted`).
    // The read then fails, the check fails open, and the run exits 0. The test fails only when the
    // read works and the refusal is missing.
    if (!processTableReadable) {
      ctx.skip("The host process table cannot be read, so the check fails open here.");
    }
    const heldId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    await withContinueRepo(async (repo, transcriptPath) => {
      const work = JSON.stringify({ action: "run_worker", prompt: "w" });
      await main(
        [...CONTINUE_BASE, "--cwd", repo, "--transcript", transcriptPath],
        sessionAgents([work, FINISH], { codex: [], claude: [], agy: [] }),
      );
      const transcript = JSON.parse(await readFile(transcriptPath, "utf8"));
      transcript.roles.worker.sessionId = heldId;
      await writeFile(transcriptPath, JSON.stringify(transcript));
      // The holder passes the id through a session flag, as the adapter does.
      const holder = spawn(
        process.execPath,
        ["-e", "setTimeout(() => {}, 60000)", "--", "--resume", heldId],
        {
          stdio: "ignore",
        },
      );
      try {
        const seen = { codex: [], claude: [], agy: [] };
        await main(
          [...CONTINUE_BASE, "--cwd", repo, "--continue-from", transcriptPath],
          sessionAgents([FINISH], seen),
        );
        expect(process.exitCode).toBe(1);
        expect(seen.codex).toEqual([]);
      } finally {
        holder.kill("SIGKILL");
      }
    });
  },
  CONTINUE_AFTER_EDIT_TIMEOUT_MS,
);

// Usefulness: verifies the transcript carries the gate state across --continue-from through the CLI
// (#393). A reviewer accept from the first run satisfies --require-accept in the continued run on
// the unchanged tree. The continued run dispatches no reviewer.
test(
  "--continue-from restores the recorded reviewer accept on an unchanged tree",
  async () => {
    // The tree is unchanged, so `cleanRepoGit` answers every read and no `git` process runs.
    const repo = await createCleanRepoDir();
    gitDouble.answer = cleanRepoGit;
    // Outside the work tree: a transcript inside it is an untracked file that changes the tree.
    const transcriptDir = await mkdtemp(join(tmpdir(), "cli-test-gate-transcript-"));
    const transcriptPath = join(transcriptDir, "run.json");
    const origExitCode = process.exitCode;
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const accept = ACCEPT_RECORD;
      const reviewerCalls = [];
      const agents = (orchReplies, reviewerReply) => {
        let call = 0;
        return {
          codex: { run: async () => orchReplies[call++] },
          claude: { run: async () => WORKER_OK },
          agy: {
            run: async () => {
              reviewerCalls.push(reviewerReply);
              return reviewerReply;
            },
          },
        };
      };
      const args = [
        ...CONTINUE_BASE,
        "--cwd",
        repo,
        "--require-accept",
        "--transcript",
        transcriptPath,
      ];
      await main(
        args,
        agents(
          [
            JSON.stringify({ action: "run_worker", prompt: "w" }),
            JSON.stringify({ action: "run_reviewer", prompt: "r" }),
            FINISH,
          ],
          accept,
        ),
      );
      expect(process.exitCode).toBe(0);
      expect(reviewerCalls.length).toBe(1);

      await main([...args, "--continue-from", transcriptPath], agents([FINISH], accept));
      expect(process.exitCode).toBe(0);
      expect(reviewerCalls.length).toBe(1);
    } finally {
      process.exitCode = origExitCode;
      logSpy.mockRestore();
      gitDouble.answer = null;
      await removePath(repo);
      await removePath(transcriptDir);
    }
  },
  CONTINUE_AFTER_EDIT_TIMEOUT_MS,
);

// Usefulness: verifies an edited transcript cannot bypass --require-accept (#393 review). A forged
// `gate` record that claims an accept is ignored, because the restore reads only the reviewer and
// worker result events. The last reviewer turn here rejected.
test(
  "--continue-from ignores a forged gate record that claims an accept",
  async () => {
    const repo = await createCleanRepoDir();
    gitDouble.answer = cleanRepoGit;
    const transcriptDir = await mkdtemp(join(tmpdir(), "cli-test-gate-transcript-"));
    const transcriptPath = join(transcriptDir, "run.json");
    const origExitCode = process.exitCode;
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const reject = REJECT_RECORD;
      const accept = ACCEPT_RECORD;
      const reviewerReplies = [reject, accept];
      let reviewerCalls = 0;
      const agents = (orchReplies) => {
        let call = 0;
        return {
          codex: { run: async () => orchReplies[call++] },
          claude: { run: async () => WORKER_OK },
          agy: { run: async () => reviewerReplies[reviewerCalls++] },
        };
      };
      const args = [
        ...CONTINUE_BASE,
        "--cwd",
        repo,
        "--require-accept",
        "--transcript",
        transcriptPath,
      ];
      await main(
        args,
        agents([
          JSON.stringify({ action: "run_worker", prompt: "w" }),
          JSON.stringify({ action: "run_reviewer", prompt: "r" }),
          FINISH,
        ]),
      );
      expect(process.exitCode).toBe(1);

      const transcript = JSON.parse(await readFile(transcriptPath, "utf8"));
      const reviewed = transcript.events.findLast(
        (event) => event.type === "result" && event.role === "reviewer",
      ).result.reviewed;
      transcript.gate = {
        workerRan: true,
        reviewerRan: true,
        reviewerTurnDispatched: true,
        acceptedSinceWorker: true,
        lastReviewed: reviewed,
      };
      await writeFile(transcriptPath, JSON.stringify(transcript));

      await main(
        [...args, "--continue-from", transcriptPath],
        agents([FINISH, JSON.stringify({ action: "run_reviewer", prompt: "r" }), FINISH]),
      );
      expect(process.exitCode).toBe(0);
      expect(reviewerCalls).toBe(2);
    } finally {
      process.exitCode = origExitCode;
      logSpy.mockRestore();
      errSpy.mockRestore();
      gitDouble.answer = null;
      await removePath(repo);
      await removePath(transcriptDir);
    }
  },
  CONTINUE_AFTER_EDIT_TIMEOUT_MS,
);

const GATE_ACCEPT = ACCEPT_RECORD;

const GATE_REJECT = REJECT_RECORD;

const RUN_WORKER = JSON.stringify({ action: "run_worker", prompt: "w" });

const RUN_REVIEWER = JSON.stringify({ action: "run_reviewer", prompt: "r" });

// Runs a first headless run that records a reviewed accept, lets `mutate` edit its gate record, then
// continues with `extra` and a finish. Returns the continuation exit code and stderr.
async function continueWithEditedRecord({ extra, gh, replies, mutate }) {
  const repo = await createCleanRepoDir();
  gitDouble.answer = cleanRepoGit;
  const transcriptDir = await mkdtemp(join(tmpdir(), "cli-test-gate-transcript-"));
  const transcriptPath = join(transcriptDir, "run.json");
  const origExitCode = process.exitCode;
  const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const agents = (orchReplies) => {
      let call = 0;
      return {
        codex: { run: async () => orchReplies[call++] },
        claude: { run: async () => WORKER_OK },
        agy: { run: async () => GATE_ACCEPT },
      };
    };
    const args = [...CONTINUE_BASE, "--cwd", repo, "--transcript", transcriptPath];
    await main(args, agents([RUN_WORKER, RUN_REVIEWER, FINISH]));
    expect(process.exitCode).toBe(0);
    const transcript = JSON.parse(await readFile(transcriptPath, "utf8"));
    const record = transcript.events.at(-1);
    expect(record.type).toBe("gate");
    mutate(record);
    await writeFile(transcriptPath, JSON.stringify(transcript));
    await main([...args, "--continue-from", transcriptPath, ...extra], agents(replies), { gh });
    return { exitCode: process.exitCode, stderr: errSpy.mock.calls.flat().join("\n") };
  } finally {
    process.exitCode = origExitCode;
    logSpy.mockRestore();
    errSpy.mockRestore();
    gitDouble.answer = null;
    await removePath(repo);
    await removePath(transcriptDir);
  }
}

// Usefulness: verifies a gate record written before `workerAfterReview` existed restores its
// accepted review, so a continuation passes both PR finish gates (#1509).
test.each([
  ["--compare-head", ["--compare-head", "42"], () => freePlanGh(CLEAN_REPO_HEAD)],
  ["--require-ci", ["--require-ci", "42"], () => prGateGh(CLEAN_REPO_HEAD)],
])(
  "--continue-from restores a legacy gate record for %s",
  async (_name, extra, makeGh) => {
    const { exitCode } = await continueWithEditedRecord({
      extra,
      gh: makeGh(),
      replies: [FINISH],
      mutate: (record) => {
        delete record.workerAfterReview;
      },
    });
    expect(exitCode).toBe(0);
  },
  CONTINUE_AFTER_EDIT_TIMEOUT_MS,
);

// Usefulness: verifies a present `workerAfterReview` value that is not the replayed boolean still
// fails closed, so the legacy exception covers an absent field only (#1509).
test(
  "--continue-from rejects a gate record with a malformed workerAfterReview",
  async () => {
    const { exitCode, stderr } = await continueWithEditedRecord({
      extra: ["--compare-head", "42"],
      gh: freePlanGh(CLEAN_REPO_HEAD),
      replies: [FINISH, FINISH],
      mutate: (record) => {
        record.workerAfterReview = "true";
      },
    });
    expect(exitCode).toBe(1);
    expect(stderr).toContain("the latest reviewer turn has no reviewed state");
  },
  CONTINUE_AFTER_EDIT_TIMEOUT_MS,
);

// Runs a --require-accept headless run whose reviewer replies come from `reviewerReplies`. It lets
// `tamper(transcript)` edit the written transcript. It then continues the run with a finish that
// the gate refuses unless it restored an accept. It returns the reviewer calls of the continuation
// and the exit code. The transcript sits outside the work tree, so the tree stays unchanged.
async function continueAfterEdit({ firstOrch, reviewerReplies, tamper }) {
  const repo = await createCleanRepoDir();
  gitDouble.answer = cleanRepoGit;
  const transcriptDir = await mkdtemp(join(tmpdir(), "cli-test-gate-transcript-"));
  const transcriptPath = join(transcriptDir, "run.json");
  const origExitCode = process.exitCode;
  const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    let reviewerCalls = 0;
    const agents = (orchReplies) => {
      let call = 0;
      return {
        codex: { run: async () => orchReplies[call++] },
        claude: { run: async () => WORKER_OK },
        agy: { run: async () => reviewerReplies[reviewerCalls++] ?? GATE_ACCEPT },
      };
    };
    const args = [
      ...CONTINUE_BASE,
      "--cwd",
      repo,
      "--require-accept",
      "--transcript",
      transcriptPath,
    ];
    await main(args, agents(firstOrch));
    const transcript = JSON.parse(await readFile(transcriptPath, "utf8"));
    tamper(transcript);
    await writeFile(transcriptPath, JSON.stringify(transcript));
    const before = reviewerCalls;
    await main(
      [...args, "--continue-from", transcriptPath],
      agents([FINISH, RUN_REVIEWER, FINISH]),
    );
    return { exitCode: process.exitCode, reviewerCalls: reviewerCalls - before };
  } finally {
    process.exitCode = origExitCode;
    logSpy.mockRestore();
    errSpy.mockRestore();
    gitDouble.answer = null;
    await removePath(repo);
    await removePath(transcriptDir);
  }
}

const ACCEPTED_RUN = [RUN_WORKER, RUN_REVIEWER, FINISH];

// Usefulness: verifies an incomplete later turn cancels the restore (#393 review). A worker turn
// that started after the accept and never returned a result, such as a canceled or failed turn, can
// have changed the tree. The continuation then needs a new reviewer turn.
test(
  "--continue-from resets when a worker invocation follows the accepted review",
  async () => {
    const { exitCode, reviewerCalls } = await continueAfterEdit({
      firstOrch: ACCEPTED_RUN,
      reviewerReplies: [GATE_ACCEPT],
      tamper: (transcript) => {
        const gate = transcript.events.pop();
        transcript.events.push({ type: "invocation", role: "worker", status: "error" }, gate);
      },
    });
    expect(exitCode).toBe(0);
    expect(reviewerCalls).toBe(1);
  },
  CONTINUE_AFTER_EDIT_TIMEOUT_MS,
);

// Usefulness: verifies a transcript whose later reviewer result was deleted does not restore the
// earlier accept (#393 review). The recorded result count no longer matches the events.
test(
  "--continue-from resets when a result event was deleted",
  async () => {
    const { exitCode, reviewerCalls } = await continueAfterEdit({
      firstOrch: [RUN_WORKER, RUN_REVIEWER, RUN_REVIEWER, FINISH, FINISH],
      reviewerReplies: [GATE_ACCEPT, GATE_REJECT],
      tamper: (transcript) => {
        const last = transcript.events.findLastIndex((event) => event.type === "result");
        transcript.events.splice(last, 1);
      },
    });
    expect(exitCode).toBe(0);
    expect(reviewerCalls).toBe(1);
  },
  CONTINUE_AFTER_EDIT_TIMEOUT_MS,
);

// Usefulness: verifies an earlier result event with an unknown role resets (#393 review). The
// replay accepts only `worker` and `reviewer` result events. The edit cannot hide the worker turn
// that makes a reviewer reject count as a review of work.
test(
  "--continue-from resets when an earlier result event has a malformed role",
  async () => {
    const { exitCode, reviewerCalls } = await continueAfterEdit({
      firstOrch: [RUN_WORKER, RUN_REVIEWER, FINISH, FINISH],
      reviewerReplies: [GATE_REJECT],
      tamper: (transcript) => {
        transcript.events.find((event) => event.type === "result" && event.role === "worker").role =
          "wrk";
      },
    });
    expect(exitCode).toBe(0);
    expect(reviewerCalls).toBe(1);
  },
  CONTINUE_AFTER_EDIT_TIMEOUT_MS,
);

// Usefulness: verifies reordered reviewer results cannot let an obsolete accept replace the latest
// rejection (#393 review). The replay in file order ends on the rewritten accept. That differs from
// the state that the run recorded, so the gate resets.
test(
  "--continue-from resets when reviewer results were reordered",
  async () => {
    const { exitCode, reviewerCalls } = await continueAfterEdit({
      firstOrch: [RUN_WORKER, RUN_REVIEWER, RUN_REVIEWER, FINISH, FINISH],
      reviewerReplies: [GATE_ACCEPT, GATE_REJECT],
      tamper: (transcript) => {
        const at = transcript.events.flatMap((event, i) =>
          event.type === "result" && event.role === "reviewer" ? [i] : [],
        );
        const [a, b] = at;
        [transcript.events[a], transcript.events[b]] = [transcript.events[b], transcript.events[a]];
      },
    });
    expect(exitCode).toBe(0);
    expect(reviewerCalls).toBe(1);
  },
  CONTINUE_AFTER_EDIT_TIMEOUT_MS,
);

// Usefulness: verifies a transcript with no gate record resets (#393 review), as every transcript
// did before the restore existed. This holds even when its events end on a reviewer accept.
test(
  "--continue-from resets when the transcript has no gate record",
  async () => {
    const { exitCode, reviewerCalls } = await continueAfterEdit({
      firstOrch: ACCEPTED_RUN,
      reviewerReplies: [GATE_ACCEPT],
      tamper: (transcript) => {
        transcript.events = transcript.events.filter((event) => event.type !== "gate");
      },
    });
    expect(exitCode).toBe(0);
    expect(reviewerCalls).toBe(1);
  },
  CONTINUE_AFTER_EDIT_TIMEOUT_MS,
);

// Runs continueAfterEdit with `edit` applied to the last reviewer result event.
async function continueAfterResultEdit(edit) {
  return continueAfterEdit({
    firstOrch: ACCEPTED_RUN,
    reviewerReplies: [GATE_ACCEPT],
    tamper: (transcript) => {
      edit(transcript.events.findLast((e) => e.type === "result" && e.role === "reviewer").result);
    },
  });
}

// Usefulness: verifies a null reviewer response in the events the restore reads resets instead
// of aborting the run (#393 review). One edit per test keeps each inside the test timeout (#556).
test(
  "--continue-from resets, and does not abort, on a null reviewer response",
  async () => {
    const { exitCode, reviewerCalls } = await continueAfterResultEdit((result) => {
      result.response = null;
    });
    expect(exitCode).toBe(0);
    expect(reviewerCalls).toBe(1);
  },
  CONTINUE_AFTER_EDIT_TIMEOUT_MS,
);

// Usefulness: verifies a reviewed head that is not a string resets instead of aborting the run
// (#393 review). Separate from the null-response case so each fits the test timeout (#556).
test(
  "--continue-from resets, and does not abort, on a non-string reviewed head",
  async () => {
    const { exitCode, reviewerCalls } = await continueAfterResultEdit((result) => {
      result.reviewed.head = { not: "a head" };
    });
    expect(exitCode).toBe(0);
    expect(reviewerCalls).toBe(1);
  },
  CONTINUE_AFTER_EDIT_TIMEOUT_MS,
);

// Usefulness: verifies a changed role kind or model is refused before any turn runs (#362). The
// refusal leaves the earlier transcript unchanged, even when --transcript names the same file.
test("--continue-from refuses a changed role and keeps the transcript", async () => {
  await withContinueRepo(async (repo, transcriptPath, errorSpy) => {
    const seen = { codex: [], claude: [], agy: [] };
    const work = JSON.stringify({ action: "run_worker", prompt: "w" });
    await main(
      [...CONTINUE_BASE, "--cwd", repo, "--max-steps", "1", "--transcript", transcriptPath],
      sessionAgents([work, work], seen),
    );
    const before = await readFile(transcriptPath, "utf8");

    const calls = { codex: [], claude: [], agy: [] };
    const changed = [
      [
        ["--orchestrator", "codex", "--worker", "claude", "--reviewer", "codex"],
        "reviewer was agy in the earlier run, not codex",
      ],
      [
        [...CONTINUE_ROLES, "--worker-model", "opus"],
        'worker model was (omitted) in the earlier run, not "opus"',
      ],
    ];
    for (const [roleArgs, message] of changed) {
      errorSpy.mockClear();
      await main(
        [
          ...roleArgs,
          "--task",
          "long task",
          "--cwd",
          repo,
          "--continue-from",
          transcriptPath,
          "--transcript",
          transcriptPath,
        ],
        sessionAgents([FINISH], calls),
      );
      expect(process.exitCode).toBe(1);
      expect(errorSpy.mock.calls.flat().join("\n")).toContain(message);
    }
    expect(calls.codex).toEqual([]);
    expect(await readFile(transcriptPath, "utf8")).toBe(before);
  });
});

// Usefulness: verifies a CLI default that resolves to another model than the earlier run recorded
// is refused before any turn (#394). The refusal leaves the transcript unchanged. An unchanged
// model continues.
test("--continue-from refuses a changed resolved model and keeps the transcript", async () => {
  await withContinueRepo(async (repo, transcriptPath, errorSpy) => {
    const work = JSON.stringify({ action: "run_worker", prompt: "w" });
    const reporting = (model, seen) => {
      const agents = sessionAgents([work, FINISH], seen);
      const run = agents.claude.run;
      agents.claude.run = async (state, prompt, options) => {
        state.resolvedModel = model;
        state.initModel = model;
        return run(state, prompt, options);
      };
      return agents;
    };
    await main(
      [...CONTINUE_BASE, "--cwd", repo, "--max-steps", "1", "--transcript", transcriptPath],
      reporting("model-1", { codex: [], claude: [], agy: [] }),
    );
    const before = await readFile(transcriptPath, "utf8");
    expect(JSON.parse(before).roles.worker.resolvedModel).toBe("model-1");

    const args = [
      ...CONTINUE_BASE,
      "--cwd",
      repo,
      "--continue-from",
      transcriptPath,
      "--transcript",
      transcriptPath,
    ];
    const changed = { codex: [], claude: [], agy: [] };
    await main(args, reporting("model-2", changed));
    expect(process.exitCode).toBe(1);
    expect(errorSpy.mock.calls.flat().join("\n")).toContain(
      'worker resolved to "model-1" in the earlier run, not "model-2"',
    );
    expect(changed.codex).toEqual([]);
    expect(await readFile(transcriptPath, "utf8")).toBe(before);

    process.exitCode = undefined;
    await main(args, reporting("model-1", { codex: [], claude: [], agy: [] }));
    expect(process.exitCode).toBe(0);
    expect(JSON.parse(await readFile(transcriptPath, "utf8")).roles.worker.resolvedModel).toBe(
      "model-1",
    );
  });
});

// Runs a first headless run that stops on the step limit. It then records a resolved model for the
// worker in its transcript, as a Claude or Copilot turn does. `fn(repo, transcriptPath, errorSpy)`
// then continues the run. `git` is answered from memory unless `realGit` is set, for a test that
// asserts a real work tree change.
async function withRecordedModel(fn, recordedModel = "model-1", realGit = false) {
  const repo = realGit ? await createTempRepo() : await createCleanRepoDir();
  gitDouble.answer = realGit ? null : cleanRepoGit;
  const transcriptPath = join(await mkdtemp(join(tmpdir(), "cli-test-probe-")), "run.json");
  const origExitCode = process.exitCode;
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    const work = JSON.stringify({ action: "run_worker", prompt: "w" });
    await main(
      [...CONTINUE_BASE, "--cwd", repo, "--max-steps", "1", "--transcript", transcriptPath],
      sessionAgents([work, work], { codex: [], claude: [], agy: [] }),
    );
    const recorded = JSON.parse(await readFile(transcriptPath, "utf8"));
    recorded.roles.worker.resolvedModel = recordedModel;
    await writeFile(transcriptPath, JSON.stringify(recorded));
    process.exitCode = undefined;
    await fn(repo, transcriptPath, errorSpy);
  } finally {
    process.exitCode = origExitCode;
    errorSpy.mockRestore();
    logSpy.mockRestore();
    gitDouble.answer = null;
    await removePath(repo);
    await removePath(dirname(transcriptPath));
  }
}

const continueArgs = (repo, transcriptPath) => [
  ...CONTINUE_BASE,
  "--cwd",
  repo,
  "--continue-from",
  transcriptPath,
  "--transcript",
  transcriptPath,
];

// Usefulness: the resolved-model probe runs under the mutation check of a child turn (#394). A
// probe that changes the work tree halts the continuation with exit 1 before any turn. The earlier
// transcript stays whole.
test(
  "--continue-from halts when the probe changes the work tree",
  async () => {
    await withRecordedModel(
      async (repo, transcriptPath, errorSpy) => {
        const before = await readFile(transcriptPath, "utf8");
        const seen = { codex: [], claude: [], agy: [] };
        const agents = sessionAgents([FINISH], seen);
        agents.claude.run = async () => {
          await writeFile(join(repo, "probe-leak.txt"), "leak\n");
          return "OK";
        };
        await main(continueArgs(repo, transcriptPath), agents);
        expect(process.exitCode).toBe(1);
        expect(errorSpy.mock.calls.flat().join("\n")).toMatch(/mutat/i);
        expect(seen.codex).toEqual([]);
        expect(await readFile(transcriptPath, "utf8")).toBe(before);
      },
      "model-1",
      true,
    );
  },
  CONTINUE_AFTER_EDIT_TIMEOUT_MS,
);

// Usefulness: after a turn that named no single model (recorded null), an unchanged model B must
// not be refused (#394). A B-to-A change must not be compared against a stale A. The run continues,
// tells the operator that the check did not run, and starts no probe.
test.each([["model-1"], ["model-2"]])(
  "--continue-from compares nothing after an unresolved turn, probe would say %s",
  async (probeModel) => {
    await withRecordedModel(async (repo, transcriptPath, errorSpy) => {
      const seen = { codex: [], claude: [], agy: [] };
      const work = JSON.stringify({ action: "run_worker", prompt: "w" });
      const agents = sessionAgents([work, FINISH], seen);
      const run = agents.claude.run;
      agents.claude.run = async (state, prompt, options) => {
        state.resolvedModel = probeModel;
        return run(state, prompt, options);
      };
      await main(continueArgs(repo, transcriptPath), agents);
      // The only Claude call resumes the earlier session: no probe (a new session) ran.
      expect(seen.claude.map((call) => call.sessionId)).toEqual(["claude-session"]);
      expect(errorSpy.mock.calls.flat().join("\n")).toMatch(
        /did not run for worker \(claude\), because the latest turn of the earlier run did not name one model/,
      );
      expect(errorSpy.mock.calls.flat().join("\n")).not.toMatch(/resolved to/);
    }, null);
  },
  CONTINUE_AFTER_EDIT_TIMEOUT_MS,
);

// Usefulness: a SIGINT during the probe cancels it through the signal of the run (#394). The
// continuation is refused with exit 130, before any turn, and the earlier transcript stays whole.
test(
  "--continue-from cancels a probe on SIGINT and exits 130",
  async () => {
    await withRecordedModel(async (repo, transcriptPath) => {
      const before = await readFile(transcriptPath, "utf8");
      const seen = { codex: [], claude: [], agy: [] };
      const agents = sessionAgents([FINISH], seen);
      let probeSignal;
      agents.claude.run = async (_state, _prompt, options) => {
        probeSignal = options.signal;
        process.emit("SIGINT");
        const err = new Error("canceled");
        err.isCanceled = true;
        throw err;
      };
      const listenersBefore = process.listenerCount("SIGINT");
      await main(continueArgs(repo, transcriptPath), agents);
      expect(process.exitCode).toBe(130);
      expect(probeSignal?.aborted).toBe(true);
      expect(seen.codex).toEqual([]);
      expect(await readFile(transcriptPath, "utf8")).toBe(before);
      expect(process.listenerCount("SIGINT")).toBe(listenersBefore);
    });
  },
  CONTINUE_AFTER_EDIT_TIMEOUT_MS,
);

// Usefulness: verifies a real SIGINT during a stalled process-table read ends the continued run
// with exit 130 before any turn (#647). The held-session check runs before the sleep helper, so the
// stalled read is canceled before the helper starts: the shim ends, and the helper marker stays
// absent. A child process is needed, because a real signal exercises the exit handler of execa.
test.skipIf(process.platform === "win32")(
  "--continue-from exits 130 on SIGINT during a stalled holder check",
  async () => {
    const shim = await createPsShim("__STALL__");
    const marker = join(shim.dir, "sleep-helper-ran");
    const helperStubs = await createSleepHelperStubs(marker);
    let repo;
    let child;
    try {
      repo = await createTempRepo();
      const role = (kind, sessionId) => ({ kind, model: null, effort: null, sessionId });
      const transcript = join(shim.dir, "run.json");
      await writeFile(
        transcript,
        JSON.stringify({
          task: "long task",
          cwd: repo,
          options: { reportFormat: "json" },
          roles: {
            orchestrator: role("codex", null),
            worker: role("claude", "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"),
            reviewer: role("agy", null),
          },
          events: [],
        }),
      );
      child = spawn(
        process.execPath,
        [CLI, ...CONTINUE_BASE, "--cwd", repo, "--continue-from", transcript],
        {
          env: {
            ...process.env,
            PATH: `${helperStubs}${delimiter}${shim.dir}${delimiter}${process.env.PATH}`,
          },
          stdio: "ignore",
        },
      );
      const exited = new Promise((resolve) =>
        child.once("exit", (code, signal) => resolve({ code, signal })),
      );
      // The shim beats only after the read started, so the signal cancels a running read.
      await shim.ready();
      child.kill("SIGINT");
      const { code, signal } = await within(exited, 15_000, "The CLI exit");
      expect({ code, signal }).toEqual({ code: 130, signal: null });
      // The cancel ends the shim before its 10 s ceiling (11.2 s at most).
      expect(await shim.heartbeatStopped()).toBe(true);
      // The held-session check runs before the sleep helper, so the helper stub that stands for
      // caffeinate and systemd-inhibit never ran, and its marker stayed absent.
      await expect(readFile(marker, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      // Ends only the child that this test spawned, through its handle, when it still runs.
      if (child && child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
      await shim.cleanup();
      await removePath(helperStubs);
      if (repo) {
        await removePath(repo);
      }
    }
  },
  30_000,
);

// Usefulness: verifies --continue-from takes a value, in both forms.
test("--continue-from requires a value and accepts the inline form", () => {
  expect(() => parseArgs([...CONTINUE_BASE, "--continue-from"])).toThrow();
  expect(parseArgs([...CONTINUE_BASE, "--continue-from=run.json"]).continueFrom).toMatch(
    /run\.json$/,
  );
  expect(parseArgs(CONTINUE_BASE).continueFrom).toBeNull();
});

// Usefulness: verifies a continuation whose --transcript names the --continue-from
// file keeps every earlier event, in order, and appends the new ones after them
// (#362 review). The earlier run's outcome is kept in a boundary event.
test("--continue-from with the same --transcript path keeps the earlier events", async () => {
  await withContinueRepo(async (repo, transcriptPath) => {
    const work = JSON.stringify({ action: "run_worker", prompt: "w" });
    const review = JSON.stringify({ action: "run_reviewer", prompt: "r" });
    const seen = { codex: [], claude: [], agy: [] };
    await main(
      [...CONTINUE_BASE, "--cwd", repo, "--max-steps", "1", "--transcript", transcriptPath],
      sessionAgents([work, work], seen),
    );
    const earlier = JSON.parse(await readFile(transcriptPath, "utf8"));
    expect(earlier.exitCode).toBe(2);
    expect(earlier.events.length).toBeGreaterThan(0);

    await main(
      [
        ...CONTINUE_BASE,
        "--cwd",
        repo,
        "--max-steps",
        "2",
        "--continue-from",
        transcriptPath,
        "--transcript",
        transcriptPath,
      ],
      sessionAgents([review, FINISH], { codex: [], claude: [], agy: [] }),
    );

    const after = JSON.parse(await readFile(transcriptPath, "utf8"));
    expect(after.events.slice(0, earlier.events.length)).toEqual(earlier.events);
    const boundary = after.events[earlier.events.length];
    expect(boundary).toMatchObject({
      type: "continued",
      earlier: { exitCode: 2, error: "Step limit reached with work remaining." },
    });
    expect(after.events.slice(earlier.events.length + 1).map((event) => event.type)).toContain(
      "result",
    );
    expect(after.exitCode).toBe(0);
  });
});

// Usefulness: verifies a different --transcript path holds only the new run's events.
test("--continue-from with another --transcript path records only the new events", async () => {
  await withContinueRepo(async (repo, transcriptPath) => {
    const work = JSON.stringify({ action: "run_worker", prompt: "w" });
    await main(
      [...CONTINUE_BASE, "--cwd", repo, "--max-steps", "1", "--transcript", transcriptPath],
      sessionAgents([work, work], { codex: [], claude: [], agy: [] }),
    );
    const next = join(repo, "next.json");
    await main(
      [...CONTINUE_BASE, "--cwd", repo, "--continue-from", transcriptPath, "--transcript", next],
      sessionAgents([FINISH], { codex: [], claude: [], agy: [] }),
    );
    const after = JSON.parse(await readFile(next, "utf8"));
    expect(after.events.some((event) => event.type === "continued")).toBe(false);
  });
});

// Usefulness: verifies a large earlier event is read and kept whole by a same-path
// continuation: no size limit, truncation, or split (#362 review).
test("--continue-from keeps a large earlier event whole", async () => {
  await withContinueRepo(async (repo, transcriptPath) => {
    const work = JSON.stringify({ action: "run_worker", prompt: "w" });
    await main(
      [...CONTINUE_BASE, "--cwd", repo, "--max-steps", "1", "--transcript", transcriptPath],
      sessionAgents([work, work], { codex: [], claude: [], agy: [] }),
    );
    const earlier = JSON.parse(await readFile(transcriptPath, "utf8"));
    const big = `${"x".repeat(8 * 1024 * 1024)}\n${"é😀".repeat(1000)}end`;
    earlier.events.push({ type: "result", role: "worker", result: { response: big }, at: "t" });
    await writeFile(transcriptPath, JSON.stringify(earlier, null, 2), "utf8");

    await main(
      [
        ...CONTINUE_BASE,
        "--cwd",
        repo,
        "--continue-from",
        transcriptPath,
        "--transcript",
        transcriptPath,
      ],
      sessionAgents([FINISH], { codex: [], claude: [], agy: [] }),
    );

    const after = JSON.parse(await readFile(transcriptPath, "utf8"));
    const kept = after.events[earlier.events.length - 1];
    expect(kept.result.response.length).toBe(big.length);
    expect(kept.result.response === big).toBe(true);
  });
});

// Well above the smallest spread that threw in a standalone bisection of
// [].push(...list, {}): 124,862 elements on Node v26.8.1 and 125,217 on Node
// v22.23.3. With a spread restored at the call site in src/cli.mjs, this test
// failed on both versions at this count.
const EARLIER_EVENTS = 500_000;

// Usefulness: verifies a same-path continuation reads a written transcript with more events than an
// argument spread can pass. It rewrites the transcript with every earlier event in order, then the
// boundary event. The earlier transcript is written directly, so one run of the real read-and-write
// path is all the test pays for.
test("--continue-from rewrites a large written transcript with every earlier event", async () => {
  await withContinueRepo(async (repo, transcriptPath) => {
    const role = (kind) => ({ kind, model: null, effort: null, sessionId: "s" });
    const events = Array.from({ length: EARLIER_EVENTS }, (_, index) => ({
      type: "e",
      index,
    }));
    await writeFile(
      transcriptPath,
      JSON.stringify({
        task: "long task",
        cwd: repo,
        options: { maxSteps: 1, reportFormat: "json" },
        roles: { orchestrator: role("codex"), worker: role("claude"), reviewer: role("agy") },
        events,
        exitCode: 2,
        error: "Step limit reached with work remaining.",
      }),
      "utf8",
    );

    await main(
      [
        ...CONTINUE_BASE,
        "--cwd",
        repo,
        "--continue-from",
        transcriptPath,
        "--transcript",
        transcriptPath,
      ],
      sessionAgents([FINISH], { codex: [], claude: [], agy: [] }),
    );

    expect(process.exitCode).toBe(0);
    const after = JSON.parse(await readFile(transcriptPath, "utf8"));
    const count = EARLIER_EVENTS;
    expect(after.events[0].index).toBe(0);
    expect(after.events[count - 1].index).toBe(count - 1);
    expect(after.events[count].type).toBe("continued");
    expect(after.events.length).toBeGreaterThan(count + 1);
  });
});

// Usefulness: verifies --continue-from refuses a markdown transcript and a transcript with no format, each with the format named and no session resumed.
for (const [name, options] of [
  ["markdown transcript", { reportFormat: "markdown" }],
  ["transcript with no format", {}],
]) {
  test("--continue-from refuses a " + name, async () => {
    await withContinueRepo(async (repo, transcriptPath, errorSpy) => {
      const role = (kind) => ({ kind, model: null, effort: null, sessionId: "s" });
      await writeFile(
        transcriptPath,
        JSON.stringify({
          task: "long task",
          cwd: repo,
          options,
          roles: { orchestrator: role("codex"), worker: role("claude"), reviewer: role("agy") },
          events: [],
          exitCode: 2,
        }),
        "utf8",
      );
      const before = await readFile(transcriptPath, "utf8");
      const seen = { codex: [], claude: [], agy: [] };
      await main(
        [
          ...CONTINUE_BASE,
          "--cwd",
          repo,
          "--continue-from",
          transcriptPath,
          "--transcript",
          transcriptPath,
        ],
        sessionAgents([FINISH], seen),
      );
      expect(process.exitCode).toBe(1);
      expect(seen.codex).toHaveLength(0);
      expect(errorSpy.mock.calls.flat().join("\n")).toContain("markdown");
      expect(await readFile(transcriptPath, "utf8")).toBe(before);
    });
  });
}

// Seeds an earlier transcript with the given options, as a finished run wrote it.
async function seedModeTranscript(repo, transcriptPath, options) {
  const role = (kind) => ({ kind, model: null, effort: null, sessionId: "s" });
  await writeFile(
    transcriptPath,
    JSON.stringify({
      task: "long task",
      cwd: repo,
      options,
      roles: { orchestrator: role("codex"), worker: role("claude"), reviewer: role("agy") },
      events: [],
      exitCode: 2,
    }),
    "utf8",
  );
}

// Usefulness: verifies a continuation with no mode flag restores the recorded review-only
// mode, so a run_worker action is refused and the mode reaches the new transcript and a
// second continuation. No other test continues a mode-carrying transcript through the CLI.
test("a continuation with no mode flag restores the recorded review-only mode", async () => {
  await withContinueRepo(async (repo, transcriptPath) => {
    await seedModeTranscript(repo, transcriptPath, { reportFormat: "json", mode: "review-only" });
    const work = JSON.stringify({ action: "run_worker", prompt: "w" });
    const review = JSON.stringify({ action: "run_reviewer", prompt: "r" });
    const first = { codex: [], claude: [], agy: [] };
    await main(
      [
        ...CONTINUE_BASE,
        "--cwd",
        repo,
        "--continue-from",
        transcriptPath,
        "--transcript",
        transcriptPath,
      ],
      sessionAgents([work], first),
    );
    expect(process.exitCode).toBe(1);
    expect(first.claude).toHaveLength(0);
    expect(first.codex[0].prompt).toContain("This run is review-only");
    expect(JSON.parse(await readFile(transcriptPath, "utf8")).options.mode).toBe("review-only");

    const secondPath = `${transcriptPath}.second.json`;
    const second = { codex: [], claude: [], agy: [] };
    await main(
      [
        ...CONTINUE_BASE,
        "--cwd",
        repo,
        "--continue-from",
        transcriptPath,
        "--transcript",
        secondPath,
      ],
      sessionAgents([review, FINISH], second),
    );
    expect(process.exitCode).toBe(0);
    expect(JSON.parse(await readFile(secondPath, "utf8")).options.mode).toBe("review-only");
  });
});

// Usefulness: verifies a continuation that names the recorded mode continues and records it,
// so an explicit equal flag is not a change.
test("a continuation that names the recorded mode continues", async () => {
  await withContinueRepo(async (repo, transcriptPath) => {
    await seedModeTranscript(repo, transcriptPath, { reportFormat: "json", mode: "work-first" });
    await main(
      [
        ...CONTINUE_BASE,
        "--cwd",
        repo,
        "--mode",
        "work-first",
        "--continue-from",
        transcriptPath,
        "--transcript",
        transcriptPath,
      ],
      sessionAgents([FINISH], { codex: [], claude: [], agy: [] }),
    );
    expect(process.exitCode).toBe(0);
    expect(JSON.parse(await readFile(transcriptPath, "utf8")).options.mode).toBe("work-first");
  });
});

// Usefulness: verifies a mode flag that differs from the recorded mode, and any mode flag on
// a transcript that recorded none, is refused before any turn with both modes named and no
// transcript write.
test("a continuation refuses a mode flag that differs from the recorded mode", async () => {
  await withContinueRepo(async (repo, transcriptPath, errorSpy) => {
    const cases = [
      [{ reportFormat: "json", mode: "review-only" }, "work-first", "review-only"],
      [{ reportFormat: "json" }, "work-first", "none"],
      [{ reportFormat: "json", mode: null }, "review-only", "none"],
    ];
    for (const [options, flag, held] of cases) {
      await seedModeTranscript(repo, transcriptPath, options);
      const before = await readFile(transcriptPath, "utf8");
      errorSpy.mockClear();
      const seen = { codex: [], claude: [], agy: [] };
      await main(
        [
          ...CONTINUE_BASE,
          "--cwd",
          repo,
          "--mode",
          flag,
          "--continue-from",
          transcriptPath,
          "--transcript",
          transcriptPath,
        ],
        sessionAgents([FINISH], seen),
      );
      expect(process.exitCode).toBe(1);
      expect(seen.codex).toHaveLength(0);
      const error = errorSpy.mock.calls.flat().join("\n");
      expect(error).toContain("--mode " + flag + " cannot be changed by --continue-from");
      expect(error).toContain("(the earlier run held: " + held + ")");
      expect(await readFile(transcriptPath, "utf8")).toBe(before);
    }
  });
});

// Usefulness: verifies an invalid recorded mode is refused before any turn with no
// transcript write, so a damaged transcript starts no run.
test("a continuation refuses an invalid recorded mode", async () => {
  await withContinueRepo(async (repo, transcriptPath, errorSpy) => {
    await seedModeTranscript(repo, transcriptPath, { reportFormat: "json", mode: "bogus" });
    const before = await readFile(transcriptPath, "utf8");
    const seen = { codex: [], claude: [], agy: [] };
    await main(
      [
        ...CONTINUE_BASE,
        "--cwd",
        repo,
        "--continue-from",
        transcriptPath,
        "--transcript",
        transcriptPath,
      ],
      sessionAgents([FINISH], seen),
    );
    expect(process.exitCode).toBe(1);
    expect(seen.codex).toHaveLength(0);
    expect(errorSpy.mock.calls.flat().join("\n")).toContain("has an invalid mode option");
    expect(await readFile(transcriptPath, "utf8")).toBe(before);
  });
});

// Usefulness: verifies a restored review-only mode meets the same refusals as a review-only
// flag for each PR flag, with its existing wording, before any turn and with no transcript write.
test("a restored review-only mode refuses the PR flags", async () => {
  await withContinueRepo(async (repo, transcriptPath, errorSpy) => {
    const cases = [
      [
        ["--pr", "42"],
        "--pr declares PR work, which needs the --require-ci gate; review-only rejects that gate.",
      ],
      [
        ["--require-accept"],
        "--require-accept and --require-ci apply only to work-first and review-first; review-only accepts any verdict.",
      ],
      [
        ["--require-ci", "42"],
        "--require-accept and --require-ci apply only to work-first and review-first; review-only accepts any verdict.",
      ],
      [
        ["--compare-head", "42"],
        "--compare-head compares a PR head, and review-only has no PR work; review-only accepts a flagless finish.",
      ],
      [["--worker-note", "note"], "--worker-note is not accepted in review-only mode."],
    ];
    for (const [flags, message] of cases) {
      await seedModeTranscript(repo, transcriptPath, { reportFormat: "json", mode: "review-only" });
      const before = await readFile(transcriptPath, "utf8");
      errorSpy.mockClear();
      const seen = { codex: [], claude: [], agy: [] };
      await main(
        [
          ...CONTINUE_BASE,
          "--cwd",
          repo,
          "--continue-from",
          transcriptPath,
          "--transcript",
          transcriptPath,
          ...flags,
        ],
        sessionAgents([FINISH], seen),
      );
      expect(process.exitCode).toBe(1);
      expect(seen.codex).toHaveLength(0);
      expect(errorSpy.mock.calls.flat().join("\n")).toContain(message);
      expect(await readFile(transcriptPath, "utf8")).toBe(before);
    }
  });
});
// Usefulness: verifies a differing --mode flag is refused naming both modes even when a
// review-only PR flag would also refuse, so mode resolution runs before every such refusal
// on a continuation, for a recorded mode and for none.
test("a continuation refuses a differing mode flag before the review-only flag refusals", async () => {
  await withContinueRepo(async (repo, transcriptPath, errorSpy) => {
    const flagCases = [
      ["--pr", "42"],
      ["--require-accept"],
      ["--require-ci", "42"],
      ["--compare-head", "42"],
      ["--worker-note", "note"],
    ];
    const seeds = [
      [{ reportFormat: "json", mode: "work-first" }, "work-first"],
      [{ reportFormat: "json" }, "none"],
    ];
    for (const [options, held] of seeds) {
      for (const flags of flagCases) {
        await seedModeTranscript(repo, transcriptPath, options);
        const before = await readFile(transcriptPath, "utf8");
        errorSpy.mockClear();
        const seen = { codex: [], claude: [], agy: [] };
        await main(
          [
            ...CONTINUE_BASE,
            "--cwd",
            repo,
            "--mode",
            "review-only",
            "--continue-from",
            transcriptPath,
            "--transcript",
            transcriptPath,
            ...flags,
          ],
          sessionAgents([FINISH], seen),
        );
        expect(process.exitCode).toBe(1);
        expect(seen.codex).toHaveLength(0);
        const error = errorSpy.mock.calls.flat().join("\n");
        expect(error).toContain("--mode review-only cannot be changed by --continue-from");
        expect(error).toContain("(the earlier run held: " + held + ")");
        expect(await readFile(transcriptPath, "utf8")).toBe(before);
      }
    }
  });
});

// Usefulness: verifies an explicit equal --mode and a restored mode give the same refusal
// for the same flags, so the wording never depends on how the mode arrived.
test("an explicit equal mode and a restored mode refuse the same flags the same way", async () => {
  await withContinueRepo(async (repo, transcriptPath, errorSpy) => {
    const cases = [
      [
        ["--pr", "42"],
        "--pr declares PR work, which needs the --require-ci gate; review-only rejects that gate.",
      ],
      [
        ["--require-accept"],
        "--require-accept and --require-ci apply only to work-first and review-first; review-only accepts any verdict.",
      ],
      [
        ["--require-ci", "42"],
        "--require-accept and --require-ci apply only to work-first and review-first; review-only accepts any verdict.",
      ],
      [
        ["--compare-head", "42"],
        "--compare-head compares a PR head, and review-only has no PR work; review-only accepts a flagless finish.",
      ],
      [["--worker-note", "note"], "--worker-note is not accepted in review-only mode."],
      [
        ["--require-ci", "42", "--compare-head", "42"],
        "--compare-head cannot be combined with --pr or --require-ci",
      ],
    ];
    for (const [flags, message] of cases) {
      for (const modeArgs of [[], ["--mode", "review-only"]]) {
        await seedModeTranscript(repo, transcriptPath, {
          reportFormat: "json",
          mode: "review-only",
        });
        const before = await readFile(transcriptPath, "utf8");
        errorSpy.mockClear();
        const seen = { codex: [], claude: [], agy: [] };
        await main(
          [
            ...CONTINUE_BASE,
            "--cwd",
            repo,
            ...modeArgs,
            "--continue-from",
            transcriptPath,
            "--transcript",
            transcriptPath,
            ...flags,
          ],
          sessionAgents([FINISH], seen),
        );
        expect(process.exitCode).toBe(1);
        expect(seen.codex).toHaveLength(0);
        expect(errorSpy.mock.calls.flat().join("\n")).toContain(message);
        expect(await readFile(transcriptPath, "utf8")).toBe(before);
      }
    }
  });
});
// Usefulness: verifies a differing mode flag on a --task-file - continuation is refused
// naming both modes before stdin is read, so a stdin producer cannot mask the refusal.
test("a differing mode refusal settles before stdin is read on a continuation", async () => {
  await withContinueRepo(async (repo, transcriptPath, errorSpy) => {
    await seedModeTranscript(repo, transcriptPath, { reportFormat: "json", mode: "work-first" });
    const before = await readFile(transcriptPath, "utf8");
    let stdinCalls = 0;
    const seen = { codex: [], claude: [], agy: [] };
    await main(
      [
        ...CONTINUE_ROLES,
        "--report-format",
        "json",
        "--task-file",
        "-",
        "--mode",
        "review-only",
        "--require-accept",
        "--cwd",
        repo,
        "--continue-from",
        transcriptPath,
        "--transcript",
        transcriptPath,
      ],
      sessionAgents([FINISH], seen),
      {
        stdin: async () => {
          stdinCalls += 1;
          return "from stdin";
        },
      },
    );
    expect(process.exitCode).toBe(1);
    expect(stdinCalls).toBe(0);
    expect(seen.codex).toHaveLength(0);
    const error = errorSpy.mock.calls.flat().join("\n");
    expect(error).toContain("--mode review-only cannot be changed by --continue-from");
    expect(error).toContain("(the earlier run held: work-first)");
    expect(await readFile(transcriptPath, "utf8")).toBe(before);
  });
});

// Usefulness: verifies an equal explicit mode with a refused flag settles before stdin is
// read with the flag message, so the refusal never waits on the stdin producer.
test("an equal mode flag refusal settles before stdin is read on a continuation", async () => {
  await withContinueRepo(async (repo, transcriptPath, errorSpy) => {
    await seedModeTranscript(repo, transcriptPath, { reportFormat: "json", mode: "review-only" });
    const before = await readFile(transcriptPath, "utf8");
    let stdinCalls = 0;
    const seen = { codex: [], claude: [], agy: [] };
    await main(
      [
        ...CONTINUE_ROLES,
        "--report-format",
        "json",
        "--task-file",
        "-",
        "--mode",
        "review-only",
        "--require-accept",
        "--cwd",
        repo,
        "--continue-from",
        transcriptPath,
        "--transcript",
        transcriptPath,
      ],
      sessionAgents([FINISH], seen),
      {
        stdin: async () => {
          stdinCalls += 1;
          return "from stdin";
        },
      },
    );
    expect(process.exitCode).toBe(1);
    expect(stdinCalls).toBe(0);
    expect(seen.codex).toHaveLength(0);
    expect(errorSpy.mock.calls.flat().join("\n")).toContain(
      "--require-accept and --require-ci apply only to work-first and review-first",
    );
    expect(await readFile(transcriptPath, "utf8")).toBe(before);
  });
});

// Usefulness: verifies a continuation with no mode conflict still reads stdin before the
// transcript, so a transcript written by the stdin producer is the one that is read.
test("a continuation with no mode conflict reads stdin before the transcript", async () => {
  await withContinueRepo(async (repo, transcriptPath) => {
    await seedModeTranscript(repo, transcriptPath, { reportFormat: "json", mode: "work-first" });
    let stdinCalls = 0;
    const stdin = async () => {
      stdinCalls += 1;
      await seedModeTranscript(repo, transcriptPath, { reportFormat: "json", mode: "review-only" });
      return "from stdin";
    };
    const work = JSON.stringify({ action: "run_worker", prompt: "w" });
    const seen = { codex: [], claude: [], agy: [] };
    await main(
      [
        ...CONTINUE_ROLES,
        "--report-format",
        "json",
        "--task-file",
        "-",
        "--cwd",
        repo,
        "--continue-from",
        transcriptPath,
        "--transcript",
        transcriptPath,
      ],
      sessionAgents([work], seen),
      { stdin },
    );
    expect(stdinCalls).toBe(1);
    expect(process.exitCode).toBe(1);
    expect(seen.claude).toHaveLength(0);
    expect(seen.codex[0].prompt).toContain("This run is review-only");
  });
});
async function expectEarlierEventsSurvive(ctx, linkRole) {
  const repo = await createCleanRepoDir();
  gitDouble.answer = cleanRepoGit;
  const out = await mkdtemp(join(tmpdir(), "continue-link-"));
  const origExitCode = process.exitCode;
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    const real = join(out, "run.json");
    const link = join(out, "alias.json");
    await main(
      [...CONTINUE_BASE, "--cwd", repo, "--max-steps", "1", "--transcript", real],
      continueAgents([RUN_WORKER, RUN_WORKER]),
    );
    const earlier = JSON.parse(await readFile(real, "utf8")).events;
    expect(earlier.length).toBeGreaterThan(0);
    await symlinkOrSkip(ctx, "run.json", link);

    const [from, to] = linkRole === "link" ? [real, link] : [link, real];
    await main(
      [...CONTINUE_BASE, "--cwd", repo, "--continue-from", from, "--transcript", to],
      continueAgents([FINISH]),
    );

    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    const later = JSON.parse(await readFile(real, "utf8")).events;
    expect(later.length).toBeGreaterThan(earlier.length);
    expect(later.slice(0, earlier.length)).toEqual(earlier);
  } finally {
    process.exitCode = origExitCode;
    gitDouble.answer = null;
    vi.restoreAllMocks();
    await Promise.all([removePath(repo), removePath(out)]);
  }
}

// Usefulness: verifies a --transcript link to the --continue-from file keeps the link, writes the target, and carries the earlier events (#658); the rewrite replaced the link before.
test("--transcript names a link to the --continue-from file: link kept, earlier events survive", (ctx) =>
  expectEarlierEventsSurvive(ctx, "link"));

// Usefulness: verifies a --continue-from link to the --transcript file counts as the same file, so the rewrite carries the earlier events instead of dropping them (#658).
test("--continue-from names a link to the --transcript file: earlier events survive", (ctx) =>
  expectEarlierEventsSurvive(ctx, "source"));

// Usefulness: verifies --continue-from seeds the orchestrator checkpoint from the earlier report.
test("--continue-from seeds the orchestrator checkpoint with the earlier child report", async () => {
  await withContinueRepo(async (repo, transcriptPath) => {
    const prior = {
      conclusion: "prior report",
      why: "ok",
      blockers: "none",
      checks: null,
      notes: null,
      deferred: "later",
    };
    const earlier = {
      task: "long task",
      cwd: repo,
      options: { reportFormat: "json" },
      roles: {
        orchestrator: { kind: "codex", model: null, effort: null, sessionId: null },
        worker: { kind: "claude", model: null, effort: null, sessionId: null },
        reviewer: { kind: "agy", model: null, effort: null, sessionId: null },
      },
      events: [
        {
          type: "result",
          role: "worker",
          stepsUsed: 1,
          result: {
            status: "ok",
            response: "Conclusion: prior report",
            report: prior,
          },
        },
      ],
    };
    await writeFile(transcriptPath, JSON.stringify(earlier));
    const seen = [];
    const agents = {
      codex: {
        async run(state, prompt) {
          seen.push({ sessionId: state.sessionId, prompt });
          state.sessionId ??= "codex-session";
          if (seen.length === 1) {
            throw Object.assign(new Error("context limit"), { errorKind: "context-limit" });
          }
          return FINISH;
        },
      },
      claude: { async run() {} },
      agy: { async run() {} },
    };
    await main(
      [
        ...CONTINUE_BASE,
        "--cwd",
        repo,
        "--max-steps",
        "3",
        "--continue-from",
        transcriptPath,
        "--transcript",
        transcriptPath,
      ],
      agents,
    );
    expect(process.exitCode).toBe(0);
    expect(seen).toHaveLength(2);
    expect(seen[1].prompt).toContain(
      '"lastReport":{"conclusion":"prior report","blockers":"none","deferred":"later"}',
    );
  });
});

// Usefulness: verifies a different transcript carries reports for a later continuation.
test("a different transcript carries restored reports for a later continuation", async () => {
  await withContinueRepo(async (repo, transcriptPath) => {
    const different = `${transcriptPath}.second.json`;
    const earlier = {
      task: "long task",
      cwd: repo,
      options: { reportFormat: "json" },
      roles: {
        orchestrator: { kind: "codex", model: null, effort: null, sessionId: null },
        worker: { kind: "claude", model: null, effort: null, sessionId: null },
        reviewer: { kind: "agy", model: null, effort: null, sessionId: null },
      },
      events: [
        {
          type: "result",
          role: "reviewer",
          at: "2026-01-01T00:00:01.000Z",
          result: {
            status: "ok",
            response: "Conclusion: reviewer earlier",
            report: { conclusion: "reviewer earlier", blockers: "none", deferred: "later" },
          },
        },
        {
          type: "result",
          role: "worker",
          at: "2026-01-01T00:00:02.000Z",
          result: {
            status: "ok",
            response: "Conclusion: worker later",
            report: { conclusion: "worker later", blockers: "none", deferred: "later" },
          },
        },
      ],
    };
    await writeFile(transcriptPath, JSON.stringify(earlier));
    await main(
      [
        ...CONTINUE_BASE,
        "--cwd",
        repo,
        "--max-steps",
        "2",
        "--continue-from",
        transcriptPath,
        "--transcript",
        different,
      ],
      continueAgents([FINISH]),
    );
    expect(process.exitCode).toBe(0);
    const carried = JSON.parse(await readFile(different, "utf8"));
    expect(carried.roles.worker.lastReport.conclusion).toBe("worker later");
    expect(carried.roles.worker.lastReportAt).toBe("2026-01-01T00:00:02.000Z");
    expect(carried.roles.reviewer.lastReport.conclusion).toBe("reviewer earlier");

    const seen = [];
    const agents = {
      codex: {
        async run(state, prompt) {
          seen.push({ sessionId: state.sessionId, prompt });
          state.sessionId ??= "codex-session";
          if (seen.length === 1) {
            throw Object.assign(new Error("context limit"), { errorKind: "context-limit" });
          }
          return FINISH;
        },
      },
      claude: { async run() {} },
      agy: { async run() {} },
    };
    await main(
      [
        ...CONTINUE_BASE,
        "--cwd",
        repo,
        "--max-steps",
        "3",
        "--continue-from",
        different,
        "--transcript",
        different,
      ],
      agents,
    );
    expect(process.exitCode).toBe(0);
    expect(seen).toHaveLength(2);
    expect(seen[1].prompt).toContain('"lastReport":{"conclusion":"worker later"');
  });
});

// Usefulness: a continued run whose earlier record holds the body-edit mark and a worker session id sends the rules in its first resumed worker delta when the gate is open.
test("--continue-from resumed worker delta carries the pending body-edit rules", async () => {
  await withContinueRepo(async (repo, transcriptPath) => {
    const base = CONTINUE_BASE.map((value) => (value === "long task" ? "Fix issue #1234" : value));
    const work = JSON.stringify({ action: "run_worker", prompt: "w" });
    const firstSeen = { codex: [], claude: [], agy: [] };
    await main(
      [...base, "--cwd", repo, "--transcript", transcriptPath],
      sessionAgents([work, FINISH], firstSeen),
      { gh: prGateGh(CLEAN_REPO_HEAD) },
    );
    expect(firstSeen.claude[0].prompt).toContain("Run the whole edit of a shared issue");
    const transcript = JSON.parse(await readFile(transcriptPath, "utf8"));
    expect(transcript.roles.worker.sessionId).toBe("claude-session");
    transcript.roles.worker.bodyEditRulesPending = true;
    await writeFile(transcriptPath, JSON.stringify(transcript));

    const seen = { codex: [], claude: [], agy: [] };
    await main(
      [...base, "--cwd", repo, "--continue-from", transcriptPath, "--transcript", transcriptPath],
      sessionAgents([work, FINISH], seen),
      { gh: prGateGh(CLEAN_REPO_HEAD) },
    );
    expect(process.exitCode).toBe(0);
    expect(seen.claude[0].sessionId).toBe("claude-session");
    const prompt = seen.claude[0].prompt;
    const start = prompt.indexOf("The temporary directory that");
    const end = prompt.indexOf("The first-turn rules still hold.");
    expect(prompt.slice(start, end)).toContain("Run the whole edit of a shared issue");
    expect(prompt.slice(start, end)).toContain("--replace <first file> <edited file>");
    const continued = JSON.parse(await readFile(transcriptPath, "utf8"));
    expect(continued.roles.worker.bodyEditRulesPending).toBeUndefined();
  });
});

const CARRIED_REPORT = { conclusion: "kept report", blockers: "none", deferred: "later" };

/** An earlier run whose worker reported, then failed with a signal that allows another model. */
function earlierWithWorkerReport(repo, report = CARRIED_REPORT) {
  const role = (kind) => ({ kind, model: null, effort: null, sessionId: null });
  const result = (fields) => ({ type: "result", role: "worker", stepsUsed: 1, result: fields });
  return {
    task: "long task",
    cwd: repo,
    options: { reportFormat: "json" },
    roles: { orchestrator: role("codex"), worker: role("claude"), reviewer: role("agy") },
    events: [
      ...(report ? [result({ status: "ok", response: "worker", report })] : []),
      result({ status: "error", error: "no route", transient: "no-route" }),
    ],
  };
}

const continueWith = (repo, from, to, ...extra) => [
  ...CONTINUE_BASE,
  "--cwd",
  repo,
  "--max-steps",
  "4",
  "--worker-model",
  "model-2",
  "--continue-from",
  from,
  "--transcript",
  to,
  ...extra,
];

/** Continues `from` with a replaced orchestrator conversation and returns the prompts it got. */
async function replacedContinuation(repo, from) {
  const prompts = [];
  const agents = {
    ...continueAgents([]),
    codex: {
      async run(state, prompt) {
        prompts.push(prompt);
        state.sessionId = `conversation-${prompts.length}`;
        if (prompts.length === 1) state.conversationReplaced = true;
        return FINISH;
      },
    },
  };
  // The session id of the earlier run makes the first prompt a resume.
  const data = JSON.parse(await readFile(from, "utf8"));
  data.roles.orchestrator.sessionId = "conversation-0";
  delete data.roles.orchestrator.conversationReplaced;
  await writeFile(from, JSON.stringify(data));
  await main(continueWith(repo, from, from), agents);
  expect(process.exitCode).toBe(0);
  return prompts;
}

const carriedEvents = async (path) =>
  JSON.parse(await readFile(path, "utf8")).events.filter((event) => event.type === "worker-report");

// Usefulness: verifies the CLI carries the worker report past a model change to a later continuation.
test.each([
  ["in place", (path) => path],
  ["to a separate transcript", (path) => `${path}.second.json`],
])("a worker model change keeps the worker report %s", async (_name, target) => {
  await withContinueRepo(async (repo, transcriptPath) => {
    await writeFile(transcriptPath, JSON.stringify(earlierWithWorkerReport(repo)));
    const second = target(transcriptPath);
    await main(continueWith(repo, transcriptPath, second), continueAgents([FINISH]));
    expect(process.exitCode).toBe(0);
    expect((await carriedEvents(second)).map((event) => event.report)).toEqual([CARRIED_REPORT]);

    const prompts = await replacedContinuation(repo, second);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain('"conclusion":"kept report"');
  });
});

// Usefulness: verifies a timeout model switch in a continued run keeps the report for a later run.
test("a timeout switch in a continued run keeps the worker report", async () => {
  await withContinueRepo(async (repo, transcriptPath) => {
    await writeFile(transcriptPath, JSON.stringify(earlierWithWorkerReport(repo)));
    const second = `${transcriptPath}.second.json`;
    const work = JSON.stringify({ action: "run_worker", prompt: "w" });
    const agents = {
      ...continueAgents([work, work, FINISH]),
      claude: {
        async run() {
          throw Object.assign(new Error("timed out"), { timedOut: true });
        },
      },
    };
    await main(
      continueWith(repo, transcriptPath, second, "--fallback-worker-model", "model-3"),
      agents,
    );
    const data = JSON.parse(await readFile(second, "utf8"));
    expect(data.roles.worker.model).toBe("model-3");
    expect(data.roles.worker.lastReport).toBeUndefined();
    expect((await carriedEvents(second)).map((event) => event.report)).toEqual([CARRIED_REPORT]);
  });
});

// Usefulness: verifies a continuation that fails before its first turn still carries the report.
test("a continuation that the loop refuses at its start carries the worker report", async () => {
  await withContinueRepo(async (repo, transcriptPath) => {
    await writeFile(transcriptPath, JSON.stringify(earlierWithWorkerReport(repo)));
    const second = `${transcriptPath}.second.json`;
    await main(continueWith(repo, transcriptPath, second, "--pr", "5"), continueAgents([FINISH]), {
      gh: freePlanGh(CLEAN_REPO_HEAD),
    });
    expect(process.exitCode).toBe(1);
    expect((await carriedEvents(second)).map((event) => event.report)).toEqual([CARRIED_REPORT]);
  });
});

// Usefulness: verifies a run with no earlier worker report writes no carried event.
test("a continuation with no earlier worker report writes no worker-report event", async () => {
  await withContinueRepo(async (repo, transcriptPath) => {
    await writeFile(transcriptPath, JSON.stringify(earlierWithWorkerReport(repo, null)));
    await main(continueWith(repo, transcriptPath, transcriptPath), continueAgents([FINISH]));
    expect(process.exitCode).toBe(0);
    expect(await carriedEvents(transcriptPath)).toEqual([]);
  });
});
// Usefulness: --continue-from restores child pending rules and the orchestrator compaction mark with the session id.
test("a continuation restores the compaction marks of all roles", async () => {
  await withContinueRepo(async (repo, transcriptPath) => {
    const data = earlierWithWorkerReport(repo);
    data.roles.orchestrator.sessionId = "orch-0";
    data.roles.orchestrator.compactedInstructionsPending = true;
    data.roles.worker.sessionId = "worker-0";
    data.roles.worker.pendingFullRules = true;
    data.roles.reviewer.sessionId = "rev-0";
    data.roles.reviewer.pendingFullRules = true;
    await writeFile(transcriptPath, JSON.stringify(data));
    const prompts = { orch: [], worker: [], reviewer: [] };
    const workerReport = jsonRecord({ conclusion: "w", why: "ok", blockers: "none" });
    const reviewerReport = jsonRecord({
      conclusion: "r",
      why: "ok",
      blockers: "none",
      checks: "t",
      verdict: "accept",
    });
    const agents = {
      codex: {
        async run(state, prompt) {
          prompts.orch.push(prompt);
          state.sessionId ??= "orch-0";
          if (prompts.orch.length === 1) {
            return JSON.stringify({ action: "run_worker", prompt: "do the work" });
          }
          if (prompts.orch.length === 2) {
            return JSON.stringify({ action: "run_reviewer", prompt: "review it" });
          }
          return FINISH;
        },
      },
      claude: {
        async run(state, prompt) {
          prompts.worker.push(prompt);
          state.sessionId ??= "worker-0";
          return workerReport;
        },
      },
      agy: {
        async run(state, prompt) {
          prompts.reviewer.push(prompt);
          state.sessionId ??= "rev-0";
          return reviewerReport;
        },
      },
    };
    await main(
      [
        ...CONTINUE_BASE,
        "--cwd",
        repo,
        "--max-steps",
        "3",
        "--continue-from",
        transcriptPath,
        "--transcript",
        transcriptPath,
      ],
      agents,
    );
    expect(process.exitCode).toBe(0);
    expect(prompts.orch[0]).toContain(
      "You are the orchestrator in an automated multi-agent coding loop.",
    );
    expect(prompts.orch[0]).toContain("The conversation was compacted.");
    expect(prompts.orch[0]).not.toContain("earlier turns are lost");
    expect(prompts.orch[1]).not.toContain(
      "You are the orchestrator in an automated multi-agent coding loop.",
    );
    expect(prompts.worker[0]).toContain("You are the implementation agent (worker)");
    expect(prompts.worker[0]).toContain("Init task:");
    expect(prompts.worker[0]).toContain("long task");
    expect(prompts.reviewer[0]).toContain("Review scope, in addition to the task below:");
    expect(prompts.reviewer[0]).toContain("Init task:");
    expect(prompts.reviewer[0]).toContain("long task");
    expect(prompts.reviewer[0]).not.toContain("The first-turn rules still hold.");
    const continued = JSON.parse(await readFile(transcriptPath, "utf8"));
    expect(continued.roles.orchestrator.compactedInstructionsPending).toBeUndefined();
    expect(continued.roles.worker.pendingFullRules).toBeFalsy();
    expect(continued.roles.reviewer.pendingFullRules).toBeFalsy();
  });
});

/** One headless run on `transcriptPath`, whose worker turns report the changes of `turns`. */
async function runMainTreeChange({
  repo,
  transcriptPath,
  turns,
  replies,
  resume = true,
  from = transcriptPath,
}) {
  const seen = { codex: [], claude: [], agy: [] };
  mainTree.turns = turns;
  const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    await main(
      [
        ...CONTINUE_BASE,
        "--cwd",
        repo,
        "--max-steps",
        "3",
        "--transcript",
        transcriptPath,
        ...(resume ? ["--continue-from", from] : []),
      ],
      sessionAgents(replies, seen),
    );
    return {
      exitCode: process.exitCode,
      seen,
      stderr: errSpy.mock.calls.flat().join("\n"),
      data: JSON.parse(await readFile(transcriptPath, "utf8")),
    };
  } finally {
    errSpy.mockRestore();
  }
}

const WORK_ACTION = JSON.stringify({ action: "run_worker", prompt: "w" });
const RESULT_LEAD = "Role execution result:";
const INSTRUCTIONS_LEAD = "You have a maximum step budget of 3 steps.";
const STOP_WARNING = /warn: .*main work tree.*a\.txt/;

// Requirement: a continuation after a stop warns once and gives the orchestrator the stopped worker
// result (issue #2761, ADR 0405). A new change stops the resumed or new session again.
// Usefulness: verifies delivery and a second stop in both a reused session and a new session.
test.each(["a resumed", "a new"])(
  "a continuation after a main work tree stop gives the worker result to %s session",
  async (session) => {
    await withContinueRepo(async (repo, transcriptPath) => {
      const run = (turns, replies, resume) =>
        runMainTreeChange({ repo, transcriptPath, turns, replies, resume });

      const first = await run([{ changed: ["a.txt"] }], [WORK_ACTION], false);
      expect(first.exitCode).toBe(1);
      expect(first.seen.codex).toHaveLength(1);
      expect(first.data.error).toContain("a.txt");
      expect(first.data.error).toContain("--continue-from");
      expect(transcriptAbortFromData(first.data, 1)).not.toBeNull();
      expect(mainWorkTreeChangedFromData(first.data, 1)).toEqual(["a.txt"]);
      if (session === "a new") {
        first.data.roles.orchestrator.sessionId = null;
        await writeFile(transcriptPath, JSON.stringify(first.data));
      }

      const second = await run([{ changed: ["b.txt"] }], [WORK_ACTION]);
      expect(second.stderr).toMatch(STOP_WARNING);
      const [resumed] = second.seen.codex;
      expect(resumed.sessionId).toBe(session === "a new" ? null : "codex-session");
      expect(resumed.prompt).toContain(INSTRUCTIONS_LEAD);
      expect(resumed.prompt).toContain(RESULT_LEAD);
      expect(resumed.prompt).toContain('"conclusion":"worker ok"');
      expect(resumed.prompt).toContain('"mainWorkTreeChanged":["a.txt"]');
      expect(resumed.prompt).toContain('"stepsRemaining":3');
      expect(resumed.prompt).toContain("leave the main work tree change to the user.");
      expect(resumed.prompt).not.toContain("For mainWorkTreeChanged, stop the run");
      expect(second.seen.claude).toHaveLength(1);
      expect(second.exitCode).toBe(1);
      expect(mainWorkTreeChangedFromData(second.data, 1)).toEqual(["b.txt"]);

      const third = await run([{}], [WORK_ACTION, FINISH]);
      expect(third.seen.codex[0].prompt).toContain('"mainWorkTreeChanged":["b.txt"]');
      // The second resumed turn of this run does not take the instructions again.
      expect(third.seen.codex[1].prompt).not.toContain(INSTRUCTIONS_LEAD);
      expect(third.exitCode).toBe(0);
      expect(mainWorkTreeChangedFromData(third.data, 0)).toBeNull();

      const fourth = await run([], [FINISH]);
      expect(fourth.seen.codex[0].prompt).not.toContain(RESULT_LEAD);
      expect(fourth.stderr).not.toContain("main work tree");
    });
  },
);

// Requirement: a resumed turn that fails keeps the stopped result for the next continuation. The
// answered stop does not stop a later run (issue #2761).
// Usefulness: checks a failed resumed turn and the next continuation of the same transcript.
test("a failed resumed turn keeps the stopped result for the next continuation", async () => {
  await withContinueRepo(async (repo, transcriptPath) => {
    const run = (turns, replies, resume) =>
      runMainTreeChange({ repo, transcriptPath, turns, replies, resume });
    await run([{ changed: ["a.txt"] }], [WORK_ACTION], false);

    const failed = await run([], ["not an action", "not an action"]);
    expect(failed.exitCode).toBe(1);
    expect(transcriptAbortFromData(failed.data, 1)).toBeNull();

    const next = await run([], [FINISH]);
    expect(next.seen.codex[0].prompt).toContain(RESULT_LEAD);
    expect(next.exitCode).toBe(0);
  });
});

// Requirement: a continuation that records to another transcript carries the undelivered stopped
// result, and records it as answered (issue #2761).
// Usefulness: checks delivery from a continuation that records to another transcript.
test("a continuation to another transcript carries the stopped result", async () => {
  await withContinueRepo(async (repo, transcriptPath) => {
    const run = (path, turns, replies, resume, from) =>
      runMainTreeChange({ repo, transcriptPath: path, turns, replies, resume, from });
    await run(transcriptPath, [{ changed: ["a.txt"] }], [WORK_ACTION], false);
    const other = `${transcriptPath}.other.json`;

    const failed = await run(other, [], ["not an action", "not an action"], true, transcriptPath);
    expect(failed.exitCode).toBe(1);
    expect(transcriptAbortFromData(failed.data, 1)).toBeNull();

    const next = await run(other, [], [FINISH], true, other);
    expect(next.seen.codex[0].prompt).toContain('"mainWorkTreeChanged":["a.txt"]');
    expect(next.exitCode).toBe(0);
  });
});

// Requirement: a fatal worker turn and a record of an earlier version continue as before, with no
// warning and no delivered result (issue #2761).
// Usefulness: not redundant, because these records hold the changed paths and no stop mark.
test("a record with no stop mark continues with no delivered result", async () => {
  await withContinueRepo(async (repo, transcriptPath) => {
    const stopped = await runMainTreeChange({
      repo,
      transcriptPath,
      turns: [{ changed: ["a.txt"] }],
      replies: [WORK_ACTION],
      resume: false,
    });
    const unmarked = stopped.data.events.map(({ mainWorkTreeStop: _mark, ...event }) => event);
    const fatal = [
      ...unmarked.filter((event) => event.type !== "result" && event.type !== "gate"),
      { type: "main-work-tree", role: "worker", paths: ["a.txt"], fatal: true, stepsUsed: 1 },
    ];
    for (const events of [unmarked, fatal]) {
      await writeFile(
        transcriptPath,
        JSON.stringify({ ...stopped.data, events, exitCode: 1, error: "failed" }),
      );
      const resumed = await runMainTreeChange({
        repo,
        transcriptPath,
        turns: [],
        replies: [FINISH],
      });
      expect(resumed.exitCode).toBe(0);
      expect(resumed.seen.codex[0].prompt).not.toContain(RESULT_LEAD);
      expect(resumed.stderr).not.toContain("main work tree");
    }
  });
});
