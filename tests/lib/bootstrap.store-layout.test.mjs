import { mkdir, realpath, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { afterEach, expect, test } from "vite-plus/test";
import { removePath, trackedTempDir } from "../fs-helpers.mjs";
import { populateStore } from "../install/install-helpers.mjs";

const paths = [];

afterEach(async () => {
  for (const dir of paths.splice(0)) {
    await removePath(dir);
  }
});

// Usefulness: verifies #2323 bare lookup. A dependency link outside the root loads through the hook.
test.skipIf(process.platform === "win32")(
  "the resolve hook accepts a bare package link to an outside store",
  async () => {
    const base = await realpath(await trackedTempDir("agent-loop-bootstrap-store-", paths));
    const root = join(base, "a\\b");
    await populateStore(root, [], join(root, "node_modules"));
    const store = join(base, "store", "dep");
    await mkdir(store, { recursive: true });
    await writeFile(
      join(store, "package.json"),
      JSON.stringify({ name: "dep", type: "module", exports: "./index.js" }),
    );
    await writeFile(join(store, "value.mjs"), 'export const value = "store";\n');
    await writeFile(join(store, "index.js"), 'export { value } from "./value.mjs";\n');
    await symlink(store, join(root, "node_modules", "dep"), "dir");
    const entry = join(root, "src/store-entry.mjs");
    await writeFile(entry, 'import { value } from "dep";\nexport { value };\n');
    const { runBootstrap } = createRequire(import.meta.url)(join(root, "src/lib/bootstrap.cjs"));
    const module = await runBootstrap(entry);
    expect(module.value).toBe("store");
  },
);
