import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { execa } from "execa";
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vite-plus/test";
import { runChild } from "../src/child-turn.mjs";
import { scripted } from "./agent-doubles.mjs";
import { removePath } from "./fs-helpers.mjs";
import { createTempRepo } from "./git-helpers.mjs";

// One repository for the case that needs a real Git hook. Each case uses its own turn environment and
// asserts only on its own evidence.
const REPORT = "Conclusion: done\nWhy: tests pass\nBlockers: none";
const INVALID = "Conclusion: done\nWhy: tests pass\nChecks: npm test";
const REPAIRED =
  "Conclusion: done\nWhy: tests pass\nBlockers: none\nChecks: npm test\nNotes: none\nDeferred: none";

let repo;
beforeAll(async () => {
  repo = await createTempRepo();
  await mkdir(join(repo, ".git", "hooks"), { recursive: true });
  const hook = join(repo, ".git", "hooks", "pre-commit");
  await writeFile(hook, "#!/bin/sh\nexit 0\n");
  if (process.platform !== "win32") await chmod(hook, 0o755);
});
afterAll(async () => {
  await removePath(repo);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const turn = (agent) =>
  runChild({
    agents: { fake: { privateTmpdir: true, ...scripted(agent) } },
    role: { kind: "fake", sessionId: null },
    roleName: "worker",
    prompt: "go",
    cwd: repo,
  });

const commitReply = (result) => async (_state, _prompt, options) => {
  await execa("git", ["commit", "--allow-empty", "-m", "hooked"], {
    cwd: options.cwd,
    env: options.env,
  });
  return result;
};

// Writes the trace2 events of one pre-commit hook run into the turn's target, so a case can supply
// hook evidence without starting a Git process.
const trace2HookReply = (result) => async (_state, _prompt, options) => {
  const start = {
    event: "child_start",
    sid: "s",
    thread: "main",
    time: "2026-12-08T00:00:00.000000Z",
    child_id: 0,
    child_class: "hook",
    hook_name: "pre-commit",
  };
  const exit = {
    event: "child_exit",
    sid: "s",
    thread: "main",
    time: "2026-12-08T00:00:01.000000Z",
    child_id: 0,
  };
  await writeFile(
    join(options.env.GIT_TRACE2_EVENT, "pre-commit"),
    `${JSON.stringify(start)}\n${JSON.stringify(exit)}\n`,
  );
  return result;
};

// Usefulness: ADR 0207 — the runtime forces full records and no file limit in the child
// environment, so an inherited BRIEF=1 or MAX_FILES=1 cannot hide an unwrapped hooked commit.
test("inherited brief and max-file settings do not hide a hooked commit", async () => {
  vi.stubEnv("GIT_TRACE2_EVENT_BRIEF", "1");
  vi.stubEnv("GIT_TRACE2_MAX_FILES", "1");
  let turnEnv;
  const result = await turn([
    async (state, prompt, options) => {
      turnEnv = options.env;
      return commitReply(REPORT)(state, prompt, options);
    },
  ]);
  expect(turnEnv.GIT_TRACE2_EVENT_BRIEF).toBe("0");
  expect(turnEnv.GIT_TRACE2_MAX_FILES).toBe("0");
  expect(result.hookOutsideSlot).toEqual(["pre-commit"]);
});

// Usefulness: ADR 0207 — each evidence read gets its own 10 s deadline. A repair turn that starts
// more than 10 s after the first read must not discard the first read's valid evidence. The evidence
// is prewritten trace2 data, so this case starts no Git process.
test("a late second read keeps the first read's evidence", async () => {
  const realNow = Date.now;
  const offset = { ms: 0 };
  vi.spyOn(Date, "now").mockImplementation(() => realNow() + offset.ms);
  const result = await turn([
    trace2HookReply(INVALID),
    async () => {
      offset.ms += 11_000;
      return REPAIRED;
    },
  ]);
  expect(result.status).toBe("ok");
  expect(result.hookOutsideSlot).toEqual(["pre-commit"]);
});
