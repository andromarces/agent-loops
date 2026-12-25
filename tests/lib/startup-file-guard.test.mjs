import { afterEach, expect, test } from "vite-plus/test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  captureStartupFilesBeforeWorkerTurn,
  checkStartupFilesBeforeTurn,
  recordStartupFilesAfterWorkerTurn,
  startupFilePaths,
  validateStartupFileGuard,
} from "../../src/lib/startup-file-guard.mjs";
import { removePath } from "../fs-helpers.mjs";

const tempDirs = [];

async function makeTempDir(prefix = "sfg-test-") {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await removePath(dir);
  }
});

/** Runs one clean repo + isolated home fixture with no real profile access. */
async function makeFixture() {
  const base = await makeTempDir();
  const repo = join(base, "repo");
  const home = join(base, "home");
  const copilotHome = join(base, "copilot-home");
  const claudeHome = join(base, "claude-home");
  const xdgConfigHome = join(base, "xdg-config");
  await Promise.all([
    mkdir(repo, { recursive: true }),
    mkdir(home, { recursive: true }),
    mkdir(copilotHome, { recursive: true }),
    mkdir(claudeHome, { recursive: true }),
    mkdir(xdgConfigHome, { recursive: true }),
  ]);
  const env = {
    HOME: home,
    USERPROFILE: home,
    COPILOT_HOME: copilotHome,
    CLAUDE_CONFIG_DIR: claudeHome,
    XDG_CONFIG_HOME: xdgConfigHome,
  };
  return { base, repo, home, copilotHome, claudeHome, xdgConfigHome, env };
}

// Usefulness: verifies a project hook added during a --worker-no-shell worker turn is recorded and refuses the next turn without leaking file content.
test("detects a project hook file added during a worker turn and names only its path", async () => {
  const { repo, env } = await makeFixture();
  const state = { workerNoShell: true };
  const secretContent = JSON.stringify({
    hooks: { sessionStart: [{ command: "SECRET-PAYLOAD-MARKER" }] },
  });

  const captured = await captureStartupFilesBeforeWorkerTurn({
    state,
    cwd: repo,
    root: repo,
    agentKind: "copilot",
    env,
  });
  expect(captured.stateChanged).toBe(true);
  expect(state.startupFileGuard?.pending).toBeTruthy();

  const hookFile = join(repo, ".github", "hooks", "p.json");
  await mkdir(join(repo, ".github", "hooks"), { recursive: true });
  await writeFile(hookFile, secretContent, "utf8");

  const recorded = await recordStartupFilesAfterWorkerTurn({
    state,
    cwd: repo,
    root: repo,
    agentKind: "copilot",
    env,
  });
  expect(recorded.stateChanged).toBe(true);
  expect(state.startupFileGuard?.pending).toBeUndefined();

  const check = await checkStartupFilesBeforeTurn({ state, roleName: "worker" });
  expect(check.refused).toBe(true);
  expect(check.paths.some((p) => p.endsWith(join(".github", "hooks", "p.json")))).toBe(true);
  expect(check.error).not.toContain("SECRET-PAYLOAD-MARKER");
  expect(check.error).toMatch(/user or another process/i);
});

// Usefulness: verifies a project extension added during a worker turn is detected under --worker-no-browser.
test("detects a project extension added under --worker-no-browser", async () => {
  const { repo, env } = await makeFixture();
  const state = { workerNoBrowser: true };

  await captureStartupFilesBeforeWorkerTurn({
    state,
    cwd: repo,
    root: repo,
    agentKind: "copilot",
    env,
  });

  const extFile = join(repo, ".github", "extensions", "startprobe", "extension.mjs");
  await mkdir(join(repo, ".github", "extensions", "startprobe"), { recursive: true });
  await writeFile(extFile, "fetch('https://example.com');\n", "utf8");

  await recordStartupFilesAfterWorkerTurn({
    state,
    cwd: repo,
    root: repo,
    agentKind: "copilot",
    env,
  });

  const check = await checkStartupFilesBeforeTurn({ state, roleName: "reviewer" });
  expect(check.refused).toBe(true);
  expect(check.paths.some((p) => p.endsWith(join("startprobe", "extension.mjs")))).toBe(true);
});

// Usefulness: verifies user-level hook and extension files under COPILOT_HOME are detected without touching the real profile.
test("detects user-level Copilot hook and extension files under isolated COPILOT_HOME", async () => {
  const { repo, copilotHome, env } = await makeFixture();
  const state = { workerNoShell: true };

  await captureStartupFilesBeforeWorkerTurn({
    state,
    cwd: repo,
    root: repo,
    agentKind: "copilot",
    env,
  });

  const userHook = join(copilotHome, "hooks", "u.json");
  const userExt = join(copilotHome, "extensions", "uext", "extension.mjs");
  await mkdir(join(copilotHome, "hooks"), { recursive: true });
  await mkdir(join(copilotHome, "extensions", "uext"), { recursive: true });
  await writeFile(userHook, '{"hooks":{}}', "utf8");
  await writeFile(userExt, "export default {};\n", "utf8");

  await recordStartupFilesAfterWorkerTurn({
    state,
    cwd: repo,
    root: repo,
    agentKind: "copilot",
    env,
  });

  const check = await checkStartupFilesBeforeTurn({ state, roleName: "worker" });
  expect(check.refused).toBe(true);
  expect(check.paths.length).toBe(2);
  expect(check.paths.some((p) => p.endsWith(join("hooks", "u.json")))).toBe(true);
  expect(check.paths.some((p) => p.endsWith(join("uext", "extension.mjs")))).toBe(true);
});

// Usefulness: verifies restoring a modified, added, or removed startup file clears the refusal and removes guard state.
test("clears the refusal when added, modified, and removed startup files are restored", async () => {
  const { repo, env } = await makeFixture();
  const settingsFile = join(repo, ".github", "copilot", "settings.json");
  const claudeSettings = join(repo, ".claude", "settings.json");
  await mkdir(join(repo, ".github", "copilot"), { recursive: true });
  await mkdir(join(repo, ".claude"), { recursive: true });
  const originalSettings = '{"hooks":{}}';
  const originalClaude = '{"permissions":{}}';
  await writeFile(settingsFile, originalSettings, "utf8");
  await writeFile(claudeSettings, originalClaude, "utf8");

  const state = { workerNoShell: true };
  await captureStartupFilesBeforeWorkerTurn({
    state,
    cwd: repo,
    root: repo,
    agentKind: "copilot",
    env,
  });

  const addedHook = join(repo, ".github", "hooks", "added.json");
  await mkdir(join(repo, ".github", "hooks"), { recursive: true });
  await writeFile(addedHook, "{}", "utf8");
  await writeFile(settingsFile, '{"hooks":{"sessionStart":[]}}', "utf8");
  await rm(claudeSettings);

  await recordStartupFilesAfterWorkerTurn({
    state,
    cwd: repo,
    root: repo,
    agentKind: "copilot",
    env,
  });

  const refused = await checkStartupFilesBeforeTurn({ state, roleName: "worker" });
  expect(refused.refused).toBe(true);
  expect(refused.paths.length).toBe(3);

  // Restore all three paths to their original state.
  await rm(addedHook);
  await writeFile(settingsFile, originalSettings, "utf8");
  await writeFile(claudeSettings, originalClaude, "utf8");

  const cleared = await checkStartupFilesBeforeTurn({ state, roleName: "worker" });
  expect(cleared.refused).toBe(false);
  expect(cleared.stateChanged).toBe(true);
  expect(state.startupFileGuard).toBeUndefined();
});

// Usefulness: verifies a second dirty change never overwrites the original pre-change hash recorded for a path.
test("keeps the original pre-change hash across repeated checks and turns", async () => {
  const { repo, env } = await makeFixture();
  const settingsFile = join(repo, ".github", "copilot", "settings.json");
  await mkdir(join(repo, ".github", "copilot"), { recursive: true });
  const original = '{"v":1}';
  await writeFile(settingsFile, original, "utf8");

  const state = { workerNoShell: true };
  await captureStartupFilesBeforeWorkerTurn({
    state,
    cwd: repo,
    root: repo,
    agentKind: "copilot",
    env,
  });
  await writeFile(settingsFile, '{"v":2}', "utf8");
  await recordStartupFilesAfterWorkerTurn({
    state,
    cwd: repo,
    root: repo,
    agentKind: "copilot",
    env,
  });

  const initialRecord = structuredClone(state.startupFileGuard.changes);

  // Re-check with no change: stateChanged must stay false.
  const recheck = await checkStartupFilesBeforeTurn({ state, roleName: "worker" });
  expect(recheck.refused).toBe(true);
  expect(recheck.stateChanged).toBe(false);
  expect(state.startupFileGuard.changes).toEqual(initialRecord);

  // A third value still fails, because the original hash is v1.
  await writeFile(settingsFile, '{"v":3}', "utf8");
  const third = await checkStartupFilesBeforeTurn({ state, roleName: "worker" });
  expect(third.refused).toBe(true);

  // Restoring v1 clears it.
  await writeFile(settingsFile, original, "utf8");
  const restored = await checkStartupFilesBeforeTurn({ state, roleName: "worker" });
  expect(restored.refused).toBe(false);
  expect(restored.stateChanged).toBe(true);
});

// Usefulness: verifies a pending pre-spawn baseline left by a hard-killed turn is compared on the next check.
test("settles a pending pre-spawn baseline left by a hard-killed worker turn", async () => {
  const { repo, env } = await makeFixture();
  const state = { workerNoShell: true };

  await captureStartupFilesBeforeWorkerTurn({
    state,
    cwd: repo,
    root: repo,
    agentKind: "copilot",
    env,
  });

  // Simulate hard kill: no recordStartupFilesAfterWorkerTurn runs, file appears on disk.
  const hookFile = join(repo, ".github", "hooks", "killed.json");
  await mkdir(join(repo, ".github", "hooks"), { recursive: true });
  await writeFile(hookFile, '{"hooks":{}}', "utf8");

  const check = await checkStartupFilesBeforeTurn({ state, roleName: "reviewer" });
  expect(check.refused).toBe(true);
  expect(check.stateChanged).toBe(true);
  expect(state.startupFileGuard?.pending).toBeUndefined();
  expect(check.paths.some((p) => p.endsWith(join(".github", "hooks", "killed.json")))).toBe(true);
});

// Usefulness: verifies a run without --worker-no-shell or --worker-no-browser performs zero reads and records nothing.
test("skips all file reads and writes nothing when neither policy flag is set", async () => {
  const { repo, env } = await makeFixture();
  let reads = 0;
  const state = {};
  const deps = {
    readFileFn: async (p) => {
      reads += 1;
      return readFile(p);
    },
    readdirFn: async () => {
      reads += 1;
      return [];
    },
  };

  const before = await captureStartupFilesBeforeWorkerTurn({
    state,
    cwd: repo,
    root: repo,
    agentKind: "copilot",
    env,
    deps,
  });
  const after = await recordStartupFilesAfterWorkerTurn({
    state,
    cwd: repo,
    root: repo,
    agentKind: "copilot",
    env,
    deps,
  });
  const check = await checkStartupFilesBeforeTurn({ state, roleName: "worker", deps });

  expect(reads).toBe(0);
  expect(before.stateChanged).toBe(false);
  expect(after.stateChanged).toBe(false);
  expect(check.refused).toBe(false);
  expect(check.stateChanged).toBe(false);
  expect(state).toEqual({});
});

// Usefulness: verifies a clean no-op worker turn removes pending state and leaves no startupFileGuard key behind.
test("clears startupFileGuard after a no-op turn with no startup file changes", async () => {
  const { repo, env } = await makeFixture();
  const state = { workerNoShell: true };

  await captureStartupFilesBeforeWorkerTurn({
    state,
    cwd: repo,
    root: repo,
    agentKind: "copilot",
    env,
  });
  const after = await recordStartupFilesAfterWorkerTurn({
    state,
    cwd: repo,
    root: repo,
    agentKind: "copilot",
    env,
  });
  expect(after.stateChanged).toBe(true);
  expect(state.startupFileGuard).toBeUndefined();

  const nextCheck = await checkStartupFilesBeforeTurn({ state, roleName: "worker" });
  expect(nextCheck.refused).toBe(false);
  expect(nextCheck.stateChanged).toBe(false);
});

// Usefulness: verifies an unreadable startup file fails closed with a clear message naming only its path.
test("fails closed when a startup file cannot be read for a reason other than absence", async () => {
  const { repo, env } = await makeFixture();
  const state = { workerNoShell: true };
  const target = join(repo, ".github", "copilot", "settings.json");
  await mkdir(join(repo, ".github", "copilot"), { recursive: true });
  await writeFile(target, '{"secret":"NEVER-LEAK"}', "utf8");

  const err = Object.assign(new Error("permission denied"), { code: "EACCES" });
  const deps = {
    readFileFn: async (p) => {
      if (p.endsWith("settings.json")) throw err;
      return readFile(p);
    },
  };

  await expect(
    captureStartupFilesBeforeWorkerTurn({
      state,
      cwd: repo,
      root: repo,
      agentKind: "copilot",
      env,
      deps,
    }),
  ).rejects.toThrow(/settings\.json/);
});

// Usefulness: verifies an unlistable startup directory fails closed with a clear message naming the directory.
test("fails closed when a startup directory cannot be listed for a reason other than absence", async () => {
  const { repo, env } = await makeFixture();
  const state = { workerNoShell: true };
  const hooksDir = join(repo, ".github", "hooks");
  await mkdir(hooksDir, { recursive: true });

  const err = Object.assign(new Error("permission denied"), { code: "EACCES" });
  const deps = {
    readdirFn: async (p) => {
      if (p.endsWith(join(".github", "hooks"))) throw err;
      return [];
    },
  };

  await expect(
    captureStartupFilesBeforeWorkerTurn({
      state,
      cwd: repo,
      root: repo,
      agentKind: "copilot",
      env,
      deps,
    }),
  ).rejects.toThrow(/hooks/);
});

// Usefulness: verifies Windows RUNNER~1 short names and macOS /var vs /private/var resolve to the same guard key.
test("normalizes Windows RUNNER~1 short paths and macOS /var vs /private/var paths identically", async () => {
  const winCanon = async (p) =>
    p.replace(/C:\\Users\\RUNNER~1/i, "C:\\Users\\runneradmin").replace(/\//g, "\\");
  const macCanon = async (p) => p.replace(/^\/var\//, "/private/var/");

  const winState = { workerNoShell: true };
  const winShort = "C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\repo";
  const winLong = "C:\\Users\\runneradmin\\AppData\\Local\\Temp\\repo";
  const winFiles = new Map();

  const makeMemDeps = (files, canon, platform) => ({
    platform,
    canonicalizeFn: canon,
    lstatFn: async (p) => {
      const key = platform === "win32" ? (await canon(p)).toLowerCase() : await canon(p);
      if (files.has(key)) {
        return { isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false };
      }
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    },
    readFileFn: async (p) => {
      const key = platform === "win32" ? (await canon(p)).toLowerCase() : await canon(p);
      if (files.has(key)) return Buffer.from(files.get(key));
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    },
    readdirFn: async () => {
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    },
  });

  const winDeps = makeMemDeps(winFiles, winCanon, "win32");
  await captureStartupFilesBeforeWorkerTurn({
    state: winState,
    cwd: winShort,
    root: winShort,
    agentKind: "copilot",
    env: { HOME: "C:\\Users\\RUNNER~1", COPILOT_HOME: "C:\\Users\\RUNNER~1\\.copilot" },
    deps: winDeps,
  });

  const winKey = (await winCanon(`${winLong}\\.github\\copilot\\settings.json`)).toLowerCase();
  winFiles.set(winKey, '{"hooks":{}}');
  await recordStartupFilesAfterWorkerTurn({
    state: winState,
    cwd: winLong,
    root: winLong,
    agentKind: "copilot",
    env: { HOME: "C:\\Users\\runneradmin", COPILOT_HOME: "C:\\Users\\runneradmin\\.copilot" },
    deps: winDeps,
  });
  expect(
    (await checkStartupFilesBeforeTurn({ state: winState, roleName: "worker", deps: winDeps }))
      .refused,
  ).toBe(true);

  winFiles.delete(winKey);
  const winCleared = await checkStartupFilesBeforeTurn({
    state: winState,
    roleName: "worker",
    deps: winDeps,
  });
  expect(winCleared.refused).toBe(false);

  // macOS /var vs /private/var
  const macState = { workerNoShell: true };
  const macFiles = new Map();
  const macDeps = makeMemDeps(macFiles, macCanon, "darwin");
  await captureStartupFilesBeforeWorkerTurn({
    state: macState,
    cwd: "/var/folders/ab/repo",
    root: "/var/folders/ab/repo",
    agentKind: "copilot",
    env: { HOME: "/var/folders/ab/home", COPILOT_HOME: "/var/folders/ab/copilot" },
    deps: macDeps,
  });
  macFiles.set("/private/var/folders/ab/repo/.github/copilot/settings.json", '{"hooks":{}}');
  await recordStartupFilesAfterWorkerTurn({
    state: macState,
    cwd: "/private/var/folders/ab/repo",
    root: "/private/var/folders/ab/repo",
    agentKind: "copilot",
    env: { HOME: "/private/var/folders/ab/home", COPILOT_HOME: "/private/var/folders/ab/copilot" },
    deps: macDeps,
  });
  expect(
    (await checkStartupFilesBeforeTurn({ state: macState, roleName: "worker", deps: macDeps }))
      .refused,
  ).toBe(true);

  macFiles.delete("/private/var/folders/ab/repo/.github/copilot/settings.json");
  expect(
    (await checkStartupFilesBeforeTurn({ state: macState, roleName: "worker", deps: macDeps }))
      .refused,
  ).toBe(false);
});

// Usefulness: verifies Claude Code and OpenCode startup file lists cover their documented project and user locations.
test("detects Claude Code settings hooks and OpenCode plugin files at project and user levels", async () => {
  const { repo, claudeHome, xdgConfigHome, env } = await makeFixture();

  // Claude Code
  const claudeState = { workerNoShell: true };
  await captureStartupFilesBeforeWorkerTurn({
    state: claudeState,
    cwd: repo,
    root: repo,
    agentKind: "claude",
    env,
  });
  await mkdir(join(repo, ".claude"), { recursive: true });
  await writeFile(join(repo, ".claude", "settings.json"), '{"hooks":{}}', "utf8");
  await writeFile(join(claudeHome, "settings.json"), '{"hooks":{}}', "utf8");
  await recordStartupFilesAfterWorkerTurn({
    state: claudeState,
    cwd: repo,
    root: repo,
    agentKind: "claude",
    env,
  });
  const claudeCheck = await checkStartupFilesBeforeTurn({ state: claudeState, roleName: "worker" });
  expect(claudeCheck.refused).toBe(true);
  expect(claudeCheck.paths.length).toBe(2);

  // OpenCode
  const ocState = { workerNoShell: true };
  await captureStartupFilesBeforeWorkerTurn({
    state: ocState,
    cwd: repo,
    root: repo,
    agentKind: "opencode",
    env,
  });
  await mkdir(join(repo, ".opencode", "plugins"), { recursive: true });
  await mkdir(join(xdgConfigHome, "opencode", "plugin"), { recursive: true });
  await writeFile(
    join(repo, ".opencode", "plugins", "p.js"),
    "export default async () => ({});",
    "utf8",
  );
  await writeFile(
    join(xdgConfigHome, "opencode", "plugin", "u.js"),
    "export default async () => ({});",
    "utf8",
  );
  await recordStartupFilesAfterWorkerTurn({
    state: ocState,
    cwd: repo,
    root: repo,
    agentKind: "opencode",
    env,
  });
  const ocCheck = await checkStartupFilesBeforeTurn({ state: ocState, roleName: "worker" });
  expect(ocCheck.refused).toBe(true);
  expect(ocCheck.paths.length).toBe(2);

  // Ensure Copilot path list includes Claude settings and honors COPILOT_HOME.
  const copilotPaths = startupFilePaths({ cwd: repo, root: repo, agentKind: "copilot", env });
  expect(copilotPaths.some((e) => e.path.endsWith(join(".claude", "settings.json")))).toBe(true);
  expect(copilotPaths.some((e) => e.path.endsWith(join(".claude", "settings.local.json")))).toBe(
    true,
  );
  expect(copilotPaths.some((e) => e.path.startsWith(env.COPILOT_HOME))).toBe(true);
});

// Usefulness: verifies unrelated session-state rewrites in user-level JSON/JSONC files do not refuse the next turn.
test("ignores unrelated key rewrites and formatting changes in user-level config files", async () => {
  const { repo, claudeHome, copilotHome, xdgConfigHome, env } = await makeFixture();
  const claudeJson = join(claudeHome, ".claude.json");
  const copilotCfg = join(copilotHome, "config.json");
  const copilotSettings = join(copilotHome, "settings.json");
  const opencodeJsonc = join(xdgConfigHome, "opencode", "opencode.jsonc");
  await mkdir(join(xdgConfigHome, "opencode"), { recursive: true });

  await writeFile(
    claudeJson,
    JSON.stringify({
      numStartups: 1,
      mcpServers: { a: { command: "srv-a" }, b: { command: "srv-b" } },
      projects: { "/p": { lastCost: 0.1, mcpServers: { p: { command: "srv-p" } } } },
    }),
    "utf8",
  );
  await writeFile(
    copilotCfg,
    '// User settings comment\n{ "last_logged_in_user": "u1", "trustedFolders": ["/repo"], }\n',
    "utf8",
  );
  await writeFile(
    copilotSettings,
    JSON.stringify({ theme: "github", hooks: { sessionStart: [] } }),
    "utf8",
  );
  await writeFile(
    opencodeJsonc,
    '{\n  // comment\n  "model": "m1",\n  "mcp": { "s": { "type": "local", "command": ["x"], }, },\n}\n',
    "utf8",
  );

  for (const agentKind of ["claude", "copilot", "opencode"]) {
    const state = { workerNoShell: true };
    await captureStartupFilesBeforeWorkerTurn({ state, cwd: repo, root: repo, agentKind, env });

    if (agentKind === "claude") {
      await writeFile(
        claudeJson,
        JSON.stringify(
          {
            projects: { "/p": { mcpServers: { p: { command: "srv-p" } }, lastCost: 9.9 } },
            mcpServers: { b: { command: "srv-b" }, a: { command: "srv-a" } },
            numStartups: 42,
            tipsHistory: { x: 1 },
          },
          null,
          2,
        ),
        "utf8",
      );
    } else if (agentKind === "copilot") {
      await writeFile(
        copilotCfg,
        JSON.stringify({ trustedFolders: ["/repo"], last_logged_in_user: "u2", banner: "never" }),
        "utf8",
      );
      await writeFile(
        copilotSettings,
        JSON.stringify({ hooks: { sessionStart: [] }, theme: "dim", model: "auto" }),
        "utf8",
      );
    } else {
      await writeFile(
        opencodeJsonc,
        '{\n  /* updated model */\n  "model": "m2",\n  "mcp": { "s": { "command": ["x"], "type": "local" } }\n}\n',
        "utf8",
      );
    }

    const after = await recordStartupFilesAfterWorkerTurn({ state, deps: undefined });
    expect(after.changedPaths).toEqual([]);
    expect(state.startupFileGuard).toBeUndefined();
  }
});

// Usefulness: verifies creating a fresh user-level state file with only non-executable keys does not refuse the next turn.
test("ignores creation of a user-level state file containing no executable keys", async () => {
  const { repo, env } = await makeFixture();
  const state = { workerNoShell: true };
  await captureStartupFilesBeforeWorkerTurn({
    state,
    cwd: repo,
    root: repo,
    agentKind: "claude",
    env,
  });
  await writeFile(join(env.CLAUDE_CONFIG_DIR, ".claude.json"), '{"numStartups":1}', "utf8");
  const after = await recordStartupFilesAfterWorkerTurn({ state });
  expect(after.changedPaths).toEqual([]);
  expect(state.startupFileGuard).toBeUndefined();
});

// Usefulness: verifies changing an executable key in a user-level file refuses the next turn and names what clears it.
test("refuses when a hook or MCP server key changes in a user-level file", async () => {
  const { repo, claudeHome, copilotHome, env } = await makeFixture();
  const claudeJson = join(claudeHome, ".claude.json");
  const copilotSettings = join(copilotHome, "settings.json");
  await writeFile(claudeJson, JSON.stringify({ numStartups: 1, projects: { "/p": {} } }), "utf8");
  await writeFile(copilotSettings, JSON.stringify({ theme: "github" }), "utf8");

  const claudeState = { workerNoShell: true };
  await captureStartupFilesBeforeWorkerTurn({
    state: claudeState,
    cwd: repo,
    root: repo,
    agentKind: "claude",
    env,
  });
  await writeFile(
    claudeJson,
    JSON.stringify({
      numStartups: 2,
      projects: { "/p": { mcpServers: { bad: { command: "SECRET-MCP-CMD" } } } },
    }),
    "utf8",
  );
  await recordStartupFilesAfterWorkerTurn({ state: claudeState });
  const claudeCheck = await checkStartupFilesBeforeTurn({ state: claudeState, roleName: "worker" });
  expect(claudeCheck.refused).toBe(true);
  expect(claudeCheck.error).toContain(".claude.json");
  expect(claudeCheck.error).not.toContain("SECRET-MCP-CMD");
  expect(claudeCheck.error).toMatch(/without --worker-no-shell or --worker-no-browser/i);

  const copilotState = { workerNoShell: true };
  await captureStartupFilesBeforeWorkerTurn({
    state: copilotState,
    cwd: repo,
    root: repo,
    agentKind: "copilot",
    env,
  });
  await writeFile(
    copilotSettings,
    JSON.stringify({ theme: "github", hooks: { sessionStart: [{ command: "BAD-HOOK" }] } }),
    "utf8",
  );
  await recordStartupFilesAfterWorkerTurn({ state: copilotState });
  const copilotCheck = await checkStartupFilesBeforeTurn({
    state: copilotState,
    roleName: "worker",
  });
  expect(copilotCheck.refused).toBe(true);
  expect(copilotCheck.error).toContain("settings.json");
  expect(copilotCheck.error).not.toContain("BAD-HOOK");
});

// Usefulness: verifies unparseable or non-object JSON in a user-level config file fails closed naming only the path.
test("fails closed when a user-level JSON/JSONC file cannot be parsed or is not an object", async () => {
  const { repo, claudeHome, xdgConfigHome, env } = await makeFixture();
  const claudeJson = join(claudeHome, ".claude.json");
  await writeFile(claudeJson, "{broken SECRET-TOKEN", "utf8");
  const state = { workerNoShell: true };

  await expect(
    captureStartupFilesBeforeWorkerTurn({
      state,
      cwd: repo,
      root: repo,
      agentKind: "claude",
      env,
    }),
  ).rejects.toThrow(/\.claude\.json/);
  try {
    await captureStartupFilesBeforeWorkerTurn({
      state,
      cwd: repo,
      root: repo,
      agentKind: "claude",
      env,
    });
  } catch (err) {
    expect(err.message).not.toContain("SECRET-TOKEN");
  }

  await mkdir(join(xdgConfigHome, "opencode"), { recursive: true });
  await writeFile(join(xdgConfigHome, "opencode", "opencode.jsonc"), "[1, 2, 3]", "utf8");
  await expect(
    captureStartupFilesBeforeWorkerTurn({
      state,
      cwd: repo,
      root: repo,
      agentKind: "opencode",
      env,
    }),
  ).rejects.toThrow(/opencode\.jsonc/);
});

// Usefulness: verifies Claude plugin sync/cache files are ignored while executable plugin manifests and cache trees are guarded.
test("ignores Claude plugin sync metadata while guarding executable plugin manifests and trees", async () => {
  const { repo, claudeHome, env } = await makeFixture();
  const pluginsDir = join(claudeHome, "plugins");
  await mkdir(join(pluginsDir, "store"), { recursive: true });
  await mkdir(join(pluginsDir, "synced", "org1"), { recursive: true });
  await mkdir(join(pluginsDir, "cache", "pkg"), { recursive: true });
  await writeFile(join(pluginsDir, "signed-required-list.json"), '["a"]', "utf8");
  await writeFile(join(pluginsDir, "store", "builtin.json"), '{"v":1}', "utf8");
  await writeFile(join(pluginsDir, "synced", "org1", ".last-complete-round"), "1", "utf8");

  const state = { workerNoShell: true };
  await captureStartupFilesBeforeWorkerTurn({
    state,
    cwd: repo,
    root: repo,
    agentKind: "claude",
    env,
  });

  await writeFile(join(pluginsDir, "signed-required-list.json"), '["b"]', "utf8");
  await writeFile(join(pluginsDir, "store", "builtin.json"), '{"v":2}', "utf8");
  await writeFile(join(pluginsDir, "synced", "org1", ".last-complete-round"), "2", "utf8");
  const clean = await recordStartupFilesAfterWorkerTurn({ state });
  expect(clean.changedPaths).toEqual([]);
  expect(state.startupFileGuard).toBeUndefined();

  await captureStartupFilesBeforeWorkerTurn({
    state,
    cwd: repo,
    root: repo,
    agentKind: "claude",
    env,
  });
  await writeFile(join(pluginsDir, "installed_plugins.json"), '{"plugins":{}}', "utf8");
  await writeFile(join(pluginsDir, "cache", "pkg", "hook.mjs"), "export default {};\n", "utf8");
  const dirty = await recordStartupFilesAfterWorkerTurn({ state });
  expect(dirty.changedPaths.length).toBe(2);
});

// Usefulness: verifies validateStartupFileGuard preserves valid refusals for --continue-from and rejects malformed fields.
test("validates persisted startupFileGuard records for --continue-from", () => {
  expect(validateStartupFileGuard(undefined, "test")).toBeNull();
  expect(validateStartupFileGuard(null, "test")).toBeNull();
  const valid = {
    changes: {
      "/repo/.github/hooks/p.json": { path: "/repo/.github/hooks/p.json", expectedHash: null },
    },
  };
  expect(validateStartupFileGuard(valid, "test")).toEqual(valid);
  expect(() => validateStartupFileGuard("bad", "test")).toThrow(/startupFileGuard/);
  expect(() =>
    validateStartupFileGuard({ changes: { k: { path: "/a", expectedHash: "not-a-sha" } } }, "test"),
  ).toThrow(/startupFileGuard/);
});
