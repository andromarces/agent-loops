import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { expect, test } from "vite-plus/test";
import { spawnHeadless } from "../../src/batch/worker.mjs";
import { pollUntil } from "../wait-helpers.mjs";
import { removePath } from "../fs-helpers.mjs";

const fixture = fileURLToPath(new URL("./sigint-cancel-child.mjs", import.meta.url));

// Usefulness: a cancel request reaches a real child, runs its cancellation handler, and finalizes
// its transcript while a sibling stays live. Not redundant: this is the only real-process cancel.
test("a cancel request finalizes a real child transcript and leaves its sibling live", async () => {
  const dir = await mkdtemp(join(tmpdir(), "batch-cancel-"));
  const readyOne = join(dir, "ready-one");
  const readyTwo = join(dir, "ready-two");
  const transcriptOne = join(dir, "transcript-one.json");
  const transcriptTwo = join(dir, "transcript-two.json");
  const one = await spawnHeadless({
    args: [],
    cwd: dir,
    logPath: join(dir, "one.log"),
    cancelFile: join(dir, "one.cancel"),
    deps: {
      cliPath: fixture,
      env: { READY_FILE: readyOne, TRANSCRIPT_FILE: transcriptOne },
    },
  });
  const two = await spawnHeadless({
    args: [],
    cwd: dir,
    logPath: join(dir, "two.log"),
    cancelFile: join(dir, "two.cancel"),
    deps: {
      cliPath: fixture,
      env: { READY_FILE: readyTwo, TRANSCRIPT_FILE: transcriptTwo },
    },
  });
  try {
    await pollUntil(async () => {
      try {
        await readFile(readyOne);
        await readFile(readyTwo);
        return true;
      } catch {
        return undefined;
      }
    }, 10_000);
    one.kill("SIGINT");
    const done = await one.done;
    expect(done.exitCode).toBe(130);
    const record = JSON.parse(await readFile(transcriptOne, "utf8"));
    expect(record.exitCode).toBe(130);
    expect(record.events).toContainEqual({ type: "cancel" });
    const sibling = await Promise.race([
      two.done.then(() => "ended"),
      delay(200).then(() => "alive"),
    ]);
    expect(sibling).toBe("alive");
    two.kill("SIGINT");
    expect((await two.done).exitCode).toBe(130);
  } finally {
    one.kill("SIGINT");
    two.kill("SIGINT");
    await one.done.catch(() => {});
    await two.done.catch(() => {});
    await removePath(dir);
  }
});
