import { execFileSync } from "node:child_process";
import { access, mkdir, mkdtemp, readdir, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execa } from "execa";
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vite-plus/test";
import { runMuse } from "../../src/agents/muse.mjs";
import { exec } from "../../src/lib/exec.mjs";

vi.mock("../../src/lib/exec.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  exec: vi.fn(),
}));
vi.mock("../../src/lib/log.mjs", () => ({
  logDebug: vi.fn(),
  logInfo: vi.fn(),
  logInfoFull: vi.fn(),
  logWarn: vi.fn(),
  logWarnFull: vi.fn(),
  logError: vi.fn(),
  setVerbose: vi.fn(),
  setLogsToStderr: vi.fn(),
}));

const SESSION = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const MODEL = "muse-ember-1.1";
const DIRS = [];
let promptCaseRoot = null;
let promptCaseSkipReason = null;

beforeAll(async () => {
  if (process.platform !== "win32") {
    promptCaseSkipReason = "case-sensitive Windows directory test needs Windows";
    return;
  }
  const base = await mkdtemp(join(tmpdir(), "muse-case-sensitive-"));
  try {
    execFileSync("fsutil.exe", ["file", "setCaseSensitiveInfo", base, "enable"], {
      stdio: "pipe",
    });
    promptCaseRoot = base;
  } catch (err) {
    const detail = (
      err?.stderr?.toString() ||
      err?.stdout?.toString() ||
      err?.message ||
      String(err)
    ).trim();
    promptCaseSkipReason = `host refused fsutil file setCaseSensitiveInfo <dir> enable: ${detail}`;
    await rm(base, { recursive: true, force: true });
  }
});

afterAll(async () => {
  if (promptCaseRoot !== null) await rm(promptCaseRoot, { recursive: true, force: true });
});

afterEach(async () => {
  vi.mocked(exec).mockReset();
  vi.unstubAllEnvs();
  for (const dir of DIRS.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function promptDir() {
  const dir = await mkdtemp(join(tmpdir(), "muse-adapter-"));
  DIRS.push(dir);
  return dir;
}

const envFor = (dir) => ({ TMPDIR: dir, TEMP: dir, TMP: dir });

function event(payloadType, payload, stream = { kind: "session", id: SESSION }) {
  return JSON.stringify({ stream, payload_type: payloadType, payload });
}

function usagePayload(
  models = [
    {
      model: MODEL,
      input_tokens: 100,
      cached_tokens: 20,
      output_tokens: 10,
      reasoning_tokens: 5,
      calls: 1,
    },
  ],
) {
  return {
    kind: "run_usage",
    command_id: "cmd-1",
    run_stream: { kind: "run", id: "run-1" },
    models,
    calls: models.length > 0 ? 1 : 0,
    completed_calls: models.length > 0 ? 1 : 0,
    failed_calls: 0,
    cancelled_calls: 0,
    children_included: true,
    children: { models: [] },
    allowance: {
      tier: null,
      window: { used_percent: 1, resets_at_ms: 1 },
      weekly: { used_percent: 1, resets_at_ms: 1 },
      as_of_ms: 1,
      source: "stream",
    },
  };
}

function completedOutput({ sessionId = SESSION, text = "done", models, configured = MODEL } = {}) {
  return (
    [
      event(
        "run.model.configured",
        { kind: "run_model_configured", model_id: configured },
        { kind: "session", id: sessionId },
      ),
      event("run.usage", usagePayload(models), { kind: "exec.usage", id: sessionId }),
      event(
        "run.terminal.completed",
        { kind: "run_terminal", terminal: "completed", text, reason: null },
        { kind: "session", id: sessionId },
      ),
    ].join("\n") + "\n"
  );
}

function failedOutput({
  sessionId = SESSION,
  reason = "failed",
  models = [],
  configured = MODEL,
} = {}) {
  return (
    [
      event(
        "run.model.configured",
        { kind: "run_model_configured", model_id: configured },
        { kind: "session", id: sessionId },
      ),
      event("run.usage", usagePayload(models), { kind: "exec.usage", id: sessionId }),
      event(
        "run.terminal.failed",
        { kind: "run_terminal", terminal: "failed", text: "", reason },
        { kind: "session", id: sessionId },
      ),
    ].join("\n") + "\n"
  );
}

function execError(fields) {
  return Object.assign(new Error(fields.message ?? "muse exited with code 1."), {
    name: "ExecError",
    exitCode: 1,
    stdout: "",
    stderr: "",
    timedOut: false,
    isCanceled: false,
    isTerminated: false,
    ...fields,
  });
}

function lastPromptFile(args) {
  const index = args.indexOf("--prompt-file");
  return index === -1 ? null : args[index + 1];
}

// Usefulness: verifies the Muse worker prompt is written outside the work tree in the private turn
// temporary directory, passed with --prompt-file, and removed after a successful turn.
test("muse sends the prompt through a prompt file with the unrestricted worker profile", async () => {
  const dir = await promptDir();
  let promptFile = null;
  vi.mocked(exec).mockImplementationOnce(async (command, args, options) => {
    expect(command).toBe("muse");
    promptFile = lastPromptFile(args);
    expect(promptFile).not.toBeNull();
    expect(promptFile.startsWith(dir)).toBe(true);
    expect(await readFile(promptFile, "utf8")).toBe("do the task");
    expect(options).toMatchObject({ cwd: "/dir", role: "worker", windowsTurnEnd: true });
    expect(options.input).toBeUndefined();
    return { stdout: completedOutput({ text: "answer" }), stderr: "" };
  });
  const state = { kind: "muse", sessionId: null, model: null, effort: null };
  const response = await runMuse(state, "do the task", {
    cwd: "/dir",
    env: envFor(dir),
    role: "worker",
  });

  expect(response).toBe("answer");
  expect(state.sessionId).toBe(SESSION);
  const [, args] = vi.mocked(exec).mock.calls[0];
  expect(args.slice(0, 4)).toEqual(["exec", "--json", "--permission-profile", ":unrestricted"]);
  expect(args).not.toContain("--disable-write");
  expect(args).toContain("--prompt-file");
  expect(args).toContain(promptFile);
  expect(args).not.toContain("--session-id");
  await expect(access(promptFile)).rejects.toMatchObject({ code: "ENOENT" });
});

// Usefulness: verifies a prompt file outside the work tree when the turn temporary directory is
// inside the work tree, written under the runs root, and removed on every exit path.
const INSIDE_OUTCOMES = [
  ["ok", null],
  ["failed", () => execError({ stdout: failedOutput({ reason: "permission denied" }) })],
  ["timeout", () => execError({ message: "muse timed out after 5 seconds.", timedOut: true })],
  ["cancel", () => execError({ message: "muse was canceled.", isCanceled: true })],
];
test.each(INSIDE_OUTCOMES)(
  "muse writes the prompt outside an in-work-tree temp directory and removes it on a %s turn",
  async (label, makeError) => {
    const dir = await promptDir();
    const repo = join(dir, "repo");
    const turnDir = join(repo, "tmp");
    const runsRoot = join(dir, "runs");
    await mkdir(turnDir, { recursive: true });
    await mkdir(runsRoot, { recursive: true });
    vi.stubEnv("AGENT_LOOP_RUNS_ROOT", runsRoot);
    let promptFile = null;
    let promptDirPath = null;
    vi.mocked(exec).mockImplementationOnce(async (_command, args) => {
      promptFile = lastPromptFile(args);
      promptDirPath = dirname(promptFile);
      expect(promptFile, label).not.toBeNull();
      expect(promptFile.startsWith(turnDir), label).toBe(false);
      expect(promptDirPath.startsWith(runsRoot), label).toBe(true);
      expect(await readFile(promptFile, "utf8"), label).toBe("p");
      if (makeError) throw makeError();
      return { stdout: completedOutput({ text: "ok" }), stderr: "" };
    });
    const state = { kind: "muse", sessionId: null, model: null, effort: null };
    const result = await runMuse(state, "p", {
      cwd: repo,
      env: { TMPDIR: turnDir, TEMP: turnDir, TMP: turnDir },
      role: "worker",
    }).catch((err) => err);
    if (makeError) expect(result, label).toBeInstanceOf(Error);
    else expect(result, label).toBe("ok");
    await expect(access(promptFile), label).rejects.toMatchObject({ code: "ENOENT" });
    await expect(access(promptDirPath), label).rejects.toMatchObject({ code: "ENOENT" });
  },
);

// Usefulness: verifies a link spelling of a turn directory inside the work tree resolves to the
// work tree and moves the prompt file outside it.
test("muse resolves a linked temp directory inside the work tree before choosing the prompt location", async () => {
  const dir = await promptDir();
  const repo = join(dir, "repo");
  const turnDir = join(repo, "tmp");
  const link = join(dir, "repo-link");
  const runsRoot = join(dir, "runs");
  await mkdir(turnDir, { recursive: true });
  await mkdir(runsRoot, { recursive: true });
  await symlink(repo, link, process.platform === "win32" ? "junction" : "dir");
  vi.stubEnv("AGENT_LOOP_RUNS_ROOT", runsRoot);
  let promptFile = null;
  vi.mocked(exec).mockImplementationOnce(async (_command, args) => {
    promptFile = lastPromptFile(args);
    return { stdout: completedOutput({ text: "ok" }), stderr: "" };
  });
  const linkedTurn = join(link, "tmp");
  const state = { kind: "muse", sessionId: null, model: null, effort: null };
  await runMuse(state, "p", {
    cwd: link,
    env: { TMPDIR: linkedTurn, TEMP: linkedTurn, TMP: linkedTurn },
    role: "worker",
  });
  expect(promptFile.startsWith(runsRoot)).toBe(true);
  expect(promptFile.startsWith(link)).toBe(false);
  expect(promptFile.startsWith(repo)).toBe(false);
  await expect(access(promptFile)).rejects.toMatchObject({ code: "ENOENT" });
});

// Usefulness: verifies an 8.3 short spelling of the work tree matches its long canonical path.
function shortSpelling(path) {
  if (process.platform !== "win32") return null;
  const out = execFileSync("cmd.exe", ["/d", "/s", "/c", `for %I in ("${path}") do @echo %~sI`], {
    windowsVerbatimArguments: true,
  })
    .toString()
    .trim();
  return out.toLowerCase() === path.toLowerCase() ? null : out;
}

test.skipIf(process.platform !== "win32")(
  "muse resolves an 8.3 short work-tree spelling before choosing the prompt location",
  async () => {
    const dir = await promptDir();
    const repo = join(dir, "longnamedrepository");
    const turnDir = join(repo, "tmp");
    const runsRoot = join(dir, "runs");
    await mkdir(turnDir, { recursive: true });
    await mkdir(runsRoot, { recursive: true });
    const shortRepo = shortSpelling(repo);
    if (shortRepo === null) return;
    vi.stubEnv("AGENT_LOOP_RUNS_ROOT", runsRoot);
    let promptFile = null;
    vi.mocked(exec).mockImplementationOnce(async (_command, args) => {
      promptFile = lastPromptFile(args);
      return { stdout: completedOutput({ text: "ok" }), stderr: "" };
    });
    const state = { kind: "muse", sessionId: null, model: null, effort: null };
    await runMuse(state, "p", {
      cwd: shortRepo,
      env: { TMPDIR: turnDir, TEMP: turnDir, TMP: turnDir },
      role: "worker",
    });
    expect(promptFile.startsWith(runsRoot)).toBe(true);
    expect(promptFile.startsWith(shortRepo)).toBe(false);
    expect(promptFile.startsWith(repo)).toBe(false);
    await expect(access(promptFile)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

async function gitRepo(path) {
  await mkdir(path, { recursive: true });
  await execa("git", ["init", "--quiet"], { cwd: path });
  await execa(
    "git",
    [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "--allow-empty",
      "-m",
      "init",
      "--quiet",
    ],
    { cwd: path },
  );
}

function stubHome(home) {
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
}

// Usefulness: verifies a subdirectory invocation directory checks the Git work tree root, not the
// subdirectory, so sibling temp and runs-root folders inside the repository are rejected.
test("muse rejects sibling in-repository temp and runs-root folders from a subdirectory cwd", async () => {
  const dir = await promptDir();
  const repo = join(dir, "repo");
  await gitRepo(repo);
  const sub = join(repo, "sub");
  const turnDir = join(repo, "tmp");
  const runsRoot = join(repo, "runs");
  const home = join(dir, "home");
  await mkdir(sub, { recursive: true });
  await mkdir(turnDir, { recursive: true });
  await mkdir(runsRoot, { recursive: true });
  await mkdir(home, { recursive: true });
  stubHome(home);
  vi.stubEnv("AGENT_LOOP_RUNS_ROOT", runsRoot);
  let promptFile = null;
  vi.mocked(exec).mockImplementationOnce(async (_command, args) => {
    promptFile = lastPromptFile(args);
    expect(await readFile(promptFile, "utf8")).toBe("p");
    return { stdout: completedOutput({ text: "ok" }), stderr: "" };
  });
  const state = { kind: "muse", sessionId: null, model: null, effort: null };
  await runMuse(state, "p", {
    cwd: sub,
    env: { TMPDIR: turnDir, TEMP: turnDir, TMP: turnDir },
    role: "worker",
  });
  expect(promptFile.startsWith(repo)).toBe(false);
  expect(promptFile.startsWith(home)).toBe(true);
  expect(await readdir(turnDir)).toEqual([]);
  expect(await readdir(runsRoot)).toEqual([]);
  await expect(access(promptFile)).rejects.toMatchObject({ code: "ENOENT" });
});

// Usefulness: verifies an outside runs root is used when a subdirectory cwd has a sibling temp
// directory inside the repository, and the prompt never lands in the repository.
test("muse uses an outside runs root when a subdirectory cwd has an in-repository sibling temp dir", async () => {
  const dir = await promptDir();
  const repo = join(dir, "repo");
  await gitRepo(repo);
  const sub = join(repo, "sub");
  const turnDir = join(repo, "tmp");
  const runsRoot = join(dir, "runs");
  const home = join(dir, "home");
  await mkdir(sub, { recursive: true });
  await mkdir(turnDir, { recursive: true });
  await mkdir(runsRoot, { recursive: true });
  await mkdir(home, { recursive: true });
  stubHome(home);
  vi.stubEnv("AGENT_LOOP_RUNS_ROOT", runsRoot);
  let promptFile = null;
  vi.mocked(exec).mockImplementationOnce(async (_command, args) => {
    promptFile = lastPromptFile(args);
    expect(promptFile.startsWith(runsRoot)).toBe(true);
    return { stdout: completedOutput({ text: "ok" }), stderr: "" };
  });
  const state = { kind: "muse", sessionId: null, model: null, effort: null };
  await runMuse(state, "p", {
    cwd: sub,
    env: { TMPDIR: turnDir, TEMP: turnDir, TMP: turnDir },
    role: "worker",
  });
  expect(promptFile.startsWith(repo)).toBe(false);
  expect(await readdir(turnDir)).toEqual([]);
  await expect(access(promptFile)).rejects.toMatchObject({ code: "ENOENT" });
});

// Usefulness: verifies the turn fails before any Muse call and writes no prompt file when every
// candidate (turn temp, runs root, and home) lies inside the Git work tree.
test("muse fails before Muse starts when every prompt candidate is inside the work tree", async () => {
  const dir = await promptDir();
  const repo = join(dir, "repo");
  await gitRepo(repo);
  const sub = join(repo, "sub");
  const turnDir = join(repo, "tmp");
  const runsRoot = join(repo, "runs");
  const home = join(repo, "home");
  await mkdir(sub, { recursive: true });
  await mkdir(turnDir, { recursive: true });
  await mkdir(runsRoot, { recursive: true });
  await mkdir(home, { recursive: true });
  stubHome(home);
  vi.stubEnv("AGENT_LOOP_RUNS_ROOT", runsRoot);
  const state = { kind: "muse", sessionId: null, model: MODEL, effort: null };
  const error = await runMuse(state, "p", {
    cwd: sub,
    env: { TMPDIR: turnDir, TEMP: turnDir, TMP: turnDir },
    role: "worker",
  }).catch((err) => err);
  expect(error).toBeInstanceOf(Error);
  expect(error.message).toMatch(/outside the work tree/i);
  expect(exec).not.toHaveBeenCalled();
  expect(await readdir(turnDir)).toEqual([]);
  expect(await readdir(runsRoot)).toEqual([]);
  expect(await readdir(home)).toEqual([]);
});

// Usefulness: verifies a subdirectory cwd in a linked Git work tree uses that linked work tree root
// and keeps the prompt out of a sibling temp directory inside the linked work tree.
test("muse uses the linked work tree root when the cwd is a subdirectory of a linked work tree", async () => {
  const dir = await promptDir();
  const main = join(dir, "main");
  await gitRepo(main);
  const linked = join(dir, "linked");
  await execa("git", ["worktree", "add", "--quiet", "-b", "linked-test", linked], { cwd: main });
  const sub = join(linked, "sub");
  const turnDir = join(linked, "tmp");
  const runsRoot = join(dir, "runs");
  const home = join(dir, "home");
  await mkdir(sub, { recursive: true });
  await mkdir(turnDir, { recursive: true });
  await mkdir(runsRoot, { recursive: true });
  await mkdir(home, { recursive: true });
  stubHome(home);
  vi.stubEnv("AGENT_LOOP_RUNS_ROOT", runsRoot);
  let promptFile = null;
  vi.mocked(exec).mockImplementationOnce(async (_command, args) => {
    promptFile = lastPromptFile(args);
    return { stdout: completedOutput({ text: "ok" }), stderr: "" };
  });
  const state = { kind: "muse", sessionId: null, model: null, effort: null };
  await runMuse(state, "p", {
    cwd: join(linked, "sub"),
    env: { TMPDIR: join(linked, "tmp"), TEMP: join(linked, "tmp"), TMP: join(linked, "tmp") },
    role: "worker",
  });
  expect(promptFile.startsWith(runsRoot)).toBe(true);
  expect(promptFile.startsWith(linked)).toBe(false);
  expect(await readdir(turnDir)).toEqual([]);
  await expect(access(promptFile)).rejects.toMatchObject({ code: "ENOENT" });
});

// Usefulness: verifies a case-sensitive Windows parent keeps distinct Repo and repo directories
// distinct in the Muse prompt boundary, so a sibling turn directory outside the work tree is used.
test("muse keeps case-distinct directories separate on a case-sensitive Windows parent", async (ctx) => {
  if (promptCaseSkipReason !== null) {
    ctx.skip(promptCaseSkipReason);
    return;
  }
  const parent = await mkdtemp(join(promptCaseRoot, "prompt-"));
  const work = join(parent, "Repo");
  const sub = join(work, "sub");
  const sibling = join(parent, "repo");
  const turnDir = join(sibling, "tmp");
  const runsRoot = join(parent, "runs");
  const home = join(parent, "home");
  await mkdir(sub, { recursive: true });
  await mkdir(turnDir, { recursive: true });
  await mkdir(runsRoot, { recursive: true });
  await mkdir(home, { recursive: true });
  await execa("git", ["init", "--quiet"], { cwd: work });
  stubHome(home);
  vi.stubEnv("AGENT_LOOP_RUNS_ROOT", runsRoot);
  let promptFile = null;
  vi.mocked(exec).mockImplementationOnce(async (_command, args) => {
    promptFile = lastPromptFile(args);
    return { stdout: completedOutput({ text: "ok" }), stderr: "" };
  });
  const state = { kind: "muse", sessionId: null, model: null, effort: null };
  await runMuse(state, "p", {
    cwd: sub,
    env: { TMPDIR: turnDir, TEMP: turnDir, TMP: turnDir },
    role: "worker",
  });
  expect(promptFile.startsWith(turnDir)).toBe(true);
  expect(promptFile.startsWith(work)).toBe(false);
  expect(promptFile.startsWith(runsRoot)).toBe(false);
  expect(await readdir(turnDir)).toEqual([]);
  await expect(access(promptFile)).rejects.toMatchObject({ code: "ENOENT" });
});

// Usefulness: verifies a read-only Muse turn adds --disable-write, resumes with --session-id, and
// passes the requested model and reasoning effort.
test("muse resumes a read-only turn with --disable-write, model, and effort", async () => {
  const dir = await promptDir();
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: completedOutput({ sessionId: "previous-session", text: "review" }),
    stderr: "",
  });
  const state = {
    kind: "muse",
    sessionId: "previous-session",
    model: MODEL,
    effort: "ultra",
    museListedModels: [MODEL],
  };
  const response = await runMuse(state, "review this", {
    cwd: "/dir",
    env: envFor(dir),
    role: "reviewer",
    readOnly: true,
  });

  expect(response).toBe("review");
  const [, args] = vi.mocked(exec).mock.calls[0];
  expect(args).toContain("--permission-profile");
  expect(args).toContain(":unrestricted");
  expect(args).toContain("--disable-write");
  expect(args).toContain("--model");
  expect(args).toContain(MODEL);
  expect(args).toContain("--reasoning-effort");
  expect(args).toContain("ultra");
  expect(args).toContain("--session-id");
  expect(args).toContain("previous-session");
  expect(args).toContain("--prompt-file");
});

// Usefulness: verifies the adapter reports the usage and the resolved model confirmed by run.usage.
test("muse reports usage and a model confirmed by the usage list", async () => {
  const dir = await promptDir();
  const usage = usagePayload();
  const stdout = [
    event("run.model.configured", {
      kind: "run_model_configured",
      model_id: "different-configured-name",
    }),
    event("run.usage", usage, { kind: "exec.usage", id: SESSION }),
    event("run.terminal.completed", {
      kind: "run_terminal",
      terminal: "completed",
      text: "ok",
      reason: null,
    }),
  ].join("\n");
  vi.mocked(exec).mockResolvedValueOnce({ stdout, stderr: "" });

  const state = { kind: "muse", sessionId: null, model: null, effort: null };
  await runMuse(state, "p", { cwd: "/dir", env: envFor(dir), role: "worker" });

  expect(state.resolvedModel).toBe(MODEL);
  expect(state.usage).toEqual({
    mainLoop: usage,
    models: {
      [MODEL]: {
        input_tokens: 100,
        cached_tokens: 20,
        output_tokens: 10,
        reasoning_tokens: 5,
        calls: 1,
      },
    },
  });
});

// Usefulness: verifies an empty run.usage models list does not confirm the configured model as resolved.
test("muse records an empty usage models list as unresolved, not as the configured model", async () => {
  const dir = await promptDir();
  const stdout = completedOutput({
    text: "ok",
    models: [],
    configured: "no-such-model-1",
  });
  vi.mocked(exec).mockResolvedValueOnce({ stdout, stderr: "" });

  const state = { kind: "muse", sessionId: null, model: null, effort: null };
  await runMuse(state, "p", { cwd: "/dir", env: envFor(dir), role: "worker" });

  expect(state.resolvedModel).toBeNull();
  expect(state.usage).toEqual({ mainLoop: usagePayload([]) });
});

// Usefulness: verifies the prompt file is removed on a failed turn, a timeout, and a cancel, and
// that a failed turn keeps its session id and reports confirmed usage.
test.each([
  [
    "failed",
    () =>
      execError({
        stdout: failedOutput({
          reason: "permission denied",
          models: [{ model: MODEL, input_tokens: 5, output_tokens: 1 }],
        }),
      }),
    /muse exited with code 1: permission denied/,
  ],
  [
    "timeout",
    () => execError({ message: "muse timed out after 5 seconds.", timedOut: true }),
    /muse timed out after 5 seconds\./,
  ],
  [
    "cancel",
    () => execError({ message: "muse was canceled.", isCanceled: true }),
    /muse was canceled\./,
  ],
])("muse removes the prompt file on a %s turn", async (label, makeError, message) => {
  const dir = await promptDir();
  let promptFile = null;
  vi.mocked(exec).mockImplementationOnce(async (_command, args) => {
    promptFile = lastPromptFile(args);
    expect(promptFile).not.toBeNull();
    await access(promptFile);
    throw makeError();
  });
  const state = { kind: "muse", sessionId: null, model: null, effort: null };
  const error = await runMuse(state, "p", {
    cwd: "/dir",
    env: envFor(dir),
    timeout: 5,
    role: "worker",
  }).catch((err) => err);

  expect(error).toBeInstanceOf(Error);
  expect(error.message, label).toMatch(message);
  expect(error.isCanceled === true, label).toBe(label === "cancel");
  await expect(access(promptFile), label).rejects.toMatchObject({ code: "ENOENT" });
  if (label === "failed") {
    expect(state.sessionId).toBe(SESSION);
    expect(state.resolvedModel).toBe(MODEL);
  }
  if (label === "cancel") {
    expect(error.isCanceled).toBe(true);
  }
});

// Usefulness: verifies an ordinary Muse failure bounds and redacts its detail and adds no guessed
// transient, quota, missing-session, or refused-model class.
test("muse bounds and redacts a failed turn detail and adds no guessed class", async () => {
  vi.stubEnv("MUSE_TEST_TOKEN", "supersecretvalue123");
  const dir = await promptDir();
  const reason = `login failed with ${"supersecretvalue123"} ${"x".repeat(700)}`;
  vi.mocked(exec).mockRejectedValueOnce(execError({ stdout: failedOutput({ reason }) }));
  const state = { kind: "muse", sessionId: null, model: null, effort: null };
  const error = await runMuse(state, "p", { cwd: "/dir", env: envFor(dir), role: "worker" }).catch(
    (err) => err,
  );

  expect(error.message).not.toContain("supersecretvalue123");
  expect(error.message).toContain("...");
  expect(error.message.length).toBeLessThan(600);
  expect(error.transient).toBeUndefined();
  expect(error.quotaExhausted).toBeUndefined();
  expect(error.sessionMissing).toBeUndefined();
  expect(error.refusedModel).toBeUndefined();
});
