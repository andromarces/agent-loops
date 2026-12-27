import { readFile, writeFile, appendFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, vi } from "vite-plus/test";
import { execa } from "execa";
import { executeRoleCommand } from "../../src/role/index.mjs";
import { runGh } from "../../src/lib/checks/gh-api.mjs";
import { statePaths } from "../../src/lib/runstate.mjs";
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

// Every test body runs through a body barrier (issue #943)
const test = createBarrierTest();

afterEach(cleanup);

/** A `gh` double that answers the repository and PR list reads of the worker envelope. */
function prListGh({
  entries = [],
  status = 0,
  stdout,
  repoUrl = "https://github.com/owner/repo",
} = {}) {
  const calls = [];
  const gh = async (args, cwd, options = {}) => {
    calls.push({ args, options });
    if (args[0] === "repo" && args[1] === "view") {
      return { status: 0, stdout: `owner/repo ${repoUrl}\n`, stderr: "" };
    }
    if (args[0] === "pr" && args[1] === "list") {
      return {
        status,
        stdout: stdout ?? (status === 0 ? JSON.stringify(entries) : ""),
        stderr: status === 0 ? "" : "gh: read failed",
      };
    }
    throw new Error(`unexpected gh call: ${args.join(" ")}`);
  };
  gh.calls = calls;
  return gh;
}

/** A run repository with an `origin` remote, as a GitHub-backed work tree has. */
async function newRemoteRunRepo() {
  const repo = await newRunRepo();
  await execa("git", ["remote", "add", "origin", "https://github.com/owner/repo"], { cwd: repo });
  return repo;
}

const agents = () => ({ fake1: recordingAdapter([]), fake2: recordingAdapter([]) });

// Usefulness: verifies a worker turn that opens a PR carries its number and head in the envelope
// and the state. The parent then reads no free text for the PR source.
test("a worker turn carries the open PR of its branch", async () => {
  const repo = await newRemoteRunRepo();
  const gh = prListGh({
    entries: [{ number: 1755, headRefOid: HEAD, isCrossRepository: false }],
  });

  const result = await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), {
    agents: agents(),
    stdin: stdinPrompt,
    gh,
  });

  expect(result.exitCode).toBe(0);
  expect(result.payload.workTree.pr).toEqual({
    number: 1755,
    head: HEAD,
    repo: "github.com/owner/repo",
  });
  expect((await readRepoState(repo)).lastResult.workTree.pr).toEqual({
    number: 1755,
    head: HEAD,
    repo: "github.com/owner/repo",
  });
  const listCall = gh.calls.find((call) => call.args[0] === "pr");
  expect(listCall.args.slice(0, 5)).toEqual([
    "pr",
    "list",
    "--repo",
    "github.com/owner/repo",
    "--head",
  ]);
  expect(listCall.args.slice(6, 8)).toEqual(["--state", "open"]);
  expect(listCall.args).toContain("number,headRefOid,isCrossRepository");
});

// Usefulness: verifies a worker turn with no open PR carries no field and stays ok.
test("a worker turn with no open PR carries no field and stays ok", async () => {
  const repo = await newRemoteRunRepo();

  const result = await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), {
    agents: agents(),
    stdin: stdinPrompt,
    gh: prListGh({ entries: [] }),
  });

  expect(result.exitCode).toBe(0);
  expect(result.payload.status).toBe("ok");
  expect(result.payload.workTree).not.toHaveProperty("pr");
});

// Usefulness: verifies a worker turn in a repository with no remote reads no GitHub state and
// emits no failed-read warning, so a local-only run stays quiet.
test("a worker turn in a repository with no remote reads no PR and warns nothing", async () => {
  const repo = await newRunRepo();
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const result = await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), {
      agents: agents(),
      stdin: stdinPrompt,
      gh: async () => {
        throw new Error("a repository with no remote read GitHub");
      },
    });

    expect(result.exitCode).toBe(0);
    expect(result.payload.workTree).not.toHaveProperty("pr");
    const warnings = errorSpy.mock.calls.map((call) => call.join(" "));
    expect(warnings.some((line) => line.includes("work tree PR read failed"))).toBe(false);
  } finally {
    errorSpy.mockRestore();
  }
});

// Usefulness: verifies a failed PR read carries no field, logs one warning, and keeps the turn ok.
test("a failed PR read carries no field and keeps the turn ok", async () => {
  const repo = await newRemoteRunRepo();
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const result = await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), {
      agents: agents(),
      stdin: stdinPrompt,
      gh: prListGh({ status: 1 }),
    });

    expect(result.exitCode).toBe(0);
    expect(result.payload.status).toBe("ok");
    expect(result.payload.workTree).not.toHaveProperty("pr");
    const warnings = errorSpy.mock.calls.map((call) => call.join(" "));
    expect(warnings.some((line) => line.includes("work tree PR read failed"))).toBe(true);
  } finally {
    errorSpy.mockRestore();
  }
});

// Usefulness: verifies a cancel during the PR read keeps the turn evidence. The turn exits 130
// with the interrupted lifecycle, not an ok turn.
test("a cancel during the PR read keeps the turn evidence and exits 130", async () => {
  const repo = await newRemoteRunRepo();
  const controller = new AbortController();
  const gh = async (args, cwd, options = {}) => {
    controller.abort();
    return runGh(args, cwd, options);
  };
  const worker = recordingAdapter([
    async (_state, _prompt, options) => {
      await execa("git", ["config", "user.name", "Envelope Probe"], { cwd: options.cwd });
      return WORKER_REPLY;
    },
  ]);

  const result = await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), {
    agents: { fake1: worker, fake2: recordingAdapter([]) },
    stdin: stdinPrompt,
    gh,
    signal: controller.signal,
  });

  expect(result.exitCode).toBe(130);
  expect(result.payload.status).toBe("error");
  expect(result.payload.sharedGitChanged).toContain("user.name");
  const state = await readRepoState(repo);
  expect(state.lifecycle).toBe("interrupted");
  expect(state.lastResult.sharedGitChanged).toContain("user.name");
});

// Usefulness: verifies #2090 on the interactive path: a reviewer prompt after a worker turn reads
// an open PR. The prompt names it, carries the title and body check, and the run declares no PR.
test("a reviewer prompt names the open PR of the worker envelope without declaring it", async () => {
  const repo = await newRemoteRunRepo();
  await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), {
    agents: agents(),
    stdin: stdinPrompt,
    gh: prListGh({ entries: [{ number: 1755, headRefOid: HEAD, isCrossRepository: false }] }),
  });
  const reviewer = recordingAdapter([]);

  const result = await executeRoleCommand(withRepo(dispatchArgv([], "reviewer"), repo), {
    agents: { fake1: recordingAdapter([]), fake2: reviewer },
    stdin: stdinPrompt,
    gh: async () => {
      throw new Error("the reviewer turn read GitHub");
    },
  });

  expect(result.exitCode).toBe(0);
  expect(reviewer.recorded[0].prompt).toContain("This prompt names PR github.com/owner/repo#1755.");
  expect(reviewer.recorded[0].prompt).toContain(
    "Pass --repo github.com/owner/repo to each gh pr read for it.",
  );
  expect(reviewer.recorded[0].prompt).toContain(
    "When the task or this prompt names a pull request, check that each claim in the pull request body matches the reviewed head.",
  );
  expect(reviewer.recorded[0].prompt).toContain(
    "Check the pull request title against the reviewed head the same way.",
  );
  expect((await readRepoState(repo)).pr).toBeNull();
});

// Usefulness: verifies #2090: a role-path PR on an Enterprise host names that host.
test("a reviewer prompt names an Enterprise repository with its host", async () => {
  const repo = await newRemoteRunRepo();
  await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), {
    agents: agents(),
    stdin: stdinPrompt,
    gh: prListGh({
      entries: [{ number: 1755, headRefOid: HEAD, isCrossRepository: false }],
      repoUrl: "https://ghe.example.com/owner/repo",
    }),
  });
  const reviewer = recordingAdapter([]);

  const result = await executeRoleCommand(withRepo(dispatchArgv([], "reviewer"), repo), {
    agents: { fake1: recordingAdapter([]), fake2: reviewer },
    stdin: stdinPrompt,
    gh: async () => {
      throw new Error("the reviewer turn read GitHub");
    },
  });

  expect(result.exitCode).toBe(0);
  expect(reviewer.recorded[0].prompt).toContain(
    "This prompt names PR ghe.example.com/owner/repo#1755.",
  );
  expect(reviewer.recorded[0].prompt).toContain(
    "Pass --repo ghe.example.com/owner/repo to each gh pr read for it.",
  );
});

// Usefulness: issue #2335 review — a legacy state recovers lastResult.workTree.pr for the worker gate.
test("a legacy state recovers lastResult.workTree.pr for the worker gate", async () => {
  const repo = await newRemoteRunRepo();
  const entries = [{ number: 1755, headRefOid: HEAD, isCrossRepository: false }];
  await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), {
    agents: agents(),
    stdin: stdinPrompt,
    gh: prListGh({ entries }),
  });
  const paths = statePaths({ cwd: repo });
  const state = JSON.parse(await readFile(paths.stateFile, "utf8"));
  delete state.workerPr;
  delete state.lastResult.workTree.pr.repo;
  // Clearing the session id forces a full turn, which applies the gate.
  state.roles.worker.sessionId = null;
  await writeFile(paths.stateFile, JSON.stringify(state));
  const worker = recordingAdapter([]);
  const result = await executeRoleCommand(withRepo(dispatchArgv([], "worker"), repo), {
    agents: { fake1: worker, fake2: recordingAdapter([]) },
    stdin: stdinPrompt,
    gh: prListGh({ entries }),
  });
  expect(result.exitCode).toBe(0);
  expect(worker.recorded[0].prompt).toContain("Run the whole edit of a shared issue");
  expect(worker.recorded[0].prompt).toContain("--replace <first file> <edited file>");
});

// Usefulness: issue #2335 review — a recorded worker-opened PR opens the worker body-edit gate.
test("a recorded worker-opened PR opens the worker body-edit gate", async () => {
  const repo = await newRemoteRunRepo();
  const entries = [{ number: 1755, headRefOid: HEAD, isCrossRepository: false }];
  const first = recordingAdapter([]);
  await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), {
    agents: { fake1: first, fake2: recordingAdapter([]) },
    stdin: stdinPrompt,
    gh: prListGh({ entries }),
  });
  expect(first.recorded[0].prompt).not.toContain("Run the whole edit of a shared issue");
  // Clearing the session id forces a full turn, which applies the gate.
  const paths = statePaths({ cwd: repo });
  const state = JSON.parse(await readFile(paths.stateFile, "utf8"));
  state.roles.worker.sessionId = null;
  await writeFile(paths.stateFile, JSON.stringify(state));
  const second = recordingAdapter([]);
  const result = await executeRoleCommand(withRepo(dispatchArgv([], "worker"), repo), {
    agents: { fake1: second, fake2: recordingAdapter([]) },
    stdin: stdinPrompt,
    gh: prListGh({ entries }),
  });
  expect(result.exitCode).toBe(0);
  expect(second.recorded[0].prompt).toContain("Run the whole edit of a shared issue");
  expect(second.recorded[0].prompt).toContain("--replace <first file> <edited file>");
});

// Usefulness: verifies #2090: a second reviewer prompt keeps the PR after the first review.
test("two reviewer prompts after one worker turn both name the envelope PR", async () => {
  const repo = await newRemoteRunRepo();
  await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), {
    agents: agents(),
    stdin: stdinPrompt,
    gh: prListGh({ entries: [{ number: 1755, headRefOid: HEAD, isCrossRepository: false }] }),
  });
  const reviewer = recordingAdapter([]);
  const noGh = async () => {
    throw new Error("the reviewer turn read GitHub");
  };
  for (let turn = 0; turn < 2; turn += 1) {
    const result = await executeRoleCommand(withRepo(dispatchArgv([], "reviewer"), repo), {
      agents: { fake1: recordingAdapter([]), fake2: reviewer },
      stdin: stdinPrompt,
      gh: noGh,
    });
    expect(result.exitCode).toBe(0);
  }

  expect(reviewer.recorded).toHaveLength(2);
  for (const turn of reviewer.recorded) {
    expect(turn.prompt).toContain("This prompt names PR github.com/owner/repo#1755.");
    expect(turn.prompt).toContain("pull request body");
  }
  expect((await readRepoState(repo)).pr).toBeNull();
});

// Usefulness: verifies #2090: a state without workerPr recovers the last worker result and saves it.
test("a state saved before workerPr recovers the last worker result for later reviews", async () => {
  const repo = await newRemoteRunRepo();
  await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), {
    agents: agents(),
    stdin: stdinPrompt,
    gh: prListGh({ entries: [{ number: 1755, headRefOid: HEAD, isCrossRepository: false }] }),
  });
  const paths = statePaths({ cwd: repo });
  const state = JSON.parse(await readFile(paths.stateFile, "utf8"));
  delete state.workerPr;
  // A state written before the repository field carries no repo.
  delete state.lastResult.workTree.pr.repo;
  await writeFile(paths.stateFile, JSON.stringify(state));
  const reviewer = recordingAdapter([]);
  const noGh = async () => {
    throw new Error("the reviewer turn read GitHub");
  };

  for (let turn = 0; turn < 2; turn += 1) {
    const result = await executeRoleCommand(withRepo(dispatchArgv([], "reviewer"), repo), {
      agents: { fake1: recordingAdapter([]), fake2: reviewer },
      stdin: stdinPrompt,
      gh: noGh,
    });
    expect(result.exitCode).toBe(0);
  }

  expect(reviewer.recorded).toHaveLength(2);
  for (const turn of reviewer.recorded) {
    expect(turn.prompt).toContain("This prompt names PR 1755.");
    expect(turn.prompt).toContain("pull request body");
  }
  const saved = await readRepoState(repo);
  expect(saved.workerPr).toEqual({ number: 1755, repo: null });
  expect(saved.pr).toBeNull();
});

// Usefulness: verifies #2090: a later worker turn that reads no PR clears the prompt PR.
test("a worker turn with no open PR clears the PR of the next reviewer prompt", async () => {
  const repo = await newRemoteRunRepo();
  await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), {
    agents: agents(),
    stdin: stdinPrompt,
    gh: prListGh({ entries: [{ number: 1755, headRefOid: HEAD, isCrossRepository: false }] }),
  });
  await executeRoleCommand(withRepo(dispatchArgv([], "worker"), repo), {
    agents: agents(),
    stdin: stdinPrompt,
    gh: prListGh({ entries: [] }),
  });
  const reviewer = recordingAdapter([]);

  const result = await executeRoleCommand(withRepo(dispatchArgv([], "reviewer"), repo), {
    agents: { fake1: recordingAdapter([]), fake2: reviewer },
    stdin: stdinPrompt,
    gh: async () => {
      throw new Error("the reviewer turn read GitHub");
    },
  });

  expect(result.exitCode).toBe(0);
  expect(reviewer.recorded[0].prompt).not.toContain("This prompt names PR");
  expect(reviewer.recorded[0].prompt).not.toContain("pull request body");
});

// Usefulness: verifies a reviewer turn reads no PR, so the field belongs to the worker only.
test("a reviewer turn reads no PR", async () => {
  const repo = await newRemoteRunRepo();
  await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), {
    agents: agents(),
    stdin: stdinPrompt,
    gh: prListGh({ entries: [] }),
  });
  const reviewerGh = vi.fn(async () => {
    throw new Error("the reviewer turn read a PR");
  });

  const result = await executeRoleCommand(withRepo(dispatchArgv([], "reviewer"), repo), {
    agents: agents(),
    stdin: stdinPrompt,
    gh: reviewerGh,
  });

  expect(result.exitCode).toBe(0);
  expect(reviewerGh).not.toHaveBeenCalled();
  expect(result.payload.workTree).toBeUndefined();
});

// Usefulness: issue #2358 — a worker-opened PR opens the gate inside one session, so the next resumed turn carries the rules and the turn after does not (that carrying turn ended ok), with no session reset.
test("a worker-opened PR sends the rules on the next resumed turn in the same session", async () => {
  const repo = await newRunRepo();
  // The remote section goes into the config in process, so this case starts no git command itself.
  await appendFile(
    join(repo, ".git", "config"),
    '[remote "origin"]\n\turl = https://github.com/owner/repo\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n',
  );
  let opened = false;
  const gh = async (args) => {
    if (args[0] === "repo" && args[1] === "view")
      return { status: 0, stdout: "owner/repo https://github.com/owner/repo\n", stderr: "" };
    if (args[0] === "pr" && args[1] === "list") {
      return {
        status: 0,
        stdout: opened
          ? JSON.stringify([{ number: 1755, headRefOid: HEAD, isCrossRepository: false }])
          : "[]",
        stderr: "",
      };
    }
    throw new Error("unexpected gh call: " + args.join(" "));
  };
  const worker = recordingAdapter([
    () => {
      opened = true;
      return WORKER_REPLY;
    },
  ]);
  const deps = () => ({
    agents: { fake1: worker, fake2: recordingAdapter([]) },
    stdin: stdinPrompt,
    gh,
  });
  const blockOf = (prompt) => {
    const start = prompt.indexOf("The temporary directory that");
    const end = prompt.indexOf("The first-turn rules still hold.");
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    return prompt.slice(start, end);
  };
  const first = await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), deps());
  expect(first.exitCode).toBe(0);
  expect(worker.recorded[0].prompt).not.toContain("Run the whole edit of a shared issue");
  expect(worker.recorded[0].incomingSessionId).toBeNull();
  const afterFirst = await readRepoState(repo);
  expect(afterFirst.roles.worker.bodyEditRulesPending).toBe(true);
  const sessionId = afterFirst.roles.worker.sessionId;
  expect(sessionId).toBeTruthy();

  const second = await executeRoleCommand(withRepo(dispatchArgv([], "worker"), repo), deps());
  expect(second.exitCode).toBe(0);
  expect(worker.recorded[1].incomingSessionId).toBe(sessionId);
  expect(blockOf(worker.recorded[1].prompt)).toContain("Run the whole edit of a shared issue");
  expect(blockOf(worker.recorded[1].prompt)).toContain("--replace <first file> <edited file>");
  expect((await readRepoState(repo)).roles.worker.bodyEditRulesPending).toBeUndefined();

  const third = await executeRoleCommand(withRepo(dispatchArgv([], "worker"), repo), deps());
  expect(third.exitCode).toBe(0);
  expect(worker.recorded[2].incomingSessionId).toBe(sessionId);
  expect(blockOf(worker.recorded[2].prompt)).not.toContain("Run the whole edit of a shared issue");
  expect(blockOf(worker.recorded[2].prompt)).not.toContain("--replace <first file> <edited file>");
});
