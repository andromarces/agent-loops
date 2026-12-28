import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test, vi } from "vite-plus/test";

// Answers `git` from memory (`cleanRepoGit`): every case here asserts state and hook behavior, never
// a Git result, so no `git` process runs.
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

import { readStatesForSession, statePaths, writeSessionEntry } from "../../src/lib/runstate.mjs";
import { GUARD_DENY_REASON, decideParentGuard, hookDecision } from "../../src/hook/decision.mjs";
import { ANTIGRAVITY_GUARD } from "../../src/hook/antigravity-guarded-tools.mjs";
import { tryParseJson } from "../../src/lib/json.mjs";
import { createParentGuardPlugin, EDIT_ACTIONS } from "../../src/hook/opencode-plugin.mjs";
import { buildTargets } from "../../src/install/targets.mjs";
import { executeRoleCommand, parseRoleArgs } from "../../src/role/index.mjs";
import { PACKAGE_ROOT } from "../install/install-helpers.mjs";
import { restoreRunsRoot } from "../env-helpers.mjs";
import { removePath } from "../fs-helpers.mjs";
import { createCleanRepoDir, cleanRepoGit } from "../git-helpers.mjs";

const noopAdapter = {
  async run() {
    return "";
  },
};

const INIT_OVERRIDES = [
  "--task",
  "Fix the flaky test.",
  "--parent-session",
  "parent-sess-1",
  "--worker",
  "fake1",
  "--reviewer",
  "fake2",
];

const INIT_AGENTS = { fake1: noopAdapter, fake2: noopAdapter };

// The deny shapes of the Claude/Codex and Copilot hooks, as their entry points print them.
const claudeDeny = (reason) => ({
  hookSpecificOutput: {
    hookEventName: "PreToolUse",
    permissionDecision: "deny",
    permissionDecisionReason: reason,
  },
});
const copilotDeny = (reason) => ({ permissionDecision: "deny", permissionDecisionReason: reason });

const FINISH_SUMMARY = JSON.stringify({
  changed: "x",
  verified: "y",
  deferred: "z",
  notDone: "n",
  open: "o",
});

/**
 * Loads the OpenCode plugin against a fake context and captures the hooks and
 * the command it registers, mirroring the shapes OpenCode passes at runtime.
 */
async function loadPlugin() {
  const hooks = {};
  const commands = [];
  const prompts = [];
  const plugin = createParentGuardPlugin({
    decideParentGuard,
    instructionsPath: "docs/orchestrator-instructions.md",
  });
  await plugin.setup({
    command: {
      transform: async (register) => {
        register({ add: (command) => commands.push(command) });
      },
    },
    session: {
      prompt: async (input) => {
        prompts.push(input);
      },
    },
    permission: {
      hook: async (name, handler) => {
        hooks[name] = handler;
      },
    },
  });
  return { hooks, commands, prompts };
}

/** A case repo whose Git reads are answered from memory, so no `git` process runs. */
async function newRepo() {
  const repo = await createCleanRepoDir();
  gitDouble.answer = cleanRepoGit;
  repos.push(repo);
  return repo;
}

/** Registers a run under "parent-sess-1" against a fresh temp repo. */
async function initRunForParent() {
  const repo = await newRepo();
  await initRunAt(repo);
  return repo;
}

/** Runs the init dispatch for "parent-sess-1" against an existing repo. */
async function initRunAt(repo) {
  const init = await executeRoleCommand(
    parseRoleArgs(["dispatch", "--role", "worker", "--cwd", repo, ...INIT_OVERRIDES]),
    { agents: INIT_AGENTS, stdin: async () => "work" },
  );
  expect(init.exitCode).toBe(0);
}

let runsRoot;
const repos = [];

async function setup() {
  runsRoot = await mkdtemp(join(tmpdir(), "parent-guard-test-runs-"));
  process.env.AGENT_LOOP_RUNS_ROOT = runsRoot;
}

afterEach(async () => {
  gitDouble.answer = null;
  if (runsRoot === undefined) {
    return;
  }
  restoreRunsRoot();
  for (const dir of repos) {
    await removePath(dir);
  }
  repos.length = 0;
  await removePath(runsRoot);
  runsRoot = undefined;
});

// Usefulness: verifies the acceptance matrix — the matching parent session is
// denied in every non-terminal lifecycle (active, dispatched, interrupted),
// while a different session id, a terminal lifecycle, a state without
// parentSession, and a missing entry or missing state file all allow.
test("deny matrix: non-terminal parent denied, every other record allowed", async () => {
  for (const [name, state, sessionId, expected] of [
    ["active parent", { parentSession: "p1", lifecycle: "active" }, "p1", "deny"],
    ["dispatched parent", { parentSession: "p1", lifecycle: "dispatched" }, "p1", "deny"],
    ["interrupted parent", { parentSession: "p1", lifecycle: "interrupted" }, "p1", "deny"],
    ["different session", { parentSession: "p1", lifecycle: "active" }, "p2", "allow"],
    ["terminal lifecycle", { parentSession: "p1", lifecycle: "aborted" }, "p1", "allow"],
    ["missing parentSession", { lifecycle: "active" }, "p1", "allow"],
  ]) {
    const verdict = await decideParentGuard(sessionId, {
      lookup: async () => [state],
    });
    expect(verdict.decision, name).toBe(expected);
  }

  const absent = await decideParentGuard("p1", { lookup: async () => [] });
  expect(absent.decision).toBe("allow");
});

// Usefulness: verifies acceptance (#212) — one parent session with two runs
// stays denied while any run is non-terminal, and is released only when every
// registered run is terminal.
test("deny matrix: one active run among several denies until all are terminal", async () => {
  const run = (lifecycle) => ({ parentSession: "p1", lifecycle });
  const verdict = (states) => decideParentGuard("p1", { lookup: async () => states });

  expect((await verdict([run("active"), run("active")])).decision).toBe("deny");
  expect((await verdict([run("finished"), run("active")])).decision).toBe("deny");
  expect((await verdict([run("active"), run("finished")])).decision).toBe("deny");
  expect((await verdict([run("finished"), run("aborted")])).decision).toBe("allow");
  expect((await verdict([])).decision).toBe("allow");
});

// Usefulness: verifies acceptance (#212) — a corrupt sibling record never hides
// an active run, and a corrupt record alone never denies. The reader drops a
// corrupt state, so it is absent from the checked list.
test("deny matrix: a corrupt record never changes an active run's verdict", async () => {
  const activeRun = { parentSession: "p1", lifecycle: "active" };
  const withCorrupt = await decideParentGuard("p1", {
    lookup: async () => [activeRun, null],
  });
  expect(withCorrupt.decision).toBe("deny");

  const corruptOnly = await decideParentGuard("p1", {
    lookup: async () => [null],
  });
  expect(corruptOnly.decision).toBe("allow");
});

// Usefulness: verifies acceptance — the deny decision names the orchestrator
// mode so the parent learns the rule from the denial reason.
test("deny decision names the orchestrator mode", async () => {
  const verdict = await decideParentGuard("p1", {
    lookup: async () => [{ parentSession: "p1", lifecycle: "active" }],
  });
  expect(verdict.reason).toMatch(/orchestrator/);
});

// Usefulness: verifies acceptance — a #55 init call for a different `--cwd`
// registers the state under the parent session, so the guard denies the parent
// even though the lookup never consults the hook cwd; a second session in the
// same cwd finds no run entry and is allowed. Exercises the real
// `readStatesForSession` on both sides, not a stub.
test("index lookup finds the init state file written for a different --cwd", async () => {
  await setup();
  const repo = await newRepo();

  const init = await executeRoleCommand(
    parseRoleArgs(["dispatch", "--role", "worker", "--cwd", repo, ...INIT_OVERRIDES]),
    { agents: { fake1: noopAdapter, fake2: noopAdapter }, stdin: async () => "work" },
  );
  expect(init.exitCode).toBe(0);

  // The state registered for parent-sess-1 resolves through the entry directory
  // to the repo state file, whose cwd is the dispatch --cwd, unrelated to any
  // hook cwd.
  const states = await readStatesForSession("parent-sess-1");
  expect(states).toHaveLength(1);
  expect(states[0].parentSession).toBe("parent-sess-1");
  expect(states[0].cwd).toBe(repo);

  expect((await decideParentGuard("parent-sess-1")).decision).toBe("deny");
  // A session with no entry takes the fail-open path through the real lookup,
  // which returns an empty list on absence.
  expect((await decideParentGuard("unrelated-session")).decision).toBe("allow");
});

// Usefulness: verifies acceptance (#212) — a parent session can register two
// concurrent runs in two work trees; the guard denies while either run is
// active and releases only after every registered run is terminal.
test("two concurrent runs from one parent session are both registered and guarded", async () => {
  await setup();
  const repoA = await newRepo();
  const repoB = await newRepo();

  const initFor = (repo, task) =>
    executeRoleCommand(
      parseRoleArgs([
        "dispatch",
        "--role",
        "worker",
        "--cwd",
        repo,
        "--task",
        task,
        "--parent-session",
        "parent-sess-1",
        "--worker",
        "fake1",
        "--reviewer",
        "fake2",
      ]),
      { agents: INIT_AGENTS, stdin: async () => "work" },
    );

  const [a, b] = await Promise.all([initFor(repoA, "Task A."), initFor(repoB, "Task B.")]);
  expect(a.exitCode).toBe(0);
  expect(b.exitCode).toBe(0);

  const states = await readStatesForSession("parent-sess-1");
  expect(states.map((state) => state.cwd).sort()).toEqual([repoA, repoB].sort());
  expect((await decideParentGuard("parent-sess-1")).decision).toBe("deny");

  // Finish only run A: run B stays active, so the guard stays engaged.
  const finishA = await executeRoleCommand(parseRoleArgs(["finish", "--cwd", repoA]), {
    agents: INIT_AGENTS,
    stdin: async () => FINISH_SUMMARY,
  });
  expect(finishA.exitCode).toBe(0);
  expect((await decideParentGuard("parent-sess-1")).decision).toBe("deny");

  // Abort run B: every registered run is terminal, so the guard releases.
  const abortB = await executeRoleCommand(
    parseRoleArgs(["abort", "--cwd", repoB, "--reason", "done"]),
    { agents: INIT_AGENTS },
  );
  expect(abortB.exitCode).toBe(0);
  expect((await decideParentGuard("parent-sess-1")).decision).toBe("allow");
});

// Usefulness: verifies acceptance (#212) — the reader still honors a legacy
// single-path index: an entry pointing at an active state denies, and one
// pointing at a terminal state allows. Uses the real reader, not a stub.
test("legacy single-path session index still guards its run", async () => {
  await setup();
  const repo = await newRepo();

  const { stateFile } = statePaths({ cwd: repo });
  const legacyFile = statePaths({ parentSession: "legacy-parent" }).legacyIndexFile;
  await mkdir(dirname(stateFile), { recursive: true });
  await mkdir(dirname(legacyFile), { recursive: true });

  await writeFile(
    stateFile,
    JSON.stringify({ parentSession: "legacy-parent", lifecycle: "active" }),
    "utf8",
  );
  await writeFile(legacyFile, `${stateFile}\n`, "utf8");
  expect((await decideParentGuard("legacy-parent")).decision).toBe("deny");

  await writeFile(
    stateFile,
    JSON.stringify({ parentSession: "legacy-parent", lifecycle: "finished" }),
    "utf8",
  );
  expect((await decideParentGuard("legacy-parent")).decision).toBe("allow");
});

// Usefulness: verifies acceptance (#212) — a corrupt record for one run does
// not hide another active run through the real reader, and corrupt records
// alone allow.
test("a corrupt record never hides another active run", async () => {
  await setup();
  const repoA = await newRepo();
  const repoB = await newRepo();
  await initRunAt(repoA);

  // Run B registers an entry whose state file is corrupt.
  const bPaths = statePaths({ cwd: repoB, parentSession: "parent-sess-1" });
  await mkdir(dirname(bPaths.stateFile), { recursive: true });
  await writeFile(bPaths.stateFile, "{ not json", "utf8");
  await writeSessionEntry(bPaths.sessionEntryFile, bPaths.stateFile);

  expect((await decideParentGuard("parent-sess-1")).decision).toBe("deny");

  // With run A aborted, only the corrupt record remains and the guard allows.
  const abort = await executeRoleCommand(
    parseRoleArgs(["abort", "--cwd", repoA, "--reason", "done"]),
    { agents: INIT_AGENTS },
  );
  expect(abort.exitCode).toBe(0);
  expect((await decideParentGuard("parent-sess-1")).decision).toBe("allow");
});

function runHookScript(inputJson) {
  return new Promise((resolveProcess) => {
    const script = fileURLToPath(new URL("../../src/hook/parent-guard.mjs", import.meta.url));
    const child = spawn(process.execPath, [script], { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.on("close", (code) => {
      resolveProcess({ code, stdout });
    });
    child.stdin.end(inputJson);
  });
}

function runCopilotHookScript(inputJson) {
  return new Promise((resolveProcess) => {
    const script = fileURLToPath(
      new URL("../../src/hook/copilot-parent-guard.mjs", import.meta.url),
    );
    const child = spawn(process.execPath, [script], { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.on("close", (code) => {
      resolveProcess({ code, stdout });
    });
    child.stdin.end(inputJson);
  });
}

// Runs one Node script as a hook would: the payload on stdin, and the exit
// code and stdout captured.
function runNodeScript(script, inputJson) {
  return new Promise((resolveProcess) => {
    const child = spawn(process.execPath, [script], { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.on("close", (code) => {
      resolveProcess({ code, stdout });
    });
    child.stdin.end(inputJson);
  });
}

function runAntigravityHookScript(inputJson) {
  return runNodeScript(
    fileURLToPath(new URL("../../src/hook/antigravity-parent-guard.mjs", import.meta.url)),
    inputJson,
  );
}

// Runs a registered hook `command` string through the platform shell, the way
// both Claude Code and Copilot execute a shell-form command hook. `env` adds to
// the inherited environment.
function runShellHookCommand(command, env, inputJson, baseEnv = process.env) {
  const childEnv = { ...baseEnv, ...env };
  return new Promise((resolveProcess) => {
    const child = spawn(command, { shell: true, env: childEnv, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.on("close", (code) => {
      resolveProcess({ code, stdout });
    });
    child.stdin.end(inputJson);
  });
}
// Usefulness: verifies the Claude and Codex hook contracts end to end: deny prints PreToolUse JSON.
// Every other input stays silent. Unparseable input fails open.
// A silent hook keeps the harness permission flow intact.
test("hook script denies with PreToolUse JSON and stays silent otherwise", async () => {
  await setup();
  const repo = await newRepo();
  await executeRoleCommand(
    parseRoleArgs(["dispatch", "--role", "worker", "--cwd", repo, ...INIT_OVERRIDES]),
    { agents: { fake1: noopAdapter, fake2: noopAdapter }, stdin: async () => "work" },
  );

  // Process: the hook entry point reads its JSON payload from stdin and reports its exit code.
  const denied = await runHookScript(
    JSON.stringify({ session_id: "parent-sess-1", tool_name: "Edit" }),
  );
  expect(denied.code).toBe(0);
  const decision = JSON.parse(denied.stdout);
  expect(decision.hookSpecificOutput).toMatchObject({
    hookEventName: "PreToolUse",
    permissionDecision: "deny",
    permissionDecisionReason: GUARD_DENY_REASON,
  });

  // In process: the deny decision for the other tool, with no second hook process.
  expect(
    await hookDecision({ session_id: "parent-sess-1", tool_name: "apply_patch" }, claudeDeny),
  ).toEqual(claudeDeny(GUARD_DENY_REASON));

  // In process: each fail-open path decides no deny payload, so the hook prints nothing.
  for (const input of [
    { session_id: "other", tool_name: "Write" },
    // A malformed session id throws inside the real lookup, which rejects path separators.
    // The no-output path must not leak the error into the session.
    { session_id: "../../etc/passwd", tool_name: "Edit" },
    { session_id: null, tool_name: "Write" },
  ]) {
    expect(await hookDecision(input, claudeDeny), JSON.stringify(input)).toBeNull();
  }
  expect(await hookDecision(tryParseJson("not json"), claudeDeny)).toBeNull();
});

// Usefulness: covers the exact `command` string the installer renders into the
// user settings target, which the direct-script tests never exercise. A shell
// must run that string and import the guard: deny the registered parent, and
// stay silent for every other session, because the harness fail-closes a
// command hook on a non-zero exit.
test("installed Claude hook command runs the guard through a shell", async () => {
  await setup();
  const repo = await newRepo();
  await executeRoleCommand(
    parseRoleArgs(["dispatch", "--role", "worker", "--cwd", repo, ...INIT_OVERRIDES]),
    { agents: INIT_AGENTS, stdin: async () => "work" },
  );

  const targets = await buildTargets("claude", { home: PACKAGE_ROOT, packageRoot: PACKAGE_ROOT });
  const command = targets.settings[0].entry.hooks[0].command;

  // Process: the registered command string runs in a shell and reports its exit status.
  const denied = await runShellHookCommand(
    command,
    {},
    JSON.stringify({ session_id: "parent-sess-1", tool_name: "Write" }),
  );
  expect(denied.code).toBe(0);
  expect(JSON.parse(denied.stdout).hookSpecificOutput).toMatchObject({
    hookEventName: "PreToolUse",
    permissionDecision: "deny",
    permissionDecisionReason: GUARD_DENY_REASON,
  });

  // In process: the allow input decides no deny payload, so the command prints nothing.
  expect(await hookDecision({ session_id: "other", tool_name: "Write" }, claudeDeny)).toBeNull();
});

// Usefulness: verifies the Muse hook contract — the installed command denies
// write_file and edit_file while the parent run is active even when Muse clears the
// environment to its small allowlist, and allows both after the run ends.
test("Muse hook denies the file tools with a cleared environment only while a run is active", async () => {
  await setup();
  const repo = await initRunForParent();
  const { settings } = await buildTargets("muse", {
    home: PACKAGE_ROOT,
    packageRoot: PACKAGE_ROOT,
    xdgConfigHome: join(runsRoot, "xdg"),
  });
  const entry = settings[0].entry;
  expect(entry.matcher.split("|")).toEqual(["write_file", "edit_file"]);
  const command = entry.hooks[0].command;
  const allowlist = [
    "COMSPEC",
    "HOME",
    "MUSE_SESSION_ID",
    "MUSE_THREAD_ID",
    "NO_PROXY",
    "PATH",
    "PATHEXT",
    "PROMPT",
    "SHELL",
    "SYSTEMROOT",
    "TEMP",
    "TERM",
    "TMP",
    "TMPDIR",
    "TRACEPARENT",
    "WINDIR",
  ];
  const clearedEnv = Object.fromEntries(
    allowlist
      .map((name) => [name, process.env[name]])
      .filter(([, value]) => typeof value === "string"),
  );

  for (const tool_name of ["write_file", "edit_file"]) {
    const denied = await runShellHookCommand(
      command,
      {},
      JSON.stringify({
        hook_event_name: "PreToolUse",
        session_id: "parent-sess-1",
        tool_name,
        tool_input: { path: "README.md", content: "x" },
      }),
      clearedEnv,
    );
    expect(denied.code, tool_name).toBe(0);
    expect(JSON.parse(denied.stdout), tool_name).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: GUARD_DENY_REASON,
      },
    });
  }

  const other = await runShellHookCommand(
    command,
    {},
    JSON.stringify({ session_id: "other-session", tool_name: "write_file" }),
    clearedEnv,
  );
  expect(other.stdout).toBe("");

  const finish = await executeRoleCommand(parseRoleArgs(["finish", "--cwd", repo]), {
    agents: INIT_AGENTS,
    stdin: async () => FINISH_SUMMARY,
  });
  expect(finish.exitCode).toBe(0);
  for (const tool_name of ["write_file", "edit_file"]) {
    const allowed = await runShellHookCommand(
      command,
      {},
      JSON.stringify({ session_id: "parent-sess-1", tool_name }),
      clearedEnv,
    );
    expect(allowed.code, tool_name).toBe(0);
    expect(allowed.stdout, tool_name).toBe("");
  }
});

// Usefulness: verifies the Copilot command-hook contract — the PascalCase
// PreToolUse payload uses session_id and the deny output is the flat
// permissionDecision object that Copilot CLI consumes.
test("Copilot hook denies the matching session with its PreToolUse JSON shape", async () => {
  await setup();
  const repo = await newRepo();
  await executeRoleCommand(
    parseRoleArgs(["dispatch", "--role", "worker", "--cwd", repo, ...INIT_OVERRIDES]),
    { agents: { fake1: noopAdapter, fake2: noopAdapter }, stdin: async () => "work" },
  );

  // Process: one run covers the Copilot hook entry point and its stdin payload channel.
  const denied = await runCopilotHookScript(
    JSON.stringify({
      hook_event_name: "PreToolUse",
      session_id: "parent-sess-1",
      tool_name: "Write",
      tool_input: { path: "README.md" },
    }),
  );
  expect(denied.code).toBe(0);
  expect(JSON.parse(denied.stdout)).toEqual({
    permissionDecision: "deny",
    permissionDecisionReason: expect.stringMatching(/orchestrator/),
  });

  // In process: each allow path decides no deny payload for the Copilot shape.
  expect(
    await hookDecision(
      { hook_event_name: "PreToolUse", session_id: "unrelated-session", tool_name: "Write" },
      copilotDeny,
    ),
  ).toBeNull();
  expect(await hookDecision(tryParseJson("not json"), copilotDeny)).toBeNull();

  const finish = await executeRoleCommand(parseRoleArgs(["finish", "--cwd", repo]), {
    agents: INIT_AGENTS,
    stdin: async () => FINISH_SUMMARY,
  });
  expect(finish.exitCode).toBe(0);
  expect(
    await hookDecision(
      { hook_event_name: "PreToolUse", session_id: "parent-sess-1", tool_name: "Edit" },
      copilotDeny,
    ),
  ).toBeNull();

  await initRunAt(repo);
  const abort = await executeRoleCommand(
    parseRoleArgs(["abort", "--cwd", repo, "--reason", "test"]),
    { agents: INIT_AGENTS },
  );
  expect(abort.exitCode).toBe(0);
  expect(
    await hookDecision(
      { hook_event_name: "PreToolUse", session_id: "parent-sess-1", tool_name: "Edit" },
      copilotDeny,
    ),
  ).toBeNull();
});

// Renders the Antigravity targets through the installer, so the behavioral
// tests below drive the adapter with the exact tools, command, and shim the
// installer will register.
async function renderAntigravityTargets() {
  return buildTargets("antigravity", { home: PACKAGE_ROOT, packageRoot: PACKAGE_ROOT });
}

async function readAntigravityGuardGroup() {
  return (await renderAntigravityTargets()).settings[0].entry;
}

// Usefulness: verifies the Antigravity hook contract — every tool the template
// registers is denied for the registered parent with the flat `{decision,reason}`
// object, a non-guarded tool and every other session stay silent, and malformed
// input or a missing conversation id fails open, because Antigravity blocks a
// tool call when a hook prints `{}`, prints an empty decision, or exits non-zero.
test("Antigravity hook denies guarded tools from the parent and stays silent otherwise", async () => {
  await setup();
  const repo = await initRunForParent();

  const group = await readAntigravityGuardGroup();
  const guarded = group.PreToolUse[0].matcher.split("|");
  expect(guarded.length).toBeGreaterThan(0);

  // Process: one run covers the deny payload and the Antigravity entry point exit status.
  const denied = await runAntigravityHookScript(
    JSON.stringify({ conversationId: "parent-sess-1", toolCall: { name: guarded[0] } }),
  );
  expect(denied.code).toBe(0);
  expect(JSON.parse(denied.stdout)).toEqual({
    decision: "deny",
    reason: GUARD_DENY_REASON,
  });

  // In process: the deny decision for the other registered tools.
  const guard = (input) =>
    hookDecision(input, ANTIGRAVITY_GUARD.deny, {
      readSessionId: ANTIGRAVITY_GUARD.readSessionId,
      isGuarded: ANTIGRAVITY_GUARD.isGuarded,
    });
  for (const tool of guarded.slice(1)) {
    expect(
      await guard({ conversationId: "parent-sess-1", toolCall: { name: tool } }),
      tool,
    ).toEqual({ decision: "deny", reason: GUARD_DENY_REASON });
  }

  // In process: each allow path decides no deny payload.
  // `manage_subagents` stays allowed so the parent can still list and terminate
  // a child; an unregistered tool is never the adapter's concern.
  for (const tool of ["manage_subagents", "run_command"]) {
    expect(
      await guard({ conversationId: "parent-sess-1", toolCall: { name: tool } }),
      tool,
    ).toBeNull();
  }

  expect(
    await guard({ conversationId: "unrelated-session", toolCall: { name: "write_to_file" } }),
  ).toBeNull();
  expect(await guard(tryParseJson("not json"))).toBeNull();
  expect(await guard({ toolCall: { name: "write_to_file" } })).toBeNull();
  expect(await guard({ conversationId: null, toolCall: { name: "write_to_file" } })).toBeNull();

  const finish = await executeRoleCommand(parseRoleArgs(["finish", "--cwd", repo]), {
    agents: INIT_AGENTS,
    stdin: async () => FINISH_SUMMARY,
  });
  expect(finish.exitCode).toBe(0);
  expect(
    await guard({ conversationId: "parent-sess-1", toolCall: { name: "write_to_file" } }),
  ).toBeNull();
});

// Requirement: deny agy's `write_file` and `edit_file` only during a run; the `denies guarded tools` test reads names from the matcher and misses a removal.
test("Antigravity hook denies the agy file tools only while a run is active", async () => {
  await setup();
  const repo = await newRepo();
  const tools = ["write_file", "edit_file"];
  const guard = (name) =>
    hookDecision(
      { conversationId: "parent-sess-1", toolCall: { name } },
      ANTIGRAVITY_GUARD.deny,
      ANTIGRAVITY_GUARD,
    );

  for (const tool of tools) {
    expect(await guard(tool), tool).toBeNull();
  }

  await initRunAt(repo);
  for (const tool of tools) {
    expect(await guard(tool), tool).toEqual({ decision: "deny", reason: GUARD_DENY_REASON });
  }

  const finish = await executeRoleCommand(parseRoleArgs(["finish", "--cwd", repo]), {
    agents: INIT_AGENTS,
    stdin: async () => FINISH_SUMMARY,
  });
  expect(finish.exitCode).toBe(0);
  for (const tool of tools) {
    expect(await guard(tool), tool).toBeNull();
  }
});

// Usefulness: verifies the installer registers a runnable guard command without a
// quoted or spaced hook path, so manual placement at the user-scope target reaches
// the adapter. The skill text and the rendered placeholders are covered by the
// install template tests.
test("Antigravity hook entry runs the shim without a quoted path", async () => {
  const group = await readAntigravityGuardGroup();
  const handler = group.PreToolUse[0].hooks[0];
  expect(handler.type).toBe("command");
  expect(handler.command).toBe("node ./agent-loop-antigravity-parent-guard.mjs");
  expect(handler.command).not.toContain('"');
});

// Usefulness: verifies the shipped shim loads the guard through the rendered
// file URL and stays silent with exit 0 when that URL is stale, because
// Antigravity blocks a tool call on a non-zero exit and the guard must fail
// open for every session.
// Process: each run loads the shim in a fresh process, which is the import behavior under test.
test("Antigravity shim loads the guard and fails open on a stale URL", async () => {
  await setup();
  await initRunForParent();
  const { files } = await renderAntigravityTargets();
  const rendered = files.find((file) =>
    file.path.endsWith("agent-loop-antigravity-parent-guard.mjs"),
  );
  const dir = await mkdtemp(join(runsRoot, "shim-"));
  const guardUrl = new URL("../../src/hook/antigravity-parent-guard.mjs", import.meta.url).href;
  expect(rendered.content).toContain(guardUrl);
  const payload = JSON.stringify({
    conversationId: "parent-sess-1",
    toolCall: { name: "write_to_file" },
  });

  const live = join(dir, "live.mjs");
  await writeFile(live, rendered.content);
  const denied = await runNodeScript(live, payload);
  expect(denied.code).toBe(0);
  expect(JSON.parse(denied.stdout)).toEqual({
    decision: "deny",
    reason: GUARD_DENY_REASON,
  });

  const stale = join(dir, "stale.mjs");
  await writeFile(
    stale,
    rendered.content.replace(guardUrl, "file:///nonexistent/agent-loop-guard.mjs"),
  );
  const staleRun = await runNodeScript(stale, payload);
  expect(staleRun.code).toBe(0);
  expect(staleRun.stdout).toBe("");
});

// Usefulness: verifies the OpenCode guard's acceptance over the full action set
// it denies — every edit action from the registered parent is denied while the
// run is non-terminal, the same actions from a different session are never
// blocked, and `shell` stays allowed.
test("opencode guard denies the registered parent's edit action set and allows every other call", async () => {
  await setup();
  await initRunForParent();
  const { hooks } = await loadPlugin();

  for (const action of EDIT_ACTIONS) {
    const denied = { action, sessionID: "parent-sess-1", effect: "allow", resources: [] };
    await hooks.evaluate(denied);
    expect(denied.effect, action).toBe("deny");
    expect(denied.message).toMatch(/orchestrator/);

    const other = { action, sessionID: "unrelated-session", effect: "allow", resources: [] };
    await hooks.evaluate(other);
    expect(other.effect, action).toBe("allow");
  }

  const shell = { action: "shell", sessionID: "parent-sess-1", effect: "allow", resources: [] };
  await hooks.evaluate(shell);
  expect(shell.effect).toBe("allow");
});

// Usefulness: verifies the release half of the acceptance — the same parent
// session edits without a block once the run is finished or aborted, because
// both lifecycles are terminal.
test("opencode guard releases the parent after finish and after abort", async () => {
  await setup();
  const repo = await initRunForParent();
  const { hooks } = await loadPlugin();

  const finish = await executeRoleCommand(parseRoleArgs(["finish", "--cwd", repo]), {
    agents: INIT_AGENTS,
    stdin: async () => FINISH_SUMMARY,
  });
  expect(finish.exitCode).toBe(0);
  const afterFinish = {
    action: "edit",
    sessionID: "parent-sess-1",
    effect: "allow",
    resources: [],
  };
  await hooks.evaluate(afterFinish);
  expect(afterFinish.effect).toBe("allow");

  // A second run registers the same session again; abort is the other terminal
  // lifecycle and must release the guard as well.
  await initRunAt(repo);
  const abort = await executeRoleCommand(
    parseRoleArgs(["abort", "--cwd", repo, "--reason", "test"]),
    { agents: INIT_AGENTS },
  );
  expect(abort.exitCode).toBe(0);
  const afterAbort = { action: "edit", sessionID: "parent-sess-1", effect: "allow", resources: [] };
  await hooks.evaluate(afterAbort);
  expect(afterAbort.effect).toBe("allow");
});

// Usefulness: verifies the fail-open half of the acceptance — a session with no
// record and a corrupt record both leave the normal permission flow intact.
test("opencode guard fails open on an absent or corrupt record", async () => {
  await setup();
  const { hooks } = await loadPlugin();

  const absent = { action: "edit", sessionID: "never-registered", effect: "allow", resources: [] };
  await hooks.evaluate(absent);
  expect(absent.effect).toBe("allow");

  const repo = await initRunForParent();
  await writeFile(statePaths({ cwd: repo }).stateFile, "{ not json", "utf8");
  const corrupt = { action: "edit", sessionID: "parent-sess-1", effect: "allow", resources: [] };
  await hooks.evaluate(corrupt);
  expect(corrupt.effect).toBe("allow");
});

// Usefulness: pins the guard's registration to the documented `evaluate` hook
// name. `permission.hook()` accepts any name silently, so a typo in the name
// would remove the guard while every behavioral test still passed.
test("opencode guard registers the documented evaluate permission hook", async () => {
  const { hooks } = await loadPlugin();
  expect(Object.keys(hooks)).toEqual(["evaluate"]);
});

// Usefulness: verifies the OpenCode session-id channel — the plugin command
// reads CommandInvocation.sessionID and carries it into the orchestrator prompt
// so the init dispatch call can register the run under that session.
test("opencode plugin command injects the parent session id into the prompt", async () => {
  const { commands, prompts } = await loadPlugin();
  const command = commands.find((candidate) => candidate.name === "agent-loop");
  expect(command).toBeTruthy();

  await command.execute({
    sessionID: "ses_opencode_parent",
    prompt: { text: "Implement the change." },
    delivery: "steer",
  });

  expect(prompts).toHaveLength(1);
  expect(prompts[0].sessionID).toBe("ses_opencode_parent");
  expect(prompts[0].text).toContain("docs/orchestrator-instructions.md");
  expect(prompts[0].text).toContain("ses_opencode_parent");
  expect(prompts[0].text).toContain("--parent-session");
  expect(prompts[0].text).toContain("Implement the change.");
});

/** Runs the plugin command with one task text and returns the prompt text it sends. */
async function opencodePromptText(text) {
  const { commands, prompts } = await loadPlugin();
  const command = commands.find((candidate) => candidate.name === "agent-loop");
  await command.execute({ sessionID: "ses_opencode_parent", prompt: { text }, delivery: "steer" });
  return prompts[0].text;
}

// Usefulness: pins the exact OpenCode prompt text, joined by blank lines, with a task that
// carries CR/LF kept as given (only the Copilot launcher strips line breaks).
test("opencode plugin prompt is the instruction sentences joined by blank lines", async () => {
  expect(await opencodePromptText("Line one.\r\nLine two.")).toBe(
    "Read `docs/orchestrator-instructions.md` and follow it for this request.\n\n" +
      "The task and role settings are:\n\n" +
      "Line one.\r\nLine two.\n\n" +
      "This OpenCode session id is `ses_opencode_parent`. Pass it as `--parent-session` on the `role` init dispatch call. A batch request runs one `batch start` command, which takes no `--parent-session`; pass no session id there.",
  );
});

// Usefulness: verifies quotes and backticks in the task reach the prompt untouched.
test("opencode plugin prompt keeps quotes in the task unchanged", async () => {
  const task = `Say "hi" and 'bye' with \`ticks\`.`;
  expect(await opencodePromptText(task)).toBe(
    "Read `docs/orchestrator-instructions.md` and follow it for this request.\n\n" +
      `The task and role settings are:\n\n${task}\n\n` +
      "This OpenCode session id is `ses_opencode_parent`. Pass it as `--parent-session` on the `role` init dispatch call. A batch request runs one `batch start` command, which takes no `--parent-session`; pass no session id there.",
  );
});

// Usefulness: pins the empty-task behavior, which keeps an empty paragraph between the
// sentences instead of rejecting the command, unlike the Copilot launcher.
test("opencode plugin prompt keeps an empty task as an empty paragraph", async () => {
  expect(await opencodePromptText("")).toBe(
    "Read `docs/orchestrator-instructions.md` and follow it for this request.\n\n" +
      "The task and role settings are:\n\n\n\n" +
      "This OpenCode session id is `ses_opencode_parent`. Pass it as `--parent-session` on the `role` init dispatch call. A batch request runs one `batch start` command, which takes no `--parent-session`; pass no session id there.",
  );
});
