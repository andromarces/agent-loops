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
function issueGh(bodyRef, calls = []) {
  const base = prGateGh("1".repeat(40));
  return async (args, cwd, options) => {
    if (args[0] === "issue" && args[1] === "view") {
      calls.push(args.join(" "));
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
  expect(state.taskIssue).toMatchObject({ number: 2485, repo: "owner/repo" });
  expect(typeof state.taskIssue.bodySha256).toBe("string");
  expect(agents.fake1.recorded[0].prompt).not.toContain("task issue body changed");

  bodyRef.body = "owner changed the requirement";
  const second = await dispatch(repo, agents, gh, []);
  expect(second.exitCode, JSON.stringify(second.payload)).toBe(0);
  expect(second.payload.taskIssueChanged).toEqual({
    number: 2485,
    repo: "owner/repo",
    when: "before-turn",
  });
  expect(agents.fake1.recorded[1].prompt).toContain(
    "The task issue body changed since the last read. Read the live issue again before you act.",
  );
  const after = await readRepoState(repo);
  expect(after.taskIssue.bodySha256).not.toBe(state.taskIssue.bodySha256);

  // The same body reports nothing on the next turn, so one edit is one report.
  const third = await dispatch(repo, agents, gh, []);
  expect(third.payload.taskIssueChanged).toBeUndefined();
});

// Usefulness: verifies a worker turn that edits the issue body reports an in-turn change.
test("a change in a worker turn is reported as in-turn", async () => {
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
    repo: "owner/repo",
    when: "in-turn",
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
