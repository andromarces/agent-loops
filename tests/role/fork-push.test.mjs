import { execa } from "execa";
import { afterEach, expect } from "vite-plus/test";
import { executeRoleCommand } from "../../src/role/index.mjs";
import { warnLinesOf } from "../../src/lib/log.mjs";
import { prGateGh } from "../gh-doubles.mjs";
import {
  cleanup,
  dispatchArgv,
  INIT_OVERRIDES,
  newRunRepo,
  readRepoState,
  recordingAdapter,
  stdinPrompt,
  withRepo,
  WORKER_REPLY,
} from "./helpers.mjs";
import { createBarrierTest } from "../barrier-helpers.mjs";

const HEAD = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const FORK_URL = "https://github.com/4onv/agent-loops.git";
const BASE_URL = "https://github.com/owner/repo.git";

// Every test body runs through a body barrier (issue #943)
const forkTest = createBarrierTest();

afterEach(cleanup);

/** A `gh` double that answers the gate reads and a fork pull request 42. */
function forkGh(head, calls, { failPrView = false } = {}) {
  const gate = prGateGh(head, calls);
  const gh = async (args, cwd, options) => {
    if (args[0] === "pr" && args[1] === "view") {
      calls.push(args.join(" "));
      if (failPrView && !gh.fixed) {
        return { status: 1, stdout: "", stderr: "gh: HTTP 500" };
      }
      return {
        status: 0,
        stdout: JSON.stringify({
          headRefOid: head,
          baseRefName: "main",
          mergeStateStatus: "CLEAN",
          potentialMergeCommit: null,
          state: "OPEN",
          url: "https://github.com/owner/repo/pull/42",
          headRefName: "fix/contrib",
          headRepository: { nameWithOwner: "4onv/agent-loops" },
          isCrossRepository: true,
        }),
        stderr: "",
      };
    }
    return gate(args, cwd, options);
  };
  return gh;
}

const prViews = (calls) => calls.filter((key) => key.startsWith("pr view "));

async function forkRepo() {
  const repo = await newRunRepo();
  await execa("git", ["remote", "add", "origin", BASE_URL], { cwd: repo });
  await execa("git", ["remote", "add", "fork", FORK_URL], { cwd: repo });
  return repo;
}

const workerDispatch = (repo, agents, gh, role = "worker") =>
  executeRoleCommand(withRepo(dispatchArgv([], role), repo), {
    agents,
    stdin: stdinPrompt,
    gh,
  });

const FORK_PUSH = "git push -u fork fix/contrib";
const CREDIT = "never amend, squash, rebase, or force push";

// Usefulness: a first worker turn of a declared fork pull request names the fork push and credit rule.
forkTest("a first worker turn of a declared fork pull request names the fork push", async () => {
  const repo = await forkRepo();
  const calls = [];
  const agents = { fake1: recordingAdapter([]), fake2: recordingAdapter([]) };
  await executeRoleCommand(withRepo(dispatchArgv([...INIT_OVERRIDES, "--pr", "42"]), repo), {
    agents,
    stdin: stdinPrompt,
    gh: forkGh(HEAD, calls),
  });
  const prompt = agents.fake1.recorded[0].prompt;
  expect(prompt).toContain(FORK_PUSH);
  expect(prompt).toContain("to no remote of the base repository");
  expect(prompt).toContain(CREDIT);
});

// Usefulness: a resumed worker turn reuses the completed fork read instead of reading again.
forkTest("a resumed worker turn reuses the completed fork read", async () => {
  const repo = await forkRepo();
  const calls = [];
  const agents = { fake1: recordingAdapter([]), fake2: recordingAdapter([]) };
  const gh = forkGh(HEAD, calls);
  await executeRoleCommand(withRepo(dispatchArgv([...INIT_OVERRIDES, "--pr", "42"]), repo), {
    agents,
    stdin: stdinPrompt,
    gh,
  });
  await workerDispatch(repo, agents, gh);
  expect(prViews(calls)).toHaveLength(2);
  const prompt = agents.fake1.recorded[1].prompt;
  expect(prompt).toContain(FORK_PUSH);
  expect(prompt).toContain(CREDIT);
});

// Usefulness: the preamble turn of a replaced conversation carries the fork push rule.
forkTest("a preamble turn after a replacement carries the fork push rule", async () => {
  const repo = await forkRepo();
  const calls = [];
  let n = 0;
  const replacing = {
    recorded: [],
    async run(state, prompt) {
      this.recorded.push({ prompt });
      n += 1;
      state.sessionId ??= "sess-1";
      if (n === 1) state.conversationReplaced = true;
      return n === 1 ? WORKER_REPLY : "OK";
    },
  };
  const agents = { fake1: replacing, fake2: recordingAdapter([]) };
  await executeRoleCommand(withRepo(dispatchArgv([...INIT_OVERRIDES, "--pr", "42"]), repo), {
    agents,
    stdin: stdinPrompt,
    gh: forkGh(HEAD, calls),
  });
  expect(replacing.recorded).toHaveLength(2);
  expect(replacing.recorded[1].prompt).toContain(FORK_PUSH);
  expect(replacing.recorded[1].prompt).toContain(CREDIT);
});

// Usefulness: a missing-session rerun as a first turn carries the fork push rule.
forkTest("a missing-session rerun carries the fork push rule", async () => {
  const repo = await forkRepo();
  const calls = [];
  const gh = forkGh(HEAD, calls);
  const first = { fake1: recordingAdapter([]), fake2: recordingAdapter([]) };
  await executeRoleCommand(withRepo(dispatchArgv([...INIT_OVERRIDES, "--pr", "42"]), repo), {
    agents: first,
    stdin: stdinPrompt,
    gh,
  });
  let n = 0;
  const missing = {
    recorded: [],
    async run(state, prompt) {
      this.recorded.push({ prompt });
      n += 1;
      state.sessionId ??= "sess-1";
      if (n === 1) throw Object.assign(new Error("missing session"), { sessionMissing: true });
      return WORKER_REPLY;
    },
  };
  const agents = { fake1: missing, fake2: recordingAdapter([]) };
  await workerDispatch(repo, agents, gh);
  expect(missing.recorded).toHaveLength(2);
  expect(missing.recorded[1].prompt).toContain(FORK_PUSH);
  expect(missing.recorded[1].prompt).toContain(CREDIT);
});

// Usefulness: a failed fork read warns once and reads again on the next worker turn.
forkTest("a failed fork read warns once and the next worker turn reads again", async () => {
  const repo = await forkRepo();
  const calls = [];
  const gh = forkGh(HEAD, calls, { failPrView: true });
  const first = { fake1: recordingAdapter([]), fake2: recordingAdapter([]) };
  const firstWarnings = await warnLinesOf(() =>
    executeRoleCommand(withRepo(dispatchArgv([...INIT_OVERRIDES, "--pr", "42"]), repo), {
      agents: first,
      stdin: stdinPrompt,
      gh,
    }),
  );
  expect(first.fake1.recorded[0].prompt).not.toContain(FORK_PUSH);
  expect(prViews(calls)).toHaveLength(2);
  expect(firstWarnings.filter((line) => line.includes("fork read"))).toHaveLength(1);
  gh.fixed = true;
  const second = { fake1: recordingAdapter([]), fake2: recordingAdapter([]) };
  const secondWarnings = await warnLinesOf(() => workerDispatch(repo, second, gh));
  expect(second.fake1.recorded[0].prompt).toContain(FORK_PUSH);
  expect(prViews(calls)).toHaveLength(3);
  expect(secondWarnings.filter((line) => line.includes("fork read"))).toHaveLength(0);
});

// Usefulness: a remote added between two turns can change the match, so each worker turn matches
// the current push URLs and keeps only the completed GitHub read.
forkTest(
  "a base push URL added between turns gives the no-push text on the second turn",
  async () => {
    const repo = await forkRepo();
    const calls = [];
    const gh = forkGh(HEAD, calls);
    const first = { fake1: recordingAdapter([]), fake2: recordingAdapter([]) };
    await executeRoleCommand(withRepo(dispatchArgv([...INIT_OVERRIDES, "--pr", "42"]), repo), {
      agents: first,
      stdin: stdinPrompt,
      gh,
    });
    expect(first.fake1.recorded[0].prompt).toContain(FORK_PUSH);
    await execa("git", ["remote", "set-url", "--add", "--push", "fork", BASE_URL], { cwd: repo });
    const second = { fake1: recordingAdapter([]), fake2: recordingAdapter([]) };
    const secondWarnings = await warnLinesOf(() => workerDispatch(repo, second, gh));
    expect(second.fake1.recorded[0].prompt).toContain(
      "Do not push: no remote of this work tree names the head repository",
    );
    expect(second.fake1.recorded[0].prompt).toContain("report the missing remote");
    expect(prViews(calls)).toHaveLength(2);
    expect(secondWarnings.filter((line) => line.includes("fork read"))).toHaveLength(0);
  },
);

// Usefulness: `declare-pr` after init routes the next worker turn through the fork push rule.
forkTest("a PR declared after init gives the next worker turn the fork push rule", async () => {
  const repo = await forkRepo();
  const calls = [];
  const gh = forkGh(HEAD, calls);
  const initAgents = { fake1: recordingAdapter([]), fake2: recordingAdapter([]) };
  const init = await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), {
    agents: initAgents,
    stdin: stdinPrompt,
    gh,
  });
  expect(init.exitCode).toBe(0);
  const declared = await executeRoleCommand(
    withRepo(
      ["declare-pr", "--cwd", "<repo>", "--parent-session", "parent-sess-1", "--pr", "42"],
      repo,
    ),
    { gh },
  );
  expect(declared.exitCode).toBe(0);
  const second = { fake1: recordingAdapter([]), fake2: recordingAdapter([]) };
  const turn = await workerDispatch(repo, second, gh);
  expect(turn.exitCode).toBe(0);
  expect(second.fake1.recorded[0].prompt).toContain(FORK_PUSH);
  expect(second.fake1.recorded[0].prompt).toContain(CREDIT);
});

// Usefulness: a cancel during the fork read ends the turn before the step is charged.
forkTest("a cancel during the fork read ends the turn before the step is charged", async () => {
  const repo = await forkRepo();
  const calls = [];
  // The first turn keeps no head: its fork read fails, so the next turn reads again.
  const inner = forkGh(HEAD, calls, { failPrView: true });
  const controller = new AbortController();
  const gh = async (args, cwd, options) => {
    // The turn gate reads at init only; the next `pr view` is the fork read.
    if (args[0] === "pr" && args[1] === "view") controller.abort();
    return inner(args, cwd, options);
  };
  await executeRoleCommand(withRepo(dispatchArgv([...INIT_OVERRIDES, "--pr", "42"]), repo), {
    agents: { fake1: recordingAdapter([]), fake2: recordingAdapter([]) },
    stdin: stdinPrompt,
    gh: inner,
  });
  inner.fixed = true;
  const warnings = await warnLinesOf(async () => {
    const turn = await executeRoleCommand(withRepo(dispatchArgv([], "worker"), repo), {
      agents: { fake1: recordingAdapter([]), fake2: recordingAdapter([]) },
      stdin: stdinPrompt,
      gh,
      signal: controller.signal,
    });
    expect(turn.exitCode).toBe(130);
    expect(turn.payload).toMatchObject({ status: "error" });
  });
  expect(warnings.filter((line) => line.includes("fork read"))).toHaveLength(0);
  expect((await readRepoState(repo)).stepsUsed).toBe(1);
});
