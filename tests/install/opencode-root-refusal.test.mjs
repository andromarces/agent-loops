// `install` refuses the OpenCode harness for a package root with a backslash on a platform that
// has no alias form for it (#2586). The platform is injected, so the cases run on every host.
import { existsSync } from "node:fs";
import { mkdir, readdir, realpath, symlink } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, vi } from "vite-plus/test";
import { runInstallCommand, runUninstallCommand } from "../../src/install/commands.mjs";
import { install } from "../../src/install/installer.mjs";
import { opencodeRootRefusal } from "../../src/install/targets.mjs";
import { createBarrierTest } from "../barrier-helpers.mjs";
import { restoreAgentLoopHome } from "../env-helpers.mjs";
import { removePath, trackedTempDir } from "../fs-helpers.mjs";
import { PACKAGE_ROOT, populateStore } from "./install-helpers.mjs";

const test = createBarrierTest();

// The numbered prompt reads its answer here instead of from a terminal.
const prompt = vi.hoisted(() => ({ answer: "" }));
vi.mock("node:readline/promises", () => ({
  createInterface: () => ({ question: async () => prompt.answer, close() {} }),
}));

const WINDOWS = process.platform === "win32";
const OTHER_HARNESSES = ["claude", "codex", "copilot", "antigravity", "muse"];
const PLUGIN = ".config/opencode/plugins/parent-guard.ts";
const paths = [];
const originalPath = process.env.PATH;

afterEach(async () => {
  vi.restoreAllMocks();
  process.env.PATH = originalPath;
  restoreAgentLoopHome();
  process.exitCode = 0;
  for (const dir of paths.splice(0)) {
    await removePath(dir);
  }
});

const tempDir = async () => realpath(await trackedTempDir("agent-loop-opencode-refusal-", paths));

// A package root under its own directory. Windows cannot hold a backslash in a name, so there a
// backslash root is the package itself, whose native path holds backslashes.
async function packageRoot(name) {
  if (WINDOWS) return PACKAGE_ROOT;
  const root = join(await tempDir(), name);
  await populateStore(root, [], join(root, "node_modules"));
  return root;
}

// The install home and its otherwise empty parent, which also holds any lock file beside the home.
async function emptyHome() {
  const parent = await tempDir();
  const home = join(parent, "home");
  return { parent, home };
}

function expectRefusalText(text, root) {
  expect(text).toContain(`the package root ${root} or its real path holds a backslash`);
  expect(text).toContain("OpenCode cannot load the plugin from such a root");
  expect(text).toContain("Move the package to a path with no backslash, or select the other");
}

// Usefulness: #2586 refusal, alone or in a list, names root, reason, and ways out, writes nothing.
test.each([[["opencode"]], [[...OTHER_HARNESSES, "opencode"]]])(
  "install of %j refuses a backslash root and writes nothing",
  async (harnesses) => {
    const root = await packageRoot("a\\b");
    const { parent, home } = await emptyHome();
    const error = await install({ harnesses, home, packageRoot: root, platform: "linux" }).then(
      () => null,
      (err) => err,
    );
    expectRefusalText(error?.message, root);
    expect(await readdir(parent)).toEqual([]);
  },
);

// Usefulness: #2586 the command exits 1 for --harness, --dry-run, and the interactive selection.
test.each([
  ["--harness", ["--harness", "claude,opencode", "--yes"]],
  ["--dry-run", ["--harness", "opencode", "--dry-run"]],
  ["interactive selection", []],
])("agent-loop install refuses a backslash root through %s", async (_name, argv) => {
  const root = await packageRoot("a\\b");
  const { parent, home } = await emptyHome();
  process.env.AGENT_LOOP_HOME = home;
  process.env.PATH = parent;
  prompt.answer = "opencode";
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  process.exitCode = 0;
  await runInstallCommand(argv, {
    input: { isTTY: true },
    output: {},
    packageRoot: root,
    platform: "linux",
  });
  expect(process.exitCode).toBe(1);
  expectRefusalText(errors.mock.calls.flat().join("\n"), root);
  expect(await readdir(parent)).toEqual([]);
});

// Usefulness: #2586 both spellings count: a link named a\b, and a link into a backslash directory.
for (const [name, targetName, linkName] of [
  ["a link named a\\b", "store", "a\\b"],
  ["a link into a backslash directory", "a\\b", "link"],
]) {
  test.skipIf(WINDOWS)(`install refuses ${name}`, async () => {
    const base = await tempDir();
    await mkdir(join(base, targetName));
    const link = join(base, linkName);
    await symlink(join(base, targetName), link, "dir");
    const { parent, home } = await emptyHome();
    await expect(
      install({ harnesses: ["opencode"], home, packageRoot: link, platform: "linux" }),
    ).rejects.toThrow("or its real path holds a backslash");
    expect(await readdir(parent)).toEqual([]);
  });
}

// Usefulness: #2586 the refusal is limited to the OpenCode harness.
test.skipIf(WINDOWS)("the other harnesses still install from a backslash root", async () => {
  const root = await packageRoot("a\\b");
  const { home } = await emptyHome();
  await install({
    harnesses: OTHER_HARNESSES,
    home,
    packageRoot: root,
    platform: "linux",
    copilotHome: join(home, ".copilot"),
    xdgConfigHome: join(home, ".config"),
  });
  expect(existsSync(join(home, ".claude", "settings.json"))).toBe(true);
  expect(existsSync(join(home, ".codex", "hooks.json"))).toBe(true);
  expect(existsSync(join(home, ".copilot", "hooks", "parent-guard.json"))).toBe(true);
  expect(existsSync(join(home, ".gemini", "config", "hooks.json"))).toBe(true);
  expect(existsSync(join(home, ".config", "muse", "settings.json"))).toBe(true);
});

// Usefulness: controls for #2586: an alias platform, Windows, and a plain Linux root are accepted.
test("no refusal for darwin, win32, or a Linux root with no backslash", () => {
  expect(opencodeRootRefusal("/opt/a\\b", "darwin")).toBeNull();
  expect(opencodeRootRefusal("C:\\opt\\pkg", "win32")).toBeNull();
  expect(opencodeRootRefusal("/opt/pkg", "linux")).toBeNull();
  expect(opencodeRootRefusal("/opt/a\\b", "linux")).not.toBeNull();
  expect(opencodeRootRefusal("/opt/a\\b", "freebsd")).not.toBeNull();
});

// Usefulness: #2586 the same controls through install, which writes the plugin.
for (const [platform, name] of [
  ["darwin", "a\\b"],
  ["linux", "plain"],
]) {
  test.skipIf(WINDOWS)(
    `install for ${platform} writes the plugin from the root ${name}`,
    async () => {
      const root = await packageRoot(name);
      const { home } = await emptyHome();
      await install({ harnesses: ["opencode"], home, packageRoot: root, platform });
      expect(existsSync(join(home, PLUGIN))).toBe(true);
    },
  );
}

// Usefulness: #2586 an install that exists from a backslash root can still be removed.
test.skipIf(WINDOWS)("uninstall removes an earlier plugin from a backslash root", async () => {
  const root = await packageRoot("a\\b");
  const { home } = await emptyHome();
  // `darwin` stands for an install that was not refused.
  await install({ harnesses: ["opencode"], home, packageRoot: root, platform: "darwin" });
  expect(existsSync(join(home, PLUGIN))).toBe(true);
  process.env.AGENT_LOOP_HOME = home;
  vi.spyOn(console, "log").mockImplementation(() => {});
  process.exitCode = 0;
  await runUninstallCommand(["--harness", "opencode"]);
  expect(process.exitCode).toBe(0);
  expect(existsSync(join(home, PLUGIN))).toBe(false);
});
