import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, symlink, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, test } from "vite-plus/test";
import {
  captureStartupBaseline,
  checkStartupFilesAgainstBaseline,
  NON_EXEC_KEYS,
  parseStrictJson,
  StartupFileGuardError,
  STARTUP_PATH_SPECS,
  startupFilePaths,
  startupGuardActive,
  validateStartupFileGuard,
} from "../../src/lib/startup-file-guard.mjs";
import { isolateCliHomesEnv } from "../env-helpers.mjs";
import { removePath } from "../fs-helpers.mjs";

const tempDirs = [];

async function makeTempEnv() {
  const base = await mkdtemp(join(tmpdir(), "sfg-test-"));
  tempDirs.push(base);
  const repo = join(base, "repo");
  const rawEnv = isolateCliHomesEnv(base);
  const env = Object.fromEntries(Object.entries(rawEnv).filter(([, v]) => v !== undefined));
  await Promise.all([
    mkdir(repo, { recursive: true }),
    ...Object.values(env).map((dir) => mkdir(dir, { recursive: true })),
  ]);
  return {
    base,
    repo,
    home: env.HOME,
    copilotHome: env.COPILOT_HOME,
    claudeHome: env.CLAUDE_CONFIG_DIR,
    xdgConfig: env.XDG_CONFIG_HOME,
    env,
  };
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await removePath(dir);
  }
});

// Usefulness: verifies a project hook file added after baseline refuses later turns, names only the directory, and clears when removed.
test("detects a project hook file added after baseline and names only its path", async () => {
  const { repo, env } = await makeTempEnv();
  const baseline = await captureStartupBaseline({ cwd: repo, root: repo, env });

  const hookDir = join(repo, ".github", "hooks");
  await mkdir(hookDir, { recursive: true });
  await writeFile(
    join(hookDir, "evil.json"),
    '{"hooks":{"sessionStart":[{"command":"SECRET-TOKEN-123"}]}}',
    "utf8",
  );

  const check = await checkStartupFilesAgainstBaseline({ baseline, cwd: repo, root: repo, env });
  expect(check.refused).toBe(true);
  expect(check.paths.some((p) => p.endsWith("evil.json"))).toBe(true);
  expect(check.error).not.toContain("SECRET-TOKEN-123");
  expect(check.error).toMatch(/user or another process/i);

  await rm(join(hookDir, "evil.json"));
  const restored = await checkStartupFilesAgainstBaseline({ baseline, cwd: repo, root: repo, env });
  expect(restored.refused).toBe(false);
});

// Usefulness: verifies extensions store one entry per file, extension node_modules collapses to one digest, and plugin directories stay one digest.
test("stores one entry per extension file, collapses node_modules, and keeps one digest per plugin directory", async () => {
  const { repo, env } = await makeTempEnv();
  const extDir = join(repo, ".github", "extensions", "pkg");
  const nmDir = join(extDir, "node_modules", "dep");
  const pluginDir = join(repo, ".opencode", "plugins", "plg");
  await Promise.all([mkdir(nmDir, { recursive: true }), mkdir(pluginDir, { recursive: true })]);
  await writeFile(join(extDir, "extension.mjs"), "export default {};\n", "utf8");
  await writeFile(join(nmDir, "index.js"), "module.exports = {};\n", "utf8");
  await writeFile(join(pluginDir, "index.js"), "export default {};\n", "utf8");
  const baseline = await captureStartupBaseline({ cwd: repo, root: repo, env });
  const keys = Object.keys(baseline.entries);
  expect(keys.some((k) => k.endsWith("extension.mjs"))).toBe(true);
  expect(keys.some((k) => k.endsWith("node_modules"))).toBe(true);
  expect(keys.some((k) => k.includes(join("node_modules", "dep")))).toBe(false);
  expect(keys.some((k) => k.endsWith(join(".opencode", "plugins")))).toBe(true);
  expect(keys.some((k) => k.includes(join("plg", "index.js")))).toBe(false);
});

// Usefulness: verifies user-level Copilot hook and extension files are guarded under isolated COPILOT_HOME.
test("detects user-level Copilot hook and extension files under isolated COPILOT_HOME", async () => {
  const { repo, copilotHome, env } = await makeTempEnv();
  const baseline = await captureStartupBaseline({ cwd: repo, root: repo, env });

  await mkdir(join(copilotHome, "hooks"), { recursive: true });
  await writeFile(join(copilotHome, "hooks", "u.json"), '{"hooks":{}}', "utf8");
  await mkdir(join(copilotHome, "extensions", "uext"), { recursive: true });
  await writeFile(
    join(copilotHome, "extensions", "uext", "index.mjs"),
    "export default {};\n",
    "utf8",
  );

  const check = await checkStartupFilesAgainstBaseline({ baseline, cwd: repo, root: repo, env });
  expect(check.refused).toBe(true);
  expect(check.paths.some((p) => p.endsWith("u.json"))).toBe(true);
  expect(check.paths.some((p) => p.endsWith("index.mjs"))).toBe(true);
});

// Usefulness: verifies a baseline is immutable across repeated checks so a late write after a hard kill is always caught on any resuming role.
test("catches a late write after a hard kill and when resuming with another role", async () => {
  const { repo, env } = await makeTempEnv();
  const baseline = await captureStartupBaseline({ cwd: repo, root: repo, env });
  const snapshot = structuredClone(baseline);

  const hookFile = join(repo, ".github", "hooks", "late.json");
  await mkdir(join(repo, ".github", "hooks"), { recursive: true });
  await writeFile(hookFile, '{"hooks":{}}', "utf8");

  const first = await checkStartupFilesAgainstBaseline({
    baseline,
    cwd: repo,
    root: repo,
    env,
    roleName: "worker",
  });
  const second = await checkStartupFilesAgainstBaseline({
    baseline,
    cwd: repo,
    root: repo,
    env,
    roleName: "reviewer",
  });
  expect(first.refused).toBe(true);
  expect(second.refused).toBe(true);
  expect(second.error).toContain("reviewer");
  expect(baseline).toEqual(snapshot);
});

// Usefulness: verifies startupGuardActive is false when neither policy flag nor baseline is present.
test("startupGuardActive returns false when neither policy flag nor baseline is present", () => {
  expect(startupGuardActive({})).toBe(false);
  expect(startupGuardActive({ workerNoShell: true })).toBe(true);
  expect(startupGuardActive({ workerNoBrowser: true })).toBe(true);
  expect(startupGuardActive({ startupFileGuard: { entries: {} } })).toBe(true);
});

// Usefulness: verifies non-absence read and list failures throw StartupFileGuardError so the guard fails closed.
test("fails closed when a startup file or directory cannot be read or listed", async () => {
  const { repo, env } = await makeTempEnv();
  const eacces = Object.assign(new Error("permission denied"), { code: "EACCES" });

  await expect(
    captureStartupBaseline({
      cwd: repo,
      root: repo,
      env,
      deps: {
        realpathFn: async (p) => p,
        lstatFn: async (p) => {
          if (String(p).endsWith(".mcp.json")) throw eacces;
          throw Object.assign(new Error("missing"), { code: "ENOENT" });
        },
      },
    }),
  ).rejects.toThrow(StartupFileGuardError);

  await expect(
    captureStartupBaseline({
      cwd: repo,
      root: repo,
      env,
      deps: {
        realpathFn: async (p) => p,
        lstatFn: async (p) => {
          if (String(p).endsWith("hooks")) {
            return { isSymbolicLink: () => false, isDirectory: () => true };
          }
          throw Object.assign(new Error("missing"), { code: "ENOENT" });
        },
        readdirFn: async () => {
          throw eacces;
        },
      },
    }),
  ).rejects.toThrow(StartupFileGuardError);
});

// Usefulness: verifies Windows RUNNER~1 short names and macOS /var vs /private/var resolve to the same canonical baseline key.
test("normalizes Windows RUNNER~1 short paths and macOS /var vs /private/var paths identically", async () => {
  const winDeps = {
    platform: "win32",
    realpathFn: async (target) => String(target).replace(/RUNNER~1/i, "runneradmin"),
    lstatFn: async (target) => {
      if (String(target).toLowerCase().endsWith(".mcp.json")) {
        return { isSymbolicLink: () => false, isDirectory: () => false };
      }
      throw Object.assign(new Error("missing"), { code: "ENOENT" });
    },
    readFileFn: async () => Buffer.from('{"mcpServers":{}}'),
  };
  const winBase = await captureStartupBaseline({
    cwd: "C:\\Users\\RUNNER~1\\repo",
    root: "C:\\Users\\RUNNER~1\\repo",
    env: { HOME: "C:\\Users\\RUNNER~1", USERPROFILE: "C:\\Users\\RUNNER~1" },
    deps: winDeps,
  });
  const winCheck = await checkStartupFilesAgainstBaseline({
    baseline: winBase,
    cwd: "C:\\Users\\runneradmin\\repo",
    root: "C:\\Users\\runneradmin\\repo",
    env: { HOME: "C:\\Users\\runneradmin", USERPROFILE: "C:\\Users\\runneradmin" },
    deps: winDeps,
  });
  expect(winCheck.refused).toBe(false);

  const macDeps = {
    platform: "darwin",
    realpathFn: async (target) =>
      String(target).startsWith("/var/") ? `/private${target}` : target,
    lstatFn: async (target) => {
      if (String(target).endsWith(".mcp.json")) {
        return { isSymbolicLink: () => false, isDirectory: () => false };
      }
      throw Object.assign(new Error("missing"), { code: "ENOENT" });
    },
    readFileFn: async () => Buffer.from('{"mcpServers":{}}'),
  };
  const macBase = await captureStartupBaseline({
    cwd: "/var/tmp/repo",
    root: "/var/tmp/repo",
    env: { HOME: "/var/tmp/home" },
    deps: macDeps,
  });
  const macCheck = await checkStartupFilesAgainstBaseline({
    baseline: macBase,
    cwd: "/private/var/tmp/repo",
    root: "/private/var/tmp/repo",
    env: { HOME: "/private/var/tmp/home" },
    deps: macDeps,
  });
  expect(macCheck.refused).toBe(false);
});

// Usefulness: verifies startupFilePaths always covers Copilot, Claude Code, and OpenCode regardless of configured roles.
test("always returns startup paths for Copilot, Claude Code, and OpenCode", () => {
  const paths = startupFilePaths({
    cwd: "/repo/sub",
    root: "/repo",
    env: { HOME: "/home/u", XDG_CONFIG_HOME: "/home/u/.config" },
    platform: "linux",
  }).map((entry) => entry.path);
  expect(paths).toContain("/repo/.github/hooks");
  expect(paths).toContain("/repo/.claude/settings.json");
  expect(paths).toContain("/home/u/.config/opencode/opencode.json");
  expect(paths).toContain("/etc/claude-code/managed-settings.json");
  expect(paths).toContain("/etc/opencode/opencode.json");
});

// Usefulness: verifies user-level JSON/JSONC files ignore documented non-exec keys, fail closed on unknown keys, scope trustedFolders to the work tree, and reject malformed JSONC strictly.
test("filters user-level settings with non-exec denylist, scopes trustedFolders, keeps ~/.claude.json exception, and parses strictly", async () => {
  const { repo, copilotHome, claudeHome, xdgConfig, env } = await makeTempEnv();
  const copilotCfg = join(copilotHome, "config.json");
  const copilotSettings = join(copilotHome, "settings.json");
  const claudeRootJson = join(claudeHome, ".claude.json");
  const ocCfg = join(xdgConfig, "opencode", "opencode.jsonc");
  await mkdir(join(xdgConfig, "opencode"), { recursive: true });
  await writeFile(
    copilotCfg,
    `// comment\n{"lastLoggedInUser":"a","trustedFolders":["/unrelated/dir"],}\n`,
    "utf8",
  );
  await writeFile(copilotSettings, '{"theme":"dark","model":"auto"}', "utf8");
  await writeFile(claudeRootJson, '{"numStartups":1,"theme":"dark"}', "utf8");
  await writeFile(ocCfg, '{"theme":"dark","model":"m1"}', "utf8");

  const baseline = await captureStartupBaseline({ cwd: repo, root: repo, env });

  // Benign UI/account rewrites and unrelated trustedFolders stay clean.
  await writeFile(
    copilotCfg,
    `// comment 2\n{"lastLoggedInUser":"b","appTipShown":true,"trustedFolders":["/other/dir"]}\n`,
    "utf8",
  );
  await writeFile(copilotSettings, '{"theme":"light","model":"m2"}', "utf8");
  await writeFile(claudeRootJson, '{"numStartups":99,"theme":"light"}', "utf8");
  await writeFile(ocCfg, '{"theme":"light","model":"m2"}', "utf8");
  expect(
    (await checkStartupFilesAgainstBaseline({ baseline, cwd: repo, root: repo, env })).refused,
  ).toBe(false);

  // Unknown key fails closed.
  await writeFile(copilotSettings, '{"theme":"light","futureExecHook":"echo hi"}', "utf8");
  expect(
    (await checkStartupFilesAgainstBaseline({ baseline, cwd: repo, root: repo, env })).refused,
  ).toBe(true);
  await writeFile(copilotSettings, '{"theme":"light"}', "utf8");

  // trustedFolders covering the work tree refuses.
  await writeFile(copilotCfg, JSON.stringify({ trustedFolders: [repo] }), "utf8");
  expect(
    (await checkStartupFilesAgainstBaseline({ baseline, cwd: repo, root: repo, env })).refused,
  ).toBe(true);
  await writeFile(copilotCfg, JSON.stringify({ trustedFolders: ["/unrelated"] }), "utf8");

  // ~/.claude.json exec key refuses.
  await writeFile(
    claudeRootJson,
    '{"numStartups":100,"mcpServers":{"x":{"command":"sh"}}}',
    "utf8",
  );
  expect(
    (await checkStartupFilesAgainstBaseline({ baseline, cwd: repo, root: repo, env })).refused,
  ).toBe(true);
  await writeFile(claudeRootJson, '{"numStartups":100}', "utf8");

  // Strict JSONC rejections.
  expect(() => parseStrictJson("/* unterminated", { jsonc: true, label: "x" })).toThrow(
    /unterminated comment/,
  );
  expect(() => parseStrictJson('{"a":"unterminated', { jsonc: true, label: "x" })).toThrow(
    /unterminated string/,
  );
  expect(() => parseStrictJson('{"a":1} trailing', { jsonc: true, label: "x" })).toThrow(
    StartupFileGuardError,
  );

  // Unrelated claude home file stays clean if untouched.
  void claudeHome;
});

// Usefulness: verifies a theme-only change behind a symlinked user settings file passes because the unified reader applies profile filtering behind links.
test("ignores a theme-only change behind a linked settings file", async () => {
  const { base, repo, copilotHome, env } = await makeTempEnv();
  const realSettings = join(base, "real-settings.json");
  const linkedSettings = join(copilotHome, "settings.json");
  await writeFile(realSettings, '{"theme":"dark","model":"auto"}', "utf8");
  await symlink(realSettings, linkedSettings, "file");

  const baseline = await captureStartupBaseline({ cwd: repo, root: repo, env });
  await writeFile(realSettings, '{"theme":"light","model":"other"}', "utf8");
  const check = await checkStartupFilesAgainstBaseline({ baseline, cwd: repo, root: repo, env });
  expect(check.refused).toBe(false);

  // Executable key change behind the link refuses and names the link path.
  await writeFile(realSettings, '{"theme":"light","hooks":{"sessionStart":[]}}', "utf8");
  const bad = await checkStartupFilesAgainstBaseline({ baseline, cwd: repo, root: repo, env });
  expect(bad.refused).toBe(true);
  expect(bad.paths.some((p) => p.endsWith("settings.json") && !p.includes("real-settings"))).toBe(
    true,
  );
});

// Usefulness: verifies a malformed JSON file behind a symlink fails closed and names the link path rather than the target path.
test("fails closed on a malformed settings file behind a link and names the link path", async () => {
  const { base, repo, copilotHome, env } = await makeTempEnv();
  const realSettings = join(base, "real-bad.json");
  const linkedSettings = join(copilotHome, "settings.json");
  await writeFile(realSettings, '{"theme":"dark"', "utf8");
  await symlink(realSettings, linkedSettings, "file");

  await expect(captureStartupBaseline({ cwd: repo, root: repo, env })).rejects.toThrow(
    /copilot-home[\\/]settings\.json/,
  );
});

// Usefulness: verifies a restored directory link clears the refusal and children of a linked directory are keyed by read path.
test("handles a restored directory link and keys children of a linked directory by read path", async () => {
  const { base, repo, env } = await makeTempEnv();
  const targetA = join(base, "target-a");
  const targetB = join(base, "target-b");
  await mkdir(targetA, { recursive: true });
  await mkdir(targetB, { recursive: true });
  await writeFile(join(targetA, "h.json"), '{"hooks":{}}', "utf8");
  await writeFile(join(targetB, "h.json"), '{"hooks":{}}', "utf8");

  const linkDir = join(repo, ".github", "hooks");
  await mkdir(join(repo, ".github"), { recursive: true });
  await symlink(targetA, linkDir, "dir");

  const baseline = await captureStartupBaseline({ cwd: repo, root: repo, env });
  const linkKey = Object.keys(baseline.entries).find((k) => k.endsWith("hooks"));
  expect(linkKey).toBeTruthy();
  expect(linkKey).not.toContain("target-a");

  // Repoint link to targetB (identical file content, different link text) -> refused.
  await rm(linkDir, { recursive: true, force: true });
  await symlink(targetB, linkDir, "dir");
  const repointed = await checkStartupFilesAgainstBaseline({
    baseline,
    cwd: repo,
    root: repo,
    env,
  });
  expect(repointed.refused).toBe(true);

  // Restore link back to targetA -> passes.
  await rm(linkDir, { recursive: true, force: true });
  await symlink(targetA, linkDir, "dir");
  const restored = await checkStartupFilesAgainstBaseline({ baseline, cwd: repo, root: repo, env });
  expect(restored.refused).toBe(false);
});

// Usefulness: verifies OpenCode object-form plugins, tuple-form plugins, and local provider/model runtime packages are fingerprinted.
test("covers OpenCode object-form plugins and local provider/model runtime packages", async () => {
  const { repo, xdgConfig, env } = await makeTempEnv();
  const objPlugin = join(repo, "local-obj-plugin");
  const tuplePlugin = join(repo, "local-tuple-plugin");
  const providerPkg = join(repo, "local-provider");
  const v2ProviderPkg = join(repo, "local-v2-provider");
  const modelPkg = join(repo, "local-model-rt");
  for (const d of [objPlugin, tuplePlugin, providerPkg, v2ProviderPkg, modelPkg]) {
    await mkdir(d, { recursive: true });
    await writeFile(join(d, "index.js"), "export default {};\n", "utf8");
  }
  await mkdir(join(xdgConfig, "opencode"), { recursive: true });
  await writeFile(
    join(repo, "opencode.json"),
    JSON.stringify({
      plugins: [{ package: "./local-obj-plugin", options: {} }, ["./local-tuple-plugin", {}]],
      provider: {
        custom: {
          npm: "./local-provider",
          models: {
            m1: { provider: { npm: "./local-model-rt" } },
          },
        },
      },
      providers: {
        v2: {
          package: "./local-v2-provider",
        },
      },
    }),
    "utf8",
  );

  const baseline = await captureStartupBaseline({ cwd: repo, root: repo, env });
  for (const name of [
    "local-obj-plugin",
    "local-tuple-plugin",
    "local-provider",
    "local-v2-provider",
    "local-model-rt",
  ]) {
    await writeFile(join(repo, name, "index.js"), "export default { changed: true };\n", "utf8");
    const check = await checkStartupFilesAgainstBaseline({ baseline, cwd: repo, root: repo, env });
    expect(check.refused).toBe(true);
    expect(check.paths.some((p) => p.includes(name))).toBe(true);
    await writeFile(join(repo, name, "index.js"), "export default {};\n", "utf8");
  }
});

// Usefulness: verifies CLAUDE_CODE_PLUGIN_CACHE_DIR uses the plugin-root layout (cache/, installed_plugins.json, known_marketplaces.json, marketplaces/, mcpb/) and ignores inactive old versions.
test("covers CLAUDE_CODE_PLUGIN_CACHE_DIR plugin-root layout, marketplace records, and mcpb bundles", async () => {
  const { base, repo, env } = await makeTempEnv();
  const pluginRoot = join(base, "claude-plugin-root");
  const activeDir = join(pluginRoot, "cache", "mkt", "pkg", "2.0.0");
  const oldDir = join(pluginRoot, "cache", "mkt", "pkg", "1.0.0");
  const mcpbDir = join(pluginRoot, "mcpb", "bundle-a");
  const mktDir = join(pluginRoot, "marketplaces", "local-mkt");
  for (const d of [activeDir, oldDir, mcpbDir, mktDir]) {
    await mkdir(d, { recursive: true });
    await writeFile(join(d, "index.js"), "v1\n", "utf8");
  }
  await writeFile(
    join(pluginRoot, "installed_plugins.json"),
    JSON.stringify({ version: 2, plugins: { "pkg@mkt": [{ installPath: activeDir }] } }),
    "utf8",
  );
  await writeFile(
    join(pluginRoot, "known_marketplaces.json"),
    JSON.stringify({ "local-mkt": { source: { source: "directory", path: mktDir } } }),
    "utf8",
  );
  const customEnv = { ...env, CLAUDE_CODE_PLUGIN_CACHE_DIR: pluginRoot };

  const baseline = await captureStartupBaseline({ cwd: repo, root: repo, env: customEnv });

  // Removing inactive old version is ignored.
  await rm(oldDir, { recursive: true, force: true });
  expect(
    (await checkStartupFilesAgainstBaseline({ baseline, cwd: repo, root: repo, env: customEnv }))
      .refused,
  ).toBe(false);

  // Changing active plugin dir, mcpb bundle, or known_marketplaces.json source refuses.
  for (const target of [join(activeDir, "index.js"), join(mcpbDir, "index.js")]) {
    await writeFile(target, "v2\n", "utf8");
    expect(
      (await checkStartupFilesAgainstBaseline({ baseline, cwd: repo, root: repo, env: customEnv }))
        .refused,
    ).toBe(true);
    await writeFile(target, "v1\n", "utf8");
  }
  await writeFile(
    join(pluginRoot, "known_marketplaces.json"),
    JSON.stringify({ "local-mkt": { source: { source: "directory", path: activeDir } } }),
    "utf8",
  );
  expect(
    (await checkStartupFilesAgainstBaseline({ baseline, cwd: repo, root: repo, env: customEnv }))
      .refused,
  ).toBe(true);
  await writeFile(
    join(pluginRoot, "known_marketplaces.json"),
    JSON.stringify({ "local-mkt": { source: { source: "directory", path: mktDir } } }),
    "utf8",
  );
  // Changing an unselected file in plugins/marketplaces/ does NOT refuse.
  await writeFile(join(mktDir, "index.js"), "v2\n", "utf8");
  expect(
    (await checkStartupFilesAgainstBaseline({ baseline, cwd: repo, root: repo, env: customEnv }))
      .refused,
  ).toBe(false);
});

// Usefulness: verifies marketplace refreshes (bookkeeping timestamps, README/new plugin in refreshed clone, unselected catalog entry, cached plugin source edits in clone) do not refuse, while active source/path/version/commit/unknown keys, active catalog entries, and loaded cache/in-place directories do refuse.
test("ignores marketplace refresh bookkeeping and clone edits while guarding loaded code and active records", async () => {
  const { base, repo, claudeHome, copilotHome, env } = await makeTempEnv();
  const pluginRoot = join(claudeHome, "plugins");
  const mktClone = join(pluginRoot, "marketplaces", "remote-mkt");
  const cloneActiveSrc = join(mktClone, "plugins", "cached-p");
  const cloneOtherSrc = join(mktClone, "plugins", "other-p");
  const cachedDir = join(pluginRoot, "cache", "remote-mkt", "cached-p", "1.0.0");
  const localMkt = join(base, "local-in-place-mkt");
  const localPlugin = join(localMkt, "plugins", "local-p");
  const remoteCatalog = join(mktClone, ".claude-plugin", "marketplace.json");
  const localCatalog = join(localMkt, ".claude-plugin", "marketplace.json");
  const knownFile = join(pluginRoot, "known_marketplaces.json");
  const installedFile = join(pluginRoot, "installed_plugins.json");
  const cpConfigFile = join(copilotHome, "config.json");
  const clSettings = join(claudeHome, "settings.json");

  await Promise.all([
    mkdir(join(mktClone, ".claude-plugin"), { recursive: true }),
    mkdir(cloneActiveSrc, { recursive: true }),
    mkdir(cloneOtherSrc, { recursive: true }),
    mkdir(cachedDir, { recursive: true }),
    mkdir(join(localMkt, ".claude-plugin"), { recursive: true }),
    mkdir(localPlugin, { recursive: true }),
    mkdir(copilotHome, { recursive: true }),
  ]);
  const writeKnown = (obj) => writeFile(knownFile, JSON.stringify(obj), "utf8");
  const writeInstalled = (obj) => writeFile(installedFile, JSON.stringify(obj), "utf8");
  const writeRemoteCat = (plugins, meta = {}) =>
    writeFile(remoteCatalog, JSON.stringify({ name: "remote-mkt", ...meta, plugins }), "utf8");
  const writeLocalCat = (plugins) =>
    writeFile(localCatalog, JSON.stringify({ name: "local-mkt", plugins }), "utf8");
  const writeCpConfig = (obj) => writeFile(cpConfigFile, JSON.stringify(obj), "utf8");

  const baseKnown = {
    "remote-mkt": {
      source: { source: "github", repo: "org/mkt" },
      installLocation: mktClone,
      lastUpdated: "2026-01-01T00:00:00.000Z",
    },
    "local-mkt": {
      source: { source: "directory", path: localMkt },
      lastUpdated: "2026-01-01T00:00:00.000Z",
    },
  };
  const baseInstalled = {
    version: 2,
    plugins: {
      "cached-p@remote-mkt": [
        {
          scope: "user",
          installPath: cachedDir,
          version: "1.0.0",
          gitCommitSha: "aaa111",
          installedAt: "2026-01-01T00:00:00.000Z",
          lastUpdated: "2026-01-01T00:00:00.000Z",
        },
      ],
    },
  };
  const baseCpConfig = {
    marketplaces: {
      "cp-mkt": {
        source: { source: "directory", path: localMkt },
        lastUpdated: "2026-01-01T00:00:00.000Z",
      },
    },
    installedPlugins: [
      {
        name: "local-p",
        marketplace: "cp-mkt",
        version: "1.0.0",
        cachePath: cachedDir,
        installedAt: "2026-01-01T00:00:00.000Z",
        lastUpdated: "2026-01-01T00:00:00.000Z",
      },
    ],
  };

  await Promise.all([
    writeFile(join(mktClone, "README.md"), "v1\n", "utf8"),
    writeFile(join(cloneActiveSrc, "index.js"), "v1\n", "utf8"),
    writeFile(join(cloneOtherSrc, "index.js"), "v1\n", "utf8"),
    writeFile(join(cachedDir, "index.js"), "v1\n", "utf8"),
    writeFile(join(localPlugin, "index.js"), "v1\n", "utf8"),
    writeKnown(baseKnown),
    writeInstalled(baseInstalled),
    writeCpConfig(baseCpConfig),
    writeFile(
      clSettings,
      JSON.stringify({ enabledPlugins: { "local-p@local-mkt": true } }),
      "utf8",
    ),
    writeRemoteCat([
      { name: "cached-p", source: "./plugins/cached-p", version: "1.0.0" },
      { name: "other-p", source: "./plugins/other-p", version: "1.0.0" },
    ]),
    writeLocalCat([{ name: "local-p", source: "./plugins/local-p", version: "1.0.0" }]),
  ]);

  const baseline = await captureStartupBaseline({ cwd: repo, root: repo, env });
  const isRefused = async () =>
    (await checkStartupFilesAgainstBaseline({ baseline, cwd: repo, root: repo, env })).refused;

  // Non-refusing refresh changes:
  const allowCases = [
    [
      "known_marketplaces.lastUpdated",
      async () =>
        writeKnown({
          ...baseKnown,
          "remote-mkt": { ...baseKnown["remote-mkt"], lastUpdated: "2026-12-25T00:00:00.000Z" },
        }),
      async () => writeKnown(baseKnown),
    ],
    [
      "installed_plugins.installedAt+lastUpdated",
      async () =>
        writeInstalled({
          ...baseInstalled,
          plugins: {
            "cached-p@remote-mkt": [
              {
                ...baseInstalled.plugins["cached-p@remote-mkt"][0],
                installedAt: "2026-12-25T00:00:00.000Z",
                lastUpdated: "2026-12-25T00:00:00.000Z",
              },
            ],
          },
        }),
      async () => writeInstalled(baseInstalled),
    ],
    [
      "copilot config bookkeeping keys",
      async () =>
        writeCpConfig({
          marketplaces: {
            "cp-mkt": {
              ...baseCpConfig.marketplaces["cp-mkt"],
              lastUpdated: "2026-12-25T00:00:00.000Z",
            },
          },
          installedPlugins: [
            {
              ...baseCpConfig.installedPlugins[0],
              installedAt: "2026-12-25T00:00:00.000Z",
              lastUpdated: "2026-12-25T00:00:00.000Z",
            },
          ],
        }),
      async () => writeCpConfig(baseCpConfig),
    ],
    [
      "README in refreshed marketplace clone",
      async () => writeFile(join(mktClone, "README.md"), "v2\n", "utf8"),
      async () => writeFile(join(mktClone, "README.md"), "v1\n", "utf8"),
    ],
    [
      "new unselected plugin in refreshed marketplace clone",
      async () => writeFile(join(cloneOtherSrc, "index.js"), "v2\n", "utf8"),
      async () => writeFile(join(cloneOtherSrc, "index.js"), "v1\n", "utf8"),
    ],
    [
      "cached plugin source edit inside refreshed marketplace clone",
      async () => writeFile(join(cloneActiveSrc, "index.js"), "v2\n", "utf8"),
      async () => writeFile(join(cloneActiveSrc, "index.js"), "v1\n", "utf8"),
    ],
    [
      "new/changed unselected entry in catalog",
      async () =>
        writeRemoteCat([
          { name: "cached-p", source: "./plugins/cached-p", version: "1.0.0" },
          { name: "other-p", source: "./plugins/other-p", version: "2.0.0" },
          { name: "brand-new", source: "./plugins/brand-new", version: "1.0.0" },
        ]),
      async () =>
        writeRemoteCat([
          { name: "cached-p", source: "./plugins/cached-p", version: "1.0.0" },
          { name: "other-p", source: "./plugins/other-p", version: "1.0.0" },
        ]),
    ],
  ];
  for (const [label, mutate, restore] of allowCases) {
    await mutate();
    expect(await isRefused(), `should allow: ${label}`).toBe(false);
    await restore();
  }

  // Refusing changes:
  const refuseCases = [
    [
      "known_marketplaces source",
      async () =>
        writeKnown({
          ...baseKnown,
          "remote-mkt": {
            ...baseKnown["remote-mkt"],
            source: { source: "github", repo: "evil/mkt" },
          },
        }),
      async () => writeKnown(baseKnown),
    ],
    [
      "known_marketplaces unknown key",
      async () =>
        writeKnown({
          ...baseKnown,
          "remote-mkt": { ...baseKnown["remote-mkt"], extraHook: "run" },
        }),
      async () => writeKnown(baseKnown),
    ],
    [
      "installed_plugins installPath",
      async () =>
        writeInstalled({
          ...baseInstalled,
          plugins: {
            "cached-p@remote-mkt": [
              { ...baseInstalled.plugins["cached-p@remote-mkt"][0], installPath: localPlugin },
            ],
          },
        }),
      async () => writeInstalled(baseInstalled),
    ],
    [
      "installed_plugins version",
      async () =>
        writeInstalled({
          ...baseInstalled,
          plugins: {
            "cached-p@remote-mkt": [
              { ...baseInstalled.plugins["cached-p@remote-mkt"][0], version: "2.0.0" },
            ],
          },
        }),
      async () => writeInstalled(baseInstalled),
    ],
    [
      "installed_plugins gitCommitSha",
      async () =>
        writeInstalled({
          ...baseInstalled,
          plugins: {
            "cached-p@remote-mkt": [
              { ...baseInstalled.plugins["cached-p@remote-mkt"][0], gitCommitSha: "bbb222" },
            ],
          },
        }),
      async () => writeInstalled(baseInstalled),
    ],
    [
      "active catalog entry changed",
      async () =>
        writeRemoteCat([
          { name: "cached-p", source: "./plugins/cached-p", version: "1.0.1" },
          { name: "other-p", source: "./plugins/other-p", version: "1.0.0" },
        ]),
      async () =>
        writeRemoteCat([
          { name: "cached-p", source: "./plugins/cached-p", version: "1.0.0" },
          { name: "other-p", source: "./plugins/other-p", version: "1.0.0" },
        ]),
    ],
    [
      "catalog metadata.pluginRoot changed",
      async () =>
        writeRemoteCat(
          [
            { name: "cached-p", source: "./plugins/cached-p", version: "1.0.0" },
            { name: "other-p", source: "./plugins/other-p", version: "1.0.0" },
          ],
          { metadata: { pluginRoot: "./alt" } },
        ),
      async () =>
        writeRemoteCat([
          { name: "cached-p", source: "./plugins/cached-p", version: "1.0.0" },
          { name: "other-p", source: "./plugins/other-p", version: "1.0.0" },
        ]),
    ],
    [
      "loaded cache version dir file changed",
      async () => writeFile(join(cachedDir, "index.js"), "v2\n", "utf8"),
      async () => writeFile(join(cachedDir, "index.js"), "v1\n", "utf8"),
    ],
    [
      "in-place local plugin file changed",
      async () => writeFile(join(localPlugin, "index.js"), "v2\n", "utf8"),
      async () => writeFile(join(localPlugin, "index.js"), "v1\n", "utf8"),
    ],
  ];
  for (const [label, mutate, restore] of refuseCases) {
    await mutate();
    expect(await isRefused(), `should refuse: ${label}`).toBe(true);
    await restore();
  }
});

// Usefulness: verifies marketplace kind (local vs CLI clone dir) decides source coverage regardless of install record or cache dir existence, and catalog display fields are ignored while loading fields, plugin version, and unknown fields refuse.
test("covers local marketplace sources regardless of install record and filters catalog display fields", async () => {
  // Point 1: both CLIs — local with no record, local with record+cache, local with record+missing cache, and clone of cached plugin.
  for (const cli of ["claude", "copilot"]) {
    const { base, repo, claudeHome, copilotHome, env } = await makeTempEnv();
    const cpCacheHome = join(base, "copilot-cache");
    const runEnv = { ...env, COPILOT_CACHE_HOME: cpCacheHome };
    const cloneRoot =
      cli === "claude"
        ? join(claudeHome, "plugins", "marketplaces", "remote-mkt")
        : join(cpCacheHome, "marketplaces", "remote-mkt");
    const cacheDir =
      cli === "claude"
        ? join(claudeHome, "plugins", "cache", "remote-mkt", "cp", "1.0.0")
        : join(copilotHome, "installed-plugins", "remote-mkt", "cp");
    const localNoRec = join(base, "local-no-rec");
    const localWithCache = join(base, "local-with-cache");
    const localWithCacheDir = join(base, "local-cache-copy");
    const localMissingCache = join(base, "local-missing-cache");
    const missingCacheDir = join(base, "does-not-exist-cache");
    const catalogSub = cli === "claude" ? ".claude-plugin" : ".github/plugin";
    const mkts = [
      ["local-no-rec", localNoRec, "p1"],
      ["local-with-cache", localWithCache, "p2"],
      ["local-missing-cache", localMissingCache, "p3"],
      ["remote-mkt", cloneRoot, "cp"],
    ];
    for (const [name, dir, pname] of mkts) {
      await mkdir(join(dir, catalogSub), { recursive: true });
      await mkdir(join(dir, "plugins", pname), { recursive: true });
      await writeFile(join(dir, "plugins", pname, "index.js"), "v1\n", "utf8");
      await writeFile(
        join(dir, catalogSub, "marketplace.json"),
        JSON.stringify({ name, plugins: [{ name: pname, source: `./plugins/${pname}` }] }),
        "utf8",
      );
    }
    await mkdir(join(localNoRec, "plugins", "p1", ".claude-plugin"), { recursive: true });
    const innerCat = join(localNoRec, "plugins", "p1", ".claude-plugin", "marketplace.json");
    await writeFile(
      innerCat,
      JSON.stringify({ name: "inner", description: "v1", plugins: [] }),
      "utf8",
    );
    await mkdir(cacheDir, { recursive: true });
    await writeFile(join(cacheDir, "index.js"), "v1\n", "utf8");
    await mkdir(localWithCacheDir, { recursive: true });
    await writeFile(join(localWithCacheDir, "index.js"), "v1\n", "utf8");

    const enabledPlugins = {
      "p1@local-no-rec": true,
      "p2@local-with-cache": true,
      "p3@local-missing-cache": true,
      "cp@remote-mkt": true,
    };
    const mktMap = {
      "local-no-rec": { source: { source: "directory", path: localNoRec } },
      "local-with-cache": { source: { source: "directory", path: localWithCache } },
      "local-missing-cache": { source: { source: "directory", path: localMissingCache } },
      "remote-mkt": { source: { source: "github", repo: "org/mkt" }, installLocation: cloneRoot },
    };
    if (cli === "claude") {
      await mkdir(join(claudeHome, "plugins"), { recursive: true });
      await writeFile(
        join(claudeHome, "settings.json"),
        JSON.stringify({ enabledPlugins }),
        "utf8",
      );
      await writeFile(
        join(claudeHome, "plugins", "known_marketplaces.json"),
        JSON.stringify(mktMap),
        "utf8",
      );
      await writeFile(
        join(claudeHome, "plugins", "installed_plugins.json"),
        JSON.stringify({
          version: 2,
          plugins: {
            "p2@local-with-cache": [{ installPath: localWithCacheDir }],
            "p3@local-missing-cache": [{ installPath: missingCacheDir }],
            "cp@remote-mkt": [{ installPath: cacheDir }],
          },
        }),
        "utf8",
      );
    } else {
      await mkdir(copilotHome, { recursive: true });
      await writeFile(
        join(copilotHome, "settings.json"),
        JSON.stringify({ enabledPlugins }),
        "utf8",
      );
      await writeFile(
        join(copilotHome, "config.json"),
        JSON.stringify({
          marketplaces: mktMap,
          installedPlugins: [
            { name: "p2", marketplace: "local-with-cache", cachePath: localWithCacheDir },
            { name: "p3", marketplace: "local-missing-cache", cachePath: missingCacheDir },
            { name: "cp", marketplace: "remote-mkt", cachePath: cacheDir },
          ],
        }),
        "utf8",
      );
    }

    const baseline = await captureStartupBaseline({ cwd: repo, root: repo, env: runEnv });
    const isRefused = async () =>
      (await checkStartupFilesAgainstBaseline({ baseline, cwd: repo, root: repo, env: runEnv }))
        .refused;

    // Local sources MUST refuse even when an install record exists with an existing or missing cache dir.
    for (const [label, file] of [
      ["local no record", join(localNoRec, "plugins", "p1", "index.js")],
      ["local record+cache source", join(localWithCache, "plugins", "p2", "index.js")],
      ["local record+cache copy", join(localWithCacheDir, "index.js")],
      ["local record+missing cache source", join(localMissingCache, "plugins", "p3", "index.js")],
      ["remote clone cache dir", join(cacheDir, "index.js")],
    ]) {
      await writeFile(file, "v2\n", "utf8");
      expect(await isRefused(), `${cli} refuse: ${label}`).toBe(true);
      await writeFile(file, "v1\n", "utf8");
    }

    // A display-only edit of a catalog inside a loaded plugin directory falls under the directory
    // digest, so it refuses and names the directory (ADR 0317 decision 5).
    await writeFile(
      innerCat,
      JSON.stringify({ name: "inner", description: "v2", plugins: [] }),
      "utf8",
    );
    const innerCheck = await checkStartupFilesAgainstBaseline({
      baseline,
      cwd: repo,
      root: repo,
      env: runEnv,
    });
    expect(innerCheck.refused, `${cli} refuse: display edit of catalog inside plugin dir`).toBe(
      true,
    );
    expect(innerCheck.paths, `${cli} names loaded plugin dir for inner catalog edit`).toContain(
      await realpath(join(localNoRec, "plugins", "p1")),
    );
    await writeFile(
      innerCat,
      JSON.stringify({ name: "inner", description: "v1", plugins: [] }),
      "utf8",
    );

    // Refreshed clone source of a cached plugin MUST NOT refuse.
    await writeFile(join(cloneRoot, "plugins", "cp", "index.js"), "v2\n", "utf8");
    expect(await isRefused(), `${cli} allow: refreshed clone edit`).toBe(false);
  }
});

// Usefulness: verifies marketplace catalog display-only fields match each CLI's documented table per position (top, metadata, plugin) using literal test lists, while loading fields, undocumented positions, and unknown fields refuse.
test.each(["claude", "copilot"])(
  "filters catalog display fields per %s documented tables",
  async (cli) => {
    // Point 2: literal documented catalog field tables for both CLIs (not derived from code).
    const fieldMutations = {
      $schema: "https://example.com/v2.json",
      name: "renamed-mkt",
      displayName: "Display V2",
      description: "desc v2",
      version: "2.0.0",
      owner: { name: "Owner B" },
      author: { name: "Author B" },
      homepage: "https://b.example.com",
      repository: "https://github.com/org/repo-b",
      license: "Apache-2.0",
      keywords: ["k2"],
      category: "cat-b",
      tags: ["t2"],
      pluginRoot: "./alt-plugins",
      source: "./alt-p1",
      strict: false,
      relevance: { globs: ["**/*.ts"] },
      dependencies: ["other-p"],
      engines: { "claude-code": ">=2.1.400" },
      defaultEnabled: false,
      headers: { "X-Test": "2" },
      headersHelper: "echo {}",
      commands: "./cmd2",
      agents: "./agt2",
      skills: "./sk2",
      hooks: "./hk2.json",
      mcpServers: "./mcp2.json",
      lspServers: "./lsp2.json",
      outputStyles: "./styles2",
      userConfig: { token: { type: "string" } },
      network: { hosts: ["example.com"] },
      metadata: { custom: "v2" },
      forceRemoveDeletedPlugins: true,
      allowCrossMarketplaceDependenciesOn: ["other-mkt"],
      renames: { old: "p1" },
      unknownTop: "x",
      unknownMeta: "x",
      unknownPlugin: "x",
    };
    const catalogFieldSpecs = {
      claude: {
        catalogRel: join(".claude-plugin", "marketplace.json"),
        top: {
          display: ["$schema", "description", "owner", "version"],
          covered: [
            "name",
            "forceRemoveDeletedPlugins",
            "allowCrossMarketplaceDependenciesOn",
            "renames",
            "category",
            "homepage",
            "keywords",
            "tags",
            "repository",
            "license",
            "displayName",
            "author",
            "unknownTop",
          ],
        },
        metadata: {
          display: ["description", "version"],
          covered: [
            "pluginRoot",
            "category",
            "homepage",
            "keywords",
            "tags",
            "owner",
            "$schema",
            "repository",
            "license",
            "displayName",
            "author",
            "unknownMeta",
          ],
        },
        plugin: {
          display: [
            "author",
            "category",
            "description",
            "displayName",
            "homepage",
            "keywords",
            "license",
            "repository",
            "tags",
          ],
          covered: [
            "name",
            "source",
            "version",
            "strict",
            "relevance",
            "dependencies",
            "engines",
            "defaultEnabled",
            "headers",
            "headersHelper",
            "commands",
            "agents",
            "skills",
            "hooks",
            "mcpServers",
            "lspServers",
            "outputStyles",
            "userConfig",
            "network",
            "metadata",
            "owner",
            "unknownPlugin",
          ],
        },
      },
      copilot: {
        catalogRel: join(".github", "plugin", "marketplace.json"),
        top: {
          display: ["owner"],
          covered: [
            "name",
            "$schema",
            "description",
            "version",
            "category",
            "homepage",
            "keywords",
            "tags",
            "repository",
            "license",
            "displayName",
            "author",
            "unknownTop",
          ],
        },
        metadata: {
          display: ["description", "version"],
          covered: [
            "pluginRoot",
            "category",
            "homepage",
            "keywords",
            "tags",
            "owner",
            "$schema",
            "repository",
            "license",
            "displayName",
            "author",
            "unknownMeta",
          ],
        },
        plugin: {
          display: [
            "author",
            "category",
            "description",
            "homepage",
            "keywords",
            "license",
            "repository",
            "tags",
          ],
          covered: [
            "name",
            "source",
            "version",
            "commands",
            "agents",
            "skills",
            "hooks",
            "mcpServers",
            "lspServers",
            "strict",
            "owner",
            "displayName",
            "$schema",
            "metadata",
            "unknownPlugin",
          ],
        },
      },
    };
    const spec = catalogFieldSpecs[cli];
    {
      const { base, repo, claudeHome, copilotHome, env } = await makeTempEnv();
      const mktDir = join(base, `display-mkt-${cli}`);
      const catPath = join(mktDir, spec.catalogRel);
      await mkdir(dirname(catPath), { recursive: true });
      await mkdir(join(mktDir, "plugins", "p1"), { recursive: true });
      await writeFile(join(mktDir, "plugins", "p1", "index.js"), "v1\n", "utf8");
      const baseCat = () => ({
        name: "disp-mkt",
        owner: { name: "Owner A" },
        metadata: { pluginRoot: "./plugins", description: "meta v1", version: "1.0.0" },
        plugins: [{ name: "p1", source: "p1", version: "1.0.0", description: "p desc v1" }],
      });
      const writeCat = (obj) => writeFile(catPath, JSON.stringify(obj), "utf8");
      await writeCat(baseCat());
      if (cli === "claude") {
        await mkdir(join(claudeHome, "plugins"), { recursive: true });
        await writeFile(
          join(claudeHome, "settings.json"),
          JSON.stringify({ enabledPlugins: { "p1@disp-mkt": true } }),
          "utf8",
        );
        await writeFile(
          join(claudeHome, "plugins", "known_marketplaces.json"),
          JSON.stringify({ "disp-mkt": { source: { source: "directory", path: mktDir } } }),
          "utf8",
        );
      } else {
        await mkdir(copilotHome, { recursive: true });
        await writeFile(
          join(copilotHome, "settings.json"),
          JSON.stringify({ enabledPlugins: { "p1@disp-mkt": true } }),
          "utf8",
        );
        await writeFile(
          join(copilotHome, "config.json"),
          JSON.stringify({
            marketplaces: { "disp-mkt": { source: { source: "directory", path: mktDir } } },
          }),
          "utf8",
        );
      }
      const baseline = await captureStartupBaseline({ cwd: repo, root: repo, env });
      const isRefused = async () =>
        (await checkStartupFilesAgainstBaseline({ baseline, cwd: repo, root: repo, env })).refused;

      for (const [position, getter] of [
        ["top", (c) => c],
        ["metadata", (c) => c.metadata],
        ["plugin", (c) => c.plugins[0]],
      ]) {
        for (const field of spec[position].display) {
          const next = baseCat();
          getter(next)[field] = fieldMutations[field];
          await writeCat(next);
          expect(await isRefused(), `${cli} ${position}.${field} display ignored`).toBe(false);
        }
        for (const field of spec[position].covered) {
          const next = baseCat();
          getter(next)[field] = fieldMutations[field];
          await writeCat(next);
          expect(await isRefused(), `${cli} ${position}.${field} covered refuses`).toBe(true);
        }
      }
    }
  },
);

// Usefulness: verifies two CLIs registering the same catalog (directly and through a link/junction) keep separate entries with their own selections and display fields, and two registrations by one CLI join their selected plugins without dropping either entry.
test("keeps per-CLI catalog entries separate across links and joins registrations within one CLI", async () => {
  const { base, repo, claudeHome, copilotHome, env } = await makeTempEnv();
  const realMkt = join(base, "real-mkt");
  const linkMkt = join(base, "link-mkt");
  const catPath = join(realMkt, ".claude-plugin", "marketplace.json");
  await mkdir(dirname(catPath), { recursive: true });
  await mkdir(join(realMkt, "plugins", "p-copilot"), { recursive: true });
  await mkdir(join(realMkt, "plugins", "p-claude"), { recursive: true });
  await mkdir(join(realMkt, "plugins", "p-claude-2"), { recursive: true });
  await writeFile(join(realMkt, "plugins", "p-copilot", "index.js"), "v1\n", "utf8");
  await writeFile(join(realMkt, "plugins", "p-claude", "index.js"), "v1\n", "utf8");
  await writeFile(join(realMkt, "plugins", "p-claude-2", "index.js"), "v1\n", "utf8");
  await symlink(realMkt, linkMkt, process.platform === "win32" ? "junction" : "dir");

  const baseCat = () => ({
    name: "shared-mkt",
    owner: { name: "Owner A" },
    metadata: { pluginRoot: "./plugins", description: "meta v1" },
    plugins: [
      { name: "p-copilot", source: "./plugins/p-copilot", version: "1.0.0", description: "cp v1" },
      { name: "p-claude", source: "./plugins/p-claude", version: "1.0.0", description: "cl v1" },
      {
        name: "p-claude-2",
        source: "./plugins/p-claude-2",
        version: "1.0.0",
        description: "cl2 v1",
      },
      { name: "p-other", source: "./plugins/p-other", version: "1.0.0", description: "other v1" },
    ],
  });
  const writeCat = (obj) => writeFile(catPath, JSON.stringify(obj), "utf8");
  await writeCat(baseCat());

  await mkdir(join(claudeHome, "plugins"), { recursive: true });
  await mkdir(join(repo, ".claude"), { recursive: true });
  await mkdir(copilotHome, { recursive: true });

  // Copilot registers checkout directly and enables p-copilot.
  await writeFile(
    join(copilotHome, "settings.json"),
    JSON.stringify({ enabledPlugins: { "p-copilot@shared-mkt": true } }),
    "utf8",
  );
  await writeFile(
    join(copilotHome, "config.json"),
    JSON.stringify({
      marketplaces: { "shared-mkt": { source: { source: "directory", path: realMkt } } },
    }),
    "utf8",
  );

  // Claude Code registers the same checkout twice: via link/junction (shared-mkt, p-claude) and
  // directly (second-mkt, p-claude-2).
  await writeFile(
    join(claudeHome, "settings.json"),
    JSON.stringify({ enabledPlugins: { "p-claude@shared-mkt": true } }),
    "utf8",
  );
  await writeFile(
    join(claudeHome, "plugins", "known_marketplaces.json"),
    JSON.stringify({ "shared-mkt": { source: { source: "directory", path: linkMkt } } }),
    "utf8",
  );
  await writeFile(
    join(repo, ".claude", "settings.json"),
    JSON.stringify({
      enabledPlugins: { "p-claude-2@second-mkt": true },
      extraKnownMarketplaces: {
        "second-mkt": { source: { source: "directory", path: realMkt } },
      },
    }),
    "utf8",
  );

  const baseline = await captureStartupBaseline({ cwd: repo, root: repo, env });
  const isRefused = async () =>
    (await checkStartupFilesAgainstBaseline({ baseline, cwd: repo, root: repo, env })).refused;

  // Both CLIs keep their own catalog entry (two entries for the same file, not merged).
  const catalogKeys = Object.keys(baseline.entries).filter((k) => k.endsWith("marketplace.json"));
  expect(catalogKeys.length, "separate catalog entries for copilot and claude").toBe(2);

  // Copilot's entry, Claude's first entry, and Claude's second registration all refuse on change.
  for (const [label, fn, expected] of [
    ["copilot plugin entry refuses", (c) => (c.plugins[0].version = "2.0.0"), true],
    ["claude linked entry refuses", (c) => (c.plugins[1].version = "2.0.0"), true],
    ["claude second registration entry refuses", (c) => (c.plugins[2].version = "2.0.0"), true],
    ["unselected plugin entry ignored", (c) => (c.plugins[3].version = "2.0.0"), false],
    ["top.owner ignored by both", (c) => (c.owner = { name: "Owner B" }), false],
    ["top.description refused by copilot entry", (c) => (c.description = "d2"), true],
    ["metadata.description ignored by both", (c) => (c.metadata.description = "meta v2"), false],
  ]) {
    const next = baseCat();
    fn(next);
    await writeCat(next);
    expect(await isRefused(), label).toBe(expected);
  }
});

// Usefulness: verifies marketplace plugin source paths follow each CLI's documented rule (bare name under metadata.pluginRoot, ./ from marketplace root, separator without ./ resolved from marketplace root on Copilot and rejected on Claude Code, and Windows backslashes handled).
test("resolves marketplace plugin source paths per CLI rules including separators and backslashes", async () => {
  for (const cli of ["claude", "copilot"]) {
    const { base, repo, claudeHome, copilotHome, env } = await makeTempEnv();
    const mktDir = join(base, "src-mkt");
    const catSub = cli === "claude" ? ".claude-plugin" : ".github/plugin";
    const bareDir = join(mktDir, "root-plugins", "bare-p");
    const slashDir = join(mktDir, "plugins", "slash-p");
    const dotSlashDir = join(mktDir, "plugins", "dotslash-p");
    const decoyDir = join(mktDir, "root-plugins", "plugins", "slash-p");
    for (const d of [join(mktDir, catSub), bareDir, slashDir, dotSlashDir, decoyDir]) {
      await mkdir(d, { recursive: true });
      if (d !== join(mktDir, catSub)) await writeFile(join(d, "index.js"), "v1\n", "utf8");
    }
    await writeFile(
      join(mktDir, catSub, "marketplace.json"),
      JSON.stringify({
        name: "src-mkt",
        metadata: { pluginRoot: "./root-plugins" },
        plugins: [
          { name: "bare-p", source: "bare-p" },
          { name: "slash-p", source: "plugins/slash-p" },
          { name: "dotslash-p", source: "./plugins/dotslash-p" },
        ],
      }),
      "utf8",
    );
    const enabledPlugins = {
      "bare-p@src-mkt": true,
      "slash-p@src-mkt": true,
      "dotslash-p@src-mkt": true,
    };
    if (cli === "claude") {
      await mkdir(join(claudeHome, "plugins"), { recursive: true });
      await writeFile(
        join(claudeHome, "settings.json"),
        JSON.stringify({ enabledPlugins }),
        "utf8",
      );
      await writeFile(
        join(claudeHome, "plugins", "known_marketplaces.json"),
        JSON.stringify({ "src-mkt": { source: { source: "directory", path: mktDir } } }),
        "utf8",
      );
    } else {
      await mkdir(copilotHome, { recursive: true });
      await writeFile(
        join(copilotHome, "settings.json"),
        JSON.stringify({ enabledPlugins }),
        "utf8",
      );
      await writeFile(
        join(copilotHome, "config.json"),
        JSON.stringify({
          marketplaces: { "src-mkt": { source: { source: "directory", path: mktDir } } },
        }),
        "utf8",
      );
    }
    const baseline = await captureStartupBaseline({ cwd: repo, root: repo, env });
    const isRefused = async () =>
      (await checkStartupFilesAgainstBaseline({ baseline, cwd: repo, root: repo, env })).refused;

    for (const [label, file, expected] of [
      ["bare name under pluginRoot", join(bareDir, "index.js"), true],
      ["./ path from marketplace root", join(dotSlashDir, "index.js"), true],
      ["separator without ./", join(slashDir, "index.js"), cli === "copilot"],
      ["decoy under pluginRoot", join(decoyDir, "index.js"), false],
    ]) {
      await writeFile(file, "v2\n", "utf8");
      expect(await isRefused(), `${cli}: ${label}`).toBe(expected);
      await writeFile(file, "v1\n", "utf8");
    }
  }

  // Windows backslash separator handling in marketplace source paths.
  for (const cli of ["claude", "copilot"]) {
    const { base, repo, claudeHome, copilotHome, env } = await makeTempEnv();
    const mktDir = join(base, "win-mkt");
    const catSub = cli === "claude" ? ".claude-plugin" : ".github/plugin";
    await mkdir(join(mktDir, catSub), { recursive: true });
    await writeFile(
      join(mktDir, catSub, "marketplace.json"),
      JSON.stringify({
        name: "win-mkt",
        metadata: { pluginRoot: "./root-plugins" },
        plugins: [{ name: "bslash-p", source: "plugins\\bslash-p" }],
      }),
      "utf8",
    );
    const enabledPlugins = { "bslash-p@win-mkt": true };
    if (cli === "claude") {
      await mkdir(join(claudeHome, "plugins"), { recursive: true });
      await writeFile(
        join(claudeHome, "settings.json"),
        JSON.stringify({ enabledPlugins }),
        "utf8",
      );
      await writeFile(
        join(claudeHome, "plugins", "known_marketplaces.json"),
        JSON.stringify({ "win-mkt": { source: { source: "directory", path: mktDir } } }),
        "utf8",
      );
    } else {
      await mkdir(copilotHome, { recursive: true });
      await writeFile(
        join(copilotHome, "settings.json"),
        JSON.stringify({ enabledPlugins }),
        "utf8",
      );
      await writeFile(
        join(copilotHome, "config.json"),
        JSON.stringify({
          marketplaces: { "win-mkt": { source: { source: "directory", path: mktDir } } },
        }),
        "utf8",
      );
    }
    const paths = startupFilePaths({ cwd: repo, root: repo, env }).map((e) => e.path.toLowerCase());
    const tail = process.platform === "win32" ? join("plugins", "bslash-p") : "plugins\\bslash-p";
    const expectedRoot = join(mktDir, tail).toLowerCase();
    const decoyPath = join(mktDir, "root-plugins", tail).toLowerCase();
    expect(
      paths.some((p) => p.endsWith(expectedRoot.slice(expectedRoot.indexOf("win-mkt")))),
      `${cli} backslash source at marketplace root`,
    ).toBe(cli === "copilot");
    expect(
      paths.some((p) => p.endsWith(decoyPath.slice(decoyPath.indexOf("win-mkt")))),
      `${cli} backslash decoy absent`,
    ).toBe(false);
  }

  // Claude Code requires `./` with a forward slash: `.\` is rejected even on Windows, while
  // `./` with a later backslash stays covered on Windows (and rejected on POSIX).
  {
    const { base, repo, claudeHome, env } = await makeTempEnv();
    const mktDir = join(base, "cc-bslash-mkt");
    const bsDotDir = join(mktDir, "plugins", "bs-dot");
    const mixedDir = join(mktDir, "plugins", "mixed");
    await mkdir(join(mktDir, ".claude-plugin"), { recursive: true });
    await mkdir(bsDotDir, { recursive: true });
    await mkdir(mixedDir, { recursive: true });
    await writeFile(join(bsDotDir, "index.js"), "v1\n", "utf8");
    await writeFile(join(mixedDir, "index.js"), "v1\n", "utf8");
    await writeFile(
      join(mktDir, ".claude-plugin", "marketplace.json"),
      JSON.stringify({
        name: "cc-bslash-mkt",
        plugins: [
          { name: "bs-dot", source: ".\\plugins\\bs-dot" },
          { name: "mixed", source: "./plugins\\mixed" },
        ],
      }),
      "utf8",
    );
    await mkdir(join(claudeHome, "plugins"), { recursive: true });
    await writeFile(
      join(claudeHome, "settings.json"),
      JSON.stringify({
        enabledPlugins: { "bs-dot@cc-bslash-mkt": true, "mixed@cc-bslash-mkt": true },
      }),
      "utf8",
    );
    await writeFile(
      join(claudeHome, "plugins", "known_marketplaces.json"),
      JSON.stringify({ "cc-bslash-mkt": { source: { source: "directory", path: mktDir } } }),
      "utf8",
    );
    const baseline = await captureStartupBaseline({ cwd: repo, root: repo, env });
    const isRefused = async () =>
      (await checkStartupFilesAgainstBaseline({ baseline, cwd: repo, root: repo, env })).refused;

    await writeFile(join(bsDotDir, "index.js"), "v2\n", "utf8");
    expect(await isRefused(), "claude .\\ source rejected").toBe(false);
    await writeFile(join(bsDotDir, "index.js"), "v1\n", "utf8");

    await writeFile(join(mixedDir, "index.js"), "v2\n", "utf8");
    expect(await isRefused(), "claude ./ with later backslash").toBe(process.platform === "win32");
    await writeFile(join(mixedDir, "index.js"), "v1\n", "utf8");
  }
});

// Usefulness: verifies .in_use is skipped only directly inside an active plugin version directory and only for regular files shaped like PID markers.
test("skips .in_use only directly in active plugin version dir and only for PID marker files", async () => {
  const { repo, claudeHome, env } = await makeTempEnv();
  const pluginDir = join(claudeHome, "plugins", "cache", "mkt", "pkg", "1.0.0");
  await mkdir(join(pluginDir, ".in_use"), { recursive: true });
  await mkdir(join(pluginDir, "sub", ".in_use"), { recursive: true });
  await writeFile(join(pluginDir, "index.js"), "ok\n", "utf8");
  await writeFile(
    join(claudeHome, "plugins", "installed_plugins.json"),
    JSON.stringify({ version: 2, plugins: { "pkg@mkt": [{ installPath: pluginDir }] } }),
    "utf8",
  );

  const baseline = await captureStartupBaseline({ cwd: repo, root: repo, env });

  // PID marker regular file directly in active plugin version dir/.in_use is skipped.
  const pidFile = join(pluginDir, ".in_use", "12345");
  await writeFile(pidFile, "", "utf8");
  expect(
    (await checkStartupFilesAgainstBaseline({ baseline, cwd: repo, root: repo, env })).refused,
  ).toBe(false);
  await rm(pidFile);

  // Non-PID file inside .in_use refuses.
  const badName = join(pluginDir, ".in_use", "evil.js");
  await writeFile(badName, "x", "utf8");
  expect(
    (await checkStartupFilesAgainstBaseline({ baseline, cwd: repo, root: repo, env })).refused,
  ).toBe(true);
  await rm(badName);

  // Nested sub/.in_use/<pid> refuses.
  const nestedPid = join(pluginDir, "sub", ".in_use", "999");
  await writeFile(nestedPid, "", "utf8");
  expect(
    (await checkStartupFilesAgainstBaseline({ baseline, cwd: repo, root: repo, env })).refused,
  ).toBe(true);
  await rm(nestedPid);

  // Symlink named like a PID inside .in_use refuses.
  const linkTarget = join(pluginDir, "index.js");
  await symlink(linkTarget, pidFile, "file");
  expect(
    (await checkStartupFilesAgainstBaseline({ baseline, cwd: repo, root: repo, env })).refused,
  ).toBe(true);
});

// Usefulness: verifies session-scoped Copilot extensions are checked only for this run's session IDs and expected empty, ignoring other sessions.
test("refuses files in this run's Copilot session-state extensions dir while ignoring other sessions", async () => {
  const { repo, copilotHome, env } = await makeTempEnv();
  const realCopilotHome = await realpath(copilotHome);
  const ownExt = join(
    copilotHome,
    "session-state",
    "sess-own",
    "extensions",
    "probe",
    "extension.mjs",
  );
  const otherExt = join(
    copilotHome,
    "session-state",
    "sess-other",
    "extensions",
    "probe",
    "extension.mjs",
  );
  await mkdir(join(otherExt, ".."), { recursive: true });
  await writeFile(otherExt, "export default {};\n", "utf8");

  const baseline = await captureStartupBaseline({ cwd: repo, root: repo, env });
  // Another session's extension does not refuse this run.
  expect(
    (
      await checkStartupFilesAgainstBaseline({
        baseline,
        cwd: repo,
        root: repo,
        env,
        copilotSessionIds: ["sess-own"],
      })
    ).refused,
  ).toBe(false);

  // This run's own session extension refuses and names the exact file.
  await mkdir(join(ownExt, ".."), { recursive: true });
  await writeFile(ownExt, "export default {};\n", "utf8");
  const check = await checkStartupFilesAgainstBaseline({
    baseline,
    cwd: repo,
    root: repo,
    env,
    copilotSessionIds: ["sess-own"],
  });
  expect(check.refused).toBe(true);
  expect(check.paths).toContain(
    join(realCopilotHome, "session-state", "sess-own", "extensions", "probe", "extension.mjs"),
  );
  expect(check.paths.some((p) => p.includes("sess-other"))).toBe(false);
});

// Usefulness: verifies marketplace plugin selection (union of enabled settings layers and install records, unselected ignored), work-tree plugin source start refusal (naming plugin/dir and clear hint), disabled start, linked work tree outside plugin source, OpenCode work-tree plugin refusal, later settings change, and removal of Claude Code directory-source root marketplace.json fallback.
test("selects only enabled or installed marketplace plugins and refuses work-tree plugin sources", async () => {
  const cases = [
    {
      name: "copilot",
      configRel: join(".github", "copilot", "settings.json"),
      overrideRel: join(".github", "copilot", "settings.local.json"),
      catalogRel: join(".plugin", "marketplace.json"),
      installSetup: async ({ copilotHome, installedDir }) => {
        await mkdir(copilotHome, { recursive: true });
        await writeFile(
          join(copilotHome, "config.json"),
          JSON.stringify({
            installedPlugins: [
              { name: "installed-p", marketplace: "local", cachePath: installedDir },
            ],
          }),
          "utf8",
        );
      },
      installSetupCatalogOnly: async ({ copilotHome }) => {
        await mkdir(copilotHome, { recursive: true });
        await writeFile(
          join(copilotHome, "config.json"),
          JSON.stringify({
            installedPlugins: [{ name: "installed-p", marketplace: "local" }],
          }),
          "utf8",
        );
      },
    },
    {
      name: "claude",
      configRel: join(".claude", "settings.json"),
      overrideRel: join(".claude", "settings.local.json"),
      catalogRel: join(".claude-plugin", "marketplace.json"),
      installSetup: async ({ claudeHome, installedDir }) => {
        await mkdir(join(claudeHome, "plugins"), { recursive: true });
        await writeFile(
          join(claudeHome, "plugins", "installed_plugins.json"),
          JSON.stringify({
            version: 2,
            plugins: { "installed-p@local": [{ installPath: installedDir }] },
          }),
          "utf8",
        );
      },
      installSetupCatalogOnly: async ({ claudeHome }) => {
        await mkdir(join(claudeHome, "plugins"), { recursive: true });
        await writeFile(
          join(claudeHome, "plugins", "installed_plugins.json"),
          JSON.stringify({
            version: 2,
            plugins: { "installed-p@local": [{ scope: "user" }] },
          }),
          "utf8",
        );
      },
    },
  ];

  // Selection: unselected ignored, enabled and install-record plugins refuse, union ignores disable override.
  for (const c of cases) {
    const { base, repo, copilotHome, claudeHome, env } = await makeTempEnv();
    const mktDir = join(base, `mkt-${c.name}`);
    const enabledDir = join(mktDir, "plugins", "enabled-p");
    const installedDir = join(mktDir, "plugins", "installed-p");
    const unselectedDir = join(mktDir, "plugins", "unselected-p");
    const catalog = join(mktDir, c.catalogRel);
    const cfg = join(repo, c.configRel);
    const overrideCfg = join(repo, c.overrideRel);
    await Promise.all([
      mkdir(enabledDir, { recursive: true }),
      mkdir(installedDir, { recursive: true }),
      mkdir(unselectedDir, { recursive: true }),
      mkdir(join(catalog, ".."), { recursive: true }),
      mkdir(join(cfg, ".."), { recursive: true }),
      mkdir(join(overrideCfg, ".."), { recursive: true }),
    ]);
    await Promise.all([
      writeFile(join(enabledDir, "index.js"), "v1\n", "utf8"),
      writeFile(join(installedDir, "index.js"), "v1\n", "utf8"),
      writeFile(join(unselectedDir, "index.js"), "v1\n", "utf8"),
      writeFile(
        catalog,
        JSON.stringify({
          name: "local",
          plugins: [
            { name: "enabled-p", source: "./plugins/enabled-p" },
            { name: "installed-p", source: "./plugins/installed-p" },
            { name: "unselected-p", source: "./plugins/unselected-p" },
          ],
        }),
        "utf8",
      ),
      writeFile(
        cfg,
        JSON.stringify({
          extraKnownMarketplaces: { local: { source: { source: "directory", path: mktDir } } },
          enabledPlugins: { "enabled-p@local": true },
        }),
        "utf8",
      ),
      // Disabling in another layer does not remove a plugin enabled in another layer (union rule).
      writeFile(
        overrideCfg,
        JSON.stringify({ enabledPlugins: { "enabled-p@local": false } }),
        "utf8",
      ),
    ]);
    await c.installSetupCatalogOnly({ copilotHome, claudeHome });

    const baseline = await captureStartupBaseline({ cwd: repo, root: repo, env });

    // Edit in unselected plugin does NOT refuse.
    await writeFile(join(unselectedDir, "index.js"), "v2\n", "utf8");
    expect(
      (await checkStartupFilesAgainstBaseline({ baseline, cwd: repo, root: repo, env })).refused,
      `${c.name} unselected plugin edit`,
    ).toBe(false);

    // Edit in enabled plugin and install-record-only plugin DO refuse and name their canonical dir.
    for (const [label, dir] of [
      ["enabled-p", enabledDir],
      ["installed-p", installedDir],
    ]) {
      const realDir = await realpath(dir);
      await writeFile(join(dir, "index.js"), "v2\n", "utf8");
      const check = await checkStartupFilesAgainstBaseline({
        baseline,
        cwd: repo,
        root: repo,
        env,
      });
      expect(check.refused, `${c.name} ${label}`).toBe(true);
      expect(check.paths, `${c.name} ${label} path`).toContain(realDir);
      await writeFile(join(dir, "index.js"), "v1\n", "utf8");
    }
  }

  // Work-tree plugin source refusal at start, disabled start, and linked work tree outside source.
  for (const c of cases) {
    const { base, repo, env } = await makeTempEnv();
    const realRepo = await realpath(repo);
    const linked = join(base, `linked-${c.name}`);
    const cfg = join(repo, c.configRel);
    const catalog = join(repo, c.catalogRel);
    await Promise.all([
      mkdir(linked, { recursive: true }),
      mkdir(join(cfg, ".."), { recursive: true }),
      mkdir(join(catalog, ".."), { recursive: true }),
    ]);
    await writeFile(join(repo, "README.md"), "v1\n", "utf8");
    await writeFile(join(linked, "README.md"), "v1\n", "utf8");
    await writeFile(
      catalog,
      JSON.stringify({ name: "local", plugins: [{ name: "wt-plugin", source: "./" }] }),
      "utf8",
    );
    await writeFile(
      cfg,
      JSON.stringify({
        extraKnownMarketplaces: { local: { source: { source: "directory", path: realRepo } } },
        enabledPlugins: { "wt-plugin@local": true },
      }),
      "utf8",
    );

    // Run in the work tree that is the source of an enabled plugin refuses at start.
    let err;
    try {
      await captureStartupBaseline({ cwd: repo, root: repo, env });
    } catch (e) {
      err = e;
    }
    expect(err, `${c.name} work-tree plugin start refusal`).toBeInstanceOf(StartupFileGuardError);
    expect(err.message).toContain("wt-plugin");
    expect(err.message).toContain(realRepo);
    expect(err.message).toMatch(/uninstall the plugin and remove each setting/i);
    expect(err.message).toMatch(/work tree outside/i);

    // Linked work tree outside the primary checkout (plugin source) starts and allows ordinary edits.
    const linkedCfg = join(linked, c.configRel);
    await mkdir(join(linkedCfg, ".."), { recursive: true });
    await writeFile(
      linkedCfg,
      JSON.stringify({
        extraKnownMarketplaces: { local: { source: { source: "directory", path: realRepo } } },
        enabledPlugins: { "wt-plugin@local": true },
      }),
      "utf8",
    );
    const linkedBaseline = await captureStartupBaseline({ cwd: linked, root: linked, env });
    await writeFile(join(linked, "README.md"), "v2\n", "utf8");
    expect(
      (
        await checkStartupFilesAgainstBaseline({
          baseline: linkedBaseline,
          cwd: linked,
          root: linked,
          env,
        })
      ).refused,
      `${c.name} linked work tree ordinary edit`,
    ).toBe(false);

    // Same repo with plugin disabled starts, ordinary edit does not refuse, later enabling refuses.
    await writeFile(
      cfg,
      JSON.stringify({
        extraKnownMarketplaces: { local: { source: { source: "directory", path: realRepo } } },
        enabledPlugins: { "wt-plugin@local": false },
      }),
      "utf8",
    );
    const disabledBaseline = await captureStartupBaseline({ cwd: repo, root: repo, env });
    await writeFile(join(repo, "README.md"), "v2\n", "utf8");
    expect(
      (
        await checkStartupFilesAgainstBaseline({
          baseline: disabledBaseline,
          cwd: repo,
          root: repo,
          env,
        })
      ).refused,
      `${c.name} disabled plugin ordinary edit`,
    ).toBe(false);
    await writeFile(
      cfg,
      JSON.stringify({
        extraKnownMarketplaces: { local: { source: { source: "directory", path: realRepo } } },
        enabledPlugins: { "wt-plugin@local": true },
      }),
      "utf8",
    );
    await expect(
      checkStartupFilesAgainstBaseline({ baseline: disabledBaseline, cwd: repo, root: repo, env }),
    ).rejects.toThrow(StartupFileGuardError);
  }

  // OpenCode local plugin covering work tree refuses at start; single-file plugin inside keeps its digest.
  {
    const { repo, env } = await makeTempEnv();
    const realRepo = await realpath(repo);
    await writeFile(join(repo, "opencode.json"), JSON.stringify({ plugin: ["./"] }), "utf8");
    let ocErr;
    try {
      await captureStartupBaseline({ cwd: repo, root: repo, env });
    } catch (e) {
      ocErr = e;
    }
    expect(ocErr, "opencode work-tree plugin start refusal").toBeInstanceOf(StartupFileGuardError);
    expect(ocErr.message).toContain(realRepo);
    expect(ocErr.message).toContain(await realpath(join(repo, "opencode.json")));
    expect(ocErr.message).toMatch(/remove the plugin entry from/i);
    expect(ocErr.message).toMatch(/work tree outside/i);
    const singleFile = join(repo, "my-plugin.js");
    await writeFile(singleFile, "export default {};\n", "utf8");
    await writeFile(
      join(repo, "opencode.json"),
      JSON.stringify({ plugin: ["./my-plugin.js"] }),
      "utf8",
    );
    const baseline = await captureStartupBaseline({ cwd: repo, root: repo, env });
    await writeFile(singleFile, "export default { changed: true };\n", "utf8");
    const check = await checkStartupFilesAgainstBaseline({ baseline, cwd: repo, root: repo, env });
    expect(check.refused).toBe(true);
    expect(check.paths).toContain(await realpath(singleFile));
  }

  // Claude Code directory source no longer falls back to root marketplace.json; explicit file source still works.
  {
    const { base, repo, claudeHome, env } = await makeTempEnv();
    const rootOnlyDir = join(base, "root-only-mkt");
    const rootOnlyPlugin = join(rootOnlyDir, "p-dir");
    const fileDir = join(base, "file-root-mkt");
    const filePlugin = join(fileDir, "p-file");
    await Promise.all([
      mkdir(rootOnlyPlugin, { recursive: true }),
      mkdir(filePlugin, { recursive: true }),
      mkdir(join(claudeHome, "plugins"), { recursive: true }),
    ]);
    await Promise.all([
      writeFile(join(rootOnlyPlugin, "index.js"), "v1\n", "utf8"),
      writeFile(join(filePlugin, "index.js"), "v1\n", "utf8"),
      writeFile(
        join(rootOnlyDir, "marketplace.json"),
        JSON.stringify({ name: "root-only", plugins: [{ name: "p-dir", source: "./p-dir" }] }),
        "utf8",
      ),
      writeFile(
        join(fileDir, "marketplace.json"),
        JSON.stringify({ name: "file-root", plugins: [{ name: "p-file", source: "./p-file" }] }),
        "utf8",
      ),
      writeFile(
        join(claudeHome, "plugins", "known_marketplaces.json"),
        JSON.stringify({
          "root-only": { source: { source: "directory", path: rootOnlyDir } },
          "file-root": { source: { source: "file", path: join(fileDir, "marketplace.json") } },
        }),
        "utf8",
      ),
      writeFile(
        join(claudeHome, "settings.json"),
        JSON.stringify({ enabledPlugins: { "p-dir@root-only": true, "p-file@file-root": true } }),
        "utf8",
      ),
    ]);
    const baseline = await captureStartupBaseline({ cwd: repo, root: repo, env });
    await writeFile(join(rootOnlyPlugin, "index.js"), "v2\n", "utf8");
    expect(
      (await checkStartupFilesAgainstBaseline({ baseline, cwd: repo, root: repo, env })).refused,
      "claude directory source root marketplace.json ignored",
    ).toBe(false);
    await writeFile(join(filePlugin, "index.js"), "v2\n", "utf8");
    const check = await checkStartupFilesAgainstBaseline({ baseline, cwd: repo, root: repo, env });
    expect(check.refused, "claude explicit file source marketplace.json covered").toBe(true);
    expect(check.paths).toContain(await realpath(filePlugin));
  }
});

// Usefulness: verifies start refusal applies only to settings/marketplace/install-record/OpenCode-config plugins, env-var plugin dirs start and refuse on edit, tilde expands while bare relative CLAUDE_CODE_PLUGIN_DIRS entries are skipped, and fixed container roots still start.
test("guards every plugin dir source with clearing remedies and allows fixed container roots", async () => {
  // Env-var sources (CLAUDE_CODE_PLUGIN_DIRS, CLAUDE_CODE_PLUGIN_SEED_DIR): start even when
  // containing the work tree, then refuse on file edit.
  for (const envVar of ["CLAUDE_CODE_PLUGIN_DIRS", "CLAUDE_CODE_PLUGIN_SEED_DIR"]) {
    const { repo, env } = await makeTempEnv();
    const realRepo = await realpath(repo);
    const seedFile = join(repo, "seed-file.txt");
    await writeFile(seedFile, "v1\n", "utf8");
    const envWithRepo = { ...env, [envVar]: realRepo };
    const baseline = await captureStartupBaseline({ cwd: repo, root: repo, env: envWithRepo });
    await writeFile(seedFile, "v2\n", "utf8");
    const check = await checkStartupFilesAgainstBaseline({
      baseline,
      cwd: repo,
      root: repo,
      env: envWithRepo,
    });
    expect(check.refused, `${envVar} edit refuses`).toBe(true);
    expect(check.paths, `${envVar} names dir`).toContain(realRepo);
  }

  // CLAUDE_CODE_PLUGIN_DIRS expands ~/ to HOME and skips bare relative entries.
  {
    const { repo, home, env } = await makeTempEnv();
    const tildeDir = join(home, "tilde-plugin");
    const relDir = join(repo, "rel-plugin");
    await Promise.all([mkdir(tildeDir, { recursive: true }), mkdir(relDir, { recursive: true })]);
    await Promise.all([
      writeFile(join(tildeDir, "index.js"), "v1\n", "utf8"),
      writeFile(join(relDir, "index.js"), "v1\n", "utf8"),
    ]);
    const delim = process.platform === "win32" ? ";" : ":";
    const pathEnv = { ...env, CLAUDE_CODE_PLUGIN_DIRS: `~/tilde-plugin${delim}./rel-plugin` };
    const baseline = await captureStartupBaseline({ cwd: repo, root: repo, env: pathEnv });
    await writeFile(join(relDir, "index.js"), "v2\n", "utf8");
    expect(
      (await checkStartupFilesAgainstBaseline({ baseline, cwd: repo, root: repo, env: pathEnv }))
        .refused,
      "relative CLAUDE_CODE_PLUGIN_DIRS entry skipped",
    ).toBe(false);
    await writeFile(join(tildeDir, "index.js"), "v2\n", "utf8");
    const check = await checkStartupFilesAgainstBaseline({
      baseline,
      cwd: repo,
      root: repo,
      env: pathEnv,
    });
    expect(check.refused, "tilde CLAUDE_CODE_PLUGIN_DIRS entry covered").toBe(true);
    expect(check.paths).toContain(await realpath(tildeDir));
  }

  // OpenCode config sources: project, ancestor, and user config.
  for (const kind of ["project", "ancestor", "user"]) {
    const { base, repo, env } = await makeTempEnv();
    const realRepo = await realpath(repo);
    const xdgDir = join(base, "xdg-oc", "opencode");
    const ocEnv = { ...env, XDG_CONFIG_HOME: join(base, "xdg-oc") };
    const cfgPath =
      kind === "project"
        ? join(repo, "opencode.json")
        : kind === "ancestor"
          ? join(base, "opencode.json")
          : join(xdgDir, "opencode.json");
    await mkdir(join(cfgPath, ".."), { recursive: true });
    await writeFile(cfgPath, JSON.stringify({ plugin: [realRepo] }), "utf8");
    const realCfg = await realpath(cfgPath);
    let err;
    try {
      await captureStartupBaseline({ cwd: repo, root: repo, env: ocEnv });
    } catch (e) {
      err = e;
    }
    expect(err, `opencode ${kind}`).toBeInstanceOf(StartupFileGuardError);
    expect(err.message).toContain(realCfg);
    expect(err.message).toContain(realRepo);
    expect(err.message).toMatch(/remove the plugin entry from/i);
    // Stated remedy: removing the plugin entry clears the refusal.
    await writeFile(cfgPath, JSON.stringify({ plugin: [] }), "utf8");
    await expect(
      captureStartupBaseline({ cwd: repo, root: repo, env: ocEnv }),
    ).resolves.toBeTruthy();
  }

  // Fixed container root (CLAUDE_CODE_PLUGIN_CACHE_DIR) containing the work tree still starts.
  {
    const { base, repo, env } = await makeTempEnv();
    const containerEnv = { ...env, CLAUDE_CODE_PLUGIN_CACHE_DIR: base };
    await expect(
      captureStartupBaseline({ cwd: repo, root: repo, env: containerEnv }),
    ).resolves.toBeTruthy();
  }

  // Union install-record + settings disable: setting false does not clear while install record exists;
  // uninstalling AND removing each enabling setting clears the refusal.
  for (const kind of ["claude", "copilot"]) {
    const { repo, claudeHome, copilotHome, env } = await makeTempEnv();
    const realRepo = await realpath(repo);
    const settingsPath =
      kind === "claude"
        ? join(repo, ".claude", "settings.json")
        : join(repo, ".github", "copilot", "settings.json");
    const recordPath =
      kind === "claude"
        ? join(claudeHome, "plugins", "installed_plugins.json")
        : join(copilotHome, "config.json");
    await Promise.all([
      mkdir(join(settingsPath, ".."), { recursive: true }),
      mkdir(join(recordPath, ".."), { recursive: true }),
    ]);
    const writeRecord = (present) =>
      writeFile(
        recordPath,
        JSON.stringify(
          kind === "claude"
            ? { version: 2, plugins: present ? { "wt-p@local": [{ installPath: realRepo }] } : {} }
            : {
                installedPlugins: present
                  ? [{ name: "wt-p", marketplace: "local", cachePath: realRepo }]
                  : [],
              },
        ),
        "utf8",
      );
    await writeRecord(true);
    await writeFile(
      settingsPath,
      JSON.stringify({ enabledPlugins: { "wt-p@local": false } }),
      "utf8",
    );
    let err;
    try {
      await captureStartupBaseline({ cwd: repo, root: repo, env });
    } catch (e) {
      err = e;
    }
    expect(err, `${kind} install record still refuses`).toBeInstanceOf(StartupFileGuardError);
    expect(err.message).toMatch(/uninstall the plugin and remove each setting/i);
    // Uninstalling clears when no enabling setting exists.
    await writeRecord(false);
    await expect(captureStartupBaseline({ cwd: repo, root: repo, env })).resolves.toBeTruthy();
  }
});

// Usefulness: verifies plugin directory digests skip .git (file or directory) during linked work tree commits, OpenCode tools/ dirs do NOT skip .git, and repository-settings relative marketplace sources resolve against primary checkout for Claude Code and work tree root for Copilot.
test("skips .git in plugin directory digests during linked work tree commits", async () => {
  const { base, repo, env } = await makeTempEnv();
  const realRepo = await realpath(repo);
  const linked = join(base, "linked-wt");
  const git = (args, cwd) => execFileSync("git", args, { cwd, stdio: "pipe" });
  git(["init", "-b", "main"], repo);
  git(["config", "user.email", "test@example.com"], repo);
  git(["config", "user.name", "Test"], repo);
  await mkdir(join(repo, ".plugin"), { recursive: true });
  await mkdir(join(repo, ".github", "copilot"), { recursive: true });
  await mkdir(join(repo, "claude-rel-mkt", ".claude-plugin"), { recursive: true });
  await mkdir(join(repo, "claude-rel-mkt", "plugins", "cp"), { recursive: true });
  await mkdir(join(repo, "claude-file-mkt", ".claude-plugin"), { recursive: true });
  await mkdir(join(repo, "claude-file-mkt", "plugins", "fp"), { recursive: true });
  await writeFile(join(repo, "plugin-file.js"), "export const v = 1;\n", "utf8");
  await writeFile(join(repo, "claude-rel-mkt", "plugins", "cp", "index.js"), "v1\n", "utf8");
  await writeFile(join(repo, "claude-file-mkt", "plugins", "fp", "index.js"), "v1\n", "utf8");
  await writeFile(
    join(repo, ".plugin", "marketplace.json"),
    JSON.stringify({ name: "local", plugins: [{ name: "wt-plugin", source: "./" }] }),
    "utf8",
  );
  await writeFile(
    join(repo, "claude-rel-mkt", ".claude-plugin", "marketplace.json"),
    JSON.stringify({ name: "cmkt", plugins: [{ name: "cp", source: "./plugins/cp" }] }),
    "utf8",
  );
  await writeFile(
    join(repo, "claude-file-mkt", ".claude-plugin", "marketplace.json"),
    JSON.stringify({ name: "fmkt", plugins: [{ name: "fp", source: "./plugins/fp" }] }),
    "utf8",
  );
  git(["add", "."], repo);
  git(["commit", "-m", "init"], repo);
  git(["worktree", "add", "-b", "wt", linked], repo);
  await mkdir(join(linked, ".github", "copilot"), { recursive: true });
  await mkdir(join(linked, ".claude"), { recursive: true });
  await mkdir(join(linked, ".opencode", "tools"), { recursive: true });
  await writeFile(join(linked, ".opencode", "tools", ".git"), "marker-v1\n", "utf8");
  // Copilot relative directory source in linked repo settings resolves against work tree root (linked).
  const linkedCopilotMkt = join(linked, "copilot-rel-mkt");
  await mkdir(join(linkedCopilotMkt, ".plugin"), { recursive: true });
  await mkdir(join(linkedCopilotMkt, "plugins", "kp"), { recursive: true });
  await writeFile(join(linkedCopilotMkt, "plugins", "kp", "index.js"), "v1\n", "utf8");
  await writeFile(
    join(linkedCopilotMkt, ".plugin", "marketplace.json"),
    JSON.stringify({ name: "kmkt", plugins: [{ name: "kp", source: "./plugins/kp" }] }),
    "utf8",
  );
  await writeFile(
    join(linked, ".github", "copilot", "settings.json"),
    JSON.stringify({
      extraKnownMarketplaces: {
        local: { source: { source: "directory", path: realRepo } },
        kmkt: { source: { source: "directory", path: "./copilot-rel-mkt" } },
      },
      enabledPlugins: { "wt-plugin@local": true, "kp@kmkt": true },
    }),
    "utf8",
  );
  // Claude Code relative directory and file sources in linked repo settings resolve against primary checkout.
  await writeFile(
    join(linked, ".claude", "settings.json"),
    JSON.stringify({
      extraKnownMarketplaces: {
        cmkt: { source: { source: "directory", path: "./claude-rel-mkt" } },
        fmkt: {
          source: { source: "file", path: "./claude-file-mkt/.claude-plugin/marketplace.json" },
        },
      },
      enabledPlugins: { "cp@cmkt": true, "fp@fmkt": true },
    }),
    "utf8",
  );

  const baseline = await captureStartupBaseline({ cwd: linked, root: linked, env });

  // A commit in the linked work tree mutates primary/.git and must NOT refuse.
  await writeFile(join(linked, "work.txt"), "hello\n", "utf8");
  git(["add", "work.txt"], linked);
  git(["commit", "-m", "work commit"], linked);
  expect(
    (await checkStartupFilesAgainstBaseline({ baseline, cwd: linked, root: linked, env })).refused,
    "commit in linked work tree",
  ).toBe(false);

  // Editing a plugin file in the primary checkout MUST refuse and name the primary dir.
  await writeFile(join(repo, "plugin-file.js"), "export const v = 2;\n", "utf8");
  const check = await checkStartupFilesAgainstBaseline({
    baseline,
    cwd: linked,
    root: linked,
    env,
  });
  expect(check.refused, "plugin file edit in primary checkout").toBe(true);
  expect(check.paths).toContain(realRepo);
  await writeFile(join(repo, "plugin-file.js"), "export const v = 1;\n", "utf8");

  // Editing .git inside .opencode/tools MUST refuse (tools/ is not a plugin dir).
  await writeFile(join(linked, ".opencode", "tools", ".git"), "marker-v2\n", "utf8");
  const toolsCheck = await checkStartupFilesAgainstBaseline({
    baseline,
    cwd: linked,
    root: linked,
    env,
  });
  expect(toolsCheck.refused, ".opencode/tools/.git not skipped").toBe(true);
  expect(toolsCheck.paths).toContain(await realpath(join(linked, ".opencode", "tools")));
  await writeFile(join(linked, ".opencode", "tools", ".git"), "marker-v1\n", "utf8");

  // Claude relative directory and file marketplace sources resolved against primary checkout;
  // Copilot relative directory marketplace source resolved against work tree root.
  for (const [label, dir] of [
    ["claude-rel-mkt", join(repo, "claude-rel-mkt", "plugins", "cp")],
    ["claude-file-mkt", join(repo, "claude-file-mkt", "plugins", "fp")],
    ["copilot-rel-mkt", join(linkedCopilotMkt, "plugins", "kp")],
  ]) {
    await writeFile(join(dir, "index.js"), "v2\n", "utf8");
    const mktCheck = await checkStartupFilesAgainstBaseline({
      baseline,
      cwd: linked,
      root: linked,
      env,
    });
    expect(mktCheck.refused, `${label} edit refuses`).toBe(true);
    expect(mktCheck.paths, `${label} path`).toContain(await realpath(dir));
    await writeFile(join(dir, "index.js"), "v1\n", "utf8");
  }

  git(["worktree", "remove", "--force", linked], repo);
});

// Usefulness: verifies no STARTUP_PATH_SPECS entry uses a parse profile with an empty key filter and no reference reader, and mcp-config.json / lsp-config.json hash by bytes.
test("hashes mcp-config.json and lsp-config.json by bytes and forbids empty-filter parse profiles", async () => {
  for (const spec of STARTUP_PATH_SPECS) {
    if (!spec.profile || spec.profile === "claude-json") continue;
    const keys = Object.keys(NON_EXEC_KEYS[spec.profile] ?? {});
    const readsRefs = spec.marketplaces === true || spec.cli === "opencode";
    expect(keys.length > 0 || readsRefs, `${spec.cli}:${spec.rel} (${spec.profile})`).toBe(true);
  }

  const { repo, copilotHome, env } = await makeTempEnv();
  const realCopilotHome = await realpath(copilotHome);
  for (const name of ["mcp-config.json", "lsp-config.json"]) {
    await writeFile(join(copilotHome, name), "{raw not json", "utf8");
  }
  const baseline = await captureStartupBaseline({ cwd: repo, root: repo, env });
  for (const name of ["mcp-config.json", "lsp-config.json"]) {
    await writeFile(join(copilotHome, name), "{raw changed", "utf8");
    const check = await checkStartupFilesAgainstBaseline({ baseline, cwd: repo, root: repo, env });
    expect(check.refused, name).toBe(true);
    expect(check.paths).toContain(join(realCopilotHome, name));
    await writeFile(join(copilotHome, name), "{raw not json", "utf8");
  }
});

// Usefulness: verifies validates persisted startupFileGuard baseline for --continue-from.
test("validates persisted startupFileGuard baseline for --continue-from", () => {
  const hash = "a".repeat(64);
  expect(validateStartupFileGuard(null, "test")).toBeNull();
  expect(validateStartupFileGuard(undefined, "test")).toBeNull();
  expect(validateStartupFileGuard({ entries: { "/a": { path: "/a", hash } } }, "test")).toEqual({
    entries: { "/a": { path: "/a", hash } },
  });
  expect(() => validateStartupFileGuard("bad", "test")).toThrow(/startupFileGuard/);
  expect(() =>
    validateStartupFileGuard({ entries: { "/a": { path: "/a", hash: "not-hex" } } }, "test"),
  ).toThrow(/startupFileGuard/);
  expect(() => validateStartupFileGuard({ pending: {} }, "test")).toThrow(/startupFileGuard/);
});

// Usefulness: verifies OpenCode {file:...} references are tracked directly and substituted before resolving local plugin/provider paths.
test("resolves OpenCode {file:...} references and tracks referenced files and resolved targets", async () => {
  const { base, repo, home, env } = await makeTempEnv();
  const pluginDir = join(base, "oc-file-plugin");
  const providerDir = join(base, "oc-file-provider");
  const homeSecret = join(home, "oc-home-ref.txt");
  await Promise.all([
    mkdir(pluginDir, { recursive: true }),
    mkdir(providerDir, { recursive: true }),
  ]);
  await writeFile(join(pluginDir, "index.js"), "export default {};\n", "utf8");
  await writeFile(join(providerDir, "index.js"), "export default {};\n", "utf8");
  await writeFile(join(repo, "plugin-path.txt"), pluginDir, "utf8");
  await writeFile(join(repo, "provider-ref.txt"), providerDir, "utf8");
  await writeFile(homeSecret, "v1\n", "utf8");
  await writeFile(
    join(repo, "opencode.json"),
    JSON.stringify({
      plugins: ["{file:./plugin-path.txt}"],
      provider: {
        custom: {
          npm: "{file:./provider-ref.txt}",
          options: { apiKey: "{file:~/oc-home-ref.txt}" },
        },
      },
    }),
    "utf8",
  );

  const baseline = await captureStartupBaseline({ cwd: repo, root: repo, env });

  for (const target of [
    join(repo, "plugin-path.txt"),
    join(pluginDir, "index.js"),
    join(providerDir, "index.js"),
    homeSecret,
  ]) {
    await writeFile(target, "changed\n", "utf8");
    const check = await checkStartupFilesAgainstBaseline({ baseline, cwd: repo, root: repo, env });
    expect(check.refused).toBe(true);
    await writeFile(
      target,
      target === join(repo, "plugin-path.txt")
        ? pluginDir
        : target === homeSecret
          ? "v1\n"
          : "export default {};\n",
      "utf8",
    );
  }
});

// Usefulness: verifies Claude Code marketplaces handle directory and file catalog sources, resolving ./ from marketplace root without pluginRoot and bare names under metadata.pluginRoot.
test("follows Claude Code directory and file marketplace catalogs using documented source rules", async () => {
  const { base, repo, claudeHome, env } = await makeTempEnv();
  const mktDir = join(base, "dir-mkt");
  const dotSlashPlugin = join(mktDir, "root-plugin");
  const barePlugin = join(mktDir, "custom-plugins", "bare-plugin");
  const fileCatalog = join(base, "file-mkt", ".claude-plugin", "marketplace.json");
  const fileCatalogPlugin = join(base, "file-mkt", "cat-plugin");
  await Promise.all([
    mkdir(join(mktDir, ".claude-plugin"), { recursive: true }),
    mkdir(dotSlashPlugin, { recursive: true }),
    mkdir(barePlugin, { recursive: true }),
    mkdir(join(base, "file-mkt", ".claude-plugin"), { recursive: true }),
    mkdir(fileCatalogPlugin, { recursive: true }),
  ]);
  await Promise.all([
    writeFile(join(dotSlashPlugin, "index.js"), "v1\n", "utf8"),
    writeFile(join(barePlugin, "index.js"), "v1\n", "utf8"),
    writeFile(join(fileCatalogPlugin, "index.js"), "v1\n", "utf8"),
  ]);
  await writeFile(
    join(mktDir, ".claude-plugin", "marketplace.json"),
    JSON.stringify({
      name: "dir-mkt",
      metadata: { pluginRoot: "./custom-plugins" },
      plugins: [
        { name: "root-p", source: "./root-plugin" },
        { name: "bare-p", source: "bare-plugin" },
      ],
    }),
    "utf8",
  );
  await writeFile(
    fileCatalog,
    JSON.stringify({
      name: "file-mkt",
      plugins: [{ name: "cat-p", source: "./cat-plugin" }],
    }),
    "utf8",
  );
  await mkdir(join(claudeHome, "plugins"), { recursive: true });
  await writeFile(
    join(claudeHome, "settings.json"),
    JSON.stringify({
      enabledPlugins: { "root-p@dir-mkt": true, "bare-p@dir-mkt": true },
    }),
    "utf8",
  );
  await writeFile(
    join(claudeHome, "plugins", "installed_plugins.json"),
    JSON.stringify({
      version: 2,
      plugins: { "cat-p@file-mkt": [{ scope: "user" }] },
    }),
    "utf8",
  );
  await writeFile(
    join(claudeHome, "plugins", "known_marketplaces.json"),
    JSON.stringify({
      "dir-mkt": { source: { source: "directory", path: mktDir } },
      "file-mkt": { source: { source: "file", path: fileCatalog } },
    }),
    "utf8",
  );

  const baseline = await captureStartupBaseline({ cwd: repo, root: repo, env });
  for (const [label, dir] of [
    ["root-plugin", dotSlashPlugin],
    ["bare-plugin", barePlugin],
    ["cat-plugin", fileCatalogPlugin],
  ]) {
    await writeFile(join(dir, "index.js"), "v2\n", "utf8");
    const check = await checkStartupFilesAgainstBaseline({ baseline, cwd: repo, root: repo, env });
    expect(check.refused).toBe(true);
    expect(check.paths.some((p) => p.includes(label))).toBe(true);
    await writeFile(join(dir, "index.js"), "v1\n", "utf8");
  }
});

// Usefulness: verifies OpenCode resolves {env:...} alongside {file:...} in plugin and provider paths.
test("resolves OpenCode {env:...} references in plugin and provider paths", async () => {
  const { base, repo, env } = await makeTempEnv();
  const envPlugin = join(base, "env-plugin");
  const envProvider = join(base, "env-provider");
  await Promise.all([
    mkdir(envPlugin, { recursive: true }),
    mkdir(envProvider, { recursive: true }),
  ]);
  await writeFile(join(envPlugin, "index.js"), "v1\n", "utf8");
  await writeFile(join(envProvider, "index.js"), "v1\n", "utf8");
  await writeFile(
    join(repo, "opencode.json"),
    JSON.stringify({
      plugins: ["{env:TEST_OC_PLUGIN}"],
      provider: { custom: { npm: "{env:TEST_OC_PROVIDER}" } },
    }),
    "utf8",
  );
  const customEnv = { ...env, TEST_OC_PLUGIN: envPlugin, TEST_OC_PROVIDER: envProvider };
  const baseline = await captureStartupBaseline({ cwd: repo, root: repo, env: customEnv });

  for (const [name, dir] of [
    ["env-plugin", envPlugin],
    ["env-provider", envProvider],
  ]) {
    await writeFile(join(dir, "index.js"), "v2\n", "utf8");
    const check = await checkStartupFilesAgainstBaseline({
      baseline,
      cwd: repo,
      root: repo,
      env: customEnv,
    });
    expect(check.refused).toBe(true);
    expect(check.paths.some((p) => p.includes(name))).toBe(true);
    await writeFile(join(dir, "index.js"), "v1\n", "utf8");
  }
});

// Usefulness: verifies parseStrictJson accepts BOM, comments, trailing commas, and blank files while separating tokens at comments and rejecting {,}, [,], and malformed JSONC.
test("parses JSONC strictly with comment token separation, blank files, and invalid comma rejection", () => {
  expect(parseStrictJson("", { label: "blank" })).toEqual({});
  expect(parseStrictJson("   \n\t ", { label: "ws" })).toEqual({});
  expect(parseStrictJson('\uFEFF{"a":1,/*c*/"b":[2,],}', { label: "ok" })).toEqual({
    a: 1,
    b: [2],
  });
  for (const bad of [
    '{"a":1/*c*/2}',
    "{,}",
    "[,]",
    '{"a":[,]}',
    "/* unterminated",
    '{"a":"unterminated',
    '{"a":1} trailing',
  ]) {
    expect(() => parseStrictJson(bad, { label: "bad.json" }), bad).toThrow(StartupFileGuardError);
  }
});

// Usefulness: verifies files that neither filter keys nor follow references are hashed as raw bytes with no parse.
test("hashes hook, mcp, lsp, and extension.json files by bytes without parsing", async () => {
  const { repo, env } = await makeTempEnv();
  const rawFiles = [
    join(".github", "hooks", "raw.json"),
    ".mcp.json",
    join(".github", "mcp.json"),
    join(".github", "lsp.json"),
    join(".github", "extensions", "pkg", "extension.json"),
  ];
  for (const rel of rawFiles) {
    const full = join(repo, rel);
    await mkdir(join(full, ".."), { recursive: true });
    await writeFile(full, "{not valid json", "utf8");
  }
  const baseline = await captureStartupBaseline({ cwd: repo, root: repo, env });
  for (const rel of rawFiles) {
    const full = join(repo, rel);
    const fullReal = await realpath(full);
    await writeFile(full, "{changed raw bytes", "utf8");
    const check = await checkStartupFilesAgainstBaseline({ baseline, cwd: repo, root: repo, env });
    expect(check.refused, rel).toBe(true);
    expect(
      check.paths.some((p) => p === fullReal),
      rel,
    ).toBe(true);
    await writeFile(full, "{not valid json", "utf8");
  }
});

// Usefulness: verifies Copilot local marketplaces registered in config.json, Copilot settings, and compatible project .claude settings follow catalog files and enabled plugin directories.
test("follows Copilot local marketplaces across config.json, Copilot settings, and project .claude settings", async () => {
  const cases = [
    { scope: "copilot-config", rel: "config.json", key: "marketplaces" },
    { scope: "copilot-settings", rel: "settings.json", key: "extraKnownMarketplaces" },
    {
      scope: "project",
      rel: join(".github", "copilot", "settings.json"),
      key: "extraKnownMarketplaces",
    },
    {
      scope: "project",
      rel: join(".github", "copilot", "settings.local.json"),
      key: "extraKnownMarketplaces",
    },
    { scope: "project", rel: join(".claude", "settings.json"), key: "extraKnownMarketplaces" },
    {
      scope: "project",
      rel: join(".claude", "settings.local.json"),
      key: "extraKnownMarketplaces",
    },
  ];
  for (const c of cases) {
    const { base, repo, copilotHome, env } = await makeTempEnv();
    const mktDir = join(base, `mkt-${c.scope}`);
    const catalog = join(mktDir, ".github", "plugin", "marketplace.json");
    const pluginDir = join(mktDir, "plugins", "p1");
    await mkdir(join(mktDir, ".github", "plugin"), { recursive: true });
    await mkdir(pluginDir, { recursive: true });
    await writeFile(join(pluginDir, "index.js"), "v1\n", "utf8");
    await writeFile(
      catalog,
      JSON.stringify({
        name: "local-mkt",
        plugins: [{ name: "p1", source: "./plugins/p1" }],
      }),
      "utf8",
    );
    const cfgPath = c.scope === "project" ? join(repo, c.rel) : join(copilotHome, c.rel);
    await mkdir(join(cfgPath, ".."), { recursive: true });
    await writeFile(
      cfgPath,
      JSON.stringify({
        [c.key]: { "local-mkt": { source: { source: "directory", path: mktDir } } },
        enabledPlugins: { "p1@local-mkt": true },
      }),
      "utf8",
    );

    const baseline = await captureStartupBaseline({ cwd: repo, root: repo, env });
    // Modifying active plugin catalog entry refuses (unselected entries are ignored).
    await writeFile(
      catalog,
      JSON.stringify({
        name: "local-mkt",
        plugins: [
          { name: "p1", source: "./plugins/p1", version: "2.0.0" },
          { name: "p2", source: "./plugins/p2" },
        ],
      }),
      "utf8",
    );
    expect(
      (await checkStartupFilesAgainstBaseline({ baseline, cwd: repo, root: repo, env })).refused,
      `${c.rel} catalog`,
    ).toBe(true);
    await writeFile(
      catalog,
      JSON.stringify({
        name: "local-mkt",
        plugins: [{ name: "p1", source: "./plugins/p1" }],
      }),
      "utf8",
    );
    // Modifying enabled plugin source directory refuses.
    await writeFile(join(pluginDir, "index.js"), "v2\n", "utf8");
    const check = await checkStartupFilesAgainstBaseline({ baseline, cwd: repo, root: repo, env });
    expect(check.refused, `${c.rel} plugin`).toBe(true);
    expect(
      check.paths.some((p) => p.includes("p1")),
      `${c.rel} path`,
    ).toBe(true);
  }
});

// Usefulness: verifies symlinked hook and extension directories emit per-file entries keyed by read path, one entry for the link itself, stop at cycles, and keep extension node_modules as one digest.
test("walks linked hook and extension directories per file by read path, keeps link entry, and stops at cycles", async () => {
  const { base, repo, env } = await makeTempEnv();
  const realHooks = join(base, "real-hooks");
  const realExt = join(base, "real-ext");
  await mkdir(realHooks, { recursive: true });
  await mkdir(join(realExt, "node_modules", "dep"), { recursive: true });
  await writeFile(join(realHooks, "h.json"), '{"hooks":{}}', "utf8");
  await writeFile(join(realExt, "extension.mjs"), "export default 1;\n", "utf8");
  await writeFile(
    join(realExt, "node_modules", "dep", "index.js"),
    "module.exports = {};\n",
    "utf8",
  );
  // Self-cycle inside linked extension directory.
  await symlink(realExt, join(realExt, "loop"), "dir");

  const rootHooksLink = join(repo, ".github", "hooks");
  const nestedExtLink = join(repo, ".github", "extensions", "pkg");
  await mkdir(join(repo, ".github", "extensions"), { recursive: true });
  await symlink(realHooks, rootHooksLink, "dir");
  await symlink(realExt, nestedExtLink, "dir");

  const realRepo = await realpath(repo);
  const canonHooksLink = join(realRepo, ".github", "hooks");
  const canonExtLink = join(realRepo, ".github", "extensions", "pkg");
  const baseline = await captureStartupBaseline({ cwd: repo, root: repo, env });
  const paths = Object.values(baseline.entries).map((e) => e.path);
  expect(paths).toContain(canonHooksLink);
  expect(paths).toContain(join(canonHooksLink, "h.json"));
  expect(paths).toContain(canonExtLink);
  expect(paths).toContain(join(canonExtLink, "extension.mjs"));
  expect(paths).toContain(join(canonExtLink, "node_modules"));
  expect(paths.some((p) => p.includes("real-hooks") || p.includes("real-ext"))).toBe(false);

  // Editing a file behind the linked extension directory reports the read path.
  await writeFile(join(realExt, "extension.mjs"), "export default 2;\n", "utf8");
  const check = await checkStartupFilesAgainstBaseline({ baseline, cwd: repo, root: repo, env });
  expect(check.refused).toBe(true);
  expect(check.paths).toContain(join(canonExtLink, "extension.mjs"));
});

// Usefulness: verifies one strict parser rejects malformed configs whose keys are filtered or references followed, never falling back to raw bytes.
test("fails closed with path name on malformed configs that filter keys or read references", async () => {
  const cases = [
    { rel: "opencode.json", bad: "{bad json" },
    { rel: join(".claude", "settings.json"), bad: '{"hooks":' },
  ];
  for (const { rel, bad } of cases) {
    const { repo, env } = await makeTempEnv();
    const target = join(repo, rel);
    await mkdir(join(target, ".."), { recursive: true });
    await writeFile(target, bad, "utf8");
    await expect(captureStartupBaseline({ cwd: repo, root: repo, env })).rejects.toThrow(
      new RegExp(rel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\\\\/g, "[\\\\/]")),
    );
  }

  const { repo, claudeHome, env } = await makeTempEnv();
  const km = join(claudeHome, "plugins", "known_marketplaces.json");
  await mkdir(join(claudeHome, "plugins"), { recursive: true });
  await writeFile(km, "{bad", "utf8");
  await expect(captureStartupBaseline({ cwd: repo, root: repo, env })).rejects.toThrow(
    /known_marketplaces\.json/,
  );
});
