import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, test } from "vite-plus/test";
import { removePath, trackedTempDir } from "../fs-helpers.mjs";
import { populateStore, runInstalled } from "./install-helpers.mjs";

const paths = [];

afterEach(async () => {
  for (const dir of paths.splice(0)) {
    await removePath(dir);
  }
});

// Usefulness: verifies #2323 acceptance. Install exits 0 from each POSIX backslash package root.
test.skipIf(process.platform === "win32")(
  "agent-loop install exits 0 from backslash package roots",
  async () => {
    for (const name of ["a\\b", "a\\\\b"]) {
      const base = await trackedTempDir("agent-loop-backslash-root-", paths);
      const root = join(base, "node_modules", "@scope", name);
      await populateStore(root);
      const { bin } = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
      const home = join(base, "home");
      let failure;
      try {
        await runInstalled(
          join(root, bin["agent-loop"]),
          ["install", "--harness", "claude,codex,opencode", "--yes"],
          { AGENT_LOOP_HOME: home },
        );
      } catch (error) {
        failure = `${name}: exit ${error.exitCode}: ${error.stderr}`;
      }
      expect(failure).toBeUndefined();
      const settings = JSON.parse(await readFile(join(home, ".claude", "settings.json"), "utf8"));
      expect(settings.hooks.PreToolUse.length, name).toBeGreaterThan(0);
      const hooks = JSON.parse(await readFile(join(home, ".codex", "hooks.json"), "utf8"));
      expect(hooks.hooks.PreToolUse.length, name).toBeGreaterThan(0);
      await expect(
        readFile(join(home, ".config/opencode/plugins/parent-guard.ts"), "utf8"),
      ).resolves.toContain("createParentGuardPlugin");
    }
  },
);
