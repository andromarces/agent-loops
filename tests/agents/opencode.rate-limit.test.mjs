import { chmod, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { runOpenCode } from "../../src/agents/opencode.mjs";
import { removePath } from "../fs-helpers.mjs";

// A fake OpenCode that prints a split long rate-limit event line and stays alive.
async function fakeOpenCode(dir) {
  const bin = join(dir, "bin");
  await import("node:fs/promises").then(({ mkdir }) => mkdir(bin, { recursive: true }));
  const script = join(bin, "opencode");
  await writeFile(
    script,
    [
      `#!${process.execPath}`,
      `process.stdout.write('{"type":"retry","attempt":2,"error":{"type":"provider.rate-limit","status":429,"message":"SECRET_PROVIDER_TEXT","retryAf');`,
      `setTimeout(() => process.stdout.write('terMs":55525000}}\\n'), 30);`,
      "setTimeout(() => {}, 30000);",
      "",
    ].join("\n"),
    "utf8",
  );
  if (process.platform !== "win32") await chmod(script, 0o755);
  return bin;
}

// Usefulness: verifies acceptance: a long 429 retry event ends the turn early with the reset time.
// Not redundant: only this real-child case covers the stream read and early process-tree end.
test("opencode ends a long rate-limit turn early with the model, reset time, and quota mark", async () => {
  if (process.platform === "win32") return;
  const dir = await mkdtemp(join(tmpdir(), "opencode-rate-limit-"));
  const oldPath = process.env.PATH;
  const before = Date.now();
  try {
    const bin = await fakeOpenCode(dir);
    process.env.PATH = `${bin}:${oldPath}`;
    const state = { kind: "opencode", sessionId: null, model: "p/m1", effort: null };
    const error = await runOpenCode(state, "prompt", {
      cwd: dir,
      timeout: 4,
      role: "worker",
    }).catch((err) => err);
    const elapsed = Date.now() - before;
    expect(elapsed).toBeLessThan(3000);
    expect(error?.timedOut).toBe(false);
    expect(error?.quotaExhausted).toBe(true);
    expect(typeof error?.quotaResetAt).toBe("string");
    const resetAt = Date.parse(error.quotaResetAt);
    expect(resetAt).toBeGreaterThanOrEqual(before + 55525000 - 5000);
    expect(resetAt).toBeLessThanOrEqual(Date.now() + 55525000 + 5000);
    expect(error?.message).toContain("rate limit");
    expect(error?.message).toContain("p/m1");
    expect(error?.message).toContain(error.quotaResetAt);
    expect(error?.message).not.toContain("SECRET_PROVIDER_TEXT");
  } finally {
    process.env.PATH = oldPath;
    await removePath(dir);
  }
}, 15000);
