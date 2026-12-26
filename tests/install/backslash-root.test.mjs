import { existsSync } from "node:fs";
import { mkdir, readFile, realpath, symlink } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { afterEach, expect, test } from "vite-plus/test";
import { install } from "../../src/install/installer.mjs";
import { removePath, trackedTempDir } from "../fs-helpers.mjs";
import { populateStore, runInstalledLink } from "./install-helpers.mjs";

const paths = [];
// Only macOS has a root alias for OpenCode. Linux and each other platform with no alias form
// refuse that harness from a backslash root.
const OPENCODE_ALIAS = process.platform === "darwin";
const HARNESSES = ["claude", "codex", ...(OPENCODE_ALIAS ? ["opencode"] : [])];

afterEach(async () => {
  for (const dir of paths.splice(0)) {
    await removePath(dir);
  }
});

function installedHookCommand(settings) {
  return settings.hooks.PreToolUse[0].hooks[0].command;
}

async function expectAliasPlugin(home) {
  if (!OPENCODE_ALIAS) return;
  const plugin = await readFile(join(home, ".config/opencode/plugins/parent-guard.ts"), "utf8");
  expect(plugin).toContain("aliasPath(packageRoot)");
}

// Usefulness: verifies #2323 acceptance. Install exits 0 from an a\b root through an executable link.
test.skipIf(process.platform === "win32")(
  "agent-loop install exits 0 from an a\\b root through an executable link",
  async () => {
    const base = await realpath(await trackedTempDir("agent-loop-backslash-root-", paths));
    const root = join(base, "a\\b");
    await populateStore(root, [], join(root, "node_modules"));
    const { bin } = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
    const link = join(base, "bin", "agent-loop");
    await mkdir(dirname(link), { recursive: true });
    await symlink(join(root, bin["agent-loop"]), link);
    const home = join(base, "home");
    await runInstalledLink(link, ["install", "--harness", HARNESSES.join(","), "--yes"], {
      AGENT_LOOP_HOME: home,
    });
    const settings = JSON.parse(await readFile(join(home, ".claude", "settings.json"), "utf8"));
    expect(installedHookCommand(settings)).toContain("parent-guard.bootstrap.cjs");
    const hooks = JSON.parse(await readFile(join(home, ".codex", "hooks.json"), "utf8"));
    expect(installedHookCommand(hooks)).toContain("parent-guard.bootstrap.cjs");
    await expectAliasPlugin(home);
  },
);

// Usefulness: verifies #2323 double-backslash rendering and the resolve hook in process.
test.skipIf(process.platform === "win32")(
  "a double-backslash root renders bootstrap targets and resolves modules in process",
  async () => {
    const base = await realpath(await trackedTempDir("agent-loop-double-backslash-root-", paths));
    const root = join(base, "node_modules", "@scope", "a\\\\b");
    await populateStore(root);
    const home = join(base, "home");
    await install({ harnesses: HARNESSES, home, packageRoot: root });
    const settings = JSON.parse(await readFile(join(home, ".claude", "settings.json"), "utf8"));
    expect(installedHookCommand(settings)).toContain("parent-guard.bootstrap.cjs");
    const hooks = JSON.parse(await readFile(join(home, ".codex", "hooks.json"), "utf8"));
    expect(installedHookCommand(hooks)).toContain("parent-guard.bootstrap.cjs");
    const skill = await readFile(join(home, ".claude/skills/agent-loop/SKILL.md"), "utf8");
    expect(skill).toContain("cli.bootstrap.cjs");
    await expectAliasPlugin(home);

    const { runBootstrap } = createRequire(import.meta.url)(join(root, "src/lib/bootstrap.cjs"));
    const module = await runBootstrap(join(root, "src/lib/error-message.mjs"));
    expect(typeof module.readableErrorText).toBe("function");
  },
);

// Usefulness: verifies #2323 link roots into a backslash directory render bootstrap targets.
test.skipIf(process.platform === "win32")(
  "a link root that resolves into a backslash directory renders bootstrap targets",
  async () => {
    const base = await realpath(await trackedTempDir("agent-loop-link-backslash-root-", paths));
    const store = join(base, "store", "node_modules", "@scope", "a\\b");
    await populateStore(store);
    const link = join(base, "project", "node_modules", "@andromarces", "agent-loops");
    await mkdir(dirname(link), { recursive: true });
    await symlink(store, link, "dir");
    expect(await realpath(link)).toContain("\\");
    const home = join(base, "home");
    await install({ harnesses: HARNESSES, home, packageRoot: link });
    const settings = JSON.parse(await readFile(join(home, ".claude", "settings.json"), "utf8"));
    expect(installedHookCommand(settings)).toBe(
      `node "${join(link, "src/hook/parent-guard.bootstrap.cjs")}"`,
    );
    const hooks = JSON.parse(await readFile(join(home, ".codex", "hooks.json"), "utf8"));
    expect(installedHookCommand(hooks)).toBe(
      `node "${join(link, "src/hook/parent-guard.bootstrap.cjs")}"`,
    );
    const skill = await readFile(join(home, ".claude/skills/agent-loop/SKILL.md"), "utf8");
    expect(skill).toContain(join(link, "src/cli.bootstrap.cjs"));
    await expectAliasPlugin(home);
  },
);

// Runs `run(base, module)` with `module` loaded from a copied `a\b` root, so its
// `import.meta.url` names that root. `pnpm exec` sets NODE_OPTIONS and NODE_PATH, and a
// forwarding loader in NODE_OPTIONS breaks the bootstrap (ADR 0254), so neither reaches a child.
async function fromBackslashRoot(path, run) {
  const names = ["NODE_OPTIONS", "NODE_PATH"];
  const saved = names.map((name) => process.env[name]);
  for (const name of names) delete process.env[name];
  try {
    const base = await realpath(await trackedTempDir("agent-loop-backslash-spawn-", paths));
    const root = join(base, "a\\b");
    await populateStore(root, [], join(root, "node_modules"));
    const { runBootstrap } = createRequire(import.meta.url)(join(root, "src/lib/bootstrap.cjs"));
    await run(base, await runBootstrap(join(root, path)));
  } finally {
    names.forEach((name, i) => {
      if (saved[i] !== undefined) process.env[name] = saved[i];
    });
  }
}

// Usefulness: verifies #2587 acceptance, the removal helper starts from an a\b root.
test.skipIf(process.platform === "win32")(
  "a turn from an a\\b root leaves no turn directory",
  async () => {
    await fromBackslashRoot("src/lib/turn-tmpdir.mjs", async (base, { withTurnTmpdir }) => {
      let dir;
      await withTurnTmpdir(async (env) => {
        dir = env.TMPDIR;
        expect(existsSync(dir)).toBe(true);
      });
      expect(existsSync(dir)).toBe(false);
    });
  },
);

// Usefulness: verifies #2587 the batch child launch starts the CLI from an a\b root.
test.skipIf(process.platform === "win32")(
  "a batch child from an a\\b root starts the CLI",
  async () => {
    await fromBackslashRoot("src/batch/worker.mjs", async (base, { spawnHeadless }) => {
      const logPath = join(base, "child.log");
      const child = await spawnHeadless({ args: ["--help"], cwd: base, logPath });
      const { exitCode } = await child.done;
      const log = await readFile(logPath, "utf8");
      expect(exitCode, log).toBe(0);
      expect(log).toContain("Usage:");
    });
  },
);
