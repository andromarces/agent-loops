import { realpath, symlink, writeFile } from "node:fs/promises";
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

// Usefulness: verifies #2323 scope. An in-root symlink to an outside module is rejected.
test.skipIf(process.platform === "win32")(
  "the resolve hook rejects an in-root symlink to an outside module",
  async () => {
    const base = await realpath(await trackedTempDir("agent-loop-bootstrap-scope-", paths));
    const root = join(base, "node_modules", "@scope", "a\\b");
    await populateStore(root);
    const outside = join(base, "outside.mjs");
    await writeFile(outside, "export const outside = true;\n");
    const link = join(root, "src/lib/outside-link.mjs");
    await symlink(outside, link);
    const entry = join(root, "src/lib/outside-entry.mjs");
    await writeFile(
      entry,
      'import { outside } from "./outside-link.mjs";\nexport const value = outside;\n',
    );
    const missingLink = join(root, "src/lib/missing-link.mjs");
    await symlink(join(base, "missing.mjs"), missingLink);
    const missingEntry = join(root, "src/lib/missing-entry.mjs");
    await writeFile(
      missingEntry,
      'import { value } from "./missing-link.mjs";\nexport const copy = value;\n',
    );

    const { runBootstrap } = createRequire(import.meta.url)(join(root, "src/lib/bootstrap.cjs"));
    await expect(runBootstrap(entry)).rejects.toMatchObject({
      code: "ERR_INVALID_MODULE_SPECIFIER",
    });
    await expect(runBootstrap(missingEntry)).rejects.toMatchObject({
      code: "ERR_INVALID_MODULE_SPECIFIER",
    });
  },
);
