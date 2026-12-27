import { mkdtemp, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { SPAWNED_RUN_ENV, spawnedRunMarker } from "../../src/lib/exec.mjs";
import { statePaths, writeState } from "../../src/lib/runstate.mjs";
import { executeRoleCommand, parseRoleArgs } from "../../src/role/index.mjs";
import { isolateCliHomes, restoreCliHomes } from "../env-helpers.mjs";
import { removePath } from "../fs-helpers.mjs";
import {
  cleanup,
  dispatchArgv,
  finishCall,
  initRun,
  newCleanRunRepo,
  readRepoState,
  recordingAdapter,
  REPORT,
  reviewerTurn,
  stdinPrompt,
  withRepo,
  ACCEPT,
} from "./helpers.mjs";

// `cleanRepoGit` doubles every Git guard and read of this case; `tests/git-helpers.mjs` lists them.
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

const startRun = async (options = {}) => {
  const repo = await newCleanRunRepo(gitDouble);
  return { repo, agents: await initRun(repo, options) };
};

afterEach(cleanup);
afterEach(() => {
  gitDouble.answer = null;
  vi.unstubAllEnvs();
});

const REFUSED = "The 'gpt-6.1' model is not supported when using Codex with a ChatGPT account.";

/** A failed turn that the adapter marks as a provider safety refusal (issue #2056). */
const providerSafetyRefusal = () =>
  Object.assign(new Error("codex exited with code 1."), { refusal: "provider-safety" });

const setModelArgv = (...flags) => [
  "set-model",
  "--cwd",
  "<repo>",
  "--parent-session",
  "parent-sess-1",
  ...flags,
];

const setModel = (repo, ...flags) =>
  executeRoleCommand(withRepo(setModelArgv(...flags), repo), {
    agents: { fake1: recordingAdapter([]), fake2: recordingAdapter([]) },
  });

const setModelOn = (repo, agents, ...flags) =>
  executeRoleCommand(withRepo(setModelArgv(...flags), repo), { agents });

/** Starts an OpenCode run for one role with no effort or the stored effort high. */
const startOpenCodeRoleRun = (role, effort = null) => {
  const effortFlags = effort ? [`--${role}-effort`, effort] : [];
  return role === "worker"
    ? startRun({
        initFlags: ["--worker", "opencode", "--worker-model", "p/m", ...effortFlags],
        agents: { opencode: recordingAdapter([]), fake2: recordingAdapter([]) },
      })
    : startRun({
        initFlags: ["--reviewer", "opencode", "--reviewer-model", "p/m", ...effortFlags],
      });
};

const openCodeSetModelFlags = (role, model, effort) => [
  `--${role}-model`,
  model,
  ...(effort ? [`--${role}-effort`, effort] : []),
  ...(role === "worker" ? ["--user-approved"] : []),
];

const refusalWayOutModel = (error, role) => {
  const match = error.match(new RegExp(`pass --${role}-model "([^"]+)"`));
  expect(match).not.toBeNull();
  return match[1];
};

/** An adapter that records the model of each turn and fails the turns while `refuse` returns true. */
function modelAdapter(refuse = () => false) {
  const adapter = recordingAdapter([]);
  adapter.models = [];
  adapter.run = async (state) => {
    adapter.models.push(state.model);
    if (refuse(state.model)) {
      throw new Error(REFUSED);
    }
    return "Conclusion: done\nWhy: ok\nBlockers: none";
  };
  return adapter;
}

/** A run whose reviewer completed an ok turn and then failed with a provider-safety refusal. */
async function startSafetyRefusedReviewerRun() {
  const seen = [];
  let call = 0;
  const reviewer = recordingAdapter([]);
  reviewer.run = async (state, prompt) => {
    call += 1;
    seen.push({ model: state.model, incomingSessionId: state.sessionId, prompt });
    if (state.sessionId === null) state.sessionId = `sess-${call}`;
    if (call === 2) throw providerSafetyRefusal();
    return ACCEPT;
  };
  const agents = { fake1: recordingAdapter([]), fake2: reviewer };
  const { repo } = await startRun({ initFlags: ["--reviewer-model", "gpt-6.1"], agents });
  expect((await reviewerTurn(repo, agents)).exitCode).toBe(0);
  expect((await reviewerTurn(repo, agents)).exitCode).toBe(1);
  return { repo, agents, reviewer, seen };
}

/** A run whose reviewer model the reviewer CLI refuses on the first reviewer turn. */
async function startRefusedReviewerRun() {
  const worker = modelAdapter();
  const reviewer = modelAdapter((model) => model === "gpt-6.1");
  const agents = { fake1: worker, fake2: reviewer };
  const { repo } = await startRun({ initFlags: ["--reviewer-model", "gpt-6.1"], agents });
  const failed = await reviewerTurn(repo, agents);
  expect(failed.exitCode).toBe(1);
  return { repo, agents, reviewer };
}

// Usefulness: verifies acceptance of #1254 — a reviewer model that the CLI refused is replaced on
// the same run, so the worker keeps its session and the next reviewer turn runs the valid model.
test("set-model replaces the model of a role that completed no turn and keeps the run", async () => {
  const { repo, agents, reviewer } = await startRefusedReviewerRun();
  const before = await readRepoState(repo);

  const result = await setModel(repo, "--reviewer-model", "gpt-6.1-sol");
  expect(result.exitCode).toBe(0);
  expect(result.payload).toEqual({
    status: "ok",
    lifecycle: "active",
    role: "reviewer",
    model: "gpt-6.1-sol",
    previousModel: "gpt-6.1",
  });

  const state = await readRepoState(repo);
  expect(state.roles.reviewer.model).toBe("gpt-6.1-sol");
  expect(state.roles.worker).toEqual(before.roles.worker);
  expect(state.stepsUsed).toBe(before.stepsUsed);
  expect(state.turns).toEqual(before.turns);
  expect(state.modelChanges).toEqual([
    { role: "reviewer", from: "gpt-6.1", to: "gpt-6.1-sol", at: expect.any(String) },
  ]);

  expect((await reviewerTurn(repo, agents)).exitCode).toBe(0);
  expect(reviewer.models).toEqual(["gpt-6.1", "gpt-6.1-sol"]);
});

// Usefulness: verifies #1274 — a same-model request succeeds without recording a change that did not
// happen, so the history lists only real replacements and the state file is not rewritten.
test("set-model succeeds on the current model without a history entry or a state write", async () => {
  const { repo } = await startRefusedReviewerRun();
  expect((await setModel(repo, "--reviewer-model", "gpt-6.1-sol")).exitCode).toBe(0);
  const { stateFile } = statePaths({ cwd: repo });
  const before = await readRepoState(repo);
  const mtimeBefore = (await stat(stateFile)).mtimeMs;

  const repeated = await setModel(repo, "--reviewer-model", "gpt-6.1-sol");
  expect(repeated.exitCode).toBe(0);
  expect(repeated.payload).toEqual({
    status: "ok",
    lifecycle: "active",
    role: "reviewer",
    model: "gpt-6.1-sol",
    previousModel: "gpt-6.1-sol",
  });
  expect(before.modelChanges).toHaveLength(1);
  expect(await readRepoState(repo)).toEqual(before);
  expect((await stat(stateFile)).mtimeMs).toBe(mtimeBefore);
});

// Usefulness: verifies the replacement cannot reach a role whose conversation already ran on the
// old model, so a later model change cannot split one session across two models.
test("set-model refuses a role that completed a turn", async () => {
  const { repo } = await startRun({ initFlags: ["--reviewer-model", "gpt-6.1"] });
  const before = await readRepoState(repo);
  expect(before.turns.map((turn) => [turn.role, turn.status])).toEqual([["worker", "ok"]]);

  const refused = await setModel(repo, "--worker-model", "other");
  expect(refused.exitCode).toBe(1);
  expect(refused.payload.error).toContain("completed a turn");
  expect(await readRepoState(repo)).toEqual(before);
});

// Usefulness: verifies a turn in flight or an unresolved one blocks the change, because the child
// of that turn can still run on the old model, and a terminal run takes no change.
test("set-model refuses a run that is not active", async () => {
  for (const lifecycle of ["dispatched", "interrupted"]) {
    const { repo } = await startRun({ initFlags: ["--reviewer-model", "gpt-6.1"] });
    const state = await readRepoState(repo);
    state.lifecycle = lifecycle;
    await writeState(statePaths({ cwd: repo }).stateFile, state);

    const refused = await setModel(repo, "--reviewer-model", "gpt-6.1-sol");
    expect(refused.exitCode, lifecycle).toBe(1);
    expect(refused.payload.error, lifecycle).toContain(lifecycle);
    expect((await readRepoState(repo)).roles.reviewer.model, lifecycle).toBe("gpt-6.1");
  }

  const { repo } = await startRun({ initFlags: ["--reviewer-model", "gpt-6.1"] });
  await executeRoleCommand(withRepo(["abort", "--cwd", "<repo>", "--reason", "stop"], repo));
  const ended = await setModel(repo, "--reviewer-model", "gpt-6.1-sol");
  expect(ended.payload.error).toBe("Run is already aborted.");
});

// Usefulness: verifies the call names exactly one role model, and the run's parent session id,
// so no call changes both roles at once or runs without the guard check that extend uses.
test("set-model refuses a missing or ambiguous model flag and a wrong parent session", async () => {
  const { repo } = await startRun({ initFlags: ["--reviewer-model", "gpt-6.1"] });
  const before = await readRepoState(repo);

  const none = await setModel(repo);
  expect(none.payload.error).toContain("exactly one of --worker-model and --reviewer-model");
  const both = await setModel(repo, "--worker-model", "a", "--reviewer-model", "b");
  expect(both.payload.error).toContain("exactly one of --worker-model and --reviewer-model");

  const noSession = await executeRoleCommand(
    withRepo(["set-model", "--cwd", "<repo>", "--reviewer-model", "b"], repo),
  );
  expect(noSession.payload.error).toContain("--parent-session");
  const wrong = await executeRoleCommand(
    withRepo(
      ["set-model", "--cwd", "<repo>", "--parent-session", "other", "--reviewer-model", "b"],
      repo,
    ),
  );
  expect(wrong.payload.error).toContain("does not match");
  expect(await readRepoState(repo)).toEqual(before);
});

// Usefulness: verifies a role that the run never configured, as the worker of a review-only run,
// has no model to replace.
test("set-model refuses a role that the run did not configure", async () => {
  const { repo } = await startRun({ initFlags: ["--mode", "review-only"], role: "reviewer" });
  const state = await readRepoState(repo);
  state.roles.worker = null;
  await writeState(statePaths({ cwd: repo }).stateFile, state);
  const refused = await setModel(repo, "--worker-model", "other");
  expect(refused.exitCode).toBe(1);
  expect(refused.payload.error).toContain("no worker");
});

// Usefulness: verifies a stored OpenCode effort refuses a variant model and names the stored effort.
test("set-model refuses an OpenCode model variant while a worker or reviewer holds a stored effort", async () => {
  const reviewerRun = await startRun({
    initFlags: ["--reviewer", "opencode", "--reviewer-model", "p/m", "--reviewer-effort", "high"],
  });
  const reviewerBefore = await readRepoState(reviewerRun.repo);
  const refusedReviewer = await setModel(reviewerRun.repo, "--reviewer-model", "p/m#low");
  expect(refusedReviewer.exitCode).toBe(1);
  expect(refusedReviewer.payload.error).toContain("already contains a variant");
  expect(refusedReviewer.payload.error).toContain('stored effort "high"');
  expect(refusedReviewer.payload.error).not.toContain("--reviewer-effort");
  expect((await readRepoState(reviewerRun.repo)).roles.reviewer.model).toBe("p/m");
  expect(await readRepoState(reviewerRun.repo)).toEqual(reviewerBefore);

  const workerRun = await startRun({
    initFlags: ["--worker", "opencode", "--worker-model", "p/m", "--worker-effort", "high"],
    agents: { opencode: recordingAdapter([]), fake2: recordingAdapter([]) },
  });
  const workerBefore = await readRepoState(workerRun.repo);
  const refusedWorker = await setModel(
    workerRun.repo,
    "--worker-model",
    "p/m#low",
    "--user-approved",
  );
  expect(refusedWorker.exitCode).toBe(1);
  expect(refusedWorker.payload.error).toContain("already contains a variant");
  expect(refusedWorker.payload.error).toContain('stored effort "high"');
  expect(refusedWorker.payload.error).not.toContain("--worker-effort");
  expect(await readRepoState(workerRun.repo)).toEqual(workerBefore);
});

// Usefulness: verifies each same-CLI OpenCode no-effort combination succeeds or names a succeeding call.
test("set-model names the OpenCode variant form when the role holds no effort", async () => {
  const reviewerRun = await startRun({
    initFlags: ["--reviewer", "opencode", "--reviewer-model", "opencode-go/deepseek-v4.1-flash"],
  });
  const reviewerBefore = await readRepoState(reviewerRun.repo);
  const reviewerRefused = await setModel(
    reviewerRun.repo,
    "--reviewer-model",
    "opencode-go/deepseek-v4.1-flash",
    "--reviewer-effort",
    "high",
  );
  expect(reviewerRefused.exitCode).toBe(1);
  expect(reviewerRefused.payload.error).toContain("omit --reviewer-effort");
  expect(reviewerRefused.payload.error).toContain(
    '--reviewer-model "opencode-go/deepseek-v4.1-flash#high"',
  );
  expect(await readRepoState(reviewerRun.repo)).toEqual(reviewerBefore);

  const workerRun = await startRun({
    initFlags: ["--worker", "opencode", "--worker-model", "p/m"],
    agents: { opencode: recordingAdapter([]), fake2: recordingAdapter([]) },
  });
  const workerBefore = await readRepoState(workerRun.repo);
  const workerRefused = await setModel(
    workerRun.repo,
    "--worker-model",
    "p/m",
    "--worker-effort",
    "high",
    "--user-approved",
  );
  expect(workerRefused.exitCode).toBe(1);
  expect(workerRefused.payload.error).toContain("omit --worker-effort");
  expect(workerRefused.payload.error).toContain('--worker-model "p/m#high"');
  expect(await readRepoState(workerRun.repo)).toEqual(workerBefore);

  for (const role of ["worker", "reviewer"]) {
    for (const model of ["p/replacement", "p/replacement#low"]) {
      for (const supplied of [null, "high"]) {
        const { repo } = await startOpenCodeRoleRun(role);
        const before = await readRepoState(repo);
        const result = await setModel(repo, ...openCodeSetModelFlags(role, model, supplied));
        if (supplied === null) {
          expect(result.exitCode, `${role} ${model} no effort`).toBe(0);
          expect((await readRepoState(repo)).roles[role]).toMatchObject({
            model,
            effort: null,
          });
          continue;
        }
        expect(result.exitCode, `${role} ${model} ${supplied}`).toBe(1);
        expect(await readRepoState(repo)).toEqual(before);
        const { error } = result.payload;
        expect(error).toContain("state holds: null");
        expect(error).toContain(`--${role}-effort`);
        if (model.includes("#")) {
          expect(error).toContain("already contains a variant");
          expect(error).not.toContain(`${model}#${supplied}`);
        } else {
          expect(error).toContain(`effort "${supplied}"`);
          expect(error).toContain(`${model}#${supplied}`);
        }
        const wayOut = refusalWayOutModel(error, role);
        const accepted = await setModel(repo, ...openCodeSetModelFlags(role, wayOut, null));
        expect(accepted.exitCode, `${role} way out ${wayOut}`).toBe(0);
        expect((await readRepoState(repo)).roles[role]).toMatchObject({
          model: wayOut,
          effort: null,
        });
      }
    }
  }
});

// Usefulness: verifies each same-CLI OpenCode stored-effort combination succeeds or names a succeeding call.
test("set-model keeps the stored OpenCode effort when the call changes the effort", async () => {
  const reviewerRun = await startRun({
    initFlags: ["--reviewer", "opencode", "--reviewer-model", "p/m", "--reviewer-effort", "high"],
  });
  const reviewerBefore = await readRepoState(reviewerRun.repo);
  const reviewerRefused = await setModel(
    reviewerRun.repo,
    "--reviewer-model",
    "p/new",
    "--reviewer-effort",
    "low",
  );
  expect(reviewerRefused.exitCode).toBe(1);
  expect(reviewerRefused.payload.error).toContain('stored effort "high"');
  expect(reviewerRefused.payload.error).toContain("stays and applies to the new model");
  expect(reviewerRefused.payload.error).toContain("omit --reviewer-effort");
  expect(reviewerRefused.payload.error).toContain("variant is refused");
  expect(await readRepoState(reviewerRun.repo)).toEqual(reviewerBefore);

  const workerRun = await startRun({
    initFlags: ["--worker", "opencode", "--worker-model", "p/m", "--worker-effort", "high"],
    agents: { opencode: recordingAdapter([]), fake2: recordingAdapter([]) },
  });
  const workerBefore = await readRepoState(workerRun.repo);
  const workerRefused = await setModel(
    workerRun.repo,
    "--worker-model",
    "p/new",
    "--worker-effort",
    "low",
    "--user-approved",
  );
  expect(workerRefused.exitCode).toBe(1);
  expect(workerRefused.payload.error).toContain('stored effort "high"');
  expect(workerRefused.payload.error).toContain("stays and applies to the new model");
  expect(workerRefused.payload.error).toContain("omit --worker-effort");
  expect(workerRefused.payload.error).toContain("variant is refused");
  expect(await readRepoState(workerRun.repo)).toEqual(workerBefore);

  for (const role of ["worker", "reviewer"]) {
    for (const model of ["p/replacement", "p/replacement#low"]) {
      for (const supplied of [null, "high", "low"]) {
        const { repo } = await startOpenCodeRoleRun(role, "high");
        const before = await readRepoState(repo);
        const result = await setModel(repo, ...openCodeSetModelFlags(role, model, supplied));
        const succeeds = !model.includes("#") && supplied !== "low";
        if (succeeds) {
          expect(result.exitCode, `${role} ${model} ${supplied}`).toBe(0);
          expect((await readRepoState(repo)).roles[role]).toMatchObject({
            model,
            effort: "high",
          });
          continue;
        }
        expect(result.exitCode, `${role} ${model} ${supplied}`).toBe(1);
        expect(await readRepoState(repo)).toEqual(before);
        const { error } = result.payload;
        expect(error).toContain('stored effort "high"');
        expect(error).toContain("variant");
        expect(error).toContain("refused");
        if (model.includes("#") && supplied !== null) {
          expect(error).not.toContain(`${model}#${supplied}`);
        }
        const wayOut = refusalWayOutModel(error, role);
        expect(wayOut).toBe("p/replacement");
        const accepted = await setModel(repo, ...openCodeSetModelFlags(role, wayOut, null));
        expect(accepted.exitCode, `${role} way out ${wayOut}`).toBe(0);
        expect((await readRepoState(repo)).roles[role]).toMatchObject({
          model: wayOut,
          effort: "high",
        });
      }
    }
  }
});

// Usefulness: verifies a variant model with an effort never yields a two-variant example.
test("set-model does not build a two-variant example for a model that already has one", async () => {
  const { repo } = await startRun({
    initFlags: ["--reviewer", "opencode", "--reviewer-model", "p/m"],
  });
  const before = await readRepoState(repo);
  const refused = await setModel(repo, "--reviewer-model", "p/m#low", "--reviewer-effort", "high");
  expect(refused.exitCode).toBe(1);
  expect(refused.payload.error).toContain("already contains a variant");
  expect(refused.payload.error).not.toContain("p/m#low#high");
  expect(await readRepoState(repo)).toEqual(before);
});

// Usefulness: verifies a spawned child of the run cannot change the model, as it cannot run extend.
test("set-model refuses a child caller of the run", async () => {
  const { repo } = await startRun({ initFlags: ["--reviewer-model", "gpt-6.1"] });
  vi.stubEnv(SPAWNED_RUN_ENV, spawnedRunMarker(repo));
  const refused = await setModel(repo, "--reviewer-model", "gpt-6.1-sol");
  expect(refused.exitCode).toBe(1);
  expect(refused.payload.error).toContain("child role");
  expect((await readRepoState(repo)).roles.reviewer.model).toBe("gpt-6.1");
});

// Usefulness: verifies dispatch still rejects a changed model, so set-model stays the only route.
test("dispatch still refuses a changed role model after init", async () => {
  const { repo } = await startRun({ initFlags: ["--reviewer-model", "gpt-6.1"] });
  const refused = await executeRoleCommand(
    withRepo(dispatchArgv(["--reviewer-model", "gpt-6.1-sol"], "reviewer"), repo),
    { stdin: stdinPrompt },
  );
  expect(refused.payload.error).toContain("--reviewer-model cannot be changed after init");
});

// Usefulness: verifies the role comes from the model flag alone, so a dispatch flag is refused.
test("set-model refuses --role", async () => {
  const { repo } = await startRun({ initFlags: ["--reviewer-model", "gpt-6.1"] });
  const refused = await setModel(repo, "--role", "reviewer", "--reviewer-model", "gpt-6.1-sol");
  expect(refused.payload.error).toBe("--role is only valid for dispatch.");
  expect(parseRoleArgs(setModelArgv("--reviewer-model", "m")).operation).toBe("set-model");
});

// Usefulness: verifies a role whose refused first turn kept a session id still takes set-model, and
// that the next dispatch resumes that kept session on the new model, where a new run would not.
test("set-model accepts a role whose failed first turn kept a session id and the next dispatch resumes it", async () => {
  const seen = [];
  const reviewer = recordingAdapter([]);
  reviewer.run = async (state) => {
    seen.push({ model: state.model, incomingSessionId: state.sessionId });
    state.sessionId = "sess-kept";
    if (state.model === "gpt-6.1") throw new Error(REFUSED);
    return "Conclusion: done\nWhy: ok\nBlockers: none";
  };
  const agents = { fake1: modelAdapter(), fake2: reviewer };
  const { repo } = await startRun({ initFlags: ["--reviewer-model", "gpt-6.1"], agents });
  expect((await reviewerTurn(repo, agents)).exitCode).toBe(1);
  expect((await readRepoState(repo)).roles.reviewer.sessionId).toBe("sess-kept");

  expect((await setModel(repo, "--reviewer-model", "gpt-6.1-sol")).exitCode).toBe(0);
  expect((await readRepoState(repo)).roles.reviewer.sessionId).toBe("sess-kept");

  expect((await reviewerTurn(repo, agents)).exitCode).toBe(0);
  expect(seen).toEqual([
    { model: "gpt-6.1", incomingSessionId: null },
    { model: "gpt-6.1-sol", incomingSessionId: "sess-kept" },
  ]);
});

// Usefulness: verifies acceptance of #2065 — a reviewer that keeps an ok turn and then fails with a
// provider-safety refusal takes a model change, starts a new session with the init task, and keeps
// the worker session, so a recurring refusal no longer needs abort and a new run.
test("set-model accepts a reviewer whose latest turn is a provider-safety refusal and restarts its session", async () => {
  const { repo, agents, seen } = await startSafetyRefusedReviewerRun();
  const before = await readRepoState(repo);
  expect(before.turns.at(-1)).toMatchObject({
    role: "reviewer",
    status: "error",
    refusal: "provider-safety",
  });
  expect(before.roles.reviewer.sessionId).toBe("sess-1");
  const workerBefore = before.roles.worker.sessionId;
  const paths = statePaths({ cwd: repo });
  const seeded = await readRepoState(repo);
  seeded.roles.reviewer.pendingFullRules = true;
  await writeState(paths.stateFile, seeded);

  const result = await setModel(repo, "--reviewer-model", "gpt-6.1-sol");
  expect(result.exitCode).toBe(0);
  expect(result.payload).toEqual({
    status: "ok",
    lifecycle: "active",
    role: "reviewer",
    model: "gpt-6.1-sol",
    previousModel: "gpt-6.1",
  });

  const changed = await readRepoState(repo);
  expect(changed.modelChanges).toEqual([
    { role: "reviewer", from: "gpt-6.1", to: "gpt-6.1-sol", at: expect.any(String) },
  ]);
  expect(changed.roles.reviewer).toMatchObject({ model: "gpt-6.1-sol", sessionId: null });
  expect(changed.roles.reviewer.pendingFullRules).toBeUndefined();
  expect(changed.roles.worker.sessionId).toBe(workerBefore);
  expect(changed.stepsUsed).toBe(before.stepsUsed);
  expect(changed.turns).toEqual(before.turns);

  expect((await reviewerTurn(repo, agents)).exitCode).toBe(0);
  expect(seen.at(-1)).toMatchObject({ model: "gpt-6.1-sol", incomingSessionId: null });
  expect(seen.at(-1).prompt).toContain("Init task:\nFix the flaky test.");
  expect(seen.at(-1).prompt).toContain("Review scope, in addition to the task below:");
  expect(seen.at(-1).prompt).not.toContain("The first-turn rules still hold.");
});

// Usefulness: verifies the first-refusal case of #2065 — a reviewer whose only turn is a
// provider-safety refusal that kept a session id starts a new session on the next dispatch, with
// the new model and the init task, so no refused thread is resumed.
test("set-model starts a new reviewer session after a first provider-safety refusal that kept an id", async () => {
  const seen = [];
  const reviewer = recordingAdapter([]);
  reviewer.run = async (state, prompt) => {
    seen.push({ model: state.model, incomingSessionId: state.sessionId, prompt });
    if (seen.length === 1) {
      state.sessionId = "sess-refused";
      throw providerSafetyRefusal();
    }
    return ACCEPT;
  };
  const agents = { fake1: recordingAdapter([]), fake2: reviewer };
  const { repo } = await startRun({ initFlags: ["--reviewer-model", "gpt-6.1"], agents });
  expect((await reviewerTurn(repo, agents)).exitCode).toBe(1);
  const before = await readRepoState(repo);
  expect(
    before.turns.filter((turn) => turn.role === "reviewer").map((turn) => turn.status),
  ).toEqual(["error"]);
  expect(before.turns.find((turn) => turn.role === "reviewer").refusal).toBe("provider-safety");
  expect(before.roles.reviewer.sessionId).toBe("sess-refused");

  const changed = await setModel(repo, "--reviewer-model", "gpt-6.1-sol");
  expect(changed.exitCode).toBe(0);
  expect((await readRepoState(repo)).roles.reviewer).toMatchObject({
    model: "gpt-6.1-sol",
    sessionId: null,
  });
  expect((await readRepoState(repo)).modelChanges).toEqual([
    { role: "reviewer", from: "gpt-6.1", to: "gpt-6.1-sol", at: expect.any(String) },
  ]);

  expect((await reviewerTurn(repo, agents)).exitCode).toBe(0);
  expect(seen.at(-1)).toMatchObject({ model: "gpt-6.1-sol", incomingSessionId: null });
  expect(seen.at(-1).prompt).toContain("Init task:\nFix the flaky test.");
  expect(seen.at(-1).prompt).toContain("Review scope, in addition to the task below:");
  expect(seen.at(-1).prompt).not.toContain("The first-turn rules still hold.");
});

// Usefulness: verifies a reviewer with an ok turn and no provider-safety refusal stays refused, so
// the exception cannot split an ordinary conversation across two models.
test("set-model refuses a reviewer with an ok turn and no provider-safety refusal", async () => {
  const { repo, agents } = await startRun({ initFlags: ["--reviewer-model", "gpt-6.1"] });
  expect((await reviewerTurn(repo, agents)).exitCode).toBe(0);
  const before = await readRepoState(repo);

  const refused = await setModel(repo, "--reviewer-model", "gpt-6.1-sol");
  expect(refused.exitCode).toBe(1);
  expect(refused.payload.error).toContain("completed a turn");
  expect(await readRepoState(repo)).toEqual(before);
});

// Usefulness: verifies a provider-safety refusal that a later ok turn clears no longer permits the
// change, so only the latest turn decides the exception.
test("set-model refuses a reviewer whose provider-safety refusal a later ok turn followed", async () => {
  let call = 0;
  const reviewer = recordingAdapter([]);
  reviewer.run = async (state) => {
    call += 1;
    if (state.sessionId === null) state.sessionId = "sess-1";
    if (call === 2) throw providerSafetyRefusal();
    return ACCEPT;
  };
  const agents = { fake1: recordingAdapter([]), fake2: reviewer };
  const { repo } = await startRun({ initFlags: ["--reviewer-model", "gpt-6.1"], agents });
  expect((await reviewerTurn(repo, agents)).exitCode).toBe(0);
  expect((await reviewerTurn(repo, agents)).exitCode).toBe(1);
  expect((await reviewerTurn(repo, agents)).exitCode).toBe(0);
  const before = await readRepoState(repo);
  expect(before.turns.at(-1).status).toBe("ok");

  const refused = await setModel(repo, "--reviewer-model", "gpt-6.1-sol");
  expect(refused.exitCode).toBe(1);
  expect(refused.payload.error).toContain("completed a turn");
  expect(await readRepoState(repo)).toEqual(before);
});

// Usefulness: verifies only the latest turn decides the exception, so a model refusal after an
// earlier provider-safety refusal refuses the change and no refused thread is dropped by mistake.
test("set-model refuses a reviewer whose provider-safety refusal a later model refusal followed", async () => {
  let call = 0;
  const reviewer = recordingAdapter([]);
  reviewer.run = async (state) => {
    call += 1;
    if (state.sessionId === null) state.sessionId = "sess-1";
    if (call === 2) throw providerSafetyRefusal();
    if (call === 3) {
      throw Object.assign(new Error(REFUSED), { refusedModel: "gpt-6.1" });
    }
    return ACCEPT;
  };
  const agents = { fake1: recordingAdapter([]), fake2: reviewer };
  const { repo } = await startRun({ initFlags: ["--reviewer-model", "gpt-6.1"], agents });
  expect((await reviewerTurn(repo, agents)).exitCode).toBe(0);
  expect((await reviewerTurn(repo, agents)).exitCode).toBe(1);
  expect((await reviewerTurn(repo, agents)).exitCode).toBe(1);
  const before = await readRepoState(repo);
  expect(before.turns.at(-1)).toMatchObject({ role: "reviewer", status: "error" });
  expect(before.turns.at(-1).refusal).toBeUndefined();
  expect(before.roles.reviewer.sessionId).toBe("sess-1");

  const refused = await setModel(repo, "--reviewer-model", "gpt-6.1-sol");
  expect(refused.exitCode).toBe(1);
  expect(refused.payload.error).toContain("completed a turn");
  expect(await readRepoState(repo)).toEqual(before);
});

// Usefulness: verifies a finished run refuses the change, so a terminal run takes no model change.
test("set-model refuses a finished run", async () => {
  const { repo } = await startRun({ initFlags: ["--reviewer-model", "gpt-6.1"] });
  expect((await finishCall(repo)).exitCode).toBe(0);
  const before = await readRepoState(repo);
  expect(before.lifecycle).toBe("finished");

  const refused = await setModel(repo, "--reviewer-model", "gpt-6.1-sol");
  expect(refused.exitCode).toBe(1);
  expect(refused.payload.error).toBe("Run is already finished.");
  expect(await readRepoState(repo)).toEqual(before);
});

// Usefulness: verifies the exception names the reviewer only, so a worker whose provider-safety
// refusal follows an ok turn keeps the rule that a conversation on the old model is refused.
test("set-model refuses a worker after a provider-safety refusal that an ok turn preceded", async () => {
  const failing = recordingAdapter([
    () => {
      throw providerSafetyRefusal();
    },
  ]);
  const { repo } = await startRun({ initFlags: ["--reviewer-model", "gpt-6.1"] });
  const failed = await executeRoleCommand(withRepo(dispatchArgv([], "worker"), repo), {
    agents: { fake1: failing, fake2: recordingAdapter([]) },
    stdin: stdinPrompt,
  });
  expect(failed.payload.refusal).toBe("provider-safety");
  const before = await readRepoState(repo);

  const refused = await setModel(repo, "--worker-model", "gpt-6.1-sol");
  expect(refused.exitCode).toBe(1);
  expect(refused.payload.error).toContain("completed a turn");
  expect(await readRepoState(repo)).toEqual(before);
});

// Usefulness: verifies a state file with no turn history is still refused on the provider-safety
// path, because it cannot prove the latest turn.
test("set-model refuses a run with no turn history", async () => {
  const { repo } = await startRun({ initFlags: ["--reviewer-model", "gpt-6.1"] });
  const state = await readRepoState(repo);
  delete state.turns;
  await writeState(statePaths({ cwd: repo }).stateFile, state);
  const before = await readRepoState(repo);

  const refused = await setModel(repo, "--reviewer-model", "gpt-6.1-sol");
  expect(refused.exitCode).toBe(1);
  expect(refused.payload.error).toContain("kept no turn history");
  expect(await readRepoState(repo)).toEqual(before);
});

// Usefulness: verifies a same-model request on the provider-safety path writes no state, so the
// reviewer session is not reset by a change that did not happen.
test("set-model succeeds on the current model on the provider-safety path without a state write", async () => {
  const { repo } = await startSafetyRefusedReviewerRun();
  const { stateFile } = statePaths({ cwd: repo });
  const before = await readRepoState(repo);
  const mtimeBefore = (await stat(stateFile)).mtimeMs;

  const repeated = await setModel(repo, "--reviewer-model", "gpt-6.1");
  expect(repeated.exitCode).toBe(0);
  expect(repeated.payload).toEqual({
    status: "ok",
    lifecycle: "active",
    role: "reviewer",
    model: "gpt-6.1",
    previousModel: "gpt-6.1",
  });
  expect(await readRepoState(repo)).toEqual(before);
  expect((await stat(stateFile)).mtimeMs).toBe(mtimeBefore);
  expect(before.roles.reviewer.sessionId).toBe("sess-1");
});

// Usefulness: verifies a CLI switch on a run that is not active is refused, so no change reaches a
// run whose turn can still run on the old CLI.
test("set-model refuses a CLI switch on a run that is not active", async () => {
  for (const lifecycle of ["dispatched", "interrupted"]) {
    const { repo } = await startRun({ initFlags: ["--reviewer-model", "gpt-6.1"] });
    const state = await readRepoState(repo);
    state.lifecycle = lifecycle;
    await writeState(statePaths({ cwd: repo }).stateFile, state);

    const refused = await setModel(repo, "--reviewer", "fake1", "--reviewer-model", "gpt-6.1-sol");
    expect(refused.exitCode, lifecycle).toBe(1);
    expect(refused.payload.error, lifecycle).toContain(lifecycle);
    expect((await readRepoState(repo)).roles.reviewer.kind, lifecycle).toBe("fake2");
  }

  const { repo } = await startRun({ initFlags: ["--reviewer-model", "gpt-6.1"] });
  await executeRoleCommand(withRepo(["abort", "--cwd", "<repo>", "--reason", "stop"], repo));
  const ended = await setModel(repo, "--reviewer", "fake1", "--reviewer-model", "gpt-6.1-sol");
  expect(ended.payload.error).toBe("Run is already aborted.");
});

// Usefulness: verifies a CLI switch needs a latest reviewer turn that is a provider-safety refusal,
// with or without a turn, so the exception cannot move an ordinary conversation to another CLI.
test("set-model refuses a CLI switch without a latest provider-safety refusal", async () => {
  for (const withOkTurn of [false, true]) {
    const { repo, agents } = await startRun({ initFlags: ["--reviewer-model", "gpt-6.1"] });
    if (withOkTurn) {
      expect((await reviewerTurn(repo, agents)).exitCode).toBe(0);
    }
    const before = await readRepoState(repo);

    const refused = await setModel(repo, "--reviewer", "fake1", "--reviewer-model", "gpt-6.1-sol");
    expect(refused.exitCode, String(withOkTurn)).toBe(1);
    if (!withOkTurn) {
      expect(refused.payload.error).toContain("provider-safety");
    }
    expect(await readRepoState(repo), String(withOkTurn)).toEqual(before);
  }
});

// Usefulness: verifies an unknown or unsupported reviewer CLI is refused, so a CLI switch cannot
// leave the run with a kind that no adapter can run.
test("set-model refuses an unknown or unsupported reviewer CLI", async () => {
  const { repo } = await startSafetyRefusedReviewerRun();
  const before = await readRepoState(repo);

  for (const kind of ["nope", "fake9", "constructor"]) {
    const refused = await setModel(repo, "--reviewer", kind, "--reviewer-model", "gpt-6.1-sol");
    expect(refused.exitCode, kind).toBe(1);
    expect(refused.payload.error, kind).toContain("Unsupported reviewer CLI");
    expect(await readRepoState(repo), kind).toEqual(before);
  }
});

// Usefulness: verifies a CLI switch validates the model and effort against the new CLI, so an
// invalid pair is refused before any state changes.
test("set-model refuses a CLI change with an invalid model or effort for the new CLI", async () => {
  const { repo } = await startSafetyRefusedReviewerRun();
  const before = await readRepoState(repo);

  const refused = await setModel(
    repo,
    "--reviewer",
    "opencode",
    "--reviewer-model",
    "p/m#low",
    "--reviewer-effort",
    "high",
  );
  expect(refused.exitCode).toBe(1);
  expect(refused.payload.error).toContain("already contains a variant");
  expect(await readRepoState(repo)).toEqual(before);
});

// Usefulness: verifies a CLI switch after a provider-safety refusal starts the new CLI in a new
// session with the init task, and keeps the worker session, the step count, and the turn history.
test("set-model switches the reviewer CLI and the next dispatch starts a new session with the init task", async () => {
  const newCliCalls = [];
  const newReviewer = {
    async run(state, prompt) {
      newCliCalls.push({ kind: state.kind, incomingSessionId: state.sessionId, prompt });
      state.sessionId = "sess-new-cli";
      return REPORT + "\nVerdict: accept";
    },
  };
  let oldCalls = 0;
  const oldReviewer = recordingAdapter([]);
  oldReviewer.run = async (state) => {
    oldCalls += 1;
    if (state.sessionId === null) state.sessionId = "sess-old-cli";
    if (oldCalls === 1) throw providerSafetyRefusal();
    return REPORT + "\nVerdict: accept";
  };
  const agents = {
    fake1: recordingAdapter([]),
    fake2: oldReviewer,
    fake3: newReviewer,
  };
  const { repo } = await startRun({ initFlags: ["--reviewer-model", "gpt-6.1"], agents });
  expect((await reviewerTurn(repo, agents)).exitCode).toBe(1);
  const before = await readRepoState(repo);
  expect(before.roles.reviewer).toMatchObject({ kind: "fake2", sessionId: "sess-old-cli" });

  const changed = await setModelOn(
    repo,
    agents,
    "--reviewer",
    "fake3",
    "--reviewer-model",
    "gpt-6.1-sol",
    "--reviewer-effort",
    "high",
  );
  expect(changed.exitCode).toBe(0);
  expect(changed.payload).toEqual({
    status: "ok",
    lifecycle: "active",
    role: "reviewer",
    model: "gpt-6.1-sol",
    previousModel: "gpt-6.1",
    kind: "fake3",
    previousKind: "fake2",
  });

  const after = await readRepoState(repo);
  expect(after.roles.reviewer).toMatchObject({
    kind: "fake3",
    model: "gpt-6.1-sol",
    effort: "high",
    sessionId: null,
  });
  expect(after.cliChanges).toEqual([
    { role: "reviewer", from: "fake2", to: "fake3", at: expect.any(String) },
  ]);
  expect(after.modelChanges).toEqual([
    { role: "reviewer", from: "gpt-6.1", to: "gpt-6.1-sol", at: expect.any(String) },
  ]);
  expect(after.roles.worker).toEqual(before.roles.worker);
  expect(after.stepsUsed).toBe(before.stepsUsed);
  expect(after.turns).toEqual(before.turns);

  expect((await reviewerTurn(repo, agents)).exitCode).toBe(0);
  expect(newCliCalls).toHaveLength(1);
  expect(newCliCalls[0]).toMatchObject({ kind: "fake3", incomingSessionId: null });
  expect(newCliCalls[0].prompt).toContain("Init task:\nFix the flaky test.");
  expect(newCliCalls[0].prompt).toContain("Review scope, in addition to the task below:");
  expect(newCliCalls[0].prompt).not.toContain("The first-turn rules still hold.");
  expect(oldCalls).toBe(1);
});

// Usefulness: verifies a CLI switch cannot drop a stored Codex reviewer sandbox on a CLI that does
// not support it, and names the option in the refusal.
test("set-model refuses a CLI switch that would drop a stored reviewer sandbox", async () => {
  const reviewer = {
    async run() {
      throw providerSafetyRefusal();
    },
  };
  const agents = { fake1: recordingAdapter([]), codex: reviewer };
  const { repo } = await startRun({
    initFlags: [
      "--reviewer",
      "codex",
      "--reviewer-model",
      "gpt-6.1",
      "--reviewer-sandbox",
      "read-only",
    ],
    agents,
  });
  expect((await reviewerTurn(repo, agents)).exitCode).toBe(1);
  const before = await readRepoState(repo);
  expect(before.roles.reviewer).toMatchObject({ kind: "codex" });
  expect(before.reviewerSandbox).toBe("read-only");

  const refused = await setModelOn(
    repo,
    agents,
    "--reviewer",
    "opencode",
    "--reviewer-model",
    "p/m",
    "--reviewer-effort",
    "high",
  );
  expect(refused.exitCode).toBe(1);
  expect(refused.payload.error).toContain("--reviewer-sandbox");
  expect(await readRepoState(repo)).toEqual(before);
});

// Usefulness: verifies the CLI-switch path applies init's model rule, so a Copilot model that init
// accepts is not refused by a stricter pattern check (ADR 0049).
test("set-model accepts a Copilot model that init accepts", async () => {
  const { repo } = await startSafetyRefusedReviewerRun();

  const changed = await setModel(
    repo,
    "--reviewer",
    "copilot",
    "--reviewer-model",
    "mai-code-1.1-flash",
  );
  expect(changed.exitCode).toBe(0);
  const after = await readRepoState(repo);
  expect(after.roles.reviewer).toMatchObject({
    kind: "copilot",
    model: "mai-code-1.1-flash",
    sessionId: null,
  });
  expect(after.cliChanges).toEqual([
    { role: "reviewer", from: "fake2", to: "copilot", at: expect.any(String) },
  ]);
});

// Usefulness: verifies a --reviewer value that names the current CLI follows the model-only path,
// so naming the current model writes no cliChanges and no state.
test("set-model treats the current CLI as the model-only path without a state write", async () => {
  const { repo } = await startSafetyRefusedReviewerRun();
  const { stateFile } = statePaths({ cwd: repo });
  const before = await readRepoState(repo);
  const mtimeBefore = (await stat(stateFile)).mtimeMs;

  const repeated = await setModel(repo, "--reviewer", "fake2", "--reviewer-model", "gpt-6.1");
  expect(repeated.exitCode).toBe(0);
  expect(repeated.payload).toEqual({
    status: "ok",
    lifecycle: "active",
    role: "reviewer",
    model: "gpt-6.1",
    previousModel: "gpt-6.1",
  });
  expect(await readRepoState(repo)).toEqual(before);
  expect((await stat(stateFile)).mtimeMs).toBe(mtimeBefore);
  expect(before.cliChanges).toBeUndefined();
});

// Usefulness: verifies a default Codex run (sandbox none) can still switch CLI and the stored
// sandbox option is cleared, so the next dispatch of the new CLI carries no unsupported option.
test("set-model clears a none reviewer sandbox on a CLI switch", async () => {
  const reviewer = {
    async run() {
      throw providerSafetyRefusal();
    },
  };
  const agents = { fake1: recordingAdapter([]), codex: reviewer, fake3: recordingAdapter([]) };
  const { repo } = await startRun({
    initFlags: ["--reviewer", "codex", "--reviewer-model", "gpt-6.1"],
    agents,
  });
  expect((await reviewerTurn(repo, agents)).exitCode).toBe(1);
  expect((await readRepoState(repo)).reviewerSandbox).toBe("none");

  const changed = await setModelOn(
    repo,
    agents,
    "--reviewer",
    "fake3",
    "--reviewer-model",
    "m",
    "--reviewer-effort",
    "high",
  );
  expect(changed.exitCode).toBe(0);
  const after = await readRepoState(repo);
  expect(after.roles.reviewer.kind).toBe("fake3");
  expect(after.reviewerSandbox).toBeUndefined();
  expect(after.cliChanges).toEqual([
    { role: "reviewer", from: "codex", to: "fake3", at: expect.any(String) },
  ]);
});

// Usefulness: verifies a model change resets the session prompt-byte sum to zero.
test("set-model resets the session prompt-byte sum", async () => {
  const reviewer = recordingAdapter([]);
  reviewer.run = async (state) => {
    state.sessionId ??= "reviewer-session";
    throw new Error(REFUSED);
  };
  const agents = { fake1: recordingAdapter([]), fake2: reviewer };
  const { repo } = await startRun({ initFlags: ["--reviewer-model", "gpt-6.1"], agents });
  expect((await reviewerTurn(repo, agents)).exitCode).toBe(1);
  const before = await readRepoState(repo);
  expect(before.roles.reviewer.sessionPromptBytes).toBeGreaterThan(0);

  const result = await setModel(repo, "--reviewer-model", "gpt-6.1-sol");
  expect(result.exitCode).toBe(0);
  const after = await readRepoState(repo);
  expect(after.roles.reviewer.sessionPromptBytes).toBe(0);
});

// Usefulness: verifies acceptance of issue #2402 — a worker whose latest turn failed with
// refusedModel after an earlier ok turn takes a model change, starts a new session with the init
// task on the next dispatch, and keeps the reviewer session, steps, and turn history.
test("set-model accepts a worker refused model after an ok turn and restarts its session", async () => {
  const seen = [];
  const worker = recordingAdapter([]);
  worker.run = async (state, prompt) => {
    seen.push({ model: state.model, incomingSessionId: state.sessionId, prompt });
    if (seen.length === 1) {
      state.sessionId = "worker-session";
      return REPORT;
    }
    if (seen.length === 2) {
      throw Object.assign(new Error(REFUSED), { refusedModel: "gpt-6.1" });
    }
    state.sessionId ??= "worker-session-2";
    return REPORT;
  };
  const reviewer = recordingAdapter([]);
  reviewer.run = async (state) => {
    state.sessionId ??= "reviewer-session";
    return ACCEPT;
  };
  const agents = { fake1: worker, fake2: reviewer };
  const { repo } = await startRun({
    initFlags: ["--worker-model", "gpt-6.1", "--reviewer-model", "gpt-6.1"],
    agents,
  });
  expect((await reviewerTurn(repo, agents)).exitCode).toBe(0);
  const failed = await executeRoleCommand(withRepo(dispatchArgv([], "worker"), repo), {
    agents,
    stdin: stdinPrompt,
  });
  expect(failed.exitCode).toBe(1);
  expect(failed.payload.refusedModel).toBe("gpt-6.1");
  const before = await readRepoState(repo);
  const workerTurns = before.turns.filter((turn) => turn.role === "worker");
  expect(workerTurns.map((turn) => turn.status)).toEqual(["ok", "error"]);
  expect(workerTurns.at(-1).refusedModel).toBe("gpt-6.1");
  expect(before.roles.worker.sessionId).toBe("worker-session");
  const reviewerBefore = before.roles.reviewer;

  const changed = await setModelOn(repo, agents, "--worker-model", "gpt-6.1-sol");
  expect(changed.exitCode).toBe(0);
  expect(changed.payload).toEqual({
    status: "ok",
    lifecycle: "active",
    role: "worker",
    model: "gpt-6.1-sol",
    previousModel: "gpt-6.1",
  });
  const after = await readRepoState(repo);
  expect(after.modelChanges).toEqual([
    { role: "worker", from: "gpt-6.1", to: "gpt-6.1-sol", at: expect.any(String) },
  ]);
  expect(after.roles.worker).toMatchObject({ model: "gpt-6.1-sol", sessionId: null });
  expect(after.roles.worker.sessionPromptBytes).toBe(0);
  expect(after.roles.reviewer).toEqual(reviewerBefore);
  expect(after.stepsUsed).toBe(before.stepsUsed);
  expect(after.turns).toEqual(before.turns);

  expect(
    (
      await executeRoleCommand(withRepo(dispatchArgv([], "worker"), repo), {
        agents,
        stdin: stdinPrompt,
      })
    ).exitCode,
  ).toBe(0);
  expect(seen.at(-1)).toMatchObject({ model: "gpt-6.1-sol", incomingSessionId: null });
  expect(seen.at(-1).prompt).toContain("Init task:\nFix the flaky test.");
});

/** A failed turn that the adapter marks as a transient no-route failure (issue #2402). */
const noRouteFailure = () =>
  Object.assign(new Error("Model unavailable"), { transient: "no-route" });

// Usefulness: verifies a worker whose latest turn failed with transient no-route after an earlier
// ok turn takes a model change and restarts its session, so a model the provider cannot route to
// does not end the run.
test("set-model accepts a worker no-route failure after an ok turn and restarts its session", async () => {
  const seen = [];
  const worker = recordingAdapter([]);
  worker.run = async (state, prompt) => {
    seen.push({ model: state.model, incomingSessionId: state.sessionId, prompt });
    if (seen.length === 1) {
      state.sessionId = "worker-session";
      return REPORT;
    }
    if (seen.length === 2) {
      throw noRouteFailure();
    }
    state.sessionId ??= "worker-session-2";
    return REPORT;
  };
  const reviewer = recordingAdapter([]);
  reviewer.run = async (state) => {
    state.sessionId ??= "reviewer-session";
    return ACCEPT;
  };
  const agents = { fake1: worker, fake2: reviewer };
  const { repo } = await startRun({
    initFlags: ["--worker-model", "gpt-6.1", "--reviewer-model", "gpt-6.1"],
    agents,
  });
  expect((await reviewerTurn(repo, agents)).exitCode).toBe(0);
  const failed = await executeRoleCommand(withRepo(dispatchArgv([], "worker"), repo), {
    agents,
    stdin: stdinPrompt,
  });
  expect(failed.exitCode).toBe(1);
  expect(failed.payload).toMatchObject({ transient: "no-route" });
  expect(failed.payload.refusedModel).toBeUndefined();
  const before = await readRepoState(repo);
  expect(before.turns.filter((turn) => turn.role === "worker").at(-1)).toMatchObject({
    status: "error",
    transient: "no-route",
  });

  const changed = await setModelOn(repo, agents, "--worker-model", "gpt-6.1-sol");
  expect(changed.exitCode).toBe(0);
  const after = await readRepoState(repo);
  expect(after.roles.worker).toMatchObject({ model: "gpt-6.1-sol", sessionId: null });
  expect(after.roles.reviewer).toEqual(before.roles.reviewer);
  expect(
    (
      await executeRoleCommand(withRepo(dispatchArgv([], "worker"), repo), {
        agents,
        stdin: stdinPrompt,
      })
    ).exitCode,
  ).toBe(0);
  expect(seen.at(-1)).toMatchObject({ model: "gpt-6.1-sol", incomingSessionId: null });
});

// Usefulness: verifies a first worker turn that failed with no-route and kept a session id takes
// a model change that clears the session, so the next dispatch sends the init task to a new
// session instead of resuming the failed one.
test("set-model clears a no-route worker session with no earlier ok turn", async () => {
  const seen = [];
  const worker = recordingAdapter([]);
  worker.run = async (state, prompt) => {
    seen.push({ incomingSessionId: state.sessionId, prompt });
    if (seen.length === 1) {
      state.sessionId = "worker-session";
      throw noRouteFailure();
    }
    state.sessionId ??= "worker-session-2";
    return REPORT;
  };
  const agents = { fake1: worker, fake2: recordingAdapter([]) };
  // The start dispatch runs the first worker turn, which fails with no-route and keeps its id.
  const { repo } = await startRun({ initFlags: ["--worker-model", "gpt-6.1"], agents });
  const before = await readRepoState(repo);
  expect(before.roles.worker.sessionId).toBe("worker-session");
  expect(before.turns).toEqual([
    expect.objectContaining({ role: "worker", status: "error", transient: "no-route" }),
  ]);

  const changed = await setModelOn(repo, agents, "--worker-model", "gpt-6.1-sol");
  expect(changed.exitCode).toBe(0);
  expect((await readRepoState(repo)).roles.worker).toMatchObject({
    model: "gpt-6.1-sol",
    sessionId: null,
  });

  const next = await executeRoleCommand(withRepo(dispatchArgv([], "worker"), repo), {
    agents,
    stdin: stdinPrompt,
  });
  expect(next.exitCode).toBe(0);
  expect(seen.at(-1)).toMatchObject({ incomingSessionId: null });
  expect(seen.at(-1).prompt).toContain("Init task:");
});

// Usefulness: verifies a capacity or connection failure does not open the worker model-change
// exception, so only no-route counts as a possible lost model.
test("set-model refuses a worker model change after a capacity or connection failure", async () => {
  for (const transient of ["capacity", "connection"]) {
    const seen = [];
    const worker = recordingAdapter([]);
    worker.run = async (state) => {
      seen.push(state.model);
      if (seen.length === 1) {
        state.sessionId = "worker-session";
        return REPORT;
      }
      throw Object.assign(new Error("provider failed"), { transient });
    };
    const agents = { fake1: worker, fake2: recordingAdapter([]) };
    const { repo } = await startRun({ initFlags: ["--worker-model", "gpt-6.1"], agents });
    for (let turn = 0; turn < 2; turn += 1) {
      await executeRoleCommand(withRepo(dispatchArgv([], "worker"), repo), {
        agents,
        stdin: stdinPrompt,
      });
    }
    const before = await readRepoState(repo);
    const refused = await setModelOn(repo, agents, "--worker-model", "gpt-6.1-sol");
    expect(refused.exitCode, transient).toBe(1);
    expect(refused.payload.error, transient).toContain("completed a turn");
    expect(await readRepoState(repo)).toEqual(before);
  }
});

// Usefulness: verifies a later worker turn without the no-route class closes the exception, so
// only the latest worker turn decides.
test("set-model refuses a worker model change when a later turn has no no-route class", async () => {
  let call = 0;
  const worker = recordingAdapter([]);
  worker.run = async (state) => {
    call += 1;
    if (call === 1) {
      state.sessionId = "worker-session";
      return REPORT;
    }
    if (call === 2) {
      throw noRouteFailure();
    }
    throw new Error(REFUSED);
  };
  const agents = { fake1: worker, fake2: recordingAdapter([]) };
  const { repo } = await startRun({ initFlags: ["--worker-model", "gpt-6.1"], agents });
  for (let turn = 0; turn < 3; turn += 1) {
    await executeRoleCommand(withRepo(dispatchArgv([], "worker"), repo), {
      agents,
      stdin: stdinPrompt,
    });
  }
  const before = await readRepoState(repo);
  expect(before.turns.at(-1)).toMatchObject({ role: "worker", status: "error" });
  expect(before.turns.at(-1).transient).toBeUndefined();

  const refused = await setModelOn(repo, agents, "--worker-model", "gpt-6.1-sol");
  expect(refused.exitCode).toBe(1);
  expect(refused.payload.error).toContain("completed a turn");
  expect(await readRepoState(repo)).toEqual(before);
});

// Usefulness: verifies a later worker turn without refusedModel closes the worker model-change
// exception, so only the latest worker turn decides and an ordinary conversation is not split.
test("set-model refuses a worker model change when a later turn has no refusedModel", async () => {
  let call = 0;
  const worker = recordingAdapter([]);
  worker.run = async (state) => {
    call += 1;
    if (call === 1) {
      state.sessionId = "worker-session";
      return REPORT;
    }
    if (call === 2) {
      throw Object.assign(new Error(REFUSED), { refusedModel: "gpt-6.1" });
    }
    throw new Error(REFUSED);
  };
  const agents = { fake1: worker, fake2: recordingAdapter([]) };
  const { repo } = await startRun({ initFlags: ["--worker-model", "gpt-6.1"], agents });
  expect(
    (
      await executeRoleCommand(withRepo(dispatchArgv([], "worker"), repo), {
        agents,
        stdin: stdinPrompt,
      })
    ).exitCode,
  ).toBe(1);
  expect(
    (
      await executeRoleCommand(withRepo(dispatchArgv([], "worker"), repo), {
        agents,
        stdin: stdinPrompt,
      })
    ).exitCode,
  ).toBe(1);
  const before = await readRepoState(repo);
  expect(before.turns.at(-1)).toMatchObject({ role: "worker", status: "error" });
  expect(before.turns.at(-1).refusedModel).toBeUndefined();

  const refused = await setModelOn(repo, agents, "--worker-model", "gpt-6.1-sol");
  expect(refused.exitCode).toBe(1);
  expect(refused.payload.error).toContain("completed a turn");
  expect(await readRepoState(repo)).toEqual(before);
});

// Usefulness: verifies #2518 — a user-approved worker model change after an ok turn clears the
// worker session, keeps reviewer session, steps, turns, and PR, and starts the next worker turn
// with the init task in a new session.
test("set-model accepts a user-approved worker change after an ok turn and restarts its session", async () => {
  const seen = [];
  const worker = recordingAdapter([]);
  worker.run = async (state, prompt) => {
    seen.push({ model: state.model, incomingSessionId: state.sessionId, prompt });
    if (state.sessionId === null) state.sessionId = `worker-${seen.length}`;
    return REPORT;
  };
  const reviewer = recordingAdapter([]);
  reviewer.run = async (state) => {
    state.sessionId ??= "reviewer-session";
    return ACCEPT;
  };
  const agents = { fake1: worker, fake2: reviewer };
  const { repo } = await startRun({
    initFlags: ["--worker-model", "gpt-6.1", "--reviewer-model", "gpt-6.1"],
    agents,
  });
  expect((await reviewerTurn(repo, agents)).exitCode).toBe(0);
  expect(
    (
      await executeRoleCommand(withRepo(dispatchArgv([], "worker"), repo), {
        agents,
        stdin: stdinPrompt,
      })
    ).exitCode,
  ).toBe(0);
  const paths = statePaths({ cwd: repo });
  const seeded = await readRepoState(repo);
  seeded.pr = { number: 77, url: "https://github.com/o/r/pull/77" };
  await writeState(paths.stateFile, seeded);
  const before = await readRepoState(repo);
  expect(
    before.turns.filter((turn) => turn.role === "worker").some((turn) => turn.status === "ok"),
  ).toBe(true);

  const result = await executeRoleCommand(
    withRepo(setModelArgv("--worker-model", "gpt-6.1-sol", "--user-approved"), repo),
    { agents },
  );
  expect(result.exitCode).toBe(0);
  expect(result.payload).toEqual({
    status: "ok",
    lifecycle: "active",
    role: "worker",
    model: "gpt-6.1-sol",
    previousModel: "gpt-6.1",
  });

  const changed = await readRepoState(repo);
  expect(changed.roles.worker).toMatchObject({ model: "gpt-6.1-sol", sessionId: null });
  expect(changed.roles.reviewer.sessionId).toBe(before.roles.reviewer.sessionId);
  expect(changed.stepsUsed).toBe(before.stepsUsed);
  expect(changed.turns).toEqual(before.turns);
  expect(changed.pr).toEqual(before.pr);
  expect(changed.modelChanges).toEqual([
    { role: "worker", from: "gpt-6.1", to: "gpt-6.1-sol", at: expect.any(String) },
  ]);

  const next = await executeRoleCommand(withRepo(dispatchArgv([], "worker"), repo), {
    agents,
    stdin: stdinPrompt,
  });
  expect(next.exitCode).toBe(0);
  const last = seen.at(-1);
  expect(last).toMatchObject({ model: "gpt-6.1-sol", incomingSessionId: null });
  expect(last.prompt).toContain("Init task:");
});

// Usefulness: verifies #2518 — --user-approved is refused with --reviewer-model through the misplaced-flag path.
test("set-model refuses --user-approved with --reviewer-model", async () => {
  const { repo, agents } = await startRun({ initFlags: ["--reviewer-model", "gpt-6.1"] });
  const before = await readRepoState(repo);
  const refused = await setModelOn(
    repo,
    agents,
    "--reviewer-model",
    "gpt-6.1-sol",
    "--user-approved",
  );
  expect(refused.exitCode).toBe(1);
  expect(refused.payload.error).toContain("--user-approved is only valid with --worker-model");
  expect(await readRepoState(repo)).toEqual(before);
});

// Usefulness: verifies #2518 — --user-approved is refused on operations other than set-model through the misplaced-flag path.
test("dispatch refuses --user-approved outside set-model", async () => {
  const { repo, agents } = await startRun();
  const refused = await executeRoleCommand(
    withRepo(["dispatch", "--role", "worker", "--cwd", "<repo>", "--user-approved"], repo),
    { agents, stdin: stdinPrompt },
  );
  expect(refused.exitCode).toBe(1);
  expect(refused.payload.error).toContain("--user-approved is only valid for set-model");
});

// Usefulness: verifies #2524 worker CLI change records cliChanges and starts a new worker session.
test("set-model switches worker CLI after a no-route turn and restarts its session", async () => {
  const seen = [];
  const oldWorker = recordingAdapter([]);
  oldWorker.run = async (state, prompt) => {
    seen.push({ kind: state.kind, model: state.model, incomingSessionId: state.sessionId, prompt });
    if (seen.length === 1) {
      state.sessionId = "worker-old";
      return REPORT;
    }
    throw noRouteFailure();
  };
  const newWorker = {
    async run(state, prompt) {
      seen.push({
        kind: state.kind,
        model: state.model,
        incomingSessionId: state.sessionId,
        prompt,
      });
      state.sessionId = "worker-new";
      return REPORT;
    },
  };
  const reviewer = recordingAdapter([]);
  reviewer.run = async (state) => {
    state.sessionId ??= "reviewer-session";
    return ACCEPT;
  };
  const agents = { fake1: oldWorker, fake2: reviewer, fake3: newWorker };
  const { repo } = await startRun({
    initFlags: ["--worker-model", "gpt-6.1", "--reviewer-model", "gpt-6.1"],
    agents,
  });
  expect((await reviewerTurn(repo, agents)).exitCode).toBe(0);
  await executeRoleCommand(withRepo(dispatchArgv([], "worker"), repo), {
    agents,
    stdin: stdinPrompt,
  });
  const failed = await executeRoleCommand(withRepo(dispatchArgv([], "worker"), repo), {
    agents,
    stdin: stdinPrompt,
  });
  expect(failed.exitCode).toBe(1);
  const paths = statePaths({ cwd: repo });
  const seeded = await readRepoState(repo);
  seeded.pr = { number: 77, url: "https://github.com/o/r/pull/77" };
  await writeState(paths.stateFile, seeded);
  const seededBefore = await readRepoState(repo);

  const changed = await setModelOn(
    repo,
    agents,
    "--worker",
    "fake3",
    "--worker-model",
    "gpt-6.1-sol",
    "--worker-effort",
    "high",
  );
  expect(changed.exitCode).toBe(0);
  expect(changed.payload).toEqual({
    status: "ok",
    lifecycle: "active",
    role: "worker",
    model: "gpt-6.1-sol",
    previousModel: "gpt-6.1",
    kind: "fake3",
    previousKind: "fake1",
  });
  const after = await readRepoState(repo);
  expect(after.roles.worker).toMatchObject({
    kind: "fake3",
    model: "gpt-6.1-sol",
    effort: "high",
    sessionId: null,
  });
  expect(after.cliChanges).toEqual([
    { role: "worker", from: "fake1", to: "fake3", at: expect.any(String) },
  ]);
  expect(after.modelChanges).toEqual([
    { role: "worker", from: "gpt-6.1", to: "gpt-6.1-sol", at: expect.any(String) },
  ]);
  expect(after.roles.reviewer).toEqual(seededBefore.roles.reviewer);
  expect(after.stepsUsed).toBe(seededBefore.stepsUsed);
  expect(after.turns).toEqual(seededBefore.turns);
  expect(after.pr).toEqual(seededBefore.pr);

  const next = await executeRoleCommand(withRepo(dispatchArgv([], "worker"), repo), {
    agents,
    stdin: stdinPrompt,
  });
  expect(next.exitCode).toBe(0);
  expect(seen.at(-1)).toMatchObject({
    kind: "fake3",
    model: "gpt-6.1-sol",
    incomingSessionId: null,
  });
  expect(seen.at(-1).prompt).toContain("Init task:");
});

// Usefulness: verifies #2524 worker CLI change clears a stored effort when none is named.
test("set-model clears worker effort when switching worker CLI without --worker-effort", async () => {
  const worker = recordingAdapter([]);
  worker.run = async (state) => {
    state.sessionId ??= "worker-old";
    throw noRouteFailure();
  };
  const newWorker = {
    async run(state) {
      state.sessionId = "worker-new";
      return REPORT;
    },
  };
  const agents = { fake1: worker, fake2: recordingAdapter([]), fake3: newWorker };
  const { repo } = await startRun({
    initFlags: ["--worker-model", "gpt-6.1", "--worker-effort", "low"],
    agents,
  });
  await executeRoleCommand(withRepo(dispatchArgv([], "worker"), repo), {
    agents,
    stdin: stdinPrompt,
  });
  const before = await readRepoState(repo);
  const changed = await setModelOn(
    repo,
    agents,
    "--worker",
    "fake3",
    "--worker-model",
    "gpt-6.1-sol",
  );
  expect(changed.exitCode).toBe(0);
  const after = await readRepoState(repo);
  expect(after.roles.worker).toMatchObject({
    kind: "fake3",
    model: "gpt-6.1-sol",
    effort: null,
    sessionId: null,
  });
  expect(after.cliChanges).toEqual([
    { role: "worker", from: "fake1", to: "fake3", at: expect.any(String) },
  ]);
  expect(after.turns).toEqual(before.turns);
});

// Usefulness: verifies #2524 same worker CLI is not a CLI change and records no cliChanges entry.
test("set-model treats the current worker CLI as a model-only path", async () => {
  const worker = recordingAdapter([]);
  worker.run = async (state) => {
    state.sessionId ??= "worker-old";
    throw noRouteFailure();
  };
  const agents = { fake1: worker, fake2: recordingAdapter([]) };
  const { repo } = await startRun({ initFlags: ["--worker-model", "gpt-6.1"], agents });
  await executeRoleCommand(withRepo(dispatchArgv([], "worker"), repo), {
    agents,
    stdin: stdinPrompt,
  });
  const changed = await setModelOn(
    repo,
    agents,
    "--worker",
    "fake1",
    "--worker-model",
    "gpt-6.1-sol",
  );
  expect(changed.exitCode).toBe(0);
  expect(changed.payload.kind).toBeUndefined();
  const after = await readRepoState(repo);
  expect(after.cliChanges).toBeUndefined();
  expect(after.roles.worker).toMatchObject({
    kind: "fake1",
    model: "gpt-6.1-sol",
    sessionId: null,
  });
});

// Usefulness: verifies #2524 worker CLI change needs --worker-model.
test("set-model refuses --worker without --worker-model", async () => {
  const { repo } = await startRun();
  const before = await readRepoState(repo);
  const refused = await setModel(repo, "--worker", "fake2");
  expect(refused.exitCode).toBe(1);
  expect(refused.payload.error).toContain("--worker-model");
  expect(await readRepoState(repo)).toEqual(before);
});

// Usefulness: verifies #2524 worker CLI change needs an allowed signal.
test("set-model refuses a worker CLI change without an allowed signal", async () => {
  const worker = recordingAdapter([]);
  worker.run = async (state) => {
    state.sessionId ??= "worker-old";
    return REPORT;
  };
  const agents = { fake1: worker, fake2: recordingAdapter([]), fake3: recordingAdapter([]) };
  const { repo } = await startRun({ initFlags: ["--worker-model", "gpt-6.1"], agents });
  await executeRoleCommand(withRepo(dispatchArgv([], "worker"), repo), {
    agents,
    stdin: stdinPrompt,
  });
  const before = await readRepoState(repo);
  const refused = await setModelOn(
    repo,
    agents,
    "--worker",
    "fake3",
    "--worker-model",
    "gpt-6.1-sol",
  );
  expect(refused.exitCode).toBe(1);
  expect(refused.payload.error).toMatch(
    /completed a turn|worker CLI|refusedModel|no-route|user-approved/,
  );
  expect(await readRepoState(repo)).toEqual(before);
});

// Usefulness: verifies #2524 worker CLI change is refused when stored worker restriction blocks target.
test("set-model refuses a worker CLI change that drops a stored worker restriction", async () => {
  const homeDir = await mkdtemp(join(tmpdir(), "role-set-model-home-"));
  const { saved } = await isolateCliHomes(homeDir);
  try {
    const worker = recordingAdapter([]);
    worker.run = async (state) => {
      state.sessionId ??= "worker-old";
      throw noRouteFailure();
    };
    const agents = { claude: worker, fake2: recordingAdapter([]), codex: recordingAdapter([]) };
    const { repo } = await startRun({
      initFlags: ["--worker", "claude", "--worker-model", "gpt-6.1", "--worker-no-shell"],
      agents,
    });
    await executeRoleCommand(withRepo(dispatchArgv([], "worker"), repo), {
      agents,
      stdin: stdinPrompt,
    });
    const before = await readRepoState(repo);
    const refused = await setModelOn(
      repo,
      agents,
      "--worker",
      "codex",
      "--worker-model",
      "gpt-6.1-sol",
    );
    expect(refused.exitCode).toBe(1);
    expect(refused.payload.error).toContain("--worker-no-shell");
    expect(await readRepoState(repo)).toEqual(before);
  } finally {
    restoreCliHomes(saved);
    await removePath(homeDir);
  }
});

// Usefulness: verifies #2524 worker and reviewer flags in one set-model call stay refused.
test("set-model refuses mixed worker and reviewer change flags", async () => {
  const { repo } = await startRun();
  const before = await readRepoState(repo);
  const refused = await setModel(
    repo,
    "--worker",
    "fake2",
    "--worker-model",
    "m",
    "--reviewer-model",
    "m2",
  );
  expect(refused.exitCode).toBe(1);
  expect(await readRepoState(repo)).toEqual(before);
});

// Usefulness: verifies #2524 worker CLI change with no earlier ok turn is refused without a signal.
test("set-model refuses worker CLI change with no earlier ok turn and no signal", async () => {
  const worker = recordingAdapter([]);
  worker.run = async (state) => {
    state.sessionId ??= "worker-old";
    throw new Error("plain failure");
  };
  const agents = { fake1: worker, fake2: recordingAdapter([]), fake3: recordingAdapter([]) };
  const { repo } = await startRun({ initFlags: ["--worker-model", "gpt-6.1"], agents });
  await executeRoleCommand(withRepo(dispatchArgv([], "worker"), repo), {
    agents,
    stdin: stdinPrompt,
  });
  const before = await readRepoState(repo);
  const refused = await setModelOn(
    repo,
    agents,
    "--worker",
    "fake3",
    "--worker-model",
    "gpt-6.1-sol",
  );
  expect(refused.exitCode).toBe(1);
  expect(refused.payload.error).toContain("worker CLI change needs");
  expect(await readRepoState(repo)).toEqual(before);
});

// Usefulness: verifies #2524 worker CLI change refuses an obsolete signal on a later turn.
test("set-model refuses worker CLI change when latest turn has no signal", async () => {
  let n = 0;
  const worker = recordingAdapter([]);
  worker.run = async (state) => {
    n += 1;
    state.sessionId ??= "worker-old";
    if (n === 1) throw noRouteFailure();
    throw new Error("plain failure");
  };
  const agents = { fake1: worker, fake2: recordingAdapter([]), fake3: recordingAdapter([]) };
  const { repo } = await startRun({ initFlags: ["--worker-model", "gpt-6.1"], agents });
  await executeRoleCommand(withRepo(dispatchArgv([], "worker"), repo), {
    agents,
    stdin: stdinPrompt,
  });
  await executeRoleCommand(withRepo(dispatchArgv([], "worker"), repo), {
    agents,
    stdin: stdinPrompt,
  });
  const before = await readRepoState(repo);
  expect(before.turns.at(-1)).toMatchObject({ role: "worker", status: "error" });
  expect(before.turns.at(-1).transient).toBeUndefined();
  const refused = await setModelOn(
    repo,
    agents,
    "--worker",
    "fake3",
    "--worker-model",
    "gpt-6.1-sol",
  );
  expect(refused.exitCode).toBe(1);
  expect(refused.payload.error).toContain("worker CLI change needs");
  expect(await readRepoState(repo)).toEqual(before);
});

// Usefulness: verifies #2524 worker CLI change accepts refusedModel with no earlier ok turn.
test("set-model accepts worker CLI change on refusedModel with no earlier ok turn", async () => {
  const oldWorker = recordingAdapter([]);
  oldWorker.run = async (state) => {
    state.sessionId ??= "worker-old";
    throw Object.assign(new Error(REFUSED), { refusedModel: "gpt-6.1" });
  };
  const newWorker = {
    async run(state) {
      state.sessionId = "worker-new";
      return REPORT;
    },
  };
  const agents = { fake1: oldWorker, fake2: recordingAdapter([]), fake3: newWorker };
  const { repo } = await startRun({ initFlags: ["--worker-model", "gpt-6.1"], agents });
  await executeRoleCommand(withRepo(dispatchArgv([], "worker"), repo), {
    agents,
    stdin: stdinPrompt,
  });
  const changed = await setModelOn(
    repo,
    agents,
    "--worker",
    "fake3",
    "--worker-model",
    "gpt-6.1-sol",
  );
  expect(changed.exitCode).toBe(0);
  expect((await readRepoState(repo)).roles.worker).toMatchObject({
    kind: "fake3",
    sessionId: null,
  });
});

const quotaFailure = () => Object.assign(new Error("quota"), { quotaExhausted: true });

/** A run whose worker replies follow `replies`: a thrown error, or a report in a kept session. */
async function startWorkerRun(replies) {
  const seen = [];
  const run = async (state, prompt) => {
    seen.push({ kind: state.kind, incomingSessionId: state.sessionId, prompt });
    state.sessionId ??= `worker-${seen.length}`;
    const failure = replies[seen.length - 1];
    if (failure) throw failure();
    return REPORT;
  };
  const oldWorker = recordingAdapter([]);
  oldWorker.run = run;
  const reviewer = recordingAdapter([]);
  const agents = { fake1: oldWorker, fake2: reviewer, fake3: { run } };
  const { repo } = await startRun({ initFlags: ["--worker-model", "gpt-6.1"], agents });
  const worker = () =>
    executeRoleCommand(withRepo(dispatchArgv([], "worker"), repo), { agents, stdin: stdinPrompt });
  for (let turn = 1; turn < replies.length; turn += 1) await worker();
  return { repo, agents, reviewer, seen, worker };
}

// Usefulness: verifies issue #2543: a latest quota worker turn allows a CLI change and a same-CLI
// model change without --user-approved, with or without an earlier ok turn, in a new session.
test.each([
  ["a CLI change with no ok turn", [quotaFailure], ["--worker", "fake3"]],
  ["a CLI change after an ok turn", [null, quotaFailure], ["--worker", "fake3"]],
  ["a model change with no ok turn", [quotaFailure], []],
  ["a model change after an ok turn", [null, quotaFailure], []],
])("set-model accepts a quota worker turn for %s", async (_name, replies, cliFlags) => {
  const run = await startWorkerRun(replies);

  const changed = await setModelOn(
    run.repo,
    run.agents,
    ...cliFlags,
    "--worker-model",
    "gpt-6.1-sol",
  );

  expect(changed.exitCode).toBe(0);
  expect((await run.worker()).exitCode).toBe(0);
  expect(run.seen.at(-1)).toMatchObject({
    kind: cliFlags.length ? "fake3" : "fake1",
    incomingSessionId: null,
  });
  expect(run.seen.at(-1).prompt).toContain("Init task:");
});

// Usefulness: verifies issue #2543: a later worker turn without the field closes the signal, and
// the refusal names quotaExhausted.
test("set-model refuses a worker CLI change after a later turn without the quota field", async () => {
  const run = await startWorkerRun([quotaFailure, () => new Error("other")]);

  const refused = await setModelOn(
    run.repo,
    run.agents,
    "--worker",
    "fake3",
    "--worker-model",
    "gpt-6.1-sol",
  );

  expect(refused.exitCode).toBe(1);
  expect(refused.payload.error).toContain(
    "refusedModel, transient no-route, or quotaExhausted, or --user-approved",
  );
});

// Usefulness: verifies issue #2543: a reviewer quota turn after an ok reviewer turn opens no
// reviewer exception.
test("set-model refuses a reviewer change after a reviewer quota turn", async () => {
  const run = await startWorkerRun([null]);
  let call = 0;
  run.reviewer.run = async () => {
    call += 1;
    if (call === 2) throw quotaFailure();
    return ACCEPT;
  };
  await reviewerTurn(run.repo, run.agents);
  await reviewerTurn(run.repo, run.agents);

  const refused = await setModel(run.repo, "--reviewer-model", "gpt-6.1-sol");

  expect(refused.exitCode).toBe(1);
  expect(refused.payload.error).toContain("reviewer completed a turn");
});

// Usefulness: verifies #2524 worker CLI change accepts no-route with no earlier ok turn.
test("set-model accepts worker CLI change on no-route with no earlier ok turn", async () => {
  const oldWorker = recordingAdapter([]);
  oldWorker.run = async (state) => {
    state.sessionId ??= "worker-old";
    throw noRouteFailure();
  };
  const newWorker = {
    async run(state) {
      state.sessionId = "worker-new";
      return REPORT;
    },
  };
  const agents = { fake1: oldWorker, fake2: recordingAdapter([]), fake3: newWorker };
  const { repo } = await startRun({ initFlags: ["--worker-model", "gpt-6.1"], agents });
  await executeRoleCommand(withRepo(dispatchArgv([], "worker"), repo), {
    agents,
    stdin: stdinPrompt,
  });
  const changed = await setModelOn(
    repo,
    agents,
    "--worker",
    "fake3",
    "--worker-model",
    "gpt-6.1-sol",
  );
  expect(changed.exitCode).toBe(0);
  expect((await readRepoState(repo)).roles.worker).toMatchObject({
    kind: "fake3",
    sessionId: null,
  });
});

// Usefulness: verifies #2524 worker CLI change accepts --user-approved with no earlier ok turn.
test("set-model accepts worker CLI change with --user-approved and no earlier ok turn", async () => {
  const oldWorker = recordingAdapter([]);
  oldWorker.run = async (state) => {
    state.sessionId ??= "worker-old";
    throw new Error("plain failure");
  };
  const newWorker = {
    async run(state) {
      state.sessionId = "worker-new";
      return REPORT;
    },
  };
  const agents = { fake1: oldWorker, fake2: recordingAdapter([]), fake3: newWorker };
  const { repo } = await startRun({ initFlags: ["--worker-model", "gpt-6.1"], agents });
  await executeRoleCommand(withRepo(dispatchArgv([], "worker"), repo), {
    agents,
    stdin: stdinPrompt,
  });
  const changed = await executeRoleCommand(
    withRepo(
      setModelArgv("--worker", "fake3", "--worker-model", "gpt-6.1-sol", "--user-approved"),
      repo,
    ),
    { agents },
  );
  expect(changed.exitCode).toBe(0);
  expect((await readRepoState(repo)).roles.worker).toMatchObject({
    kind: "fake3",
    sessionId: null,
  });
});

// Usefulness: verifies #2524 CLI change clears stale resolved model fields from the old CLI.
test("set-model clears resolved model fields on a worker CLI change", async () => {
  const worker = recordingAdapter([]);
  worker.run = async (state) => {
    state.sessionId ??= "worker-old";
    throw noRouteFailure();
  };
  const newWorker = {
    async run(state) {
      state.sessionId = "worker-new";
      return REPORT;
    },
  };
  const agents = { fake1: worker, fake2: recordingAdapter([]), fake3: newWorker };
  const { repo } = await startRun({ initFlags: ["--worker-model", "gpt-6.1"], agents });
  await executeRoleCommand(withRepo(dispatchArgv([], "worker"), repo), {
    agents,
    stdin: stdinPrompt,
  });
  const { stateFile } = statePaths({ cwd: repo });
  const seeded = await readRepoState(repo);
  seeded.roles.worker.resolvedModel = "old/model";
  seeded.roles.worker.resolvedModelSource = "init";
  await writeState(stateFile, seeded);
  const changed = await setModelOn(
    repo,
    agents,
    "--worker",
    "fake3",
    "--worker-model",
    "gpt-6.1-sol",
  );
  expect(changed.exitCode).toBe(0);
  const after = await readRepoState(repo);
  expect(after.roles.worker.resolvedModel).toBeUndefined();
  expect(after.roles.worker.resolvedModelSource).toBeUndefined();
});
