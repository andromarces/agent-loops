import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { afterEach, expect, vi } from "vite-plus/test";

// Answers `git` from memory for the tests that switch it on (see
// `gitWhileDotGitExists` in git-helpers.mjs); every other test reaches the real `execa`.
//
// `cleanRepoGit` doubles every Git guard and read of this case; `tests/git-helpers.mjs` lists them.
const gitDouble = vi.hoisted(() => ({ answer: null }));
// Counts the top-level and common-directory reads of one init dispatch.
const gitReads = vi.hoisted(() => ({ topLevel: 0, commonDir: 0 }));
// Passes through, so one case can name the stamp that the turn child record receives.
vi.mock("../../src/lib/process-identity.mjs", async (importOriginal) => {
  const real = await importOriginal();
  return { ...real, recordedStartTime: vi.fn(real.recordedStartTime) };
});

vi.mock("execa", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    execa: (command, args, options) => {
      if (command === "git") {
        if (args[0] === "rev-parse" && args[1] === "--show-toplevel") gitReads.topLevel++;
        if (args[0] === "rev-parse" && args[1] === "--git-common-dir") gitReads.commonDir++;
      }
      return gitDouble.answer
        ? gitDouble.answer(command, args, options)
        : real.execa(command, args, options);
    },
  };
});

vi.mock("../../src/lib/exec.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  const { turnTmpdirRemovalDouble } = await import("../turn-tmpdir-removal-helpers.mjs");
  return {
    ...actual,
    exec: vi.fn(actual.exec),
    execBounded: turnTmpdirRemovalDouble(actual.execBounded),
  };
});

import { readState, statePaths, writeState } from "../../src/lib/runstate.mjs";
import { tryStateLock } from "../../src/lib/state-lock.mjs";
import { recordedStartTime } from "../../src/lib/process-identity.mjs";
import { reviewedState, snapshot } from "../../src/lib/snapshot.mjs";
import { ProcessReadError } from "../../src/lib/process-ancestry.mjs";
import { exec, ExecError } from "../../src/lib/exec.mjs";
import { runClaude } from "../../src/agents/claude.mjs";
import { runAgy } from "../../src/agents/agy.mjs";
import { withTurnTmpdir } from "../../src/lib/turn-tmpdir.mjs";
import { executeRoleCommand } from "../../src/role/index.mjs";
import {
  basicDeps,
  cleanup,
  dispatchArgv,
  INIT_OVERRIDES,
  newCleanRunRepo,
  newRunRepo,
  readRepoState,
  recordingAdapter,
  WORKER_REPLY,
  repos,
  setup,
  stdinPrompt,
  withRepo,
  ACCEPT,
  reviewerTurn,
} from "./helpers.mjs";
import { removePath } from "../fs-helpers.mjs";
import { CLEAN_REPO_HEAD, createTempRepo, gitWhileDotGitExists } from "../git-helpers.mjs";
import { PASSING_RUN, prGateGh } from "../gh-doubles.mjs";
import { createBarrierTest } from "../barrier-helpers.mjs";

const MODEL_REFUSAL =
  "The 'gpt-6.1' model is not supported when using Codex with a ChatGPT account.";

/** An adapter that fails every turn with a recognized model refusal for `model`. */
function refusingAdapter(model) {
  const adapter = recordingAdapter([]);
  adapter.run = async () => {
    throw Object.assign(new Error(MODEL_REFUSAL), { refusedModel: model });
  };
  return adapter;
}

// Every test body runs through a body barrier (issue #943)
const test = createBarrierTest();

// A directory that `gitWhileDotGitExists` treats as a work tree. Callers remove it
// with `removePath`.
async function createDotGitDir() {
  const dir = await mkdtemp(join(tmpdir(), "role-dispatch-dotgit-"));
  await mkdir(join(dir, ".git"));
  return dir;
}

afterEach(async () => {
  gitDouble.answer = null;
  gitReads.topLevel = 0;
  gitReads.commonDir = 0;
  await cleanup();
});

// Usefulness: verifies acceptance — two consecutive worker dispatches resume
// the same worker session; the adapter receives the persisted session id on
// the second call.
test("two consecutive worker dispatches resume the same worker session", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const worker = recordingAdapter([]);
  const agents = { fake1: worker, fake2: recordingAdapter([]) };

  const first = await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), {
    agents,
    stdin: stdinPrompt,
  });
  expect(first.exitCode).toBe(0);
  expect(first.payload).toMatchObject({
    role: "worker",
    status: "ok",
    report: { conclusion: "done", why: "tests pass", blockers: "none" },
  });

  const second = await executeRoleCommand(withRepo(dispatchArgv(), repo), {
    agents,
    stdin: stdinPrompt,
  });
  expect(second.exitCode).toBe(0);
  expect(worker.recorded.length).toBe(2);
  expect(worker.recorded[1].incomingSessionId).toBe("sess-1");

  const state = await readRepoState(repo);
  expect(state).toMatchObject({ stepsUsed: 2, lifecycle: "active" });
  expect(state.roles.worker.sessionId).toBe("sess-1");
});

// Usefulness: acceptance #1494 on the interactive path. The first worker turn carries the work tree
// edit rule, so a dispatched worker edits its run work tree and maps a path from another checkout.
test("the interactive worker preamble limits every edit to the run work tree", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const worker = recordingAdapter([]);

  const result = await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), {
    agents: { fake1: worker, fake2: recordingAdapter([]) },
    stdin: stdinPrompt,
  });

  expect(result.exitCode).toBe(0);
  const prompt = worker.recorded[0].prompt.replace(/\s+/g, " ");
  expect(prompt).toContain("Edit, create, and delete files only under the run work tree.");
  expect(prompt).toContain(
    "Before an edit with an absolute path, check that the path starts with the work tree root.",
  );
  expect(prompt).toContain(
    "A path that a tool returns for another checkout maps to the same relative path in the run work tree.",
  );
});

// Usefulness: acceptance #1533 on the interactive path. The dispatched first worker turn keeps the
// commit and push hook output. It reports the result in Checks, so a cut pre-push result cannot
// reach the parent as a missing check.
test("the interactive worker preamble keeps and reports the hook output", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const worker = recordingAdapter([]);

  const result = await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), {
    agents: { fake1: worker, fake2: recordingAdapter([]) },
    stdin: stdinPrompt,
  });

  expect(result.exitCode).toBe(0);
  const prompt = worker.recorded[0].prompt.replace(/\s+/g, " ");
  expect(prompt).toContain(
    "Write the output of `git commit` or `git push` into a file, then print the exit code and the failing and summary lines.",
  );
  expect(prompt).toContain(
    "Do not pipe `git commit` or `git push` through a filter that cuts the hook output or hides its exit code.",
  );
  expect(prompt).toContain("Report the hook result in Checks.");
});

// Usefulness: verifies acceptance — after an init call with --cwd set to a
// directory other than the process cwd, the session entry for --parent-session
// resolves to that run's state file through the shared helper.
test("session entry resolves a run dispatched into a different --cwd", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const runsRoot = process.env.AGENT_LOOP_RUNS_ROOT;

  await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), {
    ...basicDeps(),
  });

  const paths = statePaths({ cwd: repo, parentSession: "parent-sess-1" });
  expect(dirname(paths.sessionEntryFile)).toBe(join(runsRoot, "session-runs", "parent-sess-1"));
  // The entry holds the state file path; resolving it must reach the run that
  // was dispatched with --cwd pointing elsewhere.
  const stateFile = (await readFile(paths.sessionEntryFile, "utf8")).trim();
  expect(stateFile).toBe(paths.stateFile);
  const state = JSON.parse(await readFile(stateFile, "utf8"));
  expect(state).toMatchObject({ task: "Fix the flaky test.", cwd: repo });
});

// Usefulness: entry cleanup holds the session entry lock, so init must refuse before saving an
// active state that a re-init would then reject.
test("an init refused by the session entry lock writes no state", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const paths = statePaths({ cwd: repo, parentSession: "parent-sess-1" });
  const release = await tryStateLock(paths.sessionEntryLockFile, { createParent: false });
  try {
    const result = await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), {
      ...basicDeps(),
    });
    expect(result.exitCode).toBe(1);
    expect(result.payload.error).toContain("Session entry is locked");
  } finally {
    await release();
  }
  expect(await readState(paths.stateFile)).toBeNull();
});

// Usefulness: verifies acceptance — a worker dispatch under mode review-only
// exits non-zero and spawns no CLI.
test("review-only mode rejects a worker dispatch without spawning a CLI", async () => {
  const repo = await newCleanRunRepo(gitDouble);

  const init = withRepo(
    dispatchArgv(
      [
        "--task",
        "Review only.",
        "--parent-session",
        "parent-sess-1",
        "--mode",
        "review-only",
        "--worker",
        "fake1",
        "--reviewer",
        "fake2",
      ],
      "reviewer",
    ),
    repo,
  );
  await executeRoleCommand(init, {
    agents: { fake1: recordingAdapter([]), fake2: recordingAdapter([]) },
    stdin: stdinPrompt,
  });
  const state = await readRepoState(repo);
  expect(state.mode).toBe("review-only");

  const worker = recordingAdapter([]);
  const rejected = await executeRoleCommand(withRepo(dispatchArgv(), repo), {
    agents: { fake1: worker, fake2: worker },
    stdin: stdinPrompt,
  });
  expect(rejected.exitCode).toBe(1);
  expect(rejected.payload.error).toContain("mode review-only rejects --role worker");
  expect(worker.recorded.length).toBe(0);
  expect((await readRepoState(repo)).stepsUsed).toBe(state.stepsUsed);
});

// Usefulness: verifies an init dispatch against a `--cwd` that does not exist, or
// that is not inside a Git work tree, is refused before it writes a run state, so
// a refused init leaves nothing behind that a later call could resume (issue #327).
test("an init dispatch on a refused --cwd writes no run state", async () => {
  const repo = await newRunRepo();
  const notARepo = await mkdtemp(join(tmpdir(), "role-test-plain-"));
  repos.push(notARepo);
  const removed = join(repo, "removed-work-tree");
  const worker = recordingAdapter([]);
  const agents = { fake1: worker, fake2: recordingAdapter([]) };

  for (const cwd of [removed, notARepo]) {
    const result = await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), cwd), {
      agents,
      stdin: stdinPrompt,
    });
    expect(result.exitCode, cwd).toBe(1);
    expect(result.payload, cwd).toMatchObject({ status: "error" });
    expect(result.payload.error, cwd).toContain("--cwd must be inside a Git work tree");
    expect(await readState(statePaths({ cwd }).stateFile), cwd).toBeNull();
  }
  expect(worker.recorded.length).toBe(0);
});

// Usefulness: verifies the `--cwd` guard does not refuse a Git work tree whose
// path contains spaces, which would otherwise block every run in such a work tree
// on both the init dispatch and a later one (issue #352).
test("a dispatch in a Git work tree whose path contains spaces is not refused", async () => {
  await setup();
  const parent = await mkdtemp(join(tmpdir(), "role test spaced parent-"));
  repos.push(parent);
  const source = await createTempRepo();
  repos.push(source);
  const repo = join(parent, "my work tree");
  await rename(source, repo);
  const worker = recordingAdapter([]);
  const agents = { fake1: worker, fake2: recordingAdapter([]) };

  for (const overrides of [INIT_OVERRIDES, []]) {
    const result = await executeRoleCommand(withRepo(dispatchArgv(overrides), repo), {
      agents,
      stdin: stdinPrompt,
    });
    expect(result.exitCode).toBe(0);
    expect(result.payload).toMatchObject({ status: "ok" });
  }
  expect(worker.recorded.length).toBe(2);
});

// Usefulness: verifies a later dispatch at a live run's own `--cwd` is refused
// when that work tree stops being usable, once because the directory is gone and
// once because the Git metadata at an existing path is, so the turn neither
// charges a step nor changes the lifecycle of the run it belongs to. The refusal
// must reach the initialized run: the state file is named after the resolved
// `--cwd`, so a check against another path would read no state at all and prove
// nothing (issue #327).
//
// `git` is answered from memory, not spawned: two real repos cost this test the
// 15 s limit on a loaded Windows runner (issue #492). The double answers as a work
// tree only while the directory holds `.git`, so the refusal still follows from
// the work tree state on disk. The removed path fails as execa reports a missing
// `cwd` (no exit code, ENOENT), and the lost `.git` exits 128 as git does.
test("a later dispatch at the live run's own --cwd is refused and changes no run state", async () => {
  await setup();
  gitDouble.answer = gitWhileDotGitExists;
  const goneRepo = await createDotGitDir();
  repos.push(goneRepo);
  const brokenRepo = await createDotGitDir();
  repos.push(brokenRepo);
  const worker = recordingAdapter([]);
  const agents = { fake1: worker, fake2: recordingAdapter([]) };

  for (const repo of [goneRepo, brokenRepo]) {
    // The init copy of local files has no `git` answers in the double.
    const init = await executeRoleCommand(
      withRepo(dispatchArgv([...INIT_OVERRIDES, "--no-copy-local-files"]), repo),
      { agents, stdin: stdinPrompt },
    );
    expect(init.exitCode, repo).toBe(0);
  }
  // The worker's turn removed its work tree in one run, and in the other left the
  // path in place with no Git metadata at it, which a linked work tree with a
  // pruned gitdir also looks like.
  await removePath(goneRepo);
  await removePath(join(brokenRepo, ".git"));
  const before = [await readRepoState(goneRepo), await readRepoState(brokenRepo)];

  for (const [index, repo] of [goneRepo, brokenRepo].entries()) {
    const result = await executeRoleCommand(withRepo(dispatchArgv(), repo), {
      agents,
      stdin: stdinPrompt,
    });
    expect(result.exitCode, repo).toBe(1);
    expect(result.payload, repo).toMatchObject({ status: "error" });
    expect(result.payload.error, repo).toContain("--cwd must be inside a Git work tree");
    const after = await readRepoState(repo);
    expect(after, repo).toEqual(before[index]);
  }
  // The two init turns ran, and no later dispatch reached a child.
  expect(worker.recorded.length).toBe(2);
});

// Usefulness: verifies acceptance — a later call that supplies --worker against
// the null worker of a review-only run is rejected as a change after init
// instead of throwing on the missing role.
test("a later --worker against a null review-only worker is rejected", async () => {
  const repo = await newCleanRunRepo(gitDouble);

  const init = withRepo(
    dispatchArgv(
      [
        "--task",
        "Review only.",
        "--parent-session",
        "parent-sess-1",
        "--mode",
        "review-only",
        "--reviewer",
        "fake2",
      ],
      "reviewer",
    ),
    repo,
  );
  await executeRoleCommand(init, {
    agents: { fake2: recordingAdapter([]) },
    stdin: stdinPrompt,
  });

  const result = await executeRoleCommand(
    withRepo(dispatchArgv(["--worker", "fake1"], "reviewer"), repo),
    {
      agents: { fake1: recordingAdapter([]), fake2: recordingAdapter([]) },
      stdin: stdinPrompt,
    },
  );
  expect(result.exitCode).toBe(1);
  expect(result.payload.error).toContain("--worker cannot be changed after init");
});

// Usefulness: verifies acceptance — a dispatch past the step budget or in any
// terminal lifecycle exits non-zero and spawns no CLI.
test("dispatch past the step budget or in a terminal lifecycle is rejected", async () => {
  const repo = await newCleanRunRepo(gitDouble);

  const worker = recordingAdapter([]);
  const agents = { fake1: worker, fake2: recordingAdapter([]) };
  const first = await executeRoleCommand(
    withRepo(dispatchArgv([...INIT_OVERRIDES, "--max-steps", "1"]), repo),
    {
      agents,
      stdin: stdinPrompt,
    },
  );
  expect(first.exitCode).toBe(0);
  expect(worker.recorded.length).toBe(1);

  const over = await executeRoleCommand(withRepo(dispatchArgv(), repo), {
    agents,
    stdin: stdinPrompt,
  });
  expect(over.exitCode).toBe(1);
  expect(over.payload.error).toContain("Step budget exhausted");
  expect(worker.recorded.length).toBe(1);
  expect((await readRepoState(repo)).stepsUsed).toBe(1);

  await executeRoleCommand(withRepo(["abort", "--cwd", "<repo>", "--reason", "stop"], repo));
  const terminal = await executeRoleCommand(withRepo(dispatchArgv(), repo), {
    agents,
    stdin: stdinPrompt,
  });
  expect(terminal.exitCode).toBe(1);
  expect(terminal.payload.error).toContain("aborted");
  expect(worker.recorded.length).toBe(1);
});

// Usefulness: verifies acceptance #2066 — an ok dispatch envelope reports the step budget from the
// state file after the turn's charge, so the parent reports the figures without its own count.
test("an ok dispatch envelope reports the state budget after the charge", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const first = await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), basicDeps());
  expect(first.exitCode).toBe(0);
  const firstState = await readRepoState(repo);
  expect(first.payload).toMatchObject({
    stepsUsed: firstState.stepsUsed,
    maxSteps: firstState.maxSteps,
  });

  const second = await executeRoleCommand(withRepo(dispatchArgv(), repo), basicDeps());
  expect(second.exitCode).toBe(0);
  const secondState = await readRepoState(repo);
  expect(secondState.stepsUsed).toBe(2);
  expect(second.payload).toMatchObject({ stepsUsed: 2, maxSteps: secondState.maxSteps });
});

// Usefulness: verifies acceptance #2066 — an error envelope from a turn that ran carries the charged
// budget, so the parent can tell a failed turn from a refusal that charged no step.
test("an error turn reports the charged step budget from the state file", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const adapter = recordingAdapter([]);
  adapter.run = async () => {
    throw new Error("the provider failed");
  };

  const failed = await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), {
    agents: { fake1: adapter, fake2: recordingAdapter([]) },
    stdin: stdinPrompt,
  });
  expect(failed.exitCode).toBe(1);
  const state = await readRepoState(repo);
  expect(state.stepsUsed).toBe(1);
  expect(failed.payload).toMatchObject({
    status: "error",
    stepsUsed: 1,
    maxSteps: state.maxSteps,
  });
});

// Usefulness: verifies acceptance #2066 — when the final state write fails after the charge was
// saved, the error envelope reports the saved budget, not the refunded in-memory value that the
// failed write never persisted.
test("a final state write failure reports the last saved budget", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const paths = statePaths({ cwd: repo });
  let saved;
  const worker = {
    async run() {
      // The charge write is on disk. Replace the state file with a directory so the refunded
      // final write fails after that save.
      saved = JSON.parse(await readFile(paths.stateFile, "utf8"));
      await rm(paths.stateFile);
      await mkdir(paths.stateFile);
      throw Object.assign(new Error("The 'gpt-6.1' model is not supported"), {
        refusedModel: "gpt-6.1",
      });
    },
  };

  const result = await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), {
    agents: { fake1: worker, fake2: recordingAdapter([]) },
    stdin: stdinPrompt,
  });
  expect(saved.stepsUsed).toBe(1);
  expect(result.exitCode).toBe(1);
  expect(result.payload).toMatchObject({
    status: "error",
    stepsUsed: saved.stepsUsed,
    maxSteps: saved.maxSteps,
  });
});

// Usefulness: verifies acceptance #2066 — a budget-exhausted refusal charges no step and omits both
// fields, so the parent never reads an invented or stale count from a refused call.
test("a budget-exhausted refusal omits the budget fields and charges no step", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const worker = recordingAdapter([]);
  const agents = { fake1: worker, fake2: recordingAdapter([]) };
  await executeRoleCommand(withRepo(dispatchArgv([...INIT_OVERRIDES, "--max-steps", "1"]), repo), {
    agents,
    stdin: stdinPrompt,
  });

  const over = await executeRoleCommand(withRepo(dispatchArgv(), repo), {
    agents,
    stdin: stdinPrompt,
  });
  expect(over.exitCode).toBe(1);
  expect(over.payload.error).toContain("Step budget exhausted");
  expect(over.payload.stepsUsed).toBeUndefined();
  expect(over.payload.maxSteps).toBeUndefined();
  expect(worker.recorded.length).toBe(1);
  expect((await readRepoState(repo)).stepsUsed).toBe(1);
});

// Usefulness: verifies acceptance of #1565 — a first Codex turn that fails on a recognized model
// refusal charges no step and names the refused model, so the parent can run role set-model and
// dispatch again inside the same budget.
test("a first-turn model refusal charges no step and names the refused model", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const agents = { fake1: refusingAdapter("gpt-6.1"), fake2: recordingAdapter([]) };

  const refused = await executeRoleCommand(
    withRepo(dispatchArgv([...INIT_OVERRIDES, "--max-steps", "1"]), repo),
    { agents, stdin: stdinPrompt },
  );
  expect(refused.exitCode).toBe(1);
  expect(refused.payload).toMatchObject({
    role: "worker",
    status: "error",
    refusedModel: "gpt-6.1",
  });
  expect(refused.payload.error).toContain("model is not supported");

  const state = await readRepoState(repo);
  expect(state.stepsUsed).toBe(0);
  expect(state.turns).toEqual([
    expect.objectContaining({ role: "worker", status: "error", refusedModel: "gpt-6.1" }),
  ]);

  const repaired = await executeRoleCommand(withRepo(dispatchArgv(), repo), {
    agents: { fake1: recordingAdapter([]), fake2: recordingAdapter([]) },
    stdin: stdinPrompt,
  });
  expect(repaired.exitCode).toBe(0);
  expect((await readRepoState(repo)).stepsUsed).toBe(1);
});

// Usefulness: verifies acceptance #2066 — a refunded first-turn model refusal reports the refunded
// stepsUsed and the unchanged maxSteps, so the parent sees the budget it can still spend.
test("a refunded first-turn refusal reports the refunded stepsUsed", async () => {
  const repo = await newCleanRunRepo(gitDouble);

  const refused = await executeRoleCommand(
    withRepo(dispatchArgv([...INIT_OVERRIDES, "--max-steps", "1"]), repo),
    {
      agents: { fake1: refusingAdapter("gpt-6.1"), fake2: recordingAdapter([]) },
      stdin: stdinPrompt,
    },
  );
  expect(refused.exitCode).toBe(1);
  expect(refused.payload).toMatchObject({ status: "error", stepsUsed: 0, maxSteps: 1 });
  expect((await readRepoState(repo)).stepsUsed).toBe(0);
});

// Usefulness: verifies acceptance of #1565 on the observed reviewer case — the first turn of the
// reviewer role is refunded even though the worker already has a turn, so the role, not the run,
// decides which turn is first.
test("a first-turn reviewer model refusal charges no step after a worker turn", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), basicDeps());

  const refused = await executeRoleCommand(withRepo(dispatchArgv([], "reviewer"), repo), {
    agents: { fake1: recordingAdapter([]), fake2: refusingAdapter("gpt-6.1") },
    stdin: stdinPrompt,
  });
  expect(refused.exitCode).toBe(1);
  expect(refused.payload).toMatchObject({
    role: "reviewer",
    status: "error",
    refusedModel: "gpt-6.1",
  });

  const state = await readRepoState(repo);
  expect(state.stepsUsed).toBe(1);
  expect(state.turns).toEqual([
    expect.objectContaining({ role: "worker", status: "ok" }),
    expect.objectContaining({ role: "reviewer", status: "error" }),
  ]);
});

// Usefulness: verifies acceptance of #1565 — a first-turn failure that is not a model refusal
// still charges a step, so the refund is narrow.
test("a first-turn failure without a model refusal charges a step", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const adapter = recordingAdapter([]);
  adapter.run = async () => {
    throw new Error("the provider failed");
  };

  const failed = await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), {
    agents: { fake1: adapter, fake2: recordingAdapter([]) },
    stdin: stdinPrompt,
  });
  expect(failed.exitCode).toBe(1);
  expect(failed.payload.refusedModel).toBeUndefined();
  expect((await readRepoState(repo)).stepsUsed).toBe(1);
});

// Usefulness: verifies a first worker turn that failed with transient no-route charges its step
// and keeps the class in its turns entry, so set-model can read it and no step is refunded.
test("a first-turn no-route failure charges a step and keeps its class", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const adapter = recordingAdapter([]);
  adapter.run = async () => {
    throw Object.assign(new Error("Model unavailable"), { transient: "no-route" });
  };

  const failed = await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), {
    agents: { fake1: adapter, fake2: recordingAdapter([]) },
    stdin: stdinPrompt,
  });
  expect(failed.exitCode).toBe(1);
  expect(failed.payload.transient).toBe("no-route");
  expect(failed.payload.refusedModel).toBeUndefined();
  const state = await readRepoState(repo);
  expect(state.stepsUsed).toBe(1);
  expect(state.turns).toEqual([
    expect.objectContaining({ role: "worker", status: "error", transient: "no-route" }),
  ]);
});

// Usefulness: verifies issue #2543: the worker and reviewer envelopes and turns entries keep
// quotaExhausted, and a first turn of each role charges its step.
test("a quota stop reaches the envelope and turns entry of each role and charges the step", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const adapter = recordingAdapter([]);
  adapter.run = async () => {
    throw Object.assign(new Error("quota"), { quotaExhausted: true });
  };
  const agents = { fake1: adapter, fake2: adapter };

  const worker = await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), {
    agents,
    stdin: stdinPrompt,
  });
  const reviewer = await reviewerTurn(repo, agents);

  for (const { payload } of [worker, reviewer]) {
    expect(payload).toMatchObject({ status: "error", quotaExhausted: true });
    expect(payload.transient).toBeUndefined();
  }
  const state = await readRepoState(repo);
  expect(state.stepsUsed).toBe(2);
  expect(state.turns).toEqual([
    expect.objectContaining({ role: "worker", quotaExhausted: true }),
    expect.objectContaining({ role: "reviewer", quotaExhausted: true }),
  ]);
});

// Usefulness: verifies a rate-limit stop carries quotaResetAt into the envelope and turns entry.
// Not redundant: the quota test has no reset time, and no other test checks dispatch passthrough.
test("a rate-limit stop carries quotaResetAt into the envelope and turns entry", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const adapter = recordingAdapter([]);
  adapter.run = async () => {
    throw Object.assign(new Error("rate limited"), {
      quotaExhausted: true,
      quotaResetAt: "2099-01-01T00:00:00.000Z",
    });
  };
  const result = await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), {
    agents: { fake1: adapter, fake2: recordingAdapter([]) },
    stdin: stdinPrompt,
  });
  expect(result.payload).toMatchObject({
    status: "error",
    quotaExhausted: true,
    quotaResetAt: "2099-01-01T00:00:00.000Z",
  });
  const state = await readRepoState(repo);
  expect(state.turns[0]).toEqual(
    expect.objectContaining({
      role: "worker",
      quotaExhausted: true,
      quotaResetAt: "2099-01-01T00:00:00.000Z",
    }),
  );
});

// Usefulness: verifies acceptance of #1565 — a model refusal on a later turn charges a step as
// before, so only the first turn of the role is refunded.
test("a model refusal on a later turn charges a step", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), basicDeps());

  const refused = await executeRoleCommand(withRepo(dispatchArgv(), repo), {
    agents: { fake1: refusingAdapter("gpt-6.1"), fake2: recordingAdapter([]) },
    stdin: stdinPrompt,
  });
  expect(refused.exitCode).toBe(1);
  expect(refused.payload.refusedModel).toBe("gpt-6.1");

  const state = await readRepoState(repo);
  expect(state.stepsUsed).toBe(2);
  expect(state.turns).toHaveLength(2);
});

// Usefulness: verifies #1565 — a legacy state without `turns` cannot prove a first turn when the
// role kept a session from an earlier successful turn, so its refusal charges a step.
test("a legacy state with an earlier role turn charges a refusal", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const paths = statePaths({ cwd: repo });
  await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), basicDeps());

  const legacy = await readState(paths.stateFile);
  expect(legacy.roles.worker.sessionId).not.toBeNull();
  delete legacy.turns;
  delete legacy.turnsComplete;
  await writeState(paths.stateFile, legacy);

  const refused = await executeRoleCommand(withRepo(dispatchArgv(), repo), {
    agents: { fake1: refusingAdapter("gpt-6.1"), fake2: recordingAdapter([]) },
    stdin: stdinPrompt,
  });
  expect(refused.exitCode).toBe(1);
  expect((await readRepoState(repo)).stepsUsed).toBe(2);
});

// Usefulness: verifies #1565 — a legacy state that both roles already ran cannot refund a later
// refusal after a worker dispatch recreates a history that holds only the worker turn. The state
// has no `turnsComplete` mark, so the refund never applies.
test("a legacy state with both roles run does not refund a later reviewer refusal", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const paths = statePaths({ cwd: repo });
  await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), basicDeps());
  await executeRoleCommand(withRepo(dispatchArgv([], "reviewer"), repo), basicDeps());

  const legacy = await readState(paths.stateFile);
  expect(legacy.turns).toHaveLength(2);
  delete legacy.turns;
  delete legacy.turnsComplete;
  await writeState(paths.stateFile, legacy);

  const worker = await executeRoleCommand(withRepo(dispatchArgv(), repo), basicDeps());
  expect(worker.exitCode).toBe(0);
  expect((await readRepoState(repo)).turns).toHaveLength(1);

  const refused = await executeRoleCommand(withRepo(dispatchArgv([], "reviewer"), repo), {
    agents: { fake1: recordingAdapter([]), fake2: refusingAdapter("gpt-6.1") },
    stdin: stdinPrompt,
  });
  expect(refused.exitCode).toBe(1);
  expect((await readRepoState(repo)).stepsUsed).toBe(4);
});

// Usefulness: verifies the dispatch seam — the parsed verdict and report reach
// the payload, and the reviewer session id is recorded in state. Parser edge
// cases are unit-tested in tests/lib/report.test.mjs.
test("reviewer dispatch exposes the parsed verdict in the payload", async () => {
  const repo = await newCleanRunRepo(gitDouble);

  const reviewer = recordingAdapter([]);
  reviewer.run = async (state) => {
    state.sessionId = "rev-9";
    return ACCEPT;
  };
  await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), basicDeps());
  const args = withRepo(dispatchArgv([], "reviewer"), repo);
  const result = await executeRoleCommand(args, {
    agents: { fake1: recordingAdapter([]), fake2: reviewer },
    stdin: stdinPrompt,
  });
  expect(result.exitCode).toBe(0);
  expect(result.payload.verdict).toBe("accept");
  expect(result.payload.report).toEqual({
    conclusion: "done",
    why: "tests pass",
    blockers: "none",
    checks: "npm test",
    notes: null,
    deferred: null,
  });

  const state = await readRepoState(repo);
  expect(state.roles.reviewer.sessionId).toBe("rev-9");
  expect(state.lastResult.status).toBe("ok");
});

// Usefulness: verifies the reviewer envelope and the state file carry the
// runtime-owned reviewed state, and that all four fields match the work tree as
// the turn starts — a clean tree at a real head (issue #217).
test("reviewer dispatch carries the runtime reviewed state in envelope and state", async () => {
  const repo = await newRunRepo();

  const reviewer = recordingAdapter([]);
  await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), basicDeps());
  const before = await snapshot(repo);
  const expected = reviewedState(before);

  const result = await executeRoleCommand(withRepo(dispatchArgv([], "reviewer"), repo), {
    agents: { fake1: recordingAdapter([]), fake2: reviewer },
    stdin: stdinPrompt,
  });
  expect(result.exitCode).toBe(0);
  expect(result.payload.reviewed).toMatchObject({
    head: expected.head,
    clean: true,
    exact: true,
  });
  expect(result.payload.reviewed.digest).toBe(expected.digest);
  expect(result.payload.reviewed.head).toMatch(/^[0-9a-f]{40}$/);

  const state = await readRepoState(repo);
  expect(state.lastResult.reviewed).toEqual(result.payload.reviewed);
});

// Usefulness: verifies a reviewer turn over a work tree with an uncommitted
// change reports clean: false, so the parent can reject PR work on a dirty tree
// (issue #217).
test("reviewer dispatch reports clean: false on an uncommitted work tree", async () => {
  const repo = await newRunRepo();

  await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), basicDeps());
  await writeFile(join(repo, "init.txt"), "uncommitted change\n");

  const result = await executeRoleCommand(withRepo(dispatchArgv([], "reviewer"), repo), {
    agents: { fake1: recordingAdapter([]), fake2: recordingAdapter([]) },
    stdin: stdinPrompt,
  });
  expect(result.exitCode).toBe(0);
  expect(result.payload.reviewed.clean).toBe(false);
  expect(result.payload.reviewed.exact).toBe(true);
});

// Usefulness: verifies --transcript appends one invocation and one result
// event per dispatched turn, in the headless event shape, accumulated across
// calls.
test("dispatch appends invocation and result events to the transcript", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const paths = statePaths({ cwd: repo });
  const transcriptPath = join(paths.stateDir, "transcript.jsonl");

  await executeRoleCommand(
    withRepo(dispatchArgv([...INIT_OVERRIDES, "--transcript", transcriptPath]), repo),
    basicDeps(),
  );
  await executeRoleCommand(
    withRepo(dispatchArgv(["--transcript", transcriptPath]), repo),
    basicDeps(),
  );

  const events = (await readFile(transcriptPath, "utf8"))
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line));
  expect(events.map((event) => `${event.type}:${event.role}`)).toEqual([
    "invocation:worker",
    "result:worker",
    "invocation:worker",
    "result:worker",
  ]);
  for (const event of events) {
    expect(event.at).toEqual(expect.any(String));
    expect(event.stepsUsed).toEqual(expect.any(Number));
  }
});

// Usefulness: verifies a parsed report keeps the whole response in the transcript and state.lastResult.
test("dispatch keeps the full response in the transcript and state.lastResult", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const paths = statePaths({ cwd: repo });
  const transcriptPath = join(paths.stateDir, "transcript-full-response.jsonl");
  const response =
    "```agent-loop-report\n" +
    JSON.stringify({
      conclusion: "done",
      why: "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxEND",
      blockers: "none",
    }) +
    "\n```";
  await executeRoleCommand(
    withRepo(dispatchArgv([...INIT_OVERRIDES, "--transcript", transcriptPath]), repo),
    basicDeps(),
  );
  const worker = recordingAdapter([]);
  worker.run = async (state) => {
    state.sessionId = "sess-full-response";
    return response;
  };
  const result = await executeRoleCommand(
    withRepo(dispatchArgv(["--transcript", transcriptPath]), repo),
    { agents: { fake1: worker, fake2: recordingAdapter([]) }, stdin: stdinPrompt },
  );
  expect(result.exitCode).toBe(0);
  expect(result.payload.report).not.toBeNull();
  expect(result.payload).not.toHaveProperty("response");
  const state = await readRepoState(repo);
  expect(state.lastResult.response).toBe(response);
  const events = (await readFile(transcriptPath, "utf8"))
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line));
  const resultEvents = events.filter((event) => event.type === "result");
  expect(resultEvents[resultEvents.length - 1].result.response).toBe(response);
});

// Usefulness: verifies --prompt-file feeds the child prompt instead of stdin.
test("dispatch reads the prompt from --prompt-file", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const promptFile = join(repo, "prompt.txt");
  await writeFile(promptFile, "work from the file", "utf8");

  const worker = recordingAdapter([]);
  const args = withRepo(
    dispatchArgv([
      "--task",
      "Task.",
      "--parent-session",
      "parent-sess-1",
      "--worker",
      "fake1",
      "--reviewer",
      "fake2",
      "--prompt-file",
      promptFile,
    ]),
    repo,
  );
  await executeRoleCommand(args, { agents: { fake1: worker, fake2: recordingAdapter([]) } });
  expect(worker.recorded[0].prompt).toContain("work from the file");
});

// Usefulness: verifies an empty stdin prompt exits non-zero, charges no step,
// and spawns no CLI (regression: the empty check only covered --prompt-file).
test("empty stdin prompt is rejected without charging a step", async () => {
  const repo = await newCleanRunRepo(gitDouble);

  await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), basicDeps());
  const before = await readRepoState(repo);

  const worker = recordingAdapter([]);
  const result = await executeRoleCommand(withRepo(dispatchArgv(), repo), {
    agents: { fake1: worker, fake2: recordingAdapter([]) },
    stdin: async () => "   ",
  });
  expect(result.exitCode).toBe(1);
  expect(result.payload.status).toBe("error");
  expect(result.payload.error).toContain("Prompt on stdin is empty");
  expect(worker.recorded.length).toBe(0);
  const after = await readRepoState(repo);
  expect(after.stepsUsed).toBe(before.stepsUsed);
  expect(after.lifecycle).toBe("active");
});

// Usefulness: verifies acceptance — the first call after a crash marks
// `interrupted`, exits non-zero, and spawns no child, even with an explicit
// `--resume-interrupted`; a maintainer can resume on a later call.
test("resume-interrupted from dispatched marks interrupted first and runs no child", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const paths = statePaths({ cwd: repo });

  await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), basicDeps());
  const state = await readState(paths.stateFile);
  state.lifecycle = "dispatched";
  await writeState(paths.stateFile, state);

  const worker = recordingAdapter([]);
  const direct = await executeRoleCommand(withRepo(dispatchArgv(["--resume-interrupted"]), repo), {
    agents: { fake1: worker, fake2: recordingAdapter([]) },
    stdin: stdinPrompt,
  });
  expect(direct.exitCode).toBe(1);
  expect(direct.payload.status).toBe("error");
  expect(direct.payload.error).toContain("interrupted");
  expect(worker.recorded.length).toBe(0);
  expect((await readState(paths.stateFile)).lifecycle).toBe("interrupted");

  const resumed = await executeRoleCommand(withRepo(dispatchArgv(["--resume-interrupted"]), repo), {
    agents: { fake1: worker, fake2: recordingAdapter([]) },
    stdin: stdinPrompt,
  });
  expect(resumed.exitCode).toBe(0);
  expect(worker.recorded.length).toBe(1);
  const resumedState = await readState(paths.stateFile);
  expect(resumedState.lifecycle).toBe("active");
  expect(resumedState.resumeDecision).toBeTruthy();
});

// Usefulness: an init whose session entry write fails leaves no state, so a later init starts
// cleanly and spends its own step budget.
test("an init whose session entry write fails leaves no state for a retry", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const runsRoot = process.env.AGENT_LOOP_RUNS_ROOT;
  const paths = statePaths({ cwd: repo });
  // A file where the session entry directory belongs makes the entry write fail before the state.
  const blocker = join(runsRoot, "session-runs");
  await writeFile(blocker, "not a directory", "utf8");

  const init = await executeRoleCommand(
    withRepo(dispatchArgv([...INIT_OVERRIDES, "--max-steps", "1"]), repo),
    basicDeps(),
  );
  expect(init.exitCode).toBe(1);
  expect(init.payload.status).toBe("error");
  expect(await readState(paths.stateFile)).toBeNull();

  await rm(blocker);
  const worker = recordingAdapter([]);
  const retry = await executeRoleCommand(
    withRepo(dispatchArgv([...INIT_OVERRIDES, "--max-steps", "1"]), repo),
    { agents: { fake1: worker, fake2: recordingAdapter([]) }, stdin: stdinPrompt },
  );
  expect(retry.exitCode).toBe(0);
  expect(worker.recorded.length).toBe(1);
  expect(await readState(paths.stateFile)).toMatchObject({ stepsUsed: 1, maxSteps: 1 });
});

// Usefulness: verifies `--resume-interrupted` refuses a claude session that a live process holds, before the step is charged (#671, ADR 0031), which no other test covers.
test("resume-interrupted refuses a claude session that a live process holds", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const paths = statePaths({ cwd: repo });
  const heldId = "11111111-2222-4333-8444-555555555555";
  const worker = recordingAdapter([]);
  const deps = (processes) => ({
    agents: { claude: worker, fake2: recordingAdapter([]) },
    stdin: stdinPrompt,
    readProcessCommands: async () => processes,
  });

  await executeRoleCommand(
    withRepo(dispatchArgv(INIT_OVERRIDES.map((v) => (v === "fake1" ? "claude" : v))), repo),
    deps([]),
  );
  const state = await readState(paths.stateFile);
  state.lifecycle = "interrupted";
  state.roles.worker.sessionId = heldId;
  await writeState(paths.stateFile, state);
  const stepsBefore = state.stepsUsed;
  const recordedBefore = worker.recorded.length;

  const refused = await executeRoleCommand(
    withRepo(dispatchArgv(["--resume-interrupted"]), repo),
    deps([{ pid: 4242, command: `claude -p --session-id ${heldId} --model haiku` }]),
  );
  expect(refused.exitCode).toBe(1);
  expect(refused.payload.error).toMatch(new RegExp(`worker session ${heldId}.*process 4242`));
  expect(worker.recorded.length).toBe(recordedBefore);
  const after = await readState(paths.stateFile);
  expect(after.stepsUsed).toBe(stepsBefore);
  expect(after.lifecycle).toBe("interrupted");

  const resumed = await executeRoleCommand(
    withRepo(dispatchArgv(["--resume-interrupted"]), repo),
    deps([]),
  );
  expect(resumed.exitCode).toBe(0);
  expect(worker.recorded.at(-1).incomingSessionId).toBe(heldId);
});

// Usefulness: verifies a cancel of the process-table read during `--resume-interrupted` exits 130 with the SIGINT envelope and charges no step (#725, ADR 0031 decision 2), which the refusal test does not cover.
test("resume-interrupted exits 130 when the process-table read is canceled", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const paths = statePaths({ cwd: repo });
  const worker = recordingAdapter([]);
  const deps = {
    agents: { claude: worker, fake2: recordingAdapter([]) },
    stdin: stdinPrompt,
    readProcessCommands: async () => {
      throw new ProcessReadError("was canceled", { isCanceled: true });
    },
  };

  await executeRoleCommand(
    withRepo(dispatchArgv(INIT_OVERRIDES.map((v) => (v === "fake1" ? "claude" : v))), repo),
    { ...deps, readProcessCommands: async () => [] },
  );
  const state = await readState(paths.stateFile);
  state.lifecycle = "interrupted";
  state.roles.worker.sessionId = "11111111-2222-4333-8444-555555555555";
  await writeState(paths.stateFile, state);
  const recordedBefore = worker.recorded.length;

  const result = await executeRoleCommand(
    withRepo(dispatchArgv(["--resume-interrupted"]), repo),
    deps,
  );

  expect(result.exitCode).toBe(130);
  expect(result.payload).toEqual({ status: "error", error: "Interrupted by SIGINT" });
  expect(worker.recorded.length).toBe(recordedBefore);
  expect((await readState(paths.stateFile)).stepsUsed).toBe(state.stepsUsed);
});

// Usefulness: asserts one init dispatch runs 3 top-level reads and 2 common-directory reads, below the earlier 7 and 5.
test("one init dispatch holds the work tree identity read counts", async () => {
  const repo = await newRunRepo();
  const worker = recordingAdapter([]);
  gitReads.topLevel = 0;
  gitReads.commonDir = 0;

  const result = await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), {
    agents: { fake1: worker, fake2: recordingAdapter([]) },
    stdin: stdinPrompt,
  });

  expect(result.exitCode).toBe(0);
  expect(gitReads).toEqual({ topLevel: 3, commonDir: 2 });
});

// A `gh` double for the gate's reads of PR 42 whose required check `ci (macos-latest)`
// fails on the PR head `localHead`.
const failingCheckGh = (localHead) =>
  prGateGh(
    localHead,
    [],
    [{ ...PASSING_RUN, name: "ci (macos-latest)", conclusion: "failure" }],
    "ci (macos-latest)",
  );

// Usefulness: verifies acceptance — a run that declared a PR supplies the
// required-check status the runtime read to the reviewer turn and reports that
// read in the envelope and in the state file, so the parent can compare it with
// the reviewer Checks line (issue #320).
test("a declared PR supplies the runtime-read required-check status to the reviewer", async () => {
  // The case asserts no Git result, only the PR-check status, so every Git read is answered
  // from memory (`cleanRepoGit`) and the work tree starts no `git` process.
  const repo = await newCleanRunRepo(gitDouble);
  const reviewer = recordingAdapter([]);
  const agents = { fake1: recordingAdapter([]), fake2: reviewer };
  const init = dispatchArgv([...INIT_OVERRIDES, "--pr", "42"], "worker");
  await executeRoleCommand(withRepo(init, repo), {
    agents,
    stdin: stdinPrompt,
    gh: failingCheckGh(CLEAN_REPO_HEAD),
  });

  // The status read resolves the PR head and compares it with the local reviewed
  // head, then judges the required contexts on the check runs of that commit.
  const localHead = (await snapshot(repo)).head;
  const gh = failingCheckGh(localHead);
  const turn = await executeRoleCommand(withRepo(dispatchArgv([], "reviewer"), repo), {
    agents,
    stdin: stdinPrompt,
    gh,
  });

  expect(reviewer.recorded[0].prompt).toContain("ci (macos-latest)");
  expect(turn.payload).toMatchObject({ role: "reviewer", prChecks: { pr: 42, status: "failing" } });
  const state = await readRepoState(repo);
  expect(state.lastResult.prChecks).toMatchObject({ pr: 42, status: "failing" });
});

// Usefulness: verifies a synthetic token URL with doubled backslashes in a child response is
// redacted in the role state file and --transcript lines, including a nested report (issue #2403,
// ADR 0275).
test("a synthetic token URL in a child response is redacted in the role state and transcript", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const paths = statePaths({ cwd: repo });
  const transcriptPath = join(paths.stateDir, "transcript-token.jsonl");
  const b = "\\".repeat(2);
  const syntheticUrl = `https:${b}/${b}/raw.githubusercontent.com${b}/owner${b}/repo${b}/file?token=SYNTHETICTOKEN123&x=1`;
  const redactedUrl = `https:${b}/${b}/raw.githubusercontent.com${b}/owner${b}/repo${b}/file?token=[redacted:token]&x=1`;
  const response =
    "```agent-loop-report\n" +
    JSON.stringify({ conclusion: "done", why: `read ${syntheticUrl}`, blockers: "none" }) +
    "\n```";
  const result = await executeRoleCommand(
    withRepo(dispatchArgv([...INIT_OVERRIDES, "--transcript", transcriptPath]), repo),
    {
      agents: { fake1: recordingAdapter([response]), fake2: recordingAdapter([]) },
      stdin: stdinPrompt,
    },
  );
  expect(result.exitCode).toBe(0);
  const stateText = await readFile(paths.stateFile, "utf8");
  const state = JSON.parse(stateText);
  expect(state.lastResult.report.why).toBe(`read ${redactedUrl}`);
  expect(stateText).not.toContain("SYNTHETICTOKEN123");
  const transcript = await readFile(transcriptPath, "utf8");
  const resultEvent = transcript
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line))
    .find((event) => event.type === "result");
  expect(resultEvent.result.report.why).toBe(`read ${redactedUrl}`);
  expect(resultEvent.result.response).toContain("[redacted:token]");
  expect(transcript).not.toContain("SYNTHETICTOKEN123");
});

// Usefulness: the structured timedOut mark of a timed-out child turn stays out of the role
// envelope and the role state file, so both keep their earlier bytes.
test("a timed-out turn keeps timedOut out of the role envelope and state file", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const timeout = recordingAdapter([]);
  timeout.run = async () => {
    throw new ExecError("timeout", { timedOut: true });
  };
  const failed = await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), {
    agents: { fake1: timeout, fake2: recordingAdapter([]) },
    stdin: stdinPrompt,
  });
  expect(failed.exitCode).toBe(1);
  expect(failed.payload).toMatchObject({
    role: "worker",
    status: "error",
    error: expect.stringContaining("timed out after"),
  });
  expect(failed.payload).not.toHaveProperty("timedOut");
  const paths = statePaths({ cwd: repo });
  const text = await readFile(paths.stateFile, "utf8");
  expect(text).not.toContain('"timedOut"');
  const state = JSON.parse(text);
  expect(state.lastResult).not.toHaveProperty("timedOut");
  expect(state.turns.at(-1)).not.toHaveProperty("timedOut");
});

// Usefulness: verifies the turn child record takes the writer stamp, namespace-only form included,
// and not the start-time read, so a recovery of another namespace keeps the turn directory.
test("the recorded turn child holds the writer stamp", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  vi.mocked(recordedStartTime).mockResolvedValueOnce("linux-pidns:4026531836");
  let child;
  let dir;
  const worker = recordingAdapter([
    async (_state, _prompt, options) => {
      // The adapter reports the turn directory before its CLI, as `runAgent` does.
      return withTurnTmpdir(
        async () => {
          await options.onTurnChild(process.pid);
          ({ child, dir } = (await readRepoState(repo)).lastDispatch.turnTmpdir);
          return WORKER_REPLY;
        },
        { onCreated: options.onTurnTmpdir },
      );
    },
  ]);

  try {
    const result = await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), {
      agents: { fake1: worker, fake2: recordingAdapter([]) },
      stdin: stdinPrompt,
    });

    expect(result.exitCode).toBe(0);
    expect(child).toEqual({ pid: process.pid, startTime: "linux-pidns:4026531836" });
    expect(existsSync(dir)).toBe(false);
  } finally {
    // Restores the pass-through, also when the queued value was not read.
    vi.mocked(recordedStartTime).mockReset();
  }
});

const SURFACE_FILLER = "DISPATCH-SURFACE-FILLER-2714";
const SURFACE_BYTES = 300 * 1024;

const dispatchClaudeStdout = () =>
  JSON.stringify([
    { type: "system", subtype: "init", session_id: "s-dispatch" },
    {
      type: "assistant",
      session_id: "s-dispatch",
      message: { content: SURFACE_FILLER + "x".repeat(SURFACE_BYTES) },
    },
    {
      type: "result",
      is_error: true,
      session_id: "s-dispatch",
      result: "API Error: 401 authentication failed",
    },
  ]);

const dispatchAgyStdout = () =>
  JSON.stringify({
    conversation_id: "conv-dispatch",
    status: "ERROR",
    response: SURFACE_FILLER + "x".repeat(SURFACE_BYTES),
    error: "backend request failed",
  });

// Usefulness: verifies the dispatch envelope bounds a failed Claude turn, which the headless prompt test does not cover.
test("role dispatch bounds a failed Claude turn with 300 KB of stdout", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const stdout = dispatchClaudeStdout();
  vi.mocked(exec).mockRejectedValueOnce(
    new ExecError(`claude exited with code 1.\n\n${stdout}`, {
      command: "claude",
      exitCode: 1,
      stdout,
      stderr: "",
    }),
  );

  const result = await executeRoleCommand(
    withRepo(
      dispatchArgv(INIT_OVERRIDES.map((value) => (value === "fake1" ? "claude" : value))),
      repo,
    ),
    {
      agents: { claude: { run: runClaude }, fake2: recordingAdapter([]) },
      stdin: stdinPrompt,
    },
  );

  expect(result.exitCode).toBe(1);
  expect(result.payload).toMatchObject({ role: "worker", status: "error" });
  expect(result.payload.error).toContain("claude exited with code 1:");
  expect(result.payload.error).toContain("API Error: 401 authentication failed");
  expect(result.payload.error).not.toContain(SURFACE_FILLER);
  expect(Buffer.byteLength(JSON.stringify(result.payload))).toBeLessThan(4_000);
});

// Usefulness: verifies the dispatch envelope bounds a failed Antigravity turn, which the headless prompt test does not cover.
test("role dispatch bounds a failed Antigravity turn with 300 KB of stdout", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const stdout = dispatchAgyStdout();
  vi.mocked(exec).mockRejectedValueOnce(
    new ExecError(`agy exited with code 1.\n\n${stdout}`, {
      command: "agy",
      exitCode: 1,
      stdout,
      stderr: "",
    }),
  );

  const result = await executeRoleCommand(
    withRepo(
      dispatchArgv(INIT_OVERRIDES.map((value) => (value === "fake1" ? "agy" : value))),
      repo,
    ),
    {
      agents: { agy: { run: runAgy }, fake2: recordingAdapter([]) },
      stdin: stdinPrompt,
    },
  );

  expect(result.exitCode).toBe(1);
  expect(result.payload).toMatchObject({ role: "worker", status: "error" });
  expect(result.payload.error).toContain("agy exited with code 1:");
  expect(result.payload.error).toContain("backend request failed");
  expect(result.payload.error).not.toContain(SURFACE_FILLER);
  expect(Buffer.byteLength(JSON.stringify(result.payload))).toBeLessThan(4_000);
});
