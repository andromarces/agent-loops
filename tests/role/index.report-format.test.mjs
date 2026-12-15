import { afterEach, expect, vi } from "vite-plus/test";

// Answers `git` from memory for the init and resume cases, which assert state and prompt text,
// never a Git result.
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

import { readState, statePaths, writeState } from "../../src/lib/runstate.mjs";
import { executeRoleCommand, parseRoleArgs } from "../../src/role/index.mjs";
import {
  cleanup,
  dispatchArgv,
  INIT_OVERRIDES_NO_FORMAT,
  newCleanRunRepo,
  readRepoState,
  recordingAdapter,
  stdinPrompt,
  withRepo,
} from "./helpers.mjs";
import { createBarrierTest } from "../barrier-helpers.mjs";

const test = createBarrierTest();

const JSON_REPLY = `\`\`\`agent-loop-report\n{"conclusion":"done","why":"ok","blockers":"none"}\n\`\`\``;

afterEach(async () => {
  gitDouble.answer = null;
  await cleanup();
});

// Usefulness: verifies the init option is stored in the run state and a later dispatch reads it, so
// the format is chosen per run.
test("--report-format json is stored and kept by a later dispatch", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const worker = recordingAdapter([JSON_REPLY, JSON_REPLY]);
  const deps = { agents: { fake1: worker, fake2: recordingAdapter([]) }, stdin: stdinPrompt };

  const first = await executeRoleCommand(
    withRepo(dispatchArgv([...INIT_OVERRIDES_NO_FORMAT, "--report-format", "json"]), repo),
    deps,
  );
  expect(first.exitCode).toBe(0);
  expect(first.payload.report).toMatchObject({ conclusion: "done", why: "ok", blockers: "none" });
  expect((await readRepoState(repo)).reportFormat).toBe("json");
  expect(worker.recorded[0].prompt).toContain("agent-loop-report");

  const second = await executeRoleCommand(withRepo(dispatchArgv(), repo), deps);
  expect(second.exitCode).toBe(0);
  expect(worker.recorded[1].prompt).toContain("agent-loop-report");
  expect((await readRepoState(repo)).reportFormat).toBe("json");
});

// Usefulness: verifies a dispatch with no flag stores and uses json, so the default format is json.
test("a run with no report format stores json", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const worker = recordingAdapter([JSON_REPLY]);
  const deps = { agents: { fake1: worker, fake2: recordingAdapter([]) }, stdin: stdinPrompt };

  const result = await executeRoleCommand(
    withRepo(dispatchArgv(INIT_OVERRIDES_NO_FORMAT), repo),
    deps,
  );
  expect(result.exitCode).toBe(0);
  expect((await readRepoState(repo)).reportFormat).toBe("json");
  expect(worker.recorded[0].prompt).toContain("agent-loop-report");
});

// Usefulness: verifies --resume-interrupted keeps the stored format, because it reads the same state
// file and never accepts a new choice.
test("--resume-interrupted keeps the stored report format", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const worker = recordingAdapter([JSON_REPLY]);
  const deps = { agents: { fake1: worker, fake2: recordingAdapter([]) }, stdin: stdinPrompt };

  await executeRoleCommand(
    withRepo(dispatchArgv([...INIT_OVERRIDES_NO_FORMAT, "--report-format", "json"]), repo),
    deps,
  );
  const paths = statePaths({ cwd: repo });
  const state = await readState(paths.stateFile);
  state.lifecycle = "dispatched";
  await writeState(paths.stateFile, state);

  const direct = await executeRoleCommand(
    withRepo(dispatchArgv(["--resume-interrupted"]), repo),
    deps,
  );
  expect(direct.exitCode).toBe(1);
  const resumed = await executeRoleCommand(
    withRepo(dispatchArgv(["--resume-interrupted"]), repo),
    deps,
  );
  expect(resumed.exitCode).toBe(0);
  expect(worker.recorded[0].prompt).toContain("agent-loop-report");
  expect((await readRepoState(repo)).reportFormat).toBe("json");
});

// Usefulness: verifies an unknown format is refused at parse time, so no run starts under a format
// the runtime cannot read.
test("an unknown --report-format value is refused", () => {
  expect(() => parseRoleArgs(["dispatch", "--report-format", "yaml"])).toThrow(
    "--report-format must be one of json, got: yaml",
  );
});

const REVIEW_ACCEPT =
  "```agent-loop-report\n" +
  JSON.stringify({
    conclusion: "done",
    why: "tests pass",
    blockers: "none",
    checks: "node --test",
    verdict: "accept",
  }) +
  "\n```";

const FINISH_SUMMARY = JSON.stringify({
  changed: "the change",
  verified: "the checks",
  deferred: "nothing",
  notDone: "nothing",
  open: "none",
});

// Usefulness: verifies a json reviewer dispatch stores its verdict in the state and the payload, and
// the finish accept gate reads the validated record rather than the Markdown parser.
test("a json reviewer turn records its verdict and the finish gate accepts it", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const deps = {
    agents: { fake1: recordingAdapter([JSON_REPLY]), fake2: recordingAdapter([REVIEW_ACCEPT]) },
    stdin: stdinPrompt,
  };

  await executeRoleCommand(
    withRepo(dispatchArgv([...INIT_OVERRIDES_NO_FORMAT, "--report-format", "json"]), repo),
    deps,
  );
  const review = await executeRoleCommand(withRepo(dispatchArgv([], "reviewer"), repo), deps);
  expect(review.exitCode).toBe(0);
  expect(review.payload.verdict).toBe("accept");
  const state = await readRepoState(repo);
  expect(state.lastResult.verdict).toBe("accept");
  expect(state.turns.at(-1).verdict).toBe("accept");

  const finish = await executeRoleCommand(
    withRepo(["finish", "--cwd", "<repo>", "--require-accept"], repo),
    { stdin: async () => FINISH_SUMMARY },
  );
  expect(finish.exitCode).toBe(0);
  expect((await readRepoState(repo)).lifecycle).toBe("finished");
});

// Usefulness: verifies a stored format other than markdown or json is refused with the value
// named, instead of being read as markdown (ADR 0190, decision 5).
test("an invalid stored report format is refused with the value", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const worker = recordingAdapter([]);
  const deps = { agents: { fake1: worker, fake2: recordingAdapter([]) }, stdin: stdinPrompt };

  await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES_NO_FORMAT), repo), deps);
  const paths = statePaths({ cwd: repo });
  const state = await readState(paths.stateFile);
  state.reportFormat = "yaml";
  await writeState(paths.stateFile, state);

  const next = await executeRoleCommand(withRepo(dispatchArgv(), repo), deps);
  expect(next.exitCode).toBe(1);
  expect(next.payload.error).toContain("yaml");
});

// Usefulness: verifies --report-format markdown is refused, so no run starts under the removed format.
test("--report-format markdown is refused", () => {
  expect(() => parseRoleArgs(["dispatch", "--report-format", "markdown"])).toThrow(
    "--report-format must be one of json, got: markdown",
  );
});

// Usefulness: verifies a stored markdown state is refused on dispatch with the format named.
test("a markdown state is refused with the format named", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const worker = recordingAdapter([]);
  const deps = { agents: { fake1: worker, fake2: recordingAdapter([]) }, stdin: stdinPrompt };
  await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES_NO_FORMAT), repo), deps);
  const paths = statePaths({ cwd: repo });
  const state = await readState(paths.stateFile);
  state.reportFormat = "markdown";
  await writeState(paths.stateFile, state);
  const next = await executeRoleCommand(withRepo(dispatchArgv(), repo), deps);
  expect(next.exitCode).toBe(1);
  expect(next.payload.error).toContain("markdown");
});

// Usefulness: verifies --resume-interrupted refuses an explicit markdown state with the format named.
test("--resume-interrupted refuses a markdown state", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const worker = recordingAdapter([]);
  const deps = { agents: { fake1: worker, fake2: recordingAdapter([]) }, stdin: stdinPrompt };
  await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES_NO_FORMAT), repo), deps);
  const paths = statePaths({ cwd: repo });
  const state = await readState(paths.stateFile);
  state.reportFormat = "markdown";
  state.lifecycle = "dispatched";
  await writeState(paths.stateFile, state);
  const next = await executeRoleCommand(
    withRepo(dispatchArgv(["--resume-interrupted"]), repo),
    deps,
  );
  expect(next.exitCode).toBe(1);
  expect(next.payload.error).toContain("markdown");
  expect(worker.recorded).toHaveLength(1);
});

// Usefulness: verifies --resume-interrupted refuses a state with no stored format, naming markdown.
test("--resume-interrupted refuses a state with no stored format", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const worker = recordingAdapter([]);
  const deps = { agents: { fake1: worker, fake2: recordingAdapter([]) }, stdin: stdinPrompt };
  await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES_NO_FORMAT), repo), deps);
  const paths = statePaths({ cwd: repo });
  const state = await readState(paths.stateFile);
  delete state.reportFormat;
  state.lifecycle = "dispatched";
  await writeState(paths.stateFile, state);
  const next = await executeRoleCommand(
    withRepo(dispatchArgv(["--resume-interrupted"]), repo),
    deps,
  );
  expect(next.exitCode).toBe(1);
  expect(next.payload.error).toContain("markdown");
});
