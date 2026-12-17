import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { expect, test } from "vite-plus/test";
import { spawnHeadless } from "../../src/batch/worker.mjs";
import { pollUntil, within } from "../wait-helpers.mjs";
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

// Usefulness: a real spawned child exits on its own after sending one worker timeout report,
// proving the IPC channel does not keep it alive without a message or disconnect listener.
test("a real child exits on its own after sending a worker timeout report", async () => {
  const dir = await mkdtemp(join(tmpdir(), "batch-ipc-exit-"));
  const messages = [];
  const child = await spawnHeadless({
    args: [],
    cwd: dir,
    logPath: join(dir, "child.log"),
    onMessage: (message) => messages.push(message),
    deps: {
      cliPath: fixture,
      env: { IPC_EXIT: "1" },
    },
  });
  try {
    await pollUntil(() => (messages.length > 0 ? true : undefined), 10_000);
    expect(messages).toEqual([{ type: "worker-timeouts", count: 2, fallbackWorkerModel: "p/m2" }]);
    const done = await within(child.done, 5_000, "the child exit");
    expect(done.exitCode).toBe(0);
  } finally {
    child.kill("SIGINT");
    await child.done.catch(() => {});
    await removePath(dir);
  }
});

// Usefulness: a real spawned child sends one worker timeout report over IPC and survives its
// parent disconnecting the channel without crashing, while its cancel file still ends it.
test("a real child reports a worker timeout over IPC and survives a disconnected parent", async () => {
  const dir = await mkdtemp(join(tmpdir(), "batch-ipc-"));
  const ready = join(dir, "ready");
  const after = join(dir, "after");
  const transcript = join(dir, "transcript.json");
  const messages = [];
  const child = await spawnHeadless({
    args: [],
    cwd: dir,
    logPath: join(dir, "child.log"),
    cancelFile: join(dir, "child.cancel"),
    onMessage: (message) => messages.push(message),
    deps: {
      cliPath: fixture,
      env: {
        READY_FILE: ready,
        TRANSCRIPT_FILE: transcript,
        IPC_REPORT: "1",
        IPC_AFTER_FILE: after,
      },
    },
  });
  try {
    await pollUntil(() => (messages.length > 0 ? true : undefined), 10_000);
    expect(messages).toEqual([{ type: "worker-timeouts", count: 2, fallbackWorkerModel: "p/m2" }]);
    child.disconnect();
    await pollUntil(async () => {
      try {
        await readFile(after);
        return true;
      } catch {
        return undefined;
      }
    }, 10_000);
    expect(messages).toHaveLength(1);
    const alive = await Promise.race([
      child.done.then(() => "ended"),
      delay(200).then(() => "alive"),
    ]);
    expect(alive).toBe("alive");
    child.kill("SIGINT");
    expect((await child.done).exitCode).toBe(130);
    const record = JSON.parse(await readFile(transcript, "utf8"));
    expect(record.exitCode).toBe(130);
  } finally {
    child.kill("SIGINT");
    await child.done.catch(() => {});
    await removePath(dir);
  }
});
