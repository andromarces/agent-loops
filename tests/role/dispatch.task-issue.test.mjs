import { afterEach, expect, test } from "vite-plus/test";
import { readFile, writeFile } from "node:fs/promises";
import { statePaths } from "../../src/lib/runstate.mjs";
import { executeRoleCommand } from "../../src/role/index.mjs";
import { prGateGh } from "../gh-doubles.mjs";
import {
  cleanup,
  dispatchArgv,
  newRunRepo,
  readRepoState,
  recordingAdapter,
  stdinPrompt,
  withRepo,
} from "../role/helpers.mjs";

afterEach(cleanup);

const INIT = [
  "--task",
  "Address #2485.",
  "--mode",
  "work-first",
  "--parent-session",
  "parent-sess-1",
  "--worker",
  "fake1",
  "--reviewer",
  "fake2",
  "--report-format",
  "json",
];

// One gh double for the task issue read and the worker PR read of a dispatch.
function issueGh(bodyRef, calls = [], onIssue = () => {}) {
  const base = prGateGh("1".repeat(40));
  return async (args, cwd, options) => {
    if (args[0] === "issue" && args[1] === "view") {
      calls.push(args.join(" "));
      onIssue();
      return {
        status: 0,
        stdout: JSON.stringify({
          body: bodyRef.body,
          url: "https://github.com/owner/repo/issues/2485",
        }),
        stderr: "",
      };
    }
    if (args[0] === "pr" && args[1] === "list") {
      return { status: 0, stdout: "[]", stderr: "" };
    }
    return base(args, cwd, options);
  };
}

const dispatch = (repo, agents, gh, overrides = INIT) =>
  executeRoleCommand(withRepo(dispatchArgv(overrides), repo), {
    agents,
    gh,
    stdin: stdinPrompt,
  });

// Usefulness: verifies init records the body hash and a later changed body reaches both the child
// prompt and the envelope once, before the turn.
test("a change before a worker turn is reported once and reaches its child prompt", async () => {
  const repo = await newRunRepo();
  const bodyRef = { body: "owner text" };
  const gh = issueGh(bodyRef);
  const agents = { fake1: recordingAdapter([]), fake2: recordingAdapter([]) };

  const first = await dispatch(repo, agents, gh);
  expect(first.exitCode).toBe(0);
  expect(first.payload.taskIssueChanged).toBeUndefined();
  const state = await readRepoState(repo);
  expect(state.taskIssue).toMatchObject({ number: 2485, repo: "github.com/owner/repo" });
  expect(typeof state.taskIssue.bodySha256).toBe("string");
  expect(agents.fake1.recorded[0].prompt).not.toContain("task issue body changed");

  bodyRef.body = "owner changed the requirement";
  const second = await dispatch(repo, agents, gh, []);
  expect(second.exitCode, JSON.stringify(second.payload)).toBe(0);
  expect(second.payload.taskIssueChanged).toEqual({
    number: 2485,
    repo: "github.com/owner/repo",
  });
  // The settlement write holds the same field in lastResult.
  expect((await readRepoState(repo)).lastResult.taskIssueChanged).toEqual(
    second.payload.taskIssueChanged,
  );
  expect(agents.fake1.recorded[1].prompt).toContain(
    "The task issue body changed since the last read. Read the live issue again before you act.",
  );
  const after = await readRepoState(repo);
  expect(after.taskIssue.bodySha256).not.toBe(state.taskIssue.bodySha256);

  // The same body reports nothing on the next turn, so one edit is one report.
  const third = await dispatch(repo, agents, gh, []);
  expect(third.payload.taskIssueChanged).toBeUndefined();
  expect(agents.fake1.recorded[2].prompt).not.toContain("task issue body changed");
});

// Usefulness: verifies a worker turn that edits the issue body reports the change, and its own
// prompt carries no change line.
test("a change in a worker turn is reported with no child line", async () => {
  const repo = await newRunRepo();
  const bodyRef = { body: "owner text" };
  const gh = issueGh(bodyRef);
  const agents = {
    fake1: recordingAdapter([
      () => {
        bodyRef.body = "worker replaced text";
        return (
          "```agent-loop-report\n" +
          JSON.stringify({ conclusion: "c", why: "w", blockers: "b" }) +
          "\n```"
        );
      },
    ]),
    fake2: recordingAdapter([]),
  };
  const first = await dispatch(repo, agents, gh);
  expect(first.payload.taskIssueChanged).toEqual({
    number: 2485,
    repo: "github.com/owner/repo",
  });
  // The edit happened after the child started, so its prompt carries no change line.
  expect(agents.fake1.recorded[0].prompt).not.toContain("task issue body changed");
  const state = await readRepoState(repo);
  expect(state.taskIssue).toMatchObject({ number: 2485 });
});

// Usefulness: verifies a failed first read records no baseline, and the next successful read only
// sets it, so a failure never looks like an unchanged body.
test("a failed first read lets the next read become the baseline", async () => {
  const repo = await newRunRepo();
  let fail = true;
  const base = prGateGh("1".repeat(40));
  const gh = async (args, cwd, options) => {
    if (args[0] === "issue" && args[1] === "view") {
      return fail
        ? { status: 1, stdout: "", stderr: "boom" }
        : {
            status: 0,
            stdout: JSON.stringify({
              body: "text",
              url: "https://github.com/owner/repo/issues/2485",
            }),
            stderr: "",
          };
    }
    if (args[0] === "pr" && args[1] === "list") return { status: 0, stdout: "[]", stderr: "" };
    return base(args, cwd, options);
  };
  const agents = { fake1: recordingAdapter([]), fake2: recordingAdapter([]) };

  const first = await dispatch(repo, agents, gh);
  expect(first.payload.taskIssueChanged).toBeUndefined();
  expect((await readRepoState(repo)).taskIssue).toBeUndefined();

  fail = false;
  const second = await dispatch(repo, agents, gh, []);
  expect(second.payload.taskIssueChanged).toBeUndefined();
  expect((await readRepoState(repo)).taskIssue).toMatchObject({ number: 2485 });
});

// Usefulness: verifies an old state file without the baseline still dispatches and records one.
test("an old state file without a baseline keeps working", async () => {
  const repo = await newRunRepo();
  const bodyRef = { body: "text" };
  const agents = { fake1: recordingAdapter([]), fake2: recordingAdapter([]) };
  await dispatch(repo, agents, issueGh(bodyRef));

  const path = statePaths({ cwd: repo }).stateFile;
  const state = JSON.parse(await readFile(path, "utf8"));
  delete state.taskIssue;
  await writeFile(path, JSON.stringify(state));

  const result = await dispatch(repo, agents, issueGh(bodyRef), []);
  expect(result.exitCode, JSON.stringify(result.payload)).toBe(0);
  expect(result.payload.taskIssueChanged).toBeUndefined();
  expect((await readRepoState(repo)).taskIssue).toMatchObject({ number: 2485 });
});

// Usefulness: verifies a cancel during the pre-turn issue read charges no step and starts no child.
test("a cancel in the pre-turn read charges no step and starts no child", async () => {
  const repo = await newRunRepo();
  const bodyRef = { body: "text" };
  const agents = { fake1: recordingAdapter([]), fake2: recordingAdapter([]) };
  await dispatch(repo, agents, issueGh(bodyRef));
  const before = await readRepoState(repo);
  const controller = new AbortController();
  let reads = 0;
  const gh = issueGh(bodyRef, [], () => {
    reads += 1;
    controller.abort();
  });
  const result = await executeRoleCommand(withRepo(dispatchArgv([]), repo), {
    agents,
    gh,
    stdin: stdinPrompt,
    signal: controller.signal,
  });
  expect(reads).toBe(1);
  expect(result.exitCode).toBe(130);
  expect(agents.fake1.recorded).toHaveLength(1);
  expect((await readRepoState(repo)).stepsUsed).toBe(before.stepsUsed);

  // With no stored hash, the first successful read is the baseline and is saved even when the
  // turn is canceled, because it loses no change.
  const statePath = statePaths({ cwd: repo }).stateFile;
  const saved = JSON.parse(await readFile(statePath, "utf8"));
  delete saved.taskIssue;
  await writeFile(statePath, JSON.stringify(saved));
  const canceling = {
    fake1: recordingAdapter([
      () => {
        throw Object.assign(new Error("canceled"), { isCanceled: true });
      },
    ]),
    fake2: recordingAdapter([]),
  };
  const canceled = await dispatch(repo, canceling, issueGh(bodyRef), []);
  expect(canceled.exitCode).toBe(130);
  expect(canceled.payload.taskIssueChanged).toBeUndefined();
  expect((await readRepoState(repo)).taskIssue).toMatchObject({ number: 2485 });
});

// Usefulness: verifies a cancel during the post-turn issue read keeps the interrupted lifecycle and
// exit 130, the outcome the pull request read gives.
test("a cancel in the post-turn read keeps the interrupted outcome", async () => {
  const repo = await newRunRepo();
  const bodyRef = { body: "text" };
  const agents = { fake1: recordingAdapter([]), fake2: recordingAdapter([]) };
  await dispatch(repo, agents, issueGh(bodyRef));
  const controller = new AbortController();
  let reads = 0;
  const gh = issueGh(bodyRef, [], () => {
    reads += 1;
    if (reads === 2) controller.abort();
  });
  const result = await executeRoleCommand(withRepo(dispatchArgv([]), repo), {
    agents,
    gh,
    stdin: stdinPrompt,
    signal: controller.signal,
  });
  expect(reads).toBe(2);
  expect(result.exitCode).toBe(130);
  const state = await readRepoState(repo);
  expect(state.lifecycle).toBe("interrupted");
});

// Usefulness: verifies a failed worker turn that the run continues carries the field in its error
// envelope too, not only an ok turn.
test("a failed worker turn carries the task issue field", async () => {
  const repo = await newRunRepo();
  const bodyRef = { body: "one" };
  const agents = { fake1: recordingAdapter([]), fake2: recordingAdapter([]) };
  await dispatch(repo, agents, issueGh(bodyRef));
  bodyRef.body = "two";
  agents.fake1 = recordingAdapter([
    () => {
      throw new Error("worker failed");
    },
  ]);
  const result = await dispatch(repo, agents, issueGh(bodyRef), []);
  expect(result.payload.status).toBe("error");
  expect(result.payload.taskIssueChanged).toEqual({
    number: 2485,
    repo: "github.com/owner/repo",
  });
});
