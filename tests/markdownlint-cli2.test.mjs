import { isAbsolute } from "node:path";
import { expect, test, vi } from "vite-plus/test";

const started = vi.hoisted(() => []);
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal()),
  execFileSync: (program) => {
    started.push(program);
    return "README.md\0";
  },
}));

// Usefulness: the lint config runs inside another program, so no environment variable protects its
// `git` start; no other test loads the config.
test("the Markdown lint config names git by its PATH file on Windows", async () => {
  await import("../.markdownlint-cli2.mjs");

  expect(started).toHaveLength(1);
  if (process.platform !== "win32") {
    expect(started[0]).toBe("git");
    return;
  }
  expect(isAbsolute(started[0])).toBe(true);
  expect(started[0]).toMatch(/[\\/]git\.(exe|com)$/i);
});
